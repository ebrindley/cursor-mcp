/**
 * The effective `vm.files` settings for one transfer call: policy values with their defaults filled in.
 *
 * CONTRACT: the transfer engine consumes `FileSettings` only and never reads the policy for
 * these values. `resolveFileSettings` is the one place defaults are decided.
 */
import { homedir } from 'node:os';
import { FILE_DEFAULTS, resolveExportRoot, resolveUploadRoot, type Policy } from './config.js';
import { osDownloadDir } from './local-dirs.js';
import { trustedRoot } from './trusted-folder.js';

export interface FileSettings {
  /** Absolute local folder a download lands in when the call names no destination; undefined when none can be found. */
  downloadDir: string | undefined;
  /** Absolute local folders a download may land in. Always includes downloadDir when it is defined. */
  downloadRoots: string[];
  /** Absolute local folders an upload may read from. */
  uploadRoots: string[];
  /** Absolute VM folder for an upload with no destination and for relative VM paths; undefined means the VM user's $HOME. */
  remoteDir: string | undefined;
  /** Per-file byte limit, either direction. */
  maxFileBytes: number;
  onCollision: 'rename' | 'fail';
  quarantine: boolean;
  /** Ceiling on one whole transfer call. */
  timeoutMs: number;
  /** Folder copies: most files, and most total bytes, in one call. */
  maxFolderFiles: number;
  maxFolderBytes: number;
}

export interface ResolveDeps {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  home?: string;
  /** The folder the host started this server in (trusted-folder.ts `trustedRoot`). */
  cwd?: string;
}

/**
 * Defaults:
 * - downloadDir: policy value, else the OS Downloads folder (local-dirs.ts `osDownloadDir`).
 * - downloadRoots: policy list, else [downloadDir, export root when configured]; downloadDir always included.
 * - uploadRoots: policy list, else [OS Downloads folder, trusted folder]; inputRoot and CURSOR_MCP_UPLOAD_ROOT always included.
 * - remoteDir: policy value, else undefined ($HOME on the VM).
 * Entries that are undefined are dropped and the lists are de-duplicated.
 */
export async function resolveFileSettings(policy: Policy, deps: ResolveDeps = {}): Promise<FileSettings> {
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const home = deps.home ?? homedir();
  const cwd = deps.cwd ?? process.cwd();
  const files = policy.vm?.files;

  const osDownloads = await osDownloadDir({ platform, env, home });
  const downloadDir = files?.downloadDir ?? osDownloads;
  const unique = (paths: readonly (string | undefined)[]): string[] => [
    ...new Set(paths.filter((path): path is string => path !== undefined)),
  ];

  const downloadRoots = unique([
    downloadDir,
    ...(files?.downloadRoots ?? [downloadDir, resolveExportRoot(policy, env)]),
  ]);
  const uploadRoots = unique([
    ...(files?.uploadRoots ?? [osDownloads, await trustedRoot(cwd, home)]),
    files?.inputRoot,
    resolveUploadRoot(env, platform),
  ]);

  return {
    downloadDir,
    downloadRoots,
    uploadRoots,
    remoteDir: files?.remoteDir,
    maxFileBytes: files?.maxFileBytes ?? FILE_DEFAULTS.maxFileBytes,
    onCollision: files?.onCollision ?? 'rename',
    quarantine: files?.quarantine ?? true,
    timeoutMs: (files?.timeoutMinutes ?? FILE_DEFAULTS.timeoutMinutes) * 60_000,
    maxFolderFiles: files?.maxFolderFiles ?? FILE_DEFAULTS.maxFolderFiles,
    maxFolderBytes: files?.maxFolderBytes ?? FILE_DEFAULTS.maxFolderBytes,
  };
}
