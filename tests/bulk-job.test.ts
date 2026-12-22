/**
 * Bulk archive/unarchive jobs: pacing, scope, backoff, and honest outcomes.
 *
 * Runs against a fake Cursor API under fake timers, so a job that paces itself
 * over minutes finishes in milliseconds and every request carries the virtual
 * time it was sent at.
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentScope } from "../src/agent-scope.js";
import { type BulkJob, BulkJobs, realClock } from "../src/bulk-job.js";
import { CursorClient } from "../src/client.js";
import { activeProfile, BulkSchema, type BulkSettings, type Policy, type Profile } from "../src/config.js";
import { registerBulkTools } from "../src/tools/bulk.js";

const REPO = "https://github.com/ExampleOrg/ExampleRepo";

const policy = (tools: string[], bulk?: Partial<BulkSettings>, deleteEnabled = false): Policy => ({
  deleteEnabled,
  activationEnabled: false,
  defaultProfile: "p",
  maxResponseBytes: 32_768,
  profiles: { p: { repos: ["ExampleOrg/ExampleRepo"], tools } },
  ...(bulk === undefined ? {} : { bulk: BulkSchema.parse(bulk) }),
});

/** A profile that grants every repository and every environment, as the cleanup profile does. */
const accountWide = (profile: Partial<Profile> = {}): Policy => ({
  ...policy(["*"], undefined, true),
  profiles: { p: { repos: ["*"], tools: ["*"], environmentAccess: "account", allowNoRepository: true, ...profile } },
});

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

const record = (id: string, repos: string[] | null = [REPO], extra: Record<string, unknown> = {}) => ({
  id,
  status: "FINISHED",
  url: `https://cursor.com/agents/${id}`,
  createdAt: "t",
  updatedAt: "t",
  ...(repos === null ? {} : { repos: repos.map((url) => ({ url })) }),
  ...extra,
});

const rateLimited = (retryAfterS?: number) =>
  json(
    { error: { code: "rate_limit_exceeded", message: "You have exceeded the rate limit" } },
    429,
    retryAfterS === undefined ? {} : { "retry-after": String(retryAfterS) },
  );

interface Call {
  method: string;
  id: string;
  at: number;
}

/** A fake Cursor API. `get`/`post` decide per agent and per attempt number. */
function fakeCursor(handlers: {
  get?: (id: string, n: number) => Response | Promise<Response>;
  post?: (id: string, n: number, signal?: AbortSignal) => Response | Promise<Response>;
  delete?: (id: string, n: number, signal?: AbortSignal) => Response | Promise<Response>;
  run?: (id: string, runId: string) => Response | Promise<Response>;
  list?: (cursor: string | null, signal?: AbortSignal) => Response | Promise<Response>;
  artifacts?: (id: string) => Response;
} = {}) {
  const calls: Call[] = [];
  const counts = new Map<string, number>();
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const [, , , id, action, runId] = url.pathname.split("/");
    if (id === undefined) {
      calls.push({ method: "LIST", id: "", at: Date.now() });
      return handlers.list!(url.searchParams.get("cursor"), init?.signal ?? undefined);
    }
    const key = `${method} ${id}`;
    const n = (counts.get(key) ?? 0) + 1;
    counts.set(key, n);
    calls.push({ method: action === "runs" || action === "artifacts" ? `${method} ${action}` : method, id, at: Date.now() });
    if (method === "DELETE") return (handlers.delete ?? ((i) => json({ id: i })))(id, n, init?.signal ?? undefined);
    if (action === "runs") {
      return (handlers.run ?? ((i, r) => json({ id: r, agentId: i, status: "FINISHED", createdAt: "t", updatedAt: "t" })))(id, runId!);
    }
    if (action === "artifacts") return handlers.artifacts!(id);
    if (method === "GET") return (handlers.get ?? ((i) => json(record(i))))(id!, n);
    return (handlers.post ?? ((i) => json({ id: i })))(id!, n, init?.signal ?? undefined);
  });
  return { fetchImpl: fetchImpl as unknown as typeof fetch, calls };
}

function setup(fake: ReturnType<typeof fakeCursor>, bulk: Partial<BulkSettings> = {}, p: Policy = policy(["*"], bulk)) {
  const client = new CursorClient({
    apiKey: "sk-test",
    baseUrl: "https://api.example.test",
    fetchImpl: fake.fetchImpl,
  });
  return new BulkJobs(client, new AgentScope(client, activeProfile(p)), BulkSchema.parse(bulk));
}

async function finish(job: BulkJob, stepMs = 250) {
  for (let i = 0; i < 100_000 && !job.finished; i += 1) {
    await vi.advanceTimersByTimeAsync(stepMs);
  }
  expect(job.finished).toBe(true);
}

/** Largest number of calls inside any 60-second window. */
function peakPerMinute(times: number[]): number {
  let peak = 0;
  for (let i = 0; i < times.length; i += 1) {
    const inWindow = times.filter((t) => t >= times[i]! && t < times[i]! + 60_000).length;
    peak = Math.max(peak, inWindow);
  }
  return peak;
}

const ids = (n: number, prefix = "bc-") => Array.from({ length: n }, (_, i) => `${prefix}${i}`);

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

it.each([false, true])("preserves oversized bulk sleep without timer overflow (cancel=%s)", async cancel => {
  const maximum = 2_147_483_647, timers = globalThis.setTimeout;
  const delays: number[] = [];
  vi.spyOn(globalThis, "setTimeout").mockImplementation((callback, ms, ...args) => {
    delays.push(ms ?? 0);
    return timers(callback, (ms ?? 0) > maximum ? 1 : ms, ...args);
  });
  const stop = new AbortController();
  let result: boolean | undefined;
  const pending = realClock.sleep(maximum + 10_000, stop.signal).then(value => { result = value; });
  await vi.advanceTimersByTimeAsync(maximum);
  expect(result).toBeUndefined();
  expect(delays.every(ms => ms <= maximum)).toBe(true);
  if (cancel) stop.abort(); else await vi.advanceTimersByTimeAsync(10_000);
  await pending;
  expect(result).toBe(!cancel);
});

