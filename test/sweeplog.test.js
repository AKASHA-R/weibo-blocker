'use strict';
const test = require('node:test');
const assert = require('node:assert');
const SL = require('../sweeplog.js');

const NOW = 1_800_000_000_000;
const raw = (over) => ({
  targetUid: ' 8100000004 ', targetName: '示例博主丙', friendsCount: 560, paths: ['/u/8100000004'],
  sources: [{ key: 'follows', kind: 'follows' },
    { key: 'likers:5001', kind: 'likers', mid: '5001', mblogid: 'B5001', likes: 1570 },
    { key: 'likers:5002', kind: 'likers', mid: '5002', mblogid: 'B5002', likes: 340 }],
  ...(over || {}),
});

test('sanitizeRecord：uid 归一化，来源补 status pending / fails 0，时间戳取 now', () => {
  const r = SL.sanitizeRecord(raw(), NOW);
  assert.strictEqual(r.targetUid, '8100000004');
  assert.strictEqual(r.v, 1);
  assert.deepStrictEqual(r.sources.map((s) => [s.key, s.status, s.fails]),
    [['follows', 'pending', 0], ['likers:5001', 'pending', 0], ['likers:5002', 'pending', 0]]);
  assert.strictEqual(r.createdAt, NOW);
  assert.strictEqual(r.sources[1].likes, 1570);
});

test('sanitizeRecord：坏输入一律 null 或被丢弃', () => {
  assert.strictEqual(SL.sanitizeRecord(null, NOW), null);
  assert.strictEqual(SL.sanitizeRecord(raw({ targetUid: 'abc' }), NOW), null);
  assert.strictEqual(SL.sanitizeRecord(raw({ sources: [] }), NOW), null);
  // key 与 kind/mid 对不上的来源丢弃；同 key 重复只留第一个；来源数截到 MAX_SOURCES
  const r = SL.sanitizeRecord(raw({ sources: [{ key: 'likers:1', kind: 'likers', mid: '2' }, { key: 'follows', kind: 'follows' },
    { key: 'follows', kind: 'follows' }, { key: 'x', kind: 'evil' }] }), NOW);
  assert.deepStrictEqual(r.sources.map((s) => s.key), ['follows']);
  const many = Array.from({ length: 400 }, (_, i) => ({ key: 'likers:' + i, kind: 'likers', mid: String(i) }));
  assert.strictEqual(SL.sanitizeRecord(raw({ sources: many }), NOW).sources.length, SL.MAX_SOURCES);
  // 字符串截断、paths 只留以 / 开头的字符串且最多 5 个、friendsCount / likes 非数字给 null
  const odd = SL.sanitizeRecord(raw({ targetName: 'x'.repeat(500), paths: ['/a', 5, 'http://evil', '/b', '/c', '/d', '/e', '/f'], friendsCount: 'NaN' }), NOW);
  assert.strictEqual(odd.targetName.length, 60);
  assert.deepStrictEqual(odd.paths, ['/a', '/b', '/c', '/d', '/e']);
  assert.strictEqual(odd.friendsCount, null);
});

test('sanitizeRecord：mid 不是字符串（数组 / 带 toString 的对象 / 数字，含超过 2^53 已丢精度的）一律丢弃，不强转；带空白的 mid 不改写、丢弃', () => {
  const r = SL.sanitizeRecord(raw({ sources: [
    { key: 'likers:5001', kind: 'likers', mid: [5001] },
    { key: 'likers:5001', kind: 'likers', mid: { toString: () => '5001' } },
    { key: 'likers:5001', kind: 'likers', mid: 5001 },
    { key: 'likers:5012345678901235000', kind: 'likers', mid: 5012345678901234567 },
    { key: 'likers: 5003 ', kind: 'likers', mid: ' 5003 ' },
    { key: 'likers:5004', kind: 'likers', mid: ' 5004 ' },
    { key: 'likers:5002', kind: 'likers', mid: '5002' },
  ] }), NOW);
  assert.deepStrictEqual(r.sources.map((s) => [s.key, s.mid]), [['likers:5002', '5002']]);
});

