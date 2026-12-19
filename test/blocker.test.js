'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { blockUid } = require('../blocker.js');

// 2026-12-18 后台队列（Task 5）：当场拉黑路径 blockWithWhitelist 已删除，统一走 queue.js + queuerunner.js；
// 连续失败停机、418 冷却、执行时白名单跳过的语义由 test/queue.state.test.js 与 test/queuerunner.test.js 覆盖。
test('blocker.js 只导出 blockUid / getLastBlockError / checkGone：当场拉黑路径 blockWithWhitelist 已删除', () => {
  const api = require('../blocker.js');
  assert.deepStrictEqual(Object.keys(api), ['blockUid', 'getLastBlockError', 'checkGone']);
  assert.strictEqual(api.blockWithWhitelist, undefined);
});


test('blockUid: {ok:1,is_new:false} → already（A.6.5 实测：重复拉黑是 ok:1 + is_new:false）', async () => {
  const r = await blockUid('1', { weiboPost: async () => ({ ok: 1, is_new: false, is_delete: false, result: 'xxxx' }) });
  assert.strictEqual(r, 'already');
});

test('blockUid: {ok:1} → ok；{ok:1,is_new:true} → ok', async () => {
  assert.strictEqual(await blockUid('1', { weiboPost: async () => ({ ok: 1 }) }), 'ok');
  assert.strictEqual(await blockUid('1', { weiboPost: async () => ({ ok: 1, is_new: true }) }), 'ok');
});

// 2026-12-18 对抗审查（并发 I1）推翻旧语义"任何抛错都按限流"：XSRF 失效（403）/非 JSON 等会被冷却 7 分钟后
// 才以"限流"名义中止，掩盖真实原因。现在只有真 418（code=RATE_LIMITED）走冷却。
// 2026-12-18 后台队列：其余抛错（HTTP 错误/非 JSON/网络错误）是临时性失败 → 'transient'（队列里留在队头重试，
// 仍计入连续失败 3 次停机）；接口有响应且明确拒绝的才是确定性失败 'fail'（见下方 ok:0 未知）。
test('blockUid: 只有 RATE_LIMITED（HTTP 418）→ ratelimited；其他抛错 → transient', async () => {
  assert.strictEqual(await blockUid('1', { weiboPost: async () => { throw new Error('接口返回 HTTP 403'); } }), 'transient');
  assert.strictEqual(await blockUid('1', { weiboPost: async () => { throw new Error('拉黑接口返回非JSON'); } }), 'transient');
  assert.strictEqual(await blockUid('1', { weiboPost: async () => { throw Object.assign(new Error('418'), { code: 'RATE_LIMITED', status: 418 }); } }), 'ratelimited');
});

test('blockUid: 请求体与 A.5 一致，uid 经 normalizeUid', async () => {
  let seen;
  await blockUid(123, { weiboPost: async (path, body) => { seen = { path, body }; return { ok: 1 }; } });
  assert.deepStrictEqual(seen, { path: '/ajax/statuses/filterUser', body: { uid: '123', status: '1', interact: '1', follow: '1' } });
});

test('blockUid: 文本正则兜底仍保留（ok 非 1 时）', async () => {
  assert.strictEqual(await blockUid('1', { weiboPost: async () => ({ ok: 0, message: '已经屏蔽过了' }) }), 'already');
  assert.strictEqual(await blockUid('1', { weiboPost: async () => ({ ok: 0, msg: '操作频繁' }) }), 'ratelimited');
  assert.strictEqual(await blockUid('1', { weiboPost: async () => ({ ok: 0, message: '未知' }) }), 'fail');
});

