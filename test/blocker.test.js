'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { blockUid } = require('../blocker.js');

// 2026-12-18 后台队列（Task 5）：当场拉黑路径 blockWithWhitelist 已删除，统一走 queue.js + queuerunner.js；
// 连续失败停机、418 冷却、执行时白名单跳过的语义由 test/queue.state.test.js 与 test/queuerunner.test.js 覆盖。
test('blocker.js 只导出 blockUid / getLastBlockError / checkGone / checkAlive：当场拉黑路径 blockWithWhitelist 已删除', () => {
  const api = require('../blocker.js');
  assert.deepStrictEqual(Object.keys(api), ['blockUid', 'getLastBlockError', 'isLastBlockPersonal', 'checkGone', 'checkAlive']);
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
// 2026-12-19 用户要求「拉黑失败就直接跳过」：微博给了答复的失败（HTTP 错误 / 返回看不懂的内容 / 明确拒绝）一律 'fail'，
// 队列里只发这 1 次请求。只有压根没收到回应（core.weiboPost 抛 code=NO_RESPONSE：断网、连接中断）才是 'transient'，
// 队列把这个人排到队尾再试 1 次。
test('blockUid: RATE_LIMITED（HTTP 418）→ ratelimited；没收到回应（NO_RESPONSE）→ transient；其他抛错 → fail', async () => {
  assert.strictEqual(await blockUid('1', { weiboPost: async () => { throw new Error('接口返回 HTTP 403'); } }), 'fail');
  assert.strictEqual(await blockUid('1', { weiboPost: async () => { throw new Error('拉黑接口返回非JSON'); } }), 'fail');
  assert.strictEqual(await blockUid('1', { weiboPost: async () => { throw new TypeError('没打标记的异常'); } }), 'fail');
  const { getLastBlockError } = require('../blocker.js');
  assert.strictEqual(await blockUid('1', { weiboPost: async () => { throw Object.assign(new Error('没收到微博的回应（Failed to fetch）'), { code: 'NO_RESPONSE' }); } }), 'transient');
  assert.strictEqual(getLastBlockError(), '没收到微博的回应（Failed to fetch）');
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

// weiboPost：fetch 本身被拒绝（断网）或读响应体时连接中断 → 抛 code=NO_RESPONSE；有 HTTP 状态码的错误不带这个标记
test('weiboPost：没收到回应时抛 code=NO_RESPONSE；HTTP 错误 / 非 JSON / 418 不带', async () => {
  const core = require('../core.js');
  const original = globalThis.fetch;
  const post = () => core.weiboPost('/ajax/statuses/filterUser', { uid: '1' });
  const codeOf = async () => { try { await post(); return 'no-throw'; } catch (e) { return e.code; } };
  try {
    globalThis.fetch = async () => { throw new TypeError('Failed to fetch'); };
    assert.strictEqual(await codeOf(), 'NO_RESPONSE');
    await assert.rejects(post, /没收到微博的回应.*Failed to fetch/);
    globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => { throw new TypeError('network error'); } });
    assert.strictEqual(await codeOf(), 'NO_RESPONSE');
    globalThis.fetch = async () => ({ ok: false, status: 403, text: async () => 'forbidden' });
    assert.strictEqual(await codeOf(), undefined);
    globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => '<html>' });
    assert.strictEqual(await codeOf(), undefined);
    globalThis.fetch = async () => ({ ok: false, status: 418, text: async () => '' });
    assert.strictEqual(await codeOf(), 'RATE_LIMITED');
    globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => '{"ok":1}' });
    assert.deepStrictEqual(await post(), { ok: 1 });
  } finally {
    globalThis.fetch = original;
  }
});

// 2026-12-20 真机（docs/observations.md A.6.10）：资料页打不开的账号（已注销 / 被封），profile/info 返回
// HTTP 200 + {ok:0, error_type:"link", url:"https://weibo.com/sorry?..."}。core.weiboGet 遇 ok:0 抛错，
// 所以 checkGone 以前一律判"不是"，这些人被当成普通失败反复重拉。weiboGet 现在把响应体挂在 err.body 上。
const sorryErr = (body) => Object.assign(new Error('接口返回错误（ok:0）'), { body });
test('checkGone：资料页跳到 weibo.com/sorry?usernotexists…（ok:0 + error_type:link）→ 账号不存在或已被封', async () => {
  const B = require('../blocker.js');
  const get = (body) => async () => { throw sorryErr(body); };
  const why = await B.checkGone('8100000015', { weiboGet: get({ ok: 0, error_type: 'link', url: 'https://weibo.com/sorry?usernotexists&msg=x&jump_url=y' }) });
  assert.match(why, /不存在|被封/);
  assert.ok(await B.checkGone('1', { weiboGet: get({ ok: 0, error_type: 'link', url: 'https://weibo.com/sorry?usernotexists' }) }));
  assert.ok(await B.checkGone('1', { weiboGet: get({ ok: 0, error_type: 'link', url: '//weibo.com/sorry?a=1&usernotexists=' }) }));
});

