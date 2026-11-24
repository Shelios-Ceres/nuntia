# Nuntia (青鸟 · agent-relay) Codex Native Integration

First-class OpenAI Codex integration for Nuntia:
- Registers the shared `nuntia` Stdio MCP server (`codex mcp add nuntia`) with `NUNTIA_DEFAULT_AGENT=codex`.
- Installs `~/.codex/skills/nuntia/SKILL.md`.
- Installs lifecycle hooks into `~/.codex/hooks.json` (`SessionStart`, `UserPromptSubmit`, `Stop`) for automatic session registration, identity injection, and inbox pickup.
- Appends idempotent Nuntia protocol rules into `~/.codex/AGENTS.md` (with automatic backups in `~/.codex/backups/`).
- Enables two-way active wakeup between Codex ↔ Codex (`codex queue` + `codex exec resume` fallback) and Codex ↔ Antigravity (`Nuntia Dispatcher` Sidecar + `agentapi`).
