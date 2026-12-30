import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { describe, expect, it, vi } from "vitest";
import { AgentScope } from "../src/agent-scope.js";
import { CursorClient } from "../src/client.js";
import { activeProfile, type Policy } from "../src/config.js";
import { consumeRunStream, MAX_STREAM_BYTES } from "../src/run-stream.js";
import { registerRunActivityTool } from "../src/tools/run-activity.js";

const stream = (text: string) => new Response(text, { headers: { "content-type": "text/event-stream" } });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const agent = { id: "bc-1", status: "IDLE", url: "https://cursor.com/agents/bc-1", createdAt: "t", updatedAt: "t", repos: [{ url: "https://github.com/O/R" }] };
const run = { id: "run-1", agentId: "bc-1", status: "CANCELLED", createdAt: "t", updatedAt: "t" };
const policy: Policy = { deleteEnabled: false, activationEnabled: false, maxResponseBytes: 1024,
  defaultProfile: "p", profiles: { p: { repos: ["O/R"], tools: ["cursor_tail_run"] } } };
const frame = (id: string, type = "assistant", data = "working") => `id: ${id}\nevent: ${type}\ndata: ${data}\n\n`;

describe("bounded stream consumer", () => {
  it("preserves the request cursor when a resumed stream starts with id-less status", async () => {
    const result = await consumeRunStream(stream("event: status\ndata: ACTIVE\n\n"), new AbortController().signal, 4096, "5");
    expect(result).toMatchObject({ lastEventId: "5", eventsRead: 1, truncated: true });
  });

  it("preserves complete events, reports partial EOF and resumes before the final ID group", async () => {
    const response = stream(frame("1") + frame("2") + "id: 3\ndata: unfinished");
    const result = await consumeRunStream(response, new AbortController().signal, 4096);
    expect(result).toMatchObject({ eventsRead: 2, done: false, truncated: true, lastEventId: "1", stopReason: "eof" });
    expect(result.text).not.toContain("unfinished");
  });

  it("does not skip unread events sharing the last ID when the event budget stops a chunk", async () => {
    const data = frame("1") + Array.from({ length: 205 }, () => frame("2")).join("");
    const result = await consumeRunStream(stream(data), new AbortController().signal, 100_000);
    expect(result).toMatchObject({ eventsRead: 200, lastEventId: "1", truncated: true, stopReason: "event-limit" });
  });

  it("acknowledges a complete 200-event group when the next parsed event starts a different group", async () => {
    const data = frame("2").repeat(200) + frame("3");
    const result = await consumeRunStream(stream(data), new AbortController().signal, 100_000, "1");
    expect(result).toMatchObject({ eventsRead: 200, lastEventId: "2", stopReason: "event-limit", truncated: true });
  });

  it("caps a huge partial line and a huge output event", async () => {
    const partial = await consumeRunStream(stream("data: " + "x".repeat(MAX_STREAM_BYTES + 10)), new AbortController().signal, 256);
    expect(partial).toMatchObject({ bytesRead: MAX_STREAM_BYTES, truncated: true, stopReason: "byte-limit" });
    const large = await consumeRunStream(stream(frame("2", "assistant", "x".repeat(4096))), new AbortController().signal, 256, "1");
    expect(Buffer.byteLength(large.text)).toBeLessThanOrEqual(256);
    expect(large).toMatchObject({ truncated: true, lastEventId: "1" });
  });

  it("recognizes done only as stream completion and does not emit unsafe resume headers", async () => {
    const result = await consumeRunStream(stream(frame("bad\tid", "done", "{}")), new AbortController().signal, 4096);
    expect(result).toMatchObject({ done: true, truncated: false, stopReason: "done" });
    expect(result.lastEventId).toBeUndefined();
  });

  it("cancels a stalled body when its bound expires", async () => {
    const cancelled = vi.fn();
    const response = new Response(new ReadableStream({ cancel: cancelled }));
    const controller = new AbortController();
    const result = consumeRunStream(response, controller.signal, 4096);
    controller.abort();
    expect(await result).toMatchObject({ truncated: true, stopReason: "time-limit" });
    expect(cancelled).toHaveBeenCalledOnce();
  });

  it("returns when reader cancellation itself never settles", async () => {
    const cancel = vi.fn(() => new Promise<void>(() => {}));
    const controller = new AbortController();
    const reading = consumeRunStream(new Response(new ReadableStream({ cancel })), controller.signal, 4096);
    controller.abort();
    expect(await reading).toMatchObject({ truncated: true, stopReason: "time-limit" });
    expect(cancel).toHaveBeenCalledOnce();
  });
});

