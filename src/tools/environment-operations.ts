/**
 * Environment Operations: inspect, list and get Builds, logs, trigger, qualify,
 * CLI publication, Save and deletion, plus a catalog of owner actions.
 *
 * This module registers the MCP tools. Delegated operations run inside the named
 * environment; CLI writes use separately configured grants. Their response
 * models, judgments, and CLI workflows live in `environment-operations.ts`.
 *
 * Three properties are worth knowing before reading further.
 *
 * **A delegated read still launches a VM.** Delegated tools are not annotated
 * read-only: they cost quota, they are not idempotent, and `read:*` does not
 * grant them. Cursor's own state is unchanged by the read missions, which is why
 * they are not destructive either.
 *
 * **A tool call does not block on a Build.** A Build takes minutes. Each tool
 * starts its mission, waits up to `waitMs` (default none), and otherwise returns
 * `DELEGATION_PENDING` with a `resume` handle the caller passes back. This server
 * retains in-process resume bindings; the caller holds the identifiers. A server
 * restart loses those bindings.
 *
 * **Manual-only operations are catalog rows.** `cursor_list_owner_actions`
 * describes Build cancellation, activation, deactivation, rollback, version
 * Restore, and host-wide triggering without launching a delegate. They are not
 * separate callable mutation tools. `cursor_save_environment` has a gated CLI
 * path and can also judge readback of an owner Save. `activationEnabled` gates
 * one operation: the non-draft `kind: "rebuild"` of `cursor_trigger_build`.
 * Activation, deactivation and rollback remain owner actions.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { AgentScope } from "../agent-scope.js";
import { CursorCancelledError, seg, type CursorClient } from "../client.js";
import { environmentRepositoryVisibility, resolveEnvironmentTarget } from "../environment-api.js";
import { ActiveBuildSchema, BuildPageSchema, publicBuildView } from "../public-build.js";
import { managedAsFromPath } from "../lifecycle-model.js";
import { fitInventoryPage, inventoryPosition } from "./inventory-page.js";
import { createPersonal, deletePersonal, type CreateRequest } from "../rest-environments.js";
import { RestChanges, saveEnvironmentRest } from "../rest-save.js";
import { DraftRefs, startDraftBuild, startRebuild } from "../draft-build.js";
import { USAGE_LIMITED_CLASS } from "../api-errors.js";
import type { Policy } from "../config.js";
import { activeProfile, isToolAllowed } from "../config.js";
import { cursorCliRunner, type CliRunner } from "../cursor-cli.js";
import {
  BUILD_STATUS_FILTERS,
  CursorDelegatedRunner,
  MAX_MONITOR_ATTEMPTS,
  MAX_PAGES,
  MAX_PAGE_LIMIT,
  MAX_WAIT_MS,
  normalizeMissionRequest,
  type DelegatedOutcome,
  type DelegatedRunner,
  type DelegationHandle,
  type MissionName,
  type MissionRequest,
} from "../delegated-run.js";
import {
  ACTIVE_BUILD_UNREADABLE_REASON,
  DELEGATED_TRUST,
  activateBuildResidual,
  attributeTriggeredBuild,
  buildLine,
  cancelBuildResidual,
  deactivateBuildResidual,
  extractReport,
  findBuild,
  identityGate,
  looksLikeNumericVersionId,
  manualTriggerResidual,
  monitorOutcome,
  projectBuild,
  projectEnvironment,
  qualifyLayers,
  restoreEnvironmentVersionResidual,
  rollbackBuildResidual,
  saveEnvironmentResidual,
  deleteEnvironmentWithCli,
  publishEnvironmentWithCli,
  saveEnvironmentWithCli,
  verifySaveEffect,
  type CliWriteRequest,
  type DelegatedBuildPage,
  type DelegatedReport,
  type MonitorResult,
  type SaveCandidateRow,
} from "../environment-operations.js";
import { CursorApiError, CursorContractError, CursorTransportError, PolicyError } from "../errors.js";
import { CapabilityError } from "../lifecycle-model.js";
import { assertEnvironmentIdentity, resolveEnvironmentBinding } from "../policy.js";
import { MeSchema } from "../schemas.js";
import {
  CREATE,
  DELEGATED_READ,
  DESTRUCTIVE,
  LOCAL_READ,
  PERSIST,
} from "./annotations.js";
import type { GateableConfig, ToolSpec } from "./register.js";
import { defineTool } from "./register.js";
import { buildReadbackMetadata, registerBuildReadTools } from "./builds.js";
import { fitsStructuredResponse, ok } from "./result.js";

/** The catalog that replaced the residual-only verbs. */
export const OWNER_ACTIONS_TOOL = "cursor_list_owner_actions";

/** Owner actions the catalog describes, in product order. */
export const OWNER_ACTIONS = [
  "TRIGGER_BUILD",
  "CANCEL_BUILD",
  "ACTIVATE_BUILD",
  "DEACTIVATE_BUILD",
  "ROLLBACK_BUILD",
  "RESTORE_ENVIRONMENT_VERSION",
] as const;

/* ------------------------------------------------------------------- arguments */

const EnvironmentArg = z
  .string()
  .min(1)
  .describe(
    "Named cloud environment to delegate into. Must be listed in the profile; grants its secrets and network policy.",
  );

const DeclaredIdArg = z
  .string()
  .min(1)
  .describe(
    "environmentPublicId declared out of band before the run starts. The delegate's own answer is gated against it.",
  );

const BuildIdArg = z
  .string()
  .min(1)
  .describe("Exact Build id. There is no server-side filter, so it is matched client-side.");

/**
 * The same out-of-band declared id, for the operations that launch no delegate.
 *
 * There is no delegated answer to gate here, but the id must still come from
 * outside: an identifier a run reported about itself is self-confirming.
 */
const TargetIdArg = DeclaredIdArg.describe(
  "environmentPublicId declared out of band before the call. An id a run reported about itself is not a substitute.",
);

const VersionIdArg = z
  .string()
  .min(1)
  .describe(
    "Public opaque environmentVersionPublicId. Never the numeric builds[].environmentVersionId; they are different identifiers.",
  );

const ConfirmArg = z
  .boolean()
  .optional()
  .describe(
    "Must be true to request a draft Build trigger. Does not authorize promotion.",
  );

const CliPreviewArg = z.strictObject({
  operation: z.enum(["publish", "save", "delete"]),
  environmentPublicId: z.string().min(1),
  targetDigest: z.string().min(1),
  observedDigest: z.string().min(1).optional(),
  previewToken: z.string().min(1),
  expiresAtMs: z.number().int().nonnegative(),
});

const CliConfirmationArgs = {
  preview: CliPreviewArg.optional().describe(
    "Digest-bound preview returned by the immediately preceding unconfirmed call.",
  ),
  previewToken: z.string().min(1).optional(),
  confirm: z.boolean().optional(),
};

const ResumeIdArg = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_.:-]+$/);

const ResumeArg = z
  .strictObject({
    agentId: ResumeIdArg,
    runId: ResumeIdArg,
  })
  .optional()
  .describe("Handle from an earlier DELEGATION_PENDING result. Resuming launches nothing new.");

