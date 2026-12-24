import {
  spawn,
  type ChildProcessWithoutNullStreams,
  type SpawnOptionsWithoutStdio,
} from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, extname, isAbsolute, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { command, terminate } from './process.ts';
import { Fault } from './store-core.ts';

export interface ResolvedCliCommand {
  binary: string;
  args: string[];
}

/**
 * Characters interpreted specially by `cmd.exe /d /s /c` (command separators, pipes,
 * redirections, env expansion, quotes, or newlines that truncate arguments).
 */
const CMD_METACHARS = /[\r\n\0&|<>^%!"`]/;

/**
 * Resolve an npm/pnpm/volta `.cmd`/`.bat` shim on Windows directly to its underlying
 * `.exe` or Node `.js`/`.mjs`/`.cjs` entrypoint so we never route arbitrary/multi-line
 * CLI arguments through `cmd.exe /c`.
 */
export function resolveWindowsCmdShim(
  cmdPath: string,
  args: string[],
): ResolvedCliCommand | undefined {
  let content: string;
  try {
    content = readFileSync(cmdPath, 'utf8').slice(0, 16_384);
  } catch {
    return undefined;
  }
  const baseDir = dirname(cmdPath);

  // Match relative shim targets like `"%dp0%\node_modules\...\bin\cli.exe"` or `"%~dp0\...\cli.js"`
  const relativeRe = /"%(?:~)?dp0%[\\/]([^"\r\n]+?\.(?:exe|js|mjs|cjs))"/gi;
  for (const match of content.matchAll(relativeRe)) {
    const candidate = resolve(baseDir, match[1]);
    if (!existsSync(candidate)) continue;
    const ext = extname(candidate).toLowerCase();
    if (ext === '.exe') return { binary: candidate, args };
    return { binary: process.execPath, args: [candidate, ...args] };
  }

  // Match absolute executable or script targets inside custom shims
  const absoluteRe = /"([A-Za-z]:[\\/][^"\r\n]+?\.(?:exe|js|mjs|cjs))"/gi;
  for (const match of content.matchAll(absoluteRe)) {
    const candidate = match[1];
    if (/\\node\.exe$/i.test(candidate)) continue;
    if (!existsSync(candidate)) continue;
    const ext = extname(candidate).toLowerCase();
    if (ext === '.exe') return { binary: candidate, args };
    return { binary: process.execPath, args: [candidate, ...args] };
  }

  return undefined;
}

function safeCmdFallback(cmdPath: string, args: string[]): ResolvedCliCommand {
  if (CMD_METACHARS.test(cmdPath)) {
    throw new Fault('Windows .cmd 启动路径包含不安全字符，已拒绝通过 cmd.exe 执行', 409);
  }
  if (args.some((arg) => CMD_METACHARS.test(arg))) {
    throw new Fault(
      '无法将 Windows .cmd 包装脚本解析为直接可执行文件，且参数包含换行或 shell 元字符，已拒绝通过 cmd.exe 执行；请在 Harness 配置中指定 .exe 或 .js 入口路径',
      409,
    );
  }
  return { binary: 'cmd.exe', args: ['/d', '/s', '/c', cmdPath, ...args] };
}

/**
 * Resolve a CLI binary for direct `spawn(..., { shell: false })` on Windows & Linux.
 * On Windows, prefers native `.exe`, then resolves `.cmd`/`.bat` shims directly to their
 * underlying `.exe` or `.js` target so `cmd.exe /c` is avoided; only falls back to
 * `cmd.exe /d /s /c` when every argument is free of newlines and shell metacharacters.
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
    return resolveWindowsCmdShim(binary, args) ?? safeCmdFallback(binary, args);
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
      for (const p of candidates) {
        if (['.cmd', '.bat'].includes(extname(p).toLowerCase())) {
          const direct = resolveWindowsCmdShim(p, args);
          if (direct) return direct;
        }
      }
      const cmd = candidates.find((p) => ['.cmd', '.bat'].includes(extname(p).toLowerCase()));
      if (cmd) return safeCmdFallback(cmd, args);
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
