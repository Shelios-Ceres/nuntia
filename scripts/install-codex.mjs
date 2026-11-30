import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureFirstRunConfig } from "./lib/first-run-config.mjs";
import {
  UserError,
  readJsonObjectFile,
  readManifest,
  resolveCodexBin,
  runMain,
  stringifyJson,
  upsertMarkdownBlock,
  validateCodexConfig,
  writeManifest,
} from "./lib/install-common.mjs";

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
const skillsDir = path.join(codexHome, "skills");
const targetSkillDir = path.join(skillsDir, "nuntia");
const manifestPath = path.join(runtimeDir, "install-manifest.json");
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

function isNuntiaHookEntry(group) {
  const hooks = Array.isArray(group?.hooks) ? group.hooks : [];
  return hooks.some(
    (h) =>
      typeof h?.command === "string" &&
      h.command.includes("codex-hook-runner.mjs"),
  );
}

function mergeCodexHooks(root, nuntiaHooksObj) {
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

async function main() {
  if (
    !fs.existsSync(path.join(distDir, "mcp-server.mjs")) ||
    !fs.existsSync(path.join(distDir, "codex-hook-runner.mjs"))
  ) {
    throw new UserError("Build artifacts not found in dist/. Run `npm run build` first.");
  }

  // ---- 阶段一：只读。先确认 codex 能跑、再把要读的配置全部解析校验完；出错就此退出，什么都没改。
  // CODEX_CLI_PATH 显式设了但无效时，resolveCodexBin 直接抛错，不退回去找别的 codex
  const { bin: codexBin } = resolveCodexBin();
  try {
    execFileSync(codexBin, ["--version"], { stdio: "ignore", windowsHide: true });
  } catch {
    throw new UserError(
      "Codex CLI not found (tried CODEX_CLI_PATH, the default install location and `codex` on PATH). " +
        "Install Codex first, or set CODEX_CLI_PATH to the codex executable. Nothing was changed.",
    );
  }
  // config.toml 由 codex 自己解析（`codex mcp list` 只读），坏 TOML 在这里就停
  validateCodexConfig(codexBin, configTomlPath);

  const mcpEntryPath = path.join(targetDistDir, "mcp-server.mjs").replace(/\\/g, "/");
  const codexHookEntryPath = path
    .join(targetDistDir, "codex-hook-runner.mjs")
    .replace(/\\/g, "/");
  const nuntiaHooksObj = JSON.parse(
    fs
      .readFileSync(path.join(templateDir, "hooks.json"), "utf8")
      .replaceAll("__NUNTIA_CODEX_HOOK__", codexHookEntryPath),
  );
  const rulesBlock = fs.readFileSync(
    path.join(templateDir, "rules", "nuntia-agents-block.md"),
    "utf8",
  );

  const hooksFile = readJsonObjectFile(hooksJsonPath);
  const hadHooks =
    hooksFile.value.hooks !== null &&
    typeof hooksFile.value.hooks === "object" &&
    !Array.isArray(hooksFile.value.hooks);
  const newHooksText = stringifyJson(
    mergeCodexHooks(hooksFile.value, nuntiaHooksObj),
    hooksFile.style,
  );
  const existingAgents = fs.existsSync(agentsMdPath)
    ? fs.readFileSync(agentsMdPath, "utf8")
    : null;
  const md = upsertMarkdownBlock(existingAgents ?? "", rulesBlock);

  // 标记：哪些东西是安装器新建的。只在第一次安装时记，重装/升级沿用旧记录
  const old = readManifest(manifestPath) ?? {};
  const oldFiles = old.files && typeof old.files === "object" ? old.files : {};
  const files = {
    "config.toml": { created: oldFiles["config.toml"]?.created ?? !fs.existsSync(configTomlPath) },
    "hooks.json": {
      created: oldFiles["hooks.json"]?.created ?? !hooksFile.exists,
      hooksAdded: oldFiles["hooks.json"]?.hooksAdded ?? !hadHooks,
    },
    "AGENTS.md": {
      created: oldFiles["AGENTS.md"]?.created ?? existingAgents === null,
      prefix: oldFiles["AGENTS.md"]?.prefix,
      suffix: oldFiles["AGENTS.md"]?.suffix,
    },
  };
  if (md.appended) {
    files["AGENTS.md"].prefix = md.prefix;
    files["AGENTS.md"].suffix = md.suffix;
  }
  const dirsCreated = new Set(Array.isArray(old.dirsCreated) ? old.dirsCreated : []);
  if (!fs.existsSync(skillsDir)) dirsCreated.add(skillsDir);

  // ---- 阶段二：写。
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
  try {
    execFileSync(codexBin, ["mcp", "remove", "nuntia"], {
      stdio: "ignore",
      windowsHide: true,
    });
  } catch {
    // Not previously registered
  }

  try {
    execFileSync(
      codexBin,
      ["mcp", "add", "nuntia", "--env", "NUNTIA_DEFAULT_AGENT=codex", "--", "node", mcpEntryPath],
      { stdio: "inherit", windowsHide: true },
    );
  } catch (err) {
    throw new UserError(
      `\`codex mcp add nuntia\` failed (${err?.message ?? err}). ` +
        `dist and skill were already copied under ${codexHome}; hooks.json and AGENTS.md were not touched. ` +
        "Fix the problem above and run the install again (it is safe to repeat).",
    );
  }

  // 5. Idempotently merge Nuntia lifecycle hooks into ~/.codex/hooks.json
  fs.writeFileSync(hooksJsonPath, newHooksText, "utf8");

  // 6. Idempotently upsert Nuntia rules block into ~/.codex/AGENTS.md
  fs.writeFileSync(agentsMdPath, md.text, "utf8");

  writeManifest(manifestPath, { version: 1, files, dirsCreated: [...dirsCreated] });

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

}

await runMain(main);
