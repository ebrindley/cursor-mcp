# Personal runtime secrets

The MCP server [checks required names](reference.md#checking-required-secret-names)
and lists metadata. The separate `cursor-mcp-secrets` program lets a human operator
create, replace or delete a personal runtime secret. No MCP tool performs these writes.

## Use a trusted terminal

Run the installed executable yourself outside the agent session. With the Git installer,
use `node ~/.local/share/cursor-mcp/current/dist/secrets-bin.js` instead of the executable
name. Use a private terminal without recording, debugging or agent access. The program
requires a TTY and the active Cursor MCP policy profile's repository allowlist.
The operator explicitly authorizes a separate REST action. MCP tool permissions
and agent deletion settings do not grant or control this CLI action.

```sh
cursor-mcp-secrets create --name NPM_TOKEN --repo acme/api
cursor-mcp-secrets rotate --name NPM_TOKEN --repo acme/api
cursor-mcp-secrets delete --name NPM_TOKEN --repo acme/api
```

These are separate examples. Supply the full repository set each time, repeating
`--repo` for each GitHub owner/name. The CLI refuses empty, duplicate or disallowed
sets, more than 100 repositories, other hosts, all-repository versions and changes
of scope or type. Use the dashboard to add another version of an existing name.

1. Enter a separate personal API key at the hidden prompt. The CLI never sources
   authentication from environment variables. It rejects a key matching either
   inherited API key variable when present. Keep the operator key out of the
   MCP process and its shell.
2. Check the numeric user ID, exact case, version, repositories, potential team
   fallbacks and visible environment overrides. Build-only and unrecognized types
   do not count as runtime coverage. An initial team inventory refusal with `403 team_membership_required`
   leaves team fallbacks unverified. A team value could take effect after deletion.
   All other inventory denials and incomplete scans stop the operation. Unknown environments can still change the effective result.
3. Type the exact name to confirm. For create or rotate, enter one hidden line
   of 1 to 4,096 UTF-8 bytes. Press Ctrl-C to cancel before dispatch.
4. Check the receipt. A successful write confirms metadata only. Test a fresh
   authorized consumer before retiring a previous issuer credential.

No credential file, command argument, redirected input or automatic resolver
is supported. Values are transient in process memory. JavaScript cannot guarantee
immediate erasure. A separate CLI limits accidental disclosure. Same-user shells
with access to write-capable keys or a dashboard session may independently write.
Use an isolated operator identity if you need a security boundary. A workload
in an authorized VM can use or copy runtime credentials.

## Recovery and limits

The CLI checks the preview again before one request. Create uses
`If-None-Match: *`. Rotate sends only the replacement value. Rotate and delete
use the exact version ID. An ID can survive concurrent changes. Coordinate other
writers externally. On a conflict, including `secret_changed`, inspect current
state and confirm again. Disabled personal writes can still permit deletion.

A successful create may initially lack an ID. The CLI checks metadata up to
four times with delays of 0.5, 1.5 and 3 seconds between reads. If a request
is interrupted after dispatch or verification fails, reconcile in Cursor before
trying again. No write is retried or automatically undone. Metadata cannot
prove which value won a race. Deletion can uncover a team fallback. It cannot
revoke a credential at its issuer or remove copies from running VMs. Use issuer
revocation and the dashboard for emergency removal.

Team, environment, Build and HTTP writes remain outside this CLI. Team and
team-environment scopes allow Build Secret writes. Personal scopes reject
them. The [REST reference](https://docs.grok.com/build/agents-window/cloud-agent/api/endpoints#set-a-personal-secret)
and [OpenAPI contract](https://docs.grok.com/build/agents-window/cloud-agents-openapi.yaml)
describe HTTP writes, while the [HTTP guide](https://docs.grok.com/build/agents-window/cloud-agent/http-secrets)
says they are unavailable and cannot be narrowed by repository. Confirm with
a separately authorized disposable test before enabling them. Keep private
desktop APIs, brokers and local vault integrations separate.
