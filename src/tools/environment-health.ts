/**
 * Environment Build health and toolchain freshness: the MCP boundary.
 *
 * Two tools, and the split between them is the point.
 *
 * `cursor_assess_environment_health` is the **cheap check**. It launches nothing,
 * calls nothing, reads no clock unless the caller withholds `asOfMs`, and judges
 * only readback the caller already holds. It is annotated read-only, so `read:*`
 * grants it, and it is the tool an external scheduler runs: it returns a
 * `FreshnessState` and a stable `exitCode` that cron, launchd, or a CI step can
 * branch on without this server keeping any state for it. Running it twice over an
 * unchanged environment is a no-op both times, because it never writes.
 *
 * `cursor_refresh_environment_toolchain` is the **write**, and it is the same
 * judgement plus one dispatch. It refuses to spend a Build unless that judgement
 * establishes toolchain drift *and* the caller passes `confirm: true`: an
 * unchanged environment, a failing Build pipeline, unsaved configuration, or
 * missing evidence each return the withheld reason and dispatch nothing. When it
 * does dispatch, it uses the same confirmed REST submission as `cursor_trigger_build`.
 * Boot selection, when supplied, comes from a separate active Build read.
 *
 * Neither tool stores anything. The caller holds the baseline anchors and the
 * recorded toolchain versions between calls, exactly as every other Environment
 * Operations tool requires.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { AgentScope } from "../agent-scope.js";
import type { CursorClient } from "../client.js";
import type { Policy } from "../config.js";
import { activeProfile } from "../config.js";
import { startDraftBuild } from "../draft-build.js";
import { ActiveBuildSchema } from "../public-build.js";
import {
  CursorDelegatedRunner,
  MAX_MONITOR_ATTEMPTS,
  MAX_WAIT_MS,
  type DelegatedRunner,
} from "../delegated-run.js";
import {
  assessEnvironmentFreshness,
  type FreshnessAssessment,
  type HealthBuildRow,
  type SourceAnchor,
  type ToolchainExpectation,
} from "../environment-health.js";
import {
  attributeTriggeredBuild,
  buildLine,
  findBuild,
  monitorOutcome,
  type BuildView,
  type ToolchainObservation,
} from "../environment-operations.js";
import { PolicyError } from "../errors.js";
import { CREATE, LOCAL_READ } from "./annotations.js";
import {
  collectMission,
  delegationResult,
  pagesOf,
  reportIdentity,
} from "./environment-operations.js";
import type { GateableConfig, ToolSpec } from "./register.js";
import { defineTool } from "./register.js";
import { ok } from "./result.js";
import { buildReadbackMetadata } from "./builds.js";

/* ------------------------------------------------------------------- arguments */

const Block = z.record(z.string(), z.unknown());

/** Bounds on caller-supplied readback. Every one of these is a ceiling. */
const MAX_ROWS = 200;
const MAX_TOOLS = 32;

const TargetIdArg = z
  .string()
  .min(1)
  .describe(
    "environmentPublicId declared out of band before the call. An id a run reported about itself is not a substitute.",
  );

// Project the fields used for assessment from a full public Build row.
const BuildRowArg = z
  .strictObject({
    ...buildReadbackMetadata,
    environmentPublicIdSource: z.enum(["row", "imputed"]).optional(),
    observedAtMs: z.number().int().nonnegative().optional(),
    buildId: z.string().min(1),
    status: z
      .string()
      .min(1)
      .describe("status verbatim. An unrecognised value is never read as success."),
    environmentPublicId: z.string().min(1).optional(),
    source: z.string().min(1).optional(),
    isDraft: z
      .boolean()
      .optional()
      .describe("A draft contributes to pipeline health when the active readback selects its exact id."),
  })
  .describe("A Build row as cursor_list_builds reported it.");

const SourceAnchorArg = z
  .strictObject({
    environmentVersionPublicId: z
      .string()
      .min(1)
      .optional()
      .describe("Public opaque version. Never the numeric builds[].environmentVersionId."),
    definitionDigest: z
      .string()
      .min(1)
      .optional()
      .describe("Digest from cursor_inspect_environment_definition. Never the definition text."),
    commitSha: z
      .string()
      .min(1)
      .optional()
      .describe("Default-branch commit of .cursor/environment.json, for a repository-file managed environment."),
  })
  .describe("One end of a source comparison. Both ends must supply the same anchor to be compared.");

