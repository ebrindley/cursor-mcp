import { expect, test, vi } from 'vitest';
import { CursorTerminalConnector, TerminalFailure, TerminalGateway, type Pod } from '../src/terminal-gateway.js';
import { createWaitScope } from '../src/wait.js';
import { withWaitScope } from '../src/request-context.js';

const pod: Pod = { tenantId: 'tenant-test', podId: 'pod-test', cluster: 'cluster-test', networkToken: 'private-network', ptyAuthToken: 'private-pty' };
const encode = (value: unknown, flags = 0) => {
  const b = Buffer.from(JSON.stringify(value)), h = Buffer.alloc(5); h[0] = flags; h.writeUInt32BE(b.length, 1); return Buffer.concat([h, b]);
};
class Socket extends EventTarget {
  readyState = 0;
  sent: Record<string, unknown>[] = [];
  respond: (frame: Record<string, unknown>) => void = () => {};
  constructor(openAfterMs = 0) {
    super();
    const open = () => { this.readyState = 1; this.dispatchEvent(new Event('open')); };
    if (openAfterMs) setTimeout(open, openAfterMs); else queueMicrotask(open);
  }
  send(text: string) { const f = JSON.parse(text); this.sent.push(f); if (f.type === 1) this.respond(f); }
  frame(value: unknown) { this.dispatchEvent(Object.assign(new Event('message'), { data: JSON.stringify(value) })); }
  close() { if (this.readyState === 3) return; this.readyState = 3; this.dispatchEvent(new Event('close')); }
  reply(id: unknown, value: unknown = {}, status = 200) {
    this.frame({ type: 4, requestId: id, status, headers: {} });
    this.frame({ type: 3, requestId: id, body: Buffer.from(JSON.stringify(value)).toString('base64') });
    this.frame({ type: 5, requestId: id, trailers: {} });
  }
}
function fixture(timeout = 1000, keepaliveMs = 0) { // Keepalives stay off unless a case exercises them.
  let socket!: Socket;
  const gateway = new TerminalGateway(pod, () => { socket = new Socket(); return socket as unknown as WebSocket; }, timeout, undefined, keepaliveMs);
  return { gateway, socket: () => socket };
}
const listPtys = (socket: Socket) => socket.sent.filter(frame => frame.type === 1 && String(frame.path).endsWith('/ListPtys'));

test('a synchronous send failure is not a submitted terminal RPC', async () => {
  const f = fixture(), submitted = vi.fn();
  const pending = f.gateway.unary('SpawnPty', {}, submitted);
  f.socket().send = () => { throw new Error('socket not writable'); };
  try {
    await expect(pending).rejects.toMatchObject({ code: 'gateway_send_failed', submitted: false });
    expect(submitted).not.toHaveBeenCalled();
  } finally { f.gateway.close(); }
});

test('JSON unary request uses exact service route, accepts an empty default response and closes cleanly', async () => {
  const f = fixture();
  const result = f.gateway.unary('ListPtys', {});
  f.socket().respond = frame => f.socket().reply(frame.requestId);
  expect(await result).toEqual({});
  expect(f.socket().sent[0]).toMatchObject({ path: '/agent.v1.PtyHostService/ListPtys', headers: { 'content-type': 'application/json', authorization: 'Bearer private-pty' } });
  f.gateway.close(); expect(f.socket().readyState).toBe(3);
});

test('Connect stream reconstructs split headers/payloads and a coalesced terminal end frame', async () => {
  const f = fixture(), controller = new AbortController(), events: unknown[] = [];
  const result = f.gateway.stream('AttachPty', { ptyId: 'owned' }, event => events.push(event), controller.signal);
  f.socket().respond = frame => {
    const all = Buffer.concat([encode({ ptyData: { data: Buffer.from('🌍').toString('base64') } }), encode({ ptyExited: { exitCode: 7 } }), encode({}, 2)]);
    f.socket().frame({ type: 4, requestId: frame.requestId, status: 200 });
    for (const chunk of [all.subarray(0, 2), all.subarray(2, 13), all.subarray(13)]) f.socket().frame({ type: 3, requestId: frame.requestId, body: chunk.toString('base64') });
    f.socket().frame({ type: 5, requestId: frame.requestId, trailers: {} });
  };
  await result; expect(events).toHaveLength(2); expect(events[1]).toEqual({ ptyExited: { exitCode: 7 } });
  f.gateway.close();
});

