import { describe, expect, it } from "vitest";
import { CursorClient } from "../src/client.js";
import { CursorContractError } from "../src/errors.js";
import { bytesFit, readSecretInventory } from "../src/secret-inventory.js";

function clientFor(pages: unknown[]) {
  const requests: URL[] = [];
  const client = new CursorClient({
    apiKey: "sk-test",
    baseUrl: "https://api.example.test",
    fetchImpl: async (input) => {
      const page = pages[requests.length];
      requests.push(new URL(String(input)));
      return Response.json(page);
    },
  });
  return { client, requests };
}

const personal = { scope: "personal" } as const;
const owner = { type: "user", user: { email: "person@example.test" } };
const version = { name: "API_TOKEN", type: "runtime_secret", repos: [], owner };
const fits = bytesFit(10_000);

describe("personal secret inventory", () => {
  it("keeps the user filter on every page and only returns the owner kind", async () => {
    const { client, requests } = clientFor([
      { items: [version], nextCursor: "c1" },
      { items: [], nextCursor: "c2" },
      { items: [{ ...version, name: "OTHER_TOKEN" }], nextCursor: null },
    ]);
    const result = await readSecretInventory(client, personal, { fits });
    expect(result).toMatchObject({ scope: "personal", complete: true, pages: 3, returned: 2 });
    expect(result.items.map((item) => item.owner)).toEqual([{ kind: "user" }, { kind: "user" }]);
    expect(requests.map((url) => url.pathname)).toEqual(Array(3).fill("/v1/secrets"));
    expect(requests.map((url) => Object.fromEntries(url.searchParams))).toEqual([
      { scope: "user", limit: "50" },
      { scope: "user", limit: "50", cursor: "c1" },
      { scope: "user", limit: "50", cursor: "c2" },
    ]);
  });

  it("rejects a later page with an owner outside the personal scope", async () => {
    const { client } = clientFor([
      { items: [version], nextCursor: "c1" },
      { items: [{ ...version, owner: { type: "team" } }], nextCursor: null },
    ]);
    await expect(readSecretInventory(client, personal, { fits })).rejects.toThrow(CursorContractError);
  });

  it("requires repository scope in the response", async () => {
    const { client } = clientFor([
      { items: [{ name: version.name, type: version.type, owner }], nextCursor: null },
    ]);
    await expect(readSecretInventory(client, personal, { fits })).rejects.toThrow(CursorContractError);
  });

  it("retains the cursor for an oversized page after an empty page", async () => {
    const page = {
      items: [{ ...version, type: "http_secret", http: { scheme: "bearer", host: "a.example.test" } }],
      nextCursor: null,
    };
    const { client, requests } = clientFor([{ items: [], nextCursor: "c1" }, page, page]);
    const result = await readSecretInventory(client, personal, { fits: bytesFit(140) });
    expect(result).toEqual({
      scope: "personal",
      items: [],
      returned: 0,
      pages: 1,
      complete: false,
      resumed: false,
      nextCursor: "c1",
      stoppedBecause: "size_budget",
    });
    const resumed = await readSecretInventory(client, { ...personal, cursor: result.nextCursor! }, { fits });
    expect(resumed).toMatchObject({ complete: true, resumed: true, returned: 1 });
    expect(Object.fromEntries(requests[2]!.searchParams)).toEqual({ scope: "user", limit: "50", cursor: "c1" });
  });
});

describe("HTTP secret inventory metadata", () => {
  it.each([
    { scope: "account" },
    personal,
    { scope: "team" },
    { scope: "environment", environmentPublicId: "env-test" },
  ] as const)("allowlists HTTP metadata for $scope", async (request) => {
    const metadata = { scheme: "header", host: "api.example.test", headerName: "x-api-key" };
    const http = {
      ...metadata,
      username: "user-to-drop",
      valuePrefix: "prefix-to-drop",
      placeholder: "placeholder-to-drop",
      headers: { "x-api-key": "header-to-drop" },
      value: "value-to-drop",
      extra: "extra-to-drop",
    };
    const basic = { scheme: "basic", host: "api.example.test" };
    const bearer = { scheme: "bearer", host: "api.example.test" };
    const { client } = clientFor([{
      items: [
        { ...version, type: "http_secret", http },
        { ...version, type: "http_secret", http: { ...basic, username: "user-to-drop" } },
        { ...version, type: "http_secret", http: { ...bearer, headerName: null } },
        { ...version, http },
      ],
      nextCursor: null,
    }]);
    const result = await readSecretInventory(client, request, { fits });
    expect(result.items.map((item) => item.http)).toEqual([metadata, basic, bearer, undefined]);
  });
});