test('checkGone：ok:0 但不是「用户不存在」的 sorry 页（去登录页、别的域名、别的路径、没有 usernotexists、没有 error_type）→ 不跳过', async () => {
  const B = require('../blocker.js');
  const get = (body) => async () => { throw sorryErr(body); };
  const no = async (body) => assert.strictEqual(await B.checkGone('1', { weiboGet: get(body) }), '', JSON.stringify(body));
  await no({ ok: 0, error_type: 'link', url: 'https://passport.weibo.com/sso/signin?entry=miniblog&usernotexists' });
  await no({ ok: 0, error_type: 'link', url: 'https://weibo.com/login.php?usernotexists' });
  await no({ ok: 0, error_type: 'link', url: 'https://weibo.com/sorryabc?usernotexists' });
  await no({ ok: 0, error_type: 'link', url: 'https://weibo.com/sorry/x?usernotexists' });
  await no({ ok: 0, error_type: 'link', url: 'https://evil.example/sorry?usernotexists' });
  await no({ ok: 0, error_type: 'link', url: 'https://weibo.com.evil.example/sorry?usernotexists' });
  await no({ ok: 0, error_type: 'link', url: 'http://weibo.com/sorry?usernotexists' });
  await no({ ok: 0, error_type: 'link', url: 'https://weibo.com/sorry' });
  await no({ ok: 0, error_type: 'link', url: 'https://weibo.com/sorry?msg=usernotexists' });
  await no({ ok: 0, error_type: 'link', url: 'https://weibo.com/sorry?pagenotfound&msg=x' });
  await no({ ok: 0, error_type: 'toast', url: 'https://weibo.com/sorry?usernotexists' });
  await no({ ok: 0, url: 'https://weibo.com/sorry?usernotexists' });
  await no({ ok: 0, error_type: 'link' });
  await no({ ok: 0, error_type: 'link', url: 12345 });
  await no({ ok: 0, msg: '操作过于频繁' });
  await no({ ok: 1, error_type: 'link', url: 'https://weibo.com/sorry?usernotexists' });
  await no(null);
  await no('https://weibo.com/sorry?usernotexists');
});

test('checkAlive：资料接口正常返回这个人（ok:1 + data.user）才算通；其余一律不算；限流向上抛', async () => {
  const B = require('../blocker.js');
  const get = (v) => async (path) => { assert.strictEqual(path, '/ajax/profile/info?uid=9'); if (v instanceof Error) throw v; return v; };
  assert.strictEqual(await B.checkAlive(' 9 ', { weiboGet: get({ ok: 1, data: { user: { id: 9, screen_name: 'x' } } }) }), true);
  assert.strictEqual(await B.checkAlive('9', { weiboGet: get({ ok: 1, abnormal: true, message: '用户不存在', user: {} }) }), false);
  assert.strictEqual(await B.checkAlive('9', { weiboGet: get({ ok: 1, data: {} }) }), false);
  assert.strictEqual(await B.checkAlive('9', { weiboGet: get({ ok: 0, data: { user: { id: 9 } } }) }), false, 'ok 不是 1 不算');
  assert.strictEqual(await B.checkAlive('9', { weiboGet: get({ data: { user: { id: 9 } } }) }), false);
  assert.strictEqual(await B.checkAlive('9', { weiboGet: get({ ok: 1, data: { user: { id: 8 } } }) }), false, '返回的不是这个人');
  assert.strictEqual(await B.checkAlive('9', { weiboGet: get(sorryErr({ ok: 0, error_type: 'link', url: 'https://weibo.com/sorry?usernotexists' })) }), false);
  assert.strictEqual(await B.checkAlive('9', { weiboGet: get(new Error('接口返回 HTTP 500')) }), false);
  assert.strictEqual(await B.checkAlive('', { weiboGet: async () => { throw new Error('不该发请求'); } }), false);
  const rl = Object.assign(new Error('接口限流 HTTP 418'), { code: 'RATE_LIMITED' });
  await assert.rejects(B.checkAlive('9', { weiboGet: get(rl) }), /418/);
});

test('weiboGet：ok:0 仍然抛错，并把响应体挂在 err.body 上（checkGone 靠它认 sorry 页）', async () => {
  const core = require('../core.js');
  const orig = globalThis.fetch;
  const body = { ok: 0, error_type: 'link', url: 'https://weibo.com/sorry?usernotexists&msg=x&jump_url=y' };
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });
  try {
    await assert.rejects(core.weiboGet('/ajax/profile/info?uid=1'), (e) => { assert.deepStrictEqual(e.body, body); return true; });
    const B = require('../blocker.js');
    assert.ok(await B.checkGone('1'), '真实 weiboGet + checkGone 连起来能认出 sorry 页');
  } finally { globalThis.fetch = orig; }
});

