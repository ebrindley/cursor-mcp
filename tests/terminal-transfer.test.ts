import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { PolicySchema } from '../src/config.js';
import { connectBody } from '../src/cursor-rpc.js';
import { MAX_COMMAND_BYTES, TerminalService } from '../src/terminal.js';
import { machineFingerprint, terminalCost } from '../src/terminal-output.js';
import { TerminalFailure, type TerminalConnector, type TerminalPeer } from '../src/terminal-gateway.js';
import { TRANSFER_TUNING, DOWNLOAD_CHUNK_BYTES, fitTransferResult, getFile, putFile, UPLOAD_CHUNK_BYTES, writeLocalFile, type LocalDestination, type TransferEnv } from '../src/terminal-transfer.js';
import type { FileSettings } from '../src/file-settings.js';
import { registerTerminalTools } from '../src/tools/terminal.js';
import { createWaitScope } from '../src/wait.js';

// These mocks replace the real quarantine and secret-path checks, so each test can choose the outcome.
const local = vi.hoisted(() => ({ mark: undefined as undefined | ((path: string) => Promise<'set' | 'unsupported' | 'failed'>),
  secret: undefined as undefined | ((realPath: string) => string | undefined) }));
vi.mock('../src/local-dirs.js', async importOriginal => {
  const real = await importOriginal<typeof import('../src/local-dirs.js')>();
  return { ...real,
    markDownloaded: (path: string, deps?: Parameters<typeof real.markDownloaded>[1]) => local.mark ? local.mark(path) : real.markDownloaded(path, deps),
    secretPathReason: (realPath: string, home: string) => local.secret ? local.secret(realPath) : real.secretPathReason(realPath, home) };
});

const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');
let dir: string;
beforeEach(() => {
  // Resolved up front: the transfer reports real paths, and the OS temp folder is a link on macOS.
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'cursor-mcp-transfer-')));
  local.mark = undefined; local.secret = undefined; TRANSFER_TUNING.flushSeconds = 0;
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

/** Settings for a call: downloads land in `<dir>/downloads` (created on demand), uploads read from `<dir>/input`. */
function S(over: Partial<FileSettings> = {}): FileSettings {
  const downloadDir = join(dir, 'downloads');
  return { downloadDir, downloadRoots: [downloadDir], uploadRoots: [join(dir, 'input')], remoteDir: undefined, maxFileBytes: 1024 * 1024,
    onCollision: 'rename', quarantine: false, timeoutMs: 600000, maxFolderFiles: 1000, maxFolderBytes: 64 * 1024 * 1024, ...over };
}
const downloads = () => join(dir, 'downloads');

/** A VM whose commands run in a real bash, with the PTY's CR translation applied to their output. */
function vm(options: { maxResults?: number; gnuMv?: boolean; machineId?: string } = {}) {
  const root = join(dir, 'vm');
  mkdirSync(join(root, 'dst'), { recursive: true });
  mkdirSync(join(root, 'home'), { recursive: true });
  // The host running these tests may have a BSD mv. This stands in for the GNU one a Linux VM has: it answers
  // --version and implements -T by refusing a destination that is a directory.
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'mv'), [
    '#!/bin/bash',
    options.gnuMv === false ? 'if [ "$1" = --version ]; then echo "mv: illegal option" >&2; exit 1; fi' : 'if [ "$1" = --version ]; then echo "mv (GNU coreutils) 9.4"; exit 0; fi',
    'args=(); T=0; for a in "$@"; do if [ "$a" = -T ]; then T=1; else args+=("$a"); fi; done',
    'if [ $T = 1 ] && [ -d "${args[${#args[@]}-1]}" ]; then echo "mv: cannot overwrite directory" >&2; exit 1; fi',
    'exec /bin/mv "${args[@]}"', ''].join('\n'));
  chmodSync(join(bin, 'mv'), 0o755);
  if (options.gnuMv === false) {
    writeFileSync(join(bin, 'gmv'), '#!/bin/bash\nexit 1\n', { mode: 0o755 });
  }
  const commands: string[] = [];
  const hooks: { beforeRun?: (command: string) => void; lose?: (command: string) => boolean; hang?: (command: string) => boolean;
    holdExit?: (command: string) => Promise<void> | undefined; afterInventory?: () => void;
    // The PTYs ListPtys reports, and spawns whose receipt never arrives although the command ran.
    inventory?: () => { ptyId: string }[]; loseSpawn?: (command: string) => boolean; hangConnect?: boolean } = {};
  // PTYs whose output was lost for good: the pod no longer has their history, so a reattach finds nothing.
  const reaped = new Set<string>();
  let machine = options.machineId ?? 'machine-1';
  let connects = 0, switchAfter = Infinity, ptys = 0;
  const peer = (): TerminalPeer => {
    let emit: ((event: Record<string, unknown>) => void) | undefined;
    const buffered: Record<string, unknown>[] = [];
    let end: (() => void) | undefined, lost = false;
    const deliver = (event: Record<string, unknown>) => emit ? emit(event) : buffered.push(event);
    return {
      async unary(method, input, submitted) {
        if (method !== 'SpawnPty') { if (method === 'ListPtys') queueMicrotask(() => hooks.afterInventory?.()); return method === 'ListPtys' ? { ptys: hooks.inventory?.() ?? [] } : {}; }
        submitted?.();
        const command = (input.process as { args: string[] }).args[3]!;
        commands.push(command);
        hooks.beforeRun?.(command);
        const drop = hooks.lose?.(command) ?? false;
        const ptyId = `pty-${++ptys}`;
        // A command that never starts and never ends, until the caller gives up on it.
        if (hooks.hang?.(command)) return { ptyId };
        const lostReceipt = hooks.loseSpawn?.(command) ?? false;
        execFile('/bin/bash', ['--noprofile', '--norc', '-c', command], { env: { ...process.env, HOME: join(root, 'home'), PATH: `${bin}:${process.env.PATH}:/sbin:/usr/sbin:/usr/bin:/bin` }, maxBuffer: 1 << 24 },
          async (error, stdout) => {
            // A lost result: the command's effects are applied but no output or exit is ever seen.
            if (drop) { reaped.add(ptyId); lost = true; end?.(); return; }
            deliver({ ptyData: { data: Buffer.from(stdout.replaceAll('\n', '\r\n')).toString('base64') } });
            await hooks.holdExit?.(command);
            const code = typeof error?.code === 'number' ? error.code : 0;
            deliver({ ptyExited: code ? { exitCode: code } : {} });
          });
        if (lostReceipt) throw new TerminalFailure('gateway_disconnected', true);
        return { ptyId };
      },
      stream(_method, input, event, signal) {
        if (typeof input.ptyId === 'string' && reaped.has(input.ptyId) && !lost) return Promise.reject(new TerminalFailure('terminal_stream_error'));
        emit = event;
        for (const queued of buffered.splice(0)) event(queued);
        return new Promise<void>((resolve, reject) => {
          end = resolve;
          if (lost) resolve();
          signal.addEventListener('abort', () => reject(new TerminalFailure('request_cancelled')), { once: true });
        });
      },
      close() {},
    };
  };
  const connector: TerminalConnector = { async connect(expected, signal) {
    // A gateway that never answers, until the caller gives up on it.
    if (hooks.hangConnect) await new Promise<void>((_, reject) => signal?.addEventListener('abort', () => reject(new TerminalFailure('request_cancelled')), { once: true }));
    if (++connects > switchAfter) machine = 'machine-2';
    if (expected !== undefined && expected !== machine) throw new TerminalFailure('machine_changed');
    return { machineId: machine, peer: peer() };
  } };
  const service = new TerminalService('bc-test', connector, 65536, options.maxResults ?? 32);
  const env = (): TransferEnv => ({ runner: service, scope: createWaitScope({ timeoutMs: 60000 }), agentId: 'bc-test' });
  return { root, home: join(root, 'home'), commands, hooks, service, env, remote: (name: string) => join(root, 'dst', name),
    switchMachineAfter: (count: number) => { switchAfter = count; }, switchMachineNow: () => { machine = 'machine-2'; } };
}

function localFile(name: string, bytes: Buffer) {
  const input = join(dir, 'input');
  mkdirSync(input, { recursive: true });
  writeFileSync(join(input, name), bytes);
  return input;
}
const noPayload = (result: unknown, ...secrets: (Buffer | string)[]) => {
  const text = JSON.stringify(result);
  for (const secret of secrets) expect(text).not.toContain(typeof secret === 'string' ? secret : secret.toString('base64').slice(0, 64));
};

test('uploads in positioned chunks, verifies on the VM, and keeps payload, local paths and raw machine id out of the result', { timeout: 60000 }, async () => {
  const f = vm(), bytes = randomBytes(UPLOAD_CHUNK_BYTES * 2 + 100), input = localFile('data.bin', bytes);
  const result = await putFile(f.env(), { settings: S(), localPath: join(input, 'data.bin'), remotePath: f.remote('data.bin'), overwrite: false });
  expect(result).toMatchObject({ status: 'transferred', operation: 'put_file', bytes: bytes.length, sha256: sha(bytes), chunksTotal: 3,
    chunksConfirmed: 3, chunksResent: 0, destinationVerified: true, stepsCompleted: ['preflight', 'chunks', 'verify', 'rename'] });
  // The same opaque label status and execute results use for the machine, never the raw identity.
  expect(result.machine).toBe(machineFingerprint('machine-1'));
  expect(typeof result.durationMs).toBe('number');
  expect(readFileSync(f.remote('data.bin')).equals(bytes)).toBe(true);
  expect(readdirSync(join(f.root, 'dst'))).toEqual(['data.bin']);
  expect(f.commands.every(command => Buffer.byteLength(command) < MAX_COMMAND_BYTES)).toBe(true);
  expect(Math.max(...f.commands.map(command => Buffer.byteLength(command)))).toBeLessThan(12000);
  noPayload(result, bytes, 'machine-1', input);
});

test('a chunk whose result was lost is resent and lands once, in place', { timeout: 60000 }, async () => {
  const f = vm(), bytes = randomBytes(UPLOAD_CHUNK_BYTES * 3), input = localFile('data.bin', bytes);
  let lost = false;
  // Chunk 1 is applied on the VM, then its output and exit are never observed.
  f.hooks.lose = command => { if (!lost && command.includes('XFER chunk 1 ok')) { lost = true; return true; } return false; };
  const result = await putFile(f.env(), { settings: S(), localPath: join(input, 'data.bin'), remotePath: f.remote('data.bin'), overwrite: false });
  expect(lost).toBe(true);
  expect(result).toMatchObject({ status: 'transferred', chunksTotal: 3, chunksConfirmed: 3, chunksResent: 1 });
  const stored = readFileSync(f.remote('data.bin'));
  expect(stored.length).toBe(bytes.length);
  expect(stored.equals(bytes)).toBe(true);
});

