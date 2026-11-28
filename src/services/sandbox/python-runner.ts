/**
 * Isolated Python code interpreter (Section 13.2).
 *
 * Untrusted code never runs in this process. A run gets a fresh temporary
 * directory, a child interpreter with a *constructed* environment (never the
 * server's), a hard timeout, OS resource limits where the platform has them,
 * and a `sitecustomize.py` audit hook that refuses filesystem access outside
 * the run directory, network access, and process spawning.
 *
 * The design is deny-by-default:
 *
 *   filesystem   reads/writes only inside the run directory (plus the Python
 *                installation itself, which imports need)
 *   network      every socket, DNS and urllib audit event raises
 *   processes    subprocess, os.system, exec and fork raise
 *   secrets      the environment is rebuilt from an allowlist, so no API key,
 *                encryption key or database path exists in the child at all
 *   time         the parent SIGKILLs the process tree on timeout
 *   memory/CPU   RLIMIT_AS / RLIMIT_CPU set in the child on POSIX
 *
 * If Python is not installed the runner answers `unavailable` with a plain
 * explanation instead of failing the request with a stack trace.
 */

import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const SANDBOX_DEFAULT_TIMEOUT_MS = 5_000;
export const SANDBOX_MAX_TIMEOUT_MS = 20_000;
export const SANDBOX_MAX_CODE_LENGTH = 40_000;
export const SANDBOX_MAX_OUTPUT_BYTES = 64 * 1024;
export const SANDBOX_MAX_ARTIFACT_BYTES = 2 * 1024 * 1024;
export const SANDBOX_MAX_ARTIFACTS = 20;

export type SandboxStatus = 'completed' | 'failed' | 'timeout' | 'unavailable';

export interface SandboxFileArtifact {
  filename: string;
  mimeType: string;
  data: Buffer;
}

export interface SandboxResult {
  ok: boolean;
  status: SandboxStatus;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  durationMs: number;
  artifacts: SandboxFileArtifact[];
  error?: string;
}

export interface SandboxOptions {
  timeoutMs?: number;
  memoryLimitMb?: number;
  allowNetwork?: boolean;
  /** Extra files written into the run directory before the script starts. */
  files?: ReadonlyArray<{ name: string; content: string }>;
}

/**
 * Injected as `sitecustomize.py`, which CPython imports during startup.
 *
 * Every check is written defensively: an audit hook runs on untrusted paths and
 * must raise a clean Python exception rather than crash the interpreter.
 */
