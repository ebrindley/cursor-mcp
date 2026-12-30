import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { AgentScope } from "../agent-scope.js";
import { activeProfile, isToolAllowed, type Policy } from "../config.js";
import { CursorReads, ReadFailure } from "../cursor-rpc.js";
import { PolicyError } from "../errors.js";
import { currentRequestScope } from "../request-context.js";
import { sanitize, wrap } from "../untrusted.js";
import { READ } from "./annotations.js";
import { defineTool } from "./register.js";
import { changeInput, changeOutput, readChanges } from "./changes.js";
import { fitsStructuredResponse, ok } from "./result.js";

const agentId = z.string().max(128).regex(/^bc-[A-Za-z0-9-]+$/);
const cursor = z.string().max(256).regex(/^[A-Za-z0-9._:+/=-]+$/);
const counter = z.union([z.number(), z.string().regex(/^\d{1,16}$/).transform(Number)]).pipe(z.int().nonnegative());
const limits = z.object({
  scope: z.union([z.string(), z.number()]).transform(value => {
    switch (value) {
      case 1: case "POD_VM": case "RESOURCE_SCOPE_POD_VM": return "pod";
      case 2: case "CONTAINER": case "RESOURCE_SCOPE_CONTAINER": return "container";
      case 3: case "HOST": case "RESOURCE_SCOPE_HOST": return "host";
      default: return "unknown";
    }
  }).default("unknown"),
  memoryLimitBytes: counter.optional(), cpuLimitMcores: counter.optional(), diskLimitBytes: counter.optional(),
});
const sample = z.object({
  sampledAtMs: counter, memoryUsedBytes: counter.optional(), memoryAvailableBytes: counter.optional(),
  cpuUsedMcores: counter.optional(), diskUsedBytes: counter.optional(),
  pressure: z.union([z.number(), z.string()]).transform(value =>
    value === 2 || value === "HIGH" || value === "RESOURCE_PRESSURE_HIGH" ? "high" :
    value === 1 || value === "NONE" || value === "RESOURCE_PRESSURE_NONE" ? "none" : "unknown").default("unknown"),
});
const usage = z.object({
  limits, current: sample, history: z.array(sample).optional(), nextCursor: z.union([cursor, z.literal("")]).optional(),
});

const timingNames = ["UNKNOWN", "REQUEST_RECEIVED", "PREWARMED_POD_RECEIVED", "POD_REQUESTED",
  "POD_READY", "FIRST_TOKEN", "STALE_SNAPSHOT_USED"];
const timings = z.object({ events: z.array(z.object({
  timestampMs: z.number().nonnegative(), turnNumber: counter.optional(),
  event: z.union([z.string(), z.int()]).transform(value => {
    if (typeof value === "number") return timingNames[value] ?? "UNKNOWN";
    const name = value.replace(/^CLOUD_AGENT_TIMING_EVENT_TYPE_/, "");
    return timingNames.includes(name) ? name : "UNKNOWN";
  }),
})).default([]) });

const publicId = z.string().max(200).regex(/^[\w.-]+$/);
const startupInfo = z.object({ composer: z.object({
  composer: z.object({ bcId: agentId }),
  usedEnvironmentVersion: z.object({ publicId: publicId.optional(), environmentPublicId: publicId.optional() }).optional(),
  usedEnvironmentBuild: z.object({
    bootInfo: z.object({ buildId: publicId.optional(), snapshotId: publicId.optional(), defaultImageFallback: z.boolean().optional() }).optional(),
  }).optional(),
  startupWarnings: z.array(z.unknown()).optional(),
}) });

// Opaque IDs must survive result sanitization unchanged so the next read can resume.
const logEventId = z.string().min(1).refine(value =>
  /^[^\p{C}\p{Zl}\p{Zp}]{1,512}$/u.test(value) && sanitize(value) === value,
  "Expected a printable log event ID of at most 512 characters.",
).meta({ maxLength: 512 });

const logCursor = z.strictObject({
  agentId,
  lastEventId: logEventId.optional(),
  lastSetupEventId: logEventId.optional(),
  lastDockerBuildEventId: logEventId.optional(),
});
const startupInput = z.strictObject({
  agentId, part: z.enum(["timings", "provenance", "logs"]).default("timings"),
  logCursor: logCursor.optional(), durationMs: z.int().min(1).max(10_000).default(3000),
});
const logMessage = z.object({
  event: z.object({
    eventId: logEventId,
    event: z.record(z.string(), z.unknown()).optional(),
    waterfallUpdate: z.object({
      spanLog: z.object({ message: z.string() }).optional(),
      spanStatusUpdate: z.object({ message: z.string().optional() }).optional(),
    }).optional(),
  }).optional(),
  startError: z.unknown().optional(),
});

