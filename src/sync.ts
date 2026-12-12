import * as path from 'path';
import { AutoSaveConfig, formatCommitMessage, Git, GitError, localDate, normalizedPath, TRAILER } from './git';

export interface Logger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export type SyncReason = '文件变化' | '定时检查' | '手动' | '启动合并完成后';

export interface AutoSaveState {
  /** Parent of the consolidated commit; absent when its whole history became one root commit. */
  base?: string;
  rootConsolidated?: boolean;
}

export type StateReader = (key: string) => AutoSaveState | undefined;
export type StateWriter = (key: string, value: AutoSaveState) => Promise<void>;

const STATE_PREFIX = 'githubAutoSave.state.v1:';

/**
 * Serializes every git operation into one queue: file watchers, polling, manual commands and
 * startup consolidation can never interleave commits, rebases or pushes.
 */
export class AutoSaver {
  private queue: Promise<void> = Promise.resolve();
  private active = false;
  private readonly git: Git;

  constructor(
    private readonly config: () => AutoSaveConfig,
    private readonly readState: StateReader,
    private readonly writeState: StateWriter,
    private readonly log: Logger,
  ) {
    this.git = new Git(() => config().enabledDirectory);
  }

  private get stateKey(): string {
    return STATE_PREFIX + normalizedPath(this.config().enabledDirectory).toLowerCase();
  }

  setActive(active: boolean): void {
    this.active = active;
    if (!active) {
      this.queue = Promise.resolve();
    }
  }

  /** Startup consolidation: all since-last-startup work becomes one commit. */
  startup(): Promise<void> {
    return this.enqueue(async () => {
      if (!this.active) {
        return;
      }
      await this.ensureRepository();
      const branch = await this.resolveBranch(this.config());
      if (!branch) {
        return;
      }
      await this.consolidate(branch, localDate(), true);
      await this.sync('启动合并完成后', branch);
    });
  }

  /** Manual command: consolidate everything since the last consolidated commit. */
  consolidateNow(): Promise<void> {
    return this.enqueue(async () => {
      if (!this.active) {
        return;
      }
      await this.ensureRepository();
      const branch = await this.resolveBranch(this.config());
      if (branch) {
        await this.consolidate(branch, localDate(), false);
      }
    });
  }

  syncFromEvent(reason: SyncReason): Promise<void> {
    return this.enqueue(async () => {
      if (!this.active) {
        return;
      }
      await this.ensureRepository();
      const branch = await this.resolveBranch(this.config());
      if (branch) {
        await this.sync(reason, branch);
      }
    });
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    if (!this.active) {
      return Promise.resolve();
    }
    const result = this.queue.then(task).catch((error: unknown) => {
      this.log.error(this.describeError(error));
    });
    this.queue = result;
    return result;
  }

  private async ensureRepository(): Promise<void> {
    const root = await this.git.repositoryRoot();
    if (!root) {
      throw new Error('启用目录不是 Git 仓库。请先初始化仓库并添加 GitHub 远程仓库。');
    }
    const prefix = await this.git.repositoryPrefix();
    if (prefix !== '') {
      throw new Error(`启用目录必须正好是 Git 仓库根目录。当前仓库根目录: ${path.resolve(root.trim())}`);
    }
    const { remote } = this.config();
    try {
      await this.git.lsRemote(remote, 'HEAD');
    } catch (error) {
      const detail = error instanceof GitError ? error.stderr.trim() : '';
      throw new Error(
        `无法访问远程 ${remote}。请检查 'git remote -v'、GitHub 仓库是否存在以及凭据；` +
          `或用 'git remote add ${remote} <GitHub 仓库 URL>' 添加远程。${detail ? ` Git: ${detail}` : ''}`,
      );
    }
  }

  private async resolveBranch(config: AutoSaveConfig): Promise<string | undefined> {
    const branch = config.branch || (await this.git.currentBranch());
    if (!branch) {
      this.log.warn('当前处于 detached HEAD，无法自动推送；请配置 githubAutoSave.branch。');
      return undefined;
    }
    return branch;
  }

  private async sync(reason: SyncReason, branch: string): Promise<void> {
    const config = this.config();
    const message = formatCommitMessage(config.commitMessage, localDate());
    const committed = await this.git.commit(message);
    if (!(await this.git.revParse('HEAD'))) {
      return;
    }
    await this.git.run(['push', config.remote, `HEAD:refs/heads/${branch}`], { timeoutMs: 180_000 });
    this.log.info(`${reason}: ${committed ? '已提交并推送' : '已是最新'} ${branch} -> ${config.remote}`);
  }

