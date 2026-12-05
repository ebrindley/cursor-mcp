/**
 * File transfer between this host and one existing VM, carried over the same PTY exec path as `execute`.
 *
 * Why it looks the way it does:
 * - Each command is capped at MAX_COMMAND_BYTES of source, so a file moves in small chunks, one command each.
 * - An uncertain command may or may not have run. Upload chunks are therefore positioned writes into a `.part` file
 *   (never appends), so a resent chunk rewrites the same bytes at the same offset and cannot duplicate or shift data.
 * - Each command is its own PTY and the gateway can move between machines. The machine observed by the first command
 *   is pinned for every later one; a change stops the transfer and reports what was done.
 * - Results carry counts, digests and a machine fingerprint, never payload bytes, raw machine identity or local paths.
 */
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, realpath, unlink } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { EXPORT_ID, publish, writeFully } from './export-store.js';
import { PolicyError } from './errors.js';
import { terminalCost } from './terminal-output.js';
import { MAX_COMMAND_BYTES, type PinnedRun } from './terminal.js';
import { readTrustedFile } from './trusted-folder.js';
import type { WaitScope } from './wait.js';

/** Per-file cap for either direction. */
export const MAX_TRANSFER_BYTES = 1024 * 1024;
/** Raw bytes per upload command; about 10.9 KB of base64, well inside MAX_COMMAND_BYTES with the wrapper. */
export const UPLOAD_CHUNK_BYTES = 8192;
/** Raw bytes per download command; its base64 output stays well under the 64 KiB a command retains. */
export const DOWNLOAD_CHUNK_BYTES = 24576;
/** Attempts per chunk, including the first. */
const CHUNK_ATTEMPTS = 3;
const CHUNK_TIMEOUT_MS = 20000;
const STEP_TIMEOUT_MS = 30000;
/** Ceiling on one whole transfer call. */
export const MAX_TRANSFER_MS = 10 * 60 * 1000;
const LOCAL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export interface TransferEnv {
  runner: { runPinned(command: string, timeoutMs: number, expectedFingerprint: string | undefined, scope: WaitScope): Promise<PinnedRun> };
  scope: WaitScope;
  agentId: string;
  progress?: (message: string) => void;
}

const sha256 = (data: Uint8Array | string) => createHash('sha256').update(data).digest('hex');
const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
const chunkCount = (size: number, chunk: number) => Math.ceil(size / chunk);

function remotePathProblem(path: string): string | undefined {
  // eslint-disable-next-line no-control-regex
  if (!path.startsWith('/') || Buffer.byteLength(path) > 1024 || /[\x00-\x1f\x7f]/.test(path)) return 'remote_path_invalid';
  const name = path.slice(path.lastIndexOf('/') + 1);
  if (!name || name === '.' || name === '..' || Buffer.byteLength(name) > 200) return 'remote_path_invalid';
  return undefined;
}

type Step =
  | { ok: true; fields: string[] }
  | { ok: false; reason: string; /** The command may have taken effect. */ uncertain: boolean; /** Nothing more can safely be sent. */ halt: boolean };

/** Runs commands one at a time on the machine the first one reached. */
class Pinned {
  /** `machineFingerprint` of the machine the first command reached; later commands are refused before submission elsewhere. */
  fingerprint: string | undefined;
  constructor(private readonly env: TransferEnv) {}

