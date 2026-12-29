import { z } from "zod";
import { readResponseText } from "./client.js";
import { CursorResponseTooLargeError } from "./errors.js";
import { requestScope } from "./request-context.js";
import { within, WaitStoppedError, type WaitScope } from "./wait.js";

export function postCursorJson(fetcher: typeof fetch, path: string, token: string, input: object, signal: AbortSignal) {
  return fetcher(`https://api2.cursor.sh${path}`, {
    method: "POST", redirect: "error", signal,
    headers: { "content-type": "application/json", "connect-protocol-version": "1",
      "x-cursor-client-type": "cli", authorization: `Bearer ${token}` },
    body: JSON.stringify(input),
  });
}

type ReadMethod = "GetMachineResourceUsage" | "GetBackgroundComposerTimings" | "GetBackgroundComposerInfo"
  | "GetMachine" | "GetCursorFilesUrl" | "GetBackgroundComposerChangesHash" | "GetOptimizedDiffDetails";
type Failure = "unauthenticated" | "forbidden" | "unsupported" | "unavailable" | "rate_limited"
  | "invalid_response" | "too_large" | "deadline" | "cancelled" | "asleep" | "not_ready" | "worker_offline"
  | "machine_changed" | "unsupported_file_endpoint" | "changes_moved";

/** Only fixed labels cross the tool boundary. Connect details and fetch errors may contain credentials. */
export class ReadFailure extends Error {
  constructor(readonly reason: Failure) { super(`Experimental read failed (${reason}).`); }
}

function refusal(status: number, method: string, value: unknown): ReadFailure {
  if (status === 401) return new ReadFailure("unauthenticated");
  if (status === 403) return new ReadFailure("forbidden");
  if (status === 429) return new ReadFailure("rate_limited");
  if (status === 501) return new ReadFailure("unsupported");
  if (method === "GetMachineResourceUsage" && status === 503) {
    const error = z.object({ code: z.literal("unavailable"), details: z.array(z.object({
      type: z.string(), value: z.string(),
    })) }).safeParse(value);
    const detail = error.data?.details.find(d => d.type === "aiserver.v1.MachineResourceUnavailableDetail");
    // The detail is one protobuf enum (field 1). Never infer sleep from a message or a bare 503.
    if (detail) {
      switch (detail.value.replace(/=$/, "")) {
        case "CAE": return new ReadFailure("asleep");
        case "CAM": return new ReadFailure("not_ready");
        case "CAQ": return new ReadFailure("worker_offline");
      }
    }
  }
  return new ReadFailure("unavailable");
}

// Connect server streams use a five-byte envelope. A complete response ends
// with a trailer, which can carry an error even after an HTTP 200.
export function connectBody(input: object) {
  const payload = Buffer.from(JSON.stringify(input));
  const frame = Buffer.alloc(5 + payload.length);
  frame.writeUInt32BE(payload.length, 1);
  payload.copy(frame, 5);
  return frame;
}

export async function readConnectStream(response: Response, scope: WaitScope, limit: number,
  accept: (message: unknown) => boolean): Promise<"complete" | "limit"> {
  if (!response.ok || !response.body || response.headers.get("content-type")?.split(";")[0]?.trim() !== "application/connect+json") {
    void response.body?.cancel().catch(() => {});
    throw response.ok ? new ReadFailure("invalid_response") : refusal(response.status, "stream", undefined);
  }
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  scope.signal.addEventListener("abort", cancel, { once: true });
  let pending: Buffer = Buffer.alloc(0);
  try {
    for (;;) {
      const { value, done } = await within(scope, () => reader.read());
      if (done) throw new ReadFailure("invalid_response");
      limit -= value.length;
      if (limit < 0) return "limit";
      pending = Buffer.concat([pending, value]);
      while (pending.length >= 5) {
        const flag = pending[0], size = pending.readUInt32BE(1);
        if (size > 1_048_576) throw new ReadFailure("too_large");
        if (flag !== 0 && flag !== 2) throw new ReadFailure("invalid_response");
        if (pending.length < size + 5) break;
        let data: unknown;
        try { data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(pending.subarray(5, size + 5))); }
        catch { throw new ReadFailure("invalid_response"); }
        pending = pending.subarray(5 + size);
        if (flag === 2) {
          const end = z.object({ error: z.object({ code: z.string() }).optional() }).safeParse(data);
          if (!end.success || pending.length) throw new ReadFailure("invalid_response");
          if (!end.data.error) return "complete";
          switch (end.data.error.code) {
            case "permission_denied": throw new ReadFailure("forbidden");
            case "unauthenticated": throw new ReadFailure("unauthenticated");
            case "unimplemented": throw new ReadFailure("unsupported");
            default: throw new ReadFailure("unavailable");
          }
        }
        if (!accept(data)) return "limit";
      }
    }
  } finally {
    scope.signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}

