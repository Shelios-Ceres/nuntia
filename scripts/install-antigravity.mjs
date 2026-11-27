import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureFirstRunConfig } from "./lib/first-run-config.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, "..");

const distDir = path.join(repoRoot, "dist");
const templateDir = path.join(repoRoot, "plugins", "antigravity");
const geminiHome = process.env.NUNTIA_GEMINI_HOME?.trim()
  ? path.resolve(process.env.NUNTIA_GEMINI_HOME.trim())
  : path.join(os.homedir(), ".gemini");
const targetPluginDir = path.join(geminiHome, "config", "plugins", "nuntia");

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

if (!fs.existsSync(path.join(distDir, "mcp-server.mjs"))) {
  console.error("Build artifacts not found in dist/. Run `npm run build` first.");
  process.exit(1);
}

fs.mkdirSync(targetPluginDir, { recursive: true });
copyDirRecursive(templateDir, targetPluginDir);

const targetDistDir = path.join(targetPluginDir, "dist");
if (fs.existsSync(targetDistDir)) {
  fs.rmSync(targetDistDir, { recursive: true, force: true });
}
copyDirRecursive(distDir, targetDistDir);

// Patch mcp_config.json with absolute path to installed mcp-server.mjs (forward slashes for cross-platform safety)
const mcpEntryPath = path
  .join(targetDistDir, "mcp-server.mjs")
  .replace(/\\/g, "/");
const mcpConfigPath = path.join(targetPluginDir, "mcp_config.json");
const mcpConfigObj = JSON.parse(fs.readFileSync(mcpConfigPath, "utf8"));
if (mcpConfigObj?.mcpServers?.relay) {
  mcpConfigObj.mcpServers.relay.args = [mcpEntryPath];
}
fs.writeFileSync(mcpConfigPath, `${JSON.stringify(mcpConfigObj, null, 2)}\n`, "utf8");

// Patch hooks.json to use absolute path to installed hook-runner.mjs for maximum reliability
const hookEntryPath = path
  .join(targetDistDir, "hook-runner.mjs")
  .replace(/\\/g, "/");
const hooksConfigPath = path.join(targetPluginDir, "hooks.json");
const hooksConfig = {
  "nuntia-relay": {
    SessionStart: [
      {
        type: "command",
        command: `node "${hookEntryPath}" session-start`,
        timeout: 10,
      },
    ],
    PreInvocation: [
      {
        type: "command",
        command: `node "${hookEntryPath}" pre-invocation`,
        timeout: 10,
      },
    ],
    Stop: [
      {
        type: "command",
        command: `node "${hookEntryPath}" stop`,
        timeout: 10,
      },
    ],
    PostToolUse: [
      {
        matcher: ".*mcp.*|.*nuntia.*",
        hooks: [
          {
            type: "command",
            command: `node "${hookEntryPath}" post-tool-use`,
            timeout: 15,
          },
        ],
      },
    ],
  },
};
fs.writeFileSync(hooksConfigPath, `${JSON.stringify(hooksConfig, null, 2)}\n`, "utf8");

// Patch sidecars/nuntia-dispatcher/sidecar.json with absolute path to installed cli.mjs
const cliEntryPath = path
  .join(targetDistDir, "cli.mjs")
  .replace(/\\/g, "/");
const sidecarConfigPath = path.join(
  targetPluginDir,
  "sidecars",
  "nuntia-dispatcher",
  "sidecar.json",
);
if (fs.existsSync(sidecarConfigPath)) {
  const sidecarObj = JSON.parse(fs.readFileSync(sidecarConfigPath, "utf8"));
  if (Array.isArray(sidecarObj.args) && sidecarObj.args.length > 0) {
    sidecarObj.args[0] = cliEntryPath;
  }
  fs.writeFileSync(sidecarConfigPath, `${JSON.stringify(sidecarObj, null, 2)}\n`, "utf8");
}

console.log(`Installed Nuntia Antigravity plugin to: ${targetPluginDir}`);
console.log(`  MCP entry    : ${mcpEntryPath}`);
console.log(`  Hook entry   : ${hookEntryPath}`);
console.log(`  Sidecar entry: ${cliEntryPath}`);

await ensureFirstRunConfig();
