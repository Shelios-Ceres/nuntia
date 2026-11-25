# Nuntia（青鸟 · agent-relay）

**Nuntia** is a lossless, active-wakeup inter-agent and cross-conversation messaging relay.

- **Cross-conversation & Cross-agent**: Built around a durable local SQLite WAL broker (`~/.nuntia/nuntia.db`), pluggable per-agent push adapters, and a standard MCP server.
- **Step 1 (Ready) — Google Antigravity Native Plugin**:
  - Auto-registers every Antigravity conversation via lifecycle hooks (`SessionStart`, `PreInvocation`, `Stop`, `PostToolUse`).
  - Actively wakes idle target Antigravity conversations via official `agentapi send-message` (and spawns new conversations via `agentapi new-conversation`) powered by the `Nuntia Dispatcher` plugin sidecar.
  - One-way non-realtime dispatch by default (silent `nuntia_ack`, channel closes on delivery), group broadcast (`nuntia_broadcast`), plus optional one-shot `nuntia_reply` when `requires_reply: true`.
  - Byte-for-byte lossless body + blob archival + SHA-256 verification + structured file/line-range attachments.
- **Step 2 (Ready) — OpenAI Codex Native Integration**:
  - Registers the shared `nuntia` MCP server (`codex mcp add nuntia`), `~/.codex/hooks.json`, `~/.codex/skills/nuntia/SKILL.md`, and marked rules in `~/.codex/AGENTS.md` (with automatic backups in `~/.codex/backups/`).
  - Read-only auto-discovery of active Codex threads (with real UI names & project workspaces) from `~/.codex/state_5.sqlite`.
  - Two-tier active wakeup: `codex queue --thread` for live Codex Desktop/TUI threads, with automatic `codex exec resume` wake for unloaded/sleeping threads, plus cross-agent `nuntia_spawn` into known projects or directories under `spawn.workspace_roots` in `~/.nuntia/config.json`.
- **Step 3 (Ready) — T3 Code Native Integration**:
  - Zero-touch read-only discovery of T3 Code projects, active user threads (filtering internal `delegated-task` subagents), and `nativeThreadRef` provider bindings from `~/.t3/userdata/statev2.sqlite`.
  - Automatic identity promotion & ghost deduplication: inner Antigravity/Codex sessions hosted inside T3 Code are automatically promoted to first-class `t3code:<appThreadId>` peers so messages never bypass the T3 Code UI and survive live provider switches.
  - Lossless active wakeup & spawning via official `t3 thread send <id> - --json` and `t3 thread start <project> - --json` over UTF-8 stdin.
- **Step 4+ (Planned)**: Kimi Code, Cursor, Grok Build.

## Quick Start

```bash
npm install
npm run test
npm run install:all          # installs both Antigravity & Codex native integrations
```

## CLI Diagnostics

```bash
node dist/cli.mjs doctor
node dist/cli.mjs peers
```
