/**
 * Filesystem service - handles file operations with fossil-delta compression
 */

import * as fs from 'fs/promises';
import * as fsSync from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { applyDelta } from 'fossil-delta';
import writeFileAtomic from 'write-file-atomic';
import { AuthenticatedSocket, ErrorCode, JSONRPCError, createRPCError, linkOutsideRootError } from '../types.js';
import { parseFileSize } from '../config/config.js';
import { logFsRead, logFsWrite } from '../utils/logger.js';
import { hasParentSegment, isPathInside, linksStayInside, toRelativeClientPath, toRelativePosixPath } from '../utils/paths.js';

// A chunked upload (writeBinaryChunk calls, then writeBinary with its chunkId), held in memory until it is written
interface PendingUpload {
  chunks: Map<number, Buffer>;
  bytes: number;
  total: number;
  // The editor connection that sends it: its uploads go when it does
  connectionId: string;
  // Dropped when no chunk has come for a while
  timer: NodeJS.Timeout;
}

export class FilesystemService {
  // An upload with no chunk for this long has stopped arriving
  static UPLOAD_IDLE_MS = 2 * 60 * 1000;
  // All uploads together hold at most this much, or twice the largest file allowed if that is more
  static UPLOAD_TOTAL_MIN_BYTES = 100 * 1024 * 1024;
  // The editor sends 750 KB chunks; this leaves room for any chunk size it may use
  static UPLOAD_MAX_CHUNKS = 10000;

  private resolvedRootPath: string;
  private realRootPath: string | null = null;
  // Upload chunk buffers by device and chunkId (`${deviceId}\0${chunkId}`)
  private uploads: Map<string, PendingUpload> = new Map();
  private uploadBytes = 0;
  // Connections whose closing drops their uploads
  private uploadSockets: WeakSet<object> = new WeakSet();

  constructor(
    private rootPath: string,
    private config: any
  ) {
    // Resolve rootPath symlinks once during construction
    // This ensures consistent path comparisons in validatePath
    this.resolvedRootPath = path.resolve(rootPath);
  }

  /**
   * Get the real root path (following symlinks), cached after first call
   */
  private async getRealRootPath(): Promise<string> {
    if (!this.realRootPath) {
      this.realRootPath = await fs.realpath(this.rootPath);
    }
    return this.realRootPath;
  }

  /**
   * Handle filesystem RPC methods
   */
  async handle(method: string, params: any, socket: AuthenticatedSocket): Promise<any> {
    const deviceId = socket.data.deviceId;
    let result: any;
    let error: any;

    try {
      // Validate and sandbox path
      const safePath = FilesystemService.ACTS_ON_ENTRY.has(method) ? await this.validateEntryPath(params.path ?? '')
        : !params.path ? undefined
        : FilesystemService.READS_WITH_URL_SUFFIX.has(method) ? await this.validateReadPath(params.path)
        : await this.validatePath(params.path);

      switch (method) {
        case 'exists':
          result = await this.exists(safePath!);
          logFsRead(method, params, deviceId, true);
          return result;
        case 'readFile':
          result = await this.readFile(safePath!, params);
          logFsRead(method, params, deviceId, true, undefined, { size: result.size, encoding: result.encoding });
          return result;
        case 'stat':
          result = await this.stat(safePath!);
          logFsRead(method, params, deviceId, true, undefined, { size: result.size });
          return result;
        case 'readFileBinary':
          result = await this.readFileBinary(safePath!, params);
          logFsRead(method, params, deviceId, true, undefined,
            result.rangeLength !== undefined
              ? { size: result.size, offset: result.rangeOffset, length: result.rangeLength }
              : { size: result.size, totalChunks: result.totalChunks }
          );
          return result;
        case 'writeBinaryChunk':
          result = await this.storeUploadChunk(params, socket);
          return result;
        case 'writeBinary':
          result = await this.writeBinary(safePath!, params, deviceId);
          logFsWrite(method, params, deviceId, true, undefined, { size: result.size });
          return result;
        case 'write':
          result = await this.write(safePath!, params);
          logFsWrite(method, params, deviceId, true, undefined, { size: result.size });
          return result;
        case 'patchFile':
          result = await this.patchFile(safePath!, params);
          logFsWrite(method, params, deviceId, true, undefined, { size: result.size });
          return result;
        case 'getFileHash':
          result = await this.getFileHash(safePath!);
          logFsRead(method, params, deviceId, true, undefined, { hash: result.hash });
          return result;
        case 'remove':
          result = await this.remove(safePath!);
          logFsWrite(method, params, deviceId, true);
          return result;
        case 'mkdir':
          result = await this.mkdir(safePath!, false);
          logFsWrite(method, params, deviceId, true);
          return result;
        case 'mkdirp':
          result = await this.mkdir(safePath!, true);
          logFsWrite(method, params, deviceId, true);
          return result;
        case 'readdir':
          result = await this.readdir(safePath!, params);
          logFsRead(method, params, deviceId, true, undefined, { count: result.entries.length });
          return result;
        case 'readdirDeep':
          result = await this.readdirDeep(safePath!, params);
          logFsRead(method, params, deviceId, true, undefined, { count: result.length });
          return result;
        case 'bulkExists':
          result = await this.bulkExists(safePath!, params);
          logFsRead(method, params, deviceId, true, undefined, { count: result.length });
          return result;
        case 'lstat':
          result = await this.lstat(safePath!);
          logFsRead(method, params, deviceId, true, undefined, { isFile: result.isFile, isDirectory: result.isDirectory });
          return result;
        case 'mv':
          result = await this.mv(await this.validateEntryPath(params.src), await this.validateEntryPath(params.target), params.opts);
          logFsWrite(method, params, deviceId, true, undefined, { type: result });
          return result;
        case 'copy':
          result = await this.copy(await this.validatePath(params.oldpath), safePath!, params.opts);
          logFsWrite(method, params, deviceId, true, undefined, { type: result });
          return result;
        case 'rmdir':
          result = await this.rmdir(safePath!);
          logFsWrite(method, params, deviceId, true);
          return result;
        default:
          throw createRPCError(ErrorCode.METHOD_NOT_FOUND, `Method not found: fs.${method}`);
      }
    } catch (err) {
      error = err;
      // Determine if this was a read or write operation for logging
      const readOps = ['exists', 'readFile', 'getFileHash', 'readdir', 'readdirDeep', 'bulkExists', 'lstat', 'stat'];
      if (readOps.includes(method)) {
        logFsRead(method, params, deviceId, false, error);
      } else {
        logFsWrite(method, params, deviceId, false, error);
      }
      throw error;
    }
  }

