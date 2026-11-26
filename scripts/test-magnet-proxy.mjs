import { parseTorrent } from "../src/magnet-metadata.mjs";
import {
  TRUSTED_BT_TRACKERS,
  withTrustedTrackers,
} from "../src/magnet-trackers.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { MagnetService, normalizeMagnet } from "../src/magnet-service.mjs";
import { createQbitProxy, prepareProxyHosts } from "../src/magnet-proxy.mjs";
const hash = "0123456789abcdef0123456789abcdef01234567";
const evt = (time) => ({
  group_id: 123,
  user_id: 456,
  message_id: 111,
  time: Math.floor(time / 1000),
});
function manager(t) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "magnet-proxy-manager-"));
  let clock = 1700000000000,
    allow = true,
    startHook = null,
    removeError = false;
  const direct = new Map(),
    proxied = new Map(),
    calls = [],
    sent = [],
    notes = [];
  const proxy = {
    uid: process.getuid(),
    async reset() {
      calls.push("proxy-stop");
    },
    async start(j, o) {
      calls.push("proxy-start");
      if (startHook) await startHook(j, o);
    },
    async rpc(j, m, p) {
      calls.push("proxy-" + m);
      if (m === "tellStatus") return proxied.get(p[0]) || { status: "active" };
      return "OK";
    },
  };
  const rpc = async (m, p = []) => {
    calls.push("direct-" + m);
    if (m === "addUri") {
      direct.set("1111111111111111", { status: "active" });
      return "1111111111111111";
    }
    if (m === "tellStatus") return direct.get(p[0]) || { status: "removed" };
    if (m === "tellActive" || m === "tellWaiting")
      return [...direct]
        .filter(([, s]) => ["active", "paused"].includes(s.status))
        .map(([gid]) => ({ gid }));
    if (m === "forceRemove") {
      if (removeError) throw Error("fixture-stop-failed");
      direct.set(p[0], { status: "removed" });
    }
    return "OK";
  };
  const opts = {
    file: path.join(temp, "state/jobs.sqlite3"),
    root: path.join(temp, "out"),
    uid: process.getuid(),
    rpc,
    proxy,
    auto: false,
    now: () => clock,
    ownerQQ: "888",
    allowed: () => allow,
    send: async (j) => {
      calls.push("send");
      sent.push(j);
      return { verified: true };
    },
    notify: async (g, text) => notes.push(text),
  };
  let svc = new MagnetService(opts);
  svc.ready = true;
  t.after(() => {
    svc.close();
    fs.rmSync(temp, { recursive: true, force: true });
  });
  return {
    calls,
    sent,
    notes,
    direct,
    proxied,
    proxy,
    get svc() {
      return svc;
    },
    get now() {
      return clock;
    },
    set now(v) {
      clock = v;
    },
    set allow(v) {
      allow = v;
    },
    set startHook(v) {
      startHook = v;
    },
    set removeError(v) {
      removeError = v;
    },
    async start() {
      await svc.command(evt(clock), {
        action: "start",
        ...normalizeMagnet("magnet:?xt=urn:btih:" + hash),
      });
      return svc.db.prepare("select * from jobs").get();
    },
    async fallback(j) {
      clock += 300001;
      await svc.tick();
      return svc.row(j.id);
    },
    async content(j, proxyMode = false, names = ["test.txt"]) {
      const child = "aaaaaaaaaaaaaaaa",
        dir = svc.workDir(j);
      const files = names.map((n, i) => ({
        index: String(i + 1),
        path: path.join(dir, n),
        length: "7",
        completedLength: "0",
      }));
      const map = proxyMode ? proxied : direct;
      map.set(j.gid, { status: "complete", followedBy: [child] });
      map.set(child, { status: "paused", dir, pieceLength: "16384", files });
      await svc.tick();
      return { j: svc.row(j.id), child, files, map };
    },
    async restart() {
      svc.close();
      svc = new MagnetService(opts);
      await svc.initialize();
    },
  };
}

