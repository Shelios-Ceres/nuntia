// 2026-11-30 优化 B 类验收（verifier）报的问题的回归测试，以及它列出的测试缺口。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { AdapterRegistry, assertSpawnWorkspaceNotProtected, NuntiaRelay, NuntiaStore } from "../dist/core.mjs";

function createTempEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nuntia-optverify-"));
  return {
    dir,
    dbPath: path.join(dir, "nuntia.db"),
    blobsDir: path.join(dir, "blobs"),
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function seedMessage(store, from, to, extra = {}) {
  return store.createMessage({
    from_peer_id: from.peer_id,
    to_peer_id: to.peer_id,
    delivery_mode: "queue",
    subject: "s",
    body_verbatim: "b",
    attachments: [],
    requires_reply: true,
    expects_ack: true,
    hop_count: 0,
    loop_guard_triggered: false,
    ...extra,
  });
}

describe("reply 失败时不改原消息的状态", () => {
  it("附件合计超限、原发件人已被删除：都在标 replied 之前报错", async () => {
    const env = createTempEnv();
    const store = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
    const relay = new NuntiaRelay({ store, adapters: new AdapterRegistry([]) });
    try {
      const a = relay.registerPeer({ agent_kind: "claude", native_id: "rep-a", project_name: "P", alias: "a" });
      const b = relay.registerPeer({ agent_kind: "claude", native_id: "rep-b", project_name: "P", alias: "b" });
      const m1 = seedMessage(store, a, b);
      const mb = "x".repeat(1024 * 1024);
      const attachments = Array.from({ length: 9 }, (_, i) => ({ kind: "snippet", label: `a${i}`, content: mb }));
      await assert.rejects(relay.reply({ from_peer_id: b.peer_id, msg_id: m1.msg_id, body: "r", attachments }), /too large/);
      assert.equal(store.getMessageById(m1.msg_id).status, "queued");

      const m2 = seedMessage(store, a, b);
      store.removePeers([a.peer_id]);
      await assert.rejects(relay.reply({ from_peer_id: b.peer_id, msg_id: m2.msg_id, body: "r" }), /no longer registered/);
      assert.equal(store.getMessageById(m2.msg_id).status, "queued");
      assert.equal(store.db.prepare(`SELECT COUNT(*) AS n FROM messages`).get().n, 2, "没有写出回复");
    } finally {
      relay.close();
      env.cleanup();
    }
  });
});

describe("removePeers 细节", () => {
  it("delivering 的消息也标 failed 并写 delivery_log；seenBefore 时被刷新的 peer 不删", () => {
    const env = createTempEnv();
    const store = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
    try {
      const a = store.upsertPeer({ agent_kind: "antigravity", native_id: "rm-a", project_name: "P" });
      const b = store.upsertPeer({ agent_kind: "antigravity", native_id: "rm-b", project_name: "P" });
      const c = store.upsertPeer({ agent_kind: "antigravity", native_id: "rm-c", project_name: "P" });
      const m = seedMessage(store, a, b);
      store.db.prepare(`UPDATE messages SET status = 'delivering' WHERE msg_id = ?`).run(m.msg_id);
      const old = new Date(Date.now() - 30 * 86_400_000).toISOString();
      store.db.prepare(`UPDATE peers SET last_seen_at = ? WHERE peer_id IN (?, ?)`).run(old, b.peer_id, c.peer_id);
      const cutoff = new Date(Date.now() - 14 * 86_400_000).toISOString();
      // c 在预览之后被 hook 刷新成活跃
      store.upsertPeer({ agent_kind: "antigravity", native_id: "rm-c" });
      const res = store.removePeers([b.peer_id, c.peer_id], "gone", { seenBefore: cutoff });
      assert.deepEqual(res, { removed: 1, failed_messages: 1, removed_ids: [b.peer_id] });
      assert.equal(store.getPeerById(b.peer_id), null);
      assert.ok(store.getPeerById(c.peer_id), "被刷新的 peer 不删");
      assert.equal(store.getMessageById(m.msg_id).status, "failed");
      assert.ok(store.getDeliveryLogs(m.msg_id).some((l) => l.outcome === "failed" && l.detail === "gone"));
    } finally {
      store.close();
      env.cleanup();
    }
  });
});

describe("peers prune / remove 的参数从严", () => {
  function runCli(env, args) {
    return spawnSync(process.execPath, [path.resolve("dist/cli.mjs"), ...args], {
      env: {
        ...process.env,
        NUNTIA_HOME: env.dir,
        NUNTIA_DB_PATH: env.dbPath,
        CLAUDE_CONFIG_DIR: path.join(env.dir, "claude-cfg"),
        CODEX_HOME: path.join(env.dir, "codex-home"),
      },
      encoding: "utf8",
    });
  }

  it("拼错的参数、未知的 --agent、prune 的位置参数都报错；--yes 放在 id 前面也能用；没有目标时不备份；备份里有数据", () => {
    const env = createTempEnv();
    try {
      const store = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
      const p = store.upsertPeer({ agent_kind: "antigravity", native_id: "strict-1", project_name: "P", alias: "s1" });
      store.upsertPeer({ agent_kind: "antigravity", native_id: "strict-2", project_name: "P", alias: "s2" });
      store.close();

      const fails = (args, re) => {
        const r = runCli(env, args);
        assert.notEqual(r.status, 0, args.join(" "));
        assert.match(r.stderr, re, args.join(" "));
      };
      fails(["peers", "prune", "--older", "30d"], /Unknown flag/);
      fails(["peers", "prune", "--agent", "bogus"], /Unknown agent kind/);
      fails(["peers", "prune", "extra-arg"], /Unexpected argument/);
      fails(["peers", "remove", p.peer_id, "--older-than", "1d"], /Unknown flag/);
      fails(["peers", "remove", p.peer_id, "--yes=false"], /takes no value/);
      fails(["peers", "prune", "--older-than"], /Missing value/);

      // 没有目标：不备份
      const none = runCli(env, ["peers", "prune", "--older-than", "1h", "--yes"]);
      assert.equal(none.status, 0, none.stderr);
      assert.equal(JSON.parse(none.stdout).removed, 0);
      assert.equal(fs.existsSync(path.join(env.dir, "backups")), false);

      // --yes 写在 id 前面
      const r = runCli(env, ["peers", "remove", "--yes", p.peer_id]);
      assert.equal(r.status, 0, r.stderr);
      const out = JSON.parse(r.stdout);
      assert.equal(out.mode, "applied");
      assert.equal(out.removed, 1);
      // 备份是删除前的完整数据
      const backup = new DatabaseSync(out.backup, { readOnly: true });
      try {
        assert.equal(backup.prepare(`SELECT COUNT(*) AS n FROM peers`).get().n, 2);
      } finally {
        backup.close();
      }
    } finally {
      env.cleanup();
    }
  });
});

describe("受保护目录和已知目录的补充", () => {
  it("设了 NUNTIA_HOME / APPDATA 后，默认的 ~/.nuntia 和默认的启动文件夹仍受保护", () => {
    const env = createTempEnv();
    const saved = { NUNTIA_HOME: process.env.NUNTIA_HOME, APPDATA: process.env.APPDATA };
    try {
      process.env.NUNTIA_HOME = path.join(env.dir, "nh");
      process.env.APPDATA = path.join(env.dir, "appdata");
      const home = os.homedir();
      assert.throws(() => assertSpawnWorkspaceNotProtected(path.join(home, ".nuntia", "x")), /NUNTIA_HOME/);
      assert.throws(
        () => assertSpawnWorkspaceNotProtected(path.join(home, "AppData", "Roaming", "Microsoft", "Windows", "Start Menu", "Programs", "Startup")),
        /Startup/,
      );
      assert.throws(
        () => assertSpawnWorkspaceNotProtected(path.join(env.dir, "appdata", "Microsoft", "Windows", "Start Menu", "Programs", "Startup")),
        /Startup/,
      );
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      env.cleanup();
    }
  });

  it("遗留 t3code 项目的目录不再算已知目录", async () => {
    const env = createTempEnv();
    const store = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
    const relay = new NuntiaRelay({ store, adapters: new AdapterRegistry([]) });
    try {
      const dir = path.join(env.dir, "t3-only-proj");
      fs.mkdirSync(dir);
      store.upsertProject({ project_name: "T3Only", agent_kind: "t3code", native_project_id: "t3", workspace_path: dir });
      const sender = relay.registerPeer({ agent_kind: "antigravity", native_id: "t3dir-sender", project_name: "S", alias: "s" });
      await assert.rejects(
        relay.spawn({ from_peer_id: sender.peer_id, agent_kind: "claude", workspace_path: dir, prompt: "x" }),
        /outside the allowed locations/,
      );
    } finally {
      relay.close();
      env.cleanup();
    }
  });
});
