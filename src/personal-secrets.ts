import { setTimeout as wait } from "node:timers/promises";
import { z } from "zod";
import type { Profile } from "./config.js";
import { assertRepoAllowed, repoKey } from "./policy.js";
import { MeSchema } from "./schemas.js";

const id = z.string().regex(/^secv_[A-Za-z0-9_-]{22}$/);
// Keep other hosts distinct. Normalize GitHub aliases on both sides of comparisons.
const storedRepo = z.string().transform(repo => {
  if (/^(?:https:\/\/|ssh:\/\/git@|git@)?github\.com[/:]/i.test(repo) || /^[^/]+\/[^/]+$/.test(repo)) {
    return "github.com/" + repoKey(repo);
  }
  return repo;
});
const version = z.object({
  id, name: z.string(), type: z.string(), repos: z.array(storedRepo),
});
const page = z.object({
  items: z.array(version.extend({ owner: z.object({
    type: z.string(), environmentId: z.string().uuid().optional(),
    user: z.object({ email: z.string().nullable() }).optional(),
  }) })),
  nextCursor: z.string().min(1).nullable(),
});
const codes = new Set([
  "validation_error", "secret_name_conflict", "secret_scope_conflict", "secret_name_ambiguous",
  "secret_limit_reached", "secret_changed", "secret_exists", "personal_secrets_disabled",
  "team_admin_required", "team_membership_required", "repository_access", "user_required",
  "key_not_supported", "environment_not_found", "secret_not_found", "feature_unavailable",
]);

// Only fixed local messages and known API codes may reach the operator.
export class OperatorError extends Error {}
class TeamMembershipRequired extends OperatorError {}
function stop(reason: string): never { throw new OperatorError(reason); }

export function parseTarget(args: string[], profile: Profile | undefined) {
  const [action, ...options] = args;
  if (action !== "create" && action !== "rotate" && action !== "delete") stop("Expected create, rotate or delete.");
  let name: string | undefined;
  const repos: string[] = [];
  for (let i = 0; i < options.length; i += 2) {
    const arg = options[i + 1];
    if (!arg) stop("Missing option argument.");
    if (options[i] === "--name" && name === undefined) name = arg;
    else if (options[i] === "--repo") {
      if (!/^[a-z0-9-]+\/[a-z0-9_.-]+$/i.test(arg) || /\/(?:\.{1,2})$/i.test(arg)) stop("Expected GitHub owner/name.");
      try { repos.push("github.com/" + repoKey(assertRepoAllowed(profile, arg))); }
      catch { stop("Repository invalid or outside the active profile."); }
    } else stop("Only --name and repeated --repo are accepted.");
  }
  if (!name || !/^[a-z_][a-z0-9_]{0,254}$/i.test(name) ||
      /CURSOR_SANDBOX|^(?:HTTPS?|ALL)_PROXY$/i.test(name)) stop("Invalid or reserved name.");
  if (!repos.length || repos.length > 100 || new Set(repos).size !== repos.length) {
    stop("Specify 1 to 100 distinct repositories.");
  }
  return { action, name, repos: repos.sort() } as const;
}

type Target = ReturnType<typeof parseTarget>;
type Entry = z.infer<typeof page>["items"][number];
type Prompt = (label: string) => Promise<string>;

function sameScope(entry: Pick<z.infer<typeof version>, "name" | "type" | "repos">, target: Target) {
  return entry.name === target.name && entry.type === "runtime_secret" &&
    JSON.stringify([...entry.repos].sort()) === JSON.stringify(target.repos);
}

