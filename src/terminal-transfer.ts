import { hashTool, moveTool, decodeTool, uploadTools } from "./transfer-tools.js";
/**
 * File transfer between this host and one existing VM, carried over the same PTY exec path as `execute`.
 *
 * Why it looks the way it does:
 * - Each command is capped at MAX_COMMAND_BYTES of source, so a file moves in small chunks, one command each.
 * - An uncertain command may or may not have run. Upload chunks are therefore positioned writes into a `.part` file
 *   (never appends), so a resent chunk rewrites the same bytes at the same offset and cannot duplicate or shift data.
 * - Each command is its own PTY and the gateway can move between machines. The machine observed by the first command
 *   is pinned for every later one; a change stops the transfer and reports what was done.
 * - Results carry counts, digests and a machine fingerprint, never payload bytes or raw machine identity. They do carry
 *   the local destination of a download, which the caller chose or defaulted to and needs because a collision renames it.
 * - Where files come from and land is settled by `FileSettings` (limits, roots, defaults), never read from the policy here.
 * - A folder is many files moved with the same two primitives (`downloadRemote`, `uploadRemote`), staged beside its
 *   destination and published by one rename; see folder-transfer.ts. Only the per-file protocol lives here.
 */
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, realpath, stat, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { publish, writeFully } from './export-store.js';
import { PolicyError } from './errors.js';
import { getFolder, putFolder } from './folder-transfer.js';
import type { FileSettings } from './file-settings.js';
import { DIRECT_MAX_BYTES, type DirectRead } from './direct-download.js';
import { ReadFailure } from './cursor-rpc.js';
import { markDownloaded, secretPathReason } from './local-dirs.js';
import { terminalCost } from './terminal-output.js';
import { MAX_COMMAND_BYTES, type PinnedRun } from './terminal.js';
import { readTrustedFile } from './trusted-folder.js';
import type { WaitScope } from './wait.js';

/** Raw bytes per upload command; about 10.9 KB of base64, well inside MAX_COMMAND_BYTES with the wrapper. */
export const UPLOAD_CHUNK_BYTES = 8192;
/** Raw bytes per download command; its base64 output stays well under the 64 KiB a command retains. */
export const DOWNLOAD_CHUNK_BYTES = 24576;
/** Attempts per chunk, including the first. */
const CHUNK_ATTEMPTS = 3;
const CHUNK_TIMEOUT_MS = 20000;
export const STEP_TIMEOUT_MS = 30000;
/** Highest " (n)" suffix tried when a download's name is taken. */
const MAX_RENAMES = 999;

export interface TransferEnv {
  runner: { runPinned(command: string, timeoutMs: number, expectedFingerprint: string | undefined, scope: WaitScope): Promise<PinnedRun> };
  scope: WaitScope;
  agentId: string;
  progress?: (message: string) => void;
}

/**
 * Cursor's gateway can report a command's exit before it has read the command's last output from the PTY, and that
 * tail is then lost: measured at 6 of 20 download chunks (about 32 KB of output each), 0 of 20 with a 0.3 s pause
 * before exit. Download chunk commands, the only ones with large output, end with that pause; they change nothing,
 * and the other steps print one short line whose loss the uncertain-step handling already covers. Mutable only so
 * the test fixtures, whose simulated VM has no such race, can skip the wait.
 */
export const TRANSFER_TUNING = { flushSeconds: 0.3 };

export const sha256 = (data: Uint8Array | string) => createHash('sha256').update(data).digest('hex');
export const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
const chunkCount = (size: number, chunk: number) => Math.ceil(size / chunk);

// eslint-disable-next-line no-control-regex
const unsafeRemoteChars = (path: string) => Buffer.byteLength(path) > 1024 || /[\x00-\x1f\x7f]/.test(path);

export function remotePathProblem(path: string): string | undefined {
  if (!path.startsWith('/') || unsafeRemoteChars(path)) return 'remote_path_invalid';
  const name = path.slice(path.lastIndexOf('/') + 1);
  if (!name || name === '.' || name === '..' || Buffer.byteLength(name) > 200) return 'remote_path_invalid';
  return undefined;
}

export type Step =
  | { ok: true; fields: string[] }
  | { ok: false; reason: string; /** The command may have taken effect. */ uncertain: boolean; /** Nothing more can safely be sent. */ halt: boolean };

