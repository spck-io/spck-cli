/**
 * Terminal service - manages PTY sessions with xterm-headless
 */

import * as pty from 'node-pty';
import XtermHeadlessModule from '@xterm/headless';
import SerializeAddonModule from '@xterm/addon-serialize';
import { AuthenticatedSocket, ErrorCode, createRPCError } from '../types.js';
import { logTerminalRead, logTerminalWrite } from '../utils/logger.js';
import { createShellLaunch } from './shell-prompt.js';
import { getTerminalShell } from '../utils/terminal-shell.js';
import { userShellEnv } from '../utils/program-lookup.js';

const { Terminal: XtermHeadless } = XtermHeadlessModule as any;
const { SerializeAddon } = SerializeAddonModule as any;

// Hard limit on terminal buffer size to prevent memory exhaustion (DoS)
const MAX_BUFFER_LINES_HARD_LIMIT = 50000;
// Longest title or name kept for a terminal. Programs can set any title, and
// the editor shows it in a tab.
const MAX_TERMINAL_NAME_LENGTH = 100;

interface TerminalSession {
  id: string;
  pty: pty.IPty;
  xterm: any;
  serializeAddon: any;
  cols: number;
  rows: number;
  exited: boolean;
  exitCode?: number;
  uid: string;
  pendingWrites: number; // Track number of pending write operations
  createdAt: number;
  exitedAt?: number;
  lastAttachedAt: number; // last create/activate by an editor
  // Serialized buffer size, recomputed lazily (serializing 10k lines isn't free)
  bufferBytes: number;
  bufferDirty: boolean;
  bufferMeasuredAt: number;
  // Window title the shell or a program set with OSC 0/2, '' until one does
  title: string;
  // Name the user gave the terminal, which wins over the title
  name: string | null;
  cleanupPrompt(): void;
  // Settles when the shell has exited and its prompt files are gone
  whenExited: Promise<void>;
}

/** One entry of `terminal.list` with `{ details: true }`. */
export interface TerminalDetails {
  id: string;
  title: string;
  name: string | null;
}

export interface TerminalSummary {
  id: string;
  exited: boolean;
  exitCode?: number;
  createdAt: number;
  exitedAt?: number;
  lastAttachedAt: number;
  bufferBytes: number;
  // The terminal this device's editor last activated (it streams output while that editor is connected)
  active: boolean;
}

// Minimum interval between re-serializing a changed buffer to measure its size
const BUFFER_MEASURE_INTERVAL_MS = 5000;
// How long a killed shell gets to exit on SIGHUP before SIGKILL
const KILL_GRACE_MS = 3000;

export class TerminalService {
  private sessions: Map<string, TerminalSession> = new Map();
  private activeTerminalId: string | null = null;

  constructor(
    private getSocket: () => AuthenticatedSocket,
    private maxTerminals: number = 10,
    private maxBufferedLines: number = 10000,
    private rootPath: string = process.cwd(),
    private getCompactPrompt: () => boolean = () => true
  ) {
    // Enforce hard limit on buffer size to prevent memory exhaustion
    if (this.maxBufferedLines > MAX_BUFFER_LINES_HARD_LIMIT) {
      console.warn(
        `Terminal buffer size ${this.maxBufferedLines} exceeds hard limit ${MAX_BUFFER_LINES_HARD_LIMIT}. ` +
        `Capping at ${MAX_BUFFER_LINES_HARD_LIMIT} lines.`
      );
      this.maxBufferedLines = MAX_BUFFER_LINES_HARD_LIMIT;
    }
  }

  /**
   * Get UID from socket with fallback
   */
  private getUid(): string {
    return this.getSocket().data?.uid || 'unknown';
  }

