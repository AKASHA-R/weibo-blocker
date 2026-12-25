'use strict';
// 主页一键抓取（有赞帖子点赞者；TA 的关注勾了才抓）的合并与入口编排。
// 设计：docs/superpowers/specs/2026-12-19-profile-sweep-design.md；计划 Task 2。
const test = require('node:test');
const assert = require('node:assert');
const ui = require('../ui.js');
const core = require('../core.js');

const { mergeSweepSources } = ui;

function fetchedOf(ids, labels, extra) {
  return { ids, labels: new Map(Object.entries(labels || {})), total: ids.length, endReason: 'exhausted', reachedWall: false, ...extra };
}
function src(kind, ids, postId, labels, extra) {
  return { key: kind === 'follows' ? 'follows' : 'likers:' + postId, kind, postId, title: kind, fetched: fetchedOf(ids, labels, extra) };
}

test('mergeSweepSources：跨来源去重归第一次出现的来源', () => {
  const r = mergeSweepSources([src('follows', ['1', '2']), src('likers', ['2', '3'], 'm1')], new Set(['9']), new Set());
  assert.deepStrictEqual(r.groups.map((g) => g.ids), [['1', '2'], ['3']]);
  assert.deepStrictEqual(r.reviewList.map((c) => c.uid), ['1', '2', '3']);
  assert.match(r.reviewList[2].label, / · 第 1 条帖子$/);
  assert.match(r.reviewList[1].label, / · 关注$/);
});

test('mergeSweepSources：白名单与已拉黑排除并按组计数', () => {
  const r = mergeSweepSources([
    src('follows', ['1', 'w', 'b'], undefined, { 1: '甲' }),
    src('likers', ['w', '2', 'b', '3'], 'm1', { 2: '乙' }),
    src('likers', ['3', '4'], 'm2', { 3: '丙' }),
  ], new Set(['w']), new Set(['b']));
  assert.deepStrictEqual(r.groups.map((g) => g.ids), [['1'], ['2', '3'], ['4']]);
  assert.deepStrictEqual(r.groups.map((g) => [g.inWl, g.inBlocked]), [[1, 1], [0, 0], [0, 0]]);
  assert.deepStrictEqual(r.stats, { fetchedTotal: 9, unique: 6, inWl: 1, inBlocked: 1 });
  assert.deepStrictEqual(r.reviewList.map((c) => c.uid), ['1', '2', '3', '4']);
  assert.strictEqual(r.reviewList[0].label, '甲 · 关注');
  // 昵称只在后一个来源里有，也要用上；归属仍是第一次出现的来源
  assert.strictEqual(r.reviewList[2].label, '丙 · 第 1 条帖子');
  assert.strictEqual(r.reviewList[3].label, 'UID 4 · 第 2 条帖子');
  // cleanList 的 label 是纯昵称（入队 / 看板显示用），不带来源后缀
  assert.deepStrictEqual(r.groups[1].cleanList, [{ uid: '2', label: '乙' }, { uid: '3', label: '丙' }]);
  assert.deepStrictEqual(r.groups[2].cleanList, [{ uid: '4', label: '' }]);
  assert.strictEqual(r.groups[1].source.postId, 'm1');
});

// ── runProfileSweep：经 _setDeps 注入抓取器 / 审核弹窗 / 队列，confirm 用 global 桩 ──
const TARGET = { uid: '8100000004', screenName: '示例博主丙', friendsCount: 560 };
// 2026-12-20：来源由用户勾选。既有测试钉的是「两个都勾」的行为，跑法里显式传这个选择
const BOTH = { follows: true, likers: true };
const post = (mid, likes, isTop) => ({ mid, mblogid: 'B' + mid, likes, isTop: !!isTop, isRepost: false });

function sweepDeps(log, extra) {
  return {
    extractMyUid: () => '100',
    buildMyWhitelist: async () => new Set(['w1']),
    getBlockedCache: async () => new Set(['b1']),
    showBlockReviewModal: async (list, opts) => { log.modal.push({ list, opts }); return { confirmed: true, ids: list.map((c) => c.uid) }; },
    queueCall: async (op, args) => { log.calls.push({ op, args }); return { added: args.entries.length, dupes: 0, state: { status: 'running' } }; },
    maybeRunQueue: () => {},
    API_SPEC: { following: { name: 'following' } },
    scanRecentPosts: async (uid, n) => {
      log.scan.push({ uid, n });
      const picked = [post('5001', 1570, true), post('5002', 340, true)];
      return { own: [...picked, post('5003', 0)], picked, pages: 1, endReason: 'enough' };
    },
    paginate: async (spec, opts) => {
      log.paginate.push(opts.arg);
      return fetchedOf(['w1', 'b1', 'x1'], { x1: '甲' }, { total: 560, reachedWall: true });
    },
    fetchPostLikers: async (mid, opts) => {
      log.likers.push({ mid, max: opts.max });
      return fetchedOf(['l' + mid], {}, { total: 3 });
    },
    ...extra,
  };
}

async function runSweep(extra, opts = {}) {
  const log = { calls: [], modal: [], scan: [], paginate: [], likers: [], msgs: [], confirms: [] };
  const restore = ui._setDeps(sweepDeps(log, extra));
  const prevConfirm = global.confirm;
  global.confirm = (t) => { log.confirms.push(t); return opts.confirm !== undefined ? opts.confirm : true; };
  try {
    await ui.runProfileSweep(opts.target || TARGET, '100', { set: (t) => log.msgs.push(t) }, opts.shouldStop || (() => false), opts.n || 50,
      { pick: opts.pick || BOTH });
  } finally {
    restore();
    if (prevConfirm === undefined) delete global.confirm; else global.confirm = prevConfirm;
  }
  log.last = log.msgs[log.msgs.length - 1];
  return log;
}

test('确认框文案：关注约 min(friends,200)、有赞帖数、置顶数、点赞者预计最多、合计', async () => {
  const log = await runSweep();
  assert.strictEqual(log.confirms.length, 1);
  assert.strictEqual(log.confirms[0],
    '@示例博主丙：关注约 200 人；最近 3 条微博里 2 条有赞（含置顶 2 条），点赞者预计最多约 400 人。合计预计最多约 600 人（去重前）。开始抓取？');
  assert.deepStrictEqual(log.scan, [{ uid: '8100000004', n: 50 }]);
});

test('全部帖子 0 赞时只抓关注', async () => {
  const log = await runSweep({
    scanRecentPosts: async () => ({ own: [post('5003', 0), post('5004', 0)], picked: [], pages: 1, endReason: 'enough' }),
  });
  assert.match(log.confirms[0], /最近 2 条微博都没有人点赞/);
  assert.strictEqual(log.likers.length, 0);
  assert.deepStrictEqual(log.paginate, ['8100000004']);
  assert.strictEqual(log.calls.length, 1, log.msgs.join('\n'));
  assert.strictEqual(log.calls[0].args.task.kind, 'follows');
  assert.deepStrictEqual(log.calls[0].args.entries, [{ uid: 'x1', label: '甲' }]);
});

test('中途限流保留已抓部分并停止后续来源', async () => {
  const asked = [];
  const log = await runSweep({
    scanRecentPosts: async () => {
      const picked = [post('5001', 300), post('5002', 200), post('5003', 100)];
      return { own: picked, picked, pages: 1, endReason: 'enough' };
    },
    fetchPostLikers: async (mid, opts) => {
      asked.push(mid);
      return fetchedOf(['l' + mid], {}, mid === '5002' ? { endReason: 'ratelimited', total: null } : {});
    },
  });
  // 不能靠抛错表示"不该被请求"——runProfileSweep 会把来源抛错记成失败并继续，测不出截断失效
  assert.deepStrictEqual(asked, ['5001', '5002']);
  assert.ok(!log.msgs.some((m) => /抓取失败/.test(m)), log.msgs.join('\n'));
  assert.deepStrictEqual(log.modal.length, 1, log.msgs.join('\n'));
  assert.deepStrictEqual(log.modal[0].list.map((c) => c.uid), ['x1', 'l5001', 'l5002']);
  assert.ok(log.msgs.some((m) => /第 3 条起未抓/.test(m)), log.msgs.join('\n'));
  assert.match(log.last, /第 3 条起未抓/);
  assert.deepStrictEqual(log.calls.map((c) => c.args.task.postId), [null, 'B5001', 'B5002']);
});

// 审查：每个来源各建 throttle → 418 后的降速、冷却计数到下一个来源就清零，反复撞 418 也不停。
// 一键抓取全程（白名单、扫描、关注、每条帖子的 weibo.com 回落段）必须共用同一个节流器。
test('全程共用一个 weibo.com 节流器：白名单、扫描、关注、每条帖子', async () => {
  const seen = [];
  const log = await runSweep({
    buildMyWhitelist: async (o) => { seen.push(['wl', o.throttle]); return new Set(['w1']); },
    scanRecentPosts: async (uid, n, o) => {
      seen.push(['scan', o.throttle]);
      const picked = [post('5001', 300), post('5002', 200)];
      return { own: picked, picked, pages: 1, endReason: 'enough' };
    },
    paginate: async (spec, o) => { seen.push(['follows', o.throttle]); return fetchedOf(['x1']); },
    fetchPostLikers: async (mid, o) => { seen.push(['likers:' + mid, o.throttle]); return fetchedOf(['l' + mid]); },
  });
  assert.deepStrictEqual(seen.map((s) => s[0]), ['wl', 'scan', 'follows', 'likers:5001', 'likers:5002'], log.msgs.join('\n'));
  const t = seen[0][1];
  assert.ok(t && typeof t.run === 'function' && typeof t.snapshot === 'function', '应注入真实 throttle');
  for (const [k, th] of seen) assert.strictEqual(th, t, `${k} 没用共享 throttle`);
});

// 冷却桩：不真睡、零间隔；首探 418 一次、重试成功 = 冷却 1 次后恢复
const fastThrottle = (o) => core.createThrottle({ ...o, minIntervalMs: 0, sleep: async () => {} });
function likersWith418(mids418, asked) {
  return async (mid, o) => {
    asked.push(mid);
    let hit = mids418.includes(mid);
    await o.throttle.run(async () => {
      if (hit) { hit = false; throw new core.RateLimitedError(); }
      return {};
    });
    return fetchedOf(['l' + mid]);
  };
}
const threePosts = async () => {
  const picked = [post('5001', 300), post('5002', 200), post('5003', 100)];
  return { own: picked, picked, pages: 1, endReason: 'enough' };
};