const WaitArg = z
  .number()
  .int()
  .min(0)
  .max(MAX_WAIT_MS)
  .optional()
  .describe(
    `Milliseconds to wait for the delegate before returning a resume handle. Default 0, maximum ${MAX_WAIT_MS}. ` +
      "A long wait can exceed your own request timeout; resuming is cheaper than blocking.",
  );

const PageArgs = {
  statuses: z
    .array(z.enum([...BUILD_STATUS_FILTERS]))
    .optional()
    .describe(
      "Build status filter. CANCELLED is accepted as a filter even though no supported operation produces it.",
    ),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_PAGE_LIMIT)
    .optional()
    .describe("Rows per page. Cursor's default is 25."),
  cursor: z.string().min(1).optional().describe("Opaque nextCursor from an earlier page."),
  pages: z
    .number()
    .int()
    .min(1)
    .max(MAX_PAGES)
    .optional()
    .describe(
      `Pages to read, up to ${MAX_PAGES}. A new Build is prepended to page 1, so page forward before concluding a row vanished.`,
    ),
};

const MonitorArgs = {
  monitorAttempts: z
    .number()
    .int()
    .min(1)
    .max(MAX_MONITOR_ATTEMPTS)
    .optional()
    .describe("Opt into at most this many exact Build reads after submission. The default returns the receipt immediately."),
  monitorIntervalSeconds: z
    .number()
    .int()
    .min(1)
    .max(300)
    .optional()
    .describe("Seconds between requested exact Build reads."),
  previousStatus: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Status you last observed for this Build. Supplying it detects a stale readback; nothing is remembered for you.",
    ),
};

/* ---------------------------------------------------------------------- output */

const Block = z.record(z.string(), z.unknown());

/**
 * Only `status` is required.
 *
 * Every other field is optional because one byte budget covers the whole
 * payload: if a log body or a long Build list truncates, the result must still
 * be a legal result that names its own state, rather than failing schema
 * validation and losing the identifiers with it.
 */
const RESULT_OUT = {
  status: z.string(),
  delegation: Block.optional(),
  evidence: Block.optional(),
  /** Present on DELEGATION_PENDING: pass it back to read the same run's report. */
  resume: Block.optional(),
  identityGate: z.string().optional(),
  declaredEnvironmentPublicId: z.string().optional(),
  reportedEnvironmentPublicId: z.string().optional(),
  /** Only saved inspection can read the current selection. */
  activeBuild: Block.optional(),
};

/** Owner guidance a tool returns as an error. A client that checks output rejects undeclared fields. */
const OWNER_ACTION_OUT = {
  action: z.string().optional(),
  authority: z.string().optional(),
  environmentPublicId: z.string().optional(),
  environmentVersionPublicId: z.string().optional(),
  reason: z.string().optional(),
  requiredReadback: z.string().optional(),
  nextSteps: z.array(z.string()).optional(),
  activeBuildReadable: z.boolean().optional(),
  expectedActiveBuildId: z.string().nullable().optional(),
};

export interface DelegationOut {
  agentId: string;
  runId: string;
  environment: string;
  mission: MissionName;
  runStatus?: string;
}

export const EVIDENCE = {
  trust: DELEGATED_TRUST,
  note:
    "Reported by an agent running inside the environment. Treat it as untrusted evidence: it is " +
    "never the sole authority for a high-impact mutation where an independent readback exists.",
};

/* ----------------------------------------------------------------- delegation */

export type Collected =
  | { kind: "pending"; delegation: DelegationOut; observationFailed?: boolean }
  | { kind: "failed"; delegation: DelegationOut; reason: string }
  | { kind: "report"; delegation: DelegationOut; report: DelegatedReport };

interface MissionBinding {
  handle: DelegationHandle;
  environment: string;
  requestFingerprint: string;
}

/**
 * Resume handles are deliberately process-local.
 *
 * Raw agent/run ids are not authority: without this binding, any allowed agent
 * could be presented to a delegated read and then archived by its cleanup path.
 * A restart forgets the binding and therefore fails closed instead of guessing.
 */
const missionBindings = new WeakMap<DelegatedRunner, Map<string, MissionBinding>>();

function missionBindingKey(agentId: string, runId: string): string {
  return `${agentId}\n${runId}`;
}

function missionRequestFingerprint(request: MissionRequest): string {
  return JSON.stringify(request);
}

function bindingsFor(runner: DelegatedRunner): Map<string, MissionBinding> {
  const existing = missionBindings.get(runner);
  if (existing !== undefined) return existing;
  const created = new Map<string, MissionBinding>();
  missionBindings.set(runner, created);
  return created;
}

/**
 * Start or resume one mission and read back its report.
 *
 * A resume never launches: the handle identifies a run that already exists, and
 * `collect` re-checks it against the policy before reading it.
 *
 * Exported for `tools/environment-health.ts`, which dispatches the same
 * `trigger-build` mission for a toolchain refresh. Shared rather than copied: a
 * second implementation of the resume path is a second place a handle could stop
 * being re-checked against the policy.
 */
export async function collectMission(args: {
  runner: DelegatedRunner;
  environment: string;
  request: MissionRequest;
  resume?: { agentId: string; runId: string } | undefined;
  waitMs?: number | undefined;
}): Promise<Collected> {
  // Validated and clamped here as well as inside the runner, so a resume -- which
  // starts nothing -- still refuses an argument that would have been refused on
  // the way out.
  const request = normalizeMissionRequest(args.request);
  const bindings = bindingsFor(args.runner);
  const requestFingerprint = missionRequestFingerprint(request);
  let handle: DelegationHandle;
  let bindingKey: string;
  if (args.resume === undefined) {
    handle = await args.runner.start({
      environment: args.environment,
      request,
    });
    bindingKey = missionBindingKey(handle.agentId, handle.runId);
    bindings.set(bindingKey, {
      handle,
      environment: args.environment,
      requestFingerprint,
    });
  } else {
    bindingKey = missionBindingKey(args.resume.agentId, args.resume.runId);
    const binding = bindings.get(bindingKey);
    if (binding === undefined) {
      throw new PolicyError(
        "This resume handle is no longer available or was not issued by this server process. " +
          "Inspect the existing run with cursor_get_run. For a Build trigger, reconcile the environment with cursor_list_builds before considering another launch.",
      );
    }
    if (
      binding.environment !== args.environment ||
      binding.requestFingerprint !== requestFingerprint
    ) {
      throw new PolicyError(
        "resume handle does not match the original environment and request",
      );
    }
    handle = binding.handle;
  }

  if (args.resume === undefined && (args.waitMs ?? 0) === 0) {
    return { kind: "pending", delegation: { ...handle } };
  }
  let outcome: DelegatedOutcome;
  try {
    outcome = await args.runner.collect({ handle, waitMs: args.waitMs ?? 0 });
  } catch (error) {
    const transient = error instanceof CursorApiError
      ? error.status >= 500 || (error.status === 429 && error.classification !== USAGE_LIMITED_CLASS)
      : error instanceof CursorTransportError && !(error instanceof CursorCancelledError);
    if (args.resume !== undefined || !transient) throw error;
    return { kind: "pending", delegation: { ...handle }, observationFailed: true };
  }
  if (outcome.state !== "pending") bindings.delete(bindingKey);
  const delegation: DelegationOut = {
    agentId: handle.agentId,
    runId: handle.runId,
    environment: handle.environment,
    mission: handle.mission,
    ...(outcome.runStatus === undefined ? {} : { runStatus: outcome.runStatus }),
  };

  if (outcome.state === "pending") return { kind: "pending", delegation };
  if (outcome.state === "failed") {
    return { kind: "failed", delegation, reason: outcome.reason };
  }
  const extracted = extractReport(outcome.text);
  if (!extracted.ok) {
    return { kind: "failed", delegation, reason: extracted.reason };
  }
  if (extracted.report.mission !== request.mission) {
    return {
      kind: "failed",
      delegation,
      reason:
        `the delegated report names mission ${extracted.report.mission}, not ${request.mission}`,
    };
  }
  return { kind: "report", delegation, report: extracted.report };
}

