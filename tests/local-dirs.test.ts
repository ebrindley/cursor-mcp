import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { markDownloaded, osDownloadDir, secretPathReason, type OsDeps } from '../src/local-dirs.js';

const reg = (value: string, type = 'REG_EXPAND_SZ') =>
  `\r\nHKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders\r\n    {374DE290-123F-4565-9164-39C4925E467B}    ${type}    ${value}\r\n\r\n`;

describe('osDownloadDir', () => {
  it('uses ~/Downloads on macOS without looking', async () => {
    expect(await osDownloadDir({ platform: 'darwin', home: '/Users/a', env: { XDG_DOWNLOAD_DIR: '/x' } })).toBe('/Users/a/Downloads');
  });

  describe('windows', () => {
    const base = { platform: 'win32' as const, home: 'C:\\Users\\a', env: { USERPROFILE: 'D:\\Profile', OneDrive: 'D:\\OneDrive' } };

    it('reads the Downloads known folder and expands variables', async () => {
      const execFile = vi.fn().mockResolvedValue({ stdout: reg('%OneDrive%\\Downloads') });
      expect(await osDownloadDir({ ...base, execFile })).toBe('D:\\OneDrive\\Downloads');
      const [file, args] = execFile.mock.calls[0]!;
      expect(file).toMatch(/reg\.exe$/);
      expect(args).toEqual(['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders', '/v', '{374DE290-123F-4565-9164-39C4925E467B}']);
    });

    it('accepts a plain REG_SZ value', async () => {
      const execFile = vi.fn().mockResolvedValue({ stdout: reg('E:\\Dl', 'REG_SZ') });
      expect(await osDownloadDir({ ...base, execFile })).toBe('E:\\Dl');
    });

    it.each([
      ['the query fails', () => Promise.reject(new Error('missing'))],
      ['the value is unparseable', () => Promise.resolve({ stdout: 'ERROR: nothing' })],
      ['a variable is undefined', () => Promise.resolve({ stdout: reg('%NOPE%\\Downloads') })],
    ])('falls back to the profile Downloads folder when %s', async (_name, run) => {
      expect(await osDownloadDir({ ...base, execFile: run })).toBe('D:\\Profile\\Downloads');
    });
  });

  describe('linux and other platforms', () => {
    const home = '/home/a';
    const run = (deps: OsDeps, platform: NodeJS.Platform = 'linux') =>
      osDownloadDir({ platform, home, env: {}, isDirectory: async () => false, readFile: async () => { throw new Error('ENOENT'); }, ...deps });

    it('prefers an absolute XDG_DOWNLOAD_DIR from the environment', async () => {
      expect(await run({ env: { XDG_DOWNLOAD_DIR: '/data/dl' } })).toBe('/data/dl');
    });

    it('reads user-dirs.dirs under XDG_CONFIG_HOME and expands $HOME', async () => {
      const readFile = vi.fn().mockResolvedValue('# c\nXDG_DOWNLOAD_DIR="$HOME/Transfers"\n');
      expect(await run({ readFile, env: { XDG_CONFIG_HOME: '/cfg' } })).toBe('/home/a/Transfers');
      expect(readFile).toHaveBeenCalledWith('/cfg/user-dirs.dirs');
      expect(await run({ readFile: async () => 'XDG_DOWNLOAD_DIR="${HOME}/T2"' }, 'freebsd')).toBe('/home/a/T2');
      // xdg-user-dirs backslash-escapes $, ", \\ and `.
      expect(await run({ readFile: async () => 'XDG_DOWNLOAD_DIR="$HOME/Cost \\$5"' })).toBe('/home/a/Cost $5');
      expect(await run({ readFile: async () => 'XDG_DOWNLOAD_DIR="$HOME/Q \\"final\\""' })).toBe('/home/a/Q "final"');
      expect(await run({ home: '/home/o\\w', readFile: async () => 'XDG_DOWNLOAD_DIR="$HOME/D"' })).toBe('/home/o\\w/D');
    });

    it('ignores relative values and treats the home folder as not set', async () => {
      expect(await run({ env: { XDG_DOWNLOAD_DIR: 'dl' }, readFile: async () => 'XDG_DOWNLOAD_DIR="dl"' })).toBeUndefined();
      expect(await run({ env: { XDG_DOWNLOAD_DIR: '/home/a/' }, readFile: async () => 'XDG_DOWNLOAD_DIR="$HOME"' })).toBeUndefined();
    });

    it('falls back to ~/Downloads only when it exists', async () => {
      expect(await run({ isDirectory: async path => path === '/home/a/Downloads' })).toBe('/home/a/Downloads');
      expect(await run({})).toBeUndefined();
    });
  });
});

