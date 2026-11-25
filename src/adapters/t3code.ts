import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  formatFullEnvelope,
  formatSpawnPromptFull,
} from "../core/envelope.js";
import { buildCleanChildEnv } from "../core/paths.js";
import {
  assertSafeId,
  assertSafeModel,
  parseWindowsShim,
  type WindowsShim,
} from "../core/validate.js";
import type {
  AgentAdapter,
  Message,
  Peer,
  PushResult,
  SpawnAdapterResult,
} from "../core/types.js";

export interface T3CodeAdapterOptions {
  t3Cmd?: string;
  t3Home?: string;
  timeoutMs?: number;
}

export interface DiscoveredT3Project {
  project_id: string;
  title: string;
  workspace_root: string;
}

export interface DiscoveredT3Thread {
  thread_id: string;
  project_id: string;
  project_title: string | null;
  workspace_root: string | null;
  title: string | null;
  provider_instance_id: string | null;
  model: string | null;
  status: "active" | "idle";
  updated_at: string;
}

export interface DiscoveredT3Binding {
  t3_thread_id: string;
  provider_kind: string;
  provider_native_id: string;
  provider_status: string | null;
}

export interface DiscoveredT3CodeState {
  projects: DiscoveredT3Project[];
  threads: DiscoveredT3Thread[];
  bindings: DiscoveredT3Binding[];
}

export function resolveT3Home(overrideHome?: string): string {
  const envHome = overrideHome?.trim() || process.env.T3CODE_HOME?.trim();
  if (envHome) return path.resolve(envHome);
  return path.join(os.homedir(), ".t3");
}

export function resolveT3Cmd(overrideCmd?: string): {
  command: string;
  isWindowsBatch: boolean;
  exists: boolean;
} {
  if (overrideCmd?.trim()) {
    const cmd = overrideCmd.trim();
    return {
      command: cmd,
      isWindowsBatch: process.platform === "win32" && /\.(cmd|bat)$/i.test(cmd),
      exists: fs.existsSync(cmd) || !path.isAbsolute(cmd),
    };
  }

  if (process.platform === "win32") {
    const defaultCmd = path.join(resolveT3Home(), "bin", "t3.cmd");
    if (fs.existsSync(defaultCmd)) {
      return { command: defaultCmd, isWindowsBatch: true, exists: true };
    }
    return { command: "t3.cmd", isWindowsBatch: true, exists: false };
  }

  const unixBin = path.join(resolveT3Home(), "bin", "t3");
  if (fs.existsSync(unixBin)) {
    return { command: unixBin, isWindowsBatch: false, exists: true };
  }
  return { command: "t3", isWindowsBatch: false, exists: false };
}

function normalizeProviderKind(driver: string): string {
  const d = driver.trim().toLowerCase();
  if (d === "antigravity") return "antigravity";
  if (d === "codex") return "codex";
  if (d === "claude" || d === "claudecode" || d === "claude-code") return "claude";
  if (d === "cursor") return "cursor";
  if (d === "grok") return "grok";
  if (d === "kimi" || d === "kimicode") return "kimi";
  return d || "custom";
}

