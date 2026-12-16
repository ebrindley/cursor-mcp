import { createHash } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { sanitizeDeep, structuredCost } from './tools/result.js';

/** Requested Unicode code points; retained output and response budgets stay byte-based. */
export const MAX_OUTPUT_CODE_POINTS = 16384;

/** Longest wait a terminal execute may request. Execute may first spend up to 30 s on the machine check, so this stays
 *  within each layer's 45 s request budget. */
export const MAX_TERMINAL_WAIT_MS = 10000;

/** Longest wait a terminal read may request. Read does no work before its wait, so it can use most of the 45 s budget. */
export const MAX_TERMINAL_READ_WAIT_MS = 40000;

/** Share of a command's retained bytes kept from the start; the rest is the most recent output. */
const HEAD_SHARE = 0.25;

/** One page of retained command output. `offset` is where the text actually starts. */
export interface OutputPage { text: string; offset: number; skipped: number }

/**
 * Retains the first and the most recent bytes of a command's output. Offsets count Unicode code points of the whole
 * stream: head [0, headLength), then the evicted gap, then the tail, so a page that starts inside the gap begins at the
 * tail's first point and reports the skipped count. Head and tail are contiguous (no gap) until the tail first evicts.
 */
export class HeadTailOutput {
  private readonly decoder = new StringDecoder('utf8');
  private readonly headBytes: number;
  private readonly tailBytes: number;
  /** Everything received, until it first exceeds the combined budget; then only the head. */
  private head = '';
  private headPoints = 0;
  private headUsed = 0;
  private split = false;
  private tail = '';
  private tailUsed = 0;
  private tailPoints = 0;
  /** Code points evicted from between head and tail. */
  gap = 0;

  constructor(private readonly maxBytes: number) {
    this.headBytes = Math.floor(maxBytes * HEAD_SHARE);
    this.tailBytes = maxBytes - this.headBytes;
  }

  get length() { return this.headPoints + this.gap + this.tailPoints; }
  /** Offset where the gap starts, or null while nothing has been evicted. */
  get gapStart() { return this.gap > 0 ? this.headPoints : null; }
  /** Offset of the tail's first retained code point. */
  get tailStart() { return this.headPoints + this.gap; }

  write(bytes: Buffer) { this.append(this.decoder.write(bytes)); }
  /** Flush a trailing partial character once the stream is over. */
  end() { this.append(this.decoder.end()); }

  private append(text: string) {
    if (!text) return;
    if (!this.split) {
      const size = Buffer.byteLength(text);
      // Output within the combined budget stays one contiguous stream, so no character is lost at a window edge.
      if (this.headUsed + size <= this.maxBytes) {
        this.head += text; this.headUsed += size; this.headPoints += [...text].length;
        return;
      }
      this.split = true;
      const all = this.head + text;
      let used = 0, taken = 0;
      for (const point of all) {
        const bytes = Buffer.byteLength(point);
        if (used + bytes > this.headBytes) break;
        used += bytes; taken += point.length;
      }
      this.head = all.slice(0, taken); this.headUsed = used; this.headPoints = [...this.head].length;
      text = all.slice(taken);
    }
    this.tail += text; this.tailUsed += Buffer.byteLength(text); this.tailPoints += [...text].length;
    if (this.tailUsed <= this.tailBytes) return;
    // Evict from the front, paying only for what is dropped.
    let cut = 0, dropped = 0, bytes = 0;
    for (const point of this.tail) {
      if (this.tailUsed - bytes <= this.tailBytes) break;
      bytes += Buffer.byteLength(point); cut += point.length; dropped++;
    }
    this.tail = this.tail.slice(cut); this.tailUsed -= bytes; this.tailPoints -= dropped; this.gap += dropped;
  }

  page(offset: number, limit: number): OutputPage {
    const tailStart = this.headPoints + this.gap;
    if (this.gap === 0) return { text: [...this.head + this.tail].slice(offset, offset + limit).join(''), offset, skipped: 0 };
    // A page never spans the gap: it stops at the head's end, and the next read steps over it.
    if (offset < this.headPoints) return { text: [...this.head].slice(offset, Math.min(offset + limit, this.headPoints)).join(''), offset, skipped: 0 };
    const actual = Math.max(offset, tailStart);
    return { text: [...this.tail].slice(actual - tailStart, actual - tailStart + limit).join(''), offset: actual, skipped: actual - offset };
  }
}

/** Opaque, stable label for a machine ID; the ID itself is never reported. */
export function machineFingerprint(machineId: string): string {
  return createHash('sha256').update(`cursor-terminal-machine:${machineId}`).digest('hex').slice(0, 16);
}

/** The same sanitized JSON representation is used for fitting and the text-only client view. */
export function terminalText(result: Record<string, unknown>): string {
  const { hint, output, ...metadata } = result;
  const ordered = { ...metadata, ...(Object.hasOwn(result, 'hint') ? { hint } : {}),
    ...(Object.hasOwn(result, 'output') ? { output } : {}) };
  // Sanitize nested strings before JSON escaping, using the structured renderer's rules.
  return JSON.stringify(sanitizeDeep(ordered, Number.MAX_SAFE_INTEGER).value);
}

/** Both result representations must fit before a page advances its cursor. */
export function terminalCost(result: Record<string, unknown>): number {
  return Math.max(structuredCost(sanitizeDeep(result, Number.MAX_SAFE_INTEGER).value),
    Buffer.byteLength(terminalText(result), 'utf8'));
}

/** Fit the raw page and its cursor together, before the shared result envelope. */
export function fitTerminalPage(result: Record<string, unknown>, maxBytes: number): Record<string, unknown> {
  if (typeof result.output !== 'string' || typeof result.outputOffset !== 'number') return result;
  const points = [...result.output];
  const page = (count: number) => ({ ...result, outputNextOffset: result.outputOffset as number + count,
    output: points.slice(0, count).join('') });
  if (terminalCost(page(0)) > maxBytes) return { status: 'response_budget_too_small' };
  let low = 0, high = points.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (terminalCost(page(mid)) <= maxBytes) low = mid; else high = mid - 1;
  }
  return page(low);
}
