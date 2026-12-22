/**
 * Bulk archive/unarchive/delete as a paced background job.
 *
 * Cursor has no bulk endpoint: every agent is one scope GET plus one POST. A
 * tool call must return within the host's request timeout, so a job outlives
 * the call that started it and is inspected with separate status calls.
 *
 * Pacing is per endpoint class and applies to every HTTP attempt, retries
 * included: the job owns retries, and its requests opt out of the client's own
 * (`retry: false`), so the count the pacer keeps is the count Cursor sees.
 * Cursor's limits are unpublished and were measured (see config `BulkSchema`);
 * the pacer keeps under the configured budgets and honours a 429's Retry-After
 * in full, but other processes on the same key are outside its control.
 *
 * Scope is judged from a fresh record before every POST attempt, retries
 * included, never from the session cache: a grant earned minutes ago does not
 * authorize a write now. The record's id is compared with the requested id
 * before its verdict is used.
 *
 * A POST whose response was lost is `uncertain`, never `pending` or `failed`:
 * Cursor may have applied it. Archive and unarchive are idempotent, so
 * re-sending is harmless, but the job does not do it on its own.
 *
 * Delete is the same job with two differences. The agent is read again just
 * before the DELETE and skipped unless it is still archived (`requireArchived`)
 * and its latest run is finished; a 404 anywhere means it is already gone. And
 * deletes also draw on an hourly budget, because Cursor allows about 1,000
 * deletes per hour per account. A DELETE whose response was lost is `uncertain`,
 * and is never re-sent. It is read back up to three times over about a minute,
 * because Cursor can finish a delete after the client stopped waiting: a 404
 * means it did apply and the item is `done` with `ALREADY_GONE`; otherwise it
 * stays `uncertain`.
 *
 * A job lives in this process. Shutdown aborts in-flight requests and the
 * record is gone; recovery is re-submitting the original ids.
 */

import { createWaitScope, sleep, waitFor, systemClock } from "./wait.js";
import { independently } from "./request-context.js";
import { randomUUID } from "node:crypto";
import type { AgentScope } from "./agent-scope.js";
import { USAGE_LIMITED_CLASS } from "./api-errors.js";
import type { CursorClient } from "./client.js";
import { seg } from "./client.js";
import type { BulkSettings } from "./config.js";
import {
  CursorApiError,
  CursorContractError,
  CursorTransportError,
} from "./errors.js";
import {
  type Agent,
  AgentSchema,
  IdResponseSchema,
  isTerminal,
  pullRequestUrl,
  type Run,
  RunSchema,
} from "./schemas.js";

export type BulkAction = "archive" | "unarchive" | "delete";

export type ItemState =
  | "pending"
  | "inFlight"
  | "retrying"
  | "done"
  | "denied"
  | "unresolved"
  | "failed"
  | "uncertain"
  | "notSubmitted"
  | "skipped";

export type JobState = "running" | "cancelling" | "completed" | "cancelled" | "stopped";
export type StopReason = "usage-exhausted" | "timeout" | "shutdown";

export interface BulkItem {
  agentId: string;
  state: ItemState;
  code?: string;
  httpStatus?: number;
  /** HTTP attempts made for this agent, reads and writes. */
  attempts: number;
  /** When a retrying agent may next be attempted (epoch ms). */
  nextAttemptAt?: number;
  /** For an `uncertain` write lost in transit, the client's account of how it was lost. */
  detail?: string;
}

/** Time source and abortable sleep. Real timers by default; tests fake them. */
export interface Clock {
  now(): number;
  wallNow?(): number;
  /** Resolves true after `ms`, false if `signal` aborts first. */
  sleep(ms: number, signal?: AbortSignal): Promise<boolean>;
}