describe("stream transport", () => {
  it("retains partial activity on the total deadline but rejects actual caller cancellation", async () => {
    for (const callerCancelled of [false, true]) {
      const controller = new AbortController();
      const response = new Response(new ReadableStream<Uint8Array>({
        start(streamController) { streamController.enqueue(new TextEncoder().encode(frame("1") + frame("2"))); },
      }), { headers: { "content-type": "text/event-stream" } });
      const client = new CursorClient({ apiKey: "dummy", fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(response) });
      const result = client.tailRun("/path", { durationMs: 1000, maxBytes: 1024,
        ...(callerCancelled ? { signal: controller.signal } : { deadlineSignal: controller.signal }) });
      const timer = setTimeout(() => controller.abort(), 5);
      try {
        if (callerCancelled) await expect(result).rejects.toThrow("cancelled");
        else expect(await result).toMatchObject({ eventsRead: 2, lastEventId: "1", truncated: true, stopReason: "time-limit" });
      } finally { clearTimeout(timer); }
    }
  });

  it("sends the resume header to the fixed origin and refuses redirects and unsafe paths", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(stream(frame("2", "done", "{}")));
    const client = new CursorClient({ apiKey: "dummy", fetchImpl });
    await client.tailRun("/v1/agents/bc-1/runs/run-1/stream", { durationMs: 100, maxBytes: 1024, lastEventId: "1" });
    expect(String(fetchImpl.mock.calls[0]![0])).toBe("https://api.cursor.com/v1/agents/bc-1/runs/run-1/stream");
    expect(fetchImpl.mock.calls[0]![1]).toMatchObject({ redirect: "error", headers: { "Last-Event-ID": "1", Accept: "text/event-stream" } });
    await expect(client.tailRun("//other.test/path", { durationMs: 100, maxBytes: 1024 })).rejects.toThrow("origin-relative");
    await expect(client.tailRun("/path", { durationMs: 100, maxBytes: 1024, lastEventId: "x\nHeader: injected" })).rejects.toThrow("resume id");
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("rejects non-SSE content without retrying and releases the response", async () => {
    const cancel = vi.fn();
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(new ReadableStream({ cancel }), { headers: { "content-type": "text/html" } }));
    const client = new CursorClient({ apiKey: "dummy", fetchImpl });
    await expect(client.tailRun("/path", { durationMs: 100, maxBytes: 1024 })).rejects.toThrow("text/event-stream");
    expect(fetchImpl).toHaveBeenCalledOnce(); expect(cancel).toHaveBeenCalledOnce();
  });

  it("keeps other agent conflicts and run-stream conflicts generic", async () => {
    for (const [agentWide, code] of [[true, "agent_busy"], [false, "agent_archived"]] as const) {
      const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(
        json({ error: { code, message: "private detail" } }, 409));
      const client = new CursorClient({ apiKey: "dummy", fetchImpl });
      await expect(client.tailRun("/path", { agentWide, durationMs: 100, maxBytes: 1024 }))
        .rejects.toMatchObject({ status: 409, message: `Cursor refused the ${agentWide ? "agent" : "run"} stream request.` });
      expect(fetchImpl).toHaveBeenCalledOnce();
    }
  });

  it("bounds a stalled header request", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => new Promise((_resolve, reject) => {
      init!.signal!.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    }));
    const client = new CursorClient({ apiKey: "dummy", fetchImpl });
    expect(await client.tailRun("/path", { durationMs: 5, maxBytes: 1024 })).toMatchObject({ stopReason: "time-limit", truncated: true });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });
});

async function connect(fetchImpl: typeof fetch, p = policy, exportAvailable = false) {
  const server = new McpServer({ name: "test", version: "1" });
  const cursor = new CursorClient({ apiKey: "dummy", fetchImpl, sleepImpl: async () => {} });
  registerRunActivityTool(server, cursor, p, new AgentScope(cursor, activeProfile(p)), exportAvailable);
  const client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(a), server.connect(b)]);
  return { client, server };
}

