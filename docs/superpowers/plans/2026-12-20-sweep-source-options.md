# 一键抓取来源勾选 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 点「一键抓取 TA 的受众」先弹选项框勾选来源（关注默认不勾、点赞者默认勾），之后只抓勾了的来源。

**Architecture:** 全部改动在 `ui.js`。入口处的 `prompt` 换成 `showSweepOptionsModal`，选择经 `opts.pick` 传进 `runProfileSweep`，由它决定待抓来源、是否扫微博、以及各步文案。抓取循环、节流、审核、入队、续抓记录形状都不动。

**Tech Stack:** vanilla JS（无构建），`node --test`。

**Spec:** `docs/superpowers/specs/2026-12-20-sweep-source-options-design.md`

## Global Constraints

- 工作目录：`.claude/worktrees/wb-sweepopt`，分支 `feat/sweep-source-options`（基线 `33be9d8`，822 测试全绿）。
- **任何路径在用户没勾的情况下都不得抓关注**；`pick` 缺省 / 非法 = `{ follows:false, likers:true }`，只有严格 `=== true` 才算勾。
- 两个都没勾不能往下走。
- 不动 `runFollowBlock`（「屏蔽 TA 的所有关注」）、`sweeplog.js`、`likers.js`、`core.js`、队列与看板。不新增微博接口调用。
- 两个都勾时，预计人数确认框与现在**逐字相同**。
- 弹窗文字一律 `textContent`，样式照 `showBlockReviewModal`（浅色）。
- 续抓分支不读 `pick`、不弹选项框。
- 每个任务先写会红的测试、看它红、再改代码；`npm test` 全绿才提交。提交信息用中文。

## Review Focus

1. **调用方漏传 `pick`**（直接调 `runProfileSweep` 不带 `opts`）：不得发关注请求，只抓点赞者。→ Task 1 测试 T1.2。
2. **只勾点赞者，扫描撞限流且一条有赞帖都没扫到**：不能说成「都没有人点赞」，要说扫描被限流、稍后再试；不建续抓记录、不入队。→ Task 1 测试 T1.5。
3. **只勾关注，但关注列表抓取失败**（仅粉丝可见，`ok:0`）：状态行写明失败原因，不弹审核、不入队，续抓记录里关注记 `error`。→ Task 1 测试 T1.6。
4. **选项框开着时页面被前进 / 后退带走**（原来的 `prompt` 是阻塞的，换成弹窗后才有这个问题）：点「下一步」后发现路径变了就中止，不替另一个页面的人开抓。→ Task 2 测试 T2.4。
5. **条数输入框是空的 / 乱填 / 超上限，或没勾点赞者时填了数**：前者走 `resolveSweepN`（空 / 非法 → 50，超过 → 200），后者不扫描。→ Task 2 测试 T2.2。

---

### Task 1: `runProfileSweep` 按选择决定来源

**Files:**
- Modify: `ui.js`（`buildSweepRecord`、`runProfileSweep`，新增 `normalizeSweepPick`，导出表）
- Test: `test/ui.sweep.test.js`

**Interfaces:**
- Produces:
  - `normalizeSweepPick(raw) -> { follows: boolean, likers: boolean }`（纯函数，导出）
  - `buildSweepRecord(target, picked, pathname, pick)`：`pick` 过 `normalizeSweepPick`；`pick.follows` 为假时 `sources` 不含关注来源。
  - `runProfileSweep(target, myUid, sink, shouldStop, n, opts)`：`opts.pick` 过 `normalizeSweepPick`。

- [ ] **Step 1: 调整现有测试的跑法，使其显式勾两个**

`test/ui.sweep.test.js` 的 `runSweep` 与 `runSweepR` 在调 `runProfileSweep` 时默认传 `{ pick: { follows: true, likers: true }, ...opts.sweepOpts }`（`opts.pick` 可覆盖）；所有直接调 `buildSweepRecord(target, picked, path)` 且期望含关注来源的测试补第 4 个参数 `{ follows: true, likers: true }`。跑 `npm test`，应仍 822 全绿（实现还没读 `pick`）。

- [ ] **Step 2: 写会红的测试**

