import { createHash, randomUUID } from 'node:crypto';
import { HeadTailOutput, machineFingerprint, MAX_OUTPUT_CODE_POINTS, MAX_TERMINAL_READ_WAIT_MS, MAX_TERMINAL_WAIT_MS } from './terminal-output.js';
import { createWaitScope, within, sleep, WaitStoppedError, type WaitScope } from './wait.js';
import { independently, requestScope, withWaitScope } from './request-context.js';
import { object, TerminalFailure, type TerminalConnector, type TerminalPeer, failureFields } from './terminal-gateway.js';

export type TerminalRequest = { operation: string; sessionId?: string; commandId?: string; command?: string;
  timeoutMs?: number; outputOffset?: number; outputLimit?: number; waitMs?: number; untilExit?: boolean; forget?: boolean;
  expectedMachineFingerprint?: string };
type Command = {
  commandId: string; digest: string; state: string; commandOutcome: 'not_submitted' | 'unknown' | 'ended';
  exitCode: number | null; signal: number | null; executionEnded: boolean; outputComplete: boolean; outputReadFailed: boolean;
  cancelRequested: boolean; cleanup: string; reason: string | null;
  reattachments: number; continuityUncertain: boolean; resumable: boolean; gapCheck: boolean;
  lastEventId?: string; lastSeq?: number; seen: Set<string>;
  output: HeadTailOutput; machineId?: string; ptyId?: string; peer?: TerminalPeer; wake?: (reason: string) => void;
  httpStatus?: number; failedOperation?: string; streamReason?: string; deliveredTo: number; fullyRead: boolean;
  /** One rediscovery per command answers a 401/403 on attach; a second one is a real denial. */
  authRecovered?: boolean;
  /** Released locally with the remote outcome unknown; a late acknowledgement must not start remote cleanup. */
  forgotten?: boolean;
  /** Fingerprint the caller required of the machine before submission. */
  expectedFingerprint?: string;
  /** Woken on new output, a machine check, or a state change, for callers waiting on this command. */
  watchers: Set<() => void>;
  /** A server-owned file-transfer command: kept out of the public result store, so no read or cancel can reach its output. */
  internal?: true;
};
/** How an attachment ended before PtyExited: its transport code plus the failed method and HTTP status, when known. */
type Loss = { code: string } & ReturnType<typeof failureFields>;
/** What a released command ID keeps: enough to refuse re-execution and report how it ended. */
type Released = { digest: string; commandOutcome: Command['commandOutcome']; exitCode: number | null; signal: number | null;
  machineFingerprint: string | null };

/** What `runPinned` observed. The machine is reported only as its fingerprint, never the raw gateway identity. */
export type PinnedRun =
  | { admitted: false; refusal: string }
  | { admitted: true; finished: false; settled: false; stopped: string }
  | { admitted: true; finished: true; settled: boolean; machineFingerprint: string | undefined; commandOutcome: Command['commandOutcome'];
    exitCode: number | null; reason: string | null; cleanup: string; outputComplete: boolean; outputTruncated: boolean;
    outputReadFailed: boolean; text: string };

export const MAX_COMMAND_BYTES = 16384;
/**
 * Cursor's gateway can report a command's exit before it has read the command's last PTY output, and that tail is then
 * lost (6 of 20 commands printing about 32 KB; 0 of 20 when the command slept 0.3 s before exiting). Every execute
 * command is prefixed, on the same line so $LINENO is unchanged, with an EXIT trap that holds the shell open for a
 * moment after the source finishes. The trap leaves the exit status alone, and a signal the shell receives directly (a
 * hangup, or a kill of the shell) still ends it by that signal; a signal that kills only the source's own child is seen by the shell as status 128+N, as for
 * any multi-command source. It silences xtrace and uses `command -p sleep`, so a user's `set -x`, `sleep` function or
 * final PATH cannot change what runs. A user EXIT trap replaces it, and `exec` bypasses it; the pause is lost then,
 * nothing else changes. The prefix is not counted against MAX_COMMAND_BYTES, which measures the caller's source.
 * Transfer commands are internal and carry their own pause.
 */
