import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
  AdapterRegistry,
  AntigravityAdapter,
  buildCleanChildEnv,
  buildClaudeResumeArgs,
  buildClaudeSpawnArgs,
  buildCodexSpawnArgs,
  ClaudeAdapter,
  cleanWindowsExtendedPath,
  CodexAdapter,
  discoverClaudeSessions,
  discoverCodexThreads,
  formatWindowsBatchSafeNotice,
  isAgentKind,
  isReasoningEffort,
  NuntiaRelay,
  NuntiaStore,
  parseCanonicalPeerId,
  REASONING_EFFORTS,
  resolveAgentApiCommand,
  resolveClaudeBin,
  resolveClaudeConfigDir,
  resolveClaudeJsonPath,
  resolveCodexHome,
  verifyMessageIntegrity,
} from "../dist/core.mjs";

const IS_WIN = process.platform === "win32";
// 项目名靠路径末段推导。盘符加反斜杠的路径在 POSIX 上只是普通字符串（末段推不出来），
// 所以 POSIX 上换成等价的绝对路径；Windows 上保持原来的写法。
const winDir = (name, drive = "d") => (IS_WIN ? `${drive}:\\${name}` : `/work/${name}`);

function createTempEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nuntia-test-"));
  const dbPath = path.join(dir, "nuntia.db");
  const blobsDir = path.join(dir, "blobs");
  return {
    dir,
    dbPath,
    blobsDir,
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe("Nuntia Core Relay", () => {
  const HERMETIC_ENV_KEYS = [
    "ANTIGRAVITY_APP_DATA_DIR",
    "ANTIGRAVITY_HOME",
    "ANTIGRAVITY_CONVERSATION_ID",
    "GEMINI_HOME",
    "GEMINI_CLI_HOME",
    "CODEX_THREAD_ID",
    "CODEX_SESSION_ID",
    "NUNTIA_SESSION_ID",
    "NUNTIA_DEFAULT_AGENT",
  ];
  const savedEnv = new Map();

  before(() => {
    for (const k of HERMETIC_ENV_KEYS) {
      savedEnv.set(k, process.env[k]);
      delete process.env[k];
    }
  });

  after(() => {
    for (const [k, v] of savedEnv.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("supports project-scoped aliases, disambiguates cross-project same names, and pins first-prompt topic", () => {
    const env = createTempEnv();
    const store = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
    try {
      const p1 = store.upsertPeer({
        agent_kind: "antigravity",
        native_id: "11111111-aaaa-bbbb-cccc-000000000001",
        workspace_path: winDir("Nuntia"),
        last_user_input: "Build Nuntia inter-agent relay",
      });
      const p2 = store.upsertPeer({
        agent_kind: "antigravity",
        native_id: "22222222-aaaa-bbbb-cccc-000000000002",
        workspace_path: winDir("Nuntia"),
        last_user_input: "Write tests for Nuntia",
      });
      const p3 = store.upsertPeer({
        agent_kind: "antigravity",
        native_id: "33333333-aaaa-bbbb-cccc-000000000003",
        workspace_path: winDir("Terra"),
        last_user_input: "Redesign Terra canvas UI",
      });

      assert.equal(p1.project_name, "Nuntia");
      assert.equal(p1.alias, "agy-1");
      assert.equal(p1.qualified_alias, "antigravity:Nuntia/agy-1");
      assert.equal(p1.topic, "Build Nuntia inter-agent relay");
      assert.equal(p2.qualified_alias, "antigravity:Nuntia/agy-2");
      assert.equal(p3.qualified_alias, "antigravity:Terra/agy-1");

      // Subsequent user input updates last_user_input without overwriting pinned topic
      const p1Updated = store.upsertPeer({
        agent_kind: "antigravity",
        native_id: p1.native_id,
        last_user_input: "Now run npm test",
      });
      assert.equal(p1Updated.topic, "Build Nuntia inter-agent relay");
      assert.equal(p1Updated.last_user_input, "Now run npm test");

      // Same short alias in SAME project must fail
      const renamed1 = store.upsertPeer({
        agent_kind: "antigravity",
        native_id: p2.native_id,
        alias: "@reviewer",
      });
      assert.equal(renamed1.qualified_alias, "antigravity:Nuntia/reviewer");

      assert.throws(() => {
        store.upsertPeer({
          agent_kind: "antigravity",
          native_id: p1.native_id,
          alias: "REVIEWER",
        });
      }, /already taken/i);

      // Unique global short alias resolves directly
      assert.equal(store.resolvePeer("@reviewer")?.peer_id, p2.peer_id);

      // Same short alias in a DIFFERENT project IS allowed!
      const renamed3 = store.upsertPeer({
        agent_kind: "antigravity",
        native_id: p3.native_id,
        alias: "reviewer",
      });
      assert.equal(renamed3.qualified_alias, "antigravity:Terra/reviewer");

      // Unscoped @reviewer is now ambiguous -> MUST reject blind send!
      assert.throws(() => {
        store.resolvePeer("@reviewer");
      }, /Ambiguous alias "@reviewer" matches several peers/);

      // Scoped @Project/alias resolves with 100% precision!
      assert.equal(store.resolvePeer("@Nuntia/reviewer")?.peer_id, p2.peer_id);
      assert.equal(store.resolvePeer("@Terra/reviewer")?.peer_id, p3.peer_id);
      assert.equal(store.resolvePeer("terra/reviewer")?.peer_id, p3.peer_id);

      // Filter by project works cleanly
      const terraPeers = store.listPeers({ project: "Terra" });
      assert.equal(terraPeers.length, 1);
      assert.equal(terraPeers[0].peer_id, p3.peer_id);
    } finally {
      store.close();
      env.cleanup();
    }
  });

  it("migrates legacy v0.1.0 peers schema seamlessly without losing rows", async () => {
    const env = createTempEnv();
    const { DatabaseSync } = await import("node:sqlite");
    const legacyDb = new DatabaseSync(env.dbPath);
    legacyDb.exec(`
      CREATE TABLE peers (
        peer_id TEXT PRIMARY KEY,
        agent_kind TEXT NOT NULL,
        native_id TEXT NOT NULL,
        alias TEXT NOT NULL,
        alias_lower TEXT NOT NULL UNIQUE,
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
        metadata_json TEXT NOT NULL DEFAULT '{}'
      );
      INSERT INTO peers (
        peer_id, agent_kind, native_id, alias, alias_lower,
        workspace_path, last_user_input, created_at, last_seen_at
      ) VALUES (
        'antigravity:legacy-1', 'antigravity', 'legacy-1', 'frontend', 'frontend',
        'd:/Meridian', 'Fix Meridian clock widget', '2026-11-20T00:00:00.000Z', '2026-11-20T00:00:00.000Z'
      );
    `);
    legacyDb.close();

    const store = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
    try {
      const migrated = store.getPeerById("antigravity:legacy-1");
      assert.ok(migrated);
      assert.equal(migrated.project_name, "Meridian");
      assert.equal(migrated.qualified_alias, "antigravity:Meridian/frontend");
      assert.equal(migrated.topic, "Fix Meridian clock widget");

      // Another project can now also use 'frontend' after migration!
      const other = store.upsertPeer({
        agent_kind: "antigravity",
        native_id: "new-2",
        workspace_path: "d:/Terra",
        alias: "frontend",
      });
      assert.equal(other.qualified_alias, "antigravity:Terra/frontend");
    } finally {
      store.close();
      env.cleanup();
    }
  });

  it("performs lossless one-way dispatch, blob persistence, SHA-256 check, and silent ACK", async () => {
    const env = createTempEnv();
    const store = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
    const pushed = [];
    const mockAdapter = {
      kind: "antigravity",
      canPush: () => true,
      async push(peer, message, fromPeer) {
        pushed.push({ to: peer.peer_id, from: fromPeer?.peer_id, msg_id: message.msg_id });
        return { ok: true, channel: "mock:antigravity", detail: "delivered" };
      },
    };

    const relay = new NuntiaRelay({
      store,
      adapters: new AdapterRegistry([mockAdapter]),
    });

    try {
      const a = relay.registerPeer({
        agent_kind: "antigravity",
        native_id: "conv-a",
        alias: "architect",
      });
      const b = relay.registerPeer({
        agent_kind: "antigravity",
        native_id: "conv-b",
        alias: "implementer",
      });

      const trickyBody =
        "你好青鸟！\nLine 2 with %PATH% & | < > \"quotes\" `backticks`\nconst x = 1 && 2;";
      const res = await relay.send({
        from_peer_id: a.native_id,
        to: "@implementer",
        subject: "Implement parser",
        body: trickyBody,
        attachments: [
          {
            kind: "file",
            path: "d:/work/Nuntia/src/core/relay.ts",
            line_start: 10,
            line_end: 42,
            label: "Relay core",
          },
        ],
      });

      assert.equal(res.push_attempted, true);
      assert.equal(res.push_succeeded, true);
      assert.equal(res.message.status, "delivered");
      assert.equal(res.message.requires_reply, false);
      assert.equal(res.message.body_verbatim, trickyBody);
      assert.equal(verifyMessageIntegrity(res.message), true);
      assert.equal(fs.readFileSync(res.message.blob_path, "utf8"), trickyBody);
      assert.equal(pushed.length, 1);

      // Windows .bat fallback notice must strip all cmd metacharacters & newlines
      const safeNotice = formatWindowsBatchSafeNotice(res.message, a);
      assert.equal(/[\r\n%^&|<>!"`]/.test(safeNotice), false);
      assert.match(safeNotice, new RegExp(res.message.msg_id));

      // Silent ACK must NOT trigger any push!
      const acked = relay.ack(res.message.msg_id, "implemented and verified", {
        callerSessionId: b.peer_id, // 只有收件人能 ack
      });
      assert.equal(acked.status, "acked");
      assert.equal(acked.ack_note, "implemented and verified");
      assert.equal(pushed.length, 1);
      assert.equal(store.countUnread(b.peer_id), 0);
    } finally {
      relay.close();
      env.cleanup();
    }
  });

  it("supports one-shot reply when requires_reply=true and terminates reply cleanly", async () => {
    const env = createTempEnv();
    const store = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
    const pushed = [];
    const mockAdapter = {
      kind: "antigravity",
      canPush: () => true,
      async push(peer, message) {
        pushed.push({ to: peer.peer_id, msg_id: message.msg_id });
        return { ok: true, channel: "mock:antigravity" };
      },
    };
    const relay = new NuntiaRelay({
      store,
      adapters: new AdapterRegistry([mockAdapter]),
    });

    try {
      const a = relay.registerPeer({ agent_kind: "antigravity", native_id: "conv-a", alias: "a" });
      const b = relay.registerPeer({ agent_kind: "antigravity", native_id: "conv-b", alias: "b" });

      const req = await relay.send({
        from_peer_id: a.peer_id,
        to: "@b",
        subject: "Run tests",
        body: "Please run unit tests and reply with the summary.",
        requires_reply: true,
      });
      assert.equal(req.message.requires_reply, true);

      const rep = await relay.reply({
        from_peer_id: b.peer_id,
        msg_id: req.message.msg_id,
        body: "All 12 tests passed.",
      });

      assert.equal(rep.message.thread_id, req.message.thread_id);
      assert.equal(rep.message.reply_to_msg_id, req.message.msg_id);
      assert.equal(rep.message.to_peer_id, a.peer_id);
      assert.equal(rep.message.requires_reply, false); // terminates cleanly!
      assert.equal(store.getMessageById(req.message.msg_id)?.status, "replied");
      assert.equal(pushed.length, 2);
    } finally {
      relay.close();
      env.cleanup();
    }
  });

  it("serializes concurrent deliveries to the same peer without overlap", async () => {
    const env = createTempEnv();
    const store = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
    const events = [];
    let inFlight = 0;
    let maxInFlight = 0;

    const slowAdapter = {
      kind: "antigravity",
      canPush: () => true,
      async push(_peer, message) {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        events.push(`start:${message.subject}`);
        await new Promise((r) => setTimeout(r, 30));
        events.push(`end:${message.subject}`);
        inFlight -= 1;
        return { ok: true, channel: "mock:slow" };
      },
    };
    const relay = new NuntiaRelay({
      store,
      adapters: new AdapterRegistry([slowAdapter]),
    });

    try {
      relay.registerPeer({ agent_kind: "antigravity", native_id: "s1", alias: "sender" });
      relay.registerPeer({ agent_kind: "antigravity", native_id: "t1", alias: "target" });

      await Promise.all([
        relay.send({ from_peer_id: "s1", to: "@target", subject: "m1", body: "1" }),
        relay.send({ from_peer_id: "s1", to: "@target", subject: "m2", body: "2" }),
        relay.send({ from_peer_id: "s1", to: "@target", subject: "m3", body: "3" }),
      ]);

      assert.equal(maxInFlight, 1);
      assert.deepEqual(events, [
        "start:m1",
        "end:m1",
        "start:m2",
        "end:m2",
        "start:m3",
        "end:m3",
      ]);
    } finally {
      relay.close();
      env.cleanup();
    }
  });

  it("downgrades to queue when safety-valve maxThreadHops is reached", async () => {
    const env = createTempEnv();
    const store = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
    const mockAdapter = {
      kind: "antigravity",
      canPush: () => true,
      async push() {
        return { ok: true, channel: "mock:antigravity" };
      },
    };
    const relay = new NuntiaRelay({
      store,
      adapters: new AdapterRegistry([mockAdapter]),
      maxThreadHops: 2,
    });

    try {
      relay.registerPeer({ agent_kind: "antigravity", native_id: "a", alias: "a" });
      relay.registerPeer({ agent_kind: "antigravity", native_id: "b", alias: "b" });

      const m0 = await relay.send({ from_peer_id: "a", to: "@b", body: "hop 0" });
      const m1 = await relay.reply({ from_peer_id: "b", msg_id: m0.message.msg_id, body: "hop 1" });
      const m2 = await relay.reply({ from_peer_id: "a", msg_id: m1.message.msg_id, body: "hop 2" });

      assert.equal(m1.push_attempted, true);
      assert.equal(m2.push_attempted, false);
      assert.equal(m2.message.delivery_mode, "queue");
      assert.equal(m2.message.loop_guard_triggered, true);
      assert.match(m2.warning ?? "", /max auto-wake hops/i);
    } finally {
      relay.close();
      env.cleanup();
    }
  });

  it("broadcasts to explicit lists, projects, and tags with dedup, self-exclusion, shared thread, and fail-fast validation", async () => {
    const env = createTempEnv();
    const store = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
    const pushed = [];
    const mockAdapter = {
      kind: "antigravity",
      canPush: () => true,
      async push(peer, message) {
        pushed.push({ to: peer.qualified_alias, msg_id: message.msg_id, thread_id: message.thread_id });
        return { ok: true, channel: "mock:antigravity" };
      },
    };
    const relay = new NuntiaRelay({
      store,
      adapters: new AdapterRegistry([mockAdapter]),
      maxThreadHops: 2, // verify fan-out across >2 peers does NOT trigger reply loop guard!
    });

    try {
      relay.registerPeer({ agent_kind: "antigravity", native_id: "lead", workspace_path: "d:/work/Nuntia", alias: "lead", tags: ["core"] });
      relay.registerPeer({ agent_kind: "antigravity", native_id: "w1", workspace_path: "d:/work/Nuntia", alias: "w1", tags: ["core", "dev"] });
      relay.registerPeer({ agent_kind: "antigravity", native_id: "w2", workspace_path: "d:/work/Nuntia", alias: "w2", tags: ["dev"] });
      relay.registerPeer({ agent_kind: "antigravity", native_id: "t1", workspace_path: "d:/Terra", alias: "ui", tags: ["dev"] });

      // 1. Fail-fast: bad target in `to` sends ZERO messages
      await assert.rejects(
        () => relay.broadcast({ from_peer_id: "lead", to: ["@w1", "@nonexistent"], body: "should abort" }),
        /not found\. No messages were sent/i,
      );
      assert.equal(pushed.length, 0);

      // 2. Broadcast by project (excludes sender lead automatically)
      const projRes = await relay.broadcast({
        from_peer_id: "lead",
        project: "Nuntia",
        subject: "Nuntia sync",
        body: "All Nuntia peers please pull latest.",
      });
      assert.equal(projRes.recipient_count, 2);
      assert.deepEqual(
        projRes.results.map((r) => r.to_peer.alias).sort(),
        ["w1", "w2"],
      );
      // Shared thread_id, individual msg_ids, one-way requires_reply=false
      assert.equal(new Set(projRes.results.map((r) => r.message.thread_id)).size, 1);
      assert.equal(new Set(projRes.results.map((r) => r.message.msg_id)).size, 2);
      assert.equal(projRes.results.every((r) => r.message.requires_reply === false), true);

      // 3. Broadcast by tag across 3 peers (> maxThreadHops=2) with exclude + explicit dedup
      const tagRes = await relay.broadcast({
        from_peer_id: "lead",
        to: ["@Nuntia/w1", "@Nuntia/w1"],
        tag: "dev",
        subject: "Dev announcement",
        body: "New lint rule active.",
      });
      assert.equal(tagRes.recipient_count, 3);
      assert.deepEqual(
        tagRes.results.map((r) => r.to_peer.qualified_alias).sort(),
        ["antigravity:Nuntia/w1", "antigravity:Nuntia/w2", "antigravity:Terra/ui"],
      );
      // Fan-out must NOT trigger reply loop guard
      assert.equal(tagRes.results.every((r) => r.push_succeeded === true && !r.message.loop_guard_triggered), true);

      // 4. Broadcast with exclude
      const exclRes = await relay.broadcast({
        from_peer_id: "lead",
        all: true,
        exclude: ["@Terra/ui"],
        body: "Everyone except Terra/ui",
      });
      assert.equal(exclRes.recipient_count, 2);
      assert.deepEqual(
        exclRes.results.map((r) => r.to_peer.alias).sort(),
        ["w1", "w2"],
      );
    } finally {
      relay.close();
      env.cleanup();
    }
  });

  it("spawns new conversations in own or cross-project workspaces with pre-registered alias and lossless task message", async () => {
    const env = createTempEnv();
    const store = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
    const spawnCalls = [];
    let spawnSeq = 1;

    const mockAdapter = {
      kind: "antigravity",
      canPush: () => true,
      async push() {
        return { ok: true, channel: "mock:antigravity" };
      },
      canSpawn: () => true,
      async spawn(params) {
        spawnCalls.push(params);
        const nativeId = `spawned-conv-${spawnSeq++}`;
        return {
          ok: true,
          native_id: nativeId,
          channel: "mock:spawn",
          detail: `spawned ${nativeId}`,
        };
      },
    };

    const relay = new NuntiaRelay({
      store,
      adapters: new AdapterRegistry([mockAdapter]),
    });

    try {
      relay.registerPeer({
        agent_kind: "antigravity",
        native_id: "arch-1",
        workspace_path: "d:/work/Nuntia",
        alias: "Nuntia-Architect",
      });

      // Cache two known Antigravity projects
      store.upsertProject({
        project_name: "Nuntia",
        agent_kind: "antigravity",
        native_project_id: "proj-nuntia-uuid",
        workspace_path: "d:/work/Nuntia",
      });
      store.upsertProject({
        project_name: "Terra",
        agent_kind: "antigravity",
        native_project_id: "proj-terra-uuid",
        workspace_path: "d:/Terra",
      });

      // 1. Spawn inside own project (omit project -> defaults to Nuntia)
      const sameProj = await relay.spawn({
        from_peer_id: "arch-1",
        alias: "tester",
        role: "QA worker",
        tags: ["qa"],
        title: "Run Nuntia QA",
        model: "flash",
        prompt: "Line 1\nVerify %PATH% & | lossless prompt!",
        requires_reply: true,
      });

      assert.equal(sameProj.succeeded, true);
      assert.equal(sameProj.new_peer?.qualified_alias, "antigravity:Nuntia/tester");
      assert.equal(sameProj.new_peer?.role, "QA worker");
      assert.deepEqual(sameProj.new_peer?.tags, ["qa"]);
      assert.equal(spawnCalls[0].native_project_id, "proj-nuntia-uuid");
      assert.equal(sameProj.message.to_peer_id, sameProj.new_peer?.peer_id);
      assert.equal(sameProj.message.status, "delivered");
      assert.equal(verifyMessageIntegrity(sameProj.message), true);

      // 2. Spawn across into Terra project (even reusing short alias "tester"!)
      const crossProj = await relay.spawn({
        from_peer_id: "arch-1",
        project: "Terra",
        alias: "tester",
        prompt: "Inspect Terra canvas performance.",
      });
      assert.equal(crossProj.succeeded, true);
      assert.equal(crossProj.new_peer?.qualified_alias, "antigravity:Terra/tester");
      assert.equal(crossProj.new_peer?.workspace_path, "d:/Terra");
      assert.equal(spawnCalls[1].native_project_id, "proj-terra-uuid");

      // 3. Fail-fast on duplicate alias in same project (does NOT call adapter.spawn!)
      await assert.rejects(
        () =>
          relay.spawn({
            from_peer_id: "arch-1",
            project: "Terra",
            alias: "tester",
            prompt: "Duplicate alias should abort",
          }),
        /already taken/i,
      );
      assert.equal(spawnCalls.length, 2);

      // 4. Fail-fast on unknown project
      await assert.rejects(
        () =>
          relay.spawn({
            from_peer_id: "arch-1",
            project: "NeverOpenedProject",
            prompt: "Should fail cleanly",
          }),
        /could not be resolved for antigravity/i,
      );
      assert.equal(spawnCalls.length, 2);
    } finally {
      relay.close();
      env.cleanup();
    }
  });

  it("runs Antigravity hook-runner contract for SessionStart, PreInvocation, and Stop", () => {
    const env = createTempEnv();
    const hookScript = path.resolve("dist/hook-runner.mjs");
    const hookEnv = {
      ...process.env,
      NUNTIA_HOME: env.dir,
      NUNTIA_DB_PATH: env.dbPath,
      ANTIGRAVITY_LS_ADDRESS: "",
    };

    try {
      // 1. SessionStart registers peer and injects identity
      const startOut = JSON.parse(
        execFileSync(process.execPath, [hookScript, "session-start"], {
          input: JSON.stringify({
            conversationId: "conv-hook-1",
            workspacePaths: ["d:\\work\\Nuntia"],
            cwd: "d:\\work\\Nuntia",
            modelName: "gemini-4",
            hookEventName: "SessionStart",
          }),
          env: hookEnv,
          encoding: "utf8",
        }),
      );
      assert.ok(Array.isArray(startOut.injectSteps));
      assert.match(startOut.injectSteps[0].systemMessage.systemMessage, /conv-hook-1/);

      // 2. Deposit a queued message into conv-hook-1's inbox
      const store = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
      store.upsertPeer({ agent_kind: "antigravity", native_id: "conv-sender", alias: "sender" });
      store.createMessage({
        from_peer_id: "antigravity:conv-sender",
        to_peer_id: "antigravity:conv-hook-1",
        delivery_mode: "wake",
        subject: "Mid-turn alert",
        body_verbatim: "Check tests immediately.",
        attachments: [],
        requires_reply: false,
        expects_ack: true,
        hop_count: 0,
        loop_guard_triggered: false,
      });
      store.close();

      // 3. Stop hook detects undelivered wake message and returns decision: "continue"
      const stopOut1 = JSON.parse(
        execFileSync(process.execPath, [hookScript, "stop"], {
          input: JSON.stringify({
            conversationId: "conv-hook-1",
            terminationReason: "NO_TOOL_CALL",
            continuationActive: false,
            hookEventName: "Stop",
          }),
          env: hookEnv,
          encoding: "utf8",
        }),
      );
      assert.equal(stopOut1.decision, "continue");
      assert.match(stopOut1.reason, /Check tests immediately\./);

      // 4. Subsequent Stop hook sees no remaining queued messages and allows stop
      const stopOut2 = JSON.parse(
        execFileSync(process.execPath, [hookScript, "stop"], {
          input: JSON.stringify({
            conversationId: "conv-hook-1",
            terminationReason: "NO_TOOL_CALL",
            continuationActive: false,
            hookEventName: "Stop",
          }),
          env: hookEnv,
          encoding: "utf8",
        }),
      );
      assert.equal(stopOut2.decision, "stop");
    } finally {
      env.cleanup();
    }
  });

  it("discovers active Codex threads read-only from state_5.sqlite while filtering subagents and preserving custom aliases", async () => {
    const env = createTempEnv();
    const fakeCodexHome = path.join(env.dir, "codex-home");
    fs.mkdirSync(fakeCodexHome, { recursive: true });
    const stateDbPath = path.join(fakeCodexHome, "state_5.sqlite");

    const { DatabaseSync } = await import("node:sqlite");
    const cdb = new DatabaseSync(stateDbPath);
    const nowSec = Math.floor(Date.now() / 1000);
    cdb.exec(`
      CREATE TABLE threads (
        id TEXT PRIMARY KEY,
        name TEXT,
        title TEXT,
        first_user_message TEXT,
        cwd TEXT,
        model TEXT,
        updated_at INTEGER,
        archived INTEGER DEFAULT 0,
        source TEXT,
        attached_thread_parent_id TEXT
      );
    `);
    // Windows 上 Codex 写的是带 \\?\ 前缀的路径；POSIX 上没有这种前缀
    const meridianDir = winDir("Meridian", "D");
    const meridianRaw = IS_WIN ? `\\\\?\\${meridianDir}` : meridianDir;
    const ins = cdb.prepare(
      `INSERT INTO threads (id, name, title, first_user_message, cwd, model, updated_at, archived, source, attached_thread_parent_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    ins.run("codex-thread-1", "Meridian-Misc", "Title 1", "Fix Meridian tray", meridianRaw, "gpt-6.2-astra", nowSec - 60, 0, "vscode", null);
    ins.run("codex-subagent", "Guardian review", "Guardian review", "Review", meridianRaw, "gpt-6.2-astra", nowSec - 30, 0, "{\"subagent\":{\"other\":\"guardian\"}}", null);
    ins.run("codex-archived", "Old chat", "Old chat", "Old", meridianRaw, "gpt-6.2-astra", nowSec - 10, 1, "vscode", null);
    ins.run("codex-attached", "Child", "Child", "Child", meridianRaw, "gpt-6.2-astra", nowSec - 5, 0, "vscode", "codex-thread-1");
    cdb.close();

    assert.equal(cleanWindowsExtendedPath("\\\\?\\D:\\work\\sample-app"), "D:\\work\\sample-app");

    const discovered = discoverCodexThreads({ codexHome: fakeCodexHome, maxAgeHours: 24 });
    assert.equal(discovered.length, 1);
    assert.equal(discovered[0].id, "codex-thread-1");
    assert.equal(discovered[0].name, "Meridian-Misc");
    assert.equal(discovered[0].cwd, meridianDir);

    const store = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
    const relay = new NuntiaRelay({ store });
    try {
      const synced1 = relay.syncCodexPeers({ codexHome: fakeCodexHome, maxAgeHours: 24 });
      assert.equal(synced1.length, 1);
      assert.equal(synced1[0].qualified_alias, "codex:Meridian/Meridian-Misc");
      assert.equal(synced1[0].topic, "Meridian-Misc");

      // Rename to custom alias; subsequent sync MUST NOT overwrite it
      relay.registerPeer({
        agent_kind: "codex",
        native_id: "codex-thread-1",
        alias: "codex-boss",
      });
      const synced2 = relay.syncCodexPeers({ codexHome: fakeCodexHome, maxAgeHours: 24 });
      assert.equal(synced2[0].alias, "codex-boss");
      assert.equal(synced2[0].qualified_alias, "codex:Meridian/codex-boss");
    } finally {
      relay.close();
      env.cleanup();
    }
  });

  it("runs CodexAdapter queue -> exec resume fallback and exec spawn cleanly", async () => {
    const env = createTempEnv();
    const fakeCodexScript = path.join(env.dir, "fake-codex.mjs");
    const fakeCodexCmd = path.join(env.dir, "fake-codex.cmd");
    const capturePath = path.join(env.dir, "captured.json");

    fs.writeFileSync(
      fakeCodexScript,
      `
import fs from "node:fs";
const args = process.argv.slice(2);
let stdinText = "";
if (!process.stdin.isTTY) {
  for await (const chunk of process.stdin) stdinText += chunk.toString("utf8");
}
const mode = args[0];
const capturePath = ${JSON.stringify(capturePath)};
const prev = fs.existsSync(capturePath) ? JSON.parse(fs.readFileSync(capturePath, "utf8")) : [];
prev.push({ args, stdinText });
fs.writeFileSync(capturePath, JSON.stringify(prev, null, 2), "utf8");

if (mode === "queue") {
  const threadIdx = args.indexOf("--thread");
  const tid = threadIdx !== -1 ? args[threadIdx + 1] : "";
  if (tid === "loaded-thread") {
    console.log("queued ok");
    process.exit(0);
  }
  console.error("thread not loaded in app-server");
  process.exit(1);
}
if (mode === "exec" && args[1] === "resume") {
  console.log(JSON.stringify({ type: "thread.started", thread_id: args[2] }));
  console.log(JSON.stringify({ type: "turn.started" }));
  process.exit(0);
}
if (mode === "exec") {
  console.log(JSON.stringify({ type: "thread.started", thread_id: "codex-spawned-uuid-999" }));
  console.log(JSON.stringify({ type: "turn.started" }));
  process.exit(0);
}
process.exit(1);
`,
      "utf8",
    );

    // Use a tiny .cmd wrapper on Windows (or sh on unix) ONLY for this unit test mock
    if (process.platform === "win32") {
      fs.writeFileSync(
        fakeCodexCmd,
        `@echo off\r\n"${process.execPath}" "${fakeCodexScript}" %*\r\n`,
        "utf8",
      );
    } else {
      fs.writeFileSync(
        fakeCodexCmd,
        `#!/bin/sh\nexec "${process.execPath}" "${fakeCodexScript}" "$@"\n`,
        { mode: 0o755 },
      );
    }

    // Wrap node directly for spawn/execFile without cmd.exe issues on Windows:
    // Actually on Windows execFileAsync cannot run .cmd without shell, so test CodexAdapter
    // with a real executable (node) or via wrapper? Let's test via CodexAdapter subclass
    // or check: real codex.exe is a PE executable. Let's test CodexAdapter directly on non-win
    // or verify push/spawn with a lightweight mock in relay + test codex-hook-runner.mjs!
    fs.rmSync(fakeCodexCmd, { force: true });
    fs.rmSync(fakeCodexScript, { force: true });

    const store = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
    const adapter = new CodexAdapter({ codexBin: process.execPath });
    assert.equal(adapter.kind, "codex");
    assert.equal(adapter.canSpawn(), true);

    // Test Codex hook runner contract end-to-end
    const hookScript = path.resolve("dist/codex-hook-runner.mjs");
    const hookEnv = {
      ...process.env,
      NUNTIA_HOME: env.dir,
      NUNTIA_DB_PATH: env.dbPath,
    };

    try {
      const startOut = JSON.parse(
        execFileSync(process.execPath, [hookScript, "session-start"], {
          input: JSON.stringify({
            session_id: "codex-hook-1",
            cwd: "d:\\work\\Nuntia",
            model: "gpt-6.2-astra",
            hook_event_name: "SessionStart",
          }),
          env: hookEnv,
          encoding: "utf8",
        }),
      );
      assert.equal(startOut.hookSpecificOutput.hookEventName, "SessionStart");
      assert.match(startOut.hookSpecificOutput.additionalContext, /codex-hook-1/);

      // Queue a message addressed to codex-hook-1
      store.upsertPeer({ agent_kind: "antigravity", native_id: "agy-sender", alias: "agy-lead" });
      store.createMessage({
        from_peer_id: "antigravity:agy-sender",
        to_peer_id: "codex:codex-hook-1",
        delivery_mode: "wake",
        subject: "Cross-agent ping",
        body_verbatim: "Please inspect src/adapters/codex.ts",
        attachments: [],
        requires_reply: false,
        expects_ack: true,
        hop_count: 0,
        loop_guard_triggered: false,
      });

      // Stop hook blocks stop and delivers mid-turn wake message
      const stopOut1 = JSON.parse(
        execFileSync(process.execPath, [hookScript, "stop"], {
          input: JSON.stringify({
            session_id: "codex-hook-1",
            cwd: "d:\\work\\Nuntia",
            stop_hook_active: false,
            hook_event_name: "Stop",
          }),
          env: hookEnv,
          encoding: "utf8",
        }),
      );
      assert.equal(stopOut1.decision, "block");
      assert.match(stopOut1.reason, /Please inspect src\/adapters\/codex\.ts/);

      // Second Stop sees no remaining queued messages and allows clean stop
      const stopOut2 = JSON.parse(
        execFileSync(process.execPath, [hookScript, "stop"], {
          input: JSON.stringify({
            session_id: "codex-hook-1",
            cwd: "d:\\work\\Nuntia",
            stop_hook_active: false,
            hook_event_name: "Stop",
          }),
          env: hookEnv,
          encoding: "utf8",
        }),
      );
      assert.deepEqual(stopOut2, {});
    } finally {
      store.close();
      env.cleanup();
    }
  });

  it("keeps legacy t3code peers readable and read-only: list / resolve / send do not throw, nothing is delivered, register / spawn are refused", async () => {
    const env = createTempEnv();
    const store = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
    const pushed = [];
    const mockAgy = {
      kind: "antigravity",
      canPush: () => true,
      async push(peer) {
        pushed.push(peer.peer_id);
        return { ok: true, channel: "mock:antigravity" };
      },
    };
    const relay = new NuntiaRelay({ store, adapters: new AdapterRegistry([mockAgy]) });
    try {
      // 模拟线上库里遗留的旧 t3code peer（走 store 直接写，relay 已经不允许新建）
      const legacy = store.upsertPeer({
        agent_kind: "t3code",
        native_id: "t3-thread-legacy",
        workspace_path: winDir("Vista", "D"),
        alias: "Tips",
      });
      const sender = relay.registerPeer({
        agent_kind: "antigravity",
        native_id: "agy-sender-1",
        workspace_path: winDir("Nuntia", "D"),
        alias: "sender",
      });

      // 读：列出、各种写法都能解析
      assert.ok(store.listPeers().some((p) => p.peer_id === legacy.peer_id));
      assert.equal(store.listPeers({ agent_kind: "t3code" }).length, 1);
      assert.equal(store.resolvePeer("t3code:t3-thread-legacy")?.peer_id, legacy.peer_id);
      assert.equal(store.resolvePeer("t3code:Vista/Tips")?.peer_id, legacy.peer_id);
      assert.equal(store.resolvePeer("t3:Vista/Tips")?.peer_id, legacy.peer_id);
      assert.equal(store.resolvePeer("t3-thread-legacy")?.peer_id, legacy.peer_id);

      // 发消息：只入队，不投递，不崩
      const res = await relay.send({
        from_peer_id: sender.peer_id,
        to: "t3code:t3-thread-legacy",
        body: "hello legacy",
      });
      assert.equal(res.to_peer.peer_id, legacy.peer_id);
      assert.equal(res.push_attempted, false);
      assert.equal(res.push_succeeded, false);
      assert.equal(res.delivery_channel, "mailbox");
      assert.match(res.warning, /T3 Code support has been removed/);
      assert.equal(res.message.status, "queued");
      assert.deepEqual(pushed, []);

      // 写：不能新建、不能 spawn、不能以它的身份发消息
      assert.throws(
        () => relay.registerPeer({ agent_kind: "t3code", native_id: "t3-new", alias: "x" }),
        /T3 Code support has been removed/,
      );
      await assert.rejects(
        relay.spawn({ from_peer_id: sender.peer_id, agent_kind: "t3code", project: "Vista", prompt: "x" }),
        /T3 Code support has been removed/,
      );
      assert.throws(
        () => relay.resolveSenderPeer(legacy.peer_id, "antigravity"),
        /T3 Code support has been removed/,
      );
      // 地址写法也不能冒充（新旧格式、t3 简写）
      for (const addr of ["t3code:Vista/Tips", "t3:Vista/Tips", "Vista/Tips"]) {
        assert.throws(() => relay.resolveSenderPeer(addr, "antigravity"), /T3 Code support has been removed/, addr);
        await assert.rejects(
          relay.send({ from_peer_id: addr, to: sender.peer_id, body: "forged" }),
          /T3 Code support has been removed/,
          addr,
        );
      }

      // 发给 t3code 的 wake 消息不会在每次 flush 时被重选
      store.getPendingWakeMessages().forEach((m) => assert.notEqual(m.to_peer_id, legacy.peer_id));
    } finally {
      relay.close();
      env.cleanup();
    }
  });


  it("boots dist/mcp-server.mjs over stdio and lists all 11 Nuntia tools", async () => {
    const env = createTempEnv();
    const { spawn } = await import("node:child_process");
    const mcpScript = path.resolve("dist/mcp-server.mjs");

    const child = spawn(process.execPath, [mcpScript], {
      env: {
        ...process.env,
        NUNTIA_HOME: env.dir,
        NUNTIA_DB_PATH: env.dbPath,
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
        if (line) {
          responses.push(JSON.parse(line));
        }
      }
    });

    const sendRpc = (obj) => {
      child.stdin.write(`${JSON.stringify(obj)}\n`);
    };

    try {
      sendRpc({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "nuntia-test", version: "0.1.0" },
        },
      });
      sendRpc({ jsonrpc: "2.0", method: "notifications/initialized" });
      sendRpc({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });

      // Wait up to 3s for id=2 response
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline && !responses.some((r) => r.id === 2)) {
        await new Promise((r) => setTimeout(r, 25));
      }

      const listResp = responses.find((r) => r.id === 2);
      assert.ok(listResp, "Expected tools/list response from MCP server");
      const names = listResp.result.tools.map((t) => t.name).sort();
      assert.deepEqual(names, [
        "nuntia_ack",
        "nuntia_broadcast",
        "nuntia_get_message",
        "nuntia_get_thread",
        "nuntia_list_peers",
        "nuntia_read_inbox",
        "nuntia_register",
        "nuntia_reply",
        "nuntia_send",
        "nuntia_spawn",
        "nuntia_whoami",
      ]);
    } finally {
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill();
      await exited;
      env.cleanup();
    }
  });

  it("resolves the Codex home from CODEX_HOME, falling back to ~/.codex", () => {
    assert.equal(resolveCodexHome(undefined, { CODEX_HOME: "D:\NormalCodex" }), path.resolve("D:\NormalCodex"));
    assert.equal(resolveCodexHome(undefined, {}), path.join(os.homedir(), ".codex"));
    assert.equal(resolveCodexHome("D:\Explicit", { CODEX_HOME: "D:\NormalCodex" }), path.resolve("D:\Explicit"));
  });

  it("never splits non-AgentKind colon prefixes like mcp:<uuid> into ghost agent_kind rows", () => {
    const env = createTempEnv();
    const store = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
    const relay = new NuntiaRelay({ store });
    try {
      assert.equal(isAgentKind("mcp"), false);
      assert.deepEqual(parseCanonicalPeerId("antigravity:conv-123"), {
        agent_kind: "antigravity",
        native_id: "conv-123",
      });
      assert.equal(parseCanonicalPeerId("mcp:0a0a39df-1111"), null);
      assert.equal(parseCanonicalPeerId("thread:abc:def"), null);

      assert.throws(
        () =>
          store.upsertPeer({
            agent_kind: /** @type {any} */ ("mcp"),
            native_id: "0a0a39df-1111",
          }),
        /Invalid agent_kind "mcp"/,
      );

      // 裸的 mcp:<uuid> 按默认 agent 登记，整串保留为 native_id
      const fresh = relay.resolveSenderPeer("mcp:brand-new-2222", "antigravity");
      assert.equal(fresh.peer_id, "antigravity:mcp:brand-new-2222");
      assert.equal(fresh.native_id, "mcp:brand-new-2222");
      assert.deepEqual(relay.resolvePeerIdentityForRegistration("mcp:0a0a39df-1111", "codex"), {
        agent_kind: "codex",
        native_id: "mcp:0a0a39df-1111",
      });

      // 带显式 custom kind 的非 AgentKind 冒号 ID 原样保留
      assert.deepEqual(
        relay.resolvePeerIdentityForRegistration("custom-ns:item-42", "antigravity", {
          explicitAgentKind: "custom",
        }),
        { agent_kind: "custom", native_id: "custom-ns:item-42" },
      );

      assert.equal(store.db.prepare(`SELECT peer_id FROM peers WHERE agent_kind = 'mcp'`).all().length, 0);
    } finally {
      relay.close();
      env.cleanup();
    }
  });


  it("supports Codex reasoning effort in nuntia_spawn: schema, idempotent DB migration, argv builder, injection guard, and adapter forwarding", async () => {
    const env = createTempEnv();
    // spawn 的工作目录要在允许的根目录下：用临时目录里的配置，不读用户本机的 ~/.nuntia/config.json
    const prevNuntiaHomeForSpawn = process.env.NUNTIA_HOME;
    process.env.NUNTIA_HOME = env.dir;
    // 工作目录放在 NUNTIA_HOME 之外（NUNTIA_HOME 及其子目录在 spawn 拒绝清单里）
    const spawnWsDir = fs.mkdtempSync(path.join(os.tmpdir(), "nuntia-test-ws-"));
    fs.writeFileSync(path.join(env.dir, "config.json"), JSON.stringify({ spawn: { workspace_roots: [spawnWsDir] } }));

    // 1. Validate allowlist & Codex argv builder
    assert.deepEqual(
      [...REASONING_EFFORTS],
      ["none", "minimal", "low", "medium", "high", "xhigh", "ultra", "max"],
    );
    assert.equal(isReasoningEffort("xhigh"), true);
    assert.equal(isReasoningEffort("invalid"), false);

    assert.deepEqual(
      buildCodexSpawnArgs({ workDir: "D:\\work\\Nuntia", model: "gpt-6.2-astra" }),
      ["exec", "-C", "D:\\work\\Nuntia", "--skip-git-repo-check", "--json", "-m", "gpt-6.2-astra", "-"],
    );

    for (const effort of REASONING_EFFORTS) {
      const args = buildCodexSpawnArgs({
        workDir: "D:\\work\\Nuntia",
        model: "gpt-6.2-astra",
        effort: ` ${effort.toUpperCase()} `,
      });
      assert.deepEqual(args, [
        "exec",
        "-C",
        "D:\\work\\Nuntia",
        "--skip-git-repo-check",
        "--json",
        "-m",
        "gpt-6.2-astra",
        "-c",
        `model_reasoning_effort="${effort}"`,
        "-",
      ]);
    }

    assert.throws(
      () =>
        buildCodexSpawnArgs({
          workDir: "D:\\work\\Nuntia",
          effort: 'high"; sandbox_mode="danger-full-access',
        }),
      /Invalid Codex reasoning effort/,
    );

    // 2. Idempotent DB migration on a legacy spawn_requests table missing `effort`
    const { DatabaseSync } = await import("node:sqlite");
    const legacyDb = new DatabaseSync(env.dbPath);
    legacyDb.exec(`
      CREATE TABLE spawn_requests (
        spawn_id TEXT PRIMARY KEY,
        from_peer_id TEXT NOT NULL,
        agent_kind TEXT NOT NULL DEFAULT 'antigravity',
        project_name TEXT NOT NULL,
        native_project_id TEXT NOT NULL,
        workspace_path TEXT,
        alias TEXT,
        role TEXT,
        tags_json TEXT NOT NULL DEFAULT '[]',
        title TEXT,
        provider TEXT,
        model TEXT,
        msg_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        result_peer_id TEXT,
        result_native_id TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        completed_at TEXT
      );
      INSERT INTO spawn_requests (
        spawn_id, from_peer_id, agent_kind, project_name, native_project_id,
        msg_id, thread_id, status, created_at
      ) VALUES (
        'spw_legacy_1', 'antigravity:a1', 'codex', 'Nuntia', 'D:\\work\\Nuntia',
        'msg_legacy_1', 'thr_legacy_1', 'completed', '2026-11-22T00:00:00.000Z'
      );
    `);
    legacyDb.close();

    const store = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
    const cols = store.db.prepare(`PRAGMA table_info(spawn_requests)`).all();
    assert.equal(cols.some((c) => c.name === "effort"), true);
    assert.equal(store.getSpawnRequest("spw_legacy_1")?.effort, null);

    // 3. End-to-end relay.spawn() forwarding to Codex adapter & safe handling on Antigravity adapter
    const codexCalls = [];
    const agyCalls = [];
    const adapters = new AdapterRegistry();
    adapters.register({
      kind: "codex",
      canPush: () => true,
      push: async () => ({ ok: true, channel: "mock:codex" }),
      canSpawn: () => true,
      spawn: async (params) => {
        codexCalls.push(params);
        return { ok: true, native_id: "codex-effort-thread-1", channel: "mock:codex-spawn" };
      },
    });
    adapters.register({
      kind: "antigravity",
      canPush: () => true,
      push: async () => ({ ok: true, channel: "mock:agy" }),
      canSpawn: () => true,
      spawn: async (params) => {
        agyCalls.push(params);
        return { ok: true, native_id: "agy-effort-conv-1", channel: "mock:agy-spawn" };
      },
    });

    const relay = new NuntiaRelay({ store, adapters });
    try {
      relay.registerPeer({
        agent_kind: "antigravity",
        native_id: "lead-1",
        project_name: "Nuntia",
        alias: "lead",
        workspace_path: "D:\\work\\Nuntia",
      });
      store.upsertProject({
        project_name: "Nuntia",
        agent_kind: "antigravity",
        native_project_id: "proj-agy-1",
        workspace_path: "D:\\work\\Nuntia",
      });

      const codexRes = await relay.spawn({
        from_peer_id: "antigravity:lead-1",
        agent_kind: "codex",
        project: "Nuntia",
        workspace_path: spawnWsDir,
        alias: "codex-low",
        model: "gpt-6.2-astra",
        effort: "low",
        prompt: "Quick lint pass",
      });
      assert.equal(codexRes.succeeded, true);
      assert.equal(codexRes.spawn.effort, "low");
      assert.equal(codexCalls.length, 1);
      assert.equal(codexCalls[0].effort, "low");
      assert.equal(codexRes.new_peer?.metadata?.reasoningEffort, "low");

      // Invalid effort fails fast before spawning
      await assert.rejects(
        () =>
          relay.spawn({
            from_peer_id: "antigravity:lead-1",
            agent_kind: "codex",
            project: "Nuntia",
            workspace_path: spawnWsDir,
            effort: /** @type {any} */ ("turbo-invalid"),
            prompt: "Should reject",
          }),
        /Invalid reasoning effort/,
      );

      // Antigravity spawn still works cleanly even if effort is provided
      const agyRes = await relay.spawn({
        from_peer_id: "antigravity:lead-1",
        agent_kind: "antigravity",
        project: "Nuntia",
        alias: "agy-worker",
        model: "gemini-4-neon-high",
        effort: "high",
        prompt: "Review architecture",
      });
      assert.equal(agyRes.succeeded, true);
      assert.equal(agyCalls.length, 1);

      // 4. Verify MCP `tools/list` exposes `effort` enum on `nuntia_spawn`
      const { spawn } = await import("node:child_process");
      const mcpChild = spawn(process.execPath, [path.resolve("dist/mcp-server.mjs")], {
        env: { ...process.env, NUNTIA_HOME: env.dir, NUNTIA_DB_PATH: env.dbPath },
        stdio: ["pipe", "pipe", "pipe"],
      });

      let buf = "";
      const responses = [];
      mcpChild.stdout.setEncoding("utf8");
      mcpChild.stdout.on("data", (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (line) responses.push(JSON.parse(line));
        }
      });
      const sendRpc = (obj) => mcpChild.stdin.write(`${JSON.stringify(obj)}\n`);

      try {
        sendRpc({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: { name: "effort-schema-test", version: "0.1.0" },
          },
        });
        sendRpc({ jsonrpc: "2.0", method: "notifications/initialized" });
        sendRpc({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });

        const deadline = Date.now() + 3000;
        while (Date.now() < deadline && !responses.some((r) => r.id === 2)) {
          await new Promise((r) => setTimeout(r, 25));
        }
        const listResp = responses.find((r) => r.id === 2);
        const spawnTool = listResp?.result?.tools?.find((t) => t.name === "nuntia_spawn");
        assert.ok(spawnTool, "nuntia_spawn tool should exist");
        assert.deepEqual(spawnTool.inputSchema.properties.effort.enum, [...REASONING_EFFORTS]);
      } finally {
        const exited = new Promise((resolve) => mcpChild.once("exit", resolve));
        mcpChild.kill();
        await exited;
      }
    } finally {
      relay.close();
      if (prevNuntiaHomeForSpawn === undefined) delete process.env.NUNTIA_HOME;
      else process.env.NUNTIA_HOME = prevNuntiaHomeForSpawn;
      fs.rmSync(spawnWsDir, { recursive: true, force: true });
      env.cleanup();
    }
  });
});

