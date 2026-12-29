import { spawnSync } from 'node:child_process';
import { test, expect, vi } from 'vitest';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { PolicySchema } from '../src/config.js';
import { FLUSH_PAUSE_PREFIX, TerminalService } from '../src/terminal.js';
import { CursorTerminalConnector, TerminalFailure, TerminalGateway, type TerminalConnector, type TerminalPeer } from '../src/terminal-gateway.js';
import { registerTerminalTools, type TerminalStatusProbe } from '../src/tools/terminal.js';
import { PolicyError } from '../src/errors.js';
import { fail } from '../src/tools/result.js';
import { createWaitScope } from '../src/wait.js';
import { currentRequestSignal, withWaitScope } from '../src/request-context.js';

function fixture(maxBytes = 65536, maxResults = 32) {
  const calls: string[] = [];
  const spawns: Record<string, any>[] = [];
  const attachments: Record<string, unknown>[] = [];
  const peers: { closed: boolean }[] = [];
  const connectFailures: (string | TerminalFailure)[] = [];
  const connectSignals: (AbortSignal | undefined)[] = [];
  let rejectStream: ((error: Error) => void) | undefined;
  let endStream: (() => void) | undefined;
  let listener: ((event: Record<string, unknown>) => void) | undefined;
  let present = false;
  let failSpawn = false;
  let lateSpawn: ((value: Record<string, unknown>) => void) | undefined;
  let changed = false;
  let cleanupFails = false;
  let onNextInventory: (() => void) | undefined;
  let holdNext = false;
  let releaseConnect: (() => void) | undefined;
  let holdSpawn = false;
  let releaseSpawn: (() => void) | undefined;
  let holdTerminate = false;
  let releaseTerminate: (() => void) | undefined;
  // Each connect returns its own peer, as the real connector does, so a superseded one is visible.
  const newPeer = () => {
    const state = { closed: false };
    peers.push(state);
    const peer: TerminalPeer = {
      async unary(method, input, submitted, acknowledged, sendGate) {
        // The real gateway checks the gate when its socket opens, after the caller can already have cancelled.
        if (method === 'SpawnPty' && holdSpawn) {
          holdSpawn = false; await new Promise<void>(resolve => { releaseSpawn = resolve; });
          if (sendGate?.aborted) throw new TerminalFailure('request_cancelled');
        }
        calls.push(method);
        if (method === 'SpawnPty') {
          spawns.push(input as Record<string, any>);
          submitted?.(); present = true;
          if (failSpawn) {
            failSpawn = false; lateSpawn = acknowledged;
            throw new TerminalFailure('gateway_disconnected', true);
          }
          return { ptyId: 'owned' };
        }
        if (cleanupFails) throw new TerminalFailure('gateway_disconnected');
        if (method === 'TerminatePty') {
          if (holdTerminate) { holdTerminate = false; await new Promise<void>(resolve => { releaseTerminate = resolve; }); }
          present = false; return { success: true };
        }
        const ptys = present ? [{ ptyId: 'owned' }] : [];
        const onInventory = onNextInventory; onNextInventory = undefined; onInventory?.();
        return { ptys };
      },
      stream(_method, input, event, signal) {
        attachments.push(input); listener = event;
        return new Promise<void>((resolve, reject) => { rejectStream = reject; endStream = resolve; signal.addEventListener('abort', () => reject(new TerminalFailure('request_cancelled')), { once: true }); });
      },
      close() { state.closed = true; },
    };
    return peer;
  };
  const connector: TerminalConnector = { async connect(expected) {
    connectSignals.push(currentRequestSignal());
    if (holdNext) { holdNext = false; await new Promise<void>(resolve => { releaseConnect = resolve; }); }
    if (connectFailures.length) { const next = connectFailures.shift()!; throw typeof next === 'string' ? new TerminalFailure(next) : next; }
    const machineId = changed ? 'machine-2' : 'machine-1';
    if (expected && expected !== machineId) throw new TerminalFailure('machine_changed');
    return { machineId, peer: newPeer() };
  } };
  const service = new TerminalService('bc-test', connector, maxBytes, maxResults);
  const request = (operation: string, commandId = 'one') => ({ operation, sessionId: service.sessionId, commandId, command: "printf 'x\ty'\nexit 7", timeoutMs: 10000 });
  return { service, calls, spawns, request, attachments, peers, connectSignals,
    event: (event: Record<string, unknown>) => listener!(event),
    breakStream: (code = 'gateway_disconnected', httpStatus?: number) =>
      rejectStream!(new TerminalFailure(code, true, httpStatus ? { operation: 'AttachPty', httpStatus } : {})),
    holdSpawn: () => { holdSpawn = true; }, spawnHeld: () => releaseSpawn !== undefined, releaseSpawn: () => releaseSpawn!(),
    holdTerminate: () => { holdTerminate = true; }, terminateHeld: () => releaseTerminate !== undefined, releaseTerminate: () => releaseTerminate!(),
    endStream: () => endStream!(),
    failConnect: (...codes: (string | TerminalFailure)[]) => connectFailures.push(...codes),
    holdConnect: () => { holdNext = true; }, connectHeld: () => releaseConnect !== undefined, releaseConnect: () => releaseConnect!(),
    failSpawn: () => { failSpawn = true; }, changeMachine: () => { changed = true; }, failCleanup: () => { cleanupFails = true; }, recoverCleanup: () => { cleanupFails = false; },
    acknowledgeLateSpawn: () => { present = true; lateSpawn!({ ptyId: 'owned' }); },
    emptyInventory: () => { present = false; },
    onNextInventory: (callback: () => void) => { onNextInventory = callback; },
    async started() { await vi.waitFor(() => expect(listener).toBeTypeOf('function')); },
    async attached(count: number) { await vi.waitFor(() => expect(attachments).toHaveLength(count)); },
    data(data: Buffer, eventId?: string) { listener!({ ...(eventId ? { eventId } : {}), ptyData: { data: data.toString('base64') } }); },
    exit(code = 7, eventId?: string) { present = false; listener!({ ...(eventId ? { eventId } : {}), ptyExited: code ? { exitCode: code } : {} }); },
    async finished(id = 'one') {
      let result: Record<string, unknown> = {};
      // A deadline command also waits out the flush-pause allowance, past waitFor's 1 s default.
      await vi.waitFor(async () => { result = await service.handle(request('read', id)); expect(result.state).toBe('finished'); }, { timeout: 3000 });
      return result;
    },
  };
}

test('protocol exit completes despite a held-open attachment, accepts multiline/tab source and deduplicates', async () => {
  const f = fixture();
  expect(await f.service.handle(f.request('execute'))).toMatchObject({ state: 'starting', commandOutcome: 'not_submitted' });
  await f.started(); f.data(Buffer.from('RESULT\n')); f.exit();
  expect(await f.finished()).toMatchObject({ commandOutcome: 'ended', exitCode: 7, output: 'RESULT\n', outputComplete: true, cleanup: 'process_exited' });
  expect(await f.service.handle(f.request('execute'))).toMatchObject({ exitCode: 7 });
  expect(await f.service.handle({ ...f.request('execute'), command: 'changed' })).toMatchObject({ status: 'command_id_conflict' });
  expect(f.calls.filter(x => x === 'SpawnPty')).toHaveLength(1); f.service.close();
});

test('execute holds the shell open briefly after the source; transfer commands keep their own pause', async () => {
  const f = fixture();
  await f.service.handle(f.request('execute'));
  await f.started(); f.data(Buffer.from('RESULT\n')); f.exit();
  expect(await f.finished()).toMatchObject({ exitCode: 7, outputComplete: true });
  expect(f.spawns[0]!.process.args).toEqual(['--noprofile', '--norc', '-c', FLUSH_PAUSE_PREFIX + "printf 'x\ty'\nexit 7"]);
  f.service.close();

  const g = fixture(), scope = createWaitScope({ timeoutMs: 5000 });
  try {
    const run = g.service.runPinned('echo chunk', 5000, undefined, scope);
    await g.started(); g.data(Buffer.from('chunk\n')); g.exit(0);
    expect(await run).toMatchObject({ admitted: true, finished: true });
    expect(g.spawns[0]!.process.args.at(-1)).toBe('echo chunk');
  } finally { scope.dispose(); g.service.close(); }
});

test('a wrapped command that exits within the pause is not timed out by it', async () => {
  const f = fixture();
  await f.service.handle({ ...f.request('execute'), timeoutMs: 1 });
  await f.started();
  await new Promise(resolve => setTimeout(resolve, 100)); // Past the 1 ms deadline, within the pause allowance.
  f.exit(7);
  expect(await f.finished()).toMatchObject({ commandOutcome: 'ended', exitCode: 7, reason: 'completed' });
  f.service.close();
});

// The exact string execute spawns, run by the local bash, to prove the trap changes neither status nor signal.
const runWrapped = (source: string) => {
  const started = Date.now();
  const result = spawnSync('bash', ['--noprofile', '--norc', '-c', FLUSH_PAUSE_PREFIX + source], { encoding: 'utf8', env: { PATH: process.env.PATH, BASH_ENV: '/dev/null' } });
  return { status: result.status, signal: result.signal, stdout: result.stdout, stderr: result.stderr, elapsed: Date.now() - started };
};

test('the flush pause keeps the source exit status and waits before the shell exits', () => {
  expect(runWrapped('echo hi')).toMatchObject({ status: 0, stdout: 'hi\n' });
  expect(runWrapped('echo hi').elapsed).toBeGreaterThanOrEqual(250);
  expect(runWrapped('echo a; exit 7')).toMatchObject({ status: 7, stdout: 'a\n' });
  expect(runWrapped('set -e; echo a; false; echo b')).toMatchObject({ status: 1, stdout: 'a\n' });
  expect(runWrapped('nosuchcommand 2>/dev/null')).toMatchObject({ status: 127 });
  expect(runWrapped('exit 143')).toMatchObject({ status: 143, signal: null });
  expect(runWrapped('sleep() { echo FAKE; }; set -x; echo x')).toMatchObject({ status: 0, stdout: 'x\n', stderr: '+ echo x\n' });
  expect(runWrapped('echo "[$0] [$#]"').stdout).toBe('[bash] [0]\n');
  // A final PATH without sleep in it must not skip the pause.
  const unpathed = runWrapped('PATH=/nonexistent; echo x; exit 5');
  expect(unpathed).toMatchObject({ status: 5, stdout: 'x\n' });
  expect(unpathed.elapsed).toBeGreaterThanOrEqual(250);
});

test('the flush pause leaves signal termination a signal and tolerates a user EXIT trap', () => {
  expect(runWrapped('kill -TERM $$')).toMatchObject({ status: null, signal: 'SIGTERM' });
  expect(runWrapped('kill -KILL $$')).toMatchObject({ status: null, signal: 'SIGKILL' });
  expect(runWrapped('kill -HUP $$')).toMatchObject({ status: null, signal: 'SIGHUP' });
  expect(runWrapped("trap 'echo mine' EXIT; exit 4")).toMatchObject({ status: 4, stdout: 'mine\n' });
});

test('accepted command startup sheds the MCP observer context and survives its cancellation', async () => {
  const f = fixture(), observer = createWaitScope({ timeoutMs: 1000 });
  try {
    f.holdConnect();
    expect(await withWaitScope(observer, () => f.service.handle(f.request('execute')))).toMatchObject({ state: 'starting' });
    observer.stop('caller_cancelled');
    expect(f.connectSignals).toEqual([undefined]);
    f.releaseConnect(); await f.started();
    expect(f.calls).not.toContain('TerminatePty');
    f.exit();
    expect(await f.finished()).toMatchObject({ commandOutcome: 'ended', cleanup: 'process_exited' });
  } finally { observer.dispose(); f.service.close(); }
});

test('wake readiness retains its requested allowance after a long bounded precheck', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  let connects = 0;
  const wake = vi.fn(async () => true);
  const service = new TerminalService('bc-test', { wake, async connect() {
    if (++connects === 1) {
      await new Promise<void>(resolve => setTimeout(resolve, 25000));
      return { machineId: 'original', peer: { async unary() { throw new TerminalFailure('gateway_unavailable'); }, async stream() {}, close() {} } };
    }
    return new Promise(() => {}); // The adapter ignores its signal.
  } });
  try {
    const pending = service.handle({ operation: 'wake', waitMs: 60000 });
    await vi.advanceTimersByTimeAsync(45000);
    expect(wake).toHaveBeenCalledOnce();
    let settled = false; void pending.then(() => { settled = true; });
    await Promise.resolve(); expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(40000);
    expect(await pending).toMatchObject({ wakeOutcome: 'signaled', readiness: 'deadline' });
  } finally { service.close(); vi.useRealTimers(); }
});