  async run(command: string, timeoutMs: number): Promise<Step> {
    if (Buffer.byteLength(command) > MAX_COMMAND_BYTES) return { ok: false, reason: 'command_too_large', uncertain: false, halt: true };
    const run = await this.env.runner.runPinned(command, timeoutMs, this.fingerprint, this.env.scope);
    if (!run.admitted) return { ok: false, reason: `terminal_${run.refusal}`, uncertain: false, halt: true };
    if (!run.finished) return { ok: false, reason: run.stopped === 'deadline' ? 'deadline' : 'cancelled', uncertain: true, halt: true };
    const uncertain = run.commandOutcome !== 'not_submitted';
    // An unsettled cleanup may leave this command's process alive, so a resend could race it.
    const halt = !run.settled;
    if (run.machineFingerprint !== undefined && this.fingerprint === undefined) this.fingerprint = run.machineFingerprint;
    // The change surfaces as the fingerprint refusal before submission, or only later as a lost stream whose cleanup found another machine.
    if (run.reason === 'machine_mismatch' || run.reason === 'machine_changed' || run.cleanup === 'machine_changed' ||
      (run.machineFingerprint !== undefined && run.machineFingerprint !== this.fingerprint))
      return { ok: false, reason: 'machine_changed', uncertain, halt: true };
    if (this.fingerprint === undefined) return { ok: false, reason: 'machine_unobserved', uncertain, halt: true };
    const marker = run.text.split('\n').reverse().find(line => line.startsWith('XFER '));
    if (run.exitCode === 0 && marker && !run.outputReadFailed && !run.outputTruncated && run.settled)
      return { ok: true, fields: marker.slice(5).trim().split(' ') };
    return { ok: false, reason: run.reason ?? (run.exitCode ? 'command_failed' : 'no_confirmation'), uncertain, halt };
  }
}

/** Counters shared by both directions. */
class Report {
  readonly started = performance.now();
  confirmed = 0;
  resent = 0;
  readonly steps: string[] = [];
  constructor(private readonly operation: string, private readonly pinned: Pinned, private readonly base: Record<string, unknown>,
    private readonly total: number, private readonly chunkBytes: number) {}
  result(status: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
    return { status, operation: this.operation, ...this.base, machine: this.pinned.fingerprint ?? null,
      chunkBytes: this.chunkBytes, chunksTotal: this.total, chunksConfirmed: this.confirmed, chunksResent: this.resent,
      stepsCompleted: this.steps, durationMs: Math.round(performance.now() - this.started), ...extra };
  }
  /** Before any VM or local change: nothing to undo. */
  refused(reason: string, extra: Record<string, unknown> = {}) { return this.result('refused', { reason, ...extra }); }
  /** After a change may have been made: names what was done. */
  unfinished(reason: string, extra: Record<string, unknown> = {}) { return this.result('unfinished', { reason, ...extra }); }
}

/** Resend one chunk until it is confirmed or a failure no resend can fix. */
async function confirmedChunk(pinned: Pinned, report: Report, command: string, expect: (fields: string[]) => 'ok' | 'bad'):
  Promise<{ ok: true; fields: string[] } | { ok: false; reason: string }> {
  let last = 'chunk_failed';
  for (let attempt = 1; attempt <= CHUNK_ATTEMPTS; attempt++) {
    if (attempt > 1) report.resent++;
    const step = await pinned.run(command, CHUNK_TIMEOUT_MS);
    if (step.ok) {
      if (expect(step.fields) === 'ok') return { ok: true, fields: step.fields };
      last = 'chunk_verification_failed';
    } else {
      last = step.reason;
      if (step.halt) return { ok: false, reason: last };
    }
  }
  return { ok: false, reason: last };
}

export interface PutArgs { inputRoot: string | undefined; localPath: string; remotePath: string; overwrite: boolean }

