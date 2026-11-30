import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  formatFullEnvelope,
  formatSpawnPromptFull,
} from "../core/envelope.js";
import { appendHeadlessResumeAudit, headlessResumeDeferred, headlessResumeSkipped } from "../core/audit.js";
import { loadNuntiaConfig, resumeWorkspaceProblem } from "../core/config.js";
import {
  buildCleanChildEnv,
  ensureNuntiaDirs,
  PRIVATE_DIR_MODE,
  PRIVATE_FILE_MODE,
  resolveCmdExe,
  resolveExecutableOnPath,
  isRemoteOrDevicePath,
  safeChildCwd,
} from "../core/paths.js";
import {
  CLAUDE_EFFORTS,
  CLAUDE_PERMISSION_MODES,
  isClaudeEffort,
  isClaudePermissionMode,
  type AgentAdapter,
  type ClaudePermissionMode,
  type Message,
  type Peer,
  type PushResult,
  type ReasoningEffort,
  type SpawnAdapterResult,
} from "../core/types.js";
import {
  assertSafeId,
  assertSafeModel,
  parseWindowsShim,
  sanitizeForCmdArg,
  sanitizeLogSegment,
  type WindowsShim,
} from "../core/validate.js";
import { cleanWindowsExtendedPath } from "./codex.js";

const UUID_JSONL_RE =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
const HEAD_READ_BYTES = 32 * 1024;
const TAIL_READ_BYTES = 24 * 1024;

export interface ClaudeAdapterOptions {
  claudeBin?: string;
  claudeConfigDir?: string;
  spawnStartTimeoutMs?: number;
  defaultPermissionMode?: ClaudePermissionMode;
  isPidAlive?: (pid: number) => boolean;
}

export interface LiveClaudeSession {
  pid: number;
  sessionId: string;
  cwd: string | null;
  startedAt: number | null;
  updatedAt: number | null;
  status: "idle" | "busy";
  kind: string | null;
  entrypoint: string | null;
  name: string | null;
  version: string | null;
}

export interface DiscoveredClaudeSession {
  id: string;
  name: string | null;
  title: string | null;
  first_user_message: string | null;
  cwd: string | null;
  model: string | null;
  updated_at_iso: string;
  updated_at_ms: number;
  is_live: boolean;
  live_pid: number | null;
  live_status: "idle" | "busy" | null;
  entrypoint: string | null;
  kind: string | null;
}

export function resolveClaudeConfigDir(
  overrideDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (overrideDir?.trim()) return path.resolve(overrideDir.trim());
  const envDir = env.CLAUDE_CONFIG_DIR?.trim();
  if (envDir) return path.resolve(envDir);
  return path.join(os.homedir(), ".claude");
}

export function resolveClaudeJsonPath(
  overrideConfigDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (overrideConfigDir?.trim()) {
    return path.join(path.resolve(overrideConfigDir.trim()), ".claude.json");
  }
  const envDir = env.CLAUDE_CONFIG_DIR?.trim();
  if (envDir) {
    return path.join(path.resolve(envDir), ".claude.json");
  }
  return path.join(os.homedir(), ".claude.json");
}

export function resolveClaudeBin(
  overrideBin?: string,
  options?: {
    platform?: NodeJS.Platform;
    homeDir?: string;
    env?: NodeJS.ProcessEnv;
    existsSync?: (p: string) => boolean;
  },
): { command: string; exists: boolean } {
  const platform = options?.platform ?? process.platform;
  const homeDir = options?.homeDir ?? os.homedir();
  const env = options?.env ?? process.env;
  const existsSync = options?.existsSync ?? fs.existsSync;
  const pathApi = platform === "win32" ? path.win32 : path.posix;

  if (overrideBin?.trim()) {
    const raw = overrideBin.trim();
    // 绝对路径直接用；裸名只沿 PATH 里的绝对目录解析；带目录的相对路径不接受
    const cmd = pathApi.isAbsolute(raw)
      ? raw
      : (resolveExecutableOnPath(raw, { platform, env, existsSync }) ?? raw);
    return {
      command: cmd,
      exists: pathApi.isAbsolute(cmd) && existsSync(cmd),
    };
  }

  for (const envKey of ["CLAUDE_CLI_PATH", "CLAUDE_CODE_PATH"] as const) {
    const val = env[envKey]?.trim();
    if (val && pathApi.isAbsolute(val) && existsSync(val)) {
      return { command: val, exists: true };
    }
  }

  const fixedCandidates =
    platform === "win32"
      ? [path.win32.join(homeDir, ".local", "bin", "claude.exe")]
      : [
          path.posix.join(homeDir, ".local", "bin", "claude"),
          "/opt/homebrew/bin/claude",
          "/usr/local/bin/claude",
        ];

  for (const candidate of fixedCandidates) {
    if (existsSync(candidate)) {
      return { command: candidate, exists: true };
    }
  }

  // PATH 搜索：只接受绝对路径的 PATH 项（相对项如 "." 会让当前目录里的同名文件被选中）
  const onPath = resolveExecutableOnPath("claude", { platform, env, existsSync });
  if (onPath) return { command: onPath, exists: true };

  return { command: "claude", exists: false };
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as { code?: string })?.code;
    return code === "EPERM";
  }
}