test('a pending SpawnPty acknowledgement survives a shorter startup observer and enables owned cleanup', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const gateways: TerminalGateway[] = [], sockets: PendingSocket[] = [], calls: string[] = [];
  class PendingSocket extends EventTarget {
    readyState = 0;
    spawnId: string | undefined;
    constructor() { super(); queueMicrotask(() => { this.readyState = 1; this.dispatchEvent(new Event('open')); }); }
    send(text: string) {
      const frame = JSON.parse(text);
      if (frame.type !== 1) return;
      const method = String(frame.path).split('/').at(-1)!; calls.push(method);
      if (method === 'SpawnPty') this.spawnId = frame.requestId;
      else this.reply(frame.requestId, method === 'ListPtys' ? { ptys: [] } : { success: true });
    }
    reply(requestId: string, value: unknown) {
      for (const frame of [{ type: 4, requestId, status: 200 },
        { type: 3, requestId, body: Buffer.from(JSON.stringify(value)).toString('base64') }, { type: 5, requestId }])
        this.dispatchEvent(Object.assign(new Event('message'), { data: JSON.stringify(frame) }));
    }
    close() { if (this.readyState === 3) return; this.readyState = 3; this.dispatchEvent(new Event('close')); }
  }
  let connects = 0;
  const connector: TerminalConnector = { async connect() {
    if (++connects === 1) await new Promise<void>(resolve => setTimeout(resolve, 29000));
    const gateway = new TerminalGateway({ tenantId: 'test', podId: 'pod-test', cluster: 'test', networkToken: 'test', ptyAuthToken: 'test' }, () => {
      const socket = new PendingSocket(); sockets.push(socket); return socket as unknown as WebSocket;
    }, 10000, undefined, 0);
    gateways.push(gateway); return { machineId: 'original', peer: gateway };
  } };
  const service = new TerminalService('a', connector);
  const owned = { sessionId: service.sessionId, commandId: 'pending' };
  try {
    await service.handle({ operation: 'execute', ...owned, command: 'exit 0', timeoutMs: 1000 });
    await vi.advanceTimersByTimeAsync(30000);
    expect(calls).toEqual(['SpawnPty']);
    expect(service.retention.activeCommandId).toBe('pending');
    expect(sockets[0]!.readyState).toBe(1);
    await vi.advanceTimersByTimeAsync(1000);
    sockets[0]!.reply(sockets[0]!.spawnId!, { ptyId: 'late-owned' });
    await vi.advanceTimersByTimeAsync(0);
    expect(await service.handle({ operation: 'read', ...owned })).toMatchObject({ state: 'finished', commandOutcome: 'unknown', cleanup: 'process_not_listed' });
    expect(calls).toEqual(['SpawnPty', 'TerminatePty', 'ListPtys']);
  } finally { service.close(); for (const gateway of gateways) gateway.close(); vi.useRealTimers(); }
});

test('independent command startup propagates its deadline source into an explicitly signalled connector', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const fetcher = vi.fn(async () => new Promise<Response>(() => {})) as typeof fetch;
  const connector = new CursorTerminalConnector('private-api-key', 'bc-test', fetcher, () => { throw new Error('not reached'); });
  let connectionFailure: unknown;
  const service = new TerminalService('bc-test', { async connect(expected, signal) {
    await new Promise<void>(resolve => setTimeout(resolve, 29000));
    try { return await connector.connect(expected, signal); }
    catch (error) { connectionFailure = error; throw error; }
  } });
  const owned = { sessionId: service.sessionId, commandId: 'startup-deadline' };
  try {
    await service.handle({ operation: 'execute', ...owned, command: 'exit 0', timeoutMs: 1000 });
    await vi.advanceTimersByTimeAsync(30000);
    expect(connectionFailure).toMatchObject({ code: 'terminal_connection_failed', submitted: false });
    expect(await service.handle({ operation: 'read', ...owned })).toMatchObject({ reason: 'deadline', commandOutcome: 'not_submitted', cleanup: 'not_created' });
    await vi.advanceTimersByTimeAsync(9000); // Shared authentication keeps its original independent ten-second owner.
  } finally { service.close(); vi.useRealTimers(); }
});

test('terminal tool finalization retains an acknowledged wake when an inherited deadline stops readiness', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const parent = createWaitScope({ timeoutMs: 45000 });
  let connects = 0;
  const supplied = new TerminalService('bc-test', { async wake() { return true; }, async connect() {
    if (++connects === 1) return { machineId: 'original', peer: { async unary() { throw new TerminalFailure('gateway_unavailable'); }, async stream() {}, close() {} } };
    return new Promise(() => {});
  } });
  const handlers = new Map<string, (args: Record<string, unknown>) => Promise<{ structuredContent?: unknown; content?: Array<{ text: string }> }>>();
  const server = {
    server: {},
    registerTool(name: string, _config: unknown, handler: (args: Record<string, unknown>) => Promise<{ structuredContent?: unknown; content?: Array<{ text: string }> }>) { handlers.set(name, handler); },
  } as unknown as McpServer;
  registerTerminalTools(server, PolicySchema.parse({ vm: { agentId: 'bc-test' }, terminal: { executeEnabled: true },
    defaultProfile: 'terminal', profiles: { terminal: { tools: ['*'] } } }), '', supplied);
  try {
    const pending = withWaitScope(parent, () => handlers.get('cursor_vm_wake')!({ waitMs: 60000 }));
    await vi.advanceTimersByTimeAsync(45000);
    const finalized = await pending;
    expect(finalized.structuredContent).toMatchObject({ status: 'wake', wakeOutcome: 'signaled', readiness: 'deadline', diagnosis: 'vm_probably_suspended' });
    // Text-only clients see the same diagnosis and next step.
    expect(finalized.content?.[0]?.text).toMatch(/vm_probably_suspended[\s\S]*cursor_vm_keep_awake/);
  } finally { supplied.close(); parent.dispose(); vi.useRealTimers(); }
});

test('MCP reads accept larger requested pages, preserve the default and reject above the shared limit', async () => {
  const f = fixture(), output = 'v'.repeat(8214);
  const server = new McpServer({ name: 'fixture', version: '1' });
  registerTerminalTools(server, PolicySchema.parse({ deleteEnabled: true,
    vm: { agentId: 'bc-test' }, terminal: { executeEnabled: true },
    defaultProfile: 'terminal', profiles: { terminal: { tools: ['*'] } } }), '', f.service);
  const client = new Client({ name: 'fixture-client', version: '1' });
  const [ct, st] = InMemoryTransport.createLinkedPair(); await server.connect(st); await client.connect(ct);
  try {
    await client.callTool({ name: 'cursor_vm_status', arguments: {} });
    await f.service.handle(f.request('execute')); await f.started();
    f.data(Buffer.from(output)); f.exit(); await f.finished();
    const args = { sessionId: f.service.sessionId, commandId: 'one' };
    const small = await client.callTool({ name: 'cursor_terminal_read', arguments: args });
    expect(small.structuredContent).toMatchObject({ output: 'v'.repeat(2000), outputNextOffset: 2000 });
    const large = await client.callTool({ name: 'cursor_terminal_read', arguments: { ...args, outputLimit: 16384 } });
    expect(large.structuredContent).toMatchObject({ output, outputNextOffset: 8214, outputLength: 8214 });
    const text = (large.content as Array<{ type: string; text: string }>)[0]!.text;
    const mirror = JSON.parse(text.slice(text.indexOf('\n\n') + 2, text.lastIndexOf('\nCURSOR_UNTRUSTED>>>')));
    expect(mirror).toMatchObject({ output, outputNextOffset: 8214 });
    expect((await client.callTool({ name: 'cursor_terminal_read', arguments: { ...args, outputLimit: 16385 } })).isError).toBe(true);
    expect(await f.service.handle({ ...f.request('read'), outputLimit: 16385 })).toMatchObject({ status: 'invalid_request' });
    const { tools } = await client.listTools();
    for (const name of ['cursor_terminal_read', 'cursor_terminal_session_read', 'cursor_terminal_session_attach'])
      expect(tools.find(tool => tool.name === name)?.inputSchema).toMatchObject({
        properties: { outputLimit: { maximum: 16384, default: 2000 } },
      });
  } finally { await client.close(); await server.close(); }
});

test('Unicode byte splits and capped output retain valid pages while still observing exit', async () => {
  const f = fixture(9); await f.service.handle(f.request('execute')); await f.started();
  const bytes = Buffer.from('🌍🌍🌍'); f.data(bytes.subarray(0, 3)); f.data(bytes.subarray(3)); f.exit(0);
  // Nine bytes split into a 2-byte head (too small for an emoji) and a 7-byte tail that keeps the last emoji.
  expect(await f.finished()).toMatchObject({ exitCode: 0, output: '🌍', outputOffset: 2, outputGap: 2, outputTruncated: true, outputComplete: true, outputLength: 3 });
  expect(await f.service.handle({ ...f.request('read'), outputOffset: 1, outputLimit: 1 })).toMatchObject({ output: '🌍', outputOffset: 2, outputGap: 1, outputNextOffset: 3 });
  f.service.close();
});

test('ambiguous spawn retains its ID and never retries without known process identity', async () => {
  const f = fixture(); f.failSpawn(); await f.service.handle(f.request('execute'));
  expect(await f.finished()).toMatchObject({ commandOutcome: 'unknown', cleanup: 'identity_unknown', exitCode: null });
  expect(await f.service.handle(f.request('execute'))).toMatchObject({ state: 'finished', cleanup: 'identity_unknown' });
  expect(await f.service.handle(f.request('reset'))).toMatchObject({ carriedResults: 1 });
  expect(await f.service.handle(f.request('cancel'))).toMatchObject({ cleanup: 'identity_unknown' });
  expect(await f.service.handle(f.request('execute', 'two'))).toMatchObject({ status: 'busy', activeCommandId: 'one' });
  f.changeMachine();
  expect(await f.service.handle(f.request('cancel'))).toMatchObject({ cleanup: 'machine_changed', commandOutcome: 'unknown' });
  expect(f.calls).toEqual(['SpawnPty', 'ListPtys']);
  expect(await f.service.handle(f.request('execute', 'two'))).toMatchObject({ state: 'starting' });
  await f.started(); f.exit(); await f.finished('two'); f.service.close();
});

test('explicit cancel releases an ambiguous spawn after an empty original-machine inventory', async () => {
  const f = fixture();
  try {
    f.failSpawn(); await f.service.handle(f.request('execute')); await f.finished();
    f.emptyInventory();
    expect(await f.service.handle(f.request('cancel'))).toMatchObject({ cleanup: 'process_not_listed', commandOutcome: 'unknown' });
    expect(f.calls).toEqual(['SpawnPty', 'ListPtys']);
    expect(await f.service.handle(f.request('execute', 'two'))).toMatchObject({ state: 'starting' });
    await f.started(); f.exit(); await f.finished('two');
  } finally { f.service.close(); }
});

test.each(['during', 'after'] as const)('an identity arriving %s empty inventory receives owned cleanup', async timing => {
  const f = fixture();
  try {
    f.failSpawn(); await f.service.handle(f.request('execute')); await f.finished();
    f.emptyInventory();
    if (timing === 'during') f.onNextInventory(f.acknowledgeLateSpawn);
    await f.service.handle(f.request('cancel'));
    if (timing === 'after') {
      f.holdConnect(); f.acknowledgeLateSpawn();
      await vi.waitFor(() => expect(f.connectHeld()).toBe(true));
      expect(await f.service.handle(f.request('execute', 'two'))).toMatchObject({ status: 'busy', activeCommandId: 'one' });
      f.releaseConnect();
    }
    expect(await f.finished()).toMatchObject({ cleanup: 'process_not_listed', commandOutcome: 'unknown' });
    expect(f.calls).toEqual(['SpawnPty', 'ListPtys', 'TerminatePty', 'ListPtys']);
    expect(f.service.retention.activeCommandId).toBeNull();
  } finally { f.service.close(); }
});

test.each(['before', 'during'] as const)('a late spawn acknowledgement %s cancel uses one cleanup and keeps admission blocked', async timing => {
  const f = fixture();
  try {
    f.failSpawn(); await f.service.handle(f.request('execute')); await f.finished();
    f.holdConnect();
    if (timing === 'before') f.acknowledgeLateSpawn();
    const cancelling = f.service.handle(f.request('cancel'));
    await vi.waitFor(() => expect(f.connectHeld()).toBe(true));
    if (timing === 'during') f.acknowledgeLateSpawn();
    expect(await f.service.handle(f.request('execute', 'two'))).toMatchObject({ status: 'busy', activeCommandId: 'one' });
    expect(f.calls).toEqual(['SpawnPty']);
    f.releaseConnect(); await cancelling;
    expect(await f.finished()).toMatchObject({ cleanup: 'process_not_listed', commandOutcome: 'unknown' });
    expect(f.calls).toEqual(['SpawnPty', 'TerminatePty', 'ListPtys']);
    expect(f.service.retention.activeCommandId).toBeNull();
  } finally { f.service.close(); }
});

