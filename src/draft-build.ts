import { z } from "zod";
import { seg, type CursorClient } from "./client.js";
import { isToolAllowed, type Profile } from "./config.js";
import { environmentRepositoryVisibility, readEnvironment, type Environment } from "./environment-api.js";
import { isTerminalBuild } from "./environment-operations.js";
import { CursorApiError, CursorResponseTooLargeError, PolicyError } from "./errors.js";
import { assertEnvironmentIdentity, assertEnvironmentReposAllowed, repoKey } from "./policy.js";
import { ActiveBuildSchema, BuildPageSchema, BuildSchema, publicBuildView } from "./public-build.js";
import { independently, requestScope, withWaitScope } from "./request-context.js";
import { AgentListSchema, AgentSchema, RunListSchema, RunSchema, isTerminal, type Agent } from "./schemas.js";
import { fitsStructuredResponse } from "./tools/result.js";
import { sleep } from "./wait.js";

const Receipt = z.object({ id: z.string().min(1).max(200), environmentId: z.string().min(1) });
function recoveryReads(profile: Profile | undefined) {
  const listAllowed = isToolAllowed(profile, "cursor_list_builds", true);
  const history = listAllowed
    ? "Use cursor_list_builds to reconcile the environment."
    : "Ask an authorized operator to read this environment's Build history.";
  const exact = isToolAllowed(profile, "cursor_get_build", true)
    ? "Use cursor_get_build with the same environmentPublicId and buildId. Set monitorAttempts to 2 or more to wait for visibility."
    : listAllowed ? "Use cursor_list_builds and match the exact buildId in this environment."
    : "Ask an authorized operator to read the exact buildId in this environment.";
  const active = isToolAllowed(profile, "cursor_get_active_build", true)
    ? "Use cursor_get_active_build for the same environment to check new-agent boot selection."
    : "Ask an authorized operator to read the active boot selection for this environment.";
  return {
    reconcile: history + " A new list row alone cannot identify this request. Do not trigger another Build.",
    monitor: exact + " Do not trigger another Build.",
    active,
  };
}

export const DraftRefs = z.array(z.strictObject({
  repoUrl: z.string().min(1).max(2048),
  ref: z.string().min(1).max(255).regex(/^\S+$/),
})).min(1).max(500);

export interface DraftBuildCall {
  refs?: z.infer<typeof DraftRefs>;
  environment: string;
  environmentPublicId: string;
  confirm?: boolean;
  monitorAttempts?: number;
  monitorIntervalSeconds?: number;
  previousStatus?: string;
  waitMs?: number;
}

// Complete the inventory or withhold the write. Never treat a repeated cursor
// or the last page within a budget as the end of the account.
async function* rows<T>(read: (cursor?: string) => Promise<{ items: T[]; nextCursor?: string | undefined }>) {
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await read(cursor);
    yield* page.items;
    cursor = page.nextCursor;
    if (cursor === undefined) return;
    if (!cursor || seen.has(cursor) || seen.size >= 99) {
      throw new PolicyError("Could not complete the pre-trigger inventory. No Build was requested.");
    }
    seen.add(cursor);
  } while (cursor);
}

async function permitsDraft(client: CursorClient, summary: Agent, environment: string): Promise<boolean> {
  const inactive = (a: Agent) => a.status === "ARCHIVED" || a.status === "IDLE";
  if (inactive(summary)) return true;
  let agent = summary;
  const agentPath = `/v1/agents/${seg(agent.id)}`;
  if (!agent.env || (agent.env.type === "cloud" && !agent.env.name)) {
    agent = await client.get(agentPath, AgentSchema);
    if (agent.id !== summary.id) return false;
    if (inactive(agent)) return true;
  }
  if (agent.env?.type === "pool" || agent.env?.type === "machine") return true;
  if (agent.env?.type === "cloud" && agent.env.name && agent.env.name !== environment) return true;

  // The public API permits one active run per agent. Thin summaries can omit
  // latestRunId. The run list is newest first.
  if (agent.latestRunId) {
    const run = await client.get(`${agentPath}/runs/${seg(agent.latestRunId)}`, RunSchema);
    return run.agentId === agent.id && run.id === agent.latestRunId && isTerminal(run.status);
  }
  const latest = await client.get(`${agentPath}/runs`, RunListSchema, { query: { limit: 1 } });
  const run = latest.items[0];
  return run ? run.agentId === agent.id && isTerminal(run.status) : latest.nextCursor === undefined;
}

