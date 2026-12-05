import { test, expect, vi } from 'vitest';
import { TerminalSessions } from '../src/terminal-sessions.js';
import { TerminalFailure, type TerminalConnector, type TerminalPeer } from '../src/terminal-gateway.js';
import { createWaitScope } from '../src/wait.js';
import { withWaitScope } from '../src/request-context.js';

function fixture(bytes = 65536, capacity = 4) {
  const calls: { method: string; input: Record<string, unknown> }[] = [];
  const listeners = new Map<string, { event: (e: Record<string, unknown>) => void; reject: (e: Error) => void }>();
  const present = new Set<string>(); let releaseSpawn: (() => void) | undefined; let pauseSpawn = false;
  let counter = 0, failInput = false, failCleanup = false, changed = false, failSpawn = false, hangCleanup = false;
  let timeoutMethod: string | undefined;
  let deniedMethod: string | undefined;
  let denyConnect = false;
  let pauseConnect = false, releaseConnect: (() => void) | undefined;
  const connector: TerminalConnector = { async connect(expected) {
    calls.push({ method: 'Connect', input: { expected } });
    if (denyConnect) { denyConnect = false; throw new TerminalFailure('terminal_permission_denied', false, { operation: 'GetMachine', httpStatus: 403 }); }
    if (pauseConnect) await new Promise<void>(resolve => { releaseConnect = resolve; });
    if (changed && expected) throw new TerminalFailure('machine_changed');
    const peer: TerminalPeer = { async unary(method, input, submitted) {
      calls.push({ method, input }); submitted?.();
      if (method === deniedMethod) { deniedMethod = undefined; throw new TerminalFailure('terminal_permission_denied', true, { operation: method, httpStatus: 403 }); }
      if (method === timeoutMethod) { timeoutMethod = undefined; throw new TerminalFailure('terminal_rpc_timeout', true); }
      if (method === 'SpawnPty') { if (pauseSpawn) await new Promise<void>(resolve => { releaseSpawn = resolve; }); if (failSpawn) throw new TerminalFailure('gateway_disconnected', true); const ptyId = `pty-${++counter}`; present.add(ptyId); return { ptyId }; }
      if (method === 'SendInput' && failInput) throw new TerminalFailure('gateway_disconnected', true);
      if (method === 'TerminatePty') { if (hangCleanup) return new Promise(() => {}); if (failCleanup) throw new TerminalFailure('gateway_disconnected', true); present.delete(input.ptyId as string); }
      if (method === 'ListPtys') return { ptys: [...present].map(ptyId => ({ ptyId })) };
      return { success: true };
    }, stream(_method, input, event, signal) {
      calls.push({ method: 'AttachPty', input });
      return new Promise<void>((_resolve, reject) => {
        listeners.set(input.ptyId as string, { event: e => { try { event(e); } catch (error) { reject(error as Error); } }, reject });
        signal.addEventListener('abort', () => reject(new TerminalFailure('request_cancelled')), { once: true });
      });
    }, close() { calls.push({ method: 'Close', input: {} }); } };
    return { machineId: 'machine', peer };
  } };
  const service = new TerminalSessions(connector, bytes, capacity);
  const request = (operation: string, args = {}) => ({ operation, sessionId: service.sessionId, ...args });
  return { service, calls, request, pauseSpawn: () => { pauseSpawn = true; }, releaseSpawn: () => releaseSpawn!(),
    pauseConnect: () => { pauseConnect = true; }, releaseConnect: () => { pauseConnect = false; releaseConnect!(); },
    timeoutNext: (method: string) => { timeoutMethod = method; },
    denyNext: (method: string) => { deniedMethod = method; }, connectDenied: () => { denyConnect = true; },
    inputFails: () => { failInput = true; }, cleanupFails: () => { failCleanup = true; }, hangCleanup: () => { hangCleanup = true; }, recover: () => { failCleanup = false; },
    changed: () => { changed = true; }, spawnFails: () => { failSpawn = true; },
    event: (event: Record<string, unknown>, pty = 'pty-1') => listeners.get(pty)!.event(event),
    drop: (pty = 'pty-1') => listeners.get(pty)!.reject(new TerminalFailure('gateway_disconnected')),
    dropWith: (code: string, httpStatus: number, pty = 'pty-1') =>
      listeners.get(pty)!.reject(new TerminalFailure(code, true, { operation: 'AttachPty', httpStatus })),
    async create(sequence = 1) { return service.handle(request('create', { sequence })); },
  };
}