  /**
   * Validate and sandbox path with symlink resolution
   * Prevents directory traversal and symlink escape attacks
   */
  private async validatePath(userPath: string): Promise<string> {
    // Editor paths are POSIX and rooted at the project ("/src/a.ts"). "#" and
    // "?" are ordinary file name characters here.
    const relative = toRelativeClientPath(userPath);

    // Prevent directory traversal
    if (hasParentSegment(relative)) {
      throw createRPCError(ErrorCode.INVALID_PATH, 'Invalid path: directory traversal not allowed');
    }

    // Resolve to absolute path
    const absolute = path.resolve(this.rootPath, relative);

    // Check if within root (before symlink resolution)
    if (!isPathInside(this.resolvedRootPath, absolute)) {
      throw createRPCError(ErrorCode.INVALID_PATH, 'Access denied: path outside root directory');
    }

    // Real root, in case rootPath itself contains symlinks like /tmp -> /private/tmp
    const realRoot = await this.getRealRootPath();
    const realPath = await fs.realpath(absolute).catch(() => null);
    if (realPath !== null && isPathInside(realRoot, realPath)) return realPath;
    // Leads outside the root: refused unless the config allows it. A new path
    // would be created wherever the links in its folders lead
    if (realPath === null ? await this.leadsOutsideRoot(absolute) : !this.followsLinksOutsideRoot()) {
      throw linkOutsideRootError();
    }
    // A new path stays as it is, so removing a dangling link removes the link
    if (realPath === null) return absolute;
    // Allowed to lead outside: keep the path in the project, which the editor knows
    return path.join(realRoot, relative);
  }

  /**
   * Reads that a preview can make for a URL, which may end in a cache-buster
   * or a fragment ("logo.png?b=1", "page.html#top"). Editors send those as
   * they are, so these reads fall back to the path before the "?" or "#"
   * when no file has the exact name. Writes, moves and deletes never do.
   */
  private static readonly READS_WITH_URL_SUFFIX = new Set([
    'exists', 'stat', 'lstat', 'readFile', 'readFileBinary', 'getFileHash',
  ]);

  private async validateReadPath(userPath: string): Promise<string> {
    const withoutSuffix = userPath.split('?')[0].split('#')[0];
    if (withoutSuffix === userPath) return this.validatePath(userPath);
    // A file with the exact name wins, and is checked like any other path
    const relative = toRelativeClientPath(userPath);
    const exists = !hasParentSegment(relative) &&
      await fs.lstat(path.resolve(this.rootPath, relative)).then(() => true, () => false);
    return this.validatePath(exists ? userPath : withoutSuffix);
  }

  /** Whether the config lets links in the project lead outside it (off unless turned on) */
  private followsLinksOutsideRoot(): boolean {
    return this.config?.followLinksOutsideRoot === true;
  }

  /** Whether a path's links lead outside the root, when the config doesn't allow that */
  private async leadsOutsideRoot(target: string): Promise<boolean> {
    return !this.followsLinksOutsideRoot() && !(await linksStayInside(await this.getRealRootPath(), target));
  }

  /**
   * Deleting and renaming act on a name in its folder, not on what the name
   * leads to: a link is removed or renamed as a link, and its target is left
   * alone wherever it is. These never take the root, which has no name here.
   */
  private static readonly ACTS_ON_ENTRY = new Set(['remove', 'rmdir']);