test.each(['cancel', 'deadline', 'changed', 'cleanup-failure'] as const)('%s reports cleanup separately from unknown command outcome', async mode => {
  const f = fixture(); await f.service.handle({ ...f.request('execute'), timeoutMs: mode === 'deadline' ? 15 : 10000 }); await f.started();
  if (mode === 'changed') f.changeMachine();
  if (mode === 'cleanup-failure') f.failCleanup();
  if (mode !== 'deadline') await f.service.handle(f.request('cancel'));
  expect(await f.finished()).toMatchObject({ commandOutcome: 'unknown', exitCode: null,
    cleanup: mode === 'changed' ? 'machine_changed' : mode === 'cleanup-failure' ? 'termination_unconfirmed' : 'process_not_listed',
    reason: mode === 'deadline' ? 'deadline_exceeded' : 'cancel_requested' });
  if (mode === 'changed') expect(f.calls).not.toContain('TerminatePty'); f.service.close();
});

test('MCP request abort does not kill accepted work; shutdown detaches without termination', async () => {
  const f = fixture(), signal = new AbortController();
  await f.service.handle(f.request('execute'), signal.signal); await f.started(); signal.abort();
  expect(await f.service.handle(f.request('read'))).toMatchObject({ state: 'running' });
  f.service.close(); expect(await f.finished()).toMatchObject({ cleanup: 'detached', commandOutcome: 'unknown' });
  expect(f.calls).not.toContain('TerminatePty');
});

test('busy/capacity/session checks preserve deduplication and reject unsupported NUL before submission', async () => {
  const f = fixture(65536, 1);
  expect(await f.service.handle({ ...f.request('execute'), command: 'a\0b' })).toMatchObject({ status: 'invalid_request' });
  expect(f.calls).toEqual([]);
  await f.service.handle(f.request('execute')); await f.started();
  expect(await f.service.handle(f.request('execute', 'two'))).toMatchObject({ status: 'busy' });
  f.exit(); await f.finished();
  expect(await f.service.handle(f.request('execute', 'two'))).toMatchObject({ status: 'session_capacity' });
  expect(await f.service.handle({ ...f.request('read'), sessionId: 'other' })).toMatchObject({ status: 'session_mismatch' });
  expect(await f.service.handle(f.request('read', 'missing'))).toMatchObject({ status: 'not_retained' }); f.service.close();
});

test('a session_mismatch refusal marks only execute as not submitted', async () => {
  const f = fixture();
  expect(await f.service.handle({ ...f.request('execute'), sessionId: 'other' })).toEqual({ status: 'session_mismatch', sessionId: expect.any(String), commandOutcome: 'not_submitted' });
  expect(await f.service.handle({ ...f.request('read'), sessionId: 'other' })).not.toHaveProperty('commandOutcome');
  expect(f.calls).toEqual([]); f.service.close();
});

test('terminal config is opt-in, unknown keys fail, and execute/cancel use their existing distinct gates', async () => {
  const server = new McpServer({ name: 'fixture', version: '1' }); expect(registerTerminalTools(server, PolicySchema.parse({}))).toEqual([]);
  expect(() => PolicySchema.parse({ unknownOption: true })).toThrow();
  for (const deleteEnabled of [false, true]) for (const executeEnabled of [false, true]) for (const allowShell of [undefined, true, false]) {
    const server = new McpServer({ name: 'fixture', version: '1' });
    const names = registerTerminalTools(server, PolicySchema.parse({ deleteEnabled, vm: { agentId: 'bc-test' }, terminal: { executeEnabled },
      defaultProfile: 'terminal', profiles: { terminal: { allowShell, tools: ['*'] } } }));
    const shell = (allowShell ?? deleteEnabled) && executeEnabled;
    for (const op of ['execute', 'session_create', 'session_input']) expect(names.includes('cursor_terminal_' + op)).toBe(shell);
    expect(names.includes('cursor_terminal_cancel')).toBe(executeEnabled);
    expect(names.includes('cursor_vm_wake')).toBe(executeEnabled);
    if (names.length) {
      const client = new Client({ name: 'fixture-client', version: '1' });
      const [ct, st] = InMemoryTransport.createLinkedPair(); await server.connect(st); await client.connect(ct);
      const list = await client.listTools();
      if (executeEnabled) expect(list.tools.find(x => x.name === 'cursor_vm_wake')?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false });
      if (shell) expect(list.tools.find(x => x.name === 'cursor_terminal_execute')?.annotations).toMatchObject({ destructiveHint: true });
      await client.close(); await server.close();
    }
  }
});

test('real MCP validates source and emits sanitized terminal output and identifiers in both text and structured content', async () => {
  const calls: unknown[] = [];
  let lost = false;
  const backend = { handle: async (input: unknown) => { calls.push(input); return lost
    ? { status: 'command', state: 'finished', sessionId: '11111111-1111-4111-8111-111111111111', commandId: 'two', commandOutcome: 'unknown', exitCode: null,
      reason: 'stream_ended_without_exit', cleanup: 'process_not_listed', outputReadFailed: true, reattachments: 3,
      continuityUncertain: true, outputOffset: 0, outputLength: 0, output: '' }
    : { status: 'command', state: 'finished', sessionId: '11111111-1111-4111-8111-111111111111', commandId: 'one', output: '\u001b[31mUNIQUE_PAYLOAD', outputTruncated: true, exitCode: 7 }; }, close() {}, markDelivered() {} };
  const server = new McpServer({ name: 'fixture', version: '1' });
  registerTerminalTools(server, PolicySchema.parse({ deleteEnabled: true, vm: { agentId: 'bc-test' }, terminal: { executeEnabled: true },
    defaultProfile: 'terminal', profiles: { terminal: { tools: ['cursor_vm_status', 'cursor_terminal_execute', 'cursor_terminal_read'] } } }), '', backend);
  const client = new Client({ name: 'fixture-client', version: '1' });
  const [ct, st] = InMemoryTransport.createLinkedPair(); await server.connect(st); await client.connect(ct);
  const args = { sessionId: '11111111-1111-4111-8111-111111111111', commandId: 'one' };
  try {
    await client.callTool({ name: 'cursor_vm_status', arguments: {} });
    calls.length = 0;
    expect((await client.callTool({ name: 'cursor_terminal_execute', arguments: { ...args, command: 'x\0y' } })).isError).toBe(true);
    expect(calls).toEqual([]);
    // Oversized source reaches this stub handler.
    expect((await client.callTool({ name: 'cursor_terminal_execute', arguments: { ...args, command: '€'.repeat(6000) } })).isError).not.toBe(true);
    expect(calls).toHaveLength(1); calls.length = 0;
    const result = await client.callTool({ name: 'cursor_terminal_execute', arguments: { ...args, command: "printf 'x\ty'\nexit 7" } });
    expect(result.structuredContent).toMatchObject({ outputTruncated: true, exitCode: 7 });
    expect(JSON.stringify(result.structuredContent)).toContain('UNIQUE_PAYLOAD');
    // A text-only client needs the identifiers for its next call and the output itself.
    const text = (result.content as Array<{ type: string; text: string }>).map(block => block.text).join('\n');
    expect(text).toContain('UNIQUE_PAYLOAD');
    expect(text).toContain('"sessionId":"11111111-1111-4111-8111-111111111111"');
    expect(text).toContain('"commandId":"one"');
    expect(JSON.stringify(result)).not.toContain('u001b'); expect(calls).toHaveLength(1);
    // A completed command needs no recovery advice; a lost output stream carries it in both places.
    expect(result.structuredContent).not.toHaveProperty('hint'); expect(text).not.toContain('hint');
    lost = true;
    const failed = await client.callTool({ name: 'cursor_terminal_execute', arguments: { ...args, commandId: 'two', command: 'sleep 1' } });
    expect(failed.structuredContent).toMatchObject({ outputReadFailed: true, commandOutcome: 'unknown', exitCode: null,
      hint: 'Output stream failed; see reason and cleanup. Do not resubmit uncertain work. For future jobs needing results after MCP restart, use caller-owned detached tmux with output and exit-status files, polled by short commands.' });
    const failedText = (failed.content as Array<{ type: string; text: string }>).map(block => block.text).join('\n');
    expect(failedText).toContain('"reattachments":3'); expect(failedText).toContain('"continuityUncertain":true');
    expect(failedText).toContain('"hint":"Output stream failed; see reason and cleanup.');
    expect(failedText).toContain('caller-owned detached tmux with output and exit-status files, polled by short commands.');
  } finally { await client.close(); await server.close(); }
});

test('oversized command is refused before submission with machine-readable size fields', async () => {
  const f = fixture();
  const server = new McpServer({ name: 'fixture', version: '1' });
  registerTerminalTools(server, PolicySchema.parse({ deleteEnabled: true, vm: { agentId: 'bc-test' }, terminal: { executeEnabled: true },
    defaultProfile: 'terminal', profiles: { terminal: { tools: ['*'] } } }), '', f.service);
  const client = new Client({ name: 'fixture-client', version: '1' });
  const [ct, st] = InMemoryTransport.createLinkedPair(); await server.connect(st); await client.connect(ct);
  const args = { sessionId: f.service.sessionId, commandId: 'one', timeoutMs: 10000 };
  try {
    await client.callTool({ name: 'cursor_vm_status', arguments: {} });
    // 5462 euro signs are 16386 UTF-8 bytes: the cap counts bytes, not code points.
    const refused = await client.callTool({ name: 'cursor_terminal_execute', arguments: { ...args, command: '€'.repeat(5462) } });
    expect(refused.isError).not.toBe(true);
    expect(refused.structuredContent).toMatchObject({ status: 'invalid_request', commandOutcome: 'not_submitted',
      reason: 'command_too_large', bytes: 16386, maxBytes: 16384 });
    expect(JSON.stringify(refused.content)).toContain('command_too_large');
    expect(f.calls).not.toContain('SpawnPty');
    // The rejected attempt created no record, so the same commandId still accepts work, and the cap boundary itself is accepted.
    expect((await client.callTool({ name: 'cursor_terminal_execute', arguments: { ...args, command: 'x'.repeat(16384) } })).structuredContent)
      .toMatchObject({ status: 'command', state: 'starting', commandOutcome: 'not_submitted' });
    await f.started(); expect(f.calls.filter(x => x === 'SpawnPty')).toHaveLength(1);
  } finally { await client.close(); await server.close(); f.service.close(); }
});

test('multi-target configuration is explicit and keeps the thirteen-tool surface with normal profile filtering', () => {
  expect(PolicySchema.parse({ vm: { agentId: 'bc-test' } }).vm).toMatchObject({ agentId: 'bc-test', targets: 'pinned', maxTargets: 16, files: { enabled: false } });
  expect(() => PolicySchema.parse({ vm: {} })).toThrow();
  expect(() => PolicySchema.parse({ terminal: { executeEnabled: true } })).toThrow();
  expect(PolicySchema.parse({ vm: { targets: 'profile' } }).vm).toMatchObject({ targets: 'profile' });
  for (const maxTargets of [0, 129, 1.5]) expect(() => PolicySchema.parse({ vm: { targets: 'profile', maxTargets } })).toThrow();
  const all = registerTerminalTools(new McpServer({ name: 'fixture', version: '1' }),
    PolicySchema.parse({ deleteEnabled: true, vm: { targets: 'profile' }, terminal: { executeEnabled: true },
      defaultProfile: 'all-terminal', profiles: { 'all-terminal': { tools: [
        'status', 'wake', 'execute', 'read', 'cancel', 'reset', 'session_list', 'session_create',
        'session_input', 'session_resize', 'session_read', 'session_attach', 'session_close',
      ].map(operation => `cursor_${['status', 'wake'].includes(operation) ? 'vm' : 'terminal'}_${operation}`) } } }));
  expect(all).toHaveLength(13);
  expect(new Set(all).size).toBe(13);
  const filtered = registerTerminalTools(new McpServer({ name: 'fixture', version: '1' }),
    PolicySchema.parse({ deleteEnabled: true, vm: { targets: 'profile' }, terminal: { executeEnabled: true },
      defaultProfile: 'selected', profiles: { selected: { tools: ['cursor_vm_status', 'cursor_terminal_read'] } } }));
  expect(filtered).toEqual(['cursor_vm_status', 'cursor_terminal_read']);
});

test('MCP target selection enforces pinned identity and profile scope before backend admission', async () => {
  for (const mode of ['pinned', 'profile', 'missing-scope'] as const) {
    const calls: Record<string, unknown>[] = [];
    const backend = { async handle(input: Record<string, unknown>) { calls.push(input); return { status: 'ready' }; }, close() {}, markDelivered() {} };
    const scope = { assert: vi.fn(async (agentId: string) => { if (agentId === 'bc-denied') throw new Error('target denied'); }) };
    const server = new McpServer({ name: 'fixture', version: '1' });
    registerTerminalTools(server, PolicySchema.parse({ vm: { agentId: mode === 'pinned' ? 'bc-default' : undefined,
      targets: mode === 'pinned' ? 'pinned' : 'profile' } }), '', backend, mode === 'missing-scope' ? undefined : scope);
    const client = new Client({ name: 'fixture-client', version: '1' });
    const [ct, st] = InMemoryTransport.createLinkedPair(); await server.connect(st); await client.connect(ct);
    const status = (args: Record<string, unknown>) => client.callTool({ name: 'cursor_vm_status', arguments: args });
    try {
      expect((await status({ overview: true })).structuredContent).toMatchObject({ status: 'targets', retainedTargets: 0 });
      expect(scope.assert).not.toHaveBeenCalled(); expect(calls).toEqual([]);
      if (mode === 'pinned') {
        expect((await status({ agentId: 'bc-other' })).structuredContent).toMatchObject({ status: 'target_mismatch' });
        expect(calls).toEqual([]);
        expect((await status({})).structuredContent).toMatchObject({ status: 'ready', agentId: 'bc-default' });
        expect(scope.assert).not.toHaveBeenCalled();
      } else if (mode === 'missing-scope') {
        expect((await status({ agentId: 'bc-allowed' })).structuredContent).toMatchObject({ status: 'scope_unavailable' });
        expect(calls).toEqual([]);
      } else {
        expect((await status({})).structuredContent).toMatchObject({ status: 'agent_required' });
        expect((await status({ agentId: 'bc-denied' })).isError).toBe(true);
        expect(calls).toEqual([]);
        expect((await status({ agentId: 'bc-allowed' })).structuredContent).toMatchObject({ status: 'ready', agentId: 'bc-allowed' });
        expect(scope.assert.mock.calls.map(call => call[0])).toEqual(['bc-denied', 'bc-allowed']);
      }
    } finally { await client.close(); await server.close(); }
  }
});

