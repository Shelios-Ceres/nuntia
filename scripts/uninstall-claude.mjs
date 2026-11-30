import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  UserError,
  readJsonObjectFile,
  readManifest,
  rmdirIfEmpty,
  runMain,
  stringifyJson,
  stripMarkdownBlock,
} from "./lib/install-common.mjs";

const claudeConfigDir = process.env.CLAUDE_CONFIG_DIR?.trim()
  ? path.resolve(process.env.CLAUDE_CONFIG_DIR.trim())
  : path.join(os.homedir(), ".claude");

const claudeJsonPath = process.env.CLAUDE_CONFIG_DIR?.trim()
  ? path.join(claudeConfigDir, ".claude.json")
  : path.join(os.homedir(), ".claude.json");

const runtimeDir = path.join(claudeConfigDir, "nuntia");
const manifestPath = path.join(runtimeDir, "install-manifest.json");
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

// 读不了的文件：说明原因并跳过，其余照常卸载
function readOrSkip(file) {
  try {
    return readJsonObjectFile(file);
  } catch (err) {
    if (!(err instanceof UserError)) throw err;
    console.log(`Skipping ${file} (left untouched): ${err.brief}`);
    return null;
  }
}

async function main() {
  const backups = [];
  // manifest 记录哪些文件是安装器新建的；没有（旧版装的）就一律当作"原本就有"，不删
  const manifest = readManifest(manifestPath) ?? {};
  const rec = manifest.files && typeof manifest.files === "object" ? manifest.files : {};

  if (fs.existsSync(claudeJsonPath)) {
    const cj = readOrSkip(claudeJsonPath);
    const root = cj?.value;
    if (root?.mcpServers && typeof root.mcpServers === "object" && "nuntia" in root.mcpServers) {
      const b = backupIfExists(claudeJsonPath, ".claude.json");
      if (b) backups.push(b);
      delete root.mcpServers.nuntia;
      const r = rec[".claude.json"] ?? {};
      if (Object.keys(root.mcpServers).length === 0 && (r.mcpServersAdded || r.created)) {
        delete root.mcpServers;
      }
      if (r.created && Object.keys(root).length === 0) {
        fs.rmSync(claudeJsonPath, { force: true });
        console.log(`Removed mcpServers.nuntia; ${claudeJsonPath} was created by the installer and is now empty, so it was deleted.`);
      } else {
        fs.writeFileSync(claudeJsonPath, stringifyJson(root, cj.style), "utf8");
        console.log(`Removed mcpServers.nuntia from: ${claudeJsonPath}`);
      }
    }
  }

  if (fs.existsSync(settingsJsonPath)) {
    const rawProbe = fs.readFileSync(settingsJsonPath, "utf8");
    if (rawProbe.includes("claude-hook-runner.mjs")) {
      const sj = readOrSkip(settingsJsonPath);
      const root = sj?.value;
      if (root) {
        const b = backupIfExists(settingsJsonPath, "settings.json");
        if (b) backups.push(b);
        if (root.hooks && typeof root.hooks === "object" && !Array.isArray(root.hooks)) {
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
        if (rec["settings.json"]?.created && Object.keys(root).length === 0) {
          fs.rmSync(settingsJsonPath, { force: true });
          console.log(`Removed Nuntia hooks; ${settingsJsonPath} was created by the installer and is now empty, so it was deleted.`);
        } else {
          fs.writeFileSync(settingsJsonPath, stringifyJson(root, sj.style), "utf8");
          console.log(`Removed Nuntia hooks from: ${settingsJsonPath}`);
        }
      }
    }
  }

  if (fs.existsSync(claudeMdPath)) {
    const raw = fs.readFileSync(claudeMdPath, "utf8");
    const r = rec["CLAUDE.md"];
    const stripped = stripMarkdownBlock(raw, r);
    if (stripped.changed) {
      const b = backupIfExists(claudeMdPath, "CLAUDE.md");
      if (b) backups.push(b);
      if (stripped.text.trim().length === 0 && r?.created) {
        fs.rmSync(claudeMdPath, { force: true });
        console.log(`Removed Nuntia block; ${claudeMdPath} was created by the installer and is now empty, so it was deleted.`);
      } else if (stripped.text.length === 0 && !r) {
        // 没有 manifest（旧版装的）：沿用旧行为，块之外没有内容就删掉
        fs.rmSync(claudeMdPath, { force: true });
        console.log(`Removed Nuntia block from: ${claudeMdPath} (file became empty and was deleted)`);
      } else {
        fs.writeFileSync(claudeMdPath, stripped.text, "utf8");
        console.log(`Removed Nuntia block from: ${claudeMdPath}`);
      }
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

  // 安装器新建的、现在已经空了的目录（比如 skills/）
  for (const dir of Array.isArray(manifest.dirsCreated) ? manifest.dirsCreated : []) {
    if (typeof dir === "string" && path.resolve(dir).startsWith(claudeConfigDir + path.sep)) {
      if (rmdirIfEmpty(dir)) console.log(`Removed empty directory created by the installer: ${dir}`);
    }
  }

  if (backups.length > 0) {
    console.log(`Backups saved before removal at: ${backupDir}`);
  } else {
    console.log("Nothing to uninstall for Nuntia Claude integration.");
  }
}

await runMain(main);
