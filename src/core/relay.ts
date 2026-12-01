import fs from "node:fs";
import path from "node:path";
import {
  AntigravityAdapter,
  readAntigravityConversationState,
  type AntigravityConversationState,
} from "../adapters/antigravity.js";
import {
  discoverClaudeSessions,
  resolveClaudePermissionMode,
} from "../adapters/claude.js";
import {
  cleanWindowsExtendedPath,
  discoverCodexThreads,
} from "../adapters/codex.js";
import { AdapterRegistry } from "../adapters/registry.js";
import {
  canonicalPeerId,
  deriveProjectName,
  formatQualifiedAlias,
  isInactivePeerStatus,
  NuntiaStore,
  parseAgentAddress,
  parseCanonicalPeerId,
} from "./db.js";
import { isDispatcherAlive } from "./dispatcher.js";
import {
  assertSpawnWorkspaceAllowed,
  assertSpawnWorkspaceNotProtected,
  getNuntiaConfigPath,
  loadNuntiaConfig,
} from "./config.js";
import { assertLocalPath, getNuntiaHome, isRemoteOrDevicePath } from "./paths.js";
import { appendAuditLine } from "./audit.js";

/** 会放宽 Claude 会话权限的模式，spawn 时要记审计日志。 */
const ELEVATED_PERMISSION_MODES = new Set<string>(["bypassPermissions", "auto"]);

function appendSpawnAudit(entry: {
  from: string;
  from_peer_id: string;
  agent_kind: string;
  workspace: string | null;
  permission_mode: string;
  spawn_id: string;
}): boolean {
  return appendAuditLine(entry);
}
import {
  type Attachment,
  isReasoningEffort,
  REASONING_EFFORTS,
  type AgentKind,
  type BroadcastMessageInput,
  type BroadcastResult,
  type ClaudePermissionMode,
  type DeliveryMode,
  type DispatchResult,
  type Thread,
  type Message,
  type Peer,
  type ProjectRecord,
  type ReasoningEffort,
  type ReplyMessageInput,
  type SendMessageInput,
  type SpawnConversationInput,
  type SpawnRequest,
  type SpawnResult,
  type UpsertPeerInput,
  type PushResult,
  HEADLESS_DEFERRED_PREFIX,
  HEADLESS_SKIPPED_PREFIX,
  TARGET_INACTIVE_PREFIX,
  HEADLESS_DEFERRED_REASON,
} from "./types.js";

export interface RelayOptions {
  store?: NuntiaStore;
  adapters?: AdapterRegistry;
  maxThreadHops?: number;
  /** 读 Antigravity 对话状态（archived / gone / active）；默认只读本机数据。测试里换成假的。 */
  antigravityStateReader?: (nativeId: string) => AntigravityConversationState | null;
}

/** delivering 的认领租期：超过这个时间还没收尾，下一次 flush 会把它回收成 queued。 */
export const DELIVERY_LEASE_MS = 2 * 60 * 1000;

const DEFAULT_MAX_THREAD_HOPS = Number(process.env.NUNTIA_MAX_HOPS ?? 8) || 8;

/** T3 Code 支持已移除：t3code 只是库里遗留的旧 peer，只读；任何写入、spawn、以它的身份发消息都拒绝。 */
function assertNotLegacyT3(agentKind: AgentKind | undefined): void {
  if (agentKind === "t3code") {
    throw new Error(
      'T3 Code support has been removed: "t3code" peers are legacy and read-only (they cannot be registered, spawned, or used as a sender).',
    );
  }
}

/** spawn 的初始消息挂在占位收件人 `<kind>:spawning` 名下：这个 id 是保留的，任何人都不能用它注册或当成自己。 */
const RESERVED_NATIVE_IDS = new Set(["spawning"]);
function assertNotReservedNativeId(nativeId: string | undefined | null): void {
  if (nativeId && RESERVED_NATIVE_IDS.has(nativeId.trim().toLowerCase())) {
    throw new Error(`"${nativeId}" is a reserved Nuntia id and cannot be used as a session ID.`);
  }
}

/** 单次调用（一条消息或一次 spawn）的正文加附件，总字节数上限。 */
export const MAX_CALL_PAYLOAD_BYTES = 8 * 1024 * 1024;
/** 一次广播实际写盘的总字节数上限（单条大小 × 收件人数）。 */
export const MAX_BROADCAST_TOTAL_BYTES = 32 * 1024 * 1024;

function payloadBytes(body: string | undefined, attachments: Attachment[] | undefined): number {
  let n = Buffer.byteLength(body ?? "", "utf8");
  for (const a of attachments ?? []) {
    n += Buffer.byteLength(a.content ?? "", "utf8");
    n += Buffer.byteLength(a.path ?? "", "utf8") + Buffer.byteLength(a.label ?? "", "utf8");
  }
  return n;
}

/** 字段各自有上限，但合起来仍可能很大（附件 100 × 1 MB）；按总量再挡一次，免得把磁盘写满。 */
function assertPayloadSize(body: string | undefined, attachments: Attachment[] | undefined, copies = 1): void {
  const one = payloadBytes(body, attachments);
  if (one > MAX_CALL_PAYLOAD_BYTES) {
    throw new Error(
      `Message too large: body + attachments are ${one} bytes, the limit is ${MAX_CALL_PAYLOAD_BYTES} bytes per call. Put large content in a file and attach its path instead.`,
    );
  }
  if (copies > 1 && one * copies > MAX_BROADCAST_TOTAL_BYTES) {
    throw new Error(
      `Broadcast too large: ${one} bytes × ${copies} recipients exceeds ${MAX_BROADCAST_TOTAL_BYTES} bytes. Send a smaller message, fewer recipients, or attach a file path instead.`,
    );
  }
}

/** 去掉推迟标记前缀，只留给人看的原因。 */
function stripDeferPrefix(reason: string): string {
  for (const prefix of [HEADLESS_DEFERRED_PREFIX, HEADLESS_SKIPPED_PREFIX]) {
    if (reason.startsWith(prefix)) return reason.slice(prefix.length);
  }
  return reason;
}

export class NuntiaRelay {
  readonly store: NuntiaStore;
  readonly adapters: AdapterRegistry;
  readonly maxThreadHops: number;

  // Per-peer serialization queue (inspired by Codex App Server per-thread serialization)
  private readonly peerQueues = new Map<string, Promise<unknown>>();

  /** 读 agy 对话状态的函数（测试里可以换掉）。默认只读本机 ~/.gemini/antigravity。 */
  readonly antigravityStateReader: (nativeId: string) => AntigravityConversationState | null;

  constructor(options?: RelayOptions) {
    // 默认只在用默认库（MCP / CLI 的生产路径）时读本机 agy 数据；调用方自己传了 store（测试、嵌入）时
    // 默认“未知”，不去碰真实的 ~/.gemini，也不会把假的会话 id 判成 gone
    this.antigravityStateReader =
      options?.antigravityStateReader ??
      (options?.store ? () => null : (id) => readAntigravityConversationState(id));
    this.store = options?.store ?? new NuntiaStore();
    this.adapters = options?.adapters ?? new AdapterRegistry();
    this.maxThreadHops = options?.maxThreadHops ?? DEFAULT_MAX_THREAD_HOPS;
  }

  close(): void {
    this.store.close();
  }

  registerPeer(input: UpsertPeerInput): Peer {
    assertNotLegacyT3(input.agent_kind);
    assertNotReservedNativeId(input.native_id);
    if (input.alias?.trim()) {
      const conflict = this.store.findAliasConflictForInput(input);
      if (conflict && conflict.agent_kind === "antigravity") {
        this.syncSingleAntigravityPeerState(conflict);
      }
    }
    return this.store.upsertPeer(input);
  }