test('profile-owned output and cleanup survive scope API failure while new work still checks access', async () => {
  const f = fixture(); let unavailable = false;
  const scope = { assert: vi.fn(async () => { if (unavailable) throw new Error('account API unavailable'); }) };
  const server = new McpServer({ name: 'fixture', version: '1' });
  registerTerminalTools(server, PolicySchema.parse({ vm: { targets: 'profile' }, terminal: { executeEnabled: true }, deleteEnabled: true,
    defaultProfile: 'terminal', profiles: { terminal: { tools: ['*'] } } }), '', f.service, scope);
  const client = new Client({ name: 'fixture-client', version: '1' });
  const [ct, st] = InMemoryTransport.createLinkedPair(); await server.connect(st); await client.connect(ct);
  const call = (operation: string, args: Record<string, unknown> = {}) => client.callTool({ name: `cursor_${operation === 'status' ? 'vm' : 'terminal'}_${operation}`, arguments: { agentId: 'bc-test', ...args } });
  try {
    await call('status'); await call('execute', f.request('execute')); await f.started();
    f.data(Buffer.from('retained during outage')); unavailable = true;
    expect((await call('read', f.request('read'))).structuredContent).toMatchObject({ output: 'retained during outage' });
    expect((await call('cancel', f.request('cancel'))).isError).not.toBe(true);
    await f.finished();
    expect((await call('reset', f.request('reset'))).structuredContent).toMatchObject({ status: 'reset' });
    expect(scope.assert).toHaveBeenCalledTimes(2);
    for (const operation of ['status', 'session_list', 'execute', 'session_create']) {
      expect((await call(operation, { ...f.request(operation), sequence: 1 })).isError).toBe(true);
    }
    expect(scope.assert).toHaveBeenCalledTimes(6);
    expect(f.calls.filter(method => method === 'SpawnPty')).toHaveLength(1);
  } finally { await client.close(); await server.close(); }
});

test.each([1024, 32768])('target overview fits both representations under %i bytes without skipping entries', async maxResponseBytes => {
  const server = new McpServer({ name: 'fixture', version: '1' });
  registerTerminalTools(server, PolicySchema.parse({ vm: { targets: 'profile' }, maxResponseBytes }), '',
    { async handle() { return { status: 'ready' }; }, close() {}, markDelivered() {} }, { async assert() {} });
  const client = new Client({ name: 'fixture-client', version: '1' });
  const [ct, st] = InMemoryTransport.createLinkedPair(); await server.connect(st); await client.connect(ct);
  const ids = Array.from({ length: 8 }, (_, i) => `bc-${i}${'a'.repeat(124)}`);
  try {
    for (const agentId of ids) await client.callTool({ name: 'cursor_vm_status', arguments: { agentId } });
    let offset = 0; const seen: string[] = [];
    while (offset < ids.length) {
      const result = await client.callTool({ name: 'cursor_vm_status', arguments: { overview: true, targetOffset: offset, targetLimit: 128 } });
      expect(result.content).toHaveLength(1);
      const page = result.structuredContent! as Record<string, unknown>;
      const text = (result.content as Array<{ text: string }>)[0]!.text;
      const payload = text.slice(text.indexOf('\n\n') + 2, text.lastIndexOf('\nCURSOR_UNTRUSTED>>>'));
      expect(Buffer.byteLength(payload)).toBeLessThanOrEqual(maxResponseBytes);
      expect(JSON.parse(payload)).toEqual(page);
      const entries = page.targets as { agentId: string }[];
      expect(entries.length).toBeGreaterThan(0);
      if (maxResponseBytes === 1024) expect(entries.length).toBeLessThan(ids.length);
      expect(page.retainedTargets).toBe(ids.length);
      expect(page.targetNextOffset).toBe(offset + entries.length);
      seen.push(...entries.map(entry => entry.agentId)); offset = page.targetNextOffset as number;
    }
    expect(seen).toEqual(ids);
  } finally { await client.close(); await server.close(); }
});

test.each([true, false])('status reports prerequisites with WebSocket available: %s', async available => {
  const server = new McpServer({ name: 'fixture', version: '1' });
  const client = new Client({ name: 'fixture-client', version: '1' });
  try {
    vi.stubGlobal('WebSocket', available ? class { constructor() { throw new Error('unexpected WebSocket construction'); } } : undefined);
    registerTerminalTools(server, PolicySchema.parse({ vm: { agentId: 'bc-test' } }));
    const [ct, st] = InMemoryTransport.createLinkedPair(); await server.connect(st); await client.connect(ct);
    expect((await client.callTool({ name: 'cursor_vm_status', arguments: {} })).structuredContent)
      .toMatchObject({ status: available ? 'api_key_missing' : 'websocket_runtime_required' });
  } finally { vi.unstubAllGlobals(); await client.close(); await server.close(); }
});

 test('signal exit cannot be reported as success', async () => {
  const f = fixture(); await f.service.handle(f.request('execute')); await f.started();
  f.event({ ptyExited: { signal: 15 } });
  expect(await f.finished()).toMatchObject({ exitCode: null, signal: 15, reason: 'signaled', commandOutcome: 'ended', cleanup: 'process_exited' });
  f.service.close();
});

test('empty and unknown PTY events do not interrupt output or completion', async () => {
  const f = fixture(); await f.service.handle(f.request('execute')); await f.started();
  f.event({ ptyData: {} }); f.event({ eventId: 'future-event' }); f.data(Buffer.from('ok')); f.exit();
  expect(await f.finished()).toMatchObject({ output: 'ok', exitCode: 7, outputReadFailed: false, cleanup: 'process_exited' });
  expect(f.calls).not.toContain('TerminatePty'); f.service.close();
});

test('stream loss after an event without an id preserves unknown outcome and checks owned-process cleanup', async () => {
  const f = fixture(); await f.service.handle(f.request('execute')); await f.started();
  f.data(Buffer.from('no cursor'));
  f.breakStream();
  expect(await f.finished()).toMatchObject({ outputReadFailed: true, commandOutcome: 'unknown', exitCode: null,
    cleanup: 'process_not_listed', reattachments: 0, continuityUncertain: false });
  expect(f.attachments).toHaveLength(1);
  expect(f.calls).toContain('TerminatePty'); f.service.close();
});

test('a lost stream reattaches from its cursor and still reports the real exit', async () => {
  vi.useFakeTimers();
  const f = fixture();
  try {
    await f.service.handle({ ...f.request('execute'), timeoutMs: 300000 }); await f.started();
    f.data(Buffer.from('one'), 'owned-1'); f.data(Buffer.from('two'), 'owned-2'); f.breakStream();
    await vi.advanceTimersByTimeAsync(1000); await f.attached(2);
    expect(f.attachments.at(-1)).toEqual({ ptyId: 'owned', lastEventId: 'owned-2' });
    f.data(Buffer.from('three'), 'owned-3'); f.exit(7, 'owned-4');
    expect(await f.finished()).toMatchObject({ output: 'onetwothree', exitCode: 7, commandOutcome: 'ended', outputComplete: true,
      outputReadFailed: false, reattachments: 1, continuityUncertain: false, cleanup: 'process_exited' });
    expect(f.calls).not.toContain('TerminatePty');
    expect(f.peers.every(peer => peer.closed)).toBe(true);
  } finally { vi.useRealTimers(); f.service.close(); }
});

test('a stream lost after the spawn acknowledgement but before any event reattaches without a cursor', async () => {
  vi.useFakeTimers();
  const f = fixture();
  try {
    await f.service.handle({ ...f.request('execute'), timeoutMs: 300000 }); await f.started();
    f.breakStream();
    await vi.advanceTimersByTimeAsync(1000); await f.attached(2);
    expect(f.attachments.at(-1)).toEqual({ ptyId: 'owned' });
    f.data(Buffer.from('all'), 'owned-1'); f.exit(7, 'owned-2');
    expect(await f.finished()).toMatchObject({ output: 'all', exitCode: 7, commandOutcome: 'ended', outputReadFailed: false,
      reattachments: 1, continuityUncertain: true, cleanup: 'process_exited' });
    expect(f.calls).not.toContain('TerminatePty');
  } finally { vi.useRealTimers(); f.service.close(); }
});

test.each([502, 503, 504])('HTTP %i at stream headers is transport loss that reattaches within the budget', async status => {
  vi.useFakeTimers();
  const f = fixture();
  try {
    await f.service.handle({ ...f.request('execute'), timeoutMs: 300000 }); await f.started();
    f.data(Buffer.from('one'), 'owned-1'); f.breakStream('terminal_rpc_failed', status);
    await vi.advanceTimersByTimeAsync(1000); await f.attached(2);
    expect(f.attachments.at(-1)).toEqual({ ptyId: 'owned', lastEventId: 'owned-1' });
    f.exit(0, 'owned-2');
    expect(await f.finished()).toMatchObject({ exitCode: 0, outputReadFailed: false, reattachments: 1, cleanup: 'process_exited' });
  } finally { vi.useRealTimers(); f.service.close(); }
});

test('an exhausted 503 reattachment budget reports the failed method, status and stream reason', async () => {
  vi.useFakeTimers();
  const f = fixture();
  try {
    await f.service.handle({ ...f.request('execute'), timeoutMs: 300000 }); await f.started();
    f.data(Buffer.from('one'), 'owned-1'); f.breakStream('terminal_rpc_failed', 503);
    await vi.advanceTimersByTimeAsync(1000); await f.attached(2); f.breakStream('terminal_rpc_failed', 503);
    await vi.advanceTimersByTimeAsync(2000); await f.attached(3); f.breakStream('terminal_rpc_failed', 503);
    await vi.advanceTimersByTimeAsync(4000); await f.attached(4); f.breakStream('terminal_rpc_failed', 503);
    expect(await f.finished()).toMatchObject({ outputReadFailed: true, reason: 'output_read_failed', streamReason: 'terminal_rpc_failed',
      failedOperation: 'AttachPty', httpStatus: 503, reattachments: 3, cleanup: 'process_not_listed' });
  } finally { vi.useRealTimers(); f.service.close(); }
});

test.each([401, 403])('HTTP %i on attach triggers one rediscovery and a second denial is final', async status => {
  vi.useFakeTimers();
  const f = fixture();
  try {
    await f.service.handle({ ...f.request('execute'), timeoutMs: 300000 }); await f.started();
    f.breakStream('terminal_permission_denied', status);
    await vi.advanceTimersByTimeAsync(1000); await f.attached(2);
    // Each reattachment connects through the connector, which rediscovers the machine and its credentials.
    expect(f.connectSignals).toHaveLength(2);
    f.breakStream('terminal_permission_denied', status);
    expect(await f.finished()).toMatchObject({ outputReadFailed: true, reason: 'output_read_failed', streamReason: 'terminal_permission_denied',
      failedOperation: 'AttachPty', httpStatus: status, reattachments: 1, cleanup: 'process_not_listed' });
    expect(f.attachments).toHaveLength(2);
  } finally { vi.useRealTimers(); f.service.close(); }
});

test('an HTTP 500 at stream headers is not transport loss and keeps its details', async () => {
  const f = fixture(); await f.service.handle(f.request('execute')); await f.started();
  f.breakStream('terminal_rpc_failed', 500);
  expect(await f.finished()).toMatchObject({ outputReadFailed: true, reason: 'output_read_failed', streamReason: 'terminal_rpc_failed',
    failedOperation: 'AttachPty', httpStatus: 500, reattachments: 0 });
  expect(f.attachments).toHaveLength(1); f.service.close();
});

test('a cancel recorded while the gateway is still opening prevents SpawnPty from being sent', async () => {
  const f = fixture(); f.holdSpawn();
  await f.service.handle(f.request('execute'));
  await vi.waitFor(() => expect(f.spawnHeld()).toBe(true));
  expect(await f.service.handle(f.request('cancel'))).toMatchObject({ cancelRequested: true });
  f.releaseSpawn();
  expect(await f.finished()).toMatchObject({ commandOutcome: 'not_submitted', reason: 'cancelled_before_submission',
    cleanup: 'not_created', cancelRequested: true });
  expect(f.calls).not.toContain('SpawnPty'); expect(f.attachments).toHaveLength(0);
  expect(f.service.retention.activeCommandId).toBeNull(); f.service.close();
});

