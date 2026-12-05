#!/usr/bin/env node
/**
 * Live end-to-end smoke check.
 *
 * Every unit test in this repo mocks fetch, which means they verify our
 * assumptions rather than Cursor's behaviour. Each assumption that has actually
 * broken -- no correlation header, a second cancel returning 409, the stream's
 * status disagreeing with REST -- was found by hand and cannot be caught by a
 * mock that encodes the same belief. This script is the repeatable version of
 * that hand-checking.
 *
 * It is end-to-end on purpose: it spawns the built server over stdio and drives
 * it with a real MCP client, so registration gating, schema validation, and the
 * result envelope are all in the path, not just the HTTP client.
 *
 * Two tiers. The default tier is read-only, costs no quota, and can run as often
 * as you like. The `--write` tier launches one real agent and spends real money,
 * so it is opt-in: run it before shipping, not on every change.
 *
 * A separate `--terminal` mode checks the VM terminal bridge, which depends on
 * unpublished Cursor RPCs. It is not a third level of the tiers above: it runs
 * none of their checks, launches no agent, and never wakes a VM. It needs an
 * existing VM named by the operator.
 *
 * Usage: npm run smoke          read-only checks
 *        npm run smoke:write    read-only checks, then one real launch
 *        npm run smoke:terminal -- --agent bc-...
 *                               terminal status, one command, one shell session
 *
 * Needs CURSOR_API_KEY and a built dist/.
 */

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requestScope, withWaitScope, currentRequestScope } from "../dist/request-context.js";
import { within, sleep } from "../dist/wait.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

/** Tools the dev profile should expose. cursor_delete_agent must NOT be here. */
const EXPECTED_TOOLS = [
  "cursor_whoami",
  "cursor_list_models",
  "cursor_list_repos",
  "cursor_list_agents",
  "cursor_get_agent",
  "cursor_list_runs",
  "cursor_get_run",
  "cursor_wait_run",
  "cursor_get_usage",
  "cursor_list_artifacts",
  "cursor_get_artifact_url",
  "cursor_create_agent",
  "cursor_create_run",
  "cursor_vm_keep_awake",
  "cursor_cancel_run",
  "cursor_archive_agent",
  "cursor_unarchive_agent",
];

/** The repo the write tier launches against. Must be in the policy file. */
const WRITE_REPO = "ebrindley/cursor-mcp";
/** How long to wait for a run to reach a terminal state. */
const RUN_TIMEOUT_MS = 240_000;
const POLL_MS = 5_000;

let passed = 0;
const failures = [];

async function observed(ms, start) {
  const scope = requestScope(ms);
  try { return await withWaitScope(scope, () => within(scope, start)); }
  finally { scope.dispose(); }
}

