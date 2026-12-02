# 变更记录

格式参照 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)。

## [0.2.0] - 2026-12-02

> **含不兼容改动。** 从 0.1.0 升级时，要把所有宿主（Claude Code、Codex、Antigravity）上的 Nuntia 都重装成新版，并重启宿主。数据库会在第一次打开时自动迁移。

### 不兼容的改动

#### 地址格式（阶段 1）

- 新增带 agent 的地址 `@<agent>:<项目>/<别名>`，例如 `@claude:my-app/reviewer`。输入时 `agy:` 等同 `antigravity:`。
- `nuntia_list_peers`、`whoami` 等返回的 `qualified_alias` 改为带 agent 前缀的新格式。依赖旧格式字符串的脚本需要调整。
- 旧格式 `@项目/别名` 仍然可用：
  - 只有一个会话匹配时，照常送达；
  - 有多个匹配时（比如同一项目里 Claude 和 Antigravity 用了同一个别名），报错并列出候选地址，不再随便挑一个投递。
- 把地址当 `session_id` 传入时，新旧两种格式都只认精确匹配，不再做前缀匹配。

#### 数据库结构（阶段 1）

- `peers` 表的唯一约束从 `(项目, 别名)` 改为 `(项目, agent, 别名)`。打开下面的闸门之后，不同 agent 的会话可以在同一个项目里用同一个别名。
- 打开旧库时自动迁移表结构，数据无损。迁移后旧版 Nuntia 不能再打开这个库：先重装所有宿主，再让新版打开库。
- 新增闸门 `nuntia aliases agent-scoped on|off|status`。闸门关着时，库里仍保留严格的 `(项目, 别名)` 唯一索引，行为和旧版一样。所有宿主都换成新版之后，再执行 `on` 打开闸门。打开前会检查已安装的副本是不是新版，用 `--force` 可以跳过这项检查。
- 自动生成的会话 id（`native_id`）不能含 `/` 或控制字符。

#### spawn 规则（阶段 2）

- **提权模式默认关。** `nuntia_spawn` 以 `bypassPermissions` 或 `auto` 权限模式开 Claude 会话，现在要在 `~/.nuntia/config.json` 里显式打开：

  ```json
  { "spawn": { "allow_elevated_permission_modes": true } }
  ```

  没有配置文件、配置写坏，或者没写这一项，都按关处理。打开以后，每次以这两种模式 spawn，都在 `~/.nuntia/logs/spawn-audit.log` 里追加一行 JSON，记下谁发起的、在哪个目录、用什么模式。审计日志写不进去时拒绝 spawn。
- **工作目录受限。** `workspace_path` 只能是已登记的项目目录，或者 `spawn.workspace_roots` 里配置的根目录下面。默认 `workspace_roots` 为空，也就是只允许已知项目。Antigravity 会话登记的目录可能是自报的，不算已知项目。
- 排队中的 spawn 请求，真正执行时会按当时的配置再检查一次。

#### 执行外部程序（阶段 2）

- Windows 上能解析出可执行文件时直接调用，不再经 `cmd.exe` 拼接命令行。解析不了的 `.cmd` 外壳（包括 npm 给 `claude`、`codex` 生成的那种）仍经 `cmd.exe` 运行，但只放行通过严格校验的参数。
- 会话 id、model 名在调用外部程序前要过白名单校验，含 shell 元字符的值会被拒绝。
- `thread_id` 在 MCP 入口就按 `^[A-Za-z0-9][A-Za-z0-9._:-]{0,254}$` 校验，影响 `nuntia_send`、`nuntia_broadcast`、`nuntia_spawn` 等所有带 thread_id 的调用。model 名最长 100 字符；spawn 的标题会去掉开头的 `-`。之前能通过的不规范值，现在可能报 `Invalid ...` 错误。
- 含 `/` 的 `session_id` 一律当成地址，只做精确匹配。spawn 的 `alias` 如果写成指向另一个 agent 的地址，会报错。

#### 发布前审查的修复