export const realClock: Clock = {
  now: systemClock.now, wallNow: systemClock.wallNow,
  sleep: async (ms, signal) => {
    const end = systemClock.now() + ms;
    do {
      // Keep both the sleep and its deadline margin within Node's timer limit.
      const slice = Math.min(Math.max(end - systemClock.now(), 0), 2_147_483_647 - 1000);
      const scope = createWaitScope({ timeoutMs: Math.max(slice + 1000, 1000), signal });
      try { await sleep(scope, slice); }
      catch { return false; }
      finally { scope.dispose(); }
    } while (systemClock.now() < end);
    return true;
  },
};

const WINDOW_MS = 60_000;
const HOUR_MS = 3_600_000;
/** Agent, latest run, agent again, and the readbacks of a delete that came back uncertain. */
const READS_PER_DELETE = 6;
/**
 * When, after a DELETE's response was lost, the agent is read to see whether the
 * delete applied, measured from the loss. Cursor can finish a delete after the
 * client stops waiting, so an immediate read alone still finds the agent.
 */
const READBACK_OFFSETS_MS = [0, 20_000, 60_000];
/** A scope verdict older than this is re-read before the POST it authorizes. */
const FRESHNESS_MS = 15_000;
/** Times a delete re-checks an agent whose latest run keeps changing before calling it active. */
const MAX_RUN_CHANGES = 2;
/** Finished jobs kept for status reads. The running job is never evicted. */
const MAX_RETAINED = 5;

/**
 * At most `limit` attempts in any `windowMs` window (60 seconds unless stated),
 * plus a shared cooldown a 429 sets. A slot is taken synchronously when granted, so concurrent callers
 * cannot both see the last one.
 */
export class RateWindow {
  readonly #stamps: number[] = [];
  #blockedUntil = 0;
  attempts = 0;

  constructor(
    readonly limit: number,
    readonly clock: Clock,
    readonly windowMs = WINDOW_MS,
  ) {}

  get blockedUntil(): number {
    return this.#blockedUntil;
  }

  cooldown(ms: number): void {
    this.#blockedUntil = Math.max(this.#blockedUntil, this.clock.now() + ms);
  }

  /** An expired scope verdict leaves the newly available slot uncharged. */
  acquire(signal: AbortSignal, validUntil = Infinity): Promise<boolean> {
    return this.#slot(signal, validUntil, true);
  }

  /** Wait until a slot is free without taking it, so a long wait precedes a read, not follows it. */
  untilAvailable(signal: AbortSignal): Promise<boolean> {
    return this.#slot(signal, Infinity, false);
  }

  async #slot(signal: AbortSignal, validUntil: number, charge: boolean): Promise<boolean> {
    for (;;) {
      if (signal.aborted) return false;
      const now = this.clock.now();
      while (this.#stamps.length > 0 && this.#stamps[0]! <= now - this.windowMs) {
        this.#stamps.shift();
      }
      let waitMs: number;
      if (now < this.#blockedUntil) {
        waitMs = this.#blockedUntil - now;
      } else if (this.#stamps.length >= this.limit) {
        waitMs = this.#stamps[0]! + this.windowMs - now;
      } else {
        if (now > validUntil) return false;
        if (charge) {
          this.#stamps.push(now);
          this.attempts += 1;
        }
        return true;
      }
      if (!(await this.clock.sleep(waitMs, signal))) return false;
    }
  }
}

type Failure =
  | { kind: "usage" }
  | { kind: "rate"; waitMs?: number }
  | { kind: "transient"; code: string; httpStatus?: number }
  | { kind: "final"; code: string; httpStatus?: number };

