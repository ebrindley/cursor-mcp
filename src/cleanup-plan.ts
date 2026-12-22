/**
 * Cleanup plans: a stored preview of which agents a bulk delete would remove.
 *
 * Building a plan reads every agent visible to the key, archived included, and
 * decides each one without changing anything. At account scale that is thousands
 * of reads at a few hundred a minute, so a build is a background operation like a
 * bulk job: starting one returns at once and it is read with its plan id. A build
 * that cannot finish (deadline, shutdown, an upstream error, a listing that does
 * not end) is `failed` and never becomes a plan a job could delete from.
 *
 * `cursor_start_bulk_job` deletes the plan's `delete` items by id. The job reads
 * every agent again before deleting, so a plan is a preview, not a grant: the
 * job's own checks decide.
 *
 * The agent record has no active-run field (`status` is ACTIVE, IDLE or ARCHIVED,
 * never execution state), and a pull request opened during a run appears only on
 * the run. So each agent that would otherwise be deleted has its latest run read.
 *
 * A row is built only for an agent the active profile allows, and only after that
 * verdict. An agent that is out of profile, or whose record does not say, is
 * counted in `keepReasons` and never listed.
 */

import { randomUUID } from "node:crypto";
import type { AgentScope } from "./agent-scope.js";
import { type Clock, RateWindow } from "./bulk-job.js";
import type { CursorClient } from "./client.js";
import { seg } from "./client.js";
import type { BulkSettings } from "./config.js";
import { CursorApiError } from "./errors.js";
import { log } from "./log.js";
import { independently } from "./request-context.js";
import {
  type Agent,
  AgentListSchema,
  ArtifactListSchema,
  isTerminal,
  pullRequestUrl,
  type Run,
  RunSchema,
} from "./schemas.js";

export const KEEP_REASONS = [
  "NOT_ARCHIVED",
  "ACTIVE_RUN",
  "OUT_OF_PROFILE",
  "RECENT",
  "HAS_PR",
] as const;
export type KeepReason = (typeof KEEP_REASONS)[number];

export interface PlanItem {
  agentId: string;
  name?: string;
  decision: "delete" | "keep";
  reason?: KeepReason;
  status: string;
  createdAt?: string;
  prUrl?: string;
  artifactCount?: number;
}

export interface PlanOptions {
  olderThanDays: number;
  includeWithPr: boolean;
  checkArtifacts: boolean;
}

export type BuildState = "building" | "ready" | "failed";

export interface PlanProgress {
  phase: "listing" | "reading agents" | "reading runs" | "checking artifacts" | "done";
  agents: number;
  /** Reads finished and expected in the current phase; absent while listing. */
  done?: number;
  total?: number;
}

export const PLAN_TTL_MS = 60 * 60_000;
/** Plans hold one entry per agent, so only a few are kept. */
const MAX_PLANS = 3;
const LIST_PAGE = 100;
const READ_CONCURRENCY = 4;
const DAY_MS = 86_400_000;
const SAFE_CODE = /^[A-Za-z0-9_.-]{1,64}$/;
const MINUTE_MS = 60_000;
/** Allowed for listing before the number of reads is known. */
const LISTING_MINUTES = 10;
/** Allowed on top of the reads' own pace, for retries and slow pages. */
const SLACK_MINUTES = 5;

/** The build was stopped (deadline or shutdown) or a sibling read failed. */
class BuildStopped extends Error {}

/** A failure whose message is ours and names no agent, so it may reach the caller. */
class PlanFailure extends Error {}

export class PlanBuild {
  readonly planId = `plan-${randomUUID()}`;
  readonly createdAt: number;
  state: BuildState = "building";
  reason?: string;
  finishedAt?: number;
  expiresAt?: number;
  items: PlanItem[] = [];
  /** Agents counted but not listed: out of profile, or not yet shown to be in it. */
  withheld = 0;
  counts = { delete: 0, keep: 0 };
  keepReasons: Record<KeepReason, number> = {
    NOT_ARCHIVED: 0, ACTIVE_RUN: 0, OUT_OF_PROFILE: 0, RECENT: 0, HAS_PR: 0,
  };
  artifacts?: { withArtifacts: number; none: number; unavailable: number };
  total = 0;
  progress: PlanProgress = { phase: "listing", agents: 0 };
  readonly done: Promise<void>;

  readonly #stop = new AbortController();
  #resolveDone!: () => void;
  #timer: AbortController | undefined;