```js
test('T1.1 normalizeSweepPick：缺省与非法输入都不含关注；只有严格 true 才算勾', () => {
  const D = { follows: false, likers: true };
  for (const raw of [undefined, null, 0, 'x', [], {}]) assert.deepStrictEqual(ui.normalizeSweepPick(raw), D);
  assert.deepStrictEqual(ui.normalizeSweepPick({ follows: true }), { follows: true, likers: false });
  assert.deepStrictEqual(ui.normalizeSweepPick({ likers: true }), { follows: false, likers: true });
  for (const v of [1, 'true', 'yes', {}, []]) {
    assert.strictEqual(ui.normalizeSweepPick({ follows: v, likers: true }).follows, false);
    assert.strictEqual(ui.normalizeSweepPick({ follows: true, likers: v }).likers, false);
  }
});
```

- T1.2「不带 opts 调用：不抓关注」：`runSweepR({}, { sweepOpts: null })`（让跑法真的不传 opts）→ `log.paginate` 为 `[]`、`log.scan` 1 次、`log.likers` 的 mid 为 `['5001','5002']`、`begin` 记录的来源 key 为 `['likers:5001','likers:5002']`。
- T1.3「只勾点赞者」（`pick:{likers:true}`）：
  - `log.paginate` 为 `[]`；
  - `log.confirms[0] === '@示例博主丙：最近 3 条微博里 2 条有赞（含置顶 2 条），点赞者预计最多约 400 人（去重前）。不抓 TA 的关注。开始抓取？'`；
  - 审核弹窗 `opts.subject === '@示例博主丙（UID 8100000004）的 2 条有赞微博的点赞者'`；
  - 入队的 `task.kind` 全是 `'likers'`；
  - `log.last` 匹配 `/^已加入队列 2 人（帖子 2 条共 2），后台每秒拉黑 1 个/`，且不含「关注」二字。
- T1.4「只勾关注」（`pick:{follows:true}`）：
  - `log.scan` 为 `[]`、`log.likers` 为 `[]`、`log.paginate` 为 `['8100000004']`；
  - `log.confirms[0] === '@示例博主丙：只抓 TA 的关注，约 200 人。不抓微博的点赞者。开始抓取？'`；
  - `begin` 记录来源 key 为 `['follows']`；审核 `subject === '@示例博主丙（UID 8100000004）的关注'`；
  - `log.last` 匹配 `/^已加入队列 1 人（关注 1），后台每秒拉黑 1 个/`，且不含「帖子」。
- T1.5「只勾点赞者、没有可抓的来源」两种：
  - 扫描正常但全 0 赞（`own` 2 条、`picked` 空、`endReason:'enough'`）→ `log.confirms` 为 `[]`、`log.ops` 为 `[]`、`log.calls` 为 `[]`、`log.last === '最近 2 条微博都没有人点赞，没有可抓的来源'`；
  - 扫描 `endReason:'ratelimited'`、`pages:1`、`picked` 空 → 同样不确认不记录不入队，`log.last === '扫描微博列表时触发微博限流（只扫了 1 页），没找到有赞的帖子，请稍后再试'`。
- T1.6「只勾关注、关注抓取失败」：`paginate` 抛 `new Error('仅粉丝可见')` → `log.modal` 为 `[]`、`log.calls` 为 `[]`、`log.marks` 为 `[[{ key:'follows', result:'error' }]]`、`log.last` 含 `关注抓取失败：仅粉丝可见`。
- T1.7「两个都勾」：确认框与现有测试『确认框文案』逐字相同（现有测试已钉，确认它仍在且经 `pick` 两个都勾跑）；`log.last` 仍匹配 `/已加入队列 4 人（关注 2、帖子 2 条共 2）/`（现有 252 行那条）。
- T1.8「续抓不读 pick」：`runSweepR({}, { sweepOpts: { resume: RESUME, pick: { follows: true } } })` → `log.paginate` 为 `[]`（`RESUME` 里没有 pending 的关注）、`log.likers` 的 mid 为 `['5001','5002']`；`log.last` 匹配 `/^已加入队列 2 人（帖子 2 条共 2）/`。
- T1.9 `buildSweepRecord`：第 4 个参数缺省 → `sources` 不含 `follows`；`{ follows:true, likers:false }` 且 `picked` 非空 → 仍只按 `picked` 列帖子（调用方保证没勾点赞者时 `picked` 为空，本函数不替它过滤）。

- [ ] **Step 3: 跑测试，确认新测试红**

Run: `node --test test/ui.sweep.test.js 2>&1 | tail -40`
Expected: T1.1–T1.6、T1.8、T1.9 失败（`normalizeSweepPick is not a function` / 仍抓了关注 / 文案不符）。

