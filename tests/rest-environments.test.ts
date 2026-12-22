import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { describe, expect, it } from "vitest";
import { CursorClient } from "../src/client.js";
import { PolicySchema } from "../src/config.js";
import { registerEnvironmentOperationTools } from "../src/tools/environment-operations.js";

const id = "env-1";
const repo = "ExampleOrg/ExampleRepo";
const environment = "scratch";
const document = { install: "echo private-script" };
const row = { id, name: environment, owner: "personal", repos: [{ url: "https://github.com/" + repo }],
  createdAt: "t", updatedAt: "t", environmentJson: JSON.stringify(document), versionId: "v1" };
const list = (items: unknown[] = [], nextCursor?: string) => Response.json({ items, nextCursor });
const create = { environment, document, repos: [repo] };

async function fixture(responses: Response[], grants = true, deletion = false, settings = false, free = false) {
  const policy = PolicySchema.parse({ deleteEnabled: deletion, defaultProfile: "test", profiles: { test: {
    repositoryFreeCreateNames: free ? [environment] : [], restCreateEnabled: grants, tools: ["*"], repos: [repo], environments: deletion || settings ? [{ name: environment, publicId: id, scope: "personal", repositoryFree: free, restDeleteEnabled: deletion && grants, restBuildSettingsEnabled: settings && grants }] : [environment],
  } } });
  const calls: Request[] = [];
  const api = new CursorClient({ apiKey: "offline", fetchImpl: async (url, init) => {
    calls.push(new Request(url, init));
    const next = responses.shift();
    if (!next) throw new Error("unexpected call");
    return next;
  } });
  const server = new McpServer({ name: "test", version: "1" });
  registerEnvironmentOperationTools(server, api, policy);
  const client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(a), server.connect(b)]);
  const call = async (args: Record<string, unknown>, name = "cursor_create_environment") => {
    const response = await client.callTool({ name, arguments: args });
    expect(JSON.stringify(response)).not.toMatch(/private-script|reflected-value/);
    return response;
  };
  const confirmation = async (args: Record<string, unknown>, name?: string) => {
    const response = await call(args, name);
    expect(response.structuredContent).toMatchObject({ status: "CONFIRMATION_REQUIRED" });
    const { result } = response.structuredContent as { result: { preview: { previewToken: string } } };
    return { ...args, confirm: true, preview: result.preview, previewToken: result.preview.previewToken };
  };
  return { calls, client, call, confirmation };
}