test('累计冷却达上限：每次冷却后都恢复也要停止后续来源，写明第 k 条起未抓', async () => {
  const asked = [];
  const log = await runSweep({
    createThrottle: fastThrottle, scanRecentPosts: threePosts,
    fetchPostLikers: likersWith418(['5001', '5002'], asked),
  });
  assert.deepStrictEqual(asked, ['5001', '5002'], log.msgs.join('\n'));
  assert.deepStrictEqual(log.modal[0].list.map((c) => c.uid), ['x1', 'l5001', 'l5002']);
  assert.match(log.last, /限流/);
  assert.match(log.last, /第 3 条起未抓/);
  assert.deepStrictEqual(log.calls.map((c) => c.args.task.postId), [null, 'B5001', 'B5002']);
});

test('只冷却一次且已恢复：不截断，后续来源照抓', async () => {
  const asked = [];
  const log = await runSweep({
    createThrottle: fastThrottle, scanRecentPosts: threePosts,
    fetchPostLikers: likersWith418(['5001'], asked),
  });
  assert.deepStrictEqual(asked, ['5001', '5002', '5003'], log.msgs.join('\n'));
  assert.ok(!log.msgs.some((m) => /未抓/.test(m)), log.msgs.join('\n'));
});

test('累计冷却恰在最后一个来源达上限：没有后续来源，不报未抓', async () => {
  const asked = [];
  const log = await runSweep({
    createThrottle: fastThrottle, scanRecentPosts: threePosts,
    fetchPostLikers: likersWith418(['5001', '5003'], asked),
  });
  assert.deepStrictEqual(asked, ['5001', '5002', '5003'], log.msgs.join('\n'));
  assert.ok(!log.msgs.some((m) => /未抓/.test(m)), log.msgs.join('\n'));
  assert.match(log.last, /已加入队列 4 人/);
});

test('扫描期间冷却过但已恢复：确认框提示，且不计入抓取阶段的冷却预算', async () => {
  const asked = [];
  const log = await runSweep({
    createThrottle: fastThrottle,
    scanRecentPosts: async (uid, n, o) => {
      // 扫两页，每页首探 418 一次、重试成功 → 冷却 2 次（都已恢复，scan 不是 ratelimited）
      for (let page = 0; page < 2; page++) {
        let hit = true;
        await o.throttle.run(async () => { if (hit) { hit = false; throw new core.RateLimitedError(); } return {}; });
      }
      return threePosts();
    },
    fetchPostLikers: likersWith418([], asked),
  });
  assert.match(log.confirms[0], /已触发 2 次微博限流（已恢复）/);
  assert.deepStrictEqual(asked, ['5001', '5002', '5003'], log.msgs.join('\n'));
});

test('关注阶段就限流：帖子一条都不抓，已抓的关注照常审核', async () => {
  const log = await runSweep({
    paginate: async () => fetchedOf(['x1'], {}, { endReason: 'ratelimited', total: null }),
  });
  assert.strictEqual(log.likers.length, 0);
  assert.deepStrictEqual(log.modal[0].list.map((c) => c.uid), ['x1']);
  assert.match(log.last, /第 1 条起未抓/);
});

test('审核移除后按组过滤，空组不入队', async () => {
  const log = await runSweep({
    showBlockReviewModal: async (list) => ({ confirmed: true, ids: list.map((c) => c.uid).filter((u) => !u.startsWith('l')) }),
  });
  assert.strictEqual(log.calls.length, 1);
  assert.strictEqual(log.calls[0].args.task.kind, 'follows');
  assert.deepStrictEqual(log.calls[0].args.entries.map((e) => e.uid), ['x1']);
  assert.match(log.last, /已加入队列 1 人/);
});

test('跨来源去重：入队消息里同一 uid 只出现一次', async () => {
  const log = await runSweep({
    paginate: async () => fetchedOf(['x1', 'x2'], { x1: '甲', x2: '乙' }),
    fetchPostLikers: async (mid) => fetchedOf(mid === '5001' ? ['x2', 'x3'] : ['x3', 'x1', 'x4']),
  });
  const all = log.calls.flatMap((c) => c.args.entries.map((e) => e.uid));
  assert.deepStrictEqual(all, ['x1', 'x2', 'x3', 'x4']);
  assert.deepStrictEqual(log.calls.map((c) => c.args.entries.map((e) => e.uid)), [['x1', 'x2'], ['x3'], ['x4']]);
  // 入队用纯昵称，不带「 · 关注」后缀
  assert.deepStrictEqual(log.calls[0].args.entries, [{ uid: 'x1', label: '甲' }, { uid: 'x2', label: '乙' }]);
  assert.match(log.last, /已加入队列 4 人（关注 2、帖子 2 条共 2）/);
});

test('确认框取消：不抓取、不入队', async () => {
  const log = await runSweep({}, { confirm: false });
  assert.strictEqual(log.paginate.length, 0);
  assert.strictEqual(log.likers.length, 0);
  assert.strictEqual(log.modal.length, 0);
  assert.strictEqual(log.calls.length, 0);
  assert.strictEqual(log.last, '已取消');
});

test('入口：目标是自己时中止，不弹选项框', async () => {
  const log = await runSweepR({}, { entry: true, target: { uid: '100', screenName: '我' } });
  assert.deepStrictEqual([log.options, log.prompts, log.scan, log.paginate], [[], [], [], []]);
  assert.match(log.last, /自己的主页/);
});

test('stopped：中断后不弹审核、不入队', async () => {
  const log = await runSweep({
    paginate: async () => fetchedOf(['x1'], {}, { endReason: 'stopped' }),
  });
  assert.strictEqual(log.likers.length, 0);
  assert.strictEqual(log.modal.length, 0);
  assert.strictEqual(log.calls.length, 0);
  assert.match(log.last, /已中断.*未加入队列/);

  const asked = [];
  const log2 = await runSweep({
    fetchPostLikers: async (mid) => { asked.push(mid); return fetchedOf(['l' + mid], {}, mid === '5001' ? { endReason: 'stopped' } : {}); },
  });
  assert.deepStrictEqual(asked, ['5001']);
  assert.strictEqual(log2.modal.length, 0);
  assert.strictEqual(log2.calls.length, 0);
  assert.match(log2.last, /已中断.*未加入队列/);

  const log3 = await runSweep({
    scanRecentPosts: async () => ({ own: [], picked: [], pages: 0, endReason: 'stopped' }),
  });
  assert.strictEqual(log3.confirms.length, 0);
  assert.strictEqual(log3.paginate.length, 0);
  assert.match(log3.last, /已中断.*未加入队列/);
});

test('每组 enqueue 带正确 task：关注 kind follows；帖子 kind likers + postId=mblogid（与操作栏点赞拉黑同一任务 id）', async () => {
  const log = await runSweep();
  assert.strictEqual(log.calls.length, 3, log.msgs.join('\n'));
  assert.deepStrictEqual(log.likers, [{ mid: '5001', max: core.LIMITS.LIKERS_DEFAULT_MAX }, { mid: '5002', max: core.LIMITS.LIKERS_DEFAULT_MAX }]);
  assert.strictEqual(log.modal[0].opts.subject, '@示例博主丙（UID 8100000004）的关注 + 2 条有赞微博的点赞者');
  const [f, p1, p2] = log.calls.map((c) => c.args);
  assert.strictEqual(f.source, '@示例博主丙（UID 8100000004）的关注');
  assert.deepStrictEqual(f.task, {
    kind: 'follows', targetUid: '8100000004', targetName: '示例博主丙', postId: null,
    title: '@示例博主丙 的关注', totalCount: 560, fetchedCount: 3, excludedWhitelist: 1, excludedBlocked: 1,
  });
  assert.strictEqual(p1.source, 'UID 8100000004 的微博 B5001（mid 5001）的点赞者');
  assert.deepStrictEqual(p1.task, {
    kind: 'likers', targetUid: '8100000004', targetName: '示例博主丙', postId: 'B5001',
    title: '@示例博主丙 的一条微博', totalCount: 3, fetchedCount: 1, excludedWhitelist: 0, excludedBlocked: 0,
  });
  assert.strictEqual(p2.task.postId, 'B5002');
  assert.deepStrictEqual(p2.entries, [{ uid: 'l5002', label: '' }]);
});

test('关注接口报错（如仅粉丝可见）：不吞成空，状态写明，帖子照抓', async () => {
  const log = await runSweep({
    paginate: async () => { throw new Error('仅粉丝可见'); },
  });
  assert.deepStrictEqual(log.likers.map((l) => l.mid), ['5001', '5002']);
  assert.deepStrictEqual(log.calls.map((c) => c.args.task.kind), ['likers', 'likers']);
  assert.ok(log.msgs.some((m) => /关注抓取失败：仅粉丝可见/.test(m)), log.msgs.join('\n'));
  assert.match(log.last, /关注抓取失败：仅粉丝可见/);
});

test('帖子组 task.postId 与操作栏点赞拉黑同口径：同一条微博归同一个看板任务', () => {
  const tasklog = require('../tasklog.js');
  const meta = ui.buildTaskMeta({ kind: 'likers', targetUid: '8100000004', postId: 'B5001', fetched: fetchedOf(['1']) });
  assert.strictEqual(tasklog.taskIdFor(meta, 'x'), 'likers:B5001');
});

test('最后一个来源抓取中被中断（返回 exhausted / max）：不弹审核、不入队', async () => {
  for (const endReason of ['exhausted', 'max']) {
    let stopped = false;
    const log = await runSweep({
      fetchPostLikers: async (mid) => {
        if (mid === '5002') stopped = true;   // 中断落在最后一条帖子抓取期间，但抓取恰好已拿完 / 合并后满额
        return fetchedOf(['l' + mid], {}, mid === '5002' ? { endReason } : {});
      },
    }, { shouldStop: () => stopped });
    assert.strictEqual(log.modal.length, 0, endReason + '\n' + log.msgs.join('\n'));
    assert.strictEqual(log.calls.length, 0, endReason);
    assert.match(log.last, /已中断.*未加入队列/, endReason);
  }
});

test('关注抓完时已中断、帖子全为 0 赞：也不弹审核', async () => {
  let stopped = false;
  const log = await runSweep({
    scanRecentPosts: async () => ({ own: [post('5003', 0)], picked: [], pages: 1, endReason: 'enough' }),
    paginate: async () => { stopped = true; return fetchedOf(['x1'], {}, { endReason: 'exhausted' }); },
  }, { shouldStop: () => stopped });
  assert.strictEqual(log.modal.length, 0, log.msgs.join('\n'));
  assert.strictEqual(log.calls.length, 0);
  assert.match(log.last, /已中断.*未加入队列/);
});

