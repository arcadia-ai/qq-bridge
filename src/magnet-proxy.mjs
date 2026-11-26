import { parseTorrent, MAX_TORRENT_BYTES } from "./magnet-metadata.mjs";
import {
  withTrustedTrackers,
  TRUSTED_BT_TRACKERS,
} from "./magnet-trackers.mjs";
import fs from "node:fs";
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { normalizeMagnet, validateBtFiles } from "./magnet-service.mjs";

const run = promisify(execFile);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const BASE = "http://127.0.0.1:16810";
const FILTER = "/srv/dsh-qq/magnet/proxy-engine/ipfilter.dat";
const preferences = {
  announce_to_all_trackers: true,
  announce_to_all_tiers: true,
  max_concurrent_http_announces: 4,
  proxy_type: "SOCKS5",
  proxy_ip: "192.168.123.49",
  proxy_port: 7890,
  proxy_auth_enabled: false,
  proxy_hostname_lookup: true,
  proxy_bittorrent: true,
  proxy_peer_connections: true,
  proxy_misc: true,
  proxy_rss: true,
  ip_filter_enabled: true,
  ip_filter_path: FILTER,
  ip_filter_trackers: true,
  dht: true,
  pex: true,
  lsd: false,
  upnp: false,
  random_port: false,
  listen_port: 16891,
  dl_limit: 8 * 1024 * 1024,
  up_limit: 128 * 1024,
  max_connec: 30,
  max_connec_per_torrent: 30,
  max_ratio: 0,
  max_ratio_enabled: true,
  max_ratio_act: 0,
  queueing_enabled: false,
  preallocate_all: false,
  incomplete_files_ext: false,
  auto_tmm_enabled: false,
  autorun_enabled: false,
  autorun_on_torrent_added_enabled: false,
  rss_processing_enabled: false,
  rss_auto_downloading_enabled: false,
};
// libtorrent bootstrap DNS may use the OS resolver even with SOCKS hostname lookup.
// Resolve only this fixed public name before launch, into a worker-only hosts mount.
export async function prepareProxyHosts({
  resolve = lookup,
  file = "/srv/dsh-qq/magnet/proxy-hosts",
} = {}) {
  const blocked = new BlockList();
  for (const [network, bits] of [
    ["0.0.0.0", 8],
    ["10.0.0.0", 8],
    ["100.64.0.0", 10],
    ["127.0.0.0", 8],
    ["169.254.0.0", 16],
    ["172.16.0.0", 12],
    ["192.0.0.0", 24],
    ["192.0.2.0", 24],
    ["192.168.0.0", 16],
    ["198.18.0.0", 15],
    ["198.51.100.0", 24],
    ["203.0.113.0", 24],
    ["224.0.0.0", 4],
    ["240.0.0.0", 4],
  ])
    blocked.addSubnet(network, bits, "ipv4");
  const values = await resolve("dht.libtorrent.org", { family: 4, all: true });
  const ips = [...new Set(values.map((x) => x.address))].filter(
    (ip) => isIP(ip) === 4 && !blocked.check(ip, "ipv4"),
  );
  if (!ips.length) throw Error("磁力备用DHT解析无有效公网地址。");
  if (fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink())
    throw Error("磁力备用解析文件无效。");
  fs.writeFileSync(
    file,
    "127.0.0.1 localhost\n::1 localhost\n" +
      ips.map((ip) => ip + " dht.libtorrent.org").join("\n") +
      "\n",
    { mode: 0o644 },
  );
}
const childGid = (j) =>
  j.gid.slice(0, 15) + (parseInt(j.gid[15], 16) ^ 1).toString(16);

