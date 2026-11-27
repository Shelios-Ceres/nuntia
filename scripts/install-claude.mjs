import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureFirstRunConfig } from "./lib/first-run-config.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, "..");

const distDir = path.join(repoRoot, "dist");
const templateDir = path.join(repoRoot, "plugins", "claude");

const claudeConfigDir = process.env.CLAUDE_CONFIG_DIR?.trim()
  ? path.resolve(process.env.CLAUDE_CONFIG_DIR.trim())
  : path.join(os.homedir(), ".claude");

const claudeJsonPath = process.env.CLAUDE_CONFIG_DIR?.trim()
  ? path.join(claudeConfigDir, ".claude.json")
  : path.join(os.homedir(), ".claude.json");

const runtimeDir = path.join(claudeConfigDir, "nuntia");
const targetDistDir = path.join(runtimeDir, "dist");
const targetSkillDir = path.join(claudeConfigDir, "skills", "nuntia");
const settingsJsonPath = path.join(claudeConfigDir, "settings.json");
const claudeMdPath = path.join(claudeConfigDir, "CLAUDE.md");

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const backupDir = path.join(claudeConfigDir, "backups", `nuntia-${stamp}`);

function copyDirRecursive(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (!entry.isDirectory() && entry.name.endsWith(".zip")) continue;
    const srcPath = path.join(src, entry.name);
    const dstPath = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, dstPath);
    } else {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

function backupIfExists(filePath, targetName) {
  if (!fs.existsSync(filePath)) return null;
  fs.mkdirSync(backupDir, { recursive: true });
  const dst = path.join(backupDir, targetName ?? path.basename(filePath));
  fs.copyFileSync(filePath, dst);
  return dst;
}

function resolveNodeExecutable() {
  const exe = process.execPath || "node";
  const base = path.basename(exe).toLowerCase();
  if (base.includes("agy-node") || base.includes("electron")) {
    return "node";
  }
  return exe.replace(/\\/g, "/");
}

function resolveHookNodeToken(nodeExec) {
  if (nodeExec === "node") return "node";
  if (process.platform === "win32" && /\s/.test(nodeExec)) {
    // Avoid Git Bash vs PowerShell quoting mismatch when Windows node path has spaces
    return "node";
  }
  if (/\s/.test(nodeExec)) {
    return `"${nodeExec}"`;
  }
  return nodeExec;
}

function isNuntiaHookGroup(group) {
  const hooks = Array.isArray(group?.hooks) ? group.hooks : [];
  return hooks.some(
    (h) =>
      typeof h?.command === "string" &&
      h.command.includes("claude-hook-runner.mjs"),
  );
}

function mergeClaudeSettings(existingRaw, templateHooksRoot, enableRewake) {
  let root = {};
  if (existingRaw && existingRaw.trim().length > 0) {
    root = JSON.parse(existingRaw);
  }
  if (!root || typeof root !== "object" || Array.isArray(root)) {
    root = {};
  }
  if (!root.hooks || typeof root.hooks !== "object" || Array.isArray(root.hooks)) {
    root.hooks = {};
  }

  for (const [eventName, newGroups] of Object.entries(templateHooksRoot.hooks)) {
    const existingList = Array.isArray(root.hooks[eventName])
      ? root.hooks[eventName]
      : [];
    const preserved = existingList.filter((g) => !isNuntiaHookGroup(g));

    const filteredNewGroups = newGroups
      .map((grp) => {
        if (!Array.isArray(grp.hooks)) return grp;
        const keptHooks = grp.hooks.filter(
          (h) => enableRewake || h.asyncRewake !== true,
        );
        return keptHooks.length > 0 ? { ...grp, hooks: keptHooks } : null;
      })
      .filter(Boolean);

    if (preserved.length > 0 || filteredNewGroups.length > 0) {
      root.hooks[eventName] = [...preserved, ...filteredNewGroups];
    }
  }

  return root;
}

function upsertClaudeJsonMcp(existingRaw, nodeCmd, mcpEntryPath) {
  let root = {};
  if (existingRaw && existingRaw.trim().length > 0) {
    root = JSON.parse(existingRaw);
  }
  if (!root || typeof root !== "object" || Array.isArray(root)) {
    root = {};
  }
  if (
    !root.mcpServers ||
    typeof root.mcpServers !== "object" ||
    Array.isArray(root.mcpServers)
  ) {
    root.mcpServers = {};
  }

  root.mcpServers.nuntia = {
    type: "stdio",
    command: nodeCmd,
    args: [mcpEntryPath],
    env: {
      NUNTIA_DEFAULT_AGENT: "claude",
    },
  };

  return root;
}

function upsertMarkedBlock(existingText, blockText) {
  const beginMarker = "<!-- NUNTIA:BEGIN -->";
  const endMarker = "<!-- NUNTIA:END -->";
  const cleanBlock = blockText.trim();

  if (!existingText || existingText.trim().length === 0) {
    return `${cleanBlock}\n`;
  }

  const startIdx = existingText.indexOf(beginMarker);
  const endIdx = existingText.indexOf(endMarker);
  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    const before = existingText.slice(0, startIdx).trimEnd();
    const after = existingText.slice(endIdx + endMarker.length).trimStart();
    return [before, cleanBlock, after].filter(Boolean).join("\n\n") + "\n";
  }

  return `${existingText.trimEnd()}\n\n${cleanBlock}\n`;
}

