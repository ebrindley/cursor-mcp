/**
 * Thin HTTP client for the Cursor Cloud Agents v1 API.
 *
 * Handles authentication, retries, timeouts, origin checks, and response parsing
 * consistently across endpoints. This client has no dependency on @cursor/sdk.
 *
 * Retry policy: only safe reads, and 429 within the backoff ceiling. A write is
 * never retried -- Cursor may have accepted it, and a second attempt would launch
 * a second run.
 */

import { z } from "zod";
import { createWaitScope, within, sleep as scopedSleep, delay, WaitStoppedError, type WaitScope } from "./wait.js";
import { currentRequestScope, currentRequestSignal } from "./request-context.js";
export { currentRequestScope, currentRequestSignal, currentRequestProgress, withRequestSignal, withRequestProgress } from "./request-context.js";
import {
  CursorApiError,
  CursorContractError,
  CursorResponseTooLargeError,
  CursorTransportError,
} from "./errors.js";
import { USAGE_LIMITED_CLASS, classifyApiError, parseApiError } from "./api-errors.js";
import { log } from "./log.js";
import { sanitize } from "./untrusted.js";
import { consumeRunStream, RESUME_ID, type StreamCounts, type StreamTail } from "./run-stream.js";

const BASE_URL = "https://api.cursor.com";
const TIMEOUT_MS = 30_000;
const TOTAL_TIMEOUT_MS = 45_000;
const MAX_RETRIES = 2;
const BASE_BACKOFF_MS = 500;
const MAX_BACKOFF_MS = 8_000;
/** Ceiling on a response body we will parse. See the check for why. */
const MAX_BODY_BYTES = 4_000_000;
/** Statuses whose responses carry no body by definition. */
const BODILESS_STATUS = new Set([204, 205, 304]);
/** Thrown when the caller cancelled the MCP request. Never retried. */
export class CursorCancelledError extends CursorTransportError {
  constructor(message: string) {
    super(message);
    this.name = "CursorCancelledError";
  }
}

/**
 * Sleep, but stop early when the signal aborts.
 *
 * Used for retry backoff and for run polling. A cancelled request must not keep
 * a handler parked in a timer for up to eight seconds after the client gave up.
 */
export async function pause(
  ms: number,
  signal: AbortSignal | undefined,
  sleepImpl: (ms: number) => Promise<void> = sleep,
): Promise<void> {
  const scope = createWaitScope({ timeoutMs: Math.max(ms + 1000, 1000), signal });
  try {
    if (sleepImpl === sleep) await scopedSleep(scope, ms);
    else await within(scope, () => sleepImpl(ms));
  } catch (error) {
    if (error instanceof WaitStoppedError) throw new CursorCancelledError("cancelled by the caller");
    throw error;
  } finally { scope.dispose(); }
}

export interface ClientOptions {
  apiKey: string;
  /** Test seam only. There is no environment override for this. */
  baseUrl?: string;
  /** Test seam only. */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  totalTimeoutMs?: number;
  /** Test seam only, so retry tests do not sleep. */
  sleepImpl?: (ms: number) => Promise<void>;
}

type Method = "GET" | "POST" | "DELETE" | "PATCH";

interface VersionedOptions extends RequestOptions {
  ifMatch?: string;
  onSuccess?: (status: number, etag: string | null) => void;
}

export interface RequestOptions {
  expectedStatus?: number;
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  signal?: AbortSignal;
  /**
   * `false` makes this one attempt, even for a GET. For a caller that owns its
   * own retry and pacing, so every attempt it counts is an attempt sent.
   */
  retry?: false;
  /**
   * Ceiling on this response body, replacing the default. For the one endpoint
   * whose documented page can exceed it (Build logs: about 2 MiB of text per
   * stream, two streams, before JSON escaping). Applies to a success body only;
   * an error body keeps the default ceiling.
   */
  maxBodyBytes?: number;
}

const sleep = delay;

/** A query, a fragment, a backslash, or anything outside printable ASCII. */
const UNSAFE_PATH = new RegExp("[?#\\\\]|[^\\u0021-\\u007E]");

/**
 * Encode one path segment.
 *
 * Identifiers reaching a URL come from model-supplied tool arguments. Without
 * encoding, `../../v0/agents/x` reaches a different API version and `?limit=1`
 * injects a query parameter. Use this at every interpolation site:
 * `/v1/agents/${seg(id)}/runs`.
 */
