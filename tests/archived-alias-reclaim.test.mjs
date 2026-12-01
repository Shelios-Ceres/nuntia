// 已归档 / 已消失 peer 别名按需让位、resolvePeer 前缀过滤与 peers release-aliases CLI 测试。
// 全部在 os.tmpdir() 临时目录执行，并完整隔离 process.env，绝不触碰真实 ~/.nuntia 或 ~/.gemini。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
  AdapterRegistry,
  isArchiveSuffixedAlias,
  isDefaultAutoAlias,
  isInactivePeerStatus,
  NuntiaRelay,
  NuntiaStore,
  readAntigravityConversationState,
  stripArchiveSuffix,
} from "../dist/core.mjs";

const OLD = new Date(Date.now() - 3 * 86_400_000).toISOString();
const ISOLATED_ENV_KEYS = [
  "NUNTIA_HOME",
  "NUNTIA_DB_PATH",
  "NUNTIA_GEMINI_HOME",
  "NUNTIA_ANTIGRAVITY_DATA_DIR",
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
];

let savedEnv = {};
let suiteSandboxDir = "";

before(() => {
  suiteSandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), "nuntia-alias-reclaim-env-"));
  savedEnv = Object.fromEntries(ISOLATED_ENV_KEYS.map((k) => [k, process.env[k]]));
  process.env.NUNTIA_HOME = path.join(suiteSandboxDir, "nuntia");
  process.env.NUNTIA_DB_PATH = path.join(suiteSandboxDir, "nuntia", "nuntia.db");
  process.env.NUNTIA_GEMINI_HOME = path.join(suiteSandboxDir, "gemini");
  process.env.NUNTIA_ANTIGRAVITY_DATA_DIR = path.join(suiteSandboxDir, "gemini", "antigravity");
  process.env.CLAUDE_CONFIG_DIR = path.join(suiteSandboxDir, "claude");
  process.env.CODEX_HOME = path.join(suiteSandboxDir, "codex");
});

