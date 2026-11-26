import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import {
  parseTorrent,
  TorrentMetadataCache,
  readTorrentFile,
  MAX_TORRENT_BYTES,
} from "../src/magnet-metadata.mjs";
import { MagnetService, normalizeMagnet } from "../src/magnet-service.mjs";
const enc = (x) =>
  Buffer.isBuffer(x)
    ? Buffer.concat([Buffer.from(x.length + ":"), x])
    : typeof x === "number"
      ? Buffer.from("i" + x + "e")
      : Array.isArray(x)
        ? Buffer.concat([Buffer.from("l"), ...x.map(enc), Buffer.from("e")])
        : Buffer.concat([
            Buffer.from("d"),
            ...Object.keys(x)
              .sort()
              .flatMap((k) => [enc(Buffer.from(k)), enc(x[k])]),
            Buffer.from("e"),
          ]);
function fixtureInfo(extra = {}) {
  return {
    files: [
      { length: 7, path: [Buffer.from("a.txt")] },
      { length: 7, path: [Buffer.from("b.txt")] },
    ],
    name: Buffer.from("fixture"),
    "piece length": 16384,
    pieces: Buffer.alloc(20, 1),
    ...extra,
  };
}
const torrent = (info = fixtureInfo()) =>
  enc({
    info,
    "announce-list": [
      [Buffer.from("http://127.0.0.1/private?token=private-test")],
    ],
    "url-list": Buffer.from("file:///etc/passwd"),
    comment: Buffer.from("private-test-comment"),
  });
