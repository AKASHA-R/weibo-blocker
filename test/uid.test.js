'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { extractTargetUid, extractMyUid, parseProfilePath, resolveTargetUser } = require('../uid.js');

function fakeDoc({ scripts = [], dataUid = null } = {}) {
  return {
    querySelectorAll: (sel) => sel.includes('script') ? scripts.map(t => ({ textContent: t, getAttribute: () => null })) : [],
    querySelector: (sel) => sel.includes('data-uid') && dataUid ? { dataset: { uid: dataUid } } : null,
  };
}

test('extractTargetUid 优先从 URL /u/<uid> 取（迁移逻辑不变）', () => {
  assert.strictEqual(extractTargetUid(fakeDoc(), { pathname: '/u/1234567890' }), '1234567890');
});

// 原「退回内联脚本 oid」测试已删除：A.1 实测 $CONFIG.oid/page_id 恒 undefined，A.6.1 实测 /n/昵称 主页
// 内联脚本无 "oid"、[data-uid] 0 个——这些猜测兜底在线上从未命中，且 [data-uid] 可能取到页面上别人的 uid
// （拉黑错人的关注）。设计见 docs/superpowers/plans/2026-12-18-speed-completeness-namepage.md：
// extractTargetUid 只认 parseProfilePath 判为 uid 的路径，其余主页交给 resolveTargetUser 走 profile/info。
test('extractTargetUid：非 /u/ 路径即使内联脚本有 "oid" 也返回 null（不再猜测）', () => {
  assert.strictEqual(extractTargetUid(fakeDoc({ scripts: ['var x={"oid":"7778889990"}'] }), { pathname: '/n/somebody' }), null);
});

test('extractTargetUid 回归：页面上存在 [data-uid="别人"] 也绝不被取到（防拉黑错人的关注）', () => {
  const doc = fakeDoc({ dataUid: '2222222222' });
  assert.strictEqual(extractTargetUid(doc, { pathname: '/n/%E7%A4%BA%E4%BE%8B%E5%8D%9A%E4%B8%BB%E7%94%B2' }), null);
  assert.strictEqual(extractTargetUid(doc, { pathname: '/rmrb' }), null);
  // /u/ 主页上即使有别人的 [data-uid]，也只取 URL 里的目标
  assert.strictEqual(extractTargetUid(doc, { pathname: '/u/8100000002' }), '8100000002');
});

test('extractTargetUid：$CONFIG.oid 存在也不被使用（A.1：线上恒 undefined，留着只会引入误取）', () => {
  const had = Object.prototype.hasOwnProperty.call(globalThis, 'window');
  const prev = globalThis.window;
  globalThis.window = { $CONFIG: { oid: '7778889990', page_id: '1005057778889990' } };
  try {
    assert.strictEqual(extractTargetUid(fakeDoc(), { pathname: '/rmrb' }), null);
  } finally {
    if (had) globalThis.window = prev; else delete globalThis.window;
  }
});

test('extractTargetUid：单段纯数字路径与 /u/page/follow/ 也按 uid 返回', () => {
  assert.strictEqual(extractTargetUid(fakeDoc(), { pathname: '/1234567890' }), '1234567890');
  assert.strictEqual(extractTargetUid(fakeDoc(), { pathname: '/u/page/follow/8100000014' }), '8100000014');
});

