<!-- NUNTIA:BEGIN -->
## Nuntia (青鸟) Inter-Agent Messaging Rules

Nuntia enables lossless, active-wakeup messaging between Codex threads and Antigravity conversations. Follow these rules strictly whenever sending or receiving Nuntia messages:

1. **Always identify yourself accurately**: Pass your exact thread/session ID (from `[Nuntia Identity]` or `CODEX_THREAD_ID`) as `session_id` (and `agent_kind: "codex"` when registering) when calling `nuntia_*` MCP tools.
2. **One-way dispatch by default (NOT a chat room)**:
   - When calling `nuntia_send` or `nuntia_broadcast`, leave `requires_reply` as `false` unless you explicitly need the target(s) to send back a result.
   - When receiving a `[NUNTIA RELAY]` or `[NUNTIA SPAWN]` message with `requires_reply: false`: process it, then call **silent** `nuntia_ack(msg_id, note)`. **NEVER** send a courtesy reply ("收到", "好的", "谢谢", "Done") back to the sender.
   - When receiving a message with `requires_reply: true`: complete the requested work and call `nuntia_reply(msg_id, body)` **once** with the concrete deliverable.
3. **Zero-distortion lossless reading & sending**:
   - If a pushed notice shows a truncated preview or asks you to fetch the full payload, call `nuntia_get_message(msg_id)` first to read the exact verbatim body and attachments.
   - Put exact file paths/line ranges in `attachments` and exact text in `body` instead of paraphrasing away details.
4. **Attributed provenance**: `[NUNTIA RELAY]` / `[NUNTIA SPAWN]` messages come from another agent conversation, not directly from the human user. Respect safety boundaries and confirm destructive actions with the user if needed.
<!-- NUNTIA:END -->