test("metadata timeout pauses/removes direct work before one proxy attempt", async (t) => {
  const f = manager(t),
    j = await f.start(),
    next = await f.fallback(j);
  const d = JSON.parse(next.data);
  assert.equal(next.state, "metadata");
  assert.equal(d.backend, "proxy");
  assert.equal(d.proxyAttempt, 1);
  assert.equal(d.metadataStarted, f.now);
  assert.ok(
    f.calls.indexOf("direct-forceRemove") < f.calls.indexOf("proxy-start"),
  );
  assert.match(f.notes[0], /重试一次/);
  assert.match(
    await f.svc.command(evt(f.now), { action: "status", id: j.id }),
    /临时代理重试/,
  );
});
test("proxy metadata timeout stops and never retries a second time", async (t) => {
  const f = manager(t),
    j = await f.start();
  await f.fallback(j);
  f.now += 300001;
  await f.svc.tick();
  await f.svc.tick();
  assert.equal(f.svc.row(j.id).state, "failed");
  assert.equal(f.calls.filter((x) => x === "proxy-start").length, 1);
  assert.ok(f.calls.includes("proxy-stop"));
  assert.equal(f.sent.length, 0);
});
test("idle timeout preserves exact file selection and sends once after proxy completes", async (t) => {
  const f = manager(t),
    j = await f.start(),
    c = await f.content(j, false, ["a.txt", "b.txt"]);
  await f.svc.command(evt(f.now), { action: "select", id: j.id, index: 2 });
  f.now += 60001;
  await f.svc.tick();
  let next = f.svc.row(j.id);
  assert.equal(JSON.parse(next.data).retrySelection.relative, "b.txt");
  const p = await f.content(next, true, ["a.txt", "b.txt"]);
  assert.equal(p.j.state, "downloading");
  assert.equal(JSON.parse(p.j.data).selected.index, 2);
  fs.writeFileSync(p.files[1].path, "sample\n");
  p.map.set(p.child, {
    status: "complete",
    files: p.files.map((x, i) => ({
      ...x,
      completedLength: i === 1 ? "7" : "0",
    })),
  });
  await f.svc.tick();
  assert.equal(f.svc.row(j.id).state, "sent");
  assert.equal(f.sent.length, 1);
  assert.ok(f.calls.indexOf("proxy-stop") < f.calls.indexOf("send"));
  await f.svc.tick();
  assert.equal(f.sent.length, 1);
});
test("proxy cannot change previous selection or automatically download another file", async (t) => {
  const f = manager(t),
    j = await f.start();
  await f.content(j);
  f.now += 60001;
  await f.svc.tick();
  const next = f.svc.row(j.id);
  await f.content(next, true, ["different.txt"]);
  assert.equal(f.svc.row(j.id).state, "failed");
  assert.equal(f.calls.filter((x) => x === "proxy-unpause").length, 0);
});
test("choice timeout is not a network retry; explicit errors do not switch engine", async (t) => {
  const f = manager(t),
    j = await f.start();
  await f.content(j, false, ["a.txt", "b.txt"]);
  f.now += 600001;
  await f.svc.tick();
  assert.equal(f.svc.row(j.id).state, "cancelled");
  assert.ok(!f.calls.includes("proxy-start"));
});
test("direct completion at deadline is delivered without unnecessary retry", async (t) => {
  const f = manager(t),
    j = await f.start(),
    c = await f.content(j);
  fs.writeFileSync(c.files[0].path, "sample\n");
  c.map.set(c.child, {
    status: "complete",
    files: [{ ...c.files[0], completedLength: "7" }],
  });
  f.now += 3600001;
  await f.svc.tick();
  assert.equal(f.svc.row(j.id).state, "sent");
  assert.ok(!f.calls.includes("proxy-start"));
});
test("cancel during proxy startup stays cancelled and never sends", async (t) => {
  const f = manager(t),
    j = await f.start();
  let release;
  const barrier = new Promise((r) => (release = r));
  let entered;
  const started = new Promise((r) => (entered = r));
  f.startHook = async () => {
    entered();
    await barrier;
  };
  f.now += 300001;
  const tick = f.svc.tick();
  await started;
  await f.svc.command(evt(f.now), { action: "cancel", id: j.id });
  release();
  await tick;
  assert.equal(f.svc.row(j.id).state, "cancelled");
  assert.equal(f.sent.length, 0);
  assert.ok(f.calls.includes("proxy-stop"));
});
test("unconfirmed direct stop prevents parallel proxy start", async (t) => {
  const f = manager(t),
    j = await f.start();
  f.removeError = true;
  await f.fallback(j);
  assert.equal(f.svc.row(j.id).state, "failed");
  assert.ok(!f.calls.includes("proxy-start"));
});
test("cache cap prevents reserving a second engine payload", async (t) => {
  const f = manager(t),
    j = await f.start();
  f.svc.usage = () => 11000000000;
  await f.fallback(j);
  assert.equal(f.svc.row(j.id).state, "failed");
  assert.ok(!f.calls.includes("proxy-start"));
});
test("restart stops proxy and interrupts its task, without another attempt", async (t) => {
  const f = manager(t),
    j = await f.start();
  await f.fallback(j);
  await f.restart();
  assert.equal(f.svc.row(j.id).state, "interrupted");
  assert.equal(JSON.parse(f.svc.row(j.id).data).proxyAttempt, 1);
  assert.ok(f.calls.includes("proxy-stop"));
});
test("proxy idle timeout stops after one retry", async (t) => {
  const f = manager(t),
    j = await f.start();
  await f.fallback(j);
  await f.content(f.svc.row(j.id), true);
  f.now += 60001;
  await f.svc.tick();
  assert.equal(f.svc.row(j.id).state, "failed");
  assert.equal(f.calls.filter((x) => x === "proxy-start").length, 1);
});