export async function putFile(env: TransferEnv, args: PutArgs): Promise<Record<string, unknown>> {
  const pinned = new Pinned(env);
  const base = { remotePath: args.remotePath, overwrite: args.overwrite };
  const early = (reason: string, extra: Record<string, unknown> = {}) =>
    new Report('put_file', pinned, base, 0, UPLOAD_CHUNK_BYTES).refused(reason, extra);
  if (args.inputRoot === undefined) return early('input_root_not_configured');
  const problem = remotePathProblem(args.remotePath);
  if (problem) return early(problem);
  let bytes: Buffer;
  try {
    const read = await readTrustedFile(args.inputRoot, args.localPath, MAX_TRANSFER_BYTES, env.scope);
    if (read.kind === 'tooLarge') return early('local_file_too_large', { maxBytes: MAX_TRANSFER_BYTES });
    if (read.kind !== 'ok') return early(read.kind === 'absent' ? 'local_file_absent' : read.kind === 'outside' ? 'local_path_outside_input_root' : 'local_not_a_file');
    bytes = read.bytes;
  } catch { return early('local_read_failed'); }

  const digest = sha256(bytes);
  const total = chunkCount(bytes.length, UPLOAD_CHUNK_BYTES);
  // Private to this transfer: another upload to the same path stages elsewhere, so neither can clobber the other's file.
  const part = `${args.remotePath}.cursor-mcp-${randomUUID().replaceAll('-', '').slice(0, 16)}.part`;
  const report = new Report('put_file', pinned, { ...base, bytes: bytes.length, sha256: digest }, total, UPLOAD_CHUNK_BYTES);
  const dest = quote(args.remotePath), partQ = quote(part);

  // Step 1 observes the machine. It refuses before touching anything when the destination is unusable.
  const pre = await pinned.run([
    `D=${dest}; P=${partQ}; OW=${args.overwrite ? 1 : 0}; DIR=${quote(posix.dirname(args.remotePath))}`,
    `command -v sha256sum >/dev/null 2>&1 && command -v base64 >/dev/null 2>&1 || { echo "XFER pre tool_missing"; exit 0; }`,
    // mv -T renames onto exactly the destination path; without it a directory that appears there would receive the file.
    `mv --version 2>/dev/null | grep -q 'GNU coreutils' || { echo "XFER pre tool_missing"; exit 0; }`,
    `[ -d "$DIR" ] || { echo "XFER pre directory_missing"; exit 0; }`,
    `[ -w "$DIR" ] || { echo "XFER pre directory_not_writable"; exit 0; }`,
    `[ -d "$D" ] && { echo "XFER pre destination_is_directory"; exit 0; }`,
    `if { [ -e "$D" ] || [ -L "$D" ]; } && [ "$OW" != 1 ]; then echo "XFER pre destination_exists"; exit 0; fi`,
    `(set -C; : > "$P") && echo "XFER pre ready" || echo "XFER pre part_failed"`,
  ].join('\n'), STEP_TIMEOUT_MS);
  if (!pre.ok) return pre.uncertain ? report.unfinished(pre.reason, { partPath: part, partMayExist: true }) : report.refused(pre.reason);
  if (pre.fields[1] !== 'ready') return report.refused(pre.fields[1] ?? 'preflight_failed');
  report.steps.push('preflight');

  for (let index = 0; index < total; index++) {
    const offset = index * UPLOAD_CHUNK_BYTES;
    const data = bytes.subarray(offset, offset + UPLOAD_CHUNK_BYTES);
    const command = [
      `P=${partQ}`,
      `printf '%s' '${data.toString('base64')}' | base64 -d | dd of="$P" bs=1 seek=${offset} conv=notrunc 2>/dev/null || { echo "XFER chunk ${index} write_failed"; exit 0; }`,
      `h=$(dd if="$P" bs=1 skip=${offset} count=${data.length} 2>/dev/null | sha256sum | cut -d' ' -f1)`,
      `if [ "$h" = '${sha256(data)}' ]; then echo "XFER chunk ${index} ok"; else echo "XFER chunk ${index} bad"; fi`,
    ].join('\n');
    if (env.scope.stopReason()) return report.unfinished(env.scope.stopReason() === 'deadline' ? 'deadline' : 'cancelled', { partPath: part });
    const sent = await confirmedChunk(pinned, report, command, fields => fields[0] === 'chunk' && fields[1] === String(index) && fields[2] === 'ok' ? 'ok' : 'bad');
    if (!sent.ok) return report.unfinished(sent.reason, { partPath: part, failedChunk: index });
    report.confirmed++;
    env.progress?.(`uploaded ${report.confirmed}/${total} chunks`);
  }
  report.steps.push('chunks');

  const verify = await pinned.run([
    `P=${partQ}`,
    `[ -f "$P" ] || { echo "XFER verify missing"; exit 0; }`,
    `n=$(wc -c < "$P" | tr -d ' '); h=$(sha256sum < "$P" | cut -d' ' -f1); echo "XFER verify $n $h"`,
  ].join('\n'), STEP_TIMEOUT_MS);
  if (!verify.ok) return report.unfinished(verify.reason, { partPath: part });
  if (verify.fields[1] !== String(bytes.length) || verify.fields[2] !== digest)
    return report.unfinished('digest_mismatch', { partPath: part, remoteBytes: Number(verify.fields[1]) || null });
  report.steps.push('verify');

  const rename = await pinned.run([
    `D=${dest}; P=${partQ}`,
    // Size and digest are re-checked here, in the command that renames, so nothing can change the part between check and move.
    `[ -f "$P" ] || { echo "XFER mv part_missing"; exit 0; }`,
    `n=$(wc -c < "$P" | tr -d ' '); h=$(sha256sum < "$P" | cut -d' ' -f1)`,
    `[ "$n" = '${bytes.length}' ] && [ "$h" = '${digest}' ] || { echo "XFER mv part_digest_mismatch"; exit 0; }`,
    `mv ${args.overwrite ? '-f' : '-n'} -T -- "$P" "$D" || { if [ -d "$D" ]; then echo "XFER mv destination_is_directory"; else echo "XFER mv failed"; fi; exit 0; }`,
    ...(args.overwrite ? [] : [`[ -e "$P" ] && { echo "XFER mv destination_exists"; exit 0; }`]),
    `h=$(sha256sum < "$D" | cut -d' ' -f1); echo "XFER mv done $h"`,
  ].join('\n'), STEP_TIMEOUT_MS);
  if (rename.ok) {
    if (rename.fields[1] === 'done') {
      if (rename.fields[2] !== digest) return report.unfinished('destination_digest_mismatch');
      report.steps.push('rename');
      return report.result('transferred', { destinationVerified: true });
    }
    return report.unfinished(`rename_${rename.fields[1] ?? 'failed'}`, { partPath: part });
  }
  // A refused connect never ran the rename; a lost one may have. An unsettled command may still be running it.
  if (rename.reason === 'machine_changed' || rename.halt) return report.unfinished(rename.reason, { partPath: part, renameMayHaveRun: rename.uncertain });
  // The rename may have happened; the destination's own digest decides, not the missing acknowledgement.
  const check = await pinned.run([
    `D=${dest}; P=${partQ}`,
    `if [ -f "$D" ]; then h=$(sha256sum < "$D" | cut -d' ' -f1); else h=absent; fi`,
    `if [ -e "$P" ]; then p=present; else p=gone; fi; echo "XFER dest $h $p"`,
  ].join('\n'), STEP_TIMEOUT_MS);
  if (check.ok && check.fields[1] === digest && check.fields[2] === 'gone') {
    report.steps.push('rename');
    return report.result('transferred', { destinationVerified: true, finalStepWasUncertain: true });
  }
  if (!check.ok && check.reason === 'machine_changed') return report.unfinished('machine_changed', { partPath: part, renameMayHaveRun: true, destinationChecked: false });
  return report.unfinished('rename_unconfirmed', { partPath: part, renameMayHaveRun: true, destinationChecked: check.ok });
}

