import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  AGENT_KINDS,
  CLAUDE_PERMISSION_MODES,
  isAgentKind,
  isDispatcherAlive,
  NuntiaRelay,
  REASONING_EFFORTS,
  SAFE_THREAD_ID_RE,
  verifyMessageIntegrity,
  type AgentKind,
  type Attachment,
  type ClaudePermissionMode,
  type DeliveryMode,
  type DispatchResult,
  type Peer,
  type ReasoningEffort,
  isRemoteOrDevicePath,
  TARGET_INACTIVE_PREFIX,
} from "../core/index.js";

// thread_id 会进入 cmd.exe 通知和日志，入口统一按 id 规则校验
const threadIdSchema = z
  .string()
  .regex(
    SAFE_THREAD_ID_RE,
    "thread_id must start with a letter or digit and contain only letters, digits and '._:-' (max 255 chars).",
  );

const AgentKindSchema = z.enum(AGENT_KINDS);
const ReasoningEffortSchema = z.enum(REASONING_EFFORTS);
const ClaudePermissionModeSchema = z.enum(CLAUDE_PERMISSION_MODES);

const DeliveryModeSchema = z.enum(["wake", "queue", "interrupt"]);

const AttachmentSchema = z.object({
  kind: z.enum(["file", "diff", "url", "snippet", "artifact"]),
  path: z.string().max(4096).optional(),
  line_start: z.number().int().positive().optional(),
  line_end: z.number().int().positive().optional(),
  label: z.string().max(1024).optional(),
  content: z.string().max(1_048_576).optional(),
  sha256: z.string().max(128).optional(),
});

function getDefaultAgentKind(): AgentKind {
  const override = process.env.NUNTIA_DEFAULT_AGENT?.trim().toLowerCase();
  if (override && isAgentKind(override)) {
    return override;
  }
  if (process.env.CODEX_THREAD_ID || process.env.CODEX_SESSION_ID) {
    return "codex";
  }
  if (process.env.CLAUDE_SESSION_ID) {
    return "claude";
  }
  return "antigravity";
}

function resolveCallerSessionId(explicit?: string): string {
  const value =
    explicit?.trim() ||
    process.env.NUNTIA_SESSION_ID?.trim() ||
    process.env.CODEX_THREAD_ID?.trim() ||
    process.env.CODEX_SESSION_ID?.trim() ||
    process.env.CLAUDE_SESSION_ID?.trim() ||
    process.env.ANTIGRAVITY_CONVERSATION_ID?.trim();
  if (!value) {
    throw new Error(
      "session_id is required. Pass your current Conversation/Thread ID (e.g. from <user_information>, [Nuntia Identity], CODEX_THREAD_ID, or CLAUDE_SESSION_ID).",
    );
  }
  return value;
}

function resolveFlushCommand(agentKind: AgentKind): string {
  const siblingCli = process.argv[1]
    ? path.resolve(path.dirname(process.argv[1]), "cli.mjs")
    : "";
  const installedCli = path.join(
    os.homedir(),
    ".gemini",
    "config",
    "plugins",
    "nuntia",
    "dist",
    "cli.mjs",
  );
  const cliPath = (
    siblingCli && fs.existsSync(siblingCli)
      ? siblingCli
      : fs.existsSync(installedCli)
        ? installedCli
        : siblingCli || installedCli
  ).replace(/\\/g, "/");
  return `node "${cliPath}" flush --agent ${agentKind}`;
}

