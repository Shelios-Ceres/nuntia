import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
  AdapterRegistry,
  DELIVERY_LEASE_MS,
  NuntiaRelay,
  NuntiaStore,
} from "../dist/core.mjs";

// 发布前审查 C 节（正确性）的回归测试。
// 全部用临时目录里的库和 NUNTIA_HOME，不读也不写用户本机的 ~/.nuntia。
// 并发相关的用例用两个 store（或多个子进程）打开同一个临时库来模拟。

function createTempEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nuntia-correctness-"));
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "nuntia-correctness-ws-"));
  return {
    dir,
    ws,
    dbPath: path.join(dir, "nuntia.db"),
    blobsDir: path.join(dir, "blobs"),
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(ws, { recursive: true, force: true });
    },
  };
}

const openStore = (env) => new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function seedMessages(store, count) {
  const from = store.upsertPeer({ agent_kind: "claude", native_id: "from-1", project_name: "P" });
  const to = store.upsertPeer({ agent_kind: "codex", native_id: "to-1", project_name: "P" });
  const messages = [];
  for (let i = 0; i < count; i += 1) {
    messages.push(
      store.createMessage({
        from_peer_id: from.peer_id,
        to_peer_id: to.peer_id,
        delivery_mode: "wake",
        subject: `s${i}`,
        body_verbatim: `body ${i}`,
        attachments: [],
        requires_reply: false,
        expects_ack: true,
        hop_count: 0,
        loop_guard_triggered: false,
      }),
    );
  }
  return { from, to, messages };
}

const messageCount = (store) =>
  Number(store.db.prepare(`SELECT COUNT(*) AS n FROM messages`).get().n);

describe("#4 spawn: alias conflict at registration time", () => {
  let env;
  let prevHome;
  before(() => {
    prevHome = process.env.NUNTIA_HOME;
  });
  after(() => {
    if (prevHome === undefined) delete process.env.NUNTIA_HOME;
    else process.env.NUNTIA_HOME = prevHome;
    env?.cleanup();
  });

  function setup(spawnImpl) {
    env = createTempEnv();
    process.env.NUNTIA_HOME = env.dir;
    fs.writeFileSync(
      path.join(env.dir, "config.json"),
      JSON.stringify({ spawn: { workspace_roots: [env.ws] } }),
      "utf8",
    );
    const store = openStore(env);
    const other = openStore(env);
    const state = { canSpawn: true, seq: 1 };
    const adapter = {
      kind: "claude",
      canPush: () => false,
      async push() {
        return { ok: false, channel: "mock:claude" };
      },
      canSpawn: () => state.canSpawn,
      async spawn(params) {
        return spawnImpl(params, other, state);
      },
    };
    const relay = new NuntiaRelay({ store, adapters: new AdapterRegistry([adapter]) });
    const lead = relay.registerPeer({
      agent_kind: "claude",
      native_id: "lead-1",
      project_name: "Proj",
      alias: "Lead",
    });
    return { store, other, relay, lead, state };
  }

  const spawnInput = (lead, extra = {}) => ({
    from_peer_id: lead.peer_id,
    agent_kind: "claude",
    workspace_path: env.ws,
    prompt: "do it",
    ...extra,
  });

  it("falls back to an auto-numbered alias and still completes the spawn", async () => {
    const { store, other, relay, lead } = setup(async (params, otherStore, state) => {
      // 预检之后、登记之前，另一个进程把别名占了
      otherStore.upsertPeer({
        agent_kind: "claude",
        native_id: "squatter",
        project_name: params.project_name,
        alias: params.alias,
      });
      return { ok: true, native_id: `cc-${state.seq++}`, channel: "mock:spawn" };
    });
    try {
      const res = await relay.spawn(spawnInput(lead, { alias: "worker" }));
      assert.equal(res.succeeded, true);
      assert.equal(res.spawn.status, "completed");
      assert.ok(res.new_peer);
      assert.notEqual(res.new_peer.alias.toLowerCase(), "worker");
      assert.match(res.warning ?? "", /worker.*taken/);
      const msg = store.getMessageById(res.message.msg_id);
      assert.equal(msg.to_peer_id, res.new_peer.peer_id);
      assert.notEqual(msg.to_peer_id, "claude:spawning");
      assert.equal(msg.status, "delivered");
    } finally {
      store.close();
      other.close();
    }
  });

  it("a conflicting request does not block the rest of a flushPendingSpawns batch", async () => {
    let calls = 0;
    const { store, other, relay, lead, state } = setup(async (params, otherStore) => {
      calls += 1;
      if (calls === 1) {
        otherStore.upsertPeer({
          agent_kind: "claude",
          native_id: "squatter",
          project_name: params.project_name,
          alias: params.alias,
        });
      }
      return { ok: true, native_id: `cc-${calls}`, channel: "mock:spawn" };
    });
    try {
      state.canSpawn = false; // 只入队，不立即执行
      const a = await relay.spawn(spawnInput(lead, { alias: "first", prompt: "one" }));
      const b = await relay.spawn(spawnInput(lead, { alias: "second", prompt: "two" }));
      assert.equal(a.executed, false);
      assert.equal(b.executed, false);
      state.canSpawn = true;
      const results = await relay.flushPendingSpawns("claude");
      assert.equal(results.length, 2);
      assert.deepEqual(
        results.map((r) => r.spawn.status),
        ["completed", "completed"],
      );
      for (const id of [a.spawn.spawn_id, b.spawn.spawn_id]) {
        assert.equal(store.getSpawnRequest(id).status, "completed");
      }
    } finally {
      store.close();
      other.close();
    }
  });

  it("never leaves the request stuck in spawning when registration fails outright", async () => {
    const { store, other, relay, lead } = setup(async () => ({
      ok: true,
      native_id: "bad\nid", // 含控制字符：upsertPeer 一定拒绝
      channel: "mock:spawn",
    }));
    try {
      const res = await relay.spawn(spawnInput(lead));
      assert.equal(res.succeeded, false);
      assert.equal(res.spawn.status, "failed");
      assert.match(res.warning ?? "", /could not finish registering/);
      assert.equal(store.getSpawnRequest(res.spawn.spawn_id).status, "failed");
    } finally {
      store.close();
      other.close();
    }
  });

  it("rejects an invalid effort before creating any message", async () => {
    const { store, other, relay, lead } = setup(async () => ({
      ok: true,
      native_id: "cc-x",
      channel: "mock:spawn",
    }));
    try {
      const before = messageCount(store);
      await assert.rejects(
        relay.spawn(spawnInput(lead, { effort: "ludicrous" })),
        /Invalid reasoning effort/,
      );
      assert.equal(messageCount(store), before);
    } finally {
      store.close();
      other.close();
    }
  });
});