describe('markDownloaded', () => {
  it('sets the quarantine attribute on macOS', async () => {
    const execFile = vi.fn().mockResolvedValue({ stdout: '' });
    expect(await markDownloaded('/d/f.txt', { platform: 'darwin', execFile })).toBe('set');
    expect(execFile).toHaveBeenCalledWith('/usr/bin/xattr', ['-w', 'com.apple.quarantine', expect.stringMatching(/^0081;[0-9a-f]+;cursor-mcp;$/), '/d/f.txt'], expect.anything());
  });

  it('writes the Zone.Identifier stream on Windows', async () => {
    const writeFile = vi.fn().mockResolvedValue(undefined);
    expect(await markDownloaded('C:\\d\\f.txt', { platform: 'win32', writeFile })).toBe('set');
    expect(writeFile).toHaveBeenCalledWith('C:\\d\\f.txt:Zone.Identifier', '[ZoneTransfer]\r\nZoneId=3\r\n');
  });

  it('reports failure instead of throwing, and unsupported elsewhere', async () => {
    const boom = () => Promise.reject(new Error('no'));
    expect(await markDownloaded('/f', { platform: 'darwin', execFile: boom })).toBe('failed');
    expect(await markDownloaded('C:\\f', { platform: 'win32', writeFile: boom })).toBe('failed');
    expect(await markDownloaded('/f', { platform: 'linux' })).toBe('unsupported');
  });

  it.runIf(process.platform === 'darwin')('quarantines a real file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cursor-mcp-xattr-'));
    try {
      const file = join(dir, 'f.txt');
      await writeFile(file, 'x');
      expect(await markDownloaded(file)).toBe('set');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('secretPathReason', () => {
  it.each([
    '/Users/a/.ssh/config',
    '/home/a/.GNUPG/pubring.kbx',
    '/home/a/.aws/credentials',
    '/home/a/.config/gcloud/creds.db',
    '/home/a/.config/gh/hosts.yml',
    '/Users/a/Library/Keychains/login.keychain-db',
    '/backup/copy/.kube/config',
    'C:\\Users\\a\\.ssh\\id_rsa',
    '/p/secrets/db.yaml', '/p/config/secret/token', '/home/a/.secrets/x',
  ])('refuses a file under a secret directory: %s', path => {
    expect(secretPathReason(path, '/home/a')).toBe('secret_directory');
  });

  it.each([
    '/p/.netrc', '/p/.npmrc', '/p/.pypirc', '/p/.git-credentials', '/p/.env', '/p/.env.local', '/p/.ENV.production',
    '/p/server.pem', '/p/tls.KEY', '/p/a.p12', '/p/a.pfx', '/p/id_rsa', '/p/id_dsa', '/p/id_ecdsa', '/p/id_ed25519',
    '/p/gcp-credentials.json', '/p/service-account-prod.json', 'C:\\p\\.env', '/p/config/secrets.yaml', '/p/secrets.json', '/p/config/secrets.ACME\\alice.yaml',
  ])('refuses a secret file: %s', path => {
    expect(secretPathReason(path, '/home/a')).toBe('secret_file');
  });

  it.each([
    '/p/.env.example', '/p/.env.sample', '/p/.env.template', '/p/id_ed25519.pub', '/p/notes.txt',
    '/p/ssh-notes/readme.md', '/p/my.ssh/x', '/p/environment.ts', '/p/credentials.txt', '/p/keys/public.pub',
    '/p/.config/other/x', '/p/Library/Documents/x', '/p/secretary/notes.md', '/p/docs/secrets-guide.md', 'C:\\work\\credentials-migration\\fixtures\\sample.json',
  ])('allows an ordinary path: %s', path => {
    expect(secretPathReason(path, '/home/a')).toBeUndefined();
  });
});