/**
 * Read-only scan of `~/.claude/sessions/*.json` for live interactive / Desktop
 * / background Claude sessions. Explicitly skips `*.key` files and never
 * connects to private `messagingSocketPath` pipes.
 */
export function readLiveClaudeSessions(options?: {
  configDir?: string;
  isPidAlive?: (pid: number) => boolean;
}): LiveClaudeSession[] {
  const configDir = resolveClaudeConfigDir(options?.configDir);
  const sessionsDir = path.join(configDir, "sessions");
  if (!fs.existsSync(sessionsDir)) return [];

  const checkAlive = options?.isPidAlive ?? isProcessAlive;
  const live: LiveClaudeSession[] = [];

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(sessionsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    try {
      const raw = fs.readFileSync(path.join(sessionsDir, entry.name), "utf8");
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const sessionId =
        typeof parsed.sessionId === "string" ? parsed.sessionId.trim() : "";
      const pid = Number(parsed.pid);
      if (!sessionId || !Number.isInteger(pid) || pid <= 0) continue;
      if (!checkAlive(pid)) continue;

      const rawStatus =
        typeof parsed.status === "string" ? parsed.status.toLowerCase() : "idle";
      live.push({
        pid,
        sessionId,
        cwd: cleanWindowsExtendedPath(
          typeof parsed.cwd === "string" ? parsed.cwd : null,
        ),
        startedAt:
          typeof parsed.startedAt === "number" ? parsed.startedAt : null,
        updatedAt:
          typeof parsed.updatedAt === "number" ? parsed.updatedAt : null,
        status: rawStatus === "busy" || rawStatus === "active" ? "busy" : "idle",
        kind: typeof parsed.kind === "string" ? parsed.kind : null,
        entrypoint:
          typeof parsed.entrypoint === "string" ? parsed.entrypoint : null,
        name:
          typeof parsed.name === "string" && parsed.name.trim().length > 0
            ? parsed.name.trim()
            : null,
        version: typeof parsed.version === "string" ? parsed.version : null,
      });
    } catch {
      // Skip malformed or transient PID metadata files
    }
  }

  return live;
}

function readBoundedHeadAndTailLines(filePath: string, sizeBytes: number): string[] {
  const fd = fs.openSync(filePath, "r");
  try {
    if (sizeBytes <= HEAD_READ_BYTES + TAIL_READ_BYTES) {
      const buf = Buffer.allocUnsafe(sizeBytes);
      const read = fs.readSync(fd, buf, 0, sizeBytes, 0);
      return buf.subarray(0, read).toString("utf8").split(/\r?\n/);
    }

    const headBuf = Buffer.allocUnsafe(HEAD_READ_BYTES);
    const headRead = fs.readSync(fd, headBuf, 0, HEAD_READ_BYTES, 0);
    const headText = headBuf.subarray(0, headRead).toString("utf8");
    const lastHeadNl = headText.lastIndexOf("\n");
    const headLines = (
      lastHeadNl >= 0 ? headText.slice(0, lastHeadNl) : headText
    ).split(/\r?\n/);

    const tailPos = Math.max(0, sizeBytes - TAIL_READ_BYTES);
    const tailBuf = Buffer.allocUnsafe(TAIL_READ_BYTES);
    const tailRead = fs.readSync(fd, tailBuf, 0, TAIL_READ_BYTES, tailPos);
    const tailText = tailBuf.subarray(0, tailRead).toString("utf8");
    const firstTailNl = tailText.indexOf("\n");
    const tailLines = (
      firstTailNl >= 0 ? tailText.slice(firstTailNl + 1) : tailText
    ).split(/\r?\n/);

    return [...headLines, ...tailLines];
  } finally {
    fs.closeSync(fd);
  }
}

