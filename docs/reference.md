# Cursor Cloud Agents & VMs: technical reference

The [waiting standard](waiting.md) defines shared budgets, cancellation, and uncertain outcomes.

[Installation and first task](../README.md).

The display name describes the integration's domain. It does not mean every tool
launches a VM or has only remote effects. Use the [execution-selection rule](#local-cursor-or-cloud-agents)
to distinguish general local Cursor work from Cloud Agent management. Technical
identities (`cursor-mcp`, the `cursor` registration key and `cursor_*` tool names)
remain stable; display titles and descriptions are presentation metadata.

## Local Cursor or Cloud Agents?

Choosing Composer, a repository, a PR, or a branch does not by itself choose where
the work runs. Honor the user's selected execution surface and established context.

| Request or context | Execution surface |
|---|---|
| Explicit local Cursor CLI or local-only working state | The intended local environment |
| Explicit Cloud Agent/VM request, selection of this integration, or an identified cloud agent | The corresponding MCP operation |
| Follow-up to an existing cloud agent | That agent's existing workspace |
| Model, repository, PR or branch name without execution context | Use established context, or clarify once |
| Local CLI or requested local model unavailable | Report the limitation; do not silently launch a Cloud Agent |

For local Cursor work outside Cursor, use the installed Cursor CLI (`agent` in
[Cursor's current documentation](https://cursor.com/docs/cli/installation);
some installations expose `cursor-agent`). When already working inside Cursor,
use its existing local execution mechanism rather than launching a redundant copy.
Honor explicit requests for a separate agent or model.

A new repository-backed Cloud Agent does not automatically receive local-only
files or unpushed changes. Once cloud execution is selected, resolve the appropriate
Git remote and available revision. A Cloud Agent model catalog does not establish
local CLI availability or defaults.

Some MCP tools inspect local environment files or make local judgments. Others use
a configured local CLI to read or change Cursor account state, or launch remote
diagnostics. See the [tool authority table](#tools); a local process need not have
only local effects.

The display title, server instructions and tool descriptions clarify these
boundaries. The registration key `cursor` and `cursor_*` tool names stay unchanged,
so some clients still show the shorter name. This is guidance, not an execution
router or a guarantee of correct assistant selection. Existing host approvals
and server policy remain the execution controls; this change adds no gate.

## Design

**One tool per Cursor capability.** Callers see Agent Lifecycle, Environment
Definition, Environment Operations, and Workspace Controls — not REST, SDK,
Cloud MCP, or dashboard boundaries. Atomic tools stay the contract. A bounded
in-process workflow may compose them; it stores nothing and does not replace
them. What Cursor can do, the tools do, including when the honest answer is a
structured owner-action residual.

**Terse tool descriptions.** Tool definitions sit in the client's context on every
request, and prose is the dominant cost there — measured at roughly 350 tokens per tool
for a chatty description against about 105 for a one-liner. Guidance lives here instead.
Server instructions and focused scope descriptions carry the local/cloud boundary;
titles are an additional UI aid that a client may omit. This guidance does not
replace the existing permission controls or guarantee the assistant's tool choice.

**stdio only.** No HTTP transport, so no port, no CORS surface, no unauthenticated
endpoint.

**A thin HTTP client.** The transport handles authentication, retries, timeouts,
origin checks, and parsing consistently across endpoints. Runtime dependencies
are `@modelcontextprotocol/sdk` and `zod`; `@cursor/sdk` is not a dependency. See
[cursor-capabilities.md](cursor-capabilities.md#cursorsdk-coverage) for dated SDK
coverage.

**Untrusted by default.** Everything Cursor returns passes through one envelope
(`src/untrusted.ts`) that labels its source, strips control and invisible characters, and
caps its size — and every tool returns through one builder (`src/tools/result.ts`) so
there is no second path. That includes error text and `structuredContent`, both of which
reach the model just as surely as the summary does. `maxResponseBytes` is one budget for
the whole structured payload, not a per-string limit, and a truncation is always reported
rather than silent. This server's own policy refusals keep the fence, because they can
quote values Cursor supplied, but carry a header saying the refusal is this server's. Required fields are emitted before optional free text, and sanitized
structured output is validated before it reaches the MCP SDK. This reduces
prompt-injection risk; it
does not eliminate it. Repository contents, PR text, and agent output are all written by
parties outside your control.

## Guardrails

The server enforces policy independently of client-specific approval hooks.

**The policy file — holds everywhere.** Operator-owned, read once at startup, never
writable by a tool. Default location `~/.config/cursor-mcp/policy.json`, overridable with
`CURSOR_MCP_POLICY`. See `policy.example.json`.

- `deleteEnabled` — permanent deletion is off unless you turn it on, *including* under
  `tools: ["*"]`. It is a second gate behind the allowlist, keyed on the tool's
  `destructiveHint` annotation rather than a name list, so `cursor_delete_agent` simply does
  not appear until you set it. Archive is reversible and suits VMs you will reuse; delete
  is permanent and is the normal end for a finished VM. Delete runs under a separate
  [cleanup profile](#the-cleanup-profile) rather than the everyday one.
- `activationEnabled` — a second gate, off by default, for one operation: the non-draft
  rebuild (`cursor_trigger_build` with `kind: "rebuild"`), whose successful Build is what new
  agents boot from. It also needs `confirmNonDraft: true` on the call, and the handler
  refuses without either before it reads anything. It does not enable Build activation,
  deactivation, or rollback, which stay owner actions.
- `exportRoot` — an absolute directory where `cursor_export_run` may write. Absent is the
  normal state and means that tool is not registered at all, so no run replay can reach
  this filesystem; `CURSOR_MCP_EXPORT_ROOT` is the environment equivalent, and the policy
  field wins. It is not a second gate like `deleteEnabled` but the other half of one: the
  profile must also name the tool, because `read:*` is a grant to read Cursor and never a
  grant to write local files. A relative path is refused rather than resolved against
  whatever directory the host happened to launch the server in.
- `cursorCli` — the optional adapter used by environment publication, Save, and deletion.
  The adapter reads the command shape from `env --help`, whether root help lists `env`
  or hides it (CLI 2026.11.22 does either, depending on a feature gate). Readiness always
  probes `env --help` and accepts only genuine env help (its own usage line and a `list`
  subcommand); aliased root entries such as `status|whoami` count under their primary
  name. That build lists `list`, `get <repoUrl>`, `deploy` and `delete`, has no `save` or
  `publish`, and takes `--format` where earlier builds took `--output`, so the identity
  check uses `status --format json` and reads the account from `userInfo.email`. Publish, Save and delete are refused
  there with `CLI_FEATURE_GATED`, before any list or write: `deploy` is not used as a
  substitute write path, and `get` takes a repository URL rather than a public id. Read
  environments over REST instead. A build whose `env` help lists `save` or
  `publish`, or whose `env --help` cannot be read, keeps the checked `--output` shape.
  Saved-environment discovery and configuration reads use REST without this adapter.
  Present grants nothing on its own: `environmentReads`, `publishEnabled`,
  `databaseSaveEnabled`, and `deleteEnabled` are independent gates inside the block;
  `teamWritesEnabled` is an additional gate for team scope. The legacy
  `environmentWrites` field grants no operation.
  `path` must be absolute — a bare name would let whatever is first on your `PATH` answer as
  the Cursor CLI — and `compatibleVersions` is an explicit list of versions you checked,
  because the CLI's environment commands are not a published contract.
- Profile `model` optionally pins the supervisor for ordinary launches and internal
  environment delegates and follow-up runs. Accepts a model ID string or
  `{ "id": "...", "params": [{ "id": "...", "value": "..." }] }`.
  Conflicting per-call selections (including parameters) are refused before POST.
  An omitted pin leaves callers free to select a model. `modelRequested` records
  the sent choice, never verified model execution. Follow-up selection uses the
  REST field sent by the published Cursor SDK; see the capability evidence below.
- `profiles` — named sets of approved operations. Once a policy file exists, every call
  runs under a profile or it does not run; there is no ambient authority. A profile pins
  the repositories it may target, the named environments it may target, the tools it may
  invoke, and optionally `autoCreatePR`. Existing-agent reads and mutations use the same
  repository boundary; an agent spanning multiple repositories is permitted only when
  every repository is named by the profile. Selecting a named environment is a
  secrets-and-egress grant, not just VM routing.
- **An empty list permits nothing.** Widening is always
  explicit: `tools` accepts `"*"` for everything and `"read:*"` for every read-only tool,
  and is required rather than defaulted, so the operator states intent. `repos` accepts
  `"*"`, meaning any repository Cursor lets the API key use; `environmentAccess: "account"` permits environments available to the account.
  Without account access, `environments` is an explicit name list and an omitted
  list permits no named environments. Account access preserves declared identity pins.
- **`repos: ["*"]` makes Cursor's boundary the boundary.** Cursor already limits a launch
  to the repositories its GitHub installation grants, so when that installation covers a
  whole account an explicit list is a line drawn through your own repositories, and every
  repository connected after the file was written is silently unlaunchable until the file
  is edited and the server restarted. The wildcard grants repository scope to every
  operation the profile permits — launches, follow-ups, *and existing-agent reads*, which
  the repository boundary also governs and which no client hook confirms — for present and
  future repositories alike. Keep an explicit list when you want a narrower line than the
  installation's, and especially in a client with no confirmation step. References are
  still canonicalized under the wildcard, so a malformed or credentialed URL is refused as
  before, and the launch readback still requires the created agent's repositories to match
  the requested set.
- Each `environments` entry is either a bare name — the legacy form, still valid — or a
  binding `{ "name", "publicId", "scope", "repos" }`. `scope` is `personal` or `team`.
  `publicId` is the authoritative `environmentPublicId` declared out of band, so a call
  naming a different one is refused rather than trusted. A binding's `repos` *narrows* the
  profile's repository list for that environment and can never widen it; a repository the
  profile does not name stops startup. Under a `"*"` profile a binding without `repos`
  inherits the wildcard, a binding with `repos` is exactly that list, and `"*"` inside a
  binding's own `repos` stops startup.
- **Profile selection is per process.** The server runs under `defaultProfile` unless
  `CURSOR_MCP_PROFILE=<name>` is set when it starts, in which case it runs under
  `profiles.<name>`. Unset or empty means `defaultProfile`. The name is matched
  exactly, with no trimming, so a name the policy does not define (including a value of
  only spaces) stops startup and lists the profile names that exist; so does naming a
  profile when there is no policy file. There is no per-call switch: one process serves
  one profile.
  `deleteEnabled` and every other gate apply to the selected profile unchanged, and
  `doctor` reports the selected profile when the variable is set in its environment.
- Enforcement is at **registration**: a tool the active profile does not permit is never
  registered, so it never appears in `tools/list` and cannot be called. It also costs the
  client no context.
- Fail-closed: no policy file at the default location means read-only. A configured policy
  path that is missing, a present policy without `defaultProfile`, or any invalid policy
  stops startup, so a typo can never quietly widen authority. A profile that permits *no*
  tools also stops
  startup — serving an empty tool list makes a client report the server as broken, so it is
  treated as the misconfiguration it is.

#### The cleanup profile

The everyday profile names no deletion tool, and `setup` refuses to add one next to
terminal execution. `setup --cleanup-profile` adds a second profile, named `cleanup`,
for removing finished VMs:

```bash
node dist/bin.js setup --cleanup-profile --preview
node dist/bin.js setup --cleanup-profile --yes
```

It works on its own against an existing policy. It sets `repos: ["*"]`,
`environmentAccess: "account"` and `allowNoRepository: true`, names exactly the agent
listing, artifact listing, bulk job and `cursor_delete_agent` tools, replaces any earlier
`cleanup` profile, and sets `deleteEnabled: true`. No other profile and not
`defaultProfile` changes. It is refused when `defaultProfile` is `cleanup`, and when
`deleteEnabled` is off and turning it on would widen another profile (see below).
Without a policy file it creates the everyday policy as well.

Run a process under it with `CURSOR_MCP_PROFILE=cleanup`. It is meant for a private
helper process that shows the preview and requires human confirmation before
starting a delete job. Do not register it as a server on a
model-facing client: the model could then pass `confirm: true` itself.

`deleteEnabled` is one switch for every profile, so setup refuses to turn it on when that
would widen another profile. In the current tool set, `deleteEnabled` unlocks deletion
tools, terminal `execute`, `session_create` and `session_input`, and `overwrite` on
`cursor_vm_put_file`. If any other profile names one of those, setup lists the profile
and the tools and stops; review them and set `deleteEnabled` yourself, or remove the
tools, then rerun.

There is deliberately no cap on concurrent agents. One was specified and removed: the
server keeps no durable state, Cursor cannot attribute an existing agent to a profile, and
the field would have looked like a control while enforcing nothing. The only state held at
all is in-process: the agent allowlist cache and the resume handles for delegated
environment reads, both of which a restart discards (a stale resume handle is refused, not
guessed at).

**Optional client hooks.** An operator may separately configure a Claude Code
`PreToolUse` hook to ask before mutating `cursor_*` calls. This repository does not
install that hook. Server policy remains the permission boundary across clients.

`cursor_create_agent` always sends a client `agentId` and echoes it as `requestedAgentId`.
Cursor documents that replaying the same id returns `409 agent_id_conflict` instead of a
second agent — so pass your own `bc-<uuid>` whenever the call might be retried, and reuse it
on the retry. An id minted for you when you omit one is new on every call and protects
nothing across retries. `agentIdHonored: false` means Cursor did not use the id you sent, so
even a replay of that id would not be refused as a duplicate. Ambiguous create failures
name the requested ID and direct callers to `cursor_get_agent`; the server sends no
automatic readback or second create. An ID conflict likewise directs readback without
claiming that the requested work completed.
If launch readback exceeds `maxResponseBytes`, the receipt keeps the agent and run IDs
and the verification outcomes. `detailsTruncated` marks an abbreviated receipt.
`repositoryCount` gives the full count, and `repositoryDetailsTruncated` tells you when
the repository arrays show only the first attachments. Optional echoes may be omitted
and the URL may be empty if it does not fit. Use the returned IDs for follow-up reads.
A repository entry may carry `prUrl` to work on an existing pull request; it must be
a GitHub PR on that same repository, and it excludes `startingRef`, which Cursor would
ignore. By default Cursor pushes to a new `cursor/...` branch based on the PR's base, so
`prUrl` does not update the PR itself. `workOnCurrentBranch: true` pushes to `startingRef`
instead and is refused with `prUrl`: the URL does not say whether the PR's head branch is
in a fork, which neither the allowlist nor the launch readback would catch. To update a PR
from the same repository, pass its head branch as `startingRef`. Cursor documents
`workOnCurrentBranch` only for the first entry in `repos`, and the server requires a
`startingRef` only there. Launch readback compares each `startingRef` you pass with
the one Cursor reports, if any. `cursor_create_agent` intentionally exposes no `envVars`, inline MCP-server
configuration, or provider credential fields. Credential-bearing VM bootstrap is a privileged host-side
operation, not a model-facing MCP argument. Use this server for ordinary launches and for
run lifecycle, usage, and artifact operations after a privileged launcher has created an
agent. Legacy empty `allowedEnvVars` and `allowedMcpServers` arrays are accepted and ignored
so an older policy file still starts; remove those keys when next editing the file. Non-empty
values are rejected because no corresponding control exists.

`cursor_create_agent` and `cursor_create_run` accept up to 5 `images`, sent as
`prompt.images`. Each entry is `{url}` (https only, no credentials in the URL; Cursor fetches
it), `{data, mimeType}` (standard base64 with no `data:` prefix; `image/png`, `image/jpeg`,
`image/gif`, or `image/webp`), or `{path}`, plus an optional `dimension: {width, height}`.
Inline images total at most 5 MiB decoded per call (base64 adds a third), and the whole tool
call, prompt included, must stay under the MCP stdio transport's 10 MiB message limit.

A `{path}` image is a local file the server reads and sends inline, so its bytes do not count
against the stdio limit. The path is absolute or relative to the server's working directory,
which is the folder the host started it in and trusts (the project in Claude Code, the
workspace in Codex). Paths that resolve outside it, symlinks included, are refused, and path
images are off when that directory is the home directory or a filesystem root. Only regular
files ending in `.png`, `.jpg`, `.jpeg`, `.gif` or `.webp` whose leading bytes match that
format are read; `mimeType` comes from the bytes. This catches a wrong path, not a crafted
file, and the bytes, metadata included, are uploaded unchanged.

Each image is at most 15 MB and all images in a call total at most 15 MB decoded. A violation
is refused before any request. Image bytes, URLs and paths are never echoed in text,
structured output, errors, or logs, and any that an upstream error quotes are replaced with `[image]`; results report only `imageCount`, and only when images
were sent. Omitting `images` leaves the request body unchanged. Delegated
runs and environment-lifecycle launches do not take images.

Launches accept one `repo`, up to 20 `repos`, or one named `environment`; those target
forms are mutually exclusive. With all target/source options absent, a launch-enabled
profile permits a no-repository VM unless `allowNoRepository: false` denies it. Named environments must
be listed under `profiles.*.environments`, and every repository Cursor reports attaching
must also be listed under `profiles.*.repos`. Create results report the exact environment,
repository set, and starting refs Cursor returned. `targetVerified`, `sourcePinned`, and
`metadataVerified` distinguish readback proof from a requested option.

`cursor_create_agent` accepts an optional `skipReviewerRequest` boolean, forwarded only when
`autoCreatePR` resolves true (including a profile-pinned value); `true` is rejected before any
request otherwise. Omitted, it is omitted from the body. The result reports the forwarded value as
`skipReviewerRequest` and `skipReviewerRequestVerified` (true when the returned agent echoes it,
false on a different value, absent when Cursor did not echo it; a mismatch is reported, not an error).

`cursor_create_agent` accepts optional `customSubagents` (up to 20; create only, not on
`cursor_create_run`), forwarded in the `POST /v1/agents` body per the published
CustomSubagent schema: `name` (1-100, unique, not `explore`, `shell`, `debug`,
`computerUse`, `cursorGuide`; matched exactly), `description` (1-1000), `prompt`
(1-8192), and optional `model` (`inherit`, a model id, or a selection with params).
Violations are refused before any request. A profile model pin applies to an explicit
subagent `model`: only `inherit` or the pinned selection is accepted; an omitted model
is left to Cursor. Results report `customSubagentsRequested` (names only; prompts are
never echoed) and `customSubagentsVerified`, true when the returned names match the
requested set, false when they differ (reported, not an error), omitted when Cursor
did not echo them.

## Configuration

| Variable | Purpose |
|---|---|
| `CURSOR_API_KEY` | Required. Create one at <https://cursor.com/dashboard/api>. |
| `CURSOR_MCP_POLICY` | Optional path to the policy file. If set, the file must exist. |
| `CURSOR_MCP_PROFILE` | Optional profile name to run under instead of `defaultProfile`. Unknown names stop startup. See [Guardrails](#guardrails). |
| `CURSOR_MCP_LOG_LEVEL` | `debug`, `info` (default), `warn`, `error`. Always stderr. |
| `CURSOR_MCP_EXPORT_ROOT` | Optional absolute directory for `cursor_export_run`. Unset, or relative, and that tool is not registered. `exportRoot` in the policy file wins. |
| `CURSOR_MCP_UPLOAD_ROOT` | Optional absolute folder that `cursor_vm_put_file` may also read from, added to `vm.files.uploadRoots` (and to a configured list). A launcher uses it to stage files in a private folder. The value is used exactly as given; one that is not absolute (on Windows, with no drive or share) is ignored with a warning. See [File transfer](terminal.md#where-files-go). |

The key is read from the environment only. Keychain retrieval would require a subprocess,
which this server does not do.

## Tools

| Tool | Endpoint | Write? |
|---|---|---|
| `cursor_whoami` | `GET /v1/me` | |
| `cursor_list_models` | `GET /v1/models` | |
| `cursor_list_repos` | `GET /v1/repositories` | |
| `cursor_list_workspace_controls` | catalog | |
| `cursor_inspect_workspace` | `GET /v1/me` plus catalog | |
| `cursor_get_workspace_control` | live API-key read, or a capability result; for `secrets`, `GET /v1/environments/{id}/secrets`, `GET /v1/team/secrets`, or `GET /v1/secrets` by `scope` | |
| `cursor_list_agents` | `GET /v1/agents`, optionally filtered by `prUrl`, plus one `GET /v1/agents/{id}` per listed summary too thin to check against the policy | |
| `cursor_get_agent` | `GET /v1/agents/{id}` | Reads back `autoCreatePR`, `skipReviewerRequest`, and `customSubagents` (names only) when Cursor returns them; absent fields stay absent. Cursor currently omits `customSubagents` on reads |
| `cursor_list_runs` | `GET /v1/agents/{id}/runs` | |
| `cursor_get_run` | `GET /v1/agents/{id}/runs/{runId}` | |
| `cursor_wait_run` | `GET /v1/agents/{id}/runs/{runId}`, polled until terminal or 45 s | |
| `cursor_inspect_runs` | one `GET /v1/agents/{id}/runs/{runId}` per distinct requested pair, sequentially, plus one `GET /v1/agents/{id}` per distinct agent when a profile is active; bounded at 45 s | |
| `cursor_tail_run` | `GET /v1/agents/{id}/runs/{runId}/stream`, bounded excerpt; status verified over REST | |
| `cursor_export_run` | `GET /v1/agents/{id}/runs/{runId}` then `.../stream`, whole replay to disk | yes, writes local files; needs a configured export root |
| `cursor_get_usage` | `GET /v1/agents/{id}/usage` | |
| `cursor_list_artifacts` | `GET /v1/agents/{id}/artifacts` | |
| `cursor_read_artifact` | `GET /v1/agents/{id}/artifacts/download` then a bounded HTTPS S3 read | |
| `cursor_get_artifact_url` | `GET /v1/agents/{id}/artifacts/download` | |
| `cursor_create_agent` | `POST /v1/agents` | yes |
| `cursor_steer_run` | `POST /v1/agents/{id}/runs` with `delivery: "steer"` | yes, may queue a paid follow-up |
| `cursor_create_run` | `POST /v1/agents/{id}/runs` | yes |
| `cursor_vm_keep_awake` | one `cursor_vm_status` read (`terminalBefore`), one `POST /v1/agents/{id}/runs` with a fixed minimal prompt and no `mode`, a poll of that run, a second terminal status read (`terminal`), and a usage read for a finished run; `terminalBefore`, `terminal` and `usage` are `null` when unavailable | yes, starts paid agent work |
| `cursor_cancel_run` | `POST /v1/agents/{id}/runs/{runId}/cancel` | yes |
| `cursor_archive_agent` | `POST /v1/agents/{id}/archive` | yes |
| `cursor_unarchive_agent` | `POST /v1/agents/{id}/unarchive` | yes |
| `cursor_delete_agent` | `DELETE /v1/agents/{id}` | yes, needs `deleteEnabled` and `confirm: true` |
| `cursor_plan_agent_cleanup` | background build, read by `planId`: `GET /v1/agents` (every page, archived included), `GET /v1/agents/{id}` for each thin archived summary, `GET /v1/agents/{id}/runs/{latestRunId}` for each candidate, and with `checkArtifacts` `GET /v1/agents/{id}/artifacts`; the plan is stored in this process | |
| `cursor_start_bulk_job` | background job: per agent `GET /v1/agents/{id}` then `POST .../archive`, `POST .../unarchive` or, for delete, the agent, its latest run and the agent again before `DELETE /v1/agents/{id}`; paced by policy `bulk` | yes; `action: "delete"` also needs `deleteEnabled`, a profile that names `cursor_delete_agent`, and `confirm: true` |
| `cursor_get_bulk_job` | in-process job state; no request | |
| `cursor_cancel_bulk_job` | in-process job state; no request | yes |
| `cursor_validate_environment_definition` | local `.cursor/environment.json` or supplied text | |
| `cursor_inspect_environment_definition` | local `.cursor/environment.json` or supplied text | |
| `cursor_diff_environment_definition` | local `.cursor/environment.json` or supplied text | |
| `cursor_create_environment` | `POST /v1/environments` | yes, confirmed personal creation only |
| `cursor_list_environments` | `GET /v1/environments` | |
| `cursor_get_environment_configuration` | `GET /v1/environments/{id}` | |
| `cursor_list_environment_history` | `GET /v1/environments/{id}/history` | |
| `cursor_publish_environment` | configured Cursor CLI | yes, creates one pull request after preview and confirmation |
| `cursor_inspect_environment` | delegated run in the named environment | yes, it launches one |
| `cursor_list_builds` | `GET /v1/environments/{id}/builds` | no |
| `cursor_get_build` | `GET /v1/environments/{id}/builds/{buildId}` | no |
| `cursor_get_active_build` | `GET /v1/environments/{id}/builds/active` | no |
| `cursor_get_build_logs` | `GET /v1/environments/{id}/builds/{buildId}/logs` | no agent; the body is off unless `includeText: true`; writes a file only when an export root is configured, so `read:*` does not grant it |
| `cursor_trigger_build` | `POST /v1/environments/{id}/builds` | yes, one draft Build, needs `confirm: true`; `kind: "rebuild"` submits one non-draft Build and needs `activationEnabled` and `confirmNonDraft: true` |
| `cursor_list_owner_actions` | local catalog | no; the exact owner action for Build cancel, activate, deactivate, rollback, Restore, and host-wide trigger |
| `cursor_qualify_environment` | delegated run in the named environment | yes, it launches one |
| `cursor_save_environment` | opt-in REST PATCH, configured Cursor CLI, owner action, or `repo-commit` | yes for a confirmed REST or CLI database Save. See [REST Save](#conditional-rest-save) |
| `cursor_delete_environment` | opt-in personal REST DELETE or configured Cursor CLI | yes, permanent deletion after preview and confirmation |
| `cursor_run_environment_lifecycle` | local plan and owner-action judgments | no; the full lifecycle is planning-only, and cancel / rollback return guidance rather than performing the operation |
| `cursor_assess_environment_health` | readback you already hold | no, it launches nothing |
| `cursor_refresh_environment_toolchain` | `POST /v1/environments/{id}/builds` | yes, one confirmed draft Build on established toolchain drift |

**Workspace Controls are one catalog, not a dashboard mirror.** Identity, models,
connected repositories, and secret *names and metadata* have published API-key reads.
Default model/repository, base branch, PR defaults, network policy, MCP policy, and team
follow-up stay addressable: reads return `unverified` until a non-browser contract exists,
writes return `unsupported` after the existing tool allowlist and `confirm: true`, and a live
`plan_required` / `feature_unavailable` / `role_forbidden` is `unavailable-on-plan`. Slack,
Origin, billing, and self-hosted fleets are not in the catalog.

### Repository-free macOS environments

Use a unique name. Grant the active profile `restCreateEnabled: true` and
`repositoryFreeCreateNames: ["mac-scratch"]` plus the ordinary environment
name grant and creation tool. Preview and confirm `cursor_create_environment`
with `environment: "mac-scratch"`, `repos: []` and this document.

```json
{"platform":"macos","macos":{"xcode":"27.2"}}
```

Replace the name grant with the returned binding (name, publicId, scope and
`repositoryFree: true`) before operating the environment. Omit binding `repos`.
Agent launch and lifecycle access also require `allowNoRepository: true` or, when omitted,
permission to create agents. Environment administration uses its own grants. An explicit
`allowNoRepository: false` blocks it. Named access still grants environment
secrets and network policy. Grant Save and Delete separately. Launch with
`cursor_create_agent` using only `environment` as the target. Missing repository
metadata fails verification. Verify the OS and Xcode on the VM, since a pin
takes effect with a successful Build.

A separate cleanup profile needs the same named binding and no-repository access.
Generating a fresh cleanup profile replaces manual bindings. Review it before use.
Build log text is withheld when there is no checkout to establish repository scope.

Use `baseInstall` instead of a Dockerfile, image or snapshot. Nested virtualization
is unavailable. Only Windows accepts `shell`. For a scripted Mac without a pin,
a server-added Xcode default appears in `serverAssigned`. Pin explicitly for
exact verification. Capacity, Privacy Mode, CMEK and account restrictions can
prevent startup. Check the catalog before repeating any uncertain write.

On macOS, repositories live under `/agent/repos/<repo>`. Use explicit working
directories and Bash 3.2 syntax. In a December 2026 pilot, commands started in
`/tmp`. The test directory there disappeared across sleep and resume, while
a file in `/opt/cursor/artifacts` survived and could be read through MCP.
No VM-local path is guaranteed durable. Download deliverables promptly.
Verify detached tmux support before relying on it. After launch, if
`cursor_vm_status` reports `gateway_unavailable`, check again after 1, 2, 4 and
8 seconds within your deadline. Stop on cancellation, readiness or any other
result. Do not replay the launch or automatically submit a paid follow-up.
A signaled wake did not restore the terminal within 45 seconds in this pilot.
Check readiness separately. A minimal follow-up run restored access.
Uploads require GNU `gmv` or `mv` for exact destination semantics. Sleep ends
processes and terminal sessions. Reconnect and start new processes after wake.

### Checking required secret names

Use `cursor_get_workspace_control` before launching an agent to check runtime metadata.

```json
{
  "control": "secrets",
  "scope": "environment",
  "environment": "dev",
  "check": {
    "repository": "acme/api",
    "requiredNames": ["NPM_TOKEN", "SERVICE_URL"],
    "includeInherited": true
  }
}
```

Supply 1 to 32 exact variable names and a repository permitted by the profile.
For a repository-backed environment the repository must be attached. Omit
`check.repository` only when the profile pins the environment with
`repositoryFree: true` and the API confirms an empty repository list.
Then `readiness.repository` is `null` and only unrestricted versions
(`repos: []`) count as metadata matches, including in inherited scopes.

By default only the selected
environment, personal or team scope is checked. Only environment checks accept
`includeInherited: true`, which adds personal then team metadata in precedence
order. Checks cannot use account scope, account consent or a continuation cursor.

`readiness.items` reports only requested names. A single applicable match in
the highest matching scope is `configured`, with lower matches listed as
`shadowedScopes`. Multiple matches there are `ambiguous`. Other outcomes are
`build_only`, `other_repositories`, `missing` and `unknown`. Partial reads, denied inherited
inventory reads, uncertain repository matches, unfamiliar types and case mismatches
can yield `unknown`. A complete higher-priority match stays configured if only
a lower-priority read fails. Coverage still shows the gap. Primary refusals and API failures retain normal error handling. Check `readiness.scopes` for coverage. A complete scan still
cannot prove injection, HTTP routing, credential validity or access to the service.

Launch-time variables override environment, personal and team secrets. Running
agents retain their values. Agents starting from a Build receive changes after
a newer Build finishes. For personal runtime writes, see the separate
[operator CLI](secret-management.md).

**Secret inventory.** `cursor_get_workspace_control({control: "secrets", scope})` lists
secret versions: `name`, `type`, `versionId`, `repos` (empty means every repository),
`createdAt`, and `owner` (`team`, `user`, or `environment` with `environmentPublicId`).
HTTP secrets can also include `http.scheme`, `http.host` and `http.headerName`.
No username, value prefix, placeholder or header contents are returned.
Values are never requested, projected, or returned, and the result
also passes through `redactSecretFields`; the list sits under `inventory.items` because the
redaction drops keys named `secrets`, `env`, or `value`. The API publishes secret writes
(`PUT`/`DELETE` on `/v1/environments/{id}/secrets/{name}`, `/v1/me/secrets/{name}` and `/v1/team/secrets/{name}`);
this server never performs them and never accepts a value, so the write row stays
`unsupported`.

- There is no default scope. Without `scope` the call makes no request and says what to pass.
- `scope: "environment"` with `environment` (a name the active profile allows) or
  `environmentPublicId` reads the environment through the same profile and repository checks
  as other environment reads, then `GET /v1/environments/{id}/secrets`. Read-only mode (no
  policy file) refuses it, as it does other environment reads.
- `scope: "personal"` uses `GET /v1/secrets?scope=user` on every page. It returns only
  the current user’s metadata, omits email and never falls back to account scope.
- `scope: "team"` reads `GET /v1/team/secrets`.
- `scope: "account"` reads `GET /v1/secrets` and needs `allowAccountWide: true` and a profile
  with `environmentAccess: "account"`, because a team admin's own user key also receives other
  members' personal secret metadata, with their emails, and environments outside a named
  profile.
- Pagination follows `nextCursor` until an explicit `null`, including empty pages, for at most
  20 pages of 50, while at least 5 s of the 45 s wait budget remain. A missing or empty
  `nextCursor` is a contract error, never a complete list. The names must also fit
  `maxResponseBytes` beside the rest of the result, which is measured, not estimated: a page that would not fit, the last one
  included, is left out whole and the returned `nextCursor` fetches it again. A stopped read
  reports `inventory.complete: false`, `stoppedBecause` (`page_cap`, `time_budget`,
  `size_budget`, `cursor_repeat`, or `interrupted`), and `nextCursor`; pass it back as `cursor`
  with the same scope arguments to continue. If the first page alone is over budget, a prefix is
  returned with `inventory.omitted` counting the versions that did not fit. That can happen with
  a long environment list, which Cursor returns in one page, or a long team list, which Cursor
  can page but this server requests whole. A page-1 failure is an error,
  not a partial list. If `maxResponseBytes` cannot hold even an empty inventory, the result is a
  short statement to that effect with no inventory.
- Documented refusals are capability results, not errors, and carry `apiErrorCode`:
  `feature_unavailable` (also `plan_required`, `role_forbidden`), `repository_access`,
  `team_membership_required`, `team_admin_required`, `user_required`, and 404
  `environment_not_found` are `unavailable-on-plan`; `key_not_supported` (a `grok_` key) is
  `unsupported`. Any other error code is thrown as usual.

**The three environment-definition tools never call Cursor.** They parse JSONC (comments
allowed, trailing commas not), validate the environment contract reviewed on
2026-09-07 against [Cursor's published schema](https://cursor.com/schemas/environment.schema.json), and
report schema errors, safety warnings, and capability limitations as three separate lists.
Only `.cursor/environment.json` in the server's current workspace is read, the file is never
created, and nothing is saved: persisting a definition is an owner Save on a database-managed
environment or a commit of that file on a repository-file managed one. `install`, `start`,
terminal commands, inline Dockerfiles, image references, egress allowlists, browser paths,
and MCP patterns are reported as digests rather than text, because a
definition can carry an inline credential even though the schema has no secret field.
Inspection also returns `{ digest, bytes, lines }` summaries for definition names
and users, terminal names and descriptions, port names, MCP names and tool
allowlists, and repository dependencies. These fields may contain credentials;
the original values remain in the owner's definition file.

The schema is checked locally; it is not downloaded at runtime. Tests use original
behavioral examples, so future upstream additions may require an update here.

Saved environments are read through the public API. `cursor_list_environments` accepts
`limit`, `cursor`, and an optional ownership `scope`. Follow `nextCursor`, including
on empty pages. Visibility checks and concurrent updates can make a catalog walk
incomplete. Discovery is not an access grant; `inProfile` reports configuration-read access.

`cursor_get_environment_configuration` checks the returned identity, ownership, and
repository scope, then returns classified configuration digests and an optional version ID.
Missing or invalid configuration remains unreadable. When the environment reads a repository
file, that file is listed as a candidate but not opened. The digest, platform and Xcode then
describe Cursor's saved copy, which can differ from the file. `cursor_list_environment_history`
uses the same grants and paginates history; embedded configurations become digests.
These reads use the API key and never launch an agent. Account/API failures are
reported without substituting another authority.

**The three CLI environment writes are independently gated.** Publication accepts only an
exactly bound personal, single-repository environment and returns
`PULL_REQUEST_CREATED`, never a persistence receipt. Database Save binds confirmation to
the intended digest and an immediate pre-read, then requires exact post-read agreement; it
reports that this is a client precheck because the CLI exposes no server compare-and-swap.
Deletion resolves the provider's internal numeric id from a fresh list, validates the CLI
dry-run, binds confirmation to that identity, dispatches once, and proves absence only from
a complete lossless post-list. No write retries or falls back after dispatch: an ambiguous
result is `STATE_UNKNOWN`. Team writes need `teamWritesEnabled`, and the compound
delete-personal-on-team-write option is never exposed.

**Build logs are a REST read.** `cursor_get_build_logs` follows the `cursor` of
`GET /v1/environments/{id}/builds/{buildId}/logs` and launches no agent. It reads up to
`maxPages` pages per call (default 5, at most 20), accepts a page of up to 32 MB
(the one endpoint with a larger body cap than the default 4 MB; control-heavy text escapes to about six bytes per character), and stops at the first
page whose `complete` is true; `nextCursor` is present on every page, including the last.
An empty page on a running Build ends the call with `caughtUp: true` rather than
polling; call again with `nextCursor`. `complete` means complete as of that read: a
cancelled Build counts as finished when cancellation is requested, and later lines can
still arrive, so reading again from the returned `nextCursor` picks them up.
The body is off unless `includeText: true`, and is withheld, with a reason, unless
the profile allows any repository, or every recorded repository, every repository the
environment currently saves, and a recorded checkout for each saved repository are all
inside the profile and the environment has not been updated since the Build was created (a
Build's record can be incomplete, for example after a failed second clone, and the Build's
own repository set is not exposed, so a later repository removal fails closed). When the fetched text does not fit
`maxResponseBytes`, the result carries a tail (`inlineIs: "tail"`, with `inlineBytes` and
`withheldBytes`) and the returned cursor still sits after everything fetched. If an export
root is configured, the whole fetched text is written to
`<root>/build-logs/<environmentId>/<buildId>.<digest>.log`, never over an existing file,
and the result names it; otherwise the result carries `startCursor` (null means the
start of the log) so the withheld head can be replayed. Any `403` on the log, on any page,
returns the Build status with `LOGS_UNAVAILABLE` and the refusal code, and drops text
buffered from earlier pages. A
`resume` handle from the old delegated read returns `DELEGATION_RETIRED` with its
agent and run ids; nothing is launched, read, or cancelled.

**Delegated environment diagnostics launch paid cloud work.**
Inspection and qualification use a bounded agent mission
in the selected environment. Saved-environment catalog/configuration/history, Build
list/get/active reads, and Build logs use REST without launching an agent. Each delegated launch is a
secrets-and-egress grant: the environment must be listed under `profiles.*.environments`,
every repository Cursor reports attaching must be listed under `profiles.*.repos`, and a
profile that pins `autoCreatePR: true` refuses delegation outright. Delegated operations are not
annotated read-only, so `read:*` does not grant them. Builds take minutes, so a call does
not block: it returns `DELEGATION_PENDING` with a `resume` handle you pass back, and nothing
is remembered for you between those calls beyond an in-process resume handle. A confirmed `cursor_trigger_build` call checks
the environment, recent Builds, the in-progress Build queue, and active runs on
agents visible to the API key using REST, then submits one draft.
The default response returns the accepted id immediately. Set `monitorAttempts`
or a positive `waitMs` to observe the Build in that call. The receipt survives a
brief 404 or polling timeout. Recovery directs callers to permitted reads or
to an authorized operator. An exact row with `draft: false` warrants checking
boot selection for that environment. A repository-limited key can receive `key_not_supported`.
The operations no supported
authority performs — Build cancellation, activation, deactivation, rollback, and
environment-version Restore — are not verbs. `cursor_list_owner_actions` returns each one
as a row naming the exact owner action and the readback that would prove it, with any ids
you pass filled in, and launches nothing. Everything a delegate says is labeled
`delegated-untrusted` and leaves through the same fence as any other Cursor text.

**Save is a tool; Restore, activate, deactivate, and roll back are catalog rows.**
Use [conditional REST Save](#conditional-rest-save) for a separately authorized personal environment.
Without `rest`, `cursor_save_environment` uses a configured Cursor CLI for a
database-managed Save, and for a repository-file managed environment it
reports the default-branch commit of that file to make (this server does not write your
repository), stopping rather than guessing when `environmentJsonPath` is unknown. The
others each return a row from `cursor_list_owner_actions` with the exact owner action and
the exact readback that would prove it — never a silent no-op and never a fake success —
and they were deliberately removed as callable verbs, because a verb that can only ever
answer "do it in the dashboard" costs a tool slot and, worse, invited a paid delegated
read first. The rows keep the distinctions the verbs enforced: deactivation names no
replacement, so it is not the inverse of activation, and Restore is never offered as an
equivalent to Build rollback, because it changes saved Install/Start and may mint a *new*
Build id. `activationEnabled` gates only the non-draft rebuild described below; activation,
deactivation and rollback stay owner actions. Pass `verify` to
`cursor_save_environment` to judge a Save an owner performed: a configuration-change Build
is adopted only when it is the sole candidate in an attested exclusive change window,
absent from the recorded Build and numeric-version baselines, and a version comparison
counts only from a freshly booted run. That delegated readback may withhold the saved
document, so it cannot establish a content match. The separate configuration read
returns digests when REST supplies content.

The Cursor CLI build 2026.12.04-3564be9 exposes no `env` command, so a CLI Save is refused on that build. The working route is to record the current `environmentVersionPublicId` from `environment-info` in a run that booted just before the Save, Save in the Cursor dashboard, then call `cursor_save_environment` with `environmentPublicId`, that baseline as `environmentVersionPublicId`, and `verify { freshlyBooted: true, exclusiveChangeWindow: true, observedVersionPublicId }`, where the observed version is the one a run that booted after the Save reports.

### Create a personal environment

Enable `restCreateEnabled: true` on a profile with `cursor_create_environment`,
authorized repositories and either account access or the proposed bare name in
`environments`. Existing ID bindings cannot be reused for creation. Preview with

```json
{"environment":"scratch","repos":["ExampleOrg/ExampleRepo"],"document":{"install":"npm ci"}}
```

Use distinct GitHub repositories or [explicitly authorize a repository-free environment](#repository-free-macos-environments).
Supply a complete configuration without credentials. Review the target, scripts and warnings. Creation can start a Build.
Repeat within two minutes on the same server with `confirm: true`, `preview` from
`result.preview` and `previewToken` from that preview. The ID is empty in this
preview because the service assigns it. A confirmed request needs a complete
personal catalog baseline. A name conflict never authorizes managing that entry.

`CREATED` requires a new ID and matching configuration readback. Review the returned
`binding` before adding it to policy and restarting. No grants are added automatically.
For `CREATE_UNVERIFIED` inspect the receipt ID. For `OUTCOME_UNKNOWN` check the catalog
before any further action. A candidate ID is only a lead, never proof of ownership.

### Delete a personal environment

For REST deletion, grant `cursor_delete_environment`, enable root `deleteEnabled`
and set `restDeleteEnabled: true` on the personal environment binding. CLI deletion
permissions and REST Save permissions are independent. Use a separate private
profile with human confirmation for this irreversible action.

Pass `rest: true`, `environment` and `environmentPublicId` to preview the target.
Review its ID, version and repositories. Confirm as for creation, using the deletion
preview only. The server checks the target again immediately before one DELETE.
Cursor offers no conditional DELETE, so a concurrent change can still race that check.
`DELETED` requires a matching acknowledgement, 404 and absence from the complete
visible personal catalog. On an uncertain result, inspect the ID and catalog
before any further action. Retire the binding yourself after confirmed deletion.
Without REST arguments the original CLI workflow applies.

### Edit Build settings

For a versioned personal database environment, enable `restBuildSettingsEnabled`
on its binding and grant `cursor_save_environment`. This is independent of
`restSaveEnabled`. Use the same preview and confirmation flow as for configuration
but supply only the settings to change, for example

```json
{"environment":"scratch","environmentPublicId":"REPLACE-WITH-ID","rest":{"buildSettings":{"pullLatestCode":"when_stale","stalenessThresholdHours":12,"installTimeoutMinutes":null}}}
```

Choose `when_stale` or `never`, 0–8760 hours (0 always pulls), and 5–300
minutes. Omit a setting to preserve it or send null to reset to its default
(`when_stale`, 24 hours, 90 minutes). To leave legacy `always`, explicitly
send `when_stale` and the threshold together. The preview includes the old
and intended settings. The server checks for drift again before the PATCH.
Settings edits do not change the configuration ETag, so another settings
edit can still race the request. `SETTINGS_UPDATED` means the effective
values matched on readback. Check `cursor_get_environment_configuration`
after an uncertain result. No automatic retry or rebuild is requested.

### Conditional REST Save

`cursor_save_environment` can update an existing personal environment using the
[public update API](https://docs.grok.com/build/agents-window/cloud-agent/api/endpoints#update-an-environment).
Saving can run installation scripts in a Build that becomes active for future agents.
Only grant it to a trusted profile. The profile needs the tool and an explicit
`restSaveEnabled` grant on the matching binding, even with account access or `*`.
An example entry in the profile's `environments` array is

```json
{"name":"example-environment","scope":"personal","publicId":"REPLACE-WITH-ID","restSaveEnabled":true}
```

Check the ID, owner and repositories using the catalog. Keep the previous definition
available for recovery. For a preview, call the tool with the same name and ID.

```json
{
  "environment": "example-environment",
  "environmentPublicId": "REPLACE-WITH-ID",
  "rest": {"set": {"install": "npm ci"}, "remove": ["start"]}
}
```

The server reads and validates the current JSON, preserves omitted top-level fields
and replaces every supplied field in full, including arrays and objects. Use
`remove` only for intentional deletions. Review the values you supplied, the
changed and removed keys and any safety warnings. Use secret references, never
literal credentials. The preview does not return existing scripts.
For `CONFIRMATION_REQUIRED`, repeat the same request within two minutes on the same
server with `confirm: true`, `preview` equal to `result.preview` and
`previewToken` equal to `result.preview.previewToken`. This checks intent and
freshness. A client capable of calling the tool can also supply confirmation.

The server rechecks the target and version and sends one conditional PATCH.
A no-op returns `UNCHANGED`. Preview drift or a 412 conflict requires fresh review.
For `OUTCOME_UNKNOWN` or `SAVE_UNVERIFIED`, check the saved configuration and
history before considering another Save. A fresh Save of a previous definition
can create another version and Build. There is no automatic rollback.

`SAVED` verifies the new configuration version and content. The result's
`activeBuildRead` is `observed` when the server can report the current Build ID or
universal image, `not_granted` without `cursor_get_active_build` access, or
`unavailable` if the read failed. An active Build may predate the Save.
The universal image means no Build is active. Neither observation tells you
whether a new Build is queued.

In a December 2026 trial the saved version changed, but no Build appeared in
six minutes of checks. This tool never requests a rebuild automatically.
Check `cursor_list_builds` before requesting a rebuild to avoid duplicating
work. Monitor a candidate ID with `cursor_get_build` and confirm that exact ID
with `cursor_get_active_build`. If no suitable Build appears, an authorized
operator can explicitly request a non-draft rebuild as described below.

Team and repository-file edits, missing versions, unreadable configurations,
repository changes and secret management are outside this operation.

**A successful Build is not the active Build.** `cursor_get_active_build` reads the
current boot selection through the public API. Delegated inspection still reports
`activeBuild` as `{ readable: false }` with its authority-specific reason.
`environment-info.build.buildId` is the Build the delegate's own pod booted from, and
`userFacingSnapshotId` is set on failed Builds too, so neither proves anything about
activation. `cursor_trigger_build` requests a draft by default. An owner can later activate it.

**Draft branches.** To allow a draft to build code from another branch,
set `draftRefsEnabled: true` on a structured personal environment binding.
Review branch contents before confirming, since installation runs repository
code. With `cursor_trigger_build`, pass `confirm: true` and optional
`refs: [{"repoUrl":"ExampleOrg/ExampleRepo","ref":"feature/example"}]`.
Use distinct attached repositories and branch names. Other repositories use
their default branches. Rebuild, manual and resume requests reject overrides.
A missing branch can fail after acceptance. The trigger reports requested
branches and `refsVerification` when an ID was accepted. Omitted default
branches can leave verification incomplete. Inspect `cursor_get_build` for
reported `requestedRefs` and actual `repoCommits` when available.

**A gated non-draft rebuild.** `kind: "rebuild"` submits `{"draft": false}` with no refs, so
every repository builds its default branch from the saved configuration, and a successful
Build is then what new agents boot from. It needs `activationEnabled` in the policy and
`confirmNonDraft: true` on the call; `confirm` alone does not authorize it. Before the
single POST it records the predecessor active Build (`GET .../builds/active`) and the
recent Build ids, and withholds if an agent run or an in-progress Build is visible. The
POST is sent once and never retried:

- A refusal is returned as an error with a distinct reason: `TEAM_ADMIN_REQUIRED` (403
  `team_admin_required`, a non-draft Build from a non-admin when the team limits
  environment edits to admins), `KEY_NOT_SUPPORTED` (403 `key_not_supported`),
  `BUILD_COUNT_LIMIT` (429, too many Builds in progress), `USAGE_LIMITED`, or
  `RATE_LIMITED`. The 429 carries one wire code for request rate and for Build count, so
  Cursor's own message decides (never the formatted error, whose request path names
  builds); a message that does not name Builds in progress stays `RATE_LIMITED`. The same
  names prefix the error on the draft path.
- A 503 `upstream_error`, a lost or malformed receipt, or an id that is not new and bound
  to the environment is `NEEDS_RECONCILIATION`. A Build may exist. The result carries
  `submittedAt` and the baseline ids. Reconcile by listing Builds newest first and stopping
  at the first id in `predecessor.recentBuildIds`; non-draft rows above it are candidates.
  `submittedAt` is a hint only (allow 10 minutes of clock skew), not a filter. Nothing is
  retried and no second Build is fired. Baseline ids are added to the result last, newest
  first and whole ids only, after the receipt, predecessor and activation evidence; under a
  small `maxResponseBytes` the list is cut and `baselineComplete` is false.
- With `waitMs` or `monitorAttempts`, the exact Build id is polled (at most 45 s per call).
  An early 404 on that read keeps the receipt and reports `READBACK_UNAVAILABLE`.
  `activation.status` is `ACTIVE` only when the exact Build is `SUCCEEDED` and
  `GET .../builds/active` returns that same id at observation time. A succeeded Build that
  is not the active one is `NOT_ACTIVE` with the observed active Build; anything else is
  `NOT_OBSERVED` or `UNKNOWN`. The result never infers activation from status alone.

`cursor_refresh_environment_toolchain` is unchanged and stays draft-only.

Ask for `kind: "manual"` and you get a
`TRIGGER_BUILD` owner action instead of a fake one. `SKIPPED` is terminal, informative, and
neither a failure nor a licence to trigger again — there is no idempotency key on the
trigger, so this server never retries it and never fires a second Build to resolve an
unknown outcome. Build cancellation is a `CANCEL_BUILD` row in
`cursor_list_owner_actions`: cancelling a *run* is a different resource and is not offered
as a substitute.

**Qualification is three answers, not one.** The prepared Build disk, the Start script's
execution, and the actual task shell are reported separately, with the divergences between
them named. An empty Start-execution record is `indeterminate`, never `failed`. Declared
expectations are command names and environment-variable *names*; a value is never requested
and never reported. `expect.toolchain` is the one exception, and it is deliberate: it names
command names whose installed *version* should be recorded, because a version string is not
a credential and is the only evidence of toolchain drift this surface has. Versions are
recorded, never judged — no layer verdict is derived from one.

**"Stale" is three questions, and Cursor's recurring Build answers only part of one.**
`cursor_assess_environment_health` judges Build health, source freshness, and toolchain drift
separately from readback you already hold: it launches nothing, makes no API call, is granted
by `read:*`, and returns a stable `exitCode` (0 healthy, 10 toolchain, 11 source, 20 Builds
failing, 30 indeterminate — never 1, so a scheduler can tell staleness from a check that did
not run). Cron, launchd, or a CI schedule consumes that directly; no scheduler, lock, or
stateful service is added here, and two consecutive checks of an unchanged environment are
byte-identical no-ops. A `SKIPPED` recurring row is that schedule finding nothing to rebuild,
so it never lowers the verdict; a `CONFIG_CHANGE` row is reported as an unconsumed
configuration change and *not* attributed to the definition, because a secrets change emits
one too; and installed-version drift is invisible to Cursor entirely, since whether a fresh
Install produces a newer compiler is a property of your definition and of upstream. Versions
are compared as strings after trimming one leading `v`, so drift never claims which side is
newer. `cursor_refresh_environment_toolchain` re-runs that judgement and spends **exactly one
draft Build**, only when drift is established and you pass `confirm: true` — an unchanged
environment, a failing pipeline, an unsaved definition change, and incomplete evidence each
return before any REST request. Refresh uses the same target, Build and active-run checks
as `cursor_trigger_build` and returns the exact accepted Build id. Activation stays an
owner action. Supply the structured result of `cursor_get_active_build` in
`activeBuildReadback` to include an already activated draft in health assessment.
`docs/environment-freshness.md` records the whole contract.

**The lifecycle tool plans and returns owner guidance.**
`cursor_run_environment_lifecycle` describes the inspect → validate → synchronize →
build → monitor → qualify → activate → verify sequence; it does not execute that
sequence with the supported integrations. Definition, Build, and warm-launch inputs
describe the plan. Atomic tools remain independently usable.

A confirmed `lifecycle` intent returns
`PLANNING_ONLY` with `executed: false`, decided before any mutation, because no supported
authority can boot a run from a Build this composition just triggered — confirming again
changes nothing. The `cancel` and `rollback` intents launch no delegated run at all: their
results are local judgments: invalid input or ineligible Build evidence is refused,
otherwise the result identifies the owner action still required. No Build is cancelled
or rolled back. The retained `executed` field can be true when such a local judgment
runs; it does not mean an upstream mutation completed. Step status and owner-action
details describe the outcome.

**An agent's `status` is not execution state.** Observed values include `ACTIVE`, `IDLE`,
and `ARCHIVED`; the field is parsed as an open string. `IDLE` is follow-up eligibility,
not a successful run. "Is my work done?" is a question about a *run*: read `latestRunId`
from the agent, then `cursor_wait_run`, which polls until the run is terminal or a bound
well under the client's request timeout (default 30 s, maximum 45 s) and reports
`timedOut: true` when it stops early — call it again with the same ids rather than
launching again. `cursor_get_run` is the single-shot form. Every run carries a `terminal`
boolean so a caller does not have to know the status enum, and an unrecognised future
status reads as non-terminal rather than failing the response. The agent's final reply is
in the fenced text block, and `structuredContent` carries `resultBytes` and a `reply`
field holding the same fenced, labelled envelope under the same byte budget, because a
host that has an output schema may show the model structured output instead of the text.
`reply` is absent when the run has no result, and the raw reply never appears unfenced in
structured output. Branch metadata is agent-level state; only a `prUrl` proves that a run
pushed work to the remote.

**Archive is list hygiene.** Do not use it as a capacity-control operation.
Archive is reversible, so use it for VMs you will reuse. A finished VM you will not
return to should be deleted, which is permanent and runs under the
[cleanup profile](#the-cleanup-profile). Agents that stay can accumulate and make lists
difficult to navigate: archive them and pass `includeArchived: false` to hide them. Cursor's own default is
`true`, and this server does not override it.

**Bulk archive, unarchive and delete run as a background job.** Cursor has no bulk endpoint
and one tool call cannot cover hundreds of agents within the host's request timeout,
so `cursor_start_bulk_job` returns a job id at once and the job continues in this
process. Read it with `cursor_get_bulk_job` (`waitSeconds` up to 40 returns early when
the job finishes; `state`, `offset` and `limit` page the items). One job runs per server;
the last five finished jobs stay readable. A job does not survive a restart: re-submit
the original ids, which is safe because archive, unarchive and delete are idempotent
(a delete already applied reads `ALREADY_GONE`).

- **Pacing.** Every HTTP attempt, retries included, counts against the policy `bulk`
  budgets: `readsPerMinute` (default 240) and `writesPerMinute` (default 80) in any
  60-second window (a delete's DELETE counts as a write; see Delete pacing), `maxInFlight` agents at once (default 4). The defaults sit about 20%
  under the limits measured in [cursor-capabilities.md](cursor-capabilities.md#rate-limits).
  Other processes using the same key are not metered.
- **Scope.** Each POST attempt, retries included, follows a fresh `GET /v1/agents/{id}`
  whose `id` must match; its verdict decides `denied` (`POLICY_DENIED`) or `unresolved`
  (`SCOPE_UNRESOLVED`) with no POST.
- **Backoff.** A 429 honours `Retry-After` in full (otherwise capped exponential backoff
  with jitter, `backoffBaseMs`..`backoffMaxMs`) and pauses that endpoint for the whole job.
  After `maxRateLimitRetries` the agent is `failed` with `RATE_LIMITED`. Usage exhaustion
  stops the job; unsent agents are `notSubmitted` with `USAGE_EXHAUSTED`.
- **Outcomes.** `done`, `denied`, `unresolved`, `failed`, `uncertain`, `notSubmitted`, `skipped` (delete only), plus
  `pending`, `inFlight` and `retrying` while running. `uncertain` (`OUTCOME_UNKNOWN`,
  `SERVER_ERROR`, `IDENTITY_MISMATCH`, `CONTRACT_ERROR`) means the POST was sent and its
  answer was lost or unusable; Cursor may have applied it, and the job never re-sends it.
  When the answer was lost in transit, the item's `detail` holds the client's account of
  how, such as a timeout after 30 seconds or a dropped connection.
- **Cancel and limits.** `cursor_cancel_bulk_job` stops new work; requests already sent
  finish and completed changes are not reverted. `jobTimeoutMinutes` (default 60) stops a
  job the same way. Shutdown cuts off in-flight requests, which then read `uncertain`.
- **Delete.** `action: "delete"` runs the same job with `DELETE /v1/agents/{id}` as the
  write. It is checked when called, not when registered, so the start tool registers as
  it always did and an archive-only profile is unchanged. The tool carries
  `destructiveHint: true` only when `deleteEnabled` is true and the profile names
  `cursor_delete_agent`; otherwise it keeps the plain annotation. The call is refused
  unless `confirm` is `true`, policy `deleteEnabled` is `true` and the active profile
  permits `cursor_delete_agent`. Give `agentIds` (up to `maxAgents`) or the `planId` of a
  ready plan (as many agents as the plan holds); exactly one. A plan that is still
  building, failed or expired is refused.
- **Checks before a delete.** Per agent the job reads the agent, then its latest run, then
  the agent again, and sends the DELETE at once. The archive and scope verdict is the last
  read's. If `latestRunId` changed between the two agent reads the agent is working again
  and the checks restart (after two restarts it is `RUN_ACTIVE`). An agent without a
  latest run needs one read. Outcomes: `skipped` with `NOT_ARCHIVED` when `requireArchived`
  (default `true`) and the agent is not `ARCHIVED`; `skipped` with `RUN_ACTIVE` when the
  latest run is not finished (a run that no longer exists does not block); `skipped` with
  `HAS_PR` when the job came from a plan built without `includeWithPr` and the agent now
  has a pull request in `repos[].prUrl` or the run's `git.branches[].prUrl`. A 404 on any
  agent read or the DELETE is `done` with `ALREADY_GONE`, so re-submitting a job that
  partly ran is safe. An `agentIds` job applies no pull-request rule. Scope checks,
  `uncertain` and the other outcomes are as for archive, except that a DELETE with no
  usable answer is followed by up to three reads of that agent, about 0, 20 and 60
  seconds after the answer was lost, because Cursor can finish a delete after the client
  stops waiting. The first 404 settles it `done` with `ALREADY_GONE`. A 200, a 5xx or a
  lost read waits for the next one; a 429 uses up its read and pauses reads for the job;
  another error ends the reads, and usage exhaustion also stops the job. If no read finds
  it gone, the original `uncertain` code and status stand. The DELETE is never re-sent.
  Each read takes a read slot and has no client retries. The agent stays `inFlight`
  while it waits, holding one of `maxInFlight` slots. Cancel or timeout starts no further
  read: a read already sent finishes, and a 404 from it still settles the agent `done`,
  as other sent requests finish. Shutdown cuts the read off. Either way the agent is
  otherwise `uncertain`. A deletion is permanent and does not touch the agent's
  GitHub branches or pull requests.
- **Archived agents with no repository metadata.** Some older archived agents have no
  `repos` field even in their full record, which leaves them `unresolved` everywhere. A
  bulk delete, in a plan or a job, treats such an agent as a no-repository agent when its
  full record is `ARCHIVED` with no `latestRunId` and no named environment, and the profile
  grants every repository (`repos: ["*"]`), `environmentAccess: "account"` and
  `allowNoRepository`; a non-cloud environment type is still refused. Such a profile has no
  limit an agent that never ran could fall outside (`*` covers GitHub only, and a run could
  name another host). Narrower profiles, agents that ran, unarchived agents, list summaries,
  `cursor_delete_agent` and every other operation still treat missing metadata as
  unresolved.
- **Delete pacing.** Cursor refuses deletes past 1,000 an hour per account with HTTP 429
  (`rate_limit_exceeded`, observed 2026-12-05). `deletesPerHour` (default 900, maximum
  1,000) caps DELETE attempts in any 60-minute window, retries included, on top of
  `writesPerMinute`. When the hour is full the job waits before the next read, so the read
  it acts on is fresh. A `Retry-After` is honoured in full. A delete job's lifetime is
  `jobTimeoutMinutes` plus the sum of `ceil(6n / readsPerMinute)` minutes,
  `ceil(n / writesPerMinute)` minutes and `ceil(n / deletesPerHour)` hours (summed, because
  an agent waits for a read slot and then a write slot and few workers cannot overlap
  those waits), so 1,500 agents at the defaults get 60 + 38 + 19 + 120 minutes and finish
  instead of stopping with `JOB_TIMEOUT`. The minute a lost DELETE spends waiting between
  readbacks is not budgeted, so a job that loses many answers can still reach
  `JOB_TIMEOUT`. The deadline is a chain of timers, so a lifetime of weeks (a low
  `deletesPerHour` on a large job) is honoured rather than firing at once. Archive and
  unarchive jobs keep `jobTimeoutMinutes`. Other processes using the same key share
  Cursor's limit and are not metered here.
- **Cleanup plan.** `cursor_plan_agent_cleanup` previews a delete without changing
  anything, and building one is a background operation because a large account takes
  thousands of reads. Without `planId` the call starts a build and returns at once with
  `state: "building"` (`waitSeconds`, up to 40, waits for it first); with `planId` it
  returns that build's state. One build runs per server; the last three plans are kept.
  The response always carries `planId`, `state` (`building`, `ready` or `failed`),
  `reason` (failed only), `createdAt`, `expiresAt` (ready only: 60 minutes after the build
  finished), `options` (`olderThanDays`, `includeWithPr`, `checkArtifacts`) and `progress`
  (`phase`, `agents` listed, and `done`/`total` reads in the current phase). Only a ready
  plan adds `total`, `counts` (`delete`, `keep`), `keepReasons`, `withheld`, `artifacts`
  (with `checkArtifacts`: `withArtifacts`, `none`, `unavailable`), `items` (`decision`,
  `offset`, `limit` default 50 with 0 for counts only), `matching` and `nextOffset`, shrunk
  to fit `maxResponseBytes`. A build is `failed`, with a reason and no counts or rows, on a
  listing that repeats a continuation cursor, an upstream error, shutdown, or a deadline
  (ten minutes to list, then five plus twice the expected reads at `readsPerMinute`);
  a failed build is never usable. Its `reason` names the phase and the HTTP status or
  code only, never an agent id or path (the server log keeps the detail). When one read
  fails the build stops its other reads and finishes failing only after they settle, so
  a replacement build never overlaps them. Every archived agent older than `olderThanDays`
  (default 1) that the profile allows and that has no pull request in `repos[].prUrl` has
  its latest run read; the first matching reason keeps an agent: `NOT_ARCHIVED` (status
  not `ARCHIVED`), `OUT_OF_PROFILE` (the profile does not cover it, or its record does not
  say; see archived agents with no repository metadata above), `RECENT` (created less
  than `olderThanDays` ago, or an unreadable date),
  `ACTIVE_RUN` (the latest run is not finished) and `HAS_PR` (a pull request in
  `repos[].prUrl` or, since a PR opened during a run appears only there, the run's
  `git.branches[].prUrl`; skipped with `includeWithPr`). A list entry without `repos`, or a
  candidate whose entry lacks `latestRunId`, is read in full first; an agent counts as
  having no run only when its full record has none. A row is listed only
  for an agent the profile allows; others are counted in `keepReasons` and `withheld` and
  never listed. `checkArtifacts` adds one artifact read per delete candidate. A plan is a
  preview: the job checks again with fresh reads.
- **Choosing ids.** List with `includeArchived: false`. When `cursor_list_agents` reports
  agents it could not check, re-list with `limit` of 20 or less: unchecked rows are counted
  but their ids are not returned. Finish paging before archiving; unarchive moved an agent
  to the top of the list in live use. Bulk unarchive sets the opposite state; it is not an
  exact rollback.

**`cursor_list_agents` takes an optional `prUrl` filter.** Cursor documents it as "Filter
agents by GitHub pull request URL" (rechecked
2026-09-09, [list agents](https://cursor.com/docs/cloud-agent/api/endpoints#list-agents)), so
a pull request link is enough to find the agent behind it. The value must be
`https://github.com/<owner>/<name>/pull/<number>` with no credentials, query, or fragment —
the same shape rule launches use — and it is forwarded per call: continuing with `nextCursor`
means repeating `prUrl` yourself, because the server keeps no filter state between calls. The
filter narrows Cursor's answer, not the policy: an agent outside the active profile is still
hidden, and an unresolvable summary is still counted as unchecked. A filtered page reports
that the filter applied, and an empty one says so without claiming no agent ever touched that
pull request — Cursor decides what matches, pages may remain, and hidden items are not
counted.

**`cursor_inspect_runs` reads many runs you already hold ids for.** Monitoring a campaign
of dozens of agents through `cursor_get_run` alone means dozens of MCP round trips and
assembling the answers by hand. This tool takes up to 64 explicit `{agentId, runId}` pairs
and answers them in your order, at your indices. It removes round trips, not upstream
requests: each distinct pair is still one `GET`, run sequentially. It is a batch read and
nothing more — no scheduler, no stored campaign, no summary product, and no transcript. It
takes exact pairs only: it will not resolve an agent's latest run for you, so a recorded run
can never be silently replaced by a newer one. Repeats are read once upstream and reported
at every index you gave them.

Per item you get `outcome` and, except on a plain read, a stable machine `code`:
`read`, `denied` (`POLICY_DENIED`), `unresolved` (`SCOPE_UNRESOLVED`, or
`SCOPE_LOOKUP_FAILED` when the agent record could not be read), `error` (`HTTP_ERROR` with
`httpStatus`, `TRANSPORT_ERROR`, `CONTRACT_ERROR`, `IDENTITY_MISMATCH`, `TOOL_ERROR`) and
`notAttempted` (`NOT_ATTEMPTED`). Where `cursor_get_run` refuses the whole call for an agent
it cannot admit, a batch reports that item and keeps going: one undecidable agent among 64
must not hide the other 63. `unresolved` is the explicit statement that the profile question
was not answered — it is not a refusal, and it is not evidence the agent is out of scope.
Scope is not weakened for the batch: one fresh `AgentScope.resolve` per distinct agent, and
a run is never read for an agent that came back denied or unresolved. Cursor's own words
about a failure appear in the fenced text, never in a structured field.

A read item carries `status`, `terminal`, `durationMs` and `prUrls`. `prUrls` comes from the
run response's `git.branches[].prUrl`: agent-level git state Cursor reports alongside that
run, not proof this run opened the PR. Its absence is not proof no PR exists. The requested
`repos[].prUrl` — the PR a launch asked to work on — is deliberately never reported here.
An item too wide for the remaining budget to carry whole is reported with `compact: true`
and without its PR list, rather than silently as a run that reported no PR — and only when
dropping those parts is genuinely smaller, since on an item that had neither, `compact`
would be a field added and nothing removed. `status` is echoed capped at 32 bytes, which is
what lets the budget below be reserved before a read rather than after it.

Two bounds end a batch early, and both say so. One wall clock of 45 s covers scope
resolution and every read, from the same combined deadline and caller-cancellation signal
the other run tools use; retries and `Retry-After` stay the client's, with no second layer
on top. And the response budget is reserved before any item is admitted, so `summary` and
continuation can never be the fields that go missing: nothing is added that
`policy.maxResponseBytes` has not already covered, structured entry and text line together.
When either bound stops the batch, `complete` is `false`, `stoppedBy` names which one, and
`remaining` gives `{fromIndex, count, indices}` over *your* list — call again with the same
`runs` and that `fromIndex`. Successful reads are not repeated: the budget for an item's
compact form is reserved *before* its `GET`, so the batch stops one index early rather than
spending a request whose answer this response cannot carry and the next call has to buy
again. `complete` is never `true` while a requested index is undecided. At the 1024-byte
policy minimum a batch still returns a valid partial answer plus its continuation; with ids
long enough that not even one *decided* item fits alongside the summary, it refuses before
making any request, naming `maxResponseBytes` — a budget that could hold only
`notAttempted` lines is refused rather than spent, because reading 64 runs and reporting
none of them is a call that can only be made again.

`read:*` includes it. An explicit tool list must name `cursor_inspect_runs` for it to be
registered at all — the quickstart policy does not, so add it there when you start
monitoring campaigns.

**`cursor_get_usage` reports cost, not just tokens.** Alongside the REST-documented token
counts, the endpoint returns a `cost` object omitted from the REST OpenAPI and endpoint
field list, though current SDK documentation models it. `rawCostCents` and
`chargedCents` are surfaced per run and in total. `detail: true` includes token components. It is reported when present and omitted when absent — never defaulted to zero,
because "this cost nothing" is the one wrong answer about money.

**Steering.** Grant `cursor_steer_run` explicitly or through `*`. Send only
`agentId` and `prompt`. Cursor targets the agent's current turn, so a late
message can start another paid run. `steered` may include a run ID and
`queued` never does. After an uncertain response, check activity and
`cursor_list_runs` before considering another submission. Model-pinned
profiles cannot steer because the API rejects model selection. Ordinary
follow-ups never switch to steering automatically.

**Artifacts are not your code changes.** Code lands on the run's branch or PR.
`artifacts/` holds what the agent deliberately wrote there — a saved diff, a log, a
screenshot. Pass an exact listed path to `cursor_read_artifact` for a UTF-8 report
up to the smaller of `maxResponseBytes` and 256 KiB. The tool rejects oversized
downloads, fences the text and labels output clipping. It writes no files and
sends no Cursor credentials to S3. Explicit tool lists need the new name.
For binary or larger files, `cursor_get_artifact_url` returns a 15-minute presigned URL. **That URL is itself a bearer credential for the object** — do not pass it to a
third-party fetcher and do not paste it anywhere durable.

To collect a job's deliverables with no terminal access: ask the job, in its prompt, to
save its outputs under a job-specific folder such as `/opt/cursor/artifacts/<job-id>/`;
list them with `cursor_list_artifacts`; then pass the exact `artifacts/...` path it
returns to `cursor_get_artifact_url`. Keep the folder job-specific because the list covers
the whole agent, not one run, so it can include files from earlier jobs. Without a
truncation note, an empty list means only that the API returned none yet. With one, the
listing may omit the path you want, even when it shows none: raise `maxResponseBytes`
before treating the file as absent. A file usually appears within seconds of being written, with or without an agent run. On a VM resumed after a long suspension it was seen to appear only after the next agent run finished, so if a file is missing there, one `cursor_vm_keep_awake` run makes it show up. For other VM files (logs, telemetry, crash
dumps), `cursor_vm_get_file` reads any path when the terminal file grant is configured;
see [File transfer](terminal.md#file-transfer).

**Bounded activity is optional.** `cursor_tail_run` reads an excerpt and returns a
resume cursor, with REST status checked separately. It consumes at most 1 MiB of
stream input and 200 events per call, with bounded text and a 45-second total
ceiling. Partial reads can replay their final event-ID group to avoid skipping
unread events sharing that ID. Use `cursor_get_run` for the final reply and PR
metadata. This is not continuous UI streaming or a lossless log. A client that
supplies a progress token also receives counter notifications from `cursor_tail_run`
and `cursor_wait_run` while they read — this server's own poll, event, byte, and
elapsed-time counts, never Cursor's text, with no total and no percentage; see
[progress notifications](streaming.md#progress-notifications) for the cadence and
the one client version whose handling was checked — a token arriving and
notifications being consumed without disturbing the read, which is not a promise
that any client displays them.
See [the activity guide](streaming.md) for timeout, truncation, resumption, and
expired-stream behavior. Explicit quickstart profiles must add `cursor_tail_run`;
`read:*` profiles already permit it. Cancelling the tool call stops monitoring;
`cursor_cancel_run` is the separate operation that requests cloud cancellation.

**The whole replay is a separate tool, and it writes to disk.** `cursor_export_run`
takes one terminal run and writes every byte of its SSE replay to
`<root>/<agentId>/<runId>.sse`, plus a tool-call index and a terminal log beside it.
A bounded excerpt cannot preserve a whole replay, and upstream retention is not a
durability guarantee. Nothing it captures reaches the model; the response contains
totals and paths only.
Because it is the one tool that creates files on the host, it takes **two** operator
acts and `read:*` does not include it: the active profile must name
`cursor_export_run` (or be `"*"`), *and* an absolute export root must be configured
via `exportRoot` in the policy file or `CURSOR_MCP_EXPORT_ROOT`. Without a root the
tool is not registered at all. It refuses a non-terminal run, refuses when an export
or an earlier partial capture already exists rather than replacing or appending to
one, and publishes the raw file only when the bytes arrived through `done`. A second
export queues behind the one that is streaming to bound API pressure, and a fifth
waiter is refused. See
[the export contract](run-export.md) for the byte boundary, the collision rules, and
what "complete" does and does not claim.

### Environment platform and build setup

The [environment schema](https://cursor.com/schemas/environment.schema.json) defaults to Ubuntu and default virtualization.
Windows and macOS require preview access. Linux and Windows can request nested virtualization.
`baseInstall` runs after checkout and before `install` during a Build and must terminate.
Inspection summarizes it by digest. Local validation cannot confirm account eligibility.

Check executable selection in the actual task shell. In a December 2026 trial,
the Build installed Node 24 under `$HOME/.local/bin`, but the default VM shell
still selected Node 22. Check `command -v node` and `node --version` where the
task runs. Use an absolute path or set `PATH` in that process when the version
matters. An export during installation only affects that shell and its children.

### Recovering evidence from a stopped run

A run that has finished, errored, been cancelled, or expired leaves evidence in
several places, and they decay at different rates. Work down this list; each step
names the endpoint it uses, and says whether a tool here calls it.

Capture promptly; retention and continued upstream availability are not guarantees.

1. **The recorded stream, first — it is the only complete record, and the only one
   with a clock on it.** `GET /v1/agents/{id}/runs/{runId}/stream` replays the whole
   run, including earlier events. A retention duration without a known epoch is
   not an expiration deadline. Capture early instead of assuming a recovery window.
   - `cursor_export_run` writes the whole replay to disk, when an operator has
     granted the tool and configured an export root. This is the step that preserves
     evidence past retention.
   - `cursor_tail_run` reads a **bounded excerpt** — at most 1 MiB and 200 events per
     call — and is not an archive. An excerpt is a sample, not a copy of a long run. It may replay events you
     have already seen (ids repeat and cannot deduplicate), and a single event or
     ID group larger than its budget can stop the cursor advancing. **If the cursor
     does not advance, stop repeating the call** — nothing changes — and use
     `cursor_export_run`, `cursor_get_run`, or Cursor's own UI instead. Chaining tail
     calls is not a recovery procedure and will not reconstruct a long run.
   - `done` means the stream ended. It is not proof the run succeeded and not proof
     Cursor delivered everything: delivery is documented as best-effort and a dropped
     event is never redelivered. `cursor_export_run` reporting `complete` means the
     bytes it received arrived through `done` under the contract in
     [`run-export.md`](run-export.md) — the same limit, stated precisely.
2. **Artifacts.** `cursor_list_artifacts` (`GET /v1/agents/{id}/artifacts`) and
   `cursor_get_artifact_url` (`GET /v1/agents/{id}/artifacts/download`). These hold
   only what the agent deliberately wrote to the artifact directory. Artifacts are
   agent-scoped, not run-scoped: an `updatedAt` close to a run is a **heuristic for
   which run produced a file, not proof of it**, and it is no evidence at all that
   the file corresponds to a push or a branch.
3. **The legacy conversation route, if the stream has expired.**
   `GET /v0/agents/{id}/conversation` returned user and assistant text only — no tool
   calls, no terminal output — and v1 has no equivalent. **There is no MCP tool here
   for it**, and this repository bundles no recovery script: call it yourself, with
   your own API key, if you decide you need it. Treat it as a last resort whose shape
   is a v0 surface Cursor may withdraw.
4. **Run detail and usage.** `cursor_get_run` (`GET /v1/agents/{id}/runs/{runId}`) is
   the authority for terminal status, and for the final reply and branch/PR metadata;
   a branch name is not a push, only `prUrl` is. `cursor_get_usage`
   (`GET /v1/agents/{id}/usage`) gives tokens and, when present, cost.
   `cursor_get_run` displays a returned `result` whatever the status. An absent
   result means Cursor sent none, not that the tool withheld it.

Quota exhaustion is a reason to stop launching and attempt to collect existing
evidence promptly; it does not guarantee continued read access.

**VM-only data needs a reachable machine.** Uncommitted files, scratch directories,
and output saved only on VM disk are not reconstructed by run-stream reads. When
the original machine remains reachable, the optional [direct terminal tools](terminal.md)
can inspect those files even after a run stops, without a further agent prompt or
running IDE. See [terminal access to Cloud Agent VMs](cursor-capabilities.md#terminal-access-to-cloud-agent-vms).
An existing agent record does not guarantee an accessible machine or surviving
files. Collect required results while access works; neither terminal access nor
VM-local logs guarantee recovery after machine loss. MCP restart also discards
local terminal handles and retained output; it does not adopt prior PTYs. Dropped
run-stream events cannot be reconstructed from VM access unless their contents
were independently saved there.

Out of scope: self-hosted fleet management (pools, workers, claim, worker tokens), which
needs a service-account key and a different operator model; and webhooks, which remain
v0-only until Cursor ships them on v1.

## Development

Use Node.js 24 LTS for source builds. The built server requires Node.js 20.3 or
later; the locked development and test tooling requires Node.js 20.19+, 22.12+,
or 24+.

```bash
npm ci
npm run typecheck
npm test
npm run build
```

`npm run smoke` and `npm run smoke:write` are maintainer live-API checks, not source
installation steps. Both need a real key; the write tier targets the maintainer's
repository and starts paid Cloud Agent work. Use the credential-free checks above
for source validation.

`npm run smoke:terminal -- --agent bc-...` is a separate live check of the VM terminal
bridge, which depends on unpublished Cursor RPCs. It is not part of the two tiers
above and runs none of their checks. It refuses to start without an explicit agent ID
and needs `CURSOR_API_KEY`, a built `dist/`, and an existing VM that is already
reachable. It spends no agent quota: it never wakes the VM and never starts an agent
run, so a suspended VM fails its status step and the run stops there. See
[Live smoke check](terminal.md#live-smoke-check).

The unit tests use fake transports and need no credentials. Live smoke checks are
separate opt-in maintainer operations; they are not part of snapshot validation.

### Landing

Pull requests are currently disabled for this repository. When the user authorizes
landing, use the Git workflow:

1. Verify the repository, current branch rules, and exact reviewed commit. Start
   from a clean checkout synchronized with `origin/main`.
2. Fast-forward `main` to one independently shippable reviewed commit with
   `git merge --ff-only <reviewed-sha>`, then use an ordinary `git push origin main`.
   Existing branch rules and required checks remain authoritative.
3. Wait for the push-triggered `ci` workflow to pass for that exact SHA before
   landing the next unit. Investigate a failed run before continuing.

PR-creation permission errors, HTTP 403, and HTTP 404 do not establish an
authentication failure. Check GitHub's repository setting:

```bash
gh api repos/ebrindley/cursor-mcp --jq .has_pull_requests
```

`false` confirms that PRs are disabled. If the setting differs from this guide,
follow the workflow permitted by the current repository rules. A failed lookup
leaves the setting unknown. Confirm the cause before proposing login or
repository-setting changes.

## Version

The server reports one version string in the MCP `initialize` handshake and from
`dist/bin.js --version`, which answers with no key and no policy file:

```
0.2.0+g0123456789ab
```

The base is `package.json`'s `version`, the authoritative source (the lockfile mirrors it);
`src/version.ts` reads it relative to itself, so the same code answers from `src/` and from a built release. The
build metadata is the commit the release was built from, stamped by `npm run build` into
`dist/build-info.json` when `CURSOR_MCP_RELEASE_SHA` is set to the
commit being packaged (see [package preparation](#preparing-a-package)). A build without it reports `+unknown`, so a working-tree build or an
older installer is never mistaken for a specific commit. Build metadata identifies the source commit; it does not order releases.

The version moves only when the client-visible contract does. A tool added, removed, or
renamed, an input or output schema change, or a change to the policy file's schema or gate
semantics bumps the minor version; a behavior fix with no contract change bumps the patch;
docs, tests, and refactors bump nothing. The bump lands in the same commit as the change, so
a machine tracking the branch tip never runs a mislabeled build. Published release tags
use `v0.x.y`, with release notes describing incompatible changes and policy updates.

### Changes in 0.30.0

`cursor_trigger_build` with `kind: "manual"` and a `cursor_save_environment` call with nothing
it can save now declare the fields of the owner guidance they return: `action`, `authority`,
`nextSteps` and related details. A client that checks declared output used to reject that
answer and show a schema error instead. Three smaller corrections came in 0.29.1 to 0.29.3:

- 0.29.1: the documentation, tool descriptions and refusal no longer say that a `prUrl`
  launch works on the pull request's own branch, and explain how to update a pull request.
  Which launches are accepted is unchanged.
- 0.29.2: `cursor_get_environment_configuration` lists an environment's repository file as
  an unread candidate, and Cursor's saved copy as a separate `database` candidate. The digest
  was attributed to the file before, so a caller that reads the first candidate's digest must
  now read the `database` one.
- 0.29.3: when a run's branch list exceeds the response budget, `cursor_wait_run` returns
  the result instead of an error. It and `cursor_get_run` now shorten the list by whole
  entries, because a pull request link cut short can name a different pull request.

### Changes in 0.29.0

This version covers REST environment creation, saving, Build settings and deletion,
draft branch overrides, secret readiness, the operator CLI and macOS support.
Pinned launches require a single visible environment matching name, ID, owner
and repository policy. Reads, follow-ups, profile-scoped terminal admission and
bulk operations check the live pin too. Cancelling a run still uses the original
scope or the exact launch receipt, even if the pin has gone stale. Cursor accepts
a name on launch, so a change can race this check. Creating or setting `repositoryDependencies` requires the same GitHub
repository grants as the target environment. Repository-free targets cannot add
dependency credentials.

### Changes in 0.28.0

`cursor_terminal_execute` and `cursor_terminal_read` accept `untilExit`. When true, the wait
ignores new output and returns once the command has exited or finished stopping after a
timeout or cancel, or when `waitMs` runs out, so a command that takes half a minute no longer
needs a read every 10 seconds. Read's `waitMs` maximum rises from 10,000 to 40,000;
execute's stays at 10,000. Nothing else changes.

### Changes in 0.27.1

A bulk delete whose answer was lost now reads the agent up to three times over about a
minute before calling it `uncertain`, instead of once straight away. In a 432-agent
cleanup all 22 lost answers were deletes that had applied, yet the immediate read
confirmed none of them. An `uncertain` item lost in transit also carries a `detail` saying
whether the client timed out or the connection failed. Each delete's read budget rises
from four reads to six, which lengthens a delete job's computed lifetime.

### Changes in 0.27.0

`CURSOR_MCP_UPLOAD_ROOT` names one extra absolute folder that `cursor_vm_put_file` may read
from. It always joins the upload roots, like `vm.files.inputRoot`, so a launcher can stage
files in a private folder without changing the server's working folder. Secret paths inside
it are still refused. Nothing else changes.

### Changes in 0.26.0

A bulk delete (`cursor_plan_agent_cleanup` and `cursor_start_bulk_job`) under a profile
that grants every repository and environment (`repos: ["*"]`, `environmentAccess:
"account"`, `allowNoRepository`) now admits an archived agent whose full record has no
`repos`, no `latestRunId` and no named environment, as a no-repository agent. Such legacy
agents were `OUT_OF_PROFILE` in every cleanup plan and `SCOPE_UNRESOLVED` in every delete
job. `cursor_delete_agent`, other operations and narrower profiles are unchanged.

### Migration in 0.25.0

`cursor_vm_get_file` and `cursor_vm_put_file` copy whole folders. [Folders](terminal.md#folders)
describes the behavior. No policy change is required, and nothing else differs from 0.24:

- A `remotePath` that is a folder on the VM was refused as `remote_not_a_file` in 0.24.
  It is now copied.
- New `vm.files` settings are `maxFolderFiles` (default 1,000, up to 10,000) and
  `maxFolderBytes` (default 64 MiB, up to 1 GiB). Existing files keep `maxFileBytes`.
- New refusal reasons are `remote_folder_has_special_files`,
  `local_folder_has_special_files`, `folder_too_many_files`, `folder_too_large`
  and `folder_overwrite_unsupported`.

### Migration in 0.24.0

File transfer gains destinations, defaults and limits, set by new `vm.files` settings.
[Where files go](terminal.md#where-files-go) describes them. No policy change is
required, but these behaviors differ from 0.23:

- `cursor_vm_get_file` no longer takes `localName`. Pass `localPath` instead, which is
  absolute or relative to the download folder. Results carry the absolute `localPath`
  in place of `localFile`.
- With no `localPath`, a download lands in the OS Downloads folder, not in
  `<exportRoot>/<agentId>/files/`. To keep the old place, set `vm.files.downloadDir` to
  that folder or pass `localPath`. Downloads no longer need an export root, and the
  export root stays an allowed download folder when one is configured.
- A download that finds its destination taken is renamed (`name (1).ext`) instead of
  refused with `local_file_exists`. Set `onCollision: "fail"` to keep the refusal.
- Downloads are marked as coming from elsewhere (quarantine flag on macOS, Mark of the
  Web on Windows). Set `quarantine: false` to turn this off.
- `cursor_vm_put_file` no longer needs `vm.files.inputRoot`. It reads from the OS
  Downloads folder and the folder the host started the server in, plus `inputRoot` and
  `uploadRoots` when set, and always refuses known secret locations. A relative
  `localPath` now resolves against the folder the host started the server in, not
  against `inputRoot`: pass absolute paths, or update callers that relied on the old base.
- New refusal reasons are `download_dir_not_configured`,
  `local_path_outside_download_roots`, `local_directory_missing`,
  `local_path_outside_upload_roots`, `upload_roots_empty` and `local_path_secret`.
  `export_root_not_configured` (get) and `input_root_not_configured` (put) are gone, and
  so is the artifacts hint that came with the first.
- `maxFileBytes` defaults to the old 1 MiB and can be raised to 64 MiB. Large files are
  slow over the terminal channel.
- `cursor-mcp setup --terminal` now also sets `vm.files.enabled: true` and adds
  `cursor_vm_get_file` and `cursor_vm_put_file` to the profile, because terminal
  execution already allows more than they do.

### Changes in 0.23.0

Bulk jobs can delete. Cursor has no bulk delete endpoint and refuses more than about
1,000 deletes an hour per account, so deletion is a paced background job like archiving.

- `cursor_plan_agent_cleanup` is new (a read; `read:*` grants it). It builds a preview of
  which agents a delete would remove in the background and is read by `planId`.
- `cursor_start_bulk_job` accepts `action: "delete"` with `agentIds` or `planId`, `confirm`
  and `requireArchived`. Its registration is unchanged; a delete is refused at call time
  unless `deleteEnabled` is true and the profile permits `cursor_delete_agent`. New item
  state `skipped` (codes `NOT_ARCHIVED`, `RUN_ACTIVE`, `HAS_PR`) and done code
  `ALREADY_GONE`; the tool is annotated destructive only where a delete could run;
  `cursor_get_bulk_job` takes `state: "skipped"`.
- Policy `bulk.deletesPerHour` (default 900, maximum 1,000) paces deletes. Archive and
  unarchive jobs behave as before, and a policy without the setting loads unchanged.

### Changes in 0.22.0

`CURSOR_MCP_PROFILE=<name>` selects the profile a server process runs under, and
`setup --cleanup-profile` adds a `cleanup` profile for deleting agents. Nothing changes
unless the variable is set or the flag is run: an existing policy and a server started
without the variable behave as in 0.21.1, and no tool is added, renamed or removed.

The policy schema is unchanged. A server started with an unknown profile name refuses to
start, as an invalid policy does. `doctor` shows the selected profile and reports an
unknown one with the available names. Running `setup --cleanup-profile --yes` sets
`deleteEnabled: true`, and refuses when that would give another profile a tool the
switch unlocks (see [the cleanup profile](#the-cleanup-profile)). To undo it, remove
the `cleanup` profile, restoring any earlier `cleanup` profile that setup replaced, and
restore `deleteEnabled` to its previous value; standard account setup also sets it to
`true` for the terminal tools, so do not set it to `false` by habit.

### Changes in 0.21.0

The VM lifecycle and file tools are renamed to `cursor_vm_*`. The server registers no
aliases, so clients and prompts must call the new names. `cursor_terminal_execute`,
`read`, `cancel`, `reset` and `session_*` keep their names. Status output keeps its
`sessionId` and `retainedResults` fields.

| Before | Now |
| --- | --- |
| `cursor_terminal_status` | `cursor_vm_status` |
| `cursor_terminal_wake` | `cursor_vm_wake` |
| `cursor_keep_awake` | `cursor_vm_keep_awake` |
| `cursor_terminal_put_file` | `cursor_vm_put_file` |
| `cursor_terminal_get_file` | `cursor_vm_get_file` |

The policy gains a top-level `vm` block holding `agentId`, `targets`, `maxTargets` and
`files: { enabled, inputRoot }`; `terminal` keeps only `executeEnabled`. File transfer
registers when `vm.files.enabled` and `terminal.executeEnabled` are both true and no
longer needs `deleteEnabled`. `cursor_vm_put_file` with `overwrite: true` is refused
unless `deleteEnabled` is true, and `cursor_vm_get_file` is a local write that `read:*`
does not grant.

Migration: a 0.20 policy still loads through 0.24.x. `terminal.agentId`, `targets`,
`maxTargets` and `inputRoot` are read as the `vm` equivalents, and the old tool names in
profile `tools` lists are mapped to the new ones, each with a logged warning; the file
is never rewritten. A legacy-form policy keeps the 0.20 tool surface, with file
transfer enabled only when both `terminal.executeEnabled` and `deleteEnabled` are true.
A setting present in both forms is rejected. Update any clients or automation that reference the old tool names first,
then update the server and, when convenient, the policy file.
Running `setup --yes` under 0.21 writes the 0.21 form: the `vm` block, which 0.20
rejects, and the `cursor_vm_*` tool names, which 0.20 does not register. Before rolling
back to 0.20, restore the 0.20 policy. Without a copy, convert it by hand. Rename every
`cursor_vm_*` entry in profile `tools` lists back to the names in the table above. If
the policy has a `vm` block, move `vm.agentId`, `targets` and `maxTargets` into
`terminal`, move `vm.files.inputRoot` to `terminal.inputRoot`, and delete `vm`. 0.20
has no `files.enabled` switch and grants file transfer through `deleteEnabled`, so unless
`vm.files.enabled` was true (false or absent both mean off), leave both file tools out of every converted profile and
replace a `*` grant with an explicit list that excludes them.

### Changes in 0.20.0

New tools `cursor_terminal_put_file` and `cursor_terminal_get_file` copy one file of up
to about 1 MiB between this host and an agent's VM over the terminal bridge. Upload
reads only from the new `terminal.inputRoot` folder, stages a `.part` file, checks its
sha256 and renames it into place, and replaces an existing file only with
`overwrite: true`. Download writes into the export root. Like execute, both need `executeEnabled` and
the destructive grant (`deleteEnabled`). Both stay on the VM they started on, and
report `machine_changed` if it is replaced. The final rename needs GNU `mv` on the VM.

`cursor_terminal_execute` and `cursor_terminal_read` accept `waitMs` to wait for
output in one call. Retained output keeps the first 16 KiB and the last 48 KiB, and
reports any gap with `outputGapStart` and `outputGapLength`. Status and execute report
an opaque `machineFingerprint`; passing `expectedMachineFingerprint` to execute
refuses with `machine_mismatch` before anything runs on a different VM. Reattach,
proxy 5xx and credential refresh are more tolerant, and `cursor_terminal_reset` can
release a transfer whose start was never confirmed.

`cursor_keep_awake` reports `terminalBefore` as well as `terminal`, no longer forces
agent mode, and finishes inside one 55 second deadline. With too little time left it
sends nothing and reports `not_submitted`.

`cursor_get_build_logs` reads the published REST logs endpoint and launches no agent.
A resume handle from the old delegated read gets a retired outcome. For a
repository-limited profile, log text is withheld unless every repository is in
scope and the environment has not changed since the Build started.

`cursor_trigger_build` accepts `kind: "rebuild"`, one non-draft Build of the saved
configuration that new agents boot from once it succeeds. It needs the
`activationEnabled` policy gate and `confirmNonDraft: true`. The Cursor CLI write
path detects the 2026.11 command shapes and reports `CLI_FEATURE_GATED` when the
installed CLI lacks them.

`npm run smoke:terminal -- --agent <id>` checks the terminal bridge on one existing VM
with one command and one shell, and starts no agent run. Reconnect existing MCP clients to load the new tool schemas.

### Changes in 0.19.0

A confirmed `cursor_trigger_build` or eligible `cursor_refresh_environment_toolchain`
returns the accepted draft Build ID immediately. A positive `waitMs` or explicit
monitor settings opt into exact readback. A trigger can also supply `previousStatus`.
Refresh `ADOPTED` confirms acceptance; check `trigger.draftVerification` for draft
verification. If requested observation yields no Build row, refresh reports
`DRAFT_STATUS_UNVERIFIED`. Use `cursor_get_build` to follow a
receipt after the tool returns. Grant this read separately to callers that need it.
A repository-limited Cursor API key cannot start a Build through this endpoint.
Uncertain submissions require read-only reconciliation. No write is retried.

An exact row with `draft: false` produces `DRAFT_STATUS_CONTRADICTED` and guidance
for checking the active boot selection. A refresh identifies the caller as the
source of its freshness inputs and labels API receipts and exact reads separately.
Draft admission enforces an existing environment restriction by stable ID, including
after a rename. Oversized history reads use smaller pages within the recent window.
Historical repository permissions are resolved once per request.

Delegated reports accept a null completion timestamp for a pending Build.
`cursor_tail_run` reports `pagingBlocked` and a recovery action when a complete
event group cannot fit. Reconnect existing MCP clients to load the new tool schemas.

### No-repository VMs by default

In a profile permitting `cursor_create_agent` (including `tools: ["*"]`), call
`cursor_create_agent` with just a prompt to start a repository-free VM. You can
also pass `noRepository: true` explicitly. Both omit `repos` and `env` from the
API request. Inference applies only when every repository, environment, and source
option is absent. Empty, invalid, denied, or conflicting target options still fail;
they never fall back to a plain VM. `noRepository: false` requires a target.
Model pins and caller-supplied agent IDs retain their existing behavior.

`allowNoRepository` remains an optional profile override: `false` denies these
launches and lifecycle access; `true` explicitly permits no-repository access.
It never grants tools that the profile does not permit. When omitted, profiles
without the create tool retain their previous access. `repos: []` permits no
repository targets but does not disable repository-free VMs; `repos: ["*"]`
permits any repository the Cursor account can access without naming each one.
Named environments still require their own allowlist entries.

Repository launches may select a saved repository environment. Named-environment
launches select that environment explicitly. No-repository mode requests neither;
it does **not** establish a clean filesystem. Inspect the VM before claiming clean
installation evidence. Unexpected targets in the create response trigger an
attempt to cancel the initial run. Cursor can assign a named environment after
acceptance. For unnamed launches, `targetVerified` stays false. One bounded
follow-up read can flag `lateTargetMismatch`. Inspect or cancel the returned run
if flagged. There is no automatic cancellation after that first response.

The same policy permits reads, follow-ups, artifacts, and cancellation for
repository-free agents across MCP sessions, subject to each tool's permission.
It requires fresh metadata with an explicit empty repository list and no named
or non-cloud environment. Missing metadata still fails closed.

Migration in 0.3.0: launch-enabled profiles with the setting omitted now gain
no-repository access, including existing agents created elsewhere on the account.
Set `allowNoRepository: false` to retain a repository/environment-only profile.
The VM may receive runtime secrets and network access; this permission is not a
secret-free or egress boundary. The former session-local restriction caused
authorized repository-free runs to become inaccessible after a restart. Replacing it
with the existing profile decision preserves tool permissions, explicit target
allowlists, target readback and the separate deletion gate.

## Preparing a package

Use a clean checkout at the commit you intend to distribute, with Node 24 LTS.
Build with that commit's identity, then pack the built files locally:

```bash
npm ci
CURSOR_MCP_RELEASE_SHA="$(git rev-parse HEAD)" npm run build
npm run check:bin
npm pack --ignore-scripts --pack-destination /absolute/path/artifacts
```

`npm pack` does not publish. Test installation of the resulting tarball in an
empty directory and verify `cursor-mcp --version`, `--help`, setup, and offline
doctor there. Keep source-build (`+unknown`) and stamped-release identities distinct.
Use the source commit identity when building a public package. Publishing remains
a separate owner action. Use npm provenance from a supported release runner when
publishing; no automatic publishing workflow is installed here.

### Installing a package artifact

For a downloaded tarball, install it at a stable location:

```bash
npm install --prefix /absolute/path/cursor-install /absolute/path/cursor-mcp.tgz
```

Register `/absolute/path/cursor-install/node_modules/.bin/cursor-mcp` with your
client. Use its `setup`, `doctor`, and `--version` commands as in the
[quickstart](../README.md#quickstart).

The npm package is not published yet. Once published, clients can use `npx -y`
with `@ebrindley/cursor-mcp` pinned to a published version instead of a source
checkout. Verify that the version exists before registering it.


### Model parameters and usage detail (0.7)

`cursor_get_workspace_control({control: "models", detail: true})` returns
`details` alongside the ID list, including upstream `parameters` and `variants`
when available. `cursor_list_models` remains a compact no-argument call. Do not treat a truncated catalog as a complete
account catalog. The MCP has no provider-specific model default.

`cursor_create_agent` and `cursor_create_run` accept the same generic `model`
selection as a profile pin. A string remains shorthand for `{id}`. Parameter
order is insignificant; duplicate parameter IDs are refused. A pin with explicit
parameters requires the complete matching selection if a caller overrides it.

`cursor_get_usage({agentId, detail: true})` adds `usage` token components at the
total and per-run levels. `rawCostCents` and `chargedCents` are separately exposed
whenever returned, including zero. Missing cost is unknown, not zero. Compare
weighted input/output/cache pricing after settlement; this is billing evidence,
not proof of the executed model or an account-wide remaining balance.

The published `@cursor/sdk@1.0.31` cloud implementation sends `model` in the
same REST follow-up POST even though OpenAPI omits it. Its run/result model is
client-supplied, not execution attestation. This server adds no SDK dependency,
new tool, or new gate: it extends the existing model pin from creation to
follow-ups. Existing pins therefore now apply to both operations.

### Public Build reads

`cursor_list_builds`, `cursor_get_build`, and `cursor_get_active_build` use the API key,
are available under `read:*`, and launch no agent runs. Supply `environmentPublicId`
or an allowed environment name. A pinned name avoids catalog resolution; ambiguous
or unresolved names require an explicit ID. Identity, ownership, and repository
grants are checked before Build reads.

List reads return up to one API page (up to ten Builds), optionally filtered by `statuses`.
Follow `nextCursor` using the same target and filters even when a filtered page is empty.
If full Build rows exceed `maxResponseBytes`, the cursor resumes within the page. A
changed page requires restarting the list. A row marked `compact: true` gives the
Build and environment IDs, status, draft and trigger information, and available timestamps for health assessment. Exact reads use `buildId`;
optional `monitorAttempts` and `monitorIntervalSeconds` bound polling within a
45-second deadline that includes environment resolution. A 404 on an exact id
can occur during initial visibility. If it persists, the response reports
`READBACK_UNAVAILABLE` with the requested ids and an unknown outcome.
`previousStatus` detects terminal-status regression.
These public reads replace delegated list/get missions; delegation resume handles,
page-count requests, and delegated wait parameters do not apply.

Active readback identifies either `type: build` with a `buildId`, or
`type: universal_image`. It describes new-agent boot selection, not existing
processes. A successful Build is not proof of activation. Delegated inspection
continues to report only the active-state evidence available to its own authority.
