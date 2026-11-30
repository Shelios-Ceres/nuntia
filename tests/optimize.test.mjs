// Claude/Antigravity 优化（2026-11-30，B2–B7 和 A 类验收的补充修复）的测试。
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  AdapterRegistry,
  assertSpawnWorkspaceAllowed,
  assertSpawnWorkspaceNotProtected,
  MAX_BROADCAST_TOTAL_BYTES,
  MAX_CALL_PAYLOAD_BYTES,
  NuntiaRelay,
  NuntiaStore,
} from "../dist/core.mjs";

function createTempEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nuntia-optimize-"));
  return {
    dir,
    dbPath: path.join(dir, "nuntia.db"),
    blobsDir: path.join(dir, "blobs"),
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function withEnv(vars, fn) {
  const saved = {};
  for (const k of Object.keys(vars)) saved[k] = process.env[k];
  try {
    for (const [k, v] of Object.entries(vars)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    return fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

describe("B6：受保护目录取默认位置和环境变量位置的并集", () => {
  it("设了 CODEX_HOME / CLAUDE_CONFIG_DIR 之后，默认的 ~/.codex、~/.claude 仍然受保护", () => {
    const env = createTempEnv();
    try {
      const codexHome = path.join(env.dir, "codex-home");
      const claudeHome = path.join(env.dir, "claude-home");
      withEnv({ CODEX_HOME: codexHome, CLAUDE_CONFIG_DIR: claudeHome }, () => {
        for (const p of [
          path.join(os.homedir(), ".codex"),
          path.join(os.homedir(), ".codex", "sub"),
          path.join(os.homedir(), ".claude"),
          codexHome,
          path.join(claudeHome, "x"),
        ]) {
          assert.throws(() => assertSpawnWorkspaceNotProtected(p), /refused/, p);
        }
      });
    } finally {
      env.cleanup();
    }
  });
});

describe("B4：家目录、它的上级、盘符根目录登记成项目时只放行本身", () => {
  it("家目录是已知项目时，家目录下的子目录不再因此被放行；普通项目照旧放行子目录", () => {
    const home = os.homedir();
    const cfg = { spawn: { allow_elevated_permission_modes: false, workspace_roots: [] }, delivery: { allow_headless_resume: false } };
    assert.throws(
      () => assertSpawnWorkspaceAllowed(path.join(home, "some-project", "sub"), [home], cfg),
      /outside the allowed locations/,
    );
    const root = path.parse(process.cwd()).root;
    assert.throws(
      () => assertSpawnWorkspaceAllowed(path.join(root, "anything", "deep"), [root], cfg),
      /outside the allowed locations|refused/,
    );
    const proj = path.join(home, "some-project");
    assert.doesNotThrow(() => assertSpawnWorkspaceAllowed(path.join(proj, "sub"), [home, proj], cfg));
    // 配置的 workspace_roots 不受影响：显式写了盘符根目录，照样放行下面的目录
    const cfgRoots = { ...cfg, spawn: { ...cfg.spawn, workspace_roots: [root] } };
    assert.doesNotThrow(() => assertSpawnWorkspaceAllowed(path.join(root, "anything", "deep"), [], cfgRoots));
  });
});

describe("B7：单次调用的总大小上限", () => {
  it("正文加附件超过上限的 send / spawn 被拒，广播按收件人数算总量", async () => {
    const env = createTempEnv();
    const store = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
    const relay = new NuntiaRelay({ store, adapters: new AdapterRegistry([]) });
    try {
      const sender = relay.registerPeer({ agent_kind: "claude", native_id: "size-sender", project_name: "P", alias: "s" });
      const peers = [];
      for (let i = 0; i < 12; i += 1) {
        peers.push(relay.registerPeer({ agent_kind: "claude", native_id: `size-r${i}`, project_name: "P", alias: `r${i}` }));
      }
      const mb = "x".repeat(1024 * 1024);
      // 9 个 1 MB 附件：每个字段都没超，合起来超过 8 MB
      const attachments = Array.from({ length: 9 }, (_, i) => ({ kind: "snippet", label: `a${i}`, content: mb }));
      await assert.rejects(
        relay.send({ from_peer_id: sender.peer_id, to: peers[0].peer_id, body: "hi", attachments, delivery_mode: "queue" }),
        /Message too large/,
      );
      await assert.rejects(
        relay.spawn({ from_peer_id: sender.peer_id, agent_kind: "claude", prompt: "x", attachments }),
        /Message too large/,
      );
      // 3 MB × 12 个收件人 = 36 MB，超过广播总量上限
      const three = Array.from({ length: 3 }, (_, i) => ({ kind: "snippet", label: `b${i}`, content: mb }));
      await assert.rejects(
        relay.broadcast({ from_peer_id: sender.peer_id, project: "P", body: "hi", attachments: three, delivery_mode: "queue" }),
        /Broadcast too large/,
      );
      assert.equal(store.db.prepare(`SELECT COUNT(*) AS n FROM messages`).get().n, 0, "被拒时一条消息都不写");
      // 不超的照常发
      const ok = await relay.send({ from_peer_id: sender.peer_id, to: peers[0].peer_id, body: "small", delivery_mode: "queue" });
      assert.equal(ok.message.status, "queued");
      assert.ok(MAX_CALL_PAYLOAD_BYTES < MAX_BROADCAST_TOTAL_BYTES);
    } finally {
      relay.close();
      env.cleanup();
    }
  });
});

describe("A2 补充：工作目录不可用而没恢复的消息，开关开着也不被 flush 反复重选", () => {
  it("headless-resume-skipped 前缀一律跳过；开关关闭推迟的消息只在 excludeHeadlessDeferred 时跳过", () => {
    const env = createTempEnv();
    const store = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
    try {
      const from = store.upsertPeer({ agent_kind: "claude", native_id: "f", project_name: "P" });
      const to = store.upsertPeer({ agent_kind: "claude", native_id: "t", project_name: "P" });
      const mk = (lastError) => {
        const m = store.createMessage({
          from_peer_id: from.peer_id, to_peer_id: to.peer_id, delivery_mode: "wake", subject: "s",
          body_verbatim: "b", attachments: [], requires_reply: false, expects_ack: true, hop_count: 0, loop_guard_triggered: false,
        });
        store.db.prepare(`UPDATE messages SET last_error = ? WHERE msg_id = ?`).run(lastError, m.msg_id);
        return m.msg_id;
      };
      const skipped = mk("headless-resume-skipped: 工作目录不存在");
      const deferred = mk("headless-resume-deferred: 开关关闭");
      const plain = mk(null);
      const ids = (opts) => store.getPendingWakeMessages("claude", 20, opts).map((m) => m.msg_id);
      assert.deepEqual(ids(undefined).sort(), [deferred, plain].sort());
      assert.deepEqual(ids({ excludeHeadlessDeferred: true }), [plain]);
      assert.ok(!ids(undefined).includes(skipped));
    } finally {
      store.close();
      env.cleanup();
    }
  });
});

describe("A1 补充：同步时报来的时间不能晚于现在", () => {
  it("未来的 last_seen_at 被截到当前时间", () => {
    const env = createTempEnv();
    const store = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
    try {
      const future = new Date(Date.now() + 10 * 86_400_000).toISOString();
      const p = store.upsertPeer({ agent_kind: "claude", native_id: "future-1", project_name: "P", last_seen_at: future });
      assert.ok(Date.parse(p.last_seen_at) <= Date.now());
    } finally {
      store.close();
      env.cleanup();
    }
  });
});

function startMcp(env) {
  const child = spawn(process.execPath, [path.resolve("dist/mcp-server.mjs")], {
    env: {
      ...process.env,
      NUNTIA_HOME: env.dir,
      NUNTIA_DB_PATH: env.dbPath,
      // 不让测试去同步本机真实的 Claude / Codex 会话
      CLAUDE_CONFIG_DIR: path.join(env.dir, "claude-cfg"),
      CODEX_HOME: path.join(env.dir, "codex-home"),
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const responses = [];
  let buffer = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (line) responses.push(JSON.parse(line));
    }
  });
  const rpc = (obj) => child.stdin.write(`${JSON.stringify(obj)}\n`);
  const waitFor = async (id) => {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && !responses.some((r) => r.id === id)) {
      await new Promise((r) => setTimeout(r, 25));
    }
    return responses.find((r) => r.id === id);
  };
  rpc({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "0" } },
  });
  rpc({ jsonrpc: "2.0", method: "notifications/initialized" });
  let nextId = 10;
  return {
    async call(name, args) {
      const id = nextId++;
      rpc({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
      const resp = await waitFor(id);
      assert.ok(resp, `no response for ${name}`);
      return JSON.parse(resp.result.content[0].text);
    },
    async close() {
      // 等子进程真正退出再删临时目录，否则 Windows 上库文件还被占着
      const exited = new Promise((r) => child.once("exit", r));
      child.kill();
      await exited;
    },
  };
}

describe("B5 / A3：nuntia_list_peers 精简输出", () => {
  it("spawnable_projects 不列 t3code 和目录已不存在的项目；native_project_id 与路径相同时不重复；include_projects:false 不返回项目", async () => {
    const env = createTempEnv();
    const liveDir = path.join(env.dir, "live-proj");
    fs.mkdirSync(liveDir);
    const store = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
    store.upsertProject({ project_name: "Live", agent_kind: "claude", native_project_id: liveDir, workspace_path: liveDir });
    store.upsertProject({ project_name: "Gone", agent_kind: "claude", native_project_id: "x", workspace_path: path.join(env.dir, "gone") });
    store.upsertProject({ project_name: "Legacy", agent_kind: "t3code", native_project_id: "t", workspace_path: liveDir });
    store.upsertProject({ project_name: "AgyGlobal", agent_kind: "antigravity", native_project_id: "agy-uuid", workspace_path: "" });
    store.upsertPeer({ agent_kind: "antigravity", native_id: "agy-1", project_name: "AgyGlobal", alias: "a" });
    store.close();
    const mcp = startMcp(env);
    try {
      const full = await mcp.call("nuntia_list_peers", { agent_kind: "antigravity" });
      assert.equal(full.count, 1);
      // agent_kind 过滤也作用在项目上
      assert.deepEqual(full.spawnable_projects.map((p) => p.project_name), ["AgyGlobal"]);
      assert.equal(full.spawnable_projects[0].native_project_id, "agy-uuid");

      const all = await mcp.call("nuntia_list_peers", {});
      const names = all.spawnable_projects.map((p) => p.project_name).sort();
      assert.deepEqual(names, ["AgyGlobal", "Live"]);
      const live = all.spawnable_projects.find((p) => p.project_name === "Live");
      assert.equal("native_project_id" in live, false, "和 workspace_path 相同时不重复返回");

      const slim = await mcp.call("nuntia_list_peers", { agent_kind: "antigravity", include_projects: false });
      assert.equal(slim.count, 1);
      assert.equal("spawnable_projects" in slim, false);
    } finally {
      await mcp.close();
      env.cleanup();
    }
  });
});

describe("B3：nuntia peers prune / remove", () => {
  function runCli(env, args) {
    const r = spawnSync(process.execPath, [path.resolve("dist/cli.mjs"), ...args], {
      env: {
        ...process.env,
        NUNTIA_HOME: env.dir,
        NUNTIA_DB_PATH: env.dbPath,
        CLAUDE_CONFIG_DIR: path.join(env.dir, "claude-cfg"),
        CODEX_HOME: path.join(env.dir, "codex-home"),
      },
      encoding: "utf8",
    });
    return r;
  }

  function seedPeers(env) {
    const store = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
    const old = new Date(Date.now() - 30 * 86_400_000).toISOString();
    const sender = store.upsertPeer({ agent_kind: "antigravity", native_id: "fresh-sender", project_name: "P", alias: "fresh" });
    const stale = store.upsertPeer({ agent_kind: "antigravity", native_id: "stale-1", project_name: "P", alias: "stale" });
    const activeOld = store.upsertPeer({ agent_kind: "antigravity", native_id: "active-old", project_name: "P", alias: "busy", status: "active" });
    store.db.prepare(`UPDATE peers SET last_seen_at = ? WHERE peer_id IN (?, ?)`).run(old, stale.peer_id, activeOld.peer_id);
    const m = store.createMessage({
      from_peer_id: sender.peer_id, to_peer_id: stale.peer_id, delivery_mode: "queue", subject: "s",
      body_verbatim: "pending", attachments: [], requires_reply: false, expects_ack: true, hop_count: 0, loop_guard_triggered: false,
    });
    store.close();
    return { sender, stale, activeOld, msgId: m.msg_id };
  }

  it("prune 默认只预览；--yes 才删，先备份；发给被删 peer 的待投消息改成 failed；只按时间判断", () => {
    const env = createTempEnv();
    try {
      const s = seedPeers(env);
      const preview = runCli(env, ["peers", "prune", "--older-than", "14d"]);
      assert.equal(preview.status, 0, preview.stderr);
      const pv = JSON.parse(preview.stdout);
      assert.equal(pv.mode, "preview");
      assert.deepEqual(pv.peers.map((p) => p.peer_id).sort(), [s.activeOld.peer_id, s.stale.peer_id].sort());
      assert.equal(pv.pending_messages_to_fail, 1);
      let check = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
      assert.ok(check.getPeerById(s.stale.peer_id), "预览不改库");
      check.close();

      const applied = runCli(env, ["peers", "prune", "--older-than", "14d", "--yes"]);
      assert.equal(applied.status, 0, applied.stderr);
      const ap = JSON.parse(applied.stdout);
      assert.equal(ap.mode, "applied");
      assert.equal(ap.removed, 2);
      assert.equal(ap.failed_messages, 1);
      assert.ok(fs.existsSync(ap.backup), "执行前有备份");
      check = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
      assert.equal(check.getPeerById(s.stale.peer_id), null);
      assert.equal(check.getPeerById(s.activeOld.peer_id), null, "很久没活动的 peer 即使 status 还是 active 也会删");
      assert.ok(check.getPeerById(s.sender.peer_id), "新的 peer 不删");
      const msg = check.getMessageById(s.msgId);
      assert.equal(msg.status, "failed");
      assert.match(msg.last_error, /removed/);
      check.close();
    } finally {
      env.cleanup();
    }
  });

  it("remove 只认完整 peer_id 或精确地址；--older-than 写错时报错", () => {
    const env = createTempEnv();
    try {
      const s = seedPeers(env);
      const bad = runCli(env, ["peers", "remove", "stale"]);
      assert.notEqual(bad.status, 0);
      const pv = runCli(env, ["peers", "remove", "@antigravity:P/stale"]);
      assert.equal(pv.status, 0, pv.stderr);
      assert.equal(JSON.parse(pv.stdout).peers[0].peer_id, s.stale.peer_id);
      const ap = runCli(env, ["peers", "remove", s.stale.peer_id, "--yes"]);
      assert.equal(ap.status, 0, ap.stderr);
      assert.equal(JSON.parse(ap.stdout).removed, 1);
      const badSpec = runCli(env, ["peers", "prune", "--older-than", "2weeks"]);
      assert.notEqual(badSpec.status, 0);
    } finally {
      env.cleanup();
    }
  });
});
