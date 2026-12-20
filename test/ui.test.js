'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { resolveLikerMax, buildReviewList, removeFromReviewList } = require('../ui.js');
const core = require('../core.js');

test('resolveLikerMax 空字符串回落到默认值', () => {
  assert.strictEqual(resolveLikerMax('', 500), 500);
});

test('resolveLikerMax 非数字字符串回落到默认值', () => {
  assert.strictEqual(resolveLikerMax('abc', 500), 500);
});

test('resolveLikerMax 负数回落到默认值（核心 bug：负数在 JS 中是 truthy，"|| 默认值" 写法会失效）', () => {
  assert.strictEqual(resolveLikerMax('-5', 500), 500);
});

test('resolveLikerMax "0" 回落到默认值', () => {
  assert.strictEqual(resolveLikerMax('0', 500), 500);
});

test('resolveLikerMax 合法正整数字符串按输入采用', () => {
  assert.strictEqual(resolveLikerMax('20', 500), 20);
});

test('resolveLikerMax null 回落到默认值（函数自身健壮性；实际调用点 raw===null 已提前 return）', () => {
  assert.strictEqual(resolveLikerMax(null, 500), 500);
});

test('resolveLikerMax 带小数部分的正数字符串按 parseInt 截断规则采用整数部分', () => {
  assert.strictEqual(resolveLikerMax('20.5', 500), 20);
});

test('resolveLikerMax 超大数字被 clamp 到 LIKERS_HARD_MAX，不原样透传（本人帖子是否有平台墙未经验证）', () => {
  assert.strictEqual(resolveLikerMax('999999999', 500), core.LIMITS.LIKERS_HARD_MAX);
});

test('buildReviewList 排除已在白名单里的人，不呈现给用户', () => {
  const result = buildReviewList(['1', '2', '3'], new Set(['2']));
  assert.deepStrictEqual(result.map((c) => c.uid), ['1', '3']);
});

test('buildReviewList 附带 labels Map 里的显示名', () => {
  const labels = new Map([['1', '张三']]);
  const result = buildReviewList(['1', '2'], new Set(), labels);
  assert.deepStrictEqual(result, [{ uid: '1', label: '张三' }, { uid: '2', label: '' }]);
});

test('buildReviewList 在 labels 缺省时所有 label 回落为空字符串', () => {
  const result = buildReviewList(['1', '2'], new Set());
  assert.deepStrictEqual(result, [{ uid: '1', label: '' }, { uid: '2', label: '' }]);
});

test('buildReviewList 保持 ids 原有顺序', () => {
  const result = buildReviewList(['3', '1', '2'], new Set());
  assert.deepStrictEqual(result.map((c) => c.uid), ['3', '1', '2']);
});

test('removeFromReviewList 移除匹配 uid 的条目', () => {
  const list = [{ uid: '1', label: 'a' }, { uid: '2', label: 'b' }];
  const result = removeFromReviewList(list, '1');
  assert.deepStrictEqual(result, [{ uid: '2', label: 'b' }]);
});

test('removeFromReviewList 对不存在的 uid 是无操作', () => {
  const list = [{ uid: '1', label: 'a' }];
  const result = removeFromReviewList(list, '999');
  assert.deepStrictEqual(result, list);
});

test('removeFromReviewList 不修改原数组（纯函数）', () => {
  const list = [{ uid: '1', label: 'a' }, { uid: '2', label: 'b' }];
  removeFromReviewList(list, '1');
  assert.strictEqual(list.length, 2);
});

// ── 2026-12-18：提速 + 抓全 + 昵称主页（设计见 docs/superpowers/plans/2026-12-18-speed-completeness-namepage.md）──
test('buildReviewList 第 4 参数 blocked：此前已由插件拉黑过的人不再进审核名单', () => {
  const result = buildReviewList(['1', '2', '3'], new Set(['1']), new Map(), new Set(['3']));
  assert.deepStrictEqual(result.map((c) => c.uid), ['2']);
});

test('buildReviewList 不传 blocked 时行为不变（向后兼容）', () => {
  const result = buildReviewList(['1', '2'], new Set());
  assert.deepStrictEqual(result.map((c) => c.uid), ['1', '2']);
});

// ── 2026-12-18 对抗审查第二轮（浏览器 I4 / M1）──
const { isSupportedHost, fetchNote } = require('../ui.js');

test('isSupportedHost 只认 weibo.com 主站（子域的单段路径不是个人主页，RESERVED 对子域不适用）', () => {
  assert.strictEqual(isSupportedHost('weibo.com'), true);
  assert.strictEqual(isSupportedHost('www.weibo.com'), true);
  assert.strictEqual(isSupportedHost('s.weibo.com'), false);
  assert.strictEqual(isSupportedHost('m.weibo.cn'), false);
  assert.strictEqual(isSupportedHost('evilweibo.com'), false);
});

test('fetchNote 限流截断时只说限流，不同时说"平台墙"（否则用户以为剩下的人本来就拿不到）', () => {
  const s = fetchNote({ endReason: 'ratelimited', reachedWall: true, total: 256, ids: new Array(40) });
  assert.match(s, /限流/);
  assert.doesNotMatch(s, /平台只开放/);
});

test('fetchNote 正常抓完但少于自报总数 → 说平台墙/自保护', () => {
  assert.match(fetchNote({ endReason: 'exhausted', reachedWall: true, total: 256, ids: new Array(188) }), /平台只开放 188\/256/);
});

test('fetchNote hardcap 不说成平台墙', () => {
  const s = fetchNote({ endReason: 'hardcap', reachedWall: true, total: 99999, ids: new Array(10) });
  assert.doesNotMatch(s, /平台只开放/);
  assert.match(s, /上限/);
});

test('fetchNote 完整抓到 → 空串', () => {
  assert.strictEqual(fetchNote({ endReason: 'exhausted', reachedWall: false, total: 20, ids: new Array(20) }), '');
});

// ── 2026-12-18 后台拉黑队列（Task 5）：当场拉黑路径与速度档位已移除，常驻队列小条 ──
const ui = require('../ui.js');
const { describeQueue, queueBarVisible } = ui;
const Q = require('../queue.js');

function qstate(over = {}) {
  const s = Q.emptyState();
  return { ...s, ...over, counts: { ...s.counts, ...(over.counts || {}) } };
}
const items = (n) => Array.from({ length: n }, (_, i) => ({ uid: String(i + 1), label: '', source: 's', addedAt: 0 }));
const failedItems = (n) => items(n).map((it) => ({ ...it, failedAt: 0 }));

