import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  formatFullEnvelope,
  formatPushTitle,
  formatSpawnPromptFull,
  formatSpawnPromptWindowsBatchSafe,
  formatWindowsBatchSafeNotice,
} from "../core/envelope.js";
import { buildCleanChildEnv } from "../core/paths.js";
import { assertSafeId, assertSafeModel, parseWindowsShim } from "../core/validate.js";
import type {
  AgentAdapter,
  Message,
  Peer,
  PushResult,
  SpawnAdapterResult,
} from "../core/types.js";

const execFileAsync = promisify(execFile);

export interface AntigravityAdapterOptions {
  agentApiCmd?: string;
  timeoutMs?: number;
}

export interface AgentApiInvocation {
  /** 入口是 .bat/.cmd。注意：即使能直调 exe（direct 有值），发出去的内容仍按 .bat 的简短通知。 */
  isWindowsBat: boolean;
  command: string;
  prefixArgs: string[];
  exists: boolean;
  /** .bat 外壳解析成功时才有：直接调用里面的 exe，不经 cmd.exe。 */
  direct?: { command: string; prefixArgs: string[]; env: Record<string, string> };
}

/** .bat 能解析就带上 direct，解析不了保持原样（走 cmd.exe 兜底）。 */
function withDirect(inv: AgentApiInvocation, env: NodeJS.ProcessEnv): AgentApiInvocation {
  if (!inv.isWindowsBat || !inv.exists || !path.isAbsolute(inv.command)) return inv;
  const shim = parseWindowsShim(inv.command, { env, platform: "win32" });
  if (!shim) return inv;
  return {
    ...inv,
    direct: { command: shim.command, prefixArgs: shim.prefixArgs, env: shim.env },
  };
}

/** 一次调用的执行计划：直调 exe，或经 cmd.exe 兜底（此时参数必须过严格校验）。 */
function planExec(
  inv: AgentApiInvocation,
  args: string[],
  extraEnv?: Record<string, string | undefined>,
): { file: string; args: string[]; env: NodeJS.ProcessEnv } {
  if (inv.isWindowsBat && inv.direct) {
    return {
      file: inv.direct.command,
      args: [...inv.direct.prefixArgs, ...inv.prefixArgs, ...args],
      env: buildCleanChildEnv({ ...extraEnv, ...inv.direct.env }),
    };
  }
  if (inv.isWindowsBat) {
    return {
      file: "cmd.exe",
      args: ["/d", "/c", inv.command, ...inv.prefixArgs, ...args],
      env: buildCleanChildEnv(extraEnv),
    };
  }
  return {
    file: inv.command,
    args: [...inv.prefixArgs, ...args],
    env: buildCleanChildEnv(extraEnv),
  };
}

/** 只有经 cmd.exe 时才需要按 cmd 的严格规则校验（不允许 %）。 */
function viaCmd(inv: AgentApiInvocation): boolean {
  return inv.isWindowsBat && !inv.direct;
}

export function resolveAgentApiCommand(
  overrideCmd?: string,
  options?: {
    platform?: NodeJS.Platform;
    homeDir?: string;
    env?: NodeJS.ProcessEnv;
    existsSync?: (p: string) => boolean;
  },
): AgentApiInvocation {
  const platform = options?.platform ?? process.platform;
  const homeDir = options?.homeDir ?? os.homedir();
  const env = options?.env ?? process.env;
  const existsSync = options?.existsSync ?? fs.existsSync;

  const inspectExeEnv = (): AgentApiInvocation | null => {
    const exe = env.ANTIGRAVITY_AGENTAPI_EXE?.trim();
    if (!exe || !existsSync(exe)) return null;
    const base = path.basename(exe).toLowerCase();
    return {
      isWindowsBat: false,
      command: exe,
      prefixArgs: base.includes("language_server") ? ["agentapi"] : [],
      exists: true,
    };
  };

  if (overrideCmd?.trim()) {
    const cmd = overrideCmd.trim();
    const base = path.basename(cmd).toLowerCase();
    return withDirect(
      {
        isWindowsBat: platform === "win32" && /\.(bat|cmd)$/i.test(cmd),
        command: cmd,
        prefixArgs: base.includes("language_server") ? ["agentapi"] : [],
        exists: existsSync(cmd) || !path.isAbsolute(cmd),
      },
      env,
    );
  }

  if (platform === "win32") {
    const defaultBat = path.join(homeDir, ".gemini", "antigravity", "bin", "agentapi.bat");
    if (existsSync(defaultBat)) {
      return withDirect(
        { isWindowsBat: true, command: defaultBat, prefixArgs: [], exists: true },
        env,
      );
    }
    const exeFallback = inspectExeEnv();
    if (exeFallback) return exeFallback;
    return { isWindowsBat: true, command: "agentapi", prefixArgs: [], exists: false };
  }

  // macOS & Linux: check Antigravity's standard bin wrappers first, then ANTIGRAVITY_AGENTAPI_EXE, then PATH
  const unixCandidates = [
    path.join(homeDir, ".gemini", "antigravity", "bin", "agentapi"),
    path.join(homeDir, ".gemini", "antigravity-cli", "bin", "agentapi"),
  ];
  for (const candidate of unixCandidates) {
    if (existsSync(candidate)) {
      return { isWindowsBat: false, command: candidate, prefixArgs: [], exists: true };
    }
  }

  const exeFallback = inspectExeEnv();
  if (exeFallback) return exeFallback;

  return { isWindowsBat: false, command: "agentapi", prefixArgs: [], exists: false };
}

