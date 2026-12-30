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

function fixture(p: Policy, routes: Record<string, Response | Response[]> = {}, readback = agent) {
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
    const replies = routes[op];
    const response = Array.isArray(replies) ? replies.shift() : replies;
    if (!response) throw new Error("Unexpected private route with private-access");
    return response;
  });
  const names = registerExperimentalReads(server, p, new AgentScope(api, activeProfile(p)), "offline-key", fetcher);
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

const startup = "cursor_agent_startup";
const diagnostic = policy([startup], { startup: true });
function frame(data: object, flag = 0) {
  const payload = Buffer.from(JSON.stringify(data));
  const header = Buffer.alloc(5);
  header[0] = flag;
  header.writeUInt32BE(payload.length, 1);
  return Buffer.concat([header, payload]);
}
function logs(...frames: Buffer[]) {
  const data = Buffer.concat(frames);
  return new Response(new ReadableStream({ start(controller) {
    controller.enqueue(data.subarray(0, 3));
    controller.enqueue(data.subarray(3, 13));
    controller.enqueue(data.subarray(13));
    controller.close();
  } }), { headers: { "content-type": "application/connect+json" } });
}

const event = (eventId: string, installStdout: string) => frame({ event: { eventId, event: { installStdout } } });

it("round-trips a 112-character setup ID and opaque Docker and general cursors", async () => {
  const ids = {
    lastSetupEventId: ("setup:" + "a/@+?=;,&%#{[]}".repeat(8)).slice(0, 112),
    lastDockerBuildEventId: "docker-build:[1]/step?x=100%+ok",
    lastEventId: 'worker #2/"finish" + Δ',
  };
  const first = fixture(diagnostic, { AttachBackgroundComposerLogs: logs(
    event(ids.lastSetupEventId, "setup"), event(ids.lastDockerBuildEventId, "build"),
    event(ids.lastEventId, "ready"), frame({}, 2)) });
  const page = await first.call(startup, { part: "logs" });
  expect(page.structuredContent).toMatchObject({ events: 3, logCursor: { agentId: id, ...ids } });
  const { logCursor } = page.structuredContent as { logCursor: unknown };
  const second = fixture(diagnostic, { AttachBackgroundComposerLogs: logs(
    event(ids.lastSetupEventId, "duplicate"), event("setup:next/2", "next"), frame({}, 2)) });
  const resumed = await second.call(startup, { part: "logs", logCursor });
  const wire = Buffer.from(second.fetcher.mock.calls[1]![1]?.body as Uint8Array);
  expect(JSON.parse(wire.subarray(5).toString())).toEqual({ bcId: id, ...ids });
  expect(resumed.structuredContent).toMatchObject({ events: 1,
    logCursor: { agentId: id, ...ids, lastSetupEventId: "setup:next/2" } });
  expect(JSON.stringify(resumed)).not.toContain("duplicate");
});

it("keeps the last complete 512-character ID when another position would exceed the budget", async () => {
  const lastEventId = "g".repeat(511) + "\u{10400}";
  const f = fixture(diagnostic, { AttachBackgroundComposerLogs: logs(
    event(lastEventId, "first"), event("setup:" + "s".repeat(506), "second"), frame({}, 2)) });
  const result = await f.call(startup, { part: "logs" });
  expect(result.structuredContent).toMatchObject({ events: 1, stoppedBy: "limit", logCursor: { lastEventId } });
  expect(result).not.toHaveProperty("structuredContent.logCursor.lastSetupEventId");
  expect(JSON.stringify(result)).not.toContain("second");
});

it("refuses a resume cursor whose JSON escaping alone overflows the page before key exchange", async () => {
  const f = fixture(diagnostic);
  const result = await f.call(startup, { part: "logs", logCursor: { agentId: id, lastEventId: '"'.repeat(512) } });
  expect(result.isError).toBe(true);
  expect(JSON.stringify(result.content)).toContain("too_large");
  expect(f.fetcher).not.toHaveBeenCalled();
});

it.each(["", "a\nb", "a\u007fb", "a\u0085b", "x".repeat(513)])(
  "rejects an invalid ID on the wire and on resume (case %#)", async eventId => {
    const f = fixture(diagnostic, { AttachBackgroundComposerLogs: logs(event(eventId, "skip"), frame({}, 2)) });
    expect((await f.call(startup, { part: "logs" })).isError).toBe(true);
    const resume = fixture(diagnostic);
    const result = await resume.call(startup, { part: "logs", logCursor: { agentId: id, lastEventId: eventId } });
    expect(result.isError).toBe(true);
    expect(resume.fetcher).not.toHaveBeenCalled();
  });

