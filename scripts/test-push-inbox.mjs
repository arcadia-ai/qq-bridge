// 推送收件口离线测试：只用假发送函数，不连真实 QQ。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPushServer, normalizePushConfig } from '../src/push-inbox.mjs';

const TOKEN = 'T'.repeat(40);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'push-test-'));
const stateFile = path.join(dir, 'push-sent.json');

// 配置规范化
assert.deepEqual(normalizePushConfig({ enabled: true, token: TOKEN }, '10001').targets, { me: { type: 'private', id: '10001' } });
assert.equal(normalizePushConfig({ enabled: true, token: 'short' }, '10001').enabled, false);
assert.equal(normalizePushConfig({ enabled: true, token: TOKEN, targets: { g: { type: 'group', id: 'abc' } } }, '').enabled, false);

const cfg = normalizePushConfig({
  enabled: true, token: TOKEN, port: 0, maxChars: 200,
  targets: { me: { type: 'private', id: '10001' }, grp: { type: 'group', id: '20002' }, bad: { type: 'group', id: '30003' } },
  defaultTargets: ['grp']
}, '10001');
assert.equal(cfg.enabled, true);

const calls = [];
const send = async (kind, id, text) => {
  if (id === '30003') throw new Error('mock fail');
  calls.push([kind, id, text]);
  return 1;
};
const server = createPushServer({ cfg, send, stateFile });
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const post = (body, { token = TOKEN, type = 'application/json', method = 'POST', p = '/push' } = {}) =>
  fetch(base + p, { method, headers: { authorization: `Bearer ${token}`, 'content-type': type }, body: method === 'POST' ? JSON.stringify(body) : undefined })
    .then(async r => ({ status: r.status, json: await r.json() }));

try {
  assert.equal((await post({}, { p: '/other' })).status, 404);
  assert.equal((await post({}, { method: 'GET' })).status, 405);
  assert.equal((await post({ id: 'a', text: 'x' }, { token: 'W'.repeat(40) })).status, 401);
  assert.equal((await post({ id: 'a', text: 'x' }, { type: 'text/plain' })).status, 415);
  assert.equal((await post({ id: 'a', text: 'x'.repeat(201) })).status, 413);
  assert.equal((await post({ id: 'bad id!', text: 'x' })).status, 400);

  // 未知目标名：400 且一条都不发
  let r = await post({ id: 'u1', text: 'x', targets: ['me', 'nope'] });
  assert.equal(r.status, 400); assert.deepEqual(r.json.unknown, ['nope']); assert.equal(calls.length, 0);

  // 默认目标 → 群
  r = await post({ id: 'r1', title: 'ETH 4H', text: '正文' });
  assert.equal(r.status, 200);
  assert.deepEqual(calls.at(-1), ['group', '20002', 'ETH 4H\n正文']);

  // 指定私聊 + 群；群已发过 → duplicate 不重发
  r = await post({ id: 'r1', text: '正文', targets: ['me', 'grp'] });
  assert.equal(r.status, 200); assert.equal(r.json.results.grp.duplicate, true);
  assert.deepEqual(calls.at(-1), ['private', '10001', '正文']); assert.equal(calls.length, 2);

  // 部分失败 207，重试只补失败的
  r = await post({ id: 'r2', text: 'y', targets: ['me', 'bad'] });
  assert.equal(r.status, 207); assert.equal(r.json.results.bad.ok, false);
  r = await post({ id: 'r2', text: 'y', targets: ['bad'] });
  assert.equal(r.status, 502); assert.equal(calls.length, 3);

  // 幂等状态落盘，重建服务后仍生效
  assert.ok(JSON.parse(fs.readFileSync(stateFile, 'utf8')).includes('r1|grp'));

  // 限流：每目标每分钟 6 次
  for (let i = 0; i < 4; i++) assert.equal((await post({ id: `l${i}`, text: 'z', targets: ['me'] })).status, 200);
  assert.equal((await post({ id: 'l9', text: 'z', targets: ['me'] })).status, 429);
  // 未开启 open 时 /open 不存在
  assert.equal((await post({ id: 'o0', text: 'x' }, { p: '/open' })).status, 404);

  // 免令牌入口：目标固定、按成功发送计间隔、正文限长、重启后间隔仍生效
  const openDir = fs.mkdtempSync(path.join(os.tmpdir(), 'push-open-'));
  const openState = path.join(openDir, 'push-sent.json');
  const ocfg = normalizePushConfig({
    enabled: true, token: TOKEN, maxChars: 500,
    targets: { me: { type: 'private', id: '10001' }, grp: { type: 'group', id: '20002' } }, defaultTargets: ['me'],
    open: { enabled: true, target: 'grp', minIntervalSec: 3600, maxChars: 150 }
  }, '10001');
  assert.equal(ocfg.open.enabled, true);
  assert.equal(normalizePushConfig({ enabled: true, token: TOKEN, open: { enabled: true, target: 'nope' } }, '10001').enabled, false);
  let clock = 1_800_000_000_000;
  let failNext = false;
  const ocalls = [];
  const osend = async (kind, id, text) => { if (failNext) { failNext = false; throw new Error('mock'); } ocalls.push([kind, id, text]); return 1; };
  const start = async () => {
    const s = createPushServer({ cfg: ocfg, send: osend, stateFile: openState, now: () => clock });
    await new Promise(r => s.listen(0, '127.0.0.1', r));
    return s;
  };
  let os1 = await start();
  const opost = (srv, body) => fetch(`http://127.0.0.1:${srv.address().port}/open`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    .then(async r => ({ status: r.status, json: await r.json() }));
  try {
    assert.equal((await opost(os1, { id: 'e1', text: 'x'.repeat(151) })).status, 413);
    failNext = true;
    assert.equal((await opost(os1, { id: 'e1', text: 'a' })).status, 502); // 失败不占间隔
    r = await opost(os1, { id: 'e1', text: 'a', targets: ['me'] });         // targets 被忽略，只发 grp
    assert.equal(r.status, 200); assert.deepEqual(ocalls.at(-1), ['group', '20002', 'a']);
    assert.equal((await opost(os1, { id: 'e1', text: 'a' })).json.results.grp.duplicate, true);
    r = await opost(os1, { id: 'e2', text: 'b' });
    assert.equal(r.status, 429); assert.ok(r.json.retryAfterSec > 0);
    os1.close(); os1 = await start(); // 重启后间隔仍生效
    assert.equal((await opost(os1, { id: 'e2', text: 'b' })).status, 429);
    clock += 3600_000;
    assert.equal((await opost(os1, { id: 'e2', text: 'b' })).status, 200);
    assert.equal(ocalls.length, 2);
  } finally {
    os1.close();
    fs.rmSync(openDir, { recursive: true, force: true });
  }
  console.log('test-push-inbox: all passed');
} finally {
  server.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
