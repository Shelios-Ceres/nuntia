import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  checkPluginDir,
  lstatSafe,
  readManifest,
  rmdirIfEmpty,
} from "./lib/install-common.mjs";

const geminiHome = process.env.NUNTIA_GEMINI_HOME?.trim()
  ? path.resolve(process.env.NUNTIA_GEMINI_HOME.trim())
  : path.join(os.homedir(), ".gemini");

const targetPluginDir = path.join(geminiHome, "config", "plugins", "nuntia");
const manifestPath = path.join(targetPluginDir, ".nuntia-install.json");

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const backupDir = path.join(geminiHome, "config", "backups", `nuntia-uninstall-${stamp}`);

const targetStat = lstatSafe(targetPluginDir);
if (!targetStat) {
  console.log(`Nothing to uninstall for Nuntia Antigravity plugin (not found): ${targetPluginDir}`);
  process.exit(0);
}

// 和 install-antigravity.mjs 共用同一套检查：链接/junction、不是 nuntia 的插件、plugin.json 缺失都拒绝
const problem = checkPluginDir(targetPluginDir, { requirePluginJson: true });
if (problem) {
  console.error(`Refusing to remove: ${problem}`);
  process.exit(1);
}

// 在删除之前读 manifest：里面记了安装器新建的目录
const manifest = readManifest(manifestPath);

fs.mkdirSync(backupDir, { recursive: true });
const backupPluginDir = path.join(backupDir, "nuntia");
fs.cpSync(targetPluginDir, backupPluginDir, { recursive: true, dereference: false });

fs.rmSync(targetPluginDir, { recursive: true, force: true });
console.log(`Removed Nuntia Antigravity plugin: ${targetPluginDir}`);
console.log(`Backup saved before removal at: ${backupPluginDir}`);

// 安装器新建的、现在已经空了的目录（比如 plugins/）
for (const dir of Array.isArray(manifest?.dirsCreated) ? manifest.dirsCreated : []) {
  if (typeof dir === "string" && path.resolve(dir).startsWith(geminiHome + path.sep)) {
    if (rmdirIfEmpty(dir)) console.log(`Removed empty directory created by the installer: ${dir}`);
  }
}