test('a machine change mid-transfer stops with what was done and leaves no destination', { timeout: 60000 }, async () => {
  const f = vm(), bytes = randomBytes(UPLOAD_CHUNK_BYTES * 3), input = localFile('data.bin', bytes);
  // Connects: destination probe, preflight, chunk 0, chunk 1; the next one is on another machine.
  f.switchMachineAfter(4);
  const result = await putFile(f.env(), { settings: S(), localPath: join(input, 'data.bin'), remotePath: f.remote('data.bin'), overwrite: false });
  expect(result).toMatchObject({ status: 'unfinished', reason: 'machine_changed', chunksTotal: 3, chunksConfirmed: 2, stepsCompleted: ['preflight'], failedChunk: 2 });
  expect(String(result.partPath)).toMatch(/\.part$/);
  expect(existsSync(f.remote('data.bin'))).toBe(false);
  expect(f.commands).toHaveLength(4);
  noPayload(result, 'machine-1', 'machine-2');
});

test('refuses an existing destination unless overwrite is set', { timeout: 60000 }, async () => {
  const f = vm(), bytes = randomBytes(500), input = localFile('data.bin', bytes);
  writeFileSync(f.remote('data.bin'), 'original');
  const refused = await putFile(f.env(), { settings: S(), localPath: join(input, 'data.bin'), remotePath: f.remote('data.bin'), overwrite: false });
  expect(refused).toMatchObject({ status: 'refused', reason: 'destination_exists', chunksConfirmed: 0 });
  expect(readFileSync(f.remote('data.bin'), 'utf8')).toBe('original');
  expect(readdirSync(join(f.root, 'dst'))).toEqual(['data.bin']);
  const replaced = await putFile(f.env(), { settings: S(), localPath: join(input, 'data.bin'), remotePath: f.remote('data.bin'), overwrite: true });
  expect(replaced).toMatchObject({ status: 'transferred', overwrite: true });
  expect(readFileSync(f.remote('data.bin')).equals(bytes)).toBe(true);
  // A directory that appears between the probe and the preflight is still refused by the preflight.
  f.hooks.beforeRun = command => { if (command.includes('XFER pre')) mkdirSync(f.remote('late')); };
  expect(await putFile(f.env(), { settings: S(), localPath: join(input, 'data.bin'), remotePath: f.remote('late'), overwrite: true }))
    .toMatchObject({ status: 'refused', reason: 'destination_is_directory' });
  delete f.hooks.beforeRun;
  expect(await putFile(f.env(), { settings: S(), localPath: join(input, 'data.bin'), remotePath: join(f.root, 'missing', 'x'), overwrite: false }))
    .toMatchObject({ status: 'refused', reason: 'directory_missing' });
});

test('a whole-file digest mismatch on the VM is never renamed into place', { timeout: 60000 }, async () => {
  const f = vm(), bytes = randomBytes(UPLOAD_CHUNK_BYTES + 10), input = localFile('data.bin', bytes);
  f.hooks.beforeRun = command => {
    if (!command.includes('XFER verify')) return;
    appendFileSync(readdirSync(join(f.root, 'dst')).map(name => join(f.root, 'dst', name)).find(path => path.endsWith('.part'))!, 'x');
  };
  const result = await putFile(f.env(), { settings: S(), localPath: join(input, 'data.bin'), remotePath: f.remote('data.bin'), overwrite: false });
  expect(result).toMatchObject({ status: 'unfinished', reason: 'digest_mismatch', chunksConfirmed: 2, stepsCompleted: ['preflight', 'chunks'] });
  expect(existsSync(f.remote('data.bin'))).toBe(false);
});

test('an unacknowledged rename is judged by the destination digest', { timeout: 60000 }, async () => {
  const f = vm(), bytes = randomBytes(300), input = localFile('data.bin', bytes);
  let lost = false;
  f.hooks.lose = command => { if (!lost && command.includes('XFER mv done')) { lost = true; return true; } return false; };
  const result = await putFile(f.env(), { settings: S(), localPath: join(input, 'data.bin'), remotePath: f.remote('data.bin'), overwrite: false });
  expect(lost).toBe(true);
  expect(result).toMatchObject({ status: 'transferred', finalStepWasUncertain: true, destinationVerified: true });
  expect(readFileSync(f.remote('data.bin')).equals(bytes)).toBe(true);
});

test('the per-file limit comes from the settings, in both directions, before any chunk moves', { timeout: 60000 }, async () => {
  const f = vm(), input = localFile('big.bin', Buffer.alloc(4097, 1)), settings = S({ maxFileBytes: 4096 });
  expect(await putFile(f.env(), { settings, localPath: join(input, 'big.bin'), remotePath: f.remote('big.bin'), overwrite: false }))
    .toMatchObject({ status: 'refused', reason: 'local_file_too_large', maxBytes: 4096 });
  expect(f.commands).toHaveLength(0);
  writeFileSync(f.remote('big.bin'), Buffer.alloc(4097, 2));
  expect(await getFile(f.env(), { settings, remotePath: f.remote('big.bin') }))
    .toMatchObject({ status: 'refused', reason: 'remote_file_too_large', maxBytes: 4096 });
  expect(f.commands).toHaveLength(1);
  // The same file fits under a larger limit.
  expect(await getFile(f.env(), { settings: S({ maxFileBytes: 4097 }), remotePath: f.remote('big.bin') })).toMatchObject({ status: 'transferred', bytes: 4097 });
});

test('get_file refusals that artifacts solve carry a hint, and the description steers deliverables to artifacts', { timeout: 60000 }, async () => {
  const f = vm();
  writeFileSync(f.remote('big.bin'), Buffer.alloc(1024 * 1024 + 1, 2));
  const connect = async (tools = ['*']) => {
    const server = new McpServer({ name: 'fixture', version: '1' });
    registerTerminalTools(server, PolicySchema.parse({ vm: { agentId: 'bc-test', files: { enabled: true, downloadDir: downloads() } }, terminal: { executeEnabled: true },
      defaultProfile: 'terminal', profiles: { terminal: { tools } } }), '', f.service);
    const client = new Client({ name: 'fixture-client', version: '1' });
    const [ct, st] = InMemoryTransport.createLinkedPair(); await server.connect(st); await client.connect(ct);
    return { client, server };
  };
  const withArtifacts = await connect();
  const fileOnly = await connect(['cursor_vm_get_file']);
  try {
    const big = await withArtifacts.client.callTool({ name: 'cursor_vm_get_file', arguments: { remotePath: f.remote('big.bin') } });
    expect(big.structuredContent).toMatchObject({ status: 'refused', reason: 'remote_file_too_large', maxBytes: 1024 * 1024,
      hint: expect.stringContaining('cursor_list_artifacts') });
    expect((big.structuredContent as { hint: string }).hint).toContain('vm.files.maxFileBytes');
    const description = (await withArtifacts.client.listTools()).tools.find(tool => tool.name === 'cursor_vm_get_file')!.description!;
    expect(description).toContain('logs or telemetry');
    expect(description.length).toBeLessThanOrEqual(432);
    // A profile that hides the artifact tools gets no pointer to them.
    const hidden = await fileOnly.client.callTool({ name: 'cursor_vm_get_file', arguments: { remotePath: f.remote('big.bin') } });
    expect(hidden.structuredContent).toMatchObject({ status: 'refused', reason: 'remote_file_too_large' });
    expect(hidden.structuredContent).not.toHaveProperty('hint');
  } finally {
    await withArtifacts.client.close(); await withArtifacts.server.close(); await fileOnly.client.close(); await fileOnly.server.close(); f.service.close();
  }
});

test('uploads only from the upload roots, and never a secret location', async () => {
  const f = vm(), input = localFile('data.bin', randomBytes(10));
  writeFileSync(join(dir, 'secret.txt'), 'outside');
  symlinkSync(join(dir, 'secret.txt'), join(input, 'link.txt'));
  const put = (localPath: string, over: Partial<FileSettings> = {}, remotePath = f.remote('a')) =>
    putFile(f.env(), { settings: S(over), localPath, remotePath, overwrite: false });
  expect(await put(join(input, 'data.bin'), { uploadRoots: [] })).toMatchObject({ status: 'refused', reason: 'upload_roots_empty' });
  expect(await put(join(dir, 'secret.txt'))).toMatchObject({ status: 'refused', reason: 'local_path_outside_upload_roots' });
  expect(await put(join(input, '..', 'secret.txt'))).toMatchObject({ reason: 'local_path_outside_upload_roots' });
  // A link inside the root resolves before the check.
  expect(await put(join(input, 'link.txt'))).toMatchObject({ reason: 'local_path_outside_upload_roots' });
  // Whole components: a sibling that merely shares the prefix is outside.
  mkdirSync(`${input}-evil`); writeFileSync(join(`${input}-evil`, 'x.bin'), 'x');
  expect(await put(join(`${input}-evil`, 'x.bin'))).toMatchObject({ reason: 'local_path_outside_upload_roots' });
  expect(await put(join(input, 'absent.bin'))).toMatchObject({ reason: 'local_file_absent' });
  expect(await put(join(input, 'data.bin'), {}, '/dst/bad\u0001name')).toMatchObject({ reason: 'remote_path_invalid' });
  // The secret check runs on the real path, before anything is read.
  const seen: string[] = [];
  local.secret = real => { seen.push(real); return 'ssh key'; };
  expect(await put(join(input, 'data.bin'))).toMatchObject({ status: 'refused', reason: 'local_path_secret' });
  expect(seen).toEqual([join(input, 'data.bin')]);
  // A secret-named link is refused on the path as given, whatever it points to.
  local.secret = undefined;
  symlinkSync(join(input, 'data.bin'), join(input, '.pypirc'));
  expect(await put(join(input, '.pypirc'))).toMatchObject({ status: 'refused', reason: 'local_path_secret' });
  expect(f.commands).toHaveLength(0);
});

test('an upload with no destination lands in the VM home, or in vm.files.remoteDir, under its local name', { timeout: 60000 }, async () => {
  const f = vm(), bytes = randomBytes(300), input = localFile('data.bin', bytes);
  const put = (over: Partial<FileSettings>, remotePath?: string) =>
    putFile(f.env(), { settings: S(over), localPath: join(input, 'data.bin'), overwrite: false, ...(remotePath !== undefined ? { remotePath } : {}) });
  const home = await put({});
  expect(home).toMatchObject({ status: 'transferred', remotePath: join(f.home, 'data.bin') });
  expect(readFileSync(join(f.home, 'data.bin')).equals(bytes)).toBe(true);
  expect(await put({ remoteDir: join(f.root, 'dst') })).toMatchObject({ status: 'transferred', remotePath: f.remote('data.bin') });
  expect(readFileSync(f.remote('data.bin')).equals(bytes)).toBe(true);
  expect(f.commands[0]).toContain('XFER dest');
  noPayload(home, bytes, 'machine-1');
  // `..` is left to the VM, which follows a symlink before it: link/.. is the link target's parent.
  mkdirSync(join(f.root, 'dst', 'sub', 'deep'), { recursive: true });
  symlinkSync(join(f.root, 'dst', 'sub', 'deep'), join(f.root, 'dst', 'link'));
  expect(await put({ remoteDir: join(f.root, 'dst') }, 'link/../up.bin')).toMatchObject({ status: 'transferred' });
  expect(existsSync(join(f.root, 'dst', 'sub', 'up.bin'))).toBe(true);
  expect(await put({}, `${join(f.root, 'dst', 'link')}/..`)).toMatchObject({ status: 'transferred' });
  expect(existsSync(join(f.root, 'dst', 'sub', 'data.bin'))).toBe(true);
});