function extractUserPromptText(obj: Record<string, unknown>): string | null {
  const msg = obj.message as Record<string, unknown> | undefined;
  if (!msg) return null;
  let text = "";
  if (typeof msg.content === "string") {
    text = msg.content;
  } else if (Array.isArray(msg.content)) {
    for (const part of msg.content) {
      if (
        part &&
        typeof part === "object" &&
        (part as Record<string, unknown>).type === "text" &&
        typeof (part as Record<string, unknown>).text === "string"
      ) {
        text += (part as Record<string, unknown>).text;
      }
    }
  }
  const cleaned = text.replace(/\s+/g, " ").trim();
  if (
    !cleaned ||
    cleaned.startsWith("<local-command-") ||
    cleaned.startsWith("<command-name>") ||
    cleaned.startsWith("[NUNTIA")
  ) {
    return null;
  }
  return cleaned.length > 160 ? `${cleaned.slice(0, 157)}...` : cleaned;
}

function inspectTranscriptMetadata(
  filePath: string,
  sizeBytes: number,
  fallbackId: string,
): {
  isSidechain: boolean;
  cwd: string | null;
  name: string | null;
  firstUserMessage: string | null;
  model: string | null;
} | null {
  if (sizeBytes <= 0) return null;
  let lines: string[];
  try {
    lines = readBoundedHeadAndTailLines(filePath, sizeBytes);
  } catch {
    return null;
  }

  let isSidechain = false;
  let cwd: string | null = null;
  let customTitle: string | null = null;
  let agentName: string | null = null;
  let firstUserMessage: string | null = null;
  let model: string | null = null;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      if (obj.isSidechain === true) {
        isSidechain = true;
      }
      if (!cwd && typeof obj.cwd === "string" && obj.cwd.trim()) {
        cwd = cleanWindowsExtendedPath(obj.cwd);
      }
      if (
        obj.type === "custom-title" &&
        typeof obj.customTitle === "string" &&
        obj.customTitle.trim()
      ) {
        customTitle = obj.customTitle.trim();
      }
      if (
        obj.type === "agent-name" &&
        typeof obj.agentName === "string" &&
        obj.agentName.trim()
      ) {
        agentName = obj.agentName.trim();
      }
      if (obj.type === "user" && obj.isMeta !== true && !firstUserMessage) {
        const prompt = extractUserPromptText(obj);
        if (prompt) firstUserMessage = prompt;
      }
      if (!model) {
        const msg = obj.message as Record<string, unknown> | undefined;
        if (typeof msg?.model === "string" && msg.model.trim()) {
          model = msg.model.trim();
        } else if (typeof obj.model === "string" && obj.model.trim()) {
          model = obj.model.trim();
        }
      }
    } catch {
      // Ignore partial edge lines
    }
  }

  if (isSidechain) return null;
  if (!cwd && !customTitle && !agentName && !firstUserMessage && !fallbackId) {
    return null;
  }

  return {
    isSidechain: false,
    cwd,
    name: customTitle ?? agentName ?? null,
    firstUserMessage,
    model,
  };
}

/**
 * Read-only merge of live `~/.claude/sessions/*.json` PIDs and recent root
 * transcript files `~/.claude/projects/* /<uuid>.jsonl` (strictly skipping
 * `.../subagents/agent-*.jsonl` and `isSidechain: true`).
 */
