---
name: nuntia
description: Send and receive lossless, active-wakeup messages between Claude Code sessions, Codex threads, Antigravity conversations, and T3 Code threads. Use when the user asks to pass a message, hand off a task, broadcast, spawn a new conversation across hosts, check the Nuntia inbox, or set an alias.
---

# Nuntia (青鸟 · agent-relay) Playbook for Claude Code

Nuntia connects your Claude Code CLI and Claude Desktop Code sessions with Antigravity, Codex, and T3 Code sessions through a shared local SQLite WAL relay (`~/.nuntia/nuntia.db`) with lossless SHA-256 verification.

## Core Workflow

1. **Identify yourself & discover peers**:
   - Use your `session_id` from `[Nuntia Identity]` (or `NUNTIA_SESSION_ID`) with `agent_kind: "claude"`.
   - Call `nuntia_list_peers` (filter by `agent_kind`, `project`, `workspace_contains`, or `query`). It automatically discovers active Antigravity conversations, Codex threads, Claude sessions (CLI & Desktop), and T3 Code threads with `project_name`, `qualified_alias` (`@<agent>:<project>/<alias>` (e.g. `@claude:Nuntia/Nuntia-Lead`)), `topic`, and `spawnable_projects`.
   - Optionally assign a memorable handle with `nuntia_register(session_id="<your session id>", agent_kind="claude", alias="backend", role="...")`.

2. **Send a lossless one-way message (`nuntia_send` / `nuntia_broadcast`)**:
   - **Single target (`nuntia_send`)**: pass `session_id`, `to` (`@<agent>:<project>/<alias>` (e.g. `@claude:Nuntia/Nuntia-Lead`); `agy:`/`t3:` shorthands work; legacy `@Project/alias` is rejected with a candidate list when several agents share the alias; unique `@alias`, `peer_id` like `claude:<uuid>`, `antigravity:<uuid>`, `codex:<uuid>`, or `t3code:<id>`), `subject`, `body` (exact verbatim text), and optional `attachments`.
   - **Group broadcast (`nuntia_broadcast`)**: target by `to: [...]`, `project`, `tag`, `agent_kind`, or `all: true` (plus optional `exclude`).
   - `delivery_mode`:
     - `"wake"` (default): actively wakes target (exited Claude via `claude -p --resume`; live Claude via `Stop` / `asyncRewake` / `UserPromptSubmit` hook without forking; Antigravity via Sidecar; Codex via `codex queue` / `exec resume`).
     - `"queue"`: silent mailbox deposit for next turn/hook.
     - `"interrupt"`: high-priority active push.
   - `requires_reply`:
     - `false` (default): one-way dispatch; receiver processes and calls silent `nuntia_ack`.
     - `true`: receiver calls `nuntia_reply` once with results.

3. **Start a new session in any host (`nuntia_spawn`)**:
   - Spawn a new **Claude Code** session in an allowed directory: `nuntia_spawn(session_id="...", agent_kind="claude", workspace_path="/path/to/project", alias="...", model="sonnet", effort="high", permission_mode="acceptEdits", prompt="...")` (`effort`: `low|medium|high|xhigh|max`; `permission_mode`: `acceptEdits|auto|bypassPermissions|manual|dontAsk|plan`; `bypassPermissions`/`auto` are refused unless `spawn.allow_elevated_permission_modes` is `true` in `~/.nuntia/config.json` (off by default), and every such spawn is written to `~/.nuntia/logs/spawn-audit.log`). Allowed spawn directories: already-known project directories, or anything under `spawn.workspace_roots` in `~/.nuntia/config.json` (other directories are rejected).
   - Spawn **Codex**: `nuntia_spawn(session_id="...", agent_kind="codex", workspace_path="/path/to/project", alias="...", model="...", effort="high", prompt="...")`.
   - Spawn **Antigravity**: `nuntia_spawn(session_id="...", agent_kind="antigravity", project="my-app", alias="...", prompt="...")`.
   - Spawn **T3 Code**: `nuntia_spawn(session_id="...", agent_kind="t3code", project="my-app", provider="claude", model="...", prompt="...")`.

4. **Receive & close out cleanly**:
   - If a pushed `[NUNTIA RELAY]` or `[NUNTIA SPAWN]` notice directs you to fetch the full payload, call `nuntia_get_message(session_id="<your session id>", msg_id="...")` first.
   - If `requires_reply` is `false`: complete the work and call silent `nuntia_ack(session_id="<your session id>", msg_id="...", note="...")`. Never send courtesy chatter ("收到/好的/谢谢").
   - If `requires_reply` is `true`: call `nuntia_reply(session_id="...", msg_id="...", body="...")` **once** with the deliverable.
