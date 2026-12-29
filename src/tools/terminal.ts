import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { activeProfile, isToolAllowed, type Policy } from '../config.js';
import { resolveFileSettings } from '../file-settings.js';
import { directReader } from '../direct-download.js';
import type { AgentScope } from '../agent-scope.js';
import { TerminalTargets } from '../terminal-targets.js';
import { currentRequestProgress, currentRequestSignal, independently, requestScope, withWaitScope } from '../request-context.js';
import { createWaitScope, within, WaitStoppedError } from '../wait.js';
import { CursorTerminalConnector } from '../terminal-gateway.js';
import { TerminalSessions } from '../terminal-sessions.js';
import { TerminalService } from '../terminal.js';
import { fitTransferResult, getFile, putFile } from '../terminal-transfer.js';
import { defineTool } from './register.js';
import { fitTerminalPage, MAX_OUTPUT_CODE_POINTS, MAX_TERMINAL_READ_WAIT_MS, MAX_TERMINAL_WAIT_MS, terminalCost, terminalText } from '../terminal-output.js';
import { ok } from './result.js';
import { READ, CANCEL, DESTRUCTIVE, CREATE, LOCAL_WRITE, REVERSIBLE } from './annotations.js';

/** Profile admission (the AgentScope lookup) has its own slice, so a slow lookup cannot consume the startup and output waits. */
const ADMISSION_MS = 30000;
const FOREGROUND_MS = 45000;

/** Operations that act on the VM itself rather than on a terminal command or session; registered as `cursor_vm_*`. */
const VM_OPERATIONS: ReadonlySet<string> = new Set(['status', 'wake', 'put_file', 'get_file']);

/** Pointer to artifacts on the get_file refusal that artifacts solve; kept here so terminal-transfer.ts names no MCP tools. */
const GET_FILE_HINTS: Readonly<Record<string, string>> = {
  remote_file_too_large: 'Over the per-file transfer limit (vm.files.maxFileBytes). If the job saved this file under /opt/cursor/artifacts, collect it with cursor_list_artifacts; otherwise ask the job to save it there, or fetch a smaller excerpt.',
};
const STREAM_LOSS_HINT = 'Output stream failed; see reason and cleanup. Do not resubmit uncertain work. For future jobs needing results after MCP restart, use caller-owned detached tmux with output and exit-status files, polled by short commands.';

/**
 * Filled by `registerTerminalTools` with an in-process `cursor_vm_status`
 * read, so another tool can report terminal readiness without a second client.
 * Left unset when the VM is not configured or the active profile does not
 * permit `cursor_vm_status`.
 */
export interface TerminalStatusProbe { status?: (agentId: string) => Promise<string | undefined> }