test('帖子来源连续抛非限流错误：熔断，不把剩下的帖子都请求一遍，状态行不膨胀', async () => {
  const picked = Array.from({ length: 200 }, (_, i) => post(String(6000 + i), 200 - i));
  const asked = [];
  const log = await runSweep({
    scanRecentPosts: async () => ({ own: picked, picked, pages: 10, endReason: 'enough' }),
    fetchPostLikers: async (mid) => { asked.push(mid); throw new Error('HTTP 403'); },
  });
  assert.strictEqual(asked.length, 3, log.msgs.join('\n'));
  // 关注组照常审核入队，状态写明从第几条起未抓
  assert.strictEqual(log.modal.length, 1);
  assert.match(log.last, /连续 3 条帖子抓取失败.*第 4 条起未抓/);
  assert.ok(log.last.length < 400, log.last);
});

test('帖子来源偶发错误（未连续达阈值）：继续抓后续帖子', async () => {
  const picked = Array.from({ length: 5 }, (_, i) => post(String(7000 + i), 50 - i));
  const asked = [];
  const log = await runSweep({
    scanRecentPosts: async () => ({ own: picked, picked, pages: 1, endReason: 'enough' }),
    fetchPostLikers: async (mid) => {
      asked.push(mid);
      if (mid === '7000' || mid === '7001' || mid === '7003') throw new Error('网络断开');
      return fetchedOf(['l' + mid]);
    },
  });
  assert.deepStrictEqual(asked, ['7000', '7001', '7002', '7003', '7004']);
  assert.match(log.last, /第 1 条帖子（mid 7000）抓取失败：网络断开/);
  assert.match(log.last, /第 4 条帖子（mid 7003）抓取失败/);
});

// ── 一键抓取续抓（docs/superpowers/specs/2026-12-19-dashboard-v2-and-resume-design.md §5.5「来源状态怎么记」）──
// 续抓记录归后台所有，内容脚本只经 WB.sweepCall 发 {type:'wb-sweep'} 消息；这里用 _setDeps 换桩记下每条消息。

test('buildSweepRecord：来源顺序为关注 + 有赞帖子，带 likes / mblogid / friendsCount / path', () => {
  const r = ui.buildSweepRecord(TARGET, [post('5001', 1570, true), post('5002', 340)], '/u/8100000004', BOTH);
  assert.deepStrictEqual(r.sources, [
    { key: 'follows', kind: 'follows' },
    { key: 'likers:5001', kind: 'likers', mid: '5001', mblogid: 'B5001', likes: 1570 },
    { key: 'likers:5002', kind: 'likers', mid: '5002', mblogid: 'B5002', likes: 340 }]);
  assert.deepStrictEqual([r.targetUid, r.targetName, r.friendsCount, r.paths], ['8100000004', '示例博主丙', 560, ['/u/8100000004']]);
});

test('sweepMarks：按顺序判 done，error 恒出 error，没抓完整的不出', () => {
  const att = [{ key: 'follows', complete: true, error: false }, { key: 'likers:1', complete: false, error: true },
    { key: 'likers:2', complete: true, error: false }, { key: 'likers:3', complete: false, error: false }];
  assert.deepStrictEqual(ui.sweepMarks(att, 3),
    [{ key: 'follows', result: 'done' }, { key: 'likers:1', result: 'error' }, { key: 'likers:2', result: 'done' }]);
  // 入队停在第 2 组（非 error 来源里的第 2 个，即 likers:2）之前：只有关注算 done
  assert.deepStrictEqual(ui.sweepMarks(att, 1), [{ key: 'follows', result: 'done' }, { key: 'likers:1', result: 'error' }]);
  assert.deepStrictEqual(ui.sweepMarks(att, 0), [{ key: 'likers:1', result: 'error' }]);
  assert.deepStrictEqual(ui.sweepMarks([], 0), []);
});

const recOf = (targetUid, paths, statuses, extra) => ({
  v: 1, targetUid, targetName: 'x', friendsCount: 10, paths, createdAt: 1, updatedAt: 1,
  sources: statuses.map((st, i) => (i === 0
    ? { key: 'follows', kind: 'follows', status: st, fails: 0 }
    : { key: 'likers:' + i, kind: 'likers', mid: String(i), mblogid: 'B' + i, likes: 5, status: st, fails: 0 })),
  ...extra,
});

test('findSweepRecord：uid 主页按 uid；昵称 / 个性域名主页按路径；全部完成或没有记录 → null', () => {
  const a = recOf('8100000004', ['/n/示例号'], ['done', 'pending']);
  const b = recOf('777777777', ['/p/custom1', '/777777777'], ['pending']);
  const done = recOf('888888888', ['/n/完成了'], ['done', 'given-up']);
  const records = { 8100000004: a, 777777777: b, 888888888: done };
  // uid 主页按 uid 匹配，与记录里的路径无关
  assert.strictEqual(ui.findSweepRecord(records, { kind: 'uid', value: '8100000004' }, '/u/8100000004'), a);
  assert.strictEqual(ui.findSweepRecord(records, { kind: 'uid', value: '777777777' }, '/777777777'), b);
  // uid 主页不按路径匹配：路径在别人记录的 paths 里也不算
  assert.strictEqual(ui.findSweepRecord(records, { kind: 'uid', value: '123456789' }, '/777777777'), null);
  // 昵称 / 个性域名主页按 paths
  assert.strictEqual(ui.findSweepRecord(records, { kind: 'name', value: '示例号' }, '/n/示例号'), a);
  assert.strictEqual(ui.findSweepRecord(records, { kind: 'custom', value: 'custom1' }, '/p/custom1'), b);
  assert.strictEqual(ui.findSweepRecord(records, { kind: 'name', value: '别人' }, '/n/别人'), null);
  // 全部来源 done / given-up：不算未完成
  assert.strictEqual(ui.findSweepRecord(records, { kind: 'uid', value: '888888888' }, '/u/888888888'), null);
  assert.strictEqual(ui.findSweepRecord(records, { kind: 'name', value: '完成了' }, '/n/完成了'), null);
  // 没有记录
  assert.strictEqual(ui.findSweepRecord({}, { kind: 'uid', value: '8100000004' }, '/u/8100000004'), null);
  assert.strictEqual(ui.findSweepRecord(undefined, { kind: 'uid', value: '8100000004' }, '/u/8100000004'), null);
});

test('sweepCall：消息形状；lastError / 无回复 / 回复带 error 都 reject', async () => {
  const prev = global.chrome;
  const sent = [];
  const withRuntime = (reply, lastError) => {
    const rt = { lastError: undefined, sendMessage: (msg, cb) => { sent.push(msg); rt.lastError = lastError; cb(reply); rt.lastError = undefined; } };
    global.chrome = { runtime: rt };
  };
  try {
    withRuntime({ ok: true, finished: false });
    assert.deepStrictEqual(await ui.sweepCall('mark', { myUid: '100', targetUid: '8100000004', updates: [] }), { ok: true, finished: false });
    assert.deepStrictEqual(sent[0], { type: 'wb-sweep', op: 'mark', myUid: '100', targetUid: '8100000004', updates: [] });
    withRuntime(undefined, { message: '扩展已重载' });
    await assert.rejects(ui.sweepCall('get', { myUid: '100' }), /扩展已重载/);
    withRuntime(undefined);
    await assert.rejects(ui.sweepCall('get', { myUid: '100' }), /无回复/);
    withRuntime({ error: 'bad uid' });
    await assert.rejects(ui.sweepCall('get', { myUid: '100' }), /bad uid/);
    delete global.chrome;
    await assert.rejects(ui.sweepCall('get', { myUid: '100' }), /后台不可用/);
  } finally {
    if (prev === undefined) delete global.chrome; else global.chrome = prev;
  }
});

// 直接调 runProfileSweep 时默认勾两个来源（opts.pick 可改，null = 不传 pick）；opts.sweepOpts === null 表示真的不传 opts
// 续抓时关注还没抓完会弹选项框；既有续抓测试钉的是「用户在框里两个都勾了」的行为，显式传 TICK_BOTH
const TICK_BOTH = { confirmed: true, follows: true, likers: true, n: '' };
function sweepOptsOf(opts) {
  if (opts.sweepOpts === null) return undefined;
  if (opts.pick === null) return { ...opts.sweepOpts };
  return { pick: opts.pick || BOTH, ...opts.sweepOpts };
}

// 续抓流程的跑法：默认经 runProfileSweep；opts.entry 时经 runProfileSweepEntry（含解析目标 / 弹选项框）
async function runSweepR(extra, opts = {}) {
  const log = { calls: [], modal: [], scan: [], paginate: [], likers: [], msgs: [], confirms: [], prompts: [], options: [], sweep: [], warns: [] };
  const restore = ui._setDeps(sweepDeps(log, {
    // 入口的选项框桩：缺省返回界面的默认勾选（只勾点赞者、50 条）；opts.options 可给对象或函数
    showSweepOptionsModal: async (o) => {
      log.options.push(o);
      if (typeof opts.options === 'function') return opts.options(o);
      return opts.options !== undefined ? opts.options : { confirmed: true, follows: false, likers: true, n: '50' };
    },
    sweepCall: async (op, args) => { log.sweep.push({ op, args, afterConfirms: log.confirms.length }); return { ok: true }; },
    warn: (...a) => log.warns.push(a),
    resolveTargetUser: async () => opts.target || TARGET,
    ...extra,
  }));
  const prev = { c: global.confirm, p: global.prompt, l: global.location };
  global.confirm = (t) => { log.confirms.push(t); return opts.confirm !== undefined ? opts.confirm : true; };
  global.prompt = (t) => { log.prompts.push(t); return opts.prompt !== undefined ? opts.prompt : '50'; };
  global.location = { pathname: opts.pathname || '/u/8100000004' };
  const sink = { set: (t) => log.msgs.push(t) };
  const stop = opts.shouldStop || (() => false);
  try {
    if (opts.entry) await ui.runProfileSweepEntry('100', sink, stop, undefined, opts.sweepOpts);
    else await ui.runProfileSweep(opts.target || TARGET, '100', sink, stop, opts.n || 50, sweepOptsOf(opts));
  } finally {
    restore();
    for (const [k, g] of [['c', 'confirm'], ['p', 'prompt'], ['l', 'location']]) {
      if (prev[k] === undefined) delete global[g]; else global[g] = prev[k];
    }
  }
  log.last = log.msgs[log.msgs.length - 1];
  log.ops = log.sweep.map((s) => s.op);
  log.marks = log.sweep.filter((s) => s.op === 'mark').map((s) => s.args.updates);
  return log;
}
const done = (key) => ({ key, result: 'done' });