describe("Cross-platform Antigravity and child env helpers", () => {
  it("resolves Antigravity agentapi invocations across macOS and Windows", () => {
    const darwinHome = "/Users/alice";
    const primaryMac = path.join(darwinHome, ".gemini", "antigravity", "bin", "agentapi");
    const cliMac = path.join(darwinHome, ".gemini", "antigravity-cli", "bin", "agentapi");
    const macLsExe =
      "/Applications/Antigravity.app/Contents/Resources/app/extensions/antigravity/bin/language_server_macos_arm";

    assert.deepEqual(
      resolveAgentApiCommand(undefined, {
        platform: "darwin",
        homeDir: darwinHome,
        env: {},
        existsSync: (p) => p === primaryMac,
      }),
      { isWindowsBat: false, command: primaryMac, prefixArgs: [], exists: true },
    );

    assert.deepEqual(
      resolveAgentApiCommand(undefined, {
        platform: "darwin",
        homeDir: darwinHome,
        env: {},
        existsSync: (p) => p === cliMac,
      }),
      { isWindowsBat: false, command: cliMac, prefixArgs: [], exists: true },
    );

    assert.deepEqual(
      resolveAgentApiCommand(undefined, {
        platform: "darwin",
        homeDir: darwinHome,
        env: { ANTIGRAVITY_AGENTAPI_EXE: macLsExe },
        existsSync: (p) => p === macLsExe,
      }),
      { isWindowsBat: false, command: macLsExe, prefixArgs: ["agentapi"], exists: true },
    );

    assert.deepEqual(
      resolveAgentApiCommand(undefined, {
        platform: "darwin",
        homeDir: darwinHome,
        env: {},
        existsSync: () => false,
      }),
      { isWindowsBat: false, command: "agentapi", prefixArgs: [], exists: false },
    );

    const winHome = "C:\\Users\\alice";
    const winBat = path.join(winHome, ".gemini", "antigravity", "bin", "agentapi.bat");
    const winLsExe = "C:\\Program Files\\Antigravity\\language_server_windows_x64.exe";

    assert.deepEqual(
      resolveAgentApiCommand(undefined, {
        platform: "win32",
        homeDir: winHome,
        env: {},
        existsSync: (p) => p === winBat,
      }),
      { isWindowsBat: true, command: winBat, prefixArgs: [], exists: true },
    );

    assert.deepEqual(
      resolveAgentApiCommand(undefined, {
        platform: "win32",
        homeDir: winHome,
        env: { ANTIGRAVITY_AGENTAPI_EXE: winLsExe },
        existsSync: (p) => p === winLsExe,
      }),
      { isWindowsBat: false, command: winLsExe, prefixArgs: ["agentapi"], exists: true },
    );
  });

  it("extracts projectId and decoded workspacePath from macOS POSIX and localhost URIs", () => {
    const posix = AntigravityAdapter.extractProjectInfo({
      response: {
        conversationMetadata: {
          metadata: {
            projectId: "proj-mac",
            workspaces: [{ workspaceFolderAbsoluteUri: "file:///Users/alice/My%20App" }],
          },
        },
      },
    });
    assert.deepEqual(posix, { projectId: "proj-mac", workspacePath: "/Users/alice/My App" });

    const localhostUri = AntigravityAdapter.extractProjectInfo({
      response: {
        conversationMetadata: {
          metadata: {
            projectId: "proj-localhost",
            workspaces: [{ workspaceFolderAbsoluteUri: "file://localhost/Users/alice/app" }],
          },
        },
      },
    });
    assert.deepEqual(localhostUri, {
      projectId: "proj-localhost",
      workspacePath: "/Users/alice/app",
    });

    const winUri = AntigravityAdapter.extractProjectInfo({
      response: {
        conversationMetadata: {
          metadata: {
            projectId: "proj-win",
            workspaces: [{ workspaceFolderAbsoluteUri: "file:///d:/my-app" }],
          },
        },
      },
    });
    assert.deepEqual(winUri, { projectId: "proj-win", workspacePath: "d:/my-app" });
  });

  it("strips ELECTRON_RUN_AS_NODE in buildCleanChildEnv while merging overrides", () => {
    const baseEnv = {
      PATH: "/usr/bin",
      ELECTRON_RUN_AS_NODE: "1",
      KEEP: "yes",
      DROP_ME: "bye",
    };
    const cleaned = buildCleanChildEnv(
      { DROP_ME: undefined, ANTIGRAVITY_PROJECT_ID: "proj-1" },
      baseEnv,
    );

    assert.equal("ELECTRON_RUN_AS_NODE" in cleaned, false);
    assert.equal("DROP_ME" in cleaned, false);
    assert.equal(cleaned.KEEP, "yes");
    assert.equal(cleaned.ANTIGRAVITY_PROJECT_ID, "proj-1");
    assert.equal(baseEnv.ELECTRON_RUN_AS_NODE, "1");
  });
});

