/**
 * Operator-owned configuration.
 *
 * The policy file is the enforcement layer that holds for every client — Claude
 * Code, Codex, Grok, and Cursor alike. Client-side hooks are an extra interactive
 * layer, not a substitute: three of those four clients will never run them.
 *
 * No tool writes this file. It is read once at startup.
 *
 * Fail-closed rules:
 *   - file absent  -> read-only mode, no mutations, no delete
 *   - file invalid -> refuse to start
 */

import { requestScope } from "./request-context.js";
import { within } from "./wait.js";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { ModelInputSchema } from "./model-selection.js";
import { CursorCliSchema } from "./cursor-cli.js";
import { ConfigError } from "./errors.js";
import { log } from "./log.js";
import { environmentBindingProblems } from "./policy.js";

/** Bytes of Cursor-originated text any single tool result may carry. */
export const DEFAULT_MAX_RESPONSE_BYTES = 32_768;

/**
 * Bulk job pacing. Defaults sit about 20% under the per-endpoint limits measured
 * on 2026-09-25 (get_agent_status 300/min, archive_agent 100/min), which Cursor
 * does not publish and may change -- hence configurable.
 */
export const BulkSchema = z.strictObject({
  /** Archive/unarchive POST and delete DELETE attempts in any 60-second window. */
  writesPerMinute: z.number().int().min(1).max(1_000).default(80),
  /**
   * Delete DELETE attempts in any 60-minute window, on top of `writesPerMinute`.
   * Cursor refused deletes past 1,000 in an hour on 2026-12-05 (HTTP 429), so the
   * default sits 10% under it.
   */
  deletesPerHour: z.number().int().min(1).max(1_000).default(900),
  /** Scope-check GET attempts in any 60-second window. */
  readsPerMinute: z.number().int().min(1).max(1_000).default(240),
  /** Agents in progress at once. */
  maxInFlight: z.number().int().min(1).max(16).default(4),
  /** Rate-limited attempts per agent before it is marked failed. */
  maxRateLimitRetries: z.number().int().min(0).max(20).default(5),
  /** Transient (5xx/transport) scope-read retries per agent. */
  maxTransientRetries: z.number().int().min(0).max(10).default(3),
  /** First backoff when Cursor sends no Retry-After; doubles per attempt. */
  backoffBaseMs: z.number().int().min(100).max(60_000).default(2_000),
  /** Ceiling on a computed backoff. A Retry-After is honoured in full. */
  backoffMaxMs: z.number().int().min(1_000).max(600_000).default(60_000),
  /** Wall-clock limit on one job; unfinished agents are then reported not submitted. */
  jobTimeoutMinutes: z.number().int().min(1).max(240).default(60),
  /** Agent ids one job accepts. */
  maxAgents: z.number().int().min(1).max(5_000).default(1_000),
});

/**
 * Where a named environment lives.
 *
 * Cursor offers a personal environment and a team one, and they are not the same
 * grant: a team environment's secrets belong to the team. The scope is stated by
 * the operator rather than inferred, because a delegated run cannot answer it
 * about itself.
 */
export const ENVIRONMENT_SCOPES = ["personal", "team"] as const;

export type EnvironmentScope = (typeof ENVIRONMENT_SCOPES)[number];

/**
 * A structured environment binding.
 *
 * `publicId` is the authoritative `environmentPublicId` for this name, declared
 * out of band. Pinning it is what lets a later operation refuse an id a run
 * reported about itself.
 *
 * `repos` *narrows* the profile's repository allowlist for this environment and
 * can never widen it. The profile-level `"*"` is not accepted here; a binding
 * inherits it by omitting `repos`.
 */
export const EnvironmentBindingSchema = z.strictObject({
  name: z.string().trim().min(1),
  publicId: z
    .string()
    .trim()
    .min(1)
    .regex(
      /^[A-Za-z0-9_.:-]+$/,
      "publicId must be one opaque identifier token with no whitespace",
    ),
  scope: z.enum(ENVIRONMENT_SCOPES),
  /** Independent of CLI grants. Only personal bindings can use this. */
  restSaveEnabled: z.boolean().optional(),
  restDeleteEnabled: z.boolean().optional(),
  restBuildSettingsEnabled: z.boolean().optional(),
  draftRefsEnabled: z.boolean().optional(),
  repos: z.array(z.string().min(1)).min(1).optional(),
  repositoryFree: z.boolean().optional(),
}).refine(entry => !entry.repositoryFree || entry.repos === undefined,
  "A repository-free binding cannot also grant repositories.");