it("requests timing milestones without fetching a composer or log", async () => {
  expect(fixture(policy(["*"], { vmResources: true })).names).not.toContain(startup);
  const f = fixture(diagnostic, { GetBackgroundComposerTimings: Response.json({ events: [
    { timestampMs: 100, event: "CLOUD_AGENT_TIMING_EVENT_TYPE_POD_READY" },
    { timestampMs: 105, event: 5, turnNumber: 1 },
  ] }) });
  expect((await f.call(startup)).structuredContent).toMatchObject({ events: [{ event: "POD_READY" }, { event: "FIRST_TOKEN", turnNumber: 1 }] });
  expect(f.fetcher).toHaveBeenCalledTimes(2);
});

it.each([id, "bc-wrong"])("binds boot evidence to the requested agent and strips composer content (%s)", async bcId => {
  const f = fixture(diagnostic, { GetBackgroundComposerInfo: Response.json({ composer: {
    composer: { bcId }, prompt: "secret-field", startupWarnings: [{ userFacingMessage: "secret-field" }],
    usedEnvironmentVersion: { publicId: "version", environmentPublicId: "env", environmentJson: "secret-field" },
    usedEnvironmentBuild: { bootInfo: { buildId: "bld-test", snapshotId: "snap" } },
  } }) });
  const result = await f.call(startup, { part: "provenance" });
  if (bcId !== id) expect(result.isError).toBe(true);
  else expect(result.structuredContent).toMatchObject({ version: { publicId: "version" }, boot: { buildId: "bld-test" }, warningCount: 1 });
});

// A literal marker pair would make the fixture itself look like a leaked key.
const keyMarker = (edge: "BEGIN" | "END") => `-----${edge} PRIVATE KEY-----`;

it("keeps separate log cursors, redacts credentials and does not acknowledge clipped events", async () => {
  const f = fixture(diagnostic, { AttachBackgroundComposerLogs: logs(
    event("setup:1", "installing"), event("docker-build:2", "TOKEN=secret-field"),
    frame({ event: { eventId: "3-0", waterfallUpdate: { spanLog: { message: "private-access" } } } }),
    event("setup:4", "AWS_SECRET_ACCESS_KEY=secret-field"), event("setup:5", "PRIVATE_KEY=secret-field"),
    event("setup:6", '{"password": "secret-field"}'), event("setup:7", "https://user:secret-field@example.test"),
    event("setup:8", keyMarker("BEGIN")), event("setup:9", "secret-field"),
    event("setup:10", keyMarker("END")), event("setup:11", "done"),
    event("setup:12", "x".repeat(1024)), frame({}, 2)) });
  const result = await f.call(startup, { part: "logs", logCursor: { agentId: id, lastEventId: "2-0" } });
  expect(result.structuredContent).toMatchObject({ stoppedBy: "limit", events: 11,
    logCursor: { agentId: id, lastEventId: "3-0", lastSetupEventId: "setup:11", lastDockerBuildEventId: "docker-build:2" },
    excerpt: expect.stringMatching(/CURSOR_UNTRUSTED.*installing.*redacted.*done/s) });
  const wire = Buffer.from(f.fetcher.mock.calls[1]![1]?.body as Uint8Array);
  expect(wire.readUInt32BE(1)).toBe(wire.length - 5);
  expect(JSON.parse(wire.subarray(5).toString())).toEqual({ bcId: id, lastEventId: "2-0" });
});

it("never returns a resume cursor inside a private key", async () => {
  const f = fixture(diagnostic, { AttachBackgroundComposerLogs: logs(
    frame({ event: { eventId: "1-0", event: { installStdout: "-----BEGIN RSA PRIVATE KEY-----" } } }), frame({}, 2)) });
  const result = await f.call(startup, { part: "logs" });
  expect(result.isError).toBe(true);
  expect(result).not.toHaveProperty("structuredContent.logCursor");
});

it("refuses a foreign cursor and discards logs on a denied trailer or missing end frame", async () => {
  for (const end of [frame({ error: { code: "permission_denied", message: "secret-field" } }, 2), Buffer.alloc(0)]) {
    const f = fixture(diagnostic, { AttachBackgroundComposerLogs: logs(
      frame({ event: { eventId: "1-0", event: { installStderr: "secret-field" } } }), end) });
    expect((await f.call(startup, { part: "logs" })).isError).toBe(true);
  }
  const foreign = fixture(diagnostic);
  expect((await foreign.call(startup, { part: "logs", logCursor: { agentId: "bc-other" } })).isError).toBe(true);
  expect(foreign.fetcher).not.toHaveBeenCalled();
});

it("stops an idle log stream on the requested deadline without retrying it", async () => {
  const cancel = vi.fn();
  const response = new Response(new ReadableStream({ cancel }), { headers: { "content-type": "application/connect+json" } });
  const f = fixture(diagnostic, { AttachBackgroundComposerLogs: response });
  const result = await f.call(startup, { part: "logs", durationMs: 30 });
  expect(result.structuredContent).toMatchObject({ stoppedBy: "deadline", events: 0 });
  expect(f.fetcher).toHaveBeenCalledTimes(2);
  expect(cancel).toHaveBeenCalledOnce();
});