  /**
   * Validate a path for an operation on the name itself (delete, rename, and
   * the name to rename to). The folders leading to it are resolved and
   * sandboxed like any path, and the last name is kept as the editor gave
   * it, so a link stays the link and a case-only rename keeps its new case.
   */
  private async validateEntryPath(userPath: string): Promise<string> {
    const relative = toRelativeClientPath(userPath);
    if (hasParentSegment(relative)) {
      throw createRPCError(ErrorCode.INVALID_PATH, 'Invalid path: directory traversal not allowed');
    }

    const absolute = path.resolve(this.rootPath, relative);
    if (!isPathInside(this.resolvedRootPath, absolute)) {
      throw createRPCError(ErrorCode.INVALID_PATH, 'Access denied: path outside root directory');
    }
    // "/", "", "." and "/.." all name the root
    if (isPathInside(absolute, this.resolvedRootPath)) throw FilesystemService.rootError();

    const parent = toRelativePosixPath(this.resolvedRootPath, path.dirname(absolute));
    const entry = path.join(await this.validatePath(parent || '/'), path.basename(absolute));

    // A name the host reads as the root or a folder above it after all
    // (Windows drops trailing dots and spaces). A link there is only a link
    const stats = await fs.lstat(entry).catch(() => null);
    if (stats && !stats.isSymbolicLink()) {
      const real = await fs.realpath(entry).catch(() => null);
      if (real !== null && isPathInside(real, await this.getRealRootPath())) throw FilesystemService.rootError();
    }
    return entry;
  }

  private static rootError(): JSONRPCError {
    return createRPCError(ErrorCode.INVALID_PATH, 'Access denied: the root directory cannot be removed, moved or replaced');
  }

  /** Remove a file or a link. A link to a folder is a folder entry on Windows */
  private async unlinkEntry(entryPath: string): Promise<void> {
    try {
      await fs.unlink(entryPath);
    } catch (error: any) {
      if (error.code !== 'EPERM' && error.code !== 'EISDIR') throw error;
      // Never recursive: this takes a link or an empty folder, nothing else
      await fs.rmdir(entryPath).catch(() => { throw error; });
    }
  }

  /** Whether two paths that differ only in case name the same file */
  private async isSameFile(a: string, b: string): Promise<boolean> {
    if (a.toLowerCase() !== b.toLowerCase()) return false;
    try {
      const [statA, statB] = await Promise.all([fs.stat(a, { bigint: true }), fs.stat(b, { bigint: true })]);
      return statA.dev === statB.dev && statA.ino === statB.ino;
    } catch {
      return false;
    }
  }

  /**
   * Check if file/directory exists
   */
  private async exists(safePath: string): Promise<{ exists: boolean }> {
    try {
      await fs.access(safePath);
      return { exists: true };
    } catch {
      return { exists: false };
    }
  }

  /**
   * Check existence of multiple paths in parallel
   */
  private async bulkExists(basePath: string, params: any): Promise<number[]> {
    const { paths } = params;
    if (!Array.isArray(paths)) {
      throw createRPCError(ErrorCode.INVALID_PARAMS, 'paths must be an array');
    }

    // basePath is already validated/resolved by validatePath in handle()
    const realRoot = await this.getRealRootPath();

    // Validate and check all paths in parallel
    // Return 1/0 instead of true/false for bandwidth efficiency
    const results = await Promise.all(
      paths.map(async (relativePath: string) => {
        try {
          // Normalize relative path and prevent traversal
          const normalized = path.normalize(relativePath);
          if (hasParentSegment(normalized)) return 0;

          // Resolve against validated base path
          const absolute = path.resolve(basePath, normalized);

          // Ensure still within root
          if (!isPathInside(realRoot, absolute)) return 0;

          // Throws if it doesn't exist. Links leading outside count as missing
          const realPath = await fs.realpath(absolute);
          return isPathInside(realRoot, realPath) || this.followsLinksOutsideRoot() ? 1 : 0;
        } catch {
          return 0;
        }
      })
    );

    return results;
  }

  /**
   * Read file contents
   */
  private async stat(safePath: string): Promise<any> {
    try {
      const stats = await fs.stat(safePath);
      return {
        mode: stats.mode,
        size: stats.size,
        mtime: stats.mtimeMs,
        ctime: stats.ctimeMs,
        atimeMs: stats.atimeMs,
      };
    } catch (error: any) {
      if (error.code === 'ENOENT') {
        throw createRPCError(ErrorCode.FILE_NOT_FOUND, `File not found: ${safePath}`);
      }
      throw error;
    }
  }

  /**
   * Binary read — returns an async iterable of Buffer chunks.
   * ProxyClient detects the iterable and streams chunks to the client via __binaryChunk protocol.
   * File handle is opened once and held for the full iteration (atomic w.r.t. the file descriptor).
   */
  private async readFileBinary(safePath: string, params: any): Promise<any> {
    const CHUNK_SIZE = params.chunkSize || 750 * 1024;

    let stats: any;
    try {
      stats = await fs.stat(safePath);
    } catch (error: any) {
      if (error.code === 'ENOENT') {
        throw createRPCError(ErrorCode.FILE_NOT_FOUND, `File not found: ${safePath}`);
      }
      throw error;
    }

    const totalSize = stats.size;

    // Range read: iterable for a specific byte range (used by video streaming).
    // Chunked like the full-file path so no single message exceeds the relay limit.
    if (params.offset !== undefined) {
      const offset = params.offset as number;
      const rangeLength = Math.min(
        params.length !== undefined ? (params.length as number) : (totalSize - offset),
        totalSize - offset
      );
      if (offset < 0 || rangeLength < 0) {
        throw createRPCError(ErrorCode.INVALID_PARAMS, 'Invalid range parameters');
      }
      const totalChunks = Math.max(1, Math.ceil(rangeLength / CHUNK_SIZE));
      const iterable = {
        totalChunks,
        size: totalSize,
        rangeOffset: offset,
        rangeLength,
        async *[Symbol.asyncIterator]() {
          const fh = await fs.open(safePath, 'r');
          try {
            for (let i = 0; i < totalChunks; i++) {
              const chunkOffset = offset + i * CHUNK_SIZE;
              const chunkLength = Math.min(CHUNK_SIZE, rangeLength - i * CHUNK_SIZE);
              const buf = Buffer.alloc(chunkLength);
              if (chunkLength > 0) await fh.read(buf, 0, chunkLength, chunkOffset);
              yield buf;
            }
          } finally {
            await fh.close();
          }
        }
      };
      return iterable;
    }

    const totalChunks = Math.max(1, Math.ceil(totalSize / CHUNK_SIZE));

    // Return an async iterable. ProxyClient will detect [Symbol.asyncIterator] and stream chunks.
    const iterable = {
      totalChunks,
      size: totalSize,
      async *[Symbol.asyncIterator]() {
        const fh = await fs.open(safePath, 'r');
        try {
          for (let i = 0; i < totalChunks; i++) {
            const offset = i * CHUNK_SIZE;
            const length = Math.min(CHUNK_SIZE, totalSize - offset);
            const buf = Buffer.alloc(length);
            if (length > 0) await fh.read(buf, 0, length, offset);
            yield buf;
          }
        } finally {
          await fh.close();
        }
      }
    };
    return iterable;
  }

