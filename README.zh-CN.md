# Nuntia（青鸟 · agent-relay）

[English](README.md) | 简体中文

Nuntia 是 AI 编程 agent 之间的消息中转。它把 **Claude Code**、**Codex**、**Antigravity** 三个宿主里的会话连起来：一个 agent 可以给另一个发消息，对方空闲时能把它叫醒，也可以替对方新开一个会话。

- **无损**：消息正文逐字节保存，并用 SHA-256 校验。附件可以带文件路径和行号范围。
- **主动叫醒**：发给空闲会话的消息会把它叫醒，不用等人来敲键盘。
- **只在本机**：所有宿主共用一个 SQLite 库 `~/.nuntia/nuntia.db`，不经过任何第三方服务器。
- **标准 MCP 服务**：agent 通过 `nuntia_*` MCP 工具使用（见 [MCP 工具](#mcp-工具)）。

消息默认是单向的：接收方做完事，静默确认（ack）。只有发送方设了 `requires_reply`，才会回复。

> **使用前请先看[已知问题](#已知问题)。** 特别是：调用方身份靠自报，所以不要把 Nuntia 消息当成可信的授权来源。

## 目录

- [用 Nuntia 能做什么](#用-nuntia-能做什么)
  - [与 Antigravity 内置 Conversations API 的区别](#与-antigravity-内置-conversations-api-的区别)
- [要求](#要求)
- [安装](#安装)
- [发出第一条消息](#发出第一条消息)
- [更新与卸载](#更新与卸载)
- [配置：`~/.nuntia/config.json`](#配置nuntiaconfigjson)
- [地址格式](#地址格式)
- [安全模型](#安全模型)
- [已知问题](#已知问题)
- [Nuntia 会读取哪些宿主文件](#nuntia-会读取哪些宿主文件)
- [CLI](#cli)
- [MCP 工具](#mcp-工具)
- [开发](#开发)
- [License](#license)

## 用 Nuntia 能做什么

Nuntia 面向的是**多个长期常驻、各自独立工作的会话**（不像 subagent / swarm 那样只用于单次任务内的临时子代理）。常见用法包括：

- **一键拉起会话并一步锁定配置**：通过 `nuntia_spawn`，在一个会话里直接为指定项目拉起新会话，同时指定工作目录、模型、标题、别名和初始指令——不用手动切窗口新建、选目录、挑模型。
- **单窗口总控 + 多项目并行（Conductor / Lead 工作流）**：日常只盯一个常驻「总控」会话负责沟通、拆任务、看全局；每个项目各自维护一个常驻「Lead」会话。总控把任务说明路径通过 `nuntia_send` 单向派发并叫醒对应 Lead，各项目上下文互不污染，做完后再把结果回传总控。
- **跨宿主协作（Antigravity ↔ Claude Code ↔ Codex）**：不同工具各有优势，或者旧项目仍留在某个宿主里；通过统一的 `@<agent>:<project>/<alias>` 地址，可以直接把上下文、文件行号或审查意见发给另一个宿主里的会话，无需人工来回复制粘贴。
- **`/btw` 侧边对话无损回传**：在 Antigravity 中用 `/btw` 做临时排查、方案推演或起草文案，不污染主对话上下文；敲定结论后直接用 `nuntia_send` 发回主对话继续推进。
- **定时任务主动通知**：让定时巡检或每晚同步脚本在完成或发现异常时，单向给常驻总控发一条提醒消息。

### 与 Antigravity 内置 Conversations API 的区别

Antigravity 自带本地 `ConversationService`（`conversations` 技能），两者定位不同、可以互补：

| 维度 | Antigravity 内置 Conversations API | Nuntia |
|---|---|---|
| **作用范围** | 仅限 Antigravity 内部对话 | 跨宿主连通 **Antigravity、Claude Code、Codex** |
| **核心能力** | 对话生命周期管理（新建、列举、改名、打标、置顶、归档、删除） | **面向常驻会话的消息总线**：收件箱排队、无损正文与行号附件、线程回复、广播、空闲主动叫醒 |
| **寻址方式** | 原始 `conversationId`（UUID） | 语义化别名（如 `@antigravity:my-app/lead`），归档后自动隐藏并按需让位 |
| **防死循环设计** | 无内置消息协议 | 默认**单向派发 + 静默 `ack`**，仅在显式设 `requires_reply` 时回复，避免两个 agent 互相客套刷屏 |
| **调用方式** | 通过 shell 拼 `curl` 调本地 HTTP 接口 + CSRF token | 标准 MCP 工具（`nuntia_send`、`nuntia_spawn`、`nuntia_list_peers` 等），agent 原生直调 |

## 要求

- Node.js 24 或更新版本。Nuntia 用了内置的 `node:sqlite` 模块。检查版本：

  ```bash
  node -v
  ```

- 至少装有一个宿主：Claude Code（或 Claude Desktop）、Codex、Antigravity。
- 用 Codex 集成时，要能运行 `codex` 命令（Nuntia 通过 `codex mcp add` 注册 MCP 服务）。没有这个命令时，`nuntia install codex` 在改动任何文件之前就会停下，所以 `nuntia install all` 会报一个宿主失败；不用 Codex 的话，按名字分别安装其他宿主。`codex` 装在特殊位置时，设 `CODEX_CLI_PATH`。
- 要叫醒空闲的 Antigravity 对话，需要 Antigravity 自带的 `agentapi` 命令。Nuntia 不会安装它。Nuntia 按这个顺序查找：`~/.gemini/antigravity/bin/agentapi.bat`（Windows），或 `~/.gemini/antigravity/bin/agentapi`、`~/.gemini/antigravity-cli/bin/agentapi`（macOS、Linux）；然后是 `ANTIGRAVITY_AGENTAPI_EXE` 指向的文件；最后是 `PATH` 里的 `agentapi`。都找不到时，Nuntia 不会向 Antigravity 对话推送消息。安装后，`nuntia doctor` 里的 `antigravity.agentapi_exists` 会显示有没有找到。
- 只在 Windows 上测试过，见[已知问题](#已知问题)。

## 安装

有两种安装方式。除非要开发 Nuntia，否则用 npm 包。

### 从 npm 包安装（推荐）

全局安装这个包：

```bash
npm i -g nuntia
```

然后给用到的每个宿主装集成。`<host>` 取 `claude`、`codex`、`antigravity` 或 `all`：

```bash
nuntia install <host>
```

例如全部安装：

```bash
nuntia install all
```

`agy` 等同于 `antigravity`。用 `all` 时按 antigravity、codex、claude 的顺序安装；某个宿主失败不会中断其余的，只要有一个失败，退出码就不是 0。

### 从源码仓库安装（开发用）

```bash
git clone https://github.com/Shelios-Ceres/nuntia.git nuntia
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

这里 `<host>` 取 `claude`、`codex` 或 `antigravity`。`npm run install:all` 一次装三个，遇到第一个失败的宿主就停（`nuntia install all` 不会停）。这些脚本先执行 `npm run build`，再运行和 `nuntia install` 相同的安装脚本。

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
| `NUNTIA_ANTIGRAVITY_DATA_DIR` | Nuntia 只读地查看 Antigravity 对话是否已归档、是否已不存在时用的数据目录。主要给测试用：指到一个不存在的目录，所有对话都按“没归档”处理。 | `<NUNTIA_GEMINI_HOME>/antigravity` |
| `T3CODE_HOME` | 遗留项。T3 Code 已不再支持，这个变量现在只用作 spawn 始终拒绝的受保护目录（见“安全模型”）。 | `~/.t3` |
| `NUNTIA_HOME` | Nuntia 自己的数据目录（数据库、`config.json`、日志）。 | `~/.nuntia` |
| `NUNTIA_DB_PATH` | 只改数据库文件路径。 | `<NUNTIA_HOME>/nuntia.db` |
| `NUNTIA_CLAUDE_REWAKE` | 设为 `0` 时，给 Claude 安装时不装 `asyncRewake` hook。 | 默认安装 |
| `NUNTIA_WORKSPACE_ROOTS` | 首次安装引导里 `spawn.workspace_roots` 的初始值（见下）。 | 未设置 |
| `NUNTIA_SKIP_HOOKS` | 运行时开关，不是安装选项：在某个 Claude Code 或 Codex 进程的环境里设为 `1`（比如你自己的编排工具拉起的 worker），Nuntia 的 hook 在这个进程里什么都不做，它不会被登记，也不会被注入消息。 | 未设置 |

### 首次安装的引导

第一次安装时，如果没有 `~/.nuntia/config.json`，会引导设置 `spawn.workspace_roots`（见[配置](#配置nuntiaconfigjson)）：

- **设了 `NUNTIA_WORKSPACE_ROOTS`**（不论是不是交互终端）：不提问，直接按它的值写入文件。目录必须是绝对路径且存在；值不合法时什么都不写，安装照常继续。
- **交互终端**：安装器询问额外的根目录（绝对路径，Windows 用 `;` 分隔，其他系统用 `:`）。直接回车表示只允许已知项目。
- **非交互环境**（CI、被别的程序调用）且没设 `NUNTIA_WORKSPACE_ROOTS`：不提问，也不写文件。
- **`config.json` 已经存在**（包括写坏了的）：一律不动。

安装器写出的文件里，`allow_elevated_permission_modes` 固定是 `false`。

## 发出第一条消息

需要两个**在安装并重启宿主之后才启动**的会话。下面的例子用两个 Claude Code 会话，叫 A 和 B；受支持的宿主里任意两个会话，做法都一样。

1. **找到每个会话的 `session_id`。** 所有 `nuntia_*` 工具都靠 `session_id` 认人。会话启动时，Nuntia 的 hook 会登记这个会话，并往会话上下文里放一行这样的内容（Claude Code 和 Codex 用 `SessionStart` hook；Antigravity 插件做法相同，但那一行里写的是 `conversation_id`，不是 `session_id`）：

   ```text
   [Nuntia Identity] peer_id="claude:<uuid>" handle="@claude:my-app/<alias>" project="my-app" session_id="<uuid>" workspace="<目录>". Pass session_id="claude:<uuid>" (agent_kind="claude") when calling nuntia_* MCP tools.
   ```

   要传的值是 `peer_id`（`<agent>:<id>`）。通常不用你自己输入：agent 会读到这一行，安装的规则也会让它传这个值。你自己需要时，可以问会话“你的 Nuntia 身份是什么？”，或者调用 `nuntia_whoami`。省略 `session_id` 时，MCP 服务会按这个顺序，退回读它自己进程的这些环境变量：`NUNTIA_SESSION_ID`、`CODEX_THREAD_ID`、`CODEX_SESSION_ID`、`CLAUDE_SESSION_ID`、`ANTIGRAVITY_CONVERSATION_ID`。对 Claude Code，`SessionStart` hook 还会在 Claude Code 提供了 `CLAUDE_ENV_FILE` 时，往那个文件里追加一行 `export NUNTIA_SESSION_ID=<peer_id>`。这个值能不能传到 MCP 服务的环境里，取决于 Claude Code，所以优先用身份那一行。安装时就已经打开的会话没有这一行，请新开一个。

2. **给 B 起别名。** 在会话 B 里说：

   > 用 Nuntia 把这个会话登记为别名 `worker`。

   agent 会调用 `nuntia_register`，参数 `alias: "worker"`。

3. **在 A 里列出会话。** 在会话 A 里说：

   > 调用 `nuntia_list_peers`，把结果给我看。

   B 会出现在列表里，`qualified_alias` 形如 `claude:my-app/worker`。要发送的地址就是这个值前面加 `@`：`@claude:my-app/worker`（见[地址格式](#地址格式)）。

4. **从 A 发送。** 在会话 A 里说：

   > 调用 `nuntia_send`，发给 `@claude:my-app/worker`，主题 `hello`，正文 `Hello from A`。

   用默认值（`delivery_mode: "wake"`、`requires_reply: false`）时，B 会收到一段 `[NUNTIA RELAY]` 消息，并用 `nuntia_ack` 静默确认。除非 A 设了 `requires_reply`，B 不会回复。B 空闲时会被叫醒（Claude 受[已知问题](#已知问题)里的时间限制）；否则消息在 B 下次启动或回合结束时送到。

5. **在终端检查结果。** `<B peer_id>` 是第 1 步里 B 的 `peer_id`：

   ```bash
   nuntia inbox --session <B peer_id> --all
   ```

   消息的 `status` 是 `queued`（已存下，还没交给 B）、`delivered`（已交给 B）或 `acked`（B 已确认）。不加 `--all` 时，只列出未读消息。

也可以不借助任何 agent，直接试数据库。下面的命令登记两个虚构的会话，再从一个往另一个排一条消息（只是存下来，不会叫醒任何会话）。为了不让这些虚构的会话进你真实的数据库，先把 `NUNTIA_HOME` 指到一个用完即弃的目录（事后用 `nuntia peers remove` 删也行，但用临时目录更省事）。Nuntia 会自己创建它，你真实的 `~/.nuntia` 不受影响。在同一个终端里，bash：

```bash
export NUNTIA_HOME=~/nuntia-try
```

PowerShell：

```powershell
$env:NUNTIA_HOME = Join-Path $HOME "nuntia-try"
```

然后：

```bash
nuntia register --session demo-a --agent claude --project my-app --alias reviewer
```

```bash
nuntia register --session demo-b --agent codex --project my-app --alias worker
```

```bash
nuntia send --from claude:demo-a --to @codex:my-app/worker --subject hello --body "Hello from A" --mode queue
```

`nuntia peers` 和 `nuntia inbox --session codex:demo-b` 能看到结果。试完后，删掉 `nuntia-try` 目录。注意：`nuntia peers` 还会扫描真实的 Claude 和 Codex 会话文件（见 [Nuntia 会读取哪些宿主文件](#nuntia-会读取哪些宿主文件)），并把读到的内容复制进这个用完即弃的数据库。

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

在源码仓库里用 `npm run uninstall:<host>`，`<host>` 可以是 `claude`、`codex`、`antigravity` 或 `all`（`npm run uninstall:all`），不认 `agy` 简写。

卸载会撤回这些内容：

| 宿主 | 撤回的内容 | 备份 |
|---|---|---|
| Claude | `~/.claude.json` 里的 `mcpServers.nuntia`、`settings.json` 里 Nuntia 的 hook、`CLAUDE.md` 里带标记的一段（文件因此变空就删除）、`~/.claude/skills/nuntia/`、`~/.claude/nuntia/` | `~/.claude/backups/nuntia-uninstall-<时间戳>/` |
| Codex | `nuntia` MCP 服务（`codex mcp remove`；`codex` 命令失败时，直接从 `config.toml` 删掉 `[mcp_servers.nuntia]` 表）、`hooks.json` 里 Nuntia 的 hook、`AGENTS.md` 里带标记的一段、`~/.codex/skills/nuntia/`、`~/.codex/nuntia/` | `~/.codex/backups/nuntia-uninstall-<时间戳>/` |
| Antigravity | `~/.gemini/config/plugins/nuntia/`。遇到符号链接、含符号链接的目录、或者 `plugin.json` 的名字不是 `nuntia` 的插件，会拒绝删除。 | `~/.gemini/config/backups/nuntia-uninstall-<时间戳>/nuntia` |

注意：

- 卸载不会删除 `~/.nuntia/`（数据库、`config.json`、日志）。想清除所有数据，自己删这个目录。
- 卸载后重启宿主。

## 配置：`~/.nuntia/config.json`

这个文件是可选的。没有它时用下面的默认值。完整示例：

```json
{
  "spawn": {
    "allow_elevated_permission_modes": false,
    "workspace_roots": ["/path/to/projects", "C:\\path\\to\\projects"]
  },
  "delivery": {
    "allow_headless_resume": false
  }
}
```

| 字段 | 类型 | 默认值 | 含义 |
|---|---|---|---|
| `spawn.allow_elevated_permission_modes` | 布尔 | `false` | 是否允许 `nuntia_spawn` 用 `bypassPermissions` 或 `auto` 权限模式开 Claude 会话。 |
| `spawn.workspace_roots` | 字符串数组 | `[]` | `nuntia_spawn` 可以在其下开会话的根目录。已登记的项目目录总是额外允许。空字符串和非字符串的项会被忽略。 |
| `delivery.allow_headless_resume` | 布尔 | `false` | 是否允许 `wake` 消息恢复已退出的 Claude 会话（`claude -p --resume`）或 Codex 线程（`codex exec resume`）并让它无人值守地运行。为 `false` 时，这类消息保持 `queued`，等对方会话启动或回合结束时由它的 hook 取走。每次恢复都会写审计日志。 |

行为说明：

- 每次调用都会重新读取这个文件。改完不用重启任何东西。
- 文件不存在时，用默认值。
- 文件存在但不是合法 JSON 时，`allow_elevated_permission_modes` 和 `allow_headless_resume` 都按 `false` 处理；值不是布尔也按 `false`。单个字段的值类型不对时，该字段退回默认值。
- 文件位置随 `NUNTIA_HOME` 变化。

## 地址格式

会话的地址写法：

```text
@<agent>:<project>/<alias>
```

`<agent>` 取 `claude`、`codex` 或 `antigravity`。输入时 `agy:` 等同 `antigravity:`。（以前登记的 `t3code:` / `t3:` 地址对应的 peer 作为只读的遗留记录留在库里：地址仍能解析，但发给它们的消息只会入队。）例如：

```text
@claude:my-app/reviewer
```

规则：

- 同一个项目里，不同 agent 可以用同一个别名，但**要先打开下面的闸门**，靠 agent 前缀区分。闸门关着时（默认），登记一个项目里已被别的 agent 占用的别名会失败。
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
- `on` 会先检查 Claude、Codex、Antigravity 上已安装的副本是不是新版，有一个不是就拒绝。用 `--force` 可以跳过这项检查。仍在运行的旧进程不在检查范围内，需要自己确认。
- 闸门默认是关的。库里已经有不同 agent 的同名别名时，`off` 会被拒绝。

### 会话身份生命周期：`/btw` 与归档

- **Antigravity 的 `/btw` 侧边对话。** `/btw` 侧边对话虽然共享主对话的上下文，但宿主仍会为它分配独立的 Conversation ID（UUID）并正常触发插件 hook（`SessionStart` / `PreInvocation`）。Nuntia 会把它按同项目下的独立会话自动登记，分配顺延的自动别名（例如 `@antigravity:<project>/agy-2`），不会覆盖或顶掉主对话的身份与别名；`/btw` 可以直接用 `nuntia_send` 把结论无损传回主对话或其他会话。
- **归档不会自动注销会话的身份登记。** 对话归档后，Nuntia 不会自动删除 `~/.nuntia/nuntia.db` 里的登记行，而是采用“自动隐藏 + 停推防打扰 + 别名按需自动让位”：
  - 对 Antigravity，Nuntia 只读检查 `annotations/<id>.pbtxt` 顶层的 `archived:true` 与 `conversations/<id>.db` 是否存在，将对应登记标为 `archived` 或 `gone`（Codex 同步也会跳过已归档线程）。
  - `nuntia_list_peers` 默认隐藏 `archived` 和 `gone`（传 `include_archived: true` 可见）；发往它们的消息只入队不唤醒，避免把已归档对话重新叫醒。
  - 如果之后取消归档且原别名未被复用，下次同步会自动恢复为 `idle`，原别名与历史消息均保留。
  - 如果新会话通过 `register` 或 `spawn` 显式申请同一别名，旧 `archived` / `gone` 登记会在同一事务内自动改名为 `<原别名>-archive`（冲突时递增 `-archive-2` 等）无感让位，同时保留原 `peer_id` 和历史消息。
  - 如需从本地数据库手动清理已归档或已不存在的登记，运行 `nuntia peers prune --archived --gone --yes`（删除前自动备份数据库，历史消息保留）。

## 安全模型

这一节要和[已知问题](#已知问题)一起看。Nuntia 是给你本来就信任的 agent 用的本地工具，**不是** agent 之间的安全边界。

`nuntia_spawn` 能让一个 agent 在另一个宿主里新开会话，目前有这些限制：

- **提权模式默认关。** 以 `bypassPermissions` 或 `auto` 模式开 Claude 会话，除非 `config.json` 里 `spawn.allow_elevated_permission_modes` 为 `true`，否则被拒绝。没有配置文件或配置写坏，都按关处理。排队中的 spawn 请求，真正执行时会按这个开关再检查一次。其他 spawn 默认用 Claude 的 `acceptEdits` 模式，新会话可以不经询问就修改工作目录里的文件。
- **工作目录受限，但范围很宽。** Claude 和 Codex 的 spawn，`workspace_path` 必须在已知项目目录**或它的任意子目录**里，或者在 `spawn.workspace_roots` 的某个根目录下面。Claude 或 Codex 会话跑过的每个目录，都会被 hook 自动登记成已知项目。登记的目录如果是家目录、家目录的上级或盘符根目录，只放行这个目录本身，不放行子目录，所以在那里开过一次会话不会把整棵目录树放开（`spawn.workspace_roots` 里写的根目录不受这条影响）。Antigravity 会话登记的目录是自报的，不算已知项目。Antigravity 的 spawn 不做这项检查，只过下面的“始终拒绝”清单。
- **有些目录始终拒绝。** 不管已知项目和 `spawn.workspace_roots` 怎么写，只要工作目录是下面这些，spawn（Claude、Codex、Antigravity 都算）一律被拒：家目录本身及其任意上级（家目录是 `C:\Users\x` 时，`C:\Users` 也拒）；盘符根目录或文件系统根（`C:\`、`/`）；`NUNTIA_HOME`（默认 `~/.nuntia`）、Claude 配置目录（`CLAUDE_CONFIG_DIR`，默认 `~/.claude`）、`CODEX_HOME`（默认 `~/.codex`）、Gemini 目录（`NUNTIA_GEMINI_HOME`，默认 `~/.gemini`）、`T3CODE_HOME`（默认 `~/.t3`；T3 Code 已不再支持，但这个目录仍受保护），以及它们的任意子目录和任意上级目录。默认位置和环境变量指定的位置都受保护，宿主用不同的环境变量启动 MCP 服务，也不会让默认位置失去保护。比较前先把路径解析成真实位置，所以 `..`、大小写、junction、符号链接、`\\?\` 前缀都绕不过去。报错会说明命中了哪一条。普通已知项目的子目录仍然放行。UNC、网络和设备路径（`\\host\share`、`//host/share`、`\\?\UNC\...`）也一律拒绝，而且在访问文件系统之前就拒绝，spawn 请求没法让 Nuntia 去连远程主机。写进去就会被自动执行或当成凭据用的目录同样始终拒绝（包括子目录，但不拒它们的上级）：Windows 启动文件夹、Claude Desktop 的配置目录（`%APPDATA%\Claude`、`~/Library/Application Support/Claude`、`~/.config/Claude`）、PowerShell profile 目录（`~/Documents/PowerShell`、`~/Documents/WindowsPowerShell`，以及 `~/OneDrive/Documents` 下的同名目录）、`~/.ssh`、`~/.config/autostart`、`~/Library/LaunchAgents`。
- **叫醒已退出的会话默认关。** 给一个没在运行的 Claude 会话或 Codex 线程发 `wake` 消息，除非 `config.json` 里 `delivery.allow_headless_resume` 为 `true`，否则**不会**恢复它（没有配置文件、配置写坏、值不是布尔，都按关处理）。消息保持 `queued`（返回结果会说“已入队，未恢复运行（allow_headless_resume 关闭）”；这不算投递失败，之后的 flush 也不会再推），等那个会话下次启动或回合结束时由它的 hook 取走。正在运行的会话不受影响。对 Codex 来说，发现线程没在运行时，Codex 自己的队列（`codex queue`）里可能已经有一份副本，线程之后运行时这条消息可能出现两次。开关打开时，每次恢复前先往审计日志追加一行 `headless_resume`（见下）；这一行写不进去，就不恢复，消息保持 queued。会话登记的工作目录没有、已经不存在、是 UNC 或网络路径、或者属于上面始终拒绝的目录时，同样不恢复；Nuntia 不会退回到家目录里去跑它。
- **审计日志。** 每次以 `bypassPermissions` 或 `auto` 模式 spawn Claude 会话，都会往 `~/.nuntia/logs/spawn-audit.log` 追加一行 JSON。字段：`ts`、`from`、`from_peer_id`、`agent_kind`、`workspace`、`permission_mode`、`spawn_id`。日志写不进去时，拒绝 spawn。每次恢复已退出的会话（开关打开时）也往同一个文件追加一行，`event` 为 `"headless_resume"`，字段：`ts`、`from`、`from_peer_id`、`to_peer_id`、`agent_kind`、`workspace`、`permission_mode`（Codex 写 `codex-config`）、`msg_id`。`from` 是调用方自报的身份，而且日志所在目录可能被 spawn 出来的会话改写，所以它只是记录，不能当作防篡改的证据。
- **调用外部程序。** 传给外部程序的会话 id、thread id、model 名都要过白名单，含 shell 元字符的值会被拒绝，报 `Invalid ...` 错误。在 Windows 上，能解析出可执行文件时 Nuntia 直接运行它；解析不了的 `.cmd` 外壳（包括 npm 给 `claude`、`codex` 生成的那种）经 `cmd.exe` 运行，并且只放行通过严格校验的参数。在 Windows 上，这也决定 Antigravity 对话收到什么：Nuntia 能直接运行 `language_server.exe` 时，只要不超过 12,000 个字符，就传完整消息（信封加正文；正文太长时只带预览）；走 `cmd.exe` 兜底或者超长时，对话收到一行简短通知，再用 `nuntia_get_message` 读正文。
- **消息类工具会认人。** `nuntia_get_message`、`nuntia_get_thread`、`nuntia_ack` 现在要传 `session_id`，并按它解析出调用方 peer。只有消息的发件人或收件人能读它，只有收件人能 ack；`nuntia_reply` 只接受原消息的收件人（先校验身份，再把消息标成已回复）。`nuntia_get_thread` 只返回调用方作为发件人或收件人的那些消息，所以广播线程里，一个收件人读不到其他人的回复。越权请求得到的报错和消息不存在时一样。调用方身份仍然是它自己传的 `session_id`（见已知问题）；本机的 `nuntia get`、`thread`、`ack` 命令不校验调用方。
- **大小上限。** 每个字段各有上限（正文和 prompt 1 MB，附件最多 100 个）。另外，一条消息或一次 spawn 的正文加附件合计不能超过 8 MB，一次广播合计不能超过 32 MB（每个收件人各存一份）。超过的调用在写入任何东西之前就被拒绝；大内容请附文件路径。
- **`nuntia_list_peers` 不再显示其他会话的输入。** 不再返回 `last_user_input`；`topic` 只在会话用 `nuntia_register` 显式设置时才返回，从第一条用户消息推出来的主题不返回。每个会话的 `workspace_path` 仍会返回，因为 `nuntia_spawn` 靠它选项目。本机的 `nuntia peers` 命令照旧显示全部。
- **项目名不能被改指向。** 项目的 `workspace_path` 只在原目录已经不存在时才更新。其他情况项目保留原来的目录；用已有项目名登记的会话，仍然列在那个名字下，但项目不会跟着移动。

这些限制**管不到**的地方：

- **`delivery.allow_headless_resume` 打开后，被恢复的会话会无人值守地运行。** 消息正文成为新的一轮输入：Claude 会话用 `claude -p --resume` 以 `acceptEdits` 模式恢复，可以改文件；Codex 线程用 `codex exec resume` 恢复，权限取决于你自己的 Codex 配置。审计行只记录“发生过”，不限制会话能做什么。
- **已知项目包含它的所有子目录**（上面说的家目录和盘符根目录除外）。普通已知项目下面，以及 `spawn.workspace_roots` 里的目录下面，只要不在始终拒绝清单里，spawn 都能进去。
- **项目名按 agent 种类分开。** 一个目前只登记过 Claude 的项目名，可以被 Codex 或 Antigravity 会话用别的目录抢先登记；之后对这个项目名做 Codex spawn，就会在那个目录里跑。失败的 spawn 也可能留下它的项目登记。
- **Antigravity 的投递不看 `allow_headless_resume`。** `agentapi send-message` 会不会让一个关着的 Antigravity 对话跑起来，还没验证过。
- **本机文件不受保护。** 本机任何能读 `~/.nuntia`（数据库和 `blobs/`）的程序，都能读到所有消息，消息类工具的校验管不到这里。

## 已知问题

- **调用方身份靠自报。** 所有 `nuntia_*` 工具都凭调用方自己传的 `session_id` 认人。被提示注入的 agent 只要传入别的会话的 id，就能：
  - 以那个会话的身份发消息（包括冒充你用来协调其他 agent 的那个会话）；
  - 读它的收件箱，替它 ack 或回复消息；
  - 用 `nuntia_register` 给它改名、改项目和目录，从而把发给它的消息引到别处；

  **不要把 Nuntia 消息当成可信的授权来源**，也不要让 agent 按一条 Nuntia 消息的内容，去做超出你对其他不可信输入所愿意放行的操作。计划在以后的版本里把身份绑定到运行环境。
- **Claude 的叫醒有时间限制。** 空闲的 Claude 会话，在回合结束后约 4 分钟内可以被叫醒。更晚到的消息，要等到下一次回合结束、下一次你提交提问，或者下一次会话启动时才送到。
- **只在 Windows 上实测过。** macOS 和 Linux 没在真机上验证。CI 在 Windows、macOS、Ubuntu 三个平台上跑测试。
- **过期 peer 不会自动清理。** 旧身份会越积越多，要手动运行 `nuntia peers prune` 或 `nuntia peers remove`。删掉的 Claude 或 Codex 会话，如果会话文件还在同步窗口（7 天）内，下次同步会被重新登记，拿到自动别名。

## Nuntia 会读取哪些宿主文件

为了发现会话、检查安装状态，Nuntia 会读取宿主自己的一些文件。这些读取是**只读**的：Nuntia 以只读模式打开 SQLite 文件，也不会写本节列出的任何文件。（安装器确实会修改部分宿主文件，见[各宿主的安装器做了什么](#各宿主的安装器做了什么)；Nuntia 运行 `codex queue`、`codex exec resume` 或 `claude -p --resume` 时，由宿主程序自己写它的文件。）设了 `CLAUDE_CONFIG_DIR`、`CODEX_HOME` 时，目录跟着变。

| 宿主 | 文件 | Nuntia 取走什么 |
|---|---|---|
| Claude Code | `~/.claude/sessions/*.json` | 会话 id、进程 id、工作目录、状态、名称和入口类型，用来判断哪些会话正在运行。 |
| Claude Code | `~/.claude/projects/*/<uuid>.jsonl`（会话记录） | 每个文件只读开头 32 KiB 和结尾 24 KiB，而且只看最近 7 天有改动的文件（或属于正在运行的会话）：工作目录、会话标题、第一条用户消息、模型。子 agent 的记录会跳过。 |
| Codex | `~/.codex/state_5.sqlite`（表 `threads`） | 最近 7 天有更新、未归档、且不是子 agent 的线程：id、名称、标题、第一条用户消息、工作目录、模型、最后更新时间。 |
| Codex | `~/.codex/queue_1.sqlite`（表 `queued_items`） | Nuntia 用 `codex queue` 排进去的消息是否还在等待。 |
| Antigravity | `~/.gemini/antigravity/conversations/<id>.db`（只看在不在）和 `~/.gemini/antigravity/annotations/<id>.pbtxt` | 只看已在 Nuntia 登记的对话：对话文件还在不在，annotations 文件里有没有字面上的 `archived:true`。这两个文件里的其他内容一概不读；目录不在或文件读不了时，一律当作没归档。目录跟随 `NUNTIA_GEMINI_HOME`。对话通过插件的 hook 自己登记。Nuntia 检查 `agentapi` 命令是否存在（见[要求](#要求)），并运行它来推送消息；`nuntia projects --sync` 和 `nuntia_spawn` 还会运行它，查询对话所属的项目 id 和工作区。 |

这些文件会在你运行 `nuntia_list_peers`、`nuntia peers`、`nuntia sync-claude`、`nuntia sync-codex`、`nuntia projects --sync`、`nuntia doctor` 时被读取，`nuntia_spawn` 要解析项目名时也会读。Claude 的 hook 会读 `sessions/*.json`，判断要不要监听消息；向 Codex 投递消息时，Nuntia 会读 `queue_1.sqlite`。回看的时间窗口默认是 7 天；`nuntia projects --sync` 和 `nuntia_spawn` 查项目时是 14 天。这样找到的工作目录也会被记成已知项目，这会放宽 `nuntia_spawn` 允许开会话的范围（见[安全模型](#安全模型)）。

Codex 的两个文件名（包括数字 `5` 和 `1`）是写死在 Nuntia 里的。Codex 的某个版本改了文件名，Nuntia 在那里就找不到线程。

另外两点：

- `nuntia doctor` 还会读 `~/.claude.json`、`~/.claude/settings.json`、`~/.claude/CLAUDE.md`、`~/.codex/config.toml`、`~/.codex/hooks.json`、`~/.codex/AGENTS.md`，只用来报告 Nuntia 集成有没有装好。
- 读到的内容会复制进 Nuntia 自己的数据库（`~/.nuntia/nuntia.db`）：工作目录、模型，以及名称或标题。会话没有用 `nuntia_register` 设置主题时，会话的名称，没有名称就用第一条用户消息，再没有就用标题，会作为它的主题存在本地。`nuntia_list_peers` 不返回这个推出来的主题，但本机的 `nuntia peers` 命令会显示。

## CLI

完整的命令和选项运行 `nuntia help`。概览：

| 命令 | 作用 |
|---|---|
| `nuntia install <host>` / `nuntia uninstall <host>` | 安装或移除某个宿主的集成。`<host>`：`claude`、`codex`、`antigravity`、`all`。 |
| `nuntia doctor` | 以 JSON 输出安装和环境状态。 |
| `nuntia peers`、`nuntia projects [--sync]` | 列出已知会话和项目。遗留的 t3code 项目默认不列，传 `--agent t3code` 才显示。 |
| `nuntia peers prune [--older-than 14d] [--archived] [--gone] [--agent <kind>] [--yes]` | 删除超过指定时间没活动的会话登记（写成 `<n>d` 或 `<n>h`，至少 1h）。加 `--archived` 和/或 `--gone` 时，改为挑对话已归档或已不存在的 Antigravity 登记，不看时间；同时写了 `--older-than` 时两个条件都要满足。不加 `--yes` 只列出会删哪些。加 `--yes` 时先把数据库备份到 `<NUNTIA_HOME>/backups/`（默认 `~/.nuntia/backups/`）再删；发给这些会话、还没投出去的消息标成 `failed`，历史消息保留。 |
| `nuntia peers remove <peer_id\|@地址> [...] [--yes]` | 删除指定的会话登记（只认完整 peer_id 或精确地址）。预览、备份和消息处理同 `prune`。 |
| `nuntia peers release-aliases [--archived] [--gone] [--agent <kind>] [--include-auto] [--yes]` | 把存量 `archived` / `gone` 会话占用的别名改名为 `<别名>-archive`（冲突时顺延 `-archive-2` 等），仅改别名，保留 `peer_id`、状态和历史消息。默认跳过已带 `-archive` / `-archived` 后缀和默认自动别名（加 `--include-auto` 才包含），不加 `--yes` 只预览，加 `--yes` 前先备份数据库。平时新会话复用已归档会话的别名时也会按需自动让位。 |
| `nuntia register` | 登记会话或设置别名。 |
| `nuntia send`、`nuntia broadcast`、`nuntia reply` | 发消息、发给多个会话、回复消息。 |
| `nuntia spawn` | 在某个宿主里新开会话。 |
| `nuntia inbox`、`nuntia get <msg_id>`、`nuntia thread <thread_id>`、`nuntia ack <msg_id>` | 读收件箱、读单条消息、读会话线程；确认（ack）一条消息。 |
| `nuntia sync-claude`、`nuntia sync-codex` | 重新扫描宿主的会话。 |
| `nuntia flush`、`nuntia watch-dispatch` | 投递一次排队中的消息和 spawn，或者循环持续投递（Antigravity sidecar 用）。 |
| `nuntia aliases agent-scoped [on [--force]\|off\|status]` | 见[闸门 agent-scoped aliases](#闸门-agent-scoped-aliases)。 |

## MCP 工具

MCP 服务（入口是 `dist/mcp-server.mjs`；安装器在 Claude 和 Codex 里把它注册为 `nuntia`，在 Antigravity 插件里注册为 `relay`）提供这些工具：

| 工具 | 作用 |
|---|---|
| `nuntia_whoami` | 显示调用方会话的身份。 |
| `nuntia_register` | 登记会话，或设置别名、角色、主题。 |
| `nuntia_list_peers` | 列出会话和可 spawn 的项目。`spawnable_projects` 不列遗留的 t3code 项目和目录已经不存在的项目；`native_project_id` 和 `workspace_path` 相同时不重复返回。传 `include_projects: false` 只返回会话。对应的 Antigravity 对话已归档（status 为 `archived`）或已不存在（status 为 `gone`）的会话默认不列，传 `include_archived: true` 才列出。 |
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

维护者：逐步的发布清单见 [RELEASING.md](RELEASING.md)。

### 发布 Antigravity 插件前的防泄漏检查

```bash
npm run package:agy
```

这个命令在 `dist/` 里打出 Antigravity 插件的 ZIP，并扫描包里所有文本文件（`.json`、`.md`、`.mjs`、`.svg`），查找不该发布的内容：没替换掉的 `__NUNTIA_<NAME>__` 占位符、用户主目录路径、本仓库的绝对路径和你自己的主目录路径。只要命中，命令就失败，并指出是哪个文件。

想再拦截自己的私人词（比如私人项目名），把它们写进 `~/.nuntia/leak-words.txt`，每行一个，以 `#` 开头的行是注释。想用别的文件，把 `NUNTIA_LEAK_WORDS_FILE` 设成它的路径。这个文件放在仓库之外，**不要提交进 git。**

## License

MIT

Built by Shelios-Ceres with Antigravity.
