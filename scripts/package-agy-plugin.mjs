import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, "..");

const distDir = path.join(repoRoot, "dist");
const templateDir = path.join(repoRoot, "plugins", "antigravity");
const pluginJsonPath = path.join(templateDir, "plugin.json");

if (!fs.existsSync(pluginJsonPath)) {
  console.error(`Missing plugin.json at ${pluginJsonPath}`);
  process.exit(1);
}

const pluginMeta = JSON.parse(fs.readFileSync(pluginJsonPath, "utf8"));
const version = String(pluginMeta.version || "0.2.0").trim();
const pluginName = String(pluginMeta.name || "nuntia").trim() || "nuntia";

for (const reqEntry of ["mcp-server.mjs", "hook-runner.mjs", "cli.mjs"]) {
  if (!fs.existsSync(path.join(distDir, reqEntry))) {
    console.error(`Missing built bundle dist/${reqEntry}. Run \`npm run build\` first.`);
    process.exit(1);
  }
}

/**
 * Trace the minimal set of Antigravity runtime `.mjs` bundles (plus any esbuild
 * split chunks they import) so Codex-only or test-only entrypoints are omitted.
 */
function collectRuntimeBundles(entryNames) {
  const visited = new Set();
  const queue = [...entryNames];
  while (queue.length > 0) {
    const file = queue.shift();
    if (!file || visited.has(file)) continue;
    const full = path.join(distDir, file);
    if (!fs.existsSync(full)) {
      throw new Error(`Referenced chunk/bundle missing in dist/: ${file}`);
    }
    visited.add(file);
    const content = fs.readFileSync(full, "utf8");
    const relImports = content.matchAll(
      /(?:from|import)\s*["']\.\/([^"']+\.mjs)["']/g,
    );
    for (const m of relImports) {
      if (m[1]) queue.push(m[1]);
    }
  }
  return Array.from(visited).sort();
}

function makeCrcTable() {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
}

const CRC_TABLE = makeCrcTable();

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function toDosDateTime(date) {
  const d = date instanceof Date ? date : new Date();
  const year = Math.max(1980, d.getFullYear());
  const dosTime =
    ((d.getHours() & 0x1f) << 11) |
    ((d.getMinutes() & 0x3f) << 5) |
    ((d.getSeconds() >> 1) & 0x1f);
  const dosDate =
    (((year - 1980) & 0x7f) << 9) |
    (((d.getMonth() + 1) & 0x0f) << 5) |
    (d.getDate() & 0x1f);
  return { dosTime, dosDate };
}

/**
 * Pure-Node ZIP archive writer using UNIX metadata + UTF-8 filenames + `/`
 * separators so archives created on Windows extract cleanly on macOS and Windows.
 */
function buildZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  const now = new Date();
  const { dosTime, dosDate } = toDosDateTime(now);

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.arcPath, "utf8");
    const isDir = entry.isDir === true;
    const raw = isDir ? Buffer.alloc(0) : entry.data;
    const rawCrc = isDir ? 0 : crc32(raw);

    let compressed = raw;
    let method = 0;
    if (!isDir && raw.length > 0) {
      const deflated = zlib.deflateRawSync(raw, { level: 9 });
      if (deflated.length < raw.length) {
        compressed = deflated;
        method = 8;
      }
    }

    const flags = 0x0800; // UTF-8 path encoding
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(flags, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(rawCrc, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, compressed);

    const unixMode = isDir
      ? 0o040755
      : entry.executable
        ? 0o100755
        : 0o100644;
    const extAttrs = (((unixMode << 16) >>> 0) | (isDir ? 0x10 : 0)) >>> 0;

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE((3 << 8) | 20, 4); // UNIX + PKZIP 2.0
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(flags, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(rawCrc, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(raw.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(extAttrs, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

const TEXT_EXTENSIONS = new Set([
  ".json",
  ".md",
  ".mjs",
  ".js",
  ".ts",
  ".svg",
  ".txt",
]);

function readNormalizedEntryData(filePath) {
  const raw = fs.readFileSync(filePath);
  const ext = path.extname(filePath).toLowerCase();
  if (!TEXT_EXTENSIONS.has(ext)) return raw;
  // Normalize CRLF -> LF and ensure no UTF-8 BOM for macOS/Linux safety
  let text = raw.toString("utf8");
  if (text.charCodeAt(0) === 0xfeff) {
    text = text.slice(1);
  }
  text = text.replace(/\r\n/g, "\n");
  return Buffer.from(text, "utf8");
}

function collectTemplateEntries(dir, relPrefix, outFiles, outDirs) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".DS_Store" || entry.name === "Thumbs.db") continue;
    const full = path.join(dir, entry.name);
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      outDirs.add(`${pluginName}/${rel}/`);
      collectTemplateEntries(full, rel, outFiles, outDirs);
    } else {
      outFiles.push({
        arcPath: `${pluginName}/${rel}`,
        data: readNormalizedEntryData(full),
        executable: entry.name.endsWith(".mjs") || entry.name.endsWith(".sh"),
      });
    }
  }
}

const dirSet = new Set([`${pluginName}/`, `${pluginName}/dist/`]);
const fileEntries = [];
collectTemplateEntries(templateDir, "", fileEntries, dirSet);

const runtimeBundles = collectRuntimeBundles([
  "mcp-server.mjs",
  "hook-runner.mjs",
  "cli.mjs",
]);
for (const fileName of runtimeBundles) {
  const full = path.join(distDir, fileName);
  fileEntries.push({
    arcPath: `${pluginName}/dist/${fileName}`,
    data: readNormalizedEntryData(full),
    executable: true,
  });
}

// Sanity check: verify packaged files do not contain placeholders, personal paths, or private identifiers.
// 通用规则写在这里：占位符、用户主目录路径、本仓库和本机家目录的绝对路径。
// 额外的私人词放在不进 git 的本地文件里，每行一个：
// NUNTIA_LEAK_WORDS_FILE 指定，默认 <NUNTIA_HOME 或 ~/.nuntia>/leak-words.txt，文件不存在就跳过。
// 本机用户名不单独当词匹配（runner、root、node 这类名字会误伤正常文本），只通过家目录路径拦截。
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const leakWords = [];
const pathLeaks = [];
for (const p of [repoRoot, os.homedir()]) {
  const norm = path.resolve(p).replace(/[\\/]+$/, "");
  if (norm.length < 4) continue; // 盘符根、/ 之类太宽，不加
  // 反斜杠、正斜杠两种写法都拦
  pathLeaks.push(norm.split(/[\\/]/).map(escapeRe).join("[\\\\/]+"));
}
const leakWordsFile =
  process.env.NUNTIA_LEAK_WORDS_FILE?.trim() ||
  path.join(process.env.NUNTIA_HOME?.trim() || path.join(os.homedir(), ".nuntia"), "leak-words.txt");
if (fs.existsSync(leakWordsFile)) {
  for (const line of fs.readFileSync(leakWordsFile, "utf8").split(/\r?\n/)) {
    const w = line.trim();
    if (w && !w.startsWith("#")) leakWords.push(w);
  }
}
const genericLeak = String.raw`__NUNTIA_[A-Z_]+__|[A-Za-z]:[\\/]Users[\\/](?!<)|\/Users\/(?!<)|\/home\/(?!<)`;
const wordLeak = leakWords.map((w) => (/^\w+$/.test(w) ? `\\b${escapeRe(w)}\\b` : escapeRe(w)));
const leakPattern = new RegExp(`(?:${[genericLeak, ...pathLeaks, ...wordLeak].join("|")})`, "i");
for (const fe of fileEntries) {
  const ext = path.extname(fe.arcPath).toLowerCase();
  if (ext === ".json" || ext === ".md" || ext === ".mjs" || ext === ".svg") {
    const text = fe.data.toString("utf8");
    const match = text.match(leakPattern);
    if (match) {
      throw new Error(
        `Sanitization check failed on packaged file ${fe.arcPath} (matched "${match[0]}")`,
      );
    }
  }
}

const allEntries = [
  ...Array.from(dirSet)
    .sort()
    .map((arcPath) => ({ arcPath, isDir: true })),
  ...fileEntries.sort((a, b) => a.arcPath.localeCompare(b.arcPath)),
];

const zipName = `nuntia-agy-plugin-${version}.zip`;
const outZipPath = path.join(distDir, zipName);
const zipBuffer = buildZipBuffer(allEntries);
fs.writeFileSync(outZipPath, zipBuffer);

console.log(`Packaged Antigravity plugin ZIP: ${outZipPath} (${zipBuffer.length} bytes)`);
console.log(`Files included (${fileEntries.length}):`);
for (const fe of fileEntries.sort((a, b) => a.arcPath.localeCompare(b.arcPath))) {
  console.log(`  - ${fe.arcPath} (${fe.data.length} bytes)`);
}

// Run strict `agy plugin validate` if `agy` CLI is available
try {
  const valOut = execFileSync("agy", ["plugin", "validate", outZipPath, "--strict", "--json"], {
    encoding: "utf8",
    windowsHide: true,
  });
  console.log("agy plugin validate (--strict):");
  console.log(valOut.trim());
} catch (err) {
  const e = err;
  if (e && e.code === "ENOENT") {
    console.log("Skipped `agy plugin validate` (agy CLI not on PATH).");
  } else {
    console.error("`agy plugin validate --strict` failed:", e?.stdout || e?.stderr || e);
    process.exit(1);
  }
}