  /**
   * Store a single upload chunk from the client (chunked binary upload protocol).
   * Returns { received: index, total } so the client can confirm receipt.
   *
   * Chunks wait in memory for the writeBinary that names their chunkId. An
   * upload may hold no more than the largest file a write accepts, all uploads
   * together no more than uploadTotalLimit(); an upload past either is dropped
   * and refused. One whose chunks stop coming is dropped after UPLOAD_IDLE_MS,
   * and a connection's uploads go when it closes.
   */
  private async storeUploadChunk(params: any, socket: AuthenticatedSocket): Promise<any> {
    const deviceId = socket.data.deviceId;
    const { chunkId, index, total, data } = params;
    if (!chunkId || index === undefined || !total) {
      throw createRPCError(ErrorCode.INVALID_REQUEST, 'writeBinaryChunk: missing chunkId, index, or total');
    }
    if (typeof chunkId !== 'string' || chunkId.length > 200
      || !Number.isInteger(total) || total < 1 || total > FilesystemService.UPLOAD_MAX_CHUNKS
      || !Number.isInteger(index) || index < 0 || index >= total) {
      throw createRPCError(ErrorCode.INVALID_REQUEST, 'writeBinaryChunk: invalid chunkId, index, or total');
    }
    this.dropUploadsWhenClosed(socket);

    const key = FilesystemService.uploadKey(deviceId, chunkId);
    let upload = this.uploads.get(key);
    if (upload && upload.total !== total) {
      this.dropUpload(key);
      throw createRPCError(ErrorCode.INVALID_REQUEST, `writeBinaryChunk: chunk total changed for chunkId ${chunkId}`);
    }
    const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data ?? []);
    const added = chunk.length - (upload?.chunks.get(index)?.length ?? 0);

    // Not more than a write would accept, nor more than all uploads may hold
    const maxFileSize = parseFileSize(this.config.maxFileSize);
    if ((upload?.bytes ?? 0) + added > maxFileSize) {
      this.dropUpload(key);
      throw createRPCError(
        ErrorCode.FILE_TOO_LARGE,
        `File too large: the upload passed ${this.config.maxFileSize}`,
        { maxSize: maxFileSize }
      );
    }
    const totalLimit = this.uploadTotalLimit();
    if (this.uploadBytes + added > totalLimit) {
      this.dropUpload(key);
      throw createRPCError(
        ErrorCode.FILE_TOO_LARGE,
        `Too many uploads at once: more than ${totalLimit} bytes are waiting to be written. Try again when they are done`,
        { maxSize: totalLimit }
      );
    }

