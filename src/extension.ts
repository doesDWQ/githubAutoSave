import * as vscode from 'vscode';
import {
  AutoSaveConfig,
  isSameOrInside,
  isSamePath,
  localDate,
  normalizedPath,
  parseEnabledDirectories,
} from './git';
import { AutoSaveState, AutoSaver, Logger } from './sync';

let extensionContext: vscode.ExtensionContext;
let output: vscode.OutputChannel;
let status: vscode.StatusBarItem;
let savers = new Map<string, AutoSaver>();
let extensionActive = false;
let fileUriScheme = 'file';
let watchers: vscode.Disposable[] = [];
let debounceTimer: NodeJS.Timeout | undefined;
let pollTimer: NodeJS.Timeout | undefined;
let busy = false;
let refreshChain: Promise<void> = Promise.resolve();

const logger: Logger = {
  info: (message) => output.appendLine(`[${new Date().toLocaleTimeString()}] ${message}`),
  warn: (message) => {
    output.appendLine(`[${new Date().toLocaleTimeString()}] WARN ${message}`);
    void vscode.window.showWarningMessage(`GitHub Auto Save: ${message}`);
  },
  error: (message) => {
    output.appendLine(`[${new Date().toLocaleTimeString()}] ERROR ${message}`);
    void vscode.window.showErrorMessage(`GitHub Auto Save: ${message}`);
  },
};

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  extensionContext = context;
  output = vscode.window.createOutputChannel('GitHub Auto Save');
  status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  status.command = 'githubAutoSave.showStatus';
  context.subscriptions.push(output, status);

  context.subscriptions.push(
    vscode.commands.registerCommand('githubAutoSave.setEnabledDirectory', () => pickDirectory()),
    vscode.commands.registerCommand('githubAutoSave.disable', () => disable()),
    vscode.commands.registerCommand('githubAutoSave.showStatus', () => showStatus()),
    vscode.commands.registerCommand('githubAutoSave.syncNow', () =>
      runEach('手动', (saver) => saver.syncFromEvent('手动')),
    ),
    vscode.commands.registerCommand('githubAutoSave.consolidateToday', () =>
      runEach('合并为单个提交', (saver) => saver.consolidateNow()),
    ),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('githubAutoSave')) {
        void refresh();
      }
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => void refresh()),
  );

  await refresh(true);
}

export function deactivate(): void {
  clearTimers();
  disposeWatchers();
  deactivateSavers();
}

function readState(key: string): AutoSaveState | undefined {
  return extensionContext.workspaceState.get<AutoSaveState>(key);
}

function writeState(key: string, value: AutoSaveState): Promise<void> {
  return Promise.resolve(extensionContext.workspaceState.update(key, value));
}

function createSaver(directory: string): AutoSaver {
  return new AutoSaver(
    () => ({ ...readConfig(), enabledDirectory: directory }),
    readState,
    writeState,
    logger,
  );
}

function readConfig(): AutoSaveConfig {
  const config = vscode.workspace.getConfiguration('githubAutoSave');
  const clamped = (value: number, fallback: number, min: number) =>
    Number.isFinite(value) && value >= min ? value : fallback;
  return {
    enabledDirectory: config.get<string>('enabledDirectory', '').trim(),
    remote: config.get<string>('remote', 'origin').trim() || 'origin',
    branch: config.get<string>('branch', '').trim(),
    debounceMs: clamped(config.get<number>('debounceMs', 2000), 2000, 250),
    pollIntervalMs: clamped(config.get<number>('pollIntervalMs', 30000), 30000, 0),
    commitMessage: config.get<string>('commitMessage', 'chore(auto-save): {date}'),
    consolidateOnStartup: config.get<boolean>('consolidateOnStartup', true),
  };
}

/** Gate 1: a workspace folder inside any designated directory activates the extension. */
function inEnabledDirectory(directories: string[]): boolean {
  if (directories.length === 0) {
    return false;
  }
  const folders = vscode.workspace.workspaceFolders ?? [];
  return folders.some((folder) =>
    folder.uri.scheme === fileUriScheme &&
    directories.some((directory) => isSameOrInside(directory, folder.uri.fsPath)),
  );
}

