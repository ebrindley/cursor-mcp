import { z } from "zod";
import type { Profile } from "./config.js";
import { canReadEnvironmentRepository, type Environment } from "./environment-api.js";
import { PolicyError } from "./errors.js";
import { buildOutcome, isTerminalBuild } from "./environment-operations.js";

export const buildProvenance = {
  source: z.string().optional(),
  requestedRefs: z.array(z.object({ repoUrl: z.string().min(1), ref: z.string().min(1) })).optional(),
  repoCommits: z.array(z.object({ repoUrl: z.string().min(1), commitSha: z.string().min(1) })).optional(),
  snapshotState: z.string().optional(),
};

export const BuildSchema = z.object({
  ...buildProvenance,
  id: z.string(), environmentId: z.string(), status: z.string(), trigger: z.string(),
  draft: z.boolean(), createdAt: z.string(), updatedAt: z.string(), completedAt: z.string().optional(),
  failure: z.object({ type: z.string(), code: z.string().optional() }).optional(),
});
export const BuildPageSchema = z.object({ items: z.array(BuildSchema), nextCursor: z.string().min(1).optional() });
export const ActiveBuildSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("build"), buildId: z.string().min(1) }),
  z.object({ type: z.literal("universal_image") }),
]);

export function publicBuildView(build: z.infer<typeof BuildSchema>, environment: Environment, profile: Profile | undefined) {
  const id = environment.id;
  if (build.environmentId !== id) throw new PolicyError("Build belongs to a different environment");
  const createdAtMs = Date.parse(build.createdAt);
  const completedAtMs = build.completedAt ? Date.parse(build.completedAt) : NaN;
  const visible = (entry: { repoUrl: string }) => canReadEnvironmentRepository(profile, environment, entry.repoUrl);
  const requestedRefs = build.requestedRefs?.filter(visible);
  const repoCommits = build.repoCommits?.filter(visible);
  return { buildId: build.id, environmentPublicId: id, environmentPublicIdSource: "row",
    observedAtMs: Date.now(),
    status: build.status, outcome: buildOutcome(build.status), terminal: isTerminalBuild(build.status),
    triggerType: build.trigger, isDraft: build.draft, createdAt: build.createdAt, updatedAt: build.updatedAt,
    ...(Number.isFinite(createdAtMs) ? { createdAtMs } : {}),
    ...(Number.isFinite(completedAtMs) ? { completedAtMs } : {}),
    ...(Number.isFinite(createdAtMs) && Number.isFinite(completedAtMs) && completedAtMs >= createdAtMs
      ? { durationMs: completedAtMs - createdAtMs } : {}),
    ...(build.completedAt ? { completedAt: build.completedAt } : {}),
    ...(build.failure ? { failure: build.failure, failureType: build.failure.type } : {}), trust: "api-key",
    ...(build.source === undefined ? {} : { source: build.source }),
    ...(build.snapshotState === undefined ? {} : { snapshotState: build.snapshotState }),
    ...(requestedRefs === undefined ? {} : { requestedRefs }),
    ...(repoCommits === undefined ? {} : { repoCommits }),
  };
}