  resolvePeerIdentityForRegistration(
    sessionOrPeerId: string,
    defaultAgent: AgentKind = "antigravity",
    options?: { explicitAgentKind?: AgentKind },
  ): { agent_kind: AgentKind; native_id: string } {
    const sid = sessionOrPeerId.trim().replace(/^@+/, "");
    if (!sid) {
      throw new Error(
        "Missing session_id / peer_id. Pass your current conversation ID so Nuntia can accurately identify the peer.",
      );
    }

    // 0. 地址（新格式 "<agent>:<项目>/<别名>" 或旧格式 "<项目>/<别名>"）不是 session ID：
    //    只按精确匹配认人，认不出就报错。新格式和 peer_id 形状相同，不这样会注册出幽灵 peer；
    //    走前缀匹配则会把别人的记录认成自己。会话 ID 永远不含 "/"。
    if (sid.includes("/")) {
      const addressedPeer = this.store.resolveAddressExact(sid);
      if (!addressedPeer) {
        throw new Error(
          `"${sessionOrPeerId}" is an address, not a session ID, and no registered peer has it. Pass your own conversation/session ID or peer_id.`,
        );
      }
      return { agent_kind: addressedPeer.agent_kind, native_id: addressedPeer.native_id };
    }

    const parsed = parseCanonicalPeerId(sid);

    // 1. Canonical peer_id (`<AgentKind>:<native_id>`)
    if (parsed) return parsed;

    // 2. Existing peer with exact native_id when caller didn't force a different explicit kind
    if (!options?.explicitAgentKind) {
      const existingByNative = this.store.getPeerByNativeId(sid);
      if (existingByNative) {
        return {
          agent_kind: existingByNative.agent_kind,
          native_id: existingByNative.native_id,
        };
      }
    }

    return {
      agent_kind: options?.explicitAgentKind ?? defaultAgent,
      native_id: sid,
    };
  }

  resolveSenderPeer(sessionOrPeerId: string, defaultAgent: AgentKind = "antigravity"): Peer {
    const trimmed = sessionOrPeerId.trim();
    if (!trimmed) {
      throw new Error(
        "Missing session_id / peer_id. Pass your current conversation ID so Nuntia can accurately identify the sender.",
      );
    }

    // 地址（新旧格式都算，会话 ID 永远不含 "/"）只按精确匹配认人，并且排在 peer_id 逻辑之前：
    // 否则会按 peer_id 自动注册出幽灵 peer，或按前缀把别人认成自己。
    if (trimmed.includes("/")) {
      const addressedPeer = this.store.resolveAddressExact(trimmed);
      if (addressedPeer) {
        assertNotLegacyT3(addressedPeer.agent_kind);
        assertNotReservedNativeId(addressedPeer.native_id);
        return addressedPeer;
      }
      throw new Error(
        `Sender "${trimmed}" is an address, not a session ID, and no registered peer has exactly that address. Pass your own conversation/session ID or peer_id.`,
      );
    }

    const parsed = parseCanonicalPeerId(trimmed);

    const existing = this.store.resolvePeer(trimmed);
    if (existing) {
      assertNotLegacyT3(existing.agent_kind);
      assertNotReservedNativeId(existing.native_id);
      return existing;
    }

    // Auto-register if caller passes a canonical peer_id (`<AgentKind>:<native_id>`)
    if (parsed) {
      assertNotLegacyT3(parsed.agent_kind);
      assertNotReservedNativeId(parsed.native_id);
      return this.store.upsertPeer({
        agent_kind: parsed.agent_kind,
        native_id: parsed.native_id,
        status: "active",
      });
    }

    assertNotReservedNativeId(trimmed);
    return this.store.upsertPeer({
      agent_kind: defaultAgent,
      native_id: trimmed,
      status: "active",
    });
  }