/** Only file-like schemes have a local path that git and a file watcher can address. */
function localFileScheme(): string | undefined {
  const schemes = new Set(vscode.workspace.workspaceFolders?.map((folder) => folder.uri.scheme) ?? []);
  if (schemes.size !== 1) {
    return undefined;
  }
  const [scheme] = schemes;
  return scheme !== 'untitled' && scheme !== 'vscode-remote' ? scheme : undefined;
}

async function refresh(startup = false): Promise<void> {
  // Configuration and workspace-folder events can arrive back to back; apply the latest state once.
  refreshChain = refreshChain.catch(() => undefined).then(() => applyRefresh(startup));
  return refreshChain;
}

async function applyRefresh(startup: boolean): Promise<void> {
  const config = readConfig();
  const { paths: directories, invalid } = parseEnabledDirectories(config.enabledDirectory);
  for (const entry of invalid) {
    logger.warn(`忽略无效的启用目录（必须是绝对路径）: ${entry}`);
  }

  fileUriScheme = localFileScheme() ?? 'file';
  const active = inEnabledDirectory(directories);
  extensionActive = active;
  clearTimers();
  disposeWatchers();
  updateStatus(active);
  if (!active) {
    deactivateSavers();
    logger.info('未启用: 没有匹配的启用目录，插件不执行任何 Git 操作。');
    return;
  }

  const roots: string[] = [];
  for (const directory of directories) {
    try {
      const stat = await vscode.workspace.fs.stat(vscode.Uri.file(directory));
      if ((stat.type & vscode.FileType.Directory) === 0) {
        throw new Error('not a directory');
      }
      roots.push(directory);
    } catch {
      logger.warn(`启用目录不存在或不是目录: ${directory}`);
    }
  }
  if (roots.length === 0) {
    extensionActive = false;
    updateStatus(false);
    deactivateSavers();
    return;
  }

  replaceSavers(roots);
  for (const root of roots) {
    const patterns = [
      new vscode.RelativePattern(vscode.Uri.file(root).with({ scheme: fileUriScheme }), '**/*'),
      new vscode.RelativePattern(vscode.Uri.file(root).with({ scheme: fileUriScheme }), '**/.git/refs/**'),
      new vscode.RelativePattern(vscode.Uri.file(root).with({ scheme: fileUriScheme }), '**/.git/HEAD'),
    ];
    for (const pattern of patterns) {
      const watcher = vscode.workspace.createFileSystemWatcher(pattern);
      const schedule = () => scheduleSync(config.debounceMs);
      watchers.push(
        watcher,
        watcher.onDidCreate(schedule),
        watcher.onDidChange(schedule),
        watcher.onDidDelete(schedule),
      );
    }
  }

  if (config.pollIntervalMs > 0) {
    pollTimer = setInterval(
      () => void runEach('定时检查', (saver) => saver.syncFromEvent('定时检查')),
      config.pollIntervalMs,
    );
  }
  logger.info(`已启用: ${roots.join('; ')} (remote=${config.remote}, branch=${config.branch || '当前分支'})`);

  if (startup) {
    await runEach('启动整理', (saver) => saver.startup());
  } else {
    await runEach('配置变化', (saver) => saver.syncFromEvent('文件变化'));
  }
}

function scheduleSync(debounceMs: number): void {
  if (debounceTimer || savers.size === 0) {
    // A pending debounce already covers this burst of changes.
    return;
  }
  debounceTimer = setTimeout(() => {
    debounceTimer = undefined;
    void runEach('文件变化', (saver) => saver.syncFromEvent('文件变化'));
  }, debounceMs);
}

async function runEach(label: string, task: (saver: AutoSaver) => Promise<void>): Promise<void> {
  const targets = [...savers.values()];
  if (targets.length === 0) {
    return;
  }
  await run(label, async () => {
    await Promise.all(targets.map((saver) => task(saver)));
  });
}

