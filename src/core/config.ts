import fs from "node:fs";
import path from "node:path";
import { getNuntiaHome } from "./paths.js";

/**
 * Nuntia 本机配置：`<NUNTIA_HOME>/config.json`（默认 `~/.nuntia/config.json`）。
 * 文件不存在或读不了时用默认值。每次调用都重新读，改了配置不用重启进程。
 *
 * {
 *   "spawn": {
 *     "allow_elevated_permission_modes": true,   // 是否允许 nuntia_spawn 以 bypassPermissions / auto 模式开 Claude 会话（不写时默认 false）
 *     "workspace_roots": ["D:\\", "E:\\"]          // spawn 时允许的工作目录根；另外已登记的项目目录总是允许
 *   }
 * }
 */
export interface NuntiaConfig {
  spawn: {
    allow_elevated_permission_modes: boolean;
    workspace_roots: string[];
  };
}

export const DEFAULT_NUNTIA_CONFIG: NuntiaConfig = {
  spawn: {
    // 代码默认关（fail-closed），需要的机器在 config.json 里显式打开。
    // 用户 2026-11-25 定：本机保持开启（~/.nuntia/config.json 里写 true），每次使用记审计日志。
    allow_elevated_permission_modes: false,
    // 没有配置时只允许已登记的项目目录
    workspace_roots: [],
  },
};

export function getNuntiaConfigPath(): string {
  return path.join(getNuntiaHome(), "config.json");
}

export function loadNuntiaConfig(): NuntiaConfig {
  const cfg: NuntiaConfig = {
    spawn: { ...DEFAULT_NUNTIA_CONFIG.spawn, workspace_roots: [...DEFAULT_NUNTIA_CONFIG.spawn.workspace_roots] },
  };
  const configPath = getNuntiaConfigPath();
  if (!fs.existsSync(configPath)) return cfg;
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(configPath, "utf8"));
  } catch {
    // 文件在但写坏了：提权开关按“关”处理，免得用户关掉后因为一个逗号又悄悄变回打开
    cfg.spawn.allow_elevated_permission_modes = false;
    return cfg;
  }
  const spawn = (raw as { spawn?: Record<string, unknown> } | null)?.spawn;
  if (spawn && typeof spawn === "object") {
    if (typeof spawn.allow_elevated_permission_modes === "boolean") {
      cfg.spawn.allow_elevated_permission_modes = spawn.allow_elevated_permission_modes;
    }
    if (Array.isArray(spawn.workspace_roots)) {
      cfg.spawn.workspace_roots = spawn.workspace_roots.filter(
        (r): r is string => typeof r === "string" && r.trim().length > 0,
      );
    }
  }
  return cfg;
}

/** 解析成真实路径（跟随 junction / 符号链接），失败时退回 path.resolve。 */
function realPath(p: string): string {
  try {
    return fs.realpathSync.native(path.resolve(p));
  } catch {
    return path.resolve(p);
  }
}

/** child 是否就是 parent 或在它下面。Windows 上不区分大小写。 */
export function isPathWithin(child: string, parent: string): boolean {
  const norm = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
  const rel = path.relative(norm(realPath(parent)), norm(realPath(child)));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * spawn 的工作目录检查：必须在配置的根目录下，或者在已登记的项目目录下。
 * 不满足就抛错并说明怎么放行。knownProjectDirs 要在把新目录登记成项目之前取，否则等于自己给自己放行。
 */
export function assertSpawnWorkspaceAllowed(
  workspace: string,
  knownProjectDirs: Array<string | null | undefined>,
  config: NuntiaConfig = loadNuntiaConfig(),
): void {
  const roots = config.spawn.workspace_roots;
  if (roots.some((r) => isPathWithin(workspace, r))) return;
  if (knownProjectDirs.some((d) => d && isPathWithin(workspace, d))) return;
  throw new Error(
    `Spawn workspace "${workspace}" is outside the allowed locations. Allowed: known project directories, or the roots listed in spawn.workspace_roots of ${getNuntiaConfigPath()} (currently: ${roots.length > 0 ? roots.join(", ") : "none"}).`,
  );
}
