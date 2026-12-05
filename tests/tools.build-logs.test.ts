import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { describe, expect, it } from "vitest";
import { CursorClient } from "../src/client.js";
import type { Policy } from "../src/config.js";
import { logRepositoryScope, tailOf } from "../src/tools/build-logs.js";
import { registerBuildReadTools } from "../src/tools/builds.js";

const environment = { id: "env-alpha", name: "alpha", owner: "personal", repos: [{ url: "https://github.com/acme/app" }], createdAt: "2026-10-01", updatedAt: "2026-10-08" };
const policy = (extra: Partial<Policy> = {}): Policy => ({
  deleteEnabled: false, activationEnabled: false, defaultProfile: "p", maxResponseBytes: 32768,
  profiles: { p: { tools: ["*"], repos: ["acme/app"], environments: [{ name: "alpha", publicId: "env-alpha", scope: "personal" }] } },
  ...extra,
});
const build = (over: Record<string, unknown> = {}) => ({
  id: "bld-1", environmentId: "env-alpha", status: "SUCCEEDED", trigger: "MANUAL", draft: false,
  createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:10:00Z",
  requestedRefs: [{ repoUrl: "https://github.com/acme/app", ref: "main" }],
  repoCommits: [{ repoUrl: "https://github.com/acme/app", commitSha: "abc123" }], ...over,
});
const page = (text: string, over: Record<string, unknown> = {}) => ({ text, nextCursor: "c-next", complete: true, status: "SUCCEEDED", ...over });

const BUILD_PATH = "/v1/environments/env-alpha/builds/bld-1";
const LOGS_PATH = `${BUILD_PATH}/logs`;

type Handler = (cursor: string | null, call: number) => unknown;

async function invoke(args: Record<string, unknown>, logs: Handler, options: { build?: unknown; policy?: Policy } = {}) {
  const calls: string[] = [];
  let logCalls = 0;
  const client = new CursorClient({ apiKey: "test", baseUrl: "https://api.example.test", fetchImpl: async (input) => {
    const url = new URL(String(input));
    calls.push(url.pathname + url.search);
    if (url.pathname === "/v1/environments/env-alpha") return Response.json(environment);
    if (url.pathname === BUILD_PATH) return Response.json(options.build ?? build());
    if (url.pathname === LOGS_PATH) {
      const body = logs(url.searchParams.get("cursor"), ++logCalls);
      return body instanceof Response ? body : Response.json(body);
    }
    return Response.json({ error: { code: "not_found" } }, { status: 404 });
  } });
  const server = new McpServer({ name: "test", version: "test" });
  registerBuildReadTools(server, client, options.policy ?? policy());
  const [a, b] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: "test", version: "test" });
  await Promise.all([server.connect(b), mcp.connect(a)]);
  try {
    const result = await mcp.callTool({ name: "cursor_get_build_logs", arguments: { environmentPublicId: "env-alpha", buildId: "bld-1", ...args } });
    return {
      result, calls, logCalls: () => logCalls,
      structured: (result.structuredContent ?? {}) as Record<string, any>,
      text: (result.content as Array<{ text: string }>).map(entry => entry.text).join("\n"),
    };
  } finally { await mcp.close(); await server.close(); }
}