describe("a bulk job", () => {
  it("archives every allowed agent from one start, under the configured rates", async () => {
    const fake = fakeCursor();
    const job = setup(fake, { writesPerMinute: 20, readsPerMinute: 30 }).start("archive", ids(50));
    await finish(job);

    expect(job.state).toBe("completed");
    expect(job.snapshot().counts.done).toBe(50);
    const posts = fake.calls.filter((c) => c.method === "POST").map((c) => c.at);
    const gets = fake.calls.filter((c) => c.method === "GET").map((c) => c.at);
    expect(posts).toHaveLength(50);
    expect(peakPerMinute(posts)).toBeLessThanOrEqual(20);
    expect(peakPerMinute(gets)).toBeLessThanOrEqual(30);
  });

  it("preserves write capacity while refreshing stale scope", async () => {
    const fake = fakeCursor();
    const job = setup(fake, { writesPerMinute: 1, maxInFlight: 3, jobTimeoutMinutes: 4 }).start("archive", ids(3));
    await finish(job, 1000);
    expect(job.snapshot().counts.done).toBe(3);
    expect(peakPerMinute(fake.calls.filter(c => c.method === "POST").map(c => c.at))).toBe(1);
  });

  it("preserves endpoint cooldown after exhausting one item's retries", async () => {
    const fake = fakeCursor({ post: id => id === "bc-first" ? rateLimited(30) : json({ id }) });
    const job = setup(fake, { maxRateLimitRetries: 0, maxInFlight: 1 }).start("archive", ["bc-first", "bc-next"]);
    await finish(job);
    const posts = fake.calls.filter(c => c.method === "POST");
    expect(posts).toHaveLength(2);
    expect(posts[1]!.at - posts[0]!.at).toBeGreaterThanOrEqual(30_000);
    expect(job.snapshot().counts.done).toBe(1);
  });

  it("processes a repeated id once", async () => {
    const fake = fakeCursor();
    const job = setup(fake).start("unarchive", ["bc-1", "bc-1", "bc-2"]);
    await finish(job);
    expect(job.items.map((i) => i.agentId)).toEqual(["bc-1", "bc-2"]);
    expect(job.duplicatesIgnored).toBe(1);
    expect(fake.calls.filter((c) => c.method === "POST")).toHaveLength(2);
  });

  it("posts nothing for denied, unresolved, or mismatched records", async () => {
    const fake = fakeCursor({
      get: (id) =>
        id === "bc-denied"
          ? json(record(id, ["https://github.com/someone/else"]))
          : id === "bc-thin"
            ? json(record(id, null))
            : json(record("bc-other")),
    });
    const job = setup(fake).start("archive", ["bc-denied", "bc-thin", "bc-swapped"]);
    await finish(job);
    expect(job.items.map((i) => [i.state, i.code])).toEqual([
      ["denied", "POLICY_DENIED"],
      ["unresolved", "SCOPE_UNRESOLVED"],
      ["failed", "IDENTITY_MISMATCH"],
    ]);
    expect(fake.calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("waits out a Retry-After, re-reads scope, and retries the POST", async () => {
    const fake = fakeCursor({ post: (id, n) => (n === 1 ? rateLimited(30) : json({ id })) });
    const job = setup(fake).start("archive", ["bc-1"]);
    await finish(job);

    expect(job.items[0]).toMatchObject({ state: "done" });
    const [firstPost, secondPost] = fake.calls.filter((c) => c.method === "POST");
    expect(secondPost!.at - firstPost!.at).toBeGreaterThanOrEqual(30_000);
    expect(fake.calls.map((c) => c.method)).toEqual(["GET", "POST", "GET", "POST"]);
    expect(job.snapshot().attempts.rateLimited).toBe(1);
  });

  it("fails an agent that stays rate limited past the retry limit", async () => {
    const fake = fakeCursor({ post: () => rateLimited(1) });
    const job = setup(fake, { maxRateLimitRetries: 2 }).start("archive", ["bc-1"]);
    await finish(job);
    expect(job.items[0]).toMatchObject({ state: "failed", code: "RATE_LIMITED", httpStatus: 429 });
    expect(fake.calls.filter((c) => c.method === "POST")).toHaveLength(3);
  });

  it("retries a transient scope read itself, one request per attempt", async () => {
    const fake = fakeCursor({
      get: (id, n) => (n <= 2 ? json({ error: { code: "unavailable" } }, 503) : json(record(id))),
    });
    const job = setup(fake).start("archive", ["bc-1"]);
    await finish(job);
    expect(job.items[0]!.state).toBe("done");
    // Three GETs, not nine: the client's own retries are off for job requests.
    expect(fake.calls.filter((c) => c.method === "GET")).toHaveLength(3);
  });

  it("stops the job on usage exhaustion and submits nothing further", async () => {
    const fake = fakeCursor({
      post: (id) =>
        id === "bc-0"
          ? json({ error: { code: "usage_limit_exceeded", message: "usage exhausted" } }, 429)
          : json({ id }),
    });
    const job = setup(fake, { maxInFlight: 1 }).start("archive", ids(4));
    await finish(job);
    expect(job.state).toBe("stopped");
    expect(job.stopReason).toBe("usage-exhausted");
    expect(job.items[0]).toMatchObject({ state: "failed", code: "USAGE_EXHAUSTED" });
    expect(job.items.slice(1).map((i) => [i.state, i.code])).toEqual(
      Array(3).fill(["notSubmitted", "USAGE_EXHAUSTED"]),
    );
  });

  it("reports a POST with no usable answer as uncertain, not failed", async () => {
    const fake = fakeCursor({
      post: (id) => {
        if (id === "bc-lost") throw new TypeError("fetch failed");
        return json({ error: { code: "internal" } }, 500);
      },
    });
    const job = setup(fake).start("archive", ["bc-lost", "bc-500"]);
    await finish(job);
    expect(job.items.map((i) => [i.state, i.code, i.httpStatus])).toEqual([
      ["uncertain", "OUTCOME_UNKNOWN", undefined],
      ["uncertain", "SERVER_ERROR", 500],
    ]);
    // Never re-sent automatically.
    expect(fake.calls.filter((c) => c.method === "POST")).toHaveLength(2);
  });

  it("on cancel stops admitting agents and keeps completed ones", async () => {
    const fake = fakeCursor();
    const job = setup(fake, { writesPerMinute: 6, maxInFlight: 1 }).start("archive", ids(10));
    await vi.advanceTimersByTimeAsync(25_000);
    job.cancel();
    await finish(job);
    const { counts } = job.snapshot();
    expect(job.state).toBe("cancelled");
    expect(counts.done).toBeGreaterThan(0);
    expect(counts.done + counts.notSubmitted).toBe(10);
    expect(job.items.filter((i) => i.state === "notSubmitted").every((i) => i.code === "CANCELLED")).toBe(true);
  });

  it("marks a POST cut off by shutdown uncertain", async () => {
    const fake = fakeCursor({
      post: (_id, _n, signal) =>
        new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        }),
    });
    const jobs = setup(fake);
    const job = jobs.start("archive", ["bc-1", "bc-2"]);
    await vi.advanceTimersByTimeAsync(100);
    jobs.close();
    await finish(job);
    expect(job.stopReason).toBe("shutdown");
    expect(job.items.every((i) => i.state === "uncertain" && i.code === "OUTCOME_UNKNOWN")).toBe(true);
  });

  it("allows one running job per server", async () => {
    const jobs = setup(fakeCursor(), { writesPerMinute: 1 });
    const first = jobs.start("archive", ids(3));
    expect(() => jobs.start("archive", ["bc-9"])).toThrow(/still running/);
    first.cancel();
    await finish(first);
    expect(() => jobs.start("archive", ["bc-9"])).not.toThrow();
  });
});

describe("the bulk tools", () => {
  async function connect(p: Policy, fetchImpl: typeof fetch) {
    const server = new McpServer({ name: "cursor-mcp", version: "test" });
    const cursor = new CursorClient({ apiKey: "sk-test", baseUrl: "https://api.example.test", fetchImpl });
    const registered = registerBulkTools(server, cursor, p, new AgentScope(cursor, activeProfile(p)));
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "test" });
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    return { client, registered };
  }

  it("register start and cancel only when the profile lists them", async () => {
    const server = new McpServer({ name: "cursor-mcp", version: "test" });
    const cursor = new CursorClient({ apiKey: "sk-test", baseUrl: "https://api.example.test", fetchImpl: fakeCursor().fetchImpl });
    const p = policy(["read:*"]);
    expect(registerBulkTools(server, cursor, p, new AgentScope(cursor, activeProfile(p)))).toEqual([
      "cursor_plan_agent_cleanup",
      "cursor_get_bulk_job",
    ]);
  });

  it("start returns a job id at once and status reports per-agent results", async () => {
    const { client } = await connect(policy(["*"]), fakeCursor().fetchImpl);
    const started = await client.callTool({
      name: "cursor_start_bulk_job",
      arguments: { action: "archive", agentIds: ["bc-1", "bc-2"] },
    });
    expect(started.isError).toBeFalsy();
    const jobId = (started.structuredContent as { jobId: string }).jobId;
    expect(jobId).toMatch(/^bulk-/);

    await vi.advanceTimersByTimeAsync(10_000);
    const status = await client.callTool({ name: "cursor_get_bulk_job", arguments: { jobId } });
    const s = status.structuredContent as { state: string; counts: { done: number }; items: unknown[] };
    expect(s.state).toBe("completed");
    expect(s.counts.done).toBe(2);
    expect(s.items).toHaveLength(2);
  });

  it("status for an unknown job says jobs do not survive a restart", async () => {
    const { client } = await connect(policy(["*"]), fakeCursor().fetchImpl);
    const result = await client.callTool({
      name: "cursor_get_bulk_job",
      arguments: { jobId: "bulk-00000000-0000-0000-0000-000000000000" },
    });
    expect(result.isError).toBe(true);
    expect((result.content as Array<{ text: string }>)[0]!.text).toContain("restart");
  });
});