export function seg(value: string): string {
  return encodeURIComponent(value);
}

export class CursorClient {
  readonly #apiKey: string;
  readonly #baseUrl: string;
  readonly #origin: string;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;
  readonly #totalTimeoutMs: number;
  readonly #sleep: (ms: number) => Promise<void>;

  constructor(options: ClientOptions) {
    this.#apiKey = options.apiKey;
    this.#baseUrl = options.baseUrl ?? BASE_URL;
    this.#origin = new URL(this.#baseUrl).origin;
    this.#fetch = options.fetchImpl ?? globalThis.fetch;
    this.#timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
    this.#totalTimeoutMs = options.totalTimeoutMs ?? TOTAL_TIMEOUT_MS;
    this.#sleep = options.sleepImpl ?? sleep;
  }

  /** GET is safe to retry. */
  get<S extends z.ZodType>(
    path: string,
    schema: S,
    options: RequestOptions = {},
  ): Promise<z.infer<S>> {
    return this.#send("GET", path, schema, options, true);
  }

  /** A presigned URL is the only credential for the separate storage request. */
  async readArtifactText(signedUrl: string, maxBytes: number): Promise<string> {
    let url: URL;
    try { url = new URL(signedUrl); } catch { throw new CursorContractError("Invalid artifact URL"); }
    if (url.protocol !== "https:" || url.username || url.password || url.port ||
        !/^(?:[a-z0-9.-]+\.)?s3(?:[.-][a-z0-9-]+)?\.amazonaws\.com$/.test(url.hostname)) {
      throw new CursorContractError("Expected an HTTPS S3 artifact URL");
    }
    const scope = createWaitScope({ timeoutMs: this.#timeoutMs, parent: currentRequestScope(), signal: currentRequestSignal() });
    let response: Response | undefined;
    try {
      response = await within(scope, () => this.#fetch(url, {
        method: "GET", credentials: "omit", redirect: "error", signal: scope.signal,
        headers: { "Accept-Encoding": "identity" },
      }));
      if (response.status !== 200) throw new CursorContractError(`Artifact download returned HTTP ${response.status}`);
      const body = response;
      return await within(scope, () => readResponseText(body, "GET", "artifact", scope.signal, maxBytes, true));
    } catch (error) {
      if (scope.stopReason() !== undefined) throw new CursorTransportError("Artifact read cancelled or timed out");
      if (error instanceof CursorContractError) throw error;
      // Fetch errors may include the signed query string.
      throw new CursorTransportError("Artifact download failed. Check the artifact path and availability.");
    } finally {
      scope.dispose();
      void response?.body?.cancel().catch(() => {});
    }
  }

