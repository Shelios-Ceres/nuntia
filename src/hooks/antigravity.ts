import {
  AdapterRegistry,
  AntigravityAdapter,
  formatFullEnvelope,
  isIsolatedAntigravityEnv,
  NuntiaRelay,
  NuntiaStore,
  type AntigravityHookInput,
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

function registerFromHook(
  store: NuntiaStore,
  input: AntigravityHookInput,
  status: "active" | "idle",
): Peer | null {
  const convId = input.conversationId?.trim();
  const envT3ThreadId = process.env.T3CODE_THREAD_ID?.trim();
  if (!convId && !envT3ThreadId) return null;

  const workspacePath =
    Array.isArray(input.workspacePaths) && input.workspacePaths.length > 0
      ? input.workspacePaths[0]
      : (input.cwd ?? null);

  // Zero-latency promotion when running inside T3 Code's isolated Antigravity ACP profile
  if (envT3ThreadId) {
    const owner = store.upsertPeer({
      agent_kind: "t3code",
      native_id: envT3ThreadId,
      workspace_path: workspacePath,
      cwd: input.cwd ?? null,
      last_user_input: input.lastUserInput ?? undefined,
      model: input.modelName ?? undefined,
      status,
      metadata: {
        hostedProvider: "antigravity",
        hostedNativeId: convId ?? null,
        transcriptPath: input.transcriptPath ?? null,
      },
    });
    if (convId && convId !== envT3ThreadId) {
      store.upsertPeerBinding("antigravity", convId, owner.peer_id);
    }
    return owner;
  }

  // If this Antigravity conversation is hosted inside a T3 Code thread,
  // refresh and return the owning `t3code:<appThreadId>` peer instead of creating a ghost duplicate.
  const t3Owner = convId
    ? store.resolveOwnerPeerForProvider(convId, "antigravity")
    : null;
  if (t3Owner) {
    return store.upsertPeer({
      agent_kind: "t3code",
      native_id: t3Owner.native_id,
      last_user_input: input.lastUserInput ?? undefined,
      model: input.modelName ?? undefined,
      status,
      metadata: {
        hostedProvider: "antigravity",
        hostedNativeId: convId,
      },
    });
  }

  if (!convId) return null;

  return store.upsertPeer({
    agent_kind: "antigravity",
    native_id: convId,
    workspace_path: workspacePath,
    cwd: input.cwd ?? null,
    model: input.modelName ?? null,
    last_user_input: input.lastUserInput ?? undefined,
    status,
    metadata: {
      workspacePaths: input.workspacePaths ?? [],
      transcriptPath: input.transcriptPath ?? null,
      artifactDirectoryPath: input.artifactDirectoryPath ?? null,
      hookHasAgentApiEnv: Boolean(process.env.ANTIGRAVITY_LS_ADDRESS),
    },
  });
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
      `antigravity:hook(${hookLabel})`,
      "Injected by Antigravity lifecycle hook",
    );
    if (!claimed) continue;
    const fromPeer = store.getPeerById(claimed.from_peer_id);
    blocks.push(formatFullEnvelope(claimed, fromPeer, peer));
  }
  return blocks;
}

/** hook 里 flush 的总时长上限（Antigravity hook 超时 10-15 秒）；超时剩下的留给 sidecar dispatcher。 */
const HOOK_FLUSH_BUDGET_MS = 4000;
/** 预算只在两条消息之间检查，所以单次推送的超时也压低：最坏约 4 + 4 = 8 秒。 */
const HOOK_PUSH_TIMEOUT_MS = 4000;

async function flushOutboundIfPossible(
  store: NuntiaStore,
  currentPeerId?: string,
): Promise<void> {
  if (!process.env.ANTIGRAVITY_LS_ADDRESS || isIsolatedAntigravityEnv()) return;
  const pending = store.getPendingWakeMessages("antigravity", 10);
  if (pending.length === 0) return;
  const relay = new NuntiaRelay({
    store,
    adapters: new AdapterRegistry([new AntigravityAdapter({ timeoutMs: HOOK_PUSH_TIMEOUT_MS })]),
  });
  await relay.flushPending("antigravity", {
    excludeToPeerId: currentPeerId,
    maxMs: HOOK_FLUSH_BUDGET_MS,
  });
}