function sanitizeCliFlagValue(raw: string, maxLen = 80): string {
  return raw
    .replace(/[\r\n\t%^&|<>!"`]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

export function discoverT3CodeState(options?: {
  t3Home?: string;
  limit?: number;
}): DiscoveredT3CodeState {
  const t3Home = resolveT3Home(options?.t3Home);
  const stateDbPath = path.join(t3Home, "userdata", "statev2.sqlite");
  if (!fs.existsSync(stateDbPath)) {
    return { projects: [], threads: [], bindings: [] };
  }

  const limit = Math.max(1, Math.min(options?.limit ?? 60, 200));
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(stateDbPath, { readOnly: true });

    const projectRows = db
      .prepare(
        `SELECT project_id, title, workspace_root
         FROM projection_projects
         WHERE deleted_at IS NULL AND archived_at IS NULL
         ORDER BY updated_at DESC`,
      )
      .all() as Array<Record<string, unknown>>;

    const projects: DiscoveredT3Project[] = projectRows
      .filter((r) => r.project_id && r.workspace_root)
      .map((r) => ({
        project_id: String(r.project_id),
        title: String(r.title || path.basename(String(r.workspace_root))),
        workspace_root: String(r.workspace_root),
      }));

    // Read provider thread bindings first so we also know live status per thread
    const providerRows = db
      .prepare(
        `SELECT thread_id, provider, driver, provider_instance_id, status, payload_json
         FROM orchestration_v2_projection_provider_threads
         WHERE thread_id NOT LIKE 'thread:delegated-task:%'
         ORDER BY updated_at DESC`,
      )
      .all() as Array<Record<string, unknown>>;

    const bindings: DiscoveredT3Binding[] = [];
    const threadActiveStatus = new Map<string, "active" | "idle">();

    for (const r of providerRows) {
      const t3ThreadId = String(r.thread_id || "");
      if (!t3ThreadId) continue;

      const pStatus = r.status == null ? null : String(r.status).toLowerCase();
      if (pStatus === "running" || pStatus === "busy" || pStatus === "active") {
        threadActiveStatus.set(t3ThreadId, "active");
      } else if (!threadActiveStatus.has(t3ThreadId)) {
        threadActiveStatus.set(t3ThreadId, "idle");
      }

      if (typeof r.payload_json === "string" && r.payload_json.length > 0) {
        try {
          const payload = JSON.parse(r.payload_json) as {
            driver?: string;
            nativeThreadRef?: {
              driver?: string;
              nativeId?: string;
            };
          };
          const nativeId = payload.nativeThreadRef?.nativeId?.trim();
          const driver =
            payload.nativeThreadRef?.driver ||
            payload.driver ||
            (r.driver ? String(r.driver) : "") ||
            (r.provider ? String(r.provider) : "");
          if (nativeId && driver && !nativeId.startsWith("pending:")) {
            bindings.push({
              t3_thread_id: t3ThreadId,
              provider_kind: normalizeProviderKind(driver),
              provider_native_id: nativeId,
              provider_status: pStatus,
            });
          }
        } catch {
          // Ignore malformed payload_json
        }
      }
    }

    const threadRows = db
      .prepare(
        `SELECT t.thread_id, t.project_id, p.title AS project_title, p.workspace_root,
                t.title, t.default_provider, t.provider_instance_id, t.updated_at, t.payload_json
         FROM orchestration_v2_projection_threads t
         LEFT JOIN projection_projects p ON p.project_id = t.project_id
         WHERE t.deleted_at IS NULL
           AND t.archived_at IS NULL
           AND t.thread_id NOT LIKE 'thread:delegated-task:%'
         ORDER BY t.updated_at DESC
         LIMIT ?`,
      )
      .all(limit) as Array<Record<string, unknown>>;

    const threads: DiscoveredT3Thread[] = threadRows
      .filter((r) => r.thread_id)
      .map((r) => {
        const tid = String(r.thread_id);
        let model: string | null = null;
        if (typeof r.payload_json === "string") {
          try {
            const payload = JSON.parse(r.payload_json) as {
              modelSelection?: { model?: string };
              model?: string;
            };
            model = payload.modelSelection?.model ?? payload.model ?? null;
          } catch {
            // ignore
          }
        }
        return {
          thread_id: tid,
          project_id: String(r.project_id || ""),
          project_title: r.project_title == null ? null : String(r.project_title),
          workspace_root: r.workspace_root == null ? null : String(r.workspace_root),
          title: r.title == null || String(r.title).trim() === "" ? null : String(r.title).trim(),
          provider_instance_id:
            r.provider_instance_id != null
              ? String(r.provider_instance_id)
              : r.default_provider != null
                ? String(r.default_provider)
                : null,
          model,
          status: threadActiveStatus.get(tid) ?? "idle",
          updated_at: String(r.updated_at || new Date().toISOString()),
        };
      });

    return { projects, threads, bindings };
  } catch {
    return { projects: [], threads: [], bindings: [] };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

function runT3Command(params: {
  t3Cmd: string;
  isWindowsBatch: boolean;
  /** .cmd 外壳解析结果；有值就直接调 exe（带上外壳 set 的环境变量），不经 cmd.exe。 */
  shim?: WindowsShim | null;
  args: string[];
  stdinText?: string;
  timeoutMs: number;
}): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const shim = params.isWindowsBatch ? params.shim ?? null : null;
    const bin = shim
      ? shim.command
      : params.isWindowsBatch
        ? "cmd.exe"
        : params.t3Cmd;
    const finalArgs = shim
      ? [...shim.prefixArgs, ...params.args]
      : params.isWindowsBatch
        ? ["/d", "/c", params.t3Cmd, ...params.args]
        : params.args;

    const child = spawn(bin, finalArgs, {
      // 外壳里 set 的变量（如 ELECTRON_RUN_AS_NODE）要在清理环境之后再加上
      env: buildCleanChildEnv(shim ? shim.env : undefined),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    let stdout = "";
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill();
      } catch {
        // ignore
      }
      reject(new Error(`t3 command timed out after ${params.timeoutMs}ms`));
    }, params.timeoutMs);

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (d) => {
      stdout += d;
    });
    child.stderr?.on("data", (d) => {
      stderr += d;
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });

    try {
      if (params.stdinText !== undefined) {
        child.stdin?.write(params.stdinText, "utf8");
      }
      child.stdin?.end();
    } catch (err) {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    }
  });
}

