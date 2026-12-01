export const AGENT_KINDS = [
  "antigravity",
  "codex",
  "claude",
  // 遗留，只读：T3 Code 适配已移除，线上库里还有这类旧 peer，读取和解析时不能报错；不再有任何写入、投递或 spawn。
  "t3code",
  "kimi",
  "cursor",
  "grok",
  "custom",
] as const;

export type AgentKind = (typeof AGENT_KINDS)[number];

export function isAgentKind(value: string): value is AgentKind {
  return (AGENT_KINDS as readonly string[]).includes(value);
}

export const REASONING_EFFORTS = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "ultra",
  "max",
] as const;

export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

export function isReasoningEffort(value: string): value is ReasoningEffort {
  return (REASONING_EFFORTS as readonly string[]).includes(value);
}

export const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

export type ClaudeEffort = (typeof CLAUDE_EFFORTS)[number];

export function isClaudeEffort(value: string): value is ClaudeEffort {
  return (CLAUDE_EFFORTS as readonly string[]).includes(value);
}

export const CLAUDE_PERMISSION_MODES = [
  "acceptEdits",
  "auto",
  "bypassPermissions",
  "manual",
  "dontAsk",
  "plan",
] as const;

export type ClaudePermissionMode = (typeof CLAUDE_PERMISSION_MODES)[number];

export function isClaudePermissionMode(
  value: string,
): value is ClaudePermissionMode {
  return (CLAUDE_PERMISSION_MODES as readonly string[]).includes(value);
}

/**
 * archived：对应的 Antigravity 对话被用户归档了；gone：对应的对话文件已经不在了。
 * 这两种由同步时只读扫描 agy 的数据得出，list_peers 默认隐藏，发给它们的消息只入队不推送。
 */
export type PeerStatus = "active" | "idle" | "offline" | "archived" | "gone";

/** 发给已归档 / 已不存在的 Antigravity 对话、因此没有推送的消息，last_error 的前缀。flush 一律跳过，等对话恢复后由 hook 取走。 */
export const TARGET_INACTIVE_PREFIX = "target-inactive: ";

export type DeliveryMode = "wake" | "queue" | "interrupt";

export type MessageStatus =
  | "queued"
  | "delivering"
  | "delivered"
  | "acked"
  | "replied"
  | "failed";

export interface Attachment {
  kind: "file" | "diff" | "url" | "snippet" | "artifact";
  path?: string;
  line_start?: number;
  line_end?: number;
  label?: string;
  content?: string;
  sha256?: string;
}

export interface Peer {
  peer_id: string;
  agent_kind: AgentKind;
  native_id: string;
  project_name: string;
  alias: string;
  qualified_alias: string;
  topic: string | null;
  role: string | null;
  summary: string | null;
  tags: string[];
  workspace_path: string | null;
  cwd: string | null;
  model: string | null;
  last_user_input: string | null;
  status: PeerStatus;
  created_at: string;
  last_seen_at: string;
  metadata: Record<string, unknown>;
}

export interface UpsertPeerInput {
  agent_kind: AgentKind;
  native_id: string;
  project_name?: string;
  alias?: string;
  topic?: string;
  role?: string;
  summary?: string;
  tags?: string[];
  workspace_path?: string | null;
  cwd?: string | null;
  model?: string | null;
  last_user_input?: string | null;
  status?: PeerStatus;
  metadata?: Record<string, unknown>;
  /**
   * true 时 alias 按纯文本处理（只做 sanitize），不解析 `<agent>:<项目>/<别名>` 或 `项目/别名`。
   * 自动同步会话时拿界面标题当初始别名，用这个，避免 "Claude: fix a/b" 之类的标题被当成地址。
   */
  alias_literal?: boolean;
  /**
   * 这个会话真实的最后活动时间（ISO）。不给就记成“现在”。
   * 自动同步会话时传会话文件自己的更新时间：同步不等于会话在活动，不能把所有会话都刷成“刚刚活动”。
   * 只会往后推，不会把已有的更晚时间改回去。
   */
  last_seen_at?: string;
}

