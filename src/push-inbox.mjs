// 外部推送收件口：定时任务（如 ETH 4H 报告）POST /push → 按配置的目标名发到 QQ 私聊/群。
// 安全边界：独立端口、独立令牌，只监听回环；调用方只能传目标名，真实 QQ 号/群号只在 config.json。
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const NAME_RE = /^[A-Za-z0-9_-]{1,32}$/;
const ID_RE = /^[A-Za-z0-9._:-]{1,80}$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{32,128}$/;
const MAX_BODY = 64 * 1024;
const PER_MINUTE = 6;
const KEEP_SENT = 500;

/** 规范化 config.push；不合法时 enabled=false 并给出 error，绝不让坏配置拖垮整个机器人。 */
export function normalizePushConfig(raw, ownerQQ) {
  const p = raw && typeof raw === 'object' ? raw : {};
  const out = {
    enabled: p.enabled === true, error: '',
    host: String(p.host ?? '127.0.0.1').trim(),
    port: Number(p.port ?? 3101),
    token: String(p.token ?? '').trim(),
    maxChars: Math.max(100, Math.min(20000, Number(p.maxChars) || 6000)),
    targets: {}, defaultTargets: []
  };
  const owner = String(ownerQQ ?? '').trim();
  const rawTargets = p.targets && typeof p.targets === 'object' ? p.targets : {};
  // 未配置任何目标时保留“只推主人私聊”的默认行为
  if (!Object.keys(rawTargets).length && /^\d+$/.test(owner)) out.targets.me = { type: 'private', id: owner };
  for (const [name, t] of Object.entries(rawTargets)) {
    const type = t?.type, id = String(t?.id ?? '').trim();
    if (!NAME_RE.test(name) || !['private', 'group'].includes(type) || !/^[1-9]\d{4,11}$/.test(id)) {
      out.error = `push.targets.${name} 配置无效（type 必须是 private/group，id 必须是 QQ 号/群号）`;
      continue;
    }
    out.targets[name] = { type, id };
  }
  const defaults = Array.isArray(p.defaultTargets) ? p.defaultTargets.map(String) : Object.keys(out.targets).slice(0, 1);
  out.defaultTargets = defaults.filter(n => out.targets[n]);
  // 免令牌入口（/open）：只能发到一个固定目标，按成功发送计最小间隔，正文更短
  const o = p.open && typeof p.open === 'object' ? p.open : {};
  out.open = {
    enabled: o.enabled === true && !!out.targets[o.target],
    target: String(o.target ?? ''),
    minIntervalMs: Math.max(60, Number(o.minIntervalSec) || 10800) * 1000,
    maxChars: Math.max(100, Math.min(out.maxChars, Number(o.maxChars) || 3000))
  };
  if (o.enabled === true && !out.open.enabled) out.error = `push.open.target "${out.open.target}" 不在 push.targets 中`;
  if (!out.enabled) return out;
  if (!TOKEN_RE.test(out.token)) out.error = 'push.token 必须是 32-128 位字母数字/_-';
  else if (!Number.isInteger(out.port) || out.port < 0 || out.port > 65535) out.error = 'push.port 无效';
  else if (!Object.keys(out.targets).length) out.error = '没有可用的推送目标';
  if (out.error) out.enabled = false;
  return out;
}

/**
 * 启动推送服务。send(kind, id, text) 负责真正发 QQ，返回分段数，失败抛错。
 * stateFile 记录已发送的 id+目标，调用方重试不会重复推送。
 */
