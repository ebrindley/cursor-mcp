import { hashTool, moveTool, decodeTool, uploadTools } from "./transfer-tools.js";
/**
 * Folder copies between this host and one existing VM, built on the per-file primitives of terminal-transfer.ts.
 *
 * Why it looks the way it does:
 * - A folder never appears half-copied. Both directions fill a hidden private staging folder beside the destination
 *   (`.<name>.cursor-mcp-<16 hex>.partial`) and publish it with one rename, so the destination is whole or absent.
 * - Every file moves through the single-file protocol (known size and sha256, verification, uncertain-step handling).
 *   A folder only adds the listing, the staging folder, the final rename and the cleanup around them.
 * - Cleanup removes only the exact staging path this call created, and only after confirming it is still that folder.
 *   A step that may have run on the VM leaves the staging folder and reports its path instead.
 * - Results are short summaries: counts and totals, never file lists. A download's per-file digests go to a manifest
 *   file beside the folder.
 */
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readdir, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, posix } from 'node:path';
import { writeFully } from './export-store.js';
import type { FileSettings } from './file-settings.js';
import { markDownloaded, secretPathReason } from './local-dirs.js';
import { MAX_COMMAND_BYTES } from './terminal.js';
import {
  DOWNLOAD_CHUNK_BYTES, STEP_TIMEOUT_MS, UPLOAD_CHUNK_BYTES, Pinned, Report, downloadRemote, exists, joinRemote, numbered, planLocal, quote,
  settleRemotePut, sha256, uploadRemote, type TransferEnv,
} from './terminal-transfer.js';
import { readTrustedFile } from './trusted-folder.js';

/** A listing or a folder-wide recount reads every file on the VM, so it gets more than an ordinary step. */
const LONG_STEP_TIMEOUT_MS = 120000;
/** Largest listing worth fetching: 10000 files and as many folders, each line well under 4 KiB. */
const MAX_LISTING_BYTES = 32 * 1024 * 1024;
/** Highest " (n)" suffix tried when a folder's name is taken. */
const MAX_RENAMES = 999;
/** Command bytes for one batch of folder creations, leaving room under MAX_COMMAND_BYTES for the wrapper. */
const DIR_BATCH_BYTES = 12000;

const hex16 = () => randomUUID().replaceAll('-', '').slice(0, 16);
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\x00-\x1f\x7f-\x9f]/;
const SHA256 = /^[0-9a-f]{64}$/;
/** A name as shown in a result: long paths are cut so a summary stays short. */
const shown = (rel: string) => [...rel].length > 300 ? `${[...rel].slice(0, 300).join('')}...` : rel;
const stopped = (env: TransferEnv) => { const reason = env.scope.stopReason(); return reason === undefined ? undefined : reason === 'deadline' ? 'deadline' : 'cancelled'; };
/** The folder name shortened so the staging decoration still fits one 255-byte path component. */
const stemOf = (name: string) => Buffer.from(name).subarray(0, 180).toString();

/** True for a relative path that cannot safely be created on the other side. */
function unsafeRelPath(rel: string, maxComponentBytes: number): boolean {
  if (rel === '') return true;
  return rel.split('/').some(part => part === '' || part === '.' || part === '..' || Buffer.byteLength(part) > maxComponentBytes ||
    CONTROL.test(part) || (process.platform === 'win32' && /[\\:]/.test(part)));
}

function summarizer(operation: string, pinned: Pinned, base: Record<string, unknown>) {
  const started = performance.now();
  return (status: string, extra: Record<string, unknown> = {}): Record<string, unknown> =>
    ({ status, operation, kind: 'folder', ...base, machine: pinned.fingerprint ?? null, durationMs: Math.round(performance.now() - started), ...extra });
}

// ---------------------------------------------------------------------------------------------------------- download

interface RemoteListing {
  dirs: string[];
  files: { rel: string; size: number; sha: string }[];
  specials: string[];
}

/** Undecodable names become `..`, which the path check refuses, so they never reach the VM or the disk. */
function decodeName(encoded: string): string {
  if (encoded === '' || !BASE64.test(encoded)) return '..';
  const raw = Buffer.from(encoded, 'base64');
  const text = raw.toString('utf8');
  return Buffer.from(text).equals(raw) ? text : '..';
}