async function recentBuildIds(client: CursorClient, path: string, environmentId: string) {
  const ids = new Set<string>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  let limit = 100;
  let paginating = false;
  for (;;) {
    let page: z.infer<typeof BuildPageSchema>;
    try {
      page = await client.get(path, BuildPageSchema, { query: { limit, cursor } });
    } catch (error) {
      if (!(error instanceof CursorResponseTooLargeError) || error.status !== 200 || limit === 1) throw error;
      // Smaller pages must cover the same window before the write can proceed.
      limit = Math.max(1, Math.floor(limit / 2));
      paginating = true;
      continue;
    }
    if (page.items.length > limit) throw new PolicyError("Build history exceeded the requested page size. No Build was requested.");
    for (const row of page.items) {
      if (row.environmentId !== environmentId || !isTerminalBuild(row.status)) {
        throw new PolicyError("The Build history contains an unverified or nonterminal Build. No Build was requested.");
      }
      if (ids.has(row.id)) throw new PolicyError("Build history changed during preflight. No Build was requested.");
      ids.add(row.id);
    }
    if (!paginating || ids.size === 100 || page.nextCursor === undefined) return ids;
    cursor = page.nextCursor;
    if (cursors.has(cursor) || cursors.size >= 99) throw new PolicyError("Could not complete the recent Build history. No Build was requested.");
    cursors.add(cursor);
    limit = Math.min(limit, 100 - ids.size);
  }
}

async function baseline(client: CursorClient, path: string, environmentId: string, name: string, kind = "draft") {
  const ids = await recentBuildIds(client, path, environmentId);
  // These account-wide reads answer only a yes/no question. Upstream detail
  // errors can contain private identifiers of unrelated agents.
  let clear = true;
  try {
    for await (const agent of rows(cursor => client.get("/v1/agents", AgentListSchema, {
      query: { limit: 100, cursor, includeArchived: false },
    }))) {
      if (!await permitsDraft(client, agent, name)) { clear = false; break; }
    }
  } catch { clear = false; }
  if (!clear) throw new PolicyError(`An active run or an incomplete inventory of visible runs prevents a ${kind} Build. No Build was requested.`);

  // A long historical list costs one baseline page. The server can find a
  // running Build anywhere in that history without paging through terminal rows.
  const inProgress = rows(cursor => client.get(path, BuildPageSchema, {
    query: { status: "IN_PROGRESS", limit: 1, cursor },
  }));
  const queued = await inProgress.next();
  if (!queued.done) {
    if (queued.value.environmentId !== environmentId || queued.value.status !== "IN_PROGRESS") {
      throw new PolicyError("The Build queue response did not match the requested environment and status filter. No Build was requested.");
    }
    throw new PolicyError("An in-progress Build was listed. No Build was requested.");
  }
  return ids;
}

type MonitorCall = Pick<DraftBuildCall, "monitorAttempts" | "monitorIntervalSeconds" | "previousStatus" | "waitMs">;