export function discoverClaudeSessions(options?: {
  configDir?: string;
  limit?: number;
  maxAgeHours?: number;
  isPidAlive?: (pid: number) => boolean;
}): DiscoveredClaudeSession[] {
  const configDir = resolveClaudeConfigDir(options?.configDir);
  const limit = Math.max(1, Math.min(options?.limit ?? 40, 200));
  const maxAgeHours = options?.maxAgeHours ?? 168;
  const minEpochMs = Date.now() - maxAgeHours * 3600 * 1000;

  const liveList = readLiveClaudeSessions({
    configDir,
    isPidAlive: options?.isPidAlive,
  });
  const liveBySession = new Map<string, LiveClaudeSession>();
  for (const l of liveList) {
    const prev = liveBySession.get(l.sessionId);
    if (!prev || (l.updatedAt ?? 0) >= (prev.updatedAt ?? 0)) {
      liveBySession.set(l.sessionId, l);
    }
  }

  const byId = new Map<string, DiscoveredClaudeSession>();
  const projectsDir = path.join(configDir, "projects");

  if (fs.existsSync(projectsDir)) {
    let projDirs: fs.Dirent[] = [];
    try {
      projDirs = fs.readdirSync(projectsDir, { withFileTypes: true });
    } catch {
      projDirs = [];
    }

    for (const projEntry of projDirs) {
      if (!projEntry.isDirectory()) continue;
      const projPath = path.join(projectsDir, projEntry.name);
      let files: fs.Dirent[] = [];
      try {
        files = fs.readdirSync(projPath, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const fileEntry of files) {
        if (!fileEntry.isFile()) continue;
        const m = fileEntry.name.match(UUID_JSONL_RE);
        if (!m) continue;
        const sessionId = m[1]!;
        const fullPath = path.join(projPath, fileEntry.name);

        let st: fs.Stats;
        try {
          st = fs.statSync(fullPath);
        } catch {
          continue;
        }
        const live = liveBySession.get(sessionId);
        if (!live && st.mtimeMs < minEpochMs) continue;

        const meta = inspectTranscriptMetadata(fullPath, st.size, sessionId);
        if (!meta) continue;

        const updatedMs = Math.max(
          st.mtimeMs,
          live?.updatedAt ?? live?.startedAt ?? 0,
        );
        const resolvedName = live?.name ?? meta.name ?? null;
        byId.set(sessionId, {
          id: sessionId,
          name: resolvedName,
          title: resolvedName ?? meta.firstUserMessage ?? null,
          first_user_message: meta.firstUserMessage,
          cwd: live?.cwd ?? meta.cwd,
          model: meta.model,
          updated_at_iso: new Date(updatedMs).toISOString(),
          updated_at_ms: updatedMs,
          is_live: Boolean(live),
          live_pid: live?.pid ?? null,
          live_status: live?.status ?? null,
          entrypoint: live?.entrypoint ?? null,
          kind: live?.kind ?? null,
        });
      }
    }
  }

  // Ensure brand-new live sessions without flushed root JSONL still appear
  for (const live of liveBySession.values()) {
    if (byId.has(live.sessionId)) continue;
    const updatedMs = live.updatedAt ?? live.startedAt ?? Date.now();
    byId.set(live.sessionId, {
      id: live.sessionId,
      name: live.name,
      title: live.name,
      first_user_message: null,
      cwd: live.cwd,
      model: null,
      updated_at_iso: new Date(updatedMs).toISOString(),
      updated_at_ms: updatedMs,
      is_live: true,
      live_pid: live.pid,
      live_status: live.status,
      entrypoint: live.entrypoint,
      kind: live.kind,
    });
  }

  return Array.from(byId.values())
    .sort((a, b) => b.updated_at_ms - a.updated_at_ms)
    .slice(0, limit);
}

export function resolveClaudePermissionMode(
  mode?: string | null,
): ClaudePermissionMode {
  if (!mode || mode.trim().length === 0) {
    return "acceptEdits";
  }
  const trimmed = mode.trim();
  if (!isClaudePermissionMode(trimmed)) {
    throw new Error(
      `Invalid Claude permission_mode "${mode}". Supported values: ${CLAUDE_PERMISSION_MODES.join(", ")}.`,
    );
  }
  return trimmed;
}

export function buildClaudeSpawnArgs(params: {
  sessionId: string;
  title?: string | null;
  model?: string | null;
  effort?: string | null;
  permissionMode?: string | null;
  allowedTools?: string[];
}): string[] {
  const mode = resolveClaudePermissionMode(params.permissionMode);
  const args = [
    "-p",
    "--session-id",
    params.sessionId,
    "--output-format",
    "stream-json",
    "--verbose",
    "--permission-mode",
    mode,
  ];

  if (mode !== "bypassPermissions") {
    const tools = Array.from(
      new Set(["mcp__nuntia__*", ...(params.allowedTools ?? [])]),
    );
    args.push("--allowedTools", ...tools);
  }

  const cleanName = params.title
    ?.replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^-+/, "") // 开头的 - 去掉，免得被当成命令行选项
    .trim()
    .slice(0, 80);
  if (cleanName) {
    args.push("-n", cleanName);
  }

  if (params.model && params.model.trim().length > 0) {
    args.push("--model", params.model.trim());
  }

  if (params.effort && params.effort.trim().length > 0) {
    const normalized = params.effort.trim().toLowerCase();
    if (!isClaudeEffort(normalized)) {
      throw new Error(
        `Invalid Claude effort "${params.effort}". Supported values: ${CLAUDE_EFFORTS.join(", ")}.`,
      );
    }
    args.push("--effort", normalized);
  }

  return args;
}

