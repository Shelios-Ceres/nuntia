import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
  AdapterRegistry,
  formatQualifiedAlias,
  formatSpawnPromptFull,
  NuntiaRelay,
  NuntiaStore,
  parseAgentAddress,
} from "../dist/core.mjs";

// 项目名靠路径末段推导。盘符加反斜杠的路径在 POSIX 上只是普通字符串（末段推不出来），
// POSIX 上换成等价的绝对路径；Windows 上保持原来的写法。
const winDir = (name, drive = "d") =>
  process.platform === "win32" ? `${drive}:\\${name}` : `/work/${name}`;

function createTempEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nuntia-alias-test-"));
  return {
    dir,
    dbPath: path.join(dir, "nuntia.db"),
    blobsDir: path.join(dir, "blobs"),
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

// 0.1.x 的 peers 表：别名在项目内唯一，不分 agent。
const LEGACY_V01X_PEERS_DDL = `
  CREATE TABLE peers (
    peer_id TEXT PRIMARY KEY,
    agent_kind TEXT NOT NULL,
    native_id TEXT NOT NULL,
    project_name TEXT NOT NULL DEFAULT 'global',
    project_lower TEXT NOT NULL DEFAULT 'global',
    alias TEXT NOT NULL,
    alias_lower TEXT NOT NULL,
    topic TEXT,
    role TEXT,
    summary TEXT,
    tags_json TEXT NOT NULL DEFAULT '[]',
    workspace_path TEXT,
    cwd TEXT,
    model TEXT,
    last_user_input TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    created_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    metadata_json TEXT NOT NULL DEFAULT '{}',
    UNIQUE(project_lower, alias_lower)
  );`;

// 0.1.x 代码判断要不要迁移的原样逻辑（db.ts 旧版 296-299 行）。
function legacyCodeWouldMigrate(ddl) {
  return (
    !ddl.includes("project_name") ||
    !ddl.includes("topic") ||
    !ddl.includes("UNIQUE(project_lower, alias_lower)")
  );
}

function peersDdl(dbPath) {
  return import("node:sqlite").then(({ DatabaseSync }) => {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      return db
        .prepare(`SELECT sql, rootpage FROM sqlite_master WHERE type = 'table' AND name = 'peers'`)
        .get();
    } finally {
      db.close();
    }
  });
}

