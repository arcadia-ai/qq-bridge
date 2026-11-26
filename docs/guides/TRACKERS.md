# 受信Tracker清单与服务器实测

## 来源
- https://github.com/XIU2/TrackersListCollection （best.txt）
- https://github.com/ngosang/trackerslist （trackers_best.txt）

列表只作为候选数据，不执行远程脚本、不盲目全量自动更新。实际版本的原文SHA-256和探测报告保存于服务器私有infra/magnet-v1/tracker-collection，公开来源可自行核对。

## 选择结果
本轮检查42个不同端点的直连与SOCKS5两条路径（共84项）。完整Tracker announce响应通过51项，其中24个端点双路径均通过，选入16条；失败、超时、TLS证书异常、无效响应未纳入。部分其他端点虽可用，本轮为限制广播数量未全部加入。

“国内可用”表示从这台家用服务器当前网络实测可达，不保证全中国运营商线路、未来永久可用，也不表示运营方一定在中国境内。

测试日期UTC：2026-11-13T10:28:44.257284+00:00

探测使用自行生成的非敏感fixture hash、event=stopped、numwant=0，不广播用户原资源哈希、不传文件内容。HTTP(S)验证200及有效bencode announce响应，TLS正常验证；UDP验证BEP15 connect与announce交易ID。每地址先拒绝非公网DNS结果并固定解析IP，禁止跳转到内网。Proxy按当前192.168.123.49:7890 SOCKS5/UDP路径检查。

| Tracker | 直连毫秒 | 代理毫秒 |
|---|---:|---:|
| `http://tracker.renfei.net:8080/announce` | 585 | 581 |
| `http://tracker.dler.com:6969/announce` | 174 | 168 |
| `http://tracker.dler.org:6969/announce` | 157 | 172 |
| `http://tracker2.dler.org:80/announce` | 166 | 175 |
| `https://tracker.nekomi.cn:443/announce` | 1931 | 702 |
| `https://tracker.7471.top:443/announce` | 570 | 507 |
| `https://tracker.pmman.tech:443/announce` | 1054 | 1111 |
| `https://1.tracker.eu.org:443/announce` | 960 | 1886 |
| `https://1337.abcvg.info:443/announce` | 1201 | 1175 |
| `https://tracker.yume-hatsuyuki.moe:443/announce` | 1156 | 913 |
| `http://tracker.dhitechnical.com:6969/announce` | 610 | 1681 |
| `udp://open.stealth.si:80/announce` | 490 | 487 |
| `udp://open.demonii.com:1337/announce` | 596 | 588 |
| `udp://open.ftorrent.com:443/announce` | 525 | 494 |
| `udp://evan.im:6969/announce` | 595 | 587 |
| `udp://bt-tracker.de:6969/announce` | 562 | 537 |

## 接入行为
- aria2与qbit共用src/magnet-trackers.mjs受信列表；用户自带tr/ws仍剥离，不变成任意网络地址入口。
- qbit显式开启向所有Tracker和层级通告，HTTP同时最多4个，遵守Tracker返回的正常通告间隔，不高频强制刷新。
- 保留解析/连续无进度约1分钟后代理一次、跨引擎文件总下载60分钟、原文件选择和2GB/7天规则。
- Tracker可达只代表资源发现通道可用，并不证明指定hash有可连接peer或一定能下载。IPv4 UDP Tracker实测成功，也不等于此前那两个DHT bootstrap一定可达。
- 新增域名只在后续新任务使用。Tracker会获知所查hash和连接出口IP；不上传文件内容。私人PT Tracker不在本列表，禁止添加包含passkey的URL。
