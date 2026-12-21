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

async function fixture(responses: Response[], grants = true) {
  const policy = PolicySchema.parse({ defaultProfile: "test", profiles: { test: {
    restCreateEnabled: grants, tools: ["*"], repos: [repo], environments: [environment],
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
    for (const extra of [{ repos: ["other/repo"] }, { repos: [repo, repo.toLowerCase()] },
      { environment: "other" }, { document: { install: 1 } }]) {
      expect((await call({ ...create, ...extra })).isError).toBe(true);
    }
    expect((await call({ ...await confirmation(create), document: {} })).structuredContent)
      .toMatchObject({ status: "PREVIEW_MISMATCH" });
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
