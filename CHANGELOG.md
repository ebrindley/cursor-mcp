# Changelog

Changes to tools, results and policy files, with migration steps. The
[version rules](docs/reference.md#version) explain what moves each number.

## 0.42.1

`cursor_tail_agent` explains when the fixed 200-event limit blocks a page
and points callers to run history when an agent is archived. Its description
clarifies where the first page starts. Both tail tools support optional
progress notifications. No permissions or stream limits changed.

## 0.42.0

Experimental startup logs accept opaque setup, Docker and general event IDs
of up to 512 printable characters. A 112-character setup ID with punctuation
previously failed validation. A resume cursor that cannot fit the response
budget returns `too_large` before the stream opens.

## 0.41.2

`cursor_agent_changes` accepts an empty or submodule-only response when the
primary diff is absent. It still checks the revision and reports how many
submodule results it omitted.

## 0.41.1

Saved inspection keeps verified environment and Build history when the
optional active selection is refused, unavailable or malformed. It reports
that selection as unreadable. Standalone active Build reads are unchanged.

## 0.41.0

`cursor_agent_changes` reports a bounded list of changed files and selected
patches. It requires `experimental.changes` and a tool grant. Live service
behavior and authorization are unverified.

## 0.40.0

`cursor_vm_get_file` can stream one file via experimental CursorFiles with
an explicit profile setting and `transport: "direct"`. PTY remains the default.
Uploads, verification, destination checks and quarantine are unchanged.

## 0.39.0

`cursor_agent_startup` reads timing events, boot identifiers or a bounded
setup log. It requires `experimental.startup` and a tool grant. The service
is unpublished and live authorization is unverified.

## 0.38.0

`cursor_vm_resource_usage` reads machine metrics and availability through an
unpublished service. It requires an explicit `experimental.vmResources` grant
and a tool grant. Live authorization remains unverified.

## 0.37.0

Fresh installation leaves policy creation to the operator. Choose `setup --repo
OWNER/REPO` or `setup --account` and add `--terminal` for shell and file access.
Unattended installation no longer grants account access. Updates preserve existing policies.

## 0.36.1

New terminal setups grant shell access without enabling deletion or upload
overwrite. Setup preserves existing overwrite grants and checks other profiles
before changing shared VM settings.

## 0.36.0

Profiles can set `allowShell` and `allowFileOverwrite` independently of deletion.
An omitted flag preserves the profile’s existing `deleteEnabled` behavior.
No policy rewrite is required. Build permissions are unchanged.

## 0.35.0

`cursor_inspect_environment` uses REST by default. Request `mode: "runtime"`
for paid boot evidence. Pending runtime handles still resume without a new
launch. The tool retains its existing grant requirements.

## 0.34.0

Both activity tools can include a compact list of observed status changes and
tool calls when it fits alongside the excerpt and cursor.

## 0.33.0

`cursor_tail_agent` follows public activity across runs with a separate agent
cursor. It is available in read-only mode, through `read:*` or `*`, and by name.

## 0.32.0

`cursor_create_agent` accepts up to 500 GitHub repositories on managed launches.
The profile must allow every repository, including entries that cannot fit in the receipt.

## 0.31.0

When a VM keep-awake request returns HTTP 429, clients can read the operation,
reason and available retry and quota counters from `_meta["cursor/keepAwake"]`.
The tool still reports an error and sends no automatic second run.

## 0.30.1

The startup warnings for a 0.20 policy no longer say that support ends with 0.24.x. The
server still accepts the old settings and tool names.

## 0.30.0

`cursor_trigger_build` with `kind: "manual"` and a `cursor_save_environment` call with nothing
it can save now declare the fields of the owner guidance they return: `action`, `authority`,
`nextSteps` and related details. A client that checks declared output used to reject that
answer and show a schema error instead.

## 0.29.3

When a run's branch list exceeds the response budget, `cursor_wait_run` returns the result
instead of an error. It and `cursor_get_run` now shorten the list by whole entries, because
a pull request link cut short can name a different pull request.

## 0.29.2

`cursor_get_environment_configuration` lists an environment's repository file as an unread
candidate, and Cursor's saved copy as a separate `database` candidate. The digest was
attributed to the file before, so a caller that reads the first candidate's digest must now
read the `database` one.

## 0.29.1

The documentation, tool descriptions and refusal no longer say that a `prUrl` launch works
on the pull request's own branch, and explain how to update a pull request. Which launches
are accepted is unchanged.

## 0.29.0

This version covers REST environment creation, saving, Build settings and deletion,
draft branch overrides, secret readiness, the operator CLI and macOS support.
Pinned launches require a single visible environment matching name, ID, owner
and repository policy. Reads, follow-ups, profile-scoped terminal admission and
bulk operations check the live pin too. Cancelling a run still uses the original
scope or the exact launch receipt, even if the pin has gone stale. Cursor accepts
a name on launch, so a change can race this check. Creating or setting `repositoryDependencies` requires the same GitHub
repository grants as the target environment. Repository-free targets cannot add
dependency credentials.

## 0.28.0

`cursor_terminal_execute` and `cursor_terminal_read` accept `untilExit`. When true, the wait
ignores new output and returns once the command has exited or finished stopping after a
timeout or cancel, or when `waitMs` runs out, so a command that takes half a minute no longer
needs a read every 10 seconds. Read's `waitMs` maximum rises from 10,000 to 40,000;
execute's stays at 10,000. Nothing else changes.

## 0.27.1

A bulk delete whose answer was lost now reads the agent up to three times over about a
minute before calling it `uncertain`, instead of once straight away. An immediate read can
miss a delete that Cursor is still applying. An `uncertain` item lost in transit also carries a `detail` saying
whether the client timed out or the connection failed. Each delete's read budget rises
from four reads to six, which lengthens a delete job's computed lifetime.

## 0.27.0

`CURSOR_MCP_UPLOAD_ROOT` names one extra absolute folder that `cursor_vm_put_file` may read
from. It always joins the upload roots, like `vm.files.inputRoot`, so a launcher can stage
files in a private folder without changing the server's working folder. Secret paths inside
it are still refused. Nothing else changes.

## 0.26.0

A bulk delete (`cursor_plan_agent_cleanup` and `cursor_start_bulk_job`) under a profile
that grants every repository and environment (`repos: ["*"]`, `environmentAccess:
"account"`, `allowNoRepository`) now admits an archived agent whose full record has no
`repos`, no `latestRunId` and no named environment, as a no-repository agent. Such legacy
agents were `OUT_OF_PROFILE` in every cleanup plan and `SCOPE_UNRESOLVED` in every delete
job. `cursor_delete_agent`, other operations and narrower profiles are unchanged.

## 0.25.0

`cursor_vm_get_file` and `cursor_vm_put_file` copy whole folders. [Folders](docs/terminal.md#folders)
describes the behavior. No policy change is required, and nothing else differs from 0.24:

- A `remotePath` that is a folder on the VM was refused as `remote_not_a_file` in 0.24.
  It is now copied.
- New `vm.files` settings are `maxFolderFiles` (default 1,000, up to 10,000) and
  `maxFolderBytes` (default 64 MiB, up to 1 GiB). Existing files keep `maxFileBytes`.
- New refusal reasons are `remote_folder_has_special_files`,
  `local_folder_has_special_files`, `folder_too_many_files`, `folder_too_large`
  and `folder_overwrite_unsupported`.

## 0.24.0

File transfer gains destinations, defaults and limits, set by new `vm.files` settings.
[Where files go](docs/terminal.md#where-files-go) describes them. No policy change is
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

## 0.23.0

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

## 0.22.0

`CURSOR_MCP_PROFILE=<name>` selects the profile a server process runs under, and
`setup --cleanup-profile` adds a `cleanup` profile for deleting agents. Nothing changes
unless the variable is set or the flag is run: an existing policy and a server started
without the variable behave as in 0.21.1, and no tool is added, renamed or removed.

The policy schema is unchanged. A server started with an unknown profile name refuses to
start, as an invalid policy does. `doctor` shows the selected profile and reports an
unknown one with the available names. Running `setup --cleanup-profile --yes` sets
`deleteEnabled: true`, and refuses when that would give another profile a tool the
switch unlocks (see [the cleanup profile](docs/reference.md#the-cleanup-profile)). To undo it, remove
the `cleanup` profile, restoring any earlier `cleanup` profile that setup replaced, and
restore `deleteEnabled` to its previous value; standard account setup also sets it to
`true` for the terminal tools, so do not set it to `false` by habit.

## 0.21.0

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

Migration: a 0.20 policy still loads. `terminal.agentId`, `targets`,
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

## 0.20.0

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
configuration that can become what new agents boot from once it succeeds. It needs the
`activationEnabled` policy gate and `confirmNonDraft: true`. The Cursor CLI write
path detects the 2026.11 command shapes and reports `CLI_FEATURE_GATED` when the
installed CLI lacks them.

`npm run smoke:terminal -- --agent <id>` checks the terminal bridge on one existing VM
with one command and one shell, and starts no agent run. Reconnect existing MCP clients to load the new tool schemas.

## 0.19.0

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

## 0.7.0

`cursor_create_run` accepts `model`, and an existing model pin applies to follow-ups as
well as launches. A follow-up that conflicts with the pin is refused.

## 0.3.0

Launch-enabled profiles that omit `allowNoRepository` gain no-repository access, including
to existing agents created elsewhere on the account. Set `allowNoRepository: false` to keep
a repository-only or environment-only profile.