async function observe(client: CursorClient, profile: Profile | undefined, environment: Environment, buildId: string, call: MonitorCall, draft = true, refs?: z.infer<typeof DraftRefs>) {
  const requested = call.waitMs !== 0 && (call.waitMs !== undefined || call.monitorAttempts !== undefined ||
    call.monitorIntervalSeconds !== undefined || call.previousStatus !== undefined);
  if (!requested) {
    return { refsVerification: "unverified" as const, build: undefined, monitor: { status: "NOT_REQUESTED", buildId, environmentPublicId: environment.id,
      attempts: 0, reason: "The receipt is available. Exact Build readback was not requested." } };
  }
  const scope = requestScope(Math.min(call.waitMs ?? 45_000, 45_000));
  const limit = call.monitorAttempts ?? 1;
  let attempts = 0;
  let build: ReturnType<typeof publicBuildView> | undefined;
  let refsVerification: ReturnType<typeof checkBranches> = "unverified";
  let reason = "The accepted Build has no exact readback yet.";
  let stale = false;
  try {
    await withWaitScope(scope, async () => {
      const visible = environmentRepositoryVisibility(profile, environment);
      while (attempts < limit && !scope.stopReason()) {
        attempts++;
        try {
          const row = await client.get(`/v1/environments/${seg(environment.id)}/builds/${seg(buildId)}`,
            BuildSchema, { retry: false });
          if (row.id !== buildId || row.environmentId !== environment.id) {
            reason = "The exact read returned a different identity. Reconcile the accepted Build.";
            break;
          }
          // A filtered response can hide unexpected overrides. Compare before projection.
          if (refs) refsVerification = checkBranches(refs, row.requestedRefs);
          build = publicBuildView(row, environment, visible);
          stale = call.previousStatus !== undefined && isTerminalBuild(call.previousStatus) && call.previousStatus !== build.status;
          reason = stale ? "The exact read conflicts with the previous terminal status." : `Exact Build read returned ${build.status}.`;
          if (stale || build.terminal || build.isDraft !== draft || (build.source !== undefined && build.source !== "API")) break;
        } catch (error) {
          if (!(error instanceof CursorApiError && error.status === 404)) {
            reason = "Exact Build observation stopped. The trigger receipt remains valid.";
            break;
          }
          reason = "The accepted Build is not yet visible at its exact URL.";
        }
        if (attempts < limit) await sleep(scope, (call.monitorIntervalSeconds ?? 15) * 1000);
      }
    });
  } catch { reason = "Observation stopped before the next exact read. The trigger receipt remains valid."; }
  finally { scope.dispose(); }
  const status = stale ? "READBACK_STALE" : build?.terminal ? "TERMINAL" : build ? "PENDING" : "READBACK_UNAVAILABLE";
  return {
    build, refsVerification,
    monitor: { status, buildId, environmentPublicId: environment.id, attempts, terminal: build?.terminal ?? false,
      outcome: build?.outcome ?? "unknown", deadlineExceeded: scope.stopReason() === "deadline", reason },
  };
}

function draftBranches(profile: Profile | undefined, environment: Environment, refs: z.infer<typeof DraftRefs>) {
  const permitted = profile?.environments?.some(entry => typeof entry !== "string" &&
    entry.publicId === environment.id && entry.name === environment.name &&
    entry.scope === environment.owner && entry.draftRefsEnabled);
  if (!permitted || environment.owner !== "personal") {
    throw new PolicyError("Branch overrides require draftRefsEnabled on the bound personal environment.");
  }
  // The normal preflight authorizes every attached repository before this lookup.
  const attached = new Map(environment.repos.map(({ url }) => [repoKey(url), url]));
  return refs.map(({ repoUrl, ref }) => {
    const key = repoKey(repoUrl);
    const url = attached.get(key);
    if (!url) throw new PolicyError("Branch overrides must identify distinct attached repositories.");
    attached.delete(key);
    return { repoUrl: url, ref };
  });
}

function checkBranches(sent: z.infer<typeof DraftRefs>, observed?: z.infer<typeof DraftRefs>) {
  // Cursor can omit entries that name a repository's default branch.
  if (!observed) return "unverified";
  const pending = new Map(sent.map(r => [repoKey(r.repoUrl), r.ref]));
  try {
    for (const row of observed) {
      const key = repoKey(row.repoUrl);
      if (pending.get(key) !== row.ref) return "mismatch";
      pending.delete(key);
    }
  } catch { return "mismatch"; }
  return pending.size ? "unverified" : "verified";
}