test('creation keeps its connection for attachment and input, then reconnects after stream loss', async () => {
  const f = fixture();
  try {
    const created = await f.create();
    expect(f.calls.map(c => c.method)).toEqual(['Connect', 'SpawnPty', 'AttachPty']);
    await f.service.handle(f.request('input', { terminalId: created.terminalId, sequence: 1, data: 'pwd\n' }));
    expect(f.calls.filter(c => c.method === 'Connect')).toHaveLength(1);
    f.drop();
    await vi.waitFor(async () => expect((await f.service.handle(f.request('list'))).terminals).toMatchObject([{ state: 'detached' }]));
    expect(f.calls.filter(c => c.method === 'Close')).toHaveLength(1);
    await f.service.handle(f.request('attach', { terminalId: created.terminalId }));
    expect(f.calls.filter(c => c.method === 'Connect').map(c => c.input.expected)).toEqual([undefined, 'machine']);
  } finally { f.service.close(); }
});

test.each(['create', 'input'])('cancelled %s observation reports a pending owner as unknown before submission', async operation => {
  const f = fixture(), stop = new AbortController();
  try {
    const created = operation === 'input' ? await f.create() : undefined;
    if (created) {
      f.drop();
      await vi.waitFor(async () => expect((await f.service.handle(f.request('list'))).terminals).toMatchObject([{ state: 'detached' }]));
    }
    f.pauseConnect();
    const request = f.request(operation, { sequence: 1, ...(created ? { terminalId: created.terminalId, data: 'pwd\n' } : {}) });
    const pending = f.service.handle(request, stop.signal);
    await vi.waitFor(() => expect(f.calls.filter(call => call.method === 'Connect')).toHaveLength(created ? 2 : 1));
    stop.abort();
    expect(await pending).toMatchObject({ status: 'request_cancelled',
      ...(created ? { inputOutcome: 'unknown', lastInputOutcome: 'unknown', nextInputSequence: 2 } : { creationOutcome: 'unknown', state: 'starting' }) });
    f.releaseConnect();
    const method = created ? 'SendInput' : 'SpawnPty';
    await vi.waitFor(() => expect(f.calls.filter(call => call.method === method)).toHaveLength(1));
    await vi.waitFor(async () => expect(await f.service.handle(request)).toMatchObject(created ? { inputOutcome: 'submitted' } : { creationOutcome: 'submitted' }));
    expect(f.calls.filter(call => call.method === method)).toHaveLength(1);
  } finally { f.service.close(); }
});

test('accepted shell creation retains its reservation after the caller stops observing', async () => {
  const f = fixture(), observer = createWaitScope({ timeoutMs: 1000 });
  try {
    f.pauseSpawn();
    const creating = withWaitScope(observer, () => f.create());
    await vi.waitFor(() => expect(f.calls.some(call => call.method === 'SpawnPty')).toBe(true));
    observer.stop('caller_cancelled');
    expect(await creating).toMatchObject({ status: 'request_cancelled', state: 'starting', creationOutcome: 'unknown' });
    expect(f.service.retention.creating).toBe(true);
    expect(await f.create(2)).toMatchObject({ status: 'busy' });
    f.releaseSpawn();
    await vi.waitFor(async () => expect(await f.create()).toMatchObject({ creationOutcome: 'submitted' }));
    expect(f.calls.filter(call => call.method === 'SpawnPty')).toHaveLength(1);
    expect(f.calls.some(call => call.method === 'TerminatePty')).toBe(false);
  } finally { observer.dispose(); f.service.close(); }
});

