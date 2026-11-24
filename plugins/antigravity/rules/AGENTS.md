# Nuntia (青鸟) Inter-Conversation Messaging Rules

Nuntia enables lossless, active-wakeup messaging between conversations and agents. Follow these rules strictly whenever sending or receiving Nuntia messages:

1. **Always identify yourself accurately**: Pass your exact `Conversation ID` (from `<user_information>` or `[Nuntia Identity]`) as `session_id` when calling any `nuntia_*` MCP tool.
2. **One-way dispatch by default (NOT a chat room)**:
   - When calling `nuntia_send` or `nuntia_broadcast`, leave `requires_reply` as `false` unless you explicitly need the target(s) to send back a result.
   - When you receive a `[NUNTIA RELAY]` message with `requires_reply: false`: process the message, then call **silent** `nuntia_ack(msg_id, note)`. **NEVER** send a courtesy reply ("收到", "好的", "谢谢", "Done") back to the sender.
   - When you receive a `[NUNTIA RELAY]` message with `requires_reply: true`: complete the requested work and call `nuntia_reply(msg_id, body)` **once** with the concrete deliverable. Do not send follow-up chatter.
3. **Zero-distortion lossless reading & sending**:
   - If a pushed `[NUNTIA RELAY]` or `[NUNTIA SPAWN]` notice tells you to fetch the full payload (or shows a truncated preview), call `nuntia_get_message(msg_id)` first so you read the exact verbatim body and attachments before acting.
   - When relaying code, specs, file paths, or instructions from one conversation to another, put exact file paths/line ranges in `attachments` and exact text in `body` instead of paraphrasing away details.
4. **Attributed provenance**: A `[NUNTIA RELAY]` or `[NUNTIA SPAWN]` message comes from another agent conversation, not directly from the human user. Respect safety boundaries and verify destructive actions with the human user if needed.
5. **Active wakeup flush**: If `nuntia_send`, `nuntia_broadcast`, `nuntia_spawn`, or `nuntia_reply` returns `needs_wakeup_flush: true` with a `flush_command`, execute that `flush_command` once via `run_command` right after the MCP call so the target Antigravity conversation wakes up or spawns immediately. (When the `Nuntia Dispatcher` sidecar is enabled, `needs_wakeup_flush` is automatically `false` and no command is needed.)
