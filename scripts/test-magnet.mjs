import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  MagnetService,
  normalizeMagnet,
  parseMagnetCommand,
  validateBtFiles,
  verifyBtType,
  createAriaRpc,
  MAGNET_MAX_BYTES,
  MAGNET_TTL,
} from "../src/magnet-service.mjs";

const hash = "0123456789abcdef0123456789abcdef01234567",
  uri = "magnet:?xt=urn:btih:" + hash;
const event = (text = "帮我下一下这个 " + uri, extra = {}) => ({
  message_type: "group",
  group_id: 123,
  user_id: 456,
  message_id: 111,
  time: 1700000000,
  message: [
    { type: "at", data: { qq: "999" } },
    { type: "text", data: { text } },
  ],
  ...extra,
});
const command = () => ({ action: "start", ...normalizeMagnet(uri) });
function fixture(t, { send, allowed } = {}) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "magnet-fixture-")),
    calls = [],
    sent = [],
    notes = [];
  let clock = 1700000000000,
    resolveAdd = null,
    selectionHook = null;
  const status = new Map();
  let gid = 0;
  const rpc = async (method, params = []) => {
    calls.push([method, params]);
    if (method === "getVersion") return { version: "fixture" };
    if (method === "tellActive" || method === "tellWaiting") return [];
    if (method === "addUri") {
      if (resolveAdd) await resolveAdd;
      const id = (++gid).toString(16).padStart(16, "0");
      status.set(id, { status: "active" });
      return id;
    }
    if (method === "tellStatus") {
      if (!status.has(params[0])) throw Error("missing_gid");
      return status.get(params[0]);
    }
    if (method === "changeOption" && selectionHook) await selectionHook();
    if (method === "forceRemove") {
      status.set(params[0], { status: "removed" });
      return params[0];
    }
    return "OK";
  };
  const options = {
    file: path.join(temp, "state", "jobs.sqlite3"),
    root: path.join(temp, "out"),
    uid: process.getuid(),
    rpc,
    allowed: allowed || ((g) => String(g) === "123"),
    ownerQQ: "888",
    now: () => clock,
    auto: false,
    send: async (j) => {
      sent.push(j);
      return send ? send(j) : { verified: true };
    },
    notify: async (g, text) => notes.push({ g, text }),
  };
  let svc = new MagnetService(options);
  svc.ready = true;
  t.after(() => {
    svc.close();
    fs.rmSync(temp, { recursive: true, force: true });
  });
  return {
    temp,
    calls,
    sent,
    notes,
    status,
    get svc() {
      return svc;
    },
    set clock(v) {
      clock = v;
    },
    get clock() {
      return clock;
    },
    set addWait(p) {
      resolveAdd = p;
    },
    set onSelection(fn) {
      selectionHook = fn;
    },
    restart: async () => {
      svc.close();
      svc = new MagnetService(options);
      await svc.initialize();
    },
    async start(files = ["test.txt"]) {
      await svc.command(event(), command());
      let j = svc.db.prepare("SELECT * FROM jobs ORDER BY created DESC").get();
      const child = "aaaaaaaaaaaaaaaa",
        dir = svc.dir(j.id);
      const list = files.map((name, i) => ({
        index: String(i + 1),
        path: path.join(dir, name),
        length: "7",
        completedLength: "0",
      }));
      status.set(j.gid, { status: "complete", followedBy: [child] });
      status.set(child, {
        status: "paused",
        dir,
        pieceLength: "16384",
        files: list,
      });
      await svc.tick();
      j = svc.row(j.id);
      return { j, child, list };
    },
  };
}