- [ ] **Step 4: 实现**

- `normalizeSweepPick(raw)`：`raw` 不是含 `follows` 或 `likers` 自有键的普通对象 → 缺省；否则 `{ follows: raw.follows === true, likers: raw.likers === true }`。
- `runProfileSweep` 非续抓分支：`const pick = normalizeSweepPick(opts && opts.pick)`；`pick.likers` 为假时不调 `scanRecentPosts`（`own`、`picked` 为空，`scan.endReason` 视为正常）；`pick` 两个都为假时 `sink.set('没有选择任何来源，已取消')` 后返回（入口已挡，这里是第二道）。
- 没有可抓来源（`!pick.follows && picked.length === 0`）：按 T1.5 的两句文案结束，在 `confirm` 与 `begin` 之前返回。
- 确认框文案按 spec §4.2 三种；`scanWarn` 照旧拼在末尾。
- 审核 `subject`：`hasFollows && posts.length` → 现文案；只有帖子 → `…的 N 条有赞微博的点赞者`（「的」后一个空格，与现有续抓文案一致）；只有关注 → `…的关注`。
- 入队结果括号：`[hasFollows && \`关注 ${followsAdded}\`, posts.length && \`帖子 ${postGroups} 条共 ${postAdded}\`].filter(Boolean).join('、')`。
- 更新 `runProfileSweep` 上方注释与 `btnSweep` 处注释（不再是「关注 + …」恒抓）。

- [ ] **Step 5: 全量测试**

Run: `npm test 2>&1 | tail -8`
Expected: `fail 0`。有因文案变化而红的旧测试（续抓入队文案等），按新口径改断言，不改实现去迁就。

- [ ] **Step 6: Commit**

```bash
git add ui.js test/ui.sweep.test.js
git commit -m "feat(sweep): 一键抓取按选择决定来源，缺省不抓关注"
```

---

### Task 2: 选项框与入口接线

**Files:**
- Modify: `ui.js`（新增 `sweepOptionsView`、`showSweepOptionsModal`，改 `runProfileSweepEntry`，导出表）
- Test: `test/ui.sweep.test.js`（入口）、新建 `test/ui.sweepoptions.test.js`（弹窗 DOM）

**Interfaces:**
- Consumes: `normalizeSweepPick`、`runProfileSweep(…, { pick })`（Task 1）。
- Produces:
  - `sweepOptionsView({ follows, likers }) -> { canNext: boolean, nDisabled: boolean }`（纯函数，导出）
  - `showSweepOptionsModal({ who }) -> Promise<{ confirmed: boolean, follows: boolean, likers: boolean, n: string }>`（导出；入口经 `WB.showSweepOptionsModal || showSweepOptionsModal` 取）
  - 弹窗节点 id：遮罩 `wb-sweep-options`，两个勾选框 `wb-sweep-opt-follows` / `wb-sweep-opt-likers`，条数输入 `wb-sweep-opt-n`，按钮 `wb-sweep-opt-cancel` / `wb-sweep-opt-next`。

- [ ] **Step 1: 写会红的测试**

入口（`test/ui.sweep.test.js`，`runSweepR` 增加 `opts.options`：注入 `showSweepOptionsModal: async (o) => { log.options.push(o); return opts.options ?? { confirmed: true, follows: false, likers: true, n: '50' }; }`，并保留 `global.prompt` 桩用来断言它不再被调用）：

- T2.1「入口弹选项框而不是 prompt」：`entry:true` → `log.prompts` 为 `[]`、`log.options` 为 `[{ who: '@示例博主丙' }]`、默认选择下 `log.paginate` 为 `[]`、`log.scan` 为 `[{ uid:'8100000004', n:50 }]`。
- T2.2「条数与勾选透传」：`options.n` 为 `'999'` → 扫描 `n` 为 200；`'abc'` 与 `''` → 50；`{ confirmed:true, follows:true, likers:false, n:'120' }` → `log.scan` 为 `[]`、`log.paginate` 为 `['8100000004']`。
- T2.3「取消 / 两个都没勾」：`{ confirmed:false }` → `log.last === '已取消'`，`scan`/`paginate`/`likers`/`calls`/`ops` 全空；`{ confirmed:true, follows:false, likers:false, n:'50' }` → 同样全空，`log.last === '没有选择任何来源，已取消'`。
- T2.4「选项框开着时页面跳走」：桩在返回前把 `global.location.pathname` 改成 `/u/999` → 全空，`log.last === '页面已跳转，已取消（请在目标主页重新点击）'`。
- T2.5 改写三条旧测试：『prompt 取消…』改成选项框取消（并入 T2.3，删掉 prompt 版）；『入口：目标是自己时中止，不弹输入框』改断言 `log.options` 为 `[]`；『续抓：不问 N…』加断言 `log.options` 为 `[]`；『续抓：记录的 targetUid…不一致』里 `log.prompts.length === 1` 改成 `log.options.length === 1`，并让桩勾两个（该测试后面断言了关注）。

