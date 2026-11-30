import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureFirstRunConfig } from "./lib/first-run-config.mjs";
import {
  UserError,
  checkPluginDir,
  lstatSafe,
  readManifest,
  rmdirIfEmpty,
  runMain,
  writeManifest,
} from "./lib/install-common.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, "..");

const distDir = path.join(repoRoot, "dist");
const templateDir = path.join(repoRoot, "plugins", "antigravity");
const geminiHome = process.env.NUNTIA_GEMINI_HOME?.trim()
  ? path.resolve(process.env.NUNTIA_GEMINI_HOME.trim())
  : path.join(os.homedir(), ".gemini");
const pluginsDir = path.join(geminiHome, "config", "plugins");
const targetPluginDir = path.join(pluginsDir, "nuntia");
const manifestPath = path.join(targetPluginDir, ".nuntia-install.json");

// 复制目录，返回复制出去的文件（相对 dst 根目录的路径，用 / 分隔）
function copyDirRecursive(src, dst, rel = "", out = []) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (!entry.isDirectory() && entry.name.endsWith(".zip")) continue;
    const srcPath = path.join(src, entry.name);
    const dstPath = path.join(dst, entry.name);
    const relPath = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, dstPath, relPath, out);
    } else {
      fs.copyFileSync(srcPath, dstPath);
      out.push(relPath);
    }
  }
  return out;
}

function listFiles(dir, rel = "", out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() && entry.name.endsWith(".zip")) continue;
    const relPath = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) listFiles(path.join(dir, entry.name), relPath, out);
    else out.push(relPath);
  }
  return out;
}

// 只接受留在插件目录里面的相对路径
function safeRel(rel) {
  if (typeof rel !== "string" || rel.length === 0) return null;
  const full = path.resolve(targetPluginDir, rel);
  return full.startsWith(targetPluginDir + path.sep) ? full : null;
}

async function main() {
  if (!fs.existsSync(path.join(distDir, "mcp-server.mjs"))) {
    throw new UserError("Build artifacts not found in dist/. Run `npm run build` first.");
  }

  // ---- 阶段一：只读检查。出错就此退出，什么都没改。
  const problem = checkPluginDir(targetPluginDir);
  if (problem) {
    throw new UserError(`Refusing to install: ${problem} Nothing was changed.`);
  }

  const targetDistDir = path.join(targetPluginDir, "dist");
  const mcpEntryPath = path.join(targetDistDir, "mcp-server.mjs").replace(/\\/g, "/");
  const hookEntryPath = path.join(targetDistDir, "hook-runner.mjs").replace(/\\/g, "/");
  const cliEntryPath = path.join(targetDistDir, "cli.mjs").replace(/\\/g, "/");

  // 模板里要打补丁的 JSON：先在内存里解析、改好，写之前就能发现模板有问题
  const mcpConfigObj = JSON.parse(fs.readFileSync(path.join(templateDir, "mcp_config.json"), "utf8"));
  if (mcpConfigObj?.mcpServers?.relay) {
    mcpConfigObj.mcpServers.relay.args = [mcpEntryPath];
  }
  const sidecarTemplatePath = path.join(templateDir, "sidecars", "nuntia-dispatcher", "sidecar.json");
  let sidecarObj = null;
  if (fs.existsSync(sidecarTemplatePath)) {
    sidecarObj = JSON.parse(fs.readFileSync(sidecarTemplatePath, "utf8"));
    if (Array.isArray(sidecarObj.args) && sidecarObj.args.length > 0) {
      sidecarObj.args[0] = cliEntryPath;
    }
  }
  const hooksConfig = {
    "nuntia-relay": {
      SessionStart: [
        { type: "command", command: `node "${hookEntryPath}" session-start`, timeout: 10 },
      ],
      PreInvocation: [
        { type: "command", command: `node "${hookEntryPath}" pre-invocation`, timeout: 10 },
      ],
      Stop: [{ type: "command", command: `node "${hookEntryPath}" stop`, timeout: 10 }],
      PostToolUse: [
        {
          matcher: ".*mcp.*|.*nuntia.*",
          hooks: [
            { type: "command", command: `node "${hookEntryPath}" post-tool-use`, timeout: 15 },
          ],
        },
      ],
    },
  };

  const old = readManifest(manifestPath);
  const dirsCreated = new Set(Array.isArray(old?.dirsCreated) ? old.dirsCreated : []);
  if (!lstatSafe(pluginsDir)) dirsCreated.add(pluginsDir);

  // ---- 阶段二：写。
  // 升级：先清掉安装器管理的文件（dist、当前模板里有的、上一次安装记录里的），再整体复制；
  // 用户自己加进来的文件不动。
  if (lstatSafe(targetPluginDir)) {
    const managed = new Set([...listFiles(templateDir)]);
    if (Array.isArray(old?.files)) for (const f of old.files) managed.add(f);
    const touchedDirs = new Set();
    for (const rel of managed) {
      const full = safeRel(rel);
      if (!full) continue;
      const st = lstatSafe(full);
      if (st?.isFile()) {
        fs.rmSync(full, { force: true });
        touchedDirs.add(path.dirname(full));
      }
    }
    fs.rmSync(targetDistDir, { recursive: true, force: true });
    // 清理因此变空的子目录（目录名长的先处理）
    for (const dir of [...touchedDirs].sort((a, b) => b.length - a.length)) {
      let d = dir;
      while (d.startsWith(targetPluginDir + path.sep) && rmdirIfEmpty(d)) d = path.dirname(d);
    }
  }

  fs.mkdirSync(targetPluginDir, { recursive: true });
  const installed = copyDirRecursive(templateDir, targetPluginDir);
  const distFiles = copyDirRecursive(distDir, targetDistDir, "dist");

  // Patch mcp_config.json with absolute path to installed mcp-server.mjs (forward slashes for cross-platform safety)
  fs.writeFileSync(
    path.join(targetPluginDir, "mcp_config.json"),
    `${JSON.stringify(mcpConfigObj, null, 2)}\n`,
    "utf8",
  );

  // Patch hooks.json to use absolute path to installed hook-runner.mjs for maximum reliability
  fs.writeFileSync(
    path.join(targetPluginDir, "hooks.json"),
    `${JSON.stringify(hooksConfig, null, 2)}\n`,
    "utf8",
  );

  // Patch sidecars/nuntia-dispatcher/sidecar.json with absolute path to installed cli.mjs
  if (sidecarObj) {
    fs.writeFileSync(
      path.join(targetPluginDir, "sidecars", "nuntia-dispatcher", "sidecar.json"),
      `${JSON.stringify(sidecarObj, null, 2)}\n`,
      "utf8",
    );
  }

  writeManifest(manifestPath, {
    version: 1,
    files: [...installed, ...distFiles],
    dirsCreated: [...dirsCreated],
  });

  console.log(`Installed Nuntia Antigravity plugin to: ${targetPluginDir}`);
  console.log(`  MCP entry    : ${mcpEntryPath}`);
  console.log(`  Hook entry   : ${hookEntryPath}`);
  console.log(`  Sidecar entry: ${cliEntryPath}`);

  await ensureFirstRunConfig();
}

await runMain(main);