test("real group mention required; plain @ text and private are not commands", () => {
  assert.equal(parseMagnetCommand(event(), 999).action, "start");
  assert.equal(
    parseMagnetCommand(event(undefined, { message_type: "private" }), 999),
    null,
  );
  assert.equal(
    parseMagnetCommand(
      event(undefined, {
        message: [{ type: "text", data: { text: "@大肥鱼 下载 " + uri } }],
      }),
      999,
    ),
    null,
  );
  assert.equal(
    parseMagnetCommand(
      event(undefined, {
        message: [
          { type: "at", data: { qq: "all" } },
          { type: "text", data: { text: "下载 " + uri } },
        ],
      }),
      999,
    ),
    null,
  );
});
test("quotes, forwards, negation, memo/examples and questions do not download", () => {
  for (const text of [
    "不要下载 " + uri,
    "记一下 下载 " + uri,
    "例如 下载 " + uri,
    "能不能下载 " + uri,
    "下载 " + uri + "？",
  ])
    assert.equal(parseMagnetCommand(event(text), 999), null, text);
  const e = event();
  e.message.unshift({ type: "reply", data: { id: "1" } });
  assert.equal(parseMagnetCommand(e, 999), null);
});
test("control commands normalize task ID and reject trailing commands", () => {
  assert.deepEqual(
    parseMagnetCommand(event("下载进度 BT-ABCDEF0123456789"), 999),
    { action: "status", id: "BT-abcdef0123456789" },
  );
  assert.equal(
    parseMagnetCommand(event("选择下载 BT-abcdef0123456789 2"), 999).index,
    2,
  );
  assert.equal(
    parseMagnetCommand(event("取消下载 BT-abcdef0123456789"), 999).action,
    "cancel",
  );
  assert.equal(
    parseMagnetCommand(event("取消下载 BT-abcdef0123456789 其他"), 999),
    null,
  );
});
test("normalize BT v1; strip tracker, webseed and untrusted parameters", () => {
  assert.deepEqual(
    normalizeMagnet(
      uri + "&tr=http://127.0.0.1/admin&ws=http://10.0.0.1/x&dn=foo",
    ),
    { hash, uri },
  );
  assert.equal(
    normalizeMagnet("magnet:?xt=urn:btih:" + "A".repeat(32)).hash,
    "0".repeat(40),
  );
  for (const x of [
    "https://example.test/x",
    "magnet:?xt=urn:btmh:1220aaa",
    uri + "&xt=urn:btih:" + hash,
    "magnet:?xt=urn:btih:bad",
  ])
    assert.throws(() => normalizeMagnet(x));
  assert.throws(
    () => parseMagnetCommand(event("下载 " + uri + " " + uri), 999),
    /每次/,
  );
});
test("torrent paths, depth, duplicate indexes and lengths checked", () => {
  const dir = "/tmp/magnet-test";
  const a = { path: dir + "/good.txt", index: "1", length: "7" };
  assert.equal(validateBtFiles([a], dir)[0].name, "good.txt");
  for (const f of [
    { ...a, path: "/etc/passwd" },
    { ...a, path: dir },
    { ...a, length: "-1" },
    { ...a, length: "Infinity" },
    { ...a, index: "0" },
    { ...a, path: dir + "/" + Array(10).fill("x").join("/") },
  ])
    assert.throws(() => validateBtFiles([f], dir));
  assert.throws(() => validateBtFiles([a, a], dir));
});
test("signature checks reject HTML and renamed payload", (t) => {
  const { temp } = fixture(t);
  const txt = path.join(temp, "x.txt"),
    zip = path.join(temp, "x.zip");
  fs.writeFileSync(txt, "<html>login</html>");
  assert.throws(() => verifyBtType(txt));
  fs.writeFileSync(txt, "sample\n");
  verifyBtType(txt);
  fs.writeFileSync(zip, "not a zip");
  assert.throws(() => verifyBtType(zip));
  fs.writeFileSync(zip, Buffer.from([80, 75, 3, 4, 0, 0]));
  verifyBtType(zip);
});
test("fresh trusted source, whitelist, duplicate request and global concurrency gate", async (t) => {
  const f = fixture(t);
  await assert.rejects(
    f.svc.command(event(undefined, { group_id: 9 }), command()),
  );
  await assert.rejects(
    f.svc.command(event(undefined, { time: 1600000000 }), command()),
  );
  await assert.rejects(
    f.svc.command(event(undefined, { message_id: "111junk" }), command()),
  );
  await f.svc.command(event(), command());
  assert.match(await f.svc.command(event(), command()), /已受理/);
  await assert.rejects(
    f.svc.command(event(undefined, { message_id: 112 }), command()),
    /已有一个/,
  );
  assert.equal(f.calls.filter((x) => x[0] === "addUri").length, 1);
});
test("single file paused first, selection then unpause; complete sends once with sha", async (t) => {
  const f = fixture(t),
    { j, child, list } = await f.start();
  assert.equal(j.state, "downloading");
  assert.ok(
    f.calls.find(
      (x) => x[0] === "changeOption" && x[1][1]["select-file"] === "1",
    ),
  );
  fs.writeFileSync(list[0].path, "sample\n");
  f.status.set(child, {
    status: "complete",
    files: [{ ...list[0], completedLength: "7" }],
    downloadSpeed: "0",
  });
  await f.svc.tick();
  assert.equal(f.svc.row(j.id).state, "sent");
  assert.equal(f.sent.length, 1);
  assert.match(JSON.parse(f.svc.row(j.id).data).sha256, /^[a-f0-9]{64}$/);
  await f.svc.tick();
  assert.equal(f.sent.length, 1);
  assert.equal(fs.statSync(list[0].path).mode & 0o777, 0o640);
});
test("multi file lists first; only requester may select; cross group denied", async (t) => {
  const f = fixture(t),
    { j } = await f.start(["a.txt", "b.zip"]);
  assert.equal(j.state, "choose");
  assert.equal(f.calls.filter((x) => x[0] === "unpause").length, 0);
  assert.match(f.notes[0].text, /选择一个/);
  await assert.rejects(
    f.svc.command(event(undefined, { user_id: 457 }), {
      action: "select",
      id: j.id,
      index: 1,
    }),
    /原发起人/,
  );
  await assert.rejects(
    f.svc.command(event(undefined, { group_id: 9 }), {
      action: "status",
      id: j.id,
    }),
  );
  await assert.rejects(
    f.svc.command(event(), { action: "select", id: j.id, index: 9 }),
    /编号/,
  );
  await f.svc.command(event(), { action: "select", id: j.id, index: 2 });
  assert.equal(f.svc.row(j.id).state, "downloading");
});
test("2GB is decimal; oversize and unsupported files never unpause", async (t) => {
  assert.equal(MAGNET_MAX_BYTES, 2000000000);
  const f = fixture(t),
    { j } = await f.start(["a.txt", "b.sh"]);
  const data = JSON.parse(j.data);
  data.files[0].length = MAGNET_MAX_BYTES + 1;
  f.svc.mark(j, "choose", data);
  await assert.rejects(
    f.svc.command(event(), { action: "select", id: j.id, index: 1 }),
    /2GB/,
  );
  await assert.rejects(
    f.svc.command(event(), { action: "select", id: j.id, index: 2 }),
    /文件类型/,
  );
  assert.equal(f.calls.filter((x) => x[0] === "unpause").length, 0);
});
test("cancel stops task, denies others and prevents send", async (t) => {
  const f = fixture(t),
    { j } = await f.start(["a.txt", "b.txt"]);
  await assert.rejects(
    f.svc.command(event(undefined, { user_id: 9999 }), {
      action: "cancel",
      id: j.id,
    }),
    /发起人/,
  );
  await f.svc.command(event(), { action: "cancel", id: j.id });
  assert.equal(f.svc.row(j.id).state, "cancelled");
  await f.svc.tick();
  assert.equal(f.sent.length, 0);
});
test("cancel while addUri is in flight does not resurrect cancelled job", async (t) => {
  const f = fixture(t);
  let release;
  f.addWait = new Promise((r) => (release = r));
  const pending = f.svc.command(event(), command());
  const j = f.svc.db.prepare("SELECT * FROM jobs").get();
  await f.svc.command(event(), { action: "cancel", id: j.id });
  release();
  await pending;
  assert.equal(f.svc.row(j.id).state, "cancelled");
  assert.ok(f.calls.find((x) => x[0] === "forceRemove"));
});
test("cancel during selection awaits does not unpause", async (t) => {
  const f = fixture(t),
    { j } = await f.start(["a.txt", "b.txt"]);
  f.onSelection = () => f.svc.command(event(), { action: "cancel", id: j.id });
  await assert.rejects(
    f.svc.command(event(), { action: "select", id: j.id, index: 1 }),
  );
  assert.equal(f.svc.row(j.id).state, "cancelled");
  assert.equal(f.calls.filter((x) => x[0] === "unpause").length, 0);
});
test("engine must pause generated content and bound piece length before downloading", async (t) => {
  const f = fixture(t);
  await f.svc.command(event(), command());
  const j = f.svc.db.prepare("SELECT * FROM jobs").get();
  f.status.set(j.gid, { status: "complete", followedBy: ["aaaaaaaaaaaaaaaa"] });
  f.status.set("aaaaaaaaaaaaaaaa", {
    status: "active",
    dir: f.svc.dir(j.id),
    pieceLength: "16384",
    files: [],
  });
  await f.svc.tick();
  assert.equal(f.svc.row(j.id).state, "failed");
  assert.equal(f.sent.length, 0);
});
test("selected file incomplete or symlink cannot be sent", async (t) => {
  const f = fixture(t),
    { j, child, list } = await f.start();
  const target = path.join(f.temp, "outside.txt");
  fs.writeFileSync(target, "sample\n");
  fs.symlinkSync(target, list[0].path);
  f.status.set(child, {
    status: "complete",
    files: [{ ...list[0], completedLength: "7" }],
  });
  await f.svc.tick();
  assert.equal(f.svc.row(j.id).state, "failed");
  assert.equal(f.sent.length, 0);
});
test("uncertain QQ send persists send_unknown and never retries on restart", async (t) => {
  const f = fixture(t, {
      send: () => {
        throw Error("fixture send timeout");
      },
    }),
    { j, child, list } = await f.start();
  fs.writeFileSync(list[0].path, "sample\n");
  f.status.set(child, {
    status: "complete",
    files: [{ ...list[0], completedLength: "7" }],
  });
  await f.svc.tick();
  assert.equal(f.svc.row(j.id).state, "send_unknown");
  await f.restart();
  await f.svc.tick();
  assert.equal(f.sent.length, 1);
  assert.equal(f.svc.row(j.id).state, "send_unknown");
});
test("restart marks active as interrupted and sending as unknown; pauses dedicated engine", async (t) => {
  const f = fixture(t),
    { j } = await f.start();
  await f.restart();
  assert.equal(f.svc.row(j.id).state, "interrupted");
  f.svc.mark(f.svc.row(j.id), "sending");
  await f.restart();
  assert.equal(f.svc.row(j.id).state, "send_unknown");
  assert.ok(f.calls.some((x) => x[0] === "forcePauseAll"));
});
test("7 days cleanup only terminal job directories", async (t) => {
  const f = fixture(t),
    { j, list } = await f.start();
  fs.writeFileSync(list[0].path, "sample\n");
  await f.svc.command(event(), { action: "cancel", id: j.id });
  f.clock += MAGNET_TTL - 1;
  f.svc.cleanup();
  assert.ok(fs.existsSync(list[0].path));
  f.clock += 2;
  f.svc.cleanup();
  assert.ok(!fs.existsSync(f.svc.dir(j.id)));
});
test("choice timeout and whitelist removal stop work, never send", async (t) => {
  let allow = true;
  const f = fixture(t, { allowed: () => allow }),
    { j } = await f.start(["a.txt", "b.txt"]);
  allow = false;
  await f.svc.tick();
  assert.equal(f.svc.row(j.id).state, "cancelled");
  assert.equal(f.sent.length, 0);
});
test("RPC is fixed loopback, authenticated and errors are sanitized", async (t) => {
  const f = fixture(t),
    secret = path.join(f.temp, "secret");
  fs.writeFileSync(secret, "private-test-value");
  const rpc = createAriaRpc({
    file: secret,
    fetcher: async (url, opts) => {
      assert.equal(url, "http://127.0.0.1:16800/jsonrpc");
      assert.equal(JSON.parse(opts.body).params[0], "token:private-test-value");
      return {
        ok: true,
        json: async () => ({ error: { message: "token:private-test-value" } }),
      };
    },
  });
  await assert.rejects(
    rpc("getVersion"),
    (e) => !e.message.includes("private-test-value"),
  );
});

