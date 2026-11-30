import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
  AdapterRegistry,
  ClaudeAdapter,
  CodexAdapter,
  loadNuntiaConfig,
  NuntiaRelay,
  NuntiaStore,
} from "../dist/core.mjs";

// M1：delivery.allow_headless_resume（默认关）。关闭时不恢复已退出的 Claude 会话 / Codex 线程，
// 消息留在 queued 且不被反复推送；打开时每次恢复前写一行审计。
// 用假的 claude / codex 可执行文件；NUNTIA_HOME 指向临时目录，不碰真实的 ~/.nuntia。

const savedEnv = {};
const ENV_KEYS = ["NUNTIA_HOME", "NUNTIA_DB_PATH", "NODE_OPTIONS", "ELECTRON_RUN_AS_NODE", "CLAUDECODE"];
const tempDirs = [];

before(() => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
});
after(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  for (const d of tempDirs) fs.rmSync(d, { recursive: true, force: true });
});

function mkTemp(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

function setup() {
  const dir = mkTemp("nuntia-resume-");
  process.env.NUNTIA_HOME = dir;
  delete process.env.NUNTIA_DB_PATH;
  const store = new NuntiaStore({ dbPath: path.join(dir, "nuntia.db"), blobsDir: path.join(dir, "blobs") });
  const writeConfig = (delivery) => fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ delivery }), "utf8");
  const auditLines = () => {
    const f = path.join(dir, "logs", "spawn-audit.log");
    if (!fs.existsSync(f)) return [];
    return fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  };
  return { dir, store, writeConfig, auditLines };
}

function readCalls(capturePath) {
  return fs.existsSync(capturePath) ? JSON.parse(fs.readFileSync(capturePath, "utf8")) : [];
}

const QUEUED_RE = /allow_headless_resume/;

describe("delivery.allow_headless_resume config", () => {
  it("defaults to false, reads booleans each call, and treats broken files and non-booleans as false", () => {
    const { dir } = setup();
    const cfgPath = path.join(dir, "config.json");
    assert.equal(loadNuntiaConfig().delivery.allow_headless_resume, false);
    fs.writeFileSync(cfgPath, JSON.stringify({ delivery: { allow_headless_resume: true } }));
    assert.equal(loadNuntiaConfig().delivery.allow_headless_resume, true);
    for (const bad of ["true", 1, null, [], {}]) {
      fs.writeFileSync(cfgPath, JSON.stringify({ delivery: { allow_headless_resume: bad } }));
      assert.equal(loadNuntiaConfig().delivery.allow_headless_resume, false, JSON.stringify(bad));
    }
    fs.writeFileSync(cfgPath, JSON.stringify({ delivery: "yes" }));
    assert.equal(loadNuntiaConfig().delivery.allow_headless_resume, false);
    // 先是开，再把文件写坏：按关处理
    fs.writeFileSync(cfgPath, JSON.stringify({ delivery: { allow_headless_resume: true } }));
    assert.equal(loadNuntiaConfig().delivery.allow_headless_resume, true);
    fs.writeFileSync(cfgPath, "{ not json");
    assert.equal(loadNuntiaConfig().delivery.allow_headless_resume, false);
  });
});

