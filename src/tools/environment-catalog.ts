/** Saved-environment discovery, configuration digests, and history through REST. */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { seg, type CursorClient } from "../client.js";
import { activeProfile, type Policy } from "../config.js";
import { EnvironmentListSchema, EnvironmentHistorySchema, canReadEnvironmentRepository, readEnvironment, environmentEntry, configurationRead } from "../environment-api.js";
import { fitInventoryPage, inventoryPosition } from "./inventory-page.js";
import { READ } from "./annotations.js";
import { defineTool } from "./register.js";
import { ok } from "./result.js";

export const ENVIRONMENT_LIST_TOOL = "cursor_list_environments";
export const ENVIRONMENT_CONFIGURATION_TOOL = "cursor_get_environment_configuration";
export const ENVIRONMENT_HISTORY_TOOL = "cursor_list_environment_history";
const Block = z.record(z.string(), z.unknown());
const PublicId = z.string().trim().min(1).max(200).regex(/^[A-Za-z0-9_.:-]+$/);
const Cursor = z.string().min(1).max(8192).optional();

export function registerEnvironmentCatalogTools(server: McpServer, client: CursorClient, policy: Policy): string[] {
  const profile = activeProfile(policy);
  const names: string[] = [];
  if (defineTool(server, policy, profile, {
    name: ENVIRONMENT_LIST_TOOL,
    config: {
      title: "Cursor Cloud: list environments",
      description: "List saved environments through the public API. Follow nextCursor; visibility checks and concurrent updates can make the catalog incomplete.",
      inputSchema: { scope: z.enum(["personal", "team"]).optional(), cursor: Cursor, limit: z.number().int().min(1).max(100).default(20) },
      outputSchema: { status: z.string(), authority: z.string(), environments: z.array(Block), catalog: Block, nextCursor: z.string().optional() },
      annotations: READ,
    },
    handler: async (args: { scope?: string; cursor?: string; limit: number }) => {
      const position = inventoryPosition("environments", args.cursor);
      const page = await client.get("/v1/environments", EnvironmentListSchema, { query: { limit: args.limit, cursor: position[0] ?? undefined } });
      const rows = page.items.map(environment => {
        if (args.scope && environment.owner !== args.scope) return undefined;
        const data = environmentEntry(environment, profile);
        return { data, text: `${data.name ?? "(unnamed)"}  ${data.environmentPublicId}  ${data.scope}`,
          compact: { data: { environmentPublicId: environment.id, scope: data.scope, inProfile: data.inProfile, compact: true },
            text: `${environment.id}  ${data.scope} (compact)` } };
      });
      const fitted = fitInventoryPage({ tool: "environments", position, identity: [args.scope, args.limit, page.items.map(e => e.id)],
        rows, next: page.nextCursor, maxBytes: policy.maxResponseBytes,
        render: (items, _, count) => ({ structured: { status: "LISTED", authority: "api-key", environments: items.map(i => i.data),
          catalog: { source: "api", complete: false, returned: items.length, reported: count } },
          text: items.map(i => i.text).join("\n") || "(no matching environments on this page)" }),
      });
      return ok({ source: "GET /v1/environments", policy, ...fitted });
    },
  })) names.push(ENVIRONMENT_LIST_TOOL);
  if (defineTool(server, policy, profile, {
    name: ENVIRONMENT_CONFIGURATION_TOOL,
    config: {
      title: "Cursor Cloud: get environment configuration",
      description: "Read saved environment configuration as classified digests through the public API. Enforces environment and repository grants; scripts are omitted.",
      inputSchema: { environmentPublicId: PublicId },
      outputSchema: { status: z.string(), authority: z.string(), configuration: Block, versionId: z.string().optional(), buildSettings: Block.optional(), repoFile: Block.optional() },
      annotations: READ,
    },
    handler: async (args: { environmentPublicId: string }) => {
      const environment = await readEnvironment(client, profile, args.environmentPublicId);
      if (environment.repoFile && !canReadEnvironmentRepository(profile, environment, environment.repoFile.url)) {
        throw new Error("Configuration source repository is outside the active profile.");
      }
      const configuration = configurationRead(environment);
      return ok({ source: "GET /v1/environments/{id}", policy,
        text: [`Configuration ${configuration.classification}: ${configuration.digest ?? "unavailable"}`,
          ...(environment.repoFile ? [`Source: ${environment.repoFile.url} ${environment.repoFile.path} (file not read; any digest is of Cursor's saved copy)`] : []),
          ...(environment.buildSettings ? [`Build settings: ${JSON.stringify(environment.buildSettings)}`] : []),
        ].join("\n"),
        structured: { status: "READ", authority: "api-key", configuration,
          ...(environment.buildSettings && { buildSettings: environment.buildSettings }),
          ...(environment.repoFile && { repoFile: environment.repoFile }),
          ...(environment.versionId ? { versionId: environment.versionId } : {}) },
      });
    },
  })) names.push(ENVIRONMENT_CONFIGURATION_TOOL);
  if (defineTool(server, policy, profile, {
    name: ENVIRONMENT_HISTORY_TOOL,
    config: {
      title: "Cursor Cloud: environment history",
      description: "Read a page of environment history through the public API. Saved configurations are represented by digests. Follow nextCursor.",
      inputSchema: { environmentPublicId: PublicId, cursor: Cursor, limit: z.number().int().min(1).max(100).default(20) },
      outputSchema: { status: z.string(), authority: z.string(), environmentPublicId: z.string(), events: z.array(Block), nextCursor: z.string().optional() },
      annotations: READ,
    },
    handler: async (args: { environmentPublicId: string; cursor?: string; limit: number }) => {
      const environment = await readEnvironment(client, profile, args.environmentPublicId);
      const position = inventoryPosition("environment-history", args.cursor);
      const page = await client.get(`/v1/environments/${seg(environment.id)}/history`, EnvironmentHistorySchema,
        { query: { limit: args.limit, cursor: position[0] ?? undefined } });
      const rows = page.items.map(({ environmentJson, ...event }) => ({
        data: { ...event, ...(environmentJson === undefined ? {} : { configuration: configurationRead({ id: environment.id, environmentJson }) }) },
        text: `${event.id}  ${event.createdAt}  ${event.kind}  ${event.title}`,
        compact: { data: { id: event.id, kind: event.kind, current: event.current, compact: true },
          text: `${event.id}  ${event.kind} (compact; increase maxResponseBytes for full details)` },
      }));
      const fitted = fitInventoryPage({ tool: "environment-history", position, identity: [environment.id, args.limit, page.items.map(e => e.id)],
        rows, next: page.nextCursor, maxBytes: policy.maxResponseBytes,
        render: items => ({ structured: { status: "READ", authority: "api-key", environmentPublicId: environment.id, events: items.map(i => i.data) },
          text: items.map(i => i.text).join("\n") || "(no history on this page)" }),
      });
      return ok({ source: "GET /v1/environments/{id}/history", policy, ...fitted });
    },
  })) names.push(ENVIRONMENT_HISTORY_TOOL);
  return names;
}