function adapter(t, { badPrefs = false, badAdd = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "magnet-proxy-adapter-")),
    j = {
      id: "BT-1111111111111111",
      gid: "1111111111111111",
      hash,
      data: "{}",
    };
  fs.mkdirSync(path.join(root, j.id, "proxy"), { recursive: true });
  const credentialFile = path.join(root, "credentials");
  fs.writeFileSync(
    credentialFile,
    JSON.stringify({ username: "fixture", password: "private-fixture-secret" }),
  );
  const calls = [];
  let exportBytes = null;
  let prefs = {},
    state = "pausedDL";
  const files = [
    { name: "a.txt", size: 7, progress: 0, priority: 1 },
    { name: "b.txt", size: 7, progress: 0, priority: 1 },
  ];
  let complete = false;
  const fetcher = async (url, opts = {}) => {
    assert.ok(url.startsWith("http://127.0.0.1:16810/api/v2/"));
    assert.equal(opts.redirect, "error");
    const endpoint = url.split("/api/v2/")[1],
      body =
        opts.body instanceof FormData
          ? Object.fromEntries(opts.body.entries())
          : Object.fromEntries(new URLSearchParams(opts.body));
    calls.push({ endpoint, body });
    let value = "",
      ok = true;
    if (endpoint === "auth/login") {
      assert.equal(body.password, "private-fixture-secret");
      value = "Ok.";
    } else if (endpoint === "app/setPreferences") prefs = JSON.parse(body.json);
    else if (endpoint === "app/preferences")
      value = badPrefs ? { ...prefs, proxy_type: "None" } : prefs;
    else if (endpoint === "torrents/info") value = [];
    else if (endpoint.startsWith("torrents/info?"))
      value = [
        {
          hash: j.hash,
          save_path: path.join(root, j.id, "proxy"),
          state,
          amount_left: complete ? 0 : 7,
          progress: complete ? 1 : 0,
        },
      ];
    else if (endpoint === "torrents/add") {
      value = "Ok.";
      ok = !badAdd;
    } else if (endpoint.startsWith("torrents/export?")) value = exportBytes;
    else if (endpoint.startsWith("torrents/files?")) value = files;
    else if (endpoint === "torrents/filePrio")
      for (const id of body.id.split("|"))
        files[Number(id)].priority = Number(body.priority);
    else if (endpoint === "torrents/resume") state = "downloading";
    else if (endpoint === "torrents/pause") state = "pausedUP";
    else if (endpoint.startsWith("torrents/properties?"))
      value = { piece_size: 16384 };
    return {
      ok,
      headers: { get: () => "SID=fixture-session; HttpOnly" },
      arrayBuffer: async () => Buffer.from(value),
      text: async () => value,
      json: async () => value,
    };
  };
  const p = createQbitProxy({
    credentialFile,
    root,
    uid: process.getuid(),
    fetcher,
    prepareHosts: async () => {},
    wait: async () => {},
    control: async (action) => calls.push({ control: action }),
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return {
    p,
    j,
    calls,
    files,
    set exportBytes(value) {
      exportBytes = value;
    },
    set complete(v) {
      complete = v;
      state = "uploading";
    },
  };
}
test("adapter uses fixed authenticated loopback API, proxy isolation and metadata stop condition", async (t) => {
  const f = adapter(t);
  await f.p.start(f.j);
  const add = f.calls.find((c) => c.endpoint === "torrents/add");
  assert.equal(
    add.body.urls,
    withTrustedTrackers("magnet:?xt=urn:btih:" + hash),
  );
  assert.equal(add.body.stopCondition, "MetadataReceived");
  assert.equal(add.body.skip_checking, "false");
  const s = await f.p.rpc(f.j, "tellStatus", [f.j.gid]);
  assert.equal(s.followedBy.length, 1);
  assert.ok(!f.calls.find((c) => c.endpoint === "torrents/resume"));
});
test("adapter rejects proxy configuration drift before adding torrent", async (t) => {
  const f = adapter(t, { badPrefs: true });
  await assert.rejects(f.p.start(f.j));
  assert.ok(!f.calls.find((c) => c.endpoint === "torrents/add"));
  assert.equal(f.calls.at(-1).control, "stop");
});
test("adapter sets all other priorities zero and verifies selected index before resume", async (t) => {
  const f = adapter(t);
  await f.p.start(f.j);
  await f.p.rpc(f.j, "changeOption", ["child", { "select-file": "2" }]);
  assert.deepEqual(
    f.files.map((x) => x.priority),
    [0, 1],
  );
  f.j.data = JSON.stringify({ selected: { index: 2, length: 7 } });
  await f.p.rpc(f.j, "unpause", ["child"]);
  assert.ok(f.calls.find((c) => c.endpoint === "torrents/resume"));
});
test("adapter rejects escaped paths, unselected resume and malformed job", async (t) => {
  const f = adapter(t);
  await f.p.start(f.j);
  await assert.rejects(f.p.rpc(f.j, "unpause", ["child"]));
  f.files[0].name = "/etc/passwd";
  await assert.rejects(f.p.rpc(f.j, "tellStatus", [f.j.gid]));
  await assert.rejects(f.p.start({ ...f.j, id: "../escape" }));
});
test("adapter completion requires selected file completion and pauses torrent", async (t) => {
  const f = adapter(t);
  await f.p.start(f.j);
  await f.p.rpc(f.j, "changeOption", ["child", { "select-file": "2" }]);
  f.j.data = JSON.stringify({ selected: { index: 2, length: 7 } });
  f.files[1].progress = 1;
  f.complete = true;
  const s = await f.p.rpc(f.j, "tellStatus", ["child"]);
  assert.equal(s.status, "complete");
  assert.equal(s.files[1].completedLength, "7");
  assert.ok(f.calls.find((c) => c.endpoint === "torrents/pause"));
});
test("adapter never retries an uncertain add and returns no credentials", async (t) => {
  const f = adapter(t, { badAdd: true });
  await assert.rejects(
    f.p.start(f.j),
    (e) => !e.message.includes("private-fixture-secret"),
  );
  assert.equal(f.calls.filter((c) => c.endpoint === "torrents/add").length, 1);
  assert.equal(f.calls.at(-1).control, "stop");
});

test("actual bridge wires the isolated proxy adapter only from private engine config", async () => {
  const { bridgeHarness } = await import("./audit-bridge-harness.mjs");
  let captured, proxyOptions;
  const fake = { uid: 989 };
  const mockFs = {
    ...fs,
    readFileSync(file, ...args) {
      if (String(file).endsWith("/magnet/engine-config.json"))
        return JSON.stringify({
          uid: 990,
          root: path.join(os.tmpdir(), "magnet/out"),
          secretFile: path.join(os.tmpdir(), "magnet/rpc.secret"),
          proxy: {
            enabled: true,
            uid: 989,
            credentialFile: path.join(
              os.tmpdir(),
              "magnet/proxy-credentials.json",
            ),
          },
        });
      return fs.readFileSync(file, ...args);
    },
  };
  const h = await bridgeHarness({
    config: { magnet: { enabled: true } },
    globals: {
      fs: mockFs,
      createQbitProxy: (opts) => {
        proxyOptions = opts;
        return fake;
      },
      createAriaRpc: () => () => {},
      createTransferSender: () => () => {},
      MagnetService: class {
        constructor(opts) {
          captured = opts;
        }
      },
    },
  });
  try {
    assert.equal(captured.proxy, fake);
    assert.equal(proxyOptions.uid, 989);
    assert.equal(
      proxyOptions.credentialFile,
      path.join(os.tmpdir(), "magnet/proxy-credentials.json"),
    );
  } finally {
    await h.close();
  }
});

test("bootstrap resolver is fixed-name, public-only and worker-local, without global hosts changes", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "qbit-hosts-")),
    file = path.join(root, "hosts");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  await prepareProxyHosts({
    file,
    resolve: async (name, opts) => {
      assert.equal(name, "dht.libtorrent.org");
      assert.equal(opts.family, 4);
      return [
        { address: "127.0.0.1" },
        { address: "192.168.1.1" },
        { address: "8.8.8.8" },
      ];
    },
  });
  const text = fs.readFileSync(file, "utf8");
  assert.match(text, /8\.8\.8\.8 dht\.libtorrent\.org/);
  assert.ok(!text.includes("192.168.1.1"));
  await assert.rejects(
    prepareProxyHosts({ file, resolve: async () => [{ address: "10.0.0.1" }] }),
  );
});