const ActiveReadback = z.object({
  status: z.literal("READ"),
  authority: z.literal("api-key"),
  environmentPublicId: TargetIdArg,
  activeBuild: ActiveBuildSchema.and(z.object({ readable: z.literal(true) })),
});

const HEALTH_INPUT = {
  environmentPublicId: TargetIdArg,
  activeBuildReadback: ActiveReadback.optional().describe("Structured result from cursor_get_active_build for this environment."),
  builds: z
    .array(BuildRowArg)
    .max(MAX_ROWS)
    .optional()
    .describe("Build rows from cursor_list_builds, newest first."),
  buildsConclusive: z
    .boolean()
    .optional()
    .describe(
      "True only when the last page you read reported hasMore: false. Otherwise an absent row may just be unpaged.",
    ),
  asOfMs: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe("Instant to age the newest successful Build against. Defaults to now."),
  environmentJsonPath: z
    .string()
    .min(1)
    .nullable()
    .optional()
    .describe(
      "Exactly as read from environment-info: null is database-managed, a path is repository-file managed.",
    ),
  baseline: SourceAnchorArg.optional().describe(
    "Source anchors you recorded when the environment was last known good.",
  ),
  observed: SourceAnchorArg.optional().describe("The same anchors as they read now."),
  toolchain: z
    .strictObject({
      observed: z
        .array(z.strictObject({ name: z.string().min(1), version: z.string().min(1) }))
        .max(MAX_TOOLS)
        .optional()
        .describe("Installed versions, as cursor_qualify_environment recorded them."),
      expect: z
        .array(
          z.strictObject({
            name: z.string().min(1),
            expectedVersion: z.string().min(1).optional(),
            upstreamVersion: z
              .string()
              .min(1)
              .optional()
              .describe("A current upstream version you obtained elsewhere. This server fetches none."),
          }),
        )
        .max(MAX_TOOLS)
        .optional()
        .describe(
          "What each tool's version should be. A name with neither reference is recorded, not judged.",
        ),
    })
    .optional(),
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
    .describe("Seconds between exact Build reads."),
};

const ResumeIdArg = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_.:-]+$/);

const ResumeArg = z
  .strictObject({ agentId: ResumeIdArg, runId: ResumeIdArg })
  .optional()
  .describe("Handle from an earlier DELEGATION_PENDING result. Resuming launches nothing new.");

const WaitArg = z
  .number()
  .int()
  .min(0)
  .max(MAX_WAIT_MS)
  .optional()
  .describe(
    "A positive value requests exact Build readback for up to 45000 ms. Zero suppresses readback even when monitorAttempts is set. A legacy resume waits on its existing run.",
  );

/**
 * Only `status` is required, for the same reason as every other Environment
 * Operations result: one byte budget covers the whole payload, and a truncated
 * result must still be a legal result that names its own state. A pending
 * delegation carries no assessment at all, and that is a legal result too.
 */
const ASSESSMENT_OUT = {
  status: z.string(),
  /** Stable process exit code for an external scheduler. */
  exitCode: z.number().optional(),
  state: z.string().optional(),
  environmentPublicId: z.string().optional(),
  build: Block.optional(),
  source: Block.optional(),
  toolchain: Block.optional(),
  refresh: Block.optional(),
  activeBuild: Block.optional(),
  reason: z.string().optional(),
  nextSteps: z.array(z.string()).optional(),
  evidence: Block.optional(),
};

interface HealthCall {
  environmentPublicId: string;
  activeBuildReadback?: z.infer<typeof ActiveReadback>;
  builds?: HealthBuildRow[];
  buildsConclusive?: boolean;
  asOfMs?: number;
  environmentJsonPath?: string | null;
  baseline?: SourceAnchor;
  observed?: SourceAnchor;
  toolchain?: {
    observed?: ToolchainObservation[];
    expect?: ToolchainExpectation[];
  };
}

/**
 * Run the judgement over one call's arguments.
 *
 * `now` is injected rather than read here so the two tools share one clock and a
 * test can pin it: an age is the only part of this assessment that depends on
 * when it ran.
 */