test('an upload destination that is a folder, or relative, is settled on the VM', { timeout: 60000 }, async () => {
  const f = vm(), bytes = randomBytes(300), input = localFile('data.bin', bytes);
  mkdirSync(join(f.home, 'sub dir'));
  const put = (remotePath: string, over: Partial<FileSettings> = {}) =>
    putFile(f.env(), { settings: S(over), localPath: join(input, 'data.bin'), remotePath, overwrite: false });
  // An existing folder, with or without a trailing slash, receives the file under its local name.
  expect(await put(join(f.root, 'dst'))).toMatchObject({ status: 'transferred', remotePath: f.remote('data.bin') });
  rmSync(f.remote('data.bin'));
  expect(await put(`${join(f.root, 'dst')}/`)).toMatchObject({ remotePath: f.remote('data.bin') });
  // Relative to the VM home (spaces survive), or to vm.files.remoteDir.
  expect(await put('sub dir/')).toMatchObject({ remotePath: join(f.home, 'sub dir', 'data.bin') });
  expect(await put('sub dir/renamed.bin')).toMatchObject({ remotePath: join(f.home, 'sub dir', 'renamed.bin') });
  expect(await put('copy.bin', { remoteDir: join(f.root, 'dst') })).toMatchObject({ remotePath: f.remote('copy.bin') });
  expect(readFileSync(f.remote('copy.bin')).equals(bytes)).toBe(true);
  // A folder that does not exist is still refused by the preflight, and never created.
  expect(await put('missing/x.bin')).toMatchObject({ status: 'refused', reason: 'directory_missing' });
  expect(existsSync(join(f.home, 'missing'))).toBe(false);
  // A trailing slash on a path that is not a folder lands inside it only if it exists.
  expect(await put('nowhere/')).toMatchObject({ status: 'refused', reason: 'directory_missing' });
});

test('downloads through CR translation into the download folder, verifies locally, and renames instead of overwriting', { timeout: 60000 }, async () => {
  const f = vm(), bytes = Buffer.concat([randomBytes(DOWNLOAD_CHUNK_BYTES), Buffer.from('\r\n\n\r'), randomBytes(500)]);
  writeFileSync(f.remote('out.bin'), bytes);
  // The default folder does not exist yet: it is the one folder created on demand, privately.
  expect(existsSync(downloads())).toBe(false);
  const result = await getFile(f.env(), { settings: S(), remotePath: f.remote('out.bin') });
  expect(result).toMatchObject({ status: 'transferred', operation: 'get_file', bytes: bytes.length, sha256: sha(bytes), chunksTotal: 2,
    chunksConfirmed: 2, localPath: join(downloads(), 'out.bin'), quarantine: 'off', localDigestVerified: true, remotePath: f.remote('out.bin') });
  expect(result).not.toHaveProperty('renamed');
  expect(statSync(downloads()).mode & 0o777).toBe(0o700);
  expect(readFileSync(join(downloads(), 'out.bin')).equals(bytes)).toBe(true);
  noPayload(result, bytes, 'machine-1');
  const again = await getFile(f.env(), { settings: S(), remotePath: f.remote('out.bin') });
  expect(again).toMatchObject({ status: 'transferred', localPath: join(downloads(), 'out (1).bin'), renamed: true });
  expect(readFileSync(join(downloads(), 'out.bin')).equals(bytes)).toBe(true);
  expect(readFileSync(join(downloads(), 'out (1).bin')).equals(bytes)).toBe(true);
  expect(readdirSync(downloads()).sort()).toEqual(['out (1).bin', 'out.bin']);
  // fail mode refuses the taken name before anything moves.
  const before = f.commands.length;
  expect(await getFile(f.env(), { settings: S({ onCollision: 'fail' }), remotePath: f.remote('out.bin') })).toMatchObject({ status: 'refused', reason: 'local_file_exists' });
  expect(f.commands.length).toBe(before);
  expect(readdirSync(downloads())).toHaveLength(2);
});

test.each(['success', 'off', 'wrong-host', 'swapped', 'lost-trailer', 'corrupt', 'forbidden'])(
  'direct download %s preserves target, digest, grants and publication', async scenario => {
    const machineId = 'tenant/cluster/abc';
    const f = vm({ machineId }), bytes = randomBytes(37_000), path = f.remote('out.bin');
    writeFileSync(path, bytes);
    mkdirSync(downloads());
    writeFileSync(join(downloads(), 'out.bin'), 'original');
    const commit = 'b'.repeat(40);
    const server = new McpServer({ name: 'fixture', version: '1' });
    const policy = PolicySchema.parse({ maxResponseBytes: 1024, vm: { agentId: 'bc-test', files: { enabled: true, downloadDir: downloads() } },
      terminal: { executeEnabled: true }, defaultProfile: 'p', profiles: { p: { tools: ['*'],
        experimental: { directDownloads: scenario === 'off' ? false : { commit } } } } });
    let lookups = 0;
    const host = 'tenant-pod-abc-1234.cluster.cursorvm.com';
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      const route = new URL(String(url));
      expect(init?.redirect).toBe('error');
      if (route.origin === 'https://api2.cursor.sh') {
        if (route.pathname.endsWith('exchange_user_api_key')) return Response.json({ accessToken: 'private-access' });
        if (route.pathname.endsWith('/GetMachine')) {
          const podId = ++lookups === 2 && scenario === 'swapped' ? 'replacement' : 'abc';
          return Response.json({ machine: { pod: { tenantId: 'tenant', cluster: 'cluster', podId } } });
        }
        expect(route.pathname).toMatch(/GetCursorFilesUrl$/);
        expect(JSON.parse(String(init?.body))).toEqual({ bcId: 'bc-test', commit });
        return Response.json({ host: scenario === 'wrong-host' ? 'other.example' : host, port: 443,
          connectionToken: 'private-file', headers: [{ key: 'x-test', value: 'private-routing' }] });
      }
      expect(route.href).toBe('https://' + host + '/cursor_files.v1.CursorFilesService/Read');
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer private-file');
      expect(JSON.parse(Buffer.from(init?.body as Uint8Array).subarray(5).toString())).toEqual({ path, limit: String(bytes.length) });
      if (scenario === 'forbidden') return Response.json({ message: 'private-error' }, { status: 403 });
      const sent = scenario === 'corrupt' ? Buffer.alloc(bytes.length) : bytes;
      const frames = [sent.subarray(0, 8000), sent.subarray(8000)].map(data =>
        connectBody({ stamp: 'stamp', totalBytes: String(bytes.length), chunk: data.toString('base64') }));
      if (scenario !== 'lost-trailer') { const end = connectBody({}); end[0] = 2; frames.push(end); }
      return new Response(Buffer.concat(frames), { headers: { 'content-type': 'application/connect+json' } });
    });
    const check = vi.fn(async () => {});
    registerTerminalTools(server, policy, 'private-key', f.service, { assert: check, assertManagedRead: check }, undefined, fetcher);
    const client = new Client({ name: 'fixture-client', version: '1' });
    const [ct, st] = InMemoryTransport.createLinkedPair(); await server.connect(st); await client.connect(ct);
    local.mark = async () => 'set';
    try {
      const result = await client.callTool({ name: 'cursor_vm_get_file', arguments: { remotePath: path, transport: 'direct' } });
      noPayload(result, bytes, machineId, 'private-access', 'private-file', 'private-key', 'private-routing', 'private-error');
      expect(readFileSync(join(downloads(), 'out.bin'), 'utf8')).toBe('original');
      expect(f.commands.some(cmd => cmd.includes('XFER data'))).toBe(false);
      if (scenario === 'success') {
        expect(check).toHaveBeenCalledOnce();
        expect(lookups).toBe(2);
        expect(result.structuredContent).toMatchObject({ status: 'transferred', machine: machineFingerprint(machineId), transport: 'direct',
          sha256: sha(bytes), renamed: true, quarantine: 'set', localDigestVerified: true, stepsCompleted: ['preflight', 'chunks', 'verify', 'write'] });
        expect(readFileSync(join(downloads(), 'out (1).bin')).equals(bytes)).toBe(true);
      } else {
        expect(readdirSync(downloads())).toEqual(['out.bin']);
        if (scenario === 'off') {
          expect(result.isError).toBe(true);
          expect(fetcher).not.toHaveBeenCalled();
          expect(f.commands).toEqual([]);
        } else {
          const reason = ({ 'wrong-host': 'unsupported_file_endpoint', swapped: 'machine_changed',
            corrupt: 'digest_mismatch', forbidden: 'forbidden', 'lost-trailer': 'invalid_response' } as Record<string, string>)[scenario];
          expect(result.structuredContent).toMatchObject({ status: 'unfinished', reason });
          if (scenario === 'wrong-host') expect(fetcher).toHaveBeenCalledTimes(3);
        }
      }
    } finally { await client.close(); await server.close(); f.service.close(); }
  });

test('a download needs a destination folder, and names that cannot be file names are refused', { timeout: 60000 }, async () => {
  const f = vm();
  writeFileSync(f.remote('out.bin'), 'x');
  expect(await getFile(f.env(), { settings: S({ downloadDir: undefined, downloadRoots: [] }), remotePath: f.remote('out.bin') }))
    .toMatchObject({ status: 'refused', reason: 'download_dir_not_configured' });
  // A default download folder that is a regular file is unusable, not a file name.
  writeFileSync(join(dir, 'not-a-folder'), 'x');
  expect(await getFile(f.env(), { settings: S({ downloadDir: join(dir, 'not-a-folder'), downloadRoots: [dir] }), remotePath: f.remote('out.bin') }))
    .toMatchObject({ status: 'refused', reason: 'local_directory_missing' });
  const get = (localPath: string) => getFile(f.env(), { settings: S(), remotePath: f.remote('out.bin'), localPath });
  for (const bad of ['sub\u0001name', 'x'.repeat(256), 'é'.repeat(128)])
    expect(await get(bad)).toMatchObject({ status: 'refused', reason: 'local_name_invalid' });
  expect(f.commands).toHaveLength(0);
});

