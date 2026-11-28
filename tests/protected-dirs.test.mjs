import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
  AdapterRegistry,
  assertSpawnWorkspaceAllowed,
  assertSpawnWorkspaceNotProtected,
  NuntiaRelay,
  NuntiaStore,
} from "../dist/core.mjs";

// H1：spawn 工作目录的无条件拒绝清单。
// 用临时的假家目录（USERPROFILE / HOME 指向它），不碰真实的家目录和 ~/.nuntia。

const ENV_KEYS = [
  "USERPROFILE",
  "HOME",
  "NUNTIA_HOME",
  "NUNTIA_DB_PATH",
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "NUNTIA_GEMINI_HOME",
  "T3CODE_HOME",
];
const savedEnv = {};
let base;
let home;

function mk(...parts) {
  const p = path.join(...parts);
  fs.mkdirSync(p, { recursive: true });
  return p;
}

function useDefaultLayout() {
  for (const k of ENV_KEYS) delete process.env[k];
  process.env.USERPROFILE = home;
  process.env.HOME = home;
}

before(() => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "nuntia-protected-")));
  home = mk(base, "users", "x");
  for (const d of [".claude", ".codex", ".gemini", ".t3", ".nuntia"]) mk(home, d, "sub");
  mk(home, "work");
  mk(home, "proj", "sub");
  useDefaultLayout();
});

after(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  fs.rmSync(base, { recursive: true, force: true });
});

// roots 里放了假家目录的上级：说明拒绝清单不受 workspace_roots 影响
const cfg = () => ({
  spawn: { allow_elevated_permission_modes: false, workspace_roots: [base] },
  delivery: { allow_headless_resume: false },
});

/** 目标自己也登记成已知项目，仍然要被拒。 */
function refused(p, re) {
  assert.throws(() => assertSpawnWorkspaceAllowed(p, [p], cfg()), re, p);
  assert.throws(() => assertSpawnWorkspaceNotProtected(p), re, p);
}

describe("spawn workspace: unconditional deny list", () => {
  it("refuses the home directory itself and any parent of it, even under roots / known projects", () => {
    useDefaultLayout();
    refused(home, /home directory/);
    refused(path.join(base, "users"), /parent directory of the home directory/);
    refused(base, /parent directory of the home directory/);
  });

  it("refuses a filesystem / drive root", () => {
    useDefaultLayout();
    const root = path.parse(home).root;
    refused(root, /drive root/);
    // 另一个盘符根也一样：任何路径只要等于它自己的根就拒
    if (process.platform === "win32") refused("C:\\", /drive root/);
  });

  it("refuses NUNTIA_HOME / Claude config / CODEX_HOME / gemini / T3CODE_HOME and their subdirectories", () => {
    useDefaultLayout();
    const cases = [
      [".nuntia", /NUNTIA_HOME/],
      [".claude", /Claude config directory/],
      [".codex", /CODEX_HOME/],
      [".gemini", /Gemini home/],
      [".t3", /T3CODE_HOME/],
    ];
    for (const [d, re] of cases) {
      refused(path.join(home, d), re);
      refused(path.join(home, d, "sub"), re);
      // 还没创建的更深子目录也一样
      refused(path.join(home, d, "sub", "not-yet-created", "deeper"), re);
    }
  });

  it("honours the env overrides for those directories, and refuses their parents", () => {
    useDefaultLayout();
    const custom = mk(base, "custom");
    const envDirs = {
      NUNTIA_HOME: [mk(custom, "nuntia-h"), /NUNTIA_HOME/],
      CLAUDE_CONFIG_DIR: [mk(custom, "claude-cfg"), /Claude config directory/],
      CODEX_HOME: [mk(custom, "codex-h"), /CODEX_HOME/],
      NUNTIA_GEMINI_HOME: [mk(custom, "gemini-h"), /Gemini home/],
      T3CODE_HOME: [mk(custom, "t3-h"), /T3CODE_HOME/],
    };
    try {
      for (const [k, [dir]] of Object.entries(envDirs)) process.env[k] = dir;
      for (const [, [dir, re]] of Object.entries(envDirs)) {
        refused(dir, re);
        refused(path.join(dir, "sub"), re);
      }
      // 它们共同的上级目录
      refused(custom, /parent directory of/);
      // 改了环境变量后，默认位置不再受保护（只保护实际生效的目录）
      assert.doesNotThrow(() => assertSpawnWorkspaceNotProtected(path.join(home, ".codex", "sub")));
    } finally {
      useDefaultLayout();
    }
  });

  it("cannot be bypassed with .. segments", () => {
    useDefaultLayout();
    const sep = path.sep;
    refused(`${home}${sep}work${sep}..${sep}.claude${sep}sub`, /Claude config directory/);
    refused(`${home}${sep}work${sep}..${sep}.codex`, /CODEX_HOME/);
    refused(`${home}${sep}work${sep}..`, /home directory/);
    refused(`${home}${sep}work${sep}..${sep}..`, /parent directory of the home directory/);
  });

  it("cannot be bypassed with case variants (Windows)", { skip: process.platform !== "win32" }, () => {
    useDefaultLayout();
    refused(path.join(home, ".claude", "sub").toUpperCase(), /Claude config directory/);
    refused(path.join(home, ".CoDeX"), /CODEX_HOME/);
    refused(home.toUpperCase(), /home directory/);
    refused(path.join(base, "USERS").toLowerCase(), /parent directory of the home directory/);
  });

  it("cannot be bypassed with a junction (Windows) / symlink (elsewhere) pointing into a protected directory", () => {
    useDefaultLayout();
    const type = process.platform === "win32" ? "junction" : "dir";
    const link = path.join(home, "work", "link-to-codex");
    fs.symlinkSync(path.join(home, ".codex"), link, type);
    const linkHome = path.join(base, "link-to-home");
    fs.symlinkSync(home, linkHome, type);
    refused(link, /CODEX_HOME/);
    refused(path.join(link, "sub"), /CODEX_HOME/);
    // 链接下面还不存在的路径也一样
    refused(path.join(link, "not-yet-created"), /CODEX_HOME/);
    refused(linkHome, /home directory/);
  });

  it("strips the \\\\?\\ extended-length prefix before comparing (Windows)", { skip: process.platform !== "win32" }, () => {
    useDefaultLayout();
    refused("\\\\?\\" + path.join(home, ".claude", "sub"), /Claude config directory/);
    refused("\\\\?\\" + home, /home directory/);
  });

  it("still allows ordinary directories, sibling-prefix names, and subdirectories of known projects", () => {
    useDefaultLayout();
    const work = path.join(home, "work");
    assert.doesNotThrow(() => assertSpawnWorkspaceAllowed(work, [], cfg()));
    // 前缀相同的兄弟目录不是子目录
    const sibling = mk(home, ".claude-other");
    assert.doesNotThrow(() => assertSpawnWorkspaceAllowed(sibling, [], cfg()));
    // 已知项目的子目录照样放行（roots 里没有它）
    const noRoots = { spawn: { allow_elevated_permission_modes: false, workspace_roots: [] }, delivery: { allow_headless_resume: false } };
    const proj = path.join(home, "proj");
    assert.doesNotThrow(() => assertSpawnWorkspaceAllowed(path.join(proj, "sub"), [proj], noRoots));
    // 家目录下不是已知项目也不在 roots 里的目录，仍按原有规则被拒
    assert.throws(() => assertSpawnWorkspaceAllowed(work, [], noRoots), /outside the allowed locations/);
  });
});