  private enqueueForPeer<T>(peerId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.peerQueues.get(peerId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(task);
    const tail: Promise<unknown> = next
      .finally(() => {
        if (this.peerQueues.get(peerId) === tail) {
          this.peerQueues.delete(peerId);
        }
      })
      // next 的错误由调用方处理；tail 本身没人 await，必须吞掉，否则变成未处理 rejection
      .catch(() => undefined);
    this.peerQueues.set(peerId, tail);
    return next;
  }

  async send(input: SendMessageInput): Promise<DispatchResult> {
    assertPayloadSize(input.body, input.attachments);
    const fromPeer = this.resolveSenderPeer(input.from_peer_id);
    const toPeer = this.store.resolvePeer(input.to);
    if (!toPeer) {
      const known = this.store
        .listPeers({ limit: 10 })
        .map((p) => `@${p.qualified_alias} (${p.peer_id})`)
        .join(", ");
      throw new Error(
        `Target peer "${input.to}" not found. Known peers: ${known || "(none)"}. Call nuntia_list_peers first.`,
      );
    }

    if (toPeer.peer_id === fromPeer.peer_id) {
      throw new Error(
        `Refusing to send a message to yourself (${fromPeer.peer_id}). Specify a different target peer.`,
      );
    }

    // Compute hop count for safety-valve loop guard (only tracks reply-chain depth
    // so fan-out broadcasts sharing a thread_id never falsely trigger the guard)
    let hopCount = 0;
    let resolvedThreadId = input.thread_id;
    if (input.reply_to_msg_id) {
      const parent = this.store.getMessageById(input.reply_to_msg_id);
      if (parent) {
        hopCount = parent.hop_count + 1;
        resolvedThreadId = resolvedThreadId ?? parent.thread_id;
      }
    }

    const requestedMode: DeliveryMode = input.delivery_mode ?? "wake";
    const loopGuardTriggered =
      requestedMode !== "queue" && hopCount >= this.maxThreadHops;
    const effectiveMode: DeliveryMode = loopGuardTriggered
      ? "queue"
      : requestedMode;

    const subject =
      input.subject?.trim() ||
      input.body.trim().split(/\r?\n/, 1)[0]?.slice(0, 80) ||
      "Nuntia Message";

    const created = this.store.createMessage({
      thread_id: resolvedThreadId,
      reply_to_msg_id: input.reply_to_msg_id ?? null,
      from_peer_id: fromPeer.peer_id,
      to_peer_id: toPeer.peer_id,
      delivery_mode: effectiveMode,
      subject,
      body_verbatim: input.body,
      attachments: input.attachments ?? [],
      // One-way non-realtime dispatch by default!
      requires_reply: input.requires_reply ?? false,
      expects_ack: input.expects_ack ?? true,
      hop_count: hopCount,
      loop_guard_triggered: loopGuardTriggered,
    });

    const inactive = toPeer.agent_kind === "antigravity" ? this.antigravityInactiveState(toPeer) : null;
    if (effectiveMode === "queue" && inactive) {
      const msg = `Not pushed: the target Antigravity conversation is ${inactive === "archived" ? "archived" : "no longer there"}. The message stays queued in the mailbox; it is picked up if the conversation is restored.`;
      this.store.setPeerStatus(toPeer.peer_id, inactive);
      this.store.markQueuedSkipped(created.msg_id, `${TARGET_INACTIVE_PREFIX}${msg}`);
      this.store.appendDeliveryLog(created.msg_id, "mailbox", "queued", msg);
      return {
        message: this.store.getMessageById(created.msg_id)!,
        from_peer: fromPeer,
        to_peer: { ...toPeer, status: inactive },
        push_attempted: false,
        push_succeeded: false,
        delivery_channel: "mailbox",
        warning: msg,
      };
    }
    if (effectiveMode === "queue") {
      this.store.appendDeliveryLog(
        created.msg_id,
        "mailbox",
        "queued",
        loopGuardTriggered
          ? `Loop guard triggered (hop_count=${hopCount} >= max=${this.maxThreadHops}); downgraded to queue.`
          : "Queued in mailbox without immediate push.",
      );
      return {
        message: this.store.getMessageById(created.msg_id)!,
        from_peer: fromPeer,
        to_peer: toPeer,
        push_attempted: false,
        push_succeeded: false,
        delivery_channel: "mailbox",
        warning: loopGuardTriggered
          ? `Thread reached max auto-wake hops (${this.maxThreadHops}); message was saved to mailbox (queue mode) instead of waking target.`
          : undefined,
      };
    }

    // Per-target serialized delivery
    return this.enqueueForPeer(toPeer.peer_id, async () => {
      const res = await this.deliverMessageInternal(created, fromPeer, toPeer);
      return (
        res ?? {
          message: this.store.getMessageById(created.msg_id)!,
          from_peer: fromPeer,
          to_peer: toPeer,
          push_attempted: false,
          push_succeeded: false,
          delivery_channel: "mailbox",
          warning: "Message was already claimed by another dispatcher; skipped.",
        }
      );
    });
  }

  private async deliverMessageInternal(
    message: Message,
    fromPeer: Peer | null,
    toPeer: Peer,
  ): Promise<DispatchResult | null> {
    const sender = fromPeer ?? this.store.getPeerById(message.from_peer_id) ?? {
      peer_id: message.from_peer_id,
      agent_kind: "custom" as const,
      native_id: message.from_peer_id,
      project_name: "global",
      alias: message.from_peer_id,
      qualified_alias: formatQualifiedAlias("global", message.from_peer_id, "custom"),
      topic: null,
      role: null,
      summary: null,
      tags: [],
      workspace_path: null,
      cwd: null,
      model: null,
      last_user_input: null,
      status: "offline" as const,
      created_at: message.created_at,
      last_seen_at: message.created_at,
      metadata: {},
    };

    // 目标是已归档 / 已不存在的 Antigravity 对话：只入队，不推送（推了会把归档的对话叫起来跑）
    if (toPeer.agent_kind === "antigravity") {
      const state = this.antigravityInactiveState(toPeer);
      if (state) {
        this.store.setPeerStatus(toPeer.peer_id, state);
        const why =
          state === "archived"
            ? "the target Antigravity conversation is archived"
            : "the target Antigravity conversation no longer exists";
        const msg = `Not pushed: ${why}. The message stays queued in the mailbox; it is picked up if the conversation is restored.`;
        this.store.markQueuedSkipped(message.msg_id, `${TARGET_INACTIVE_PREFIX}${msg}`);
        this.store.appendDeliveryLog(message.msg_id, "mailbox", "queued", msg);
        return {
          message: this.store.getMessageById(message.msg_id)!,
          from_peer: sender,
          to_peer: { ...toPeer, status: state },
          push_attempted: false,
          push_succeeded: false,
          delivery_channel: "mailbox",
          warning: msg,
        };
      }
    }

    const adapter = this.adapters.get(toPeer.agent_kind);
    let pushable = false;
    if (adapter) {
      try {
        pushable = await adapter.canPush(toPeer);
      } catch (err) {
        // canPush 抛异常：这一条按失败处理（消息留在队列里），不要让整批 flushPending 跟着 reject
        const errText = `canPush threw: ${err instanceof Error ? err.message : String(err)}`;
        this.store.appendDeliveryLog(message.msg_id, adapter.kind, "failed", errText);
        return {
          message: this.store.getMessageById(message.msg_id)!,
          from_peer: sender,
          to_peer: toPeer,
          push_attempted: false,
          push_succeeded: false,
          delivery_channel: "mailbox",
          warning: `Could not check whether ${adapter.kind} can push (${errText}). Message remains durably queued in mailbox.`,
        };
      }
    }
    if (!adapter || !pushable) {
      const msg =
        (adapter ? adapter.describeDeferral?.(toPeer) : null) ??
        (toPeer.agent_kind === "t3code"
          ? "T3 Code support has been removed: this t3code peer is legacy and read-only, so the message is persisted in the mailbox but will not be pushed."
          : null) ??
        `No active push adapter available for agent_kind="${toPeer.agent_kind}". Message persisted in mailbox for Hook/MCP pickup.`;
      this.store.appendDeliveryLog(message.msg_id, "mailbox", "queued", msg);
      return {
        message: this.store.getMessageById(message.msg_id)!,
        from_peer: sender,
        to_peer: toPeer,
        push_attempted: false,
        push_succeeded: false,
        delivery_channel: "mailbox",
        warning: msg,
      };
    }

    // 原子认领：以数据库里的当前状态为准，不信传进来的（可能已过期的）message 快照。
    // 认领失败说明别的进程已经在投或者已经投完，直接跳过。
    const claimToken = this.store.claimMessageForDelivery(message.msg_id);
    if (!claimToken) return null;

    let pushRes: PushResult;
    try {
      pushRes = await adapter.push(toPeer, message, fromPeer);
    } catch (err) {
      pushRes = {
        ok: false,
        channel: adapter.kind,
        error: `Push threw: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    if (pushRes.ok) {
      const updated = this.store.markMessageDelivered(
        message.msg_id,
        pushRes.channel,
        pushRes.detail,
        claimToken,
      );
      return {
        message: updated,
        from_peer: sender,
        to_peer: toPeer,
        push_attempted: true,
        push_succeeded: true,
        delivery_channel: pushRes.channel,
      };
    }

    if (pushRes.deferred) {
      // 适配器主动没推（比如 allow_headless_resume 关闭）：不算失败，退回 queued 等 hook 取走
      const reason = pushRes.error ?? `${HEADLESS_DEFERRED_PREFIX}${HEADLESS_DEFERRED_REASON}`;
      const deferred = this.store.deferClaimedMessage(message.msg_id, pushRes.channel, reason);
      return {
        message: deferred,
        from_peer: sender,
        to_peer: toPeer,
        push_attempted: false,
        push_succeeded: false,
        delivery_channel: "mailbox",
        warning: stripDeferPrefix(reason),
      };
    }

    const failed = this.store.markMessageFailed(
      message.msg_id,
      pushRes.channel,
      pushRes.error ?? "Push failed",
      claimToken,
    );
    return {
      message: failed,
      from_peer: sender,
      to_peer: toPeer,
      push_attempted: true,
      push_succeeded: false,
      delivery_channel: pushRes.channel,
      warning: `Push via ${pushRes.channel} failed (${pushRes.error ?? "unknown error"}). Message remains durably queued in mailbox for dispatcher/Hook pickup.`,
    };
  }

  /**
   * Flushes any queued wake/interrupt messages (e.g. written by an MCP server
   * running without LS env vars, or by an external agent like Codex) using the
   * current process's active push adapters.
   */
  async flushPending(
    agentKind?: AgentKind,
    options?: { excludeToPeerId?: string; maxMs?: number },
  ): Promise<DispatchResult[]> {
    // 先把崩溃进程遗留的过期 delivering 回收成 queued，下面的 pending 才看得到
    this.store.reclaimStaleDelivering(DELIVERY_LEASE_MS);
    const deadline = options?.maxMs !== undefined ? Date.now() + options.maxMs : null;
    // 因 allow_headless_resume 关闭而推迟的消息：开关还关着就不再取出来推（也不占 LIMIT 的名额）
    const pending = this.store.getPendingWakeMessages(agentKind, 20, {
      excludeHeadlessDeferred: !loadNuntiaConfig().delivery.allow_headless_resume,
    });
    const results: DispatchResult[] = [];
    for (const msg of pending) {
      // 总时长上限：超时就停，剩下的留给 sidecar dispatcher
      if (deadline !== null && Date.now() >= deadline) break;
      if (options?.excludeToPeerId && msg.to_peer_id === options.excludeToPeerId) {
        continue;
      }
      const toPeer = this.store.getPeerById(msg.to_peer_id);
      if (!toPeer) continue;
      const fromPeer = this.store.getPeerById(msg.from_peer_id);
      try {
        const res = await this.enqueueForPeer(toPeer.peer_id, () =>
          this.deliverMessageInternal(msg, fromPeer, toPeer),
        );
        if (res) results.push(res);
      } catch (err) {
        // 单条出错按失败处理，继续下一条
        try {
          this.store.appendDeliveryLog(
            msg.msg_id,
            "mailbox",
            "failed",
            `flushPending error: ${err instanceof Error ? err.message : String(err)}`,
          );
        } catch {
          // 日志也写不进去时不再往外抛
        }
      }
    }
    return results;
  }

  async reply(input: ReplyMessageInput): Promise<DispatchResult> {
    const original = this.store.getMessageById(input.msg_id);
    if (!original) {
      throw new Error(`Original message "${input.msg_id}" not found.`);
    }

    // 先认人、再校验是不是原消息的收件人，最后才改状态。
    // 越权时的报错和"消息不存在"完全一样，不泄露这条消息是否存在。
    const fromPeer = this.resolveSenderPeer(input.from_peer_id);
    if (original.to_peer_id !== fromPeer.peer_id) {
      throw new Error(`Original message "${input.msg_id}" not found.`);
    }
    const subject =
      input.subject?.trim() ||
      (original.subject.startsWith("Re: ")
        ? original.subject
        : `Re: ${original.subject}`);

    // 先把会让发送失败的情况挡掉（大小超限、原发件人已被删除），再改原消息状态，
    // 免得原消息被标成 replied，回复却根本没写进去。
    assertPayloadSize(input.body, input.attachments);
    if (!this.store.getPeerById(original.from_peer_id)) {
      throw new Error(
        `Cannot reply to "${input.msg_id}": its sender "${original.from_peer_id}" is no longer registered (it may have been removed with \`nuntia peers remove/prune\`).`,
      );
    }

    // Mark original as replied (+ acked) before dispatching reply
    this.store.markMessageReplied(original.msg_id);

    // One-shot reply: defaults to requires_reply=false so conversation closes cleanly!
    return this.send({
      from_peer_id: fromPeer.peer_id,
      to: original.from_peer_id,
      subject,
      body: input.body,
      attachments: input.attachments,
      delivery_mode: input.delivery_mode ?? "wake",
      requires_reply: input.requires_reply ?? false,
      expects_ack: input.expects_ack ?? true,
      thread_id: original.thread_id,
      reply_to_msg_id: original.msg_id,
    });
  }

  async broadcast(input: BroadcastMessageInput): Promise<BroadcastResult> {
    assertPayloadSize(input.body, input.attachments);
    const fromPeer = this.resolveSenderPeer(input.from_peer_id);

    const hasExplicitTargets = Array.isArray(input.to) && input.to.length > 0;
    const hasFilter =
      Boolean(input.project?.trim()) ||
      Boolean(input.tag?.trim()) ||
      Boolean(input.all);

    if (!hasExplicitTargets && !hasFilter) {
      throw new Error(
        "Broadcast requires at least one target selector: `to` (array of handles/IDs), `project`, `tag`, or `all: true`.",
      );
    }

    // Resolve exclusions first
    const excludedIds = new Set<string>([fromPeer.peer_id]);
    for (const ex of input.exclude ?? []) {
      const resolved = this.store.resolvePeer(ex);
      if (resolved) excludedIds.add(resolved.peer_id);
    }

    // Resolve all targets BEFORE sending any message (fail-fast on typo/ambiguity)
    const targetMap = new Map<string, Peer>();

    if (hasExplicitTargets) {
      for (const rawTarget of input.to!) {
        const peer = this.store.resolvePeer(rawTarget);
        if (!peer) {
          const known = this.store
            .listPeers({ limit: 10 })
            .map((p) => `@${p.qualified_alias} (${p.peer_id})`)
            .join(", ");
          throw new Error(
            `Broadcast target "${rawTarget}" not found. No messages were sent. Known peers: ${known || "(none)"}.`,
          );
        }
        if (input.agent_kind && peer.agent_kind !== input.agent_kind) {
          continue;
        }
        if (!excludedIds.has(peer.peer_id)) {
          targetMap.set(peer.peer_id, peer);
        }
      }
    }

    if (hasFilter) {
      // project 在 SQL 里精确过滤，不设条数上限：先截断再过滤会在 peer 多时悄悄漏发。
      const projWanted = input.project?.trim().toLowerCase();
      const tagWanted = input.tag?.trim().toLowerCase();
      const candidates = this.store.listPeers({
        agent_kind: input.agent_kind,
        project_exact: projWanted || undefined,
        unlimited: true,
      });

      for (const peer of candidates) {
        if (excludedIds.has(peer.peer_id)) continue;
        if (
          tagWanted &&
          !peer.tags.some((t) => t.trim().toLowerCase() === tagWanted)
        ) {
          continue;
        }
        targetMap.set(peer.peer_id, peer);
      }
    }

    const targets = Array.from(targetMap.values());
    if (targets.length === 0) {
      throw new Error(
        "No matching recipients found for broadcast (excluding sender). Check `nuntia_list_peers`.",
      );
    }
    assertPayloadSize(input.body, input.attachments, targets.length);

    const subject =
      input.subject?.trim() ||
      input.body.trim().split(/\r?\n/, 1)[0]?.slice(0, 80) ||
      "Nuntia Broadcast";

    // Share one thread across all recipients so the broadcast can be audited as one unit
    const thread = this.store.ensureThread({
      thread_id: input.thread_id,
      subject,
      created_by: fromPeer.peer_id,
    });

    const results = await Promise.all(
      targets.map((target) =>
        this.send({
          from_peer_id: fromPeer.peer_id,
          to: target.peer_id,
          subject,
          body: input.body,
          attachments: input.attachments,
          delivery_mode: input.delivery_mode ?? "wake",
          requires_reply: input.requires_reply ?? false,
          expects_ack: input.expects_ack ?? true,
          thread_id: thread.thread_id,
        }),
      ),
    );

    return {
      thread_id: thread.thread_id,
      from_peer: fromPeer,
      recipient_count: results.length,
      results,
    };
  }

  /**
   * 确认一条消息。options.skipCheck 仅给本机 CLI 用（管理员入口，不校验调用方）；
   * MCP 必须传 callerSessionId，且只有收件人能 ack。越权的报错和"消息不存在"一样。
   */
  ack(
    msgId: string,
    note?: string,
    options?: {
      callerSessionId?: string;
      defaultAgent?: AgentKind;
      skipCheck?: boolean;
    },
  ): Message {
    const existing = this.store.getMessageById(msgId);
    if (!existing) {
      throw new Error(`Message "${msgId}" not found.`);
    }
    if (!options?.skipCheck) {
      const caller = this.resolveCaller(options?.callerSessionId, options?.defaultAgent);
      if (existing.to_peer_id !== caller.peer_id) {
        throw new Error(`Message "${msgId}" not found.`);
      }
    }
    // Silent ACK: updates local DB only, NEVER wakes sender!
    return this.store.markMessageAcked(msgId, note);
  }

  /** 读一条消息：只有发件人或收件人能读（skipCheck 仅给本机 CLI）。越权和不存在报同一个错。 */
  getMessageForCaller(
    msgId: string,
    options?: {
      callerSessionId?: string;
      defaultAgent?: AgentKind;
      skipCheck?: boolean;
    },
  ): Message {
    const msg = this.store.getMessageById(msgId);
    if (!msg) {
      throw new Error(`Message "${msgId}" not found.`);
    }
    if (!options?.skipCheck) {
      const caller = this.resolveCaller(options?.callerSessionId, options?.defaultAgent);
      if (msg.from_peer_id !== caller.peer_id && msg.to_peer_id !== caller.peer_id) {
        throw new Error(`Message "${msgId}" not found.`);
      }
    }
    return msg;
  }

  /**
   * 读线程：只返回调用方作为发件人或收件人的消息（广播线程里看不到别人之间的往来）；
   * 一条都没有就当作线程不存在。skipCheck 仅给本机 CLI。
   */
  getThreadForCaller(
    threadId: string,
    options?: {
      callerSessionId?: string;
      defaultAgent?: AgentKind;
      skipCheck?: boolean;
    },
  ): { thread: Thread; messages: Message[] } {
    const thread = this.store.getThreadMeta(threadId);
    if (!thread) {
      throw new Error(`Thread "${threadId}" not found.`);
    }
    let messages = this.store.getThreadMessages(threadId);
    if (!options?.skipCheck) {
      const caller = this.resolveCaller(options?.callerSessionId, options?.defaultAgent);
      messages = messages.filter(
        (m) => m.from_peer_id === caller.peer_id || m.to_peer_id === caller.peer_id,
      );
      if (messages.length === 0) {
        throw new Error(`Thread "${threadId}" not found.`);
      }
    }
    return { thread, messages };
  }

  private resolveCaller(callerSessionId?: string, defaultAgent?: AgentKind): Peer {
    if (!callerSessionId?.trim()) {
      throw new Error("session_id is required.");
    }
    return this.resolveSenderPeer(callerSessionId, defaultAgent);
  }

  whoami(sessionOrPeerId: string, defaultAgent: AgentKind = "antigravity"): {
    peer: Peer;
    unread_count: number;
  } {
    const peer = this.resolveSenderPeer(sessionOrPeerId, defaultAgent);
    const unreadCount = this.store.countUnread(peer.peer_id);
    return { peer, unread_count: unreadCount };
  }

  /**
   * Inspects registered Antigravity peers via `agentapi get-conversation-metadata`
   * to automatically cache `project_name <-> projectId` mappings for `nuntia_spawn`.
   */
  /**
   * 一个 antigravity 登记现在算不算“不活跃”（archived / gone）：
   * - 读得到 agy 数据就以它为准；读不到（注入了 store 的 relay、目录不在）就看登记里已经同步好的 status；
   * - 对话文件不在、但登记在 1 小时内有过活动的，不判 gone（agy 可能还没把新对话写盘）。
   */
  private antigravityInactiveState(peer: Peer): "archived" | "gone" | null {
    const read = this.antigravityStateReader(peer.native_id);
    const state = read ?? (peer.status === "archived" || peer.status === "gone" ? peer.status : null);
    if (state === "gone" && Date.now() - Date.parse(peer.last_seen_at) < 60 * 60 * 1000) return null;
    return state === "archived" || state === "gone" ? state : null;
  }

  /**
   * 单条 antigravity 登记与 agy 本机状态对齐的核心实现，
   * 供定向检查（`syncSingleAntigravityPeerState`）与全量同步（`syncAntigravityArchiveStates`）共用。
   */
  private applyAntigravityPeerStateSync(
    peer: Peer,
    counts?: { archived: number; gone: number; restored: number },
  ): Peer {
    if (peer.agent_kind !== "antigravity") return peer;
    const read = this.antigravityStateReader(peer.native_id);
    if (read === null) return peer;
    // 对话文件不在、但登记在 1 小时内有过活动的，不判 gone（agy 可能还没把新对话写盘）
    const state =
      read === "gone" && Date.now() - Date.parse(peer.last_seen_at) < 60 * 60 * 1000
        ? null
        : read === "archived" || read === "gone"
          ? read
          : null;
    if (state) {
      if (this.store.setPeerStatus(peer.peer_id, state) && counts) {
        counts[state] += 1;
      }
      // 归档前就在排队、还没打标记的消息也补上标记，免得被别处的 flush 推过去
      this.store.markQueuedSkippedFor(
        peer.peer_id,
        `${TARGET_INACTIVE_PREFIX}the target Antigravity conversation is ${state === "archived" ? "archived" : "no longer there"}; not pushed.`,
      );
      return peer.status === state ? peer : { ...peer, status: state };
    }
    if (read === "active") {
      let nextPeer = peer;
      if (isInactivePeerStatus(peer.status)) {
        if (this.store.setPeerStatus(peer.peer_id, "idle") && counts) {
          counts.restored += 1;
        }
        nextPeer = { ...peer, status: "idle" };
      }
      // 对话在用：不管登记的 status 是不是已经被 hook 改回 active，都清掉旧的“目标不活跃”标记，
      // 让之前没推的排队消息重新交给 flush
      this.store.clearSkipMarks(peer.peer_id, TARGET_INACTIVE_PREFIX);
      return nextPeer;
    }
    return peer;
  }

  private syncSingleAntigravityPeerState(peer: Peer): Peer {
    return this.applyAntigravityPeerStateSync(peer);
  }

  /**
   * 把 antigravity 登记的 status 和 agy 本机的对话状态对齐（只读 agy 的数据）：
   * 已归档 → archived，对话文件不在 → gone；之前是 archived/gone、现在又在用 → idle，
   * 并清掉发给它、还在排队的消息上的“目标不活跃”标记，让 flush 重新推送。别名和 last_seen_at 都不动。
   * 读不出状态（目录不在、格式读不懂）的一律不改。
   */
  syncAntigravityArchiveStates(): { archived: number; gone: number; restored: number } {
    const counts = { archived: 0, gone: 0, restored: 0 };
    for (const peer of this.store.listPeers({ agent_kind: "antigravity", unlimited: true })) {
      this.applyAntigravityPeerStateSync(peer, counts);
    }
    return counts;
  }

  async syncAntigravityProjects(): Promise<ProjectRecord[]> {
    const adapter = this.adapters.get("antigravity");
    if (!adapter?.inspectPeer || !adapter.canSpawn || !(await adapter.canSpawn())) {
      return this.store.listProjects("antigravity");
    }

    const peers = this.store.listPeers({ agent_kind: "antigravity", limit: 100 });
    const knownProjects = new Set(
      this.store
        .listProjects("antigravity")
        .map((p) => p.project_name.toLowerCase()),
    );

    for (const peer of peers) {
      const hasMetaProjectId =
        typeof peer.metadata.projectId === "string" &&
        peer.metadata.projectId.trim().length > 0;
      const alreadyKnown =
        knownProjects.has(peer.project_name.toLowerCase()) && hasMetaProjectId;
      if (alreadyKnown) continue;

      const meta = await adapter.inspectPeer(peer.native_id);
      const { projectId, workspacePath } =
        AntigravityAdapter.extractProjectInfo(meta);
      if (!projectId) continue;

      const ws = workspacePath ?? peer.workspace_path ?? peer.cwd;
      const proj = this.store.upsertProject({
        project_name: peer.project_name,
        agent_kind: "antigravity",
        native_project_id: projectId,
        workspace_path: ws,
      });
      knownProjects.add(proj.project_name.toLowerCase());

      if (!hasMetaProjectId) {
        this.store.upsertPeer({
          agent_kind: "antigravity",
          native_id: peer.native_id,
          metadata: { projectId },
        });
      }
    }

    return this.store.listProjects("antigravity");
  }

  /**
   * Read-only sync of recent active Codex threads from `~/.codex/state_5.sqlite`
   * into Nuntia's peer registry (never modifies Codex's database, never clobbers
   * custom Nuntia aliases already assigned by the user).
   */
  syncCodexPeers(options?: {
    codexHome?: string;
    limit?: number;
    maxAgeHours?: number;
  }): Peer[] {
    const discovered = discoverCodexThreads(options);
    const synced: Peer[] = [];

    for (const thread of discovered) {
      const peerId = canonicalPeerId("codex", thread.id);
      const existing = this.store.getPeerById(peerId);
      const cwd = thread.cwd;
      const projectName = deriveProjectName(cwd, cwd, existing?.project_name);

      // Pick a nice initial alias from Codex's UI thread name if this peer is brand new
      // and the UI name is short/clean & unused in that project.
      let initialAlias: string | undefined;
      if (!existing && thread.name && thread.name.length <= 40) {
        const conflict = this.store.isAliasTakenInProject(projectName, thread.name, "codex");
        if (!conflict) {
          initialAlias = thread.name;
        }
      }

      const derivedTopic =
        thread.name || thread.first_user_message || thread.title || undefined;

      const peer = this.store.upsertPeer({
        agent_kind: "codex",
        native_id: thread.id,
        project_name: existing?.project_name ?? projectName,
        alias: initialAlias,
        alias_literal: true,
        topic: existing?.topic ? undefined : derivedTopic,
        workspace_path: cwd ?? existing?.workspace_path ?? null,
        cwd: cwd ?? existing?.cwd ?? null,
        model: thread.model ?? existing?.model ?? null,
        status: existing?.status ?? "idle",
        // 和 Claude 同步一样：用线程自己的更新时间，不把它刷成“刚刚活动”（否则会把 Claude 会话挤出默认列表）
        last_seen_at: thread.updated_at_iso,
        metadata: {
          codexName: thread.name,
          codexSource: thread.source,
          codexUpdatedAt: thread.updated_at_iso,
        },
      });

      if (cwd) {
        this.store.upsertProject({
          project_name: peer.project_name,
          agent_kind: "codex",
          native_project_id: cwd,
          workspace_path: cwd,
        });
      }

      synced.push(peer);
    }

    return synced;
  }

  /**
   * Read-only sync of live Claude Code / Claude Desktop sessions and recent root
   * transcript sessions (excluding `/subagents/` and sidechains).
   */
  syncClaudePeers(options?: {
    configDir?: string;
    limit?: number;
    maxAgeHours?: number;
    isPidAlive?: (pid: number) => boolean;
  }): Peer[] {
    const discovered = discoverClaudeSessions(options);
    const synced: Peer[] = [];

    for (const session of discovered) {
      const peerId = canonicalPeerId("claude", session.id);
      const existing = this.store.getPeerById(peerId);
      const cwd = session.cwd;
      const projectName = deriveProjectName(cwd, cwd, existing?.project_name);

      let initialAlias: string | undefined;
      if (!existing && session.name && session.name.length <= 40) {
        const conflict = this.store.isAliasTakenInProject(projectName, session.name, "claude");
        if (!conflict) {
          initialAlias = session.name;
        }
      }

      const derivedTopic =
        session.name || session.first_user_message || session.title || undefined;

      const resolvedStatus = session.is_live
        ? session.live_status === "busy"
          ? "active"
          : "idle"
        : (existing?.status ?? "idle");

      const peer = this.store.upsertPeer({
        agent_kind: "claude",
        native_id: session.id,
        project_name: existing?.project_name ?? projectName,
        alias: initialAlias,
        alias_literal: true,
        topic: existing?.topic ? undefined : derivedTopic,
        workspace_path: cwd ?? existing?.workspace_path ?? null,
        cwd: cwd ?? existing?.cwd ?? null,
        model: session.model ?? existing?.model ?? null,
        status: resolvedStatus,
        // 同步只是“发现了这个会话”，不代表它刚活动过：用会话文件自己的更新时间
        last_seen_at: session.updated_at_iso,
        metadata: {
          claudeName: session.name,
          claudeEntrypoint: session.entrypoint,
          claudeLivePid: session.live_pid,
          claudeResumable: !session.is_live,
          claudeUpdatedAt: session.updated_at_iso,
        },
      });

      if (cwd) {
        this.store.upsertProject({
          project_name: peer.project_name,
          agent_kind: "claude",
          native_project_id: cwd,
          workspace_path: cwd,
        });
      }

      synced.push(peer);
    }

    return synced;
  }

  private async executeSpawnRequest(req: SpawnRequest): Promise<SpawnResult> {
    const fromPeer = this.store.getPeerById(req.from_peer_id) ?? {
      peer_id: req.from_peer_id,
      agent_kind: req.agent_kind,
      native_id: req.from_peer_id,
      project_name: req.project_name,
      alias: req.from_peer_id,
      qualified_alias: formatQualifiedAlias(req.project_name, req.from_peer_id, req.agent_kind),
      topic: null,
      role: null,
      summary: null,
      tags: [],
      workspace_path: null,
      cwd: null,
      model: null,
      last_user_input: null,
      status: "active" as const,
      created_at: req.created_at,
      last_seen_at: req.created_at,
      metadata: {},
    };

    const message = this.store.getMessageById(req.msg_id);
    if (!message) {
      const failed = this.store.markSpawnFailed(
        req.spawn_id,
        `Initial message ${req.msg_id} not found.`,
      );
      throw new Error(failed.error ?? "Initial message not found");
    }

    const adapter = this.adapters.get(req.agent_kind);
    if (!adapter?.spawn || !adapter.canSpawn || !(await adapter.canSpawn())) {
      return {
        spawn: req,
        message,
        from_peer: fromPeer,
        new_peer: null,
        executed: false,
        succeeded: false,
        channel: "spawn_queue",
        warning: `Spawn adapter for "${req.agent_kind}" is unavailable in this process; request queued (${req.spawn_id}) for Sidecar/CLI flush.`,
      };
    }

    if (!this.store.claimSpawnRequest(req.spawn_id)) {
      const latest = this.store.getSpawnRequest(req.spawn_id) ?? req;
      const newPeer = latest.result_peer_id
        ? this.store.getPeerById(latest.result_peer_id)
        : null;
      return {
        spawn: latest,
        message: this.store.getMessageById(req.msg_id) ?? message,
        from_peer: fromPeer,
        new_peer: newPeer,
        executed: latest.status === "completed" || latest.status === "failed",
        succeeded: latest.status === "completed",
        channel: `${req.agent_kind}:spawn`,
        warning: latest.error ?? undefined,
      };
    }

    const policyError = this.spawnPolicyError(req);
    const elevated =
      req.agent_kind === "claude" &&
      !!req.permission_mode &&
      ELEVATED_PERMISSION_MODES.has(req.permission_mode);
    const auditError =
      !policyError &&
      elevated &&
      !appendSpawnAudit({
        from: fromPeer.qualified_alias,
        from_peer_id: fromPeer.peer_id,
        agent_kind: req.agent_kind,
        workspace: req.workspace_path ?? req.native_project_id,
        permission_mode: req.permission_mode as string,
        spawn_id: req.spawn_id,
      })
        ? `Could not write the spawn audit log under ${path.join(getNuntiaHome(), "logs")}; refusing to spawn with permission_mode "${req.permission_mode}".`
        : null;
    const refusal = policyError ?? auditError;
    if (refusal) {
      const failedSpawn = this.store.markSpawnFailed(req.spawn_id, refusal);
      return {
        spawn: failedSpawn,
        message,
        from_peer: fromPeer,
        new_peer: null,
        executed: true,
        succeeded: false,
        channel: `${req.agent_kind}:spawn`,
        warning: refusal,
      };
    }

    const res = await adapter.spawn({
      native_project_id: req.native_project_id,
      workspace_path: req.workspace_path,
      title: req.title,
      provider: req.provider,
      model: req.model,
      effort: req.effort,
      permission_mode: req.permission_mode,
      message,
      fromPeer,
      project_name: req.project_name,
      alias: req.alias,
    });

    if (!res.ok || !res.native_id) {
      const errText = res.error ?? "Spawn failed without native_id";
      const failedSpawn = this.store.markSpawnFailed(req.spawn_id, errText);
      const failedMsg = this.store.markMessageFailed(
        message.msg_id,
        res.channel,
        errText,
      );
      return {
        spawn: failedSpawn,
        message: failedMsg,
        from_peer: fromPeer,
        new_peer: null,
        executed: true,
        succeeded: false,
        channel: res.channel,
        warning: errText,
      };
    }

    // 会话已经建出来了：收尾无论哪一步出错，spawn 请求最后都必须是 completed 或 failed，
    // 不能卡在 spawning 把同一批里后面的请求也拖住。
    const nativeId = res.native_id;
    let warning: string | undefined;
    try {
      const peerInput = {
        agent_kind: req.agent_kind,
        native_id: nativeId,
        project_name: req.project_name,
        role: req.role ?? undefined,
        tags: req.tags.length > 0 ? req.tags : undefined,
        topic: req.title ?? message.subject,
        workspace_path: req.workspace_path,
        model: req.model ?? undefined,
        status: "active" as const,
        metadata: {
          projectId: req.native_project_id,
          spawnedBy: req.from_peer_id,
          spawnId: req.spawn_id,
          ...(req.effort ? { reasoningEffort: req.effort } : {}),
        },
      };
      let newPeer: Peer;
      try {
        const upsertInput = { ...peerInput, alias: req.alias ?? undefined };
        if (req.alias) {
          const conflict = this.store.findAliasConflictForInput(upsertInput);
          if (conflict && conflict.agent_kind === "antigravity") {
            this.syncSingleAntigravityPeerState(conflict);
          }
        }
        newPeer = this.store.upsertPeer(upsertInput);
      } catch (err) {
        if (!req.alias) throw err;
        // 预检之后别名被别人占了（并发 spawn）：会话已经建好，退回自动编号，不要卡住请求
        newPeer = this.store.upsertPeer(peerInput);
        warning = `Alias "${req.alias}" was taken by another peer while spawning (${err instanceof Error ? err.message : String(err)}); registered as "@${newPeer.qualified_alias}" instead.`;
      }

      this.store.updateMessageRecipient(message.msg_id, newPeer.peer_id);
      const deliveredMsg = this.store.markMessageDelivered(
        message.msg_id,
        res.channel,
        res.detail,
      );
      const completedSpawn = this.store.markSpawnCompleted(
        req.spawn_id,
        newPeer.peer_id,
        nativeId,
      );

      return {
        spawn: completedSpawn,
        message: deliveredMsg,
        from_peer: fromPeer,
        new_peer: newPeer,
        executed: true,
        succeeded: true,
        channel: res.channel,
        ...(warning ? { warning } : {}),
      };
    } catch (err) {
      const errText = `Spawned conversation ${nativeId} but could not finish registering it: ${err instanceof Error ? err.message : String(err)}`;
      const failedSpawn = this.store.markSpawnFailed(req.spawn_id, errText);
      let failedMsg: Message = message;
      try {
        failedMsg = this.store.markMessageFailed(message.msg_id, res.channel, errText);
      } catch {
        // 消息状态也写不了时，至少保证 spawn 请求已经是 failed
      }
      return {
        spawn: failedSpawn,
        message: failedMsg,
        from_peer: fromPeer,
        new_peer: null,
        executed: true,
        succeeded: false,
        channel: res.channel,
        warning: errText,
      };
    }
  }

  async flushPendingSpawns(agentKind?: AgentKind): Promise<SpawnResult[]> {
    const pending = this.store.listPendingSpawnRequests(agentKind, 10);
    const results: SpawnResult[] = [];
    for (const req of pending) {
      const res = await this.executeSpawnRequest(req);
      results.push(res);
    }
    return results;
  }

  /**
   * 可以当作“已知项目”放行的目录。不含 antigravity 项目：它们的目录在 agentapi 没给路径时
   * 会退回用 peer 自报的 workspace_path，不可信。claude / codex 项目只由宿主自己的会话记录同步、
   * 或由已经通过检查的 spawn 写入。
   */
  private knownSpawnProjectDirs(): Array<string | null> {
    return this.store
      .listProjects()
      // Antigravity 登记的目录可能是自报的；遗留的 t3code 项目已经不能 spawn，也不再算已知目录
      .filter((p) => p.agent_kind !== "antigravity" && p.agent_kind !== "t3code")
      .map((p) => p.workspace_path);
  }

  /** spawn 工作目录检查：要在把目录登记成项目之前调用。 */
  private assertSpawnWorkspace(resolvedWs: string): void {
    assertSpawnWorkspaceAllowed(resolvedWs, this.knownSpawnProjectDirs());
  }

  /**
   * 执行 spawn 请求前的策略复查（库是多进程共用的，排队的请求可能是旧版本写进去的，
   * 也可能入队后开关才关掉）。返回拒绝原因，通过时返回 null。
   */
  private spawnPolicyError(req: SpawnRequest): string | null {
    const config = loadNuntiaConfig();
    if (
      req.agent_kind === "claude" &&
      req.permission_mode &&
      ELEVATED_PERMISSION_MODES.has(req.permission_mode) &&
      !config.spawn.allow_elevated_permission_modes
    ) {
      return `Spawning with permission_mode "${req.permission_mode}" is disabled by spawn.allow_elevated_permission_modes in ${getNuntiaConfigPath()}.`;
    }
    if (req.agent_kind === "claude" || req.agent_kind === "codex") {
      const ws = req.workspace_path ?? req.native_project_id;
      try {
        assertSpawnWorkspaceAllowed(ws, this.knownSpawnProjectDirs(), config);
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
    } else if (req.workspace_path) {
      // Antigravity：只查无条件拒绝清单
      try {
        assertSpawnWorkspaceNotProtected(req.workspace_path);
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
    }
    return null;
  }

  async spawn(
    input: SpawnConversationInput,
    options?: { waitForSidecarMs?: number },
  ): Promise<SpawnResult> {
    const agentKind: AgentKind = input.agent_kind ?? "antigravity";
    assertNotLegacyT3(agentKind);
    assertPayloadSize(input.prompt, input.attachments);
    const fromPeer = this.resolveSenderPeer(input.from_peer_id, agentKind);
    // 权限模式：最先检查，被拒时既不留下消息，也不会把目录登记成项目。
    // bypassPermissions / auto 由 spawn.allow_elevated_permission_modes 控制：代码默认关闭，需要的机器在 config.json 里显式打开，每次使用都记一行审计日志。
    const normalizedPermissionMode: ClaudePermissionMode | null =
      input.permission_mode?.trim()
        ? resolveClaudePermissionMode(input.permission_mode)
        : null;
    // 权限模式只对 Claude 生效，开关也只管 Claude。审计日志在真正执行时写（executeSpawnRequest）。
    if (
      agentKind === "claude" &&
      normalizedPermissionMode &&
      ELEVATED_PERMISSION_MODES.has(normalizedPermissionMode) &&
      !loadNuntiaConfig().spawn.allow_elevated_permission_modes
    ) {
      throw new Error(
        `Spawning with permission_mode "${normalizedPermissionMode}" is disabled by spawn.allow_elevated_permission_modes in ${getNuntiaConfigPath()}.`,
      );
    }
    // 本次调用开始前就已登记的项目目录：后面登记的新项目不能给自己放行
    const knownDirsAtStart = this.knownSpawnProjectDirs();
    const requestedProject = input.project?.trim() || fromPeer.project_name;

    // 1. Resolve target project -> native_project_id + workspace_path
    let proj = this.store.resolveProject(requestedProject, agentKind);

    if (agentKind === "codex") {
      // Codex can spawn into an allowed directory (`-C <dir>`; see assertSpawnWorkspace):
      // priority: explicit workspace_path > cached codex project > cached project from any agent > caller workspace
      const explicitWs = cleanWindowsExtendedPath(input.workspace_path ?? null);
      if (explicitWs) {
        assertLocalPath(explicitWs, "workspace_path");
        const resolvedWs = path.resolve(explicitWs);
        if (!fs.existsSync(resolvedWs)) {
          throw new Error(`Target workspace_path does not exist: "${resolvedWs}"`);
        }
        this.assertSpawnWorkspace(resolvedWs);
        const pName = deriveProjectName(resolvedWs, resolvedWs, input.project);
        proj = this.store.upsertProject({
          project_name: pName,
          agent_kind: "codex",
          native_project_id: resolvedWs,
          workspace_path: resolvedWs,
        });
      } else if (!proj) {
        // Also check if `requestedProject` is itself an existing local path
        if (input.project && (assertLocalPath(input.project.trim(), "project"), fs.existsSync(input.project.trim()))) {
          const resolvedWs = path.resolve(input.project.trim());
          this.assertSpawnWorkspace(resolvedWs);
          proj = this.store.upsertProject({
            project_name: deriveProjectName(resolvedWs, resolvedWs, null),
            agent_kind: "codex",
            native_project_id: resolvedWs,
            workspace_path: resolvedWs,
          });
        } else {
          // Try syncing Codex projects or borrowing workspace_path from Antigravity's project registry!
          this.syncCodexPeers({ limit: 40, maxAgeHours: 336 });
          proj = this.store.resolveProject(requestedProject, "codex");
          if (!proj) {
            const agyProj = this.store.resolveProject(requestedProject, "antigravity");
            const fallbackWs =
              agyProj?.workspace_path ||
              (requestedProject.toLowerCase() === fromPeer.project_name.toLowerCase()
                ? fromPeer.workspace_path || fromPeer.cwd
                : null);
            if (fallbackWs && !isRemoteOrDevicePath(fallbackWs) && fs.existsSync(fallbackWs)) {
              // 回退目录可能来自 peer 自报的 workspace_path，同样要检查
              this.assertSpawnWorkspace(path.resolve(fallbackWs));
              proj = this.store.upsertProject({
                project_name: agyProj?.project_name ?? fromPeer.project_name,
                agent_kind: "codex",
                native_project_id: path.resolve(fallbackWs),
                workspace_path: path.resolve(fallbackWs),
              });
            }
          }
        }
      }
    }

    if (agentKind === "claude") {
      const explicitWs = cleanWindowsExtendedPath(input.workspace_path ?? null);
      if (explicitWs) {
        assertLocalPath(explicitWs, "workspace_path");
        const resolvedWs = path.resolve(explicitWs);
        if (!fs.existsSync(resolvedWs)) {
          throw new Error(`Target workspace_path does not exist: "${resolvedWs}"`);
        }
        this.assertSpawnWorkspace(resolvedWs);
        const pName = deriveProjectName(resolvedWs, resolvedWs, input.project);
        proj = this.store.upsertProject({
          project_name: pName,
          agent_kind: "claude",
          native_project_id: resolvedWs,
          workspace_path: resolvedWs,
        });
      } else if (!proj) {
        if (input.project && (assertLocalPath(input.project.trim(), "project"), fs.existsSync(input.project.trim()))) {
          const resolvedWs = path.resolve(input.project.trim());
          this.assertSpawnWorkspace(resolvedWs);
          proj = this.store.upsertProject({
            project_name: deriveProjectName(resolvedWs, resolvedWs, null),
            agent_kind: "claude",
            native_project_id: resolvedWs,
            workspace_path: resolvedWs,
          });
        } else {
          this.syncClaudePeers({ limit: 40, maxAgeHours: 336 });
          proj = this.store.resolveProject(requestedProject, "claude");
          if (!proj) {
            const fallbackProj =
              this.store.resolveProject(requestedProject, "antigravity") ??
              this.store.resolveProject(requestedProject, "codex");
            const fallbackWs =
              fallbackProj?.workspace_path ||
              (requestedProject.toLowerCase() === fromPeer.project_name.toLowerCase()
                ? fromPeer.workspace_path || fromPeer.cwd
                : null);
            if (fallbackWs && !isRemoteOrDevicePath(fallbackWs) && fs.existsSync(fallbackWs)) {
              // 回退目录可能来自 peer 自报的 workspace_path，同样要检查
              this.assertSpawnWorkspace(path.resolve(fallbackWs));
              proj = this.store.upsertProject({
                project_name: fallbackProj?.project_name ?? fromPeer.project_name,
                agent_kind: "claude",
                native_project_id: path.resolve(fallbackWs),
                workspace_path: path.resolve(fallbackWs),
              });
            }
          }
        }
      }
    }

    // Antigravity fallback: try peer metadata or current env if spawning into own project
    if (
      agentKind === "antigravity" &&
      !proj &&
      requestedProject.toLowerCase() === fromPeer.project_name.toLowerCase()
    ) {
      const metaPid =
        typeof fromPeer.metadata.projectId === "string"
          ? fromPeer.metadata.projectId.trim()
          : "";
      const envPid = process.env.ANTIGRAVITY_PROJECT_ID?.trim() || "";
      const fallbackPid = metaPid || envPid;
      if (fallbackPid) {
        // peer 自报的目录同样不能是受保护的目录
        const reportedWs = fromPeer.workspace_path ?? fromPeer.cwd;
        if (reportedWs) assertSpawnWorkspaceNotProtected(reportedWs);
        proj = this.store.upsertProject({
          project_name: fromPeer.project_name,
          agent_kind: agentKind,
          native_project_id: fallbackPid,
          workspace_path: fromPeer.workspace_path ?? fromPeer.cwd,
        });
      }
    }

    // Antigravity fallback: sync projects live if we have agentapi access in this process
    if (!proj && agentKind === "antigravity") {
      await this.syncAntigravityProjects();
      proj = this.store.resolveProject(requestedProject, agentKind);
    }

    if (!proj) {
      const known = this.store
        .listProjects(agentKind)
        .map((p) => `${p.project_name} (${p.workspace_path ?? p.native_project_id})`)
        .join(", ");
      const hint =
        agentKind === "codex"
          ? `Pass workspace_path="/path/to/my-app" to spawn Codex in a known project or under spawn.workspace_roots. Known projects: ${known || "(none)"}.`
          : agentKind === "claude"
            ? `Pass workspace_path="/path/to/my-app" to spawn Claude Code in a known project or under spawn.workspace_roots. Known projects: ${known || "(none)"}.`
            : `Open at least one conversation in that project in Antigravity first so Nuntia records its projectId. Known spawnable projects: ${known || "(none yet)"}.`;
      throw new Error(`Project "${requestedProject}" could not be resolved for ${agentKind}. ${hint}`);
    }

    // 2. Fail-fast alias check in target project BEFORE spawning!
    const cleanAlias = input.alias?.trim().replace(/^@+/, "");
    const addressedAlias = cleanAlias ? parseAgentAddress(cleanAlias) : null;
    if (addressedAlias && addressedAlias.agent_kind !== agentKind) {
      throw new Error(
        `Alias "${cleanAlias}" names agent "${addressedAlias.agent_kind}", but the new conversation will be "${agentKind}". Pass a plain alias.`,
      );
    }
    const strippedAlias = addressedAlias
      ? addressedAlias.alias
      : cleanAlias && cleanAlias.includes("/")
        ? cleanAlias.slice(cleanAlias.indexOf("/") + 1).trim()
        : cleanAlias || null;

    if (strippedAlias) {
      let conflict = this.store.isAliasTakenInProject(
        proj.project_name,
        strippedAlias,
        agentKind,
      );
      if (conflict && conflict.agent_kind === "antigravity") {
        conflict = this.syncSingleAntigravityPeerState(conflict);
      }
      if (conflict && !isInactivePeerStatus(conflict.status)) {
        throw new Error(
          `Alias "@${conflict.qualified_alias}" is already taken by peer "${conflict.peer_id}". Choose another alias before spawning.`,
        );
      }
    }

    // Claude / Codex 最终用的目录不管从哪个分支来，都要在允许范围内（已知项目取本次调用开始时的快照）
    if (agentKind === "claude" || agentKind === "codex") {
      assertSpawnWorkspaceAllowed(proj.workspace_path ?? proj.native_project_id, knownDirsAtStart);
    } else {
      // Antigravity：只加无条件拒绝清单，不加已知项目和 roots 的限制。
      // native_project_id 不是路径（UUID 等），只查带路径的 workspace_path。
      const explicitWs = cleanWindowsExtendedPath(input.workspace_path ?? null);
      if (explicitWs) assertSpawnWorkspaceNotProtected(explicitWs);
      if (proj.workspace_path) assertSpawnWorkspaceNotProtected(proj.workspace_path);
    }

    const subject =
      input.subject?.trim() ||
      input.title?.trim() ||
      input.prompt.trim().split(/\r?\n/, 1)[0]?.slice(0, 80) ||
      "Spawned Task";

    // effort 先校验：不合法时直接报错，不留下孤儿消息
    const rawEffort = input.effort?.trim().toLowerCase();
    let normalizedEffort: ReasoningEffort | null = null;
    if (rawEffort) {
      if (!isReasoningEffort(rawEffort)) {
        throw new Error(
          `Invalid reasoning effort "${input.effort}". Supported values: ${REASONING_EFFORTS.join(", ")}.`,
        );
      }
      normalizedEffort = rawEffort;
    }

    // 3. Pre-create lossless initial message BEFORE calling new-conversation so the
    // spawned session can immediately call nuntia_get_message(msg_id) with zero race.
    const msg = this.store.createMessage({
      thread_id: input.thread_id,
      reply_to_msg_id: null,
      from_peer_id: fromPeer.peer_id,
      to_peer_id: `${agentKind}:spawning`,
      delivery_mode: "wake",
      subject,
      body_verbatim: input.prompt,
      attachments: input.attachments ?? [],
      requires_reply: input.requires_reply ?? false,
      expects_ack: input.expects_ack ?? true,
      hop_count: 0,
      loop_guard_triggered: false,
    });

    const spawnReq = this.store.createSpawnRequest({
      from_peer_id: fromPeer.peer_id,
      agent_kind: agentKind,
      project_name: proj.project_name,
      native_project_id: proj.native_project_id,
      workspace_path: proj.workspace_path,
      alias: strippedAlias,
      role: input.role?.trim() || null,
      tags: input.tags ?? [],
      title: input.title?.trim() || subject,
      provider: input.provider?.trim() || null,
      model: input.model?.trim() || null,
      effort: normalizedEffort,
      permission_mode: normalizedPermissionMode,
      msg_id: msg.msg_id,
      thread_id: msg.thread_id,
    });

    // 4. Execute immediately if adapter can spawn in-process
    const adapter = this.adapters.get(agentKind);
    if (adapter?.spawn && adapter.canSpawn && (await adapter.canSpawn())) {
      return this.executeSpawnRequest(spawnReq);
    }

    // 5. Otherwise, if Sidecar dispatcher is alive, wait briefly for it to spawn & return the new peer!
    const waitMs = options?.waitForSidecarMs ?? 10_000;
    if (agentKind === "antigravity" && isDispatcherAlive("antigravity") && waitMs > 0) {
      const deadline = Date.now() + waitMs;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 150));
        const latest = this.store.getSpawnRequest(spawnReq.spawn_id);
        if (latest && (latest.status === "completed" || latest.status === "failed")) {
          const newPeer = latest.result_peer_id
            ? this.store.getPeerById(latest.result_peer_id)
            : null;
          return {
            spawn: latest,
            message: this.store.getMessageById(msg.msg_id) ?? msg,
            from_peer: fromPeer,
            new_peer: newPeer,
            executed: true,
            succeeded: latest.status === "completed",
            channel: "antigravity:sidecar-spawn",
            warning: latest.error ?? undefined,
          };
        }
      }
    }

    return {
      spawn: this.store.getSpawnRequest(spawnReq.spawn_id) ?? spawnReq,
      message: msg,
      from_peer: fromPeer,
      new_peer: null,
      executed: false,
      succeeded: false,
      channel: "spawn_queue",
      warning:
        "Spawn request persisted in queue; waiting for Nuntia Dispatcher sidecar or CLI flush.",
    };
  }

  static canonicalPeerId = canonicalPeerId;
}
