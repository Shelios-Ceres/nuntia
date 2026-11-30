import fs from "node:fs";
import path from "node:path";

/**
 * 外部输入校验与 Windows 外壳脚本解析。
 *
 * 背景：Windows 上 Node 不能直接 execFile 一个 .bat/.cmd，只能经 `cmd.exe /d /c`，
 * 而 libuv 的参数转义和 cmd.exe 不一致，`&`、`"`、`%VAR%` 都能造成命令注入。
 * 所以做两件事：
 *   1. 能解析外壳脚本时，直接调用里面的 exe，不经 cmd.exe；
 *   2. 必须经 cmd.exe 时，所有拼进命令行的值都要先过严格白名单。
 */

const ID_MAX_LEN = 255;
// 首字符字母或数字（同时挡住以 - 开头被当成命令行参数的值），其余只允许 [A-Za-z0-9._:-]
const SAFE_ID_CMD_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
// 直接调 exe 时额外允许 URL 编码（%XX）
const SAFE_ID_DIRECT_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._:-]|%[0-9A-Fa-f]{2})*$/;
const SAFE_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/[\]-]{0,99}$/;

/** 给 zod 等入口用的 thread_id 规则（thread_id 会进入 cmd.exe 通知，所以不允许 %）。 */
export const SAFE_THREAD_ID_PATTERN = "^[A-Za-z0-9][A-Za-z0-9._:-]{0,254}$";
export const SAFE_THREAD_ID_RE = new RegExp(SAFE_THREAD_ID_PATTERN);

/**
 * 校验 native_id / 项目 id / thread_id 这类标识符。
 * forCmd=true：值会经过 cmd.exe，不允许 `%`；forCmd=false：直接调 exe，允许 %XX。
 * 不合格抛出带原因的 Error，不会悄悄删字符。
 */
export function assertSafeId(
  value: unknown,
  options: { forCmd: boolean; label?: string },
): string {
  const label = options.label ?? "id";
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Invalid ${label}: must be a non-empty string.`);
  }
  if (value.length > ID_MAX_LEN) {
    throw new Error(`Invalid ${label}: longer than ${ID_MAX_LEN} characters.`);
  }
  const re = options.forCmd ? SAFE_ID_CMD_RE : SAFE_ID_DIRECT_RE;
  if (!re.test(value)) {
    throw new Error(
      `Invalid ${label}: must start with a letter or digit and contain only letters, digits and "._:-"${
        options.forCmd ? "" : " (or %XX URL escapes)"
      }.`,
    );
  }
  return value;
}

/** 校验 model 名。 */
export function assertSafeModel(value: unknown, label = "model"): string {
  if (typeof value !== "string" || !SAFE_MODEL_RE.test(value)) {
    throw new Error(
      `Invalid ${label}: must match ${SAFE_MODEL_RE.source} (letters, digits and "._:/[]-", max 100 chars, starting with a letter or digit).`,
    );
  }
  return value;
}

/** 日志文件名片段：只留字母数字和 `._-`，防止路径分隔符和奇怪字符进入文件名。 */
export function sanitizeLogSegment(raw: string, maxLen = 40): string {
  const cleaned = raw
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, maxLen);
  return cleaned || "x";
}

/** 给 cmd.exe 兜底路径用：去掉 cmd 元字符和换行（和 envelope 里的 sanitizeForWindowsBatch 基本一致；那边另外去掉了作字段分隔符的 `;`）。 */
export function sanitizeForCmdArg(input: string): string {
  return input
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[%^&|<>!"`]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export interface WindowsShim {
  /** 外壳里真正要执行的 exe（已确认存在）。 */
  command: string;
  /** 调用行里 `%*` 之前的固定参数。 */
  prefixArgs: string[];
  /** 外壳里 set 的环境变量（`if not defined` 形式只在环境里没有时才包含）。 */
  env: Record<string, string>;
}

const ENV_NAME = "[A-Za-z_][A-Za-z0-9_]*";
const SET_RE = new RegExp(`^set\\s+"(${ENV_NAME})=([^"]*)"$`, "i");
const IF_NOT_DEFINED_SET_RE = new RegExp(
  `^if\\s+not\\s+defined\\s+(${ENV_NAME})\\s+set\\s+"(${ENV_NAME})=([^"]*)"$`,
  "i",
);
const IGNORED_LINE_RE =
  /^(?:echo(?:\s|$)|rem(?:\s|$)|::|setlocal(?:\s|$)|endlocal$|goto\s+\S+$|:[A-Za-z_][\w-]*$|exit\s+\/b(?:\s+\S+)?$|if\s+(?:not\s+)?exist\s+"[^"%"]*"\s+goto\s+\S+$)/i;