export type EnvironmentBinding = z.infer<typeof EnvironmentBindingSchema>;

/**
 * One entry of `profiles.*.environments`.
 *
 * A bare string is the legacy form and stays valid: it names the environment and
 * pins nothing else, so it inherits the profile's repositories and carries no
 * authoritative identity. A structured binding is the richer form.
 */
export const EnvironmentEntrySchema = z.union([
  z.string().trim().min(1),
  EnvironmentBindingSchema,
]);

export type EnvironmentEntry = z.infer<typeof EnvironmentEntrySchema>;

/**
 * A named set of approved operations. Every call runs under one; there is no
 * ambient authority once a policy file exists.
 *
 * One rule governs the lists below, without exception: **an empty list
 * permits nothing.** Widening is always explicit; `environmentAccess: "account"`
 * is how a profile permits environments it does not list.
 */
export const ProfileSchema = z
  .strictObject({
    /**
     * Repositories this profile may target, as `owner/name` or a full URL. Empty
     * means no repository targets; no-repository VMs are independent. The single entry `"*"` means any
     * repository Cursor lets this API key use -- Cursor's own installation
     * boundary, rather than a hand-maintained subset of it. See `REPO_WILDCARD`
     * in `policy.ts`.
     */
    repos: z.array(z.string().min(1)).default([]),
    /**
     * Named environments this profile may target, as the `env.name` passed at
     * launch. In named mode, omitted or empty means none. Account mode
     * permits account environments while retaining declared identity pins.
     *
     * Each entry is either the legacy bare name or a structured binding. Both
     * forms may appear in one list; `policy.ts` resolves them to one shape.
     */
    environments: z.array(EnvironmentEntrySchema).optional(),
    /** Account access waives environment-name membership, not operation permissions. */
    environmentAccess: z.enum(["named", "account"]).optional(),
    restCreateEnabled: z.boolean().optional(),
    repositoryFreeCreateNames: z.array(z.string().trim().min(1)).optional(),
    /** Override no-repository launch/lifecycle access; defaults to create-tool permission. */
    allowNoRepository: z.boolean().optional(),
    /**
     * Tool names this profile may invoke. Required -- the operator states intent
     * rather than inheriting a default. Two wildcards are accepted: `"*"` for
     * every tool, and `"read:*"` for every read-only tool.
     */
    tools: z.array(z.string().min(1)),
    /** Absent values inherit the historical deleteEnabled requirement independently. */
    allowShell: z.boolean().optional(),
    allowFileOverwrite: z.boolean().optional(),
    experimental: z.strictObject({
      vmResources: z.boolean().optional(),
      startup: z.boolean().optional(),
      changes: z.boolean().optional(),
      directDownloads: z.union([z.literal(false), z.strictObject({
        commit: z.string().regex(/^[a-f0-9]{40}$/),
      })]).optional(),
    }).optional(),
    /** Pin `autoCreatePR`; when set, a call may not override it. */
    autoCreatePR: z.boolean().optional(),
    /** Pin the supervisor model for ordinary/delegated launches and follow-up runs. */
    model: ModelInputSchema.optional(),
    /** Removed policy surfaces; empty legacy values are accepted then discarded. */
    allowedEnvVars: z.array(z.string()).max(0).optional(),
    allowedMcpServers: z.array(z.string()).max(0).optional(),
  })
  .transform(({ allowedEnvVars: _env, allowedMcpServers: _mcp, ...profile }) => profile);

export type Profile = z.infer<typeof ProfileSchema>;

export const TOOL_WILDCARD = "*";
export const READ_TOOL_WILDCARD = "read:*";

/**
 * May this profile invoke this tool?
 *
 * `undefined` is read-only mode: no policy file exists, so read-only tools are
 * available and nothing else is. Any other decision is the profile's to make.
 */
export function isToolAllowed(
  profile: Profile | undefined,
  tool: string,
  readOnly: boolean,
): boolean {
  if (profile === undefined) return readOnly;
  if (profile.tools.includes(TOOL_WILDCARD)) return true;
  if (readOnly && profile.tools.includes(READ_TOOL_WILDCARD)) return true;
  return profile.tools.includes(tool);
}

/**
 * The profile this process runs under.
 *
 * `undefined` means read-only mode: either no policy file exists, or one exists
 * that names no default profile. Selection is per process, never per call:
 * `loadPolicy` applies `CURSOR_MCP_PROFILE` to `defaultProfile` once at startup,
 * so every caller reads the same profile here.
 */
