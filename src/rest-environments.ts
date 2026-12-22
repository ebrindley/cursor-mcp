import { z } from "zod";
import { seg, type CursorClient } from "./client.js";
import type { Profile } from "./config.js";
import { issueWritePreview, verifyWriteConfirmation, type CliWritePreview } from "./cursor-cli-environments.js";
import { assertEnvironmentRead, EnvironmentListSchema, EnvironmentSchema, type Environment } from "./environment-api.js";
import { CursorApiError, PolicyError } from "./errors.js";
import { assertDependencyAccess, assertEnvironmentReposAllowed, canonicalRepo, repoKey, resolveEnvironmentBinding } from "./policy.js";
import { definition, digest, platformRefusal, verifiedDefinition } from "./rest-save.js";

const collection = "/v1/environments";

// The catalog is used only as evidence. Never return unrelated rows or treat
// a failed, cycling or incomplete scan as proof of absence.
async function personalCatalog(client: CursorClient) {
  const rows = new Map<string, Environment>();
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < 10; page++) {
    const data = await client.get(collection, EnvironmentListSchema, { query: { owner: "personal", limit: 100, cursor }, retry: false });
    for (const row of data.items) {
      if (row.owner !== "personal" || rows.has(row.id)) return undefined;
      rows.set(row.id, row);
    }
    cursor = data.nextCursor;
    if (!cursor) return rows;
    if (seen.has(cursor)) return undefined;
    seen.add(cursor);
  }
  return undefined;
}

interface Confirmation {
  confirm?: boolean;
  preview?: CliWritePreview | undefined;
  previewToken?: string;
}

export interface CreateRequest extends Confirmation {
  environment: string;
  repos: string[];
  document: Record<string, unknown>;
}

function matches(row: Environment, name: string, keys: Set<string>) {
  if (row.name !== name || row.owner !== "personal" || row.repoFile || row.repos.length !== keys.size) return false;
  try {
    const observed = new Set(row.repos.map(repo => repoKey(repo.url)));
    return observed.size === keys.size && [...observed].every(key => keys.has(key));
  } catch { return false; }
}

export async function createPersonal(client: CursorClient, profile: Profile | undefined, call: CreateRequest, now: () => number) {
  if (!profile?.restCreateEnabled) throw new PolicyError("REST creation requires restCreateEnabled on the active profile.");
  const name = call.environment;
  if (resolveEnvironmentBinding(profile, name).identityPinned) {
    throw new PolicyError("This name already has a pinned environment ID. Choose a new name.");
  }
  const repos = call.repos.map(canonicalRepo);
  const keys = new Set(repos.map(repo => repo.key));
  if (keys.size !== repos.length) throw new PolicyError("Duplicate repository in environment.");
  if (repos.length === 0) {
    if (profile.allowNoRepository === false || !profile.repositoryFreeCreateNames?.includes(name)) {
      throw new PolicyError("An empty repository set requires explicit permission in repositoryFreeCreateNames.");
    }
  } else assertEnvironmentReposAllowed(profile, name, repos.map(repo => repo.url));
  const environmentJson = JSON.stringify(call.document);
  const checked = definition(environmentJson);
  assertDependencyAccess(profile, name, repos, call.document.repositoryDependencies);
  const body = { owner: "personal", name, repos: repos.map(({ url }) => ({ url })), environmentJson };
  const targetDigest = digest(["rest-create", name, body.repos, call.document]);
  // Cursor assigns the public ID only on success. Never use a candidate ID as authority.
  const identity = { operation: "create" as const, environmentPublicId: "", nowMs: now() };
  if (!call.confirm) {
    return { status: "CONFIRMATION_REQUIRED", name, owner: "personal", repos: body.repos,
      warnings: [...new Set(checked.safety.map(f => f.code))], warningsTruncated: checked.safetyTruncated,
      preview: issueWritePreview({ ...identity, targetDigest }),
      reason: "Review the personal environment name, repositories and definition. Creation may start a Build. Repeat with confirm, preview and previewToken." };
  }
  const check = verifyWriteConfirmation({ ...identity, confirm: true, preview: call.preview, previewToken: call.previewToken });
  if (!check.ok) return check;
  if (call.preview?.targetDigest !== targetDigest) return { status: "PREVIEW_MISMATCH", reason: "Create inputs changed. Preview again." };

  const before = await personalCatalog(client).catch(() => undefined);
  if (!before) throw new PolicyError("Could not establish the personal environment baseline. No creation requested.");
  const conflict = { status: "NAME_CONFLICT", reason: "A personal environment already uses this name. No existing environment was adopted." };
  if ([...before.values()].some(row => row.name === name)) return conflict;
  if (now() > call.preview.expiresAtMs) return { status: "PREVIEW_EXPIRED", reason: "Preview expired before submission." };

  let created: Environment | undefined;
  let hint: string | undefined;
  try {
    created = await client.post(collection, EnvironmentSchema, { body, expectedStatus: 201 });
  } catch (error) {
    if (error instanceof CursorApiError && error.status === 409) return conflict;
    hint = platformRefusal(error, call.document.platform);
    if (refused(error)) return { status: "REFUSED", httpStatus: error.status, reason: hint ?? "Cursor refused creation." };
  }
  if (!created || before.has(created.id) || !matches(created, name, keys)) {
    const after = await personalCatalog(client).catch(() => undefined);
    const candidates = after && [...after.values()].filter(row => !before.has(row.id) && matches(row, name, keys));
    return { status: "OUTCOME_UNKNOWN", candidateId: candidates?.length === 1 ? candidates[0]!.id : undefined,
      reason: (hint ? hint + " " : "") + "Check the personal catalog before another request. A matching new entry cannot prove attribution. Do not retry automatically." };
  }
  const environmentPublicId = created.id;
  const observed = await client.get(collection + "/" + seg(environmentPublicId), EnvironmentSchema, { retry: false }).catch(() => undefined);
  if (observed?.id === environmentPublicId && matches(observed, name, keys) && observed.environmentJson && observed.versionId) {
    try {
      const verification = verifiedDefinition(call.document, JSON.parse(observed.environmentJson));
      if (verification) {
        return { ...verification, status: "CREATED", environmentPublicId, versionId: observed.versionId,
          binding: { name, publicId: environmentPublicId, scope: "personal", ...(keys.size ? { repos: [...keys] } : { repositoryFree: true }) },
          reason: "Verified the personal environment and configuration. No policy was changed. Review the binding before granting further writes." };
      }
    } catch { /* Keep the receipt even when saved content cannot be compared. */ }
  }
  return { status: "CREATE_UNVERIFIED", environmentPublicId, reason: "Cursor acknowledged creation. Check this ID before any further action. Do not repeat creation." };
}