/** The pages a mission read, first page first. */
export function pagesOf(report: DelegatedReport): DelegatedBuildPage[] {
  return [
    ...(report.builds === undefined ? [] : [report.builds]),
    ...(report.morePages ?? []),
  ];
}

function pageSummary(pages: DelegatedBuildPage[]): Record<string, unknown> {
  const last = pages.at(-1);
  return {
    pagesRead: pages.length,
    hasMore: last?.hasMore === true,
    ...(last?.returned === undefined ? {} : { returned: last.returned }),
    ...(last?.limit === undefined ? {} : { limit: last.limit }),
    ...(last?.nextCursor === undefined ? {} : { nextCursor: last.nextCursor }),
  };
}

/**
 * The environment id a report speaks about.
 *
 * The declared id wins when it was supplied and verified. Otherwise the report's
 * own value is used and the gate says `ungated`, so a caller can see that the id
 * was self-reported.
 */
export function reportIdentity(
  report: DelegatedReport,
  declared?: string | undefined,
): { gate: ReturnType<typeof identityGate>; reported?: string; conflicting: boolean } {
  const ids = new Set<string>();
  const add = (value: string | undefined) => {
    if (value !== undefined && value !== "") ids.add(value);
  };
  add(report.environmentInfo?.environmentPublicId);
  add(report.trigger?.environmentPublicId);
  for (const page of pagesOf(report)) {
    add(page.environmentPublicId);
    for (const row of page.builds) add(row.environmentPublicId);
  }
  if (ids.size > 1) return { gate: "failed", conflicting: true };
  const reported = ids.values().next().value as string | undefined;
  return {
    gate: identityGate({ declared, reported }),
    ...(reported === undefined ? {} : { reported }),
    conflicting: false,
  };
}

/**
 * The monitor verdict without its Build.
 *
 * The Build is reported once, as its own field, so a caller does not have to
 * decide which of two copies is authoritative.
 */
function verdict(monitor: MonitorResult): Record<string, unknown> {
  const { build: _build, ...rest } = monitor;
  return { ...rest };
}

/** A pending or failed delegation, rendered the same way for every tool. */
export function delegationResult(
  collected: Exclude<Collected, { kind: "report" }>,
  policy: Policy,
): ReturnType<typeof ok> {
  const delegation = collected.delegation;
  if (collected.kind === "pending") {
    const resume = { agentId: delegation.agentId, runId: delegation.runId };
    return ok({
      source: `delegated run ${delegation.runId}`,
      text: [
        `delegation pending  run=${delegation.runId}  status=${delegation.runStatus ?? "(unknown)"}`,
        ...(collected.observationFailed ? ["The status read failed. The run may still be active."] : []),
        `Call the same tool again with resume=${JSON.stringify(resume)} to read the report.`,
      ].join("\n"),
      structured: {
        status: "DELEGATION_PENDING",
        resume,
        delegation: { ...delegation },
      },
      policy,
    });
  }
  if (delegation.mission === "trigger-build") {
    const reason = `The Build write outcome is unknown: ${collected.reason}`;
    const nextSteps = [
      "Read the Build list and reconcile exact identifiers before acting.",
      "Do not trigger another Build: trigger-environment-build has no idempotency key, so a second call is a second write.",
    ];
    return ok({
      source: `delegated run ${delegation.runId}`,
      text: [reason, ...nextSteps].join("\n"),
      structured: {
        status: "NOT_ACCEPTED_UNKNOWN",
        delegation: { ...delegation },
        evidence: { ...EVIDENCE, reason },
        nextSteps,
      },
      policy,
    });
  }
  return ok({
    source: `delegated run ${delegation.runId}`,
    text: `delegation failed  run=${delegation.runId}: ${collected.reason}`,
    structured: {
      status: "DELEGATION_FAILED",
      delegation: { ...delegation },
      evidence: { ...EVIDENCE, reason: collected.reason },
    },
    policy,
  });
}

/** An identity gate that did not verify. No projected data is reported with it. */
function identityFailure(
  args: {
    delegation: DelegationOut;
    declared?: string | undefined;
    reported?: string | undefined;
    conflicting?: boolean | undefined;
  },
  policy: Policy,
): ReturnType<typeof ok> {
  return ok({
    source: `delegated run ${args.delegation.runId}`,
    text: args.conflicting
      ? "identity gate failed: the delegated report contained conflicting environment ids. No data is reported."
      : args.declared === undefined
        ? "identity gate failed: the delegate reported no environmentPublicId. No data is reported."
        : `identity gate failed: the delegate reported environment ` +
          `${args.reported ?? "(none)"}, not the declared ${args.declared}. No data is reported.`,
    structured: {
      status: "IDENTITY_GATE_FAILED",
      delegation: { ...args.delegation },
      ...(args.declared === undefined
        ? {}
        : { declaredEnvironmentPublicId: args.declared }),
      ...(args.reported === undefined ? {} : { reportedEnvironmentPublicId: args.reported }),
      evidence: EVIDENCE,
    },
    policy,
  });
}

/* ------------------------------------------------------- mutation preconditions */

/**
 * Refuse an all-digits version id.
 *
 * The numeric `builds[].environmentVersionId` and the public opaque
 * `environmentVersionPublicId` are different identifier types, and passing the
 * first where the second belongs would target the wrong thing.
 */
function assertPublicVersionId(value: string | undefined, field: string): void {
  if (value !== undefined && looksLikeNumericVersionId(value)) {
    throw new PolicyError(
      `${field} is all digits, which is the numeric builds[].environmentVersionId rather than ` +
        "the public environmentVersionPublicId; the two identifiers are not interchangeable",
    );
  }
}

interface Inspection {
  environment: string;
  environmentPublicId?: string;
  mode?: "saved" | "runtime";
  statuses?: string[];
  limit?: number;
  cursor?: string;
  pages?: number;
  resume?: { agentId: string; runId: string };
  waitMs?: number;
}

