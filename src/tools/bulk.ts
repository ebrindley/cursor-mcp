import { waitFor } from "../wait.js";
import { requestScope } from "../request-context.js";
/**
 * Bulk archive/unarchive/delete jobs: plan, start, status, cancel.
 *
 * Start returns at once; the job runs in this process at the pace set by the
 * policy `bulk` block (see `src/bulk-job.ts`). Start and cancel are gated like
 * any mutating tool; plan and status are reads. Pacing settings grant nothing.
 *
 * Start keeps one registration rule for every action, so a profile that lists it
 * for archiving is unaffected. A delete is gated at call time instead: it needs
 * `deleteEnabled` and a profile that names `cursor_delete_agent`, exactly what
 * registering that tool would need, so this path grants nothing that tool lacks.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { AgentScope } from "../agent-scope.js";
import { BulkJobs, type BulkItem, type BulkJob, type Clock, realClock } from "../bulk-job.js";
import type { CursorClient } from "../client.js";
import { currentRequestSignal } from "../client.js";
import type { Policy } from "../config.js";
import { activeProfile, bulkSettings, isToolAllowed } from "../config.js";
import { KEEP_REASONS, type PlanBuild, type PlanItem, PlanStore } from "../cleanup-plan.js";
import { PolicyError } from "../errors.js";
import { CANCEL, DESTRUCTIVE, READ } from "./annotations.js";
import type { GateableConfig, ToolSpec } from "./register.js";
import { defineTool } from "./register.js";
import { ok, structuredCost } from "./result.js";

const ITEM_STATES = [
  "pending",
  "inFlight",
  "retrying",
  "done",
  "denied",
  "unresolved",
  "failed",
  "uncertain",
  "notSubmitted",
  "skipped",
] as const;

/** Starting a job: not idempotent (a second start is refused while one runs). */
const START = CANCEL;
const MAX_WAIT_S = 40;
const MAX_PAGE = 200;
const DEFAULT_PAGE = 50;
/** Listing a large account and reading thin summaries takes minutes, not the usual 45 seconds. */
const PLAN_BUDGET_MS = 5 * 60_000;

const PlanId = z.string().regex(/^plan-[0-9a-f-]{36}$/).describe("Plan id from cursor_plan_agent_cleanup.");

const JobId = z.string().regex(/^bulk-[0-9a-f-]{36}$/).describe("Job id from cursor_start_bulk_job.");

function itemLine(item: BulkItem): string {
  return [item.agentId, item.state, item.code, item.httpStatus]
    .filter((part) => part !== undefined)
    .join(" ");
}

function planItemLine(item: PlanItem): string {
  return [item.agentId, item.decision, item.reason, item.status, item.createdAt, item.prUrl]
    .filter((part) => part !== undefined)
    .join(" ");
}

function summaryLine(job: BulkJob): string {
  const s = job.snapshot();
  const counts = Object.entries(s.counts)
    .filter(([, n]) => n > 0)
    .map(([state, n]) => `${state}=${n}`)
    .join(" ");
  return (
    `${s.jobId} ${s.action} ${s.state}${s.stopReason ? ` (${s.stopReason})` : ""}: ` +
    `${counts || "no agents"} of ${s.total}`
  );
}