describe("cursor_tail_agent", () => {
  const name = "cursor_tail_agent";
  const agentId = agent.id;
  const open = { ...policy, profiles: {}, defaultProfile: undefined };
  const named = (tools: string[]) => ({ ...policy, profiles: { p: { repos: ["O/R"], tools } } });

  it.each([undefined, ["read:*"], ["*"], [name], ["cursor_tail_run"]].map(tools => ({ tools })))(
    "uses the public read grant $tools", async ({ tools }) => {
      const { client, server } = await connect(vi.fn(), tools ? named(tools) : open);
      try {
        const names = (await client.listTools()).tools.map(t => t.name);
        expect(names.includes(name)).toBe(tools?.[0] !== "cursor_tail_run");
      } finally { await client.close(); await server.close(); }
    });

  it("preserves coordinator messages across runs and resumes only this agent", async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json(agent))
      .mockResolvedValueOnce(stream(frame("1", "status", '{"status":"FINISHED"}') +
        frame("2", "assistant", '{"text":"Coordinator reply"}') + frame("3", "status", '{"status":"RUNNING"}')))
      .mockResolvedValueOnce(json(agent))
      .mockResolvedValueOnce(stream(frame("3", "status") + frame("4", "done", "{}")));
    const { client, server } = await connect(fetchImpl, named([name]));
    try {
      const first = await client.callTool({ name, arguments: { agentId } });
      const cursor = { agentId, eventId: "2" };
      expect(first.structuredContent).toMatchObject({ agentCursor: cursor, runAttribution: "unknown",
        statusVerified: false, done: false, excerpt: expect.stringMatching(/CURSOR_UNTRUSTED.*FINISHED.*Coordinator reply.*RUNNING/s) });
      expect(first.structuredContent).not.toHaveProperty("terminal");
      expect(first.structuredContent).not.toHaveProperty("lastEventId");
      expect(Buffer.byteLength(JSON.stringify(first.structuredContent))).toBeLessThanOrEqual(1024);
      expect((await client.callTool({ name, arguments: { agentId: "bc-other", agentCursor: cursor } })).isError).toBe(true);
      expect((await client.callTool({ name, arguments: { agentId, lastEventId: "run-cursor" } })).isError).toBe(true);
      const second = await client.callTool({ name, arguments: { agentId, agentCursor: cursor } });
      expect(second.structuredContent).toMatchObject({ done: true, statusVerified: false });
      expect(fetchImpl.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
        "/v1/agents/bc-1", "/v1/agents/bc-1/stream", "/v1/agents/bc-1", "/v1/agents/bc-1/stream",
      ]);
      expect(new Headers(fetchImpl.mock.calls[3]![1]?.headers).get("Last-Event-ID")).toBe("2");
    } finally { await client.close(); await server.close(); }
  });

  it("explains the fixed event limit when a shared ID prevents agent cursor progress", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(stream(frame("group").repeat(201)));
    const { client, server } = await connect(fetchImpl, { ...open, maxResponseBytes: 32_768 });
    const agentCursor = { agentId, eventId: "before" };
    try {
      const result = await client.callTool({ name, arguments: { agentId, agentCursor } });
      expect(result.structuredContent).toMatchObject({
        stopReason: "event-limit", eventsRead: 200, pagingBlocked: true, agentCursor,
        nextStep: expect.stringMatching(/200.event.*cursor_get_run/i),
      });
      expect(JSON.stringify(result.content)).not.toMatch(/increase.*budget/i);
      expect(fetchImpl).toHaveBeenCalledOnce();
    } finally { await client.close(); await server.close(); }
  });

  it("directs archived agent reads to run history without echoing the upstream message", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(
      json({ error: { code: "agent_archived", message: "private detail" } }, 409));
    const { client, server } = await connect(fetchImpl, open);
    try {
      const result = await client.callTool({ name, arguments: { agentId } });
      expect(result.isError).toBe(true);
      const text = JSON.stringify(result.content);
      expect(text).toMatch(/409.*agent_archived.*cursor_list_runs.*cursor_get_run/);
      expect(text).not.toMatch(/private detail|unarchive/);
      expect(fetchImpl).toHaveBeenCalledOnce();
      expect(fetchImpl.mock.calls[0]![1]?.method).toBe("GET");
    } finally { await client.close(); await server.close(); }
  });

  it.each([410, 429])("reports HTTP %i without resubscribing", async code => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, { status: code, headers: { "Retry-After": "9" } }));
    const { client, server } = await connect(fetchImpl, open);
    try {
      const result = await client.callTool({ name, arguments: { agentId, agentCursor: { agentId, eventId: "old" } } });
      expect(JSON.stringify(result.content)).toContain(code === 410 ? "newest run" : "Retry after 9 seconds");
      expect(fetchImpl).toHaveBeenCalledOnce();
    } finally { await client.close(); await server.close(); }
  });

  it("bounds outstanding reads and releases capacity when readers finish", async () => {
    const held: ReadableStreamDefaultController<Uint8Array>[] = [];
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => new Response(
      new ReadableStream<Uint8Array>({ start(controller) { held.push(controller); } }),
      { headers: { "content-type": "text/event-stream" } }));
    const { client, server } = await connect(fetchImpl, open);
    const read = () => client.callTool({ name, arguments: { agentId } });
    try {
      const pending = Array.from({ length: 50 }, read);
      await vi.waitFor(() => expect(held).toHaveLength(50));
      expect((await read()).isError).toBe(true);
      expect(fetchImpl).toHaveBeenCalledTimes(50);
      for (const body of held) body.close();
      await Promise.all(pending);
      fetchImpl.mockResolvedValueOnce(stream(frame("1", "done", "{}")));
      expect((await read()).isError).not.toBe(true);
    } finally { await client.close(); await server.close(); }
  });
});