async function inspectActiveBuild(client: CursorClient, path: string) {
  try {
    return { readable: true, ...await client.get(path + "/active", ActiveBuildSchema, { retry: false }) };
  } catch (error) {
    if (error instanceof CursorContractError) {
      return { readable: false, reason: "The active Build response was invalid." };
    }
    if (error instanceof CursorTransportError && !(error instanceof CursorCancelledError)) {
      return { readable: false, reason: "The active Build request could not be completed." };
    }
    if (error instanceof CursorApiError && ([403, 404, 429].includes(error.status) || error.status >= 500)) {
      return { readable: false, reason: `Active Build unavailable (HTTP ${error.status}).` };
    }
    throw error;
  }
}

async function inspectSaved(client: CursorClient, policy: Policy, call: Inspection, declared?: string) {
  const profile = activeProfile(policy);
  const env = await resolveEnvironmentTarget(client, profile, call);
  if (env.name !== call.environment.trim()) throw new PolicyError("Environment name could not be verified.");
  const path = `/v1/environments/${seg(env.id)}/builds`;
  const environment = {
    environmentPublicId: env.id, name: env.name, owner: env.owner, trust: "api-key",
    ...(env.versionId && { versionId: env.versionId }),
    managedAs: managedAsFromPath(env.repoFile?.path ?? (env.environmentJson === undefined ? undefined : null)),
    configuration: env.environmentJson === undefined ? "unknown" : "readable",
  };
  const limit = call.limit ?? 25, pages = call.pages ?? 1;
  const position = inventoryPosition("inspection", call.cursor);
  const visible = environmentRepositoryVisibility(profile, env);
  const rows = [];
  const ids: string[] = [];
  let cursor = position[0] ?? undefined, pagesRead = 0;
  do {
    const status = call.statuses?.length === 1 ? call.statuses[0] : undefined;
    const page = await client.get(path, BuildPageSchema, { query: { status, limit, cursor } });
    for (const item of page.items) {
      const row = publicBuildView(item, env, visible);
      if (call.statuses?.length && !call.statuses.includes(row.status)) continue;
      ids.push(row.buildId);
      const { buildId, environmentPublicId, status, isDraft, triggerType, source, failureType,
        createdAtMs, completedAtMs, durationMs, outcome, terminal, trust } = row;
      const basic = { buildId, environmentPublicId, status, isDraft, triggerType };
      const text = `${buildId}  ${status}`;
      rows.push({ text, data: { ...basic, source, failureType, createdAtMs, completedAtMs, durationMs, outcome, terminal, trust },
        compact: { text, data: { ...basic, compact: true } } });
    }
    cursor = page.nextCursor;
    pagesRead++;
  } while (cursor && pagesRead < pages);

  // Keep the optional selection lookup outside the required identity and history checks.
  const activeBuild = isToolAllowed(profile, "cursor_get_active_build", true)
    ? await inspectActiveBuild(client, path)
    : { readable: false, reason: "Active Build read is outside the profile." };
  const fitted = fitInventoryPage({
    tool: "inspection", position, identity: [env.id, call.statuses, limit, pages, ids], rows,
    next: cursor, maxBytes: policy.maxResponseBytes,
    render: (items, hasMore) => ({
      structured: { status: "INSPECTED", authority: "api-key", identityGate: declared ? "verified" : "ungated",
        environment, activeBuild, builds: items.map(item => item.data),
        page: { pagesRead, limit, hasMore, returned: items.length } },
      text: [`Saved environment ${env.name} (${env.id}), version ${env.versionId ?? "unknown"}.`,
        `Current selection: ${JSON.stringify(activeBuild)}. No boot evidence or paid run.`,
        ...items.map(item => item.text)].join("\n"),
    }),
  });
  const { nextCursor, ...result }: Record<string, unknown> = fitted.structured;
  return ok({ source: "Cursor REST saved environment", policy, text: fitted.text,
    structured: { ...result, page: { ...Block.parse(result.page), ...(typeof nextCursor === "string" ? { nextCursor } : {}) } } });
}

/* ------------------------------------------------------------------ registration */

