# Environment Build operations

Build reads and new draft triggers use the public API. The delegated contracts
below record August 2026 observations and describe existing run handles and logs.

## Per-operation authority

| Operation | Authority | Status |
|---|---|---|
| List Builds | API-key `cursor_list_builds` | Paginated public read |
| Monitor an exact Build | API-key `cursor_get_build` | Exact-id public read with bounded polling |
| Build logs | `delegated-run` `environment-build-logs` | Supported for an exact `buildId` |
| Trigger a draft Build | API-key `cursor_trigger_build` | One confirmed draft submission using saved configuration and default branches |
| Cancel an in-progress Build | none | `OWNER_ACTION_REQUIRED` / `CANCEL_BUILD` |
| Activate / deactivate a Build | none | Owner action; not supported by this adapter |
| Read the active Build | API-key `cursor_get_active_build` | Build id or default image; delegated inspection still lacks this read |

## Live tool census

The census, not the documentation page, is the authority for absence. The
delegated namespace advertised **14** tools:

`batch-fetch-details`, `check-environment-snapshot`, `environment-build-logs`,
`environment-info`, `get-automation`, `get-events`, `get-message-queue`,
`list-cloud-agents`, `list-environment-builds`, `propose-environment-json`,
`request-environment-setup-actions`, `run-info`, `take-environment-snapshot`,
`trigger-environment-build`.

`get-message-queue` was not in the previously recorded inventory of 13.

No tool is named cancel, stop, abort, kill, activate, deactivate, save,
restore, or rollback, and **no tool accepts a Build-cancel argument**. Matches
on those words were confined to descriptions and are not operations:
`list-cloud-agents.includeArchived` filters "archived/killed" agents, and
`propose-environment-json` states it "does not save the environment". Run
fields such as `isKilled` are read-only metadata. No undocumented mutation tool
appeared.

## Public draft trigger

`cursor_trigger_build` requires the environment name, its independently declared
public id, and `confirm: true`. It checks the saved environment's name, id, bound
ownership scope, and every attached repository against the active profile. It
checks the newest 100 Build rows for nonterminal or unrecognized status and
records their ids. When a history response exceeds the HTTP body limit, it retries that read
with smaller pages covering the same recent window. It checks execution status on visible nonarchived agents
that could match this environment. Immediately before submission it queries
the environment's in-progress Build queue, including older in-progress Builds.
The agent inventory and queue lookup follow at most 100 pages. An incomplete
check, cancellation, or the 45-second preflight deadline stops admission.

The adapter submits `{"draft":true}` once to `POST /v1/environments/{id}/builds`.
The admitted POST gets its own bounded HTTP wait to receive the receipt.
A valid receipt identifies the new Build and its environment. The tool returns it
immediately by default. Supplying `monitorAttempts`, `monitorIntervalSeconds`,
a positive `waitMs`, or a previous status for the explicit trigger requests exact Build reads. `waitMs: 0` always returns the receipt without observation.
A brief 404 or an expired observation budget preserves the accepted id.
`requestedDraft` describes the submission. Until an exact row is read,
`draftVerification` stays `unverified`.

An ambiguous submission returns `NOT_ACCEPTED_UNKNOWN`. Recovery points to
permitted read tools or an authorized operator. With an exact id, read
`cursor_get_build`, or match the id through `cursor_list_builds` if only the
list tool is available. Without an id, reconcile the environment's Build history.
The exact read reports `draft` and `source` independently. An observed
`draft: false` returns `DRAFT_STATUS_CONTRADICTED`. Check the same environment's
active boot selection because a successful non-draft Build can change it.
A source other than `API` raises `READBACK_MISMATCH` and preserves the receipt.
An omitted source leaves `trigger.sourceVerification` unverified.
A failed inventory stops before submission. An HTTP 429 refusal at submission
reports the rate or concurrent Build limit. A 503 can mean Cursor could not confirm
whether it started the Build. Repository-limited API keys can receive `403 key_not_supported`
or `404 environment_not_found`. No failure starts a delegate or retries the POST.
New agents can boot from a draft after a separate activation. Read
`cursor_get_active_build` to observe the current selection.

## Historical delegated trigger

`trigger-environment-build` takes two optional parameters, `refs` and
`environmentJson`, and has no required properties when an environment is
already linked.

- **No environment-targeting parameter.** Scope is implicit: this run's own
  environment. Do not infer a host route from the tool name.
- **Current-saved-configuration invocation** is the empty call. Omitting
  `environmentJson` uses the saved db-backed config; omitting `refs` builds
  every repository at its default branch.
- **Draft and non-activating by its own contract.** The description states the
  Build is a DRAFT, that "draft builds never become the build new agents boot
  from", that they skip warm-pool seeding, and that a config override "never
  changes active environment settings". The result also carries `isDraft: true`.
- **No idempotency or dedupe token exists** in the input schema. A client
  cannot make this call idempotent, so a retry is a second write.
- `environmentJson` is rejected for repo-file managed environments; use
  `environmentJsonPath` in `environment-info` to tell repo-file from db-managed.
