/**
 * Git service - executes command-line git operations
 */

import { spawn, execFileSync } from 'child_process';
import * as path from 'path';
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as crypto from 'crypto';
import { AuthenticatedSocket, ErrorCode, createRPCError, linkOutsideRootError } from '../types.js';
import { logGitRead, logGitWrite } from '../utils/logger.js';
import { hasParentSegment, isPathInside, linksStayInside, toRelativeClientPath } from '../utils/paths.js';
import { GitCommandError, classifyGitFailure } from '../utils/git-errors.js';
import { withEnglishGitMessages } from '../utils/git-locale.js';

// check-ignore refuses --literal-pathspecs, and reads a leading ":" as pathspec magic (":x" would be checked as
// "x"): "./" before such a name keeps it a file name
function literalIgnorePath(filepath: string): string {
  return filepath.startsWith(':') ? `./${filepath}` : filepath;
}

// The askpass script's secret for the Git run that started it (setupAskpass)
const ASKPASS_TOKEN_VAR = 'SPCK_ASKPASS_TOKEN';
// A prompt and the secret fit well within this
const ASKPASS_MAX_BODY = 64 * 1024;

// Whether a secret sent is the run's, in time that doesn't depend on where they differ
function sameSecret(sent: string, token: string): boolean {
  const a = Buffer.from(sent);
  const b = Buffer.from(token);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

interface ExecGitOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  input?: string;
  acceptExitCodes?: number[];
  binary?: boolean;
}

interface ExecGitResult {
  stdout: string;
  stderr: string;
  code: number;
  stdoutBuffer?: Buffer;
}

/**
 * Split paths into batches for separate git commands, each short enough for a
 * Windows command line (at most 32,767 characters).
 */
