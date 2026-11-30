import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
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
  resolveExecutableOnPath,
  isRemoteOrDevicePath,
  safeChildCwd,
} from "../core/paths.js";
import { assertSafeId, assertSafeModel, sanitizeLogSegment } from "../core/validate.js";
import {
  isReasoningEffort,
  REASONING_EFFORTS,
  type AgentAdapter,
  type Message,
  type Peer,
  type PushResult,
  type ReasoningEffort,
  type SpawnAdapterResult,
} from "../core/types.js";

const execFileAsync = promisify(execFile);

export interface CodexAdapterOptions {
  codexBin?: string;
  codexHome?: string;
  timeoutMs?: number;
  spawnStartTimeoutMs?: number;
}

export interface DiscoveredCodexThread {
  id: string;
  name: string | null;
  title: string | null;
  first_user_message: string | null;
  cwd: string | null;
  model: string | null;
  updated_at_iso: string;
  source: string | null;
}

export function cleanWindowsExtendedPath(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let cleaned = raw.trim();
  if (!cleaned) return null;
  if (cleaned.startsWith("\\\\?\\UNC\\")) {
    cleaned = "\\\\" + cleaned.slice(8);
  } else if (cleaned.startsWith("\\\\?\\")) {
    cleaned = cleaned.slice(4);
  }
  return cleaned;
}

export function resolveCodexHome(
  overrideHome?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (overrideHome?.trim()) return path.resolve(overrideHome.trim());
  const envHome = env.CODEX_HOME?.trim();
  if (envHome) return path.resolve(envHome);
  return path.join(os.homedir(), ".codex");
}

/**
 * 返回 codex 可执行文件的路径；找不到返回 null（不退回裸名 "codex"，
 * 否则 Windows 上会先在当前目录里找同名文件）。
 * 显式传入或环境变量给的路径必须是绝对路径；裸名只沿 PATH 里的绝对目录解析。
 */
export function resolveCodexBin(
  overrideBin?: string,
  options?: {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    existsSync?: (p: string) => boolean;
  },
): string | null {
  const platform = options?.platform ?? process.platform;
  const env = options?.env ?? process.env;
  const existsSync = options?.existsSync ?? fs.existsSync;
  const pathApi = platform === "win32" ? path.win32 : path.posix;

  const fromExplicit = (raw: string): string | null => {
    if (pathApi.isAbsolute(raw)) return raw;
    return resolveExecutableOnPath(raw, { platform, env, existsSync });
  };

  if (overrideBin?.trim()) return fromExplicit(overrideBin.trim());
  const envBin = env.CODEX_CLI_PATH?.trim();
  if (envBin && pathApi.isAbsolute(envBin) && existsSync(envBin)) return envBin;
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA || path.win32.join(os.homedir(), "AppData", "Local");
    const defaultExe = path.win32.join(localAppData, "Programs", "OpenAI", "Codex", "bin", "codex.exe");
    if (existsSync(defaultExe)) return defaultExe;
  } else if (platform === "darwin") {
    const macAppBin = "/Applications/Codex.app/Contents/Resources/codex";
    if (existsSync(macAppBin)) return macAppBin;
  }
  return resolveExecutableOnPath("codex", { platform, env, existsSync });
}

function getLogsDir(): string {
  const { homeDir } = ensureNuntiaDirs();
  const dir = path.join(homeDir, "logs");
  fs.mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
  return dir;
}

function parseJsonlEvents(raw: string): Array<Record<string, unknown>> {
  const events: Array<Record<string, unknown>> = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      events.push(JSON.parse(trimmed) as Record<string, unknown>);
    } catch {
      // Ignore partial or non-JSON log lines
    }
  }
  return events;
}

/**
 * Spawns a detached `codex exec ... --json -` process with stdin fed losslessly
 * and stdout/stderr redirected to a log file (avoiding pipe backpressure deadlocks
 * after parent unrefs the child). Waits until `thread.started` or `turn.started`
 * (or early exit) appears in the log file, then unrefs and returns.
 */