/** One instance per authorized tool call. No credential persists beyond the request. */
export class CursorReads {
  private token?: string;
  constructor(private readonly apiKey: string, private readonly fetcher: typeof fetch) {}

  private async post<T>(method: ReadMethod | "exchange", token: string, body: object, schema: z.ZodType<T>, maxBytes: number) {
    const path = method === "exchange" ? "/auth/exchange_user_api_key" : "/aiserver.v1.BackgroundComposerService/" + method;
    const scope = requestScope(10_000);
    try {
      return await within(scope, async () => {
        const response = await postCursorJson(this.fetcher, path, token, body, scope.signal);
        if (!response.ok && response.status !== 503) {
          void response.body?.cancel().catch(() => {});
          throw refusal(response.status, method, undefined);
        }
        const text = await readResponseText(response, "POST", method, scope.signal, response.ok ? maxBytes : 16_384);
        let value: unknown;
        try { value = JSON.parse(text); } catch { throw new ReadFailure(response.ok ? "invalid_response" : "unavailable"); }
        if (!response.ok) throw refusal(response.status, method, value);
        const parsed = schema.safeParse(value);
        if (!parsed.success) throw new ReadFailure("invalid_response");
        return parsed.data;
      });
    } catch (error) {
      if (error instanceof ReadFailure) throw error;
      if (error instanceof WaitStoppedError) throw new ReadFailure(error.reason === "deadline" ? "deadline" : "cancelled");
      throw new ReadFailure(error instanceof CursorResponseTooLargeError ? "too_large" : "unavailable");
    } finally { scope.dispose(); }
  }

  private async authenticate() {
    if (!this.apiKey) throw new ReadFailure("unauthenticated");
    this.token ??= (await this.post("exchange", this.apiKey, {},
      z.object({ accessToken: z.string().regex(/^[!-~]+$/) }), 65_536)).accessToken;
    return this.token;
  }

  async read<T>(method: ReadMethod, body: object, schema: z.ZodType<T>, maxBytes = 1_048_576) {
    return this.post(method, await this.authenticate(), body, schema, maxBytes);
  }

  safeText(value: string) {
    if (value.includes(this.apiKey) || (this.token && value.includes(this.token))) return "[redacted]";
    return value;
  }

  async setupLogs(body: object, durationMs: number, accept: (message: unknown) => boolean) {
    const token = await this.authenticate();
    const scope = requestScope(durationMs);
    try {
      const response = await within(scope, () => this.fetcher("https://api2.cursor.sh/aiserver.v1.BackgroundComposerService/AttachBackgroundComposerLogs", {
        method: "POST", redirect: "error", signal: scope.signal, body: connectBody(body),
        headers: { "content-type": "application/connect+json", "connect-protocol-version": "1",
          "x-cursor-client-type": "cli", authorization: `Bearer ${token}` },
      }));
      return await readConnectStream(response, scope, 1_048_576, accept);
    } catch (error) {
      if (scope.stopReason() === "deadline") return "deadline";
      if (error instanceof ReadFailure) throw error;
      throw new ReadFailure(scope.stopReason() ? "cancelled" : "unavailable");
    } finally { scope.dispose(); }
  }
}
