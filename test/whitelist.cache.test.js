'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { getCachedWhitelist, saveWhitelistCache, buildMyWhitelist } = require('../whitelist.js');

function memStore() {
  const db = {};
  return { get: async (k) => ({ [k]: db[k] }), set: async (o) => { Object.assign(db, o); } };
}

test('保存后能取回同一集合', async () => {
  const store = memStore();
  await saveWhitelistCache('me', new Set(['1', '2']), { store });
  const wl = await getCachedWhitelist('me', { store, ttlMs: 60000 });
  assert.ok(wl.has('1') && wl.has('2'));
});

test('超过 TTL 返回 null', async () => {
  const store = memStore();
  await saveWhitelistCache('me', new Set(['1']), { store });
  const wl = await getCachedWhitelist('me', { store, ttlMs: -1 });  // 立即过期
  assert.strictEqual(wl, null);
});

test('不同 myUid 缓存互不串（防多账号误用）', async () => {
  const store = memStore();
  await saveWhitelistCache('meA', new Set(['1']), { store });
  const wl = await getCachedWhitelist('meB', { store, ttlMs: 60000 });
  assert.strictEqual(wl, null);
});

// --- 以下为集成测试：驱动 buildMyWhitelist 本体的"读缓存 → 命中则 add(self) 后 return"分支 ---
// 既有测试都没传 opts.store，在 Node 环境下会因为没有 chrome 全局变量而同步抛错，
// 被 buildMyWhitelist 内部的 .catch(() => null) 吞掉，"意外地"总是走了拉取路径，
// 从未真正测到缓存命中时"跳过 paginate + 强制 add(self)"这条红线。

test('缓存命中时跳过 paginate，且返回结果强制含 self（即便缓存本身不含 self）', async () => {
  const store = memStore();
  // 预置一条有效缓存，故意不包含 myUid 自己，逼着代码必须主动 add(self) 才能满足红线
  await saveWhitelistCache('999', new Set(['100', '200']), { store });

  let paginateCalled = false;
  const fakePaginate = async () => {
    paginateCalled = true;
    throw new Error('不应该走到这里：缓存命中时不该调用 paginate');
  };

  const wl = await buildMyWhitelist({ myUid: '999', paginate: fakePaginate, spec: {}, store });

  assert.strictEqual(paginateCalled, false, 'paginate 不应被调用');
  assert.ok(wl.has('999'), '返回结果必须强制含 self');
  assert.ok(wl.has('100') && wl.has('200'), '返回结果应保留缓存中的其余内容');
});

test('forceRefresh: true 时即便缓存有效也要重新拉取并覆盖缓存', async () => {
  const store = memStore();
  // 预置一条有效的旧缓存
  await saveWhitelistCache('999', new Set(['1', '2']), { store });

  let paginateCalled = false;
  const fakePaginate = async () => {
    paginateCalled = true;
    return { ids: ['300', '400'], total: 2, endReason: 'exhausted' };
  };

  const wl = await buildMyWhitelist({
    myUid: '999', paginate: fakePaginate, spec: {}, store, forceRefresh: true,
  });

  assert.strictEqual(paginateCalled, true, 'forceRefresh 时必须调用 paginate 重新拉取');
  assert.ok(wl.has('300') && wl.has('400'), '返回结果应为新数据');
  assert.ok(!wl.has('1') && !wl.has('2'), '返回结果不应残留旧缓存数据');
  assert.ok(wl.has('999'), '返回结果仍应强制含 self');

  // 再读一次缓存，确认已被新数据覆盖
  const reCached = await getCachedWhitelist('999', { store, ttlMs: 60000 });
  assert.ok(reCached.has('300') && reCached.has('400'));
  assert.ok(!reCached.has('1') && !reCached.has('2'), '缓存应已被新数据覆盖，不残留旧值');
});
