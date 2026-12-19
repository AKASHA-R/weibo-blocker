# 主页一键抓取 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 个人主页面板新增「一键抓取 TA 的受众」：抓 TA 的关注 + 最近 N 条本人微博中有赞帖子的点赞者，估算确认 → 串行抓取 → 合并去重审核一次 → 按来源分组入队。

**Architecture:** 新的纯函数负责"从 mymblog 列表挑帖"、"估算"、"多来源合并与分组"，Node 可测；抓取全部复用现有 `paginate`（关注）与 `fetchPostLikers`（点赞，双通道）；入队复用 `enqueueReviewed` + `buildTaskMeta`，每个来源一组，看板因此按来源显示。

**Tech Stack:** Chrome MV3，vanilla JS，`node --test`。

**Spec:** `docs/superpowers/specs/2026-12-19-profile-sweep-design.md`；接口事实 `docs/observations.md` A.6.8（mymblog）、A.6.1（profile/info）、A.6.2/A.6.3/A.6.6。

## Global Constraints

- 只认本人帖：`normalizeUid(item.user && (item.user.idstr || item.user.id)) === normalizeUid(targetUid)`；缺 `user` 的条目丢弃。
- N：默认 **50**，合法范围 1–**200**（非法/空/≤0 回落 50，>200 截到 200）。
- 扫描：mymblog `page=1,2,…`，本人帖累计 ≥ N 或某页 `list` 为空即停；绝对页数上限 **15**；页间节奏用 `core.FETCH_PACING`（经 `core.createThrottle`，418 冷却沿用 `COOLDOWN`）。
- 置顶帖（`isTop` 为真）无论是否在前 N 条内都纳入；按 `idstr` 去重。
- 只对 `attitudes_count > 0` 的帖子抓点赞者；抓取顺序 = 关注 → 帖子按 `attitudes_count` 降序（相同时按列表原序）。
- 估算：关注 `min(friendsCount, 200)`（friendsCount 未知按 200），每帖 `min(attitudes_count, 200)`；文案写"预计最多"。
- 每条帖子的点赞者 `max` 取 `core.LIMITS.LIKERS_DEFAULT_MAX`。全程串行，不并发抓多个来源。
- 一个人出现在多个来源时归到**第一次出现**的来源（按抓取顺序）。
- 中途某来源 `endReason` 为 `ratelimited` 或 `stopped`：停止后续来源，已抓部分照常进审核；`stopped` 时与现有入口一致——不弹审核，直接提示"已中断，未加入队列"。
- 白名单 / 已拉黑排除沿用 `buildMyWhitelist` + `loadBlockedSafe` + `buildReviewList`；`myUid` 取不到中止；目标是自己中止。
- 用户可见文案、注释、commit message 用中文；commit 结尾 `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`。

## Review Focus

1. **mymblog 里混入"TA 赞过的微博"**（A.6.8）——必须被丢弃，且置顶帖若是别人的也丢（Task 1 测试 `pickPosts 丢弃他人帖（含置顶与高赞）`）。
2. **目标几乎全是 0 赞帖**（「示例博主乙」形状）——不发任何点赞请求，只剩关注一组（Task 2 测试 `全部帖子 0 赞时只抓关注`）。
3. **抓到第 k 条帖子时撞 418 用尽冷却**——前面已抓的人仍进审核，状态写明从第几条起未抓，后续帖子不再请求（Task 2 测试 `中途限流保留已抓部分并停止后续来源`）。
4. **同一人既在关注里又在多条帖子里**——审核名单只出现一次，入队只在关注组（Task 2 测试 `跨来源去重归第一次出现的来源`）。
5. **用户在审核弹窗移除部分人**——各组只入队用户保留的人；某组被移空则不发该组的 enqueue（Task 2 测试 `审核移除后按组过滤，空组不入队`）。

---

### Task 1: 挑帖、扫描、估算（`likers.js`）+ 目标关注数（`uid.js`）

