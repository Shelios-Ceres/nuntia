import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureFirstRunConfig } from "./lib/first-run-config.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, "..");

const distDir = path.join(repoRoot, "dist");
const templateDir = path.join(repoRoot, "plugins", "codex");
const codexHome = process.env.CODEX_HOME?.trim()
  ? path.resolve(process.env.CODEX_HOME.trim())
  : path.join(os.homedir(), ".codex");

const runtimeDir = path.join(codexHome, "nuntia");
const targetDistDir = path.join(runtimeDir, "dist");
const targetSkillDir = path.join(codexHome, "skills", "nuntia");
const hooksJsonPath = path.join(codexHome, "hooks.json");
const agentsMdPath = path.join(codexHome, "AGENTS.md");
const configTomlPath = path.join(codexHome, "config.toml");

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const backupDir = path.join(codexHome, "backups", `nuntia-${stamp}`);

function copyDirRecursive(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const dstPath = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, dstPath);
    } else {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

function backupIfExists(filePath) {
  if (!fs.existsSync(filePath)) return null;
  fs.mkdirSync(backupDir, { recursive: true });
  const dst = path.join(backupDir, path.basename(filePath));
  fs.copyFileSync(filePath, dst);
  return dst;
}

function resolveCodexBin() {
  if (process.env.CODEX_CLI_PATH && fs.existsSync(process.env.CODEX_CLI_PATH)) {
    return process.env.CODEX_CLI_PATH;
  }
  if (process.platform === "win32") {
    const localAppData =
      process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    const defaultExe = path.join(
      localAppData,
      "Programs",
      "OpenAI",
      "Codex",
      "bin",
      "codex.exe",
    );
    if (fs.existsSync(defaultExe)) return defaultExe;
  } else if (process.platform === "darwin") {
    const macAppBin = "/Applications/Codex.app/Contents/Resources/codex";
    if (fs.existsSync(macAppBin)) return macAppBin;
  }
  return "codex";
}

function isNuntiaHookEntry(group) {
  const hooks = Array.isArray(group?.hooks) ? group.hooks : [];
  return hooks.some(
    (h) =>
      typeof h?.command === "string" &&
      h.command.includes("codex-hook-runner.mjs"),
  );
}

function mergeCodexHooks(existingRaw, nuntiaHooksObj) {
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

  for (const [eventName, newGroups] of Object.entries(nuntiaHooksObj.hooks)) {
    const existingList = Array.isArray(root.hooks[eventName])
      ? root.hooks[eventName]
      : [];
    const preserved = existingList.filter((g) => !isNuntiaHookEntry(g));
    root.hooks[eventName] = [...preserved, ...newGroups];
  }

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
  !fs.existsSync(path.join(distDir, "codex-hook-runner.mjs"))
) {
  console.error("Build artifacts not found in dist/. Run `npm run build` first.");
  process.exit(1);
}

// 先确认 codex 命令能跑，再动任何文件：没装 Codex 时给一句说明，不留半成品目录
try {
  execFileSync(resolveCodexBin(), ["--version"], { stdio: "ignore", windowsHide: true });
} catch {
  console.error(
    "Codex CLI not found (tried CODEX_CLI_PATH, the default install location and `codex` on PATH). " +
      "Install Codex first, or set CODEX_CLI_PATH to the codex executable. Nothing was changed.",
  );
  process.exit(1);
}

fs.mkdirSync(codexHome, { recursive: true });

// 1. Copy self-contained dist/ into ~/.codex/nuntia/dist/
if (fs.existsSync(targetDistDir)) {
  fs.rmSync(targetDistDir, { recursive: true, force: true });
}
copyDirRecursive(distDir, targetDistDir);

// 2. Install Skill to ~/.codex/skills/nuntia/SKILL.md
copyDirRecursive(path.join(templateDir, "skills", "nuntia"), targetSkillDir);

// 3. Back up existing Codex config files before modifying
const backups = [
  backupIfExists(configTomlPath),
  backupIfExists(hooksJsonPath),
  backupIfExists(agentsMdPath),
].filter(Boolean);

// 4. Register MCP server via official `codex mcp add`
const mcpEntryPath = path
  .join(targetDistDir, "mcp-server.mjs")
  .replace(/\\/g, "/");
const codexBin = resolveCodexBin();

try {
  execFileSync(codexBin, ["mcp", "remove", "nuntia"], {
    stdio: "ignore",
    windowsHide: true,
  });
} catch {
  // Not previously registered
}

execFileSync(
  codexBin,
  [
    "mcp",
    "add",
    "nuntia",
    "--env",
    "NUNTIA_DEFAULT_AGENT=codex",
    "--",
    "node",
    mcpEntryPath,
  ],
  {
    stdio: "inherit",
    windowsHide: true,
  },
);

// 5. Idempotently merge Nuntia lifecycle hooks into ~/.codex/hooks.json
const codexHookEntryPath = path
  .join(targetDistDir, "codex-hook-runner.mjs")
  .replace(/\\/g, "/");
const templateHooksRaw = fs
  .readFileSync(path.join(templateDir, "hooks.json"), "utf8")
  .replaceAll("__NUNTIA_CODEX_HOOK__", codexHookEntryPath);
const nuntiaHooksObj = JSON.parse(templateHooksRaw);
const existingHooksRaw = fs.existsSync(hooksJsonPath)
  ? fs.readFileSync(hooksJsonPath, "utf8")
  : "";
const mergedHooks = mergeCodexHooks(existingHooksRaw, nuntiaHooksObj);
fs.writeFileSync(hooksJsonPath, `${JSON.stringify(mergedHooks, null, 2)}\n`, "utf8");

// 6. Idempotently upsert Nuntia rules block into ~/.codex/AGENTS.md
const rulesBlock = fs.readFileSync(
  path.join(templateDir, "rules", "nuntia-agents-block.md"),
  "utf8",
);
const existingAgents = fs.existsSync(agentsMdPath)
  ? fs.readFileSync(agentsMdPath, "utf8")
  : "";
const updatedAgents = upsertMarkedBlock(existingAgents, rulesBlock);
fs.writeFileSync(agentsMdPath, updatedAgents, "utf8");

console.log(`Installed Nuntia Codex native integration into: ${codexHome}`);
console.log(`  MCP entry  : ${mcpEntryPath}`);
console.log(`  Hook entry : ${codexHookEntryPath}`);
console.log(`  Skill      : ${path.join(targetSkillDir, "SKILL.md")}`);
console.log(`  Hooks JSON : ${hooksJsonPath}`);
console.log(`  AGENTS.md  : ${agentsMdPath}`);
if (backups.length > 0) {
  console.log(`  Backups    : ${backupDir}`);
}

await ensureFirstRunConfig();