const ARCHIVED = { status: "ARCHIVED" };
const archivedRecord = (id: string, extra: Record<string, unknown> = {}) => record(id, [REPO], { ...ARCHIVED, ...extra });
const deletes = (fake: ReturnType<typeof fakeCursor>) => fake.calls.filter((c) => c.method === "DELETE");

const pinned = () => accountWide({ environments: [{ name: "mac", publicId: "env-mac", scope: "personal", repositoryFree: true }] });
const pinnedRow = (id: string) => record(id, [], { ...ARCHIVED, env: { name: "mac", type: "cloud" } });

describe("a bulk delete job", () => {
  it.each(["delete", "archive", "unarchive"] as const)("denies stale pins for bulk %s, pacing each catalog page once", async action => {
    const fake = fakeCursor({ get: id => json({ ...pinnedRow(id), latestRunId: "run-1" }), list: cursor =>
      json(cursor ? { items: [] } : { items: [], nextCursor: "more" }) });
    const job = setup(fake, { maxInFlight: 1 }, pinned()).start(action, ids(2));
    await finish(job);
    expect(job.snapshot()).toMatchObject({ counts: { denied: 2 }, attempts: { reads: 4, writes: 0 } });
    expect(fake.calls.map(c => c.method)).toEqual(["GET", "LIST", "LIST", "GET"]);
  });

  it("does not interpret a catalog 404 as a deleted agent", async () => {
    const fake = fakeCursor({ get: id => json(pinnedRow(id)), list: () => json({}, 404) });
    const job = setup(fake, {}, pinned()).start("delete", ["bc-1"]);
    await finish(job);
    expect(job.snapshot()).toMatchObject({ counts: { failed: 1 }, attempts: { writes: 0 } });
  });
  const archivedGet = (id: string) => json(archivedRecord(id));

  it("re-reads each archived agent, then deletes it", async () => {
    const fake = fakeCursor({ get: archivedGet });
    const job = setup(fake, { maxInFlight: 1 }).start("delete", ids(3));
    await finish(job);
    expect(job.state).toBe("completed");
    expect(job.snapshot()).toMatchObject({ action: "delete", counts: { done: 3 }, limits: { deletesPerHour: 900 } });
    expect(fake.calls.map((c) => c.method).slice(0, 2)).toEqual(["GET", "DELETE"]);
    expect(deletes(fake)).toHaveLength(3);
  });

  it("reports an agent that is already gone as done, from the read or the delete", async () => {
    const fake = fakeCursor({
      get: (id) => (id === "bc-read" ? json({ error: { code: "not_found" } }, 404) : archivedGet(id)),
      delete: (id) => (id === "bc-delete" ? json({ error: { code: "not_found" } }, 404) : json({ id })),
    });
    const job = setup(fake).start("delete", ["bc-read", "bc-delete", "bc-ok"]);
    await finish(job);
    expect(job.items.map((i) => [i.state, i.code])).toEqual([
      ["done", "ALREADY_GONE"],
      ["done", "ALREADY_GONE"],
      ["done", undefined],
    ]);
    expect(deletes(fake).map((c) => c.id)).toEqual(["bc-delete", "bc-ok"]);
  });

  it("skips an agent that is no longer archived unless requireArchived is off", async () => {
    const fake = fakeCursor({ get: (id) => json(record(id)) });
    const strict = setup(fake).start("delete", ["bc-1"]);
    await finish(strict);
    expect(strict.items[0]).toMatchObject({ state: "skipped", code: "NOT_ARCHIVED" });
    expect(deletes(fake)).toHaveLength(0);

    const lax = setup(fake).start("delete", ["bc-2"], { requireArchived: false });
    await finish(lax);
    expect(lax.items[0]).toMatchObject({ state: "done" });
    expect(deletes(fake).map((c) => c.id)).toEqual(["bc-2"]);
  });

  it("skips an agent whose latest run is still going, and ignores a run that is gone", async () => {
    const fake = fakeCursor({
      get: (id) => json(archivedRecord(id, { latestRunId: `run-${id}` })),
      run: (id, runId) =>
        id === "bc-live"
          ? json({ id: runId, agentId: id, status: "RUNNING", createdAt: "t", updatedAt: "t" })
          : id === "bc-nogo"
            ? json({ error: { code: "not_found" } }, 404)
            : json({ id: runId, agentId: id, status: "FINISHED", createdAt: "t", updatedAt: "t" }),
    });
    const job = setup(fake).start("delete", ["bc-live", "bc-done", "bc-nogo"], { requireArchived: false });
    await finish(job);
    expect(job.items.map((i) => [i.state, i.code])).toEqual([
      ["skipped", "RUN_ACTIVE"],
      ["done", undefined],
      ["done", undefined],
    ]);
    expect(deletes(fake).map((c) => c.id)).toEqual(["bc-done", "bc-nogo"]);
  });

  it("stays under the hourly budget and outlives the plain job timeout", async () => {
    const fake = fakeCursor({ get: archivedGet });
    const job = setup(fake).start("delete", ids(1_500));
    // 1,500 deletes at 900 an hour cannot finish inside the default 60 minutes: reads, writes and
    // the hourly budget add up to 38 + 19 + 120 minutes on top of it.
    expect(job.lifetimeMs).toBe((60 + 38 + 19 + 2 * 60) * 60_000);
    await finish(job, 5_000);
    expect(job.state).toBe("completed");
    expect(job.snapshot().counts.done).toBe(1_500);
    const times = deletes(fake).map((c) => c.at);
    expect(times).toHaveLength(1_500);
    const hourly = times.map((t) => times.filter((u) => u >= t && u < t + 3_600_000).length);
    expect(Math.max(...hourly)).toBeLessThanOrEqual(900);
    expect(peakPerMinute(times)).toBeLessThanOrEqual(80);
    expect(times.at(-1)! - times[0]!).toBeGreaterThan(3_600_000);
  });

  it("honours Retry-After on a delete and re-reads before sending it again", async () => {
    const fake = fakeCursor({
      get: archivedGet,
      delete: (id, n) => (n === 1 ? rateLimited(45) : json({ id })),
    });
    const job = setup(fake).start("delete", ["bc-1"]);
    await finish(job);
    expect(job.items[0]).toMatchObject({ state: "done" });
    const [first, second] = deletes(fake);
    expect(second!.at - first!.at).toBeGreaterThanOrEqual(45_000);
    expect(fake.calls.map((c) => c.method)).toEqual(["GET", "DELETE", "GET", "DELETE"]);
  });

  describe("a delete with no usable answer", () => {
    const lost = () => {
      throw new TypeError("fetch failed");
    };
    // An agent with no latest run is verified by one GET; the next GET is the readback.
    const verifyThenReadBack = (readback: () => Response) => (id: string, n: number) =>
      n === 1 ? archivedGet(id) : readback();

    it("settles done as already gone when the readback finds a 404", async () => {
      const fake = fakeCursor({
        get: verifyThenReadBack(() => json({ error: { code: "not_found" } }, 404)),
        delete: lost,
      });
      const job = setup(fake).start("delete", ["bc-1"]);
      await finish(job);
      expect(job.items[0]).toMatchObject({ state: "done", code: "ALREADY_GONE" });
      expect(deletes(fake)).toHaveLength(1);
      expect(fake.calls.map((c) => c.method)).toEqual(["GET", "DELETE", "GET"]);
      expect(job.snapshot().attempts).toMatchObject({ reads: 2, writes: 1 });
      expect(job.items[0]!.attempts).toBe(3);
    });

    const hang = (_id: string, _n: number, signal?: AbortSignal) =>
      new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      });

    it("reads back three times over a minute and stays uncertain, saying how the answer was lost", async () => {
      for (const [lose, detail] of [
        [lost, /transport failure; the outcome is unknown/],
        [hang, /timed out after 30000ms; the outcome is unknown/],
      ] as const) {
        const fake = fakeCursor({ get: archivedGet, delete: lose });
        const job = setup(fake).start("delete", ["bc-1"]);
        await finish(job);
        expect(job.items[0]).toMatchObject({ state: "uncertain", code: "OUTCOME_UNKNOWN" });
        expect(job.items[0]!.detail).toMatch(detail);
        expect(deletes(fake)).toHaveLength(1);
        const [, ...readbacks] = fake.calls.filter((c) => c.method === "GET");
        const lostAt = readbacks[0]!.at;
        expect(readbacks.map((c) => c.at - lostAt)).toEqual([0, 20_000, 60_000]);
      }
    });

    it("settles done when a later readback finds the agent gone", async () => {
      const fake = fakeCursor({
        get: (id, n) => (n <= 2 ? archivedGet(id) : json({ error: { code: "not_found" } }, 404)),
        delete: lost,
      });
      const job = setup(fake).start("delete", ["bc-1"]);
      await finish(job);
      expect(job.items[0]).toMatchObject({ state: "done", code: "ALREADY_GONE" });
      expect(job.items[0]!.detail).toBeUndefined();
      expect(fake.calls.map((c) => c.method)).toEqual(["GET", "DELETE", "GET", "GET"]);
      expect(job.snapshot().attempts).toMatchObject({ reads: 3, writes: 1 });
    });

    it("settles uncertain at once when cancelled between readbacks", async () => {
      const fake = fakeCursor({ get: archivedGet, delete: lost });
      const job = setup(fake).start("delete", ["bc-1"]);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(job.items[0]!.state).toBe("inFlight");
      job.cancel();
      await vi.advanceTimersByTimeAsync(0);
      expect(job.finished).toBe(true);
      expect(job.items[0]).toMatchObject({ state: "uncertain", code: "OUTCOME_UNKNOWN" });
      expect(fake.calls.map((c) => c.method)).toEqual(["GET", "DELETE", "GET"]);
    });

    it("stays uncertain, with its own code and status, when the readback fails", async () => {
      for (const [readback, reads] of [
        [() => json({ error: { code: "boom" } }, 503), 3],
        [lost, 3],
        // A permanent error ends the readbacks.
        [() => json({ error: { code: "forbidden" } }, 403), 1],
      ] as const) {
        const fake = fakeCursor({
          get: verifyThenReadBack(readback),
          delete: () => json({ error: { code: "boom" } }, 502),
        });
        const job = setup(fake).start("delete", ["bc-1"]);
        await finish(job);
        expect(job.items[0]).toMatchObject({ state: "uncertain", code: "SERVER_ERROR", httpStatus: 502 });
        expect(job.items[0]!.detail).toBeUndefined();
        expect(deletes(fake)).toHaveLength(1);
        // Client retries are off: each readback is one GET.
        expect(fake.calls.filter((c) => c.method === "GET")).toHaveLength(1 + reads);
      }
    });

    it("does not start a readback after cancel", async () => {
      let job!: BulkJob;
      const fake = fakeCursor({
        get: archivedGet,
        delete: () => {
          job.cancel();
          throw new TypeError("fetch failed");
        },
      });
      job = setup(fake).start("delete", ["bc-1"]);
      await finish(job);
      expect(job.items[0]).toMatchObject({ state: "uncertain", code: "OUTCOME_UNKNOWN" });
      expect(fake.calls.map((c) => c.method)).toEqual(["GET", "DELETE"]);
    });

    it("waits for a read slot and leaves the item uncertain when cancelled meanwhile", async () => {
      const fake = fakeCursor({
        get: verifyThenReadBack(() => json({ error: { code: "not_found" } }, 404)),
        delete: lost,
      });
      // One read a minute: the agent read takes the slot, so the readback has to wait.
      const job = setup(fake, { readsPerMinute: 1 }).start("delete", ["bc-1"], { requireArchived: false });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(fake.calls.map((c) => c.method)).toEqual(["GET", "DELETE"]);
      job.cancel();
      await finish(job);
      expect(job.items[0]).toMatchObject({ state: "uncertain", code: "OUTCOME_UNKNOWN" });
      expect(fake.calls.map((c) => c.method)).toEqual(["GET", "DELETE"]);
    });
  });

  it("leaves archive jobs as they were", async () => {
    const fake = fakeCursor();
    const job = setup(fake, { maxInFlight: 1 }).start("archive", ids(2));
    await finish(job);
    expect(job.lifetimeMs).toBe(60 * 60_000);
    const snapshot = job.snapshot();
    expect(snapshot.limits).toEqual({ readsPerMinute: 240, writesPerMinute: 80, maxInFlight: 1 });
    expect(snapshot.counts).toMatchObject({ done: 2, skipped: 0 });
    expect(fake.calls.map((c) => c.method)).toEqual(["GET", "POST", "GET", "POST"]);
  });
});