test('ui.js 不再导出速度档位与当场拉黑结果文案', () => {
  assert.strictEqual(ui.normalizeSpeed, undefined);
  assert.strictEqual(ui.describeBlockResult, undefined);
});

test('describeQueue 运行中：line1 计数、line2 剩余分钟数、只有暂停按钮', () => {
  const d = describeQueue(qstate({ status: 'running', items: items(1834), counts: { done: 166 } }));
  assert.strictEqual(d.line1, '拉黑队列  剩 1834 · 已完成 166 · 失败 0');
  assert.strictEqual(d.line2, '▶ 运行中（每秒 1 个，约 31 分钟）');
  assert.deepStrictEqual(d.buttons, ['pause']);
});

test('describeQueue 剩余分钟数向上取整（60 人 1 分钟，61 人 2 分钟，1 人 1 分钟）', () => {
  assert.match(describeQueue(qstate({ status: 'running', items: items(60) })).line2, /约 1 分钟/);
  assert.match(describeQueue(qstate({ status: 'running', items: items(61) })).line2, /约 2 分钟/);
  assert.match(describeQueue(qstate({ status: 'running', items: items(1) })).line2, /约 1 分钟/);
});

const PAUSE_TEXT = {
  user: '已暂停',
  trial: '首次试跑已满 300 人：请到微博抽查几个人是否真被拉黑、有无异常提示，没问题再点继续',
  ratelimited: '触发微博限流，冷却后仍未恢复，已暂停',
  fails: '连续 30 个人没拉黑成功（中间没有人成功），可能是断网、登录失效或触发了风控，已暂停',
  whitelist: '白名单（我的关注）拉取失败，已暂停以防误伤',
};
for (const [code, text] of Object.entries(PAUSE_TEXT)) {
  test(`describeQueue 暂停原因 ${code} 文案逐字一致，并说明剩余人数已保留`, () => {
    const d = describeQueue(qstate({ status: 'paused', pause: { code, at: 0 }, items: items(1834) }));
    assert.strictEqual(d.line2, `⏸ ${text}（剩余 1834 人已保留）`);
    assert.deepStrictEqual(d.buttons, ['resume', 'clear']);
  });
}

test('describeQueue 暂停原因未知时回落为「已暂停」，不显示 undefined', () => {
  const d = describeQueue(qstate({ status: 'paused', pause: { code: 'weird', at: 0 }, items: items(2) }));
  assert.strictEqual(d.line2, '⏸ 已暂停（剩余 2 人已保留）');
});

test('describeQueue 跑完且有失败：提示失败人数，可重新入队或清空（否则小条永远消不掉）', () => {
  const d = describeQueue(qstate({ status: 'idle', items: [], failed: failedItems(4), counts: { done: 196, failed: 4 } }));
  assert.strictEqual(d.line1, '拉黑队列  剩 0 · 已完成 196 · 失败 4');
  assert.strictEqual(d.line2, '✅ 已跑完，失败 4 人');
  assert.deepStrictEqual(d.buttons, ['clear', 'requeue']);
});

test('跑完只剩失败列表时点「清空」→ 小条隐藏（确定性失败的人不会让小条常驻）', () => {
  const s = qstate({ status: 'idle', items: [], failed: failedItems(4), counts: { done: 196, failed: 4 } });
  assert.ok(describeQueue(s).buttons.includes('clear'));
  const after = Q.clearQueue(s);
  assert.strictEqual(after.status, 'idle');
  assert.strictEqual(queueBarVisible(after), false);
});

test('clearConfirmText：暂停中沿用计划文案（剩余人数）；跑完只剩失败列表时说清空失败列表人数', () => {
  assert.strictEqual(ui.clearConfirmText(qstate({ status: 'paused', pause: { code: 'user', at: 0 }, items: items(5), failed: failedItems(2) })),
    '清空队列中剩余的 5 人？');
  assert.strictEqual(ui.clearConfirmText(qstate({ status: 'idle', items: [], failed: failedItems(4) })),
    '清空失败列表中的 4 人？');
});

test('describeQueue 失败列表非空时运行中 / 暂停中也追加重新入队按钮', () => {
  assert.deepStrictEqual(describeQueue(qstate({ status: 'running', items: items(3), failed: failedItems(1) })).buttons, ['pause', 'requeue']);
  assert.deepStrictEqual(describeQueue(qstate({ status: 'paused', pause: { code: 'user', at: 0 }, items: items(3), failed: failedItems(1) })).buttons, ['resume', 'clear', 'requeue']);
});

test('describeQueue 失败数取当前失败列表人数（重新入队后归零，不与累计计数重复）', () => {
  const d = describeQueue(qstate({ status: 'running', items: items(2), failed: [], counts: { failed: 5 } }));
  assert.match(d.line1, /失败 0$/);
});

test('queueBarVisible：队列非空、或暂停、或失败列表非空时显示；空闲且无失败不显示', () => {
  assert.strictEqual(queueBarVisible(qstate()), false);
  assert.strictEqual(queueBarVisible(qstate({ status: 'running', items: items(1) })), true);
  assert.strictEqual(queueBarVisible(qstate({ status: 'paused', pause: { code: 'user', at: 0 } })), true);
  assert.strictEqual(queueBarVisible(qstate({ failed: failedItems(1) })), true);
  assert.strictEqual(queueBarVisible(null), false);
});

test('manifest：内容脚本加载顺序含 queuerunner.js（blocker/likers 之后、ui 之前），版本 2.7.0', () => {
  const m = JSON.parse(require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'manifest.json'), 'utf8'));
  assert.deepStrictEqual(m.content_scripts[1].js, ['core.js', 'uid.js', 'whitelist.js', 'blockedcache.js', 'blocker.js',
    'likers.js', 'queuerunner.js', 'ui.js', 'content.js']);
  assert.strictEqual(m.version, '2.7.0');
});

test('describeEnqueue：入队回复 → 状态行文案（新增 / 重复人数）；队列暂停中时提示要点继续', () => {
  const { describeEnqueue } = require('../ui.js');
  assert.strictEqual(describeEnqueue({ added: 180, dupes: 20, state: qstate({ status: 'running', items: items(180) }) }),
    '已加入队列 180 人（重复 20 人），后台每秒拉黑 1 个');
  const paused = describeEnqueue({ added: 5, dupes: 0, state: qstate({ status: 'paused', pause: { code: 'fails', at: 0 }, items: items(5) }) });
  assert.ok(paused.startsWith('已加入队列 5 人（重复 0 人），后台每秒拉黑 1 个'));
  assert.match(paused, /暂停/);
  assert.match(paused, /继续/);
});

