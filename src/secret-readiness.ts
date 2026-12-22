import { z } from "zod";
import { currentRequestScope, type CursorClient } from "./client.js";
import type { Profile } from "./config.js";
import { resolveEnvironmentTarget } from "./environment-api.js";
import { CursorApiError, PolicyError } from "./errors.js";
import { assertRepoAllowed, repoKey } from "./policy.js";
import {
  bytesFit, MAX_SECRET_PAGES, MIN_PAGE_BUDGET_MS, readSecretInventory,
  SecretInventoryTooLargeError, type SecretEntry, type SecretInventoryScope,
} from "./secret-inventory.js";

export const CheckInput = z.strictObject({
  repository: z.string().min(1).max(2048).optional().describe("Omit only for an explicitly authorized repository-free environment."),
  requiredNames: z.array(z.string().max(255).regex(/^[A-Za-z_][A-Za-z0-9_]*$/)).min(1).max(32),
  includeInherited: z.boolean().optional().describe("For an environment only, also check your personal and team inventories."),
});

type Scope = Exclude<SecretInventoryScope, "account">;
interface Scan {
  scope: Scope;
  items: SecretEntry[];
  incomplete?: string;
}

export const ReadinessSchema = z.object({
  repository: z.string().nullable(),
  environmentPublicId: z.string().optional(),
  scopes: z.array(z.object({ scope: z.string(), incomplete: z.string().optional() })),
  complete: z.boolean(),
  items: z.array(z.object({
    name: z.string(),
    state: z.enum(["configured", "ambiguous", "missing", "other_repositories", "build_only", "unknown"]),
    matches: z.array(z.object({ scope: z.string(), count: z.number() })),
    effectiveScope: z.string().optional(),
    shadowedScopes: z.array(z.string()).optional(),
  })),
});
export type Readiness = z.infer<typeof ReadinessSchema>;

function assess(name: string, repository: string | null, scans: Scan[]): Readiness["items"][number] {
  const matches: { scope: Scope; count: number }[] = [];
  let uncertain = false, elsewhere = false, buildOnly = false;
  let winnerEstablished = false;
  for (const { scope, items, incomplete } of scans) {
    if (incomplete) uncertain = true;
    let count = 0;
    for (const item of items) {
      if (item.name.toLowerCase() !== name.toLowerCase()) continue;
      if (repository === null && item.repos.length) {
        if (item.name === name) elsewhere = true;
        continue;
      }
      let unsupported = false;
      if (item.repos.length && !item.repos.some(repo => {
        try { return repoKey(repo) === repository; }
        catch { unsupported = true; return false; }
      })) {
        if (unsupported) uncertain = true;
        else if (item.name === name) elsewhere = true;
        continue;
      }
      if (item.name !== name) {
        uncertain = true;
        continue;
      }
      if (item.type === "build_secret") buildOnly = true;
      else if (["runtime_secret", "environment_variable", "http_secret"].includes(item.type)) count++;
      else uncertain = true;
    }
    if (count) {
      // A lower-priority read cannot displace a complete higher-priority match.
      if (!matches.length && !uncertain) winnerEstablished = true;
      matches.push({ scope, count });
    }
  }
  const base = { name, matches };
  if (uncertain && !winnerEstablished) return { ...base, state: "unknown" };
  const [first, ...rest] = matches;
  if (!first) return { ...base, state: buildOnly ? "build_only" : elsewhere ? "other_repositories" : "missing" };
  if (first.count > 1) return { ...base, state: "ambiguous" };
  return { ...base, state: "configured", effectiveScope: first.scope,
    ...(rest.length ? { shadowedScopes: rest.map(m => m.scope) } : {}) };
}

export async function checkReadiness(client: CursorClient, profile: Profile | undefined,
  scope: Scope, target: { environment?: string | undefined; environmentPublicId?: string | undefined },
  check: z.infer<typeof CheckInput>): Promise<Readiness> {
  if (check.includeInherited && scope !== "environment") {
    throw new PolicyError("includeInherited requires scope=environment.");
  }
  if (!profile) throw new PolicyError("Secret checks require a profile with repository access.");
  const repository = check.repository === undefined ? null : repoKey(assertRepoAllowed(profile, check.repository));
  const env = scope === "environment" ? await resolveEnvironmentTarget(client, profile, target) : undefined;
  // Environment resolution already enforces the repositoryFree binding for an empty list.
  if (repository === null && env?.repos.length !== 0) {
    throw new PolicyError("A repository is required unless checking a repository-free environment.");
  }
  if (repository !== null && env && !env.repos.some(repo => repoKey(repo.url) === repository)) {
    throw new PolicyError("The requested repository is not attached to the environment.");
  }
  const scopes: Scope[] = check.includeInherited ? ["environment", "personal", "team"] : [scope];
  const scans: Scan[] = [];
  let remaining = MAX_SECRET_PAGES;
  for (const source of scopes) {
    if (!remaining || (currentRequestScope()?.remainingMs() ?? Infinity) < MIN_PAGE_BUDGET_MS) {
      scans.push({ scope: source, items: [], incomplete: remaining ? "time_budget" : "page_cap" });
      continue;
    }
    try {
      const result = await readSecretInventory(client, {
        scope: source, ...(source === "environment" && env ? { environmentPublicId: env.id } : {}),
      }, { maxPages: remaining, fits: bytesFit(4_000_000) });
      remaining -= result.pages;
      scans.push({ scope: source, items: result.items,
        ...(result.complete && !result.resumed ? {} : { incomplete: result.stoppedBecause ?? "partial" }) });
    } catch (error) {
      // Preserve the requested scope's error handling and all authentication or service failures.
      const inheritedDenial = source !== scope && error instanceof CursorApiError &&
        (error.status === 403 || error.status === 404);
      if (!inheritedDenial && !(error instanceof SecretInventoryTooLargeError)) throw error;
      scans.push({ scope: source, items: [], incomplete: error instanceof CursorApiError ? "unavailable" : "size_budget" });
      // A failed call may already have fetched pages. Don't spend that budget again.
      for (const skipped of scopes.slice(scans.length)) scans.push({ scope: skipped, items: [], incomplete: "not_checked" });
      break;
    }
  }
  return {
    repository, ...(env ? { environmentPublicId: env.id } : {}),
    scopes: scans.map(({ items: _, ...summary }) => summary),
    complete: scans.every(s => !s.incomplete),
    items: [...new Set(check.requiredNames)].map(name => assess(name, repository, scans)),
  };
}
