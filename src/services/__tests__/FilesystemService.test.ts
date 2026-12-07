import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
/**
 * Tests for FilesystemService
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import * as crypto from 'crypto';
import { createDelta } from 'fossil-delta';
import { FilesystemService } from '../FilesystemService.js';
import { ErrorCode } from '../../types.js';

describe('FilesystemService', () => {
  let service: FilesystemService;
  let testRoot: string;
  let mockSocket: any;

  beforeEach(async () => {
    // Create temporary test directory
    testRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'fs-test-'));

    service = new FilesystemService(testRoot, {
      maxFileSize: '10MB',
      watchIgnorePatterns: ['.git', 'node_modules'],
    });

    mockSocket = {
      id: 'test-socket',
      data: { uid: 'test-user', deviceId: 'test-device' },
      emit: vi.fn(),
      on: vi.fn(),
      off: vi.fn(),
      broadcast: {
        emit: vi.fn(),
      },
    };
  });

  afterEach(async () => {
    // Clean up test directory
    try {
      await fs.rm(testRoot, { recursive: true, force: true });
    } catch {}
  });

  describe('Path Validation & Security', () => {
    it('should accept valid relative paths', async () => {
      await fs.writeFile(path.join(testRoot, 'test.txt'), 'content');

      const result = await service.handle('exists', { path: '/test.txt' }, mockSocket);

      expect(result.exists).toBe(true);
    });

    it('should prevent directory traversal attacks', async () => {
      await expect(
        service.handle('exists', { path: '../../etc/passwd' }, mockSocket)
      ).rejects.toMatchObject({
        code: ErrorCode.INVALID_PATH,
        message: expect.stringContaining('directory traversal'),
      });
    });

    it('opens, saves and lists names that contain dots, like catch-all routes', async () => {
      await fs.mkdir(path.join(testRoot, 'app', '[...slug]'), { recursive: true });
      await fs.writeFile(path.join(testRoot, 'app', '[...slug]', 'page.tsx'), 'page');
      await fs.writeFile(path.join(testRoot, 'notes..md'), 'notes');

      expect((await service.handle('readFile', { path: '/app/[...slug]/page.tsx' }, mockSocket)).contents).toBe('page');
      await service.handle('write', { path: '/app/[...slug]/page.tsx', contents: 'edited' }, mockSocket);
      expect(await fs.readFile(path.join(testRoot, 'app', '[...slug]', 'page.tsx'), 'utf8')).toBe('edited');
      expect((await service.handle('readdir', { path: '/app/[...slug]' }, mockSocket)).entries).toEqual(['page.tsx']);
      expect((await service.handle('readFile', { path: '/notes..md' }, mockSocket)).contents).toBe('notes');
      expect(await service.handle('bulkExists', { path: '/', paths: ['app/[...slug]/page.tsx', 'notes..md'] }, mockSocket)).toEqual([1, 1]);
    });

    it('should prevent access outside root directory', async () => {
      // The path validation happens during normalization
      // When path escapes root, it gets clamped to root, so file won't exist
      const result = await service.handle(
        'exists',
        { path: '/../../../../etc/passwd' },
        mockSocket
      );

      // Should not find /etc/passwd since it's outside the test root
      expect(result.exists).toBe(false);
    });

    it('should reject symlinks into a sibling directory that shares the root name as a prefix', async () => {
      // e.g. root /tmp/fs-test-abc and /tmp/fs-test-abc-other
      const sibling = `${testRoot}-other`;
      await fs.mkdir(sibling);
      try {
        await fs.writeFile(path.join(sibling, 'secret.txt'), 'secret');
        // A junction on Windows, which needs no admin rights (a plain symlink elsewhere)
        await fs.symlink(sibling, path.join(testRoot, 'link'), 'junction');

        await expect(
          service.handle('readFile', { path: '/link/secret.txt' }, mockSocket)
        ).rejects.toMatchObject({
          code: ErrorCode.INVALID_PATH,
          message: expect.stringContaining('outside root'),
        });
      } finally {
        await fs.rm(sibling, { recursive: true, force: true });
      }
    });

    it('should normalize paths correctly', async () => {
      await fs.writeFile(path.join(testRoot, 'test.txt'), 'content');

      const result = await service.handle('exists', { path: '//test.txt' }, mockSocket);

      expect(result.exists).toBe(true);
    });

    it('should strip query strings from paths (cache-busters)', async () => {
      await fs.writeFile(path.join(testRoot, 'logo.png'), 'data');

      const result = await service.handle(
        'exists',
        { path: '/logo.png?b=1775829760178' },
        mockSocket
      );

      expect(result.exists).toBe(true);
    });

    it('should strip URL fragments from paths', async () => {
      await fs.writeFile(path.join(testRoot, 'page.html'), '<html/>');

      const result = await service.handle(
        'exists',
        { path: '/page.html#section' },
        mockSocket
      );

      expect(result.exists).toBe(true);
    });

    it('reads a file whose name has "#" in it, and falls back past "?" or "#" only for reads', async () => {
      await fs.writeFile(path.join(testRoot, 'C'), 'other file');
      await fs.writeFile(path.join(testRoot, 'C#.md'), 'sharp');
      await fs.writeFile(path.join(testRoot, 'page.html'), '<html/>');

      const sharp = await service.handle('readFile', { path: '/C#.md' }, mockSocket);
      expect(sharp.contents).toBe('sharp');
      const page = await service.handle('readFile', { path: '/page.html?v=2' }, mockSocket);
      expect(page.contents).toBe('<html/>');
      const stat = await service.handle('stat', { path: '/page.html#top' }, mockSocket);
      expect(stat.size).toBe(7);
    });

    it('never cuts "#" off a path it writes, moves or deletes', async () => {
      await fs.mkdir(path.join(testRoot, 'src'));
      await fs.writeFile(path.join(testRoot, 'src', 'keep.ts'), 'code');
      await fs.writeFile(path.join(testRoot, 'src#backup'), 'old copy');
      await fs.writeFile(path.join(testRoot, '#notes.txt#'), 'autosave');
      await fs.writeFile(path.join(testRoot, 'a'), 'unrelated');

      await service.handle('remove', { path: '/src#backup' }, mockSocket);
      await service.handle('remove', { path: '/#notes.txt#' }, mockSocket);
      await service.handle('write', { path: '/a#1.txt', contents: 'new' }, mockSocket);
      await service.handle('mv', { src: '/a#1.txt', target: '/b#2.txt' }, mockSocket);
      // Gone already: removing it again must not remove "src"
      await service.handle('remove', { path: '/src#backup' }, mockSocket);

      expect((await fs.readdir(testRoot)).sort()).toEqual(['a', 'b#2.txt', 'src']);
      expect(await fs.readFile(path.join(testRoot, 'src', 'keep.ts'), 'utf8')).toBe('code');
      expect(await fs.readFile(path.join(testRoot, 'a'), 'utf8')).toBe('unrelated');
      expect(await fs.readFile(path.join(testRoot, 'b#2.txt'), 'utf8')).toBe('new');
    });
  });

  describe('File Operations - exists', () => {
    it('should return true for existing file', async () => {
      await fs.writeFile(path.join(testRoot, 'exists.txt'), 'content');

      const result = await service.handle('exists', { path: '/exists.txt' }, mockSocket);

      expect(result).toEqual({ exists: true });
    });

    it('should return false for non-existing file', async () => {
      const result = await service.handle('exists', { path: '/missing.txt' }, mockSocket);

      expect(result).toEqual({ exists: false });
    });

    it('should return true for existing directory', async () => {
      await fs.mkdir(path.join(testRoot, 'testdir'));

      const result = await service.handle('exists', { path: '/testdir' }, mockSocket);

      expect(result).toEqual({ exists: true });
    });
  });

  describe('File Operations - readFile', () => {
    it('should read text file with UTF-8 encoding', async () => {
      const content = 'Hello, World! 你好';
      await fs.writeFile(path.join(testRoot, 'hello.txt'), content, 'utf8');

      const result = await service.handle(
        'readFile',
        { path: '/hello.txt', encoding: 'utf8' },
        mockSocket
      );

      expect(result.contents).toBe(content);
      expect(result.encoding).toBe('utf8');
      expect(result.sha256).toBeTruthy();
      expect(result.size).toBe(Buffer.from(content, 'utf8').length);
    });

    it('should compute correct SHA256 hash', async () => {
      const content = 'test content';
      await fs.writeFile(path.join(testRoot, 'test.txt'), content);

      const result = await service.handle(
        'readFile',
        { path: '/test.txt' },
        mockSocket
      );

      const expectedHash = crypto.createHash('sha256').update(content).digest('hex');
      expect(result.sha256).toBe(expectedHash);
    });

    it('should default to UTF-8 encoding', async () => {
      await fs.writeFile(path.join(testRoot, 'default.txt'), 'content');

      const result = await service.handle(
        'readFile',
        { path: '/default.txt' },
        mockSocket
      );

      expect(result.encoding).toBe('utf8');
    });

    it('should handle binary files', async () => {
      const buffer = Buffer.from([0x00, 0x01, 0x02, 0xFF]);
      await fs.writeFile(path.join(testRoot, 'binary.dat'), buffer);

      const result = await service.handle(
        'readFile',
        { path: '/binary.dat', encoding: 'binary', requestId: 123 },
        mockSocket
      );

      expect(result.encoding).toBe('binary');
      expect(result.sha256).toBeTruthy();
      expect(result.buffer).toBeInstanceOf(Buffer);
      expect(result.buffer).toEqual(buffer);
    });

    it('should throw error for non-existing file', async () => {
      await expect(
        service.handle('readFile', { path: '/missing.txt' }, mockSocket)
      ).rejects.toMatchObject({
        code: ErrorCode.FILE_NOT_FOUND,
      });
    });

    it('should reject files exceeding size limit', async () => {
      // Create a large file (11MB, exceeds 10MB limit)
      const largeContent = 'x'.repeat(11 * 1024 * 1024);
      await fs.writeFile(path.join(testRoot, 'large.txt'), largeContent);

      await expect(
        service.handle('readFile', { path: '/large.txt' }, mockSocket)
      ).rejects.toMatchObject({
        code: ErrorCode.FILE_TOO_LARGE,
        message: expect.stringContaining('too large'),
      });
    });
  });

  // Junctions on Windows, which need no admin rights (plain symlinks elsewhere)
  describe('Links leading outside the root', () => {
    let outside: string;

    beforeEach(async () => {
      outside = `${testRoot}-outside`;
      await fs.mkdir(outside);
      await fs.writeFile(path.join(outside, 'secret.txt'), 'secret');
      await fs.symlink(outside, path.join(testRoot, 'link'), 'junction');
      await fs.writeFile(path.join(testRoot, 'inside.txt'), 'inside');
    });

    afterEach(async () => {
      await fs.rm(outside, { recursive: true, force: true });
    });

    it('refuses to create files and folders or move and copy through the link', async () => {
      const calls: Array<[string, any]> = [
        ['write', { path: '/link/new.txt', contents: 'x' }],
        ['mkdir', { path: '/link/a' }],
        ['mkdirp', { path: '/link/a/b' }],
        ['mv', { src: '/inside.txt', target: '/link/moved.txt' }],
        ['copy', { oldpath: '/inside.txt', path: '/link/copied.txt' }],
      ];
      for (const [method, params] of calls) {
        await expect(service.handle(method, params, mockSocket)).rejects.toMatchObject({
          code: ErrorCode.INVALID_PATH,
          message: expect.stringContaining('followLinksOutsideRoot'),
        });
      }
      expect(await fs.readdir(outside)).toEqual(['secret.txt']);
      expect(await fs.readFile(path.join(testRoot, 'inside.txt'), 'utf8')).toBe('inside');
    });

    it('refuses to create anything through a dangling link to a folder outside', async () => {
      const gone = `${testRoot}-gone`;
      await fs.mkdir(gone);
      await fs.symlink(gone, path.join(testRoot, 'dangling'), 'junction');
      await fs.rmdir(gone);

      await expect(
        service.handle('mkdirp', { path: '/dangling/sub' }, mockSocket)
      ).rejects.toMatchObject({ code: ErrorCode.INVALID_PATH });
      await expect(fs.stat(gone)).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('lists the link but not what is in it, and finds nothing through it', async () => {
      const listed = await service.handle('readdirDeep', { path: '/' }, mockSocket);
      expect(listed.sort()).toEqual(['inside.txt', 'link']);

      const found = await service.handle('bulkExists', { path: '/', paths: ['link/secret.txt', 'inside.txt'] }, mockSocket);
      expect(found).toEqual([0, 1]);
    });

    it('removes, renames and trashes the link itself, and leaves what it points to', async () => {
      expect(await service.handle('mv', { src: '/link', target: '/renamed' }, mockSocket)).toBe('folder');
      expect((await fs.lstat(path.join(testRoot, 'renamed'))).isSymbolicLink()).toBe(true);
      await expect(fs.lstat(path.join(testRoot, 'link'))).rejects.toMatchObject({ code: 'ENOENT' });

      await service.handle('mv', { src: '/renamed', target: '/.spck-editor/.trash/renamed~1', opts: { deletion: true } }, mockSocket);
      expect((await fs.lstat(path.join(testRoot, '.spck-editor', '.trash', 'renamed~1'))).isSymbolicLink()).toBe(true);

      await service.handle('remove', { path: '/.spck-editor/.trash/renamed~1' }, mockSocket);
      await expect(fs.lstat(path.join(testRoot, '.spck-editor', '.trash', 'renamed~1'))).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await fs.readdir(outside)).toEqual(['secret.txt']);
      expect(await fs.readFile(path.join(outside, 'secret.txt'), 'utf8')).toBe('secret');
    });

    it('refuses to copy a folder holding the link', async () => {
      await fs.mkdir(path.join(testRoot, 'folder'));
      await fs.symlink(outside, path.join(testRoot, 'folder', 'link'), 'junction');

      await expect(
        service.handle('copy', { oldpath: '/folder', path: '/folder-copy' }, mockSocket)
      ).rejects.toMatchObject({ code: ErrorCode.INVALID_PATH });
    });

    it('still follows links that stay inside the root', async () => {
      await fs.mkdir(path.join(testRoot, 'sub'));
      await fs.symlink(path.join(testRoot, 'sub'), path.join(testRoot, 'inner'), 'junction');

      await service.handle('write', { path: '/inner/new.txt', contents: 'x' }, mockSocket);
      await service.handle('mkdirp', { path: '/inner/a/b' }, mockSocket);

      expect((await fs.readdir(path.join(testRoot, 'sub'))).sort()).toEqual(['a', 'new.txt']);
    });

    describe('with filesystem.followLinksOutsideRoot', () => {
      beforeEach(() => {
        service = new FilesystemService(testRoot, {
          maxFileSize: '10MB',
          watchIgnorePatterns: [],
          followLinksOutsideRoot: true,
        });
      });

      it('reads, writes and moves through the link', async () => {
        const read = await service.handle('readFile', { path: '/link/secret.txt' }, mockSocket);
        expect(read.contents).toBe('secret');

        await service.handle('write', { path: '/link/new.txt', contents: 'x' }, mockSocket);
        await service.handle('mkdirp', { path: '/link/a/b' }, mockSocket);
        await service.handle('mv', { src: '/inside.txt', target: '/link/moved.txt' }, mockSocket);

        expect((await fs.readdir(outside)).sort()).toEqual(['a', 'moved.txt', 'new.txt', 'secret.txt']);
      });

      it('lists what is in the link under its path in the project', async () => {
        const listed = await service.handle('readdirDeep', { path: '/link' }, mockSocket);
        expect(listed).toEqual(['link/secret.txt']);

        const found = await service.handle('bulkExists', { path: '/', paths: ['link/secret.txt'] }, mockSocket);
        expect(found).toEqual([1]);
      });

      it('removes the link itself, not what it points to', async () => {
        await service.handle('remove', { path: '/link' }, mockSocket);

        await expect(fs.lstat(path.join(testRoot, 'link'))).rejects.toMatchObject({ code: 'ENOENT' });
        expect(await fs.readdir(outside)).toEqual(['secret.txt']);
      });
    });
  });

  // Deleting and renaming act on the name in its folder. A link to a folder
  // is a junction on Windows, which needs no admin rights; links to files do
  describe('Deleting and renaming links', () => {
    let shared: string;
    let link: string;

    beforeEach(async () => {
      shared = path.join(testRoot, 'packages', 'shared');
      link = path.join(testRoot, 'node_modules', '@org', 'shared');
      await fs.mkdir(shared, { recursive: true });
      await fs.writeFile(path.join(shared, 'index.js'), 'export const x = 1\n');
      await fs.mkdir(path.dirname(link), { recursive: true });
      await fs.symlink(shared, link, 'junction');
      await fs.writeFile(path.join(testRoot, 'real.txt'), 'real');
    });

    const isLink = async (target: string) => (await fs.lstat(target)).isSymbolicLink();
    const sharedIsWhole = async () => {
      expect(await fs.readFile(path.join(shared, 'index.js'), 'utf8')).toBe('export const x = 1\n');
    };

    it('removes a link to a folder and leaves the folder', async () => {
      expect(await service.handle('remove', { path: '/node_modules/@org/shared' }, mockSocket)).toEqual({ success: true });

      await expect(fs.lstat(link)).rejects.toMatchObject({ code: 'ENOENT' });
      await sharedIsWhole();
    });

    it('removes a link to a folder with rmdir and leaves the folder, empty or not', async () => {
      await fs.mkdir(path.join(testRoot, 'empty'));
      await fs.symlink(path.join(testRoot, 'empty'), path.join(testRoot, 'empty-link'), 'junction');

      await service.handle('rmdir', { path: '/empty-link' }, mockSocket);
      await service.handle('rmdir', { path: '/node_modules/@org/shared' }, mockSocket);

      await expect(fs.lstat(path.join(testRoot, 'empty-link'))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.lstat(link)).rejects.toMatchObject({ code: 'ENOENT' });
      expect((await fs.stat(path.join(testRoot, 'empty'))).isDirectory()).toBe(true);
      await sharedIsWhole();
    });

    it('moves the link to the trash and back, not the folder', async () => {
      const trashed = '/.spck-editor/.trash/node_modules/@org/shared~1';
      const moved = await service.handle('mv', {
        src: '/node_modules/@org/shared', target: trashed, opts: { deletion: true },
      }, mockSocket);

      expect(moved).toBe('folder');
      await expect(fs.lstat(link)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await isLink(path.join(testRoot, trashed))).toBe(true);
      await sharedIsWhole();

      await service.handle('mv', { src: trashed, target: '/node_modules/@org/shared' }, mockSocket);
      expect(await isLink(link)).toBe(true);
      expect((await service.handle('readFile', { path: '/node_modules/@org/shared/index.js' }, mockSocket)).contents)
        .toBe('export const x = 1\n');
    });

    it('renames a link to a folder', async () => {
      await service.handle('mv', { src: '/node_modules/@org/shared', target: '/node_modules/@org/common' }, mockSocket);

      await expect(fs.lstat(link)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await isLink(path.join(testRoot, 'node_modules', '@org', 'common'))).toBe(true);
      await sharedIsWhole();
    });

    it('removes and renames a link whose folder is gone', async () => {
      const gone = path.join(testRoot, 'gone');
      await fs.mkdir(gone);
      await fs.symlink(gone, path.join(testRoot, 'dangling'), 'junction');
      await fs.rmdir(gone);

      expect(await service.handle('mv', { src: '/dangling', target: '/dangling2' }, mockSocket)).toBe('file');
      expect(await isLink(path.join(testRoot, 'dangling2'))).toBe(true);
      // The name is taken though it leads nowhere
      await expect(
        service.handle('mv', { src: '/real.txt', target: '/dangling2' }, mockSocket)
      ).rejects.toMatchObject({ code: ErrorCode.INVALID_PATH, message: expect.stringContaining('already exists') });

      await service.handle('remove', { path: '/dangling2' }, mockSocket);
      await expect(fs.lstat(path.join(testRoot, 'dangling2'))).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await fs.readFile(path.join(testRoot, 'real.txt'), 'utf8')).toBe('real');
    });

    it('still describes what the link points to with lstat, as the editor tells folders from files by it', async () => {
      const stats = await service.handle('lstat', { path: '/node_modules/@org/shared' }, mockSocket);

      expect(stats.mode & 0o170000).toBe(0o040000);
    });

    describe.skipIf(process.platform === 'win32')('to files', () => {
      beforeEach(async () => {
        await fs.symlink('real.txt', path.join(testRoot, 'link.txt'));
      });

      it('removes the link and leaves the file', async () => {
        await service.handle('remove', { path: '/link.txt' }, mockSocket);

        await expect(fs.lstat(path.join(testRoot, 'link.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
        expect(await fs.readFile(path.join(testRoot, 'real.txt'), 'utf8')).toBe('real');
      });

      it('renames the link and leaves the file', async () => {
        expect(await service.handle('mv', { src: '/link.txt', target: '/renamed.txt' }, mockSocket)).toBe('file');

        await expect(fs.lstat(path.join(testRoot, 'link.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
        expect(await isLink(path.join(testRoot, 'renamed.txt'))).toBe(true);
        expect(await fs.readFile(path.join(testRoot, 'real.txt'), 'utf8')).toBe('real');
        expect(await isLink(path.join(testRoot, 'real.txt'))).toBe(false);
      });

      it('replaces the link, not the file, when something is moved onto it', async () => {
        await fs.writeFile(path.join(testRoot, 'other.txt'), 'other');

        await expect(
          service.handle('mv', { src: '/other.txt', target: '/link.txt' }, mockSocket)
        ).rejects.toMatchObject({ code: ErrorCode.INVALID_PATH, message: expect.stringContaining('already exists') });

        await service.handle('mv', { src: '/other.txt', target: '/link.txt', opts: { overwrite: true } }, mockSocket);
        expect(await isLink(path.join(testRoot, 'link.txt'))).toBe(false);
        expect(await fs.readFile(path.join(testRoot, 'link.txt'), 'utf8')).toBe('other');
        expect(await fs.readFile(path.join(testRoot, 'real.txt'), 'utf8')).toBe('real');
      });

      it('still reads and writes the file through the link', async () => {
        expect((await service.handle('readFile', { path: '/link.txt' }, mockSocket)).contents).toBe('real');

        await service.handle('write', { path: '/link.txt', contents: 'edited' }, mockSocket);
        expect(await fs.readFile(path.join(testRoot, 'real.txt'), 'utf8')).toBe('edited');
        expect(await isLink(path.join(testRoot, 'link.txt'))).toBe(true);
      });
    });
  });

  describe('The root itself', () => {
    const ROOT_PATHS = ['/', '', '.', '/.', './', '/..', '/src/..', undefined];

    beforeEach(async () => {
      await fs.mkdir(path.join(testRoot, 'src'));
      await fs.writeFile(path.join(testRoot, 'src', 'index.js'), 'x');
      await fs.writeFile(path.join(testRoot, 'a.txt'), 'a');
    });

    const rootIsWhole = async () => {
      expect((await fs.readdir(testRoot)).sort()).toEqual(['a.txt', 'src']);
      expect(await fs.readFile(path.join(testRoot, 'src', 'index.js'), 'utf8')).toBe('x');
    };

    it.each(ROOT_PATHS)('is never removed (%j)', async (rootPath) => {
      for (const method of ['remove', 'rmdir']) {
        await expect(service.handle(method, { path: rootPath }, mockSocket)).rejects.toMatchObject({
          code: ErrorCode.INVALID_PATH,
          message: expect.stringContaining('root directory'),
        });
      }
      await rootIsWhole();
    });

    it.each(ROOT_PATHS.filter(rootPath => rootPath !== undefined))('is never moved or replaced (%j)', async (rootPath) => {
      const calls = [
        { src: rootPath, target: '/moved' },
        { src: rootPath, target: '/.spck-editor/.trash/root~1', opts: { deletion: true } },
        { src: '/a.txt', target: rootPath, opts: { overwrite: true } },
        { src: '/src', target: rootPath, opts: { overwrite: true } },
      ];
      for (const params of calls) {
        await expect(service.handle('mv', params, mockSocket)).rejects.toMatchObject({
          code: ErrorCode.INVALID_PATH,
          message: expect.stringContaining('root directory'),
        });
      }
      await rootIsWhole();
    });

    it('refuses a path above it', async () => {
      for (const method of ['remove', 'rmdir']) {
        await expect(service.handle(method, { path: '../' + path.basename(testRoot) }, mockSocket)).rejects.toMatchObject({
          code: ErrorCode.INVALID_PATH,
          message: expect.stringContaining('directory traversal'),
        });
      }
      await rootIsWhole();
    });

    it('is still listed and read', async () => {
      expect((await service.handle('readdir', { path: '/' }, mockSocket)).entries.sort()).toEqual(['a.txt', 'src']);
      expect((await service.handle('exists', { path: '/' }, mockSocket)).exists).toBe(true);
      expect((await service.handle('lstat', { path: '/' }, mockSocket)).mode & 0o170000).toBe(0o040000);
      expect((await service.handle('readdirDeep', { path: '/' }, mockSocket)).sort()).toEqual(['a.txt', 'src', 'src/index.js']);
    });

    it('lets a link to it go as a link', async () => {
      await fs.symlink(testRoot, path.join(testRoot, 'self'), 'junction');

      await service.handle('remove', { path: '/self' }, mockSocket);

      await expect(fs.lstat(path.join(testRoot, 'self'))).rejects.toMatchObject({ code: 'ENOENT' });
      await rootIsWhole();
    });
  });

  describe('File Operations - writeFile', () => {
    it('should write text file', async () => {
      const content = 'test content';

      const result = await service.handle(
        'write',
        { path: '/new.txt', contents: content },
        mockSocket
      );

      expect(result.success).toBe(true);
      expect(result.sha256).toBeTruthy();

      const written = await fs.readFile(path.join(testRoot, 'new.txt'), 'utf8');
      expect(written).toBe(content);
    });

    it('should overwrite existing file', async () => {
      await fs.writeFile(path.join(testRoot, 'overwrite.txt'), 'old content');

      await service.handle(
        'write',
        { path: '/overwrite.txt', contents: 'new content' },
        mockSocket
      );

      const content = await fs.readFile(path.join(testRoot, 'overwrite.txt'), 'utf8');
      expect(content).toBe('new content');
    });

    it('should detect write conflicts with expectedHash', async () => {
      await fs.writeFile(path.join(testRoot, 'conflict.txt'), 'original');

      const wrongHash = 'wrong-hash-value';

      await expect(
        service.handle(
          'write',
          {
            path: '/conflict.txt',
            contents: 'modified',
            expectedHash: wrongHash,
          },
          mockSocket
        )
      ).rejects.toMatchObject({
        code: ErrorCode.WRITE_CONFLICT,
        message: expect.stringContaining('modified on server'),
      });
    });

    it('should allow write when expectedHash matches', async () => {
      const original = 'original content';
      await fs.writeFile(path.join(testRoot, 'match.txt'), original);

      const correctHash = crypto.createHash('sha256').update(original).digest('hex');

      const result = await service.handle(
        'write',
        {
          path: '/match.txt',
          contents: 'new content',
          expectedHash: correctHash,
        },
        mockSocket
      );

      expect(result.success).toBe(true);
    });

    it('should write binary file via writeBinary (Buffer, single chunk)', async () => {
      const bytes = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]); // PNG header

      const result = await service.handle(
        'writeBinary',
        { path: '/image.png', uploadId: 'upload-1', chunk: 0, totalChunks: 1, data: bytes },
        mockSocket
      );

      expect(result.success).toBe(true);
      expect(result.sha256).toBeTruthy();

      const written = await fs.readFile(path.join(testRoot, 'image.png'));
      expect(written).toEqual(bytes);
    });

    // The editor sends a large file as writeBinaryChunk calls, then a writeBinary naming their chunkId
    describe('chunked uploads', () => {
      // A connection whose closing can be told
      const connection = (id: string) => {
        const listeners: Array<() => void> = [];
        return {
          ...mockSocket,
          id,
          on: vi.fn((event: string, listener: () => void) => {
            if (event === 'disconnect') listeners.push(listener);
          }),
          close: () => listeners.forEach((listener) => listener()),
        };
      };
      const chunk = (socket: any, chunkId: string, index: number, total: number, data: Buffer) =>
        service.handle('writeBinaryChunk', { chunkId, index, total, data }, socket);
      const finish = (socket: any, chunkId: string, name: string) =>
        service.handle('writeBinary', { path: `/${name}`, chunkId }, socket);
      const held = () => (service as any).uploadBytes as number;

      afterEach(() => {
        vi.useRealTimers();
      });

      it('writes the chunks of an upload as one file, and holds nothing after', async () => {
        const socket = connection('c1');
        await chunk(socket, 'u1', 1, 3, Buffer.from('bb'));
        await chunk(socket, 'u1', 0, 3, Buffer.from('aa'));
        await chunk(socket, 'u1', 2, 3, Buffer.from('c'));
        expect(held()).toBe(5);
        await finish(socket, 'u1', 'joined.bin');
        expect(await fs.readFile(path.join(testRoot, 'joined.bin'), 'utf8')).toBe('aabbc');
        expect(held()).toBe(0);
      });

      it('refuses an upload past the largest file allowed, and drops what it held', async () => {
        service = new FilesystemService(testRoot, { maxFileSize: '1KB' });
        const socket = connection('c1');
        await chunk(socket, 'big', 0, 3, Buffer.alloc(600));
        await expect(chunk(socket, 'big', 1, 3, Buffer.alloc(600))).rejects.toMatchObject({
          code: ErrorCode.FILE_TOO_LARGE,
          message: expect.stringContaining('1KB'),
        });
        expect(held()).toBe(0);
        await expect(finish(socket, 'big', 'big.bin')).rejects.toMatchObject({ code: ErrorCode.INVALID_REQUEST });
        expect(await fs.readdir(testRoot)).toEqual([]);
      });

      it('refuses chunks past what all uploads together may hold', async () => {
        service = new FilesystemService(testRoot, { maxFileSize: '1KB' });
        (service as any).uploadTotalLimit = () => 1500;
        const socket = connection('c1');
        await chunk(socket, 'a', 0, 2, Buffer.alloc(1000));
        await expect(chunk(socket, 'b', 0, 2, Buffer.alloc(1000))).rejects.toMatchObject({
          code: ErrorCode.FILE_TOO_LARGE,
          message: expect.stringContaining('Too many uploads at once'),
        });
        // The first upload goes on
        await chunk(socket, 'a', 1, 2, Buffer.alloc(10));
        await finish(socket, 'a', 'a.bin');
        expect((await fs.stat(path.join(testRoot, 'a.bin'))).size).toBe(1010);
        expect(held()).toBe(0);
      });

      it('drops an upload whose chunks stop coming', async () => {
        vi.useFakeTimers();
        const socket = connection('c1');
        await chunk(socket, 'slow', 0, 2, Buffer.from('aa'));
        vi.advanceTimersByTime(FilesystemService.UPLOAD_IDLE_MS - 1000);
        // A chunk keeps it alive
        await chunk(socket, 'slow', 1, 2, Buffer.from('bb'));
        vi.advanceTimersByTime(FilesystemService.UPLOAD_IDLE_MS - 1000);
        expect(held()).toBe(4);
        vi.advanceTimersByTime(2000);
        expect(held()).toBe(0);
        vi.useRealTimers();
        await expect(finish(socket, 'slow', 'slow.bin')).rejects.toMatchObject({ code: ErrorCode.INVALID_REQUEST });
      });

      it('drops the uploads of a connection that closes, not another\'s', async () => {
        const first = connection('c1');
        const second = connection('c2');
        await chunk(first, 'u1', 0, 2, Buffer.from('aa'));
        await chunk(second, 'u2', 0, 2, Buffer.from('bb'));
        first.close();
        expect(held()).toBe(2);
        await expect(finish(first, 'u1', 'one.bin')).rejects.toMatchObject({ code: ErrorCode.INVALID_REQUEST });
        await chunk(second, 'u2', 1, 2, Buffer.from('c'));
        await finish(second, 'u2', 'two.bin');
        expect(await fs.readFile(path.join(testRoot, 'two.bin'), 'utf8')).toBe('bbc');
        expect(held()).toBe(0);
      });

      it('writes nothing for an upload with a chunk missing', async () => {
        const socket = connection('c1');
        await chunk(socket, 'gap', 0, 3, Buffer.from('aa'));
        await chunk(socket, 'gap', 1, 3, Buffer.from('bb'));
        await expect(finish(socket, 'gap', 'gap.bin')).rejects.toMatchObject({
          code: ErrorCode.INVALID_REQUEST,
          message: expect.stringContaining('missing chunk 2'),
        });
        expect(await fs.readdir(testRoot)).toEqual([]);
        expect(held()).toBe(0);
      });

      it('refuses chunks with an index outside their total', async () => {
        const socket = connection('c1');
        for (const [index, total] of [[-1, 2], [2, 2], [0.5, 2], [0, 0], [0, 1e9]]) {
          await expect(chunk(socket, 'bad', index, total, Buffer.from('a'))).rejects.toMatchObject({ code: ErrorCode.INVALID_REQUEST });
        }
        expect(held()).toBe(0);
      });
    });

    it('should write binary file atomically via writeBinary', async () => {
      const bytes = Buffer.from([0x00, 0x01, 0x02, 0x03, 0xFF, 0xFE, 0xFD]);

      const result = await service.handle(
        'writeBinary',
        { path: '/data.bin', uploadId: 'upload-2', chunk: 0, totalChunks: 1, data: bytes, atomic: true },
        mockSocket
      );

      expect(result.success).toBe(true);

      const written = await fs.readFile(path.join(testRoot, 'data.bin'));
      expect(written).toEqual(bytes);
    });

    it('refuses contents over maxFileSize and leaves the file as it was', async () => {
      service = new FilesystemService(testRoot, { maxFileSize: '1KB' });
      await fs.writeFile(path.join(testRoot, 'data.json'), 'x'.repeat(900));

      await expect(
        service.handle('write', { path: '/data.json', contents: 'y'.repeat(1100) }, mockSocket)
      ).rejects.toMatchObject({ code: ErrorCode.FILE_TOO_LARGE, data: { size: 1100, maxSize: 1024 } });
      await expect(
        service.handle('writeBinary', { path: '/data.json', data: Buffer.alloc(2048) }, mockSocket)
      ).rejects.toMatchObject({ code: ErrorCode.FILE_TOO_LARGE });
      await expect(
        service.handle('write', { path: '/new.json', contents: 'y'.repeat(1100) }, mockSocket)
      ).rejects.toMatchObject({ code: ErrorCode.FILE_TOO_LARGE });

      expect(await fs.readFile(path.join(testRoot, 'data.json'), 'utf8')).toBe('x'.repeat(900));
      expect(await fs.readdir(testRoot)).toEqual(['data.json']);
    });

    it('writes a byte order mark when asked, and UTF-16 BE', async () => {
      const write = (name: string, contents: string, encoding: string, includeBOM: boolean) =>
        service.handle('write', { path: '/' + name, contents, encoding, includeBOM }, mockSocket);
      await write('bom.txt', 'hi', 'utf8', true);
      await write('kept-bom.txt', '\uFEFFhi', 'utf8', true);
      await write('be.txt', 'hi', 'utf16be', false);
      await write('be-bom.txt', 'hi', 'utf-16be', true);
      await write('latin.txt', 'é', 'latin1', true);

      const bytes = async (name: string) => [...await fs.readFile(path.join(testRoot, name))];
      expect(await bytes('bom.txt')).toEqual([0xEF, 0xBB, 0xBF, 0x68, 0x69]);
      expect(await bytes('kept-bom.txt')).toEqual([0xEF, 0xBB, 0xBF, 0x68, 0x69]);
      expect(await bytes('be.txt')).toEqual([0x00, 0x68, 0x00, 0x69]);
      expect(await bytes('be-bom.txt')).toEqual([0xFE, 0xFF, 0x00, 0x68, 0x00, 0x69]);
      expect(await bytes('latin.txt')).toEqual([0xE9]);
    });

    it('should write empty binary file', async () => {
      const result = await service.handle(
        'write',
        { path: '/empty.bin', contents: '', encoding: 'binary' },
        mockSocket
      );

      expect(result.success).toBe(true);

      const written = await fs.readFile(path.join(testRoot, 'empty.bin'));
      expect(written.length).toBe(0);
    });

    it('should preserve all byte values when writing binary via writeBinary', async () => {
      // Full range of byte values 0x00–0xFF
      const bytes = Buffer.from(Array.from({ length: 256 }, (_, i) => i));

      await service.handle(
        'writeBinary',
        { path: '/allbytes.bin', uploadId: 'upload-3', chunk: 0, totalChunks: 1, data: bytes },
        mockSocket
      );

      const written = await fs.readFile(path.join(testRoot, 'allbytes.bin'));
      expect(written).toEqual(bytes);
    });

    // Windows has no executable bit: stat reports 0o666 for any writable file
    it.skipIf(process.platform === 'win32')('should set executable permission when requested', async () => {
      await service.handle(
        'write',
        {
          path: '/script.sh',
          contents: '#!/bin/bash\necho hello',
          executable: true,
        },
        mockSocket
      );

      const stats = await fs.stat(path.join(testRoot, 'script.sh'));
      // Check if executable bit is set (mode & 0o100)
      expect(stats.mode & 0o100).toBeTruthy();
    });
  });

  describe('File Operations - patchFile (Fossil Delta)', () => {
    it('should apply fossil-delta patch successfully', async () => {
      const original = Buffer.from('Hello, World!');
      const modified = Buffer.from('Hello, Universe!');
      await fs.writeFile(path.join(testRoot, 'patch.txt'), original);

      const delta = createDelta(original, modified);
      const baseHash = crypto.createHash('sha256').update(original).digest('hex');
      const newHash = crypto.createHash('sha256').update(modified).digest('hex');

      const result = await service.handle(
        'patchFile',
        {
          path: '/patch.txt',
          delta: delta, // Pass Buffer directly
          baseHash,
          newHash,
        },
        mockSocket
      );

      expect(result.success).toBe(true);
      expect(result.finalHash).toBe(newHash);

      const patched = await fs.readFile(path.join(testRoot, 'patch.txt'));
      expect(patched.toString()).toBe('Hello, Universe!');
    });

    it('should reject patch when base hash mismatches', async () => {
      await fs.writeFile(path.join(testRoot, 'mismatch.txt'), 'content');

      const delta = Buffer.from([0x00]);
      const wrongBaseHash = 'wrong-hash';

      await expect(
        service.handle(
          'patchFile',
          {
            path: '/mismatch.txt',
            delta: Array.from(delta),
            baseHash: wrongBaseHash,
          },
          mockSocket
        )
      ).rejects.toMatchObject({
        code: ErrorCode.WRITE_CONFLICT,
        message: expect.stringContaining('Base hash mismatch'),
      });
    });

    it('should verify final hash after patching', async () => {
      const original = Buffer.from('test');
      const modified = Buffer.from('tested');
      await fs.writeFile(path.join(testRoot, 'verify.txt'), original);

      const delta = createDelta(original, modified);
      const baseHash = crypto.createHash('sha256').update(original).digest('hex');
      const wrongNewHash = 'wrong-final-hash';

      await expect(
        service.handle(
          'patchFile',
          {
            path: '/verify.txt',
            delta: delta, // Pass Buffer directly
            baseHash,
            newHash: wrongNewHash,
          },
          mockSocket
        )
      ).rejects.toMatchObject({
        code: ErrorCode.DELTA_PATCH_FAILED,
        message: expect.stringContaining('Final hash mismatch'),
      });
    });
  });

  describe('File Operations - getFileHash', () => {
    it('should return file hash and metadata', async () => {
      const content = 'test content';
      await fs.writeFile(path.join(testRoot, 'hash.txt'), content);

      const result = await service.handle('getFileHash', { path: '/hash.txt' }, mockSocket);

      const expectedHash = crypto.createHash('sha256').update(content).digest('hex');
      expect(result.hash).toBe(expectedHash);
      expect(result.size).toBe(Buffer.from(content).length);
      expect(result.mtime).toBeGreaterThan(0);
    });

    it('should return null hash when file does not exist', async () => {
      const result = await service.handle('getFileHash', { path: '/nonexistent.txt' }, mockSocket);

      expect(result.hash).toBeNull();
      expect(result.size).toBe(0);
      expect(result.mtime).toBe(0);
    });

    it('should return null hash after file is deleted', async () => {
      await fs.writeFile(path.join(testRoot, 'deleted.txt'), 'some content');

      // Verify hash exists before deletion
      const before = await service.handle('getFileHash', { path: '/deleted.txt' }, mockSocket);
      expect(before.hash).not.toBeNull();

      // Delete the file
      await fs.unlink(path.join(testRoot, 'deleted.txt'));

      // Should gracefully return null hash instead of throwing ENOENT
      const after = await service.handle('getFileHash', { path: '/deleted.txt' }, mockSocket);
      expect(after.hash).toBeNull();
      expect(after.size).toBe(0);
      expect(after.mtime).toBe(0);
    });
  });

  describe('File Operations - remove', () => {
    it('should remove file', async () => {
      await fs.writeFile(path.join(testRoot, 'remove.txt'), 'content');

      const result = await service.handle('remove', { path: '/remove.txt' }, mockSocket);

      expect(result.success).toBe(true);

      await expect(fs.access(path.join(testRoot, 'remove.txt'))).rejects.toThrow();
    });

    it('should remove directory recursively', async () => {
      const dirPath = path.join(testRoot, 'removedir');
      await fs.mkdir(dirPath);
      await fs.writeFile(path.join(dirPath, 'file.txt'), 'content');

      const result = await service.handle('remove', { path: '/removedir' }, mockSocket);

      expect(result.success).toBe(true);
      await expect(fs.access(dirPath)).rejects.toThrow();
    });

    it('should succeed for non-existing file (idempotent)', async () => {
      const result = await service.handle('remove', { path: '/nonexistent.txt' }, mockSocket);
      expect(result.success).toBe(true);
    });
  });

  describe('Directory Operations - mkdir', () => {
    it('should create directory', async () => {
      const result = await service.handle('mkdir', { path: '/newdir' }, mockSocket);

      expect(result.success).toBe(true);

      const stats = await fs.stat(path.join(testRoot, 'newdir'));
      expect(stats.isDirectory()).toBe(true);
    });

    it('should create nested directories with mkdirp', async () => {
      const result = await service.handle('mkdirp', { path: '/a/b/c' }, mockSocket);

      expect(result.success).toBe(true);

      const stats = await fs.stat(path.join(testRoot, 'a', 'b', 'c'));
      expect(stats.isDirectory()).toBe(true);
    });
  });

  describe('Directory Operations - readdir', () => {
    beforeEach(async () => {
      await fs.mkdir(path.join(testRoot, 'readdir-test'));
      await fs.writeFile(path.join(testRoot, 'readdir-test', 'file1.txt'), '');
      await fs.writeFile(path.join(testRoot, 'readdir-test', 'file2.txt'), '');
      await fs.mkdir(path.join(testRoot, 'readdir-test', 'subdir'));
    });

    it('should list directory contents', async () => {
      const result = await service.handle('readdir', { path: '/readdir-test' }, mockSocket);

      expect(result.entries).toHaveLength(3);
      expect(result.entries).toEqual(
        expect.arrayContaining(['file1.txt', 'file2.txt', 'subdir'])
      );
    });

    it('should skip files when skipFiles is true', async () => {
      const result = await service.handle(
        'readdir',
        { path: '/readdir-test', skipFiles: true },
        mockSocket
      );

      expect(result.entries).toHaveLength(1);
      expect(result.entries[0]).toBe('subdir');
    });

    it('should skip folders when skipFolders is true', async () => {
      const result = await service.handle(
        'readdir',
        { path: '/readdir-test', skipFolders: true },
        mockSocket
      );

      expect(result.entries).toHaveLength(2);
      expect(result.entries).toEqual(
        expect.arrayContaining(['file1.txt', 'file2.txt'])
      );
    });

    it('should throw error for non-existing directory', async () => {
      await expect(
        service.handle('readdir', { path: '/nonexistent' }, mockSocket)
      ).rejects.toMatchObject({
        code: ErrorCode.FILE_NOT_FOUND,
      });
    });

    // Like System Volume Information in a Windows drive root
    it('lists the other entries when one cannot be stat-ed', async () => {
      const gone = path.join(testRoot, 'gone');
      await fs.mkdir(gone);
      await fs.symlink(gone, path.join(testRoot, 'readdir-test', 'dangling'), 'junction');
      await fs.rmdir(gone);

      const result = await service.handle('readdir', { path: '/readdir-test' }, mockSocket);

      expect(result.entries.sort()).toEqual(['file1.txt', 'file2.txt', 'subdir']);
    });
  });

  describe('Directory Operations - readdirDeep', () => {
    beforeEach(async () => {
      // Create nested directory structure
      await fs.mkdir(path.join(testRoot, 'deep'));
      await fs.writeFile(path.join(testRoot, 'deep', 'root.txt'), '');
      await fs.mkdir(path.join(testRoot, 'deep', 'level1'));
      await fs.writeFile(path.join(testRoot, 'deep', 'level1', 'file1.txt'), '');
      await fs.mkdir(path.join(testRoot, 'deep', 'level1', 'level2'));
      await fs.writeFile(path.join(testRoot, 'deep', 'level1', 'level2', 'file2.txt'), '');
      await fs.mkdir(path.join(testRoot, 'deep', '.git'));
      await fs.writeFile(path.join(testRoot, 'deep', '.git', 'config'), '');
      await fs.mkdir(path.join(testRoot, 'deep', 'node_modules'));
      await fs.writeFile(path.join(testRoot, 'deep', 'node_modules', 'package.json'), '');
    });

    it('should recursively list all files and folders', async () => {
      const result = await service.handle('readdirDeep', { path: '/deep' }, mockSocket);

      expect(result).toContain('deep/root.txt');
      expect(result).toContain('deep/level1/file1.txt');
      expect(result).toContain('deep/level1/level2/file2.txt');

      expect(result).toContain('deep/level1');
      expect(result).toContain('deep/level1/level2');

      // Should NOT include .git by default (auto-ignored)
      // node_modules is included
      expect(result).toContain('deep/node_modules');
    });

    it('should return only files when folders=false', async () => {
      const result = await service.handle(
        'readdirDeep',
        { path: '/deep', files: true, folders: false },
        mockSocket
      );

      expect(result.length).toBeGreaterThan(0);
      expect(result).toContain('deep/root.txt');
      expect(result).toContain('deep/level1/file1.txt');
      // Should not contain folders
      expect(result).not.toContain('deep/level1');
    });

    it('should return only folders when files=false', async () => {
      const result = await service.handle(
        'readdirDeep',
        { path: '/deep', files: false, folders: true },
        mockSocket
      );

      expect(result.length).toBeGreaterThan(0);
      expect(result).toContain('deep/level1');
      expect(result).toContain('deep/level1/level2');
      // Should not contain files
      expect(result).not.toContain('deep/root.txt');
    });

    it('should filter ignored names', async () => {
      const result = await service.handle(
        'readdirDeep',
        { path: '/deep', ignoreName: '.git:node_modules' },
        mockSocket
      );

      // Should NOT contain .git or node_modules
      expect(result.some((f: string) => f.includes('.git'))).toBe(false);
      expect(result.some((f: string) => f.includes('node_modules'))).toBe(false);

      // Should still contain other files/folders
      expect(result).toContain('deep/root.txt');
      expect(result).toContain('deep/level1');
    });

    it('should handle empty ignoreName gracefully', async () => {
      const result = await service.handle(
        'readdirDeep',
        { path: '/deep', ignoreName: '' },
        mockSocket
      );

      expect(result.length).toBeGreaterThan(0);
    });

    it('should handle ignoreName with spaces', async () => {
      const result = await service.handle(
        'readdirDeep',
        { path: '/deep', ignoreName: ' .git : node_modules ' },
        mockSocket
      );

      expect(result.some((f: string) => f.includes('.git'))).toBe(false);
      expect(result.some((f: string) => f.includes('node_modules'))).toBe(false);
    });

    it('lists each file once when links inside the project loop back up', async () => {
      await fs.mkdir(path.join(testRoot, 'loops', 'src'), { recursive: true });
      await fs.writeFile(path.join(testRoot, 'loops', 'src', 'a.js'), '');
      // Two links back up would branch without end if followed
      await fs.symlink('..', path.join(testRoot, 'loops', 'src', 'up1'), 'junction');
      await fs.symlink('..', path.join(testRoot, 'loops', 'src', 'up2'), 'junction');
      // Two folders whose links lead to each other
      await fs.mkdir(path.join(testRoot, 'loops', 'a'));
      await fs.mkdir(path.join(testRoot, 'loops', 'b'));
      await fs.writeFile(path.join(testRoot, 'loops', 'b', 'b.txt'), '');
      await fs.symlink(path.join(testRoot, 'loops', 'b'), path.join(testRoot, 'loops', 'a', 'to-b'), 'junction');
      await fs.symlink(path.join(testRoot, 'loops', 'a'), path.join(testRoot, 'loops', 'b', 'to-a'), 'junction');

      const files = await service.handle('readdirDeep', { path: '/loops', folders: false }, mockSocket);
      expect(files.sort()).toEqual(['loops/a/to-b/b.txt', 'loops/b/b.txt', 'loops/src/a.js']);

      const all = await service.handle('readdirDeep', { path: '/loops' }, mockSocket);
      expect(all).toEqual(expect.arrayContaining(['loops/src/up1', 'loops/src/up2', 'loops/a/to-b', 'loops/a/to-b/to-a']));
    });

    it('still lists what is inside a link to another folder in the project', async () => {
      await fs.mkdir(path.join(testRoot, 'shared'));
      await fs.writeFile(path.join(testRoot, 'shared', 'util.js'), '');
      await fs.mkdir(path.join(testRoot, 'pkg'));
      await fs.symlink(path.join(testRoot, 'shared'), path.join(testRoot, 'pkg', 'shared'), 'junction');

      const files = await service.handle('readdirDeep', { path: '/pkg', folders: false }, mockSocket);
      expect(files).toEqual(['pkg/shared/util.js']);
    });

    it('should throw error for non-existing directory', async () => {
      await expect(
        service.handle('readdirDeep', { path: '/nonexistent' }, mockSocket)
      ).rejects.toMatchObject({
        code: ErrorCode.FILE_NOT_FOUND,
      });
    });

    it('should handle empty directory', async () => {
      await fs.mkdir(path.join(testRoot, 'empty'));

      const result = await service.handle('readdirDeep', { path: '/empty' }, mockSocket);

      expect(result).toEqual([]);
    });

    it('should filter results with matchPattern regex', async () => {
      const result = await service.handle(
        'readdirDeep',
        { path: '/deep', matchPattern: '\\.txt$' },
        mockSocket
      );

      // Should only contain .txt files
      expect(result).toContain('deep/root.txt');
      expect(result).toContain('deep/level1/file1.txt');
      expect(result).toContain('deep/level1/level2/file2.txt');

      // Should NOT contain non-.txt files
      expect(result.some((f: string) => f.endsWith('.json'))).toBe(false);
    });

    it('should filter folders with matchPattern regex', async () => {
      const result = await service.handle(
        'readdirDeep',
        { path: '/deep', files: false, folders: true, matchPattern: 'level' },
        mockSocket
      );

      // Should only contain folders with "level" in path
      expect(result).toContain('deep/level1');
      expect(result).toContain('deep/level1/level2');

      // Should NOT contain node_modules
      expect(result).not.toContain('deep/node_modules');
    });

    it('should limit results when limit parameter is provided', async () => {
      const result = await service.handle(
        'readdirDeep',
        { path: '/deep', limit: 2 },
        mockSocket
      );

      // Should return exactly 2 results (folders + files combined)
      expect(result.length).toBe(2);
    });

    it('should combine matchPattern and limit correctly', async () => {
      const result = await service.handle(
        'readdirDeep',
        { path: '/deep', matchPattern: '\\.txt$', limit: 2 },
        mockSocket
      );

      // Should return max 2 .txt files
      expect(result.length).toBeLessThanOrEqual(2);

      // All returned files should match the pattern
      result.forEach((file: string) => {
        expect(file).toMatch(/\.txt$/);
      });
    });

    it('should not truncate when limit is not reached', async () => {
      const result = await service.handle(
        'readdirDeep',
        { path: '/deep', limit: 1000 },
        mockSocket
      );

      // Should return all results when limit is high
      expect(result.length).toBeGreaterThan(0);
    });

    it('should handle limit of 0', async () => {
      const result = await service.handle(
        'readdirDeep',
        { path: '/deep', limit: 0 },
        mockSocket
      );

      expect(result).toEqual([]);
    });

    it('should handle limit of 1', async () => {
      const result = await service.handle(
        'readdirDeep',
        { path: '/deep', limit: 1 },
        mockSocket
      );

      expect(result.length).toBe(1);
    });

    it('should return all results when no limit or pattern', async () => {
      const result = await service.handle(
        'readdirDeep',
        { path: '/deep' },
        mockSocket
      );

      expect(result.length).toBeGreaterThan(0);
    });

    it('should handle invalid regex in matchPattern', async () => {
      await expect(
        service.handle(
          'readdirDeep',
          { path: '/deep', matchPattern: '[invalid(' },
          mockSocket
        )
      ).rejects.toMatchObject({
        code: ErrorCode.INVALID_PARAMS,
      });
    });

    it('should apply matchPattern to full relative path', async () => {
      const result = await service.handle(
        'readdirDeep',
        { path: '/deep', matchPattern: '^deep/level1/' },
        mockSocket
      );

      // Should only match paths starting with "deep/level1/"
      result.forEach((path: string) => {
        expect(path).toMatch(/^deep\/level1\//);
      });

      // Should NOT contain root.txt or node_modules
      expect(result).not.toContain('deep/root.txt');
      expect(result).not.toContain('deep/node_modules');
    });
  });

  describe('Directory Operations - rmdir', () => {
    it('should remove empty directory', async () => {
      await fs.mkdir(path.join(testRoot, 'emptydir'));

      const result = await service.handle('rmdir', { path: '/emptydir' }, mockSocket);

      expect(result.success).toBe(true);
      await expect(fs.access(path.join(testRoot, 'emptydir'))).rejects.toThrow();
    });

    it('should fail to remove non-empty directory', async () => {
      await fs.mkdir(path.join(testRoot, 'nonempty'));
      await fs.writeFile(path.join(testRoot, 'nonempty', 'file.txt'), '');

      await expect(
        service.handle('rmdir', { path: '/nonempty' }, mockSocket)
      ).rejects.toThrow();
    });
  });

  describe('File Metadata - lstat', () => {
    it('should return file metadata', async () => {
      await fs.writeFile(path.join(testRoot, 'stat.txt'), 'content');

      const result = await service.handle('lstat', { path: '/stat.txt' }, mockSocket);

      expect(result).toMatchObject({
        mode: expect.any(Number),
        size: expect.any(Number),
        mtimeMs: expect.any(Number),
        ctimeMs: expect.any(Number),
        atimeMs: expect.any(Number),
      });
    });

    it('should return directory metadata', async () => {
      await fs.mkdir(path.join(testRoot, 'statdir'));

      const result = await service.handle('lstat', { path: '/statdir' }, mockSocket);

      expect(result.mode).toEqual(expect.any(Number));
      expect(result.size).toEqual(expect.any(Number));
    });
  });

  describe('File Manipulation - mv (move/rename)', () => {
    it('should rename file', async () => {
      await fs.writeFile(path.join(testRoot, 'old.txt'), 'content');

      const result = await service.handle(
        'mv',
        { src: '/old.txt', target: '/new.txt' },
        mockSocket
      );

      expect(result).toBe('file');

      await expect(fs.access(path.join(testRoot, 'old.txt'))).rejects.toThrow();
      const content = await fs.readFile(path.join(testRoot, 'new.txt'), 'utf8');
      expect(content).toBe('content');
    });

    it('should prevent overwrite when opts.overwrite is false', async () => {
      await fs.writeFile(path.join(testRoot, 'src.txt'), 'source');
      await fs.writeFile(path.join(testRoot, 'dst.txt'), 'destination');

      await expect(
        service.handle(
          'mv',
          { src: '/src.txt', target: '/dst.txt', opts: { overwrite: false } },
          mockSocket
        )
      ).rejects.toMatchObject({
        code: ErrorCode.INVALID_PATH,
        message: expect.stringContaining('already exists'),
      });
    });

    it('should allow overwrite when opts.overwrite is true', async () => {
      await fs.writeFile(path.join(testRoot, 'src2.txt'), 'source');
      await fs.writeFile(path.join(testRoot, 'dst2.txt'), 'destination');

      const result = await service.handle(
        'mv',
        { src: '/src2.txt', target: '/dst2.txt', opts: { overwrite: true } },
        mockSocket
      );

      expect(result).toBe('file');

      const content = await fs.readFile(path.join(testRoot, 'dst2.txt'), 'utf8');
      expect(content).toBe('source');
    });

    // Windows and macOS find a name in any case, so the target is the source
    it.each([
      ['file', 'Readme.md', 'README.md', undefined],
      ['file with overwrite', 'Readme.md', 'README.md', { overwrite: true }],
      ['folder', 'Components', 'components', undefined],
    ])('changes only the case of a %s name', async (_, from, to, opts) => {
      if (from === 'Components') {
        await fs.mkdir(path.join(testRoot, from));
        await fs.writeFile(path.join(testRoot, from, 'a.txt'), 'inside');
      } else {
        await fs.writeFile(path.join(testRoot, from), 'content');
      }

      await service.handle('mv', { src: `/${from}`, target: `/${to}`, opts }, mockSocket);

      expect(await fs.readdir(testRoot)).toEqual([to]);
      if (from === 'Components') {
        expect(await fs.readdir(path.join(testRoot, to))).toEqual(['a.txt']);
      } else {
        expect(await fs.readFile(path.join(testRoot, to), 'utf8')).toBe('content');
      }
    });

    it('still refuses to replace a different file whose name differs only in case', async (ctx) => {
      await fs.writeFile(path.join(testRoot, 'Readme.md'), 'one');
      await fs.writeFile(path.join(testRoot, 'README.md'), 'two');
      // Both exist only where names are case-sensitive
      if ((await fs.readdir(testRoot)).length < 2) ctx.skip();

      await expect(
        service.handle('mv', { src: '/Readme.md', target: '/README.md' }, mockSocket)
      ).rejects.toMatchObject({ code: ErrorCode.INVALID_PATH, message: expect.stringContaining('already exists') });
      expect(await fs.readFile(path.join(testRoot, 'README.md'), 'utf8')).toBe('two');
    });
  });

  describe('File Manipulation - copy', () => {
    it('should copy file', async () => {
      await fs.writeFile(path.join(testRoot, 'original.txt'), 'content');

      const result = await service.handle(
        'copy',
        { oldpath: '/original.txt', path: '/copy.txt' },
        mockSocket
      );

      expect(result).toBe('file');

      const original = await fs.readFile(path.join(testRoot, 'original.txt'), 'utf8');
      const copied = await fs.readFile(path.join(testRoot, 'copy.txt'), 'utf8');
      expect(copied).toBe(original);
    });

    it('should prevent overwrite when opts.overwrite is false', async () => {
      await fs.writeFile(path.join(testRoot, 'src-copy.txt'), 'source');
      await fs.writeFile(path.join(testRoot, 'dst-copy.txt'), 'destination');

      await expect(
        service.handle(
          'copy',
          {
            oldpath: '/src-copy.txt',
            path: '/dst-copy.txt',
            opts: { overwrite: false },
          },
          mockSocket
        )
      ).rejects.toMatchObject({
        code: ErrorCode.INVALID_PATH,
        message: expect.stringContaining('already exists'),
      });
    });
  });

  describe('Bulk Operations - bulkExists', () => {
    it('should check existence of multiple files with relative base path', async () => {
      // Create test files
      await fs.writeFile(path.join(testRoot, 'file1.txt'), 'content1');
      await fs.writeFile(path.join(testRoot, 'file2.txt'), 'content2');
      await fs.mkdir(path.join(testRoot, 'subdir'));
      await fs.writeFile(path.join(testRoot, 'subdir', 'file3.txt'), 'content3');

      const result = await service.handle(
        'bulkExists',
        {
          path: '/',
          paths: ['file1.txt', 'file2.txt', 'missing.txt', 'subdir/file3.txt'],
        },
        mockSocket
      );

      expect(result).toEqual([1, 1, 0, 1]);
    });

    it('should check existence with basePath /', async () => {
      // Create nested directory structure
      await fs.mkdir(path.join(testRoot, 'home'));
      await fs.mkdir(path.join(testRoot, 'home', 'user'));
      await fs.mkdir(path.join(testRoot, 'home', 'user', 'project'));
      await fs.writeFile(path.join(testRoot, 'home', 'user', 'project', 'index.js'), 'console.log("hello")');
      await fs.writeFile(path.join(testRoot, 'home', 'user', 'project', 'README.md'), '# Project');

      const result = await service.handle(
        'bulkExists',
        {
          path: '/',
          paths: ['home/user/project/index.js', 'home/user/project/README.md', 'home/user/project/missing.js'],
        },
        mockSocket
      );

      expect(result).toEqual([1, 1, 0]);
    });

    it('should validate paths and prevent directory traversal in bulkExists', async () => {
      await fs.writeFile(path.join(testRoot, 'safe.txt'), 'content');

      const result = await service.handle(
        'bulkExists',
        {
          path: '/',
          paths: ['safe.txt', '../../etc/passwd'],
        },
        mockSocket
      );

      // safe.txt exists, but ../../etc/passwd should be clamped and return 0
      expect(result[0]).toBe(1);
      expect(result[1]).toBe(0);
    });

    it('should return empty array when paths is empty', async () => {
      const result = await service.handle(
        'bulkExists',
        {
          path: '/',
          paths: [],
        },
        mockSocket
      );

      expect(result).toEqual([]);
    });

    it('should throw error when paths parameter is not an array', async () => {
      await expect(
        service.handle(
          'bulkExists',
          {
            path: '/',
            paths: 'not-an-array',
          },
          mockSocket
        )
      ).rejects.toMatchObject({
        code: ErrorCode.INVALID_PARAMS,
        message: expect.stringContaining('paths must be an array'),
      });
    });
  });

  describe('File Operations - stat', () => {
    it('should return size, mtime, isFile, isDirectory for a file', async () => {
      const content = 'hello stat';
      await fs.writeFile(path.join(testRoot, 'stat-file.txt'), content);

      const result = await service.handle('stat', { path: '/stat-file.txt' }, mockSocket);

      expect(result.size).toBe(Buffer.byteLength(content));
      expect(result.mtime).toBeGreaterThan(0);
    });

    it('should return metadata for a directory', async () => {
      await fs.mkdir(path.join(testRoot, 'statdir'));

      const result = await service.handle('stat', { path: '/statdir' }, mockSocket);

      expect(result.mode).toEqual(expect.any(Number));
      expect(result.size).toEqual(expect.any(Number));
    });

    it('should throw FILE_NOT_FOUND for missing path', async () => {
      await expect(
        service.handle('stat', { path: '/no-such-file.txt' }, mockSocket)
      ).rejects.toMatchObject({ code: ErrorCode.FILE_NOT_FOUND });
    });
  });

  describe('File Operations - readFile (range read)', () => {
    let fileContent: Buffer;
    const FILE = '/range.bin';

    beforeEach(async () => {
      // 100-byte file: byte value equals its index
      fileContent = Buffer.from(Array.from({ length: 100 }, (_, i) => i));
      await fs.writeFile(path.join(testRoot, 'range.bin'), fileContent);
    });

    it('should read a byte range from the middle of the file', async () => {
      const result = await service.handle(
        'readFile',
        { path: FILE, offset: 10, length: 20 },
        mockSocket
      );

      expect(result.buffer).toEqual(fileContent.subarray(10, 30));
      expect(result.offset).toBe(10);
      expect(result.length).toBe(20);
      expect(result.size).toBe(100);
      expect(result.encoding).toBe('binary');
    });

    it('should read from offset 0', async () => {
      const result = await service.handle(
        'readFile',
        { path: FILE, offset: 0, length: 5 },
        mockSocket
      );

      expect(result.buffer).toEqual(fileContent.subarray(0, 5));
    });

    it('should read to end of file when length reaches past EOF', async () => {
      // Request 50 bytes starting at offset 80 — only 20 bytes remain
      const result = await service.handle(
        'readFile',
        { path: FILE, offset: 80, length: 50 },
        mockSocket
      );

      expect(result.buffer).toEqual(fileContent.subarray(80, 100));
      expect(result.length).toBe(20);
    });

    it('should use remaining bytes when length is omitted', async () => {
      const result = await service.handle(
        'readFile',
        { path: FILE, offset: 90 },
        mockSocket
      );

      expect(result.buffer).toEqual(fileContent.subarray(90));
      expect(result.length).toBe(10);
    });

    it('should bypass the maxFileSize limit for range reads', async () => {
      // Create a file larger than the 10 MB limit
      const bigPath = path.join(testRoot, 'big.bin');
      const bigBuf = Buffer.alloc(11 * 1024 * 1024, 0xab);
      await fs.writeFile(bigPath, bigBuf);

      // Full read should fail with FILE_TOO_LARGE
      await expect(
        service.handle('readFile', { path: '/big.bin' }, mockSocket)
      ).rejects.toMatchObject({ code: ErrorCode.FILE_TOO_LARGE });

      // Range read of the same file must succeed
      const result = await service.handle(
        'readFile',
        { path: '/big.bin', offset: 0, length: 64 },
        mockSocket
      );

      expect(result.buffer.length).toBe(64);
      expect(result.size).toBe(bigBuf.length);
    });

    it('should throw INVALID_PARAMS when offset is negative', async () => {
      await expect(
        service.handle('readFile', { path: FILE, offset: -1, length: 10 }, mockSocket)
      ).rejects.toMatchObject({ code: ErrorCode.INVALID_PARAMS });
    });

    it('should throw INVALID_PARAMS when range produces zero length', async () => {
      // offset at end-of-file → length clamps to 0
      await expect(
        service.handle('readFile', { path: FILE, offset: 100, length: 10 }, mockSocket)
      ).rejects.toMatchObject({ code: ErrorCode.INVALID_PARAMS });
    });

    it('should throw FILE_NOT_FOUND for range read on missing file', async () => {
      await expect(
        service.handle('readFile', { path: '/missing.bin', offset: 0, length: 10 }, mockSocket)
      ).rejects.toMatchObject({ code: ErrorCode.FILE_NOT_FOUND });
    });
  });

  async function collectBinary(iterable: AsyncIterable<Buffer>): Promise<Buffer> {
    const parts: Buffer[] = [];
    for await (const chunk of iterable) parts.push(chunk);
    return Buffer.concat(parts);
  }

  describe('File Operations - readFileBinary (async iterable)', () => {
    it('should return async iterable with correct metadata for small file', async () => {
      const content = Buffer.from([0x89, 0x50, 0x4E, 0x47]); // PNG header
      await fs.writeFile(path.join(testRoot, 'small.png'), content);

      const result = await service.handle('readFileBinary', { path: '/small.png' }, mockSocket);

      expect(result.totalChunks).toBe(1);
      expect(result.size).toBe(4);
      expect(typeof result[Symbol.asyncIterator]).toBe('function');
      expect(await collectBinary(result)).toEqual(content);
    });

    it('should stream multi-chunk file with correct chunk sizes', async () => {
      const CHUNK = 512;
      const content = Buffer.from(Array.from({ length: 1500 }, (_, i) => i % 256));
      await fs.writeFile(path.join(testRoot, 'multi.bin'), content);

      const result = await service.handle('readFileBinary', { path: '/multi.bin', chunkSize: CHUNK }, mockSocket);
      expect(result.totalChunks).toBe(3);
      expect(result.size).toBe(1500);

      const chunks: Buffer[] = [];
      for await (const chunk of result) {
        expect(Buffer.isBuffer(chunk)).toBe(true);
        chunks.push(chunk);
      }
      expect(chunks.length).toBe(3);
      expect(Buffer.concat(chunks)).toEqual(content);
    });

    it('should reassemble to exact original bytes', async () => {
      const content = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
      await fs.writeFile(path.join(testRoot, 'allbytes2.bin'), content);

      const result = await service.handle('readFileBinary', { path: '/allbytes2.bin', chunkSize: 100 }, mockSocket);
      expect(await collectBinary(result)).toEqual(content);
    });

    it('should handle empty file', async () => {
      await fs.writeFile(path.join(testRoot, 'empty2.bin'), Buffer.alloc(0));
      const result = await service.handle('readFileBinary', { path: '/empty2.bin' }, mockSocket);
      expect(result.size).toBe(0);
      expect(result.totalChunks).toBe(1);
      expect((await collectBinary(result)).length).toBe(0);
    });

    it('should throw FILE_NOT_FOUND for missing file', async () => {
      await expect(
        service.handle('readFileBinary', { path: '/missing.bin' }, mockSocket)
      ).rejects.toMatchObject({ code: ErrorCode.FILE_NOT_FOUND });
    });

    it('should support concurrent reads of the same file without interference', async () => {
      const content = Buffer.from(Array.from({ length: 300 }, (_, i) => i % 256));
      await fs.writeFile(path.join(testRoot, 'concurrent.bin'), content);

      // Start two reads concurrently
      const [r1, r2] = await Promise.all([
        service.handle('readFileBinary', { path: '/concurrent.bin', chunkSize: 100 }, mockSocket),
        service.handle('readFileBinary', { path: '/concurrent.bin', chunkSize: 150 }, mockSocket),
      ]);

      const [buf1, buf2] = await Promise.all([collectBinary(r1), collectBinary(r2)]);
      expect(buf1).toEqual(content);
      expect(buf2).toEqual(content);
    });

    it('should return sha256-verifiable content matching the written file', async () => {
      const content = Buffer.from('binary content for hash check');
      await fs.writeFile(path.join(testRoot, 'hashcheck.bin'), content);
      const expected = crypto.createHash('sha256').update(content).digest('hex');

      const result = await service.handle('readFileBinary', { path: '/hashcheck.bin' }, mockSocket);
      const assembled = await collectBinary(result);
      const actual = crypto.createHash('sha256').update(assembled).digest('hex');
      expect(actual).toBe(expected);
    });

    describe('range reads (offset + length)', () => {
      it('should return correct metadata for a small range (single chunk)', async () => {
        const content = Buffer.from(Array.from({ length: 200 }, (_, i) => i % 256));
        await fs.writeFile(path.join(testRoot, 'range-small.bin'), content);

        const result = await service.handle(
          'readFileBinary',
          { path: '/range-small.bin', offset: 10, length: 50 },
          mockSocket
        );

        expect(result.totalChunks).toBe(1);
        expect(result.size).toBe(200);       // total file size
        expect(result.rangeOffset).toBe(10);
        expect(result.rangeLength).toBe(50);
        expect(await collectBinary(result)).toEqual(content.slice(10, 60));
      });

      it('should chunk a large range rather than sending it as one message', async () => {
        // Use a chunkSize of 500 bytes so we can trigger multi-chunk with a small file
        const CHUNK = 500;
        const content = Buffer.from(Array.from({ length: 1600 }, (_, i) => i % 256));
        await fs.writeFile(path.join(testRoot, 'range-large.bin'), content);

        // Request the full file via offset/length — this was the disconnect-triggering path
        const result = await service.handle(
          'readFileBinary',
          { path: '/range-large.bin', offset: 0, length: 1600, chunkSize: CHUNK },
          mockSocket
        );

        // Should produce 4 chunks of ≤500 bytes each, not 1 chunk of 1600 bytes
        expect(result.totalChunks).toBe(4);
        expect(result.rangeOffset).toBe(0);
        expect(result.rangeLength).toBe(1600);

        const chunks: Buffer[] = [];
        for await (const chunk of result) {
          expect(chunk.length).toBeLessThanOrEqual(CHUNK);
          chunks.push(chunk);
        }
        expect(chunks.length).toBe(4);
        expect(Buffer.concat(chunks)).toEqual(content);
      });

      it('should return correct bytes for a mid-file range split across chunks', async () => {
        const CHUNK = 300;
        const content = Buffer.from(Array.from({ length: 1000 }, (_, i) => (i * 3 + 7) % 256));
        await fs.writeFile(path.join(testRoot, 'range-mid.bin'), content);

        // Request bytes 100–799 (700 bytes → 3 chunks of ≤300)
        const result = await service.handle(
          'readFileBinary',
          { path: '/range-mid.bin', offset: 100, length: 700, chunkSize: CHUNK },
          mockSocket
        );

        expect(result.totalChunks).toBe(3);
        expect(await collectBinary(result)).toEqual(content.slice(100, 800));
      });

      it('should clamp length to remaining file size when length exceeds file bounds', async () => {
        const content = Buffer.from(Array.from({ length: 100 }, (_, i) => i));
        await fs.writeFile(path.join(testRoot, 'range-clamp.bin'), content);

        const result = await service.handle(
          'readFileBinary',
          { path: '/range-clamp.bin', offset: 80, length: 999 },
          mockSocket
        );

        // Should clamp to the 20 remaining bytes
        expect(result.rangeLength).toBe(20);
        expect(await collectBinary(result)).toEqual(content.slice(80));
      });
    });
  });

  describe('File Operations - writeBinary', () => {
    it('should write binary Buffer directly', async () => {
      const bytes = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
      const result = await service.handle('writeBinary',
        { path: '/out.png', data: bytes },
        mockSocket
      );
      expect(result.success).toBe(true);
      expect(result.sha256).toBeTruthy();
      expect(await fs.readFile(path.join(testRoot, 'out.png'))).toEqual(bytes);
    });

    it('should write all byte values correctly', async () => {
      const bytes = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
      await service.handle('writeBinary', { path: '/allbytes3.bin', data: bytes }, mockSocket);
      expect(await fs.readFile(path.join(testRoot, 'allbytes3.bin'))).toEqual(bytes);
    });

    it('should write atomically when requested', async () => {
      const bytes = Buffer.from([0x00, 0x01, 0x02, 0x03, 0xFF]);
      const result = await service.handle('writeBinary',
        { path: '/atomic.bin', data: bytes, atomic: true },
        mockSocket
      );
      expect(result.success).toBe(true);
      expect(await fs.readFile(path.join(testRoot, 'atomic.bin'))).toEqual(bytes);
    });

    it('should return sha256 of written content', async () => {
      const bytes = Buffer.from([0x01, 0x02, 0x03, 0x04]);
      const expected = crypto.createHash('sha256').update(bytes).digest('hex');
      const result = await service.handle('writeBinary', { path: '/sha.bin', data: bytes }, mockSocket);
      expect(result.sha256).toBe(expected);
    });

    it('should overwrite existing file', async () => {
      await fs.writeFile(path.join(testRoot, 'overwrite.bin'), Buffer.from([0xFF, 0xFF]));
      const newBytes = Buffer.from([0x01, 0x02, 0x03]);
      await service.handle('writeBinary', { path: '/overwrite.bin', data: newBytes }, mockSocket);
      expect(await fs.readFile(path.join(testRoot, 'overwrite.bin'))).toEqual(newBytes);
    });

    it('should detect write conflict when expectedHash does not match', async () => {
      const original = Buffer.from([0xAA, 0xBB]);
      await fs.writeFile(path.join(testRoot, 'conflict.bin'), original);

      await expect(
        service.handle('writeBinary', {
          path: '/conflict.bin',
          data: Buffer.from([0x01]),
          expectedHash: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
        }, mockSocket)
      ).rejects.toMatchObject({ code: ErrorCode.WRITE_CONFLICT });
    });

    it('should write when expectedHash matches current file', async () => {
      const original = Buffer.from([0xAA, 0xBB, 0xCC]);
      await fs.writeFile(path.join(testRoot, 'match.bin'), original);
      const correctHash = crypto.createHash('sha256').update(original).digest('hex');

      const result = await service.handle('writeBinary', {
        path: '/match.bin',
        data: Buffer.from([0x11, 0x22]),
        expectedHash: correctHash,
      }, mockSocket);
      expect(result.success).toBe(true);
    });

    it('round-trip: writeBinary then readFileBinary returns identical bytes', async () => {
      const bytes = Buffer.from(Array.from({ length: 512 }, (_, i) => (i * 7 + 13) % 256));
      await service.handle('writeBinary', { path: '/roundtrip.bin', data: bytes }, mockSocket);

      const iterable = await service.handle('readFileBinary', { path: '/roundtrip.bin', chunkSize: 200 }, mockSocket);
      const readBack = await collectBinary(iterable);
      expect(readBack).toEqual(bytes);
    });
  });

  describe('Unknown Methods', () => {
    it('should throw error for unknown method', async () => {
      await expect(
        service.handle('unknownMethod', {}, mockSocket)
      ).rejects.toMatchObject({
        code: ErrorCode.METHOD_NOT_FOUND,
        message: expect.stringContaining('Method not found'),
      });
    });
  });
});