export const FLUSH_PAUSE_PREFIX =
  `trap '{ set +x; } 2>/dev/null; command -p sleep 0.3 2>/dev/null || command -p sleep 1 2>/dev/null || :' EXIT; `;
/** Added to a wrapped command's deadline so the pause itself, 1 s at most, cannot turn a finished command into a timeout. */
export const FLUSH_PAUSE_ALLOWANCE_MS = 1000;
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
  nextStep: 'The wake was acknowledged, but the terminal was not confirmed ready before the wait ended. The VM may still be suspended: check cursor_vm_status, and if it still reports gateway_unavailable, an agent run resumes it (cursor_vm_keep_awake, or cursor_create_run with a minimal prompt).',
} as const;

export class TerminalService {
  sessionId = randomUUID();
  private readonly results = new Map<string, Command>();
  private readonly released = new Map<string, Released>();
  private readonly internals = new Map<string, Command>();
  private active: Command | undefined;
  /** Held by one transfer from its first admitted command until it releases, so the gap between its commands is not open to others. */
  private lease: object | undefined;
  private closed = false;
  private readonly shutdown = new AbortController();
  constructor(private readonly agentId: string, private readonly connector: TerminalConnector,
    private readonly maxOutputBytes = 65536, private readonly maxResults = 32) {}

  // A finished observer can still own a process on this machine.
  private get blockingCommand() {
    this.reclaimInternals();
    return this.active ?? [...this.results.values(), ...this.internals.values()].find(op =>
      op.cleanup === 'termination_unconfirmed' || op.cleanup === 'identity_unknown');
  }
  /** The blocking command a caller may name; an internal one is only ever reported as a transfer in progress. */
  private get publicBlocking() { const op = this.blockingCommand; return op?.internal ? undefined : op; }

  /** Drop settled internal records, and retry cleanup that never resolved, so a cancelled transfer cannot hold a slot. */
  private reclaimInternals() {
    for (const [id, op] of this.internals) {
      if (this.settled(op)) this.internals.delete(id);
      else if (op.state === 'finished' && !this.closed && (op.cleanup === 'termination_unconfirmed' || op.cleanup === 'identity_unknown'))
        void independently(() => this.retryCleanup(op));
    }
  }

  /** A finished transfer command whose cleanup can no longer resolve (its spawn identity was lost, or the machine was
   *  replaced) has no caller-visible handle, so reset releases it locally, like `forget` does for a public result. Makes
   *  no remote call and names no ID. A running transfer is left alone. A retry in flight shows as `cleaning` while the
   *  cleanup is still the unresolved one, so that state counts too. */
  private releaseTransferBlockers(): boolean {
    let released = false;
    for (const [id, op] of this.internals) {
      if ((op.state !== 'finished' && op.state !== 'cleaning') || (op.cleanup !== 'identity_unknown' && op.cleanup !== 'machine_changed')) continue;
      op.forgotten = true; this.internals.delete(id); released = true;
    }
    return released;
  }

