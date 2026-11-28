// 安全修复 S1–S7 的测试：命令注入、id 校验、外壳解析、thread_id、LIKE 转义。
// 约定：所有 NuntiaStore 都用临时 dbPath；子进程环境里 NUNTIA_HOME / NUNTIA_DB_PATH 指向临时目录；
// 不启动真实的 agentapi / claude / codex / t3，全部用 node 脚本加外壳替身。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
  AdapterRegistry,
  AntigravityAdapter,
  assertSafeId,
  assertSafeModel,
  ClaudeAdapter,
  CodexAdapter,
  formatWindowsBatchSafeNotice,
  NuntiaRelay,
  NuntiaStore,
  parseWindowsShim,
  resolveAgentApiCommand,
  SAFE_THREAD_ID_RE,
  T3CodeAdapter,
} from "../dist/core.mjs";

const IS_WIN = process.platform === "win32";
const winOnly = { skip: !IS_WIN && "需要 Windows 的 cmd.exe 外壳" };

const tempDirs = [];
function mkTemp(prefix = "nuntia-sec-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const savedEnv = {};
const ENV_KEYS = ["NUNTIA_HOME", "NUNTIA_DB_PATH", "T3CODE_HOME", "ANTIGRAVITY_LS_ADDRESS"];
let isolatedHome;

before(() => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  isolatedHome = mkTemp("nuntia-sec-home-");
  process.env.NUNTIA_HOME = isolatedHome;
  process.env.NUNTIA_DB_PATH = path.join(isolatedHome, "nuntia.db");
  delete process.env.T3CODE_HOME;
  // 这些测试要真的走到“恢复已退出会话”的命令行校验和执行，临时目录里的配置打开 delivery.allow_headless_resume
  fs.writeFileSync(
    path.join(isolatedHome, "config.json"),
    JSON.stringify({ delivery: { allow_headless_resume: true } }),
    "utf8",
  );
});

after(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  for (const d of tempDirs) fs.rmSync(d, { recursive: true, force: true });
});

/**
 * 建一个假外部程序：node 脚本负责记录收到的参数 / 环境 / stdin，.bat/.cmd 外壳指向它。
 * kind: agy | t3 | claude；mode: shim（可被解析，直调）| cmd（含 %~dp0，解析不了，退回 cmd.exe）
 */
function makeFake(kind, mode) {
  const dir = mkTemp();
  const capturePath = path.join(dir, "calls.json");
  const marker = path.join(dir, "marker.txt");
  const script = path.join(dir, "cap.mjs");
  const readStdin = kind !== "agy";
  fs.writeFileSync(
    script,
    `
import fs from "node:fs";
const capturePath = ${JSON.stringify(capturePath)};
const args = process.argv.slice(2);
let stdin = "";
${readStdin ? 'for await (const c of process.stdin) stdin += c.toString("utf8");' : ""}
const prev = fs.existsSync(capturePath) ? JSON.parse(fs.readFileSync(capturePath, "utf8")) : [];
prev.push({
  args,
  stdin,
  electron: process.env.ELECTRON_RUN_AS_NODE ?? null,
  t3Launcher: process.env.T3CODE_DESKTOP_CLI_LAUNCHER ?? null,
  agyProject: process.env.ANTIGRAVITY_PROJECT_ID ?? null,
});
fs.writeFileSync(capturePath, JSON.stringify(prev), "utf8");
if (${JSON.stringify(kind)} === "agy") {
  if (args.includes("new-conversation")) {
    console.log(JSON.stringify({ response: { newConversation: { conversationId: "conv-new-1" } } }));
  } else if (args.includes("get-conversation-metadata")) {
    console.log(JSON.stringify({ response: { conversationMetadata: { metadata: { projectId: "p1" } } } }));
  } else {
    console.log("sent");
  }
} else if (${JSON.stringify(kind)} === "t3") {
  console.log(JSON.stringify({ threadId: "t3-new-thread" }));
} else {
  console.log(JSON.stringify({ type: "system", subtype: "init" }));
  console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false }));
}
process.exit(0);
`,
    "utf8",
  );

  let shimPath;
  const node = process.execPath;
  if (kind === "agy") {
    shimPath = path.join(dir, "agentapi.bat");
    const target = mode === "shim" ? `"${script}"` : `"%~dp0cap.mjs"`;
    // 真实 agentapi.bat 的形式：一行 `"<exe>" agentapi %*`；这里用 node 加脚本代替 exe
    fs.writeFileSync(shimPath, `@echo off\r\n"${node}" ${target} agentapi %*\r\n`, "utf8");
  } else if (kind === "t3") {
    shimPath = path.join(dir, "t3.cmd");
    const target = mode === "shim" ? `"${script}"` : `"%~dp0cap.mjs"`;
    // 真实 t3.cmd 的形式（见 notes 里的方案），exe 换成 node
    fs.writeFileSync(
      shimPath,
      [
        "@echo off",
        "rem Written by T3 Code: runs the desktop app's bundled t3 CLI.",
        "setlocal EnableExtensions DisableDelayedExpansion",
        `set "T3CODE_CLI_PATH=${shimPath}"`,
        `if not defined T3CODE_HOME set "T3CODE_HOME=${dir}"`,
        'set "ELECTRON_RUN_AS_NODE=1"',
        'set "T3CODE_DESKTOP_CLI_LAUNCHER=1"',
        `if exist "${node}" goto run`,
        "echo T3 Code has moved or been removed. 1>&2",
        "exit /b 127",
        ":run",
        `"${node}" ${target} %*`,
        'set "t3_exit=%ERRORLEVEL%"',
        "exit /b %t3_exit%",
        "",
      ].join("\r\n"),
      "utf8",
    );
  } else {
    shimPath = path.join(dir, "claude.cmd");
    const target = mode === "shim" ? `"${script}"` : `"%~dp0cap.mjs"`;
    fs.writeFileSync(shimPath, `@echo off\r\n"${node}" ${target} %*\r\n`, "utf8");
  }

  return {
    dir,
    shimPath,
    marker,
    script,
    calls: () =>
      fs.existsSync(capturePath) ? JSON.parse(fs.readFileSync(capturePath, "utf8")) : [],
    markerExists: () => fs.existsSync(marker),
  };
}

