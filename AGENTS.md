# @ebrindley/cursor-mcp - AI Agent Guide

> Build config: `.build-project/` | Language: typescript | Framework: node

## Landing

PRs are disabled here. When the user authorizes landing, use the Git workflow:

1. Verify the repository, current branch rules, and exact reviewed commit. Start
   from a clean checkout synchronized with `origin/main`.
2. Fast-forward `main` to one independently shippable reviewed commit with
   `git merge --ff-only <reviewed-sha>`, then use an ordinary `git push origin main`.
   Existing branch rules and required checks remain authoritative.
3. Wait for the push-triggered `ci` workflow to pass for that exact SHA before
   landing the next unit. Investigate a failed run before continuing.

A permission error, HTTP 403, or HTTP 404 from PR creation does not establish an
authentication failure. Check `gh api repos/ebrindley/cursor-mcp --jq .has_pull_requests`:
`false` confirms that PRs are disabled. If it returns anything else, follow the current
repository rules. A failed lookup leaves the setting unknown; confirm the cause
before proposing login or repository-setting changes.

## Credentials

Run `gitleaks git --redact .` before pushing. The ci workflow scans each push's new commits.

<!-- build-usage:begin -->

## Build

This project uses Build. Run `build context --json` for readiness, branch
state, and suggested next commands, `build doctor` for setup problems, and
`build <command> --help` for syntax.

When you are asked to run work through Build, invoke the Build pipeline rather
than hand-editing managed files or simulating a run yourself. This does not apply
inside an assigned Build turn (a variant, judge, or synthesis run): there the
coordinator already runs the pipeline, and you do the assigned task directly in
the working tree.

Managed by Build; refresh with `build config context apply`.

<!-- build-usage:end -->

<!-- build-work-tracking:begin -->

## Work Tracking

Use Build's backlog, sprint, and task commands as this project's default work
tracker, regardless of which agent performs the work. Check
`build plan backlog list` for an existing item before using
`build plan backlog add`. Use another tracker only when the user explicitly
requests it or project instructions explicitly designate it. Link implementation
PRs to the Build item with `build plan backlog link` or `finalize`. If Build is
unavailable, report that rather than silently switching trackers. Never edit
managed backlog, sprint, or task files directly. Inside an assigned Build
turn (a variant, judge, or synthesis run), the coordinator owns tracking: do not
run backlog, sprint, task, `run`, or `build` commands there. That limits Build
commands only; still do the assigned task itself (edit files, run the checks it
names), and if nothing needs to change, say so.

Managed by Build; refresh with `build init generate-instructions --refresh-work-tracking`.

<!-- build-work-tracking:end -->

<!-- build-managed-directories:begin -->
## Managed Directories

Never edit these directly. They are owned by the Build CLI.

| Directory  | Purpose                   |
|------------|---------------------------|
| `backlog/` | Prioritized work items    |
| `sprint/`  | Sprint plans              |
| `task/`    | Task execution artifacts  |

For any operation in a managed directory:

1. Run `build <subcommand> --help` to see available operations.
2. If a CLI command covers the operation, use it.
3. If no CLI command covers it, stop and ask. Do not edit the file directly.

```bash
build plan backlog add "description"
build plan backlog list
build plan sprint status
build plan task list
```
<!-- build-managed-directories:end -->

## Project Context

**Language**: typescript
**Framework**: node

Use Node.js 24 LTS for source builds. See [Development](docs/reference.md#development)
for runtime compatibility and the existing validation commands.

### Test Commands

```bash
npm test
```

### Build Commands

```bash
npm run build
```

## References

- `.build-project/config/build.config.jsonc` - Project-specific Build config, including its `providers` block
- `~/.build/config/providers.yaml` - Machine-wide provider registry overrides
