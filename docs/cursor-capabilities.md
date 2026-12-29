# Cursor capability reference

Baseline checked on 2026-08-28; environment and Build REST coverage updated on
2026-10-08; OpenAPI 1.0.0 paths and fields, SDK pin, Cloud MCP docs, CLI changelog,
and rate limits rechecked on 2026-10-14. OpenAPI paths and fields, steering, Build
and secret writes, SDK pin, local CLI command table, and the docs-site redirect
rechecked on 2026-12-05 (the Cloud MCP census and rate-limit measurements were not
repeated). On 2026-12-20 we compared the [current OpenAPI](https://docs.grok.com/build/agents-window/cloud-agents-openapi.yaml)
(41 paths, 56 operations) with the [older mirror](https://cursor.com/docs-static/cloud-agents-openapi.yaml)
(34 paths, 46 operations). All seven additional paths cover Project membership,
access, invites or chats. This document is organized by Cursor capability,
not by transport. It records what implementers can rely on now and which lifecycle
questions still require bounded discovery. The caller-facing architecture that
consumes these labels is [lifecycle-architecture.md](./lifecycle-architecture.md).

## Evidence labels

| Label | Meaning |
|---|---|
| `documented` | Current official Cursor documentation, OpenAPI, or schema states it. |
| `observed` | This repository measured it against the live service. |
| `uncertain` | The behavior is plausible or advertised, but the required authority or readback is not established. |
| `unavailable` | The capability is absent for the named authority class or explicitly outside this project. |
| `contradicted` | Current authoritative sources disagree; do not silently choose one. |

Authority is separate from evidence:

- `api-key`: the published Cloud Agents v1 API.
- `delegated-run`: Cursor Cloud MCP tools available inside a cloud agent.
- `browser-session`: the signed-in dashboard control plane.
- `admin`: Cursor team/account administration.
- `repo-commit`: `.cursor/environment.json` committed with a repository.
- `cursor-cli`: a locally installed Cursor CLI, authenticated by its own login
  rather than by an API key. Optional, operator-configured by absolute path and
  by checked version. It supports environment reads and separately gated
  publication-to-PR, database Save, and deletion through commands the CLI itself
  advertises. Its command contract is unpublished, so a version nobody
  checked is not assumed to match, and a build whose root help describes an agent
  prompt is treated as having no registered command at all.

Absence from the published API is not proof that Cursor lacks a capability.
Likewise, observing a browser-session request does not make it an acceptable
production integration. Model or agent prose is never a substitute for structured
readback.

## Authoritative sources

| Surface | Source |
|---|---|
| Cloud Agents overview | <https://cursor.com/docs/cloud-agent> |
| API endpoints | <https://cursor.com/docs/cloud-agent/api/endpoints> |
| OpenAPI | <https://docs.grok.com/build/agents-window/cloud-agents-openapi.yaml> |
| Environment setup | <https://cursor.com/docs/cloud-agent/setup> |
| Environment schema | <https://cursor.com/schemas/environment.schema.json> |
| Builds | <https://cursor.com/docs/cloud-agent/builds> |
| Capabilities and Cloud MCP | <https://cursor.com/docs/cloud-agent/capabilities> |
| Settings | <https://cursor.com/docs/cloud-agent/settings> |
| Secrets and network | <https://cursor.com/docs/cloud-agent/security-network> |
| In-VM metadata | <https://cursor.com/docs/cloud-agent/metadata> |
| In-VM OIDC socket | <https://cursor.com/docs/cloud-agent/identity> |
| Self-hosted machines | <https://cursor.com/docs/cloud-agent/self-hosted> |
| CLI commands | <https://cursor.com/docs/cli/reference/parameters> |
| TypeScript SDK | <https://cursor.com/docs/sdk/typescript> |
| SDK package | <https://www.npmjs.com/package/@cursor/sdk> |
| Cloud Agents release notes | <https://cursor.com/docs/release-notes/cloud-agents> |
| API rate limits | <https://cursor.com/docs/api#rate-limits> |

Docs-site redirect (2026-12-05, `observed`). The `cursor.com/docs/*` pages above
now answer `308` and redirect to `docs.grok.com/build/agents-window/...`, an
apparent Grok Build rebrand of the documentation.

On 2026-12-29 the linked Grok OpenAPI still had 41 paths and 56 operations.
The [endpoint guide](https://docs.grok.com/build/agents-window/cloud-agent/api/endpoints#automations)
also documents `GET /v1/automations` and `GET` and `PATCH /v1/automations/{id}`.
These are absent from the specification and outside the MCP tool surface.
The offline checks in `tests/agents.test.ts` and `tests/tools.builds.test.ts`
pin the published launch limits (500 repositories, 20 subagents and five images),
the managed environment request and active Build selection. They detect local
drift against that baseline. Compare both sources during an upstream refresh.

Implementation notes are in [streaming.md](streaming.md). Labels describe
documented or previously observed behavior, not a fresh live-service guarantee.

## Domain glossary

- **Agent:** durable conversation and workspace, identified by `bc-<uuid>`.
- **Run:** one prompt execution, identified by `run-<uuid>`. Execution state
  belongs to the run.
- **Named environment:** a saved Cursor environment selected with
  `env: { type: "cloud", name }`.
- **Environment definition:** install, start, repository, container, snapshot,
  port, terminal, MCP, secret, and network configuration. A repository-owned
  definition lives at `.cursor/environment.json`.
- **Environment version:** a saved revision shown by the dashboard. Cloud MCP
  exposed a public opaque identifier in `environmentVersionPublicId`; Build rows
  also exposed a separate numeric `environmentVersionId`. Mutation contracts
  remain unpublished.
- **Build:** a bootable snapshot prepared by cloning repositories, running
  `install`, and saving disk state.
- **Base snapshot:** the `snapshot` field in the environment schema. It is an
  input to environment preparation, not the same resource as a Build.
- **Active Build:** the prepared Build used by new agents. Exact activation and
  rollback operations are dashboard-documented but not in the published v1 API.
- **Cloud MCP:** Cursor's environment-scoped, delegated diagnostics/setup tools.
  It is not a documented host control plane.

## Agent and run lifecycle

Authority for this section is `api-key` unless stated otherwise.

| Capability | Evidence | Current contract |
|---|---|---|
| Create agent and first run | `documented`, `observed` | `POST /v1/agents` returns both `{ agent, run }`. |
| Follow up | `documented`, `observed` | `POST /v1/agents/{id}/runs`; one active run per agent. |
| Steer a running cloud run | `documented` | `POST /v1/agents/{id}/runs` with `delivery: "steer"` returns `202` and no run object; `delivery` reports `steered` (may include `runId`) or `queued`. `model` and `mode` are rejected with a steer (`validation_error`). `403 feature_unavailable` when steering is unavailable for the account. Use `cursor_steer_run` without a model pin. Delivery can queue another run. |
| Cancel run | `documented`, `observed` | A request, not a guaranteed stop. A second cancel may return `409`; re-read the run. |
| Archive and unarchive | `documented`, `observed` | Idempotent list hygiene. Immediate readback reflects the state. Do not use archive as a capacity-control operation. |
| Delete agent | `documented` | Irreversible. Deletes the agent, transcript, and artifacts, not environment snapshots. |
| List and get agents | `contradicted` | Documentation describes thin list items; the 2026-08-22 live response returned the full agent shape. Schemas remain permissive. |
| List and get runs | `documented`, `observed` | Run status is the execution ledger. Terminal values currently handled are `FINISHED`, `ERROR`, `CANCELLED`, and `EXPIRED`. |
| Named-environment launch | `documented` | Select with `env.type = "cloud"` and `env.name`; explicit `repos` are omitted. This MCP enforces both environment and attached-repository allowlists on readback. |
| Repository launch | `documented`, `observed` | Explicit repositories may include `startingRef`. A reported branch name does not prove a push; only `prUrl` does. |
| No-repository launch | `documented` | Omit all target/source options, or pass `noRepository: true`. Launch-enabled profiles allow this by default; `allowNoRepository: false` opts out. The same policy covers lifecycle access across sessions; readback must show an empty repository list and no named/non-cloud environment. |
| Multi-repository launch | `documented` | Managed launches support up to 500 explicit repositories. This server checks every GitHub repository before launch and verifies the entire returned set before abbreviating the receipt. |
| Usage | `documented`, `observed` | Token usage is published. Live REST responses also returned optional cost. |
| Artifacts | `documented`, `observed` | Agent-scoped files written under the VM artifact directory. The REST API returns a short-lived download URL. |
| Run stream | `documented`, `observed` | Full-history replay plus tail. REST remains the terminal-state authority; see `streaming.md`. After the retention window the endpoint may return `410 stream_expired` (`documented`); resume a dropped stream with `Last-Event-ID`. |
| Agent-wide stream | `documented` | `cursor_tail_agent` reads a bounded excerpt of `GET /v1/agents/{id}/stream` across runs. Event-to-run attribution is unknown. |
| Projects | `documented` | People and service accounts may create Projects, starting a coordinator run. Joining and managing invites require a user key. Chat endpoints require a service account and expose its own chats. [Project API](https://docs.grok.com/build/agents-window/cloud-agent/api/endpoints#projects). Outside current tools. |
| Webhooks on v1 | `documented` | Still "coming soon" on 2026-10-14; no webhook contract to implement. |
| Steering via the SDK | `contradicted` | The [SDK changelog](https://docs.grok.com/build/agents-window/sdk/changelog) confirms cloud steering since 1.4.0 and 1.6.1 includes cloud steering types. The TypeScript guide still describes local-only steering. |
| Automatic PR creation | `contradicted`, `observed` | The [November 9 product changelog](https://grok.com/product/build/changelog#web) describes default PR creation. OpenAPI defaults `autoCreatePR` to false. This server explicitly sends its resolved value.  On 2026-10-14, three `autoCreatePR: true` runs on one repository pushed branches but opened no PR, with or without `skipReviewerRequest`. Agent reads carried an undocumented `openAsCursorGithubApp: false`. Cause unconfirmed; `skipReviewerRequest` is verified only through readback. |
| Non-GitHub repository hosts | `contradicted` | The endpoint page documents GitHub (Cloud and Enterprise Server), GitLab (Cloud and self-hosted), Bitbucket Cloud, and Azure DevOps; OpenAPI `RepoConfig.url` describes GitHub. Separately, this MCP's repository policy accepts only `github.com`, so a local rejection says nothing about upstream support. |
| Replay retention | `uncertain` | Capture replay early with `cursor_export_run`. A retention duration without an established epoch is not an expiration deadline; upstream retention is not guaranteed by this server. |

**Create and follow-up fields (OpenAPI 1.0.0, rechecked 2026-12-05).** The
`CreateAgentRequest` fields below are `documented`. The last column is this MCP's support.

| Field | Documented limits | MCP status |
|---|---|---|
| `prompt.images` | At most 5, 15 MB each | Implemented, including local `path` files from the server's working directory |
| `skipReviewerRequest` | Only with `autoCreatePR` | Implemented |
| `customSubagents` | At most 20; create-only | Implemented. OpenAPI lists `Agent.customSubagents` on reads, but a live `GET /v1/agents/{id}` on 2026-10-14 omitted it; only the create response echoes it (`contradicted`). |
| `mcpServers` | At most 50; a follow-up override applies only to that run | Deferred: definitions can carry credentials into host transcripts, and command allowlists cannot constrain arbitrary `npx` arguments. Needs a policy design. |
| `envVars` | At most 50. Beta create-time variables can be silently ignored. Follow-up variables apply for one run. | Deferred. The SDK restricts client IDs, while REST describes ignoring variables on an ID conflict. |
| `env.type` | `cloud`, `pool`, or `machine` | Only `cloud` is used; `pool` and `machine` are self-hosted and out of scope. |

Only `envVars` is labelled beta in the OpenAPI schema on 2026-12-05
(`documented`); `mcpServers` is not.

**Recovery and follow-up limits.** Read existing output promptly when a launch
fails; do not assume a quota error makes existing output unavailable or guarantees
that it remains readable. See the [recovery guide](reference.md#recovering-evidence-from-a-stopped-run).
OpenAPI `FollowupRunRequest` defines `model` (alongside `mcpServers`, `envVars`, and
`mode`; `documented`, rechecked 2026-12-05), and the published
[`@cursor/sdk@1.0.31` cloud implementation](https://cdn.jsdelivr.net/npm/@cursor/sdk@1.0.31/dist/esm/642.js)
sends it on the same runs POST (`client-code-derived`; the omission this note
once recorded came from the older schema). The MCP forwards explicit
selections and profile pins on follow-ups. Request acceptance alone is not proof
of the executed model; the SDK also echoes its client selection into run/result
model fields. Account-specific behavior must be validated before claiming it.

## Agent status

The published two-value `ACTIVE | ARCHIVED` enum does not cover the `IDLE`
value the adapter must also accept. Treat that enum as incomplete.

Parse agent status as an open string. Treat `IDLE` as agent/machine or follow-up
eligibility, never as successful run completion. Run status remains the execution
ledger, and `ARCHIVED` remains the archival state.

## Terminal access to Cloud Agent VMs

The optional [terminal tools](terminal.md) run commands and manage interactive
shells on existing Cursor-hosted Cloud Agent VMs. Command execution returns output
and structured exit status. Interactive sessions support input, control keys,
resizing, and explicit reconnection. Multiple VMs can be addressed independently.

Terminal operations connect to the VM without starting an agent run or requiring
Cursor IDE. They use the configured API key and explicit terminal/profile
permissions. Use `cursor_vm_status` to check access to the selected VM.

A stopped agent run does not necessarily mean its VM is unavailable. Use `cursor_vm_status`
to check access and `cursor_vm_wake` to request recovery when appropriate.
Wake restores a dropped terminal connection on a VM that is still running.
`observed` 2026-12-05: it also resumed a suspended VM three times, within 5
seconds each, although on 2026-11-14 it did not. An agent run resumes one either way
(`cursor_vm_keep_awake`, or `cursor_create_run` with a minimal prompt). When an
acknowledged wake's readiness wait reaches its deadline without confirming the
terminal ready, the result says the VM is probably suspended and names the next
step: check `cursor_vm_status`, and send an agent run only if it still reports
`gateway_unavailable`. A cancelled wait or another failure, such as a 403, reports
its own outcome instead. Wake does not start an agent run or
guarantee that a machine or its processes survived. Run status, API throttling, model usage limits, and VM availability are
separate conditions.

Output retention is bounded. Interactive sessions can reconnect within the same
MCP process, but restarting MCP discards its terminal handles and retained output.
For jobs that must outlive that process, verify detached tmux support on the image first.
Save output and exit status to VM files. Neither tmux nor VM-local files
guarantee survival after machine loss. See [terminal behavior and limitations](terminal.md)
for configuration, cleanup, output paging, and recovery details.

## Environment definitions

Authority is `repo-commit` for `.cursor/environment.json`, and
`browser-session` for saved personal/team environments.

Cursor documents three setup paths:

1. agent-led setup,
2. a saved snapshot,
3. `.cursor/environment.json`.

The documented resolution order is repository definition, personal saved
environment, then team saved environment. The repository definition wins when
present.

The environment schema reviewed on 2026-09-07 includes:

- `name`, `user`, `install`, and `start`;
- `repositoryDependencies` and `clone` settings for shallow, filtered, or bundle-assisted clones;
- `disableAllMcpServers` and `mcpServerAllowlist`;
- `ports` and `terminals`;
- `egressAllowlist` and `egressMode`;
- `chromeExecutablePath` and `enable_testing`;
- container `image`, and `build` with `dockerfile`, `dockerfileContents`, or both,
  plus optional `build.context`;
- `snapshot` and `agentCanUpdateSnapshot`.

The schema permits comments and rejects unknown properties. Paths are relative to
`.cursor`; `.`, `./`, and `..` refer to the repository root.

| Phase | Evidence | Contract |
|---|---|---|
| `install` | `documented` | Runs while preparing a Build. It must be idempotent and should perform expensive setup. |
| `start` | `documented` | Runs for each agent start. Use it for lightweight services and session preparation. |
| `terminals` | `documented` | Commands started for each agent in managed terminal sessions. |

The environment schema's older description of `install` as a VM-start command is
`contradicted` by the current Builds documentation. Implement against the Builds
phase model.

## Builds and snapshots

The public API (OpenAPI 1.0.0, rechecked 2026-12-05) documents `/v1/environments`
list/create, environment get/update/delete, history, Build list/start,
`builds/active`, `builds/{buildId}`, and `builds/{buildId}/logs`. There is no
top-level `/v1/builds`. The catalog and configuration tools use the environment
and Build reads with the configured API key. Configuration bodies are summarized
as digests. The Build start endpoint accepts `draft` and `refs`; a non-default
branch in `refs` requires `draft: true`. The adapter supports confirmed drafts and gated non-draft rebuilds. No Build activation, cancellation, rollback, or restore endpoint is
published (`unavailable` for the `api-key` authority).

| Capability | Documented surface | Evidence |
|---|---|---|
| Prepare a Build | Cursor service | `documented` |
| Recurring Build | Dashboard/environment schedule | `documented` |
| Configuration-change Build | Save environment or change relevant configuration | `documented` |
| Non-draft manual Build | Public API or dashboard | `documented`; `POST /v1/environments/{id}/builds` with no body or `{}` builds every default branch. `cursor_trigger_build` with `kind: rebuild` requires activation permission and explicit non-draft confirmation. `manual` returns owner guidance. |
| Draft Build | Public API | `documented`. The MCP sends `{"draft":true}` once to `POST /v1/environments/{id}/builds`. The receipt names the Build and its environment. Read the exact Build for status, source, and draft flag. |
| Historical delegated draft trigger | Cloud MCP | `observed` in August 2026. `trigger-environment-build` operated inside the run's own environment. |
| List / get Builds | Public API | `documented`, `observed`; implemented by `cursor_list_builds` and `cursor_get_build` |
| Active boot selection | Public API | `documented`, `observed`; `cursor_get_active_build` returns a Build id or the default image |
| Build logs | Public API; Cloud MCP | `documented`: `GET /v1/environments/{id}/builds/{buildId}/logs`, cursor-paged until `complete`; logs are kept 10 days. `cursor_get_build_logs` reads this REST endpoint with the configured API key, no longer through a delegated run. The text body is off unless `includeText` is set, and text is gated by repository scope (`403 repository_access` for a limited key). The Cloud MCP `environment-build-logs` read was the earlier route. |
| Skip unchanged recurring Build | Cursor service | `documented`, `observed` |
| Cancel in-progress Build | Dashboard | `documented`; absent from a live delegated tool census. `unavailable` for the API-key surface: no cancel endpoint in OpenAPI on 2026-12-05, and no published SDK authority. |
| Activate/deactivate Build | Dashboard | `documented`, `browser-session`; `unavailable` for the API-key surface (no endpoint on 2026-12-05); absent from the live tool census. Only Builds from every repository's default branch are promotable, and **delegated** Build rows expose no promotability flag, ref, or commit SHA |
| Start from a specific Build | Dashboard | `documented`; a per-run boot override, not environment-wide activation. API-key contract `uncertain` |
| Restore environment version | Dashboard | `documented`, `browser-session`; "Restore from version history to make a prior environment version active again". `unavailable` for the API-key surface (no restore or rollback endpoint on 2026-12-05); absent from the live tool census |
| Delete environment | Public API | `documented`: `DELETE /v1/environments/{id}` permanently deletes the environment. The MCP supports [separately authorized personal deletion](reference.md#delete-a-personal-environment). |
| Configure base snapshot | Environment schema and setup UI | `documented`; this is an environment-definition input |
| Take/check snapshot operation | Cloud MCP | `documented`; check requires a snapshot-operation id, which a read-only inspection may not have |
| Save proposed install/start | Public environment create/update; configured adapter or dashboard Save | The MCP supports [opt-in personal PATCH](reference.md#conditional-rest-save). Use `cursor_create_environment` for separately authorized personal creation. Its configured Save path retains its grants and readback. Cloud MCP proposal is not persistence; repository-file environments use `repo-commit`. See [the operation reference](./reference.md#tools). |

Builds preserve disk state, not running processes, shell exports, or in-memory
caches. A failed Build does not displace the last successful active Build.
Recurring Builds can be skipped when relevant inputs did not change; manual and
configuration-triggered Builds still run.

The public Build schema lists `IN_PROGRESS`, `SUCCEEDED`, `FAILED`, `CANCELLED`,
and `SKIPPED`; the adapter preserves unknown future strings. Delegated filtering
also accepts `CANCELLED`, although the delegated surface has no cancel operation.
Skipping is encoded in `status`; public failure data is also projected as
`failureType` for existing consumers.

Build trigger, monitoring, log, and cancellation semantics are recorded in
[environment-build-operations.md](./environment-build-operations.md).

## Cloud MCP

Authority is `delegated-run`. Cursor documents environment and run diagnostics,
Build inspection and triggering, environment proposals, and snapshot operations.
Team administrators can disable the server. Members see their own runs; the
page's access table also lets team admins read other members' runs in
repositories and environments the admin can access (`documented`, not live-verified).

The delegated adapter handles the following environment-scoped tools:

- `environment.environmentPublicId` and
  `environment.environmentVersionPublicId`;
- current-run Build provenance at `environment-info.build.buildId`;
- Build-list fields including `buildId`, `environmentVersionId`, `source`,
  `triggerType`, `status`, `userFacingSnapshotId`, and `hasMore`;
- no fields named `active`, `latest`, or `currentRun`;
- no repository commit SHA in the Cloud MCP Build objects;
- Build logs as text rather than a stable structured log schema.

See [cloud-mcp-environment-read-model.md](./cloud-mcp-environment-read-model.md)
for the sanitized shapes and authority boundaries.

Important boundary: proposing environment JSON is not equivalent to saving a
personal/team environment. Cloud MCP tool names also do not establish reusable
host routes or API-key authentication.

Four things stay separate: a **proposal** records review state; a **Save** is an
persisted configuration change through a compatible CLI or the owner dashboard;
a **repository commit** is the
configuration of record for repository-file managed environments; and
`trigger-environment-build` with `environmentJson` records config durably on that
Build only, never on active settings. `environment-info.environmentJson` can be
withheld as owner-restricted, in which case saved configuration is not readable
by a delegated run at all.

A 2026-08-29 live tool census counted 14 advertised tools, adding
`get-message-queue` to the previously recorded inventory of 13. The census, not
the documentation page, is the authority for whether an operation is absent.
On 2026-10-14 the capabilities page lists 14 tools including `rename-chat` and
not `get-message-queue`: `contradicted` against the census until a new live
census.

Current Cloud MCP coverage does not establish host-side Save, Build
activation/deactivation, Build cancellation, environment restore, or rollback.
Build cancellation is now absent from a live census, not merely undocumented.
The configured Cursor CLI supplies a separate, gated database Save path with
configuration readback. The other operations remain structured owner actions;
Cloud MCP coverage alone does not establish a host contract for them.

See
[environment-control-plane-contract.md](./environment-control-plane-contract.md)
for the per-action authority matrix, proposal-versus-persistence boundary, and
residual owner-action contract.

## Selected workspace and account controls

This MCP exposes those controls as one Workspace Controls surface
(`cursor_list_workspace_controls`, `cursor_inspect_workspace`,
`cursor_get_workspace_control`). Writes appear as catalog rows, never as a verb. Tool names stay
stable if an internal integration changes. Only the four API-key reads below are
`supported` operations; the rest return explicit `unverified`, `unsupported`, or
`unavailable-on-plan` results rather than guessed dashboard routes.

| Capability | Authority | Evidence |
|---|---|---|
| Current API-key identity | `api-key` | `GET /v1/me`, `documented`, `observed` |
| Models | `api-key` | `GET /v1/models`, `documented`, `observed` |
| Connected repositories | `api-key` | `GET /v1/repositories`, `documented`, `observed` |
| Default model/repository/base branch | `browser-session` | Dashboard-documented; programmatic contract `uncertain` |
| Network mode and allowlist | `browser-session`, `admin` | Dashboard-documented; programmatic contract `uncertain` |
| Secret names and classes | `api-key` (REST), `browser-session`, `admin` | `documented`: `GET /v1/secrets`, `GET /v1/environments/{id}/secrets`, `GET /v1/team/secrets`, plus `PUT`/`DELETE` on `/v1/environments/{id}/secrets/{name}`, `/v1/team/secrets/{name}`, and personal `/v1/me/secrets/{name}`. Lists omit values. Team secrets and team environments accept Build Secrets. Personal scopes reject setting them. HTTP secrets support a host-bound bearer, basic or custom header. For writes, select a version with `?id=` or use `If-None-Match: *` to create only (412 on conflict). Secret 403 codes include `feature_unavailable` and `key_not_supported` (`grok_` API keys). Workspace Controls reads the name inventory. The separate [operator CLI](secret-management.md) manages repository-scoped personal runtime secrets. The HTTP guide disputes API write availability. Values are never an MCP read surface. |
| Sub-tokens | `api-key` | `POST /v1/sub-tokens` (`documented`) issues a one-hour user-scoped token for My Machines workers. Self-hosted, so out of scope. |
| MCP policy | `browser-session`, `admin` | Dashboard-documented; programmatic contract `uncertain` |
| Team follow-up policy | `admin` | Separate team/admin surface |
| Slack integration and notifications | `browser-session`, `admin` | Out of the initial lifecycle implementation scope |

Cursor CLI bundle (2026-12-20, `observed`). Installed CLI
2026.12.15-99da7c2 (Cursor.app 3.35.11). Registration is feature-gated. `agent env` offers `list`, `get <repoUrl>`,
`deploy <file>`, and `delete <publicId>`; there is no `save` or `publish`
subcommand. `env` is hidden from root help, as are the `cloud` (list, get,
transcript) and `automations` commands. The adapter's `save` and `publish`
mappings therefore have no matching command on this build, and `deploy` remains
unmapped; the version check that gates use applies.

Cursor CLI drift (2026-10-14). The CLI changelog for v2026.10.08 says
`agent env deploy` accepts comments and trailing commas. The local 2026.10.01
bundle contains `env deploy` (TEAM or PERSONAL save) behind a feature gate, and
its root help lists no `env` command (`observed`). The adapter in
`src/cursor-cli.ts` maps get, list, publish, save, and delete only, so `deploy` is
unmapped. The October release notes also allow trailing commas in environment
files while the schema still declares `allowTrailingCommas: false`
(`contradicted`; documented by release notes). The September notes make Builds
mandatory. Neither note establishes a REST operation; do not infer one.

Self-hosted pools, workers, claims, billing administration, and Cursor Origin are
outside the current project scope.

## `@cursor/sdk` coverage

On 2026-12-20 both [npm](https://registry.npmjs.org/@cursor%2fsdk) and
[PyPI](https://pypi.org/project/cursor-sdk/1.6.1/) listed 1.6.1, published
December 18. The TypeScript package includes Projects, agent lifecycle,
run streaming and steering, usage and artifact methods. SDK metadata support
does not establish REST support. This server checks metadata readback.

This MCP uses its HTTP client for authentication, retries, timeouts, origin
checks, and schema validation. Small text artifacts can be read directly or callers can request a presigned URL.
The SDK is not a project dependency.

## Advisory refresh checklist

Upstream drift is reported; it does not block unrelated development.

1. Re-fetch the official sources above.
2. Diff OpenAPI paths, create-agent fields, status schemas, usage fields, and
   rate-limit documentation. Include `/v1/secrets`, team and personal secrets,
   `/v1/projects`, `/v1/agents/{id}/stream`, and `/v1/sub-tokens`. If the
   `cursor.com/docs/*` pages still redirect to `docs.grok.com`, record the new
   page URLs.
3. Run `npm view @cursor/sdk version engines dist.unpackedSize dist-tags --json`.
4. Re-check SDK coverage for usage, artifacts, stream, named environments, and
   any new environment/Build methods.
5. Re-fetch the environment schema and compare phase descriptions with the
   Builds documentation.
6. Re-check Cloud MCP tools and Build trigger/activation/restore documentation.
   Run a live census when the documented tool list disagrees with the last one.
7. Re-check the CLI changelog for `agent env` commands, the Cloud Agents release
   notes, and Codex's default MCP tool timeout (see [setup](setup.md#codex)).
8. Reconcile changes with dated live evidence without overwriting the evidence.
9. Keep contradictions labeled until an authoritative source or bounded live
   probe resolves them.

Do not refresh by triggering Builds, saving environments, activating versions,
or inspecting secrets.

## Rate limits

[Published limits](https://docs.grok.com/build/agents-window/api#rate-limits)
checked 2026-12-20 apply across keys for the same user or service account.
Teams can have overrides. The minute/hour defaults include agent reads
300/6,000, archive and unarchive each 100/1,000, follow-ups and steering
30/300, run streams 20/600, agent streams 60/600 and repositories 5/30.

Historical measurements on 2026-09-25 used one API key.

| Endpoint (as named in the 429 body) | Limit | Evidence |
|---|---|---|
| `get_agent_status` (`GET /v1/agents/{id}`) | 300 requests/min | 429 at request 302 in one minute, 16 in flight |
| `archive_agent` (`POST /v1/agents/{id}/archive`) | 100 requests/min | 429 at request 101, 8 in flight |
| `unarchive_agent` | not measured | |

Limits are per endpoint. `x-ratelimit-limit`, `x-ratelimit-remaining`, `x-ratelimit-reset`
and `retry-after` (31-41 s observed) appeared only on a 429, never on success. OpenAPI
(`documented`, 2026-12-05) lists `Retry-After` and `X-RateLimit-Limit`, `-Remaining`,
and `-Reset` on the 429 response. Sequential
calls stayed latency-bound (about 60 reads or 42 writes per minute) and were never limited.
The bulk job defaults in
[reference.md](reference.md) derive from these figures.
