/**
 * Artifacts: the only way work leaves a cloud VM other than a branch or a PR.
 *
 * Three facts shape this module:
 *
 *   - Artifacts are agent-scoped, not run-scoped. The workspace persists across
 *     runs, so there is no run id in either path.
 *   - Code changes do not appear here. They land on the run's branch. This holds
 *     what the agent deliberately saved -- a log, a diff, a screenshot.
 *   - The directory is the VM's workspace artifacts directory, `/opt/cursor/
 *     artifacts` (a symlink to `/cursor/stores/<agentId>/artifacts`), and NOT a
 *     directory called `artifacts` in the checked-out repository. Verified by
 *     writing to both: the repository one lists nothing at all. Returned paths
 *     keep the `artifacts/` prefix and are what `cursor_get_artifact_url` wants
 *     back, unchanged.
 *
 * Only the URL tool returns the presigned credential. Inline reads use a
 * separate storage request and never send the Cursor key to the storage host.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { AgentScope } from "../agent-scope.js";
import type { CursorClient } from "../client.js";
import { seg } from "../client.js";
import type { Policy } from "../config.js";
import { activeProfile } from "../config.js";
import { ArtifactListSchema, ArtifactUrlSchema, artifactLine } from "../schemas.js";
import { READ } from "./annotations.js";
import type { GateableConfig, ToolSpec } from "./register.js";
import { defineTool } from "./register.js";
import { ok } from "./result.js";

const AgentId = z.string().min(1).max(128).describe("Agent id, in `bc-<uuid>` form.");

export function registerArtifactTools(
  server: McpServer,
  client: CursorClient,
  policy: Policy,
  scope = new AgentScope(client, activeProfile(policy)),
): string[] {
  const profile = activeProfile(policy);
  const registered: string[] = [];

  const define = <C extends GateableConfig, A extends unknown[]>(
    spec: ToolSpec<C, A>,
  ) => {
    if (defineTool(server, policy, profile, spec)) registered.push(spec.name);
  };

  define({
    name: "cursor_list_artifacts",
    config: {
      title: "Cursor Cloud: list artifacts",
      description:
        "List files an agent saved under /opt/cursor/artifacts; the way to collect job outputs, with no terminal access needed. Code changes land on the branch.",
      inputSchema: { agentId: AgentId },
      outputSchema: {
        artifacts: z.array(
          z.object({
            path: z.string(),
            sizeBytes: z.number().optional(),
            updatedAt: z.string().optional(),
          }),
        ),
      },
      annotations: READ,
    },
    handler: async (args: { agentId: string }) => {
      await scope.assert(args.agentId);
      const path = `/v1/agents/${seg(args.agentId)}/artifacts`;
      const payload = await client.get(path, ArtifactListSchema);
      return ok({
        source: `GET ${path}`,
        text: payload.items.map(artifactLine).join("\n") || "(no artifacts: files appear only after something on the VM writes under /opt/cursor/artifacts)",
        structured: {
          artifacts: payload.items.map((a) => ({
            path: a.path,
            ...(a.sizeBytes === undefined ? {} : { sizeBytes: a.sizeBytes }),
            ...(a.updatedAt === undefined ? {} : { updatedAt: a.updatedAt }),
          })),
        },
        policy,
      });
    },
  });

  define({
    name: "cursor_get_artifact_url",
    config: {
      title: "Cursor Cloud: get artifact download URL",
      description:
        "Mint a 15-minute presigned download URL for one artifact path from cursor_list_artifacts.",
      inputSchema: {
        agentId: AgentId,
        // Passed through as the API returned it. The relative form is the only one
        // v1 accepts, and this server does not rewrite it: a path it reconstructed
        // would be a path the caller cannot check against the listing.
        path: z
          .string()
          .min(1)
          .describe("Artifact path exactly as cursor_list_artifacts returned it."),
      },
      outputSchema: { url: z.string(), expiresAt: z.string().optional() },
      // A read: it mints a credential but changes nothing. The URL is itself a
      // bearer credential for that one object, which the description says so a
      // caller does not paste it somewhere durable.
      annotations: READ,
    },
    handler: async (args: { agentId: string; path: string }) => {
      await scope.assert(args.agentId);
      const route = `/v1/agents/${seg(args.agentId)}/artifacts/download`;
      const payload = await client.get(route, ArtifactUrlSchema, {
        // In the query string, not the path, so URLSearchParams does the encoding
        // and a path containing `/` or `..` cannot escape the route. Whether it
        // resolves inside `artifacts/` is the API's rule to enforce, and it does.
        query: { path: args.path },
      });
      return ok({
        source: `GET ${route}`,
        text: [
          payload.url,
          `expires=${payload.expiresAt ?? "(unstated; treat as 15 minutes)"}`,
        ].join("\n"),
        structured: {
          url: payload.url,
          ...(payload.expiresAt === undefined
            ? {}
            : { expiresAt: payload.expiresAt }),
        },
        policy,
      });
    },
  });

  define({
    name: "cursor_read_artifact",
    config: {
      title: "Cursor Cloud: read text artifact",
      description: "Read a small UTF-8 report or log by exact path from cursor_list_artifacts. Files belong to the agent and can predate the run.",
      inputSchema: { agentId: AgentId, path: z.string().min(1) },
      outputSchema: { text: z.string().optional() },
      annotations: READ,
    },
    handler: async (args: { agentId: string; path: string }) => {
      await scope.assert(args.agentId);
      const route = `/v1/agents/${seg(args.agentId)}/artifacts/download`;
      const { url } = await client.get(route, ArtifactUrlSchema, { query: { path: args.path } });
      const text = await client.readArtifactText(url, Math.min(policy.maxResponseBytes, 256 * 1024));
      const source = "agent artifact";
      return ok({ source, text, structured: {}, fenced: { text: { source, text } }, policy });
    },
  });

  return registered;
}
