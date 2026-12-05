/**
 * `cursor_get_build_logs`: one Build's install and setup log, over REST.
 *
 * Reads GET /v1/environments/{id}/builds/{buildId}/logs and follows its cursor.
 * No agent is launched. Four properties decide the shape of this module:
 *
 * 1. **A page is bigger than the default body ceiling.** One page holds up to
 *    about 2 MiB per stream and a Build logs to two streams, so the read asks the
 *    client for a larger body cap on this endpoint only.
 * 2. **Text is gated twice.** `includeText` is off by default, and even when on
 *    the body is withheld unless the log can be tied to repositories the active
 *    profile allows. The Build's own record can be incomplete, so that takes an
 *    unrestricted profile or a recorded checkout for every saved repository.
 * 3. **A cursor never follows a prefix.** The cursor in a result always sits
 *    after every page this call fetched. When the fetched text does not fit the
 *    response budget, the inline body is the tail of it, and the whole fetched
 *    text goes to the export store when one is configured.
 * 4. **`complete` is a statement about the read.** A cancelled Build counts as
 *    finished as soon as cancellation is requested, so a few lines can still
 *    arrive afterwards.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { CursorCancelledError, seg, type CursorClient } from "../client.js";
import { activeProfile, resolveExportRoot, type Policy } from "../config.js";
import {
  environmentRepositoriesUnrestricted,
  environmentRepositoryVisibility,
  resolveEnvironmentTarget,
} from "../environment-api.js";
import { CursorApiError, CursorContractError, CursorTransportError } from "../errors.js";
import { writeBuildLog } from "../export-store.js";
import { repoKey } from "../policy.js";
import { BuildSchema, publicBuildView } from "../public-build.js";
import { requestScope, withWaitScope } from "../request-context.js";
import { sanitize } from "../untrusted.js";
import { LOCAL_WRITE } from "./annotations.js";
import { defineTool } from "./register.js";
import { fitsStructuredResponse, ok } from "./result.js";

/**
 * Body ceiling for one log page. Two streams of about 2 MiB is 4 MiB of text, and
 * a control-heavy line escapes to six bytes per character in JSON (`\u0001`), so
 * the serialized worst case is about 25 MB. This is that, with headroom.
 */
export const LOG_PAGE_BODY_BYTES = 32_000_000;
/** Pages one call reads unless asked for more, and the most it may be asked for. */
const DEFAULT_PAGES = 5;
const MAX_PAGES = 20;
/** Text one call keeps in memory. Reaching it stops paging and returns the cursor. */
const MAX_FETCHED_BYTES = 32 * 1_048_576;
/** Another page is not started with less than this left of the call's own budget. */
const MIN_PAGE_BUDGET_MS = 12_000;

const Block = z.record(z.string(), z.unknown());
const Id = z.string().trim().min(1).max(200);
const ResumeId = z.string().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/);

const LogPageSchema = z.object({
  text: z.string(),
  nextCursor: z.string().min(1).max(512),
  complete: z.boolean(),
  status: z.string(),
});

const COMPLETE_NOTE =
  "complete is true as of this read. A cancelled Build counts as finished once cancellation is " +
  "requested, so more lines can still arrive; read again from nextCursor to pick them up.";

type StoppedBy = "page_limit" | "byte_limit" | "time" | "read_failed";

/** A comparison key that does not throw on a URL the policy parser rejects. */
function looseRepoKey(url: string): string {
  try {
    return repoKey(url);
  } catch {
    return url.trim().toLowerCase().replace(/\/+$/, "").replace(/\.git$/, "");
  }
}

/**
 * Whether the log can be tied to repositories the active profile allows.
 *
 * A Build's recorded refs and commits can be incomplete: one that failed while
 * cloning a second repository records no commit for it, yet the failure is in
 * the log. So what a Build recorded is not trusted as the full set. The body is
 * shown only when the profile allows any repository, or when every recorded
 * repository, every repository the environment currently saves, and a recorded
 * checkout for each saved repository all line up inside the profile.
 *
 * The saved repositories are today's. Neither the Build nor its history exposes
 * the set the Build was made from, so a repository removed since then (one whose
 * clone failed before a checkout was recorded) is invisible to those checks. The
 * only evidence that today's set is the Build's set is that the environment has
 * not been updated since the Build was created; anything else fails closed.
 */