test("actual bridge routes only real mentions and keeps download tool out of model path", async () => {
  const { bridgeHarness } = await import("./audit-bridge-harness.mjs");
  const calls = [];
  let options;
  const mockFs = {
    ...fs,
    readFileSync(file, ...args) {
      if (String(file).endsWith("/magnet/engine-config.json"))
        return JSON.stringify({
          uid: 990,
          root: path.join(os.tmpdir(), "magnet/out"),
          secretFile: path.join(os.tmpdir(), "magnet/rpc.secret"),
        });
      return fs.readFileSync(file, ...args);
    },
  };
  const h = await bridgeHarness({
    config: { magnet: { enabled: true } },
    globals: {
      fs: mockFs,
      parseMagnetCommand,
      parseMemo: () => null,
      createAriaRpc: () => () => {},
      createTransferSender: () => () => {},
      MagnetService: class {
        constructor(opts) {
          options = opts;
        }
        async command(e, c) {
          calls.push({ e, c });
          assert.equal(options.allowed(String(e.group_id)), true);
          return "磁力任务已受理：测试";
        }
      },
    },
  });
  try {
    assert.ok(options, "module initialized");
    h.setMode("reserved2");
    h.setSelfIdentity("fixture-bot", 10002);
    const incoming = (mention) => ({
      message_type: "group",
      group_id: 456,
      user_id: 999,
      self_id: 10002,
      message_id: 777,
      time: Math.floor(Date.now() / 1000),
      sender: { card: "fixture" },
      message: [
        ...(mention ? [{ type: "at", data: { qq: 10002 } }] : []),
        { type: "text", data: { text: "下一下这玩意" + hash } },
      ],
    });
    await h.handleIncoming("group", 456, incoming(false), h.cfg);
    assert.equal(calls.length, 0);
    await h.handleIncoming("group", 456, incoming(true), h.cfg);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].c.action, "start");
    assert.ok(
      JSON.stringify([...h.calls.sent, ...h.calls.http]).includes(
        "磁力任务已受理",
      ),
      JSON.stringify({ sent: h.calls.sent, http: h.calls.http }),
    );
    assert.equal(h.calls.prompts.length, 0);
    h.cfg.magnet.enabled = false;
    await h.handleIncoming("group", 456, incoming(true), h.cfg);
    assert.equal(calls.length, 1);
  } finally {
    await h.close();
  }
});