describe("the delete gates on cursor_start_bulk_job", () => {
  async function connect(p: Policy, fake: ReturnType<typeof fakeCursor>) {
    const server = new McpServer({ name: "cursor-mcp", version: "test" });
    const cursor = new CursorClient({ apiKey: "sk-test", baseUrl: "https://api.example.test", fetchImpl: fake.fetchImpl });
    const registered = registerBulkTools(server, cursor, p, new AgentScope(cursor, activeProfile(p)));
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "test" });
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    return { client, registered };
  }
  const start = (client: Client, args: Record<string, unknown>) =>
    client.callTool({ name: "cursor_start_bulk_job", arguments: args });
  const message = (result: Awaited<ReturnType<typeof start>>) =>
    (result.content as Array<{ text: string }>)[0]!.text;

  it("refuses without confirm, without deleteEnabled, and when the profile lacks the delete tool", async () => {
    const cases: Array<[Policy, Record<string, unknown>, RegExp]> = [
      [policy(["*"], undefined, true), { action: "delete", agentIds: ["bc-1"] }, /confirm: true/],
      [policy(["*"], undefined, false), { action: "delete", agentIds: ["bc-1"], confirm: true }, /deleteEnabled/],
      [
        policy(["cursor_start_bulk_job"], undefined, true),
        { action: "delete", agentIds: ["bc-1"], confirm: true },
        /cursor_delete_agent/,
      ],
    ];
    for (const [p, args, pattern] of cases) {
      const fake = fakeCursor({ get: (id) => json(archivedRecord(id)) });
      const { client } = await connect(p, fake);
      const result = await start(client, args);
      expect(result.isError).toBe(true);
      expect(message(result)).toMatch(pattern);
      expect(fake.calls).toHaveLength(0);
    }
  });

  it("keeps archive working for a profile that names only the bulk tools", async () => {
    const fake = fakeCursor();
    const { client, registered } = await connect(policy(["cursor_start_bulk_job", "cursor_get_bulk_job"]), fake);
    expect(registered).toEqual(["cursor_start_bulk_job", "cursor_get_bulk_job"]);
    const result = await start(client, { action: "archive", agentIds: ["bc-1"] });
    expect(result.isError).toBeFalsy();
  });

  it("rejects ambiguous or misplaced arguments", async () => {
    const { client } = await connect(policy(["*"], undefined, true), fakeCursor());
    for (const args of [
      { action: "delete", confirm: true },
      { action: "delete", confirm: true, agentIds: ["bc-1"], planId: "plan-00000000-0000-0000-0000-000000000000" },
      { action: "archive", agentIds: ["bc-1"], confirm: true },
      { action: "archive", agentIds: ["bc-1"], requireArchived: false },
    ]) {
      expect((await start(client, args)).isError).toBe(true);
    }
  });

  it("deletes by id once every gate is open", async () => {
    const fake = fakeCursor({ get: (id) => json(archivedRecord(id)) });
    const { client } = await connect(policy(["cursor_start_bulk_job", "cursor_delete_agent"], undefined, true), fake);
    const result = await start(client, { action: "delete", agentIds: ["bc-1", "bc-2"], confirm: true });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ action: "delete", total: 2 });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(deletes(fake).map((c) => c.id)).toEqual(["bc-1", "bc-2"]);
  });
});

