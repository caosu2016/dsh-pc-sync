# 多 PC 同步（Cross-PC sync）

通过你自己的私有 Git 仓库，在多台 PC 之间同步 DeepSeek Harness 的会话日志、会话附件和工作区文件。

## 安装

在插件市场的“插件 → 添加插件”中填写 GitHub 源码地址 `github:caosu2016/dsh-pc-sync`，或在本页面的插件列表中找到 `caosu2016/dsh-pc-sync` 安装。也可以把本仓库克隆后，在 **插件 → 添加插件** 中选择本地目录安装。

## 使用

1. 在每台 PC 上安装本插件并启用。
2. 打开 **插件 → 多 PC 同步** 的详情页，填写私有仓库地址和这台 PC 的名称，然后点击 **保存并开始同步**。
3. 第一台 PC 会把会话、附件和工作区文件推到 `dsh-sync/sessions` 与 `dsh-sync/workspaces/<key>` 分支；之后每轮对话结束、启动后和定时轮询时会自动同步，也可以点 **立即同步**。
4. 新 PC 第一次同步时，会按工作区目录名匹配本地工作区；没有对应目录时，会在 DSH 默认工作区的同级目录中自动创建并关联。

登录凭据由 Git 凭据管理器保存。仓库地址里请不要写入用户名、密码或令牌。首次推送时 Git 可能弹出 GitHub 登录窗口。

### 在第二台 PC 上安装

1. 把 `dsh-pc-sync` 文件夹带到第二台 PC（它也会作为工作区文件出现在同步仓库的工作区分支中），在 **插件 → 添加插件** 中选择安装本地目录并启用。
2. 在第二台 PC 上注册并登录 GitHub，按本机相同方式创建专用 SSH 密钥、把**公钥**添加到 GitHub，并在 `~/.ssh/config` 加入别名（插件在 Windows 上默认直接调用系统 OpenSSH）：

   ```sshconfig
   Host dsh-github
       HostName ssh.github.com
       Port 443
       User git
       IdentityFile ~/.ssh/id_ed25519
       IdentitiesOnly yes
   ```

3. 打开 **插件 → 多 PC 同步**，远端地址填写 `ssh://dsh-github/caosu2016/DSHsyn.git`，PC 名称填写一个新的名字，保存并同步。

也可以改用 `https://github.com/caosu2016/DSHsyn.git` 加 Git Credential Manager 登录（Windows 上插件会通过 OpenSSL 后端访问 HTTPS）。

## 同步规则

- **同一时间请只在一台 PC 上操作。** 如果两台 PC 都继续了同一个会话，后来的远端版本会被另存为一个新会话副本，不会覆盖本机记录。
- 如果同一会话在一台 PC 上连续追加，另一台 PC 上本机副本是它的前缀，且该会话没有打开，就会直接追加新的对话事件。
- 有会话正在运行时，插件只备份本机的会话日志和附件，不拉取远端会话，也不会应用工作区文件变化；对话结束后会自动完成完整同步。
- 如果一台 PC 打开了某个会话，而远端又出现了更长的版本，本机不会在运行中的会话内存里强行改写；重启 DSH 后再同步即可写入。
- 工作区文件由 Git 做三方合并。两边同时修改同一个文件时，本地版本留在原路径，远端版本另存为 `原文件名.conflict-<hash>`。一方删除、另一方修改也按保留双方内容的方式处理，并在状态页提示。
- 默认通过 Git 忽略规则和内置规则排除 `.git`、`node_modules`、虚拟环境、缓存目录、`.env`、常见私钥/凭据文件，以及超过 50 MiB 的工作区文件（跳过并在状态页提示）。会话附件上限为 95 MiB，以保证符合 GitHub 普通 Git 仓库单文件大小限制。

## 不会同步的内容

API Key、DSH 模型/供应商配置、插件配置、本机绝对路径、工作区归档/置顶状态不会同步。但**会话日志和工具输出会被上传到私有仓库**，其中可能包含敏感文本；本插件不提供端到端加密。

## 环境要求

- 当前版本面向 DeepSeek Harness `0.3.0-rc.2`（`engines.dsh: ^0.3.0-rc.2`）。
- Git for Windows。插件会自动查找 PATH、常见安装目录和插件旁边的 `.tools/git`；也可以在设置页填写 Git 可执行文件路径。
- 一个你自己的私有 Git 仓库。仓库可以是空的；插件使用独立的 `dsh-sync/*` 分支，不会改动仓库的默认分支。

插件的会话同步状态保存在 DSH 数据目录；Git 仓库缓存默认放在默认工作区的 `.dsh-pc-sync/` 下（已自动排除，不会上传），因为部分 Windows 沙箱只允许 Git 子进程写入工作区目录。可在插件行配置里用 `reposDir` 改写。

Windows 上插件优先使用系统自带的 OpenSSH（`C:\Windows\System32\OpenSSH\ssh.exe`）。本机已添加一个 `dsh-github` SSH 主机别名，使用 `~/.ssh/config` 中的 `~/.dsh/plugin-data/dsh-pc-sync/ssh/id_ed25519` 专用密钥和固定主机指纹；远端地址可写为 `ssh://dsh-github/<用户名>/<仓库>.git`，走 443 端口，无需把令牌交给插件。其他 PC 可按 README 配置自己的 SSH 密钥，或使用 HTTPS + Git 凭据管理器。HTTPS 在 Windows 上强制使用 OpenSSL 后端。

## 本地开发验证

`tests/engine.test.mjs` 使用真实 Git、本地裸仓库与两个模拟 PC，覆盖会话往返、附件、文件冲突副本、删除传播、会话分叉、打开中的会话等待更新、自动创建工作区、排除文件和大文件。

```powershell
$env:ELECTRON_RUN_AS_NODE = '1'
$env:PC_SYNC_TEST_TMP = "$PWD\_scratch\test-tmp"  # 仅本仓库开发时使用
& $env:DSH_NODE_EXECUTABLE .\dsh-pc-sync\tests\engine.test.mjs
```