function makeMessage(overrides = {}) {
  return {
    msg_id: "msg_000000001_aaaaaaaaaaaa",
    thread_id: "thr_000000001_bbbbbbbbbbbb",
    from_peer_id: "codex:sender",
    to_peer_id: "x",
    subject: "hello",
    body_verbatim: "short body",
    body_sha256: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    requires_reply: false,
    expects_ack: true,
    delivery_mode: "queue",
    reply_to_msg_id: null,
    blob_path: "x",
    attachments: [],
    ...overrides,
  };
}

function makePeer(agent_kind, native_id, extra = {}) {
  return {
    peer_id: `${agent_kind}:${native_id}`,
    agent_kind,
    native_id,
    project_name: "proj",
    alias: "a1",
    qualified_alias: "proj/a1",
    workspace_path: null,
    cwd: null,
    ...extra,
  };
}

const EVIL = (marker) => ({
  amp: `x&echo PWNED>${marker}`,
  quote: `x" & echo PWNED>${marker} & "`,
  percent: "%PATH%",
  leadingDash: "-rf",
});

describe("validate: assertSafeId / assertSafeModel", () => {
  it("接受正常 id，拒绝元字符、空值、超长和以 - 开头的值", () => {
    for (const ok of ["abc", "a1", "9f8e7d6c-1111-4222-8333-444455556666", "thr_0001_ab", "t3:thread.1-a"]) {
      assert.equal(assertSafeId(ok, { forCmd: true }), ok);
      assert.equal(assertSafeId(ok, { forCmd: false }), ok);
    }
    for (const bad of ["", "x&y", 'x"y', "a b", "-abc", ".abc", "_abc", "a;b", "a|b", "a<b", "a>b", "a^b", "a!b", "a\nb", "a`b", "a\\b", "a/b", "%PATH%"]) {
      assert.throws(() => assertSafeId(bad, { forCmd: true }), /Invalid/, JSON.stringify(bad));
      assert.throws(() => assertSafeId(bad, { forCmd: false }), /Invalid/, JSON.stringify(bad));
    }
    assert.throws(() => assertSafeId("a".repeat(256), { forCmd: true }), /longer than 255/);
    assert.equal(assertSafeId("a".repeat(255), { forCmd: true }).length, 255);
    assert.throws(() => assertSafeId(undefined, { forCmd: true }), /Invalid/);
  });

  it("forCmd=false 允许 %XX（URL 编码），forCmd=true 不允许 %", () => {
    const id = "thread%3Adelegated%3Aabc";
    assert.equal(assertSafeId(id, { forCmd: false }), id);
    assert.throws(() => assertSafeId(id, { forCmd: true }), /Invalid/);
    // 不是合法的 %XX
    assert.throws(() => assertSafeId("a%zz", { forCmd: false }), /Invalid/);
    assert.throws(() => assertSafeId("a%3", { forCmd: false }), /Invalid/);
    assert.throws(() => assertSafeId("%41abc", { forCmd: false }), /Invalid/);
  });

  it("model 规则：允许常见模型名，拒绝元字符和超长", () => {
    for (const ok of ["gpt-5.5", "claude-opus-4-5", "gemini-3-pro[1m]", "openai/gpt-5", "a:b"]) {
      assert.equal(assertSafeModel(ok), ok);
    }
    for (const bad of ["", "m&calc", 'm"x', "m x", "-m", "%PATH%", "a".repeat(101), "m;x"]) {
      assert.throws(() => assertSafeModel(bad), /Invalid model/, JSON.stringify(bad));
    }
  });

  it("thread_id 的 zod 正则与 forCmd 规则一致", () => {
    assert.equal(SAFE_THREAD_ID_RE.test("thr_000000001_bbbbbbbbbbbb"), true);
    assert.equal(SAFE_THREAD_ID_RE.test('a"b'), false);
    assert.equal(SAFE_THREAD_ID_RE.test("a&b"), false);
    assert.equal(SAFE_THREAD_ID_RE.test("a%3Ab"), false);
    assert.equal(SAFE_THREAD_ID_RE.test("-a"), false);
  });
});