// 调用行之后 cmd 常见的退出码透传：set "x=%ERRORLEVEL%"
const ERRORLEVEL_SET_RE = new RegExp(`^set\\s+"${ENV_NAME}=%ERRORLEVEL%"$`, "i");

/** 把 `"a b" c "d"` 拆成 token；遇到不支持的写法返回 null。 */
function tokenizeCallLine(line: string): string[] | null {
  const tokens: string[] = [];
  let i = 0;
  while (i < line.length) {
    const ch = line[i]!;
    if (ch === " " || ch === "\t") {
      i++;
      continue;
    }
    if (ch === '"') {
      const end = line.indexOf('"', i + 1);
      if (end < 0) return null;
      const inner = line.slice(i + 1, end);
      if (/[%^!"]/.test(inner)) return null;
      // 引号后必须是空白或行尾，不接受 "a"b 这类拼接
      const next = line[end + 1];
      if (next !== undefined && next !== " " && next !== "\t") return null;
      tokens.push(inner);
      i = end + 1;
      continue;
    }
    let j = i;
    while (j < line.length && line[j] !== " " && line[j] !== "\t") j++;
    const raw = line.slice(i, j);
    if (/[%^!"&|<>()]/.test(raw)) return null;
    tokens.push(raw);
    i = j;
  }
  return tokens;
}

/**
 * 解析简单的 .bat/.cmd 外壳：找到以 `%*` 结尾的唯一一条调用行，取出命令和前置参数，
 * 并收集 `set "K=V"`、`if not defined K set "K=V"` 作为环境变量。
 * 只支持这种简单形式；遇到 `%~dp0`、管道、for、多条调用行、命令文件不存在等一律返回 null，
 * 调用方应退回 cmd.exe 路径（并做严格参数校验）。
 */
export function parseWindowsShim(
  shimPath: string,
  options?: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform },
): WindowsShim | null {
  const env = options?.env ?? process.env;
  const platform = options?.platform ?? process.platform;
  let text: string;
  try {
    text = fs.readFileSync(shimPath, "utf8");
  } catch {
    return null;
  }
  text = text.replace(/^﻿/, "");

  const hasEnv = (name: string): boolean => {
    if (platform === "win32") {
      const lower = name.toLowerCase();
      return Object.keys(env).some((k) => k.toLowerCase() === lower && env[k] !== undefined);
    }
    return env[name] !== undefined;
  };

  const shimEnv: Record<string, string> = {};
  let callTokens: string[] | null = null;

  for (const rawLine of text.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line) continue;
    line = line.replace(/^@+/, "").trim();
    if (!line) continue;

    const endsWithArgs = /\s%\*$/.test(line);
    if (endsWithArgs) {
      if (callTokens) return null; // 调用行不唯一
      const head = line.slice(0, -2).trim();
      if (/^(?:call|start|cmd)\s/i.test(head)) return null;
      const tokens = tokenizeCallLine(head);
      if (!tokens || tokens.length === 0) return null;
      callTokens = tokens;
      continue;
    }

    // 其余行里出现 %~、管道、for 等，一律不支持
    if (/%~/.test(line) || /^for\s/i.test(line) || /^call\s/i.test(line)) return null;

    // 调用行之后只接受 ERRORLEVEL 透传和普通退出
    if (callTokens && ERRORLEVEL_SET_RE.test(line)) continue;

    const ifSet = IF_NOT_DEFINED_SET_RE.exec(line);
    if (ifSet) {
      if (ifSet[1]!.toLowerCase() !== ifSet[2]!.toLowerCase()) return null;
      if (/[%^!]/.test(ifSet[3]!)) return null;
      if (!callTokens && !hasEnv(ifSet[2]!)) shimEnv[ifSet[2]!] = ifSet[3]!;
      continue;
    }

    const set = SET_RE.exec(line);
    if (set) {
      if (/[%^!]/.test(set[2]!)) return null;
      if (!callTokens) shimEnv[set[1]!] = set[2]!;
      continue;
    }

    if (IGNORED_LINE_RE.test(line)) continue;

    // 认不出的行：宁可不解析，也不要猜
    return null;
  }

  if (!callTokens) return null;
  const [command, ...prefixArgs] = callTokens;
  if (!command) return null;
  // 外壳再套外壳，直接 execFile 会 EINVAL，交给调用方退回 cmd.exe
  if (/\.(?:bat|cmd)$/i.test(command)) return null;
  // 只接受绝对路径：相对命令会按当前目录或 PATH 去找，可能找到别的程序
  if (!path.isAbsolute(command) || !fs.existsSync(command)) return null;

  return { command, prefixArgs, env: shimEnv };
}
