# Nuntia (青鸟 · agent-relay) for Claude Code & Claude Desktop

Native first-class integration for Claude Code CLI and Claude Desktop (`~/.claude`):

- **MCP Server**: Losslessly registers `mcpServers.nuntia` in `~/.claude.json` (`NUNTIA_DEFAULT_AGENT=claude`) without touching other servers or auth state.
- **Lifecycle Hooks**: Idempotently merges `SessionStart`, `UserPromptSubmit`, `Stop`, `Stop` (`asyncRewake` live idle watcher), and `SessionEnd` into `~/.claude/settings.json` while preserving all existing hooks and settings.
- **Subagent Isolation**: Hook events carrying `agent_id`, `parent_agent_id`, or `/subagents/` transcript paths exit silently so subagents never overwrite main peer state or consume main inbox messages.
- **Rules & Skill**: Upserts a marked `<!-- NUNTIA:BEGIN --> ... <!-- NUNTIA:END -->` block into `~/.claude/CLAUDE.md` and installs `~/.claude/skills/nuntia/SKILL.md`.
- **Install / Uninstall**: After `npm i -g nuntia`, run `nuntia install claude` (backs up existing files to `~/.claude/backups/nuntia-<timestamp>/`) and `nuntia uninstall claude` to remove cleanly. From a source checkout, `npm run install:claude` and `npm run uninstall:claude` do the same. See the main [README](../../README.md) for details.