export interface Thread {
  thread_id: string;
  subject: string;
  created_by: string;
  created_at: string;
  updated_at: string;
  message_count: number;
}

export interface Message {
  msg_id: string;
  thread_id: string;
  reply_to_msg_id: string | null;
  from_peer_id: string;
  to_peer_id: string;
  delivery_mode: DeliveryMode;
  subject: string;
  body_verbatim: string;
  body_sha256: string;
  blob_path: string;
  attachments: Attachment[];
  requires_reply: boolean;
  expects_ack: boolean;
  status: MessageStatus;
  ack_note: string | null;
  delivery_attempts: number;
  last_error: string | null;
  hop_count: number;
  loop_guard_triggered: boolean;
  created_at: string;
  delivered_at: string | null;
  acked_at: string | null;
  replied_at: string | null;
}

export interface DeliveryLogEntry {
  id: number;
  msg_id: string;
  channel: string;
  outcome: "delivered" | "failed" | "queued" | "hook_injected";
  detail: string | null;
  created_at: string;
}

export interface SendMessageInput {
  from_peer_id: string;
  to: string;
  subject?: string;
  body: string;
  attachments?: Attachment[];
  delivery_mode?: DeliveryMode;
  requires_reply?: boolean;
  expects_ack?: boolean;
  thread_id?: string;
  reply_to_msg_id?: string;
}

export interface ReplyMessageInput {
  from_peer_id: string;
  msg_id: string;
  body: string;
  subject?: string;
  attachments?: Attachment[];
  delivery_mode?: DeliveryMode;
  requires_reply?: boolean;
  expects_ack?: boolean;
}

export interface DispatchResult {
  message: Message;
  from_peer: Peer;
  to_peer: Peer;
  push_attempted: boolean;
  push_succeeded: boolean;
  delivery_channel: string;
  warning?: string;
}

export interface BroadcastMessageInput {
  from_peer_id: string;
  to?: string[];
  project?: string;
  tag?: string;
  agent_kind?: AgentKind;
  all?: boolean;
  exclude?: string[];
  subject?: string;
  body: string;
  attachments?: Attachment[];
  delivery_mode?: DeliveryMode;
  requires_reply?: boolean;
  expects_ack?: boolean;
  thread_id?: string;
}

export interface BroadcastResult {
  thread_id: string;
  from_peer: Peer;
  recipient_count: number;
  results: DispatchResult[];
}

export interface ProjectRecord {
  project_name: string;
  agent_kind: AgentKind;
  native_project_id: string;
  workspace_path: string | null;
  updated_at: string;
}

export type SpawnStatus = "pending" | "spawning" | "completed" | "failed";

export interface SpawnRequest {
  spawn_id: string;
  from_peer_id: string;
  agent_kind: AgentKind;
  project_name: string;
  native_project_id: string;
  workspace_path: string | null;
  alias: string | null;
  role: string | null;
  tags: string[];
  title: string | null;
  provider: string | null;
  model: string | null;
  effort: ReasoningEffort | null;
  permission_mode: ClaudePermissionMode | null;
  msg_id: string;
  thread_id: string;
  status: SpawnStatus;
  result_peer_id: string | null;
  result_native_id: string | null;
  error: string | null;
  created_at: string;
  completed_at: string | null;
}

export interface SpawnConversationInput {
  from_peer_id: string;
  project?: string;
  workspace_path?: string;
  agent_kind?: AgentKind;
  alias?: string;
  role?: string;
  tags?: string[];
  title?: string;
  provider?: string;
  model?: string;
  effort?: ReasoningEffort;
  permission_mode?: ClaudePermissionMode;
  subject?: string;
  prompt: string;
  attachments?: Attachment[];
  requires_reply?: boolean;
  expects_ack?: boolean;
  thread_id?: string;
}