describe("personal environment creation", () => {
  it("does not register on wildcard access alone", async () => {
    const { client } = await fixture([], false);
    expect((await client.listTools()).tools.map(t => t.name)).not.toContain("cursor_create_environment");
  });

  it("checks scope, definition and confirmation before dispatch", async () => {
    const { call, calls, confirmation } = await fixture([]);
    for (const extra of [{ repos: [] }, { repos: ["other/repo"] }, { repos: [repo, repo.toLowerCase()] },
      { environment: "other" }, { document: { install: 1 } }]) {
      expect((await call({ ...create, ...extra })).isError).toBe(true);
    }
    expect((await call({ ...await confirmation(create), document: {} })).structuredContent)
      .toMatchObject({ status: "PREVIEW_MISMATCH" });
    expect(calls).toHaveLength(0);
  });

  it.each([
    [{ platform: "macos", ...document }, { xcode: "27" }, "CREATED"],
    [{ platform: "macos", macos: { xcode: "27.2" } }, { xcode: "27.2" }, "CREATED"],
    [{ platform: "macos", macos: { xcode: "27.2" } }, { xcode: "27" }, "CREATE_UNVERIFIED"],
    [{ platform: "macos" }, { xcode: "27" }, "CREATE_UNVERIFIED"],
    [document, { xcode: "27" }, "CREATE_UNVERIFIED"],
  ] as const)("checks repository-free readback of %j", async (candidate, macos, status) => {
    const target = { ...create, document: candidate, repos: [] };
    const saved = { ...row, repos: [], environmentJson: JSON.stringify({ ...candidate, macos }) };
    const { call, calls, confirmation } = await fixture([list(), Response.json(saved, { status: 201 }), Response.json(saved)], true, false, false, true);
    const result = await call(await confirmation(target));
    expect(result.structuredContent).toMatchObject({ status });
    expect(await calls[1]!.json()).toMatchObject({ repos: [], environmentJson: JSON.stringify(candidate) });
    if (status === "CREATED") {
      expect(result.structuredContent).toMatchObject({ result: { binding: { repositoryFree: true } } });
      if (!("macos" in candidate)) expect(result.structuredContent).toMatchObject({ result: { serverAssigned: { "macos.xcode": "27" } } });
    }
  });

  it("checks dependencies before creating a restricted or repository-free environment", async () => {
    const { calls, call } = await fixture([], true, false, false, true);
    for (const repos of [[], [repo]]) {
      const result = await call({ ...create, repos, document: { repositoryDependencies: ["github.com/ExampleOrg/other"] } });
      expect(result.isError).toBe(true);
    }
    expect(calls).toHaveLength(0);
  });

  it("creates once and returns a binding without write grants after readback", async () => {
    const { call, calls, confirmation } = await fixture([list(), Response.json(row, { status: 201 }), Response.json(row)]);
    const response = await call(await confirmation(create));
    expect(response.structuredContent).toMatchObject({ status: "CREATED", result: {
      environmentPublicId: id, versionId: "v1", binding: { publicId: id, name: environment, scope: "personal" },
    } });
    expect(calls.map(r => r.method)).toEqual(["GET", "POST", "GET"]);
    expect(await calls[1]!.json()).toEqual({ name: environment, owner: "personal", repos: row.repos, environmentJson: row.environmentJson });
    expect(JSON.stringify(response)).not.toContain("restSaveEnabled");
  });

  it.each([
    [503, "insufficient_capacity", "OUTCOME_UNKNOWN"],
    [408, "no_capacity", "OUTCOME_UNKNOWN"],
    [403, "privacy_mode", "REFUSED"],
    [409, "feature_unavailable", "NAME_CONFLICT"],
  ] as const)("preserves create reconciliation on %s %s", async (status, code, expected) => {
    const { call, calls, confirmation } = await fixture([list(), Response.json({ error: { code, message: "reflected-value" } }, { status }), list([row])]);
    const response = await call(await confirmation({ ...create, document: { platform: "macos" } }));
    expect(response.structuredContent).toMatchObject({ status: expected });
    if (expected === "OUTCOME_UNKNOWN") {
      expect(response.structuredContent).toMatchObject({ result: { candidateId: id, reason: expect.stringContaining("capacity") } });
      expect(calls.map(r => r.method)).toEqual(["GET", "POST", "GET"]);
    } else {
      expect(calls.map(r => r.method)).toEqual(["GET", "POST"]);
      if (status === 403) expect(response.structuredContent).toMatchObject({ result: { httpStatus: 403, reason: expect.stringContaining("Privacy Mode") } });
    }
  });

  it.each([409, 503])("never adopts a conflict or retries a failed POST (%s)", async status => {
    const { call, calls, confirmation } = await fixture([list(), new Response("reflected-value", { status }), list([row])]);
    const response = await call(await confirmation(create));
    expect(response.structuredContent).toMatchObject(status === 409 ? { status: "NAME_CONFLICT" }
      : { status: "OUTCOME_UNKNOWN", result: { candidateId: id } });
    expect(calls.filter(r => r.method === "POST")).toHaveLength(1);
  });

  it("checks subsequent pages for existing names", async () => {
    const { call, calls, confirmation } = await fixture([list([], "next"), list([row])]);
    expect((await call(await confirmation(create))).structuredContent).toMatchObject({ status: "NAME_CONFLICT" });
    expect(calls.map(r => r.method)).toEqual(["GET", "GET"]);
  });
});

