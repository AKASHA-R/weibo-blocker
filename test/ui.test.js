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
  fails: '连续失败 3 次，可能触发了风控或登录失效，已暂停',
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

test('manifest：内容脚本加载顺序含 queuerunner.js（blocker/likers 之后、ui 之前），版本 2.3.0', () => {
  const m = JSON.parse(require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'manifest.json'), 'utf8'));
  assert.deepStrictEqual(m.content_scripts[1].js, ['core.js', 'uid.js', 'whitelist.js', 'blockedcache.js', 'blocker.js',
    'likers.js', 'queuerunner.js', 'ui.js', 'content.js']);
  assert.strictEqual(m.version, '2.3.0');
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

test('whitelistSourceNote：告诉用户白名单这次花了几次请求', () => {
  const { whitelistSourceNote } = require('../ui.js');
  assert.match(whitelistSourceNote({ source: 'cache', size: 300 }), /缓存.*0 次请求/);
  assert.match(whitelistSourceNote({ source: 'verified', size: 300 }), /校验.*1 次请求/);
  assert.match(whitelistSourceNote({ source: 'full', size: 300 }), /全量/);
  assert.strictEqual(whitelistSourceNote(null), '');
});