test.each([401, 403, 503])('stream rejects HTTP %i headers without waiting for a body or end frame', async status => {
  const f = fixture(), controller = new AbortController(), events = vi.fn();
  let failure: unknown;
  const result = f.gateway.stream('AttachPty', { ptyId: 'owned' }, events, controller.signal).catch(error => { failure = error; });
  f.socket().respond = frame => f.socket().frame({ type: 4, requestId: frame.requestId, status });
  try {
    await vi.waitFor(() => expect(failure).toMatchObject({ submitted: true,
      code: status === 401 || status === 403 ? 'terminal_permission_denied' : 'terminal_rpc_failed',
      detail: { operation: 'AttachPty', httpStatus: status } }));
    expect(f.socket().sent.filter(frame => frame.type === 2)).toEqual([{ type: 2, requestId: f.socket().sent[0]!.requestId }]);
    expect(events).not.toHaveBeenCalled();
  } finally { f.gateway.close(); await result; }
});

test('a JSON rejection body cannot become a Connect framing error or leak into the failure', async () => {
  const f = fixture(), controller = new AbortController();
  const result = f.gateway.stream('AttachPty', { ptyId: 'owned' }, () => {}, controller.signal);
  f.socket().respond = frame => f.socket().reply(frame.requestId, { code: 'permission_denied', message: 'private-pty' }, 403);
  try {
    const error = await result.catch(error => error);
    expect(error).toMatchObject({ code: 'terminal_permission_denied', detail: { operation: 'AttachPty', httpStatus: 403 } });
    expect(JSON.stringify(error)).not.toContain('private-pty');
  } finally { f.gateway.close(); }
});

test.each(['error', 'truncated', 'oversize', 'malformed'] as const)('invalid stream %s rejects without leaking gateway secrets', async mode => {
  const f = fixture(), controller = new AbortController();
  const result = f.gateway.stream('AttachPty', { ptyId: 'owned' }, () => {}, controller.signal);
  f.socket().respond = frame => {
    f.socket().frame({ type: 4, requestId: frame.requestId, status: 200 });
    let body = mode === 'error' ? encode({ error: { code: 'internal', message: 'private-pty' } }, 2) : mode === 'truncated' ? Buffer.from([0, 0]) : Buffer.alloc(5);
    if (mode === 'oversize') body.writeUInt32BE(2 * 1024 * 1024, 1);
    f.socket().frame({ type: 3, requestId: frame.requestId, body: mode === 'malformed' ? 'not!base64' : body.toString('base64') });
    f.socket().frame({ type: 5, requestId: frame.requestId, trailers: {} });
  };
  const error = await result.catch(error => error);
  expect(error).toBeInstanceOf(TerminalFailure); expect(error.message).not.toMatch(/private|cursorvm/);
  f.gateway.close();
});

test('after-send socket loss is ambiguous, never resubmits, and a later read may use a new connection', async () => {
  const f = fixture();
  const result = f.gateway.unary('SpawnPty', {});
  f.socket().respond = () => f.socket().close();
  await expect(result).rejects.toMatchObject({ submitted: true, code: 'gateway_disconnected' });
  expect(f.socket().sent.filter(x => x.type === 1)).toHaveLength(1);
  const read = f.gateway.unary('ListPtys', {});
  f.socket().respond = frame => f.socket().reply(frame.requestId);
  expect(await read).toEqual({}); f.gateway.close();
});

test('stream detach sends request cancellation and does not send TerminatePty', async () => {
  const f = fixture(), controller = new AbortController();
  const result = f.gateway.stream('AttachPty', { ptyId: 'owned' }, () => {}, controller.signal).catch(error => error);
  await vi.waitFor(() => expect(f.socket().sent).toHaveLength(1));
  controller.abort(); expect(await result).toMatchObject({ code: 'request_cancelled' });
  expect(f.socket().sent[1]).toMatchObject({ type: 2 });
  expect(f.socket().sent.some(x => String(x.path).includes('TerminatePty'))).toBe(false); f.gateway.close();
});

test('unary timeout is bounded and retains ambiguous delivery', async () => {
  const f = fixture(10);
  await expect(f.gateway.unary('SpawnPty', {})).rejects.toMatchObject({
    code: 'terminal_rpc_timeout', submitted: true, detail: { operation: 'SpawnPty' },
  });
  expect(f.socket().sent.filter(x => x.type === 1)).toHaveLength(1); f.gateway.close();
});

test('pod RPC rejection preserves its method and observed HTTP status without response bodies', async () => {
  const f = fixture();
  try {
    const pending = f.gateway.unary('ListPtys', {});
    f.socket().respond = frame => f.socket().reply(frame.requestId, { message: 'private-pty' }, 503);
    const error = await pending.catch(error => error);
    expect(error).toMatchObject({ code: 'terminal_rpc_failed', submitted: true,
      detail: { operation: 'ListPtys', httpStatus: 503 } });
    expect(JSON.stringify(error)).not.toContain('private-pty');
    expect(error.message).toBe('terminal_rpc_failed');
  } finally { f.gateway.close(); }
});