export function buildClaudeResumeArgs(params: {
  sessionId: string;
  permissionMode?: string | null;
  allowedTools?: string[];
}): string[] {
  const mode = resolveClaudePermissionMode(params.permissionMode);
  const args = [
    "-p",
    "--resume",
    params.sessionId,
    "--output-format",
    "stream-json",
    "--verbose",
    "--permission-mode",
    mode,
  ];

  if (mode !== "bypassPermissions") {
    const tools = Array.from(
      new Set(["mcp__nuntia__*", ...(params.allowedTools ?? [])]),
    );
    args.push("--allowedTools", ...tools);
  }

  return args;
}

function getLogsDir(): string {
  const { homeDir } = ensureNuntiaDirs();
  const dir = path.join(homeDir, "logs");
  fs.mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
  return dir;
}

/** claude-spawn-*.jsonl 日志保留天数：每次新建 spawn 日志时顺带删除超期的。 */
export const SPAWN_LOG_RETENTION_DAYS = 14;

/** 清理超过保留期的 claude-spawn-*.jsonl；任何失败都忽略，不影响启动。 */
export function pruneSpawnLogs(
  dir: string,
  now: number = Date.now(),
  retentionDays: number = SPAWN_LOG_RETENTION_DAYS,
): number {
  const cutoff = now - retentionDays * 24 * 60 * 60 * 1000;
  let removed = 0;
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return 0;
  }
  for (const name of names) {
    if (!/^claude-spawn-.*\.jsonl$/.test(name)) continue;
    const full = path.join(dir, name);
    try {
      const st = fs.statSync(full);
      if (st.isFile() && st.mtimeMs < cutoff) {
        fs.unlinkSync(full);
        removed++;
      }
    } catch {
      // ignore
    }
  }
  return removed;
}

function parseJsonlEvents(raw: string): Array<Record<string, unknown>> {
  const events: Array<Record<string, unknown>> = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      events.push(JSON.parse(trimmed) as Record<string, unknown>);
    } catch {
      // Ignore partial line
    }
  }
  return events;
}

/**
 * claude 是 .cmd/.bat 时先尝试解析外壳直调 exe；解析不了才经 cmd.exe，
 * 此时（forCmd=true）所有拼进命令行的值都要按严格规则校验或清洗。
 */
function planClaudeLaunch(claudeBin: string): {
  isBatch: boolean;
  shim: WindowsShim | null;
  forCmd: boolean;
} {
  const isBatch = process.platform === "win32" && /\.(cmd|bat)$/i.test(claudeBin);
  if (!isBatch) return { isBatch: false, shim: null, forCmd: false };
  const shim = parseWindowsShim(claudeBin);
  return { isBatch: true, shim, forCmd: shim === null };
}

