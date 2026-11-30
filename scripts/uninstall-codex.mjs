import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  readJsonObjectFile,
  readManifest,
  resolveCodexBin,
  rmdirIfEmpty,
  runMain,
  stringifyJson,
  stripMarkdownBlock,
  UserError,
} from "./lib/install-common.mjs";

const codexHome = process.env.CODEX_HOME?.trim()
  ? path.resolve(process.env.CODEX_HOME.trim())
  : path.join(os.homedir(), ".codex");

const runtimeDir = path.join(codexHome, "nuntia");
const manifestPath = path.join(runtimeDir, "install-manifest.json");
const targetSkillDir = path.join(codexHome, "skills", "nuntia");
const hooksJsonPath = path.join(codexHome, "hooks.json");
const agentsMdPath = path.join(codexHome, "AGENTS.md");
const configTomlPath = path.join(codexHome, "config.toml");

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const backupDir = path.join(codexHome, "backups", `nuntia-uninstall-${stamp}`);

function backupIfExists(filePath) {
  if (!fs.existsSync(filePath)) return null;
  fs.mkdirSync(backupDir, { recursive: true });
  const dst = path.join(backupDir, path.basename(filePath));
  if (!fs.existsSync(dst)) fs.copyFileSync(filePath, dst);
  return dst;
}