describe("#5 broadcast filters before truncating", () => {
  it("reaches project / tag matches that fall outside the 200 most recent peers", async () => {
    const env = createTempEnv();
    const store = openStore(env);
    try {
      const relay = new NuntiaRelay({ store, adapters: new AdapterRegistry([]) });
      const sender = relay.registerPeer({
        agent_kind: "claude",
        native_id: "sender",
        project_name: "Lead",
        alias: "sender",
      });
      // 目标先建（last_seen 更早），后面再建 210 个别的项目的 peer，把它们挤出前 200 名
      for (let i = 0; i < 3; i += 1) {
        store.upsertPeer({
          agent_kind: "codex",
          native_id: `target-${i}`,
          project_name: "Target",
          tags: i < 2 ? ["rare"] : [],
        });
      }
      await sleep(15);
      for (let i = 0; i < 210; i += 1) {
        store.upsertPeer({ agent_kind: "codex", native_id: `noise-${i}`, project_name: "Noise" });
      }
      assert.equal(store.listPeers({ limit: 200 }).some((p) => p.project_name === "Target"), false);

      const byProject = await relay.broadcast({
        from_peer_id: sender.peer_id,
        project: "target", // 不分大小写
        body: "hi",
        delivery_mode: "queue",
      });
      assert.equal(byProject.recipient_count, 3);

      const byTag = await relay.broadcast({
        from_peer_id: sender.peer_id,
        tag: "RARE",
        body: "hi",
        delivery_mode: "queue",
      });
      assert.equal(byTag.recipient_count, 2);

      // project 是精确匹配，不是子串
      await assert.rejects(
        relay.broadcast({ from_peer_id: sender.peer_id, project: "targ", body: "hi", delivery_mode: "queue" }),
        /No matching recipients/,
      );
    } finally {
      store.close();
      env.cleanup();
    }
  });
});