describe("validate: parseWindowsShim", () => {
  it("解析 agentapi.bat 的真实格式", () => {
    const dir = mkTemp();
    const exe = path.join(dir, "language_server.exe");
    fs.writeFileSync(exe, "");
    const bat = path.join(dir, "agentapi.bat");
    fs.writeFileSync(bat, `@echo off\r\n"${exe}" agentapi %*\r\n`);
    assert.deepEqual(parseWindowsShim(bat), { command: exe, prefixArgs: ["agentapi"], env: {} });
  });

  it("解析 t3.cmd 的真实格式：环境变量、if not defined、带空格的 exe 路径、跳过 goto/echo/exit", () => {
    const dir = mkTemp();
    const exeDir = path.join(dir, "Program Files", "t3code");
    fs.mkdirSync(exeDir, { recursive: true });
    const exe = path.join(exeDir, "T3 Code (Beta).exe");
    fs.writeFileSync(exe, "");
    const bin = path.join(exeDir, "bin.mjs");
    const cmd = path.join(dir, "t3.cmd");
    const body = [
      "@echo off",
      "rem Written by T3 Code: runs the desktop app's bundled t3 CLI.",
      "setlocal EnableExtensions DisableDelayedExpansion",
      `set "T3CODE_CLI_PATH=${cmd}"`,
      `if not defined T3CODE_HOME set "T3CODE_HOME=${dir}"`,
      'set "ELECTRON_RUN_AS_NODE=1"',
      'set "T3CODE_DESKTOP_CLI_LAUNCHER=1"',
      `if exist "${exe}" goto run`,
      "echo T3 Code has moved or been removed. Open the app once to update this command. 1>&2",
      "exit /b 127",
      ":run",
      `"${exe}" "${bin}" %*`,
      'set "t3_exit=%ERRORLEVEL%"',
      "exit /b %t3_exit%",
      "",
    ].join("\r\n");
    fs.writeFileSync(cmd, body);

    // 环境里没有 T3CODE_HOME：if not defined 生效
    const noHome = parseWindowsShim(cmd, { env: {}, platform: "win32" });
    assert.deepEqual(noHome, {
      command: exe,
      prefixArgs: [bin],
      env: {
        T3CODE_CLI_PATH: cmd,
        T3CODE_HOME: dir,
        ELECTRON_RUN_AS_NODE: "1",
        T3CODE_DESKTOP_CLI_LAUNCHER: "1",
      },
    });

    // 环境里已有 T3CODE_HOME（大小写不敏感）：不再覆盖
    const withHome = parseWindowsShim(cmd, { env: { t3code_home: "D:\\mine" }, platform: "win32" });
    assert.equal(withHome.env.T3CODE_HOME, undefined);
    assert.equal(withHome.env.ELECTRON_RUN_AS_NODE, "1");
  });

  it("不支持的形式一律返回 null", () => {
    const dir = mkTemp();
    const exe = path.join(dir, "real.exe");
    fs.writeFileSync(exe, "");
    const w = (name, text) => {
      const p = path.join(dir, name);
      fs.writeFileSync(p, text);
      return p;
    };
    assert.equal(parseWindowsShim(path.join(dir, "missing.bat")), null, "外壳文件不存在");
    assert.equal(parseWindowsShim(w("a.bat", `@echo off\r\n"%~dp0real.exe" %*\r\n`)), null, "%~dp0");
    assert.equal(parseWindowsShim(w("b.bat", `@echo off\r\n"${exe}" agentapi %* | more\r\n`)), null, "管道");
    assert.equal(parseWindowsShim(w("c.bat", `@echo off\r\nfor %%i in (1 2) do "${exe}" %%i\r\n"${exe}" %*\r\n`)), null, "for 循环");
    assert.equal(parseWindowsShim(w("d.bat", `@echo off\r\n"${exe}" a %*\r\n"${exe}" b %*\r\n`)), null, "调用行不唯一");
    assert.equal(parseWindowsShim(w("e.bat", `@echo off\r\n"${exe}" a\r\n`)), null, "没有 %* 调用行");
    assert.equal(parseWindowsShim(w("f.bat", `@echo off\r\n"${path.join(dir, "gone.exe")}" %*\r\n`)), null, "命令文件不存在");
    assert.equal(parseWindowsShim(w("g.bat", `@echo off\r\n"${exe}" a&calc %*\r\n`)), null, "调用行带元字符");
    assert.equal(parseWindowsShim(w("h.bat", `@echo off\r\nset "A=%OTHER%"\r\n"${exe}" %*\r\n`)), null, "set 值含 %");
    assert.equal(parseWindowsShim(w("i.bat", `@echo off\r\nsomething weird\r\n"${exe}" %*\r\n`)), null, "认不出的行");
    assert.equal(parseWindowsShim(w("j.bat", `@echo off\r\n"${w("inner.cmd", "@echo off\r\n")}" %*\r\n`)), null, "外壳套外壳");
  });

  it("resolveAgentApiCommand 在 win32 上解析 .bat 后带上 direct，解析不了则保持原样", () => {
    const dir = mkTemp();
    const exe = path.join(dir, "language_server.exe");
    fs.writeFileSync(exe, "");
    const bat = path.join(dir, "agentapi.bat");
    fs.writeFileSync(bat, `@echo off\r\n"${exe}" agentapi %*\r\n`);
    const inv = resolveAgentApiCommand(bat, { platform: "win32", env: {} });
    assert.equal(inv.isWindowsBat, true);
    assert.deepEqual(inv.direct, { command: exe, prefixArgs: ["agentapi"], env: {} });

    fs.writeFileSync(bat, `@echo off\r\n"%~dp0language_server.exe" agentapi %*\r\n`);
    const inv2 = resolveAgentApiCommand(bat, { platform: "win32", env: {} });
    assert.equal(inv2.isWindowsBat, true);
    assert.equal(inv2.direct, undefined);
  });
});