const changes = "cursor_agent_changes";
const grantChanges = policy(["*"], { changes: true });
const edited = { from: "old.ts", to: "new.ts", added: 2, removed: 1, beforeFileContents: "secret-field",
  chunks: [{ lines: ["-old", "+new", "+next"], oldStart: 3, oldLines: 1, newStart: 3, newLines: 2 }] };
const others = [{ to: "added.ts", chunks: [{ content: "+secret-field" }] }, { from: "deleted.ts", to: "/dev/null" }];
function changeReply(body: object, after = "v1") {
  return fixture(grantChanges, {
    GetBackgroundComposerChangesHash: [Response.json({ hash: "v1" }), Response.json({ hash: after })],
    GetOptimizedDiffDetails: Response.json(body),
  });
}
function changeClient(diffs: object[], after = "v1") {
  return changeReply({ diff: { diffs, fileContentsOmitted: true },
    submoduleDiffs: [{ relativePath: "secret-field" }] }, after);
}

it.each([
  [{}, 0],
  [{ diff: {} }, 0],
  [{ diff: { diffs: [] } }, 0],
  [{ submoduleDiffs: [{ relativePath: "secret-field" }] }, 1],
] as const)("reports zero primary files for %j", async (body, submodulesOmitted) => {
  const result = await changeReply(body).call(changes);
  expect(result.isError).not.toBe(true);
  expect(result.structuredContent).toMatchObject({ hash: "v1", files: [], fileCount: 0, submodulesOmitted });
});

it("rejects malformed or moving replies instead of reporting an empty diff", async () => {
  for (const body of [{ error: "secret-field" }, { diff: null }, { diff: { diffs: {} } }, { submoduleDiffs: true }, { submoduleDiffs: [null] }]) {
    expect((await changeReply(body).call(changes)).isError).toBe(true);
  }
  expect((await changeReply({}, "v2").call(changes)).isError).toBe(true);
  expect((await changeReply({}).call(changes, { path: "missing.ts" })).isError).toBe(true);
});

it("projects metadata by default and only selected hunks by exact name", async () => {
  expect(fixture(policy(["read:*"], { changes: true })).names).not.toContain(changes);
  expect(fixture(policy(["*"])).names).not.toContain(changes);
  const summary = await changeClient([edited, ...others]).call(changes);
  expect(summary.structuredContent).toMatchObject({ hash: "v1", fileCount: 3, submodulesOmitted: 1,
    files: [{ kind: "renamed", path: "new.ts", previousPath: "old.ts", additions: 2, deletions: 1 },
      { kind: "added" }, { kind: "deleted" }] });
  expect(JSON.stringify(summary)).not.toContain("+new");
  const f = changeClient([edited, ...others]);
  const choice = await f.call(changes, { path: "new.ts", expectedHash: "v1" });
  expect(choice.structuredContent).toMatchObject({ patchStatus: "included",
    patch: expect.stringMatching(/CURSOR_UNTRUSTED.*@@ -3,1 \+3,2 @@.*\+next/s) });
  expect(JSON.parse(String(f.fetcher.mock.calls[2]![1]?.body))).toEqual({ bcId: id, excludeBeforeAfterDiffs: true });
});

it("resumes bounded summaries only against the same file inventory", async () => {
  const rows = Array.from({ length: 25 }, (_, i) => ({ to: "path-" + i }));
  const first = await changeClient(rows).call(changes);
  const page = first.structuredContent as { nextCursor: string; files: object[] };
  expect(page.nextCursor).toBeTruthy();
  const next = await changeClient(rows).call(changes, { cursor: page.nextCursor });
  expect(next.structuredContent).toHaveProperty("files.0.path", "path-" + page.files.length);
  expect((await changeClient(rows.slice(1)).call(changes, { cursor: page.nextCursor })).isError).toBe(true);
});

it("drops stale observations and refuses an ambiguous selection", async () => {
  const moved = await changeClient([edited], "v2").call(changes);
  expect(moved.isError).toBe(true);
  expect(JSON.stringify(moved)).not.toContain("new.ts");
  const stale = changeClient([edited]);
  expect((await stale.call(changes, { path: "new.ts", expectedHash: "old" })).isError).toBe(true);
  expect(stale.fetcher).toHaveBeenCalledTimes(2);
  expect((await changeClient([edited, edited]).call(changes, { path: "new.ts" })).isError).toBe(true);
});

it.each([
  { from: ".env", content: "secret-field", status: "redacted" },
  { from: "new.ts", content: "Bearer private-access", status: "redacted" },
  { from: "new.ts", content: "", status: "unavailable" },
  { from: "new.ts", content: "x".repeat(2048), status: "truncated" },
])("reports $status patch evidence", async ({ from, content, status }) => {
  const result = await changeClient([{ from, to: "new.ts", chunks: [{ content }] }]).call(changes, { path: "new.ts" });
  expect(result.structuredContent).toHaveProperty("patchStatus", status);
  if (status !== "truncated") expect(result.structuredContent).not.toHaveProperty("patch");
});
