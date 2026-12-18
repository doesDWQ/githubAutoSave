import assert from 'assert/strict';
import { spawnSync } from 'child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { describe, it } from 'node:test';
import {
  AutoSaveConfig,
  formatCommitMessage,
  isSameOrInside,
  localDate,
  normalizedPath,
  parseEnabledDirectories,
  TRAILER,
} from '../git';
import { AutoSaveState, AutoSaver, Logger } from '../sync';

const testRoot = mkdtempSync(path.join(tmpdir(), 'github-auto-save-test-'));
let sequence = 0;

function sh(cwd: string, ...args: string[]): string {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.replace(/\r\n/g, '\n').trim();
}

function config(root: string, overrides: Partial<AutoSaveConfig> = {}): AutoSaveConfig {
  return {
    enabledDirectory: root,
    remote: 'origin',
    branch: 'main',
    debounceMs: 250,
    pollIntervalMs: 0,
    commitMessage: 'chore(auto-save): {date}',
    consolidateOnStartup: true,
    ...overrides,
  };
}

/** Per-fixture tag name; keep the tests' revision expressions readable. */
let baseRef = 'initial';

function fixture() {
  const id = ++sequence;
  const local = path.join(testRoot, `local-${id}`);
  const remote = path.join(testRoot, `remote-${id}`);
  sh(testRoot, 'init', '-q', '-b', 'main', local);
  sh(testRoot, 'init', '-q', '--bare', remote);
  sh(local, 'config', 'user.name', 'Test');
  sh(local, 'config', 'user.email', 'test@example.com');
  writeFileSync(path.join(local, 'notes.txt'), 'initial\n');
  sh(local, 'add', '-A');
  sh(local, 'commit', '-qm', 'initial');
  sh(local, 'remote', 'add', 'origin', remote);
  sh(local, 'push', '-qu', 'origin', 'main');
  const initial = sh(local, 'rev-parse', 'HEAD');
  baseRef = `initial-${id}`;
  sh(local, 'tag', baseRef);
  const key = `githubAutoSave.state.v1:${normalizedPath(local).toLowerCase()}`;

  const state = new Map<string, AutoSaveState>();
  const logs: string[] = [];
  const log: Logger = {
    info: (message) => logs.push(`info ${message}`),
    warn: (message) => logs.push(`warn ${message}`),
    error: (message) => logs.push(`error ${message}`),
  };
  let current = config(local);
  const saver = new AutoSaver(
    () => current,
    (key) => state.get(key),
    async (key, value) => void state.set(key, value),
    log,
  );
  saver.setActive(true);
  return { local, remote, initial, key, state, logs, saver, setConfig: (value: AutoSaveConfig) => (current = value) };
}

function change(local: string, content: string): void {
  writeFileSync(path.join(local, 'notes.txt'), content);
}

function log(local: string, ...args: string[]): string {
  return sh(local, 'log', '--format=%s', ...args.map((arg) => arg.replace(/^initial(?=\.\.|$)/, baseRef)));
}