test('a relative remote path resolves against the VM home, spaces included, or against vm.files.remoteDir without asking', { timeout: 60000 }, async () => {
  const f = vm();
  mkdirSync(join(f.home, 'my notes'));
  writeFileSync(join(f.home, 'my notes', 'a b.txt'), 'hello');
  const viaHome = await getFile(f.env(), { settings: S(), remotePath: 'my notes/a b.txt' });
  expect(viaHome).toMatchObject({ status: 'transferred', remotePath: join(f.home, 'my notes', 'a b.txt'), localPath: join(downloads(), 'a b.txt') });
  expect(readFileSync(join(downloads(), 'a b.txt'), 'utf8')).toBe('hello');
  expect(f.commands[0]).toContain('XFER dest');
  expect(f.commands).toHaveLength(3);
  // With remoteDir set there is nothing to ask: preflight and one chunk.
  writeFileSync(f.remote('here.txt'), 'dst');
  const before = f.commands.length;
  expect(await getFile(f.env(), { settings: S({ remoteDir: join(f.root, 'dst') }), remotePath: 'here.txt' }))
    .toMatchObject({ status: 'transferred', remotePath: f.remote('here.txt') });
  expect(f.commands.length - before).toBe(2);
  // A path that is only a folder name is refused up front; a missing file is refused by the preflight.
  expect(await getFile(f.env(), { settings: S(), remotePath: 'folder/' })).toMatchObject({ status: 'refused', reason: 'remote_path_invalid' });
  expect(await getFile(f.env(), { settings: S(), remotePath: 'nothing.txt' })).toMatchObject({ status: 'refused', reason: 'remote_file_absent' });
});

test('localPath names a file or an existing folder, relative to the download folder', { timeout: 60000 }, async () => {
  const f = vm();
  writeFileSync(f.remote('out.bin'), 'payload');
  mkdirSync(join(downloads(), 'sub'), { recursive: true });
  const get = (localPath: string, over: Partial<FileSettings> = {}) => getFile(f.env(), { settings: S(over), remotePath: f.remote('out.bin'), localPath });
  // An existing folder, with or without the trailing separator, receives the file under its remote name.
  expect(await get('sub')).toMatchObject({ status: 'transferred', localPath: join(downloads(), 'sub', 'out.bin') });
  expect(await get(`${join(downloads(), 'sub')}/`)).toMatchObject({ localPath: join(downloads(), 'sub', 'out (1).bin'), renamed: true });
  // Otherwise the last component is the file name, relative or absolute.
  expect(await get('renamed.txt')).toMatchObject({ localPath: join(downloads(), 'renamed.txt') });
  expect(await get(join(downloads(), 'sub', 'abs.txt'))).toMatchObject({ localPath: join(downloads(), 'sub', 'abs.txt') });
  expect(readFileSync(join(downloads(), 'sub', 'abs.txt'), 'utf8')).toBe('payload');
  // Only the download folder itself is ever created.
  expect(await get('missing/file.txt')).toMatchObject({ status: 'refused', reason: 'local_directory_missing' });
  expect(await get('missing/')).toMatchObject({ status: 'refused', reason: 'local_directory_missing' });
  expect(existsSync(join(downloads(), 'missing'))).toBe(false);
  // A root list wider than the download folder lets a call land elsewhere inside it.
  const elsewhere = join(dir, 'elsewhere');
  mkdirSync(elsewhere);
  expect(await get(join(elsewhere, 'x.txt'), { downloadRoots: [downloads(), elsewhere] })).toMatchObject({ localPath: join(elsewhere, 'x.txt') });
});

test('a download lands only inside a download root, compared on whole components and after links resolve', { timeout: 60000 }, async () => {
  const f = vm(), outside = join(dir, 'outside'), sibling = `${downloads()}-evil`;
  writeFileSync(f.remote('out.bin'), 'payload');
  mkdirSync(downloads()); mkdirSync(outside); mkdirSync(sibling);
  symlinkSync(outside, join(downloads(), 'link'));
  const get = (localPath: string) => getFile(f.env(), { settings: S(), remotePath: f.remote('out.bin'), localPath });
  for (const localPath of [join(outside, 'x.bin'), join(sibling, 'x.bin'), `${sibling}/`, join(downloads(), '..', 'x.bin'), 'link/x.bin', 'link', 'link/', '../outside/x.bin'])
    expect(await get(localPath), localPath).toMatchObject({ status: 'refused', reason: 'local_path_outside_download_roots' });
  expect(readdirSync(outside)).toEqual([]);
  expect(readdirSync(sibling)).toEqual([]);
  expect(f.commands).toHaveLength(0);
  expect(await getFile(f.env(), { settings: S({ downloadRoots: [] }), remotePath: f.remote('out.bin') })).toMatchObject({ reason: 'local_path_outside_download_roots' });
});

test('the quarantine mark goes on the partial before it is published, and a failed mark does not fail the download', { timeout: 60000 }, async () => {
  const f = vm();
  writeFileSync(f.remote('out.bin'), 'payload');
  const marked: { path: string; finalExisted: boolean }[] = [];
  local.mark = async path => { marked.push({ path, finalExisted: existsSync(join(downloads(), 'out.bin')) }); return 'set'; };
  const get = (over: Partial<FileSettings> = {}) => getFile(f.env(), { settings: S({ quarantine: true, ...over }), remotePath: f.remote('out.bin') });
  expect(await get()).toMatchObject({ status: 'transferred', quarantine: 'set' });
  expect(marked).toHaveLength(1);
  expect(marked[0]!.finalExisted).toBe(false);
  expect(marked[0]!.path.startsWith(join(downloads(), '.out.bin.cursor-mcp-'))).toBe(true);
  expect(marked[0]!.path.endsWith('.partial')).toBe(true);
  local.mark = async () => 'failed';
  expect(await get({ onCollision: 'rename' })).toMatchObject({ status: 'transferred', quarantine: 'failed', localPath: join(downloads(), 'out (1).bin') });
  local.mark = async () => { throw new Error('boom'); };
  expect(await get()).toMatchObject({ status: 'transferred', quarantine: 'failed' });
  local.mark = async () => 'unsupported';
  expect(await get()).toMatchObject({ status: 'transferred', quarantine: 'unsupported' });
  // Switched off, nothing is marked.
  local.mark = async () => { throw new Error('must not be called'); };
  expect(await get({ quarantine: false })).toMatchObject({ status: 'transferred', quarantine: 'off' });
  expect(readdirSync(downloads()).filter(name => name.endsWith('.partial'))).toEqual([]);
});

test('names are numbered before the last dot, a name taken after the check moves on to the next number, and fail mode refuses', async () => {
  const folder = join(dir, 'numbered');
  mkdirSync(folder);
  const bytes = Buffer.from('x'), guard = { stop: () => undefined, valid: async () => true };
  const write = (name: string, over: Partial<LocalDestination> = {}) =>
    writeLocalFile({ dir: folder, name, index: 0, onCollision: 'rename', quarantine: false, ...over }, bytes, guard);
  writeFileSync(join(folder, 'a.tar.gz'), 'taken'); writeFileSync(join(folder, '.bashrc'), 'taken'); writeFileSync(join(folder, 'noext'), 'taken');
  writeFileSync(join(folder, 'a.tar (1).gz'), 'taken');
  expect(await write('a.tar.gz')).toEqual({ ok: true, path: join(folder, 'a.tar (2).gz'), renamed: true, quarantine: 'off' });
  expect(await write('.bashrc')).toMatchObject({ ok: true, path: join(folder, '.bashrc (1)'), renamed: true });
  expect(await write('noext')).toMatchObject({ path: join(folder, 'noext (1)') });
  // The advisory check saw nothing taken (index 0), but the name is taken by publish time.
  expect(await write('noext', { index: 0 })).toMatchObject({ path: join(folder, 'noext (2)') });
  expect(await write('fresh.txt')).toMatchObject({ path: join(folder, 'fresh.txt'), renamed: false });
  expect(await write('fresh.txt', { onCollision: 'fail' })).toEqual({ ok: false, reason: 'local_file_exists' });
  expect(readFileSync(join(folder, 'fresh.txt'), 'utf8')).toBe('x');
  expect(readdirSync(folder).filter(name => name.endsWith('.partial'))).toEqual([]);
  // The advisory check gives up after 999 numbers.
  const f = vm();
  writeFileSync(f.remote('full.txt'), 'x');
  const crowded = S({ downloadDir: folder, downloadRoots: [folder] });
  writeFileSync(join(folder, 'full.txt'), 'taken');
  for (let n = 1; n <= 999; n++) writeFileSync(join(folder, `full (${n}).txt`), 'taken');
  expect(await getFile(f.env(), { settings: crowded, remotePath: f.remote('full.txt') })).toMatchObject({ status: 'refused', reason: 'local_file_exists' });
});

test('a download whose content changes mid-transfer fails the digest and writes nothing', { timeout: 60000 }, async () => {
  const f = vm(), bytes = randomBytes(DOWNLOAD_CHUNK_BYTES + 100);
  writeFileSync(f.remote('out.bin'), bytes);
  f.hooks.beforeRun = command => {
    if (command.includes('XFER data 1')) writeFileSync(f.remote('out.bin'), Buffer.concat([bytes.subarray(0, DOWNLOAD_CHUNK_BYTES), randomBytes(100)]));
  };
  expect(await getFile(f.env(), { settings: S(), remotePath: f.remote('out.bin') })).toMatchObject({ status: 'unfinished', reason: 'digest_mismatch' });
  expect(readdirSync(downloads())).toEqual([]);
});

test('a download of a file that only grows copies the bytes the preflight measured', { timeout: 60000 }, async () => {
  const f = vm(), bytes = randomBytes(DOWNLOAD_CHUNK_BYTES + 100);
  writeFileSync(f.remote('log.bin'), bytes);
  f.hooks.beforeRun = command => {
    if (command.includes('XFER data 1')) appendFileSync(f.remote('log.bin'), randomBytes(500));
  };
  const got = await getFile(f.env(), { settings: S(), remotePath: f.remote('log.bin') });
  expect(got).toMatchObject({ status: 'transferred', bytes: bytes.length });
  expect(readFileSync((got as { localPath: string }).localPath).equals(bytes)).toBe(true);
});