export function logRepositoryScope(
  build: z.infer<typeof BuildSchema>,
  visible: (url: string) => boolean,
  environment: { unrestricted: boolean; savedRepoUrls: readonly string[]; updatedAt: string },
): { established: true } | { established: false; reason: string } {
  if (environment.unrestricted) return { established: true };
  const builtAt = Date.parse(build.createdAt);
  const updatedAt = Date.parse(environment.updatedAt);
  if (!Number.isFinite(builtAt) || !Number.isFinite(updatedAt) || updatedAt > builtAt) {
    return {
      established: false,
      reason:
        "The environment was updated after this Build started, or its times are unreadable, so the Build's repository " +
        "set cannot be established from the environment's current repositories.",
    };
  }
  const checkedOut = new Set((build.repoCommits ?? []).map(entry => looseRepoKey(entry.repoUrl)));
  if (checkedOut.size === 0) {
    return { established: false, reason: "The Build recorded no checkout, so its log cannot be tied to the active profile's repositories." };
  }
  const recorded = [...(build.requestedRefs ?? []), ...(build.repoCommits ?? [])].map(entry => entry.repoUrl);
  if (recorded.some(url => !visible(url)) || environment.savedRepoUrls.some(url => !visible(url))) {
    return { established: false, reason: "The Build or its environment involves a repository outside the active profile's repositories." };
  }
  if (environment.savedRepoUrls.some(url => !checkedOut.has(looseRepoKey(url)))) {
    return { established: false, reason: "The Build recorded no checkout for one of the environment's repositories, so its record may be incomplete." };
  }
  return { established: true };
}

/** The last `bytes` of `text`, from a character boundary and preferably a line start. */
export function tailOf(text: string, bytes: number): string {
  if (bytes <= 0) return "";
  const buffer = Buffer.from(text, "utf8");
  if (buffer.length <= bytes) return text;
  let start = buffer.length - bytes;
  while (start < buffer.length && (buffer[start]! & 0xc0) === 0x80) start++;
  let tail = buffer.subarray(start).toString("utf8");
  if (buffer[start - 1] !== 0x0a) {
    const newline = tail.indexOf("\n");
    if (newline >= 0 && newline < tail.length - 1) tail = tail.slice(newline + 1);
  }
  return tail;
}

