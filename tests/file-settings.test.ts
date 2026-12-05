import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PolicySchema, resolveUploadRoot } from '../src/config.js';
import { resolveFileSettings } from '../src/file-settings.js';

let base: string;
let home: string;
let project: string;
beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'cursor-mcp-files-')));
  home = join(base, 'home');
  project = join(base, 'project');
  await mkdir(project, { recursive: true });
  await mkdir(join(home, 'Downloads'), { recursive: true });
});
afterEach(() => rm(base, { recursive: true, force: true }));

const policy = (files: object = {}, extra: object = {}) =>
  PolicySchema.parse({ vm: { targets: 'profile', files: { enabled: true, ...files } }, ...extra });
const resolve = (p: ReturnType<typeof policy>, env: NodeJS.ProcessEnv = {}) =>
  resolveFileSettings(p, { platform: 'linux', env, home, cwd: project });

describe('resolveFileSettings', () => {
  it('fills every default from the OS Downloads folder and the trusted folder', async () => {
    const downloads = join(home, 'Downloads');
    expect(await resolve(policy())).toEqual({
      downloadDir: downloads,
      downloadRoots: [downloads],
      uploadRoots: [downloads, project],
      remoteDir: undefined,
      maxFileBytes: 1024 * 1024,
      onCollision: 'rename',
      quarantine: true,
      timeoutMs: 10 * 60_000, maxFolderFiles: 1000, maxFolderBytes: 64 * 1024 * 1024,
    });
  });

  it('works without a vm block', async () => {
    const settings = await resolve(PolicySchema.parse({}));
    expect(settings.downloadDir).toBe(join(home, 'Downloads'));
    expect(settings.maxFileBytes).toBe(1024 * 1024);
  });

  it('includes the export root in the default download roots', async () => {
    const downloads = join(home, 'Downloads');
    const fromPolicy = await resolve(policy({}, { exportRoot: '/exports' }));
    expect(fromPolicy.downloadRoots).toEqual([downloads, '/exports']);
    const fromEnv = await resolve(policy(), { CURSOR_MCP_EXPORT_ROOT: '/env-exports' });
    expect(fromEnv.downloadRoots).toEqual([downloads, '/env-exports']);
  });

  it('drops folders that cannot be found and does not count the home folder as trusted', async () => {
    await rm(join(home, 'Downloads'), { recursive: true });
    const settings = await resolveFileSettings(policy(), { platform: 'linux', env: {}, home, cwd: home });
    expect(settings.downloadDir).toBeUndefined();
    expect(settings.downloadRoots).toEqual([]);
    expect(settings.uploadRoots).toEqual([]);
  });

  it('lets policy values replace the defaults', async () => {
    const settings = await resolve(policy({
      downloadDir: '/dl', downloadRoots: ['/a', '/b'], uploadRoots: ['/up'], remoteDir: '/work',
      maxFileBytes: 5000, onCollision: 'fail', quarantine: false, timeoutMinutes: 3,
    }));
    expect(settings).toEqual({
      downloadDir: '/dl', downloadRoots: ['/dl', '/a', '/b'], uploadRoots: ['/up'], remoteDir: '/work',
      maxFileBytes: 5000, onCollision: 'fail', quarantine: false, timeoutMs: 180_000, maxFolderFiles: 1000, maxFolderBytes: 64 * 1024 * 1024,
    });
  });

  it('always allows inputRoot for uploads, with or without an explicit list', async () => {
    expect((await resolve(policy({ inputRoot: '/in' }))).uploadRoots).toEqual([join(home, 'Downloads'), project, '/in']);
    expect((await resolve(policy({ inputRoot: '/in', uploadRoots: ['/up'] }))).uploadRoots).toEqual(['/up', '/in']);
  });

  it('always allows an absolute CURSOR_MCP_UPLOAD_ROOT for uploads and ignores a relative one', async () => {
    const env = { CURSOR_MCP_UPLOAD_ROOT: '/stage' };
    expect((await resolve(policy(), env)).uploadRoots).toEqual([join(home, 'Downloads'), project, '/stage']);
    expect((await resolve(policy({ uploadRoots: ['/up'] }), env)).uploadRoots).toEqual(['/up', '/stage']);
    expect((await resolve(policy(), { CURSOR_MCP_UPLOAD_ROOT: 'stage' })).uploadRoots).toEqual([join(home, 'Downloads'), project]);
  });

  it('keeps the upload root exactly as given and needs a drive or share on Windows', () => {
    expect(resolveUploadRoot({ CURSOR_MCP_UPLOAD_ROOT: '/stage ' }, 'linux')).toBe('/stage ');
    expect(resolveUploadRoot({ CURSOR_MCP_UPLOAD_ROOT: '\\kit' }, 'win32')).toBeUndefined();
    expect(resolveUploadRoot({ CURSOR_MCP_UPLOAD_ROOT: 'C:\\kit' }, 'win32')).toBe('C:\\kit');
    expect(resolveUploadRoot({ CURSOR_MCP_UPLOAD_ROOT: '\\\\host\\share\\kit' }, 'win32')).toBe('\\\\host\\share\\kit');
    expect(resolveUploadRoot({ CURSOR_MCP_UPLOAD_ROOT: '//host/share/kit' }, 'win32')).toBe('//host/share/kit');
    expect(resolveUploadRoot({ CURSOR_MCP_UPLOAD_ROOT: '\\\\kit' }, 'win32')).toBeUndefined();
    expect(resolveUploadRoot({ CURSOR_MCP_UPLOAD_ROOT: '\\\\host\\' }, 'win32')).toBeUndefined();
  });

  it('always allows downloadDir for downloads and removes duplicates', async () => {
    const settings = await resolve(policy({ downloadDir: '/dl', downloadRoots: ['/a', '/dl', '/a'], uploadRoots: ['/up', '/up'] }));
    expect(settings.downloadRoots).toEqual(['/dl', '/a']);
    expect(settings.uploadRoots).toEqual(['/up']);
  });
});