function classify(error: unknown): Failure {
  if (error instanceof CursorApiError) {
    if (error.classification === USAGE_LIMITED_CLASS) return { kind: "usage" };
    if (error.status === 429) {
      return error.retryAfterMs === undefined
        ? { kind: "rate" }
        : { kind: "rate", waitMs: error.retryAfterMs };
    }
    if (error.status === 404) return { kind: "final", code: "NOT_FOUND", httpStatus: 404 };
    if (error.status >= 500) {
      return { kind: "transient", code: "SERVER_ERROR", httpStatus: error.status };
    }
    return { kind: "final", code: error.code ?? "API_ERROR", httpStatus: error.status };
  }
  if (error instanceof CursorContractError) return { kind: "final", code: "CONTRACT_ERROR" };
  if (error instanceof CursorTransportError) return { kind: "transient", code: "TRANSPORT_ERROR" };
  return { kind: "final", code: "INTERNAL_ERROR" };
}

export interface JobSnapshot {
  jobId: string;
  action: BulkAction;
  state: JobState;
  stopReason?: StopReason;
  total: number;
  duplicatesIgnored: number;
  counts: Record<ItemState, number>;
  createdAt: string;
  finishedAt?: string;
  elapsedMs: number;
  attempts: { reads: number; writes: number; rateLimited: number };
  limits: {
    readsPerMinute: number;
    writesPerMinute: number;
    maxInFlight: number;
    /** Delete jobs only. */
    deletesPerHour?: number;
  };
  cooldownUntil?: { reads?: string; writes?: string };
}

export class BulkJob {
  readonly jobId = `bulk-${randomUUID()}`;
  readonly items: BulkItem[];
  readonly createdAt: number;
  readonly #startedAt: number;
  #elapsedMs: number | undefined;
  finishedAt?: number;
  state: JobState = "running";
  stopReason?: StopReason;
  rateLimited = 0;
  readonly done: Promise<void>;

  /** Aborted on cancel, stop, or shutdown: nothing new starts. */
  readonly #admission = new AbortController();
  /** Aborted only on shutdown: in-flight requests are cut off. */
  readonly #shutdown = new AbortController();
  readonly #checkPin: ReturnType<AgentScope["pinChecks"]>;
  #cancelRequested = false;
  #resolveDone!: () => void;

  constructor(
    readonly action: BulkAction,
    agentIds: readonly string[],
    readonly duplicatesIgnored: number,
    private readonly deps: {
      client: CursorClient;
      scope: Pick<AgentScope, "classify" | "classifyForDelete" | "pinChecks">;
      settings: BulkSettings;
      reads: RateWindow;
      writes: RateWindow;
      deletes: RateWindow;
      clock: Clock;
      /** Delete only: skip an agent that is no longer archived. */
      requireArchived: boolean;
      /** Delete only, from a plan that kept agents with a pull request: skip one that has gained one. */
      excludePullRequests: boolean;
    },
  ) {
    this.#checkPin = deps.scope.pinChecks(this.#shutdown.signal, async () => {
      if (!await deps.reads.acquire(this.#admission.signal)) throw new CursorContractError("Pin check stopped");
      this.#readAttempts++;
    }, () => deps.clock.now(), FRESHNESS_MS);
    this.items = agentIds.map((agentId) => ({ agentId, state: "pending", attempts: 0 }));
    this.#startedAt = deps.clock.now();
    this.createdAt = deps.clock.wallNow?.() ?? deps.clock.now();
    this.done = new Promise((resolve) => {
      this.#resolveDone = resolve;
    });
  }

  get finished(): boolean {
    return this.finishedAt !== undefined;
  }

  /**
   * The job timeout, plus for deletes the time its budgets can take one after the
   * other: reads per minute, writes per minute and deletes per hour (rounded up to
   * whole hours, since the window slides). They are added, not maximized, because
   * an agent waits for a read slot and then for a write slot, and with few workers
   * those waits do not overlap. Over-sizing is harmless; a timeout shorter than the
   * pace strands the tail of a job that is running as configured. `maxInFlight` is
   * not a rate, and request latency is not a setting, so neither enters; the job
   * timeout covers them.
   */
  get lifetimeMs(): number {
    const { settings } = this.deps;
    const n = this.items.length;
    const pace = this.action === "delete"
      ? Math.ceil((n * READS_PER_DELETE) / settings.readsPerMinute) * WINDOW_MS +
        Math.ceil(n / settings.writesPerMinute) * WINDOW_MS +
        Math.ceil(n / settings.deletesPerHour) * HOUR_MS
      : 0;
    return settings.jobTimeoutMinutes * 60_000 + pace;
  }