test('tools register only with the grants execute needs, and put and get run through the MCP surface', { timeout: 60000 }, async () => {
  const f = vm(), bytes = randomBytes(UPLOAD_CHUNK_BYTES + 7), input = localFile('data.bin', bytes);
  const names = (policy: Record<string, unknown>) =>
    registerTerminalTools(new McpServer({ name: 'fixture', version: '1' }), PolicySchema.parse(policy), '', f.service).filter(name => name.endsWith('_file'));
  const terminal = { executeEnabled: true }, vmFiles = { agentId: 'bc-test', files: { enabled: true } }, profile = { terminal: { tools: ['*'] } };
  expect(names({ vm: vmFiles, terminal, defaultProfile: 'terminal', profiles: profile }))
    .toEqual(['cursor_vm_put_file', 'cursor_vm_get_file']);
  // Both directions need vm.files.enabled and terminal.executeEnabled; deleteEnabled is not required.
  expect(names({ vm: { agentId: 'bc-test' }, terminal, deleteEnabled: true, defaultProfile: 'terminal', profiles: profile })).toEqual([]);
  expect(names({ vm: vmFiles, defaultProfile: 'terminal', profiles: profile })).toEqual([]);
  expect(names({ vm: vmFiles, terminal: { executeEnabled: false }, deleteEnabled: true, defaultProfile: 'terminal', profiles: profile })).toEqual([]);
  expect(names({ vm: vmFiles, terminal, defaultProfile: 'terminal', profiles: { terminal: { tools: ['cursor_vm_get_file'] } } }))
    .toEqual(['cursor_vm_get_file']);
  expect(names({ deleteEnabled: true })).toEqual([]);

  const server = new McpServer({ name: 'fixture', version: '1' });
  registerTerminalTools(server, PolicySchema.parse({ terminal, vm: { ...vmFiles, files: { enabled: true, inputRoot: input, downloadDir: downloads() } },
    defaultProfile: 'terminal', profiles: profile }), '', f.service);
  const client = new Client({ name: 'fixture-client', version: '1' });
  const [ct, st] = InMemoryTransport.createLinkedPair(); await server.connect(st); await client.connect(ct);
  try {
    // A pinned target refuses another agent before any bytes move.
    expect((await client.callTool({ name: 'cursor_vm_put_file', arguments: { agentId: 'bc-other', localPath: join(input, 'data.bin'), remotePath: f.remote('data.bin') } })).structuredContent)
      .toMatchObject({ status: 'target_mismatch', agentId: 'bc-other' });
    expect(existsSync(f.remote('data.bin'))).toBe(false);
    // No prior status, wake or session_list: the transfer acquires its own context.
    const put = await client.callTool({ name: 'cursor_vm_put_file', arguments: { localPath: join(input, 'data.bin'), remotePath: f.remote('data.bin') } });
    expect(put.structuredContent).toMatchObject({ status: 'transferred', agentId: 'bc-test', bytes: bytes.length });
    expect(readFileSync(f.remote('data.bin')).equals(bytes)).toBe(true);
    const get = await client.callTool({ name: 'cursor_vm_get_file', arguments: { remotePath: f.remote('data.bin'), localPath: 'copy.bin' } });
    expect(get.structuredContent).toMatchObject({ status: 'transferred', localPath: join(downloads(), 'copy.bin') });
    expect(readFileSync(join(downloads(), 'copy.bin')).equals(bytes)).toBe(true);
    const text = (get.content as Array<{ text: string }>)[0]!.text;
    expect(text).toContain('"status":"transferred"');
    expect(text).not.toContain(bytes.toString('base64').slice(0, 64));
  } finally { await client.close(); await server.close(); f.service.close(); }
});

test.each([undefined, false, true])('checks overwrite before remote commands with allowFileOverwrite=%s', { timeout: 60000 }, async allowFileOverwrite => {
  for (const deleteEnabled of [false, true]) {
    const f = vm(), old = randomBytes(64), next = randomBytes(64), input = localFile('data.bin', next);
    writeFileSync(f.remote('data.bin'), old);
    const server = new McpServer({ name: 'fixture', version: '1' });
    registerTerminalTools(server, PolicySchema.parse({ deleteEnabled, vm: { agentId: 'bc-test', files: { enabled: true, inputRoot: input } }, terminal: { executeEnabled: true },
      defaultProfile: 'terminal', profiles: { terminal: { allowFileOverwrite, tools: ['*'] } } }), '', f.service);
    const client = new Client({ name: 'fixture-client', version: '1' });
    const [ct, st] = InMemoryTransport.createLinkedPair(); await server.connect(st); await client.connect(ct);
    try {
      await client.callTool({ name: 'cursor_vm_status', arguments: {} });
      const before = f.commands.length;
      const put = await client.callTool({ name: 'cursor_vm_put_file', arguments: { localPath: join(input, 'data.bin'), remotePath: f.remote('data.bin'), overwrite: true } });
      if (allowFileOverwrite ?? deleteEnabled) {
        expect(put.structuredContent).toMatchObject({ status: 'transferred' });
        expect(readFileSync(f.remote('data.bin')).equals(next)).toBe(true);
      } else {
        const reason = allowFileOverwrite === false ? 'overwrite_disabled' : 'overwrite_requires_delete_enabled';
        expect(put.structuredContent).toMatchObject({ status: 'refused', reason, overwrite: true });
        // With no destination named there is nothing to echo.
        const bare = await client.callTool({ name: 'cursor_vm_put_file', arguments: { localPath: join(input, 'data.bin'), overwrite: true } });
        expect(bare.structuredContent).toMatchObject({ status: 'refused', reason });
        expect(bare.structuredContent).not.toHaveProperty('remotePath');
        expect(f.commands.length).toBe(before);
        expect(readFileSync(f.remote('data.bin')).equals(old)).toBe(true);
      }
    } finally { await client.close(); await server.close(); f.service.close(); }
  }
});