export function activeProfile(policy: Policy): Profile | undefined {
  if (policy.defaultProfile === undefined) return undefined;
  return policy.profiles[policy.defaultProfile];
}

/**
 * The authorized export storage root, or undefined when there is none.
 *
 * Undefined is a decision, not a fallback: without a root the export tool is not
 * registered at all. The environment form is validated here rather than in the
 * schema, because it does not pass through the policy file -- an unusable value
 * declines the grant and says so, instead of writing somewhere unintended.
 */
export function resolveExportRoot(
  policy: Policy,
  env = process.env,
): string | undefined {
  if (policy.exportRoot !== undefined) return policy.exportRoot;
  const configured = env.CURSOR_MCP_EXPORT_ROOT?.trim();
  if (configured === undefined || configured === "") return undefined;
  if (!isAbsolute(configured)) {
    log.warn(
      "CURSOR_MCP_EXPORT_ROOT is not an absolute path; run export stays unavailable",
    );
    return undefined;
  }
  return configured;
}

/**
 * One extra folder uploads may read from, granted by whoever launched the server
 * (`CURSOR_MCP_UPLOAD_ROOT`). It joins `vm.files.uploadRoots` rather than replacing
 * it, so a launcher can stage files in a private folder without changing the
 * server's working directory. Secret paths stay refused inside it.
 */
export function resolveUploadRoot(env = process.env, platform: NodeJS.Platform = process.platform): string | undefined {
  // Used exactly as given: trimming could name a different folder.
  const configured = env.CURSOR_MCP_UPLOAD_ROOT;
  if (configured === undefined || configured === "") return undefined;
  // On Windows a rooted path without a drive takes the drive of the working folder, so only a
  // drive path or a UNC path naming both server and share (either separator) is fully qualified.
  const qualified = platform === "win32"
    ? /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/.test(configured)
    : isAbsolute(configured);
  if (!qualified) {
    log.warn("CURSOR_MCP_UPLOAD_ROOT is not a fully qualified absolute path; it is ignored");
    return undefined;
  }
  return configured;
}

/** The operator named a profile the policy does not define. */
export class ProfileSelectionError extends ConfigError {}

/**
 * Apply `CURSOR_MCP_PROFILE` to a validated policy. Unset or empty keeps the
 * policy's own default; any other value is matched exactly, so a name the policy
 * lacks (a typo, stray whitespace) is refused rather than falling back to a
 * different set of permissions.
 */
function selectProfile(policy: Policy, env: NodeJS.ProcessEnv): Policy {
  const selected = env.CURSOR_MCP_PROFILE;
  if (selected === undefined || selected === "") return policy;
  if (!Object.hasOwn(policy.profiles, selected)) {
    throw new ProfileSelectionError(
      `CURSOR_MCP_PROFILE "${selected}" is not defined in the policy; ` +
        `available profiles: ${Object.keys(policy.profiles).join(", ") || "(none)"}`,
    );
  }
  return { ...policy, defaultProfile: selected };
}

/** Defaults for `vm.files`; the ceilings are hard limits no policy can raise. */
export const FILE_DEFAULTS = { maxFileBytes: 1024 * 1024, timeoutMinutes: 10, maxFolderFiles: 1000, maxFolderBytes: 64 * 1024 * 1024 } as const;
export const FILE_CEILINGS = { maxFileBytes: 64 * 1024 * 1024, timeoutMinutes: 60, maxFolderFiles: 10_000, maxFolderBytes: 1024 * 1024 * 1024 } as const;
const localFolder = (key: string) => z.string().trim().min(1).refine(isAbsolute, `${key} must hold absolute paths`);