describe("#6 concurrent auto-numbered aliases", () => {
  it("several processes registering into one project never collide on UNIQUE", async () => {
    const env = createTempEnv();
    const init = openStore(env); // 先建好库和表，避免首次建库本身的竞争
    init.close();
    const worker = path.resolve("tests/alias-race-worker.mjs");
    const run = (prefix) =>
      new Promise((resolve) => {
        const child = spawn(
          process.execPath,
          [worker, env.dbPath, env.blobsDir, "Shared", prefix, "20"],
          { env: { ...process.env, NUNTIA_HOME: env.dir }, stdio: ["ignore", "pipe", "pipe"] },
        );
        let out = "";
        let err = "";
        child.stdout.on("data", (d) => (out += d));
        child.stderr.on("data", (d) => (err += d));
        child.on("close", (code) => resolve({ code, out, err }));
      });
    try {
      const results = await Promise.all(["w1", "w2", "w3", "w4"].map(run));
      for (const r of results) assert.equal(r.code, 0, `${r.out}${r.err}`);
      const store = openStore(env);
      try {
        const peers = store.listPeers({ project_exact: "Shared", unlimited: true });
        assert.equal(peers.length, 80);
        assert.equal(new Set(peers.map((p) => p.alias.toLowerCase())).size, 80);
      } finally {
        store.close();
      }
    } finally {
      env.cleanup();
    }
  });

  it("an explicit alias that is already taken still fails (and rolls back cleanly)", () => {
    const env = createTempEnv();
    const s1 = openStore(env);
    const s2 = openStore(env);
    try {
      s1.upsertPeer({ agent_kind: "claude", native_id: "a", project_name: "P", alias: "dup" });
      assert.throws(
        () => s2.upsertPeer({ agent_kind: "claude", native_id: "b", project_name: "P", alias: "dup" }),
        /already taken/,
      );
      assert.equal(s2.db.isTransaction, false);
      // 失败之后 s2 照常可用
      const ok = s2.upsertPeer({ agent_kind: "claude", native_id: "c", project_name: "P" });
      assert.ok(ok.alias);
    } finally {
      s1.close();
      s2.close();
      env.cleanup();
    }
  });
});

describe("#7 gate opening vs. strict-index backfill on open", () => {
  it("re-reads the gate under the write lock and does not rebuild the index after the gate opened", () => {
    const env = createTempEnv();
    const a = openStore(env); // 关闸，严格索引已建
    const b = openStore(env);
    try {
      const indexExists = (s) =>
        Boolean(
          s.db
            .prepare(`SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_peers_project_alias_strict'`)
            .get(),
        );
      assert.equal(indexExists(a), true);
      b.setAgentScopedAliasesEnabled(true);
      assert.equal(indexExists(a), false);

      // a 的第一次闸门读取是开闸前的旧结果（false）：这是竞态里“检查之后、建索引之前开闸”的窗口
      const real = a.isAgentScopedAliasesEnabled.bind(a);
      let calls = 0;
      a.isAgentScopedAliasesEnabled = () => (calls++ === 0 ? false : real());
      a.ensureAliasGateIndexIfClosed();
      assert.ok(calls >= 2, "gate must be read again inside the transaction");
      assert.equal(indexExists(a), false);
      assert.equal(a.db.isTransaction, false);

      // 开闸状态下，同项目跨 agent 同名可以登记
      a.upsertPeer({ agent_kind: "claude", native_id: "c1", project_name: "P", alias: "same" });
      a.upsertPeer({ agent_kind: "codex", native_id: "x1", project_name: "P", alias: "same" });
    } finally {
      a.close();
      b.close();
      env.cleanup();
    }
  });

  it("still backfills the index when the gate is closed", () => {
    const env = createTempEnv();
    const a = openStore(env);
    try {
      a.db.exec(`DROP INDEX IF EXISTS idx_peers_project_alias_strict;`);
      a.ensureAliasGateIndexIfClosed();
      assert.ok(
        a.db
          .prepare(`SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_peers_project_alias_strict'`)
          .get(),
      );
    } finally {
      a.close();
      env.cleanup();
    }
  });
});