describe("cursor_plan_agent_cleanup", () => {
  const day = 86_400_000;
  const ago = (days: number) => new Date(Date.now() - days * day).toISOString();
  const PR = "https://github.com/ExampleOrg/ExampleRepo/pull/7";
  const agent = (id: string, status: string, days: number, extra: Record<string, unknown> = {}, repos: string[] | null = [REPO]) =>
    record(id, repos, { status, createdAt: ago(days), ...extra });
  const finished = (id: string, runId: string, git?: unknown) =>
    json({ id: runId, agentId: id, status: "FINISHED", createdAt: "t", updatedAt: "t", ...(git === undefined ? {} : { git }) });

  async function connect(p: Policy, fake: ReturnType<typeof fakeCursor>) {
    const server = new McpServer({ name: "cursor-mcp", version: "test" });
    const cursor = new CursorClient({ apiKey: "sk-test", baseUrl: "https://api.example.test", fetchImpl: fake.fetchImpl });
    registerBulkTools(server, cursor, p, new AgentScope(cursor, activeProfile(p)));
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "test" });
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    return client;
  }
  /** Starts a build and waits for it, unless the call reads an existing plan. */
  const plan = (client: Client, args: Record<string, unknown> = {}) =>
    client.callTool({
      name: "cursor_plan_agent_cleanup",
      arguments: args.planId === undefined ? { waitSeconds: 40, ...args } : args,
    });
  type Planned = {
    planId: string; state: string; reason?: string; total: number; matching: number; withheld: number; nextOffset?: number;
    progress: { phase: string; agents: number; done?: number; total?: number };
    options: Record<string, unknown>;
    counts: { delete: number; keep: number };
    keepReasons: Record<string, number>;
    artifacts?: Record<string, number>;
    items: Array<{ agentId: string; decision: string; reason?: string; prUrl?: string; artifactCount?: number }>;
  };
  const planned = (r: Awaited<ReturnType<typeof plan>>) => r.structuredContent as unknown as Planned;
  const verdicts = (p: Planned) => Object.fromEntries(p.items.map((i) => [i.agentId, i.reason ?? i.decision]));

  const mixed = [
    agent("bc-old", "ARCHIVED", 5),
    agent("bc-live", "ACTIVE", 5),
    agent("bc-new", "ARCHIVED", 0),
    agent("bc-pr", "ARCHIVED", 5, { repos: [{ url: REPO, prUrl: PR }] }),
    agent("bc-out", "ARCHIVED", 5, {}, ["https://github.com/someone/else"]),
  ];
  const listOf = (pages: unknown[][]) => (cursor: string | null) => {
    const index = cursor === null ? 0 : Number(cursor);
    return json({ items: pages[index], ...(index + 1 < pages.length ? { nextCursor: String(index + 1) } : {}) });
  };
  /** A fake whose agent reads return the same records the list does. */
  const serve = (pages: unknown[][], extra: Parameters<typeof fakeCursor>[0] = {}) => {
    const all = new Map((pages.flat() as Array<{ id: string }>).map((a) => [a.id, a]));
    return fakeCursor({ list: listOf(pages), get: (id) => json(all.get(id)), ...extra });
  };

  it("decides each agent with the first matching reason, across list pages, and lists no out-of-profile row", async () => {
    const fake = serve([mixed.slice(0, 2), mixed.slice(2)]);
    const result = planned(await plan(await connect(policy(["*"]), fake)));
    expect(result).toMatchObject({ state: "ready", total: 5, withheld: 1, matching: 4 });
    expect(result.counts).toEqual({ delete: 1, keep: 4 });
    expect(result.keepReasons).toEqual({ NOT_ARCHIVED: 1, ACTIVE_RUN: 0, OUT_OF_PROFILE: 1, RECENT: 1, HAS_PR: 1 });
    expect(verdicts(result)).toEqual({ "bc-old": "delete", "bc-live": "NOT_ARCHIVED", "bc-new": "RECENT", "bc-pr": "HAS_PR" });
    expect(JSON.stringify(result)).not.toContain("bc-out");
    expect(fake.calls.filter((c) => c.method === "LIST")).toHaveLength(2);
  });

  it("returns at once with a building state and progress, then pages once ready", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const fake = fakeCursor({ list: async (cursor) => { await gate; return listOf([mixed])(cursor); } });
    const client = await connect(policy(["*"], undefined, true), fake);
    const started = planned(await plan(client, { waitSeconds: 0 }));
    expect(started).toMatchObject({ state: "building", progress: { phase: "listing" }, options: { olderThanDays: 1, includeWithPr: false, checkArtifacts: false } });
    expect(started.counts).toBeUndefined();
    expect(started.items).toBeUndefined();
    // One build at a time, and a job cannot use a plan that is not ready.
    expect((await plan(client, { waitSeconds: 0 })).isError).toBe(true);
    const early = await client.callTool({ name: "cursor_start_bulk_job", arguments: { action: "delete", planId: started.planId, confirm: true } });
    expect(early.isError).toBe(true);
    expect((early.content as Array<{ text: string }>)[0]!.text).toContain("still building");
    release();
    const ready = planned(await plan(client, { planId: started.planId, waitSeconds: 40, limit: 0 }));
    expect(ready).toMatchObject({ state: "ready", total: 5, items: [] });
  });

  it("reads the latest run of each candidate: an active run is kept, a pull request on the run counts", async () => {
    const list = [
      agent("bc-idle", "ARCHIVED", 5, { latestRunId: "r1" }),
      agent("bc-busy", "ARCHIVED", 5, { latestRunId: "r2" }),
      agent("bc-runpr", "ARCHIVED", 5, { latestRunId: "r3" }),
      agent("bc-pr", "ARCHIVED", 5, { latestRunId: "r4", repos: [{ url: REPO, prUrl: PR }] }),
      agent("bc-live", "ACTIVE", 5, { latestRunId: "r5" }),
    ];
    const fake = fakeCursor({
      list: listOf([list]),
      run: (id, runId) =>
        id === "bc-busy" ? json({ id: runId, agentId: id, status: "RUNNING", createdAt: "t", updatedAt: "t" })
          : id === "bc-runpr" ? finished(id, runId, { branches: [{ repoUrl: REPO, prUrl: PR }] })
            : finished(id, runId),
    });
    const client = await connect(policy(["*"]), fake);
    const result = planned(await plan(client));
    expect(verdicts(result)).toEqual({
      "bc-idle": "delete", "bc-busy": "ACTIVE_RUN", "bc-runpr": "HAS_PR", "bc-pr": "HAS_PR", "bc-live": "NOT_ARCHIVED",
    });
    expect(result.items.find((i) => i.agentId === "bc-runpr")!.prUrl).toBe(PR);
    // Only agents that would otherwise be deleted cost a run read.
    expect(fake.calls.filter((c) => c.method === "GET runs").map((c) => c.id).sort()).toEqual(["bc-busy", "bc-idle", "bc-runpr"]);

    const withPr = planned(await plan(client, { includeWithPr: true }));
    expect(verdicts(withPr)).toMatchObject({ "bc-runpr": "delete", "bc-pr": "delete", "bc-busy": "ACTIVE_RUN" });
  });

  it("plans an archived agent with no repos in its full record for deletion only under an account-wide profile", async () => {
    const legacy = [agent("bc-legacy", "ARCHIVED", 5, {}, null)];
    const wide = planned(await plan(await connect(accountWide(), serve([legacy]))));
    expect(verdicts(wide)).toEqual({ "bc-legacy": "delete" });
    const narrow = planned(await plan(await connect(policy(["*"]), serve([legacy]))));
    expect(narrow).toMatchObject({ withheld: 1, items: [] });
    expect(narrow.keepReasons).toMatchObject({ OUT_OF_PROFILE: 1 });
  });

  it("withholds stale pinned targets before checking their runs", async () => {
    let lists = 0;
    const fake = fakeCursor({ list: () => json({ items: lists++ ? [] :
      [{ ...pinnedRow("bc-1"), createdAt: ago(5), latestRunId: "run-1" }] }) });
    const result = planned(await plan(await connect(pinned(), fake)));
    expect(result).toMatchObject({ withheld: 1, items: [], counts: { delete: 0, keep: 1 } });
    expect(fake.calls.map(c => c.method)).toEqual(["LIST", "LIST"]);
  });

  it("honours olderThanDays", async () => {
    const client = await connect(policy(["*"]), serve([mixed]));
    const result = planned(await plan(client, { includeWithPr: true, olderThanDays: 0 }));
    expect(result.items.filter((i) => i.decision === "delete").map((i) => i.agentId).sort()).toEqual(["bc-new", "bc-old", "bc-pr"]);
  });

  it("reads a thin summary in full only when its age and state leave the decision open, and lists no row it cannot vouch for", async () => {
    const thin = [
      agent("bc-thin-old", "ARCHIVED", 5, {}, null),
      agent("bc-thin-new", "ARCHIVED", 0, {}, null),
      agent("bc-thin-live", "ACTIVE", 5, {}, null),
    ];
    const fake = fakeCursor({ list: listOf([thin]), get: (id) => json(agent(id, "ARCHIVED", 5)) });
    const result = planned(await plan(await connect(policy(["*"]), fake)));
    expect(verdicts(result)).toEqual({ "bc-thin-old": "delete" });
    expect(result).toMatchObject({ total: 3, withheld: 2, counts: { delete: 1, keep: 2 } });
    expect(result.keepReasons).toMatchObject({ RECENT: 1, NOT_ARCHIVED: 1 });
    expect(fake.calls.filter((c) => c.method === "GET").map((c) => c.id)).toEqual(["bc-thin-old"]);
  });

  it("reads the full record of a candidate whose summary lacks latestRunId", async () => {
    const summaries = ["bc-active", "bc-runpr", "bc-idle"].map((id) => agent(id, "ARCHIVED", 5));
    const full = (id: string) =>
      agent(id, "ARCHIVED", 5, id === "bc-idle" ? {} : { latestRunId: `run-${id}` });
    const fake = fakeCursor({
      list: listOf([summaries]),
      get: (id) => json(full(id)),
      run: (id, runId) =>
        id === "bc-active" ? json({ id: runId, agentId: id, status: "RUNNING", createdAt: "t", updatedAt: "t" })
          : finished(id, runId, { branches: [{ repoUrl: REPO, prUrl: PR }] }),
    });
    const result = planned(await plan(await connect(policy(["*"]), fake)));
    expect(verdicts(result)).toEqual({ "bc-active": "ACTIVE_RUN", "bc-runpr": "HAS_PR", "bc-idle": "delete" });
    // The record without a run is read in full too, and then has no run to read.
    expect(fake.calls.filter((c) => c.method === "GET").map((c) => c.id).sort()).toEqual(["bc-active", "bc-idle", "bc-runpr"]);
    expect(fake.calls.filter((c) => c.method === "GET runs").map((c) => c.id).sort()).toEqual(["bc-active", "bc-runpr"]);
  });

  it("counts artifacts for delete candidates when asked", async () => {
    const fake = serve([[agent("bc-a", "ARCHIVED", 5), agent("bc-b", "ARCHIVED", 5), agent("bc-c", "ARCHIVED", 5)]], {
      artifacts: (id) => id === "bc-c" ? json({ error: { code: "boom" } }, 400) : json({ items: id === "bc-a" ? [{ path: "x" }, { path: "y" }] : [] }),
    });
    const result = planned(await plan(await connect(policy(["*"]), fake), { checkArtifacts: true }));
    expect(result.artifacts).toEqual({ withArtifacts: 1, none: 1, unavailable: 1 });
    expect(result.items.find((i) => i.agentId === "bc-a")!.artifactCount).toBe(2);
  });

  it("pages a stored plan, filters by decision, and refuses filters alongside planId", async () => {
    const client = await connect(policy(["*"]), serve([mixed]));
    const { planId } = planned(await plan(client, { limit: 0 }));
    const keeps = planned(await plan(client, { planId, decision: "keep", limit: 2 }));
    expect(keeps).toMatchObject({ matching: 3, nextOffset: 2 });
    expect(keeps.items).toHaveLength(2);
    const rest = planned(await plan(client, { planId, decision: "keep", offset: 2 }));
    expect(rest.items).toHaveLength(1);
    expect(rest.nextOffset).toBeUndefined();
    expect((await plan(client, { planId, olderThanDays: 3 })).isError).toBe(true);
  });

  it("keeps every page within maxResponseBytes", async () => {
    const many = Array.from({ length: 150 }, (_, i) => agent(`bc-${i}`, "ARCHIVED", 5));
    const p = { ...policy(["*"]), maxResponseBytes: 4_000 };
    const client = await connect(p, serve([many.slice(0, 100), many.slice(100)]));
    let result = planned(await plan(client, { limit: 200 }));
    const seen = new Set<string>();
    for (let guard = 0; guard < 200; guard += 1) {
      expect(JSON.stringify(result).length).toBeLessThanOrEqual(4_000);
      for (const item of result.items) seen.add(item.agentId);
      if (result.nextOffset === undefined) break;
      result = planned(await plan(client, { planId: result.planId, limit: 200, offset: result.nextOffset }));
    }
    expect(seen.size).toBe(150);
  });

  it("fails, and is never usable, when the listing repeats a cursor", async () => {
    const fake = fakeCursor({ list: () => json({ items: [agent("bc-1", "ARCHIVED", 5)], nextCursor: "same" }) });
    const client = await connect(policy(["*"], undefined, true), fake);
    const failed = planned(await plan(client));
    expect(failed).toMatchObject({ state: "failed" });
    expect(failed.reason).toContain("repeated a continuation cursor");
    expect(failed.items).toBeUndefined();
    const start = await client.callTool({ name: "cursor_start_bulk_job", arguments: { action: "delete", planId: failed.planId, confirm: true } });
    expect(start.isError).toBe(true);
    expect((start.content as Array<{ text: string }>)[0]!.text).toContain("failed");
    expect(deletes(fake)).toHaveLength(0);
  });

  it("reports a failure by phase and status, never by agent id", async () => {
    const fake = fakeCursor({
      list: listOf([[agent("bc-secret", "ARCHIVED", 5, { latestRunId: "r1" })]]),
      run: () => json({ error: { code: "invalid_request", message: "agent bc-secret is not yours" } }, 400),
    });
    const failed = planned(await plan(await connect(policy(["*"]), fake)));
    expect(failed.state).toBe("failed");
    expect(failed.reason).toBe("reading runs failed: Cursor returned HTTP 400 (invalid_request)");
    expect(JSON.stringify(failed)).not.toContain("bc-secret");
  });

  it("stops its other workers when one fails, so no read outlives the failed build", async () => {
    const list = Array.from({ length: 8 }, (_, i) => agent(`bc-${i}`, "ARCHIVED", 5, { latestRunId: `r${i}` }));
    const fake = fakeCursor({
      list: listOf([list]),
      run: async (id, runId) => {
        if (id === "bc-0") return json({ error: { code: "invalid_request" } }, 400);
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        return finished(id, runId);
      },
    });
    const client = await connect(policy(["*"]), fake);
    const started = planned(await plan(client, { waitSeconds: 0 }));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(planned(await plan(client, { planId: started.planId })).state).toBe("failed");
    // The four workers' first reads only; the other four were never started.
    expect(fake.calls.filter((c) => c.method === "GET runs")).toHaveLength(4);
    // A replacement build may start at once.
    expect((await plan(client, { waitSeconds: 0 })).isError).toBeFalsy();
  });

  it("fails rather than store a plan when the build deadline passes", async () => {
    // Each page is slow enough to stay under the client's own limit, and there are too many.
    const fake = fakeCursor({
      list: async () => {
        await new Promise((resolve) => setTimeout(resolve, 20_000));
        return json({ items: [], nextCursor: String(Math.random()) });
      },
    });
    const client = await connect(policy(["*"]), fake);
    const started = planned(await plan(client, { waitSeconds: 0 }));
    await vi.advanceTimersByTimeAsync(11 * 60_000);
    const after = planned(await plan(client, { planId: started.planId }));
    expect(after.state).toBe("failed");
    expect(after.reason).toContain("did not finish");
    expect(after.items).toBeUndefined();
  });

  it("sizes the build deadline to its reads", async () => {
    // 1,500 archived agents, each with a run: 3,000 reads at 240 a minute.
    const many = Array.from({ length: 1_500 }, (_, i) => agent(`bc-${i}`, "ARCHIVED", 5, { latestRunId: `r${i}` }));
    const pages = Array.from({ length: 15 }, (_, i) => many.slice(i * 100, (i + 1) * 100));
    const fake = fakeCursor({ list: listOf(pages) });
    const client = await connect(policy(["*"]), fake);
    const started = planned(await plan(client, { waitSeconds: 0, limit: 0 }));
    // Past the old five-minute deadline, still building.
    await vi.advanceTimersByTimeAsync(5.5 * 60_000);
    const mid = planned(await plan(client, { planId: started.planId, limit: 0 }));
    expect(mid.reason).toBeUndefined();
    expect(mid.state).toBe("building");
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    const done = planned(await plan(client, { planId: started.planId, limit: 0 }));
    expect(done).toMatchObject({ state: "ready", total: 1_500, counts: { delete: 1_500, keep: 0 } });
    expect(peakPerMinute(fake.calls.filter((c) => c.method === "GET runs").map((c) => c.at))).toBeLessThanOrEqual(240);
  });

  it("feeds the delete job, and the plan expires after an hour", async () => {
    const fake = serve([mixed]);
    const client = await connect(policy(["*"], undefined, true), fake);
    const { planId } = planned(await plan(client, { limit: 0 }));
    const started = await client.callTool({
      name: "cursor_start_bulk_job",
      arguments: { action: "delete", planId, confirm: true },
    });
    expect(started.structuredContent).toMatchObject({ action: "delete", total: 1 });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(deletes(fake).map((c) => c.id)).toEqual(["bc-old"]);

    await vi.advanceTimersByTimeAsync(61 * 60_000);
    const late = await client.callTool({
      name: "cursor_start_bulk_job",
      arguments: { action: "delete", planId, confirm: true },
    });
    expect(late.isError).toBe(true);
    expect((late.content as Array<{ text: string }>)[0]!.text).toContain("expired");
  });

  it("makes a plan job skip an agent that gained a pull request, while an id job keeps today's rules", async () => {
    // The plan's read sees no pull request; the job's reads, later, do.
    const fake = serve([[agent("bc-old", "ARCHIVED", 5)]], {
      get: (id, n) => json(agent(id, "ARCHIVED", 5, n === 1 ? {} : { repos: [{ url: REPO, prUrl: PR }] })),
    });
    const client = await connect(policy(["*"], undefined, true), fake);
    const { planId } = planned(await plan(client, { limit: 0 }));
    const started = await client.callTool({ name: "cursor_start_bulk_job", arguments: { action: "delete", planId, confirm: true } });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(deletes(fake)).toHaveLength(0);
    const status = await client.callTool({ name: "cursor_get_bulk_job", arguments: { jobId: (started.structuredContent as { jobId: string }).jobId } });
    expect((status.structuredContent as { items: Array<{ state: string; code: string }> }).items[0]).toMatchObject({ state: "skipped", code: "HAS_PR" });

    await client.callTool({ name: "cursor_start_bulk_job", arguments: { action: "delete", agentIds: ["bc-old"], confirm: true } });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(deletes(fake).map((c) => c.id)).toEqual(["bc-old"]);
  });
});