export const PolicySchema = z.strictObject({
  /** Permanent deletion is off unless the operator turns it on. */
  deleteEnabled: z.boolean().default(false),
  /**
   * Gates the non-draft rebuild of `cursor_trigger_build` (`kind: "rebuild"`),
   * whose successful Build can become what new agents boot from. It does not
   * enable Build activation, deactivation or rollback.
   */
  activationEnabled: z.boolean().default(false),
  /** Profile used when a call does not name one. */
  defaultProfile: z.string().min(1).optional(),
  profiles: z.record(z.string().min(1), ProfileSchema).default({}),
  /**
   * An optional local Cursor CLI, used as a separate read authority for global
   * environment discovery and configuration reads.
   *
   * Absent is the normal state: the server starts and every existing tool works
   * without it. Present grants nothing on its own. Reads, publish, database
   * Save, delete, and team scope have independent gates inside the block, for
   * the same reason root deletion and activation are separate from `tools`.
   */
  cursorCli: CursorCliSchema.optional(),
  /** Direct terminal execution. Needs a `vm` block to name the target. */
  terminal: z.strictObject({
    executeEnabled: z.boolean().default(false),
  }).optional(),
  /** The VM the VM and terminal tools operate on; multiple targets require explicit profile opt-in. */
  vm: z.strictObject({
    agentId: z.string().max(128).regex(/^bc-[A-Za-z0-9-]+$/).optional(),
    targets: z.enum(['pinned', 'profile']).default('pinned'),
    maxTargets: z.number().int().min(1).max(128).default(16),
    /** File transfer needs `enabled` here and `terminal.executeEnabled`. */
    files: z.strictObject({
      enabled: z.boolean().default(false),
      /** An extra folder `cursor_vm_put_file` may read from; always joins the upload roots. */
      inputRoot: localFolder('inputRoot').optional(),
      /** Where a download lands when the call names no destination. Absent means the OS Downloads folder. */
      downloadDir: localFolder('downloadDir').optional(),
      /** Folders a download may land in; replaces the default list. downloadDir is always allowed. */
      downloadRoots: z.array(localFolder('downloadRoots')).max(32).optional(),
      /** Folders an upload may read from; replaces the default list. inputRoot is always allowed. */
      uploadRoots: z.array(localFolder('uploadRoots')).max(32).optional(),
      /** VM folder for an upload with no destination and for relative VM paths. Absent means the VM user's home. */
      remoteDir: z.string().trim().min(1).max(1024).refine(value => value.startsWith('/'), 'remoteDir must be an absolute VM path').optional(),
      maxFileBytes: z.number().int().min(1).max(FILE_CEILINGS.maxFileBytes).default(FILE_DEFAULTS.maxFileBytes),
      /** What a download does when its destination exists: add " (1)" before the extension, or refuse. */
      onCollision: z.enum(['rename', 'fail']).default('rename'),
      /** Mark downloads as coming from elsewhere: the macOS quarantine flag, or Mark of the Web on Windows. */
      quarantine: z.boolean().default(true),
      timeoutMinutes: z.number().int().min(1).max(FILE_CEILINGS.timeoutMinutes).default(FILE_DEFAULTS.timeoutMinutes),
      /** Limits for copying a whole folder: how many files, and their total size. */
      maxFolderFiles: z.number().int().min(1).max(FILE_CEILINGS.maxFolderFiles).default(FILE_DEFAULTS.maxFolderFiles),
      maxFolderBytes: z.number().int().min(1).max(FILE_CEILINGS.maxFolderBytes).default(FILE_DEFAULTS.maxFolderBytes),
    }).prefault({}),
  }).refine(value => value.targets !== 'pinned' || value.agentId !== undefined,
    { message: 'agentId is required for pinned VM targets', path: ['agentId'] }).optional(),
  /**
   * Where `cursor_export_run` may write run exports.
   *
   * Absent is the normal state, and it means no export tool: naming a directory
   * this server may create files in is an operator act with no sensible default,
   * so it is never inferred. `CURSOR_MCP_EXPORT_ROOT` expresses the same grant
   * for an operator who configures by environment; this value wins over it.
   *
   * Absolute only. A relative root would resolve against whatever directory
   * happened to launch the server, which is not a decision an operator made.
   */
  exportRoot: z
    .string()
    .trim()
    .min(1)
    .refine(isAbsolute, "exportRoot must be an absolute path")
    .optional(),
  maxResponseBytes: z
    .number()
    .int()
    .min(1_024)
    .default(DEFAULT_MAX_RESPONSE_BYTES),
  /**
   * Pacing for bulk archive/unarchive jobs. Absent means the defaults below,
   * which sit about 20% under Cursor's measured per-endpoint limits. Setting
   * this grants nothing: the bulk tools still need the profile allowlist.
   */
  bulk: BulkSchema.optional(),
}).refine(value => value.terminal === undefined || value.vm !== undefined,
  { message: 'terminal requires a vm block naming the target', path: ['terminal'] });

export type Policy = z.infer<typeof PolicySchema>;
export type BulkSettings = z.infer<typeof BulkSchema>;

/** The effective bulk pacing: the policy's block, or every default. */
export function bulkSettings(policy: Policy): BulkSettings {
  return policy.bulk ?? BulkSchema.parse({});
}

