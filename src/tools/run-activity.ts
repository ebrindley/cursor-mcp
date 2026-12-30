import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { AgentScope } from "../agent-scope.js";
import { currentRequestProgress, currentRequestSignal, CursorCancelledError, seg, type CursorClient } from "../client.js";
import { activeProfile, type Policy } from "../config.js";
import { MAX_STREAM_EVENTS, RESUME_ID } from "../run-stream.js";
import { isTerminal, RunSchema } from "../schemas.js";
import { defineTool } from "./register.js";
import { PolicyError } from "../errors.js";
import { READ } from "./annotations.js";
import { fitsStructuredResponse, ok } from "./result.js";
import { capBytes, sanitize, wrap } from "../untrusted.js";
import { requestScope, withWaitScope } from "../request-context.js";
import { within } from "../wait.js";

const durationMs = z.number().int().min(1).max(30_000).default(10_000);
const output = {
  activity: z.object({
    earlierOmitted: z.number().int(),
    recent: z.array(z.discriminatedUnion("type", [
      z.object({ type: z.literal("status"), status: z.string() }),
      z.object({ type: z.literal("tool_call"), callId: z.string(), name: z.string(), status: z.string() }),
    ])),
  }).optional(),
  excerpt: z.string().optional(), pagingBlocked: z.literal(true).optional(), nextStep: z.string().optional(),
  retentionSeconds: z.number().optional(), eventsRead: z.number(), bytesRead: z.number(),
  done: z.boolean(), truncated: z.boolean(), stopReason: z.string(), replayRequired: z.boolean(),
  statusVerified: z.boolean(),
};
const agentId = z.string().max(128).regex(/^[A-Za-z0-9_-]+$/);
const agentCursor = z.strictObject({ agentId, eventId: z.string().regex(RESUME_ID) });
const agentInput = z.strictObject({ agentId, durationMs, agentCursor: agentCursor.optional() });