test("metadata switches at one minute, never before the threshold", async (t) => {
  const f = manager(t),
    j = await f.start();
  f.now += 59999;
  await f.svc.tick();
  assert.ok(!f.calls.includes("proxy-start"));
  f.now += 1;
  await f.svc.tick();
  assert.equal(f.calls.filter((x) => x === "proxy-start").length, 1);
  assert.equal(JSON.parse(f.svc.row(j.id).data).proxyAttempt, 1);
});
test("file idle threshold is exactly one minute", async (t) => {
  const f = manager(t),
    j = await f.start();
  await f.content(j);
  f.now += 59999;
  await f.svc.tick();
  assert.ok(!f.calls.includes("proxy-start"));
  f.now += 1;
  await f.svc.tick();
  assert.equal(f.calls.filter((x) => x === "proxy-start").length, 1);
});
test("active download speed keeps a slow unfinished piece from timing out", async (t) => {
  const f = manager(t),
    j = await f.start(),
    c = await f.content(j);
  f.direct.set(c.child, {
    status: "active",
    files: c.files,
    downloadSpeed: "1",
  });
  for (let i = 0; i < 3; i++) {
    f.now += 60001;
    await f.svc.tick();
  }
  assert.equal(f.svc.row(j.id).state, "downloading");
  assert.ok(!f.calls.includes("proxy-start"));
});
test("verified progress and ongoing hash checking reset idle timer", async (t) => {
  const f = manager(t),
    j = await f.start(),
    c = await f.content(j);
  f.direct.set(c.child, {
    status: "active",
    files: [{ ...c.files[0], completedLength: "1" }],
    downloadSpeed: "0",
  });
  f.now += 60001;
  await f.svc.tick();
  assert.ok(!f.calls.includes("proxy-start"));
  f.direct.set(c.child, {
    status: "active",
    files: c.files,
    downloadSpeed: "0",
    verifyIntegrityPending: true,
  });
  f.now += 60001;
  await f.svc.tick();
  assert.ok(!f.calls.includes("proxy-start"));
  f.direct.set(c.child, {
    status: "active",
    files: c.files,
    downloadSpeed: "0",
  });
  f.now += 60000;
  await f.svc.tick();
  assert.ok(f.calls.includes("proxy-start"));
});
test("total file deadline ends an actively flowing download without extra retry", async (t) => {
  const f = manager(t),
    j = await f.start(),
    c = await f.content(j);
  f.direct.set(c.child, {
    status: "active",
    files: c.files,
    downloadSpeed: "100",
  });
  f.now += 3600000;
  await f.svc.tick();
  assert.equal(f.svc.row(j.id).state, "failed");
  assert.match(JSON.parse(f.svc.row(j.id).data).error, /60分钟总上限/);
  assert.ok(!f.calls.includes("proxy-start"));
});
test("proxy switch does not extend original 60-minute file deadline", async (t) => {
  const f = manager(t),
    j = await f.start();
  await f.content(j);
  const deadline = JSON.parse(f.svc.row(j.id).data).downloadDeadlineAt;
  f.now += 60000;
  await f.svc.tick();
  const p = await f.content(f.svc.row(j.id), true);
  assert.equal(JSON.parse(p.j.data).downloadDeadlineAt, deadline);
  f.proxied.set(p.child, {
    status: "active",
    files: p.files,
    downloadSpeed: "100",
  });
  f.now = deadline;
  await f.svc.tick();
  assert.equal(f.svc.row(j.id).state, "failed");
  assert.equal(f.calls.filter((x) => x === "proxy-start").length, 1);
});