describe("cursor_get_build_logs", () => {
  it("is registered with the other Build reads and launches no agent", async () => {
    const server = new McpServer({ name: "test", version: "test" });
    const client = new CursorClient({ apiKey: "t", baseUrl: "https://api.example.test", fetchImpl: async () => { throw new Error("no call expected"); } });
    expect(registerBuildReadTools(server, client, policy())).toContain("cursor_get_build_logs");
    expect(registerBuildReadTools(new McpServer({ name: "t", version: "t" }), client, policy({ profiles: { p: { tools: ["read:*"], repos: ["acme/app"], environments: ["alpha"] } } })))
      .not.toContain("cursor_get_build_logs");
  });

  it("keeps the body out by default and stops at complete even though nextCursor is present", async () => {
    const { structured, text, logCalls, calls } = await invoke({}, (cursor, call) =>
      call === 1 ? page("export NPM_TOKEN=hunter2\n", { complete: false, status: "IN_PROGRESS", nextCursor: "c-1" })
        : page("done\n", { nextCursor: "c-2" }));
    expect(logCalls()).toBe(2);
    expect(calls.filter(c => c.startsWith(LOGS_PATH))).toEqual([LOGS_PATH, `${LOGS_PATH}?cursor=c-1`]);
    expect(structured.status).toBe("LOGS_COMPLETE_AT_READ");
    expect(structured.logs).toMatchObject({ complete: true, pagesRead: 2, nextCursor: "c-2", textIncluded: false, buildStatusAtRead: "SUCCEEDED" });
    expect(structured.logs.completeNote).toContain("as of this read");
    expect(`${text}\n${JSON.stringify(structured)}`).not.toContain("hunter2");
    expect(structured.build).toMatchObject({ buildId: "bld-1", status: "SUCCEEDED" });
  });

  it("returns the body when asked and every Build repository is in scope", async () => {
    const { structured } = await invoke({ includeText: true }, () => page("line one\nline two\n"));
    expect(structured.logs).toMatchObject({ textIncluded: true, text: "line one\nline two\n" });
    expect(structured.logs).not.toHaveProperty("withheldBytes");
  });

  it("accepts a page larger than the default body ceiling", async () => {
    const big = "x".repeat(4_500_000);
    const { structured, result } = await invoke({}, () => page(big));
    expect(result.isError).not.toBe(true);
    expect(structured.logs).toMatchObject({ fetchedBytes: 4_500_000, complete: true });
  });

  it.each([
    ["a repository outside the profile", build({ repoCommits: [{ repoUrl: "https://github.com/other/secret", commitSha: "a" }] })],
    ["no recorded repository", build({ requestedRefs: undefined, repoCommits: undefined })],
  ])("withholds the body for %s", async (_name, row) => {
    const { structured } = await invoke({ includeText: true }, () => page("secret body\n"), { build: row });
    expect(structured.logs.textIncluded).toBe(false);
    expect(structured.logs.textWithheldReason).toMatch(/repositor/);
    expect(JSON.stringify(structured)).not.toContain("secret body");
    expect(structured.logs).toMatchObject({ complete: true, fetchedBytes: 12 });
  });

  it("returns Build status when Cursor refuses the log with repository_access", async () => {
    const { structured, result, text } = await invoke({ includeText: true }, () =>
      Response.json({ error: { code: "repository_access", message: "no" } }, { status: 403 }));
    expect(result.isError).not.toBe(true);
    expect(structured.status).toBe("LOGS_UNAVAILABLE");
    expect(structured.build).toMatchObject({ buildId: "bld-1", status: "SUCCEEDED" });
    expect(structured.logs).toMatchObject({ available: false, code: "repository_access" });
    expect(text).toContain("buildStatus=SUCCEEDED");
  });

  it("does not hide a different 403", async () => {
    const { result } = await invoke({}, () => Response.json({ error: { code: "feature_unavailable" } }, { status: 403 }));
    expect(result.isError).toBe(true);
  });

  it("stops after one empty page of a running Build instead of polling", async () => {
    const { structured, logCalls } = await invoke({}, () => page("", { complete: false, status: "IN_PROGRESS", nextCursor: "c-same" }));
    expect(logCalls()).toBe(1);
    expect(structured.status).toBe("LOGS_PARTIAL");
    expect(structured.logs).toMatchObject({ complete: false, caughtUp: true, nextCursor: "c-same" });
  });

  it("bounds pages per call and returns the cursor", async () => {
    const { structured, logCalls } = await invoke({ maxPages: 3 }, (_cursor, call) =>
      page("more\n", { complete: false, status: "IN_PROGRESS", nextCursor: `c-${call}` }));
    expect(logCalls()).toBe(3);
    expect(structured.logs).toMatchObject({ complete: false, stoppedBy: "page_limit", nextCursor: "c-3", pagesRead: 3 });
  });

  it("returns a tail, never a prefix, and reports what it withheld when there is no export root", async () => {
    const lines = Array.from({ length: 4_000 }, (_, i) => `line ${String(i).padStart(4, "0")}\n`).join("");
    const { structured } = await invoke({ includeText: true }, () => page(lines, { nextCursor: "c-end" }));
    const shown = structured.logs.text as string;
    expect(shown.length).toBeGreaterThan(0);
    expect(shown.length).toBeLessThan(lines.length);
    expect(lines.endsWith(shown)).toBe(true);
    expect(shown.startsWith("line ")).toBe(true);
    expect(structured.logs).toMatchObject({ inlineIs: "tail", nextCursor: "c-end", export: { status: "not_configured" } });
    expect(structured.logs.withheldBytes + structured.logs.inlineBytes).toBe(Buffer.byteLength(lines));
    expect(JSON.stringify(structured).length).toBeLessThanOrEqual(32_768);
  });

  it("writes the full fetched text to the export root when the inline body is a tail", async () => {
    const root = await mkdtemp(join(tmpdir(), "build-logs-"));
    try {
      const lines = Array.from({ length: 4_000 }, (_, i) => `line ${String(i).padStart(4, "0")}\n`).join("");
      const run = () => invoke({ includeText: true }, () => page(lines), { policy: policy({ exportRoot: root }) });
      const first = await run();
      expect(first.structured.logs.export).toMatchObject({ status: "written", bytes: Buffer.byteLength(lines), dirUnderRoot: join("build-logs", "env-alpha") });
      const name = first.structured.logs.export.file as string;
      expect(name).toMatch(/^bld-1\.[0-9a-f]{16}\.log$/);
      expect(await readFile(join(root, "build-logs", "env-alpha", name), "utf8")).toBe(lines);
      expect((await run()).structured.logs.export).toMatchObject({ status: "reused", file: name });
      expect(await readdir(join(root, "build-logs", "env-alpha"))).toEqual([name]);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("does not export when the body is withheld", async () => {
    const root = await mkdtemp(join(tmpdir(), "build-logs-"));
    try {
      const lines = "x\n".repeat(40_000);
      const row = build({ repoCommits: [{ repoUrl: "https://github.com/other/secret", commitSha: "a" }] });
      await invoke({ includeText: true }, () => page(lines), { build: row, policy: policy({ exportRoot: root }) });
      expect(await readdir(root)).toEqual([]);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("returns an explicit retired outcome for a delegated resume handle without any API call", async () => {
    const { structured, calls, text } = await invoke({ resume: { agentId: "bc-1", runId: "run-1" } }, () => page("never"));
    expect(calls).toEqual([]);
    expect(structured.status).toBe("DELEGATION_RETIRED");
    expect(structured.retired).toMatchObject({ agentId: "bc-1", runId: "run-1", launched: false });
    expect(text).toContain("DELEGATION_RETIRED");
  });
});

describe("log helpers", () => {
  it("tailOf cuts on a character boundary and prefers a line start", () => {
    expect(tailOf("aaa\nbbb\nccc\n", 6)).toBe("ccc\n");
    expect(tailOf("short\n", 100)).toBe("short\n");
    const tail = tailOf("é".repeat(10), 5);
    expect(tail).toBe("éé");
  });

  it("requires a recorded, visible repository to establish scope", () => {
    const visible = (url: string) => url.includes("acme/app");
    expect(logRepositoryScope(build() as never, visible)).toEqual({ established: true });
    expect(logRepositoryScope(build({ requestedRefs: [], repoCommits: [] }) as never, visible).established).toBe(false);
    expect(logRepositoryScope(build({ repoCommits: [{ repoUrl: "https://github.com/x/y", commitSha: "a" }] }) as never, visible).established).toBe(false);
  });
});