if (
  !fs.existsSync(path.join(distDir, "mcp-server.mjs")) ||
  !fs.existsSync(path.join(distDir, "claude-hook-runner.mjs"))
) {
  console.error("Build artifacts not found in dist/. Run `npm run build` first.");
  process.exit(1);
}

fs.mkdirSync(claudeConfigDir, { recursive: true });

// 1. Copy self-contained dist/ into ~/.claude/nuntia/dist/
if (fs.existsSync(targetDistDir)) {
  fs.rmSync(targetDistDir, { recursive: true, force: true });
}
copyDirRecursive(distDir, targetDistDir);

// 2. Install Skill to ~/.claude/skills/nuntia/SKILL.md
copyDirRecursive(path.join(templateDir, "skills", "nuntia"), targetSkillDir);

// 3. Back up existing Claude config files BEFORE modifying anything
const backups = [
  backupIfExists(claudeJsonPath, ".claude.json"),
  backupIfExists(settingsJsonPath, "settings.json"),
  backupIfExists(claudeMdPath, "CLAUDE.md"),
].filter(Boolean);

// 4. Losslessly merge mcpServers.nuntia in ~/.claude.json (preserve oauthAccount, kimi-cu, etc.)
const nodeExec = resolveNodeExecutable();
const mcpEntryPath = path
  .join(targetDistDir, "mcp-server.mjs")
  .replace(/\\/g, "/");
const existingClaudeJsonRaw = fs.existsSync(claudeJsonPath)
  ? fs.readFileSync(claudeJsonPath, "utf8")
  : "";
const updatedClaudeJson = upsertClaudeJsonMcp(
  existingClaudeJsonRaw,
  nodeExec,
  mcpEntryPath,
);
fs.writeFileSync(
  claudeJsonPath,
  `${JSON.stringify(updatedClaudeJson, null, 2)}\n`,
  "utf8",
);

// 5. Idempotently merge Nuntia lifecycle hooks into ~/.claude/settings.json
// asyncRewake 空闲叫醒默认装（2026-11-27 用户定）；设 NUNTIA_CLAUDE_REWAKE=0 可以不装
const enableRewake = process.env.NUNTIA_CLAUDE_REWAKE !== "0";
const hookNodeToken = resolveHookNodeToken(nodeExec);
const claudeHookEntryPath = path
  .join(targetDistDir, "claude-hook-runner.mjs")
  .replace(/\\/g, "/");
const templateHooksRaw = fs
  .readFileSync(path.join(templateDir, "hooks.json"), "utf8")
  .replaceAll("__NUNTIA_NODE_BIN__", hookNodeToken)
  .replaceAll("__NUNTIA_CLAUDE_HOOK__", claudeHookEntryPath);
const templateHooksObj = JSON.parse(templateHooksRaw);
const existingSettingsRaw = fs.existsSync(settingsJsonPath)
  ? fs.readFileSync(settingsJsonPath, "utf8")
  : "";
const mergedSettings = mergeClaudeSettings(
  existingSettingsRaw,
  templateHooksObj,
  enableRewake,
);
fs.writeFileSync(
  settingsJsonPath,
  `${JSON.stringify(mergedSettings, null, 2)}\n`,
  "utf8",
);

// 6. Idempotently upsert Nuntia rules block into ~/.claude/CLAUDE.md
const rulesBlock = fs.readFileSync(
  path.join(templateDir, "rules", "nuntia-claude-block.md"),
  "utf8",
);
const existingClaudeMd = fs.existsSync(claudeMdPath)
  ? fs.readFileSync(claudeMdPath, "utf8")
  : "";
const updatedClaudeMd = upsertMarkedBlock(existingClaudeMd, rulesBlock);
fs.writeFileSync(claudeMdPath, updatedClaudeMd, "utf8");

console.log(`Installed Nuntia Claude Code native integration into: ${claudeConfigDir}`);
console.log(`  Claude JSON  : ${claudeJsonPath}`);
console.log(`  MCP entry    : ${mcpEntryPath}`);
console.log(`  Hook entry   : ${claudeHookEntryPath} (asyncRewake=${enableRewake})`);
console.log(`  Skill        : ${path.join(targetSkillDir, "SKILL.md")}`);
console.log(`  Settings JSON: ${settingsJsonPath}`);
console.log(`  CLAUDE.md    : ${claudeMdPath}`);
if (backups.length > 0) {
  console.log(`  Backups      : ${backupDir}`);
}

await ensureFirstRunConfig();