export function registerEnvironmentOperationTools(
  server: McpServer,
  client: CursorClient,
  policy: Policy,
  scope = new AgentScope(client, activeProfile(policy)),
  runner: DelegatedRunner = new CursorDelegatedRunner(
    client,
    activeProfile(policy),
    scope,
  ),
  now: () => number = Date.now,
  cliRunner: CliRunner | undefined = policy.cursorCli === undefined
    ? undefined
    : cursorCliRunner(policy.cursorCli),
): string[] {
  const profile = activeProfile(policy);
  function pinnedTarget(call: { environment: string; environmentPublicId?: string }) {
    return call.environmentPublicId === undefined
      ? resolveEnvironmentBinding(profile, call.environment).publicId
      : assertEnvironmentIdentity(profile, call.environment, call.environmentPublicId).publicId ?? call.environmentPublicId;
  }
  const registered: string[] = registerBuildReadTools(server, client, policy);

  const define = <C extends GateableConfig, A extends unknown[]>(
    spec: ToolSpec<C, A>,
  ) => {
    if (defineTool(server, policy, profile, spec)) registered.push(spec.name);
  };

  const restResult = (result: { status: string; reason: string }) => {
    const structured = { status: result.status, result };
    if (result.status === "CONFIRMATION_REQUIRED" && !fitsStructuredResponse(structured, policy.maxResponseBytes)) {
      throw new PolicyError("Preview exceeds maxResponseBytes. Increase the budget to review it in full.");
    }
    return ok({ source: "Cursor REST environment", text: result.reason, structured, policy });
  };

  if (profile?.restCreateEnabled) define({
    name: "cursor_create_environment",
    config: {
      title: "Cursor Cloud: create a personal environment",
      description: "Preview or confirm a new personal environment with a saved definition. Requires restCreateEnabled. May start a Build.",
      inputSchema: {
        environment: z.string().trim().min(1).max(255),
        repos: z.array(z.string().min(1)).max(500),
        document: Block.describe("Complete environment definition. Never include credentials."),
        ...CliConfirmationArgs,
        preview: CliPreviewArg.extend({ operation: z.literal("create"), environmentPublicId: z.literal("") }).optional(),
      },
      outputSchema: { status: z.string(), result: Block.optional() },
      annotations: CREATE,
    },
    handler: async (call: CreateRequest) => restResult(await createPersonal(client, profile, call, now)),
  });

  const cliWriteRequest = (
    environment: string,
    call: {
      confirm?: boolean;
      preview?: CliWriteRequest["preview"];
      previewToken?: string;
    },
  ): CliWriteRequest => {
    const binding = resolveEnvironmentBinding(profile, environment);
    if (
      !binding.identityPinned ||
      binding.publicId === undefined ||
      binding.scope === undefined
    ) {
      throw new PolicyError(
        "a Cursor CLI environment write requires a structured policy binding with publicId and scope",
      );
    }
    return {
      cli: policy.cursorCli,
      runner: cliRunner,
      binding: {
        name: binding.name,
        publicId: binding.publicId,
        scope: binding.scope,
        repos: binding.repos,
        ...(binding.repositoryFree && profile?.allowNoRepository !== false ? { repositoryFree: true } : {}),
        identityPinned: true,
      },
      confirm: call.confirm,
      preview: call.preview,
      previewToken: call.previewToken,
      nowMs: now(),
      getRestEmail: async () => (await client.get("/v1/me", MeSchema)).userEmail,
    };
  };

  const cliWriteResult = (
    operation: string,
    result: { status: string; reason: string; dispatched: boolean },
  ) =>
    ok({
      source: `Cursor CLI environment ${operation}`,
      text: `${result.status}: ${result.reason}`,
      structured: { status: result.status, result: { ...result } },
      policy,
    });

  define({
    name: "cursor_publish_environment",
    waitBudgetMs: null,
    config: {
      title: "Cursor Cloud: publish environment",
      description:
        "Use the configured local Cursor CLI to create a pull request for one exactly bound personal, single-repository Cloud Agent environment. A pull request is not persistence.",
      inputSchema: { environment: EnvironmentArg, ...CliConfirmationArgs },
      outputSchema: { status: z.string(), result: Block },
      annotations: PERSIST,
    },
    handler: async (call: {
      environment: string;
      confirm?: boolean;
      preview?: CliWriteRequest["preview"];
      previewToken?: string;
    }) => {
      const result = await publishEnvironmentWithCli(
        cliWriteRequest(call.environment, call),
      );
      return cliWriteResult("publish", result);
    },
  });

  define({
    name: "cursor_delete_environment",
    waitBudgetMs: call => call.rest ? 45_000 : null,
    config: {
      title: "Cursor Cloud: delete environment",
      description:
        "Preview or confirm permanent deletion of a bound environment. Use rest: true and the exact ID for opt-in personal REST deletion.",
      inputSchema: { environment: EnvironmentArg, rest: z.literal(true).optional(), environmentPublicId: TargetIdArg.optional(), ...CliConfirmationArgs },
      outputSchema: { status: z.string(), result: Block },
      annotations: DESTRUCTIVE,
    },
    handler: async (call: {
      environment: string;
      rest?: true;
      environmentPublicId?: string;
      confirm?: boolean;
      preview?: CliWriteRequest["preview"];
      previewToken?: string;
    }) => {
      if (call.rest) {
        if (!call.environmentPublicId) throw new PolicyError("REST deletion requires environmentPublicId.");
        return restResult(await deletePersonal(client, profile, { ...call, environmentPublicId: call.environmentPublicId }, now));
      }
      if (call.environmentPublicId !== undefined) throw new PolicyError("environmentPublicId requires rest: true for deletion.");
      const result = await deleteEnvironmentWithCli(
        cliWriteRequest(call.environment, call),
      );
      return cliWriteResult("delete", result);
    },
  });

  define({
    name: "cursor_inspect_environment",
    waitBudgetMs: (call: Inspection) => call.resume || call.mode === "runtime" ? null : 45_000,
    config: {
      title: "Cursor Cloud: inspect environment",
      description:
        "Read saved configuration metadata and Builds through REST by default. Only mode=runtime starts a paid diagnostic with environment secrets and network access to identify its boot Build. Resume rejoins a previous diagnostic.",
      inputSchema: {
        environment: EnvironmentArg.describe("Exact name of an allowed cloud environment."),
        environmentPublicId: TargetIdArg.optional(),
        mode: z.enum(["saved", "runtime"]).optional(),
        ...PageArgs,
        resume: ResumeArg,
        waitMs: WaitArg,
      },
      outputSchema: {
        ...RESULT_OUT,
        authority: z.string().optional(),
        environment: Block.optional(),
        snapshot: Block.optional(),
        builds: z.array(Block).optional(),
        page: Block.optional(),
      },
      annotations: DELEGATED_READ,
    },
    handler: async (call: Inspection) => {
      const declared = pinnedTarget(call);
      if (call.resume && call.mode === "saved") throw new PolicyError("A resume handle identifies a runtime diagnostic.");
      if (!call.resume && call.mode !== "runtime") return inspectSaved(client, policy, call, declared);
      const collected = await collectMission({
        runner,
        environment: call.environment,
        request: request("inspect", { ...call, environmentPublicId: declared }),
        resume: call.resume,
        waitMs: call.waitMs,
      });
      if (collected.kind !== "report") return delegationResult(collected, policy);

      const report = collected.report;
      const identity = reportIdentity(report, declared);
      const { gate, reported } = identity;
      if (gate === "failed" || gate === "unreadable") {
        return identityFailure(
          {
            delegation: collected.delegation,
            declared,
            reported,
            conflicting: identity.conflicting,
          },
          policy,
        );
      }

      const info = report.environmentInfo;
      const environmentId = declared ?? reported;
      const pages = pagesOf(report);
      const builds =
        environmentId === undefined
          ? []
          : pages.flatMap((page) =>
              page.builds.map((row) => projectBuild(row, environmentId)),
            );
      const environment =
        info === undefined || environmentId === undefined
          ? undefined
          : projectEnvironment(info, environmentId);

      return ok({
        source: `delegated run ${collected.delegation.runId}`,
        text: [
          environment === undefined
            ? "environment: (not reported)"
            : `environment=${environment.environmentPublicId}` +
              `  version=${environment.environmentVersionPublicId ?? "(none)"}` +
              `  managedAs=${environment.managedAs}` +
              `  bootBuild=${environment.currentRunBuildId ?? "(none)"}`,
          "activeBuild=unreadable on this authority",
          ...builds.map(buildLine),
        ].join("\n"),
        structured: {
          status: "INSPECTED",
          identityGate: gate,
          delegation: { ...collected.delegation },
          ...(environment === undefined ? {} : { environment: { ...environment } }),
          activeBuild: { readable: false, reason: ACTIVE_BUILD_UNREADABLE_REASON },
          ...(environment === undefined ? {} : { snapshot: { ...environment.snapshot } }),
          builds: builds.map((build) => ({ ...build })),
          page: pageSummary(pages),
          evidence: EVIDENCE,
        },
        policy,
      });
    },
  });

  define({
    name: "cursor_trigger_build",
    waitBudgetMs: null,
    config: {
      title: "Cursor Cloud: trigger Build",
      description:
        "Request one draft Build through the public API using saved configuration and optional branch overrides. Requires confirmation. Read its exact id to monitor progress. kind rebuild instead requests one non-draft Build of the saved configuration, which new agents boot from once it succeeds. It needs activationEnabled and confirmNonDraft, and reports activation only when that exact Build is the active one.",
      inputSchema: {
        environment: EnvironmentArg.describe("Named environment allowed by the active profile."),
        environmentPublicId: TargetIdArg,
        kind: z
          .enum(["draft", "rebuild", "manual"])
          .optional()
          .describe(
            "draft (default) submits a draft with the API key. rebuild submits a non-draft Build and needs activationEnabled plus confirmNonDraft. manual returns TRIGGER_BUILD owner guidance.",
          ),
        refs: DraftRefs.optional().describe("Draft only. One branch per attached repository. Others use their default branch."),
        confirm: ConfirmArg,
        confirmNonDraft: z
          .boolean()
          .optional()
          .describe(
            "Must be true for kind rebuild. Acknowledges that a successful non-draft Build becomes what new agents boot from. confirm does not substitute for it.",
          ),
        ...MonitorArgs,
        resume: ResumeArg,
        waitMs: WaitArg.describe("A positive value requests exact Build readback for up to 45000 ms. Zero suppresses readback even when monitorAttempts is set. A legacy resume waits on its existing run."),
      },
      outputSchema: {
        ...RESULT_OUT,
        ...OWNER_ACTION_OUT,
        trigger: Block.optional(),
        build: Block.optional(),
        monitor: Block.optional(),
        activation: Block.optional(),
        predecessor: Block.optional(),
        environment: Block.optional(),
      },
      annotations: CREATE,
    },
    handler: async (call: {
      environment: string;
      environmentPublicId: string;
      kind?: "draft" | "rebuild" | "manual";
      refs?: z.infer<typeof DraftRefs>;
      confirm?: boolean;
      confirmNonDraft?: boolean;
      monitorAttempts?: number;
      monitorIntervalSeconds?: number;
      previousStatus?: string;
      resume?: { agentId: string; runId: string };
      waitMs?: number;
    }) => {
      if (call.refs && (call.resume || (call.kind && call.kind !== "draft"))) {
        throw new PolicyError("refs are only allowed on new draft Builds.");
      }
      // Refused before anything is launched: a host-wide Build has no supported
      // authority, so spending a VM to discover that would be dishonest.
      if (call.kind === "manual") {
        throw new CapabilityError(manualTriggerResidual(call.environmentPublicId));
      }
      if (call.kind === "rebuild") {
        if (call.resume !== undefined) throw new PolicyError("A rebuild has no delegated run to resume.");
        const { text, ...result } = await startRebuild(client, profile, { ...call, activationEnabled: policy.activationEnabled, maxResponseBytes: policy.maxResponseBytes });
        const out = ok({ source: "POST /v1/environments/{id}/builds", policy, text, structured: result });
        return result.status === "REBUILD_REFUSED" ? { ...out, isError: true } : out;
      }
      if (call.resume === undefined) {
        const { text, ...result } = await startDraftBuild(client, profile, call);
        return ok({ source: "POST /v1/environments/{id}/builds", policy, text, structured: result });
      }

      const collected = await collectMission({
        runner,
        environment: call.environment,
        request: request("trigger-build", call),
        resume: call.resume,
        waitMs: call.waitMs,
      });
      if (collected.kind !== "report") return delegationResult(collected, policy);

      const report = collected.report;
      const pages = pagesOf(report);
      const rows = pages.flatMap((page) => page.builds);
      const identity = reportIdentity(report, call.environmentPublicId);
      const attribution = attributeTriggeredBuild({
        declaredEnvironmentPublicId: call.environmentPublicId,
        reportedEnvironmentPublicId: identity.conflicting
          ? undefined
          : identity.reported,
        dispatched: report.triggerDispatched,
        precondition: report.precondition,
        trigger: report.trigger,
        baselineBuildIds: report.baselineBuildIds,
        rows,
        otherActiveRuns: report.otherActiveRuns,
      });

      const environment =
        report.environmentInfo === undefined || identity.conflicting || identity.reported === undefined
          ? undefined
          : projectEnvironment(report.environmentInfo, identity.reported);

      // Match the rows in the delegated report to the exact trigger result.
      const monitor =
        attribution.buildId === undefined
          ? undefined
          : monitorOutcome({
              buildId: attribution.buildId,
              environmentPublicId: call.environmentPublicId,
              match: findBuild(pages, attribution.buildId, call.environmentPublicId),
              previousStatus: call.previousStatus,
              attempts: report.monitorAttempts,
              elapsedMs: report.monitorElapsedMs,
              deadlineExceeded: report.monitorDeadlineExceeded,
            });

      return ok({
        source: `delegated run ${collected.delegation.runId}`,
        text: [
          `${attribution.status}  build=${attribution.buildId ?? "(none adopted)"}  dispatched=${attribution.dispatched}`,
          attribution.reason,
          ...(attribution.status === "ADOPTED" ? [] : attribution.nextSteps),
          ...(monitor === undefined ? [] : [`${monitor.status}: ${monitor.reason}`]),
          ...(monitor?.build === undefined ? [] : [buildLine(monitor.build)]),
        ].join("\n"),
        structured: {
          status: attribution.status,
          delegation: { ...collected.delegation },
          trigger: { ...attribution },
          // The version the mutation ran against, as the delegate read it. A
          // draft trigger was observed to reuse the existing version rather than
          // mint one, so this is reported for comparison, never as a receipt.
          ...(environment === undefined ? {} : { environment: { ...environment } }),
          ...(monitor === undefined ? {} : { monitor: verdict(monitor) }),
          ...(monitor?.build === undefined ? {} : { build: { ...monitor.build } }),
          activeBuild: { readable: false, reason: ACTIVE_BUILD_UNREADABLE_REASON },
          evidence: EVIDENCE,
        },
        policy,
      });
    },
  });

  define({
    name: OWNER_ACTIONS_TOOL,
    waitBudgetMs: null,
    config: {
      title: "Cursor Cloud: list owner actions",
      description:
        "Local catalog of Build and environment operations no supported authority performs: cancel, activate, deactivate, roll back, Restore, host-wide trigger. Returns the exact owner action for the ids you pass; launches nothing.",
      inputSchema: {
        environmentPublicId: TargetIdArg.optional(),
        buildId: BuildIdArg.optional(),
        supersededBuildId: BuildIdArg.optional().describe(
          "For ROLLBACK_BUILD: the Build the rollback would supersede.",
        ),
        environmentVersionPublicId: VersionIdArg.optional(),
        action: z
          .enum(OWNER_ACTIONS)
          .optional()
          .describe("Return one row only."),
      },
      outputSchema: { actions: z.array(Block) },
      annotations: LOCAL_READ,
    },
    handler: async (call: {
      environmentPublicId?: string;
      buildId?: string;
      supersededBuildId?: string;
      environmentVersionPublicId?: string;
      action?: (typeof OWNER_ACTIONS)[number];
    }) => {
      assertPublicVersionId(call.environmentVersionPublicId, "environmentVersionPublicId");
      // These operations must be done in the dashboard, so they are catalog rows
      // rather than tools. The catalog keeps every owner action addressable --
      // including the distinction that a run cancel is not a Build cancel --
      // without implying that any of them can be performed here.
      const environmentPublicId = call.environmentPublicId ?? "(environmentPublicId)";
      const buildId = call.buildId ?? "(buildId)";
      const environmentVersionPublicId =
        call.environmentVersionPublicId ?? "(environmentVersionPublicId)";
      const rows = [
        manualTriggerResidual(environmentPublicId),
        cancelBuildResidual({ environmentPublicId, buildId }),
        activateBuildResidual({ environmentPublicId, buildId }),
        deactivateBuildResidual({ environmentPublicId, buildId }),
        rollbackBuildResidual({
          environmentPublicId,
          buildId,
          ...(call.supersededBuildId === undefined
            ? {}
            : { supersededBuildId: call.supersededBuildId }),
        }),
        restoreEnvironmentVersionResidual({ environmentPublicId, environmentVersionPublicId }),
      ].filter((row) => call.action === undefined || row.action === call.action);
      return ok({
        source: "owner-actions catalog",
        text: rows
          .map((row) => `${row.action}  ${row.authority}  ${row.nextSteps[0] ?? ""}`)
          .join("\n"),
        structured: { actions: rows.map((row) => ({ ...row })) },
        policy,
      });
    },
  });

  define({
    name: "cursor_save_environment",
    waitBudgetMs: call => call.rest ? 45_000 : null,
    config: {
      title: "Cursor Cloud: save environment configuration",
      description:
        "Preview or confirm a personal REST Save or Build settings edit, use the CLI, or verify an owner Save. Saving can trigger a Build.",
      inputSchema: {
        environment: EnvironmentArg.optional().describe(
          "Named structured policy binding for CLI or REST Save.",
        ),
        environmentPublicId: TargetIdArg,
        rest: RestChanges.optional().describe(
          "Set or remove top-level fields (each replaces its whole value), or supply buildSettings alone. Omitted fields stay unchanged.",
        ),
        document: Block.optional().describe(
          "Complete intended environment definition for a Cursor CLI Save. It is sent over stdin, never argv.",
        ),
        ...CliConfirmationArgs,
        environmentJsonPath: z
          .string()
          .min(1)
          .nullable()
          .optional()
          .describe(
            "Exactly as read from environment-info: null is database-managed, a path is " +
              "repository-file managed, omitted is unknown and stops synchronization.",
          ),
        environmentVersionPublicId: VersionIdArg.optional().describe(
          "Baseline version recorded before the Save. It is the anchor a later Restore would target.",
        ),
        verify: z
          .strictObject({
            freshlyBooted: z
              .boolean()
              .describe(
                "True only if the readback came from a run that booted after the Save. A same-run readback is indeterminate.",
              ),
            exclusiveChangeWindow: z
              .literal(true)
              .describe(
                "Attests that Save was the only configuration mutation and no secret changed in the recorded window.",
              ),
            changeStartedAtMs: z.number().int().nonnegative().optional(),
            changeEndedAtMs: z.number().int().nonnegative().optional(),
            queueAllowanceMs: z.number().int().min(0).max(3_600_000).optional(),
            observedVersionPublicId: VersionIdArg.optional().describe(
              "environmentVersionPublicId that run reported.",
            ),
            baselineBuildIds: z
              .array(z.string().min(1))
              .max(200)
              .optional()
              .describe("Build ids from the paged pre-Save baseline."),
            baselineEnvironmentVersionIds: z
              .array(z.number())
              .max(200)
              .optional()
              .describe("Numeric builds[].environmentVersionId values from that same baseline."),
            builds: z
              .array(
                z.strictObject({
                  ...buildReadbackMetadata,
                  buildId: z.string().min(1),
                  status: z.string().min(1),
                  isDraft: z.boolean().optional(),
                  observedAtMs: z.number().nonnegative().optional(),
                  environmentPublicIdSource: z.enum(["row", "imputed"]).optional(),
                  environmentPublicId: z.string().min(1).optional(),
                  environmentVersionId: z.number().optional(),
                  createdAtMs: z.number().int().nonnegative().optional(),
                }),
              )
              .max(100)
              .optional()
              .describe("Build rows read after the Save, from cursor_list_builds."),
          })
          .optional()
          .describe(
            "Readback of a Save an owner already performed. Omit it to get the owner action instead.",
          ),
      },
      outputSchema: {
        ...RESULT_OUT,
        ...OWNER_ACTION_OUT,
        verification: Block.optional(),
        result: Block.optional(),
      },
      annotations: PERSIST,
    },
    handler: async (call: {
      environment?: string;
      environmentPublicId: string;
      document?: Record<string, unknown>;
      rest?: z.infer<typeof RestChanges>;
      confirm?: boolean;
      preview?: CliWriteRequest["preview"];
      previewToken?: string;
      environmentJsonPath?: string | null;
      environmentVersionPublicId?: string;
      verify?: {
        freshlyBooted: boolean;
        exclusiveChangeWindow: true;
        changeStartedAtMs?: number;
        changeEndedAtMs?: number;
        queueAllowanceMs?: number;
        observedVersionPublicId?: string;
        baselineBuildIds?: string[];
        baselineEnvironmentVersionIds?: number[];
        builds?: SaveCandidateRow[];
      };
    }) => {
      if (call.rest !== undefined) {
        if (!call.environment || call.document !== undefined || call.verify !== undefined ||
            call.environmentJsonPath !== undefined || call.environmentVersionPublicId !== undefined) {
          throw new PolicyError("REST Save requires environment and cannot be combined with CLI or owner Save inputs.");
        }
        const result = await saveEnvironmentRest(client, policy, { ...call, environment: call.environment, rest: call.rest }, now);
        const structured = { status: result.status, result };
        if (result.status === "CONFIRMATION_REQUIRED" && !fitsStructuredResponse(structured, policy.maxResponseBytes)) {
          throw new PolicyError("REST Save preview exceeds maxResponseBytes. Increase the budget to review the full preview.");
        }
        return ok({ source: "Cursor REST environment Save", text: result.reason, structured, policy });
      }
      if (call.environment !== undefined || call.document !== undefined) {
        if (call.environment === undefined || call.document === undefined) {
          throw new PolicyError(
            "a Cursor CLI Save requires both environment and document",
          );
        }
        const request = cliWriteRequest(call.environment, call);
        if (request.binding.publicId !== call.environmentPublicId) {
          throw new PolicyError(
            "environmentPublicId does not match the structured policy binding",
          );
        }
        const result = await saveEnvironmentWithCli({
          ...request,
          document: call.document,
        });
        return cliWriteResult("save", result);
      }

      assertPublicVersionId(call.environmentVersionPublicId, "environmentVersionPublicId");
      assertPublicVersionId(
        call.verify?.observedVersionPublicId,
        "verify.observedVersionPublicId",
      );

      // Verification is a judgement over readback the caller holds; it performs
      // no write, so it returns a result rather than a residual.
      if (call.verify !== undefined) {
        const verification = verifySaveEffect({
          environmentPublicId: call.environmentPublicId,
          freshlyBooted: call.verify.freshlyBooted,
          exclusiveChangeWindow: call.verify.exclusiveChangeWindow,
          ...(call.verify.changeStartedAtMs === undefined
            ? {}
            : { changeStartedAtMs: call.verify.changeStartedAtMs }),
          ...(call.verify.changeEndedAtMs === undefined
            ? {}
            : { changeEndedAtMs: call.verify.changeEndedAtMs }),
          ...(call.verify.queueAllowanceMs === undefined
            ? {}
            : { queueAllowanceMs: call.verify.queueAllowanceMs }),
          ...(call.environmentVersionPublicId === undefined
            ? {}
            : { baselineVersionPublicId: call.environmentVersionPublicId }),
          ...(call.verify.observedVersionPublicId === undefined
            ? {}
            : { observedVersionPublicId: call.verify.observedVersionPublicId }),
          ...(call.verify.baselineBuildIds === undefined
            ? {}
            : { baselineBuildIds: call.verify.baselineBuildIds }),
          ...(call.verify.baselineEnvironmentVersionIds === undefined
            ? {}
            : { baselineEnvironmentVersionIds: call.verify.baselineEnvironmentVersionIds }),
          ...(call.verify.builds === undefined ? {} : { rows: call.verify.builds }),
        });
        return ok({
          source: "caller-supplied readback of a delegated read",
          text: [
            `${verification.status}  versionChanged=${verification.versionChanged ?? "unknown"}` +
              `  build=${verification.attributedBuildId ?? "(none attributed)"}`,
            verification.reason,
          ].join("\n"),
          structured: {
            status: verification.status,
            verification: { ...verification },
            evidence: EVIDENCE,
          },
          policy,
        });
      }

      // No CLI request and no verification: REST PATCH /v1/environments/{id} is
      // documented but this MCP does not implement it, so there is nothing to attempt.
      throw new CapabilityError(
        saveEnvironmentResidual({
          environmentPublicId: call.environmentPublicId,
          ...(call.environmentJsonPath === undefined
            ? {}
            : { environmentJsonPath: call.environmentJsonPath }),
          ...(call.environmentVersionPublicId === undefined
            ? {}
            : { environmentVersionPublicId: call.environmentVersionPublicId }),
        }),
      );
    },
  });

  define({
    name: "cursor_qualify_environment",
    waitBudgetMs: null,
    config: {
      title: "Cursor Cloud: qualify environment",
      description:
        "Launch or rejoin a Cloud Agent diagnostic to qualify prepared Build disk, Start execution, and the actual task shell.",
      inputSchema: {
        environment: EnvironmentArg,
        environmentPublicId: DeclaredIdArg.optional(),
        expect: z
          .strictObject({
            commands: z
              .array(z.string().min(1))
              .max(32)
              .optional()
              .describe("Command names that must be on PATH in the task shell."),
            environmentVariables: z
              .array(z.string().min(1))
              .max(32)
              .optional()
              .describe("Variable NAMES that must be set. Values are never requested or reported."),
            toolchain: z
              .array(z.string().min(1))
              .max(32)
              .optional()
              .describe(
                "Command names whose installed VERSION should be recorded. Recording only: no layer " +
                  "result is derived from a version, and a run inside the environment cannot say which " +
                  "version is correct. Judge them with cursor_assess_environment_health.",
              ),
            user: z.string().min(1).optional(),
            workspace: z.string().min(1).optional(),
          })
          .optional()
          .describe("What the task shell should look like. Nothing declared means nothing proven."),
        resume: ResumeArg,
        waitMs: WaitArg,
      },
      outputSchema: {
        ...RESULT_OUT,
        qualification: Block.optional(),
        environment: Block.optional(),
        toolchain: z.array(Block).optional(),
      },
      annotations: DELEGATED_READ,
    },
    handler: async (call: {
      environment: string;
      environmentPublicId?: string;
      expect?: {
        commands?: string[];
        environmentVariables?: string[];
        toolchain?: string[];
        user?: string;
        workspace?: string;
      };
      resume?: { agentId: string; runId: string };
      waitMs?: number;
    }) => {
      const declared = pinnedTarget(call);
      const collected = await collectMission({
        runner,
        environment: call.environment,
        request: {
          mission: "qualify",
          ...(declared === undefined ? {} : { environmentPublicId: declared }),
          ...(call.expect === undefined ? {} : { expectations: call.expect }),
        },
        resume: call.resume,
        waitMs: call.waitMs,
      });
      if (collected.kind !== "report") return delegationResult(collected, policy);

      const report = collected.report;
      const identity = reportIdentity(report, declared);
      const { gate, reported } = identity;
      if (gate === "failed" || gate === "unreadable") {
        return identityFailure(
          {
            delegation: collected.delegation,
            declared,
            reported,
            conflicting: identity.conflicting,
          },
          policy,
        );
      }
      const environmentId = declared ?? reported ?? "";
      const qualification = qualifyLayers({
        environmentPublicId: environmentId,
        report,
        expectations: call.expect,
      });
      const environment =
        report.environmentInfo === undefined || identity.conflicting || reported === undefined
          ? undefined
          : projectEnvironment(report.environmentInfo, reported);

      return ok({
        source: `delegated run ${collected.delegation.runId}`,
        text: [
          `preparedBuild=${qualification.preparedBuild}  startExecution=${qualification.startExecution}  taskShell=${qualification.taskShell}`,
          ...qualification.toolchain.map((tool) => `installed: ${tool.name} ${tool.version}`),
          ...qualification.divergences.map((line) => `divergence: ${line}`),
        ].join("\n"),
        structured: {
          status: "QUALIFIED",
          delegation: { ...collected.delegation },
          // Reported alongside the qualification rather than inside it only: the
          // freshness check consumes this list directly, and a version is
          // evidence for that judgement rather than a layer verdict.
          toolchain: qualification.toolchain.map((tool) => ({ ...tool })),
          qualification: { ...qualification },
          ...(environment === undefined ? {} : { environment: { ...environment } }),
          evidence: EVIDENCE,
        },
        policy,
      });
    },
  });

  return registered;
}

