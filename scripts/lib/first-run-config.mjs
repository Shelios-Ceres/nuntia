// 第一次安装时引导用户写 <NUNTIA_HOME>/config.json 里的 spawn.workspace_roots。
// - 配置文件已经存在：一律不动（包括写坏了的），只打印一行说明。
// - 设了 NUNTIA_WORKSPACE_ROOTS（多个根用系统路径分隔符隔开，Windows 是 ;，其他是 :）：不提问，直接写。
// - 在交互终端里：提问；直接回车表示不填，只允许已登记的项目目录。
// - 非交互（CI、被别的程序调用）：不提问、不建文件，只打印怎么配。
// 提权开关 allow_elevated_permission_modes 不在这里引导，写文件时固定为 false（代码默认值）。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";

export function getNuntiaHome() {
  const override = process.env.NUNTIA_HOME?.trim();
  return override ? path.resolve(override) : path.join(os.homedir(), ".nuntia");
}

/** 把用户输入拆成根目录列表；有相对路径或不存在的目录时返回 { error }。 */
export function parseWorkspaceRoots(raw, { mustExist = true } = {}) {
  const parts = String(raw ?? "")
    .split(path.delimiter)
    .map((s) => s.trim())
    .filter(Boolean);
  const roots = [];
  for (const p of parts) {
    if (!path.isAbsolute(p)) return { error: `not an absolute path: ${p}` };
    const resolved = path.resolve(p);
    if (mustExist && !fs.existsSync(resolved)) return { error: `directory does not exist: ${resolved}` };
    if (!roots.includes(resolved)) roots.push(resolved);
  }
  return { roots };
}

function writeConfig(configPath, roots) {
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  const body = { spawn: { allow_elevated_permission_modes: false, workspace_roots: roots } };
  // wx：文件在提问期间被别人建了就不覆盖
  try {
    fs.writeFileSync(configPath, `${JSON.stringify(body, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
    return true;
  } catch (err) {
    if (err?.code === "EEXIST") return false; // 别的安装进程先写了，保留它的
    throw err;
  }
}

function describe(roots) {
  return roots.length > 0
    ? `nuntia_spawn may open sessions in known projects and under: ${roots.join(", ")}`
    : "nuntia_spawn may only open sessions in already-known project directories";
}

/**
 * 安装脚本调用。返回 { status: "exists" | "written" | "skipped", configPath, roots? }。
 * 选项 input/output/isTTY 只给测试用。
 */
export async function ensureFirstRunConfig({
  input = process.stdin,
  output = process.stdout,
  isTTY = Boolean(process.stdin.isTTY && process.stdout.isTTY),
  log = (msg) => console.log(msg),
} = {}) {
  const configPath = path.join(getNuntiaHome(), "config.json");
  if (fs.existsSync(configPath)) {
    log(`  Nuntia config: ${configPath} already exists, left unchanged.`);
    return { status: "exists", configPath };
  }

  const fromEnv = process.env.NUNTIA_WORKSPACE_ROOTS;
  if (fromEnv !== undefined) {
    const parsed = parseWorkspaceRoots(fromEnv);
    if (parsed.error) {
      // 不抛错：插件已经装好了，别让 install:all 因为这个中断后面的宿主
      log(`  Nuntia config: NUNTIA_WORKSPACE_ROOTS ignored (${parsed.error}); nothing written, ${describe([])}.`);
      return { status: "skipped", configPath };
    }
    if (!writeConfig(configPath, parsed.roots)) return { status: "exists", configPath };
    log(`  Nuntia config: wrote ${configPath} (${describe(parsed.roots)}).`);
    return { status: "written", configPath, roots: parsed.roots };
  }

  if (!isTTY) {
    log(
      `  Nuntia config: ${configPath} not found; ${describe([])}.\n` +
        `    To allow more, re-run with NUNTIA_WORKSPACE_ROOTS set (separator "${path.delimiter}"), or create the file:\n` +
        `    { "spawn": { "workspace_roots": ["<absolute dir>"] } }`,
    );
    return { status: "skipped", configPath };
  }

  const rl = readline.createInterface({ input, output });
  // 用户按 Ctrl+D / Ctrl+Z 关掉输入时 question 不会返回，这里当作“没回答”处理
  const closed = new Promise((resolve) => rl.once("close", () => resolve(null)));
  try {
    output.write(
      "\nNuntia first-run setup: which directories may nuntia_spawn open new agent sessions in?\n" +
        "Already-known project directories are always allowed. Enter extra root directories\n" +
        `(absolute paths, separated by "${path.delimiter}"), or press Enter to allow only known projects.\n`,
    );
    for (let attempt = 0; attempt < 3; attempt++) {
      const answer = await Promise.race([rl.question("workspace_roots> "), closed]);
      if (answer === null) break;
      const parsed = parseWorkspaceRoots(answer);
      if (parsed.error) {
        output.write(`  ${parsed.error}. Try again.\n`);
        continue;
      }
      if (!writeConfig(configPath, parsed.roots)) return { status: "exists", configPath };
      log(`  Nuntia config: wrote ${configPath} (${describe(parsed.roots)}).`);
      return { status: "written", configPath, roots: parsed.roots };
    }
    log(`  Nuntia config: no valid answer, nothing written; ${describe([])}.`);
    return { status: "skipped", configPath };
  } finally {
    rl.close();
  }
}