test('sanitizeRecord：mblogid 只收 1–40 位字母数字的字符串，原样保存不截断；不合规给 null 但来源保留', () => {
  const src = (mblogid) => ({ key: 'likers:5001', kind: 'likers', mid: '5001', mblogid });
  const one = (v) => SL.sanitizeRecord(raw({ sources: [src(v)] }), NOW).sources[0];
  assert.strictEqual(one('B5001').mblogid, 'B5001');
  assert.strictEqual(one('Q'.repeat(40)).mblogid, 'Q'.repeat(40));
  for (const bad of ['M'.repeat(41), { a: 1 }, ['B5001'], 12345, '../../<img src=x>', 'B 5001', '']) {
    const s = one(bad);
    assert.strictEqual(s.mblogid, null, JSON.stringify(bad));
    assert.strictEqual(s.key, 'likers:5001');
    assert.strictEqual(s.mid, '5001');
  }
  assert.strictEqual(one(undefined).mblogid, null);
});

test('sanitizeRecord：likes 非数字给 null；path 截断；mid 非数字或超长的来源丢弃；不修改入参', () => {
  const input = raw({
    paths: ['/' + 'p'.repeat(500)],
    sources: [
      { key: 'likers:5001', kind: 'likers', mid: '5001', mblogid: 'M'.repeat(100), likes: 'many' },
      { key: 'likers:abc', kind: 'likers', mid: 'abc' },
      { key: 'likers:' + '9'.repeat(41), kind: 'likers', mid: '9'.repeat(41) },
      { key: 'follows', kind: 'follows', mid: '7', mblogid: 'X', likes: 3, status: 'done', fails: 9 },
    ],
  });
  const snap = JSON.stringify(input);
  const r = SL.sanitizeRecord(input, NOW);
  assert.deepStrictEqual(r.sources.map((s) => s.key), ['likers:5001', 'follows']);
  assert.strictEqual(r.sources[0].likes, null);
  assert.strictEqual(r.sources[0].mblogid, null);   // 超过 40 位：不截断，给 null
  // 关注来源不带帖子字段；入参里夹带的 status / fails 不被采信，一律从 pending / 0 开始
  assert.deepStrictEqual(r.sources[1], { key: 'follows', kind: 'follows', mid: null, mblogid: null, likes: null, status: 'pending', fails: 0 });
  assert.strictEqual(r.paths[0].length, 200);
  assert.strictEqual(r.updatedAt, NOW);
  assert.strictEqual(JSON.stringify(input), snap);
});

test('markSources：done / error 更新状态；error 累计到 MAX_FAILS 记 given-up', () => {
  let m = SL.beginRecord({}, raw(), NOW);
  m = SL.markSources(m, '8100000004', [{ key: 'follows', result: 'done' }, { key: 'likers:5001', result: 'error' }], NOW + 1);
  const r = m['8100000004'];
  assert.deepStrictEqual(r.sources.map((s) => [s.status, s.fails]), [['done', 0], ['pending', 1], ['pending', 0]]);
  assert.strictEqual(r.updatedAt, NOW + 1);
  m = SL.markSources(m, '8100000004', [{ key: 'likers:5001', result: 'error' }], NOW + 2);
  assert.strictEqual(m['8100000004'].sources[1].status, 'given-up');
});

test('markSources：全部 done / given-up 后记录被删；记录不存在时不复活；未知 key、未知 result 忽略；done 之后不会被 error 改回', () => {
  let m = SL.beginRecord({}, raw({ sources: [{ key: 'follows', kind: 'follows' }] }), NOW);
  assert.deepStrictEqual(SL.markSources(m, '8100000004', [{ key: 'follows', result: 'done' }], NOW), {});
  assert.deepStrictEqual(SL.markSources({}, '8100000004', [{ key: 'follows', result: 'done' }], NOW), {});
  m = SL.beginRecord({}, raw(), NOW);
  const same = SL.markSources(m, '8100000004', [{ key: 'nope', result: 'done' }, { key: 'follows', result: 'weird' }], NOW);
  assert.deepStrictEqual(same['8100000004'].sources.map((s) => s.status), ['pending', 'pending', 'pending']);
  let d = SL.markSources(m, '8100000004', [{ key: 'follows', result: 'done' }], NOW);
  d = SL.markSources(d, '8100000004', [{ key: 'follows', result: 'error' }], NOW);
  assert.strictEqual(d['8100000004'].sources[0].status, 'done');
});