// ── 看板（2026-12-19，docs/superpowers/plans/2026-12-19-task-dashboard.md Task 4）──

test('manifest：看板不新增权限，看板脚本不进内容脚本', () => {
  const m = JSON.parse(require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'manifest.json'), 'utf8'));
  assert.deepStrictEqual(m.permissions, ['cookies', 'storage']);
  assert.deepStrictEqual(m.host_permissions, ['https://weibo.com/*', 'https://*.weibo.com/*', 'https://m.weibo.cn/*']);
  const all = m.content_scripts.flatMap((c) => c.js);
  assert.ok(!all.includes('dashboard.js') && !all.includes('dashview.js') && !all.includes('tasklog.js'));
});

test('buildTaskMeta：关注入口——标题「@昵称 的关注」，数字取自抓取结果与排除数', () => {
  const { buildTaskMeta } = require('../ui.js');
  const meta = buildTaskMeta({
    kind: 'follows', targetUid: 8100000005, targetName: '示例博主丁',
    fetched: { ids: ['1', '2', '3'], total: 2840 }, inWl: 2, inBlocked: 1,
  });
  assert.deepStrictEqual(meta, {
    kind: 'follows', targetUid: '8100000005', targetName: '示例博主丁', postId: null,
    title: '@示例博主丁 的关注', totalCount: 2840, fetchedCount: 3, excludedWhitelist: 2, excludedBlocked: 1,
  });
});

test('buildTaskMeta：点赞入口——postId 为 mblogid，标题「@博主昵称 的一条微博」', () => {
  const { buildTaskMeta } = require('../ui.js');
  const meta = buildTaskMeta({
    kind: 'likers', targetUid: '8100000006', targetName: '示例博主戊', postId: 'Qrs2DefGh',
    fetched: { ids: ['9', '8'], total: 391 }, inWl: 0, inBlocked: 0,
  });
  assert.strictEqual(meta.kind, 'likers');
  assert.strictEqual(meta.postId, 'Qrs2DefGh');
  assert.strictEqual(meta.targetUid, '8100000006');
  assert.strictEqual(meta.title, '@示例博主戊 的一条微博');
  assert.strictEqual(meta.totalCount, 391);
  assert.strictEqual(meta.fetchedCount, 2);
  assert.strictEqual(meta.excludedWhitelist, 0);
  assert.strictEqual(meta.excludedBlocked, 0);
});

test('buildTaskMeta：无昵称时标题用 UID（关注与点赞各一）', () => {
  const { buildTaskMeta } = require('../ui.js');
  const f = buildTaskMeta({ kind: 'follows', targetUid: '123', targetName: '', fetched: { ids: [], total: 0 }, inWl: 0, inBlocked: 0 });
  assert.strictEqual(f.title, 'UID 123 的关注');
  assert.strictEqual(f.targetName, null);
  const l = buildTaskMeta({ kind: 'likers', targetUid: '456', postId: 'Abc123', fetched: { ids: [] }, inWl: 0, inBlocked: 0 });
  assert.strictEqual(l.title, 'UID 456 的一条微博');
  assert.strictEqual(l.targetName, null);
  // 显式给了 title 时用给的
  const t = buildTaskMeta({ kind: 'follows', targetUid: '1', title: '自定义', fetched: { ids: [] }, inWl: 0, inBlocked: 0 });
  assert.strictEqual(t.title, '自定义');
});

test('buildTaskMeta：fetched.total 缺失（undefined/null）时 totalCount 为 null，不是 0 或 NaN', () => {
  const { buildTaskMeta } = require('../ui.js');
  for (const fetched of [{ ids: ['1'] }, { ids: ['1'], total: null }]) {
    const meta = buildTaskMeta({ kind: 'follows', targetUid: '1', targetName: 'a', fetched, inWl: 0, inBlocked: 0 });
    assert.strictEqual(meta.totalCount, null, JSON.stringify(fetched));
    assert.strictEqual(meta.fetchedCount, 1);
  }
  // total 为 0 是真实值（不是缺失），保留
  assert.strictEqual(buildTaskMeta({ kind: 'follows', targetUid: '1', fetched: { ids: [], total: 0 }, inWl: 0, inBlocked: 0 }).totalCount, 0);
});

test('buildTaskMeta 产出的任务信息能被 tasklog 归到正确的任务 id', () => {
  const { buildTaskMeta } = require('../ui.js');
  const tasklog = require('../tasklog.js');
  const f = buildTaskMeta({ kind: 'follows', targetUid: 8100000005, targetName: 'a', fetched: { ids: [] }, inWl: 0, inBlocked: 0 });
  assert.strictEqual(tasklog.taskIdFor(f, 'x'), 'follows:8100000005');
  const l = buildTaskMeta({ kind: 'likers', targetUid: '1', postId: 'Qrs2DefGh', fetched: { ids: [] }, inWl: 0, inBlocked: 0 });
  assert.strictEqual(tasklog.taskIdFor(l, 'x'), 'likers:Qrs2DefGh');
});

test('enqueueReviewed：把 task 放进 enqueue 消息，entries/source 不变', async () => {
  const ui = require('../ui.js');
  const core = require('../core.js');
  // ui.js 在 Node 里的 root 是孤立对象：经导出的 _setDeps 注入 queueCall 等依赖
  const calls = [];
  const restore = ui._setDeps({
    queueCall: async (op, args) => { calls.push({ op, args }); return { added: 1, dupes: 0, state: { status: 'running', items: [] } }; },
    maybeRunQueue: () => {},
  });
  try {
    const task = { kind: 'follows', targetUid: '7', title: '@a 的关注' };
    const text = await ui.enqueueReviewed([{ uid: '1', label: '甲' }, { uid: '2', label: '' }], ['1', '2'], '主题', task);
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].op, 'enqueue');
    assert.deepStrictEqual(calls[0].args, { entries: [{ uid: '1', label: '甲' }, { uid: '2', label: '' }], source: '主题', task });
    assert.match(text, /已加入队列 1 人/);
  } finally { restore(); }
  void core;
});

// ── dashboard.js 的纯函数（DOM 部分只能在 test/preview/dashboard-preview.html 目检）──
const dash = require('../dashboard.js');