/** Runs commands one at a time on the machine the first one reached. */
export class Pinned {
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
export class Report {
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
  Promise<{ ok: true; fields: string[] } | { ok: false; reason: string; uncertain: boolean }> {
  let last = 'chunk_failed', uncertain = false;
  for (let attempt = 1; attempt <= CHUNK_ATTEMPTS; attempt++) {
    if (attempt > 1) report.resent++;
    const step = await pinned.run(command, CHUNK_TIMEOUT_MS);
    if (step.ok) {
      if (expect(step.fields) === 'ok') return { ok: true, fields: step.fields };
      last = 'chunk_verification_failed';
    } else {
      last = step.reason; uncertain ||= step.uncertain;
      if (step.halt) return { ok: false, reason: last, uncertain };
    }
  }
  return { ok: false, reason: last, uncertain };
}

/** Whole path components: equal, or below. A sibling such as `/x/Downloads-evil` is not inside `/x/Downloads`. */
export function within(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** The first of `roots` whose real path contains `realPath`, as that real path. */
export async function containingRoot(roots: readonly string[], realPath: string): Promise<string | undefined> {
  for (const root of roots) {
    const real = await realpath(root).catch(() => undefined);
    if (real !== undefined && within(real, realPath)) return real;
  }
  return undefined;
}

export const trimSlash = (path: string) => path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path;
export const joinRemote = (dir: string, rel: string) => `${dir.endsWith('/') ? dir : `${dir}/`}${rel}`;

/**
 * Where a VM path points before the VM is asked: `abs` when it is already known, else `rel` against the VM user's home.
 * `dirIntent` marks a path the caller meant as a folder (omitted, `.`, or a trailing slash).
 */
export function remoteTarget(raw: string | undefined, remoteDir: string | undefined): { abs?: string; rel?: string; dirIntent: boolean } {
  // Joined, never normalized: collapsing `..` here would skip a symlink the VM follows before it.
  const home = (dirIntent: boolean) => remoteDir !== undefined ? { abs: trimSlash(remoteDir), dirIntent } : { rel: '', dirIntent };
  if (raw === undefined) return home(true);
  const dirIntent = raw.endsWith('/'), path = trimSlash(raw);
  if (raw.startsWith('/')) return { abs: path, dirIntent };
  if (path === '.' || path === './') return home(true);
  return remoteDir !== undefined ? { abs: joinRemote(remoteDir, path), dirIntent } : { rel: path, dirIntent };
}

type Probe = { ok: true; path: string; isDir: boolean } | { ok: false; reason: string; uncertain: boolean };

/**
 * One read-only command that settles a VM path: a relative one resolves against the VM user's home, and the answer says
 * whether the result already is a directory. The path comes back base64-encoded on the XFER line so spaces survive.
 */
export async function probeRemote(pinned: Pinned, target: { abs?: string; rel?: string }, remoteDir: string | undefined): Promise<Probe> {
  const step = await pinned.run([
    `ABS=${quote(target.abs ?? '')}; REL=${quote(target.rel ?? '')}; B=${quote(remoteDir ?? '')}`,
    `command -v base64 >/dev/null 2>&1 || { echo "XFER dest tool_missing"; exit 0; }`,
    `if [ -n "$ABS" ]; then P=$ABS; else`,
    `  [ -n "$B" ] || { B=\${HOME:-}; [ -n "$B" ] || B=$(cd ~ 2>/dev/null && pwd); }`,
    `  case "$B" in /*) ;; *) echo "XFER dest home_unknown"; exit 0;; esac`,
    `  if [ -n "$REL" ]; then P=\${B%/}/$REL; else P=$B; fi`,
    `fi`,
    `if [ -d "$P" ]; then d=dir; else d=file; fi`,
    `echo "XFER dest $(printf '%s' "$P" | base64 | tr -d '\\n\\r') $d"`,
  ].join('\n'), STEP_TIMEOUT_MS);
  if (!step.ok) return step;
  const encoded = step.fields[1] ?? '';
  if (encoded === '' || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded))
    return { ok: false, reason: encoded || 'probe_failed', uncertain: false };
  const path = trimSlash(Buffer.from(encoded, 'base64').toString('utf8'));
  return { ok: true, path, isDir: step.fields[2] === 'dir' };
}

/** Why a primitive stopped: the `kind`, `reason` and recovery fields a single-file result reports. */
export interface TransferFailure {
  kind: 'refused' | 'unfinished';
  reason: string;
  extra: Record<string, unknown>;
  /** A command that changes the VM may have run, so a caller must not clean up or resend blindly. */
  uncertain: boolean;
}

export interface PrimitiveOptions {
  /** Where the primitive records the steps it completes; folder copies leave it out. */
  steps?: string[];
  progress?: (done: number, total: number) => void;
}

/**
 * Download one remote regular file of known size and digest into memory. Reads change nothing on the VM, so every
 * chunk may be resent after any uncertain attempt. The bytes are returned only when they match `size` and `digest`.
 */
export async function downloadRemote(env: TransferEnv, pinned: Pinned, report: Report, remote: string, size: number, digest: string,
  options: PrimitiveOptions & { directRead?: DirectRead } = {}): Promise<{ ok: true; bytes: Buffer } | { ok: false; reason: string; extra: Record<string, unknown> }> {
  const file = quote(remote);
  const total = chunkCount(size, DOWNLOAD_CHUNK_BYTES);
  const parts: Buffer[] = [];
  if (options.directRead) {
    if (!pinned.fingerprint) return { ok: false, reason: 'machine_unobserved', extra: {} };
    try {
      parts.push(await options.directRead(remote, size, pinned.fingerprint));
    } catch (error) {
      const reason = env.scope.stopReason() ? (env.scope.stopReason() === 'deadline' ? 'deadline' : 'cancelled')
        : error instanceof ReadFailure ? error.reason : 'unavailable';
      return { ok: false, reason, extra: {} };
    }
  } else for (let index = 0; index < total; index++) {
    const expected = Math.min(DOWNLOAD_CHUNK_BYTES, size - index * DOWNLOAD_CHUNK_BYTES);
    const command = [
      `F=${file}`,
      `printf 'XFER data ${index} '`,
      `dd if="$F" bs=${DOWNLOAD_CHUNK_BYTES} skip=${index} count=1 2>/dev/null | head -c ${expected} | base64 | tr -d '\\n\\r'`,
      `printf '\\n'`,
      // Best effort: a sleep that takes only whole seconds falls back to one, and the pause never sets the exit status.
      `sleep ${TRANSFER_TUNING.flushSeconds} 2>/dev/null || sleep 1 2>/dev/null || :`,
    ].join('\n');
    const stopped = env.scope.stopReason();
    if (stopped) return { ok: false, reason: stopped === 'deadline' ? 'deadline' : 'cancelled', extra: {} };
    let decoded: Buffer | undefined;
    const got = await confirmedChunk(pinned, report, command, fields => {
      const text = fields[2] ?? '';
      if (fields[0] !== 'data' || fields[1] !== String(index) || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(text)) return 'bad';
      const bytes = Buffer.from(text, 'base64');
      if (bytes.length !== expected) return 'bad';
      decoded = bytes; return 'ok';
    });
    if (!got.ok || !decoded) return { ok: false, reason: got.ok ? 'chunk_failed' : got.reason, extra: { failedChunk: index } };
    parts.push(decoded);
    report.confirmed++;
    options.progress?.(index + 1, total);
  }
  options.steps?.push('chunks');
  const bytes = parts.length === 1 ? parts[0]! : Buffer.concat(parts);
  if (bytes.length !== size || sha256(bytes) !== digest) return { ok: false, reason: 'digest_mismatch', extra: {} };
  if (options.directRead) report.confirmed = 1;
  options.steps?.push('verify');
  return { ok: true, bytes };
}

/**
 * Upload one buffer to a remote path: positioned chunk writes into a private `.part`, whole-file verification, then a
 * rename that is re-checked in the same command. `part` must be unique to this call. A step that may have run is
 * reported `uncertain` and is never resent when it changes the VM.
 */
export async function uploadRemote(env: TransferEnv, pinned: Pinned, report: Report,
  one: { remotePath: string; part: string; bytes: Buffer; overwrite: boolean }, options: PrimitiveOptions = {}):
  Promise<{ ok: true; finalStepWasUncertain: boolean } | ({ ok: false } & TransferFailure)> {
  const { remotePath, part, bytes, overwrite } = one;
  const dest = quote(remotePath), partQ = quote(part);
  const digest = sha256(bytes);
  const total = chunkCount(bytes.length, UPLOAD_CHUNK_BYTES);
  const fail = (kind: TransferFailure['kind'], reason: string, extra: Record<string, unknown> = {}, uncertain = false) =>
    ({ ok: false as const, kind, reason, extra, uncertain });

  // Step 1 observes the machine. It refuses before touching anything when the destination is unusable.
  const pre = await pinned.run([
    `D=${dest}; P=${partQ}; OW=${overwrite ? 1 : 0}; DIR=${quote(posix.dirname(remotePath))}`,
    hashTool,
    `command -v xhash >/dev/null 2>&1 && command -v base64 >/dev/null 2>&1 || { echo "XFER pre tool_missing"; exit 0; }`,
    // mv -T renames onto exactly the destination path; without it a directory that appears there would receive the file.
    uploadTools,
    `[ -d "$DIR" ] || { echo "XFER pre directory_missing"; exit 0; }`,
    `[ -w "$DIR" ] || { echo "XFER pre directory_not_writable"; exit 0; }`,
    `[ -d "$D" ] && { echo "XFER pre destination_is_directory"; exit 0; }`,
    `if { [ -e "$D" ] || [ -L "$D" ]; } && [ "$OW" != 1 ]; then echo "XFER pre destination_exists"; exit 0; fi`,
    `(set -C; : > "$P") && echo "XFER pre ready" || echo "XFER pre part_failed"`,
  ].join('\n'), STEP_TIMEOUT_MS);
  if (!pre.ok) return pre.uncertain ? fail('unfinished', pre.reason, { partPath: part, partMayExist: true }, true) : fail('refused', pre.reason);
  if (pre.fields[1] !== 'ready') return fail('refused', pre.fields[1] ?? 'preflight_failed');
  options.steps?.push('preflight');

  for (let index = 0; index < total; index++) {
    const offset = index * UPLOAD_CHUNK_BYTES;
    const data = bytes.subarray(offset, offset + UPLOAD_CHUNK_BYTES);
    const command = [
      hashTool, decodeTool,
      `P=${partQ}`,
      `printf '%s' '${data.toString('base64')}' | xdecode | dd of="$P" bs=1 seek=${offset} conv=notrunc 2>/dev/null || { echo "XFER chunk ${index} write_failed"; exit 0; }`,
      `h=$(dd if="$P" bs=1 skip=${offset} count=${data.length} 2>/dev/null | xhash | cut -d' ' -f1)`,
      `if [ "$h" = '${sha256(data)}' ]; then echo "XFER chunk ${index} ok"; else echo "XFER chunk ${index} bad"; fi`,
    ].join('\n');
    const stopped = env.scope.stopReason();
    if (stopped) return fail('unfinished', stopped === 'deadline' ? 'deadline' : 'cancelled', { partPath: part });
    const sent = await confirmedChunk(pinned, report, command, fields => fields[0] === 'chunk' && fields[1] === String(index) && fields[2] === 'ok' ? 'ok' : 'bad');
    if (!sent.ok) return fail('unfinished', sent.reason, { partPath: part, failedChunk: index }, sent.uncertain);
    report.confirmed++;
    options.progress?.(report.confirmed, total);
  }
  options.steps?.push('chunks');

  const verify = await pinned.run([
    hashTool,
    `P=${partQ}`,
    `[ -f "$P" ] || { echo "XFER verify missing"; exit 0; }`,
    `n=$(wc -c < "$P" | tr -d ' '); h=$(xhash < "$P" | cut -d' ' -f1); echo "XFER verify $n $h"`,
  ].join('\n'), STEP_TIMEOUT_MS);
  if (!verify.ok) return fail('unfinished', verify.reason, { partPath: part }, verify.uncertain);
  if (verify.fields[1] !== String(bytes.length) || verify.fields[2] !== digest)
    return fail('unfinished', 'digest_mismatch', { partPath: part, remoteBytes: Number(verify.fields[1]) || null });
  options.steps?.push('verify');

  const rename = await pinned.run([
    hashTool, moveTool,
    `D=${dest}; P=${partQ}`,
    // Size and digest are re-checked here, in the command that renames, so nothing can change the part between check and move.
    `[ -f "$P" ] || { echo "XFER mv part_missing"; exit 0; }`,
    `n=$(wc -c < "$P" | tr -d ' '); h=$(xhash < "$P" | cut -d' ' -f1)`,
    `[ "$n" = '${bytes.length}' ] && [ "$h" = '${digest}' ] || { echo "XFER mv part_digest_mismatch"; exit 0; }`,
    `xmove ${overwrite ? '-f' : '-n'} -T -- "$P" "$D" || { if [ -d "$D" ]; then echo "XFER mv destination_is_directory"; else echo "XFER mv failed"; fi; exit 0; }`,
    ...(overwrite ? [] : [`[ -e "$P" ] && { echo "XFER mv destination_exists"; exit 0; }`]),
    `h=$(xhash < "$D" | cut -d' ' -f1); echo "XFER mv done $h"`,
  ].join('\n'), STEP_TIMEOUT_MS);
  if (rename.ok) {
    if (rename.fields[1] === 'done') {
      if (rename.fields[2] !== digest) return fail('unfinished', 'destination_digest_mismatch');
      options.steps?.push('rename');
      return { ok: true, finalStepWasUncertain: false };
    }
    return fail('unfinished', `rename_${rename.fields[1] ?? 'failed'}`, { partPath: part });
  }
  // A refused connect never ran the rename; a lost one may have. An unsettled command may still be running it.
  if (rename.reason === 'machine_changed' || rename.halt) return fail('unfinished', rename.reason, { partPath: part, renameMayHaveRun: rename.uncertain }, rename.uncertain);
  // The rename may have happened; the destination's own digest decides, not the missing acknowledgement.
  const check = await pinned.run([
    hashTool,
    `D=${dest}; P=${partQ}`,
    `if [ -f "$D" ]; then h=$(xhash < "$D" | cut -d' ' -f1); else h=absent; fi`,
    `if [ -e "$P" ]; then p=present; else p=gone; fi; echo "XFER dest $h $p"`,
  ].join('\n'), STEP_TIMEOUT_MS);
  if (check.ok && check.fields[1] === digest && check.fields[2] === 'gone') {
    options.steps?.push('rename');
    return { ok: true, finalStepWasUncertain: true };
  }
  if (!check.ok && check.reason === 'machine_changed') return fail('unfinished', 'machine_changed', { partPath: part, renameMayHaveRun: true, destinationChecked: false }, true);
  return fail('unfinished', 'rename_unconfirmed', { partPath: part, renameMayHaveRun: true, destinationChecked: check.ok }, true);
}

/**
 * Where a put lands on the VM: the probe settles home and "already a directory", and the local name is appended when the
 * destination is a folder. The path is returned with a refusal too, because a result echoes the settled destination.
 */
export async function settleRemotePut(pinned: Pinned, raw: string | undefined, remoteDir: string | undefined, localName: string):
  Promise<{ ok: true; remotePath: string } | { ok: false; reason: string; uncertain: boolean; remotePath?: string }> {
  const target = remoteTarget(raw, remoteDir);
  const probe = await probeRemote(pinned, target, remoteDir);
  if (!probe.ok) return probe;
  const remotePath = target.dirIntent || probe.isDir ? joinRemote(probe.path, localName) : probe.path;
  const problem = remotePathProblem(remotePath);
  return problem ? { ok: false, reason: problem, uncertain: false, remotePath } : { ok: true, remotePath };
}

export interface PutArgs { settings: FileSettings; localPath: string; remotePath?: string; overwrite: boolean }

export async function putFile(env: TransferEnv, args: PutArgs): Promise<Record<string, unknown>> {
  const { settings } = args;
  const pinned = new Pinned(env);
  const base: Record<string, unknown> = { ...(args.remotePath !== undefined ? { remotePath: args.remotePath } : {}), overwrite: args.overwrite };
  const early = (reason: string, extra: Record<string, unknown> = {}) =>
    new Report('put_file', pinned, base, 0, UPLOAD_CHUNK_BYTES).refused(reason, extra);
  if (settings.uploadRoots.length === 0) return early('upload_roots_empty');
  // A path with no ambiguity is checked before anything is read or asked of the VM.
  if (args.remotePath !== undefined && (unsafeRemoteChars(args.remotePath) ||
    (args.remotePath.startsWith('/') && !/(?:^|\/)\.{0,2}$/.test(args.remotePath) && remotePathProblem(args.remotePath)))) return early('remote_path_invalid');
  const abs = resolve(args.localPath);
  let bytes: Buffer | undefined, folder: { real: string; root: string } | undefined;
  try {
    const real = await realpath(abs);
    // Both: a harmless-looking link to a secret, and a secret-named link to anything, are refused.
    const secret = secretPathReason(abs, homedir()) ?? secretPathReason(real, homedir());
    if (secret !== undefined) return early('local_path_secret', { detail: secret });
    const root = await containingRoot(settings.uploadRoots, real);
    if (root === undefined) return early('local_path_outside_upload_roots');
    // A folder is detected, not requested: the same call copies what the path names.
    if ((await stat(real)).isDirectory()) folder = { real, root };
    else {
      const read = await readTrustedFile(root, real, settings.maxFileBytes, env.scope);
      if (read.kind === 'tooLarge') return early('local_file_too_large', { maxBytes: settings.maxFileBytes });
      if (read.kind !== 'ok') return early(read.kind === 'absent' ? 'local_file_absent' : read.kind === 'outside' ? 'local_path_outside_upload_roots' : 'local_not_a_file');
      bytes = read.bytes;
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return early(code === 'ENOENT' || code === 'ENOTDIR' ? 'local_file_absent' : 'local_read_failed');
  }
  if (folder) return await putFolder(env, pinned, { settings, abs, overwrite: args.overwrite, ...folder, ...(args.remotePath !== undefined ? { remotePath: args.remotePath } : {}) });
  if (bytes === undefined) return early('local_read_failed');

  // The destination is settled on the VM, where "home" and "already a directory" are known. The preflight below still
  // guards the race in which the destination changes afterwards.
  const settled = await settleRemotePut(pinned, args.remotePath, settings.remoteDir, basename(abs));
  if (settled.remotePath !== undefined) base.remotePath = settled.remotePath;
  if (!settled.ok) return settled.uncertain ? new Report('put_file', pinned, base, 0, UPLOAD_CHUNK_BYTES).unfinished(settled.reason) : early(settled.reason);
  const remotePath = settled.remotePath;

  const digest = sha256(bytes);
  const total = chunkCount(bytes.length, UPLOAD_CHUNK_BYTES);
  // Private to this transfer: another upload to the same path stages elsewhere, so neither can clobber the other's file.
  const part = `${remotePath}.cursor-mcp-${randomUUID().replaceAll('-', '').slice(0, 16)}.part`;
  const report = new Report('put_file', pinned, { ...base, bytes: bytes.length, sha256: digest }, total, UPLOAD_CHUNK_BYTES);
  const sent = await uploadRemote(env, pinned, report, { remotePath, part, bytes, overwrite: args.overwrite },
    { steps: report.steps, progress: (done, count) => env.progress?.(`uploaded ${done}/${count} chunks`) });
  if (!sent.ok) return report[sent.kind](sent.reason, sent.extra);
  return report.result('transferred', { destinationVerified: true, ...(sent.finalStepWasUncertain ? { finalStepWasUncertain: true } : {}) });
}

export interface GetArgs { settings: FileSettings; remotePath: string; localPath?: string; directRead?: DirectRead }

export async function getFile(env: TransferEnv, args: GetArgs): Promise<Record<string, unknown>> {
  const { settings } = args;
  const pinned = new Pinned(env);
  const raw = args.remotePath;
  const base: Record<string, unknown> = { remotePath: raw, ...(args.directRead && { transport: 'direct', experimental: true }) };
  const early = (reason: string, extra: Record<string, unknown> = {}) =>
    new Report('get_file', pinned, base, 0, DOWNLOAD_CHUNK_BYTES).refused(reason, extra);
  // The file's own name must be sound however the rest of the path is settled.
  const named = unsafeRemoteChars(raw) ? 'remote_path_invalid' : remotePathProblem(raw.startsWith('/') ? raw : `/${raw}`);
  if (named) return early(named);
  // A relative path with no configured folder is settled on the VM, after the local destination has been checked.
  const needsHome = !raw.startsWith('/') && settings.remoteDir === undefined;
  let remote = needsHome ? '' : raw.startsWith('/') ? raw : joinRemote(settings.remoteDir!, raw);
  if (!needsHome) {
    const problem = remotePathProblem(remote);
    if (problem) return early(problem);
  }
  const target = await planLocal(settings, args.localPath, posix.basename(raw));
  if ('refusal' in target) return early(target.refusal);

  if (needsHome) {
    const probe = await probeRemote(pinned, remoteTarget(raw, undefined), undefined);
    if (!probe.ok) return probe.uncertain ? new Report('get_file', pinned, base, 0, DOWNLOAD_CHUNK_BYTES).unfinished(probe.reason) : early(probe.reason);
    remote = probe.path;
    const problem = remotePathProblem(remote);
    if (problem) return early(problem);
  }
  base.remotePath = remote;

  const file = quote(remote);
  const pre = await pinned.run([
    `F=${file}`,
    hashTool,
    `command -v xhash >/dev/null 2>&1 && command -v base64 >/dev/null 2>&1 || { echo "XFER pre tool_missing"; exit 0; }`,
    `[ -e "$F" ] || { echo "XFER pre remote_file_absent"; exit 0; }`,
    `[ -d "$F" ] && { echo "XFER pre directory"; exit 0; }`,
    `[ -f "$F" ] || { echo "XFER pre remote_not_a_file"; exit 0; }`,
    `[ -r "$F" ] || { echo "XFER pre remote_not_readable"; exit 0; }`,
    `n=$(wc -c < "$F" | tr -d ' ')`,
    `[ "$n" -le ${settings.maxFileBytes} ] || { echo "XFER pre remote_file_too_large $n"; exit 0; }`,
    `h=$(xprefix "$n" < "$F" | cut -d' ' -f1); echo "XFER pre ok $n $h"`,
  ].join('\n'), STEP_TIMEOUT_MS);
  if (!pre.ok) return new Report('get_file', pinned, base, 0, DOWNLOAD_CHUNK_BYTES).unfinished(pre.reason);
  if (pre.fields[1] === 'directory') return args.directRead ? early('direct_requires_regular_file')
    : await getFolder(env, pinned, { settings, remote, localPath: args.localPath });
  if (pre.fields[1] !== 'ok') return early(pre.fields[1] ?? 'preflight_failed', pre.fields[1] === 'remote_file_too_large' ? { maxBytes: settings.maxFileBytes } : {});
  const size = Number(pre.fields[2]), digest = pre.fields[3] ?? '';
  if (!Number.isSafeInteger(size) || size < 0 || size > settings.maxFileBytes || !/^[0-9a-f]{64}$/.test(digest)) return early('preflight_invalid');

  if (args.directRead && size > DIRECT_MAX_BYTES) return early('direct_size_limit', { maxBytes: DIRECT_MAX_BYTES });
  const total = args.directRead ? 1 : chunkCount(size, DOWNLOAD_CHUNK_BYTES);
  const report = new Report('get_file', pinned, { ...base, bytes: size, sha256: digest }, total, args.directRead ? size : DOWNLOAD_CHUNK_BYTES);
  report.steps.push('preflight');
  const got = await downloadRemote(env, pinned, report, remote, size, digest,
    { ...(args.directRead && { directRead: args.directRead }), steps: report.steps,
      progress: (done, count) => env.progress?.(`downloaded ${done}/${count} chunks`) });
  if (!got.ok) return report.unfinished(got.reason, got.extra);
  const written = await writeLocalFile(target.destination, got.bytes, { stop: () => env.scope.stopReason(), valid: target.valid });
  if (!written.ok) return report.unfinished(written.reason);
  report.steps.push('write');
  return report.result('transferred', { localPath: written.path, ...(written.renamed ? { renamed: true } : {}), quarantine: written.quarantine, localDigestVerified: true });
}

export interface LocalGuard {
  /** A stop reason once the call was cancelled or ran out of time. */
  stop: () => string | undefined;
  /** Whether the destination folder still is the real one, inside the root it was admitted under. */
  valid: () => Promise<boolean>;
}

export interface LocalDestination {
  /** Real path of the destination folder. */
  dir: string;
  /** The wanted file name, before any " (n)" suffix. */
  name: string;
  /** The suffix number to try first; the advisory check already found lower ones taken. */
  index: number;
  onCollision: 'rename' | 'fail';
  quarantine: boolean;
}

export type LocalWrite =
  | { ok: true; path: string; renamed: boolean; quarantine: 'set' | 'unsupported' | 'failed' | 'off' }
  | { ok: false; reason: string };

// eslint-disable-next-line no-control-regex
export const badLocalName = (name: string) => !name || name === '.' || name === '..' || name.includes('/') || (process.platform === 'win32' && name.includes('\\')) ||
  /[\x00-\x1f\x7f-\x9f]/.test(name) || Buffer.byteLength(name) > 255;

/** `name (n).ext`, split at the last dot unless the name starts with its only dot (`.bashrc (1)`). */
export function numbered(name: string, n: number, splitExtension = true): string {
  if (n === 0) return name;
  const dot = splitExtension ? name.lastIndexOf('.') : -1;
  return dot > 0 ? `${name.slice(0, dot)} (${n})${name.slice(dot)}` : `${name} (${n})`;
}

export const exists = (path: string) => lstat(path).then(() => true, () => false);

/**
 * Settles the local destination before the VM is touched: the folder must exist (only the default download folder is
 * ever created) and, by real path, sit inside a download root. The name check against existing files is advisory;
 * the link at publish time is the definitive one. A folder is numbered without an extension split (`name (1)`).
 */
export async function planLocal(settings: FileSettings, localPath: string | undefined, remoteName: string, kind: 'file' | 'folder' = 'file'):
  Promise<{ refusal: string } | { destination: LocalDestination; valid: () => Promise<boolean> }> {
  try {
    const downloadDir = settings.downloadDir;
    const fromDefault = localPath === undefined || !isAbsolute(localPath);
    if (fromDefault && downloadDir === undefined) return { refusal: 'download_dir_not_configured' };
    const wantsFolder = localPath !== undefined && (localPath.endsWith('/') || (process.platform === 'win32' && localPath.endsWith('\\')));
    const target = localPath === undefined ? downloadDir! : resolve(downloadDir ?? '', localPath);
    if (downloadDir !== undefined && (fromDefault || target === downloadDir || dirname(target) === downloadDir)) {
      await mkdir(downloadDir, { recursive: true, mode: 0o700 }).catch(() => {});
    }
    const info = await stat(target).catch(() => undefined);
    if (localPath === undefined && info?.isDirectory() !== true) return { refusal: 'local_directory_missing' };
    const asFolder = wantsFolder || info?.isDirectory() === true;
    const dir = asFolder ? target : dirname(target);
    const name = asFolder ? remoteName : basename(target);
    if (!((asFolder ? info : await stat(dir).catch(() => undefined))?.isDirectory())) return { refusal: 'local_directory_missing' };
    if (badLocalName(name)) return { refusal: 'local_name_invalid' };
    const realDir = await realpath(dir);
    const root = await containingRoot(settings.downloadRoots, realDir);
    if (root === undefined) return { refusal: 'local_path_outside_download_roots' };
    let index = 0;
    while (index <= MAX_RENAMES && await exists(join(realDir, numbered(name, index, kind === 'file')))) {
      if (settings.onCollision === 'fail' || index === MAX_RENAMES) return { refusal: 'local_file_exists' };
      index++;
    }
    const valid = async () => {
      const [now, rootNow] = await Promise.all([realpath(dir).catch(() => undefined), realpath(root).catch(() => undefined)]);
      return now === realDir && rootNow !== undefined && within(rootNow, now);
    };
    return { destination: { dir: realDir, name, index, onCollision: settings.onCollision, quarantine: settings.quarantine }, valid };
  } catch { return { refusal: 'local_directory_missing' }; }
}

/**
 * Never replaces an existing file: written to a private partial in the destination folder, then published with a
 * non-replacing link. The guard is consulted before the partial is opened and again before the link, so a cancelled
 * call or a swapped directory publishes nothing. An unsafe directory also keeps the cleanup away from whatever the
 * path now resolves to. When another file takes the name meanwhile, rename mode moves on to the next " (n)" name.
 */
export async function writeLocalFile(dest: LocalDestination, bytes: Buffer, guard: LocalGuard): Promise<LocalWrite> {
  // Long names must still leave room for the partial's own decoration within the 255-byte limit of one path component.
  const stem = Buffer.from(dest.name).subarray(0, 180).toString();
  const partial = join(dest.dir, `.${stem}.cursor-mcp-${randomUUID().replaceAll('-', '').slice(0, 16)}.partial`);
  const refuse = async (): Promise<string | undefined> => {
    const stopped = guard.stop();
    if (stopped !== undefined) return stopped === 'deadline' ? 'deadline' : 'cancelled';
    return await guard.valid() ? undefined : 'local_directory_unsafe';
  };
  const early = await refuse();
  if (early) return { ok: false, reason: early };
  let handle;
  try { handle = await open(partial, 'wx', 0o600); }
  catch (error) { return { ok: false, reason: (error as NodeJS.ErrnoException).code === 'EEXIST' ? 'local_partial_exists' : 'local_write_failed' }; }
  const discard = async () => { if (await guard.valid()) await unlink(partial).catch(() => {}); };
  try {
    await writeFully(handle, bytes);
    await handle.close(); handle = undefined;
    // The mark is on the partial's inode, so the published hard link carries it. A failed mark never fails the transfer.
    const quarantine = dest.quarantine ? await markDownloaded(partial).catch(() => 'failed' as const) : 'off' as const;
    const late = await refuse();
    if (late) { await discard(); return { ok: false, reason: late }; }
    for (let index = dest.index; index <= MAX_RENAMES; index++) {
      if (index > dest.index && dest.onCollision === 'fail') break;
      const candidate = numbered(dest.name, index);
      if (Buffer.byteLength(candidate) > 255) break;
      const stopped = await refuse();
      if (stopped) { await discard(); return { ok: false, reason: stopped }; }
      const path = join(dest.dir, candidate);
      try {
        // publish checks the stop reason last, right before the link, so a late cancel publishes nothing.
        const published = await publish(partial, path, guard.stop);
        if (!published.linked) { await discard(); return { ok: false, reason: guard.stop() === 'deadline' ? 'deadline' : 'cancelled' }; }
        // A stop just after the link leaves only the hidden partial behind; the published file is whole.
        if (!published.partialRemoved) await discard();
        return { ok: true, path, renamed: index > 0, quarantine };
      } catch (error) {
        if (!(error instanceof PolicyError)) throw error;
      }
    }
    await discard();
    return { ok: false, reason: 'local_file_exists' };
  } catch {
    await handle?.close().catch(() => {});
    await discard();
    return { ok: false, reason: 'local_write_failed' };
  }
}

/**
 * Make a transfer result fit the response budget without losing what recovery needs. The optional `hint` goes first.
 * The echoed destination path is the only long field the caller already knows, so it is shortened next and then
 * dropped; `partPath` follows only when it alone cannot fit, leaving `partId` (the staging name is
 * `<destination>.cursor-mcp-<partId>.part`). A folder result has no file lists; its optional `failedFile` and
 * `manifestPath` go before `stagingPath`, which leaves `stagingId` (`.<name>.cursor-mcp-<stagingId>.partial`).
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
  for (const field of ['failedFile', 'manifestPath'] as const) {
    if (terminalCost(fit) <= maxBytes || !(field in fit)) continue;
    const { [field]: _dropped, ...rest } = fit;
    fit = { ...rest, [`${field}Omitted`]: true };
  }
  if (terminalCost(fit) > maxBytes && typeof fit.stagingPath === 'string') {
    const { stagingPath, ...rest } = fit;
    const id = /\.cursor-mcp-([0-9a-f]{16})\.partial$/.exec(stagingPath)?.[1];
    fit = { ...rest, stagingPathOmitted: true, ...(id ? { stagingId: id } : {}) };
  }
  if (terminalCost(fit) > maxBytes && typeof fit.partPath === 'string') {
    const { partPath, ...rest } = fit;
    const id = /\.cursor-mcp-([0-9a-f]{16})\.part$/.exec(partPath)?.[1];
    fit = { ...rest, partPathOmitted: true, ...(id ? { partId: id } : {}) };
  }
  return fit;
}
