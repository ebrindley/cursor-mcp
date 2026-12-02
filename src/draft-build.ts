import { z } from "zod";
import { seg, type CursorClient } from "./client.js";
import type { Profile } from "./config.js";
import { environmentRepositoryVisibility, EnvironmentSchema, type Environment } from "./environment-api.js";
import { isTerminalBuild } from "./environment-operations.js";
import { CursorApiError, PolicyError } from "./errors.js";
import { assertEnvironmentIdentity, assertEnvironmentReposAllowed } from "./policy.js";
import { BuildPageSchema, BuildSchema, publicBuildView } from "./public-build.js";
import { independently, requestScope, withWaitScope } from "./request-context.js";
import { AgentListSchema, AgentSchema, RunListSchema, RunSchema, isTerminal, type Agent } from "./schemas.js";
import { sleep } from "./wait.js";

const Receipt = z.object({ id: z.string().min(1).max(200), environmentId: z.string().min(1) });
const RECONCILE = "Use cursor_list_builds to reconcile the environment. A new list row alone cannot identify this request. Do not trigger another Build.";
const MONITOR = "Use cursor_get_build with the same environmentPublicId and buildId. Do not trigger another Build.";

export interface DraftBuildCall {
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

async function baseline(client: CursorClient, path: string, environmentId: string, name: string) {
  const recent = await client.get(path, BuildPageSchema, { query: { limit: 100 } });
  const ids = new Set<string>();
  for (const row of recent.items) {
    if (row.environmentId !== environmentId || !isTerminalBuild(row.status)) {
      throw new PolicyError("The Build history contains an unverified or nonterminal Build. No Build was requested.");
    }
    ids.add(row.id);
  }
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
  if (!clear) throw new PolicyError("An active run or an incomplete inventory of visible runs prevents a draft Build. No Build was requested.");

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

async function observe(client: CursorClient, profile: Profile | undefined, environment: Environment, buildId: string, call: DraftBuildCall) {
  const scope = requestScope(Math.min(call.waitMs ?? 45_000, 45_000));
  const limit = call.monitorAttempts ?? 1;
  let attempts = 0;
  const visible = environmentRepositoryVisibility(profile, environment);
  let build: ReturnType<typeof publicBuildView> | undefined;
  let reason = "The accepted Build has no exact readback yet.";
  let stale = false;
  try {
    await withWaitScope(scope, async () => {
      while (attempts < limit && !scope.stopReason()) {
        attempts++;
        try {
          const row = await client.get(`/v1/environments/${seg(environment.id)}/builds/${seg(buildId)}`,
            BuildSchema, { retry: false });
          if (row.id !== buildId || row.environmentId !== environment.id) {
            reason = "The exact read returned a different identity. Reconcile the accepted Build.";
            break;
          }
          build = publicBuildView(row, environment, visible);
          stale = call.previousStatus !== undefined && isTerminalBuild(call.previousStatus) && call.previousStatus !== build.status;
          reason = stale ? "The exact read conflicts with the previous terminal status." : `Exact Build read returned ${build.status}.`;
          if (stale || build.terminal || !build.isDraft || (build.source !== undefined && build.source !== "API")) break;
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
    build,
    monitor: { status, buildId, environmentPublicId: environment.id, attempts, terminal: build?.terminal ?? false,
      outcome: build?.outcome ?? "unknown", deadlineExceeded: scope.stopReason() === "deadline", reason },
  };
}

export async function startDraftBuild(client: CursorClient, profile: Profile | undefined, call: DraftBuildCall) {
  if (call.confirm !== true) throw new PolicyError("A draft Build requires confirm: true.");
  const scope = requestScope(45_000);
  const path = `/v1/environments/${seg(call.environmentPublicId)}/builds`;
  const submitted = await withWaitScope(scope, async () => {
    const binding = assertEnvironmentIdentity(profile, call.environment, call.environmentPublicId);
    const environment = await client.get(`/v1/environments/${seg(call.environmentPublicId)}`, EnvironmentSchema)
      .catch(preflightFailure);
    if (environment.id !== call.environmentPublicId || environment.name !== binding.name ||
        (binding.scope !== undefined && binding.scope !== environment.owner)) {
      throw new PolicyError("The requested environment identity and ownership could not be verified.");
    }
    assertEnvironmentReposAllowed(profile, binding.name, environment.repos.map(repo => repo.url));
    const ids = await baseline(client, path, environment.id, binding.name).catch(preflightFailure);
    if (scope.stopReason()) throw new PolicyError("Draft Build preflight stopped before dispatch. No Build was requested.");
    let receipt: z.infer<typeof Receipt> | undefined;
    try {
      // Admission above uses the caller's deadline and cancellation. Once
      // dispatched, give this single POST its own bounded HTTP receipt wait.
      receipt = await independently(() => client.post(path, Receipt, { body: { draft: true }, retry: false }));
    } catch (error) {
      if (error instanceof CursorApiError && [400, 401, 403, 404, 429].includes(error.status)) throw error;
      // A lost or malformed receipt cannot disprove acceptance.
    }
    return { environment, ids, receipt };
  }).finally(() => scope.dispose());

  const { environment, ids, receipt } = submitted;
  const target = { environmentPublicId: environment.id,
    ...(environment.versionId ? { environmentVersionPublicId: environment.versionId } : {}) };
  const common = { authority: "api-key", environment: target, evidence: { trust: "api-key" },
    activeBuild: { readable: false, reason: "This call did not read active state. Use cursor_get_active_build for new-agent boot selection." } };
  const base = { trust: "api-key", requestedDraft: true };
  if (!receipt || receipt.environmentId !== environment.id || ids.has(receipt.id)) {
    const reason = "The draft request did not return a new Build id bound to the requested environment. Its outcome is unknown.";
    return { status: "NOT_ACCEPTED_UNKNOWN", trigger: { ...base, status: "NOT_ACCEPTED_UNKNOWN",
      source: "none", dispatched: null, reason, nextSteps: [RECONCILE] }, ...common, text: `${reason} ${RECONCILE}` };
  }
  const { build, monitor } = await observe(client, profile, environment, receipt.id, call);
  const sourceVerification = build?.source === undefined ? "unverified" : build.source === "API" ? "verified" : "mismatch";
  const status = sourceVerification === "mismatch" ? "READBACK_MISMATCH"
    : build?.isDraft === false ? "DRAFT_STATUS_UNVERIFIED" : "ADOPTED";
  let reason = "Cursor accepted the draft request and returned this exact Build id.";
  if (sourceVerification === "mismatch") reason += " The exact row's source conflicts with the API submission.";
  if (sourceVerification === "unverified") reason += " The API source has not been independently observed.";
  if (build?.isDraft === false) reason += " The exact row conflicts with the requested draft setting.";
  return { status, trigger: { buildId: receipt.id, ...base, status, dispatched: true,
    source: "trigger-result", sourceVerification, ...(build ? { isDraft: build.isDraft } : {}), reason, nextSteps: [MONITOR] },
    ...common, monitor, ...(build ? { build } : {}), text: `${status}  build=${receipt.id}\n${reason} ${monitor.reason} ${MONITOR}` };
}

function preflightFailure(error: unknown): never {
  if (error instanceof PolicyError) throw error;
  const detail = error instanceof CursorApiError
    ? ` (HTTP ${error.status}${error.code ? ` ${error.code}` : ""})` : "";
  throw new Error(`Draft Build preflight could not complete${detail}. No Build was requested.`);
}
