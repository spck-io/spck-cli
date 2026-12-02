import { describe, it, expect, beforeEach, vi, type Mock } from 'vitest';
/**
 * Tests for TerminalService
 */

import { TerminalService } from '../TerminalService.js';
import { ErrorCode } from '../../types.js';
import { createShellLaunch } from '../shell-prompt.js';

vi.mock('../shell-prompt.js', () => ({
  createShellLaunch: vi.fn((_shell: string, compact: boolean) => ({
    args: compact ? ['--test-compact-prompt'] : [], env: { ...process.env }, cleanup: vi.fn(),
  })),
}));

// Mock node-pty
vi.mock('node-pty', () => {
  const mockPty = {
    onData: vi.fn(),
    onExit: vi.fn(),
    write: vi.fn(),
    kill: vi.fn(),
    resize: vi.fn(),
  };

  return {
    spawn: vi.fn(() => mockPty),
  };
});

// Mock @xterm/headless
vi.mock('@xterm/headless', () => {
  const mod = {
    Terminal: vi.fn().mockImplementation(function () { return {
      write: vi.fn(),
      resize: vi.fn(),
      loadAddon: vi.fn(),
      onTitleChange: vi.fn(),
    }; }),
  };
  return { default: mod, ...mod };
});

// Mock @xterm/addon-serialize
vi.mock('@xterm/addon-serialize', () => {
  const mod = {
    SerializeAddon: vi.fn().mockImplementation(function () { return {
      serialize: vi.fn(() => 'serialized-buffer'),
    }; }),
  };
  return { default: mod, ...mod };
});

import * as pty from 'node-pty';
import XtermHeadlessModule from '@xterm/headless';
import SerializeAddonModule from '@xterm/addon-serialize';

const { Terminal: XtermHeadless } = XtermHeadlessModule as any;
const { SerializeAddon } = SerializeAddonModule as any;