  /**
   * Handle terminal RPC methods
   */
  async handle(method: string, params: any): Promise<any> {
    const uid = this.getUid();
    let result: any;
    let error: any;

    // Define read and write operations
    const readOps = ['list', 'refresh'];
    const writeOps = ['create', 'destroy', 'activate', 'send', 'resize', 'rename'];

    try {
      switch (method) {
        case 'create':
          result = await this.create(params);
          logTerminalWrite(method, params, uid, true, undefined, { terminalId: result });
          return result;
        case 'destroy':
          result = await this.destroy(params);
          logTerminalWrite(method, params, uid, true);
          return result;
        case 'activate':
          result = await this.activate(params);
          logTerminalWrite(method, params, uid, true);
          return result;
        case 'send':
          // Input arrives on every keystroke; only failures need a log entry.
          return await this.send(params);
        case 'resize':
          result = await this.resize(params);
          logTerminalWrite(method, params, uid, true);
          return result;
        case 'refresh':
          result = await this.refresh(params);
          logTerminalRead(method, params, uid, true);
          return result;
        case 'list':
          result = await this.list(params);
          logTerminalRead(method, params, uid, true, undefined, { count: result.length });
          return result;
        case 'rename':
          result = await this.rename(params);
          logTerminalWrite(method, params, uid, true);
          return result;
        default:
          throw createRPCError(ErrorCode.METHOD_NOT_FOUND, `Method not found: terminal.${method}`);
      }
    } catch (err: any) {
      error = err;
      // Log error based on operation type
      if (readOps.includes(method)) {
        logTerminalRead(method, params, uid, false, error);
      } else if (writeOps.includes(method)) {
        logTerminalWrite(method, params, uid, false, error);
      }
      throw error;
    }
  }

  /**
   * Create new terminal session
   */
  private async create(params: { cols: number; rows: number }): Promise<string> {
    const uid = this.getUid();

    // Exited sessions are hidden from the editor (see list), so drop them here
    // rather than letting invisible dead terminals pile up in memory. The
    // active one is kept so an editor still showing it can redraw its buffer.
    for (const [id, s] of this.sessions) {
      if (s.exited && s.uid === uid && id !== this.activeTerminalId) {
        this.sessions.delete(id);
      }
    }

    // Check terminal limit (dead terminals don't count)
    const userTerminals = Array.from(this.sessions.values()).filter((s) => s.uid === uid && !s.exited);

    if (userTerminals.length >= this.maxTerminals) {
      throw createRPCError(
        ErrorCode.TERMINAL_LIMIT_EXCEEDED,
        `Terminal limit exceeded (max ${this.maxTerminals})`
      );
    }

    const terminalId = this.generateId();

    // Get default shell for the platform (PowerShell on Windows)
    const shell = getTerminalShell();

    // Spawn PTY process
    let ptyProcess: pty.IPty;
    const launch = createShellLaunch(shell, this.getCompactPrompt(), userShellEnv());
    try {
      ptyProcess = pty.spawn(shell, launch.args, {
        name: 'xterm-256color',
        cols: params.cols || 80,
        rows: params.rows || 24,
        cwd: this.rootPath,
        env: launch.env,
      });
    } catch (error: any) {
      launch.cleanup();
      // Log full error details server-side for debugging
      console.error('Failed to spawn terminal:', {
        error: error.message,
        shell,
        cwd: this.rootPath,
        stack: error.stack,
      });

      // Send sanitized error to client (no system paths or stack traces)
      throw createRPCError(
        ErrorCode.INTERNAL_ERROR,
        'Failed to spawn terminal. Please check that the shell is available and the working directory is accessible.'
      );
    }

    // Create headless xterm for buffer management
    const xterm = new XtermHeadless({
      cols: params.cols || 80,
      rows: params.rows || 24,
      // Enforce hard limit as defense in depth (should already be capped in constructor)
      scrollback: Math.min(this.maxBufferedLines, MAX_BUFFER_LINES_HARD_LIMIT),
      allowProposedApi: true
    });

    const serializeAddon = new SerializeAddon();
    xterm.loadAddon(serializeAddon);

    // Shells and programs name their window with OSC 0/2. The headless xterm
    // sees every terminal's output, not only the one an editor is showing, so
    // it is the one place that can keep every title current.
    xterm.onTitleChange((rawTitle: string) => {
      const session = this.sessions.get(terminalId);
      if (!session) return;
      const title = TerminalService.cleanName(rawTitle);
      if (title === session.title) return;
      session.title = title;
      this.getSocket().emit('rpc', {
        jsonrpc: '2.0',
        method: 'terminal.titleChanged',
        params: { terminalId, title },
      });
    });

    // Connect PTY to xterm buffer
    ptyProcess.onData((data) => {
      const session = this.sessions.get(terminalId);
      if (session) {
        // Track pending write
        session.pendingWrites++;
        session.bufferDirty = true;

        // Write to xterm with callback
        xterm.write(data, () => {
          // Decrement pending writes when complete
          if (session.pendingWrites > 0) {
            session.pendingWrites--;
          }
        });
      }

      // If this is the active terminal, stream to client
      if (this.activeTerminalId === terminalId) {
        this.getSocket().emit('rpc', {
          jsonrpc: '2.0',
          method: 'terminal.output',
          params: { terminalId, data },
        });
      }
    });

    // Handle process exit
    let exitedNow!: () => void;
    const whenExited = new Promise<void>((resolve) => { exitedNow = resolve; });
    ptyProcess.onExit(({ exitCode }) => {
      launch.cleanup();
      exitedNow();
      const session = this.sessions.get(terminalId);
      if (session) {
        session.exited = true;
        session.exitCode = exitCode;
        session.exitedAt = Date.now();

        // Notify client
        this.getSocket().emit('rpc', {
          jsonrpc: '2.0',
          method: 'terminal.exited',
          params: { terminalId, exitCode },
        });
      }
    });

    // Store session
    this.sessions.set(terminalId, {
      id: terminalId,
      pty: ptyProcess,
      xterm,
      serializeAddon,
      cols: params.cols || 80,
      rows: params.rows || 24,
      exited: false,
      uid,
      pendingWrites: 0,
      createdAt: Date.now(),
      lastAttachedAt: Date.now(),
      bufferBytes: 0,
      bufferDirty: true,
      bufferMeasuredAt: 0,
      title: '',
      name: null,
      cleanupPrompt: launch.cleanup,
      whenExited,
    });

    // Send initial buffer
    await this.sendBufferRefresh(terminalId);

    return terminalId;
  }

