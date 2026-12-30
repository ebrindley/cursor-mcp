/** Bounded SSE consumption. Transport and policy remain with their existing owners. */
import { SseParser, type SseEvent } from "./sse.js";
import { sanitize } from "./untrusted.js";
import { currentRequestScope } from "./request-context.js";
import { createWaitScope, within } from "./wait.js";

export const MAX_STREAM_BYTES = 1_048_576;
export const MAX_STREAM_EVENTS = 200;
export const RESUME_ID = /^[\x21-\x7e]{1,256}$/;
export type TailStop = "done" | "eof" | "time-limit" | "byte-limit" | "event-limit" | "interrupted" | "expired" | "resume-rejected";
type Activity =
  | { type: "status"; status: string }
  | { type: "tool_call"; callId: string; name: string; status: string };

// Project complete frames only. An excerpt can contain embedded newlines or a clipped payload.
function activityOf(event: SseEvent): Activity | undefined {
  const { type } = event;
  if (type !== "status" && type !== "tool_call") return;
  let payload: unknown;
  try { payload = JSON.parse(event.data); } catch { return; }
  if (payload === null || typeof payload !== "object") return;
  const { status, name, callId } = payload as Record<string, unknown>;
  if (typeof status !== "string" || !/^[A-Za-z_-]{1,64}$/.test(status)) return;
  if (type === "status") return { type, status };
  if (typeof name === "string" && /^[\w.:-]{1,128}$/.test(name) &&
      typeof callId === "string" && RESUME_ID.test(callId) && sanitize(callId) === callId) {
    return { type, callId, name, status };
  }
}

export interface StreamTail {
  text: string;
  observations?: { end: number; activity: Activity }[];
  /** Completed event-ID groups usable when the final response envelope needs less text. */
  boundaries?: { id: string; end: number }[];
  retentionSeconds?: number;
  eventsRead: number;
  bytesRead: number;
  lastEventId?: string;
  done: boolean;
  truncated: boolean;
  stopReason: TailStop;
}

/**
 * Counters after a chunk was consumed, for a caller reporting progress.
 *
 * Counts only. The excerpt text is Cursor's, and handing it out here would put
 * untrusted transcript fragments into whatever the caller does next.
 */
export type StreamCounts = (counts: { eventsRead: number; bytesRead: number }) => void;

/** Fit the actual JSON string payload, preserving code points at the boundary. */
function fitEventLine(line: string, room: number) {
  const size = Buffer.byteLength(JSON.stringify(line)) - 2;
  if (size <= room) return { text: line, size, truncated: false };
  let end = 0;
  let used = 0;
  for (const character of line) {
    const bytes = Buffer.byteLength(JSON.stringify(character)) - 2;
    if (used + bytes > room) break;
    used += bytes;
    end += character.length;
  }
  return { text: line.slice(0, end), size: used, truncated: true };
}

export async function consumeRunStream(
  response: Response,
  signal: AbortSignal,
  maxBytes: number,
  lastEventId?: string,
  onCounts?: StreamCounts,
): Promise<StreamTail> {
  if (!response.body) throw new Error("Run stream has no response body");
  const observation = createWaitScope({ timeoutMs: 45_000, parent: currentRequestScope(), signal });
  signal = observation.signal;
  const reader = response.body.getReader();
  const parser = new SseParser(lastEventId);
  const boundaries: { id: string; end: number }[] = [];
  const result: StreamTail = {
    boundaries, text: "", eventsRead: 0, bytesRead: 0, done: false, truncated: false, stopReason: "eof",
    ...(lastEventId === undefined ? {} : { lastEventId }),
  };
  let stopped = false;
  let outputBytes = 0;
  let groupId = lastEventId;
  let previousGroupId = lastEventId;
  const onAbort = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", onAbort, { once: true });
  if (signal.aborted) onAbort();
  const accept = (events: SseEvent[]) => {
    for (const event of events) {
      const nextGroup = RESUME_ID.test(event.lastEventId) && event.lastEventId !== groupId;
      if (groupId && groupId !== lastEventId && nextGroup) {
        boundaries.push({ id: groupId, end: result.text.length });
      }
      // Seeing the next ID proves the preceding group ended, even when this
      // event lies just beyond the event-count limit.
      if (result.eventsRead >= MAX_STREAM_EVENTS) {
        if (nextGroup) previousGroupId = groupId;
        result.stopReason = "event-limit"; result.truncated = true; stopped = true; break;
      }
      const line = `${sanitize(event.type)}: ${sanitize(event.data)}\n`;
      const room = Math.max(0, maxBytes - outputBytes);
      const clipped = fitEventLine(line, room);
      // An oversized event is explicitly clipped. A partial result resumes
      // before its last ID group, since multiple events can share one ID.
      result.text += clipped.text;
      const activity = clipped.truncated ? undefined : activityOf(event);
      if (activity) (result.observations ??= []).push({ end: result.text.length, activity });
      outputBytes += clipped.size;
      result.eventsRead += 1;
      if (RESUME_ID.test(event.lastEventId)) {
        if (event.lastEventId !== groupId) { previousGroupId = groupId; groupId = event.lastEventId; }
        result.lastEventId = event.lastEventId;
      } else {
        delete result.lastEventId;
        groupId = undefined; previousGroupId = undefined;
      }
      if (event.type === "done") { result.done = true; result.stopReason = "done"; stopped = true; }
      if (clipped.truncated) { result.truncated = true; result.stopReason = "byte-limit"; stopped = true; }
      if (stopped) break;
    }
  };
  try {
    while (!stopped && !signal.aborted) {
      const { done, value } = await within(observation, () => reader.read());
      if (signal.aborted) break;
      if (done) break;
      const room = MAX_STREAM_BYTES - result.bytesRead;
      const chunk = value.subarray(0, room);
      result.bytesRead += chunk.byteLength;
      accept(parser.push(chunk));
      if (onCounts !== undefined) {
        // Observation only: a reporting callback must never end a read.
        try {
          onCounts({ eventsRead: result.eventsRead, bytesRead: result.bytesRead });
        } catch {
          onCounts = undefined;
        }
      }
      if (!stopped && result.bytesRead >= MAX_STREAM_BYTES) {
        result.stopReason = "byte-limit"; result.truncated = true; stopped = true;
      }
    }
    // End only at a real EOF. Flushing an intentional partial read could
    // incorrectly acknowledge an event that has not actually completed.
    if (!stopped && !signal.aborted) {
      const end = parser.end();
      accept(end.events);
      result.truncated ||= end.leftover.truncated;
    }
    if (signal.aborted) { result.stopReason = "time-limit"; result.truncated = true; }
    // Missing done is incomplete, even when EOF itself was clean.
    result.truncated ||= !result.done;
    conservativeCursor();
    return result;
  } catch {
    result.stopReason = signal.aborted ? "time-limit" : "interrupted";
    result.truncated = true;
    conservativeCursor();
    return result;
  } finally {
    signal.removeEventListener("abort", onAbort);
    // Explicit cancel releases the undici connection; never drain an unbounded stream.
    void reader.cancel().catch(() => {}).finally(() => { try { reader.releaseLock(); } catch {} });
    observation.dispose();
  }

  function conservativeCursor() {
    if (!result.truncated) return;
    if (previousGroupId === undefined) delete result.lastEventId;
    else result.lastEventId = previousGroupId;
  }
}