- **广播的 `project` 过滤改成精确匹配**（不分大小写），以前是子串匹配；并且不再先取前 200 个会话再过滤，同项目里较早的会话也能收到。
- **MCP 输入有了长度上限**：body、prompt 最长 1 MB；subject、topic、role 等短字段 512–4096 字符；to、tags、attachments 等数组最多 100 项。
- **CLI 的 `--mode` 只接受 `wake`、`queue`、`interrupt`**；取值类参数（`--body`、`--subject` 等）后面没有值时报错，以 `--` 开头的值按原样保存。
- **找不到的外部程序不再退回裸命令名**：codex、claude、agentapi 只从 PATH 里的绝对路径目录解析，找不到就判为不可用；子进程一律显式设置工作目录。以前靠当前目录或相对 PATH 项找到的程序，现在会被判为不可用。
- **信封格式**：正文的分隔行带上每条消息随机生成的 nonce（`--- VERBATIM BODY BEGIN [nonce] ---`），信封头里的字段去掉换行和控制字符。正文本身不变。

#### 访问控制和安全加固（发布前审查）

- **叫醒已退出的会话默认关。** 给没在运行的 Claude 会话或 Codex 线程发 `wake` 消息，以前会用 `claude -p --resume` / `codex exec resume` 无人值守地恢复它；现在除非 `~/.nuntia/config.json` 里 `delivery.allow_headless_resume` 为 `true`，否则只入队，等那个会话下次启动或回合结束时由 hook 取走。打开开关后，每次恢复前往 `spawn-audit.log` 追加一行 `"event": "headless_resume"`，写不进去就不恢复。

  ```json
  { "delivery": { "allow_headless_resume": true } }
  ```

- **消息类工具要认人。** `nuntia_get_message`、`nuntia_get_thread`、`nuntia_ack` 必须传 `session_id`；只有消息的发件人或收件人能读，只有收件人能 ack，`nuntia_reply` 只接受原收件人。`nuntia_get_thread` 只返回调用方收发过的那些消息。越权请求和消息不存在报同样的错。本机的 `nuntia get`、`thread`、`ack` 命令不受影响。
- **不再外泄其他会话的输入。** `nuntia_list_peers`、`whoami`、`register`、`get_message` 等 MCP 工具返回的 peer 不再带 `last_user_input`；`topic` 只在会话用 `nuntia_register` 显式设置时才返回，从用户第一条消息推出来的不返回。地址有歧义时，报错里的候选列表同样只显示显式设置的 topic。`nuntia_list_peers` 的 `query` 不再搜索其他会话的输入。本机的 `nuntia peers` 命令照旧显示全部。
- **spawn 始终拒绝的目录。** 不管已知项目和 `spawn.workspace_roots` 怎么写，家目录本身及其上级、盘符根目录，以及 `NUNTIA_HOME`、Claude 配置目录、`CODEX_HOME`、`~/.gemini`、`T3CODE_HOME` 和它们的子目录、上级目录，一律不能作为 spawn 的工作目录。UNC、网络和设备路径（`\\host\share`、`//host/share`、`\\?\UNC\...`）也一律拒绝，并且在访问文件系统之前就拒绝。会被自动执行或当成凭据用的目录（Windows 启动文件夹、`%APPDATA%\Claude`、PowerShell profile 目录、`~/.ssh`、`~/.config/autostart`、`~/Library/LaunchAgents`）及其子目录也一律拒绝。
- **恢复已退出会话时检查工作目录。** 开关打开时，会话登记的工作目录没有、不存在、是远程路径或属于始终拒绝的目录，就不恢复（消息保持 queued），不再退回家目录运行。
- **保留 id。** `spawning`（spawn 初始消息的占位收件人）不能再用作 session_id 或注册，免得有人借它读到别人的 spawn 任务。
- **项目名不能被改指向。** 已登记项目的 `workspace_path` 只在原目录已经不存在时才会被新的登记更新。
- **hook 跳过开关改名。** 让 Nuntia hook 在某个进程里什么都不做的环境变量，统一改为 `NUNTIA_SKIP_HOOKS=1`。旧的两个变量名已删除，不再生效。

