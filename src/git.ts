import { spawn } from 'child_process';
import * as path from 'path';

export const TRAILER = 'Github-Auto-Save';

export interface GitResult {
  stdout: string;
  stderr: string;
}

export class GitError extends Error {
  constructor(
    message: string,
    readonly args: readonly string[],
    readonly exitCode: number,
    readonly stderr: string,
  ) {
    super(message);
    this.name = 'GitError';
  }
}

export interface GitOptions {
  /** Abort a hung git process instead of blocking the sync queue forever. */
  timeoutMs?: number;
}

/** Runs git with the user's environment (credential helpers included), but never opens a prompt. */
export class Git {
  constructor(private readonly cwd: string | (() => string)) {}

  run(args: readonly string[], options: GitOptions = {}): Promise<GitResult> {
    const { timeoutMs = 120_000 } = options;
    const cwd = typeof this.cwd === 'function' ? this.cwd() : this.cwd;
    return new Promise((resolve, reject) => {
      const child = spawn('git', [...args], {
        cwd,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: '0',
          GIT_EDITOR: 'true',
          GIT_SEQUENCE_EDITOR: 'true',
        },
        windowsHide: true,
      });
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
      const timer = setTimeout(() => child.kill(), timeoutMs);
      child.on('error', (error: Error) => {
        clearTimeout(timer);
        reject(new GitError(error.message, args, -1, stderr));
      });
      child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
        clearTimeout(timer);
        const exitCode = code ?? (signal ? -1 : 0);
        if (exitCode === 0) {
          resolve({ stdout, stderr });
        } else {
          const reason = signal ? `terminated by ${signal}` : `git ${args[0]} failed (${exitCode})`;
          reject(new GitError(`${reason}: ${stderr.trim()}`, args, exitCode, stderr));
        }
      });
    });
  }

  async revParse(ref: string): Promise<string | undefined> {
    try {
      const { stdout } = await this.run(['rev-parse', '--verify', '--quiet', ref]);
      return stdout.trim() || undefined;
    } catch {
      return undefined;
    }
  }

  async repositoryRoot(): Promise<string | undefined> {
    try {
      const { stdout } = await this.run(['rev-parse', '--show-toplevel']);
      return stdout.trim() || undefined;
    } catch {
      return undefined;
    }
  }

  /** Empty when cwd is the repository root; non-empty means cwd is a subdirectory. */
  async repositoryPrefix(): Promise<string | undefined> {
    try {
      const { stdout } = await this.run(['rev-parse', '--show-prefix']);
      return stdout.replace(/\r?\n/g, '');
    } catch {
      return undefined;
    }
  }

  async currentBranch(): Promise<string | undefined> {
    try {
      const { stdout } = await this.run(['symbolic-ref', '--quiet', '--short', 'HEAD']);
      return stdout.trim() || undefined;
    } catch {
      return undefined;
    }
  }

  async hasChanges(): Promise<boolean> {
    const { stdout } = await this.run(['status', '--porcelain', '--untracked-files=normal']);
    return stdout.trim().length > 0;
  }

  async commit(message: string): Promise<boolean> {
    await this.run(['add', '-A']);
    if (!(await this.hasChanges())) {
      return false;
    }
    await this.run(['commit', '-m', message, '--trailer', `${TRAILER}: 1`]);
    return true;
  }

  async isAncestor(ancestor: string, descendant: string): Promise<boolean> {
    try {
      await this.run(['merge-base', '--is-ancestor', ancestor, descendant]);
      return true;
    } catch {
      return false;
    }
  }

  async lsRemote(remote: string, ref: string): Promise<string | undefined> {
    const { stdout } = await this.run(['ls-remote', '--heads', remote, ref], { timeoutMs: 60_000 });
    const line = stdout.split('\n').find((entry) => entry.trim());
    return line?.split(/\s+/)[0];
  }

  /** Force-pushes only when the remote branch still points at the commit we inspected. */
  async pushReplacing(remote: string, ref: string, expectedTip?: string): Promise<void> {
    const destination = `refs/heads/${ref}`;
    const lease = `--force-with-lease=${destination}:${expectedTip ?? ''}`;
    await this.run(['push', lease, remote, `HEAD:${destination}`], { timeoutMs: 180_000 });
  }
}

export interface AutoSaveConfig {
  enabledDirectory: string;
  remote: string;
  branch: string;
  debounceMs: number;
  pollIntervalMs: number;
  commitMessage: string;
  consolidateOnStartup: boolean;
}

export function localDate(date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** Matches paths on the extension host's OS, including posix paths on a remote host. */
const pathApi = process.platform === 'win32' ? path.win32 : path.posix;

export function normalizedPath(value: string): string {
  const absolute = pathApi.resolve(value);
  return absolute.replace(/[\\/]+$/, '') || pathApi.parse(absolute).root;
}

export function isAbsolutePath(value: string): boolean {
  return pathApi.isAbsolute(value);
}

export function isSamePath(a: string, b: string): boolean {
  return normalizedPath(a).toLowerCase() === normalizedPath(b).toLowerCase();
}

export interface EnabledDirectories {
  paths: string[];
  invalid: string[];
}

/** Splits `githubAutoSave.enabledDirectory` on English semicolons, keeping only unique absolute paths. */
export function parseEnabledDirectories(raw: string): EnabledDirectories {
  const paths: string[] = [];
  const invalid: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw
    .split(';')
    .map((value) => value.trim())
    .filter(Boolean)) {
    if (!isAbsolutePath(entry)) {
      invalid.push(entry);
      continue;
    }
    const normalized = normalizedPath(entry);
    if (seen.has(normalized.toLowerCase())) {
      continue;
    }
    seen.add(normalized.toLowerCase());
    paths.push(normalized);
  }
  return { paths, invalid };
}

export function isSameOrInside(root: string, candidate: string): boolean {
  const a = normalizedPath(root).toLowerCase();
  const b = normalizedPath(candidate).toLowerCase();
  return b === a || b.startsWith(a + pathApi.sep);
}

export function formatCommitMessage(template: string, date: string): string {
  const message = template.replace(/\{date\}/g, date).trim() || `chore(auto-save): ${date}`;
  return message.split(/\r?\n/)[0].trim();
}