// A dedicated, on-demand worker: no global proxy changes, no saved task resumes.
export function createQbitProxy({
  credentialFile,
  root,
  uid,
  fetcher = fetch,
  control = async (action) => {
    await run("/usr/bin/systemctl", [action, "bigfish-qbit-proxy.service"], {
      timeout: 30000,
      maxBuffer: 65536,
    });
  },
  wait = sleep,
  prepareHosts = prepareProxyHosts,
} = {}) {
  const out = path.resolve(root);
  let cookie = "",
    serial = Promise.resolve();
  const ordered = (fn) => {
    const p = serial.then(fn);
    serial = p.catch(() => {});
    return p;
  };
  const validJob = (j) => {
    if (
      !/^BT-[a-f0-9]{16}$/.test(j.id) ||
      !/^[a-f0-9]{40}$/.test(j.hash) ||
      !/^[a-f0-9]{16}$/.test(j.gid)
    )
      throw Error("磁力备用任务标识无效。");
    const dir = path.join(out, j.id, "proxy");
    if (fs.realpathSync(dir) !== dir) throw Error("磁力备用目录无效。");
    return dir;
  };
  async function request(endpoint, params = null, json = true) {
    const r = await fetcher(BASE + "/api/v2/" + endpoint, {
      method: params ? "POST" : "GET",
      headers: {
        referer: BASE + "/",
        ...(params && !(params instanceof FormData)
          ? { "content-type": "application/x-www-form-urlencoded" }
          : {}),
        ...(cookie ? { cookie } : {}),
      },
      ...(params
        ? {
            body:
              params instanceof FormData
                ? params
                : new URLSearchParams(params).toString(),
          }
        : {}),
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
    if (!r.ok) throw Error("磁力备用引擎动作未确认。");
    if (json === "bytes") {
      if (Number(r.headers.get("content-length") || 0) > MAX_TORRENT_BYTES)
        throw Error("种子元数据过大。");
      let bytes;
      if (r.body?.getReader) {
        const reader = r.body.getReader(),
          chunks = [];
        let length = 0;
        try {
          while (true) {
            const item = await reader.read();
            if (item.done) break;
            length += item.value.byteLength;
            if (length > MAX_TORRENT_BYTES) {
              await reader.cancel();
              throw Error("种子元数据过大。");
            }
            chunks.push(Buffer.from(item.value));
          }
          bytes = Buffer.concat(chunks, length);
        } finally {
          reader.releaseLock();
        }
      } else bytes = Buffer.from(await r.arrayBuffer());
      if (bytes.length > MAX_TORRENT_BYTES) throw Error("种子元数据过大。");
      return bytes;
    }
    return json ? await r.json() : await r.text();
  }
  async function login() {
    const c = JSON.parse(fs.readFileSync(credentialFile, "utf8"));
    const r = await fetcher(BASE + "/api/v2/auth/login", {
      method: "POST",
      headers: {
        referer: BASE + "/",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        username: c.username,
        password: c.password,
      }).toString(),
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    if (!r.ok || (await r.text()) !== "Ok.")
      throw Error("磁力备用引擎认证未确认。");
    cookie = (r.headers.get("set-cookie") || "").split(";")[0];
    if (!/^SID=.+/.test(cookie)) throw Error("磁力备用引擎会话无效。");
  }
  async function list(j) {
    validJob(j);
    const items = await request("torrents/info?hashes=" + j.hash);
    if (!Array.isArray(items) || items.length > 1)
      throw Error("磁力备用任务响应异常。");
    const t = items[0];
    if (t && (t.hash !== j.hash || path.resolve(t.save_path) !== validJob(j)))
      throw Error("磁力备用任务路径或哈希不符。");
    return t;
  }
  async function files(j) {
    const raw = await request("torrents/files?hash=" + j.hash);
    if (!Array.isArray(raw)) throw Error("磁力备用文件清单无效。");
    const values = raw.map((f, i) => ({
      index: String(i + 1),
      path: path.resolve(validJob(j), String(f.name)),
      length: String(f.size),
      completedLength: String(
        Number(f.progress) === 1
          ? Number(f.size)
          : Math.floor(Number(f.size) * Number(f.progress || 0)),
      ),
      priority: Number(f.priority),
    }));
    if (values.length) validateBtFiles(values, validJob(j));
    return values;
  }
  return {
    uid,
    reset: () =>
      ordered(async () => {
        await control("stop");
        cookie = "";
      }),
    start: (j, { valid = () => true, torrentBuffer = null } = {}) =>
      ordered(async () => {
        validJob(j);
        const cached = torrentBuffer
          ? parseTorrent(torrentBuffer, j.hash)
          : null;
        try {
          if (!valid()) throw Error("磁力备用重试已取消。");
          await prepareHosts();
          if (!valid()) throw Error("磁力备用重试已取消。");
          await control("start");
          let last;
          for (let i = 0; i < 15; i++) {
            try {
              await login();
              last = null;
              break;
            } catch (error) {
              last = error;
              await wait(200);
            }
          }
          if (last) throw Error("磁力备用引擎启动未确认。");
          // Verify 4.6's string-valued proxy API instead of relying on older wiki numeric examples.
          await request(
            "app/setPreferences",
            { json: JSON.stringify(preferences) },
            false,
          );
          const p = await request("app/preferences");
          for (const k of [
            "announce_to_all_trackers",
            "announce_to_all_tiers",
            "max_concurrent_http_announces",
            "proxy_type",
            "proxy_ip",
            "proxy_port",
            "proxy_hostname_lookup",
            "proxy_bittorrent",
            "proxy_peer_connections",
            "ip_filter_enabled",
            "ip_filter_path",
            "ip_filter_trackers",
            "lsd",
            "upnp",
            "dl_limit",
            "up_limit",
          ])
            if (p[k] !== preferences[k])
              throw Error("磁力备用代理隔离配置未确认。");
          if ((await request("torrents/info")).length)
            throw Error("磁力备用引擎存在旧任务，未重试。");
          if (!valid()) throw Error("磁力备用重试已取消。");
          const fields = {
            savepath: validJob(j),
            paused: cached ? "true" : "false",
            stopCondition: "MetadataReceived",
            contentLayout: "Original",
            autoTMM: "false",
            skip_checking: "false",
            ratioLimit: "0",
            seedingTimeLimit: "0",
            dlLimit: String(8 * 1024 * 1024),
            upLimit: String(128 * 1024),
          };
          let payload;
          if (cached) {
            payload = new FormData();
            for (const [k, v] of Object.entries(fields)) payload.append(k, v);
            payload.append(
              "torrents",
              new Blob([cached.buffer]),
              "metadata.torrent",
            );
          } else
            payload = {
              ...fields,
              urls: withTrustedTrackers(
                normalizeMagnet("magnet:?xt=urn:btih:" + j.hash).uri,
              ),
            };
          const result = await request("torrents/add", payload, false);
          if (result !== "Ok.") throw Error("磁力备用提交未确认。");
          if (cached) {
            let registered = false;
            for (let i = 0; i < 15; i++) {
              if (await list(j)) {
                registered = true;
                break;
              }
              await wait(100);
            }
            if (!registered || !valid())
              throw Error("缓存种子暂停载入未确认。");
            await request(
              "torrents/addTrackers",
              { hash: j.hash, urls: TRUSTED_BT_TRACKERS.join("\n") },
              false,
            );
          }
        } catch {
          await control("stop");
          cookie = "";
          throw Error("磁力备用重试启动失败，未继续下载。");
        }
      }),
    async readMetadata(j) {
      if (!(await list(j))) throw Error("种子元数据尚未取得。");
      return parseTorrent(
        await request("torrents/export?hash=" + j.hash, null, "bytes"),
        j.hash,
      ).buffer;
    },
    async rpc(j, method, params = []) {
      const t = await list(j);
      if (method === "tellStatus") {
        if (!t) return j.child ? { status: "error" } : { status: "active" };
        if (["error", "missingFiles", "unknown"].includes(t.state))
          return { status: "error" };
        const f = await files(j);
        if (!f.length) return { status: "active" };
        const paused = /^(paused|stopped)/.test(t.state);
        if (params[0] === j.gid)
          return paused
            ? { status: "complete", followedBy: [childGid(j)] }
            : { status: "active" };
        const selected = JSON.parse(j.data || "{}").selected;
        const complete =
          selected &&
          Number(t.amount_left) === 0 &&
          Number(t.progress) === 1 &&
          !/checking|moving|meta/i.test(t.state) &&
          f.find((x) => Number(x.index) === selected.index)?.completedLength ===
            String(selected.length);
        if (complete)
          await request("torrents/pause", { hashes: j.hash }, false);
        const properties = await request("torrents/properties?hash=" + j.hash);
        return {
          status: complete ? "complete" : paused ? "paused" : "active",
          dir: validJob(j),
          files: f,
          pieceLength: String(properties.piece_size),
          downloadSpeed: String(t.dlspeed || 0),
          verifyIntegrityPending: /checking/i.test(t.state),
        };
      }
      if (!t || !/^(paused|stopped)/.test(t.state))
        throw Error("磁力备用任务未安全暂停。");
      if (method === "changeOption") {
        const f = await files(j),
          index = Number(params[1]?.["select-file"]);
        if (!Number.isSafeInteger(index) || !f[index - 1])
          throw Error("磁力备用文件编号无效。");
        await request(
          "torrents/filePrio",
          { hash: j.hash, id: f.map((_, i) => i).join("|"), priority: "0" },
          false,
        );
        await request(
          "torrents/filePrio",
          { hash: j.hash, id: String(index - 1), priority: "1" },
          false,
        );
        const check = await files(j);
        if (check.some((x, i) => x.priority !== (i === index - 1 ? 1 : 0)))
          throw Error("磁力备用文件选择未确认。");
        return "OK";
      }
      if (method === "unpause") {
        const f = await files(j),
          selected = JSON.parse(j.data || "{}").selected;
        if (
          !selected ||
          f.filter((x) => x.priority > 0).length !== 1 ||
          Number(f.find((x) => x.priority > 0).index) !== selected.index
        )
          throw Error("磁力备用文件范围未确认。");
        await request("torrents/resume", { hashes: j.hash }, false);
        return "OK";
      }
      throw Error("磁力备用引擎动作不支持。");
    },
  };
}
