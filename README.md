# GitHub Auto Save

一个可安装的 VS Code 扩展：只在指定的一个或多个目录生效，文件变化后自动提交并推送到 GitHub，并在启动时把所有提交合并为一个，避免 GitHub 仓库提交数过多。
该项目的作用主要是用来在多个环境中可以实时同步项目的改动，比如在家，在公司，主要适合个人学习开发时使用

## 功能

1. **目录限定**：仅当打开的 VS Code 工作区包含任一指定目录（或其子目录）时才启用；其他工作区完全不执行 Git 操作。`githubAutoSave.enabledDirectory` 支持用英文分号 `;` 分隔多个绝对路径，每个目录独立提交、推送和保存状态。命令 `GitHub Auto Save: 设置启用目录` 会把新目录追加到工作区设置中并自动去重；`取消启用目录` 清空全部设置。
2. **及时同步**：文件监视器发现创建/修改/删除后，防抖 2 秒执行 `git add -A`、提交、推送。另有 30 秒轮询兜底，防止漏掉监视器事件。提交消息默认 `chore(auto-save): {date}`，并自动附加 `Github-Auto-Save: 1` 尾注，用于识别本插件产生的提交。
3. **启动合并**：启动时把仓库历史压缩为一个提交，用 `--force-with-lease` 推送，保持 GitHub 上只增加少量提交。第一次启动会把已有的全部历史合成一个根提交；之后每次启动把上次合并后的提交与期间产生的新提交重新合成一个，文件内容始终与 HEAD 一致。合并后的提交带 `Github-Auto-Save: 1` 尾注，方便识别。因为这会改写分支历史，只适用于本机独占使用的同步仓库。

## 安装与使用

```powershell
code --install-extension github-auto-save.vsix
```

也可以从 VS Code 扩展面板的 `...` 菜单选择「从 VSIX 安装」。Remote SSH / WSL 等远程工作区需要把扩展安装到远程扩展主机；VSIX 打包配置已声明 `extensionKind: ["workspace"]`，在远程窗口中选择「安装到 SSH: ...」即可。本地安装可用命令面板的 `Extensions: Install Local Extension in Remote Host...`，必要时也可用 `remote.extensionKind` 指定 `github-auto-save` 为 `["workspace"]`。

远程扩展主机里的 Git 不会自动使用本地 Windows 的 Git Credential Manager。如果 `origin` 是 HTTPS，最省事的做法是在远程主机改用 SSH：

```bash
git remote set-url origin git@github.com:doesDWQ/githubAutoSave.git
ssh -T git@github.com
```

VS Code Remote SSH 会把本地 SSH agent / key 转发给远程主机；也可用 `~/.ssh/config` 的 `ForwardAgent yes` 显式开启。继续用 HTTPS 时，在远程主机配置免交互凭据，例如 `git config --global credential.helper store` 并写入 GitHub Personal Access Token，或安装适合该主机的 credential helper。插件不会弹出账号密码输入框。

1. 每个目标目录都必须是 Git 仓库的根目录，并已配置好可推送的 `origin`（或其他 `githubAutoSave.remote`）及 Git 凭据。根目录内建议有 `.gitignore` 排除不需要上传的文件。
2. 用 VS Code 打开任一目标目录（或它的子目录所在工作区），运行 `GitHub Auto Save: 设置启用目录` 添加目录；也可以直接在 `githubAutoSave.enabledDirectory` 中填写多个绝对路径，例如 `/home/me/project-a;/home/me/project-b`。
3. 之后保存文件即可自动提交并推送；所有已配置的目录都会被监视和同步。状态栏和 `GitHub Auto Save: 查看状态` 可查看当前状态；`立即提交并推送`、`合并为单个提交` 可手动触发。

## 配置

| 设置 | 默认值 | 说明 |
| --- | --- | --- |
| `githubAutoSave.enabledDirectory` | `""` | 一个或多个启用目录绝对路径，用英文分号 `;` 分隔；空值表示禁用 |
| `githubAutoSave.remote` | `origin` | 推送到的 Git 远程 |
| `githubAutoSave.branch` | `""` | 推送分支；空值使用当前分支 |
| `githubAutoSave.debounceMs` | `2000` | 文件变化后的提交防抖毫秒数 |
| `githubAutoSave.pollIntervalMs` | `30000` | 兜底检查间隔，`0` 表示禁用 |
| `githubAutoSave.commitMessage` | `chore(auto-save): {date}` | 提交消息模板，`{date}` 替换为本地日期 |
| `githubAutoSave.consolidateOnStartup` | `true` | 启动时是否合并为单个提交 |

## 注意事项

- 启动合并要求本地与远程分支完全一致；有未推送提交或远程有新提交时跳过合并并保留现有历史。无保存状态时会回退到识别带 `Github-Auto-Save: 1` 尾注的连续提交，避免误改历史。
- 改写已推送的历史使用 `--force-with-lease`，并读取远端实际分支 tip 作为租约；不要在目标分支上同时做多人协作提交。
- 推送需要系统 Git 能自行取得凭据。插件不会弹出用户名/密码输入框；如果认证失败，请先用 VS Code 的 Git 功能或 Git Credential Manager 完成一次认证。
- 自动提交使用 `git add -A`，会纳入所有未忽略的文件；未提交的工作区改动会成为自动提交的一部分。
- 每次同步前会先用 `git ls-remote` 检查配置的远程是否可访问；远程不存在、仓库不存在或凭据无效时会给出明确错误，并且不会先创建本地自动提交。
- Remote SSH 下 Git 命令、文件监视和凭据都在远程主机执行；配置的启用目录也必须写远程主机上的绝对路径（例如 `/home/me/project-a`），不能写本地 Windows 路径。远程主机需安装 Git，并配好免交互的推送凭据（SSH key / credential helper）。
- 公开仓库的 `git ls-remote` 可以匿名成功，HTTPS 推送仍可能报 `could not read Username`；这是远程主机缺少推送凭据，不是目录配置或插件监视失败。启动合并遇到本地/远程分支不一致时会跳过改写，启动时先由 VS Code 的 Git 扩展完成一次认证后拉取或推送，之后自动同步才会恢复。

## 开发

```powershell
npm install
npm test
npm run package
```

测试使用本地临时 Git 仓库和裸仓库，覆盖目录门控、自动提交推送、启动压缩、用户提交保护、并发串行化、状态恢复与远程不可达处理。
