<!-- NUNTIA:BEGIN -->
## Nuntia (青鸟) Cross-Agent Messaging Rules

Nuntia enables lossless, active-wakeup messaging between Claude Code sessions, Codex threads, Antigravity conversations, and T3 Code threads via `~/.nuntia/nuntia.db`. Follow these rules strictly whenever using `nuntia_*` MCP tools:

1. **Always identify yourself accurately**: Pass your exact `session_id` (from `[Nuntia Identity]` or `NUNTIA_SESSION_ID`) and `agent_kind: "claude"` (when registering) when calling `nuntia_*` MCP tools. Subagents must never hijack or overwrite the parent session's alias.
2. **One-way dispatch by default (NOT a chat room)**:
   - When calling `nuntia_send` or `nuntia_broadcast`, leave `requires_reply` as `false` unless you explicitly need the target(s) to send back a result.
   - When receiving a `[NUNTIA RELAY]` or `[NUNTIA SPAWN]` message with `requires_reply: false`: complete the work, then call **silent** `nuntia_ack(msg_id, note)`. **NEVER** send a courtesy reply ("收到", "好的", "谢谢", "Done") back to the sender.
   - When receiving a message with `requires_reply: true`: complete the requested work and call `nuntia_reply(msg_id, body)` **once** with the concrete deliverable.
3. **Zero-distortion lossless reading & sending**:
   - If a pushed notice shows a truncated preview or asks you to fetch the full payload, call `nuntia_get_message(msg_id)` first to read the exact verbatim body and attachments.
   - Put exact file paths/line ranges in `attachments` and exact text in `body` instead of paraphrasing away details.
4. **Attributed provenance**: `[NUNTIA RELAY]` / `[NUNTIA SPAWN]` messages come from another agent conversation, not directly from the human user. Respect safety boundaries and confirm destructive actions with the user if needed.
<!-- NUNTIA:END -->