/** The longest tail of `text` for which `fits` holds. */
function fittingTail(text: string, ceilingBytes: number, fits: (tail: string) => boolean): string {
  const window = tailOf(text, ceilingBytes);
  if (fits(window)) return window;
  let low = 0;
  let high = Buffer.byteLength(window, "utf8");
  let best = "";
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    const candidate = tailOf(window, middle);
    if (fits(candidate)) {
      best = candidate;
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  return best;
}

/** A failure a later read of the same cursor can survive. */
function transient(error: unknown): boolean {
  if (error instanceof CursorCancelledError) return false;
  if (error instanceof CursorTransportError) return true;
  return error instanceof CursorApiError && (error.status === 429 || error.status >= 500);
}

export function registerBuildLogTool(server: McpServer, client: CursorClient, policy: Policy): string[] {
  const profile = activeProfile(policy);
  const exportRoot = resolveExportRoot(policy);
  const registered = defineTool(server, policy, profile, {
    name: "cursor_get_build_logs",
    waitBudgetMs: null,
    config: {
      title: "Cursor Cloud: get Build logs",
      description:
        "Read one Build's install and setup log over the public API, following its cursor. No agent is launched. " +
        "The body is off unless includeText is true, and is withheld when the Build's repositories are not all inside " +
        "the active profile. A body too large for maxResponseBytes returns as a tail, with the full text written to " +
        "the export root when one is configured. complete is true as of the read; follow nextCursor while it is false. " +
        "Retention is about ten days.",
      inputSchema: {
        environment: Id.optional(),
        environmentPublicId: Id.optional(),
        buildId: Id,
        cursor: z.string().min(1).max(512).optional().describe("nextCursor from an earlier read. Omit to read from the start."),
        includeText: z
          .boolean()
          .optional()
          .describe("Include the log body. Default false: install scripts print whatever they print, tokens included."),
        maxPages: z
          .number()
          .int()
          .min(1)
          .max(MAX_PAGES)
          .optional()
          .describe(`Pages to read in this call, up to ${MAX_PAGES}. Default ${DEFAULT_PAGES}.`),
        resume: z
          .strictObject({ agentId: ResumeId, runId: ResumeId })
          .optional()
          .describe("Retired. A handle from the old delegated read gets an explicit retired outcome and launches nothing."),
      },
      outputSchema: {
        status: z.string(),
        authority: z.string().optional(),
        build: Block.optional(),
        logs: Block.optional(),
        retired: Block.optional(),
      },
      // Not read-only: with an export root configured the tool writes a file, and
      // the log body can carry secrets. `read:*` therefore does not grant it.
      annotations: LOCAL_WRITE,
    },
    handler: async (args: {
      environment?: string;
      environmentPublicId?: string;
      buildId: string;
      cursor?: string;
      includeText?: boolean;
      maxPages?: number;
      resume?: { agentId: string; runId: string };
    }) => {
      if (args.resume !== undefined) {
        const { agentId, runId } = args.resume;
        const reason =
          "Build logs are now read over the public API and no delegated agent is used. This handle was not " +
          "read, resumed, or cancelled. Call cursor_get_build_logs again without resume.";
        return ok({
          source: "cursor_get_build_logs",
          text: `DELEGATION_RETIRED  agent=${agentId}  run=${runId}\n${reason}`,
          structured: { status: "DELEGATION_RETIRED", retired: { agentId, runId, launched: false, reason } },
          policy,
        });
      }

      const includeText = args.includeText ?? false;
      const observation = requestScope(45_000);
      try {
        return await withWaitScope(observation, async () => {
          const environment = await resolveEnvironmentTarget(client, profile, args);
          const visible = environmentRepositoryVisibility(profile, environment);
          const row = await client.get(
            `/v1/environments/${seg(environment.id)}/builds/${seg(args.buildId)}`,
            BuildSchema,
          );
          if (row.id !== args.buildId) throw new CursorContractError("Build response identifies a different Build");
          const build = publicBuildView(row, environment, visible);
          const scope = logRepositoryScope(row, visible, {
            unrestricted: environmentRepositoriesUnrestricted(profile, environment),
            savedRepoUrls: environment.repos.map(repo => repo.url),
            updatedAt: environment.updatedAt,
          });
          const retain = includeText && scope.established;

          const path = `/v1/environments/${seg(environment.id)}/builds/${seg(args.buildId)}/logs`;
          const maxPages = args.maxPages ?? DEFAULT_PAGES;
          const parts: string[] = [];
          let cursor = args.cursor;
          let pages = 0;
          let fetchedBytes = 0;
          let complete = false;
          let caughtUp = false;
          let readStatus: string | undefined;
          let stoppedBy: StoppedBy | undefined;
          let refused: { code: string } | undefined;
          // Export steps consult this before creating a directory or publishing.
          const stop = () => {
            const reason = observation.stopReason();
            return reason === "deadline" ? "time-limit" : reason;
          };

          while (pages < maxPages) {
            if (pages > 0 && observation.remainingMs() < MIN_PAGE_BUDGET_MS) {
              stoppedBy = "time";
              break;
            }
            let page: z.infer<typeof LogPageSchema>;
            try {
              page = await client.get(path, LogPageSchema, { query: { cursor }, maxBodyBytes: LOG_PAGE_BODY_BYTES });
            } catch (error) {
              // Any refusal on the log keeps the Build status, and drops whatever
              // earlier pages buffered: a later page can be the one that is refused.
              if (error instanceof CursorApiError && error.status === 403) {
                refused = { code: error.code ?? "forbidden" };
                parts.length = 0;
                break;
              }
              if (pages > 0 && transient(error)) {
                stoppedBy = "read_failed";
                break;
              }
              throw error;
            }
            // The cursor is echoed back to a caller who passes it to the next
            // call; one the sanitizer would rewrite would silently be a different
            // position.
            if (sanitize(page.nextCursor) !== page.nextCursor) {
              throw new CursorContractError("The log cursor contains characters this server will not relay");
            }
            pages++;
            const bytes = Buffer.byteLength(page.text, "utf8");
            fetchedBytes += bytes;
            if (retain) parts.push(page.text);
            cursor = page.nextCursor;
            readStatus = page.status;
            complete = page.complete;
            // nextCursor is present on the last page too, so completion is the
            // only stop signal. An empty page on a running Build means the log has
            // not moved; a page never waits, so asking again at once cannot help.
            if (complete) break;
            if (bytes === 0) {
              caughtUp = true;
              break;
            }
            if (fetchedBytes >= MAX_FETCHED_BYTES) {
              stoppedBy = "byte_limit";
              break;
            }
          }
          if (!complete && !caughtUp && refused === undefined && stoppedBy === undefined) stoppedBy = "page_limit";

          if (refused !== undefined) {
            const reason =
              refused.code === "repository_access"
                ? "Cursor refused the log read for repository access (repository_access). The Build status is reported without its log."
                : `Cursor refused the log read (HTTP 403, ${refused.code}). The Build status is reported without its log.`;
            return ok({
              source: "GET /v1/environments/{id}/builds/{buildId}/logs",
              text: `LOGS_UNAVAILABLE  ${args.buildId}  buildStatus=${build.status}\n${reason}`,
              structured: {
                status: "LOGS_UNAVAILABLE",
                authority: "api-key",
                build,
                logs: { available: false, httpStatus: 403, code: refused.code, pagesRead: pages, reason },
              },
              policy,
            });
          }

          const text = parts.join("");
          const meta: Record<string, unknown> = {
            available: true,
            buildStatusAtRead: readStatus,
            complete,
            ...(complete ? { completeNote: COMPLETE_NOTE } : {}),
            nextCursor: cursor,
            pagesRead: pages,
            fetchedBytes,
            ...(caughtUp ? { caughtUp: true, caughtUpNote: "No new output yet. A page never waits; call again with nextCursor." } : {}),
            ...(stoppedBy === undefined ? {} : { stoppedBy }),
            textIncluded: false,
          };
          if (!includeText) {
            meta.textWithheldReason = "includeText was not requested.";
          } else if (!scope.established) {
            meta.textWithheldReason = scope.reason;
          }

          const status = complete ? "LOGS_COMPLETE_AT_READ" : "LOGS_PARTIAL";
          const compose = (logs: Record<string, unknown>, shown: typeof build | Record<string, unknown> = build) => ({
            status,
            authority: "api-key",
            build: shown,
            logs,
          });
          let logs: Record<string, unknown> = meta;
          let shownBuild: typeof build | Record<string, unknown> = build;
          if (!fitsStructuredResponse(compose(meta), policy.maxResponseBytes)) {
            // Provenance is the one wide, optional part of a Build row.
            const { requestedRefs: _refs, repoCommits: _commits, ...summary } = build;
            shownBuild = { ...summary, provenanceOmitted: true };
            if (!fitsStructuredResponse(compose(meta, shownBuild), policy.maxResponseBytes)) {
              throw new Error("Increase maxResponseBytes to read these Build logs.");
            }
          }

          if (retain && text !== "") {
            const whole = { ...meta, textIncluded: true, text };
            if (Buffer.byteLength(text, "utf8") <= policy.maxResponseBytes &&
                fitsStructuredResponse(compose(whole, shownBuild), policy.maxResponseBytes)) {
              logs = whole;
            } else {
              let exported: Record<string, unknown>;
              if (exportRoot === undefined) {
                exported = { status: "not_configured", reason: "No export root is configured, so the full fetched text was not saved." };
              } else {
                try {
                  const written = await writeBuildLog(exportRoot, environment.id, build.buildId, text, stop);
                  exported = {
                    status: written.reused ? "reused" : "written",
                    file: written.name,
                    dirUnderRoot: written.dirUnderRoot,
                    bytes: written.bytes,
                  };
                } catch (error) {
                  exported = {
                    status: "failed",
                    reason: error instanceof Error ? error.message.slice(0, 300) : "The export could not be written.",
                  };
                }
              }
              const totalBytes = Buffer.byteLength(text, "utf8");
              const saved = exported.status === "written" || exported.status === "reused";
              const shape = (tail: string, locator: Record<string, unknown>) => ({
                ...meta,
                textIncluded: true,
                inlineIs: "tail",
                inlineBytes: Buffer.byteLength(tail, "utf8"),
                withheldBytes: totalBytes - Buffer.byteLength(tail, "utf8"),
                // Without a saved copy the withheld head is recoverable only by
                // reading again from where this call started.
                ...(saved ? {} : { startCursor: args.cursor ?? null }),
                export: locator,
                text: tail,
              });
              // Everything but the tail is reserved first: the cursor, byte counts
              // and export locator must never be what the budget cuts.
              const { reason: _reason, ...slim } = exported;
              const locator = [exported, slim].find(candidate =>
                fitsStructuredResponse(compose(shape("", candidate), shownBuild), policy.maxResponseBytes));
              if (locator === undefined) throw new Error("Increase maxResponseBytes to read these Build logs.");
              const tail = fittingTail(text, policy.maxResponseBytes, (candidate) =>
                fitsStructuredResponse(compose(shape(candidate, locator), shownBuild), policy.maxResponseBytes));
              logs = shape(tail, locator);
            }
          }

          return ok({
            source: "GET /v1/environments/{id}/builds/{buildId}/logs",
            text: [
              `${status}  ${build.buildId}  buildStatus=${String(readStatus ?? build.status)}  complete=${complete}  ` +
                `bytes=${fetchedBytes}  pages=${pages}`,
              `nextCursor=${JSON.stringify(cursor)}`,
              ...(complete ? [COMPLETE_NOTE] : []),
              ...(typeof logs.textWithheldReason === "string" ? [logs.textWithheldReason] : []),
              ...(typeof logs.withheldBytes === "number"
                ? [`Showing the last ${String(logs.inlineBytes)} bytes; ${logs.withheldBytes} earlier bytes were not returned inline.`]
                : []),
            ].join("\n"),
            structured: compose(logs, shownBuild),
            policy,
          });
        });
      } finally {
        observation.dispose();
      }
    },
  });
  return registered ? ["cursor_get_build_logs"] : [];
}