  /** Start the workers. Not awaited by the caller: the job outlives the request. */
  run(): void {
    const { settings, clock } = this.deps;
    // `clock.sleep` chains timers, so a lifetime past Node's single-timer limit
    // (about 24.8 days, reachable at a few deletes an hour) does not fire at once.
    void clock.sleep(this.lifetimeMs, this.#admission.signal).then((elapsed) => {
      if (elapsed && !this.finished) this.#stop("timeout");
    });
    let next = 0;
    const worker = async () => {
      while (next < this.items.length) {
        const item = this.items[next++]!;
        await this.#process(item);
      }
    };
    const workers = Array.from(
      { length: Math.min(settings.maxInFlight, this.items.length) },
      worker,
    );
    void Promise.all(workers).then(() => this.#finish());
  }

  cancel(): void {
    if (this.finished || this.#cancelRequested) return;
    this.#cancelRequested = true;
    if (this.stopReason === undefined) this.state = "cancelling";
    this.#admission.abort();
  }

  /** Server shutdown: stop admissions and cut off in-flight requests. */
  shutdown(): void {
    if (this.finished) return;
    this.#stop("shutdown");
    this.#shutdown.abort();
  }

  snapshot(): JobSnapshot {
    const { settings, reads, writes, clock } = this.deps;
    const counts = {
      pending: 0,
      inFlight: 0,
      retrying: 0,
      done: 0,
      denied: 0,
      unresolved: 0,
      failed: 0,
      uncertain: 0,
      notSubmitted: 0,
      skipped: 0,
    } satisfies Record<ItemState, number>;
    for (const item of this.items) counts[item.state] += 1;
    const now = clock.now();
    const cooldown: { reads?: string; writes?: string } = {};
    if (!this.finished && reads.blockedUntil > now) {
      cooldown.reads = new Date((clock.wallNow?.() ?? now) + reads.blockedUntil - now).toISOString();
    }
    if (!this.finished && writes.blockedUntil > now) {
      cooldown.writes = new Date((clock.wallNow?.() ?? now) + writes.blockedUntil - now).toISOString();
    }
    return {
      jobId: this.jobId,
      action: this.action,
      state: this.state,
      ...(this.stopReason === undefined ? {} : { stopReason: this.stopReason }),
      total: this.items.length,
      duplicatesIgnored: this.duplicatesIgnored,
      counts,
      createdAt: new Date(this.createdAt).toISOString(),
      ...(this.finishedAt === undefined
        ? {}
        : { finishedAt: new Date(this.finishedAt).toISOString() }),
      elapsedMs: this.#elapsedMs ?? (now - this.#startedAt),
      attempts: { reads: this.#readAttempts, writes: this.#writeAttempts, rateLimited: this.rateLimited },
      limits: {
        readsPerMinute: settings.readsPerMinute,
        writesPerMinute: settings.writesPerMinute,
        maxInFlight: settings.maxInFlight,
        ...(this.action === "delete" ? { deletesPerHour: settings.deletesPerHour } : {}),
      },
      ...(Object.keys(cooldown).length === 0 ? {} : { cooldownUntil: cooldown }),
    };
  }

  #readAttempts = 0;
  #writeAttempts = 0;

  #stop(reason: StopReason): void {
    if (this.stopReason === undefined) this.stopReason = reason;
    if (!this.finished) this.state = "stopped";
    this.#admission.abort();
  }

  #finish(): void {
    this.#elapsedMs = this.deps.clock.now() - this.#startedAt;
    this.finishedAt = this.deps.clock.wallNow?.() ?? this.deps.clock.now();
    this.state =
      this.stopReason !== undefined
        ? "stopped"
        : this.#cancelRequested
          ? "cancelled"
          : "completed";
    this.#admission.abort();
    this.#resolveDone();
  }