function parseListing(text: string): RemoteListing | undefined {
  const listing: RemoteListing = { dirs: [], files: [], specials: [] };
  const lines = text.split('\n');
  if (lines.pop() !== '') return undefined;
  for (const line of lines) {
    const dir = /^d ([A-Za-z0-9+/=]+)$/.exec(line), special = /^s ([A-Za-z0-9+/=]+)$/.exec(line),
      file = /^f (\d{1,16}) ([0-9a-f]{64}) ([A-Za-z0-9+/=]+)$/.exec(line);
    if (dir) listing.dirs.push(decodeName(dir[1]!));
    else if (special) listing.specials.push(decodeName(special[1]!));
    else if (file) listing.files.push({ rel: decodeName(file[3]!), size: Number(file[1]), sha: file[2]! });
    else return undefined;
  }
  return listing;
}

/**
 * One read-only command: walks the folder, writes the listing to a private file on the VM and prints one short summary
 * line. The caps stop the walk early, so a huge tree is refused without hashing it. Entries are `d <rel>`, `f <size>
 * <sha256> <rel>` and `s <rel>` (the first few special entries, so a refusal can name one); every path is base64 so
 * any name survives. The sentinel after `find` tells a finished walk from one that failed part-way.
 */
function listCommand(remote: string, listing: string, settings: FileSettings): string {
  return [
    `F=${quote(remote)}; L=${quote(listing)}; MF=${settings.maxFolderFiles}; MB=${settings.maxFolderBytes}; MS=${settings.maxFileBytes}`,
    `umask 077`,
    hashTool,
    `command -v xhash >/dev/null 2>&1 && command -v base64 >/dev/null 2>&1 || { echo "XFER list tool_missing"; exit 0; }`,
    `[ -d "$F" ] && [ -r "$F" ] && [ -x "$F" ] || { echo "XFER list remote_not_readable"; exit 0; }`,
    `(set -C; : > "$L") 2>/dev/null || { echo "XFER list listing_failed"; exit 0; }`,
    `exec 3>> "$L"`,
    `nf=0; nd=0; ns=0; nb=0; ok=0`,
    `drop() { exec 3>&-; rm -f -- "$L"; echo "XFER list $1"; exit 0; }`,
    `while IFS= read -r -d '' p; do`,
    `  if [ "$p" = END ]; then ok=1; break; fi`,
    // The listing file itself is skipped when the walked folder holds it, as /tmp does.
    `  [ ! -L "$p" ] && [ "$p" -ef "$L" ] && continue`,
    // find prints "dir//name" for a trailing slash on some systems, so a leading slash is dropped as well.
    `  r=\${p#"$F"/}; r=\${r#/}`,
    `  e=$(printf '%s' "$r" | base64 | tr -d '\\n\\r')`,
    `  if [ -L "$p" ]; then ns=$((ns+1)); [ "$ns" -le 20 ] && echo "s $e" >&3`,
    `  elif [ -d "$p" ]; then nd=$((nd+1)); [ "$nd" -le "$MF" ] || drop too_many_files; echo "d $e" >&3`,
    `  elif [ -f "$p" ]; then`,
    `    [ -r "$p" ] || drop remote_not_readable`,
    `    nf=$((nf+1)); [ "$nf" -le "$MF" ] || drop too_many_files`,
    `    n=$(wc -c < "$p" | tr -d ' ')`,
    `    [ "$n" -le "$MS" ] || drop "file_too_large $e"`,
    `    nb=$((nb+n)); [ "$nb" -le "$MB" ] || drop too_large`,
    `    h=$(xprefix "$n" < "$p" | cut -d' ' -f1)`,
    `    echo "f $n $h $e" >&3`,
    `  else ns=$((ns+1)); [ "$ns" -le 20 ] && echo "s $e" >&3`,
    `  fi`,
    `done < <(find "$F/" -mindepth 1 -print0 2>/dev/null && printf 'END\\0')`,
    `[ "$ok" = 1 ] || drop find_failed`,
    `exec 3>&-`,
    `sz=$(wc -c < "$L" | tr -d ' '); sh=$(xhash < "$L" | cut -d' ' -f1)`,
    `echo "XFER list $nf $nd $nb $ns $sz $sh"`,
  ].join('\n');
}

export interface GetFolderArgs { settings: FileSettings; remote: string; localPath: string | undefined }

