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
import { buildCleanChildEnv, resolveCmdExe, resolveExecutableOnPath } from "../core/paths.js";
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
  // 命令行参数不能带 NUL（execFile 会直接报错）：标题、通知、信封里的 NUL 一律换成 U+FFFD。
  // 这只影响推给宿主的这份副本，库里的原文不变，接收方用 nuntia_get_message 拿到的仍是原样。
  args = args.map((a) => a.replaceAll("\0", "\uFFFD"));
  if (inv.isWindowsBat && inv.direct) {
    return {
      file: inv.direct.command,
      args: [...inv.direct.prefixArgs, ...inv.prefixArgs, ...args],
      env: buildCleanChildEnv({ ...extraEnv, ...inv.direct.env }),
    };
  }
  if (inv.isWindowsBat) {
    return {
      file: resolveCmdExe(),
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

/**
 * 直接运行 exe（不经 cmd.exe）时，完整信封作为一个参数传过去的长度上限（字符）。
 * Windows 整条命令行最多约 32767 个字符，留出余量；超过就退回单行通知，接收方再用 nuntia_get_message 取全文。
 */
export const MAX_DIRECT_FULL_ENVELOPE_CHARS = 12_000;

/** 这次调用能不能直接带完整内容：不在 Windows .bat 上，或者 .bat 已经被解析成直接运行 exe、且内容不太长。 */
function canSendFull(inv: AgentApiInvocation, text: string): boolean {
  if (!inv.isWindowsBat) return true;
  return !viaCmd(inv) && text.length <= MAX_DIRECT_FULL_ENVELOPE_CHARS;
}

/** Antigravity 的本机数据目录（对话、annotations 等）：<NUNTIA_GEMINI_HOME 或 ~/.gemini>/antigravity。 */
export function resolveAntigravityDataDir(env: NodeJS.ProcessEnv = process.env): string {
  // 只给“读归档状态”用的覆盖（测试把它指到不存在的目录，就不会去读真实的 agy 数据）
  if (env.NUNTIA_ANTIGRAVITY_DATA_DIR?.trim()) return path.resolve(env.NUNTIA_ANTIGRAVITY_DATA_DIR.trim());
  const gemini = env.NUNTIA_GEMINI_HOME?.trim() ? path.resolve(env.NUNTIA_GEMINI_HOME.trim()) : path.join(os.homedir(), ".gemini");
  return path.join(gemini, "antigravity");
}

export type AntigravityConversationState = "active" | "archived" | "gone";

/**
 * 只读地判断一个 Antigravity 对话现在的状态：
 * - conversations/<id>.db 不在 → gone；
 * - annotations/<id>.pbtxt 里有字面上的 `archived:true` → archived；
 * - 其他 → active。
 * 数据目录不在、id 不像对话 id、读文件出错时返回 null（未知），调用方一律当作没归档、什么都不改。
 * annotations 的格式没有公开文档，所以只认 `archived:true` 这一个字面值。
 */
export function readAntigravityConversationState(
  nativeId: string,
  dataDir: string = resolveAntigravityDataDir(),
): AntigravityConversationState | null {
  if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/.test(nativeId)) return null;
  try {
    const convDir = path.join(dataDir, "conversations");
    if (!fs.statSync(convDir).isDirectory()) return null;
    if (!fs.existsSync(path.join(convDir, `${nativeId}.db`))) return "gone";
    const ann = path.join(dataDir, "annotations", `${nativeId}.pbtxt`);
    if (!fs.existsSync(ann)) return "active";
    const text = fs.readFileSync(ann, "utf8");
    return isTopLevelArchived(text) ? "archived" : "active";
  } catch {
    return null;
  }
}

/**
 * pbtxt 里有没有顶层的 `archived:true`：先去掉引号里的字符串（标题可能含这几个字），
 * 再去掉 {...} 嵌套块，只看顶层字段。
 */
export function isTopLevelArchived(text: string): boolean {
  let s = text.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '""');
  for (let i = 0; i < 20 && /\{[^{}]*\}/.test(s); i++) s = s.replace(/\{[^{}]*\}/g, "{}");
  if (/[{}]/.test(s.replace(/\{\}/g, ""))) return false; // 括号不配对：读不懂，当作没归档
  return /(^|\s)archived:\s*true(?![A-Za-z0-9_])/.test(s);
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
  const pathApi = platform === "win32" ? path.win32 : path.posix;

  const inspectExeEnv = (): AgentApiInvocation | null => {
    const exe = env.ANTIGRAVITY_AGENTAPI_EXE?.trim();
    if (!exe || !pathApi.isAbsolute(exe) || !existsSync(exe)) return null;
    const base = path.basename(exe).toLowerCase();
    return {
      isWindowsBat: false,
      command: exe,
      prefixArgs: base.includes("language_server") ? ["agentapi"] : [],
      exists: true,
    };
  };

  if (overrideCmd?.trim()) {
    const raw = overrideCmd.trim();
    // 绝对路径直接用；裸名只沿 PATH 里的绝对目录解析；带目录的相对路径不接受
    const cmd = pathApi.isAbsolute(raw)
      ? raw
      : (resolveExecutableOnPath(raw, { platform, env, existsSync }) ?? raw);
    const resolved = pathApi.isAbsolute(cmd);
    const base = path.basename(cmd).toLowerCase();
    return withDirect(
      {
        isWindowsBat: platform === "win32" && /\.(bat|cmd)$/i.test(cmd),
        command: cmd,
        prefixArgs: base.includes("language_server") ? ["agentapi"] : [],
        exists: resolved && existsSync(cmd),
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
    const onPath = resolveExecutableOnPath("agentapi", { platform, env, existsSync });
    if (onPath) {
      return withDirect(
        {
          isWindowsBat: /\.(bat|cmd)$/i.test(onPath),
          command: onPath,
          prefixArgs: [],
          exists: true,
        },
        env,
      );
    }
    // 找不到：exists=false，调用方必须拒绝执行（不能把裸名交给系统去搜当前目录）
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

  const onPath = resolveExecutableOnPath("agentapi", { platform, env, existsSync });
  if (onPath) {
    return { isWindowsBat: false, command: onPath, prefixArgs: [], exists: true };
  }
  return { isWindowsBat: false, command: "agentapi", prefixArgs: [], exists: false };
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
    // 找不到 agentapi 的绝对路径就不推送（不退回裸命令名）
    if (!resolveAgentApiCommand(this.overrideCmd).exists) return false;
    if (this.overrideCmd) return true;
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

    if (!inv.exists) {
      return {
        ok: false,
        channel: "antigravity:unavailable",
        error: "agentapi not found: no absolute path via override, Antigravity bin dir, ANTIGRAVITY_AGENTAPI_EXE or PATH (relative PATH entries are ignored).",
      };
    }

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
      const fullContent = formatFullEnvelope(message, fromPeer, peer);
      if (canSendFull(inv, fullContent)) {
        const content = fullContent;
        const plan = planExec(inv, [
          "send-message",
          `--title=${title}`,
          peer.native_id,
          content,
        ]);
        const { stdout, stderr } = await execFileAsync(plan.file, plan.args, {
          cwd: os.homedir(),
          env: plan.env,
          timeout: this.timeoutMs,
          windowsHide: true,
          maxBuffer: 4 * 1024 * 1024,
        });
        return {
          ok: true,
          channel: inv.isWindowsBat ? "antigravity:agentapi(direct-exe)" : "antigravity:agentapi",
          detail: (stdout || stderr || "sent").trim().slice(0, 500),
        };
      }

      // Windows .bat 入口，经 cmd.exe 兜底，或者内容太长：发单行简短通知，
      // 接收方再用 nuntia_get_message(msg_id) 取完整原文。
      const safeContent = formatWindowsBatchSafeNotice(message, fromPeer);
      const plan = planExec(inv, [
        "send-message",
        `--title=${title}`,
        peer.native_id,
        safeContent,
      ]);
      const { stdout, stderr } = await execFileAsync(plan.file, plan.args, {
        cwd: os.homedir(),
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
    if (!resolveAgentApiCommand(this.overrideCmd).exists) return false;
    if (this.overrideCmd) return true;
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
    if (!inv.exists) {
      return {
        ok: false,
        channel: "antigravity:agentapi-spawn",
        error: "agentapi not found: no absolute path via override, Antigravity bin dir, ANTIGRAVITY_AGENTAPI_EXE or PATH (relative PATH entries are ignored).",
      };
    }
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

    const fullPrompt = formatSpawnPromptFull({
      agentKind: "antigravity",
      message: params.message,
      fromPeer: params.fromPeer,
      projectName: params.project_name,
      alias: params.alias,
    });
    const promptText = canSendFull(inv, fullPrompt)
      ? fullPrompt
      : formatSpawnPromptWindowsBatchSafe({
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
        cwd: os.homedir(),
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
    const inv = resolveAgentApiCommand(this.overrideCmd);
    if (!inv.exists) return null;
    try {
      assertSafeId(nativeId, { forCmd: viaCmd(inv), label: "native_id" });
      const plan = planExec(inv, ["get-conversation-metadata", nativeId]);
      const result = await execFileAsync(plan.file, plan.args, {
        cwd: os.homedir(),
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
