// Reviewed 2026-11-13: XIU2/TrackersListCollection + ngosang/trackerslist.
// All entries passed synthetic announce checks from this server, direct and SOCKS5.
// Public tracker endpoints are an operator-controlled allowlist, never supplied by QQ/model text.
export const TRUSTED_BT_TRACKERS = Object.freeze([
  "http://tracker.renfei.net:8080/announce",
  "http://tracker.dler.com:6969/announce",
  "http://tracker.dler.org:6969/announce",
  "http://tracker2.dler.org:80/announce",
  "https://tracker.nekomi.cn:443/announce",
  "https://tracker.7471.top:443/announce",
  "https://tracker.pmman.tech:443/announce",
  "https://1.tracker.eu.org:443/announce",
  "https://1337.abcvg.info:443/announce",
  "https://tracker.yume-hatsuyuki.moe:443/announce",
  "http://tracker.dhitechnical.com:6969/announce",
  "udp://open.stealth.si:80/announce",
  "udp://open.demonii.com:1337/announce",
  "udp://open.ftorrent.com:443/announce",
  "udp://evan.im:6969/announce",
  "udp://bt-tracker.de:6969/announce",
]);
export function withTrustedTrackers(uri) {
  if (!/^magnet:\?xt=urn:btih:[a-f0-9]{40}$/.test(uri))
    throw Error("磁力基础链接无效。");
  return (
    uri +
    TRUSTED_BT_TRACKERS.map((url) => "&tr=" + encodeURIComponent(url)).join("")
  );
}
