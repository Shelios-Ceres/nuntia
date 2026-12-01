import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  discoverClaudeSessions,
  discoverCodexThreads,
  getNuntiaBlobsDir,
  getNuntiaDbPath,
  getNuntiaHome,
  isAgentKind,
  NuntiaRelay,
  type Peer,
  readLiveClaudeSessions,
  resolveAgentApiCommand,
  resolveClaudeBin,
  resolveClaudeConfigDir,
  resolveClaudeJsonPath,
  resolveCodexBin,
  resolveCodexHome,
  verifyMessageIntegrity,
  writeDispatcherHeartbeat,
  type AgentKind,
  type ClaudePermissionMode,
  type DeliveryMode,
  type ReasoningEffort,
} from "../core/index.js";

/**
 * 必须带值的 flag：一律吃掉下一个 token（哪怕它以 -- 开头），值缺失就报错。
 * 布尔 flag（--force、--all、--sync、--requires-reply）不在此列，保留原来的解析方式。
 */
const VALUE_FLAGS = new Set([
  "body", "prompt", "subject", "note", "title", "topic", "role", "summary",
  "from", "to", "msg", "session", "alias", "project", "workspace", "agent",
  "mode", "thread", "tags", "tag", "model", "effort",
  "permission-mode", "query", "limit", "hours", "interval", "exclude",
]);

function parseArgs(argv: string[]): {
  command: string;
  positionals: string[];
  flags: Record<string, string | boolean>;
} {
  const [command = "help", ...rest] = argv;
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      if (eq !== -1) {
        flags[token.slice(2, eq)] = token.slice(eq + 1);
      } else {
        const key = token.slice(2);
        const next = rest[i + 1];
        if (VALUE_FLAGS.has(key)) {
          if (next === undefined) {
            throw new Error(`缺少值: --${key} 后面必须跟一个值（Missing value for --${key}）`);
          }
          flags[key] = next;
          i += 1;
        } else if (next !== undefined && !next.startsWith("--")) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(token);
    }
  }

  return { command, positionals, flags };
}

/**
 * 开闸前检查各宿主已安装的副本是不是新版本（看打包后的代码里有没有闸门索引名）。
 */
/** Antigravity 插件目录，和 scripts/install-antigravity.mjs 一致：认 NUNTIA_GEMINI_HOME。 */
function antigravityPluginDir(): string {
  const geminiHome = process.env.NUNTIA_GEMINI_HOME?.trim()
    ? path.resolve(process.env.NUNTIA_GEMINI_HOME.trim())
    : path.join(os.homedir(), ".gemini");
  return path.join(geminiHome, "config", "plugins", "nuntia");
}

function findStaleInstalledCopies(): string[] {
  const home = os.homedir();
  const claudeDir = process.env.CLAUDE_CONFIG_DIR?.trim() || path.join(home, ".claude");
  const codexHome = process.env.CODEX_HOME?.trim() || path.join(home, ".codex");
  const copies = [
    path.join(claudeDir, "nuntia", "dist"),
    path.join(codexHome, "nuntia", "dist"),
    path.join(antigravityPluginDir(), "dist"),
  ];
  const stale: string[] = [];
  for (const dir of copies) {
    if (!fs.existsSync(dir)) continue;
    const hasGate = fs
      .readdirSync(dir)
      .filter((name) => name.endsWith(".mjs"))
      .some((name) =>
        fs.readFileSync(path.join(dir, name), "utf8").includes("idx_peers_project_alias_strict"),
      );
    if (!hasGate) stale.push(dir);
  }
  return stale;
}

function printHelp(): void {
  console.log(`Nuntia (青鸟 · agent-relay) CLI v0.1.0

Usage:
  nuntia peers [--agent antigravity] [--project name] [--query text]
  nuntia peers prune [--older-than 14d] [--archived] [--gone] [--agent claude] [--yes]   (preview unless --yes; backs up the db first)
  nuntia peers remove <peer_id|@address> [...] [--yes]           (preview unless --yes; backs up the db first)
  nuntia peers release-aliases [--archived] [--gone] [--agent antigravity] [--include-auto] [--yes]   (preview unless --yes; backs up the db first)
  nuntia projects [--sync]
  nuntia register --session <id> [--agent antigravity] [--project name] [--alias name] [--topic text] [--role text]
  nuntia send --from <session> --to <alias|peer_id> --body <text> [--subject text] [--mode wake|queue|interrupt] [--requires-reply]
  nuntia broadcast --from <session> [--to @a,@b] [--project name] [--tag name] [--agent antigravity] [--all] [--exclude @x] --body <text> [--subject text] [--mode wake|queue|interrupt]
  nuntia spawn --from <session> [--agent antigravity|codex|claude] [--project name] [--workspace dir] [--alias name] [--title text] [--model name] [--effort none|minimal|low|medium|high|xhigh|ultra|max] [--permission-mode acceptEdits|auto|bypassPermissions|manual|dontAsk|plan] --prompt <text> [--requires-reply]
  nuntia reply --from <session> --msg <msg_id> --body <text>
  nuntia sync-codex [--limit 30] [--hours 168]
  nuntia sync-claude [--limit 30] [--hours 168]
  nuntia inbox --session <id> [--all]
  nuntia get <msg_id>
  nuntia thread <thread_id>
  nuntia ack <msg_id> [--note text]
  nuntia flush [--agent antigravity]
  nuntia watch-dispatch [--agent antigravity] [--interval 400]
  nuntia aliases agent-scoped [on [--force]|off|status]
  nuntia install <claude|codex|antigravity|all>
  nuntia uninstall <claude|codex|antigravity|all>
  nuntia doctor

Addresses: @<agent>:<project>/<alias> (e.g. @claude:my-app/reviewer; agy shorthand accepted).
"aliases agent-scoped on" lets different agents share an alias in one project. Turn it on only after
every host (Claude, Antigravity, Codex) runs this version; older builds would silently rename
or misroute same-named peers. "on" checks the Claude, Codex and Antigravity copies first;
processes still running old code are not checked: restart every
host (and its MCP server / dispatcher) after reinstalling. Addresses in the new format are emitted by
upgraded hosts regardless of this gate, so upgrade all hosts together.
`);
}

