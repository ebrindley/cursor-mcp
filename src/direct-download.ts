import { z } from "zod";
import { connectBody, CursorReads, ReadFailure, readConnectStream } from "./cursor-rpc.js";
import { machineFingerprint } from "./terminal-output.js";
import { within, type WaitScope } from "./wait.js";
import { withWaitScope } from "./request-context.js";

export const DIRECT_MAX_BYTES = 50 * 1024 * 1024;
const label = z.string().regex(/^[a-zA-Z0-9-]{1,128}$/);
const machine = z.object({ machine: z.object({ pod: z.object({
  tenantId: label, cluster: label, podId: label,
}) }) });
const endpoint = z.object({
  host: z.string().max(253),
  port: z.int().min(1).max(65535),
  connectionToken: z.string().max(16_384).regex(/^[!-~]+$/),
  headers: z.array(z.object({ key: z.string().regex(/^x-[a-z0-9-]+$/i), value: z.string().max(16_384) })).max(32).default([]),
});
const chunk = z.object({
  totalBytes: z.union([z.number(), z.string().regex(/^\d+$/).transform(Number)]).default(0),
  stamp: z.string().min(1).max(128), chunk: z.string(),
  missing: z.never().optional(), tooLarge: z.never().optional(), notModified: z.never().optional(),
});

export type DirectRead = (path: string, size: number, fingerprint: string) => Promise<Buffer>;

/** The caller still owns the PTY digest, destination, cancellation and publication. */
export function directReader(apiKey: string, fetcher: typeof fetch, agentId: string, commit: string, budget: WaitScope): DirectRead {
  return (path, size, fingerprint) => withWaitScope(budget, async () => {
    if (size > DIRECT_MAX_BYTES) throw new ReadFailure("too_large");
    const rpc = new CursorReads(apiKey, fetcher);
    const checkMachine = async () => {
      const { machine: { pod } } = await rpc.read("GetMachine", { bcId: agentId }, machine);
      if (machineFingerprint(`${pod.tenantId}/${pod.cluster}/${pod.podId}`) !== fingerprint) {
        throw new ReadFailure("machine_changed");
      }
      return pod;
    };
    const pod = await checkMachine();
    const server = await rpc.read("GetCursorFilesUrl", { bcId: agentId, commit }, endpoint);
    // Only the standard HTTPS pod route can be bound to the machine that supplied the digest.
    const prefix = `${pod.tenantId}-pod-${pod.podId.replace(/^pod-/, "")}-`;
    const suffix = `.${pod.cluster}.cursorvm.com`;
    if (!server.host.startsWith(prefix) || !server.host.endsWith(suffix) ||
        !/^[1-9]\d{0,4}$/.test(server.host.slice(prefix.length, -suffix.length))) {
      throw new ReadFailure("unsupported_file_endpoint");
    }
    const headers = new Headers({ "content-type": "application/connect+json", "connect-protocol-version": "1",
      authorization: `Bearer ${server.connectionToken}` });
    for (const header of server.headers) headers.set(header.key, header.value);
    const response = await within(budget, () => fetcher(
      `https://${server.host}:${server.port}/cursor_files.v1.CursorFilesService/Read`, {
        method: "POST", headers, redirect: "error", credentials: "omit", signal: budget.signal,
        body: connectBody({ path, limit: String(size) }),
      }));
    const bytes = Buffer.alloc(size);
    let offset = 0, stamp: string | undefined;
    const stop = await readConnectStream(response, budget, Math.ceil(size * 4 / 3) + 1_048_576, raw => {
      const parsed = chunk.safeParse(raw);
      if (!parsed.success || parsed.data.totalBytes !== size || (stamp && stamp !== parsed.data.stamp)) {
        throw new ReadFailure("invalid_response");
      }
      stamp = parsed.data.stamp;
      const data = Buffer.from(parsed.data.chunk, "base64");
      if (data.toString("base64") !== parsed.data.chunk || offset + data.length > size || (size && !data.length)) {
        throw new ReadFailure("invalid_response");
      }
      data.copy(bytes, offset);
      offset += data.length;
      return true;
    });
    if (stop !== "complete" || !stamp || offset !== size) throw new ReadFailure("invalid_response");
    await checkMachine();
    return bytes;
  });
}