test('a late spawn identity updates its retained shell record after bounded startup stops', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const f = fixture();
  try {
    f.pauseSpawn();
    const creating = f.create();
    await vi.advanceTimersByTimeAsync(30000);
    expect(await creating).toMatchObject({ state: 'unknown', creationOutcome: 'unknown', cleanup: 'identity_unknown' });
    f.releaseSpawn();
    await vi.advanceTimersByTimeAsync(0);
    expect(await f.create()).toMatchObject({ state: 'detached', creationOutcome: 'submitted', releaseAvailable: false });
    expect(f.calls.filter(call => call.method === 'SpawnPty')).toHaveLength(1);
  } finally { f.service.close(); vi.useRealTimers(); }
});

test('cleanup that ignores cancellation returns termination_unconfirmed within its independent allowance', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const f = fixture();
  try {
    const created = await f.create(); f.hangCleanup();
    const closing = f.service.handle(f.request('close', { terminalId: created.terminalId }));
    await vi.advanceTimersByTimeAsync(30000);
    expect(await closing).toMatchObject({ state: 'detached', cleanup: 'termination_unconfirmed' });
    expect((await f.service.handle(f.request('list'))).terminals).toHaveLength(1);
  } finally { f.service.close(); vi.useRealTimers(); }
});

test('owned sessions support persistent input/resize, bounded concurrency and safe sequence retirement', async () => {
  const f = fixture(65536, 2), a = await f.create(), b = await f.create(2);
  expect(a.terminalId).not.toBe(b.terminalId); expect(await f.create(3)).toMatchObject({ status: 'session_capacity' });
  const input = f.request('input', { terminalId: a.terminalId, sequence: 1, data: 'cd /tmp\n' });
  // 5462 euro signs are 16386 UTF-8 bytes. Refused before any sequence bookkeeping, so sequence 1 stays usable below.
  expect(await f.service.handle({ ...input, data: '€'.repeat(5462) })).toMatchObject({ status: 'invalid_request',
    inputOutcome: 'not_submitted', reason: 'input_too_large', bytes: 16386, maxBytes: 16384 });
  expect(f.calls.some(c => c.method === 'SendInput')).toBe(false);
  expect(await f.service.handle(input)).toMatchObject({ inputOutcome: 'submitted', nextInputSequence: 2 });
  expect(await f.service.handle(input)).toMatchObject({ inputOutcome: 'submitted' });
  expect(await f.service.handle({ ...input, data: 'changed' })).toMatchObject({ status: 'sequence_conflict' });
  await f.service.handle({ ...input, sequence: 2, data: '\x03' });
  expect(await f.service.handle(input)).toMatchObject({ status: 'request_retired' });
  expect(f.calls.filter(c => c.method === 'SendInput')).toHaveLength(2);
  expect(Buffer.from(f.calls.filter(c => c.method === 'SendInput')[1]!.input.data as string, 'base64').toString()).toBe('\x03');
  expect(await f.service.handle(f.request('resize', { terminalId: a.terminalId, cols: 120, rows: 40 }))).toMatchObject({ status: 'resized' });
  expect(await f.service.handle(f.request('close', { terminalId: a.terminalId }))).toMatchObject({ status: 'closed' });
  expect(await f.create(1)).toMatchObject({ status: 'request_retired' });
  expect((await f.create(3)).terminalId).toBeTypeOf('string');
  // Input at the byte limit is accepted.
  expect(await f.service.handle(f.request('input', { terminalId: b.terminalId, sequence: 1, data: 'x'.repeat(16384) })))
    .toMatchObject({ inputOutcome: 'submitted', nextInputSequence: 2 }); f.service.close();
});

