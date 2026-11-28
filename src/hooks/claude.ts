import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  cleanWindowsExtendedPath,
  formatFullEnvelope,
  getNuntiaHome,
  NuntiaStore,
  readLiveClaudeSessions,
  type ClaudeHookInput,
  type Peer,
} from "../core/index.js";

async function readStdinText(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8").trim();
}

function writeJson(obj: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

export function isClaudeSubagentOrWorker(
  input: ClaudeHookInput,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (env.AGENT_TEAM_WORKER === "1" || env.CHORUS_WORKER === "1") {
    return true;
  }
  if (input.agent_id?.trim() || input.parent_agent_id?.trim()) {
    return true;
  }
  const tp = input.transcript_path?.replace(/\\/g, "/").toLowerCase() ?? "";
  if (tp.includes("/subagents/")) {
    return true;
  }
  return false;
}

function getWatcherGenPath(sessionId: string): string {
  const safeId = sessionId.replace(/[^a-zA-Z0-9._-]+/g, "_");
  const dir = path.join(getNuntiaHome(), "watchers");
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `claude-${safeId}.gen`);
}

function bumpWatcherGen(sessionId: string): string {
  const token = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  try {
    fs.writeFileSync(getWatcherGenPath(sessionId), token, "utf8");
  } catch {
    // Non-fatal
  }
  return token;
}

function readWatcherGen(sessionId: string): string | null {
  try {
    return fs.readFileSync(getWatcherGenPath(sessionId), "utf8").trim() || null;
  } catch {
    return null;
  }
}

function clearWatcherGen(sessionId: string): void {
  try {
    fs.rmSync(getWatcherGenPath(sessionId), { force: true });
  } catch {
    // Ignore
  }
}