async function launchDetachedClaudePrint(params: {
  claudeBin: string;
  args: string[];
  workDir: string;
  sessionId: string;
  stdinPayload: string;
  logPrefix: string;
  waitTimeoutMs: number;
  configDir?: string;
}): Promise<{
  ok: boolean;
  logPath: string;
  detail?: string;
  error?: string;
}> {
  const logId = `${params.logPrefix}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
  const logsDir = getLogsDir();
  if (params.logPrefix.startsWith("claude-spawn-")) pruneSpawnLogs(logsDir);
  const logPath = path.join(logsDir, `${logId}.jsonl`);
  const logFd = fs.openSync(logPath, "a+", PRIVATE_FILE_MODE);

  let childExited = false;
  let exitCode: number | null = null;
  let spawnErr: Error | null = null;

  const childEnv = buildCleanChildEnv({
    CLAUDECODE: undefined,
    CLAUDE_CODE_SESSION_ID: undefined,
    CLAUDE_SESSION_ID: params.sessionId,
    NUNTIA_DEFAULT_AGENT: "claude",
    NUNTIA_CLAUDE_REWAKE: "0",
    ...(params.configDir ? { CLAUDE_CONFIG_DIR: params.configDir } : {}),
  });

  const launch = planClaudeLaunch(params.claudeBin);
  const viaCmd = launch.forCmd;
  if (viaCmd && params.args.some((a) => /[\r\n%^&|<>!"`]/.test(a))) {
    // 兜底：经 cmd.exe 时任何带元字符的参数都不执行（调用方本应已校验/清洗）
    try {
      fs.closeSync(logFd);
    } catch {
      // ignore
    }
    return {
      ok: false,
      logPath,
      error: "Refusing to run claude via cmd.exe: argument contains shell metacharacters.",
    };
  }
  const spawnCmd = launch.shim
    ? launch.shim.command
    : viaCmd
      ? resolveCmdExe()
      : params.claudeBin;
  const spawnArgs = launch.shim
    ? [...launch.shim.prefixArgs, ...params.args]
    : viaCmd
      ? ["/d", "/c", params.claudeBin, ...params.args]
      : params.args;
  // 外壳里 set 的环境变量在清理之后叠加
  const finalEnv = launch.shim ? { ...childEnv, ...launch.shim.env } : childEnv;

  const child = spawn(spawnCmd, spawnArgs, {
    cwd: safeChildCwd(params.workDir),
    env: finalEnv,
    stdio: ["pipe", logFd, logFd],
    detached: !launch.isBatch,
    windowsHide: true,
  });

  child.on("error", (err) => {
    spawnErr = err;
    childExited = true;
  });
  child.on("exit", (code) => {
    exitCode = code;
    childExited = true;
  });

  try {
    child.stdin?.write(params.stdinPayload, "utf8");
    child.stdin?.end();
  } catch (err) {
    spawnErr = err instanceof Error ? err : new Error(String(err));
  }

  const deadline = Date.now() + params.waitTimeoutMs;
  let startedSignal = false;

  try {
    while (Date.now() < deadline) {
      if (spawnErr) {
        return {
          ok: false,
          logPath,
          error: `Failed to spawn claude: ${spawnErr.message}`,
        };
      }

      try {
        const content = fs.readFileSync(logPath, "utf8");
        const events = parseJsonlEvents(content);
        for (const ev of events) {
          if (
            ev.type === "system" ||
            ev.type === "assistant" ||
            ev.type === "result"
          ) {
            startedSignal = true;
          }
          if (ev.is_error === true && typeof ev.result === "string") {
            return {
              ok: false,
              logPath,
              error: `Claude reported error: ${ev.result.slice(0, 400)}`,
            };
          }
        }
      } catch {
        // Log not readable yet
      }

      if (startedSignal) {
        return {
          ok: true,
          logPath,
          detail: `Claude print session active (${params.sessionId}), log=${logPath}`,
        };
      }

      if (childExited) {
        const content = fs.existsSync(logPath)
          ? fs.readFileSync(logPath, "utf8").trim().slice(-800)
          : "";
        if (exitCode === 0) {
          return {
            ok: true,
            logPath,
            detail: `Claude print completed cleanly (exit=0), log=${logPath}`,
          };
        }
        return {
          ok: false,
          logPath,
          error: `Claude exited early (code=${exitCode}): ${content || "no output"}`,
        };
      }

      await new Promise((r) => setTimeout(r, 120));
    }

    if (!childExited) {
      return {
        ok: true,
        logPath,
        detail: `Claude print running in background (pid=${child.pid}), log=${logPath}`,
      };
    }

    const tail = fs.existsSync(logPath)
      ? fs.readFileSync(logPath, "utf8").trim().slice(-600)
      : "";
    return {
      ok: false,
      logPath,
      error: `Timed out waiting for Claude startup after ${params.waitTimeoutMs}ms. Log tail: ${tail || "(empty)"}`,
    };
  } finally {
    try {
      fs.closeSync(logFd);
    } catch {
      // ignore
    }
    try {
      child.unref();
    } catch {
      // ignore
    }
  }
}

/**
 * First-class native Claude Code adapter:
 * - Live interactive/Desktop sessions (`~/.claude/sessions/*.json` active PID):
 *   NEVER runs concurrent `claude -p --resume` or `--bg --resume` (prevents fork/copy);
 *   returns `canPush = false` so `NuntiaRelay` keeps the message durably `queued` for
 *   the session's `Stop` / `asyncRewake` / `UserPromptSubmit` lifecycle hook.
 * - Exited / non-active historical sessions: wakes losslessly via detached
 *   `claude -p --resume <uuid> --output-format stream-json --verbose --permission-mode <mode>`.
 * - Spawn: pre-allocates `--session-id <uuid>` and starts detached `claude -p`.
 */