**Files:**
- Modify: `uid.js`（`resolveTargetUser` 两个返回点加 `friendsCount`）
- Modify: `core.js`（`API_SPEC.userPosts`）
- Modify: `likers.js`
- Test: `test/likers.sweep.test.js`、`test/uid.test.js`（追加）

**Interfaces:**
- Produces:
  - `resolveTargetUser()` 返回 `{ uid, screenName, friendsCount }`，`friendsCount` = `user.friends_count`（数字）或 `null`（取不到 / uid 路径下 profile/info 失败）。
  - `core.API_SPEC.userPosts = { url: (page, uid) => \`/ajax/statuses/mymblog?uid=${uid}&page=${page}&feature=0\`, list: (r) => (r && r.data && Array.isArray(r.data.list)) ? r.data.list : [] }`（注释引用 A.6.8）。
  - `resolveSweepN(raw) -> number`（规则见 Global Constraints）。
  - `pickPosts(items, targetUid, n) -> { own: Post[], picked: Post[] }`：`Post = { mid: string(idstr), mblogid, likes: number, isTop: boolean, isRepost: boolean }`；`own` = 本人帖去重后、前 n 条 ∪ 置顶帖；`picked` = `own` 中 `likes > 0` 的，按 likes 降序（稳定）。
  - `scanRecentPosts(targetUid, n, opts) -> Promise<{ own, picked, pages, endReason: 'enough'|'empty'|'pagecap'|'ratelimited'|'stopped' }>`；`opts = { weiboGet, throttle, shouldStop, onProgress(scannedOwnCount, page) }`；418 冷却用尽返回已扫部分（`ratelimited`），`shouldStop` 为真返回 `stopped`。
  - `estimateSweep(friendsCount, picked) -> { follows, likers, total }`。

- [ ] **Step 1: 写失败测试 `test/likers.sweep.test.js`**（fixture 照 A.6.8 形状：`{data:{list:[{idstr,mblogid,attitudes_count,isTop,retweeted_status,user:{id}}]}}`）

```js
test('pickPosts 丢弃他人帖（含置顶与高赞）', () => {
  const items = [post('1', U, 1570, { isTop: true }), post('2', OTHER, 690), post('3', OTHER, 5, { isTop: true }), post('4', U, 0)];
  const r = pickPosts(items, U, 50);
  assert.deepStrictEqual(r.own.map((p) => p.mid), ['1', '4']);
  assert.deepStrictEqual(r.picked.map((p) => p.mid), ['1']);
});
test('pickPosts：前 n 条之外的置顶帖仍纳入；按 idstr 去重；picked 按点赞降序且稳定', () => {});
test('pickPosts：user.id 为数字、uid 带空格也能匹配（normalizeUid）；缺 user 的条目丢弃', () => {});
test('resolveSweepN：空/非数字/0/负数→50，>200→200，"30"→30', () => {});
test('scanRecentPosts：本人帖够 n 即停，不多翻页', async () => { /* 每页 20 本人帖，n=30 → 只请求 page 1、2 */ });
test('scanRecentPosts：空页即停；15 页硬顶', async () => {});
test('scanRecentPosts：418 冷却用尽返回已扫部分 ratelimited；shouldStop 返回 stopped', async () => {});
test('estimateSweep：关注与每帖都按 200 封顶；friendsCount 为 null 按 200', () => {
  assert.deepStrictEqual(estimateSweep(560, [{ likes: 1570 }, { likes: 340 }, { likes: 16 }]), { follows: 200, likers: 416, total: 616 });
});
```

`test/uid.test.js` 追加：uid / screen_name / custom 三种路径都返回 `friendsCount`；profile/info 失败时 uid 路径 `friendsCount === null`。

- [ ] **Step 2: 跑 `node --test test/likers.sweep.test.js test/uid.test.js` 确认失败**
- [ ] **Step 3: 实现**（`scanRecentPosts` 用注入的 `throttle`，缺省 `core.createThrottle({...core.FETCH_PACING, shouldStop})`）
- [ ] **Step 4: `npm test` 全部通过**
- [ ] **Step 5: Commit** — `feat(likers): 主页一键抓取——扫描本人微博、挑有赞帖、估算人数`