describe("residual races in message delivery", () => {
  it("a late push result cannot modify a message that was reclaimed and re-claimed", async () => {
    const env = createTempEnv();
    const s1 = openStore(env);
    const s2 = openStore(env);
    try {
      const { messages } = seedMessages(s1, 1);
      const id = messages[0].msg_id;
      const token1 = s1.claimMessageForDelivery(id);
      assert.ok(token1);
      assert.equal(s2.claimMessageForDelivery(id), null);

      // 租期过期，别的进程回收后重新认领（令牌是毫秒时间戳，等一下避免和第一次认领同一毫秒）
      await sleep(5);
      const old = new Date(Date.now() - DELIVERY_LEASE_MS - 1000).toISOString();
      s1.db.prepare(`UPDATE messages SET claimed_at = ? WHERE msg_id = ?`).run(old, id);
      assert.equal(s2.reclaimStaleDelivering(DELIVERY_LEASE_MS), 1);
      const token2 = s2.claimMessageForDelivery(id);
      assert.ok(token2);

      // 迟到的结果（旧令牌）不生效
      s1.markMessageFailed(id, "fake", "late failure", token1);
      assert.equal(s1.getMessageById(id).status, "delivering");
      assert.equal(s1.getMessageById(id).last_error, "delivery lease expired; reclaimed");
      s1.markMessageDelivered(id, "fake", undefined, token1);
      assert.equal(s1.getMessageById(id).status, "delivering");

      // 当前持有者的令牌生效
      s2.markMessageDelivered(id, "fake", undefined, token2);
      assert.equal(s1.getMessageById(id).status, "delivered");
    } finally {
      s1.close();
      s2.close();
      env.cleanup();
    }
  });

  it("relay: a push that finishes after its lease was taken over leaves the new claim alone", async () => {
    const env = createTempEnv();
    const s1 = openStore(env);
    const s2 = openStore(env);
    try {
      const { messages } = seedMessages(s1, 1);
      const id = messages[0].msg_id;
      let takeoverToken = null;
      const adapter = {
        kind: "codex",
        canPush: async () => true,
        push: async () => {
          // 推送期间租期过期，另一个进程回收并重新认领
          await sleep(5);
          const old = new Date(Date.now() - DELIVERY_LEASE_MS - 1000).toISOString();
          s2.db.prepare(`UPDATE messages SET claimed_at = ? WHERE msg_id = ?`).run(old, id);
          s2.reclaimStaleDelivering(DELIVERY_LEASE_MS);
          takeoverToken = s2.claimMessageForDelivery(id);
          return { ok: true, channel: "fake" };
        },
      };
      const relay = new NuntiaRelay({ store: s1, adapters: new AdapterRegistry([adapter]) });
      await relay.flushPending("codex");
      assert.ok(takeoverToken);
      const row = s2.getMessageById(id);
      assert.equal(row.status, "delivering");
      assert.equal(row.delivered_at, null);
    } finally {
      s1.close();
      s2.close();
      env.cleanup();
    }
  });

  it("flushPending survives a canPush that throws: that message stays queued, the next one is delivered", async () => {
    const env = createTempEnv();
    const store = openStore(env);
    try {
      const from = store.upsertPeer({ agent_kind: "claude", native_id: "f", project_name: "P" });
      const bad = store.upsertPeer({ agent_kind: "codex", native_id: "bad", project_name: "P" });
      const good = store.upsertPeer({ agent_kind: "codex", native_id: "good", project_name: "P" });
      const mk = (to) =>
        store.createMessage({
          from_peer_id: from.peer_id,
          to_peer_id: to.peer_id,
          delivery_mode: "wake",
          subject: "s",
          body_verbatim: "b",
          attachments: [],
          requires_reply: false,
          expects_ack: true,
          hop_count: 0,
          loop_guard_triggered: false,
        });
      const m1 = mk(bad);
      const m2 = mk(good);
      const pushed = [];
      const adapter = {
        kind: "codex",
        canPush: async (peer) => {
          if (peer.peer_id === bad.peer_id) throw new Error("canPush exploded");
          return true;
        },
        push: async (peer, message) => {
          pushed.push(message.msg_id);
          return { ok: true, channel: "fake" };
        },
      };
      const relay = new NuntiaRelay({ store, adapters: new AdapterRegistry([adapter]) });
      const results = await relay.flushPending("codex");
      assert.deepEqual(pushed, [m2.msg_id]);
      assert.equal(store.getMessageById(m1.msg_id).status, "queued");
      assert.equal(store.getMessageById(m2.msg_id).status, "delivered");
      assert.equal(results.length, 2);
      assert.match(results.find((r) => r.message.msg_id === m1.msg_id).warning ?? "", /canPush threw/);
    } finally {
      store.close();
      env.cleanup();
    }
  });
});