test('markSources：targetUid 归一化；不修改入参；updates 非数组时原样返回', () => {
  const m = SL.beginRecord({}, raw(), NOW);
  const snap = JSON.stringify(m);
  const n = SL.markSources(m, ' 8100000004 ', [{ key: 'follows', result: 'done' }], NOW + 9);
  assert.strictEqual(n['8100000004'].sources[0].status, 'done');
  assert.strictEqual(JSON.stringify(m), snap);
  assert.strictEqual(SL.markSources(m, '8100000004', null, NOW), m);
});

test('beginRecord：同一目标再次 begin 覆盖旧记录，paths 取并集；不修改入参', () => {
  const m1 = SL.beginRecord({}, raw({ paths: ['/n/旧昵称'] }), NOW);
  const snap = JSON.stringify(m1);
  const m2 = SL.beginRecord(m1, raw({ paths: ['/u/8100000004'] }), NOW + 5);
  assert.deepStrictEqual(m2['8100000004'].paths.sort(), ['/n/旧昵称', '/u/8100000004'].sort());
  assert.strictEqual(m2['8100000004'].createdAt, NOW + 5);
  assert.strictEqual(JSON.stringify(m1), snap);
});

test('beginRecord：覆盖时来源状态重置为 pending；坏记录原样返回 map；并集后 paths 仍最多 5 个', () => {
  let m = SL.beginRecord({}, raw({ paths: ['/a', '/b', '/c'] }), NOW);
  m = SL.markSources(m, '8100000004', [{ key: 'follows', result: 'done' }], NOW);
  const m2 = SL.beginRecord(m, raw({ paths: ['/d', '/e', '/f'] }), NOW + 1);
  assert.deepStrictEqual(m2['8100000004'].sources.map((s) => s.status), ['pending', 'pending', 'pending']);
  assert.strictEqual(m2['8100000004'].paths.length, 5);
  assert.deepStrictEqual(m2['8100000004'].paths.slice(0, 3), ['/d', '/e', '/f']);
  assert.strictEqual(SL.beginRecord(m, raw({ targetUid: '' }), NOW), m);
});

test('dismissRecord：删掉该目标（uid 归一化），其他目标不动；不存在时原样返回；不修改入参', () => {
  let m = SL.beginRecord({}, raw(), NOW);
  m = SL.beginRecord(m, raw({ targetUid: '111222333' }), NOW);
  const snap = JSON.stringify(m);
  const d = SL.dismissRecord(m, ' 8100000004 ');
  assert.deepStrictEqual(Object.keys(d), ['111222333']);
  assert.strictEqual(JSON.stringify(m), snap);
  assert.strictEqual(SL.dismissRecord(m, '999'), m);
});

test('liveRecords：过期（超过 7 天）与没有 pending 来源的记录不返回；刚好 7 天还在', () => {
  const m = SL.beginRecord({}, raw(), NOW);
  assert.strictEqual(Object.keys(SL.liveRecords(m, NOW + SL.SWEEP_TTL_MS)).length, 1);
  assert.strictEqual(Object.keys(SL.liveRecords(m, NOW + SL.SWEEP_TTL_MS + 1)).length, 0);
  assert.deepStrictEqual(SL.liveRecords(null, NOW), {});
  assert.deepStrictEqual(SL.liveRecords({ x: 'garbage', y: { sources: 'no' } }, NOW), {});
});

