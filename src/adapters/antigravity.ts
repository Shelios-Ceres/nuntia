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
  isWindowsBat: boolean;
  command: string;
  prefixArgs: string[];
  exists: boolean;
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
    return {
      isWindowsBat: platform === "win32" && /\.(bat|cmd)$/i.test(cmd),
      command: cmd,
      prefixArgs: base.includes("language_server") ? ["agentapi"] : [],
      exists: existsSync(cmd) || !path.isAbsolute(cmd),
    };
  }

  if (platform === "win32") {
    const defaultBat = path.join(homeDir, ".gemini", "antigravity", "bin", "agentapi.bat");
    if (existsSync(defaultBat)) {
      return { isWindowsBat: true, command: defaultBat, prefixArgs: [], exists: true };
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

    try {
      if (!inv.isWindowsBat) {
        const content = formatFullEnvelope(message, fromPeer, peer);
        const { stdout, stderr } = await execFileAsync(
          inv.command,
          [...inv.prefixArgs, "send-message", `--title=${title}`, peer.native_id, content],
          {
            env: buildCleanChildEnv(),
            timeout: this.timeoutMs,
            windowsHide: true,
            maxBuffer: 4 * 1024 * 1024,
          },
        );
        return {
          ok: true,
          channel: "antigravity:agentapi",
          detail: (stdout || stderr || "sent").trim().slice(0, 500),
        };
      }

      // Windows .bat invocation via cmd.exe: use cmd-safe single-line dispatch notice
      // so cmd.exe never mangles newlines or metacharacters; receiver fetches 100%
      // lossless verbatim payload via nuntia_get_message(msg_id).
      const safeContent = formatWindowsBatchSafeNotice(message, fromPeer);
      const { stdout, stderr } = await execFileAsync(
        "cmd.exe",
        [
          "/d",
          "/c",
          inv.command,
          ...inv.prefixArgs,
          "send-message",
          `--title=${title}`,
          peer.native_id,
          safeContent,
        ],
        {
          env: buildCleanChildEnv(),
          timeout: this.timeoutMs,
          windowsHide: true,
          maxBuffer: 4 * 1024 * 1024,
        },
      );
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

    const childEnv = buildCleanChildEnv({
      ANTIGRAVITY_PROJECT_ID: params.native_project_id,
    });

    try {
      const { stdout, stderr } = inv.isWindowsBat
        ? await execFileAsync(
            "cmd.exe",
            ["/d", "/c", inv.command, ...inv.prefixArgs, ...args],
            {
              env: childEnv,
              timeout: this.timeoutMs,
              windowsHide: true,
              maxBuffer: 4 * 1024 * 1024,
            },
          )
        : await execFileAsync(inv.command, [...inv.prefixArgs, ...args], {
            env: childEnv,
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
      const result = inv.isWindowsBat
        ? await execFileAsync(
            "cmd.exe",
            ["/d", "/c", inv.command, ...inv.prefixArgs, "get-conversation-metadata", nativeId],
            { env: buildCleanChildEnv(), timeout: this.timeoutMs, windowsHide: true },
          )
        : await execFileAsync(
            inv.command,
            [...inv.prefixArgs, "get-conversation-metadata", nativeId],
            { env: buildCleanChildEnv(), timeout: this.timeoutMs, windowsHide: true },
          );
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