test('普通流程：确认后发 begin；全部抓完并入队后 mark 全部 done', async () => {
  const log = await runSweepR();
  assert.deepStrictEqual(log.ops, ['begin', 'mark'], log.msgs.join('\n'));
  const [begin, mark] = log.sweep;
  assert.strictEqual(begin.afterConfirms, 1, 'begin 必须在用户点确定之后');
  assert.strictEqual(begin.args.myUid, '100');
  assert.deepStrictEqual(begin.args.record, ui.buildSweepRecord(TARGET, [post('5001', 1570, true), post('5002', 340, true)], '/u/8100000004', BOTH));
  assert.deepStrictEqual(mark.args, { myUid: '100', targetUid: '8100000004', updates: [done('follows'), done('likers:5001'), done('likers:5002')] });
  assert.strictEqual(log.calls.length, 3);
  assert.deepStrictEqual(log.warns, []);
});

test('中途限流：被限流的那个来源与之后没抓的来源不出现在 mark 里', async () => {
  const log = await runSweepR({
    scanRecentPosts: threePosts,
    fetchPostLikers: async (mid) => fetchedOf(['l' + mid], {}, mid === '5002' ? { endReason: 'ratelimited', total: null } : {}),
  });
  assert.match(log.last, /第 3 条起未抓/);
  assert.deepStrictEqual(log.ops, ['begin', 'mark']);
  assert.deepStrictEqual(log.marks, [[done('follows'), done('likers:5001')]]);

  // 冷却预算截掉的来源（没尝试）同样不出现；冷却后恢复的来源算抓完整
  const asked = [];
  const log2 = await runSweepR({ createThrottle: fastThrottle, scanRecentPosts: threePosts, fetchPostLikers: likersWith418(['5001', '5002'], asked) });
  assert.deepStrictEqual(asked, ['5001', '5002']);
  assert.deepStrictEqual(log2.marks, [[done('follows'), done('likers:5001'), done('likers:5002')]]);

  // 关注就限流：关注不 done，帖子一条没抓 → 没有可记的，不发 mark
  const log3 = await runSweepR({ paginate: async () => fetchedOf(['x1'], {}, { endReason: 'ratelimited', total: null }) });
  assert.deepStrictEqual(log3.ops, ['begin']);
});

test('关注接口报错：mark 里关注是 error，帖子是 done', async () => {
  const log = await runSweepR({ paginate: async () => { throw new Error('仅粉丝可见'); } });
  assert.deepStrictEqual(log.marks, [[{ key: 'follows', result: 'error' }, done('likers:5001'), done('likers:5002')]]);
  assert.match(log.last, /关注抓取失败：仅粉丝可见/);
});

test('审核取消 / 估算确认取消 / 中断：有 begin（取消估算时连 begin 都没有），没有 mark', async () => {
  const cancelReview = await runSweepR({ showBlockReviewModal: async () => ({ confirmed: false, ids: [] }) });
  assert.strictEqual(cancelReview.last, '已取消');
  assert.deepStrictEqual(cancelReview.ops, ['begin']);

  const cancelConfirm = await runSweepR({}, { confirm: false });
  assert.strictEqual(cancelConfirm.last, '已取消');
  assert.deepStrictEqual(cancelConfirm.ops, []);

  const stopped = await runSweepR({ fetchPostLikers: async (mid) => fetchedOf(['l' + mid], {}, mid === '5002' ? { endReason: 'stopped' } : {}) });
  assert.match(stopped.last, /已中断.*未加入队列/);
  assert.deepStrictEqual(stopped.ops, ['begin']);

  // 抓完后、读已拉黑缓存期间中断
  let s = false;
  const stoppedLate = await runSweepR({ getBlockedCache: async () => { s = true; return new Set(); } }, { shouldStop: () => s });
  assert.match(stoppedLate.last, /已中断.*未加入队列/);
  assert.deepStrictEqual(stoppedLate.ops, ['begin']);

  // 关注抛错后用户中断（抛错的来源也不记 error）
  let s2 = false;
  const stoppedErr = await runSweepR({ paginate: async () => { s2 = true; throw new Error('网络断开'); } }, { shouldStop: () => s2 });
  assert.match(stoppedErr.last, /已中断.*未加入队列/);
  assert.deepStrictEqual(stoppedErr.ops, ['begin']);
});

test('没有需要拉黑的对象：抓完整的来源照样 mark done', async () => {
  const log = await runSweepR({
    paginate: async () => fetchedOf(['w1', 'b1']),
    fetchPostLikers: async (mid) => fetchedOf(['w1'], {}, mid === '5002' ? { endReason: 'ratelimited', total: null } : {}),
  });
  assert.match(log.last, /没有需要拉黑的对象/);
  assert.strictEqual(log.modal.length, 0);
  assert.strictEqual(log.calls.length, 0);
  // 5002 被限流截断，不算抓完整
  assert.deepStrictEqual(log.marks, [[done('follows'), done('likers:5001')]]);
});

test('分组入队第 2 组抛错：只有第 1 组的来源 mark done', async () => {
  const failOn = (n) => {
    let i = 0;
    return async (op, args) => { if (++i === n) throw new Error('后台不可达'); return { added: args.entries.length, dupes: 0, state: { status: 'running' } }; };
  };
  const log = await runSweepR({ queueCall: failOn(2) });
  assert.match(log.last, /入队中途失败/);
  assert.deepStrictEqual(log.marks, [[done('follows')]]);

  // 审核里被移空而跳过的组算已走完：关注组被移空，5001 入队成功，5002 抛错 → 关注、5001 done
  const log2 = await runSweepR({
    queueCall: failOn(2),
    showBlockReviewModal: async (list) => ({ confirmed: true, ids: list.map((c) => c.uid).filter((u) => u !== 'x1') }),
  });
  assert.match(log2.last, /入队中途失败/);
  assert.deepStrictEqual(log2.marks, [[done('follows'), done('likers:5001')]]);

  // 关注抛错（不成组）：组序号只数成功抓到的来源 → 5001 组成功、5002 组抛错 → 关注 error、5001 done
  const log3 = await runSweepR({ queueCall: failOn(2), paginate: async () => { throw new Error('仅粉丝可见'); } });
  assert.match(log3.last, /入队中途失败/);
  assert.deepStrictEqual(log3.marks, [[{ key: 'follows', result: 'error' }, done('likers:5001')]]);
});

const RESUME = {
  v: 1, targetUid: '8100000004', targetName: '示例博主丙', friendsCount: 560, paths: ['/u/8100000004'],
  createdAt: 1, updatedAt: 2,
  sources: [
    { key: 'follows', kind: 'follows', status: 'done', fails: 0 },
    { key: 'likers:5001', kind: 'likers', mid: '5001', mblogid: 'B5001', likes: 1570, status: 'pending', fails: 0 },
    { key: 'likers:5009', kind: 'likers', mid: '5009', mblogid: 'B5009', likes: 99, status: 'given-up', fails: 2 },
    { key: 'likers:5002', kind: 'likers', mid: '5002', mblogid: 'B5002', likes: 340, status: 'pending', fails: 1 },
  ],
};

test('续抓：不问 N、不扫描、不 begin；只抓 pending 的来源；确认框文案含剩余条数与预计人数', async () => {
  const log = await runSweepR({}, { entry: true, sweepOpts: { resume: RESUME } });
  assert.deepStrictEqual(log.prompts, []);
  assert.deepStrictEqual(log.options, []);
  assert.deepStrictEqual(log.scan, []);
  assert.deepStrictEqual(log.paginate, []);
  assert.deepStrictEqual(log.likers.map((l) => l.mid), ['5001', '5002']);
  assert.deepStrictEqual(log.confirms, ['上次没抓完：还剩 2 条帖子，预计最多约 400 人。继续抓取？']);
  assert.deepStrictEqual(log.calls.map((c) => c.args.task.kind), ['likers', 'likers']);
  assert.deepStrictEqual(log.calls.map((c) => c.args.task.postId), ['B5001', 'B5002']);
  assert.deepStrictEqual(log.ops, ['mark']);
  assert.deepStrictEqual(log.sweep[0].args, { myUid: '100', targetUid: '8100000004', updates: [done('likers:5001'), done('likers:5002')] });
  assert.match(log.last, /已加入队列 2 人/);

  // 直接调 runProfileSweep 带 resume 同样不扫描；再次被限流就只记抓完整的
  const log2 = await runSweepR({
    fetchPostLikers: async (mid) => fetchedOf(['l' + mid], {}, mid === '5002' ? { endReason: 'ratelimited', total: null } : {}),
  }, { sweepOpts: { resume: RESUME } });
  assert.deepStrictEqual(log2.scan, []);
  assert.deepStrictEqual(log2.marks, [[done('likers:5001')]]);

  // 续抓确认框取消：不抓、不记
  const log3 = await runSweepR({}, { entry: true, confirm: false, sweepOpts: { resume: RESUME } });
  assert.strictEqual(log3.last, '已取消');
  assert.deepStrictEqual([log3.likers, log3.paginate, log3.ops], [[], [], []]);
});

test('续抓：记录的 targetUid 与解析出的目标不一致 → 当作没有记录，走普通流程（弹选项框、扫描、begin）', async () => {
  for (const resume of [{ ...RESUME, targetUid: '999999999' },
    // 记录里已没有 pending 来源：同样当作没有记录
    { ...RESUME, sources: RESUME.sources.map((s) => ({ ...s, status: s.status === 'pending' ? 'done' : s.status })) }]) {
    const log = await runSweepR({}, { entry: true, sweepOpts: { resume } });
    assert.strictEqual(log.options.length, 1);
    assert.deepStrictEqual(log.prompts, []);
    assert.deepStrictEqual(log.scan, [{ uid: '8100000004', n: 50 }]);
    // 普通流程的缺省选择：只抓点赞者、不抓关注（2026-12-20）
    assert.match(log.confirms[0], /^@示例博主丙：最近 3 条微博里 2 条有赞.*不抓 TA 的关注。开始抓取？$/);
    assert.deepStrictEqual(log.ops, ['begin', 'mark']);
    assert.deepStrictEqual(log.paginate, []);
    assert.deepStrictEqual(log.sweep[0].args.record.sources.map((s) => s.key), ['likers:5001', 'likers:5002']);
  }
  // 直接调 runProfileSweep 也再核一次目标：不一致就走普通流程
  const log2 = await runSweepR({}, { sweepOpts: { resume: { ...RESUME, targetUid: '999999999' } } });
  assert.strictEqual(log2.scan.length, 1);
  assert.deepStrictEqual(log2.ops, ['begin', 'mark']);
});

