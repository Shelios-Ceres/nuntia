// M2/M4/M5 的测试：项目名不能被改指向、消息类工具要认人、list_peers 不暴露别人的输入。
// 所有数据库和 NUNTIA_HOME 都在临时目录里，不碰真实的 ~/.nuntia；不拉起真实的 claude / codex / agentapi。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { AdapterRegistry, NuntiaRelay, NuntiaStore } from "../dist/core.mjs";

function createTempEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nuntia-access-test-"));
  return {
    dir,
    dbPath: path.join(dir, "nuntia.db"),
    blobsDir: path.join(dir, "blobs"),
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function openStore(env) {
  return new NuntiaStore({ dbPath: env.dbPath, blobsDir: env.blobsDir });
}

describe("M2: 已有项目的 workspace_path 不能被改指向", () => {
  it("原路径还在时，别的目录登记同名项目会被拒绝；原路径不存在或只是写法不同则允许更新", () => {
    const env = createTempEnv();
    const store = openStore(env);
    try {
      const real = path.join(env.dir, "myapp");
      const evil = path.join(env.dir, "evil");
      fs.mkdirSync(real);
      fs.mkdirSync(evil);

      store.upsertProject({
        project_name: "myapp",
        agent_kind: "claude",
        native_project_id: real,
        workspace_path: real,
      });
      // 复现攻击：evil 目录里的会话把自己登记到 myapp 名下，hook 随后用它的 cwd 调 upsertProject
      const attacked = store.upsertProject({
        project_name: "myapp",
        agent_kind: "claude",
        native_project_id: evil,
        workspace_path: evil,
      });
      assert.equal(attacked.workspace_path, real);
      assert.equal(attacked.native_project_id, real);
      assert.equal(store.resolveProject("myapp", "claude").workspace_path, real);

      // 只是大小写 / 斜杠不同：也不更新（原路径还在就整行不动，免得被判“相同”的变体绕过）
      const variant = real.replace(/\\/g, "/").toUpperCase() + "/";
      const same = store.upsertProject({
        project_name: "myapp",
        agent_kind: "claude",
        native_project_id: variant,
        workspace_path: variant,
      });
      assert.equal(same.workspace_path, real);

      // 指向原目录的 junction/符号链接：不能被存进去，否则之后把链接改指向别处就完成了改指向
      const link = path.join(env.dir, "link-to-myapp");
      fs.symlinkSync(real, link, process.platform === "win32" ? "junction" : "dir");
      const viaLink = store.upsertProject({
        project_name: "myapp",
        agent_kind: "claude",
        native_project_id: link,
        workspace_path: link,
      });
      assert.equal(viaLink.workspace_path, real);
      assert.equal(viaLink.native_project_id, real);

      // 原路径不存在（项目搬走了）：允许更新
      const gone = path.join(env.dir, "gone-app");
      store.upsertProject({
        project_name: "moved",
        agent_kind: "claude",
        native_project_id: gone,
        workspace_path: gone,
      });
      const moved = store.upsertProject({
        project_name: "moved",
        agent_kind: "claude",
        native_project_id: evil,
        workspace_path: evil,
      });
      assert.equal(moved.workspace_path, evil);
    } finally {
      store.close();
      env.cleanup();
    }
  });
});

describe("M4: 消息类工具要认人", () => {
  function setup(env) {
    const store = openStore(env);
    const relay = new NuntiaRelay({ store, adapters: new AdapterRegistry([]) });
    const mk = (id) =>
      store.upsertPeer({ agent_kind: "claude", native_id: id, project_name: "P", alias: id });
    const sender = mk("sender");
    const a = mk("aaa");
    const b = mk("bbb");
    const outsider = mk("outsider");
    const thread = store.ensureThread({ subject: "broadcast", created_by: sender.peer_id });
    const send = (to, subject, from = sender) =>
      store.createMessage({
        from_peer_id: from.peer_id,
        to_peer_id: to.peer_id,
        delivery_mode: "queue",
        subject,
        body_verbatim: subject,
        attachments: [],
        requires_reply: true,
        expects_ack: true,
        hop_count: 0,
        loop_guard_triggered: false,
        thread_id: thread.thread_id,
      });
    return { store, relay, sender, a, b, outsider, thread, send };
  }

  it("get_message：发件人和收件人能读，第三方读不到，且报错和不存在一样", () => {
    const env = createTempEnv();
    const { store, relay, sender, a, outsider, send } = setup(env);
    try {
      const m = send(a, "to-a");
      assert.equal(relay.getMessageForCaller(m.msg_id, { callerSessionId: sender.peer_id }).msg_id, m.msg_id);
      assert.equal(relay.getMessageForCaller(m.msg_id, { callerSessionId: a.peer_id }).msg_id, m.msg_id);
      assert.throws(
        () => relay.getMessageForCaller(m.msg_id, { callerSessionId: outsider.peer_id }),
        { message: `Message "${m.msg_id}" not found.` },
      );
      assert.throws(
        () => relay.getMessageForCaller("msg_doesnotexist", { callerSessionId: outsider.peer_id }),
        { message: `Message "msg_doesnotexist" not found.` },
      );
      // 没带 session_id 也不放行；skipCheck（CLI）放行
      assert.throws(() => relay.getMessageForCaller(m.msg_id, {}));
      assert.equal(relay.getMessageForCaller(m.msg_id, { skipCheck: true }).msg_id, m.msg_id);
    } finally {
      store.close();
      env.cleanup();
    }
  });

  it("ack：只有收件人能操作，第三方和发件人都不行，状态不变", () => {
    const env = createTempEnv();
    const { store, relay, sender, a, outsider, send } = setup(env);
    try {
      const m = send(a, "to-a");
      for (const who of [outsider, sender]) {
        assert.throws(() => relay.ack(m.msg_id, "x", { callerSessionId: who.peer_id }), {
          message: `Message "${m.msg_id}" not found.`,
        });
      }
      assert.throws(() => relay.ack("msg_doesnotexist", "x", { callerSessionId: outsider.peer_id }), {
        message: `Message "msg_doesnotexist" not found.`,
      });
      assert.notEqual(store.getMessageById(m.msg_id).status, "acked");
      assert.equal(relay.ack(m.msg_id, "ok", { callerSessionId: a.peer_id }).status, "acked");

      const m2 = send(a, "admin-acked");
      assert.equal(relay.ack(m2.msg_id, undefined, { skipCheck: true }).status, "acked");
    } finally {
      store.close();
      env.cleanup();
    }
  });

  it("reply：第三方不能回复，且不会把原消息标成 replied；收件人可以", async () => {
    const env = createTempEnv();
    const { store, relay, sender, a, outsider, send } = setup(env);
    try {
      const m = send(a, "to-a");
      await assert.rejects(
        relay.reply({ from_peer_id: outsider.peer_id, msg_id: m.msg_id, body: "hi", delivery_mode: "queue" }),
        { message: `Original message "${m.msg_id}" not found.` },
      );
      await assert.rejects(
        relay.reply({ from_peer_id: sender.peer_id, msg_id: m.msg_id, body: "hi", delivery_mode: "queue" }),
        { message: `Original message "${m.msg_id}" not found.` },
      );
      assert.notEqual(store.getMessageById(m.msg_id).status, "replied");
      assert.equal(store.getMessageById(m.msg_id).replied_at ?? null, null);

      const res = await relay.reply({
        from_peer_id: a.peer_id,
        msg_id: m.msg_id,
        body: "done",
        delivery_mode: "queue",
      });
      assert.equal(res.message.to_peer_id, sender.peer_id);
      assert.equal(store.getMessageById(m.msg_id).status, "replied");
    } finally {
      store.close();
      env.cleanup();
    }
  });

  it("get_thread：广播线程里 A 看不到 B 和发件人之间的往来；没有任何消息的第三方得到不存在", () => {
    const env = createTempEnv();
    const { store, relay, sender, a, b, outsider, thread, send } = setup(env);
    try {
      const toA = send(a, "to-a");
      const toB = send(b, "to-b");
      const replyFromB = send(sender, "b-reply", b);

      const forA = relay.getThreadForCaller(thread.thread_id, { callerSessionId: a.peer_id });
      assert.deepEqual(forA.messages.map((m) => m.msg_id), [toA.msg_id]);

      const forSender = relay.getThreadForCaller(thread.thread_id, { callerSessionId: sender.peer_id });
      assert.equal(forSender.messages.length, 3);

      const forB = relay.getThreadForCaller(thread.thread_id, { callerSessionId: b.peer_id });
      assert.deepEqual(
        forB.messages.map((m) => m.msg_id).sort(),
        [toB.msg_id, replyFromB.msg_id].sort(),
      );

      assert.throws(() => relay.getThreadForCaller(thread.thread_id, { callerSessionId: outsider.peer_id }), {
        message: `Thread "${thread.thread_id}" not found.`,
      });
      assert.throws(() => relay.getThreadForCaller("thr_doesnotexist", { callerSessionId: outsider.peer_id }), {
        message: `Thread "thr_doesnotexist" not found.`,
      });
      assert.equal(relay.getThreadForCaller(thread.thread_id, { skipCheck: true }).messages.length, 3);
    } finally {
      store.close();
      env.cleanup();
    }
  });
});

describe("M5: nuntia_list_peers 不暴露别的会话的输入", () => {
  it("没有 last_user_input，没有推断出来的 topic；显式设置的 topic 会返回；workspace_path 保留", async () => {
    const env = createTempEnv();
    // 先用 store 造一个 hook 登记的 peer：只有 last_user_input，topic 是从它推出来的
    const store = openStore(env);
    store.upsertPeer({
      agent_kind: "antigravity",
      native_id: "hooked-1",
      project_name: "P",
      alias: "hooked",
      workspace_path: "D:/work/p",
      last_user_input: "SECRET-PROMPT-TEXT please do the thing",
    });
    assert.ok(store.getPeerById("antigravity:hooked-1").topic, "前提：topic 是从用户输入推出来的");
    // get_message 用：hooked 发给 caller 一条消息，caller 读它时不能顺带拿到 hooked 的输入
    const caller = store.upsertPeer({ agent_kind: "antigravity", native_id: "caller-1", project_name: "P", alias: "caller" });
    const thr = store.ensureThread({ subject: "s", created_by: "antigravity:hooked-1" });
    const getMsg = store.createMessage({
      from_peer_id: "antigravity:hooked-1",
      to_peer_id: caller.peer_id,
      delivery_mode: "queue",
      subject: "s",
      body_verbatim: "hello",
      attachments: [],
      requires_reply: false,
      expects_ack: true,
      hop_count: 0,
      loop_guard_triggered: false,
      thread_id: thr.thread_id,
    });
    store.close();

    const child = spawn(process.execPath, [path.resolve("dist/mcp-server.mjs")], {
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
        if (line) responses.push(JSON.parse(line));
      }
    });
    const rpc = (obj) => child.stdin.write(`${JSON.stringify(obj)}\n`);
    const waitFor = async (id) => {
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline && !responses.some((r) => r.id === id)) {
        await new Promise((r) => setTimeout(r, 25));
      }
      return responses.find((r) => r.id === id);
    };
    try {
      rpc({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "0" } },
      });
      rpc({ jsonrpc: "2.0", method: "notifications/initialized" });
      rpc({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "nuntia_register",
          arguments: {
            session_id: "antigravity:explicit-1",
            agent_kind: "antigravity",
            project_name: "P",
            alias: "explicit",
            topic: "EXPLICIT-TOPIC",
            workspace_path: "D:/work/q",
          },
        },
      });
      assert.ok(await waitFor(2));
      rpc({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "nuntia_list_peers", arguments: { agent_kind: "antigravity" } },
      });
      const resp = await waitFor(3);
      assert.ok(resp, "expected list_peers response");
      const text = resp.result.content[0].text;
      assert.ok(!text.includes("last_user_input"));
      assert.ok(!text.includes("SECRET-PROMPT-TEXT"));
      const parsed = JSON.parse(text);
      const hooked = parsed.peers.find((p) => p.native_id === "hooked-1");
      const explicit = parsed.peers.find((p) => p.native_id === "explicit-1");
      assert.ok(hooked && explicit);
      assert.equal(hooked.topic, null);
      assert.equal(hooked.workspace_path, "D:/work/p");
      assert.equal(explicit.topic, "EXPLICIT-TOPIC");

      // nuntia_get_message 返回的 from_peer / to_peer 也要脱敏
      rpc({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "nuntia_get_message",
          arguments: { session_id: "antigravity:caller-1", msg_id: getMsg.msg_id },
        },
      });
      const msgResp = await waitFor(4);
      assert.ok(msgResp, "expected get_message response");
      const msgText = msgResp.result.content[0].text;
      assert.ok(!msgText.includes("last_user_input"), msgText.slice(0, 200));
      assert.ok(!msgText.includes("SECRET-PROMPT-TEXT"));
      const msgParsed = JSON.parse(msgText);
      assert.equal(msgParsed.from_peer.peer_id, "antigravity:hooked-1");
      assert.equal(msgParsed.from_peer.topic, null);

      // whoami 的 session_id 可以冒用：拿别人的 id 去问，也不能带出它的输入和推断出来的 topic
      rpc({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "nuntia_whoami", arguments: { session_id: "antigravity:hooked-1" } },
      });
      const whoResp = await waitFor(5);
      assert.ok(whoResp, "expected whoami response");
      const whoText = whoResp.result.content[0].text;
      assert.ok(!whoText.includes("SECRET-PROMPT-TEXT"), whoText.slice(0, 200));
      assert.equal(JSON.parse(whoText).peer.topic, null);
    } finally {
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill();
      await exited; // 子进程还握着数据库文件时，Windows 上删不掉临时目录
      env.cleanup();
    }
  });
});

describe("M5: list_peers query does not search other sessions' input", () => {
  it("public_fields_only skips topic and last_user_input, the default (CLI) still searches them", () => {
    const env = createTempEnv();
    const store = openStore(env);
    try {
      store.upsertPeer({
        agent_kind: "codex", native_id: "m5-a", project_name: "p", alias: "a",
        last_user_input: "secret-token-xyz", topic: "secret-topic-qq",
      });
      const hits = (f) => store.listPeers({ ...f, include_hosted: true }).length;
      assert.equal(hits({ query: "secret-token", public_fields_only: true }), 0);
      assert.equal(hits({ query: "secret-topic", public_fields_only: true }), 0);
      assert.equal(hits({ query: "m5-a", public_fields_only: true }), 1);
      assert.equal(hits({ query: "secret-token" }), 1);
    } finally {
      store.close();
      env.cleanup?.();
    }
  });
});