---

### Task 2: 多来源合并与入口（`ui.js`）

**Files:**
- Modify: `ui.js`
- Test: `test/ui.sweep.test.js`

**Interfaces:**
- Consumes: Task 1 全部；现有 `buildReviewList`、`buildTaskMeta`、`enqueueReviewed`、`reviewModal`、`loadBlockedSafe`、`fetchNote`、`whitelistSourceNote`、`cooldownText`、`WB.paginate`、`WB.fetchPostLikers`、`WB.buildMyWhitelist`。
- Produces:
  - `mergeSweepSources(sources, whitelist, blocked) -> { reviewList, groups, stats }`（纯函数）
    - `sources`: `[{ key, kind:'follows'|'likers', postId?（数字 mid）, mblogid?, title, fetched }]`（按抓取顺序；`fetched` 为 paginate/fetchPostLikers 结果）
    - `reviewList`: `[{ uid, label }]`，`label` = `${昵称 || 'UID ' + uid} · ${来源短名}`（来源短名：关注 → `关注`；帖子 → `第 i 条帖子`，i 从 1 计、按抓取顺序）
    - `groups`: `[{ source, ids: string[], cleanList: [{uid,label: 昵称}] , inWl, inBlocked }]`，一个人只出现在第一次出现的组
    - `stats`: `{ fetchedTotal, unique, inWl, inBlocked }`
  - `runProfileSweep(target, myUid, sink, shouldStop, n) -> Promise<void>`：白名单 → `scanRecentPosts` → `confirm()` 估算（文案见下）→ 关注 → 逐帖点赞者 → `mergeSweepSources` → 审核一次 → 对每个组：`finalIds ∩ group.ids` 非空才 `enqueueReviewed(group.cleanList, ids, subject, buildTaskMeta({...}))`；最后 `sink.set` 汇总"已加入队列 X 人（关注 a、帖子 b 条共 c）"。
  - 面板新按钮 `一键抓取 TA 的受众`（放在「屏蔽 TA 的所有关注」下面），点击时：路径校验、`myUid`、`resolveTargetUser`、自己主页中止（同现有关注入口），`prompt('扫最近多少条微博？（1–200）', '50')` → `resolveSweepN`，取消则返回；运行中两个按钮都禁用，「中断」可用。

确认框文案（`confirm`，取消则 `sink.set('已取消')`）：
`@{昵称}：关注约 {follows} 人；最近 {own.length} 条微博里 {picked.length} 条有赞（含置顶 {置顶数} 条），点赞者预计最多约 {likers} 人。合计预计最多约 {total} 人（去重前）。开始抓取？`
`picked` 为空时第二句改为 `最近 {own.length} 条微博都没有人点赞`。

审核弹窗 `subject`：`@{昵称}（UID {uid}）的关注 + {picked.length} 条有赞微博的点赞者`；后续入队各组 `subject` 沿用现有口径（关注组同 `runFollowBlock`，帖子组同 `runLikerBlock`：`UID {uid} 的微博 {mblogid}（mid {mid}）的点赞者`）。帖子组 `buildTaskMeta({ kind:'likers', targetUid, targetName, postId: mblogid, fetched, inWl, inBlocked })`——看板任务 id 是 `likers:${mblogid}`（看板设计 §6.1），与操作栏「点赞拉黑」同口径，同一条微博两个入口归同一个任务；数字 mid 只用于抓取与文案。

中断以 `shouldStop()` 为准：某来源抓取返回 exhausted / max 但期间已点「中断」（m+web 合并满额会把 web 的 stopped 改写成 max），同样按 stopped 处理。帖子来源连续 3 条抛非限流错误（登录失效 / 403 / 断网）即熔断，写明「第 k 条起未抓」；状态行最多逐条列 3 条失败，其余只计数。

