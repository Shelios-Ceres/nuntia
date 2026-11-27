# 变更记录

格式参照 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)。版本号到正式发布时再定。

## [未发布]

> **含不兼容改动。** 从 0.1.0 升级时，要把所有宿主（Claude Code、Codex、Antigravity / T3 Code）上的 Nuntia 都重装成新版，并重启宿主。数据库会在第一次打开时自动迁移。

### 不兼容的改动

#### 地址格式（阶段 1）

- 新增带 agent 的地址 `@<agent>:<项目>/<别名>`，例如 `@claude:Nuntia/Nuntia-Lead`。输入时 `agy:` 等同 `antigravity:`，`t3:` 等同 `t3code:`。
- `nuntia_list_peers`、`whoami` 等返回的 `qualified_alias` 改为带 agent 前缀的新格式。依赖旧格式字符串的脚本需要调整。
- 旧格式 `@项目/别名` 仍然可用：
  - 只有一个会话匹配时，照常送达；
  - 有多个匹配时（比如同一项目里 Claude 和 Antigravity 用了同一个别名），报错并列出候选地址，不再随便挑一个投递。
- 把地址当 `session_id` 传入时，新旧两种格式都只认精确匹配，不再做前缀匹配。

#### 数据库结构（阶段 1）

- `peers` 表的唯一约束从 `(项目, 别名)` 改为 `(项目, agent, 别名)`。不同 agent 的会话可以在同一个项目里用同一个别名。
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

- Windows 上不再经 `cmd.exe` 拼接命令行。解析 npm 生成的 `.cmd` 外壳，直接调用对应的 exe。外壳里只认绝对路径；解析不了的外壳才退回 `cmd.exe`，并且只放行通过严格校验的参数。
- 传给外部程序的会话 id、thread_id、model 名都要过白名单校验，含 shell 元字符的值会被拒绝。之前能通过的不规范值，现在可能报 `Invalid ...` 错误。

### 新增

- 给正在运行的 Claude Desktop 会话发消息时，发送方会看到说明：目标在运行，等它回合结束时由 hook 取信。不再显示误导人的 “No active push adapter”。
- Claude 的 `stop-rewake` hook（asyncRewake）：会话回合结束后 4 分钟内，新消息能把空闲的会话叫醒。**默认安装**，安装时设 `NUNTIA_CLAUDE_REWAKE=0` 可以不装。
- `~/.nuntia/config.json` 本机配置文件，见上文 spawn 规则。
- 首次安装引导：配置文件不存在时，安装脚本在终端里询问 `spawn.workspace_roots`，直接回车表示只允许已知项目。非交互环境不提问，可以用 `NUNTIA_WORKSPACE_ROOTS` 传值（多个路径用系统的路径分隔符隔开）。已有的配置文件一律不动。
- Codex 和 Antigravity 的卸载脚本：`npm run uninstall:codex`、`npm run uninstall:antigravity`。Antigravity 的安装和卸载都支持用 `NUNTIA_GEMINI_HOME` 指定 `~/.gemini` 的位置。
- `nuntia install <claude|codex|antigravity|t3code|all>` 和 `nuntia uninstall <...>`：只装了 npm 包也能装、能卸，不用 build。和仓库里的 `npm run install:*` 调用的是同一份脚本。
- `package.json` 加了 `files` 字段和 `prepack`，npm 包里带 `dist/`、插件模板和安装/卸载脚本。
- 三平台 CI（Windows、macOS、Ubuntu）。

### 修复

- 前缀匹配和 `listPeers` 的 `project`、`query`、`workspace_contains` 过滤里，`%`、`_` 和反斜杠按字面匹配，不再当作通配符。
- 会话同步时，标题不再被误当作地址解析。
- 地址被当成 `session_id` 传入时，不再注册出多余的 peer。

### 已知问题

- **调用方身份靠自报。** 所有 `nuntia_*` 工具都凭调用方自己传的 `session_id` 认人。被提示注入的 agent 可以冒用别人的身份发消息、读别人的收件箱。计划在以后的版本里把身份绑定到运行环境。
- 叫醒只在 Claude 会话回合结束后 4 分钟内有效，超出这个窗口的消息要等会话下一次回合结束才送到。
- 没有删除 peer 或清理过期 peer 的命令，旧身份会越积越多。
- 只在 Windows 上实测过，macOS 和 Linux 未经真机验证。
