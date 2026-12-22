import { createHash } from "node:crypto";
import { z } from "zod";
import { seg, type CursorClient } from "./client.js";
import { activeProfile, isToolAllowed, type Policy } from "./config.js";
import { canonicalJson, issueWritePreview, verifyWriteConfirmation, type CliWritePreview } from "./cursor-cli-environments.js";
import { assertEnvironmentRead, EnvironmentSchema, type Environment } from "./environment-api.js";
import { DEFINITION_PROPERTIES, XcodeVersion, validateDefinition } from "./environment-definition.js";
import { CursorApiError, PolicyError } from "./errors.js";
import { assertDependencyAccess } from "./policy.js";
import { ActiveBuildSchema } from "./public-build.js";

const SettingsChange = z.strictObject({
  pullLatestCode: z.enum(["when_stale", "never"]).nullable().optional(),
  stalenessThresholdHours: z.number().int().min(0).max(8760).nullable().optional(),
  installTimeoutMinutes: z.number().int().min(5).max(300).nullable().optional(),
}).refine(value => Object.keys(value).length > 0, "Specify at least one Build setting.");

export const RestChanges = z.union([z.strictObject({ buildSettings: SettingsChange }), z.strictObject({
  set: z.partialRecord(z.enum(DEFINITION_PROPERTIES), z.unknown()).optional(),
  remove: z.array(z.enum(DEFINITION_PROPERTIES)).max(DEFINITION_PROPERTIES.length).optional(),
})]);

interface SaveRequest {
  environmentPublicId: string;
  environment: string;
  rest: z.infer<typeof RestChanges>;
  confirm?: boolean | undefined;
  preview?: CliWritePreview | undefined;
  previewToken?: string | undefined;
}

export function digest(value: unknown): string {
  return "sha256:" + createHash("sha256").update(canonicalJson(value)).digest("hex");
}

export function definition(text: string) {
  const checked = validateDefinition({ text, source: "proposed", origin: "REST Save" });
  if (!checked.definition) throw new PolicyError("Invalid or unsupported configuration. Use cursor_validate_environment_definition before saving.");
  return checked;
}

/** Only a documented Xcode default may differ from the complete submitted document. */
export function verifiedDefinition(candidate: Record<string, unknown>, observed: Record<string, unknown>) {
  if (canonicalJson(candidate) === canonicalJson(observed)) return {};
  const scripts = [candidate.baseInstall, candidate.install, candidate.start].some(s => typeof s === "string" && s.trim()) ||
    (Array.isArray(candidate.terminals) && candidate.terminals.flat().some(t => typeof t?.command === "string" && t.command.trim()));
  if (!scripts || candidate.platform !== "macos" ||
      (candidate.macos !== undefined && canonicalJson(candidate.macos) !== "{}")) return;
  const assigned = z.strictObject({ xcode: XcodeVersion }).safeParse(observed.macos);
  if (assigned.success && canonicalJson({ ...candidate, macos: assigned.data }) === canonicalJson(observed)) {
    return { serverAssigned: { "macos.xcode": assigned.data.xcode } };
  }
}

export function platformRefusal(error: unknown, platform: unknown): string | undefined {
  if (!(error instanceof CursorApiError)) return;
  const detail = [error.code, error.message].join(" ").replaceAll("_", " ");
  if (/no capacity|insufficient capacity|capacity unavailable/i.test(detail)) return "No capacity available for this machine type.";
  if (platform !== "macos" && platform !== "windows") return;
  if (platform === "macos" && /privacy mode/i.test(detail)) return "Privacy Mode prevents macOS Cloud Agents.";
  if (platform === "macos" && /cmek|customer.managed encryption/i.test(detail)) return "Customer-managed encryption prevents macOS Cloud Agents.";
  if (/dedicated deployment|macos.*(not available|unavailable|not enabled)|feature unavailable/i.test(detail))
    return "Check account eligibility and preview access for this platform.";
}

const BUILD_NOTICE = "Saving can start a Build that becomes active for future agents.";
const RECONCILE = "Check cursor_get_environment_configuration and version history before considering another Save. Do not replay this request.";