  constructor(
    readonly options: PlanOptions,
    private readonly deps: {
      client: CursorClient;
      scope: Pick<AgentScope, "pinChecks" | "classify" | "classifyForDelete" | "resolve" | "enforcing">;
      settings: BulkSettings;
      clock: Clock;
    },
  ) {
    this.createdAt = this.#wall();
    this.done = new Promise((resolve) => {
      this.#resolveDone = resolve;
    });
  }

  #wall(): number {
    return this.deps.clock.wallNow?.() ?? this.deps.clock.now();
  }

  /** Start the build. Not awaited by the caller: it outlives the request. */
  run(): void {
    this.#arm(LISTING_MINUTES * MINUTE_MS);
    void this.#build().then(
      () => this.#finish("ready"),
      (error: unknown) => this.#finish("failed", error),
    );
  }

  /** Server shutdown: the build ends as failed. */
  shutdown(): void {
    if (this.state === "building") this.#abort("the server is shutting down");
  }

  #abort(reason: string): void {
    if (this.reason === undefined) this.reason = reason;
    this.#stop.abort();
  }

  /** Replace the build's deadline. Chained sleeps keep a long one under the timer limit. */
  #arm(ms: number): void {
    this.#timer?.abort();
    const timer = new AbortController();
    this.#timer = timer;
    void this.deps.clock.sleep(ms, timer.signal).then((elapsed) => {
      if (elapsed && this.state === "building") {
        this.#abort(`did not finish within ${Math.round(ms / MINUTE_MS)} minutes`);
      }
    });
  }

  #finish(state: "ready" | "failed", error?: unknown): void {
    this.#timer?.abort();
    this.finishedAt = this.#wall();
    if (state === "ready" && this.reason === undefined) {
      this.state = "ready";
      this.expiresAt = this.finishedAt + PLAN_TTL_MS;
      this.progress = { ...this.progress, phase: "done" };
    } else {
      this.state = "failed";
      this.items = [];
      if (this.reason === undefined) {
        // An upstream message or request path can name an agent the profile does not
        // cover, so the caller gets the phase and the status; the log keeps the rest.
        log.warn(`cleanup plan ${this.planId} failed while ${this.progress.phase}: ${error instanceof Error ? error.message : String(error)}`);
        this.reason = error instanceof PlanFailure
          ? error.message
          : error instanceof CursorApiError
            ? `${this.progress.phase} failed: Cursor returned HTTP ${error.status}${error.code !== undefined && SAFE_CODE.test(error.code) ? ` (${error.code})` : ""}`
            : `${this.progress.phase} failed`;
      }
    }
    this.#resolveDone();
  }

  /** Throws when the build was stopped, so nothing downstream runs on a partial listing. */
  #check(): void {
    if (this.#stop.signal.aborted) throw new BuildStopped(this.reason ?? "stopped");
  }

  /**
   * Run `work` over `items` with a few workers. The first failure stops the
   * siblings, and the pool returns only once every worker has settled, so a failed
   * build leaves no read running that a replacement build could overlap.
   */
  async #pool<T>(items: readonly T[], work: (item: T) => Promise<void>): Promise<void> {
    let next = 0;
    let failure: { error: unknown } | undefined;
    const worker = async () => {
      try {
        while (next < items.length) {
          this.#check();
          await work(items[next++]!);
        }
      } catch (error) {
        failure ??= { error };
        this.#stop.abort();
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(READ_CONCURRENCY, items.length) }, worker),
    );
    if (failure !== undefined) throw failure.error;
    this.#check();
  }

  async #build(): Promise<void> {
    const { client, scope, settings, clock } = this.deps;
    const signal = this.#stop.signal;
    const now = this.#wall();
    const reads = new RateWindow(settings.readsPerMinute, clock);

    // A repeated continuation cursor is an upstream fault; breaking out would
    // store a partial listing as the whole account.
    const agents: Agent[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (;;) {
      this.#check();
      const listed = await client.get("/v1/agents", AgentListSchema, {
        query: { limit: LIST_PAGE, cursor, includeArchived: true },
        signal,
      });
      agents.push(...listed.items);
      this.progress = { phase: "listing", agents: agents.length };
      if (listed.nextCursor === undefined) break;
      if (seen.has(listed.nextCursor)) {
        throw new PlanFailure("the agent listing repeated a continuation cursor; try again later");
      }
      seen.add(listed.nextCursor);
      cursor = listed.nextCursor;
    }
    this.#check();

    const archived = (agent: Agent): boolean => agent.status.toUpperCase() === "ARCHIVED";
    const recent = (agent: Agent): boolean => {
      const age = now - Date.parse(agent.createdAt);
      // An unreadable creation time cannot show the agent is old enough.
      return Number.isNaN(age) || age < this.options.olderThanDays * DAY_MS;
    };
    const old = agents.filter((agent) => archived(agent) && !recent(agent));

    // Reads are paced at readsPerMinute, so the deadline follows the work: a full
    // record, a run read and optionally an artifact read per candidate, at most
    // (a thin summary and a missing latestRunId share the one full-record read).
    const expected = old.length * (this.options.checkArtifacts ? 3 : 2);
    this.#arm((SLACK_MINUTES + (2 * expected) / settings.readsPerMinute) * MINUTE_MS);

    const paced = async <T>(counter: { done: number }, read: () => Promise<T>): Promise<T> => {
      if (!(await reads.acquire(signal))) this.#check();
      const result = await read();
      counter.done += 1;
      this.progress = { ...this.progress, done: counter.done };
      return result;
    };

    // The list endpoint may omit `repos`, which scope and PR decisions need. Read
    // the full record only for agents the summary leaves open.
    const records = new Map<string, Agent>();
    const gone = new Set<string>();
    const thin = old.filter(
      (agent) => agent.repos === undefined && (scope.enforcing || !this.options.includeWithPr),
    );
    this.progress = { phase: "reading agents", agents: agents.length, done: 0, total: thin.length };
    const detail = { done: 0 };
    await this.#pool(thin, async (summary) => {
      try {
        const { agent } = await paced(detail, () => scope.resolve(summary.id, { signal }));
        records.set(summary.id, agent);
      } catch (error) {
        if (error instanceof CursorApiError && error.status === 404) gone.add(summary.id);
        else throw error;
      }
    });

    const view = (agent: Agent): Agent => records.get(agent.id) ?? agent;
    // Only a full record may stand for an agent with no `repos`; a summary may just omit them.
    const verdictOf = (agent: Agent) =>
      records.has(agent.id) ? scope.classifyForDelete(agent) : scope.classify(agent);
    const live = (): Agent[] => agents.filter((agent) => !gone.has(agent.id));
    // Everything the checks that need no run settle in favour of deleting.
    const candidatesNow = (): Agent[] => live().filter((listed) => {
      const agent = view(listed);
      return (
        archived(agent) &&
        !recent(agent) &&
        verdictOf(agent) === "allowed" &&
        (this.options.includeWithPr || pullRequestUrl(agent) === undefined)
      );
    });
    // A summary may omit `latestRunId`, and an agent with an active run or a PR
    // recorded only on its run would then look idle. Only a full record without
    // one shows there is no run.
    const unknownRun = candidatesNow().filter(
      (agent) => agent.latestRunId === undefined && !records.has(agent.id),
    );
    this.progress = { phase: "reading agents", agents: agents.length, done: 0, total: unknownRun.length };
    const full = { done: 0 };
    await this.#pool(unknownRun, async (summary) => {
      try {
        const { agent } = await paced(full, () => scope.resolve(summary.id, { signal }));
        records.set(summary.id, agent);
      } catch (error) {
        if (error instanceof CursorApiError && error.status === 404) gone.add(summary.id);
        else throw error;
      }
    });
    const stale = new Set<string>();
    const pin = scope.pinChecks(signal, async () => {
      if (!(await reads.acquire(signal))) this.#check();
    });
    await this.#pool(live(), async listed => {
      const current = view(listed);
      if (verdictOf(current) === "allowed" && await pin(current) === null) stale.add(listed.id);
    });
    const candidates = candidatesNow().filter(agent => !stale.has(agent.id));
    const withRun = candidates.filter(agent => view(agent).latestRunId !== undefined);
    this.progress = { phase: "reading runs", agents: agents.length, done: 0, total: withRun.length };
    const runs = new Map<string, Run>();
    const runCount = { done: 0 };
    await this.#pool(withRun, async (listed) => {
      const agent = view(listed);
      try {
        const run = await paced(runCount, () =>
          client.get(`/v1/agents/${seg(agent.id)}/runs/${seg(agent.latestRunId!)}`, RunSchema, { signal }));
        runs.set(agent.id, run);
      } catch (error) {
        // A run that is gone cannot be active.
        if (!(error instanceof CursorApiError && error.status === 404)) throw error;
      }
    });

    for (const listed of live()) {
      const agent = view(listed);
      const run = runs.get(agent.id);
      const verdict = verdictOf(agent);
      const prUrl = pullRequestUrl(agent, run);
      let reason: KeepReason | undefined;
      if (!archived(agent)) reason = "NOT_ARCHIVED";
      // A summary without `repos` that is kept as recent was never read in full.
      else if (agent.repos === undefined && recent(agent)) reason = "RECENT";
      else if (verdict !== "allowed" || stale.has(agent.id)) reason = "OUT_OF_PROFILE";
      else if (recent(agent)) reason = "RECENT";
      else if (run !== undefined && !isTerminal(run.status)) reason = "ACTIVE_RUN";
      else if (!this.options.includeWithPr && prUrl !== undefined) reason = "HAS_PR";
      const decision = reason === undefined ? "delete" : "keep";
      this.total += 1;
      this.counts[decision] += 1;
      if (reason !== undefined) this.keepReasons[reason] += 1;
      // No row before a verdict that says the profile covers this agent.
      if (verdict !== "allowed" || stale.has(agent.id)) {
        this.withheld += 1;
        continue;
      }
      this.items.push({
        agentId: agent.id,
        ...(agent.name === undefined ? {} : { name: agent.name }),
        decision,
        ...(reason === undefined ? {} : { reason }),
        status: agent.status,
        createdAt: agent.createdAt,
        ...(prUrl === undefined ? {} : { prUrl }),
      });
    }

    if (this.options.checkArtifacts) {
      const targets = this.items.filter((item) => item.decision === "delete");
      const tally = { withArtifacts: 0, none: 0, unavailable: 0 };
      this.progress = { phase: "checking artifacts", agents: agents.length, done: 0, total: targets.length };
      const counter = { done: 0 };
      await this.#pool(targets, async (item) => {
        try {
          const listed = await paced(counter, () =>
            client.get(`/v1/agents/${seg(item.agentId)}/artifacts`, ArtifactListSchema, { signal }));
          if (listed.items.length === 0) tally.none += 1;
          else {
            tally.withArtifacts += 1;
            item.artifactCount = listed.items.length;
          }
        } catch (error) {
          // A stop is not an unavailable read: the plan must not be stored with a tail the
          // build never tried.
          this.#check();
          tally.unavailable += 1;
        }
      });
      this.artifacts = tally;
    }
  }
}