export interface GetArgs { exportRoot: string | undefined; remotePath: string; localName?: string }

export async function getFile(env: TransferEnv, args: GetArgs): Promise<Record<string, unknown>> {
  const pinned = new Pinned(env);
  const base = { remotePath: args.remotePath };
  const early = (reason: string, extra: Record<string, unknown> = {}) =>
    new Report('get_file', pinned, base, 0, DOWNLOAD_CHUNK_BYTES).refused(reason, extra);
  if (args.exportRoot === undefined) return early('export_root_not_configured');
  const problem = remotePathProblem(args.remotePath);
  if (problem) return early(problem);
  const name = args.localName ?? args.remotePath.slice(args.remotePath.lastIndexOf('/') + 1);
  if (!LOCAL_NAME.test(name) || name.endsWith('.partial')) return early('local_name_invalid');
  if (!EXPORT_ID.test(env.agentId)) return early('agent_id_invalid');
  const target = await prepareLocal(args.exportRoot, env.agentId, name);
  if ('refusal' in target) return early(target.refusal);

  const file = quote(args.remotePath);
  const pre = await pinned.run([
    `F=${file}`,
    `command -v sha256sum >/dev/null 2>&1 && command -v base64 >/dev/null 2>&1 || { echo "XFER pre tool_missing"; exit 0; }`,
    `[ -e "$F" ] || { echo "XFER pre remote_file_absent"; exit 0; }`,
    `[ -f "$F" ] || { echo "XFER pre remote_not_a_file"; exit 0; }`,
    `[ -r "$F" ] || { echo "XFER pre remote_not_readable"; exit 0; }`,
    `n=$(wc -c < "$F" | tr -d ' ')`,
    `[ "$n" -le ${MAX_TRANSFER_BYTES} ] || { echo "XFER pre remote_file_too_large $n"; exit 0; }`,
    `h=$(sha256sum < "$F" | cut -d' ' -f1); echo "XFER pre ok $n $h"`,
  ].join('\n'), STEP_TIMEOUT_MS);
  if (!pre.ok) return new Report('get_file', pinned, base, 0, DOWNLOAD_CHUNK_BYTES).unfinished(pre.reason);
  if (pre.fields[1] !== 'ok') return early(pre.fields[1] ?? 'preflight_failed', pre.fields[1] === 'remote_file_too_large' ? { maxBytes: MAX_TRANSFER_BYTES } : {});
  const size = Number(pre.fields[2]), digest = pre.fields[3] ?? '';
  if (!Number.isSafeInteger(size) || size < 0 || size > MAX_TRANSFER_BYTES || !/^[0-9a-f]{64}$/.test(digest)) return early('preflight_invalid');

  const total = chunkCount(size, DOWNLOAD_CHUNK_BYTES);
  const report = new Report('get_file', pinned, { ...base, bytes: size, sha256: digest }, total, DOWNLOAD_CHUNK_BYTES);
  report.steps.push('preflight');
  const parts: Buffer[] = [];
  for (let index = 0; index < total; index++) {
    const expected = Math.min(DOWNLOAD_CHUNK_BYTES, size - index * DOWNLOAD_CHUNK_BYTES);
    // Reads change nothing on the VM, so a resend after any uncertain attempt is always safe.
    const command = [
      `F=${file}`,
      `printf 'XFER data ${index} '`,
      `dd if="$F" bs=${DOWNLOAD_CHUNK_BYTES} skip=${index} count=1 2>/dev/null | base64 | tr -d '\\n\\r'`,
      `printf '\\n'`,
    ].join('\n');
    if (env.scope.stopReason()) return report.unfinished(env.scope.stopReason() === 'deadline' ? 'deadline' : 'cancelled');
    let decoded: Buffer | undefined;
    const got = await confirmedChunk(pinned, report, command, fields => {
      const text = fields[2] ?? '';
      if (fields[0] !== 'data' || fields[1] !== String(index) || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(text)) return 'bad';
      const bytes = Buffer.from(text, 'base64');
      if (bytes.length !== expected) return 'bad';
      decoded = bytes; return 'ok';
    });
    if (!got.ok || !decoded) return report.unfinished(got.ok ? 'chunk_failed' : got.reason, { failedChunk: index });
    parts.push(decoded);
    report.confirmed++;
    env.progress?.(`downloaded ${report.confirmed}/${total} chunks`);
  }
  report.steps.push('chunks');
  const bytes = Buffer.concat(parts);
  if (bytes.length !== size || sha256(bytes) !== digest) return report.unfinished('digest_mismatch');
  report.steps.push('verify');
  const written = await writeLocalFile(target.final, bytes, { stop: () => env.scope.stopReason(), valid: target.valid });
  if (written) return report.unfinished(written);
  report.steps.push('write');
  return report.result('transferred', { localFile: `${env.agentId}/files/${name}`, localDigestVerified: true });
}