const SITECUSTOMIZE = String.raw`
import os
import sys

RUN_DIR = os.path.realpath(os.environ.get("SANDBOX_RUN_DIR", os.getcwd()))
ALLOW_NETWORK = os.environ.get("SANDBOX_ALLOW_NETWORK") == "1"
ALLOWED_PREFIXES = []
for _prefix in (sys.prefix, sys.base_prefix, sys.exec_prefix, os.path.dirname(os.__file__)):
    try:
        if _prefix:
            ALLOWED_PREFIXES.append(os.path.realpath(_prefix) + os.sep)
    except Exception:
        pass

# Resource bounds (POSIX only; Windows has no resource module).
try:
    import resource

    _memory = int(os.environ.get("SANDBOX_MEMORY_MB", "256")) * 1024 * 1024
    _cpu = int(os.environ.get("SANDBOX_CPU_SECONDS", "10"))
    resource.setrlimit(resource.RLIMIT_AS, (_memory, _memory))
    resource.setrlimit(resource.RLIMIT_CPU, (_cpu, _cpu))
    resource.setrlimit(resource.RLIMIT_NOFILE, (64, 64))
    resource.setrlimit(resource.RLIMIT_FSIZE, (32 * 1024 * 1024, 32 * 1024 * 1024))
except Exception:
    pass

def _resolve(value):
    try:
        if isinstance(value, bytes):
            value = os.fsdecode(value)
        if not isinstance(value, str) or value == "":
            return None
        return os.path.realpath(value)
    except Exception:
        return None

def _inside(target):
    if target is None:
        return True
    return target == RUN_DIR or target.startswith(RUN_DIR + os.sep)

def _allowed(target):
    if _inside(target):
        return True
    if target is None:
        return True
    return any(target.startswith(prefix) for prefix in ALLOWED_PREFIXES)

def _deny(message):
    raise PermissionError(message)

_NETWORK_EVENTS = (
    "socket.connect",
    "socket.getaddrinfo",
    "socket.gethostbyname",
    "socket.gethostbyaddr",
    "socket.bind",
    "urllib.Request",
    "http.client.connect",
    "ftplib.connect",
    "smtplib.connect",
)
_PROCESS_EVENTS = (
    "subprocess.Popen",
    "os.system",
    "os.exec",
    "os.posix_spawn",
    "os.spawn",
    "os.fork",
    "os.forkpty",
    "pty.spawn",
)

def _audit(event, args):
    if event in _NETWORK_EVENTS:
        if not ALLOW_NETWORK:
            _deny("network access is disabled in this sandbox")
        return

    if event in _PROCESS_EVENTS:
        _deny("starting another process is disabled in this sandbox")

    if event == "open":
        target = _resolve(args[0] if args else None)
        if target is not None and not _allowed(target):
            _deny("sandbox filesystem access denied: " + target)
        return

    if event in ("os.remove", "os.rename", "os.replace", "os.link", "os.symlink", "os.chmod", "os.chown"):
        for argument in args[:2]:
            target = _resolve(argument)
            if target is not None and not _inside(target):
                _deny("sandbox filesystem access denied: " + target)
        return

    if event in ("os.mkdir", "os.rmdir", "os.chdir", "os.truncate"):
        target = _resolve(args[0] if args else None)
        if target is not None and not _inside(target):
            _deny("sandbox filesystem access denied: " + target)

sys.addaudithook(_audit)
`;

const MIME_BY_EXTENSION: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.json': 'application/json',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.html': 'text/html',
  '.pdf': 'application/pdf',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.zip': 'application/zip',
};

const RESERVED_FILES = new Set(['main.py', 'sitecustomize.py']);

/**
 * The interpreter to use, or undefined when none is installed.
 *
 * On Windows `python` on PATH is often the Microsoft Store alias or the Python
 * install-manager shim, which starts a downloader instead of the script. The
 * `py` launcher knows where the real executable is, so ask it once and spawn
 * that path directly: it also means a timeout kills Python itself rather than
 * a launcher that leaves its child behind holding the work directory.
 */
let resolvedWindowsPython: string | null | undefined;

function windowsPythonPath(): string | undefined {
  if (resolvedWindowsPython !== undefined) return resolvedWindowsPython ?? undefined;
  try {
    const output = execFileSync('py', ['-3', '-c', 'import sys;print(sys.executable)'], {
      encoding: 'utf8',
      timeout: 5_000,
      windowsHide: true,
    }).trim();
    resolvedWindowsPython = output === '' ? null : output;
  } catch {
    resolvedWindowsPython = null;
  }
  return resolvedWindowsPython ?? undefined;
}

function interpreterCandidates(): string[] {
  const configured = (process.env['SANDBOX_PYTHON'] ?? '').trim();
  if (configured !== '') return [configured];
  if (process.platform === 'win32') {
    const resolved = windowsPythonPath();
    return resolved === undefined ? ['python', 'python3'] : [resolved];
  }
  return ['python3', 'python'];
}

interface SpawnOutcome {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  missing: boolean;
}

