/**
 * Ripgrep wrapper utility
 *
 * Uses system-installed ripgrep (rg) if available
 */

import { spawn } from 'child_process';

/**
 * Get the ripgrep command name for the current platform
 */
export function getRipgrepCommand(): string {
  // On Windows, try both 'rg.exe' and 'rg'
  // On Unix-like systems, use 'rg'
  return process.platform === 'win32' ? 'rg.exe' : 'rg';
}

/**
 * Check if ripgrep is available on the system PATH
 */
export async function isRipgrepAvailable(): Promise<boolean> {
  const rgCommand = getRipgrepCommand();

  // Try to execute ripgrep --version to verify it works
  return new Promise((resolve) => {
    try {
      const proc = spawn(rgCommand, ['--version'], {
        cwd: process.cwd(),
        stdio: 'ignore',
        shell: false
      });

      proc.on('error', () => resolve(false));
      proc.on('close', (code) => resolve(code === 0));
    } catch (err) {
      resolve(false)
    }
  });
}

/**
 * Execute ripgrep search (buffered - waits for completion). Aborting the
 * signal stops ripgrep and rejects.
 */
export async function executeRipgrep(
  path: string,
  args: string[],
  options?: {
    timeout?: number;
    signal?: AbortSignal;
  }
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const rgCommand = getRipgrepCommand();

  return new Promise((resolve, reject) => {
    const proc = spawn(rgCommand, args, {
      cwd: path,
      stdio: 'pipe',
      shell: false
    });

    let stdout = '';
    let stderr = '';
    let killed = false;

    // Set timeout if specified
    const timeout = options?.timeout;
    let timeoutId: NodeJS.Timeout | undefined;
    if (timeout) {
      timeoutId = setTimeout(() => {
        killed = true;
        proc.kill();
        reject(new Error(`Ripgrep execution timed out after ${timeout}ms`));
      }, timeout);
    }

    const signal = options?.signal;
    const stop = () => {
      if (killed) return;
      killed = true;
      if (timeoutId) clearTimeout(timeoutId);
      proc.kill();
      reject(new Error('Ripgrep stopped'));
    };
    if (signal?.aborted) stop();
    signal?.addEventListener('abort', stop, { once: true });

    proc.stdout?.setEncoding('utf8').on('data', (data: string) => {
      stdout += data;
    });

    proc.stderr?.on('data', (data) => {
      stderr += data.toString();
    });

    proc.on('error', (error) => {
      if (timeoutId) clearTimeout(timeoutId);
      signal?.removeEventListener('abort', stop);
      if (!killed) {
        reject(error);
      }
    });

    proc.on('close', (code) => {
      if (timeoutId) clearTimeout(timeoutId);
      signal?.removeEventListener('abort', stop);
      if (!killed) {
        resolve({
          stdout,
          stderr,
          exitCode: code ?? -1
        });
      }
    });
  });
}

/**
 * Execute ripgrep search with streaming output
 * Calls onLine for each line of output as it arrives. Aborting the signal
 * stops ripgrep, and the search resolves with what it found until then.
 */
export async function executeRipgrepStream(
  path: string,
  args: string[],
  options: {
    timeout?: number;
    onLine: (line: string) => void;
    signal?: AbortSignal;
  }
): Promise<{ exitCode: number }> {
  const rgCommand = getRipgrepCommand();

  return new Promise((resolve, reject) => {
    const proc = spawn(rgCommand, args, {
      cwd: path,
      stdio: 'pipe',
      shell: false
    });

    let killed = false;
    let buffer = '';

    // Set timeout if specified
    const timeout = options.timeout;
    let timeoutId: NodeJS.Timeout | undefined;
    if (timeout) {
      timeoutId = setTimeout(() => {
        killed = true;
        proc.kill();
        reject(new Error(`Ripgrep execution timed out after ${timeout}ms`));
      }, timeout);
    }

    const stop = () => proc.kill();
    if (options.signal?.aborted) stop();
    options.signal?.addEventListener('abort', stop, { once: true });

    // Process stdout line by line as it arrives. Decoded as a stream, so a
    // character split across chunks stays whole.
    proc.stdout?.setEncoding('utf8').on('data', (data: string) => {
      if (options.signal?.aborted) return;
      buffer += data;
      const lines = buffer.split('\n');

      // Keep the last incomplete line in the buffer
      buffer = lines.pop() || '';

      // Process complete lines
      for (const line of lines) {
        if (options.signal?.aborted) break;
        if (line.trim()) {
          options.onLine(line);
        }
      }
    });

    proc.stderr?.on('data', (_data) => {
      // Ignore stderr for now
    });

    proc.on('error', (error) => {
      if (timeoutId) clearTimeout(timeoutId);
      options.signal?.removeEventListener('abort', stop);
      if (!killed) {
        reject(error);
      }
    });

    proc.on('close', (code) => {
      if (timeoutId) clearTimeout(timeoutId);
      options.signal?.removeEventListener('abort', stop);

      // Process any remaining buffered data
      if (buffer.trim() && !options.signal?.aborted) {
        options.onLine(buffer);
      }

      if (!killed) {
        resolve({
          exitCode: code ?? -1
        });
      }
    });
  });
}