export interface LocalGuard {
  /** A stop reason once the call was cancelled or ran out of time. */
  stop: () => string | undefined;
  /** Whether the export directories still are the real ones under the root. */
  valid: () => Promise<boolean>;
}

/** An existing directory that is not a symlink and resolves to itself. */
async function realDirectory(path: string): Promise<boolean> {
  const info = await lstat(path).catch(() => undefined);
  return info?.isDirectory() === true && await realpath(path).catch(() => undefined) === path;
}

/** One directory level, created only when absent. mkdir never follows a symlink, so a planted link surfaces as EEXIST. */
async function ensureDirectory(path: string): Promise<boolean> {
  if (!await lstat(path).catch(() => undefined)) {
    await mkdir(path, { mode: 0o700 }).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; });
  }
  return realDirectory(path);
}

/** `<root>/<agentId>/files/`, each level checked before anything is created under it, and the target must not exist. */
async function prepareLocal(root: string, agentId: string, name: string):
  Promise<{ refusal: string } | { final: string; valid: () => Promise<boolean> }> {
  try {
    await mkdir(root, { recursive: true, mode: 0o700 });
    const realRoot = await realpath(root);
    const agentDir = join(realRoot, agentId), filesDir = join(agentDir, 'files');
    if (!await ensureDirectory(agentDir) || !await ensureDirectory(filesDir)) return { refusal: 'export_directory_unsafe' };
    const final = join(filesDir, name);
    if (await lstat(final).then(() => true, () => false)) return { refusal: 'local_file_exists' };
    const valid = async () => await realpath(root).catch(() => undefined) === realRoot && await realDirectory(agentDir) && await realDirectory(filesDir);
    return { final, valid };
  } catch { return { refusal: 'export_root_unavailable' }; }
}