function appendEnvFileIfPresent(
  peer: Peer,
  env: NodeJS.ProcessEnv,
): void {
  const envFile = env.CLAUDE_ENV_FILE?.trim();
  if (!envFile) return;
  try {
    const safePeerId = peer.peer_id.replace(/["$`\\]/g, "");
    const safeKind = peer.agent_kind.replace(/["$`\\]/g, "");
    const lines =
      `export NUNTIA_SESSION_ID="${safePeerId}"\n` +
      `export NUNTIA_DEFAULT_AGENT="${safeKind}"\n`;
    fs.appendFileSync(envFile, lines, "utf8");
  } catch {
    // Non-fatal if CLAUDE_ENV_FILE is unwritable
  }
}

function registerClaudeFromHook(
  store: NuntiaStore,
  input: ClaudeHookInput,
  status: "active" | "idle",
  env: NodeJS.ProcessEnv = process.env,
): Peer | null {
  const sessionId =
    input.session_id?.trim() || env.CLAUDE_SESSION_ID?.trim() || "";
  const envT3ThreadId = env.T3CODE_THREAD_ID?.trim();
  if (!sessionId && !envT3ThreadId) return null;

  const cwd = cleanWindowsExtendedPath(input.cwd ?? null);
  const promptText = input.prompt ?? input.user_prompt ?? undefined;

  // Zero-latency promotion when running inside a T3 Code hosted Claude thread
  if (envT3ThreadId) {
    const owner = store.upsertPeer({
      agent_kind: "t3code",
      native_id: envT3ThreadId,
      workspace_path: cwd,
      cwd,
      last_user_input: promptText,
      model: input.model ?? undefined,
      status,
      metadata: {
        hostedProvider: "claude",
        hostedNativeId: sessionId || null,
      },
    });
    if (sessionId && sessionId !== envT3ThreadId) {
      store.upsertPeerBinding("claude", sessionId, owner.peer_id);
    }
    return owner;
  }

  // Promote if pre-bound to a T3 Code owner thread
  const t3Owner = sessionId
    ? store.resolveOwnerPeerForProvider(sessionId, "claude")
    : null;
  if (t3Owner) {
    return store.upsertPeer({
      agent_kind: "t3code",
      native_id: t3Owner.native_id,
      last_user_input: promptText,
      model: input.model ?? undefined,
      status,
      metadata: {
        hostedProvider: "claude",
        hostedNativeId: sessionId,
      },
    });
  }

  if (!sessionId) return null;

  const peer = store.upsertPeer({
    agent_kind: "claude",
    native_id: sessionId,
    workspace_path: cwd,
    cwd,
    model: input.model ?? null,
    last_user_input: promptText,
    status,
    metadata: {
      transcriptPath: input.transcript_path ?? null,
      source: input.source ?? null,
      permissionMode: input.permission_mode ?? null,
    },
  });

  if (cwd) {
    store.upsertProject({
      project_name: peer.project_name,
      agent_kind: "claude",
      native_project_id: cwd,
      workspace_path: cwd,
    });
  }

  return peer;
}

function drainQueuedMessagesAsEnvelopes(
  store: NuntiaStore,
  peer: Peer,
  hookLabel: string,
  onlyWakeModes = false,
): string[] {
  const pending = store.getInbox(peer.peer_id, {
    statuses: ["queued"],
    delivery_modes: onlyWakeModes ? ["wake", "interrupt"] : undefined,
    limit: 10,
  });

  if (pending.length === 0) return [];

  const blocks: string[] = [];
  for (const msg of pending) {
    // 先原子认领（queued -> delivered），认领失败说明别人已经拿走，不再注入
    const claimed = store.claimQueuedAsDelivered(
      msg.msg_id,
      `claude:hook(${hookLabel})`,
      "Injected by Claude Code lifecycle hook",
    );
    if (!claimed) continue;
    const fromPeer = store.getPeerById(claimed.from_peer_id);
    blocks.push(formatFullEnvelope(claimed, fromPeer, peer));
  }
  return blocks;
}

export interface ClaudeHookResult {
  output: Record<string, unknown>;
  exitCode: number;
  stderr?: string;
}

export async function handleClaudeHook(
  eventArg: string,
  rawStdin: string,
  options?: {
    store?: NuntiaStore;
    env?: NodeJS.ProcessEnv;
    configDir?: string;
    isPidAlive?: (pid: number) => boolean;
    pollMs?: number;
    maxWaitMs?: number;
    onAsyncStart?: (payload: { async: true; asyncTimeout: number }) => void;
  },
): Promise<ClaudeHookResult> {
  const env = options?.env ?? process.env;
  let input: ClaudeHookInput = {};
  if (rawStdin.trim().length > 0) {
    try {
      input = JSON.parse(rawStdin) as ClaudeHookInput;
    } catch {
      return { output: {}, exitCode: 0 };
    }
  }

  if (isClaudeSubagentOrWorker(input, env)) {
    return { output: {}, exitCode: 0 };
  }

  const event = (eventArg || input.hook_event_name || "").toLowerCase();
  const store = options?.store ?? new NuntiaStore();
  const shouldClose = !options?.store;

  try {
    if (event === "session-start" || event === "sessionstart") {
      const sid = input.session_id?.trim() || env.CLAUDE_SESSION_ID?.trim();
      if (sid) bumpWatcherGen(sid);

      const peer = registerClaudeFromHook(store, input, "active", env);
      if (!peer) return { output: {}, exitCode: 0 };

      appendEnvFileIfPresent(peer, env);

      const parts: string[] = [
        `[Nuntia Identity] peer_id="${peer.peer_id}" handle="@${peer.qualified_alias}" project="${peer.project_name}" session_id="${peer.native_id}" workspace="${peer.workspace_path ?? ""}". Pass session_id="${peer.peer_id}" (agent_kind="${peer.agent_kind}") when calling nuntia_* MCP tools.`,
      ];

      const pendingEnvelopes = drainQueuedMessagesAsEnvelopes(
        store,
        peer,
        "session-start",
        false,
      );
      if (pendingEnvelopes.length > 0) {
        parts.push(
          `You have ${pendingEnvelopes.length} pending Nuntia message(s):\n\n${pendingEnvelopes.join("\n\n---\n\n")}`,
        );
      }

      return {
        output: {
          hookSpecificOutput: {
            hookEventName: "SessionStart",
            additionalContext: parts.join("\n\n"),
          },
        },
        exitCode: 0,
      };
    }

    if (event === "user-prompt-submit" || event === "userpromptsubmit") {
      const sid = input.session_id?.trim() || env.CLAUDE_SESSION_ID?.trim();
      if (sid) bumpWatcherGen(sid);

      const peer = registerClaudeFromHook(store, input, "active", env);
      if (!peer) return { output: {}, exitCode: 0 };

      const pendingEnvelopes = drainQueuedMessagesAsEnvelopes(
        store,
        peer,
        "user-prompt-submit",
        false,
      );
      if (pendingEnvelopes.length === 0) {
        return { output: {}, exitCode: 0 };
      }

      return {
        output: {
          hookSpecificOutput: {
            hookEventName: "UserPromptSubmit",
            additionalContext: `[Nuntia Inbox Delivery] ${pendingEnvelopes.length} queued message(s) arrived for @${peer.qualified_alias}:\n\n${pendingEnvelopes.join("\n\n---\n\n")}`,
          },
        },
        exitCode: 0,
      };
    }

    if (event === "stop") {
      const peer = registerClaudeFromHook(store, input, "idle", env);
      if (!peer) return { output: {}, exitCode: 0 };

      if (input.stop_hook_active) {
        return { output: {}, exitCode: 0 };
      }

      const pendingEnvelopes = drainQueuedMessagesAsEnvelopes(
        store,
        peer,
        "stop",
        true,
      );
      if (pendingEnvelopes.length === 0) {
        return { output: {}, exitCode: 0 };
      }

      return {
        output: {
          decision: "block",
          reason: `[Nuntia Mid-Turn Delivery] ${pendingEnvelopes.length} message(s) arrived while you were busy:\n\n${pendingEnvelopes.join("\n\n---\n\n")}`,
        },
        exitCode: 0,
      };
    }

    if (event === "stop-rewake") {
      const sid = input.session_id?.trim() || env.CLAUDE_SESSION_ID?.trim();
      const envEntry = env.CLAUDE_CODE_ENTRYPOINT?.trim().toLowerCase() ?? "";
      if (
        !sid ||
        input.stop_hook_active ||
        env.NUNTIA_CLAUDE_REWAKE === "0" ||
        envEntry === "sdk-cli" ||
        envEntry === "sdk-ts" ||
        envEntry === "sdk-py"
      ) {
        return { output: {}, exitCode: 0 };
      }

      // Only watch live interactive UI sessions (`cli` / `claude-desktop`), never `-p` (`sdk-cli`)
      const liveMatch = readLiveClaudeSessions({
        configDir: options?.configDir,
        isPidAlive: options?.isPidAlive,
      }).find((s) => s.sessionId === sid);
      const liveEntry = liveMatch?.entrypoint?.trim().toLowerCase() ?? "";
      if (
        !liveMatch ||
        liveMatch.kind !== "interactive" ||
        (liveEntry !== "cli" && liveEntry !== "claude-desktop")
      ) {
        return { output: {}, exitCode: 0 };
      }

      const peer = registerClaudeFromHook(store, input, "idle", env);
      if (!peer) return { output: {}, exitCode: 0 };

      const myToken = bumpWatcherGen(sid);
      const pollMs = Math.max(25, options?.pollMs ?? 400);
      const maxWaitMs = Math.max(pollMs, options?.maxWaitMs ?? 240_000);
      options?.onAsyncStart?.({ async: true, asyncTimeout: maxWaitMs + 10_000 });
      const deadline = Date.now() + maxWaitMs;
      let ticks = 0;

      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, pollMs));
        if (readWatcherGen(sid) !== myToken) {
          return { output: {}, exitCode: 0 };
        }
        ticks += 1;
        if (ticks % 10 === 0) {
          const checkPid = options?.isPidAlive;
          const stillLive = checkPid
            ? checkPid(liveMatch.pid)
            : readLiveClaudeSessions({ configDir: options?.configDir }).some(
                (s) => s.sessionId === sid,
              );
          if (!stillLive) {
            return { output: {}, exitCode: 0 };
          }
        }

        const pendingEnvelopes = drainQueuedMessagesAsEnvelopes(
          store,
          peer,
          "stop-rewake",
          true,
        );
        if (pendingEnvelopes.length > 0) {
          return {
            output: {},
            exitCode: 2,
            stderr: `[Nuntia Async Wake] ${pendingEnvelopes.length} new message(s) arrived for @${peer.qualified_alias}:\n\n${pendingEnvelopes.join("\n\n---\n\n")}\n`,
          };
        }
      }

      return { output: {}, exitCode: 0 };
    }

    if (event === "session-end" || event === "sessionend") {
      const sid = input.session_id?.trim() || env.CLAUDE_SESSION_ID?.trim();
      if (sid) clearWatcherGen(sid);
      registerClaudeFromHook(store, input, "idle", env);
      return { output: {}, exitCode: 0 };
    }

    return { output: {}, exitCode: 0 };
  } catch {
    return { output: {}, exitCode: 0 };
  } finally {
    if (shouldClose) {
      store.close();
    }
  }
}

async function main() {
  const eventArg = process.argv[2] ?? "";
  const raw = await readStdinText();
  let announcedAsync = false;
  const res = await handleClaudeHook(eventArg, raw, {
    onAsyncStart: (payload) => {
      announcedAsync = true;
      writeJson(payload);
    },
  });
  if (res.stderr) {
    process.stderr.write(res.stderr);
  }
  if (res.exitCode === 0 && !announcedAsync) {
    writeJson(res.output);
  }
  process.exit(res.exitCode);
}

const isDirectRun =
  process.argv[1] &&
  (process.argv[1].endsWith("claude-hook-runner.mjs") ||
    process.argv[1].endsWith("claude.ts"));

if (isDirectRun) {
  main().catch(() => {
    writeJson({});
    process.exit(0);
  });
}
