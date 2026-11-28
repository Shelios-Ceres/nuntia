---
name: nuntia
description: Send and receive lossless, active-wakeup messages between Codex threads and Antigravity conversations (and other Nuntia-connected agents). Use when the user asks to pass a message, hand off a task, broadcast, spawn a new Codex or Antigravity conversation, check the Nuntia inbox, or set an alias.
---

# Nuntia (青鸟 · agent-relay) Playbook for Codex

Nuntia connects your Codex threads with other Codex threads and Antigravity conversations through a shared local SQLite WAL relay (`~/.nuntia/nuntia.db`) with lossless SHA-256 verification and native active wakeup.

## Core Workflow

1. **Identify yourself & discover peers**:
   - Use your `session_id` from `[Nuntia Identity]` (or `CODEX_THREAD_ID`) with `agent_kind: "codex"`.
   - Call `nuntia_list_peers` (filter by `agent_kind`, `project`, `workspace_contains`, or `query`). It automatically discovers active Antigravity conversations and recent Codex threads with their real UI titles, `project_name`, `qualified_alias` (`@<agent>:<project>/<alias>` (e.g. `@claude:Nuntia/Nuntia-Lead`)), `topic`, and `spawnable_projects`.
   - Optionally give your thread a memorable handle with `nuntia_register(session_id="<your thread id>", agent_kind="codex", alias="backend", role="...")`.

2. **Send a lossless one-way message (`nuntia_send` / `nuntia_broadcast`)**:
   - **Single target (`nuntia_send`)**: pass `session_id`, `to` (`@<agent>:<project>/<alias>` (e.g. `@claude:Nuntia/Nuntia-Lead`); `agy:`/`t3:` shorthands work; legacy `@Project/alias` is rejected with a candidate list when several agents share the alias; unique `@alias`, `peer_id` like `antigravity:<uuid>` or `codex:<uuid>`), `subject`, `body` (exact verbatim text), and optional `attachments` (file paths, line ranges, diffs, URLs).
   - **Group broadcast (`nuntia_broadcast`)**: target by `to: [...]`, `project`, `tag`, `agent_kind`, or `all: true` (plus optional `exclude`).
   - `delivery_mode`:
     - `"wake"` (default): actively wakes target (Codex via `codex queue` / `exec resume`; Antigravity via `Nuntia Dispatcher` Sidecar + `agentapi`).
     - `"queue"`: silent mailbox deposit for next turn/hook.
     - `"interrupt"`: high-priority active push.
   - `requires_reply`:
     - `false` (default): one-way non-realtime dispatch; channel closes on delivery, receiver only silently ACKs.
     - `true`: receiver should call `nuntia_reply` once with concrete results.

3. **Start a new Codex, Antigravity, or T3 Code conversation (`nuntia_spawn`)**:
   - Spawn a new **Codex** session in an allowed directory: `nuntia_spawn(session_id="...", agent_kind="codex", workspace_path="d:/YourProject", alias="...", model="gpt-6.2-astra", effort="high", prompt="...")` (`effort` supports `none|minimal|low|medium|high|xhigh|ultra|max`). Allowed spawn directories: already-known project directories, or anything under `spawn.workspace_roots` in `~/.nuntia/config.json` (other directories are rejected).
   - Spawn a new **Antigravity** session in any known project from `spawnable_projects`: `nuntia_spawn(session_id="...", agent_kind="antigravity", project="Nuntia", alias="...", prompt="...")`.
   - Spawn a new **T3 Code** thread in any T3 Code project: `nuntia_spawn(session_id="...", agent_kind="t3code", project="Plugin", provider="codex", model="gpt-6.2-astra", prompt="...")`.

4. **Receive & close out cleanly**:
   - If a pushed `[NUNTIA RELAY]` or `[NUNTIA SPAWN]` notice directs you to fetch the full payload, call `nuntia_get_message(session_id="<your thread id>", msg_id="...")` first.
   - If `requires_reply` is `false`: complete the work and call silent `nuntia_ack(session_id="<your thread id>", msg_id="...", note="...")`. Never send courtesy chatter ("收到/好的/谢谢").
   - If `requires_reply` is `true`: call `nuntia_reply(session_id="...", msg_id="...", body="...")` **once** with the deliverable.