export function registerRunActivityTool(server: McpServer, client: CursorClient, policy: Policy, scope: AgentScope, exportAvailable = false): string[] {
  const names: string[] = [];
  let openAgentStreams = 0;
  if (defineTool(server, policy, activeProfile(policy), {
    name: "cursor_tail_run",
    waitBudgetMs: null,
    config: {
      title: "Cursor Cloud: recent run activity",
      description: "Read a bounded run activity excerpt. Pass lastEventId back to resume; without it Cursor replays from the beginning. Status is checked separately. Does not cancel the cloud run.",
      inputSchema: {
        agentId: z.string().min(1).max(128), runId: z.string().min(1).max(128),
        lastEventId: z.string().regex(RESUME_ID).optional(),
        durationMs,
      },
      outputSchema: {
        ...output, lastEventId: z.string().optional(), status: z.string().optional(), terminal: z.boolean().optional(),
      },
      annotations: READ,
    },
    handler: (args: { agentId: string; runId: string; durationMs: number; lastEventId?: string }) => observe(args),
  })) names.push("cursor_tail_run");
  if (defineTool(server, policy, activeProfile(policy), {
    name: "cursor_tail_agent",
    waitBudgetMs: null,
    config: {
      title: "Cursor Cloud: agent activity across runs",
      description: "Read activity across runs and coordinator messages. Without agentCursor, start at the beginning of the newest retained run. The first page may miss recent events. Pass this agent's agentCursor to continue. Use cursor_get_run for a known run's status or result.",
      inputSchema: agentInput,
      outputSchema: { ...output, agentCursor: agentCursor.optional(), runAttribution: z.literal("unknown") },
      annotations: READ,
    },
    handler: async (args: z.infer<typeof agentInput>) => {
      if (args.agentCursor && args.agentCursor.agentId !== args.agentId) {
        throw new PolicyError("Use the cursor returned for this agent.");
      }
      if (openAgentStreams >= 50) throw new PolicyError("This server already has 50 agent stream reads in progress.");
      openAgentStreams++;
      try {
        return await observe({ agentId: args.agentId, durationMs: args.durationMs, lastEventId: args.agentCursor?.eventId });
      } finally { openAgentStreams--; }
    },
  })) names.push("cursor_tail_agent");
  return names;

  async function observe(args: { agentId: string; runId?: string; durationMs: number; lastEventId?: string | undefined }) {
    const agentWide = args.runId === undefined;
    const kind = agentWide ? "agent" : "run";
    // Includes scope resolution, streaming, and final REST status, not just the body read.
    const observation = requestScope(45_000);
    const caller = currentRequestSignal();
    const signal = observation.signal;
    // Counts only, at most once a second: a busy run delivers hundreds of
    // events in that time, and the excerpt itself is Cursor's text, which
    // belongs in the tool result and nowhere else.
    const progress = currentRequestProgress();
    const started = observation.clock.now();
    const onCounts = ({ eventsRead, bytesRead }: { eventsRead: number; bytesRead: number }) =>
      progress?.report(
        `reading ${kind} activity: ${eventsRead} event${eventsRead === 1 ? "" : "s"}, ` +
          `${bytesRead} bytes, ${Math.round((observation.clock.now() - started) / 1000)}s elapsed`,
        1_000,
      );
    try { return await withWaitScope(observation, async () => {
      await within(observation, () => scope.assert(args.agentId, { signal }));
      const path = `/v1/agents/${seg(args.agentId)}` + (args.runId === undefined ? "" : `/runs/${seg(args.runId)}`);
      const tail = await client.tailRun(`${path}/stream`, {
        durationMs: args.durationMs, agentWide,
        // The stream reader charges the JSON-escaped text, leaving the rest
        // for the fence, cursor and final run observation.
        maxBytes: policy.maxResponseBytes - 512,
        deadlineSignal: observation.signal,
        ...(caller === undefined ? {} : { signal: caller }),
        ...(args.lastEventId === undefined ? {} : { lastEventId: args.lastEventId }),
        ...(progress === undefined ? {} : { onCounts }),
      });
      let status: string | undefined;
      if (!agentWide) {
        try {
          const run = await within(observation, () => client.get(path, RunSchema, { signal }));
          if (run.id === args.runId && run.agentId === args.agentId && run.status.length <= 128) status = run.status;
        } catch {
          // A stream status or done event cannot establish the final run outcome.
        }
      }
      if (observation.stopReason() !== undefined && observation.stopReason() !== "deadline") throw new CursorCancelledError("Run activity read cancelled; the cloud run was not cancelled");
      const { text, boundaries = [], observations = [], lastEventId, ...counts } = tail;
      const source = agentWide ? `agent activity ${args.agentId}` : `run activity ${args.agentId}/${args.runId}`;
      const render = (excerpt: string, id: string | undefined, limited: boolean, stalled = false) => {
        const usable = id && sanitize(id) === id ? id : undefined;
        const stopReason = limited ? "byte-limit" : tail.stopReason;
        const atLimit = stopReason === "byte-limit" || stopReason === "event-limit";
        const blocked = stalled || (atLimit && (!usable || usable === args.lastEventId));
        const start = args.lastEventId && sanitize(args.lastEventId) === args.lastEventId ? args.lastEventId : undefined;
        const cursor = blocked ? start : usable;
        const done = tail.done && !limited && !blocked;
        const truncated = limited || tail.truncated;
        const nextStep = agentWide && (stopReason === "expired" || stopReason === "resume-rejected")
          ? "Agent cursor expired or was rejected. Omit agentCursor to start at the newest run. Earlier events may be unavailable."
          : stopReason === "expired"
          ? "Replay expired. Check cursor_get_run and cursor_list_artifacts instead of retrying the stream."
          : stopReason === "resume-rejected"
          ? "Resume rejected. Omit lastEventId to replay from the beginning."
          : blocked && agentWide && stopReason === "event-limit"
          ? `The cursor cannot advance within the fixed ${MAX_STREAM_EVENTS}-event limit. Use cursor_get_run for a known run or inspect the agent in Cursor.`
          : blocked && agentWide ? "No complete event group fits. Increase the response budget."
          : blocked ? "No complete event group fits this page. Repeating the same tail cannot advance its cursor. " +
          (exportAvailable && status !== undefined && isTerminal(status)
            ? "Use cursor_export_run for the terminal run's full replay."
            : "Inspect the run in Cursor for more activity.") : undefined;
        const position = agentWide && cursor ? { agentId: args.agentId, eventId: cursor } : cursor;
        const cursorName = agentWide ? "agentCursor" : "lastEventId";
        const note = nextStep ? nextStep + "\n"
          : done && !truncated ? "" : cursor ? `Pass ${cursorName} back to continue.\n`
          : agentWide ? "Without a cursor the next read starts at the newest run.\n" : "No resume cursor; another tail starts a replay.\n";
        const summary = (cursor ? cursorName + "=" + JSON.stringify(position) + "\n" : "") +
          (agentWide ? "Run attribution unknown. Use cursor_get_run for a specific outcome.\n" : status === undefined ? "Run status unverified; use cursor_get_run.\n" : `REST run status: ${status}.\n`) +
          (tail.retentionSeconds === undefined ? "" : `Stream header reports ${tail.retentionSeconds}s retention. Expiry time unknown.\n`) +
          `Activity: ${stopReason}; ${truncated ? "incomplete or clipped excerpt" : "stream done"}.\n` + note;
        const field = { source: `${kind} activity excerpt`, text: excerpt };
        const structured: Record<string, unknown> = {
          ...(cursor ? { [cursorName]: position } : {}), ...(agentWide && { runAttribution: "unknown" }),
          ...(blocked && { pagingBlocked: true }), ...(nextStep && { nextStep }),
          ...counts, done, truncated, stopReason, replayRequired: !cursor, statusVerified: status !== undefined,
          ...(status === undefined ? {} : { status, terminal: isTerminal(status) }),
        };
        const envelope = wrap(field.source, excerpt, policy.maxResponseBytes);
        const visible = observations.filter(entry => entry.end <= excerpt.length);
        if (visible.length) {
          const recent = visible.slice(-8).map(entry => entry.activity);
          const activity = { recent, earlierOmitted: visible.length - recent.length };
          if (fitsStructuredResponse({ ...structured, activity, excerpt: envelope }, policy.maxResponseBytes)) {
            structured.activity = activity;
          }
        }
        const result = ok({ source, policy, text: summary + excerpt, fenced: { excerpt: field }, structured });
        const fits = Buffer.byteLength(sanitize(summary + excerpt)) <= policy.maxResponseBytes &&
          result.structuredContent?.excerpt === envelope;
        return { result, fits };
      };
      const full = render(text, lastEventId, false);
      if (full.fits) return full.result;
      // Variable-length cursor and status fields can consume the space left for
      // delivery. Resume after a whole group that fit in both representations.
      for (let i = boundaries.length - 1; i >= 0; i--) {
        const boundary = boundaries[i]!;
        if (sanitize(boundary.id) !== boundary.id) continue;
        const page = render(text.slice(0, boundary.end), boundary.id, true);
        if (page.fits) return page.result;
      }
      // Reserve the recovery message and starting cursor before fitting a
      // partial preview. Neither client representation acknowledges these bytes.
      let low = 0, high = Buffer.byteLength(text);
      let page = render("", args.lastEventId, true, true);
      while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        const candidate = render(capBytes(text, mid).text, args.lastEventId, true, true);
        if (candidate.fits) { low = mid; page = candidate; }
        else high = mid - 1;
      }
      return page.result;
    }); } finally { observation.dispose(); }
  }
}
