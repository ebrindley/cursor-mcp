import { CursorClient } from "../../src/client.js";

export const draftEnvironment = {
  id: "env-public", name: "example-environment", owner: "personal",
  repos: [{ url: "https://github.com/ExampleOrg/ExampleRepo" }],
  createdAt: "2026-11-01", updatedAt: "2026-11-02", versionId: "version-1",
};
export const buildPath = "/v1/environments/env-public/builds";
export const draftRow = {
  id: "bld-draft", environmentId: draftEnvironment.id, draft: true, status: "SUCCEEDED",
  trigger: "MANUAL", source: "API", requestedRefs: [], repoCommits: [],
  createdAt: "2026-11-03T00:01:00Z", updatedAt: "2026-11-03T00:02:00Z",
};

/** Record every HTTP attempt, including any unexpected agent launch or retrigger. */
export function draftApi(overrides: Record<string, unknown> = {}) {
  const routes: Record<string, unknown> = {
    "GET /v1/environments/env-public": draftEnvironment,
    [`GET ${buildPath}?limit=100`]: { items: [] },
    [`GET ${buildPath}?status=IN_PROGRESS&limit=1`]: { items: [] },
    "GET /v1/agents?limit=100&includeArchived=false": { items: [] },
    [`POST ${buildPath}`]: { id: draftRow.id, environmentId: draftRow.environmentId },
    [`GET ${buildPath}/${draftRow.id}`]: draftRow,
    ...overrides,
  };
  const calls: { route: string; body?: unknown }[] = [];
  const client = new CursorClient({
    apiKey: "test", baseUrl: "https://example.test", sleepImpl: async () => {},
    fetchImpl: async (input, init) => {
      const url = new URL(String(input));
      const route = `${init?.method ?? "GET"} ${url.pathname}${url.search}`;
      calls.push({ route, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
      if (!(route in routes)) throw new Error("Unexpected request: " + route);
      const reply = routes[route];
      const response = typeof reply === "function" ? await reply() : reply;
      if (response instanceof Error) throw response;
      if (response instanceof Response) return response.clone();
      return Response.json(response, { status: init?.method === "POST" ? 202 : 200 });
    },
  });
  return { client, calls, writes: () => calls.filter(call => !call.route.startsWith("GET ")) };
}