/** Copy the VM folder `remote` into a new local folder. Called by `getFile` once the path is known to be a directory. */
export async function getFolder(env: TransferEnv, pinned: Pinned, args: GetFolderArgs): Promise<Record<string, unknown>> {
  const { settings, remote } = args;
  const summary = summarizer('get_file', pinned, { remotePath: remote });
  const refused = (reason: string, extra: Record<string, unknown> = {}) => summary('refused', { reason, ...extra });
  const counters = new Report('get_file', pinned, {}, 0, DOWNLOAD_CHUNK_BYTES);

  const plan = await planLocal(settings, args.localPath, posix.basename(remote), 'folder');
  if ('refusal' in plan) return refused(plan.refusal);

  // 1. The listing: written on the VM, fetched like any file, and always deleted again.
  const listingPath = `/tmp/.cursor-mcp-list-${hex16()}`;
  const dropListing = async () => {
    if (env.scope.stopReason()) return;
    await pinned.run([`L=${quote(listingPath)}`, `case "$L" in /tmp/.cursor-mcp-list-????????????????) rm -f -- "$L";; esac`, `echo "XFER rm done"`].join('\n'), STEP_TIMEOUT_MS);
  };
  const listed = await pinned.run(listCommand(remote, listingPath, settings), LONG_STEP_TIMEOUT_MS);
  if (!listed.ok) {
    if (!listed.halt) await dropListing();
    return summary('unfinished', { reason: listed.reason });
  }
  // Summary line: list <files> <directories> <bytes> <special entries> <listing bytes> <listing sha256>
  const numbers = listed.fields.slice(1, 6).map(value => /^\d{1,16}$/.test(value) ? Number(value) : NaN);
  const listingSha = listed.fields[6];
  switch (listed.fields[1]) {
    case 'too_many_files': return refused('folder_too_many_files', { maxFiles: settings.maxFolderFiles });
    case 'too_large': return refused('folder_too_large', { maxBytes: settings.maxFolderBytes });
    case 'file_too_large': return refused('remote_file_too_large', { maxBytes: settings.maxFileBytes, file: shown(decodeName(listed.fields[2] ?? '')) });
    case 'tool_missing': case 'remote_not_readable': case 'listing_failed': case 'find_failed': return refused(listed.fields[1]);
  }
  if (numbers.length !== 5 || !numbers.every(Number.isSafeInteger) || !SHA256.test(listingSha ?? '') || numbers[4]! > MAX_LISTING_BYTES) {
    await dropListing();
    return refused('preflight_invalid');
  }
  const got = await downloadRemote(env, pinned, counters, listingPath, numbers[4]!, listingSha!);
  await dropListing();
  if (!got.ok) return summary('unfinished', { reason: got.reason, ...got.extra });
  const listing = parseListing(got.bytes.toString('utf8'));
  if (!listing || listing.files.length !== numbers[0] || listing.dirs.length !== numbers[1] || (numbers[3] === 0) !== (listing.specials.length === 0))
    return refused('preflight_invalid');

  // 2. Everything that can be refused is refused before the first local byte is written.
  if (numbers[3]! > 0) return refused('remote_folder_has_special_files', { specialFiles: numbers[3], firstSpecial: shown(listing.specials[0] ?? '') });
  if (listing.files.length > settings.maxFolderFiles || listing.dirs.length > settings.maxFolderFiles) return refused('folder_too_many_files', { maxFiles: settings.maxFolderFiles });
  const total = listing.files.reduce((sum, file) => sum + file.size, 0);
  if (total > settings.maxFolderBytes) return refused('folder_too_large', { maxBytes: settings.maxFolderBytes });
  const big = listing.files.find(file => file.size > settings.maxFileBytes);
  if (big) return refused('remote_file_too_large', { maxBytes: settings.maxFileBytes, file: shown(big.rel) });
  const unsafe = [...listing.dirs, ...listing.files.map(file => file.rel)].find(rel => unsafeRelPath(rel, 255));
  if (unsafe !== undefined) return refused('remote_path_invalid', { file: shown(unsafe) });
  listing.files.sort((a, b) => a.rel < b.rel ? -1 : 1);
  listing.dirs.sort();

  // 3. Staging: hidden, private, and removed unless it is still the folder this call created.
  const dest = plan.destination;
  const staging = join(dest.dir, `.${stemOf(dest.name)}.cursor-mcp-${hex16()}.partial`);
  const refuse = async (): Promise<string | undefined> => stopped(env) ?? (await plan.valid() ? undefined : 'local_directory_unsafe');
  const early = await refuse();
  if (early) return refused(early);
  try { await mkdir(staging, { mode: 0o700 }); }
  catch (error) { return refused((error as NodeJS.ErrnoException).code === 'EEXIST' ? 'local_partial_exists' : 'local_write_failed'); }
  const identity = await lstat(staging).catch(() => undefined);
  const intact = async () => {
    const now = await lstat(staging).catch(() => undefined);
    return identity !== undefined && now?.isDirectory() === true && now.dev === identity.dev && now.ino === identity.ino && await plan.valid();
  };
  const discard = async (): Promise<boolean> => {
    if (!await intact()) return false;
    await rm(staging, { recursive: true, force: true }).catch(() => {});
    return !await exists(staging);
  };
  let done = 0;
  const abort = async (reason: string, extra: Record<string, unknown> = {}) => {
    const removed = await discard();
    return summary('unfinished', { reason, files: listing.files.length, filesDone: done, ...extra, ...(removed ? {} : { stagingPath: staging }) });
  };
  const inside = (rel: string) => join(staging, ...rel.split('/'));
  const quarantine = { set: 0, unsupported: 0, failed: 0 };

  for (const rel of listing.dirs) {
    // Parents are already present. An existing directory can be another VM name that aliases this one locally.
    try { await mkdir(inside(rel), { mode: 0o700 }); }
    catch { return await abort('local_write_failed', { failedFile: shown(rel) }); }
  }
  for (const file of listing.files) {
    const reason = await refuse();
    if (reason || !await intact()) return await abort(reason ?? 'local_directory_unsafe', { failedFile: shown(file.rel) });
    const fetched = await downloadRemote(env, pinned, counters, joinRemote(remote, file.rel), file.size, file.sha);
    if (!fetched.ok) return await abort(fetched.reason, { failedFile: shown(file.rel), ...fetched.extra });
    const path = inside(file.rel);
    let handle;
    try {
      handle = await open(path, 'wx', 0o600);
      await writeFully(handle, fetched.bytes);
      await handle.close(); handle = undefined;
      // A failed mark never fails the transfer.
      if (settings.quarantine) quarantine[await markDownloaded(path).catch(() => 'failed' as const)]++;
    } catch {
      await handle?.close().catch(() => {});
      return await abort('local_write_failed', { failedFile: shown(file.rel) });
    }
    done++;
    env.progress?.(`downloaded ${done}/${listing.files.length} files`);
  }

  // 4. Publish. A rename can replace an empty directory, so the name is checked absent right before it; a name taken
  // meanwhile moves rename mode on to the next " (n)" and refuses in fail mode.
  for (let index = dest.index; index <= MAX_RENAMES; index++) {
    if (index > dest.index && dest.onCollision === 'fail') break;
    const name = numbered(dest.name, index, false);
    if (Buffer.byteLength(name) > 255) break;
    const reason = await refuse();
    if (reason) return await abort(reason);
    const finalPath = join(dest.dir, name);
    if (await exists(finalPath)) continue;
    const late = stopped(env);
    if (late) return await abort(late);
    try { await rename(staging, finalPath); }
    catch (error) {
      if (['EEXIST', 'ENOTEMPTY', 'ENOTDIR', 'EISDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) continue;
      return await abort('local_write_failed');
    }
    const manifestPath = join(dest.dir, `.${name}.cursor-mcp-manifest.json`);
    const manifest = JSON.stringify({ remotePath: remote, machine: pinned.fingerprint ?? null,
      totals: { files: listing.files.length, directories: listing.dirs.length, bytes: total },
      files: listing.files.map(file => ({ path: file.rel, bytes: file.size, sha256: file.sha })) }, null, 2);
    let manifestFailed: string | undefined;
    try {
      if (!await plan.valid()) throw new Error('unsafe');
      const handle = await open(manifestPath, 'wx', 0o600);
      try { await writeFully(handle, Buffer.from(`${manifest}\n`)); } finally { await handle.close(); }
    } catch (error) { manifestFailed = (error as NodeJS.ErrnoException).code === 'EEXIST' ? 'local_manifest_exists' : 'local_manifest_failed'; }
    return summary('transferred', { localPath: finalPath, files: listing.files.length, directories: listing.dirs.length, bytes: total,
      ...(index > 0 ? { renamed: true } : {}), quarantine: settings.quarantine ? quarantine : 'off',
      ...(manifestFailed ? { manifestFailed } : { manifestPath }) });
  }
  return await abort('local_file_exists');
}

// -------------------------------------------------------------------------------------------------------------- upload

interface LocalFolder {
  dirs: string[];
  files: { rel: string; size: number }[];
  specials: string[];
  secret: { rel: string; detail: string } | undefined;
  /** The walk stopped because the folder holds more files or folders than one copy may. */
  overflow: boolean;
}

/** Walks with lstat so a link or device is seen as one and never followed. */
async function walkLocal(real: string, settings: FileSettings, env: TransferEnv): Promise<LocalFolder | { stopped: string }> {
  const found: LocalFolder = { dirs: [], files: [], specials: [], secret: undefined, overflow: false };
  const pending = [''];
  while (pending.length > 0 && !found.overflow) {
    const reason = stopped(env);
    if (reason) return { stopped: reason };
    const rel = pending.pop()!;
    const directory = rel === '' ? real : join(real, ...rel.split('/'));
    for (const name of (await readdir(directory)).sort()) {
      const late = stopped(env);
      if (late) return { stopped: late };
      const relative = rel === '' ? name : `${rel}/${name}`, path = join(directory, name);
      const secret = secretPathReason(path, homedir());
      if (secret !== undefined && found.secret === undefined) found.secret = { rel: relative, detail: secret };
      const info = await lstat(path);
      if (info.isDirectory()) { found.dirs.push(relative); pending.push(relative); }
      else if (info.isFile()) found.files.push({ rel: relative, size: info.size });
      else found.specials.push(relative);
      if (found.files.length > settings.maxFolderFiles || found.dirs.length > settings.maxFolderFiles) { found.overflow = true; break; }
    }
  }
  return found;
}

/** `mk` batches that each fit one command; every path travels base64-encoded so any name survives quoting. */
function dirBatches(staging: string, dirs: string[]): string[] {
  const head = [decodeTool, `S=${quote(staging)}`, `mk() { d=$(printf '%s' "$1" | xdecode) && mkdir -- "$S/$d" || { echo "XFER dirs failed"; exit 0; }; }`].join('\n');
  const tail = `echo "XFER dirs ok"`;
  const batches: string[] = [];
  let lines: string[] = [], size = Buffer.byteLength(head) + Buffer.byteLength(tail);
  for (const rel of dirs) {
    const line = `mk ${Buffer.from(rel).toString('base64')}`;
    if (lines.length > 0 && size + line.length + 1 > Math.min(DIR_BATCH_BYTES, MAX_COMMAND_BYTES - 1000)) {
      batches.push([head, ...lines, tail].join('\n')); lines = []; size = Buffer.byteLength(head) + Buffer.byteLength(tail);
    }
    lines.push(line); size += line.length + 1;
  }
  if (lines.length > 0) batches.push([head, ...lines, tail].join('\n'));
  return batches;
}

export interface PutFolderArgs { settings: FileSettings; abs: string; real: string; root: string; overwrite: boolean; remotePath?: string }

/** Copy the local folder `real` into a new VM folder. Called by `putFile` once the path is known to be a directory. */
export async function putFolder(env: TransferEnv, pinned: Pinned, args: PutFolderArgs): Promise<Record<string, unknown>> {
  const { settings, real, root } = args;
  const base: Record<string, unknown> = args.remotePath !== undefined ? { remotePath: args.remotePath } : {};
  const summary = summarizer('put_file', pinned, base);
  const refused = (reason: string, extra: Record<string, unknown> = {}) => summary('refused', { reason, ...extra });
  const counters = new Report('put_file', pinned, {}, 0, UPLOAD_CHUNK_BYTES);
  // Replacing a folder would be a recursive delete; a taken name is refused instead.
  if (args.overwrite) return refused('folder_overwrite_unsupported');

  // 1. Read the whole tree's shape before the VM is asked anything.
  let walked: LocalFolder | { stopped: string };
  try { walked = await walkLocal(real, settings, env); }
  catch { return refused('local_read_failed'); }
  if ('stopped' in walked) return refused(walked.stopped);
  if (walked.secret) return refused('local_path_secret', { detail: walked.secret.detail, file: shown(walked.secret.rel) });
  if (walked.specials.length > 0) return refused('local_folder_has_special_files', { specialFiles: walked.specials.length, firstSpecial: shown(walked.specials[0]!) });
  if (walked.overflow) return refused('folder_too_many_files', { maxFiles: settings.maxFolderFiles });
  const total = walked.files.reduce((sum, file) => sum + file.size, 0);
  if (total > settings.maxFolderBytes) return refused('folder_too_large', { maxBytes: settings.maxFolderBytes });
  const big = walked.files.find(file => file.size > settings.maxFileBytes);
  if (big) return refused('local_file_too_large', { maxBytes: settings.maxFileBytes, file: shown(big.rel) });
  // A staged file's own `.part` decoration must still fit one 255-byte component on the VM.
  const unsafe = [...walked.dirs, ...walked.files.map(file => file.rel)].find(rel => unsafeRelPath(rel, 200));
  if (unsafe !== undefined) return refused('remote_path_invalid', { file: shown(unsafe) });
  const { files } = walked, dirs = walked.dirs.sort();
  const counts = { files: files.length, directories: dirs.length, bytes: total };

  // 2. The destination, settled on the VM; the final command re-checks that the name is still free.
  const settled = await settleRemotePut(pinned, args.remotePath, settings.remoteDir, basename(args.abs));
  if (settled.remotePath !== undefined) base.remotePath = settled.remotePath;
  if (!settled.ok) return settled.uncertain ? summary('unfinished', { reason: settled.reason }) : refused(settled.reason);
  const final = settled.remotePath;
  const parent = posix.dirname(final);
  const staging = joinRemote(parent, `.${stemOf(posix.basename(final))}.cursor-mcp-${hex16()}.partial`);

  const pre = await pinned.run([
    `D=${quote(final)}; S=${quote(staging)}; DIR=${quote(parent)}`,
    hashTool,
    `command -v xhash >/dev/null 2>&1 && command -v base64 >/dev/null 2>&1 || { echo "XFER pre tool_missing"; exit 0; }`,
    uploadTools,
    `[ -d "$DIR" ] || { echo "XFER pre directory_missing"; exit 0; }`,
    `[ -w "$DIR" ] || { echo "XFER pre directory_not_writable"; exit 0; }`,
    `if [ -e "$D" ] || [ -L "$D" ]; then echo "XFER pre destination_exists"; exit 0; fi`,
    // mkdir without -p fails when the staging name exists, so two calls can never share a staging folder.
    `mkdir -- "$S" && echo "XFER pre ready" || echo "XFER pre staging_failed"`,
  ].join('\n'), STEP_TIMEOUT_MS);
  if (!pre.ok) return pre.uncertain ? summary('unfinished', { reason: pre.reason, ...counts, stagingPath: staging, stagingMayExist: true }) : refused(pre.reason);
  if (pre.fields[1] !== 'ready') return refused(pre.fields[1] ?? 'preflight_failed');

  let done = 0;
  /** Removes exactly the staging folder this call made, unless a step may have run, in which case it is left and named. */
  const abort = async (reason: string, uncertain: boolean, extra: Record<string, unknown> = {}) => {
    let removed = false;
    if (!uncertain && !env.scope.stopReason()) {
      const gone = await pinned.run([
        `S=${quote(staging)}`,
        `case "$S" in */.*.cursor-mcp-????????????????.partial) ;; *) echo "XFER rm refused"; exit 0;; esac`,
        `[ -e "$S" ] || { echo "XFER rm gone"; exit 0; }`,
        `[ -d "$S" ] && [ ! -L "$S" ] || { echo "XFER rm refused"; exit 0; }`,
        `rm -rf -- "$S"; if [ -e "$S" ]; then echo "XFER rm failed"; else echo "XFER rm gone"; fi`,
      ].join('\n'), STEP_TIMEOUT_MS);
      removed = gone.ok && gone.fields[1] === 'gone';
    }
    return summary('unfinished', { reason, ...counts, filesDone: done, ...extra, ...(removed ? {} : { stagingPath: staging }) });
  };

  for (const command of dirBatches(staging, dirs)) {
    const reason = stopped(env);
    if (reason) return await abort(reason, false);
    const made = await pinned.run(command, STEP_TIMEOUT_MS);
    if (!made.ok) return await abort(made.reason, made.uncertain);
    if (made.fields[1] !== 'ok') return await abort('staging_folder_failed', false);
  }

  for (const file of files) {
    const reason = stopped(env);
    if (reason) return await abort(reason, false, { failedFile: shown(file.rel) });
    // Read only now, so a file is never held longer than its own upload, and refused if it changed since the walk.
    const read = await readTrustedFile(root, join(real, ...file.rel.split('/')), settings.maxFileBytes, env.scope).catch(() => undefined);
    if (read?.kind !== 'ok' || read.bytes.length !== file.size) return await abort('local_folder_changed', false, { failedFile: shown(file.rel) });
    const remotePath = `${staging}/${file.rel}`;
    const sent = await uploadRemote(env, pinned, counters, { remotePath, part: `${remotePath}.cursor-mcp-${hex16()}.part`, bytes: read.bytes, overwrite: false });
    if (!sent.ok) {
      const { partPath: _part, partMayExist: _exists, ...extra } = sent.extra;
      return await abort(sent.reason, sent.uncertain, { failedFile: shown(file.rel), ...extra });
    }
    done++;
    env.progress?.(`uploaded ${done}/${files.length} files`);
  }

  // The recount and the rename share one command, so what is published is what was counted.
  const finalStep = await pinned.run([
    moveTool,
    `S=${quote(staging)}; D=${quote(final)}`,
    `[ -d "$S" ] && [ ! -L "$S" ] || { echo "XFER fin staging_missing"; exit 0; }`,
    `if [ -e "$D" ] || [ -L "$D" ]; then echo "XFER fin destination_exists"; exit 0; fi`,
    `f=$(find "$S" -type f | wc -l | tr -d ' ')`,
    `d=$(find "$S" -mindepth 1 -type d | wc -l | tr -d ' ')`,
    `o=$(find "$S" -mindepth 1 ! -type f ! -type d | wc -l | tr -d ' ')`,
    `b=$(find "$S" -type f -exec cat {} + | wc -c | tr -d ' ')`,
    `[ "$f" = '${counts.files}' ] && [ "$d" = '${counts.directories}' ] && [ "$b" = '${counts.bytes}' ] && [ "$o" = 0 ] || { echo "XFER fin count_mismatch"; exit 0; }`,
    `xmove -n -T -- "$S" "$D" || { if [ -d "$D" ]; then echo "XFER fin destination_exists"; else echo "XFER fin failed"; fi; exit 0; }`,
    `[ -e "$S" ] && { echo "XFER fin destination_exists"; exit 0; }`,
    `if [ -d "$D" ]; then echo "XFER fin done"; else echo "XFER fin failed"; fi`,
  ].join('\n'), LONG_STEP_TIMEOUT_MS);
  const result = (extra: Record<string, unknown> = {}) => summary('transferred', { ...counts, ...extra });
  if (finalStep.ok) {
    if (finalStep.fields[1] === 'done') return result();
    const reasons: Record<string, string> = { count_mismatch: 'folder_count_mismatch', staging_missing: 'staging_missing', destination_exists: 'destination_exists' };
    return await abort(reasons[finalStep.fields[1] ?? ''] ?? `rename_${finalStep.fields[1] ?? 'failed'}`, false);
  }
  // A refused connect never ran the rename; a lost one may have. An unsettled command may still be running it.
  if (finalStep.reason === 'machine_changed' || finalStep.halt) return await abort(finalStep.reason, finalStep.uncertain, { renameMayHaveRun: finalStep.uncertain });
  // The rename may have happened; the two folders themselves decide, not the missing acknowledgement.
  const check = await pinned.run([
    `S=${quote(staging)}; D=${quote(final)}`,
    `if [ -d "$S" ]; then s=present; else s=gone; fi`,
    `if [ -d "$D" ]; then d=present; else d=absent; fi; echo "XFER chk $d $s"`,
  ].join('\n'), STEP_TIMEOUT_MS);
  if (check.ok && check.fields[1] === 'present' && check.fields[2] === 'gone') return result({ finalStepWasUncertain: true });
  // Both present means the rename did not happen and the name was taken: the staging folder is still only ours to remove.
  const settledAgainstUs = check.ok && check.fields[2] === 'present';
  return await abort(check.ok || check.reason !== 'machine_changed' ? 'rename_unconfirmed' : 'machine_changed', !settledAgainstUs,
    { renameMayHaveRun: !settledAgainstUs, destinationChecked: check.ok });
}