export function registerBulkTools(
  server: McpServer,
  client: CursorClient,
  policy: Policy,
  scope: Pick<AgentScope, "pinChecks" | "classify" | "classifyForDelete" | "resolve" | "enforcing">,
  clock: Clock = realClock,
): string[] {
  const profile = activeProfile(policy);
  const settings = bulkSettings(policy);
  const jobs = new BulkJobs(client, scope, settings, clock);
  const plans = new PlanStore(clock);
  const registered: string[] = [];
  const define = <C extends GateableConfig, A extends unknown[]>(spec: ToolSpec<C, A>) => {
    if (defineTool(server, policy, profile, spec)) registered.push(spec.name);
  };

  /** One page of items, shrunk until the whole result fits the response budget. */
  const view = (job: BulkJob, offset: number, limit: number, state?: string) => {
    const matching = state === undefined ? job.items : job.items.filter((i) => i.state === state);
    let size = limit;
    for (;;) {
      const page = matching.slice(offset, offset + size);
      const next = offset + page.length < matching.length ? offset + page.length : undefined;
      const structured = {
        ...job.snapshot(),
        items: page,
        matching: matching.length,
        ...(next === undefined ? {} : { nextOffset: next }),
      };
      if (size <= 1 || structuredCost(structured) <= policy.maxResponseBytes) {
        return ok({
          source: `bulk job ${job.jobId}`,
          text: [summaryLine(job), ...page.map(itemLine), ...(next === undefined ? [] : [`(more: nextOffset=${next})`])].join("\n"),
          structured,
          policy,
        });
      }
      size = Math.max(1, Math.floor(size / 2));
    }
  };

  /**
   * A plan build's state. Only a ready plan carries counts and rows: a build that
   * is running or failed shows progress and a reason, never a partial listing.
   */
  const planView = (plan: PlanBuild, offset: number, limit: number, decision?: "delete" | "keep") => {
    const head = {
      planId: plan.planId,
      state: plan.state,
      ...(plan.reason === undefined ? {} : { reason: plan.reason }),
      createdAt: new Date(plan.createdAt).toISOString(),
      ...(plan.expiresAt === undefined ? {} : { expiresAt: new Date(plan.expiresAt).toISOString() }),
      options: plan.options,
      progress: plan.progress,
    };
    if (plan.state !== "ready") {
      const p = plan.progress;
      const detail = p.total === undefined ? `${p.agents} agents listed` : `${p.done ?? 0} of ${p.total}`;
      const text = plan.state === "building"
        ? `${plan.planId} building: ${p.phase}, ${detail}`
        : `${plan.planId} failed: ${plan.reason ?? "unknown"}`;
      return ok({ source: `cleanup plan ${plan.planId}`, text, structured: head, policy });
    }
    const matching = decision === undefined ? plan.items : plan.items.filter((i) => i.decision === decision);
    let size = limit;
    for (;;) {
      const page = matching.slice(offset, offset + size);
      const next = offset + page.length < matching.length ? offset + page.length : undefined;
      const structured = {
        ...head,
        total: plan.total,
        counts: plan.counts,
        keepReasons: plan.keepReasons,
        withheld: plan.withheld,
        ...(plan.artifacts === undefined ? {} : { artifacts: plan.artifacts }),
        items: page,
        matching: matching.length,
        ...(next === undefined ? {} : { nextOffset: next }),
      };
      const reasons = KEEP_REASONS.filter((r) => plan.keepReasons[r] > 0)
        .map((r) => `${r}=${plan.keepReasons[r]}`).join(" ");
      const text = [
        `${plan.planId} ready: delete=${plan.counts.delete} keep=${plan.counts.keep}${reasons ? ` (${reasons})` : ""} of ${plan.total}; expires ${structured.expiresAt}`,
        ...page.map(planItemLine),
        ...(next === undefined ? [] : [`(more: nextOffset=${next})`]),
      ].join("\n");
      if (size <= 1 || (structuredCost(structured) <= policy.maxResponseBytes
        && Buffer.byteLength(text) <= policy.maxResponseBytes)) {
        return ok({ source: `cleanup plan ${plan.planId}`, text, structured, policy });
      }
      size = Math.max(1, Math.floor(size / 2));
    }
  };

  const lookup = (jobId: string): BulkJob => {
    const job = jobs.get(jobId);
    if (job === undefined) {
      throw new Error(`no bulk job ${jobId} in this server; jobs do not survive a restart`);
    }
    return job;
  };

  define({
    name: "cursor_plan_agent_cleanup",
    config: {
      title: "Cursor Cloud: plan agent cleanup",
      description:
        "Preview which agents a bulk delete would remove, without changing anything. Without planId it starts a background build and returns its planId at once (state building); read it again with planId until state is ready, or pass waitSeconds to wait. A build lists every agent the key can see, archived included, and reads the latest run of each candidate, so a large account takes minutes. An agent is a delete candidate only when it is archived, older than olderThanDays, has no pull request (unless includeWithPr), has no active run and is inside the profile. A ready plan returns counts, keepReasons and paged items; pass its planId to cursor_start_bulk_job with action delete.",
      inputSchema: {
        olderThanDays: z.number().int().min(0).max(3650).optional()
          .describe("Keep agents created more recently than this (default 1)."),
        includeWithPr: z.boolean().optional()
          .describe("Also delete agents that have a pull request (default false)."),
        checkArtifacts: z.boolean().optional()
          .describe("Count saved artifacts for each delete candidate (one read each; default false)."),
        planId: PlanId.optional()
          .describe("Read or page an existing plan instead of building one; the filter inputs are then refused."),
        waitSeconds: z.number().int().min(0).max(MAX_WAIT_S).optional()
          .describe(`Wait up to this long (max ${MAX_WAIT_S}s) for the build to finish first.`),
        decision: z.enum(["delete", "keep"]).optional().describe("Only items with this decision."),
        offset: z.number().int().min(0).optional(),
        limit: z.number().int().min(0).max(MAX_PAGE).optional()
          .describe(`Items per page (default ${DEFAULT_PAGE}; 0 for counts only).`),
      },
      annotations: READ,
    },
    handler: async (args: {
      olderThanDays?: number;
      includeWithPr?: boolean;
      checkArtifacts?: boolean;
      planId?: string;
      waitSeconds?: number;
      decision?: "delete" | "keep";
      offset?: number;
      limit?: number;
    }) => {
      let plan: PlanBuild;
      if (args.planId !== undefined) {
        if (args.olderThanDays !== undefined || args.includeWithPr !== undefined || args.checkArtifacts !== undefined) {
          throw new Error("planId reads a stored plan; olderThanDays, includeWithPr and checkArtifacts only apply when building one");
        }
        plan = plans.get(args.planId);
      } else {
        plan = plans.start(
          { client, scope, settings, clock },
          {
            olderThanDays: args.olderThanDays ?? 1,
            includeWithPr: args.includeWithPr ?? false,
            checkArtifacts: args.checkArtifacts ?? false,
          },
        );
      }
      if (plan.state === "building" && (args.waitSeconds ?? 0) > 0) {
        const wait = requestScope(args.waitSeconds! * 1000);
        try { await waitFor(wait, () => plan.done); } finally { wait.dispose(); }
      }
      return planView(plan, args.offset ?? 0, args.limit ?? DEFAULT_PAGE, args.decision);
    },
  });

  // A delete is gated at call time so archive-only profiles register the tool as
  // before; it is marked destructive only where a delete could actually run.
  const deleteReachable = policy.deleteEnabled && isToolAllowed(profile, "cursor_delete_agent", false);

  define({
    name: "cursor_start_bulk_job",
    config: {
      title: "Cursor Cloud: start bulk archive/unarchive/delete",
      description:
        `Archive, unarchive or delete up to ${settings.maxAgents} agents in the background, paced under Cursor's rate limits. Returns a job id at once; read progress with cursor_get_bulk_job. ` +
        "Delete is permanent: it needs deleteEnabled, a profile that names cursor_delete_agent, and confirm: true. Give agentIds, or the planId of a ready plan from cursor_plan_agent_cleanup to delete that plan's delete items. By default an agent that is no longer archived is skipped (requireArchived).",
      inputSchema: {
        action: z.enum(["archive", "unarchive", "delete"]),
        agentIds: z
          .array(z.string().min(1).max(128))
          .min(1)
          .max(settings.maxAgents)
          .optional()
          .describe("Exact agent ids (bc-<uuid>). Repeats are processed once."),
        planId: PlanId.optional().describe("Delete only: the delete items of a ready plan, instead of agentIds."),
        confirm: z.boolean().optional().describe("Delete only: must be true."),
        requireArchived: z.boolean().optional()
          .describe("Delete only (default true): skip an agent that is not archived when it is reached."),
      },
      annotations: deleteReachable ? DESTRUCTIVE : START,
    },
    handler: async (args: {
      action: "archive" | "unarchive" | "delete";
      agentIds?: string[];
      planId?: string;
      confirm?: boolean;
      requireArchived?: boolean;
    }) => {
      if ((args.agentIds === undefined) === (args.planId === undefined)) {
        throw new Error("give exactly one of agentIds or planId");
      }
      if (args.action !== "delete") {
        if (args.planId !== undefined || args.confirm !== undefined || args.requireArchived !== undefined) {
          throw new Error("planId, confirm and requireArchived apply only to action delete");
        }
        return view(jobs.start(args.action, args.agentIds!), 0, 0);
      }
      // Before any read, so a refused call costs no request.
      if (args.confirm !== true) {
        throw new PolicyError(
          "delete requires confirm: true; it permanently removes the agents and their run history",
        );
      }
      if (!deleteReachable) {
        throw new PolicyError(
          "delete needs deleteEnabled in the policy and a profile that permits cursor_delete_agent",
        );
      }
      let agentIds = args.agentIds;
      let excludePullRequests = false;
      if (args.planId !== undefined) {
        const plan = plans.ready(args.planId);
        agentIds = plan.items.filter((item) => item.decision === "delete").map((item) => item.agentId);
        if (agentIds.length === 0) throw new Error(`plan ${args.planId} has no delete items`);
        // A plan that kept agents with a pull request must not delete one that gained one since.
        excludePullRequests = !plan.options.includeWithPr;
      }
      const job = jobs.start("delete", agentIds!, {
        requireArchived: args.requireArchived ?? true,
        excludePullRequests,
      });
      return view(job, 0, 0);
    },
  });

  define({
    name: "cursor_get_bulk_job",
    config: {
      title: "Cursor Cloud: bulk job status",
      description:
        "Status and per-agent results of a bulk job. waitSeconds returns early when the job finishes.",
      inputSchema: {
        jobId: JobId,
        waitSeconds: z.number().int().min(0).max(MAX_WAIT_S).optional()
          .describe(`Wait up to this long (max ${MAX_WAIT_S}s) for the job to finish first.`),
        state: z.enum(ITEM_STATES).optional().describe("Only items in this state."),
        offset: z.number().int().min(0).optional(),
        limit: z.number().int().min(0).max(MAX_PAGE).optional()
          .describe(`Items per page (default ${DEFAULT_PAGE}; 0 for counts only).`),
      },
      annotations: READ,
    },
    handler: async (args: {
      jobId: string;
      waitSeconds?: number;
      state?: (typeof ITEM_STATES)[number];
      offset?: number;
      limit?: number;
    }) => {
      const job = lookup(args.jobId);
      if (!job.finished && (args.waitSeconds ?? 0) > 0) {
        const scope = requestScope(args.waitSeconds! * 1000);
        try { await waitFor(scope, () => job.done); } finally { scope.dispose(); }
      }
      return view(job, args.offset ?? 0, args.limit ?? DEFAULT_PAGE, args.state);
    },
  });

  define({
    name: "cursor_cancel_bulk_job",
    config: {
      title: "Cursor Cloud: cancel bulk job",
      description:
        "Stop starting new agents. Requests already sent finish; completed changes are not reverted.",
      inputSchema: { jobId: JobId },
      annotations: CANCEL,
    },
    handler: async (args: { jobId: string }) => {
      const job = lookup(args.jobId);
      job.cancel();
      return view(job, 0, 0);
    },
  });

  if (registered.length > 0) {
    const onclose = server.server.onclose;
    server.server.onclose = () => {
      jobs.close();
      plans.close();
      onclose?.();
    };
  }
  return registered;
}