describe("S1/S4 Antigravity：push / spawn / inspectPeer", () => {
  it("外壳可解析：恶意 native_id 全部拒绝，不执行，不生成 marker", winOnly, async () => {
    const fake = makeFake("agy", "shim");
    const adapter = new AntigravityAdapter({ agentApiCmd: fake.shimPath, timeoutMs: 15_000 });
    for (const [name, evil] of Object.entries(EVIL(fake.marker))) {
      const res = await adapter.push(makePeer("antigravity", evil), makeMessage(), null);
      assert.equal(res.ok, false, `push ${name}`);
      assert.match(res.error, /Invalid native_id/);
      assert.equal(await adapter.inspectPeer(evil), null, `inspect ${name}`);
      const sp = await adapter.spawn({
        native_project_id: evil,
        message: makeMessage(),
        fromPeer: null,
        project_name: "proj",
      });
      assert.equal(sp.ok, false, `spawn project ${name}`);
      assert.match(sp.error, /Invalid native_project_id/);
    }
    assert.equal(fake.markerExists(), false);
    assert.equal(fake.calls().length, 0, "校验失败时不能执行任何东西");
  });

  it("外壳可解析：恶意 model 拒绝；合法 id 直调 exe，发出的仍是 .bat 的简短通知", winOnly, async () => {
    const fake = makeFake("agy", "shim");
    const adapter = new AntigravityAdapter({ agentApiCmd: fake.shimPath, timeoutMs: 15_000 });
    const proj = "11111111-2222-4333-8444-555555555555";
    for (const evil of [`m&echo PWNED>${fake.marker}`, 'm" & calc & "', "%PATH%"]) {
      const sp = await adapter.spawn({
        native_project_id: proj,
        model: evil,
        message: makeMessage(),
        fromPeer: null,
        project_name: "proj",
      });
      assert.equal(sp.ok, false);
      assert.match(sp.error, /Invalid model/);
    }
    assert.equal(fake.markerExists(), false);
    assert.equal(fake.calls().length, 0);

    // 合法 id：含 URL 编码 %3A 直调 exe 也通过
    const okPush = await adapter.push(makePeer("antigravity", "conv%3Aabc-1"), makeMessage(), null);
    assert.equal(okPush.ok, true, okPush.error);
    assert.equal(okPush.channel, "antigravity:agentapi(win-bat)");
    const call = fake.calls()[0];
    // shim 里的前置参数 agentapi 在最前面，然后才是子命令
    assert.deepEqual(call.args.slice(0, 2), ["agentapi", "send-message"]);
    assert.equal(call.args[3], "conv%3Aabc-1");
    // 内容与改动前一致：单行简短通知，不是完整信封
    const content = call.args[4];
    assert.match(content, /^\[NUNTIA RELAY\] ; msg_id=msg_000000001_aaaaaaaaaaaa ; thread_id=thr_000000001_bbbbbbbbbbbb ; /);
    assert.equal(content.includes("\n"), false);
    assert.equal(content.includes("VERBATIM BODY BEGIN"), false);

    const sp = await adapter.spawn({
      native_project_id: proj,
      model: "gemini-3-pro[1m]",
      title: "my title",
      message: makeMessage(),
      fromPeer: null,
      project_name: "proj",
    });
    assert.equal(sp.ok, true, sp.error);
    assert.equal(sp.native_id, "conv-new-1");
    assert.equal(sp.channel, "antigravity:agentapi-spawn(win-bat)");
    const spawnCall = fake.calls().at(-1);
    assert.equal(spawnCall.agyProject, proj);
    assert.equal(spawnCall.args.includes("--model=gemini-3-pro[1m]"), true);
    assert.match(spawnCall.args.at(-1), /^\[NUNTIA SPAWN\] ; /);

    const meta = await adapter.inspectPeer("conv-abc");
    assert.equal(meta?.response?.conversationMetadata?.metadata?.projectId, "p1");
  });

  it("外壳解析不了、退回 cmd.exe：严格校验，%、元字符一律拒绝；合法 id 照常通过", winOnly, async () => {
    const fake = makeFake("agy", "cmd");
    const adapter = new AntigravityAdapter({ agentApiCmd: fake.shimPath, timeoutMs: 15_000 });
    assert.equal(resolveAgentApiCommand(fake.shimPath).direct, undefined);
    for (const [name, evil] of Object.entries(EVIL(fake.marker))) {
      const res = await adapter.push(makePeer("antigravity", evil), makeMessage(), null);
      assert.equal(res.ok, false, `push ${name}`);
      assert.equal(await adapter.inspectPeer(evil), null, `inspect ${name}`);
      const sp = await adapter.spawn({
        native_project_id: "11111111-2222-4333-8444-555555555555",
        model: evil,
        message: makeMessage(),
        fromPeer: null,
        project_name: "proj",
      });
      assert.equal(sp.ok, false, `spawn model ${name}`);
    }
    // cmd 兜底路径不允许 URL 编码
    const pct = await adapter.push(makePeer("antigravity", "conv%3Aabc"), makeMessage(), null);
    assert.equal(pct.ok, false);
    assert.equal(fake.markerExists(), false);
    assert.equal(fake.calls().length, 0);

    const okPush = await adapter.push(makePeer("antigravity", "conv-abc-1"), makeMessage(), null);
    assert.equal(okPush.ok, true, okPush.error);
    assert.equal(fake.calls().length, 1);
    assert.equal(fake.calls()[0].args[3], "conv-abc-1");
  });

  it("thread_id 进入通知前再过一遍 sanitize", () => {
    const notice = formatWindowsBatchSafeNotice(
      makeMessage({ thread_id: 'a&b"c%PATH%d' }),
      null,
    );
    assert.match(notice, /thread_id=abcPATHd ;/);
    assert.equal(/[&"%]/.test(notice), false);
  });
});

describe("S2/S4 T3 Code：push / spawn", () => {
  it("外壳可解析：恶意 native_id / 项目 id / model 拒绝，不执行", winOnly, async () => {
    const fake = makeFake("t3", "shim");
    const adapter = new T3CodeAdapter({ t3Cmd: fake.shimPath, t3Home: fake.dir, timeoutMs: 15_000 });
    for (const [name, evil] of Object.entries(EVIL(fake.marker))) {
      const res = await adapter.push(makePeer("t3code", evil), makeMessage(), null);
      assert.equal(res.ok, false, `push ${name}`);
      assert.match(res.error, /Invalid native_id/);
      const sp = await adapter.spawn({
        native_project_id: evil,
        message: makeMessage(),
        fromPeer: null,
        project_name: "proj",
      });
      assert.equal(sp.ok, false, `spawn project ${name}`);
      const sp2 = await adapter.spawn({
        native_project_id: "11111111-2222-4333-8444-555555555555",
        model: evil,
        message: makeMessage(),
        fromPeer: null,
        project_name: "proj",
      });
      assert.equal(sp2.ok, false, `spawn model ${name}`);
    }
    assert.equal(fake.markerExists(), false);
    assert.equal(fake.calls().length, 0);
  });

  it("外壳可解析：合法 id（含 %3A）直调 exe，带上外壳 set 的环境变量，正文走 stdin", winOnly, async () => {
    const fake = makeFake("t3", "shim");
    const adapter = new T3CodeAdapter({ t3Cmd: fake.shimPath, t3Home: fake.dir, timeoutMs: 15_000 });
    const res = await adapter.push(makePeer("t3code", "thread%3Adelegated%3Aabc"), makeMessage(), null);
    assert.equal(res.ok, true, res.error);
    const call = fake.calls()[0];
    assert.deepEqual(call.args.slice(0, 4), ["thread", "send", "thread%3Adelegated%3Aabc", "-"]);
    assert.equal(call.electron, "1", "外壳里 set 的 ELECTRON_RUN_AS_NODE 要带上");
    assert.equal(call.t3Launcher, "1");
    assert.match(call.stdin, /^\[NUNTIA RELAY\]\nmsg_id: /, "正文仍是完整信封，走 stdin");

    const proj = "11111111-2222-4333-8444-555555555555";
    const sp = await adapter.spawn({
      native_project_id: proj,
      model: "gpt-5.5",
      title: "t&itle",
      message: makeMessage(),
      fromPeer: null,
      project_name: "proj",
    });
    assert.equal(sp.ok, true, sp.error);
    assert.equal(sp.native_id, "t3-new-thread");
    const spawnCall = fake.calls().at(-1);
    assert.equal(spawnCall.args.includes(proj), true);
    assert.equal(spawnCall.args[spawnCall.args.indexOf("--model") + 1], "gpt-5.5");
    assert.match(spawnCall.stdin, /\[NUNTIA SPAWN\]/);
  });

  it("外壳解析不了、退回 cmd.exe：严格校验，%3A 也拒绝；合法 id 通过", winOnly, async () => {
    const fake = makeFake("t3", "cmd");
    const adapter = new T3CodeAdapter({ t3Cmd: fake.shimPath, t3Home: fake.dir, timeoutMs: 15_000 });
    for (const [name, evil] of Object.entries(EVIL(fake.marker))) {
      const res = await adapter.push(makePeer("t3code", evil), makeMessage(), null);
      assert.equal(res.ok, false, `push ${name}`);
    }
    const pct = await adapter.push(makePeer("t3code", "thread%3Aabc"), makeMessage(), null);
    assert.equal(pct.ok, false);
    // workspace_path 回退时，cmd 元字符同样拒绝
    const sp = await adapter.spawn({
      native_project_id: "",
      workspace_path: `D:\\x&echo PWNED>${fake.marker}`,
      message: makeMessage(),
      fromPeer: null,
      project_name: "proj",
    });
    assert.equal(sp.ok, false);
    assert.equal(fake.markerExists(), false);
    assert.equal(fake.calls().length, 0);

    const okPush = await adapter.push(makePeer("t3code", "thread-abc-1"), makeMessage(), null);
    assert.equal(okPush.ok, true, okPush.error);
    assert.equal(fake.calls()[0].args[2], "thread-abc-1");
  });
});

describe("S3/S4/S6 Claude", () => {
  const SID = "66666666-6666-4666-8666-666666666666";

  it("外壳可解析：恶意 native_id / model 拒绝；合法 id 直调；title 带 & 不会被 shell 解释", winOnly, async () => {
    const fake = makeFake("claude", "shim");
    const cfg = path.join(fake.dir, "cfg");
    const work = path.join(fake.dir, "ws");
    fs.mkdirSync(path.join(cfg, "sessions"), { recursive: true });
    fs.mkdirSync(work, { recursive: true });
    const adapter = new ClaudeAdapter({ claudeBin: fake.shimPath, claudeConfigDir: cfg, spawnStartTimeoutMs: 8000 });

    for (const [name, evil] of Object.entries(EVIL(fake.marker))) {
      const res = await adapter.push(makePeer("claude", evil, { workspace_path: work }), makeMessage(), null);
      assert.equal(res.ok, false, `push ${name}`);
      assert.match(res.error, /Invalid native_id/);
      const sp = await adapter.spawn({
        native_project_id: work,
        model: evil,
        message: makeMessage(),
        fromPeer: null,
        project_name: "proj",
      });
      assert.equal(sp.ok, false, `spawn model ${name}`);
    }
    assert.equal(fake.markerExists(), false);
    assert.equal(fake.calls().length, 0);

    // Claude 的项目 id 是路径，不经命令行，不能被当成非法 id 拒绝
    const okSpawn = await adapter.spawn({
      native_project_id: work,
      alias: "worker&1",
      model: "claude-opus-4-5",
      message: makeMessage(),
      fromPeer: null,
      project_name: "proj/..\\evil",
    });
    assert.equal(okSpawn.ok, true, okSpawn.error);
    const okPush = await adapter.push(makePeer("claude", SID, { workspace_path: work }), makeMessage(), null);
    assert.equal(okPush.ok, true, okPush.error);
    assert.equal(fake.calls().length, 2);

    // 日志文件名里不能有路径分隔符
    const logs = fs.readdirSync(path.join(isolatedHome, "logs")).filter((n) => n.startsWith("claude-spawn-"));
    assert.ok(logs.length >= 1);
    for (const n of logs) assert.equal(/[\\/]/.test(n), false, n);
  });

  it("外壳解析不了、退回 cmd.exe：model / native_id 严格校验，title 和 alias 去掉元字符", winOnly, async () => {
    const fake = makeFake("claude", "cmd");
    const cfg = path.join(fake.dir, "cfg");
    const work = path.join(fake.dir, "ws");
    fs.mkdirSync(path.join(cfg, "sessions"), { recursive: true });
    fs.mkdirSync(work, { recursive: true });
    const adapter = new ClaudeAdapter({ claudeBin: fake.shimPath, claudeConfigDir: cfg, spawnStartTimeoutMs: 8000 });

    for (const [name, evil] of Object.entries(EVIL(fake.marker))) {
      const res = await adapter.push(makePeer("claude", evil, { workspace_path: work }), makeMessage(), null);
      assert.equal(res.ok, false, `push ${name}`);
      const sp = await adapter.spawn({
        native_project_id: work,
        model: evil,
        message: makeMessage(),
        fromPeer: null,
        project_name: "proj",
      });
      assert.equal(sp.ok, false, `spawn model ${name}`);
    }
    assert.equal(fake.markerExists(), false);
    assert.equal(fake.calls().length, 0);

    const evilTitle = `t&echo PWNED>${fake.marker}`;
    const sp = await adapter.spawn({
      native_project_id: work,
      title: evilTitle,
      message: makeMessage(),
      fromPeer: null,
      project_name: "proj",
    });
    assert.equal(sp.ok, true, sp.error);
    assert.equal(fake.markerExists(), false, "title 里的 & 不能被 cmd.exe 当成命令分隔符");
    const call = fake.calls()[0];
    const name = call.args[call.args.indexOf("-n") + 1];
    assert.equal(/[&|<>%^"!]/.test(name), false, name);
  });
});

describe("S4/S6 Codex", () => {
  it("恶意 native_id 与 model 在执行前被拒绝；不会生成 marker", async () => {
    const dir = mkTemp();
    const marker = path.join(dir, "marker.txt");
    // codexBin 指向一个不存在于 PATH 之外的假路径：校验必须发生在任何执行之前
    const fakeBin = path.join(dir, IS_WIN ? "codex.exe" : "codex");
    fs.writeFileSync(fakeBin, "");
    const adapter = new CodexAdapter({ codexBin: fakeBin, codexHome: path.join(dir, "home"), timeoutMs: 3000 });
    for (const evil of Object.values(EVIL(marker))) {
      const res = await adapter.push(makePeer("codex", evil), makeMessage(), null);
      assert.equal(res.ok, false);
      assert.match(res.error, /Invalid native_id/);
      const sp = await adapter.spawn({
        native_project_id: dir,
        model: evil,
        message: makeMessage(),
        fromPeer: null,
        project_name: "proj",
      });
      assert.equal(sp.ok, false);
      assert.match(sp.error, /Invalid model/);
    }
    assert.equal(fs.existsSync(marker), false);
    const logsDir = path.join(isolatedHome, "logs");
    const codexLogs = fs.existsSync(logsDir)
      ? fs.readdirSync(logsDir).filter((n) => n.startsWith("codex-"))
      : [];
    assert.deepEqual(codexLogs, [], "校验失败不应创建日志文件");
  });
});

describe("S5 thread_id 与 S7 LIKE 转义", () => {
  it("ensureThread 拒绝带元字符的 thread_id，系统生成和合法的照常", () => {
    const dir = mkTemp();
    const store = new NuntiaStore({ dbPath: path.join(dir, "nuntia.db"), blobsDir: path.join(dir, "blobs") });
    try {
      for (const bad of ['a"b', "a&b", "a b", "-abc", "%PATH%", "a|b", "x".repeat(300)]) {
        assert.throws(
          () => store.ensureThread({ thread_id: bad, subject: "s", created_by: "me" }),
          /Invalid thread_id/,
          JSON.stringify(bad),
        );
      }
      const generated = store.ensureThread({ subject: "s", created_by: "me" });
      assert.match(generated.thread_id, /^thr_/);
      const again = store.ensureThread({ thread_id: generated.thread_id, subject: "s", created_by: "me" });
      assert.equal(again.thread_id, generated.thread_id);
      const custom = store.ensureThread({ thread_id: "my-thread.1:a", subject: "s", created_by: "me" });
      assert.equal(custom.thread_id, "my-thread.1:a");
    } finally {
      store.close?.();
    }
  });

  it("前缀匹配里的 _ 和 % 按字面处理，不会误匹配别的 peer", () => {
    const dir = mkTemp();
    const store = new NuntiaStore({ dbPath: path.join(dir, "nuntia.db"), blobsDir: path.join(dir, "blobs") });
    try {
      const relay = new NuntiaRelay({ store, adapters: new AdapterRegistry([]) });
      const mk = (native_id, alias) =>
        relay.registerPeer({ agent_kind: "codex", native_id, project_name: "proj", alias });
      const underscore = mk("ab_d1-native", "a_bc");
      const other = mk("abxd2-native", "axbc");

      // 项目内别名前缀："a_" 只匹配 a_bc；未转义时 _ 是单字符通配，会和 axbc 一起命中而报歧义
      assert.equal(store.resolvePeer("proj/a_")?.peer_id, underscore.peer_id);
      assert.equal(store.resolvePeer("@codex:proj/a_")?.peer_id, underscore.peer_id);
      // % 不是通配：别名里没有 %，不能匹配到任何人
      assert.equal(store.resolvePeer("proj/a%"), null);
      assert.equal(store.resolvePeer("@codex:proj/a%"), null);

      // 无项目前缀：native_id 前缀 "ab_d" 只匹配 ab_d1-native
      assert.equal(store.resolvePeer("ab_d")?.peer_id, underscore.peer_id);
      assert.equal(store.resolvePeer("ab%d"), null);
      assert.equal(store.resolvePeer("abxd")?.peer_id, other.peer_id);
    } finally {
      store.close?.();
    }
  });

  it("listPeers 的 project、query、workspace_contains 过滤里 _ 和 % 按字面处理（R8 ①）", () => {
    const dir = mkTemp();
    const store = new NuntiaStore({ dbPath: path.join(dir, "nuntia.db"), blobsDir: path.join(dir, "blobs") });
    try {
      const relay = new NuntiaRelay({ store, adapters: new AdapterRegistry([]) });
      const a = relay.registerPeer({
        agent_kind: "codex", native_id: "lp-1", project_name: "my_proj", alias: "alpha",
        workspace_path: path.join(dir, "w_s"),
      });
      const b = relay.registerPeer({
        agent_kind: "codex", native_id: "lp-2", project_name: "myxproj", alias: "beta",
        workspace_path: path.join(dir, "wxs"),
      });
      const ids = (f) => store.listPeers({ ...f, include_hosted: true }).map((p) => p.peer_id).sort();

      // 未转义时 _ 是单字符通配，"my_proj" 会把 myxproj 也带出来
      assert.deepEqual(ids({ project: "my_proj" }), [a.peer_id]);
      assert.deepEqual(ids({ project: "myxproj" }), [b.peer_id]);
      // % 不是通配
      assert.deepEqual(ids({ project: "my%proj" }), []);
      assert.deepEqual(ids({ query: "my_p" }), [a.peer_id]);
      assert.deepEqual(ids({ query: "%" }), []);
      // 普通子串照常匹配
      assert.deepEqual(ids({ query: "proj" }), [a.peer_id, b.peer_id].sort());
      // 路径过滤：_ 字面匹配，反斜杠也按字面
      assert.deepEqual(ids({ workspace_contains: "w_s" }), [a.peer_id]);
      assert.deepEqual(ids({ workspace_contains: path.join(dir, "wxs") }), [b.peer_id]);
    } finally {
      store.close?.();
    }
  });

  it("listPeers 的 query 每一列、workspace_contains 的 cwd 列都按字面匹配（R8 ①，逐列覆盖）", () => {
    const dir = mkTemp();
    const store = new NuntiaStore({ dbPath: path.join(dir, "nuntia.db"), blobsDir: path.join(dir, "blobs") });
    try {
      const ids = (f) => store.listPeers({ ...f, include_hosted: true }).map((p) => p.peer_id).sort();
      // 每列放一对：带 _ 的和把 _ 换成 x 的。未转义时 _ 通配，两条都会命中
      const cols = ["topic", "role", "summary", "last_user_input"];
      cols.forEach((col, i) => {
        const lit = store.upsertPeer({ agent_kind: "codex", native_id: `c${i}-lit`, project_name: "p", alias: `l${i}`, topic: "neutral", [col]: `k${i}_v${col}` });
        const wild = store.upsertPeer({ agent_kind: "codex", native_id: `c${i}-wild`, project_name: "p", alias: `w${i}`, topic: "neutral", [col]: `k${i}xv${col}` });
        assert.deepEqual(ids({ query: `k${i}_v` }), [lit.peer_id], col);
        assert.deepEqual(ids({ query: `k${i}xv` }), [wild.peer_id], col);
      });
      // alias 列
      const aLit = store.upsertPeer({ agent_kind: "codex", native_id: "al-lit", project_name: "p", alias: "al_q" });
      store.upsertPeer({ agent_kind: "codex", native_id: "al-wild", project_name: "p", alias: "alxq" });
      assert.deepEqual(ids({ query: "al_q" }), [aLit.peer_id]);
      // peer_id 列：native_id 里的 _
      const pLit = store.upsertPeer({ agent_kind: "codex", native_id: "pid_q", project_name: "p", alias: "pl" });
      store.upsertPeer({ agent_kind: "codex", native_id: "pidxq", project_name: "p", alias: "pw" });
      assert.deepEqual(ids({ query: "pid_q" }), [pLit.peer_id]);

      // cwd 列，并写死反斜杠，不依赖操作系统的路径分隔符
      const cLit = store.upsertPeer({ agent_kind: "codex", native_id: "cwd-lit", project_name: "p", alias: "cl", cwd: "Z:\\cw_d\\a" });
      const cWild = store.upsertPeer({ agent_kind: "codex", native_id: "cwd-wild", project_name: "p", alias: "cw", cwd: "Z:\\cwxd\\a" });
      assert.deepEqual(ids({ workspace_contains: "cw_d" }), [cLit.peer_id]);
      assert.deepEqual(ids({ workspace_contains: "z:\\cwxd\\" }), [cWild.peer_id]);
      assert.deepEqual(ids({ workspace_contains: "z:/cwxd" }), []);
    } finally {
      store.close?.();
    }
  });
});
