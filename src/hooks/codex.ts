import {
  cleanWindowsExtendedPath,
  formatFullEnvelope,
  NuntiaStore,
  type CodexHookInput,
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

function registerCodexFromHook(
  store: NuntiaStore,
  input: CodexHookInput,
  status: "active" | "idle",
): Peer | null {
  const sessionId =
    input.session_id?.trim() ||
    process.env.CODEX_THREAD_ID?.trim() ||
    process.env.CODEX_SESSION_ID?.trim();
  const envT3ThreadId = process.env.T3CODE_THREAD_ID?.trim();
  if (!sessionId && !envT3ThreadId) return null;

  const cwd = cleanWindowsExtendedPath(input.cwd ?? null);

  // Zero-latency promotion when running inside a T3 Code hosted Codex thread
  if (envT3ThreadId) {
    const owner = store.upsertPeer({
      agent_kind: "t3code",
      native_id: envT3ThreadId,
      workspace_path: cwd,
      cwd,
      last_user_input: input.prompt ?? undefined,
      model: input.model ?? undefined,
      status,
      metadata: {
        hostedProvider: "codex",
        hostedNativeId: sessionId ?? null,
      },
    });
    if (sessionId && sessionId !== envT3ThreadId) {
      store.upsertPeerBinding("codex", sessionId, owner.peer_id);
    }
    return owner;
  }

  // If this Codex thread is hosted inside a T3 Code thread, promote identity to `t3code:<appThreadId>`
  const t3Owner = sessionId
    ? store.resolveOwnerPeerForProvider(sessionId, "codex")
    : null;
  if (t3Owner) {
    return store.upsertPeer({
      agent_kind: "t3code",
      native_id: t3Owner.native_id,
      last_user_input: input.prompt ?? undefined,
      model: input.model ?? undefined,
      status,
      metadata: {
        hostedProvider: "codex",
        hostedNativeId: sessionId,
      },
    });
  }

  if (!sessionId) return null;

  const peer = store.upsertPeer({
    agent_kind: "codex",
    native_id: sessionId,
    workspace_path: cwd,
    cwd,
    model: input.model ?? null,
    last_user_input: input.prompt ?? undefined,
    status,
    metadata: {
      transcriptPath: input.transcript_path ?? null,
      source: input.source ?? null,
    },
  });

  if (cwd) {
    store.upsertProject({
      project_name: peer.project_name,
      agent_kind: "codex",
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
      `codex:hook(${hookLabel})`,
      "Injected by Codex lifecycle hook",
    );
    if (!claimed) continue;
    const fromPeer = store.getPeerById(claimed.from_peer_id);
    blocks.push(formatFullEnvelope(claimed, fromPeer, peer));
  }
  return blocks;
}

export async function handleCodexHook(
  eventArg: string,
  rawStdin: string,
  storeOverride?: NuntiaStore,
): Promise<Record<string, unknown>> {
  if (process.env.AGENT_TEAM_WORKER === "1" || process.env.CHORUS_WORKER === "1") {
    return {};
  }
  let input: CodexHookInput = {};
  if (rawStdin.trim().length > 0) {
    try {
      input = JSON.parse(rawStdin) as CodexHookInput;
    } catch {
      return {};
    }
  }

  const event = (eventArg || input.hook_event_name || "").toLowerCase();
  const store = storeOverride ?? new NuntiaStore();
  const shouldClose = !storeOverride;

  try {
    if (event === "session-start" || event === "sessionstart") {
      const peer = registerCodexFromHook(store, input, "active");
      if (!peer) return {};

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
        hookSpecificOutput: {
          hookEventName: "SessionStart",
          additionalContext: parts.join("\n\n"),
        },
      };
    }

    if (event === "user-prompt-submit" || event === "userpromptsubmit") {
      const peer = registerCodexFromHook(store, input, "active");
      if (!peer) return {};

      const pendingEnvelopes = drainQueuedMessagesAsEnvelopes(
        store,
        peer,
        "user-prompt-submit",
        false,
      );
      if (pendingEnvelopes.length === 0) {
        return {};
      }

      return {
        hookSpecificOutput: {
          hookEventName: "UserPromptSubmit",
          additionalContext: `[Nuntia Inbox Delivery] ${pendingEnvelopes.length} queued message(s) arrived for @${peer.qualified_alias}:\n\n${pendingEnvelopes.join("\n\n---\n\n")}`,
        },
      };
    }

    if (event === "stop") {
      const peer = registerCodexFromHook(store, input, "idle");
      if (!peer) return {};

      if (input.stop_hook_active) {
        return {};
      }

      const pendingEnvelopes = drainQueuedMessagesAsEnvelopes(
        store,
        peer,
        "stop",
        true,
      );
      if (pendingEnvelopes.length === 0) {
        return {};
      }

      return {
        decision: "block",
        reason: `[Nuntia Mid-Turn Delivery] ${pendingEnvelopes.length} message(s) arrived while you were busy:\n\n${pendingEnvelopes.join("\n\n---\n\n")}`,
      };
    }

    return {};
  } catch {
    return {};
  } finally {
    if (shouldClose) {
      store.close();
    }
  }
}

async function main() {
  const eventArg = process.argv[2] ?? "";
  const raw = await readStdinText();
  const output = await handleCodexHook(eventArg, raw);
  writeJson(output);
}

const isDirectRun =
  process.argv[1] &&
  (process.argv[1].endsWith("codex-hook-runner.mjs") ||
    process.argv[1].endsWith("codex.ts"));

if (isDirectRun) {
  main().catch(() => {
    writeJson({});
  });
}