test('a cancel that stays pending past the send keeps the acknowledgement and cleans up on the same machine', async () => {
  const f = fixture(); await f.service.handle(f.request('execute')); await f.started();
  await f.service.handle(f.request('cancel'));
  expect(await f.finished()).toMatchObject({ commandOutcome: 'unknown', reason: 'cancel_requested', cleanup: 'process_not_listed' });
  expect(f.calls).toEqual(['SpawnPty', 'TerminatePty', 'ListPtys']); f.service.close();
});

test('cancel with forget releases an identity_unknown slot locally, with no remote call and a retained ID', async () => {
  const f = fixture(); f.failSpawn(); await f.service.handle(f.request('execute')); await f.finished();
  expect(await f.service.handle({ ...f.request('cancel'), forget: true })).toMatchObject({ status: 'released', commandId: 'one',
    cleanup: 'identity_unknown', remoteOutcome: 'unknown', commandOutcome: 'unknown' });
  expect(f.calls).toEqual(['SpawnPty']);
  expect(f.service.retention).toEqual({ retainedResults: 0, activeCommandId: null });
  expect(await f.service.handle(f.request('read'))).toMatchObject({ status: 'result_released', commandOutcome: 'unknown' });
  expect(await f.service.handle(f.request('execute'))).toMatchObject({ status: 'result_released' });
  expect(await f.service.handle({ ...f.request('execute'), command: 'changed' })).toMatchObject({ status: 'command_id_conflict' });
  // A late identity for the forgotten command must not start remote cleanup either.
  f.acknowledgeLateSpawn(); await new Promise(resolve => setTimeout(resolve, 20));
  expect(f.calls).toEqual(['SpawnPty']);
  expect(await f.service.handle(f.request('execute', 'two'))).toMatchObject({ state: 'starting' });
  await f.started(); f.exit(); await f.finished('two'); f.service.close();
});

test('cancel with forget releases a machine_changed slot and refuses unresolved or active commands', async () => {
  const f = fixture(); await f.service.handle(f.request('execute')); await f.started();
  expect(await f.service.handle({ ...f.request('cancel'), forget: true })).toMatchObject({ status: 'release_not_allowed' });
  f.changeMachine(); await f.service.handle(f.request('cancel'));
  expect(await f.finished()).toMatchObject({ cleanup: 'machine_changed' });
  expect(await f.service.handle({ ...f.request('cancel'), forget: true })).toMatchObject({ status: 'released', cleanup: 'machine_changed', remoteOutcome: 'unknown' });
  expect(f.calls).not.toContain('TerminatePty');
  expect(await f.service.handle(f.request('execute', 'two'))).toMatchObject({ state: 'starting' }); f.service.close();
});

test('cancel with forget refuses a command whose termination is unconfirmed', async () => {
  const f = fixture(); await f.service.handle(f.request('execute')); await f.started(); f.failCleanup();
  await f.service.handle(f.request('cancel')); expect(await f.finished()).toMatchObject({ cleanup: 'termination_unconfirmed' });
  expect(await f.service.handle({ ...f.request('cancel'), forget: true })).toMatchObject({ status: 'release_not_allowed', cleanup: 'termination_unconfirmed' });
  expect(await f.service.handle(f.request('execute', 'two'))).toMatchObject({ status: 'busy' }); f.service.close();
});

// Replay is exclusive of the cursor, an unknown cursor replays the whole history, and a gap is only reported.
test.each([
  { replay: ['owned-3'], exit: 'owned-4', uncertain: false },
  { replay: ['owned-1', 'owned-2', 'owned-3'], exit: 'owned-4', uncertain: false },
  { replay: ['owned-9'], exit: 'owned-10', uncertain: true },
])('a reattached stream deduplicates its replay (continuity uncertain: $uncertain)', async ({ replay, exit, uncertain }) => {
  vi.useFakeTimers();
  const f = fixture();
  try {
    await f.service.handle({ ...f.request('execute'), timeoutMs: 300000 }); await f.started();
    f.data(Buffer.from('one'), 'owned-1'); f.data(Buffer.from('two'), 'owned-2'); f.breakStream();
    await vi.advanceTimersByTimeAsync(1000); await f.attached(2);
    for (const eventId of replay) f.data(Buffer.from(eventId === 'owned-1' ? 'one' : eventId === 'owned-2' ? 'two' : 'three'), eventId);
    f.exit(7, exit);
    expect(await f.finished()).toMatchObject({ output: 'onetwothree', exitCode: 7, outputReadFailed: false,
      reattachments: 1, continuityUncertain: uncertain, cleanup: 'process_exited' });
  } finally { vi.useRealTimers(); f.service.close(); }
});

test('output at the retention cap still advances the resume cursor', async () => {
  vi.useFakeTimers();
  const f = fixture(4);
  try {
    await f.service.handle({ ...f.request('execute'), timeoutMs: 300000 }); await f.started();
    f.data(Buffer.from('abcd'), 'owned-1'); f.data(Buffer.from('efgh'), 'owned-2'); f.breakStream();
    await vi.advanceTimersByTimeAsync(1000); await f.attached(2);
    expect(f.attachments.at(-1)).toEqual({ ptyId: 'owned', lastEventId: 'owned-2' });
    f.exit(0, 'owned-3');
    expect(await f.finished()).toMatchObject({ output: 'a', outputTruncated: true, exitCode: 0, outputComplete: true,
      reattachments: 1, continuityUncertain: false, cleanup: 'process_exited' });
  } finally { vi.useRealTimers(); f.service.close(); }
});

test('a transport connect failure consumes one attempt and the next one reattaches', async () => {
  vi.useFakeTimers();
  const f = fixture();
  try {
    await f.service.handle({ ...f.request('execute'), timeoutMs: 300000 }); await f.started();
    f.data(Buffer.from('partial'), 'owned-1'); f.failConnect('gateway_unavailable'); f.breakStream();
    await vi.advanceTimersByTimeAsync(1000); await vi.advanceTimersByTimeAsync(2000); await f.attached(2);
    expect(f.attachments.at(-1)).toEqual({ ptyId: 'owned', lastEventId: 'owned-1' });
    f.exit(0, 'owned-2');
    expect(await f.finished()).toMatchObject({ exitCode: 0, outputReadFailed: false, reattachments: 2,
      continuityUncertain: false, cleanup: 'process_exited' });
  } finally { vi.useRealTimers(); f.service.close(); }
});

// A reaped PTY, a protocol violation and a replacement machine are outcomes, not transport noise.
test.each([
  { loss: 'terminal_stream_error', changed: false, attempts: 0, cleanup: 'process_not_listed' },
  { loss: 'invalid_gateway_response', changed: false, attempts: 0, cleanup: 'process_not_listed' },
  { loss: 'gateway_disconnected', changed: true, attempts: 1, cleanup: 'machine_changed' },
])('a non-transport failure ($loss) keeps the unknown outcome and its existing cleanup', async ({ loss, changed, attempts, cleanup }) => {
  vi.useFakeTimers();
  const f = fixture();
  try {
    await f.service.handle({ ...f.request('execute'), timeoutMs: 300000 }); await f.started();
    f.data(Buffer.from('partial'), 'owned-1');
    if (changed) f.changeMachine();
    f.breakStream(loss);
    if (attempts) await vi.advanceTimersByTimeAsync(1000);
    expect(await f.finished()).toMatchObject({ output: 'partial', outputReadFailed: true, commandOutcome: 'unknown',
      exitCode: null, reason: 'output_read_failed', reattachments: attempts, continuityUncertain: false, cleanup });
    expect(f.attachments).toHaveLength(1);
    expect(f.calls.includes('TerminatePty')).toBe(!changed);
  } finally { vi.useRealTimers(); f.service.close(); }
});

test('three transport failures exhaust the budget and fall back to the unknown outcome', async () => {
  vi.useFakeTimers();
  const f = fixture();
  try {
    await f.service.handle({ ...f.request('execute'), timeoutMs: 300000 }); await f.started();
    f.data(Buffer.from('partial'), 'owned-1'); f.failConnect('terminal_connection_failed'); f.breakStream();
    await vi.advanceTimersByTimeAsync(1000); await vi.advanceTimersByTimeAsync(2000); await f.attached(2);
    f.breakStream('gateway_send_failed');
    await vi.advanceTimersByTimeAsync(4000); await f.attached(3);
    f.endStream();
    expect(await f.finished()).toMatchObject({ output: 'partial', outputReadFailed: true, commandOutcome: 'unknown',
      exitCode: null, reason: 'stream_ended_without_exit', reattachments: 3, cleanup: 'process_not_listed' });
    expect(f.attachments.map(input => input.lastEventId)).toEqual([undefined, 'owned-1', 'owned-1']);
    expect(f.calls).toContain('TerminatePty');
    expect(f.peers.every(peer => peer.closed)).toBe(true);
  } finally { vi.useRealTimers(); f.service.close(); }
});

test.each(['backoff', 'connect', 'deadline'] as const)('%s interruption installs no late attachment and releases the command once', async mode => {
  vi.useFakeTimers();
  const f = fixture();
  try {
    await f.service.handle({ ...f.request('execute'), timeoutMs: mode === 'deadline' ? 2000 : 300000 }); await f.started();
    f.data(Buffer.from('partial'), 'owned-1');
    if (mode !== 'backoff') f.holdConnect();
    f.breakStream();
    if (mode === 'backoff') await vi.advanceTimersByTimeAsync(500);
    else { await vi.advanceTimersByTimeAsync(1000); await vi.waitFor(() => expect(f.connectHeld()).toBe(true)); }
    if (mode === 'deadline') await vi.advanceTimersByTimeAsync(2000);
    else await f.service.handle(f.request('cancel'));
    if (mode !== 'backoff') f.releaseConnect();
    expect(await f.finished()).toMatchObject({ output: 'partial', commandOutcome: 'unknown', exitCode: null,
      outputReadFailed: false, reattachments: 1, cleanup: 'process_not_listed',
      reason: mode === 'deadline' ? 'deadline_exceeded' : 'cancel_requested' });
    expect(f.attachments).toHaveLength(1);
    expect(f.service.retention.activeCommandId).toBeNull();
    expect(f.calls.filter(call => call === 'TerminatePty')).toHaveLength(1);
    expect(f.peers.every(peer => peer.closed)).toBe(true);
  } finally { vi.useRealTimers(); f.service.close(); }
});

 test('explicit cancel retries only unresolved cleanup after connectivity returns', async () => {
  const f = fixture(); await f.service.handle(f.request('execute')); await f.started(); f.failCleanup();
  await f.service.handle(f.request('cancel')); expect(await f.finished()).toMatchObject({ cleanup: 'termination_unconfirmed' });
  expect(await f.service.handle(f.request('execute', 'two'))).toMatchObject({ status: 'busy', commandOutcome: 'not_submitted' });
  f.recoverCleanup(); expect(await f.service.handle(f.request('cancel'))).toMatchObject({ cleanup: 'process_not_listed', commandOutcome: 'unknown' });
  expect(f.calls.filter(x => x === 'SpawnPty')).toHaveLength(1);
  expect(await f.service.handle(f.request('execute', 'two'))).toMatchObject({ commandId: 'two' });
  await f.attached(2); f.exit(); await f.finished('two'); f.service.close();
});

test('explicit reset releases settled records, carries active ones, and makes old command requests invalid', async () => {
  const f = fixture(65536, 1); const old = f.request('execute');
  await f.service.handle(old); await f.started();
  expect(await f.service.handle(f.request('reset'))).toMatchObject({ status: 'reset', carriedResults: 1 });
  expect(await f.service.handle(old)).toMatchObject({ status: 'session_mismatch' });
  f.exit(); expect(await f.finished()).toMatchObject({ exitCode: 7 });
  expect(await f.service.handle(f.request('execute'))).toMatchObject({ state: 'finished' });
  expect(await f.service.handle(f.request('reset'))).toMatchObject({ status: 'reset', carriedResults: 0 });
  expect(await f.service.handle(old)).toMatchObject({ status: 'session_mismatch' });
  expect(f.calls.filter(x => x === 'SpawnPty')).toHaveLength(1); f.service.close();
});

test('a full session releases its oldest fully read settled result and never runs a released ID again', async () => {
  const f = fixture(65536, 2);
  const run = async (id: string, count: number) => { await f.service.handle(f.request('execute', id)); await f.attached(count); f.exit(); await f.finished(id); };
  await run('one', 1); await run('two', 2);
  expect(await f.service.handle(f.request('execute', 'three'))).toMatchObject({ status: 'session_capacity' });
  f.service.markDelivered('one', 1, 1, 0); f.service.markDelivered('two', 0, 0, 0); await run('three', 3);
  expect(await f.service.handle(f.request('read', 'two'))).toMatchObject({ status: 'result_released', commandOutcome: 'ended', exitCode: 7 });
  expect(await f.service.handle(f.request('execute', 'two'))).toMatchObject({ status: 'result_released' });
  expect(await f.service.handle({ ...f.request('execute', 'two'), timeoutMs: 5000 })).toMatchObject({ status: 'command_id_conflict' });
  expect(await f.service.handle(f.request('read', 'one'))).toMatchObject({ status: 'command', state: 'finished' });
  expect(f.calls.filter(x => x === 'SpawnPty')).toHaveLength(3); f.service.close();
});