export async function startDraftBuild(client: CursorClient, profile: Profile | undefined, call: DraftBuildCall) {
  if (call.confirm !== true) throw new PolicyError("A draft Build requires confirm: true.");
  const scope = requestScope(45_000);
  const path = `/v1/environments/${seg(call.environmentPublicId)}/builds`;
  const submitted = await withWaitScope(scope, async () => {
    const binding = assertEnvironmentIdentity(profile, call.environment, call.environmentPublicId);
    const environment = await readEnvironment(client, profile, call.environmentPublicId)
      .catch(preflightFailure);
    if (environment.name !== binding.name ||
        (binding.scope !== undefined && binding.scope !== environment.owner)) {
      throw new PolicyError("The requested environment identity and ownership could not be verified.");
    }
    assertEnvironmentReposAllowed(profile, binding.name, environment.repos.map(repo => repo.url));
    const refs = call.refs && draftBranches(profile, environment, call.refs);
    const ids = await baseline(client, path, environment.id, binding.name).catch(preflightFailure);
    if (scope.stopReason()) throw new PolicyError("Draft Build preflight stopped before dispatch. No Build was requested.");
    let receipt: z.infer<typeof Receipt> | undefined;
    try {
      // Admission above uses the caller's deadline and cancellation. Once
      // dispatched, give this single POST its own bounded HTTP receipt wait.
      receipt = await independently(() => client.post(path, Receipt, { body: { draft: true, ...(refs ? { refs } : {}) }, retry: false }));
    } catch (error) {
      if (error instanceof CursorApiError && [400, 401, 403, 404, 429].includes(error.status)) throw namedRefusal(error);
      // A lost or malformed receipt cannot disprove acceptance.
    }
    return { environment, ids, receipt, refs };
  }).finally(() => scope.dispose());

  const { environment, ids, receipt, refs } = submitted;
  const target = { environmentPublicId: environment.id,
    ...(environment.versionId ? { environmentVersionPublicId: environment.versionId } : {}) };
  const reads = recoveryReads(profile);
  const common = { authority: "api-key", environment: target, evidence: { trust: "api-key" },
    activeBuild: { readable: false, reason: "This call did not read active state. " + reads.active } };
  const base = { trust: "api-key", requestedDraft: true };
  if (!receipt || receipt.environmentId !== environment.id || ids.has(receipt.id)) {
    const reason = "The draft request did not return a new Build id bound to the requested environment. Its outcome is unknown.";
    return { status: "NOT_ACCEPTED_UNKNOWN", trigger: { ...base, status: "NOT_ACCEPTED_UNKNOWN",
      source: "none", dispatched: null, reason, nextSteps: [reads.reconcile] }, ...common, text: `${reason} ${reads.reconcile}` };
  }
  const { build, monitor, refsVerification } = await observe(client, profile, environment, receipt.id, call, true, refs);
  const sourceVerification = build?.source === undefined ? "unverified" : build.source === "API" ? "verified" : "mismatch";
  const draftVerification = !build ? "unverified" : build.isDraft ? "verified" : "mismatch";
  const status = draftVerification === "mismatch" ? "DRAFT_STATUS_CONTRADICTED"
    : sourceVerification === "mismatch" || refsVerification === "mismatch" ? "READBACK_MISMATCH" : "ADOPTED";
  let reason = "Cursor accepted the draft request and returned this exact Build id.";
  if (sourceVerification === "mismatch") reason += " The exact row's source conflicts with the API submission.";
  if (sourceVerification === "unverified") reason += " The API source has not been independently observed.";
  if (refsVerification === "mismatch") reason += " The reported branch choices conflict with the request.";
  if (refs && refsVerification === "unverified") reason += " Branch choices are unverified. Inspect requestedRefs and repoCommits on the exact Build.";
  const nextSteps = [reads.monitor];
  if (draftVerification === "mismatch") {
    reason += " The exact row reports draft:false. A successful non-draft Build can change what new agents boot from.";
    nextSteps.push(reads.active);
  }
  return { status, trigger: { buildId: receipt.id, ...base, status, dispatched: true,
    source: "trigger-result", sourceVerification, draftVerification, ...(refs ? { refsVerification, requestedRefs: refs } : {}), ...(build ? { isDraft: build.isDraft } : {}), reason, nextSteps },
    ...common, monitor, ...(build ? { build } : {}), text: `${status}  build=${receipt.id}\n${reason} ${monitor.reason} ${nextSteps.join(" ")}` };
}