/** Plans live in this process and expire; a restart loses them. */
export class PlanStore {
  readonly #builds = new Map<string, PlanBuild>();

  constructor(readonly clock: Clock) {}

  now(): number {
    return this.clock.wallNow?.() ?? this.clock.now();
  }

  get active(): PlanBuild | undefined {
    for (const build of this.#builds.values()) if (build.state === "building") return build;
    return undefined;
  }

  start(
    deps: ConstructorParameters<typeof PlanBuild>[1],
    options: PlanOptions,
  ): PlanBuild {
    const running = this.active;
    if (running !== undefined) {
      throw new Error(
        `cleanup plan ${running.planId} is still building; read it with its planId or wait for it to finish`,
      );
    }
    const build = new PlanBuild(options, deps);
    const finished = [...this.#builds.values()];
    while (finished.length >= MAX_PLANS) this.#builds.delete(finished.shift()!.planId);
    this.#builds.set(build.planId, build);
    // Outlives the call that started it, so it must not inherit that call's deadline.
    independently(() => build.run());
    return build;
  }

  get(planId: string): PlanBuild {
    const build = this.#builds.get(planId);
    if (build === undefined) {
      throw new Error(`no cleanup plan ${planId} in this server; plans do not survive a restart`);
    }
    if (build.expiresAt !== undefined && this.now() >= build.expiresAt) {
      this.#builds.delete(planId);
      throw new Error(`cleanup plan ${planId} expired; build a new one with cursor_plan_agent_cleanup`);
    }
    return build;
  }

  /** A plan a job may delete from: finished, complete and unexpired. */
  ready(planId: string): PlanBuild {
    const build = this.get(planId);
    if (build.state !== "ready") {
      throw new Error(
        build.state === "building"
          ? `cleanup plan ${planId} is still building; wait until its state is ready`
          : `cleanup plan ${planId} failed (${build.reason ?? "unknown"}); build a new one`,
      );
    }
    return build;
  }

  close(): void {
    for (const build of this.#builds.values()) build.shutdown();
  }
}