test('看板 accountsFromKeys：从存储键找出账号，默认最近活跃账号，不在其中时取第一个', () => {
  const keys = ['wb_queue_111', 'wb_tasks_222', 'wb_task_222_follows:9', 'wb_queue_222', 'wb_last_uid', 'wb_whitelist_333', 'other'];
  assert.deepStrictEqual(dash.accountsFromKeys(keys, '222'), { uids: ['111', '222'], current: '222' });
  assert.deepStrictEqual(dash.accountsFromKeys(keys, '999'), { uids: ['111', '222'], current: '111' });
  assert.deepStrictEqual(dash.accountsFromKeys(keys, undefined), { uids: ['111', '222'], current: '111' });
  assert.deepStrictEqual(dash.accountsFromKeys(['x'], '1'), { uids: [], current: null });
  // 人员键 wb_task_ 不能被当成账号键 wb_tasks_ 误认
  assert.deepStrictEqual(dash.accountsFromKeys(['wb_task_5_follows:1'], null), { uids: [], current: null });
  // 数字 uid 经 normalizeUid
  assert.deepStrictEqual(dash.accountsFromKeys(['wb_queue_42'], 42), { uids: ['42'], current: '42' });
});

test('看板 isWatchedKey：只对当前账号的队列/索引/人员键重读', () => {
  assert.strictEqual(dash.isWatchedKey('wb_queue_1', '1'), true);
  assert.strictEqual(dash.isWatchedKey('wb_tasks_1', '1'), true);
  assert.strictEqual(dash.isWatchedKey('wb_task_1_likers:Ab', '1'), true);
  assert.strictEqual(dash.isWatchedKey('wb_queue_12', '1'), false);
  assert.strictEqual(dash.isWatchedKey('wb_task_12_x', '1'), false);
  assert.strictEqual(dash.isWatchedKey('wb_whitelist_1', '1'), false);
  // 账号列表变化（新账号首次入队）也要重读
  assert.strictEqual(dash.isWatchedKey('wb_queue_99', '1', { anyAccount: true }), true);
  assert.strictEqual(dash.isWatchedKey('wb_last_uid', '1'), true);
});

test('看板 formatPersonTime：今天 HH:mm，其他日子 MM-DD HH:mm，无时间为空', () => {
  const now = new Date(2026, 11, 19, 15, 0).getTime();
  assert.strictEqual(dash.formatPersonTime(new Date(2026, 11, 19, 9, 5).getTime(), now), '09:05');
  assert.strictEqual(dash.formatPersonTime(new Date(2026, 11, 18, 23, 59).getTime(), now), '12-18 23:59');
  assert.strictEqual(dash.formatPersonTime(new Date(2025, 0, 3, 7, 8).getTime(), now), '01-03 07:08');
  assert.strictEqual(dash.formatPersonTime(0, now), '');
  assert.strictEqual(dash.formatPersonTime(undefined, now), '');
});

test('看板 paginate：每页 200，页码越界夹到有效范围', () => {
  const rows = Array.from({ length: 450 }, (_, i) => i);
  let p = dash.pageOf(rows, 0);
  assert.deepStrictEqual([p.page, p.pages, p.rows.length, p.rows[0]], [0, 3, 200, 0]);
  p = dash.pageOf(rows, 2);
  assert.deepStrictEqual([p.page, p.rows.length, p.rows[0]], [2, 50, 400]);
  p = dash.pageOf(rows, 9);
  assert.strictEqual(p.page, 2);
  p = dash.pageOf(rows, -3);
  assert.strictEqual(p.page, 0);
  p = dash.pageOf([], 0);
  assert.deepStrictEqual([p.page, p.pages, p.rows.length], [0, 1, 0]);
  assert.strictEqual(dash.PAGE_SIZE, 200);
});

test('看板 progressWidths：蓝段 blocked/reachable、红段 failed/reachable，分母为 0 时都为 0', () => {
  assert.deepStrictEqual(dash.progressWidths({ blocked: 120, failed: 1, reachable: 188 }), { ok: 63.83, fail: 0.53 });
  assert.deepStrictEqual(dash.progressWidths({ blocked: 0, failed: 0, reachable: 0 }), { ok: 0, fail: 0 });
  // 越界保护：两段合计不超过 100
  const w = dash.progressWidths({ blocked: 5, failed: 5, reachable: 5 });
  assert.ok(w.ok + w.fail <= 100);
});

// ── 对抗审查补测（Task 4）──

test('buildTaskMeta：抓取被截断（max / ratelimited / hardcap / stopped）时不报总数也不报抓到数，看板不能说成平台墙', () => {
  const { buildTaskMeta } = require('../ui.js');
  for (const endReason of ['max', 'ratelimited', 'hardcap', 'stopped']) {
    const meta = buildTaskMeta({
      kind: 'likers', targetUid: '1', postId: 'P', inWl: 0, inBlocked: 0,
      fetched: { ids: ['1', '2'], total: 391, endReason, reachedWall: true },
    });
    assert.strictEqual(meta.totalCount, null, endReason);
    assert.strictEqual(meta.fetchedCount, null, endReason);
  }
  // 翻到底才撞墙：照常报
  const wall = buildTaskMeta({ kind: 'follows', targetUid: '1', inWl: 0, inBlocked: 0,
    fetched: { ids: ['1', '2'], total: 2840, endReason: 'exhausted', reachedWall: true } });
  assert.deepStrictEqual([wall.totalCount, wall.fetchedCount], [2840, 2]);
});

test('buildTaskMeta + tasklog + dashview：被限流截断的重抓不改小已显示的平台墙数字，也不凭空造出平台墙', () => {
  const { buildTaskMeta } = require('../ui.js');
  const tasklog = require('../tasklog.js');
  const dashview = require('../dashview.js');
  const ids = (n) => Array.from({ length: n }, (_, i) => String(i + 1));
  const ent = (n) => ids(n).map((uid) => ({ uid, label: '' }));
  const wallOf = (index, people) => dashview.summarize({ queue: { status: 'idle', items: [], failed: [] },
    index, peopleByTask: { [index.tasks[0].id]: people }, now: 1 }).tasks[0].wallText;
  // 首次就被限流截断：没有提示条
  const cut = buildTaskMeta({ kind: 'follows', targetUid: '9', targetName: 'a', inWl: 0, inBlocked: 0,
    fetched: { ids: ids(37), total: 2840, endReason: 'ratelimited', reachedWall: true } });
  let r = tasklog.recordEnqueue(tasklog.emptyIndex(), {}, { task: cut, source: 's', entries: ent(37), inQueueBefore: [] }, 1);
  assert.strictEqual(wallOf(r.index, r.people), null);
  // 再抓一次翻到底：192 / 2840
  const full = buildTaskMeta({ kind: 'follows', targetUid: '9', targetName: 'a', inWl: 0, inBlocked: 0,
    fetched: { ids: ids(192), total: 2840, endReason: 'exhausted', reachedWall: true } });
  r = tasklog.recordEnqueue(r.index, r.people, { task: full, source: 's', entries: ent(192), inQueueBefore: [] }, 2);
  assert.match(wallOf(r.index, r.people), /平台只开放 192 个/);
  // 第三次被限流截断：数字不变小
  r = tasklog.recordEnqueue(r.index, r.people, { task: cut, source: 's', entries: ent(37), inQueueBefore: [] }, 3);
  assert.match(wallOf(r.index, r.people), /平台只开放 192 个/);
});