const INSTALL_HOSTS = ["antigravity", "codex", "claude"] as const;

/**
 * `nuntia install|uninstall <host>`：调用包里的 scripts/(un)install-<host>.mjs，
 * 和仓库里的 `npm run install:<host>` 走同一份脚本，只是不先 build（npm 包里 dist 已经是建好的）。
 * 返回进程退出码。
 */
function runHostInstaller(action: "install" | "uninstall", hostArg: string | undefined, extraArgs: string[] = []): number {
  const host = (hostArg ?? "").trim().toLowerCase().replace(/^agy$/, "antigravity");
  const hosts: readonly string[] = host === "all" ? INSTALL_HOSTS : [host];
  if (!host || hosts.some((h) => !(INSTALL_HOSTS as readonly string[]).includes(h))) {
    console.error(`Usage: nuntia ${action} <${[...INSTALL_HOSTS, "all"].join("|")}>`);
    return 2;
  }
  // dist/cli.mjs（或同目录的 chunk）往上一级就是包根目录
  const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const scriptsDir = path.join(pkgRoot, "scripts");
  if (!fs.existsSync(path.join(scriptsDir, `${action}-claude.mjs`))) {
    console.error(
      `Cannot find Nuntia's ${action} scripts next to this CLI (${scriptsDir}).\n` +
        "Run this command from the npm package (npm i -g nuntia) or a source checkout, not from a copy installed into a host.",
    );
    return 1;
  }
  let failed = 0;
  for (const h of hosts) {
    const script = path.join(scriptsDir, `${action}-${h}.mjs`);
    if (hosts.length > 1) console.log(`\n== nuntia ${action} ${h} ==`);
    const r = spawnSync(process.execPath, [script, ...extraArgs], { stdio: "inherit", windowsHide: true });
    if (r.status !== 0) {
      failed++;
      console.error(`nuntia ${action} ${h} failed (exit ${r.status ?? r.signal ?? r.error?.message}).`);
    }
  }
  if (hosts.length > 1 && failed > 0) console.error(`\n${failed} of ${hosts.length} hosts failed.`);
  if (action === "install" && failed < hosts.length) {
    console.log("\nRestart the host apps (and their MCP servers) to load the new Nuntia version.");
  }
  return failed > 0 ? 1 : 0;
}

const DELIVERY_MODES: readonly DeliveryMode[] = ["wake", "queue", "interrupt"];

/** 解析 --mode：没传就是 wake；传了就必须是 wake / queue / interrupt，否则报错（不悄悄退回 wake）。 */
function parseDeliveryModeFlag(value: string | boolean | undefined): DeliveryMode {
  if (value === undefined) return "wake";
  if (typeof value === "string" && (DELIVERY_MODES as readonly string[]).includes(value)) {
    return value as DeliveryMode;
  }
  throw new Error(
    `Invalid --mode ${typeof value === "string" ? `"${value}"` : "(missing value)"}. Supported values: ${DELIVERY_MODES.join(", ")}.`,
  );
}

/**
 * doctor 用的只读心跳检查：dispatcher.ts 的 readDispatcherHeartbeat 会先 ensureNuntiaDirs()（建 home 和 blobs 目录），
 * doctor 不该有这种副作用，所以这里直接读文件，判断规则和 isDispatcherAlive 一致。
 */
function readHeartbeatReadOnly(agentKind: AgentKind): {
  heartbeat: Record<string, unknown> | null;
  alive: boolean;
} {
  let heartbeat: Record<string, unknown> | null = null;
  try {
    const raw = fs.readFileSync(
      path.join(getNuntiaHome(), `dispatcher-${agentKind}.heartbeat.json`),
      "utf8",
    );
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object") heartbeat = parsed as Record<string, unknown>;
  } catch {
    heartbeat = null;
  }
  if (!heartbeat || !heartbeat.has_ls_env) return { heartbeat, alive: false };
  const age = Date.now() - Date.parse(String(heartbeat.updated_at));
  return { heartbeat, alive: Number.isFinite(age) && age >= -2_000 && age <= 5_000 };
}