#### Claude 和 Antigravity 优化（2026-11-30）

- **Windows 上 Antigravity 收到的消息格式变了。** 以前一律发一行简短通知，对方要再调 `nuntia_get_message` 才能读到正文。现在 Nuntia 能直接运行 `language_server.exe` 时（默认安装就是这样），只要不超过 12,000 个字符，就发完整信封（正文太长时信封里只带预览）；spawn 的初始任务也一样。经 `cmd.exe` 兜底或者超长时，照旧发简短通知。投递通道名相应多了 `antigravity:agentapi(direct-exe)`。
- **家目录、它的上级、盘符根目录登记成已知项目时，只放行这个目录本身。** 以前在家目录里开过一次会话，整棵家目录树就都能被 spawn 进去。`spawn.workspace_roots` 里显式写的根目录不受影响。
- **受保护目录取并集。** 设了 `CLAUDE_CONFIG_DIR`、`CODEX_HOME`、`NUNTIA_GEMINI_HOME`、`T3CODE_HOME`、`NUNTIA_HOME`、`APPDATA` 时，默认位置和环境变量指定的位置都受保护（以前只保护环境变量指定的那个）。
- **单次调用有总大小上限。** 一条消息或一次 spawn 的正文加附件不超过 8 MB，一次广播（单条大小 × 收件人数）不超过 32 MB，超过就在写入任何东西之前报错。
- **`nuntia_list_peers` 的输出精简了。** `spawnable_projects` 不再列遗留的 t3code 项目和目录已经不存在的项目；`native_project_id` 和 `workspace_path` 相同时不再重复返回；新增参数 `include_projects`（默认 true），传 false 只返回会话。CLI 的 `nuntia projects` 默认也不列 t3code 项目（`--agent t3code` 时仍显示）。遗留 t3code 项目的目录也不再算作可 spawn 的已知目录。
- **没恢复已退出会话的推迟标记改名。** `last_error` 前缀从 `headless-resume-off: ` 改成 `headless-resume-deferred: `（开关关闭、审计写不进去，开关打开后会重试）和 `headless-resume-skipped: `（工作目录没有、不存在、是远程路径或受保护目录，flush 不再重试，只等 hook 取走）。库里已有的旧前缀照样识别。

#### Antigravity 归档自动隐藏（2026-12-01）