function preflightFailure(error: unknown): never {
  if (error instanceof PolicyError) throw error;
  const detail = error instanceof CursorApiError
    ? ` (HTTP ${error.status}${error.code ? ` ${error.code}` : ""})` : "";
  throw new Error(`Draft Build preflight could not complete${detail}. No Build was requested.`);
}

/* ------------------------------------------------------------ build refusals */

export type BuildRefusalCode =
  | "TEAM_ADMIN_REQUIRED" | "KEY_NOT_SUPPORTED" | "BUILD_COUNT_LIMIT" | "USAGE_LIMITED" | "RATE_LIMITED"
  | "ENVIRONMENT_NOT_FOUND" | "VALIDATION_ERROR" | "UNAUTHORIZED" | "FORBIDDEN";

export interface BuildRefusal { code: BuildRefusalCode; httpStatus: number; wireCode?: string; reason: string }

const BUILDS_IN_PROGRESS = /builds?\b[^.]*\b(in[ -]progress|already)\b|\b(in[ -]progress|already)\b[^.]*\bbuilds?\b/i;

// The documented 429 carries one wire code for request rate and for too many
// Builds in progress, so the message is the only separator. When it does not
// name Builds the result stays RATE_LIMITED and says the cause is unresolved.
export function classifyBuildRefusal(error: CursorApiError): BuildRefusal {
  // The client formats "METHOD /path failed with N (code): message". The path names
  // builds, so only the upstream message may be matched for concurrency wording.
  const upstream = error.message.replace(/^[A-Z]+ \S+ failed with \d+(?: \([^)]*\))?: /, "");
  const base = { httpStatus: error.status, ...(error.code ? { wireCode: error.code } : {}) };
  const refusal = (code: BuildRefusalCode, reason: string): BuildRefusal => ({ code, ...base, reason });
  if (error.status === 403 && error.code === "team_admin_required") {
    return refusal("TEAM_ADMIN_REQUIRED",
      "The team lets only admins edit environments, so a non-draft Build needs an admin. A draft Build does not.");
  }
  if (error.status === 403 && error.code === "key_not_supported") {
    return refusal("KEY_NOT_SUPPORTED",
      "An API key limited to certain repositories, or a user token it minted, cannot start Builds on this environment.");
  }
  if (error.status === 429) {
    if (error.classification === "usage-limited") {
      return refusal("USAGE_LIMITED", "Included Cloud Agent usage is exhausted. Retrying cannot succeed.");
    }
    return BUILDS_IN_PROGRESS.test(upstream)
      ? refusal("BUILD_COUNT_LIMIT", "Too many Builds are already in progress for this environment. Wait for one to finish.")
      : refusal("RATE_LIMITED",
        "Cursor reported too many requests, or too many Builds in progress under the same code. Read IN_PROGRESS Builds to tell which.");
  }
  if (error.status === 404) return refusal("ENVIRONMENT_NOT_FOUND", "The environment does not exist or is not visible to this API key.");
  if (error.status === 400) return refusal("VALIDATION_ERROR", "Cursor rejected the request body.");
  if (error.status === 401) return refusal("UNAUTHORIZED", "The API key was not accepted.");
  return refusal("FORBIDDEN", "Cursor refused this key or role for starting a Build.");
}