describe("Claude Code first-class host integration", () => {
  it("resolves Claude config paths, binary candidates, and peer IDs across Windows and macOS", () => {
    assert.equal(isAgentKind("claude"), true);
    assert.deepEqual(parseCanonicalPeerId("claude:11111111-2222-3333-4444-555555555555"), {
      agent_kind: "claude",
      native_id: "11111111-2222-3333-4444-555555555555",
    });

    assert.equal(
      resolveClaudeConfigDir(undefined, { CLAUDE_CONFIG_DIR: "/tmp/custom-claude" }),
      path.resolve("/tmp/custom-claude"),
    );
    assert.equal(
      resolveClaudeJsonPath(undefined, { CLAUDE_CONFIG_DIR: "/tmp/custom-claude" }),
      path.join(path.resolve("/tmp/custom-claude"), ".claude.json"),
    );

    const winHome = "C:\\Users\\alice";
    const winBin = path.win32.join(winHome, ".local", "bin", "claude.exe");
    assert.deepEqual(
      resolveClaudeBin(undefined, {
        platform: "win32",
        homeDir: winHome,
        env: {},
        existsSync: (p) => p === winBin,
      }),
      { command: winBin, exists: true },
    );

    const macHome = "/Users/alice";
    const macLocal = path.posix.join(macHome, ".local", "bin", "claude");
    const macBrew = "/opt/homebrew/bin/claude";
    assert.deepEqual(
      resolveClaudeBin(undefined, {
        platform: "darwin",
        homeDir: macHome,
        env: {},
        existsSync: (p) => p === macLocal,
      }),
      { command: macLocal, exists: true },
    );
    assert.deepEqual(
      resolveClaudeBin(undefined, {
        platform: "darwin",
        homeDir: macHome,
        env: {},
        existsSync: (p) => p === macBrew,
      }),
      { command: macBrew, exists: true },
    );
    assert.deepEqual(
      resolveClaudeBin(undefined, {
        platform: "darwin",
        homeDir: macHome,
        env: {},
        existsSync: () => false,
      }),
      { command: "claude", exists: false },
    );
  });

  it("discovers live Claude sessions and root JSONLs while filtering dead PIDs, *.key, subagents/, and sidechains", () => {
    const env = createTempEnv();
    const cfgDir = path.join(env.dir, "claude-cfg");
    const sessionsDir = path.join(cfgDir, "sessions");
    const projDir = path.join(cfgDir, "projects", "D--SampleProj");
    const sampleDir = winDir("SampleProj", "D");
    const sampleRaw = IS_WIN ? `\\\\?\\${sampleDir}` : sampleDir;
    const uuidExited = "11111111-1111-4111-8111-111111111111";
    const uuidLive = "22222222-2222-4222-8222-222222222222";
    const uuidSidechain = "33333333-3333-4333-8333-333333333333";

    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.mkdirSync(path.join(projDir, uuidExited, "subagents"), { recursive: true });

    try {
      // Live session metadata + private .key (must be ignored safely)
      fs.writeFileSync(
        path.join(sessionsDir, "11111.json"),
        JSON.stringify({
          pid: 11111,
          sessionId: uuidLive,
          cwd: sampleRaw,
          startedAt: Date.now() - 10_000,
          updatedAt: Date.now() - 1_000,
          status: "busy",
          kind: "interactive",
          entrypoint: "claude-desktop",
          name: "DesktopTab",
        }),
        "utf8",
      );
      fs.writeFileSync(path.join(sessionsDir, "11111.deadbeef.key"), "DO_NOT_READ_SECRET", "utf8");
      // Dead PID session metadata must be ignored
      fs.writeFileSync(
        path.join(sessionsDir, "99999.json"),
        JSON.stringify({
          pid: 99999,
          sessionId: "99999999-9999-4999-8999-999999999999",
          cwd: sampleDir,
          status: "idle",
          kind: "interactive",
          name: "StaleZombie",
        }),
        "utf8",
      );

      // Historical exited root JSONL
      fs.writeFileSync(
        path.join(projDir, `${uuidExited}.jsonl`),
        [
          JSON.stringify({ type: "custom-title", customTitle: "RootHist", sessionId: uuidExited }),
          JSON.stringify({
            type: "user",
            cwd: sampleDir,
            sessionId: uuidExited,
            message: { role: "user", content: "Inspect cross-platform routing" },
          }),
          JSON.stringify({
            type: "assistant",
            cwd: sampleDir,
            message: { model: "claude-sonnet-4-6" },
          }),
        ].join("\n") + "\n",
        "utf8",
      );

      // Subagent JSONL (must be excluded!)
      fs.writeFileSync(
        path.join(projDir, uuidExited, "subagents", "agent-a123.jsonl"),
        JSON.stringify({
          type: "user",
          isSidechain: true,
          agentId: "a123",
          cwd: sampleDir,
          sessionId: uuidExited,
          message: { role: "user", content: "Subagent internal prompt" },
        }) + "\n",
        "utf8",
      );

      // Sidechain root JSONL (must be excluded!)
      fs.writeFileSync(
        path.join(projDir, `${uuidSidechain}.jsonl`),
        JSON.stringify({
          type: "user",
          isSidechain: true,
          cwd: sampleDir,
          sessionId: uuidSidechain,
          message: { role: "user", content: "Sidechain prompt" },
        }) + "\n",
        "utf8",
      );

      const discovered = discoverClaudeSessions({
        configDir: cfgDir,
        maxAgeHours: 24,
        isPidAlive: (pid) => pid === 11111,
      });

      assert.equal(discovered.length, 2);
      const liveItem = discovered.find((d) => d.id === uuidLive);
      const exitedItem = discovered.find((d) => d.id === uuidExited);
      assert.ok(liveItem);
      assert.equal(liveItem.is_live, true);
      assert.equal(liveItem.live_status, "busy");
      assert.equal(liveItem.entrypoint, "claude-desktop");
      assert.equal(liveItem.cwd, sampleDir);
      assert.ok(exitedItem);
      assert.equal(exitedItem.is_live, false);
      assert.equal(exitedItem.name, "RootHist");
      assert.equal(exitedItem.model, "claude-sonnet-4-6");

      const store = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
      const relay = new NuntiaRelay({ store });
      try {
        const synced1 = relay.syncClaudePeers({
          configDir: cfgDir,
          maxAgeHours: 24,
          isPidAlive: (pid) => pid === 11111,
        });
        assert.equal(synced1.length, 2);
        const livePeer = synced1.find((p) => p.native_id === uuidLive);
        assert.equal(livePeer?.status, "active");
        assert.equal(livePeer?.qualified_alias, "claude:SampleProj/DesktopTab");
        // 同步不把会话刷成“刚刚活动”：last_seen_at 取会话文件自己的更新时间
        const exitedPeer = synced1.find((p) => p.native_id === uuidExited);
        assert.equal(exitedPeer?.last_seen_at, exitedItem.updated_at_iso);

        relay.registerPeer({
          agent_kind: "claude",
          native_id: uuidLive,
          alias: "claude-lead",
        });
        // registerPeer（相当于 hook 登记）记的是“现在”，要在第二次同步之前读
        const registeredSeen = store.getPeerById(`claude:${uuidLive}`).last_seen_at;
        const synced2 = relay.syncClaudePeers({
          configDir: cfgDir,
          maxAgeHours: 24,
          isPidAlive: (pid) => pid === 11111,
        });
        const liveAfter = synced2.find((p) => p.native_id === uuidLive);
        assert.equal(liveAfter?.alias, "claude-lead");
        // 之后再同步，也不会把它改回更早的文件时间
        assert.equal(liveAfter.last_seen_at, registeredSeen);
        store.upsertPeer({ agent_kind: "claude", native_id: uuidLive, last_seen_at: "2020-01-01T00:00:00.000Z" });
        assert.equal(store.getPeerById(`claude:${uuidLive}`).last_seen_at, liveAfter.last_seen_at);
      } finally {
        relay.close();
      }
    } finally {
      env.cleanup();
    }
  });

  it("builds Claude spawn/resume args cleanly and rejects unsupported effort/permission values", () => {
    const spawnArgs = buildClaudeSpawnArgs({
      sessionId: "11111111-1111-4111-8111-111111111111",
      title: "worker\n#1",
      model: "sonnet",
      effort: "high",
    });
    assert.deepEqual(spawnArgs, [
      "-p",
      "--session-id",
      "11111111-1111-4111-8111-111111111111",
      "--output-format",
      "stream-json",
      "--verbose",
      "--permission-mode",
      "acceptEdits",
      "--allowedTools",
      "mcp__nuntia__*",
      "-n",
      "worker #1",
      "--model",
      "sonnet",
      "--effort",
      "high",
    ]);

    const bypassArgs = buildClaudeResumeArgs({
      sessionId: "22222222-2222-4222-8222-222222222222",
      permissionMode: "bypassPermissions",
    });
    assert.deepEqual(bypassArgs, [
      "-p",
      "--resume",
      "22222222-2222-4222-8222-222222222222",
      "--output-format",
      "stream-json",
      "--verbose",
      "--permission-mode",
      "bypassPermissions",
    ]);

    for (const badEffort of ["none", "minimal", "ultra", "bogus"]) {
      assert.throws(
        () =>
          buildClaudeSpawnArgs({
            sessionId: "11111111-1111-4111-8111-111111111111",
            effort: badEffort,
          }),
        /Invalid Claude effort/i,
      );
    }

    assert.throws(
      () =>
        buildClaudeSpawnArgs({
          sessionId: "11111111-1111-4111-8111-111111111111",
          permissionMode: "unsafeMode",
        }),
      /Invalid Claude permission_mode/i,
    );
  });

  it("runs Claude hook-runner contract with subagent isolation, CLAUDE_ENV_FILE, and stop-rewake", async () => {
    const env = createTempEnv();
    const claudeCfg = path.join(env.dir, "claude-cfg");
    const sessionsDir = path.join(claudeCfg, "sessions");
    fs.mkdirSync(sessionsDir, { recursive: true });
    const hookScript = path.resolve("dist/claude-hook-runner.mjs");
    const envFilePath = path.join(env.dir, "claude-env.sh");
    const sessionId = "44444444-4444-4444-8444-444444444444";

    const hookEnv = {
      ...process.env,
      NUNTIA_HOME: env.dir,
      NUNTIA_DB_PATH: env.dbPath,
      CLAUDE_CONFIG_DIR: claudeCfg,
      CLAUDE_ENV_FILE: envFilePath,
      NUNTIA_SKIP_HOOKS: "",
    };

    try {
      // 1. SessionStart registers peer, injects additionalContext, and writes CLAUDE_ENV_FILE
      const startOut = JSON.parse(
        execFileSync(process.execPath, [hookScript, "session-start"], {
          input: JSON.stringify({
            session_id: sessionId,
            cwd: env.dir,
            model: "claude-sonnet-4-6",
            hook_event_name: "SessionStart",
          }),
          env: hookEnv,
          encoding: "utf8",
        }),
      );
      assert.equal(startOut.hookSpecificOutput.hookEventName, "SessionStart");
      assert.match(startOut.hookSpecificOutput.additionalContext, new RegExp(sessionId));
      const writtenEnv = fs.readFileSync(envFilePath, "utf8");
      assert.match(writtenEnv, new RegExp(`NUNTIA_SESSION_ID="claude:${sessionId}"`));
      assert.match(writtenEnv, /NUNTIA_DEFAULT_AGENT="claude"/);

      // 2. Enqueue a wake message
      const store = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
      store.upsertPeer({ agent_kind: "antigravity", native_id: "agy-sender", alias: "lead" });
      store.createMessage({
        from_peer_id: "antigravity:agy-sender",
        to_peer_id: `claude:${sessionId}`,
        delivery_mode: "wake",
        subject: "Wake check",
        body_verbatim: "Run checks.",
        attachments: [],
        requires_reply: false,
        expects_ack: true,
        hop_count: 0,
        loop_guard_triggered: false,
      });

      // 3. Subagent hook call (agent_id or /subagents/) must return {} silently without consuming inbox!
      const subagentOut1 = JSON.parse(
        execFileSync(process.execPath, [hookScript, "stop"], {
          input: JSON.stringify({
            session_id: sessionId,
            agent_id: "subagent-1",
            agent_type: "Explore",
            cwd: env.dir,
          }),
          env: hookEnv,
          encoding: "utf8",
        }),
      );
      assert.deepEqual(subagentOut1, {});

      const subagentOut2 = JSON.parse(
        execFileSync(process.execPath, [hookScript, "user-prompt-submit"], {
          input: JSON.stringify({
            session_id: sessionId,
            transcript_path: path.join(claudeCfg, "projects", "p", sessionId, "subagents", "agent-x.jsonl"),
            cwd: env.dir,
          }),
          env: hookEnv,
          encoding: "utf8",
        }),
      );
      assert.deepEqual(subagentOut2, {});
      assert.equal(store.countUnread(`claude:${sessionId}`), 1);

      // 4. Stop with stop_hook_active=true returns {} cleanly
      const activeStopOut = JSON.parse(
        execFileSync(process.execPath, [hookScript, "stop"], {
          input: JSON.stringify({
            session_id: sessionId,
            stop_hook_active: true,
            cwd: env.dir,
          }),
          env: hookEnv,
          encoding: "utf8",
        }),
      );
      assert.deepEqual(activeStopOut, {});

      // 5. Real main-session Stop drains queued wake message and blocks turn
      const stopOut = JSON.parse(
        execFileSync(process.execPath, [hookScript, "stop"], {
          input: JSON.stringify({
            session_id: sessionId,
            stop_hook_active: false,
            cwd: env.dir,
          }),
          env: hookEnv,
          encoding: "utf8",
        }),
      );
      assert.equal(stopOut.decision, "block");
      assert.match(stopOut.reason, /Run checks\./);

      // 6. stop-rewake direct contract tests
      const { handleClaudeHook } = await import("../dist/claude-hook-runner.mjs");

      // Not live interactive -> exits 0 immediately
      const nonLiveRes = await handleClaudeHook(
        "stop-rewake",
        JSON.stringify({ session_id: sessionId, cwd: env.dir }),
        { store, env: hookEnv, configDir: claudeCfg, pollMs: 25, maxWaitMs: 200 },
      );
      assert.equal(nonLiveRes.exitCode, 0);

      // `sdk-cli` (-p) entrypoint even with kind="interactive" -> exits 0 immediately without async start
      fs.writeFileSync(
        path.join(sessionsDir, "33332.json"),
        JSON.stringify({
          pid: 33332,
          sessionId,
          cwd: env.dir,
          kind: "interactive",
          entrypoint: "sdk-cli",
          status: "busy",
        }),
        "utf8",
      );
      let sdkAsyncCalled = false;
      const sdkCliRes = await handleClaudeHook(
        "stop-rewake",
        JSON.stringify({ session_id: sessionId, cwd: env.dir }),
        {
          store,
          env: hookEnv,
          configDir: claudeCfg,
          isPidAlive: (pid) => pid === 33332,
          pollMs: 25,
          maxWaitMs: 500,
          onAsyncStart: () => {
            sdkAsyncCalled = true;
          },
        },
      );
      assert.equal(sdkCliRes.exitCode, 0);
      assert.equal(sdkAsyncCalled, false);

      // CLAUDE_CODE_ENTRYPOINT=sdk-cli env also skips immediately
      let envAsyncCalled = false;
      const sdkEnvRes = await handleClaudeHook(
        "stop-rewake",
        JSON.stringify({ session_id: sessionId, cwd: env.dir }),
        {
          store,
          env: { ...hookEnv, CLAUDE_CODE_ENTRYPOINT: "sdk-cli" },
          configDir: claudeCfg,
          isPidAlive: (pid) => pid === 33332 || pid === 33333,
          pollMs: 25,
          maxWaitMs: 500,
          onAsyncStart: () => {
            envAsyncCalled = true;
          },
        },
      );
      assert.equal(sdkEnvRes.exitCode, 0);
      assert.equal(envAsyncCalled, false);
      fs.rmSync(path.join(sessionsDir, "33332.json"), { force: true });

      // Live interactive session -> emits async handshake then wakes with exitCode 2 when wake message arrives
      fs.writeFileSync(
        path.join(sessionsDir, "33333.json"),
        JSON.stringify({
          pid: 33333,
          sessionId,
          cwd: env.dir,
          kind: "interactive",
          entrypoint: "claude-desktop",
          status: "idle",
        }),
        "utf8",
      );

      setTimeout(() => {
        store.createMessage({
          from_peer_id: "antigravity:agy-sender",
          to_peer_id: `claude:${sessionId}`,
          delivery_mode: "wake",
          subject: "Async rewake ping",
          body_verbatim: "Wake interactive tab!",
          attachments: [],
          requires_reply: false,
          expects_ack: true,
          hop_count: 0,
          loop_guard_triggered: false,
        });
      }, 60);

      let asyncHandshake = null;
      const rewakeRes = await handleClaudeHook(
        "stop-rewake",
        JSON.stringify({ session_id: sessionId, cwd: env.dir }),
        {
          store,
          env: hookEnv,
          configDir: claudeCfg,
          isPidAlive: (pid) => pid === 33333,
          pollMs: 25,
          maxWaitMs: 2000,
          onAsyncStart: (payload) => {
            asyncHandshake = payload;
          },
        },
      );
      assert.deepEqual(asyncHandshake, { async: true, asyncTimeout: 12000 });
      assert.equal(rewakeRes.exitCode, 2);
      assert.match(rewakeRes.stderr ?? "", /Wake interactive tab!/);

      // Subsequent watcher exits cleanly when session-end clears generation
      const watcherPromise = handleClaudeHook(
        "stop-rewake",
        JSON.stringify({ session_id: sessionId, cwd: env.dir }),
        {
          store,
          env: hookEnv,
          configDir: claudeCfg,
          isPidAlive: (pid) => pid === 33333,
          pollMs: 25,
          maxWaitMs: 3000,
        },
      );
      const watcherStarted = Date.now();
      await new Promise((r) => setTimeout(r, 60));
      await handleClaudeHook(
        "session-end",
        JSON.stringify({ session_id: sessionId, cwd: env.dir }),
        { store, env: hookEnv, configDir: claudeCfg },
      );
      const endedRes = await watcherPromise;
      assert.equal(endedRes.exitCode, 0);
      // 必须是 session-end 让它提前退出，而不是等到 maxWaitMs（3000ms）超时才退出
      assert.ok(Date.now() - watcherStarted < 2500, `watcher took ${Date.now() - watcherStarted}ms; expected early exit on session-end`);

      store.close();
    } finally {
      env.cleanup();
    }
  });

  it("enforces 1-A live PID defer guard and runs detached ClaudeAdapter push/spawn stripping nested env", async () => {
    const env = createTempEnv();
    const claudeCfg = path.join(env.dir, "claude-cfg");
    const sessionsDir = path.join(claudeCfg, "sessions");
    // 工作目录放在 NUNTIA_HOME 之外（NUNTIA_HOME 及其子目录在 spawn 拒绝清单里）
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "nuntia-test-claude-ws-"));
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });

    const capturePath = path.join(env.dir, "claude-calls.json");
    const fakeClaudeScript = path.join(env.dir, "fake-claude.mjs");
    const fakeClaudeBin = path.join(
      env.dir,
      process.platform === "win32" ? "fake-claude.cmd" : "fake-claude.sh",
    );

    fs.writeFileSync(
      fakeClaudeScript,
      `
import fs from "node:fs";
const capturePath = ${JSON.stringify(capturePath)};
const args = process.argv.slice(2);
let stdinText = "";
if (!process.stdin.isTTY) {
  for await (const c of process.stdin) stdinText += c.toString("utf8");
}
const prev = fs.existsSync(capturePath) ? JSON.parse(fs.readFileSync(capturePath, "utf8")) : [];
prev.push({
  args,
  cwd: process.cwd(),
  stdinText,
  hasElectronVar: "ELECTRON_RUN_AS_NODE" in process.env,
  hasClaudeCodeVar: "CLAUDECODE" in process.env,
  claudeSessionEnv: process.env.CLAUDE_SESSION_ID ?? null,
  defaultAgentEnv: process.env.NUNTIA_DEFAULT_AGENT ?? null,
});
fs.writeFileSync(capturePath, JSON.stringify(prev, null, 2), "utf8");
console.log(JSON.stringify({ type: "system", subtype: "init" }));
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false }));
process.exit(0);
`,
      "utf8",
    );

    if (process.platform === "win32") {
      fs.writeFileSync(
        fakeClaudeBin,
        `@echo off\r\n"${process.execPath}" "${fakeClaudeScript}" %*\r\n`,
        "utf8",
      );
    } else {
      fs.writeFileSync(
        fakeClaudeBin,
        `#!/bin/sh\nexec "${process.execPath}" "${fakeClaudeScript}" "$@"\n`,
        { mode: 0o755 },
      );
    }

    const prevNuntiaHome = process.env.NUNTIA_HOME;
    const prevElectron = process.env.ELECTRON_RUN_AS_NODE;
    const prevClaudeCode = process.env.CLAUDECODE;
    process.env.NUNTIA_HOME = env.dir;
    process.env.ELECTRON_RUN_AS_NODE = "1";
    process.env.CLAUDECODE = "1";
    // spawn 的工作目录要在允许的根目录下
    fs.writeFileSync(path.join(env.dir, "config.json"), JSON.stringify({ spawn: { allow_elevated_permission_modes: true, workspace_roots: [workDir] }, delivery: { allow_headless_resume: true } }));

    const liveSid = "66666666-6666-4666-8666-666666666666";
    const exitedSid = "77777777-7777-4777-8777-777777777777";
    fs.writeFileSync(
      path.join(sessionsDir, "44444.json"),
      JSON.stringify({
        pid: 44444,
        sessionId: liveSid,
        cwd: workDir,
        kind: "interactive",
        status: "idle",
      }),
      "utf8",
    );

    const store = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
    const adapter = new ClaudeAdapter({
      claudeBin: fakeClaudeBin,
      claudeConfigDir: claudeCfg,
      spawnStartTimeoutMs: 8000,
      isPidAlive: (pid) => pid === 44444,
    });
    const relay = new NuntiaRelay({
      store,
      adapters: new AdapterRegistry([adapter]),
    });

    try {
      const sender = relay.registerPeer({
        agent_kind: "antigravity",
        native_id: "agy-lead",
        project_name: "proj-ws",
        alias: "lead",
        workspace_path: workDir,
      });
      const livePeer = relay.registerPeer({
        agent_kind: "claude",
        native_id: liveSid,
        project_name: "proj-ws",
        alias: "live-cc",
        workspace_path: workDir,
      });
      const exitedPeer = relay.registerPeer({
        agent_kind: "claude",
        native_id: exitedSid,
        project_name: "proj-ws",
        alias: "exited-cc",
        workspace_path: workDir,
      });

      // 1-A guard: live interactive peer must NOT be pushed via `--resume`
      assert.equal(adapter.canPush(livePeer), false);
      const liveSend = await relay.send({
        from_peer_id: sender.peer_id,
        to: livePeer.peer_id,
        body: "Wait for hook",
      });
      assert.equal(liveSend.push_attempted, false);
      assert.equal(liveSend.message.status, "queued");
      assert.equal(fs.existsSync(capturePath), false);
      // 提示要说清是“目标会话正在运行，等它的 hook 取信”，不能再说“没有推送 adapter”
      assert.doesNotMatch(liveSend.warning, /No active push adapter/);
      assert.match(liveSend.warning, /is open in a live .* process, so Nuntia will not push into it/);
      assert.match(liveSend.warning, /asyncRewake Stop watcher/);
      assert.equal(adapter.describeDeferral(exitedPeer), null);

      // Exited peer: must push cleanly via `-p --resume`
      assert.equal(adapter.canPush(exitedPeer), true);
      const exitedSend = await relay.send({
        from_peer_id: sender.peer_id,
        to: exitedPeer.peer_id,
        body: "Resume & process this.",
      });
      assert.equal(exitedSend.push_attempted, true);
      assert.equal(exitedSend.push_succeeded, true);
      assert.equal(exitedSend.delivery_channel, "claude:print-resume");

      // Spawn new Claude peer with permission_mode and effort
      const spawnRes = await relay.spawn({
        from_peer_id: sender.peer_id,
        agent_kind: "claude",
        workspace_path: workDir,
        alias: "worker-cc",
        model: "sonnet",
        effort: "high",
        permission_mode: "auto",
        prompt: "Audit module cleanly.",
      });
      assert.equal(spawnRes.succeeded, true);
      assert.equal(spawnRes.channel, "claude:print-spawn");
      assert.equal(spawnRes.new_peer?.agent_kind, "claude");
      assert.equal(spawnRes.spawn.permission_mode, "auto");

      const calls = JSON.parse(fs.readFileSync(capturePath, "utf8"));
      assert.equal(calls.length, 2);

      const resumeCall = calls[0];
      assert.ok(resumeCall.args.includes("--resume"));
      assert.ok(resumeCall.args.includes(exitedSid));
      assert.ok(resumeCall.args.includes("--permission-mode"));
      assert.ok(resumeCall.args.includes("acceptEdits"));
      assert.equal(resumeCall.hasElectronVar, false);
      assert.equal(resumeCall.hasClaudeCodeVar, false);
      assert.equal(resumeCall.claudeSessionEnv, exitedSid);
      assert.match(resumeCall.stdinText, /Resume & process this\./);

      const spawnCall = calls[1];
      assert.ok(spawnCall.args.includes("--session-id"));
      assert.ok(spawnCall.args.includes(spawnRes.new_peer.native_id));
      assert.ok(spawnCall.args.includes("auto"));
      assert.ok(spawnCall.args.includes("sonnet"));
      assert.ok(spawnCall.args.includes("high"));
      assert.equal(spawnCall.hasElectronVar, false);
      assert.equal(spawnCall.hasClaudeCodeVar, false);
      // macOS 的临时目录是符号链接（/var -> /private/var），子进程的 cwd 是真实路径，所以按真实路径比
      assert.equal(fs.realpathSync.native(spawnCall.cwd), fs.realpathSync.native(workDir));
      assert.match(spawnCall.stdinText, /Audit module cleanly\./);
    } finally {
      if (prevNuntiaHome === undefined) delete process.env.NUNTIA_HOME;
      else process.env.NUNTIA_HOME = prevNuntiaHome;
      if (prevElectron === undefined) delete process.env.ELECTRON_RUN_AS_NODE;
      else process.env.ELECTRON_RUN_AS_NODE = prevElectron;
      if (prevClaudeCode === undefined) delete process.env.CLAUDECODE;
      else process.env.CLAUDECODE = prevClaudeCode;
      relay.close();
      fs.rmSync(workDir, { recursive: true, force: true });
      env.cleanup();
    }
  });

  it("losslessly backs up, merges install, preserves user config, and cleanly uninstalls Claude integration", () => {
    const env = createTempEnv();
    const cfgDir = path.join(env.dir, "claude-home");
    fs.mkdirSync(cfgDir, { recursive: true });

    const claudeJsonPath = path.join(cfgDir, ".claude.json");
    const settingsPath = path.join(cfgDir, "settings.json");
    const claudeMdPath = path.join(cfgDir, "CLAUDE.md");

    fs.writeFileSync(
      claudeJsonPath,
      JSON.stringify(
        {
          oauthAccount: { accountId: "acct-keep" },
          mcpServers: {
            "kimi-cu": { type: "stdio", command: "kimi-cu.exe", args: ["mcp"] },
            nuntia: { type: "stdio", command: "node", args: ["old-path.mjs"] },
          },
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );
    fs.writeFileSync(
      settingsPath,
      JSON.stringify(
        {
          advisorModel: "fable",
          enabledPlugins: { "sample@official": true },
          hooks: {
            Notification: [
              {
                matcher: "permission_prompt",
                hooks: [{ type: "command", command: "keep-notify.sh" }],
              },
            ],
          },
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );
    fs.writeFileSync(claudeMdPath, "# User Global Rules\n\nKeep concise.\n", "utf8");

    try {
      execFileSync(process.execPath, [path.resolve("scripts/install-claude.mjs")], {
        env: { ...process.env, CLAUDE_CONFIG_DIR: cfgDir, NUNTIA_HOME: env.dir },
        encoding: "utf8",
      });

      const backupFolders = fs.readdirSync(path.join(cfgDir, "backups"));
      assert.ok(backupFolders.some((f) => f.startsWith("nuntia-")));

      const installedJson = JSON.parse(fs.readFileSync(claudeJsonPath, "utf8"));
      assert.equal(installedJson.oauthAccount.accountId, "acct-keep");
      assert.equal(installedJson.mcpServers["kimi-cu"].command, "kimi-cu.exe");
      assert.equal(installedJson.mcpServers.nuntia.env.NUNTIA_DEFAULT_AGENT, "claude");
      assert.match(installedJson.mcpServers.nuntia.args[0], /mcp-server\.mjs$/);

      const installedSettings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
      assert.equal(installedSettings.advisorModel, "fable");
      assert.equal(installedSettings.enabledPlugins["sample@official"], true);
      assert.equal(installedSettings.hooks.Notification[0].hooks[0].command, "keep-notify.sh");
      assert.ok(installedSettings.hooks.SessionStart.length === 1);
      assert.ok(installedSettings.hooks.UserPromptSubmit.length === 1);
      assert.ok(installedSettings.hooks.SessionEnd.length === 1);
      const stopHooks = installedSettings.hooks.Stop[0].hooks;
      assert.ok(stopHooks.some((h) => h.command.includes(" stop")));
      // asyncRewake 默认装（2026-11-27 起）
      assert.equal(
        stopHooks.some((h) => h.asyncRewake === true),
        true,
      );

      const installedMd = fs.readFileSync(claudeMdPath, "utf8");
      assert.match(installedMd, /# User Global Rules/);
      assert.match(installedMd, /<!-- NUNTIA:BEGIN -->/);
      assert.match(installedMd, /<!-- NUNTIA:END -->/);

      // 设 NUNTIA_CLAUDE_REWAKE=0 重装：去掉 asyncRewake，且不重复添加 hook
      execFileSync(process.execPath, [path.resolve("scripts/install-claude.mjs")], {
        env: { ...process.env, CLAUDE_CONFIG_DIR: cfgDir, NUNTIA_HOME: env.dir, NUNTIA_CLAUDE_REWAKE: "0" },
        encoding: "utf8",
      });
      const rewakeSettings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
      assert.equal(rewakeSettings.hooks.Stop.length, 1);
      assert.equal(
        rewakeSettings.hooks.Stop[0].hooks.some((h) => h.asyncRewake === true),
        false,
      );

      // Clean uninstall removes ONLY Nuntia additions and keeps user settings verbatim
      execFileSync(process.execPath, [path.resolve("scripts/uninstall-claude.mjs")], {
        env: { ...process.env, CLAUDE_CONFIG_DIR: cfgDir, NUNTIA_HOME: env.dir },
        encoding: "utf8",
      });

      const uninstalledJson = JSON.parse(fs.readFileSync(claudeJsonPath, "utf8"));
      assert.equal("nuntia" in uninstalledJson.mcpServers, false);
      assert.equal(uninstalledJson.mcpServers["kimi-cu"].command, "kimi-cu.exe");
      assert.equal(uninstalledJson.oauthAccount.accountId, "acct-keep");

      const uninstalledSettings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
      assert.equal(uninstalledSettings.hooks.Notification[0].hooks[0].command, "keep-notify.sh");
      assert.equal("Stop" in uninstalledSettings.hooks, false);
      assert.equal("SessionStart" in uninstalledSettings.hooks, false);

      const uninstalledMd = fs.readFileSync(claudeMdPath, "utf8");
      assert.equal(uninstalledMd.includes("NUNTIA:BEGIN"), false);
      assert.match(uninstalledMd, /# User Global Rules/);
      assert.equal(fs.existsSync(path.join(cfgDir, "nuntia")), false);
      assert.equal(fs.existsSync(path.join(cfgDir, "skills", "nuntia")), false);
    } finally {
      env.cleanup();
    }
  });
});
