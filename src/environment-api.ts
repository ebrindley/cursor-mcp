import { z } from "zod";
import type { CursorClient } from "./client.js";
import { seg } from "./client.js";
import type { Profile } from "./config.js";
import { PolicyError } from "./errors.js";
import { allowsAnyRepo, repoKey, assertEnvironmentIdentity, assertEnvironmentReposAllowed, assertAgentReposAllowed, resolveEnvironmentBinding } from "./policy.js";
import { EnvironmentDefinitionSchema, normalizeDefinition } from "./environment-definition.js";
import { normalizeEnvironmentConfiguration } from "./cursor-cli-environments.js";

export const EnvironmentSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1).optional(),
  owner: z.enum(["personal", "team"]),
  repos: z.array(z.object({ url: z.string().min(1) })),
  createdAt: z.string(),
  updatedAt: z.string(),
  repoFile: z.object({ url: z.string(), path: z.string() }).optional(),
  environmentJson: z.string().optional(),
  versionId: z.string().optional(),
  buildSettings: z.object({
    pullLatestCode: z.string(),
    stalenessThresholdHours: z.number().int().nullable(),
    installTimeoutMinutes: z.number().int().nullable(),
  }).optional(),
});
export type Environment = z.infer<typeof EnvironmentSchema>;
export const EnvironmentListSchema = z.object({
  items: z.array(EnvironmentSchema),
  nextCursor: z.string().min(1).optional(),
});
export const EnvironmentHistorySchema = z.object({
  items: z.array(z.object({
    id: z.string(), createdAt: z.string(), kind: z.string(),
    title: z.string(), description: z.string(), current: z.boolean(),
    source: z.string().optional(), environmentJson: z.string().optional(),
  })),
  nextCursor: z.string().min(1).optional(),
});

function readBinding(profile: Profile | undefined, environment: Environment) {
  const pinned = profile?.environments?.find(e => typeof e !== "string" && e.publicId === environment.id);
  const name = typeof pinned === "object" ? pinned.name : environment.name;
  if (name === undefined) {
    if (profile?.environmentAccess !== "account") throw new PolicyError("unnamed environment is not in the active profile");
    return undefined;
  }
  const binding = assertEnvironmentIdentity(profile, name, environment.id);
  if (binding.scope !== undefined && binding.scope !== environment.owner)
    throw new PolicyError("environment ownership does not match the active profile");
  return binding;
}

export function assertEnvironmentRead(profile: Profile | undefined, environment: Environment): void {
  const binding = readBinding(profile, environment);
  const repos = environment.repos.map(r => r.url);
  if (binding) assertEnvironmentReposAllowed(profile, binding.name, repos);
  else assertAgentReposAllowed(profile, repos);
}

/** Use one effective policy for every historical repository in this response. */
export function environmentRepositoryVisibility(profile: Profile | undefined, environment: Environment): (url: string) => boolean {
  const binding = readBinding(profile, environment);
  const repos = binding?.repos ?? profile?.repos ?? [];
  const wildcard = allowsAnyRepo(repos);
  let allowed: Set<string>;
  try {
    allowed = new Set(wildcard ? [] : repos.map(repoKey));
  } catch (error) {
    if (!(error instanceof PolicyError)) throw error;
    // Preserve the existing decision for partially malformed legacy profile lists.
    return url => canReadEnvironmentRepository(profile, environment, url);
  }
  return url => {
    try {
      const key = repoKey(url);
      return wildcard || allowed.has(key);
    } catch (error) {
      if (error instanceof PolicyError) return false;
      throw error;
    }
  };
}

/** True when the effective repository policy for this environment allows any repository. */
export function environmentRepositoriesUnrestricted(profile: Profile | undefined, environment: Environment): boolean {
  const binding = readBinding(profile, environment);
  return allowsAnyRepo(binding?.repos ?? profile?.repos ?? []);
}

/** Historical builds may mention repositories the current profile cannot read. */
export function canReadEnvironmentRepository(profile: Profile | undefined, environment: Environment, repoUrl: string): boolean {
  try {
    assertEnvironmentRead(profile, { ...environment, repos: [{ url: repoUrl }] });
    return true;
  } catch (error) {
    if (error instanceof PolicyError) return false;
    throw error;
  }
}

/** Name-only cloud requests cannot carry the pin. Check the complete visible
 * catalog across owners before using a pinned name. A rename can still race dispatch. */