/** Tool names that moved to `cursor_vm_*` in 0.21.0; still accepted in profiles, with a warning. */
const LEGACY_TOOL_NAMES: Readonly<Record<string, string>> = {
  cursor_terminal_status: "cursor_vm_status",
  cursor_terminal_wake: "cursor_vm_wake",
  cursor_keep_awake: "cursor_vm_keep_awake",
  cursor_terminal_put_file: "cursor_vm_put_file",
  cursor_terminal_get_file: "cursor_vm_get_file",
};

/** `terminal` settings that moved to the `vm` block in 0.21.0. */
const LEGACY_TERMINAL_KEYS = ["agentId", "targets", "maxTargets", "inputRoot"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Translate a 0.20 policy into the current shape, in memory.
 *
 * Runs once on the parsed JSON, before schema validation, and never rewrites the
 * file. A legacy policy keeps exactly the 0.20 tool surface: file transfer was
 * registered when execution and deletion were both enabled, so that is what
 * `vm.files.enabled` is derived from unless the policy states it. A setting
 * present in both forms is ambiguous and is refused rather than merged.
 */
export function normalizeLegacyPolicy(
  input: unknown,
  warn: (message: string) => void = log.warn,
): unknown {
  if (!isRecord(input)) return input;
  const policy: Record<string, unknown> = { ...input };

  const terminal = policy.terminal;
  const present = isRecord(terminal)
    ? LEGACY_TERMINAL_KEYS.filter((key) => Object.hasOwn(terminal, key))
    : [];
  if (isRecord(terminal) && present.length > 0) {
    const vm = policy.vm === undefined ? {} : policy.vm;
    if (!isRecord(vm) || (vm.files !== undefined && !isRecord(vm.files))) return input;
    const files = isRecord(vm.files) ? vm.files : {};
    const conflicts = present.filter((key) =>
      key === "inputRoot" ? Object.hasOwn(files, "inputRoot") : Object.hasOwn(vm, key),
    );
    if (conflicts.length > 0) {
      throw new ConfigError(
        "policy sets " +
          conflicts
            .map((key) => `terminal.${key} and vm.${key === "inputRoot" ? "files.inputRoot" : key}`)
            .join("; ") +
          "; keep only the vm form",
      );
    }
    const nextVm: Record<string, unknown> = { ...vm };
    for (const key of present) {
      if (key !== "inputRoot") nextVm[key] = terminal[key];
    }
    const nextFiles: Record<string, unknown> = { ...files };
    if (present.includes("inputRoot")) nextFiles.inputRoot = terminal.inputRoot;
    // Only a wholly legacy policy inherits the 0.20 file surface; a policy that already
    // has a vm block opts in to files explicitly, whatever legacy keys remain.
    if (policy.vm === undefined && !Object.hasOwn(nextFiles, "enabled")) {
      nextFiles.enabled = terminal.executeEnabled === true && policy.deleteEnabled === true;
    }
    nextVm.files = nextFiles;
    policy.vm = nextVm;
    const rest = Object.fromEntries(
      Object.entries(terminal).filter(([key]) => !(LEGACY_TERMINAL_KEYS as readonly string[]).includes(key)),
    );
    if (Object.keys(rest).length === 0) delete policy.terminal;
    else policy.terminal = rest;
    warn(
      `policy: terminal.${present.join(", terminal.")} moved to the vm block in 0.21.0 ` +
        "(inputRoot is vm.files.inputRoot); the legacy form still loads",
    );
  }

  if (isRecord(policy.profiles)) {
    const renamed = new Set<string>();
    const profiles: Record<string, unknown> = {};
    for (const [name, profile] of Object.entries(policy.profiles)) {
      if (!isRecord(profile) || !Array.isArray(profile.tools) ||
        !profile.tools.some((tool) => typeof tool === "string" && Object.hasOwn(LEGACY_TOOL_NAMES, tool))) {
        profiles[name] = profile;
        continue;
      }
      const tools = profile.tools.map((tool: unknown) => {
        if (typeof tool !== "string" || !Object.hasOwn(LEGACY_TOOL_NAMES, tool)) return tool;
        renamed.add(tool);
        return LEGACY_TOOL_NAMES[tool];
      });
      profiles[name] = { ...profile, tools: [...new Set(tools)] };
    }
    if (renamed.size > 0) {
      warn(
        "policy: renamed tools in profiles: " +
          [...renamed].map((old) => `${old} -> ${LEGACY_TOOL_NAMES[old]}`).join(", ") +
          "; old names are still accepted",
      );
    }
    policy.profiles = profiles;
  }
  return policy;
}

/** What we run as when no policy file exists: reads only, nothing else. */
export const READ_ONLY_POLICY: Policy = {
  deleteEnabled: false,
  activationEnabled: false,
  profiles: {},
  maxResponseBytes: DEFAULT_MAX_RESPONSE_BYTES,
};

export function policyPath(): string {
  return (
    process.env.CURSOR_MCP_POLICY ??
    join(homedir(), ".config", "cursor-mcp", "policy.json")
  );
}

/**
 * Load the policy file.
 *
 * Absent file is a normal, safe state: we degrade to read-only. Anything else —
 * unreadable, unparseable, or failing the schema — stops startup, so a typo can
 * never silently widen authority.
 */
export async function loadPolicy(
  path?: string,
  requireFile?: boolean,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Policy> {
  const configuredPath = process.env.CURSOR_MCP_POLICY;
  const resolvedPath = path ?? policyPath();
  const mustExist =
    requireFile ?? (path === undefined && configuredPath !== undefined);
  let raw: string;
  const scope = requestScope(10_000);
  try {
    raw = await within(scope, () => readFile(resolvedPath, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      if (mustExist) {
        throw new ConfigError(`configured policy file ${resolvedPath} does not exist`);
      }
      // Read-only mode has no profiles, so a requested one cannot exist.
      selectProfile(READ_ONLY_POLICY, env);
      log.warn(
        `no policy file at ${resolvedPath}; running read-only (no launches, no delete)`,
      );
      return READ_ONLY_POLICY;
    }
    throw new ConfigError(`cannot read policy file ${resolvedPath}`);
  } finally { scope.dispose(); }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ConfigError(`policy file ${resolvedPath} is not valid JSON`);
  }

  let normalized: unknown;
  try {
    normalized = normalizeLegacyPolicy(parsed);
  } catch (error) {
    if (error instanceof ConfigError) {
      throw new ConfigError(`policy file ${resolvedPath} is invalid -- ${error.message}`);
    }
    throw error;
  }
  const result = PolicySchema.safeParse(normalized);
  if (!result.success) {
    const issues = result.error.issues
      .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("; ");
    throw new ConfigError(`policy file ${resolvedPath} is invalid -- ${issues}`);
  }

  const policy = result.data;
  if (policy.defaultProfile === undefined) {
    throw new ConfigError(
      `policy file ${resolvedPath}: defaultProfile is required; remove the policy file ` +
        "to use read-only mode",
    );
  }
  if (
    !Object.hasOwn(policy.profiles, policy.defaultProfile)
  ) {
    throw new ConfigError(
      `policy file ${resolvedPath}: defaultProfile "${policy.defaultProfile}" is not defined in profiles`,
    );
  }
  // Cross-field, so it cannot live in the entry schema: a binding's repositories
  // are checked against the profile's own list, and two bindings must not
  // disagree about one name or one environmentPublicId.
  for (const [name, profile] of Object.entries(policy.profiles)) {
    const problems = environmentBindingProblems(profile);
    if (problems.length > 0) {
      throw new ConfigError(
        `policy file ${resolvedPath}: profile "${name}" has invalid environment bindings -- ` +
          problems.join("; "),
      );
    }
  }
  return selectProfile(policy, env);
}

/**
 * Read the API key.
 *
 * Environment only. Keychain retrieval would need a subprocess, which this
 * server does not do.
 */
export function readApiKey(env = process.env): string {
  const key = env.CURSOR_API_KEY?.trim();
  if (!key) {
    throw new ConfigError(
      "CURSOR_API_KEY is not set. Create a key at https://grok.com/dashboard/api-keys " +
        "and export it in the environment that launches this server.",
    );
  }
  // The key goes straight into an Authorization header. A stray character -- a
  // newline from a copy-paste is the common one -- would otherwise surface as an
  // opaque transport failure on every call, or smuggle a second header.
  // Deliberately does not echo the value.
  if (!VALID_KEY.test(key)) {
    throw new ConfigError(
      "CURSOR_API_KEY contains a character that is not valid in an HTTP header " +
        "(often a newline from copying). Re-copy the key without surrounding whitespace.",
    );
  }
  return key;
}

/** Printable ASCII only: the character set an Authorization header allows. */
const VALID_KEY = new RegExp("^[\\u0021-\\u007E]+$");