function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "magnet-metadata-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("raw infohash verifies and only info bytes are retained", () => {
  const info = fixtureInfo(),
    bytes = torrent(info),
    hash = createHash("sha1").update(enc(info)).digest("hex"),
    r = parseTorrent(bytes, hash);
  assert.equal(r.hash, hash);
  assert.equal(r.files.length, 2);
  assert.equal(r.totalBytes, 14);
  assert.equal(r.pieceLength, 16384);
  assert.ok(!r.buffer.includes(Buffer.from("private-test")));
  assert.ok(!r.buffer.includes(Buffer.from("/etc/passwd")));
  assert.deepEqual(parseTorrent(r.buffer).buffer, r.buffer);
});
test("hash mismatch, private and v2 metadata are rejected", () => {
  assert.throws(() => parseTorrent(torrent(), "0".repeat(40)), /哈希/);
  assert.throws(
    () => parseTorrent(torrent(fixtureInfo({ private: 1 }))),
    /公开/,
  );
  assert.throws(() =>
    parseTorrent(torrent(fixtureInfo({ "meta version": 2 }))),
  );
});
test("traversal, invalid file lengths, symlinks and duplicate paths never enter cache", () => {
  for (const info of [
    fixtureInfo({ name: Buffer.from("../x") }),
    fixtureInfo({ files: [{ length: 1, path: [Buffer.from("..")] }] }),
    fixtureInfo({ files: [{ length: -1, path: [Buffer.from("a")] }] }),
    fixtureInfo({
      files: [{ length: 1, path: [Buffer.from("a")], attr: Buffer.from("l") }],
    }),
    fixtureInfo({
      files: [
        { length: 7, path: [Buffer.from("a")] },
        { length: 7, path: [Buffer.from("a")] },
      ],
    }),
  ])
    assert.throws(() => parseTorrent(torrent(info)));
});
test("piece table consistency, bounds and malformed bencode are checked", () => {
  for (const bytes of [
    Buffer.from("d4:info"),
    Buffer.concat([torrent(), Buffer.from("junk")]),
    torrent(fixtureInfo({ pieces: Buffer.alloc(19) })),
    torrent(fixtureInfo({ "piece length": 16777217 })),
    torrent(
      fixtureInfo({
        files: Array.from({ length: 51 }, (_, i) => ({
          length: 1,
          path: [Buffer.from(String(i))],
        })),
      }),
    ),
    Buffer.alloc(MAX_TORRENT_BYTES + 1),
  ])
    assert.throws(() => parseTorrent(bytes));
});
test("cache persists only validated sanitized metadata with private modes", (t) => {
  const dir = tmp(t),
    cache = new TorrentMetadataCache(path.join(dir, "cache")),
    r = cache.put(torrent());
  assert.equal(cache.get(r.hash).hash, r.hash);
  assert.deepEqual(cache.get(r.hash).buffer, r.buffer);
  assert.equal(fs.statSync(cache.dir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(cache.file(r.hash)).mode & 0o777, 0o600);
});
test("cache expiry is seven days since last use, not forever", (t) => {
  let now = 1700000000000;
  const cache = new TorrentMetadataCache(path.join(tmp(t), "cache"), {
      now: () => now,
    }),
    r = cache.put(torrent());
  now += 6 * 86400000;
  assert.ok(cache.get(r.hash));
  now += 6 * 86400000;
  assert.ok(cache.get(r.hash));
  now += 7 * 86400000 + 1;
  assert.equal(cache.get(r.hash), null);
});
test("tampered files, symlink imports and symlink cache entries are rejected", (t) => {
  const dir = tmp(t),
    cache = new TorrentMetadataCache(path.join(dir, "cache")),
    r = cache.put(torrent());
  fs.writeFileSync(
    cache.file(r.hash),
    torrent(fixtureInfo({ name: Buffer.from("other") })),
  );
  assert.throws(() => cache.get(r.hash), /哈希/);
  fs.unlinkSync(cache.file(r.hash));
  const source = path.join(dir, "source.torrent");
  fs.writeFileSync(source, torrent());
  fs.symlinkSync(source, cache.file(r.hash));
  assert.throws(() => cache.get(r.hash));
  assert.throws(() => readTorrentFile(cache.file(r.hash)));
});
test("cache limits prevent unbounded entry growth", (t) => {
  const cache = new TorrentMetadataCache(path.join(tmp(t), "cache"));
  for (let i = 0; i < 256; i++)
    cache.put(torrent(fixtureInfo({ name: Buffer.from("fixture-" + i) })));
  assert.throws(
    () => cache.put(torrent(fixtureInfo({ name: Buffer.from("overflow") }))),
    /额度/,
  );
});

function manager(t, { hit = true, broken = false } = {}) {
  const dir = tmp(t),
    cache = new TorrentMetadataCache(path.join(dir, "cache"));
  const raw = torrent(),
    meta = parseTorrent(raw);
  if (hit) cache.put(raw);
  if (broken) fs.writeFileSync(cache.file(meta.hash), "not metadata");
  const calls = [],
    sent = [],
    notes = [],
    status = new Map();
  let now = 1700000000000,
    blocked = null;
  const rpc = async (m, p = []) => {
    calls.push([m, p]);
    if (m === "addTorrent" || m === "addUri") {
      if (blocked) await blocked;
      const gid = "1111111111111111",
        work = p[m === "addTorrent" ? 2 : 1].dir;
      status.set(
        gid,
        m === "addTorrent"
          ? {
              status: "paused",
              dir: work,
              infoHash: meta.hash,
              pieceLength: "16384",
              files: meta.files.map((f) => ({
                index: String(f.index),
                path: path.join(work, f.relative),
                length: String(f.length),
                completedLength: "0",
              })),
            }
          : { status: "active" },
      );
      return gid;
    }
    if (m === "tellStatus") return status.get(p[0]) || { status: "removed" };
    if (m === "forceRemove") status.set(p[0], { status: "removed" });
    if (m === "tellActive" || m === "tellWaiting") return [];
    return "OK";
  };
  const service = new MagnetService({
    file: path.join(dir, "state/jobs.sqlite3"),
    root: path.join(dir, "out"),
    uid: process.getuid(),
    rpc,
    metadataCache: cache,
    now: () => now,
    auto: false,
    allowed: (g) => String(g) === "123",
    ownerQQ: "888",
    send: async (j) => {
      sent.push(j);
      return { verified: true };
    },
    notify: async (g, s) => notes.push(s),
  });
  service.ready = true;
  t.after(() => service.close());
  const event = () => ({
    group_id: 123,
    user_id: 456,
    message_id: 111,
    time: Math.floor(now / 1000),
  });
  return {
    service,
    cache,
    meta,
    calls,
    sent,
    notes,
    status,
    event,
    set blocked(p) {
      blocked = p;
    },
    set now(v) {
      now = v;
    },
    get now() {
      return now;
    },
    async start() {
      const reply = await service.command(event(), {
        action: "start",
        ...normalizeMagnet("magnet:?xt=urn:btih:" + meta.hash),
      });
      return { reply, j: service.db.prepare("select * from jobs").get() };
    },
  };
}
test("cached original magnet uses paused addTorrent and returns list without a single peer or download", async (t) => {
  const f = manager(t),
    { reply, j } = await f.start();
  assert.match(reply, /已命中/);
  const add = f.calls.find((x) => x[0] === "addTorrent");
  assert.equal(add[1][2].pause, "true");
  assert.equal(add[1][2]["bt-exclude-tracker"], "*");
  assert.equal(
    parseTorrent(Buffer.from(add[1][0], "base64"), f.meta.hash).hash,
    f.meta.hash,
  );
  await f.service.tick();
  const row = f.service.row(j.id);
  assert.equal(row.state, "choose");
  assert.equal(row.gid, row.child);
  assert.equal(JSON.parse(row.data).metadataSource, "cache");
  assert.ok(f.notes[0].includes("请选择一个文件"));
  assert.ok(!f.calls.some((x) => x[0] === "addUri" || x[0] === "unpause"));
  assert.equal(f.sent.length, 0);
});
test("cache does not weaken original actor/group selection requirements", async (t) => {
  const f = manager(t),
    { j } = await f.start();
  await f.service.tick();
  await assert.rejects(
    f.service.command(
      { ...f.event(), user_id: 999 },
      { action: "select", id: j.id, index: 1 },
    ),
  );
  await assert.rejects(
    f.service.command(
      { ...f.event(), group_id: 999 },
      { action: "status", id: j.id },
    ),
  );
  await f.service.command(f.event(), { action: "select", id: j.id, index: 2 });
  assert.ok(f.calls.some((x) => x[0] === "unpause"));
  assert.equal(f.sent.length, 0);
});
test("unknown hash or corrupt cache falls back to the existing network path", async (t) => {
  for (const options of [{ hit: false }, { hit: true, broken: true }]) {
    const f = manager(t, options);
    await f.start();
    assert.ok(f.calls.some((x) => x[0] === "addUri"));
    assert.ok(!f.calls.some((x) => x[0] === "addTorrent"));
  }
});
test("cancelling a cached task removes an aliased gid only once", async (t) => {
  const f = manager(t),
    { j } = await f.start();
  await f.service.tick();
  await f.service.command(f.event(), { action: "cancel", id: j.id });
  assert.equal(f.service.row(j.id).state, "cancelled");
  assert.equal(f.calls.filter((x) => x[0] === "forceRemove").length, 1);
  assert.equal(f.service.ready, true);
});
test("cancellation during cached submission cannot resurrect job or start file download", async (t) => {
  const f = manager(t);
  let release;
  f.blocked = new Promise((r) => (release = r));
  const start = f.start(),
    j = f.service.db.prepare("select * from jobs").get();
  await f.service.command(f.event(), { action: "cancel", id: j.id });
  release();
  await start;
  assert.equal(f.service.row(j.id).state, "cancelled");
  assert.ok(!f.calls.some((x) => x[0] === "unpause"));
});
test("normal network metadata is learned and sanitized for future requests", async (t) => {
  const f = manager(t, { hit: false }),
    { j } = await f.start();
  const child = "aaaaaaaaaaaaaaaa",
    dir = f.service.dir(j.id);
  f.status.set(j.gid, { status: "complete", followedBy: [child] });
  f.status.set(child, {
    status: "paused",
    dir,
    infoHash: f.meta.hash,
    pieceLength: "16384",
    files: f.meta.files.map((x) => ({
      index: String(x.index),
      path: path.join(dir, x.relative),
      length: String(x.length),
      completedLength: "0",
    })),
  });
  fs.writeFileSync(path.join(dir, f.meta.hash + ".torrent"), torrent());
  await f.service.tick();
  assert.equal(f.service.row(j.id).state, "choose");
  assert.equal(f.cache.get(f.meta.hash).hash, f.meta.hash);
});

test("cached native task must report the expected infohash before any selection", async (t) => {
  const f = manager(t),
    { j } = await f.start();
  f.status.get(j.gid).infoHash = "0".repeat(40);
  await f.service.tick();
  assert.equal(f.service.row(j.id).state, "failed");
  assert.ok(!f.calls.some((x) => x[0] === "unpause"));
  assert.equal(f.sent.length, 0);
});

test("uncached online metadata replaces native job paused, verifies hash and returns list", async(t)=>{
  const f=manager(t,{hit:false});f.service.metadataResolver=async()=>f.meta;
  const {j,reply}=await f.start();assert.doesNotMatch(reply,/已命中/);
  await new Promise(r=>setImmediate(r));await f.service.tick();
  const row=f.service.row(j.id);assert.equal(row.state,"choose");
  assert.equal(JSON.parse(row.data).metadataSource,"torbox");
  assert.equal(f.calls.filter(x=>x[0]==="addUri").length,1);
  const add=f.calls.find(x=>x[0]==="addTorrent");assert.equal(add[1][2].pause,"true");
  assert.equal(parseTorrent(Buffer.from(add[1][0],"base64"),f.meta.hash).hash,f.meta.hash);
  assert.ok(f.cache.get(f.meta.hash));assert.equal(f.sent.length,0);
  assert.equal(f.calls.filter(x=>x[0]==="unpause").length,0);
});
test("cancellation aborts pending online result and never adds a torrent",async(t)=>{
  const f=manager(t,{hit:false});let release,signal;
  f.service.metadataResolver=async(h,o)=>{signal=o.signal;return new Promise(r=>{release=r;});};
  const {j}=await f.start();await new Promise(r=>setImmediate(r));
  await f.service.command(f.event(),{action:"cancel",id:j.id});assert.equal(signal.aborted,true);
  release(f.meta);await new Promise(r=>setImmediate(r));await f.service.tick();
  assert.equal(f.service.row(j.id).state,"cancelled");assert.ok(!f.calls.some(x=>x[0]==="addTorrent"));
});
test("bad online metadata leaves native parsing unchanged",async(t)=>{
  const f=manager(t,{hit:false});f.service.metadataResolver=async()=>({buffer:Buffer.from("HTML")});
  const {j}=await f.start();await new Promise(r=>setImmediate(r));await f.service.tick();
  assert.equal(f.service.row(j.id).state,"metadata");assert.ok(!f.calls.some(x=>x[0]==="addTorrent"));
});
test("group permission revoked before online adoption prevents new torrent",async(t)=>{
  const f=manager(t,{hit:false});f.service.metadataResolver=async()=>f.meta;
  const {j}=await f.start();await new Promise(r=>setImmediate(r));f.service.allowed=()=>false;await f.service.tick();
  assert.equal(f.service.row(j.id).state,"cancelled");assert.ok(!f.calls.some(x=>x[0]==="addTorrent"));
});
test("cache hit does not disclose hash to the online service again",async(t)=>{
  const f=manager(t);let n=0;f.service.metadataResolver=async()=>{n++;return f.meta;};
  await f.start();await new Promise(r=>setImmediate(r));assert.equal(n,0);
});