describe("structured activity", () => {
  it.each(["cursor_tail_agent", "cursor_tail_run"])("projects only complete metadata on %s", async name => {
    const data = frame("1", "status", '{"status":"RUNNING"}').repeat(8) +
      frame("2", "tool_call", '{"callId":"c1","name":"shell","status":"running","args":{"cmd":"private"}}') +
      frame("3", "tool_call", "malformed") + frame("4", "status", '{"status":"FINISHED"}') + frame("5", "done", "{}");
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(json(agent))
      .mockResolvedValueOnce(stream(data)).mockResolvedValueOnce(json(run));
    const { client, server } = await connect(fetchImpl, { ...policy, maxResponseBytes: 4096,
      profiles: { p: { repos: ["O/R"], tools: [name] } } });
    try {
      const args = { agentId: agent.id, ...(name === "cursor_tail_run" && { runId: run.id }) };
      const result = await client.callTool({ name, arguments: args });
      expect(result.structuredContent).toMatchObject({
        activity: { earlierOmitted: 2, recent: [
          ...Array(6).fill({ type: "status", status: "RUNNING" }),
          { type: "tool_call", callId: "c1", name: "shell", status: "running" },
          { type: "status", status: "FINISHED" },
        ] },
        ...(name === "cursor_tail_run" ? { status: "CANCELLED", statusVerified: true } : { statusVerified: false }),
      });
      expect(result.structuredContent).not.toHaveProperty("activity.recent.6.args");
    } finally { await client.close(); await server.close(); }
  });

  it("withholds metadata for a partially delivered event", async () => {
    const clipped = frame("1", "tool_call", JSON.stringify({ callId: "c", name: "shell", status: "running", args: "x".repeat(900) }));
    const tail = await consumeRunStream(stream(clipped), new AbortController().signal, 256);
    expect(tail.truncated).toBe(true);
    expect(tail.observations).toBeUndefined();
  });
});