// 入口接线：两个入口必须把 task 带进 enqueue，kind / postId / 昵称接对（去掉 task 时后台退回 source 任务，标题、平台墙全丢）
function entryDeps(calls, extra) {
  return {
    extractMyUid: () => '100',
    buildMyWhitelist: async () => new Set(['w1']),
    getBlockedCache: async () => new Set(['b1']),
    showBlockReviewModal: async (list) => ({ confirmed: true, ids: list.map((c) => c.uid) }),
    queueCall: async (op, args) => { calls.push({ op, args }); return { added: args.entries.length, dupes: 0, state: { status: 'running' } }; },
    maybeRunQueue: () => {},
    paginate: async () => { throw new Error('不该调用'); },
    API_SPEC: { following: {} },
    ...extra,
  };
}

test('runLikerBlock：入队带 task（likers、postId=mblogid、targetUid=博主、标题用 onOwner 拿到的昵称、抓取与排除数）', async () => {
  const ui = require('../ui.js');
  const calls = [];
  const restore = ui._setDeps(entryDeps(calls, {
    resolveNumericMid: async (ownerUid, mblogid, opts) => {
      if (opts && opts.onOwner) opts.onOwner({ uid: ownerUid, screenName: '示例博主戊' });
      return '5000000000000001';
    },
    fetchPostLikers: async () => ({ ids: ['w1', 'b1', 'x1', 'x2'], labels: new Map(), total: 391, endReason: 'exhausted', reachedWall: true }),
  }));
  const msgs = [];
  try {
    await ui.runLikerBlock('Qrs2DefGh', '8100000006', { set: (t) => msgs.push(t) }, { max: 200 });
  } finally { restore(); }
  assert.strictEqual(calls.length, 1, msgs.join('\n'));
  assert.strictEqual(calls[0].op, 'enqueue');
  assert.deepStrictEqual(calls[0].args.entries.map((e) => e.uid), ['x1', 'x2']);
  assert.deepStrictEqual(calls[0].args.task, {
    kind: 'likers', targetUid: '8100000006', targetName: '示例博主戊', postId: 'Qrs2DefGh',
    title: '@示例博主戊 的一条微博', totalCount: 391, fetchedCount: 4, excludedWhitelist: 1, excludedBlocked: 1,
  });
});

test('runFollowBlock：关注入口入队带 task（follows、targetUid、标题「@昵称 的关注」、抓取与排除数）', async () => {
  const ui = require('../ui.js');
  const calls = [];
  const restore = ui._setDeps(entryDeps(calls, {
    paginate: async (spec, opts) => {
      assert.strictEqual(opts.arg, '8100000005');
      return { ids: ['w1', 'b1', 'x1'], labels: new Map([['x1', '甲']]), total: 2840, endReason: 'exhausted', reachedWall: true };
    },
  }));
  const msgs = [];
  try {
    await ui.runFollowBlock({ uid: '8100000005', screenName: '示例博主丁' }, '100', { set: (t) => msgs.push(t) }, () => false);
  } finally { restore(); }
  assert.strictEqual(calls.length, 1, msgs.join('\n'));
  assert.deepStrictEqual(calls[0].args.entries, [{ uid: 'x1', label: '甲' }]);
  assert.deepStrictEqual(calls[0].args.task, {
    kind: 'follows', targetUid: '8100000005', targetName: '示例博主丁', postId: null,
    title: '@示例博主丁 的关注', totalCount: 2840, fetchedCount: 3, excludedWhitelist: 1, excludedBlocked: 1,
  });
  assert.match(msgs[msgs.length - 1], /已加入队列 1 人/);
});

test('看板 canRemoveTask：与后台 tasklog.removeTask 同一判据——只看仍在队列 items / failed 里、归本任务的人', () => {
  const tasklog = require('../tasklog.js');
  const index = { tasks: [{ id: 'T' }, { id: 'U' }], owner: { 1: 'T', 2: 'T', 3: 'U' } };
  const cases = [
    { items: [], failed: [] },                       // 记录里可能还写着 failed（记录落后），队列里已没有：可移除
    { items: [{ uid: '1' }], failed: [] },           // 还在队列里：不可
    { items: [], failed: [{ uid: '2' }] },           // 还在失败列表里：不可
    { items: [{ uid: '3' }], failed: [{ uid: '3' }] },  // 别的任务的人：不挡
    null,
  ];
  for (const q of cases) {
    const items = (q && q.items) || [], failed = (q && q.failed) || [];
    const backend = tasklog.removeTask(index, 'T', items.map((i) => i.uid), failed.map((f) => f.uid)).removed;
    assert.strictEqual(dash.canRemoveTask(index, 'T', q), backend, JSON.stringify(q));
  }
  assert.strictEqual(dash.canRemoveTask(index, 'T', { items: [], failed: [] }), true);
  assert.strictEqual(dash.canRemoveTask(index, 'T', { items: [], failed: [{ uid: '2' }] }), false);
});

// ── 看板改版（docs/superpowers/specs/2026-12-19-dashboard-v2-and-resume-design.md §5.2 / §5.4 / §5.5）──

test('看板 resumeFlash：四种文案逐字一致', () => {
  assert.strictEqual(dash.resumeFlash({ added: 120, dupes: 0, status: 'paused' }, { autoRetryPending: false }), '已把 120 人放回队列；队列处于暂停，点「继续」后开跑');
  assert.strictEqual(dash.resumeFlash({ added: 4, dupes: 1, status: 'running' }), '已把 4 人放回队列；需要至少开着一个微博页面，约 10 秒内开始');
  assert.strictEqual(dash.resumeFlash({ added: 0, dupes: 3, status: 'running' }), '没有可放回的人（3 人已在队列里）');
  assert.strictEqual(dash.resumeFlash({ added: 0, dupes: 0, status: 'idle' }), '没有可放回的人');
  assert.strictEqual(dash.resumeFlash(null), '没有可放回的人');
});