  /** One bounded stream read. Never reconnect or retry internally. */
  async tailRun(path: string, options: {
    durationMs: number; maxBytes: number; lastEventId?: string; signal?: AbortSignal; deadlineSignal?: AbortSignal;
    onCounts?: StreamCounts; agentWide?: boolean;
  }): Promise<StreamTail> {
    const url = this.#buildUrl(path, undefined);
    const kind = options.agentWide ? "agent" : "run";
    if (options.lastEventId !== undefined && !RESUME_ID.test(options.lastEventId)) {
      throw new CursorTransportError("Invalid run-stream resume id");
    }
    const caller = options.signal ?? currentRequestSignal();
    const scope = createWaitScope({ timeoutMs: options.durationMs, parent: currentRequestScope(), signal: caller });
    const signal = options.deadlineSignal ? AbortSignal.any([scope.signal, options.deadlineSignal]) : scope.signal;
    let response: Response | undefined;
    try {
      response = await within<Response>(scope, () => this.#fetch(url, {
        method: "GET", redirect: "error", signal,
        headers: { Authorization: `Bearer ${this.#apiKey}`, Accept: "text/event-stream", "Accept-Encoding": "identity",
          ...(options.lastEventId === undefined ? {} : { "Last-Event-ID": options.lastEventId }) },
      }).then(opened => { if (signal.aborted) void opened.body?.cancel().catch(() => {}); return opened; }));
      if (response.status === 410 || (response.status === 400 && options.lastEventId !== undefined)) {
        return { text: "", eventsRead: 0, bytesRead: 0, done: false, truncated: true,
          stopReason: response.status === 410 ? "expired" : "resume-rejected" };
      }
      if (!response.ok) {
        const retry = retryAfterMs(response.headers.get("retry-after"));
        if (options.agentWide && response.status === 409) {
          const conflict = response;
          // Only a recognized code changes the advice. Never echo the upstream message.
          const body = await within(scope, () => readResponseText(conflict, "GET", path, signal, 16_384)).catch(() => "");
          if (parseApiError(body).code === "agent_archived") {
            throw new CursorApiError(
              409,
              "This agent is archived (agent_archived). Use cursor_list_runs to find a run and cursor_get_run for its result.",
              "agent_archived",
              retry,
            );
          }
        }
        const hint = response.status === 429 && retry !== undefined ? ` Retry after ${Math.ceil(retry / 1000)} seconds.` : "";
        throw new CursorApiError(response.status, `Cursor refused the ${kind} stream request.` + hint, undefined, retry);
      }
      if (response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "text/event-stream") {
        throw new CursorContractError("Run stream did not return text/event-stream");
      }
      const result = await consumeRunStream(response, signal, options.maxBytes, options.lastEventId, options.onCounts);
      if (scope.stopReason() === "caller_cancelled") throw new CursorCancelledError("Run activity read cancelled; the cloud run was not cancelled");
      const retention = response.headers.get("x-cursor-stream-retention-seconds");
      if (retention && /^\d+$/.test(retention) && Number.isSafeInteger(Number(retention))) {
        result.retentionSeconds = Number(retention);
      }
      return result;
    } catch (error) {
      if (scope.stopReason() === "caller_cancelled") throw new CursorCancelledError("Run activity read cancelled; the cloud run was not cancelled");
      if (scope.stopReason() === "deadline" || options.deadlineSignal?.aborted) return {
        text: "", eventsRead: 0, bytesRead: 0, done: false, truncated: true, stopReason: "time-limit",
        ...(options.lastEventId === undefined ? {} : { lastEventId: options.lastEventId }),
      };
      if (error instanceof CursorApiError || error instanceof CursorContractError) throw error;
      throw new CursorTransportError(options.agentWide ? "Agent stream could not be read. Resume with your last agentCursor."
        : "Run stream could not be read; check the run with cursor_get_run");
    } finally {
      scope.dispose();
      void response?.body?.cancel().catch(() => {});
    }
  }

  /**
   * Open a run stream and hand back the live response, unread.
   *
   * `tailRun` cannot serve an export. It bounds the read to one duration, it
   * normalizes every failure into either a stop reason or a bare
   * `CursorTransportError`, and it discards the error body -- so a caller cannot
   * tell congestion from an exhausted quota, and never sees `Retry-After`. An
   * export has to make exactly that distinction, and it owns its own pacing, so
   * this method retries nothing and decides nothing: it authenticates, checks the
   * origin and the content type, classifies a refusal fully, and returns the
   * body for the caller to consume and cancel.
   */
  async openRunStream(path: string, options: { signal: AbortSignal }): Promise<Response> {
    const url = this.#buildUrl(path, undefined);
    const scope = createWaitScope({ timeoutMs: this.#totalTimeoutMs, parent: currentRequestScope(), signal: options.signal });
    try {
    let response: Response;
    try {
      response = await within(scope, () => this.#fetch(url, {
        method: "GET",
        redirect: "error",
        signal: scope.signal,
        headers: {
          Authorization: `Bearer ${this.#apiKey}`,
          Accept: "text/event-stream",
          // See docs/streaming.md: a compressing server that does not flush
          // buffers every event until close.
          "Accept-Encoding": "identity",
        },
      }).then(opened => { if (scope.signal.aborted) void opened.body?.cancel().catch(() => {}); return opened; }));
    } catch (error) {
      if (scope.stopReason() === "caller_cancelled") {
        throw new CursorCancelledError(`GET ${path} was cancelled before the stream opened`);
      }
      throw new CursorTransportError(`GET ${path} ${this.#reason(error, this.#timeoutMs)}`);
    }
    if (!response.ok) {
      // The body decides whether waiting can help, so it is read and classified
      // here rather than reduced to a status the caller has to guess about.
      let body = "";
      try {
        body = await within(scope, () => readResponseText(response, "GET", path, scope.signal));
      } catch {
        // A refusal we could not read is still a refusal. Fall through with the
        // status alone rather than replacing it with a body-read failure.
      }
      const parsed = parseApiError(body);
      const code = machineCode(parsed.code);
      throw new CursorApiError(
        response.status,
        `GET ${path} failed with ${response.status}` +
          `${code === undefined ? "" : ` (${code})`}: ${summarize(parsed.message ?? body)}`,
        code,
        retryAfterMs(response.headers.get("retry-after")),
        classifyApiError({
          ...(code === undefined ? {} : { code }),
          ...(parsed.message === undefined ? {} : { message: parsed.message }),
        }),
      );
    }
    if (response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "text/event-stream") {
      void response.body?.cancel().catch(() => {});
      throw new CursorContractError("Run stream did not return text/event-stream");
    }
    if (response.body === null) {
      throw new CursorContractError("Run stream returned no response body");
    }
    return response;
    } finally { scope.dispose(); }
  }

  /** Keep the version header paired with the validated body of this request. */
  async getVersioned<S extends z.ZodType>(path: string, schema: S) {
    let etag: string | null = null;
    const data = await this.#send("GET", path, schema, {
      onSuccess: (_, value) => { etag = value; },
    }, false);
    return { data, etag: etag as string | null };
  }

  async patchIfMatch(path: string, body: unknown, ifMatch: string): Promise<string | null> {
    let etag: string | null = null;
    await this.#send("PATCH", path, z.object({}), {
      body, ifMatch,
      onSuccess: (status, value) => {
        if (status !== 204) throw new CursorContractError("Unexpected PATCH acknowledgement");
        etag = value;
      },
    }, false);
    return etag;
  }

  /** POST is never retried: the server may already have acted on it. */
  post<S extends z.ZodType>(
    path: string,
    schema: S,
    options: RequestOptions = {},
  ): Promise<z.infer<S>> {
    return this.#send("POST", path, schema, options, false);
  }

  /** DELETE is never retried. */
  delete<S extends z.ZodType>(
    path: string,
    schema: S,
    options: RequestOptions = {},
  ): Promise<z.infer<S>> {
    return this.#send("DELETE", path, schema, options, false);
  }

  /**
   * Resolve a request path against the API base, refusing anything that leaves
   * the configured origin.
   *
   * `new URL()` alone is not a boundary: a protocol-relative path such as
   * `//attacker.example/x`, or a fully qualified URL, resolves to that host and
   * would carry the Authorization header there. API responses can contain URLs.
   */
  #buildUrl(path: string, query: RequestOptions["query"]): URL {
    if (!path.startsWith("/") || path.startsWith("//")) {
      throw new CursorTransportError(
        `refusing request path ${JSON.stringify(path)}: it must be origin-relative`,
      );
    }
    // Query and fragment belong in `query`, not in the path. A `#` in a path
    // silently discards everything after it.
    if (UNSAFE_PATH.test(path)) {
      throw new CursorTransportError(
        `refusing request path ${JSON.stringify(path)}: it must contain no query, ` +
          `fragment, backslash, or control character`,
      );
    }
    const url = new URL(path, this.#baseUrl);
    if (url.origin !== this.#origin) {
      throw new CursorTransportError(
        `refusing request to ${url.origin}: only ${this.#origin} is allowed`,
      );
    }
    // The resolved path must be the path we asked for. URL parsing normalises
    // dot-segments, decodes `%2e`, and strips tabs -- so `/v1/%2e%2e/v0/x`
    // resolves to `/v0/x` and reaches a different API version. Comparing after
    // resolution catches every such rewrite at once, rather than relying on each
    // call site to remember `seg()`.
    if (url.pathname !== path) {
      throw new CursorTransportError(
        `refusing request path ${JSON.stringify(path)}: it resolves to ` +
          `${JSON.stringify(url.pathname)}; encode identifiers with seg()`,
      );
    }
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    return url;
  }

  async #send<S extends z.ZodType>(
    method: Method,
    path: string,
    schema: S,
    options: VersionedOptions,
    retryable: boolean,
  ): Promise<z.infer<S>> {
    let attempt = 0;
    const url = this.#buildUrl(path, options.query);
    const scope = createWaitScope({ timeoutMs: this.#totalTimeoutMs, parent: currentRequestScope(), signal: options.signal ?? (currentRequestScope() ? undefined : currentRequestSignal()) });
    try { for (;;) {
      try {
        const remaining = scope.remainingMs();
        if (remaining <= 0) {
          throw new CursorTransportError(
            `${method} ${path} exceeded the ${this.#totalTimeoutMs}ms total deadline`,
          );
        }
        scope.throwIfStopped();
        return await this.#attempt(method, path, url, schema, options, scope);
      } catch (error) {
        // A cancelled caller is not a transport failure to retry through: the
        // client has already stopped listening.
        if (error instanceof WaitStoppedError) {
          if (error.reason !== "deadline") throw new CursorCancelledError(`${method} ${path} was cancelled by the caller; not dispatched`);
          throw new CursorTransportError(`${method} ${path} exceeded the ${this.#totalTimeoutMs}ms total deadline; not dispatched`);
        }
        if (error instanceof CursorCancelledError) throw error;
        const wait = this.#retryDelay(error, attempt, retryable && options.retry !== false);
        if (wait === undefined) throw error;
        if (wait >= scope.remainingMs()) {
          throw new CursorTransportError(
            `${method} ${path} exceeded the ${this.#totalTimeoutMs}ms total deadline`,
          );
        }
        attempt += 1;
        log.debug(`${method} ${path} retry ${attempt} in ${wait}ms`);
        try {
          if (this.#sleep === sleep) await scopedSleep(scope, wait);
          else await within(scope, () => this.#sleep(wait));
        } catch (stopped) {
          if (stopped instanceof WaitStoppedError && stopped.reason !== "deadline") throw new CursorCancelledError(`${method} ${path} was cancelled by the caller`);
          throw new CursorTransportError(`${method} ${path} exceeded the ${this.#totalTimeoutMs}ms total deadline`);
        }
      }
    } } finally { scope.dispose(); }
  }

  /**
   * How long to wait before retrying, or undefined to give up.
   *
   * A 429 is retried only when the method is safe. Without a verified
   * idempotency guarantee, a write response cannot prove the operation was not
   * accepted before throttling. A
   * Retry-After longer than the backoff ceiling means giving up rather than
   * retrying early -- retrying before the server said to would only spend the
   * remaining attempts on another 429.
   */
  #retryDelay(
    error: unknown,
    attempt: number,
    retryable: boolean,
  ): number | undefined {
    if (attempt >= MAX_RETRIES) return undefined;
    if (!retryable) return undefined;

    if (error instanceof CursorApiError) {
      if (error.status === 429) {
        // Out of quota is not congestion: no amount of waiting clears it, and
        // retrying only spends the remaining attempts. The normalized
        // classification is what decides this, because Cursor sends usage
        // exhaustion under `rate_limit_exceeded` too.
        if (error.classification === USAGE_LIMITED_CLASS) return undefined;
        if (error.retryAfterMs === undefined) return this.#backoff(attempt);
        return error.retryAfterMs > MAX_BACKOFF_MS ? undefined : error.retryAfterMs;
      }
      if (error.status >= 500) return this.#backoff(attempt);
      return undefined;
    }
    if (error instanceof CursorTransportError) {
      return this.#backoff(attempt);
    }
    return undefined;
  }

  #backoff(attempt: number): number {
    const exponential = BASE_BACKOFF_MS * 2 ** attempt;
    const capped = Math.min(exponential, MAX_BACKOFF_MS);
    return capped / 2 + Math.random() * (capped / 2);
  }

  async #attempt<S extends z.ZodType>(
    method: Method,
    path: string,
    url: URL,
    schema: S,
    options: VersionedOptions,
    parent: WaitScope,
  ): Promise<z.infer<S>> {
    const scope = parent.child(this.#timeoutMs);
    const attemptTimeoutMs = Math.min(this.#timeoutMs, parent.remainingMs());
    const signal = scope.signal;

    // The timer must survive until the body is fully read. Clearing it once
    // headers arrive leaves a response that sends headers and then stalls
    // hanging forever, with nothing left to abort it.
    try {
      return await within(scope, async () => {
      let response: Response;
      try {
        response = await within(scope, () => this.#fetch(url, {
          method,
          headers: {
            // Bearer, per the v1 authentication docs.
            Authorization: `Bearer ${this.#apiKey}`,
            Accept: "application/json",
            ...(method === "PATCH" ? { "If-Match": options.ifMatch! } : {}),
            ...(options.body === undefined
              ? {}
              : { "Content-Type": "application/json" }),
          },
          ...(options.body === undefined
            ? {}
            : { body: JSON.stringify(options.body) }),
          redirect: "error",
          signal,
        }).then(opened => { if (signal.aborted) void opened.body?.cancel().catch(() => {}); return opened; }));
      } catch (error) {
        const uncertain = method === "GET" ? "" : "; the outcome is unknown";
        if (scope.stopReason() === "caller_cancelled" || scope.stopReason() === "shutdown") {
          throw new CursorCancelledError(
            `${method} ${path} was cancelled by the caller${uncertain}`,
          );
        }
        throw new CursorTransportError(
          `${method} ${path} ${scope.stopReason() === "deadline" ? `timed out after ${Math.round(attemptTimeoutMs)}ms` : this.#reason(error, attemptTimeoutMs)}${uncertain}`,
        );
      }

      // A body read can fail independently of the request: a reset connection, a
      // stalled stream, an abort. Swallowing that into an empty string made a
      // failed read look like a successful empty response -- and after a write,
      // like a write that definitely did not land.
      let text: string;
      try {
        text = await within(scope, () => readResponseText(response, method, path, signal, response.ok ? options.maxBodyBytes ?? MAX_BODY_BYTES : MAX_BODY_BYTES));
      } catch (error) {
        if (error instanceof CursorContractError) throw error;
        if (scope.stopReason() === "caller_cancelled" || scope.stopReason() === "shutdown") {
          throw new CursorCancelledError(
            `${method} ${path} responded ${response.status} but the caller cancelled before ` +
              "the body was read; the outcome is unknown",
          );
        }
        throw new CursorTransportError(
          `${method} ${path} responded ${response.status} but the body ` +
            `${scope.stopReason() === "deadline" ? `timed out after ${Math.round(attemptTimeoutMs)}ms` : this.#reason(error, attemptTimeoutMs)}; the outcome is unknown`,
        );
      }

      if (!response.ok) {
        // The documented code is far more actionable than the status alone:
        // `agent_busy` and `usage_limit_exceeded` are both things a caller can
        // do something about, and they share their status with codes that are not.
        // No request id is captured: api.cursor.com returns no `x-request-id`
        // (nor any other correlation header) on success or on error -- verified
        // live against 200, 400, and 404.
        const parsedError = parseApiError(text);
        // Both fields are untrusted body content. The message is flattened and
        // capped like any other body; the code is kept only when it looks like a
        // documented machine token, so a reflected request fragment cannot ride
        // along as a "code".
        const code = machineCode(parsedError.code);
        const detail = summarize(parsedError.message ?? text);
        // Classified from the code we kept plus the raw message. The message is
        // only matched against a recorded phrase here, never echoed from this
        // step, so matching before summarizing costs nothing.
        const classification = classifyApiError({
          ...(code === undefined ? {} : { code }),
          ...(parsedError.message === undefined ? {} : { message: parsedError.message }),
        });
        throw new CursorApiError(
          response.status,
          `${method} ${path} failed with ${response.status}` +
            `${code === undefined ? "" : ` (${code})`}: ${detail}`,
          code,
          retryAfterMs(response.headers.get("retry-after")),
          classification,
          response.status === 429 ? rateWindow(response.headers) : undefined,
        );
      }

      let payload: unknown;
      if (text === "") {
        // 204 and 304 are bodiless by definition. An empty 200 is a broken
        // response, and saying so beats reporting every missing field.
        if (!BODILESS_STATUS.has(response.status)) {
          throw new CursorContractError(
            `${method} ${path} returned ${response.status} with an empty body`,
          );
        }
        payload = {};
      } else {
        try {
          payload = JSON.parse(text);
        } catch {
          throw new CursorContractError(
            `${method} ${path} returned a body that is not JSON`,
          );
        }
      }

      const parsed = schema.safeParse(payload);
      if (!parsed.success) {
        // The fields this operation depends on are missing or wrong. Unknown
        // extra fields are preserved by the schemas, so this only fires on real
        // drift.
        const issues = parsed.error.issues
          .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
          .join("; ");
        throw new CursorContractError(
          `${method} ${path} response did not match the expected contract -- ${issues}`,
        );
      }
      if (options.expectedStatus !== undefined && response.status !== options.expectedStatus) {
        throw new CursorContractError(`${method} ${path} returned unexpected status ${response.status}`);
      }
      options.onSuccess?.(response.status, response.headers.get("etag"));
      return parsed.data;
      });
    } catch (error) {
      if (error instanceof WaitStoppedError) {
        const uncertain = method === "GET" ? "" : "; the outcome is unknown";
        if (error.reason !== "deadline") throw new CursorCancelledError(`${method} ${path} was cancelled by the caller${uncertain}`);
        throw new CursorTransportError(`${method} ${path} timed out after ${Math.round(attemptTimeoutMs)}ms${uncertain}`);
      }
      throw error;
    } finally { scope.dispose(); }
  }

  #reason(error: unknown, timeoutMs: number): string {
    if (error instanceof Error && error.name === "AbortError") {
      return `timed out after ${timeoutMs}ms`;
    }
    return "transport failure";
  }
}