export function isIsolatedAntigravityEnv(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (env.T3CODE_THREAD_ID?.trim()) return true;
  if (env.T3CODE_PROVIDER_ISOLATION?.trim()) return true;

  const pathCandidates = [
    env.ANTIGRAVITY_APP_DATA_DIR,
    env.GEMINI_HOME,
    env.GEMINI_CLI_HOME,
    env.ANTIGRAVITY_HOME,
  ];
  for (const candidate of pathCandidates) {
    if (!candidate) continue;
    const normalized = candidate.replace(/\\/g, "/").toLowerCase();
    if (
      normalized.includes("/providers/antigravity/") ||
      normalized.includes("/antigravity-acp") ||
      normalized.includes("/.t3/")
    ) {
      return true;
    }
  }
  return false;
}

export class AntigravityAdapter implements AgentAdapter {
  readonly kind = "antigravity" as const;
  private readonly overrideCmd?: string;
  private readonly timeoutMs: number;

  constructor(options?: AntigravityAdapterOptions) {
    this.overrideCmd = options?.agentApiCmd;
    this.timeoutMs = options?.timeoutMs ?? 20_000;
  }

  canPush(peer: Peer): boolean {
    if (peer.agent_kind !== "antigravity") return false;
    if (peer.native_id.trim().length === 0) return false;
    if (this.overrideCmd) return true;
    // Never push directly to an isolated T3 Code Antigravity ACP Language Server:
    // its ANTIGRAVITY_LS_ADDRESS only knows T3-private sessions, so main Antigravity
    // conversations would be silently swallowed instead of queued for the host sidecar.
    if (isIsolatedAntigravityEnv()) return false;
    // agentapi requires ANTIGRAVITY_LS_ADDRESS to reach the Antigravity Language Server.
    // When unavailable (e.g., inside an isolated MCP server process), return false so
    // the relay leaves the message cleanly queued for the sidecar dispatcher or CLI flush.
    return Boolean(process.env.ANTIGRAVITY_LS_ADDRESS);
  }

  async push(
    peer: Peer,
    message: Message,
    fromPeer: Peer | null,
  ): Promise<PushResult> {
    const inv = resolveAgentApiCommand(this.overrideCmd);
    const title = formatPushTitle(message, fromPeer);

    // 执行前校验 native_id（数据库是多进程共用的，不能只靠注册时校验）
    try {
      assertSafeId(peer.native_id, { forCmd: viaCmd(inv), label: "native_id" });
    } catch (err) {
      return {
        ok: false,
        channel: inv.isWindowsBat
          ? "antigravity:agentapi(win-bat)"
          : "antigravity:agentapi",
        error: err instanceof Error ? err.message : String(err),
      };
    }

    try {
      if (!inv.isWindowsBat) {
        const content = formatFullEnvelope(message, fromPeer, peer);
        const plan = planExec(inv, [
          "send-message",
          `--title=${title}`,
          peer.native_id,
          content,
        ]);
        const { stdout, stderr } = await execFileAsync(plan.file, plan.args, {
          env: plan.env,
          timeout: this.timeoutMs,
          windowsHide: true,
          maxBuffer: 4 * 1024 * 1024,
        });
        return {
          ok: true,
          channel: "antigravity:agentapi",
          detail: (stdout || stderr || "sent").trim().slice(0, 500),
        };
      }

      // Windows .bat 入口：无论直调 exe 还是退回 cmd.exe，都保持发单行简短通知，
      // 接收端行为不变；接收方再用 nuntia_get_message(msg_id) 取完整原文。
      const safeContent = formatWindowsBatchSafeNotice(message, fromPeer);
      const plan = planExec(inv, [
        "send-message",
        `--title=${title}`,
        peer.native_id,
        safeContent,
      ]);
      const { stdout, stderr } = await execFileAsync(plan.file, plan.args, {
        env: plan.env,
        timeout: this.timeoutMs,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
      });
      return {
        ok: true,
        channel: "antigravity:agentapi(win-bat)",
        detail: (stdout || stderr || "sent").trim().slice(0, 500),
      };
    } catch (err) {
      const e = err as {
        message?: string;
        stderr?: string;
        stdout?: string;
      };
      const detail = [e.stderr, e.stdout, e.message]
        .filter((s) => typeof s === "string" && s.trim().length > 0)
        .join(" | ")
        .trim()
        .slice(0, 800);
      return {
        ok: false,
        channel: inv.isWindowsBat
          ? "antigravity:agentapi(win-bat)"
          : "antigravity:agentapi",
        error: detail || "Unknown agentapi send-message error",
      };
    }
  }

  canSpawn(): boolean {
    if (this.overrideCmd) return true;
    if (isIsolatedAntigravityEnv()) return false;
    return Boolean(process.env.ANTIGRAVITY_LS_ADDRESS);
  }

