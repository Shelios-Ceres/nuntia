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
const t3Home = process.env.T3CODE_HOME?.trim()
  ? path.resolve(process.env.T3CODE_HOME.trim())
  : path.join(os.homedir(), ".t3");

const agyProvidersRoot = path.join(t3Home, "userdata", "providers", "antigravity");

function copyDirRecursive(src, dst, skipNames = new Set()) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (skipNames.has(entry.name)) continue;
    const srcPath = path.join(src, entry.name);
    const dstPath = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, dstPath, skipNames);
    } else {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

if (!fs.existsSync(path.join(distDir, "mcp-server.mjs"))) {
  console.error("Build artifacts not found in dist/. Run `npm run build` first.");
  process.exit(1);
}

if (!fs.existsSync(agyProvidersRoot)) {
  console.log(
    `No T3 Code isolated Antigravity provider profiles found under: ${agyProvidersRoot}`,
  );
  process.exit(0);
}

const forceInstall = process.argv.includes("--force");

const profileEntries = fs
  .readdirSync(agyProvidersRoot, { withFileTypes: true })
  .filter((e) => e.isDirectory())
  .map((e) => ({
    profileDir: path.join(agyProvidersRoot, e.name),
    cfgDir: path.join(agyProvidersRoot, e.name, "config"),
  }))
  .filter((entry) => fs.existsSync(entry.cfgDir));

if (profileEntries.length === 0) {
  console.log(
    `No T3 Code Antigravity config/ directories found under: ${agyProvidersRoot}`,
  );
  process.exit(0);
}

function isSymlinkSafe(targetPath) {
  try {
    return fs.lstatSync(targetPath).isSymbolicLink();
  } catch {
    return false;
  }
}

for (const { profileDir, cfgDir } of profileEntries) {
  const panelManifestPath = path.join(profileDir, ".t3-extensions-manifest.json");
  const pluginsDir = path.join(cfgDir, "plugins");
  const targetPluginDir = path.join(pluginsDir, "nuntia");

  if (!forceInstall && fs.existsSync(panelManifestPath)) {
    console.log(
      `Skipping T3 Code Antigravity profile (${path.basename(profileDir).slice(0, 12)}): managed by T3 Code native Plugins & Extensions Panel (.t3-extensions-manifest.json detected).`,
    );
    continue;
  }

  if (isSymlinkSafe(pluginsDir) || isSymlinkSafe(targetPluginDir)) {
    console.log(
      `Skipping T3 Code Antigravity profile (${path.basename(profileDir).slice(0, 12)}): plugins directory is a symlink/junction (managed externally; refusing to write through link).`,
    );
    continue;
  }

  fs.mkdirSync(targetPluginDir, { recursive: true });

  // Copy Antigravity plugin template EXCEPT sidecars/ (avoid running a duplicate
  // Antigravity sidecar inside T3 Code's isolated provider profile)
  copyDirRecursive(templateDir, targetPluginDir, new Set(["sidecars"]));

  const targetDistDir = path.join(targetPluginDir, "dist");
  if (fs.existsSync(targetDistDir)) {
    fs.rmSync(targetDistDir, { recursive: true, force: true });
  }
  copyDirRecursive(distDir, targetDistDir);

  const mcpEntryPath = path
    .join(targetDistDir, "mcp-server.mjs")
    .replace(/\\/g, "/");
  const mcpConfigPath = path.join(targetPluginDir, "mcp_config.json");
  const mcpConfigObj = JSON.parse(fs.readFileSync(mcpConfigPath, "utf8"));
  if (mcpConfigObj?.mcpServers?.relay) {
    mcpConfigObj.mcpServers.relay.args = [mcpEntryPath];
  }
  fs.writeFileSync(
    mcpConfigPath,
    `${JSON.stringify(mcpConfigObj, null, 2)}\n`,
    "utf8",
  );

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
    },
  };
  fs.writeFileSync(
    hooksConfigPath,
    `${JSON.stringify(hooksConfig, null, 2)}\n`,
    "utf8",
  );

  console.log(
    `Installed Nuntia plugin into T3 Code isolated Antigravity profile: ${targetPluginDir}`,
  );
  console.log(`  MCP entry : ${mcpEntryPath}`);
  console.log(`  Hook entry: ${hookEntryPath}`);
}

await ensureFirstRunConfig();
