// Antigravity 归档自动隐藏（2026-12-01）的测试。agy 的本机数据一律用临时目录模拟，不碰真实 ~/.gemini。
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { AdapterRegistry, NuntiaRelay, NuntiaStore, readAntigravityConversationState } from "../dist/core.mjs";

function createTempEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nuntia-agy-archive-"));
  const gemini = path.join(dir, "gemini");
  const data = path.join(gemini, "antigravity");
  fs.mkdirSync(path.join(data, "conversations"), { recursive: true });
  fs.mkdirSync(path.join(data, "annotations"), { recursive: true });
  return {
    dir,
    gemini,
    data,
    dbPath: path.join(dir, "nuntia.db"),
    blobsDir: path.join(dir, "blobs"),
    /** 造一个 agy 对话：exists=false 表示文件不在；archived=true 写 annotations */
    conv(id, { exists = true, archived = false, title = "t" } = {}) {
      if (exists) fs.writeFileSync(path.join(data, "conversations", `${id}.db`), "");
      const ann = archived
        ? `title:"${title}"  archived:true  archival_status_timestamp:{seconds:1796105001  nanos:1}`
        : `title:"${title}"  last_user_view_time:{seconds:1  nanos:2}`;
      fs.writeFileSync(path.join(data, "annotations", `${id}.pbtxt`), ann);
    },
    setArchived(id, archived) {
      this.conv(id, { exists: true, archived });
    },
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe("readAntigravityConversationState", () => {
  it("gone / archived / active / 未知", () => {
    const env = createTempEnv();
    try {
      env.conv("aaaa-1", { archived: true });
      env.conv("bbbb-2");
      env.conv("cccc-3", { exists: false });
      // 只是标题里出现 archived:true 字样，不算归档
      fs.writeFileSync(path.join(env.data, "conversations", "dddd-4.db"), "");
      fs.writeFileSync(path.join(env.data, "annotations", "dddd-4.pbtxt"), `title:"notes about archived:truex"`);
      assert.equal(readAntigravityConversationState("aaaa-1", env.data), "archived");
      assert.equal(readAntigravityConversationState("bbbb-2", env.data), "active");
      assert.equal(readAntigravityConversationState("cccc-3", env.data), "gone");
      assert.equal(readAntigravityConversationState("dddd-4", env.data), "active");
      assert.equal(readAntigravityConversationState("no-annotation", env.data), "gone");
      assert.equal(readAntigravityConversationState("../evil", env.data), null, "不像对话 id 的不读");
      assert.equal(readAntigravityConversationState("aaaa-1", path.join(env.dir, "missing")), null, "目录不在时未知");
    } finally {
      env.cleanup();
    }
  });
});

describe("归档的 agy 对话：同步标记、投递只入队、取消归档后恢复", () => {
  it("发给 archived 的消息不推送、flush 不重选；取消归档后同步恢复 idle、别名保留、标记清掉", async () => {
    const env = createTempEnv();
    const store = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
    const pushed = [];
    const adapter = {
      kind: "antigravity",
      canPush: () => true,
      async push(peer) {
        pushed.push(peer.peer_id);
        return { ok: true, channel: "mock:agy" };
      },
    };
    const reader = (id) => readAntigravityConversationState(id, env.data);
    const relay = new NuntiaRelay({ store, adapters: new AdapterRegistry([adapter]), antigravityStateReader: reader });
    try {
      env.conv("conv-arch", { archived: true });
      env.conv("conv-live");
      const sender = relay.registerPeer({ agent_kind: "claude", native_id: "arch-sender", project_name: "P", alias: "s" });
      const arch = relay.registerPeer({ agent_kind: "antigravity", native_id: "conv-arch", project_name: "P", alias: "Old-Lead" });
      relay.registerPeer({ agent_kind: "antigravity", native_id: "conv-live", project_name: "P", alias: "live" });

      const counts = relay.syncAntigravityArchiveStates();
      assert.equal(counts.archived, 1);
      assert.equal(store.getPeerById(arch.peer_id).status, "archived");
      const visible = store.listPeers({ exclude_statuses: ["archived", "gone"] }).map((p) => p.alias);
      assert.ok(!visible.includes("Old-Lead") && visible.includes("live"));

      const res = await relay.send({ from_peer_id: sender.peer_id, to: arch.peer_id, body: "hi" });
      assert.equal(res.push_attempted, false);
      assert.equal(res.message.status, "queued");
      assert.match(res.warning, /archived/);
      assert.deepEqual(pushed, []);
      assert.match(store.getMessageById(res.message.msg_id).last_error, /^target-inactive: /);
      await relay.flushPending("antigravity");
      assert.deepEqual(pushed, [], "flush 不重选");

      // 用户在 agy 里取消归档（hook 可能先把 status 改回 active）
      env.setArchived("conv-arch", false);
      store.setPeerStatus(arch.peer_id, "active");
      relay.syncAntigravityArchiveStates();
      const back = store.getPeerById(arch.peer_id);
      assert.equal(back.alias, "Old-Lead", "别名保留");
      assert.notEqual(back.status, "archived");
      assert.equal(store.getMessageById(res.message.msg_id).last_error, null, "标记清掉");
      await relay.flushPending("antigravity");
      assert.deepEqual(pushed, [arch.peer_id], "恢复后 flush 推出去");

      // 对话文件被删：gone
      fs.rmSync(path.join(env.data, "conversations", "conv-arch.db"));
      relay.syncAntigravityArchiveStates();
      assert.equal(store.getPeerById(arch.peer_id).status, "gone");
    } finally {
      relay.close();
      env.cleanup();
    }
  });

  it("读不出状态时什么都不改", () => {
    const env = createTempEnv();
    const store = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
    const relay = new NuntiaRelay({ store, adapters: new AdapterRegistry([]), antigravityStateReader: () => null });
    try {
      const p = relay.registerPeer({ agent_kind: "antigravity", native_id: "unk-1", project_name: "P", alias: "u" });
      assert.deepEqual(relay.syncAntigravityArchiveStates(), { archived: 0, gone: 0, restored: 0 });
      assert.equal(store.getPeerById(p.peer_id).status, "active");
    } finally {
      relay.close();
      env.cleanup();
    }
  });
});

describe("MCP list_peers 和 CLI prune 的 archived / gone", () => {
  function childEnv(env) {
    return {
      ...process.env,
      NUNTIA_HOME: env.dir,
      NUNTIA_DB_PATH: env.dbPath,
      NUNTIA_GEMINI_HOME: env.gemini,
      NUNTIA_ANTIGRAVITY_DATA_DIR: env.data,
      CLAUDE_CONFIG_DIR: path.join(env.dir, "claude-cfg"),
      CODEX_HOME: path.join(env.dir, "codex-home"),
    };
  }

  function seed(env) {
    env.conv("m-arch", { archived: true });
    env.conv("m-gone", { exists: false });
    env.conv("m-live");
    const store = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
    for (const [id, alias] of [["m-arch", "arch"], ["m-gone", "gone"], ["m-live", "live"]]) {
      store.upsertPeer({ agent_kind: "antigravity", native_id: id, project_name: "P", alias });
    }
    store.close();
  }

  it("list_peers 默认隐藏 archived / gone，include_archived:true 才显示", async () => {
    const env = createTempEnv();
    seed(env);
    const child = spawn(process.execPath, [path.resolve("dist/mcp-server.mjs")], { env: childEnv(env), stdio: ["pipe", "pipe", "pipe"] });
    const responses = [];
    let buf = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (c) => {
      buf += c;
      let i;
      while ((i = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line) responses.push(JSON.parse(line));
      }
    });
    const rpc = (o) => child.stdin.write(`${JSON.stringify(o)}\n`);
    const wait = async (id) => {
      const end = Date.now() + 8000;
      while (Date.now() < end && !responses.some((r) => r.id === id)) await new Promise((r) => setTimeout(r, 25));
      return responses.find((r) => r.id === id);
    };
    try {
      rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "0" } } });
      rpc({ jsonrpc: "2.0", method: "notifications/initialized" });
      rpc({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "nuntia_list_peers", arguments: { agent_kind: "antigravity", include_projects: false } } });
      const def = JSON.parse((await wait(2)).result.content[0].text);
      assert.deepEqual(def.peers.map((p) => p.alias), ["live"]);
      rpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "nuntia_list_peers", arguments: { agent_kind: "antigravity", include_projects: false, include_archived: true } } });
      const all = JSON.parse((await wait(3)).result.content[0].text);
      const byAlias = Object.fromEntries(all.peers.map((p) => [p.alias, p.status]));
      assert.equal(byAlias.arch, "archived");
      assert.equal(byAlias.gone, "gone");
      assert.ok(byAlias.live);
    } finally {
      const exited = new Promise((r) => child.once("exit", r));
      child.kill();
      await exited;
      env.cleanup();
    }
  });

  it("peers prune --archived / --gone 只挑对应状态，不看时间；默认只预览", () => {
    const env = createTempEnv();
    try {
      seed(env);
      const run = (args) => spawnSync(process.execPath, [path.resolve("dist/cli.mjs"), ...args], { env: childEnv(env), encoding: "utf8" });
      const a = run(["peers", "prune", "--archived"]);
      assert.equal(a.status, 0, a.stderr);
      assert.deepEqual(JSON.parse(a.stdout).peers.map((p) => p.qualified_alias), ["antigravity:P/arch"]);
      const g = run(["peers", "prune", "--gone", "--archived"]);
      assert.equal(JSON.parse(g.stdout).count, 2);
      // 加了 --older-than 时两个条件都要满足：刚登记的不算旧
      const o = run(["peers", "prune", "--archived", "--older-than", "1d"]);
      assert.equal(JSON.parse(o.stdout).count, 0);
      const bad = run(["peers", "prune", "--archived=yes"]);
      assert.notEqual(bad.status, 0);
      const store = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
      try {
        assert.equal(store.listPeers({}).length, 3, "预览不删");
      } finally {
        store.close();
      }
    } finally {
      env.cleanup();
    }
  });
});
