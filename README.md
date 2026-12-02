# Nuntia (青鸟 · agent-relay)

English | [简体中文](README.zh-CN.md)

Nuntia is a message relay between AI coding agents. It connects sessions of **Claude Code**, **Codex** and **Antigravity**, so one agent can send a message to another, wake it up if it is idle, or start a new session for it.

- **Lossless**: message bodies are stored byte for byte and verified with SHA-256. Attachments can carry file paths and line ranges.
- **Active wake-up**: a message to an idle session wakes that session instead of waiting for someone to type.
- **Local only**: all hosts share one SQLite database, `~/.nuntia/nuntia.db`. Nothing goes through a third-party server.
- **Standard MCP server**: agents use it through `nuntia_*` MCP tools (see [MCP tools](#mcp-tools)).

By default a message is one-way: the receiver does the work and acknowledges silently. A reply is sent only when the sender sets `requires_reply`.

> **Read [Known issues](#known-issues) before using Nuntia.** In particular, caller identity is self-reported, so Nuntia messages are not a trusted source of authorization.

## Contents

- [What you can do with Nuntia](#what-you-can-do-with-nuntia)
  - [How it compares to Antigravity's built-in Conversations API](#how-it-compares-to-antigravitys-built-in-conversations-api)
- [Requirements](#requirements)
- [Install](#install)
- [Send your first message](#send-your-first-message)
- [Update and uninstall](#update-and-uninstall)
- [Configuration: `~/.nuntia/config.json`](#configuration-nuntiaconfigjson)
- [Addresses](#addresses)
- [Security model](#security-model)
- [Known issues](#known-issues)
- [Which host files Nuntia reads](#which-host-files-nuntia-reads)
- [CLI](#cli)
- [MCP tools](#mcp-tools)
- [Development](#development)
- [License](#license)

## What you can do with Nuntia

Nuntia is built for **long-lived, independent peer sessions** (unlike subagents or swarms, which are short-lived workers inside a single turn). Typical workflows include:

- **Spin up ready-to-work sessions in one call**: use `nuntia_spawn` from one session to start a new session in another project with its workspace, model, title, alias, and opening prompt already set—no switching windows or picking directories and models by hand.
- **One coordinator + multiple project leads**: keep a single persistent coordinator session for talking to you, tracking status, and dispatching work, while each repository keeps its own persistent lead session. The coordinator sends a brief path via `nuntia_send` to wake the target lead; each project keeps its own clean context and reports back when done.
- **Cross-host collaboration (Antigravity ↔ Claude Code ↔ Codex)**: route tasks, file paths, line ranges, or review notes between sessions running in different hosts using one address scheme (`@<agent>:<project>/<alias>`), without manual copy-paste.
- **Hand off results from `/btw` side conversations**: use an Antigravity `/btw` side thread for ad-hoc exploration or drafting without cluttering your main thread, then send the finalized decision back to the main conversation with `nuntia_send`.
- **Notifications from scheduled automations**: have a nightly sync or checkup job send a one-way notice to your persistent coordinator when something needs attention.

### How it compares to Antigravity's built-in Conversations API

Antigravity ships with a local `ConversationService` (`conversations` skill). The two solve different problems and complement each other:

| Aspect | Antigravity Conversations API | Nuntia |
|---|---|---|
| **Scope** | Antigravity conversations only | Cross-host across **Antigravity, Claude Code, and Codex** |
| **Primary role** | Conversation lifecycle management (create, list, rename, tag, pin, archive, delete) | **Messaging relay for persistent sessions**: queued inbox, SHA-256 lossless bodies & file-range attachments, reply threads, broadcasts, and active wake-up |
| **Addressing** | Raw `conversationId` (UUID) | Human-readable aliases (e.g. `@antigravity:my-app/lead`) with archive hiding and on-demand alias reclamation |
| **Loop prevention** | No built-in messaging protocol | **One-way + silent `ack`** by default; replies only when `requires_reply` is set, preventing chatty ping-pong loops |
| **Interface** | Shell `curl` against local HTTP+JSON with CSRF token | Standard MCP tools (`nuntia_send`, `nuntia_spawn`, `nuntia_list_peers`, etc.) called natively by agents |

## Requirements

- Node.js 24 or newer. Nuntia uses the built-in `node:sqlite` module. Check with:

  ```bash
  node -v
  ```

- At least one host application: Claude Code (or Claude Desktop), Codex, or Antigravity.
- For the Codex integration, the `codex` command must be available (Nuntia registers its MCP server with `codex mcp add`). Without it, `nuntia install codex` stops before changing anything, so `nuntia install all` reports one failed host; install the other hosts by name if you do not use Codex. Set `CODEX_CLI_PATH` if `codex` is installed somewhere unusual.
- For waking idle Antigravity conversations, Antigravity's own `agentapi` command. Nuntia does not install it. Nuntia looks for it in this order: `~/.gemini/antigravity/bin/agentapi.bat` (Windows) or `~/.gemini/antigravity/bin/agentapi` and `~/.gemini/antigravity-cli/bin/agentapi` (macOS, Linux); then the file named by `ANTIGRAVITY_AGENTAPI_EXE`; then `agentapi` on `PATH`. If none is found, Nuntia does not push messages to Antigravity conversations. After installing, `nuntia doctor` shows whether it was found as `antigravity.agentapi_exists`.
- Tested on Windows only. See [Known issues](#known-issues).

## Install

There are two ways to install. Use the npm package unless you are developing Nuntia.

### From the npm package (recommended)

Install the package globally:

```bash
npm i -g nuntia
```

Then install the integration for each host you use. `<host>` is one of `claude`, `codex`, `antigravity`, or `all`:

```bash
nuntia install <host>
```

For example, to install everything:

```bash
nuntia install all
```

`agy` is accepted for `antigravity`. With `all`, the hosts are installed in the order antigravity, codex, claude; a failure in one host does not stop the others, and the exit code is non-zero if any host failed.

### From a source checkout (for development)

```bash
git clone https://github.com/Shelios-Ceres/nuntia.git nuntia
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

Here `<host>` is `claude`, `codex` or `antigravity`. `npm run install:all` installs all three and stops at the first host that fails (unlike `nuntia install all`). These scripts run `npm run build` first, then the same installer scripts that `nuntia install` runs.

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
| `NUNTIA_ANTIGRAVITY_DATA_DIR` | Antigravity data directory that Nuntia reads (read-only) to tell whether a conversation is archived or gone. Mainly for tests: pointing it at a missing directory makes every conversation count as not archived. | `<NUNTIA_GEMINI_HOME>/antigravity` |
| `T3CODE_HOME` | Legacy. T3 Code is no longer supported; this is only used as a protected directory that spawns are always refused in (see [Security model](#security-model)). | `~/.t3` |
| `NUNTIA_HOME` | Where Nuntia keeps its own data (database, `config.json`, logs). | `~/.nuntia` |
| `NUNTIA_DB_PATH` | Overrides the database file path only. | `<NUNTIA_HOME>/nuntia.db` |
| `NUNTIA_CLAUDE_REWAKE` | Set to `0` to skip the `asyncRewake` hook when installing for Claude. | installed |
| `NUNTIA_WORKSPACE_ROOTS` | Initial `spawn.workspace_roots` for the first-run setup (see below). | unset |
| `NUNTIA_SKIP_HOOKS` | Runtime switch, not an install option: set to `1` in the environment of a Claude Code or Codex process (for example a worker started by your own orchestration tool) to make Nuntia's hooks do nothing there, so that process is not registered and gets no messages injected. | unset |

### First-run setup

The first install that finds no `~/.nuntia/config.json` sets up the `spawn.workspace_roots` option (see [Configuration](#configuration-nuntiaconfigjson)):

- **`NUNTIA_WORKSPACE_ROOTS` is set** (interactive or not): the installer writes the file from that value without asking. The directories must be absolute and exist; if the value is invalid, nothing is written and the install continues.
- **Interactive terminal**: the installer asks for extra root directories (absolute paths, separated by `;` on Windows and `:` elsewhere). Press Enter to allow only already-known projects.
- **Non-interactive** (CI, called from another program) without `NUNTIA_WORKSPACE_ROOTS`: the installer asks nothing and writes nothing.
- **A `config.json` already exists** (even a broken one): it is never touched.

The file the installer writes always has `allow_elevated_permission_modes` set to `false`.

## Send your first message

You need two sessions that were **started after** you installed and restarted the hosts. The example uses two Claude Code sessions, called A and B; any two sessions of the supported hosts work the same way.

1. **Find each session's `session_id`.** Every `nuntia_*` tool identifies the caller by a `session_id`. When a session starts, the Nuntia hook registers it and puts a line like this into the session's context (Claude Code and Codex use the `SessionStart` hook; the Antigravity plugin does the same, but its line shows `conversation_id` instead of `session_id`):

   ```text
   [Nuntia Identity] peer_id="claude:<uuid>" handle="@claude:my-app/<alias>" project="my-app" session_id="<uuid>" workspace="<directory>". Pass session_id="claude:<uuid>" (agent_kind="claude") when calling nuntia_* MCP tools.
   ```

   The value to pass is the `peer_id` (`<agent>:<id>`). Normally you do not type it: the agent reads the line and the rules Nuntia installed tell it to pass the value. If you need it yourself, ask the session "What is your Nuntia identity?", or call `nuntia_whoami`. If `session_id` is omitted, the MCP server falls back to these environment variables of its own process, in this order: `NUNTIA_SESSION_ID`, `CODEX_THREAD_ID`, `CODEX_SESSION_ID`, `CLAUDE_SESSION_ID`, `ANTIGRAVITY_CONVERSATION_ID`. For Claude Code, the `SessionStart` hook also appends `export NUNTIA_SESSION_ID=<peer_id>` to the file named by `CLAUDE_ENV_FILE`, if Claude Code provides one. Whether that value reaches the MCP server's environment depends on Claude Code, so rely on the identity line first. A session that was already open during installation has no identity line; start a new one.

2. **Give B an alias.** In session B, say:

   > Use Nuntia to register this session with the alias `worker`.

   The agent calls `nuntia_register` with `alias: "worker"`.

3. **List the sessions from A.** In session A, say:

   > Call `nuntia_list_peers` and show me the result.

   B appears with a `qualified_alias` such as `claude:my-app/worker`. The address to send to is that value with a leading `@`: `@claude:my-app/worker` (see [Addresses](#addresses)).

4. **Send from A.** In session A, say:

   > Call `nuntia_send` to `@claude:my-app/worker` with subject `hello` and body `Hello from A`.

   With the defaults (`delivery_mode: "wake"`, `requires_reply: false`), B receives the message as a `[NUNTIA RELAY]` block, and B acknowledges it silently with `nuntia_ack`. B does not reply unless A set `requires_reply`. If B is idle it is woken (for Claude, within the time limit in [Known issues](#known-issues)); otherwise the message is delivered the next time B starts or finishes a turn.

5. **Check the result** from a terminal. `<B peer_id>` is B's `peer_id` from step 1:

   ```bash
   nuntia inbox --session <B peer_id> --all
   ```

   The message's `status` is `queued` (stored, not yet handed to B), `delivered` (handed to B) or `acked` (B acknowledged it). Without `--all`, the command lists only unread messages.

You can also try the database without any agent. The commands below register two made-up sessions, then queue a message from one to the other (it is stored, and no session is woken). To keep these made-up sessions out of your real database, first point `NUNTIA_HOME` at a throwaway directory (you could remove them afterwards with `nuntia peers remove`, but a throwaway directory is simpler). Nuntia creates it, and your real `~/.nuntia` is untouched. In the same terminal, bash:

```bash
export NUNTIA_HOME=~/nuntia-try
```

PowerShell:

```powershell
$env:NUNTIA_HOME = Join-Path $HOME "nuntia-try"
```

Then:

```bash
nuntia register --session demo-a --agent claude --project my-app --alias reviewer
```

```bash
nuntia register --session demo-b --agent codex --project my-app --alias worker
```

```bash
nuntia send --from claude:demo-a --to @codex:my-app/worker --subject hello --body "Hello from A" --mode queue
```

`nuntia peers` and `nuntia inbox --session codex:demo-b` show the result. When you are done, delete the `nuntia-try` directory. Note that `nuntia peers` also scans the real Claude and Codex session files (see [Which host files Nuntia reads](#which-host-files-nuntia-reads)) and copies what it finds into the throwaway database.

## Update and uninstall

To update, install the new package and run the install command again; it overwrites the previous copy:

```bash
npm i -g nuntia@latest
```

```bash
nuntia install all
```

Restart the hosts afterwards. If you are upgrading from 0.1.0, read the incompatible changes at the top of [CHANGELOG.md](CHANGELOG.md) (in Chinese) first.

To uninstall a host integration:

```bash
nuntia uninstall <host>
```

From a source checkout: `npm run uninstall:<host>`, where `<host>` is `claude`, `codex`, `antigravity` or `all` (`npm run uninstall:all`); the `agy` shorthand is not accepted there.

What uninstall removes:

| Host | Removed | Backup |
|---|---|---|
| Claude | `mcpServers.nuntia` from `~/.claude.json`, Nuntia hooks from `settings.json`, the marked block from `CLAUDE.md` (the file is deleted if it becomes empty), `~/.claude/skills/nuntia/`, `~/.claude/nuntia/` | `~/.claude/backups/nuntia-uninstall-<timestamp>/` |
| Codex | The `nuntia` MCP server (`codex mcp remove`; if the `codex` command fails, the `[mcp_servers.nuntia]` table is removed from `config.toml` directly), Nuntia hooks from `hooks.json`, the marked block from `AGENTS.md`, `~/.codex/skills/nuntia/`, `~/.codex/nuntia/` | `~/.codex/backups/nuntia-uninstall-<timestamp>/` |
| Antigravity | `~/.gemini/config/plugins/nuntia/`. It refuses to remove a symlink, a directory that contains symlinks, or a plugin whose `plugin.json` is not named `nuntia`. | `~/.gemini/config/backups/nuntia-uninstall-<timestamp>/nuntia` |

Notes:

- Uninstall never deletes `~/.nuntia/` (database, `config.json`, logs). Delete it yourself if you want to remove all data.
- Restart the host afterwards.

## Configuration: `~/.nuntia/config.json`

The file is optional. Without it, the defaults below apply. Complete example:

```json
{
  "spawn": {
    "allow_elevated_permission_modes": false,
    "workspace_roots": ["/path/to/projects", "C:\\path\\to\\projects"]
  },
  "delivery": {
    "allow_headless_resume": false
  }
}
```

| Field | Type | Default | Meaning |
|---|---|---|---|
| `spawn.allow_elevated_permission_modes` | boolean | `false` | Whether `nuntia_spawn` may start a Claude session with permission mode `bypassPermissions` or `auto`. |
| `spawn.workspace_roots` | array of strings | `[]` | Root directories under which `nuntia_spawn` may start sessions. Directories of already-known projects are always allowed in addition. Empty or non-string entries are ignored. |
| `delivery.allow_headless_resume` | boolean | `false` | Whether a `wake` message may resume an exited Claude session (`claude -p --resume`) or Codex thread (`codex exec resume`) and run it unattended. When `false`, such messages stay `queued` until the session starts or finishes a turn and its hook picks them up. Every resume is written to the audit log. |

Behavior:

- The file is read again on every call. Edits take effect without restarting anything.
- If the file is missing, the defaults apply.
- If the file exists but is not valid JSON, `allow_elevated_permission_modes` and `allow_headless_resume` are both treated as `false`. A value that is not a boolean is treated as `false`. An invalid value for a single field falls back to that field's default.
- The location moves with `NUNTIA_HOME`.

## Addresses

A session is addressed as:

```text
@<agent>:<project>/<alias>
```

`<agent>` is `claude`, `codex` or `antigravity`. On input, `agy:` means `antigravity:`. (Peers registered earlier with `t3code:` / `t3:` addresses are kept in the database as read-only legacy entries; the addresses still resolve, but messages to them are only queued.) Example:

```text
@claude:my-app/reviewer
```

Rules:

- Different agents may use the same alias in one project, but **only after the gate below is turned on**; the agent prefix tells them apart. With the gate off (the default), registering an alias that another agent already holds in the project fails.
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
- `on` first checks that the installed copies for Claude, Codex and Antigravity are the new version, and refuses if any is not. `--force` skips this check. Still-running old processes are not checked; verify those yourself.
- The gate is off by default. `off` is refused while the database already contains same-named aliases from different agents.

### Session lifecycle: `/btw` and archiving

- **Antigravity `/btw` side conversations.** Even though a `/btw` side conversation shares context with its main conversation, Antigravity assigns it its own conversation ID (UUID) and runs the plugin hooks (`SessionStart` / `PreInvocation`). Nuntia registers it as a separate peer in the same project with the next automatic alias (such as `@antigravity:<project>/agy-2`) without overwriting the main conversation's identity or alias. A `/btw` session can pass results back to the main conversation or to any other peer with `nuntia_send`.
- **Archiving does not auto-unregister a session.** Archiving a conversation does not delete its peer row from `~/.nuntia/nuntia.db`; instead, Nuntia hides it, stops waking it, and reclaims its alias on demand:
  - For Antigravity, Nuntia reads `annotations/<id>.pbtxt` (top-level `archived:true`) and checks whether `conversations/<id>.db` still exists, marking the peer `archived` or `gone` (Codex sync also skips archived threads).
  - `nuntia_list_peers` hides `archived` and `gone` peers by default (pass `include_archived: true` to include them). Messages sent to them are queued without waking the target, so an archived conversation is not woken up.
  - If you unarchive a conversation while its alias is still free, the next sync restores it to `idle` with its original alias and message history intact.
  - If an active session explicitly claims that alias via `register` or `spawn`, the `archived` / `gone` peer is atomically renamed in the same transaction to `<alias>-archive` (or `-archive-2`, ...) while keeping its `peer_id` and message history.
  - To remove archived or missing peer entries from the local database manually, run `nuntia peers prune --archived --gone --yes` (backs up the database first and keeps message history).

## Security model

Read this section together with [Known issues](#known-issues). Nuntia is a local convenience tool for agents you already trust; it is **not** a security boundary between agents.

`nuntia_spawn` lets one agent start a new session in another host. These controls apply:

- **Elevated permission modes are off by default.** Starting a Claude session in `bypassPermissions` or `auto` mode is refused unless `spawn.allow_elevated_permission_modes` is `true` in `config.json`. A missing or broken config file means off. A queued spawn request is checked against this switch again when it actually runs. Other spawns use Claude's `acceptEdits` mode by default, which lets the new session edit files in its working directory without asking.
- **Working directory is restricted, but broadly.** For Claude and Codex spawns, `workspace_path` must be inside a known project directory **or any of its subdirectories**, or under one of `spawn.workspace_roots`. Every directory in which a Claude or Codex session has run is registered as a known project automatically by the hooks. A known project that is your home directory, a parent of it, or a drive/filesystem root only allows that exact directory, not its subdirectories, so starting a session there once does not open the whole tree (directories you list in `spawn.workspace_roots` are not affected by this). A directory that Antigravity reports for a conversation is self-reported and does not count. Antigravity spawns are not checked against these rules, only against the always-refused list below.
- **Some directories are always refused.** Whatever the known projects or `spawn.workspace_roots` say, a spawn (Claude, Codex or Antigravity) is refused when its working directory is: the home directory itself or any parent of it (`C:\Users` for `C:\Users\x`); a drive or filesystem root (`C:\`, `/`); or `NUNTIA_HOME` (default `~/.nuntia`), the Claude config directory (`CLAUDE_CONFIG_DIR`, default `~/.claude`), `CODEX_HOME` (default `~/.codex`), the Gemini home (`NUNTIA_GEMINI_HOME`, default `~/.gemini`) or `T3CODE_HOME` (default `~/.t3`; T3 Code itself is no longer supported, but the directory stays protected), including any subdirectory of those and any parent of them. Both the default location and the one an environment variable points to are protected, so a host that starts the MCP server with a different environment does not unprotect the defaults. Paths are resolved to their real location first, so `..`, letter case, junctions, symlinks and `\\?\` prefixes do not get around the rule. The error names the rule that matched. Subdirectories of ordinary known projects stay allowed. UNC, network and device paths (`\\host\share`, `//host/share`, `\\?\UNC\...`) are refused too, before Nuntia touches the filesystem, so a spawn request cannot make it connect to a remote host. Directories whose contents get run automatically or used as credentials are always refused as well, including their subdirectories but not their parents: the Windows Startup folder, the Claude Desktop config directory (`%APPDATA%\Claude`, `~/Library/Application Support/Claude`, `~/.config/Claude`), the PowerShell profile directories (`~/Documents/PowerShell`, `~/Documents/WindowsPowerShell`, and the same under `~/OneDrive/Documents`), `~/.ssh`, `~/.config/autostart` and `~/Library/LaunchAgents`.
- **Waking an exited session is off by default.** A `wake` message to a Claude session or Codex thread that is not running is **not** resumed unless `delivery.allow_headless_resume` is `true` in `config.json` (a missing or broken config file, or a non-boolean value, means off). The message stays `queued` (the result says "queued, not resumed (allow_headless_resume off)"; this is not a delivery failure and it is not pushed again on later flushes) and is picked up by that session's hook when it next starts or finishes a turn. Sessions that are running are not affected. For Codex, a copy may already sit in Codex's own queue (`codex queue`) when the thread turns out not to be running, so the message can show up twice once the thread runs. When the switch is on, each resume first appends a `headless_resume` line to the audit log (below); if that line cannot be written, the session is not resumed and the message stays queued. The same happens when the session's registered working directory is missing, no longer exists, is a UNC/network path, or is one of the always-refused directories above: Nuntia never falls back to running it in your home directory.
- **Audit log.** Every Claude spawn in `bypassPermissions` or `auto` mode appends one JSON object per line to `~/.nuntia/logs/spawn-audit.log`. Fields: `ts`, `from`, `from_peer_id`, `agent_kind`, `workspace`, `permission_mode`, `spawn_id`. If the log cannot be written, the spawn is refused. Every headless resume (switch on) appends a line to the same file with `event: "headless_resume"` and the fields `ts`, `from`, `from_peer_id`, `to_peer_id`, `agent_kind`, `workspace`, `permission_mode` (`codex-config` for Codex) and `msg_id`. `from` is the caller's self-reported identity, and the log lives in a directory that a spawned session may be able to edit, so treat it as a record, not as tamper-proof evidence.
- **External programs.** Session ids, thread ids and model names passed to external programs are checked against an allow-list, and values containing shell metacharacters are rejected with an `Invalid ...` error. On Windows, Nuntia runs an executable directly when it can resolve one; `.cmd` wrappers it cannot resolve (including the ones npm generates for `claude` and `codex`) are run through `cmd.exe` with only strictly validated arguments. For Antigravity on Windows this decides what the conversation receives: when Nuntia can run `language_server.exe` directly, it passes the full message (envelope and body; long bodies are shown as a preview) as long as that stays under 12,000 characters; through the `cmd.exe` fallback, or when it is longer, the conversation gets a one-line notice and reads the body with `nuntia_get_message`.
- **Message tools check who is asking.** `nuntia_get_message`, `nuntia_get_thread` and `nuntia_ack` now take a `session_id` and resolve it to the calling peer. Only the sender or recipient of a message can read it, only the recipient can acknowledge it, and `nuntia_reply` is accepted only from the original recipient (checked before the message is marked replied). `nuntia_get_thread` returns only the messages in the thread that the caller sent or received, so in a broadcast one recipient cannot read another's replies. An unauthorized request gets the same "not found" error as a message that does not exist. The caller's identity is still the `session_id` it passes (see Known issues), and the local `nuntia get`, `thread` and `ack` commands do not check anyone.
- **Size limits.** Each field has its own limit (body and prompt 1 MB, up to 100 attachments). On top of that, the body plus attachments of one message or spawn may not exceed 8 MB, and a broadcast may not exceed 32 MB in total (one copy is stored per recipient). Larger calls are refused before anything is written; attach a file path instead.
- **`nuntia_list_peers` no longer shows other sessions' input.** It does not return `last_user_input`, and returns `topic` only when the session set it explicitly with `nuntia_register`; a topic inferred from the first user message is not returned. It still returns each session's `workspace_path`, because `nuntia_spawn` selects projects by it. The local `nuntia peers` command shows everything.
- **Project names cannot be re-pointed.** A project's `workspace_path` is updated only when the old directory no longer exists. Otherwise the project keeps its original directory; a session that registers under an existing project name is still listed under that name, but the project does not move.

Things these controls do **not** cover:

- **With `delivery.allow_headless_resume` on, a resumed session runs unattended.** The message body becomes a new prompt: Claude sessions are resumed with `claude -p --resume` in `acceptEdits` mode and can edit files, and Codex threads with `codex exec resume` under your own Codex configuration. The audit line records that it happened; it does not limit what the session does.
- **Known projects include all their subdirectories** (except the home-directory and drive-root case above). A spawn can target any place under an ordinary known project, or under a directory in `spawn.workspace_roots`, that is not on the always-refused list.
- **Project names are per agent kind.** A project name that so far is registered only for Claude can be claimed by a Codex or Antigravity session with a different directory; a later Codex spawn into that project name then runs in that directory. A failed spawn can also leave its project entry behind.
- **Antigravity delivery does not check `allow_headless_resume`.** Whether `agentapi send-message` starts a closed Antigravity conversation has not been verified.
- **Local files are not protected.** Any local program that can read `~/.nuntia` (the database and `blobs/`) can read every message, whatever the message tools check.

## Known issues

- **Caller identity is self-reported.** Every `nuntia_*` tool identifies the caller by the `session_id` the caller itself passes in. An agent that has been hijacked by prompt injection can, by passing another session's id:
  - send messages as that session (including as the session you use to coordinate other agents);
  - read its inbox, and acknowledge or reply to its messages;
  - rename it or change its project and directory with `nuntia_register`, which can redirect messages addressed to it;

  **Do not treat a Nuntia message as a trusted source of authorization**, and do not let an agent act on one with more privileges than you would give the content of any other untrusted input. Binding identity to the runtime environment is planned.
- **Claude wake-up has a time limit.** An idle Claude session can be woken for about 4 minutes after its turn ends. A message that arrives later is delivered at the next turn end, the next prompt you submit, or the next session start.
- **Only tested on Windows.** macOS and Linux have not been verified on real machines. CI runs the tests on Windows, macOS and Ubuntu.
- **Stale peers are not cleaned up automatically.** Old identities accumulate until you run `nuntia peers prune` or `nuntia peers remove`. A removed Claude or Codex session whose session file is still within the sync window (7 days) is registered again the next time sessions are synced, with an automatic alias.

## Which host files Nuntia reads

To find sessions and check what is installed, Nuntia reads files that belong to the hosts. These reads are **read-only**: Nuntia opens the SQLite files in read-only mode and never writes to any file listed in this section. (The installers do modify some host files, see [What each host installer does](#what-each-host-installer-does); and when Nuntia runs `codex queue`, `codex exec resume` or `claude -p --resume`, that host program writes its own files.) The directories follow `CLAUDE_CONFIG_DIR` and `CODEX_HOME` when set.

| Host | File | What Nuntia takes from it |
|---|---|---|
| Claude Code | `~/.claude/sessions/*.json` | Session id, process id, working directory, status, name and entry point, to tell which sessions are running. |
| Claude Code | `~/.claude/projects/*/<uuid>.jsonl` (session transcripts) | Only the first 32 KiB and last 24 KiB of each file, and only files changed in the last 7 days (or belonging to a running session): working directory, session title, the first user message, model. Subagent transcripts are skipped. |
| Codex | `~/.codex/state_5.sqlite` (table `threads`) | Non-archived threads updated in the last 7 days, other than subagent threads: id, name, title, first user message, working directory, model, last update time. |
| Codex | `~/.codex/queue_1.sqlite` (table `queued_items`) | Whether a message Nuntia queued with `codex queue` is still waiting. |
| Antigravity | `~/.gemini/antigravity/conversations/<id>.db` (existence only) and `~/.gemini/antigravity/annotations/<id>.pbtxt` | Only for conversations that are registered with Nuntia: whether the conversation file still exists, and whether its annotations file contains the literal `archived:true`. Nothing else is read from these files, and if the directory is missing or a file cannot be read, the conversation is treated as not archived. Conversations register themselves through the plugin hooks. Nuntia checks whether the `agentapi` command exists (see [Requirements](#requirements)) and runs it to push messages. `nuntia projects --sync` and `nuntia_spawn` also run it to ask for a conversation's project id and workspace. The directory follows `NUNTIA_GEMINI_HOME`. |

These files are read when you run `nuntia_list_peers`, `nuntia peers`, `nuntia sync-claude`, `nuntia sync-codex`, `nuntia projects --sync` or `nuntia doctor`, and when `nuntia_spawn` has to resolve a project name. The Claude hooks read `sessions/*.json` to decide whether to watch for messages, and Nuntia reads `queue_1.sqlite` while delivering to Codex. The look-back window is 7 days by default and 14 days for `nuntia projects --sync` and for `nuntia_spawn` project lookups. The working directories found this way are also recorded as known projects, which widens where `nuntia_spawn` is allowed to start sessions (see [Security model](#security-model)).

The two Codex file names, including the numbers `5` and `1`, are fixed in Nuntia. If a Codex version uses different names, Nuntia finds no threads there.

Two more notes:

- `nuntia doctor` also reads `~/.claude.json`, `~/.claude/settings.json`, `~/.claude/CLAUDE.md`, `~/.codex/config.toml`, `~/.codex/hooks.json` and `~/.codex/AGENTS.md`, only to report whether the Nuntia integration is installed.
- What Nuntia reads is copied into its own database (`~/.nuntia/nuntia.db`): working directory, model and name or title. If a session has no topic set with `nuntia_register`, the session's name, or else its first user message, or else its title, is stored locally as its topic. `nuntia_list_peers` does not return that inferred topic, but the local `nuntia peers` command shows it.

## CLI

Run `nuntia help` for the full list with all options. Summary:

| Command | Purpose |
|---|---|
| `nuntia install <host>` / `nuntia uninstall <host>` | Install or remove a host integration. `<host>`: `claude`, `codex`, `antigravity`, `all`. |
| `nuntia doctor` | Print the install and environment status as JSON. |
| `nuntia peers`, `nuntia projects [--sync]` | List known sessions and projects. Legacy t3code projects are hidden unless you pass `--agent t3code`. |
| `nuntia peers prune [--older-than 14d] [--archived] [--gone] [--agent <kind>] [--yes]` | Remove sessions not seen for the given time (`<n>d` or `<n>h`, at least 1h). With `--archived` and/or `--gone` it picks Antigravity sessions whose conversation is archived or no longer exists instead, regardless of age unless `--older-than` is also given. Without `--yes` it only prints what would be removed. With `--yes` it first backs up the database to `<NUNTIA_HOME>/backups/` (default `~/.nuntia/backups/`), then removes the sessions; messages still waiting for them are marked `failed`, history is kept. |
| `nuntia peers remove <peer_id\|@address> [...] [--yes]` | Remove specific sessions (exact peer_id or exact address only). Same preview, backup and message handling as `prune`. |
| `nuntia peers release-aliases [--archived] [--gone] [--agent <kind>] [--include-auto] [--yes]` | Rename aliases held by `archived` / `gone` sessions to `<alias>-archive` (or `-archive-2`, ...) so active sessions can reuse them, keeping `peer_id`, status and message history intact. Skips already-suffixed and default auto aliases unless `--include-auto` is passed. Preview-only without `--yes`; backs up the database before applying. Active sessions reusing an archived alias also reclaim it automatically on demand. |
| `nuntia register` | Register a session or set its alias. |
| `nuntia send`, `nuntia broadcast`, `nuntia reply` | Send a message, send to several sessions, reply to a message. |
| `nuntia spawn` | Start a new session in a host. |
| `nuntia inbox`, `nuntia get <msg_id>`, `nuntia thread <thread_id>`, `nuntia ack <msg_id>` | Read inbox, one message, a thread; acknowledge a message. |
| `nuntia sync-claude`, `nuntia sync-codex` | Re-scan the host's sessions. |
| `nuntia flush`, `nuntia watch-dispatch` | Deliver queued messages and spawns once, or keep doing it in a loop (used by the Antigravity sidecar). |
| `nuntia aliases agent-scoped [on [--force]\|off\|status]` | See [The agent-scoped alias gate](#the-agent-scoped-alias-gate). |

## MCP tools

The MCP server (entry point `dist/mcp-server.mjs`; the installers register it as `nuntia` for Claude and Codex and as `relay` inside the Antigravity plugin) provides these tools:

| Tool | Purpose |
|---|---|
| `nuntia_whoami` | Show the calling session's identity. |
| `nuntia_register` | Register the session or set its alias, role and topic. |
| `nuntia_list_peers` | List sessions and spawnable projects. `spawnable_projects` leaves out legacy t3code projects and projects whose directory no longer exists, and omits `native_project_id` when it equals `workspace_path`. Pass `include_projects: false` to get only the sessions. Sessions whose Antigravity conversation is archived (status `archived`) or no longer exists (status `gone`) are hidden; pass `include_archived: true` to list them too. |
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

Maintainers: the step-by-step release checklist is in [RELEASING.md](RELEASING.md) (in Chinese).

### Leak check before publishing the Antigravity plugin

```bash
npm run package:agy
```

This builds the Antigravity plugin ZIP in `dist/` and scans every packaged text file (`.json`, `.md`, `.mjs`, `.svg`) for things that must not be published: unfilled `__NUNTIA_<NAME>__` placeholders, user home directory paths, this repository's absolute path and your own home directory path. If anything matches, the command fails and names the file.

To also block words of your own (for example private project names), list them in `~/.nuntia/leak-words.txt`, one per line. Lines starting with `#` are comments. To use a different file, set `NUNTIA_LEAK_WORDS_FILE` to its path. The file lives outside the repository; **do not commit it to git.**

## License

MIT

Built by Shelios-Ceres with Antigravity.
