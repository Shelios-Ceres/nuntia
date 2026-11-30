// install-* / uninstall-* 脚本共用的小工具。必须放在 scripts/lib/ 下（package.json 的 files 只收这里）。
// 原则：先读完、解析完、校验完，再写任何东西；出错只打一句人能看懂的话，不打调用栈。
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const BOM = "﻿";
export const MD_BEGIN = "<!-- NUNTIA:BEGIN -->";
export const MD_END = "<!-- NUNTIA:END -->";

/** 预期内的失败：只打 message，不打调用栈。 */
export class UserError extends Error {
  /** brief：不带“怎么办”的短说明，卸载时“跳过这个文件”用 */
  constructor(message, brief) {
    super(message);
    this.brief = brief ?? message;
  }
}

export async function runMain(fn) {
  try {
    await fn();
  } catch (err) {
    console.error(`Error: ${err?.message ?? err}`);
    if (!(err instanceof UserError) && process.env.NUNTIA_DEBUG && err?.stack) {
      console.error(err.stack);
    }
    process.exit(1);
  }
}

export function lstatSafe(p) {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- JSON

/** 超过 Number.MAX_SAFE_INTEGER 的整数字面量（跳过字符串内容）。没有则返回 null。 */
export function findUnsafeInteger(raw) {
  const re = /"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
  const limit = BigInt(Number.MAX_SAFE_INTEGER);
  let m;
  while ((m = re.exec(raw)) !== null) {
    const tok = m[0];
    if (tok[0] === '"' || /[.eE]/.test(tok)) continue;
    const n = BigInt(tok);
    if (n > limit || n < -limit) {
      const line = raw.slice(0, m.index).split("\n").length;
      return { literal: tok, line };
    }
  }
  return null;
}

/** 从原文推断缩进、换行符、结尾换行、BOM。 */
export function detectJsonStyle(raw) {
  const bom = raw.startsWith(BOM);
  const text = bom ? raw.slice(1) : raw;
  if (text.trim().length === 0) {
    return { indent: 2, eol: "\n", finalNewline: true, bom: false };
  }
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const finalNewline = text.endsWith("\n");
  let indent;
  if (!text.trim().includes("\n")) {
    indent = 0; // 单行紧凑
  } else {
    const m = /^([ \t]+)\S/m.exec(text);
    if (!m) indent = 2;
    else indent = m[1][0] === "\t" ? "\t" : m[1].length;
  }
  return { indent, eol, finalNewline, bom };
}

export function stringifyJson(value, style) {
  const s = style ?? { indent: 2, eol: "\n", finalNewline: true, bom: false };
  let out = JSON.stringify(value, null, s.indent === 0 ? undefined : s.indent);
  if (s.eol === "\r\n") out = out.replace(/\n/g, "\r\n");
  if (s.finalNewline) out += s.eol;
  return (s.bom ? BOM : "") + out;
}

function describeJsonError(raw, err) {
  const msg = String(err?.message ?? err);
  let m = /line (\d+) column (\d+)/.exec(msg);
  if (m) return `line ${m[1]}, column ${m[2]}`;
  m = /position (\d+)/.exec(msg);
  if (m) {
    const pos = Number(m[1]);
    const before = raw.slice(0, pos);
    const line = before.split("\n").length;
    const col = pos - (before.lastIndexOf("\n") + 1) + 1;
    return `line ${line}, column ${col}`;
  }
  // 短文件的报错不带位置：自己再扫一遍定位
  const pos = locateJsonError(raw);
  const before = raw.slice(0, pos);
  const line = before.split("\n").length;
  const col = pos - (before.lastIndexOf("\n") + 1) + 1;
  return pos >= raw.length ? `line ${line}, end of file` : `line ${line}, column ${col}`;
}

/** 极简的 JSON 语法扫描：返回第一个出错的下标（文件提前结束时返回 raw.length）。 */
export function locateJsonError(raw) {
  let i = 0;
  const n = raw.length;
  const bad = { pos: n };
  const ws = () => {
    while (i < n && /[ \t\r\n]/.test(raw[i])) i++;
  };
  const fail = () => {
    bad.pos = i;
    throw bad;
  };
  const str = () => {
    i++;
    while (i < n && raw[i] !== '"') {
      if (raw[i] === "\\") i++;
      else if (raw[i] === "\n") fail();
      i++;
    }
    if (i >= n) fail();
    i++;
  };
  const value = () => {
    ws();
    const c = raw[i];
    if (c === "{") {
      i++;
      ws();
      if (raw[i] === "}") return void i++;
      for (;;) {
        ws();
        if (raw[i] !== '"') fail();
        str();
        ws();
        if (raw[i] !== ":") fail();
        i++;
        value();
        ws();
        if (raw[i] === ",") i++;
        else if (raw[i] === "}") return void i++;
        else fail();
      }
    } else if (c === "[") {
      i++;
      ws();
      if (raw[i] === "]") return void i++;
      for (;;) {
        value();
        ws();
        if (raw[i] === ",") i++;
        else if (raw[i] === "]") return void i++;
        else fail();
      }
    } else if (c === '"') {
      str();
    } else {
      const m = /^(?:-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/.exec(raw.slice(i, i + 400));
      if (!m) fail();
      i += m[0].length;
    }
  };
  try {
    value();
    ws();
    if (i < n) fail();
  } catch (e) {
    if (e === bad) return bad.pos;
    throw e;
  }
  return n;
}

/**
 * 读并解析一个 JSON 配置文件，要求顶层是对象（或空文件）。
 * 文件不存在：返回 { exists:false }。
 * 坏 JSON、顶层不是对象：抛 UserError。
 * 有超出安全范围的整数：rejectUnsafeInts=true 时抛 UserError（我们不能无损改写它）。
 */
export function readJsonObjectFile(file, { rejectUnsafeInts = true } = {}) {
  if (!fs.existsSync(file)) return { exists: false, value: {}, raw: "", style: detectJsonStyle("") };
  const raw = fs.readFileSync(file, "utf8");
  const style = detectJsonStyle(raw);
  const body = style.bom ? raw.slice(1) : raw;
  if (body.trim().length === 0) return { exists: true, empty: true, value: {}, raw, style };
  let value;
  try {
    value = JSON.parse(body);
  } catch (err) {
    const brief = `${file} is not valid JSON (${describeJsonError(body, err)}): ${String(err?.message ?? err).split(" in JSON")[0]}`;
    throw new UserError(`${brief}. Fix or remove the file and run this again. Nothing was changed.`, brief);
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    const brief = `${file}: the top-level value must be a JSON object`;
    throw new UserError(`${brief}; refusing to overwrite it. Nothing was changed.`, brief);
  }
  if (rejectUnsafeInts) {
    const big = findUnsafeInteger(body);
    if (big) {
      const brief =
        `${file} contains an integer (${big.literal}, line ${big.line}) larger than Number.MAX_SAFE_INTEGER; ` +
        "rewriting it would silently change its value";
      throw new UserError(`${brief}, so it is left untouched. Nothing was changed.`, brief);
    }
  }
  return { exists: true, empty: false, value, raw, style };
}

// ---------------------------------------------------------------- Markdown 规则块

export function detectEol(text) {
  return text.includes("\r\n") ? "\r\n" : "\n";
}

/**
 * 往 CLAUDE.md / AGENTS.md 里放规则块，原文一个字节都不动：
 * - 已有块：只原位替换 BEGIN..END 这一段；
 * - 没有块：在结尾追加 prefix + 块 + suffix，prefix/suffix 返回给调用方记进 manifest，卸载时精确删掉。
 */
export function upsertMarkdownBlock(existing, blockText) {
  const eol = detectEol(existing);
  const block = blockText.trim().replace(/\r?\n/g, eol);
  const s = existing.indexOf(MD_BEGIN);
  const e = existing.indexOf(MD_END);
  if (s !== -1 && e !== -1 && e > s) {
    return {
      text: existing.slice(0, s) + block + existing.slice(e + MD_END.length),
      appended: false,
    };
  }
  if (existing.length === 0) {
    return { text: block + eol, appended: true, prefix: "", suffix: eol };
  }
  let prefix;
  if (/\n[ \t]*\r?\n$/.test(existing)) prefix = "";
  else if (existing.endsWith("\n")) prefix = eol;
  else prefix = eol + eol;
  return { text: existing + prefix + block + eol, appended: true, prefix, suffix: eol };
}

/** 卸载：删掉块；有 manifest 记录的 prefix/suffix 时精确还原，否则退回旧的修剪逻辑。 */
export function stripMarkdownBlock(text, record) {
  const s = text.indexOf(MD_BEGIN);
  const e = text.indexOf(MD_END);
  if (s === -1 || e === -1 || e <= s) return { changed: false, text };
  let before = text.slice(0, s);
  let after = text.slice(e + MD_END.length);
  if (record && typeof record.prefix === "string" && typeof record.suffix === "string") {
    if (before.endsWith(record.prefix) && after.startsWith(record.suffix)) {
      return {
        changed: true,
        text: before.slice(0, before.length - record.prefix.length) + after.slice(record.suffix.length),
      };
    }
  }
  const eol = detectEol(text);
  before = before.trimEnd();
  after = after.trim();
  const joined = [before, after].filter(Boolean).join(eol + eol);
  return { changed: true, text: joined.length > 0 ? joined + eol : "" };
}

// ---------------------------------------------------------------- manifest

export function readManifest(file) {
  try {
    const v = JSON.parse(fs.readFileSync(file, "utf8"));
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

export function writeManifest(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(obj, null, 2)}\n`, "utf8");
}

/** 空目录才删；非空、不存在、是链接都不动。 */
export function rmdirIfEmpty(dir) {
  const st = lstatSafe(dir);
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return false;
  try {
    if (fs.readdirSync(dir).length > 0) return false;
    fs.rmdirSync(dir);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- Codex CLI

function lookupOnPath(name) {
  // 只认 PATH 里的绝对路径目录（相对项会落到当前目录）；Windows 上只认 .exe/.com，
  // .cmd/.bat 外壳不经 shell 跑不起来，而经 shell 又有注入风险。
  const exts =
    process.platform !== "win32" ? [""] : /\.(exe|com)$/i.test(name) ? [""] : [".exe", ".com"];
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!dir || !path.isAbsolute(dir)) continue;
    for (const ext of exts) {
      const p = path.join(dir, name + ext);
      try {
        if (fs.statSync(p).isFile()) return p;
      } catch {
        // continue
      }
    }
  }
  return null;
}

/**
 * 找 codex 可执行文件。显式设了 CODEX_CLI_PATH 就只认它：路径不存在、不是文件、
 * 或者 `--version` 跑不通，直接抛 UserError，不退回去找别的 codex。
 * 没设时：Windows/macOS 默认安装位置，再找 PATH 上的 codex（绝对路径目录里的可执行文件）。
 * 都找不到时 bin 为 null：不退回裸命令名，免得 Windows 先在当前目录里找到别人放的 codex.exe。
 */
export function resolveCodexBin() {
  const explicit = process.env.CODEX_CLI_PATH?.trim();
  if (explicit) {
    const hasSep = /[\\/]/.test(explicit);
    const resolved = hasSep ? path.resolve(explicit) : lookupOnPath(explicit);
    let isFile = false;
    try {
      isFile = Boolean(resolved) && fs.statSync(resolved).isFile();
    } catch {
      isFile = false;
    }
    if (!isFile) {
      throw new UserError(
        `CODEX_CLI_PATH is set to "${explicit}", but it does not point to an existing file. ` +
          "Fix or unset CODEX_CLI_PATH. Nothing was changed.",
      );
    }
    try {
      execFileSync(resolved, ["--version"], { stdio: "ignore", windowsHide: true });
    } catch {
      throw new UserError(
        `CODEX_CLI_PATH is set to "${explicit}", but running it with --version failed. ` +
          "Fix or unset CODEX_CLI_PATH. Nothing was changed.",
      );
    }
    return { bin: resolved, explicit: true };
  }
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    const defaultExe = path.join(localAppData, "Programs", "OpenAI", "Codex", "bin", "codex.exe");
    if (fs.existsSync(defaultExe)) return { bin: defaultExe, explicit: false };
  } else if (process.platform === "darwin") {
    const macAppBin = "/Applications/Codex.app/Contents/Resources/codex";
    if (fs.existsSync(macAppBin)) return { bin: macAppBin, explicit: false };
  }
  return { bin: lookupOnPath("codex"), explicit: false };
}

/**
 * 用 `codex mcp list`（只读）让 codex 自己解析 config.toml：坏 TOML 时它会带上 文件:行:列 报错。
 * 没有 config.toml 就不用查。
 */
export function validateCodexConfig(bin, configTomlPath) {
  if (!fs.existsSync(configTomlPath)) return;
  try {
    execFileSync(bin, ["mcp", "list"], {
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
      encoding: "utf8",
    });
  } catch (err) {
    const stderr = String(err?.stderr ?? "")
      .split(/\r?\n/)
      .filter((l) => l.trim() && !/^WARNING:.*PATH aliases/.test(l));
    const loc = stderr.find((l) => /:\d+:\d+:/.test(l));
    const ci = stderr.findIndex((l) => /Caused by/i.test(l));
    const cause = ci !== -1 ? stderr[ci + 1] : stderr[0];
    const detail = loc ? loc.replace(/^\s*\d+:\s*/, "").trim() : (cause ?? String(err?.message ?? err)).trim();
    throw new UserError(
      `Codex could not read ${configTomlPath}: ${detail}. ` +
        "Fix or remove the file and run this again. Nothing was changed.",
    );
  }
}

// ---------------------------------------------------------------- Antigravity 插件目录

// Node 把 Windows junction 也报成符号链接。
export function findLinkInside(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    const st = lstatSafe(p);
    if (!st) continue;
    if (st.isSymbolicLink()) return p;
    if (st.isDirectory()) {
      const nested = findLinkInside(p);
      if (nested) return nested;
    }
  }
  return null;
}

/**
 * 安装和卸载共用的检查。返回 null 表示可以动；否则返回拒绝的原因。
 * - 目标目录、它的上一级（plugins/）或里面任何一层是链接/junction：拒绝；
 * - plugin.json 存在而 name 不是 nuntia（或读不懂）：拒绝；
 * - requirePluginJson（卸载用）：plugin.json 缺失也拒绝。
 * 目标不存在返回 null（由调用方决定怎么处理）。
 */
export function checkPluginDir(targetDir, { requirePluginJson = false } = {}) {
  const parent = path.dirname(targetDir);
  const parentStat = lstatSafe(parent);
  if (parentStat?.isSymbolicLink()) {
    return `${parent} is a symlink/junction (likely managed by another tool). Remove the link manually if you are sure.`;
  }
  const st = lstatSafe(targetDir);
  if (!st) return null;
  if (st.isSymbolicLink()) {
    return `${targetDir} is a symlink/junction (likely managed by another tool). Remove the link manually if you are sure.`;
  }
  if (!st.isDirectory()) return `${targetDir} is not a directory.`;
  const linked = findLinkInside(targetDir);
  if (linked) {
    return `${targetDir} contains a symlink/junction (${linked}). It looks managed by another tool.`;
  }
  const pluginJson = path.join(targetDir, "plugin.json");
  if (!fs.existsSync(pluginJson)) {
    return requirePluginJson ? `${targetDir}: plugin.json is missing or unreadable.` : null;
  }
  try {
    const meta = JSON.parse(fs.readFileSync(pluginJson, "utf8"));
    if (meta?.name !== "nuntia") {
      return `${targetDir} holds a different plugin (name: ${JSON.stringify(meta?.name)}), not Nuntia.`;
    }
  } catch {
    return `${targetDir}: plugin.json is missing or unreadable.`;
  }
  return null;
}
