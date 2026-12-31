# Client setup and maintenance

Start with the [quickstart](../README.md#quickstart) to install the server, provide
an API key, and check the installed permissions. Choose your client below, then
return to
[verify the connection](../README.md#5-verify-the-connection).

The installer maintains a stable `current/dist/bin.js` under
`${XDG_DATA_HOME:-$HOME/.local/share}/cursor-mcp` (or `CURSOR_MCP_ROOT`). Replace the
absolute paths below with your Node executable and installation location. Use an
absolute path to `node` so startup does not depend on the client's `PATH`.
Do not register `dist/server.js`; it is the module behind the entrypoint.

For CLI clients, export `CURSOR_API_KEY` in the terminal before starting the
client. Registration alone does not save that terminal's environment. Keep keys
out of this checkout and shared configuration; the server does not load `.env`
files itself.

## Claude Code

Use `--scope user`, or the registration is local to one project:

```bash
claude mcp add --scope user cursor \
  -- /absolute/path/to/node /absolute/path/to/cursor-mcp/current/dist/bin.js
```

## Codex

In `~/.codex/config.toml`, name the variables to pass through; do not write
the key into the file:

```toml
[mcp_servers.cursor]
env_vars = ["CURSOR_API_KEY", "PATH", "HOME"]
command = "/absolute/path/to/node"
args = ["/absolute/path/to/cursor-mcp/current/dist/bin.js"]
```

`env_vars` passes the named variables from the environment running Codex; it does
not set their values. See the [Codex configuration reference](https://learn.chatgpt.com/docs/config-file/config-reference).

Codex limits each MCP tool call with a per-server `tool_timeout_sec`. In Codex
0.162.1 the source default is 300 s (`DEFAULT_TOOL_TIMEOUT` in
`codex-rs/codex-mcp/src/rmcp_client.rs`, tag `rust-v0.162.1`), while the Codex
docs still say 60 s; checked 2026-10-14. Most cursor-mcp tools finish within 45 s.
Delegation, terminal wake, file transfers (`cursor_vm_put_file` and
`cursor_vm_get_file`), and configured CLI operations can run longer, so when you
enable them set an explicit value under `[mcp_servers.cursor]`. A transfer may run
for `vm.files.timeoutMinutes` (10 by default, 60 at most) after a target check of up
to 30 s in profile mode, so set `tool_timeout_sec` to at least `timeoutMinutes` x 60
plus 60 seconds: `tool_timeout_sec = 660` for the default of 10 minutes. The
installer does not write this setting.

## Grok

```bash
grok mcp add --scope user cursor -- /absolute/path/to/node \
  /absolute/path/to/cursor-mcp/current/dist/bin.js
```

## Cursor

Cursor has its own Cloud Agents UI. To use the `cursor_*` tools inside Cursor's
own chat, add this to `~/.cursor/mcp.json`.
This example references an environment variable available to the Cursor process:

```json
{
  "mcpServers": {
    "cursor": {
      "type": "stdio",
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/cursor-mcp/current/dist/bin.js"],
      "env": { "CURSOR_API_KEY": "${env:CURSOR_API_KEY}" }
    }
  }
}
```

A desktop client may not see variables exported in your terminal. For Cursor,
an alternative to the `env` entry is `"envFile": "/absolute/path/to/private/cursor-mcp.env"`,
containing `CURSOR_API_KEY=...`; keep that file outside the checkout with access
restricted to your user (mode `600` on macOS/Linux). See [Cursor's MCP configuration](https://cursor.com/docs/mcp).
Other clients, including Grok's Cursor compatibility scan, may read `mcp.json`;
do not assume it is a private credential store or that they support Cursor's
interpolation and `envFile` behavior. Configure each client explicitly.

## Custom policy and permissions

Without a policy file, the server exposes read-only tools. The default path is
`~/.config/cursor-mcp/policy.json`. The [example policy](../policy.example.json)
starts read-only; review its tool and repository permissions before enabling a
write profile.

Setup chooses its destination from `--policy`, then `CURSOR_MCP_POLICY` when set,
otherwise the default path. Existing files require explicit confirmation with `--yes`; use `--preview` first. To create and
check a policy at a custom location:

```bash
node dist/bin.js setup --repo ExampleOrg/ExampleRepo --policy /absolute/path/policy.json
node dist/bin.js doctor --policy /absolute/path/policy.json
```

Pass the same path as `CURSOR_MCP_POLICY` to the MCP server through your client's
environment configuration. For Codex, export its value before starting Codex and
add `"CURSOR_MCP_POLICY"` to the `env_vars` list above.
When `CURSOR_MCP_POLICY` is set for the source installer, it records the resolved
path in new Codex and Cursor registrations.

The [quickstart policy](../policy.quickstart.json) grants the everyday tools:
account and repository discovery, agent/run reads, usage, artifacts, launch,
follow-up, keep-awake, and cancellation. Launch, follow-up and keep-awake start
runs that may incur Cursor charges. The policy excludes environment diagnostics, archive,
deletion, and no-repository launches. It requests automatic PR creation, but a
run can finish without a PR. See the [configuration reference](reference.md#configuration)
and [permission details](reference.md#guardrails) for custom profiles.

Restart the client after changing registration or policy; a running client does
not re-read its configuration.

## Diagnostics

Setup and doctor observe one 30-second operation budget, including local file
access and account checks. Policy loading and local environment-definition reads
have 10-second limits. Stopping observation prevents further steps; an already
issued filesystem write may still finish, so inspect the policy before retrying.

The optional `cursorCli.timeoutMs` continues to limit each process. Set
`cursorCli.operationTimeoutMs` to limit the complete readiness, identity, help,
dispatch, and readback operation. Its default is
`max(45000, 3 * timeoutMs + 2000)` milliseconds. When a write is enabled, an explicit
value must exceed `2 * timeoutMs + 2000`, leaving preparation time; a write
requires that reserve before dispatch. CLI observation retains partial output.
An accepted write keeps its independent process timeout and bounded TERM/KILL
containment when the caller cancels. A stopped observer starts no readback, reports
an unknown write outcome, and never replays it. Increase
`cursorCli.operationTimeoutMs` if preparation consumes the dispatch reserve.

`node dist/bin.js doctor` checks policy, API access, and repository visibility
without printing key values or account details. Look for `OK` on runtime, policy,
credential, account, and repository checks. `INFO` rows describe launch
permissions. A successful check does not guarantee that a launch will succeed.

`doctor --offline` checks local configuration only; missing credentials are
informational in this mode. Doctor does not launch work or prove that your MCP
client is registered correctly. Verify that separately through the
[quickstart connection check](../README.md#5-verify-the-connection).

For failures, see [troubleshooting](first-task.md#troubleshooting).

## Installation and updates

The installer reads confirmation from the terminal, so the one-line command in the
quickstart can also run it interactively. Use `--yes` only when installation has
already been authorized. Missing prerequisites are reported before building.

Installation registers detected Claude Code, Codex and Grok clients.
Use `install --host claude` (or `codex` / `grok`, repeatable) to select clients or
add one later. Cursor is opt-in with `install --with-cursor`. A new Cursor entry
requires `CURSOR_API_KEY` at install time and stores it in plain text in
`~/.cursor/mcp.json`. To keep the key out of that file, use the
[manual Cursor setup](#cursor).

Existing registrations retain their launcher, credentials and settings.
Legacy `npx` package registrations migrate to Node. Fresh installation leaves policy creation
to [Capability setup](#capability-setup). Existing policies are preserved.
If no client is detected, the installer reports
that and can be rerun after a client is available.

```bash
bash ~/.local/share/cursor-mcp/current/scripts/install.sh status --porcelain
bash ~/.local/share/cursor-mcp/current/scripts/install.sh update
```

Updates build and check the new release before switching `current`. Existing
client settings and policy permissions are preserved; an update does not enroll
another client. Restart or reconnect clients to use the new release. Use
`rollback` to return to the retained predecessor. A failed build or executable
check leaves the active release unchanged. If registration fails after activation,
the release remains active; fix the reported configuration and rerun `install`.

For a committed local candidate, run the candidate's installer:

```bash
bash /absolute/path/to/cursor-mcp/scripts/install.sh pin --source /absolute/path/to/cursor-mcp --commit FULL_COMMIT_SHA
```

Pinning selects local Git objects without fetching source from GitHub; dependency
installation may still use the package registry. Ordinary updates leave the pin
unchanged. Run `unpin` explicitly before returning to upstream updates. Existing
development checkouts are preserved when registrations migrate to the installed
release. Local build identity is reported by `current/dist/bin.js --version`.

A scheduler can run `update --unattended` for an existing installation. None is
required.
See [Development](reference.md#development) for manual source builds.


### Capability setup

Fresh installation leaves the server read-only when its default policy is absent.
If `CURSOR_MCP_POLICY` names a missing file, startup fails until you create it.
Choose `setup --repo OWNER/REPO` for one GitHub repository or `setup --account`
for account scope. Both require `--terminal` to add shell and file access.
Existing policies are preserved during installation and updates.
Run `setup --account --yes` to migrate an existing default profile. `--preview`
shows changes without writing. Model selections and unrelated settings survive
migration. Migration removes per-environment repository limits to inherit account-wide
repository access; existing identity pins remain enforced. Account setup also removes
repository-free VM and automatic-PR overrides, leaving these choices to each task.

For a restricted profile, use `setup --repo OWNER/REPO`, optionally adding
`--terminal` and `--environment NAME`. Restricted setup requires an existing
profile's repository scope to match. Account setup uses `repos: ["*"]` and
`environmentAccess: "account"`, subject to Cursor account permissions.

`--cleanup-profile` creates or replaces a separate `cleanup` profile that can
permanently delete agents across the account, even with `--repo`. The repository
limit applies only to the default profile. The flag sets `deleteEnabled: true`.
Used alone on an existing policy, it leaves the default profile unchanged.
Start a server under it with `CURSOR_MCP_PROFILE=cleanup`. See the
[cleanup profile](reference.md#the-cleanup-profile).

`--model ID` and optional `--fast false|true` select a catalog-verified model.
This requires authentication; setup without a model selection does not.
Pinned terminal settings, wildcard tool grants, and default-profile deletion tools
must be resolved before enabling terminal execution. Other profiles are preserved.

Terminal setup sets `allowShell: true` on the selected profile. It preserves
existing overwrite permission and leaves it off for new profiles. It never
enables deletion. Setup refuses an explicit shell denial and checks for dormant
grants in other profiles. Existing `read:*` profiles still see the VM read tools
once VM access is configured. Terminal setup also sets `vm.files.enabled: true` and
adds `cursor_vm_get_file` and `cursor_vm_put_file` to the profile. On the VM they do
nothing terminal execution cannot. On this host they are new reach: downloads write into
the download folders, and uploads read from the upload folders (by default the Downloads
folder and the folder the host started the server in). Both are limited to the folders
described in [Where files go](terminal.md#where-files-go). To keep file transfer off, set
`vm.files.enabled` to false after setup.

`doctor --offline` checks configuration without contacting Cursor. Missing
credentials are informational in this mode. Credentials are checked only in the
process running doctor, not in other clients. Terminal configuration is not proof
of a reachable VM. Optional CLI configuration is not required for terminal access.

Once cloud execution is selected, the calling assistant supplies the current
project's Git remote for repository operations. Local-only files and unpushed
changes are not automatically included. It asks about the repository only when
that cloud target is ambiguous. See the [local/cloud selection rule](reference.md#local-cursor-or-cloud-agents)
before choosing an execution surface.

Account setup enables saved-environment discovery through the public API.
`cursor_list_environments` reports ownership, repository associations, and an
optional continuation cursor. Follow the cursor even on empty pages; visibility
checks and concurrent changes can make the catalog incomplete.