async function main(): Promise<void> {
  const { command, positionals, flags } = parseArgs(process.argv.slice(2));

  if (command === "help" || command === "--help" || command === "-h") {
    printHelp();
    return;
  }

  if (command === "install" || command === "uninstall") {
    let host = positionals[0];
    process.exitCode = runHostInstaller(command, host);
    return;
  }

  if (command === "doctor") {
    const agyDispatcher = readHeartbeatReadOnly("antigravity");
    const pluginDir = antigravityPluginDir();
    const agentApiInv = resolveAgentApiCommand();
    const agentApiBat = path.join(os.homedir(), ".gemini", "antigravity", "bin", "agentapi.bat");
    const codexHome = resolveCodexHome();
    const codexConfigPath = path.join(codexHome, "config.toml");
    const codexHooksPath = path.join(codexHome, "hooks.json");
    const codexSkillPath = path.join(codexHome, "skills", "nuntia", "SKILL.md");
    const codexAgentsPath = path.join(codexHome, "AGENTS.md");
    const codexConfigText = fs.existsSync(codexConfigPath)
      ? fs.readFileSync(codexConfigPath, "utf8")
      : "";
    const codexHooksText = fs.existsSync(codexHooksPath)
      ? fs.readFileSync(codexHooksPath, "utf8")
      : "";
    const codexAgentsText = fs.existsSync(codexAgentsPath)
      ? fs.readFileSync(codexAgentsPath, "utf8")
      : "";
    const codexThreads = discoverCodexThreads({ limit: 50, maxAgeHours: 168 });

    const claudeConfigDir = resolveClaudeConfigDir();
    const claudeJsonPath = resolveClaudeJsonPath();
    const claudeBinInv = resolveClaudeBin();
    const claudeSettingsPath = path.join(claudeConfigDir, "settings.json");
    const claudeSkillPath = path.join(claudeConfigDir, "skills", "nuntia", "SKILL.md");
    const claudeMdPath = path.join(claudeConfigDir, "CLAUDE.md");
    let claudeMcpInstalled = false;
    if (fs.existsSync(claudeJsonPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(claudeJsonPath, "utf8")) as {
          mcpServers?: Record<string, unknown>;
        };
        claudeMcpInstalled = Boolean(
          parsed?.mcpServers &&
            typeof parsed.mcpServers === "object" &&
            "nuntia" in parsed.mcpServers,
        );
      } catch {
        claudeMcpInstalled = false;
      }
    }
    let claudeHooksInstalled = false;
    let claudeAsyncRewakeEnabled = false;
    if (fs.existsSync(claudeSettingsPath)) {
      try {
        const rawSettings = fs.readFileSync(claudeSettingsPath, "utf8");
        claudeHooksInstalled = rawSettings.includes("claude-hook-runner.mjs");
        const settingsObj = JSON.parse(rawSettings) as {
          hooks?: {
            Stop?: Array<{
              hooks?: Array<{ command?: string; asyncRewake?: boolean }>;
            }>;
          };
        };
        const stopGroups = Array.isArray(settingsObj?.hooks?.Stop)
          ? settingsObj.hooks.Stop
          : [];
        claudeAsyncRewakeEnabled = stopGroups.some((g) =>
          Array.isArray(g?.hooks) &&
          g.hooks.some(
            (h) =>
              typeof h?.command === "string" &&
              h.command.includes("claude-hook-runner.mjs") &&
              h.asyncRewake === true,
          ),
        );
      } catch {
        claudeHooksInstalled = false;
        claudeAsyncRewakeEnabled = false;
      }
    }
    const claudeMdText = fs.existsSync(claudeMdPath)
      ? fs.readFileSync(claudeMdPath, "utf8")
      : "";
    const liveClaudeSessions = readLiveClaudeSessions({
      configDir: claudeConfigDir,
    });
    const discoveredClaudeSessions = discoverClaudeSessions({
      configDir: claudeConfigDir,
      limit: 50,
      maxAgeHours: 168,
    });

    console.log(
      JSON.stringify(
        {
          node_version: process.version,
          platform: process.platform,
          nuntia_home: getNuntiaHome(),
          db_path: getNuntiaDbPath(),
          db_exists: fs.existsSync(getNuntiaDbPath()),
          blobs_dir: getNuntiaBlobsDir(),
          antigravity: {
            plugin_dir: pluginDir,
            plugin_installed: fs.existsSync(path.join(pluginDir, "plugin.json")),
            dispatcher_alive: agyDispatcher.alive,
            dispatcher_heartbeat: agyDispatcher.heartbeat,
            env_agentapi_exe: Boolean(process.env.ANTIGRAVITY_AGENTAPI_EXE),
            env_conversation_id: process.env.ANTIGRAVITY_CONVERSATION_ID ?? null,
            agentapi_command: agentApiInv.command,
            agentapi_prefix_args: agentApiInv.prefixArgs,
            agentapi_exists: agentApiInv.exists,
            ...(process.platform === "win32"
              ? { default_agentapi_bat_exists: fs.existsSync(agentApiBat) }
              : {}),
          },
          codex: {
            home: codexHome,
            bin: resolveCodexBin(),
            mcp_installed: /\[mcp_servers\.nuntia\]/.test(codexConfigText),
            hooks_installed: codexHooksText.includes("codex-hook-runner.mjs"),
            skill_installed: fs.existsSync(codexSkillPath),
            agents_rules_installed: codexAgentsText.includes("<!-- NUNTIA:BEGIN -->"),
            state_db_exists: fs.existsSync(path.join(codexHome, "state_5.sqlite")),
            recent_active_threads_7d: codexThreads.length,
            env_thread_id: process.env.CODEX_THREAD_ID ?? null,
          },
          claude: {
            config_dir: claudeConfigDir,
            claude_json_path: claudeJsonPath,
            bin: claudeBinInv.command,
            bin_exists: claudeBinInv.exists,
            mcp_installed: claudeMcpInstalled,
            hooks_installed: claudeHooksInstalled,
            async_rewake_enabled: claudeAsyncRewakeEnabled,
            claude_md_rules_installed: claudeMdText.includes("<!-- NUNTIA:BEGIN -->"),
            skill_installed: fs.existsSync(claudeSkillPath),
            live_sessions_count: liveClaudeSessions.length,
            live_desktop_sessions_count: liveClaudeSessions.filter(
              (s) => s.entrypoint === "claude-desktop",
            ).length,
            resumable_sessions_7d: discoveredClaudeSessions.filter(
              (s) => !s.is_live,
            ).length,
            env_session_id: process.env.CLAUDE_SESSION_ID ?? null,
            env_agent_id: process.env.CLAUDE_AGENT_ID ?? null,
          },
        },
        null,
        2,
      ),
    );
    return;
  }

  const relay = new NuntiaRelay();
  try {
    if (command === "aliases") {
      const sub = positionals[0];
      // "--force on" 会被参数解析当成 force 的值，这里把它还原成动作
      const action = positionals[1] ?? (typeof flags.force === "string" ? flags.force : "status");
      if (sub !== "agent-scoped" || !["on", "off", "status"].includes(action)) {
        throw new Error('Usage: nuntia aliases agent-scoped [on|off|status]');
      }
      if (action === "on" && !flags.force) {
        const stale = findStaleInstalledCopies();
        if (stale.length > 0) {
          throw new Error(
            `These installed Nuntia copies predate agent-scoped aliases; reinstall them first (nuntia install all, or npm run install:all in a source checkout), restart their hosts, then retry. Use --force to skip this check.\n  ${stale.join("\n  ")}`,
          );
        }
      }
      if (action !== "status") {
        relay.store.setAgentScopedAliasesEnabled(action === "on");
      }
      console.log(
        JSON.stringify(
          { agent_scoped_aliases: relay.store.isAgentScopedAliasesEnabled() ? "on" : "off" },
          null,
          2,
        ),
      );
      return;
    }

    if (command === "peers" && (positionals[0] === "prune" || positionals[0] === "remove")) {
      const sub = positionals[0];
      // 会删数据的命令，参数从严：不认识的参数直接报错，免得拼错的 --older 被静默忽略、按默认值多删。
      // --yes 不带值：`--yes <id>` 会被通用解析当成 yes=<id>，这里把 id 还回位置参数。
      const extraArgs = positionals.slice(1);
      // `--yes=<值>` 这种写法一律报错（--yes 不带值），免得 `--yes=false` 被当成同意
      if (process.argv.some((t) => t.startsWith("--yes="))) {
        throw new Error("--yes 不带值，直接写 --yes（--yes takes no value）");
      }
      if (typeof flags.yes === "string") {
        extraArgs.push(flags.yes);
        flags.yes = true;
      }
      const allowedFlags = sub === "prune" ? ["older-than", "agent", "archived", "gone", "yes"] : ["yes"];
      const unknownFlags = Object.keys(flags).filter((k) => !allowedFlags.includes(k));
      if (unknownFlags.length > 0) {
        throw new Error(
          `peers ${sub} 不认识这些参数：${unknownFlags.map((k) => `--${k}`).join(", ")}（Unknown flag(s) for peers ${sub}; allowed: ${allowedFlags.map((k) => `--${k}`).join(", ")}）`,
        );
      }
      for (const k of ["older-than", "agent"]) {
        if (flags[k] === true) throw new Error(`缺少值: --${k} 后面必须跟一个值（Missing value for --${k}）`);
      }
      for (const k of ["archived", "gone"]) {
        if (typeof flags[k] === "string") throw new Error(`--${k} 不带值（--${k} takes no value）`);
      }
      if (typeof flags.agent === "string" && !isAgentKind(flags.agent)) {
        throw new Error(`--agent 不认识 "${flags.agent}"（Unknown agent kind）`);
      }
      if (sub === "prune" && extraArgs.length > 0) {
        throw new Error(`peers prune 不接受位置参数：${extraArgs.join(" ")}（Unexpected argument(s)）`);
      }
      const apply = flags.yes === true;
      let targets: Array<{ peer: Peer; pending: number }>;
      let cutoff: string | null = null;
      if (sub === "prune") {
        // --archived / --gone：按 agy 对话状态挑（先只读同步一次）；没写 --older-than 时不看时间。
        // 两个都不写时照旧按时间挑，默认 14d。
        const statuses = (["archived", "gone"] as const).filter((k) => flags[k] === true);
        if (statuses.length > 0) relay.syncAntigravityArchiveStates();
        const spec =
          typeof flags["older-than"] === "string" ? flags["older-than"] : statuses.length > 0 ? null : "14d";
        if (spec !== null) {
          const m = /^(\d+)([dh])$/.exec(spec.trim());
          if (!m) throw new Error(`--older-than 要写成 <数字>d 或 <数字>h，例如 14d（Invalid --older-than "${spec}"）`);
          const ms = Number(m[1]) * (m[2] === "d" ? 86_400_000 : 3_600_000);
          if (ms < 3_600_000) throw new Error("--older-than 至少 1h（--older-than must be at least 1h）");
          cutoff = new Date(Date.now() - ms).toISOString();
        }
        targets = relay.store.listPruneCandidates({
          before: cutoff ?? undefined,
          statuses: statuses.length > 0 ? [...statuses] : undefined,
          agentKind: typeof flags.agent === "string" ? (flags.agent as AgentKind) : undefined,
        });
      } else {
        const ids = extraArgs;
        if (ids.length === 0) throw new Error("Usage: nuntia peers remove <peer_id|@address> [...] [--yes]");
        targets = ids.map((raw) => {
          const q = raw.trim().replace(/^@+/, "");
          const peer = relay.store.getPeerById(q) ?? (q.includes("/") ? relay.store.resolveAddressExact(q) : null);
          if (!peer) throw new Error(`找不到 peer "${raw}"：只认完整的 peer_id 或精确地址（Peer "${raw}" not found; pass an exact peer_id or address）`);
          return { peer, pending: relay.store.countPendingFor(peer.peer_id) };
        });
      }
      const listing = targets.map(({ peer, pending }) => ({
        peer_id: peer.peer_id,
        qualified_alias: peer.qualified_alias,
        status: peer.status,
        last_seen_at: peer.last_seen_at,
        pending_messages: pending,
      }));
      if (!apply) {
        console.log(
          JSON.stringify(
            {
              mode: "preview",
              note: "只是预览，什么都没改。加 --yes 才会执行（执行前自动备份数据库）。",
              ...(cutoff ? { older_than_cutoff: cutoff } : {}),
              count: listing.length,
              pending_messages_to_fail: listing.reduce((n, x) => n + x.pending_messages, 0),
              peers: listing,
            },
            null,
            2,
          ),
        );
        return;
      }
      if (listing.length === 0) {
        console.log(JSON.stringify({ mode: "applied", removed: 0, failed_messages: 0, note: "没有要删的 peer，没有备份也没有改动。" }, null, 2));
        return;
      }
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const backup = path.join(getNuntiaHome(), "backups", `nuntia-before-peers-${sub}-${stamp}.db`);
      relay.store.backupTo(backup);
      const result = relay.store.removePeers(
        listing.map((x) => x.peer_id),
        `recipient peer was removed by \`nuntia peers ${sub}\``,
        // prune：删除时再核对一次时间，期间被 hook 刷新成活跃的 peer 不删
        cutoff ? { seenBefore: cutoff } : undefined,
      );
      // 只列真正删掉的；预览之后被刷新成活跃、删除时被跳过的另列出来
      const removedSet = new Set(result.removed_ids);
      console.log(
        JSON.stringify(
          {
            mode: "applied",
            backup,
            removed: result.removed,
            failed_messages: result.failed_messages,
            peers: listing.filter((x) => removedSet.has(x.peer_id)),
            skipped: listing.filter((x) => !removedSet.has(x.peer_id)),
          },
          null,
          2,
        ),
      );
      return;
    }

    if (command === "peers" && positionals[0] === "release-aliases") {
      const extraArgs = positionals.slice(1);
      if (process.argv.some((t) => t.startsWith("--yes="))) {
        throw new Error("--yes 不带值，直接写 --yes（--yes takes no value）");
      }
      if (typeof flags.yes === "string") {
        extraArgs.push(flags.yes);
        flags.yes = true;
      }
      const allowedFlags = ["archived", "gone", "agent", "include-auto", "yes"];
      const unknownFlags = Object.keys(flags).filter((k) => !allowedFlags.includes(k));
      if (unknownFlags.length > 0) {
        throw new Error(
          `peers release-aliases 不认识这些参数：${unknownFlags.map((k) => `--${k}`).join(", ")}（Unknown flag(s) for peers release-aliases; allowed: ${allowedFlags.map((k) => `--${k}`).join(", ")}）`,
        );
      }
      if (flags.agent === true) {
        throw new Error("缺少值: --agent 后面必须跟一个值（Missing value for --agent）");
      }
      for (const k of ["archived", "gone", "include-auto"]) {
        if (typeof flags[k] === "string" || process.argv.some((t) => t.startsWith(`--${k}=`))) {
          throw new Error(`--${k} 不带值（--${k} takes no value）`);
        }
      }
      if (typeof flags.agent === "string" && !isAgentKind(flags.agent)) {
        throw new Error(`--agent 不认识 "${flags.agent}"（Unknown agent kind）`);
      }
      if (extraArgs.length > 0) {
        throw new Error(
          `peers release-aliases 不接受位置参数：${extraArgs.join(" ")}（Unexpected argument(s)）`,
        );
      }

      const agentFilter =
        typeof flags.agent === "string" ? (flags.agent as AgentKind) : undefined;
      if (!agentFilter || agentFilter === "antigravity") {
        relay.syncAntigravityArchiveStates();
      }
      const requestedStatuses = (["archived", "gone"] as const).filter((k) => flags[k] === true);
      const statuses: Array<"archived" | "gone"> =
        requestedStatuses.length > 0 ? [...requestedStatuses] : ["archived", "gone"];
      const includeAuto = flags["include-auto"] === true;
      const apply = flags.yes === true;

      const candidates = relay.store.listAliasReleaseCandidates({
        statuses,
        agentKind: agentFilter,
        includeAuto,
      });
      const listing = candidates.map((c) => ({
        peer_id: c.peer.peer_id,
        agent_kind: c.peer.agent_kind,
        project_name: c.peer.project_name,
        status: c.peer.status,
        last_seen_at: c.peer.last_seen_at,
        from_alias: c.from_alias,
        from_qualified_alias: c.from_qualified_alias,
        to_alias: c.to_alias,
        to_qualified_alias: c.to_qualified_alias,
      }));

      if (!apply) {
        console.log(
          JSON.stringify(
            {
              mode: "preview",
              note: "只是预览，什么都没改。加 --yes 才会执行（执行前自动备份数据库）。",
              statuses,
              include_auto: includeAuto,
              count: listing.length,
              peers: listing,
            },
            null,
            2,
          ),
        );
        return;
      }

      if (listing.length === 0) {
        console.log(
          JSON.stringify(
            {
              mode: "applied",
              released: 0,
              peers: [],
              skipped: [],
              note: "没有要释放别名的 peer，没有备份也没有改动。",
            },
            null,
            2,
          ),
        );
        return;
      }

      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const backup = path.join(
        getNuntiaHome(),
        "backups",
        `nuntia-before-peers-release-aliases-${stamp}.db`,
      );
      relay.store.backupTo(backup);
      const result = relay.store.releaseInactiveAliases(
        listing.map((x) => x.peer_id),
        { statuses, includeAuto },
      );
      console.log(
        JSON.stringify(
          {
            mode: "applied",
            backup,
            released: result.released,
            peers: result.peers,
            skipped: result.skipped,
          },
          null,
          2,
        ),
      );
      return;
    }

    if (command === "peers") {
      const agentFilter =
        typeof flags.agent === "string" ? (flags.agent as AgentKind) : undefined;
      if (!agentFilter || agentFilter === "codex") {
        relay.syncCodexPeers({ limit: 30, maxAgeHours: 168 });
      }
      if (!agentFilter || agentFilter === "claude") {
        relay.syncClaudePeers({ limit: 30, maxAgeHours: 168 });
      }
      if (!agentFilter || agentFilter === "antigravity") {
        // 本机管理命令照旧全部列出，只是把 archived / gone 状态标出来
        relay.syncAntigravityArchiveStates();
      }
      const peers = relay.store.listPeers({
        agent_kind: agentFilter,
        project: typeof flags.project === "string" ? flags.project : undefined,
        query: typeof flags.query === "string" ? flags.query : undefined,
      });
      console.log(JSON.stringify({ count: peers.length, peers }, null, 2));
      return;
    }

    if (command === "sync-codex") {
      const limit = Number(typeof flags.limit === "string" ? flags.limit : 30) || 30;
      const hours = Number(typeof flags.hours === "string" ? flags.hours : 168) || 168;
      const synced = relay.syncCodexPeers({ limit, maxAgeHours: hours });
      console.log(JSON.stringify({ synced_count: synced.length, peers: synced }, null, 2));
      return;
    }

    if (command === "sync-claude") {
      const limit = Number(typeof flags.limit === "string" ? flags.limit : 30) || 30;
      const hours = Number(typeof flags.hours === "string" ? flags.hours : 168) || 168;
      const synced = relay.syncClaudePeers({ limit, maxAgeHours: hours });
      console.log(JSON.stringify({ synced_count: synced.length, peers: synced }, null, 2));
      return;
    }

    if (command === "projects") {
      if (flags.sync) {
        await relay.syncAntigravityProjects();
        relay.syncCodexPeers({ limit: 40, maxAgeHours: 336 });
        relay.syncClaudePeers({ limit: 40, maxAgeHours: 336 });
      }
      const agentFilter = typeof flags.agent === "string" ? (flags.agent as AgentKind) : undefined;
      // 遗留的 t3code 项目默认不列；显式 --agent t3code 时仍能查到
      const projects = relay.store
        .listProjects(agentFilter)
        .filter((pr) => agentFilter === "t3code" || pr.agent_kind !== "t3code");
      console.log(JSON.stringify({ count: projects.length, projects }, null, 2));
      return;
    }

    if (command === "spawn") {
      const from = String(
        flags.from ||
          process.env.CODEX_THREAD_ID ||
          process.env.CLAUDE_SESSION_ID ||
          process.env.ANTIGRAVITY_CONVERSATION_ID ||
          "",
      );
      const prompt = String(flags.prompt || flags.body || "");
      if (!from || !prompt) {
        throw new Error("Missing required flags: --from, --prompt");
      }
      const tags =
        typeof flags.tags === "string"
          ? flags.tags
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined;
      const res = await relay.spawn({
        from_peer_id: from,
        project: typeof flags.project === "string" ? flags.project : undefined,
        workspace_path:
          typeof flags.workspace === "string" ? flags.workspace : undefined,
        agent_kind:
          typeof flags.agent === "string" ? (flags.agent as AgentKind) : "antigravity",
        alias: typeof flags.alias === "string" ? flags.alias : undefined,
        role: typeof flags.role === "string" ? flags.role : undefined,
        tags,
        title: typeof flags.title === "string" ? flags.title : undefined,
        model: typeof flags.model === "string" ? flags.model : undefined,
        effort: typeof flags.effort === "string" ? (flags.effort as ReasoningEffort) : undefined,
        permission_mode:
          typeof flags["permission-mode"] === "string"
            ? (flags["permission-mode"] as ClaudePermissionMode)
            : undefined,
        subject: typeof flags.subject === "string" ? flags.subject : undefined,
        prompt,
        requires_reply: Boolean(flags["requires-reply"]),
        thread_id: typeof flags.thread === "string" ? flags.thread : undefined,
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    if (command === "register") {
      const session = String(
        flags.session ||
          process.env.CODEX_THREAD_ID ||
          process.env.ANTIGRAVITY_CONVERSATION_ID ||
          "",
      );
      if (!session) throw new Error("Missing --session <id>");
      const explicitAgent =
        typeof flags.agent === "string" ? (flags.agent as AgentKind) : undefined;
      const { agent_kind: kind, native_id: nativeId } =
        relay.resolvePeerIdentityForRegistration(session, "antigravity", {
          explicitAgentKind: explicitAgent,
        });
      const peer = relay.registerPeer({
        agent_kind: kind,
        native_id: nativeId,
        project_name: typeof flags.project === "string" ? flags.project : undefined,
        alias: typeof flags.alias === "string" ? flags.alias : undefined,
        topic: typeof flags.topic === "string" ? flags.topic : undefined,
        role: typeof flags.role === "string" ? flags.role : undefined,
        summary: typeof flags.summary === "string" ? flags.summary : undefined,
        workspace_path: typeof flags.workspace === "string" ? flags.workspace : process.cwd(),
        status: "active",
      });
      console.log(JSON.stringify({ ok: true, peer }, null, 2));
      return;
    }

    if (command === "send") {
      const from = String(flags.from || process.env.ANTIGRAVITY_CONVERSATION_ID || "");
      const to = String(flags.to || "");
      const body = String(flags.body || "");
      if (!from || !to || !body) {
        throw new Error("Missing required flags: --from, --to, --body");
      }
      const res = await relay.send({
        from_peer_id: from,
        to,
        body,
        subject: typeof flags.subject === "string" ? flags.subject : undefined,
        delivery_mode: parseDeliveryModeFlag(flags.mode),
        requires_reply: Boolean(flags["requires-reply"]),
        thread_id: typeof flags.thread === "string" ? flags.thread : undefined,
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    if (command === "broadcast") {
      const from = String(flags.from || process.env.ANTIGRAVITY_CONVERSATION_ID || "");
      const body = String(flags.body || "");
      if (!from || !body) {
        throw new Error("Missing required flags: --from, --body");
      }
      const toList =
        typeof flags.to === "string"
          ? flags.to
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined;
      const excludeList =
        typeof flags.exclude === "string"
          ? flags.exclude
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined;

      const res = await relay.broadcast({
        from_peer_id: from,
        to: toList,
        project: typeof flags.project === "string" ? flags.project : undefined,
        tag: typeof flags.tag === "string" ? flags.tag : undefined,
        agent_kind:
          typeof flags.agent === "string" ? (flags.agent as AgentKind) : undefined,
        all: Boolean(flags.all),
        exclude: excludeList,
        body,
        subject: typeof flags.subject === "string" ? flags.subject : undefined,
        delivery_mode: parseDeliveryModeFlag(flags.mode),
        requires_reply: Boolean(flags["requires-reply"]),
        thread_id: typeof flags.thread === "string" ? flags.thread : undefined,
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    if (command === "reply") {
      const from = String(flags.from || process.env.ANTIGRAVITY_CONVERSATION_ID || "");
      const msgId = String(flags.msg || positionals[0] || "");
      const body = String(flags.body || "");
      if (!from || !msgId || !body) {
        throw new Error("Missing required flags: --from, --msg, --body");
      }
      const res = await relay.reply({
        from_peer_id: from,
        msg_id: msgId,
        body,
        delivery_mode: parseDeliveryModeFlag(flags.mode),
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    if (command === "inbox") {
      const session = String(flags.session || process.env.ANTIGRAVITY_CONVERSATION_ID || "");
      if (!session) throw new Error("Missing --session <id>");
      const peer = relay.resolveSenderPeer(session);
      const msgs = relay.store.getInbox(peer.peer_id, {
        unread_only: !flags.all,
      });
      console.log(
        JSON.stringify(
          {
            peer_id: peer.peer_id,
            alias: peer.alias,
            count: msgs.length,
            messages: msgs.map((m) => ({
              ...m,
              integrity_ok: verifyMessageIntegrity(m),
            })),
          },
          null,
          2,
        ),
      );
      return;
    }

    if (command === "get") {
      const msgId = positionals[0];
      if (!msgId) throw new Error("Missing <msg_id>");
      const msg = relay.store.getMessageById(msgId);
      if (!msg) throw new Error(`Message "${msgId}" not found.`);
      console.log(
        JSON.stringify(
          {
            message: msg,
            integrity_ok: verifyMessageIntegrity(msg),
            delivery_log: relay.store.getDeliveryLogs(msgId),
          },
          null,
          2,
        ),
      );
      return;
    }

    if (command === "thread") {
      const threadId = positionals[0];
      if (!threadId) throw new Error("Missing <thread_id>");
      const thread = relay.store.getThreadMeta(threadId);
      if (!thread) throw new Error(`Thread "${threadId}" not found.`);
      const messages = relay.store.getThreadMessages(threadId);
      console.log(JSON.stringify({ thread, messages }, null, 2));
      return;
    }

    if (command === "ack") {
      const msgId = positionals[0];
      if (!msgId) throw new Error("Missing <msg_id>");
      const updated = relay.ack(
        msgId,
        typeof flags.note === "string" ? flags.note : undefined,
        { skipCheck: true }, // CLI 是本机管理员入口，不校验调用方
      );
      console.log(JSON.stringify({ ok: true, message: updated }, null, 2));
      return;
    }

    if (command === "flush") {
      const agent =
        typeof flags.agent === "string" ? (flags.agent as AgentKind) : undefined;
      if (!agent || agent === "antigravity") {
        await relay.syncAntigravityProjects();
      }
      const spawnResults = await relay.flushPendingSpawns(agent);
      const results = await relay.flushPending(agent);
      console.log(
        JSON.stringify(
          {
            flushed_messages: results.length,
            flushed_spawns: spawnResults.length,
            results,
            spawn_results: spawnResults,
          },
          null,
          2,
        ),
      );
      return;
    }

    if (command === "watch-dispatch") {
      const agent =
        typeof flags.agent === "string"
          ? (flags.agent as AgentKind)
          : "antigravity";
      const intervalMs = Math.max(
        150,
        Number(typeof flags.interval === "string" ? flags.interval : 400) || 400,
      );
      console.log(
        `[nuntia-dispatcher] watching queued ${agent} messages & spawns every ${intervalMs}ms (has_ls_env=${Boolean(process.env.ANTIGRAVITY_LS_ADDRESS)})`,
      );
      let running = true;
      let tick = 0;
      process.on("SIGINT", () => {
        running = false;
      });
      process.on("SIGTERM", () => {
        running = false;
      });
      while (running) {
        try {
          writeDispatcherHeartbeat(agent);
          // Periodically sync Antigravity project_name <-> projectId mappings (~every 10s + startup)
          if (agent === "antigravity" && tick % 25 === 0) {
            await relay.syncAntigravityProjects();
          }
          tick += 1;

          const spawnResults = await relay.flushPendingSpawns(agent);
          for (const sr of spawnResults) {
            console.log(
              `[nuntia-dispatcher] spawn ${sr.spawn.spawn_id} in ${sr.spawn.project_name}: ok=${sr.succeeded} new_peer=${sr.new_peer?.qualified_alias ?? "none"}${sr.warning ? ` warn=${sr.warning}` : ""}`,
            );
          }

          const results = await relay.flushPending(agent);
          for (const r of results) {
            console.log(
              `[nuntia-dispatcher] ${r.message.msg_id} -> @${r.to_peer.qualified_alias}: ok=${r.push_succeeded} channel=${r.delivery_channel}${r.warning ? ` warn=${r.warning}` : ""}`,
            );
          }
        } catch (err) {
          console.error(
            `[nuntia-dispatcher] error: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        await new Promise((r) => setTimeout(r, intervalMs));
      }
      return;
    }

    throw new Error(`Unknown command: "${command}". Run "nuntia help".`);
  } finally {
    relay.close();
  }
}

main().catch((err) => {
  console.error(`[nuntia] error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
