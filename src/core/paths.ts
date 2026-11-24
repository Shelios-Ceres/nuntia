import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function getNuntiaHome(): string {
  const override = process.env.NUNTIA_HOME?.trim();
  if (override) {
    return path.resolve(override);
  }
  return path.join(os.homedir(), ".nuntia");
}

export function getNuntiaDbPath(): string {
  const override = process.env.NUNTIA_DB_PATH?.trim();
  if (override) {
    return path.resolve(override);
  }
  return path.join(getNuntiaHome(), "nuntia.db");
}

export function getNuntiaBlobsDir(): string {
  return path.join(getNuntiaHome(), "blobs");
}

export function ensureNuntiaDirs(): {
  homeDir: string;
  dbPath: string;
  blobsDir: string;
} {
  const homeDir = getNuntiaHome();
  const dbPath = getNuntiaDbPath();
  const blobsDir = getNuntiaBlobsDir();
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  fs.mkdirSync(blobsDir, { recursive: true });
  return { homeDir, dbPath, blobsDir };
}

/**
 * Returns a clean child-process environment copy with `ELECTRON_RUN_AS_NODE`
 * stripped so spawning external binaries from inside `agy-node` never forces
 * downstream Electron apps into headless Node mode.
 */
export function buildCleanChildEnv(
  extra?: Record<string, string | undefined>,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  delete env.ELECTRON_RUN_AS_NODE;
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
  }
  return env;
}