// The draft path reports a refusal as a failed tool call. The named reason is
// put ahead of Cursor's own message so a distinct cause is not left to its text.
function namedRefusal(error: CursorApiError): CursorApiError {
  const refusal = classifyBuildRefusal(error);
  return new CursorApiError(error.status, `${refusal.code}: ${refusal.reason} ${error.message}`,
    error.code, error.retryAfterMs, error.classification);
}

/* ---------------------------------------------------------- non-draft rebuild */

export interface RebuildCall extends MonitorCall {
  environment: string;
  environmentPublicId: string;
  /** The operator's activationEnabled setting. Off refuses before any read. */
  activationEnabled: boolean;
  /** Explicit consent to a Build that can change what new agents boot from. */
  confirmNonDraft?: boolean;
  /** Response budget. Baseline ids are added last and only whole ids that still fit. */
  maxResponseBytes?: number;
}

// Clock skew between this host and Cursor makes the submit time a hint only.
const RECONCILE_OVERLAP_MS = 10 * 60_000;

function baselinePage(ids: readonly string[], count: number) {
  return { recentBuildIds: ids.slice(0, count), recentBuildIdsReturned: count,
    recentBuildIdsTotal: ids.length, baselineComplete: count === ids.length };
}

function fitsRecoveryReceipt(result: { predecessor: Record<string, unknown> }, ids: readonly string[], maxBytes?: number) {
  return maxBytes === undefined || fitsStructuredResponse({
    ...result, predecessor: { ...result.predecessor, ...baselinePage(ids, Math.min(1, ids.length)) },
  }, maxBytes);
}

// The recent-id baseline is the least valuable structured field. It is added
// after receipt, predecessor and activation evidence, newest first, as whole ids.
function fitBaseline<R extends { predecessor: Record<string, unknown>; text: string }>(
  result: R, ids: readonly string[], maxBytes: number | undefined) {
  const total = ids.length;
  const withIds = (n: number) => ({ ...result, predecessor: { ...result.predecessor,
    ...baselinePage(ids, n) } });
  const fits = (n: number) => {
    const { text: _text, ...structured } = withIds(n);
    return maxBytes === undefined || fitsStructuredResponse(structured, maxBytes);
  };
  let low = 0, high = total;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(mid)) low = mid; else high = mid - 1;
  }
  const fitted = withIds(low);
  return low === total ? fitted : { ...fitted, text: `${fitted.text} The baseline Build id list was cut to the newest ${low} of ${total} ids to fit the response budget.` };
}

type ActiveState = z.infer<typeof ActiveBuildSchema>;

async function readActive(client: CursorClient, environmentId: string) {
  return client.get(`/v1/environments/${seg(environmentId)}/builds/active`, ActiveBuildSchema, { retry: false });
}

function describeActive(active: ActiveState) {
  return active.type === "build" ? { type: active.type, buildId: active.buildId } : { type: active.type };
}

// Activation is claimed only when this exact successful Build is the one new
// agents boot from at the moment of the read. Anything else is reported as observed.
async function observeActivation(client: CursorClient, environmentId: string, buildId: string,
  build: { status: string } | undefined) {
  if (build?.status !== "SUCCEEDED") {
    return { status: "NOT_OBSERVED", buildId,
      reason: build ? `The exact Build is ${build.status}. Activation is not claimed before it succeeds.`
        : "The exact Build was not read, so activation is not claimed." };
  }
  const scope = requestScope(15_000);
  try {
    const active = await withWaitScope(scope, () => readActive(client, environmentId));
    const observedAtMs = Date.now();
    return active.type === "build" && active.buildId === buildId
      ? { status: "ACTIVE", buildId, observedAtMs, activeBuild: describeActive(active),
        reason: "The exact successful Build equals the active Build at observation time." }
      : { status: "NOT_ACTIVE", buildId, observedAtMs, activeBuild: describeActive(active),
        reason: "The exact Build succeeded but is not the active Build at observation time. Another Build or the default image is selected." };
  } catch {
    return { status: "UNKNOWN", buildId, reason: "The active Build could not be read after the Build succeeded." };
  } finally { scope.dispose(); }
}