test('interactive read and attach allow larger requested code-point pages and keep the default', async () => {
  const f = fixture(), a = await f.create();
  const output = '🌍'.repeat(10000);
  try {
    f.event({ eventId: 'large', ptyData: { data: Buffer.from(output).toString('base64') } });
    expect(await f.service.handle(f.request('read', { terminalId: a.terminalId })))
      .toMatchObject({ output: '🌍'.repeat(2000), outputNextOffset: 2000 });
    for (const operation of ['read', 'attach']) {
      expect(await f.service.handle(f.request(operation, { terminalId: a.terminalId, outputLimit: 16384 })))
        .toMatchObject({ output, outputNextOffset: 10000 });
      expect(await f.service.handle(f.request(operation, { terminalId: a.terminalId, outputLimit: 16385 })))
        .toMatchObject({ status: 'invalid_request' });
    }
  } finally { f.service.close(); }
});

test('stream loss detaches, resumes from opaque cursor, suppresses replay and exposes output gaps', async () => {
  const f = fixture(12), a = await f.create();
  const data = (eventId: string, text: string) => ({ eventId, ptyData: { data: Buffer.from(text).toString('base64') } });
  f.event(data('opaque-a', '🌍🌍')); f.drop();
  await vi.waitFor(async () => expect((await f.service.handle(f.request('list'))).terminals).toMatchObject([{ state: 'detached' }]));
  expect(f.calls.some(c => c.method === 'TerminatePty')).toBe(false);
  await f.service.handle(f.request('attach', { terminalId: a.terminalId }));
  expect(f.calls.filter(c => c.method === 'AttachPty').at(-1)?.input).toMatchObject({ lastEventId: 'opaque-a' });
  f.event(data('opaque-a', '🌍🌍')); f.event(data('opaque-b', '🌍🌍'));
  expect(await f.service.handle(f.request('read', { terminalId: a.terminalId, outputOffset: 0 })))
    .toMatchObject({ output: '🌍🌍🌍', outputGap: 1, outputOffset: 1, outputNextOffset: 4, reconnectGapPossible: true });
  f.service.close();
});

test('small appends to saturated scrollback do not remeasure the retained tail', async () => {
  const f = fixture(), created = await f.create();
  try {
    f.event({ eventId: 'full', ptyData: { data: Buffer.from('x'.repeat(65536)).toString('base64') } });
    const data = Buffer.from('y'.repeat(64)).toString('base64');
    const measure = vi.spyOn(Buffer, 'byteLength');
    try {
      f.event({ eventId: 'append', ptyData: { data } });
      expect(measure.mock.calls.length).toBeLessThan(256);
    } finally { measure.mockRestore(); }
    expect(await f.service.handle(f.request('read', { terminalId: created.terminalId, outputOffset: 65536 })))
      .toMatchObject({ output: 'y'.repeat(64), outputStartOffset: 64, outputEndOffset: 65600,
        outputOffset: 65536, outputNextOffset: 65600 });
  } finally { f.service.close(); }
});

test.each([0, 1, 5, 12])('scrollback preserves Unicode suffixes and offsets with a %i-byte cap', async capacity => {
  const f = fixture(capacity), created = await f.create();
  let expected = '', end = 0;
  try {
    const chunks = ['a🌍é', 'b', '🌍'.repeat(8), '', '€z', 'tail'];
    for (const [index, text] of chunks.entries()) {
      end += [...text].length;
      const points = [...expected + text];
      let bytes = 0, keep = points.length;
      while (keep > 0 && bytes + Buffer.byteLength(points[keep - 1]!) <= capacity) {
        bytes += Buffer.byteLength(points[--keep]!);
      }
      expected = points.slice(keep).join('');
      f.event({ eventId: `chunk-${index}`, ptyData: { data: Buffer.from(text).toString('base64') } });
      const start = end - [...expected].length;
      expect(await f.service.handle(f.request('read', { terminalId: created.terminalId, outputOffset: 0 })))
        .toMatchObject({ output: expected, outputStartOffset: start, outputEndOffset: end,
          outputGap: start, outputOffset: start, outputNextOffset: end });
    }
  } finally { f.service.close(); }
});

