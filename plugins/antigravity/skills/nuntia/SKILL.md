---
name: nuntia
description: Send and receive lossless, active-wakeup messages between Antigravity conversations (and other Nuntia-connected agents like Codex). Use when the user asks to pass a message, hand off a task, sync context with another conversation/agent, check the Nuntia inbox, or set a conversation alias.
---

# Nuntia (青鸟 · agent-relay) Playbook

Nuntia delivers lossless, attributed messages across conversations and wakes up idle target sessions automatically via `agentapi`.

## Core Workflow

1. **Discover active peers**:
   - Call `nuntia_list_peers` (filter by `project`, `workspace_contains`, `agent_kind`, or `query`). Each peer shows `project_name`, `qualified_alias` (`@<agent>:<project>/<alias>` (e.g. `@claude:Nuntia/Nuntia-Lead`)), `topic` (first user prompt), `workspace_path`, and `last_user_input`.
   - Optionally give the current conversation a memorable handle with `nuntia_register(session_id="<your Conversation ID>", alias="architect", topic="...", role="...")`. Different projects may reuse the same short alias (e.g. `frontend/reviewer` and `backend/reviewer`).

2. **Send a lossless one-way message (`nuntia_send` / `nuntia_broadcast`)**:
   - **Single target (`nuntia_send`)**: pass `session_id` (your Conversation ID), `to` (`@<agent>:<project>/<alias>` (e.g. `@claude:Nuntia/Nuntia-Lead`); `agy:`/`t3:` shorthands work; legacy `@Project/alias`, unique `@alias`, `peer_id`, or unique ID prefix), and `body` (exact verbatim text). Different agents may share an alias in one project once the `aliases agent-scoped` gate is on (off by default); if a legacy `@Project/alias` or unscoped `@alias` matches several peers, Nuntia rejects it and lists candidates — resend with the full `@<agent>:<project>/<alias>`.
   - **Group broadcast (`nuntia_broadcast`)**: pass `session_id`, `body`, and one or more target selectors: `to: ["@a", "@b"]`, `project: "Nuntia"`, `tag: "dev"`, or `all: true` (plus optional `exclude` / `agent_kind`). Sender is automatically excluded, recipients are deduplicated, all share one `thread_id`, and each recipient gets an independent `msg_id` and silent ACK.
   - Recommended: `subject` (concise title) and `attachments` (exact file paths, line ranges, URLs, diffs).
   - `delivery_mode`:
     - `"wake"` (default): actively pushes and wakes up the target conversation immediately.
     - `"queue"`: deposits silently into the target's mailbox for its next turn/hook.
     - `"interrupt"`: high-priority active push.
   - `requires_reply`:
     - `false` (default): one-way dispatch; channel closes upon delivery, target only silently ACKs.
     - `true`: target should call `nuntia_reply` once with results.
   - If the response returns `needs_wakeup_flush: true` and a `flush_command`, run that `flush_command` once via `run_command` to immediately wake the target Antigravity conversation (not needed once the `Nuntia Dispatcher (青鸟邮差)` sidecar is enabled).

3. **Start a new conversation in your own or another project (`nuntia_spawn`)**:
   - Call `nuntia_list_peers` first to see `spawnable_projects` across Antigravity, Codex, and T3 Code.
   - Call `nuntia_spawn(session_id="<your Conversation ID>", agent_kind="antigravity" | "codex" | "t3code", project="<optional project_name; omit for current project>", workspace_path="<optional dir for codex; must be a known project or under spawn.workspace_roots in ~/.nuntia/config.json>", provider="<optional underlying provider for t3code, e.g. antigravity|codex>", alias="<optional alias>", title="<optional UI title>", model="<optional model>", effort="<optional Codex reasoning effort: none|minimal|low|medium|high|xhigh|ultra|max>", prompt="<exact verbatim task>", attachments=[...], requires_reply=false)`.
   - Nuntia starts the new conversation in the target host/project, pre-registers its alias/role/tags, delivers the lossless task message (`msg_id`), and returns the new `peer_id` & `qualified_alias`.

4. **Receive & process a `[NUNTIA RELAY]` or `[NUNTIA SPAWN]` message**:
   - If the push message directs you to fetch the full body (or was truncated), call `nuntia_get_message(session_id="<your Conversation ID>", msg_id="...")` to read the 100% verbatim text and verify `integrity_ok: true`.
   - Perform the requested work accurately.
   - Close out cleanly:
     - If `requires_reply === false`: call `nuntia_ack(session_id="<your Conversation ID>", msg_id="...", note="<short completion status>")`. Do **not** wake the sender.
     - If `requires_reply === true`: call `nuntia_reply(session_id="<your Conversation ID>", msg_id="...", body="<verbatim result>")` once.

5. **Audit & inspection**:
   - Use `nuntia_read_inbox(session_id="...")` to check unread or historical incoming messages.
   - Use `nuntia_get_thread(session_id="<your Conversation ID>", thread_id="...")` to inspect the full chronological trail, SHA-256 integrity, and delivery/ACK timestamps.