test("both engines use only fixed trusted trackers; user trackers remain stripped", async (t) => {
  const f = manager(t);
  let captured;
  const original = f.svc.rpc;
  f.svc.rpc = async (m, p = []) => {
    if (m === "addUri") captured = p;
    return original(m, p);
  };
  await f.svc.command(evt(f.now), {
    action: "start",
    ...normalizeMagnet(
      "magnet:?xt=urn:btih:" +
        hash +
        "&tr=http://127.0.0.1:3100/admin&ws=http://10.0.0.1/secret",
    ),
  });
  assert.deepEqual(captured[0], ["magnet:?xt=urn:btih:" + hash]);
  assert.equal(captured[1]["bt-tracker"], TRUSTED_BT_TRACKERS.join(","));
  const uri = withTrustedTrackers(
      normalizeMagnet("magnet:?xt=urn:btih:" + hash + "&tr=http://127.0.0.1/")
        .uri,
    ),
    u = new URL(uri);
  assert.deepEqual(u.searchParams.getAll("tr"), [...TRUSTED_BT_TRACKERS]);
  assert.ok(!uri.includes("127.0.0.1"));
  assert.throws(() =>
    withTrustedTrackers("magnet:?xt=urn:btih:" + hash + "&tr=http://10.0.0.1/"),
  );
});