test('standalone auth caches its token, rediscovers machines, and rejects changed cleanup identity', async () => {
  const calls: string[] = [];
  let changed = false;
  const fetcher = vi.fn(async (url: string | URL | Request) => {
    calls.push(String(url));
    return new Response(JSON.stringify(String(url).endsWith('exchange_user_api_key') ? { accessToken: 'private-account', refreshToken: 'unused-refresh' } :
      { machine: { pod: { ...pod, podId: changed ? 'pod-replaced' : pod.podId } } }));
  }) as unknown as typeof fetch;
  const connector = new CursorTerminalConnector('private-api-key', 'bc-test', fetcher, () => new Socket() as unknown as WebSocket);
  const first = await connector.connect(); first.peer.close();
  changed = true; await expect(connector.connect(first.machineId)).rejects.toMatchObject({ code: 'machine_changed' });
  expect(calls.filter(x => x.endsWith('exchange_user_api_key'))).toHaveLength(1);
  expect(calls.filter(x => x.endsWith('GetMachine'))).toHaveLength(2);
});

test.each([
  { name: 'legacy network token', changes: {}, host: 'tenant-test-pod-test-26054.cluster-test.cursorvm.com', auth: 'network_token', token: 'private-network' },
  { name: 'unprefixed pod ID', changes: { podId: 'test' }, host: 'tenant-test-pod-test-26054.cluster-test.cursorvm.com', auth: 'network_token', token: 'private-network' },
  { name: 'port token only', changes: { networkToken: undefined, portTokens: [{ port: 26054, token: 'private-port' }] }, host: 'tenant-test-pod-test-26054.cluster-test.cursorvm.com', auth: 'port_token', token: 'private-port' },
  { name: 'port token precedence', changes: { portTokens: [{ port: 26054, token: 'private-port' }] }, host: 'tenant-test-pod-test-26054.cluster-test.cursorvm.com', auth: 'port_token', token: 'private-port' },
  { name: 'unrelated port token', changes: { portTokens: [{ port: 6080, token: 'private-desktop' }] }, host: 'tenant-test-pod-test-26054.cluster-test.cursorvm.com', auth: 'network_token', token: 'private-network' },
  { name: 'raw template id', changes: { podId: 'test', podProxyUrlTemplate: 'wss://{tenantId}-{podId}-{port}.proxy.cursorvm.com' }, host: 'tenant-test-test-26054.proxy.cursorvm.com', auth: 'network_token', token: 'private-network' },
  { name: 'HTTPS proxy template', changes: { podProxyUrlTemplate: 'https://{tenantId}-{podId}-{port}.proxy.cursorvm.com/' }, host: 'tenant-test-pod-test-26054.proxy.cursorvm.com', auth: 'network_token', token: 'private-network' },
])('terminal discovery connects with $name', async ({ changes, host, auth, token }) => {
  const fetcher = vi.fn(async (url: string | URL | Request) => new Response(JSON.stringify(
    String(url).endsWith('exchange_user_api_key') ? { accessToken: 'private-account' } : { machine: { pod: { ...pod, ...changes } } }))) as unknown as typeof fetch;
  const urls: URL[] = [];
  const connector = new CursorTerminalConnector('private-api-key', 'bc-test', fetcher, (url, headers) => {
    expect(headers.Authorization).toBe("Bearer private-pty");
    urls.push(new URL(url));
    const socket = new Socket(); socket.respond = frame => socket.reply(frame.requestId);
    return socket as unknown as WebSocket;
  });
  const connection = await connector.connect();
  try {
    expect(await connection.peer.unary('ListPtys', {})).toEqual({});
    expect(urls).toHaveLength(1);
    expect(urls[0]!.protocol).toBe('wss:'); expect(urls[0]!.host).toBe(host);
    expect(urls[0]!.pathname).toBe('/');
    expect([...urls[0]!.searchParams]).toEqual([[auth, token]]);
  } finally { connection.peer.close(); }
});

test.each([
  { changes: { ptyAuthToken: '' }, code: 'terminal_unavailable' },
  { changes: { podProxyUrlTemplate: 'wss://example.test/?token=x' }, code: 'invalid_machine_response' },
  { changes: { podProxyUrlTemplate: 'wss://example.test/#' }, code: 'invalid_machine_response' },
  { changes: { networkToken: undefined }, code: 'terminal_unavailable' },
  { changes: { portTokens: [{ port: 26054, token: '' }] }, code: 'terminal_unavailable' },
  { changes: { podProxyUrlTemplate: 'http://{tenantId}-{podId}-{port}.proxy.cursorvm.com' }, code: 'invalid_machine_response' },
  { changes: { podProxyUrlTemplate: 'ws://{tenantId}-{podId}-{port}.proxy.cursorvm.com' }, code: 'invalid_machine_response' },
  { changes: { podProxyUrlTemplate: 'not a URL' }, code: 'invalid_machine_response' },
  { changes: { portTokens: 'invalid' }, code: 'invalid_machine_response' },
])('unusable authenticated routing fails before opening a socket: $changes', async ({ changes, code }) => {
  const fetcher = vi.fn(async (url: string | URL | Request) => new Response(JSON.stringify(
    String(url).endsWith('exchange_user_api_key') ? { accessToken: 'private-account' } : { machine: { pod: { ...pod, ...changes } } }))) as unknown as typeof fetch;
  const socketFactory = vi.fn(() => new Socket() as unknown as WebSocket);
  const connector = new CursorTerminalConnector('private-api-key', 'bc-test', fetcher, socketFactory);
  await expect(connector.connect()).rejects.toMatchObject({ code });
  expect(socketFactory).not.toHaveBeenCalled();
});