test('liveRecords：过期按 createdAt 算——之后 mark 过（updatedAt 新）也照样过期', () => {
  const OLD = NOW - SL.SWEEP_TTL_MS - 10;
  let m = SL.beginRecord({}, raw(), OLD);
  m = SL.markSources(m, '8100000004', [{ key: 'follows', result: 'done' }], NOW);
  assert.strictEqual(m['8100000004'].createdAt, OLD);
  assert.strictEqual(m['8100000004'].updatedAt, NOW);
  assert.deepStrictEqual(SL.liveRecords(m, NOW), {});
});

test('liveRecords：全部 done / given-up 的、键与 targetUid 对不上的记录不返回', () => {
  const rec = SL.sanitizeRecord(raw(), NOW);
  const finished = { ...rec, sources: rec.sources.map((s, i) => ({ ...s, status: i ? 'given-up' : 'done' })) };
  assert.deepStrictEqual(SL.liveRecords({ 8100000004: finished }, NOW), {});
  assert.deepStrictEqual(SL.liveRecords({ 111: rec }, NOW), {});
  assert.deepStrictEqual(Object.keys(SL.liveRecords({ 8100000004: rec }, NOW)), ['8100000004']);
});

test('pendingSources / isUnfinished', () => {
  let m = SL.beginRecord({}, raw(), NOW);
  m = SL.markSources(m, '8100000004', [{ key: 'follows', result: 'done' }], NOW);
  assert.deepStrictEqual(SL.pendingSources(m['8100000004']).map((s) => s.key), ['likers:5001', 'likers:5002']);
  assert.strictEqual(SL.isUnfinished(m['8100000004']), true);
  assert.strictEqual(SL.isUnfinished(null), false);
});

// ── 后台服务 ──────────────────────────────────────────

function memStore() {
  const data = {};
  const s = {
    data, gets: 0, sets: 0,
    get: async (k) => { s.gets += 1; return { [k]: data[k] }; },
    set: async (o) => { s.sets += 1; Object.assign(data, JSON.parse(JSON.stringify(o))); },
  };
  return s;
}
const ME = '1001';
const KEY = `wb_sweeps_${ME}`;

test('服务：begin → get → mark → 完成后 get 为空；键是 wb_sweeps_${myUid}', async () => {
  const store = memStore();
  let t = NOW;
  const svc = SL.createSweepLog({ store, now: () => t });
  assert.deepStrictEqual(await svc.handle({ op: 'begin', myUid: ` ${ME} `, record: raw() }), { ok: true });
  assert.deepStrictEqual(Object.keys(store.data), [KEY]);
  assert.strictEqual(store.data[KEY]['8100000004'].sources.length, 3);

  const got = await svc.handle({ op: 'get', myUid: ME });
  assert.deepStrictEqual(Object.keys(got.records), ['8100000004']);
  assert.strictEqual(got.records['8100000004'].targetName, '示例博主丙');

  t = NOW + 10;
  const r1 = await svc.handle({ op: 'mark', myUid: ME, targetUid: '8100000004',
    updates: [{ key: 'follows', result: 'done' }, { key: 'likers:5001', result: 'done' }] });
  assert.deepStrictEqual(r1, { ok: true, finished: false });
  assert.strictEqual(store.data[KEY]['8100000004'].updatedAt, NOW + 10);

  const r2 = await svc.handle({ op: 'mark', myUid: ME, targetUid: '8100000004',
    updates: [{ key: 'likers:5002', result: 'done' }] });
  assert.deepStrictEqual(r2, { ok: true, finished: true });
  assert.deepStrictEqual(store.data[KEY], {});
  assert.deepStrictEqual(await svc.handle({ op: 'get', myUid: ME }), { records: {} });
});

