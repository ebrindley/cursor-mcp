import { z } from "zod";
import type { Policy } from "../config.js";
import { ReadFailure, type CursorReads } from "../cursor-rpc.js";
import { PolicyError } from "../errors.js";
import { secretPathReason } from "../local-dirs.js";
import { sanitize, wrap } from "../untrusted.js";
import { fitInventoryPage, inventoryPosition } from "./inventory-page.js";
import { fitsStructuredResponse, ok } from "./result.js";

const hash = z.string().max(256).regex(/^[a-zA-Z0-9_.:+/=-]+$/);
const path = z.string().max(1024).refine(value => sanitize(value) === value && !/[\r\n\t]/.test(value));
const lineNumber = z.int().nonnegative().default(0);
const file = z.object({
  from: path.default(""), to: path.default(""), added: lineNumber, removed: lineNumber,
  chunks: z.array(z.object({
    lines: z.array(z.string()).default([]), content: z.string().default(""),
    oldStart: lineNumber, oldLines: lineNumber, newStart: lineNumber, newLines: lineNumber,
  })).default([]),
});
const submoduleDiffs = z.array(z.object({})).optional();
const details = z.union([
  z.object({
    diff: z.object({ diffs: z.array(file).max(10_000).default([]), fileContentsOmitted: z.boolean().optional() }),
    submoduleDiffs,
  }),
  // An absent primary diff is valid only on an empty or submodule-only reply.
  z.strictObject({ submoduleDiffs }).transform(row => ({ ...row, diff: { diffs: [], fileContentsOmitted: false } })),
]);
export const changeInput = z.strictObject({
  agentId: z.string().max(128).regex(/^bc-[A-Za-z0-9-]+$/),
  path: path.optional(), expectedHash: hash.optional(), cursor: z.string().min(1).max(512).optional(),
});
export const changeOutput = {
  agentId: z.string(), experimental: z.literal(true), hash, fileCount: z.number(), fileContentsOmitted: z.boolean(),
  submodulesOmitted: z.number(), files: z.array(z.record(z.string(), z.unknown())), nextCursor: z.string().optional(),
  patch: z.string().optional(), patchStatus: z.enum(["unavailable", "redacted", "truncated", "included"]).optional(),
};

function summary(row: z.infer<typeof file>) {
  const added = !row.from || row.from === "/dev/null";
  const removed = !row.to || row.to === "/dev/null";
  if (added && removed) throw new ReadFailure("invalid_response");
  const kind = added ? "added" : removed ? "deleted" : row.from === row.to ? "modified" : "renamed";
  const name = removed ? row.from : row.to;
  return { path: name, kind, ...(kind === "renamed" && { previousPath: row.from }),
    additions: row.added, deletions: row.removed };
}

function patchOf(row: z.infer<typeof file>) {
  return row.chunks.map(chunk => {
    const body = chunk.lines.length ? chunk.lines.join("\n") : chunk.content;
    if (body.startsWith("@@")) return body;
    const heading = chunk.content.startsWith("@@") ? chunk.content.split("\n", 1)[0]
      : `@@ -${chunk.oldStart},${chunk.oldLines} +${chunk.newStart},${chunk.newLines} @@`;
    return body ? heading + "\n" + body : "";
  }).join("\n");
}

export async function readChanges(rpc: CursorReads, args: z.infer<typeof changeInput>, policy: Policy) {
  if (args.path !== undefined && (!args.path || args.cursor)) throw new PolicyError("Select one exact path or page the summary.");
  const target = { bcId: args.agentId };
  const currentHash = async () => (await rpc.read("GetBackgroundComposerChangesHash", target, z.object({ hash }))).hash;
  const revision = await currentHash();
  if (args.expectedHash && args.expectedHash !== revision) throw new PolicyError("Changes have moved. Read a new summary.");
  const { diff, submoduleDiffs } = await rpc.read("GetOptimizedDiffDetails",
    { ...target, excludeBeforeAfterDiffs: true }, details, 4_000_000);
  if (revision !== await currentHash()) throw new ReadFailure("changes_moved");
  const source = "Experimental Cursor changes";
  const base = { agentId: args.agentId, experimental: true, hash: revision, fileCount: diff.diffs.length,
    fileContentsOmitted: diff.fileContentsOmitted === true, submodulesOmitted: submoduleDiffs?.length ?? 0 };
  if (args.path === undefined) {
    const position = inventoryPosition("changes", args.cursor);
    if (args.cursor && !position[1]) throw new PolicyError("Invalid changes cursor.");
    const rows = diff.diffs.map(row => {
      const data = summary(row);
      const text = `${data.kind} ${data.path} +${data.additions} -${data.deletions}`;
      return { data, text, compact: { data: { path: data.path, compact: true }, text: data.path } };
    });
    const page = fitInventoryPage({ tool: "changes", position, identity: [args.agentId, revision, rows.map(r => r.data.path)],
      rows, end: Math.min(rows.length, position[1] + 100), next: undefined, maxBytes: policy.maxResponseBytes,
      render: items => ({ structured: { ...base, files: items.map(item => item.data) },
        text: [`hash=${revision}, ${rows.length} reported files, ${base.submodulesOmitted} submodules omitted.`,
          ...items.map(item => item.text)].join("\n") }),
    });
    return ok({ source, policy, ...page });
  }
  const matches = diff.diffs.filter(row => summary(row).path === args.path);
  const selected = matches[0];
  if (!selected || matches.length !== 1) throw new PolicyError("The selected path is missing or ambiguous. Read a new summary.");
  const metadata = { ...base, files: [summary(selected)] };
  const restricted = [selected.from, selected.to].some(name => secretPathReason(name, ""));
  const patch = restricted ? "" : patchOf(selected);
  const redacted = restricted || rpc.safeText(patch) !== patch || /-----BEGIN .*PRIVATE KEY|authorization:\s*bearer\s/i.test(patch);
  const field = { source: "Selected diff", text: patch };
  const fits = Buffer.byteLength(patch) <= policy.maxResponseBytes && fitsStructuredResponse({
    ...metadata, patchStatus: "included", patch: wrap(field.source, patch, policy.maxResponseBytes),
  }, policy.maxResponseBytes);
  const patchStatus = redacted ? "redacted" : !patch ? "unavailable" : fits ? "included" : "truncated";
  const structured = { ...metadata, patchStatus };
  if (!fitsStructuredResponse(structured, policy.maxResponseBytes)) throw new ReadFailure("too_large");
  return ok({ source, policy, structured, text: redacted || !patch ? `Patch ${patchStatus}.` : patch,
    ...(!redacted && patch && { fenced: { patch: field } }) });
}
