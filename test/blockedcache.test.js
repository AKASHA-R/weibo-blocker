'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { getBlockedCache, addToBlockedCache } = require('../blockedcache.js');

const DAY = 24 * 3600 * 1000;

function memStore() {
  const db = {};
  return {
    db,
    get: async (k) => ({ [k]: db[k] }),
    set: async (o) => { Object.assign(db, JSON.parse(JSON.stringify(o))); },
  };
}

test('写入后能读回，uid 统一成字符串', async () => {
  const store = memStore();
  await addToBlockedCache('me', ['1', 2, ' 3 '], { store, now: () => 1000 });
  const s = await getBlockedCache('me', { store, now: () => 2000 });
  assert.ok(s instanceof Set);
  assert.deepStrictEqual([...s].sort(), ['1', '2', '3']);
});

test('存储键是 wb_blocked_${myUid}，值是 {uid: ts}', async () => {
  const store = memStore();
  await addToBlockedCache('me', ['1'], { store, now: () => 1234 });
  assert.deepStrictEqual(store.db.wb_blocked_me, { 1: 1234 });
});

test('空缓存返回空 Set（不是 null）', async () => {
  const s = await getBlockedCache('me', { store: memStore(), now: () => 0 });
  assert.ok(s instanceof Set);
  assert.strictEqual(s.size, 0);
});

test('默认 30 天过期：29 天内仍在，超过 30 天视为不存在', async () => {
  const store = memStore();
  await addToBlockedCache('me', ['old'], { store, now: () => 0 });
  await addToBlockedCache('me', ['new'], { store, now: () => 20 * DAY });
  const at29 = await getBlockedCache('me', { store, now: () => 29 * DAY });
  assert.ok(at29.has('old') && at29.has('new'));
  const at31 = await getBlockedCache('me', { store, now: () => 31 * DAY });
  assert.ok(!at31.has('old'), '30 天前写入的条目应过期');
  assert.ok(at31.has('new'));
});

test('ttlMs 可覆盖', async () => {
  const store = memStore();
  await addToBlockedCache('me', ['1'], { store, now: () => 0 });
  const s = await getBlockedCache('me', { store, now: () => 101, ttlMs: 100 });
  assert.strictEqual(s.size, 0);
});

test('按 myUid 隔离：A 账号的缓存 B 账号读不到', async () => {
  const store = memStore();
  await addToBlockedCache('meA', ['1'], { store, now: () => 0 });
  const b = await getBlockedCache('meB', { store, now: () => 0 });
  assert.strictEqual(b.size, 0);
  await addToBlockedCache('meB', ['2'], { store, now: () => 0 });
  const a = await getBlockedCache('meA', { store, now: () => 0 });
  assert.deepStrictEqual([...a], ['1']);
});

test('合并写入：不覆盖已有条目；重复写入刷新 ts', async () => {
  const store = memStore();
  await addToBlockedCache('me', ['1', '2'], { store, now: () => 0 });
  await addToBlockedCache('me', ['2', '3'], { store, now: () => 10 * DAY });
  assert.deepStrictEqual(store.db.wb_blocked_me, { 1: 0, 2: 10 * DAY, 3: 10 * DAY });
  // 第 35 天：'1' 已过期，'2'（第 10 天刷新过）仍在
  const s = await getBlockedCache('me', { store, now: () => 35 * DAY });
  assert.deepStrictEqual([...s].sort(), ['2', '3']);
});

test('写入时顺带清理已过期条目，存储不无限增长', async () => {
  const store = memStore();
  await addToBlockedCache('me', ['old'], { store, now: () => 0 });
  await addToBlockedCache('me', ['new'], { store, now: () => 31 * DAY });
  assert.deepStrictEqual(store.db.wb_blocked_me, { new: 31 * DAY });
});

test('空 id 被忽略，不写入 "" 键', async () => {
  const store = memStore();
  await addToBlockedCache('me', ['', null, undefined, '5'], { store, now: () => 0 });
  assert.deepStrictEqual(Object.keys(store.db.wb_blocked_me), ['5']);
});

test('myUid 为空时 add 抛错（不写 wb_blocked_ 无主键），get 返回空 Set', async () => {
  const store = memStore();
  await assert.rejects(() => addToBlockedCache('', ['1'], { store, now: () => 0 }), /myUid/);
  await assert.rejects(() => addToBlockedCache(null, ['1'], { store, now: () => 0 }), /myUid/);
  assert.deepStrictEqual(Object.keys(store.db), []);
  const s = await getBlockedCache(null, { store, now: () => 0 });
  assert.strictEqual(s.size, 0);
});

test('存储里是坏数据时 get 不抛错，返回空 Set；add 能覆盖修复', async () => {
  const store = memStore();
  store.db.wb_blocked_me = 'garbage';
  const s = await getBlockedCache('me', { store, now: () => 0 });
  assert.strictEqual(s.size, 0);
  await addToBlockedCache('me', ['1'], { store, now: () => 0 });
  assert.deepStrictEqual(store.db.wb_blocked_me, { 1: 0 });
});