  #notSubmitted(item: BulkItem): void {
    item.state = "notSubmitted";
    delete item.nextAttemptAt;
    item.code =
      this.stopReason === "usage-exhausted"
        ? "USAGE_EXHAUSTED"
        : this.stopReason === "timeout"
          ? "JOB_TIMEOUT"
          : this.stopReason === "shutdown"
            ? "SHUTDOWN"
            : "CANCELLED";
  }

  #settle(item: BulkItem, state: ItemState, code?: string, httpStatus?: number): void {
    item.state = state;
    delete item.nextAttemptAt;
    if (code === undefined) delete item.code;
    else item.code = code;
    if (httpStatus === undefined) delete item.httpStatus;
    else item.httpStatus = httpStatus;
  }

  /** Honour Retry-After in full; otherwise capped exponential backoff with jitter. */
  #backoff(attempt: number, retryAfterMs?: number): number {
    const { backoffBaseMs, backoffMaxMs } = this.deps.settings;
    if (retryAfterMs !== undefined) return retryAfterMs + Math.random() * 500;
    const capped = Math.min(backoffMaxMs, backoffBaseMs * 2 ** Math.max(0, attempt - 1));
    return capped / 2 + Math.random() * (capped / 2);
  }

  /**
   * Read an agent for the paced loop. Settles the item and returns undefined when
   * it cannot go on: stopped, an identity mismatch, or a scope verdict against it.
   * API errors propagate to the caller's retry handling.
   */
  async #readAgent(item: BulkItem): Promise<{agent: Agent; readAt: number} | undefined> {
    const { client, scope, reads } = this.deps;
    if (!(await reads.acquire(this.#admission.signal))) {
      this.#notSubmitted(item);
      return undefined;
    }
    item.state = "inFlight";
    delete item.nextAttemptAt;
    item.attempts += 1;
    this.#readAttempts += 1;
    const agent = await client.get(`/v1/agents/${seg(item.agentId)}`, AgentSchema, {
      signal: this.#shutdown.signal,
      retry: false,
    });
    if (agent.id !== item.agentId) {
      this.#settle(item, "failed", "IDENTITY_MISMATCH");
      return undefined;
    }
    const verdict = scope.classifyForDelete(agent);
    if (verdict === "denied") this.#settle(item, "denied", "POLICY_DENIED");
    else if (verdict === "unresolved") this.#settle(item, "unresolved", "SCOPE_UNRESOLVED");
    else if (this.deps.requireArchived && agent.status.toUpperCase() !== "ARCHIVED") {
      this.#settle(item, "skipped", "NOT_ARCHIVED");
    } else {
      const readAt = this.deps.clock.now();
      const verifiedAt = await this.#checkPin(agent).catch((error: unknown) => {
        // A missing catalog is not proof that the agent disappeared.
        if (error instanceof CursorApiError && error.status === 404) throw new CursorContractError("Catalog unavailable");
        throw error;
      });
      if (verifiedAt !== null) return { agent, readAt: Math.min(readAt, verifiedAt) };
      this.#settle(item, "denied", "POLICY_DENIED");
    }
    return undefined;
  }

  /**
   * Everything a delete checks, in the order that keeps the last read last: the
   * agent (to learn its latest run), that run, then the agent again. The archive
   * and scope verdict the DELETE acts on is the final read's, and if the latest
   * run changed in between the agent is working again and the checks start over.
   * `status` is not execution state and the agent record has no active-run field,
   * so the run is the only signal that a VM is still working.
   *
   * Returns when the final read finished, for the freshness bound on the DELETE.
   */
  async #verifyForDelete(item: BulkItem): Promise<number | undefined> {
    const { client, reads, excludePullRequests } = this.deps;
    for (let changes = 0; ; changes += 1) {
      const first = await this.#readAgent(item);
      if (first === undefined) return undefined;
      const runId = first.agent.latestRunId;
      let run: Run | undefined;
      let last = first;
      if (runId !== undefined) {
        if (!(await reads.acquire(this.#admission.signal))) {
          this.#notSubmitted(item);
          return undefined;
        }
        item.attempts += 1;
        this.#readAttempts += 1;
        run = await client.get(
          `/v1/agents/${seg(item.agentId)}/runs/${seg(runId)}`,
          RunSchema,
          { signal: this.#shutdown.signal, retry: false },
        ).catch((error: unknown) => {
          // A run that is gone cannot be active.
          if (error instanceof CursorApiError && error.status === 404) return undefined;
          throw error;
        });
        if (run !== undefined && !isTerminal(run.status)) {
          this.#settle(item, "skipped", "RUN_ACTIVE");
          return undefined;
        }
        const second = await this.#readAgent(item);
        if (second === undefined) return undefined;
        if (second.agent.latestRunId !== runId) {
          if (changes >= MAX_RUN_CHANGES) {
            this.#settle(item, "skipped", "RUN_ACTIVE");
            return undefined;
          }
          continue;
        }
        last = second;
      }
      if (excludePullRequests && pullRequestUrl(last.agent, run) !== undefined) {
        this.#settle(item, "skipped", "HAS_PR");
        return undefined;
      }
      return last.readAt;
    }
  }

  async #process(item: BulkItem): Promise<void> {
    const { client, scope, settings, reads, writes, deletes, clock } = this.deps;
    const deleting = this.action === "delete";
    const admission = this.#admission.signal;
    const shutdown = this.#shutdown.signal;
    let rateLimited = 0;
    let transient = 0;

    const onRateLimit = (window: RateWindow, waitMs: number | undefined): boolean => {
      this.rateLimited += 1;
      rateLimited += 1;
      const wait = this.#backoff(rateLimited, waitMs);
      window.cooldown(wait);
      if (rateLimited > settings.maxRateLimitRetries) {
        this.#settle(item, "failed", "RATE_LIMITED", 429);
        return false;
      }
      item.state = "retrying";
      item.nextAttemptAt = (clock.wallNow?.() ?? clock.now()) + wait;
      return true;
    };

    for (;;) {
      if (admission.aborted) return this.#notSubmitted(item);
      // An exhausted hourly budget can take most of an hour to free a slot. Wait
      // for it here, not between the read and the DELETE it would make stale.
      if (deleting && !(await deletes.untilAvailable(admission) && await writes.untilAvailable(admission))) {
        return this.#notSubmitted(item);
      }
      // Reading scope while writes are cooling down would only produce a verdict
      // that is stale by the time a write slot opens.
      const writeCooldown = writes.blockedUntil - clock.now();
      if (writeCooldown > 0 && !(await clock.sleep(writeCooldown, admission))) {
        return this.#notSubmitted(item);
      }

      // Fresh scope read. A GET mutates nothing, so any failure before the POST
      // leaves the agent as it was. A delete reads for itself in `#verifyForDelete`.
      let readAt = 0;
      if (!deleting) {
        if (!(await reads.acquire(admission))) return this.#notSubmitted(item);
        item.state = "inFlight";
        delete item.nextAttemptAt;
        item.attempts += 1;
        this.#readAttempts += 1;
      }
      try {
        if (deleting) {
          const verified = await this.#verifyForDelete(item);
          if (verified === undefined) return;
          readAt = verified;
        } else {
          const agent = await client.get(`/v1/agents/${seg(item.agentId)}`, AgentSchema, {
            signal: shutdown,
            retry: false,
          });
          readAt = clock.now();
          if (agent.id !== item.agentId) {
            return this.#settle(item, "failed", "IDENTITY_MISMATCH");
          }
          const verdict = scope.classify(agent);
          if (verdict === "denied") return this.#settle(item, "denied", "POLICY_DENIED");
          if (verdict === "unresolved") {
            return this.#settle(item, "unresolved", "SCOPE_UNRESOLVED");
          }
          const verifiedAt = await this.#checkPin(agent);
          if (verifiedAt === null) return this.#settle(item, "denied", "POLICY_DENIED");
          readAt = Math.min(readAt, verifiedAt);
        }
      } catch (error) {
        if (shutdown.aborted || admission.aborted) return this.#notSubmitted(item);
        const failure = classify(error);
        if (deleting && failure.kind === "final" && failure.httpStatus === 404) {
          return this.#settle(item, "done", "ALREADY_GONE");
        }
        if (failure.kind === "usage") {
          this.#stop("usage-exhausted");
          return this.#notSubmitted(item);
        }
        if (failure.kind === "rate") {
          if (onRateLimit(reads, failure.waitMs)) continue;
          return;
        }
        if (failure.kind === "transient") {
          transient += 1;
          if (transient > settings.maxTransientRetries) {
            return this.#settle(item, "failed", failure.code, failure.httpStatus);
          }
          const wait = this.#backoff(transient);
          item.state = "retrying";
          item.nextAttemptAt = (clock.wallNow?.() ?? clock.now()) + wait;
          if (!(await clock.sleep(wait, admission))) return this.#notSubmitted(item);
          continue;
        }
        return this.#settle(item, "failed", failure.code, failure.httpStatus);
      }

      if (!(await writes.acquire(admission, readAt + FRESHNESS_MS))) {
        if (admission.aborted) return this.#notSubmitted(item);
        continue; // Refresh scope before claiming a write slot.
      }
      if (deleting && !(await deletes.acquire(admission, readAt + FRESHNESS_MS))) {
        if (admission.aborted) return this.#notSubmitted(item);
        continue;
      }

      item.state = "inFlight";
      item.attempts += 1;
      this.#writeAttempts += 1;
      try {
        const response = deleting
          ? await client.delete(`/v1/agents/${seg(item.agentId)}`, IdResponseSchema, { signal: shutdown })
          : await client.post(
            `/v1/agents/${seg(item.agentId)}/${this.action}`,
            IdResponseSchema,
            { signal: shutdown },
          );
        if (response.id !== item.agentId) {
          return this.#settle(item, "uncertain", "IDENTITY_MISMATCH");
        }
        return this.#settle(item, "done");
      } catch (error) {
        const failure = classify(error);
        if (failure.kind === "usage") {
          this.#stop("usage-exhausted");
          return this.#settle(item, "failed", "USAGE_EXHAUSTED", 429);
        }
        if (failure.kind === "rate") {
          // Refused, so re-sent; the loop re-reads scope before the retry.
          if (onRateLimit(writes, failure.waitMs)) continue;
          return;
        }
        if (deleting && failure.kind === "final" && failure.httpStatus === 404) {
          return this.#settle(item, "done", "ALREADY_GONE");
        }
        if (failure.kind === "final" && failure.httpStatus !== undefined) {
          return this.#settle(item, "failed", failure.code, failure.httpStatus);
        }
        // Lost response, 5xx, malformed body, or shutdown mid-request: Cursor may
        // have applied it.
        const code =
          failure.kind === "final"
            ? failure.code
            : failure.httpStatus !== undefined
              ? "SERVER_ERROR"
              : "OUTCOME_UNKNOWN";
        const lostAt = clock.now();
        if (deleting && await this.#confirmGone(item, lostAt)) {
          return this.#settle(item, "done", "ALREADY_GONE");
        }
        this.#settle(item, "uncertain", code, failure.httpStatus);
        if (error instanceof CursorTransportError) item.detail = error.message;
        return;
      }
    }
  }

  /**
   * Read an agent whose DELETE came back uncertain, at each `READBACK_OFFSETS_MS`
   * after the loss, to see whether it applied. True on the first 404. A 200 or a
   * transient failure waits for the next read; a 429 also sets the read cooldown
   * and uses up its read. A permanent error, usage exhaustion (which stops the
   * job), cancel, timeout or shutdown ends it early. False leaves the original
   * uncertain outcome. Unlike `#readAgent` this never settles the item: a
   * submitted delete is not "not submitted" or "skipped", and the item stays
   * `inFlight` until this returns.
   */
  async #confirmGone(item: BulkItem, lostAt: number): Promise<boolean> {
    const { client, reads, clock } = this.deps;
    const admission = this.#admission.signal;
    for (const offset of READBACK_OFFSETS_MS) {
      const wait = lostAt + offset - clock.now();
      if (wait > 0 && !(await clock.sleep(wait, admission))) return false;
      if (!(await reads.acquire(admission))) return false;
      item.attempts += 1;
      this.#readAttempts += 1;
      try {
        await client.get(`/v1/agents/${seg(item.agentId)}`, AgentSchema, {
          signal: this.#shutdown.signal,
          retry: false,
        });
      } catch (error) {
        const failure = classify(error);
        if (failure.kind === "final" && failure.httpStatus === 404) return true;
        if (failure.kind === "usage") {
          this.#stop("usage-exhausted");
          return false;
        }
        if (failure.kind === "rate") {
          this.rateLimited += 1;
          reads.cooldown(this.#backoff(1, failure.waitMs));
        } else if (failure.kind === "final") {
          return false;
        }
      }
    }
    return false;
  }
}