after(() => {
  for (const k of ISOLATED_ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  if (suiteSandboxDir) {
    fs.rmSync(suiteSandboxDir, { recursive: true, force: true });
    suiteSandboxDir = "";
  }
});

function makeOld(store, peerId) {
  store.db.prepare(`UPDATE peers SET last_seen_at = ? WHERE peer_id = ?`).run(OLD, peerId);
}

function createTempEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nuntia-alias-reclaim-"));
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
    conv(id, { exists = true, archived = false, title = "t" } = {}) {
      const convPath = path.join(data, "conversations", `${id}.db`);
      if (exists) {
        fs.writeFileSync(convPath, "");
      } else if (fs.existsSync(convPath)) {
        fs.rmSync(convPath, { force: true });
      }
      const ann = archived
        ? `title:"${title}"  archived:true  archival_status_timestamp:{seconds:1796105001  nanos:1}`
        : `title:"${title}"  last_user_view_time:{seconds:1  nanos:2}`;
      fs.writeFileSync(path.join(data, "annotations", `${id}.pbtxt`), ann);
    },
    setArchived(id, archived) {
      this.conv(id, { exists: true, archived });
    },
    childEnv() {
      return {
        ...process.env,
        NUNTIA_HOME: dir,
        NUNTIA_DB_PATH: path.join(dir, "nuntia.db"),
        NUNTIA_GEMINI_HOME: gemini,
        NUNTIA_ANTIGRAVITY_DATA_DIR: data,
        CLAUDE_CONFIG_DIR: path.join(dir, "claude-cfg"),
        CODEX_HOME: path.join(dir, "codex-home"),
      };
    },
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe("归档别名辅助函数", () => {
  it("isInactivePeerStatus / isArchiveSuffixedAlias / isDefaultAutoAlias / stripArchiveSuffix", () => {
    assert.equal(isInactivePeerStatus("archived"), true);
    assert.equal(isInactivePeerStatus("gone"), true);
    assert.equal(isInactivePeerStatus("active"), false);
    assert.equal(isInactivePeerStatus("idle"), false);
    assert.equal(isInactivePeerStatus("offline"), false);
    assert.equal(isInactivePeerStatus(null), false);

    assert.equal(isArchiveSuffixedAlias("Lead-1-archive"), true);
    assert.equal(isArchiveSuffixedAlias("Lead-1-archive-2"), true);
    assert.equal(isArchiveSuffixedAlias("Lead-1-ARCHIVE-10"), true);
    assert.equal(isArchiveSuffixedAlias("Lead-1-archived"), true);
    assert.equal(isArchiveSuffixedAlias("Lead-1-Archived"), true);
    assert.equal(isArchiveSuffixedAlias("Lead-1-archived-2"), true);
    assert.equal(isArchiveSuffixedAlias("Lead-1"), false);
    assert.equal(isArchiveSuffixedAlias("Lead-1-archive-x"), false);
    assert.equal(isArchiveSuffixedAlias("archive"), false);
    assert.equal(isArchiveSuffixedAlias("archived"), false);

    assert.equal(isDefaultAutoAlias("agy-1", "antigravity"), true);
    assert.equal(isDefaultAutoAlias("AGY-42", "antigravity"), true);
    assert.equal(isDefaultAutoAlias("agy-1", "claude"), false);
    assert.equal(isDefaultAutoAlias("claude-3", "claude"), true);
    assert.equal(isDefaultAutoAlias("codex-7", "codex"), true);
    assert.equal(isDefaultAutoAlias("Lead-1", "antigravity"), false);

    assert.equal(stripArchiveSuffix("Lead-1-archive"), "Lead-1");
    assert.equal(stripArchiveSuffix("Lead-1-archive-3"), "Lead-1");
    assert.equal(stripArchiveSuffix("Lead-1-Archived"), "Lead-1");
    assert.equal(stripArchiveSuffix("Lead-1-archived-2"), "Lead-1");
    assert.equal(stripArchiveSuffix(" Lead-1-archived "), "Lead-1");
    assert.equal(stripArchiveSuffix("Lead-1"), "Lead-1");
    assert.equal(stripArchiveSuffix("-archive"), "-archive");
    assert.equal(stripArchiveSuffix("-archived"), "-archived");
  });
});

describe("upsertPeer 按需原子让位与边界场景", () => {
  it("archived / gone peer 别名被新 peer 复用时自动让位，仅改 alias 且保留 peer_id / status / last_seen_at / 历史消息", () => {
    const env = createTempEnv();
    const store = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
    try {
      const sender = store.upsertPeer({
        agent_kind: "claude",
        native_id: "sender-1",
        project_name: "proj-a",
        alias: "Sender",
      });
      const old1 = store.upsertPeer({
        agent_kind: "antigravity",
        native_id: "conv-old-1",
        project_name: "proj-a",
        alias: "Lead-1",
      });
      makeOld(store, old1.peer_id);
      const seenBefore = store.getPeerById(old1.peer_id).last_seen_at;
      const msg = store.createMessage({
        from_peer_id: sender.peer_id,
        to_peer_id: old1.peer_id,
        delivery_mode: "queue",
        subject: "hist",
        body_verbatim: "keep-me",
        attachments: [],
        requires_reply: false,
        expects_ack: true,
        hop_count: 0,
        loop_guard_triggered: false,
      });
      store.setPeerStatus(old1.peer_id, "archived");

      // 新 peer 复用 Lead-1 -> old1 让位为 Lead-1-archive
      const new1 = store.upsertPeer({
        agent_kind: "antigravity",
        native_id: "conv-new-1",
        project_name: "proj-a",
        alias: "Lead-1",
      });
      assert.equal(new1.alias, "Lead-1");

      const old1After = store.getPeerById(old1.peer_id);
      assert.equal(old1After.peer_id, old1.peer_id);
      assert.equal(old1After.alias, "Lead-1-archive");
      assert.equal(old1After.status, "archived");
      assert.equal(old1After.last_seen_at, seenBefore);
      assert.equal(store.getMessageById(msg.msg_id).to_peer_id, old1.peer_id);

      // new1 变为 gone，再由 new2 复用 -> new1 让位为 Lead-1-archive-2
      store.setPeerStatus(new1.peer_id, "gone");
      const new2 = store.upsertPeer({
        agent_kind: "antigravity",
        native_id: "conv-new-2",
        project_name: "proj-a",
        alias: "Lead-1",
      });
      assert.equal(new2.alias, "Lead-1");
      assert.equal(store.getPeerById(new1.peer_id).alias, "Lead-1-archive-2");
      assert.equal(store.getPeerById(new1.peer_id).status, "gone");

      // 活跃状态（active / idle / offline）仍然拒抢
      for (const activeStatus of ["active", "idle", "offline"]) {
        store.setPeerStatus(new2.peer_id, activeStatus);
        assert.throws(
          () =>
            store.upsertPeer({
              agent_kind: "antigravity",
              native_id: "conv-new-3",
              project_name: "proj-a",
              alias: "Lead-1",
            }),
          /already taken/,
        );
      }
    } finally {
      store.close();
      env.cleanup();
    }
  });

  it("边界：调用方占着 Foo-archive 改名 Foo、显式请求 Foo-archive 不叠后缀、归档 peer 自己注册无冲突", () => {
    const env = createTempEnv();
    const store = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
    try {
      // 场景 1：调用方自己占着 Setting-A-archive，改名为 Setting-A（被 archived peer 占着）
      const archivedFoo = store.upsertPeer({
        agent_kind: "antigravity",
        native_id: "conv-foo-arch",
        project_name: "proj-b",
        alias: "Setting-A",
      });
      store.setPeerStatus(archivedFoo.peer_id, "archived");
      store.upsertPeer({
        agent_kind: "antigravity",
        native_id: "conv-caller",
        project_name: "proj-b",
        alias: "Setting-A-archive",
      });

      const renamed = store.upsertPeer({
        agent_kind: "antigravity",
        native_id: "conv-caller",
        project_name: "proj-b",
        alias: "Setting-A",
      });
      assert.equal(renamed.alias, "Setting-A");
      assert.equal(store.getPeerById(archivedFoo.peer_id).alias, "Setting-A-archive-2");

      // 场景 2：旧行原名就是 Rule-1-archive（已归档），新 peer 显式请求 Rule-1-archive -> 旧行得 Rule-1-archive-2，不叠 -archive-archive
      const archivedSuffixed = store.upsertPeer({
        agent_kind: "antigravity",
        native_id: "conv-suf-arch",
        project_name: "项目甲",
        alias: "Rule-1-archive",
      });
      store.setPeerStatus(archivedSuffixed.peer_id, "archived");

      const claimant = store.upsertPeer({
        agent_kind: "antigravity",
        native_id: "conv-suf-new",
        project_name: "项目甲",
        alias: "Rule-1-archive",
      });
      assert.equal(claimant.alias, "Rule-1-archive");
      assert.equal(store.getPeerById(archivedSuffixed.peer_id).alias, "Rule-1-archive-2");

      // 场景 3：归档 peer 自己注册自己原别名，无冲突不改名
      const selfRe = store.upsertPeer({
        agent_kind: "antigravity",
        native_id: "conv-suf-arch",
        project_name: "项目甲",
        alias: "Rule-1-archive-2",
      });
      assert.equal(selfRe.alias, "Rule-1-archive-2");
    } finally {
      store.close();
      env.cleanup();
    }
  });

  it("关闸时跨 agent 冲突同样释放；开闸时不同 agent 互不冲突", () => {
    const env = createTempEnv();
    const store = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
    try {
      // 默认关闸
      assert.equal(store.isAgentScopedAliasesEnabled(), false);
      const agyArch = store.upsertPeer({
        agent_kind: "antigravity",
        native_id: "conv-cross-1",
        project_name: "proj-a",
        alias: "Lead-1",
      });
      store.setPeerStatus(agyArch.peer_id, "archived");

      const claudePeer = store.upsertPeer({
        agent_kind: "claude",
        native_id: "claude-cross-1",
        project_name: "proj-a",
        alias: "Lead-1",
      });
      assert.equal(claudePeer.alias, "Lead-1");
      assert.equal(store.getPeerById(agyArch.peer_id).alias, "Lead-1-archive");

      // 开闸后不同 agent 同名不冲突，不会触发另一个 agent 归档 peer 让位
      store.setAgentScopedAliasesEnabled(true);
      const agyArch2 = store.upsertPeer({
        agent_kind: "antigravity",
        native_id: "conv-cross-2",
        project_name: "proj-b",
        alias: "Lead-2",
      });
      store.setPeerStatus(agyArch2.peer_id, "archived");

      const claudePeer2 = store.upsertPeer({
        agent_kind: "claude",
        native_id: "claude-cross-2",
        project_name: "proj-b",
        alias: "Lead-2",
      });
      assert.equal(claudePeer2.alias, "Lead-2");
      assert.equal(store.getPeerById(agyArch2.peer_id).alias, "Lead-2");
    } finally {
      store.close();
      env.cleanup();
    }
  });
});

describe("resolvePeer 精确匹配保留 + 别名前缀排除非活跃 peer", () => {
  it("精确查找仍命中 archived/gone；别名前缀不误命中 *-archive 也不与活跃 peer 冲突；native_id 短前缀保留", () => {
    const env = createTempEnv();
    const store = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
    try {
      const archOnly = store.upsertPeer({
        agent_kind: "antigravity",
        native_id: "nat-arch-unique-9999",
        project_name: "proj-a",
        alias: "Setting-A-archive",
      });
      store.setPeerStatus(archOnly.peer_id, "archived");

      // 精确匹配全部保留
      assert.equal(store.resolvePeer("@antigravity:proj-a/Setting-A-archive").peer_id, archOnly.peer_id);
      assert.equal(store.resolvePeer(archOnly.peer_id).peer_id, archOnly.peer_id);
      assert.equal(store.resolvePeer("proj-a/Setting-A-archive").peer_id, archOnly.peer_id);
      assert.equal(store.resolvePeer("Setting-A-archive").peer_id, archOnly.peer_id);
      assert.equal(store.resolvePeer("nat-arch-unique-9999").peer_id, archOnly.peer_id);
      // Step 6 native_id 短前缀查找保留
      assert.equal(store.resolvePeer("nat-arch-uniq").peer_id, archOnly.peer_id);

      // 只有归档 Setting-A-archive 时，前缀查找 Setting-A 绝不误命中
      assert.equal(store.resolvePeer("@antigravity:proj-a/Setting-A"), null);
      assert.equal(store.resolvePeer("proj-a/Setting-A"), null);
      assert.equal(store.resolvePeer("Setting-A"), null);

      // 新增活跃 Setting-A 后，前缀查找只命中活跃 peer，不产生歧义
      const live = store.upsertPeer({
        agent_kind: "antigravity",
        native_id: "nat-live-1111",
        project_name: "proj-a",
        alias: "Setting-A",
      });
      assert.equal(store.resolvePeer("@antigravity:proj-a/Setting").peer_id, live.peer_id);
      assert.equal(store.resolvePeer("proj-a/Setting").peer_id, live.peer_id);
      assert.equal(store.resolvePeer("Setting").peer_id, live.peer_id);
    } finally {
      store.close();
      env.cleanup();
    }
  });
});

describe("NuntiaRelay 定向同步、取消归档保护与 spawn 路径", () => {
  it("registerPeer 定向同步：刚归档立即可让位，刚取消归档立刻恢复 idle 并拒抢，支持带前缀别名", () => {
    const env = createTempEnv();
    const store = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
    const relay = new NuntiaRelay({
      store,
      adapters: new AdapterRegistry([]),
      antigravityStateReader: (id) => readAntigravityConversationState(id, env.data),
    });
    try {
      // 1. 刚归档（尚未运行全局同步，DB 仍是 active）-> registerPeer 立即可让位（含 @agent:proj/alias 形式）
      env.conv("conv-just-arch", { archived: false });
      const p1 = relay.registerPeer({
        agent_kind: "antigravity",
        native_id: "conv-just-arch",
        project_name: "proj-a",
        alias: "Lead-1",
      });
      env.setArchived("conv-just-arch", true);

      const p2 = relay.registerPeer({
        agent_kind: "antigravity",
        native_id: "conv-new-lead",
        alias: "@antigravity:proj-a/Lead-1",
      });
      assert.equal(p2.project_name, "proj-a");
      assert.equal(p2.alias, "Lead-1");
      assert.equal(store.getPeerById(p1.peer_id).status, "archived");
      assert.equal(store.getPeerById(p1.peer_id).alias, "Lead-1-archive");

      // 1b. 旧格式 proj/alias 同样触发定向同步与让位
      env.conv("conv-new-lead", { archived: true });
      const p2b = relay.registerPeer({
        agent_kind: "antigravity",
        native_id: "conv-new-lead-2",
        alias: "proj-a/Lead-1",
      });
      assert.equal(p2b.project_name, "proj-a");
      assert.equal(p2b.alias, "Lead-1");
      assert.equal(store.getPeerById(p2.peer_id).status, "archived");
      assert.equal(store.getPeerById(p2.peer_id).alias, "Lead-1-archive-2");

      // 2. 刚取消归档（DB 里还是 archived）-> registerPeer 先恢复 idle 并拒抢，保留原名
      env.conv("conv-unarch", { archived: true });
      const p3 = relay.registerPeer({
        agent_kind: "antigravity",
        native_id: "conv-unarch",
        project_name: "proj-b",
        alias: "Setting-A",
      });
      relay.syncAntigravityArchiveStates();
      assert.equal(store.getPeerById(p3.peer_id).status, "archived");

      env.setArchived("conv-unarch", false);
      assert.throws(
        () =>
          relay.registerPeer({
            agent_kind: "antigravity",
            native_id: "conv-stealer",
            project_name: "proj-b",
            alias: "Setting-A",
          }),
        /already taken/,
      );
      const p3After = store.getPeerById(p3.peer_id);
      assert.equal(p3After.status, "idle");
      assert.equal(p3After.alias, "Setting-A");
    } finally {
      relay.close();
      env.cleanup();
    }
  });

  it("spawn 预检放行已归档别名且失败不误改名；成功时原子让位（含带前缀别名）；中途取消归档回退自动编号", async () => {
    const env = createTempEnv();
    // spawn 工作目录必须位于 NUNTIA_HOME 之外，避免被 assertSpawnWorkspaceNotProtected 拒绝
    const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), "nuntia-alias-reclaim-ws-"));
    const store = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
    let spawnBehavior = "fail";
    let spawnSeq = 0;
    const mockAdapter = {
      kind: "antigravity",
      canPush: () => false,
      canSpawn: () => true,
      async spawn() {
        spawnSeq += 1;
        if (spawnBehavior === "fail") {
          return { ok: false, channel: "mock:spawn", error: "simulated spawn failure" };
        }
        if (spawnBehavior === "unarchive-midway") {
          env.setArchived("conv-midway", false);
        }
        return { ok: true, channel: "mock:spawn", native_id: `spawned-${spawnSeq}` };
      },
    };
    const relay = new NuntiaRelay({
      store,
      adapters: new AdapterRegistry([mockAdapter]),
      antigravityStateReader: (id) => readAntigravityConversationState(id, env.data),
    });
    try {
      store.upsertProject({
        project_name: "proj-a",
        agent_kind: "antigravity",
        native_project_id: "pid-proj-a",
        workspace_path: wsDir,
      });
      const caller = relay.registerPeer({
        agent_kind: "claude",
        native_id: "caller-1",
        project_name: "proj-a",
        alias: "Coordinator",
      });

      env.conv("conv-arch-spawn", { archived: true });
      const oldPeer = relay.registerPeer({
        agent_kind: "antigravity",
        native_id: "conv-arch-spawn",
        project_name: "proj-a",
        alias: "Lead-1",
      });

      // 1. spawn 失败时，预检放行但绝不提前改名
      spawnBehavior = "fail";
      const failRes = await relay.spawn({
        from_peer_id: caller.peer_id,
        agent_kind: "antigravity",
        project: "proj-a",
        alias: "Lead-1",
        prompt: "hello",
      });
      assert.equal(failRes.succeeded, false);
      assert.equal(store.getPeerById(oldPeer.peer_id).alias, "Lead-1");
      assert.equal(store.getPeerById(oldPeer.peer_id).status, "archived");

      // 2. spawn 成功时（传入带前缀别名 @antigravity:proj-a/Lead-1），在 executeSpawnRequest 内原子让位
      spawnBehavior = "ok";
      const okRes = await relay.spawn({
        from_peer_id: caller.peer_id,
        agent_kind: "antigravity",
        project: "proj-a",
        alias: "@antigravity:proj-a/Lead-1",
        prompt: "hello again",
      });
      assert.equal(okRes.succeeded, true);
      assert.equal(okRes.new_peer.alias, "Lead-1");
      assert.equal(okRes.warning, undefined);
      assert.equal(store.getPeerById(oldPeer.peer_id).alias, "Lead-1-archive");

      // 3. spawn 预检通过后，adapter.spawn 期间原对话被取消归档 -> 回退 agy-N + warning，原对话保留原名
      env.conv("conv-midway", { archived: true });
      const midwayPeer = relay.registerPeer({
        agent_kind: "antigravity",
        native_id: "conv-midway",
        project_name: "proj-a",
        alias: "Setting-A",
      });
      spawnBehavior = "unarchive-midway";
      const raceRes = await relay.spawn({
        from_peer_id: caller.peer_id,
        agent_kind: "antigravity",
        project: "proj-a",
        alias: "proj-a/Setting-A",
        prompt: "midway race",
      });
      assert.equal(raceRes.succeeded, true);
      assert.match(raceRes.new_peer.alias, /^agy-\d+$/);
      assert.match(raceRes.warning ?? "", /Setting-A/);
      assert.equal(store.getPeerById(midwayPeer.peer_id).alias, "Setting-A");
      assert.equal(store.getPeerById(midwayPeer.peer_id).status, "idle");
    } finally {
      relay.close();
      env.cleanup();
      fs.rmSync(wsDir, { recursive: true, force: true });
    }
  });
});