/** 解析 .cmd 外壳；解析失败返回 forCmd=true，调用方要用严格规则校验参数。 */
function planT3Launch(cmd: { command: string; isWindowsBatch: boolean }): {
  shim: WindowsShim | null;
  forCmd: boolean;
} {
  if (!cmd.isWindowsBatch) return { shim: null, forCmd: false };
  const shim = parseWindowsShim(cmd.command);
  return { shim, forCmd: shim === null };
}

function parseJsonObjectFromOutput(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    // Try last JSON line if CLI printed logs before JSON
    const lines = trimmed.split(/\r?\n/).reverse();
    for (const line of lines) {
      const l = line.trim();
      if (l.startsWith("{") && l.endsWith("}")) {
        try {
          return JSON.parse(l) as Record<string, unknown>;
        } catch {
          // continue
        }
      }
    }
    return null;
  }
}

/**
 * First-class native T3 Code adapter:
 * - Push/Wake: uses official `t3 thread send <threadId> - --json` via lossless UTF-8 stdin.
 *   Idle threads wake immediately in T3 Code UI; busy threads queue cleanly for the next turn.
 * - Spawn: uses official `t3 thread start <project> - --json [--title ...] [--provider ...] [--model ...]`
 *   via lossless UTF-8 stdin.
 * - Discovery: read-only scan of `~/.t3/userdata/statev2.sqlite` for projects, threads, and
 *   `nativeThreadRef` provider bindings (preventing duplicate ghost peers and promoting inner
 *   provider calls to first-class `t3code:<appThreadId>` identity).
 */
export class T3CodeAdapter implements AgentAdapter {
  readonly kind = "t3code" as const;
  private readonly overrideCmd?: string;
  private readonly overrideHome?: string;
  private readonly timeoutMs: number;

  constructor(options?: T3CodeAdapterOptions) {
    this.overrideCmd = options?.t3Cmd;
    this.overrideHome = options?.t3Home;
    this.timeoutMs = options?.timeoutMs ?? 25_000;
  }

  private getCmd() {
    return resolveT3Cmd(this.overrideCmd);
  }

  canPush(peer: Peer): boolean {
    if (peer.agent_kind !== "t3code") return false;
    if (peer.native_id.trim().length === 0) return false;
    return this.getCmd().exists;
  }

  canSpawn(): boolean {
    return this.getCmd().exists;
  }