/** Runs one interpreter, resolving as soon as it exits or is killed. */
function spawnPython(
  interpreter: string,
  cwd: string,
  timeoutMs: number,
  memoryLimitMb: number,
  allowNetwork: boolean,
): Promise<SpawnOutcome> {
  return new Promise((resolve) => {
    // A constructed environment: nothing from process.env is inherited except
    // the pieces the platform needs to load Python at all.
    const environment: NodeJS.ProcessEnv = {
      PATH: process.env['PATH'] ?? '',
      HOME: cwd,
      USERPROFILE: cwd,
      TMPDIR: cwd,
      TEMP: cwd,
      TMP: cwd,
      LANG: 'C.UTF-8',
      LC_ALL: 'C.UTF-8',
      PYTHONPATH: cwd,
      PYTHONNOUSERSITE: '1',
      PYTHONIOENCODING: 'utf-8',
      PYTHONDONTWRITEBYTECODE: '1',
      SANDBOX_RUN_DIR: cwd,
      SANDBOX_ALLOW_NETWORK: allowNetwork ? '1' : '0',
      SANDBOX_MEMORY_MB: String(memoryLimitMb),
      SANDBOX_CPU_SECONDS: String(Math.max(1, Math.ceil(timeoutMs / 1000))),
    };
    // Windows cannot start a process (or load Python) without these.
    for (const key of ['SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'NUMBER_OF_PROCESSORS']) {
      const value = process.env[key];
      if (value !== undefined) environment[key] = value;
    }

    let child;
    try {
      // No -I/-E: sitecustomize is loaded from the script directory, and
      // isolated mode would ignore the PYTHONPATH that makes it importable.
      child = spawn(interpreter, ['main.py'], {
        cwd,
        env: environment,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch {
      resolve({ stdout: '', stderr: '', exitCode: null, timedOut: false, missing: true });
      return;
    }

    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const append = (current: string, chunk: Buffer): string => {
      if (current.length >= SANDBOX_MAX_OUTPUT_BYTES) return current;
      const next = current + chunk.toString('utf8');
      return next.length > SANDBOX_MAX_OUTPUT_BYTES
        ? `${next.slice(0, SANDBOX_MAX_OUTPUT_BYTES)}\n…output truncated at ${SANDBOX_MAX_OUTPUT_BYTES} bytes`
        : next;
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout = append(stdout, chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = append(stderr, chunk);
    });

    child.on('error', (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      resolve({
        stdout,
        stderr,
        exitCode: null,
        timedOut,
        missing: error.code === 'ENOENT',
      });
    });

    const timer = setTimeout(() => {
      timedOut = true;
      // SIGKILL on POSIX; on Windows Node maps it to TerminateProcess.
      child.kill('SIGKILL');
    }, timeoutMs);

    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, exitCode: code, timedOut, missing: false });
    });
  });
}

function collectArtifacts(directory: string): SandboxFileArtifact[] {
  const artifacts: SandboxFileArtifact[] = [];

  const walk = (current: string, depth: number): void => {
    if (depth > 2 || artifacts.length >= SANDBOX_MAX_ARTIFACTS) return;
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (artifacts.length >= SANDBOX_MAX_ARTIFACTS) return;
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === '__pycache__' || entry.name.startsWith('.')) continue;
        walk(fullPath, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      const relative = path.relative(directory, fullPath).split(path.sep).join('/');
      if (RESERVED_FILES.has(relative)) continue;
      if (relative.startsWith('sitecustomize')) continue;
      try {
        const stat = statSync(fullPath);
        if (stat.size === 0 || stat.size > SANDBOX_MAX_ARTIFACT_BYTES) continue;
        artifacts.push({
          filename: relative,
          mimeType: MIME_BY_EXTENSION[path.extname(entry.name).toLowerCase()] ?? 'application/octet-stream',
          data: readFileSync(fullPath),
        });
      } catch {
        // A file that vanished or is unreadable is simply not an artifact.
      }
    }
  };

  walk(directory, 0);
  return artifacts;
}

/**
 * Runs Python code in an isolated temporary directory and always removes it.
 *
 * Never throws for a failure inside the sandbox: a timeout, a syntax error and
 * a permission refusal are all normal results the UI renders.
 */
