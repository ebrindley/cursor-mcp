import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { expect, it, vi } from "vitest";
import { AgentScope } from "../src/agent-scope.js";
import { CursorClient } from "../src/client.js";
import { activeProfile, PolicySchema, READ_ONLY_POLICY, type Policy } from "../src/config.js";
import type { Agent } from "../src/schemas.js";
import { registerExperimentalReads } from "../src/tools/experimental.js";

const id = "bc-test";
const resources = "cursor_vm_resource_usage";
const agent: Agent = { id, status: "IDLE", url: "https://example.test/agent", createdAt: "t", updatedAt: "t",
  repos: [{ url: "https://github.com/acme/app" }], env: { type: "cloud" } };
const policy = (tools: string[], experimental?: object) => PolicySchema.parse({
  defaultProfile: "p", profiles: { p: { tools, repos: ["acme/app"], experimental } }, maxResponseBytes: 1024,
});

function fixture(p: Policy, routes: Record<string, Response> = {}, readback = agent) {
  const server = new McpServer({ name: "test", version: "1" });
  const api = new CursorClient({ apiKey: "offline-key", fetchImpl: async (url, init) => {
    expect(init?.method).toBe("GET");
    expect(new URL(String(url)).pathname).toBe("/v1/agents/" + id);
    return Response.json(readback);
  } });
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    const path = new URL(String(url));
    const op = path.pathname.split("/").at(-1)!;
    expect(path.origin).toBe("https://api2.cursor.sh");
    expect(init?.redirect).toBe("error");
    expect(init?.method).toBe("POST");
    const exchange = op === "exchange_user_api_key";
    expect(new Headers(init?.headers).get("authorization")).toBe(exchange ? "Bearer offline-key" : "Bearer private-access");
    if (exchange) return Response.json({ accessToken: "private-access" });
    const response = routes[op];
    if (!response) throw new Error("Unexpected private route with private-access");
    return response;
  });
  const names = registerExperimentalReads(server, api, p, new AgentScope(api, activeProfile(p)), "offline-key", fetcher);
  const call = async (name: string, args: object = {}) => {
    const client = new Client({ name: "test", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(b), client.connect(a)]);
    try {
      const result = await client.callTool({ name, arguments: { agentId: id, ...args } });
      expect(JSON.stringify(result)).not.toMatch(/private-access|offline-key|secret-field/);
      if (result.structuredContent) expect(Buffer.byteLength(JSON.stringify(result.structuredContent))).toBeLessThanOrEqual(p.maxResponseBytes);
      return result;
    } finally { await client.close(); await server.close(); }
  };
  return { call, fetcher, names };
}

const enabled = policy([resources], { vmResources: true });
it("requires the experimental grant and a named or all-tools grant", () => {
  for (const p of [READ_ONLY_POLICY, policy(["*"]), policy([resources]), policy(["read:*"], { vmResources: true })]) {
    expect(fixture(p).names).toEqual([]);
  }
  expect(fixture(policy(["*"], { vmResources: true })).names).toEqual([resources]);
});

it("checks scope, identity and pinned VM before private authentication", async () => {
  for (const f of [fixture(enabled, {}, { ...agent, id: "bc-other" }),
    fixture(enabled, {}, { ...agent, env: undefined }),
    fixture(enabled, {}, { ...agent, env: { type: "machine" } }),
    fixture(enabled, {}, { ...agent, env: { type: "cloud", name: "other" } }),
    fixture(enabled, {}, { ...agent, repos: [{ url: "https://github.com/other/private" }] }),
    fixture(PolicySchema.parse({ ...enabled, vm: { agentId: "bc-other" } }))]) {
    expect((await f.call(resources)).isError).toBe(true);
    expect(f.fetcher).not.toHaveBeenCalled();
  }
});

it("bounds machine history, drops unknown fields and never probes the PTY", async () => {
  const current = { sampledAtMs: "23", cpuUsedMcores: 600, diskUsedBytes: "200", memoryUsedBytes: "45", pressure: "RESOURCE_PRESSURE_HIGH" };
  const f = fixture(enabled, { GetMachineResourceUsage: Response.json({ limits: { scope: "RESOURCE_SCOPE_CONTAINER",
    workspacePath: "secret-field", memoryLimitBytes: "90" }, current, history: Array(90).fill(current), nextCursor: "next" }) });
  const result = await f.call(resources, { cursor: "before" });
  expect(result.structuredContent).toMatchObject({ status: "live", limits: { scope: "container", memoryLimitBytes: 90 },
    current: { sampledAtMs: 23, cpuUsedMcores: 600, pressure: "high", diskUsedBytes: 200 }, nextCursor: "next", historyOmitted: expect.any(Number) });
  expect(result.structuredContent).not.toHaveProperty("ready");
  expect(f.fetcher).toHaveBeenCalledTimes(2);
  expect(JSON.parse(String(f.fetcher.mock.calls[1]![1]?.body))).toEqual({ bcId: id, cursor: "before", omitHistory: false });
});

it.each([
  [503, "CAE=", "asleep"], [503, "CAQ", "worker_offline"], [503, "CAM=", "not_ready"],
  [503, "", "unavailable"], [401, "CAE=", "unauthenticated"], [403, "", "forbidden"], [501, "", "unsupported"],
] as const)("classifies %i %s without reflecting upstream messages", async (status, value, expected) => {
  const f = fixture(enabled, { GetMachineResourceUsage: Response.json({ code: "unavailable", message: "asleep secret-field",
    details: [{ type: "aiserver.v1.MachineResourceUnavailableDetail", value }] }, { status }) });
  expect((await f.call(resources)).structuredContent).toMatchObject({ status: expected, experimental: true });
  expect(f.fetcher).toHaveBeenCalledTimes(2);
});

it("fails closed on a missing measurement or unbounded response", async () => {
  for (const response of [Response.json({ current: {} }), new Response("secret-field", { headers: { "content-length": "5000000" } })]) {
    const f = fixture(enabled, { GetMachineResourceUsage: response });
    expect((await f.call(resources)).isError).toBe(true);
  }
});
