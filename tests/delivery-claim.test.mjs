import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { AdapterRegistry, DELIVERY_LEASE_MS, NuntiaRelay, NuntiaStore } from "../dist/core.mjs";

function createTempEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nuntia-claim-test-"));
  return {
    dir,
    dbPath: path.join(dir, "nuntia.db"),
    blobsDir: path.join(dir, "blobs"),
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function openStore(env) {
  return new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
}

/** 一个会计数的假 adapter；push 的行为由 pushImpl 决定。 */
function fakeAdapter(pushImpl) {
  const pushed = [];
  return {
    pushed,
    kind: "codex",
    canPush: async () => true,
    push: async (_peer, message) => {
      pushed.push(message.msg_id);
      return pushImpl(message);
    },
  };
}

const okAfter = (ms) => async () => {
  await sleep(ms);
  return { ok: true, channel: "fake" };
};

function seed(store, count) {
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

describe("delivery claim", () => {
  it("two stores flushing the same batch push each message exactly once", async () => {
    const env = createTempEnv();
    const s1 = openStore(env);
    const s2 = openStore(env);
    try {
      const { messages } = seed(s1, 6);
      const a1 = fakeAdapter(okAfter(20));
      const a2 = fakeAdapter(okAfter(20));
      const r1 = new NuntiaRelay({ store: s1, adapters: new AdapterRegistry([a1]) });
      const r2 = new NuntiaRelay({ store: s2, adapters: new AdapterRegistry([a2]) });
      await Promise.all([r1.flushPending("codex"), r2.flushPending("codex")]);
      const all = [...a1.pushed, ...a2.pushed].sort();
      assert.deepEqual(all, messages.map((m) => m.msg_id).sort());
      for (const m of messages) {
        const row = s1.getMessageById(m.msg_id);
        assert.equal(row.status, "delivered");
        assert.equal(row.delivery_attempts, 1);
      }
    } finally {
      s1.close();
      s2.close();
      env.cleanup();
    }
  });

  it("re-pushing from a stale snapshot does not touch an acked message", async () => {
    const env = createTempEnv();
    const store = openStore(env);
    try {
      const { messages } = seed(store, 1);
      const stale = messages[0];
      store.markMessageAcked(stale.msg_id, "done");
      const adapter = fakeAdapter(okAfter(0));
      const relay = new NuntiaRelay({ store, adapters: new AdapterRegistry([adapter]) });
      const toPeer = store.getPeerById(stale.to_peer_id);
      const res = await relay.deliverMessageInternal(stale, null, toPeer);
      assert.equal(res, null);
      assert.equal(adapter.pushed.length, 0);
      assert.equal(store.getMessageById(stale.msg_id).status, "acked");
      // 状态函数本身也不能把 acked 改回去
      store.markMessageFailed(stale.msg_id, "fake", "boom");
      store.markMessageDelivered(stale.msg_id, "fake");
      assert.equal(store.getMessageById(stale.msg_id).status, "acked");
    } finally {
      store.close();
      env.cleanup();
    }
  });

  it("a throwing push returns the message to queued without an unhandled rejection", async () => {
    const env = createTempEnv();
    const store = openStore(env);
    const rejections = [];
    const onRej = (e) => rejections.push(e);
    process.on("unhandledRejection", onRej);
    try {
      const { messages } = seed(store, 1);
      const adapter = fakeAdapter(async () => {
        throw new Error("push exploded");
      });
      const relay = new NuntiaRelay({ store, adapters: new AdapterRegistry([adapter]) });
      const results = await relay.flushPending("codex");
      assert.equal(results.length, 1);
      assert.equal(results[0].push_succeeded, false);
      const row = store.getMessageById(messages[0].msg_id);
      assert.equal(row.status, "queued");
      assert.match(row.last_error, /push exploded/);
      await sleep(50);
      assert.deepEqual(rejections, []);
    } finally {
      process.off("unhandledRejection", onRej);
      store.close();
      env.cleanup();
    }
  });

  it("reclaims delivering messages whose lease has expired, and only those", async () => {
    const env = createTempEnv();
    const store = openStore(env);
    try {
      const { messages } = seed(store, 2);
      const [stale, fresh] = messages;
      assert.ok(store.claimMessageForDelivery(stale.msg_id));
      assert.ok(store.claimMessageForDelivery(fresh.msg_id));
      const old = new Date(Date.now() - DELIVERY_LEASE_MS - 1000).toISOString();
      store.db.prepare(`UPDATE messages SET claimed_at = ? WHERE msg_id = ?`).run(old, stale.msg_id);
      assert.equal(store.reclaimStaleDelivering(DELIVERY_LEASE_MS), 1);
      assert.equal(store.getMessageById(stale.msg_id).status, "queued");
      assert.equal(store.getMessageById(fresh.msg_id).status, "delivering");
      // flush 开始时也会回收：过期的 delivering 被重新投递
      store.db.prepare(`UPDATE messages SET claimed_at = ? WHERE msg_id = ?`).run(old, fresh.msg_id);
      const adapter = fakeAdapter(okAfter(0));
      const relay = new NuntiaRelay({ store, adapters: new AdapterRegistry([adapter]) });
      await relay.flushPending("codex");
      assert.equal(adapter.pushed.length, 2);
    } finally {
      store.close();
      env.cleanup();
    }
  });

  it("does not immediately reclaim a delivering row left by an older version (no claimed_at)", () => {
    const env = createTempEnv();
    const store = openStore(env);
    try {
      const { messages } = seed(store, 1);
      const [m] = messages;
      // 模拟旧版：置 delivering 但不写 claimed_at（它可能正在推送）
      store.db.prepare(`UPDATE messages SET status = 'delivering', claimed_at = NULL WHERE msg_id = ?`).run(m.msg_id);
      assert.equal(store.reclaimStaleDelivering(DELIVERY_LEASE_MS), 0);
      assert.equal(store.getMessageById(m.msg_id).status, "delivering");
      assert.ok(store.db.prepare(`SELECT claimed_at FROM messages WHERE msg_id = ?`).get(m.msg_id).claimed_at);
      // 租期过后才回收
      const old = new Date(Date.now() - DELIVERY_LEASE_MS - 1000).toISOString();
      store.db.prepare(`UPDATE messages SET claimed_at = ? WHERE msg_id = ?`).run(old, m.msg_id);
      assert.equal(store.reclaimStaleDelivering(DELIVERY_LEASE_MS), 1);
      assert.equal(store.getMessageById(m.msg_id).status, "queued");
    } finally {
      store.close();
      env.cleanup();
    }
  });

  it("hook injection and flush race for one message: exactly one side wins", async () => {
    const env = createTempEnv();
    const hookStore = openStore(env);
    const flushStore = openStore(env);
    try {
      const { messages } = seed(hookStore, 1);
      const id = messages[0].msg_id;
      // hook 先拿到：flush 必须跳过
      assert.ok(hookStore.claimQueuedAsDelivered(id, "hook"));
      const adapter = fakeAdapter(okAfter(0));
      const relay = new NuntiaRelay({ store: flushStore, adapters: new AdapterRegistry([adapter]) });
      await relay.flushPending("codex");
      assert.equal(adapter.pushed.length, 0);

      // flush 先认领：hook 必须拿不到
      const { messages: m2 } = seed(hookStore, 1);
      assert.ok(flushStore.claimMessageForDelivery(m2[0].msg_id));
      assert.equal(hookStore.claimQueuedAsDelivered(m2[0].msg_id, "hook"), null);
      assert.equal(flushStore.claimMessageForDelivery(m2[0].msg_id), false);
    } finally {
      hookStore.close();
      flushStore.close();
      env.cleanup();
    }
  });

  it("flush stops after its time budget and leaves the rest queued", async () => {
    const env = createTempEnv();
    const store = openStore(env);
    try {
      const { messages } = seed(store, 5);
      const adapter = fakeAdapter(okAfter(60));
      const relay = new NuntiaRelay({ store, adapters: new AdapterRegistry([adapter]) });
      await relay.flushPending("codex", { maxMs: 100 });
      assert.ok(adapter.pushed.length >= 1 && adapter.pushed.length < 5);
      const queued = messages.filter((m) => store.getMessageById(m.msg_id).status === "queued");
      assert.equal(queued.length, 5 - adapter.pushed.length);
    } finally {
      store.close();
      env.cleanup();
    }
  });

  it("adds claimed_at to an old database without losing data", () => {
    const env = createTempEnv();
    const store = openStore(env);
    try {
      seed(store, 1);
      store.db.exec(`ALTER TABLE messages DROP COLUMN claimed_at`);
    } finally {
      store.close();
    }
    const again = openStore(env);
    try {
      const cols = again.db.prepare(`PRAGMA table_info(messages)`).all().map((c) => c.name);
      assert.ok(cols.includes("claimed_at"));
      assert.equal(again.db.prepare(`SELECT COUNT(*) AS n FROM messages`).get().n, 1);
    } finally {
      again.close();
      env.cleanup();
    }
  });
});

describe("cli argument parsing", () => {
  function runCli(env, args) {
    return spawnSync(process.execPath, [path.resolve("dist/cli.mjs"), ...args], {
      env: { ...process.env, NUNTIA_HOME: env.dir, NUNTIA_DB_PATH: env.dbPath },
      encoding: "utf8",
    });
  }

  it("stores a --body value that starts with -- verbatim", () => {
    const env = createTempEnv();
    try {
      const pre = openStore(env);
      seed(pre, 0);
      pre.close();
      const res = runCli(env, [
        "send", "--from", "claude:from-1", "--to", "codex:to-1",
        "--mode", "queue", "--body", "--- 第二段",
      ]);
      assert.equal(res.status, 0, res.stderr);
      const check = openStore(env);
      try {
        const row = check.db.prepare(`SELECT body_verbatim FROM messages`).get();
        assert.equal(row.body_verbatim, "--- 第二段");
      } finally {
        check.close();
      }
    } finally {
      env.cleanup();
    }
  });

  it("fails when --body has no value", () => {
    const env = createTempEnv();
    try {
      const res = runCli(env, ["send", "--from", "claude:from-1", "--to", "codex:to-1", "--body"]);
      assert.notEqual(res.status, 0);
      assert.match(res.stderr, /缺少值|Missing value/);
    } finally {
      env.cleanup();
    }
  });

  it("keeps `install --force <host>` parsing intact", () => {
    const env = createTempEnv();
    try {
      const res = runCli(env, ["install", "--force", "nope"]);
      assert.notEqual(res.status, 0);
      assert.doesNotMatch(res.stderr, /缺少值|Missing value/);
    } finally {
      env.cleanup();
    }
  });
});