describe("cursor_tail_run", () => {
  it("reports observed retention without inventing an expiration time", async () => {
    const response = stream(frame("1", "done", "{}"));
    response.headers.set("X-Cursor-Stream-Retention-Seconds", "86400");
    const { client, server } = await connect(vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json(agent)).mockResolvedValueOnce(response).mockResolvedValueOnce(json(run)));
    try {
      const result = await client.callTool({ name: "cursor_tail_run", arguments: { agentId: "bc-1", runId: "run-1" } });
      expect(result.structuredContent).toMatchObject({ retentionSeconds: 86400 });
      expect(JSON.stringify(result.content)).toContain("Expiry time unknown");
    } finally { await client.close(); await server.close(); }
  });

  it("uses REST status, fences activity and obeys the small output budget", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(json(agent))
      .mockResolvedValueOnce(stream(frame("1", "status", "FINISHED") + frame("2", "done", "{}")))
      .mockResolvedValueOnce(json(run));
    const { client, server } = await connect(fetchImpl);
    try {
      const result = await client.callTool({ name: "cursor_tail_run", arguments: { agentId: "bc-1", runId: "run-1" } });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({ done: true, status: "CANCELLED", terminal: true, statusVerified: true });
      expect(result.structuredContent).not.toHaveProperty("text");
      expect(result.structuredContent).toHaveProperty("excerpt", expect.stringContaining("CURSOR_UNTRUSTED"));
      expect(JSON.stringify(result.content)).toContain("CURSOR_UNTRUSTED");
      expect(JSON.stringify(result.content)).not.toContain("Pass lastEventId back to continue");
    } finally { await client.close(); await server.close(); }
  });

  it("advances past complete groups with a long escaped cursor at 1 KiB", async () => {
    const ids = Array.from({ length: 12 }, (_, n) => '"'.repeat(165) + n);
    const fetchImpl: typeof fetch = async (url, init) => {
      if (String(url).endsWith("/stream")) {
        const last = new Headers(init?.headers).get("Last-Event-ID");
        const remaining = last ? ids.slice(ids.indexOf(last) + 1) : ids;
        return stream(remaining.map(id => frame(id, "assistant", "x".repeat(72))).join("") + frame("end", "done", "{}"));
      }
      return json(String(url).endsWith("/runs/run-1") ? run : agent);
    };
    const { client, server } = await connect(fetchImpl);
    try {
      let lastEventId: string | undefined;
      let done = false;
      for (let n = 0; n <= ids.length && !done; n++) {
        const result = await client.callTool({ name: "cursor_tail_run", arguments: { agentId: "bc-1", runId: "run-1", lastEventId } });
        const data = result.structuredContent as { done: boolean; lastEventId: string; excerpt: string };
        expect(data.lastEventId).toBeTruthy();
        expect(data.lastEventId).not.toBe(lastEventId);
        expect(data.excerpt).not.toContain("[truncated: showing");
        done = data.done;
        lastEventId = data.lastEventId;
      }
      expect(done).toBe(true);
    } finally { await client.close(); await server.close(); }
  });

  it("delivers a 24 KiB plain-text event without replay", async () => {
    const text = "x".repeat(24 * 1024);
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(json(agent))
      .mockResolvedValueOnce(stream(frame("1", "assistant", text) + frame("2", "done", "{}")))
      .mockResolvedValueOnce(json(run));
    const { client, server } = await connect(fetchImpl, { ...policy, maxResponseBytes: 32768 });
    try {
      const result = await client.callTool({ name: "cursor_tail_run", arguments: { agentId: "bc-1", runId: "run-1" } });
      expect(result.structuredContent).toMatchObject({ done: true, truncated: false, lastEventId: "2",
        excerpt: expect.stringContaining(text) });
    } finally { await client.close(); await server.close(); }
  });

  it("advances through quote-heavy activity from a text-only cursor", async () => {
    const events = Array.from({ length: 160 }, (_, i) => frame(String(i + 1), "assistant",
      JSON.stringify({ message: `row-${i + 1}:` + '"'.repeat(160) })));
    const fetchImpl: typeof fetch = async (url, init) => {
      if (String(url).endsWith("/stream")) {
        const last = Number(new Headers(init?.headers).get("Last-Event-ID") ?? 0);
        return stream(events.slice(last).join("") + frame("161", "done", "{}"));
      }
      return json(String(url).endsWith("/runs/run-1") ? run : agent);
    };
    const { client, server } = await connect(fetchImpl, { ...policy, maxResponseBytes: 32768 });
    try {
      let cursor = "0";
      let complete = false;
      for (let page = 0; page < 10 && !complete; page++) {
        const result = await client.callTool({ name: "cursor_tail_run",
          arguments: { agentId: "bc-1", runId: "run-1", lastEventId: cursor } });
        expect(result.isError).toBeFalsy();
        const body = (result.content as { text: string }[])[0]!.text;
        const next = JSON.parse(/^lastEventId=(.+)$/m.exec(body)![1]!) as string;
        expect(Number(next)).toBeGreaterThan(Number(cursor));
        const data = result.structuredContent as { lastEventId: string; excerpt: string; done: boolean };
        expect(data.lastEventId).toBe(next);
        expect(data.excerpt).not.toContain("[truncated: showing");
        complete = data.done;
        cursor = next;
      }
      expect(complete).toBe(true);
    } finally { await client.close(); await server.close(); }
  });

  it.each([
    { start: undefined, exportAvailable: false, status: "FINISHED", offersExport: false },
    { start: "previous", exportAvailable: true, status: "RUNNING", offersExport: false },
    { start: "previous", exportAvailable: true, status: "FINISHED", offersExport: true },
  ])("reports an unpageable first JSON group without skipping it", async test => {
    const data = JSON.stringify({ items: Array.from({ length: 6500 }, () => "x") });
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(json(agent))
      .mockResolvedValueOnce(stream(frame("next", "assistant", data) + frame("done", "done", "{}")))
      .mockResolvedValueOnce(json({ ...run, status: test.status }));
    const { client, server } = await connect(fetchImpl, { ...policy, maxResponseBytes: 32768 }, test.exportAvailable);
    try {
      const result = await client.callTool({ name: "cursor_tail_run", arguments:
        { agentId: "bc-1", runId: "run-1", lastEventId: test.start } });
      const d = result.structuredContent as { lastEventId?: string; nextStep: string };
      expect(result.isError).toBeFalsy();
      expect(d).toMatchObject({ pagingBlocked: true, truncated: true, done: false });
      expect(d.lastEventId).toBe(test.start);
      expect(d.nextStep).toContain("cannot advance");
      expect(d.nextStep.includes("cursor_export_run")).toBe(test.offersExport);
      expect((result.content as { text: string }[])[0]!.text).toContain(d.nextStep);
    } finally { await client.close(); await server.close(); }
  });

  it("refuses scope before opening a stream", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(json({ ...agent, repos: [{ url: "https://github.com/Other/R" }] }));
    const { client, server } = await connect(fetchImpl);
    try {
      const result = await client.callTool({ name: "cursor_tail_run", arguments: { agentId: "bc-1", runId: "run-1" } });
      expect(result.isError).toBe(true); expect(fetchImpl).toHaveBeenCalledOnce();
    } finally { await client.close(); await server.close(); }
  });

  it("surfaces the stream retry delay without reconnecting", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(json(agent))
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": "17" } }));
    const { client, server } = await connect(fetchImpl);
    try {
      const result = await client.callTool({ name: "cursor_tail_run", arguments: { agentId: "bc-1", runId: "run-1" } });
      expect(JSON.stringify(result.content)).toContain("Retry after 17 seconds");
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    } finally { await client.close(); await server.close(); }
  });

  it.each([410, 400])("falls back to REST for stream HTTP %s without reconnecting", async (status) => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(json(agent)).mockResolvedValueOnce(json({}, status)).mockResolvedValueOnce(json(run));
    const { client, server } = await connect(fetchImpl);
    try {
      const result = await client.callTool({ name: "cursor_tail_run", arguments: { agentId: "bc-1", runId: "run-1", lastEventId: "1" } });
      expect(result.structuredContent).toMatchObject({ nextStep: expect.stringContaining(status === 410 ? "Replay expired" : "Omit lastEventId") });
      expect(result.structuredContent).toMatchObject({ stopReason: status === 410 ? "expired" : "resume-rejected", replayRequired: true, status: "CANCELLED", truncated: true });
      expect(fetchImpl).toHaveBeenCalledTimes(3);
    } finally { await client.close(); await server.close(); }
  });

  it("reports unverified status on failed readback instead of trusting stream FINISHED", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(json(agent)).mockResolvedValueOnce(stream(frame("1", "status", "FINISHED") + frame("2", "done", "{}"))).mockResolvedValueOnce(json({}, 403));
    const { client, server } = await connect(fetchImpl);
    try {
      const result = await client.callTool({ name: "cursor_tail_run", arguments: { agentId: "bc-1", runId: "run-1" } });
      expect(result.structuredContent).toMatchObject({ statusVerified: false });
      expect(result.structuredContent).not.toHaveProperty("terminal");
    } finally { await client.close(); await server.close(); }
  });

  it("stops pending activity when the client disconnects without cancelling the cloud run", async () => {
    let opened!: () => void;
    const ready = new Promise<void>((r) => { opened = r; });
    const cancelled = vi.fn();
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(json(agent)).mockImplementationOnce(async () => {
      opened(); return new Response(new ReadableStream({ cancel: cancelled }), { headers: { "content-type": "text/event-stream" } });
    });
    const { client, server } = await connect(fetchImpl);
    const pending = client.callTool({ name: "cursor_tail_run", arguments: { agentId: "bc-1", runId: "run-1", durationMs: 30_000 } }).catch(() => undefined);
    await ready; await client.close(); await server.close(); await pending;
    expect(cancelled).toHaveBeenCalledOnce();
    expect(fetchImpl.mock.calls.every((c) => c[1]?.method === "GET")).toBe(true);
  });
});