test('file tools are local or remote writes: not destructive, and read:* does not grant them', async () => {
  const f = vm(), input = localFile('data.bin', randomBytes(8));
  const policy = (tools: string[]) => PolicySchema.parse({ vm: { agentId: 'bc-test', files: { enabled: true, inputRoot: input } },
    terminal: { executeEnabled: true }, defaultProfile: 'terminal', profiles: { terminal: { tools } } });
  const readOnly = registerTerminalTools(new McpServer({ name: 'fixture', version: '1' }), policy(['read:*']), '', f.service);
  expect(readOnly).toContain('cursor_vm_status');
  expect(readOnly.filter(name => name.endsWith('_file'))).toEqual([]);
  const server = new McpServer({ name: 'fixture', version: '1' });
  registerTerminalTools(server, policy(['cursor_vm_put_file', 'cursor_vm_get_file']), '', f.service);
  const client = new Client({ name: 'fixture-client', version: '1' });
  const [ct, st] = InMemoryTransport.createLinkedPair(); await server.connect(st); await client.connect(ct);
  try {
    const tools = (await client.listTools()).tools;
    expect(tools.map(tool => tool.name).sort()).toEqual(['cursor_vm_get_file', 'cursor_vm_put_file']);
    for (const tool of tools) expect(tool.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
  } finally { await client.close(); await server.close(); f.service.close(); }
});

test('transfer output stays private: status, read and cancel never expose an in-flight transfer command, even with its exit held open', { timeout: 60000 }, async () => {
  const f = vm(), bytes = randomBytes(300);
  writeFileSync(f.remote('out.bin'), bytes);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  f.hooks.holdExit = command => command.includes('XFER data 0') ? gate : undefined;
  const server = new McpServer({ name: 'fixture', version: '1' });
  registerTerminalTools(server, PolicySchema.parse({ deleteEnabled: true, vm: { agentId: 'bc-test', files: { enabled: true, downloadDir: downloads() } }, terminal: { executeEnabled: true },
    defaultProfile: 'terminal', profiles: { terminal: { tools: ['*'] } } }), '', f.service);
  const client = new Client({ name: 'fixture-client', version: '1' });
  const [ct, st] = InMemoryTransport.createLinkedPair(); await server.connect(st); await client.connect(ct);
  try {
    const first = (await client.callTool({ name: 'cursor_vm_status', arguments: {} })).structuredContent as { sessionId: string };
    const pending = client.callTool({ name: 'cursor_vm_get_file', arguments: { remotePath: f.remote('out.bin') } });
    const internals = (f.service as unknown as { internals: Map<string, { output: { length: number } }> }).internals;
    // Chunk 0's data line has been delivered; only its exit event is withheld.
    await vi.waitFor(() => expect([...internals.values()].some(op => op.output.length > 0)).toBe(true));
    const id = [...internals.keys()][0]!;
    const status = (await client.callTool({ name: 'cursor_vm_status', arguments: {} })).structuredContent;
    expect(status).toMatchObject({ activeCommandId: null, retainedResults: 0, transferActive: true });
    expect(JSON.stringify(status)).not.toContain(id);
    for (const name of ['cursor_terminal_read', 'cursor_terminal_cancel']) {
      const result = await client.callTool({ name, arguments: { sessionId: first.sessionId, commandId: id } });
      expect(result.structuredContent).toMatchObject({ status: 'not_retained' });
      expect(JSON.stringify(result)).not.toMatch(/XFER|internal-/);
    }
    // The cancel attempt did not touch the transfer, and a second command is told why it waits.
    const busy = await f.service.handle({ operation: 'execute', sessionId: first.sessionId, commandId: 'other', command: 'true', timeoutMs: 1000 });
    expect(busy).toMatchObject({ status: 'busy', activeCommandId: null, reason: 'file_transfer_in_progress' });
    release();
    expect((await pending).structuredContent).toMatchObject({ status: 'transferred' });
    expect(readFileSync(join(downloads(), 'out.bin')).equals(bytes)).toBe(true);
    // Once finished, the record is reclaimed rather than released: no ID replays, nothing counts toward released results.
    const after = (await client.callTool({ name: 'cursor_vm_status', arguments: {} })).structuredContent;
    expect(after).toMatchObject({ activeCommandId: null, retainedResults: 0, releasedResults: 0 });
    expect(after).not.toHaveProperty('transferActive');
    expect(await f.service.handle({ operation: 'read', sessionId: first.sessionId, commandId: id })).toMatchObject({ status: 'not_retained' });
    expect(await f.service.handle({ operation: 'cancel', sessionId: first.sessionId, commandId: id, forget: true })).toMatchObject({ status: 'not_retained' });
    expect(await f.service.handle({ operation: 'reset', sessionId: first.sessionId })).toMatchObject({ status: 'reset', carriedResults: 0 });
  } finally { release(); await client.close(); await server.close(); f.service.close(); }
});

test('two uploads to one path stage privately, so an interleaved upload cannot empty the other', { timeout: 60000 }, async () => {
  const f = vm(), a = randomBytes(UPLOAD_CHUNK_BYTES + 5), b = randomBytes(700);
  const input = localFile('a.bin', a); localFile('b.bin', b);
  const env = f.env(), real = env.runner;
  let second: Record<string, unknown> | undefined;
  // The first upload's slot is free between its verify and its rename; the second runs completely in that gap.
  env.runner = { async runPinned(command, timeoutMs, machine, scope) {
    if (command.includes('XFER mv') && !second)
      second = await putFile(f.env(), { settings: S(), localPath: join(input, 'b.bin'), remotePath: f.remote('data.bin'), overwrite: true });
    return real.runPinned(command, timeoutMs, machine, scope);
  } };
  const first = await putFile(env, { settings: S(), localPath: join(input, 'a.bin'), remotePath: f.remote('data.bin'), overwrite: true });
  expect(second).toMatchObject({ status: 'transferred' });
  expect(first).toMatchObject({ status: 'transferred', destinationVerified: true });
  expect(readFileSync(f.remote('data.bin')).equals(a)).toBe(true);
  expect(readdirSync(join(f.root, 'dst'))).toEqual(['data.bin']);
});

test('the rename targets exactly the destination path, so a directory that appears there receives nothing', { timeout: 60000 }, async () => {
  for (const overwrite of [false, true]) {
    const f = vm(), input = localFile('data.bin', randomBytes(300));
    f.hooks.beforeRun = command => { if (command.includes('XFER mv')) mkdirSync(f.remote('data.bin')); };
    const result = await putFile(f.env(), { settings: S(), localPath: join(input, 'data.bin'), remotePath: f.remote('data.bin'), overwrite });
    expect(result).toMatchObject({ status: 'unfinished', reason: 'rename_destination_is_directory' });
    expect(readdirSync(f.remote('data.bin'))).toEqual([]);
    rmSync(dir, { recursive: true, force: true }); mkdirSync(dir);
  }
});

test('uploads with Homebrew gmv and gsha256sum when unprefixed tools fail', async () => {
  const f = vm(), input = localFile('data.bin', Buffer.from('portable'));
  const bin = join(dir, 'bin');
  renameSync(join(bin, 'mv'), join(bin, 'gmv'));
  for (const name of ['mv', 'sha256sum']) writeFileSync(join(bin, name), '#!/bin/bash\nexit 1\n', { mode: 0o755 });
  writeFileSync(join(bin, 'gsha256sum'), '#!/bin/bash\nexec shasum -a 256\n', { mode: 0o755 });
  expect(await putFile(f.env(), { settings: S(), localPath: join(input, 'data.bin'), remotePath: f.remote('data.bin'), overwrite: false }))
    .toMatchObject({ status: 'transferred', destinationVerified: true });
});

test('a VM without GNU mv is refused before anything is staged', { timeout: 60000 }, async () => {
  const f = vm({ gnuMv: false }), input = localFile('data.bin', randomBytes(10));
  expect(await putFile(f.env(), { settings: S(), localPath: join(input, 'data.bin'), remotePath: f.remote('data.bin'), overwrite: false }))
    .toMatchObject({ status: 'refused', reason: 'tool_missing' });
  expect(readdirSync(join(f.root, 'dst'))).toEqual([]);
});

test('a machine replaced during a chunk is reported as a machine change, not an output failure', { timeout: 60000 }, async () => {
  const f = vm(), bytes = randomBytes(UPLOAD_CHUNK_BYTES * 2), input = localFile('data.bin', bytes);
  f.hooks.lose = command => { if (command.includes('XFER chunk 1 ok')) { f.switchMachineNow(); return true; } return false; };
  const result = await putFile(f.env(), { settings: S(), localPath: join(input, 'data.bin'), remotePath: f.remote('data.bin'), overwrite: false });
  expect(result).toMatchObject({ status: 'unfinished', reason: 'machine_changed', failedChunk: 1, chunksConfirmed: 1, chunksResent: 0 });
});

test('a machine replaced after an unacknowledged rename keeps the fact that the rename may have run', { timeout: 60000 }, async () => {
  const f = vm(), input = localFile('data.bin', randomBytes(300));
  f.hooks.lose = command => command.includes('XFER mv done');
  // Once the lost rename's cleanup has listed the PTYs, the machine is replaced before the destination check connects.
  f.hooks.afterInventory = () => f.switchMachineNow();
  const result = await putFile(f.env(), { settings: S(), localPath: join(input, 'data.bin'), remotePath: f.remote('data.bin'), overwrite: false });
  expect(result).toMatchObject({ status: 'unfinished', reason: 'machine_changed', renameMayHaveRun: true, destinationChecked: false });
  // The lost rename's shell finishes on its own schedule; it did run, which is what renameMayHaveRun must not deny.
  await vi.waitFor(() => expect(existsSync(f.remote('data.bin'))).toBe(true), { timeout: 5000 });
});

test('a transfer whose spawn receipt was lost on a VM with a live shell is released by reset, without exposing an ID', { timeout: 60000 }, async () => {
  const f = vm(), input = localFile('data.bin', randomBytes(300));
  // The inventory is never empty (an interactive shell), so the unidentified private command can never be shown absent.
  f.hooks.inventory = () => [{ ptyId: 'shell' }];
  f.hooks.loseSpawn = () => true;
  const put = () => putFile(f.env(), { settings: S(), localPath: join(input, 'data.bin'), remotePath: f.remote('data.bin'), overwrite: false });
  expect(await put()).toMatchObject({ status: 'unfinished' });
  const execute = (commandId: string) => f.service.handle({ operation: 'execute', sessionId: f.service.sessionId, commandId, command: 'true', timeoutMs: 5000 });
  expect(await execute('a')).toMatchObject({ status: 'busy', activeCommandId: null, reason: 'file_transfer_in_progress' });
  expect(await put()).toMatchObject({ status: 'refused', reason: 'terminal_busy' });
  // Neither of the caller's public releases can name the private command.
  expect(await f.service.handle({ operation: 'cancel', sessionId: f.service.sessionId, commandId: 'a', forget: true })).toMatchObject({ status: 'not_retained' });
  expect(await execute('b')).toMatchObject({ status: 'busy' });
  const reset = await f.service.handle({ operation: 'reset', sessionId: f.service.sessionId });
  expect(reset).toMatchObject({ status: 'reset', transferReleased: true });
  expect(JSON.stringify(reset)).not.toMatch(/xfer|pty/i);
  expect(await execute('c')).toMatchObject({ status: 'command' });
  // A reset with nothing to release says nothing about transfers.
  expect(await f.service.handle({ operation: 'reset', sessionId: f.service.sessionId })).not.toHaveProperty('transferReleased');
});

test('a transfer keeps its VM between commands: execute and a second transfer are refused until it releases', { timeout: 60000 }, async () => {
  const f = vm(), bytes = randomBytes(UPLOAD_CHUNK_BYTES + 5), input = localFile('data.bin', bytes);
  const runner = f.service.transferRunner(f.env().scope), env = { ...f.env(), runner };
  const execute = (commandId: string) => f.service.handle({ operation: 'execute', sessionId: f.service.sessionId, commandId, command: 'true', timeoutMs: 5000 });
  const refused: unknown[] = [];
  let steps = 0, second: Record<string, unknown> | undefined;
  // Each step after the first starts in the pause the previous command's end opens, where nothing else is running.
  env.runner = { release: runner.release, async runPinned(command, timeoutMs, machine, scope) {
    if (steps++ > 0) {
      refused.push(await execute(`gap-${steps}`));
      second ??= await putFile(f.env(), { settings: S(), localPath: join(input, 'data.bin'), remotePath: f.remote('other.bin'), overwrite: false });
    }
    return runner.runPinned(command, timeoutMs, machine, scope);
  } };
  try {
    expect(await putFile(env, { settings: S(), localPath: join(input, 'data.bin'), remotePath: f.remote('data.bin'), overwrite: false })).toMatchObject({ status: 'transferred' });
  } finally { runner.release(); }
  expect(steps).toBeGreaterThan(2);
  expect(refused).toHaveLength(steps - 1);
  for (const result of refused) expect(result).toMatchObject({ status: 'busy', commandOutcome: 'not_submitted', activeCommandId: null, reason: 'file_transfer_in_progress' });
  expect(second).toMatchObject({ status: 'refused', reason: 'terminal_busy' });
  expect(readdirSync(join(f.root, 'dst'))).toEqual(['data.bin']);
  expect(await execute('after')).toMatchObject({ status: 'command' });
});

test('a transfer whose time budget stops frees its VM without releasing', { timeout: 60000 }, async () => {
  const f = vm(), budget = createWaitScope({ timeoutMs: 60000 }), runner = f.service.transferRunner(budget);
  const execute = (commandId: string) => f.service.handle({ operation: 'execute', sessionId: f.service.sessionId, commandId, command: 'true', timeoutMs: 5000 });
  expect(await runner.runPinned('true', 5000, undefined, budget)).toMatchObject({ admitted: true });
  expect(await execute('held')).toMatchObject({ status: 'busy', reason: 'file_transfer_in_progress' });
  budget.stop('deadline');
  expect(await execute('freed')).toMatchObject({ status: 'command' });
});

test('a long destination path never pushes the recovery fields out of a small response budget', { timeout: 60000 }, async () => {
  const f = vm(), input = localFile('data.bin', randomBytes(300));
  const nested = join(f.root, 'dst', 'a'.repeat(200), 'b'.repeat(200), 'c'.repeat(200), 'd'.repeat(200));
  mkdirSync(nested, { recursive: true });
  const remotePath = join(nested, 'data.bin');
  expect(remotePath.length).toBeGreaterThan(700);
  expect(remotePath.length).toBeLessThanOrEqual(1024);
  f.hooks.lose = command => command.includes('XFER mv done');
  const server = new McpServer({ name: 'fixture', version: '1' });
  registerTerminalTools(server, PolicySchema.parse({ deleteEnabled: true, maxResponseBytes: 1024, vm: { agentId: 'bc-test', files: { enabled: true, inputRoot: input } }, terminal: { executeEnabled: true },
    defaultProfile: 'terminal', profiles: { terminal: { tools: ['*'] } } }), '', f.service);
  const client = new Client({ name: 'fixture-client', version: '1' });
  const [ct, st] = InMemoryTransport.createLinkedPair(); await server.connect(st); await client.connect(ct);
  try {
    await client.callTool({ name: 'cursor_vm_status', arguments: {} });
    // Status lists PTYs too, so the machine is replaced only once the lost rename's own cleanup lists them.
    f.hooks.afterInventory = () => f.switchMachineNow();
    const put = await client.callTool({ name: 'cursor_vm_put_file', arguments: { localPath: join(input, 'data.bin'), remotePath } });
    const text = (put.content as Array<{ text: string }>)[0]!.text;
    for (const shown of [put.structuredContent as Record<string, unknown>, JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)) as Record<string, unknown>]) {
      expect(shown).toMatchObject({ status: 'unfinished', reason: 'machine_changed', renameMayHaveRun: true, destinationChecked: false });
      // The caller knows the destination, so the echo and the part path give way; the part's id is enough to rebuild it.
      expect(shown.remotePath).toBeUndefined();
      expect(shown.partPath).toBeUndefined();
      expect(shown).toMatchObject({ remotePathOmitted: true, partPathOmitted: true, partId: expect.stringMatching(/^[0-9a-f]{16}$/) });
    }
    // The lost rename still runs in the fixture's bash, which may finish after the result.
    await vi.waitFor(() => expect(readdirSync(nested).some(name => name === `data.bin.cursor-mcp-${(put.structuredContent as { partId: string }).partId}.part`)).toBe(false));
  } finally { await client.close(); await server.close(); f.service.close(); }
});

test('a transfer result shortens the echoed path first and keeps the part path when it fits', () => {
  const part = (path: string) => `${path}.cursor-mcp-0123456789abcdef.part`;
  const result = (path: string) => ({ status: 'unfinished', operation: 'put_file', remotePath: path, machine: 'm', reason: 'rename_unconfirmed',
    partPath: part('/x/data.bin'), renameMayHaveRun: true, destinationChecked: true });
  const small = fitTransferResult(result('/x/data.bin'), 1024);
  expect(small).toEqual(result('/x/data.bin'));
  const long = '/' + 'p'.repeat(900);
  const fit = fitTransferResult(result(long), 1024);
  expect(terminalCost(fit)).toBeLessThanOrEqual(1024);
  expect(fit).toMatchObject({ remotePathTruncated: true, partPath: part('/x/data.bin'), renameMayHaveRun: true, destinationChecked: true });
  expect(String(fit.remotePath).startsWith('/ppp')).toBe(true);
  expect(fit.remotePath).not.toBe(long);
});