  get canRetire() { return !this.blockingCommand && this.results.size === 0; }
  get retention() { return { retainedResults: this.results.size, activeCommandId: this.publicBlocking?.commandId ?? null }; }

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
        // 1, 2, 4, 8 s, then 8 s: a VM that is still waking is not rediscovered every second.
        for (let attempt = 0; !polling.stopReason(); attempt++) {
          const after = await withWaitScope(polling, () => this.probe(polling));
          if (after.machineId) result.machineChanged = after.machineId !== before.machineId;
          if (polling.stopReason()) break;
          if (after.status === 'ready') return { ...result, readiness: 'ready' };
          if (after.status !== 'gateway_unavailable') {
            recordFailure('readiness', after.status, after);
            return { ...result, readiness: 'unavailable' };
          }
          try { await sleep(polling, 1000 * 2 ** Math.min(attempt, 3)); } catch { break; }
        }
        if (polling.stopReason() !== 'deadline') return { ...result, readiness: 'cancelled' };
        // An acknowledged wake whose readiness wait ends unconfirmed matches a VM that may still be suspended.
        return { ...result, readiness: 'deadline', ...(result.wakeOutcome === 'signaled' ? SUSPENDED_VM_DIAGNOSIS : {}) };
      } finally { polling.dispose(); }
    } finally {
      lifetime.dispose(); signal?.removeEventListener('abort', cancelled); this.shutdown.signal.removeEventListener('abort', shutdown);
    }
  }

  private snapshot(op: Command, offset = 0, limit = 2000) {
    const page = op.output.page(offset, limit);
    return { status: 'command', sessionId: this.sessionId, agentId: this.agentId, commandId: op.commandId,
      state: op.state, commandOutcome: op.commandOutcome, executionEnded: op.executionEnded, exitCode: op.exitCode, signal: op.signal,
      outputComplete: op.outputComplete, outputReadFailed: op.outputReadFailed, outputTruncated: op.output.gap > 0,
      cancelRequested: op.cancelRequested, cleanup: op.cleanup, reason: op.reason,
      machineFingerprint: op.machineId === undefined ? null : machineFingerprint(op.machineId),
      ...(op.httpStatus !== undefined ? { httpStatus: op.httpStatus } : {}), ...(op.failedOperation ? { failedOperation: op.failedOperation } : {}),
      ...(op.streamReason ? { streamReason: op.streamReason } : {}),
      reattachments: op.reattachments, continuityUncertain: op.continuityUncertain,
      output: page.text, outputOffset: page.offset, outputNextOffset: page.offset + [...page.text].length,
      outputLength: op.output.length, outputGap: page.skipped, outputGapStart: op.output.gapStart, outputGapLength: op.output.gap };
  }

  private notify(op: Command) { for (const wake of [...op.watchers]) wake(); }

  /** Wait until `ready`, a notification pass that finds it true, or the allowance. A stopped wait (allowance, caller
   *  cancellation or shutdown) only returns: it never cancels the command. */
  private async waitFor(op: Command, ready: () => boolean, allowanceMs: number) {
    if (allowanceMs <= 0 || ready() || this.closed) return;
    const observation = requestScope(allowanceMs);
    let wake: (() => void) | undefined;
    try {
      while (!ready() && !this.closed) await within(observation, () => new Promise<void>(resolve => { wake = resolve; op.watchers.add(resolve); }))
        .finally(() => { if (wake) op.watchers.delete(wake); });
    } catch (error) { if (!(error instanceof WaitStoppedError)) throw error; }
    finally { observation.dispose(); }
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

  private async dispatch(request: TerminalRequest, signal?: AbortSignal, internal = false, lease?: object): Promise<Record<string, unknown>> {
    if (signal?.aborted) return { status: 'request_cancelled', ...(request.operation === 'execute' ? { commandOutcome: 'not_submitted' } : {}) };
    if (request.operation === 'status') {
      const base = { sessionId: this.sessionId, agentId: this.agentId, activeCommandId: this.publicBlocking?.commandId ?? null,
        ...(this.lease || this.blockingCommand?.internal ? { transferActive: true } : {}),
        retainedResults: this.results.size, releasedResults: this.released.size, maxOutputBytes: this.maxOutputBytes, maxResults: this.maxResults };
      if (this.closed) return { ...base, status: 'closed' };
      const scope = requestScope(30000);
      try {
        const { machineId, ...result } = await withWaitScope(scope, () => this.probe(scope));
        return { ...base, ...result, machineFingerprint: machineId === undefined ? null : machineFingerprint(machineId), ...(result.status === 'ready' ? { transport: 'direct_pty', inferenceRequired: false } : {}) };
      } finally { scope.dispose(); }
    }
    if (request.sessionId !== this.sessionId) return { status: 'session_mismatch', sessionId: this.sessionId, ...(request.operation === 'execute' ? { commandOutcome: 'not_submitted' } : {}) };
    if (request.operation === 'reset') {
      if (this.closed) return { status: 'closed' };
      // Unresolved and active records move to the new session so their IDs stay deduplicated and readable.
      for (const [id, op] of this.results) if (this.settled(op)) this.results.delete(id);
      this.released.clear(); this.sessionId = randomUUID();
      const transferReleased = this.releaseTransferBlockers();
      return { status: 'reset', sessionId: this.sessionId, carriedResults: this.results.size, ...(transferReleased ? { transferReleased: true } : {}) };
    }
    if (request.operation === 'read' || request.operation === 'cancel') {
      const op = this.results.get(request.commandId ?? '');
      if (!op) {
        const gone = this.released.get(request.commandId ?? '');
        return gone ? this.releasedResult(request.commandId!, gone) : { status: 'not_retained', sessionId: this.sessionId };
      }
      if (request.operation === 'cancel' && request.forget === true) return this.forget(op);
      const offset = request.outputOffset ?? 0, limit = request.outputLimit ?? 2000, wait = request.waitMs ?? 0;
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > MAX_OUTPUT_CODE_POINTS ||
        !Number.isInteger(wait) || wait < 0 || wait > MAX_TERMINAL_READ_WAIT_MS) return { status: 'invalid_request' };
      if (request.operation === 'cancel' && op.state === 'finished' &&
        (op.cleanup === 'termination_unconfirmed' || op.cleanup === 'identity_unknown') && !this.closed) {
        await independently(() => this.retryCleanup(op));
      } else if (request.operation === 'cancel' && op.state !== 'finished' && op.state !== 'cleaning') {
        op.cancelRequested = true; op.wake?.('cancel_requested');
      }
      // Early return on output past the requested offset or once the command has stopped running; untilExit ignores output.
      if (request.operation === 'read') await this.waitFor(op, () => this.waitDone(op, request.untilExit === true) || (request.untilExit !== true && op.output.length > offset), wait);
      return this.snapshot(op, offset, limit);
    }
    const { command, commandId, timeoutMs, expectedMachineFingerprint: expected } = request;
    const wait = request.waitMs ?? 0, until = request.untilExit === true;
    // Reject oversized source before recording or submitting a command.
    const commandBytes = typeof command === 'string' ? Buffer.byteLength(command) : 0;
    if (commandBytes > MAX_COMMAND_BYTES) return { status: 'invalid_request', commandOutcome: 'not_submitted',
      reason: 'command_too_large', bytes: commandBytes, maxBytes: MAX_COMMAND_BYTES };
    if (request.operation !== 'execute' || typeof commandId !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(commandId) ||
      typeof command !== 'string' || !command.length || command.includes('\0') ||
      !Number.isInteger(timeoutMs) || timeoutMs! < 1 || timeoutMs! > 300000 ||
      !Number.isInteger(wait) || wait < 0 || wait > MAX_TERMINAL_WAIT_MS ||
      (expected !== undefined && (typeof expected !== 'string' || !/^[0-9a-f]{16}$/.test(expected)))) return { status: 'invalid_request', commandOutcome: 'not_submitted' };
    // The expectation is part of the request's identity; waitMs and untilExit only shape this response.
    const digest = createHash('sha256').update(JSON.stringify(expected === undefined ? [command, timeoutMs] : [command, timeoutMs, expected])).digest('hex');
    const previous = this.results.get(commandId);
    if (previous) return previous.digest === digest ? this.observeStart(previous, wait, false, until) : { status: 'command_id_conflict' };
    const gone = this.released.get(commandId);
    if (gone) return gone.digest === digest ? this.releasedResult(commandId, gone) : { status: 'command_id_conflict' };
    if (this.closed) return { status: 'closed', commandOutcome: 'not_submitted' };
    const blocking = this.blockingCommand;
    if (blocking || (this.lease !== undefined && this.lease !== lease)) return { status: 'busy', commandOutcome: 'not_submitted',
      activeCommandId: blocking && !blocking.internal ? blocking.commandId : null,
      ...(!blocking || blocking.internal ? { reason: 'file_transfer_in_progress' } : {}) };
    if (!internal && this.results.size >= this.maxResults && !this.releaseOldest()) return { status: 'session_capacity', commandOutcome: 'not_submitted' };
    const op: Command = { commandId, digest, state: 'starting', commandOutcome: 'not_submitted', exitCode: null, signal: null,
      executionEnded: false, outputComplete: false, outputReadFailed: false,
      cancelRequested: false, cleanup: 'pending', reason: null, reattachments: 0, continuityUncertain: false,
      resumable: true, gapCheck: false, seen: new Set(), output: new HeadTailOutput(this.maxOutputBytes), deliveredTo: 0, fullyRead: false,
      watchers: new Set(), ...(expected !== undefined ? { expectedFingerprint: expected } : {}), ...(internal ? { internal: true as const } : {}) };
    (internal ? this.internals : this.results).set(commandId, op); this.active = op;
    if (lease) this.lease = lease;
    // An MCP request's signal is intentionally not the lifetime of the accepted command.
    void independently(() => this.run(op, command, timeoutMs!));
    return this.observeStart(op, wait, true, until);
  }

  /** The execute response for a new or replayed request: an expected machine is checked before submission, so wait for
   *  that verdict rather than report a bare `starting`, then for first output or the end, up to `wait`; `untilExit`
   *  waits for the end alone. */
  private async observeStart(op: Command, wait: number, creator: boolean, untilExit: boolean) {
    if (op.expectedFingerprint) {
      try { await this.waitFor(op, () => op.machineId !== undefined || op.state === 'finished', 30000); }
      finally {
        // A guarded command whose verdict never arrived must not submit once its creating request has stopped observing it.
        if (creator && op.machineId === undefined && op.state !== 'finished' && !op.cancelRequested) { op.cancelRequested = true; op.wake?.('cancel_requested'); }
      }
    }
    await this.waitFor(op, () => this.waitDone(op, untilExit) || (!untilExit && op.output.length > 0), wait);
    return this.snapshot(op);
  }

  private releaseRecord(op: Command): Released {
    return { digest: op.digest, commandOutcome: op.commandOutcome, exitCode: op.exitCode, signal: op.signal,
      machineFingerprint: op.machineId === undefined ? null : machineFingerprint(op.machineId) };
  }

  /** Local release of a slot that cleanup can no longer resolve (identity unknown, or the machine was replaced). Makes no
   *  remote call and claims nothing about the process; the ID stays deduplicated through the released record. */
  private forget(op: Command): Record<string, unknown> {
    if (this.closed) return { status: 'closed' };
    if (op.state !== 'finished' || (op.cleanup !== 'identity_unknown' && op.cleanup !== 'machine_changed') ||
      this.released.size >= MAX_RELEASED) return { status: 'release_not_allowed', commandId: op.commandId, cleanup: op.cleanup };
    op.forgotten = true;
    this.results.delete(op.commandId);
    this.released.set(op.commandId, this.releaseRecord(op));
    return { status: 'released', sessionId: this.sessionId, agentId: this.agentId, commandId: op.commandId,
      machineFingerprint: op.machineId === undefined ? null : machineFingerprint(op.machineId), commandOutcome: op.commandOutcome, cleanup: op.cleanup, remoteOutcome: 'unknown', exitCode: op.exitCode, signal: op.signal };
  }

  /** No more output will arrive: the process ended or the command left running. */
  private settledForWait(op: Command) { return op.executionEnded || (op.state !== 'starting' && op.state !== 'running'); }

  /** `untilExit` also waits out `cleaning`, so a timed-out or cancelled command is reported only after its termination ends. */
  private waitDone(op: Command, untilExit: boolean) { return untilExit ? op.executionEnded || op.state === 'finished' : this.settledForWait(op); }

  /** Run one server-owned command and return its whole retained output. `expectedFingerprint` is a `machineFingerprint`:
   *  the command is refused before submission unless the connected machine matches it, which pins a transfer to the
   *  machine its first command reached. The record stays private: it is never listed, readable, cancellable or released
   *  by ID, takes no result slot, and is reclaimed once its cleanup settles. */
  async runPinned(command: string, timeoutMs: number, expectedFingerprint: string | undefined, scope: WaitScope, lease?: object): Promise<PinnedRun> {
    const commandId = `internal-${randomUUID()}`;
    // Admission waits for the fingerprint verdict; running it inside the transfer's scope bounds that wait by what the
    // transfer has left instead of its own 30 s.
    const started = await withWaitScope(scope, () => this.dispatch({ operation: 'execute', sessionId: this.sessionId, commandId, command, timeoutMs,
      ...(expectedFingerprint ? { expectedMachineFingerprint: expectedFingerprint } : {}) }, scope.signal, true, lease));
    const op = this.internals.get(commandId);
    if (!op) return { admitted: false, refusal: String(started.status) };
    while (op.state !== 'finished' && !scope.stopReason()) { try { await sleep(scope, 20); } catch { break; } }
    if (op.state !== 'finished') { op.cancelRequested = true; op.wake?.('cancel_requested'); return { admitted: true, finished: false, settled: false, stopped: scope.stopReason() ?? 'cancelled' }; }
    const settled = this.settled(op);
    this.reclaimInternals();
    return { admitted: true, finished: true, settled, machineFingerprint: op.machineId === undefined ? undefined : machineFingerprint(op.machineId),
      commandOutcome: op.commandOutcome, exitCode: op.exitCode, reason: op.reason, cleanup: op.cleanup, outputComplete: op.outputComplete,
      outputTruncated: op.output.gap > 0, outputReadFailed: op.outputReadFailed, text: op.output.page(0, op.output.length).text.replaceAll('\r', '') };
  }

  /** A runner for one transfer. Its first admitted command takes the target, so the pause between its commands cannot
   *  admit an execute or another transfer; `release` must run on every exit. Taking it lazily keeps a transfer that cannot
   *  start refused as before. A transfer stuck past its budget (a stalled local write, say) must not keep the VM busy,
   *  so the lease also ends when `budget` stops. */
  transferRunner(budget: WaitScope) {
    const lease = {};
    const release = () => { budget.signal.removeEventListener('abort', release); if (this.lease === lease) this.lease = undefined; };
    budget.signal.addEventListener('abort', release, { once: true });
    return { runPinned: (command: string, timeoutMs: number, expectedFingerprint: string | undefined, scope: WaitScope) =>
        this.runPinned(command, timeoutMs, expectedFingerprint, scope, lease), release };
  }

  /** Record a page delivered after response fitting. Only contiguous pages from offset zero count, so a skipped or
   *  out-of-range read never makes a finished result releasable. */
  markDelivered(commandId: string, from: number, to: number, length: number) {
    const op = this.results.get(commandId);
    if (!op) return;
    // Evicted output is skipped by the page that reports the gap, so once the head is delivered the gap counts as read:
    // contiguity is measured from the tail's start, or from later tail pages already delivered.
    const reach = op.output.gapStart !== null && op.deliveredTo >= op.output.gapStart ? Math.max(op.deliveredTo, op.output.tailStart) : op.deliveredTo;
    if (from > reach) return;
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
      this.released.set(id, this.releaseRecord(op));
      return true;
    }
    return false;
  }

  private releasedResult(commandId: string, gone: Released) {
    return { status: 'result_released', sessionId: this.sessionId, agentId: this.agentId, commandId,
      commandOutcome: gone.commandOutcome, exitCode: gone.exitCode, signal: gone.signal, machineFingerprint: gone.machineFingerprint };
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
      op.peer = connection.peer; op.machineId = connection.machineId; this.notify(op);
      if (this.closed || op.cancelRequested) { op.reason = 'cancelled_before_submission'; return; }
      // Nothing has been sent yet, so a replaced VM is refused with the command still not_submitted.
      if (op.expectedFingerprint && op.expectedFingerprint !== machineFingerprint(connection.machineId)) { op.reason = 'machine_mismatch'; return; }
      const spawned = await withWaitScope(startup, () => within(startup, () => op.peer!.unary('SpawnPty', { process: { shell: '/bin/bash', args: ['--noprofile', '--norc', '-c', op.internal ? command : FLUSH_PAUSE_PREFIX + command] },
        cwd: '/tmp', env: { BASH_ENV: '/dev/null', TERM: 'dumb' }, cols: 80, rows: 24 }, () => { op.commandOutcome = 'unknown'; }, acknowledgeSpawn,
        // A cancel or shutdown that lands while the gateway is still opening must stop the send; afterwards it cannot.
        attachment.signal)
        .then(value => { acknowledgeSpawn(value); return value; })));
      if (typeof spawned.ptyId !== 'string' || !spawned.ptyId) throw new TerminalFailure('spawn_identity_missing', true);
      op.ptyId = spawned.ptyId; op.state = 'running';
      if (this.closed || op.cancelRequested) { op.reason = this.closed ? 'server_closed' : 'cancel_requested'; return; }
      startup.dispose();
      execution = createWaitScope({ timeoutMs: op.internal ? timeoutMs : timeoutMs + FLUSH_PAUSE_ALLOWANCE_MS, signal: this.shutdown.signal, signalReason: 'shutdown' });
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
      op.state = 'cleaning'; this.notify(op);
      attachment.abort();
      if (op.peer?.settleAccepted && !this.closed) {
        const settlement = createWaitScope({ timeoutMs: 10000 });
        try { await within(settlement, () => op.peer!.settleAccepted!()); } catch { /* The original RPC owner still decides delivery. */ }
        finally { settlement.dispose(); }
      }
      op.peer?.close(); delete op.peer; delete op.wake;
      op.cleanup = this.closed ? 'detached' : op.executionEnded ? 'process_exited' :
        op.ptyId ? await this.terminate(op) : op.commandOutcome === 'not_submitted' ? 'not_created' : 'identity_unknown';
      op.state = 'finished'; if (this.active === op) this.active = undefined; released = true; this.notify(op);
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
      op.output.write(bytes);
      if (bytes.length > 0) this.notify(op);
    } else if (event.ptyExited !== undefined) {
      if (!object(event.ptyExited)) throw new Error('invalid_pty_event');
      const code = event.ptyExited.exitCode ?? 0; // Protobuf JSON omits default-valued scalars.
      const signal = event.ptyExited.signal;
      if (!Number.isInteger(code) || (signal !== undefined && (!Number.isInteger(signal) || (signal as number) < 0))) throw new Error('invalid_exit');
      op.signal = signal as number | undefined ?? null;
      op.exitCode = op.signal ? null : code as number; op.executionEnded = true; op.commandOutcome = 'ended';
      op.output.end(); op.outputComplete = true; this.notify(op); op.wake?.(op.signal ? 'signaled' : 'completed');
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
    op.state = 'finished'; this.notify(op);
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
    for (const op of this.results.values()) this.notify(op);
    this.active?.wake?.('server_closed');
    this.active?.peer?.close();
    // Server shutdown detaches; it does not silently terminate remote work.
  }
}