export function createPushServer({ cfg, send, log = () => {}, stateFile, now = Date.now }) {
  let sent = [];
  try { sent = JSON.parse(fs.readFileSync(stateFile, 'utf8')); if (!Array.isArray(sent)) sent = []; } catch { sent = []; }
  const sentSet = new Set(sent);
  const openFile = path.join(path.dirname(stateFile), 'push-open.json');
  let openLastAt = 0; // 免令牌入口上次成功发送时间，落盘以免重启后绕过间隔
  try { openLastAt = Number(JSON.parse(fs.readFileSync(openFile, 'utf8')).lastAt) || 0; } catch { openLastAt = 0; }
  const hits = new Map(); // 目标名 -> 最近一分钟发送时间
  let queue = Promise.resolve(); // 串行处理，避免同一 id 并发重复发

  const persist = () => {
    sent = sent.slice(-KEEP_SENT);
    fs.mkdirSync(path.dirname(stateFile), { recursive: true, mode: 0o700 });
    const tmp = `${stateFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(sent), { mode: 0o600 });
    fs.renameSync(tmp, stateFile);
  };
  const tokenOk = (header) => {
    const m = /^Bearer\s+(.+)$/i.exec(String(header ?? ''));
    const a = Buffer.from(m ? m[1].trim() : '', 'utf8'), b = Buffer.from(cfg.token, 'utf8');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  };
  const json = (res, status, obj) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(obj));
  };
  const readBody = (req) => new Promise((resolve, reject) => {
    const chunks = []; let total = 0;
    const timer = setTimeout(() => reject(Object.assign(new Error('请求体读取超时'), { status: 408 })), 15000);
    req.on('data', c => {
      total += c.length;
      if (total > MAX_BODY) { clearTimeout(timer); req.destroy(); reject(Object.assign(new Error('请求体过大'), { status: 413 })); return; }
      chunks.push(c);
    });
    req.on('end', () => { clearTimeout(timer); resolve(Buffer.concat(chunks).toString('utf8')); });
    req.on('error', e => { clearTimeout(timer); reject(e); });
  });

  async function handle(body, open = false) {
    let data;
    try { data = JSON.parse(body); } catch { return [400, { ok: false, error: '请求体必须是 JSON' }]; }
    if (!data || typeof data !== 'object' || Array.isArray(data)) return [400, { ok: false, error: '请求体必须是 JSON 对象' }];
    const id = String(data.id ?? '').trim();
    const title = String(data.title ?? '').trim().slice(0, 100);
    const content = String(data.text ?? '').trim();
    const maxChars = open ? cfg.open.maxChars : cfg.maxChars;
    if (!ID_RE.test(id)) return [400, { ok: false, error: 'id 必填，1-80 位字母数字或 ._:-' }];
    if (!content) return [400, { ok: false, error: 'text 不能为空' }];
    if (content.length > maxChars) return [413, { ok: false, error: `text 超过 ${maxChars} 字` }];
    if (open) {
      // 免令牌入口：目标固定，忽略调用方传的 targets；重复 id 直接返回，不占间隔
      const n = cfg.open.target;
      if (sentSet.has(`${id}|${n}`)) return [200, { ok: true, id, results: { [n]: { ok: true, duplicate: true } } }];
      const wait = openLastAt + cfg.open.minIntervalMs - now();
      if (wait > 0) return [429, { ok: false, error: '发送间隔未到', retryAfterSec: Math.ceil(wait / 1000) }];
      const [status, obj] = await deliver(id, title, content, [n]);
      if (status === 200) {
        openLastAt = now();
        try { fs.writeFileSync(openFile, JSON.stringify({ lastAt: openLastAt }), { mode: 0o600 }); } catch (error) { log('[push] 记录免令牌发送时间失败:', error?.message ?? error); }
      }
      return [status, obj];
    }
    let names = data.targets == null ? cfg.defaultTargets : (Array.isArray(data.targets) ? data.targets : [data.targets]).map(String);
    names = [...new Set(names)];
    if (!names.length || names.length > 10) return [400, { ok: false, error: '没有推送目标或目标过多' }];
    // 任何一个目标名未配置 → 整个请求不发，避免拼错时只发了一半
    const unknown = names.filter(n => !cfg.targets[n]);
    if (unknown.length) return [400, { ok: false, error: '存在未配置的推送目标', unknown }];
    return deliver(id, title, content, names);
  }

  async function deliver(id, title, content, names) {
    const t = now();
    const pending = names.filter(n => !sentSet.has(`${id}|${n}`));
    const limited = pending.filter(n => (hits.get(n) ?? []).filter(x => t - x < 60000).length >= PER_MINUTE);
    if (limited.length) return [429, { ok: false, error: '推送过于频繁，请稍后重试', limited }];

    const message = title ? `${title}\n${content}` : content;
    const results = {};
    for (const n of names) {
      if (!pending.includes(n)) { results[n] = { ok: true, duplicate: true }; continue; }
      const { type, id: qq } = cfg.targets[n];
      hits.set(n, [...(hits.get(n) ?? []).filter(x => t - x < 60000), t]);
      try {
        const parts = await send(type, qq, message);
        sentSet.add(`${id}|${n}`); sent.push(`${id}|${n}`);
        results[n] = { ok: true, parts };
        log(`[push] ${id} → ${n} 已发送 ${parts} 段`);
      } catch (error) {
        results[n] = { ok: false };
        log(`[push] ${id} → ${n} 发送失败:`, error?.message ?? error);
      }
    }
    try { persist(); } catch (error) { log('[push] 记录发送状态失败:', error?.message ?? error); }
    const okCount = Object.values(results).filter(r => r.ok).length;
    const status = okCount === names.length ? 200 : okCount ? 207 : 502;
    return [status, { ok: status === 200, id, results }];
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const open = url.pathname === '/open';
      if (url.pathname !== '/push' && !(open && cfg.open.enabled)) return json(res, 404, { ok: false, error: 'not found' });
      if (req.method !== 'POST') return json(res, 405, { ok: false, error: '只支持 POST' });
      if (!open && !tokenOk(req.headers.authorization)) return json(res, 401, { ok: false, error: '未授权' });
      if (!String(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) return json(res, 415, { ok: false, error: 'Content-Type 必须是 application/json' });
      if (Number(req.headers['content-length']) > MAX_BODY) return json(res, 413, { ok: false, error: '请求体过大' });
      const body = await readBody(req);
      const run = queue.then(() => handle(body, open));
      queue = run.catch(() => {});
      const [status, obj] = await run;
      json(res, status, obj);
    } catch (error) {
      if (error?.status) return json(res, error.status, { ok: false, error: error.message });
      log('[push] 请求处理异常:', error?.message ?? error);
      if (!res.headersSent) json(res, 500, { ok: false, error: '内部错误，请查看本机日志' });
    }
  });
  server.on('error', error => log('[push] 服务错误:', error?.message ?? error));
  return server;
}