- **对话归档后，对应登记自动隐藏。** 列会话时，Nuntia 只读地看已登记的 Antigravity 对话：`~/.gemini/antigravity/annotations/<id>.pbtxt` 里有字面上的 `archived:true` 的，登记标成 `archived`；`conversations/<id>.db` 已经不在的，标成 `gone`。读不懂或读不到时一律当作没归档。
- `nuntia_list_peers` 默认不列 `archived` 和 `gone` 的登记，新增参数 `include_archived`（默认 false）。本机的 `nuntia peers` 照旧全部列出，只是标出状态。
- 发给 `archived` / `gone` 对话的消息只入队、不推送（推了会把归档的对话叫起来跑），返回里带警告；`last_error` 前缀为 `target-inactive: `，flush 一律跳过。
- 在 Antigravity 里取消归档后，下一次同步（`nuntia_list_peers`、`nuntia peers`、`peers prune --archived/--gone`）把登记恢复成 idle，别名不变，并清掉那些排队消息的跳过标记，之后的 flush 会推送；对话恢复活动时插件 hook 也会照常取信。
- `PeerStatus` 多了 `archived` 和 `gone` 两个值。
- 对话文件不在、但登记在 1 小时内有过活动的，不判 `gone`（Antigravity 可能还没把新对话写盘）。
- 同步把登记标成 `archived`/`gone` 时，给归档前就在排队的消息补上 `target-inactive:` 标记；flush 也按登记的 status 跳过这两类，hook 里的 flush 同样不会推给已归档的对话。
- annotations 只认顶层的 `archived:true`：引号里的内容（比如标题）和 `{}` 嵌套块不算。
- 新增环境变量 `NUNTIA_ANTIGRAVITY_DATA_DIR`，只用来覆盖读归档状态时的 agy 数据目录（主要给测试用）。
- `nuntia peers prune` 新增 `--archived`、`--gone`。
- **已归档 / 已消失 peer 的别名按需自动让位**：当新会话通过 `nuntia_register`、`nuntia register` 或 `nuntia_spawn` / `nuntia spawn` 显式请求一个已被 `archived` 或 `gone` 状态 peer 占用的别名时，会在同一事务内自动将旧 peer 改名为 `<原别名>-archive`（冲突时递增为 `-archive-2`、`-archive-3`……），再把原名分配给新会话；只改 `alias`/`alias_lower`，保留旧 peer 的 `peer_id`、`status`、`last_seen_at` 与全部历史消息。无人复用其别名时，归档与取消归档行为不变（仍保留原名恢复）。
- 别名前缀解析（`resolvePeer`）不再匹配 `archived` / `gone` 状态的 peer，避免释放别名后按短前缀寻址误命中 `*-archive` 或与同名活跃会话产生歧义；精确地址、`peer_id` 和 `native_id`（含短前缀）查找仍保持不变。
- 新增 `nuntia peers release-aliases [--archived] [--gone] [--agent <kind>] [--include-auto] [--yes]`：批量释放存量 `archived` / `gone` peer 占用的别名（默认跳过已带 `-archive` / `-archived` 后缀及默认自动别名，只预览；加 `--yes` 前先备份数据库到 `<NUNTIA_HOME>/backups/`）。

#### 安装（发布前准备）

- **`NUNTIA_CLAUDE_REWAKE` 的含义反过来了**：以前设 `=1` 才装 asyncRewake，现在默认就装，设 `=0` 才不装。升级后 Claude 会多一个最长 260 秒的异步 `Stop` hook。

#### 移除 T3 Code 支持

- 不再支持 T3 Code：适配器、`T3CODE_THREAD_ID` 等身份来源、托管 provider 的绑定、`nuntia sync-t3code`、`nuntia install t3code` / `nuntia uninstall t3code`（含 `t3` 简写）、`npm run install:t3code` / `uninstall:t3code`，以及 `doctor` 里的 T3 一节，都已删除。`nuntia install all` 不再包含 t3code。
- 库里已有的 t3code 登记会保留，但变成只读：`nuntia_list_peers` 仍能列出，`t3code:` 和 `t3:` 地址仍能解析；发给它们的消息只入队、不投递（返回警告）；不能再注册新的 t3code peer、不能 spawn t3code，也不能以 t3code peer 的身份发消息。
- `nuntia_spawn` 和 `nuntia spawn` 不再有 `provider` 参数（它只对 t3code 有意义）。`nuntia_list_peers` 的返回里不再有 `hosted_provider`，`nuntia list-peers` 也不再有 `--include-hosted`（不再有被托管而隐藏的 peer）。
- 以前被 T3 托管而在列表里隐藏的 provider 会话，现在会和普通会话一样显示。
- `T3CODE_HOME`（默认 `~/.t3`）仍在 spawn 的受保护目录清单里：这个目录继续始终拒绝作为工作目录。
- 已有的 T3 Code isolated profile 里的 Nuntia 插件副本不会被自动清理，需要手动删除。

### 新增