function buildDeliveryHint(result: DispatchResult): {
  push_mode: "direct" | "sidecar_async" | "cli_flush_required" | "mailbox_only";
  needs_wakeup_flush: boolean;
  flush_command?: string;
  note?: string;
} {
  if (result.push_succeeded) {
    return { push_mode: "direct", needs_wakeup_flush: false };
  }
  // 目标 agy 对话已归档 / 已不存在：只入队，不要提示调用方去 flush 唤醒它
  if (
    result.message.last_error?.startsWith(TARGET_INACTIVE_PREFIX) ||
    result.to_peer.status === "archived" ||
    result.to_peer.status === "gone"
  ) {
    return { push_mode: "mailbox_only", needs_wakeup_flush: false, note: result.warning };
  }
  if (result.message.delivery_mode === "queue") {
    return { push_mode: "mailbox_only", needs_wakeup_flush: false };
  }
  if (result.to_peer.agent_kind === "antigravity") {
    if (isDispatcherAlive("antigravity")) {
      return {
        push_mode: "sidecar_async",
        needs_wakeup_flush: false,
        note: "Message persisted; Nuntia Dispatcher sidecar will actively wake the target Antigravity conversation within ~400ms.",
      };
    }
    return {
      push_mode: "cli_flush_required",
      needs_wakeup_flush: true,
      flush_command: resolveFlushCommand("antigravity"),
      note: "Message persisted losslessly. Run flush_command once via run_command to actively wake the target Antigravity conversation now (or enable the Nuntia Dispatcher sidecar for automatic zero-command wakeup).",
    };
  }
  if (result.to_peer.agent_kind === "claude") {
    return {
      push_mode: "mailbox_only",
      needs_wakeup_flush: false,
      note:
        result.warning ??
        "Claude session is currently running interactively; message persisted in mailbox for Stop/asyncRewake/UserPromptSubmit hook pickup without forking a copy.",
    };
  }
  return { push_mode: "mailbox_only", needs_wakeup_flush: false };
}

/**
 * 返回给 MCP 调用方的“别的会话”信息只含这些公开字段（M5）：
 * 不含 last_user_input；topic 只在 nuntia_register 显式设置时返回，从用户输入推出来的不返回。
 * 所有把别的会话的 Peer 交给调用方的工具都要经过这里。
 */
function toPublicPeer(p: Peer | null | undefined) {
  if (!p) return null;
  return {
    peer_id: p.peer_id,
    agent_kind: p.agent_kind,
    native_id: p.native_id,
    project_name: p.project_name,
    alias: p.alias,
    qualified_alias: p.qualified_alias,
    topic: p.metadata?.topicSource === "explicit" ? p.topic : null,
    role: p.role,
    summary: p.summary,
    workspace_path: p.workspace_path,
    model: p.model,
    status: p.status,
    last_seen_at: p.last_seen_at,
  };
}

/**
 * whoami / register 返回调用方自己的信息。session_id 可以冒用，所以和 toPublicPeer 一样：
 * 去掉 last_user_input，topic 只在显式设置时返回（从用户输入推出来的不返回）。
 */
function withoutUserInput(p: Peer): Omit<Peer, "last_user_input"> {
  const { last_user_input: _omit, ...rest } = p;
  return { ...rest, topic: p.metadata?.topicSource === "explicit" ? p.topic : null };
}

function textResult(data: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(data, null, 2),
      },
    ],
  };
}

function errorResult(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: JSON.stringify({ error: message }, null, 2),
      },
    ],
  };
}

