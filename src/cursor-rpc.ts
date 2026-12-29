import { z } from "zod";
import { readResponseText } from "./client.js";
import { CursorResponseTooLargeError } from "./errors.js";
import { requestScope } from "./request-context.js";
import { within, WaitStoppedError } from "./wait.js";

export function postCursorJson(fetcher: typeof fetch, path: string, token: string, input: object, signal: AbortSignal) {
  return fetcher(`https://api2.cursor.sh${path}`, {
    method: "POST", redirect: "error", signal,
    headers: { "content-type": "application/json", "connect-protocol-version": "1",
      "x-cursor-client-type": "cli", authorization: `Bearer ${token}` },
    body: JSON.stringify(input),
  });
}

type ReadMethod = "GetMachineResourceUsage";
type Failure = "unauthenticated" | "forbidden" | "unsupported" | "unavailable" | "rate_limited"
  | "invalid_response" | "too_large" | "deadline" | "cancelled" | "asleep" | "not_ready" | "worker_offline";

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

  async read<T>(method: ReadMethod, body: object, schema: z.ZodType<T>, maxBytes = 1_048_576) {
    if (!this.apiKey) throw new ReadFailure("unauthenticated");
    this.token ??= (await this.post("exchange", this.apiKey, {},
      z.object({ accessToken: z.string().regex(/^[!-~]+$/) }), 65_536)).accessToken;
    return this.post(method, this.token, body, schema, maxBytes);
  }
}