/**
 * Never replaces an existing file: written to a private partial, then published with a non-replacing link.
 * The guard is consulted before the partial is opened and again before the link, so a cancelled call or a swapped
 * directory publishes nothing. An unsafe directory also keeps the cleanup away from whatever the path now resolves to.
 */
export async function writeLocalFile(final: string, bytes: Buffer, guard: LocalGuard): Promise<string | undefined> {
  const partial = `${final}.partial`;
  const refuse = async (): Promise<string | undefined> => {
    const stopped = guard.stop();
    if (stopped !== undefined) return stopped === 'deadline' ? 'deadline' : 'cancelled';
    return await guard.valid() ? undefined : 'export_directory_unsafe';
  };
  const early = await refuse();
  if (early) return early;
  let handle;
  try { handle = await open(partial, 'wx', 0o600); }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'EEXIST' ? 'local_partial_exists' : 'local_write_failed'; }
  const discard = async () => { if (await guard.valid()) await unlink(partial).catch(() => {}); };
  try {
    await writeFully(handle, bytes);
    await handle.close(); handle = undefined;
    const late = await refuse();
    if (late) { await discard(); return late; }
    await publish(partial, final);
    return undefined;
  } catch (error) {
    await handle?.close().catch(() => {});
    await discard();
    return error instanceof PolicyError ? 'local_file_exists' : 'local_write_failed';
  }
}

/**
 * Make a transfer result fit the response budget without losing what recovery needs. The optional `hint` goes first.
 * The echoed destination path is the only long field the caller already knows, so it is shortened next and then
 * dropped; `partPath` follows only when it alone cannot fit, leaving `partId` (the staging name is
 * `<destination>.cursor-mcp-<partId>.part`).
 */
export function fitTransferResult(full: Record<string, unknown>, maxBytes: number): Record<string, unknown> {
  if (terminalCost(full) <= maxBytes) return full;
  const { hint: _hint, ...result } = full;
  if (terminalCost(result) <= maxBytes) return result;
  let fit = result;
  if (typeof result.remotePath === 'string') {
    const points = [...result.remotePath];
    const shortened = (kept: number) => ({ ...result, remotePath: `${points.slice(0, kept).join('')}...`, remotePathTruncated: true });
    let low = 0, high = points.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (terminalCost(shortened(mid)) <= maxBytes) low = mid; else high = mid - 1;
    }
    const { remotePath: _echo, ...without } = result;
    fit = low > 0 && terminalCost(shortened(low)) <= maxBytes ? shortened(low) : { ...without, remotePathOmitted: true };
  }
  if (terminalCost(fit) > maxBytes && typeof fit.partPath === 'string') {
    const { partPath, ...rest } = fit;
    const id = /\.cursor-mcp-([0-9a-f]{16})\.part$/.exec(partPath)?.[1];
    fit = { ...rest, partPathOmitted: true, ...(id ? { partId: id } : {}) };
  }
  return fit;
}