describe('TerminalService', () => {
  let service: TerminalService;
  let mockSocket: any;
  let mockPtyProcess: any;
  let mockXterm: any;
  let mockSerializeAddon: any;
  let ptyDataHandler: Function | null = null;
  let ptyExitHandler: Function | null = null;
  let titleChangeHandler: Function | null = null;

  beforeEach(() => {
    // Reset all mocks
    vi.clearAllMocks();

    // Set up mock socket (with all SocketInterface properties)
    mockSocket = {
      id: 'test-socket',
      data: { uid: 'test-user-123', deviceId: 'test-device-123' },
      emit: vi.fn(),
      on: vi.fn(),
      off: vi.fn(),
      broadcast: {
        emit: vi.fn(),
      },
    };

    // Set up mock PTY process
    mockPtyProcess = {
      onData: vi.fn((handler: Function) => {
        ptyDataHandler = handler;
      }),
      onExit: vi.fn((handler: Function) => {
        ptyExitHandler = handler;
      }),
      write: vi.fn(),
      kill: vi.fn(),
      resize: vi.fn(),
    };

    // Set up mock xterm
    mockXterm = {
      write: vi.fn(),
      resize: vi.fn(),
      loadAddon: vi.fn(),
      onTitleChange: vi.fn((handler: Function) => {
        titleChangeHandler = handler;
      }),
    };

    // Set up mock serialize addon
    mockSerializeAddon = {
      serialize: vi.fn(() => 'serialized-buffer-content'),
    };

    // Configure mocks
    (pty.spawn as Mock).mockReturnValue(mockPtyProcess);
    (XtermHeadless as unknown as Mock).mockImplementation(function () { return mockXterm; });
    (SerializeAddon as unknown as Mock).mockImplementation(function () { return mockSerializeAddon; });

    // Create service
    service = new TerminalService(() => mockSocket, 10, 10000, '/test/root');

    // Reset handlers
    ptyDataHandler = null;
    ptyExitHandler = null;
    titleChangeHandler = null;
  });

  describe('Terminal Creation', () => {
    it('should create a new terminal session', async () => {
      const result = await service.handle('create', { cols: 80, rows: 24 });

      expect(result).toMatch(/^term-/);
      expect(pty.spawn).toHaveBeenCalledWith(
        expect.any(String),
        ['--test-compact-prompt'],
        expect.objectContaining({
          name: 'xterm-256color',
          cols: 80,
          rows: 24,
          cwd: '/test/root',
        })
      );
      expect(XtermHeadless).toHaveBeenCalledWith({
        allowProposedApi: true,
        cols: 80,
        rows: 24,
        scrollback: 10000,
      });
    });

    it('should use default dimensions if not provided', async () => {
      const result = await service.handle('create', {});

      expect(result).toMatch(/^term-/);
      expect(pty.spawn).toHaveBeenCalledWith(
        expect.any(String),
        ['--test-compact-prompt'],
        expect.objectContaining({
          cols: 80,
          rows: 24,
        })
      );
    });

    it('should send initial buffer refresh', async () => {
      await service.handle('create', { cols: 80, rows: 24 });

      expect(mockSocket.emit).toHaveBeenCalledWith(
        'rpc',
        expect.objectContaining({
          jsonrpc: '2.0',
          method: 'terminal.bufferRefresh',
          params: expect.objectContaining({
            buffer: 'serialized-buffer-content',
          }),
        })
      );
    });

    it('reads the prompt setting for each new terminal without changing existing sessions', async () => {
      let compact = true;
      service = new TerminalService(() => mockSocket, 10, 10000, '/test/root', () => compact);
      const first = await service.handle('create', {});
      compact = false;
      await service.handle('create', {});
      expect(pty.spawn).toHaveBeenLastCalledWith(expect.any(String), [], expect.any(Object));
      await service.handle('send', { terminalId: first, data: 'echo still-running\r' });
      expect(mockPtyProcess.write).toHaveBeenCalledWith('echo still-running\r');
    });

    it('cleans up temporary startup files if the PTY cannot start', async () => {
      (pty.spawn as Mock).mockImplementationOnce(() => { throw new Error('spawn failed'); });
      await expect(service.handle('create', {})).rejects.toMatchObject({ code: ErrorCode.INTERNAL_ERROR });
      expect(vi.mocked(createShellLaunch).mock.results[0].value.cleanup).toHaveBeenCalledOnce();
    });

    it('should set up PTY data handler', async () => {
      await service.handle('create', { cols: 80, rows: 24 });

      expect(mockPtyProcess.onData).toHaveBeenCalled();
    });

    it('should set up PTY exit handler', async () => {
      await service.handle('create', { cols: 80, rows: 24 });

      expect(mockPtyProcess.onExit).toHaveBeenCalled();
    });

    it('should enforce terminal limit', async () => {
      // Create service with limit of 2
      service = new TerminalService(() => mockSocket, 2, 10000, '/test/root');

      // Create 2 terminals successfully
      await service.handle('create', { cols: 80, rows: 24 });
      await service.handle('create', { cols: 80, rows: 24 });

      // Third should fail
      await expect(
        service.handle('create', { cols: 80, rows: 24 })
      ).rejects.toMatchObject({
        code: ErrorCode.TERMINAL_LIMIT_EXCEEDED,
        message: expect.stringContaining('Terminal limit exceeded'),
      });
    });
  });

  describe('Terminal Activation', () => {
    let terminalId: string;

    beforeEach(async () => {
      terminalId = await service.handle('create', { cols: 80, rows: 24 });
      // Clear emit calls from creation
      mockSocket.emit.mockClear();
    });

    it('should activate terminal', async () => {
      await service.handle('activate', { terminalId });

      // Should send buffer refresh
      expect(mockSocket.emit).toHaveBeenCalledWith(
        'rpc',
        expect.objectContaining({
          method: 'terminal.bufferRefresh',
          params: expect.objectContaining({
            terminalId,
            buffer: 'serialized-buffer-content',
          }),
        })
      );
    });

    it('should stream output from active terminal only', async () => {
      // Create unique mocks for each terminal
      let dataHandler1: Function | null = null;
      let dataHandler2: Function | null = null;

      const mockPty1 = {
        onData: vi.fn((handler: Function) => { dataHandler1 = handler; }),
        onExit: vi.fn(),
        write: vi.fn(),
        kill: vi.fn(),
        resize: vi.fn(),
      };

      const mockPty2 = {
        onData: vi.fn((handler: Function) => { dataHandler2 = handler; }),
        onExit: vi.fn(),
        write: vi.fn(),
        kill: vi.fn(),
        resize: vi.fn(),
      };

      // Return different mocks for each spawn call
      (pty.spawn as Mock)
        .mockReturnValueOnce(mockPty1)
        .mockReturnValueOnce(mockPty2);

      // Create two terminals
      const terminal1 = await service.handle('create', { cols: 80, rows: 24 });
      await service.handle('create', { cols: 80, rows: 24 });

      mockSocket.emit.mockClear();

      // Activate terminal1
      await service.handle('activate', { terminalId: terminal1 });

      mockSocket.emit.mockClear();

      // Simulate output from terminal1 (active)
      dataHandler1!('output from terminal 1');

      // Simulate output from terminal2 (inactive)
      dataHandler2!('output from terminal 2');

      // Only terminal1 should stream
      const outputCalls = mockSocket.emit.mock.calls.filter(
        (call: any[]) => call[1].method === 'terminal.output'
      );

      // Should only have output from terminal1
      expect(outputCalls.length).toBe(1);
      expect(outputCalls[0][1].params.terminalId).toBe(terminal1);
      expect(outputCalls[0][1].params.data).toBe('output from terminal 1');
    });

    it('should throw error for non-existent terminal', async () => {
      await expect(
        service.handle('activate', { terminalId: 'invalid-id' })
      ).rejects.toMatchObject({
        code: ErrorCode.TERMINAL_NOT_FOUND,
        message: 'Terminal not found',
      });
    });

    it('should prevent activation of other user terminals', async () => {
      // Create terminal for user-123
      const terminal1 = await service.handle('create', { cols: 80, rows: 24 });

      // Create new service for different user
      const otherSocket = {
        ...mockSocket,
        data: { uid: 'different-user', deviceId: 'different-device' },
      };
      const otherService = new TerminalService(() => otherSocket, 10, 10000, '/test/root');

      // Try to activate terminal from different user
      await expect(
        otherService.handle('activate', { terminalId: terminal1 })
      ).rejects.toMatchObject({
        code: ErrorCode.TERMINAL_NOT_FOUND,
      });
    });
  });

  describe('Sending Input', () => {
    let terminalId: string;

    beforeEach(async () => {
      terminalId = await service.handle('create', { cols: 80, rows: 24 });
    });

    it('should send input to terminal', async () => {
      await service.handle('send', { terminalId, data: 'ls\n' });

      expect(mockPtyProcess.write).toHaveBeenCalledWith('ls\n');
    });

    it('should throw error for non-existent terminal', async () => {
      await expect(
        service.handle('send', { terminalId: 'invalid-id', data: 'test' })
      ).rejects.toMatchObject({
        code: ErrorCode.TERMINAL_NOT_FOUND,
      });
    });

    it('should throw error when sending to exited terminal', async () => {
      // Simulate terminal exit
      if (ptyExitHandler) {
        ptyExitHandler({ exitCode: 0 });
      }

      await expect(
        service.handle('send', { terminalId, data: 'test' })
      ).rejects.toMatchObject({
        code: ErrorCode.TERMINAL_PROCESS_EXITED,
        message: 'Terminal process has exited',
      });
    });

    it('should prevent sending to other user terminals', async () => {
      const otherSocket = {
        ...mockSocket,
        data: { uid: 'different-user', deviceId: 'different-device' },
      };
      const otherService = new TerminalService(() => otherSocket, 10, 10000, '/test/root');

      await expect(
        otherService.handle('send', { terminalId, data: 'test' })
      ).rejects.toMatchObject({
        code: ErrorCode.TERMINAL_NOT_FOUND,
      });
    });
  });

  describe('Resizing Terminal', () => {
    let terminalId: string;

    beforeEach(async () => {
      terminalId = await service.handle('create', { cols: 80, rows: 24 });
    });

    it('should resize terminal', async () => {
      await service.handle('resize', { terminalId, cols: 120, rows: 30 });

      expect(mockPtyProcess.resize).toHaveBeenCalledWith(120, 30);
      expect(mockXterm.resize).toHaveBeenCalledWith(120, 30);
    });

    it('should throw error for non-existent terminal', async () => {
      await expect(
        service.handle('resize', { terminalId: 'invalid-id', cols: 100, rows: 50 })
      ).rejects.toMatchObject({
        code: ErrorCode.TERMINAL_NOT_FOUND,
      });
    });

    it('should prevent resizing other user terminals', async () => {
      const otherSocket = {
        ...mockSocket,
        data: { uid: 'different-user', deviceId: 'different-device' },
      };
      const otherService = new TerminalService(() => otherSocket, 10, 10000, '/test/root');

      await expect(
        otherService.handle('resize', { terminalId, cols: 100, rows: 50 })
      ).rejects.toMatchObject({
        code: ErrorCode.TERMINAL_NOT_FOUND,
      });
    });
  });

  describe('Terminal Destruction', () => {
    let terminalId: string;

    beforeEach(async () => {
      terminalId = await service.handle('create', { cols: 80, rows: 24 });
    });

    it('should destroy terminal session', async () => {
      await service.handle('destroy', { terminalId });

      expect(mockPtyProcess.kill).toHaveBeenCalled();

      // Terminal should no longer exist
      await expect(
        service.handle('send', { terminalId, data: 'test' })
      ).rejects.toMatchObject({
        code: ErrorCode.TERMINAL_NOT_FOUND,
      });
    });

    it('should throw error for non-existent terminal', async () => {
      await expect(
        service.handle('destroy', { terminalId: 'invalid-id' })
      ).rejects.toMatchObject({
        code: ErrorCode.TERMINAL_NOT_FOUND,
      });
    });

    it('forgets a running terminal at once and leaves its prompt files to the exiting shell', async () => {
      const cleanupPrompt = vi.mocked(createShellLaunch).mock.results.at(-1)!.value.cleanup;
      await service.handle('activate', { terminalId });
      await service.handle('destroy', { terminalId });

      expect(service.getSummaries()).toEqual([]);
      // zsh is still writing its history into that folder
      expect(cleanupPrompt).not.toHaveBeenCalled();

      ptyExitHandler!({ exitCode: 129 });
      expect(cleanupPrompt).toHaveBeenCalledOnce();
      expect(mockSocket.emit).not.toHaveBeenCalledWith('rpc', expect.objectContaining({ method: 'terminal.exited' }));
    });

    it('forgets an exited terminal even if removing its prompt files fails', async () => {
      ptyExitHandler!({ exitCode: 0 });
      const cleanupPrompt = vi.mocked(createShellLaunch).mock.results.at(-1)!.value.cleanup;
      cleanupPrompt.mockImplementation(() => { throw new Error('ENOTEMPTY'); });

      await expect(service.handle('destroy', { terminalId })).rejects.toThrow('ENOTEMPTY');
      expect(service.getSummaries()).toEqual([]);
    });

    it('should not kill process if already exited', async () => {
      // Simulate exit
      if (ptyExitHandler) {
        ptyExitHandler({ exitCode: 0 });
      }

      mockPtyProcess.kill.mockClear();

      await service.handle('destroy', { terminalId });

      expect(mockPtyProcess.kill).not.toHaveBeenCalled();
    });

    it('should clear active terminal ID if destroying active terminal', async () => {
      await service.handle('activate', { terminalId });
      await service.handle('destroy', { terminalId });

      // Create and activate new terminal should work
      const newTerminalId = await service.handle('create', { cols: 80, rows: 24 });
      await expect(
        service.handle('activate', { terminalId: newTerminalId })
      ).resolves.toBeUndefined();
    });

    it('should prevent destroying other user terminals', async () => {
      const otherSocket = {
        ...mockSocket,
        data: { uid: 'different-user', deviceId: 'different-device' },
      };
      const otherService = new TerminalService(() => otherSocket, 10, 10000, '/test/root');

      await expect(
        otherService.handle('destroy', { terminalId })
      ).rejects.toMatchObject({
        code: ErrorCode.TERMINAL_NOT_FOUND,
      });
    });
  });

  describe('Buffer Refresh', () => {
    let terminalId: string;

    beforeEach(async () => {
      terminalId = await service.handle('create', { cols: 80, rows: 24 });
      mockSocket.emit.mockClear();
    });

    it('should refresh terminal buffer', async () => {
      await service.handle('refresh', { terminalId });

      expect(mockSocket.emit).toHaveBeenCalledWith(
        'rpc',
        expect.objectContaining({
          method: 'terminal.bufferRefresh',
          params: expect.objectContaining({
            terminalId,
            buffer: 'serialized-buffer-content',
          }),
        })
      );
    });

    it('should throw error for non-existent terminal', async () => {
      await expect(
        service.handle('refresh', { terminalId: 'invalid-id' })
      ).rejects.toMatchObject({
        code: ErrorCode.TERMINAL_NOT_FOUND,
      });
    });

    it('should prevent refreshing other user terminals', async () => {
      const otherSocket = {
        ...mockSocket,
        data: { uid: 'different-user', deviceId: 'different-device' },
      };
      const otherService = new TerminalService(() => otherSocket, 10, 10000, '/test/root');

      await expect(
        otherService.handle('refresh', { terminalId })
      ).rejects.toMatchObject({
        code: ErrorCode.TERMINAL_NOT_FOUND,
      });
    });
  });

  describe('Mouse encoding restoration', () => {
    for (const method of ['refresh', 'activate']) {
      it.each([
        { name: 'SGR', setup: '\x1b[?1006h', sgr: 1, pixels: 2 },
        { name: 'SGR pixels', setup: '\x1b[?1016h', sgr: 2, pixels: 1 },
        { name: 'default', setup: '', sgr: 2, pixels: 2 },
        { name: 'disabled SGR', setup: '\x1b[?1006h\x1b[?1006l', sgr: 2, pixels: 2 },
        { name: 'disabled pixels', setup: '\x1b[?1016h\x1b[?1016l', sgr: 2, pixels: 2 },
        { name: 'reset', setup: '\x1b[?1006h\x1bc\x1b[?1049h\x1b[?1000h', sgr: 2, pixels: 2 },
      ])(`preserves $name mouse encoding on ${method}`, async ({ setup, sgr, pixels }) => {
        // Use real xterm instances: the serializer preserves tracking but omits encoding.
        const { default: headless } = await vi.importActual<{ default: typeof import('@xterm/headless') }>('@xterm/headless');
        const { default: serialize } = await vi.importActual<{ default: typeof import('@xterm/addon-serialize') }>('@xterm/addon-serialize');
        const source = new headless.Terminal({ cols: 80, rows: 24, allowProposedApi: true });
        const restored = new headless.Terminal({ cols: 80, rows: 24, allowProposedApi: true });
        (XtermHeadless as Mock).mockImplementationOnce(function () { return source; });
        (SerializeAddon as Mock).mockImplementationOnce(function () { return new serialize.SerializeAddon(); });
        try {
          const terminalId = await service.handle('create', { cols: 80, rows: 24 });
          ptyDataHandler!('\x1b[?1049h\x1b[?1000h' + setup + 'History');
          mockSocket.emit.mockClear();
          await service.handle(method, { terminalId });
          const refresh = mockSocket.emit.mock.calls.find(([, message]: any[]) => message.method === 'terminal.bufferRefresh');
          await new Promise<void>(resolve => restored.write(refresh![1].params.buffer, resolve));
          expect(restored.buffer.active.type).toBe('alternate');
          expect(restored.modes.mouseTrackingMode).toBe('vt200');

          // Query the restored terminal's encoding through its public parser API.
          const replies: string[] = [];
          restored.onData(data => replies.push(data));
          await new Promise<void>(resolve => restored.write('\x1b[?1006$p\x1b[?1016$p', resolve));
          expect(replies).toEqual([`\x1b[?1006;${sgr}$y`, `\x1b[?1016;${pixels}$y`]);
        } finally {
          source.dispose();
          restored.dispose();
        }
      });
    }
  });

  describe('Terminal List', () => {
    it('should list all terminals for user', async () => {
      const terminal1 = await service.handle('create', { cols: 80, rows: 24 });
      const terminal2 = await service.handle('create', { cols: 80, rows: 24 });

      const result = await service.handle('list', {});

      expect(result).toEqual([terminal1, terminal2]);
    });

    it('should leave exited terminals out of the list', async () => {
      const terminal1 = await service.handle('create', { cols: 80, rows: 24 });
      await service.handle('create', { cols: 80, rows: 24 });
      ptyExitHandler?.({ exitCode: 0 }); // the mock's handler belongs to the last terminal created

      const result = await service.handle('list', {});

      expect(result).toEqual([terminal1]);
    });

    it('should not count exited terminals toward the limit, and drop them on create', async () => {
      service = new TerminalService(() => mockSocket, 2, 10000, '/test/root');
      const terminal1 = await service.handle('create', { cols: 80, rows: 24 });
      const terminal2 = await service.handle('create', { cols: 80, rows: 24 });
      ptyExitHandler?.({ exitCode: 0 });

      const terminal3 = await service.handle('create', { cols: 80, rows: 24 });

      expect(await service.handle('list', {})).toEqual([terminal1, terminal3]);
      expect(service.getSummaries().map((s) => s.id)).not.toContain(terminal2);
    });

    it('should keep the exited terminal an editor is still showing so its buffer can be redrawn', async () => {
      const terminal1 = await service.handle('create', { cols: 80, rows: 24 });
      await service.handle('activate', { terminalId: terminal1 });
      ptyExitHandler?.({ exitCode: 0 });

      await service.handle('create', { cols: 80, rows: 24 });

      expect(service.getSummaries().map((s) => s.id)).toContain(terminal1);
      await expect(service.handle('refresh', { terminalId: terminal1 })).resolves.toBeUndefined();
    });

    it('should return empty array when no terminals exist', async () => {
      const result = await service.handle('list', {});

      expect(result).toEqual([]);
    });

    it('should only list terminals for current user', async () => {
      // Create terminal for user-123
      await service.handle('create', { cols: 80, rows: 24 });

      // Create service for different user
      const otherSocket = {
        ...mockSocket,
        data: { uid: 'different-user', deviceId: 'different-device' },
      };
      const otherService = new TerminalService(() => otherSocket, 10, 10000, '/test/root');

      // Different user should see empty list
      const result = await otherService.handle('list', {});
      expect(result).toEqual([]);
    });
  });

  describe('Titles and names', () => {
    const titleEvents = () => mockSocket.emit.mock.calls
      .filter(([, message]: any[]) => message?.method === 'terminal.titleChanged')
      .map(([, message]: any[]) => message.params);

    it('keeps the window title a program sets and tells the editor', async () => {
      const terminalId = await service.handle('create', { cols: 80, rows: 24 });

      titleChangeHandler?.('vim  main.ts\x07');
      titleChangeHandler?.('vim  main.ts\x07'); // unchanged: not sent again

      expect(titleEvents()).toEqual([{ terminalId, title: 'vim main.ts' }]);
      expect(await service.handle('list', { details: true }))
        .toEqual([{ id: terminalId, title: 'vim main.ts', name: null }]);
    });

    it('still lists bare ids for editors that do not ask for details', async () => {
      const terminalId = await service.handle('create', { cols: 80, rows: 24 });
      titleChangeHandler?.('zsh');

      expect(await service.handle('list', {})).toEqual([terminalId]);
    });

    it('renames a terminal, and an empty name goes back to the title', async () => {
      const terminalId = await service.handle('create', { cols: 80, rows: 24 });
      titleChangeHandler?.('zsh');

      expect(await service.handle('rename', { terminalId, name: '  Dev server\n' })).toEqual({ name: 'Dev server' });
      expect(await service.handle('list', { details: true }))
        .toEqual([{ id: terminalId, title: 'zsh', name: 'Dev server' }]);

      expect(await service.handle('rename', { terminalId, name: '   ' })).toEqual({ name: null });
      expect(await service.handle('list', { details: true }))
        .toEqual([{ id: terminalId, title: 'zsh', name: null }]);
    });

    it('caps titles and names at 100 characters', async () => {
      const terminalId = await service.handle('create', { cols: 80, rows: 24 });

      titleChangeHandler?.('t'.repeat(500));
      const { name } = await service.handle('rename', { terminalId, name: 'n'.repeat(500) });

      expect(name).toHaveLength(100);
      const [details] = await service.handle('list', { details: true });
      expect(details.title).toHaveLength(100);
    });

    it('rejects a name that is not a string', async () => {
      const terminalId = await service.handle('create', { cols: 80, rows: 24 });

      await expect(service.handle('rename', { terminalId, name: 42 })).rejects.toMatchObject({
        code: ErrorCode.INVALID_PARAMS,
      });
    });

    it('does not rename a missing terminal or another user\'s terminal', async () => {
      const terminalId = await service.handle('create', { cols: 80, rows: 24 });
      const otherService = new TerminalService(
        () => ({ ...mockSocket, data: { uid: 'different-user', deviceId: 'different-device' } }),
        10, 10000, '/test/root'
      );
      (otherService as any).sessions = (service as any).sessions;

      await expect(service.handle('rename', { terminalId: 'nope', name: 'x' })).rejects.toMatchObject({
        code: ErrorCode.TERMINAL_NOT_FOUND,
      });
      await expect(otherService.handle('rename', { terminalId, name: 'x' })).rejects.toMatchObject({
        code: ErrorCode.PERMISSION_DENIED,
      });
    });
  });

  describe('PTY Output Handling', () => {
    let terminalId: string;

    beforeEach(async () => {
      terminalId = await service.handle('create', { cols: 80, rows: 24 });
      mockSocket.emit.mockClear();
    });

    it('should write PTY output to xterm buffer', async () => {
      // Simulate PTY output
      if (ptyDataHandler) {
        ptyDataHandler('hello world');
      }

      expect(mockXterm.write).toHaveBeenCalledWith('hello world', expect.any(Function));
    });

    it('should stream output to client when terminal is active', async () => {
      await service.handle('activate', { terminalId });
      mockSocket.emit.mockClear();

      // Simulate PTY output
      if (ptyDataHandler) {
        ptyDataHandler('hello world');
      }

      expect(mockSocket.emit).toHaveBeenCalledWith(
        'rpc',
        expect.objectContaining({
          method: 'terminal.output',
          params: {
            terminalId,
            data: 'hello world',
          },
        })
      );
    });

    it('should not stream output when terminal is inactive', async () => {
      // Don't activate, just simulate output
      if (ptyDataHandler) {
        ptyDataHandler('hello world');
      }

      const outputCalls = mockSocket.emit.mock.calls.filter(
        (call: any[]) => call[1].method === 'terminal.output'
      );

      expect(outputCalls.length).toBe(0);
    });
  });

  describe('PTY Exit Handling', () => {
    let terminalId: string;

    beforeEach(async () => {
      terminalId = await service.handle('create', { cols: 80, rows: 24 });
      mockSocket.emit.mockClear();
    });

    it('should notify client when terminal exits', async () => {
      // Simulate PTY exit
      if (ptyExitHandler) {
        ptyExitHandler({ exitCode: 0 });
      }

      expect(mockSocket.emit).toHaveBeenCalledWith(
        'rpc',
        expect.objectContaining({
          method: 'terminal.exited',
          params: {
            terminalId,
            exitCode: 0,
          },
        })
      );
    });

    it('should mark terminal as exited', async () => {
      // Simulate PTY exit
      if (ptyExitHandler) {
        ptyExitHandler({ exitCode: 127 });
      }

      // Sending to exited terminal should fail
      await expect(
        service.handle('send', { terminalId, data: 'test' })
      ).rejects.toMatchObject({
        code: ErrorCode.TERMINAL_PROCESS_EXITED,
      });
    });

    it('should preserve buffer after exit', async () => {
      // Simulate PTY exit
      if (ptyExitHandler) {
        ptyExitHandler({ exitCode: 0 });
      }

      // Should still be able to refresh buffer
      await expect(
        service.handle('refresh', { terminalId })
      ).resolves.toBeUndefined();

      expect(mockSocket.emit).toHaveBeenCalledWith(
        'rpc',
        expect.objectContaining({
          method: 'terminal.bufferRefresh',
        })
      );
    });

    it('should report exit status in buffer refresh so a reconnecting editor learns of a missed exit', async () => {
      ptyExitHandler?.({ exitCode: 130 });
      mockSocket.emit.mockClear();

      await service.handle('activate', { terminalId });

      expect(mockSocket.emit).toHaveBeenCalledWith(
        'rpc',
        expect.objectContaining({
          method: 'terminal.bufferRefresh',
          params: expect.objectContaining({ terminalId, exited: true, exitCode: 130 }),
        })
      );
    });

    it('should report a live terminal as not exited in buffer refresh', async () => {
      await service.handle('refresh', { terminalId });

      expect(mockSocket.emit).toHaveBeenCalledWith(
        'rpc',
        expect.objectContaining({
          method: 'terminal.bufferRefresh',
          params: expect.objectContaining({ terminalId, exited: false }),
        })
      );
    });
  });

  describe('dashboard kill / remove', () => {
    it('kills a running terminal, notifies the editor on exit, and hides it from list', async () => {
      const terminalId = await service.handle('create', { cols: 80, rows: 24 });

      expect(service.kill(terminalId)).toBe(true);
      expect(mockPtyProcess.kill).toHaveBeenCalledWith();

      ptyExitHandler?.({ exitCode: 129 }); // what the shell does on SIGHUP
      expect(mockSocket.emit).toHaveBeenCalledWith('rpc', expect.objectContaining({
        method: 'terminal.exited',
        params: { terminalId, exitCode: 129 },
      }));
      expect(await service.handle('list', {})).toEqual([]);
      expect(service.kill(terminalId)).toBe(false);
    });

    it('sends SIGKILL when the shell ignores SIGHUP', async () => {
      vi.useFakeTimers();
      try {
        const terminalId = await service.handle('create', { cols: 80, rows: 24 });
        service.kill(terminalId);
        vi.advanceTimersByTime(3000);
        expect(mockPtyProcess.kill).toHaveBeenLastCalledWith('SIGKILL');
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not SIGKILL a shell that exited within the grace period', async () => {
      vi.useFakeTimers();
      try {
        const terminalId = await service.handle('create', { cols: 80, rows: 24 });
        service.kill(terminalId);
        ptyExitHandler?.({ exitCode: 129 });
        vi.advanceTimersByTime(3000);
        expect(mockPtyProcess.kill).not.toHaveBeenCalledWith('SIGKILL');
      } finally {
        vi.useRealTimers();
      }
    });

    it('removes only exited terminals', async () => {
      const terminalId = await service.handle('create', { cols: 80, rows: 24 });
      await service.handle('activate', { terminalId });

      expect(service.remove(terminalId)).toBe(false); // still running
      ptyExitHandler?.({ exitCode: 0 });
      expect(service.remove(terminalId)).toBe(true);
      expect(service.getSummaries()).toEqual([]);
    });
  });

  describe('getSummaries', () => {
    it('reports age, buffer size, last attach time and exit status', async () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(1_000_000);
        const terminalId = await service.handle('create', { cols: 80, rows: 24 });

        vi.setSystemTime(1_060_000);
        await service.handle('activate', { terminalId });

        let [summary] = service.getSummaries();
        expect(summary).toMatchObject({
          id: terminalId,
          exited: false,
          createdAt: 1_000_000,
          lastAttachedAt: 1_060_000,
          bufferBytes: Buffer.byteLength('serialized-buffer-content'),
          active: true,
        });

        vi.setSystemTime(1_120_000);
        ptyExitHandler?.({ exitCode: 1 });
        [summary] = service.getSummaries();
        expect(summary).toMatchObject({ exited: true, exitCode: 1, exitedAt: 1_120_000 });
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('Error Handling', () => {
    it('should throw error for unknown method', async () => {
      await expect(
        service.handle('unknownMethod', {})
      ).rejects.toMatchObject({
        code: ErrorCode.METHOD_NOT_FOUND,
        message: expect.stringContaining('Method not found'),
      });
    });
  });

  describe('Cleanup', () => {
    it('should kill all terminals on cleanup', async () => {
      await service.handle('create', { cols: 80, rows: 24 });
      await service.handle('create', { cols: 80, rows: 24 });

      // Clear previous calls
      mockPtyProcess.kill.mockClear();

      service.cleanup();

      // Both terminals should be killed
      expect(mockPtyProcess.kill).toHaveBeenCalledTimes(2);
    });

    it('should not kill already exited terminals', async () => {
      await service.handle('create', { cols: 80, rows: 24 });

      // Simulate exit
      if (ptyExitHandler) {
        ptyExitHandler({ exitCode: 0 });
      }

      mockPtyProcess.kill.mockClear();

      service.cleanup();

      // Should not kill exited terminal
      expect(mockPtyProcess.kill).not.toHaveBeenCalled();
    });

    it('should clear all sessions', async () => {
      await service.handle('create', { cols: 80, rows: 24 });
      await service.handle('create', { cols: 80, rows: 24 });

      service.cleanup();

      const result = await service.handle('list', {});
      expect(result).toEqual([]);
    });

    it('waits for running shells to exit, which remove their prompt files', async () => {
      await service.handle('create', { cols: 80, rows: 24 });
      const cleanupPrompt = vi.mocked(createShellLaunch).mock.results.at(-1)!.value.cleanup;
      let stopped = false;
      const cleanup = service.cleanup().then(() => { stopped = true; });

      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(stopped).toBe(false);
      expect(cleanupPrompt).not.toHaveBeenCalled();

      ptyExitHandler!({ exitCode: 129 });
      await cleanup;
      expect(cleanupPrompt).toHaveBeenCalledOnce();
    });
  });
});
