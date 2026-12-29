# Lifecycle architecture

The [waiting standard](waiting.md) defines shared budgets, cancellation, and uncertain outcomes.

The supported tool domains, their authority boundaries, and the rules every tool
follows. See [the capability reference](cursor-capabilities.md) for the evidence labels
used below, and [Guardrails](reference.md#guardrails) for policy.

## Domains

1. **Agent Lifecycle**: agents, runs, named-environment launch, archive, delete.
2. **Environment Definition**: local and proposed install/start documents.
3. **Environment Operations**: inspect, create, save, build, qualify and delete, plus
   owner guidance for cancel, activate, restore and rollback.
4. **Workspace Controls**: identity, models, connected repositories, and the
   Cloud Agent settings that affect a launch.

Tools use Cursor domain terms, not REST, SDK, Cloud MCP, or dashboard terms, so a
tool keeps its name if its integration changes. Atomic tools are the contract. The
API-key client is the main transport. An optional Cursor CLI adapter handles
publication, Save and deletion where an operator configures it. Delegated Cloud MCP
is a separate authority class, not a second adapter behind the same tools.

## Public surface

New tools follow `cursor_<verb>_<resource>`. Descriptions stay short.

### Agent Lifecycle

| Operation | Tool | Current contract |
|---|---|---|
| List / get agents | `cursor_list_agents`, `cursor_get_agent` | API-key `observed`. Status is an open string; `IDLE` is follow-up eligibility, not run success. |
| List / get runs | `cursor_list_runs`, `cursor_get_run` | API-key `observed`. Run status is the execution ledger. |
| Usage | `cursor_get_usage` | API-key `observed`. |
| Artifacts | `cursor_list_artifacts`, `cursor_get_artifact_url`, `cursor_read_artifact` | API-key `observed`. A presigned URL, or bounded UTF-8 text read from it. |
| Launch (repository) | `cursor_create_agent` | API-key `observed`. One or multiple repositories; exact target and source-pin readback are reported. |
| Launch (named environment) | `cursor_create_agent` | API-key `documented`, implemented. Same tool, mutually exclusive target arguments, both allowlists. |
| Follow up | `cursor_create_run` | API-key `observed`. |
| Steer | `cursor_steer_run` | API-key `documented`. May queue a paid follow-up if the turn has ended. |
| Keep awake | `cursor_vm_keep_awake` | A terminal status read, one follow-up run with a fixed minimal prompt and no `mode` (the conversation keeps its current mode) through the `cursor_create_run` path, then a second terminal status read. Scheduling is the caller's. |
| Cancel run | `cursor_cancel_run` | API-key `observed`. A request, not a stop. Never a Build cancel. |
| Archive / unarchive | `cursor_archive_agent`, `cursor_unarchive_agent` | API-key `observed`. List hygiene only. |
| Delete | `cursor_delete_agent` | API-key `documented`. Second gate: `deleteEnabled`. |

No-repository launch is the default when all target/source options are absent
and the profile permits the create tool. `noRepository: true` selects it explicitly;
`allowNoRepository: false` opts the profile out. The same decision covers existing
no-repository agents across sessions. Explicit targets retain their allowlists;
invalid or denied targets never fall back. See
[No-repository VMs by default](reference.md#no-repository-vms-by-default).

### Environment Definition

Local, generic, no live Cursor write. Authority is `repo-commit` plus Cursor's
published environment schema.

| Operation | Tool | Notes |
|---|---|---|
| Validate | `cursor_validate_environment_definition` | Implemented. JSONC; strict schema; comments allowed; unknown top-level properties rejected. Optionally returns a validated synchronization request. |
| Inspect | `cursor_inspect_environment_definition` | Implemented. Normalized view of install, start, snapshot input, MCP policy, ports, terminals, container build. |
| Diff | `cursor_diff_environment_definition` | Implemented. Bounded semantic diff. Never emit secret values. |

Saved-definition inspection that exists only inside a delegated run is labeled
delegated untrusted evidence, not host-authoritative configuration.

Schema errors, safety findings, and capability limitations are three separate
lists in the result, and a safety finding names the field and line rather than
quoting the script. Strict shell mode is one of those advisories, not a schema
requirement. Persistence stays out: the synchronization request carries digests,
never Install/Start text and never a `buildId`.

### Environment Operations

| Operation | Tool | Classification |
|---|---|---|
| Inspect environment | `cursor_inspect_environment` | Saved state via REST by default. Explicit runtime inspection launches a diagnostic to observe the boot Build. Only the saved read can report active selection. |
| List / inspect Builds | `cursor_list_builds`, `cursor_get_build`, `cursor_get_active_build` | API-key reads: paginated list, exact Build, and active boot selection. |
| Build logs | `cursor_get_build_logs` | API-key `documented` read of the cursor-paged logs endpoint; text; untrusted; readable while the Build runs. |
| Trigger Build | `cursor_trigger_build` | `documented` public POST after confirmation: one draft, or one non-draft rebuild behind `activationEnabled`. A host-wide manual Build stays owner-only. |
| Cancel Build | `cursor_list_owner_actions` row | `manual-only` (`CANCEL_BUILD`). Run cancel must not substitute. No verb is registered; the catalog carries the owner action. |
| Qualify | `cursor_qualify_environment` | Three independent layers: prepared Build disk, Start execution, task shell. |
| Create / delete | `cursor_create_environment`, `cursor_delete_environment` | Opt-in personal REST writes; deletion can also use the configured CLI. |
| Save / synchronize | `cursor_save_environment` | Database-managed: opt-in personal REST Save, configured CLI Save, or dashboard Save verification. Repository-file: `repo-commit` of `.cursor/environment.json`. Proposal is not Save. |
| Activate / deactivate | `cursor_list_owner_actions` rows | `manual-only`: no activation write. Active boot selection is separately readable. |
| Restore version | `cursor_list_owner_actions` row | `manual-only`. Distinct resource from Build rollback. |
| Roll back Build | `cursor_list_owner_actions` row | `manual-only`. Exact prior `buildId` only; never guessed. |
| Bounded lifecycle | `cursor_run_environment_lifecycle` | Planning and owner guidance only; returns `PLANNING_ONLY` for lifecycle execution. Atomic tools remain independent. |

`cursor_trigger_build` with `kind: "manual"` returns `TRIGGER_BUILD` for the owner.

### Workspace Controls

| Operation | Tool | Classification |
|---|---|---|
| Catalog | `cursor_list_workspace_controls` | Local. Filters `supported`, `unverified`, `unsupported`, and `unavailable-on-plan`. |
| Identity and entitlement | `cursor_whoami`, `cursor_inspect_workspace` | API-key `observed`. Service-account keys omit owner fields. |
| Models | `cursor_list_models` | API-key `observed`. |
| Connected repositories | `cursor_list_repos` | API-key `observed`. Rate limited. |
| One control, read | `cursor_get_workspace_control` | Supported controls fetch live. Others return `unverified`. A `plan_required` / `feature_unavailable` / `role_forbidden` read is `unavailable-on-plan`. |
| One control, write | `cursor_list_workspace_controls` row | `unsupported` until a proven contract exists. No write verb is registered; the row records the capability. |

Defaults, network, MCP policy, and team follow-up stay addressable as capability
results. Secret *names* and metadata are live reads. Writes are unsupported.
Secret *values* are never a read or write surface. Slack, Origin, billing, and
self-hosted fleets stay out of scope.

## Domain model

Persistent resources only. Optional fields stay optional: absence on a given
authority is not a defaulted value.

```
Environment
  environmentPublicId
  name?                         # launch key; policy allowlist matches this
  environmentVersionPublicId?   # public opaque version
  environmentJsonPath?          # null => database-managed; string => repo-file
  activeBuild: ActiveBuildRef   # readable only when an authoritative read exists

Environment definition / version
  managedAs: database | repository-file | unknown
  versionPublicId?              # same identifier as environmentVersionPublicId
  # numeric builds[].environmentVersionId is internal and never this field

Build
  buildId
  environmentPublicId
  status                        # open string; never mapped to success on unknown
  source?
  triggerType?
  failureType?
  userFacingSnapshotId?         # snapshot field, not a Snapshot resource
  environmentVersionId?         # numeric/internal; never the public version id
  isDraft?

ActiveBuildRef
  { readable: false }           # this authority cannot read active state
  | { readable: true,
      buildId: string | null }  # null means readable and none is active
```

**Snapshots** live on these models:

- Environment-definition `snapshot` is a *base snapshot input*.
- Build `userFacingSnapshotId` / `snapshotId` is disk provenance of that Build.
- `take-environment-snapshot` / `check-environment-snapshot` produce an
  **operation result** (snapshot-operation id plus readiness), not a stored
  Snapshot type.

**Not resources:**

- Qualification evidence (`preparedBuild`, `startExecution`, `taskShell`).
- Mutation outcomes, including `OWNER_ACTION_REQUIRED` residuals.
- Workflow progress, receipts, or predecessor memory. The caller holds
  identifiers between atomic calls.

**Identifier rules**, binding on every implementation:

1. Do not equate `environmentVersionPublicId` with `builds[].environmentVersionId`.
2. Do not equate `environment-info.build.buildId` (current-run / boot provenance)
   with the environment's active Build.
3. Do not equate `SUCCEEDED`, `userFacingSnapshotId`, or recency with activated.
4. Do not equate `userFacingSnapshotId` with success; it is set on failed Builds.
5. Do not count `IDLE` agents as concurrent activity or as run completion.
6. Identity gates compare against an **out-of-band declared** environment id, never
   against a value the run reports about itself.

Domain types live in `src/lifecycle-model.ts`. Wire schemas stay in
`src/schemas.ts` and remain loose.

## Capability results

Unsupported, uncertain, or manual-only mutations **fail** with a structured
residual. They do not throw through the generic tool-error path, and they do not
return `ok`.

```json
{
  "status": "OWNER_ACTION_REQUIRED",
  "action": "ACTIVATE_BUILD",
  "authority": "browser-session",
  "environmentPublicId": "<environment-id>",
  "environmentVersionPublicId": "<optional-version-id>",
  "buildId": "<optional-build-id>",
  "reason": "<why this authority cannot perform the action>",
  "requiredReadback": "<what would prove the action happened>",
  "nextSteps": ["<operator action>"]
}
```

Action values are exactly those in
[environment-control-plane-contract.md](./environment-control-plane-contract.md):
`SAVE_ENVIRONMENT`, `TRIGGER_BUILD`, `CANCEL_BUILD`, `ACTIVATE_BUILD`,
`DEACTIVATE_BUILD`, `RESTORE_ENVIRONMENT_VERSION`, `ROLLBACK_BUILD`.

Residual field rules from that contract remain binding:

- Qualification failures are typed client / policy errors, not owner residuals.
- `RESTORE_ENVIRONMENT_VERSION` never carries `buildId`.
- Build-family residuals never carry `environmentVersionPublicId` as a Restore
  target, and never carry numeric `environmentVersionId`.
- Build-family residuals carry `activeBuildReadable: false` and
  `expectedActiveBuildId: null` until an authoritative active-Build read exists.
- `ROLLBACK_BUILD` carries `supersededBuildId` and a null predecessor with a
  reason; it does not invent a proven-active predecessor.
- Unknown outcome after a dispatched write is `ACTIVE_STATE_UNKNOWN` or the
  equivalent readback-unknown status for that resource — never a second write.

`uncertain` and `unavailable` use the same residual shape, with `status` set to
`CAPABILITY_UNCERTAIN` or `CAPABILITY_UNAVAILABLE` and the same `action` /
`nextSteps`. Callers branch on `status`, not on prose.

## Lifecycle

The product lifecycle is a sequence of atomic operations:

```
inspect → validate → synchronize → build → qualify → activate → verify
```

Cancellation may interrupt **build** (Build cancel) or a run (run cancel).
Rollback is a separate exact-id Build activation of a caller-supplied
predecessor, never an implicit inverse and never environment-version Restore.

| Stage | Meaning | Authoritative readback |
|---|---|---|
| inspect | Environment identity, managed type, current version, Build history, current-run Build. Active Build only if readable. | `environmentPublicId`, version identity, Build rows. `cursor_get_active_build` separately reads active boot selection. |
| validate | Local definition is schema-legal and safe enough to propose. | Schema result; safety warnings distinct from errors. |
| synchronize | Persist the definition. Database-managed: Save. Repository-file: default-branch commit. | REST Save: new `versionId`. CLI Save: matching digests. Dashboard Save: new `environmentVersionPublicId` from a fresh run. A commit SHA is not present on delegated Build objects. Proposal echo is not persistence. |
| build | Prepare a disk from the saved configuration with a confirmed REST draft trigger. | Exact `buildId` row to a terminal `status`. `SKIPPED` is terminal and consumes the trigger budget. |
| qualify | Three layers, independently. A pass on disk is not a pass on Start or the task shell. | Structured layer results. `get-events` empty is indeterminate, not failed. |
| activate | Make a qualified successful promotable Build the Build new agents boot from. | Readable through `cursor_get_active_build`; use the dashboard to activate a Build. |
| verify | Confirm the environment still matches the intended version and active Build. | Same readback as inspect after the mutation. |

`cursor_run_environment_lifecycle` plans these stages and returns owner guidance
for cancel and rollback. It does not execute the sequence. Every atomic tool
stays independently usable; unsupported steps are never reported as completed.

## Fail-closed behavior

1. **No speculative writes.** Without a supported non-browser authority,
   return a capability residual. Do not invent write routes, use Cloud MCP tool
   names as host routes, or replay dashboard cookies. Documented environment
   and Build GET routes serve the public read tools.
2. **No write retry after dispatch.** Trigger, Save, activate, restore, rollback,
   and create inherit the existing client rule: a write is never retried.
   A lost REST draft receipt requires read-only reconciliation. An exact
   receipt remains valid when the new Build is briefly unavailable at its URL.
3. **Unknown outcome → readback, not compensation.** Never fire a second Build,
   a compensating rollback, or a second activation to "make sure".
4. **Exact identifiers.** No "latest", recency, or newest-successful selection
   for activate, rollback, cancel, or log fetch.
5. **Managed-type discrimination** uses `environmentJsonPath` only. Never probe
   by submitting `environmentJson` to a trigger.
6. **Empty allowlists permit nothing.** The repository list accepts an explicit
   `"*"` meaning Cursor's own installation boundary. The environment list has no
   wildcard; `environmentAccess: "account"` permits undeclared environments instead.
   Names match exactly after trimming, without case folding. These lists govern
   their named target classes; no-repository VMs
   independently default to create-tool permission. A missing policy file is read-only.
7. **Named-environment selection is a secrets-and-egress grant**, not merely VM
   routing. Both the environment allowlist and the attached-repository allowlist
   apply; fail if either is unmet or if attached repositories cannot be read
   back.
8. **Active Build unreadable** blocks any implementation of activate, deactivate,
   or rollback when a read fails. Successful boot-selection reads alone do not
   supply the missing mutation contract.

## Transport invariants

The HTTP client keeps these rules for every operation:

- Origin confinement: `Authorization` never follows an API-supplied URL off
  `api.cursor.com`. Artifact text is read from its presigned URL without it.
- One response budget (`maxResponseBytes`) for the whole structured payload.
  Required identifiers are emitted before optional free text.
- Writes are not retried. Safe reads may retry on 429 within the backoff ceiling.
- Wire schemas stay loose. Unknown future status strings pass through; they are
  never coerced to success or to a terminal state.
- Every Cursor-originated string, including error bodies, Build logs, and
  delegated Cloud MCP output, goes through `src/untrusted.ts` and
  `src/tools/result.ts`. There is no second result path.
- stdio only. No HTTP MCP transport.

Delegated Cloud MCP output is agent-authored untrusted evidence. It is never the
sole authority for a high-impact mutation when independent readback exists.

## Late environment discovery

A repository launch can inherit a prepared environment and its secrets even when
POST readback omits the environment. `targetVerified` confirms the requested
target, not a clean image; `environmentVerified: false` means environment identity
is unknown. Source pinning is separate. Qualify a clean installation baseline
before substantive clean-install work; the launch response cannot prove it.

Incomplete environment observations are not cached. A fresh denied observation
evicts an older grant, so subsequent reads and follow-ups cannot reuse it. The
existing cancel tool alone may cancel an exact agent/run pair created by this
server session even after scope denial. This narrow recovery exception does not
authorize reads or further execution and does not survive server restart.
Cancellation responses mean requested, not terminal; if policy prevents terminal
readback, report that limitation rather than claiming the VM stopped.