async function run(label: string, task: () => Promise<void>): Promise<void> {
  if (busy) {
    logger.info(`${label}: 已有同步任务，跳过重复触发。`);
    return;
  }
  busy = true;
  status.text = '$(sync~spin) GitHub Auto Save';
  status.tooltip = '正在提交并推送到 GitHub';
  try {
    await task();
  } finally {
    busy = false;
    updateStatus(extensionActive);
  }
}

function updateStatus(active: boolean): void {
  status.text = active ? '$(cloud-upload) GitHub Auto Save' : '$(circle-slash) GitHub Auto Save';
  status.tooltip = active ? '点击查看状态' : '未启用：点击查看状态';
  status.show();
}

async function pickDirectory(): Promise<void> {
  const selection = await vscode.window.showOpenDialog({
    canSelectFiles: false,
    canSelectFolders: true,
    canSelectMany: false,
    openLabel: '设为 GitHub Auto Save 启用目录',
  });
  const uri = selection?.[0];
  if (!uri) {
    return;
  }
  if (uri.scheme !== 'file') {
    void vscode.window.showErrorMessage('请选择当前工作区文件系统中的目录。');
    return;
  }
  const directory = normalizedPath(uri.fsPath);
  try {
    const stat = await vscode.workspace.fs.stat(uri);
    if ((stat.type & vscode.FileType.Directory) === 0) {
      throw new Error('not a directory');
    }
  } catch {
    void vscode.window.showErrorMessage(`目录不存在或不是目录: ${directory}`);
    return;
  }
  const config = vscode.workspace.getConfiguration('githubAutoSave');
  const raw = config.get<string>('enabledDirectory', '') ?? '';
  const { paths } = parseEnabledDirectories(raw);
  if (paths.some((entry) => isSamePath(entry, directory))) {
    void vscode.window.showInformationMessage(`GitHub Auto Save 已包含启用目录: ${directory}`);
    return;
  }
  const trimmed = raw.trim();
  const next = trimmed ? `${trimmed};${directory}` : directory;
  await config.update('enabledDirectory', next, vscode.ConfigurationTarget.Workspace);
  void vscode.window.showInformationMessage(`GitHub Auto Save 已加入启用目录: ${directory}`);
}

async function disable(): Promise<void> {
  await vscode.workspace
    .getConfiguration('githubAutoSave')
    .update('enabledDirectory', '', vscode.ConfigurationTarget.Workspace);
  void vscode.window.showInformationMessage('GitHub Auto Save 已取消启用目录。');
}

function showStatus(): void {
  const config = readConfig();
  const { paths, invalid } = parseEnabledDirectories(config.enabledDirectory);
  fileUriScheme = localFileScheme() ?? 'file';
  const active = inEnabledDirectory(paths);
  const lines = active
    ? [
        '已启用目录:',
        ...paths.map((directory) => `  ${directory}`),
        `远程: ${config.remote}`,
        `分支: ${config.branch || '当前分支'}`,
        `当日整理: ${localDate()}`,
      ]
    : [
        '未启用: 请设置 githubAutoSave.enabledDirectory（多个绝对路径用英文分号 ; 分隔），并打开其中任意一个目录（或其子目录）作为工作区。',
      ];
  if (invalid.length) {
    lines.push(`已忽略非绝对路径: ${invalid.join('; ')}`);
  }
  output.show(true);
  void vscode.window.showInformationMessage(lines.join('\n'));
}

function replaceSavers(roots: string[]): void {
  const next = new Map<string, AutoSaver>();
  for (const root of roots) {
    const saved = savers.get(root) ?? createSaver(root);
    saved.setActive(true);
    next.set(root, saved);
  }
  for (const [root, saved] of savers) {
    if (!next.has(root)) {
      saved.setActive(false);
    }
  }
  savers = next;
}

function deactivateSavers(): void {
  for (const saved of savers.values()) {
    saved.setActive(false);
  }
  savers.clear();
}

function clearTimers(): void {
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = undefined;
  }
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = undefined;
  }
}

function disposeWatchers(): void {
  for (const disposable of watchers) {
    disposable.dispose();
  }
  watchers = [];
}