test('续抓：只剩关注 / 关注 + 帖子 两种确认文案逐字一致', async () => {
  const onlyFollows = { ...RESUME, friendsCount: 50,
    sources: RESUME.sources.map((s) => ({ ...s, status: s.kind === 'follows' ? 'pending' : 'done' })) };
  const log = await runSweepR({}, { entry: true, options: TICK_BOTH, sweepOpts: { resume: onlyFollows } });
  assert.deepStrictEqual(log.confirms, ['上次没抓完：还剩关注，预计最多约 50 人。继续抓取？']);
  assert.deepStrictEqual(log.paginate, ['8100000004']);
  assert.deepStrictEqual(log.likers, []);
  assert.deepStrictEqual(log.marks, [[done('follows')]]);

  // 关注数未知 → 按 200 估；关注数超过 200 → 封顶 200
  for (const friendsCount of [null, 560]) {
    const l = await runSweepR({}, { entry: true, options: TICK_BOTH, sweepOpts: { resume: { ...onlyFollows, friendsCount } } });
    assert.deepStrictEqual(l.confirms, ['上次没抓完：还剩关注，预计最多约 200 人。继续抓取？']);
  }

  const both = { ...RESUME, friendsCount: 50, sources: [
    { key: 'follows', kind: 'follows', status: 'pending', fails: 1 },
    { key: 'likers:5002', kind: 'likers', mid: '5002', mblogid: 'B5002', likes: 30, status: 'pending', fails: 0 },
    { key: 'likers:5001', kind: 'likers', mid: '5001', mblogid: 'B5001', likes: 1570, status: 'done', fails: 0 },
  ] };
  const log2 = await runSweepR({}, { entry: true, options: TICK_BOTH, sweepOpts: { resume: both } });
  assert.deepStrictEqual(log2.confirms, ['上次没抓完：还剩关注、1 条帖子，预计最多约 80 人。继续抓取？']);
  // 顺序与记录一致：关注在前
  assert.deepStrictEqual(log2.paginate, ['8100000004']);
  assert.deepStrictEqual(log2.likers.map((l) => l.mid), ['5002']);
  assert.deepStrictEqual(log2.calls.map((c) => c.args.task.kind), ['follows', 'likers']);
});

test('sweepCall 全部 reject：一键抓取照常走完、入队消息不变、状态行不含续抓相关报错', async () => {
  const reject = async () => { throw new Error('扩展后台不可用'); };
  for (const opts of [{}, { entry: true, sweepOpts: { resume: RESUME } }]) {
    const ok = await runSweepR({}, opts);
    const missing = await runSweepR({ sweepCall: undefined }, opts);   // 浏览器外 / 旧页面没有 sweepCall
    const rejected = await runSweepR({ sweepCall: reject }, opts);
    for (const l of [missing, rejected]) {
      assert.deepStrictEqual(l.msgs, ok.msgs);
      assert.deepStrictEqual(l.calls, ok.calls);
      assert.deepStrictEqual(l.modal.length, 1);
      assert.ok(!l.msgs.some((m) => /续抓|wb-sweep|扩展后台/.test(m)), l.msgs.join('\n'));
    }
    // 失败只告警：每次调用一条（ok 那一跑确实发了续抓消息，比较才有意义）
    assert.ok(ok.ops.length > 0);
    assert.strictEqual(rejected.warns.length, ok.ops.length);
    assert.match(ok.last, /已加入队列/);
  }
});

test('续抓的帖子来源 title / subject 与普通流程同口径（同一条微博归同一个看板任务）', async () => {
  const tasklog = require('../tasklog.js');
  const normal = await runSweepR();
  const resumed = await runSweepR({}, { entry: true, sweepOpts: { resume: RESUME } });
  assert.deepStrictEqual(resumed.scan, [], '应走续抓（不扫描）');
  const n5001 = normal.calls.find((c) => c.args.task.postId === 'B5001').args;
  const r5001 = resumed.calls.find((c) => c.args.task.postId === 'B5001').args;
  assert.strictEqual(r5001.source, n5001.source);
  assert.deepStrictEqual(r5001.task, n5001.task);
  assert.strictEqual(tasklog.taskIdFor(r5001.task, 'x'), 'likers:B5001');
  // 续抓剩关注时，关注组同样同口径
  const onlyFollows = { ...RESUME, sources: RESUME.sources.map((s) => ({ ...s, status: s.kind === 'follows' ? 'pending' : 'done' })) };
  const rf = (await runSweepR({}, { entry: true, options: TICK_BOTH, sweepOpts: { resume: onlyFollows } })).calls[0].args;
  assert.strictEqual(rf.source, normal.calls[0].args.source);
  assert.deepStrictEqual(rf.task, normal.calls[0].args.task);
});

// ── 续抓 fix round 1：sweepCall 超时、续抓计划不信任记录形状、点击时重读记录、按钮文字 ──

const activeTimeouts = () => process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;

test('sweepCall 永不返回：超时后只告警，照常抓取、审核、入队并写出正常的最终状态行', { timeout: 5000 }, async () => {
  const ok = await runSweepR();
  const hung = await runSweepR({ sweepCall: () => new Promise(() => {}), sweepCallTimeoutMs: 5 });
  assert.deepStrictEqual(hung.msgs, ok.msgs);
  assert.deepStrictEqual(hung.calls, ok.calls);
  assert.strictEqual(hung.modal.length, 1);
  assert.match(hung.last, /已加入队列 3 人/);
  // begin、mark 各超时一次，各告警一次
  assert.strictEqual(hung.warns.length, 2);
  assert.ok(hung.warns.every((w) => /超时/.test(w.join(' '))), JSON.stringify(hung.warns));

  // 续抓路径同样不被卡住
  const hungR = await runSweepR({ sweepCall: () => new Promise(() => {}), sweepCallTimeoutMs: 5 }, { entry: true, sweepOpts: { resume: RESUME } });
  assert.match(hungR.last, /已加入队列 2 人/);
});

test('sweepCall 先返回：超时计时器被清掉，不留悬挂的定时器', async () => {
  const before = activeTimeouts();
  const log = await runSweepR({ sweepCallTimeoutMs: 60000 });   // 没清掉的话会挂着 60 秒的定时器
  assert.deepStrictEqual(log.ops, ['begin', 'mark']);
  assert.strictEqual(activeTimeouts(), before);
  // reject 先到也一样
  const log2 = await runSweepR({ sweepCall: async () => { throw new Error('x'); }, sweepCallTimeoutMs: 60000 });
  assert.strictEqual(log2.warns.length, 2);
  assert.strictEqual(activeTimeouts(), before);
});

const BAD_SHAPES = {
  ...RESUME, friendsCount: 50,
  sources: [
    { key: 'follows', kind: 'follows', status: 'pending', fails: 0 },
    { key: 'follows', kind: 'follows', status: 'pending', fails: 0 },                       // 第二个关注
    { key: 'likers:', kind: 'likers', status: 'pending', fails: 0 },                         // 没有 mid
    { key: 'fans:42', kind: 'fans', mid: '42', status: 'pending', fails: 0 },                // 未知 kind
    { key: 'likers:5x', kind: 'likers', mid: '5x', likes: 9, status: 'pending', fails: 0 },  // mid 非数字
    { key: 'likers:9', kind: 'likers', mid: '8', likes: 9, status: 'pending', fails: 0 },    // key 与 mid 不符
    { key: 'likers:6', kind: 'likers', mid: 6, likes: 9, status: 'pending', fails: 0 },      // mid 不是字符串
    { key: 'follows', kind: 'likers', mid: '3', likes: 9, status: 'pending', fails: 0 },     // key 与 kind 不符
    { key: 'likers:7', kind: 'likers', mid: '7', mblogid: null, likes: 30, status: 'pending', fails: 0 },
    { key: 'likers:5001', kind: 'likers', mid: '5001', mblogid: 'B5001', likes: 1570, status: 'done', fails: 0 },
  ],
};

test('续抓计划不信任记录形状：只留合法的关注（至多一个）与数字 mid 的帖子，确认框与预计人数按过滤后的算，丢弃只告警一次', async () => {
  const log = await runSweepR({}, { entry: true, options: TICK_BOTH, sweepOpts: { resume: BAD_SHAPES } });
  assert.deepStrictEqual(log.prompts, []);
  assert.deepStrictEqual(log.paginate, ['8100000004']);
  assert.deepStrictEqual(log.likers.map((l) => l.mid), ['7']);
  assert.deepStrictEqual(log.confirms, ['上次没抓完：还剩关注、1 条帖子，预计最多约 80 人。继续抓取？']);
  assert.deepStrictEqual(log.calls.map((c) => [c.args.task.kind, c.args.task.postId]), [['follows', null], ['likers', '7']]);
  const dropWarns = log.warns.filter((w) => /续抓记录.*无效来源/.test(w.join(' ')));
  assert.strictEqual(dropWarns.length, 1, JSON.stringify(log.warns));
  assert.deepStrictEqual(log.marks, [[done('follows'), done('likers:7')]]);
});

test('续抓：mblogid 为空的帖子来源，task.postId 与入队标题用 mid（与普通流程 p.mblogid || p.mid 同口径）', async () => {
  const log = await runSweepR({}, { entry: true, options: TICK_BOTH, sweepOpts: { resume: BAD_SHAPES } });
  const p = log.calls.find((c) => c.args.task.kind === 'likers').args;
  assert.strictEqual(p.task.postId, '7');
  assert.strictEqual(p.source, 'UID 8100000004 的微博 7（mid 7）的点赞者');
  // 普通流程同口径：扫描结果没有 mblogid 时也用 mid
  const normal = await runSweepR({
    scanRecentPosts: async () => { const picked = [{ mid: '7', mblogid: '', likes: 30, isTop: false }]; return { own: picked, picked, pages: 1, endReason: 'enough' }; },
  });
  const np = normal.calls.find((c) => c.args.task.kind === 'likers').args;
  assert.deepStrictEqual([np.task.postId, np.source], [p.task.postId, p.source]);
});