/** No CLI fallback. A CLI preview cannot authorize REST, even for identical content. */
export async function saveEnvironmentRest(client: CursorClient, policy: Policy, call: SaveRequest, now: () => number) {
  const profile = activeProfile(policy);
  const id = call.environmentPublicId;
  const settings = "buildSettings" in call.rest ? call.rest.buildSettings : undefined;
  const target = profile?.environments?.find(entry => typeof entry !== "string" && entry.publicId === id);
  if (!target || typeof target === "string" || target.name !== call.environment ||
      target.scope !== "personal" || !(settings ? target.restBuildSettingsEnabled : target.restSaveEnabled)) {
    const grant = settings ? "restBuildSettingsEnabled" : "restSaveEnabled";
    throw new PolicyError(`REST Save requires ${grant} on the matching personal name and publicId binding.`);
  }
  const path = `/v1/environments/${seg(id)}`;
  const read = async () => {
    const { data, etag } = await client.getVersioned(path, EnvironmentSchema).catch(() => {
      throw new PolicyError("Could not read the environment for REST Save. Check API access and the environment ID.");
    });
    if (data.id !== id || data.owner !== "personal" || data.repoFile ||
        (data.name !== undefined && data.name !== target.name)) {
      throw new PolicyError("REST Save requires the bound personal database environment. Edit repository files through Git.");
    }
    assertEnvironmentRead(profile, data);
    if (!etag || !data.versionId || etag !== `"${data.versionId}"` || !/^"[!#-~]+"$/.test(etag) ||
        data.environmentJson === undefined) {
      throw new PolicyError("REST Save requires a readable saved document and matching strong ETag and versionId.");
    }
    // Reject non-JSON sources instead of silently dropping comments on replacement.
    let document: Record<string, unknown>;
    try { document = JSON.parse(data.environmentJson); }
    catch { throw new PolicyError("The saved configuration is not a JSON document. Use the dashboard."); }
    definition(data.environmentJson);
    return { document, etag, versionId: data.versionId, repos: data.repos, buildSettings: data.buildSettings };
  };

  if ("buildSettings" in call.rest) {
    return saveSettings(client, path, call, call.rest.buildSettings, read, now);
  }
  const { set = {}, remove = [] } = call.rest;
  if (remove.some(key => Object.hasOwn(set, key))) throw new PolicyError("Cannot both set and remove the same field.");
  const current = await read();
  const candidate = { ...current.document, ...set };
  for (const key of remove) delete candidate[key];
  const environmentJson = JSON.stringify(candidate);
  const checked = definition(environmentJson);
  if (Object.hasOwn(set, "repositoryDependencies")) {
    assertDependencyAccess(profile, target.name, current.repos, candidate.repositoryDependencies);
  }
  const changed = DEFINITION_PROPERTIES.filter(key => Object.hasOwn(candidate, key) &&
    (!Object.hasOwn(current.document, key) || canonicalJson(current.document[key]) !== canonicalJson(candidate[key])));
  const removed = DEFINITION_PROPERTIES.filter(key => Object.hasOwn(current.document, key) && !Object.hasOwn(candidate, key));
  const previousVersionId = current.versionId;
  const base = { environmentPublicId: id, previousVersionId };
  if (!changed.length && !removed.length) {
    return { ...base, status: "UNCHANGED", reason: "Configuration already matches. No request sent to update it." };
  }

  const targetDigest = digest(["rest-save", candidate]);
  const observedDigest = digest([current.etag, current.document, current.repos]);
  const identity = { operation: "save" as const, environmentPublicId: id, nowMs: now() };
  if (!call.confirm) {
    const preview = issueWritePreview({ ...identity, targetDigest, observedDigest });
    return {
      ...base, status: "CONFIRMATION_REQUIRED", preview, changed, removed,
      warnings: [...new Set(checked.safety.map(f => f.code))], warningsTruncated: checked.safetyTruncated,
      reason: `Set: ${changed.join(", ") || "none"}. Remove: ${removed.join(", ") || "none"}. ${BUILD_NOTICE} Review the complete replacement fields, then repeat with confirm, preview and previewToken.`,
    };
  }
  const confirmation = verifyWriteConfirmation({ ...identity, confirm: true, preview: call.preview, previewToken: call.previewToken });
  if (!confirmation.ok) return { ...base, status: confirmation.status, reason: confirmation.reason };
  if (call.preview?.targetDigest !== targetDigest || call.preview.observedDigest !== observedDigest) {
    return { ...base, status: "PREVIEW_MISMATCH", reason: "The target, configuration or version changed. Preview again." };
  }

  let savedTag: string | null;
  try {
    savedTag = await client.patchIfMatch(path, { environmentJson }, current.etag);
  } catch (error) {
    if (error instanceof CursorApiError && error.status >= 400 && error.status < 500 && error.status !== 408) {
      return { ...base, status: error.status === 412 ? "VERSION_CONFLICT" : "REFUSED", httpStatus: error.status,
        reason: error.status === 412 ? "Saved version changed. Preview again before confirming." : platformRefusal(error, candidate.platform) ?? "Cursor refused the configuration update." };
    }
    return { ...base, status: "OUTCOME_UNKNOWN", reason: [platformRefusal(error, candidate.platform), RECONCILE].filter(Boolean).join(" ") };
  }

  const after = await read().catch(() => undefined);
  const verification = after && verifiedDefinition(candidate, after.document);
  if (!after || savedTag !== after.etag || savedTag === current.etag ||
      !verification) {
    return { ...base, status: "SAVE_UNVERIFIED", reason: "Cursor acknowledged the write. " + RECONCILE };
  }

  // The active Build may predate this Save. Never infer its provenance from timing.
  const canReadActive = isToolAllowed(profile, "cursor_get_active_build", true);
  const activeBuild = canReadActive
    ? await client.get(path + "/builds/active", ActiveBuildSchema, { retry: false }).catch(() => undefined)
    : undefined;
  const activeBuildRead = activeBuild ? "observed" : canReadActive ? "unavailable" : "not_granted";
  const selection = activeBuild?.type === "build"
    ? `Active Build ${activeBuild.buildId} may predate this Save.`
    : activeBuild?.type === "universal_image"
      ? "New agents currently use the default (universal) image. No Build is active."
      : canReadActive
        ? "Could not read the current boot selection."
        : "This profile cannot check the current boot selection.";
  const verify = canReadActive && isToolAllowed(profile, "cursor_get_build", true)
    ? " Monitor a candidate with cursor_get_build, then confirm its ID with cursor_get_active_build."
    : "";
  const next = isToolAllowed(profile, "cursor_list_builds", true)
    ? "Check cursor_list_builds for pending or completed Builds before requesting a rebuild." + verify
    : "Ask an authorized operator to check Build history before requesting a rebuild.";
  return { ...base, ...verification, status: "SAVED", versionId: after.versionId, activeBuildRead, activeBuild,
    reason: `Saved and verified configuration version ${after.versionId}. ${selection} Build adoption unverified. ${next}` };
}

