# Cloud Agent secret management

The server lists metadata and [checks required names](reference.md#checking-required-secret-names).
Creation, rotation and deletion below are a proposal. The MCP server has no secret write tool.

## Trust boundary

Keep credential entry with a human operator in a separate interactive program.
The first version would accept a hidden entry from a private, trusted terminal after
showing the authenticated account, operation and exact target. Never send the value
through an MCP argument, model conversation, command line, environment variable,
redirected standard input, editor, temporary file or diagnostic report. Do not persist
a local copy. Keep request bodies, authorization, upstream error bodies, fingerprints
and credential-derived data out of logs, telemetry and errors.

A shell controlled by an agent under the same identity can defeat an interactive
wrapper if it already has write credentials. Where this matters, isolate the
operator and write credentials under a separate principal or independently
authorized service. Authenticate the writer independently using an operator-only
credential store. Never reuse the MCP process key. Verify whether the MCP identity
can itself write before claiming isolation. A reference alone grants no authority. Any future broker must
bind each approved source to one operation and destination (account, owner,
environment ID if applicable, exact name, version for changes, type, repository
set and any HTTP routing). Never let a model choose a resolver, path, URL,
helper, environment variable or alternate endpoint. Use the published API at
its fixed origin and refuse redirects. Keep personal vaults and provider login
or refresh flows outside this product.

This protects provisioning. Code running in an authorized VM may still use
or copy injected credentials. Even an HTTP placeholder can authorize requests
to the allowed host. Treat broad repository access as a grant to those workloads.

## Proposed operations

Start with personal runtime secrets for explicitly named repositories.
Resolve the current principal and list all relevant metadata pages with
`GET /v1/secrets?scope=user`. Stop on unknown ownership, truncation, denial,
changed identity, ambiguous targets or unsupported scope. Show same-name
overrides via GET /v1/team/secrets and GET /v1/environments/{id}/secrets
for authorized known environments. Identify unverified environments explicitly.
Block deletion if the team fallback cannot be checked. Never infer absence from a restricted view. Recheck
the preview immediately before performing the confirmed operation.

- Create with `PUT /v1/me/secrets/{name}`, an explicit type and nonempty
  repository list, and `If-None-Match: *`. An empty list means all repositories.
  Treat 412 as a conflict and never convert it to an overwrite. Verify the new
  ID, owner, type and repository set in a fresh complete listing.
- Rotate the stored copy using PUT with the selected `?id=` and replacement
  value only. Confirm the public contract still preserves omitted type and
  repositories before enabling this flow. Stop if it does not. Verify the
  exact nonempty repository set before and after replacement. Reject changes to the preview.
  Rotation at the issuer is a separate action. Provision the replacement,
  verify it with a fresh authorized consumer, then retire the old issuer key.
- Delete with DELETE and the confirmed `?id=`. Show any lower-priority
  entry that could take effect. Check the returned name and verify that the
  exact ID disappeared in a complete follow-up listing. Deleting the stored
  copy does not revoke a key at its issuer or erase it from running VMs.

An ID selects a record and can survive an update. It provides no compare-and-swap
guarantee. Coordinate writers externally. After timeouts or uncertain responses,
stop and reconcile before another attempt. Metadata can confirm presence and
scope but cannot verify the bytes stored. Never retry writes automatically,
fall back to a different owner or use delete-and-recreate for rotation.

## Deferred work and release criteria

Before enabling writes, independently review the implementation and verify
private TTY enforcement (reject redirected input), create-only conflicts, preservation of scope on replacement, stale selections,
partial reads, uncertain outcomes and redaction with synthetic fixtures. Test
the real lifecycle only with separate approval and a disposable credential,
repository and account scope.

Defer team and environment writes, all-repository grants, batch changes,
Build Secrets and HTTP writes. [HTTP secrets](https://docs.grok.com/build/agents-window/cloud-agent/http-secrets)
cannot currently be restricted by repository. A later design must cover host
and header restrictions and Basic username handling. Only the public bearer,
basic and header schemes are candidates. Keep internal desktop RPCs, keyrings,
app and bot secrets, worker forwarding, OAuth rotation and local auth stores
outside the integration.

See the [REST reference](https://docs.grok.com/build/agents-window/cloud-agent/api/endpoints#set-a-personal-secret)
and [OpenAPI contract](https://docs.grok.com/build/agents-window/cloud-agents-openapi.yaml).