// Unlike the general client, never include upstream text, redirect, or retry a mutation.
export async function execute(target: Target, key: string, ask: Prompt, signal: AbortSignal) {
  if (!/^[!-~]+$/.test(key)) stop("Invalid operator key.");
  const { action, name, repos } = target;
  let dispatched = false;
  async function request(path: string, init: RequestInit = {}) {
    signal.throwIfAborted();
    const write = init.method !== undefined;
    if (write) dispatched = true;
    const response = await fetch("https://api.cursor.com/v1/" + path, {
      ...init, redirect: "error", credentials: "omit",
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      headers: { Authorization: "Bearer " + key, ...init.headers },
    });
    if (response.status >= 400 && response.status < 500 && response.status !== 408) {
      const body = await response.json().catch(() => null);
      const fields = z.object({ code: z.string().optional(), error: z.object({ code: z.string() }).optional() }).safeParse(body);
      const code = fields.data?.error?.code ?? fields.data?.code ?? "";
      if (write) dispatched = false;
      const detail = codes.has(code) ? " " + code : "";
      const message = "Request refused (HTTP " + response.status + detail + "). Review current state before proceeding.";
      if (response.status === 403 && code === "team_membership_required") throw new TeamMembershipRequired(message);
      stop(message);
    }
    if (response.status !== (write && action === "create" ? 201 : 200)) stop("Unexpected API response.");
    return response.json() as Promise<unknown>;
  }

  async function list(scope: "user" | "team" | "environment") {
    const items: Entry[] = [];
    const query = new URLSearchParams({ scope, name, limit: "100" });
    const seen = new Set<string>();
    for (let i = 0; i < 20; i++) {
      const data = await request("secrets?" + query).catch(error => {
        if (i > 0 && error instanceof TeamMembershipRequired) stop("Incomplete inventory.");
        throw error;
      });
      const parsed = page.safeParse(data);
      if (!parsed.success) stop("Unrecognized inventory format. No write sent.");
      const result = parsed.data;
      for (const item of result.items) {
        if (item.owner.type !== scope || item.name.toLowerCase() !== name.toLowerCase() ||
            items.some(other => other.id === item.id)) stop("Inconsistent inventory.");
        items.push(item);
      }
      if (result.nextCursor === null) return items;
      if (seen.has(result.nextCursor)) break;
      seen.add(result.nextCursor);
      query.set("cursor", result.nextCursor);
    }
    return stop("Incomplete inventory.");
  }

  async function preview() {
    const me = MeSchema.parse(await request("me"));
    if (me.userId === undefined || !Number.isSafeInteger(me.userId)) stop("A personal user key is required.");
    const own = await list("user");
    const overlaps = (entry: Entry) => !entry.repos.length || entry.repos.some(repo => repos.includes(repo));
    if (own.some(item => item.owner.user?.email && item.owner.user.email !== me.userEmail)) {
      stop("Inconsistent personal owner.");
    }
    const selected = own.filter(overlaps);
    if (action === "create") {
      if (own.length) stop("Name already exists. Creation cannot replace an existing version.");
    } else if (selected.length !== 1 || !sameScope(selected[0]!, target)) {
      stop("Expected one exact personal runtime version. Supply its complete repository set and exact name.");
    }
    // Build-only and unknown types give no evidence of a runtime fallback.
    const runtimeMatch = (entry: Entry) => overlaps(entry) &&
      ["runtime_secret", "environment_variable", "http_secret"].includes(entry.type);
    const team = await list("team").catch(error => {
      if (error instanceof TeamMembershipRequired) return undefined;
      throw error;
    });
    const environments = (await list("environment")).filter(runtimeMatch);
    return {
      user: me.userId, action, name, repos, version: selected[0]?.id,
      team: team?.filter(runtimeMatch).map(entry => ({ id: entry.id, type: entry.type, repos: repos.filter(r => !entry.repos.length || entry.repos.includes(r)) })),
      environments: environments.map(entry => ({ id: entry.id, type: entry.type, environment: entry.owner.environmentId })),
    };
  }

  try {
    const before = await preview();
    const confirmation = await ask([
      "Personal runtime secret for Cursor user " + before.user,
      action + " " + name + " " + (before.version ?? "(new)"),
      "Repositories: " + repos.join(", "),
      before.team === undefined ? "Team fallbacks: unverified (team membership required)" :
        "Team fallbacks: " + (before.team.map(t => t.id + " (" + t.type + ") for " + t.repos.join(", ")).join("; ") || "none visible"),
      "Visible environment overrides: " + (before.environments.map(e => (e.environment ?? "unknown") + " (" + e.type + ")").join(", ") || "none"),
      "Other environments may be invisible. Launch variables take precedence. Running agents keep old values.",
      "Type " + name + " to confirm (hidden): ",
    ].join("\n"));
    if (confirmation !== name) stop("Cancelled before dispatch.");
    const value = action === "delete" ? undefined : await ask("New single-line value (hidden): ");
    if (value !== undefined && (!value || Buffer.byteLength(value) > 4096)) stop("Expected 1 to 4096 UTF-8 bytes.");
    if (JSON.stringify(await preview()) !== JSON.stringify(before)) stop("Preview changed. Start again.");
    const path = "me/secrets/" + name + (before.version ? "?id=" + before.version : "");
    let expected = before.version;
    if (action === "delete") {
      const reply = await request(path, { method: "DELETE" });
      z.object({ name: z.literal(name) }).parse(reply);
    } else {
      const create = action === "create";
      const reply = await request(path, {
        method: "PUT",
        headers: { "Content-Type": "application/json", ...(create ? { "If-None-Match": "*" } : {}) },
        body: JSON.stringify(create ? { type: "runtime_secret", repos, value } : { value }),
      });
      const result = version.extend({ id: id.optional() }).parse(reply);
      if (!sameScope(result, target) || (!create && result.id !== expected)) {
        stop("Unexpected acknowledgement.");
      }
      expected = result.id;
    }
    for (const delay of [0, 500, 1500, 3000]) {
      if (delay) await wait(delay, undefined, { signal });
      const rows = await list("user");
      if (action === "delete") {
        if (!rows.some(row => row.id === expected)) return "Deleted. Revoke at the issuer separately.";
      } else {
        const matching = rows.filter(row => sameScope(row, target));
        if (matching.length === 1 && (!expected || matching[0]!.id === expected)) {
          return "Write acknowledged. Metadata verified for " + matching[0]!.id + ". Test the value with a fresh consumer.";
        }
      }
    }
    stop("Readback pending.");
  } catch (error) {
    if (dispatched) stop("Outcome uncertain. Reconcile in Cursor before another write. No automatic retry.");
    if (error instanceof OperatorError) throw error;
    stop("Cancelled or unable to verify metadata. No write sent.");
  }
}