export interface SpawnAdapterResult {
  ok: boolean;
  native_id?: string;
  channel: string;
  detail?: string;
  error?: string;
}

export interface SpawnResult {
  spawn: SpawnRequest;
  message: Message;
  from_peer: Peer;
  new_peer: Peer | null;
  executed: boolean;
  succeeded: boolean;
  channel: string;
  warning?: string;
}

export interface PushResult {
  ok: boolean;
  channel: string;
  detail?: string;
  error?: string;
  /**
   * 适配器主动没有推送（比如 delivery.allow_headless_resume 关闭，不恢复已退出的会话）。
   * 不算投递失败：relay 把消息退回 queued 并写上 last_error 标记，等 hook 取走。
   * 此时 error 是给人看的原因，要以 HEADLESS_DEFERRED_PREFIX 开头。
   */
  deferred?: boolean;
}

/**
 * 没有恢复已退出会话而推迟的消息（开关关闭、工作目录不可用、审计写不进去等），last_error 的固定前缀。
 * flush 时据此跳过，不反复推送。
 */
export const HEADLESS_DEFERRED_PREFIX = "headless-resume-deferred: ";
/**
 * 开关开着，但这个会话没法恢复（工作目录没有、不存在、是远程路径或受保护目录）而推迟的消息。
 * 重试也不会成功，所以 flush 一律跳过（不管开关），只等 hook 取走。
 */
export const HEADLESS_SKIPPED_PREFIX = "headless-resume-skipped: ";
/** 旧版本写进库里的前缀（只在开关关闭时用过）。过滤时一并认。 */
export const LEGACY_HEADLESS_DEFERRED_PREFIX = "headless-resume-off: ";
export const HEADLESS_DEFERRED_REASON =
  "已入队，未恢复运行（allow_headless_resume 关闭）：消息保持 queued，等对方下次会话启动或回合结束时由 hook 取走。";

export interface AgentAdapter {
  readonly kind: AgentKind;
  canPush(peer: Peer): Promise<boolean> | boolean;
  /**
   * canPush 返回 false 时，说明为什么这次不推送（比如目标是正在运行的 Desktop 会话）。
   * 返回 null 表示没有特别原因，用通用提示。
   */
  describeDeferral?(peer: Peer): string | null;
  push(
    peer: Peer,
    message: Message,
    fromPeer: Peer | null,
  ): Promise<PushResult>;
  canSpawn?(): Promise<boolean> | boolean;
  spawn?(params: {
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
  }): Promise<SpawnAdapterResult>;
  inspectPeer?(nativeId: string): Promise<Record<string, unknown> | null>;
}

export interface ClaudeHookInput {
  session_id?: string;
  transcript_path?: string | null;
  cwd?: string;
  permission_mode?: string;
  hook_event_name?: string;
  source?: string;
  model?: string;
  prompt?: string;
  user_prompt?: string;
  stop_hook_active?: boolean;
  agent_id?: string;
  agent_type?: string;
  parent_agent_id?: string;
  caller_session_id?: string;
  effort?: string;
  reason?: string;
}

export interface CodexHookInput {
  session_id?: string;
  transcript_path?: string | null;
  cwd?: string;
  hook_event_name?: string;
  model?: string;
  source?: string;
  prompt?: string;
  turn_id?: string;
  stop_hook_active?: boolean;
  last_assistant_message?: string | null;
}

export interface AntigravityHookInput {
  conversationId?: string;
  workspacePaths?: string[];
  transcriptPath?: string;
  artifactDirectoryPath?: string;
  modelName?: string;
  lastUserInput?: string;
  hookEventName?: string;
  cwd?: string;
  invocationNum?: number;
  initialNumSteps?: number;
  executionNum?: number;
  terminationReason?: string;
  error?: string;
  fullyIdle?: boolean;
  continuationActive?: boolean;
}