describe("personal REST deletion", () => {
  const name = "cursor_delete_environment";
  const args = { environment, environmentPublicId: id, rest: true };
  it("requires the global and per-binding grants", async () => {
    const off = await fixture([]);
    expect((await off.client.listTools()).tools.some(t => t.name === name)).toBe(false);
    const denied = await fixture([], false, true);
    expect((await denied.call(args, name)).isError).toBe(true);
    expect(denied.calls).toHaveLength(0);
  });

  it("requires explicit empty metadata and the binding for repository-free deletion", async () => {
    const empty = { ...row, repos: [] };
    const missing = { ...row, repos: undefined };
    const blocked = await fixture([Response.json(empty)], true, true);
    expect((await blocked.call(args, name)).isError).toBe(true);
    const { call, confirmation } = await fixture([Response.json(missing), Response.json(row), Response.json(empty), Response.json(empty),
      Response.json({ id }), new Response(null, { status: 404 }), list()], true, true, false, true);
    expect((await call(args, name)).isError).toBe(true);
    expect((await call(args, name)).isError).toBe(true);
    expect((await call(await confirmation(args, name), name)).structuredContent).toMatchObject({ status: "DELETED" });
  });

  it("binds a fresh personal target and checks both ID and complete catalog", async () => {
    const { call, calls, confirmation } = await fixture([Response.json(row), Response.json(row),
      Response.json({ id }), new Response(null, { status: 404 }), list([], "second"), list()], true, true);
    expect((await call(await confirmation(args, name), name)).structuredContent).toMatchObject({ status: "DELETED" });
    expect(calls.map(r => r.method)).toEqual(["GET", "GET", "DELETE", "GET", "GET", "GET"]);
    expect(new URL(calls[2]!.url).pathname).toBe("/v1/environments/" + id);
  });

  it("refuses changed targets, team scope and repository files", async () => {
    const { call, calls, confirmation } = await fixture([Response.json(row), Response.json({ ...row, versionId: "v2" }),
      Response.json({ ...row, owner: "team" }), Response.json({ ...row, repoFile: { url: repo, path: "file" } })], true, true);
    expect((await call(await confirmation(args, name), name)).structuredContent).toMatchObject({ status: "PREVIEW_MISMATCH" });
    expect((await call(args, name)).isError).toBe(true);
    expect((await call(args, name)).isError).toBe(true);
    expect(calls.every(r => r.method === "GET")).toBe(true);
  });

  it.each([
    [Response.json({ id: "other" }), "OUTCOME_UNKNOWN"],
    [new Response("reflected-value", { status: 503 }), "OUTCOME_UNKNOWN"],
    [Response.json({ id }), "DELETE_UNVERIFIED"],
  ] as const)("never retries or treats ambiguous evidence as deletion %#", async (receipt, status) => {
    const { call, calls, confirmation } = await fixture([Response.json(row), Response.json(row), receipt,
      new Response(null, { status: 404 }), list([row])], true, true);
    expect((await call(await confirmation(args, name), name)).structuredContent).toMatchObject({ status });
    expect(calls.filter(r => r.method === "DELETE")).toHaveLength(1);
  });
});

describe("standalone REST Build settings", () => {
  const name = "cursor_save_environment";
  const args = { environment, environmentPublicId: id, rest: { buildSettings: { installTimeoutMinutes: null } } };
  const before = { pullLatestCode: "never", stalenessThresholdHours: 0, installTimeoutMinutes: 45 };
  const snapshot = (settings = before) =>
    Response.json({ ...row, buildSettings: settings }, { headers: { etag: '"v1"' } });
  const ack = () => new Response(null, { status: 204, headers: { etag: '"v1"' } });

  it("resets one setting without sending configuration or requiring a version bump", async () => {
    const { call, calls, confirmation } = await fixture([snapshot(), snapshot(), ack(),
      snapshot({ ...before, installTimeoutMinutes: 90 })], true, false, true);
    const result = await call(await confirmation(args, name), name);
    expect(result.structuredContent).toMatchObject({ status: "SETTINGS_UPDATED", result: { versionId: "v1" } });
    expect(calls.map(c => c.method)).toEqual(["GET", "GET", "PATCH", "GET"]);
    expect(calls[2]!.headers.get("if-match")).toBe('"v1"');
    expect(await calls[2]!.json()).toEqual(args.rest);
  });

  it("detects concurrent edits despite an identical ETag", async () => {
    const { call, calls, confirmation } = await fixture([snapshot(), snapshot({ ...before, stalenessThresholdHours: 2 })], true, false, true);
    expect((await call(await confirmation(args, name), name)).structuredContent).toMatchObject({ status: "PREVIEW_MISMATCH" });
    expect(calls.every(c => c.method === "GET")).toBe(true);
  });

  it("does not assert success after a mismatched readback", async () => {
    const { call, confirmation } = await fixture([snapshot(), snapshot(), ack(), snapshot()], true, false, true);
    expect((await call(await confirmation(args, name), name)).structuredContent).toMatchObject({ status: "SETTINGS_UNVERIFIED" });
  });

  it("keeps settings and configuration permissions separate and refuses mixed or invalid fields", async () => {
    const denied = await fixture([], false, false, true);
    expect((await denied.call(args, name)).isError).toBe(true);
    const { call, calls } = await fixture([], true, false, true);
    for (const rest of [{ set: {} }, { ...args.rest, remove: ["start"] }, { buildSettings: {} },
      { buildSettings: { pullLatestCode: "always" } }, { buildSettings: { installTimeoutMinutes: 4 } },
      { buildSettings: { stalenessThresholdHours: 8761 } }]) {
      expect((await call({ ...args, rest }, name)).isError).toBe(true);
    }
    expect(calls).toHaveLength(0);
  });
});