/**
 * Describe a failure without echoing it. A fetch error can carry the full
 * request, headers included, in its message or cause.
 */
export async function readResponseText(response: Response, method: Method, path: string, signal?: AbortSignal, limit: number = MAX_BODY_BYTES, requireText = false): Promise<string> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) {
    // Release the connection rather than leaving an unread body pinning a
    // keep-alive socket until the agent times it out.
    void response.body?.cancel().catch(() => undefined);
    throw new CursorResponseTooLargeError(
      `${method} ${path} declared ${declared} response bytes, over the ` +
        `${limit} limit`, response.status,
    );
  }
  if (response.body === null) return "";

  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal?.addEventListener("abort", cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try { for (;;) {
    if (signal?.aborted) throw new WaitStoppedError("caller_cancelled");
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > limit) {
      cancel();
      throw new CursorResponseTooLargeError(
        `${method} ${path} exceeded the ${limit} response-byte limit`, response.status,
      );
    }
    chunks.push(value);
  }
  const bytesRead = Buffer.concat(chunks);
  if (!requireText) return bytesRead.toString("utf8");
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytesRead);
    if (!text.includes("\0")) return text;
  } catch { /* Invalid UTF-8. */ }
  throw new CursorContractError("Expected a UTF-8 text artifact. Use cursor_get_artifact_url for binary files.");
  } finally { signal?.removeEventListener("abort", cancel); reader.releaseLock(); }
}

