import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { AgentScope } from "../agent-scope.js";
import { currentRequestProgress, currentRequestSignal, CursorCancelledError, seg, type CursorClient } from "../client.js";
import { activeProfile, type Policy } from "../config.js";
import { RESUME_ID } from "../run-stream.js";
import { isTerminal, RunSchema } from "../schemas.js";
import { defineTool } from "./register.js";
import { READ } from "./annotations.js";
import { ok } from "./result.js";
import { capBytes, sanitize, wrap } from "../untrusted.js";
import { requestScope, withWaitScope } from "../request-context.js";
import { within } from "../wait.js";

export function registerRunActivityTool(server: McpServer, client: CursorClient, policy: Policy, scope: AgentScope, exportAvailable = false): string[] {
  const registered = defineTool(server, policy, activeProfile(policy), {
    name: "cursor_tail_run",
    waitBudgetMs: null,
    config: {
      title: "Cursor Cloud: recent run activity",
      description: "Read a bounded run activity excerpt. Pass lastEventId back to resume; without it Cursor replays from the beginning. Status is checked separately. Does not cancel the cloud run.",
      inputSchema: {
        agentId: z.string().min(1).max(128), runId: z.string().min(1).max(128),
        lastEventId: z.string().regex(RESUME_ID).optional(),
        durationMs: z.number().int().min(1).max(30_000).default(10_000),
      },
      outputSchema: {
        excerpt: z.string().optional(), pagingBlocked: z.literal(true).optional(), nextStep: z.string().optional(),
        retentionSeconds: z.number().optional(),
        eventsRead: z.number(), bytesRead: z.number(), done: z.boolean(), truncated: z.boolean(),
        stopReason: z.string(), lastEventId: z.string().optional(), replayRequired: z.boolean(),
        statusVerified: z.boolean(), status: z.string().optional(), terminal: z.boolean().optional(),
      },
      annotations: READ,
    },
    handler: async (args: { agentId: string; runId: string; durationMs: number; lastEventId?: string }) => {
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
          `reading run activity: ${eventsRead} event${eventsRead === 1 ? "" : "s"}, ` +
            `${bytesRead} bytes, ${Math.round((observation.clock.now() - started) / 1000)}s elapsed`,
          1_000,
        );
      try { return await withWaitScope(observation, async () => {
        await within(observation, () => scope.assert(args.agentId, { signal }));
        const path = `/v1/agents/${seg(args.agentId)}/runs/${seg(args.runId)}`;
        const tail = await client.tailRun(`${path}/stream`, {
          durationMs: args.durationMs,
          // The stream reader charges the JSON-escaped text, leaving the rest
          // for the fence, cursor and final run observation.
          maxBytes: policy.maxResponseBytes - 512,
          deadlineSignal: observation.signal,
          ...(caller === undefined ? {} : { signal: caller }),
          ...(args.lastEventId === undefined ? {} : { lastEventId: args.lastEventId }),
          ...(progress === undefined ? {} : { onCounts }),
        });
        let status: string | undefined;
        try {
          const run = await within(observation, () => client.get(path, RunSchema, { signal }));
          if (run.id === args.runId && run.agentId === args.agentId && run.status.length <= 128) status = run.status;
        } catch {
          // Activity can still be useful when REST is unavailable. Never turn
          // its stream status or done event into a terminal-state claim.
        }
        if (observation.stopReason() !== undefined && observation.stopReason() !== "deadline") throw new CursorCancelledError("Run activity read cancelled; the cloud run was not cancelled");
        const { text, boundaries = [], lastEventId, ...counts } = tail;
        const source = `run activity ${args.agentId}/${args.runId}`;
        const render = (excerpt: string, id: string | undefined, limited: boolean, stalled = false) => {
          const usable = id && sanitize(id) === id ? id : undefined;
          const stopReason = limited ? "byte-limit" : tail.stopReason;
          const atLimit = stopReason === "byte-limit" || stopReason === "event-limit";
          const blocked = stalled || (atLimit && (!usable || usable === args.lastEventId));
          const start = args.lastEventId && sanitize(args.lastEventId) === args.lastEventId ? args.lastEventId : undefined;
          const cursor = blocked ? start : usable;
          const done = tail.done && !limited && !blocked;
          const truncated = limited || tail.truncated;
          const nextStep = stopReason === "expired"
            ? "Replay expired. Check cursor_get_run and cursor_list_artifacts instead of retrying the stream."
            : stopReason === "resume-rejected"
            ? "Resume rejected. Omit lastEventId to replay from the beginning."
            : blocked ? "No complete event group fits this page. Repeating the same tail cannot advance its cursor. " +
            (exportAvailable && status !== undefined && isTerminal(status)
              ? "Use cursor_export_run for the terminal run's full replay."
              : "Inspect the run in Cursor for more activity.") : undefined;
          const note = nextStep ? nextStep + "\n"
            : done && !truncated ? "" : cursor ? "Pass lastEventId back to continue.\n"
            : "No resume cursor; another tail starts a replay.\n";
          const summary = (cursor ? "lastEventId=" + JSON.stringify(cursor) + "\n" : "") +
            (status === undefined ? "Run status unverified; use cursor_get_run.\n" : `REST run status: ${status}.\n`) +
            (tail.retentionSeconds === undefined ? "" : `Stream header reports ${tail.retentionSeconds}s retention. Expiry time unknown.\n`) +
            `Activity: ${stopReason}; ${truncated ? "incomplete or clipped excerpt" : "stream done"}.\n` + note;
          const field = { source: "run activity excerpt", text: excerpt };
          const result = ok({ source, policy, text: summary + excerpt, fenced: { excerpt: field },
            structured: { ...(cursor ? { lastEventId: cursor } : {}), ...(blocked ? { pagingBlocked: true } : {}), ...(nextStep ? { nextStep } : {}),
              ...counts, done, truncated, stopReason,
              replayRequired: !cursor, statusVerified: status !== undefined,
              ...(status === undefined ? {} : { status, terminal: isTerminal(status) }) } });
          const fits = Buffer.byteLength(sanitize(summary + excerpt)) <= policy.maxResponseBytes &&
            result.structuredContent?.excerpt === wrap(field.source, excerpt, policy.maxResponseBytes);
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
    },
  });
  return registered ? ["cursor_tail_run"] : [];
}