test('服务：dismiss 之后迟到的 mark 不复活记录', async () => {
  const store = memStore();
  const svc = SL.createSweepLog({ store, now: () => NOW });
  await svc.handle({ op: 'begin', myUid: ME, record: raw() });
  await svc.handle({ op: 'begin', myUid: ME, record: raw({ targetUid: '111222333' }) });
  assert.deepStrictEqual(await svc.dismiss(ME, ' 8100000004 '), { ok: true });
  assert.deepStrictEqual(Object.keys(store.data[KEY]), ['111222333']);
  const late = await svc.handle({ op: 'mark', myUid: ME, targetUid: '8100000004',
    updates: [{ key: 'likers:5001', result: 'error' }] });
  assert.strictEqual(late.ok, true);
  assert.deepStrictEqual(Object.keys(store.data[KEY]), ['111222333']);
  const got = await svc.handle({ op: 'get', myUid: ME });
  assert.deepStrictEqual(Object.keys(got.records), ['111222333']);
});

test('服务：dismiss 与 mark 并发（两种提交顺序）都串行处理，被忽略的记录不复活', async () => {
  const tick = () => new Promise((r) => setImmediate(r));
  for (const dismissFirst of [true, false]) {
    const slow = memStore();
    const { get, set } = slow;
    slow.get = async (k) => { await tick(); await tick(); return get(k); };
    slow.set = async (o) => { await tick(); return set(o); };
    const svc = SL.createSweepLog({ store: slow, now: () => NOW });
    await svc.handle({ op: 'begin', myUid: ME, record: raw() });
    const dis = () => svc.dismiss(ME, '8100000004');
    const mark = () => svc.handle({ op: 'mark', myUid: ME, targetUid: '8100000004',
      updates: [{ key: 'likers:5001', result: 'error' }] });
    const replies = await Promise.all(dismissFirst ? [dis(), mark()] : [mark(), dis()]);
    assert.deepStrictEqual(replies.map((r) => r.ok), [true, true], `dismissFirst=${dismissFirst}`);
    assert.deepStrictEqual(slow.data[KEY], {}, `dismissFirst=${dismissFirst}`);
  }
});

test('服务：myUid 为空 / 未知 op → error，不写存储', async () => {
  const store = memStore();
  const warns = [];
  const svc = SL.createSweepLog({ store, now: () => NOW, warn: (...a) => warns.push(a) });
  for (const msg of [
    { op: 'begin', myUid: '', record: raw() },
    { op: 'begin', myUid: '  ', record: raw() },
    { op: 'get' },
    { op: 'mark', myUid: null, targetUid: '8100000004', updates: [] },
    { op: 'nuke', myUid: ME },
    { myUid: ME },
    null,
    { op: 'begin', myUid: ME, record: raw({ sources: [] }) },
    { op: 'mark', myUid: ME, targetUid: '', updates: [] },
  ]) {
    const r = await svc.handle(msg);
    assert.strictEqual(typeof r.error, 'string', JSON.stringify(msg));
    assert.ok(!('ok' in r));
  }
  assert.strictEqual(store.sets, 0);
  assert.deepStrictEqual(store.data, {});
  const d1 = await svc.dismiss('', '8100000004');
  const d2 = await svc.dismiss(ME, '');
  assert.strictEqual(typeof d1.error, 'string');
  assert.strictEqual(typeof d2.error, 'string');
  assert.strictEqual(store.sets, 0);
});

test('服务：同一账号并发 begin + mark 串行处理，结果与顺序执行一致', async () => {
  // 慢 store：每次读写都让出若干轮事件循环，不串行就会读到旧值互相覆盖
  const slow = memStore();
  const tick = () => new Promise((r) => setImmediate(r));
  const { get, set } = slow;
  slow.get = async (k) => { await tick(); await tick(); return get(k); };
  slow.set = async (o) => { await tick(); return set(o); };
  const svc = SL.createSweepLog({ store: slow, now: () => NOW });
  const ops = [
    { op: 'begin', myUid: ME, record: raw() },
    { op: 'begin', myUid: ME, record: raw({ targetUid: '111222333' }) },
    { op: 'mark', myUid: ME, targetUid: '8100000004', updates: [{ key: 'follows', result: 'done' }] },
    { op: 'mark', myUid: ME, targetUid: '111222333', updates: [{ key: 'likers:5001', result: 'error' }] },
  ];
  const replies = await Promise.all(ops.map((m) => svc.handle(m)));

  const seqStore = memStore();
  const seq = SL.createSweepLog({ store: seqStore, now: () => NOW });
  const seqReplies = [];
  for (const m of ops) seqReplies.push(await seq.handle(m));

  assert.deepStrictEqual(replies, seqReplies);
  assert.deepStrictEqual(slow.data, seqStore.data);
  assert.deepStrictEqual(Object.keys(slow.data[KEY]).sort(), ['111222333', '8100000004']);
  assert.strictEqual(slow.data[KEY]['8100000004'].sources[0].status, 'done');
  assert.strictEqual(slow.data[KEY]['111222333'].sources[1].fails, 1);
});

