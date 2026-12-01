import { createHash } from "node:crypto";
import { z } from "zod";
import { sanitize } from "../untrusted.js";
import { fitsStructuredResponse } from "./result.js";

const position = z.tuple([z.string().nullable(), z.number().int().nonnegative(), z.string()]);
type Position = z.infer<typeof position>;

const prefix = (tool: string) => "cursor-mcp:" + tool + ":";
const encode = (tool: string, value: Position) =>
  prefix(tool) + Buffer.from(JSON.stringify(value)).toString("base64url");

export function inventoryPosition(tool: string, cursor?: string): Position {
  if (cursor?.startsWith(prefix(tool))) {
    try {
      return position.parse(JSON.parse(Buffer.from(cursor.slice(prefix(tool).length), "base64url").toString()));
    } catch { /* An upstream cursor can share the local prefix. */ }
  }
  return [cursor ?? null, 0, ""];
}

export interface InventoryRow {
  data: Record<string, unknown>;
  text: string;
  compact: { data: Record<string, unknown>; text: string };
}

interface InventoryPage {
  tool: string;
  position: Position;
  // Include the query identity and ordered upstream IDs, before filtering by policy.
  identity: unknown[];
  rows: (InventoryRow | undefined)[];
  end?: number;
  next: string | undefined;
  maxBytes: number;
  render: (rows: { data: Record<string, unknown>; text: string }[], hasMore: boolean, count: number) =>
    { structured: Record<string, unknown>; text: string };
}

/** Resume from a raw row index so a budget limit can never advance past undisplayed rows. */
export function fitInventoryPage(page: InventoryPage) {
  const [upstream, start, expected] = page.position;
  const fingerprint = createHash("sha256").update(JSON.stringify(page.identity)).digest("base64url");
  if (start && (expected !== fingerprint || start >= page.rows.length)) {
    throw new Error("The inventory page changed. Restart the listing without a cursor.");
  }
  const end = page.end ?? page.rows.length;
  const next = page.next && (page.next.startsWith(prefix(page.tool)) || sanitize(page.next) !== page.next)
    ? encode(page.tool, [page.next, 0, ""]) : page.next;
  const result = (until: number, compact = false) => {
    const cursor = until < page.rows.length ? encode(page.tool, [upstream, until, fingerprint]) : next;
    const rows = page.rows.slice(start, until).flatMap(row => row ? [compact ? row.compact : row] : []);
    const { structured, text } = page.render(rows, Boolean(cursor), until - start);
    return {
      text: cursor ? "nextCursor=" + JSON.stringify(cursor) + "\n" + text : text,
      structured: { ...structured, ...(cursor ? { nextCursor: cursor } : {}) },
    };
  };
  const fits = (value: ReturnType<typeof result>) => fitsStructuredResponse(value.structured, page.maxBytes) &&
    Buffer.byteLength(sanitize(value.text)) <= page.maxBytes;
  const whole = result(end);
  if (fits(whole)) return whole;

  // The last visible row can be wider than the entire budget. Its compact form
  // still carries identity, and indicates precisely which row needs a detail read.
  let low = start + 1, high = end - 1;
  let best: ReturnType<typeof result> | undefined;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const candidate = result(mid);
    if (fits(candidate)) { best = candidate; low = mid + 1; }
    else high = mid - 1;
  }
  if (best) return best;
  if (start < end) {
    const one = result(start + 1, true);
    if (fits(one)) return one;
  }
  throw new Error("Increase maxResponseBytes and retry the same cursor to fit the row identity and continuation.");
}