/** A documented error code is a short lowercase token such as `agent_busy`. */
const MACHINE_CODE = new RegExp("^[A-Za-z0-9_.-]{1,64}$");

function machineCode(code: string | undefined): string | undefined {
  return code !== undefined && MACHINE_CODE.test(code) ? code : undefined;
}

/** Keep an upstream error body short, flat, and free of hidden characters. */
function summarize(text: string): string {
  const flat = sanitize(text).replace(new RegExp("\\s+", "g"), " ").trim();
  return flat.length > 300 ? `${flat.slice(0, 300)}...` : flat || "(empty body)";
}

/**
 * Parse Retry-After per RFC 9110 section 10.2.3: `delay-seconds / HTTP-date`,
 * where delay-seconds is `1*DIGIT` -- no sign, no decimal point, no exponent,
 * no hex.
 *
 * Parsing is strict because `Number()` accepts "-5", "1.5", "0x10", and "1e3",
 * and `Date.parse` reads "-5" as a date in the past. That would yield a 0 ms
 * delay: an immediate retry against a server that has just said it is overloaded. An unparseable value
 * must be treated as absent so our own backoff applies, never as zero.
 */
function retryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const value = header.trim();

  if (DELAY_SECONDS.test(value)) return Number(value) * 1000;

  // All three HTTP-date forms begin with a day name, which is what separates a
  // date from a malformed number. Without this, "0x10" reaches Date.parse.
  if (!HTTP_DATE_START.test(value)) return undefined;
  // RFC 9110 5.6.7: the zone-less asctime form is UTC, never local time.
  const date = Date.parse(ASCTIME_DATE.test(value) ? `${value} GMT` : value);
  if (Number.isNaN(date)) return undefined;
  // A date already in the past legitimately means "retry now".
  return Math.max(date - Date.now(), 0);
}

function rateWindow(headers: Headers) {
  const counts: NonNullable<CursorApiError["rateWindow"]> = {};
  for (const key of ["limit", "remaining", "reset"] as const) {
    const raw = headers.get("x-ratelimit-" + key);
    if (raw !== null && /^\d+$/.test(raw) && Number.isSafeInteger(Number(raw))) counts[key] = Number(raw);
  }
  return counts;
}

const DELAY_SECONDS = new RegExp("^\\d+$");
const HTTP_DATE_START = new RegExp("^[A-Za-z]");
const ASCTIME_DATE = /^[A-Za-z]{3} [A-Za-z]{3} [ \d]\d \d{2}:\d{2}:\d{2} \d{4}$/;