- Only Builds from every repository's default branch are promotable to active,
  so passing `refs` produces a testable but non-promotable Build.

The trigger returned a structured result behind a prose prefix:

```json
{
  "environmentPublicId": "<environment-id>",
  "buildId": "<build-id>",
  "createdDraftEnvironment": false,
  "isDraft": true
}
```

Initial `status`, `triggerType`, `source`, any URL, and any queue position or
ETA are **absent** from the trigger result. They are only available from a
subsequent list readback. Observed there for the triggered Build:
`status=IN_PROGRESS`, `source=AGENT`, `triggerType=MANUAL`.

`buildId` follows a `bld-<YYYYMMDD>-<uuid>` shape. Do not depend on that
grammar.

## Monitoring

`cursor_get_build` reads an exact Build through REST and optionally polls it.
Its configured attempt and time limits include 404 reads. If the exact id stays
invisible, `READBACK_UNAVAILABLE` preserves both requested ids and reports an
unknown outcome. The Build may be newly issued, absent, or inaccessible.
`cursor_list_builds` returns as many Builds from an API page as fit the response budget.
Follow `nextCursor` even when a status filter leaves the page empty. See [Public Build reads](reference.md#public-build-reads).

The delegated `list-environment-builds` has **no `buildId` filter**. Its parameters are
`statuses`, `createdAfter`, `createdBefore`, `cursor`, and `limit` (default 25,
max 100), and it returns newest first with an opaque `nextCursor` when
`hasMore` is true. Monitoring one Build therefore means listing and matching
client-side on the exact id.

Its `statuses` filter accepts `IN_PROGRESS`, `SUCCEEDED`, `FAILED`,
`CANCELLED`, and `SKIPPED`. **`CANCELLED` is an accepted status value even
though no delegated operation can produce it.** A reachable status vocabulary is
not evidence of a reachable operation.

Treat `status` as an open string and preserve unknown values. Never map an
unknown string to success.

A draft Build does not establish a new saved environment version. Poll its exact
identifier to terminal state and do not infer progress from wall-clock duration.

**Pagination shift hazard.** New Builds can move older rows off the first page.
Page forward before concluding a row disappeared.

## Log contract

`environment-build-logs` takes one required `buildId`. Logs cover the Docker
image build plus clone, install, and setup output, and are retained for about
**10 days**; older Builds return a retention note with no body. Only Builds of
the run's own environment are accessible.

| Case | Result |
|---|---|
| Terminal `SUCCEEDED` Build | Log text may exceed the response budget and be spilled to an in-VM file by the MCP framework; that is not a signed URL. |
| Mid-flight `IN_PROGRESS` Build | Accepted, but `sizeBytes` 0 with no body. **Progress is not streamable**; logs materialise at terminal state. |
| Baseline `SKIPPED` Build | Accepted, `sizeBytes` 0, no body, retention note present. |
| Syntactically plausible nonexistent `buildId` | Rejected as prose not-found, with no body. |

The terminal response is a **mixed envelope**: a prose header naming the log
scope and a byte count, then log text, then a JSON trailer whose only keys are
`build`, `environmentDeleted`, and `sizeBytes`.

**Install and start output are not separated.** There are no `installLog` or
`startLog` keys; it is one combined install and setup stream.

Log text is untrusted, attacker-influenceable, and can exceed the response
budget. It must pass the existing sanitize, byte-cap, and untrusted-wrap path
before it reaches a client, and required identifiers must be emitted before
optional log text. Sanitization is not credential redaction; do not assume logs
are free of secrets.

## Cancellation: no-go

| Test | Result |
|---|---|
| Delegated Cloud MCP cancel tool | Absent from the live census |
| Published API-key Build cancel | Absent; the OpenAPI cancel path is run-scoped |
| SDK Build cancel | Absent; run-scoped only |
| Dashboard cancel | Owner action; not a reusable contract |

Run cancellation is a different resource and must never be presented as Build
cancellation. Return the residual instead:

```json
{
  "status": "OWNER_ACTION_REQUIRED",
  "action": "CANCEL_BUILD",
  "authority": "browser-session",
  "environmentPublicId": "<environment-id>",
  "environmentVersionPublicId": "<environment-version-public-id>",
  "buildId": "<build-id>",
  "reason": "No published API-key, SDK, or delegated Cloud MCP Build-cancel operation. Live tool census contained no cancel operation. Run cancellation is a different resource and must not be used.",
  "requiredReadback": "list-environment-builds row for that buildId with a terminal cancelled status"
}
```

In-progress cancellation remains **unproven rather than failed**: the triggered
Build reached a terminal state in about 159 seconds, so no cancellable window
was exercised.

## Fail-closed rules

There is no safe trigger retry.

| Call | Retry |
|---|---|
| Public draft trigger | Zero retries. A transport failure, timeout, malformed receipt, or `5xx` can leave the outcome unknown. A documented `429` refuses submission. |
| Delegated reads | Bounded transient retries; honour rate-limit signals. Page only as far as needed. |
| Build cancel | Not applicable; no operation exists. |
| Run cancel | Never, for any Build purpose. |

When the trigger result carries no `buildId`, rows absent from the pre-trigger
baseline are reconciliation candidates. Even a single new row can come from
another request. An empty list or a delegate's report that it skipped dispatch
leaves the write outcome unknown. Reconcile against the environment's build
history before considering another trigger.

The delegate checks for nonterminal baseline rows and active agent runs before
triggering to avoid known concurrent work.

A `SKIPPED` result on an agent-requested trigger is an informative terminal
close that consumes the budget, not a licence to re-trigger.

## Active state

The delegated payloads expose no field named `active`, `latest`, or
`currentRun`. `environment-info.build.buildId` is the Build the pod booted
from, not the environment's active Build.

An unchanged environment version or boot Build is not proof of active-Build
preservation. Active state is unobservable on this surface.
The draft contract is a documentation claim, not a post-state observation. Do
not infer active-Build invariance from either.

## Identifiers

| Id | Source | Role |
|---|---|---|
| `bcId` | `run-info`, and equal to the `/cursor/stores/self` directory basename | Agent identity |
| `environmentPublicId` | `environment-info`, `list-environment-builds`, trigger result | Target gate |
| `environmentVersionPublicId` | `environment-info` | Public opaque version |
| `builds[].environmentVersionId` | Build list | Numeric internal; never the public version id |
| `environment-info.build.buildId` | `environment-info` | The Build this run booted from |
| `builds[].buildId` | Build list, trigger result | The monitored Build |
| `userFacingSnapshotId` | Build list | Snapshot; null while a Build is in progress and on skipped rows, and set equal to the Build's own `buildId` once it runs to completion (observed for both succeeded and failed Builds) |

Identity gating must compare against a value declared **out of band before the
run starts**. Identifiers a run reports about itself are self-confirming and are
not a gate. Equality across `environment-info` and `list-environment-builds`
against that declared value is the gate.

In-VM metadata is corroboration only. The previously observed
`workspace/environment-id` file was **absent** from the current VM image on both
canaries, while `/cursor/stores/self` matched `bcId`. Treat missing in-VM
metadata as image drift, not as ambiguous targeting.

## Observed enum values

These are observations, not closed enums.

- Build `status`: `IN_PROGRESS`, `SUCCEEDED`, `FAILED`, `SKIPPED`; `CANCELLED`
  is accepted as a filter value but was not produced.
- Build `source`: `SYSTEM`, `AGENT`, `WEBSITE`.
- Build `triggerType`: `RECURRING`, `MANUAL`, `CONFIG_CHANGE`.
- Build `failureType`: `INSTALL_FAILED`, otherwise null.
- An agent-requested draft Build appears as `source=AGENT`,
  `triggerType=MANUAL` — it is not distinguishable from a dashboard manual
  Build by `triggerType` alone.

`triggerType=RECURRING` is Cursor's own schedule, and its `SKIPPED` outcome is that
schedule finding nothing to rebuild rather than a fault. What that schedule can and
cannot tell a caller about freshness — and why installed-toolchain drift is invisible
to it — is recorded in [environment-freshness.md](./environment-freshness.md).

Build-row fields observed: `buildId`, `environmentPublicId`, `owningTeam`,
`owningUser`, `status`, `failureType`, `source`, `triggerType`,
`environmentVersionId`, `userFacingSnapshotId`, `createdAtMs`, `completedAtMs`.
List envelope: `environmentPublicId`, `environmentDeleted`, `builds`,
`returned`, `limit`, `hasMore`, `nextCursor`.

`environment-info` is broader than previously recorded. Beyond the identifiers
it also reports the environment name, `source`, how and when it was recorded,
the repository list, the full environment JSON, a dashboard link,
`environmentDeleted`, `environmentJsonPath`, and the effective egress policy.

## Go / no-go for Build operations

| Operation | Verdict |
|---|---|
| Trigger a draft Build from saved configuration | **GO**, API-key draft request, once |
| Monitor an exact `buildId` to terminal | **GO**, public exact-id read with bounded polling |
| Fetch sanitized logs | **GO**, terminal only, through the untrusted and byte-cap path |
| Cancel an in-progress Build | **NO-GO**, emit `CANCEL_BUILD` |
| Activate, deactivate, restore, roll back | **NO-GO**, not supported by this adapter |
| Read the active Build | **GO**, `cursor_get_active_build`; unavailable in delegated inspection |
| API-key Build list and exact get | **GO**, public read tools |
| Build mutation routes | Do not invent routes; use the existing draft trigger or owner guidance |

Implementations must not claim active-Build invariance, must not wrap run
cancellation as Build cancellation, must not treat `SUCCEEDED` as activated,
and must not conflate `SKIPPED` with failure or with cancellation.

## Scope of the negative findings

The NO-GO decisions above apply to the supported programmatic authorities.
Missing fields or operations on the delegated surface are not evidence that
Cursor lacks the corresponding dashboard capability or internal data.
