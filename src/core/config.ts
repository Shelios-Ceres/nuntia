import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getNuntiaHome, isRemoteOrDevicePath } from "./paths.js";

/**
 * Nuntia 本机配置：`<NUNTIA_HOME>/config.json`（默认 `~/.nuntia/config.json`）。
 * 文件不存在或读不了时用默认值。每次调用都重新读，改了配置不用重启进程。
 *
 * {
 *   "spawn": {
 *     "allow_elevated_permission_modes": true,   // 是否允许 nuntia_spawn 以 bypassPermissions / auto 模式开 Claude 会话（不写时默认 false）
 *     "workspace_roots": ["D:\\", "E:\\"]          // spawn 时允许的工作目录根；另外已登记的项目目录总是允许
 *   },
 *   "delivery": {
 *     "allow_headless_resume": true               // 是否允许 wake 消息恢复（无人值守运行）已退出的 Claude 会话 / Codex 线程（不写时默认 false）
 *   }
 * }
 *
 * 不受配置影响的硬规则：spawn 永远拒绝家目录本身及其上级、盘符根目录，
 * 以及 NUNTIA_HOME / Claude 配置目录 / CODEX_HOME / ~/.gemini / T3CODE_HOME 及其子目录和上级目录。
 */
export interface NuntiaConfig {
  spawn: {
    allow_elevated_permission_modes: boolean;
    workspace_roots: string[];
  };
  delivery: {
    /** 允许 push 恢复已退出的会话（claude -p --resume / codex exec resume）。默认 false。 */
    allow_headless_resume: boolean;
  };
}

export const DEFAULT_NUNTIA_CONFIG: NuntiaConfig = {
  spawn: {
    // 代码默认关闭（fail-closed），需要的机器在 config.json 里显式打开（写 true），每次使用记审计日志。
    allow_elevated_permission_modes: false,
    // 没有配置时只允许已登记的项目目录
    workspace_roots: [],
  },
  delivery: {
    // 恢复已退出的会话等于无人值守运行一个 agent，默认关；需要的机器在 config.json 里显式打开，每次恢复都记审计日志。
    allow_headless_resume: false,
  },
};

export function getNuntiaConfigPath(): string {
  return path.join(getNuntiaHome(), "config.json");
}

export function loadNuntiaConfig(): NuntiaConfig {
  const cfg: NuntiaConfig = {
    spawn: { ...DEFAULT_NUNTIA_CONFIG.spawn, workspace_roots: [...DEFAULT_NUNTIA_CONFIG.spawn.workspace_roots] },
    delivery: { ...DEFAULT_NUNTIA_CONFIG.delivery },
  };
  const configPath = getNuntiaConfigPath();
  if (!fs.existsSync(configPath)) return cfg;
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(configPath, "utf8"));
  } catch {
    // 文件在但写坏了：开关一律按“关”处理，免得用户关掉后因为一个逗号又悄悄变回打开
    cfg.spawn.allow_elevated_permission_modes = false;
    cfg.delivery.allow_headless_resume = false;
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
  const delivery = (raw as { delivery?: Record<string, unknown> } | null)?.delivery;
  if (delivery && typeof delivery === "object" && typeof delivery.allow_headless_resume === "boolean") {
    cfg.delivery.allow_headless_resume = delivery.allow_headless_resume;
  }
  return cfg;
}

/** 去掉 Windows 的扩展路径前缀（`\\?\C:\x` -> `C:\x`，`\\?\UNC\h\s` -> `\\h\s`）。 */
function stripExtendedPrefix(p: string): string {
  if (process.platform !== "win32") return p;
  if (/^\\\\\?\\UNC\\/i.test(p)) return "\\\\" + p.slice(8);
  if (/^\\\\\?\\/.test(p)) return p.slice(4);
  return p;
}

/**
 * 解析成真实路径（跟随 junction / 符号链接）。路径不存在时，解析最近的已存在上级再接回剩下的部分，
 * 这样 junction 下面还没创建的子目录也不能借道绕过。
 */