    if (!upload) {
      console.log(`📦 Binary upload: receiving ${total} chunks for chunkId ${chunkId}`);
      upload = { chunks: new Map(), bytes: 0, total, connectionId: socket.id, timer: undefined as any };
      this.uploads.set(key, upload);
    }
    upload.chunks.set(index, chunk);
    upload.bytes += added;
    this.uploadBytes += added;
    clearTimeout(upload.timer);
    upload.timer = setTimeout(() => {
      console.log(`📦 Binary upload dropped: no chunk for ${FilesystemService.UPLOAD_IDLE_MS / 1000}s (chunkId ${chunkId})`);
      this.dropUpload(key);
    }, FilesystemService.UPLOAD_IDLE_MS);
    upload.timer.unref?.();
    return { received: index, total };
  }

  private static uploadKey(deviceId: string, chunkId: string): string {
    return `${deviceId}\0${chunkId}`;
  }

  /** What all uploads together may hold */
  private uploadTotalLimit(): number {
    return Math.max(FilesystemService.UPLOAD_TOTAL_MIN_BYTES, 2 * parseFileSize(this.config.maxFileSize));
  }

  private dropUpload(key: string): void {
    const upload = this.uploads.get(key);
    if (!upload) return;
    clearTimeout(upload.timer);
    this.uploadBytes -= upload.bytes;
    this.uploads.delete(key);
  }

  /** The uploads a connection was sending go when it closes */
  private dropUploadsWhenClosed(socket: AuthenticatedSocket): void {
    if (this.uploadSockets.has(socket)) return;
    this.uploadSockets.add(socket);
    const connectionId = socket.id;
    socket.on('disconnect', () => {
      for (const [key, upload] of this.uploads) {
        if (upload.connectionId === connectionId) this.dropUpload(key);
      }
    });
  }

  /**
   * Binary write — receives either:
   * - A full buffer in params.data (small files, single Socket.IO binary attachment), or
   * - A chunkId referencing previously uploaded chunks (large files, chunked upload protocol).
   */
  private async writeBinary(safePath: string, params: any, deviceId: string): Promise<any> {
    let buffer: Buffer;
    if (params.chunkId) {
      // Assemble from uploaded chunks. The upload goes either way: the editor sends another under a new chunkId
      const key = typeof params.chunkId === 'string' ? FilesystemService.uploadKey(deviceId, params.chunkId) : '';
      const upload = this.uploads.get(key);
      if (!upload) {
        throw createRPCError(ErrorCode.INVALID_REQUEST, `writeBinary: no uploaded chunks found for chunkId ${params.chunkId}`);
      }
      this.dropUpload(key);
      const total = upload.total;
      const parts: Buffer[] = [];
      for (let i = 0; i < total; i++) {
        const part = upload.chunks.get(i);
        if (!part) {
          throw createRPCError(ErrorCode.INVALID_REQUEST, `writeBinary: missing chunk ${i} for chunkId ${params.chunkId}`);
        }
        parts.push(part);
      }
      buffer = Buffer.concat(parts);
      console.log(`✅ Binary upload assembled: ${buffer.length} bytes from ${total} chunks`);
    } else {
      buffer = Buffer.isBuffer(params.data) ? params.data : Buffer.alloc(0);
    }
    return this.write(safePath, { ...params, contents: buffer, encoding: 'binary' });
  }

  private async readFile(safePath: string, params: any): Promise<any> {
    try {
      const stats = await fs.stat(safePath);

      const encoding = params.encoding || 'utf8';

      // Range read: bypass maxFileSize limit since we only read a small chunk
      if (params.offset !== undefined) {
        const offset = params.offset as number;
        const length = Math.min(
          params.length !== undefined ? (params.length as number) : (stats.size - offset),
          stats.size - offset
        );
        if (offset < 0 || length <= 0) {
          throw createRPCError(ErrorCode.INVALID_PARAMS, 'Invalid range parameters');
        }
        const fh = await fs.open(safePath, 'r');
        try {
          const buf = Buffer.alloc(length);
          await fh.read(buf, 0, length, offset);
          return { buffer: buf, size: stats.size, offset, length, encoding: 'binary' };
        } finally {
          await fh.close();
        }
      }

      // Check file size limit for full reads
      const maxSize = parseFileSize(this.config.maxFileSize);
      if (stats.size > maxSize) {
        throw createRPCError(
          ErrorCode.FILE_TOO_LARGE,
          `File too large: ${stats.size} bytes (max: ${this.config.maxFileSize})`,
          { size: stats.size, maxSize }
        );
      }

      if (encoding === 'binary') {
        // Binary file - return buffer directly in response
        const buffer = await fs.readFile(safePath);
        const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');

        return {
          buffer,
          size: stats.size,
          mtime: stats.mtimeMs,
          encoding: 'binary',
          sha256,
        };
      } else {
        // Text file
        const contents = await fs.readFile(safePath, encoding);
        const contentsStr = typeof contents === 'string' ? contents : contents.toString('utf8');
        const sha256 = crypto.createHash('sha256').update(contentsStr, 'utf8').digest('hex');

        return {
          contents,
          size: stats.size,
          mtime: stats.mtimeMs,
          encoding,
          sha256,
        };
      }
    } catch (error: any) {
      if (error.code === 'ENOENT') {
        throw createRPCError(ErrorCode.FILE_NOT_FOUND, `File not found: ${safePath}`);
      }
      throw error;
    }
  }

  /**
   * Write file contents
   */
  private async write(safePath: string, params: any): Promise<any> {
    // Check if expectedHash provided (conflict detection)
    if (params.expectedHash) {
      const currentHash = await this.getFileHashValue(safePath);
      if (currentHash && currentHash !== params.expectedHash) {
        throw createRPCError(
          ErrorCode.WRITE_CONFLICT,
          'File was modified on server since last read',
          {
            expectedHash: params.expectedHash,
            currentHash,
          }
        );
      }
    }

    const encoding = params.encoding || 'utf8';
    const atomic = params.atomic || false;
    const data = typeof params.contents === 'string'
      ? FilesystemService.encodeText(params.contents, encoding, params.includeBOM === true)
      : params.contents;

    // Refuse oversized contents before writing, so the file keeps what it had
    const maxSize = parseFileSize(this.config.maxFileSize);
    const size = ArrayBuffer.isView(data) ? data.byteLength : 0;
    if (size > maxSize) {
      throw createRPCError(
        ErrorCode.FILE_TOO_LARGE,
        `File too large: ${size} bytes (max: ${this.config.maxFileSize})`,
        { size, maxSize }
      );
    }

    // Write file (atomic or regular)
    if (atomic) {
      await writeFileAtomic(safePath, data);
    } else {
      await fs.writeFile(safePath, data);
    }

    // Set executable if requested
    if (params.executable) {
      await fs.chmod(safePath, 0o755);
    }

    // Return metadata
    const stats = await fs.stat(safePath);

    const contents = await fs.readFile(safePath);
    const sha256 = crypto.createHash('sha256').update(contents).digest('hex');

    return {
      success: true,
      mtime: stats.mtimeMs,
      size: stats.size,
      sha256,
    };
  }

  /**
   * The bytes for text the editor saves in an encoding. Node has no UTF-16
   * BE, so that is UTF-16 LE with each pair swapped. With includeBOM, a UTF
   * encoding starts with a byte order mark, unless the text has one already.
   */
  private static encodeText(text: string, encoding: string, includeBOM: boolean): Buffer {
    if (includeBOM && /^utf/i.test(encoding) && !text.startsWith('\uFEFF')) {
      text = '\uFEFF' + text;
    }
    if (/^utf-?16be$/i.test(encoding)) return Buffer.from(text, 'utf16le').swap16();
    return Buffer.from(text, encoding as BufferEncoding);
  }

  /**
   * Apply fossil-delta patch to file
   */
  private async patchFile(safePath: string, params: any): Promise<any> {
    try {
      // Read current file
      const currentContents = await fs.readFile(safePath);

      // Verify base hash
      const currentHash = crypto.createHash('sha256').update(currentContents).digest('hex');
      if (currentHash !== params.baseHash) {
        throw createRPCError(
          ErrorCode.WRITE_CONFLICT,
          'Base hash mismatch - file was modified',
          {
            expectedHash: params.baseHash,
            currentHash,
          }
        );
      }

      // Apply fossil-delta patch
      const deltaBuffer = Buffer.from(params.delta);
      const patchedResult = applyDelta<Uint8Array>(currentContents, deltaBuffer);

      // Convert to Buffer if it's an array
      const patchedContents = Buffer.isBuffer(patchedResult)
        ? patchedResult
        : Buffer.from(patchedResult);

      // Verify final hash
      const finalHash = crypto.createHash('sha256').update(patchedContents).digest('hex');

      // Check if delta resulted in expected content (80% efficiency check happens client-side)
      if (params.newHash && finalHash !== params.newHash) {
        throw createRPCError(
          ErrorCode.DELTA_PATCH_FAILED,
          'Final hash mismatch - patch resulted in unexpected content',
          {
            expectedHash: params.newHash,
            actualHash: finalHash,
          }
        );
      }

      // Write file (atomic or regular). The patch gives the bytes, so the
      // encoding plays no part (and Node would reject one it lacks, as utf16be).
      const atomic = params.atomic || false;

      if (atomic) {
        await writeFileAtomic(safePath, patchedContents);
      } else {
        await fs.writeFile(safePath, patchedContents);
      }

      // Return metadata
      const stats = await fs.stat(safePath);
      return {
        success: true,
        finalHash,
        size: stats.size,
        mtime: stats.mtimeMs,
      };
    } catch (error: any) {
      if (error.code && error.message) {
        throw error; // Re-throw RPC errors
      }
      throw createRPCError(
        ErrorCode.DELTA_PATCH_FAILED,
        `Failed to apply delta patch: ${error.message}`,
        { reason: error.toString() }
      );
    }
  }

  /**
   * Get file hash
   */
  private async getFileHash(safePath: string): Promise<any> {
    const hash = await this.getFileHashValue(safePath);
    if (hash === null) {
      return { hash: null, size: 0, mtime: 0 };
    }
    const stats = await fs.stat(safePath);

    return {
      hash,
      size: stats.size,
      mtime: stats.mtimeMs,
    };
  }

  /**
   * Get file hash value (internal)
   */
  private async getFileHashValue(safePath: string): Promise<string | null> {
    try {
      const contents = await fs.readFile(safePath);
      return crypto.createHash('sha256').update(contents).digest('hex');
    } catch (error: any) {
      if (error.code === 'ENOENT') {
        return null;
      }
      throw error;
    }
  }

  /**
   * Remove file or directory
   * Returns success even if file doesn't exist (idempotent operation)
   */
  private async remove(safePath: string): Promise<{ success: boolean }> {
    try {
      // The entry itself: a link is removed as a link, whatever it points to
      const stats = await fs.lstat(safePath);
      if (stats.isDirectory()) {
        await fs.rm(safePath, { recursive: true, force: true });
      } else {
        await this.unlinkEntry(safePath);
      }
      return { success: true };
    } catch (error: any) {
      if (error.code === 'ENOENT') {
        // File doesn't exist - treat as already removed (idempotent)
        return { success: true };
      }
      throw error;
    }
  }

  /**
   * Create directory
   */
  private async mkdir(safePath: string, recursive: boolean): Promise<{ success: boolean }> {
    await fs.mkdir(safePath, { recursive });
    return { success: true };
  }

  /**
   * Read directory contents
   */
  private async readdir(safePath: string, params: any): Promise<any> {
    try {
      const entries = await fs.readdir(safePath);
      const result = [];

      const ignoreSet = new Set<string>(['.git', '.spck-editor', '.DS_Store']);
      for (const name of entries) {
        if (ignoreSet.has(name)) continue;

        const entryPath = path.join(safePath, name);
        let stats;
        try {
          stats = await fs.stat(entryPath);
        } catch {
          // Skip entries we can't stat, like System Volume Information in a
          // Windows drive root or a dangling link (as readdirDeep does)
          continue;
        }

        // Skip based on filters
        if (params.skipFiles && stats.isFile()) continue;
        else if (params.skipFolders && stats.isDirectory()) continue;

        // Return just the name string, not the object
        result.push(name);
      }

      return { entries: result };
    } catch (error: any) {
      if (error.code === 'ENOENT') {
        throw createRPCError(ErrorCode.FILE_NOT_FOUND, `Directory not found: ${safePath}`);
      }
      throw error;
    }
  }

  /**
   * Read directory recursively using breadth-first (level-order) traversal
   * Performance optimizations:
   * - matchPattern: Regex to filter paths (applied to full relative path)
   * - limit: Maximum number of results (files + folders combined)
   *
   * Breadth-first ensures top-level items are returned first, which is important
   * when using the limit parameter to get a representative sample of the directory.
   */
  private async readdirDeep(safePath: string, params: any): Promise<any> {
    try {
      const includeFiles = params.files !== false;  // Default true
      const includeFolders = params.folders !== false;  // Default true
      const limit = params.limit !== undefined && params.limit !== null
        ? parseInt(params.limit, 10)
        : null;

      // Compile regex pattern if provided (case-insensitive)
      let matchRegex: RegExp | null = null;
      if (params.matchPattern) {
        try {
          matchRegex = new RegExp(params.matchPattern, 'i');
        } catch (error: any) {
          throw createRPCError(ErrorCode.INVALID_PARAMS, `Invalid matchPattern regex: ${error.message}`);
        }
      }

      // Parse ignoreName into a Set
      const ignoreSet = new Set<string>(['.git', '.spck-editor']);
      if (params.ignoreName && typeof params.ignoreName === 'string') {
        params.ignoreName.split(':').forEach((name: string) => {
          if (name.trim()) {
            ignoreSet.add(name.trim());
          }
        });
      }

      const results: string[] = [];

      // Early exit if limit is 0
      if (limit === 0) {
        return [];
      }

      // Verify initial directory exists before starting traversal
      try {
        const stats = await fs.stat(safePath);
        if (!stats.isDirectory()) {
          throw createRPCError(ErrorCode.FILE_NOT_FOUND, `Not a directory: ${safePath}`);
        }
      } catch (error: any) {
        if (error.code === 'ENOENT') {
          throw createRPCError(ErrorCode.FILE_NOT_FOUND, `Directory not found: ${safePath}`);
        }
        throw error;
      }

      // Get real root path for relative path calculations
      // (safePath might be resolved real path if it was a symlink)
      const realRoot = await this.getRealRootPath();

      // Breadth-first traversal using a queue
      // Each folder remembers its real path and the folder it was reached
      // from, so a link that leads back to one of its own ancestors (a loop)
      // is listed but not entered
      type DirNode = { dir: string; real: string; parent: DirNode | null };
      let queue: DirNode[] = [{ dir: safePath, real: await fs.realpath(safePath), parent: null }];

      while (queue.length > 0 && (limit === null || results.length < limit)) {
        // Process current level
        const currentLevel = queue;
        queue = [];  // New queue for next level

        for (const node of currentLevel) {
          const currentPath = node.dir;
          // Early exit if limit reached
          if (limit !== null && results.length >= limit) {
            break;
          }

          let entries: fsSync.Dirent[];
          try {
            entries = await fs.readdir(currentPath, { withFileTypes: true });
          } catch (error: any) {
            // Skip subdirectories we can't read (but initial dir should have been validated)
            continue;
          }

          for (const entry of entries) {
            const name = entry.name;
            // Early exit if limit reached
            if (limit !== null && results.length >= limit) {
              break;
            }

            // Skip ignored names
            if (ignoreSet.has(name)) {
              continue;
            }

            const entryPath = path.join(currentPath, name);
            let stats;
            try {
              stats = await fs.stat(entryPath);
            } catch (error: any) {
              // Skip entries we can't stat
              continue;
            }

            if (stats.isDirectory()) {
              // Add to next level queue, unless it's a link leading outside the root or back up the path
              if (!entry.isSymbolicLink()) {
                queue.push({ dir: entryPath, real: path.join(node.real, name), parent: node });
              } else if (!(await this.leadsOutsideRoot(entryPath))) {
                const real = await fs.realpath(entryPath).catch(() => null);
                if (real !== null && !FilesystemService.leadsBackUp(real, node)) {
                  queue.push({ dir: entryPath, real, parent: node });
                }
              }

              // Convert to relative path using real root
              const outputPath = toRelativePosixPath(realRoot, entryPath);

              // Apply filter and check limit for folders
              if (includeFolders) {
                const matches = !matchRegex || matchRegex.test(outputPath);
                if (matches) {
                  results.push(outputPath);
                }
              }
            } else if (stats.isFile() && includeFiles) {
              // Convert to relative path using real root
              const outputPath = toRelativePosixPath(realRoot, entryPath);

              // Apply filter and check limit for files
              const matches = !matchRegex || matchRegex.test(outputPath);
              if (matches) {
                results.push(outputPath);
              }
            }
          }
        }
      }

      return results;
    } catch (error: any) {
      if (error.code === 'ENOENT') {
        throw createRPCError(ErrorCode.FILE_NOT_FOUND, `Directory not found: ${safePath}`);
      }
      throw error;
    }
  }

  /**
   * Whether a linked folder's real path is a folder that contains the one the
   * link sits in, or one the walk passed through to get there: entering it
   * would list the same folders again, without end.
   */
  private static leadsBackUp(real: string, from: { real: string; parent: any } | null): boolean {
    if (from && isPathInside(real, from.real)) return true;
    for (let node = from; node; node = node.parent) {
      if (node.real === real) return true;
    }
    return false;
  }

  /**
   * Get file metadata
   */
  private async lstat(safePath: string): Promise<any> {
    try {
      const stats = await fs.lstat(safePath);
      return {
        mode: stats.mode,
        size: stats.size,
        mtimeMs: stats.mtimeMs,
        ctimeMs: stats.ctimeMs,
        atimeMs: stats.atimeMs,
      };
    } catch (error: any) {
      if (error.code === 'ENOENT') {
        throw createRPCError(ErrorCode.FILE_NOT_FOUND, `File not found: ${safePath}`);
      }
      throw error;
    }
  }

  /**
   * Move/rename file or directory
   * Returns the type of the moved item ('file' or 'folder')
   */
  private async mv(srcPath: string, targetPath: string, opts: any = {}): Promise<string> {
    try {
      // Check source type before moving. A link has the type of what it
      // points to, as in listings; one that leads nowhere is still there to move
      const srcStats = await fs.stat(srcPath).catch(() => fs.lstat(srcPath));
      const type = srcStats.isDirectory() ? 'folder' : 'file';

      // Ensure target directory exists
      const targetDir = path.dirname(targetPath);
      try {
        await fs.access(targetDir);
      } catch (error: any) {
        if (error.code === 'ENOENT') {
          // Create target directory if it doesn't exist
          await fs.mkdir(targetDir, { recursive: true });
        }
      }

      // Check if target exists, unless that is the source in another case
      if (!opts.overwrite && !(await this.isSameFile(srcPath, targetPath))) {
        try {
          // The name itself, so a dangling link counts as taken
          await fs.lstat(targetPath);
          throw createRPCError(
            ErrorCode.INVALID_PATH,
            'Target already exists and overwrite is false'
          );
        } catch (error: any) {
          if (error.code !== 'ENOENT') throw error;
        }
      }

      await fs.rename(srcPath, targetPath);
      return type;
    } catch (error: any) {
      if (error.code === 'ENOENT') {
        // If this is a deletion (move to trash) and source doesn't exist, treat as already deleted
        if (opts.deletion) {
          return 'file'; // Return default type for deleted files
        }
        throw createRPCError(
          ErrorCode.FILE_NOT_FOUND,
          `Source file not found: ${srcPath} (attempting to move to ${targetPath})`
        );
      }
      throw error;
    }
  }

  /**
   * Copy file or directory
   * Returns the type of the copied item ('file' or 'folder')
   */
  private async copy(oldPath: string, newPath: string, opts: any = {}): Promise<string> {
    try {
      // Check source type before copying
      const srcStats = await fs.stat(oldPath);
      const type = srcStats.isDirectory() ? 'folder' : 'file';

      if (srcStats.isDirectory()) {
        // Copy directory recursively
        await this.copyDirectory(oldPath, newPath, opts);
      } else {
        // Copy file
        const flags = opts.overwrite ? 0 : fsSync.constants.COPYFILE_EXCL;
        await fs.copyFile(oldPath, newPath, flags);
      }

      return type;
    } catch (error: any) {
      if (error.code === 'ENOENT') {
        throw createRPCError(ErrorCode.FILE_NOT_FOUND, `Source file not found: ${oldPath}`);
      }
      if (error.code === 'EEXIST') {
        throw createRPCError(
          ErrorCode.INVALID_PATH,
          'Target already exists and overwrite is false'
        );
      }
      throw error;
    }
  }

  /**
   * Copy directory recursively (helper method)
   */
  private async copyDirectory(srcDir: string, destDir: string, opts: any = {}): Promise<void> {
    // Create destination directory
    await fs.mkdir(destDir, { recursive: true });

    // Read source directory
    const entries = await fs.readdir(srcDir, { withFileTypes: true });

    for (const entry of entries) {
      const srcPath = path.join(srcDir, entry.name);
      const destPath = path.join(destDir, entry.name);

      // Copying a link copies what it points to
      if (entry.isSymbolicLink() && await this.leadsOutsideRoot(srcPath)) {
        throw linkOutsideRootError();
      }

      if (entry.isDirectory()) {
        // Recursively copy subdirectory
        await this.copyDirectory(srcPath, destPath, opts);
      } else {
        // Copy file
        const flags = opts.overwrite ? 0 : fsSync.constants.COPYFILE_EXCL;
        await fs.copyFile(srcPath, destPath, flags);
      }
    }
  }

  /**
   * Remove directory
   * Returns success even if directory doesn't exist (idempotent operation)
   */
  private async rmdir(safePath: string): Promise<{ success: boolean }> {
    try {
      // A link to a folder is removed as a link; its folder stays
      if ((await fs.lstat(safePath)).isSymbolicLink()) {
        await this.unlinkEntry(safePath);
      } else {
        await fs.rmdir(safePath);
      }
      return { success: true };
    } catch (error: any) {
      if (error.code === 'ENOENT') {
        // Directory doesn't exist - treat as already removed (idempotent)
        return { success: true };
      }
      throw error;
    }
  }
}