test('an unresolved cleanup result is never released, and only contiguous MCP pages to the end count as read', async () => {
  const f = fixture(65536, 1), server = new McpServer({ name: 'fixture', version: '1' });
  registerTerminalTools(server, PolicySchema.parse({ vm: { agentId: 'bc-test' }, terminal: { executeEnabled: true },
    defaultProfile: 'terminal', profiles: { terminal: { tools: ['*'] } } }), '', f.service);
  const client = new Client({ name: 'fixture-client', version: '1' });
  const [ct, st] = InMemoryTransport.createLinkedPair(); await server.connect(st); await client.connect(ct);
  try {
    await client.callTool({ name: 'cursor_vm_status', arguments: {} });
    await f.service.handle(f.request('execute')); await f.started(); f.failCleanup();
    await f.service.handle(f.request('cancel')); expect(await f.finished()).toMatchObject({ cleanup: 'termination_unconfirmed' });
    f.service.markDelivered('one', 0, 0, 0);
    expect(await f.service.handle(f.request('execute', 'two'))).toMatchObject({ status: 'busy', activeCommandId: 'one' });
    f.recoverCleanup(); await f.service.handle(f.request('cancel'));
    await f.service.handle(f.request('execute', 'two')); await f.attached(2);
    f.data(Buffer.from('v'.repeat(3000))); f.exit(); await f.finished('two');
    const args = { sessionId: f.service.sessionId, commandId: 'two' };
    await client.callTool({ name: 'cursor_terminal_read', arguments: { ...args, outputOffset: 65536 } });
    await client.callTool({ name: 'cursor_terminal_read', arguments: args });
    await client.callTool({ name: 'cursor_terminal_read', arguments: { ...args, outputOffset: 2500 } });
    expect(await f.service.handle(f.request('execute', 'three'))).toMatchObject({ status: 'session_capacity' });
    await client.callTool({ name: 'cursor_terminal_read', arguments: { ...args, outputOffset: 2000 } });
    expect(await f.service.handle(f.request('execute', 'three'))).toMatchObject({ state: 'starting' });
  } finally { await client.close(); await server.close(); f.service.close(); }
});

function wakeFixture(before = 'gateway_unavailable', outcome: boolean | Error = true, changed = false, failFirstPoll = false) {
  let connections = 0;
  const calls: string[] = [];
  const wake = vi.fn(async () => { if (outcome instanceof Error) throw outcome; return outcome; });
  const connector = { wake, async connect() {
    const first = ++connections === 1;
    if (first && before !== 'gateway_unavailable' && before !== 'ready') throw new TerminalFailure(before);
    return { machineId: !first && changed ? 'replacement' : 'original', peer: {
      async unary(method: string) { calls.push(method); if (first && before !== 'ready') throw new TerminalFailure(before); if (failFirstPoll && connections === 2) throw new TerminalFailure('gateway_unavailable'); return {}; },
      async stream() {}, close: vi.fn(),
    } };
  } };
  const service = new TerminalService('bc-test', connector);
  return { service, wake, calls };
}

test.each(['ready', 'terminal_permission_denied', 'machine_unavailable', 'invalid_machine_response', 'websocket_runtime_required'])('wake precheck %s never submits', async before => {
  const f = wakeFixture(before);
  try {
    const result = await f.service.handle({ operation: 'wake' });
    expect(result).toMatchObject({ wakeOutcome: 'not_submitted', machineChanged: null, readiness: before === 'ready' ? 'ready' : 'unavailable' });
    expect(f.wake).not.toHaveBeenCalled();
  } finally { f.service.close(); }
});

test.each([true, false, new TerminalFailure('terminal_connection_failed', true, { httpStatus: 503, operation: 'WakeBackgroundComposer' })])('wake keeps acknowledgement separate and does not reset or replay (%s)', async outcome => {
  const f = wakeFixture('gateway_unavailable', outcome, true, true), sessionId = f.service.sessionId;
  try {
    expect(await f.service.handle({ operation: 'wake' })).toMatchObject({ sessionId, readiness: 'ready', machineChanged: true,
      wakeOutcome: outcome === true ? 'signaled' : outcome === false ? 'not_signaled' : 'unknown',
      reason: outcome instanceof Error ? 'terminal_connection_failed' : null,
      ...(outcome instanceof Error ? { failureStage: 'submission', httpStatus: 503, failedOperation: 'WakeBackgroundComposer' } : {}) });
    expect(f.wake).toHaveBeenCalledOnce(); expect(f.calls).toEqual(['ListPtys', 'ListPtys', 'ListPtys']);
    expect(f.service.sessionId).toBe(sessionId);
  } finally { f.service.close(); }
});

test.each(['precheck', 'readiness-detailed', 'readiness-plain'] as const)('wake retains coherent failure provenance for %s', async mode => {
  let connections = 0;
  const wake = vi.fn(async () => { throw new TerminalFailure('terminal_connection_failed', true,
    { operation: 'WakeBackgroundComposer', httpStatus: 503 }); });
  const detail = mode === 'readiness-plain' ? {} : { operation: 'ListPtys', httpStatus: 403 };
  const service = new TerminalService('bc-test', { wake, async connect() {
    const first = ++connections === 1;
    return { machineId: 'machine', peer: { close() {}, async stream() {},
      async unary() {
        if (first && mode !== 'precheck') throw new TerminalFailure('gateway_unavailable');
        throw new TerminalFailure('terminal_permission_denied', false, detail);
      } } };
  } });
  try {
    const result = await service.handle({ operation: 'wake' });
    expect(result).toMatchObject({ reason: 'terminal_permission_denied', readiness: 'unavailable',
      failureStage: mode === 'precheck' ? 'precheck' : 'readiness',
      wakeOutcome: mode === 'precheck' ? 'not_submitted' : 'unknown' });
    if (mode === 'readiness-plain') {
      expect(result).not.toHaveProperty('httpStatus');
      expect(result).not.toHaveProperty('failedOperation');
    } else expect(result).toMatchObject({ httpStatus: 403, failedOperation: 'ListPtys' });
    expect(wake).toHaveBeenCalledTimes(mode === 'precheck' ? 0 : 1);
  } finally { service.close(); }
});

test('status/wake server timing includes admission while refusals and overview stay unchanged', async () => {
  let now = 100;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
  const policy = PolicySchema.parse({ vm: { targets: 'profile' }, terminal: { executeEnabled: true }, deleteEnabled: true,
    defaultProfile: 'terminal', profiles: { terminal: { tools: ['*'] } } });
  const server = new McpServer({ name: 'fixture', version: '1' });
  const backend = { async handle() { now += 7; return { status: 'ready' }; }, close() {}, markDelivered() {} };
  const scope = { async assert(id: string) { now += 15; if (id === 'bc-denied') throw new PolicyError('denied'); } };
  registerTerminalTools(server, policy, '', backend, scope);
  const client = new Client({ name: 'fixture-client', version: '1' });
  const [ct, st] = InMemoryTransport.createLinkedPair(); await server.connect(st); await client.connect(ct);
  try {
    for (const name of ['cursor_vm_status', 'cursor_vm_wake']) {
      const result = await client.callTool({ name, arguments: { agentId: 'bc-test' } });
      expect(result.structuredContent).toMatchObject({ serverElapsedMs: 22 });
      expect(JSON.stringify(result.content)).toContain('serverElapsedMs');
      expect(await client.callTool({ name, arguments: { agentId: 'bc-denied' } }))
        .toEqual(fail(new PolicyError('denied'), policy));
    }
    expect((await client.callTool({ name: 'cursor_vm_status', arguments: { overview: true } })).structuredContent)
      .not.toHaveProperty('serverElapsedMs');
  } finally { await client.close(); await server.close(); clock.mockRestore(); }
});

test('status carries the failed Cursor operation and HTTP status beside the unchanged code', async () => {
  const f = fixture();
  try {
    f.failConnect(new TerminalFailure('terminal_connection_failed', false, { httpStatus: 503, operation: 'GetMachine' }), 'terminal_connection_failed');
    expect(await f.service.handle({ operation: 'status' })).toMatchObject({ status: 'terminal_connection_failed', httpStatus: 503, failedOperation: 'GetMachine' });
    const plain = await f.service.handle({ operation: 'status' });
    expect(plain).toMatchObject({ status: 'terminal_connection_failed' });
    expect(plain).not.toHaveProperty('httpStatus');
    expect(plain).not.toHaveProperty('failedOperation');
  } finally { f.service.close(); }
});

test.each([
  { name: 'signaled and still unavailable at the deadline', outcome: true, waitMs: 100, recovers: false, diagnosed: true },
  { name: 'signaled and ready', outcome: true, waitMs: 5000, recovers: true, diagnosed: false },
  { name: 'not signaled and still unavailable', outcome: false, waitMs: 100, recovers: false, diagnosed: false },
  { name: 'signaled with readiness skipped', outcome: true, waitMs: 0, recovers: false, diagnosed: false },
])('wake diagnosis for $name', async ({ outcome, waitMs, recovers, diagnosed }) => {
  let connects = 0;
  const wake = vi.fn(async () => outcome);
  const service = new TerminalService('bc-test', { wake, async connect() {
    const unavailable = ++connects === 1 || !recovers;
    return { machineId: 'original', peer: { async unary() { if (unavailable) throw new TerminalFailure('gateway_unavailable'); return {}; }, async stream() {}, close() {} } };
  } });
  try {
    const result = await service.handle({ operation: 'wake', waitMs });
    expect(result).toMatchObject({ wakeOutcome: outcome ? 'signaled' : 'not_signaled', readiness: waitMs === 0 ? 'skipped' : recovers ? 'ready' : 'deadline' });
    if (diagnosed) {
      expect(result).toMatchObject({ diagnosis: 'vm_probably_suspended', nextStep: expect.stringMatching(/may still be suspended.*gateway_unavailable.*cursor_vm_keep_awake.*cursor_create_run/s) });
    } else {
      expect(result).not.toHaveProperty('diagnosis'); expect(result).not.toHaveProperty('nextStep');
    }
    expect(wake).toHaveBeenCalledOnce();
  } finally { service.close(); }
});

test('already-ready wake carries no diagnosis', async () => {
  const f = wakeFixture('ready');
  try {
    const result = await f.service.handle({ operation: 'wake' });
    expect(result).toMatchObject({ status: 'already_ready' });
    expect(result).not.toHaveProperty('diagnosis'); expect(result).not.toHaveProperty('nextStep');
  } finally { f.service.close(); }
});

test('zero wait acknowledges only; explicit rejection skips polling', async () => {
  for (const outcome of [true, new TerminalFailure('terminal_permission_denied')]) {
    const f = wakeFixture('gateway_unavailable', outcome);
    try {
      expect(await f.service.handle({ operation: 'wake', waitMs: 0 })).toMatchObject({ wakeOutcome: outcome === true ? 'signaled' : 'rejected', readiness: 'skipped', machineChanged: null });
      expect(f.calls).toEqual(['ListPtys']); expect(f.wake).toHaveBeenCalledOnce();
    } finally { f.service.close(); }
  }
});

test.each(['deadline', 'cancel', 'shutdown', 'precheck-cancel'])('wake %s ends an in-flight readiness probe without resubmission', async mode => {
  const controller = new AbortController(); let connects = 0;
  const wake = vi.fn(async () => true);
  const service = new TerminalService('bc-test', { wake, async connect(_expected, signal) {
    if (++connects === 1 && mode !== 'precheck-cancel') return { machineId: 'original', peer: {
      async unary() { throw new TerminalFailure('gateway_unavailable'); }, async stream() {}, close() {},
    } };
    return new Promise((_resolve, reject) => signal!.addEventListener('abort', () => reject(new TerminalFailure(mode === 'precheck-cancel' ? 'gateway_unavailable' : 'request_cancelled')), { once: true }));
  } });
  try {
    const pending = service.handle({ operation: 'wake', waitMs: mode === 'deadline' ? 100 : 60000 }, controller.signal);
    await vi.waitFor(() => expect(connects).toBe(mode === 'precheck-cancel' ? 1 : 2));
    if (mode === 'cancel' || mode === 'precheck-cancel') controller.abort();
    if (mode === 'shutdown') service.close();
    expect(await pending).toMatchObject({ wakeOutcome: mode === 'precheck-cancel' ? 'not_submitted' : 'signaled', readiness: mode === 'deadline' ? 'deadline' : 'cancelled' });
    expect(wake).toHaveBeenCalledTimes(mode === 'precheck-cancel' ? 0 : 1);
  } finally { service.close(); }
});