  /**
   * Every commit since the repository's root is eligible once consolidation is active. State
   * remembers whether that history has already been replaced; on the first run, no saved state
   * means the full history is the consolidation window.
   */
  private async resolveBase(head: string): Promise<string | undefined> {
    const state = this.readState(this.stateKey);
    if (state?.rootConsolidated) {
      return undefined;
    }
    const stored = state?.base;
    if (stored === undefined) {
      const roots = (await this.git.run(['rev-list', '--max-parents=0', head])).stdout.trim().split(/\r?\n/);
      return roots[0] ? await this.parentOf(roots[0]) : undefined;
    }
    if (!(await this.git.revParse(`${stored}^{commit}`)) || !(await this.git.isAncestor(stored, head))) {
      return await this.inferBase(head);
    }
    return stored;
  }

  /** Boundary below the trailing chain of trailer-marked commits (any date), used after history rewrites. */
  private async inferBase(head: string): Promise<string | undefined> {
    const trailers = await this.trailingOwnedCommits(head);
    if (!trailers.length) {
      return head;
    }
    return await this.parentOf(trailers[0]);
  }

  private async parentOf(hash: string): Promise<string | undefined> {
    const parents = (await this.git.run(['rev-list', '--parents', '-n', '1', hash])).stdout.trim().split(/\s+/);
    return parents[1];
  }

  /** Walks first parents from HEAD so contiguous owned commits are found without saved state. */
  private async trailingOwnedCommits(head: string): Promise<string[]> {
    const { stdout } = await this.git.run([
      'log',
      '--first-parent',
      '--format=%H%x09%B%x00',
      head,
    ]);
    const records = stdout
      .split('\0')
      .map((record) => record.replace(/^[\r\n]+/, ''))
      .filter(Boolean)
      .map((record) => {
        const [hash, ...rest] = record.split('\t');
        return { hash, body: rest.join('\t') };
      });
    const owned: string[] = [];
    for (const record of records) {
      if (!new RegExp(`^${TRAILER}: 1\\s*$`, 'm').test(record.body)) {
        break;
      }
      owned.unshift(record.hash);
    }
    return owned;
  }

  private async consolidate(branch: string, date: string, startup: boolean): Promise<void> {
    const config = this.config();
    if (startup && !config.consolidateOnStartup) {
      return;
    }
    const head = await this.git.revParse('HEAD');
    if (!head) {
      return;
    }
    const base = await this.resolveBase(head);
    const range = base ? `${base}..HEAD` : 'HEAD';
    const chain = (await this.git.run(['rev-list', '--first-parent', '--reverse', range]))
      .stdout.trim()
      .split(/\r?\n/)
      .filter(Boolean);
    if (chain.length === 0) {
      await this.saveBase(base);
      return;
    }
    // Consolidation replaces the remote branch; require local and remote to be in sync first.
    const remoteTip = await this.git.lsRemote(config.remote, branch);
    if (!remoteTip) {
      throw new Error(`远程分支 ${branch} 不存在，无法安全合并提交。`);
    }
    if (remoteTip !== head) {
      this.log.warn('本地与远程分支不一致，跳过合并以免改写用户历史。');
      await this.saveBase(base);
      return;
    }
    const message = formatCommitMessage(config.commitMessage, date);
    if (chain.length === 1) {
      const { stdout: body } = await this.git.run(['log', '-1', '--format=%B', head]);
      if (body.trim().split(/\r?\n/)[0] === message && new RegExp(`^${TRAILER}: 1\\s*$`, 'm').test(body)) {
        await this.saveBase(base);
        return;
      }
    }
    const tree = await this.git.revParse(`${head}^{tree}`);
    if (!tree) {
      throw new Error('无法读取待合并提交的目录树。');
    }
    const squashed = (
      await this.git.run([
        'commit-tree',
        tree,
        ...(base ? ['-p', base] : []),
        '-m',
        `${message}\n\n${TRAILER}: 1`,
      ])
    ).stdout.trim();
    if (squashed !== head) {
      await this.git.run(['reset', '--hard', squashed]);
      await this.git.pushReplacing(config.remote, branch, remoteTip);
    }
    await this.saveBase(base);
    const label = startup ? '启动整理' : '手动整理';
    this.log.info(`${label}: ${chain.length} 个提交已合并为 1 个 (${date}) 并推送。`);
  }

  private async saveBase(base?: string): Promise<void> {
    await this.writeState(this.stateKey, base ? { base } : { rootConsolidated: true });
  }

  private describeError(error: unknown): string {
    if (error instanceof GitError) {
      const hint = /could not read Username|Authentication failed|Permission denied|terminal prompts disabled/i.test(
        error.stderr,
      )
        ? '。请先确认 Git 凭据可用，或用 VS Code 的 Git 扩展手动完成一次认证/推送'
        : '';
      return `Git 操作失败 (git ${error.args.join(' ')}): ${error.stderr.trim() || error.message}${hint}`;
    }
    return error instanceof Error ? error.message : String(error);
  }
}