  async spawn(params: {
    native_project_id: string;
    title?: string | null;
    model?: string | null;
    message: Message;
    fromPeer: Peer | null;
    project_name: string;
    alias?: string | null;
  }): Promise<SpawnAdapterResult> {
    const inv = resolveAgentApiCommand(this.overrideCmd);
    const args: string[] = ["new-conversation"];
    const spawnChannel = inv.isWindowsBat
      ? "antigravity:agentapi-spawn(win-bat)"
      : "antigravity:agentapi-spawn";

    // 执行前校验项目 id 和 model
    try {
      assertSafeId(params.native_project_id, {
        forCmd: viaCmd(inv),
        label: "native_project_id",
      });
      if (params.model && params.model.trim().length > 0) {
        assertSafeModel(params.model.trim());
      }
    } catch (err) {
      return {
        ok: false,
        channel: spawnChannel,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    if (params.model && params.model.trim().length > 0) {
      args.push(`--model=${params.model.trim()}`);
    }
    const cleanTitle = (params.title?.trim() || params.message.subject || "")
      .replace(/[\r\n\t%^&|<>!"`]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 80);
    if (cleanTitle) {
      args.push(`--title=${cleanTitle}`);
    }

    const promptText = inv.isWindowsBat
      ? formatSpawnPromptWindowsBatchSafe({
          message: params.message,
          fromPeer: params.fromPeer,
          projectName: params.project_name,
          alias: params.alias,
        })
      : formatSpawnPromptFull({
          agentKind: "antigravity",
          message: params.message,
          fromPeer: params.fromPeer,
          projectName: params.project_name,
          alias: params.alias,
        });

    args.push(promptText);

    const plan = planExec(inv, args, {
      ANTIGRAVITY_PROJECT_ID: params.native_project_id,
    });

    try {
      const { stdout, stderr } = await execFileAsync(plan.file, plan.args, {
        env: plan.env,
        timeout: this.timeoutMs,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
      });

      const parsed = JSON.parse(stdout) as {
        response?: { newConversation?: { conversationId?: string } };
      };
      const conversationId = parsed?.response?.newConversation?.conversationId?.trim();
      if (!conversationId) {
        return {
          ok: false,
          channel: inv.isWindowsBat
            ? "antigravity:agentapi-spawn(win-bat)"
            : "antigravity:agentapi-spawn",
          error: `agentapi new-conversation returned no conversationId: ${(stdout || stderr).slice(0, 400)}`,
        };
      }

      return {
        ok: true,
        native_id: conversationId,
        channel: inv.isWindowsBat
          ? "antigravity:agentapi-spawn(win-bat)"
          : "antigravity:agentapi-spawn",
        detail: `Spawned conversation ${conversationId} in projectId=${params.native_project_id}`,
      };
    } catch (err) {
      const e = err as { message?: string; stderr?: string; stdout?: string };
      const detail = [e.stderr, e.stdout, e.message]
        .filter((s) => typeof s === "string" && s.trim().length > 0)
        .join(" | ")
        .trim()
        .slice(0, 800);
      return {
        ok: false,
        channel: inv.isWindowsBat
          ? "antigravity:agentapi-spawn(win-bat)"
          : "antigravity:agentapi-spawn",
        error: detail || "Unknown agentapi new-conversation error",
      };
    }
  }

  async inspectPeer(nativeId: string): Promise<Record<string, unknown> | null> {
    if (!this.overrideCmd && isIsolatedAntigravityEnv()) {
      return null;
    }
    const inv = resolveAgentApiCommand(this.overrideCmd);
    try {
      assertSafeId(nativeId, { forCmd: viaCmd(inv), label: "native_id" });
      const plan = planExec(inv, ["get-conversation-metadata", nativeId]);
      const result = await execFileAsync(plan.file, plan.args, {
        env: plan.env,
        timeout: this.timeoutMs,
        windowsHide: true,
      });
      return JSON.parse(result.stdout) as Record<string, unknown>;
    } catch {
      return null;
    }
  }

  static extractProjectInfo(meta: Record<string, unknown> | null): {
    projectId: string | null;
    workspacePath: string | null;
  } {
    const inner = (
      meta as {
        response?: {
          conversationMetadata?: {
            metadata?: {
              projectId?: string;
              workspaces?: Array<{ workspaceFolderAbsoluteUri?: string }>;
            };
          };
        };
      } | null
    )?.response?.conversationMetadata?.metadata;

    const projectId = inner?.projectId?.trim() || null;
    const rawUri = inner?.workspaces?.[0]?.workspaceFolderAbsoluteUri?.trim();
    let workspacePath: string | null = null;
    if (rawUri) {
      try {
        workspacePath = decodeURIComponent(
          rawUri
            .replace(/^file:\/\/localhost\//, "/")
            .replace(/^file:\/\/\/([a-zA-Z]:)/, "$1")
            .replace(/^file:\/\//, ""),
        );
      } catch {
        workspacePath = rawUri;
      }
    }
    return { projectId, workspacePath };
  }
}
