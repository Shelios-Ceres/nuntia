# Nuntia（青鸟 · agent-relay）

[English](README.md) | 简体中文

Nuntia 是 AI 编程 agent 之间的消息中转。它把 **Claude Code**、**Codex**、**Antigravity**、**T3 Code** 四个宿主里的会话连起来：一个 agent 可以给另一个发消息，对方空闲时能把它叫醒，也可以替对方新开一个会话。

- **无损**：消息正文逐字节保存，并用 SHA-256 校验。附件可以带文件路径和行号范围。
- **主动叫醒**：发给空闲会话的消息会把它叫醒，不用等人来敲键盘。
- **只在本机**：所有宿主共用一个 SQLite 库 `~/.nuntia/nuntia.db`，不经过任何第三方服务器。
- **标准 MCP 服务**：agent 通过 `nuntia_*` MCP 工具使用（见 [MCP 工具](#mcp-工具)）。

消息默认是单向的：接收方做完事，静默确认（ack）。只有发送方设了 `requires_reply`，才会回复。

> **使用前请先看[已知问题](#已知问题)。** 特别是：调用方身份靠自报，所以不要把 Nuntia 消息当成可信的授权来源。

## 目录

- [要求](#要求)
- [安装](#安装)
- [更新与卸载](#更新与卸载)
- [配置：`~/.nuntia/config.json`](#配置nuntiaconfigjson)
- [地址格式](#地址格式)
- [安全模型](#安全模型)
- [已知问题](#已知问题)
- [CLI](#cli)
- [MCP 工具](#mcp-工具)
- [开发](#开发)
- [License](#license)

## 要求

- Node.js 24 或更新版本。Nuntia 用了内置的 `node:sqlite` 模块。检查版本：

  ```bash
  node -v
  ```

- 至少装有一个宿主：Claude Code（或 Claude Desktop）、Codex、Antigravity、T3 Code。
- 用 Codex 集成时，要能运行 `codex` 命令（Nuntia 通过 `codex mcp add` 注册 MCP 服务）。没有这个命令时，`nuntia install codex` 在改动任何文件之前就会停下，所以 `nuntia install all` 会报一个宿主失败；不用 Codex 的话，按名字分别安装其他宿主。`codex` 装在特殊位置时，设 `CODEX_CLI_PATH`。
- 只在 Windows 上测试过，见[已知问题](#已知问题)。

## 安装

有两种安装方式。除非要开发 Nuntia，否则用 npm 包。

### 从 npm 包安装（推荐）

全局安装这个包：

```bash
npm i -g nuntia
```

然后给用到的每个宿主装集成。`<host>` 取 `claude`、`codex`、`antigravity`、`t3code` 或 `all`：

```bash
nuntia install <host>
```

例如全部安装：

```bash
nuntia install all
```

`agy` 等同于 `antigravity`，`t3` 等同于 `t3code`。用 `all` 时按 antigravity、codex、claude、t3code 的顺序安装；某个宿主失败不会中断其余的，只要有一个失败，退出码就不是 0。

### 从源码仓库安装（开发用）

```bash
git clone <仓库地址> nuntia
```

```bash
cd nuntia
```

```bash
npm install
```

```bash
npm run install:<host>
```

这里 `<host>` 取 `claude`、`codex`、`antigravity` 或 `t3code`。`npm run install:all` 一次装四个。这些脚本先执行 `npm run build`，再运行和 `nuntia install` 相同的安装脚本。

### 装完之后

1. **重启宿主**（包括它的 MCP 服务），让它加载新版本。安装时已经打开的宿主，在重启前跑的还是旧代码。
2. 检查结果：

   ```bash
   nuntia doctor
   ```

   `doctor` 输出 JSON，说明每个宿主装了什么（例如 `claude.mcp_installed`、`codex.hooks_installed`、`antigravity.plugin_installed`）。

从源码仓库运行时，把 `nuntia <命令>` 换成 `node dist/cli.mjs <命令>`。

### 各宿主的安装器做了什么

安装器把一份自包含的 Nuntia 构建复制到宿主的目录里，并在那里注册。需要修改用户文件的地方，会先备份，并打印备份位置。

| 宿主 | 装到哪里 | 修改的用户文件（先备份） |
|---|---|---|
| Claude Code / Claude Desktop | `~/.claude/nuntia/dist/`、`~/.claude/skills/nuntia/SKILL.md` | `~/.claude.json`（加 `mcpServers.nuntia`）、`~/.claude/settings.json`（合并 Nuntia 的 hook）、`~/.claude/CLAUDE.md`（在 `<!-- NUNTIA:BEGIN -->` 和 `<!-- NUNTIA:END -->` 之间加一段）。备份在 `~/.claude/backups/nuntia-<时间戳>/`。这些文件里的其他内容保持不变。 |
| Codex | `~/.codex/nuntia/dist/`、`~/.codex/skills/nuntia/SKILL.md` | `~/.codex/config.toml`（用 `codex mcp add nuntia` 注册 MCP 服务；Codex 会重写并可能重排这个文件，但内容不丢）、`~/.codex/hooks.json`、`~/.codex/AGENTS.md`（带标记的一段）。备份在 `~/.codex/backups/nuntia-<时间戳>/`。 |
| Antigravity | `~/.gemini/config/plugins/nuntia/`（插件，含 MCP 服务、hook、skill、规则，以及叫醒空闲对话的 `Nuntia Dispatcher` sidecar） | 插件目录之外不改任何文件，所以没有需要备份的内容。 |
| T3 Code | 每个 T3 Code 隔离 Antigravity profile 里放一份插件（不含 sidecar）：`~/.t3/userdata/providers/antigravity/<profile>/config/plugins/nuntia/` | 不改用户文件。由 T3 Code 自己的插件面板管理的 profile（里面有 `.t3-extensions-manifest.json`），以及 `plugins` 目录是符号链接或 junction 的 profile，会被跳过；加 `--force`（`nuntia install t3code --force`）可以强制写进面板管理的 profile。没有 profile 时什么也不做。 |

T3 Code 的会话本身是从 `~/.t3/userdata/statev2.sqlite` 只读发现的，安装器不会改这个库。

在 Claude 宿主上，带 `asyncRewake` 的 `Stop` hook 默认安装。叫醒空闲的 Claude 会话靠它（时间限制见[已知问题](#已知问题)）。不想装它，安装时设置 `NUNTIA_CLAUDE_REWAKE=0`：

```bash
NUNTIA_CLAUDE_REWAKE=0 nuntia install claude
```

Windows PowerShell 里：

```powershell
$env:NUNTIA_CLAUDE_REWAKE = "0"; nuntia install claude
```

### 安装相关的环境变量

都是可选的，只在位置不是默认值时才需要。

| 变量 | 含义 | 默认值 |
|---|---|---|
| `CLAUDE_CONFIG_DIR` | Claude 的配置目录。设了以后，MCP 条目写到 `$CLAUDE_CONFIG_DIR/.claude.json`，而不是 `~/.claude.json`。 | `~/.claude` |
| `CODEX_HOME` | Codex 的主目录。 | `~/.codex` |
| `NUNTIA_GEMINI_HOME` | Antigravity 插件所用的 `.gemini` 目录位置（安装和卸载都认）。 | `~/.gemini` |
| `T3CODE_HOME` | T3 Code 的主目录。 | `~/.t3` |
| `NUNTIA_HOME` | Nuntia 自己的数据目录（数据库、`config.json`、日志）。 | `~/.nuntia` |
| `NUNTIA_DB_PATH` | 只改数据库文件路径。 | `<NUNTIA_HOME>/nuntia.db` |
| `NUNTIA_CLAUDE_REWAKE` | 设为 `0` 时，给 Claude 安装时不装 `asyncRewake` hook。 | 默认安装 |
| `NUNTIA_WORKSPACE_ROOTS` | 首次安装引导里 `spawn.workspace_roots` 的初始值（见下）。 | 未设置 |

### 首次安装的引导

第一次安装时，如果没有 `~/.nuntia/config.json`，会引导设置 `spawn.workspace_roots`（见[配置](#配置nuntiaconfigjson)）：

- **设了 `NUNTIA_WORKSPACE_ROOTS`**（不论是不是交互终端）：不提问，直接按它的值写入文件。目录必须是绝对路径且存在；值不合法时什么都不写，安装照常继续。
- **交互终端**：安装器询问额外的根目录（绝对路径，Windows 用 `;` 分隔，其他系统用 `:`）。直接回车表示只允许已知项目。
- **非交互环境**（CI、被别的程序调用）且没设 `NUNTIA_WORKSPACE_ROOTS`：不提问，也不写文件。
- **`config.json` 已经存在**（包括写坏了的）：一律不动。

安装器写出的文件里，`allow_elevated_permission_modes` 固定是 `false`。

## 更新与卸载

更新时装新版的包，再运行一遍安装命令，会覆盖旧的副本：

```bash
npm i -g nuntia@latest
```

```bash
nuntia install all
```

之后重启各宿主。从 0.1.0 升级时，先看 [CHANGELOG.md](CHANGELOG.md) 开头的不兼容改动。

卸载某个宿主的集成：

```bash
nuntia uninstall <host>
```

在源码仓库里用 `npm run uninstall:<host>`，`<host>` 只能是 `claude`、`codex`、`antigravity`、`t3code`（没有 `all`，也不认 `agy`、`t3` 简写；要全部卸载就用 `node dist/cli.mjs uninstall all`）。

卸载会撤回这些内容：

| 宿主 | 撤回的内容 | 备份 |
|---|---|---|
| Claude | `~/.claude.json` 里的 `mcpServers.nuntia`、`settings.json` 里 Nuntia 的 hook、`CLAUDE.md` 里带标记的一段（文件因此变空就删除）、`~/.claude/skills/nuntia/`、`~/.claude/nuntia/` | `~/.claude/backups/nuntia-uninstall-<时间戳>/` |
| Codex | `nuntia` MCP 服务（`codex mcp remove`；`codex` 命令失败时，直接从 `config.toml` 删掉 `[mcp_servers.nuntia]` 表）、`hooks.json` 里 Nuntia 的 hook、`AGENTS.md` 里带标记的一段、`~/.codex/skills/nuntia/`、`~/.codex/nuntia/` | `~/.codex/backups/nuntia-uninstall-<时间戳>/` |
| Antigravity | `~/.gemini/config/plugins/nuntia/`。遇到符号链接、含符号链接的目录、或者 `plugin.json` 的名字不是 `nuntia` 的插件，会拒绝删除。 | `~/.gemini/config/backups/nuntia-uninstall-<时间戳>/nuntia` |
| T3 Code | T3 Code 隔离 Antigravity profile 里的插件副本，包括用 `--force` 写进去的。由 T3 Code 面板管理的插件目录（manifest 里有 `pluginViews.nuntia`）和符号链接的插件目录会被跳过。 | 无 |

注意：

- 卸载 Antigravity 后，T3 Code 里的副本会变成悬空的。**还要执行 `nuntia uninstall t3code`**（或者直接用 `nuntia uninstall all`）。
- 卸载不会删除 `~/.nuntia/`（数据库、`config.json`、日志）。想清除所有数据，自己删这个目录。
- 卸载后重启宿主。

## 配置：`~/.nuntia/config.json`

这个文件是可选的。没有它时用下面的默认值。完整示例：

```json
{
  "spawn": {
    "allow_elevated_permission_modes": false,
    "workspace_roots": ["/path/to/projects", "C:\\path\\to\\projects"]
  }
}
```

| 字段 | 类型 | 默认值 | 含义 |
|---|---|---|---|
| `spawn.allow_elevated_permission_modes` | 布尔 | `false` | 是否允许 `nuntia_spawn` 用 `bypassPermissions` 或 `auto` 权限模式开 Claude 会话。 |
| `spawn.workspace_roots` | 字符串数组 | `[]` | `nuntia_spawn` 可以在其下开会话的根目录。已登记的项目目录总是额外允许。空字符串和非字符串的项会被忽略。 |

行为说明：

- 每次调用都会重新读取这个文件。改完不用重启任何东西。
- 文件不存在时，用默认值。
- 文件存在但不是合法 JSON 时，`allow_elevated_permission_modes` 按 `false` 处理。单个字段的值类型不对时，该字段退回默认值。
- 文件位置随 `NUNTIA_HOME` 变化。

## 地址格式

会话的地址写法：

```text
@<agent>:<project>/<alias>
```

`<agent>` 取 `claude`、`codex`、`antigravity` 或 `t3code`。输入时 `agy:` 等同 `antigravity:`，`t3:` 等同 `t3code:`。例如：

```text
@claude:my-app/reviewer
```

规则：

- 同一个项目里，不同 agent 可以用同一个别名，靠 agent 前缀区分。
- 旧格式 `@<project>/<alias>`：只有一个会话匹配时，照常送达。有多个匹配时（例如 Claude 和 Antigravity 在 `my-app` 里都叫 `reviewer`），发送失败并列出候选地址，不会随便挑一个。
- 把地址当 `session_id` 传入时，只认精确匹配，不做前缀匹配。
- `nuntia_list_peers` 和 `nuntia_whoami` 返回的 `qualified_alias` 用新格式。解析旧字符串格式的脚本需要调整。

### 闸门 agent-scoped aliases

下面的命令控制数据库是执行新的别名规则（按项目、agent、别名唯一），还是旧规则（按项目、别名唯一）：

```bash
nuntia aliases agent-scoped status
```

```bash
nuntia aliases agent-scoped on
```

```bash
nuntia aliases agent-scoped off
```

- 执行 `on` 之前，**要先把所有宿主升级到新版并重启。** 闸门打开后，旧版会悄悄给同名会话改名或投错地方。
- `on` 会先检查 Claude、Codex、Antigravity 上已安装的副本是不是新版，有一个不是就拒绝。用 `--force` 可以跳过这项检查。T3 Code profile 里的副本和仍在运行的旧进程不在检查范围内，需要自己确认。
- 闸门默认是关的。

## 安全模型

`nuntia_spawn` 能让一个 agent 在另一个宿主里新开会话，所以有这些限制：

- **提权模式默认关。** 以 `bypassPermissions` 或 `auto` 模式开 Claude 会话，除非 `config.json` 里 `spawn.allow_elevated_permission_modes` 为 `true`，否则被拒绝。没有配置文件或配置写坏，都按关处理。排队中的 spawn 请求，真正执行时会按当时的配置再检查一次。
- **工作目录受限。** `workspace_path` 必须在已登记的项目目录里，或者在 `spawn.workspace_roots` 的某个根目录下面。Antigravity 会话登记的目录是自报的，不算已知项目。`workspace_roots` 为默认的空数组时，只允许已知项目。
- **审计日志。** 每次以 `bypassPermissions` 或 `auto` 模式 spawn，都会往 `~/.nuntia/logs/spawn-audit.log` 追加一行 JSON。字段：`ts`、`from`、`from_peer_id`、`agent_kind`、`workspace`、`permission_mode`、`spawn_id`。日志写不进去时，拒绝 spawn。
- **调用外部程序。** 在 Windows 上，Nuntia 不经 `cmd.exe` 拼接命令行。它解析 npm 生成的 `.cmd` 外壳，直接运行目标 exe；只有解析不了的外壳才退回 `cmd.exe`，并且只放行通过严格校验的参数。传给外部程序的会话 id、thread id、model 名都要过白名单，含 shell 元字符的值会被拒绝，报 `Invalid ...` 错误。

这些限制挡不住冒用调用方身份，见下面第一条已知问题。

## 已知问题

- **调用方身份靠自报（U3）。** 所有 `nuntia_*` 工具都凭调用方自己传的 `session_id` 认人。被提示注入的 agent 可以冒用别的会话的身份发消息，也能读别人的收件箱。**不要把 Nuntia 消息当成可信的授权来源**，也不要让 agent 按一条 Nuntia 消息的内容，去做超出你对其他不可信输入所愿意放行的操作。计划在以后的版本里把身份绑定到运行环境。
- **Claude 的叫醒有时间限制。** 空闲的 Claude 会话，在回合结束后约 4 分钟内可以被叫醒。更晚到的消息，要等到下一次回合结束、下一次你提交提问，或者下一次会话启动时才送到。
- **只在 Windows 上实测过。** macOS 和 Linux 没在真机上验证。CI 在 Windows、macOS、Ubuntu 三个平台上跑测试。
- **没有清理过期 peer 的办法。** 没有删除或清理旧 peer 的命令，旧身份会越积越多。

## CLI

完整的命令和选项运行 `nuntia help`。概览：

| 命令 | 作用 |
|---|---|
| `nuntia install <host>` / `nuntia uninstall <host>` | 安装或移除某个宿主的集成。`<host>`：`claude`、`codex`、`antigravity`、`t3code`、`all`。 |
| `nuntia doctor` | 以 JSON 输出安装和环境状态。 |
| `nuntia peers`、`nuntia projects [--sync]` | 列出已知会话和项目。 |
| `nuntia register` | 登记会话或设置别名。 |
| `nuntia send`、`nuntia broadcast`、`nuntia reply` | 发消息、发给多个会话、回复消息。 |
| `nuntia spawn` | 在某个宿主里新开会话。 |
| `nuntia inbox`、`nuntia get <msg_id>`、`nuntia thread <thread_id>`、`nuntia ack <msg_id>` | 读收件箱、读单条消息、读会话线程；确认（ack）一条消息。 |
| `nuntia sync-claude`、`nuntia sync-codex`、`nuntia sync-t3code` | 重新扫描宿主的会话。 |
| `nuntia flush`、`nuntia watch-dispatch` | 投递一次排队中的消息和 spawn，或者循环持续投递（Antigravity sidecar 用）。 |
| `nuntia aliases agent-scoped [on [--force]\|off\|status]` | 见[闸门 agent-scoped aliases](#闸门-agent-scoped-aliases)。 |

## MCP 工具

MCP 服务（`nuntia-mcp`，由安装器注册）提供这些工具：

| 工具 | 作用 |
|---|---|
| `nuntia_whoami` | 显示调用方会话的身份。 |
| `nuntia_register` | 登记会话，或设置别名、角色、主题。 |
| `nuntia_list_peers` | 列出会话和可 spawn 的项目。 |
| `nuntia_send` | 给一个会话发消息。 |
| `nuntia_broadcast` | 给多个会话发消息。 |
| `nuntia_spawn` | 在某个宿主里新开会话。 |
| `nuntia_reply` | 回复消息（设了 `requires_reply` 时回复一次）。 |
| `nuntia_read_inbox` | 读本会话的收件箱。 |
| `nuntia_get_message` | 读一条消息的完整原文。 |
| `nuntia_ack` | 确认（ack）一条消息。 |
| `nuntia_get_thread` | 读一个消息线程。 |

## 开发

```bash
npm install
```

```bash
npm test
```

`npm test` 先构建，再用 Node 自带的测试运行器跑 `tests/*.test.mjs`。`npm run typecheck` 运行 TypeScript 类型检查。

### 发布 Antigravity 插件前的防泄漏检查

```bash
npm run package:agy
```

这个命令在 `dist/` 里打出 Antigravity 插件的 ZIP，并扫描包里所有文本文件（`.json`、`.md`、`.mjs`、`.svg`），查找不该发布的内容：没替换掉的 `__NUNTIA_<NAME>__` 占位符、用户主目录路径、本仓库的绝对路径和你自己的主目录路径。只要命中，命令就失败，并指出是哪个文件。

想再拦截自己的私人词（比如私人项目名），把它们写进 `~/.nuntia/leak-words.txt`，每行一个，以 `#` 开头的行是注释。想用别的文件，把 `NUNTIA_LEAK_WORDS_FILE` 设成它的路径。这个文件放在仓库之外，**不要提交进 git。**

## License

MIT