test('rotating routing credentials and templates do not change the pinned machine identity', async () => {
  vi.stubGlobal('WebSocket', undefined);
  try {
    let discovery = 0;
    const fetcher = vi.fn(async (url: string | URL | Request) => new Response(JSON.stringify(
      String(url).endsWith('exchange_user_api_key') ? { accessToken: 'private-account' } : { machine: { pod: {
        ...pod, networkToken: undefined, portTokens: [{ port: 26054, token: `private-port-${++discovery}` }],
        podProxyUrlTemplate: `https://{tenantId}-{podId}-{port}.proxy-${discovery}.cursorvm.com`,
      } } }))) as unknown as typeof fetch;
    const connector = new CursorTerminalConnector('private-api-key', 'bc-test', fetcher, () => new Socket() as unknown as WebSocket);
    const first = await connector.connect();
    try {
      const second = await connector.connect(first.machineId);
      expect(second.machineId).toBe(first.machineId); second.peer.close();
    } finally { first.peer.close(); }
  } finally { vi.unstubAllGlobals(); }
});

test('authentication denial is sanitized, makes no discovery call, and never becomes ready', async () => {
  const fetcher = vi.fn(async () => new Response(JSON.stringify({ message: 'private-account private-api-key' }), { status: 403 })) as unknown as typeof fetch;
  const connector = new CursorTerminalConnector('private-api-key', 'bc-test', fetcher, () => new Socket() as unknown as WebSocket);
  await expect(connector.connect()).rejects.toMatchObject({ message: 'terminal_permission_denied', submitted: false });
  expect(fetcher).toHaveBeenCalledTimes(1);
});

test('cached authentication expiry refreshes once for discovery without retrying a command', async () => {
  const calls: string[] = [];
  let discoveries = 0;
  const fetcher = vi.fn(async (url: string | URL | Request) => {
    calls.push(String(url));
    if (String(url).endsWith('exchange_user_api_key')) return new Response(JSON.stringify({ accessToken: 'private-account' }));
    if (++discoveries === 2) return new Response('{}', { status: 401 });
    return new Response(JSON.stringify({ machine: { pod } }));
  }) as unknown as typeof fetch;
  const connector = new CursorTerminalConnector('private-api-key', 'bc-test', fetcher, () => new Socket() as unknown as WebSocket);
  (await connector.connect()).peer.close(); (await connector.connect()).peer.close();
  expect(calls.filter(x => x.endsWith('exchange_user_api_key'))).toHaveLength(2);
  expect(discoveries).toBe(3); expect(calls.some(x => x.includes('SpawnPty'))).toBe(false);
});

test('a delayed old-token rejection does not erase a newer authentication token', async () => {
  let exchanges = 0, discoveries = 0;
  let releaseOld!: (response: Response) => void;
  const fetcher = vi.fn(async (url: string | URL | Request) => {
    if (String(url).endsWith('exchange_user_api_key')) {
      return new Response(JSON.stringify({ accessToken: ++exchanges === 1 ? 'old-test-token' : 'new-test-token' }));
    }
    const lookup = ++discoveries;
    if (lookup === 2) return new Promise<Response>(resolve => { releaseOld = resolve; });
    if (lookup === 3) return new Response('{}', { status: 401 });
    return new Response(JSON.stringify({ machine: { pod } }));
  }) as unknown as typeof fetch;
  const connector = new CursorTerminalConnector('test-api-key', 'bc-test', fetcher, () => new Socket() as unknown as WebSocket);
  (await connector.connect()).peer.close();
  const old = connector.connect();
  await vi.waitFor(() => expect(releaseOld).toBeTypeOf('function'));
  (await connector.connect()).peer.close();
  releaseOld(new Response('{}', { status: 401 }));
  (await old).peer.close();
  expect(exchanges).toBe(2);
});

 test('late close from an old socket cannot fail a request on its replacement', async () => {
  const f = fixture(); const initial = f.gateway.unary('ListPtys', {});
  const old = f.socket(); old.respond = frame => old.reply(frame.requestId); await initial;
  old.readyState = 2;
  const replacement = f.gateway.unary('ListPtys', {});
  const current = f.socket();
  await vi.waitFor(() => expect(current.sent).toHaveLength(1));
  old.close(); current.reply(current.sent[0]!.requestId);
  expect(await replacement).toEqual({}); f.gateway.close();
});