describe("spawn workspace: deny list applies to Antigravity and T3 Code too", () => {
  function makeAdapter(kind, calls) {
    return {
      kind,
      canPush: () => false,
      async push() {
        return { ok: false, channel: `mock:${kind}` };
      },
      canSpawn: () => true,
      async spawn(params) {
        calls.push(params);
        return { ok: true, native_id: `${kind}-spawned-${calls.length}`, channel: `mock:${kind}:spawn` };
      },
    };
  }

  it("refuses protected workspace paths before creating a message, and allows other directories", async () => {
    useDefaultLayout();
    const relayHome = mk(base, "relay-home");
    process.env.NUNTIA_HOME = relayHome;
    const store = new NuntiaStore({ dbPath: path.join(relayHome, "nuntia.db"), blobsDir: path.join(relayHome, "blobs") });
    const agyCalls = [];
    const t3Calls = [];
    const relay = new NuntiaRelay({
      store,
      adapters: new AdapterRegistry([makeAdapter("antigravity", agyCalls), makeAdapter("t3code", t3Calls)]),
    });
    try {
      const lead = relay.registerPeer({ agent_kind: "claude", native_id: "lead-1", project_name: "Lead", alias: "Lead" });
      store.upsertProject({ project_name: "AgyBad", agent_kind: "antigravity", native_project_id: "agy-uuid-1", workspace_path: path.join(home, ".claude", "sub") });
      store.upsertProject({ project_name: "T3Bad", agent_kind: "t3code", native_project_id: "t3-proj-1", workspace_path: path.join(home, ".t3") });
      store.upsertProject({ project_name: "AgyOk", agent_kind: "antigravity", native_project_id: "agy-uuid-2", workspace_path: path.join(home, "work") });
      store.upsertProject({ project_name: "T3Ok", agent_kind: "t3code", native_project_id: "t3-proj-2", workspace_path: path.join(home, "work") });
      const msgsBefore = store.db.prepare("SELECT COUNT(*) AS c FROM messages").get().c;

      await assert.rejects(relay.spawn({ from_peer_id: lead.peer_id, agent_kind: "antigravity", project: "AgyBad", prompt: "x" }), /refused: it is the Claude config directory/);
      await assert.rejects(relay.spawn({ from_peer_id: lead.peer_id, agent_kind: "t3code", project: "T3Bad", prompt: "x" }), /refused: it is T3CODE_HOME/);
      // 显式传入的 workspace_path 也要查（即使项目本身没问题）
      await assert.rejects(relay.spawn({ from_peer_id: lead.peer_id, agent_kind: "antigravity", project: "AgyOk", workspace_path: home, prompt: "x" }), /home directory/);
      await assert.rejects(relay.spawn({ from_peer_id: lead.peer_id, agent_kind: "t3code", project: "T3Ok", workspace_path: path.join(home, ".codex"), prompt: "x" }), /CODEX_HOME/);
      assert.equal(store.db.prepare("SELECT COUNT(*) AS c FROM messages").get().c, msgsBefore);
      assert.equal(agyCalls.length + t3Calls.length, 0);

      // 没有目录限制清单以外的限制：不是已知项目、不在 roots 里也照常 spawn
      const ok1 = await relay.spawn({ from_peer_id: lead.peer_id, agent_kind: "antigravity", project: "AgyOk", prompt: "go" });
      const ok2 = await relay.spawn({ from_peer_id: lead.peer_id, agent_kind: "t3code", project: "T3Ok", prompt: "go" });
      assert.equal(ok1.succeeded, true);
      assert.equal(ok2.succeeded, true);
      assert.equal(agyCalls.length, 1);
      assert.equal(t3Calls.length, 1);
    } finally {
      store.close();
      useDefaultLayout();
    }
  });
});
