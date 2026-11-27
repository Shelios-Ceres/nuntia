import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const codexHome = process.env.CODEX_HOME?.trim()
  ? path.resolve(process.env.CODEX_HOME.trim())
  : path.join(os.homedir(), ".codex");

const runtimeDir = path.join(codexHome, "nuntia");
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

// Same lookup as install-codex.mjs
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

// Same predicate as install-codex.mjs
function isNuntiaHookEntry(group) {
  const hooks = Array.isArray(group?.hooks) ? group.hooks : [];
  return hooks.some(
    (h) =>
      typeof h?.command === "string" &&
      (h.command.includes("codex-hook-runner.mjs") ||
        h.command.includes("nuntia")),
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

const backups = [];
let didSomething = false;

// 1. MCP registration in config.toml
if (fs.existsSync(configTomlPath)) {
  const raw = fs.readFileSync(configTomlPath, "utf8");
  if (tomlHasNuntiaMcp(raw)) {
    const b = backupIfExists(configTomlPath);
    if (b) backups.push(b);

    let removedViaCli = false;
    try {
      execFileSync(resolveCodexBin(), ["mcp", "remove", "nuntia"], {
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
      const current = fs.readFileSync(configTomlPath, "utf8");
      const stripped = stripNuntiaMcpFromToml(current);
      if (stripped.changed) {
        fs.writeFileSync(configTomlPath, stripped.text, "utf8");
      }
      console.log(
        `codex CLI unavailable or failed; removed [mcp_servers.nuntia] from config.toml directly: ${configTomlPath}`,
      );
    }
    didSomething = true;
  }
}

// 2. hooks.json
if (fs.existsSync(hooksJsonPath)) {
  const raw = fs.readFileSync(hooksJsonPath, "utf8");
  let root = null;
  try {
    root = JSON.parse(raw);
  } catch {
    console.log(`Skipping unparseable hooks.json (left untouched): ${hooksJsonPath}`);
  }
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
      if (Object.keys(root).length === 0) {
        fs.rmSync(hooksJsonPath, { force: true });
        console.log(`Removed Nuntia hooks; hooks.json became empty and was deleted: ${hooksJsonPath}`);
      } else {
        fs.writeFileSync(hooksJsonPath, `${JSON.stringify(root, null, 2)}\n`, "utf8");
        console.log(`Removed Nuntia hooks from: ${hooksJsonPath}`);
      }
      didSomething = true;
    }
  }
}

// 3. AGENTS.md marker block
if (fs.existsSync(agentsMdPath)) {
  const raw = fs.readFileSync(agentsMdPath, "utf8");
  const stripped = stripMarkedBlock(raw);
  if (stripped.changed) {
    const b = backupIfExists(agentsMdPath);
    if (b) backups.push(b);
    if (stripped.text.length === 0) {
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

if (backups.length > 0) {
  console.log(`Backups saved before removal at: ${backupDir}`);
}
if (!didSomething) {
  console.log("Nothing to uninstall for Nuntia Codex integration.");
}
