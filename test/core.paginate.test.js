'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { paginate } = require('../core.js');

// 造一个 page 分页的假接口：3 页，每页 20 人，第 4 页空
function makePageFetcher(totalUsers) {
  return async (url) => {
    const page = Number(new URL('https://x.com' + url).searchParams.get('page'));
    const start = (page - 1) * 20;
    const users = [];
    for (let i = start; i < Math.min(start + 20, totalUsers); i++) users.push({ id: 1000 + i });
    return { data: { users, total_number: totalUsers } };
  };
}
const pageSpec = {
  url: (p) => `/x?page=${p}`, pageMode: 'page', initial: 1,
  list: (r) => r.data.users, uid: (u) => u.id, total: (r) => r.data.total_number, next: () => null,
};

test('page 分页翻过第一页，抓全 55 人（回归 §3：不再停在 20）', async () => {
  const res = await paginate(pageSpec, { fetchJson: makePageFetcher(55) });
  assert.strictEqual(res.ids.length, 55);
  assert.ok(res.pages >= 3);
  assert.strictEqual(res.endReason, 'exhausted');
});

test('抓取上限 max 生效且标记 endReason=max', async () => {
  const res = await paginate(pageSpec, { fetchJson: makePageFetcher(1000), max: 40 });
  assert.strictEqual(res.ids.length, 40);
  assert.strictEqual(res.endReason, 'max');
});

test('shouldStop 中断，endReason=stopped', async () => {
  let n = 0;
  const res = await paginate(pageSpec, { fetchJson: makePageFetcher(1000), shouldStop: () => (++n > 1) });
  assert.ok(res.ids.length <= 40);
  assert.strictEqual(res.endReason, 'stopped');
});

test('去重：跨页重复 id 不计两次', async () => {
  const dupFetch = async () => ({ data: { users: [{ id: 7 }, { id: 7 }, { id: 8 }], total_number: 2 } });
  // list 恒返回同 3 人；第二页应因无新增 + 无推进而终止
  const spec = { ...pageSpec, url: () => '/x?page=1' };
  const res = await paginate(spec, { fetchJson: dupFetch, max: 100 });
  assert.deepStrictEqual(res.ids.sort(), ['7', '8']);
});

test('cursor 分页按 next 推进，next 无效即止（回归 H2 终止语义）', async () => {
  const pages = [
    { data: { users: [{ id: 1 }], total_number: 2, next_cursor: 99 } },
    { data: { users: [{ id: 2 }], total_number: 2, next_cursor: 0 } }, // 0 = 到底
  ];
  let i = 0;
  const spec = { url: () => '/c', pageMode: 'cursor', initial: 0,
    list: (r) => r.data.users, uid: (u) => u.id, total: (r) => r.data.total_number, next: (r) => r.data.next_cursor };
  const res = await paginate(spec, { fetchJson: async () => pages[i++] });
  assert.deepStrictEqual(res.ids, ['1', '2']);
});

test('平台墙：翻到空但 total 更大时 reachedWall=true（回归 H4）', async () => {
  const res = await paginate(pageSpec, { fetchJson: makePageFetcher(40) /* 实到40 */ });
  // 手工构造 total 虚高：包一层
  const wallFetch = async (url) => { const r = await makePageFetcher(40)(url); r.data.total_number = 5000; return r; };
  const res2 = await paginate(pageSpec, { fetchJson: wallFetch });
  assert.strictEqual(res2.reachedWall, true);
});