describe('GitHub Auto Save', () => {
  it('commits file changes and pushes them to the configured remote', async () => {
    const { local, remote, saver, logs } = fixture();
    change(local, 'first change\n');
    await saver.syncFromEvent('文件变化');
    assert.match(log(local, '-1'), /^chore\(auto-save\): \d{4}-\d{2}-\d{2}$/);
    assert.match(sh(local, 'log', '-1', '--format=%B'), new RegExp(`^${TRAILER}: 1$`, 'm'));
    assert.equal(sh(local, 'rev-parse', 'HEAD'), sh(local, 'ls-remote', remote, 'refs/heads/main').split('\t')[0]);
    assert.ok(logs.some((entry) => entry.includes('已提交并推送')));
  });

  it('ignores all git operations when inactive (directory gate)', async () => {
    const { local, saver, logs } = fixture();
    saver.setActive(false);
    change(local, 'ignored\n');
    await saver.startup();
    await saver.syncFromEvent('文件变化');
    assert.equal(log(local, '-1'), 'initial');
    assert.equal(logs.length, 0);
    assert.match(sh(local, 'status', '--porcelain'), /notes\.txt/);
  });

  it('squashes all auto-save commits into one on startup and force-pushes safely', async () => {
    const { local, remote, saver, logs } = fixture();
    for (let i = 1; i <= 3; i++) {
      change(local, `change ${i}\n`);
      await saver.syncFromEvent('文件变化');
    }
    assert.equal(log(local, 'initial..HEAD').split('\n').length, 3);

    saver.setActive(false);
    saver.setActive(true);
    await saver.startup();

    assert.equal(log(local, 'initial..HEAD').split('\n').length, 1);
    assert.match(log(local, '-1'), new RegExp(`^chore\\(auto-save\\): ${localDate()}$`));
    assert.equal(sh(local, 'rev-parse', 'HEAD'), sh(local, 'ls-remote', remote, 'refs/heads/main').split('\t')[0]);
    assert.equal(sh(local, 'show', 'HEAD:notes.txt'), 'change 3');
    assert.ok(logs.some((entry) => entry.includes('4 个提交已合并为 1 个')));

    change(local, 'after consolidation\n');
    await saver.syncFromEvent('文件变化');
    assert.equal(log(local, 'initial..HEAD').split('\n').length, 2);
    assert.equal(sh(local, 'show', 'HEAD:notes.txt'), 'after consolidation');
  });

  it('squashes user commits made before startup only when they are already on the remote', async () => {
    const { local, remote, saver } = fixture();
    sh(local, 'commit', '-qm', 'user commit', '--allow-empty');
    sh(local, 'push', '-q', 'origin', 'main');
    change(local, 'auto save\n');
    await saver.syncFromEvent('文件变化');

    saver.setActive(false);
    saver.setActive(true);
    await saver.startup();

    assert.equal(log(local, 'initial..HEAD').split('\n').length, 1);
    assert.equal(sh(local, 'show', 'HEAD:notes.txt'), 'auto save');
    assert.equal(sh(local, 'rev-parse', 'HEAD'), sh(local, 'ls-remote', remote, 'refs/heads/main').split('\t')[0]);
  });

  it('leaves unpushed user commits untouched', async () => {
    const { local, saver, logs } = fixture();
    change(local, 'auto save\n');
    await saver.syncFromEvent('文件变化');
    sh(local, 'commit', '-qm', 'unpushed user commit', '--allow-empty');
    const before = log(local, '--reverse', 'initial..HEAD');

    await saver.startup();

    assert.equal(log(local, '--reverse', 'initial..HEAD'), before);
    assert.ok(logs.some((entry) => entry.includes('本地与远程分支不一致')));
  });

  it('serializes simultaneous sync triggers', async () => {
    const { local, saver } = fixture();
    change(local, 'concurrent\n');
    await Promise.all([
      saver.syncFromEvent('文件变化'),
      saver.syncFromEvent('定时检查'),
      saver.syncFromEvent('手动'),
    ]);
    assert.equal(log(local, 'initial..HEAD').split('\n').length, 1);
    assert.equal(sh(local, 'status', '--porcelain'), '');
  });

  it('recovers when stored state refers to a commit outside current history', async () => {
    const { local, state, saver, key } = fixture();
    state.set(key, { base: 'a'.repeat(40) });
    change(local, 'with stale state\n');
    await saver.syncFromEvent('文件变化');
    assert.equal(log(local, 'initial..HEAD').split('\n').length, 1);
    assert.equal(state.get(key)?.base, 'a'.repeat(40));
  });

  it('consolidates owned commits when state is missing', async () => {
    const { local, remote, saver, logs } = fixture();
    for (let i = 1; i <= 3; i++) {
      change(local, `change ${i}\n`);
      await saver.syncFromEvent('文件变化');
    }
    await saver.startup();
    assert.equal(log(local, 'initial..HEAD').split('\n').length, 1);
    assert.equal(sh(local, 'show', 'HEAD:notes.txt'), 'change 3');
    assert.equal(sh(local, 'rev-parse', 'HEAD'), sh(local, 'ls-remote', remote, 'refs/heads/main').split('\t')[0]);
    assert.ok(logs.some((entry) => entry.includes('4 个提交已合并为 1 个')));
  });

  it('keeps only one consolidated commit across repeated startups', async () => {
    const { local, saver } = fixture();
    for (let i = 1; i <= 3; i++) {
      change(local, `session ${i}\n`);
      await saver.syncFromEvent('文件变化');
      await saver.startup();
      assert.equal(log(local, 'initial..HEAD').split('\n').length, 1);
      assert.equal(sh(local, 'show', 'HEAD:notes.txt'), `session ${i}`);
    }
  });

  it('explains an unreachable remote before committing', async () => {
    const { local, saver, logs, setConfig } = fixture();
    sh(local, 'remote', 'add', 'missing', path.join(testRoot, 'nowhere.git'));
    setConfig(config(local, { remote: 'missing' }));
    change(local, 'credentials required\n');
    await saver.syncFromEvent('文件变化');
    assert.ok(logs.some((entry) => entry.startsWith('error 无法访问远程 missing')));
    assert.equal(log(local, '-1'), 'initial');
  });

  it('explains a missing remote before committing', async () => {
    const { local, saver, logs, setConfig } = fixture();
    setConfig(config(local, { remote: 'missing' }));
    await saver.syncFromEvent('手动');
    assert.ok(logs.some((entry) => entry.startsWith('error 无法访问远程 missing')));
  });

  it('uses helper predicates consistently', () => {
    assert.equal(normalizedPath(path.join(testRoot, 'a', '..', 'a') + path.sep), path.join(testRoot, 'a'));
    assert.ok(isSameOrInside(testRoot, path.join(testRoot, 'a', 'b')));
    assert.ok(!isSameOrInside(path.join(testRoot, 'a'), path.join(testRoot, 'ab')));
    assert.equal(formatCommitMessage('save {date} / {date}\nignored', '2026-12-09'), 'save 2026-12-09 / 2026-12-09');
  });

  it('parses semicolon-separated absolute directories and ignores invalid or duplicate entries', () => {
    const first = path.join(testRoot, 'first');
    const second = path.join(testRoot, 'second');
    const parsed = parseEnabledDirectories(` ${first};;${second}${path.sep};relative-dir; ${first} `);
    assert.deepEqual(parsed.paths, [first, second]);
    assert.deepEqual(parsed.invalid, ['relative-dir']);
  });

  it('normalizes absolute paths with the extension host path rules', () => {
    const separator = process.platform === 'win32' ? '\\' : '/';
    const root = process.platform === 'win32' ? path.parse(testRoot).root : '/';
    const absolute = `${root}home${separator}project`;
    assert.equal(normalizedPath(`${absolute}${separator}..${separator}project${separator}`), absolute);
    assert.ok(isSameOrInside(absolute, `${absolute}${separator}subdir`));
    assert.ok(!isSameOrInside(absolute, `${absolute}-other`));
    assert.deepEqual(parseEnabledDirectories(absolute).paths, [absolute]);
  });
});

process.on('exit', () => rmSync(testRoot, { recursive: true, force: true }));
