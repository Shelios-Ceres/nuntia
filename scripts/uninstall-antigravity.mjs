import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const geminiHome = process.env.NUNTIA_GEMINI_HOME?.trim()
  ? path.resolve(process.env.NUNTIA_GEMINI_HOME.trim())
  : path.join(os.homedir(), ".gemini");

const targetPluginDir = path.join(geminiHome, "config", "plugins", "nuntia");

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const backupDir = path.join(geminiHome, "config", "backups", `nuntia-uninstall-${stamp}`);

function lstatSafe(targetPath) {
  try {
    return fs.lstatSync(targetPath);
  } catch {
    return null;
  }
}

// Returns the first symlink/junction found anywhere inside dir (null if none).
function findLinkInside(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    const st = lstatSafe(p);
    if (!st) continue;
    if (st.isSymbolicLink()) return p;
    if (st.isDirectory()) {
      const nested = findLinkInside(p);
      if (nested) return nested;
    }
  }
  return null;
}

const targetStat = lstatSafe(targetPluginDir);
if (!targetStat) {
  console.log(`Nothing to uninstall for Nuntia Antigravity plugin (not found): ${targetPluginDir}`);
  process.exit(0);
}

// Node reports Windows junctions as symbolic links in lstat.
if (targetStat.isSymbolicLink()) {
  console.error(
    `Refusing to remove ${targetPluginDir}: it is a symlink/junction (likely managed by another tool). Remove the link manually if you are sure.`,
  );
  process.exit(1);
}

if (!targetStat.isDirectory()) {
  console.error(`Refusing to remove ${targetPluginDir}: not a directory.`);
  process.exit(1);
}

const linkedChild = findLinkInside(targetPluginDir);
if (linkedChild) {
  console.error(
    `Refusing to remove ${targetPluginDir}: contains a symlink/junction (${linkedChild}). It looks managed by T3 Code or another tool.`,
  );
  process.exit(1);
}

const pluginJsonPath = path.join(targetPluginDir, "plugin.json");
try {
  const meta = JSON.parse(fs.readFileSync(pluginJsonPath, "utf8"));
  if (meta?.name !== "nuntia") {
    console.error(`Refusing to remove unrelated plugin (${meta?.name}): ${targetPluginDir}`);
    process.exit(1);
  }
} catch {
  console.error(`Refusing to remove ${targetPluginDir}: plugin.json missing or unreadable.`);
  process.exit(1);
}

fs.mkdirSync(backupDir, { recursive: true });
const backupPluginDir = path.join(backupDir, "nuntia");
fs.cpSync(targetPluginDir, backupPluginDir, { recursive: true, dereference: false });

fs.rmSync(targetPluginDir, { recursive: true, force: true });
console.log(`Removed Nuntia Antigravity plugin: ${targetPluginDir}`);
console.log(`Backup saved before removal at: ${backupPluginDir}`);
console.log(
  "Note: T3 Code's Antigravity profiles may contain links pointing at this plugin's dist; they are now dangling. Run `nuntia uninstall t3code` (or `npm run uninstall:t3code` in a source checkout) to clean them up.",
);
