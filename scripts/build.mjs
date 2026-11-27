import { build } from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const outDir = path.join(rootDir, "dist");

fs.rmSync(outDir, { recursive: true, force: true });

await build({
  entryPoints: {
    "mcp-server": path.join(rootDir, "src/mcp/server.ts"),
    "hook-runner": path.join(rootDir, "src/hooks/antigravity.ts"),
    "codex-hook-runner": path.join(rootDir, "src/hooks/codex.ts"),
    "claude-hook-runner": path.join(rootDir, "src/hooks/claude.ts"),
    "cli": path.join(rootDir, "src/cli/index.ts"),
    "core": path.join(rootDir, "src/core/index.ts"),
  },
  outdir: outDir,
  bundle: true,
  splitting: true,
  format: "esm",
  platform: "node",
  target: "node24",
  outExtension: { ".js": ".mjs" },
  external: ["node:*"],
  banner: {
    js: "#!/usr/bin/env node",
  },
});

console.error("Built dist/ entries successfully.");