test.each([true, false, 'omitted', null, 'malformed', 'network', 401, 403, 404, 500] as const)('wake submits once and classifies acknowledgement %s', async outcome => {
  const calls: { url: string; body: unknown }[] = [];
  const fetcher = vi.fn(async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    if (String(url).endsWith('exchange_user_api_key')) return Response.json({ accessToken: 'private-account' });
    if (outcome === 'network') throw new Error('private credential-bearing error');
    if (typeof outcome === 'number') return new Response('{}', { status: outcome });
    return Response.json(outcome === 'omitted' ? {} : { signaled: outcome });
  }) as typeof fetch;
  const connector = new CursorTerminalConnector('private-api-key', 'bc-test', fetcher);
  if (typeof outcome === 'boolean' || outcome === 'omitted' || outcome === null) expect(await connector.wake()).toBe(outcome === true);
  else {
    const failure = await connector.wake().catch(error => error);
    expect(failure).toBeInstanceOf(TerminalFailure);
    expect(failure.submitted).toBe(outcome !== 401 && outcome !== 403);
    expect(failure.message).not.toMatch(/private|credential/);
    // The detail names the RPC and, for an HTTP rejection, its status; a network failure has no status.
    expect(failure.detail).toEqual(outcome === 'malformed' ? {} : outcome === 'network'
      ? { operation: 'WakeBackgroundComposer' } : { httpStatus: outcome, operation: 'WakeBackgroundComposer' });
  }
  expect(calls).toHaveLength(2);
  expect(calls[1]).toEqual({ url: 'https://api2.cursor.sh/aiserver.v1.BackgroundComposerService/WakeBackgroundComposer', body: { bcId: 'bc-test', reason: 1 } });
});

test.each(['auth', 'discovery', 'opening', 'rpc'] as const)('probe cancellation bounds in-flight %s', async phase => {
  const controller = new AbortController();
  const observer = createWaitScope({ timeoutMs: 30000, signal: controller.signal });
  const sockets: Socket[] = [];
  let releaseFetch: ((response: Response) => void) | undefined;
  const fetcher = vi.fn(async (url, init) => {
    if ((phase === 'auth' && String(url).endsWith('exchange_user_api_key')) || (phase === 'discovery' && String(url).endsWith('GetMachine')))
      return new Promise<Response>((resolve, reject) => { releaseFetch = resolve; init!.signal!.addEventListener('abort', () => reject(new Error('aborted')), { once: true }); });
    return Response.json(String(url).endsWith('exchange_user_api_key') ? { accessToken: 'private-account' } : { machine: { pod } });
  }) as typeof fetch;
  const connector = new CursorTerminalConnector('private-api-key', 'bc-test', fetcher, () => {
    if (phase === 'opening') return Object.assign(new EventTarget(), { readyState: 0, close: vi.fn() }) as unknown as WebSocket;
    const socket = new Socket(); sockets.push(socket); return socket as unknown as WebSocket;
  });
  let peer: Awaited<ReturnType<typeof connector.connect>>['peer'] | undefined;
  const pending = withWaitScope(observer, () => connector.connect(undefined, controller.signal).then(async connection => {
    peer = connection.peer; return peer.unary('ListPtys', {});
  })).catch(error => error);
  await vi.waitFor(() => expect(phase === 'auth' ? vi.mocked(fetcher).mock.calls.length : phase === 'discovery' ? vi.mocked(fetcher).mock.calls.length - 1 : peer).toBeTruthy());
  controller.abort();
  const failure = await pending;
  expect(failure).toBeInstanceOf(TerminalFailure);
  releaseFetch?.(Response.json({ accessToken: 'private-account' }));
  observer.dispose();
  peer?.close();
  for (const socket of sockets) expect(socket.readyState).toBe(3);
});

test('one cancelled authentication observer does not cancel another observer or duplicate the exchange', async () => {
  let release!: (response: Response) => void;
  const fetcher = vi.fn(async (url: string | URL | Request) => String(url).endsWith('exchange_user_api_key')
    ? new Promise<Response>(resolve => { release = resolve; }) : Response.json({ machine: { pod } })) as typeof fetch;
  const connector = new CursorTerminalConnector('private-api-key', 'bc-test', fetcher, () => new Socket() as unknown as WebSocket);
  const controller = new AbortController();
  const first = connector.connect(undefined, controller.signal).catch(error => error);
  const second = connector.connect();
  await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
  controller.abort();
  expect(await first).toMatchObject({ code: 'request_cancelled' });
  release(Response.json({ accessToken: 'private-account' }));
  const connection = await second;
  expect(vi.mocked(fetcher).mock.calls.filter(([url]) => String(url).endsWith('exchange_user_api_key'))).toHaveLength(1);
  connection.peer.close();
});