interface SettingsSnapshot {
  versionId: string;
  etag: string;
  repos: { url: string }[];
  buildSettings: Environment["buildSettings"];
}

async function saveSettings(client: CursorClient, path: string, call: SaveRequest,
  change: z.infer<typeof SettingsChange>, read: () => Promise<SettingsSnapshot>, now: () => number) {
  const current = await read();
  const before = current.buildSettings;
  if (!before) throw new PolicyError("Current Build settings are unavailable. No change requested.");
  if (before.pullLatestCode === "always" && change.pullLatestCode !== undefined &&
      (change.pullLatestCode !== "when_stale" || change.stalenessThresholdHours === undefined)) {
    throw new PolicyError("To leave legacy always mode, set when_stale and supply stalenessThresholdHours.");
  }
  const base = { environmentPublicId: call.environmentPublicId, versionId: current.versionId };
  const intended = { ...before };
  if (change.pullLatestCode !== undefined) intended.pullLatestCode = change.pullLatestCode ?? "when_stale";
  if (change.installTimeoutMinutes !== undefined) intended.installTimeoutMinutes = change.installTimeoutMinutes;
  if (change.stalenessThresholdHours !== undefined) intended.stalenessThresholdHours = change.stalenessThresholdHours;
  if (canonicalJson(intended) === canonicalJson(before)) {
    return { ...base, status: "UNCHANGED", reason: "Build settings already match." };
  }
  // Settings do not advance the configuration ETag. Bind the whole observed
  // settings record at preview, but write only the fields the caller selected.
  const identity = { operation: "save" as const, environmentPublicId: call.environmentPublicId, nowMs: now() };
  const targetDigest = digest(["rest-build-settings", change]);
  const observedDigest = digest([current.etag, before, current.repos]);
  if (!call.confirm) {
    return { ...base, status: "CONFIRMATION_REQUIRED", before, intended,
      preview: issueWritePreview({ ...identity, targetDigest, observedDigest }),
      reason: "Review current and proposed Build settings. Concurrent settings edits can race this update. Repeat with confirm, preview and previewToken." };
  }
  const confirmed = verifyWriteConfirmation({ ...identity, confirm: true, preview: call.preview, previewToken: call.previewToken });
  if (!confirmed.ok) return confirmed;
  if (call.preview?.targetDigest !== targetDigest || call.preview.observedDigest !== observedDigest) {
    return { ...base, status: "PREVIEW_MISMATCH", reason: "Build settings or target changed. Preview again." };
  }
  try {
    await client.patchIfMatch(path, { buildSettings: change }, current.etag);
  } catch (error) {
    if (error instanceof CursorApiError && error.status >= 400 && error.status < 500 && error.status !== 408) {
      return { ...base, status: error.status === 412 ? "VERSION_CONFLICT" : "REFUSED",
        httpStatus: error.status, reason: "Cursor refused the settings change. Check the current state before previewing again." };
    }
    return { ...base, status: "OUTCOME_UNKNOWN", reason: "Check the current Build settings. Do not automatically resubmit." };
  }
  const after = await read().catch(() => undefined);
  const effective = (s: NonNullable<SettingsSnapshot["buildSettings"]>) =>
    [s.pullLatestCode, s.stalenessThresholdHours ?? 24, s.installTimeoutMinutes ?? 90];
  if (!after?.buildSettings || after.etag !== current.etag ||
      canonicalJson(effective(after.buildSettings)) !== canonicalJson(effective(intended))) {
    return { ...base, status: "SETTINGS_UNVERIFIED", reason: "Update acknowledged. Recheck Build settings before any further action." };
  }
  return { ...base, status: "SETTINGS_UPDATED", buildSettings: after.buildSettings,
    reason: "Build settings verified. The saved configuration version is unchanged." };
}