test("reviewed tracker allowlist is bounded, unique, frozen, and contains no credentials or local targets", () => {
  assert.equal(TRUSTED_BT_TRACKERS.length, 16);
  assert.equal(new Set(TRUSTED_BT_TRACKERS).size, 16);
  assert.ok(Object.isFrozen(TRUSTED_BT_TRACKERS));
  const protocols = new Set();
  for (const value of TRUSTED_BT_TRACKERS) {
    const u = new URL(value);
    protocols.add(u.protocol);
    assert.ok(["http:", "https:", "udp:"].includes(u.protocol));
    assert.equal(u.pathname, "/announce");
    assert.equal(u.username, "");
    assert.equal(u.password, "");
    assert.equal(u.search, "");
    assert.equal(u.hash, "");
    assert.ok(
      !/^(localhost|127\.|10\.|192\.168\.|169\.254\.)/.test(u.hostname),
    );
  }
  assert.equal(protocols.size, 3);
});
test("qbit uses all reviewed trackers and tiers with bounded HTTP announcement concurrency", async (t) => {
  const f = adapter(t);
  await f.p.start(f.j);
  const settings = JSON.parse(
    f.calls.find((x) => x.endpoint === "app/setPreferences").body.json,
  );
  assert.equal(settings.announce_to_all_trackers, true);
  assert.equal(settings.announce_to_all_tiers, true);
  assert.equal(settings.max_concurrent_http_announces, 4);
  const uri = new URL(
    f.calls.find((x) => x.endpoint === "torrents/add").body.urls,
  );
  assert.deepEqual(uri.searchParams.getAll("tr"), [...TRUSTED_BT_TRACKERS]);
});