async function main() {
  const relay = new NuntiaRelay();

  const server = new McpServer({
    name: "nuntia",
    version: "0.1.0",
  });

  const defaultAgent = getDefaultAgentKind();

  server.tool(
    "nuntia_whoami",
    "Return the current conversation's Nuntia peer identity (peer_id, alias, workspace, unread count).",
    {
      session_id: z
        .string().max(512)
        .optional()
        .describe(
          "Your current conversation/thread ID (UUID) or canonical peer_id (e.g. antigravity:<uuid> or codex:<uuid>).",
        ),
      agent_kind: AgentKindSchema.optional(),
    },
    async ({ session_id, agent_kind }) => {
      try {
        const sid = resolveCallerSessionId(session_id);
        const info = relay.whoami(sid, (agent_kind ?? defaultAgent) as AgentKind);
        // session_id 是自报的，传别人的 id 就能读到别人的输入：这里也不返回 last_user_input（M5）
        return textResult({ ...info, peer: withoutUserInput(info.peer) });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.tool(
    "nuntia_register",
    "Register or update the current conversation's alias, project_name, topic, role, summary, or tags so other conversations/agents can address it accurately as @<agent>:<project>/<alias> (e.g. @claude:my-app/reviewer). Aliases are unique within a project; once an operator enables agent-scoped aliases ('nuntia aliases agent-scoped on'), different agents may share one.",
    {
      session_id: z
        .string().max(512)
        .optional()
        .describe("Your current conversation/thread ID (UUID) or native session ID."),
      agent_kind: AgentKindSchema.optional(),
      project_name: z
        .string().max(512)
        .optional()
        .describe("Project scope name (auto-derived from workspace_path if omitted, e.g. 'my-app', 'backend')."),
      alias: z
        .string().max(512)
        .optional()
        .describe("Short handle, unique within the project (per agent once agent-scoped aliases are enabled), e.g. 'backend', 'reviewer', 'my-app/reviewer', or 'claude:my-app/reviewer'."),
      topic: z
        .string().max(1024)
        .optional()
        .describe("Short topic/title for this conversation (defaults to the first user message)."),
      role: z.string().max(1024).optional().describe("Short role description."),
      summary: z.string().max(4096).optional().describe("Current task summary."),
      tags: z.array(z.string().max(256)).max(100).optional().describe("Searchable tags."),
      workspace_path: z.string().max(4096).optional().describe("Workspace root path."),
    },
    async ({
      session_id,
      agent_kind,
      project_name,
      alias,
      topic,
      role,
      summary,
      tags,
      workspace_path,
    }) => {
      try {
        const sid = resolveCallerSessionId(session_id);
        const { agent_kind: kind, native_id: nativeId } =
          relay.resolvePeerIdentityForRegistration(sid, defaultAgent, {
            explicitAgentKind: agent_kind as AgentKind | undefined,
          });
        const peer = relay.registerPeer({
          agent_kind: kind,
          native_id: nativeId,
          project_name,
          alias,
          topic,
          role,
          summary,
          tags,
          workspace_path,
          status: "active",
          // 记下 topic 是显式设置的：nuntia_list_peers 只返回显式设置的 topic，从用户输入推出来的不返回
          metadata: topic?.trim() ? { topicSource: "explicit" } : undefined,
        });
        return textResult({ ok: true, peer: withoutUserInput(peer) });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.tool(
    "nuntia_list_peers",
    "List registered conversations/sessions across agents with project_name, qualified_alias (@<agent>:<project>/<alias>, e.g. @claude:my-app/reviewer), topic (only if explicitly set via nuntia_register), workspace_path, status, and last activity.",
    {
      agent_kind: AgentKindSchema.optional().describe("Filter by agent kind."),
      project: z
        .string().max(512)
        .optional()
        .describe("Filter peers by project_name (case-insensitive substring, e.g. 'my-app' or 'backend')."),
      workspace_contains: z
        .string().max(4096)
        .optional()
        .describe("Filter peers whose workspace path contains this substring."),
      query: z
        .string().max(1024)
        .optional()
        .describe("Search across project, alias, role, summary, or peer_id (other sessions' topics and inputs are not searched)."),
      limit: z.number().int().min(1).max(200).optional().default(30),
      include_projects: z
        .boolean()
        .optional()
        .default(true)
        .describe("Also return spawnable_projects (default true). Pass false when you only need the peers, to keep the result small."),
      include_archived: z
        .boolean()
        .optional()
        .default(false)
        .describe("Also list sessions whose Antigravity conversation is archived (status 'archived') or no longer exists (status 'gone'). Hidden by default."),
    },
    async ({ agent_kind, project, workspace_contains, query, limit, include_projects, include_archived }) => {
      try {
        if (!agent_kind || agent_kind === "codex") {
          relay.syncCodexPeers({ limit: 30, maxAgeHours: 168 });
        }
        if (!agent_kind || agent_kind === "claude") {
          relay.syncClaudePeers({ limit: 30, maxAgeHours: 168 });
        }
        if (!agent_kind || agent_kind === "antigravity") {
          // 只读 agy 本机数据，把已归档 / 已不存在的对话对应的登记标出来（默认不列）
          relay.syncAntigravityArchiveStates();
        }
        const peers = relay.store.listPeers({
          exclude_statuses: include_archived ? undefined : ["archived", "gone"],
          agent_kind: agent_kind as AgentKind | undefined,
          project,
          workspace_contains,
          query,
          limit,
          public_fields_only: true,
        });
        const peerList = peers.map((p) => ({
          ...toPublicPeer(p),
          unread_count: relay.store.countUnread(p.peer_id),
        }));
        if (!include_projects) {
          return textResult({ count: peers.length, peers: peerList });
        }
        // 只列真能 spawn 的项目：去掉遗留的 t3code 项目和目录已经不存在的项目（删掉的 worktree、临时目录等）。
        // 远程路径不去碰文件系统，直接不列。native_project_id 和 workspace_path 相同时不重复返回。
        const projects = relay.store
          .listProjects(agent_kind as AgentKind | undefined)
          .filter((pr) => pr.agent_kind !== "t3code")
          .filter((pr) => {
            const ws = pr.workspace_path?.trim();
            if (!ws) return true;
            if (isRemoteOrDevicePath(ws)) return false;
            try {
              return fs.statSync(ws).isDirectory();
            } catch {
              return false;
            }
          });
        return textResult({
          count: peers.length,
          peers: peerList,
          spawnable_projects: projects.map((pr) => ({
            project_name: pr.project_name,
            agent_kind: pr.agent_kind,
            workspace_path: pr.workspace_path,
            ...(pr.native_project_id !== pr.workspace_path ? { native_project_id: pr.native_project_id } : {}),
          })),
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.tool(
    "nuntia_send",
    "Send a lossless, attributed one-way message to another conversation/agent. Defaults to delivery_mode='wake' (active push/wakeup) and requires_reply=false (one-way dispatch; channel closes after delivery).",
    {
      session_id: z
        .string().max(512)
        .optional()
        .describe("Sender's current conversation ID (UUID) or peer_id."),
      to: z
        .string().max(512)
        .describe(
          "Target peer: @<agent>:<project>/<alias> (e.g. @claude:my-app/reviewer; agy shorthand accepted), legacy @<project>/<alias> (rejected with a candidate list if several agents share it), unique @alias, canonical peer_id (antigravity:<uuid>), or unique native_id/prefix.",
        ),
      subject: z.string().max(1024).optional().describe("Concise subject line."),
      body: z
        .string().max(1048576)
        .min(1)
        .describe("Exact verbatim message body (stored losslessly with SHA-256)."),
      attachments: z
        .array(AttachmentSchema).max(100)
        .optional()
        .describe("Structured file/diff/line-range/URL references."),
      delivery_mode: DeliveryModeSchema.optional()
        .default("wake")
        .describe(
          "'wake' (default): actively push & wake idle target; 'queue': silent mailbox deposit; 'interrupt': high-priority push.",
        ),
      requires_reply: z
        .boolean()
        .optional()
        .default(false)
        .describe(
          "Set true ONLY when you explicitly need the target to send back a single nuntia_reply with results. Defaults to false (one-way dispatch).",
        ),
      expects_ack: z
        .boolean()
        .optional()
        .default(true)
        .describe("Whether receiver should silently record nuntia_ack (does not wake sender)."),
      thread_id: threadIdSchema
        .optional()
        .describe("Optional existing thread_id to group related dispatches."),
    },
    async ({
      session_id,
      to,
      subject,
      body,
      attachments,
      delivery_mode,
      requires_reply,
      expects_ack,
      thread_id,
    }) => {
      try {
        const fromId = resolveCallerSessionId(session_id);
        const result = await relay.send({
          from_peer_id: fromId,
          to,
          subject,
          body,
          attachments: attachments as Attachment[] | undefined,
          delivery_mode: delivery_mode as DeliveryMode,
          requires_reply,
          expects_ack,
          thread_id,
        });
        const hint = buildDeliveryHint(result);
        return textResult({
          ok: true,
          msg_id: result.message.msg_id,
          thread_id: result.message.thread_id,
          status: result.message.status,
          body_sha256: result.message.body_sha256,
          blob_path: result.message.blob_path,
          from: {
            peer_id: result.from_peer.peer_id,
            project_name: result.from_peer.project_name,
            alias: result.from_peer.alias,
            qualified_alias: result.from_peer.qualified_alias,
          },
          to: {
            peer_id: result.to_peer.peer_id,
            project_name: result.to_peer.project_name,
            alias: result.to_peer.alias,
            qualified_alias: result.to_peer.qualified_alias,
            agent_kind: result.to_peer.agent_kind,
          },
          push_attempted: result.push_attempted,
          push_succeeded: result.push_succeeded,
          delivery_channel: result.delivery_channel,
          ...hint,
          warning: hint.push_mode === "sidecar_async" || hint.push_mode === "cli_flush_required"
            ? undefined
            : result.warning,
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.tool(
    "nuntia_broadcast",
    "Send a lossless one-way broadcast to multiple conversations/agents at once (by explicit `to` list, `project`, `tag`, `agent_kind`, or `all: true`). Automatically excludes sender, deduplicates recipients, shares one thread_id, and gives each recipient its own msg_id and silent ACK.",
    {
      session_id: z
        .string().max(512)
        .optional()
        .describe("Sender's current conversation ID (UUID) or peer_id."),
      to: z
        .array(z.string().min(1).max(512)).max(100)
        .optional()
        .describe(
          "Explicit list of target handles/IDs (e.g. ['@frontend/lead', '@backend/reviewer']).",
        ),
      project: z
        .string().max(512)
        .optional()
        .describe("Broadcast to all peers in this project_name (exact case-insensitive match)."),
      tag: z
        .string().max(256)
        .optional()
        .describe("Broadcast to all peers carrying this tag."),
      agent_kind: AgentKindSchema.optional().describe(
        "Optional filter to restrict recipients to a specific agent kind.",
      ),
      all: z
        .boolean()
        .optional()
        .default(false)
        .describe("Set true to broadcast to ALL registered peers (excluding sender)."),
      exclude: z
        .array(z.string().min(1).max(512)).max(100)
        .optional()
        .describe("Optional list of handles/IDs to exclude from this broadcast."),
      subject: z.string().max(1024).optional().describe("Concise subject line."),
      body: z
        .string().max(1048576)
        .min(1)
        .describe("Exact verbatim message body (stored losslessly with SHA-256)."),
      attachments: z
        .array(AttachmentSchema).max(100)
        .optional()
        .describe("Structured file/diff/line-range/URL references."),
      delivery_mode: DeliveryModeSchema.optional()
        .default("wake")
        .describe(
          "'wake' (default): actively push & wake idle targets; 'queue': silent mailbox deposit; 'interrupt': high-priority push.",
        ),
      requires_reply: z
        .boolean()
        .optional()
        .default(false)
        .describe(
          "Defaults to false (one-way announcement, no reply storm). Set true ONLY if you explicitly want every recipient to reply.",
        ),
      expects_ack: z
        .boolean()
        .optional()
        .default(true)
        .describe("Whether each recipient should silently record nuntia_ack."),
      thread_id: threadIdSchema
        .optional()
        .describe("Optional existing thread_id to group this broadcast into."),
    },
    async ({
      session_id,
      to,
      project,
      tag,
      agent_kind,
      all,
      exclude,
      subject,
      body,
      attachments,
      delivery_mode,
      requires_reply,
      expects_ack,
      thread_id,
    }) => {
      try {
        const fromId = resolveCallerSessionId(session_id);
        const broadcastRes = await relay.broadcast({
          from_peer_id: fromId,
          to,
          project,
          tag,
          agent_kind: agent_kind as AgentKind | undefined,
          all,
          exclude,
          subject,
          body,
          attachments: attachments as Attachment[] | undefined,
          delivery_mode: delivery_mode as DeliveryMode,
          requires_reply,
          expects_ack,
          thread_id,
        });

        let needsWakeupFlush = false;
        let flushCommand: string | undefined;
        let deliveredCount = 0;
        let queuedCount = 0;

        const items = broadcastRes.results.map((r) => {
          const hint = buildDeliveryHint(r);
          if (r.push_succeeded) deliveredCount += 1;
          else queuedCount += 1;
          if (hint.needs_wakeup_flush) {
            needsWakeupFlush = true;
            flushCommand = flushCommand ?? hint.flush_command;
          }
          return {
            msg_id: r.message.msg_id,
            status: r.message.status,
            to: {
              peer_id: r.to_peer.peer_id,
              project_name: r.to_peer.project_name,
              alias: r.to_peer.alias,
              qualified_alias: r.to_peer.qualified_alias,
              agent_kind: r.to_peer.agent_kind,
            },
            push_mode: hint.push_mode,
            delivery_channel: r.delivery_channel,
          };
        });

        return textResult({
          ok: true,
          thread_id: broadcastRes.thread_id,
          from: {
            peer_id: broadcastRes.from_peer.peer_id,
            qualified_alias: broadcastRes.from_peer.qualified_alias,
          },
          recipient_count: broadcastRes.recipient_count,
          delivered_count: deliveredCount,
          queued_count: queuedCount,
          needs_wakeup_flush: needsWakeupFlush,
          flush_command: flushCommand,
          results: items,
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.tool(
    "nuntia_spawn",
    "Start a brand-new conversation in Antigravity (own or any known project), Codex (a known project or a directory under the configured spawn.workspace_roots), Claude Code (same rule), and hand it a lossless initial task via Nuntia.",
    {
      session_id: z
        .string().max(512)
        .optional()
        .describe("Caller's current conversation/thread ID (UUID) or peer_id."),
      project: z
        .string().max(512)
        .optional()
        .describe(
          "Target project_name (e.g. 'my-app', 'backend', 'frontend') or workspace path. Omit to spawn inside your own current project.",
        ),
      workspace_path: z
        .string().max(4096)
        .optional()
        .describe(
          "Explicit local workspace directory for agent_kind='codex' or 'claude'. Must be inside a known project directory or under spawn.workspace_roots in ~/.nuntia/config.json; other directories are rejected.",
        ),
      agent_kind: AgentKindSchema.optional().default(defaultAgent),
      alias: z
        .string().max(512)
        .optional()
        .describe("Optional short alias to assign to the newly spawned conversation (unique within the target project; per agent once agent-scoped aliases are enabled)."),
      role: z.string().max(1024).optional().describe("Optional role description for the new conversation."),
      tags: z.array(z.string().max(256)).max(100).optional().describe("Optional tags for the new conversation."),
      title: z
        .string().max(1024)
        .optional()
        .describe("Optional UI conversation title."),
      model: z
        .string().max(256)
        .optional()
        .describe(
          "Optional model tier/slug/ID (e.g. 'flash', 'pro', 'gemini-4-neon-high', 'gpt-6.2-astra', 'sonnet', 'opus'). For Antigravity, reasoning effort is encoded in the model ID suffix.",
        ),
      effort: ReasoningEffortSchema.optional().describe(
        "Optional reasoning effort override: Codex supports none|minimal|low|medium|high|xhigh|ultra|max; Claude Code supports low|medium|high|xhigh|max. Safely ignored for Antigravity.",
      ),
      permission_mode: ClaudePermissionModeSchema.optional().describe(
        "For agent_kind='claude': optional --permission-mode override (acceptEdits [default], auto, bypassPermissions, manual, dontAsk, plan). bypassPermissions/auto are refused unless spawn.allow_elevated_permission_modes is set to true in ~/.nuntia/config.json (off by default), and every such spawn is recorded in ~/.nuntia/logs/spawn-audit.log. Safely ignored for non-Claude hosts.",
      ),
      subject: z.string().max(1024).optional().describe("Optional subject line for the initial task message."),
      prompt: z
        .string().max(1048576)
        .min(1)
        .describe("Exact verbatim initial task/instructions for the newly spawned conversation."),
      attachments: z
        .array(AttachmentSchema).max(100)
        .optional()
        .describe("Structured file/diff/line-range/URL references handed to the new conversation."),
      requires_reply: z
        .boolean()
        .optional()
        .default(false)
        .describe("Set true if the spawned conversation should call nuntia_reply back to you when done."),
      expects_ack: z.boolean().optional().default(true),
      thread_id: threadIdSchema.optional(),
    },
    async ({
      session_id,
      project,
      workspace_path,
      agent_kind,
      alias,
      role,
      tags,
      title,
      model,
      effort,
      permission_mode,
      subject,
      prompt,
      attachments,
      requires_reply,
      expects_ack,
      thread_id,
    }) => {
      try {
        const fromId = resolveCallerSessionId(session_id);
        const res = await relay.spawn({
          from_peer_id: fromId,
          project,
          workspace_path,
          agent_kind: agent_kind as AgentKind,
          alias,
          role,
          tags,
          title,
          model,
          effort: effort as ReasoningEffort | undefined,
          permission_mode: permission_mode as ClaudePermissionMode | undefined,
          subject,
          prompt,
          attachments: attachments as Attachment[] | undefined,
          requires_reply,
          expects_ack,
          thread_id,
        });

        const needsFlush =
          !res.executed &&
          res.spawn.status === "pending" &&
          !isDispatcherAlive("antigravity");

        return textResult({
          ok: res.succeeded || res.spawn.status === "pending",
          spawn_id: res.spawn.spawn_id,
          status: res.spawn.status,
          project_name: res.spawn.project_name,
          ...(res.spawn.effort ? { effort: res.spawn.effort } : {}),
          ...(res.spawn.permission_mode
            ? { permission_mode: res.spawn.permission_mode }
            : {}),
          msg_id: res.message.msg_id,
          thread_id: res.message.thread_id,
          new_peer: res.new_peer
            ? {
                peer_id: res.new_peer.peer_id,
                native_id: res.new_peer.native_id,
                project_name: res.new_peer.project_name,
                alias: res.new_peer.alias,
                qualified_alias: res.new_peer.qualified_alias,
                workspace_path: res.new_peer.workspace_path,
              }
            : null,
          channel: res.channel,
          needs_wakeup_flush: needsFlush,
          flush_command: needsFlush ? resolveFlushCommand("antigravity") : undefined,
          warning: res.warning,
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.tool(
    "nuntia_reply",
    "Send a one-shot reply to an existing message (only use when original message has requires_reply=true or you have requested deliverables to return). Automatically links thread_id, marks original as replied, and defaults reply requires_reply=false so delivery terminates cleanly.",
    {
      session_id: z
        .string().max(512)
        .optional()
        .describe("Replier's current conversation ID (UUID) or peer_id."),
      msg_id: z.string().max(256).describe("The original msg_id being replied to."),
      body: z.string().max(1048576).min(1).describe("Exact verbatim reply body."),
      subject: z.string().max(1024).optional(),
      attachments: z.array(AttachmentSchema).max(100).optional(),
      delivery_mode: DeliveryModeSchema.optional().default("wake"),
      requires_reply: z.boolean().optional().default(false),
    },
    async ({
      session_id,
      msg_id,
      body,
      subject,
      attachments,
      delivery_mode,
      requires_reply,
    }) => {
      try {
        const fromId = resolveCallerSessionId(session_id);
        const result = await relay.reply({
          from_peer_id: fromId,
          msg_id,
          body,
          subject,
          attachments: attachments as Attachment[] | undefined,
          delivery_mode: delivery_mode as DeliveryMode,
          requires_reply,
        });
        const hint = buildDeliveryHint(result);
        return textResult({
          ok: true,
          msg_id: result.message.msg_id,
          reply_to_msg_id: result.message.reply_to_msg_id,
          thread_id: result.message.thread_id,
          status: result.message.status,
          body_sha256: result.message.body_sha256,
          to: {
            peer_id: result.to_peer.peer_id,
            project_name: result.to_peer.project_name,
            alias: result.to_peer.alias,
            qualified_alias: result.to_peer.qualified_alias,
          },
          push_attempted: result.push_attempted,
          push_succeeded: result.push_succeeded,
          delivery_channel: result.delivery_channel,
          ...hint,
          warning: hint.push_mode === "sidecar_async" || hint.push_mode === "cli_flush_required"
            ? undefined
            : result.warning,
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.tool(
    "nuntia_read_inbox",
    "Read unread or recent messages addressed to the current conversation with full lossless verbatim body, attachments, and SHA-256 verification.",
    {
      session_id: z
        .string().max(512)
        .optional()
        .describe("Your current conversation ID (UUID) or peer_id."),
      unread_only: z.boolean().optional().default(true),
      limit: z.number().int().min(1).max(100).optional().default(20),
    },
    async ({ session_id, unread_only, limit }) => {
      try {
        const sid = resolveCallerSessionId(session_id);
        const peer = relay.resolveSenderPeer(sid, defaultAgent);
        const messages = relay.store.getInbox(peer.peer_id, {
          unread_only,
          limit,
        });
        return textResult({
          peer_id: peer.peer_id,
          alias: peer.alias,
          count: messages.length,
          messages: messages.map((m) => ({
            ...m,
            from_alias: relay.store.getPeerById(m.from_peer_id)?.alias ?? null,
            integrity_ok: verifyMessageIntegrity(m),
          })),
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.tool(
    "nuntia_get_message",
    "Fetch a single message by msg_id (caller must pass session_id and be its sender or recipient) with 100% lossless verbatim body, attachments, SHA-256 verification, and delivery audit logs.",
    {
      session_id: z
        .string().max(512)
        .optional()
        .describe("Your current conversation/thread ID (UUID) or peer_id. Required: only the sender or recipient of a message may access it."),
      msg_id: z.string().max(256).describe("Message ID (msg_...)."),
    },
    async ({ session_id, msg_id }) => {
      try {
        const msg = relay.getMessageForCaller(msg_id, {
          callerSessionId: resolveCallerSessionId(session_id),
          defaultAgent,
        });
        return textResult({
          message: msg,
          from_peer: toPublicPeer(relay.store.getPeerById(msg.from_peer_id)),
          to_peer: toPublicPeer(relay.store.getPeerById(msg.to_peer_id)),
          integrity_ok: verifyMessageIntegrity(msg),
          delivery_log: relay.store.getDeliveryLogs(msg_id),
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.tool(
    "nuntia_ack",
    "Silently acknowledge receipt/completion of a message. Updates local status to 'acked' WITHOUT waking the sender.",
    {
      session_id: z
        .string().max(512)
        .optional()
        .describe("Your current conversation/thread ID (UUID) or peer_id. Required: only the recipient may acknowledge."),
      msg_id: z.string().max(256).describe("Message ID (msg_...) to acknowledge."),
      note: z
        .string()
        .max(4096)
        .optional()
        .describe("Optional short status note recorded in the audit log (e.g. 'applied fix')."),
    },
    async ({ session_id, msg_id, note }) => {
      try {
        const updated = relay.ack(msg_id, note, {
          callerSessionId: resolveCallerSessionId(session_id),
          defaultAgent,
        });
        return textResult({
          ok: true,
          msg_id: updated.msg_id,
          status: updated.status,
          acked_at: updated.acked_at,
          ack_note: updated.ack_note,
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.tool(
    "nuntia_get_thread",
    "Inspect an entire message thread (all messages in chronological order with verbatim bodies and delivery/ACK states).",
    {
      session_id: z
        .string().max(512)
        .optional()
        .describe("Your current conversation/thread ID (UUID) or peer_id. Required: you only see the messages in the thread that you sent or received."),
      thread_id: threadIdSchema.describe("Thread ID (thr_...)."),
    },
    async ({ session_id, thread_id }) => {
      try {
        const { thread, messages } = relay.getThreadForCaller(thread_id, {
          callerSessionId: resolveCallerSessionId(session_id),
          defaultAgent,
        });
        return textResult({
          thread,
          messages: messages.map((m) => ({
            ...m,
            from_alias: relay.store.getPeerById(m.from_peer_id)?.alias ?? null,
            to_alias: relay.store.getPeerById(m.to_peer_id)?.alias ?? null,
            integrity_ok: verifyMessageIntegrity(m),
          })),
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(`[nuntia-mcp] fatal: ${err instanceof Error ? err.stack : String(err)}\n`);
  process.exit(1);
});