describe("the checks before a delete", () => {
  const live = (id: string, extra: Record<string, unknown> = {}) => json(archivedRecord(id, extra));
  const methods = (fake: ReturnType<typeof fakeCursor>) => fake.calls.map((c) => c.method);

  it("reads the agent, its latest run, then the agent again, and sends the DELETE last", async () => {
    const fake = fakeCursor({ get: (id) => live(id, { latestRunId: "r1" }) });
    const job = setup(fake, { maxInFlight: 1 }).start("delete", ["bc-1"]);
    await finish(job);
    expect(methods(fake)).toEqual(["GET", "GET runs", "GET", "DELETE"]);
    expect(job.items[0]!.state).toBe("done");
  });

  it("takes the archive verdict from the last read, not the first", async () => {
    const fake = fakeCursor({
      get: (id, n) => json(record(id, [REPO], { status: n === 1 ? "ARCHIVED" : "ACTIVE", latestRunId: "r1" })),
    });
    const job = setup(fake, { maxInFlight: 1 }).start("delete", ["bc-1"]);
    await finish(job);
    expect(job.items[0]).toMatchObject({ state: "skipped", code: "NOT_ARCHIVED" });
    expect(methods(fake)).not.toContain("DELETE");
  });

  it("checks again when the latest run changed between the two reads", async () => {
    const fake = fakeCursor({ get: (id, n) => live(id, { latestRunId: n === 1 ? "r1" : "r2" }) });
    const job = setup(fake, { maxInFlight: 1 }).start("delete", ["bc-1"]);
    await finish(job);
    expect(methods(fake)).toEqual(["GET", "GET runs", "GET", "GET", "GET runs", "GET", "DELETE"]);
    expect(job.items[0]!.state).toBe("done");
  });

  it("calls an agent whose latest run keeps changing active", async () => {
    const fake = fakeCursor({ get: (id, n) => live(id, { latestRunId: `r${n}` }) });
    const job = setup(fake, { maxInFlight: 1 }).start("delete", ["bc-1"]);
    await finish(job);
    expect(job.items[0]).toMatchObject({ state: "skipped", code: "RUN_ACTIVE" });
    expect(methods(fake)).not.toContain("DELETE");
  });

  it("skips an agent with a pull request, from either source, only when the plan excluded them", async () => {
    const PR = "https://github.com/ExampleOrg/ExampleRepo/pull/7";
    const fake = fakeCursor({
      get: (id) => live(id, id === "bc-repo" ? { repos: [{ url: REPO, prUrl: PR }] } : { latestRunId: "r1" }),
      run: (id, runId) => json({ id: runId, agentId: id, status: "FINISHED", createdAt: "t", updatedAt: "t", git: { branches: [{ repoUrl: REPO, prUrl: PR }] } }),
    });
    const strict = setup(fake).start("delete", ["bc-repo", "bc-run"], { excludePullRequests: true });
    await finish(strict);
    expect(strict.items.map((i) => [i.state, i.code])).toEqual([["skipped", "HAS_PR"], ["skipped", "HAS_PR"]]);
    expect(methods(fake)).not.toContain("DELETE");

    const plain = setup(fake).start("delete", ["bc-repo", "bc-run"]);
    await finish(plain);
    expect(plain.items.every((i) => i.state === "done")).toBe(true);
  });
});

