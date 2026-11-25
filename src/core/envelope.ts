import crypto from "node:crypto";
import type { AgentKind, Message, Peer } from "./types.js";
import { formatQualifiedAlias } from "./address.js";

const INLINE_MAX_CHARS = 5000;
const BAT_INLINE_MAX_CHARS = 400;

export function sha256Text(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

export function verifyMessageIntegrity(message: Message): boolean {
  return sha256Text(message.body_verbatim) === message.body_sha256;
}

function formatPeerLabel(peer: Peer | null, fallbackPeerId: string): string {
  if (!peer) return fallbackPeerId;
  const ws = peer.workspace_path ? ` | workspace: ${peer.workspace_path}` : "";
  return `@${peer.qualified_alias} (${peer.peer_id}${ws})`;
}

/**
 * Formats a lossless, clearly attributed Nuntia envelope for direct push
 * (when bypassing cmd.exe / shell) or Hook systemMessage injection.
 */
export function formatFullEnvelope(
  message: Message,
  fromPeer: Peer | null,
  toPeer: Peer | null,
): string {
  const lines: string[] = [];
  const headerTag =
    message.delivery_mode === "interrupt"
      ? "[NUNTIA RELAY · INTERRUPT]"
      : "[NUNTIA RELAY]";

  lines.push(headerTag);
  lines.push(`msg_id: ${message.msg_id}`);
  lines.push(`thread_id: ${message.thread_id}`);
  if (message.reply_to_msg_id) {
    lines.push(`reply_to: ${message.reply_to_msg_id}`);
  }
  lines.push(`from: ${formatPeerLabel(fromPeer, message.from_peer_id)}`);
  lines.push(`to: ${formatPeerLabel(toPeer, message.to_peer_id)}`);
  lines.push(`subject: ${message.subject}`);
  lines.push(`requires_reply: ${message.requires_reply}`);
  lines.push(`expects_ack: ${message.expects_ack}`);
  lines.push(`body_sha256: ${message.body_sha256}`);
  lines.push(`blob_path: ${message.blob_path}`);

  if (message.attachments.length > 0) {
    lines.push("attachments:");
    for (const att of message.attachments) {
      const loc = att.path
        ? `${att.path}${
            att.line_start != null
              ? `#L${att.line_start}${att.line_end != null ? `-L${att.line_end}` : ""}`
              : ""
          }`
        : att.label ?? "(inline)";
      lines.push(`  - [${att.kind}] ${loc}${att.label && att.path ? ` (${att.label})` : ""}`);
    }
  }

  lines.push("--- VERBATIM BODY BEGIN ---");
  if (message.body_verbatim.length <= INLINE_MAX_CHARS) {
    lines.push(message.body_verbatim);
  } else {
    lines.push(
      `[Body is ${message.body_verbatim.length} chars; preview below. Call nuntia_get_message(msg_id="${message.msg_id}") or read blob_path for 100% lossless full text.]`,
    );
    lines.push(message.body_verbatim.slice(0, 1200));
    lines.push("... [TRUNCATED IN PREVIEW — READ FULL VIA nuntia_get_message]");
  }
  lines.push("--- VERBATIM BODY END ---");

  lines.push("protocol:");
  if (message.requires_reply) {
    lines.push(
      `- This message explicitly requests ONE reply. After completing the requested work, call nuntia_reply(msg_id="${message.msg_id}", body="...") to send the result back.`,
    );
  } else {
    lines.push(
      `- One-way dispatch (requires_reply=false). Process the message, then call nuntia_ack(msg_id="${message.msg_id}") silently. Do NOT send a courtesy reply back to the sender.`,
    );
  }
  lines.push(
    `- Note: This is an attributed inter-agent message via Nuntia, NOT a direct human user message.`,
  );

  return lines.join("\n");
}

function sanitizeForWindowsBatch(input: string): string {
  // Remove characters that cmd.exe / .bat files interpret or break on.
  return input
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[%^&|<>!"`]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function isBatchSafeShortText(text: string): boolean {
  if (text.length === 0 || text.length > BAT_INLINE_MAX_CHARS) return false;
  return !/[\r\n%^&|<>!"`]/.test(text);
}

/**
 * Formats a single-line, cmd.exe-safe dispatch notice for Windows `.bat` fallback
 * when `ANTIGRAVITY_AGENTAPI_EXE` is unavailable. Guarantees zero cmd.exe mangling
 * while directing the receiver to fetch the 100% lossless verbatim body via MCP.
 */
export function formatWindowsBatchSafeNotice(
  message: Message,
  fromPeer: Peer | null,
): string {
  const fromAlias = sanitizeForWindowsBatch(
    fromPeer?.qualified_alias ?? fromPeer?.alias ?? message.from_peer_id,
  );
  const subject = sanitizeForWindowsBatch(message.subject).slice(0, 120);
  const parts: string[] = [
    `[NUNTIA RELAY]`,
    `msg_id=${message.msg_id}`,
    `thread_id=${sanitizeForWindowsBatch(message.thread_id)}`,
    `from=@${fromAlias}`,
    `subject=${subject}`,
    `requires_reply=${message.requires_reply}`,
    `sha256=${message.body_sha256.slice(0, 16)}`,
  ];

  if (isBatchSafeShortText(message.body_verbatim) && message.attachments.length === 0) {
    parts.push(`body=${message.body_verbatim}`);
  } else {
    parts.push(
      `Call nuntia_get_message with msg_id ${message.msg_id} to read the full lossless verbatim body and attachments.`,
    );
  }

  if (message.requires_reply) {
    parts.push(
      `After completing the task, call nuntia_reply with msg_id ${message.msg_id}.`,
    );
  } else {
    parts.push(
      `One-way dispatch: process and call silent nuntia_ack with msg_id ${message.msg_id}; do not send a courtesy reply.`,
    );
  }

  return parts.join(" ; ");
}

export function formatPushTitle(message: Message, fromPeer: Peer | null): string {
  const sender = sanitizeForWindowsBatch(
    fromPeer ? `@${fromPeer.qualified_alias}` : message.from_peer_id,
  );
  const cleanSubject = sanitizeForWindowsBatch(message.subject).slice(0, 60);
  return `Nuntia: ${sender} to ${cleanSubject || "Message"}`;
}

export function formatSpawnPromptWindowsBatchSafe(params: {
  message: Message;
  fromPeer: Peer | null;
  projectName: string;
  alias?: string | null;
}): string {
  const { message, fromPeer, projectName, alias } = params;
  const fromAlias = sanitizeForWindowsBatch(
    fromPeer?.qualified_alias ?? fromPeer?.alias ?? message.from_peer_id,
  );
  const subject = sanitizeForWindowsBatch(message.subject).slice(0, 120);
  const parts: string[] = [
    `[NUNTIA SPAWN]`,
    `msg_id=${message.msg_id}`,
    `thread_id=${sanitizeForWindowsBatch(message.thread_id)}`,
    `from=@${fromAlias}`,
    `project=${sanitizeForWindowsBatch(projectName)}`,
  ];
  if (alias) {
    parts.push(`assigned_alias=${sanitizeForWindowsBatch(alias)}`);
  }
  parts.push(`subject=${subject}`);
  parts.push(`requires_reply=${message.requires_reply}`);
  parts.push(`sha256=${message.body_sha256.slice(0, 16)}`);

  if (
    isBatchSafeShortText(message.body_verbatim) &&
    message.attachments.length === 0
  ) {
    parts.push(`task=${message.body_verbatim}`);
  } else {
    parts.push(
      `Call nuntia_get_message with msg_id ${message.msg_id} immediately to read your full lossless task instructions and attachments.`,
    );
  }

  if (message.requires_reply) {
    parts.push(
      `When finished, call nuntia_reply with msg_id ${message.msg_id} to send your result back to @${fromAlias}.`,
    );
  } else {
    parts.push(
      `One-way dispatch: complete the task and call silent nuntia_ack with msg_id ${message.msg_id}; do not send a courtesy reply.`,
    );
  }

  return parts.join(" ; ");
}

export function formatSpawnPromptFull(params: {
  message: Message;
  fromPeer: Peer | null;
  projectName: string;
  agentKind: AgentKind;
  alias?: string | null;
}): string {
  const header = `[NUNTIA SPAWN] Spawned in project "${params.projectName}"${
    params.alias
      ? ` with alias "@${formatQualifiedAlias(params.projectName, params.alias, params.agentKind)}"`
      : ""
  }.`;
  return `${header}\n\n${formatFullEnvelope(params.message, params.fromPeer, null)}`;
}
