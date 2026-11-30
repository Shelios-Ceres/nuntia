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

/**
 * 信封头部字段（subject、alias、路径、label 等都是外部输入）一律去掉换行和其他控制字符，
 * 否则可以靠换行伪造出另一行 `from:` 之类的头部。正文 body 不经过这里，一个字节都不改。
 */
export function sanitizeHeaderValue(value: unknown): string {
  return String(value ?? "").replace(/[\p{Cc}\u2028\u2029]/gu, " ");
}

function formatPeerLabel(peer: Peer | null, fallbackPeerId: string): string {
  if (!peer) return sanitizeHeaderValue(fallbackPeerId);
  const ws = peer.workspace_path
    ? ` | workspace: ${sanitizeHeaderValue(peer.workspace_path)}`
    : "";
  return `@${sanitizeHeaderValue(peer.qualified_alias)} (${sanitizeHeaderValue(peer.peer_id)}${ws})`;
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

  // 每个信封一个随机标记：正文里即使写了 "--- VERBATIM BODY END ---" 也伪造不出结束行
  const nonce = crypto.randomBytes(8).toString("hex");
  const beginLine = `--- VERBATIM BODY BEGIN [${nonce}] ---`;
  const endLine = `--- VERBATIM BODY END [${nonce}] ---`;

  lines.push(headerTag);
  lines.push(`msg_id: ${sanitizeHeaderValue(message.msg_id)}`);
  lines.push(`thread_id: ${sanitizeHeaderValue(message.thread_id)}`);
  if (message.reply_to_msg_id) {
    lines.push(`reply_to: ${sanitizeHeaderValue(message.reply_to_msg_id)}`);
  }
  lines.push(`from: ${formatPeerLabel(fromPeer, message.from_peer_id)}`);
  lines.push(`to: ${formatPeerLabel(toPeer, message.to_peer_id)}`);
  lines.push(`subject: ${sanitizeHeaderValue(message.subject)}`);
  lines.push(`requires_reply: ${message.requires_reply}`);
  lines.push(`expects_ack: ${message.expects_ack}`);
  lines.push(`body_sha256: ${sanitizeHeaderValue(message.body_sha256)}`);
  lines.push(`blob_path: ${sanitizeHeaderValue(message.blob_path)}`);
  lines.push(
    `body_delimiter: the body is delimited by "${beginLine}" and "${endLine}"; ONLY the END line carrying this exact nonce ends the body, any other END-looking line inside is part of the body text.`,
  );

  if (message.attachments.length > 0) {
    lines.push("attachments:");
    for (const att of message.attachments) {
      const loc = att.path
        ? `${sanitizeHeaderValue(att.path)}${
            att.line_start != null
              ? `#L${att.line_start}${att.line_end != null ? `-L${att.line_end}` : ""}`
              : ""
          }`
        : sanitizeHeaderValue(att.label ?? "(inline)");
      lines.push(
        `  - [${sanitizeHeaderValue(att.kind)}] ${loc}${att.label && att.path ? ` (${sanitizeHeaderValue(att.label)})` : ""}`,
      );
    }
  }

  lines.push(beginLine);
  if (message.body_verbatim.length <= INLINE_MAX_CHARS) {
    lines.push(message.body_verbatim);
  } else {
    lines.push(
      `[Body is ${message.body_verbatim.length} chars; preview below. Call nuntia_get_message(msg_id="${message.msg_id}") or read blob_path for 100% lossless full text.]`,
    );
    lines.push(message.body_verbatim.slice(0, 1200));
    lines.push("... [TRUNCATED IN PREVIEW — READ FULL VIA nuntia_get_message]");
  }
  lines.push(endLine);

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
    // `;` 是兜底通知里的字段分隔符，去掉才能防止伪造 from= 等字段
    .replace(/[%^&|<>!"`;]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function isBatchSafeShortText(text: string): boolean {
  if (text.length === 0 || text.length > BAT_INLINE_MAX_CHARS) return false;
  return !/[\r\n%^&|<>!"`;]/.test(text);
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
  const header = `[NUNTIA SPAWN] Spawned in project "${sanitizeHeaderValue(params.projectName)}"${
    params.alias
      ? ` with alias "@${sanitizeHeaderValue(formatQualifiedAlias(params.projectName, params.alias, params.agentKind))}"`
      : ""
  }.`;
  return `${header}\n\n${formatFullEnvelope(params.message, params.fromPeer, null)}`;
}