test('a transfer result drops the optional hint before touching the destination path', () => {
  const result = { status: 'refused', operation: 'get_file', remotePath: '/x/' + 'p'.repeat(200), reason: 'remote_file_too_large', hint: 'h'.repeat(300) };
  const { hint: _hint, ...bare } = result;
  const budget = terminalCost(bare);
  expect(terminalCost(result)).toBeGreaterThan(budget);
  expect(fitTransferResult(result, budget)).toEqual(bare);
  expect(fitTransferResult(result, budget + 1000)).toEqual(result);
});

test('a pinned step waits for the machine verdict only as long as the transfer has left', { timeout: 20000 }, async () => {
  const f = vm();
  f.hooks.hangConnect = true;
  const scope = createWaitScope({ timeoutMs: 300 }), started = performance.now();
  // The verdict wait must end with the transfer's scope, not run for its own 30 s allowance.
  const run = await f.service.runPinned('true', 5000, machineFingerprint('machine-1'), scope);
  scope.dispose();
  expect(run).toMatchObject({ admitted: true, finished: false });
  expect(performance.now() - started).toBeLessThan(5000);
  f.service.close();
});

test('cancelled transfers leave no result slot behind, so ordinary execute is never refused for capacity', { timeout: 60000 }, async () => {
  const f = vm({ maxResults: 1 }), input = localFile('data.bin', randomBytes(10));
  f.hooks.hang = () => true;
  for (let attempt = 0; attempt < 3; attempt++) {
    const env = { ...f.env(), scope: createWaitScope({ timeoutMs: 150 }) };
    expect(await putFile(env, { settings: S(), localPath: join(input, 'data.bin'), remotePath: f.remote('data.bin'), overwrite: false }))
      .toMatchObject({ status: 'unfinished', reason: 'deadline' });
    await vi.waitFor(() => expect(f.service.canRetire).toBe(true));
    expect(f.service.retention.retainedResults).toBe(0);
  }
  delete f.hooks.hang;
  const started = await f.service.handle({ operation: 'execute', sessionId: f.service.sessionId, commandId: 'ordinary', command: 'true', timeoutMs: 5000 });
  expect(started.status).toBe('command');
  await vi.waitFor(async () => expect(await f.service.handle({ operation: 'read', sessionId: f.service.sessionId, commandId: 'ordinary' })).toMatchObject({ state: 'finished' }));
});

test('a download never publishes after cancellation or beside a swapped folder', { timeout: 60000 }, async () => {
  const f = vm(), bytes = randomBytes(300), outside = join(dir, 'outside'), sub = join(downloads(), 'sub');
  mkdirSync(outside); mkdirSync(sub, { recursive: true });
  writeFileSync(f.remote('out.bin'), bytes);
  // Cancelled once the last chunk has arrived: nothing may be opened or linked locally.
  const env = f.env(), real = env.runner;
  env.runner = { async runPinned(command, timeoutMs, machine, scope) {
    const run = await real.runPinned(command, timeoutMs, machine, scope);
    if (command.includes('XFER data 0')) scope.stop('caller_cancelled');
    return run;
  } };
  expect(await getFile(env, { settings: S(), remotePath: f.remote('out.bin') })).toMatchObject({ status: 'unfinished', reason: 'cancelled' });
  expect(readdirSync(downloads())).toEqual(['sub']);

  // Cancelled between the partial and the link: the partial is removed and no final file appears.
  const files = join(dir, 'guarded');
  mkdirSync(files);
  let calls = 0;
  const dest: LocalDestination = { dir: files, name: 'x.bin', index: 0, onCollision: 'rename', quarantine: false };
  expect(await writeLocalFile(dest, bytes, { stop: () => (++calls > 1 ? 'caller_cancelled' : undefined), valid: async () => true })).toEqual({ ok: false, reason: 'cancelled' });
  expect(readdirSync(files)).toEqual([]);

  // The destination folder swapped for a link mid-transfer: refused, and nothing lands where the link points.
  const swapped = vm(), big = randomBytes(DOWNLOAD_CHUNK_BYTES + 10);
  writeFileSync(swapped.remote('big.bin'), big);
  swapped.hooks.beforeRun = command => {
    if (!command.includes('XFER data 1')) return;
    renameSync(sub, `${sub}.moved`);
    symlinkSync(outside, sub);
  };
  expect(await getFile(swapped.env(), { settings: S(), remotePath: swapped.remote('big.bin'), localPath: 'sub/' }))
    .toMatchObject({ status: 'unfinished', reason: 'local_directory_unsafe' });
  expect(readdirSync(outside)).toEqual([]);
});

// ---- Folder copies -------------------------------------------------------------------------------------------------

/** A folder as sorted `d <rel>` and `f <rel> <sha>` lines, so a copy is compared by shape and content. */
function snapshot(root: string, rel = ''): string[] {
  const out: string[] = [];
  for (const name of readdirSync(join(root, rel)).sort()) {
    const path = rel ? `${rel}/${name}` : name;
    if (statSync(join(root, path)).isDirectory()) out.push(`d ${path}`, ...snapshot(root, path));
    else out.push(`f ${path} ${sha(readFileSync(join(root, path)))}`);
  }
  return out;
}

/** A tree with nesting, a name with spaces, an empty folder and an empty file, under `parent/name`. */
function sampleFolder(parent: string, name: string) {
  const root = join(parent, name);
  mkdirSync(join(root, 'sub', 'deep'), { recursive: true });
  mkdirSync(join(root, 'empty dir'));
  writeFileSync(join(root, 'a b.txt'), randomBytes(DOWNLOAD_CHUNK_BYTES + 5));
  writeFileSync(join(root, 'sub', 'c.bin'), randomBytes(300));
  writeFileSync(join(root, 'sub', 'deep', 'zero'), '');
  return root;
}
/** The listing files this VM's commands named that still exist; other test runs share /tmp. */
const listings = (f: { commands: string[] }) =>
  [...new Set(f.commands.flatMap(command => command.match(/\/tmp\/\.cursor-mcp-list-[0-9a-f]{16}/g) ?? []))].filter(path => existsSync(path));

test('zero-byte standalone and nested downloads never pass zero to BSD head', async () => {
  const f = vm(), source = sampleFolder(join(f.root, 'dst'), 'zero-test');
  const marker = join(dir, 'zero-count');
  writeFileSync(join(dir, 'bin', 'head'), `#!/bin/bash
if [ "$1" = -c ] && [ "$2" = 0 ]; then touch '${marker}'; exit 1; fi
exec /usr/bin/head "$@"
`, { mode: 0o755 });
  for (const remotePath of [join(source, 'sub', 'deep', 'zero'), source]) {
    expect(await getFile(f.env(), { settings: S(), remotePath })).toMatchObject({ status: 'transferred' });
  }
  expect(statSync(join(downloads(), 'zero')).size).toBe(0);
  expect(statSync(join(downloads(), 'zero-test', 'sub', 'deep', 'zero')).size).toBe(0);
  expect(existsSync(marker)).toBe(false);
}, 60000);

test('a VM folder downloads whole into the download folder, with a manifest beside it and no listing left on the VM', { timeout: 60000 }, async () => {
  const f = vm(), source = sampleFolder(join(f.root, 'dst'), 'proj');
  const bytes = statSync(join(source, 'a b.txt')).size + 300;
  const result = await getFile(f.env(), { settings: S(), remotePath: source });
  expect(result).toMatchObject({ status: 'transferred', operation: 'get_file', kind: 'folder', remotePath: source, localPath: join(downloads(), 'proj'),
    files: 3, directories: 3, bytes, quarantine: 'off', manifestPath: join(downloads(), '.proj.cursor-mcp-manifest.json'), machine: machineFingerprint('machine-1') });
  expect(result).not.toHaveProperty('renamed');
  expect(typeof result.durationMs).toBe('number');
  // A summary: no file names or digests in the result.
  expect(JSON.stringify(result)).not.toContain('a b.txt');
  expect(snapshot(join(downloads(), 'proj'))).toEqual(snapshot(source));
  expect(readdirSync(downloads()).sort()).toEqual(['.proj.cursor-mcp-manifest.json', 'proj']);
  expect(statSync(join(downloads(), 'proj', 'a b.txt')).mode & 0o777).toBe(0o600);
  const manifest = JSON.parse(readFileSync(join(downloads(), '.proj.cursor-mcp-manifest.json'), 'utf8'));
  expect(manifest).toMatchObject({ remotePath: source, machine: machineFingerprint('machine-1'), totals: { files: 3, directories: 3, bytes } });
  expect(manifest.files).toEqual([
    { path: 'a b.txt', bytes: statSync(join(source, 'a b.txt')).size, sha256: sha(readFileSync(join(source, 'a b.txt'))) },
    { path: 'sub/c.bin', bytes: 300, sha256: sha(readFileSync(join(source, 'sub', 'c.bin'))) },
    { path: 'sub/deep/zero', bytes: 0, sha256: sha(Buffer.alloc(0)) },
  ]);
  expect(listings(f)).toEqual([]);
  // With quarantine on, each downloaded file is marked and the result counts the outcomes.
  local.mark = async () => 'set';
  expect(await getFile(f.env(), { settings: S({ quarantine: true }), remotePath: source }))
    .toMatchObject({ status: 'transferred', localPath: join(downloads(), 'proj (1)'), quarantine: { set: 3, unsupported: 0, failed: 0 } });
});

test('a folder download preserves distinct VM directory names or refuses their local collision', async () => {
  const f = vm(), source = join(f.root, 'dst', 'proj');
  mkdirSync(join(source, 'Data'), { recursive: true });
  mkdirSync(join(source, 'data'), { recursive: true });
  // A Linux VM lists both spellings even when the filesystem hosting this fixture aliases them.
  writeFileSync(join(dir, 'bin', 'find'), '#!/bin/bash\nprintf "%s\\0" "${1%/}/Data" "${1%/}/data"\n', { mode: 0o755 });
  const result = await getFile(f.env(), { settings: S(), remotePath: source });
  if (readdirSync(source).length === 2) {
    expect(result.status).toBe('transferred');
    expect(readdirSync(join(downloads(), 'proj')).sort()).toEqual(['Data', 'data']);
  } else {
    expect(result).toMatchObject({ status: 'unfinished', failedFile: 'data' });
    expect(readdirSync(downloads())).toEqual([]);
  }
});

