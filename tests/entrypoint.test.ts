/**
 * The entry-point guard decides whether `main()` runs at all. When it decides
 * wrongly the process still exits 0 and prints nothing, so a host sees a server
 * that connected and offered no tools -- indistinguishable from a broken build.
 *
 * That is not hypothetical: a release-symlink deployment launches this file
 * through a symlink, Node resolves `import.meta.url` through realpath(3) while
 * `argv[1]` keeps the link path, and a guard comparing the two silently
 * disabled every host.
 */

import { spawn } from "node:child_process";
import { mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { describe, expect, it } from "vitest";

async function policyFile(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "cursor-mcp-entry-"));
  const path = join(dir, "policy.json");
  await writeFile(
    path,
    JSON.stringify({ defaultProfile: "p", profiles: { p: { tools: ["read:*"] } } }),
    "utf8",
  );
  return path;
}

/** Runs the server at `entry` to the point where it announces its tool surface. */
async function startedSurface(entry: string, policy: string): Promise<string> {
  const child = spawn(process.execPath, ["node_modules/tsx/dist/cli.mjs", entry], {
    // CURSOR_MCP_LOG_LEVEL is pinned because the assertion below reads an info
    // line: inheriting `error` from the shell or a CI job would fail this test
    // while the guard under test was perfectly correct.
    env: {
      ...process.env,
      CURSOR_API_KEY: "dummy-not-real",
      CURSOR_MCP_POLICY: policy,
      CURSOR_MCP_LOG_LEVEL: "info",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (c: Buffer) => (stderr += c.toString()));
  child.stdout.resume();
  await new Promise<number | null>((done) => {
    child.on("close", done);
    child.stdin.end();
  });
  return stderr;
}

describe("entry-point detection", () => {
  it("starts when launched by its own path", async () => {
    expect(await startedSurface("src/server.ts", await policyFile())).toContain("ready:");
  }, 30_000);

  it("starts when launched through a symlink", async () => {
    // Both the link and its target are absolute, which is what a deployment that
    // activates releases by renaming a symlink produces.
    const dir = await mkdtemp(join(tmpdir(), "cursor-mcp-link-"));
    const link = join(dir, "server.ts");
    await symlink(resolve("src/server.ts"), link);

    expect(await startedSurface(link, await policyFile())).toContain("ready:");
  }, 30_000);

  it("exposes cloud scope through production initialization and tool discovery", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cursor-mcp-presentation-"));
    const policy = join(dir, "policy.json");
    await writeFile(policy, JSON.stringify({
      deleteEnabled: true,
      defaultProfile: "p",
      profiles: { p: { tools: ["*"], repos: ["*"], environments: ["example"] } },
      vm: { agentId: "bc-metadata-test" }, terminal: { executeEnabled: true },
      exportRoot: dir,
    }));
    const client = new Client({ name: "presentation-test", version: "1" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["node_modules/tsx/dist/cli.mjs", "src/server.ts"],
      env: {
        ...process.env,
        CURSOR_API_KEY: "dummy-not-real",
        CURSOR_MCP_POLICY: policy,
        CURSOR_MCP_LOG_LEVEL: "error",
      },
      stderr: "pipe",
    });
    try {
      // Initialization and tools/list use no Cursor API or VM operation.
      await client.connect(transport);
      expect(client.getServerVersion()).toMatchObject({
        name: "cursor-mcp",
        title: "Cursor Cloud Agents & VMs",
      });
      expect(client.getInstructions()).toContain("not a general local coding or research runner");
      expect(client.getInstructions()).toContain("do not silently provision a cloud workspace");
      const { tools } = await client.listTools();
      expect(tools.every(tool => tool.title?.startsWith("Cursor Cloud:"))).toBe(true);
      const tool = (name: string) => {
        const found = tools.find(candidate => candidate.name === name);
        expect(found, name).toBeDefined();
        return found!;
      };
      const launch = tool("cursor_create_agent");
      expect(launch.description).toContain("remote workspace, not local cursor-agent");
      expect(launch.inputSchema.properties?.repo).toMatchObject({
        type: "string",
        description: expect.stringContaining("Once cloud execution is selected"),
      });
      expect(tool("cursor_create_run").description).toContain("existing Cursor Cloud Agent");
      expect(tool("cursor_list_models").description).toContain("not the local Cursor CLI catalog");
      expect(tool("cursor_terminal_execute").description).toContain("not the caller's local checkout");
      expect(tool("cursor_validate_environment_definition").description).toContain("Locally check");
      expect(tool("cursor_get_build").description).toContain("public API");
      expect(tool("cursor_publish_environment").description).toContain("local Cursor CLI to create a pull request");
      expect(tool("cursor_export_run").description).toContain("configured local export root");
    } finally {
      await client.close();
    }
  }, 30_000);

  it("registers only the tools of the profile CURSOR_MCP_PROFILE selects", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cursor-mcp-profile-"));
    const policy = join(dir, "policy.json");
    await writeFile(policy, JSON.stringify({
      deleteEnabled: true,
      defaultProfile: "dev",
      profiles: {
        dev: { tools: ["cursor_list_agents", "cursor_create_agent"], repos: ["*"] },
        cleanup: { tools: ["cursor_list_agents", "cursor_delete_agent"], repos: ["*"] },
      },
    }));
    const listed = async (profile?: string) => {
      const client = new Client({ name: "profile-test", version: "1" });
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: ["node_modules/tsx/dist/cli.mjs", "src/server.ts"],
        env: {
          ...process.env,
          CURSOR_API_KEY: "dummy-not-real",
          CURSOR_MCP_POLICY: policy,
          CURSOR_MCP_LOG_LEVEL: "error",
          CURSOR_MCP_PROFILE: profile ?? "",
        },
        stderr: "pipe",
      });
      try {
        await client.connect(transport);
        return (await client.listTools()).tools.map(tool => tool.name).sort();
      } finally {
        await client.close();
      }
    };
    expect(await listed()).toEqual(["cursor_create_agent", "cursor_list_agents"]);
    expect(await listed("cleanup")).toEqual(["cursor_delete_agent", "cursor_list_agents"]);
  }, 60_000);
});