// ── parseProfilePath ──────────────────────────────────────────
const PATH_CASES = [
  ['/u/8100000002', { kind: 'uid', value: '8100000002' }],
  ['/u/8100000002/', { kind: 'uid', value: '8100000002' }],
  ['/u/page/follow/8100000014', { kind: 'uid', value: '8100000014' }],
  ['/n/%E7%A4%BA%E4%BE%8B%E5%8D%9A%E4%B8%BB%E7%94%B2', { kind: 'name', value: '示例博主甲' }],
  ['/n/abc_中文', { kind: 'name', value: 'abc_中文' }],
  ['/n/%E0%A4%A', null],
  ['/n/', null],
  ['/rmrb', { kind: 'custom', value: 'rmrb' }],
  ['/p/rmrb', { kind: 'custom', value: 'rmrb' }],
  ['/p/1008080123456789abcdef0123456789abcdef', null],
  ['/1234567890', { kind: 'uid', value: '1234567890' }],
  ['/hot', null],
  ['/search', null],
  ['/set', null],
  ['/', null],
  ['/8100000001/Qrs0OwnP1', null],
];
for (const [path, expected] of PATH_CASES) {
  test(`parseProfilePath(${JSON.stringify(path)}) → ${JSON.stringify(expected)}`, () => {
    assert.deepStrictEqual(parseProfilePath(path), expected);
  });
}

test('parseProfilePath：RESERVED 路由大小写不敏感（trendRank 等）且带尾斜杠同样排除', () => {
  assert.strictEqual(parseProfilePath('/trendRank'), null);
  assert.strictEqual(parseProfilePath('/hot/'), null);
  assert.strictEqual(parseProfilePath('/u'), null);
  assert.strictEqual(parseProfilePath('/n'), null);
  assert.strictEqual(parseProfilePath('/p'), null);
});

test('parseProfilePath：非字符串/空串返回 null，不抛错', () => {
  assert.strictEqual(parseProfilePath(undefined), null);
  assert.strictEqual(parseProfilePath(''), null);
  assert.strictEqual(parseProfilePath(null), null);
});

test('parseProfilePath：/u/ 后不是数字 → null；单段数字位数不在 7–12 → custom 不当 uid', () => {
  assert.strictEqual(parseProfilePath('/u/abc'), null);
  assert.deepStrictEqual(parseProfilePath('/123456'), { kind: 'custom', value: '123456' });
});

test('parseProfilePath：个性域名的百分号编码被解码；坏编码 → null', () => {
  assert.deepStrictEqual(parseProfilePath('/%E4%BA%BA%E6%B0%91'), { kind: 'custom', value: '人民' });
  assert.strictEqual(parseProfilePath('/%E0%A4%A'), null);
});

// ── resolveTargetUser ─────────────────────────────────────────
function recordingGet(respOrFn) {
  const calls = [];
  const get = async (path) => {
    calls.push(path);
    return typeof respOrFn === 'function' ? respOrFn(path) : respOrFn;
  };
  return { calls, get };
}

test('resolveTargetUser：name 主页用 screen_name= 并对中文 encodeURIComponent（A.6.1 实测响应结构）', async () => {
  const { calls, get } = recordingGet({ ok: 1, data: { user: { id: 8100000002, idstr: '8100000002', screen_name: '示例博主甲' } } });
  const r = await resolveTargetUser({ weiboGet: get, pathname: '/n/%E7%A4%BA%E4%BE%8B%E5%8D%9A%E4%B8%BB%E7%94%B2' });
  assert.deepStrictEqual(calls, ['/ajax/profile/info?screen_name=%E7%A4%BA%E4%BE%8B%E5%8D%9A%E4%B8%BB%E7%94%B2']);
  assert.deepStrictEqual(r, { uid: '8100000002', screenName: '示例博主甲', friendsCount: null });
});

test('resolveTargetUser：custom 主页用 custom= 且编码', async () => {
  const { calls, get } = recordingGet({ ok: 1, data: { user: { idstr: '2803301701', screen_name: '人民日报' } } });
  const r = await resolveTargetUser({ weiboGet: get, pathname: '/p/a b&c' });
  assert.deepStrictEqual(calls, ['/ajax/profile/info?custom=a%20b%26c']);
  assert.deepStrictEqual(r, { uid: '2803301701', screenName: '人民日报', friendsCount: null });
});