test.each(['fetch', 'body'] as const)('a terminal HTTP %s that ignores cancellation still has a finite observation', async phase => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  try {
    const fetcher = vi.fn(async (url: string | URL | Request) => {
      if (phase === 'fetch') return new Promise<Response>(() => {});
      if (String(url).endsWith('exchange_user_api_key')) return Response.json({ accessToken: 'private-account' });
      return { status: 200, ok: true, json: () => new Promise<unknown>(() => {}) } as Response;
    }) as typeof fetch;
    const connector = new CursorTerminalConnector('private-api-key', 'bc-test', fetcher, () => new Socket() as unknown as WebSocket);
    const pending = connector.connect().catch(error => error);
    await vi.advanceTimersByTimeAsync(10000);
    expect(await pending).toMatchObject({ code: 'terminal_connection_failed' });
  } finally { vi.useRealTimers(); }
});

test('a shorter unary observer stops without cancelling accepted RPC delivery and retains a late acknowledgement', async () => {
  const f = fixture(), observer = createWaitScope({ timeoutMs: 1000 });
  const acknowledged = vi.fn();
  try {
    const pending = withWaitScope(observer, () => f.gateway.unary('SpawnPty', {}, undefined, acknowledged)).catch(error => error);
    await vi.waitFor(() => expect(f.socket().sent).toHaveLength(1));
    observer.stop('caller_cancelled');
    expect(await pending).toMatchObject({ code: 'request_cancelled', submitted: true });
    expect(f.socket().sent).toHaveLength(1);
    f.socket().reply(f.socket().sent[0]!.requestId, { ptyId: 'late-owned' });
    expect(acknowledged).toHaveBeenCalledWith({ ptyId: 'late-owned' });
  } finally { observer.dispose(); f.gateway.close(); }
});

test('an inherited discovery deadline is classified separately from raw caller cancellation', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const parent = createWaitScope({ timeoutMs: 1000 });
  const fetcher = vi.fn(async () => new Promise<Response>(() => {})) as typeof fetch;
  const connector = new CursorTerminalConnector('private-api-key', 'bc-test', fetcher, () => new Socket() as unknown as WebSocket);
  try {
    const pending = withWaitScope(parent, () => connector.connect()).catch(error => error);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await pending).toMatchObject({ code: 'terminal_connection_failed', submitted: false });
    await vi.advanceTimersByTimeAsync(9000); // The independent authentication owner ends on its own unchanged budget.
  } finally { parent.dispose(); vi.useRealTimers(); }
});