function assess(
  call: HealthCall,
  refreshRequested: boolean,
  now: () => number,
): FreshnessAssessment {
  const readback = call.activeBuildReadback;
  if (readback && readback.environmentPublicId !== call.environmentPublicId) {
    throw new PolicyError("The active Build readback identifies a different environment.");
  }
  return assessEnvironmentFreshness({
    environmentPublicId: call.environmentPublicId,
    activeBuild: readback && { readable: true, buildId: readback.activeBuild.type === "build" ? readback.activeBuild.buildId : null },
    asOfMs: call.asOfMs ?? now(),
    refreshRequested,
    ...(call.builds === undefined ? {} : { builds: call.builds }),
    ...(call.buildsConclusive === undefined
      ? {}
      : { buildsConclusive: call.buildsConclusive }),
    ...(call.environmentJsonPath === undefined
      ? {}
      : { environmentJsonPath: call.environmentJsonPath }),
    ...(call.baseline === undefined ? {} : { baseline: call.baseline }),
    ...(call.observed === undefined ? {} : { observed: call.observed }),
    ...(call.toolchain?.observed === undefined
      ? {}
      : { toolchainObserved: call.toolchain.observed }),
    ...(call.toolchain?.expect === undefined
      ? {}
      : { toolchainExpectations: call.toolchain.expect }),
  });
}

/** The assessment as structured output, identifiers and verdict first. */
function assessmentFields(assessment: FreshnessAssessment, unreadReason = assessment.activeBuildReason): Record<string, unknown> {
  const activeBuildReason = assessment.activeBuild.readable ? assessment.activeBuildReason : unreadReason;
  return {
    state: assessment.state,
    exitCode: assessment.exitCode,
    environmentPublicId: assessment.environmentPublicId,
    build: { ...assessment.build, activeBuildReason },
    source: { ...assessment.source },
    toolchain: { ...assessment.toolchain },
    refresh: { ...assessment.refresh },
    activeBuild: { ...assessment.activeBuild, reason: activeBuildReason },
    reason: assessment.reason,
    nextSteps: [...assessment.nextSteps],
  };
}

function assessmentLines(assessment: FreshnessAssessment): string[] {
  return [
    `${assessment.state}  exitCode=${assessment.exitCode}  build=${assessment.build.health}` +
      `  source=${assessment.source.drift}  toolchain=${assessment.toolchain.drift}`,
    `latestSucceeded=${assessment.build.latestSucceededBuildId ?? "(none)"}` +
      `  trigger=${assessment.build.triggerType ?? "(unreported)"}` +
      `  ageDays=${assessment.build.ageDays ?? "(unknown)"}`,
    assessment.activeBuild.readable
      ? `activeBuild=${assessment.activeBuild.buildId ?? "(default image)"} (caller-supplied readback)`
      : "activeBuild=unreadable on this authority",
    assessment.reason,
    `refresh=${assessment.refresh.disposition}: ${assessment.refresh.reason}`,
    ...assessment.toolchain.findings.map(
      (entry) => `${entry.name}: ${entry.verdict}  ${entry.reason}`,
    ),
  ];
}

/* ---------------------------------------------------------------- registration */