async function check(name, fn) {
  try {
    const note = await observed(RUN_TIMEOUT_MS, fn);
    passed += 1;
    console.log(`  ok    ${name}${note ? ` -- ${note}` : ""}`);
  } catch (error) {
    failures.push(name);
    console.log(`  FAIL  ${name}`);
    console.log(`        ${error instanceof Error ? error.message : String(error)}`);
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

/** Call a tool and return its structured payload, failing loudly on a tool error. */
async function call(client, name, args = {}, timeoutMs = 45_000) {
  const result = await observed(timeoutMs, () => client.callTool({ name, arguments: args }));
  const text = (result.content ?? []).map((c) => c.text ?? "").join("\n");
  assert(!result.isError, `${name} returned an error: ${text}`);
  // Every result goes through the shared envelope; if this ever stops being
  // true, Cursor-originated text is reaching the model unfenced.
  assert(text.includes("CURSOR_UNTRUSTED"), `${name} result was not fenced`);
  return result.structuredContent ?? {};
}

/** Call a tool expecting failure, and return the error text. */
async function callExpectingError(client, name, args = {}) {
  const result = await observed(45_000, () => client.callTool({ name, arguments: args }));
  const text = (result.content ?? []).map((c) => c.text ?? "").join("\n");
  assert(result.isError === true, `${name} succeeded when it should have failed`);
  return text;
}

/** Poll a run until it reports terminal, or give up. */
async function waitForTerminal(client, agentId, runId) {
  return observed(RUN_TIMEOUT_MS, async () => {
    const scope = currentRequestScope();
    for (;;) {
      const run = await call(client, "cursor_get_run", { agentId, runId });
      if (run.terminal === true) return run;
      await sleep(scope, POLL_MS);
    }
  });
}

/**
 * Write-path checks.
 *
 * One agent, two runs. The first is left to finish so we see a real result come
 * back. The second receives a cancellation request. A successful response does
 * not establish that the run has stopped, so the check waits for a terminal
 * state before verifying that another cancellation is rejected.
 *
 * The agent is archived at the end so repeated runs do not pile up in the list.
 */
async function writeTier(client) {
  console.log("\nwrite paths (spending real quota)");

  let agentId;
  let firstRunId;

  await check("cursor_create_agent launches a run", async () => {
    const created = await call(client, "cursor_create_agent", {
      repo: WRITE_REPO,
      name: "cursor-mcp smoke (write tier)",
      prompt:
        "Write a file named smoke.txt into the workspace artifacts directory " +
        "at /opt/cursor/artifacts. Its entire contents must be the single " +
        "line: artifact smoke test\n\n" +
        "Do not write it inside the git repository, do not modify any " +
        "repository files, and do not open a pull request. Reply with the " +
        "absolute path you wrote.",
    });
    assert(typeof created.agentId === "string", "no agentId returned");
    assert(typeof created.runId === "string", "no runId returned");
    agentId = created.agentId;
    firstRunId = created.runId;
    return `${agentId} run=${firstRunId} status=${created.status}`;
  });

  await check("the run finishes and returns a result", async () => {
    const run = await waitForTerminal(client, agentId, firstRunId);
    assert(run.status === "FINISHED", `ended ${run.status}, not FINISHED`);
    // The reply itself travels only in the fenced text block; the structured
    // result carries its size.
    assert(
      typeof run.resultBytes === "number" && run.resultBytes > 0,
      "finished with no result text",
    );
    return `${run.status} in ${run.durationMs}ms`;
  });

  await check("the artifact the run wrote is listed", async () => {
    const listed = await call(client, "cursor_list_artifacts", { agentId });
    const items = listed.artifacts ?? [];
    // Paths are relative to the workspace artifacts directory and keep the
    // `artifacts/` prefix. A file written to a directory called `artifacts` in
    // the repository does not appear here at all; that was tried and returned
    // an empty list.
    const smoke = items.find((a) => a.path === "artifacts/smoke.txt");
    assert(smoke !== undefined, `not listed; got ${JSON.stringify(items)}`);
    return `${smoke.path} ${smoke.sizeBytes} bytes`;
  });

  await check("the presigned URL downloads the exact bytes", async () => {
    const minted = await call(client, "cursor_get_artifact_url", {
      agentId,
      path: "artifacts/smoke.txt",
    });
    assert(typeof minted.url === "string", "no url returned");
    // The server deliberately does not fetch this itself: its HTTP client
    // refuses any off-origin request so the Authorization header cannot follow
    // an API-supplied URL elsewhere. Downloading is the caller's job, which is
    // what this check stands in for.
    const res = await observed(45_000, () => fetch(minted.url));
    assert(res.status === 200, `download returned ${res.status}`);
    const body = await observed(45_000, () => res.text());
    assert(
      body === "artifact smoke test\n",
      `unexpected contents: ${JSON.stringify(body)}`,
    );
    return `200, ${Buffer.byteLength(body)} bytes, expires ${minted.expiresAt ?? "(unstated)"}`;
  });

  let secondRunId;

  await check("cursor_create_run adds a follow-up run", async () => {
    const created = await call(client, "cursor_create_run", {
      agentId,
      prompt:
        "Read every file under src/ and src/tools/ and summarise each one in a " +
        "paragraph. Do not modify anything.",
    });
    assert(typeof created.runId === "string", "no runId returned");
    secondRunId = created.runId;
    return `run=${secondRunId} status=${created.status}`;
  });

  await check("cursor_cancel_run returns before the run has stopped", async () => {
    await call(client, "cursor_cancel_run", { agentId, runId: secondRunId });
    // Cancel is asynchronous. Reading straight back usually still shows a
    // non-terminal state, which is why nothing should treat a 200 here as
    // "stopped". Reported rather than asserted, since it is a race we do not
    // control and losing it is not a failure.
    const run = await call(client, "cursor_get_run", { agentId, runId: secondRunId });
    return run.terminal === true
      ? `already terminal (${run.status}), race lost`
      : `still ${run.status} after a 200, as expected`;
  });

  await check("the cancelled run reaches a terminal state", async () => {
    const run = await waitForTerminal(client, agentId, secondRunId);
    // Not asserted as CANCELLED. A cancel that returns 200 does not guarantee
    // the run stops: one observed run took the 200 and reached FINISHED
    // anyway. Reaching terminal is the invariant; which terminal state it is
    // depends on a race we do not control.
    assert(run.terminal === true, "never reached a terminal state");
    return run.status === "CANCELLED"
      ? "CANCELLED"
      : `${run.status} -- the cancel did not take, which is allowed`;
  });

  await check("a second cancel fails instead of being a no-op", async () => {
    const text = await callExpectingError(client, "cursor_cancel_run", {
      agentId,
      runId: secondRunId,
    });
    // The exact reason matters. Any error would pass a weaker check, including
    // an outage, and this is the specific behaviour the annotation depends on.
    assert(
      text.includes("run_not_cancellable") || text.includes("409"),
      `unexpected failure: ${text}`,
    );
    return "409 run_not_cancellable";
  });

  await check("archive then unarchive round-trips", async () => {
    await call(client, "cursor_archive_agent", { agentId });
    const archived = await call(client, "cursor_get_agent", { agentId });
    assert(archived.status === "ARCHIVED", `archive left it ${archived.status}`);

    await call(client, "cursor_unarchive_agent", { agentId });
    const active = await call(client, "cursor_get_agent", { agentId });
    assert(active.status !== "ARCHIVED", `unarchive left it ${active.status}`);
    assert(active.followUp === "accepted", `unarchive follow-up is ${active.followUp}`);
    return `IDLE/ACTIVE -> ARCHIVED -> ${active.status}`;
  });

  await check("cleans up after itself", async () => {
    await call(client, "cursor_archive_agent", { agentId });
    const final = await call(client, "cursor_get_agent", { agentId });
    assert(final.status === "ARCHIVED", `cleanup left it ${final.status}`);
    return `${agentId} archived`;
  });

  await check("reports what the run cost", async () => {
    const usage = await call(client, "cursor_get_usage", { agentId });
    assert(typeof usage.totalTokens === "number", "no totalTokens");
    return `${usage.totalTokens} tokens, charged=${usage.chargedCents ?? "absent"}`;
  });
}

/** Every tool the terminal tier's temporary policy exposes, and nothing else. */
const TERMINAL_TOOLS = [
  "cursor_vm_status",
  "cursor_terminal_execute",
  "cursor_terminal_read",
  "cursor_terminal_cancel",
  "cursor_terminal_session_list",
  "cursor_terminal_session_create",
  "cursor_terminal_session_input",
  "cursor_terminal_session_read",
  "cursor_terminal_session_close",
];
/** Terminal handlers bound their own work at 45s; leave the client a margin. */
const TERMINAL_CALL_MS = 60_000;
const TERMINAL_POLL_MS = 1_000;
/** Command cleanup values that mean the server confirmed no remote process. */
const TERMINAL_CLEANUP_CONFIRMED = new Set(["process_exited", "process_not_listed", "not_created"]);
const TERMINAL_STEP_MS = 120_000;

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function optionValue(name) {
  const args = process.argv;
  const index = args.findIndex((arg) => arg === name || arg.startsWith(`${name}=`));
  if (index < 0) return undefined;
  const arg = args[index];
  return arg.includes("=") ? arg.slice(name.length + 1) : args[index + 1];
}

/**
 * The policy the terminal tier runs under, written to a private temp file so the
 * operator's own policy is neither read nor widened. The target is pinned: any
 * other agentId is refused by the server. Execute, session create and session
 * input are destructive tools, so they need deleteEnabled; the profile lists
 * only terminal tools, so nothing that deletes, launches or wakes is reachable.
 */
function terminalPolicy(agentId) {
  return {
    vm: { agentId },
    terminal: { executeEnabled: true },
    deleteEnabled: true,
    defaultProfile: "terminal-smoke",
    profiles: { "terminal-smoke": { tools: TERMINAL_TOOLS } },
  };
}

/**
 * Terminal tier: status, one disposable command, one interactive shell.
 *
 * It runs `printf` and `echo` in /tmp and closes the shell it opened. It makes
 * no agent run and no wake request, so a suspended VM reports its status and the
 * run stops there.
 */
async function terminalMain() {
  const usage = "usage: npm run smoke:terminal -- --agent bc-...";
  const agentId = optionValue("--agent");
  if (!agentId) {
    console.error(`--agent is required: the terminal tier only runs against a VM you name.\n${usage}`);
    process.exit(2);
  }
  if (!/^bc-[A-Za-z0-9-]+$/.test(agentId) || agentId.length > 128) {
    console.error(`"${agentId}" is not an agent ID (expected bc-...).\n${usage}`);
    process.exit(2);
  }
  if (process.argv.includes("--write")) {
    console.error("--terminal does not combine with --write; they are separate checks.");
    process.exit(2);
  }
  if (!process.env.CURSOR_API_KEY) {
    console.error("CURSOR_API_KEY is not set.");
    process.exit(2);
  }

  const results = [];
  let aborted = false;

  // A signal stops the run at the next poll and lets the cleanup steps run while
  // the server still holds the VM handles; a second signal quits immediately.
  let signals = 0;
  const onSignal = (name) => {
    signals += 1;
    if (signals > 1) process.exit(130);
    console.log(`\n${name} received; cleaning up (signal again to quit now)`);
  };
  const onInt = () => onSignal("SIGINT");
  const onTerm = () => onSignal("SIGTERM");
  process.on("SIGINT", onInt);
  process.on("SIGTERM", onTerm);
  const stopIfInterrupted = () => assert(signals === 0, "interrupted");

  /** One step: PASS or FAIL with timing. A failure skips later steps, except `always` ones. */
  async function step(name, fn, { always = false } = {}) {
    if ((aborted || signals > 0) && !always) {
      results.push({ name, state: "skip" });
      console.log(`  SKIP  ${name}`);
      return false;
    }
    const started = performance.now();
    try {
      const note = await observed(TERMINAL_STEP_MS, fn);
      const ms = Math.round(performance.now() - started);
      results.push({ name, state: "pass" });
      console.log(`  PASS  ${name} (${ms}ms)${note ? ` -- ${note}` : ""}`);
      return true;
    } catch (error) {
      const ms = Math.round(performance.now() - started);
      aborted = true;
      results.push({ name, state: "fail" });
      console.log(`  FAIL  ${name} (${ms}ms)`);
      console.log(`        ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  /** A not-ready result is data, not a tool error; say why in one line. */
  const describe = (r) =>
    [r.status, r.reason, r.failedOperation, r.httpStatus]
      .filter((v) => v !== undefined && v !== null)
      .join(" ");

  let client;
  let dir;
  try {
    dir = await mkdtemp(join(tmpdir(), "cursor-mcp-smoke-terminal-"));
    const policyFile = join(dir, "policy.json");
    await writeFile(policyFile, JSON.stringify(terminalPolicy(agentId), null, 2), { mode: 0o600 });

    const transport = new StdioClientTransport({
      command: process.execPath,
      // A terminal Ctrl-C reaches the server too. It ignores SIGINT so it is still
      // there to confirm cleanup; it exits when this process closes its stdin.
      args: ["--import", "data:text/javascript,process.on('SIGINT',()=>{})", "dist/bin.js"],
      // The real environment supplies the key; the temporary policy replaces the
      // operator's, so this tier's authority is exactly what terminalPolicy grants.
      env: { ...process.env, CURSOR_MCP_POLICY: policyFile },
      stderr: "inherit",
    });
    client = new Client({ name: "cursor-mcp-smoke-terminal", version: "0" });
    await observed(45_000, () => client.connect(transport));

    console.log(`\nterminal smoke against ${agentId} (no wake, no agent run)`);

    let commandSessionId;
    let commandId;
    let shell;

    await step("registers only the terminal tools", async () => {
      const { tools } = await observed(45_000, () => client.listTools());
      const names = tools.map((t) => t.name).sort();
      const expected = [...TERMINAL_TOOLS].sort();
      const missing = expected.filter((t) => !names.includes(t));
      const extra = names.filter((t) => !expected.includes(t));
      assert(missing.length === 0, `missing: ${missing.join(", ")}`);
      assert(extra.length === 0, `unexpected (wake or run tools must not be present): ${extra.join(", ")}`);
      return `${names.length} tools`;
    });

    await step("status reports ready", async () => {
      const r = await call(client, "cursor_vm_status", { agentId }, TERMINAL_CALL_MS);
      assert(
        r.status === "ready",
        `status was ${describe(r)}; a suspended VM needs a wake or an agent run, which this tier never sends`,
      );
      assert(typeof r.sessionId === "string", "no command sessionId");
      commandSessionId = r.sessionId;
      return `${r.transport ?? "direct"}, ${r.serverElapsedMs}ms server-side`;
    });

    await step("execute starts printf smoke-ok", async () => {
      commandId = `smoke-${randomBytes(6).toString("hex")}`;
      const r = await call(client, "cursor_terminal_execute", {
        agentId,
        sessionId: commandSessionId,
        commandId,
        command: "printf smoke-ok",
        timeoutMs: 30_000,
      }, TERMINAL_CALL_MS);
      // Execute returns promptly: a healthy VM answers with the `starting`
      // snapshot, whose commandOutcome is still `not_submitted`. Only the read
      // below can say whether the command ran.
      assert(r.status === "command", `execute returned ${describe(r)}`);
      return `${commandId} state=${r.state} outcome=${r.commandOutcome}`;
    });

    await step("read reaches finished with output and exit code 0", async () => {
      const deadline = performance.now() + 45_000;
      for (;;) {
        const r = await call(client, "cursor_terminal_read", {
          agentId,
          sessionId: commandSessionId,
          commandId,
          outputOffset: 0,
          outputLimit: 2000,
        }, TERMINAL_CALL_MS);
        assert(r.status === "command", `read returned ${describe(r)}`);
        if (r.state === "finished") {
          assert(r.executionEnded === true, "finished without an observed exit");
          assert(r.exitCode === 0, `exitCode=${r.exitCode} signal=${r.signal} reason=${r.reason}`);
          assert(
            typeof r.output === "string" && r.output.includes("smoke-ok"),
            `output did not contain smoke-ok: ${JSON.stringify(r.output)}`,
          );
          return `exit 0, output ${JSON.stringify(r.output)}`;
        }
        assert(performance.now() < deadline, `still ${r.state} (${r.commandOutcome}) after 45s`);
        stopIfInterrupted();
        await pause(TERMINAL_POLL_MS);
      }
    });

    await step("session_list returns an interactive sessionId", async () => {
      const r = await call(client, "cursor_terminal_session_list", { agentId }, TERMINAL_CALL_MS);
      assert(r.status === "ready", `session_list returned ${describe(r)}`);
      assert(typeof r.sessionId === "string", "no interactive sessionId");
      assert(Number.isInteger(r.nextCreateSequence), "no nextCreateSequence");
      shell = { sessionId: r.sessionId, createSequence: r.nextCreateSequence };
      return `${(r.terminals ?? []).length} retained, nextCreateSequence=${r.nextCreateSequence}`;
    });

    await step("session_create opens a shell", async () => {
      shell.createAttempted = true;
      const r = await call(client, "cursor_terminal_session_create", {
        agentId,
        sessionId: shell.sessionId,
        sequence: shell.createSequence,
      }, TERMINAL_CALL_MS);
      // A slow or failed create can still return a snapshot that names the shell.
      // Record it before judging the result so cleanup can close it.
      if (typeof r.terminalId === "string") shell.terminalId = r.terminalId;
      assert(r.status === "terminal_session", `session_create returned ${describe(r)}`);
      assert(typeof r.terminalId === "string", "no terminalId");
      shell.inputSequence = r.nextInputSequence;
      assert(
        ["attaching", "attached"].includes(r.state),
        `shell state is ${r.state} (${r.reason}, creationOutcome=${r.creationOutcome})`,
      );
      return `${r.terminalId} state=${r.state}`;
    });

    await step("session_input submits a command", async () => {
      // The shell echoes what is typed, so the source must not contain the output
      // it expects: $((6*7)) shows as 42 only once the shell has run the command.
      const r = await call(client, "cursor_terminal_session_input", {
        agentId,
        sessionId: shell.sessionId,
        terminalId: shell.terminalId,
        sequence: shell.inputSequence,
        data: "echo smoke-session-$((6*7))\n",
      }, TERMINAL_CALL_MS);
      assert(r.status === "input_result", `session_input returned ${describe(r)}`);
      assert(r.inputOutcome === "submitted", `inputOutcome=${r.inputOutcome}`);
      shell.inputSequence = r.nextInputSequence;
      return `nextInputSequence=${r.nextInputSequence}`;
    });

    await step("session_read shows the command's output", async () => {
      const deadline = performance.now() + 30_000;
      let text = "";
      let offset;
      for (;;) {
        const r = await call(client, "cursor_terminal_session_read", {
          agentId,
          sessionId: shell.sessionId,
          terminalId: shell.terminalId,
          ...(offset === undefined ? {} : { outputOffset: offset }),
          waitMs: 5_000,
        }, TERMINAL_CALL_MS);
        assert(r.status === "terminal_session", `session_read returned ${describe(r)}`);
        text += r.output ?? "";
        offset = r.outputNextOffset;
        if (text.includes("smoke-session-42")) return `found after ${text.length} chars`;
        assert(!["exited", "lost", "unknown", "closing"].includes(r.state), `shell state is ${r.state}`);
        assert(performance.now() < deadline, `no smoke-session-42 in ${JSON.stringify(text)}`);
        stopIfInterrupted();
      }
    });

    // Cleanup runs after a failure too, and stays connected until the server has
    // confirmed the remote process is gone: closing the client first would leave
    // the shell or command running with nothing left to clean it up. A request
    // that returns while termination is still pending is retried for a bounded
    // time, and cleanup that is still unconfirmed is a FAIL.
    const closeShell = async (terminalId) => {
      const deadline = performance.now() + 45_000;
      for (;;) {
        const r = await call(client, "cursor_terminal_session_close", {
          agentId,
          sessionId: shell.sessionId,
          terminalId,
        }, TERMINAL_CALL_MS);
        if (r.status === "closed") return `${terminalId} cleanup=${r.cleanup}`;
        const retryable = r.status === "busy" ||
          (r.status === "terminal_session" && r.cleanup === "termination_unconfirmed" && r.state === "detached");
        assert(
          retryable && performance.now() < deadline,
          `shell ${terminalId} not confirmed closed: ${describe(r)} state=${r.state} cleanup=${r.cleanup}`,
        );
        await pause(TERMINAL_POLL_MS);
      }
    };

    if (shell?.terminalId !== undefined) {
      await step("session_close confirms the shell is gone", () => closeShell(shell.terminalId), { always: true });
    } else if (shell?.createAttempted) {
      // The create outcome was not seen, so ask the server what it holds. It was
      // started for this run alone, so any terminal it lists is ours.
      await step("close any shell the failed create left", async () => {
        const r = await call(client, "cursor_terminal_session_list", { agentId }, TERMINAL_CALL_MS);
        assert(r.status === "ready", `session_list returned ${describe(r)}`);
        const notes = [];
        for (const terminal of r.terminals ?? []) notes.push(await closeShell(terminal.terminalId));
        return notes.length === 0 ? "no shell was retained" : notes.join("; ");
      }, { always: true });
    } else {
      await step("session_close confirms the shell is gone", async () => {});
    }

    if (commandId !== undefined) {
      await step("command cleanup is confirmed", async () => {
        const deadline = performance.now() + 45_000;
        for (;;) {
          const r = await call(client, "cursor_terminal_read", {
            agentId,
            sessionId: commandSessionId,
            commandId,
            outputOffset: 0,
            outputLimit: 1,
          }, TERMINAL_CALL_MS);
          assert(r.status === "command", `read returned ${describe(r)}; cannot confirm the command is gone`);
          if (r.state === "finished" && TERMINAL_CLEANUP_CONFIRMED.has(r.cleanup)) return `cleanup=${r.cleanup}`;
          assert(
            performance.now() < deadline,
            `command cleanup unconfirmed: state=${r.state} cleanup=${r.cleanup}`,
          );
          // Terminate only the command this run started; a command already being
          // cleaned up is left to finish.
          if (r.state !== "cleaning") {
            await call(client, "cursor_terminal_cancel", { agentId, sessionId: commandSessionId, commandId }, TERMINAL_CALL_MS);
          }
          await pause(TERMINAL_POLL_MS);
        }
      }, { always: true });
    }
  } finally {
    process.off("SIGINT", onInt);
    process.off("SIGTERM", onTerm);
    if (client) await observed(5_000, () => client.close()).catch(() => {});
    if (dir) await rm(dir, { recursive: true, force: true });
  }

  const passedCount = results.filter((r) => r.state === "pass").length;
  console.log(`\n${passedCount}/${results.length} terminal steps passed`);
  if (passedCount !== results.length) {
    const bad = results.filter((r) => r.state !== "pass").map((r) => `${r.name} (${r.state})`);
    console.log(`not passed: ${bad.join(", ")}`);
    process.exit(1);
  }
}

async function main() {
  if (process.argv.includes("--terminal")) return terminalMain();
  if (!process.env.CURSOR_API_KEY) {
    console.error("CURSOR_API_KEY is not set.");
    process.exit(2);
  }

  const transport = new StdioClientTransport({
    command: process.execPath,
    // The entrypoint hosts actually launch, not the module behind it.
    args: ["dist/bin.js"],
    // Inherit the real environment: this is meant to exercise the same policy
    // file and key the editor uses, not a synthetic setup.
    env: process.env,
    stderr: "inherit",
  });
  const client = new Client({ name: "cursor-mcp-smoke", version: "0" });
  await observed(45_000, () => client.connect(transport));

  console.log("\nregistration");

  let names = [];
  await check("exposes exactly the expected tools", async () => {
    const { tools } = await observed(45_000, () => client.listTools());
    names = tools.map((t) => t.name).sort();
    const missing = EXPECTED_TOOLS.filter((t) => !names.includes(t));
    const extra = names.filter((t) => !EXPECTED_TOOLS.includes(t));
    assert(missing.length === 0, `missing: ${missing.join(", ")}`);
    assert(extra.length === 0, `unexpected: ${extra.join(", ")}`);
    return `${names.length} tools`;
  });

  await check("keeps cursor_delete_agent gated behind deleteEnabled", () => {
    assert(
      !names.includes("cursor_delete_agent"),
      "cursor_delete_agent is visible; deleteEnabled is on, or the gate broke",
    );
  });

  await check("gives every tool a one-line description", async () => {
    const { tools } = await observed(45_000, () => client.listTools());
    const sprawling = tools.filter((t) => (t.description ?? "").includes("\n"));
    assert(sprawling.length === 0, `multi-line: ${sprawling.map((t) => t.name).join(", ")}`);
  });

  console.log("\naccount");

  await check("cursor_whoami", async () => {
    const me = await call(client, "cursor_whoami");
    assert(typeof me.userEmail === "string" && me.userEmail.length > 0, "no userEmail");
    return me.userEmail;
  });

  await check("cursor_list_models", async () => {
    const models = await call(client, "cursor_list_models");
    const count = Array.isArray(models.models) ? models.models.length : 0;
    assert(count > 0, "no models returned");
    return `${count} models`;
  });

  await check("cursor_list_repos", async () => {
    const payload = await call(client, "cursor_list_repos");
    assert(Array.isArray(payload.repos), "repos is not an array");
    return `${payload.repos.length} repos`;
  });

  console.log("\nagents and runs");

  let agent;
  await check("cursor_list_agents", async () => {
    // The active profile filters by repository after Cursor pages the global
    // account list. Use a full page so unrelated agents at the front do not
    // make an allowed repository look empty.
    const list = await call(client, "cursor_list_agents", {
      limit: 100,
      includeArchived: false,
    });
    const agents = list.agents ?? [];
    assert(agents.length > 0, "no agents returned");
    agent = agents[0];
    // The tool deliberately trims each item to these fields for the response
    // budget, so this checks the tool's contract. Whether the *API* still
    // returns full objects -- the reason there is no N+1 -- cannot be seen from
    // out here, because the tool would hide the difference either way.
    assert(typeof agent.id === "string", "list item has no id");
    assert(typeof agent.status === "string", "list item has no status");
    return `${agents.length} agents, first=${agent.id}`;
  });

  await check("includeArchived:false excludes archived agents", async () => {
    // Comparing list lengths proves nothing when both sides just hit the
    // limit. Checking the statuses is the actual invariant.
    const active = await call(client, "cursor_list_agents", {
      limit: 100,
      includeArchived: false,
    });
    const agents = active.agents ?? [];
    assert(agents.length > 0, "no un-archived agents returned");
    const archived = agents.filter((a) => a.status === "ARCHIVED");
    assert(archived.length === 0, `${archived.length} archived agents leaked through`);
    return `${agents.length} agents, none archived`;
  });

  await check("cursor_get_agent agrees with the listing", async () => {
    const one = await call(client, "cursor_get_agent", { agentId: agent.id });
    assert(one.id === agent.id, `asked for ${agent.id}, got ${one.id}`);
    // Agent status is an open string (observed ACTIVE, IDLE, ARCHIVED) and
    // never reflects run execution. Agreement with the fresh list is the
    // invariant; pinning the observed enum would make this live check stale.
    assert(one.status === agent.status, `list said ${agent.status}, get said ${one.status}`);
    return one.status;
  });

  let run;
  await check("cursor_list_runs", async () => {
    const runs = await call(client, "cursor_list_runs", { agentId: agent.id, limit: 5 });
    const items = runs.runs ?? [];
    assert(items.length > 0, "agent has no runs");
    run = items[0];
    return `${items.length} runs, first=${run.id}`;
  });

  await check("cursor_get_run carries the execution state", async () => {
    const one = await call(client, "cursor_get_run", {
      agentId: agent.id,
      runId: run.id,
    });
    assert(typeof one.status === "string", "run has no status");
    assert(typeof one.terminal === "boolean", "run has no terminal flag");
    return `${one.status}${one.terminal ? " (terminal)" : ""}`;
  });

  await check("cursor_get_usage never defaults cost to zero", async () => {
    const usage = await call(client, "cursor_get_usage", { agentId: agent.id });
    assert(typeof usage.totalTokens === "number", "no totalTokens");
    // chargedCents is undocumented, so absent is fine and zero is not, unless
    // it genuinely came back as zero.
    const cents = usage.chargedCents;
    assert(
      cents === undefined || typeof cents === "number",
      `chargedCents is ${typeof cents}`,
    );
    return `${usage.totalTokens} tokens, charged=${cents ?? "absent"}`;
  });

  await check("cursor_list_artifacts", async () => {
    const artifacts = await call(client, "cursor_list_artifacts", {
      agentId: agent.id,
    });
    const items = artifacts.artifacts ?? [];
    return items.length === 0 ? "none (expected)" : `${items.length} artifacts`;
  });

  console.log("\nerror handling");

  await check("surfaces a 404 as a fenced error, not a crash", async () => {
    const result = await observed(45_000, () => client.callTool({
      name: "cursor_get_agent",
      arguments: { agentId: "bc-00000000-0000-0000-0000-000000000000" },
    }));
    assert(result.isError === true, "a missing agent did not error");
    const text = (result.content ?? []).map((c) => c.text ?? "").join("\n");
    assert(text.includes("CURSOR_UNTRUSTED"), "error text was not fenced");
  });

  if (process.argv.includes("--write")) await writeTier(client);

  await observed(5_000, () => client.close());

  const total = passed + failures.length;
  console.log(`\n${passed}/${total} checks passed`);
  if (failures.length > 0) {
    console.log(`failed: ${failures.join(", ")}`);
    process.exit(1);
  }
}

main().catch((error) => {
  console.error(`\nsmoke run did not finish: ${error instanceof Error ? error.message : error}`);
  process.exit(1);
});