test('resolveTargetUser：uid 主页用 uid= 取显示名', async () => {
  const { calls, get } = recordingGet({ ok: 1, data: { user: { idstr: '8100000002', screen_name: '示例博主甲' } } });
  const r = await resolveTargetUser({ weiboGet: get, pathname: '/u/8100000002' });
  assert.deepStrictEqual(calls, ['/ajax/profile/info?uid=8100000002']);
  assert.deepStrictEqual(r, { uid: '8100000002', screenName: '示例博主甲', friendsCount: null });
});

test('resolveTargetUser：uid 主页 profile/info 失败仍返回 {uid, screenName:null, friendsCount:null}', async () => {
  const get = async () => { throw new Error('接口返回 HTTP 418'); };
  const r = await resolveTargetUser({ weiboGet: get, pathname: '/u/8100000002' });
  assert.deepStrictEqual(r, { uid: '8100000002', screenName: null, friendsCount: null });
});

test('resolveTargetUser：uid 主页 profile/info 返回的用户与路径不一致时，不采用其显示名（防显示错人）', async () => {
  const { get } = recordingGet({ ok: 1, data: { user: { idstr: '1111111111', screen_name: '别人', friends_count: 999 } } });
  const r = await resolveTargetUser({ weiboGet: get, pathname: '/u/8100000002' });
  assert.deepStrictEqual(r, { uid: '8100000002', screenName: null, friendsCount: null });
});

test('resolveTargetUser：abnormal 账号读 resp.user 而不是 resp.data.user', async () => {
  const { get } = recordingGet({ ok: 1, abnormal: true, user: { idstr: '8100000002', screen_name: '异常号' }, data: { user: { idstr: '1111111111' } } });
  const r = await resolveTargetUser({ weiboGet: get, pathname: '/n/x' });
  assert.deepStrictEqual(r, { uid: '8100000002', screenName: '异常号', friendsCount: null });
});

test('resolveTargetUser：idstr 缺失时用 id（number 转 string）', async () => {
  const { get } = recordingGet({ ok: 1, data: { user: { id: 8100000002, screen_name: '示例博主甲' } } });
  const r = await resolveTargetUser({ weiboGet: get, pathname: '/n/x' });
  assert.deepStrictEqual(r, { uid: '8100000002', screenName: '示例博主甲', friendsCount: null });
});

test('resolveTargetUser：返回的 uid 非法 / 用户对象缺失 → null', async () => {
  for (const resp of [
    { ok: 1, data: { user: { idstr: 'abc' } } },
    { ok: 1, data: { user: { idstr: '1234' } } },
    { ok: 1, data: { user: { idstr: '1234567890123' } } },
    { ok: 1, data: {} },
    { ok: 1 },
    null,
  ]) {
    const { get } = recordingGet(resp);
    assert.strictEqual(await resolveTargetUser({ weiboGet: get, pathname: '/n/x' }), null, JSON.stringify(resp));
  }
});

test('resolveTargetUser：parseProfilePath 为 null 时不发请求、返回 null', async () => {
  for (const pathname of ['/', '/hot', '/8100000001/Qrs0OwnP1', '/n/%E0%A4%A']) {
    const { calls, get } = recordingGet({ ok: 1 });
    assert.strictEqual(await resolveTargetUser({ weiboGet: get, pathname }), null);
    assert.strictEqual(calls.length, 0, pathname);
  }
});

test('resolveTargetUser：name/custom 下 weiboGet 抛错向上传播（UI 显示真实原因）', async () => {
  const get = async () => { throw new Error('用户不存在'); };
  await assert.rejects(resolveTargetUser({ weiboGet: get, pathname: '/n/x' }), /用户不存在/);
  await assert.rejects(resolveTargetUser({ weiboGet: get, pathname: '/rmrb' }), /用户不存在/);
});

