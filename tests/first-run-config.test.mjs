// 首次安装引导（scripts/lib/first-run-config.mjs）的测试。
// 每个用例的 NUNTIA_HOME 都指向临时目录，不碰用户本机的 ~/.nuntia。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { after, before, describe, it } from "node:test";
import { ensureFirstRunConfig, parseWorkspaceRoots } from "../scripts/lib/first-run-config.mjs";

const ENV_KEYS = ["NUNTIA_HOME", "NUNTIA_WORKSPACE_ROOTS"];
const saved = {};
let base;

before(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  base = fs.mkdtempSync(path.join(os.tmpdir(), "nuntia-frc-"));
  fs.mkdirSync(path.join(base, "root1"));
});
after(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  fs.rmSync(base, { recursive: true, force: true });
});

/** 在独立的 NUNTIA_HOME 里跑一次；answers 按提问逐条喂；endInput 为 true 时在第一次提问后关闭输入（模拟 Ctrl+D）。 */
async function run(name, { env = {}, tty = false, answers = [], endInput = false } = {}) {
  const home = path.join(base, name);
  process.env.NUNTIA_HOME = home;
  delete process.env.NUNTIA_WORKSPACE_ROOTS;
  Object.assign(process.env, env);
  const input = new PassThrough();
  const output = new PassThrough();
  const queue = [...answers];
  output.on("data", (d) => {
    if (!String(d).includes("workspace_roots>")) return;
    setImmediate(() => {
      if (queue.length) input.write(`${queue.shift()}\n`);
      else if (endInput) input.end();
    });
  });
  const result = await ensureFirstRunConfig({ input, output, isTTY: tty, log: () => {} });
  const p = path.join(home, "config.json");
  const config = fs.existsSync(p) ? fs.readFileSync(p, "utf8") : null;
  return { result, config, home };
}

describe("first-run config (workspace_roots guide)", () => {
  const root = () => path.join(base, "root1");

  it("non-interactive without env: writes nothing", async () => {
    const { result, config } = await run("noTTY");
    assert.equal(result.status, "skipped");
    assert.equal(config, null);
  });

  it("interactive, Enter: writes empty roots and keeps elevated modes off", async () => {
    const { result, config } = await run("ttyEmpty", { tty: true, answers: [""] });
    assert.equal(result.status, "written");
    assert.deepEqual(JSON.parse(config), {
      spawn: { allow_elevated_permission_modes: false, workspace_roots: [] },
    });
  });

  it("interactive: rejects a relative path, then accepts an absolute one", async () => {
    const { result, config } = await run("ttyRetry", { tty: true, answers: ["relative/dir", root()] });
    assert.equal(result.status, "written");
    assert.deepEqual(JSON.parse(config).spawn.workspace_roots, [root()]);
  });

  it("interactive: closing input (Ctrl+D) ends cleanly without writing", async () => {
    const { result, config } = await run("ttyEof", { tty: true, endInput: true });
    assert.equal(result.status, "skipped");
    assert.equal(config, null);
  });

  it("NUNTIA_WORKSPACE_ROOTS writes without asking; an invalid value is ignored without throwing", async () => {
    const ok = await run("envOk", { env: { NUNTIA_WORKSPACE_ROOTS: root() } });
    assert.equal(ok.result.status, "written");
    assert.deepEqual(JSON.parse(ok.config).spawn.workspace_roots, [root()]);

    const bad = await run("envBad", { env: { NUNTIA_WORKSPACE_ROOTS: "relative/dir" } });
    assert.equal(bad.result.status, "skipped");
    assert.equal(bad.config, null);
  });

  it("leaves an existing config file untouched, even a broken one", async () => {
    const home = path.join(base, "existing");
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(home, "config.json"), "{broken");
    const { result, config } = await run("existing", { tty: true, answers: [root()] });
    assert.equal(result.status, "exists");
    assert.equal(config, "{broken");
  });

  it("parseWorkspaceRoots dedupes and requires absolute, existing paths", () => {
    const r = root();
    assert.deepEqual(parseWorkspaceRoots(`${r}${path.delimiter}${r}`).roots, [r]);
    assert.match(parseWorkspaceRoots("x").error, /absolute/);
    assert.match(parseWorkspaceRoots(path.join(base, "missing")).error, /does not exist/);
    assert.deepEqual(parseWorkspaceRoots("   ").roots, []);
  });
});

describe("nuntia install/uninstall CLI", () => {
  it("rejects an unknown host with usage and exit code 2", async () => {
    const { spawnSync } = await import("node:child_process");
    const r = spawnSync(process.execPath, [path.resolve("dist/cli.mjs"), "install", "nope"], {
      encoding: "utf8",
      env: { ...process.env, NUNTIA_HOME: path.join(base, "cli-home") },
    });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /Usage: nuntia install <antigravity\|codex\|claude\|t3code\|all>/);
  });

  it("explains itself when run from a host's installed copy (no scripts/ next to dist/)", async () => {
    const { spawnSync } = await import("node:child_process");
    const copy = path.join(base, "installed-copy", "dist");
    fs.cpSync(path.resolve("dist"), copy, { recursive: true });
    const r = spawnSync(process.execPath, [path.join(copy, "cli.mjs"), "uninstall", "claude"], {
      encoding: "utf8",
      env: { ...process.env, NUNTIA_HOME: path.join(base, "cli-home") },
    });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Cannot find Nuntia's uninstall scripts/);
  });
});