describe("an archived agent whose full record has no repos", () => {
  const legacy = (id: string, extra: Record<string, unknown> = {}) => json(record(id, null, { ...ARCHIVED, ...extra }));

  it.each([
    ["an account-wide profile", accountWide(), {}, "done", undefined],
    ["a profile that names its repositories", policy(["*"], undefined, true), {}, "unresolved", "SCOPE_UNRESOLVED"],
    ["a profile without account environment access", accountWide({ environmentAccess: undefined }), {}, "unresolved", "SCOPE_UNRESOLVED"],
    ["a profile that refuses no-repository agents", accountWide({ allowNoRepository: false }), {}, "unresolved", "SCOPE_UNRESOLVED"],
    ["an agent that has run", accountWide(), { latestRunId: "r1" }, "unresolved", "SCOPE_UNRESOLVED"],
    ["an agent that is not archived", accountWide(), { status: "IDLE" }, "unresolved", "SCOPE_UNRESOLVED"],
    ["an agent with a named environment", accountWide(), { env: { type: "cloud", name: "ExampleOrg/env" } }, "unresolved", "SCOPE_UNRESOLVED"],
  ])("is deleted only under %s", async (_label, p, extra, state, code) => {
    const fake = fakeCursor({ get: (id) => legacy(id, extra) });
    const job = setup(fake, {}, p).start("delete", ["bc-legacy"]);
    await finish(job);
    expect(job.items[0]).toMatchObject({ state, ...(code === undefined ? {} : { code }) });
    expect(deletes(fake)).toHaveLength(state === "done" ? 1 : 0);
  });

  it("is still unresolved for an archive job under an account-wide profile", async () => {
    const fake = fakeCursor({ get: (id) => legacy(id) });
    const job = setup(fake, {}, accountWide()).start("archive", ["bc-legacy"]);
    await finish(job);
    expect(job.items[0]).toMatchObject({ state: "unresolved", code: "SCOPE_UNRESOLVED" });
    expect(fake.calls.some((c) => c.method === "POST")).toBe(false);
  });
});