export async function handleAntigravityHook(
  eventArg: string,
  rawStdin: string,
  storeOverride?: NuntiaStore,
): Promise<Record<string, unknown>> {
  let input: AntigravityHookInput = {};
  if (rawStdin.trim().length > 0) {
    try {
      input = JSON.parse(rawStdin) as AntigravityHookInput;
    } catch {
      return eventArg === "stop" ? { decision: "stop" } : {};
    }
  }

  const event = (eventArg || input.hookEventName || "").toLowerCase();
  const store = storeOverride ?? new NuntiaStore();
  const shouldClose = !storeOverride;

  try {
    if (event === "post-tool-use" || event === "posttooluse") {
      const peer = input.conversationId
        ? registerFromHook(store, input, "active")
        : null;
      await flushOutboundIfPossible(store, peer?.peer_id);
      return {};
    }

    if (event === "session-start" || event === "sessionstart") {
      const peer = registerFromHook(store, input, "active");
      if (!peer) return {};

      const injectSteps: Array<Record<string, unknown>> = [
        {
          systemMessage: {
            systemMessage: `[Nuntia Identity] peer_id="${peer.peer_id}" handle="@${peer.qualified_alias}" project="${peer.project_name}" conversation_id="${peer.native_id}" workspace="${peer.workspace_path ?? ""}". Pass session_id="${peer.peer_id}" when calling nuntia_* MCP tools.`,
          },
        },
      ];

      const pendingEnvelopes = drainQueuedMessagesAsEnvelopes(
        store,
        peer,
        "session-start",
        false,
      );
      if (pendingEnvelopes.length > 0) {
        injectSteps.push({
          systemMessage: {
            systemMessage: `You have ${pendingEnvelopes.length} pending Nuntia message(s):\n\n${pendingEnvelopes.join("\n\n---\n\n")}`,
          },
        });
      }

      return { injectSteps };
    }

    if (event === "pre-invocation" || event === "preinvocation") {
      const peer = registerFromHook(store, input, "active");
      if (!peer) return {};

      await flushOutboundIfPossible(store, peer.peer_id);

      const pendingEnvelopes = drainQueuedMessagesAsEnvelopes(
        store,
        peer,
        "pre-invocation",
        false,
      );
      if (pendingEnvelopes.length === 0) {
        return {};
      }

      return {
        injectSteps: [
          {
            systemMessage: {
              systemMessage: `[Nuntia Inbox Delivery] ${pendingEnvelopes.length} queued message(s) arrived for @${peer.qualified_alias}:\n\n${pendingEnvelopes.join("\n\n---\n\n")}`,
            },
          },
        ],
      };
    }

    if (event === "stop") {
      const peer = registerFromHook(store, input, "idle");
      if (!peer) return { decision: "stop" };

      await flushOutboundIfPossible(store, peer.peer_id);

      if (input.continuationActive) {
        return { decision: "stop" };
      }

      if (input.terminationReason && input.terminationReason !== "NO_TOOL_CALL") {
        return { decision: "stop" };
      }

      const pendingEnvelopes = drainQueuedMessagesAsEnvelopes(
        store,
        peer,
        "stop",
        true,
      );
      if (pendingEnvelopes.length === 0) {
        return { decision: "stop" };
      }

      return {
        decision: "continue",
        reason: `[Nuntia Mid-Turn Delivery] ${pendingEnvelopes.length} message(s) arrived while you were busy:\n\n${pendingEnvelopes.join("\n\n---\n\n")}`,
      };
    }

    return {};
  } catch {
    return event === "stop" ? { decision: "stop" } : {};
  } finally {
    if (shouldClose) {
      store.close();
    }
  }
}

async function main() {
  const eventArg = process.argv[2] ?? "";
  const raw = await readStdinText();
  const output = await handleAntigravityHook(eventArg, raw);
  writeJson(output);
}

const isDirectRun =
  process.argv[1] &&
  (process.argv[1].endsWith("hook-runner.mjs") ||
    process.argv[1].endsWith("antigravity.ts"));

if (isDirectRun) {
  main().catch(() => {
    writeJson({});
  });
}
