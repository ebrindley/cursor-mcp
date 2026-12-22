import { afterEach, expect, it, vi } from "vitest";
import type { Profile } from "../src/config.js";
import { execute, parseTarget } from "../src/personal-secrets.js";

const profile: Profile = { repos: ["acme/api"], tools: ["*"] };
const args = ["--name", "TOKEN", "--repo", "acme/api"];
const key = "fixture-operator";
const value = "fixture-private-value";
const row = {
  name: "TOKEN", type: "runtime_secret", repos: ["github.com/acme/api"],
  id: "secv_3qKx9mT2bV7nR1cW5yZ8aQ", owner: { type: "user" },
};
const ok = (data: unknown, status = 200) => Response.json(data, { status });
const list = (items: unknown[]) => ok({ items, nextCursor: null });
afterEach(() => vi.unstubAllGlobals());

function fixture(action: string, response: () => Response, versions: unknown[] = [row],
  inherited: Record<string, unknown[]> = {}) {
  const writes: { url: string; init: RequestInit }[] = [];
  const controller = new AbortController();
  const prompts: string[] = [];
  let teamRead: (() => Response) | undefined;
  let readback = () => list(action === "delete" ? [] : [row]);
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    const u = new URL(url);
    if (u.origin !== "https://api.cursor.com" || init.redirect !== "error" ||
        new Headers(init.headers).get("authorization") !== "Bearer " + key) throw Error("Wrong origin or headers");
    if (init.method) {
      writes.push({ url, init });
      return response();
    }
    if (u.pathname === "/v1/me") return ok({ userId: 8, apiKeyName: "test", createdAt: "today" });
    if (u.pathname !== "/v1/secrets" || u.searchParams.get("name") !== row.name) throw Error("Wrong inventory");
    if (u.searchParams.get("scope") === "user") return writes.length ? readback() : list(versions);
    if (teamRead && u.searchParams.get("scope") === "team") return teamRead();
    return list(inherited[u.searchParams.get("scope") ?? ""] ?? []);
  });
  vi.stubGlobal("fetch", fetch);
  const run = async (confirm = "TOKEN", input = value) => execute(parseTarget([action, ...args], profile), key,
    async label => { prompts.push(label); return prompts.length === 1 ? confirm : input; }, controller.signal);
  return { run, writes, prompts, controller, fetch, team(fn: () => Response) { teamRead = fn; }, verifyWith(fn: () => Response) { readback = fn; } };
}

it("creates once and waits for visibility when 201 lacks an ID", async () => {
  const f = fixture("create", () => ok({ name: row.name, type: row.type, repos: row.repos }, 201), []);
  let reads = 0;
  f.verifyWith(() => list(reads++ ? [row] : []));
  const result = await f.run();
  expect(result).toContain(row.id);
  expect(f.writes).toHaveLength(1);
  const { url, init } = f.writes[0]!;
  expect(url).toBe("https://api.cursor.com/v1/me/secrets/TOKEN");
  expect(init.method).toBe("PUT");
  expect(new Headers(init.headers).get("if-none-match")).toBe("*");
  expect(JSON.parse(String(init.body))).toEqual({ value, repos: row.repos, type: row.type });
  expect(result + f.prompts.join("")).not.toMatch(/fixture-/);
});

it("rotates only the selected ID without sending scope fields", async () => {
  const f = fixture("rotate", () => ok(row));
  expect(await f.run()).toContain("acknowledged");
  const { url, init } = f.writes[0]!;
  expect(url).toContain("?id=" + row.id);
  expect(new Headers(init.headers).has("if-none-match")).toBe(false);
  expect(JSON.parse(String(init.body))).toEqual({ value });
});

it("deletes by ID without prompting for a value", async () => {
  const f = fixture("delete", () => ok({ name: row.name }));
  expect(await f.run()).toContain("Deleted");
  expect(f.prompts).toHaveLength(1);
  expect(f.writes[0]?.url).toContain("?id=" + row.id);
  expect(f.writes[0]?.init.method).toBe("DELETE");
  expect(f.writes[0]?.init.body).toBeUndefined();
});

it.each(["secret_changed", "secret_name_conflict", "secret_scope_conflict", "secret_limit_reached",
  "secret_exists", "personal_secrets_disabled", "repository_access", "user_required"])("sanitizes %s without retry", async code => {
  const f = fixture("create", () => ok({ error: { code, message: value } },
    code === "secret_exists" ? 412 : code.startsWith("secret_") ? 409 : 403), []);
  const message = await f.run().catch((e: Error) => e.message);
  expect(message).toContain(code);
  expect(message).not.toContain(value);
  expect(f.writes).toHaveLength(1);
});

it.each([302, 500, 408])("reports uncertain dispatch for %i", async status => {
  const f = fixture("rotate", () => new Response(value, { status }));
  await expect(f.run()).rejects.toThrow(/^Outcome uncertain/);
  expect(f.writes).toHaveLength(1);
});

