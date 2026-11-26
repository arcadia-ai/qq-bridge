import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";

export const MAX_TORRENT_BYTES = 16 * 1024 * 1024;
const HASH = /^[a-f0-9]{40}$/;
const TTL = 7 * 86400000;
const MAX_CACHE_BYTES = 64 * 1024 * 1024;
const MAX_ENTRIES = 256;
const invalid = () => Error("种子元数据无效或超出首版限制。");

// Preserve the exact info bytes: re-encoding this dictionary may change a v1 infohash.
export function parseTorrent(input, expectedHash = null) {
  const bytes = Buffer.from(input);
  if (!bytes.length || bytes.length > MAX_TORRENT_BYTES) throw invalid();
  let nodes = 0,
    rawInfo;
  function decode(i = 0, depth = 0) {
    if (depth > 32 || ++nodes > 250000 || i >= bytes.length) throw invalid();
    const t = bytes[i];
    if (t === 105) {
      const end = bytes.indexOf(101, i + 1);
      const text = bytes.toString("ascii", i + 1, end);
      if (end < 0 || !/^-?(0|[1-9]\d*)$/.test(text) || text === "-0")
        throw invalid();
      const value = Number(text);
      if (!Number.isSafeInteger(value)) throw invalid();
      return [value, end + 1];
    }
    if (t === 100) {
      const out = Object.create(null);
      i++;
      while (bytes[i] !== 101) {
        const [key, next] = decode(i, depth + 1);
        if (!Buffer.isBuffer(key)) throw invalid();
        const k = key.toString("utf8");
        if (Object.hasOwn(out, k)) throw invalid();
        const start = next;
        let value;
        [value, i] = decode(next, depth + 1);
        out[k] = value;
        if (depth === 0 && k === "info") rawInfo = bytes.subarray(start, i);
      }
      return [out, i + 1];
    }
    if (t === 108) {
      const out = [];
      i++;
      while (bytes[i] !== 101) {
        let value;
        [value, i] = decode(i, depth + 1);
        out.push(value);
      }
      return [out, i + 1];
    }
    const colon = bytes.indexOf(58, i),
      text = bytes.toString("ascii", i, colon);
    if (colon < 0 || !/^(0|[1-9]\d*)$/.test(text)) throw invalid();
    const length = Number(text),
      end = colon + 1 + length;
    if (!Number.isSafeInteger(length) || end > bytes.length) throw invalid();
    return [bytes.subarray(colon + 1, end), end];
  }
  const [torrent, end] = decode();
  if (end !== bytes.length || !rawInfo || !torrent?.info) throw invalid();
  const hash = createHash("sha1").update(rawInfo).digest("hex");
  if (
    expectedHash !== null &&
    (!HASH.test(expectedHash) || hash !== expectedHash)
  )
    throw Error("种子元数据哈希不匹配。");
  const info = torrent.info;
  if (info.private === 1) throw Error("首版元数据缓存仅接收公开种子。");
  if (info["meta version"]) throw invalid();
  function name(value) {
    if (!Buffer.isBuffer(value) || !value.length) throw invalid();
    const s = value.toString("utf8");
    if (s === "." || s === ".." || /[\\/:\x00-\x1f\x7f]/.test(s))
      throw invalid();
    return s;
  }
  const rootName = name(info["name.utf-8"] || info.name),
    seen = new Set();
  const source = info.files || [{ length: info.length, path: [] }];
  if (!Array.isArray(source) || !source.length || source.length > 50)
    throw invalid();
  const files = source.map((file, index) => {
    if (
      !Number.isSafeInteger(file.length) ||
      file.length < 0 ||
      file["symlink path"] ||
      file.attr?.includes?.(108)
    )
      throw invalid();
    const parts = info.files ? file["path.utf-8"] || file.path : [];
    if (
      !Array.isArray(parts) ||
      (info.files && !parts.length) ||
      parts.length > 8
    )
      throw invalid();
    const relative = [rootName, ...parts.map(name)].join("/");
    if (seen.has(relative)) throw invalid();
    seen.add(relative);
    return { index: index + 1, relative, length: file.length };
  });
  const totalBytes = files.reduce((n, f) => n + f.length, 0),
    pieceLength = info["piece length"];
  if (
    !Number.isSafeInteger(totalBytes) ||
    totalBytes < 1 ||
    !Number.isSafeInteger(pieceLength) ||
    pieceLength < 1 ||
    pieceLength > 16 * 1024 * 1024 ||
    !Buffer.isBuffer(info.pieces) ||
    info.pieces.length !== Math.ceil(totalBytes / pieceLength) * 20
  )
    throw invalid();
  // Retain only info: never reuse embedded tracker, webseed, comment, magnet or local URL data.
  const buffer = Buffer.concat([
    Buffer.from("d4:info"),
    rawInfo,
    Buffer.from("e"),
  ]);
  return { hash, buffer, files, totalBytes, pieceLength };
}
export function readTorrentFile(file) {
  const fd = fs.openSync(
    file,
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0),
  );
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size < 1 || st.size > MAX_TORRENT_BYTES)
      throw invalid();
    const b = Buffer.alloc(st.size);
    let n = 0;
    while (n < b.length) {
      const got = fs.readSync(fd, b, n, b.length - n, null);
      if (!got) throw invalid();
      n += got;
    }
    return b;
  } finally {
    fs.closeSync(fd);
  }
}
export class TorrentMetadataCache {
  constructor(dir, { now = Date.now } = {}) {
    this.dir = path.resolve(dir);
    this.now = now;
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    if (fs.realpathSync(this.dir) !== this.dir) throw invalid();
    fs.chmodSync(this.dir, 0o700);
  }
  file(hash) {
    if (!HASH.test(hash)) throw invalid();
    return path.join(this.dir, hash + ".torrent");
  }
  prune() {
    let bytes = 0,
      count = 0;
    for (const name of fs.readdirSync(this.dir)) {
      const normal = /^[a-f0-9]{40}\.torrent$/.test(name),
        temporary = /^[a-f0-9]{40}\.[a-f0-9]{12}\.tmp$/.test(name);
      if (!normal && !temporary) continue;
      const p = path.join(this.dir, name),
        st = fs.lstatSync(p);
      if (st.isSymbolicLink() || !st.isFile()) throw invalid();
      if (this.now() - st.mtimeMs > (temporary ? 86400000 : TTL)) {
        fs.unlinkSync(p);
        continue;
      }
      bytes += st.size;
      if (normal) count++;
    }
    return { bytes, count };
  }
  get(hash) {
    const p = this.file(hash);
    if (!fs.existsSync(p)) return null;
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink() || !st.isFile()) throw invalid();
    if (this.now() - st.mtimeMs > TTL) {
      fs.unlinkSync(p);
      return null;
    }
    const result = parseTorrent(readTorrentFile(p), hash);
    fs.utimesSync(p, new Date(this.now()), new Date(this.now()));
    return result;
  }
  put(bytes, expectedHash = null) {
    const result = parseTorrent(bytes, expectedHash),
      p = this.file(result.hash),
      usage = this.prune();
    const old = fs.existsSync(p) ? fs.lstatSync(p) : null;
    if (old?.isSymbolicLink() || (old && !old.isFile())) throw invalid();
    if (
      usage.bytes - (old?.size || 0) + result.buffer.length > MAX_CACHE_BYTES ||
      (!old && usage.count >= MAX_ENTRIES)
    )
      throw Error("种子元数据缓存额度已满。");
    const tmp = path.join(
      this.dir,
      result.hash + "." + randomBytes(6).toString("hex") + ".tmp",
    );
    try {
      fs.writeFileSync(tmp, result.buffer, { mode: 0o600, flag: "wx" });
      fs.renameSync(tmp, p);
      fs.chmodSync(p, 0o600);
      fs.utimesSync(p, new Date(this.now()), new Date(this.now()));
    } finally {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    }
    return result;
  }
  importFile(file, expectedHash = null) {
    return this.put(readTorrentFile(file), expectedHash);
  }
}