test('profile wake checks scope before admission, validates wait and retains results', async () => {
  const f = fixture(); const scope = { assert: vi.fn(async (id: string) => { if (id === 'bc-denied') throw new Error('denied'); }) };
  const server = new McpServer({ name: 'fixture', version: '1' });
  registerTerminalTools(server, PolicySchema.parse({ vm: { targets: 'profile' }, terminal: { executeEnabled: true }, deleteEnabled: true,
    defaultProfile: 'terminal', profiles: { terminal: { tools: ['*'] } } }), '', f.service, scope);
  const client = new Client({ name: 'fixture-client', version: '1' });
  const [ct, st] = InMemoryTransport.createLinkedPair(); await server.connect(st); await client.connect(ct);
  try {
    for (const args of [{ agentId: 'bc-denied' }, { agentId: 'bc-test', waitMs: -1 }, { agentId: 'bc-test', waitMs: 60001 }])
      expect((await client.callTool({ name: 'cursor_vm_wake', arguments: args })).isError).toBe(true);
    expect(f.calls).toEqual([]);
    expect((await client.callTool({ name: 'cursor_vm_wake', arguments: { agentId: 'bc-test' } })).structuredContent).toMatchObject({ status: 'already_ready' });
    await f.service.handle(f.request('execute')); await f.started(); f.exit(); await f.finished();
    const retained = await f.service.handle(f.request('read'));
    await client.callTool({ name: 'cursor_vm_wake', arguments: { agentId: 'bc-test' } });
    expect(await f.service.handle(f.request('read'))).toEqual(retained);
    expect(f.calls.filter(x => x === 'SpawnPty')).toHaveLength(1);
  } finally { await client.close(); await server.close(); }
});

test('execute and session_create descriptions name the detached-job recipe and the restart loss', async () => {
  const server = new McpServer({ name: 'fixture', version: '1' });
  registerTerminalTools(server, PolicySchema.parse({ deleteEnabled: true, vm: { agentId: 'bc-test' }, terminal: { executeEnabled: true },
    defaultProfile: 'terminal', profiles: { terminal: { tools: ['*'] } } }));
  const client = new Client({ name: 'fixture-client', version: '1' });
  const [ct, st] = InMemoryTransport.createLinkedPair(); await server.connect(st); await client.connect(ct);
  try {
    const list = await client.listTools();
    const description = (name: string) => list.tools.find(x => x.name === name)?.description ?? '';
    expect(description('cursor_terminal_execute')).toContain("For jobs exceeding timeoutMs or needing recoverable results after MCP restart, use caller-owned detached tmux with output and the workload's exit status in VM files, polled by short commands.");
    expect(description('cursor_terminal_session_create')).toContain('No command deadline; handles and retained output are lost on MCP restart, while the shell may keep running.');
  } finally { await client.close(); await server.close(); }
});

test('status probe is offered only when cursor_vm_status is registered and reads the backend status', async () => {
  const backend = { async handle(request: { operation: string }) { return { status: request.operation === 'status' ? 'ready' : 'other' }; }, close() {}, markDelivered() {} };
  const registerWith = (tools: string[], terminal: boolean) => {
    const server = new McpServer({ name: 'fixture', version: '1' });
    const probe: TerminalStatusProbe = {};
    registerTerminalTools(server, PolicySchema.parse({ ...(terminal ? { vm: { agentId: 'bc-test' } } : {}),
      defaultProfile: 'terminal', profiles: { terminal: { tools } } }), '', backend as never, undefined, probe);
    return probe;
  };
  expect(await registerWith(['cursor_vm_status'], true).status?.('bc-test')).toBe('ready');
  expect(registerWith(['cursor_terminal_read'], true).status).toBeUndefined();
  expect(registerWith(['cursor_vm_status'], false).status).toBeUndefined();
});

test('cursor_terminal_cancel accepts forget and releases a stuck command through the real service', async () => {
  const f = fixture(); f.failSpawn(); await f.service.handle(f.request('execute')); await f.finished();
  const server = new McpServer({ name: 'fixture', version: '1' });
  registerTerminalTools(server, PolicySchema.parse({ deleteEnabled: true, vm: { agentId: 'bc-test' }, terminal: { executeEnabled: true },
    defaultProfile: 'terminal', profiles: { terminal: { tools: ['cursor_vm_status', 'cursor_terminal_cancel'] } } }), '', f.service);
  const client = new Client({ name: 'fixture-client', version: '1' });
  const [ct, st] = InMemoryTransport.createLinkedPair(); await server.connect(st); await client.connect(ct);
  try {
    await client.callTool({ name: 'cursor_vm_status', arguments: {} }); f.calls.length = 0;
    const result = await client.callTool({ name: 'cursor_terminal_cancel', arguments: { sessionId: f.service.sessionId, commandId: 'one', forget: true } });
    expect(result.structuredContent).toMatchObject({ status: 'released', remoteOutcome: 'unknown', cleanup: 'identity_unknown' });
    expect(f.calls).toEqual([]);
  } finally { await client.close(); await server.close(); }
});

test('a rejected rediscovery that ends reattachment is the failure reported, not the attach loss before it', async () => {
  vi.useFakeTimers();
  const f = fixture();
  try {
    await f.service.handle({ ...f.request('execute'), timeoutMs: 300000 }); await f.started();
    f.data(Buffer.from('one'), 'owned-1');
    f.failConnect(new TerminalFailure('terminal_permission_denied', false, { operation: 'GetMachine', httpStatus: 403 }));
    f.breakStream('terminal_rpc_failed', 503);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await f.finished()).toMatchObject({ outputReadFailed: true, reason: 'output_read_failed', streamReason: 'terminal_permission_denied',
      failedOperation: 'GetMachine', httpStatus: 403, reattachments: 1, cleanup: 'process_not_listed' });
  } finally { vi.useRealTimers(); f.service.close(); }
});

test('command output keeps a head and a tail around an explicit gap and pages across it', async () => {
  const f = fixture(40); // 10-byte head, 30-byte tail
  try {
    await f.service.handle(f.request('execute')); await f.started();
    f.data(Buffer.from('H'.repeat(10))); f.data(Buffer.from('m'.repeat(50))); f.data(Buffer.from('T'.repeat(30))); f.exit(0);
    const done = await f.finished();
    expect(done).toMatchObject({ output: 'H'.repeat(10), outputOffset: 0, outputNextOffset: 10, outputLength: 90,
      outputGap: 0, outputGapStart: 10, outputGapLength: 50, outputTruncated: true });
    // The next page starts after the gap and says how much it skipped.
    expect(await f.service.handle({ ...f.request('read'), outputOffset: 10 })).toMatchObject({
      output: 'T'.repeat(30), outputOffset: 60, outputGap: 50, outputNextOffset: 90 });
    expect(await f.service.handle({ ...f.request('read'), outputOffset: 70, outputLimit: 5 })).toMatchObject({
      output: 'TTTTT', outputOffset: 70, outputGap: 0, outputNextOffset: 75 });
    // A page limited past the head still stops at the gap.
    expect(await f.service.handle({ ...f.request('read'), outputOffset: 5, outputLimit: 100 })).toMatchObject({ output: 'H'.repeat(5), outputNextOffset: 10 });
    expect(await f.service.handle({ ...f.request('read'), outputOffset: 1e6 })).toMatchObject({ status: 'command', output: '' });
  } finally { f.service.close(); }
});

test('output within the head and tail budgets has no gap and one contiguous offset space', async () => {
  const f = fixture(40);
  try {
    await f.service.handle(f.request('execute')); await f.started();
    f.data(Buffer.from('a'.repeat(25))); f.exit(0);
    expect(await f.finished()).toMatchObject({ output: 'a'.repeat(25), outputLength: 25, outputGapStart: null, outputGapLength: 0, outputTruncated: false });
  } finally { f.service.close(); }
});

test('reading across the gap counts as reading to the end for release', async () => {
  const f = fixture(40, 1);
  try {
    await f.service.handle(f.request('execute')); await f.started();
    f.data(Buffer.from('H'.repeat(10) + 'm'.repeat(50) + 'T'.repeat(30))); f.exit(0); await f.finished();
    f.service.markDelivered('one', 0, 10, 90);
    expect(await f.service.handle(f.request('execute', 'two'))).toMatchObject({ status: 'session_capacity' });
    f.service.markDelivered('one', 60, 90, 90);
    expect(await f.service.handle(f.request('execute', 'two'))).toMatchObject({ state: 'starting' });
  } finally { f.service.close(); }
});

test('read waits for output past the offset and returns early without cancelling the command', async () => {
  const f = fixture();
  try {
    await f.service.handle(f.request('execute')); await f.started();
    const waiting = f.service.handle({ ...f.request('read'), waitMs: 5000 });
    await new Promise(resolve => setTimeout(resolve, 20)); f.data(Buffer.from('hello'));
    expect(await waiting).toMatchObject({ state: 'running', output: 'hello', outputNextOffset: 5 });
    // Output already past the offset answers at once; finishing ends a wait on the end of the output.
    expect(await f.service.handle({ ...f.request('read'), waitMs: 5000 })).toMatchObject({ output: 'hello' });
    const atEnd = f.service.handle({ ...f.request('read'), outputOffset: 5, waitMs: 5000 });
    await new Promise(resolve => setTimeout(resolve, 20)); f.exit(0);
    expect(await atEnd).toMatchObject({ commandOutcome: 'ended', executionEnded: true, output: '' });
  } finally { f.service.close(); }
});

test('an expired or cancelled read wait leaves the command running', async () => {
  const f = fixture();
  try {
    await f.service.handle(f.request('execute')); await f.started();
    expect(await f.service.handle({ ...f.request('read'), waitMs: 30 })).toMatchObject({ state: 'running', output: '', cancelRequested: false });
    const abort = new AbortController();
    const waiting = f.service.handle({ ...f.request('read'), waitMs: 10000 }, abort.signal);
    await new Promise(resolve => setTimeout(resolve, 20)); abort.abort();
    expect(await waiting).toMatchObject({ status: 'request_cancelled', state: 'running', cancelRequested: false });
    expect(f.calls).not.toContain('TerminatePty');
    f.exit(0); expect(await f.finished()).toMatchObject({ commandOutcome: 'ended' });
  } finally { f.service.close(); }
});

test('untilExit ignores output and waits for the exit, and does not change the command identity', async () => {
  const f = fixture();
  try {
    const waiting = f.service.handle({ ...f.request('execute'), waitMs: 5000, untilExit: true });
    await f.started(); f.data(Buffer.from('hi'));
    const early = await Promise.race([waiting.then(() => 'returned'), new Promise(resolve => setTimeout(() => resolve('pending'), 50))]);
    expect(early).toBe('pending');
    f.exit(0);
    expect(await waiting).toMatchObject({ executionEnded: true, exitCode: 0, output: 'hi' });
    // Replays and reads with or without untilExit deduplicate and answer from the settled command.
    expect(await f.service.handle({ ...f.request('execute'), waitMs: 5000, untilExit: false })).toMatchObject({ executionEnded: true, exitCode: 0 });
    expect(await f.service.handle({ ...f.request('read'), waitMs: 5000, untilExit: true })).toMatchObject({ executionEnded: true, exitCode: 0, output: 'hi' });
  } finally { f.service.close(); }
});

test('read untilExit skips output past the offset and ends the wait on exit', async () => {
  const f = fixture();
  try {
    await f.service.handle(f.request('execute')); await f.started();
    const waiting = f.service.handle({ ...f.request('read'), waitMs: 5000, untilExit: true });
    await new Promise(resolve => setTimeout(resolve, 20)); f.data(Buffer.from('hi'));
    const early = await Promise.race([waiting.then(() => 'returned'), new Promise(resolve => setTimeout(() => resolve('pending'), 50))]);
    expect(early).toBe('pending');
    f.exit(0);
    expect(await waiting).toMatchObject({ executionEnded: true, exitCode: 0, output: 'hi' });
  } finally { f.service.close(); }
});

test('read untilExit keeps waiting through cleanup after a cancel and returns once termination finishes', async () => {
  const f = fixture();
  try {
    await f.service.handle(f.request('execute')); await f.started();
    f.holdTerminate();
    await f.service.handle(f.request('cancel'));
    await vi.waitFor(() => expect(f.terminateHeld()).toBe(true));
    // A plain wait returns once the command is cleaning up; untilExit stays pending until termination ends.
    expect(await f.service.handle({ ...f.request('read'), waitMs: 5000 })).toMatchObject({ state: 'cleaning' });
    const waiting = f.service.handle({ ...f.request('read'), waitMs: 5000, untilExit: true });
    const early = await Promise.race([waiting.then(() => 'returned'), new Promise(resolve => setTimeout(() => resolve('pending'), 50))]);
    expect(early).toBe('pending');
    f.releaseTerminate();
    expect(await waiting).toMatchObject({ state: 'finished', reason: 'cancel_requested' });
  } finally { f.service.close(); }
});

