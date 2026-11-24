import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const t3Home = process.env.T3CODE_HOME?.trim()
  ? path.resolve(process.env.T3CODE_HOME.trim())
  : path.join(os.homedir(), ".t3");

const agyProvidersRoot = path.join(t3Home, "userdata", "providers", "antigravity");

if (!fs.existsSync(agyProvidersRoot)) {
  console.log(`No T3 Code Antigravity provider profiles found under: ${agyProvidersRoot}`);
  process.exit(0);
}

function lstatSafe(targetPath) {
  try {
    return fs.lstatSync(targetPath);
  } catch {
    return null;
  }
}

let removedCount = 0;

for (const entry of fs.readdirSync(agyProvidersRoot, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  const profileDir = path.join(agyProvidersRoot, entry.name);
  const pluginsDir = path.join(profileDir, "config", "plugins");
  const targetPluginDir = path.join(pluginsDir, "nuntia");

  const pluginsStat = lstatSafe(pluginsDir);
  if (!pluginsStat || pluginsStat.isSymbolicLink() || !pluginsStat.isDirectory()) {
    continue;
  }

  const targetStat = lstatSafe(targetPluginDir);
  if (!targetStat) continue;

  if (targetStat.isSymbolicLink()) {
    console.log(
      `Skipping symlink/junction (managed by T3 Code panel): ${targetPluginDir}`,
    );
    continue;
  }

  if (!targetStat.isDirectory()) continue;

  // Never delete a directory managed by T3 Code's native Plugins panel (e.g. strip-sidecars view)
  const panelManifestPath = path.join(profileDir, ".t3-extensions-manifest.json");
  if (fs.existsSync(panelManifestPath)) {
    try {
      const manifest = JSON.parse(fs.readFileSync(panelManifestPath, "utf8"));
      if (manifest?.pluginViews?.nuntia) {
        console.log(
          `Skipping T3 panel-managed plugin view (${manifest.pluginViews.nuntia.kind ?? "managed"}): ${targetPluginDir}`,
        );
        continue;
      }
    } catch {
      // Fall through to symlink child safety check below
    }
  }

  // Secondary safety guard: strip-sidecars views contain junction child dirs (dist/, rules/, skills/)
  const hasLinkedChild = fs.readdirSync(targetPluginDir).some((name) => {
    const childStat = lstatSafe(path.join(targetPluginDir, name));
    return Boolean(childStat?.isSymbolicLink());
  });
  if (hasLinkedChild) {
    console.log(
      `Skipping strip-sidecars view with symlinked children: ${targetPluginDir}`,
    );
    continue;
  }

  const pluginJsonPath = path.join(targetPluginDir, "plugin.json");
  if (!fs.existsSync(pluginJsonPath)) {
    console.log(`Skipping non-plugin directory: ${targetPluginDir}`);
    continue;
  }

  try {
    const meta = JSON.parse(fs.readFileSync(pluginJsonPath, "utf8"));
    if (meta?.name !== "nuntia") {
      console.log(`Skipping unrelated plugin (${meta?.name}): ${targetPluginDir}`);
      continue;
    }
  } catch {
    console.log(`Skipping unreadable plugin.json: ${targetPluginDir}`);
    continue;
  }

  fs.rmSync(targetPluginDir, { recursive: true, force: true });
  removedCount += 1;
  console.log(`Removed legacy copied Nuntia plugin directory: ${targetPluginDir}`);

  // Clean up config/plugins if it is now completely empty so T3 panel can manage it cleanly
  const remaining = fs.readdirSync(pluginsDir);
  if (remaining.length === 0) {
    fs.rmdirSync(pluginsDir);
    console.log(`Removed empty plugins directory: ${pluginsDir}`);
  }
}

if (removedCount === 0) {
  console.log("No legacy copied Nuntia plugin directories found in T3 Code profiles.");
} else {
  console.log(
    `Done. Cleaned ${removedCount} legacy T3 Code Nuntia profile copy/copies (safe handoff to T3 Code native Plugins panel).`,
  );
}
