/** Human-facing setup commands. Never invoked by an MCP tool. */
import { currentRequestScope, requestScope, withWaitScope, independently } from "./request-context.js";
import { createWaitScope, within } from "./wait.js";
import { readFile, mkdir, writeFile, access, lstat, rename, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { dirname } from "node:path";
import { CursorClient } from "./client.js";
import { AgentScope } from "./agent-scope.js";
import { registerTools } from "./server.js";
import { activeProfile, isToolAllowed, loadPolicy, type Policy, normalizeLegacyPolicy, policyPath, readApiKey, PolicySchema, ProfileSelectionError } from "./config.js";
import { CursorApiError } from "./errors.js";
import { canonicalRepo, environmentBindingProblems } from "./policy.js";
import { MeSchema, RepositoriesSchema } from "./schemas.js";

export const HELP = `Usage: cursor-mcp [--version | --help | setup [--repo OWNER/REPO | --account] [--terminal] [--cleanup-profile] [--environment NAME] [--model ID --fast false|true] [--preview | --yes] [--policy PATH] | doctor [--policy PATH] [--offline]]
No arguments starts the stdio MCP server.
Choose --repo for one repository or --account for account-wide management.
Add --terminal to enable shell access and file transfer. No model is pinned by default.
--cleanup-profile creates or replaces a separate "cleanup" profile and turns on deleteEnabled.
This profile can permanently delete agents across the account, even with --repo.
Used alone on an existing policy, the flag leaves the default profile unchanged.
CURSOR_MCP_PROFILE=NAME starts a server process under another profile. Use cleanup only from a private helper process, never as a model-facing client entry.
Existing policies require --yes; use --preview to review changes first.
Model selections require CURSOR_API_KEY and catalog verification. Setup does not store the key.
doctor --offline checks configuration, not live access or client connections.`;

export interface SetupOptions {
  terminal?: boolean;
  account?: boolean;
  cleanupProfile?: boolean;
  environment?: string;
  model?: string;
  fast?: string;
  preview?: boolean;
  yes?: boolean;
}
const terminalTools = ["status", "wake", "execute", "read", "cancel", "reset", "session_list", "session_create", "session_input", "session_resize", "session_read", "session_attach", "session_close"].map(n => `cursor_${["status", "wake"].includes(n) ? "vm" : "terminal"}_${n}`);
const fileTools = ["cursor_vm_get_file", "cursor_vm_put_file"];
const deletionTools = ["cursor_delete_agent", "cursor_delete_environment"];
export const CLEANUP_TOOLS = ["cursor_list_agents", "cursor_get_agent", "cursor_list_artifacts", "cursor_plan_agent_cleanup", "cursor_start_bulk_job", "cursor_get_bulk_job", "cursor_cancel_bulk_job", "cursor_delete_agent"];
const setupCatalog = z.object({ items: z.array(z.object({
  id: z.string(), parameters: z.array(z.object({ id: z.string(), values: z.array(z.object({ value: z.string() })) })).optional(),
})) });

/** A refusal whose message names only profiles and tools, so the CLI may print it. */
class SetupRefusal extends Error {}

/** Shared VM and deletion settings must not activate dormant tools in another profile. */
async function profileGains(previous: Policy, proposed: Policy, skip: readonly string[]): Promise<string[]> {
  const client = new CursorClient({ apiKey: "setup-offline", fetchImpl: async () => { throw new Error("Offline registration must not use HTTP"); } });
  const registered = async (policy: Policy, profileName: string) => {
    const probe = new McpServer({ name: "cursor-mcp-setup", version: "offline" });
    try {
      return registerTools(probe, client, { ...policy, defaultProfile: profileName }, new AgentScope(client, policy.profiles[profileName]), "setup-offline");
    } finally { await probe.close(); }
  };
  const gains: string[] = [];
  for (const profileName of Object.keys(previous.profiles)) {
    if (skip.includes(profileName)) continue;
    const before = await registered(previous, profileName);
    // Shared VM setup also makes ordinary read:* tools available. Only count
    // previously declared grants that work without the read-only wildcard.
    const gained = (await registered(proposed, profileName)).filter(n =>
      !before.includes(n) && isToolAllowed(previous.profiles[profileName], n, false));
    // Upload roots can come from the launcher, so setup cannot infer them from the policy file.
    if (before.includes("cursor_vm_put_file") && !previous.deleteEnabled && proposed.deleteEnabled &&
        proposed.profiles[profileName]?.allowFileOverwrite === undefined) {
      gained.push("cursor_vm_put_file overwrite");
    }
    if (gained.length > 0) gains.push(`profile "${profileName}" would gain ${gained.join(", ")}`);
  }
  return gains;
}

async function setupIo<T>(start: () => Promise<T>): Promise<T> { return within(currentRequestScope()!, start); }
async function setupOperation<T>(operation: () => Promise<T>): Promise<T> {
  const scope = requestScope(30_000);
  try { return await withWaitScope(scope, () => within(scope, operation)); }
  finally { scope.dispose(); }
}
export function setup(repo: string | undefined, path: string, options: SetupOptions = {}, env: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = globalThis.fetch): Promise<string> {
  return setupOperation(() => setupWithin(repo, path, options, env, fetchImpl));
}
export function doctor(path: string, offline: boolean, env: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = globalThis.fetch): Promise<Diagnostic[]> {
  return setupOperation(() => doctorWithin(path, offline, env, fetchImpl));
}

async function setupWithin(repo: string | undefined, path: string, options: SetupOptions = {},
  env: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = globalThis.fetch): Promise<string> {
  if (repo && options.account) throw new Error("Choose repository scope or account scope, not both.");
  const target = repo ? canonicalRepo(repo) : undefined;
  let original: string | undefined;
  try {
    const info = await setupIo(() => lstat(path));
    if (!info.isFile()) throw Object.assign(new Error("Policy must be a regular file; symlinks are not edited."), { code: "EEXIST" });
    original = await setupIo(() => readFile(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (original !== undefined && !options.yes && !options.preview) {
    throw Object.assign(new Error("Existing policy requires --preview or --yes."), { code: "EEXIST" });
  }
  // Keep the raw JSON: schema parsing injects defaults and removes legacy keys. A 0.20 policy is
  // translated to the current shape here, so the rewrite below writes the vm form.
  const raw = normalizeLegacyPolicy(JSON.parse(original ?? await setupIo(() => readFile(new URL("../policy.quickstart.json", import.meta.url), "utf8")))) as any;
  const parsed = PolicySchema.parse(raw);
  const name = raw.defaultProfile;
  if (!name || !activeProfile(parsed)) throw new Error("A valid default profile is required.");
  if (options.cleanupProfile && name === "cleanup") throw new Error("The default profile is named cleanup; deletion tools must not be in the default profile.");
  const profile = raw.profiles[name];
  // --cleanup-profile alone edits only the cleanup profile, so it needs no migration choice.
  const cleanupOnly = options.cleanupProfile && original !== undefined && !target && !options.account && !options.terminal
    && options.environment === undefined && options.model === undefined && options.fast === undefined;
  if (!target && !options.account && !cleanupOnly) {
    throw new SetupRefusal("Choose --repo OWNER/REPO or --account. Add --terminal for shell and file access.");
  }
  if (original !== undefined && target && ((profile.repos ?? []).length !== 1 || profile.repos[0] === "*" || canonicalRepo(profile.repos[0]).key !== target.key)) {
    throw new Error("Existing repository scope differs; edit the scope separately before setup.");
  }
  if (options.account) {
    profile.repos = ["*"];
    profile.environmentAccess = "account";
    delete profile.allowNoRepository;
    delete profile.autoCreatePR;
    profile.tools = [...new Set([...profile.tools, "cursor_list_environments"])];
    for (const binding of profile.environments ?? []) {
      if (typeof binding !== "string") delete binding.repos;
    }
  }
  else if (original === undefined && target) profile.repos = [target.url];
  const quickstart = JSON.parse(await setupIo(() => readFile(new URL("../policy.quickstart.json", import.meta.url), "utf8")));
  const management: string[] = quickstart.profiles[quickstart.defaultProfile].tools;
  if (!cleanupOnly) profile.tools = [...new Set([...profile.tools, ...management])];
  if (options.environment !== undefined) {
    const environment = options.environment.trim();
    if (!environment) throw new Error("Environment name must not be empty.");
    profile.environments ??= [];
    if (!profile.environments.some((e: string | { name: string }) => (typeof e === "string" ? e : e.name).trim() === environment)) profile.environments.push(environment);
  }
  if (options.terminal) {
    if (profile.allowShell === false) throw new SetupRefusal("The selected profile explicitly denies shell execution. Review allowShell before enabling the terminal.");
    if (Object.values(parsed.profiles).some(p => p.tools.includes("*"))) throw new Error("Replace wildcard tool grants in every profile before enabling terminal execution.");
    if (deletionTools.some(n => profile.tools.includes(n))) throw new Error("Remove deletion tools from the default profile before enabling terminal execution.");
    if (raw.vm && raw.vm.targets !== "profile") throw new Error("Existing pinned VM configuration conflicts; edit it separately.");
    raw.vm = { ...raw.vm, targets: "profile", maxTargets: raw.vm?.maxTargets ?? 16 };
    raw.vm.files = { ...raw.vm.files, enabled: true };
    raw.terminal = { ...raw.terminal, executeEnabled: true };
    profile.allowShell = true;
    const existingOverwrite = parsed.deleteEnabled && parsed.terminal?.executeEnabled &&
      parsed.vm?.files.enabled && profile.tools.includes("cursor_vm_put_file");
    if (!existingOverwrite) profile.allowFileOverwrite ??= false;
    profile.tools = [...new Set([...profile.tools, ...terminalTools, ...fileTools])];
  }
  if (options.fast !== undefined && (!options.model || !["false", "true"].includes(options.fast))) throw new Error("--fast requires --model and false or true.");
  if (options.model) {
    const client = new CursorClient({ apiKey: readApiKey(env), fetchImpl, totalTimeoutMs: 10_000, timeoutMs: 10_000 });
    const catalog = await setupIo(() => client.get("/v1/models", setupCatalog));
    const entry = catalog.items.find(m => m.id === options.model);
    if (!entry || (options.fast !== undefined && !entry.parameters?.some(p => p.id === "fast" && p.values.some(v => v.value === options.fast)))) {
      throw new Error("Requested model or parameters are unavailable.");
    }
    profile.model = { id: entry.id, ...(options.fast !== undefined ? { params: [{ id: "fast", value: options.fast }] } : {}) };
  }
  if (options.cleanupProfile) {
    raw.profiles.cleanup = { repos: ["*"], environmentAccess: "account", allowNoRepository: true, tools: [...CLEANUP_TOOLS] };
    raw.deleteEnabled = true;
  }
  const validated = PolicySchema.parse(raw);
  if (Object.values(validated.profiles).some(p => environmentBindingProblems(p).length > 0)) throw new Error("Existing environment bindings conflict; edit them separately.");
  if (original !== undefined && (options.terminal || options.cleanupProfile)) {
    const skip = [...(options.terminal ? [name] : []), ...(options.cleanupProfile ? ["cleanup"] : [])];
    const gains = await profileGains(parsed, validated, skip);
    if (gains.length > 0) {
      const advice = !parsed.deleteEnabled && validated.deleteEnabled
        ? "Set deleteEnabled deliberately after reviewing those profiles, or remove those tools from them, then retry."
        : "Review those profiles before enabling shared VM settings.";
      throw new SetupRefusal(`This setup affects other profiles: ${gains.join("; ")}. ${advice}`);
    }
  }
  const cleanup = options.cleanupProfile ? { cleanupProfile: raw.profiles.cleanup, deleteEnabled: raw.deleteEnabled } : {};
  const changes = JSON.stringify(cleanupOnly ? cleanup : { ...cleanup, repos: profile.repos, environments: profile.environments, environmentAccess: profile.environmentAccess, allowNoRepository: profile.allowNoRepository ?? "launch permission", autoCreatePR: profile.autoCreatePR ?? "per call", tools: profile.tools, model: profile.model, allowShell: profile.allowShell, allowFileOverwrite: profile.allowFileOverwrite, vm: raw.vm, terminal: raw.terminal, deleteEnabled: validated.deleteEnabled }, null, 2);
  const cleanupNote = options.cleanupProfile ? "\nThe cleanup profile can permanently delete agents across the account, even with --repo. Use CURSOR_MCP_PROFILE=cleanup only in a private helper process that shows the preview and requires human confirmation. Do not register it with a model-facing MCP client. No other profile gains a tool from deleteEnabled." : "";
  // Cleanup-only setup does not touch the default profile, so the default-profile advisory does not apply.
  const advisory = (!cleanupOnly && Object.entries(parsed.profiles).some(([n,p]) => n !== name && deletionTools.some(t => p.tools.includes(t)))
    ? "\nOther profiles contain explicit deletion grants; changing the default profile can activate them." : "") + cleanupNote;
  if (options.preview) return `Preview; nothing written:\n${changes}${advisory}\nUse the same options with --yes to apply.`;
  await setupIo(() => mkdir(dirname(path), { recursive: true }));
  const content = `${JSON.stringify(raw, null, 2)}\n`;
  if (original === undefined) await setupIo(() => writeFile(path, content, { flag: "wx", mode: 0o600 }));
  else {
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      await setupIo(() => writeFile(temporary, content, { flag: "wx", mode: 0o600 }));
      if (!(await setupIo(() => lstat(path))).isFile() || await setupIo(() => readFile(path, "utf8")) !== original) throw new Error("Policy changed during setup; retry after reviewing it.");
      await setupIo(() => rename(temporary, path));
    } finally {
      await independently(async () => {
        const cleanup = createWaitScope({ timeoutMs: 2_000 });
        try { await within(cleanup, () => unlink(temporary)); } catch { /* cleanup is best effort */ }
        finally { cleanup.dispose(); }
      });
    }
  }
  if (cleanupOnly) return `OK: cleanup profile configured. No MCP client restart is needed.${advisory}\nIf you chose a custom path, pass it as CURSOR_MCP_POLICY to the helper process.`;
  return `OK: policy configured. Run doctor and restart your MCP clients.${advisory}\nIf you chose a custom path, pass it as CURSOR_MCP_POLICY to the MCP server.`;
}

export interface Diagnostic { check: string; status: "ok" | "error" | "info"; message: string }

async function doctorWithin(
  path: string,
  offline: boolean,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<Diagnostic[]> {
  const rows: Diagnostic[] = [];
  const add = (check: string, status: Diagnostic["status"], message: string) => rows.push({ check, status, message });
  // The CLI is already running on Node. Source builds recommend Node 24; the
  // packaged runtime also supports the older versions in package.json.
  add("runtime", "ok", `Node ${process.versions.node}`);
  let policy;
  try {
    await setupIo(() => access(path));
    const loaded = await setupIo(() => loadPolicy(path, true, env));
    const profile = activeProfile(loaded);
    if (!profile || profile.tools.length === 0) throw new Error("no tools");
    const probe = new McpServer({ name: "cursor-mcp-doctor", version: "offline" });
    const localClient = new CursorClient({ apiKey: "doctor-offline", fetchImpl: async () => { throw new Error("Offline registration must not use HTTP"); } });
    try {
      if (registerTools(probe, localClient, loaded, new AgentScope(localClient, profile), "doctor-offline").length === 0) throw new Error("no effective tools");
    } finally { await probe.close(); }
    for (const repo of profile.repos) if (repo !== "*") canonicalRepo(repo);
    policy = loaded;
    const allowed = (n: string) => profile.tools.includes("*") || profile.tools.includes(n);
    add("environments", "info", profile.environmentAccess === "account" ? "Account-wide environment access; no per-name grants required." : profile.environments?.length
      ? "Environment grants configured; repository restrictions still apply."
      : "No environment grants. Agents reporting a named environment are refused; use setup --account --yes, or setup --repo OWNER/REPO --environment NAME --yes.");
    add("terminal", "info", !loaded.vm ? "Not configured. Preview setup --repo OWNER/REPO --terminal --preview or setup --account --terminal --preview."
      : !loaded.terminal?.executeEnabled || !(profile.allowShell ?? loaded.deleteEnabled) || !["cursor_terminal_execute", "cursor_terminal_session_create", "cursor_terminal_session_input"].every(allowed)
        ? "Configured with restricted execution permissions; live access not checked."
        : `Execution configured (${loaded.vm.targets} targets); live access not checked.`);
    add("cursor-cli", "info", loaded.cursorCli ? "Optional CLI configured; readiness not checked." : "Optional CLI not configured; not required for terminal access.");
    if (loaded.deleteEnabled && Object.values(loaded.profiles).some(p => p.tools.includes("*"))) {
      add("permissions", "info", "Warning: wildcard grants combined with deleteEnabled permit destructive tools. Use explicit tool lists.");
    }
    add("policy", "ok", "Active profile loaded. Permissions still apply to each tool call.");
    if (env.CURSOR_MCP_PROFILE) add("profile", "info", `Profile "${loaded.defaultProfile}" is selected by CURSOR_MCP_PROFILE in this process; client environments may differ.`);
    add("launch", "info", profile.tools.includes("*") || profile.tools.includes("cursor_create_agent")
      ? "Agent launches are enabled by the tool list; repository and environment restrictions still apply."
      : "Agent launches are disabled. Enable them deliberately if needed.");
  } catch (error) {
    // Do not reflect schema errors or file contents to a terminal. A refused profile
    // selection is the exception: it lists only the operator's own profile names.
    if (error instanceof ProfileSelectionError) add("policy", "error", error.message);
    else add("policy", "error", "Policy is missing, unreadable, invalid, or permits no tools. Check JSON, the active profile, and repository entries (GitHub OWNER/REPO or URL). Run setup to configure a new policy; use --preview before editing an existing one.");
  }
  let apiKey = "";
  try {
    apiKey = readApiKey(env);
    add("credential", "ok", "CURSOR_API_KEY is present in this process with valid header syntax; client environments may differ.");
  } catch {
    add("credential", offline ? "info" : "error", "CURSOR_API_KEY is missing or invalid in this process. Set it in the environment that launches your client.");
    if (!offline) return rows;
  }
  if (offline) {
    add("account", "info", "Offline: account and repository access were not checked.");
    return rows;
  }
  if (!policy) return rows;
  const client = new CursorClient({ apiKey, fetchImpl, totalTimeoutMs: 10_000, timeoutMs: 10_000 });
  try {
    await setupIo(() => client.get("/v1/me", MeSchema));
    add("account", "ok", "Cursor accepted the key. Identity details are not displayed.");
  } catch (error) {
    add("account", "error", diagnosticError(error));
    return rows;
  }
  const repos = activeProfile(policy)?.repos ?? [];
  if (repos.length === 0 || repos.includes("*")) {
    add("repositories", "info", "Account-wide or no explicit repository scope; individual repository visibility was not checked.");
    return rows;
  }
  try {
    const available = await setupIo(() => client.get("/v1/repositories", RepositoriesSchema));
    let keys: Set<string>;
    try { keys = new Set(available.items.map((r) => canonicalRepo(r.url).key)); }
    catch {
      add("repositories", "error", "Cursor returned an unrecognized repository URL; repository access could not be verified.");
      return rows;
    }
    const missing = repos.filter((r) => !keys.has(canonicalRepo(r).key)).length;
    add("repositories", missing === 0 ? "ok" : "error", missing === 0
      ? "All explicitly configured repositories are listed by Cursor. This does not guarantee a launch will succeed."
      : "Some configured repositories are not listed. Check Cursor's GitHub installation and the policy repository names.");
  } catch (error) {
    add("repositories", "error", diagnosticError(error));
  }
  return rows;
}

function diagnosticError(error: unknown): string {
  if (error instanceof CursorApiError) {
    if (error.status === 401 || error.status === 403) return "Cursor refused access. Check the key and account permissions.";
    if (error.status === 429) return "Cursor rate limited the check. Wait before running doctor again.";
  }
  return "Cursor access could not be verified. Check connectivity and account access, then retry. No upstream body is displayed.";
}

export async function runSetupCommand(args: string[], write: (line: string) => void, writeError: (line: string) => void): Promise<number> {
  if (args.length === 1 && args[0] === "--help") { write(HELP); return 0; }
  const command = args[0];
  if (command !== "setup" && command !== "doctor") { writeError(HELP); return 1; }
  let repo: string | undefined;
  let path = policyPath();
  let offline = false;
  const options: SetupOptions = {};
  const seen = new Set<string>();
  for (let i = 1; i < args.length; i++) {
    const flag = args[i]!;
    if (seen.has(flag)) { writeError(HELP); return 1; }
    seen.add(flag);
    if (flag === "--offline" && command === "doctor") { offline = true; continue; }
    if (command === "setup" && ["--terminal", "--preview", "--yes", "--account", "--cleanup-profile"].includes(flag)) {
      if (flag === "--account") options.account = true;
      if (flag === "--terminal") options.terminal = true;
      if (flag === "--cleanup-profile") options.cleanupProfile = true;
      if (flag === "--preview") options.preview = true;
      if (flag === "--yes") options.yes = true;
      continue;
    }
    if (command === "setup" && ["--model", "--fast", "--environment"].includes(flag)) {
      const value = args[++i];
      if (!value || value.startsWith("--")) { writeError(HELP); return 1; }
      if (flag === "--model") options.model = value; else if (flag === "--environment") options.environment = value; else options.fast = value;
      continue;
    }
    if (flag !== "--policy" && !(flag === "--repo" && command === "setup")) { writeError(HELP); return 1; }
    const value = args[++i];
    if (!value || value.startsWith("--")) { writeError(HELP); return 1; }
    if (flag === "--policy") path = value;
    else repo = value;
  }
  if (command === "setup") {
    if ((repo && options.account) || (options.preview && options.yes)) { writeError(HELP); return 1; }
    try { write(await setup(repo, path, options)); return 0; }
    catch (error) {
      if (error instanceof SetupRefusal) { writeError(`Error: ${error.message}`); return 1; }
      writeError((error as NodeJS.ErrnoException).code === "EEXIST"
        ? "Error: policy already exists; nothing changed. Review with --preview, then apply with --yes."
        : "Error: setup did not complete. Check repository scope, policy conflicts or wildcard/deletion grants, model credentials and parameters, and file permissions. Existing policy was not replaced.");
      return 1;
    }
  }
  const rows = await doctor(path, offline);
  for (const row of rows) (row.status === "error" ? writeError : write)(`${row.status.toUpperCase()}: ${row.check}: ${row.message}`);
  return rows.some((row) => row.status === "error") ? 1 : 0;
}
