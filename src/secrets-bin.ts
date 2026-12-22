#!/usr/bin/env node
import { stdin, stderr } from "node:process";
import { activeProfile, loadPolicy } from "./config.js";
import { execute, OperatorError, parseTarget } from "./personal-secrets.js";

const usage = "cursor-mcp-secrets create|rotate|delete --name NAME --repo owner/name [--repo owner/name ...]";
async function main(args: string[]) {
  if (args.length === 1 && args[0] === "--help") return usage;
  if (!stdin.isTTY || !stderr.isTTY) throw new OperatorError("A private interactive terminal is required.");
  const target = parseTarget(args, activeProfile(await loadPolicy(undefined, true)));
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  const wasRaw = stdin.isRaw;
  let pending: ((data: string) => void) | undefined;
  function input(data: string) {
    if (/[\x03\x04]/.test(data)) cancel();
    else pending?.(data);
  }
  function ask(label: string): Promise<string> {
    controller.signal.throwIfAborted();
    stderr.write(label);
    return new Promise<string>((resolve, reject) => {
      const chars: string[] = [];
      const abort = () => reject(new OperatorError("Cancelled before dispatch."));
      controller.signal.addEventListener("abort", abort, { once: true });
      pending = data => {
        for (const char of data) {
          if (char === "\r" || char === "\n") {
            if (/[\r\n]./s.test(data)) return cancel();
            pending = undefined;
            controller.signal.removeEventListener("abort", abort);
            stderr.write("\n");
            resolve(chars.join(""));
            return;
          }
          if (char === "\x7f" || char === "\b") chars.pop();
          else if (/[\x00-\x1f]/.test(char) || chars.length >= 4096) return cancel();
          else chars.push(char);
        }
      };
    });
  }
  try {
    for (const signal of signals) process.on(signal, cancel);
    stdin.setRawMode(true);
    stdin.setEncoding("utf8");
    stdin.on("data", input).on("end", cancel).on("error", cancel);
    const key = await ask("Personal operator API key (hidden): ");
    if (key === process.env.CURSOR_API_KEY?.trim() || key === process.env.GROK_BUILD_API_KEY?.trim()) {
      throw new OperatorError("Use an independent operator key.");
    }
    return await execute(target, key, ask, controller.signal);
  } finally {
    stdin.off("data", input).off("end", cancel).off("error", cancel);
    stdin.pause();
    stdin.setRawMode(wasRaw);
    for (const signal of signals) process.off(signal, cancel);
  }
}

try {
  stderr.write(await main(process.argv.slice(2)) + "\n");
} catch (error) {
  stderr.write("\n" + (error instanceof OperatorError ? error.message : "Check your terminal and active policy.") + "\n");
  process.exitCode = 1;
}
