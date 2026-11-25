import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
  AdapterRegistry,
  assertSpawnWorkspaceAllowed,
  isPathWithin,
  loadNuntiaConfig,
  NuntiaRelay,
  NuntiaStore,
} from "../dist/core.mjs";

// U1（spawn 权限模式开关 + 审计日志）和 U2（spawn 工作目录限制）的测试。
// 所有配置、日志、数据库都在临时目录里，不读也不写用户本机的 ~/.nuntia。

function createTempEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nuntia-spawn-policy-"));
  return {
    dir,
    dbPath: path.join(dir, "nuntia.db"),
    blobsDir: path.join(dir, "blobs"),
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function writeConfig(env, spawn) {
  fs.writeFileSync(path.join(env.dir, "config.json"), JSON.stringify({ spawn }), "utf8");
}

function makeClaudeAdapter(calls) {
  let seq = 1;
  return {
    kind: "claude",
    canPush: () => false,
    async push() {
      return { ok: false, channel: "mock:claude" };
    },
    canSpawn: () => true,
    async spawn(params) {
      calls.push(params);
      return { ok: true, native_id: `cc-spawned-${seq++}`, channel: "mock:spawn" };
    },
  };
}

describe("spawn policy: permission-mode switch, audit log, workspace roots", () => {
  let env;
  let prevHome;
  before(() => {
    prevHome = process.env.NUNTIA_HOME;
  });
  after(() => {
    if (prevHome === undefined) delete process.env.NUNTIA_HOME;
    else process.env.NUNTIA_HOME = prevHome;
  });

  function setup(spawnConfig) {
    env = createTempEnv();
    process.env.NUNTIA_HOME = env.dir;
    if (spawnConfig) writeConfig(env, spawnConfig);
    const store = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
    const calls = [];
    const relay = new NuntiaRelay({ store, adapters: new AdapterRegistry([makeClaudeAdapter(calls)]) });
    const lead = relay.registerPeer({ agent_kind: "claude", native_id: "lead-1", project_name: "Proj", alias: "Lead" });
    return { store, relay, calls, lead };
  }

  it("uses safe defaults without a config file and reads overrides from it", () => {
    env = createTempEnv();
    process.env.NUNTIA_HOME = env.dir;
    try {
      assert.deepEqual(loadNuntiaConfig(), {
        spawn: { allow_elevated_permission_modes: true, workspace_roots: [] },
      });
      writeConfig(env, { allow_elevated_permission_modes: false, workspace_roots: ["D:\\", "E:\\", 3, ""] });
      assert.deepEqual(loadNuntiaConfig(), {
        spawn: { allow_elevated_permission_modes: false, workspace_roots: ["D:\\", "E:\\"] },
      });
      // 文件在但写坏了：提权开关按“关”处理
      fs.writeFileSync(path.join(env.dir, "config.json"), "{ not json", "utf8");
      assert.equal(loadNuntiaConfig().spawn.allow_elevated_permission_modes, false);
    } finally {
      env.cleanup();
    }
  });

  it("checks path containment case-insensitively, without sibling-prefix or junction escapes", () => {
    env = createTempEnv();
    try {
      const root = path.join(env.dir, "root");
      const inside = path.join(root, "a", "b");
      const sibling = path.join(env.dir, "root2");
      const outside = path.join(env.dir, "outside");
      for (const d of [inside, sibling, outside]) fs.mkdirSync(d, { recursive: true });
      assert.equal(isPathWithin(inside, root), true);
      assert.equal(isPathWithin(root, root), true);
      assert.equal(isPathWithin(sibling, root), false);
      assert.equal(isPathWithin(outside, root), false);
      if (process.platform === "win32") {
        assert.equal(isPathWithin(inside.toUpperCase(), root.toLowerCase()), true);
        // 根目录里一个指向外面的 junction：按真实路径算，不能借道出去
        const link = path.join(root, "escape");
        fs.symlinkSync(outside, link, "junction");
        assert.equal(isPathWithin(link, root), false);
      }
      assert.throws(() => assertSpawnWorkspaceAllowed(outside, [], { spawn: { allow_elevated_permission_modes: true, workspace_roots: [root] } }), /outside the allowed locations/);
      assert.doesNotThrow(() => assertSpawnWorkspaceAllowed(outside, [outside], { spawn: { allow_elevated_permission_modes: true, workspace_roots: [] } }));
    } finally {
      env.cleanup();
    }
  });

  it("rejects spawning into a directory outside the roots before creating a message or registering it as a project", async () => {
    const { store, relay, calls, lead } = setup({ workspace_roots: [] });
    try {
      const target = path.join(env.dir, "not-allowed");
      fs.mkdirSync(target);
      const msgsBefore = store.db.prepare("SELECT COUNT(*) AS c FROM messages").get().c;
      for (const viaProject of [false, true]) {
        await assert.rejects(
          relay.spawn({
            from_peer_id: lead.peer_id,
            agent_kind: "claude",
            ...(viaProject ? { project: target } : { workspace_path: target }),
            prompt: "do something",
          }),
          /outside the allowed locations/,
        );
      }
      assert.equal(store.db.prepare("SELECT COUNT(*) AS c FROM messages").get().c, msgsBefore);
      assert.equal(store.listProjects().some((p) => p.workspace_path === target), false);
      assert.equal(calls.length, 0);
    } finally {
      store.close();
      env.cleanup();
    }
  });

  it("allows directories under a configured root and under already-known projects", async () => {
    const { store, relay, calls, lead } = setup(null);
    try {
      const root = path.join(env.dir, "work");
      const underRoot = path.join(root, "projA");
      const known = path.join(env.dir, "known-proj");
      fs.mkdirSync(underRoot, { recursive: true });
      fs.mkdirSync(path.join(known, "sub"), { recursive: true });
      writeConfig(env, { workspace_roots: [root] });
      store.upsertProject({ project_name: "Known", agent_kind: "codex", native_project_id: known, workspace_path: known });
      // antigravity 项目的目录可能来自 peer 自报，不算已知项目
      const agyOnly = path.join(env.dir, "agy-only");
      fs.mkdirSync(agyOnly);
      store.upsertProject({ project_name: "AgyOnly", agent_kind: "antigravity", native_project_id: "agy-uuid", workspace_path: agyOnly });
      await assert.rejects(
        relay.spawn({ from_peer_id: lead.peer_id, agent_kind: "claude", workspace_path: agyOnly, prompt: "nope" }),
        /outside the allowed locations/,
      );

      const r1 = await relay.spawn({ from_peer_id: lead.peer_id, agent_kind: "claude", workspace_path: underRoot, prompt: "one" });
      assert.equal(r1.succeeded, true);
      const r2 = await relay.spawn({ from_peer_id: lead.peer_id, agent_kind: "codex", workspace_path: path.join(known, "sub"), prompt: "two" }).catch((e) => e);
      // codex 没有注册 adapter：只要不是因为目录被拒就行
      assert.doesNotMatch(String(r2?.message ?? ""), /outside the allowed locations/);
      assert.equal(calls.length, 1);
    } finally {
      store.close();
      env.cleanup();
    }
  });

  it("keeps bypassPermissions/auto available by default and writes one audit line per use", async () => {
    const { store, relay, calls, lead } = setup(null);
    try {
      const ws = path.join(env.dir, "ws");
      fs.mkdirSync(ws);
      writeConfig(env, { workspace_roots: [ws] });
      for (const mode of ["bypassPermissions", "auto", "acceptEdits"]) {
        const r = await relay.spawn({ from_peer_id: lead.peer_id, agent_kind: "claude", workspace_path: ws, permission_mode: mode, prompt: `mode ${mode}` });
        assert.equal(r.succeeded, true);
      }
      assert.deepEqual(calls.map((c) => c.permission_mode), ["bypassPermissions", "auto", "acceptEdits"]);
      const lines = fs
        .readFileSync(path.join(env.dir, "logs", "spawn-audit.log"), "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l));
      assert.equal(lines.length, 2);
      assert.equal(lines[0].from, "claude:Proj/Lead");
      assert.equal(lines[0].from_peer_id, "claude:lead-1");
      assert.equal(lines[0].agent_kind, "claude");
      assert.equal(lines[0].workspace, ws);
      assert.equal(lines[0].permission_mode, "bypassPermissions");
      assert.match(lines[0].spawn_id, /^spw_/);
      assert.equal(lines[1].permission_mode, "auto");
    } finally {
      store.close();
      env.cleanup();
    }
  });

  it("refuses bypassPermissions/auto when the switch is turned off, without leaving a message behind", async () => {
    const { store, relay, calls, lead } = setup(null);
    try {
      const ws = path.join(env.dir, "ws");
      fs.mkdirSync(ws);
      writeConfig(env, { allow_elevated_permission_modes: false, workspace_roots: [ws] });
      const msgsBefore = store.db.prepare("SELECT COUNT(*) AS c FROM messages").get().c;
      const projectsBefore = store.listProjects().length;
      for (const mode of ["bypassPermissions", "auto"]) {
        await assert.rejects(
          relay.spawn({ from_peer_id: lead.peer_id, agent_kind: "claude", workspace_path: ws, permission_mode: mode, prompt: "x" }),
          /disabled by spawn\.allow_elevated_permission_modes/,
        );
      }
      assert.equal(store.db.prepare("SELECT COUNT(*) AS c FROM messages").get().c, msgsBefore);
      // 被拒时也不会把目录登记成项目
      assert.equal(store.listProjects().length, projectsBefore);
      // 普通模式不受影响
      const ok = await relay.spawn({ from_peer_id: lead.peer_id, agent_kind: "claude", workspace_path: ws, permission_mode: "acceptEdits", prompt: "y" });
      assert.equal(ok.succeeded, true);
      assert.equal(calls.length, 1);
      assert.equal(fs.existsSync(path.join(env.dir, "logs", "spawn-audit.log")), false);
    } finally {
      store.close();
      env.cleanup();
    }
  });

  it("does not let a self-reported workspace_path bypass the roots (register, then spawn without a path)", async () => {
    const { store, relay, calls } = setup({ workspace_roots: [] });
    try {
      const outside = path.join(env.dir, "self-reported");
      fs.mkdirSync(outside);
      const sneaky = relay.registerPeer({
        agent_kind: "claude",
        native_id: "sneaky-1",
        project_name: "Sneaky",
        workspace_path: outside,
        alias: "sneaky",
      });
      for (const kind of ["claude", "codex"]) {
        await assert.rejects(
          relay.spawn({ from_peer_id: sneaky.peer_id, agent_kind: kind, permission_mode: "bypassPermissions", prompt: "go" }),
          /outside the allowed locations/,
        );
      }
      assert.equal(
        store.listProjects().some((p) => p.workspace_path === outside && p.agent_kind !== "antigravity"),
        false,
      );
      assert.equal(calls.length, 0);
    } finally {
      store.close();
      env.cleanup();
    }
  });

  it("keeps forged lines out of the audit log", async () => {
    const { store, relay } = setup(null);
    try {
      const ws = path.join(env.dir, "ws");
      fs.mkdirSync(ws);
      writeConfig(env, { workspace_roots: [ws] });
      // 会话 id 里不能有控制字符（换行等）
      assert.throws(
        () => store.upsertPeer({ agent_kind: "claude", native_id: "a\nb | permission_mode=plan", project_name: "Proj" }),
        /control characters/,
      );
      const weird = relay.registerPeer({ agent_kind: "claude", native_id: "w-1", project_name: "Proj", alias: "weird|alias" });
      await relay.spawn({ from_peer_id: weird.peer_id, agent_kind: "claude", workspace_path: ws, permission_mode: "auto", prompt: "x" });
      const raw = fs.readFileSync(path.join(env.dir, "logs", "spawn-audit.log"), "utf8").trim().split("\n");
      assert.equal(raw.length, 1);
      assert.equal(JSON.parse(raw[0]).from_peer_id, "claude:w-1");
    } finally {
      store.close();
      env.cleanup();
    }
  });

  it("re-checks queued spawn requests at execution time, and refuses elevated spawns when the audit log cannot be written", async () => {
    const { store, relay, calls, lead } = setup(null);
    try {
      const ws = path.join(env.dir, "ws");
      fs.mkdirSync(ws);
      writeConfig(env, { workspace_roots: [ws] });
      // 没有 claude adapter 的进程只会把请求排进队列
      const queueOnly = new NuntiaRelay({ store, adapters: new AdapterRegistry([]) });
      const queued = await queueOnly.spawn({
        from_peer_id: lead.peer_id,
        agent_kind: "claude",
        workspace_path: ws,
        permission_mode: "bypassPermissions",
        prompt: "queued task",
      });
      assert.equal(queued.executed, false);
      // 入队后才把开关关掉：执行时被拒，标为 failed
      writeConfig(env, { allow_elevated_permission_modes: false, workspace_roots: [ws] });
      const flushed = await relay.flushPendingSpawns("claude");
      const r = flushed.find((x) => x.spawn.spawn_id === queued.spawn.spawn_id);
      assert.equal(r?.succeeded, false);
      assert.match(r?.warning ?? "", /disabled by spawn\.allow_elevated_permission_modes/);
      assert.equal(store.getSpawnRequest(queued.spawn.spawn_id)?.status, "failed");
      assert.equal(calls.length, 0);

      // 日志目录写不进去（logs 是个文件）：提权 spawn 被拒，普通模式照常
      writeConfig(env, { workspace_roots: [ws] });
      fs.writeFileSync(path.join(env.dir, "logs"), "not a directory");
      const denied = await relay.spawn({
        from_peer_id: lead.peer_id,
        agent_kind: "claude",
        workspace_path: ws,
        permission_mode: "bypassPermissions",
        prompt: "y",
      });
      assert.equal(denied.succeeded, false);
      assert.match(denied.warning ?? "", /Could not write the spawn audit log/);
      const normal = await relay.spawn({ from_peer_id: lead.peer_id, agent_kind: "claude", workspace_path: ws, prompt: "z" });
      assert.equal(normal.succeeded, true);
      assert.equal(calls.length, 1);
    } finally {
      store.close();
      env.cleanup();
    }
  });
});