弹窗 DOM（新文件 `test/ui.sweepoptions.test.js`，文件内自带一个最小假 `document`：`createElement` 返回带 `style`、`children`、`listeners`、`textContent`、`append`/`appendChild`/`remove`、`addEventListener`、`click()`（`disabled` 时不触发）、`checked`/`value`/`disabled`/`type`/`id` 的对象；`document.body` 同类；`getElementById` 深度遍历；改勾选用 `el.checked = v; el.dispatch('change')`）：

- T2.6 `sweepOptionsView`：`{follows:false,likers:true}` → `{canNext:true,nDisabled:false}`；`{follows:true,likers:false}` → `{canNext:true,nDisabled:true}`；两个都假 → `{canNext:false,nDisabled:true}`。
- T2.7「默认状态」：打开后 `wb-sweep-opt-follows.checked === false`、`wb-sweep-opt-likers.checked === true`、`wb-sweep-opt-n.value === '50'`、「下一步」未禁用；标题文字为 `抓取 @某某 的受众`；整棵弹窗的文字里含 `TA 的关注（最多约 200 人）` 与 `TA 最近微博的点赞者`。
- T2.8「下一步」：默认状态点「下一步」→ resolve `{ confirmed:true, follows:false, likers:true, n:'50' }`，遮罩已从 `body` 移除。
- T2.9「两个都不勾」：取消点赞者勾选 → 「下一步」`disabled === true`、条数输入 `disabled === true`；此时 `click()` 不 resolve（用一个 `settled` 标记 + `await Promise.resolve()` 断言）；再勾上关注 → 可点，resolve `{ confirmed:true, follows:true, likers:false, n:'50' }`。
- T2.10「取消与 ✕」：各自 resolve `{ confirmed:false, follows:false, likers:false, n:'' }`，遮罩移除；resolve 之后再点「下一步」不抛错、不二次 resolve。
- T2.11「昵称不进 HTML」：`who` 传 `'@<img src=x onerror=1>'` → 标题 `textContent` 原样含这段文字，且假 DOM 的 `innerHTML` setter（抛错）没被调用。

- [ ] **Step 2: 跑测试，确认红**

Run: `node --test test/ui.sweep.test.js test/ui.sweepoptions.test.js 2>&1 | tail -40`
Expected: 新测试失败（`showSweepOptionsModal is not a function` / `prompts` 非空）。

- [ ] **Step 3: 实现**

- `sweepOptionsView`、`showSweepOptionsModal`：结构照 `showBlockReviewModal`（遮罩 → 白底圆角卡片 → 标题行带 ✕ → 两行 `label` 包 `input[type=checkbox]` → 条数行 `input[type=number]`，`min=1`、`max=likersMod.SWEEP.N_MAX`、初值 `likersMod.SWEEP.N_DEFAULT` → 底部「取消」灰 / 「下一步」红）。勾选框 `change` 时按 `sweepOptionsView` 刷新按钮与输入框的 `disabled`、透明度、鼠标样式。`settle` 只生效一次。
- `runProfileSweepEntry`：解析目标 → 自己主页中止 → 续抓直接走（不弹）→ 记下 `location.pathname` → `await` 选项框（`who` 为 `'@' + screenName`，没有昵称用 `` `UID ${uid}` ``）→ 未确认：`已取消` → `normalizeSweepPick` 后两个都假：`没有选择任何来源，已取消` → 路径变了：T2.4 的文案 → `runProfileSweep(target, myUid, sink, shouldStop, pick.likers ? resolveSweepN(n) : undefined, { pick })`。
- 更新 `runProfileSweepEntry` 上方注释（「问 N」→「弹选项框」）。

- [ ] **Step 4: 全量测试**