/** One active job per server, a few finished ones kept for status reads. */
export class BulkJobs {
  readonly #jobs = new Map<string, BulkJob>();
  readonly #reads: RateWindow;
  readonly #writes: RateWindow;
  readonly #deletes: RateWindow;
  #active: BulkJob | undefined;

  constructor(
    private readonly client: CursorClient,
    private readonly scope: Pick<AgentScope, "classify" | "classifyForDelete" | "pinChecks">,
    readonly settings: BulkSettings,
    private readonly clock: Clock = realClock,
  ) {
    this.#reads = new RateWindow(settings.readsPerMinute, clock);
    this.#writes = new RateWindow(settings.writesPerMinute, clock);
    this.#deletes = new RateWindow(settings.deletesPerHour, clock, HOUR_MS);
  }

  get active(): BulkJob | undefined {
    return this.#active?.finished === false ? this.#active : undefined;
  }

  start(
    action: BulkAction,
    agentIds: readonly string[],
    options: { requireArchived?: boolean; excludePullRequests?: boolean } = {},
  ): BulkJob {
    const running = this.active;
    if (running !== undefined) {
      throw new Error(
        `bulk job ${running.jobId} is still running; cancel it or wait for it to finish`,
      );
    }
    const unique = [...new Set(agentIds)];
    const job = new BulkJob(action, unique, agentIds.length - unique.length, {
      client: this.client,
      scope: this.scope,
      settings: this.settings,
      reads: this.#reads,
      writes: this.#writes,
      deletes: this.#deletes,
      clock: this.clock,
      requireArchived: options.requireArchived ?? true,
      excludePullRequests: options.excludePullRequests ?? false,
    });
    this.#evict();
    this.#jobs.set(job.jobId, job);
    this.#active = job;
    independently(() => job.run());
    return job;
  }

  get(jobId: string): BulkJob | undefined {
    return this.#jobs.get(jobId);
  }

  close(): void {
    for (const job of this.#jobs.values()) job.shutdown();
  }

  #evict(): void {
    const finished = [...this.#jobs.values()].filter((job) => job.finished);
    while (finished.length >= MAX_RETAINED) {
      this.#jobs.delete(finished.shift()!.jobId);
    }
  }
}