function realPath(p: string): string {
  const resolved = path.resolve(stripExtendedPrefix(p));
  // L3：远程/设备路径不碰文件系统，免得发起 SMB 连接
  if (isRemoteOrDevicePath(stripExtendedPrefix(p))) return resolved;
  const rest: string[] = [];
  let cur = resolved;
  for (;;) {
    try {
      const real = stripExtendedPrefix(fs.realpathSync.native(cur));
      return rest.length > 0 ? path.join(real, ...rest.reverse()) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return resolved;
      rest.push(path.basename(cur));
      cur = parent;
    }
  }
}

/** child 是否就是 parent 或在它下面。Windows 上不区分大小写。 */
export function isPathWithin(child: string, parent: string): boolean {
  const norm = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
  const rel = path.relative(norm(realPath(parent)), norm(realPath(child)));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * 需要保护的目录：每次调用现算（环境变量、家目录可能变）。不 import adapters，免得成环。
 * 环境变量指定的位置和默认位置都保护（取并集）：宿主拉起 MCP 进程时传的环境变量不一定和你的 shell 一样，
 * 只看一边的话，另一组目录就没被保护。
 */
function protectedSpawnDirs(): {
  home: string;
  subtreeDirs: Array<{ dir: string; label: string }>;
  autorunDirs: Array<{ dir: string; label: string }>;
} {
  const home = os.homedir();
  const env = process.env;
  /** 默认位置 + 环境变量指定的位置（不同时才多一项）。 */
  const both = (v: string | undefined, fallback: string): string[] => {
    const fromEnv = v?.trim() ? path.resolve(v.trim()) : null;
    if (!fromEnv) return [fallback];
    // 只在不区分大小写的系统上忽略大小写；Linux 上 ~/.Claude 和 ~/.claude 是两个目录，都要保护
    const caseInsensitive = process.platform === "win32" || process.platform === "darwin";
    const same = caseInsensitive ? fromEnv.toLowerCase() === fallback.toLowerCase() : fromEnv === fallback;
    return same ? [fallback] : [fallback, fromEnv];
  };
  const tag = (dirs: string[], label: string) => dirs.map((dir) => ({ dir, label }));
  const appDataDirs = both(env.APPDATA, path.join(home, "AppData", "Roaming"));
  return {
    home,
    subtreeDirs: [
      ...tag(both(env.NUNTIA_HOME, path.join(home, ".nuntia")), "NUNTIA_HOME"),
      ...tag([getNuntiaHome()], "NUNTIA_HOME"),
      ...tag(both(env.CLAUDE_CONFIG_DIR, path.join(home, ".claude")), "the Claude config directory (CLAUDE_CONFIG_DIR / ~/.claude)"),
      ...tag(both(env.CODEX_HOME, path.join(home, ".codex")), "CODEX_HOME (~/.codex)"),
      ...tag(both(env.NUNTIA_GEMINI_HOME, path.join(home, ".gemini")), "the Gemini home (NUNTIA_GEMINI_HOME / ~/.gemini)"),
      ...tag(both(env.T3CODE_HOME, path.join(home, ".t3")), "T3CODE_HOME (~/.t3)"),
    ],
    // 写进去的文件会被自动执行或当成凭据用的目录：只拒绝它们本身和子目录（不拒上级，
    // 否则 ~/Documents、~/AppData 下的普通项目也会被拒）。
    autorunDirs: [
      ...appDataDirs.flatMap((a) => [
        { dir: path.join(a, "Microsoft", "Windows", "Start Menu", "Programs", "Startup"), label: "the Windows Startup folder" },
        { dir: path.join(a, "Claude"), label: "the Claude Desktop config directory" },
      ]),
      { dir: path.join(home, "Library", "Application Support", "Claude"), label: "the Claude Desktop config directory (macOS)" },
      { dir: path.join(home, ".config", "Claude"), label: "the Claude Desktop config directory (Linux)" },
      { dir: path.join(home, "Documents", "PowerShell"), label: "the PowerShell profile directory" },
      { dir: path.join(home, "OneDrive", "Documents", "PowerShell"), label: "the PowerShell profile directory (OneDrive)" },
      { dir: path.join(home, "OneDrive", "Documents", "WindowsPowerShell"), label: "the Windows PowerShell profile directory (OneDrive)" },
      { dir: path.join(home, "Documents", "WindowsPowerShell"), label: "the Windows PowerShell profile directory" },
      { dir: path.join(home, ".ssh"), label: "~/.ssh" },
      { dir: path.join(home, ".config", "autostart"), label: "the XDG autostart directory" },
      { dir: path.join(home, "Library", "LaunchAgents"), label: "~/Library/LaunchAgents" },
    ],
  };
}

/**
 * spawn 工作目录的无条件拒绝清单（不看已知项目，也不看 workspace_roots）：
 * 家目录本身及其上级、盘符根目录、NUNTIA_HOME / Claude 配置目录 / CODEX_HOME / ~/.gemini / T3CODE_HOME
 * 及其子目录和上级目录。命中就抛错并说明是哪条规则。
 */
export function assertSpawnWorkspaceNotProtected(workspace: string): void {
  const refuse = (rule: string): never => {
    throw new Error(
      `Spawn workspace "${workspace}" is refused: ${rule}. This rule always applies, regardless of known projects or spawn.workspace_roots.`,
    );
  };
  if (isRemoteOrDevicePath(stripExtendedPrefix(workspace))) refuse("it is a UNC, network or device path");
  const real = realPath(workspace);
  if (path.parse(real).root === real) refuse("it is a filesystem/drive root");
  const { home, subtreeDirs, autorunDirs } = protectedSpawnDirs();
  if (isPathWithin(home, real)) {
    refuse(isPathWithin(real, home) ? "it is the home directory" : `it is a parent directory of the home directory (${home})`);
  }
  for (const { dir, label } of subtreeDirs) {
    if (isPathWithin(real, dir)) refuse(`it is ${label} (${dir}) or inside it`);
    if (isPathWithin(dir, real)) refuse(`it is a parent directory of ${label} (${dir})`);
  }
  for (const { dir, label } of autorunDirs) {
    if (isPathWithin(real, dir)) refuse(`it is ${label} (${dir}) or inside it`);
  }
}

/**
 * 恢复已退出会话（headless resume）前检查它的工作目录：不存在、是远程路径、或者落在受保护目录里，
 * 都返回原因（调用方按推迟处理，不退回家目录）；没问题返回 null。
 */
export function resumeWorkspaceProblem(dir: string | null | undefined): string | null {
  if (!dir) return "会话没有登记工作目录";
  if (isRemoteOrDevicePath(stripExtendedPrefix(dir))) return `工作目录 "${dir}" 是 UNC、网络或设备路径`;
  try {
    if (!fs.statSync(dir).isDirectory()) return `工作目录 "${dir}" 不是目录`;
  } catch {
    return `工作目录 "${dir}" 不存在`;
  }
  try {
    assertSpawnWorkspaceNotProtected(dir);
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  return null;
}

/**
 * 已知项目能放行哪些目录：一般项目放行它本身和所有子目录。
 * 但项目目录是家目录、家目录的上级或盘符根目录时（在这些地方开过一次会话就会被登记成项目），
 * 只放行这个目录本身，不放行子目录；否则整棵家目录树或整个盘都会被放行。
 */
function knownProjectAllows(workspace: string, projectDir: string): boolean {
  if (!isPathWithin(workspace, projectDir)) return false;
  const real = realPath(projectDir);
  const broad = path.parse(real).root === real || isPathWithin(os.homedir(), real);
  return broad ? isPathWithin(projectDir, workspace) : true;
}

/**
 * spawn 的工作目录检查：先过无条件拒绝清单，再要求在配置的根目录下，或者在已登记的项目目录下。
 * 不满足就抛错并说明怎么放行。knownProjectDirs 要在把新目录登记成项目之前取，否则等于自己给自己放行。
 */
export function assertSpawnWorkspaceAllowed(
  workspace: string,
  knownProjectDirs: Array<string | null | undefined>,
  config: NuntiaConfig = loadNuntiaConfig(),
): void {
  assertSpawnWorkspaceNotProtected(workspace);
  const roots = config.spawn.workspace_roots;
  if (roots.some((r) => isPathWithin(workspace, r))) return;
  if (knownProjectDirs.some((d) => d && knownProjectAllows(workspace, d))) return;
  throw new Error(
    `Spawn workspace "${workspace}" is outside the allowed locations. Allowed: known project directories, or the roots listed in spawn.workspace_roots of ${getNuntiaConfigPath()} (currently: ${roots.length > 0 ? roots.join(", ") : "none"}).`,
  );
}