test('续抓：过滤后一个合法来源都不剩 → 当作没有记录，走普通流程（弹选项框、扫描、begin）', async () => {
  const allBad = { ...BAD_SHAPES, sources: BAD_SHAPES.sources.filter((s) => !(s.kind === 'follows' && s.key === 'follows') && s.mid !== '7') };
  const log = await runSweepR({}, { entry: true, sweepOpts: { resume: allBad } });
  assert.strictEqual(log.options.length, 1);
  assert.deepStrictEqual(log.prompts, []);
  assert.strictEqual(log.scan.length, 1);
  assert.deepStrictEqual(log.ops, ['begin', 'mark']);
  assert.match(log.confirms[0], /^@示例博主丙：/);
  // 面板匹配同样认不出：只有无效 pending 来源的记录不算未完成
  assert.strictEqual(ui.findSweepRecord({ 8100000004: allBad }, { kind: 'uid', value: '8100000004' }, '/u/8100000004'), null);
});

test('sweepButtonState：按过滤后的 pending 来源数出文字；无记录 / 全部无效 → 普通文字', () => {
  assert.deepStrictEqual(ui.sweepButtonState(null), { label: '一键抓取 TA 的受众', showRestart: false });
  assert.deepStrictEqual(ui.sweepButtonState(RESUME), { label: '续抓 TA 的受众（还剩 2 个来源）', showRestart: true });
  assert.deepStrictEqual(ui.sweepButtonState(BAD_SHAPES), { label: '续抓 TA 的受众（还剩 2 个来源）', showRestart: true });
  const allBad = { ...BAD_SHAPES, sources: BAD_SHAPES.sources.filter((s) => !(s.kind === 'follows' && s.key === 'follows') && s.mid !== '7') };
  assert.deepStrictEqual(ui.sweepButtonState(allBad), { label: '一键抓取 TA 的受众', showRestart: false });
});

async function withSweepCall(sweepCall, fn, extra) {
  const gets = [];
  const warns = [];
  const restore = ui._setDeps({
    sweepCall: async (op, args) => { gets.push({ op, args }); return sweepCall(op, args); },
    warn: (...a) => warns.push(a), sweepCallTimeoutMs: 5, ...extra,
  });
  try { return { result: await fn(), gets, warns }; } finally { restore(); }
}

test('resolveSweepStart：点「续抓」时重读记录，只用最新的；记录没了 / 读失败 / 点「重新开始」都不续抓', async () => {
  const parsed = { kind: 'uid', value: '8100000004' };
  const path = '/u/8100000004';
  const stale = { ...RESUME };
  const fresh = { ...RESUME, updatedAt: 99 };
  // 新记录在：用新记录，不用按钮挂着的旧对象
  const a = await withSweepCall(async () => ({ records: { 8100000004: fresh } }), () => ui.resolveSweepStart('100', parsed, path, stale));
  assert.strictEqual(a.result.resume, fresh);
  assert.deepStrictEqual(a.gets, [{ op: 'get', args: { myUid: '100' } }]);
  // 记录已被忽略 / 在别的标签页抓完：不续抓
  const b = await withSweepCall(async () => ({ records: {} }), () => ui.resolveSweepStart('100', parsed, path, stale));
  assert.strictEqual(b.result.resume, null);
  // 新记录的来源已全部完成：不续抓
  const allDone = { ...RESUME, sources: RESUME.sources.map((s) => ({ ...s, status: s.status === 'pending' ? 'done' : s.status })) };
  const b2 = await withSweepCall(async () => ({ records: { 8100000004: allDone } }), () => ui.resolveSweepStart('100', parsed, path, stale));
  assert.strictEqual(b2.result.resume, null);
  // get 失败 / 超时：不续抓，只告警
  const c = await withSweepCall(async () => { throw new Error('后台不可达'); }, () => ui.resolveSweepStart('100', parsed, path, stale));
  assert.strictEqual(c.result.resume, null);
  assert.strictEqual(c.warns.length, 1);
  const c2 = await withSweepCall(() => new Promise(() => {}), () => ui.resolveSweepStart('100', parsed, path, stale));
  assert.strictEqual(c2.result.resume, null);
  // 「重新开始」/ 按钮没显示续抓：不发 get
  const d = await withSweepCall(async () => ({ records: { 8100000004: fresh } }), () => ui.resolveSweepStart('100', parsed, path, null));
  assert.strictEqual(d.result.resume, null);
  assert.deepStrictEqual(d.gets, []);
});

// ── 2026-12-19 最终修复轮 I1：一键抓取入队后的暂停提示与 describeEnqueue 同一判据（core.queueRetryPending） ──
const PENDING_NOTE = '到点自动重试时会一起开跑';
const OLD_NOTE = '点右下角拉黑队列小条的「继续」后才会开跑';
async function sweepWithState(state) {
  return runSweep({
    queueCall: async (op, args) => ({ added: args.entries.length, dupes: 0, state }),
  });
}

test('一键抓取入队：暂停且待自动重试 → 说到点会一起开跑，不说「后才会开跑」', async () => {
  const at = Date.now();
  const log = await sweepWithState({ status: 'paused', pause: { code: 'ratelimited', at, retryAt: at + 600000 } });
  assert.ok(log.last.includes(PENDING_NOTE), log.last);
  assert.ok(!log.last.includes('后才会开跑'), log.last);
  assert.ok(log.last.includes('（不想自动开跑请点小条的「停止自动重试」）'), log.last);
});

test('一键抓取入队：用户暂停 / 已停止自动重试（held）→ 仍说点「继续」后才会开跑', async () => {
  const at = Date.now();
  for (const pause of [{ code: 'user', at }, { code: 'ratelimited', at, retryAt: at + 600000, held: true }]) {
    const log = await sweepWithState({ status: 'paused', pause });
    assert.ok(log.last.includes(OLD_NOTE), `${JSON.stringify(pause)}\n${log.last}`);
    assert.ok(!log.last.includes(PENDING_NOTE), log.last);
  }
});

test('一键抓取入队：运行中 → 两句都不出现', async () => {
  const log = await sweepWithState({ status: 'running', pause: null });
  assert.match(log.last, /^已加入队列 /);
  assert.ok(!log.last.includes('后才会开跑'), log.last);
  assert.ok(!log.last.includes(PENDING_NOTE), log.last);
  assert.ok(!log.last.includes('暂停'), log.last);
});

test('pausedEnqueueNote：不暂停 → 空；待自动重试 → 自动开跑句；其余暂停 → 点继续句；不改入参', () => {
  const { pausedEnqueueNote } = ui;
  assert.strictEqual(typeof pausedEnqueueNote, 'function');
  const at = 1000;
  assert.strictEqual(pausedEnqueueNote(null), '');
  assert.strictEqual(pausedEnqueueNote(undefined), '');
  assert.strictEqual(pausedEnqueueNote({ status: 'running', pause: { code: 'ratelimited', at, retryAt: at + 1 } }), '');
  const pending = { status: 'paused', pause: { code: 'fails', at, retryAt: at + 600000 } };
  const snap = JSON.stringify(pending);
  assert.strictEqual(pausedEnqueueNote(pending), '；队列当前处于暂停，到点自动重试时会一起开跑（不想自动开跑请点小条的「停止自动重试」）');
  assert.strictEqual(JSON.stringify(pending), snap);
  const old = '；队列当前处于暂停，点右下角拉黑队列小条的「继续」后才会开跑';
  assert.strictEqual(pausedEnqueueNote({ status: 'paused', pause: { code: 'user', at } }), old);
  assert.strictEqual(pausedEnqueueNote({ status: 'paused', pause: { code: 'trial', at } }), old);
  assert.strictEqual(pausedEnqueueNote({ status: 'paused', pause: { code: 'ratelimited', at, retryAt: at + 1, held: true } }), old);
  assert.strictEqual(pausedEnqueueNote({ status: 'paused', pause: { code: 'ratelimited', at } }), old);   // 没有 retryAt（已用完）
  assert.strictEqual(pausedEnqueueNote({ status: 'paused', pause: null }), old);
  // describeEnqueue 用的是同一句
  assert.strictEqual(ui.describeEnqueue({ added: 1, dupes: 0, state: pending }), '已加入队列 1 人（重复 0 人），后台每秒拉黑 1 个' + pausedEnqueueNote(pending));
});

// ── 2026-12-20：之前失败过 / 账号不存在的人不再入队，入队提示如实说出来 ─────────────────────────
test('describeEnqueue：有人被跳过（之前失败过或账号不存在）时带上人数；没有时文案不变', () => {
  assert.strictEqual(ui.describeEnqueue({ added: 5, dupes: 1, skipped: 3, state: { status: 'running' } }),
    '已加入队列 5 人（重复 1 人；另有 3 人之前失败过或账号不存在，不再拉），后台每秒拉黑 1 个');
  assert.strictEqual(ui.describeEnqueue({ added: 5, dupes: 1, skipped: 0, state: { status: 'running' } }),
    '已加入队列 5 人（重复 1 人），后台每秒拉黑 1 个');
  assert.strictEqual(ui.describeEnqueue({ added: 5, dupes: 1, state: { status: 'running' } }),
    '已加入队列 5 人（重复 1 人），后台每秒拉黑 1 个');
});

test('一键抓取入队汇总：各组被跳过的人数加总后说出来', async () => {
  const log = await runSweep({
    paginate: async () => fetchedOf(['x1', 'x2'], { x1: '甲', x2: '乙' }),
    fetchPostLikers: async (mid) => fetchedOf(mid === '5001' ? ['x2', 'x3'] : ['x3', 'x1', 'x4']),
    queueCall: async (op, args) => {
      const n = args.entries.length;
      return n >= 2 ? { added: n - 1, dupes: 0, skipped: 1, state: { status: 'running' } } : { added: n, dupes: 0, skipped: 0, state: { status: 'running' } };
    },
  });
  assert.match(log.last, /已加入队列 3 人（关注 1、帖子 2 条共 2），另有 1 人之前失败过或账号不存在、不再拉，后台每秒拉黑 1 个/);
});

// ── 来源由用户勾选（docs/superpowers/specs/2026-12-20-sweep-source-options-design.md）──
// 用户原话：「这两个要分开，不要一次性全拉掉」。任何路径在没勾的情况下都不得抓关注。
const NAME = '@示例博主丙（UID 8100000004）';