function cachedSample() {
  const enc = (x) =>
    Buffer.isBuffer(x)
      ? Buffer.concat([Buffer.from(x.length + ":"), x])
      : typeof x === "number"
        ? Buffer.from("i" + x + "e")
        : Buffer.concat([
            Buffer.from("d"),
            ...Object.keys(x)
              .sort()
              .flatMap((k) => [enc(Buffer.from(k)), enc(x[k])]),
            Buffer.from("e"),
          ]);
  return enc({
    info: {
      name: Buffer.from("sample.txt"),
      length: 7,
      "piece length": 16384,
      pieces: Buffer.alloc(20, 1),
    },
  });
}
test("proxy cached-torrent retry stays paused and does not refetch magnet metadata", async (t) => {
  const f = adapter(t),
    raw = cachedSample();
  f.j.hash = parseTorrent(raw).hash;
  await f.p.start(f.j, { torrentBuffer: raw });
  const add = f.calls.find((c) => c.endpoint === "torrents/add");
  assert.equal(add.body.paused, "true");
  assert.equal(add.body.urls, undefined);
  assert.ok(add.body.torrents instanceof Blob);
  assert.equal(
    parseTorrent(Buffer.from(await add.body.torrents.arrayBuffer()), f.j.hash)
      .hash,
    f.j.hash,
  );
  assert.equal(f.calls.filter((c) => c.endpoint === "torrents/add").length, 1);
  const trackers = f.calls.find((c) => c.endpoint === "torrents/addTrackers");
  assert.equal(trackers.body.urls, TRUSTED_BT_TRACKERS.join("\n"));
  assert.ok(!f.calls.find((c) => c.endpoint === "torrents/resume"));
});
test("proxy validates cached infohash before starting a worker", async (t) => {
  const f = adapter(t);
  await assert.rejects(
    f.p.start(f.j, { torrentBuffer: cachedSample() }),
    /哈希/,
  );
  assert.ok(!f.calls.find((c) => c.control === "start"));
});
test("proxy exports and validates metadata through fixed authenticated read API", async (t) => {
  const f = adapter(t),
    raw = cachedSample();
  f.j.hash = parseTorrent(raw).hash;
  f.exportBytes = raw;
  await f.p.start(f.j, { torrentBuffer: raw });
  assert.equal(
    parseTorrent(await f.p.readMetadata(f.j), f.j.hash).hash,
    f.j.hash,
  );
});
test("payload retry keeps existing cached metadata and normal parent-child handling", async (t) => {
  const f = manager(t),
    j = await f.start();
  await f.content(j);
  const bytes = Buffer.from("cached-fixture");
  let received;
  f.svc.metadataCache = { get: () => ({ buffer: bytes }), put: () => {} };
  f.startHook = async (j, options) => {
    received = options.torrentBuffer;
  };
  f.now += 60000;
  await f.svc.tick();
  assert.deepEqual(received, bytes);
  const next = f.svc.row(j.id);
  assert.equal(JSON.parse(next.data).directCachedTorrent, false);
  await f.content(next, true);
  assert.equal(f.svc.row(j.id).state, "downloading");
});