export async function startRebuild(client: CursorClient, profile: Profile | undefined, call: RebuildCall) {
  if (!call.activationEnabled) {
    throw new PolicyError("A non-draft rebuild can change what new agents boot from and needs activationEnabled in the policy. No Build was requested.");
  }
  if (call.confirmNonDraft !== true) throw new PolicyError("A non-draft rebuild requires confirmNonDraft: true. No Build was requested.");
  const scope = requestScope(45_000);
  const path = `/v1/environments/${seg(call.environmentPublicId)}/builds`;
  const submitted = await withWaitScope(scope, async () => {
    const binding = assertEnvironmentIdentity(profile, call.environment, call.environmentPublicId);
    const environment = await readEnvironment(client, profile, call.environmentPublicId).catch(preflightFailure);
    if (environment.name !== binding.name ||
        (binding.scope !== undefined && binding.scope !== environment.owner)) {
      throw new PolicyError("The requested environment identity and ownership could not be verified.");
    }
    assertEnvironmentReposAllowed(profile, binding.name, environment.repos.map(repo => repo.url));
    const ids = await baseline(client, path, environment.id, binding.name, "non-draft").catch(preflightFailure);
    const predecessor = await readActive(client, environment.id).catch(preflightFailure);
    if (scope.stopReason()) throw new PolicyError("Rebuild preflight stopped before dispatch. No Build was requested.");
    const submittedAtMs = Date.now();
    const all = [...ids];
    const recovery = { status: "NEEDS_RECONCILIATION", authority: "api-key",
      trigger: { dispatched: null, upstreamError: false, submittedAt: new Date(submittedAtMs).toISOString() },
      environment: { environmentPublicId: environment.id }, predecessor: { activeBuild: describeActive(predecessor) },
      activation: { status: "NOT_OBSERVED" } };
    // A lost receipt has no Build id of its own. Reserve the evidence needed to reconcile before the POST.
    if (!fitsRecoveryReceipt(recovery, all, call.maxResponseBytes)) {
      throw new PolicyError("Increase maxResponseBytes to retain the rebuild recovery IDs. No Build was requested.");
    }
    let receipt: z.infer<typeof Receipt> | undefined;
    let failure: CursorApiError | undefined;
    try {
      // One POST, never retried: it has no idempotency key. No refs are sent, so
      // every repository builds its default branch from the saved configuration.
      receipt = await independently(() => client.post(path, Receipt, { body: { draft: false }, retry: false }));
    } catch (error) {
      if (error instanceof CursorApiError) failure = error;
      // A lost or malformed receipt cannot disprove acceptance.
    }
    return { environment, ids, all, predecessor, submittedAtMs, receipt, failure, recovery };
  }).finally(() => scope.dispose());

  const { environment, ids, all, predecessor, submittedAtMs, receipt, failure, recovery } = submitted;
  const target = { environmentPublicId: environment.id,
    ...(environment.versionId ? { environmentVersionPublicId: environment.versionId } : {}) };
  const reads = recoveryReads(profile);
  const base = { trust: "api-key", requestedDraft: false };
  const common = { authority: "api-key", environment: target, evidence: { trust: "api-key" },
    predecessor: { activeBuild: describeActive(predecessor) } };
  const finish = <R extends { predecessor: Record<string, unknown>; text: string }>(result: R) =>
    fitBaseline(result, all, call.maxResponseBytes);

  if (failure && [400, 401, 403, 404, 429].includes(failure.status)) {
    const refusal = classifyBuildRefusal(failure);
    const reason = `The rebuild was refused (${refusal.code}). ${refusal.reason} No Build was started and nothing was retried.`;
    return finish({ status: "REBUILD_REFUSED", trigger: { ...base, status: "REBUILD_REFUSED", dispatched: false,
      refusal, reason, nextSteps: [] }, ...common, activation: { status: "NOT_OBSERVED", reason: "No Build was started." }, text: `REBUILD_REFUSED  ${refusal.code}\n${reason}` });
  }

  if (!receipt || receipt.environmentId !== environment.id || ids.has(receipt.id) ||
      (predecessor.type === "build" && predecessor.buildId === receipt.id)) {
    const upstream = failure?.status === 503 && failure.code === "upstream_error";
    const submittedAt = new Date(submittedAtMs).toISOString();
    const reason = upstream
      ? "Cursor could not confirm whether the rebuild started (upstream_error). A Build may exist. It was not retried."
      : "The rebuild request did not return a new Build id bound to the requested environment. Its outcome is unknown.";
    const reconciliation = { method: "newest-first-until-baseline", submittedAt, overlapMs: RECONCILE_OVERLAP_MS,
      createdAfterHint: new Date(submittedAtMs - RECONCILE_OVERLAP_MS).toISOString() };
    const search = all.length ? "List Builds newest first and stop at the first id in predecessor.recentBuildIds; non-draft rows above it are candidates."
      : "The baseline was empty. List Builds newest first and examine the non-draft rows.";
    const nextSteps = [`${reads.reconcile} ${search} Treat submittedAt as a hint only and allow ${RECONCILE_OVERLAP_MS / 60_000} minutes of clock skew, so do not filter on it alone. Read the active Build before deciding anything.`];
    const detail = { status: "NEEDS_RECONCILIATION", trigger: { ...base, status: "NEEDS_RECONCILIATION", dispatched: null,
      upstreamError: upstream, submittedAt, submittedAtMs, source: "none", reconciliation, reason, nextSteps },
      ...common, activation: { status: "NOT_OBSERVED", reason: "No Build id was adopted." } };
    const result = fitsRecoveryReceipt(detail, all, call.maxResponseBytes) ? detail
      : { ...recovery, trigger: { ...recovery.trigger, upstreamError: upstream } };
    const active = predecessor.type === "build" ? predecessor.buildId : predecessor.type;
    return finish({ ...result, text: `NEEDS_RECONCILIATION  previousActive=${active}  newestBaseline=${all[0] ?? "(empty)"}\n${reason} ${nextSteps.join(" ")}` });
  }

  const { build, monitor } = await observe(client, profile, environment, receipt.id, call, false);
  const activation = await observeActivation(client, environment.id, receipt.id, build);
  const sourceVerification = build?.source === undefined ? "unverified" : build.source === "API" ? "verified" : "mismatch";
  const draftVerification = !build ? "unverified" : build.isDraft ? "mismatch" : "verified";
  const mismatch = draftVerification === "mismatch" || sourceVerification === "mismatch";
  const status = mismatch ? "READBACK_MISMATCH" : "REBUILD_ACCEPTED";
  let reason = "Cursor accepted the non-draft request and returned this exact Build id.";
  if (draftVerification === "mismatch") reason += " The exact row reports draft:true, which contradicts the request.";
  if (sourceVerification === "mismatch") reason += " The exact row's source conflicts with the API submission.";
  const nextSteps = [reads.monitor, reads.active];
  return finish({ status, trigger: { buildId: receipt.id, ...base, status, dispatched: true, source: "trigger-result",
    sourceVerification, draftVerification, ...(build ? { isDraft: build.isDraft } : {}), submittedAtMs, reason, nextSteps },
    ...common, monitor, activation, ...(build ? { build } : {}),
    text: `${status}  build=${receipt.id}  activation=${activation.status}\n${reason} ${monitor.reason} ${activation.reason} ${nextSteps.join(" ")}` });
}
