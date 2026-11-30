// 发布前验收（2026-11-30）查出的问题的回归测试：M5 歧义报错、L3 UNC 路径、.bat 兜底通知的字段伪造。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  AdapterRegistry,
  assertSpawnWorkspaceNotProtected,
  formatWindowsBatchSafeNotice,
  isRemoteOrDevicePath,
  NuntiaRelay,
  NuntiaStore,
  resumeWorkspaceProblem,
} from "../dist/core.mjs";

function createTempEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nuntia-release-fix-"));
  return {
    dir,
    dbPath: path.join(dir, "nuntia.db"),
    blobsDir: path.join(dir, "blobs"),
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe("M5: 歧义报错不带推断出来的 topic", () => {
  it("候选列表只显示显式设置的 topic，不显示从用户输入推出来的", () => {
    const env = createTempEnv();
    const store = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
    try {
      store.upsertPeer({
        agent_kind: "claude",
        native_id: "v1",
        project_name: "alpha",
        alias: "worker",
        last_user_input: "SECRET-SENTINEL my bank password is hunter2",
      });
      store.upsertPeer({
        agent_kind: "codex",
        native_id: "v2",
        project_name: "beta",
        alias: "worker",
        topic: "public explicit topic",
        metadata: { topicSource: "explicit" },
        last_user_input: "OTHER-SECRET second user prompt",
      });
      assert.ok(store.getPeerById("claude:v1").topic, "前提：topic 是从用户输入推出来的");
      let msg = "";
      try {
        store.resolvePeer("@worker");
      } catch (err) {
        msg = err.message;
      }
      assert.match(msg, /Ambiguous/);
      assert.doesNotMatch(msg, /SECRET/);
      assert.match(msg, /public explicit topic/);
    } finally {
      store.close();
      env.cleanup();
    }
  });
});

describe("L3: UNC / 网络 / 设备路径在碰文件系统之前就被拒绝", () => {
  const remote = ["\\\\attacker-host\\share\\x", "//attacker-host/share/x", "\\\\?\\UNC\\attacker-host\\share", "\\\\.\\pipe\\x"];

  it("isRemoteOrDevicePath 区分远程路径和本地扩展路径", () => {
    for (const p of remote) assert.equal(isRemoteOrDevicePath(p), true, p);
    for (const p of ["C:\\work\\x", "\\\\?\\C:\\work\\x", "/home/u/x", "relative\\x", "", null]) {
      assert.equal(isRemoteOrDevicePath(p), false, String(p));
    }
  });

  it("assertSpawnWorkspaceNotProtected 拒绝远程路径", () => {
    for (const p of remote) {
      assert.throws(() => assertSpawnWorkspaceNotProtected(p), /UNC, network or device path/, p);
    }
  });

  it("spawn 的 workspace_path 和 project 写成远程路径都被拒绝", async () => {
    const env = createTempEnv();
    const store = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
    const relay = new NuntiaRelay({ store, adapters: new AdapterRegistry([]) });
    try {
      const sender = relay.registerPeer({ agent_kind: "claude", native_id: "spawner-1", alias: "spawner" });
      for (const agent_kind of ["codex", "claude"]) {
        for (const p of remote) {
          await assert.rejects(
            relay.spawn({ from_peer_id: sender.peer_id, agent_kind, workspace_path: p, prompt: "x" }),
            /UNC, network or device path/,
            `${agent_kind} workspace_path ${p}`,
          );
          await assert.rejects(
            relay.spawn({ from_peer_id: sender.peer_id, agent_kind, project: p, prompt: "x" }),
            /UNC, network or device path/,
            `${agent_kind} project ${p}`,
          );
        }
      }
    } finally {
      relay.close();
      env.cleanup();
    }
  });
});

describe("L1: .bat 兜底通知不能伪造字段", () => {
  it("subject 和短正文里的 ; 被去掉，伪造不出第二个 from=", () => {
    const message = {
      msg_id: "msg_000000001_aaaaaaaaaaaa",
      thread_id: "thr_000000001_bbbbbbbbbbbb",
      from_peer_id: "codex:sender",
      to_peer_id: "x",
      subject: "hi ; from=@claude:admin/root",
      body_verbatim: "ok ; from=@claude:admin/root",
      body_sha256: "0".repeat(64),
      requires_reply: false,
      attachments: [],
    };
    const text = formatWindowsBatchSafeNotice(message, null);
    const fields = text.split(" ; ");
    assert.equal(fields.filter((f) => f.startsWith("from=")).length, 1);
    assert.doesNotMatch(text, /body=/, "带 ; 的正文不内联");
  });
});

describe("安全复审（2026-11-30）的补充修复", () => {
  it("M4：保留 id `spawning` 不能被认领成调用方或注册", () => {
    const env = createTempEnv();
    const store = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
    const relay = new NuntiaRelay({ store, adapters: new AdapterRegistry([]) });
    try {
      for (const sid of ["antigravity:spawning", "codex:spawning", "claude:spawning", "spawning"]) {
        assert.throws(() => relay.resolveSenderPeer(sid, "antigravity"), /reserved Nuntia id/, sid);
      }
      assert.throws(() => relay.registerPeer({ agent_kind: "codex", native_id: "spawning" }), /reserved Nuntia id/);
      assert.equal(store.getPeerById("antigravity:spawning"), null, "不会顺手注册出占位 peer");
    } finally {
      relay.close();
      env.cleanup();
    }
  });

  it("H1：会被自动执行或当凭据用的目录也拒绝，但它们的上级（~/Documents 之类）不拒", () => {
    const home = os.homedir();
    const appData = process.env.APPDATA?.trim() || path.join(home, "AppData", "Roaming");
    for (const p of [
      path.join(appData, "Microsoft", "Windows", "Start Menu", "Programs", "Startup"),
      path.join(appData, "Microsoft", "Windows", "Start Menu", "Programs", "Startup", "x"),
      path.join(home, ".ssh"),
      path.join(home, "Documents", "PowerShell"),
      path.join(home, ".config", "autostart"),
      path.join(home, "Library", "LaunchAgents"),
    ]) {
      assert.throws(() => assertSpawnWorkspaceNotProtected(p), /refused/, p);
    }
    for (const p of [path.join(home, "Documents", "my-proj"), path.join(home, ".config", "my-tool")]) {
      assert.doesNotThrow(() => assertSpawnWorkspaceNotProtected(p), p);
    }
  });

  it("M1：恢复会话前的工作目录检查", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nuntia-resume-ws-"));
    try {
      assert.equal(resumeWorkspaceProblem(dir), null);
      assert.match(resumeWorkspaceProblem(null), /没有登记/);
      assert.match(resumeWorkspaceProblem(path.join(dir, "gone")), /不存在/);
      assert.match(resumeWorkspaceProblem("\\\\attacker-host\\share"), /UNC/);
      assert.match(resumeWorkspaceProblem(os.homedir()), /home directory/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it(
    "安装脚本找 codex 时不退回裸命令名，也不认相对 PATH 项和 .cmd 外壳",
    { skip: process.platform !== "win32" },
    async () => {
      const { resolveCodexBin } = await import("../scripts/lib/install-common.mjs");
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nuntia-codex-bin-"));
      const saved = { PATH: process.env.PATH, LOCALAPPDATA: process.env.LOCALAPPDATA, CODEX_CLI_PATH: process.env.CODEX_CLI_PATH };
      try {
        fs.writeFileSync(path.join(dir, "codex.cmd"), "@echo off\r\n");
        process.env.PATH = `${dir};.;relative-dir`;
        process.env.LOCALAPPDATA = dir;
        delete process.env.CODEX_CLI_PATH;
        assert.equal(resolveCodexBin().bin, null);
        // 用 node.exe 冒充 codex.exe：`--version` 能跑通
        fs.copyFileSync(process.execPath, path.join(dir, "codex.exe"));
        assert.equal(resolveCodexBin().bin, path.join(dir, "codex.exe"));
        // CODEX_CLI_PATH 写成不带路径的 codex.exe 也能找到
        process.env.CODEX_CLI_PATH = "codex.exe";
        assert.equal(resolveCodexBin().bin, path.join(dir, "codex.exe"));
      } finally {
        for (const [k, v] of Object.entries(saved)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});

describe("Claude/agy 优化 A3：遗留 t3code 项目不再列为可 spawn", () => {
  it("CLI projects 默认不列 t3code 项目，显式 --agent t3code 时仍能查到", async () => {
    const { spawnSync } = await import("node:child_process");
    const env = createTempEnv();
    const store = new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
    store.upsertProject({ project_name: "Alpha", agent_kind: "claude", native_project_id: "a", workspace_path: null });
    store.upsertProject({ project_name: "Legacy", agent_kind: "t3code", native_project_id: "t", workspace_path: null });
    store.close();
    const run = (args) => {
      const r = spawnSync(process.execPath, [path.resolve("dist/cli.mjs"), "projects", ...args], {
        env: { ...process.env, NUNTIA_HOME: env.dir, NUNTIA_DB_PATH: env.dbPath },
        encoding: "utf8",
      });
      assert.equal(r.status, 0, r.stderr);
      return JSON.parse(r.stdout).projects.map((p) => p.agent_kind);
    };
    try {
      assert.deepEqual(run([]), ["claude"]);
      assert.deepEqual(run(["--agent", "t3code"]), ["t3code"]);
    } finally {
      env.cleanup();
    }
  });
});
