# Recovery follow-up design

Proposed additions that have not shipped. The active work items in `backlog/`
carry their scope and acceptance criteria.

## Agent-level evidence bundle

Build on `cursor_export_run` with an explicitly identified agent and bounded run
list. Store agent metadata, runs, usage and individual replay exports beneath an
operator-approved root. Artifact downloads and legacy conversation are optional
members. Walk runs serially with bounded pacing and prefer ERROR/CANCELLED runs.

Resume by skipping complete members. A nonempty partial or a raw file whose
sidecars failed requires explicit operator handling: report its path and state,
continue other members, and never delete, overwrite or append to resolve a
collision. Return bounded totals, statuses and paths, not replay payloads. Include
available branch metadata without treating a branch name as proof of a push.

## Artifact downloads to disk

Keep `cursor_get_artifact_url` and `cursor_read_artifact` unchanged. A download
tool for larger or binary artifacts needs a transport that never forwards the
Cursor authorization header and refuses redirects. Bound both declared and
streamed sizes. Require explicit local storage authorization and the existing
no-overwrite contract. Artifact timestamps are freshness heuristics, not proof of
run provenance.

## Legacy conversation reads

A separate, bounded v0 conversation read may return narration through existing
scope checks and sanitization. Label it legacy, explain that it is not a tool-output
archive, and handle an unavailable route. Do not add fan-out to agent listing.

## Out of scope

No scheduler, automatic cloud mutation or transcript storage is part of these
follow-ups.