it("distinguishes cancellation before and after dispatch", async () => {
  const first = fixture("delete", () => ok({}));
  await expect(first.run("no")).rejects.toThrow("Cancelled");
  expect(first.writes).toHaveLength(0);
  const second = fixture("rotate", () => { second.controller.abort(); return ok(row); });
  await expect(second.run()).rejects.toThrow("uncertain");
  expect(second.writes).toHaveLength(1);
});

it("refuses invalid, unrestricted or changed targets before dispatch", async () => {
  for (const change of [{ name: "token" }, { repos: [] }, { repos: [...row.repos, "github.com/acme/web"] },
    { type: "http_secret" }, { owner: { type: "team" } }, { type: "build_secret" }]) {
    const f = fixture("delete", () => ok({}), [{ ...row, ...change }]);
    await expect(f.run()).rejects.toThrow();
    expect(f.writes).toHaveLength(0);
  }
  const stale = [row];
  const f = fixture("rotate", () => ok(row), stale);
  f.fetch.mockImplementationOnce(async () => ok({ userId: 9, apiKeyName: "test", createdAt: "today" }));
  await expect(f.run()).rejects.toThrow("Preview changed");
  expect(f.writes).toHaveLength(0);
});

it("rejects invalid names, disallowed repositories, credential flags and oversized UTF-8", async () => {
  for (const name of ["1KEY", "a".repeat(256), "http_proxy", "ALL_PROXY", "aCURSOR_SANDBOX", "x/y"]) {
    expect(() => parseTarget(["create", "--name", name, "--repo", "acme/api"], profile)).toThrow();
  }
  for (const repo of ["gitlab.com/acme/api", "acme/web", "*"]) {
    expect(() => parseTarget(["create", "--name", "KEY", "--repo", repo], profile)).toThrow();
  }
  expect(() => parseTarget(["create", ...args, "--value", value], profile)).toThrow();
  const f = fixture("create", () => ok({}), []);
  await expect(f.run("TOKEN", "é".repeat(2049))).rejects.toThrow("4096");
  expect(f.writes).toHaveLength(0);
});

it("includes mixed-case team and URL environment matches in the preview", async () => {
  const environmentId = "8f14e45f-ceea-4e6b-9c3a-1d2e3f4a5b6c";
  const f = fixture("delete", () => ok({ name: row.name }), [row], {
    team: [{ ...row, owner: { type: "team" }, repos: ["github.com/Acme/API"] }],
    environment: [{ ...row, owner: { type: "environment", environmentId }, repos: ["https://github.com/acme/api"] }],
  });
  await f.run();
  expect(f.prompts[0]).toContain("Team fallbacks: " + row.id);
  expect(f.prompts[0]).toContain(environmentId);
});

it("does not promise a runtime substitute from Build-only or unrecognized types", async () => {
  const f = fixture("delete", () => ok({ name: row.name }), [row], {
    team: [{ ...row, owner: { type: "team" }, type: "build_secret" }],
    environment: [{ ...row, owner: { type: "environment" }, type: "future_type" }],
  });
  await f.run();
  expect(f.prompts[0]).toContain("Team fallbacks: none visible");
  expect(f.prompts[0]).toContain("Visible environment overrides: none");
});

it("distinguishes unrecognized ID formats and failures after dispatch", async () => {
  const bad = fixture("rotate", () => ok(row), [{ ...row, id: "foreign" }]);
  await expect(bad.run()).rejects.toThrow("Unrecognized inventory format");
  expect(bad.writes).toHaveLength(0);
  const failedRead = fixture("rotate", () => ok(row));
  failedRead.verifyWith(() => ok({ error: { message: value } }, 403));
  await expect(failedRead.run()).rejects.toThrow("Outcome uncertain");
  expect(failedRead.writes).toHaveLength(1);
});

const noTeam = () => ok({ error: { code: "team_membership_required" } }, 403);

it("reports unavailable team coverage and still checks environments twice", async () => {
  const f = fixture("create", () => ok(row, 201), []);
  f.team(noTeam);
  await expect(f.run()).resolves.toContain(row.id);
  expect(f.prompts[0]).toContain("Team fallbacks: unverified");
  expect(f.fetch.mock.calls.filter(([url]) => url.includes("scope=environment"))).toHaveLength(2);
});

it("blocks other denials, partial team scans and changed team visibility", async () => {
  for (const first of [() => ok({ error: { code: "repository_access" } }, 403),
    () => ok({ items: [], nextCursor: "more" }), () => list([])]) {
    const f = fixture("delete", () => ok({ name: row.name }));
    let calls = 0;
    f.team(() => calls++ === 0 ? first() : noTeam());
    await expect(f.run()).rejects.toThrow();
    expect(f.writes).toHaveLength(0);
  }
});