  /**
   * Destroy terminal session
   */
  private async destroy(params: { terminalId: string }): Promise<void> {
    const session = this.sessions.get(params.terminalId);
    if (!session) {
      throw createRPCError(ErrorCode.TERMINAL_NOT_FOUND, 'Terminal not found');
    }

    // Verify ownership
    if (session.uid !== this.getUid()) {
      throw createRPCError(ErrorCode.PERMISSION_DENIED, 'Permission denied');
    }

    // Forget it first, so a failure below can't leave a closed terminal listed
    this.sessions.delete(params.terminalId);
    if (this.activeTerminalId === params.terminalId) {
      this.activeTerminalId = null;
    }

    // A running shell still writes its history on the way out; its exit
    // handler removes the prompt files after that
    if (session.exited) {
      session.cleanupPrompt();
    } else {
      session.pty.kill();
    }
  }

  /**
   * Activate terminal (start streaming)
   */
  private async activate(params: { terminalId: string }): Promise<void> {
    const session = this.sessions.get(params.terminalId);
    if (!session) {
      throw createRPCError(ErrorCode.TERMINAL_NOT_FOUND, 'Terminal not found');
    }

    // Verify ownership
    if (session.uid !== this.getUid()) {
      throw createRPCError(ErrorCode.PERMISSION_DENIED, 'Permission denied');
    }

    // Update active terminal
    this.activeTerminalId = params.terminalId;
    session.lastAttachedAt = Date.now();

    // Send full buffer refresh
    await this.sendBufferRefresh(params.terminalId);
  }

