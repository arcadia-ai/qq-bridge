import { spawn } from "node:child_process";
import { parseTorrent, MAX_TORRENT_BYTES } from "./magnet-metadata.mjs";

const ENDPOINT = "https://api.torbox.app/v1/api/torrents/magnettofile";
const MARKER = Buffer.from("\nBIGFISH_HTTP:");
const failure = (code) => Object.assign(Error("在线元数据服务暂未取得有效种子。"), { code });

// Fixed metadata-only endpoint. No cloud download API, auth, caller URL or global proxy.
export function requestTorbox(hash, { proxy = null, signal, run = spawn } = {}) {
  if (!/^[a-f0-9]{40}$/.test(hash)) return Promise.reject(failure("hash"));
  if (proxy && proxy !== "http://192.168.123.49:7890")
    return Promise.reject(failure("proxy"));
  if (signal?.aborted) return Promise.reject(failure("aborted"));
  return new Promise((resolve, reject) => {
    const args = ["--disable", "--silent", "--show-error", "--proto", "=https", "--max-redirs", "0",
      "--connect-timeout", "8", "--max-time", "22", "--max-filesize", String(MAX_TORRENT_BYTES),
      "--proxy", proxy || "", "--noproxy", "", "--request", "POST",
      "--header", "Content-Type: application/json", "--header", "Accept: application/x-bittorrent",
      "--user-agent", "BigfishMetadata/1.0", "--data-binary", "@-",
      "--write-out", "\nBIGFISH_HTTP:%{http_code}", ENDPOINT];
    const child = run("/usr/bin/curl", args, { stdio: ["pipe", "pipe", "ignore"] });
    const chunks = [];
    let size = 0, done = false;
    const finish = (err, result) => {
      if (done) return;
      done = true; clearTimeout(timer); signal?.removeEventListener("abort", abort);
      if (err) { child.kill("SIGKILL"); reject(err); } else resolve(result);
    };
    const abort = () => finish(failure("aborted"));
    const timer = setTimeout(() => finish(failure("network")), 24000);
    signal?.addEventListener("abort", abort, { once: true });
    child.on("error", () => finish(failure("network")));
    child.stdin.on("error", () => {});
    child.stdout.on("data", (b) => {
      size += b.length;
      if (size > MAX_TORRENT_BYTES + 32) finish(failure("size"));
      else chunks.push(b);
    });
    child.on("close", (code) => {
      if (done) return;
      if (code !== 0) return finish(failure(code === 63 ? "size" : "network"));
      const b = Buffer.concat(chunks), at = b.lastIndexOf(MARKER);
      if (at < 0) return finish(failure("protocol"));
      const status = b.subarray(at + MARKER.length).toString();
      if (status !== "200") return finish(failure(status === "429" ? "rate" : "http"));
      try { finish(null, parseTorrent(b.subarray(0, at), hash)); }
      catch { finish(failure("invalid")); }
    });
    child.stdin.end(JSON.stringify({ magnet: "magnet:?xt=urn:btih:" + hash }));
    if (signal?.aborted) abort();
  });
}

export function createMetadataResolver({ request = requestTorbox, now = Date.now, log = () => {},
  proxy = "http://192.168.123.49:7890" } = {}) {
  let busy = false, cooldown = 0;
  return async (hash, { signal } = {}) => {
    if (busy || now() < cooldown || signal?.aborted) return null;
    busy = true;
    try {
      for (const route of proxy ? [null, proxy] : [null]) {
        try {
          const result = await request(hash, { proxy: route, signal });
          // Revalidate injected implementations as well as the real response.
          const validated = parseTorrent(result.buffer, hash);
          log("在线元数据哈希校验通过", route ? "proxy" : "direct");
          return { ...validated, source: "torbox" };
        } catch (err) {
          if (err.code === "rate") cooldown = now() + 300000;
          if (signal?.aborted || err.code !== "network") break;
        }
      }
      log("在线元数据未命中，继续公共BT解析");
      return null;
    } finally { busy = false; }
  };
}