async function launchDetachedCodexExec(params: {
  codexBin: string;
  args: string[];
  /** 子进程工作目录；不存在时退回用户主目录，永远不用当前进程的 cwd。 */
  cwd?: string | null;
  stdinPayload: string;
  logPrefix: string;
  waitTimeoutMs: number;
  expectThreadId: boolean;
  codexHome?: string;
}): Promise<{
  ok: boolean;
  threadId?: string;
  logPath: string;
  detail?: string;
  error?: string;
}> {
  const logId = `${params.logPrefix}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
  const logPath = path.join(getLogsDir(), `${logId}.jsonl`);
  const logFd = fs.openSync(logPath, "a+", PRIVATE_FILE_MODE);

  let childExited = false;
  let exitCode: number | null = null;
  let spawnErr: Error | null = null;

  const childEnv = buildCleanChildEnv(
    params.codexHome ? { CODEX_HOME: params.codexHome } : undefined,
  );

  const child = spawn(params.codexBin, params.args, {
    cwd: safeChildCwd(params.cwd),
    env: childEnv,
    stdio: ["pipe", logFd, logFd],
    detached: true,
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

  // Write lossless UTF-8 prompt to stdin and close stdin cleanly
  try {
    child.stdin?.write(params.stdinPayload, "utf8");
    child.stdin?.end();
  } catch (err) {
    spawnErr = err instanceof Error ? err : new Error(String(err));
  }

  const deadline = Date.now() + params.waitTimeoutMs;
  let discoveredThreadId: string | undefined;
  let startedSignal = false;

  try {
    while (Date.now() < deadline) {
      if (spawnErr) {
        return {
          ok: false,
          logPath,
          error: `Failed to spawn codex: ${spawnErr.message}`,
        };
      }

      try {
        const content = fs.readFileSync(logPath, "utf8");
        const events = parseJsonlEvents(content);
        for (const ev of events) {
          if (ev.type === "thread.started" && typeof ev.thread_id === "string") {
            discoveredThreadId = ev.thread_id;
            startedSignal = true;
          } else if (ev.type === "turn.started" || ev.type === "item.started") {
            startedSignal = true;
          } else if (ev.type === "error" && typeof ev.message === "string") {
            return {
              ok: false,
              logPath,
              error: `Codex reported error: ${ev.message}`,
            };
          }
        }
      } catch {
        // Log file not readable yet
      }

      if (params.expectThreadId && discoveredThreadId) {
        return {
          ok: true,
          threadId: discoveredThreadId,
          logPath,
          detail: `Codex thread started (${discoveredThreadId}), log=${logPath}`,
        };
      }

      if (!params.expectThreadId && startedSignal) {
        return {
          ok: true,
          threadId: discoveredThreadId,
          logPath,
          detail: `Codex resumed and started turn, log=${logPath}`,
        };
      }

      if (childExited) {
        const content = fs.existsSync(logPath)
          ? fs.readFileSync(logPath, "utf8").trim().slice(-800)
          : "";
        if (exitCode === 0 && (!params.expectThreadId || discoveredThreadId)) {
          return {
            ok: true,
            threadId: discoveredThreadId,
            logPath,
            detail: `Codex exec completed cleanly (exit=0), log=${logPath}`,
          };
        }
        return {
          ok: false,
          logPath,
          error: `Codex exited early (code=${exitCode}): ${content || "no output"}`,
        };
      }

      await new Promise((r) => setTimeout(r, 120));
    }

    // Timeout reached without early crash: if we don't need a new thread_id and child is still alive, treat as started
    if (!params.expectThreadId && !childExited) {
      return {
        ok: true,
        logPath,
        detail: `Codex resume running in background (pid=${child.pid}), log=${logPath}`,
      };
    }

    const tail = fs.existsSync(logPath)
      ? fs.readFileSync(logPath, "utf8").trim().slice(-600)
      : "";
    return {
      ok: false,
      logPath,
      error: `Timed out waiting for Codex thread.started after ${params.waitTimeoutMs}ms. Log tail: ${tail || "(empty)"}`,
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

export function discoverCodexThreads(options?: {
  codexHome?: string;
  limit?: number;
  maxAgeHours?: number;
}): DiscoveredCodexThread[] {
  const codexHome = resolveCodexHome(options?.codexHome);
  const stateDbPath = path.join(codexHome, "state_5.sqlite");
  if (!fs.existsSync(stateDbPath)) {
    return [];
  }

  const limit = Math.max(1, Math.min(options?.limit ?? 40, 200));
  const maxAgeHours = options?.maxAgeHours ?? 168; // default 7 days
  const minEpochSec = Math.floor(Date.now() / 1000) - maxAgeHours * 3600;

  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(stateDbPath, { readOnly: true });
    const rows = db
      .prepare(
        `SELECT id, name, title, first_user_message, cwd, model, updated_at, source, attached_thread_parent_id
         FROM threads
         WHERE archived = 0
           AND updated_at >= ?
           AND (source IS NULL OR source NOT LIKE '%subagent%')
           AND attached_thread_parent_id IS NULL
         ORDER BY updated_at DESC
         LIMIT ?`,
      )
      .all(minEpochSec, limit) as Array<Record<string, unknown>>;

    return rows.map((r) => {
      const updatedSec = Number(r.updated_at ?? 0);
      const updatedIso =
        Number.isFinite(updatedSec) && updatedSec > 0
          ? new Date(updatedSec * 1000).toISOString()
          : new Date().toISOString();
      return {
        id: String(r.id),
        name: r.name == null || String(r.name).trim() === "" ? null : String(r.name).trim(),
        title: r.title == null || String(r.title).trim() === "" ? null : String(r.title).trim(),
        first_user_message:
          r.first_user_message == null || String(r.first_user_message).trim() === ""
            ? null
            : String(r.first_user_message).trim(),
        cwd: cleanWindowsExtendedPath(r.cwd == null ? null : String(r.cwd)),
        model: r.model == null || String(r.model).trim() === "" ? null : String(r.model).trim(),
        updated_at_iso: updatedIso,
        source: r.source == null ? null : String(r.source),
      };
    });
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

/**
 * First-class native OpenAI Codex adapter:
 * - Push/Wake: tries `codex queue --thread <id> --message <envelope>` first (wakes active/loaded
 *   Codex Desktop or TUI sessions via shared app-server), and automatically falls back to
 *   `codex exec resume <id> - --skip-git-repo-check --json` for unloaded/sleeping threads.
 * - Spawn: launches a new Codex thread in an allowed workspace directory (known project or under spawn.workspace_roots) via
 *   `codex exec -C <dir> --skip-git-repo-check --json -`, returning the real thread_id on
 *   `thread.started`.
 * - Discovery: read-only inspection of `~/.codex/state_5.sqlite` for live threads + UI names.
 */
function isQueueItemStillPending(
  queueItemId: string,
  overrideHome?: string,
): boolean | null {
  const codexHome = resolveCodexHome(overrideHome);
  const qDbPath = path.join(codexHome, "queue_1.sqlite");
  if (!fs.existsSync(qDbPath)) return null;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(qDbPath, { readOnly: true });
    const row = db
      .prepare(`SELECT 1 AS ok FROM queued_items WHERE id = ? LIMIT 1`)
      .get(queueItemId) as { ok?: number } | undefined;
    return Boolean(row?.ok);
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

/**
 * Builds the argv array for `codex exec` when spawning a new Codex thread.
 * Validates `effort` against the strict `REASONING_EFFORTS` allowlist before
 * emitting `-c model_reasoning_effort="<effort>"` to prevent TOML injection.
 */
export function buildCodexSpawnArgs(params: {
  workDir: string;
  model?: string | null;
  effort?: string | null;
}): string[] {
  const args = ["exec", "-C", params.workDir, "--skip-git-repo-check", "--json"];
  if (params.model && params.model.trim().length > 0) {
    args.push("-m", params.model.trim());
  }
  if (params.effort && params.effort.trim().length > 0) {
    const normalized = params.effort.trim().toLowerCase();
    if (!isReasoningEffort(normalized)) {
      throw new Error(
        `Invalid Codex reasoning effort "${params.effort}". Supported values: ${REASONING_EFFORTS.join(", ")}.`,
      );
    }
    args.push("-c", `model_reasoning_effort="${normalized}"`);
  }
  args.push("-");
  return args;
}

export class CodexAdapter implements AgentAdapter {
  readonly kind = "codex" as const;
  private readonly overrideBin?: string;
  private readonly overrideHome?: string;
  private readonly timeoutMs: number;
  private readonly spawnStartTimeoutMs: number;

  constructor(options?: CodexAdapterOptions) {
    this.overrideBin = options?.codexBin;
    this.overrideHome = options?.codexHome;
    this.timeoutMs = options?.timeoutMs ?? 20_000;
    this.spawnStartTimeoutMs = options?.spawnStartTimeoutMs ?? 15_000;
  }

  private getBin(): string | null {
    return resolveCodexBin(this.overrideBin);
  }

  canPush(peer: Peer): boolean {
    if (peer.agent_kind !== "codex") return false;
    if (peer.native_id.trim().length === 0) return false;
    return this.getBin() !== null;
  }

  canSpawn(): boolean {
    return this.getBin() !== null;
  }

  async push(
    peer: Peer,
    message: Message,
    fromPeer: Peer | null,
  ): Promise<PushResult> {
    const codexBin = this.getBin();
    if (!codexBin) {
      return {
        ok: false,
        channel: "codex:unavailable",
        error: "Codex CLI binary not found (no absolute path found via CODEX_CLI_PATH, default install locations or PATH; relative PATH entries are ignored).",
      };
    }

    // 执行前校验 native_id（直接调 codex，不经 cmd.exe，允许 %XX）
    try {
      assertSafeId(peer.native_id, { forCmd: false, label: "native_id" });
    } catch (err) {
      return {
        ok: false,
        channel: "codex:queue+exec-resume",
        error: err instanceof Error ? err.message : String(err),
      };
    }

    // 恢复已退出的线程（codex exec resume）= 无人值守运行：默认关，每次调用重新读
    const allowHeadlessResume = loadNuntiaConfig().delivery.allow_headless_resume;
    const content = formatFullEnvelope(message, fromPeer, peer);
    const hostCodexHome = resolveCodexHome(this.overrideHome);
    const childEnv = buildCleanChildEnv({
      CODEX_HOME: hostCodexHome,
    });

    // Tier 1: Native `codex queue` (delivers straight into live Codex Desktop / TUI app-server)
    let queueError = "";
    let queueItemId: string | null = null;
    try {
      const { stdout, stderr } = await execFileAsync(
        codexBin,
        ["queue", "--thread", peer.native_id, "--message", content],
        {
          cwd: os.homedir(),
          env: childEnv,
          timeout: this.timeoutMs,
          windowsHide: true,
          maxBuffer: 4 * 1024 * 1024,
        },
      );
      const output = (stdout || stderr || "").trim();
      const match = output.match(/Queued message\s+([0-9a-f-]+)\s+for thread/i);
      queueItemId = match?.[1] ?? null;

      // In queue mode (or if we can't verify queue_1.sqlite), stop cleanly here
      if (message.delivery_mode === "queue" || !queueItemId) {
        return {
          ok: true,
          channel: "codex:queue",
          detail: output.slice(0, 500) || "queued",
        };
      }

      // Active wake mode: wait briefly to see if a live Codex Desktop/TUI session consumed it
      await new Promise((r) => setTimeout(r, 1500));
      const stillPending = isQueueItemStillPending(queueItemId, this.overrideHome);
      if (stillPending !== true) {
        return {
          ok: true,
          channel: "codex:queue(live)",
          detail: `${output} (consumed by live Codex session)`.slice(0, 500),
        };
      }
      // Thread is currently unloaded/sleeping on disk -> wake via `codex exec resume`,
      // which automatically drains the queued item without duplicating the full payload!
      if (!allowHeadlessResume) {
        return headlessResumeDeferred("codex:queue");
      }
    } catch (err) {
      const e = err as { message?: string; stderr?: string; stdout?: string };
      queueError = [e.stderr, e.stdout, e.message]
        .filter((s) => typeof s === "string" && s.trim().length > 0)
        .join(" | ")
        .trim()
        .slice(0, 400);
    }

    // 开关关闭：线程不在运行（codex queue 没被消费），不恢复它，消息留在 queued 等 hook 取走
    if (!allowHeadlessResume) {
      return headlessResumeDeferred("codex:queue");
    }

    // Tier 2: Wake unloaded/sleeping Codex thread via detached `codex exec resume`
    // 每次恢复前先写审计；写不进去就不恢复，按入队处理
    const resumeWorkspace = cleanWindowsExtendedPath(peer.workspace_path) || cleanWindowsExtendedPath(peer.cwd) || null;
    // 工作目录不可用时不恢复（不存在、远程路径、受保护目录）
    const wsProblem = resumeWorkspaceProblem(resumeWorkspace);
    if (wsProblem) {
      return headlessResumeSkipped("codex:queue", `${wsProblem}，未恢复运行；消息保持 queued 等 hook 取走。`);
    }
    if (
      !appendHeadlessResumeAudit({
        from: fromPeer?.qualified_alias ?? message.from_peer_id,
        from_peer_id: message.from_peer_id,
        to_peer_id: peer.peer_id,
        agent_kind: "codex",
        workspace: resumeWorkspace,
        permission_mode: "codex-config",
        msg_id: message.msg_id,
      })
    ) {
      return headlessResumeDeferred("codex:queue", "无法写入审计日志，未恢复运行；消息保持 queued 等 hook 取走。");
    }
    const resumePrompt = queueItemId
      ? `You were woken by Nuntia to handle the queued relay message (msg_id=${message.msg_id}). Read and process the queued [NUNTIA RELAY] message now (or call nuntia_get_message(msg_id="${message.msg_id}") for the verbatim body).`
      : content;

    const resumeArgs = [
      "exec",
      "resume",
      peer.native_id,
      "--skip-git-repo-check",
      "--json",
      "-",
    ];
    const resumeRes = await launchDetachedCodexExec({
      codexBin,
      args: resumeArgs,
      cwd: resumeWorkspace,
      stdinPayload: resumePrompt,
      logPrefix: `codex-resume-${sanitizeLogSegment(peer.native_id.slice(0, 8), 8)}`,
      waitTimeoutMs: Math.min(this.spawnStartTimeoutMs, 10_000),
      expectThreadId: false,
      codexHome: hostCodexHome,
    });

    if (resumeRes.ok) {
      return {
        ok: true,
        channel: queueItemId ? "codex:queue+exec-resume" : "codex:exec-resume",
        detail: `${resumeRes.detail ?? "resumed"}${queueError ? ` (queue err: ${queueError})` : ""}`.slice(0, 500),
      };
    }

    // If queue succeeded earlier even though background resume failed, report partial delivery
    if (queueItemId) {
      return {
        ok: true,
        channel: "codex:queue",
        detail: `Queued as ${queueItemId} (background resume fallback did not start: ${resumeRes.error})`.slice(0, 500),
      };
    }

    return {
      ok: false,
      channel: "codex:queue+exec-resume",
      error: `codex queue failed (${queueError}); fallback exec resume failed (${resumeRes.error})`,
    };
  }

  async spawn(params: {
    native_project_id: string;
    workspace_path?: string | null;
    title?: string | null;
    model?: string | null;
    effort?: ReasoningEffort | null;
    message: Message;
    fromPeer: Peer | null;
    project_name: string;
    alias?: string | null;
  }): Promise<SpawnAdapterResult> {
    const codexBin = this.getBin();
    if (!codexBin) {
      return {
        ok: false,
        channel: "codex:exec-spawn",
        error: "Codex CLI binary not found.",
      };
    }

    // Codex 的项目 id 是路径、不经 shell，不按 id 规则校验；只校验 model
    try {
      if (params.model?.trim()) assertSafeModel(params.model.trim());
    } catch (err) {
      return {
        ok: false,
        channel: "codex:exec-spawn",
        error: err instanceof Error ? err.message : String(err),
      };
    }

    const workDir =
      cleanWindowsExtendedPath(params.workspace_path) ||
      cleanWindowsExtendedPath(params.native_project_id) ||
      os.homedir();

    if (isRemoteOrDevicePath(workDir) || !fs.existsSync(workDir)) {
      return {
        ok: false,
        channel: "codex:exec-spawn",
        error: `Target workspace directory does not exist: "${workDir}"`,
      };
    }

    const promptText = formatSpawnPromptFull({
      agentKind: "codex",
      message: params.message,
      fromPeer: params.fromPeer,
      projectName: params.project_name,
      alias: params.alias,
    });

    const args = buildCodexSpawnArgs({
      workDir,
      model: params.model,
      effort: params.effort,
    });

    const hostCodexHome = resolveCodexHome(this.overrideHome);
    const res = await launchDetachedCodexExec({
      codexBin,
      args,
      cwd: workDir,
      stdinPayload: promptText,
      logPrefix: `codex-spawn-${sanitizeLogSegment(params.project_name.slice(0, 12), 12)}`,
      waitTimeoutMs: this.spawnStartTimeoutMs,
      expectThreadId: true,
      codexHome: hostCodexHome,
    });

    if (!res.ok || !res.threadId) {
      return {
        ok: false,
        channel: "codex:exec-spawn",
        error: res.error ?? "Codex exec spawn did not emit thread.started",
      };
    }

    return {
      ok: true,
      native_id: res.threadId,
      channel: "codex:exec-spawn",
      detail: res.detail,
    };
  }
}