describe("headless resume of an exited Claude session", () => {
  const SID = "77777777-7777-4777-8777-777777777777";

  function makeClaude() {
    const { dir, store, writeConfig, auditLines } = setup();
    const claudeCfg = path.join(dir, "claude-cfg");
    fs.mkdirSync(path.join(claudeCfg, "sessions"), { recursive: true });
    const workDir = mkTemp("nuntia-resume-ws-");
    const capturePath = path.join(dir, "claude-calls.json");
    const script = path.join(dir, "fake-claude.mjs");
    const bin = path.join(dir, process.platform === "win32" ? "fake-claude.cmd" : "fake-claude.sh");
    fs.writeFileSync(
      script,
      `
import fs from "node:fs";
const capturePath = ${JSON.stringify(capturePath)};
const args = process.argv.slice(2);
let stdinText = "";
if (!process.stdin.isTTY) {
  for await (const c of process.stdin) stdinText += c.toString("utf8");
}
const prev = fs.existsSync(capturePath) ? JSON.parse(fs.readFileSync(capturePath, "utf8")) : [];
prev.push({ args, stdinText });
fs.writeFileSync(capturePath, JSON.stringify(prev), "utf8");
console.log(JSON.stringify({ type: "system", subtype: "init" }));
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false }));
process.exit(0);
`,
      "utf8",
    );
    if (process.platform === "win32") {
      fs.writeFileSync(bin, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`, "utf8");
    } else {
      fs.writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
    }
    // 假 claude 是 node 脚本，别让这两个变量影响它
    delete process.env.ELECTRON_RUN_AS_NODE;
    delete process.env.CLAUDECODE;
    const adapter = new ClaudeAdapter({ claudeBin: bin, claudeConfigDir: claudeCfg, spawnStartTimeoutMs: 8000 });
    const relay = new NuntiaRelay({ store, adapters: new AdapterRegistry([adapter]) });
    const sender = relay.registerPeer({ agent_kind: "antigravity", native_id: "agy-lead", project_name: "proj-ws", alias: "lead", workspace_path: workDir });
    const peer = relay.registerPeer({ agent_kind: "claude", native_id: SID, project_name: "proj-ws", alias: "exited-cc", workspace_path: workDir });
    return { dir, store, relay, sender, peer, workDir, writeConfig, auditLines, calls: () => readCalls(capturePath) };
  }

  it("does not start a process when the switch is off (default), keeps the message queued and does not push it again", async () => {
    const t = makeClaude();
    try {
      // 没有配置文件：默认关
      const r1 = await t.relay.send({ from_peer_id: t.sender.peer_id, to: t.peer.peer_id, body: "wake up" });
      assert.equal(r1.push_attempted, false);
      assert.equal(r1.push_succeeded, false);
      assert.equal(r1.message.status, "queued");
      assert.match(r1.warning ?? "", QUEUED_RE);
      assert.match(r1.warning ?? "", /已入队，未恢复运行/);
      assert.equal(t.calls().length, 0);
      assert.deepEqual(t.auditLines(), []);
      // 不是失败：没有 failed 记录，也不计投递次数
      const logs = t.store.getDeliveryLogs(r1.message.msg_id);
      assert.equal(logs.some((l) => l.outcome === "failed"), false);
      assert.equal(t.store.getMessageById(r1.message.msg_id).delivery_attempts, 0);

      // 反复 flush：不会再推，也不占 getPendingWakeMessages 的名额
      const before = t.store.getDeliveryLogs(r1.message.msg_id).length;
      for (let i = 0; i < 3; i++) assert.deepEqual(await t.relay.flushPending("claude"), []);
      assert.equal(t.calls().length, 0);
      assert.equal(t.store.getDeliveryLogs(r1.message.msg_id).length, before);
      assert.equal(t.store.getMessageById(r1.message.msg_id).status, "queued");
      assert.match(t.store.getMessageById(r1.message.msg_id).last_error, /^headless-resume-deferred: /);
      // 旧版本写进库里的前缀同样被排除，不会被 flush 重新选中
      t.store.db
        .prepare(`UPDATE messages SET last_error = ? WHERE msg_id = ?`)
        .run("headless-resume-off: 旧版本写的", r1.message.msg_id);
      const pending = t.store.getPendingWakeMessages("claude", 20, { excludeHeadlessDeferred: true });
      assert.equal(pending.some((m) => m.msg_id === r1.message.msg_id), false);

      // hook 之后能取走（队列里仍是 wake 消息，状态 queued）
      const inbox = t.store.getInbox(t.peer.peer_id, { statuses: ["queued"], delivery_modes: ["wake", "interrupt"] });
      assert.equal(inbox.length, 1);
      const claimed = t.store.claimQueuedAsDelivered(inbox[0].msg_id, "claude:hook(test)");
      assert.equal(claimed?.status, "delivered");
    } finally {
      t.store.close();
    }
  });

  it("treats a broken config file and a non-boolean value as off", async () => {
    const t = makeClaude();
    try {
      fs.writeFileSync(path.join(t.dir, "config.json"), "{ not json");
      const r1 = await t.relay.send({ from_peer_id: t.sender.peer_id, to: t.peer.peer_id, body: "one" });
      assert.equal(r1.message.status, "queued");
      t.writeConfig({ allow_headless_resume: "true" });
      const r2 = await t.relay.send({ from_peer_id: t.sender.peer_id, to: t.peer.peer_id, body: "two" });
      assert.equal(r2.message.status, "queued");
      assert.equal(t.calls().length, 0);
      assert.deepEqual(t.auditLines(), []);
    } finally {
      t.store.close();
    }
  });

  it("resumes and writes one audit line per resume when the switch is on, and picks up messages deferred earlier", async () => {
    const t = makeClaude();
    try {
      const deferred = await t.relay.send({ from_peer_id: t.sender.peer_id, to: t.peer.peer_id, body: "queued while off" });
      assert.equal(deferred.message.status, "queued");
      assert.equal(t.calls().length, 0);

      t.writeConfig({ allow_headless_resume: true });
      const r = await t.relay.send({ from_peer_id: t.sender.peer_id, to: t.peer.peer_id, body: "Resume & process this." });
      assert.equal(r.push_succeeded, true);
      assert.equal(r.delivery_channel, "claude:print-resume");
      assert.equal(t.calls().length, 1);
      assert.ok(t.calls()[0].args.includes("--resume"));
      assert.ok(t.calls()[0].args.includes(SID));

      // 开关打开后，之前推迟的消息在下一次 flush 时被推出去
      const flushed = await t.relay.flushPending("claude");
      assert.equal(flushed.length, 1);
      assert.equal(flushed[0].message.msg_id, deferred.message.msg_id);
      assert.equal(flushed[0].push_succeeded, true);
      assert.equal(t.calls().length, 2);

      const lines = t.auditLines();
      assert.equal(lines.length, 2);
      const line = lines[0];
      assert.deepEqual(
        Object.keys(line).sort(),
        ["agent_kind", "event", "from", "from_peer_id", "msg_id", "permission_mode", "to_peer_id", "ts", "workspace"],
      );
      assert.equal(line.event, "headless_resume");
      assert.equal(line.from, "antigravity:proj-ws/lead");
      assert.equal(line.from_peer_id, t.sender.peer_id);
      assert.equal(line.to_peer_id, t.peer.peer_id);
      assert.equal(line.agent_kind, "claude");
      assert.equal(line.workspace, t.workDir);
      assert.equal(line.permission_mode, "acceptEdits");
      assert.equal(line.msg_id, r.message.msg_id);
      assert.ok(!Number.isNaN(Date.parse(line.ts)));
      assert.equal(lines[1].msg_id, deferred.message.msg_id);
    } finally {
      t.store.close();
    }
  });

  it("does not resume when the audit log cannot be written; the message is queued instead", async () => {
    const t = makeClaude();
    try {
      t.writeConfig({ allow_headless_resume: true });
      // logs 是个文件：审计写不进去
      fs.writeFileSync(path.join(t.dir, "logs"), "not a directory");
      const r = await t.relay.send({ from_peer_id: t.sender.peer_id, to: t.peer.peer_id, body: "no audit, no resume" });
      assert.equal(r.push_succeeded, false);
      assert.equal(r.message.status, "queued");
      assert.match(r.warning ?? "", /审计/);
      assert.equal(t.calls().length, 0);
      assert.equal(t.store.getDeliveryLogs(r.message.msg_id).some((l) => l.outcome === "failed"), false);
    } finally {
      t.store.close();
    }
  });
});

describe("headless resume of an exited Codex thread", () => {
  const TID = "thread-exited-1";

  function makeCodex() {
    const { dir, store, writeConfig, auditLines } = setup();
    const capturePath = path.join(dir, "codex-calls.json");
    const preload = path.join(dir, "fake-codex-preload.cjs");
    // 假 codex = node 本身 + 预加载脚本：`codex queue ...` 失败（线程没在运行），`codex exec resume ...` 成功
    fs.writeFileSync(
      preload,
      `
const fs = require("node:fs");
const capturePath = ${JSON.stringify(capturePath)};
// 主模块是 argv 里的子命令（被解析成路径，不存在），取它的 basename 当子命令名
const args = process.argv.slice(1);
args[0] = require("node:path").basename(args[0]);
let stdinText = "";
// 预加载脚本跑完 node 就会去加载“主模块”（argv 里的 exec / queue，不存在），所以必须同步读完 stdin 再收尾
if (args[0] === "exec") {
  try { stdinText = fs.readFileSync(0, "utf8"); } catch {}
}
const finish = () => {
  const prev = fs.existsSync(capturePath) ? JSON.parse(fs.readFileSync(capturePath, "utf8")) : [];
  prev.push({ args, stdinText });
  fs.writeFileSync(capturePath, JSON.stringify(prev), "utf8");
  if (args[0] === "queue") {
    console.error("thread not loaded in app-server");
    process.exit(1);
  }
  if (args[0] === "exec" && args[1] === "resume") {
    console.log(JSON.stringify({ type: "thread.started", thread_id: args[2] }));
    console.log(JSON.stringify({ type: "turn.started" }));
    process.exit(0);
  }
  process.exit(1);
};
// queue 不读 stdin（也没人关它）
finish();
`,
      "utf8",
    );
    process.env.NODE_OPTIONS = `--require "${preload.replace(/\\/g, "/")}"`;
    const workDir = mkTemp("nuntia-resume-cws-");
    const adapter = new CodexAdapter({ codexBin: process.execPath, codexHome: path.join(dir, "codex-home"), timeoutMs: 8000, spawnStartTimeoutMs: 8000 });
    const relay = new NuntiaRelay({ store, adapters: new AdapterRegistry([adapter]) });
    const sender = relay.registerPeer({ agent_kind: "antigravity", native_id: "agy-lead", project_name: "proj-cx", alias: "lead", workspace_path: workDir });
    const peer = relay.registerPeer({ agent_kind: "codex", native_id: TID, project_name: "proj-cx", alias: "exited-cx", workspace_path: workDir });
    return { dir, store, relay, sender, peer, workDir, writeConfig, auditLines, calls: () => readCalls(capturePath) };
  }

  const resumeCalls = (t) => t.calls().filter((c) => c.args[0] === "exec" && c.args[1] === "resume");

  it("does not resume when the switch is off (default), keeps the message queued and does not push it again", async () => {
    const t = makeCodex();
    try {
      const r1 = await t.relay.send({ from_peer_id: t.sender.peer_id, to: t.peer.peer_id, body: "wake codex" });
      assert.equal(r1.push_succeeded, false);
      assert.equal(r1.message.status, "queued");
      assert.match(r1.warning ?? "", QUEUED_RE);
      assert.equal(resumeCalls(t).length, 0);
      assert.deepEqual(t.auditLines(), []);
      assert.equal(t.store.getDeliveryLogs(r1.message.msg_id).some((l) => l.outcome === "failed"), false);

      const callsBefore = t.calls().length;
      for (let i = 0; i < 3; i++) assert.deepEqual(await t.relay.flushPending("codex"), []);
      assert.equal(t.calls().length, callsBefore, "flush 不能再次启动任何进程");
      assert.equal(t.store.getMessageById(r1.message.msg_id).status, "queued");
    } finally {
      t.store.close();
    }
  });

  it("treats a broken config file as off", async () => {
    const t = makeCodex();
    try {
      fs.writeFileSync(path.join(t.dir, "config.json"), "{ not json");
      const r = await t.relay.send({ from_peer_id: t.sender.peer_id, to: t.peer.peer_id, body: "wake codex" });
      assert.equal(r.message.status, "queued");
      assert.equal(resumeCalls(t).length, 0);
      assert.deepEqual(t.auditLines(), []);
    } finally {
      t.store.close();
    }
  });

  it("resumes and writes an audit line with permission_mode codex-config when the switch is on", async () => {
    const t = makeCodex();
    try {
      t.writeConfig({ allow_headless_resume: true });
      const r = await t.relay.send({ from_peer_id: t.sender.peer_id, to: t.peer.peer_id, body: "wake codex" });
      assert.equal(r.push_succeeded, true, r.warning);
      assert.equal(resumeCalls(t).length, 1);
      assert.equal(resumeCalls(t)[0].args[2], TID);
      const lines = t.auditLines();
      assert.equal(lines.length, 1);
      assert.equal(lines[0].event, "headless_resume");
      assert.equal(lines[0].agent_kind, "codex");
      assert.equal(lines[0].permission_mode, "codex-config");
      assert.equal(lines[0].from, "antigravity:proj-cx/lead");
      assert.equal(lines[0].from_peer_id, t.sender.peer_id);
      assert.equal(lines[0].to_peer_id, t.peer.peer_id);
      assert.equal(lines[0].workspace, t.workDir);
      assert.equal(lines[0].msg_id, r.message.msg_id);
    } finally {
      t.store.close();
    }
  });

  it("does not resume when the audit log cannot be written", async () => {
    const t = makeCodex();
    try {
      t.writeConfig({ allow_headless_resume: true });
      fs.writeFileSync(path.join(t.dir, "logs"), "not a directory");
      const r = await t.relay.send({ from_peer_id: t.sender.peer_id, to: t.peer.peer_id, body: "no audit, no resume" });
      assert.equal(r.push_succeeded, false);
      assert.equal(r.message.status, "queued");
      assert.equal(resumeCalls(t).length, 0);
    } finally {
      t.store.close();
    }
  });
});