test('看板 ringGeometry：0 / 50 / 100、越界夹住、NaN 按 0', () => {
  const g = dash.ringGeometry(50, 20);
  assert.ok(Math.abs(g.circumference - 2 * Math.PI * 20) < 1e-9);
  assert.ok(Math.abs(g.offset - g.circumference / 2) < 1e-9);
  assert.strictEqual(dash.ringGeometry(150, 20).offset, 0);
  assert.strictEqual(dash.ringGeometry(100, 20).offset, 0);
  assert.strictEqual(dash.ringGeometry(-5, 20).offset, dash.ringGeometry(0, 20).circumference);
  assert.strictEqual(dash.ringGeometry(NaN, 20).offset, dash.ringGeometry(0, 20).circumference);
  assert.strictEqual(dash.ringGeometry(undefined, 20).offset, dash.ringGeometry(0, 20).circumference);
});

test('看板 sparkPoints：点数等于序列长度；全 0 序列画在底边；空序列返回空串', () => {
  const pts = (s) => s.split(' ').map((p) => p.split(',').map(Number));
  const thirty = pts(dash.sparkPoints(new Array(30).fill(0), 300, 40));
  assert.strictEqual(thirty.length, 30);
  for (const [x, y] of thirty) { assert.ok(Number.isFinite(x)); assert.strictEqual(y, 40); }   // 全 0 → 底边
  assert.strictEqual(thirty[0][0], 0);
  assert.strictEqual(thirty[29][0], 300);
  // 纵轴上限 max(10, 最大值 × 1.15)：最大值 5 时上限 10，最大值 23 时上限 26.45
  assert.deepStrictEqual(pts(dash.sparkPoints([0, 5], 100, 40)).map((p) => p[1]), [40, 20]);
  const big = pts(dash.sparkPoints([0, 23], 100, 40));
  assert.ok(Math.abs(big[1][1] - (40 - 23 / 26.45 * 40)) < 0.06, String(big[1][1]));
  assert.ok(big[1][1] > 0);   // 最大值不顶到上边
  assert.strictEqual(dash.sparkPoints([], 100, 40), '');
  assert.strictEqual(dash.sparkPoints(null, 100, 40), '');
  assert.strictEqual(pts(dash.sparkPoints([3], 100, 40)).length, 1);
});

test('看板 resumeButtonState：可补拉才显示；本任务补拉在途时禁用，别的任务不受影响；文案逐字', () => {
  const row = { id: 'A', resumable: 120 };
  assert.deepStrictEqual(dash.resumeButtonState(row, null), { show: true, disabled: false, label: '继续这个任务 · 补拉 120 人' });
  assert.deepStrictEqual(dash.resumeButtonState(row, 'A'), { show: true, disabled: true, label: '继续这个任务 · 补拉 120 人' });
  assert.strictEqual(dash.resumeButtonState(row, 'B').disabled, false);
  assert.strictEqual(dash.resumeButtonState({ id: 'A', resumable: 0 }, null).show, false);
  assert.strictEqual(dash.resumeButtonState({ id: 'A', resumable: -1 }, 'A').show, false);
  assert.strictEqual(dash.resumeButtonState(null, null).show, false);
});

test('看板 isWatchedKey：当前账号的 wb_sweeps_ 键触发重读，别的账号的不触发', () => {
  assert.strictEqual(dash.isWatchedKey('wb_sweeps_100', '100'), true);
  assert.strictEqual(dash.isWatchedKey('wb_sweeps_200', '100'), false);
});

test('看板 accountsFromKeys：wb_sweeps_ 键不被当成账号来源（回归）', () => {
  assert.deepStrictEqual(dash.accountsFromKeys(['wb_sweeps_100'], null), { uids: [], current: null });
});

test('whitelistSourceNote：告诉用户白名单这次花了几次请求', () => {
  const { whitelistSourceNote } = require('../ui.js');
  assert.match(whitelistSourceNote({ source: 'cache', size: 300 }), /缓存.*0 次请求/);
  assert.match(whitelistSourceNote({ source: 'verified', size: 300 }), /校验.*1 次请求/);
  assert.match(whitelistSourceNote({ source: 'full', size: 300 }), /全量/);
  assert.strictEqual(whitelistSourceNote(null), '');
});

test('describeQueue：连续失败暂停时带上最近一次的错误原因（不用开控制台就知道为什么停）', () => {
  const { describeQueue } = require('../ui.js');
  const Q2 = require('../queue.js');
  const s = { ...Q2.emptyState(), status: 'paused', pause: { code: 'fails', at: 0 },
    items: [{ uid: '2', label: '', source: 's', addedAt: 0 }], lastError: { uid: '1', message: '接口返回 HTTP 400', at: 0 } };
  assert.strictEqual(describeQueue(s).line2,
    '⏸ 连续 30 个人没拉黑成功（中间没有人成功），可能是断网、登录失效或触发了风控，已暂停；最近错误：接口返回 HTTP 400（剩余 1 人已保留）');
  assert.strictEqual(describeQueue({ ...s, lastError: null }).line2,
    '⏸ 连续 30 个人没拉黑成功（中间没有人成功），可能是断网、登录失效或触发了风控，已暂停（剩余 1 人已保留）');
});

test('describeQueue：只有连续失败暂停才显示最近错误；用户暂停/限流暂停不显示', () => {
  const { describeQueue } = require('../ui.js');
  const Q2 = require('../queue.js');
  const base = { ...Q2.emptyState(), status: 'paused', items: [{ uid: '2', label: '', source: 's', addedAt: 0 }],
    lastError: { uid: '1', message: '接口返回 HTTP 400', at: 0 } };
  assert.doesNotMatch(describeQueue({ ...base, pause: { code: 'user', at: 0 } }).line2, /最近错误/);
  assert.doesNotMatch(describeQueue({ ...base, pause: { code: 'ratelimited', at: 0 } }).line2, /最近错误/);
});