export async function runPythonInSandbox(
  code: string,
  options: SandboxOptions = {},
): Promise<SandboxResult> {
  const started = Date.now();
  const timeoutMs = Math.min(
    Math.max(options.timeoutMs ?? SANDBOX_DEFAULT_TIMEOUT_MS, 100),
    SANDBOX_MAX_TIMEOUT_MS,
  );
  const memoryLimitMb = Math.min(Math.max(options.memoryLimitMb ?? 256, 32), 1024);

  if (typeof code !== 'string' || code.trim() === '') {
    return {
      ok: false,
      status: 'failed',
      stdout: '',
      stderr: '',
      exitCode: null,
      durationMs: 0,
      artifacts: [],
      error: 'Provide "code" to run.',
    };
  }
  if (code.length > SANDBOX_MAX_CODE_LENGTH) {
    return {
      ok: false,
      status: 'failed',
      stdout: '',
      stderr: '',
      exitCode: null,
      durationMs: 0,
      artifacts: [],
      error: `Code must be at most ${SANDBOX_MAX_CODE_LENGTH} characters.`,
    };
  }

  const directory = mkdtempSync(path.join(os.tmpdir(), 'chatbotai-sandbox-'));
  try {
    mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(directory, 'main.py'), code, 'utf8');
    writeFileSync(path.join(directory, 'sitecustomize.py'), SITECUSTOMIZE, 'utf8');
    for (const file of options.files ?? []) {
      const safeName = path.basename(file.name);
      if (safeName === '' || safeName === '.' || safeName === '..') continue;
      writeFileSync(path.join(directory, safeName), file.content, 'utf8');
    }

    let missing = true;
    let outcome: SpawnOutcome | undefined;

    for (const interpreter of interpreterCandidates()) {
      // eslint-disable-next-line no-await-in-loop
      outcome = await spawnPython(
        interpreter,
        directory,
        timeoutMs,
        memoryLimitMb,
        options.allowNetwork === true,
      );
      if (!outcome.missing) {
        missing = false;
        break;
      }
    }

    if (missing || outcome === undefined) {
      return {
        ok: false,
        status: 'unavailable',
        stdout: '',
        stderr: '',
        exitCode: null,
        durationMs: Date.now() - started,
        artifacts: [],
        error:
          'No Python interpreter is available on this host. Install python3, or set SANDBOX_PYTHON to its path.',
      };
    }

    const artifacts = collectArtifacts(directory);
    const durationMs = Date.now() - started;

    if (outcome.timedOut) {
      return {
        ok: false,
        status: 'timeout',
        stdout: outcome.stdout,
        stderr: `${outcome.stderr}${outcome.stderr === '' ? '' : '\n'}Execution exceeded the ${timeoutMs} ms limit and was stopped.`.trim(),
        exitCode: null,
        durationMs,
        artifacts,
        error: `Execution timed out after ${timeoutMs} ms.`,
      };
    }

    const ok = outcome.exitCode === 0;
    return {
      ok,
      status: ok ? 'completed' : 'failed',
      stdout: outcome.stdout,
      stderr: outcome.stderr,
      exitCode: outcome.exitCode,
      durationMs,
      artifacts,
      ...(ok ? {} : { error: outcome.stderr.trim() === '' ? 'The script exited with a non-zero status.' : outcome.stderr.trim().split('\n').slice(-1)[0] }),
    };
  } catch (error) {
    return {
      ok: false,
      status: 'failed',
      stdout: '',
      stderr: '',
      exitCode: null,
      durationMs: Date.now() - started,
      artifacts: [],
      error: error instanceof Error ? error.message : 'The sandbox could not start.',
    };
  } finally {
    // Windows releases a terminating child's handles a moment after `close`;
    // retry briefly so a killed run does not leave its work directory behind.
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        rmSync(directory, { recursive: true, force: true });
        break;
      } catch {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
      }
    }
  }
}

/** True when this host looks like it can run the interpreter. */
export function pythonLikelyAvailable(): boolean {
  if ((process.env['SANDBOX_PYTHON'] ?? '') !== '') return existsSync(process.env['SANDBOX_PYTHON'] as string);
  return true;
}