// ── 2026-12-18 对抗审查 Critical：/已/ 宽正则把"已达到今日屏蔽上限"等失败判成 already（计入成功、清零连续失败计数）──
const { blockUid: blockUid2 } = require('../blocker.js');
for (const msg of ['已达到今日屏蔽上限', '你的操作已被限制', '已触发安全验证', '操作过于频繁']) {
  test(`blockUid：ok:0 + "${msg}" → ratelimited，不是 already`, async () => {
    const r = await blockUid2('123', { weiboPost: async () => ({ ok: 0, msg }) });
    assert.strictEqual(r, 'ratelimited');
  });
}
test('blockUid：ok:0 + 含"已"但与拉黑无关的未知错误 → fail，不是 already', async () => {
  const r = await blockUid2('123', { weiboPost: async () => ({ ok: 0, msg: '参数已失效' }) });
  assert.strictEqual(r, 'fail');
});
test('blockUid：ok:0 + 明确"已拉黑/已屏蔽" → already', async () => {
  assert.strictEqual(await blockUid2('1', { weiboPost: async () => ({ ok: 0, msg: '你已经拉黑了该用户' }) }), 'already');
  assert.strictEqual(await blockUid2('1', { weiboPost: async () => ({ ok: 0, message: '已屏蔽' }) }), 'already');
});

test('getLastBlockError：记下最近一次失败的原因（抛错取 message，ok 非 1 取服务端文案），成功后清空', async () => {
  const B = require('../blocker.js');
  await B.blockUid('1', { weiboPost: async () => { throw new Error('接口返回 HTTP 400'); } });
  assert.strictEqual(B.getLastBlockError(), '接口返回 HTTP 400');
  await B.blockUid('1', { weiboPost: async () => ({ ok: 0, message: '用户不存在' }) });
  assert.strictEqual(B.getLastBlockError(), '用户不存在');
  await B.blockUid('1', { weiboPost: async () => ({ ok: 1 }) });
  assert.strictEqual(B.getLastBlockError(), '');
});

test('getLastBlockError：每次 blockUid 开头先清空，不会把上一个人的错误带给下一个人', async () => {
  const B = require('../blocker.js');
  await B.blockUid('1', { weiboPost: async () => ({ ok: 0, message: '用户1专属错误' }) });
  let during = null;
  await B.blockUid('2', { weiboPost: async () => { during = B.getLastBlockError(); return { ok: 1 }; } });
  assert.strictEqual(during, '');
});

// ── 2026-12-19 用户要求：账号不存在 / 已注销的人直接跳过。判据见 docs/observations.md A.6.9。
test('checkGone：profile/info 返回 abnormal + 「用户不存在」→ 返回原因；正常账号 / 其他异常 / 普通请求出错 → 空串', async () => {
  const B = require('../blocker.js');
  const paths = [];
  const get = (resp) => async (p) => { paths.push(p); if (resp instanceof Error) throw resp; return resp; };
  assert.strictEqual(await B.checkGone(' 123 ', { weiboGet: get({ ok: 1, abnormal: true, message: '用户不存在', user: {} }) }), '用户不存在');
  assert.strictEqual(paths[0], '/ajax/profile/info?uid=123');
  assert.strictEqual(await B.checkGone('1', { weiboGet: get({ ok: 1, data: { user: { id: 1 } } }) }), '');
  assert.strictEqual(await B.checkGone('1', { weiboGet: get({ ok: 1, abnormal: true, message: '该账号因被投诉暂时无法查看', user: {} }) }), '');
  assert.strictEqual(await B.checkGone('1', { weiboGet: get(new Error('接口返回 HTTP 500')) }), '');
  assert.strictEqual(await B.checkGone('', { weiboGet: get({ ok: 1, abnormal: true, message: '用户不存在' }) }), '');
});

test('checkGone：只认已实测的「用户不存在」（A.6.9）；「注销冷静期」等未采样文案不跳过；限流错误向上抛给执行器', async () => {
  const B = require('../blocker.js');
  const get = (resp) => async () => { if (resp instanceof Error) throw resp; return resp; };
  assert.strictEqual(await B.checkGone('1', { weiboGet: get({ ok: 1, abnormal: true, message: '该账号正在注销冷静期', user: {} }) }), '');
  const rl = Object.assign(new Error('接口限流 HTTP 418'), { code: 'RATE_LIMITED' });
  await assert.rejects(B.checkGone('1', { weiboGet: get(rl) }), /418/);
});