- 给正在运行的 Claude Desktop 会话发消息时，发送方会看到说明：目标在运行，等它回合结束时由 hook 取信。不再显示误导人的 “No active push adapter”。
- Claude 的 `stop-rewake` hook（asyncRewake）：会话回合结束后 4 分钟内，新消息能把空闲的会话叫醒。默认安装，见上面“安装”一节。
- `~/.nuntia/config.json` 本机配置文件，见上文 spawn 规则。
- 首次安装引导：配置文件不存在时，安装脚本在终端里询问 `spawn.workspace_roots`，直接回车表示只允许已知项目。非交互环境不提问，可以用 `NUNTIA_WORKSPACE_ROOTS` 传值（多个路径用系统的路径分隔符隔开）。已有的配置文件一律不动。
- Codex 和 Antigravity 的卸载脚本：`npm run uninstall:codex`、`npm run uninstall:antigravity`。Antigravity 的安装和卸载都支持用 `NUNTIA_GEMINI_HOME` 指定 `~/.gemini` 的位置。
- `nuntia install <claude|codex|antigravity|all>` 和 `nuntia uninstall <...>`：只装了 npm 包也能装、能卸，不用 build。和仓库里的 `npm run install:*` 调用的是同一份脚本。
- `package.json` 加了 `files` 字段和 `prepack`，npm 包里带 `dist/`、插件模板和安装/卸载脚本。
- 三平台 CI（Windows、macOS、Ubuntu）。
- `npm run uninstall:all`：在源码仓库里一次卸掉三个宿主的集成。
- `nuntia peers prune [--older-than 14d] [--agent <kind>] [--yes]` 和 `nuntia peers remove <peer_id|@地址> [...] [--yes]`：清理旧的会话登记。默认只预览；加 `--yes` 时先把数据库备份到 `<NUNTIA_HOME>/backups/`（默认 `~/.nuntia/backups/`）再删，发给这些会话、还没投出去的消息标成 `failed`，历史消息、线程和项目登记都保留。`prune` 只按最后活动时间判断。
- `NUNTIA_SKIP_HOOKS=1`：公开的运行时开关，设在某个 Claude Code 或 Codex 进程的环境里，Nuntia 的 hook 在这个进程里就什么都不做（见上面“访问控制和安全加固”）。

### 修复

- 前缀匹配和 `listPeers` 的 `project`、`query`、`workspace_contains` 过滤里，`%`、`_` 和反斜杠按字面匹配，不再当作通配符。
- 会话同步时，标题不再被误当作地址解析。
- 地址被当成 `session_id` 传入时，不再注册出多余的 peer。
- 投递改成原子认领：多个进程同时 flush 时，同一条消息只推一次；推送抛异常时，消息回到队列，不再卡在 delivering。
- 发给遗留 t3code peer 的 `wake` 消息不再在每次 flush 时被反复选中、刷屏 delivery_log。
- 列会话时的同步不再把所有 Claude 会话和 Codex 线程的 `last_seen_at` 刷成“现在”，改用会话文件自己的更新时间（不会晚于现在，也不会把更晚的时间改回去）；“最后活动时间”和按活跃度排序重新可用。
- 安装脚本找 codex 时只认 PATH 里绝对路径目录下的可执行文件，找不到就报错，不再退回裸命令名 `codex`（Windows 上可能先命中当前目录里别人放的文件）。
- Windows `.bat` 兜底通知去掉 `;`，subject 或短正文里没法再伪造 `from=` 之类的字段。

### 已知问题

- **调用方身份靠自报。** 所有 `nuntia_*` 工具都凭调用方自己传的 `session_id` 认人。被提示注入的 agent 可以冒用别人的身份发消息、读别人的收件箱、改别人的登记。计划在以后的版本里把身份绑定到运行环境。
- 安全模型的其他限制，见 README 的 Security model 一节。例如：打开 `delivery.allow_headless_resume` 后，被恢复的会话会无人值守地运行；spawn 的已知项目包含它的所有子目录；项目名按 agent 种类分开，可以被别的 agent 抢先登记；Antigravity 的投递不看 `allow_headless_resume`；本机 CLI 命令不校验调用方。
- 叫醒只在 Claude 会话回合结束后 4 分钟内有效，超出这个窗口的消息要等会话下一次回合结束才送到。
- 过期 peer 不会自动清理，要手动运行 `nuntia peers prune` / `remove`；删掉的 Claude 或 Codex 会话，会话文件还在同步窗口（7 天）内时，下次同步会被重新登记。
- 只在 Windows 上实测过，macOS 和 Linux 未经真机验证。