function batchPaths(paths: string[], maxLength = 30000): string[][] {
  const batches: string[][] = [];
  let batch: string[] = [];
  let length = 0;
  for (const file of paths) {
    // With the separating space, quotes, and escapes for quotes and backslashes
    const size = file.length + 3 + (file.match(/["\\]/g)?.length ?? 0);
    if (batch.length > 0 && length + size > maxLength) {
      batches.push(batch);
      batch = [];
      length = 0;
    }
    batch.push(file);
    length += size;
  }
  if (batch.length > 0) batches.push(batch);
  return batches;
}

/** Quote a path for sh. Git for Windows' sh reads Windows paths with forward slashes. */
function shellQuote(file: string): string {
  const posixPath = process.platform === 'win32' ? file.replace(/\\/g, '/') : file;
  return `'${posixPath.replace(/'/g, `'\\''`)}'`;
}

export class GitService {
  private submoduleCache: Map<string, { submodules: Array<{ name: string; path: string }>; timestamp: number }> = new Map();
  private static SUBMODULE_CACHE_TTL = 30000; // 30 seconds
  private gitRepoCache: Map<string, { isRepo: boolean; timestamp: number }> = new Map();
  private static GIT_REPO_CACHE_TTL = 30000; // 30 seconds
  private _hasCurl: boolean | null = null;
  private realRootPath: string | null = null;

  constructor(
    private rootPath: string,
    // filesystem.followLinksOutsideRoot: git may run in a linked folder outside the project
    private options: { followLinksOutsideRoot?: boolean } = {}
  ) {}

  /**
   * Check if curl is available on the system (cached)
   */
  private hasCurl(): boolean {
    if (this._hasCurl === null) {
      try {
        execFileSync('curl', ['--version'], { stdio: 'ignore' });
        this._hasCurl = true;
      } catch {
        this._hasCurl = false;
      }
    }
    return this._hasCurl;
  }

  /**
   * Check whether `dir` is inside a git working tree, with a short-lived cache.
   * Uses `acceptExitCodes: [128]` because for `rev-parse --is-inside-work-tree`
   * exit 128 unambiguously means "not in a git repo" — this is a pure query
   * with no other realistic 128 failure mode (no refs, no index, no lock).
   */
  async isGitRepo(dir: string): Promise<boolean> {
    const cached = this.gitRepoCache.get(dir);
    if (cached && Date.now() - cached.timestamp < GitService.GIT_REPO_CACHE_TTL) {
      return cached.isRepo;
    }
    const result = await this.execGit(['rev-parse', '--is-inside-work-tree'], { cwd: dir, acceptExitCodes: [128] });
    const isRepo = result.code === 0 && result.stdout.trim() === 'true';
    this.gitRepoCache.set(dir, { isRepo, timestamp: Date.now() });
    return isRepo;
  }

  /**
   * Get submodules for a directory, using a short-lived cache to avoid
   * repeated git submodule status calls during bulk operations.
   */
  private async getCachedSubmodules(dir: string): Promise<Array<{ name: string; path: string }>> {
    const cached = this.submoduleCache.get(dir);
    if (cached && Date.now() - cached.timestamp < GitService.SUBMODULE_CACHE_TTL) {
      return cached.submodules;
    }
    const { submodules } = await this.listSubmodules(dir);
    this.submoduleCache.set(dir, { submodules, timestamp: Date.now() });
    return submodules;
  }

  /**
   * Resolve the effective git working directory.
   * When gitRoot is provided (submodule path), resolve it relative to dir.
   */
  private resolveGitCwd(dir: string, gitRoot?: string): string {
    if (gitRoot) {
      const resolved = path.resolve(dir, gitRoot);
      // Security: ensure resolved path stays within dir
      if (!isPathInside(dir, resolved)) {
        throw createRPCError(ErrorCode.INVALID_PATH, 'Invalid gitRoot: path traversal not allowed');
      }
      return resolved;
    }
    return dir;
  }

  /**
   * Handle git RPC methods
   */
  async handle(method: string, params: any, socket: AuthenticatedSocket): Promise<any> {
    const deviceId = socket.data.deviceId;
    let result: any;
    let error: any;

    // Validate and resolve git directory
    const dir = this.validateGitDir(params.dir);
    // Resolve effective cwd for submodule support
    const gitCwd = this.resolveGitCwd(dir, params.gitRoot);
    await this.checkLinks(dir);
    if (gitCwd !== dir) await this.checkLinks(gitCwd);

    // Define read and write operations
    const readOps = ['readCommit', 'readObject', 'getHeadTree', 'getOidAtPath', 'listFiles', 'resolveRef',
                     'currentBranch', 'log', 'status', 'statusCounts', 'getConfig', 'listBranches', 'listTags',
                     'listRemotes', 'isIgnored', 'bulkIsIgnored', 'isInitialized', 'listSubmodules', 'requestAuth',
                     'getDefaultAuthor', 'listCommitsAndTags', 'findMergeBase'];
    const writeOps = ['add', 'remove', 'resetIndex', 'commit', 'setConfig', 'checkout', 'init',
                      'addRemote', 'deleteRemote', 'clearIndex', 'push', 'pull', 'fetch', 'clone', 'resetHead',
                      'branch', 'deleteBranch'];

    try {
      switch (method) {
        case 'readCommit':
          result = await this.readCommit(gitCwd, params);
          logGitRead(method, params, deviceId, true, undefined, { oid: params.oid });
          return result;
        case 'readObject':
          result = await this.readObject(gitCwd, params);
          logGitRead(method, params, deviceId, true, undefined, { oid: params.oid });
          return result;
        case 'getHeadTree':
          result = await this.getHeadTree(gitCwd, params);
          logGitRead(method, params, deviceId, true, undefined, { oid: result.oid });
          return result;
        case 'getOidAtPath':
          result = await this.getOidAtPath(gitCwd, params);
          logGitRead(method, params, deviceId, true, undefined, { path: params.path, oid: result.oid });
          return result;
        case 'listFiles':
          result = await this.listFiles(gitCwd, params);
          logGitRead(method, params, deviceId, true, undefined, { count: result.files.length });
          return result;
        case 'resolveRef':
          result = await this.resolveRef(gitCwd, params);
          logGitRead(method, params, deviceId, true, undefined, { ref: params.ref, oid: result.oid });
          return result;
        case 'currentBranch':
          result = await this.currentBranch(gitCwd, params);
          logGitRead(method, params, deviceId, true, undefined, { branch: result.branch });
          return result;
        case 'log':
          result = await this.log(gitCwd, params);
          logGitRead(method, params, deviceId, true, undefined, { commits: result.commits.length });
          return result;
        case 'status':
          result = await this.status(gitCwd, params);
          logGitRead(method, params, deviceId, true, undefined, { files: result.length });
          return result;
        case 'statusCounts':
          result = await this.statusCounts(gitCwd, params);
          logGitRead(method, params, deviceId, true, undefined, result);
          return result;
        case 'add':
          result = await this.add(gitCwd, params, socket);
          logGitWrite(method, params, deviceId, true, undefined, { count: params.filepaths?.length || 0 });
          return result;
        case 'remove':
          result = await this.remove(gitCwd, params, socket);
          logGitWrite(method, params, deviceId, true, undefined, { count: params.filepaths?.length || 0 });
          return result;
        case 'resetIndex':
          result = await this.resetIndex(gitCwd, params, socket);
          logGitWrite(method, params, deviceId, true);
          return result;
        case 'commit':
          result = await this.commit(gitCwd, params, socket);
          logGitWrite(method, params, deviceId, true, undefined, { oid: result.oid });
          return result;
        case 'getConfig':
          result = await this.getConfig(gitCwd, params);
          logGitRead(method, params, deviceId, true, undefined, { path: params.path });
          return result;
        case 'setConfig':
          result = await this.setConfig(gitCwd, params);
          logGitWrite(method, params, deviceId, true, undefined, { path: params.path });
          return result;
        case 'listBranches':
          result = await this.listBranches(gitCwd, params);
          logGitRead(method, params, deviceId, true, undefined, { count: result.branches.length });
          return result;
        case 'listTags':
          result = await this.listTags(gitCwd);
          logGitRead(method, params, deviceId, true, undefined, { count: result.tags.length });
          return result;
        case 'checkout':
          result = await this.checkout(gitCwd, params);
          logGitWrite(method, params, deviceId, true);
          return result;
        case 'init':
          result = await this.init(gitCwd, params);
          logGitWrite(method, params, deviceId, true);
          return result;
        case 'listRemotes':
          result = await this.listRemotes(gitCwd, params);
          logGitRead(method, params, deviceId, true, undefined, { count: result.remotes.length });
          return result;
        case 'addRemote':
          result = await this.addRemote(gitCwd, params);
          logGitWrite(method, params, deviceId, true, undefined, { remote: params.remote, url: params.url });
          return result;
        case 'deleteRemote':
          result = await this.deleteRemote(gitCwd, params);
          logGitWrite(method, params, deviceId, true, undefined, { remote: params.remote });
          return result;
        case 'clearIndex':
          result = await this.clearIndex(gitCwd, params);
          logGitWrite(method, params, deviceId, true);
          return result;
        case 'isIgnored':
          result = await this.isIgnored(gitCwd, params);
          logGitRead(method, params, deviceId, true, undefined, { filepath: params.filepath, ignored: result });
          return result;
        case 'bulkIsIgnored':
          result = await this.bulkIsIgnored(gitCwd, params);
          logGitRead(method, params, deviceId, true, undefined, { count: result.length });
          return result;
        case 'isInitialized':
          result = await this.isInitialized(gitCwd, params);
          logGitRead(method, params, deviceId, true, undefined, { initialized: result });
          return result;
        case 'listSubmodules':
          result = await this.listSubmodules(dir);
          logGitRead(method, params, deviceId, true, undefined, { count: result.submodules.length });
          return result;
        case 'requestAuth':
          // This is called by server to request credentials from client
          result = await this.requestAuth(socket, params);
          logGitRead(method, params, deviceId, true);
          return result;
        case 'getDefaultAuthor':
          result = await this.getDefaultAuthor(gitCwd);
          logGitRead(method, params, deviceId, true, undefined, result);
          return result;
        case 'listCommitsAndTags':
          result = await this.listCommitsAndTags(gitCwd, params);
          logGitRead(method, params, deviceId, true, undefined, { count: result.length });
          return result;
        case 'findMergeBase':
          result = await this.findMergeBase(gitCwd, params);
          logGitRead(method, params, deviceId, true, undefined, { count: result.length });
          return result;
        case 'push':
          result = await this.push(gitCwd, params, socket);
          logGitWrite(method, params, deviceId, true, undefined, { remote: params.remote });
          return result;
        case 'pull':
          result = await this.pull(gitCwd, params, socket);
          logGitWrite(method, params, deviceId, true, undefined, { remote: params.remote });
          return result;
        case 'fetch':
          result = await this.fetch(gitCwd, params, socket);
          logGitWrite(method, params, deviceId, true, undefined, { remote: params.remote });
          return result;
        case 'clone':
          result = await this.clone(gitCwd, params, socket);
          logGitWrite(method, params, deviceId, true, undefined, { url: params.url });
          return result;
        case 'resetHead':
          result = await this.resetHead(gitCwd, params, socket);
          logGitWrite(method, params, deviceId, true, undefined, { branch: params.branch, oid: params.oid });
          return result;
        case 'branch':
          result = await this.branch(gitCwd, params);
          logGitWrite(method, params, deviceId, true, undefined, { ref: params.ref, checkout: params.checkout });
          return result;
        case 'deleteBranch':
          result = await this.deleteBranch(gitCwd, params);
          logGitWrite(method, params, deviceId, true, undefined, { ref: params.ref });
          return result;
        default:
          throw createRPCError(ErrorCode.METHOD_NOT_FOUND, `Method not found: git.${method}`);
      }
    } catch (err: any) {
      error = err;
      // Log error based on operation type
      if (readOps.includes(method)) {
        logGitRead(method, params, deviceId, false, error);
      } else if (writeOps.includes(method)) {
        logGitWrite(method, params, deviceId, false, error);
      }

      if (error.code && error.message) {
        throw error; // Re-throw RPC errors
      }
      const reason = error instanceof GitCommandError ? error.reason : undefined;
      // The folder stopped being a repository: the editor's next check gets the answer from Git, not the cache
      if (reason === 'NotARepository') this.gitRepoCache.delete(gitCwd);
      throw createRPCError(
        ErrorCode.GIT_OPERATION_FAILED,
        `Git operation failed: ${error.message}`,
        { method, error: error.toString(), ...(reason ? { reason } : {}) }
      );
    }
  }

  /**
   * Validate git directory
   */
  private validateGitDir(dir: string): string {
    // Editor paths are POSIX and rooted at the project ("/src")
    const relative = toRelativeClientPath(dir);
    if (hasParentSegment(relative)) {
      throw createRPCError(ErrorCode.INVALID_PATH, 'Invalid path: directory traversal not allowed');
    }

    const absolute = path.resolve(this.rootPath, relative);
    if (!isPathInside(path.resolve(this.rootPath), absolute)) {
      throw createRPCError(ErrorCode.INVALID_PATH, 'Access denied: path outside root directory');
    }

    return absolute;
  }

  /** Refuse a folder whose links lead outside the project, unless the config allows it */
  private async checkLinks(dir: string): Promise<void> {
    if (this.options.followLinksOutsideRoot === true) return;
    this.realRootPath ??= await fs.promises.realpath(this.rootPath);
    if (!(await linksStayInside(this.realRootPath, dir))) throw linkOutsideRootError();
  }

  /**
   * Check a filename before it is given to git.
   * Every command given these names puts them after "--", so "-x" and "--help"
   * are files, not options, and runs with --literal-pathspecs, so ":x" is a
   * file, not pathspec magic (":/" would mean the whole repository), and
   * "[id]", "*" and "?" match only that file, not a pattern ("app/[id]/page.tsx"
   * would otherwise also match "app/i/page.tsx"). Names with control
   * characters are refused.
   */
  private sanitizeFilename(filename: string): string {
    // Reject newlines (could break git command parsing) - check before general control chars
    if (filename.includes('\n') || filename.includes('\r')) {
      throw createRPCError(
        ErrorCode.INVALID_PATH,
        'Invalid filename: contains newline characters'
      );
    }

    // Reject other control characters (including null bytes)
    if (/[\x00-\x1F\x7F]/.test(filename)) {
      throw createRPCError(
        ErrorCode.INVALID_PATH,
        'Invalid filename: contains control characters'
      );
    }

    return filename;
  }

  /**
   * Execute git command
   */
  private async execGit(args: string[], options: ExecGitOptions = {}): Promise<ExecGitResult> {
    return new Promise((resolve, reject) => {
      const git = spawn('git', args, {
        cwd: options.cwd,
        // The CLI reads Git's messages (conflicts, rejected pushes, sign-in prompts), so they are in English
        env: withEnglishGitMessages({ ...process.env, ...options.env }),
        stdio: options.input !== undefined ? ['pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe'],
      });

      let stdout = '';
      const stdoutChunks: Buffer[] = [];
      let stderr = '';

      if (git.stdout) {
        if (options.binary) git.stdout.on('data', (data: Buffer) => stdoutChunks.push(data));
        else git.stdout.setEncoding('utf8').on('data', (data: string) => { stdout += data; });
      }

      if (git.stderr) {
        git.stderr.on('data', (data) => {
          stderr += data.toString();
        });
      }

      git.on('error', (error) => {
        // Log full error server-side
        console.error('Failed to execute git:', {
          args,
          error: error.message,
          cwd: options.cwd,
        });
        // Send sanitized error to client
        reject(new Error('Failed to execute git command'));
      });

      git.on('close', (code, signal) => {
        // No exit code: a signal (a kill, the OOM killer) stopped Git before it
        // finished, so whatever it was doing may be half done
        if (code === null) {
          console.error('Git command was stopped:', { args, signal });
          const error = new GitCommandError(null, undefined, stdout + stderr);
          error.message = `Git command was stopped by ${signal || 'a signal'} before it finished`;
          reject(error);
          return;
        }
        const exitCode = code;
        if (exitCode !== 0 && !(options.acceptExitCodes && options.acceptExitCodes.includes(exitCode))) {
          // Log full output server-side for debugging
          console.error('Git command failed:', {
            args,
            code,
            stderr: stderr.substring(0, 500), // Truncate for logs
            stdout: stdout.substring(0, 500),
          });
          // Send sanitized error to client (no file paths from stderr/stdout):
          // only the reason, which the editor turns into its own message
          reject(new GitCommandError(code, classifyGitFailure(`${stderr}\n${stdout}`), stdout + stderr));
        } else {
          resolve({ stdout, stderr, code: exitCode, ...(options.binary ? { stdoutBuffer: Buffer.concat(stdoutChunks) } : {}) });
        }
      });

      if (options.input !== undefined && git.stdin) {
        // Git may exit before reading it all (nothing to commit); its exit code says why
        git.stdin.on('error', () => {});
        git.stdin.write(options.input);
        git.stdin.end();
      }
    });
  }

  /**
   * Read commit object
   */
  private async readCommit(dir: string, params: any): Promise<any> {
    const { stdout } = await this.execGit(['cat-file', 'commit', this.sanitizeRef(params.oid)], { cwd: dir });
    const commit = this.parseCommit(stdout);
    return {
      oid: params.oid,
      commit,
    };
  }

  /**
   * Parse commit object
   */
  private parseCommit(commitText: string): any {
    const lines = commitText.split('\n');
    const commit: any = {
      message: '',
      tree: '',
      parent: [],
      author: null,
      committer: null,
    };

    let i = 0;
    while (i < lines.length && lines[i] !== '') {
      const line = lines[i];
      if (line.startsWith('tree ')) {
        commit.tree = line.substring(5);
      } else if (line.startsWith('parent ')) {
        commit.parent.push(line.substring(7));
      } else if (line.startsWith('author ')) {
        commit.author = this.parseIdentity(line.substring(7));
      } else if (line.startsWith('committer ')) {
        commit.committer = this.parseIdentity(line.substring(10));
      }
      i++;
    }

    i++;
    commit.message = lines.slice(i).join('\n');

    return commit;
  }

  /**
   * Parse git identity (author/committer)
   */
  private parseIdentity(identityString: string): any {
    const match = identityString.match(/^(.+) <(.+)> (\d+) ([+-]\d{4})$/);
    if (!match) {
      // Log full identity string server-side for debugging
      console.error('Invalid git identity format:', identityString);
      // Send sanitized error to client
      throw new Error('Invalid git identity format');
    }

    return {
      name: match[1],
      email: match[2],
      timestamp: parseInt(match[3], 10),
      timezoneOffset: (parseInt(match[4], 10) / 100) * 60,
    };
  }

  /**
   * Read git object
   */
  private async readObject(dir: string, params: any): Promise<any> {
    const { oid, encoding } = params;
    const { stdoutBuffer } = await this.execGit(['cat-file', '-p', this.sanitizeRef(oid)], { cwd: dir, binary: true });
    const bytes = stdoutBuffer!;

    return {
      oid,
      ...(encoding ? { object: bytes.toString(encoding) } : { base64: bytes.toString('base64') }),
      format: 'content'
    };
  }

  /**
   * Get HEAD tree oid
   */
  private async getHeadTree(dir: string, _params: any): Promise<any> {
    return this.resolveRef(dir, { ref: 'HEAD^{tree}' });
  }

  /**
   * Get object ID at path in tree or index stage
   * @param dir - Git repository directory
   * @param params.path - File path to lookup
   * @param params.tree - Tree object ID to search in (e.g., HEAD tree)
   * @param params.stage - Index stage number (0=normal, 1=ancestor, 2=ours, 3=theirs during merge)
   */
  private async getOidAtPath(dir: string, params: any): Promise<any> {
    const { path, tree, stage } = params;

    try {
      // If stage is provided, read from git index at that stage
      if (stage !== undefined) {
        // NUL-delimited, so Git doesn't quote names like "café.txt"; literally, so ":x" and "[id]" are that file
        const { stdout } = await this.execGit(['--literal-pathspecs', 'ls-files', '-z', '--stage', '--', path], { cwd: dir });

        // Parse output: <mode> <hash> <stage> <path>
        // Example: "100644 abc123... 0	path/to/file.txt"
        const lines = stdout.split('\0').filter(l => l.trim());

        for (const line of lines) {
          const match = line.match(/^(\d+)\s+([a-f0-9]+)\s+(\d+)\t(.+)$/s);
          if (match) {
            const fileStage = parseInt(match[3], 10);
            const filePath = match[4];

            // Match both stage number and path
            if (fileStage === stage && filePath === path) {
              return { oid: match[2] };
            }
          }
        }

        return { oid: null };
      }

      // If tree is provided, read from tree object (original behavior)
      if (tree) {
        const { stdout } = await this.execGit(['--literal-pathspecs', 'ls-tree', this.sanitizeRef(tree), '--', path], { cwd: dir });
        const match = stdout.trim().match(/^(\d+)\s+(\w+)\s+([a-f0-9]+)\s+(.+)$/);
        if (match) {
          return { oid: match[3] };
        }
      }

      return { oid: null };
    } catch (error) {
      return { oid: null };
    }
  }

  /**
   * List files in ref
   */
  private async listFiles(dir: string, params: any): Promise<any> {
    const { ref } = params;
    try {
      // NUL-delimited, so Git doesn't quote names like "café.txt"
      const { stdout } = await this.execGit(
        ['ls-tree', '-r', '-z', '--name-only', ref ? this.sanitizeRef(ref) : 'HEAD'], { cwd: dir }
      );
      const files = stdout.split('\0').filter(f => f.trim());
      return { files };
    } catch (error) {
      return { files: [] };
    }
  }

  /**
   * Resolve ref to oid
   */
  private async resolveRef(dir: string, params: any): Promise<any> {
    const { ref } = params;
    try {
      // Missing refs (including an unset upstream or unborn HEAD) are routine.
      const { stdout, code } = await this.execGit(
        ['rev-parse', '--verify', '--quiet', '--end-of-options', ref],
        { cwd: dir, acceptExitCodes: [1] }
      );
      return { oid: code === 0 ? stdout.trim() : null };
    } catch (error) {
      return { oid: null };
    }
  }

  /**
   * Get current branch: null for a detached HEAD (symbolic-ref --quiet exits 1).
   * A read that fails otherwise (not a repository, a broken HEAD, Git stopped)
   * fails, rather than answer "no branch": the editor would take HEAD for
   * detached, and Checkout Commit would leave the branch where it was.
   */
  private async currentBranch(dir: string, params: any): Promise<any> {
    const args = params.fullname
      ? ['symbolic-ref', '--quiet', 'HEAD']
      : ['symbolic-ref', '--quiet', '--short', 'HEAD'];
    const { stdout, code } = await this.execGit(args, { cwd: dir, acceptExitCodes: [1] });
    return { branch: code === 0 ? stdout.trim() : null };
  }

  /**
   * Get commit history
   */
  private async log(dir: string, params: any): Promise<any> {
    const args = [
      'log',
      '--format=%H%n%T%n%P%n%an%n%ae%n%at%n%cn%n%ce%n%ct%n%B%n--END-COMMIT--',
      params.ref ? this.sanitizeRef(params.ref) : 'HEAD',
    ];

    if (params.depth) {
      // A number only: "-" + text would reach Git as an option, like --output=<file>
      const depth = Number(params.depth);
      if (!Number.isInteger(depth) || depth < 1) {
        throw createRPCError(ErrorCode.INVALID_PARAMS, 'depth must be a positive integer');
      }
      args.push(`--max-count=${depth}`);
    }

    const { stdout } = await this.execGit(args, { cwd: dir });
    const commits = [];
    const commitTexts = stdout.split('--END-COMMIT--\n').filter((t) => t.trim());

    for (const commitText of commitTexts) {
      const lines = commitText.trim().split('\n');
      commits.push({
        oid: lines[0],
        commit: {
          tree: lines[1],
          parent: lines[2] ? lines[2].split(' ') : [],
          author: {
            name: lines[3],
            email: lines[4],
            timestamp: parseInt(lines[5], 10),
            timezoneOffset: 0,
          },
          committer: {
            name: lines[6],
            email: lines[7],
            timestamp: parseInt(lines[8], 10),
            timezoneOffset: 0,
          },
          message: lines.slice(9).join('\n'),
        },
      });
    }

    return { commits };
  }

  /**
   * Get working directory status
   * Uses two git commands:
   * 1. With -uall for detailed untracked files
   * 2. With --ignored (no -uall) for rolled-up ignored directories
   */
  private async status(dir: string, params: any): Promise<any> {
    const filterFilepath = params?.filepath;

    // Run two git status commands in parallel
    const [untrackedResult, ignoredResult] = await Promise.all([
      // Get all untracked files individually with -uall
      this.execGit(['status', '--porcelain=v1', '-z', '-M', '-uall'], { cwd: dir }),
      // Get ignored files rolled up to directories (without -uall)
      this.execGit(['status', '--porcelain=v1', '-z', '--ignored'], { cwd: dir })
    ]);

    // Parse untracked files (exclude ignored files from this result)
    const untrackedFiles = await this.parseGitStatus(
      untrackedResult.stdout,
      dir,
      filterFilepath,
      new Set(['!!']) // Exclude ignored files
    );

    // Parse ignored files only
    const ignoredFiles = await this.parseGitStatus(
      ignoredResult.stdout,
      dir,
      filterFilepath,
      new Set(), // Include all
      new Set(['!!']) // Only include ignored files
    );

    // Merge results: untracked + ignored
    return [...untrackedFiles, ...ignoredFiles];
  }

  /**
   * Parse git status output into status array
   */
  private async parseGitStatus(
    stdout: string,
    dir: string,
    filterFilepath: string | undefined,
    excludeStatuses: Set<string> = new Set(),
    includeOnlyStatuses?: Set<string>
  ): Promise<Array<{ path: string; status: string }>> {
    const result: Array<{ path: string; status: string }> = [];
    const conflictCodes = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);

    // In NUL-delimited porcelain, renames and copies put the destination
    // first, followed by the source in its own record. The editor knows no
    // renames or copies: their destination was added (and may have changed
    // since), and a rename's source was deleted.
    const records = stdout.split('\0');
    const rows: Array<[string, string]> = [];
    for (let i = 0; i < records.length && records[i]; i++) {
      const gitStatus = records[i].slice(0, 2);
      const filepath = records[i].slice(3);
      if (/[RC]/.test(gitStatus)) {
        const source = records[++i];
        if (gitStatus[0] === 'R' || gitStatus[0] === 'C') {
          rows.push(['A' + gitStatus[1], filepath]);
          if (gitStatus[0] === 'R' && source) rows.push(['D ', source]);
          continue;
        }
      }
      rows.push([gitStatus, filepath]);
    }

    for (const [gitStatus, filepath] of rows) {
      // Skip excluded statuses
      if (excludeStatuses.has(gitStatus)) {
        continue;
      }

      // If includeOnlyStatuses is specified, only include those
      if (includeOnlyStatuses && !includeOnlyStatuses.has(gitStatus)) {
        continue;
      }

      // Skip if we're filtering for a specific filepath and this isn't it
      if (filterFilepath && filepath !== filterFilepath) {
        continue;
      }

      // Check if this is a conflict
      const isConflict = conflictCodes.has(gitStatus);

      // Direct mapping from git porcelain codes to status strings
      let status: string;
      switch (gitStatus) {
        // Untracked
        case '??':
          status = ' ?';
          break;
        case '!!':
          status = ' I';
          break;

        // Added
        case 'A ':
          status = 'A ';
          break;
        case 'AM':
          status = 'AM';
          break;
        case 'AD':
          status = 'AD';
          break;

        // Modified
        case 'M ':
          status = 'M ';
          break;
        case ' M':
          status = ' M';
          break;
        case 'MM':
          status = 'MM';
          break;

        // Deleted
        case 'D ':
          status = 'D ';
          break;
        case ' D':
          status = ' D';
          break;
        case 'MD':
          status = 'MD';
          break;

        // Renamed or copied in the working tree only (intent-to-add files)
        case ' R':
          status = ' R';
          break;
        case ' C':
          status = ' C';
          break;

        // Type changed
        case 'T ':
          status = 'T ';
          break;
        case ' T':
          status = ' T';
          break;

        // Conflicts (all marked with !)
        case 'DD':
        case 'AU':
        case 'UD':
        case 'UA':
        case 'DU':
        case 'AA':
        case 'UU':
          status = gitStatus;
          break;

        // No changes
        case '  ':
        default:
          status = '  ';
          break;
      }

      // Add conflict marker
      status += isConflict ? '!' : ' ';

      result.push({ path: filepath, status });
    }

    return result;
  }

  /**
   * Get status counts (conflicts, changes, fileCount)
   */
  private async statusCounts(dir: string, params: any): Promise<any> {
    const statusArray = await this.status(dir, params);
    let conflicts = 0;
    let changes = 0;

    for (const { status } of statusArray) {
      // Check for conflict marker (3rd character is '!')
      if (status[2] === '!') conflicts++;
      // Check for changes (not '  ')
      if (status.substring(0, 2) !== '  ') changes++;
    }

    return {
      conflicts,
      changes,
      fileCount: statusArray.length
    };
  }

  /**
   * Stage files
   */
  private async add(dir: string, params: any, socket: AuthenticatedSocket): Promise<{ success: boolean }> {
    // Skip if no files to add (prevents "No pathspec was given" error)
    if (!params.filepaths || params.filepaths.length === 0) {
      return { success: true };
    }

    // Sanitize filenames to prevent command injection
    const sanitizedPaths = params.filepaths.map((p: string) => this.sanitizeFilename(p));

    // Use -- separator to prevent filenames being interpreted as flags (command injection prevention)
    for (const batch of batchPaths(sanitizedPaths)) {
      await this.execGit(['--literal-pathspecs', 'add', '--', ...batch], { cwd: dir });
    }

    // Send change notification
    socket.broadcast.emit('rpc', {
      jsonrpc: '2.0',
      method: 'git.changed',
      params: { dir },
    });

    return { success: true };
  }

  /**
   * Remove files from index (git rm --cached)
   *
   * The editor asks for this to stage a file deleted from the working tree,
   * and to unstage a new file (one that is not in HEAD), and drops the paths
   * from the index whatever their content, as its own Git does. -f lets Git
   * drop a new file whose staged content differs from the file and from HEAD
   * (edited after staging); with --cached the working tree is left alone.
   * A path that is no longer in the index is passed over, so one stale path
   * doesn't stop the rest of the batch.
   */
  private async remove(dir: string, params: any, socket: AuthenticatedSocket): Promise<{ success: boolean }> {
    // Skip if no files to remove (prevents "No pathspec was given" error)
    if (!params.filepaths || params.filepaths.length === 0) {
      return { success: true };
    }

    // Sanitize filenames to prevent command injection
    const sanitizedPaths = params.filepaths.map((p: string) => this.sanitizeFilename(p));

    // Use -- separator to prevent filenames being interpreted as flags (command injection prevention)
    for (const batch of batchPaths(sanitizedPaths)) {
      await this.execGit(['--literal-pathspecs', 'rm', '--cached', '-f', '--ignore-unmatch', '--', ...batch], { cwd: dir });
    }

    // Send change notification
    socket.broadcast.emit('rpc', {
      jsonrpc: '2.0',
      method: 'git.changed',
      params: { dir },
    });

    return { success: true };
  }

  /**
   * Reset file(s) in index to match ref (git reset <ref> -- <filepath(s)>)
   */
  private async resetIndex(dir: string, params: any, socket: AuthenticatedSocket): Promise<{ success: boolean }> {
    const ref = params.ref ? this.sanitizeRef(params.ref) : 'HEAD';

    // Handle both single filepath and multiple filepaths
    if (params.filepaths && Array.isArray(params.filepaths)) {
      // Skip if no files to reset (prevents "No pathspec was given" error)
      if (params.filepaths.length === 0) {
        return { success: true };
      }

      // Sanitize filenames to prevent command injection
      const sanitizedPaths = params.filepaths.map((p: string) => this.sanitizeFilename(p));

      for (const batch of batchPaths(sanitizedPaths)) {
        await this.execGit(['--literal-pathspecs', 'reset', ref, '--', ...batch], { cwd: dir });
      }
    } else if (params.filepath) {
      // Reset single file (backward compatibility)
      const sanitizedPath = this.sanitizeFilename(params.filepath);
      await this.execGit(['--literal-pathspecs', 'reset', ref, '--', sanitizedPath], { cwd: dir });
    } else {
      return { success: true };
    }

    // Send change notification
    socket.broadcast.emit('rpc', {
      jsonrpc: '2.0',
      method: 'git.changed',
      params: { dir },
    });

    return { success: true };
  }

  /**
   * Create commit
   */
  private async commit(dir: string, params: any, socket: AuthenticatedSocket): Promise<any> {
    const env = {
      GIT_AUTHOR_NAME: params.author.name,
      GIT_AUTHOR_EMAIL: params.author.email,
      GIT_COMMITTER_NAME: params.author.name,
      GIT_COMMITTER_EMAIL: params.author.email,
    };

    // On stdin, as a long message would not fit on a Windows command line
    await this.execGit(['commit', '-F', '-'], { cwd: dir, env, input: String(params.message ?? '') });

    const { stdout } = await this.execGit(['rev-parse', 'HEAD'], { cwd: dir });
    const oid = stdout.trim();

    // Send change notification
    socket.broadcast.emit('rpc', {
      jsonrpc: '2.0',
      method: 'git.changed',
      params: { dir },
    });

    return { oid };
  }

  /**
   * Allowed git config key patterns.
   * Only these keys can be read or written via the RPC interface
   * to prevent injection of dangerous config like core.sshCommand.
   */
  private static ALLOWED_CONFIG_KEYS = new Set([
    'user.name',
    'user.email',
    'push.default',
    'pull.rebase',
    'pull.ff',
    'init.defaultBranch',
    'merge.ff',
  ]);

  /**
   * Allowed git config key prefixes for dynamic keys (e.g. remote.origin.url)
   */
  private static ALLOWED_CONFIG_PREFIXES = [
    'remote.',
    'branch.',
    'core.',
  ];

  /**
   * The keys in those sections that can also be changed. Others run commands
   * (core.fsmonitor, core.sshCommand, core.pager, core.hooksPath,
   * remote.<name>.uploadpack) or point git outside the project (core.worktree).
   */
  private static WRITABLE_SECTION_KEYS: Record<string, ReadonlySet<string>> = {
    'core.': new Set([
      'autocrlf', 'bare', 'checkstat', 'compression', 'eol', 'filemode', 'ignorecase', 'logallrefupdates',
      'loosecompression', 'precomposeunicode', 'quotepath', 'repositoryformatversion', 'safecrlf', 'symlinks', 'trustctime',
    ]),
    'remote.': new Set(['fetch', 'mirror', 'prune', 'prunetags', 'push', 'pushurl', 'skipdefaultupdate', 'skipfetchall', 'tagopt', 'url']),
    'branch.': new Set(['description', 'merge', 'pushremote', 'rebase', 'remote']),
  };

  /**
   * Validate that a git config key is allowed
   */
  private validateConfigKey(key: string, write = false): void {
    if (GitService.ALLOWED_CONFIG_KEYS.has(key)) {
      return;
    }
    for (const prefix of GitService.ALLOWED_CONFIG_PREFIXES) {
      if (typeof key !== 'string' || !key.startsWith(prefix)) continue;
      // Git ignores the case of the last part, the variable name
      const variable = key.slice(key.lastIndexOf('.') + 1).toLowerCase();
      if (!write || GitService.WRITABLE_SECTION_KEYS[prefix].has(variable)) {
        return;
      }
    }
    throw createRPCError(
      ErrorCode.INVALID_PARAMS,
      `Git config key not allowed: ${key}`
    );
  }

  /**
   * Get config value
   */
  private async getConfig(dir: string, params: any): Promise<any> {
    this.validateConfigKey(params.path);
    // Git returns exit code 1 if the config key doesn't exist.
    const { stdout, code } = await this.execGit(['config', '--get', params.path], {
      cwd: dir, acceptExitCodes: [1],
    });
    return { value: code === 0 ? stdout.trim() : undefined };
  }

  /**
   * Set config value
   */
  private async setConfig(dir: string, params: any): Promise<{ success: boolean }> {
    const { path, value, append } = params;
    this.validateConfigKey(path, true);

    if (value === undefined) {
      // Deleting an absent config entry is already satisfied (exit code 5).
      await this.execGit(['config', '--unset', path], { cwd: dir, acceptExitCodes: [5] });
    } else if (append) {
      // Append to existing value (for multi-valued config options)
      await this.execGit(['config', '--add', path, String(value)], { cwd: dir });
    } else {
      // Set/replace the value
      await this.execGit(['config', path, String(value)], { cwd: dir });
    }

    return { success: true };
  }

  private async listTags(dir: string): Promise<{ tags: string[] }> {
    const { stdout } = await this.execGit(['tag', '--list'], { cwd: dir });
    return { tags: stdout.split('\n').filter(Boolean) };
  }

  /**
   * List branches
   * When remote is specified, returns branch names without the remote prefix
   * to match isomorphic-git behavior (e.g. 'main' instead of 'origin/main')
   */
  private async listBranches(dir: string, params: any): Promise<any> {
    // Full ref names, not `git branch` output, which also lists a detached
    // HEAD ("(HEAD detached at 1a2b3c4)") and marks branches checked out in
    // other worktrees with "+ "
    const { stdout } = await this.execGit(
      ['for-each-ref', '--format=%(refname)', params.remote ? 'refs/remotes/' : 'refs/heads/'],
      { cwd: dir }
    );
    const prefix = params.remote ? `refs/remotes/${params.remote}/` : 'refs/heads/';

    const branches = stdout
      .split('\n')
      .filter((ref) => ref.startsWith(prefix))
      .map((ref) => ref.slice(prefix.length))
      // A remote's HEAD only points at its default branch
      .filter((name) => name && !(params.remote && name === 'HEAD'));

    return { branches };
  }

  /**
   * Validate a git ref (branch name, tag, or commit hash)
   * Rejects refs that could be interpreted as flags
   */
  private sanitizeRef(ref: string): string {
    if (!ref || typeof ref !== 'string') {
      throw createRPCError(ErrorCode.INVALID_PARAMS, 'Invalid ref: must be a non-empty string');
    }
    if (ref.startsWith('-')) {
      throw createRPCError(ErrorCode.INVALID_PARAMS, 'Invalid ref: cannot start with dash');
    }
    if (/[\x00-\x1F\x7F]/.test(ref)) {
      throw createRPCError(ErrorCode.INVALID_PARAMS, 'Invalid ref: contains control characters');
    }
    return ref;
  }

  /**
   * Checkout branch or commit
   */
  private async checkout(dir: string, params: any): Promise<{ success: boolean }> {
    const ref = this.sanitizeRef(params.ref);
    if (params.noUpdateHead) {
      // The files and the index move to ref and HEAD stays where it is (on its
      // branch), as the browser's isomorphic-git checkout does with noUpdateHead.
      // A two-tree read-tree is checkout without moving HEAD: it keeps local
      // changes that ref doesn't touch and refuses to overwrite the others,
      // unless forced.
      await this.execGit(
        params.force ? ['read-tree', '--reset', '-u', 'HEAD', ref] : ['read-tree', '-m', '-u', 'HEAD', ref],
        { cwd: dir }
      );
      return { success: true };
    }
    const args = ['checkout'];
    if (params.force) {
      args.push('--force');
    }
    args.push(ref);

    await this.execGit(args, { cwd: dir });

    return { success: true };
  }

  /**
   * Initialize repository
   */
  private async init(dir: string, params: any): Promise<{ success: boolean }> {
    if (!params.defaultBranch) {
      await this.execGit(['init'], { cwd: dir });
      return { success: true };
    }

    // Git before 2.28 has no --initial-branch and exits 129 (usage error)
    const { code } = await this.execGit(
      ['init', '--initial-branch', params.defaultBranch],
      { cwd: dir, acceptExitCodes: [129] }
    );
    if (code === 129) {
      // Do what it does by hand: point a new repository's unborn HEAD at the
      // branch, and leave HEAD alone when reinitializing an existing one.
      // Old symbolic-ref accepts any name, so check it as --initial-branch would.
      const ref = `refs/heads/${params.defaultBranch}`;
      await this.execGit(['check-ref-format', ref], { cwd: dir });
      const isNew = !fs.existsSync(path.join(dir, '.git'));
      await this.execGit(['init'], { cwd: dir });
      if (isNew) {
        await this.execGit(['symbolic-ref', 'HEAD', ref], { cwd: dir });
      }
    }
    return { success: true };
  }

  /**
   * List git remotes
   */
  private async listRemotes(dir: string, _params: any): Promise<any> {
    try {
      const { stdout } = await this.execGit(['remote', '-v'], { cwd: dir });
      const remotes: Array<{ remote: string; url: string }> = [];

      const lines = stdout.split('\n').filter(l => l.trim());
      const seen = new Set<string>();

      for (const line of lines) {
        const match = line.match(/^(\S+)\s+(\S+)\s+\(fetch\)$/);
        if (match && !seen.has(match[1])) {
          remotes.push({
            remote: match[1],
            url: match[2]
          });
          seen.add(match[1]);
        }
      }

      return { remotes };
    } catch (error) {
      return { remotes: [] };
    }
  }

  /**
   * Add git remote
   */
  private async addRemote(dir: string, params: any): Promise<{ success: boolean }> {
    const { remote, url } = params;
    await this.execGit(['remote', 'add', '--', this.sanitizeRef(remote), url], { cwd: dir });
    return { success: true };
  }

  /**
   * Delete git remote
   */
  private async deleteRemote(dir: string, params: any): Promise<{ success: boolean }> {
    const { remote } = params;
    await this.execGit(['remote', 'remove', this.sanitizeRef(remote)], { cwd: dir });
    return { success: true };
  }

  /**
   * Clear git index (remove cached files)
   */
  private async clearIndex(dir: string, _params: any): Promise<{ success: boolean }> {
    try {
      await this.execGit(['rm', '-r', '--cached', '-f', '.'], { cwd: dir });
      return { success: true };
    } catch (error) {
      // If no files in index, this is fine
      return { success: true };
    }
  }

  /**
   * Reset a branch HEAD to the given commit OID (git update-ref)
   */
  private async resetHead(dir: string, params: any, socket: AuthenticatedSocket): Promise<{ success: boolean }> {
    const { branch, oid } = params;
    const sanitizedBranch = this.sanitizeRef(branch);
    await this.execGit(['update-ref', `refs/heads/${sanitizedBranch}`, this.sanitizeRef(oid)], { cwd: dir });

    socket.broadcast.emit('rpc', {
      jsonrpc: '2.0',
      method: 'git.changed',
      params: { dir },
    });

    return { success: true };
  }

  private async branch(dir: string, params: any): Promise<{ success: boolean }> {
    const ref = this.sanitizeRef(params.ref);
    const args = params.checkout ? ['checkout', '-b', ref] : ['branch', ref];
    await this.execGit(args, { cwd: dir });
    return { success: true };
  }

  private async deleteBranch(dir: string, params: any): Promise<{ success: boolean }> {
    const ref = this.sanitizeRef(params.ref);
    await this.execGit(['branch', '-D', ref], { cwd: dir });
    return { success: true };
  }

  /**
   * Find which submodule a filepath belongs to (if any).
   * Returns the submodule path and the filepath relative to the submodule root.
   */
  private findSubmoduleForPath(
    filepath: string,
    submodules: Array<{ name: string; path: string }>
  ): { submodulePath: string; relativePath: string } | null {
    for (const sub of submodules) {
      if (filepath === sub.path || filepath.startsWith(sub.path + '/')) {
        const relativePath = filepath === sub.path ? '.' : filepath.slice(sub.path.length + 1);
        return { submodulePath: sub.path, relativePath };
      }
    }
    return null;
  }

  /**
   * Check if file is ignored by .gitignore
   * Handles files inside submodules by running check-ignore from the submodule dir
   */
  private async isIgnored(dir: string, params: any): Promise<boolean> {
    const { filepath } = params;

    if (!(await this.isGitRepo(dir))) return false;

    // Check if filepath is inside a submodule
    const submodules = await this.getCachedSubmodules(dir);
    if (submodules.length > 0) {
      const match = this.findSubmoduleForPath(filepath, submodules);
      if (match) {
        const subDir = path.join(dir, match.submodulePath);
        // Exit code 0 = ignored, exit code 1 = not ignored
        const result = await this.execGit(['check-ignore', '--', literalIgnorePath(match.relativePath)], { cwd: subDir, acceptExitCodes: [1] });
        return result.code === 0;
      }
    }

    // Exit code 0 = ignored, exit code 1 = not ignored
    const result = await this.execGit(['check-ignore', '--', literalIgnorePath(filepath)], { cwd: dir, acceptExitCodes: [1] });
    return result.code === 0;
  }

  /**
   * Run git check-ignore for a list of paths in a single directory.
   * Returns a Set of ignored paths.
   */
  private async checkIgnorePaths(cwd: string, filepaths: string[]): Promise<Set<string>> {
    if (filepaths.length === 0) return new Set();
    if (!(await this.isGitRepo(cwd))) return new Set();
    // Exit code 1 means none are ignored - this is expected. Git answers with the paths as given
    const given = new Map(filepaths.map((p) => [literalIgnorePath(p), p]));
    const result = await this.execGit(['check-ignore', '--stdin', '-z'], {
      cwd,
      input: [...given.keys()].join('\0') + '\0',
      acceptExitCodes: [1]
    });
    return new Set(result.stdout.split('\0').filter(p => p.length > 0).map((p) => given.get(p) ?? p));
  }

  /**
   * Check multiple files if they are ignored by .gitignore
   * Returns array of 1 (ignored) or 0 (not ignored) for bandwidth efficiency
   * Handles files inside submodules by routing check-ignore to the submodule dir
   */
  async bulkIsIgnored(dir: string, params: { filepaths: string[] }): Promise<number[]> {
    const { filepaths } = params;
    if (!Array.isArray(filepaths)) {
      throw createRPCError(ErrorCode.INVALID_PARAMS, 'filepaths must be an array');
    }

    if (filepaths.length === 0) {
      return [];
    }

    // Check for submodules to handle paths inside them
    const submodules = await this.getCachedSubmodules(dir);

    if (submodules.length === 0) {
      // No submodules, check all paths in the main repo
      const ignoredPaths = await this.checkIgnorePaths(dir, filepaths);
      return filepaths.map(fp => ignoredPaths.has(fp) ? 1 : 0);
    }

    // Group paths by main repo vs submodule
    const mainPaths: Array<{ index: number; filepath: string }> = [];
    const submoduleGroups: Map<string, Array<{ index: number; relativePath: string }>> = new Map();

    for (let i = 0; i < filepaths.length; i++) {
      const fp = filepaths[i];
      const match = this.findSubmoduleForPath(fp, submodules);
      if (match) {
        let group = submoduleGroups.get(match.submodulePath);
        if (!group) {
          group = [];
          submoduleGroups.set(match.submodulePath, group);
        }
        group.push({ index: i, relativePath: match.relativePath });
      } else {
        mainPaths.push({ index: i, filepath: fp });
      }
    }

    const results = Array.from({ length: filepaths.length }).fill(0) as number[];
    const promises: Promise<void>[] = [];

    // Check main repo paths
    if (mainPaths.length > 0) {
      const mainFilepaths = mainPaths.map(m => m.filepath);
      promises.push(
        this.checkIgnorePaths(dir, mainFilepaths).then(ignoredPaths => {
          for (let i = 0; i < mainPaths.length; i++) {
            results[mainPaths[i].index] = ignoredPaths.has(mainPaths[i].filepath) ? 1 : 0;
          }
        })
      );
    }

    // Check each submodule's paths from its own directory
    for (const [submodulePath, group] of submoduleGroups) {
      const subDir = path.join(dir, submodulePath);
      const subFilepaths = group.map(g => g.relativePath);
      promises.push(
        this.checkIgnorePaths(subDir, subFilepaths).then(ignoredPaths => {
          for (let i = 0; i < group.length; i++) {
            results[group[i].index] = ignoredPaths.has(group[i].relativePath) ? 1 : 0;
          }
        })
      );
    }

    await Promise.all(promises);
    return results;
  }

  /**
   * Check if directory is a git repository
   * Uses git rev-parse --is-inside-work-tree
   */
  private async isInitialized(dir: string, _params: any): Promise<boolean> {
    return this.isGitRepo(dir);
  }

  private async listCommitsAndTags(dir: string, params: any): Promise<string[]> {
    const start: string[] = params.start || [];
    const finish: string[] = params.finish || [];

    if (start.length === 0) return [];

    const args = [
      'rev-list',
      ...start.map(r => this.sanitizeRef(r)),
      ...finish.map(r => `^${this.sanitizeRef(r)}`),
    ];

    try {
      const { stdout } = await this.execGit(args, { cwd: dir });
      return stdout.split('\n').filter(l => l.trim());
    } catch {
      return [];
    }
  }

  private async findMergeBase(dir: string, params: any): Promise<string[]> {
    const oids: string[] = params.oids || [];
    if (oids.length === 0) return [];

    try {
      const { stdout } = await this.execGit(
        ['merge-base', '--all', '--octopus', ...oids.map(o => this.sanitizeRef(o))],
        { cwd: dir }
      );
      return stdout.split('\n').filter(l => l.trim());
    } catch {
      return [];
    }
  }

  /**
   * List git submodules
   * Uses git submodule status to detect submodules
   * Note: always runs from the main repo dir (not gitCwd)
   */
  private async listSubmodules(dir: string): Promise<{ submodules: Array<{ name: string; path: string }> }> {
    if (!(await this.isGitRepo(dir))) {
      return { submodules: [] };
    }
    try {
      const { stdout } = await this.execGit(['submodule', 'status'], { cwd: dir });
      const submodules: Array<{ name: string; path: string }> = [];
      const lines = stdout.split('\n').filter(l => l.trim());
      for (const line of lines) {
        // Format: " <sha1> <path> (<describe>)" or "-<sha1> <path>" (uninitialized)
        const match = line.match(/^[\s+-]?([a-f0-9]+)\s+(\S+)/);
        if (match) {
          const subPath = match[2];
          submodules.push({ name: subPath, path: subPath });
        }
      }
      return { submodules };
    } catch (error) {
      return { submodules: [] };
    }
  }

  /**
   * Get default author from git config
   */
  private async getDefaultAuthor(dir: string): Promise<{ name: string; email: string }> {
    let name = '';
    let email = '';
    try {
      const nameResult = await this.execGit(['config', 'user.name'], { cwd: dir, acceptExitCodes: [1] });
      if (nameResult.code === 0) name = nameResult.stdout.trim();
    } catch (_) { /* ignore */ }
    try {
      const emailResult = await this.execGit(['config', 'user.email'], { cwd: dir, acceptExitCodes: [1] });
      if (emailResult.code === 0) email = emailResult.stdout.trim();
    } catch (_) { /* ignore */ }
    return { name, email };
  }

  /**
   * Push to remote
   */
  private async push(dir: string, params: any, socket: AuthenticatedSocket): Promise<{ success: boolean }> {
    // A remote that starts with "-" would be an option, like --receive-pack=<command>
    const remote = this.sanitizeRef(params.remote || 'origin');
    const args = ['push'];
    if (params.force === true) args.push('--force');
    args.push(remote);

    if (params.remoteRef) {
      // Get current branch for the local side of the refspec
      const { stdout } = await this.execGit(['symbolic-ref', '--short', 'HEAD'], { cwd: dir });
      const currentBranch = stdout.trim();
      args.push(`${currentBranch}:${params.remoteRef}`);
    }

    await this.execGitWithAskpass(args, socket, { cwd: dir });

    // Send change notification
    socket.broadcast.emit('rpc', {
      jsonrpc: '2.0',
      method: 'git.changed',
      params: { dir },
    });

    return { success: true };
  }

  /**
   * Pull from remote
   */
  private async pull(dir: string, params: any, socket: AuthenticatedSocket): Promise<any> {
    // A remote that starts with "-" would be an option, like --upload-pack=<command>
    const remote = this.sanitizeRef(params.remote || 'origin');
    const args = ['pull'];

    if (params.fastForwardOnly) {
      args.push('--ff-only');
    } else {
      // Diverged branches merge, or rebase where the computer's Git is set to
      // (pull.rebase). Without --ff, Git 2.33+ refuses to choose when
      // pull.rebase isn't set, and pull.ff=only would refuse to merge.
      args.push('--ff', '--no-edit');
    }

    args.push(remote);

    if (params.ref) {
      args.push(this.sanitizeRef(params.ref));
    }

    const env: Record<string, string> = {};
    if (params.author) {
      env.GIT_AUTHOR_NAME = params.author.name;
      env.GIT_AUTHOR_EMAIL = params.author.email;
      env.GIT_COMMITTER_NAME = params.author.name;
      env.GIT_COMMITTER_EMAIL = params.author.email;
    }

    let result;
    try {
      result = await this.execGitWithAskpass(args, socket, { cwd: dir, env });
    } catch (error) {
      if (!(error instanceof GitCommandError && error.reason === 'MergeConflict')) throw error;
      if (await this.rebaseInProgress(dir)) {
        // The editor resolves conflicts in a merge, which a commit finishes; a
        // rebase needs git rebase --continue. Leave the branch as it was.
        await this.execGit(['rebase', '--abort'], { cwd: dir });
        throw new GitCommandError(error.exitCode, 'RebaseConflict');
      }
      // The merge stopped with conflicts for the user to resolve, as a local pull does
      socket.broadcast.emit('rpc', {
        jsonrpc: '2.0',
        method: 'git.changed',
        params: { dir },
      });
      return { alreadyMerged: false, fastForward: false, recursiveMerge: true, mergeCommit: false };
    }
    const output = result.stdout + result.stderr;

    // Parse output to determine merge type
    const alreadyMerged = /Already up[ -]to[ -]date|Current branch .* is up to date/.test(output);
    const fastForward = output.includes('Fast-forward');
    const recursiveMerge = !alreadyMerged && !fastForward;
    // Rebased onto the remote. Editors that don't know this say the branches were merged.
    const rebased = recursiveMerge && output.includes('Successfully rebased');

    // Send change notification
    socket.broadcast.emit('rpc', {
      jsonrpc: '2.0',
      method: 'git.changed',
      params: { dir },
    });

    return {
      alreadyMerged,
      fastForward,
      recursiveMerge,
      mergeCommit: recursiveMerge ? true : undefined,
      ...(rebased ? { rebased } : {}),
    };
  }

  /**
   * Whether a rebase stopped partway in this repository
   */
  private async rebaseInProgress(dir: string): Promise<boolean> {
    for (const name of ['rebase-merge', 'rebase-apply']) {
      const { stdout } = await this.execGit(['rev-parse', '--git-path', name], { cwd: dir });
      if (fs.existsSync(path.resolve(dir, stdout.trim()))) return true;
    }
    return false;
  }

  /**
   * Fetch from remote
   */
  private async fetch(dir: string, params: any, socket: AuthenticatedSocket): Promise<{ success: boolean }> {
    // A remote that starts with "-" would be an option, like --upload-pack=<command>
    const remote = this.sanitizeRef(params.remote || 'origin');

    await this.execGitWithAskpass(['fetch', remote], socket, { cwd: dir });

    // Send change notification
    socket.broadcast.emit('rpc', {
      jsonrpc: '2.0',
      method: 'git.changed',
      params: { dir },
    });

    return { success: true };
  }

  /**
   * Clone a repository
   */
  private async clone(dir: string, params: any, socket: AuthenticatedSocket): Promise<{ success: boolean }> {
    // Validate clone URL - reject dangerous transports
    const url = params.url;
    if (!url || typeof url !== 'string') {
      throw createRPCError(ErrorCode.INVALID_PARAMS, 'Clone URL is required');
    }
    if (/^ext::/i.test(url)) {
      throw createRPCError(ErrorCode.INVALID_PARAMS, 'ext:: transport is not allowed');
    }

    const args = ['clone', url, '.'];

    if (params.ref) {
      args.push('--branch', this.sanitizeRef(params.ref));
    }

    if (params.depth) {
      args.push('--depth', String(params.depth));
    }

    if (params.singleBranch) {
      args.push('--single-branch');
    }

    await this.execGitWithAskpass(args, socket, { cwd: dir });

    // Send change notification
    socket.broadcast.emit('rpc', {
      jsonrpc: '2.0',
      method: 'git.changed',
      params: { dir },
    });

    return { success: true };
  }

  /**
   * Run a git command that may ask for credentials, with askpass set up. If
   * the user cancels a prompt, the command stops there and fails as
   * AuthCancelled.
   */
  private async execGitWithAskpass(args: string[], socket: AuthenticatedSocket, options: ExecGitOptions = {}): Promise<ExecGitResult> {
    const askpass = await this.setupAskpass(socket);
    try {
      return await this.execGit(args, { ...options, env: { ...options.env, ...askpass.env } });
    } catch (error) {
      if (askpass.wasCancelled?.()) {
        throw new GitCommandError(error instanceof GitCommandError ? error.exitCode : null, 'AuthCancelled');
      }
      throw error;
    } finally {
      askpass.cleanup();
    }
  }

  /**
   * Set up an askpass mechanism for SSH/Git credential prompts.
   * Creates a temporary HTTP server and shell script that SSH_ASKPASS/GIT_ASKPASS
   * points to. When SSH or git needs a passphrase/password, it calls the script,
   * which forwards the prompt to the client via requestAuth.
   *
   * The server listens on 127.0.0.1, which every program on the machine can
   * reach, another user's or a web page's too. Only a request carrying this
   * run's secret raises a prompt: the secret is made for the run, handed to the
   * script in Git's environment (never on a command line or in a file), sent as
   * the first line of the request's body, and refused once the run has ended.
   */
  private async setupAskpass(socket: AuthenticatedSocket): Promise<{
    env: Record<string, string>;
    cleanup: () => void;
    wasCancelled?: () => boolean;
  }> {
    return new Promise((resolve, reject) => {
      let cancelled = false;
      let active = true;
      const token = crypto.randomBytes(32).toString('hex');
      const refuse = (res: http.ServerResponse) => {
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        res.end('');
      };
      const server = http.createServer((req, res) => {
        let body = '';
        let tooLong = false;
        req.on('data', (chunk: Buffer) => {
          // A prompt is a line: a body this long isn't the script's
          if (tooLong || body.length + chunk.length > ASKPASS_MAX_BODY) {
            tooLong = true;
            body = '';
            return;
          }
          body += chunk.toString();
        });
        req.on('end', async () => {
          // The run's secret, then the prompt. A request without it, or after the run, asks nothing (and doesn't
          // count as cancelling)
          const newline = body.indexOf('\n');
          if (tooLong || !active || newline === -1 || !sameSecret(body.slice(0, newline), token)) {
            refuse(res);
            return;
          }
          try {
            const prompt = body.slice(newline + 1) || 'Password:';
            const result = await this.requestAuth(socket, {
              prompt,
              type: 'askpass'
            });
            res.writeHead(200, { 'Content-Type': 'text/plain' });
            res.end(result?.password || '');
          } catch (err) {
            // Cancelled in the editor (or it couldn't ask). An error makes the
            // script exit non-zero, so Git and SSH stop rather than ask again.
            cancelled = true;
            refuse(res);
          }
        });
      });

      // Don't prevent Node.js from exiting
      server.unref();

      server.listen(0, '127.0.0.1', () => {
        const addr = server.address() as { port: number };
        const port = addr.port;
        const id = crypto.randomBytes(16).toString('hex');
        // A sh script on Windows too: Git for Windows runs #! scripts with its
        // own sh, as it does hooks. The prompt includes the user name from the
        // remote URL, and cmd.exe would run what follows a quote and & in it.
        const scriptPath = path.join(os.tmpdir(), `spck-askpass-${id}.sh`);
        const filesToClean = [scriptPath];
        let command: string;

        if (this.hasCurl()) {
          // Use curl directly — available on macOS, most Linux, and newer Windows.
          // -f: exit non-zero, printing nothing, when the prompt was cancelled.
          // The secret goes in through stdin (printf is built into sh, so it is on
          // no command line), then the prompt; --data-binary keeps the line break.
          command = `printf '%s\\n%s' "$${ASKPASS_TOKEN_VAR}" "$1" | ` +
            `curl -sf --max-time 0 -X POST --data-binary @- "http://127.0.0.1:${port}/askpass" 2>/dev/null`;
        } else {
          // Fallback to Node.js script (node is always available since we're running on it)
          const jsPath = path.join(os.tmpdir(), `spck-askpass-${id}.js`);
          fs.writeFileSync(jsPath, [
            `const h=require('http'),d=(process.env.${ASKPASS_TOKEN_VAR}||'')+'\\n'+(process.argv[2]||'');`,
            `const r=h.request({hostname:'127.0.0.1',port:${port},path:'/askpass',method:'POST',` +
              `headers:{'Content-Length':Buffer.byteLength(d)}},s=>{let b='';s.on('data',c=>b+=c);` +
              `s.on('end',()=>{if(s.statusCode!==200)process.exit(1);process.stdout.write(b)})});`,
            `r.on('error',()=>process.exit(1));`,
            `r.write(d);r.end();`,
            ''
          ].join('\n'));
          filesToClean.push(jsPath);
          command = `${shellQuote(process.execPath)} ${shellQuote(jsPath)} "$1"`;
        }
        fs.writeFileSync(scriptPath, `#!/bin/sh\n${command}\n`, { mode: 0o700 });

        const cleanup = () => {
          // A connection still open after the run gets no prompt with the secret either
          active = false;
          server.close();
          for (const f of filesToClean) {
            try { fs.unlinkSync(f); } catch (_) { /* ignore */ }
          }
        };

        resolve({
          env: {
            GIT_ASKPASS: scriptPath,
            SSH_ASKPASS: scriptPath,
            [ASKPASS_TOKEN_VAR]: token,
            SSH_ASKPASS_REQUIRE: 'force',
            DISPLAY: process.env.DISPLAY || ':0',
            GIT_TERMINAL_PROMPT: '0',
            // Git Credential Manager (part of Git for Windows) is asked before
            // askpass and would open its sign-in window on the host, which the
            // editor's user may not be at. Saved credentials still work.
            GCM_INTERACTIVE: 'never',
          },
          cleanup,
          wasCancelled: () => cancelled
        });
      });

      server.on('error', reject);
    });
  }

  /**
   * Request authentication from client (server-to-client RPC)
   */
  private async requestAuth(socket: AuthenticatedSocket, params: any): Promise<any> {
    return new Promise((resolve, reject) => {
      const requestId = Math.floor(Math.random() * Number.MAX_SAFE_INTEGER);

      // Set up one-time response listener (no timeout - wait indefinitely for user input)
      const responseHandler = (response: any) => {
        if (response.id === requestId) {
          stopListening();
          if (response.error) {
            reject(new Error(response.error.message));
          } else {
            resolve(response.result);
          }
        }
      };
      // The editor that was asked went away: no answer will come, so Git
      // stops at the prompt rather than waiting with it forever
      const disconnectHandler = () => {
        stopListening();
        reject(new Error('The editor disconnected'));
      };
      const stopListening = () => {
        socket.off('rpc', responseHandler);
        socket.off('disconnect', disconnectHandler);
      };

      socket.on('rpc', responseHandler);
      socket.on('disconnect', disconnectHandler);

      // Send request to client
      socket.emit('rpc', {
        jsonrpc: '2.0',
        method: 'git.requestAuth',
        params: {
          url: params.url,
          prompt: params.prompt,
          type: params.type,
          attempt: params.attempt || 1,
        },
        id: requestId,
      });
    });
  }
}