// ── resolveTargetUser：friendsCount（主页一键抓取的估算用，A.6.1 profile/info 带 friends_count）──
test('resolveTargetUser：uid / screen_name / custom 三种路径都返回 friendsCount（A.6.1 friends_count）', async () => {
  const resp = { ok: 1, data: { user: { id: 8100000004, idstr: '8100000004', screen_name: '示例博主丙', friends_count: 560 } } };
  for (const pathname of ['/u/8100000004', '/n/x', '/p/abc', '/abc']) {
    const { get } = recordingGet(resp);
    const r = await resolveTargetUser({ weiboGet: get, pathname });
    assert.deepStrictEqual(r, { uid: '8100000004', screenName: '示例博主丙', friendsCount: 560 }, pathname);
  }
});

test('resolveTargetUser：friends_count 为 0 时返回 0（不是 null）；数字字符串转数字；非法值 → null', async () => {
  const cases = [[0, 0], ['137', 137], [-1, null], ['abc', null], [NaN, null], [null, null], [1.5, null]];
  for (const [raw, want] of cases) {
    for (const pathname of ['/u/8100000002', '/n/x']) {
      const { get } = recordingGet({ ok: 1, data: { user: { idstr: '8100000002', screen_name: '示例博主甲', friends_count: raw } } });
      const r = await resolveTargetUser({ weiboGet: get, pathname });
      assert.strictEqual(r.friendsCount, want, `${pathname} ${JSON.stringify(raw)}`);
    }
  }
});

test('resolveTargetUser：uid 主页 profile/info 失败时 friendsCount === null', async () => {
  for (const get of [
    async () => { throw new Error('接口返回 HTTP 418'); },
    async () => ({ ok: 1, data: {} }),
  ]) {
    const r = await resolveTargetUser({ weiboGet: get, pathname: '/u/8100000002' });
    assert.strictEqual(r.uid, '8100000002');
    assert.strictEqual(r.friendsCount, null);
  }
});

test('extractMyUid 主来源 $CONFIG.uid，且不等于目标 oid', () => {
  const win = { $CONFIG: { uid: '1112222', oid: '9992222' } };
  assert.strictEqual(extractMyUid(win, fakeDoc()), '1112222');
});

test('extractMyUid 主来源（$CONFIG.uid）缺失时返回 null，即便 DOM 里存在 /u/ 链接也不应被当成我的 UID（防止误取第三方 UID 建错白名单）', () => {
  const win = { $CONFIG: { oid: '9992222' } };  // 只有 oid（目标），没有 uid
  // 页面上存在一个 /u/ 链接（可能是被查看博主本人、@提及第三方等），不应被当作"我的主页"链接兜底
  const doc = { querySelector: (s) => s.includes('/u/') ? { getAttribute: () => '/u/2222222' } : null };
  assert.strictEqual(extractMyUid(win, doc), null);
});

test('extractMyUid 全失败返回 null', () => {
  assert.strictEqual(extractMyUid({}, { querySelector: () => null }), null);
});

function fakeDocWithBridgeAttr(attrValue) {
  return {
    documentElement: {
      getAttribute: (name) => (name === 'data-wb-my-uid' ? attrValue : null),
    },
  };
}

test('extractMyUid：隔离世界下 window.$CONFIG 不可见时，从 config-bridge.js 转写的 data-wb-my-uid 属性兜底取值（2026-07-20 真机实测）', () => {
  const win = {}; // 隔离世界下 window.$CONFIG === undefined
  assert.strictEqual(extractMyUid(win, fakeDocWithBridgeAttr('8100000001')), '8100000001');
});

test('extractMyUid：DOM 兜底属性格式不合法（非 7-12 位纯数字）时仍返回 null', () => {
  const win = {};
  assert.strictEqual(extractMyUid(win, fakeDocWithBridgeAttr('not-a-uid')), null);
});

test('extractMyUid：$CONFIG.uid 命中时优先于 DOM 兜底属性', () => {
  const win = { $CONFIG: { uid: '1112222' } };
  assert.strictEqual(extractMyUid(win, fakeDocWithBridgeAttr('9999999999')), '1112222');
});