  async push(
    peer: Peer,
    message: Message,
    fromPeer: Peer | null,
  ): Promise<PushResult> {
    const cmd = this.getCmd();
    if (!cmd.exists) {
      return {
        ok: false,
        channel: "t3code:unavailable",
        error: `T3 Code CLI (${cmd.command}) not found.`,
      };
    }

    const launch = planT3Launch(cmd);
    try {
      assertSafeId(peer.native_id, { forCmd: launch.forCmd, label: "native_id" });
    } catch (err) {
      return {
        ok: false,
        channel: "t3code:thread-send",
        error: err instanceof Error ? err.message : String(err),
      };
    }

    const envelope = formatFullEnvelope(message, fromPeer, peer);
    const args = ["thread", "send", peer.native_id, "-", "--json"];
    if (this.overrideHome) {
      args.push("--base-dir", this.overrideHome);
    }

    try {
      const res = await runT3Command({
        t3Cmd: cmd.command,
        isWindowsBatch: cmd.isWindowsBatch,
        shim: launch.shim,
        args,
        stdinText: envelope,
        timeoutMs: this.timeoutMs,
      });

      if (res.code === 0) {
        return {
          ok: true,
          channel: "t3code:thread-send",
          detail: (res.stdout || res.stderr || "sent").trim().slice(0, 500),
        };
      }

      const detail = [res.stderr, res.stdout]
        .filter((s) => s.trim().length > 0)
        .join(" | ")
        .trim()
        .slice(0, 800);
      return {
        ok: false,
        channel: "t3code:thread-send",
        error:
          detail ||
          `t3 thread send exited with code ${res.code} (is T3 Code desktop/server running?)`,
      };
    } catch (err) {
      return {
        ok: false,
        channel: "t3code:thread-send",
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async spawn(params: {
    native_project_id: string;
    workspace_path?: string | null;
    title?: string | null;
    provider?: string | null;
    model?: string | null;
    message: Message;
    fromPeer: Peer | null;
    project_name: string;
    alias?: string | null;
  }): Promise<SpawnAdapterResult> {
    const cmd = this.getCmd();
    if (!cmd.exists) {
      return {
        ok: false,
        channel: "t3code:thread-start",
        error: `T3 Code CLI (${cmd.command}) not found.`,
      };
    }

    const targetProject =
      params.native_project_id?.trim() || params.workspace_path?.trim();
    if (!targetProject) {
      return {
        ok: false,
        channel: "t3code:thread-start",
        error: "Missing target T3 Code project_id or workspace_path.",
      };
    }

    // 执行前校验：项目 id（UUID）、model；回退用 workspace_path 时只挡命令行元字符
    const launch = planT3Launch(cmd);
    try {
      if (params.native_project_id?.trim()) {
        assertSafeId(targetProject, { forCmd: launch.forCmd, label: "native_project_id" });
      } else if (
        targetProject.startsWith("-") ||
        (launch.forCmd && /[\r\n%^&|<>!"`]/.test(targetProject))
      ) {
        throw new Error("Invalid workspace_path for T3 Code spawn.");
      }
      if (params.model?.trim()) assertSafeModel(params.model.trim());
    } catch (err) {
      return {
        ok: false,
        channel: "t3code:thread-start",
        error: err instanceof Error ? err.message : String(err),
      };
    }

    const promptText = formatSpawnPromptFull({
      agentKind: "t3code",
      message: params.message,
      fromPeer: params.fromPeer,
      projectName: params.project_name,
      alias: params.alias,
    });

    const args: string[] = ["thread", "start"];
    if (this.overrideHome) {
      args.push("--base-dir", this.overrideHome);
    }
    const cleanTitle = sanitizeCliFlagValue(
      params.title?.trim() || params.message.subject || "",
      80,
    );
    // 开头的 - 去掉，免得被 t3 当成命令行选项
    const safeTitle = cleanTitle.replace(/^-+/, "").trim();
    if (safeTitle) {
      args.push("--title", safeTitle);
    }
    if (params.provider?.trim()) {
      const provider = sanitizeCliFlagValue(params.provider, 40);
      try {
        assertSafeId(provider, { forCmd: true });
      } catch (err) {
        throw new Error(`Invalid T3 provider "${provider}": ${err instanceof Error ? err.message : String(err)}`);
      }
      args.push("--provider", provider);
    }
    if (params.model?.trim()) {
      args.push("--model", params.model.trim());
    }
    args.push("--json", targetProject, "-");

    try {
      const res = await runT3Command({
        t3Cmd: cmd.command,
        isWindowsBatch: cmd.isWindowsBatch,
        shim: launch.shim,
        args,
        stdinText: promptText,
        timeoutMs: this.timeoutMs,
      });

      if (res.code !== 0) {
        const detail = [res.stderr, res.stdout]
          .filter((s) => s.trim().length > 0)
          .join(" | ")
          .trim()
          .slice(0, 800);
        return {
          ok: false,
          channel: "t3code:thread-start",
          error: detail || `t3 thread start exited with code ${res.code}`,
        };
      }

      const parsed = parseJsonObjectFromOutput(res.stdout);
      const threadId =
        (typeof parsed?.threadId === "string" && parsed.threadId.trim()) ||
        (typeof parsed?.thread_id === "string" && parsed.thread_id.trim()) ||
        (typeof parsed?.id === "string" && parsed.id.trim()) ||
        res.stdout.trim().split(/\r?\n/).pop()?.trim() ||
        "";

      if (!threadId || threadId.startsWith("{")) {
        return {
          ok: false,
          channel: "t3code:thread-start",
          error: `t3 thread start did not return a threadId: ${res.stdout.slice(0, 400)}`,
        };
      }

      return {
        ok: true,
        native_id: threadId,
        channel: "t3code:thread-start",
        detail: `Started T3 Code thread ${threadId} in project ${targetProject}`,
      };
    } catch (err) {
      return {
        ok: false,
        channel: "t3code:thread-start",
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