describe("CLI", () => {
  const cli = path.resolve("dist/cli.mjs");

  it("rejects an invalid --mode instead of silently using wake", () => {
    const env = createTempEnv();
    try {
      for (const cmd of [
        ["send", "--to", "x", "--body", "hi"],
        ["broadcast", "--all", "--body", "hi"],
        ["reply", "--msg", "msg_x", "--body", "hi"],
      ]) {
        const r = spawnSync(process.execPath, [cli, ...cmd, "--from", "someone", "--mode", "bogus"], {
          env: { ...process.env, NUNTIA_HOME: env.dir },
          encoding: "utf8",
          timeout: 60_000,
        });
        assert.notEqual(r.status, 0, `${cmd[0]} should fail`);
        assert.match(`${r.stdout}${r.stderr}`, /Invalid --mode "bogus"/, cmd[0]);
      }
      // 合法的值不会被这条校验挡住（后面因为发件人不存在而失败，但不是 --mode 的错）
      const ok = spawnSync(
        process.execPath,
        [cli, "send", "--from", "someone", "--to", "x", "--body", "hi", "--mode", "queue"],
        { env: { ...process.env, NUNTIA_HOME: env.dir }, encoding: "utf8", timeout: 60_000 },
      );
      assert.doesNotMatch(`${ok.stdout}${ok.stderr}`, /Invalid --mode/);
    } finally {
      env.cleanup();
    }
  });

  it("doctor has no side effects: it does not create NUNTIA_HOME or blobs/", () => {
    const env = createTempEnv();
    const home = path.join(env.dir, "never-created");
    try {
      const { NUNTIA_DB_PATH: _ignored, ...parentEnv } = process.env;
      const r = spawnSync(process.execPath, [cli, "doctor"], {
        env: {
          ...parentEnv,
          NUNTIA_HOME: home,
          CODEX_HOME: path.join(env.dir, "codex-home"),
          CLAUDE_CONFIG_DIR: path.join(env.dir, "claude-home"),
        },
        encoding: "utf8",
        timeout: 60_000,
      });
      assert.equal(r.status, 0, r.stderr);
      const report = JSON.parse(r.stdout);
      assert.equal(report.db_exists, false);
      assert.equal(report.antigravity.dispatcher_alive, false);
      assert.equal(fs.existsSync(home), false);
      assert.equal(fs.existsSync(path.join(home, "blobs")), false);
    } finally {
      env.cleanup();
    }
  });
});

describe("MCP input length limits", () => {
  it("rejects oversized body / alias / arrays and still accepts normal input", async () => {
    const env = createTempEnv();
    const child = spawn(process.execPath, [path.resolve("dist/mcp-server.mjs")], {
      env: { ...process.env, NUNTIA_HOME: env.dir, NUNTIA_DB_PATH: env.dbPath },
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
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline && !responses.some((r) => r.id === id)) await sleep(25);
      return responses.find((r) => r.id === id);
    };
    const failed = (resp) => Boolean(resp?.error) || resp?.result?.isError === true;
    let nextId = 10;
    const call = async (name, args) => {
      const id = nextId++;
      rpc({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
      const resp = await waitFor(id);
      assert.ok(resp, `no response for ${name}`);
      return resp;
    };
    try {
      rpc({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "0" } },
      });
      rpc({ jsonrpc: "2.0", method: "notifications/initialized" });
      assert.ok(await waitFor(1));

      const base = { session_id: "claude:limits-1", agent_kind: "claude", project_name: "P" };
      assert.equal(failed(await call("nuntia_register", { ...base, alias: "limits" })), false);

      assert.equal(failed(await call("nuntia_register", { ...base, alias: "a".repeat(5000) })), true);
      assert.equal(failed(await call("nuntia_register", { ...base, role: "r".repeat(5000) })), true);
      assert.equal(failed(await call("nuntia_register", { ...base, summary: "s".repeat(5000) })), true);
      assert.equal(
        failed(await call("nuntia_register", { ...base, tags: Array.from({ length: 101 }, (_, i) => `t${i}`) })),
        true,
      );
      assert.equal(
        failed(
          await call("nuntia_send", {
            session_id: "claude:limits-1",
            to: "claude:limits-1",
            body: "x".repeat(1024 * 1024 + 1),
          }),
        ),
        true,
      );
      assert.equal(
        failed(
          await call("nuntia_broadcast", {
            session_id: "claude:limits-1",
            to: Array.from({ length: 101 }, (_, i) => `claude:p${i}`),
            body: "hi",
          }),
        ),
        true,
      );
      assert.equal(
        failed(
          await call("nuntia_send", {
            session_id: "claude:limits-1",
            to: "claude:limits-1",
            body: "hi",
            attachments: Array.from({ length: 101 }, () => ({ kind: "url", path: "http://x" })),
          }),
        ),
        true,
      );
      // 恰好 1 MB 的 body 不被长度限制拒绝（可能因别的原因失败，但不是校验错误）
      const okResp = await call("nuntia_send", {
        session_id: "claude:limits-1",
        to: "claude:limits-1",
        body: "x".repeat(1024 * 1024),
        delivery_mode: "queue",
      });
      assert.doesNotMatch(JSON.stringify(okResp), /too_big|Too big|at most/i);
    } finally {
      child.kill();
      await sleep(100);
      env.cleanup();
    }
  });
});
