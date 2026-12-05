import { createHash, randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { MAX_OUTPUT_CODE_POINTS } from './terminal-output.js';
import { createWaitScope, within, sleep, WaitStoppedError, type WaitScope } from './wait.js';
import { independently, requestScope, withWaitScope } from './request-context.js';
import { object, TerminalFailure, type TerminalConnector, type TerminalPeer, failureFields } from './terminal-gateway.js';

export type TerminalRequest = { operation: string; sessionId?: string; commandId?: string; command?: string;
  timeoutMs?: number; outputOffset?: number; outputLimit?: number; waitMs?: number; forget?: boolean };
type Command = {
  commandId: string; digest: string; state: string; commandOutcome: 'not_submitted' | 'unknown' | 'ended';
  exitCode: number | null; signal: number | null; executionEnded: boolean; outputComplete: boolean; outputReadFailed: boolean;
  outputTruncated: boolean; cancelRequested: boolean; cleanup: string; reason: string | null;
  reattachments: number; continuityUncertain: boolean; resumable: boolean; gapCheck: boolean;
  lastEventId?: string; lastSeq?: number; seen: Set<string>;
  bytes: Buffer; machineId?: string; ptyId?: string; peer?: TerminalPeer; wake?: (reason: string) => void;
  httpStatus?: number; failedOperation?: string; streamReason?: string; deliveredTo: number; fullyRead: boolean;
  /** One rediscovery per command answers a 401/403 on attach; a second one is a real denial. */
  authRecovered?: boolean;
  /** Released locally with the remote outcome unknown; a late acknowledgement must not start remote cleanup. */
  forgotten?: boolean;
};
/** How an attachment ended before PtyExited: its transport code plus the failed method and HTTP status, when known. */
type Loss = { code: string } & ReturnType<typeof failureFields>;
/** What a released command ID keeps: enough to refuse re-execution and report how it ended. */
type Released = { digest: string; commandOutcome: Command['commandOutcome']; exitCode: number | null; signal: number | null };

const MAX_COMMAND_BYTES = 16384;
const MAX_REATTACHMENTS = 3;
/** Released command IDs kept per session; once full, nothing more is released and capacity refuses as before. */
const MAX_RELEASED = 4096;
/** Cleanup states after which no remote process can still belong to the command. machine_changed is excluded: the
 *  original VM was never checked. */
const RESOLVED_CLEANUP = new Set(['process_exited', 'process_not_listed', 'not_created']);
/** Transport-class loss only. Cancellation, protocol and reaped-PTY failures are never reattached. Gateway 502/503/504 at
 *  stream headers count as transport loss, and one 401/403 is answered by rediscovery (see `resumable`). */
const RESUMABLE = new Set(['stream_ended_without_exit', 'gateway_unavailable', 'gateway_disconnected',
  'gateway_send_failed', 'terminal_connection_failed']);
/** One owned process at a time. A full session releases its oldest settled, fully read result; a released ID keeps a
 *  record so resending it is reported, never executed again. */
const SUSPENDED_VM_DIAGNOSIS = {
  diagnosis: 'vm_probably_suspended',
  nextStep: 'The wake was acknowledged, but the terminal was still unavailable after the wait. The VM is probably suspended, which a wake does not resume. An agent run resumes it: use cursor_keep_awake, or cursor_create_run with a minimal prompt.',
} as const;

export class TerminalService {
  sessionId = randomUUID();
  private readonly results = new Map<string, Command>();
  private readonly released = new Map<string, Released>();
  private active: Command | undefined;
  private closed = false;
  private readonly shutdown = new AbortController();
  constructor(private readonly agentId: string, private readonly connector: TerminalConnector,
    private readonly maxOutputBytes = 65536, private readonly maxResults = 32) {}

  // A finished observer can still own a process on this machine.
  private get blockingCommand() {
    return this.active ?? [...this.results.values()].find(op =>
      op.cleanup === 'termination_unconfirmed' || op.cleanup === 'identity_unknown');
  }

  get canRetire() { return !this.active && this.results.size === 0; }
  get retention() { return { retainedResults: this.results.size, activeCommandId: this.blockingCommand?.commandId ?? null }; }

  private async probe(scope: WaitScope): Promise<{ status: string; machineId: string | undefined } & ReturnType<typeof failureFields>> {
    let peer: TerminalPeer | undefined, machineId: string | undefined;
    try {
      ({ peer, machineId } = await within(scope, () => this.connector.connect(undefined, scope.signal).then(connection => {
        if (scope.stopReason()) connection.peer.close();
        return connection;
      })));
      const response = await within(scope, () => peer!.unary('ListPtys', {}));
      if (scope.stopReason()) return { status: scope.stopReason() === 'deadline' ? 'deadline' : 'request_cancelled', machineId };
      if (response.ptys !== undefined && !Array.isArray(response.ptys)) throw new TerminalFailure('invalid_gateway_response');
      return { status: 'ready', machineId };
    } catch (error) {
      return { status: error instanceof WaitStoppedError ? (error.reason === 'deadline' ? 'deadline' : 'request_cancelled') : error instanceof TerminalFailure ? error.code : 'terminal_unavailable', machineId, ...failureFields(error) };
    } finally { peer?.close(); }
  }

  private async wake(waitMs: number, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const result: Record<string, unknown> = { status: 'wake', sessionId: this.sessionId, wakeOutcome: 'not_submitted',
      readiness: 'skipped', machineChanged: null as boolean | null, reason: null as string | null };
    const recordFailure = (stage: 'precheck' | 'submission' | 'readiness', reason: string,
      detail: ReturnType<typeof failureFields>) => {
      result.reason = reason; result.failureStage = stage;
      // Replace one failure's provenance as a unit; absent fields must not linger.
      delete result.httpStatus; delete result.failedOperation;
      if (detail.httpStatus !== undefined) result.httpStatus = detail.httpStatus;
      if (detail.failedOperation !== undefined) result.failedOperation = detail.failedOperation;
    };
    if (!Number.isInteger(waitMs) || waitMs < 0 || waitMs > 60000) return { ...result, status: 'invalid_request' };
    // One encompassing observer, with distinct phase allowances selected before I/O.
    const lifetime = requestScope(60000 + waitMs);
    const cancelled = () => lifetime.stop('caller_cancelled');
    const shutdown = () => lifetime.stop('shutdown');
    if (signal?.aborted) cancelled(); else signal?.addEventListener('abort', cancelled, { once: true });
    if (this.shutdown.signal.aborted) shutdown(); else this.shutdown.signal.addEventListener('abort', shutdown, { once: true });
    const readinessStopped = () => lifetime.stopReason() === 'deadline' ? 'deadline' : 'cancelled';
    try {
      const precheck = lifetime.child(30000);
      let before: Awaited<ReturnType<TerminalService['probe']>>;
      try { before = await withWaitScope(precheck, () => this.probe(precheck)); }
      finally { precheck.dispose(); }
      if (precheck.stopReason()) return { ...result, readiness: precheck.stopReason() === 'deadline' ? 'deadline' : 'cancelled' };
      if (before.status === 'ready') return { ...result, status: 'already_ready', readiness: 'ready' };
      if (before.status !== 'gateway_unavailable' || !before.machineId || !this.connector.wake) {
        recordFailure('precheck', before.status, before);
        return { ...result, readiness: 'unavailable' };
      }
      const submission = lifetime.child(30000);
      try {
        result.wakeOutcome = await withWaitScope(submission, () => within(submission, () => this.connector.wake!(submission.signal))) ? 'signaled' : 'not_signaled';
      } catch (error) {
        result.wakeOutcome = error instanceof TerminalFailure && !error.submitted ?
          (['terminal_permission_denied', 'terminal_authentication_expired'].includes(error.code) ? 'rejected' : 'not_submitted') : 'unknown';
        recordFailure('submission', error instanceof WaitStoppedError ? error.reason : error instanceof TerminalFailure ? error.code : 'terminal_connection_failed', failureFields(error));
        if (result.wakeOutcome !== 'unknown') return { ...result, readiness: lifetime.stopReason() ? readinessStopped() : 'skipped' };
      } finally { submission.dispose(); }
      if (lifetime.stopReason()) return { ...result, readiness: readinessStopped() };
      if (!waitMs) return result;
      const polling = lifetime.child(waitMs);
      try {
        while (!polling.stopReason()) {
          const after = await withWaitScope(polling, () => this.probe(polling));
          if (after.machineId) result.machineChanged = after.machineId !== before.machineId;
          if (polling.stopReason()) break;
          if (after.status === 'ready') return { ...result, readiness: 'ready' };
          if (after.status !== 'gateway_unavailable') {
            recordFailure('readiness', after.status, after);
            return { ...result, readiness: 'unavailable' };
          }
          try { await sleep(polling, 1000); } catch { break; }
        }
        if (polling.stopReason() !== 'deadline') return { ...result, readiness: 'cancelled' };
        // An acknowledged wake that leaves the gateway unavailable matches a suspended VM, which a wake does not resume.
        return { ...result, readiness: 'deadline', ...(result.wakeOutcome === 'signaled' ? SUSPENDED_VM_DIAGNOSIS : {}) };
      } finally { polling.dispose(); }
    } finally {
      lifetime.dispose(); signal?.removeEventListener('abort', cancelled); this.shutdown.signal.removeEventListener('abort', shutdown);
    }
  }

  private snapshot(op: Command, offset = 0, limit = 2000) {
    const decoder = new StringDecoder('utf8');
    const text = decoder.write(op.bytes) + (op.outputComplete && !op.outputTruncated ? decoder.end() : '');
    const points = [...text];
    return { status: 'command', sessionId: this.sessionId, agentId: this.agentId, commandId: op.commandId,
      state: op.state, commandOutcome: op.commandOutcome, executionEnded: op.executionEnded, exitCode: op.exitCode, signal: op.signal,
      outputComplete: op.outputComplete, outputReadFailed: op.outputReadFailed, outputTruncated: op.outputTruncated,
      cancelRequested: op.cancelRequested, cleanup: op.cleanup, reason: op.reason,
      ...(op.httpStatus !== undefined ? { httpStatus: op.httpStatus } : {}), ...(op.failedOperation ? { failedOperation: op.failedOperation } : {}),
      ...(op.streamReason ? { streamReason: op.streamReason } : {}),
      reattachments: op.reattachments, continuityUncertain: op.continuityUncertain,
      output: points.slice(offset, offset + limit).join(''), outputOffset: offset,
      outputNextOffset: offset + points.slice(offset, offset + limit).length, outputLength: points.length };
  }

  async handle(request: TerminalRequest, signal?: AbortSignal): Promise<Record<string, unknown>> {
    if (request.operation === 'wake') return this.wake(request.waitMs ?? 30000, signal);
    const scope = requestScope(45000);
    const cancel = () => scope.stop('caller_cancelled');
    if (signal?.aborted) cancel(); else signal?.addEventListener('abort', cancel, { once: true });
    try { return await withWaitScope(scope, () => within(scope, () => this.dispatch(request, scope.signal))); }
    catch (error) {
      if (!(error instanceof WaitStoppedError)) throw error;
      const op = this.results.get(request.commandId ?? '');
      return { ...(op ? this.snapshot(op) : {}), status: error.reason === 'deadline' ? 'deadline' : 'request_cancelled',
        ...(request.operation === 'execute' && !op ? { commandOutcome: 'not_submitted' } : {}) };
    }
    finally { scope.dispose(); signal?.removeEventListener('abort', cancel); }
  }

  private async dispatch(request: TerminalRequest, signal?: AbortSignal): Promise<Record<string, unknown>> {
    if (signal?.aborted) return { status: 'request_cancelled', ...(request.operation === 'execute' ? { commandOutcome: 'not_submitted' } : {}) };
    if (request.operation === 'status') {
      const base = { sessionId: this.sessionId, agentId: this.agentId, activeCommandId: this.blockingCommand?.commandId ?? null,
        retainedResults: this.results.size, releasedResults: this.released.size, maxOutputBytes: this.maxOutputBytes, maxResults: this.maxResults };
      if (this.closed) return { ...base, status: 'closed' };
      const scope = requestScope(30000);
      try {
        const { machineId: _machineId, ...result } = await withWaitScope(scope, () => this.probe(scope));
        return { ...base, ...result, ...(result.status === 'ready' ? { transport: 'direct_pty', inferenceRequired: false } : {}) };
      } finally { scope.dispose(); }
    }
    if (request.sessionId !== this.sessionId) return { status: 'session_mismatch', sessionId: this.sessionId };
    if (request.operation === 'reset') {
      if (this.closed) return { status: 'closed' };
      // Unresolved and active records move to the new session so their IDs stay deduplicated and readable.
      for (const [id, op] of this.results) if (this.settled(op)) this.results.delete(id);
      this.released.clear(); this.sessionId = randomUUID();
      return { status: 'reset', sessionId: this.sessionId, carriedResults: this.results.size };
    }
    if (request.operation === 'read' || request.operation === 'cancel') {
      const op = this.results.get(request.commandId ?? '');
      if (!op) {
        const gone = this.released.get(request.commandId ?? '');
        return gone ? this.releasedResult(request.commandId!, gone) : { status: 'not_retained', sessionId: this.sessionId };
      }
      if (request.operation === 'cancel' && request.forget === true) return this.forget(op);
      const offset = request.outputOffset ?? 0, limit = request.outputLimit ?? 2000;
      if (!Number.isInteger(offset) || offset < 0 || offset > 65536 || !Number.isInteger(limit) || limit < 1 || limit > MAX_OUTPUT_CODE_POINTS) return { status: 'invalid_request' };
      if (request.operation === 'cancel' && op.state === 'finished' &&
        (op.cleanup === 'termination_unconfirmed' || op.cleanup === 'identity_unknown') && !this.closed) {
        await independently(() => this.retryCleanup(op));
      } else if (request.operation === 'cancel' && op.state !== 'finished' && op.state !== 'cleaning') {
        op.cancelRequested = true; op.wake?.('cancel_requested');
      }
      return this.snapshot(op, offset, limit);
    }
    const { command, commandId, timeoutMs } = request;
    // Reject oversized source before recording or submitting a command.
    const commandBytes = typeof command === 'string' ? Buffer.byteLength(command) : 0;
    if (commandBytes > MAX_COMMAND_BYTES) return { status: 'invalid_request', commandOutcome: 'not_submitted',
      reason: 'command_too_large', bytes: commandBytes, maxBytes: MAX_COMMAND_BYTES };
    if (request.operation !== 'execute' || typeof commandId !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(commandId) ||
      typeof command !== 'string' || !command.length || command.includes('\0') ||
      !Number.isInteger(timeoutMs) || timeoutMs! < 1 || timeoutMs! > 300000) return { status: 'invalid_request', commandOutcome: 'not_submitted' };
    const digest = createHash('sha256').update(JSON.stringify([command, timeoutMs])).digest('hex');
    const previous = this.results.get(commandId);
    if (previous) return previous.digest === digest ? this.snapshot(previous) : { status: 'command_id_conflict' };
    const gone = this.released.get(commandId);
    if (gone) return gone.digest === digest ? this.releasedResult(commandId, gone) : { status: 'command_id_conflict' };
    if (this.closed) return { status: 'closed', commandOutcome: 'not_submitted' };
    const blocking = this.blockingCommand;
    if (blocking) return { status: 'busy', commandOutcome: 'not_submitted', activeCommandId: blocking.commandId };
    if (this.results.size >= this.maxResults && !this.releaseOldest()) return { status: 'session_capacity', commandOutcome: 'not_submitted' };
    const op: Command = { commandId, digest, state: 'starting', commandOutcome: 'not_submitted', exitCode: null, signal: null,
      executionEnded: false, outputComplete: false, outputReadFailed: false, outputTruncated: false,
      cancelRequested: false, cleanup: 'pending', reason: null, reattachments: 0, continuityUncertain: false,
      resumable: true, gapCheck: false, seen: new Set(), bytes: Buffer.alloc(0), deliveredTo: 0, fullyRead: false };
    this.results.set(commandId, op); this.active = op;
    // An MCP request's signal is intentionally not the lifetime of the accepted command.
    void independently(() => this.run(op, command, timeoutMs!));
    return this.snapshot(op);
  }

  /** Local release of a slot that cleanup can no longer resolve (identity unknown, or the machine was replaced). Makes no
   *  remote call and claims nothing about the process; the ID stays deduplicated through the released record. */
  private forget(op: Command): Record<string, unknown> {
    if (this.closed) return { status: 'closed' };
    if (op.state !== 'finished' || (op.cleanup !== 'identity_unknown' && op.cleanup !== 'machine_changed') ||
      this.released.size >= MAX_RELEASED) return { status: 'release_not_allowed', commandId: op.commandId, cleanup: op.cleanup };
    op.forgotten = true;
    this.results.delete(op.commandId);
    this.released.set(op.commandId, { digest: op.digest, commandOutcome: op.commandOutcome, exitCode: op.exitCode, signal: op.signal });
    return { status: 'released', sessionId: this.sessionId, agentId: this.agentId, commandId: op.commandId,
      commandOutcome: op.commandOutcome, cleanup: op.cleanup, remoteOutcome: 'unknown', exitCode: op.exitCode, signal: op.signal };
  }

  /** Record a page delivered after response fitting. Only contiguous pages from offset zero count, so a skipped or
   *  out-of-range read never makes a finished result releasable. */
  markDelivered(commandId: string, from: number, to: number, length: number) {
    const op = this.results.get(commandId);
    if (!op || from > op.deliveredTo) return;
    op.deliveredTo = Math.max(op.deliveredTo, to);
    if (op.state === 'finished' && op.deliveredTo >= length) op.fullyRead = true;
  }

  /** Finished, with no remote process that could still belong to it. */
  private settled(op: Command) { return op.state === 'finished' && RESOLVED_CLEANUP.has(op.cleanup); }

  /** Release the oldest settled result the caller has read to the end; false when none qualifies. */
  private releaseOldest(): boolean {
    if (this.released.size >= MAX_RELEASED) return false;
    for (const [id, op] of this.results) {
      if (!this.settled(op) || !op.fullyRead) continue;
      this.results.delete(id);
      this.released.set(id, { digest: op.digest, commandOutcome: op.commandOutcome, exitCode: op.exitCode, signal: op.signal });
      return true;
    }
    return false;
  }

  private releasedResult(commandId: string, gone: Released) {
    return { status: 'result_released', sessionId: this.sessionId, agentId: this.agentId, commandId,
      commandOutcome: gone.commandOutcome, exitCode: gone.exitCode, signal: gone.signal };
  }

  private async run(op: Command, command: string, timeoutMs: number) {
    const attachment = new AbortController();
    const startup = createWaitScope({ timeoutMs: 30000, signal: this.shutdown.signal, signalReason: 'shutdown' });
    let execution: WaitScope | undefined;
    let finishing = false;
    let released = false;
    let ended: string | undefined;
    // Settling the outcome also detaches, so a superseded backoff, reconnect or stream cannot outlive it.
    const completion = new Promise<string>(resolve => { op.wake = reason => { ended ??= reason; attachment.abort(); resolve(reason); }; });
    const live = () => ended === undefined && !finishing && !op.cancelRequested && !this.closed;
    const observe = (peer: TerminalPeer) => this.observe(op, peer, attachment.signal, () => !finishing && op.peer === peer);
    const acknowledgeSpawn = (value: Record<string, unknown>) => {
      if (typeof value.ptyId !== 'string' || !value.ptyId || op.ptyId === value.ptyId) return;
      op.ptyId = value.ptyId;
      // Retain late identities and contain only the command whose execution was already authorized.
      if (released && !this.closed && !op.forgotten && op.state === 'finished' &&
        (op.cleanup === 'identity_unknown' || op.cleanup === 'process_not_listed')) {
        op.cleanup = 'termination_unconfirmed';
        void independently(() => this.retryCleanup(op));
      }
    };
    try {
      const connection = await withWaitScope(startup, () => within(startup, () => this.connector.connect(undefined, startup.signal).then(connection => {
        if (startup.stopReason() || finishing) connection.peer.close();
        return connection;
      })));
      op.peer = connection.peer; op.machineId = connection.machineId;
      if (this.closed || op.cancelRequested) { op.reason = 'cancelled_before_submission'; return; }
      const spawned = await withWaitScope(startup, () => within(startup, () => op.peer!.unary('SpawnPty', { process: { shell: '/bin/bash', args: ['--noprofile', '--norc', '-c', command] },
        cwd: '/tmp', env: { BASH_ENV: '/dev/null', TERM: 'dumb' }, cols: 80, rows: 24 }, () => { op.commandOutcome = 'unknown'; }, acknowledgeSpawn,
        // A cancel or shutdown that lands while the gateway is still opening must stop the send; afterwards it cannot.
        attachment.signal)
        .then(value => { acknowledgeSpawn(value); return value; })));
      if (typeof spawned.ptyId !== 'string' || !spawned.ptyId) throw new TerminalFailure('spawn_identity_missing', true);
      op.ptyId = spawned.ptyId; op.state = 'running';
      if (this.closed || op.cancelRequested) { op.reason = this.closed ? 'server_closed' : 'cancel_requested'; return; }
      startup.dispose();
      execution = createWaitScope({ timeoutMs, signal: this.shutdown.signal, signalReason: 'shutdown' });
      execution.signal.addEventListener('abort', () => op.wake?.(execution!.stopReason() === 'shutdown' ? 'server_closed' : 'deadline_exceeded'), { once: true });
      let lost = observe(connection.peer);
      for (;;) {
        const outcome = await Promise.race([completion.then(reason => ({ reason })), lost.then(loss => ({ loss }))]);
        if ('reason' in outcome) { op.reason = outcome.reason; break; }
        // Losing the stream before PtyExited is a transport event, not an outcome: reattach from the cursor, or from the
        // start of the PTY's history when the spawn was acknowledged and no event had been observed yet.
        const next = this.resumable(op, outcome.loss) ? await this.recover(op, live, observe, execution) : undefined;
        if (next && 'lost' in next) { lost = next.lost; continue; }
        // The failure that ended reattachment, such as a rejected rediscovery, is the one worth reporting.
        const loss = next?.failure ?? outcome.loss;
        if (live()) {
          op.outputReadFailed = true; op.reason = loss.code === 'stream_ended_without_exit' ? loss.code : 'output_read_failed';
          if (loss.code !== 'stream_ended_without_exit') {
            const { code, ...detail } = loss;
            op.streamReason = code; Object.assign(op, detail);
          }
        }
        else op.reason = ended ?? (this.closed ? 'server_closed' : 'cancel_requested');
        break;
      }
    } catch (error) {
      if (error instanceof TerminalFailure && error.submitted) op.commandOutcome = 'unknown';
      op.reason = error instanceof WaitStoppedError ? error.reason : error instanceof TerminalFailure ? error.code : 'terminal_execution_failed';
      Object.assign(op, failureFields(error));
      // A cancel recorded before the request frame was written keeps its own reason: nothing was submitted.
      if (error instanceof TerminalFailure && error.code === 'request_cancelled' && !error.submitted && op.commandOutcome === 'not_submitted' &&
        (op.cancelRequested || this.closed || ended !== undefined)) op.reason = this.closed ? 'server_closed' : 'cancelled_before_submission';
    } finally {
      finishing = true; startup.dispose(); execution?.dispose();
      // The deployed AttachPty stream stays open after PtyExited. Detach explicitly.
      op.state = 'cleaning';
      attachment.abort();
      if (op.peer?.settleAccepted && !this.closed) {
        const settlement = createWaitScope({ timeoutMs: 10000 });
        try { await within(settlement, () => op.peer!.settleAccepted!()); } catch { /* The original RPC owner still decides delivery. */ }
        finally { settlement.dispose(); }
      }
      op.peer?.close(); delete op.peer; delete op.wake;
      op.cleanup = this.closed ? 'detached' : op.executionEnded ? 'process_exited' :
        op.ptyId ? await this.terminate(op) : op.commandOutcome === 'not_submitted' ? 'not_created' : 'identity_unknown';
      op.state = 'finished'; if (this.active === op) this.active = undefined; released = true;
    }
  }

  /** Dedupe and move the cursor before the byte cap, so a resume neither replays nor stalls behind retained output. */
  private consume(op: Command, event: Record<string, unknown>) {
    if (op.executionEnded) return;
    const id = typeof event.eventId === 'string' && event.eventId ? event.eventId : undefined;
    if (!id) op.resumable = false;
    // Observed ids are `<ptyId>-<n>` with n monotonic per PTY; any other shape is treated as opaque.
    const counted = id?.match(/^(.+)-(\d+)$/);
    const seq = counted && counted[1] === op.ptyId ? Number(counted[2]) : undefined;
    if (id && (seq !== undefined ? op.lastSeq !== undefined && seq <= op.lastSeq : op.seen.has(id))) return;
    if (op.gapCheck) {
      op.gapCheck = false;
      if (seq === undefined || seq !== (op.lastSeq ?? 0) + 1) op.continuityUncertain = true;
    }
    if (event.ptyData !== undefined) {
      if (!object(event.ptyData)) throw new Error('invalid_pty_event');
      const data = event.ptyData.data === undefined ? '' : event.ptyData.data;
      if (typeof data !== 'string') throw new Error('invalid_output');
      if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(data)) throw new Error('invalid_output');
      const bytes = Buffer.from(data, 'base64');
      const left = this.maxOutputBytes - op.bytes.length;
      if (left > 0 && bytes.length > 0) op.bytes = Buffer.concat([op.bytes, bytes.subarray(0, left)]);
      if (bytes.length > left) op.outputTruncated = true;
    } else if (event.ptyExited !== undefined) {
      if (!object(event.ptyExited)) throw new Error('invalid_pty_event');
      const code = event.ptyExited.exitCode ?? 0; // Protobuf JSON omits default-valued scalars.
      const signal = event.ptyExited.signal;
      if (!Number.isInteger(code) || (signal !== undefined && (!Number.isInteger(signal) || (signal as number) < 0))) throw new Error('invalid_exit');
      op.signal = signal as number | undefined ?? null;
      op.exitCode = op.signal ? null : code as number; op.executionEnded = true; op.commandOutcome = 'ended';
      op.outputComplete = true; op.wake?.(op.signal ? 'signaled' : 'completed');
    } // Ignore unknown event variants for forward compatibility.
    if (id) {
      op.lastEventId = id;
      if (seq !== undefined) op.lastSeq = seq;
      op.seen.add(id);
      if (op.seen.size > 256) op.seen.delete(op.seen.values().next().value!);
    }
  }

  /** One attachment: resolves with how its stream ended before PtyExited, and stays pending otherwise. */
  private observe(op: Command, peer: TerminalPeer, signal: AbortSignal, current: () => boolean): Promise<Loss> {
    return new Promise<Loss>(resolve => {
      const lost = (code: string, detail: ReturnType<typeof failureFields> = {}) => { if (current() && !op.executionEnded) resolve({ code, ...detail }); };
      void peer.stream('AttachPty', { ptyId: op.ptyId, ...(op.lastEventId ? { lastEventId: op.lastEventId } : {}) },
        event => { if (current()) this.consume(op, event); }, signal)
        .then(() => lost('stream_ended_without_exit'))
        .catch(error => lost(error instanceof TerminalFailure ? error.code : 'output_read_failed', failureFields(error)));
    });
  }

  /** Whether a lost attachment is worth reattaching. Needs an acknowledged PTY and an unbroken event-ID record (an event
   *  without an ID leaves nothing to dedupe a replay against). A loss before any event reattaches with no cursor, which
   *  replays the whole history. */
  private resumable(op: Command, loss: Loss): boolean {
    if (!op.resumable || !op.ptyId) return false;
    if (RESUMABLE.has(loss.code)) return true;
    if (loss.code === 'terminal_rpc_failed') return loss.httpStatus === 502 || loss.httpStatus === 503 || loss.httpStatus === 504;
    // Reattaching rediscovers the machine, which returns fresh pod credentials; a second denial is not transient.
    if (loss.code === 'terminal_permission_denied' && (loss.httpStatus === 401 || loss.httpStatus === 403) && !op.authRecovered) {
      op.authRecovered = true; return true;
    }
    return false;
  }

  /** Reattach a lost stream from its cursor; each connect and each attach consumes one of MAX_REATTACHMENTS. The new
   *  attachment is returned wrapped because awaiting a bare promise here would wait for that attachment's own loss. */
  private async recover(op: Command, live: () => boolean, observe: (peer: TerminalPeer) => Promise<Loss>,
    scope: WaitScope): Promise<{ lost: Promise<Loss> } | { failure: Loss } | undefined> {
    let failure: Loss | undefined;
    const stale = op.peer; delete op.peer; stale?.close();
    while (live() && op.reattachments < MAX_REATTACHMENTS) {
      try { await sleep(scope, 1000 * 2 ** op.reattachments++); } catch { return undefined; }
      if (!live()) return undefined;
      let peer: TerminalPeer;
      try { ({ peer } = await withWaitScope(scope, () => within(scope, () => this.connector.connect(op.machineId, scope.signal).then(connection => {
        if (scope.stopReason() || !live()) connection.peer.close();
        return connection;
      })))); }
      catch (error) {
        if (!(error instanceof TerminalFailure)) return undefined;
        failure = { code: error.code, ...failureFields(error) };
        if (!RESUMABLE.has(error.code)) return { failure };
        continue;
      }
      if (!live()) { peer.close(); return undefined; }
      op.peer = peer; op.gapCheck = true;
      // With no cursor the replay starts at the PTY's first event; what came before this attachment is unknown.
      if (op.lastEventId === undefined) op.continuityUncertain = true;
      return { lost: observe(peer) };
    }
    return failure ? { failure } : undefined;
  }

  private async retryCleanup(op: Command) {
    op.state = 'cleaning';
    const cleanup = await this.terminate(op);
    // A late identity supersedes an inventory taken before we knew which PTY to check.
    if ((cleanup === 'empty_inventory' || cleanup === 'identity_unknown') && op.ptyId) {
      op.cleanup = await this.terminate(op);
    } else {
      op.cleanup = cleanup === 'empty_inventory' ? 'process_not_listed' : cleanup;
    }
    op.state = 'finished';
  }

  private async terminate(op: Command): Promise<string> {
    const scope = createWaitScope({ timeoutMs: 30000 });
    let peer: TerminalPeer | undefined;
    let ptyId = op.ptyId;
    try {
      ({ peer } = await withWaitScope(scope, () => within(scope, () => this.connector.connect(op.machineId, scope.signal).then(connection => {
        if (scope.stopReason()) connection.peer.close();
        return connection;
      }))));
      ptyId = op.ptyId;
      if (!ptyId) {
        // With no identity, only an empty inventory establishes observed absence on this VM.
        const listed = await withWaitScope(scope, () => within(scope, () => peer!.unary('ListPtys', {})));
        return listed.ptys === undefined || (Array.isArray(listed.ptys) && listed.ptys.length === 0)
          ? 'empty_inventory' : 'identity_unknown';
      }
      try { await withWaitScope(scope, () => within(scope, () => peer!.unary('TerminatePty', { ptyId }))); } catch { /* Verify despite an ambiguous termination reply. */ }
      const listed = await withWaitScope(scope, () => within(scope, () => peer!.unary('ListPtys', {})));
      if (listed.ptys !== undefined && !Array.isArray(listed.ptys)) return 'termination_unconfirmed';
      return (listed.ptys as unknown[] | undefined ?? []).some(value => object(value) && value.ptyId === ptyId)
        ? 'termination_unconfirmed' : 'process_not_listed';
    } catch (error) {
      if (error instanceof TerminalFailure && error.code === 'machine_changed') return 'machine_changed';
      return ptyId ? 'termination_unconfirmed' : 'identity_unknown';
    }
    finally { scope.dispose(); peer?.close(); }
  }

  close() {
    this.closed = true;
    this.shutdown.abort();
    this.active?.wake?.('server_closed');
    this.active?.peer?.close();
    // Server shutdown detaches; it does not silently terminate remote work.
  }
}