describe("Agent-scoped aliases and agent-qualified addresses", () => {
  let savedHome;
  let homeEnv;
  before(() => {
    savedHome = process.env.NUNTIA_HOME;
    homeEnv = createTempEnv();
    process.env.NUNTIA_HOME = homeEnv.dir;
  });
  after(() => {
    if (savedHome === undefined) delete process.env.NUNTIA_HOME;
    else process.env.NUNTIA_HOME = savedHome;
    homeEnv.cleanup();
  });

  it("formats and parses agent-qualified addresses without mis-splitting colon aliases", () => {
    assert.equal(formatQualifiedAlias("Nuntia", "Nuntia-Lead", "claude"), "claude:Nuntia/Nuntia-Lead");
    assert.equal(formatQualifiedAlias("Nuntia", "Nuntia-Lead"), "Nuntia/Nuntia-Lead");

    assert.deepEqual(parseAgentAddress("@claude:Nuntia/Nuntia-Lead"), {
      agent_kind: "claude",
      project: "Nuntia",
      alias: "Nuntia-Lead",
    });
    assert.equal(parseAgentAddress("agy:Nuntia/Nuntia-Lead")?.agent_kind, "antigravity");
    assert.equal(parseAgentAddress("T3:Vista/Tips")?.agent_kind, "t3code");
    assert.equal(parseAgentAddress("Antigravity:Nuntia/x")?.agent_kind, "antigravity");
    // 别名里的冒号不影响：agy:Nuntia 是别名，不是 agent 前缀
    assert.deepEqual(parseAgentAddress("antigravity:Nuntia/agy:Nuntia"), {
      agent_kind: "antigravity",
      project: "Nuntia",
      alias: "agy:Nuntia",
    });
    // 旧格式、peer_id、未知前缀都不算新地址
    assert.equal(parseAgentAddress("Nuntia/agy:Nuntia"), null);
    assert.equal(parseAgentAddress("claude:6aa7b2d7-46fd-4f2b-ba62-2aba4400f00d"), null);
    assert.equal(parseAgentAddress("t3code:mcp:0a0a39df"), null);
    assert.equal(parseAgentAddress("mcp:foo/bar"), null);
    assert.equal(parseAgentAddress("claude:/x"), null);
    assert.equal(parseAgentAddress("claude:Nuntia/"), null);
  });

  it("lets different agents share an alias in one project while still rejecting same-agent duplicates", () => {
    const env = createTempEnv();
    const store = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
    try {
      store.setAgentScopedAliasesEnabled(true);
      const agy = store.upsertPeer({
        agent_kind: "antigravity",
        native_id: "agy-lead",
        workspace_path: "d:/work/Nuntia",
        alias: "Nuntia-Lead",
      });
      const claude = store.upsertPeer({
        agent_kind: "claude",
        native_id: "claude-lead",
        workspace_path: winDir("Nuntia", "D"),
        alias: "nuntia-lead",
      });
      assert.equal(agy.qualified_alias, "antigravity:Nuntia/Nuntia-Lead");
      assert.equal(claude.qualified_alias, "claude:Nuntia/nuntia-lead");

      // 同一 agent 内仍然唯一（大小写不敏感）
      assert.throws(
        () =>
          store.upsertPeer({
            agent_kind: "claude",
            native_id: "claude-other",
            workspace_path: winDir("Nuntia", "D"),
            alias: "NUNTIA-LEAD",
          }),
        /already taken in project "Nuntia" by claude peer "claude:claude-lead"/,
      );

      // 自动起名按 agent 分别编号，不会因为别的 agent 占了号而跳号
      const autoClaude = store.upsertPeer({ agent_kind: "claude", native_id: "c-auto", workspace_path: "d:/Terra" });
      const autoCodex = store.upsertPeer({ agent_kind: "codex", native_id: "x-auto", workspace_path: "d:/Terra" });
      assert.equal(autoClaude.alias, "claude-1");
      assert.equal(autoCodex.alias, "codex-1");
      const codexNamedClaude1 = store.upsertPeer({
        agent_kind: "codex",
        native_id: "x-named",
        workspace_path: "d:/Terra",
        alias: "claude-1",
      });
      assert.equal(codexNamedClaude1.qualified_alias, "codex:Terra/claude-1");

      // isAliasTakenInProject 只看同一 agent
      assert.equal(store.isAliasTakenInProject("Nuntia", "Nuntia-Lead", "claude")?.peer_id, claude.peer_id);
      assert.equal(store.isAliasTakenInProject("Nuntia", "Nuntia-Lead", "antigravity")?.peer_id, agy.peer_id);
      assert.equal(store.isAliasTakenInProject("Nuntia", "Nuntia-Lead", "codex"), null);

      // alias 参数也接受带 agent 的完整地址，但 agent 必须和自己一致
      const viaAddress = store.upsertPeer({
        agent_kind: "codex",
        native_id: "x-addr",
        alias: "codex:Nuntia/Nuntia-Lead",
      });
      assert.equal(viaAddress.qualified_alias, "codex:Nuntia/Nuntia-Lead");
      assert.throws(
        () => store.upsertPeer({ agent_kind: "codex", native_id: "x-wrong", alias: "claude:Nuntia/Other" }),
        /names agent "claude", but this peer is "codex"/,
      );
    } finally {
      store.close();
      env.cleanup();
    }
  });

  it("resolves new addresses exactly and refuses ambiguous legacy addresses with a candidate list", () => {
    const env = createTempEnv();
    const store = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
    try {
      store.setAgentScopedAliasesEnabled(true);
      const agy = store.upsertPeer({ agent_kind: "antigravity", native_id: "agy-lead", workspace_path: "d:/work/Nuntia", alias: "Nuntia-Lead" });
      const claude = store.upsertPeer({ agent_kind: "claude", native_id: "claude-lead", workspace_path: "d:/work/Nuntia", alias: "Nuntia-Lead" });
      const solo = store.upsertPeer({ agent_kind: "codex", native_id: "codex-solo", workspace_path: "d:/work/Nuntia", alias: "Builder" });

      // 新格式：精确命中，大小写不敏感，支持 agy / t3 简写
      assert.equal(store.resolvePeer("@claude:Nuntia/Nuntia-Lead")?.peer_id, claude.peer_id);
      assert.equal(store.resolvePeer("antigravity:nuntia/nuntia-lead")?.peer_id, agy.peer_id);
      assert.equal(store.resolvePeer("@agy:Nuntia/Nuntia-Lead")?.peer_id, agy.peer_id);
      assert.equal(store.resolvePeer("codex:Nuntia/Nuntia-Lead"), null);
      // 新格式下的前缀匹配只在该 agent 内
      assert.equal(store.resolvePeer("claude:Nuntia/Nuntia")?.peer_id, claude.peer_id);
      assert.equal(store.resolvePeer("codex:Nuntia/Bui")?.peer_id, solo.peer_id);

      // 旧格式：唯一时照常送达
      assert.equal(store.resolvePeer("@Nuntia/Builder")?.peer_id, solo.peer_id);
      // 旧格式：跨 agent 同名时报错，并列出两个候选的新地址
      assert.throws(
        () => store.resolvePeer("@Nuntia/Nuntia-Lead"),
        (err) => {
          assert.match(err.message, /several agents in project "nuntia" use this alias/);
          assert.match(err.message, /@claude:Nuntia\/Nuntia-Lead \(claude:claude-lead/);
          assert.match(err.message, /@antigravity:Nuntia\/Nuntia-Lead \(antigravity:agy-lead/);
          return true;
        },
      );
      // 旧格式的前缀匹配命中多个 agent 时也报错
      assert.throws(() => store.resolvePeer("Nuntia/Nuntia-L"), /Ambiguous target "Nuntia\/Nuntia-L" in project "nuntia"/);
      // 不带项目的别名跨 agent 同名也报错
      assert.throws(() => store.resolvePeer("Nuntia-Lead"), /matches several peers/);
      // peer_id 永远精确
      assert.equal(store.resolvePeer("claude:claude-lead")?.peer_id, claude.peer_id);

      // 别名本身带冒号（线上已有 Nuntia/agy:Nuntia）：两种格式都能找到
      const colonAlias = store.upsertPeer({ agent_kind: "antigravity", native_id: "agy-colon", workspace_path: "d:/work/Nuntia", alias: "agy:Nuntia" });
      assert.equal(colonAlias.qualified_alias, "antigravity:Nuntia/agy:Nuntia");
      assert.equal(store.resolvePeer("@Nuntia/agy:Nuntia")?.peer_id, colonAlias.peer_id);
      assert.equal(store.resolvePeer("@antigravity:Nuntia/agy:Nuntia")?.peer_id, colonAlias.peer_id);
    } finally {
      store.close();
      env.cleanup();
    }
  });

  it("tells a spawned conversation its own agent-qualified address", async () => {
    const env = createTempEnv();
    const store = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
    const relay = new NuntiaRelay({ store, adapters: new AdapterRegistry([]) });
    try {
      const from = relay.registerPeer({ agent_kind: "antigravity", native_id: "agy-boss", workspace_path: "d:/work/Nuntia", alias: "boss" });
      const to = relay.registerPeer({ agent_kind: "claude", native_id: "cc-worker", workspace_path: "d:/work/Nuntia", alias: "worker" });
      const sent = await relay.send({ from_peer_id: from.peer_id, to: to.peer_id, body: "do it" });
      const prompt = formatSpawnPromptFull({
        message: sent.message,
        fromPeer: from,
        projectName: "Nuntia",
        agentKind: "claude",
        alias: "worker",
      });
      assert.ok(
        prompt.startsWith('[NUNTIA SPAWN] Spawned in project "Nuntia" with alias "@claude:Nuntia/worker".'),
        prompt.slice(0, 120),
      );
    } finally {
      store.close();
      env.cleanup();
    }
  });

  it("does not report false ambiguity when a T3-hosted provider shares its owner's alias", () => {
    const env = createTempEnv();
    const store = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
    try {
      store.setAgentScopedAliasesEnabled(true);
      const owner = store.upsertPeer({ agent_kind: "t3code", native_id: "t3-thread-1", workspace_path: "d:/Vista", alias: "Tips" });
      store.upsertPeer({ agent_kind: "antigravity", native_id: "hosted-agy-1", workspace_path: "d:/Vista", alias: "Tips" });
      store.upsertPeerBinding("antigravity", "hosted-agy-1", owner.peer_id);

      // 两行同名，但托管的那行提升后就是 owner 本身：只有一个候选
      assert.equal(store.resolvePeer("@Vista/Tips")?.peer_id, owner.peer_id);
      assert.equal(store.resolvePeer("@antigravity:Vista/Tips")?.peer_id, owner.peer_id);
      assert.equal(store.resolvePeer("@t3:Vista/Tips")?.peer_id, owner.peer_id);
      assert.equal(store.resolvePeer("Tips")?.peer_id, owner.peer_id);
    } finally {
      store.close();
      env.cleanup();
    }
  });

  it("migrates a 0.1.x project-scoped peers table losslessly, once, and stays readable by 0.1.x code", async () => {
    const env = createTempEnv();
    const { DatabaseSync } = await import("node:sqlite");
    const legacyDb = new DatabaseSync(env.dbPath);
    legacyDb.exec(LEGACY_V01X_PEERS_DDL);
    const insert = legacyDb.prepare(`
      INSERT INTO peers (
        peer_id, agent_kind, native_id, project_name, project_lower, alias, alias_lower,
        topic, role, summary, tags_json, workspace_path, cwd, model, last_user_input,
        status, created_at, last_seen_at, metadata_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    insert.run(
      "antigravity:agy-lead", "antigravity", "agy-lead", "Nuntia", "nuntia", "Nuntia-Lead", "nuntia-lead",
      "开发 Nuntia", "Nuntia-Lead", "原地待命", '["lead"]', "d:\\work\\Nuntia", "d:\\work\\Nuntia", "gemini", "改名",
      "idle", "2026-11-20T00:00:00.000Z", "2026-11-24T12:16:15.221Z", '{"k":1}',
    );
    insert.run(
      "claude:claude-lead", "claude", "claude-lead", "Nuntia", "nuntia", "Nuntia-Lead-Claude", "nuntia-lead-claude",
      null, null, null, "[]", "D:\\work\\Nuntia", "D:\\work\\Nuntia", null, null,
      "active", "2026-11-24T13:03:22.693Z", "2026-11-24T13:03:29.894Z", '{"claudeEntrypoint":"claude-desktop"}',
    );
    insert.run(
      "t3code:mcp:0a0a", "t3code", "mcp:0a0a", "Nuntia", "nuntia", "agy:Nuntia", "agy:nuntia",
      "t", null, null, "[]", "d:/work/Nuntia", null, null, null,
      "idle", "2026-11-21T00:00:00.000Z", "2026-11-21T00:00:00.000Z", "{}",
    );
    const before = legacyDb.prepare(`SELECT * FROM peers ORDER BY peer_id`).all();
    legacyDb.close();

    const store = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
    try {
      store.setAgentScopedAliasesEnabled(true);
      // 逐行逐列无损
      const after = store.db.prepare(`SELECT * FROM peers ORDER BY peer_id`).all();
      assert.deepEqual(after, before);

      // 迁移后跨 agent 同名可以共存
      const claudeRenamed = store.upsertPeer({ agent_kind: "claude", native_id: "claude-lead", alias: "Nuntia-Lead" });
      assert.equal(claudeRenamed.qualified_alias, "claude:Nuntia/Nuntia-Lead");
      assert.equal(store.getPeerById("antigravity:agy-lead")?.alias, "Nuntia-Lead");
    } finally {
      store.close();
    }

    const migrated = await peersDdl(env.dbPath);
    assert.match(migrated.sql, /UNIQUE\(project_lower, agent_kind, alias_lower\)/);
    // 0.1.x 代码打开迁移后的库时不会把表迁回去
    assert.equal(legacyCodeWouldMigrate(migrated.sql), false);

    // 再打开一次不会重建表
    const again = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
    again.close();
    const reopened = await peersDdl(env.dbPath);
    assert.equal(reopened.rootpage, migrated.rootpage);
    assert.equal(reopened.sql, migrated.sql);
    env.cleanup();
  });

  it("keeps project-wide alias uniqueness until the agent-scoped gate is turned on", () => {
    const env = createTempEnv();
    const store = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
    try {
      assert.equal(store.isAgentScopedAliasesEnabled(), false);
      store.upsertPeer({ agent_kind: "antigravity", native_id: "agy-lead", workspace_path: "d:/work/Nuntia", alias: "Nuntia-Lead" });
      // 闸门关着：和 0.1.x 一样，别的 agent 不能用同一个别名
      assert.throws(
        () => store.upsertPeer({ agent_kind: "claude", native_id: "cc-lead", workspace_path: "d:/work/Nuntia", alias: "Nuntia-Lead" }),
        /already taken in project "Nuntia" by antigravity peer "antigravity:agy-lead"/,
      );
      assert.equal(store.isAliasTakenInProject("Nuntia", "Nuntia-Lead", "claude")?.peer_id, "antigravity:agy-lead");
      // 自动起名也避开别的 agent 已经占用的名字
      store.upsertPeer({ agent_kind: "codex", native_id: "x-named", workspace_path: "d:/work/Nuntia", alias: "claude-1" });
      assert.equal(store.upsertPeer({ agent_kind: "claude", native_id: "cc-auto", workspace_path: "d:/work/Nuntia" }).alias, "claude-2");
      // 新地址在闸门关着时照样能解析
      assert.equal(store.resolvePeer("@antigravity:Nuntia/Nuntia-Lead")?.peer_id, "antigravity:agy-lead");
      // 绕过应用层直接写库（模拟并发注册的竞态）也会被唯一索引拒绝
      assert.throws(
        () =>
          store.db
            .prepare(
              "INSERT INTO peers (peer_id, agent_kind, native_id, project_name, project_lower, alias, alias_lower, created_at, last_seen_at) " +
                "VALUES ('claude:race', 'claude', 'race', 'Nuntia', 'nuntia', 'Nuntia-Lead', 'nuntia-lead', 'x', 'x')",
            )
            .run(),
        /UNIQUE constraint failed: peers.project_lower, peers.alias_lower/,
      );

      // 打开闸门后才能跨 agent 同名；状态存在库里，别的进程也看得到
      store.setAgentScopedAliasesEnabled(true);
      const other = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
      try {
        assert.equal(other.isAgentScopedAliasesEnabled(), true);
      } finally {
        other.close();
      }
      const cc = store.upsertPeer({ agent_kind: "claude", native_id: "cc-lead", workspace_path: "d:/work/Nuntia", alias: "Nuntia-Lead" });
      assert.equal(cc.qualified_alias, "claude:Nuntia/Nuntia-Lead");

      // 已经有跨 agent 同名时不能关闸，报错列出同名的组
      assert.throws(() => store.setAgentScopedAliasesEnabled(false), /Cannot turn agent-scoped aliases off.*Nuntia.Nuntia-Lead -> /);
      assert.equal(store.isAgentScopedAliasesEnabled(), true);
      store.upsertPeer({ agent_kind: "claude", native_id: "cc-lead", alias: "Nuntia-Lead-Claude" });
      store.setAgentScopedAliasesEnabled(false);
      assert.equal(store.isAgentScopedAliasesEnabled(), false);
    } finally {
      store.close();
      env.cleanup();
    }
  });

  it("never registers a ghost peer when an address is passed where a session ID belongs", async () => {
    const env = createTempEnv();
    const store = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
    const relay = new NuntiaRelay({ store, adapters: new AdapterRegistry([]) });
    try {
      const real = relay.registerPeer({ agent_kind: "claude", native_id: "uuid-real", workspace_path: "d:/Proj", alias: "Lead" });
      const other = relay.registerPeer({ agent_kind: "codex", native_id: "uuid-other", workspace_path: "d:/Proj", alias: "Other" });
      const before = store.db.prepare("SELECT COUNT(*) AS c FROM peers").get().c;

      // 把自己的地址当 session_id 传进来：解析成真 peer，不新建行
      assert.deepEqual(relay.resolvePeerIdentityForRegistration("@claude:Proj/Lead", "claude"), {
        agent_kind: "claude",
        native_id: "uuid-real",
      });
      // 不存在的地址：报错，不自动注册
      assert.throws(
        () => relay.resolvePeerIdentityForRegistration("claude:Proj/Leed", "claude"),
        /is an address, not a session ID/,
      );
      await assert.rejects(
        relay.send({ from_peer_id: "claude:Proj/Leed", to: other.peer_id, body: "x" }),
        /is an address, not a session ID/,
      );
      // 发件人用自己的地址也能识别
      const sent = await relay.send({ from_peer_id: "@claude:Proj/Lead", to: "@codex:Proj/Other", body: "hi" });
      assert.equal(sent.from_peer.peer_id, real.peer_id);
      // 直接写库的入口也拒绝含 "/" 的 native_id
      assert.throws(
        () => store.upsertPeer({ agent_kind: "claude", native_id: "Proj/Lead" }),
        /is not a conversation\/session ID/,
      );
      assert.equal(store.db.prepare("SELECT COUNT(*) AS c FROM peers").get().c, before);
      assert.equal(store.resolvePeer("@claude:Proj/Lead")?.peer_id, real.peer_id);
    } finally {
      store.close();
      env.cleanup();
    }
  });

  it("treats synced UI titles as literal aliases instead of addresses", () => {
    const env = createTempEnv();
    const store = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
    try {
      const p = store.upsertPeer({
        agent_kind: "codex",
        native_id: "x-title",
        workspace_path: "d:/Proj",
        alias: "Claude: fix a/b",
        alias_literal: true,
      });
      assert.equal(p.project_name, "Proj");
      assert.equal(p.alias, "Claude:-fix-a-b");
      // 不加 alias_literal 时，这种标题会被当成地址并因 agent 不符而拒绝
      assert.throws(
        () => store.upsertPeer({ agent_kind: "codex", native_id: "x-title-2", alias: "Claude: fix a/b" }),
        /names agent "claude", but this peer is "codex"/,
      );
    } finally {
      store.close();
      env.cleanup();
    }
  });

  it("leaves a peers table with unknown columns untouched and keeps the gate closed", async () => {
    const env = createTempEnv();
    const { DatabaseSync } = await import("node:sqlite");
    const legacyDb = new DatabaseSync(env.dbPath);
    legacyDb.exec(LEGACY_V01X_PEERS_DDL);
    legacyDb.exec("ALTER TABLE peers ADD COLUMN future_col TEXT;");
    legacyDb
      .prepare(
        "INSERT INTO peers (peer_id, agent_kind, native_id, project_name, project_lower, alias, alias_lower, created_at, last_seen_at, future_col) " +
          "VALUES ('claude:a', 'claude', 'a', 'P', 'p', 'Lead', 'lead', 'x', 'x', 'keep me')",
      )
      .run();
    legacyDb.close();

    const store = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
    try {
      assert.equal(store.isAgentScopedAliasesEnabled(), false);
      assert.equal(store.db.prepare("SELECT future_col FROM peers WHERE peer_id = 'claude:a'").get().future_col, "keep me");
      assert.throws(() => store.setAgentScopedAliasesEnabled(true), /has not been migrated/);
      // 旧约束下仍按项目内唯一工作
      assert.throws(
        () => store.upsertPeer({ agent_kind: "codex", native_id: "b", project_name: "P", alias: "Lead" }),
        /already taken/,
      );
    } finally {
      store.close();
    }
    const ddl = await peersDdl(env.dbPath);
    assert.match(ddl.sql, /future_col/);
    assert.doesNotMatch(ddl.sql, /agent_kind, alias_lower/);
    env.cleanup();
  });

  it("re-closes the gate on open when the strict index is missing and the gate was never turned on", async () => {
    const env = createTempEnv();
    const first = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
    // 模拟“新表、无索引”：早期开发版迁移过的库，或建索引前进程被杀
    first.db.exec("DROP INDEX idx_peers_project_alias_strict;");
    first.close();

    const store = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
    try {
      assert.equal(store.isAgentScopedAliasesEnabled(), false);
      assert.ok(store.db.prepare("SELECT 1 AS x FROM sqlite_master WHERE name = 'idx_peers_project_alias_strict'").get());
      store.upsertPeer({ agent_kind: "claude", native_id: "c1", project_name: "P", alias: "lead" });
      assert.throws(() => store.upsertPeer({ agent_kind: "codex", native_id: "x1", project_name: "P", alias: "lead" }), /already taken/);

      // 显式开闸后，重新打开不会把索引补回来
      store.setAgentScopedAliasesEnabled(true);
    } finally {
      store.close();
    }
    const reopened = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
    try {
      assert.equal(reopened.isAgentScopedAliasesEnabled(), true);
      assert.equal(reopened.db.prepare("SELECT 1 AS x FROM sqlite_master WHERE name = 'idx_peers_project_alias_strict'").get(), undefined);
      assert.equal(
        reopened.upsertPeer({ agent_kind: "codex", native_id: "x1", project_name: "P", alias: "lead" }).qualified_alias,
        "codex:P/lead",
      );
    } finally {
      reopened.close();
      env.cleanup();
    }
  });

  it("identifies callers by exact address only, never by alias prefix or T3 binding", () => {
    const env = createTempEnv();
    const store = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
    const relay = new NuntiaRelay({ store, adapters: new AdapterRegistry([]) });
    const prevT3 = process.env.T3CODE_THREAD_ID;
    try {
      store.upsertPeer({ agent_kind: "claude", native_id: "real-1", project_name: "P", alias: "reviewer-2", role: "orig" });
      const agy = store.upsertPeer({ agent_kind: "antigravity", native_id: "a1", project_name: "P", alias: "lead" });
      // 前缀能命中 reviewer-2，但认身份时不算
      assert.equal(store.resolvePeer("claude:P/reviewer")?.peer_id, "claude:real-1");
      assert.throws(() => relay.resolvePeerIdentityForRegistration("claude:P/reviewer", "claude"), /is an address, not a session ID/);
      assert.throws(() => relay.resolveSenderPeer("claude:P/reviewer", "claude"), /no registered peer has exactly that address/);
      assert.equal(store.getPeerById("claude:real-1")?.role, "orig");
      // 旧格式 "<项目>/<别名>" 也只认精确匹配
      assert.equal(relay.resolveSenderPeer("@P/reviewer-2", "claude").peer_id, "claude:real-1");
      assert.throws(() => relay.resolveSenderPeer("@P/reviewer", "claude"), /no registered peer has exactly that address/);
      assert.throws(() => relay.resolvePeerIdentityForRegistration("P/reviewer", "claude"), /is an address, not a session ID/);
      assert.deepEqual(relay.resolvePeerIdentityForRegistration("P/reviewer-2", "claude"), {
        agent_kind: "claude",
        native_id: "real-1",
      });

      // 设了 T3CODE_THREAD_ID 时，简写地址也按地址认人，不写 provider binding
      process.env.T3CODE_THREAD_ID = "t3-9";
      assert.equal(relay.resolveSenderPeer("agy:P/lead", "antigravity").peer_id, agy.peer_id);
      assert.equal(store.listPeerBindings().length, 0);
      assert.throws(() => store.upsertPeerBinding("antigravity", "P/lead", "t3code:t3-9"), /not a provider conversation ID/);
    } finally {
      if (prevT3 === undefined) delete process.env.T3CODE_THREAD_ID;
      else process.env.T3CODE_THREAD_ID = prevT3;
      store.close();
      env.cleanup();
    }
  });

  it("keeps hidden T3-hosted rows out of bare-alias ambiguity", () => {
    const env = createTempEnv();
    const store = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
    try {
      const owner = store.upsertPeer({ agent_kind: "t3code", native_id: "t3-1", project_name: "A", alias: "owner" });
      store.upsertPeer({ agent_kind: "antigravity", native_id: "prov-1", project_name: "A", alias: "X" });
      store.upsertPeerBinding("antigravity", "prov-1", owner.peer_id);
      const cc = store.upsertPeer({ agent_kind: "claude", native_id: "c-b", project_name: "B", alias: "X" });
      assert.equal(store.resolvePeer("@X")?.peer_id, cc.peer_id);
    } finally {
      store.close();
      env.cleanup();
    }
  });

  it("switches the gate from the CLI and refuses 'on' while installed copies are stale", () => {
    const env = createTempEnv();
    const fakeHome = path.join(env.dir, "home");
    const staleCopy = path.join(fakeHome, ".claude", "nuntia", "dist");
    fs.mkdirSync(staleCopy, { recursive: true });
    fs.writeFileSync(path.join(staleCopy, "core.mjs"), "// old build without the gate\n");
    const cliEnv = {
      ...process.env,
      NUNTIA_HOME: env.dir,
      NUNTIA_DB_PATH: env.dbPath,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      CLAUDE_CONFIG_DIR: path.join(fakeHome, ".claude"),
      CODEX_HOME: path.join(fakeHome, ".codex"),
    };
    const run = (args) =>
      execFileSync(process.execPath, [path.resolve("dist/cli.mjs"), "aliases", "agent-scoped", ...args], {
        env: cliEnv,
        encoding: "utf8",
        stdio: "pipe",
      });
    const cli = (...args) => JSON.parse(run(args)).agent_scoped_aliases;
    try {
      assert.equal(cli("status"), "off");
      assert.throws(
        () => run(["on"]),
        (err) => /predate agent-scoped aliases/.test(String(err.stderr)) && String(err.stderr).includes(staleCopy),
      );
      assert.equal(cli("status"), "off");
      assert.equal(cli("--force", "on"), "on");
      assert.equal(cli("off"), "off");
      assert.equal(cli("on", "--force"), "on");
    } finally {
      env.cleanup();
    }
  });

  it("skips the migration when another process holds the write lock, then migrates on a later open", async () => {
    const env = createTempEnv();
    const { DatabaseSync } = await import("node:sqlite");
    // 先用当前代码建好其余各表，再把 peers 换成 0.1.x 旧表：这样被锁住时只剩迁移需要写锁
    new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir }).close();
    const raw = new DatabaseSync(env.dbPath);
    raw.exec("DROP TABLE peers;");
    raw.exec(LEGACY_V01X_PEERS_DDL);
    // 0.1.x 打开过的库都带着这几个索引
    raw.exec(`
      CREATE INDEX idx_peers_agent_native ON peers(agent_kind, native_id);
      CREATE INDEX idx_peers_last_seen ON peers(last_seen_at DESC);
      CREATE INDEX idx_peers_project_alias ON peers(project_lower, alias_lower);
      CREATE INDEX idx_peers_alias_lower ON peers(alias_lower);
    `);
    raw
      .prepare(
        "INSERT INTO peers (peer_id, agent_kind, native_id, project_name, project_lower, alias, alias_lower, created_at, last_seen_at) " +
          "VALUES ('claude:a', 'claude', 'a', 'P', 'p', 'Lead', 'lead', 'x', 'x')",
      )
      .run();
    raw.exec("BEGIN IMMEDIATE;");
    try {
      const locked = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
      try {
        assert.equal(locked.isAgentScopedAliasesEnabled(), false);
        assert.equal(locked.getPeerById("claude:a")?.alias, "Lead");
      } finally {
        locked.close();
      }
    } finally {
      raw.exec("COMMIT;");
      raw.close();
    }
    const stillLegacy = await peersDdl(env.dbPath);
    assert.doesNotMatch(stillLegacy.sql, /agent_kind, alias_lower/);

    new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir }).close();
    const migrated = await peersDdl(env.dbPath);
    assert.match(migrated.sql, /agent_kind, alias_lower/);
    env.cleanup();
  });

  it("creates fresh databases with the agent-scoped constraint and the 0.1.x compatibility marker", async () => {
    const env = createTempEnv();
    const store = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
    const first = await peersDdl(env.dbPath);
    store.close();
    assert.match(first.sql, /UNIQUE\(project_lower, agent_kind, alias_lower\)/);
    assert.equal(legacyCodeWouldMigrate(first.sql), false);
    // 标记注释放在约束之后：删掉最后一列也不会把它带走
    {
      const { DatabaseSync } = await import("node:sqlite");
      const probe = new DatabaseSync(":memory:");
      probe.exec(first.sql);
      probe.exec("ALTER TABLE peers DROP COLUMN metadata_json;");
      const afterDrop = probe.prepare("SELECT sql FROM sqlite_master WHERE name = 'peers'").get().sql;
      probe.close();
      assert.equal(legacyCodeWouldMigrate(afterDrop), false);
    }
    const fresh = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
    assert.equal(fresh.isAgentScopedAliasesEnabled(), false);
    fresh.close();

    const again = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
    again.close();
    const second = await peersDdl(env.dbPath);
    assert.equal(second.rootpage, first.rootpage);
    env.cleanup();
  });
});