test('T1.1 normalizeSweepPick：缺省与非法输入都不含关注；只有严格 true 才算勾', () => {
  const D = { follows: false, likers: true };
  for (const raw of [undefined, null, 0, 'x', [], {}]) assert.deepStrictEqual(ui.normalizeSweepPick(raw), D);
  assert.deepStrictEqual(ui.normalizeSweepPick({ follows: true }), { follows: true, likers: false });
  assert.deepStrictEqual(ui.normalizeSweepPick({ likers: true }), { follows: false, likers: true });
  assert.deepStrictEqual(ui.normalizeSweepPick({ follows: false, likers: false }), { follows: false, likers: false });
  // 只读对象自有的属性：原型链上继承来的 follows / likers 不算（生产里走不到，判据只收紧）
  assert.deepStrictEqual(ui.normalizeSweepPick(Object.assign(Object.create({ follows: true }), { likers: true })), D);
  assert.deepStrictEqual(ui.normalizeSweepPick(Object.create({ follows: true, likers: true })), D);
  assert.deepStrictEqual(ui.normalizeSweepPick(Object.assign(Object.create({ likers: true }), { follows: true })), { follows: true, likers: false });
  // 带了键但值不是严格 true：该项不勾（不落到缺省上）
  assert.deepStrictEqual(ui.normalizeSweepPick({ follows: 'true' }), { follows: false, likers: false });
  for (const v of [1, 'true', 'yes', {}, []]) {
    assert.strictEqual(ui.normalizeSweepPick({ follows: v, likers: true }).follows, false);
    assert.strictEqual(ui.normalizeSweepPick({ follows: true, likers: v }).likers, false);
  }
});

test('T1.1b 两个都没勾直接调 runProfileSweep：一个请求都不发（连白名单都不建）', async () => {
  let wl = 0;
  const log = await runSweepR({ buildMyWhitelist: async () => { wl++; return new Set(); } }, { pick: { follows: false, likers: false } });
  assert.strictEqual(wl, 0);
  assert.deepStrictEqual([log.scan, log.paginate, log.likers, log.calls, log.ops, log.confirms, log.modal], [[], [], [], [], [], [], []]);
  assert.strictEqual(log.last, '没有选择任何来源，已取消');
});

test('T1.2 不带 opts 调 runProfileSweep：不抓关注，只抓点赞者', async () => {
  const log = await runSweepR({}, { sweepOpts: null });
  assert.deepStrictEqual(log.paginate, []);
  assert.strictEqual(log.scan.length, 1);
  assert.deepStrictEqual(log.likers.map((l) => l.mid), ['5001', '5002']);
  assert.deepStrictEqual(log.sweep[0].args.record.sources.map((s) => s.key), ['likers:5001', 'likers:5002']);
  assert.deepStrictEqual(log.calls.map((c) => c.args.task.kind), ['likers', 'likers']);
});

test('T1.3 只勾点赞者：不发关注请求；确认框、审核来源、入队结果都不提抓关注', async () => {
  const log = await runSweepR({}, { pick: { likers: true } });
  assert.deepStrictEqual(log.paginate, []);
  assert.deepStrictEqual(log.confirms,
    ['@示例博主丙：最近 3 条微博里 2 条有赞（含置顶 2 条），点赞者预计最多约 400 人（去重前）。不抓 TA 的关注。开始抓取？']);
  assert.strictEqual(log.modal[0].opts.subject, `${NAME}的 2 条有赞微博的点赞者`);
  assert.deepStrictEqual(log.modal[0].list.map((c) => c.uid), ['l5001', 'l5002']);
  assert.deepStrictEqual(log.calls.map((c) => c.args.task.kind), ['likers', 'likers']);
  assert.match(log.last, /^已加入队列 2 人（帖子 2 条共 2），后台每秒拉黑 1 个/);
  assert.doesNotMatch(log.last, /关注/);
  assert.deepStrictEqual(log.ops, ['begin', 'mark']);
  assert.deepStrictEqual(log.marks, [[done('likers:5001'), done('likers:5002')]]);
});

test('T1.4 只勾关注：不扫微博、不抓点赞者；确认框、续抓记录、审核来源、入队结果只有关注', async () => {
  const log = await runSweepR({}, { pick: { follows: true } });
  assert.deepStrictEqual(log.scan, []);
  assert.deepStrictEqual(log.likers, []);
  assert.deepStrictEqual(log.paginate, ['8100000004']);
  assert.deepStrictEqual(log.confirms, ['@示例博主丙：只抓 TA 的关注，约 200 人。不抓微博的点赞者。开始抓取？']);
  assert.deepStrictEqual(log.sweep[0].args.record.sources.map((s) => s.key), ['follows']);
  assert.strictEqual(log.modal[0].opts.subject, `${NAME}的关注`);
  assert.deepStrictEqual(log.calls.map((c) => c.args.task.kind), ['follows']);
  assert.match(log.last, /^已加入队列 1 人（关注 1），后台每秒拉黑 1 个/);
  assert.doesNotMatch(log.last, /帖子/);
  assert.deepStrictEqual(log.marks, [[done('follows')]]);

  // 关注数未知按 200 估、小于 200 用实际数
  const few = await runSweepR({}, { pick: { follows: true }, target: { ...TARGET, friendsCount: 37 } });
  assert.deepStrictEqual(few.confirms, ['@示例博主丙：只抓 TA 的关注，约 37 人。不抓微博的点赞者。开始抓取？']);
});

test('T1.5 只勾点赞者但没有可抓的来源：不确认、不建续抓记录、不入队，说清原因', async () => {
  const none = await runSweepR({
    scanRecentPosts: async () => ({ own: [post('5003', 0), post('5004', 0)], picked: [], pages: 1, endReason: 'enough' }),
  }, { pick: { likers: true } });
  assert.deepStrictEqual([none.confirms, none.ops, none.calls, none.modal, none.paginate], [[], [], [], [], []]);
  assert.strictEqual(none.last, '最近 2 条微博都没有人点赞，没有可抓的来源');

  // 一条本人微博都没扫到：不写「最近 0 条微博都没有人点赞」
  const empty = await runSweepR({
    scanRecentPosts: async () => ({ own: [], picked: [], pages: 1, endReason: 'exhausted' }),
  }, { pick: { likers: true } });
  assert.deepStrictEqual([empty.confirms, empty.ops, empty.calls], [[], [], []]);
  assert.strictEqual(empty.last, '没有扫到 TA 本人的微博，没有可抓的来源');

  // 扫描撞限流、一条有赞帖都没扫到：不能说成「都没有人点赞」
  const limited = await runSweepR({
    scanRecentPosts: async () => ({ own: [], picked: [], pages: 1, endReason: 'ratelimited' }),
  }, { pick: { likers: true } });
  assert.deepStrictEqual([limited.confirms, limited.ops, limited.calls, limited.modal, limited.paginate], [[], [], [], [], []]);
  assert.strictEqual(limited.last, '扫描微博列表时触发微博限流（只扫了 1 页），没找到有赞的帖子，请稍后再试');
});

test('T1.6 只勾关注、关注列表抓取失败：写明原因，不弹审核、不入队，记录里记 error', async () => {
  const log = await runSweepR({ paginate: async () => { throw new Error('仅粉丝可见'); } }, { pick: { follows: true } });
  assert.deepStrictEqual([log.modal, log.calls, log.likers, log.scan], [[], [], [], []]);
  assert.deepStrictEqual(log.marks, [[{ key: 'follows', result: 'error' }]]);
  assert.match(log.last, /关注抓取失败：仅粉丝可见/);
});

test('T1.7 两个都勾：确认框逐字不变（旧行为），入队结果两部分都列', async () => {
  const log = await runSweepR({}, { pick: { follows: true, likers: true } });
  assert.deepStrictEqual(log.confirms,
    ['@示例博主丙：关注约 200 人；最近 3 条微博里 2 条有赞（含置顶 2 条），点赞者预计最多约 400 人。合计预计最多约 600 人（去重前）。开始抓取？']);
  assert.strictEqual(log.modal[0].opts.subject, `${NAME}的关注 + 2 条有赞微博的点赞者`);
  assert.match(log.last, /^已加入队列 3 人（关注 1、帖子 2 条共 2），后台每秒拉黑 1 个/);
  // 两个都勾但没有有赞帖：只剩关注可抓，文案如实
  const noLikes = await runSweepR({
    scanRecentPosts: async () => ({ own: [post('5003', 0)], picked: [], pages: 1, endReason: 'enough' }),
  }, { pick: { follows: true, likers: true } });
  assert.match(noLikes.confirms[0], /^@示例博主丙：关注约 200 人；最近 1 条微博都没有人点赞。合计预计最多约 200 人（去重前）。开始抓取？$/);
  assert.strictEqual(noLikes.modal[0].opts.subject, `${NAME}的关注`);
  assert.match(noLikes.last, /^已加入队列 1 人（关注 1），后台每秒拉黑 1 个/);
});

// 续抓记录：关注与 1 条帖子都还没抓完（2.6.x 的记录里关注是被强制放进去的，用户从没勾过）
const RESUME_BOTH = { ...RESUME, friendsCount: 50, sources: [
  { key: 'follows', kind: 'follows', status: 'pending', fails: 0 },
  { key: 'likers:5002', kind: 'likers', mid: '5002', mblogid: 'B5002', likes: 30, status: 'pending', fails: 0 },
  { key: 'likers:5001', kind: 'likers', mid: '5001', mblogid: 'B5001', likes: 1570, status: 'done', fails: 0 },
] };
const RESUME_FOLLOWS = { ...RESUME_BOTH, sources: RESUME_BOTH.sources.map((x) => (x.key === 'likers:5002' ? { ...x, status: 'done' } : x)) };

