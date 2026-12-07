import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
/**
 * Tests for GitService
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import * as http from 'http';
import * as crypto from 'crypto';
import { spawn } from 'child_process';
import { GitService } from '../GitService.js';
import { ErrorCode } from '../../types.js';

// Helper to execute git commands for test setup
async function execGit(args: string[], cwd: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const git = spawn('git', args, { cwd });
    let stdout = '';
    let stderr = '';

    git.stdout.on('data', (data) => (stdout += data.toString()));
    git.stderr.on('data', (data) => (stderr += data.toString()));

    git.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`Git failed: ${stderr}`));
      } else {
        resolve(stdout.trim());
      }
    });
  });
}

// Exit code of a git command; execGit above rejects on any failure
function gitExitCode(args: string[], cwd: string): Promise<number | null> {
  return new Promise((resolve) => {
    spawn('git', args, { cwd, stdio: 'ignore' }).on('close', (code) => resolve(code));
  });
}

// Like `git init -b main`, which needs Git 2.28
async function initRepoOnMain(cwd: string): Promise<void> {
  await execGit(['init'], cwd);
  await execGit(['symbolic-ref', 'HEAD', 'refs/heads/main'], cwd);
}

describe('GitService', () => {
  let service: GitService;
  let testRoot: string;
  let repoPath: string;
  let mockSocket: any;

  beforeEach(async () => {
    // Create temporary test directory
    testRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'git-test-'));
    repoPath = path.join(testRoot, 'repo');
    await fs.mkdir(repoPath);

    service = new GitService(testRoot);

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
    vi.restoreAllMocks();
    // Clean up test directory
    try {
      await fs.rm(testRoot, { recursive: true, force: true });
    } catch {}
  });

  describe('readObject', () => {
    it('preserves binary blob bytes across JSON transport', async () => {
      await execGit(['init'], repoPath);
      const bytes = Buffer.from([0, 255, 128, 192, 175, 13, 10]);
      await fs.writeFile(path.join(repoPath, 'binary.dat'), bytes);
      const oid = await execGit(['hash-object', '-w', 'binary.dat'], repoPath);
      const result = await service.handle('readObject', { dir: '/repo', oid }, mockSocket);
      const received = JSON.parse(JSON.stringify(result));
      expect(Buffer.from(received.base64, 'base64')).toEqual(bytes);
      const text = await service.handle('readObject', { dir: '/repo', oid, encoding: 'utf8' }, mockSocket);
      expect(text.object).toBe(bytes.toString('utf8'));
    });
  });

  describe('file names Git would quote', () => {
    it('finds the index entry and lists the file by its name', async () => {
      const name = 'café notes.txt';
      await execGit(['init'], repoPath);
      await execGit(['config', 'user.name', 'Test'], repoPath);
      await execGit(['config', 'user.email', 'test@example.com'], repoPath);
      await fs.writeFile(path.join(repoPath, name), 'text');
      await execGit(['add', '.'], repoPath);
      await execGit(['commit', '-m', 'add'], repoPath);
      const oid = await execGit(['rev-parse', `:${name}`], repoPath);

      expect(await service.handle('getOidAtPath', { dir: '/repo', path: name, stage: 0 }, mockSocket)).toEqual({ oid });
      expect(await service.handle('listFiles', { dir: '/repo' }, mockSocket)).toEqual({ files: [name] });
    });
  });

  describe('force push', () => {
    it('rejects a normal history rewrite and permits an explicit force push', async () => {
      const remote = path.join(testRoot, 'remote.git');
      await execGit(['init', '--bare', remote], testRoot);
      await initRepoOnMain(repoPath);
      await execGit(['config', 'user.name', 'Test'], repoPath);
      await execGit(['config', 'user.email', 'test@example.com'], repoPath);
      await fs.writeFile(path.join(repoPath, 'file.txt'), 'original\n');
      await execGit(['add', '.'], repoPath);
      await execGit(['commit', '-m', 'original'], repoPath);
      await execGit(['remote', 'add', 'origin', remote], repoPath);
      vi.spyOn(service as any, 'setupAskpass').mockResolvedValue({ env: {}, cleanup: vi.fn() });
      await service.handle('push', { dir: '/repo', remote: 'origin', remoteRef: 'main' }, mockSocket);
      await fs.writeFile(path.join(repoPath, 'file.txt'), 'remote work\n');
      await execGit(['commit', '-am', 'remote work'], repoPath);
      await service.handle('push', { dir: '/repo', remote: 'origin', remoteRef: 'main' }, mockSocket);
      const remoteHead = await execGit(['rev-parse', 'refs/heads/main'], remote);
      await execGit(['reset', '--hard', 'HEAD~1'], repoPath);
      await expect(service.handle('push', { dir: '/repo', remote: 'origin', remoteRef: 'main' }, mockSocket)).rejects.toBeDefined();
      expect(await execGit(['rev-parse', 'refs/heads/main'], remote)).toBe(remoteHead);
      await service.handle('push', { dir: '/repo', remote: 'origin', remoteRef: 'main', force: true }, mockSocket);
      expect(await execGit(['rev-parse', 'refs/heads/main'], remote)).toBe(await execGit(['rev-parse', 'HEAD'], repoPath));
    });
  });

  describe('askpass', () => {
    // Git's password prompt includes the user name from the remote URL
    const user = `a"&type nul>injected&rem $(touch injected)'`;

    function credentialFill(env: Record<string, string>): Promise<string> {
      return new Promise((resolve, reject) => {
        // Newer versions of Git percent-encode the user name in the prompt; older ones pass it as is
        const args = ['-c', 'credential.helper=', '-c', 'credential.sanitizePrompt=false', 'credential', 'fill'];
        const git = spawn('git', args, { cwd: repoPath, env: { ...process.env, ...env } });
        let stdout = '';
        let stderr = '';
        git.stdout.on('data', (data) => (stdout += data));
        git.stderr.on('data', (data) => (stderr += data));
        git.on('close', (code) => (code === 0 ? resolve(stdout) : reject(new Error(stderr))));
        git.stdin.end(`protocol=https\nhost=example.com\nusername=${user}\n\n`);
      });
    }

    it.each([['curl', true], ['node', false]])('passes the prompt to the editor unchanged, through %s', async (_name, curl) => {
      (service as any)._hasCurl = curl;
      const prompts: string[] = [];
      vi.spyOn(service as any, 'requestAuth').mockImplementation(async (_socket: unknown, params: any) => {
        prompts.push(params.prompt);
        return { password: 'secret' };
      });
      const { env, cleanup } = await (service as any).setupAskpass(mockSocket);
      try {
        expect(await credentialFill(env)).toContain('password=secret\n');
      } finally {
        cleanup();
      }
      expect(prompts).toEqual([`Password for 'https://${user}@example.com': `]);
      await expect(fs.access(path.join(repoPath, 'injected'))).rejects.toThrow();
    });

    it.each([['curl', true], ['node', false]])('stops Git at a cancelled prompt, through %s', async (_name, curl) => {
      (service as any)._hasCurl = curl;
      const requestAuth = vi.spyOn(service as any, 'requestAuth').mockRejectedValue(new Error('Authentication cancelled'));
      const askpass = await (service as any).setupAskpass(mockSocket);
      try {
        // An empty answer would let Git go on with an empty password
        await expect(credentialFill(askpass.env)).rejects.toThrow(/could not read Password/);
      } finally {
        askpass.cleanup();
      }
      expect(requestAuth).toHaveBeenCalledTimes(1);
      expect(askpass.wasCancelled()).toBe(true);
    });

    // The helper's server, on 127.0.0.1: every program on the machine can reach it
    async function askpassPort(env: Record<string, string>): Promise<number> {
      const script = await fs.readFile(env.GIT_ASKPASS, 'utf8');
      return Number(/127\.0\.0\.1:(\d+)/.exec(script)![1]);
    }

    function post(port: number, body: string): Promise<{ status: number | undefined; text: string }> {
      return new Promise((resolve, reject) => {
        const req = http.request({ hostname: '127.0.0.1', port, path: '/askpass', method: 'POST', agent: false }, (res) => {
          let text = '';
          res.on('data', (chunk) => (text += chunk));
          res.on('end', () => resolve({ status: res.statusCode, text }));
        });
        req.on('error', reject);
        req.end(body);
      });
    }

    it('asks the editor nothing for another program that reaches the helper without the run\'s secret', async () => {
      const requestAuth = vi.spyOn(service as any, 'requestAuth').mockResolvedValue({ password: 'secret' });
      const askpass = await (service as any).setupAskpass(mockSocket);
      try {
        const port = await askpassPort(askpass.env);
        // As the helper sent prompts before, without a secret
        expect(await post(port, 'Password for \'https://github.com\': ')).toEqual({ status: 403, text: '' });
        // A wrong secret, one of the same length, and another run's
        expect(await post(port, 'guess\nPassword:')).toEqual({ status: 403, text: '' });
        expect(await post(port, `${'0'.repeat(64)}\nPassword:`)).toEqual({ status: 403, text: '' });
        const other = await (service as any).setupAskpass(mockSocket);
        other.cleanup();
        expect(await post(port, `${other.env.SPCK_ASKPASS_TOKEN}\nPassword:`)).toEqual({ status: 403, text: '' });
        expect(requestAuth).not.toHaveBeenCalled();
        // Refusing them doesn't stop the run's own Git as a cancel would
        expect(askpass.wasCancelled()).toBe(false);
        expect(await post(port, `${askpass.env.SPCK_ASKPASS_TOKEN}\nPassword:`)).toEqual({ status: 200, text: 'secret' });
        expect(requestAuth).toHaveBeenCalledTimes(1);
      } finally {
        askpass.cleanup();
      }
    });

    it.each([['curl', true], ['node', false]])('gives each run its own secret, in the helper\'s environment only, through %s', async (_name, curl) => {
      (service as any)._hasCurl = curl;
      const first = await (service as any).setupAskpass(mockSocket);
      const second = await (service as any).setupAskpass(mockSocket);
      try {
        expect(first.env.SPCK_ASKPASS_TOKEN).toMatch(/^[0-9a-f]{64}$/);
        expect(second.env.SPCK_ASKPASS_TOKEN).not.toBe(first.env.SPCK_ASKPASS_TOKEN);
        // Not in the helper's files, which other programs can read, nor on a command line they start
        const dir = path.dirname(first.env.GIT_ASKPASS);
        const files = (await fs.readdir(dir)).filter((name) => name.startsWith('spck-askpass-'));
        for (const name of files) {
          expect(await fs.readFile(path.join(dir, name), 'utf8')).not.toContain(first.env.SPCK_ASKPASS_TOKEN);
        }
      } finally {
        first.cleanup();
        second.cleanup();
      }
    });

    it('asks nothing with the secret once its run has ended, on a connection still open', async () => {
      const requestAuth = vi.spyOn(service as any, 'requestAuth').mockResolvedValue({ password: 'secret' });
      const askpass = await (service as any).setupAskpass(mockSocket);
      const port = await askpassPort(askpass.env);
      const token = askpass.env.SPCK_ASKPASS_TOKEN;
      // A request begun during the run, finished after it
      const answer = new Promise<{ status: number | undefined; text: string }>((resolve, reject) => {
        const req = http.request({ hostname: '127.0.0.1', port, path: '/askpass', method: 'POST', agent: false }, (res) => {
          let text = '';
          res.on('data', (chunk) => (text += chunk));
          res.on('end', () => resolve({ status: res.statusCode, text }));
        });
        req.on('error', reject);
        req.write(token.slice(0, 10));
        setTimeout(() => {
          askpass.cleanup();
          req.end(`${token.slice(10)}\nPassword:`);
        }, 100);
      });
      expect(await answer).toEqual({ status: 403, text: '' });
      expect(requestAuth).not.toHaveBeenCalled();
      // And no new connection is taken
      await expect(post(port, `${token}\nPassword:`)).rejects.toThrow();
    });

    it('stops Git at a prompt when the editor that was asked disconnects', async () => {
      // A socket that keeps its listeners, and goes away once asked
      const listeners = new Map<string, Set<(...args: any[]) => void>>();
      const socket = {
        ...mockSocket,
        on: vi.fn((event: string, listener: (...args: any[]) => void) => {
          if (!listeners.has(event)) listeners.set(event, new Set());
          listeners.get(event)!.add(listener);
          return socket;
        }),
        off: vi.fn((event: string, listener: (...args: any[]) => void) => {
          listeners.get(event)?.delete(listener);
          return socket;
        }),
        emit: vi.fn((event: string, message: any) => {
          if (event === 'rpc' && message.method === 'git.requestAuth') {
            setTimeout(() => listeners.get('disconnect')?.forEach((listener) => listener('transport close')), 10);
          }
          return true;
        }),
      };
      const askpass = await (service as any).setupAskpass(socket);
      try {
        await expect(credentialFill(askpass.env)).rejects.toThrow(/could not read Password/);
      } finally {
        askpass.cleanup();
      }
      expect(askpass.wasCancelled()).toBe(true);
      // Nothing is left listening on the socket
      expect(listeners.get('rpc')?.size ?? 0).toBe(0);
      expect(listeners.get('disconnect')?.size ?? 0).toBe(0);
    });

    it('stops listening for a disconnect once the editor answers', async () => {
      const listeners = new Map<string, Set<(...args: any[]) => void>>();
      const socket = {
        ...mockSocket,
        on: vi.fn((event: string, listener: (...args: any[]) => void) => {
          if (!listeners.has(event)) listeners.set(event, new Set());
          listeners.get(event)!.add(listener);
          return socket;
        }),
        off: vi.fn((event: string, listener: (...args: any[]) => void) => {
          listeners.get(event)?.delete(listener);
          return socket;
        }),
        emit: vi.fn((event: string, message: any) => {
          if (event === 'rpc' && message.method === 'git.requestAuth') {
            setTimeout(() => listeners.get('rpc')?.forEach((listener) => listener({ id: message.id, result: { password: 'secret' } })), 10);
          }
          return true;
        }),
      };
      await expect((service as any).requestAuth(socket, { prompt: 'Password:', type: 'askpass' })).resolves.toEqual({ password: 'secret' });
      expect(listeners.get('rpc')?.size ?? 0).toBe(0);
      expect(listeners.get('disconnect')?.size ?? 0).toBe(0);
    });
  });

  describe('remote operations', () => {
    let remote: string;
    let other: string;

    async function setUser(cwd: string): Promise<void> {
      await execGit(['config', 'user.name', 'Test'], cwd);
      await execGit(['config', 'user.email', 'test@example.com'], cwd);
    }

    async function commitLine(cwd: string, from: string, to: string): Promise<void> {
      const file = path.join(cwd, 'notes.md');
      await fs.writeFile(file, (await fs.readFile(file, 'utf8')).replace(from, to));
      await execGit(['commit', '-am', `${from} -> ${to}`], cwd);
    }

    beforeEach(async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      // Leave out this computer's own Git settings, such as pull.rebase
      const globalConfig = path.join(testRoot, 'gitconfig');
      await fs.writeFile(globalConfig, '');
      vi.stubEnv('GIT_CONFIG_GLOBAL', globalConfig);
      remote = path.join(testRoot, 'remote.git');
      await execGit(['init', '--bare', remote], testRoot);
      await execGit(['symbolic-ref', 'HEAD', 'refs/heads/main'], remote);
      await initRepoOnMain(repoPath);
      await setUser(repoPath);
      await fs.writeFile(path.join(repoPath, 'notes.md'), 'one\ntwo\nthree\n');
      await execGit(['add', '.'], repoPath);
      await execGit(['commit', '-m', 'start'], repoPath);
      await execGit(['remote', 'add', 'origin', remote], repoPath);
      await execGit(['push', 'origin', 'main'], repoPath);
      other = path.join(testRoot, 'other');
      await execGit(['clone', remote, other], testRoot);
      await setUser(other);
    });

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it('merges diverged branches unless the pull is fast-forward only', async () => {
      await commitLine(other, 'three', 'three (remote)');
      await execGit(['push', 'origin', 'main'], other);
      await commitLine(repoPath, 'one', 'one (local)');
      const pull = (fastForwardOnly: boolean) =>
        service.handle('pull', { dir: '/repo', remote: 'origin', ref: 'main', fastForwardOnly }, mockSocket);

      await expect(pull(true)).rejects.toMatchObject({
        code: ErrorCode.GIT_OPERATION_FAILED,
        data: { reason: 'NotFastForward' },
      });
      // Turning fast-forward only off in the editor wins over pull.ff=only
      await execGit(['config', 'pull.ff', 'only'], repoPath);
      expect(await pull(false)).toEqual({ alreadyMerged: false, fastForward: false, recursiveMerge: true, mergeCommit: true });
      expect((await execGit(['rev-list', '--parents', '-n', '1', 'HEAD'], repoPath)).split(' ')).toHaveLength(3);
      expect(await fs.readFile(path.join(repoPath, 'notes.md'), 'utf8')).toBe('one (local)\ntwo\nthree (remote)\n');
    });

    it('rebases instead where the computer’s Git is set to rebase on pull', async () => {
      await commitLine(other, 'three', 'three (remote)');
      await execGit(['push', 'origin', 'main'], other);
      await commitLine(repoPath, 'one', 'one (local)');
      await execGit(['config', 'pull.rebase', 'true'], repoPath);
      const result = await service.handle('pull', { dir: '/repo', remote: 'origin', ref: 'main', fastForwardOnly: false }, mockSocket);
      expect(result).toEqual({ alreadyMerged: false, fastForward: false, recursiveMerge: true, mergeCommit: true, rebased: true });
      // One line of history, with the local commit on top of the remote's
      expect((await execGit(['rev-list', '--parents', '-n', '1', 'HEAD'], repoPath)).split(' ')).toHaveLength(2);
      expect(await execGit(['log', '-1', '--format=%s', 'HEAD~1'], repoPath)).toBe('three -> three (remote)');
      expect(await fs.readFile(path.join(repoPath, 'notes.md'), 'utf8')).toBe('one (local)\ntwo\nthree (remote)\n');
    });

    it('undoes a rebase that stops at conflicts, which the editor can’t finish', async () => {
      await commitLine(other, 'two', 'two (remote)');
      await execGit(['push', 'origin', 'main'], other);
      await commitLine(repoPath, 'two', 'two (local)');
      await execGit(['config', 'pull.rebase', 'true'], repoPath);
      const head = await execGit(['rev-parse', 'HEAD'], repoPath);
      await expect(service.handle('pull', { dir: '/repo', remote: 'origin', ref: 'main', fastForwardOnly: false }, mockSocket)).rejects.toMatchObject({
        code: ErrorCode.GIT_OPERATION_FAILED,
        data: { reason: 'RebaseConflict' },
      });
      expect(await execGit(['rev-parse', 'HEAD'], repoPath)).toBe(head);
      expect(await execGit(['status', '--porcelain'], repoPath)).toBe('');
    });

    it('stops at merge conflicts for the user to resolve', async () => {
      await commitLine(other, 'two', 'two (remote)');
      await execGit(['push', 'origin', 'main'], other);
      await commitLine(repoPath, 'two', 'two (local)');
      const result = await service.handle('pull', { dir: '/repo', remote: 'origin', ref: 'main', fastForwardOnly: false }, mockSocket);
      expect(result).toEqual({ alreadyMerged: false, fastForward: false, recursiveMerge: true, mergeCommit: false });
      expect(await execGit(['status', '--porcelain'], repoPath)).toBe('UU notes.md');
    });

    it('reports a push that needs a pull first', async () => {
      await commitLine(other, 'three', 'three (remote)');
      await execGit(['push', 'origin', 'main'], other);
      await commitLine(repoPath, 'one', 'one (local)');
      await expect(service.handle('push', { dir: '/repo', remote: 'origin', remoteRef: 'main' }, mockSocket)).rejects.toMatchObject({
        code: ErrorCode.GIT_OPERATION_FAILED,
        message: expect.not.stringContaining(remote),
        data: { reason: 'PushRejected' },
      });
    });

    describe('signing in', () => {
      let server: http.Server;
      let prompts: string[];

      beforeEach(async () => {
        // A Git server that turns down every request
        server = http.createServer((_req, res) => {
          res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="test"' });
          res.end();
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const { port } = server.address() as { port: number };
        // No saved credentials, and nothing saved to the system's store
        await execGit(['config', 'credential.helper', ''], repoPath);
        await execGit(['remote', 'set-url', 'origin', `http://127.0.0.1:${port}/repo.git`], repoPath);
        prompts = [];
      });

      afterEach(() => new Promise<void>((resolve) => server.close(() => resolve())));

      it('stops when the user cancels', async () => {
        vi.spyOn(service as any, 'requestAuth').mockImplementation(async (_socket: unknown, params: any) => {
          prompts.push(params.prompt);
          throw new Error('Authentication cancelled');
        });
        await expect(service.handle('fetch', { dir: '/repo', remote: 'origin' }, mockSocket)).rejects.toMatchObject({
          code: ErrorCode.GIT_OPERATION_FAILED,
          data: { reason: 'AuthCancelled' },
        });
        expect(prompts).toEqual([expect.stringMatching(/^Username for 'http:\/\/127\.0\.0\.1:\d+': $/)]);
      });

      it('reports credentials the server turns down', async () => {
        vi.spyOn(service as any, 'requestAuth').mockImplementation(async (_socket: unknown, params: any) => {
          prompts.push(params.prompt);
          return { password: 'wrong' };
        });
        await expect(service.handle('fetch', { dir: '/repo', remote: 'origin' }, mockSocket)).rejects.toMatchObject({
          code: ErrorCode.GIT_OPERATION_FAILED,
          data: { reason: 'AuthFailed' },
        });
        expect(prompts).toHaveLength(2);
      });
    });
  });

  describe('Path Validation', () => {
    it('should accept valid paths', async () => {
      await execGit(['init'], repoPath);

      const result = await service.handle(
        'currentBranch',
        { dir: '/repo' },
        mockSocket
      );

      // Should not throw error
      expect(result).toBeDefined();
    });

    it('should prevent directory traversal', async () => {
      await expect(
        service.handle('currentBranch', { dir: '../../../etc' }, mockSocket)
      ).rejects.toMatchObject({
        code: ErrorCode.INVALID_PATH,
        message: expect.stringContaining('directory traversal'),
      });
    });

    it('should reject a gitRoot in a sibling directory that shares the dir name as a prefix', async () => {
      await fs.mkdir(path.join(testRoot, 'repo2'));
      await execGit(['init'], path.join(testRoot, 'repo2'));

      await expect(
        service.handle('currentBranch', { dir: '/repo', gitRoot: '../repo2' }, mockSocket)
      ).rejects.toMatchObject({
        code: ErrorCode.INVALID_PATH,
        message: expect.stringContaining('gitRoot'),
      });
    });

    // A junction on Windows, which needs no admin rights (a plain symlink elsewhere)
    it('refuses a folder linked to outside the root, unless the config allows it', async () => {
      const outside = `${testRoot}-outside`;
      await fs.mkdir(outside);
      try {
        await initRepoOnMain(outside);
        await fs.symlink(outside, path.join(testRoot, 'link'), 'junction');
        await fs.symlink(outside, path.join(repoPath, 'link'), 'junction');
        const refused = { code: ErrorCode.INVALID_PATH, message: expect.stringContaining('followLinksOutsideRoot') };

        await expect(service.handle('currentBranch', { dir: '/link' }, mockSocket)).rejects.toMatchObject(refused);
        await expect(
          service.handle('currentBranch', { dir: '/repo', gitRoot: 'link' }, mockSocket)
        ).rejects.toMatchObject(refused);

        const allowed = new GitService(testRoot, { followLinksOutsideRoot: true });
        expect(await allowed.handle('currentBranch', { dir: '/link' }, mockSocket)).toEqual({ branch: 'main' });
      } finally {
        await fs.rm(outside, { recursive: true, force: true });
      }
    });

    it('should prevent access outside root', async () => {
      // Path validation clamps to root, so the directory just won't exist
      // This will result in a git error rather than a path validation error
      await expect(service.handle(
        'currentBranch',
        { dir: '/../../../../etc' },
        mockSocket
      )).rejects.toMatchObject({ code: ErrorCode.GIT_OPERATION_FAILED });
    });
  });

  describe('Git Operations - init', () => {
    it('should initialize a new repository', async () => {
      const result = await service.handle('init', { dir: '/repo' }, mockSocket);

      expect(result.success).toBe(true);

      // Verify .git directory was created
      const gitDir = path.join(repoPath, '.git');
      const stats = await fs.stat(gitDir);
      expect(stats.isDirectory()).toBe(true);
    });

    it('should initialize with custom default branch', async () => {
      await service.handle(
        'init',
        { dir: '/repo', defaultBranch: 'main' },
        mockSocket
      );

      const branch = await execGit(['symbolic-ref', '--short', 'HEAD'], repoPath);
      expect(branch).toBe('main');
    });

    describe('on Git before 2.28, which has no --initial-branch', () => {
      beforeEach(() => {
        const realExecGit = (service as any).execGit.bind(service);
        vi.spyOn(service as any, 'execGit').mockImplementation((args: any, options: any) =>
          args.includes('--initial-branch')
            ? Promise.resolve({ stdout: '', stderr: '', code: 129 })
            : realExecGit(args, options));
      });

      it('points the new repository at the default branch', async () => {
        await service.handle('init', { dir: '/repo', defaultBranch: 'main' }, mockSocket);

        expect(await execGit(['symbolic-ref', '--short', 'HEAD'], repoPath)).toBe('main');
      });

      it('rejects an invalid branch name without creating a repository', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});

        await expect(
          service.handle('init', { dir: '/repo', defaultBranch: 'a..b' }, mockSocket)
        ).rejects.toBeDefined();
        await expect(fs.stat(path.join(repoPath, '.git'))).rejects.toThrow();
      });

      it('leaves HEAD alone when reinitializing', async () => {
        await initRepoOnMain(repoPath);

        await service.handle('init', { dir: '/repo', defaultBranch: 'trunk' }, mockSocket);

        expect(await execGit(['symbolic-ref', '--short', 'HEAD'], repoPath)).toBe('main');
      });
    });
  });

  describe('Git Operations - currentBranch', () => {
    beforeEach(async () => {
      await execGit(['init'], repoPath);
      await execGit(['config', 'user.email', 'test@example.com'], repoPath);
      await execGit(['config', 'user.name', 'Test User'], repoPath);
      await fs.writeFile(path.join(repoPath, 'file.txt'), 'content');
      await execGit(['add', '.'], repoPath);
      await execGit(['commit', '-m', 'Initial commit'], repoPath);
    });

    it('should return current branch short name', async () => {
      const result = await service.handle(
        'currentBranch',
        { dir: '/repo' },
        mockSocket
      );

      expect(result.branch).toBeTruthy();
      expect(result.branch).not.toContain('refs/heads/');
    });

    it('should return full branch name when fullname is true', async () => {
      const result = await service.handle(
        'currentBranch',
        { dir: '/repo', fullname: true },
        mockSocket
      );

      expect(result.branch).toContain('refs/heads/');
    });

    it('should return null for detached HEAD', async () => {
      const errorLog = vi.spyOn(console, 'error');
      // Get commit hash and checkout to detach HEAD
      const oid = await execGit(['rev-parse', 'HEAD'], repoPath);
      await execGit(['checkout', oid], repoPath);

      const result = await service.handle(
        'currentBranch',
        { dir: '/repo' },
        mockSocket
      );

      expect(result.branch).toBeNull();
      expect(errorLog).not.toHaveBeenCalled();
    });

    // The editor shows its own message for a project folder that isn't a repository (or no longer is)
    it('says a folder is not a Git repository, for a read and for a change', async () => {
      await fs.mkdir(path.join(testRoot, 'plain'));
      await fs.writeFile(path.join(testRoot, 'plain', 'a.txt'), 'a');
      const notARepository = { code: ErrorCode.GIT_OPERATION_FAILED, data: expect.objectContaining({ reason: 'NotARepository' }) };
      for (const [method, params] of [
        ['currentBranch', {}], ['status', {}], ['log', {}], ['listBranches', {}], ['add', { filepaths: ['a.txt'] }],
        ['commit', { message: 'm', author: { name: 'Test', email: 'test@example.com' } }], ['fetch', { remote: 'origin' }],
      ] as const) {
        await expect(service.handle(method, { dir: '/plain', ...params }, mockSocket)).rejects.toMatchObject(notARepository);
      }
      // A remote that isn't one is still the remote's
      await expect(service.handle('fetch', { dir: '/repo', remote: path.join(testRoot, 'missing') }, mockSocket))
        .rejects.toMatchObject({ data: expect.objectContaining({ reason: 'RepositoryNotFound' }) });
    });

    // Its .git removed on the computer, a project still answered "initialized" from the cache, so the editor never offered to initialize it
    it('answers that a folder whose repository was removed is no longer one, after a command finds it gone', async () => {
      await fs.mkdir(path.join(testRoot, 'gone'));
      await execGit(['init', '-q'], path.join(testRoot, 'gone'));
      expect(await service.handle('isInitialized', { dir: '/gone' }, mockSocket)).toBe(true);
      await fs.rm(path.join(testRoot, 'gone', '.git'), { recursive: true, force: true });
      await expect(service.handle('status', { dir: '/gone' }, mockSocket))
        .rejects.toMatchObject({ data: expect.objectContaining({ reason: 'NotARepository' }) });
      expect(await service.handle('isInitialized', { dir: '/gone' }, mockSocket)).toBe(false);
    });

    // "No branch" made the editor take HEAD for detached: Checkout Commit then left the branch where it was
    it('fails, rather than answer no branch, when the branch cannot be read', async () => {
      await fs.mkdir(path.join(testRoot, 'plain'));
      await expect(service.handle('currentBranch', { dir: '/plain' }, mockSocket))
        .rejects.toMatchObject({ code: ErrorCode.GIT_OPERATION_FAILED });

      // A HEAD Git can't read
      await fs.writeFile(path.join(repoPath, '.git', 'HEAD'), 'not a ref\n');
      await expect(service.handle('currentBranch', { dir: '/repo' }, mockSocket))
        .rejects.toMatchObject({ code: ErrorCode.GIT_OPERATION_FAILED });
      await expect(service.handle('currentBranch', { dir: '/repo', fullname: true }, mockSocket))
        .rejects.toMatchObject({ code: ErrorCode.GIT_OPERATION_FAILED });
    });
  });

  describe('Git Operations - add', () => {
    beforeEach(async () => {
      await execGit(['init'], repoPath);
      await execGit(['config', 'user.email', 'test@example.com'], repoPath);
      await execGit(['config', 'user.name', 'Test User'], repoPath);
    });

    it('should stage single file', async () => {
      await fs.writeFile(path.join(repoPath, 'new.txt'), 'content');

      const result = await service.handle(
        'add',
        { dir: '/repo', filepaths: ['new.txt'] },
        mockSocket
      );

      expect(result.success).toBe(true);

      const status = await execGit(['status', '--porcelain'], repoPath);
      expect(status).toContain('A  new.txt');
    });

    it('should stage multiple files', async () => {
      await fs.writeFile(path.join(repoPath, 'file1.txt'), 'content1');
      await fs.writeFile(path.join(repoPath, 'file2.txt'), 'content2');

      await service.handle(
        'add',
        { dir: '/repo', filepaths: ['file1.txt', 'file2.txt'] },
        mockSocket
      );

      const status = await execGit(['status', '--porcelain'], repoPath);
      expect(status).toContain('file1.txt');
      expect(status).toContain('file2.txt');
    });

    // Windows limits a command line to 32,767 characters
    it('handles more files and a longer message than fit on a Windows command line', async () => {
      const folder = 'a-folder-with-a-long-name-to-fill-the-command-line';
      await fs.mkdir(path.join(repoPath, folder));
      const files = Array.from({ length: 600 }, (_, i) => `${folder}/file ${String(i).padStart(4, '0')}.txt`);
      expect(files.join(' ').length).toBeGreaterThan(32767);
      const staged = async () => (await execGit(['diff', '--cached', '--name-only'], repoPath)).split('\n').filter(Boolean);
      const write = (content: string) => Promise.all(files.map((file) => fs.writeFile(path.join(repoPath, file), content)));

      await write('first');
      await service.handle('add', { dir: '/repo', filepaths: files }, mockSocket);
      expect(await staged()).toHaveLength(600);

      const message = 'Add many files\n\n' + 'A long line in the body. '.repeat(1600).trim();
      expect(message.length).toBeGreaterThan(32767);
      await service.handle('commit', { dir: '/repo', message, author: { name: 'Test', email: 'test@example.com' } }, mockSocket);
      expect(await execGit(['log', '-1', '--format=%B'], repoPath)).toBe(message);

      await write('second');
      await execGit(['add', '.'], repoPath);
      await service.handle('resetIndex', { dir: '/repo', filepaths: files }, mockSocket);
      expect(await staged()).toHaveLength(0);

      await service.handle('remove', { dir: '/repo', filepaths: files }, mockSocket);
      expect(await staged()).toHaveLength(600);
    }, 60000);
  });

  describe('Git Operations - commit', () => {
    beforeEach(async () => {
      await execGit(['init'], repoPath);
      await execGit(['config', 'user.email', 'test@example.com'], repoPath);
      await execGit(['config', 'user.name', 'Test User'], repoPath);
      await fs.writeFile(path.join(repoPath, 'file.txt'), 'content');
      await execGit(['add', '.'], repoPath);
    });

    it('runs Git and its hooks with English messages, and the user\'s locale for the rest', async () => {
      const seen = path.join(testRoot, 'hook-env.txt');
      const hook = path.join(repoPath, '.git', 'hooks', 'pre-commit');
      await fs.writeFile(hook, `#!/bin/sh\nenv > "${seen.replace(/\\/g, '/')}"\n`);
      await fs.chmod(hook, 0o755);
      vi.stubEnv('LC_ALL', 'de_DE.UTF-8');
      vi.stubEnv('LANGUAGE', 'de');
      vi.stubEnv('LANG', 'fr_FR.UTF-8');
      try {
        await service.handle('commit', { dir: '/repo', message: 'With a hook', author: { name: 'A', email: 'a@example.com' } }, mockSocket);
      } finally {
        vi.unstubAllEnvs();
      }

      const lines = (await fs.readFile(seen, 'utf8')).split('\n');
      expect(lines).toContain('LC_MESSAGES=C');
      // The character set and the other categories are still the user's
      expect(lines).toContain('LC_CTYPE=de_DE.UTF-8');
      expect(lines).toContain('LC_TIME=de_DE.UTF-8');
      expect(lines).toContain('LANG=fr_FR.UTF-8');
      expect(lines.some(line => line.startsWith('LC_ALL='))).toBe(false);
      expect(lines.some(line => line.startsWith('LANGUAGE='))).toBe(false);
    });

    it('should create a commit', async () => {
      const result = await service.handle(
        'commit',
        {
          dir: '/repo',
          message: 'Test commit',
          author: {
            name: 'Test Author',
            email: 'author@example.com',
          },
        },
        mockSocket
      );

      expect(result.oid).toBeTruthy();
      expect(result.oid).toMatch(/^[0-9a-f]{40}$/);

      const commitMsg = await execGit(['log', '-1', '--format=%s'], repoPath);
      expect(commitMsg).toBe('Test commit');
    });

    it('should broadcast change notification', async () => {
      await service.handle(
        'commit',
        {
          dir: '/repo',
          message: 'Test commit',
          author: {
            name: 'Test Author',
            email: 'author@example.com',
          },
        },
        mockSocket
      );

      expect(mockSocket.broadcast.emit).toHaveBeenCalledWith(
        'rpc',
        expect.objectContaining({
          jsonrpc: '2.0',
          method: 'git.changed',
          params: { dir: expect.any(String) },
        })
      );
    });
  });

  describe('Git Operations - readCommit', () => {
    let commitOid: string;

    beforeEach(async () => {
      await execGit(['init'], repoPath);
      await execGit(['config', 'user.email', 'test@example.com'], repoPath);
      await execGit(['config', 'user.name', 'Test User'], repoPath);
      await fs.writeFile(path.join(repoPath, 'file.txt'), 'content');
      await execGit(['add', '.'], repoPath);
      await execGit(['commit', '-m', 'Test commit message'], repoPath);
      commitOid = await execGit(['rev-parse', 'HEAD'], repoPath);
    });

    it('should read commit object', async () => {
      const result = await service.handle(
        'readCommit',
        { dir: '/repo', oid: commitOid },
        mockSocket
      );

      expect(result.oid).toBe(commitOid);
      expect(result.commit).toMatchObject({
        message: expect.stringContaining('Test commit message'),
        tree: expect.stringMatching(/^[0-9a-f]{40}$/),
        parent: expect.any(Array),
        author: expect.objectContaining({
          name: expect.any(String),
          email: expect.any(String),
          timestamp: expect.any(Number),
        }),
        committer: expect.objectContaining({
          name: expect.any(String),
          email: expect.any(String),
          timestamp: expect.any(Number),
        }),
      });
    });

    it('should parse author and committer correctly', async () => {
      const result = await service.handle(
        'readCommit',
        { dir: '/repo', oid: commitOid },
        mockSocket
      );

      expect(result.commit.author.name).toBe('Test User');
      expect(result.commit.author.email).toBe('test@example.com');
      expect(result.commit.committer.name).toBe('Test User');
      expect(result.commit.committer.email).toBe('test@example.com');
    });
  });

  describe('Git Operations - log', () => {
    beforeEach(async () => {
      await execGit(['init'], repoPath);
      await execGit(['config', 'user.email', 'test@example.com'], repoPath);
      await execGit(['config', 'user.name', 'Test User'], repoPath);

      // Create multiple commits
      for (let i = 1; i <= 3; i++) {
        await fs.writeFile(path.join(repoPath, `file${i}.txt`), `content${i}`);
        await execGit(['add', '.'], repoPath);
        await execGit(['commit', '-m', `Commit ${i}`], repoPath);
      }
    });

    it('should return commit history', async () => {
      const result = await service.handle('log', { dir: '/repo' }, mockSocket);

      expect(result.commits).toHaveLength(3);
      expect(result.commits[0].commit.message).toContain('Commit 3');
      expect(result.commits[2].commit.message).toContain('Commit 1');
    });

    it('should limit history with depth parameter', async () => {
      const result = await service.handle(
        'log',
        { dir: '/repo', depth: 2 },
        mockSocket
      );

      expect(result.commits).toHaveLength(2);
    });

    it('should return commits in reverse chronological order', async () => {
      const result = await service.handle('log', { dir: '/repo' }, mockSocket);

      const messages = result.commits.map((c: any) => c.commit.message.trim());
      expect(messages).toEqual(['Commit 3', 'Commit 2', 'Commit 1']);
    });

    it('takes no option in place of a depth, remote or object id', async () => {
      const outside = path.join(testRoot, 'outside.txt');
      const marker = path.join(testRoot, 'ran');
      const invalid = { code: ErrorCode.INVALID_PARAMS };
      await expect(service.handle('log', { dir: '/repo', depth: `-output=${outside}` }, mockSocket)).rejects.toMatchObject(invalid);
      await expect(service.handle('fetch', { dir: '/repo', remote: `--upload-pack=touch ${marker}` }, mockSocket))
        .rejects.toMatchObject(invalid);
      await expect(service.handle('readObject', { dir: '/repo', oid: '--batch-all-objects' }, mockSocket)).rejects.toMatchObject(invalid);
      await expect(service.handle('addRemote', { dir: '/repo', remote: '-f', url: 'x' }, mockSocket)).rejects.toMatchObject(invalid);

      await expect(fs.access(outside)).rejects.toThrow();
      await expect(fs.access(marker)).rejects.toThrow();
      expect(await service.handle('isIgnored', { dir: '/repo', filepath: '-v' }, mockSocket)).toBe(false);
    });
  });

  describe('Git Operations - status', () => {
    beforeEach(async () => {
      await execGit(['init'], repoPath);
      await execGit(['config', 'user.email', 'test@example.com'], repoPath);
      await execGit(['config', 'user.name', 'Test User'], repoPath);
      await fs.writeFile(path.join(repoPath, 'committed.txt'), 'content');
      await execGit(['add', '.'], repoPath);
      await execGit(['commit', '-m', 'Initial'], repoPath);
    });

    it('should return empty array for clean working directory', async () => {
      const result = await service.handle(
        'status',
        { dir: '/repo' },
        mockSocket
      );

      expect(result).toEqual([]);
    });

    it('should show modified files in status', async () => {
      await fs.writeFile(path.join(repoPath, 'committed.txt'), 'modified');

      const result = await service.handle(
        'status',
        { dir: '/repo' },
        mockSocket
      );

      expect(result.length).toBeGreaterThan(0);
      expect(result[0].path).toBe('committed.txt');
      expect(result[0].status).toBeDefined();
    });

    it('returns actual file names for remote Git rows, including rename destinations', async () => {
      const filename = 'new café file.txt';
      const destination = 'renamed café file.txt';
      await fs.writeFile(path.join(repoPath, filename), 'untracked');
      await execGit(['mv', 'committed.txt', destination], repoPath);

      const statuses = await service.handle('status', { dir: '/repo' }, mockSocket);
      expect(statuses.map((item: { path: string }) => item.path).sort()).toEqual(['committed.txt', filename, destination]);
      const selected = await service.handle('status', { dir: '/repo', filepath: filename }, mockSocket);
      expect(selected).toEqual([{ path: filename, status: ' ? ' }]);
    });

    it('reports a rename as its source deleted and its destination added, with later edits', async () => {
      await execGit(['mv', 'committed.txt', 'renamed.txt'], repoPath);
      expect(await service.handle('status', { dir: '/repo' }, mockSocket)).toEqual([
        { path: 'renamed.txt', status: 'A  ' }, { path: 'committed.txt', status: 'D  ' },
      ]);

      await fs.appendFile(path.join(repoPath, 'renamed.txt'), ' edited');
      expect(await service.handle('status', { dir: '/repo' }, mockSocket)).toEqual([
        { path: 'renamed.txt', status: 'AM ' }, { path: 'committed.txt', status: 'D  ' },
      ]);
      expect(await service.handle('statusCounts', { dir: '/repo' }, mockSocket)).toEqual({
        conflicts: 0, changes: 2, fileCount: 2,
      });
    });

    it('should show new untracked files', async () => {
      await fs.writeFile(path.join(repoPath, 'new.txt'), 'content');

      const result = await service.handle(
        'status',
        { dir: '/repo' },
        mockSocket
      );

      expect(result.some((item: any) => item.path === 'new.txt')).toBe(true);
    });
  });

  describe('Git Operations - listBranches', () => {
    beforeEach(async () => {
      await execGit(['init'], repoPath);
      await execGit(['config', 'user.email', 'test@example.com'], repoPath);
      await execGit(['config', 'user.name', 'Test User'], repoPath);
      await fs.writeFile(path.join(repoPath, 'file.txt'), 'content');
      await execGit(['add', '.'], repoPath);
      await execGit(['commit', '-m', 'Initial'], repoPath);
    });

    it('should list local branches', async () => {
      await execGit(['checkout', '-b', 'feature'], repoPath);

      const result = await service.handle(
        'listBranches',
        { dir: '/repo' },
        mockSocket
      );

      expect(result.branches).toContain('feature');
    });

    it('should list lightweight and annotated tags', async () => {
      await execGit(['tag', 'release/v1'], repoPath);
      await execGit(['tag', '-a', 'v2', '-m', 'Release'], repoPath);
      await execGit(['pack-refs', '--all'], repoPath);
      const result = await service.handle('listTags', { dir: '/repo' }, mockSocket);
      expect(result.tags).toEqual(['release/v1', 'v2']);
    });

    it('should filter out empty lines', async () => {
      const result = await service.handle(
        'listBranches',
        { dir: '/repo' },
        mockSocket
      );

      expect(result.branches.every((b: string) => b.length > 0)).toBe(true);
    });

    it('lists only branches with a detached HEAD, and a remote’s branches without its HEAD', async () => {
      const head = await execGit(['rev-parse', 'HEAD'], repoPath);
      const current = await execGit(['symbolic-ref', '--short', 'HEAD'], repoPath);
      await execGit(['branch', 'feature'], repoPath);
      await execGit(['checkout', '--detach', 'HEAD'], repoPath);
      await execGit(['update-ref', 'refs/remotes/origin/main', head], repoPath);
      await execGit(['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main'], repoPath);
      await execGit(['update-ref', 'refs/remotes/upstream/other', head], repoPath);

      const local = await service.handle('listBranches', { dir: '/repo' }, mockSocket);
      expect(local.branches).toEqual(['feature', current].sort());
      const remote = await service.handle('listBranches', { dir: '/repo', remote: 'origin' }, mockSocket);
      expect(remote.branches).toEqual(['main']);
    });
  });

  describe('Git Operations - checkout', () => {
    beforeEach(async () => {
      await execGit(['init'], repoPath);
      await execGit(['config', 'user.email', 'test@example.com'], repoPath);
      await execGit(['config', 'user.name', 'Test User'], repoPath);
      await fs.writeFile(path.join(repoPath, 'file.txt'), 'content');
      await execGit(['add', '.'], repoPath);
      await execGit(['commit', '-m', 'Initial'], repoPath);
      await execGit(['checkout', '-b', 'develop'], repoPath);
    });

    it('should checkout branch', async () => {
      const defaultBranch = await execGit(['symbolic-ref', '--short', 'HEAD'], repoPath);

      await service.handle(
        'checkout',
        { dir: '/repo', ref: defaultBranch },
        mockSocket
      );

      const currentBranch = await execGit(['symbolic-ref', '--short', 'HEAD'], repoPath);
      expect(currentBranch).toBe(defaultBranch);
    });

    it('should checkout with force option', async () => {
      // Make uncommitted changes
      await fs.writeFile(path.join(repoPath, 'file.txt'), 'modified');

      const result = await service.handle(
        'checkout',
        { dir: '/repo', ref: 'HEAD', force: true },
        mockSocket
      );

      expect(result.success).toBe(true);
    });

    // Checkout Commit: the editor checks the commit out without updating HEAD,
    // then, with Update HEAD on, moves the branch it read before to the commit
    describe('without updating HEAD', () => {
      let first: string;
      let second: string;
      const git = (args: string[]) => execGit(args, repoPath);
      const checkoutCommit = (ref: string, extra: object = {}) =>
        service.handle('checkout', { dir: '/repo', ref, noUpdateHead: true, ...extra }, mockSocket);

      beforeEach(async () => {
        await fs.writeFile(path.join(repoPath, 'keep.txt'), 'kept');
        await git(['add', '.']);
        await git(['commit', '-m', 'Keep']);
        first = await git(['rev-parse', 'HEAD']);
        await fs.writeFile(path.join(repoPath, 'file.txt'), 'second');
        await fs.writeFile(path.join(repoPath, 'file2.txt'), 'new');
        await git(['add', '.']);
        await git(['commit', '-m', 'Second']);
        second = await git(['rev-parse', 'HEAD']);
      });

      it('moves the files and the index to the commit and leaves HEAD on its branch', async () => {
        await checkoutCommit(first);

        expect(await git(['symbolic-ref', '--short', 'HEAD'])).toBe('develop');
        expect(await git(['rev-parse', 'HEAD'])).toBe(second);
        expect(await fs.readFile(path.join(repoPath, 'file.txt'), 'utf8')).toBe('content');
        await expect(fs.access(path.join(repoPath, 'file2.txt'))).rejects.toThrow();
        // As in browser projects: the difference from the branch shows as staged
        expect((await git(['status', '--porcelain'])).split('\n').sort()).toEqual(['D  file2.txt', 'M  file.txt']);
      });

      it('with Update HEAD, moves the branch to the commit and keeps HEAD on it', async () => {
        const { branch } = await service.handle('currentBranch', { dir: '/repo' }, mockSocket);
        await checkoutCommit(first);
        await service.handle('resetHead', { dir: '/repo', branch, oid: first }, mockSocket);

        expect(await git(['symbolic-ref', '--short', 'HEAD'])).toBe('develop');
        expect(await git(['rev-parse', 'develop'])).toBe(first);
        expect(await git(['status', '--porcelain'])).toBe('');
        await expect(fs.access(path.join(repoPath, 'file2.txt'))).rejects.toThrow();
      });

      it('refuses to overwrite local changes, as a checkout does, and keeps those it does not touch', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        await fs.writeFile(path.join(repoPath, 'file.txt'), 'local edit');

        await expect(checkoutCommit(first)).rejects.toMatchObject({
          code: ErrorCode.GIT_OPERATION_FAILED,
          data: { reason: 'LocalChanges' },
        });
        expect(await fs.readFile(path.join(repoPath, 'file.txt'), 'utf8')).toBe('local edit');
        expect(await git(['rev-parse', 'HEAD'])).toBe(second);

        await git(['checkout', '--', 'file.txt']);
        await fs.writeFile(path.join(repoPath, 'keep.txt'), 'local edit');
        await fs.writeFile(path.join(repoPath, 'untracked.txt'), 'mine');
        await expect(checkoutCommit(first)).resolves.toEqual({ success: true });
        expect(await fs.readFile(path.join(repoPath, 'file.txt'), 'utf8')).toBe('content');
        expect(await fs.readFile(path.join(repoPath, 'keep.txt'), 'utf8')).toBe('local edit');
        expect(await fs.readFile(path.join(repoPath, 'untracked.txt'), 'utf8')).toBe('mine');
      });

      it('overwrites local changes when forced', async () => {
        await fs.writeFile(path.join(repoPath, 'file.txt'), 'local edit');

        await checkoutCommit(first, { force: true });

        expect(await fs.readFile(path.join(repoPath, 'file.txt'), 'utf8')).toBe('content');
        await expect(fs.access(path.join(repoPath, 'file2.txt'))).rejects.toThrow();
        expect(await git(['symbolic-ref', '--short', 'HEAD'])).toBe('develop');
      });
    });
  });

  describe('Git Operations - branch', () => {
    beforeEach(async () => {
      await execGit(['init'], repoPath);
      await execGit(['config', 'user.email', 'test@example.com'], repoPath);
      await execGit(['config', 'user.name', 'Test User'], repoPath);
      await fs.writeFile(path.join(repoPath, 'file.txt'), 'content');
      await execGit(['add', '.'], repoPath);
      await execGit(['commit', '-m', 'Initial'], repoPath);
    });

    it('should create a new branch', async () => {
      const result = await service.handle(
        'branch',
        { dir: '/repo', ref: 'feature' },
        mockSocket
      );

      expect(result.success).toBe(true);
      const branches = await execGit(['branch', '--list', 'feature'], repoPath);
      expect(branches.trim()).toContain('feature');
    });

    it('should create and checkout a branch when checkout is true', async () => {
      const result = await service.handle(
        'branch',
        { dir: '/repo', ref: 'new-feature', checkout: true },
        mockSocket
      );

      expect(result.success).toBe(true);
      const currentBranch = await execGit(['symbolic-ref', '--short', 'HEAD'], repoPath);
      expect(currentBranch).toBe('new-feature');
    });
  });

  describe('Git Operations - deleteBranch', () => {
    beforeEach(async () => {
      await execGit(['init'], repoPath);
      await execGit(['config', 'user.email', 'test@example.com'], repoPath);
      await execGit(['config', 'user.name', 'Test User'], repoPath);
      await fs.writeFile(path.join(repoPath, 'file.txt'), 'content');
      await execGit(['add', '.'], repoPath);
      await execGit(['commit', '-m', 'Initial'], repoPath);
      await execGit(['branch', 'to-delete'], repoPath);
    });

    it('should delete a branch', async () => {
      const result = await service.handle(
        'deleteBranch',
        { dir: '/repo', ref: 'to-delete' },
        mockSocket
      );

      expect(result.success).toBe(true);
      const branches = await execGit(['branch', '--list', 'to-delete'], repoPath);
      expect(branches.trim()).toBe('');
    });

    it('should throw when deleting non-existent branch', async () => {
      await expect(
        service.handle('deleteBranch', { dir: '/repo', ref: 'no-such-branch' }, mockSocket)
      ).rejects.toThrow();
    });
  });

  describe('Git Operations - requestAuth', () => {
    it('should request authentication from client', async () => {
      const mockResponse = {
        username: 'testuser',
        password: 'testpass',
      };

      let requestId: number | null = null;

      // Capture the request ID when emit is called
      mockSocket.emit.mockImplementation((event: string, data: any) => {
        if (event === 'rpc' && data.method === 'git.requestAuth') {
          requestId = data.id;
        }
      });

      // Set up response handler
      const onHandlers: Function[] = [];
      mockSocket.on.mockImplementation((event: string, handler: Function) => {
        if (event === 'rpc') {
          onHandlers.push(handler);
        }
      });

      // Start the auth request
      const authPromise = service.handle(
        'requestAuth',
        { dir: '/repo', url: 'https://github.com/user/repo.git' },
        mockSocket
      );

      // Wait a tick for the emit to happen
      await new Promise((resolve) => setTimeout(resolve, 50));

      // Simulate client response
      expect(requestId).not.toBeNull();
      onHandlers.forEach((handler) => {
        handler({
          id: requestId,
          result: mockResponse,
        });
      });

      const result = await authPromise;
      expect(result).toEqual(mockResponse);
    });
  });

  describe('Error Handling', () => {
    it('should throw error for unknown git method', async () => {
      await execGit(['init'], repoPath);

      await expect(
        service.handle('unknownMethod', { dir: '/repo' }, mockSocket)
      ).rejects.toMatchObject({
        code: ErrorCode.METHOD_NOT_FOUND,
        message: expect.stringContaining('Method not found'),
      });
    });

    it('should wrap git command errors', async () => {
      const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
      await execGit(['init'], repoPath);

      // Try to read non-existent commit
      await expect(
        service.handle(
          'readCommit',
          { dir: '/repo', oid: '0000000000000000000000000000000000000000' },
          mockSocket
        )
      ).rejects.toMatchObject({
        code: ErrorCode.GIT_OPERATION_FAILED,
        message: expect.stringContaining('Git operation failed'),
      });
      expect(errorLog).toHaveBeenCalled();
    });

    // A kill or the OOM killer: Git has no exit code, and the work may be half done
    it.skipIf(process.platform === 'win32')('fails when a signal stops Git, rather than reporting success', async () => {
      const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
      await execGit(['init'], repoPath);
      await execGit(['config', 'user.email', 'test@example.com'], repoPath);
      await execGit(['config', 'user.name', 'Test User'], repoPath);
      await fs.writeFile(path.join(repoPath, 'file.txt'), 'content');
      await execGit(['add', '.'], repoPath);
      await execGit(['commit', '-m', 'Initial'], repoPath);
      const before = await execGit(['rev-parse', 'HEAD'], repoPath);
      // The hook's parent is the git commit that runs it
      const hook = path.join(repoPath, '.git', 'hooks', 'pre-commit');
      await fs.writeFile(hook, '#!/bin/sh\nkill -9 $PPID\n');
      await fs.chmod(hook, 0o755);
      await fs.writeFile(path.join(repoPath, 'file.txt'), 'changed');
      await execGit(['add', '.'], repoPath);

      await expect(
        service.handle('commit', { dir: '/repo', message: 'Stopped', author: { name: 'A', email: 'a@example.com' } }, mockSocket)
      ).rejects.toMatchObject({
        code: ErrorCode.GIT_OPERATION_FAILED,
        message: expect.stringContaining('stopped by SIGKILL before it finished'),
      });
      expect(await execGit(['rev-parse', 'HEAD'], repoPath)).toBe(before);
      expect(mockSocket.broadcast.emit).not.toHaveBeenCalled();
      expect(errorLog).toHaveBeenCalledWith('Git command was stopped:', expect.objectContaining({ signal: 'SIGKILL' }));
    });

    it('should handle invalid git directories', async () => {
      // A branch that can't be read is not a detached HEAD
      await expect(service.handle(
        'currentBranch',
        { dir: '/nonexistent' },
        mockSocket
      )).rejects.toMatchObject({ code: ErrorCode.GIT_OPERATION_FAILED });
    });
  });

  describe('Git Operations - remove', () => {
    beforeEach(async () => {
      await execGit(['init'], repoPath);
      await execGit(['config', 'user.email', 'test@example.com'], repoPath);
      await execGit(['config', 'user.name', 'Test User'], repoPath);
      await fs.writeFile(path.join(repoPath, 'file.txt'), 'content');
      await execGit(['add', '.'], repoPath);
      await execGit(['commit', '-m', 'Initial'], repoPath);
    });

    it('should remove files from index', async () => {
      await fs.writeFile(path.join(repoPath, 'new.txt'), 'content');
      await execGit(['add', 'new.txt'], repoPath);

      const result = await service.handle(
        'remove',
        { dir: '/repo', filepaths: ['new.txt'] },
        mockSocket
      );

      expect(result.success).toBe(true);

      const status = await execGit(['status', '--porcelain'], repoPath);
      expect(status).not.toContain('A  new.txt');
      expect(status).toContain('?? new.txt');
    });

    it('unstages a new file that was edited after staging, and keeps the edits', async () => {
      await fs.writeFile(path.join(repoPath, 'new.txt'), 'one\n');
      await execGit(['add', 'new.txt'], repoPath);
      await fs.writeFile(path.join(repoPath, 'new.txt'), 'one\ntwo\n');
      expect(await execGit(['status', '--porcelain'], repoPath)).toBe('AM new.txt');

      const result = await service.handle('remove', { dir: '/repo', filepaths: ['new.txt'] }, mockSocket);

      expect(result.success).toBe(true);
      expect(await execGit(['status', '--porcelain'], repoPath)).toBe('?? new.txt');
      expect(await fs.readFile(path.join(repoPath, 'new.txt'), 'utf8')).toBe('one\ntwo\n');
    });

    it('unstages the whole batch when one of its files was edited after staging', async () => {
      for (const name of ['a.txt', 'b.txt', 'c.txt']) await fs.writeFile(path.join(repoPath, name), 'one\n');
      await execGit(['add', 'a.txt', 'b.txt', 'c.txt'], repoPath);
      await fs.writeFile(path.join(repoPath, 'b.txt'), 'edited\n');

      await service.handle('remove', { dir: '/repo', filepaths: ['a.txt', 'b.txt', 'c.txt'] }, mockSocket);

      expect((await execGit(['status', '--porcelain'], repoPath)).split('\n')).toEqual(['?? a.txt', '?? b.txt', '?? c.txt']);
    });

    it('stages the deletion of a tracked file, also one with a staged edit', async () => {
      await fs.writeFile(path.join(repoPath, 'second.txt'), 'content');
      await execGit(['add', 'second.txt'], repoPath);
      await execGit(['commit', '-m', 'Second'], repoPath);
      // file.txt deleted; second.txt edited, staged, then deleted
      await fs.rm(path.join(repoPath, 'file.txt'));
      await fs.writeFile(path.join(repoPath, 'second.txt'), 'changed');
      await execGit(['add', 'second.txt'], repoPath);
      await fs.rm(path.join(repoPath, 'second.txt'));
      // (The helper trims Git's output, which would take the status's leading space)
      expect(await execGit(['diff', '--cached', '--name-status'], repoPath)).toBe('M\tsecond.txt');
      expect(await execGit(['diff', '--name-status'], repoPath)).toBe('D\tfile.txt\nD\tsecond.txt');

      await service.handle('remove', { dir: '/repo', filepaths: ['file.txt', 'second.txt'] }, mockSocket);

      expect(await execGit(['diff', '--cached', '--name-status'], repoPath)).toBe('D\tfile.txt\nD\tsecond.txt');
      expect(await execGit(['diff', '--name-status'], repoPath)).toBe('');
    });

    it('passes over a path that is no longer in the index, as the editor\'s own Git does', async () => {
      await fs.writeFile(path.join(repoPath, 'new.txt'), 'content');
      await execGit(['add', 'new.txt'], repoPath);

      const result = await service.handle('remove', { dir: '/repo', filepaths: ['gone.txt', 'new.txt'] }, mockSocket);

      expect(result.success).toBe(true);
      expect(await execGit(['status', '--porcelain'], repoPath)).toBe('?? new.txt');
      // A tracked file the call didn't name stays
      expect(await execGit(['ls-files'], repoPath)).toBe('file.txt');
    });

    it('should broadcast change notification', async () => {
      await fs.writeFile(path.join(repoPath, 'new.txt'), 'content');
      await execGit(['add', 'new.txt'], repoPath);

      await service.handle(
        'remove',
        { dir: '/repo', filepaths: ['new.txt'] },
        mockSocket
      );

      expect(mockSocket.broadcast.emit).toHaveBeenCalledWith(
        'rpc',
        expect.objectContaining({
          jsonrpc: '2.0',
          method: 'git.changed',
          params: { dir: expect.any(String) },
        })
      );
    });
  });

  describe('Git Operations - resetIndex', () => {
    beforeEach(async () => {
      await execGit(['init'], repoPath);
      await execGit(['config', 'user.email', 'test@example.com'], repoPath);
      await execGit(['config', 'user.name', 'Test User'], repoPath);
      await fs.writeFile(path.join(repoPath, 'file.txt'), 'original');
      await execGit(['add', '.'], repoPath);
      await execGit(['commit', '-m', 'Initial'], repoPath);
    });

    it('should reset modified file to HEAD', async () => {
      await fs.writeFile(path.join(repoPath, 'file.txt'), 'modified');
      await execGit(['add', 'file.txt'], repoPath);

      const result = await service.handle(
        'resetIndex',
        { dir: '/repo', filepath: 'file.txt' },
        mockSocket
      );

      expect(result.success).toBe(true);

      const status = await execGit(['status', '--porcelain'], repoPath);
      // After reset, file should be unstaged (not "M  " which is staged)
      expect(status).not.toContain('M  file.txt');
      // File should show as modified in working directory
      expect(status).toContain('file.txt');
    });

    it('should reset new file (remove from index)', async () => {
      await fs.writeFile(path.join(repoPath, 'new.txt'), 'content');
      await execGit(['add', 'new.txt'], repoPath);

      await service.handle(
        'resetIndex',
        { dir: '/repo', filepath: 'new.txt' },
        mockSocket
      );

      const status = await execGit(['status', '--porcelain'], repoPath);
      expect(status).not.toContain('A  new.txt');
      expect(status).toContain('?? new.txt');
    });

    it('should use custom ref when provided', async () => {
      // Create a second commit
      await fs.writeFile(path.join(repoPath, 'file.txt'), 'second version');
      await execGit(['add', '.'], repoPath);
      await execGit(['commit', '-m', 'Second'], repoPath);

      // Modify and stage
      await fs.writeFile(path.join(repoPath, 'file.txt'), 'modified');
      await execGit(['add', 'file.txt'], repoPath);

      // Reset to HEAD~1 (first commit)
      await service.handle(
        'resetIndex',
        { dir: '/repo', filepath: 'file.txt', ref: 'HEAD~1' },
        mockSocket
      );

      const result = await service.handle(
        'resetIndex',
        { dir: '/repo', filepath: 'file.txt' },
        mockSocket
      );

      expect(result.success).toBe(true);
    });

    it('should broadcast change notification', async () => {
      await fs.writeFile(path.join(repoPath, 'file.txt'), 'modified');
      await execGit(['add', 'file.txt'], repoPath);

      await service.handle(
        'resetIndex',
        { dir: '/repo', filepath: 'file.txt' },
        mockSocket
      );

      expect(mockSocket.broadcast.emit).toHaveBeenCalledWith(
        'rpc',
        expect.objectContaining({
          jsonrpc: '2.0',
          method: 'git.changed',
          params: { dir: expect.any(String) },
        })
      );
    });
  });

  describe('Git Operations - getConfig and setConfig', () => {
    beforeEach(async () => {
      await execGit(['init'], repoPath);
      await execGit(['config', 'user.email', 'test@example.com'], repoPath);
      await execGit(['config', 'user.name', 'Test User'], repoPath);
    });

    it('should get existing config value', async () => {
      const result = await service.handle(
        'getConfig',
        { dir: '/repo', path: 'user.name' },
        mockSocket
      );

      expect(result.value).toBe('Test User');
    });

    it('should return undefined for non-existent config key', async () => {
      const errorLog = vi.spyOn(console, 'error');
      const result = await service.handle(
        'getConfig',
        { dir: '/repo', path: 'remote.missing-for-test.url' },
        mockSocket
      );

      expect(result.value).toBeUndefined();
      expect(errorLog).not.toHaveBeenCalled();
    });

    it('should report malformed config as an error', async () => {
      const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
      await fs.appendFile(path.join(repoPath, '.git', 'config'), '\n[broken\n');

      await expect(service.handle(
        'getConfig', { dir: '/repo', path: 'user.name' }, mockSocket
      )).rejects.toMatchObject({ code: ErrorCode.GIT_OPERATION_FAILED });
      expect(errorLog).toHaveBeenCalled();
    });

    it('should set config value', async () => {
      await service.handle(
        'setConfig',
        { dir: '/repo', path: 'user.name', value: 'New Name' },
        mockSocket
      );

      const result = await execGit(['config', '--get', 'user.name'], repoPath);
      expect(result).toBe('New Name');
    });

    it('should set boolean config value', async () => {
      await service.handle(
        'setConfig',
        { dir: '/repo', path: 'core.bare', value: true },
        mockSocket
      );

      const result = await execGit(['config', '--get', 'core.bare'], repoPath);
      expect(result).toBe('true');
    });

    it('should set number config value', async () => {
      await service.handle(
        'setConfig',
        { dir: '/repo', path: 'core.compression', value: 5 },
        mockSocket
      );

      const result = await execGit(['config', '--get', 'core.compression'], repoPath);
      expect(result).toBe('5');
    });

    it('should unset config value when value is undefined', async () => {
      await execGit(['config', 'core.loosecompression', '3'], repoPath);

      await service.handle(
        'setConfig',
        { dir: '/repo', path: 'core.loosecompression', value: undefined },
        mockSocket
      );

      const result = await service.handle(
        'getConfig',
        { dir: '/repo', path: 'core.loosecompression' },
        mockSocket
      );

      expect(result.value).toBeUndefined();
    });

    it.each([
      'core.fsmonitor', 'core.FSMonitor', 'core.sshCommand', 'core.pager', 'core.editor', 'core.hooksPath', 'core.worktree',
      'remote.origin.uploadpack', 'remote.origin.receivepack', 'branch.main.mergeOptions', 'alias.st', 'Core.fsmonitor',
    ])('refuses to change %s, which could run commands', async (key) => {
      for (const params of [{ value: 'touch pwned' }, { value: 'touch pwned', append: true }, { value: undefined }]) {
        await expect(service.handle('setConfig', { dir: '/repo', path: key, ...params }, mockSocket))
          .rejects.toMatchObject({ code: ErrorCode.INVALID_PARAMS });
      }
      expect(await gitExitCode(['config', '--local', '--get', key], repoPath)).toBe(1);
    });

    it('still reads the keys it refuses to change', async () => {
      await execGit(['config', 'core.sshCommand', 'ssh -i key'], repoPath);
      const result = await service.handle('getConfig', { dir: '/repo', path: 'core.sshCommand' }, mockSocket);
      expect(result.value).toBe('ssh -i key');
    });

    it('changes remote and branch settings', async () => {
      await service.handle('setConfig', { dir: '/repo', path: 'remote.my.fork.url', value: 'https://example.com/x.git' }, mockSocket);
      await service.handle('setConfig', { dir: '/repo', path: 'branch.feature/x.remote', value: 'my.fork' }, mockSocket);
      expect(await execGit(['config', '--get', 'remote.my.fork.url'], repoPath)).toBe('https://example.com/x.git');
      expect(await execGit(['config', '--get', 'branch.feature/x.remote'], repoPath)).toBe('my.fork');
    });

    it('should append config value when append is true', async () => {
      await execGit(['config', 'remote.origin.fetch', 'value1'], repoPath);

      await service.handle(
        'setConfig',
        { dir: '/repo', path: 'remote.origin.fetch', value: 'value2', append: true },
        mockSocket
      );

      // Get all values
      const result = await execGit(['config', '--get-all', 'remote.origin.fetch'], repoPath);
      expect(result).toContain('value1');
      expect(result).toContain('value2');
    });

    it('should handle unsetting non-existent key gracefully', async () => {
      const errorLog = vi.spyOn(console, 'error');
      const result = await service.handle(
        'setConfig',
        { dir: '/repo', path: 'core.loosecompression', value: undefined },
        mockSocket
      );

      expect(result.success).toBe(true);
      expect(errorLog).not.toHaveBeenCalled();
    });
  });

  describe('Commit Parsing', () => {
    it('should handle commits with multiple parents (merge commits)', async () => {
      await execGit(['init'], repoPath);
      await execGit(['config', 'user.email', 'test@example.com'], repoPath);
      await execGit(['config', 'user.name', 'Test User'], repoPath);

      // Create initial commit on default branch
      await fs.writeFile(path.join(repoPath, 'file.txt'), 'base');
      await execGit(['add', '.'], repoPath);
      await execGit(['commit', '-m', 'Initial'], repoPath);
      const defaultBranch = await execGit(['symbolic-ref', '--short', 'HEAD'], repoPath);

      // Create a commit on the default branch to prevent fast-forward
      await fs.writeFile(path.join(repoPath, 'base.txt'), 'content');
      await execGit(['add', '.'], repoPath);
      await execGit(['commit', '-m', 'Base commit'], repoPath);

      // Create branch from first commit
      const firstCommit = await execGit(['rev-list', '--max-parents=0', 'HEAD'], repoPath);
      await execGit(['checkout', '-b', 'feature', firstCommit], repoPath);
      await fs.writeFile(path.join(repoPath, 'feature.txt'), 'feature');
      await execGit(['add', '.'], repoPath);
      await execGit(['commit', '-m', 'Feature'], repoPath);

      // Merge back to create a true merge commit
      await execGit(['checkout', defaultBranch], repoPath);
      await execGit(['merge', 'feature', '--no-ff', '-m', 'Merge feature'], repoPath);

      const mergeOid = await execGit(['rev-parse', 'HEAD'], repoPath);
      const result = await service.handle(
        'readCommit',
        { dir: '/repo', oid: mergeOid },
        mockSocket
      );

      // Should have 2 parents (merge commit)
      expect(result.commit.parent.length).toBeGreaterThanOrEqual(2);
    });

    it('should handle multiline commit messages', async () => {
      await execGit(['init'], repoPath);
      await execGit(['config', 'user.email', 'test@example.com'], repoPath);
      await execGit(['config', 'user.name', 'Test User'], repoPath);
      await fs.writeFile(path.join(repoPath, 'file.txt'), 'content');
      await execGit(['add', '.'], repoPath);

      const multilineMessage = 'First line\n\nSecond paragraph\nThird line';
      await execGit(['commit', '-m', multilineMessage], repoPath);

      const oid = await execGit(['rev-parse', 'HEAD'], repoPath);
      const result = await service.handle(
        'readCommit',
        { dir: '/repo', oid },
        mockSocket
      );

      expect(result.commit.message.trim()).toBe(multilineMessage);
    });
  });

  describe('Git Operations - listRemotes', () => {
    it('should return empty array when no remotes', async () => {
      await execGit(['init'], repoPath);

      const result = await service.handle(
        'listRemotes',
        { dir: '/repo' },
        mockSocket
      );

      expect(result.remotes).toEqual([]);
    });

    it('should list configured remotes', async () => {
      await execGit(['init'], repoPath);
      await execGit(['remote', 'add', 'origin', 'https://github.com/user/repo.git'], repoPath);
      await execGit(['remote', 'add', 'upstream', 'https://github.com/upstream/repo.git'], repoPath);

      const result = await service.handle(
        'listRemotes',
        { dir: '/repo' },
        mockSocket
      );

      expect(result.remotes).toHaveLength(2);
      expect(result.remotes.some((r: any) => r.remote === 'origin')).toBe(true);
      expect(result.remotes.some((r: any) => r.remote === 'upstream')).toBe(true);
      expect(result.remotes[0]).toHaveProperty('url');
    });
  });

  describe('Git Operations - addRemote', () => {
    it('should add a new remote', async () => {
      await execGit(['init'], repoPath);

      const result = await service.handle(
        'addRemote',
        { dir: '/repo', remote: 'origin', url: 'https://github.com/user/repo.git' },
        mockSocket
      );

      expect(result.success).toBe(true);

      // Verify remote was added
      const remotes = await execGit(['remote', '-v'], repoPath);
      expect(remotes).toContain('origin');
      expect(remotes).toContain('https://github.com/user/repo.git');
    });
  });

  describe('Git Operations - deleteRemote', () => {
    it('should delete an existing remote', async () => {
      await execGit(['init'], repoPath);
      await execGit(['remote', 'add', 'origin', 'https://github.com/user/repo.git'], repoPath);

      const result = await service.handle(
        'deleteRemote',
        { dir: '/repo', remote: 'origin' },
        mockSocket
      );

      expect(result.success).toBe(true);

      // Verify remote was deleted
      const remotes = await execGit(['remote'], repoPath);
      expect(remotes).not.toContain('origin');
    });
  });

  describe('Git Operations - clearIndex', () => {
    it('should clear the git index', async () => {
      await execGit(['init'], repoPath);
      await execGit(['config', 'user.email', 'test@example.com'], repoPath);
      await execGit(['config', 'user.name', 'Test User'], repoPath);

      // Add files to index
      await fs.writeFile(path.join(repoPath, 'file1.txt'), 'content1');
      await fs.writeFile(path.join(repoPath, 'file2.txt'), 'content2');
      await execGit(['add', '.'], repoPath);

      const result = await service.handle(
        'clearIndex',
        { dir: '/repo' },
        mockSocket
      );

      expect(result.success).toBe(true);

      // Verify index is empty
      const status = await execGit(['status', '--porcelain'], repoPath);
      expect(status).toContain('??'); // Files should be untracked now
    });
  });

  describe('Git Operations - isIgnored', () => {
    it('should return false for non-ignored files', async () => {
      await execGit(['init'], repoPath);
      await fs.writeFile(path.join(repoPath, 'regular.txt'), 'content');

      const result = await service.handle(
        'isIgnored',
        { dir: '/repo', filepath: 'regular.txt' },
        mockSocket
      );

      expect(result).toBe(false);
    });

    it('should return true for ignored files', async () => {
      await execGit(['init'], repoPath);
      await fs.writeFile(path.join(repoPath, '.gitignore'), '*.log\nnode_modules/');
      await fs.writeFile(path.join(repoPath, 'test.log'), 'logs');

      const result = await service.handle(
        'isIgnored',
        { dir: '/repo', filepath: 'test.log' },
        mockSocket
      );

      expect(result).toBe(true);
    });
  });

  describe('Git Operations - isInitialized', () => {
    it('should return false for non-git directory', async () => {
      const result = await service.handle(
        'isInitialized',
        { dir: '/repo' },
        mockSocket
      );

      expect(result).toBe(false);
    });

    it('should return true for initialized git repository', async () => {
      await execGit(['init'], repoPath);

      const result = await service.handle(
        'isInitialized',
        { dir: '/repo' },
        mockSocket
      );

      expect(result).toBe(true);
    });
  });

  describe('Git Operations - resolveRef', () => {
    it.for(['refs/remotes/origin/missing', '@{upstream}', 'HEAD'])(
      'should return null without error logging for absent %s', async (ref, { skip }) => {
        const errorLog = vi.spyOn(console, 'error');
        await initRepoOnMain(repoPath);
        if (ref !== 'HEAD') {
          await execGit(['-c', 'user.name=Test', '-c', 'user.email=test@example.com',
            'commit', '--allow-empty', '-m', 'Initial'], repoPath);
        }
        // Older Git (2.23, for one) dies with exit 128 on a missing upstream even
        // with --quiet, which can't be told apart from a real failure
        skip(
          ref === '@{upstream}' && await gitExitCode(['rev-parse', '--verify', '--quiet', ref], repoPath) !== 1,
          'this Git fails loudly on a missing upstream'
        );

        const result = await service.handle('resolveRef', { dir: '/repo', ref }, mockSocket);

        expect(result.oid).toBeNull();
        expect(errorLog).not.toHaveBeenCalled();
      }
    );

    it('should retain diagnostics for a ref lookup outside a repository', async () => {
      const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});

      const result = await service.handle('resolveRef', { dir: '/repo', ref: 'HEAD' }, mockSocket);

      expect(result.oid).toBeNull();
      expect(errorLog).toHaveBeenCalled();
    });

    it('should resolve HEAD to commit oid', async () => {
      await execGit(['init'], repoPath);
      await execGit(['config', 'user.email', 'test@example.com'], repoPath);
      await execGit(['config', 'user.name', 'Test User'], repoPath);
      await fs.writeFile(path.join(repoPath, 'file.txt'), 'content');
      await execGit(['add', '.'], repoPath);
      await execGit(['commit', '-m', 'Initial'], repoPath);

      const expected = await execGit(['rev-parse', 'HEAD'], repoPath);

      const result = await service.handle(
        'resolveRef',
        { dir: '/repo', ref: 'HEAD' },
        mockSocket
      );

      expect(result.oid).toBe(expected);
    });

    it('should resolve branch name to commit oid', async () => {
      await execGit(['init'], repoPath);
      await execGit(['config', 'user.email', 'test@example.com'], repoPath);
      await execGit(['config', 'user.name', 'Test User'], repoPath);
      await fs.writeFile(path.join(repoPath, 'file.txt'), 'content');
      await execGit(['add', '.'], repoPath);
      await execGit(['commit', '-m', 'Initial'], repoPath);

      const branch = await execGit(['symbolic-ref', '--short', 'HEAD'], repoPath);
      const expected = await execGit(['rev-parse', 'HEAD'], repoPath);

      const result = await service.handle(
        'resolveRef',
        { dir: '/repo', ref: branch },
        mockSocket
      );

      expect(result.oid).toBe(expected);
    });
  });

  describe('Git Operations - listCommitsAndTags', () => {
    let commit1: string;
    let commit2: string;

    beforeEach(async () => {
      await execGit(['init'], repoPath);
      await execGit(['config', 'user.email', 'test@example.com'], repoPath);
      await execGit(['config', 'user.name', 'Test User'], repoPath);
      await fs.writeFile(path.join(repoPath, 'a.txt'), 'a');
      await execGit(['add', '.'], repoPath);
      await execGit(['commit', '-m', 'First'], repoPath);
      commit1 = (await execGit(['rev-parse', 'HEAD'], repoPath)).trim();
      await fs.writeFile(path.join(repoPath, 'b.txt'), 'b');
      await execGit(['add', '.'], repoPath);
      await execGit(['commit', '-m', 'Second'], repoPath);
      commit2 = (await execGit(['rev-parse', 'HEAD'], repoPath)).trim();
    });

    it('should return all commits when finish is empty', async () => {
      const result = await service.handle(
        'listCommitsAndTags',
        { dir: '/repo', start: [commit2], finish: [] },
        mockSocket
      );

      expect(result).toContain(commit2);
      expect(result).toContain(commit1);
    });

    it('should exclude commits reachable from finish', async () => {
      const result = await service.handle(
        'listCommitsAndTags',
        { dir: '/repo', start: [commit2], finish: [commit1] },
        mockSocket
      );

      expect(result).toContain(commit2);
      expect(result).not.toContain(commit1);
    });

    it('should return empty array when start is empty', async () => {
      const result = await service.handle(
        'listCommitsAndTags',
        { dir: '/repo', start: [], finish: [] },
        mockSocket
      );

      expect(result).toEqual([]);
    });
  });

  describe('Git Operations - findMergeBase', () => {
    let base: string;

    beforeEach(async () => {
      await execGit(['init'], repoPath);
      await execGit(['config', 'user.email', 'test@example.com'], repoPath);
      await execGit(['config', 'user.name', 'Test User'], repoPath);
      await fs.writeFile(path.join(repoPath, 'base.txt'), 'base');
      await execGit(['add', '.'], repoPath);
      await execGit(['commit', '-m', 'Base'], repoPath);
      base = (await execGit(['rev-parse', 'HEAD'], repoPath)).trim();

      // Create branch A
      await execGit(['checkout', '-b', 'branchA'], repoPath);
      await fs.writeFile(path.join(repoPath, 'a.txt'), 'a');
      await execGit(['add', '.'], repoPath);
      await execGit(['commit', '-m', 'A'], repoPath);

      // Create branch B from base
      await execGit(['checkout', '-b', 'branchB', base], repoPath);
      await fs.writeFile(path.join(repoPath, 'b.txt'), 'b');
      await execGit(['add', '.'], repoPath);
      await execGit(['commit', '-m', 'B'], repoPath);
    });

    it('should find common ancestor of two branches', async () => {
      const commitA = (await execGit(['rev-parse', 'branchA'], repoPath)).trim();
      const commitB = (await execGit(['rev-parse', 'branchB'], repoPath)).trim();

      const result = await service.handle(
        'findMergeBase',
        { dir: '/repo', oids: [commitA, commitB] },
        mockSocket
      );

      expect(result).toContain(base);
    });

    it('should return empty array for empty oids', async () => {
      const result = await service.handle(
        'findMergeBase',
        { dir: '/repo', oids: [] },
        mockSocket
      );

      expect(result).toEqual([]);
    });
  });

  // Git reads [ ], * and ? in a path as a pattern, even after "--". Next.js
  // routes like app/[id]/page.tsx must stage, unstage and remove only themselves.
  describe('File names that look like patterns', () => {
    const routeFiles = ['app/[id]/page.tsx', 'app/i/page.tsx', 'app/d/page.tsx', 'pages/[...slug].tsx', 'pages/s.tsx'];

    beforeEach(async () => {
      await execGit(['init'], repoPath);
      await execGit(['config', 'user.email', 'test@example.com'], repoPath);
      await execGit(['config', 'user.name', 'Test User'], repoPath);
      for (const file of routeFiles) {
        await fs.mkdir(path.join(repoPath, path.dirname(file)), { recursive: true });
        await fs.writeFile(path.join(repoPath, file), file);
      }
    });

    const staged = async () => (await execGit(['diff', '--cached', '--name-only'], repoPath)).trim().split('\n').filter(Boolean).sort();

    it('stages only the named files', async () => {
      await service.handle('add', { dir: '/repo', filepaths: ['app/[id]/page.tsx', 'pages/[...slug].tsx'] }, mockSocket);

      expect(await staged()).toEqual(['app/[id]/page.tsx', 'pages/[...slug].tsx']);
    });

    it('still stages everything in a named folder', async () => {
      await service.handle('add', { dir: '/repo', filepaths: ['app'] }, mockSocket);

      expect(await staged()).toEqual(['app/[id]/page.tsx', 'app/d/page.tsx', 'app/i/page.tsx']);
    });

    it('unstages only the named files', async () => {
      await fs.writeFile(path.join(repoPath, 'README.md'), 'readme');
      await execGit(['add', 'README.md'], repoPath);
      await execGit(['commit', '-m', 'Initial'], repoPath);
      await execGit(['add', '-A'], repoPath);

      await service.handle('resetIndex', { dir: '/repo', filepaths: ['app/[id]/page.tsx'] }, mockSocket);
      await service.handle('resetIndex', { dir: '/repo', filepath: 'pages/[...slug].tsx' }, mockSocket);

      expect(await staged()).toEqual(['app/d/page.tsx', 'app/i/page.tsx', 'pages/s.tsx']);
    });

    it('removes only the named files from the index', async () => {
      await execGit(['add', '-A'], repoPath);
      await execGit(['commit', '-m', 'Initial'], repoPath);

      await service.handle('remove', { dir: '/repo', filepaths: ['app/[id]/page.tsx', 'pages/[...slug].tsx'] }, mockSocket);

      const tracked = (await execGit(['ls-files'], repoPath)).trim().split('\n').sort();
      expect(tracked).toEqual(['app/d/page.tsx', 'app/i/page.tsx', 'pages/s.tsx']);
    });
  });

  describe('Command Injection Prevention', () => {
    beforeEach(async () => {
      await execGit(['init'], repoPath);
      await execGit(['config', 'user.email', 'test@example.com'], repoPath);
      await execGit(['config', 'user.name', 'Test User'], repoPath);
    });

    describe('add command', () => {
      it('should stage a file whose name starts with a dash, not take it for an option', async () => {
        await fs.writeFile(path.join(repoPath, '-evil.txt'), 'content');

        const result = await service.handle('add', { dir: '/repo', filepaths: ['-evil.txt'] }, mockSocket);

        expect(result.success).toBe(true);
        const stdout = await execGit(['diff', '--cached', '--name-only'], repoPath);
        expect(stdout.trim()).toBe('-evil.txt');
      });

      it('should read names starting with a colon as file names, not pathspec magic', async () => {
        await fs.writeFile(path.join(repoPath, 'a.txt'), 'content');
        await fs.writeFile(path.join(repoPath, 'b.txt'), 'content');

        // No such files: as magic they would stage the whole repository, or all but a.txt
        for (const pathspec of [':/', ':(exclude)a.txt', ':!a.txt']) {
          await expect(
            service.handle('add', { dir: '/repo', filepaths: [pathspec] }, mockSocket)
          ).rejects.toMatchObject({ code: ErrorCode.GIT_OPERATION_FAILED });
        }
        // Nothing was staged
        const stdout = await execGit(['diff', '--cached', '--name-only'], repoPath);
        expect(stdout.trim()).toBe('');
      });

      it('should accept filenames with a colon after the start', async () => {
        await fs.mkdir(path.join(repoPath, 'src'));
        await fs.writeFile(path.join(repoPath, 'src', ':x.txt'), 'content');

        const result = await service.handle('add', { dir: '/repo', filepaths: ['src/:x.txt'] }, mockSocket);

        expect(result.success).toBe(true);
        const stdout = await execGit(['diff', '--cached', '--name-only'], repoPath);
        expect(stdout.trim()).toBe('src/:x.txt');
      });

      it('should reject filenames with control characters', async () => {
        await expect(
          service.handle(
            'add',
            { dir: '/repo', filepaths: ['file\x00.txt'] },
            mockSocket
          )
        ).rejects.toMatchObject({
          code: ErrorCode.INVALID_PATH,
          message: expect.stringContaining('control characters'),
        });
      });

      it('should reject filenames with newlines', async () => {
        await expect(
          service.handle(
            'add',
            { dir: '/repo', filepaths: ['file\n.txt'] },
            mockSocket
          )
        ).rejects.toMatchObject({
          code: ErrorCode.INVALID_PATH,
          message: expect.stringContaining('newline'),
        });
      });

      it('should accept valid filenames with special characters', async () => {
        await fs.writeFile(path.join(repoPath, 'file@#$%.txt'), 'content');

        const result = await service.handle(
          'add',
          { dir: '/repo', filepaths: ['file@#$%.txt'] },
          mockSocket
        );

        expect(result.success).toBe(true);
      });

      it('should stage every name in an array, one starting with a dash too', async () => {
        await fs.writeFile(path.join(repoPath, 'good.txt'), 'content');
        await fs.writeFile(path.join(repoPath, '-evil.txt'), 'content');

        await service.handle('add', { dir: '/repo', filepaths: ['good.txt', '-evil.txt'] }, mockSocket);

        const stdout = await execGit(['diff', '--cached', '--name-only'], repoPath);
        expect(stdout.split('\n').sort()).toEqual(['-evil.txt', 'good.txt']);
      });
    });

    describe('remove command', () => {
      beforeEach(async () => {
        await fs.writeFile(path.join(repoPath, 'file.txt'), 'content');
        await execGit(['add', '.'], repoPath);
        await execGit(['commit', '-m', 'Initial'], repoPath);
      });

      it('should unstage a new file whose name starts with a dash', async () => {
        await fs.writeFile(path.join(repoPath, '-evil.txt'), 'content');
        await execGit(['add', '--', '-evil.txt'], repoPath);

        await service.handle('remove', { dir: '/repo', filepaths: ['-evil.txt'] }, mockSocket);

        const stdout = await execGit(['ls-files'], repoPath);
        expect(stdout.trim()).toBe('file.txt');
      });

      it('should reject filenames with control characters', async () => {
        await expect(
          service.handle(
            'remove',
            { dir: '/repo', filepaths: ['file\x1F.txt'] },
            mockSocket
          )
        ).rejects.toMatchObject({
          code: ErrorCode.INVALID_PATH,
          message: expect.stringContaining('control characters'),
        });
      });

      it('should read a name starting with a colon as a file name', async () => {
        // No such file; as magic, ":/" would drop the whole repository from the index
        await service.handle('remove', { dir: '/repo', filepaths: [':/'] }, mockSocket);
        // file.txt is still tracked
        const stdout = await execGit(['ls-files'], repoPath);
        expect(stdout.trim()).toBe('file.txt');
      });

      it('should reject filenames with carriage returns', async () => {
        await expect(
          service.handle(
            'remove',
            { dir: '/repo', filepaths: ['file\r.txt'] },
            mockSocket
          )
        ).rejects.toMatchObject({
          code: ErrorCode.INVALID_PATH,
          message: expect.stringContaining('newline'),
        });
      });
    });

    describe('resetIndex command', () => {
      beforeEach(async () => {
        await fs.writeFile(path.join(repoPath, 'file.txt'), 'content');
        await execGit(['add', '.'], repoPath);
        await execGit(['commit', '-m', 'Initial'], repoPath);
      });

      it('should unstage a single filepath starting with a dash', async () => {
        await fs.writeFile(path.join(repoPath, '-evil.txt'), 'content');
        await execGit(['add', '--', '-evil.txt'], repoPath);

        await service.handle('resetIndex', { dir: '/repo', filepath: '-evil.txt' }, mockSocket);

        const stdout = await execGit(['diff', '--cached', '--name-only'], repoPath);
        expect(stdout.trim()).toBe('');
      });

      it('should read filepaths starting with a colon as file names', async () => {
        await fs.writeFile(path.join(repoPath, 'file.txt'), 'changed');
        await execGit(['add', 'file.txt'], repoPath);

        // No such files; as magic they would unstage the whole repository, or all but file.txt
        for (const params of [{ filepath: ':/' }, { filepaths: [':(exclude)other.txt'] }]) {
          await service.handle('resetIndex', { dir: '/repo', ...params }, mockSocket);
        }
        const stdout = await execGit(['diff', '--cached', '--name-only'], repoPath);
        expect(stdout.trim()).toBe('file.txt');
      });

      it('should unstage every filepath in an array, one starting with a dash too', async () => {
        await fs.writeFile(path.join(repoPath, '-evil.txt'), 'content');
        await fs.writeFile(path.join(repoPath, 'file.txt'), 'changed');
        await execGit(['add', '--', '-evil.txt', 'file.txt'], repoPath);

        await service.handle('resetIndex', { dir: '/repo', filepaths: ['-evil.txt', 'file.txt'] }, mockSocket);

        const stdout = await execGit(['diff', '--cached', '--name-only'], repoPath);
        expect(stdout.trim()).toBe('');
      });

      it('should reject filepath with DEL character', async () => {
        await expect(
          service.handle(
            'resetIndex',
            { dir: '/repo', filepath: 'file\x7F.txt' },
            mockSocket
          )
        ).rejects.toMatchObject({
          code: ErrorCode.INVALID_PATH,
          message: expect.stringContaining('control characters'),
        });
      });

      it('should accept valid filepath in single mode', async () => {
        await fs.writeFile(path.join(repoPath, 'valid.txt'), 'content');
        await execGit(['add', 'valid.txt'], repoPath);

        const result = await service.handle(
          'resetIndex',
          { dir: '/repo', filepath: 'valid.txt' },
          mockSocket
        );

        expect(result.success).toBe(true);
      });

      it('should accept valid filepaths in array mode', async () => {
        await fs.writeFile(path.join(repoPath, 'valid1.txt'), 'content1');
        await fs.writeFile(path.join(repoPath, 'valid2.txt'), 'content2');
        await execGit(['add', '.'], repoPath);

        const result = await service.handle(
          'resetIndex',
          { dir: '/repo', filepaths: ['valid1.txt', 'valid2.txt'] },
          mockSocket
        );

        expect(result.success).toBe(true);
      });
    });

    describe('flag injection via -- separator', () => {
      // The -- separator keeps them file names
      it('should safely handle files that look like git flags in add', async () => {
        await fs.writeFile(path.join(repoPath, '--version'), 'content');

        await service.handle('add', { dir: '/repo', filepaths: ['--version'] }, mockSocket);

        const stdout = await execGit(['diff', '--cached', '--name-only'], repoPath);
        expect(stdout.trim()).toBe('--version');
      });

      it('should safely handle files that look like git flags in remove', async () => {
        await fs.writeFile(path.join(repoPath, '--help'), 'content');
        await execGit(['add', '--', '--help'], repoPath);

        await service.handle('remove', { dir: '/repo', filepaths: ['--help'] }, mockSocket);

        const stdout = await execGit(['ls-files'], repoPath);
        expect(stdout.trim()).toBe('');
        expect(await fs.readFile(path.join(repoPath, '--help'), 'utf8')).toBe('content');
      });

      it('should safely handle files that look like git flags in resetIndex', async () => {
        await fs.writeFile(path.join(repoPath, '--cached'), 'content');
        await execGit(['add', '--', '--cached'], repoPath);

        await service.handle('resetIndex', { dir: '/repo', filepath: '--cached' }, mockSocket);

        const stdout = await execGit(['diff', '--cached', '--name-only'], repoPath);
        expect(stdout.trim()).toBe('');
        // The file itself is left alone
        expect(await fs.readFile(path.join(repoPath, '--cached'), 'utf8')).toBe('content');
      });
    });
  });

  // At the top level, Git reads "-x" and "--help" as options and ":x" as pathspec magic unless told otherwise
  describe('files named -x, :x and --help', () => {
    const names = ['-x', ':x', '--help'];
    const blobOid = (text: string) => {
      const body = Buffer.from(text);
      return crypto.createHash('sha1').update(Buffer.concat([Buffer.from(`blob ${body.length}\0`), body])).digest('hex');
    };
    const staged = async () => (await execGit(['diff', '--cached', '--name-only', '-z'], repoPath)).split('\0').filter(Boolean).sort();

    beforeEach(async () => {
      await initRepoOnMain(repoPath);
      await execGit(['config', 'user.email', 'test@example.com'], repoPath);
      await execGit(['config', 'user.name', 'Test User'], repoPath);
      // "x" is ignored; ":x" is not, but read as magic it is checked as "x"
      await fs.writeFile(path.join(repoPath, '.gitignore'), 'x\n:y\n');
      await execGit(['add', '.gitignore'], repoPath);
      await execGit(['commit', '-m', 'ignore'], repoPath);
      for (const name of names) await fs.writeFile(path.join(repoPath, name), `${name} 1\n`);
    });

    it('stages them, finds their staged and committed text, and unstages them', async () => {
      // Stage (new files)
      await service.handle('add', { dir: '/repo', filepaths: names }, mockSocket);
      expect(await staged()).toEqual([...names].sort());
      for (const name of names) {
        // The diff's and discard's look-up of the staged text
        expect(await service.handle('getOidAtPath', { dir: '/repo', path: name, stage: 0 }, mockSocket)).toEqual({ oid: blobOid(`${name} 1\n`) });
      }

      // Unstage new files (git rm --cached)
      await service.handle('remove', { dir: '/repo', filepaths: names }, mockSocket);
      expect(await staged()).toEqual([]);

      // Committed, then changed: stage the change, find the committed text, unstage the change
      await service.handle('add', { dir: '/repo', filepaths: names }, mockSocket);
      await service.handle('commit', { dir: '/repo', message: 'names', author: { name: 'Test', email: 'test@example.com' } }, mockSocket);
      const tree = await execGit(['rev-parse', 'HEAD^{tree}'], repoPath);
      for (const name of names) await fs.writeFile(path.join(repoPath, name), `${name} 2\n`);
      await service.handle('add', { dir: '/repo', filepaths: names }, mockSocket);
      expect(await staged()).toEqual([...names].sort());
      for (const name of names) {
        expect(await service.handle('getOidAtPath', { dir: '/repo', path: name, tree }, mockSocket)).toEqual({ oid: blobOid(`${name} 1\n`) });
        expect(await service.handle('getOidAtPath', { dir: '/repo', path: name, stage: 0 }, mockSocket)).toEqual({ oid: blobOid(`${name} 2\n`) });
      }
      await service.handle('resetIndex', { dir: '/repo', filepaths: names }, mockSocket);
      expect(await staged()).toEqual([]);
      await service.handle('add', { dir: '/repo', filepaths: [names[0]] }, mockSocket);
      await service.handle('resetIndex', { dir: '/repo', filepath: names[0] }, mockSocket);
      expect(await staged()).toEqual([]);
    });

    it('checks a name starting with a colon for ignores as that file', async () => {
      await fs.writeFile(path.join(repoPath, ':y'), 'ignored');
      await fs.writeFile(path.join(repoPath, 'x'), 'ignored');

      expect(await service.handle('isIgnored', { dir: '/repo', filepath: ':x' }, mockSocket)).toBe(false);
      expect(await service.handle('isIgnored', { dir: '/repo', filepath: ':y' }, mockSocket)).toBe(true);
      expect(await service.handle('isIgnored', { dir: '/repo', filepath: 'x' }, mockSocket)).toBe(true);
      expect(await service.handle('isIgnored', { dir: '/repo', filepath: '-x' }, mockSocket)).toBe(false);
      expect(await service.handle('bulkIsIgnored', { dir: '/repo', filepaths: [':x', ':y', 'x', '-x', '--help'] }, mockSocket))
        .toEqual([0, 1, 1, 0, 0]);
    });
  });

  describe('bulkIsIgnored', () => {
    beforeEach(async () => {
      // Initialize git repository
      await execGit(['init'], repoPath);
      await execGit(['config', 'user.email', 'test@example.com'], repoPath);
      await execGit(['config', 'user.name', 'Test User'], repoPath);

      // Create .gitignore with test patterns
      await fs.writeFile(
        path.join(repoPath, '.gitignore'),
        '*.log\nnode_modules/\n.env\nbuild/\n'
      );

      // Create test files
      await fs.writeFile(path.join(repoPath, 'file1.js'), 'test');
      await fs.writeFile(path.join(repoPath, 'file2.log'), 'test');
      await fs.writeFile(path.join(repoPath, '.env'), 'test');
      await fs.mkdir(path.join(repoPath, 'src'), { recursive: true });
      await fs.writeFile(path.join(repoPath, 'src', 'index.js'), 'test');
      await fs.mkdir(path.join(repoPath, 'node_modules'), { recursive: true });
      await fs.writeFile(path.join(repoPath, 'node_modules', 'test.js'), 'test');
    });

    it('should check multiple files and return 1/0 for ignored status', async () => {
      const result = await service.handle(
        'bulkIsIgnored',
        {
          dir: '/repo',
          filepaths: [
            'file1.js',      // not ignored
            'file2.log',     // ignored (*.log)
            '.env',          // ignored
            'src/index.js',  // not ignored
            'node_modules/test.js' // ignored
          ]
        },
        mockSocket
      );

      expect(result).toEqual([0, 1, 1, 0, 1]);
    });

    it('should return empty array for empty input', async () => {
      const result = await service.handle(
        'bulkIsIgnored',
        {
          dir: '/repo',
          filepaths: []
        },
        mockSocket
      );

      expect(result).toEqual([]);
    });

    it('should handle all ignored files', async () => {
      const result = await service.handle(
        'bulkIsIgnored',
        {
          dir: '/repo',
          filepaths: [
            'file2.log',
            'debug.log',
            '.env',
            'node_modules/package.json'
          ]
        },
        mockSocket
      );

      expect(result).toEqual([1, 1, 1, 1]);
    });

    it('should handle all non-ignored files', async () => {
      const result = await service.handle(
        'bulkIsIgnored',
        {
          dir: '/repo',
          filepaths: [
            'file1.js',
            'src/index.js',
            'package.json',
            'README.md'
          ]
        },
        mockSocket
      );

      expect(result).toEqual([0, 0, 0, 0]);
    });

    it('should work with single file', async () => {
      const result = await service.handle(
        'bulkIsIgnored',
        {
          dir: '/repo',
          filepaths: ['file2.log']
        },
        mockSocket
      );

      expect(result).toEqual([1]);
    });

    it('should handle nested gitignore patterns', async () => {
      await fs.mkdir(path.join(repoPath, 'build'), { recursive: true });
      await fs.writeFile(path.join(repoPath, 'build', 'output.js'), 'test');

      const result = await service.handle(
        'bulkIsIgnored',
        {
          dir: '/repo',
          filepaths: [
            'build/output.js',  // ignored (build/ pattern)
            'src/build.js'      // not ignored
          ]
        },
        mockSocket
      );

      expect(result).toEqual([1, 0]);
    });

    it('should throw error for invalid params', async () => {
      await expect(
        service.handle(
          'bulkIsIgnored',
          {
            dir: '/repo',
            filepaths: 'not-an-array'
          },
          mockSocket
        )
      ).rejects.toMatchObject({
        code: ErrorCode.INVALID_PARAMS,
        message: 'filepaths must be an array'
      });
    });

    it('should respect .gitignore inside submodules', async () => {
      // Create a submodule with its own .gitignore
      const submodulePath = path.join(testRoot, 'mylib');
      await fs.mkdir(submodulePath);
      await execGit(['init'], submodulePath);
      await execGit(['config', 'user.email', 'test@example.com'], submodulePath);
      await execGit(['config', 'user.name', 'Test User'], submodulePath);
      await fs.writeFile(path.join(submodulePath, '.gitignore'), 'dist/\n*.tmp\n');
      await fs.writeFile(path.join(submodulePath, 'index.js'), 'module.exports = {}');
      await fs.mkdir(path.join(submodulePath, 'dist'), { recursive: true });
      await fs.writeFile(path.join(submodulePath, 'dist', 'bundle.js'), 'bundled');
      await fs.writeFile(path.join(submodulePath, 'cache.tmp'), 'temp');
      await execGit(['add', '.'], submodulePath);
      await execGit(['commit', '-m', 'init submodule'], submodulePath);

      // Add submodule to main repo (allow file transport for local test)
      await execGit(['-c', 'protocol.file.allow=always', 'submodule', 'add', submodulePath, 'mylib'], repoPath);
      await execGit(['commit', '-m', 'add submodule'], repoPath);

      // Create submodule-specific ignored files in the working tree
      await fs.mkdir(path.join(repoPath, 'mylib', 'dist'), { recursive: true });
      await fs.writeFile(path.join(repoPath, 'mylib', 'dist', 'bundle.js'), 'bundled');
      await fs.writeFile(path.join(repoPath, 'mylib', 'cache.tmp'), 'temp');

      const result = await service.handle(
        'bulkIsIgnored',
        {
          dir: '/repo',
          filepaths: [
            'mylib/index.js',        // not ignored by submodule's .gitignore
            'mylib/dist/bundle.js',  // ignored by submodule's .gitignore (dist/)
            'mylib/cache.tmp',       // ignored by submodule's .gitignore (*.tmp)
            'file1.js',              // not ignored by main repo
            'file2.log',             // ignored by main repo's .gitignore (*.log)
          ]
        },
        mockSocket
      );

      expect(result).toEqual([0, 1, 1, 0, 1]);
    });

    it('should respect .gitignore inside submodules for paths not ignored by parent', async () => {
      // Create a submodule with its own .gitignore that differs from parent
      const submodulePath = path.join(testRoot, 'mylib');
      await fs.mkdir(submodulePath);
      await execGit(['init'], submodulePath);
      await execGit(['config', 'user.email', 'test@example.com'], submodulePath);
      await execGit(['config', 'user.name', 'Test User'], submodulePath);
      // Submodule ignores "vendor/" which the parent does NOT ignore
      await fs.writeFile(path.join(submodulePath, '.gitignore'), 'vendor/\n');
      await fs.writeFile(path.join(submodulePath, 'lib.js'), 'code');
      await execGit(['add', '.'], submodulePath);
      await execGit(['commit', '-m', 'init submodule'], submodulePath);

      // Add submodule to main repo
      await execGit(['-c', 'protocol.file.allow=always', 'submodule', 'add', submodulePath, 'mylib'], repoPath);
      await execGit(['commit', '-m', 'add submodule'], repoPath);

      // Create vendor dir inside submodule in working tree
      await fs.mkdir(path.join(repoPath, 'mylib', 'vendor'), { recursive: true });
      await fs.writeFile(path.join(repoPath, 'mylib', 'vendor', 'dep.js'), 'dependency');

      const result = await service.handle(
        'bulkIsIgnored',
        {
          dir: '/repo',
          filepaths: [
            'mylib/lib.js',           // not ignored
            'mylib/vendor/dep.js',    // ignored by submodule's .gitignore (vendor/)
          ]
        },
        mockSocket
      );

      // vendor/dep.js should be ignored by the submodule's .gitignore, NOT the parent's
      expect(result).toEqual([0, 1]);
    });

    it('should respect .gitignore when gitRoot targets a submodule', async () => {
      // Create a submodule with its own .gitignore
      const submodulePath = path.join(testRoot, 'mylib');
      await fs.mkdir(submodulePath);
      await execGit(['init'], submodulePath);
      await execGit(['config', 'user.email', 'test@example.com'], submodulePath);
      await execGit(['config', 'user.name', 'Test User'], submodulePath);
      await fs.writeFile(path.join(submodulePath, '.gitignore'), 'coverage/\n*.bak\n');
      await fs.writeFile(path.join(submodulePath, 'src.js'), 'code');
      await execGit(['add', '.'], submodulePath);
      await execGit(['commit', '-m', 'init submodule'], submodulePath);

      // Add submodule to main repo
      await execGit(['-c', 'protocol.file.allow=always', 'submodule', 'add', submodulePath, 'mylib'], repoPath);
      await execGit(['commit', '-m', 'add submodule'], repoPath);

      // Create ignored content in working tree
      await fs.mkdir(path.join(repoPath, 'mylib', 'coverage'), { recursive: true });
      await fs.writeFile(path.join(repoPath, 'mylib', 'coverage', 'report.html'), 'report');
      await fs.writeFile(path.join(repoPath, 'mylib', 'old.bak'), 'backup');

      // Call with gitRoot pointing to submodule, filepaths relative to submodule
      const result = await service.handle(
        'bulkIsIgnored',
        {
          dir: '/repo',
          gitRoot: 'mylib',
          filepaths: [
            'src.js',              // not ignored
            'coverage/report.html', // ignored (coverage/)
            'old.bak',             // ignored (*.bak)
          ]
        },
        mockSocket
      );

      expect(result).toEqual([0, 1, 1]);
    });
  });
});