function lstatSafe(p) {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

// Same predicate as install-codex.mjs
function isNuntiaHookEntry(group) {
  const hooks = Array.isArray(group?.hooks) ? group.hooks : [];
  return hooks.some(
    (h) =>
      typeof h?.command === "string" &&
      h.command.includes("codex-hook-runner.mjs"),
  );
}

// Parse a TOML table header line into its key segments, or null if the line is not a header.
function parseTableHeader(line) {
  const m = /^\s*(\[\[?)\s*(.*?)\s*\]\]?\s*(?:#.*)?$/.exec(line.replace(/\r?\n$/, ""));
  if (!m) return null;
  const segments = [];
  const body = m[2];
  let i = 0;
  while (i < body.length) {
    while (body[i] === " " || body[i] === "\t") i++;
    let seg = "";
    if (body[i] === '"' || body[i] === "'") {
      const q = body[i++];
      while (i < body.length && body[i] !== q) seg += body[i++];
      i++;
    } else {
      while (i < body.length && body[i] !== "." ) seg += body[i++];
      seg = seg.trim();
    }
    segments.push(seg);
    while (body[i] === " " || body[i] === "\t") i++;
    if (body[i] === ".") i++;
    else if (i < body.length) return null;
  }
  return segments.length > 0 ? segments : null;
}

function isNuntiaMcpHeader(segments) {
  return segments && segments[0] === "mcp_servers" && segments[1] === "nuntia";
}

// Removes [mcp_servers.nuntia] and its sub-tables; every other byte is left untouched.
function stripNuntiaMcpFromToml(text) {
  const lines = text.split(/(?<=\n)/);
  const out = [];
  let skipping = false;
  let changed = false;
  for (const line of lines) {
    const header = parseTableHeader(line);
    if (header) {
      skipping = isNuntiaMcpHeader(header);
      if (skipping) changed = true;
    }
    if (!skipping) out.push(line);
  }
  return { changed, text: out.join("") };
}

function tomlHasNuntiaMcp(text) {
  return text.split(/(?<=\n)/).some((l) => isNuntiaMcpHeader(parseTableHeader(l)));
}

async function main() {
  const backups = [];
  let didSomething = false;

  // CODEX_CLI_PATH 显式设了但无效：直接报错，不动任何东西，也不退回去找别的 codex
  const { bin: codexBin, explicit: codexExplicit } = resolveCodexBin();

  // manifest 记录哪些文件是安装器新建的；没有（旧版装的）就一律当作"原本就有"，不删
  const manifest = readManifest(manifestPath);
  const rec = manifest?.files && typeof manifest.files === "object" ? manifest.files : {};
  const legacy = !manifest;

  // 1. MCP registration in config.toml
  if (fs.existsSync(configTomlPath)) {
    const raw = fs.readFileSync(configTomlPath, "utf8");
    if (tomlHasNuntiaMcp(raw)) {
      const b = backupIfExists(configTomlPath);
      if (b) backups.push(b);

      let removedViaCli = false;
      try {
        execFileSync(codexBin, ["mcp", "remove", "nuntia"], {
          stdio: "ignore",
          windowsHide: true,
        });
        removedViaCli = !tomlHasNuntiaMcp(fs.readFileSync(configTomlPath, "utf8"));
      } catch {
        removedViaCli = false;
      }

      if (removedViaCli) {
        console.log(`Removed MCP server "nuntia" via \`codex mcp remove\`: ${configTomlPath}`);
      } else {
        if (codexExplicit) {
          console.log(`\`codex mcp remove\` (CODEX_CLI_PATH) failed; editing config.toml directly.`);
        }
        const current = fs.readFileSync(configTomlPath, "utf8");
        const stripped = stripNuntiaMcpFromToml(current);
        if (stripped.changed) {
          fs.writeFileSync(configTomlPath, stripped.text, "utf8");
        }
        console.log(
          `codex CLI unavailable or failed; removed [mcp_servers.nuntia] from config.toml directly: ${configTomlPath}`,
        );
      }
      // 安装时 config.toml 是 codex mcp add 新建的，现在空了就删
      if (rec["config.toml"]?.created && fs.readFileSync(configTomlPath, "utf8").trim() === "") {
        fs.rmSync(configTomlPath, { force: true });
        console.log(`config.toml was created by the installer and is now empty, so it was deleted: ${configTomlPath}`);
      }
      didSomething = true;
    }
  }

  // 2. hooks.json
  if (fs.existsSync(hooksJsonPath)) {
    let hj = null;
    try {
      hj = readJsonObjectFile(hooksJsonPath);
    } catch (err) {
      if (!(err instanceof UserError)) throw err;
      console.log(
        `Skipping ${hooksJsonPath} (left untouched): ${err.brief}`,
      );
    }
    const root = hj?.value;
    if (root?.hooks && typeof root.hooks === "object" && !Array.isArray(root.hooks)) {
      let changed = false;
      for (const [eventName, groups] of Object.entries(root.hooks)) {
        if (!Array.isArray(groups)) continue;
        const remaining = groups.filter((g) => !isNuntiaHookEntry(g));
        if (remaining.length === groups.length) continue;
        changed = true;
        if (remaining.length === 0) {
          delete root.hooks[eventName];
        } else {
          root.hooks[eventName] = remaining;
        }
      }
      if (changed) {
        const b = backupIfExists(hooksJsonPath);
        if (b) backups.push(b);
        if (Object.keys(root.hooks).length === 0) {
          delete root.hooks;
        }
        const mayDelete = legacy || rec["hooks.json"]?.created;
        if (mayDelete && Object.keys(root).length === 0) {
          fs.rmSync(hooksJsonPath, { force: true });
          console.log(`Removed Nuntia hooks; hooks.json became empty and was deleted: ${hooksJsonPath}`);
        } else {
          fs.writeFileSync(hooksJsonPath, stringifyJson(root, hj.style), "utf8");
          console.log(`Removed Nuntia hooks from: ${hooksJsonPath}`);
        }
        didSomething = true;
      }
    }
  }

  // 3. AGENTS.md marker block
  if (fs.existsSync(agentsMdPath)) {
    const raw = fs.readFileSync(agentsMdPath, "utf8");
    const r = rec["AGENTS.md"];
    const stripped = stripMarkdownBlock(raw, r);
    if (stripped.changed) {
      const b = backupIfExists(agentsMdPath);
      if (b) backups.push(b);
      const mayDelete = legacy || r?.created;
      if (mayDelete && stripped.text.trim().length === 0) {
        fs.rmSync(agentsMdPath, { force: true });
        console.log(`Removed Nuntia block; AGENTS.md became empty and was deleted: ${agentsMdPath}`);
      } else {
        fs.writeFileSync(agentsMdPath, stripped.text, "utf8");
        console.log(`Removed Nuntia block from: ${agentsMdPath}`);
      }
      didSomething = true;
    }
  }

  // 4. Skill and runtime directories (refuse to follow links)
  for (const [label, dir] of [
    ["skill", targetSkillDir],
    ["runtime", runtimeDir],
  ]) {
    const st = lstatSafe(dir);
    if (!st) continue;
    if (st.isSymbolicLink()) {
      console.log(`Skipping symlink/junction (not removing): ${dir}`);
      continue;
    }
    fs.rmSync(dir, { recursive: true, force: true });
    console.log(`Removed Nuntia Codex ${label}: ${dir}`);
    didSomething = true;
  }

  // 5. 安装器新建的、现在已经空了的目录（比如 skills/）
  for (const dir of Array.isArray(manifest?.dirsCreated) ? manifest.dirsCreated : []) {
    if (typeof dir === "string" && path.resolve(dir).startsWith(codexHome + path.sep)) {
      if (rmdirIfEmpty(dir)) console.log(`Removed empty directory created by the installer: ${dir}`);
    }
  }

  if (backups.length > 0) {
    console.log(`Backups saved before removal at: ${backupDir}`);
  }
  if (!didSomething) {
    console.log("Nothing to uninstall for Nuntia Codex integration.");
  }
}

await runMain(main);