export function registerEnvironmentHealthTools(
  server: McpServer,
  client: CursorClient,
  policy: Policy,
  scope = new AgentScope(client, activeProfile(policy)),
  runner: DelegatedRunner = new CursorDelegatedRunner(
    client,
    activeProfile(policy),
    scope,
  ),
  now: () => number = () => Date.now(),
): string[] {
  const profile = activeProfile(policy);
  const registered: string[] = [];

  const define = <C extends GateableConfig, A extends unknown[]>(
    spec: ToolSpec<C, A>,
  ) => {
    if (defineTool(server, policy, profile, spec)) registered.push(spec.name);
  };

  define({
    name: "cursor_assess_environment_health",
    config: {
      title: "Cursor Cloud: assess environment health and freshness",
      description:
        "Locally judge Cloud Agent Build health, source drift, and toolchain drift from readback you hold. Launches nothing and returns a scheduler exit code.",
      inputSchema: HEALTH_INPUT,
      outputSchema: ASSESSMENT_OUT,
      annotations: LOCAL_READ,
    },
    handler: async (call: HealthCall) => {
      // refreshRequested is false: this tool never asks for a Build, so an
      // established drift reads as WITHHELD with the exact next call rather than
      // as something this tool was about to do.
      const assessment = assess(call, false, now);
      return ok({
        source: "caller-supplied freshness observations",
        text: assessmentLines(assessment).join("\n"),
        structured: {
          status: assessment.state,
          ...assessmentFields(assessment),
          evidence: { assessment: "caller-supplied" },
        },
        policy,
      });
    },
  });

  define({
    name: "cursor_refresh_environment_toolchain",
    waitBudgetMs: null,
    config: {
      title: "Cursor Cloud: refresh environment toolchain",
      description:
        "Request one draft Build through REST when toolchain drift is established and confirmed. An unchanged, stale-by-source, failing, or unproven environment is withheld.",
      inputSchema: {
        environment: z
          .string()
          .min(1)
          .describe(
            "Named environment allowed by the active profile.",
          ),
        ...HEALTH_INPUT,
        confirm: z
          .boolean()
          .optional()
          .describe(
            "Must be true to dispatch. Required only when drift is established; a no-op needs no confirmation.",
          ),
        ...MonitorArgs,
        resume: ResumeArg,
        waitMs: WaitArg,
      },
      outputSchema: {
        ...ASSESSMENT_OUT,
        authority: z.literal("api-key").optional(),
        delegation: Block.optional(),
        resume: Block.optional(),
        trigger: Block.optional(),
        monitor: Block.optional(),
        refreshBuild: Block.optional(),
      },
      annotations: CREATE,
    },
    handler: async (
      call: HealthCall & {
        environment: string;
        confirm?: boolean;
        monitorAttempts?: number;
        monitorIntervalSeconds?: number;
        resume?: { agentId: string; runId: string };
        waitMs?: number;
      },
    ) => {
      const assessment = assess(call, true, now);

      // Judged before anything is launched. An unchanged environment, a failing
      // pipeline, unsaved configuration, and missing evidence all stop here, so
      // none of them can spend a VM or a Build discovering that.
      if (assessment.refresh.disposition !== "ELIGIBLE") {
        const status =
          assessment.refresh.disposition === "NOT_NEEDED"
            ? "REFRESH_NOT_NEEDED"
            : "REFRESH_WITHHELD";
        return ok({
          source: "caller-supplied freshness observations",
          text: [
            `${status}  ${assessment.state}  exitCode=${assessment.exitCode}`,
            assessment.refresh.reason,
            ...assessment.refresh.nextSteps.map((step) => `next: ${step}`),
          ].join("\n"),
          structured: {
            status,
            ...assessmentFields(assessment),
            evidence: { assessment: "caller-supplied" },
          },
          policy,
        });
      }

      // Only an eligible refresh needs confirmation, and it needs it explicitly:
      // the trigger has no idempotency key, so this is the last gate before a
      // write that cannot be taken back.
      if (!call.resume && call.confirm !== true) {
        throw new PolicyError(
          "cursor_refresh_environment_toolchain requires confirm: true, because it dispatches one " +
            "Build and the trigger has no idempotency key",
        );
      }

      if (!call.resume) {
        const draft = await startDraftBuild(client, profile, call);
        const refreshBuild = "build" in draft ? draft.build : undefined;
        const awaitingDraftReadback = draft.status === "ADOPTED" && !refreshBuild &&
          "monitor" in draft && draft.monitor?.status !== "NOT_REQUESTED";
        const status = awaitingDraftReadback ? "DRAFT_STATUS_UNVERIFIED" : draft.status;
        return ok({
          source: "POST /v1/environments/{id}/builds",
          policy,
          text: [draft.text, awaitingDraftReadback ? "Draft status requires exact Build readback." : "",
            `Toolchain drift: ${assessment.toolchain.driftedNames.join(", ")}`].filter(Boolean).join("\n"),
          structured: {
            status,
            trigger: draft.trigger,
            authority: draft.authority,
            evidence: { assessment: "caller-supplied",
              ...(draft.trigger.dispatched === true ? { receipt: "api-key" } : {}),
              ...(refreshBuild ? { buildReadback: "api-key" } : {}) },
            ...assessmentFields(assessment, draft.activeBuild.reason),
            nextSteps: draft.trigger.nextSteps,
            refresh: {
              ...assessment.refresh,
              dispatched: draft.trigger.dispatched,
              reason: draft.trigger.reason,
              nextSteps: draft.trigger.nextSteps,
            },
            ...("monitor" in draft ? { monitor: draft.monitor } : {}),
            ...(refreshBuild ? { refreshBuild } : {}),
          },
        });
      }

      const collected = await collectMission({
        runner,
        environment: call.environment,
        request: {
          mission: "trigger-build",
          environmentPublicId: call.environmentPublicId,
          ...(call.monitorAttempts === undefined
            ? {}
            : { monitorAttempts: call.monitorAttempts }),
          ...(call.monitorIntervalSeconds === undefined
            ? {}
            : { monitorIntervalSeconds: call.monitorIntervalSeconds }),
        },
        resume: call.resume,
        waitMs: call.waitMs,
      });
      if (collected.kind !== "report") return delegationResult(collected, policy);

      const report = collected.report;
      const pages = pagesOf(report);
      const identity = reportIdentity(report, call.environmentPublicId);
      const attribution = attributeTriggeredBuild({
        declaredEnvironmentPublicId: call.environmentPublicId,
        reportedEnvironmentPublicId: identity.conflicting ? undefined : identity.reported,
        dispatched: report.triggerDispatched,
        precondition: report.precondition,
        trigger: report.trigger,
        baselineBuildIds: report.baselineBuildIds,
        rows: pages.flatMap((page) => page.builds),
        otherActiveRuns: report.otherActiveRuns,
      });

      const monitor =
        attribution.buildId === undefined
          ? undefined
          : monitorOutcome({
              buildId: attribution.buildId,
              environmentPublicId: call.environmentPublicId,
              match: findBuild(pages, attribution.buildId, call.environmentPublicId),
              attempts: report.monitorAttempts,
              elapsedMs: report.monitorElapsedMs,
              deadlineExceeded: report.monitorDeadlineExceeded,
            });
      // The Build is reported once, as its own field, so a caller does not have
      // to decide which of two copies is authoritative.
      let verdict: Record<string, unknown> | undefined;
      let monitoredBuild: BuildView | undefined;
      if (monitor !== undefined) {
        const { build, ...rest } = monitor;
        verdict = { ...rest };
        monitoredBuild = build;
      }

      const draftVerified =
        attribution.status === "ADOPTED" && attribution.isDraft === true;
      const refreshStatus =
        attribution.status === "ADOPTED" && !draftVerified
          ? "DRAFT_STATUS_UNVERIFIED"
          : attribution.status;
      const refreshExecution = {
        ...assessment.refresh,
        dispatched: attribution.dispatched,
        priorActiveBuild: "unverified",
      };

      return ok({
        source: `delegated run ${collected.delegation.runId}`,
        text: [
          `${refreshStatus}  build=${attribution.buildId ?? "(none adopted)"}  dispatched=${attribution.dispatched}`,
          `toolchain drift: ${assessment.toolchain.driftedNames.join(", ")}`,
          attribution.reason,
          ...(attribution.status === "ADOPTED" ? [] : attribution.nextSteps),
          ...(monitor === undefined ? [] : [`${monitor.status}: ${monitor.reason}`]),
          ...(monitoredBuild === undefined ? [] : [buildLine(monitoredBuild)]),
          ...(draftVerified
            ? [
                "The trigger reported isDraft=true. Booting new agents from it requires a separate activation.",
              ]
            : attribution.status === "ADOPTED"
              ? [
                  "The trigger did not prove isDraft=true. Do not treat this Build as a safe refresh, do not retry, and reconcile the exact buildId.",
                ]
              : []),
        ].join("\n"),
        structured: {
          status: refreshStatus,
          ...assessmentFields(assessment),
          refresh: refreshExecution,
          delegation: { ...collected.delegation },
          trigger: { ...attribution },
          ...(monitor === undefined ? {} : { monitor: { ...verdict } }),
          ...(monitoredBuild === undefined
            ? {}
            : { refreshBuild: { ...monitoredBuild } }),
          evidence: { assessment: "caller-supplied", triggerReport: "delegated-untrusted" },
        },
        policy,
      });
    },
  });

  return registered;
}