function logLine(message: NonNullable<z.infer<typeof logMessage>["event"]>): string | undefined {
  const update = message.waterfallUpdate;
  const span = update?.spanLog?.message ?? update?.spanStatusUpdate?.message;
  if (span) return span;
  for (const [key, value] of Object.entries(message.event ?? {})) {
    if (/^(?:(?:prepare|install|verify|start|postStart)(?:Stdout|Stderr|ExitCode)|buildStatusMessage|buildExitCode)$/.test(key) &&
        (typeof value === "string" || typeof value === "number")) return key + " " + value;
  }
  return undefined;
}

async function startup(rpc: CursorReads, args: z.infer<typeof startupInput>, policy: Policy) {
  const source = "Experimental Cursor startup";
  const base = { agentId: args.agentId, experimental: true, part: args.part };
  const body = { bcId: args.agentId };
  if (args.part === "timings") {
    const { events } = await rpc.read("GetBackgroundComposerTimings", body, timings);
    const first = events.slice(0, 100);
    while (first.length && !fitsStructuredResponse({ ...base, events: first, omitted: events.length - first.length }, policy.maxResponseBytes)) first.pop();
    const structured = { ...base, events: first, omitted: events.length - first.length };
    return ok({ policy, source, structured, text: JSON.stringify(structured) });
  }
  if (args.part === "provenance") {
    const { composer } = await rpc.read("GetBackgroundComposerInfo", body, startupInfo);
    if (composer.composer.bcId !== args.agentId) throw new ReadFailure("invalid_response");
    const structured = { ...base, version: composer.usedEnvironmentVersion, boot: composer.usedEnvironmentBuild?.bootInfo,
      warningCount: composer.startupWarnings?.length ?? 0 };
    if (!fitsStructuredResponse(structured, policy.maxResponseBytes)) throw new ReadFailure("too_large");
    return ok({ policy, source, structured, text: JSON.stringify(structured) });
  }
  const { agentId: id, ...resume } = args.logCursor ?? { agentId: args.agentId };
  let position = args.logCursor, excerpt = "", events = 0, startError = false;
  let blocked = false, insideKey = false;
  const label = "Cursor setup logs";
  const fitsPage = (cursor: z.infer<typeof logCursor>, count: number, text: string) =>
    fitsStructuredResponse({ ...base, logCursor: cursor, events: count, startError: false, stoppedBy: "deadline",
      pagingBlocked: false, excerpt: wrap(label, text, policy.maxResponseBytes) }, policy.maxResponseBytes);
  if (position && !fitsPage(position, 0, "")) throw new ReadFailure("too_large");
  const stop = await rpc.setupLogs({ ...body, ...resume }, args.durationMs, raw => {
    const frame = logMessage.safeParse(raw);
    if (!frame.success) throw new ReadFailure("invalid_response");
    if (frame.data.startError) startError = true;
    const message = frame.data.event;
    if (!message) return true;
    if (events >= 100) return false;
    const eventId = message.eventId;
    const key = eventId.startsWith("setup:") ? "lastSetupEventId" :
      eventId.startsWith("docker-build:") ? "lastDockerBuildEventId" : "lastEventId";
    if (position?.[key] === eventId) return true;
    const next = { ...position, agentId: id, [key]: eventId };
    const line = logLine(message);
    let redact = insideKey, nextInsideKey = insideKey;
    for (const marker of line?.matchAll(/-----(BEGIN|END) [\w -]{0,64}PRIVATE KEY/gi) ?? []) {
      redact = true;
      nextInsideKey = marker[1]!.toUpperCase() === "BEGIN";
    }
    const safe = line && (redact || /bearer\s|:\/\/[^\s/@]+@/i.test(line) ||
      /(?:authorization|token|password|secret|(?:api|private)[_-]?key)(?:[_-][\w-]{1,64})?["']?\s*[:=]/i.test(line)
      ? "[redacted]" : sanitize(rpc.safeText(line)));
    const text = safe ? excerpt + safe + "\n" : excerpt;
    if (Buffer.byteLength(text) > policy.maxResponseBytes - 128 || !fitsPage(next, events + 1, text)) {
      blocked = events === 0;
      return false;
    }
    excerpt = text;
    insideKey = nextInsideKey;
    position = next;
    events++;
    return true;
  });
  // A new page cannot infer that its first line belongs to a key on the previous page.
  if (insideKey) throw new PolicyError("Setup logs ended inside a private key. Log data and cursor withheld.");
  return ok({ policy, source, text: `Setup logs (${stop}, ${events} events).${blocked ? " Increase maxResponseBytes." : ""}\n${excerpt}`,
    structured: { ...base, events, startError, stoppedBy: stop, pagingBlocked: blocked, ...(position && { logCursor: position }) },
    fenced: { excerpt: { source: label, text: excerpt } } });
}

export function registerExperimentalReads(server: McpServer, policy: Policy,
  scope: AgentScope, apiKey: string, fetcher: typeof fetch = fetch): string[] {
  const profile = activeProfile(policy);
  const grants = profile?.experimental;
  if (!profile || !grants) return [];
  const names: string[] = [];

  // Do not exchange a key until fresh v1 readback has established target access.
  const authorized = async (id: string) => {
    if (policy.vm?.targets === "pinned" && policy.vm.agentId !== id) throw new PolicyError("VM target mismatch.");
    await scope.assertManagedRead(id, currentRequestScope()!.signal);
    return new CursorReads(apiKey, fetcher);
  };

  const name = "cursor_vm_resource_usage";
  if (grants.vmResources && isToolAllowed(profile, name, false) && defineTool(server, policy, profile, {
    name,
    config: {
      title: "Experimental VM resource usage",
      description: "Read managed machine CPU, memory, disk and pressure. Optional history with nextCursor. A sample does not establish terminal readiness. Never requests wake.",
      annotations: READ,
      inputSchema: { agentId, includeHistory: z.boolean().optional(), cursor: cursor.optional() },
      outputSchema: { agentId, experimental: z.literal(true), status: z.string(), nextCursor: cursor.optional(),
        limits: z.record(z.string(), z.unknown()).optional(), current: z.record(z.string(), z.unknown()).optional(),
        history: z.array(z.record(z.string(), z.unknown())).optional(), historyOmitted: z.number().optional() },
    },
    handler: async (args: { agentId: string; includeHistory?: boolean; cursor?: string }) => {
      const rpc = await authorized(args.agentId);
      const base = { agentId: args.agentId, experimental: true };
      const source = "Experimental Cursor machine resources";
      const omitHistory = !args.includeHistory && !args.cursor;
      try {
        const data = await rpc.read("GetMachineResourceUsage", { bcId: args.agentId, cursor: args.cursor ?? "", omitHistory }, usage);
        const history = omitHistory ? [] : data.history ?? [];
        const view = (count: number) => ({ ...base, status: "live", limits: data.limits, current: data.current,
          ...(!omitHistory && { history: history.slice(history.length - count), historyOmitted: history.length - count }),
          ...(data.nextCursor && { nextCursor: data.nextCursor }) });
        let count = Math.min(120, history.length);
        while (count && !fitsStructuredResponse(view(count), policy.maxResponseBytes)) count = Math.floor(count / 2);
        const structured = view(count);
        if (!fitsStructuredResponse(structured, policy.maxResponseBytes)) throw new ReadFailure("too_large");
        return ok({ source, policy, structured, text: JSON.stringify(structured) });
      } catch (error) {
        if (!(error instanceof ReadFailure)) throw error;
        const structured = { ...base, status: error.reason };
        const result = ok({ source, policy, structured, text: JSON.stringify(structured) });
        return ["asleep", "worker_offline", "not_ready", "unavailable"].includes(error.reason)
          ? result : { ...result, isError: true };
      }
    },
  })) names.push(name);
  const startupName = "cursor_agent_startup";
  if (grants.startup && isToolAllowed(profile, startupName, false) && defineTool(server, policy, profile, {
    name: startupName,
    config: {
      title: "Experimental agent startup diagnostics",
      description: "Read timing milestones (default), boot provenance or bounded setup logs for a managed agent. Logs may contain sensitive text. Resume logs with the same agent's logCursor.",
      annotations: READ,
      inputSchema: startupInput,
      outputSchema: {
        agentId, experimental: z.literal(true), part: z.string(), omitted: z.number().optional(),
        events: z.union([z.number(), z.array(z.object({ event: z.string(), timestampMs: z.number(), turnNumber: z.number().optional() }))]).optional(),
        version: startupInfo.shape.composer.shape.usedEnvironmentVersion,
        boot: z.record(z.string(), z.unknown()).optional(), warningCount: z.number().optional(),
        excerpt: z.string().optional(), logCursor: logCursor.optional(), startError: z.boolean().optional(),
        stoppedBy: z.string().optional(), pagingBlocked: z.boolean().optional(),
      },
    },
    handler: async (args: z.infer<typeof startupInput>) => {
      if (args.logCursor && (args.part !== "logs" || args.logCursor.agentId !== args.agentId)) {
        throw new PolicyError("Resume setup logs only for the original agent.");
      }
      return startup(await authorized(args.agentId), args, policy);
    },
  })) names.push(startupName);
  const changesName = "cursor_agent_changes";
  if (grants.changes && isToolAllowed(profile, changesName, false) && defineTool(server, policy, profile, {
    name: changesName,
    config: {
      title: "Experimental agent changes",
      description: "List reported changes, or request hunks for one exact path. Use expectedHash from the summary to reject a stale selection. Patch text may contain sensitive code.",
      annotations: READ, inputSchema: changeInput, outputSchema: changeOutput,
    },
    handler: async (args: z.infer<typeof changeInput>) => readChanges(await authorized(args.agentId), args, policy),
  })) names.push(changesName);
  return names;
}