function refused(error: unknown): error is CursorApiError {
  return error instanceof CursorApiError && error.status >= 400 && error.status < 500 && error.status !== 408;
}

export interface DeleteRequest extends Confirmation {
  environment: string;
  environmentPublicId: string;
}

export async function deletePersonal(client: CursorClient, profile: Profile | undefined, call: DeleteRequest, now: () => number) {
  const id = call.environmentPublicId;
  const binding = profile?.environments?.find(entry => typeof entry !== "string" && entry.publicId === id);
  if (!binding || typeof binding === "string" || binding.scope !== "personal" ||
      binding.name !== call.environment || !binding.restDeleteEnabled) {
    throw new PolicyError("REST deletion requires restDeleteEnabled on the matching personal name and publicId binding.");
  }

  const path = collection + "/" + seg(id);
  const current = await client.get(path, EnvironmentSchema, { retry: false }).catch(() => undefined);
  if (!current || current.id !== id || current.name !== binding.name || current.owner !== "personal" ||
      current.repoFile || !current.versionId || current.environmentJson === undefined) {
    throw new PolicyError("Could not verify the bound personal database environment. No deletion was requested.");
  }
  assertEnvironmentRead(profile, current);
  const repos = current.repos.map(repo => repoKey(repo.url)).sort();
  const targetDigest = digest(["rest-delete", current, repos]);
  const identity = { operation: "delete" as const, environmentPublicId: id, nowMs: now() };
  const base = { environmentPublicId: id, name: binding.name, owner: "personal" };
  if (!call.confirm) {
    return { ...base, status: "CONFIRMATION_REQUIRED", repos, versionId: current.versionId,
      preview: issueWritePreview({ ...identity, targetDigest }),
      reason: "Permanent deletion. Verify the personal environment, ID and repositories before confirming. There is no server-side version check." };
  }
  const check = verifyWriteConfirmation({ ...identity, confirm: true, preview: call.preview, previewToken: call.previewToken });
  if (!check.ok) return check;
  if (call.preview?.targetDigest !== targetDigest) {
    return { ...base, status: "PREVIEW_MISMATCH", reason: "The deletion target changed. Preview again." };
  }

  const unknown = { ...base, status: "OUTCOME_UNKNOWN",
    reason: "Deletion not confirmed. Inspect the ID and personal catalog. Do not automatically repeat deletion." };
  try {
    const receipt = await client.delete(path, z.object({ id: z.string() }), { expectedStatus: 200 });
    if (receipt.id !== id) return unknown;
  } catch (error) {
    if (refused(error)) return { ...base, status: "REFUSED", httpStatus: error.status, reason: "Cursor refused deletion." };
    return unknown;
  }

  // A 404 alone can also indicate lost access. Check the whole visible catalog.
  const missing = await client.get(path, EnvironmentSchema, { retry: false }).then(
    () => false, error => error instanceof CursorApiError && error.status === 404);
  const catalog = missing ? await personalCatalog(client).catch(() => undefined) : undefined;
  if (!catalog || catalog.has(id)) {
    return { ...base, status: "DELETE_UNVERIFIED", reason: "Cursor acknowledged deletion but absence is unverified. Check the catalog before any further action." };
  }
  return { ...base, status: "DELETED", reason: "Cursor acknowledged this ID. It returned 404 and was absent from the personal catalog. Retire the local binding." };
}