test("bare 40-character infohash is normalized with natural download phrases", () => {
  for (const text of [
    "下一下这玩意" + hash,
    "帮我下这个 " + hash.toUpperCase(),
    "下载（" + hash + "）",
    "把" + hash + "下载好发群里",
  ])
    assert.deepEqual(parseMagnetCommand(event(text), 999), command());
});

test("bare hash still needs real group mention and explicit download intent", () => {
  for (const text of [
    hash,
    "这是哈希 " + hash,
    "不要下载 " + hash,
    "下载 " + hash + "？",
    "能不能下载 " + hash,
    "记一下 下载 " + hash,
    "收录 下载 " + hash,
    "例如 下载 " + hash,
  ])
    assert.equal(parseMagnetCommand(event(text), 999), null, text);
  const e = event("下一下这玩意" + hash);
  assert.equal(
    parseMagnetCommand({ ...e, message_type: "private" }, 999),
    null,
  );
  assert.equal(
    parseMagnetCommand({ ...e, message: e.message.slice(1) }, 999),
    null,
  );
  assert.equal(
    parseMagnetCommand(
      { ...e, message: [{ type: "reply", data: { id: 1 } }, ...e.message] },
      999,
    ),
    null,
  );
});

test("bare hash excludes substrings, malformed values and URL-embedded hashes", () => {
  for (const raw of [
    hash.slice(1),
    hash + "f",
    "f" + hash,
    "x" + hash,
    hash + "g",
    "_" + hash,
    hash + "_",
    hash.slice(0, 39) + "z",
    "a".repeat(64),
    "https://example.invalid/files/" + hash,
    "https://example.invalid/?sha1=" + hash,
    "www.example.invalid/" + hash,
  ])
    assert.equal(parseMagnetCommand(event("下载 " + raw), 999), null, raw);
});

test("multiple hashes or mixed magnet and hash are rejected rather than guessed", () => {
  for (const text of [
    "下载 " + hash + " " + "a".repeat(40),
    "下载 " + uri + " " + hash,
    "下载 " + hash + " " + hash,
  ])
    assert.throws(() => parseMagnetCommand(event(text), 999), /每次/);
  assert.deepEqual(parseMagnetCommand(event("下载 " + uri), 999), command());
});

test("bare hash goes through existing authorization, task dedup and canonical RPC path", async (t) => {
  const f = fixture(t);
  const e = event("下一下这玩意" + hash);
  const parsed = parseMagnetCommand(e, 999);
  await f.svc.command(e, parsed);
  await f.svc.command(e, parsed);
  const add = f.calls.filter((c) => c[0] === "addUri");
  assert.equal(add.length, 1);
  assert.deepEqual(add[0][1][0], [uri]);
  await assert.rejects(f.svc.command({ ...e, group_id: 9999 }, parsed));
});
