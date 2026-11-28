import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  discoverClaudeSessions,
  discoverCodexThreads,
  discoverT3CodeState,
  getNuntiaBlobsDir,
  getNuntiaDbPath,
  getNuntiaHome,
  isDispatcherAlive,
  isIsolatedAntigravityEnv,
  isT3ShadowCodexHome,
  NuntiaRelay,
  readDispatcherHeartbeat,
  readLiveClaudeSessions,
  resolveAgentApiCommand,
  resolveClaudeBin,
  resolveClaudeConfigDir,
  resolveClaudeJsonPath,
  resolveCodexBin,
  resolveCodexHome,
  resolveT3Cmd,
  resolveT3Home,
  verifyMessageIntegrity,
  writeDispatcherHeartbeat,
  type AgentKind,
  type ClaudePermissionMode,
  type DeliveryMode,
  type ReasoningEffort,
} from "../core/index.js";

/**
 * 必须带值的 flag：一律吃掉下一个 token（哪怕它以 -- 开头），值缺失就报错。
 * 布尔 flag（--force、--all、--sync、--requires-reply、--include-hosted）不在此列，
 * 保留原来的解析方式（`install --force t3code` 依赖它）。
 */
const VALUE_FLAGS = new Set([
  "body", "prompt", "subject", "note", "title", "topic", "role", "summary",
  "from", "to", "msg", "session", "alias", "project", "workspace", "agent",
  "mode", "thread", "tags", "tag", "provider", "model", "effort",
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
 * T3 Code 的副本分散在各个 profile 里，这里不查，需要人工确认。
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
  nuntia projects [--sync]
  nuntia register --session <id> [--agent antigravity] [--project name] [--alias name] [--topic text] [--role text]
  nuntia send --from <session> --to <alias|peer_id> --body <text> [--subject text] [--mode wake|queue|interrupt] [--requires-reply]
  nuntia broadcast --from <session> [--to @a,@b] [--project name] [--tag name] [--agent antigravity] [--all] [--exclude @x] --body <text> [--subject text] [--mode wake|queue|interrupt]
  nuntia spawn --from <session> [--agent antigravity|codex|claude|t3code] [--project name] [--workspace dir] [--alias name] [--title text] [--provider name] [--model name] [--effort none|minimal|low|medium|high|xhigh|ultra|max] [--permission-mode acceptEdits|auto|bypassPermissions|manual|dontAsk|plan] --prompt <text> [--requires-reply]
  nuntia reply --from <session> --msg <msg_id> --body <text>
  nuntia sync-codex [--limit 30] [--hours 168]
  nuntia sync-claude [--limit 30] [--hours 168]
  nuntia sync-t3code [--limit 60]
  nuntia inbox --session <id> [--all]
  nuntia get <msg_id>
  nuntia thread <thread_id>
  nuntia ack <msg_id> [--note text]
  nuntia flush [--agent antigravity]
  nuntia watch-dispatch [--agent antigravity] [--interval 400]
  nuntia aliases agent-scoped [on [--force]|off|status]
  nuntia install <claude|codex|antigravity|t3code|all> [--force]   (--force: t3code only, write into panel-managed profiles)
  nuntia uninstall <claude|codex|antigravity|t3code|all>
  nuntia doctor

Addresses: @<agent>:<project>/<alias> (e.g. @claude:Nuntia/Nuntia-Lead; agy/t3 shorthands accepted).
"aliases agent-scoped on" lets different agents share an alias in one project. Turn it on only after
every host (Claude, Antigravity, Codex, T3 Code) runs this version; older builds would silently rename
or misroute same-named peers. "on" checks the Claude, Codex and Antigravity copies first;
T3 Code copies are not checked, and neither are processes still running old code: restart every
host (and its MCP server / dispatcher) after reinstalling. Addresses in the new format are emitted by
upgraded hosts regardless of this gate, so upgrade all hosts together.
`);
}

const INSTALL_HOSTS = ["antigravity", "codex", "claude", "t3code"] as const;

/**
 * `nuntia install|uninstall <host>`：调用包里的 scripts/(un)install-<host>.mjs，
 * 和仓库里的 `npm run install:<host>` 走同一份脚本，只是不先 build（npm 包里 dist 已经是建好的）。
 * 返回进程退出码。
 */
function runHostInstaller(action: "install" | "uninstall", hostArg: string | undefined, extraArgs: string[] = []): number {
  const host = (hostArg ?? "").trim().toLowerCase().replace(/^agy$/, "antigravity").replace(/^t3$/, "t3code");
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

async function main(): Promise<void> {
  const { command, positionals, flags } = parseArgs(process.argv.slice(2));

  if (command === "help" || command === "--help" || command === "-h") {
    printHelp();
    return;
  }

  if (command === "install" || command === "uninstall") {
    // parseArgs 会把 `--force t3code` 里的 t3code 当成 --force 的值，这里还原成 host
    let host = positionals[0];
    let force = flags.force === true || flags.force === "true";
    if (typeof flags.force === "string" && flags.force !== "true" && flags.force !== "false") {
      if (!host) host = flags.force;
      force = true;
    }
    process.exitCode = runHostInstaller(command, host, force ? ["--force"] : []);
    return;
  }

  if (command === "doctor") {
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

    const t3Home = resolveT3Home();
    const t3Cmd = resolveT3Cmd();
    const t3State = discoverT3CodeState({ limit: 60 });
    const t3AgyRoot = path.join(t3Home, "userdata", "providers", "antigravity");
    const t3IsolatedProfiles = fs.existsSync(t3AgyRoot)
      ? fs
          .readdirSync(t3AgyRoot, { withFileTypes: true })
          .filter((e) => e.isDirectory())
          .map((e) => {
            const profileDir = path.join(t3AgyRoot, e.name);
            const cfgDir = path.join(profileDir, "config");
            const pluginsDir = path.join(cfgDir, "plugins");
            const nuntiaPluginDir = path.join(pluginsDir, "nuntia");
            const manifestPath = path.join(profileDir, ".t3-extensions-manifest.json");
            const managedByPanel = fs.existsSync(manifestPath);
            let panelNuntiaView: string | null = null;
            if (managedByPanel) {
              try {
                const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
                  pluginViews?: Record<string, { kind?: string }>;
                };
                panelNuntiaView = manifest?.pluginViews?.nuntia?.kind ?? null;
              } catch {
                panelNuntiaView = null;
              }
            }
            const installed = fs.existsSync(path.join(nuntiaPluginDir, "plugin.json"));
            const isSymlink =
              (fs.existsSync(pluginsDir) && fs.lstatSync(pluginsDir).isSymbolicLink()) ||
              (fs.existsSync(nuntiaPluginDir) &&
                fs.lstatSync(nuntiaPluginDir).isSymbolicLink());
            return {
              profile: e.name.slice(0, 12),
              nuntia_plugin_installed: installed,
              managed_by_t3_panel: managedByPanel,
              t3_panel_nuntia_view:
                panelNuntiaView ??
                (installed
                  ? isSymlink
                    ? "junction"
                    : "unmanaged-legacy-copy"
                  : "not-mounted"),
              is_symlink: isSymlink,
            };
          })
      : [];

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
            dispatcher_alive: isDispatcherAlive("antigravity"),
            dispatcher_heartbeat: readDispatcherHeartbeat("antigravity"),
            isolated_antigravity_env: isIsolatedAntigravityEnv(),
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
            shadow_home_detected: isT3ShadowCodexHome(process.env.CODEX_HOME),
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
          t3code: {
            home: t3Home,
            cli: t3Cmd.command,
            cli_exists: t3Cmd.exists,
            statev2_db_exists: fs.existsSync(path.join(t3Home, "userdata", "statev2.sqlite")),
            projects_count: t3State.projects.length,
            active_threads_count: t3State.threads.length,
            provider_bindings_count: t3State.bindings.length,
            isolated_antigravity_profiles: t3IsolatedProfiles,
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

    if (command === "peers") {
      const agentFilter =
        typeof flags.agent === "string" ? (flags.agent as AgentKind) : undefined;
      if (!agentFilter || agentFilter === "codex") {
        relay.syncCodexPeers({ limit: 30, maxAgeHours: 168 });
      }
      if (!agentFilter || agentFilter === "claude") {
        relay.syncClaudePeers({ limit: 30, maxAgeHours: 168 });
      }
      if (!agentFilter || agentFilter === "t3code") {
        relay.syncT3CodePeers({ limit: 60 });
      }
      const peers = relay.store.listPeers({
        agent_kind: agentFilter,
        project: typeof flags.project === "string" ? flags.project : undefined,
        query: typeof flags.query === "string" ? flags.query : undefined,
        include_hosted: Boolean(flags["include-hosted"]),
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

    if (command === "sync-t3code") {
      const limit = Number(typeof flags.limit === "string" ? flags.limit : 60) || 60;
      const res = relay.syncT3CodePeers({ limit });
      console.log(
        JSON.stringify(
          {
            projects_count: res.projects.length,
            threads_count: res.peers.length,
            bindings_count: res.bindings_count,
            projects: res.projects,
            peers: res.peers,
          },
          null,
          2,
        ),
      );
      return;
    }

    if (command === "projects") {
      if (flags.sync) {
        await relay.syncAntigravityProjects();
        relay.syncCodexPeers({ limit: 40, maxAgeHours: 336 });
        relay.syncClaudePeers({ limit: 40, maxAgeHours: 336 });
        relay.syncT3CodePeers({ limit: 60 });
      }
      const projects = relay.store.listProjects(
        typeof flags.agent === "string" ? (flags.agent as AgentKind) : undefined,
      );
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
        provider: typeof flags.provider === "string" ? flags.provider : undefined,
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
          (process.env.T3CODE_THREAD_ID
            ? `t3code:${process.env.T3CODE_THREAD_ID}`
            : "") ||
          process.env.CODEX_THREAD_ID ||
          process.env.ANTIGRAVITY_CONVERSATION_ID ||
          "",
      );
      if (!session) throw new Error("Missing --session <id>");
      const explicitAgent =
        typeof flags.agent === "string" ? (flags.agent as AgentKind) : undefined;
      relay.syncT3CodePeers();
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
        delivery_mode: (typeof flags.mode === "string" ? flags.mode : "wake") as DeliveryMode,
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
        delivery_mode: (typeof flags.mode === "string" ? flags.mode : "wake") as DeliveryMode,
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
        delivery_mode: (typeof flags.mode === "string" ? flags.mode : "wake") as DeliveryMode,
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
      if (agent === "antigravity" && isIsolatedAntigravityEnv()) {
        console.log(
          "[nuntia-dispatcher] detected T3-isolated Antigravity profile; exiting so only the host Antigravity sidecar dispatches.",
        );
        return;
      }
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
