import { spawn } from 'node:child_process';

export interface ProcessResult {
  readonly exitCode: number;
  readonly stdout: string;
}

export interface RunOptions {
  readonly cwd?: string;
  /** Receives stderr lines, and stdout lines unless `streamStdout` is false. */
  readonly onLine?: (line: string) => void;
  readonly streamStdout?: boolean;
  readonly signal?: AbortSignal;
  /**
   * Variables to add to the environment of this process only. A log-in gives Conan the password
   * this way, so that it is never on a command line.
   */
  readonly env?: Readonly<Record<string, string>>;
}

/**
 * Runs a process to completion without a shell, so arguments reach it verbatim. stdout is also
 * collected and returned so callers can parse it. Rejects if the process can't be started (e.g.
 * the executable isn't on PATH) or `signal` aborts it.
 */
export function runProcess(file: string, args: readonly string[], options: RunOptions = {}): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      cwd: options.cwd,
      shell: false,
      windowsHide: true,
      signal: options.signal,
      env: environment(options.env),
      // No process that the extension runs reads its input. If one tries to (for example, a prompt
      // that Conan's core:non_interactive does not stop), it gets the end of the input at once.
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    const streamStdout = options.streamStdout ?? true;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    forEachLine(child.stdout, line => streamStdout && options.onLine?.(line));
    forEachLine(child.stderr, line => options.onLine?.(line));

    child.on('error', reject);
    child.on('close', code => resolve({ exitCode: code ?? -1, stdout }));
  });
}

/**
 * The environment of a process: this one's, with `extra` added. On Windows the names have no case,
 * so a variable in another case is removed first, and the process gets only the value in `extra`.
 */
export function environment(extra: Readonly<Record<string, string>> = {}, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: '1', PYTHONIOENCODING: 'utf-8' };
  for (const name of Object.keys(extra)) {
    for (const existing of Object.keys(env)) {
      if (existing !== name && platform === 'win32' && existing.toUpperCase() === name.toUpperCase()) {
        delete env[existing];
      }
    }
    env[name] = extra[name];
  }
  return env;
}

function forEachLine(stream: NodeJS.ReadableStream, onLine: (line: string) => void): void {
  let pending = '';
  stream.on('data', (chunk: string) => {
    pending += chunk;
    const lines = pending.split(/\r?\n/);
    pending = lines.pop() ?? '';
    lines.forEach(onLine);
  });
  stream.on('end', () => {
    if (pending.length > 0) {
      onLine(pending);
    }
  });
}
