import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { AgentScope } from "../agent-scope.js";
import type { CursorClient } from "../client.js";
import { activeProfile, isToolAllowed, type Policy } from "../config.js";
import { CursorReads, ReadFailure } from "../cursor-rpc.js";
import { assertLivePin } from "../environment-api.js";
import { PolicyError } from "../errors.js";
import { currentRequestScope } from "../request-context.js";
import { READ } from "./annotations.js";
import { defineTool } from "./register.js";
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

export function registerExperimentalReads(server: McpServer, client: CursorClient, policy: Policy,
  scope: AgentScope, apiKey: string, fetcher: typeof fetch = fetch): string[] {
  const profile = activeProfile(policy);
  const grants = profile?.experimental;
  if (!profile || !grants) return [];
  const names: string[] = [];

  // Do not exchange a key until fresh v1 readback has established target access.
  const authorized = async (id: string) => {
    if (policy.vm?.targets === "pinned" && policy.vm.agentId !== id) throw new PolicyError("VM target mismatch.");
    const signal = currentRequestScope()!.signal;
    const { verdict, agent } = await scope.resolve(id, { signal });
    if (verdict !== "allowed" || agent.id !== id || agent.env?.type !== "cloud") {
      throw new PolicyError("Could not verify a permitted managed cloud agent.");
    }
    await assertLivePin(client, profile, agent.env?.name?.trim(), signal);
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
  return names;
}