export async function assertLivePin(client: CursorClient, profile: Profile | undefined,
  name: string | undefined, signal?: AbortSignal, beforePage?: () => Promise<void>): Promise<void> {
  if (!profile || !name) return;
  const binding = profile.environments?.find(entry => typeof entry !== "string" && entry.name === name);
  if (!binding || typeof binding === "string") return;
  let cursor: string | undefined;
  let found = false;
  for (let i = 0; i < 10; i++) {
    if (beforePage) await beforePage();
    const page = await client.get("/v1/environments", EnvironmentListSchema, {
      query: { query: binding.name, named: true, limit: 100, cursor }, retry: false,
      ...(signal ? { signal } : {}),
    });
    for (const row of page.items) {
      if (row.name?.toLowerCase() !== binding.name.toLowerCase()) continue;
      if (found || row.name !== binding.name || row.id !== binding.publicId || row.owner !== binding.scope) {
        throw new PolicyError("Pinned environment identity is stale or ambiguous. Check its name, ID and owner.");
      }
      assertEnvironmentRead(profile, row);
      found = true;
    }
    cursor = page.nextCursor;
    if (!cursor) break;
  }
  if (!found || cursor) throw new PolicyError("Could not verify a unique visible environment for the pinned name.");
}

export async function readEnvironment(client: CursorClient, profile: Profile | undefined, id: string): Promise<Environment> {
  const environment = await client.get(`/v1/environments/${seg(id)}`, EnvironmentSchema);
  if (environment.id !== id) throw new PolicyError("environment response identifies a different environment");
  assertEnvironmentRead(profile, environment);
  return environment;
}

/**
 * Resolve an allowed environment name or a public id to a profile-checked
 * environment. A name can exist in more than one ownership scope, so it is never
 * resolved by taking the first match.
 */
export async function resolveEnvironmentTarget(
  client: CursorClient,
  profile: Profile | undefined,
  args: { environment?: string | undefined; environmentPublicId?: string | undefined },
): Promise<Environment> {
  const binding = args.environment ? resolveEnvironmentBinding(profile, args.environment) : undefined;
  let id = args.environmentPublicId ?? binding?.publicId;
  if (!id && !args.environment) throw new PolicyError("pass environmentPublicId or an allowed environment name");
  if (!id) {
    const matches = new Set<string>(); let cursor: string | undefined;
    for (let page = 0; page < 10; page++) {
      const listed = await client.get("/v1/environments", EnvironmentListSchema, { query: { limit: 100, cursor } });
      for (const e of listed.items) if (e.name === args.environment && (!binding?.scope || binding.scope === e.owner)) matches.add(e.id);
      cursor = listed.nextCursor;
      if (!cursor) break;
    }
    if (cursor || matches.size !== 1) throw new PolicyError("environment name is unresolved or ambiguous; pass environmentPublicId");
    id = [...matches][0]!;
  }
  if (binding?.publicId && id !== binding.publicId) throw new PolicyError("environmentPublicId does not match the profile binding");
  const environment = await readEnvironment(client, profile, id);
  if (args.environment && environment.name !== undefined && environment.name !== args.environment)
    throw new PolicyError("environment response name does not match the requested environment");
  return environment;
}

export function environmentEntry(environment: Environment, profile: Profile | undefined) {
  let inProfile = true;
  try { assertEnvironmentRead(profile, environment); } catch { inProfile = false; }
  return {
    environmentPublicId: environment.id, ...(environment.name ? { name: environment.name } : {}),
    scope: environment.owner, repos: environment.repos.map(r => r.url), inProfile,
    createdAt: environment.createdAt, updatedAt: environment.updatedAt,
  };
}

/** Configuration contents stay inside the adapter; only classified digests leave it. */
export function configurationRead(environment: Pick<Environment, "id" | "environmentJson" | "repoFile">) {
  let document: unknown;
  let note: string | undefined;
  if (environment.environmentJson !== undefined) {
    try { document = JSON.parse(environment.environmentJson); }
    catch { note = "Saved configuration is not valid JSON."; }
  }
  // `environmentJson` is Cursor's saved copy even when a repository file takes
  // precedence, so its digest must never be attributed to that file.
  const file = environment.repoFile && { source: "repository-file", path: environment.repoFile.path,
    note: "This read does not open the repository file, which can differ from Cursor's saved copy." };
  const saved = { source: "database", environmentJson: document, note };
  const normalized = normalizeEnvironmentConfiguration({
    environmentPublicId: environment.id,
    payload: !file ? [saved] : environment.environmentJson === undefined ? [file] : [file, saved],
  });
  if (!normalized.ok) throw new Error("Could not summarize saved configuration");
  const parsed = EnvironmentDefinitionSchema.safeParse(document);
  if (!parsed.success || !normalized.read.digest) return normalized.read;
  const { platform, virtualization, shell, macos, baseInstall } = normalizeDefinition(parsed.data);
  return { ...normalized.read, platform, virtualization, shell, macos, baseInstallDigest: baseInstall?.digest ?? null };
}