test('execute waitMs returns on first output, and bad waits submit nothing', async () => {
  const f = fixture();
  try {
    for (const waitMs of [-1, 10001, 1.5])
      expect(await f.service.handle({ ...f.request('execute'), waitMs })).toMatchObject({ status: 'invalid_request', commandOutcome: 'not_submitted' });
    expect(await f.service.handle({ ...f.request('read'), waitMs: 40001 })).toMatchObject({ status: 'not_retained' });
    const waiting = f.service.handle({ ...f.request('execute'), waitMs: 5000 });
    await f.started(); f.data(Buffer.from('first'));
    expect(await waiting).toMatchObject({ state: 'running', commandOutcome: 'unknown', output: 'first' });
    expect(await f.service.handle({ ...f.request('read'), waitMs: 40001 })).toMatchObject({ status: 'invalid_request' });
    // Read's longer cap does not widen execute's.
    expect(await f.service.handle({ ...f.request('read'), waitMs: 10001 })).toMatchObject({ status: 'command' });
    f.exit(0); await f.finished();
  } finally { f.service.close(); }
});

test('status and command results carry an opaque machine fingerprint and execute refuses a mismatch before submitting', async () => {
  const { machineFingerprint } = await import('../src/terminal-output.js');
  const f = fixture();
  try {
    const fingerprint = machineFingerprint('machine-1');
    const status = await f.service.handle({ operation: 'status' });
    expect(status).toMatchObject({ status: 'ready', machineFingerprint: fingerprint });
    expect(JSON.stringify(status)).not.toContain('machine-1');
    expect(fingerprint).toMatch(/^[0-9a-f]{16}$/);
    const refused = await f.service.handle({ ...f.request('execute'), expectedMachineFingerprint: machineFingerprint('machine-2') });
    expect(refused).toMatchObject({ state: 'finished', commandOutcome: 'not_submitted', reason: 'machine_mismatch', cleanup: 'not_created', machineFingerprint: fingerprint });
    expect(f.calls).not.toContain('SpawnPty');
    expect(await f.service.handle({ ...f.request('read') })).toMatchObject({ reason: 'machine_mismatch', commandOutcome: 'not_submitted' });
    // A matching expectation runs; the expectation is part of the request identity.
    const accepted = await f.service.handle({ ...f.request('execute', 'two'), expectedMachineFingerprint: fingerprint });
    expect(accepted).toMatchObject({ machineFingerprint: fingerprint, reason: null });
    await f.started(); expect(f.calls).toContain('SpawnPty');
    expect(await f.service.handle({ ...f.request('execute', 'two') })).toMatchObject({ status: 'command_id_conflict' });
    expect(await f.service.handle({ ...f.request('execute', 'three'), expectedMachineFingerprint: 'not-a-fingerprint' })).toMatchObject({ status: 'invalid_request', commandOutcome: 'not_submitted' });
    f.exit(0);
  } finally { f.service.close(); }
});

test('wake readiness polling backs off 1, 2, 4, 8 seconds', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  let connects = 0;
  const service = new TerminalService('bc-test', { wake: async () => true, async connect() {
    connects++;
    return { machineId: 'original', peer: { async unary() { throw new TerminalFailure('gateway_unavailable'); }, async stream() {}, close() {} } };
  } });
  try {
    const pending = service.handle({ operation: 'wake', waitMs: 40000 });
    await vi.advanceTimersByTimeAsync(0); expect(connects).toBe(2); // precheck, then the first readiness probe
    await vi.advanceTimersByTimeAsync(1000); expect(connects).toBe(3);
    await vi.advanceTimersByTimeAsync(2000); expect(connects).toBe(4);
    await vi.advanceTimersByTimeAsync(4000); expect(connects).toBe(5);
    await vi.advanceTimersByTimeAsync(7999); expect(connects).toBe(5);
    await vi.advanceTimersByTimeAsync(1); expect(connects).toBe(6);
    await vi.advanceTimersByTimeAsync(8000); expect(connects).toBe(7);
    service.close(); await vi.advanceTimersByTimeAsync(40000); await pending;
  } finally { vi.useRealTimers(); service.close(); }
});

test('wait, offset and fingerprint arguments reach the tools with their documented bounds', async () => {
  const server = new McpServer({ name: 'fixture', version: '1' });
  registerTerminalTools(server, PolicySchema.parse({ deleteEnabled: true, vm: { agentId: 'bc-test' }, terminal: { executeEnabled: true },
    defaultProfile: 'terminal', profiles: { terminal: { tools: ['*'] } } }));
  const client = new Client({ name: 'fixture-client', version: '1' });
  const [ct, st] = InMemoryTransport.createLinkedPair(); await server.connect(st); await client.connect(ct);
  try {
    const { tools } = await client.listTools();
    const props = (name: string) => (tools.find(tool => tool.name === name)?.inputSchema as { properties: Record<string, Record<string, unknown>> }).properties;
    expect(props('cursor_terminal_execute').waitMs).toMatchObject({ maximum: 10000, default: 0 });
    expect(props('cursor_terminal_read').waitMs).toMatchObject({ maximum: 40000, default: 0 });
    expect(props('cursor_terminal_execute').untilExit).toMatchObject({ type: 'boolean', default: false });
    expect(props('cursor_terminal_read').untilExit).toMatchObject({ type: 'boolean', default: false });
    expect(props('cursor_terminal_execute').expectedMachineFingerprint).toMatchObject({ type: 'string' });
    expect(props('cursor_terminal_read').outputOffset?.maximum).toBeGreaterThan(65536);
  } finally { await client.close(); await server.close(); }
});

test('every page of a multi-page tail counts toward release', async () => {
  const f = fixture(40, 1);
  try {
    await f.service.handle(f.request('execute')); await f.started();
    f.data(Buffer.from('H'.repeat(10) + 'm'.repeat(50) + 'T'.repeat(30))); f.exit(0); await f.finished();
    f.service.markDelivered('one', 0, 10, 90);
    f.service.markDelivered('one', 60, 70, 90); // first tail page of three
    f.service.markDelivered('one', 70, 80, 90);
    expect(await f.service.handle(f.request('execute', 'two'))).toMatchObject({ status: 'session_capacity' });
    f.service.markDelivered('one', 80, 90, 90);
    expect(await f.service.handle(f.request('execute', 'two'))).toMatchObject({ state: 'starting' });
  } finally { f.service.close(); }
});

test('an identical execute for a released command reports its machine fingerprint', async () => {
  const { machineFingerprint } = await import('../src/terminal-output.js');
  const f = fixture(65536, 1);
  try {
    await f.service.handle(f.request('execute')); await f.started(); f.data(Buffer.from('x')); f.exit(0); await f.finished();
    f.service.markDelivered('one', 0, 1, 1);
    await f.service.handle(f.request('execute', 'two'));
    expect(await f.service.handle(f.request('execute'))).toMatchObject({ status: 'result_released', commandOutcome: 'ended', machineFingerprint: machineFingerprint('machine-1') });
    expect(await f.service.handle(f.request('read'))).toMatchObject({ status: 'result_released', machineFingerprint: machineFingerprint('machine-1') });
  } finally { f.service.close(); }
});

test('a replayed execute waits for the same fingerprint verdict as the original', async () => {
  const { machineFingerprint } = await import('../src/terminal-output.js');
  const f = fixture();
  try {
    f.holdConnect();
    const request = { ...f.request('execute'), expectedMachineFingerprint: machineFingerprint('machine-2') };
    const first = f.service.handle(request);
    await vi.waitFor(() => expect(f.connectHeld()).toBe(true));
    const replay = f.service.handle({ ...request, waitMs: 5000 });
    f.releaseConnect();
    expect(await first).toMatchObject({ reason: 'machine_mismatch', commandOutcome: 'not_submitted' });
    expect(await replay).toMatchObject({ reason: 'machine_mismatch', commandOutcome: 'not_submitted', state: 'finished' });
    expect(f.calls).not.toContain('SpawnPty');
  } finally { f.service.close(); }
});

test('a guarded execute whose request stops before the machine verdict never submits', async () => {
  const { machineFingerprint } = await import('../src/terminal-output.js');
  const f = fixture();
  try {
    f.holdConnect();
    const abort = new AbortController();
    const pending = f.service.handle({ ...f.request('execute'), expectedMachineFingerprint: machineFingerprint('machine-1') }, abort.signal);
    await vi.waitFor(() => expect(f.connectHeld()).toBe(true));
    abort.abort();
    expect(await pending).toMatchObject({ status: 'request_cancelled', commandOutcome: 'not_submitted' });
    f.releaseConnect();
    expect(await f.finished()).toMatchObject({ commandOutcome: 'not_submitted', reason: 'cancelled_before_submission', cleanup: 'not_created' });
    expect(f.calls).not.toContain('SpawnPty');
  } finally { f.service.close(); }
});

function profileExecuteHarness(options: { admissionMs: number; connectMs: number }) {
  const calls: string[] = [];
  let slow = false;
  const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
  const service = new TerminalService('bc-test', { async connect() {
    if (slow) await delay(options.connectMs);
    return { machineId: 'machine-1', peer: {
      async unary(method: string) { calls.push(method); return method === 'SpawnPty' ? { ptyId: 'owned' } : { ptys: [] }; },
      stream: () => new Promise<void>(() => {}), close() {} } };
  } });
  const handlers = new Map<string, (args: Record<string, unknown>) => Promise<{ structuredContent?: Record<string, unknown> }>>();
  const server = { server: {}, registerTool(name: string, _config: unknown, handler: (args: Record<string, unknown>) => Promise<{ structuredContent?: Record<string, unknown> }>) { handlers.set(name, handler); } } as unknown as McpServer;
  const scope = { assert: async () => { if (slow) await delay(options.admissionMs); } };
  registerTerminalTools(server, PolicySchema.parse({ deleteEnabled: true, vm: { targets: 'profile' }, terminal: { executeEnabled: true },
    defaultProfile: 'terminal', profiles: { terminal: { tools: ['*'] } } }), '', service, scope);
  const execute = async (expectedMachineFingerprint?: string) => {
    const status = (await handlers.get('cursor_vm_status')!({ agentId: 'bc-test', overview: false, targetOffset: 0, targetLimit: 10 })).structuredContent!;
    slow = true;
    return { calls, service, status, run: handlers.get('cursor_terminal_execute')!({ agentId: 'bc-test', sessionId: status.sessionId, commandId: 'one', command: 'true',
      timeoutMs: 1000, waitMs: 0, ...(expectedMachineFingerprint ? { expectedMachineFingerprint } : {}) }) };
  };
  return { execute, calls, service };
}

test('profile admission has its own budget, so a slow lookup plus discovery still reaches the fingerprint verdict', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const { machineFingerprint } = await import('../src/terminal-output.js');
  const h = profileExecuteHarness({ admissionMs: 25000, connectMs: 25000 });
  try {
    const started = await h.execute(machineFingerprint('machine-1'));
    await vi.advanceTimersByTimeAsync(50000);
    const result = (await started.run).structuredContent!;
    // 25 s + 25 s exceeds one 45 s budget; the caller must not see a deadline for a command that then submits.
    expect(result).toMatchObject({ status: 'command', state: 'running' });
    expect(h.calls).toContain('SpawnPty');
  } finally { h.service.close(); vi.useRealTimers(); }
});

test('profile admission that runs out reports a deadline with nothing submitted', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const { machineFingerprint } = await import('../src/terminal-output.js');
  const h = profileExecuteHarness({ admissionMs: 40000, connectMs: 1 });
  try {
    const started = await h.execute(machineFingerprint('machine-1'));
    await vi.advanceTimersByTimeAsync(31000);
    expect((await started.run).structuredContent).toMatchObject({ status: 'deadline', commandOutcome: 'not_submitted' });
    await vi.advanceTimersByTimeAsync(20000);
    expect(h.calls).not.toContain('SpawnPty');
  } finally { h.service.close(); vi.useRealTimers(); }
});

test('a response too tight for the stream-loss hint drops the hint and still advances the cursor', async () => {
  const { fitTerminalPage } = await import('../src/terminal-output.js');
  const base = (pad: number) => ({ status: 'command', agentId: 'bc-test', commandId: 'one', outputReadFailed: true, reason: 'x'.repeat(pad),
    outputOffset: 10, outputLength: 90, output: '' });
  let pad = 0; while (fitTerminalPage(base(pad + 1), 1024).status !== 'response_budget_too_small') pad++;
  const server = new McpServer({ name: 'fixture', version: '1' });
  const backend = { async handle() { return base(pad); }, close() {}, markDelivered() {} };
  registerTerminalTools(server, PolicySchema.parse({ maxResponseBytes: 1024, vm: { agentId: 'bc-test' } }), '', backend);
  const client = new Client({ name: 'fixture-client', version: '1' });
  const [ct, st] = InMemoryTransport.createLinkedPair(); await server.connect(st); await client.connect(ct);
  try {
    await client.callTool({ name: 'cursor_vm_status', arguments: {} }); // establishes the target
    const result = await client.callTool({ name: 'cursor_terminal_read', arguments: { sessionId: '11111111-1111-4111-8111-111111111111', commandId: 'one' } });
    expect(result.structuredContent).toMatchObject({ status: 'command', outputNextOffset: 10 });
    expect(result.structuredContent).not.toHaveProperty('hint');
  } finally { await client.close(); await server.close(); }
});