test('describeQueue：会自动重试的暂停写明几点重试、第几次；重试用尽写明需要手动继续', () => {
  const { describeQueue } = require('../ui.js');
  const Q2 = require('../queue.js');
  const at = new Date(2026, 11, 19, 3, 5).getTime();
  const base = { ...Q2.emptyState(), status: 'paused', items: [{ uid: '2', label: '', source: 's', addedAt: 0 }] };
  assert.strictEqual(describeQueue({ ...base, autoRetries: 1, pause: { code: 'ratelimited', at: at - 60000, retryAt: at } }).line2,
    '⏸ 触发微博限流，冷却后仍未恢复，已暂停；03:05 自动重试（第 2/3 次）（剩余 1 人已保留）');
  assert.strictEqual(describeQueue({ ...base, autoRetries: 3, pause: { code: 'ratelimited', at: 0, exhausted: true } }).line2,
    '⏸ 触发微博限流，冷却后仍未恢复，已暂停；自动重试次数已用完，请检查后手动点继续（剩余 1 人已保留）');
  assert.doesNotMatch(describeQueue({ ...base, pause: { code: 'user', at: 0 } }).line2, /自动重试/);
  assert.doesNotMatch(describeQueue({ ...base, autoRetries: 3, pause: { code: 'trial', at: 0 } }).line2, /自动重试/);
});

test('describeQueue：运行中有人失败时，显示最近一个失败的人的原因（单个人失败不再暂停，原因不能只在暂停时才看得到）', () => {
  const { describeQueue } = require('../ui.js');
  const Q2 = require('../queue.js');
  const it = (uid) => ({ uid, label: '', source: 's', addedAt: 0 });
  const s = { ...Q2.emptyState(), status: 'running', items: [it('3')],
    failed: [{ ...it('1'), failedAt: 1, reason: '旧原因' }, { ...it('2'), failedAt: 2, reason: '接口返回 HTTP 400' }] };
  assert.strictEqual(describeQueue(s).line2, '▶ 运行中（每秒 1 个，约 1 分钟）；上次失败原因：接口返回 HTTP 400');
  assert.strictEqual(describeQueue({ ...s, failed: [] }).line2, '▶ 运行中（每秒 1 个，约 1 分钟）');
  assert.strictEqual(describeQueue({ ...s, failed: [{ ...it('1'), failedAt: 1 }] }).line2, '▶ 运行中（每秒 1 个，约 1 分钟）');
});

test('自动重试文案与按钮：待重试时给「停止自动重试」；已停止 / 用完各有说明；常量与 queue.js 同源', () => {
  const { describeQueue } = require('../ui.js');
  const Q2 = require('../queue.js');
  const core2 = require('../core.js');
  assert.deepStrictEqual(Q2.AUTO_RETRY_DELAYS_MS, core2.AUTO_RETRY.delaysMs);
  const base = { ...Q2.emptyState(), status: 'paused', items: [{ uid: '2', label: '', source: 's', addedAt: 0 }] };
  const at = new Date(2026, 11, 19, 3, 5).getTime();
  const pending = describeQueue({ ...base, autoRetries: 0, pause: { code: 'ratelimited', at: at - 600000, retryAt: at } });
  assert.match(pending.line2, /；03:05 自动重试（第 1\/3 次）/);
  assert.deepStrictEqual(pending.buttons, ['resume', 'clear', 'hold']);
  const held = describeQueue({ ...base, pause: { code: 'ratelimited', at: 0, held: true } });
  assert.match(held.line2, /；已停止自动重试，点继续才会恢复/);
  assert.deepStrictEqual(held.buttons, ['resume', 'clear']);
  assert.match(describeQueue({ ...base, pause: { code: 'fails', at: 0, exhausted: true } }).line2, /；自动重试次数已用完，请检查后手动点继续/);
  // 跨天：23:55 暂停、00:55 重试 → 写明"次日"
  const night = new Date(2026, 11, 19, 23, 55).getTime();
  assert.match(describeQueue({ ...base, pause: { code: 'ratelimited', at: night, retryAt: night + 3600000 } }).line2, /；次日 00:55 自动重试/);
  // 升级前留下的旧暂停（没有 retryAt / held / exhausted）：不显示任何自动重试说明
  assert.doesNotMatch(describeQueue({ ...base, pause: { code: 'fails', at: 0 } }).line2, /自动重试/);
});

test('describeQueue：有账号不存在被跳过的人时，第一行多显示「账号不存在 N」', () => {
  const { describeQueue } = require('../ui.js');
  const Q2 = require('../queue.js');
  const s = { ...Q2.emptyState(), status: 'running', items: [{ uid: '3', label: '', source: 's', addedAt: 0 }] };
  assert.strictEqual(describeQueue({ ...s, counts: { ...s.counts, done: 5, gone: 2 } }).line1, '拉黑队列  剩 1 · 已完成 5 · 失败 0 · 账号不存在 2');
  assert.strictEqual(describeQueue(s).line1, '拉黑队列  剩 1 · 已完成 0 · 失败 0');
});

// ── Task 13 修复轮 1：暂停且待自动重试时，补拉 / 入队提示不得说「点继续才开跑」（到点会自己开跑）──
test('看板 resumeFlash(reply, opts)：暂停且待自动重试 → 说到点会一起开跑；不待自动重试 → 原句；不知道 → 中性句，不说要点继续', () => {
  const paused = { added: 4, dupes: 0, status: 'paused' };
  assert.strictEqual(dash.resumeFlash(paused, { autoRetryPending: true }),
    '已把 4 人放回队列；队列暂停中，到点自动重试时会一起开跑（不想自动开跑请点「停止自动重试」）');
  assert.strictEqual(dash.resumeFlash(paused, { autoRetryPending: false }), '已把 4 人放回队列；队列处于暂停，点「继续」后开跑');
  for (const opts of [undefined, null, {}, { autoRetryPending: null }, { autoRetryPending: 'yes' }]) {
    assert.strictEqual(dash.resumeFlash(paused, opts), '已把 4 人放回队列；队列处于暂停', JSON.stringify(opts));
  }
  // 不在暂停：与 opts 无关，原样
  for (const opts of [undefined, { autoRetryPending: true }, { autoRetryPending: false }]) {
    assert.strictEqual(dash.resumeFlash({ added: 4, dupes: 1, status: 'running' }, opts), '已把 4 人放回队列；需要至少开着一个微博页面，约 10 秒内开始');
    assert.strictEqual(dash.resumeFlash({ added: 0, dupes: 3, status: 'paused' }, opts), '没有可放回的人（3 人已在队列里）');
    assert.strictEqual(dash.resumeFlash({ added: 0, dupes: 0, status: 'paused' }, opts), '没有可放回的人');
  }
});