export function registerTerminalTools(server: McpServer, policy: Policy, apiKey = '',
  supplied?: Pick<TerminalService, 'handle' | 'close' | 'markDelivered'>, scope?: Pick<AgentScope, 'assert'> & Partial<Pick<AgentScope, 'assertManagedRead'>>,
  probe?: TerminalStatusProbe, fetcher: typeof fetch = fetch): string[] {
  const config = policy.vm;
  if (!config) return [];
  const executeEnabled = policy.terminal?.executeEnabled === true;
  // Transfers need both the file grant and execution: they run commands on the VM.
  const filesEnabled = config.files.enabled && executeEnabled;
  const targets = new TerminalTargets(agentId => {
    const connector = new CursorTerminalConnector(apiKey, agentId);
    return { terminal: (supplied ?? new TerminalService(agentId, connector)) as TerminalService,
      sessions: new TerminalSessions(connector) };
  }, config.targets === 'profile' ? config.maxTargets : 1);
  const onclose = server.server.onclose;
  server.server.onclose = () => { targets.close(); onclose?.(); };
  const names: string[] = [];
  const profile = activeProfile(policy);
  const direct = profile?.experimental?.directDownloads;
  const id = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);
  const sessionId = z.string().uuid();
  // Execute under profile admission gets the admission slice on top of the usual foreground budget.
  const foregroundMs = (operation: string) => operation === 'execute' && config.targets === 'profile' ? ADMISSION_MS + FOREGROUND_MS : FOREGROUND_MS;
  const invoke = async (operation: string, args: Record<string, unknown> = {}) => render(await collect(operation, args));
  const collect = async (operation: string, args: Record<string, unknown> = {}) => {
    // Discovery admission has its own 30s slice before wake's precheck/submission/readiness phases.
    const budget = requestScope(operation === 'wake' ? 95000 + Number(args.waitMs ?? 30000) : foregroundMs(operation));
    let pending: ReturnType<typeof invokeBounded> | undefined;
    try { return await withWaitScope(budget, () => within(budget, () => {
      pending = invokeBounded(operation, args);
      return pending;
    })); }
    catch (error) {
      if (!(error instanceof WaitStoppedError) || !pending) throw error;
      const finalization = createWaitScope({ timeoutMs: 5000 });
      try { return await independently(() => within(finalization, () => pending!)); }
      finally { finalization.dispose(); }
    }
    finally { budget.dispose(); }
  };
  /** Target resolution shared by every operation. */
  const admit = async (operation: string, args: Record<string, unknown>, signal?: AbortSignal):
    Promise<{ agentId: string } | { refusal: Record<string, unknown> }> => {
    const agentId = typeof args.agentId === 'string' ? args.agentId : config.agentId;
    if (!agentId) return { refusal: { status: 'agent_required' } };
    if (config.targets !== 'profile' && agentId !== config.agentId) return { refusal: { status: 'target_mismatch', agentId } };
    if (config.targets === 'profile' && !scope) return { refusal: { status: 'scope_unavailable', agentId } };
    // Recheck discovery/new work. Owned handles stay usable for output, input and
    // cleanup during an account-API outage; the registry cannot admit them.
    const directGet = operation === 'get_file' && args.transport === 'direct';
    if (directGet && (!direct || !scope?.assertManagedRead)) return { refusal: { status: 'direct_unavailable', agentId } };
    if (directGet || (config.targets === 'profile' && ['status', 'wake', 'session_list', 'execute', 'session_create', 'put_file', 'get_file'].includes(operation))) {
      const admission = requestScope(ADMISSION_MS);
      try { await withWaitScope(admission, () => within(admission, () => directGet
        ? scope!.assertManagedRead!(agentId, admission.signal) : scope!.assert(agentId, { signal: admission.signal }))); }
      catch (error) {
        if (!(error instanceof WaitStoppedError)) throw error;
        // Nothing has been submitted when admission itself runs out.
        return { refusal: { status: error.reason === 'deadline' ? 'deadline' : 'request_cancelled', agentId,
          ...(operation === 'execute' ? { commandOutcome: 'not_submitted' } : {}) } };
      } finally { admission.dispose(); }
    }
    return { agentId };
  };
  // A hint that names tools this profile hides would send the caller nowhere.
  const artifactsReachable = isToolAllowed(profile, 'cursor_list_artifacts', true) && isToolAllowed(profile, 'cursor_get_artifact_url', true);
  /** A transfer runs many internal commands, so it has its own ceiling instead of the 45 s foreground budget. */
  const transfer = async (operation: 'put_file' | 'get_file', args: Record<string, unknown>) => {
    if (operation === 'put_file' && args.overwrite === true && !(profile?.allowFileOverwrite ?? policy.deleteEnabled)) {
      const agentId = typeof args.agentId === 'string' ? args.agentId : config.agentId;
      const reason = profile?.allowFileOverwrite === false ? 'overwrite_disabled' : 'overwrite_requires_delete_enabled';
      return render(fitTransferResult({ status: 'refused', operation, reason,
        ...(typeof args.remotePath === 'string' ? { remotePath: args.remotePath } : {}),
        overwrite: true, stepsCompleted: [], ...(agentId ? { agentId } : {}) }, policy.maxResponseBytes));
    }
    const admitted = await admit(operation, args, currentRequestSignal());
    if ('refusal' in admitted) return render(admitted.refusal);
    const settings = await resolveFileSettings(policy);
    const budget = requestScope(settings.timeoutMs);
    const progress = currentRequestProgress();
    try {
      const result = await targets.withTerminal(admitted.agentId, async terminal => {
        const runner = terminal.transferRunner(budget);
        const env = { runner, scope: budget, agentId: admitted.agentId, progress: (message: string) => progress?.report(message, 1000) };
        try {
          return await (operation === 'put_file'
            ? putFile(env, { settings, localPath: String(args.localPath), overwrite: args.overwrite === true,
              ...(typeof args.remotePath === 'string' ? { remotePath: args.remotePath } : {}) })
            : getFile(env, { settings, remotePath: String(args.remotePath),
              ...(args.transport === 'direct' && direct && {
                directRead: directReader(apiKey, fetcher, admitted.agentId, direct.commit, budget),
              }),
              ...(typeof args.localPath === 'string' ? { localPath: args.localPath } : {}) }));
        } finally { runner.release(); }
      });
      const hint = operation === 'get_file' && artifactsReachable && result.status === 'refused' && 'reason' in result && typeof result.reason === 'string' ? GET_FILE_HINTS[result.reason] : undefined;
      return render(fitTransferResult({ ...result, agentId: admitted.agentId, ...(hint ? { hint } : {}) }, policy.maxResponseBytes));
    } finally { budget.dispose(); }
  };
  const invokeBounded = async (operation: string, args: Record<string, unknown>) => {
    const started = performance.now();
    const signal = currentRequestSignal();
    let raw: Record<string, unknown>;
    if (operation === 'status' && args.overview === true) {
      const offset = Number(args.targetOffset ?? 0);
      let limit = Number(args.targetLimit ?? 10);
      raw = targets.overview(offset, limit);
      while (limit > 1 && terminalCost(raw) > policy.maxResponseBytes) {
        raw = targets.overview(offset, --limit);
      }
      if (terminalCost(raw) > policy.maxResponseBytes) {
        raw = { status: 'response_budget_too_small' };
      }
    } else {
      const admitted = await admit(operation, args, signal);
      raw = 'refusal' in admitted ? admitted.refusal : await targets.handle(admitted.agentId, operation, args, signal);
    }
    // Admission exceptions retain the shared error path. Timed terminal results
    // include successful admission, but exclude MCP transport and client time.
    if (operation === 'wake' || (operation === 'status' && args.overview !== true))
      raw.serverElapsedMs = Math.round(performance.now() - started);
    // The hint joins the result before paging so the fit charges its bytes; added
    // afterwards it could push the envelope past the budget and truncate output the
    // returned cursor has already skipped past.
    const paged = raw.outputReadFailed === true ? { ...raw, hint: STREAM_LOSS_HINT } : raw;
    let result = fitTerminalPage(paged, policy.maxResponseBytes);
    // The hint is optional; dropping it keeps a paging cursor advancing when the metadata alone just fits.
    if (result.status === 'response_budget_too_small' && paged !== raw) result = fitTerminalPage(raw, policy.maxResponseBytes);
    // Delivered pages decide when a finished result may be released as the session fills.
    if (result.status === 'command' && typeof result.agentId === 'string' && typeof result.commandId === 'string' &&
      typeof result.outputOffset === 'number' && typeof result.outputNextOffset === 'number' && typeof result.outputLength === 'number')
      targets.markDelivered(result.agentId, result.commandId, result.outputOffset, result.outputNextOffset, result.outputLength);
    return result;
  };
  const render = (result: Record<string, unknown>) =>
    ok({ source: 'Cursor direct VM terminal', text: terminalText(result), structured: result, policy });
  const add = (operation: string, description: string, schema: z.ZodRawShape,
    annotations: typeof READ | typeof CANCEL | typeof DESTRUCTIVE | typeof REVERSIBLE | typeof LOCAL_WRITE | typeof CREATE,
    handler: (args: Record<string, unknown>) => Promise<ReturnType<typeof render>> = args => invoke(operation, args)) => {
    if (!annotations.readOnlyHint && !executeEnabled) return;
    if (operation.endsWith('_file') && !filesEnabled) return;
    const vmTool = VM_OPERATIONS.has(operation);
    const name = `${vmTool ? 'cursor_vm' : 'cursor_terminal'}_${operation}`;
    if (defineTool(server, policy, profile, { name, ...(operation === 'wake' || operation.endsWith('_file') ? { waitBudgetMs: null } : { waitBudgetMs: foregroundMs(operation) }), config: { title: `Cursor Cloud: ${vmTool ? 'VM' : 'VM terminal'} ${operation.replaceAll('_', ' ')}`, description, inputSchema: { agentId: z.string().max(128).regex(/^bc-[A-Za-z0-9-]+$/).optional(), ...schema }, annotations },
      ...(annotations.destructiveHint && { destructiveClass: 'shell' }), handler })) names.push(name);
  };
  add('status', 'Check VM availability and get its command sessionId and machineFingerprint (opaque); does not intentionally request a wake. agentId defaults to the configured target. overview lists retained targets; follow targetNextOffset.', { overview: z.boolean().default(false), targetOffset: z.number().int().min(0).max(128).default(0), targetLimit: z.number().int().min(1).max(128).default(10) }, READ);
  add('wake', 'Explicitly request VM wake once if discovery succeeds but its gateway is unavailable. Restores a dropped terminal connection, and may resume a suspended VM; if cursor_vm_status still reports gateway_unavailable afterwards, an agent run resumes it. No agent prompt or command replay. wakeOutcome is acknowledgement, not readiness; unknown must not be automatically retried. waitMs bounds readiness checks after submission (0 skips); precheck up to 30s, each HTTP request up to 10s.',
    { waitMs: z.number().int().min(0).max(60000).default(30000) }, CANCEL);
  add('execute', 'Run Bash once in the selected Cursor Cloud Agent VM\'s /tmp, not the caller\'s local checkout. Use the cursor_vm_status sessionId and a unique commandId; poll read. Identical requests deduplicate. waitMs (default 0, max 10000) returns early on output or exit; untilExit=true ignores output and returns only on exit or when waitMs runs out. expectedMachineFingerprint (from cursor_vm_status) refuses with reason machine_mismatch, commandOutcome not_submitted, if the VM was replaced. Never retry uncertain execution under a new ID. command must be at most 16384 UTF-8 bytes; a schema or argument rejection means this request submitted nothing. Combined PTY output; startup profiles disabled. For jobs exceeding timeoutMs or needing recoverable results after MCP restart, use caller-owned detached tmux with output and the workload\'s exit status in VM files, polled by short commands.',
    // The service returns structured size-limit rejections.
    { sessionId, commandId: id, command: z.string().min(1).refine(value => !value.includes('\0'), 'command must not contain NUL'),
      timeoutMs: z.number().int().min(1).max(300000).default(30000), waitMs: z.number().int().min(0).max(MAX_TERMINAL_WAIT_MS).default(0),
      untilExit: z.boolean().default(false),
      expectedMachineFingerprint: z.string().regex(/^[0-9a-f]{16}$/).optional() }, DESTRUCTIVE);
  add('read', 'Read retained Cloud Agent VM command output. Follow outputNextOffset (Unicode code points). Request up to 16384 code points per page (default 2000); the response byte budget may return fewer. Retains the first 16 KiB and last 48 KiB; outputGapStart and outputGapLength mark evicted code points (outputTruncated), and a read inside the gap resumes after it with outputGap set. waitMs (default 0, max 40000) returns early on output past outputOffset or when the command stops; untilExit=true ignores output and returns only when the command stops or waitMs runs out; cancelling the wait leaves it running. outputComplete means process exit observed, not lossless output. not_retained never proves non-execution. result_released means the output is no longer retained; commandOutcome gives how it ended, and the ID is never run again.',
    { sessionId, commandId: id, outputOffset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0), outputLimit: z.number().int().min(1).max(MAX_OUTPUT_CODE_POINTS).default(2000),
      waitMs: z.number().int().min(0).max(MAX_TERMINAL_READ_WAIT_MS).default(0), untilExit: z.boolean().default(false) }, READ);
  add('cancel', 'Terminate an owned command and verify PTY absence on its original machine. Unknown cleanup can be retried; absence does not prove descendant exit. MCP cancellation is separate. forget=true only releases a finished command stuck in cleanup identity_unknown or machine_changed: it makes no remote call, reports remoteOutcome unknown, frees the slot and keeps the ID deduplicated.', { sessionId, commandId: id, forget: z.boolean().default(false) }, CANCEL);
  add('reset', 'Release settled command results and rotate command sessionId. Active or unresolved results carry into the new session. Also releases a file transfer\'s unresolved private command that would otherwise keep blocking (transferReleased: true), locally and with no remote call. Old session IDs fail; interactive terminals are unaffected.', { sessionId }, CANCEL);
  const remotePath = z.string().min(1).max(1024);
  const localPath = z.string().min(1).max(4096);
  add('put_file', 'Upload a local file or folder to the VM. localPath must be under vm.files.uploadRoots and outside secret locations. remotePath defaults to the VM home or vm.files.remoteDir. Verifies SHA-256. Replacing a file requires overwrite=true and profile permission. Folders cannot be replaced.',
    { localPath, remotePath: remotePath.optional(), overwrite: z.boolean().default(false) }, CREATE, args => transfer('put_file', args));
  add('get_file', 'Download a VM file or folder. remotePath is absolute or relative to the VM home or vm.files.remoteDir. localPath defaults to vm.files.downloadDir, inside vm.files.downloadRoots. Never overwrites: a taken name gets " (1)"; the result has the path. Limits: vm.files.maxFileBytes and maxFolder*. For job deliverables prefer artifacts (cursor_list_artifacts): no terminal grant or limit. Use this for logs or telemetry.',
    { remotePath, localPath: localPath.optional(), transport: direct
      ? z.enum(['pty', 'direct']).optional().describe('Default pty. Experimental direct mode streams one file up to 50 MiB after PTY verification. No automatic fallback.')
      : z.literal('pty').optional() }, LOCAL_WRITE, args => transfer('get_file', args));
  const owned = { sessionId, terminalId: z.string().uuid() };
  const sequence = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER - 1);
  const dimensions = { cols: z.number().int().min(2).max(500), rows: z.number().int().min(2).max(300) };
  add('session_list', 'Get this target’s interactive sessionId, nextCreateSequence, and owned terminals. This sessionId differs from the cursor_vm_status one. Four retained terminals per target; close to release slots.', {}, READ);
  add('session_create', 'Create persistent Bash in the selected Cursor Cloud Agent VM\'s /tmp, not the caller\'s local checkout, with session_list sessionId and nextCreateSequence. Latest identical sequence deduplicates; older ones fail. Never retry unknown creation under a new sequence. No command deadline; handles and retained output are lost on MCP restart, while the shell may keep running.',
    { sessionId, sequence, cols: dimensions.cols.default(80), rows: dimensions.rows.default(24) }, DESTRUCTIVE);
  add('session_input', 'Send UTF-8 text/control keys using nextInputSequence; newline submits, Ctrl-C is U+0003, EOF U+0004. Latest identical input deduplicates. inputOutcome is delivery, not execution. Never resend uncertain input under a new sequence. data must be at most 16384 UTF-8 bytes; a schema or argument rejection means this request submitted nothing.',
    { ...owned, sequence, data: z.string().min(1) }, DESTRUCTIVE);
  add('session_resize', 'Resize an owned terminal; may signal its foreground program. Does not submit input.', { ...owned, ...dimensions }, REVERSIBLE);
  const sessionRead = { ...owned, outputOffset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    outputLimit: z.number().int().min(1).max(MAX_OUTPUT_CODE_POINTS).default(2000), waitMs: z.number().int().min(0).max(10000).default(0) };
  add('session_read', 'Read recent 64 KiB with Unicode offsets; request up to 16384 code points per page (default 2000), subject to the response byte budget; follow outputNextOffset. outputGap counts evicted characters; reconnectGapPossible means uncertain continuity. Detached sessions attempt attachment once. waitMs cancellation leaves the shell running.', sessionRead, READ);
  add('session_attach', 'Reattach an owned terminal using its event cursor, then read output with session_read semantics; a detached terminal rediscovers the VM, so it gets fresh gateway credentials after a 401/403. Never replays input. No adoption or recovery across MCP restart.', sessionRead, READ);
  add('session_close', 'Terminate and verify owned PTY absence; retry uncertain cleanup explicitly. forget=true only releases lost/identity-unknown records, reporting remoteOutcome unknown. Healthy terminals cannot be forgotten. MCP shutdown only detaches.', { ...owned, forget: z.boolean().default(false) }, CANCEL);
  if (probe && names.includes('cursor_vm_status')) {
    probe.status = async (agentId: string) => {
      const result = await collect('status', { agentId });
      return typeof result.status === 'string' ? result.status : undefined;
    };
  }
  return names;
}
