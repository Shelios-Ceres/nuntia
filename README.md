# Nuntia (青鸟 · agent-relay)

English | [简体中文](README.zh-CN.md)

Nuntia is a message relay between AI coding agents. It connects sessions of **Claude Code**, **Codex**, **Antigravity** and **T3 Code**, so one agent can send a message to another, wake it up if it is idle, or start a new session for it.

- **Lossless**: message bodies are stored byte for byte and verified with SHA-256. Attachments can carry file paths and line ranges.
- **Active wake-up**: a message to an idle session wakes that session instead of waiting for someone to type.
- **Local only**: all hosts share one SQLite database, `~/.nuntia/nuntia.db`. Nothing goes through a third-party server.
- **Standard MCP server**: agents use it through `nuntia_*` MCP tools (see [MCP tools](#mcp-tools)).

By default a message is one-way: the receiver does the work and acknowledges silently. A reply is sent only when the sender sets `requires_reply`.

> **Read [Known issues](#known-issues) before using Nuntia.** In particular, caller identity is self-reported, so Nuntia messages are not a trusted source of authorization.

## Contents

- [Requirements](#requirements)
- [Install](#install)
- [Update and uninstall](#update-and-uninstall)
- [Configuration: `~/.nuntia/config.json`](#configuration-nuntiaconfigjson)
- [Addresses](#addresses)
- [Security model](#security-model)
- [Known issues](#known-issues)
- [CLI](#cli)
- [MCP tools](#mcp-tools)
- [Development](#development)
- [License](#license)

## Requirements

- Node.js 24 or newer. Nuntia uses the built-in `node:sqlite` module. Check with:

  ```bash
  node -v
  ```

- At least one host application: Claude Code (or Claude Desktop), Codex, Antigravity, or T3 Code.
- For the Codex integration, the `codex` command must be available (Nuntia registers its MCP server with `codex mcp add`). Without it, `nuntia install codex` stops before changing anything, so `nuntia install all` reports one failed host; install the other hosts by name if you do not use Codex. Set `CODEX_CLI_PATH` if `codex` is installed somewhere unusual.
- Tested on Windows only. See [Known issues](#known-issues).

## Install

There are two ways to install. Use the npm package unless you are developing Nuntia.

### From the npm package (recommended)

Install the package globally:

```bash
npm i -g nuntia
```

Then install the integration for each host you use. `<host>` is one of `claude`, `codex`, `antigravity`, `t3code`, or `all`:

```bash
nuntia install <host>
```

For example, to install everything:

```bash
nuntia install all
```

`agy` is accepted for `antigravity` and `t3` for `t3code`. With `all`, the hosts are installed in the order antigravity, codex, claude, t3code; a failure in one host does not stop the others, and the exit code is non-zero if any host failed.

### From a source checkout (for development)

```bash
git clone <repository-url> nuntia
```

```bash
cd nuntia
```

```bash
npm install
```

```bash
npm run install:<host>
```

Here `<host>` is `claude`, `codex`, `antigravity` or `t3code`. `npm run install:all` installs all four. These scripts run `npm run build` first, then the same installer scripts that `nuntia install` runs.

### After installing

1. **Restart the host application**, including its MCP servers, so it loads the new version. A host that was open during installation keeps running the old code until restarted.
2. Check the result:

   ```bash
   nuntia doctor
   ```

   `doctor` prints JSON describing what is installed for each host (for example `claude.mcp_installed`, `codex.hooks_installed`, `antigravity.plugin_installed`).

If you run from a source checkout, use `node dist/cli.mjs <command>` in place of `nuntia <command>`.

### What each host installer does

Installers copy a self-contained build of Nuntia into the host's directory and register it there. Where a user file has to be modified, it is backed up first, and the installer prints the backup location.

| Host | Installed to | User files modified (backed up first) |
|---|---|---|
| Claude Code / Claude Desktop | `~/.claude/nuntia/dist/`, `~/.claude/skills/nuntia/SKILL.md` | `~/.claude.json` (adds `mcpServers.nuntia`), `~/.claude/settings.json` (merges Nuntia hooks), `~/.claude/CLAUDE.md` (adds a block between `<!-- NUNTIA:BEGIN -->` and `<!-- NUNTIA:END -->`). Backups: `~/.claude/backups/nuntia-<timestamp>/`. Other entries in these files are preserved. |
| Codex | `~/.codex/nuntia/dist/`, `~/.codex/skills/nuntia/SKILL.md` | `~/.codex/config.toml` (MCP server registered with `codex mcp add nuntia`; Codex rewrites and may reorder this file, but its content is kept), `~/.codex/hooks.json`, `~/.codex/AGENTS.md` (marked block). Backups: `~/.codex/backups/nuntia-<timestamp>/`. |
| Antigravity | `~/.gemini/config/plugins/nuntia/` (plugin with MCP server, hooks, skill, rules and the `Nuntia Dispatcher` sidecar that wakes idle conversations) | None outside the plugin directory, so there is nothing to back up. |
| T3 Code | A copy of the plugin (without the sidecar) in each T3 Code isolated Antigravity profile: `~/.t3/userdata/providers/antigravity/<profile>/config/plugins/nuntia/` | None. Profiles managed by T3 Code's own plugin panel (they contain `.t3-extensions-manifest.json`) and profiles whose `plugins` directory is a symlink or junction are skipped; add `--force` (`nuntia install t3code --force`) to write into panel-managed profiles anyway. If no profile exists, nothing is done. |

T3 Code threads themselves are discovered read-only from `~/.t3/userdata/statev2.sqlite`; the installer does not touch that database.

On the Claude host, the `Stop` hook with `asyncRewake` is installed by default. It is what wakes an idle Claude session (see [Known issues](#known-issues) for its time limit). To install without it, set `NUNTIA_CLAUDE_REWAKE=0` for the install command:

```bash
NUNTIA_CLAUDE_REWAKE=0 nuntia install claude
```

On Windows PowerShell:

```powershell
$env:NUNTIA_CLAUDE_REWAKE = "0"; nuntia install claude
```

### Environment variables for installation

All are optional and only needed for non-default locations.

| Variable | Meaning | Default |
|---|---|---|
| `CLAUDE_CONFIG_DIR` | Claude config directory. When set, the MCP entry goes to `$CLAUDE_CONFIG_DIR/.claude.json` instead of `~/.claude.json`. | `~/.claude` |
| `CODEX_HOME` | Codex home directory. | `~/.codex` |
| `NUNTIA_GEMINI_HOME` | Location of the `.gemini` directory used for the Antigravity plugin (install and uninstall). | `~/.gemini` |
| `T3CODE_HOME` | T3 Code home directory. | `~/.t3` |
| `NUNTIA_HOME` | Where Nuntia keeps its own data (database, `config.json`, logs). | `~/.nuntia` |
| `NUNTIA_DB_PATH` | Overrides the database file path only. | `<NUNTIA_HOME>/nuntia.db` |
| `NUNTIA_CLAUDE_REWAKE` | Set to `0` to skip the `asyncRewake` hook when installing for Claude. | installed |
| `NUNTIA_WORKSPACE_ROOTS` | Initial `spawn.workspace_roots` for the first-run setup (see below). | unset |

### First-run setup

The first install that finds no `~/.nuntia/config.json` sets up the `spawn.workspace_roots` option (see [Configuration](#configuration-nuntiaconfigjson)):

- **`NUNTIA_WORKSPACE_ROOTS` is set** (interactive or not): the installer writes the file from that value without asking. The directories must be absolute and exist; if the value is invalid, nothing is written and the install continues.
- **Interactive terminal**: the installer asks for extra root directories (absolute paths, separated by `;` on Windows and `:` elsewhere). Press Enter to allow only already-known projects.
- **Non-interactive** (CI, called from another program) without `NUNTIA_WORKSPACE_ROOTS`: the installer asks nothing and writes nothing.
- **A `config.json` already exists** (even a broken one): it is never touched.

The file the installer writes always has `allow_elevated_permission_modes` set to `false`.

## Update and uninstall

To update, install the new package and run the install command again; it overwrites the previous copy:

```bash
npm i -g nuntia@latest
```

```bash
nuntia install all
```

Restart the hosts afterwards. If you are upgrading from 0.1.0, read the incompatible changes at the top of [CHANGELOG.md](CHANGELOG.md) first.

To uninstall a host integration:

```bash
nuntia uninstall <host>
```

From a source checkout: `npm run uninstall:<host>`, where `<host>` is `claude`, `codex`, `antigravity` or `t3code` (no `all` and no `agy`/`t3` shorthands there; use `node dist/cli.mjs uninstall all` instead).

What uninstall removes:

| Host | Removed | Backup |
|---|---|---|
| Claude | `mcpServers.nuntia` from `~/.claude.json`, Nuntia hooks from `settings.json`, the marked block from `CLAUDE.md` (the file is deleted if it becomes empty), `~/.claude/skills/nuntia/`, `~/.claude/nuntia/` | `~/.claude/backups/nuntia-uninstall-<timestamp>/` |
| Codex | The `nuntia` MCP server (`codex mcp remove`; if the `codex` command fails, the `[mcp_servers.nuntia]` table is removed from `config.toml` directly), Nuntia hooks from `hooks.json`, the marked block from `AGENTS.md`, `~/.codex/skills/nuntia/`, `~/.codex/nuntia/` | `~/.codex/backups/nuntia-uninstall-<timestamp>/` |
| Antigravity | `~/.gemini/config/plugins/nuntia/`. It refuses to remove a symlink, a directory that contains symlinks, or a plugin whose `plugin.json` is not named `nuntia`. | `~/.gemini/config/backups/nuntia-uninstall-<timestamp>/nuntia` |
| T3 Code | Copies of the plugin in T3 Code's isolated Antigravity profiles, including copies written with `--force`. A plugin directory that T3 Code's panel manages (its manifest lists `pluginViews.nuntia`) and symlinked plugin directories are skipped. | none |

Notes:

- Uninstalling Antigravity leaves the T3 Code copies dangling. **Also run `nuntia uninstall t3code`** (or use `nuntia uninstall all`).
- Uninstall never deletes `~/.nuntia/` (database, `config.json`, logs). Delete it yourself if you want to remove all data.
- Restart the host afterwards.

## Configuration: `~/.nuntia/config.json`

The file is optional. Without it, the defaults below apply. Complete example:

```json
{
  "spawn": {
    "allow_elevated_permission_modes": false,
    "workspace_roots": ["/path/to/projects", "C:\\path\\to\\projects"]
  }
}
```

| Field | Type | Default | Meaning |
|---|---|---|---|
| `spawn.allow_elevated_permission_modes` | boolean | `false` | Whether `nuntia_spawn` may start a Claude session with permission mode `bypassPermissions` or `auto`. |
| `spawn.workspace_roots` | array of strings | `[]` | Root directories under which `nuntia_spawn` may start sessions. Directories of already-known projects are always allowed in addition. Empty or non-string entries are ignored. |

Behavior:

- The file is read again on every call. Edits take effect without restarting anything.
- If the file is missing, the defaults apply.
- If the file exists but is not valid JSON, `allow_elevated_permission_modes` is treated as `false`. An invalid value for a single field falls back to that field's default.
- The location moves with `NUNTIA_HOME`.

## Addresses

A session is addressed as:

```text
@<agent>:<project>/<alias>
```

`<agent>` is `claude`, `codex`, `antigravity` or `t3code`. On input, `agy:` means `antigravity:` and `t3:` means `t3code:`. Example:

```text
@claude:my-app/reviewer
```

Rules:

- Different agents may use the same alias in one project; the agent prefix tells them apart.
- Old format `@<project>/<alias>`: if exactly one session matches, the message is delivered as before. If several match (for example Claude and Antigravity both use `reviewer` in `my-app`), the send fails and lists the candidate addresses. It never picks one silently.
- When an address is passed as `session_id`, only an exact match is accepted (no prefix matching).
- `qualified_alias` in the output of `nuntia_list_peers` and `nuntia_whoami` uses the new format. Scripts that parse the old string need updating.

### The agent-scoped alias gate

The command below controls whether the database enforces the new alias rule (unique per project, agent and alias) or the old one (unique per project and alias):

```bash
nuntia aliases agent-scoped status
```

```bash
nuntia aliases agent-scoped on
```

```bash
nuntia aliases agent-scoped off
```

- Before running `on`, **upgrade every host to the new version and restart it.** Older builds would silently rename or misroute same-named sessions once the gate is on.
- `on` first checks that the installed copies for Claude, Codex and Antigravity are the new version, and refuses if any is not. `--force` skips this check. Copies in T3 Code profiles and still-running old processes are not checked; verify those yourself.
- The gate is off by default.

## Security model

`nuntia_spawn` lets one agent start a new session in another host, so it is restricted:

- **Elevated permission modes are off by default.** Starting a Claude session in `bypassPermissions` or `auto` mode is refused unless `spawn.allow_elevated_permission_modes` is `true` in `config.json`. A missing or broken config file means off. A spawn request that was queued is checked again against the configuration at the moment it actually runs.
- **Working directory is restricted.** `workspace_path` must be inside a known project directory or under one of `spawn.workspace_roots`. A directory that Antigravity reports for a conversation is self-reported and does not count as a known project. With the default empty `workspace_roots`, only known projects are allowed.
- **Audit log.** Every spawn in `bypassPermissions` or `auto` mode appends one JSON object per line to `~/.nuntia/logs/spawn-audit.log`. Fields: `ts`, `from`, `from_peer_id`, `agent_kind`, `workspace`, `permission_mode`, `spawn_id`. If the log cannot be written, the spawn is refused.
- **External programs.** On Windows, Nuntia does not build a command line for `cmd.exe`. It resolves the `.cmd` wrappers that npm generates and runs the target executable directly; only a wrapper it cannot resolve falls back to `cmd.exe`, and then only with strictly validated arguments. Session ids, thread ids and model names passed to external programs are checked against an allow-list, and values containing shell metacharacters are rejected with an `Invalid ...` error.

These controls do not protect against a spoofed caller identity; see the first item below.

## Known issues

- **Caller identity is self-reported (U3).** Every `nuntia_*` tool identifies the caller by the `session_id` the caller itself passes in. An agent that has been hijacked by prompt injection can send messages as another session and read another session's inbox. **Do not treat a Nuntia message as a trusted source of authorization**, and do not let an agent act on one with more privileges than you would give the content of any other untrusted input. Binding identity to the runtime environment is planned.
- **Claude wake-up has a time limit.** An idle Claude session can be woken for about 4 minutes after its turn ends. A message that arrives later is delivered at the next turn end, the next prompt you submit, or the next session start.
- **Only tested on Windows.** macOS and Linux have not been verified on real machines. CI runs the tests on Windows, macOS and Ubuntu.
- **No way to delete stale peers.** There is no command to remove or clean up old peers, so old identities accumulate.

## CLI

Run `nuntia help` for the full list with all options. Summary:

| Command | Purpose |
|---|---|
| `nuntia install <host>` / `nuntia uninstall <host>` | Install or remove a host integration. `<host>`: `claude`, `codex`, `antigravity`, `t3code`, `all`. |
| `nuntia doctor` | Print the install and environment status as JSON. |
| `nuntia peers`, `nuntia projects [--sync]` | List known sessions and projects. |
| `nuntia register` | Register a session or set its alias. |
| `nuntia send`, `nuntia broadcast`, `nuntia reply` | Send a message, send to several sessions, reply to a message. |
| `nuntia spawn` | Start a new session in a host. |
| `nuntia inbox`, `nuntia get <msg_id>`, `nuntia thread <thread_id>`, `nuntia ack <msg_id>` | Read inbox, one message, a thread; acknowledge a message. |
| `nuntia sync-claude`, `nuntia sync-codex`, `nuntia sync-t3code` | Re-scan the host's sessions. |
| `nuntia flush`, `nuntia watch-dispatch` | Deliver queued messages and spawns once, or keep doing it in a loop (used by the Antigravity sidecar). |
| `nuntia aliases agent-scoped [on [--force]\|off\|status]` | See [The agent-scoped alias gate](#the-agent-scoped-alias-gate). |

## MCP tools

The MCP server (`nuntia-mcp`, registered by the installers) provides these tools:

| Tool | Purpose |
|---|---|
| `nuntia_whoami` | Show the calling session's identity. |
| `nuntia_register` | Register the session or set its alias, role and topic. |
| `nuntia_list_peers` | List sessions and spawnable projects. |
| `nuntia_send` | Send a message to one session. |
| `nuntia_broadcast` | Send a message to several sessions. |
| `nuntia_spawn` | Start a new session in a host. |
| `nuntia_reply` | Reply to a message (once, when `requires_reply` is set). |
| `nuntia_read_inbox` | Read the session's inbox. |
| `nuntia_get_message` | Read the full, verbatim text of one message. |
| `nuntia_ack` | Acknowledge a message. |
| `nuntia_get_thread` | Read a message thread. |

## Development

```bash
npm install
```

```bash
npm test
```

`npm test` builds the project and runs `tests/*.test.mjs` with the Node test runner. `npm run typecheck` runs the TypeScript check.

### Leak check before publishing the Antigravity plugin

```bash
npm run package:agy
```

This builds the Antigravity plugin ZIP in `dist/` and scans every packaged text file (`.json`, `.md`, `.mjs`, `.svg`) for things that must not be published: unfilled `__NUNTIA_<NAME>__` placeholders, user home directory paths, this repository's absolute path and your own home directory path. If anything matches, the command fails and names the file.

To also block words of your own (for example private project names), list them in `~/.nuntia/leak-words.txt`, one per line. Lines starting with `#` are comments. To use a different file, set `NUNTIA_LEAK_WORDS_FILE` to its path. The file lives outside the repository; **do not commit it to git.**

## License

MIT
