import { TorrentMetadataCache, readTorrentFile, parseTorrent } from "./magnet-metadata.mjs";
import { TRUSTED_BT_TRACKERS } from "./magnet-trackers.mjs";
import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { isSelfMention } from "./balance-access.mjs";
export const MAGNET_NETWORK_TIMEOUT = 60_000,
  MAGNET_DOWNLOAD_LIMIT = 3_600_000;
export const MAGNET_MAX_BYTES = 2_000_000_000,
  MAGNET_TTL = 7 * 86400000;
// Persistent state is the authority: uncertain QQ writes are never retried automatically.
const supportedName = (s) =>
  /\.(txt|md|csv|json|zip|apk|7z|rar|gz|tgz|xz|mkv|webm|mp4|mov|m4v|m4a|avi|mp3|flac|iso|exe|msi|deb|pdf|png|jpe?g)$/i.test(
    s,
  );
const taskId = (x) => /^BT-[a-f0-9]{16}$/.test(String(x));
const gidOk = (x) => /^[a-f0-9]{16}$/.test(String(x));
const active = ["preparing", "metadata", "choose", "downloading", "sending"];
const safeName = (s) =>
  String(s)
    .normalize("NFKC")
    .replace(
      /[\\/<>:"|?*\[\]\x00-\x1f\x7f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g,
      "_",
    )
    .replace(/^\.+/, "")
    .slice(0, 120) || "download.bin";
export function normalizeMagnet(raw) {
  if (String(raw).length > 8192) throw Error("磁力链接过长。");
  const u = new URL(String(raw));
  if (u.protocol !== "magnet:") throw Error("只接受磁力链接。");
  const xt = u.searchParams.getAll("xt");
  if (xt.length !== 1) throw Error("磁力链接须含唯一BT v1资源哈希。");
  let hash = xt[0].replace(/^urn:btih:/i, "");
  if (/^[a-z2-7]{32}$/i.test(hash)) {
    let bits = 0,
      value = 0,
      out = "";
    for (const c of hash.toUpperCase()) {
      value = (value << 5) | "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(c);
      bits += 5;
      if (bits >= 8) {
        bits -= 8;
        out += ((value >>> bits) & 255).toString(16).padStart(2, "0");
      }
    }
    hash = out;
  }
  if (!/^urn:btih:/i.test(xt[0]) || !/^[a-f0-9]{40}$/i.test(hash))
    throw Error("磁力链接须为有效BT v1哈希，首版暂不支持仅v2的磁力。");
  return {
    hash: hash.toLowerCase(),
    uri: "magnet:?xt=urn:btih:" + hash.toLowerCase(),
  }; // Discard untrusted tracker/webseed/URL parameters.
}
export function parseMagnetCommand(event, selfId) {
  if (
    event.message_type !== "group" ||
    !isSelfMention(event, selfId) ||
    !Array.isArray(event.message) ||
    event.message.some((s) => !["at", "text"].includes(s.type))
  )
    return null;
  const text = event.message
    .filter((s) => s.type === "text")
    .map((s) => s.data?.text || "")
    .join("")
    .normalize("NFKC")
    .trim();
  if (text.length > 10000) throw Error("磁力指令过长。");
  if (
    /^(?:不要|不用|别|取消收录|例如|比如|假设|如果|记一下|备忘|补记)|[“「『"`]/.test(
      text,
    )
  )
    return null;
  let m =
    /^(?:请)?(?:帮我)?(?:磁力)?(?:下载进度|下载状态|磁力状态|查进度|查询进度)\s*(BT-[a-f0-9]{16})$/i.exec(
      text,
    );
  if (m)
    return {
      action: "status",
      id: m[1].toUpperCase().replace(/-[A-F0-9]+$/, (s) => s.toLowerCase()),
    };
  m =
    /^(?:请)?(?:帮我)?(?:取消下载|取消磁力|停止下载)\s*(BT-[a-f0-9]{16})$/i.exec(
      text,
    );
  if (m) return { action: "cancel", id: "BT-" + m[1].slice(3).toLowerCase() };
  m =
    /^(?:请)?(?:选择下载|选择文件|磁力选择)\s*(BT-[a-f0-9]{16})\s+(\d{1,4})$/i.exec(
      text,
    );
  if (m)
    return {
      action: "select",
      id: "BT-" + m[1].slice(3).toLowerCase(),
      index: Number(m[2]),
    };
  const links = text.match(/magnet:\?[^\s<>“”"`]+/gi) || [];
  // Only standalone hashes count; never extract hashes embedded in URLs or longer IDs.
  const bareText = text
    .replace(/magnet:\?[^\s<>“”"`]+/gi, " ")
    .replace(/(?:\b[a-z][a-z0-9+.-]*:\/\/|\bwww\.)[^\s<>“”"`]+/gi, " ");
  const hashes = [
    ...bareText.matchAll(/(?<![a-z0-9_])[a-f0-9]{40}(?![a-z0-9_])/gi),
  ].map((match) => match[0]);
  if (
    (!links.length && !hashes.length) ||
    !/(?:下载|下(?:一下|下|这个|这条)|帮我下|发(?:到|群里|群))/i.test(text)
  )
    return null;
  if (
    /不要|不用|别下载|不下|收录|[?？]$|能不能|是否|例如|比如/.test(
      text.replace(/magnet:\?\S+/gi, ""),
    )
  )
    return null;
  if (/[?？]$/.test(text)) return null;
  if (links.length + hashes.length !== 1)
    throw Error("每次请提交一个磁力链接或40位哈希。");
  return {
    action: "start",
    ...normalizeMagnet(
      links.length
        ? links[0].replace(/[。；;，,]+$/, "")
        : "magnet:?xt=urn:btih:" + hashes[0],
    ),
  };
}
export function validateBtFiles(files, dir) {
  if (!Array.isArray(files) || !files.length || files.length > 50)
    throw Error("首版支持1至50个文件的资源。");
  const seenIndex = new Set(),
    seenPath = new Set();
  return files.map((f) => {
    const abs = path.resolve(String(f.path || "")),
      rel = path.relative(dir, abs),
      length = Number(f.length),
      index = Number(f.index);
    if (
      !rel ||
      rel.startsWith(".." + path.sep) ||
      rel === ".." ||
      path.isAbsolute(rel) ||
      !Number.isSafeInteger(length) ||
      length < 0 ||
      !Number.isSafeInteger(index) ||
      index < 1
    )
      throw Error("资源文件路径或大小无效，未下载。");
    if (seenIndex.has(index) || seenPath.has(abs))
      throw Error("资源包含重复文件路径或编号。");
    seenIndex.add(index);
    seenPath.add(abs);
    if (rel.split(path.sep).length > 8) throw Error("资源目录层级过深。");
    return { index, path: abs, name: safeName(path.basename(abs)), length };
  });
}
export function verifyBtType(file) {
  const fd = fs.openSync(file, "r");
  const b = Buffer.alloc(65536);
  let n;
  try {
    n = fs.readSync(fd, b, 0, b.length, 0);
  } finally {
    fs.closeSync(fd);
  }
  const x = b.subarray(0, n),
    name = file.toLowerCase();
  if (!n || /^\s*(?:<!doctype\s+html|<html)/i.test(x.toString("utf8", 0, 200)))
    throw Error("下载文件为空或实际为网页，未发送。");
  let good = false;
  if (/\.(txt|md|csv|json)$/.test(name)) good = !x.includes(0);
  else if (/\.(zip|apk)$/.test(name))
    good = x.subarray(0, 2).toString() === "PK";
  else if (/\.7z$/.test(name))
    good = x.subarray(0, 6).toString("hex") === "377abcaf271c";
  else if (/\.rar$/.test(name)) good = x.subarray(0, 4).toString() === "Rar!";
  else if (/\.(gz|tgz)$/.test(name)) good = x[0] === 31 && x[1] === 139;
  else if (/\.xz$/.test(name))
    good = x.subarray(0, 6).toString("hex") === "fd377a585a00";
  else if (/\.(mkv|webm)$/.test(name))
    good = x.subarray(0, 4).toString("hex") === "1a45dfa3";
  else if (/\.(mp4|mov|m4v|m4a)$/.test(name))
    good = x.toString("ascii", 4, 8) === "ftyp";
  else if (/\.avi$/.test(name))
    good =
      x.toString("ascii", 0, 4) === "RIFF" &&
      x.toString("ascii", 8, 11) === "AVI";
  else if (/\.mp3$/.test(name))
    good =
      x.toString("ascii", 0, 3) === "ID3" ||
      (x[0] === 255 && (x[1] & 224) === 224);
  else if (/\.flac$/.test(name)) good = x.toString("ascii", 0, 4) === "fLaC";
  else if (/\.iso$/.test(name))
    good =
      x.includes(Buffer.from("CD001")) ||
      x.includes(Buffer.from("NSR02")) ||
      x.includes(Buffer.from("NSR03"));
  else if (/\.exe$/.test(name)) good = x.toString("ascii", 0, 2) === "MZ";
  else if (/\.msi$/.test(name))
    good = x.subarray(0, 8).toString("hex") === "d0cf11e0a1b11ae1";
  else if (/\.deb$/.test(name))
    good = x.toString("ascii", 0, 8) === "!<arch>\n";
  else if (/\.pdf$/.test(name)) good = x.toString("ascii", 0, 5) === "%PDF-";
  else if (/\.png$/.test(name))
    good = x.subarray(0, 8).toString("hex") === "89504e470d0a1a0a";
  else if (/\.jpe?g$/.test(name)) good = x[0] === 255 && x[1] === 216;
  if (!good)
    throw Error("首版暂不支持此文件类型，或实际格式与扩展名不符，未发送。");
}
export function createAriaRpc({ file, fetcher = fetch }) {
  return async (method, params = []) => {
    const secret = fs.readFileSync(file, "utf8").trim();
    if (!secret) throw Error("磁力引擎凭据未就绪。");
    const r = await fetcher("http://127.0.0.1:16800/jsonrpc", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: randomBytes(4).toString("hex"),
        method: "aria2." + method,
        params: ["token:" + secret, ...params],
      }),
      signal: AbortSignal.timeout(10000),
    });
    const d = await r.json();
    if (!r.ok || d.error) throw Error("磁力引擎动作未确认。");
    return d.result;
  };
}
const publicState = {
  preparing: "准备中",
  metadata: "获取资源信息",
  choose: "等待发起人选文件",
  downloading: "下载中",
  sending: "上传群文件中",
  sent: "已发送",
  unverified: "上传已受理，群回执未确认",
  send_unknown: "发送结果不明，不自动重发",
  cancelled: "已取消",
  cancel_unknown: "停止尚未确认",
  interrupted: "服务曾重启，未续传",
  failed: "失败",
};
export class MagnetService {
  constructor({
    file,
    root,
    uid,
    rpc,
    proxy = null,
    metadataDir = null,
    metadataCache = null,
    metadataResolver = null,
    allowed,
    send,
    notify,
    ownerQQ,
    now = Date.now,
    auto = true,
    log = () => {},
  }) {
    Object.assign(this, {
      root: path.resolve(root),
      uid,
      rpc,
      proxy,
      allowed,
      send,
      notify,
      ownerQQ,
      now,
      log,
    });
    this.metadataResolver = metadataResolver;
    this.online = new Map();
    this.metadataCache = metadataCache;
    if (!this.metadataCache && metadataDir)
      try {
        this.metadataCache = new TorrentMetadataCache(metadataDir, { now });
      } catch {
        log("元数据缓存未启用，将使用网络解析");
      }
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(file);
    fs.chmodSync(file, 0o600);
    this.db.exec(
      `PRAGMA journal_mode=WAL;PRAGMA synchronous=FULL;CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY,g TEXT,actor TEXT,source TEXT,hash TEXT,gid TEXT,child TEXT,state TEXT,created INTEGER,updated INTEGER,data TEXT,UNIQUE(g,source));`,
    );
    fs.mkdirSync(this.root, { recursive: true, mode: 0o2750 });
    if (fs.realpathSync(this.root) !== this.root) throw Error("磁力目录无效");
    fs.chmodSync(this.root, 0o2750);
    this.ready = false;
    this.working = false;
    this.closed = false;
    if (auto) {
      this.initialize().catch(() => log("磁力引擎尚未就绪"));
      this.timer = setInterval(() => {
        void this.tick().catch(() => log("磁力任务检查未完成"));
      }, 15000);
      this.timer.unref();
    }
  }
  row(id) {
    if (!taskId(id)) throw Error("磁力任务编号无效");
    return this.db.prepare("SELECT * FROM jobs WHERE id=?").get(id);
  }
  mark(j, state, data = {}) {
    this.db
      .prepare("UPDATE jobs SET state=?,updated=?,data=? WHERE id=?")
      .run(
        state,
        this.now(),
        JSON.stringify({ ...JSON.parse(j.data || "{}"), ...data }),
        j.id,
      );
  }
  dir(id) {
    if (!taskId(id)) throw Error("任务目录无效");
    const p = path.join(this.root, id);
    if (fs.existsSync(p) && fs.lstatSync(p).isSymbolicLink())
      throw Error("任务目录无效");
    return p;
  }
  async initialize() {
    if (this.initializing) return this.initializing;
    this.initializing = this.resetEngine();
    try {
      return await this.initializing;
    } finally {
      this.initializing = null;
    }
  }
  // The engine is dedicated to this service; reset orphaned work before accepting requests.
  async resetEngine() {
    if (this.proxy) await this.proxy.reset();
    await this.rpc("getVersion");
    await this.rpc("forcePauseAll");
    const old = this.db
      .prepare(
        "SELECT * FROM jobs WHERE state IN ('preparing','metadata','choose','downloading','sending')",
      )
      .all();
    for (const j of old) {
      this.mark(j, j.state === "sending" ? "send_unknown" : "interrupted");
      for (const gid of new Set([j.gid, j.child]))
        if (gidOk(gid))
          try {
            await this.rpc("forceRemove", [gid]);
          } catch {}
    }
    for (const item of [
      ...(await this.rpc("tellActive")),
      ...(await this.rpc("tellWaiting", [0, 1000])),
    ])
      if (gidOk(item.gid))
        try {
          await this.rpc("forceRemove", [item.gid]);
        } catch {}
    await this.rpc("purgeDownloadResult");
    this.ready = true;
    this.log("磁力引擎已就绪，仅接受白名单群真实艾特");
  }
  async note(j, text) {
    if (this.allowed(j.g))
      try {
        await this.notify(j.g, text);
      } catch {
        this.log("磁力任务通知未确认");
      }
  }
  async stop(j) {
    this.cancelOnline(j.id);
    if (JSON.parse(j.data || "{}").backend === "proxy") {
      try {
        await this.proxy.reset();
      } catch {
        this.ready = false;
      }
      return;
    }
    for (const gid of new Set([j.gid, j.child]))
      if (gidOk(gid))
        try {
          const s = await this.rpc("tellStatus", [gid]);
          if (["active", "waiting", "paused"].includes(s.status))
            await this.rpc("forceRemove", [gid]);
        } catch {
          this.ready = false;
        }
  }
  workDir(j) {
    return JSON.parse(j.data || "{}").backend === "proxy"
      ? path.join(this.dir(j.id), "proxy")
      : this.dir(j.id);
  }
  engineCall(j, method, params = []) {
    return JSON.parse(j.data || "{}").backend === "proxy"
      ? this.proxy.rpc(j, method, params)
      : this.rpc(method, params);
  }
  async retryTimeout(j) {
    const data = JSON.parse(j.data || "{}");
    if (!this.proxy || data.proxyAttempt) return false;
    // Never run two engines against the same task, including aria2's generated content job.
    await this.rpc("forcePauseAll");
    for (const item of [
      ...(await this.rpc("tellActive")),
      ...(await this.rpc("tellWaiting", [0, 1000])),
    ])
      if (gidOk(item.gid)) await this.rpc("forceRemove", [item.gid]);
    let stopped = false;
    for (let i = 0; i < 30; i++) {
      if (
        !(await this.rpc("tellActive")).length &&
        !(await this.rpc("tellWaiting", [0, 1000])).length
      ) {
        stopped = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (!stopped) throw Error("磁力直连停止未确认，未启动代理。");
    if (this.row(j.id).state !== j.state || !this.allowed(j.g)) return true;
    if (this.usage() + MAGNET_MAX_BYTES + 33554432 > 12_000_000_000)
      throw Error("磁力缓存余量不足，未启动代理。");
    const disk = fs.statfsSync(this.root);
    if (disk.bavail * disk.bsize < 3_000_000_000)
      throw Error("磁力磁盘余量不足，未启动代理。");
    const retrySelection = data.selected
      ? {
          relative: path.relative(this.workDir(j), data.selected.path),
          length: data.selected.length,
        }
      : null;
    this.mark(j, "metadata", {
      backend: "proxy",
      proxyAttempt: 1,
      metadataStarted: this.now(),
      started: null,
      progress: "临时代理重试（1/1）",
      retrySelection,
      selected: null,
      files: null,
      directCachedTorrent: false,
    });
    this.db
      .prepare("UPDATE jobs SET gid=?,child=NULL WHERE id=?")
      .run(randomBytes(8).toString("hex"), j.id);
    j = this.row(j.id);
    const dir = this.workDir(j);
    fs.mkdirSync(dir, { mode: 0o2750 });
    fs.chownSync(dir, this.proxy.uid, 1000);
    fs.chmodSync(dir, 0o2750);
    this.log("磁力超时，启动临时代理重试（1/1）", j.id);
    let retryMetadata = null;
    try {
      retryMetadata = this.metadataCache?.get(j.hash)?.buffer || null;
    } catch {
      this.log("缓存读取未确认，备用使用网络解析", j.id);
    }
    if (retryMetadata) {
      this.mark(j, "metadata", { metadataSource: "cache" });
      j = this.row(j.id);
    }
    await this.proxy.start(j, {
      torrentBuffer: retryMetadata,
      valid: () => this.row(j.id).state === "metadata" && this.allowed(j.g),
    });
    if (this.row(j.id).state !== "metadata" || !this.allowed(j.g)) {
      await this.proxy.reset();
      return true;
    }
    await this.note(
      j,
      `${j.id} 直连解析或下载无进度超时，已切换临时代理重试一次；原文件选择、大小限制保持不变。`,
    );
    return true;
  }
  usage() {
    let total = 0;
    const walk = (p, depth) => {
      if (depth > 10) throw Error("目录异常");
      for (const n of fs.readdirSync(p)) {
        const q = path.join(p, n),
          s = fs.lstatSync(q);
        if (s.isSymbolicLink()) throw Error("目录含符号链接");
        if (s.isDirectory()) walk(q, depth + 1);
        else if (s.isFile()) total += s.size;
      }
    };
    walk(this.root, 0);
    return total;
  }
  cleanup() {
    for (const j of this.db
      .prepare("SELECT * FROM jobs WHERE updated<?")
      .all(this.now() - MAGNET_TTL)) {
      if (active.includes(j.state)) continue;
      const p = this.dir(j.id);
      if (fs.existsSync(p)) fs.rmSync(p, { recursive: true, force: false });
    }
  }
  async command(e, c) {
    const g = String(e.group_id),
      actor = String(e.user_id),
      source = String(e.message_id || ""),
      at = Number(e.time) * 1000;
    if (
      !this.allowed(g) ||
      !/^[1-9]\d*$/.test(actor) ||
      !/^-?[1-9]\d*$/.test(source) ||
      !Number.isFinite(at) ||
      Math.abs(this.now() - at) > 300000
    )
      throw Error("磁力指令已过期或会话不可用，请发新消息。");
    if (c.action !== "start") {
      const j = this.row(c.id);
      if (!j || j.g !== g) throw Error("本群没有该磁力任务。");
      const d = JSON.parse(j.data || "{}");
      if (c.action === "status")
        return `磁力任务 ${j.id}\n状态：${publicState[j.state] || j.state}${d.proxyAttempt ? "\n网络：临时代理重试（1/1）" : ""}${d.metadataSource === "cache" ? "\n元数据：已校验缓存" : d.metadataSource === "torbox" ? "\n元数据：在线服务（哈希已校验）" : ""}${d.progress ? `\n${d.progress}` : ""}${d.error ? `\n${d.error}` : ""}`;
      if (c.action === "cancel") {
        if (j.actor !== actor && actor !== String(this.ownerQQ))
          throw Error("仅发起人或主人可取消。");
        if (j.state === "sending")
          return "任务已进入群上传，发送结果可能已产生；不自动重发，也不自动撤回。";
        if (!active.includes(j.state)) return "该任务已结束，无需取消。";
        this.mark(j, "cancelled");
        await this.stop(j);
        if (!this.ready) {
          this.mark(j, "cancel_unknown");
          return "停止下载尚未确认，将暂停引擎恢复检查；不会发送此任务。";
        }
        return "已取消磁力任务 " + j.id;
      }
      if (c.action === "select") {
        if (j.actor !== actor) throw Error("请由原发起人选择文件。");
        if (j.state !== "choose" || this.now() - j.updated > 600000)
          throw Error("选文件已过期或任务不处于待选状态。");
        const f = d.files?.find((f) => f.index === c.index);
        if (!f) throw Error("文件编号无效。");
        await this.begin(j, f);
        return "已选择 " + f.name + "，后台下载完成后发到本群。";
      }
      throw Error("磁力指令无效。");
    }
    if (!this.ready) throw Error("磁力引擎暂未就绪，请稍后再试。");
    const prior = this.db
      .prepare("SELECT * FROM jobs WHERE g=? AND source=?")
      .get(g, source);
    if (prior)
      return "这条请求已受理：" + prior.id + "，请查询进度，不会重复下载。";
    if (
      this.db
        .prepare(
          "SELECT 1 FROM jobs WHERE state IN ('preparing','metadata','choose','downloading','sending')",
        )
        .get()
    )
      throw Error("磁力引擎已有一个任务，请完成或取消后再试。");
    if (
      this.db
        .prepare("SELECT count(*) n FROM jobs WHERE actor=? AND created>?")
        .get(actor, this.now() - 3600000).n >= 3
    )
      throw Error("磁力下载每人每小时最多3次，请稍后再试。");
    this.cleanup();
    if (this.usage() + MAGNET_MAX_BYTES + 33554432 > 12_000_000_000)
      throw Error("磁力缓存额度已满，旧文件保留7天后清理。");
    const disk = fs.statfsSync(this.root);
    if (disk.bavail * disk.bsize < 3_000_000_000)
      throw Error("磁力下载磁盘余量不足。");
    const id = "BT-" + randomBytes(8).toString("hex"),
      dir = this.dir(id);
    fs.mkdirSync(dir, { mode: 0o2750 });
    fs.chownSync(dir, this.uid, 1000);
    fs.chmodSync(dir, 0o2750);
    this.db
      .prepare("INSERT INTO jobs VALUES(?,?,?,?,?,NULL,NULL,?,?,?,?)")
      .run(
        id,
        g,
        actor,
        source,
        c.hash,
        "preparing",
        this.now(),
        this.now(),
        "{}",
      );
    const j = this.row(id);
    try {
      let cached = null;
      try {
        cached = this.metadataCache?.get(c.hash) || null;
      } catch {
        this.log("缓存读取未确认，使用网络解析", id);
      }
      const options = {
        dir,
        "pause-metadata": "true",
        "bt-save-metadata": "true",
        "bt-tracker": TRUSTED_BT_TRACKERS.join(","),
        "seed-time": "0",
        "file-allocation": "none",
        "check-integrity": "true",
      };
      if (cached)
        this.mark(j, "preparing", {
          metadataSource: "cache",
          directCachedTorrent: true,
        });
      const gid = cached
        ? await this.rpc("addTorrent", [
            cached.buffer.toString("base64"),
            [],
            { ...options, pause: "true", "bt-exclude-tracker": "*" },
          ])
        : await this.rpc("addUri", [[c.uri], options]);
      if (!gidOk(gid)) throw Error("引擎未返回任务编号");
      if (this.row(id).state !== "preparing") {
        try {
          await this.rpc("forceRemove", [gid]);
        } catch {
          this.ready = false;
        }
        return "此磁力任务已取消，未开始文件下载。";
      }
      this.db
        .prepare("UPDATE jobs SET gid=?,state='metadata' WHERE id=?")
        .run(gid, id);
      if (cached) this.log("命中已校验元数据缓存", id);
      else this.startOnline(this.row(id));
    } catch {
      this.mark(this.row(id), "failed", {
        error: "磁力提交结果未确认，请发新请求前先取消/检查引擎。",
      });
      this.ready = false;
      throw Error("磁力提交未确认，引擎将暂停并检查，未声称下载成功。");
    }
    return `磁力任务已受理：${id}\n${JSON.parse(this.row(id).data).metadataSource === "cache" ? "已命中校验后的元数据，正在准备文件列表" : "正在获取资源信息"}；多文件会先让你选择。\n查进度：下载进度 ${id}\n取消：取消下载 ${id}`;
  }
  startOnline(j) {
    if (!this.metadataResolver) return;
    const entry = { controller: new AbortController(), result: null };
    this.online.set(j.id, entry);
    // No DB mutations in background callbacks; tick is the sole adoption authority.
    Promise.resolve().then(() => this.metadataResolver(j.hash, {
      signal: entry.controller.signal,
    })).then(result => {
      if (!entry.controller.signal.aborted && result)
        entry.result = parseTorrent(result.buffer, j.hash);
    }).catch(() => this.log("在线元数据未取得，公共BT解析继续", j.id));
  }
  cancelOnline(id) {
    this.online.get(id)?.controller.abort();
    this.online.delete(id);
  }
  async adoptOnline(j) {
    const entry = this.online.get(j.id);
    if (!entry?.result) return false;
    const result = parseTorrent(entry.result.buffer, j.hash);
    this.cancelOnline(j.id);
    // The engine is dedicated and globally single-job. Pause first to close the
    // race where aria2 creates a content child between tellStatus and removal.
    if (JSON.parse(j.data).backend === "proxy") await this.proxy.reset();
    await this.rpc("forcePauseAll");
    for (const item of [
      ...(await this.rpc("tellActive")),
      ...(await this.rpc("tellWaiting", [0, 1000])),
    ]) {
      if (!gidOk(item.gid)) throw Error("磁力引擎任务编号异常。");
      await this.rpc("forceRemove", [item.gid]);
    }
    let stopped = false;
    for (let i = 0; i < 30; i++) {
      if (!(await this.rpc("tellActive")).length &&
          !(await this.rpc("tellWaiting", [0, 1000])).length) { stopped = true; break; }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    if (!stopped) { this.ready = false; throw Error("磁力原任务停止未确认，未加载在线元数据。"); }
    if (this.closed || this.row(j.id).state !== "metadata" || !this.allowed(j.g)) return true;
    let gid;
    try { gid = await this.rpc("addTorrent", [result.buffer.toString("base64"), [], {
      dir: this.dir(j.id), pause: "true", "pause-metadata": "true", "bt-save-metadata": "true",
      "bt-exclude-tracker": "*", "bt-tracker": TRUSTED_BT_TRACKERS.join(","),
      "seed-time": "0", "file-allocation": "none", "check-integrity": "true",
    }]); } catch { this.ready = false; throw Error("磁力在线元数据加载未确认。"); }
    if (!gidOk(gid)) { this.ready = false; throw Error("磁力在线元数据加载未确认。"); }
    if (this.closed || this.row(j.id).state !== "metadata" || !this.allowed(j.g)) {
      await this.rpc("forceRemove", [gid]); return true;
    }
    this.db.prepare("UPDATE jobs SET gid=?,child=NULL WHERE id=?").run(gid, j.id);
    this.mark(this.row(j.id), "metadata", { backend: "direct", metadataSource: "torbox",
      directCachedTorrent: true, metadataStarted: this.now() });
    try { this.metadataCache?.put(result.buffer, j.hash); }
    catch { this.log("在线元数据缓存写入未确认，继续当前任务", j.id); }
    this.log("采用在线元数据，原BT任务已停止", j.id);
    return true;
  }
  async begin(j, f) {
    if (f.length < 1 || f.length > MAGNET_MAX_BYTES)
      throw Error("所选文件超过2GB或大小无效，请选择其他文件。");
    if (!supportedName(f.name))
      throw Error(
        "首版暂不支持所选文件类型，请选择压缩包、常见文档、图片、音视频或安装包。",
      );
    if (!this.allowed(j.g)) throw Error("当前群权限已变化。");
    await this.engineCall(j, "changeOption", [
      j.child,
      { "select-file": String(f.index), "seed-time": "0" },
    ]);
    if (this.row(j.id).state !== "choose" || !this.allowed(j.g))
      throw Error("文件选择已取消或会话权限变化。");
    const started = this.now(),
      data = JSON.parse(j.data || "{}");
    this.mark(j, "downloading", {
      selected: f,
      started,
      lastProgressAt: started,
      lastCompletedLength: 0,
      downloadDeadlineAt:
        data.downloadDeadlineAt ?? started + MAGNET_DOWNLOAD_LIMIT,
    });
    await this.engineCall(this.row(j.id), "unpause", [j.child]);
  }
  async tick() {
    if (this.working || this.closed) return;
    this.working = true;
    try {
      if (!this.ready) {
        await this.initialize();
        return;
      }
      this.cleanup();
      for (let j of this.db
        .prepare(
          "SELECT * FROM jobs WHERE state IN ('metadata','choose','downloading')",
        )
        .all()) {
        try {
          if (!this.allowed(j.g)) {
            this.mark(j, "cancelled");
            await this.stop(j);
            continue;
          }
          if (j.state === "metadata" && await this.adoptOnline(j)) {
            j = this.row(j.id);
            if (j.state !== "metadata" || !this.allowed(j.g)) continue;
          }
          if (j.state === "choose") {
            if (this.now() - j.updated > 600000) {
              this.mark(j, "cancelled");
              await this.stop(j);
              await this.note(
                j,
                `${j.id} 选择超时，已停止；需要时请发新请求。`,
              );
            }
            continue;
          }
          let s = await this.engineCall(j, "tellStatus", [
            j.state === "metadata" ? j.gid : j.child,
          ]);
          if (this.row(j.id).state !== j.state) continue;
          let timing = JSON.parse(j.data);
          const now = this.now();
          if (j.state === "downloading") {
            const completed =
              Number(
                s.files?.find((x) => Number(x.index) === timing.selected?.index)
                  ?.completedLength,
              ) || 0;
            const checking =
              s.verifyIntegrityPending === true ||
              s.verifyIntegrityPending === "true";
            // Active byte flow and hash checking must not look stalled while a large piece is unfinished.
            if (
              Number(s.downloadSpeed) > 0 ||
              completed > Number(timing.lastCompletedLength || 0) ||
              checking
            ) {
              this.mark(j, "downloading", {
                lastProgressAt: now,
                lastCompletedLength: Math.max(
                  completed,
                  Number(timing.lastCompletedLength || 0),
                ),
              });
              j = this.row(j.id);
              timing = JSON.parse(j.data);
            }
          }
          const totalDeadline =
            timing.downloadDeadlineAt ??
            (timing.started || j.created) + MAGNET_DOWNLOAD_LIMIT;
          const reason =
            j.state === "metadata"
              ? now - (timing.metadataStarted || j.created) >=
                MAGNET_NETWORK_TIMEOUT
                ? "metadata"
                : null
              : now >= totalDeadline
                ? "total"
                : now -
                      (timing.lastProgressAt || timing.started || j.created) >=
                    MAGNET_NETWORK_TIMEOUT
                  ? "idle"
                  : null;
          if (
            reason &&
            !(j.state === "metadata"
              ? s.followedBy?.length ||
                (timing.directCachedTorrent && s.status === "paused")
              : s.status === "complete")
          ) {
            // The 60-minute file deadline is shared across both engines, never reset by retry.
            if (reason !== "total" && (await this.retryTimeout(j))) continue;
            const detail =
              reason === "total"
                ? "文件下载达到60分钟总上限"
                : reason === "metadata"
                  ? "解析等待1分钟仍未取得元数据"
                  : "连续1分钟无下载进度";
            throw Error(
              `磁力${timing.proxyAttempt ? "代理重试后仍" : ""}${detail}，已停止；不会继续重试。`,
            );
          }
          if (j.state === "metadata") {
            if (JSON.parse(j.data).directCachedTorrent) {
              if (
                s.status !== "paused" ||
                String(s.infoHash || "").toLowerCase() !== j.hash
              )
                throw Error("元数据缓存内容任务未安全暂停或哈希不符。");
              this.db
                .prepare("UPDATE jobs SET child=? WHERE id=?")
                .run(j.gid, j.id);
              j = this.row(j.id);
            } else {
              if (!s.followedBy?.length) {
                if (["error", "removed"].includes(s.status))
                  throw Error("磁力资源信息获取失败。");
                continue;
              }
              if (s.followedBy.length !== 1 || !gidOk(s.followedBy[0]))
                throw Error("磁力子任务异常。");
              this.db
                .prepare("UPDATE jobs SET child=? WHERE id=?")
                .run(s.followedBy[0], j.id);
              j = this.row(j.id);
              s = await this.engineCall(j, "tellStatus", [j.child]);
            }
            if (
              s.status !== "paused" ||
              path.resolve(s.dir) !== this.workDir(j)
            )
              throw Error("引擎未安全暂停文件任务。");
            if (
              !Number.isSafeInteger(Number(s.pieceLength)) ||
              Number(s.pieceLength) < 1 ||
              Number(s.pieceLength) > 16777216
            )
              throw Error("此资源分块过大，首版不予下载。");
            const files = validateBtFiles(s.files, this.workDir(j));
            if (this.metadataCache && !JSON.parse(j.data).directCachedTorrent) {
              try {
                const bytes =
                  JSON.parse(j.data).backend === "proxy"
                    ? await this.proxy.readMetadata(j)
                    : readTorrentFile(
                        path.join(this.workDir(j), j.hash + ".torrent"),
                      );
                this.metadataCache.put(bytes, j.hash);
                this.log("已缓存校验后的元数据", j.id);
              } catch {
                this.log("元数据缓存写入未确认，正常流程继续", j.id);
              }
              if (this.row(j.id).state !== "metadata" || !this.allowed(j.g))
                continue;
            }
            this.cancelOnline(j.id);
            this.mark(j, "choose", { files });
            j = this.row(j.id);
            const savedSelection = JSON.parse(j.data).retrySelection;
            const previous =
              savedSelection &&
              files.find(
                (f) =>
                  path.relative(this.workDir(j), f.path) ===
                    savedSelection.relative &&
                  f.length === savedSelection.length,
              );
            if (savedSelection && !previous)
              throw Error("磁力代理资源与原选择不一致，未下载。");
            if (files.length === 1 || previous) {
              await this.begin(j, previous || files[0]);
              await this.note(
                j,
                `${j.id} 开始下载：${(previous || files[0]).name}`,
              );
            } else
              await this.note(
                j,
                `${j.id} 请选择一个文件（10分钟内，需真实艾特）：\n` +
                  files
                    .map(
                      (f) =>
                        `${f.index}、${f.name} (${(f.length / 1e6).toFixed(1)}MB)${f.length > MAGNET_MAX_BYTES ? " 超2GB" : ""}`,
                    )
                    .join("\n") +
                  `\n发送：选择下载 ${j.id} 文件编号`,
              );
            continue;
          }
          const data = JSON.parse(j.data),
            f = data.selected;
          this.mark(j, "downloading", {
            progress: `${((Number(s.files?.find((x) => Number(x.index) === f.index)?.completedLength || 0) / Math.max(1, f.length)) * 100).toFixed(1)}%｜${(Number(s.downloadSpeed) / 1e6).toFixed(2)}MB/s`,
          });
          if (["error", "removed"].includes(s.status))
            throw Error("磁力下载失败或被移除。");
          if (s.status !== "complete") continue;
          if (data.backend === "proxy") await this.proxy.reset(); // Stop all proxy traffic before hashing/upload.
          const actual = validateBtFiles(s.files, this.workDir(j)).find(
            (x) => x.index === f.index,
          );
          const original = s.files.find((x) => Number(x.index) === f.index);
          if (
            !actual ||
            actual.path !== f.path ||
            Number(original.completedLength) !== f.length ||
            s.verifyIntegrityPending === "true" ||
            s.verifyIntegrityPending === true
          )
            throw Error("所选文件尚未完整校验。");
          for (let p = f.path; p !== this.workDir(j); p = path.dirname(p))
            if (fs.lstatSync(p).isSymbolicLink()) throw Error("产物路径异常。");
          const st = fs.lstatSync(f.path);
          if (
            !st.isFile() ||
            st.size !== f.length ||
            fs.realpathSync(f.path) !== f.path
          )
            throw Error("产物文件大小或路径异常。");
          verifyBtType(f.path);
          fs.chownSync(f.path, -1, 1000);
          fs.chmodSync(f.path, 0o640);
          const hash = createHash("sha256");
          for await (const chunk of fs.createReadStream(f.path))
            hash.update(chunk);
          const sha = hash.digest("hex");
          if (!this.allowed(j.g) || this.row(j.id).state !== "downloading")
            continue;
          this.mark(this.row(j.id), "sending");
          // Persist before external write: a crash after QQ accepted the file must not resend it.
          try {
            const receipt = await this.send({
              key: "group:" + j.g,
              kind: "file",
              file: f.path,
              filename: f.name,
              title: f.name,
              id: j.id,
            });
            this.mark(
              this.row(j.id),
              receipt?.verified ? "sent" : "unverified",
              { sha256: sha },
            );
            await this.note(
              j,
              `${j.id} ${receipt?.verified ? "文件已发送到本群" : "上传已受理，群文件回执未确认，请检查群文件；不自动重发"}。\n${f.name}\nSHA-256：${sha}`,
            );
          } catch {
            this.mark(this.row(j.id), "send_unknown");
            await this.note(j, j.id + " 群发送结果未确认，不会自动重发。");
          }
        } catch (error) {
          j = this.row(j.id);
          if (!active.includes(j.state)) continue;
          this.mark(this.row(j.id), "failed", {
            error: /磁力|资源|文件|产物|引擎|分块/.test(error.message)
              ? error.message
              : "磁力处理失败，未发送。",
          });
          await this.stop(this.row(j.id));
          await this.note(
            j,
            j.id + "：" + JSON.parse(this.row(j.id).data).error,
          );
        }
      }
    } finally {
      this.working = false;
    }
  }
  close() {
    this.closed = true;
    for (const id of this.online.keys()) this.cancelOnline(id);
    clearInterval(this.timer);
    if (this.working) throw Error("任务仍在处理中");
    this.db.close();
  }
}