test('gateway heartbeat runs every five seconds independently of traffic and ends on close', async () => {
  vi.useFakeTimers();
  try {
    const f = fixture();
    const result = f.gateway.unary('ListPtys', {});
    const socket = f.socket();
    socket.respond = frame => socket.reply(frame.requestId);
    await vi.advanceTimersByTimeAsync(4999);
    await result;
    expect(socket.sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(5001);
    const heartbeat = { type: 2, requestId: 'keepalive' };
    expect(socket.sent.slice(1)).toEqual([heartbeat, heartbeat]);
    f.gateway.close();
    await vi.advanceTimersByTimeAsync(5000);
    expect(socket.sent).toHaveLength(3);
  } finally { vi.useRealTimers(); }
});

test('an idle stream is probed by one ListPtys, a received frame restarts the interval, and settling ends keepalives', async () => {
  vi.useFakeTimers();
  try {
    const f = fixture(10000, 20000), controller = new AbortController(), events: unknown[] = [];
    const result = f.gateway.stream('AttachPty', { ptyId: 'owned' }, event => events.push(event), controller.signal);
    const socket = f.socket();
    let id = '';
    socket.respond = frame => {
      if (String(frame.path).endsWith('/ListPtys')) socket.reply(frame.requestId);
      else { id = String(frame.requestId); socket.frame({ type: 4, requestId: id, status: 200 }); }
    };
    await vi.advanceTimersByTimeAsync(15000);
    expect(listPtys(socket)).toHaveLength(0);
    socket.frame({ type: 3, requestId: id, body: encode({ ptyData: { data: '' } }).toString('base64') });
    await vi.advanceTimersByTimeAsync(5000);
    expect(events).toHaveLength(1); expect(listPtys(socket)).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(15000);
    expect(listPtys(socket)[0]).toMatchObject({ type: 1, path: '/agent.v1.PtyHostService/ListPtys', headers: { 'content-type': 'application/json' } });
    expect(listPtys(socket)).toHaveLength(1);
    socket.frame({ type: 3, requestId: id, body: Buffer.concat([encode({ ptyExited: { exitCode: 0 } }), encode({}, 2)]).toString('base64') });
    socket.frame({ type: 5, requestId: id, trailers: {} });
    await result; expect(events).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(60000);
    expect(listPtys(socket)).toHaveLength(1); f.gateway.close();
  } finally { vi.useRealTimers(); }
});

test('an unanswered keepalive times out on its own and leaves its stream to finish', async () => {
  vi.useFakeTimers();
  try {
    const f = fixture(10000, 20000), controller = new AbortController(), events: unknown[] = [];
    const result = f.gateway.stream('AttachPty', { ptyId: 'owned' }, event => events.push(event), controller.signal);
    const socket = f.socket();
    let id = '';
    socket.respond = frame => { // The stream is answered; the keepalive gets no reply at all.
      if (String(frame.path).endsWith('/AttachPty')) { id = String(frame.requestId); socket.frame({ type: 4, requestId: id, status: 200 }); }
    };
    await vi.advanceTimersByTimeAsync(20000);
    expect(listPtys(socket)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(10000);
    expect(socket.sent.filter(frame => frame.type === 2 && frame.requestId !== 'keepalive')).toEqual([{ type: 2, requestId: listPtys(socket)[0]!.requestId }]);
    socket.frame({ type: 3, requestId: id, body: Buffer.concat([encode({ ptyData: { data: '' } }), encode({}, 2)]).toString('base64') });
    socket.frame({ type: 5, requestId: id, trailers: {} });
    await result; expect(events).toHaveLength(1); expect(listPtys(socket)).toHaveLength(1);
    f.gateway.close();
  } finally { vi.useRealTimers(); }
});

test('keepalives need a live socket with a pending stream, so unary-only work, a closed gateway, and a replaced socket get none', async () => {
  vi.useFakeTimers();
  try {
    const quiet = fixture(10000, 20000); // Unary-only traffic is never kept warm.
    const read = quiet.gateway.unary('ListPtys', {});
    quiet.socket().respond = frame => quiet.socket().reply(frame.requestId);
    await vi.advanceTimersByTimeAsync(60000);
    expect(await read).toEqual({}); expect(listPtys(quiet.socket())).toHaveLength(1); quiet.gateway.close();

    const closed = fixture(10000, 20000); // close() disarms a keepalive that is already armed.
    const detached = closed.gateway.stream('AttachPty', { ptyId: 'owned' }, () => {}, new AbortController().signal).catch(error => error);
    const armed = closed.socket();
    armed.respond = frame => armed.frame({ type: 4, requestId: frame.requestId, status: 200 });
    await vi.advanceTimersByTimeAsync(19000);
    closed.gateway.close();
    expect(await detached).toMatchObject({ code: 'terminal_closed' });
    await vi.advanceTimersByTimeAsync(60000);
    expect(listPtys(armed)).toHaveLength(0);

    const sockets: Socket[] = []; // A silently lost socket's timer cannot keepalive the socket that replaced it.
    const gateway = new TerminalGateway(pod, () => {
      const socket = new Socket(sockets.length ? 5000 : 0); sockets.push(socket); return socket as unknown as WebSocket;
    }, 10000, undefined, 20000);
    const stranded = gateway.stream('AttachPty', { ptyId: 'owned' }, () => {}, new AbortController().signal).catch(error => error);
    const [old] = sockets as [Socket];
    old.respond = frame => old.frame({ type: 4, requestId: frame.requestId, status: 200 });
    await vi.advanceTimersByTimeAsync(19000);
    old.readyState = 2; // Closing, with no close event delivered yet.
    const reopened = gateway.unary('ListPtys', {});
    const replacement = sockets[1]!;
    replacement.respond = frame => replacement.reply(frame.requestId);
    await vi.advanceTimersByTimeAsync(60000);
    expect(await reopened).toEqual({});
    expect(listPtys(old)).toHaveLength(0); expect(listPtys(replacement)).toHaveLength(1);
    gateway.close(); expect(await stranded).toMatchObject({ code: 'terminal_closed' });
  } finally { vi.useRealTimers(); }
});

test('default gateway recovers half-open streams after two timed out probes', async () => {
  vi.useFakeTimers();
  try {
    const socket = new Socket(1);
    const gateway = new TerminalGateway(pod, () => socket as unknown as WebSocket);
    const result = gateway.stream('AttachPty', { ptyId: 'owned' }, () => {}, new AbortController().signal).catch(error => error);
    socket.respond = frame => { if (String(frame.path).endsWith('/AttachPty')) socket.frame({ type: 4, requestId: frame.requestId, status: 200 }); };
    await vi.advanceTimersByTimeAsync(20000);
    expect(socket.sent.filter(frame => frame.requestId === "keepalive")).toHaveLength(3);
    expect(listPtys(socket)).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(10001);
    expect(listPtys(socket)).toHaveLength(1); expect(socket.readyState).toBe(1);
    await vi.advanceTimersByTimeAsync(30000); // Second sent at 50s, timed out at 60s.
    expect(listPtys(socket)).toHaveLength(2);
    expect(await result).toMatchObject({ code: 'gateway_disconnected', submitted: true, detail: { operation: 'AttachPty' } });
    expect(socket.readyState).toBe(3);
    gateway.close();
  } finally { vi.useRealTimers(); }
});

test('an answered keepalive or any received frame resets the missed count', async () => {
  vi.useFakeTimers();
  try {
    const f = fixture(10000, 20000);
    let ended = false, id = '';
    const result = f.gateway.stream('AttachPty', { ptyId: 'owned' }, () => {}, new AbortController().signal).catch(error => error).finally(() => { ended = true; });
    const socket = f.socket();
    let answer = false;
    socket.respond = frame => {
      if (String(frame.path).endsWith('/AttachPty')) { id = String(frame.requestId); socket.frame({ type: 4, requestId: id, status: 200 }); }
      else if (answer) socket.reply(frame.requestId);
    };
    await vi.advanceTimersByTimeAsync(30000); // One miss.
    answer = true;
    await vi.advanceTimersByTimeAsync(20000); // The second keepalive is answered, so the count restarts.
    answer = false;
    await vi.advanceTimersByTimeAsync(30000); // One miss again, not two.
    socket.frame({ type: 3, requestId: id, body: encode({ ptyData: { data: '' } }).toString('base64') }); // Traffic resets it.
    await vi.advanceTimersByTimeAsync(40000); // Keepalive at +20s, timeout at +30s: a single miss.
    expect(ended).toBe(false); expect(socket.readyState).toBe(1);
    f.gateway.close(); expect(await result).toMatchObject({ code: 'terminal_closed' });
  } finally { vi.useRealTimers(); }
});

test('a send gate aborted while the socket is still opening stops the request before any frame is written', async () => {
  const gate = new AbortController(), submitted = vi.fn();
  let socket!: Socket;
  const gateway = new TerminalGateway(pod, () => { socket = new Socket(50); return socket as unknown as WebSocket; }, 1000);
  try {
    const pending = gateway.unary('SpawnPty', {}, submitted, undefined, gate.signal);
    gate.abort();
    await expect(pending).rejects.toMatchObject({ code: 'request_cancelled', submitted: false });
    expect(socket.sent).toEqual([]); expect(submitted).not.toHaveBeenCalled();
  } finally { gateway.close(); }
});

test('a send gate aborted after the frame is written neither cancels the RPC nor loses its acknowledgement', async () => {
  const f = fixture(), gate = new AbortController(), acknowledged = vi.fn();
  const pending = f.gateway.unary('SpawnPty', {}, undefined, acknowledged, gate.signal);
  await vi.waitFor(() => expect(f.socket()?.sent.length).toBeGreaterThan(0));
  const id = f.socket().sent[0]!.requestId;
  gate.abort();
  f.socket().reply(id, { ptyId: 'owned' });
  expect(await pending).toEqual({ ptyId: 'owned' });
  expect(acknowledged).toHaveBeenCalledWith({ ptyId: 'owned' });
  expect(f.socket().sent.filter(frame => frame.type === 2)).toEqual([]);
  f.gateway.close();
});

test.each([401, 403])('a unary HTTP %i followed by a gateway error frame is still a permission denial', async status => {
  const f = fixture();
  try {
    const pending = f.gateway.unary('SendInput', {});
    f.socket().respond = frame => {
      f.socket().frame({ type: 4, requestId: frame.requestId, status });
      f.socket().frame({ type: 6, requestId: frame.requestId });
    };
    expect(await pending.catch(error => error)).toMatchObject({ code: 'terminal_permission_denied', submitted: true,
      detail: { operation: 'SendInput', httpStatus: status } });
  } finally { f.gateway.close(); }
});

test('a send gate aborted while the socket never opens ends the request without waiting for the open to settle', async () => {
  const gate = new AbortController();
  const gateway = new TerminalGateway(pod, () => new Socket(60000) as unknown as WebSocket, 120000);
  try {
    const pending = gateway.unary('SpawnPty', {}, undefined, undefined, gate.signal);
    setTimeout(() => gate.abort(), 20);
    await expect(pending).rejects.toMatchObject({ code: 'request_cancelled', submitted: false, detail: { operation: 'SpawnPty' } });
  } finally { gateway.close(); }
});

test('a socket that fails to open names the RPC that needed it', async () => {
  const gateway = new TerminalGateway(pod, () => {
    const socket = new Socket(60000); queueMicrotask(() => socket.dispatchEvent(new Event('error'))); return socket as unknown as WebSocket;
  }, 1000);
  try {
    await expect(gateway.stream('AttachPty', { ptyId: 'owned' }, () => {}, new AbortController().signal))
      .rejects.toMatchObject({ code: 'gateway_unavailable', detail: { operation: 'AttachPty' } });
  } finally { gateway.close(); }
});