test('T1.8 续抓也只抓勾了的来源：没勾关注（含不传 pick）就不抓关注，关注留在记录里', async () => {
  for (const pick of [{ likers: true }, null, { follows: 1, likers: true }]) {
    const log = await runSweepR({}, { pick, sweepOpts: { resume: RESUME_BOTH } });
    assert.deepStrictEqual(log.paginate, [], JSON.stringify(pick));
    assert.deepStrictEqual(log.likers.map((l) => l.mid), ['5002']);
    assert.deepStrictEqual(log.confirms, ['上次没抓完：还剩 1 条帖子，预计最多约 30 人。TA 的关注没有勾选，这次不抓。继续抓取？']);
    assert.strictEqual(log.modal[0].opts.subject, `${NAME}的 1 条有赞微博的点赞者`);
    assert.deepStrictEqual(log.calls.map((c) => c.args.task.kind), ['likers']);
    // 关注没尝试 → 不记 done，仍是 pending，之后可以再勾上续抓
    assert.deepStrictEqual(log.marks, [[done('likers:5002')]]);
    assert.match(log.last, /^已加入队列 1 人（帖子 1 条共 1），后台每秒拉黑 1 个/);
  }
  // 只勾关注：只续关注，帖子留着
  const f = await runSweepR({}, { pick: { follows: true }, sweepOpts: { resume: RESUME_BOTH } });
  assert.deepStrictEqual(f.paginate, ['8100000004']);
  assert.deepStrictEqual(f.likers, []);
  assert.deepStrictEqual(f.confirms, ['上次没抓完：还剩关注，预计最多约 50 人。另有 1 条帖子没有勾选，这次不抓。继续抓取？']);
  assert.deepStrictEqual(f.marks, [[done('follows')]]);
  // 两个都勾：与改动前逐字相同
  const b = await runSweepR({}, { pick: BOTH, sweepOpts: { resume: RESUME_BOTH } });
  assert.deepStrictEqual(b.confirms, ['上次没抓完：还剩关注、1 条帖子，预计最多约 80 人。继续抓取？']);
  assert.deepStrictEqual(b.paginate, ['8100000004']);
  // 关注已抓完的记录不受 pick.follows 影响
  const r = await runSweepR({}, { pick: { follows: true, likers: true }, sweepOpts: { resume: RESUME } });
  assert.deepStrictEqual(r.paginate, []);
  assert.deepStrictEqual(r.likers.map((l) => l.mid), ['5001', '5002']);
  assert.match(r.last, /^已加入队列 2 人（帖子 2 条共 2），后台每秒拉黑 1 个/);
});

test('T1.8b 续抓：勾的来源里没有没抓完的 / 两个都没勾 → 一个请求都不发', async () => {
  let wl = 0;
  const deps = { buildMyWhitelist: async () => { wl++; return new Set(); } };
  const a = await runSweepR(deps, { pick: { likers: true }, sweepOpts: { resume: RESUME_FOLLOWS } });
  assert.deepStrictEqual([a.paginate, a.likers, a.confirms, a.calls, a.ops, a.modal], [[], [], [], [], [], []]);
  assert.strictEqual(a.last, '没有勾选上次没抓完的来源，已取消');
  const b = await runSweepR(deps, { pick: { follows: false, likers: false }, sweepOpts: { resume: RESUME_BOTH } });
  assert.deepStrictEqual([b.paginate, b.likers, b.confirms, b.calls, b.ops, b.modal], [[], [], [], [], [], []]);
  assert.strictEqual(b.last, '没有选择任何来源，已取消');
  assert.strictEqual(wl, 0);
});

test('T1.9 buildSweepRecord：没勾关注（含缺省）时来源里没有关注', () => {
  const picked = [post('5001', 1570, true)];
  for (const pick of [undefined, null, { likers: true }, { follows: 1, likers: true }]) {
    assert.deepStrictEqual(ui.buildSweepRecord(TARGET, picked, '/u/8100000004', pick).sources.map((s) => s.key), ['likers:5001']);
  }
  assert.deepStrictEqual(ui.buildSweepRecord(TARGET, [], '/u/8100000004', { follows: true }).sources.map((s) => s.key), ['follows']);
  for (const pick of [undefined, { likers: true }, { follows: false, likers: false }]) {
    assert.deepStrictEqual(ui.buildSweepRecord(TARGET, [], '/u/8100000004', pick).sources, []);
  }
});

// ── 入口：选项框取代 prompt ──
const NOTHING = (log) => [log.scan, log.paginate, log.likers, log.calls, log.ops, log.confirms, log.modal];
const EMPTY7 = [[], [], [], [], [], [], []];

test('T2.1 入口弹选项框而不是 prompt；默认勾选只抓点赞者', async () => {
  const log = await runSweepR({}, { entry: true });
  assert.deepStrictEqual(log.prompts, []);
  assert.deepStrictEqual(log.options, [{ who: '@示例博主丙' }]);
  assert.deepStrictEqual(log.paginate, []);
  assert.deepStrictEqual(log.scan, [{ uid: '8100000004', n: 50 }]);
  assert.deepStrictEqual(log.calls.map((c) => c.args.task.kind), ['likers', 'likers']);
  // 没有昵称时用 UID 称呼
  const anon = await runSweepR({}, { entry: true, target: { uid: '8100000004', friendsCount: 5 } });
  assert.deepStrictEqual(anon.options, [{ who: 'UID 8100000004' }]);
});

test('T2.2 条数与勾选透传：条数过 resolveSweepN；没勾点赞者不扫描；勾了关注才抓关注', async () => {
  const withN = (n) => runSweepR({}, { entry: true, options: { confirmed: true, follows: false, likers: true, n } });
  assert.deepStrictEqual((await withN('999')).scan.map((x) => x.n), [200]);
  assert.deepStrictEqual((await withN('abc')).scan.map((x) => x.n), [50]);
  assert.deepStrictEqual((await withN('')).scan.map((x) => x.n), [50]);
  assert.deepStrictEqual((await withN('7')).scan.map((x) => x.n), [7]);

  const onlyFollows = await runSweepR({}, { entry: true, options: { confirmed: true, follows: true, likers: false, n: '120' } });
  assert.deepStrictEqual(onlyFollows.scan, []);
  assert.deepStrictEqual(onlyFollows.likers, []);
  assert.deepStrictEqual(onlyFollows.paginate, ['8100000004']);

  const both = await runSweepR({}, { entry: true, options: { confirmed: true, follows: true, likers: true, n: '50' } });
  assert.deepStrictEqual(both.paginate, ['8100000004']);
  assert.deepStrictEqual(both.calls.map((c) => c.args.task.kind), ['follows', 'likers', 'likers']);
  assert.deepStrictEqual(both.sweep[0].args.record.sources.map((x) => x.key), ['follows', 'likers:5001', 'likers:5002']);
});

test('T2.3 选项框取消 / 两个都没勾 / 回复残缺：不发请求、不入队', async () => {
  for (const options of [{ confirmed: false, follows: false, likers: false, n: '' }, null, { confirmed: 1, follows: true, likers: true, n: '50' }]) {
    const log = await runSweepR({}, { entry: true, options });
    assert.deepStrictEqual(NOTHING(log), EMPTY7);
    assert.strictEqual(log.last, '已取消');
  }
  // 确认了但一个都没勾；或回复里缺勾选字段（不得落到「缺省只抓点赞者」上，更不得抓关注）；真值但非 true 的不算勾
  for (const options of [{ confirmed: true, follows: false, likers: false, n: '50' }, { confirmed: true, n: '50' },
    { confirmed: true, follows: 1, likers: 'true', n: '50' }]) {
    const log = await runSweepR({}, { entry: true, options });
    assert.deepStrictEqual(NOTHING(log), EMPTY7);
    assert.strictEqual(log.last, '没有选择任何来源，已取消');
  }
});

test('T2.4 选项框开着时页面跳走：点了下一步也不抓', async () => {
  const log = await runSweepR({}, { entry: true, options: () => {
    global.location.pathname = '/u/999';
    return { confirmed: true, follows: true, likers: true, n: '50' };
  } });
  assert.deepStrictEqual(NOTHING(log), EMPTY7);
  assert.strictEqual(log.last, '页面已跳转，已取消（请在目标主页重新点击）');
});

// ── 整分支审查后的修复（2026-12-20）──
test('F1 续抓入口：关注还没抓完就弹选项框（关注默认不勾）；没勾不抓，勾了才抓', async () => {
  const dflt = await runSweepR({}, { entry: true, sweepOpts: { resume: RESUME_BOTH },
    options: { confirmed: true, follows: false, likers: true, n: '' } });
  assert.deepStrictEqual(dflt.options, [{ who: '@示例博主丙', resume: { follows: true, posts: 1 } }]);
  assert.deepStrictEqual(dflt.paginate, []);
  assert.deepStrictEqual(dflt.likers.map((l) => l.mid), ['5002']);
  assert.deepStrictEqual(dflt.scan, []);
  assert.deepStrictEqual(dflt.ops, ['mark']);

  const ticked = await runSweepR({}, { entry: true, sweepOpts: { resume: RESUME_BOTH }, options: TICK_BOTH });
  assert.deepStrictEqual(ticked.paginate, ['8100000004']);
  assert.deepStrictEqual(ticked.likers.map((l) => l.mid), ['5002']);

  // 只剩关注：框里只有关注一项
  const only = await runSweepR({}, { entry: true, sweepOpts: { resume: RESUME_FOLLOWS },
    options: { confirmed: true, follows: true, likers: false, n: '' } });
  assert.deepStrictEqual(only.options, [{ who: '@示例博主丙', resume: { follows: true, posts: 0 } }]);
  assert.deepStrictEqual(only.paginate, ['8100000004']);

  // 取消：什么都不做
  const cancel = await runSweepR({}, { entry: true, sweepOpts: { resume: RESUME_BOTH }, options: { confirmed: false } });
  assert.deepStrictEqual(NOTHING(cancel), EMPTY7);
  assert.strictEqual(cancel.last, '已取消');

  // 关注已抓完的记录：不弹框，直接续帖子（原行为）
  const posts = await runSweepR({}, { entry: true, sweepOpts: { resume: RESUME } });
  assert.deepStrictEqual(posts.options, []);
  assert.deepStrictEqual(posts.likers.map((l) => l.mid), ['5001', '5002']);
});

test('F2 入口的路径基准取在解析目标之前：解析期间页面跳走也中止（续抓同样）', async () => {
  const jump = { resolveTargetUser: async () => { global.location.pathname = '/u/999'; return TARGET; } };
  const a = await runSweepR(jump, { entry: true, options: TICK_BOTH });
  assert.deepStrictEqual(NOTHING(a), EMPTY7);
  assert.strictEqual(a.last, '页面已跳转，已取消（请在目标主页重新点击）');
  const b = await runSweepR(jump, { entry: true, sweepOpts: { resume: RESUME } });
  assert.deepStrictEqual(NOTHING(b), EMPTY7);
  assert.strictEqual(b.last, '页面已跳转，已取消（请在目标主页重新点击）');
});

test('F3 只勾关注时的限流提示不提扫描微博（逐字）', async () => {
  const log = await runSweepR({
    createThrottle: fastThrottle,
    buildMyWhitelist: async (o) => {
      let hit = true;
      await o.throttle.run(async () => { if (hit) { hit = false; throw new core.RateLimitedError(); } return {}; });
      return new Set();
    },
  }, { pick: { follows: true } });
  assert.deepStrictEqual(log.confirms, ['@示例博主丙：只抓 TA 的关注，约 200 人。不抓微博的点赞者。开始抓取？'
    + '\n\n⚠️ 构建白名单时已触发 1 次微博限流（已恢复）；继续抓取可能再次限流，建议稍后再试。']);
});