test('uncertain input and spawn cannot be replayed by retrying their sequence', async () => {
  const f = fixture(), a = await f.create(); f.inputFails();
  const input = f.request('input', { terminalId: a.terminalId, sequence: 1, data: 'echo test\n' });
  expect(await f.service.handle(input)).toMatchObject({ inputOutcome: 'unknown' });
  expect(await f.service.handle(input)).toMatchObject({ inputOutcome: 'unknown' });
  expect(f.calls.filter(c => c.method === 'SendInput')).toHaveLength(1); f.service.close();
  const g = fixture(); g.spawnFails();
  expect(await g.create()).toMatchObject({ creationOutcome: 'unknown', cleanup: 'identity_unknown' });
  expect(await g.create()).toMatchObject({ creationOutcome: 'unknown' });
  expect(g.calls.filter(c => c.method === 'SpawnPty')).toHaveLength(1); g.service.close();
});

test.each(['input', 'resize'] as const)('unary %s timeout detaches only its session and permits explicit cursor reattachment without replay', async operation => {
  const f = fixture(), a = await f.create(), b = await f.create(2);
  f.event({ eventId: 'cursor-before-timeout', ptyData: { data: Buffer.from('ready').toString('base64') } });
  f.event({ eventId: 'other-cursor', ptyData: { data: '' } }, 'pty-2');
  const request = f.request(operation, { terminalId: a.terminalId, sequence: 1, data: 'marker\n', cols: 100, rows: 30 });
  f.timeoutNext(operation === 'input' ? 'SendInput' : 'ResizePty');
  expect(await f.service.handle(request)).toMatchObject({ status: 'terminal_rpc_timeout',
    ...(operation === 'input' ? { inputOutcome: 'unknown', nextInputSequence: 2 } : {}) });
  expect((await f.service.handle(f.request('list'))).terminals).toEqual([
    { terminalId: a.terminalId, state: 'detached' }, { terminalId: b.terminalId, state: 'attached' },
  ]);
  expect(f.calls.filter(c => c.method === 'AttachPty')).toHaveLength(2);
  if (operation === 'input') expect(await f.service.handle(request)).toMatchObject({ inputOutcome: 'unknown' });
  expect(await f.service.handle(f.request('attach', { terminalId: a.terminalId }))).toMatchObject({ reconnectGapPossible: true });
  expect(f.calls.filter(c => c.method === 'AttachPty')).toHaveLength(3);
  expect(f.calls.filter(c => c.method === 'AttachPty').at(-1)?.input).toEqual({ ptyId: 'pty-1', lastEventId: 'cursor-before-timeout' });
  expect(f.calls.filter(c => c.method === (operation === 'input' ? 'SendInput' : 'ResizePty'))).toHaveLength(1);
  expect(f.calls.some(c => c.method === 'TerminatePty')).toBe(false);
  const next = operation === 'input' ? 2 : 1;
  expect(await f.service.handle(f.request('input', { terminalId: a.terminalId, sequence: next, data: 'new input\n' })))
    .toMatchObject({ inputOutcome: 'submitted', nextInputSequence: next + 1 });
  f.service.close();
});

test('close retries unresolved cleanup, and refuses cleanup against a replacement machine', async () => {
  const f = fixture(), a = await f.create(); f.cleanupFails();
  expect(await f.service.handle(f.request('close', { terminalId: a.terminalId }))).toMatchObject({ cleanup: 'termination_unconfirmed', reconnectGapPossible: true });
  f.recover(); expect(await f.service.handle(f.request('close', { terminalId: a.terminalId }))).toMatchObject({ status: 'closed' });
  const b = await f.create(2); f.changed(); const before = f.calls.filter(c => c.method === 'TerminatePty').length;
  expect(await f.service.handle(f.request('close', { terminalId: b.terminalId }))).toMatchObject({ cleanup: 'machine_changed' });
  expect(f.calls.filter(c => c.method === 'TerminatePty')).toHaveLength(before);
  expect(await f.service.handle(f.request('close', { terminalId: b.terminalId, forget: true }))).toMatchObject({ status: 'released', remoteOutcome: 'unknown', cleanup: 'machine_changed' });
  expect((await f.service.handle(f.request('list'))).terminals).toEqual([]);
  expect(f.calls.filter(c => c.method === 'TerminatePty')).toHaveLength(before); f.service.close();
});