weibo.com 节流器全程只建一个（白名单、扫描、关注、每条帖子的 weibo.com 回落段共用），418 后的降速跨来源保持；确认后累计冷却达 `COOLDOWN.maxCooldowns`（2）次——即使每次冷却后都恢复了——在下一个来源开始前停止，写明「第 k 条起未抓」；确认前（白名单 / 扫描）冷却过但已恢复时，确认框提示次数。m.weibo.cn 通道仍每条帖子单独建（不冷却）。（2026-12-19 审查：各来源各建节流器时降速与冷却计数逐来源清零，整次扫描会反复撞 418。）

- [ ] **Step 1: 写失败测试 `test/ui.sweep.test.js`**（经 `ui._setDeps` 注入 `buildMyWhitelist`/`paginate`/`fetchPostLikers`/`scanRecentPosts`/`showBlockReviewModal`/`queueCall`/`maybeRunQueue`；`confirm`/`prompt` 用 `global` 桩）

```js
test('mergeSweepSources：跨来源去重归第一次出现的来源', () => {
  const r = mergeSweepSources([src('follows', ['1', '2']), src('likers', ['2', '3'], 'm1')], new Set(['9']), new Set());
  assert.deepStrictEqual(r.groups.map((g) => g.ids), [['1', '2'], ['3']]);
  assert.deepStrictEqual(r.reviewList.map((c) => c.uid), ['1', '2', '3']);
  assert.match(r.reviewList[2].label, / · 第 1 条帖子$/);
});
test('mergeSweepSources：白名单与已拉黑排除并按组计数', () => {});
test('全部帖子 0 赞时只抓关注', async () => { /* picked 为空 → fetchPostLikers 调用 0 次；只有 follows 组入队 */ });
test('中途限流保留已抓部分并停止后续来源', async () => { /* 3 条帖子，第 2 条 endReason ratelimited → 第 3 条未请求；审核名单含关注+第1、2条已抓的人；状态含"第 3 条起未抓" */ });
test('审核移除后按组过滤，空组不入队', async () => { /* 用户移除帖子组全部人 → enqueue 只发关注组 */ });
test('跨来源去重：入队消息里同一 uid 只出现一次', async () => {});
test('确认框取消 / prompt 取消：不抓取、不入队', async () => {});
test('stopped：中断后不弹审核、不入队', async () => {});
test('每组 enqueue 带正确 task：关注 kind follows；帖子 kind likers + postId=mblogid', async () => {});
```

- [ ] **Step 2: 跑 `node --test test/ui.sweep.test.js` 确认失败**
- [ ] **Step 3: 实现**（`runProfileSweep` 内部经 `WB.*` 取依赖，便于 `_setDeps` 注入；导出 `mergeSweepSources`、`runProfileSweep`）
- [ ] **Step 4: `npm test` 全部通过**
- [ ] **Step 5:** `manifest.json` 版本号 +0.1（minor），`CLAUDE.md` 顶部功能描述补一句"主页一键抓取 TA 的关注 + 有赞帖子点赞者"，并在铁律里加一条："**mymblog 列表混有 TA 赞过的别人的帖子（A.6.8），挑帖必须按 `user.id === 目标 uid` 过滤，不要改成按 mblogid 或去掉过滤。**"
- [ ] **Step 6: Commit** — `feat(ui): 主页一键抓取 TA 的受众——估算确认、串行抓取、合并审核、分组入队`

---

### Task 3: 真机验收（用户执行，按 spec §6）

- [ ] 重载扩展、刷新微博页。
- [ ] 「示例博主丙」：估算框显示 2 条置顶有赞帖；审核名单抽查 3 人确实在 TA 那两条帖子的点赞列表里或 TA 的关注里；**审核时点取消**（除非用户确实想拉黑）。
- [ ] 「示例博主乙」：估算的有赞帖数合理，全程无 418。
- [ ] 确认入队一次后看板出现关注任务和帖子任务，人数之和等于入队人数。