  /**
   * Send input to terminal
   */
  private async send(params: { terminalId: string; data: string }): Promise<void> {
    const session = this.sessions.get(params.terminalId);
    if (!session) {
      throw createRPCError(ErrorCode.TERMINAL_NOT_FOUND, 'Terminal not found');
    }

    // Verify ownership
    if (session.uid !== this.getUid()) {
      throw createRPCError(ErrorCode.PERMISSION_DENIED, 'Permission denied');
    }

    if (session.exited) {
      throw createRPCError(
        ErrorCode.TERMINAL_PROCESS_EXITED,
        'Terminal process has exited'
      );
    }

    // Write to PTY
    session.pty.write(params.data);
  }

  /**
   * Resize terminal
   */
  private async resize(params: { terminalId: string; cols: number; rows: number }): Promise<void> {
    const session = this.sessions.get(params.terminalId);
    if (!session) {
      throw createRPCError(ErrorCode.TERMINAL_NOT_FOUND, 'Terminal not found');
    }

    // Verify ownership
    if (session.uid !== this.getUid()) {
      throw createRPCError(ErrorCode.PERMISSION_DENIED, 'Permission denied');
    }

    // Resize PTY
    session.pty.resize(params.cols, params.rows);

    // Resize xterm buffer
    session.xterm.resize(params.cols, params.rows);

    // Update session
    session.cols = params.cols;
    session.rows = params.rows;
  }

  /**
   * Refresh terminal buffer
   */
  private async refresh(params: { terminalId: string }): Promise<void> {
    const session = this.sessions.get(params.terminalId);
    if (!session) {
      throw createRPCError(ErrorCode.TERMINAL_NOT_FOUND, 'Terminal not found');
    }

    // Verify ownership
    if (session.uid !== this.getUid()) {
      throw createRPCError(ErrorCode.PERMISSION_DENIED, 'Permission denied');
    }

    await this.sendBufferRefresh(params.terminalId);
  }

  /**
   * Name a terminal, or clear its name with an empty one so the title shows
   * again. The name lives here so every editor, and the next session of this
   * one, sees it.
   */
  private async rename(params: { terminalId: string; name?: unknown }): Promise<{ name: string | null }> {
    const session = this.sessions.get(params.terminalId);
    if (!session) {
      throw createRPCError(ErrorCode.TERMINAL_NOT_FOUND, 'Terminal not found');
    }

    // Verify ownership
    if (session.uid !== this.getUid()) {
      throw createRPCError(ErrorCode.PERMISSION_DENIED, 'Permission denied');
    }

    if (params.name != null && typeof params.name !== 'string') {
      throw createRPCError(ErrorCode.INVALID_PARAMS, 'name must be a string');
    }

    session.name = TerminalService.cleanName(params.name ?? '') || null;
    return { name: session.name };
  }

  /**
   * List terminals for current user. Editors that know about titles and names
   * pass `{ details: true }`; older ones get the bare ids they expect.
   */
  private async list(params?: { details?: boolean }): Promise<string[] | TerminalDetails[]> {
    const uid = this.getUid();
    // Exited terminals are left out: an editor restoring sessions would only
    // show a dead prompt that can't take input.
    const sessions = Array.from(this.sessions.values())
      .filter((s) => s.uid === uid && !s.exited);
    if (params?.details) {
      return sessions.map((s) => ({ id: s.id, title: s.title, name: s.name }));
    }
    return sessions.map((s) => s.id);
  }

  /**
   * One line of printable text: control characters go (a title can carry
   * escape sequences), whitespace runs collapse and the length is capped.
   */
  private static cleanName(value: string): string {
    return Array.from(String(value)
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim())
      .slice(0, MAX_TERMINAL_NAME_LENGTH)
      .join('')
      .trim();
  }

