# Nuntia (青鸟 · agent-relay) Antigravity Plugin

Lossless, active-wakeup inter-conversation and cross-agent messaging plugin for Google Antigravity.

## Features
- Automatic session registration via Antigravity lifecycle hooks (`SessionStart`, `PreInvocation`, `Stop`).
- Active push/wakeup of idle Antigravity conversations via native `agentapi send-message`.
- One-way non-realtime dispatch with silent ACK and optional one-shot reply (`requires_reply: true`).
- Durable SQLite WAL + blob persistence with SHA-256 lossless integrity verification.
