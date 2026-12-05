/**
 * Local folder conventions for VM file transfer: the OS Downloads folder, marking downloads as coming from
 * elsewhere, and local files an upload must never read.
 *
 * CONTRACT: the exported signatures are fixed. `OsDeps` may gain optional test seams.
 */
import { execFile as nodeExecFile } from 'node:child_process';
import { readFile as fsReadFile, stat, writeFile as fsWriteFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(nodeExecFile);

export interface OsDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  home?: string;
  /** Test seams: the real implementations run when absent. */
  execFile?: (file: string, args: string[], options: { timeout: number }) => Promise<{ stdout: string }>;
  readFile?: (path: string) => Promise<string>;
  isDirectory?: (path: string) => Promise<boolean>;
  writeFile?: (path: string, data: string) => Promise<void>;
}

const DOWNLOADS_KNOWN_FOLDER = '{374DE290-123F-4565-9164-39C4925E467B}';
const SHELL_FOLDERS_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders';
const TOOL_TIMEOUT_MS = 5_000;

const defaultIsDirectory = async (path: string): Promise<boolean> =>
  (await stat(path).catch(() => undefined))?.isDirectory() ?? false;

/**
 * The OS Downloads folder, absolute, or undefined when none can be found.
 * macOS: ~/Downloads. Linux: XDG_DOWNLOAD_DIR (environment, then user-dirs.dirs), else ~/Downloads only if it
 * exists. Windows: the Downloads known folder (registry), else %USERPROFILE%\Downloads.
 */
export async function osDownloadDir(deps: OsDeps = {}): Promise<string | undefined> {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const home = deps.home ?? homedir();
  if (platform === 'darwin') return posix.join(home, 'Downloads');
  if (platform === 'win32') return windowsDownloadDir(deps, env, home);
  return unixDownloadDir(deps, env, home);
}

async function windowsDownloadDir(deps: OsDeps, env: NodeJS.ProcessEnv, home: string): Promise<string> {
  const run = deps.execFile ?? ((file, args, options) => execFileAsync(file, args, { ...options, windowsHide: true }));
  // Windows environment names are case-insensitive; the object that holds them is not.
  const lookup = (name: string): string | undefined => {
    const key = Object.keys(env).find(k => k.toLowerCase() === name.toLowerCase());
    return key === undefined ? undefined : env[key];
  };
  try {
    const reg = win32.join(lookup('SystemRoot') ?? 'C:\\Windows', 'System32', 'reg.exe');
    const { stdout } = await run(reg, ['query', SHELL_FOLDERS_KEY, '/v', DOWNLOADS_KNOWN_FOLDER], { timeout: TOOL_TIMEOUT_MS });
    const raw = /REG_(?:EXPAND_)?SZ\s+(.+?)\s*$/im.exec(stdout)?.[1];
    if (raw !== undefined) {
      let unresolved = false;
      const expanded = raw.replace(/%([^%]+)%/g, (whole, name: string) => {
        const value = lookup(name);
        if (value === undefined) unresolved = true;
        return value ?? whole;
      });
      if (!unresolved && win32.isAbsolute(expanded)) return win32.normalize(expanded);
    }
  } catch {
    // No registry value or no reg.exe: the profile folder is the documented default.
  }
  return win32.join(lookup('USERPROFILE') ?? home, 'Downloads');
}

async function unixDownloadDir(deps: OsDeps, env: NodeJS.ProcessEnv, home: string): Promise<string | undefined> {
  const trim = (value: string): string => posix.normalize(value).replace(/(?<=.)\/+$/, '');
  // xdg-user-dirs writes $HOME for a folder the user disabled, so the home folder itself means not set.
  const usable = (value: string | undefined): string | undefined => {
    if (value === undefined || !posix.isAbsolute(value)) return undefined;
    const normalized = trim(value);
    return normalized === trim(home) ? undefined : normalized;
  };
  const fromEnv = usable(env.XDG_DOWNLOAD_DIR?.trim());
  if (fromEnv !== undefined) return fromEnv;

  const configHome = env.XDG_CONFIG_HOME && posix.isAbsolute(env.XDG_CONFIG_HOME)
    ? env.XDG_CONFIG_HOME
    : posix.join(home, '.config');
  const read = deps.readFile ?? ((path: string) => fsReadFile(path, 'utf8'));
  try {
    const text = await read(posix.join(configHome, 'user-dirs.dirs'));
    // The file is sourced by a shell, so the last assignment wins.
    const matches = [...text.matchAll(/^[ \t]*XDG_DOWNLOAD_DIR[ \t]*=[ \t]*"((?:[^"\\\n]|\\.)*)"/gm)];
    // xdg-user-dirs escapes ", \\, $ and ` with a backslash; decode them without running the file. Only an
    // unescaped leading $HOME is the home folder, and the home path itself is never decoded.
    const raw = matches.at(-1)?.[1];
    const prefix = raw === undefined ? undefined : /^\$\{?HOME\}?(?=\/|$)/.exec(raw)?.[0];
    const decode = (text: string) => text.replace(/\\(.)/g, '$1');
    const value = raw === undefined ? undefined : prefix !== undefined ? home + decode(raw.slice(prefix.length)) : decode(raw);
    const fromFile = usable(value);
    if (fromFile !== undefined) return fromFile;
  } catch {
    // An absent or unreadable file means no configured folder.
  }

  const fallback = posix.join(home, 'Downloads');
  return (await (deps.isDirectory ?? defaultIsDirectory)(fallback)) ? fallback : undefined;
}