test('weiboPost：HTTP 错误时把响应体里的文案带进错误信息（否则只有「接口返回 HTTP 400」，看不出微博说了什么）', async () => {
  const core = require('../core.js');
  const orig = globalThis.fetch;
  const run = async (status, text) => {
    globalThis.fetch = async () => ({ ok: false, status, text: async () => text });
    try { await core.weiboPost('/ajax/statuses/filterUser', { uid: '1' }); return null; } catch (e) { return e; }
  };
  try {
    assert.strictEqual((await run(400, JSON.stringify({ ok: 0, msg: '该用户不存在' }))).message, '接口返回 HTTP 400：该用户不存在');
    assert.strictEqual((await run(400, JSON.stringify({ ok: 0, message: '参数错误' }))).message, '接口返回 HTTP 400：参数错误');
    assert.strictEqual((await run(400, '<html>Bad Request</html>')).message, '接口返回 HTTP 400');
    assert.strictEqual((await run(500, '')).message, '接口返回 HTTP 500');
    assert.strictEqual((await run(400, JSON.stringify({ ok: 0, msg: 'x'.repeat(200) }))).message.length <= 100, true);
    assert.strictEqual((await run(400, JSON.stringify({ ok: 0, msg: { a: 1 } }))).message, '接口返回 HTTP 400');
    const e = await run(400, JSON.stringify({ ok: 0, msg: '该用户不存在' }));
    assert.strictEqual(e.code, undefined, 'HTTP 错误仍不带 NO_RESPONSE / RATE_LIMITED 标记');
  } finally { globalThis.fetch = orig; }
});


// 2026-12-20 对抗复审：只有"针对这个人的拒绝"才有资格进 30 天的"不再尝试"名单。目前只认实测过的形态：
// filterUser 返回 HTTP 400（A.6.10）。登录失效（403）、微博出错（5xx）、非 JSON、没收到回应、限流都不算。
test('isLastBlockPersonal：只有 HTTP 400 的拒绝算针对个人；其余失败、成功都不算；每次 blockUid 开头先清', async () => {
  const B = require('../blocker.js');
  const httpErr = (status) => async () => { throw Object.assign(new Error(`接口返回 HTTP ${status}`), { status }); };
  assert.strictEqual(await B.blockUid('1', { weiboPost: httpErr(400) }), 'fail');
  assert.strictEqual(B.isLastBlockPersonal(), true);
  for (const st of [401, 403, 404, 500, 502]) {
    assert.strictEqual(await B.blockUid('1', { weiboPost: httpErr(st) }), 'fail');
    assert.strictEqual(B.isLastBlockPersonal(), false, `HTTP ${st}`);
  }
  await B.blockUid('1', { weiboPost: httpErr(400) });
  assert.strictEqual(await B.blockUid('1', { weiboPost: async () => ({ ok: 1 }) }), 'ok');
  assert.strictEqual(B.isLastBlockPersonal(), false, '成功后清掉');
  await B.blockUid('1', { weiboPost: httpErr(400) });
  assert.strictEqual(await B.blockUid('1', { weiboPost: async () => ({ ok: 0, msg: '不能拉黑该用户' }) }), 'fail');
  assert.strictEqual(B.isLastBlockPersonal(), false, 'ok 非 1 的文案未采样，不算');
  await B.blockUid('1', { weiboPost: async () => { throw new Error('拉黑接口返回非JSON，可能被限流或XSRF失效'); } });
  assert.strictEqual(B.isLastBlockPersonal(), false);
  await B.blockUid('1', { weiboPost: async () => { throw Object.assign(new Error('x'), { code: 'NO_RESPONSE', status: 400 }); } });
  assert.strictEqual(B.isLastBlockPersonal(), false, '没收到回应不算');
  await B.blockUid('1', { weiboPost: async () => { throw Object.assign(new Error('x'), { code: 'RATE_LIMITED', status: 400 }); } });
  assert.strictEqual(B.isLastBlockPersonal(), false);
  await B.blockUid('1', { weiboPost: async () => { throw Object.assign(new Error('x'), { status: '400' }); } });
  assert.strictEqual(B.isLastBlockPersonal(), false, '状态码必须是数字 400');
});

test('weiboPost：HTTP 错误把状态码挂在 err.status 上（blocker 靠它认"针对个人的拒绝"）', async () => {
  const core = require('../core.js');
  const orig = globalThis.fetch;
  try {
    globalThis.fetch = async () => ({ ok: false, status: 400, text: async () => '{"ok":0}' });
    await assert.rejects(core.weiboPost('/ajax/statuses/filterUser', { uid: '1' }), (e) => e.status === 400);
    globalThis.fetch = async () => ({ ok: false, status: 503, text: async () => '' });
    await assert.rejects(core.weiboPost('/ajax/statuses/filterUser', { uid: '1' }), (e) => e.status === 503);
    const B = require('../blocker.js');
    globalThis.fetch = async () => ({ ok: false, status: 400, text: async () => '{"ok":0}' });
    assert.strictEqual(await B.blockUid('1'), 'fail');
    assert.strictEqual(B.isLastBlockPersonal(), true, '真实 weiboPost + blockUid 连起来');
  } finally { globalThis.fetch = orig; }
});