export class ClaudeAdapter implements AgentAdapter {
  readonly kind = "claude" as const;
  private readonly overrideBin?: string;
  private readonly overrideConfigDir?: string;
  private readonly spawnStartTimeoutMs: number;
  private readonly defaultPermissionMode: ClaudePermissionMode;
  private readonly isPidAliveFn?: (pid: number) => boolean;

  constructor(options?: ClaudeAdapterOptions) {
    this.overrideBin = options?.claudeBin;
    this.overrideConfigDir = options?.claudeConfigDir;
    this.spawnStartTimeoutMs = options?.spawnStartTimeoutMs ?? 15_000;
    this.defaultPermissionMode =
      options?.defaultPermissionMode ?? "acceptEdits";
    this.isPidAliveFn = options?.isPidAlive;
  }

  private getBin() {
    return resolveClaudeBin(this.overrideBin);
  }

  private findLiveSession(sessionId: string): LiveClaudeSession | undefined {
    return readLiveClaudeSessions({
      configDir: this.overrideConfigDir,
      isPidAlive: this.isPidAliveFn,
    }).find((s) => s.sessionId === sessionId);
  }

  canPush(peer: Peer): boolean {
    if (peer.agent_kind !== "claude") return false;
    if (peer.native_id.trim().length === 0) return false;
    if (this.findLiveSession(peer.native_id)) {
      // Option 1-A guard: never run concurrent `--resume` against an active CLI/Desktop PID.
      return false;
    }
    return this.getBin().exists;
  }

  describeDeferral(peer: Peer): string | null {
    if (peer.agent_kind !== "claude") return null;
    const live = this.findLiveSession(peer.native_id);
    if (live) {
      return `Claude session ${peer.native_id} is open in a live ${live.entrypoint || "interactive"} process, so Nuntia will not push into it (that would fork the session). Message persisted in mailbox; it is picked up by that session's Nuntia hooks: the asyncRewake Stop watcher wakes an idle session only if it is installed and the session finished its last turn within the watcher window (about 4 minutes by default), otherwise on the next prompt, turn end, or session start.`;
    }
    if (!this.getBin().exists) {
      return `Claude CLI binary (${this.getBin().command}) not found, so the session cannot be resumed. Message persisted in mailbox for hook pickup.`;
    }
    return null;
  }

  canSpawn(): boolean {
    return this.getBin().exists;
  }

  async push(
    peer: Peer,
    message: Message,
    fromPeer: Peer | null,
  ): Promise<PushResult> {
    if (this.findLiveSession(peer.native_id)) {
      return {
        ok: false,
        channel: "claude:live-session-deferred",
        error: `Claude session ${peer.native_id} is currently running in an interactive/Desktop process; deferred to Stop/asyncRewake/UserPromptSubmit hook without forking a copy.`,
      };
    }

    const bin = this.getBin();
    if (!bin.exists) {
      return {
        ok: false,
        channel: "claude:unavailable",
        error: `Claude CLI binary (${bin.command}) not found.`,
      };
    }

    const rawWorkDir =
      cleanWindowsExtendedPath(peer.workspace_path) ||
      cleanWindowsExtendedPath(peer.cwd);
    const workDir =
      rawWorkDir && !isRemoteOrDevicePath(rawWorkDir) && fs.existsSync(rawWorkDir) ? rawWorkDir : os.homedir();

    const forCmd = planClaudeLaunch(bin.command).forCmd;
    try {
      assertSafeId(peer.native_id, { forCmd, label: "native_id" });
    } catch (err) {
      return {
        ok: false,
        channel: "claude:print-resume",
        error: err instanceof Error ? err.message : String(err),
      };
    }

    // 恢复已退出的会话 = 无人值守运行：默认关。关闭时不启动进程，消息留在 queued 等 hook 取走。
    if (!loadNuntiaConfig().delivery.allow_headless_resume) {
      return headlessResumeDeferred("claude:print-resume");
    }
    // 工作目录不可用时不恢复，也不退回家目录（否则攻击者写的提示词会在家目录里以 acceptEdits 运行）
    const wsProblem = resumeWorkspaceProblem(rawWorkDir);
    if (wsProblem) {
      return headlessResumeSkipped("claude:print-resume", `${wsProblem}，未恢复运行；消息保持 queued 等 hook 取走。`);
    }

    const envelope = formatFullEnvelope(message, fromPeer, peer);
    const args = buildClaudeResumeArgs({
      sessionId: peer.native_id,
      permissionMode: this.defaultPermissionMode,
    });

    // 每次恢复前先写审计；写不进去就不恢复，按入队处理
    if (
      !appendHeadlessResumeAudit({
        from: fromPeer?.qualified_alias ?? message.from_peer_id,
        from_peer_id: message.from_peer_id,
        to_peer_id: peer.peer_id,
        agent_kind: "claude",
        workspace: workDir,
        permission_mode: this.defaultPermissionMode,
        msg_id: message.msg_id,
      })
    ) {
      return headlessResumeDeferred("claude:print-resume", "无法写入审计日志，未恢复运行；消息保持 queued 等 hook 取走。");
    }

    const res = await launchDetachedClaudePrint({
      claudeBin: bin.command,
      args,
      workDir,
      sessionId: peer.native_id,
      stdinPayload: envelope,
      logPrefix: `claude-resume-${sanitizeLogSegment(peer.native_id.slice(0, 8), 8)}`,
      waitTimeoutMs: Math.min(this.spawnStartTimeoutMs, 10_000),
      configDir: this.overrideConfigDir,
    });

    if (!res.ok) {
      return {
        ok: false,
        channel: "claude:print-resume",
        error: res.error ?? "Claude print resume failed",
      };
    }

    return {
      ok: true,
      channel: "claude:print-resume",
      detail: res.detail,
    };
  }

