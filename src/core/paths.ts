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

/**
 * 创建仅所有者可访问的目录（POSIX 下 0o700；Windows 的 mode 参数无效，靠用户目录自身 ACL）。
 * mkdir 的 mode 受 umask 影响且不改已存在的目录，非 Windows 上再显式 chmodSync 收紧。
 */
export function ensurePrivateDir(dir: string): string {
  fs.mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(dir, PRIVATE_DIR_MODE);
    } catch {
      // 不是自己的目录或文件系统不支持：不影响使用
    }
  }
  return dir;
}

export function ensureNuntiaDirs(): {
  homeDir: string;
  dbPath: string;
  blobsDir: string;
} {
  const homeDir = getNuntiaHome();
  const dbPath = getNuntiaDbPath();
  const blobsDir = getNuntiaBlobsDir();
  ensurePrivateDir(homeDir);
  fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: PRIVATE_DIR_MODE });
  ensurePrivateDir(blobsDir);
  return { homeDir, dbPath, blobsDir };
}

/** 目录权限：仅所有者（0o700）。 */
export const PRIVATE_DIR_MODE = 0o700;
/** 日志等私有文件权限：仅所有者读写（0o600）。 */
export const PRIVATE_FILE_MODE = 0o600;

/**
 * 沿 PATH 解析可执行文件的绝对路径。
 * - 只接受绝对路径的 PATH 项（空项、"."、相对路径一律跳过），
 *   所以不会因为当前目录里放了同名文件而选中它；
 * - Windows 上按 PATHEXT 依次尝试（name 自带可执行扩展名时只试它自己）；
 * - 找不到返回 null，调用方不能退回裸命令名。
 */
export function resolveExecutableOnPath(
  name: string,
  options?: {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    existsSync?: (p: string) => boolean;
  },
): string | null {
  const platform = options?.platform ?? process.platform;
  const env = options?.env ?? process.env;
  const existsSync = options?.existsSync ?? fs.existsSync;
  const isWin = platform === "win32";
  const pathApi = isWin ? path.win32 : path.posix;

  if (!name || /[\\/]/.test(name)) return null;

  let pathVar: string | undefined;
  if (isWin) {
    const key = Object.keys(env).find((k) => k.toLowerCase() === "path");
    pathVar = key ? env[key] : undefined;
  } else {
    pathVar = env.PATH;
  }
  if (!pathVar || pathVar.trim().length === 0) return null;

  let names = [name];
  if (isWin) {
    const pathextKey = Object.keys(env).find((k) => k.toLowerCase() === "pathext");
    const exts = (pathextKey ? env[pathextKey] : undefined)
      ?.split(";")
      .map((e) => e.trim().toLowerCase())
      .filter((e) => e.startsWith("."));
    const extList = exts && exts.length > 0 ? exts : [".com", ".exe", ".bat", ".cmd"];
    const hasExt = extList.some((e) => name.toLowerCase().endsWith(e));
    // 无扩展名的裸文件 Windows 不会当可执行文件跑，所以只试带扩展名的
    names = hasExt ? [name] : extList.map((e) => name + e);
  }

  for (const rawDir of pathVar.split(isWin ? ";" : ":")) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, "$1");
    if (!dir || !pathApi.isAbsolute(dir)) continue;
    for (const n of names) {
      const candidate = pathApi.join(dir, n);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

/** 在 Windows 上返回 cmd.exe 的绝对路径（不用裸名，避免被当前目录里的 cmd.exe 抢先）。 */
export function resolveCmdExe(env: NodeJS.ProcessEnv = process.env): string {
  const comspec = env.ComSpec ?? env.COMSPEC;
  if (comspec && path.win32.isAbsolute(comspec)) return comspec;
  const root = env.SystemRoot ?? env.SYSTEMROOT ?? "C:\\Windows";
  return path.win32.join(root, "System32", "cmd.exe");
}

/**
 * L3：UNC、网络或设备路径（`\\host\share`、`//host/share`、`\\?\UNC\...`、`\\.\...`）。
 * 对这类路径做 existsSync / realpath / stat，Windows 会向远程主机发起 SMB 连接，可能泄露 NTLM 凭据。
 * 调用方传来的路径，在碰文件系统之前都要先用它挡掉。`\\?\C:\x` 这种本地扩展路径不算。
 */
export function isRemoteOrDevicePath(p: string | null | undefined): boolean {
  if (!p) return false;
  const s = p.trim();
  if (/^[\\/]{2}\?[\\/][A-Za-z]:/.test(s)) return false;
  return /^[\\/]{2}/.test(s);
}

/** 不是本地路径就抛错（见 isRemoteOrDevicePath）。必须在任何文件系统访问之前调用。 */
export function assertLocalPath(p: string, label: string): void {
  if (isRemoteOrDevicePath(p)) {
    throw new Error(`${label} "${p}" is a UNC, network or device path; only local paths are allowed.`);
  }
}

/** 拉起外部程序时的兜底工作目录：用户主目录，而不是当前进程所在的（可能是别人放过文件的）目录。 */
export function safeChildCwd(preferred?: string | null): string {
  if (preferred && path.isAbsolute(preferred) && !isRemoteOrDevicePath(preferred)) {
    try {
      if (fs.statSync(preferred).isDirectory()) return preferred;
    } catch {
      // fall through
    }
  }
  return os.homedir();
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
  // Windows：可执行文件搜索不再包含当前目录（防二进制植入）
  env.NoDefaultCurrentDirectoryInExePath = "1";
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
  }
  return env;
}