test('every file is checked against the listing: a file that changes before its download leaves no folder behind', { timeout: 60000 }, async () => {
  const f = vm(), source = join(f.root, 'dst', 'proj');
  mkdirSync(source);
  writeFileSync(join(source, 'alpha.bin'), randomBytes(100));
  writeFileSync(join(source, 'beta.bin'), Buffer.alloc(100, 1));
  f.hooks.beforeRun = command => { if (command.includes('XFER data') && command.includes('beta.bin')) writeFileSync(join(source, 'beta.bin'), Buffer.alloc(100, 2)); };
  const result = await getFile(f.env(), { settings: S(), remotePath: source });
  expect(result).toMatchObject({ status: 'unfinished', kind: 'folder', reason: 'digest_mismatch', failedFile: 'beta.bin', files: 2, filesDone: 1 });
  expect(result).not.toHaveProperty('stagingPath');
  expect(readdirSync(downloads())).toEqual([]);
  expect(listings(f)).toEqual([]);
});

test('a VM folder is refused before anything is created locally when it holds a link, too many files, too many bytes or a file over the limit', { timeout: 60000 }, async () => {
  const f = vm(), source = join(f.root, 'dst', 'proj');
  mkdirSync(join(source, 'sub'), { recursive: true });
  writeFileSync(join(source, 'sub', 'one.txt'), 'x'.repeat(10));
  writeFileSync(join(source, 'two.txt'), 'y'.repeat(10));
  writeFileSync(join(source, 'three.txt'), 'z'.repeat(10));
  expect(await getFile(f.env(), { settings: S({ maxFolderFiles: 2 }), remotePath: source })).toMatchObject({ status: 'refused', reason: 'folder_too_many_files', maxFiles: 2 });
  expect(await getFile(f.env(), { settings: S({ maxFolderBytes: 25 }), remotePath: source })).toMatchObject({ status: 'refused', reason: 'folder_too_large', maxBytes: 25 });
  expect(await getFile(f.env(), { settings: S({ maxFileBytes: 5 }), remotePath: source })).toMatchObject({ status: 'refused', reason: 'remote_file_too_large', maxBytes: 5 });
  symlinkSync('two.txt', join(source, 'sub', 'link'));
  expect(await getFile(f.env(), { settings: S(), remotePath: source }))
    .toMatchObject({ status: 'refused', kind: 'folder', reason: 'remote_folder_has_special_files', specialFiles: 1, firstSpecial: 'sub/link' });
  // The call may have made the download folder itself, but nothing inside it, and no listing stays on the VM.
  expect(existsSync(downloads()) ? readdirSync(downloads()) : []).toEqual([]);
  expect(listings(f)).toEqual([]);
});

test('a taken folder name gets " (1)" without an extension split, and fail mode refuses it before the VM is asked', { timeout: 60000 }, async () => {
  const f = vm(), source = sampleFolder(join(f.root, 'dst'), 'pkg.v1');
  const first = await getFile(f.env(), { settings: S(), remotePath: source });
  expect(first).toMatchObject({ status: 'transferred', localPath: join(downloads(), 'pkg.v1') });
  const second = await getFile(f.env(), { settings: S(), remotePath: source });
  expect(second).toMatchObject({ status: 'transferred', localPath: join(downloads(), 'pkg.v1 (1)'), renamed: true,
    manifestPath: join(downloads(), '.pkg.v1 (1).cursor-mcp-manifest.json') });
  expect(snapshot(join(downloads(), 'pkg.v1 (1)'))).toEqual(snapshot(source));
  const before = f.commands.length;
  expect(await getFile(f.env(), { settings: S({ onCollision: 'fail' }), remotePath: source })).toMatchObject({ status: 'refused', reason: 'local_file_exists' });
  expect(f.commands.length).toBe(before);
  // A name taken after the check, before the rename, moves on to the next number; staging is never left behind.
  rmSync(join(downloads(), 'pkg.v1 (1)'), { recursive: true });
  f.hooks.beforeRun = command => { if (command.includes('XFER data') && command.includes('c.bin')) mkdirSync(join(downloads(), 'pkg.v1 (1)')); };
  expect(await getFile(f.env(), { settings: S(), remotePath: source })).toMatchObject({ status: 'transferred', localPath: join(downloads(), 'pkg.v1 (2)'), renamed: true });
  expect(readdirSync(downloads()).filter(name => name.endsWith('.partial'))).toEqual([]);
});

test('a local folder uploads whole into the VM home, or into an existing VM folder, verified and with no staging left', { timeout: 60000 }, async () => {
  const f = vm(), input = join(dir, 'input'), source = sampleFolder(input, 'site');
  const bytes = statSync(join(source, 'a b.txt')).size + 300;
  const home = await putFile(f.env(), { settings: S(), localPath: source, overwrite: false });
  expect(home).toMatchObject({ status: 'transferred', operation: 'put_file', kind: 'folder', remotePath: join(f.home, 'site'), files: 3, directories: 3, bytes,
    machine: machineFingerprint('machine-1') });
  expect(typeof home.durationMs).toBe('number');
  expect(snapshot(join(f.home, 'site'))).toEqual(snapshot(source));
  expect(readdirSync(f.home)).toEqual(['site']);
  expect(f.commands.every(command => Buffer.byteLength(command) < MAX_COMMAND_BYTES)).toBe(true);
  noPayload(home, 'machine-1', input);

  mkdirSync(f.remote('inbox'));
  const into = await putFile(f.env(), { settings: S(), localPath: source, remotePath: f.remote('inbox'), overwrite: false });
  expect(into).toMatchObject({ status: 'transferred', remotePath: join(f.remote('inbox'), 'site') });
  expect(snapshot(join(f.remote('inbox'), 'site'))).toEqual(snapshot(source));
  expect(readdirSync(f.remote('inbox'))).toEqual(['site']);
  const named = await putFile(f.env(), { settings: S(), localPath: source, remotePath: f.remote('renamed'), overwrite: false });
  expect(named).toMatchObject({ status: 'transferred', remotePath: f.remote('renamed') });
  expect(snapshot(f.remote('renamed'))).toEqual(snapshot(source));
});

test('a folder upload refuses a taken name, overwrite, a link and a secret file before anything is staged', { timeout: 60000 }, async () => {
  const f = vm(), input = join(dir, 'input'), source = sampleFolder(input, 'site');
  mkdirSync(join(f.home, 'site'));
  expect(await putFile(f.env(), { settings: S(), localPath: source, overwrite: false })).toMatchObject({ status: 'refused', kind: 'folder', reason: 'destination_exists' });
  expect(readdirSync(f.home)).toEqual(['site']);
  expect(readdirSync(join(f.home, 'site'))).toEqual([]);
  const before = f.commands.length;
  expect(await putFile(f.env(), { settings: S(), localPath: source, overwrite: true })).toMatchObject({ status: 'refused', reason: 'folder_overwrite_unsupported' });
  symlinkSync(join(source, 'sub', 'c.bin'), join(source, 'sub', 'link'));
  expect(await putFile(f.env(), { settings: S(), localPath: source, overwrite: false }))
    .toMatchObject({ status: 'refused', reason: 'local_folder_has_special_files', specialFiles: 1, firstSpecial: 'sub/link' });
  rmSync(join(source, 'sub', 'link'));
  writeFileSync(join(source, 'sub', '.pypirc'), 'fixture');
  expect(await putFile(f.env(), { settings: S(), localPath: source, overwrite: false }))
    .toMatchObject({ status: 'refused', reason: 'local_path_secret', detail: 'secret_file', file: 'sub/.pypirc' });
  rmSync(join(source, 'sub', '.pypirc'));
  expect(await putFile(f.env(), { settings: S({ maxFolderFiles: 2 }), localPath: source, overwrite: false })).toMatchObject({ status: 'refused', reason: 'folder_too_many_files' });
  expect(await putFile(f.env(), { settings: S({ maxFolderBytes: 100 }), localPath: source, overwrite: false })).toMatchObject({ status: 'refused', reason: 'folder_too_large' });
  // None of the local refusals reached the VM.
  expect(f.commands.length - before).toBe(0);
});

test('a failed folder upload removes its staging folder; one whose step may have run leaves it and names it', { timeout: 60000 }, async () => {
  const input = join(dir, 'input'), source = sampleFolder(input, 'site');
  const f = vm();
  // A part corrupted on the VM fails its digest: a certain failure, so staging is removed.
  f.hooks.beforeRun = command => {
    if (!command.includes('XFER verify')) return;
    const staging = readdirSync(f.home).find(name => name.endsWith('.partial'))!;
    for (const name of readdirSync(join(f.home, staging)).filter(entry => entry.endsWith('.part'))) appendFileSync(join(f.home, staging, name), 'x');
  };
  const failed = await putFile(f.env(), { settings: S(), localPath: source, overwrite: false });
  expect(failed).toMatchObject({ status: 'unfinished', kind: 'folder', reason: 'digest_mismatch', failedFile: 'a b.txt', filesDone: 0, files: 3 });
  expect(failed).not.toHaveProperty('stagingPath');
  expect(readdirSync(f.home)).toEqual([]);

  // A verify step whose result is lost may have run: staging stays, and its path is reported.
  const lost = vm();
  lost.hooks.lose = command => command.includes('XFER verify');
  const left = await putFile(lost.env(), { settings: S(), localPath: source, overwrite: false });
  expect(left).toMatchObject({ status: 'unfinished', filesDone: 0 });
  expect(String(left.stagingPath)).toMatch(/\/\.site\.cursor-mcp-[0-9a-f]{16}\.partial$/);
  expect(existsSync(String(left.stagingPath))).toBe(true);
  expect(readdirSync(lost.home)).toEqual([basename(String(left.stagingPath))]);
});

test('a folder rename whose result was lost is judged by checking the final folder and staging', { timeout: 60000 }, async () => {
  const f = vm(), source = sampleFolder(join(dir, 'input'), 'site');
  // The rename is applied here, before the command's own run, so the loss cannot race a slow recount.
  f.hooks.beforeRun = command => {
    const paths = command.includes('XFER fin done') ? /S='([^']+)'; D='([^']+)'/.exec(command) : null;
    if (paths) renameSync(paths[1]!, paths[2]!);
  };
  f.hooks.lose = command => command.includes('XFER fin done');
  const result = await putFile(f.env(), { settings: S(), localPath: source, overwrite: false });
  expect(result).toMatchObject({ status: 'transferred', kind: 'folder', finalStepWasUncertain: true, files: 3 });
  expect(snapshot(join(f.home, 'site'))).toEqual(snapshot(source));
  expect(readdirSync(f.home)).toEqual(['site']);
});

test('a folder result fits a small response budget and keeps what recovery needs', () => {
  const staging = `/home/user/.${'n'.repeat(150)}.cursor-mcp-0123456789abcdef.partial`;
  const full = { status: 'unfinished', operation: 'put_file', kind: 'folder', remotePath: `/home/user/${'n'.repeat(150)}`, reason: 'rename_unconfirmed', files: 3,
    filesDone: 3, failedFile: 'f'.repeat(300), stagingPath: staging, machine: 'm', durationMs: 1 };
  const fit = fitTransferResult(full, 600);
  expect(terminalCost(fit)).toBeLessThanOrEqual(600);
  expect(fit).toMatchObject({ reason: 'rename_unconfirmed', filesDone: 3 });
  expect(fit.stagingPath ?? fit.stagingId).toBeDefined();
});
