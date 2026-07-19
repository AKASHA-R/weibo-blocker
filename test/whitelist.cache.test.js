'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { getCachedWhitelist, saveWhitelistCache } = require('../whitelist.js');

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