export type MarkOutcome = 'set' | 'unsupported' | 'failed';

/** Marks a downloaded file: the macOS quarantine flag, or Mark of the Web on Windows; unsupported elsewhere. */
export async function markDownloaded(path: string, deps: OsDeps = {}): Promise<MarkOutcome> {
  const platform = deps.platform ?? process.platform;
  try {
    if (platform === 'darwin') {
      const run = deps.execFile ?? ((file, args, options) => execFileAsync(file, args, options));
      const seconds = Math.floor(Date.now() / 1000).toString(16);
      await run('/usr/bin/xattr', ['-w', 'com.apple.quarantine', `0081;${seconds};cursor-mcp;`, path], { timeout: TOOL_TIMEOUT_MS });
      return 'set';
    }
    if (platform === 'win32') {
      const write = deps.writeFile ?? ((target: string, data: string) => fsWriteFile(target, data));
      await write(`${path}:Zone.Identifier`, '[ZoneTransfer]\r\nZoneId=3\r\n');
      return 'set';
    }
    return 'unsupported';
  } catch {
    return 'failed';
  }
}

/** Directory names (consecutive components, lower case) whose contents an upload never reads. */
const SECRET_DIRECTORIES: readonly (readonly string[])[] = [
  ['.ssh'], ['.gnupg'], ['.aws'], ['.azure'], ['.kube'], ['.docker'], ['.password-store'],
  ['.config', 'gcloud'], ['.config', 'gh'], ['library', 'keychains'], ['secret'], ['secrets'], ['.secrets'],
];
const SECRET_FILE_NAMES = new Set([
  '.netrc', '.npmrc', '.pypirc', '.git-credentials', '.env',
  'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519',
]);
const ENV_TEMPLATES = new Set(['.env.example', '.env.sample', '.env.template']);
const SECRET_EXTENSIONS = ['.pem', '.key', '.p12', '.pfx'];

/**
 * A reason when a resolved local path is a known secret location (for example ~/.ssh, cloud credentials,
 * .env files, private keys), otherwise undefined. Pure: matches path components, touches no filesystem.
 */
export function secretPathReason(realPath: string, home: string): string | undefined {
  // A backslash separates components on Windows but can sit inside a name elsewhere, so both readings are checked
  // and either one refuses.
  const windows = /^(?:[A-Za-z]:[\\/]|\\\\)/.test(realPath);
  return (windows ? undefined : secretReason(realPath.split('/'), home)) ?? secretReason(realPath.split(/[\\/]+/), home);
}

function secretReason(components: string[], _home: string): string | undefined {
  // Matching is not anchored at the home folder: a copy of ~/.ssh elsewhere is still key material.
  const parts = components.filter(part => part !== '').map(part => part.toLowerCase());
  for (const directory of SECRET_DIRECTORIES) {
    for (let start = 0; start + directory.length <= parts.length; start++) {
      if (directory.every((name, offset) => parts[start + offset] === name)) return 'secret_directory';
    }
  }
  const name = parts.at(-1);
  if (name === undefined) return undefined;
  if (SECRET_FILE_NAMES.has(name)) return 'secret_file';
  if (name.startsWith('.env.') && !ENV_TEMPLATES.has(name)) return 'secret_file';
  if (SECRET_EXTENSIONS.some(extension => name.endsWith(extension))) return 'secret_file';
  // secrets.yaml, secrets.json and the like, wherever they sit (config/secrets.* is the common place).
  if (name.startsWith('secrets.')) return 'secret_file';
  if (name.endsWith('.json') && (name.includes('credentials') || name.startsWith('service-account'))) return 'secret_file';
  return undefined;
}