test('服务：store.set 抛错 → 回 { error }，不抛；warn 被调用', async () => {
  const store = memStore();
  store.set = async () => { throw new Error('QUOTA_BYTES quota exceeded'); };
  const warns = [];
  const svc = SL.createSweepLog({ store, now: () => NOW, warn: (...a) => warns.push(a) });
  const r = await svc.handle({ op: 'begin', myUid: ME, record: raw() });
  assert.ok(/quota/.test(r.error), r.error);
  assert.strictEqual(warns.length, 1);
  // 失败之后串行链不卡死：后续消息照常处理
  store.data[KEY] = { 8100000004: SL.sanitizeRecord(raw(), NOW) };
  const m = await svc.handle({ op: 'mark', myUid: ME, targetUid: '8100000004', updates: [{ key: 'follows', result: 'done' }] });
  assert.ok(m.error);
  assert.strictEqual(warns.length, 2);
  const d = await svc.dismiss(ME, '8100000004');
  assert.ok(d.error);
  assert.strictEqual(warns.length, 3);
  const g = await svc.handle({ op: 'get', myUid: ME });
  assert.deepStrictEqual(Object.keys(g.records), ['8100000004']);
});

test('服务：get 顺带不写存储；begin / mark 写入时把过期记录清掉', async () => {
  const store = memStore();
  store.data[KEY] = {
    111222333: SL.sanitizeRecord(raw({ targetUid: '111222333' }), NOW - SL.SWEEP_TTL_MS - 1),
    8100000004: SL.sanitizeRecord(raw(), NOW),
    junk: 'garbage',
  };
  const svc = SL.createSweepLog({ store, now: () => NOW });
  const g = await svc.handle({ op: 'get', myUid: ME });
  assert.deepStrictEqual(Object.keys(g.records), ['8100000004']);
  assert.strictEqual(store.sets, 0);
  assert.ok(store.data[KEY]['111222333']);

  // 什么都没改、也没有可清的 → mark 不写
  const clean = memStore();
  clean.data[KEY] = { 8100000004: SL.sanitizeRecord(raw(), NOW) };
  const svc2 = SL.createSweepLog({ store: clean, now: () => NOW });
  await svc2.handle({ op: 'mark', myUid: ME, targetUid: '8100000004', updates: [{ key: 'nope', result: 'done' }] });
  assert.strictEqual(clean.sets, 0);

  // mark 一个不存在的目标：本身没改动，但有过期 / 坏记录要清 → 写入时清掉
  await svc.handle({ op: 'mark', myUid: ME, targetUid: '999', updates: [{ key: 'follows', result: 'done' }] });
  assert.strictEqual(store.sets, 1);
  assert.deepStrictEqual(Object.keys(store.data[KEY]), ['8100000004']);

  // begin 一定写入，且同样清过期
  store.data[KEY]['111222333'] = SL.sanitizeRecord(raw({ targetUid: '111222333' }), NOW - SL.SWEEP_TTL_MS - 1);
  await svc.handle({ op: 'begin', myUid: ME, record: raw({ targetUid: '444555666' }) });
  assert.deepStrictEqual(Object.keys(store.data[KEY]).sort(), ['444555666', '8100000004']);
});
