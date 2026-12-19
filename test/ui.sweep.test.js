'use strict';
// 主页一键抓取（关注 + 有赞帖子点赞者）的合并与入口编排。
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
    await ui.runProfileSweep(opts.target || TARGET, '100', { set: (t) => log.msgs.push(t) }, opts.shouldStop || (() => false), opts.n || 50);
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

test('prompt 取消：不扫描、不抓取、不入队；输入值经 resolveSweepN', async () => {
  const run = async (answer) => {
    const log = { calls: [], modal: [], scan: [], paginate: [], likers: [], msgs: [], confirms: [] };
    const restore = ui._setDeps(sweepDeps(log, { resolveTargetUser: async () => TARGET }));
    const prev = { p: global.prompt, c: global.confirm };
    global.prompt = () => answer;
    global.confirm = () => false;
    try {
      await ui.runProfileSweepEntry('100', { set: (t) => log.msgs.push(t) }, () => false);
    } finally {
      restore();
      if (prev.p === undefined) delete global.prompt; else global.prompt = prev.p;
      if (prev.c === undefined) delete global.confirm; else global.confirm = prev.c;
    }
    return log;
  };
  const cancelled = await run(null);
  assert.strictEqual(cancelled.scan.length, 0);
  assert.strictEqual(cancelled.calls.length, 0);
  assert.strictEqual(cancelled.msgs[cancelled.msgs.length - 1], '已取消');
  assert.deepStrictEqual((await run('999')).scan.map((s) => s.n), [200]);
  assert.deepStrictEqual((await run('abc')).scan.map((s) => s.n), [50]);
});

test('入口：目标是自己时中止，不弹输入框', async () => {
  const log = { calls: [], modal: [], scan: [], paginate: [], likers: [], msgs: [], confirms: [] };
  const restore = ui._setDeps(sweepDeps(log, { resolveTargetUser: async () => ({ uid: '100', screenName: '我' }) }));
  let prompted = 0;
  const prev = global.prompt;
  global.prompt = () => { prompted++; return '50'; };
  try {
    await ui.runProfileSweepEntry('100', { set: (t) => log.msgs.push(t) }, () => false);
  } finally {
    restore();
    if (prev === undefined) delete global.prompt; else global.prompt = prev;
  }
  assert.strictEqual(prompted, 0);
  assert.strictEqual(log.scan.length, 0);
  assert.match(log.msgs[log.msgs.length - 1], /自己的主页/);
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