describe("a delete job's lifetime", () => {
  const ARCH = (id: string) => json(archivedRecord(id));

  it("covers a slow writesPerMinute", async () => {
    const fake = fakeCursor({ get: ARCH });
    const job = setup(fake, { writesPerMinute: 5, jobTimeoutMinutes: 1 }).start("delete", ids(500));
    // 13 minutes of reads, 100 of writes and 60 for the hourly budget, one after the other.
    expect(job.lifetimeMs).toBe((1 + 13 + 100 + 60) * 60_000);
    await finish(job, 1_000);
    expect(job.state).toBe("completed");
    expect(job.snapshot().counts.done).toBe(500);
  });

  it("covers read waits and write waits that happen one after the other", async () => {
    const fake = fakeCursor({ get: ARCH });
    const job = setup(fake, { maxInFlight: 1, readsPerMinute: 2, writesPerMinute: 1, jobTimeoutMinutes: 1 }).start("delete", ids(100));
    // 600 reads at 2 a minute, 100 writes at 1 a minute and the hourly floor, added.
    expect(job.lifetimeMs).toBe((1 + 300 + 100 + 60) * 60_000);
    await finish(job, 1_000);
    expect(job.state).toBe("completed");
    expect(job.snapshot().counts.done).toBe(100);
  });

  it("covers a slow deletesPerHour", async () => {
    const fake = fakeCursor({ get: ARCH });
    const job = setup(fake, { deletesPerHour: 2, jobTimeoutMinutes: 1 }).start("delete", ids(5));
    expect(job.lifetimeMs).toBe(3 * 3_600_000 + 3 * 60_000);
    await finish(job, 10_000);
    expect(job.state).toBe("completed");
    const times = deletes(fake).map((c) => c.at);
    expect(times).toHaveLength(5);
    expect(Math.max(...times.map((t) => times.filter((u) => u >= t && u < t + 3_600_000).length))).toBeLessThanOrEqual(2);
  });

  it("covers the reads each delete makes, including its readbacks", () => {
    const job = setup(fakeCursor(), { readsPerMinute: 10, jobTimeoutMinutes: 1 }).start("delete", ids(200));
    // 1,200 reads at 10 a minute is 120 minutes, then 3 of writes and the 60-minute hourly floor.
    expect(job.lifetimeMs).toBe((1 + 120 + 3 + 60) * 60_000);
    job.cancel();
    const more = setup(fakeCursor(), { readsPerMinute: 10, jobTimeoutMinutes: 1 }).start("delete", ids(300));
    expect(more.lifetimeMs).toBe((1 + 180 + 4 + 60) * 60_000);
    more.cancel();
    job.cancel();
  });

  it("stays armed past Node's single-timer limit instead of firing at once", async () => {
    const fake = fakeCursor({ get: ARCH });
    // 600 deletes at 1 an hour is 25 days, over the 24.8 days one setTimeout can hold.
    const job = setup(fake, { deletesPerHour: 1 }).start("delete", ids(600));
    expect(job.lifetimeMs).toBeGreaterThan(2_147_483_647);
    await vi.advanceTimersByTimeAsync(2 * 3_600_000);
    expect(job.state).toBe("running");
    expect(job.snapshot().counts.done).toBeGreaterThanOrEqual(1);
    job.cancel();
    await finish(job);
  });

  it("leaves an archive job's lifetime at the job timeout", () => {
    const job = setup(fakeCursor(), { writesPerMinute: 1 }).start("archive", ids(100));
    expect(job.lifetimeMs).toBe(60 * 60_000);
    job.cancel();
  });
});

describe("the start tool's registration", () => {
  async function tools(p: Policy) {
    const server = new McpServer({ name: "cursor-mcp", version: "test" });
    const cursor = new CursorClient({ apiKey: "sk-test", baseUrl: "https://api.example.test", fetchImpl: fakeCursor().fetchImpl });
    registerBulkTools(server, cursor, p, new AgentScope(cursor, activeProfile(p)));
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "test" });
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    return (await client.listTools()).tools.find((t) => t.name === "cursor_start_bulk_job");
  }

  it("is destructive only where a delete could run", async () => {
    expect((await tools(policy(["cursor_start_bulk_job", "cursor_delete_agent"], undefined, true)))?.annotations?.destructiveHint).toBe(true);
    expect((await tools(policy(["*"], undefined, true)))?.annotations?.destructiveHint).toBe(true);
  });

  it("keeps its plain annotation and registration for archive-only setups", async () => {
    for (const p of [
      policy(["cursor_start_bulk_job"], undefined, true),
      policy(["cursor_start_bulk_job", "cursor_delete_agent"], undefined, false),
      policy(["*"], undefined, false),
    ]) {
      const tool = await tools(p);
      expect(tool).toBeDefined();
      expect(tool?.annotations?.destructiveHint).toBe(false);
    }
  });
});
