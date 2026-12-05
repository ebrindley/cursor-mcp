import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { PolicySchema } from '../src/config.js';
import { MAX_COMMAND_BYTES, TerminalService } from '../src/terminal.js';
import { machineFingerprint, terminalCost } from '../src/terminal-output.js';
import { TerminalFailure, type TerminalConnector, type TerminalPeer } from '../src/terminal-gateway.js';
import { DOWNLOAD_CHUNK_BYTES, fitTransferResult, getFile, MAX_TRANSFER_BYTES, putFile, UPLOAD_CHUNK_BYTES, writeLocalFile, type TransferEnv } from '../src/terminal-transfer.js';
import { registerTerminalTools } from '../src/tools/terminal.js';
import { createWaitScope } from '../src/wait.js';

const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'cursor-mcp-transfer-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

/** A VM whose commands run in a real bash, with the PTY's CR translation applied to their output. */
function vm(options: { maxResults?: number; gnuMv?: boolean } = {}) {
  const root = join(dir, 'vm');
  mkdirSync(join(root, 'dst'), { recursive: true });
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
  const commands: string[] = [];
  const hooks: { beforeRun?: (command: string) => void; lose?: (command: string) => boolean; hang?: (command: string) => boolean;
    holdExit?: (command: string) => Promise<void> | undefined; afterInventory?: () => void;
    // The PTYs ListPtys reports, and spawns whose receipt never arrives although the command ran.
    inventory?: () => { ptyId: string }[]; loseSpawn?: (command: string) => boolean; hangConnect?: boolean } = {};
  // PTYs whose output was lost for good: the pod no longer has their history, so a reattach finds nothing.
  const reaped = new Set<string>();
  let machine = 'machine-1';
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
        if (drop) reaped.add(ptyId);
        // A command that never starts and never ends, until the caller gives up on it.
        if (hooks.hang?.(command)) return { ptyId };
        const lostReceipt = hooks.loseSpawn?.(command) ?? false;
        execFile('/bin/bash', ['--noprofile', '--norc', '-c', command], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}:/sbin:/usr/sbin:/usr/bin:/bin` }, maxBuffer: 1 << 24 },
          async (error, stdout) => {
            // A lost result: the command's effects are applied but no output or exit is ever seen.
            if (drop) { lost = true; end?.(); return; }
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
  return { root, commands, hooks, service, env, remote: (name: string) => join(root, 'dst', name),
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
  const result = await putFile(f.env(), { inputRoot: input, localPath: 'data.bin', remotePath: f.remote('data.bin'), overwrite: false });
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
  const result = await putFile(f.env(), { inputRoot: input, localPath: 'data.bin', remotePath: f.remote('data.bin'), overwrite: false });
  expect(lost).toBe(true);
  expect(result).toMatchObject({ status: 'transferred', chunksTotal: 3, chunksConfirmed: 3, chunksResent: 1 });
  const stored = readFileSync(f.remote('data.bin'));
  expect(stored.length).toBe(bytes.length);
  expect(stored.equals(bytes)).toBe(true);
});

test('a machine change mid-transfer stops with what was done and leaves no destination', { timeout: 60000 }, async () => {
  const f = vm(), bytes = randomBytes(UPLOAD_CHUNK_BYTES * 3), input = localFile('data.bin', bytes);
  // Connects: preflight, chunk 0, chunk 1; the next one is on another machine.
  f.switchMachineAfter(3);
  const result = await putFile(f.env(), { inputRoot: input, localPath: 'data.bin', remotePath: f.remote('data.bin'), overwrite: false });
  expect(result).toMatchObject({ status: 'unfinished', reason: 'machine_changed', chunksTotal: 3, chunksConfirmed: 2, stepsCompleted: ['preflight'], failedChunk: 2 });
  expect(String(result.partPath)).toMatch(/\.part$/);
  expect(existsSync(f.remote('data.bin'))).toBe(false);
  expect(f.commands).toHaveLength(3);
  noPayload(result, 'machine-1', 'machine-2');
});

test('refuses an existing destination unless overwrite is set', { timeout: 60000 }, async () => {
  const f = vm(), bytes = randomBytes(500), input = localFile('data.bin', bytes);
  writeFileSync(f.remote('data.bin'), 'original');
  const refused = await putFile(f.env(), { inputRoot: input, localPath: 'data.bin', remotePath: f.remote('data.bin'), overwrite: false });
  expect(refused).toMatchObject({ status: 'refused', reason: 'destination_exists', chunksConfirmed: 0 });
  expect(readFileSync(f.remote('data.bin'), 'utf8')).toBe('original');
  expect(readdirSync(join(f.root, 'dst'))).toEqual(['data.bin']);
  const replaced = await putFile(f.env(), { inputRoot: input, localPath: 'data.bin', remotePath: f.remote('data.bin'), overwrite: true });
  expect(replaced).toMatchObject({ status: 'transferred', overwrite: true });
  expect(readFileSync(f.remote('data.bin')).equals(bytes)).toBe(true);
  mkdirSync(f.remote('folder'));
  expect(await putFile(f.env(), { inputRoot: input, localPath: 'data.bin', remotePath: f.remote('folder'), overwrite: true }))
    .toMatchObject({ status: 'refused', reason: 'destination_is_directory' });
  expect(await putFile(f.env(), { inputRoot: input, localPath: 'data.bin', remotePath: join(f.root, 'missing', 'x'), overwrite: false }))
    .toMatchObject({ status: 'refused', reason: 'directory_missing' });
});

test('a whole-file digest mismatch on the VM is never renamed into place', { timeout: 60000 }, async () => {
  const f = vm(), bytes = randomBytes(UPLOAD_CHUNK_BYTES + 10), input = localFile('data.bin', bytes);
  f.hooks.beforeRun = command => {
    if (!command.includes('XFER verify')) return;
    appendFileSync(readdirSync(join(f.root, 'dst')).map(name => join(f.root, 'dst', name)).find(path => path.endsWith('.part'))!, 'x');
  };
  const result = await putFile(f.env(), { inputRoot: input, localPath: 'data.bin', remotePath: f.remote('data.bin'), overwrite: false });
  expect(result).toMatchObject({ status: 'unfinished', reason: 'digest_mismatch', chunksConfirmed: 2, stepsCompleted: ['preflight', 'chunks'] });
  expect(existsSync(f.remote('data.bin'))).toBe(false);
});

test('an unacknowledged rename is judged by the destination digest', { timeout: 60000 }, async () => {
  const f = vm(), bytes = randomBytes(300), input = localFile('data.bin', bytes);
  let lost = false;
  f.hooks.lose = command => { if (!lost && command.includes('XFER mv done')) { lost = true; return true; } return false; };
  const result = await putFile(f.env(), { inputRoot: input, localPath: 'data.bin', remotePath: f.remote('data.bin'), overwrite: false });
  expect(lost).toBe(true);
  expect(result).toMatchObject({ status: 'transferred', finalStepWasUncertain: true, destinationVerified: true });
  expect(readFileSync(f.remote('data.bin')).equals(bytes)).toBe(true);
});

test('enforces the size cap in both directions before moving any chunk', { timeout: 60000 }, async () => {
  const f = vm(), input = localFile('big.bin', Buffer.alloc(MAX_TRANSFER_BYTES + 1, 1));
  expect(await putFile(f.env(), { inputRoot: input, localPath: 'big.bin', remotePath: f.remote('big.bin'), overwrite: false }))
    .toMatchObject({ status: 'refused', reason: 'local_file_too_large', maxBytes: MAX_TRANSFER_BYTES });
  expect(f.commands).toHaveLength(0);
  writeFileSync(f.remote('big.bin'), Buffer.alloc(MAX_TRANSFER_BYTES + 1, 2));
  const exportRoot = join(dir, 'exports');
  expect(await getFile(f.env(), { exportRoot, remotePath: f.remote('big.bin') }))
    .toMatchObject({ status: 'refused', reason: 'remote_file_too_large', maxBytes: MAX_TRANSFER_BYTES });
  expect(f.commands).toHaveLength(1);
});

test('get_file refusals that artifacts solve carry a hint, and the description steers deliverables to artifacts', { timeout: 60000 }, async () => {
  const f = vm(), exportRoot = join(dir, 'exports');
  mkdirSync(exportRoot);
  writeFileSync(f.remote('big.bin'), Buffer.alloc(MAX_TRANSFER_BYTES + 1, 2));
  const connect = async (root: string | undefined, tools = ['*']) => {
    const server = new McpServer({ name: 'fixture', version: '1' });
    registerTerminalTools(server, PolicySchema.parse({ ...(root ? { exportRoot: root } : {}), vm: { agentId: 'bc-test', files: { enabled: true } }, terminal: { executeEnabled: true },
      defaultProfile: 'terminal', profiles: { terminal: { tools } } }), '', f.service);
    const client = new Client({ name: 'fixture-client', version: '1' });
    const [ct, st] = InMemoryTransport.createLinkedPair(); await server.connect(st); await client.connect(ct);
    return { client, server };
  };
  const withRoot = await connect(exportRoot);
  try {
    const big = await withRoot.client.callTool({ name: 'cursor_vm_get_file', arguments: { remotePath: f.remote('big.bin') } });
    expect(big.structuredContent).toMatchObject({ status: 'refused', reason: 'remote_file_too_large', hint: expect.stringContaining('cursor_list_artifacts') });
    const description = (await withRoot.client.listTools()).tools.find(tool => tool.name === 'cursor_vm_get_file')!.description!;
    expect(description).toContain('logs or telemetry');
    // Length of the description before the artifacts pointer was added; it must not grow.
    expect(description.length).toBeLessThanOrEqual(432);
  } finally { await withRoot.client.close(); await withRoot.server.close(); }
  // An inherited export root would let this case write into the operator's real one.
  vi.stubEnv('CURSOR_MCP_EXPORT_ROOT', '');
  const noRoot = await connect(undefined);
  const fileOnly = await connect(undefined, ['cursor_vm_get_file']);
  try {
    const result = await noRoot.client.callTool({ name: 'cursor_vm_get_file', arguments: { remotePath: f.remote('big.bin') } });
    expect(result.structuredContent).toMatchObject({ status: 'refused', reason: 'export_root_not_configured', hint: expect.stringContaining('cursor_get_artifact_url') });
    const hidden = await fileOnly.client.callTool({ name: 'cursor_vm_get_file', arguments: { remotePath: f.remote('big.bin') } });
    expect(hidden.structuredContent).toMatchObject({ status: 'refused', reason: 'export_root_not_configured' });
    expect(hidden.structuredContent).not.toHaveProperty('hint');
  } finally {
    vi.unstubAllEnvs();
    await noRoot.client.close(); await noRoot.server.close(); await fileOnly.client.close(); await fileOnly.server.close(); f.service.close();
  }
});

test('uploads only from the configured input root', async () => {
  const f = vm(), input = localFile('data.bin', randomBytes(10));
  writeFileSync(join(dir, 'secret.txt'), 'outside');
  expect(await putFile(f.env(), { inputRoot: undefined, localPath: 'data.bin', remotePath: f.remote('a'), overwrite: false }))
    .toMatchObject({ status: 'refused', reason: 'input_root_not_configured' });
  expect(await putFile(f.env(), { inputRoot: input, localPath: join(dir, 'secret.txt'), remotePath: f.remote('a'), overwrite: false }))
    .toMatchObject({ status: 'refused', reason: 'local_path_outside_input_root' });
  expect(await putFile(f.env(), { inputRoot: input, localPath: '../secret.txt', remotePath: f.remote('a'), overwrite: false }))
    .toMatchObject({ status: 'refused', reason: 'local_path_outside_input_root' });
  expect(await putFile(f.env(), { inputRoot: input, localPath: 'absent.bin', remotePath: f.remote('a'), overwrite: false }))
    .toMatchObject({ status: 'refused', reason: 'local_file_absent' });
  expect(await putFile(f.env(), { inputRoot: input, localPath: 'data.bin', remotePath: 'relative/a', overwrite: false }))
    .toMatchObject({ status: 'refused', reason: 'remote_path_invalid' });
  expect(f.commands).toHaveLength(0);
});

test('downloads through CR translation, verifies locally, and never overwrites a local file', { timeout: 60000 }, async () => {
  const f = vm(), bytes = Buffer.concat([randomBytes(DOWNLOAD_CHUNK_BYTES), Buffer.from('\r\n\n\r'), randomBytes(500)]);
  writeFileSync(f.remote('out.bin'), bytes);
  const exportRoot = join(dir, 'exports');
  mkdirSync(exportRoot);
  const result = await getFile(f.env(), { exportRoot, remotePath: f.remote('out.bin') });
  expect(result).toMatchObject({ status: 'transferred', operation: 'get_file', bytes: bytes.length, sha256: sha(bytes), chunksTotal: 2,
    chunksConfirmed: 2, localFile: 'bc-test/files/out.bin', localDigestVerified: true });
  expect(readFileSync(join(exportRoot, 'bc-test', 'files', 'out.bin')).equals(bytes)).toBe(true);
  noPayload(result, bytes, exportRoot, 'machine-1');
  const again = await getFile(f.env(), { exportRoot, remotePath: f.remote('out.bin') });
  expect(again).toMatchObject({ status: 'refused', reason: 'local_file_exists' });
  expect(readFileSync(join(exportRoot, 'bc-test', 'files', 'out.bin')).equals(bytes)).toBe(true);
  expect(readdirSync(join(exportRoot, 'bc-test', 'files'))).toEqual(['out.bin']);
  expect(await getFile(f.env(), { exportRoot: undefined, remotePath: f.remote('out.bin') })).toMatchObject({ reason: 'export_root_not_configured' });
  expect(await getFile(f.env(), { exportRoot, remotePath: f.remote('out.bin'), localName: '../escape' })).toMatchObject({ reason: 'local_name_invalid' });
});

test('a download whose content changes mid-transfer fails the digest and writes nothing', { timeout: 60000 }, async () => {
  const f = vm(), bytes = randomBytes(DOWNLOAD_CHUNK_BYTES + 100);
  writeFileSync(f.remote('out.bin'), bytes);
  f.hooks.beforeRun = command => {
    if (command.includes('XFER data 1')) writeFileSync(f.remote('out.bin'), Buffer.concat([bytes.subarray(0, DOWNLOAD_CHUNK_BYTES), randomBytes(100)]));
  };
  const exportRoot = join(dir, 'exports');
  mkdirSync(exportRoot);
  expect(await getFile(f.env(), { exportRoot, remotePath: f.remote('out.bin') })).toMatchObject({ status: 'unfinished', reason: 'digest_mismatch' });
  expect(readdirSync(join(exportRoot, 'bc-test', 'files'))).toEqual([]);
});

test('tools register only with the grants execute needs, and put and get run through the MCP surface', { timeout: 60000 }, async () => {
  const f = vm(), bytes = randomBytes(UPLOAD_CHUNK_BYTES + 7), input = localFile('data.bin', bytes), exportRoot = join(dir, 'exports');
  mkdirSync(exportRoot);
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
  registerTerminalTools(server, PolicySchema.parse({ exportRoot, terminal, vm: { ...vmFiles, files: { enabled: true, inputRoot: input } },
    defaultProfile: 'terminal', profiles: profile }), '', f.service);
  const client = new Client({ name: 'fixture-client', version: '1' });
  const [ct, st] = InMemoryTransport.createLinkedPair(); await server.connect(st); await client.connect(ct);
  try {
    // A pinned target refuses another agent before any bytes move.
    expect((await client.callTool({ name: 'cursor_vm_put_file', arguments: { agentId: 'bc-other', localPath: 'data.bin', remotePath: f.remote('data.bin') } })).structuredContent)
      .toMatchObject({ status: 'target_mismatch', agentId: 'bc-other' });
    expect(existsSync(f.remote('data.bin'))).toBe(false);
    // No prior status, wake or session_list: the transfer acquires its own context.
    const put = await client.callTool({ name: 'cursor_vm_put_file', arguments: { localPath: 'data.bin', remotePath: f.remote('data.bin') } });
    expect(put.structuredContent).toMatchObject({ status: 'transferred', agentId: 'bc-test', bytes: bytes.length });
    expect(readFileSync(f.remote('data.bin')).equals(bytes)).toBe(true);
    const get = await client.callTool({ name: 'cursor_vm_get_file', arguments: { remotePath: f.remote('data.bin'), localName: 'copy.bin' } });
    expect(get.structuredContent).toMatchObject({ status: 'transferred', localFile: 'bc-test/files/copy.bin' });
    expect(readFileSync(join(exportRoot, 'bc-test', 'files', 'copy.bin')).equals(bytes)).toBe(true);
    const text = (get.content as Array<{ text: string }>)[0]!.text;
    expect(text).toContain('"status":"transferred"');
    expect(text).not.toContain(bytes.toString('base64').slice(0, 64));
  } finally { await client.close(); await server.close(); f.service.close(); }
});

test('overwrite is refused before any remote command unless deleteEnabled', { timeout: 60000 }, async () => {
  for (const deleteEnabled of [false, true]) {
    const f = vm(), old = randomBytes(64), next = randomBytes(64), input = localFile('data.bin', next);
    writeFileSync(f.remote('data.bin'), old);
    const server = new McpServer({ name: 'fixture', version: '1' });
    registerTerminalTools(server, PolicySchema.parse({ deleteEnabled, vm: { agentId: 'bc-test', files: { enabled: true, inputRoot: input } }, terminal: { executeEnabled: true },
      defaultProfile: 'terminal', profiles: { terminal: { tools: ['*'] } } }), '', f.service);
    const client = new Client({ name: 'fixture-client', version: '1' });
    const [ct, st] = InMemoryTransport.createLinkedPair(); await server.connect(st); await client.connect(ct);
    try {
      await client.callTool({ name: 'cursor_vm_status', arguments: {} });
      const before = f.commands.length;
      const put = await client.callTool({ name: 'cursor_vm_put_file', arguments: { localPath: 'data.bin', remotePath: f.remote('data.bin'), overwrite: true } });
      if (deleteEnabled) {
        expect(put.structuredContent).toMatchObject({ status: 'transferred' });
        expect(readFileSync(f.remote('data.bin')).equals(next)).toBe(true);
      } else {
        expect(put.structuredContent).toMatchObject({ status: 'refused', reason: 'overwrite_requires_delete_enabled', overwrite: true });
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
  const f = vm(), bytes = randomBytes(300), exportRoot = join(dir, 'exports');
  writeFileSync(f.remote('out.bin'), bytes);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  f.hooks.holdExit = command => command.includes('XFER data 0') ? gate : undefined;
  const server = new McpServer({ name: 'fixture', version: '1' });
  registerTerminalTools(server, PolicySchema.parse({ deleteEnabled: true, exportRoot, vm: { agentId: 'bc-test', files: { enabled: true } }, terminal: { executeEnabled: true },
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
    expect(readFileSync(join(exportRoot, 'bc-test', 'files', 'out.bin')).equals(bytes)).toBe(true);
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
      second = await putFile(f.env(), { inputRoot: input, localPath: 'b.bin', remotePath: f.remote('data.bin'), overwrite: true });
    return real.runPinned(command, timeoutMs, machine, scope);
  } };
  const first = await putFile(env, { inputRoot: input, localPath: 'a.bin', remotePath: f.remote('data.bin'), overwrite: true });
  expect(second).toMatchObject({ status: 'transferred' });
  expect(first).toMatchObject({ status: 'transferred', destinationVerified: true });
  expect(readFileSync(f.remote('data.bin')).equals(a)).toBe(true);
  expect(readdirSync(join(f.root, 'dst'))).toEqual(['data.bin']);
});

test('the rename targets exactly the destination path, so a directory that appears there receives nothing', { timeout: 60000 }, async () => {
  for (const overwrite of [false, true]) {
    const f = vm(), input = localFile('data.bin', randomBytes(300));
    f.hooks.beforeRun = command => { if (command.includes('XFER mv')) mkdirSync(f.remote('data.bin')); };
    const result = await putFile(f.env(), { inputRoot: input, localPath: 'data.bin', remotePath: f.remote('data.bin'), overwrite });
    expect(result).toMatchObject({ status: 'unfinished', reason: 'rename_destination_is_directory' });
    expect(readdirSync(f.remote('data.bin'))).toEqual([]);
    rmSync(dir, { recursive: true, force: true }); mkdirSync(dir);
  }
});

test('a VM without GNU mv is refused before anything is staged', { timeout: 60000 }, async () => {
  const f = vm({ gnuMv: false }), input = localFile('data.bin', randomBytes(10));
  expect(await putFile(f.env(), { inputRoot: input, localPath: 'data.bin', remotePath: f.remote('data.bin'), overwrite: false }))
    .toMatchObject({ status: 'refused', reason: 'tool_missing' });
  expect(readdirSync(join(f.root, 'dst'))).toEqual([]);
});

test('a machine replaced during a chunk is reported as a machine change, not an output failure', { timeout: 60000 }, async () => {
  const f = vm(), bytes = randomBytes(UPLOAD_CHUNK_BYTES * 2), input = localFile('data.bin', bytes);
  f.hooks.lose = command => { if (command.includes('XFER chunk 1 ok')) { f.switchMachineNow(); return true; } return false; };
  const result = await putFile(f.env(), { inputRoot: input, localPath: 'data.bin', remotePath: f.remote('data.bin'), overwrite: false });
  expect(result).toMatchObject({ status: 'unfinished', reason: 'machine_changed', failedChunk: 1, chunksConfirmed: 1, chunksResent: 0 });
});

test('a machine replaced after an unacknowledged rename keeps the fact that the rename may have run', { timeout: 60000 }, async () => {
  const f = vm(), input = localFile('data.bin', randomBytes(300));
  f.hooks.lose = command => command.includes('XFER mv done');
  // Once the lost rename's cleanup has listed the PTYs, the machine is replaced before the destination check connects.
  f.hooks.afterInventory = () => f.switchMachineNow();
  const result = await putFile(f.env(), { inputRoot: input, localPath: 'data.bin', remotePath: f.remote('data.bin'), overwrite: false });
  expect(result).toMatchObject({ status: 'unfinished', reason: 'machine_changed', renameMayHaveRun: true, destinationChecked: false });
  expect(existsSync(f.remote('data.bin'))).toBe(true);
});

test('a transfer whose spawn receipt was lost on a VM with a live shell is released by reset, without exposing an ID', { timeout: 60000 }, async () => {
  const f = vm(), input = localFile('data.bin', randomBytes(300));
  // The inventory is never empty (an interactive shell), so the unidentified private command can never be shown absent.
  f.hooks.inventory = () => [{ ptyId: 'shell' }];
  f.hooks.loseSpawn = () => true;
  const put = () => putFile(f.env(), { inputRoot: input, localPath: 'data.bin', remotePath: f.remote('data.bin'), overwrite: false });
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
    const put = await client.callTool({ name: 'cursor_vm_put_file', arguments: { localPath: 'data.bin', remotePath } });
    const text = (put.content as Array<{ text: string }>)[0]!.text;
    for (const shown of [put.structuredContent as Record<string, unknown>, JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)) as Record<string, unknown>]) {
      expect(shown).toMatchObject({ status: 'unfinished', reason: 'machine_changed', renameMayHaveRun: true, destinationChecked: false });
      // The caller knows the destination, so the echo and the part path give way; the part's id is enough to rebuild it.
      expect(shown.remotePath).toBeUndefined();
      expect(shown.partPath).toBeUndefined();
      expect(shown).toMatchObject({ remotePathOmitted: true, partPathOmitted: true, partId: expect.stringMatching(/^[0-9a-f]{16}$/) });
    }
    expect(readdirSync(nested).some(name => name === `data.bin.cursor-mcp-${(put.structuredContent as { partId: string }).partId}.part`)).toBe(false);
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
  // The verdict wait used to take its own 30 s allowance, so a spent transfer could sit here for half a minute.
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
    expect(await putFile(env, { inputRoot: input, localPath: 'data.bin', remotePath: f.remote('data.bin'), overwrite: false }))
      .toMatchObject({ status: 'unfinished', reason: 'deadline' });
    await vi.waitFor(() => expect(f.service.canRetire).toBe(true));
    expect(f.service.retention.retainedResults).toBe(0);
  }
  delete f.hooks.hang;
  const started = await f.service.handle({ operation: 'execute', sessionId: f.service.sessionId, commandId: 'ordinary', command: 'true', timeoutMs: 5000 });
  expect(started.status).toBe('command');
  await vi.waitFor(async () => expect(await f.service.handle({ operation: 'read', sessionId: f.service.sessionId, commandId: 'ordinary' })).toMatchObject({ state: 'finished' }));
});

test('a download never publishes after cancellation or beside a swapped directory', { timeout: 60000 }, async () => {
  const f = vm(), bytes = randomBytes(300), exportRoot = join(dir, 'exports'), outside = join(dir, 'outside');
  mkdirSync(outside);
  writeFileSync(f.remote('out.bin'), bytes);
  // Cancelled once the last chunk has arrived: nothing may be opened or linked locally.
  const env = f.env(), real = env.runner;
  env.runner = { async runPinned(command, timeoutMs, machine, scope) {
    const run = await real.runPinned(command, timeoutMs, machine, scope);
    if (command.includes('XFER data 0')) scope.stop('caller_cancelled');
    return run;
  } };
  expect(await getFile(env, { exportRoot, remotePath: f.remote('out.bin') })).toMatchObject({ status: 'unfinished', reason: 'cancelled' });
  expect(readdirSync(join(exportRoot, 'bc-test', 'files'))).toEqual([]);

  // Cancelled between the partial and the link: the partial is removed and no final file appears.
  const files = join(dir, 'guarded');
  mkdirSync(files);
  let calls = 0;
  expect(await writeLocalFile(join(files, 'x.bin'), bytes, { stop: () => (++calls > 1 ? 'caller_cancelled' : undefined), valid: async () => true })).toBe('cancelled');
  expect(readdirSync(files)).toEqual([]);

  // A files directory swapped for a link mid-transfer: refused, and nothing lands where the link points.
  const swapped = vm(), big = randomBytes(DOWNLOAD_CHUNK_BYTES + 10);
  writeFileSync(swapped.remote('big.bin'), big);
  swapped.hooks.beforeRun = command => {
    if (!command.includes('XFER data 1')) return;
    renameSync(join(exportRoot, 'bc-test', 'files'), join(exportRoot, 'bc-test', 'files.moved'));
    symlinkSync(outside, join(exportRoot, 'bc-test', 'files'));
  };
  expect(await getFile(swapped.env(), { exportRoot, remotePath: swapped.remote('big.bin') })).toMatchObject({ status: 'unfinished', reason: 'export_directory_unsafe' });
  expect(readdirSync(outside)).toEqual([]);
});

test('a symlinked agent directory in the export root is never followed or filled', { timeout: 60000 }, async () => {
  const f = vm(), exportRoot = join(dir, 'exports'), outside = join(dir, 'outside');
  mkdirSync(exportRoot); mkdirSync(outside);
  symlinkSync(outside, join(exportRoot, 'bc-test'));
  writeFileSync(f.remote('out.bin'), randomBytes(50));
  expect(await getFile(f.env(), { exportRoot, remotePath: f.remote('out.bin') })).toMatchObject({ status: 'refused', reason: 'export_directory_unsafe' });
  expect(readdirSync(outside)).toEqual([]);
  expect(f.commands).toHaveLength(0);
});