Run: `npm test 2>&1 | tail -8`
Expected: `fail 0`。

- [ ] **Step 5: 变异抽查（改完即还原，用 `cp` 备份 / 写回，不用 `git checkout`）**

逐个做、各跑一次 `npm test`，每个都应至少红 1 条；不红就补测试：
1. `normalizeSweepPick` 的缺省改成 `follows:true`；
2. `raw.follows === true` 改成 `!!raw.follows`；
3. 去掉「没勾点赞者不扫描」的判断；
4. 去掉入口的路径复查；
5. `sweepOptionsView` 的 `canNext` 恒 `true`；
6. `buildSweepRecord` 恒放关注来源。

- [ ] **Step 6: Commit**

```bash
git add ui.js test/ui.sweep.test.js test/ui.sweepoptions.test.js
git commit -m "feat(sweep): 一键抓取先弹选项框勾选来源（关注默认不勾）"
```

---

### Task 3: 文档、版本、真机清单

**Files:**
- Modify: `manifest.json`（`version` → `2.7.0`）、`CLAUDE.md`、`docs/superpowers/specs/2026-12-19-profile-sweep-design.md`（文首加一行指向新设计）

- [ ] **Step 1: `CLAUDE.md`**

- 首段「或主页一键抓取 TA 的关注 + 最近 N 条本人微博中有赞帖子的点赞者」改成「或主页一键抓取（先弹选项框勾选来源：TA 最近 N 条本人微博中有赞帖子的点赞者，默认勾；TA 的关注，默认不勾）」。
- 「铁律」加一条：**一键抓取的来源由用户在选项框里勾选，关注默认不勾（2026-12-20 用户要求，原话「这两个要分开，不要一次性全拉掉」）**——`ui.js` 的 `normalizeSweepPick` 缺省 / 非法输入一律不含关注、只认严格 `true`；不要改回恒抓关注，不要让选项框记住上次的勾选，不要给 `runProfileSweep` 加「没传就全抓」的缺省。续抓只续当时勾的来源。选项框不是阻塞的（旧版是 `prompt`），所以入口在它返回后复查路径，变了就中止。
- 「已知接受的风险」加一条：选项框（`showSweepOptionsModal`，2026-12-20）未过真机，只有假 DOM 单测。
- 「深入文档」加新 spec 与 plan 两行。

- [ ] **Step 2: 真机清单（写在本文件末尾「真机验收」一节，实现者不执行，交用户）**

- [ ] **Step 3: `npm test` 全绿后提交**

```bash
git add manifest.json CLAUDE.md docs/
git commit -m "docs: 一键抓取来源勾选——规则、风险、真机清单；版本 2.7.0"
```

---

## 真机验收（用户在自己的浏览器里做）

> 2026-12-20 整分支审查后重写：原清单第 5 步有错——第 4 步在审核名单点「取消」后记录里的来源都还是「没抓完」，再点大按钮走的是续抓，不是新的一次抓取。

1. `chrome://extensions` 重新加载插件，确认版本 2.7.0；刷新微博页面。
2. 打开一个别人的主页。**如果大按钮写的是「续抓 TA 的受众（还剩 N 个来源）」**，说明旧版留下了没抓完的记录：点它——
   若旧记录里关注还没抓完，会弹「续抓」样式的框，关注没勾；确认不勾关注点下一步后，确认框里写着「TA 的关注没有勾选，这次不抓」。看到这里点「取消」即可。
3. 点按钮下面的「重新开始」（没有续抓记录时直接点大按钮）：弹出选项框，关注没勾、点赞者勾着、条数 50。两个勾选框都看得见、点得动。
4. 把两个都取消：「下一步」是灰的、点不动。
5. 只留点赞者，下一步：状态行不出现「抓 TA 的关注」；确认框里写着「不抓 TA 的关注」；审核名单每行后缀都是「第 N 条帖子」。到审核名单点「取消」，不必真入队。
6. 点「重新开始」，只勾关注，下一步：不出现「扫描 TA 的微博」；确认框写「只抓 TA 的关注，约 N 人」。审核名单点「取消」。
7. 这时大按钮应是「续抓 TA 的受众（还剩 1 个来源）」：点它，弹续抓样式的框，里面只有「TA 的关注」一项且没勾，「下一步」是灰的。点「取消」。
8. 「屏蔽 TA 的所有关注」按钮行为与以前一样。
