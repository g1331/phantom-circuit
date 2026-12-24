import {
  spawn,
  type ChildProcessWithoutNullStreams,
  type SpawnOptionsWithoutStdio,
} from 'node:child_process';
import { existsSync } from 'node:fs';
import { extname, isAbsolute } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { command, terminate } from './process.ts';

export interface ResolvedCliCommand {
  binary: string;
  args: string[];
}

/**
 * Resolve a CLI binary for direct `spawn(..., { shell: false })` on Windows & Linux.
 * On Windows, prefers native `.exe` over `.cmd` shims; falls back to `cmd.exe /d /s /c`
 * for `.cmd`/`.bat` shims without triggering Node's DEP0190 `shell: true` warning.
 */
export async function resolveCliCommand(
  binary: string,
  args: string[],
): Promise<ResolvedCliCommand> {
  if (process.platform !== 'win32') return { binary, args };
  const lowerExt = extname(binary).toLowerCase();
  if (lowerExt === '.js' || lowerExt === '.mjs' || lowerExt === '.cjs') {
    return { binary: process.execPath, args: [binary, ...args] };
  }
  if (lowerExt === '.cmd' || lowerExt === '.bat') {
    return { binary: 'cmd.exe', args: ['/d', '/s', '/c', binary, ...args] };
  }
  if (lowerExt === '.exe' || isAbsolute(binary) || /[\\/]/.test(binary)) {
    return { binary, args };
  }
  try {
    const found = await command('where.exe', [binary], undefined, undefined, 10_000, false);
    if (found.code === 0) {
      const candidates = found.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && existsSync(line));
      const exe = candidates.find((p) => extname(p).toLowerCase() === '.exe');
      if (exe) return { binary: exe, args };
      const cmd = candidates.find((p) => ['.cmd', '.bat'].includes(extname(p).toLowerCase()));
      if (cmd) return { binary: 'cmd.exe', args: ['/d', '/s', '/c', cmd, ...args] };
      if (candidates[0]) return { binary: candidates[0], args };
    }
  } catch {
    // Fall through to direct spawn; caller receives normal ENOENT error.
  }
  return { binary, args };
}

export async function execCli(
  binary: string,
  args: string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    signal?: AbortSignal;
    spawn?: (
      cmd: string,
      cmdArgs: string[],
      spawnOptions: SpawnOptionsWithoutStdio,
    ) => ChildProcessWithoutNullStreams;
  } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const timeoutMs = options.timeoutMs ?? 15_000;
  if (options.signal?.aborted) {
    return { code: 130, stdout: '', stderr: 'aborted' };
  }
  const resolved = options.spawn
    ? { binary, args }
    : await resolveCliCommand(binary, args);
  const launch = options.spawn ?? spawn;
  return new Promise((resolvePromise) => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    const outDecoder = new StringDecoder('utf8');
    const errDecoder = new StringDecoder('utf8');
    let child: ChildProcessWithoutNullStreams;
    try {
      child = launch(resolved.binary, resolved.args, {
        cwd: options.cwd,
        env: options.env ?? process.env,
        windowsHide: true,
        stdio: 'pipe',
        shell: false,
      });
    } catch (error) {
      resolvePromise({
        code: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 127 : 1,
        stdout: '',
        stderr: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    const finish = (code: number, extraErr?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      stdout += outDecoder.end();
      stderr += errDecoder.end();
      if (extraErr) stderr = stderr ? `${stderr}\n${extraErr}` : extraErr;
      resolvePromise({ code, stdout, stderr });
    };
    const timer = setTimeout(() => {
      void terminate(child).catch(() => {});
      finish(124, `Timed out running ${binary}`);
    }, timeoutMs);
    timer.unref();
    const onAbort = () => {
      void terminate(child).catch(() => {});
      finish(130, 'aborted');
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout?.on('data', (chunk) => {
      stdout += outDecoder.write(chunk);
    });
    child.stderr?.on('data', (chunk) => {
      stderr += errDecoder.write(chunk);
    });
    child.once('error', (error: NodeJS.ErrnoException) => {
      finish(error.code === 'ENOENT' ? 127 : 1, error.message);
    });
    child.once('close', (code) => {
      finish(code ?? 1);
    });
    child.stdin?.end();
  });
}
