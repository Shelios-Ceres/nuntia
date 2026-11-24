import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const claudeConfigDir = process.env.CLAUDE_CONFIG_DIR?.trim()
  ? path.resolve(process.env.CLAUDE_CONFIG_DIR.trim())
  : path.join(os.homedir(), ".claude");

const claudeJsonPath = process.env.CLAUDE_CONFIG_DIR?.trim()
  ? path.join(claudeConfigDir, ".claude.json")
  : path.join(os.homedir(), ".claude.json");

const runtimeDir = path.join(claudeConfigDir, "nuntia");
const targetSkillDir = path.join(claudeConfigDir, "skills", "nuntia");
const settingsJsonPath = path.join(claudeConfigDir, "settings.json");
const claudeMdPath = path.join(claudeConfigDir, "CLAUDE.md");

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const backupDir = path.join(claudeConfigDir, "backups", `nuntia-uninstall-${stamp}`);

function backupIfExists(filePath, targetName) {
  if (!fs.existsSync(filePath)) return null;
  fs.mkdirSync(backupDir, { recursive: true });
  const dst = path.join(backupDir, targetName ?? path.basename(filePath));
  fs.copyFileSync(filePath, dst);
  return dst;
}

function isNuntiaHookGroup(group) {
  const hooks = Array.isArray(group?.hooks) ? group.hooks : [];
  return hooks.some(
    (h) =>
      typeof h?.command === "string" &&
      h.command.includes("claude-hook-runner.mjs"),
  );
}

function stripMarkedBlock(existingText) {
  const beginMarker = "<!-- NUNTIA:BEGIN -->";
  const endMarker = "<!-- NUNTIA:END -->";
  const startIdx = existingText.indexOf(beginMarker);
  const endIdx = existingText.indexOf(endMarker);
  if (startIdx === -1 || endIdx === -1 || endIdx <= startIdx) {
    return { changed: false, text: existingText };
  }
  const before = existingText.slice(0, startIdx).trimEnd();
  const after = existingText.slice(endIdx + endMarker.length).trimStart();
  const joined = [before, after].filter(Boolean).join("\n\n");
  return {
    changed: true,
    text: joined.length > 0 ? `${joined}\n` : "",
  };
}

const backups = [];

if (fs.existsSync(claudeJsonPath)) {
  const raw = fs.readFileSync(claudeJsonPath, "utf8");
  const root = JSON.parse(raw);
  if (root?.mcpServers && typeof root.mcpServers === "object" && "nuntia" in root.mcpServers) {
    const b = backupIfExists(claudeJsonPath, ".claude.json");
    if (b) backups.push(b);
    delete root.mcpServers.nuntia;
    fs.writeFileSync(claudeJsonPath, `${JSON.stringify(root, null, 2)}\n`, "utf8");
    console.log(`Removed mcpServers.nuntia from: ${claudeJsonPath}`);
  }
}

if (fs.existsSync(settingsJsonPath)) {
  const raw = fs.readFileSync(settingsJsonPath, "utf8");
  if (raw.includes("claude-hook-runner.mjs")) {
    const b = backupIfExists(settingsJsonPath, "settings.json");
    if (b) backups.push(b);
    const root = JSON.parse(raw);
    if (root?.hooks && typeof root.hooks === "object" && !Array.isArray(root.hooks)) {
      for (const [eventName, groups] of Object.entries(root.hooks)) {
        if (!Array.isArray(groups)) continue;
        const remaining = groups.filter((g) => !isNuntiaHookGroup(g));
        if (remaining.length === 0) {
          delete root.hooks[eventName];
        } else {
          root.hooks[eventName] = remaining;
        }
      }
      if (Object.keys(root.hooks).length === 0) {
        delete root.hooks;
      }
    }
    fs.writeFileSync(settingsJsonPath, `${JSON.stringify(root, null, 2)}\n`, "utf8");
    console.log(`Removed Nuntia hooks from: ${settingsJsonPath}`);
  }
}

if (fs.existsSync(claudeMdPath)) {
  const raw = fs.readFileSync(claudeMdPath, "utf8");
  const stripped = stripMarkedBlock(raw);
  if (stripped.changed) {
    const b = backupIfExists(claudeMdPath, "CLAUDE.md");
    if (b) backups.push(b);
    if (stripped.text.length === 0) {
      fs.rmSync(claudeMdPath, { force: true });
    } else {
      fs.writeFileSync(claudeMdPath, stripped.text, "utf8");
    }
    console.log(`Removed Nuntia block from: ${claudeMdPath}`);
  }
}

if (fs.existsSync(targetSkillDir)) {
  fs.rmSync(targetSkillDir, { recursive: true, force: true });
  console.log(`Removed Nuntia Claude skill: ${targetSkillDir}`);
}

if (fs.existsSync(runtimeDir)) {
  fs.rmSync(runtimeDir, { recursive: true, force: true });
  console.log(`Removed Nuntia Claude runtime: ${runtimeDir}`);
}

if (backups.length > 0) {
  console.log(`Backups saved before removal at: ${backupDir}`);
} else {
  console.log("Nothing to uninstall for Nuntia Claude integration.");
}