test('describeEnqueue：暂停且待自动重试 → 说到点会一起开跑、可点小条「停止自动重试」；已停止自动重试（held）与其他暂停 → 仍说点继续', () => {
  const { describeEnqueue } = require('../ui.js');
  const at = Date.now();
  const head = '已加入队列 5 人（重复 0 人），后台每秒拉黑 1 个';
  const old = `${head}；队列当前处于暂停，点右下角拉黑队列小条的「继续」后才会开跑`;
  const pending = `${head}；队列当前处于暂停，到点自动重试时会一起开跑（不想自动开跑请点小条的「停止自动重试」）`;
  const st = (pause) => qstate({ status: 'paused', pause, items: items(5) });
  for (const code of ['ratelimited', 'fails', 'whitelist']) {
    assert.strictEqual(describeEnqueue({ added: 5, dupes: 0, state: st({ code, at, retryAt: at + 600000 }) }), pending, code);
  }
  assert.strictEqual(describeEnqueue({ added: 5, dupes: 0, state: st({ code: 'ratelimited', at, held: true }) }), old);
  assert.strictEqual(describeEnqueue({ added: 5, dupes: 0, state: st({ code: 'fails', at, exhausted: true }) }), old);
  for (const code of ['user', 'trial', 'gone']) assert.strictEqual(describeEnqueue({ added: 5, dupes: 0, state: st({ code, at }) }), old, code);
  // 判据与小条显示「停止自动重试」按钮同源
  const { describeQueue } = require('../ui.js');
  for (const pause of [{ code: 'fails', at, retryAt: at + 1 }, { code: 'fails', at, held: true }, { code: 'user', at, retryAt: at + 1 }]) {
    const s = st(pause);
    assert.strictEqual(describeEnqueue({ added: 5, dupes: 0, state: s }) === pending, describeQueue(s).buttons.includes('hold'), JSON.stringify(pause));
  }
});


// ── 2026-12-20：取消任务 / 失败的人不再回来 ─────────────────────────
test('看板 resumeFlash：有人因为之前失败过 / 账号不存在没被放回时，如实说出来', () => {
  assert.strictEqual(dash.resumeFlash({ added: 4, dupes: 0, skipped: 2, status: 'running' }),
    '已把 4 人放回队列（另有 2 人之前失败过或账号不存在，不再放回）；需要至少开着一个微博页面，约 10 秒内开始');
  assert.strictEqual(dash.resumeFlash({ added: 0, dupes: 0, skipped: 3, status: 'idle' }), '没有可放回的人（3 人之前失败过或账号不存在，不再放回）');
  assert.strictEqual(dash.resumeFlash({ added: 0, dupes: 1, skipped: 3, status: 'idle' }), '没有可放回的人（1 人已在队列里；3 人之前失败过或账号不存在，不再放回）');
  assert.strictEqual(dash.resumeFlash({ added: 2, dupes: 0, skipped: 1, status: 'paused' }, { autoRetryPending: false }),
    '已把 2 人放回队列（另有 1 人之前失败过或账号不存在，不再放回）；队列处于暂停，点「继续」后开跑');
});

test('看板 cancelCounts / cancelButtonState：这个任务名下还在队列里的人、还在失败名单里的人；都没有就不显示「取消这个任务」', () => {
  const index = { owner: { 1: 'T', 2: 'T', 3: 'T', 4: 'OTHER', 5: 'T' } };
  const queue = { items: [{ uid: '1' }, { uid: 2 }, { uid: '4' }], failed: [{ uid: '3' }, { uid: '9' }] };
  assert.deepStrictEqual(dash.cancelCounts(index, 'T', queue), { pending: 2, failed: 1 });
  assert.deepStrictEqual(dash.cancelCounts(index, 'OTHER', queue), { pending: 1, failed: 0 });
  assert.deepStrictEqual(dash.cancelCounts(index, 'NONE', queue), { pending: 0, failed: 0 });
  assert.deepStrictEqual(dash.cancelCounts(null, 'T', null), { pending: 0, failed: 0 });
  assert.deepStrictEqual(dash.cancelButtonState({ pending: 2, failed: 1 }), { show: true, label: '取消这个任务' });
  assert.strictEqual(dash.cancelButtonState({ pending: 0, failed: 0 }).show, false);
  assert.strictEqual(dash.cancelButtonState({ pending: 0, failed: 2 }).show, true, '只剩失败名单里的人也能取消');
  assert.strictEqual(dash.cancelButtonState({ pending: 3, failed: 0 }).show, true);
  assert.strictEqual(dash.cancelButtonState(null).show, false);
  // 与「能否移除记录」互补：能取消 ⇔ 不能移除
  for (const id of ['T', 'OTHER', 'NONE']) {
    const c = dash.cancelCounts(index, id, queue);
    assert.strictEqual(dash.cancelButtonState(c).show, !dash.canRemoveTask(index, id, queue), id);
  }
});

test('看板 cancelConfirmText / cancelFlash：说清楚拿掉多少人、失败的不再处理、已拉黑的不受影响', () => {
  assert.strictEqual(dash.cancelConfirmText('@T 的一条微博', { pending: 12, failed: 3 }),
    '取消「@T 的一条微博」？\n还在排队的 12 人会从队列里拿掉（之后可以点「继续这个任务」放回来）；失败的 3 人不再处理。\n已经拉黑的人不受影响。');
  assert.strictEqual(dash.cancelConfirmText('X', { pending: 5, failed: 0 }),
    '取消「X」？\n还在排队的 5 人会从队列里拿掉（之后可以点「继续这个任务」放回来）。\n已经拉黑的人不受影响。');
  assert.strictEqual(dash.cancelConfirmText('X', { pending: 0, failed: 2 }),
    '取消「X」？\n失败的 2 人不再处理。\n已经拉黑的人不受影响。');
  assert.strictEqual(dash.cancelFlash({ removed: 12, removedFailed: 3 }), '已取消：从队列拿掉 12 人，失败的 3 人不再处理');
  assert.strictEqual(dash.cancelFlash({ removed: 12, removedFailed: 0 }), '已取消：从队列拿掉 12 人');
  assert.strictEqual(dash.cancelFlash({ removed: 0, removedFailed: 3 }), '已取消：失败的 3 人不再处理');
  assert.strictEqual(dash.cancelFlash({ removed: 0, removedFailed: 0 }), '这个任务已经没有人在队列里了');
});
