# Nuntia（青鸟 · agent-relay）Antigravity 插件安装与首测指南

**Nuntia（青鸟）** 让 Antigravity 的多个对话（跨项目或同项目）之间可以直接、无损、自动唤醒地传话与派单：默认单向送达、空闲对话自动唤醒、全文 SHA-256 校验，本地 SQLite 留档（数据仅保存在你自己的 `~/.nuntia/`，不经第三方服务器）。

> 如果你装的是 npm 包 `nuntia`，更简单的办法是运行 `nuntia install antigravity`，不用手动复制目录。完整说明见仓库根目录的主 README（`README.md`，中文版 `README.zh-CN.md`）。下面是手动安装这个插件压缩包的步骤。

---

## 环境要求

- **Google Antigravity**（macOS 或 Windows 桌面端 / `agy` CLI）
- **Node.js `>= 24`**（和 package.json 的 engines 一致），需支持内置 `node:sqlite`
  - 插件本身**零 `npm install`、零原生编译依赖**，解压即用。
  - 验证方式：终端执行 `node -e "import('node:sqlite').then(() => console.log('OK'))"`，输出 `OK` 即可。

---

## 三步快速安装

### 第 1 步：放进 Antigravity 全局插件目录

确认解压后的目录结构为 **`nuntia/plugin.json`**（不要多套一层 `nuntia/nuntia/plugin.json`）：

- **macOS**：放到 `~/.gemini/config/plugins/nuntia/`
  ```bash
  mkdir -p ~/.gemini/config/plugins
  rm -rf ~/.gemini/config/plugins/nuntia
  # 假设你已将压缩包解压，且当前目录下有 nuntia/ 文件夹：
  cp -R ./nuntia ~/.gemini/config/plugins/nuntia

  # 若从微信 / 浏览器 / 隔空投送接收压缩包，建议清一次下载隔离属性并确保可读/可执行：
  xattr -dr com.apple.quarantine ~/.gemini/config/plugins/nuntia 2>/dev/null || true
  chmod -R a+rX ~/.gemini/config/plugins/nuntia
  chmod +x ~/.gemini/config/plugins/nuntia/dist/*.mjs
  ```
  > 也可在解压出 `nuntia` 目录后，用官方 CLI 校验并安装：`agy plugin validate ./nuntia-agy-plugin-0.1.0.zip --strict && agy plugin install ./nuntia`（`agy plugin install` 需传入解压后的目录；若已安装旧版请先卸载或直接覆盖 `~/.gemini/config/plugins/nuntia`）。

- **Windows**：放到 `%USERPROFILE%\.gemini\config\plugins\nuntia\`
  - 手动解压后把 `nuntia` 文件夹复制到 `%USERPROFILE%\.gemini\config\plugins\nuntia\`；
  - 或解压出 `nuntia` 目录后在 PowerShell 执行：`agy plugin validate .\nuntia-agy-plugin-0.1.0.zip --strict; agy plugin install .\nuntia`。

---

### 第 2 步：重启 Antigravity 并确认启用

1. **完全退出并重新打开 Antigravity**（让 MCP Server、生命周期 Hooks 与 `Nuntia Dispatcher (青鸟邮差)` Sidecar 一起加载）。
2. 打开侧边栏 **Customizations → Plugins**，确认 **Nuntia (青鸟)** 处于 **Enabled（开启）** 状态。
3. （可选）命令行一行体检：
   ```bash
   node ~/.gemini/config/plugins/nuntia/dist/cli.mjs doctor
   ```
   看到 `antigravity.plugin_installed: true` 且启用后对话期间 `antigravity.dispatcher_alive: true`、`antigravity.agentapi_exists: true`（若在会话内执行）即说明就绪。

---

### 第 3 步：开两个对话，互发第一条青鸟测试消息

1. 打开 **对话 A**（任意工作区/项目），对它说：
   > 用 Nuntia 给当前对话起个别名叫 `Alpha`
2. 打开 **对话 B**（另一个项目或同项目新对话），对它说：
   > 用 Nuntia 给当前对话起个别名叫 `Beta`
3. 回到 **对话 A**，停掉对话 B 的生成让它处于空闲等待状态，然后对 **对话 A** 说：
   > 用 `nuntia_send` 给 `@Beta` 发一条测试消息，正文写 `"你好，这是第一只青鸟 🐦"`，让它收到后静默 `nuntia_ack`
4. 观察 **对话 B**：大约 0.5 秒内，`Nuntia Dispatcher` Sidecar 会自动把处于空闲的 **对话 B** 唤醒，它会自动调用 `nuntia_get_message` 核对原文并调用静默 `nuntia_ack` 签收（默认单向邮递，不会来回说“收到/谢谢”刷屏）。

---

## 常见问题排查

- **发信后目标对话没自动唤醒？**
  - 打开任意对话让终端环境检查 `node ~/.gemini/config/plugins/nuntia/dist/cli.mjs doctor`，看 `dispatcher_alive` 是否为 `true`；如果 Sidecar 没启动，确认插件已开启并重启 Antigravity，或按工具返回的 `flush_command` 手动执行一次唤醒。
  - **macOS 注意**：如果从 Finder 打开 Antigravity 且本机系统 `node` 版本低于 `24`（例如 Homebrew 旧版 Node 20）可能导致 hooks 报找不到 `node:sqlite`，建议升级到 Node 24（`brew install node`）并重启 Antigravity。
- **重名报错怎么办？**
  - Nuntia 的地址是 `@<agent>:<项目名>/<别名>`，例如 `@antigravity:ProjectB/reviewer`、`@claude:ProjectB/reviewer`（`agy:` 简写也可以）。别名在“同一项目、同一 agent”内唯一：不同项目可以用同一个别名；同一项目里的不同 agent 要先执行 `nuntia aliases agent-scoped on` 打开闸门（默认关）才能用同一个别名。
  - 只写 `@reviewer`，或者用旧写法 `@ProjectB/reviewer`，命中多个会话时会拒绝发送并列出候选；改用带 agent 的完整地址即可精确投递。