test('wait cancellation and MCP shutdown leave shells alive; only shell exit marks completion', async () => {
  const f = fixture(), a = await f.create(), abort = new AbortController();
  const waiting = f.service.handle(f.request('read', { terminalId: a.terminalId, waitMs: 10000 }), abort.signal); abort.abort();
  expect(await waiting).toMatchObject({ state: 'attaching' });
  f.event({ eventId: 'exit', ptyExited: { signal: 15 } });
  expect(await f.service.handle(f.request('read', { terminalId: a.terminalId }))).toMatchObject({ state: 'exited', signal: 15, exitCode: null });
  await f.create(2); f.service.close(); expect(f.calls.some(c => c.method === 'TerminatePty')).toBe(false);
});

 test('forget releases only unknown identities and never restores old create authority', async () => {
  const f = fixture(65536, 1); f.spawnFails(); const a = await f.create();
  expect(await f.create(2)).toMatchObject({ status: 'session_capacity' });
  expect(await f.service.handle(f.request('close', { terminalId: a.terminalId, forget: true }))).toMatchObject({ status: 'released', remoteOutcome: 'unknown' });
  expect(await f.create(1)).toMatchObject({ status: 'request_retired' });
  expect(await f.create(2)).toMatchObject({ creationOutcome: 'unknown' });
  expect(f.calls.filter(c => c.method === 'SpawnPty')).toHaveLength(2); f.service.close();
  const g = fixture(); const healthy = await g.create();
  expect(await g.service.handle(g.request('close', { terminalId: healthy.terminalId, forget: true }))).toMatchObject({ status: 'release_not_allowed' });
  expect((await g.service.handle(g.request('list'))).terminals).toHaveLength(1); g.service.close();
});

 test('forget cannot retire a spawn whose reply is still in flight', async () => {
  const f = fixture(); f.pauseSpawn(); const creating = f.create();
  await vi.waitFor(() => expect(f.calls.some(c => c.method === 'SpawnPty')).toBe(true));
  const list = await f.service.handle(f.request('list'));
  const terminalId = (list.terminals as {terminalId: string}[])[0]!.terminalId;
  expect(await f.service.handle(f.request('close', { terminalId, forget: true }))).toMatchObject({ status: 'release_not_allowed' });
  f.releaseSpawn(); expect(await creating).toMatchObject({ creationOutcome: 'submitted' });
  expect((await f.service.handle(f.request('list'))).terminals).toHaveLength(1); f.service.close();
});

test.each(['input', 'resize'] as const)('a 403 from %s detaches the session and the next attach rediscovers without replaying input', async operation => {
  const f = fixture(), created = await f.create();
  f.event({ eventId: 'cursor-1', ptyData: { data: Buffer.from('ready').toString('base64') } });
  f.denyNext(operation === 'input' ? 'SendInput' : 'ResizePty');
  const request = f.request(operation, { terminalId: created.terminalId, sequence: 1, data: 'pwd\n', cols: 100, rows: 30 });
  expect(await f.service.handle(request)).toMatchObject({ status: 'terminal_permission_denied', failedOperation: operation === 'input' ? 'SendInput' : 'ResizePty', httpStatus: 403,
    ...(operation === 'input' ? { inputOutcome: 'unknown' } : {}) });
  expect((await f.service.handle(f.request('list'))).terminals).toEqual([{ terminalId: created.terminalId, state: 'detached' }]);
  expect(f.calls.filter(c => c.method === 'Connect')).toHaveLength(1);
  expect(await f.service.handle(f.request('attach', { terminalId: created.terminalId }))).toMatchObject({ state: 'attaching', reconnectGapPossible: true });
  // Reattachment connects through the connector again, which is where credentials are rediscovered.
  expect(f.calls.filter(c => c.method === 'Connect')).toHaveLength(2);
  expect(f.calls.filter(c => c.method === 'AttachPty').at(-1)?.input).toEqual({ ptyId: 'pty-1', lastEventId: 'cursor-1' });
  expect(f.calls.filter(c => c.method === (operation === 'input' ? 'SendInput' : 'ResizePty'))).toHaveLength(1);
  f.service.close();
});