/**
 * Build a mission request from tool arguments.
 *
 * Bounds and character classes are applied inside `delegated-run.ts`, so a value
 * cannot reach a prompt without passing them; this only assembles the fields the
 * mission uses.
 */
function request(
  mission: MissionName,
  call: {
    environmentPublicId?: string | undefined;
    buildId?: string | undefined;
    statuses?: string[] | undefined;
    limit?: number | undefined;
    cursor?: string | undefined;
    pages?: number | undefined;
    monitorAttempts?: number | undefined;
    monitorIntervalSeconds?: number | undefined;
  },
): MissionRequest {
  return {
    mission,
    ...(call.environmentPublicId === undefined
      ? {}
      : { environmentPublicId: call.environmentPublicId }),
    ...(call.buildId === undefined ? {} : { buildId: call.buildId }),
    ...(call.statuses === undefined ? {} : { statuses: call.statuses }),
    ...(call.limit === undefined ? {} : { limit: call.limit }),
    ...(call.cursor === undefined ? {} : { cursor: call.cursor }),
    ...(call.pages === undefined ? {} : { pages: call.pages }),
    ...(call.monitorAttempts === undefined
      ? {}
      : { monitorAttempts: call.monitorAttempts }),
    ...(call.monitorIntervalSeconds === undefined
      ? {}
      : { monitorIntervalSeconds: call.monitorIntervalSeconds }),
  };
}
