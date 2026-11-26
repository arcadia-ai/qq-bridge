// Admin-only CLI; no QQ/MCP route accepts arbitrary paths or unverified metadata.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TorrentMetadataCache } from "../src/magnet-metadata.mjs";
const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const file = process.argv[2],
  expectedHash = process.argv[3] || null;
if (!file)
  throw Error(
    "用法：node scripts/import-magnet-metadata.mjs /绝对路径/样本.torrent [期望哈希]",
  );
const cache = new TorrentMetadataCache(path.join(root, "magnet/metadata"));
const r = cache.importFile(path.resolve(file), expectedHash);
console.log(
  JSON.stringify({
    imported: true,
    hash: r.hash,
    fileCount: r.files.length,
    totalBytes: r.totalBytes,
  }),
);