test('a detached session keeps the failed stream method, status and reason until it reattaches', async () => {
  const f = fixture(), created = await f.create(), stop = new AbortController();
  f.dropWith('terminal_rpc_failed', 503);
  await vi.waitFor(async () => expect(await f.service.handle(f.request('list'))).toMatchObject({ terminals: [{ state: 'detached' }] }));
  f.pauseConnect();
  const reading = f.service.handle(f.request('read', { terminalId: created.terminalId }), stop.signal);
  await vi.waitFor(() => expect(f.calls.filter(c => c.method === 'Connect')).toHaveLength(2));
  stop.abort();
  expect(await reading).toMatchObject({ status: 'request_cancelled', state: 'detached', reason: 'terminal_rpc_failed', failedOperation: 'AttachPty', httpStatus: 503 });
  f.releaseConnect();
  await vi.waitFor(async () => expect(await f.service.handle(f.request('list'))).toMatchObject({ terminals: [{ state: 'attaching' }] }));
  f.event({ eventId: 'cursor-2', ptyData: { data: '' } });
  const healed = await f.service.handle(f.request('read', { terminalId: created.terminalId }));
  expect(healed).toMatchObject({ state: 'attached', reason: null }); expect(healed).not.toHaveProperty('httpStatus'); expect(healed).not.toHaveProperty('failedOperation');
  f.service.close();
});

test('a rejected rediscovery during attach reports its method and status, and a later attach recovers', async () => {
  const f = fixture(), created = await f.create();
  f.drop();
  await vi.waitFor(async () => expect(await f.service.handle(f.request('list'))).toMatchObject({ terminals: [{ state: 'detached' }] }));
  f.connectDenied();
  expect(await f.service.handle(f.request('attach', { terminalId: created.terminalId }))).toMatchObject({ state: 'detached',
    reason: 'terminal_permission_denied', failedOperation: 'GetMachine', httpStatus: 403 });
  expect(await f.service.handle(f.request('attach', { terminalId: created.terminalId }))).toMatchObject({ state: 'attaching' });
  f.event({ eventId: 'cursor-2', ptyData: { data: '' } });
  const healed = await f.service.handle(f.request('read', { terminalId: created.terminalId }));
  expect(healed).toMatchObject({ state: 'attached', reason: null }); expect(healed).not.toHaveProperty('httpStatus');
  f.service.close();
});

test('a recovered session that exits, and one whose close fails, replace stale failure details with their own reason', async () => {
  const f = fixture(), a = await f.create(), b = await f.create(2);
  for (const [pty, id] of [['pty-1', a.terminalId], ['pty-2', b.terminalId]] as const) {
    f.dropWith('terminal_rpc_failed', 503, pty);
    await vi.waitFor(async () => expect((await f.service.handle(f.request('list'))).terminals).toContainEqual({ terminalId: id, state: 'detached' }));
    expect(await f.service.handle(f.request('attach', { terminalId: id }))).toMatchObject({ state: 'attaching', httpStatus: 503, failedOperation: 'AttachPty' });
  }
  f.event({ eventId: 'bye', ptyExited: { exitCode: 0 } });
  const exited = await f.service.handle(f.request('read', { terminalId: a.terminalId }));
  expect(exited).toMatchObject({ state: 'exited', reason: 'completed' });
  expect(exited).not.toHaveProperty('httpStatus'); expect(exited).not.toHaveProperty('failedOperation');
  f.cleanupFails();
  const closed = await f.service.handle(f.request('close', { terminalId: b.terminalId }));
  expect(closed).toMatchObject({ state: 'detached', reason: 'termination_unconfirmed', cleanup: 'termination_unconfirmed' });
  expect(closed).not.toHaveProperty('httpStatus'); expect(closed).not.toHaveProperty('failedOperation');
  f.service.close();
});