  /**
   * Send buffer refresh notification
   */
  private async sendBufferRefresh(terminalId: string): Promise<void> {
    const session = this.sessions.get(terminalId);
    if (!session) return;

    // Wait for pending writes to complete
    const waitForWrites = async () => {
      const maxWaitTime = 5000; // 5 seconds max
      const checkInterval = 10; // Check every 10ms
      let elapsed = 0;

      while (session.pendingWrites > 0 && elapsed < maxWaitTime) {
        await new Promise(resolve => setTimeout(resolve, checkInterval));
        elapsed += checkInterval;
      }

      if (elapsed >= maxWaitTime) {
        console.warn(`Timeout waiting for pending writes (${session.pendingWrites} remaining)`);
      }
    };

    await waitForWrites();

    // SerializeAddon preserves mouse tracking but omits its encoding. xterm's
    // public modes API also omits encoding, so read it from the pinned core.
    // Without this, restored editors emit legacy reports instead of the SGR
    // wheel reports the running application expects.
    const mouseEncoding = session.xterm._core?.coreMouseService?.activeEncoding;
    const mouseMode = mouseEncoding === 'SGR' ? '\x1b[?1006h'
      : mouseEncoding === 'SGR_PIXELS' ? '\x1b[?1016h' : '';
    const buffer = session.serializeAddon.serialize() + mouseMode;
    // Send to client
    this.getSocket().emit('rpc', {
      jsonrpc: '2.0',
      method: 'terminal.bufferRefresh',
      // exited/exitCode let a reconnecting editor learn about an exit it missed
      // (terminal.exited is only emitted once, at the moment the shell dies).
      params: { terminalId, buffer, exited: session.exited, exitCode: session.exitCode },
    });
  }

  /**
   * Kill a terminal from the CLI dashboard. The exit handler then marks it
   * exited and notifies the editor, which shows its "process exited" notice.
   * Shells that ignore SIGHUP get SIGKILL after a grace period.
   * @returns false when the terminal doesn't exist or already exited
   */
  kill(terminalId: string): boolean {
    const session = this.sessions.get(terminalId);
    if (!session || session.exited) return false;
    session.pty.kill();
    const timer = setTimeout(() => {
      if (!session.exited) {
        try {
          session.pty.kill('SIGKILL');
        } catch {
          // Already gone
        }
      }
    }, KILL_GRACE_MS);
    timer.unref?.();
    return true;
  }

  /**
   * Forget an exited terminal from the CLI dashboard.
   * @returns false when the terminal doesn't exist or is still running
   */
  remove(terminalId: string): boolean {
    const session = this.sessions.get(terminalId);
    if (!session || !session.exited) return false;
    this.sessions.delete(terminalId);
    if (this.activeTerminalId === terminalId) this.activeTerminalId = null;
    return true;
  }

  /**
   * Status of every session, oldest first, for the CLI dashboard.
   */
  getSummaries(): TerminalSummary[] {
    const now = Date.now();
    return Array.from(this.sessions.values())
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((session) => {
        if (session.bufferDirty && now - session.bufferMeasuredAt >= BUFFER_MEASURE_INTERVAL_MS) {
          try {
            session.bufferBytes = Buffer.byteLength(session.serializeAddon.serialize(), 'utf8');
          } catch {
            // Keep the previous measurement
          }
          session.bufferDirty = false;
          session.bufferMeasuredAt = now;
        }
        return {
          id: session.id,
          exited: session.exited,
          exitCode: session.exitCode,
          createdAt: session.createdAt,
          exitedAt: session.exitedAt,
          lastAttachedAt: session.lastAttachedAt,
          bufferBytes: session.bufferBytes,
          active: this.activeTerminalId === session.id,
        };
      });
  }

  /**
   * Generate unique terminal ID
   */
  private generateId(): string {
    return `term-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
  }

  /**
   * Cleanup all terminals. Resolves once the shells have exited and their
   * prompt files are gone, or after the kill grace period.
   */
  async cleanup(): Promise<void> {
    const exits: Promise<void>[] = [];
    for (const session of this.sessions.values()) {
      if (session.exited) {
        session.cleanupPrompt();
      } else {
        // As in destroy, the exit handler removes the prompt files
        session.pty.kill();
        exits.push(session.whenExited);
      }
    }
    this.sessions.clear();
    if (exits.length === 0) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, KILL_GRACE_MS);
      timer.unref?.();
      Promise.all(exits).then(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}