describe("存量清理 API 推演一致性与 CLI `nuntia peers release-aliases`", () => {
  it("listAliasReleaseCandidates 预览与 releaseInactiveAliases 落库在大小写冲突与关闸/开闸下完全一致", () => {
    const env = createTempEnv();
    const store = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
    try {
      // 关闸状态：同项目已有小写的 lead-1-archive（归档，会被跳过），另一个 archived 的 Lead-1 应顺延为 Lead-1-archive-2
      const holder = store.upsertPeer({
        agent_kind: "claude",
        native_id: "c-holder",
        project_name: "proj-a",
        alias: "lead-1-archive",
      });
      store.setPeerStatus(holder.peer_id, "archived");
      const targetClosed = store.upsertPeer({
        agent_kind: "antigravity",
        native_id: "a-target",
        project_name: "proj-a",
        alias: "Lead-1",
      });
      store.setPeerStatus(targetClosed.peer_id, "archived");

      const previewClosed = store.listAliasReleaseCandidates();
      assert.equal(previewClosed.length, 1);
      assert.equal(previewClosed[0].peer.peer_id, targetClosed.peer_id);
      assert.equal(previewClosed[0].to_alias, "Lead-1-archive-2");

      const appliedClosed = store.releaseInactiveAliases(previewClosed.map((c) => c.peer.peer_id));
      assert.equal(appliedClosed.released, 1);
      assert.equal(appliedClosed.peers[0].to_alias, previewClosed[0].to_alias);
      assert.equal(store.getPeerById(targetClosed.peer_id).alias, "Lead-1-archive-2");

      // 开闸状态：不同 agent 各自独立 scope，同一项目下 claude 和 antigravity 各自拥有 Lead-2 -> 各自得到 Lead-2-archive
      store.setAgentScopedAliasesEnabled(true);
      const aLead2 = store.upsertPeer({
        agent_kind: "antigravity",
        native_id: "a-lead2",
        project_name: "proj-b",
        alias: "Lead-2",
      });
      const cLead2 = store.upsertPeer({
        agent_kind: "claude",
        native_id: "c-lead2",
        project_name: "proj-b",
        alias: "Lead-2",
      });
      store.setPeerStatus(aLead2.peer_id, "archived");
      store.setPeerStatus(cLead2.peer_id, "archived");

      const previewOpen = store.listAliasReleaseCandidates();
      assert.equal(previewOpen.length, 2);
      assert.deepEqual(
        previewOpen.map((c) => [c.peer.peer_id, c.to_alias]),
        [
          [aLead2.peer_id, "Lead-2-archive"],
          [cLead2.peer_id, "Lead-2-archive"],
        ],
      );
      const appliedOpen = store.releaseInactiveAliases(previewOpen.map((c) => c.peer.peer_id));
      assert.equal(appliedOpen.released, 2);
      assert.deepEqual(
        appliedOpen.peers.map((p) => [p.peer_id, p.to_alias]),
        previewOpen.map((c) => [c.peer.peer_id, c.to_alias]),
      );
    } finally {
      store.close();
      env.cleanup();
    }
  });

  it("CLI preview / apply / 备份 / 幂等 / --archived / --gone / --agent / --include-auto / 严格参数校验", () => {
    const env = createTempEnv();
    try {
      env.conv("c-arch-custom", { archived: true });
      env.conv("c-arch-auto", { archived: true });
      env.conv("c-arch-already", { archived: true });
      env.conv("c-arch-already-d", { archived: true });
      env.conv("c-gone-custom", { exists: false });
      env.conv("c-live", { archived: false });

      const store = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
      try {
        const p1 = store.upsertPeer({ agent_kind: "antigravity", native_id: "c-arch-custom", project_name: "proj-a", alias: "Lead-1" });
        const p2 = store.upsertPeer({ agent_kind: "antigravity", native_id: "c-arch-auto", project_name: "proj-a" }); // agy-1
        const p3 = store.upsertPeer({ agent_kind: "antigravity", native_id: "c-arch-already", project_name: "proj-a", alias: "Rule-1-archive" });
        const p3d = store.upsertPeer({ agent_kind: "antigravity", native_id: "c-arch-already-d", project_name: "proj-a", alias: "Rule-2-Archived" });
        const p4 = store.upsertPeer({ agent_kind: "antigravity", native_id: "c-gone-custom", project_name: "proj-a", alias: "Setting-A" });
        const p5 = store.upsertPeer({ agent_kind: "antigravity", native_id: "c-live", project_name: "proj-a", alias: "Active-1" });
        const p6 = store.upsertPeer({ agent_kind: "claude", native_id: "claude-arch-1", project_name: "proj-a", alias: "Claude-Old" });
        store.setPeerStatus(p6.peer_id, "archived");
        for (const p of [p1, p2, p3, p3d, p4, p5, p6]) makeOld(store, p.peer_id);
      } finally {
        store.close();
      }

      const run = (args) =>
        spawnSync(process.execPath, [path.resolve("dist/cli.mjs"), ...args], {
          env: env.childEnv(),
          encoding: "utf8",
        });

      // 1. 严格参数校验（含布尔 flag 重复传参如 --include-auto=false --include-auto）
      for (const badArgs of [
        ["peers", "release-aliases", "--yes=false"],
        ["peers", "release-aliases", "--archived=yes"],
        ["peers", "release-aliases", "--archived", "foo"],
        ["peers", "release-aliases", "--archived=false", "--archived"],
        ["peers", "release-aliases", "--gone=1"],
        ["peers", "release-aliases", "--include-auto=false"],
        ["peers", "release-aliases", "--include-auto=false", "--include-auto"],
        ["peers", "release-aliases", "--unknown"],
        ["peers", "release-aliases", "extra-pos"],
        ["peers", "release-aliases", "--yes", "extra-pos"],
        ["peers", "release-aliases", "--agent", "invalid-kind"],
        ["peers", "release-aliases", "--agent"],
      ]) {
        const res = run(badArgs);
        assert.notEqual(res.status, 0, `expected failure for: ${badArgs.join(" ")}`);
      }

      // 2. --agent 过滤：只看 claude 或只看 antigravity
      const onlyClaude = JSON.parse(run(["peers", "release-aliases", "--agent", "claude"]).stdout);
      assert.deepEqual(onlyClaude.peers.map((p) => p.from_alias), ["Claude-Old"]);

      const onlyAgy = JSON.parse(run(["peers", "release-aliases", "--agent", "antigravity"]).stdout);
      assert.deepEqual(
        onlyAgy.peers.map((p) => [p.from_alias, p.to_alias]),
        [
          ["Lead-1", "Lead-1-archive"],
          ["Setting-A", "Setting-A-archive"],
        ],
      );

      // 3. 默认 preview：包含 archived + gone，跳过 agy-1 与 Rule-1-archive，不改库
      const prev = run(["peers", "release-aliases"]);
      assert.equal(prev.status, 0, prev.stderr);
      const prevJson = JSON.parse(prev.stdout);
      assert.equal(prevJson.mode, "preview");
      assert.equal(prevJson.count, 3);

      // 4. --archived 只看 archived；--gone 只看 gone；--include-auto 包含 agy-1
      const onlyArch = JSON.parse(run(["peers", "release-aliases", "--archived", "--agent", "antigravity"]).stdout);
      assert.deepEqual(onlyArch.peers.map((p) => p.from_alias), ["Lead-1"]);

      const onlyGone = JSON.parse(run(["peers", "release-aliases", "--gone"]).stdout);
      assert.deepEqual(onlyGone.peers.map((p) => p.from_alias), ["Setting-A"]);

      const withAuto = JSON.parse(run(["peers", "release-aliases", "--agent", "antigravity", "--include-auto"]).stdout);
      assert.equal(withAuto.count, 3);
      assert.ok(withAuto.peers.some((p) => p.from_alias === "agy-1" && p.to_alias === "agy-1-archive"));

      // 5. --yes 执行 apply：写备份 + 改名
      const applied = run(["peers", "release-aliases", "--yes"]);
      assert.equal(applied.status, 0, applied.stderr);
      const appJson = JSON.parse(applied.stdout);
      assert.equal(appJson.mode, "applied");
      assert.equal(appJson.released, 3);
      assert.ok(appJson.backup && fs.existsSync(appJson.backup), "should create backup file");
      assert.match(path.basename(appJson.backup), /^nuntia-before-peers-release-aliases-.*\.db$/);

      // 6. 再次执行 --yes：幂等，0 改动，不新写备份
      const again = run(["peers", "release-aliases", "--yes"]);
      assert.equal(again.status, 0, again.stderr);
      const againJson = JSON.parse(again.stdout);
      assert.equal(againJson.mode, "applied");
      assert.equal(againJson.released, 0);
      assert.equal(againJson.backup, undefined);

      // 7. 验证库中实际状态：Lead-1 / Setting-A / Claude-Old 已释放，agy-1 / Rule-1-archive / Active-1 不动
      const verifyStore = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
      try {
        assert.equal(verifyStore.getPeerById("antigravity:c-arch-custom").alias, "Lead-1-archive");
        assert.equal(verifyStore.getPeerById("antigravity:c-gone-custom").alias, "Setting-A-archive");
        assert.equal(verifyStore.getPeerById("claude:claude-arch-1").alias, "Claude-Old-archive");
        assert.equal(verifyStore.getPeerById("antigravity:c-arch-auto").alias, "agy-1");
        assert.equal(verifyStore.getPeerById("antigravity:c-arch-already").alias, "Rule-1-archive");
        assert.equal(verifyStore.getPeerById("antigravity:c-arch-already-d").alias, "Rule-2-Archived");
        assert.equal(verifyStore.getPeerById("antigravity:c-live").alias, "Active-1");

        // releaseInactiveAliases 跳过已恢复活跃 / 不存在的 peer_id
        verifyStore.setPeerStatus("antigravity:c-arch-auto", "idle");
        const relRes = verifyStore.releaseInactiveAliases(
          ["antigravity:c-arch-auto", "antigravity:missing-id"],
          { includeAuto: true },
        );
        assert.equal(relRes.released, 0);
        assert.deepEqual(relRes.skipped, ["antigravity:c-arch-auto", "antigravity:missing-id"]);
      } finally {
        verifyStore.close();
      }
    } finally {
      env.cleanup();
    }
  });
});
