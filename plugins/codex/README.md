# Nuntia (青鸟 · agent-relay) Codex Native Integration

First-class OpenAI Codex integration for Nuntia:
- Registers the shared `nuntia` Stdio MCP server (`codex mcp add nuntia`) with `NUNTIA_DEFAULT_AGENT=codex`.
- Installs `~/.codex/skills/nuntia/SKILL.md`.
- Installs lifecycle hooks into `~/.codex/hooks.json` (`SessionStart`, `UserPromptSubmit`, `Stop`) for automatic session registration, identity injection, and inbox pickup.
- Appends idempotent Nuntia protocol rules into `~/.codex/AGENTS.md` (with automatic backups in `~/.codex/backups/`).
- Connects Codex threads with the other supported hosts (Claude Code, Codex, Antigravity). A message to an idle Codex thread is pushed with `codex queue`; resuming a thread that has exited (`codex exec resume`) happens only if `delivery.allow_headless_resume` is `true` in `~/.nuntia/config.json` (off by default). Waking Antigravity conversations goes through the `Nuntia Dispatcher` sidecar and `agentapi`.
- Install with `nuntia install codex` (after `npm i -g nuntia`) or `npm run install:codex` from a source checkout. See the main [README](../../README.md) for details.