  async spawn(params: {
    native_project_id: string;
    workspace_path?: string | null;
    title?: string | null;
    provider?: string | null;
    model?: string | null;
    effort?: ReasoningEffort | null;
    permission_mode?: ClaudePermissionMode | null;
    message: Message;
    fromPeer: Peer | null;
    project_name: string;
    alias?: string | null;
  }): Promise<SpawnAdapterResult> {
    const bin = this.getBin();
    if (!bin.exists) {
      return {
        ok: false,
        channel: "claude:print-spawn",
        error: `Claude CLI binary (${bin.command}) not found.`,
      };
    }

    const workDir =
      cleanWindowsExtendedPath(params.workspace_path) ||
      cleanWindowsExtendedPath(params.native_project_id) ||
      os.homedir();

    if (isRemoteOrDevicePath(workDir) || !fs.existsSync(workDir)) {
      return {
        ok: false,
        channel: "claude:print-spawn",
        error: `Target workspace directory does not exist: "${workDir}"`,
      };
    }

    const forCmd = planClaudeLaunch(bin.command).forCmd;
    try {
      // Claude 的项目 id 是路径，不经命令行，不按 id 规则校验；只校验 model
      if (params.model?.trim()) assertSafeModel(params.model.trim());
    } catch (err) {
      return {
        ok: false,
        channel: "claude:print-spawn",
        error: err instanceof Error ? err.message : String(err),
      };
    }

    const sessionId = crypto.randomUUID();
    const promptText = formatSpawnPromptFull({
      agentKind: "claude",
      message: params.message,
      fromPeer: params.fromPeer,
      projectName: params.project_name,
      alias: params.alias,
    });

    const args = buildClaudeSpawnArgs({
      sessionId,
      // 经 cmd.exe 兜底时，title/alias 要先去掉 cmd 元字符
      title: forCmd
        ? sanitizeForCmdArg(params.alias || params.title || params.message.subject || "")
        : params.alias || params.title || params.message.subject,
      model: params.model,
      effort: params.effort,
      permissionMode: params.permission_mode ?? this.defaultPermissionMode,
    });

    const res = await launchDetachedClaudePrint({
      claudeBin: bin.command,
      args,
      workDir,
      sessionId,
      stdinPayload: promptText,
      logPrefix: `claude-spawn-${sanitizeLogSegment(params.project_name.slice(0, 12), 12)}`,
      waitTimeoutMs: this.spawnStartTimeoutMs,
      configDir: this.overrideConfigDir,
    });

    if (!res.ok) {
      return {
        ok: false,
        channel: "claude:print-spawn",
        error: res.error ?? "Claude print spawn failed",
      };
    }

    return {
      ok: true,
      native_id: sessionId,
      channel: "claude:print-spawn",
      detail: res.detail,
    };
  }
}
