# 微博批量拉黑插件 — 修复与功能调整 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 修复微博批量拉黑插件的分页失效 bug，移除"拉黑粉丝"，为"拉黑关注"加入"跳过我已关注的人"白名单，并新增"一键拉黑帖子点赞者"功能。

> **2026-07-19 实测范围变更**：Task 2 校准阶段实测确认微博**不提供**"查看评论点赞者名单"的任何接口——`/ajax/comments/attitudes`、`/ajax/comments/likeShow`、`/ajax/comments/like` 均 404（"你访问的地址不存在"），且当前前端 bundle（`index-B5WoL3JW.js`）里没有任何调用评论点赞名单的代码路径（对比之下，帖子点赞接口 `/ajax/statuses/likeShow` 在 bundle 里有明确调用点，且实测可用）。这与 §2 砍"拉黑粉丝"是同一性质的问题——技术上不可行，不是代码能修的。**"拉黑评论点赞者"已从本计划范围内移除**，本计划下方 Task 8/9 只实现帖子点赞者。详见 `docs/observations.md` A.4。

**Architecture:** 现有单文件 `content.js`（384 行，注入式浮窗 + 直连 weibo.com 私有 AJAX 接口）按职责拆成 `core / uid / whitelist / likers / blocker / ui` 六个模块 + 一个薄 `content.js` 引导器，全部以 classic script 形式在 manifest `js` 数组里按序加载、共享 `window.WB` 命名空间。所有纯逻辑函数采用**依赖注入**（collaborator 作参数传入），既供浏览器 UI 层用真实实现装配，也供 Node 内置 `node:test` 用假实现单测。**所有微博接口端点、字段名、分页机制先实测校准（附录 A → `docs/observations.md`）再写循环**，代码只保留一份集中的 `API_SPEC` 数据，值由校准填入。

**Tech Stack:** 纯 vanilla JS（无构建、无框架、无第三方依赖）、Chrome Manifest V3 content script、Node ≥18 内置 `node:test` + `node:assert`（零依赖单测）。

## Global Constraints

以下为项目级铁律，每个 Task 的要求都隐含包含本节。值逐字取自 spec 与现有代码。

- **实测铁律**：spec 中出现的所有端点 / 字段名 / 分页机制均视为"待验证假设"。**任何抓取循环开写之前，`docs/observations.md`（附录 A）对应字段必须先填完**；填不出的字段 = 未验证 = 不许开写。代码里的接口事实只能引用 `docs/observations.md`，不得照抄本 spec 的假设值。
- **请求头（实测为准，勿照抄 spec）**：现有代码跑在 `weibo.com` 桌面站，用 `X-Requested-With: XMLHttpRequest` + `Accept: application/json, text/plain, */*`，**没有** `MWeibo-Pwa: 1`（那是 `m.weibo.cn` 约定）。是否需要 `MWeibo-Pwa` / `client-version` 等头，一律以 A.2/A.5 实测为准。
- **限速常量**（集中在 `core.js`，禁散落）：翻页 `PAGE_MS = 800`，拉黑 `BLOCK_MS = 1500`（拉黑间隔 **≥ 1500ms**，可按实测风控上调）。
- **白名单唯一来源**：拉我的关注 → 建 `Set<归一化字符串 uid>` 的逻辑**必须是唯一的公共模块** `whitelist.js`，`拉黑关注`（§4）与`拉黑点赞者`（§5）共用，不得写两套。
- **绝不拉黑自己**：白名单默认强制包含"我自己"的 UID。
- **UID 类型归一**：所有 UID 比较前一律 `normalizeUid()` 成 trim 后的字符串，禁止 number/string 混比。
- **点赞抓取默认上限** `LIKERS_DEFAULT_MAX = 500`；**抓取与拉黑分离**：先抓完显示总数 → 用户确认 → 再逐个拉黑。
- **大批量告警阈值** `BLOCK_WARN_THRESHOLD = 200`：单次待拉黑 > 200 时提示建议分批。
- **不做对抗性手段**：不并发轰接口、不换 IP、不多线程。
- **静默失败零容忍**：每个响应 `try/catch` JSON 解析；解析失败打印前 200 字符定位 HTML 回退，并**抛出**（绝不吞掉当成功）。
- **中断不回滚**：长任务可随时中断，已拉黑的不撤销。
- **目标博主 UID 逻辑不动**：`extractTargetUid` 逻辑（现 `extractUidFromPage`）维持现状，仅迁移文件位置，不改判定。

## File Structure

加载顺序即依赖顺序（后者可用前者挂到 `window.WB` 的成员）。

| 文件 | 职责 | 动作 |
|---|---|---|
| `core.js` | 双导出 shim 约定 + 常量(`RATE`/`LIMITS`) + util(`sleep`/`getXsrfToken`/`normalizeUid`/`log`) + `API_SPEC`(校准数据) + `weiboGet`/`weiboPost` + 通用 `paginate` | Create |
| `uid.js` | `extractTargetUid`（迁移不改）+ `extractMyUid`（新增，取登录用户 UID） | Create |
| `whitelist.js` | `buildMyWhitelist`（拉我的关注→Set，强制含自己）+ storage 缓存(P1) | Create |
| `likers.js` | `fetchPostLikers` + `extractMblogidFromPost`/`resolveNumericMid`（评论点赞者接口实测不存在，已砍，见顶部范围变更说明） | Create |
| `blocker.js` | `blockUid` + `blockWithWhitelist`（跳过白名单 / 中断 / 成功失败跳过分计 / 收集失败项） | Create |
| `ui.js` | 个人主页浮窗（删粉丝、接白名单）+ 帖子"拉黑点赞者"按钮注入 + MutationObserver + 抓取/拉黑分离确认流 | Create |
| `content.js` | 薄引导器：SPA 路由钩子 + 触发 `ui.js` 的两套注入 | Modify（从 384 行瘦身） |
| `manifest.json` | `js` 数组按序登记全部模块 | Modify |
| `popup.html` / `popup.js` | 文案更新（去粉丝、加新功能说明） | Modify |
| `docs/observations.md` | 附录 A 实测记录（事实唯一来源） | Create（Task 2） |
| `package.json` | `{"type":"commonjs","scripts":{"test":"node --test"}}` | Create（Task 1） |
| `test/*.test.js` | 纯逻辑单测 | Create（各任务） |

**双导出 shim 约定**（每个 `*.js` 模块文件统一采用；`test/` 文件用 `require` 引入）：

```js
'use strict';
(function (root) {
  // ……本模块的函数定义……
  const api = { /* 导出的函数 */ };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; // Node 单测
  else Object.assign(root, api);                                            // 浏览器：挂到 window.WB
})(typeof window !== 'undefined' ? (window.WB = window.WB || {}) : {});
```

**依赖注入约定**：组合型函数（如 `buildMyWhitelist` 用到 `paginate`）把 collaborator 作参数显式传入，不在函数体里直接摸 `window.WB`。浏览器 `ui.js` 装配时传 `WB.paginate` 等真实实现；Node 测试传假实现。

---

## Task 1: 脚手架 + 测试骨架 + `core.js` 纯 util

**Files:**
- Create: `$HOME/Downloads/开发与代码/weibo-blocker/package.json`
- Create: `$HOME/Downloads/开发与代码/weibo-blocker/core.js`
- Create: `$HOME/Downloads/开发与代码/weibo-blocker/test/core.util.test.js`
- Modify: `$HOME/Downloads/开发与代码/weibo-blocker/manifest.json`（`js` 数组把 `core.js` 排在 `content.js` 前）

**Interfaces:**
- Produces:
  - `RATE = { PAGE_MS: 800, BLOCK_MS: 1500 }`
  - `LIMITS = { LIKERS_DEFAULT_MAX: 500, BLOCK_WARN_THRESHOLD: 200 }`
  - `sleep(ms) -> Promise<void>`
  - `getXsrfToken(cookieStr?) -> string`（不传参时读 `document.cookie`）
  - `normalizeUid(uid) -> string`（`null/undefined -> ''`，其余 `String(uid).trim()`）
  - `log(...args)` / `warn(...args)`（`[WB]` 前缀）

- [ ] **Step 1: 写失败测试**

```js
// test/core.util.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { normalizeUid, getXsrfToken, RATE, LIMITS } = require('../core.js');

test('normalizeUid 把数字和字符串归一为 trim 字符串', () => {
  assert.strictEqual(normalizeUid(1234567890), '1234567890');
  assert.strictEqual(normalizeUid('1234567890'), '1234567890');
  assert.strictEqual(normalizeUid('  1234567890  '), '1234567890');
});

test('normalizeUid 对 null/undefined 返回空串（不抛错）', () => {
  assert.strictEqual(normalizeUid(null), '');
  assert.strictEqual(normalizeUid(undefined), '');
});

test('normalizeUid 让 number 与 string 同值相等（防误伤核心）', () => {
  assert.strictEqual(normalizeUid(12345) === normalizeUid('12345'), true);
});

test('getXsrfToken 从 cookie 串解析并 URL 解码', () => {
  assert.strictEqual(getXsrfToken('a=1; XSRF-TOKEN=abc%2D123; b=2'), 'abc-123');
  assert.strictEqual(getXsrfToken('no=token'), '');
});

test('常量取值符合 Global Constraints', () => {
  assert.strictEqual(RATE.PAGE_MS, 800);
  assert.strictEqual(RATE.BLOCK_MS, 1500);
  assert.strictEqual(LIMITS.LIKERS_DEFAULT_MAX, 500);
  assert.strictEqual(LIMITS.BLOCK_WARN_THRESHOLD, 200);
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd "$HOME/Downloads/开发与代码/weibo-blocker" && node --test`
Expected: FAIL —`Cannot find module '../core.js'`

- [ ] **Step 3: 建 `package.json`**

```json
{
  "name": "weibo-blocker",
  "version": "2.0.0",
  "private": true,
  "type": "commonjs",
  "scripts": {
    "test": "node --test"
  }
}
```

- [ ] **Step 4: 写 `core.js`（本任务只放常量 + util，接口层留到 Task 3）**

```js
'use strict';
(function (root) {
  const RATE = { PAGE_MS: 800, BLOCK_MS: 1500 };
  const LIMITS = { LIKERS_DEFAULT_MAX: 500, BLOCK_WARN_THRESHOLD: 200 };

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function getXsrfToken(cookieStr) {
    const src = cookieStr != null
      ? cookieStr
      : (typeof document !== 'undefined' ? document.cookie : '');
    const m = src.match(/(?:^|;\s*)XSRF-TOKEN=([^;]+)/);
    return m ? decodeURIComponent(m[1]) : '';
  }

  function normalizeUid(uid) {
    if (uid == null) return '';
    return String(uid).trim();
  }

  function log(...args) { console.log('[WB]', ...args); }
  function warn(...args) { console.warn('[WB]', ...args); }

  const api = { RATE, LIMITS, sleep, getXsrfToken, normalizeUid, log, warn };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else Object.assign(root, api);
})(typeof window !== 'undefined' ? (window.WB = window.WB || {}) : {});
```

- [ ] **Step 5: 更新 `manifest.json` 的 `js` 顺序**

把 content_scripts 的 `js` 改为（`core.js` 必须最先）：

```json
      "js": ["core.js", "content.js"],
```

- [ ] **Step 6: 跑测试确认通过**

Run: `cd "$HOME/Downloads/开发与代码/weibo-blocker" && node --test`
Expected: PASS — 5 tests passed

- [ ] **Step 7: 提交**

```bash
cd "$HOME/Downloads/开发与代码/weibo-blocker"
git init 2>/dev/null; git add package.json core.js test/core.util.test.js manifest.json
git commit -m "chore: 引入模块化脚手架与 node:test 骨架，抽出 core util 与常量"
```

> 注：该目录当前非 git 仓库。若 `git init` 询问或已初始化则忽略。首次提交前如无 `.gitignore`，加一行 `node_modules/`（虽本项目零依赖，防误加）。

---

## Task 2: 实测校准 —— 填满 `docs/observations.md`（附录 A）【校准闸门】

> **这是全计划的闸门。Task 3 及之后所有抓取代码，事实依据只认本任务产出的 `docs/observations.md`。本任务不填完，后续不许开写循环。**

**Files:**
- Create: `$HOME/Downloads/开发与代码/weibo-blocker/docs/observations.md`

**Interfaces:**
- Produces: 一份逐字段填满的附录 A（含每个分页接口"命中 §3 哪个假设 H1–H4"的结论），作为 `API_SPEC`（Task 3）的填空来源。

**前置条件**：已登录 weibo.com 的 Chrome 会话，且打开一个**关注数 > 100** 的目标博主主页。校准可用两种方式之一——(a) 用 Claude-in-Chrome 打开页面在其上下文执行下列 snippet；(b) 让用户在该页 DevTools Console 手动粘贴 snippet 并回贴输出。

- [ ] **Step 1: 建观测模板文件**

把 spec 附录 A 全文（A.0–A.5，含所有字段）写入 `docs/observations.md`，每个字段后留 `：` 待填。文件顶部加一行：
`> 事实唯一来源。字段留空 = 未验证。代码只能引用本文件，不得照抄 spec 假设值。`

- [ ] **Step 2: 校准 A.1 我的 UID（登录用户）**

在目标主页 Console 执行，记录哪些来源命中、示例值、置信度：

```js
console.log('$CONFIG.uid =', window.$CONFIG && window.$CONFIG.uid);
console.log('$CONFIG.oid =', window.$CONFIG && window.$CONFIG.oid, '(=目标博主，非我)');
console.log('right-nav profile href =',
  document.querySelector('a[href*="/u/"], a[node-type="account"]')?.getAttribute('href'));
// 兜底：扫内联脚本里的登录态字段
console.log('cookie SUB present =', /(?:^|;\s*)SUB=/.test(document.cookie));
```

填入 A.1：主来源（如 `$CONFIG.uid`）、DOM 兜底路径、示例值、置信度、兜底方案。**必须明确区分"我的 uid"与"目标 oid"，二者不能混。**

- [ ] **Step 3: 校准 A.2 关注列表接口（following）—— 直击 §3 根因**

连续抓前 3 页，逐页打印完整 JSON、游标/页码、以及第 2 页原始文本是否 JSON：

```js
async function probe(url, label) {
  const r = await fetch('https://weibo.com' + url, {
    credentials: 'include',
    headers: { 'X-Requested-With': 'XMLHttpRequest', 'Accept': 'application/json, text/plain, */*' },
  });
  const text = await r.text();
  console.log(`\n===== ${label} =====`);
  console.log('HTTP', r.status, 'first200:', text.slice(0, 200));
  let j = null; try { j = JSON.parse(text); } catch (e) { console.log('!! 非 JSON（HTML 回退？）'); return null; }
  console.log('top keys:', Object.keys(j));
  console.log('data keys:', j.data && Object.keys(j.data));
  return j;
}
const OID = String(window.$CONFIG.oid);           // 目标博主
// 同时测 cursor 与 page 两种翻页假设：
await probe(`/ajax/friendships/friends?uid=${OID}&count=20&cursor=0`, 'friends cursor 第1页');
await probe(`/ajax/friendships/friends?uid=${OID}&count=20&cursor=20`, 'friends cursor 第2页(若是cursor)');
await probe(`/ajax/friendships/friends?uid=${OID}&count=20&page=1`, 'friends page 第1页');
await probe(`/ajax/friendships/friends?uid=${OID}&count=20&page=2`, 'friends page 第2页');
await probe(`/ajax/friendships/friends?uid=${OID}&count=20&page=3`, 'friends page 第3页');
```

填入 A.2 全部字段。**重点判定**：
- 分页类型到底是 `cursor` 还是 `page`（对比两组第 2 页哪组返回了"新的 20 人"而非重复第 1 页）。
- 自报总数字段确切名字与层级。
- 翻页字段确切名字；连续 3 页该值如何变化（递增/递减/需原样回传/恒缺失）。
- **结论必须对回 H1–H4**：若 `next_cursor` 恒缺失 → H1；若语义搞反 → H2；若第 2 页是 HTML → H3；若翻到某页返回空但 total 很大 → H4。

- [ ] **Step 4: 校准粉丝墙（佐证 §2 砍粉丝）**

```js
let got = 0, cur = 0;
for (let i = 0; i < 30; i++) {   // 试翻 30 页
  const j = await probe(`/ajax/friendships/followers?uid=${OID}&count=20&cursor=${cur}`, `followers 第${i+1}页`);
  const users = (j && (j.data?.users || j.users)) || [];
  if (!users.length) { console.log('followers 到此为空，实际翻到', got, '自报 total', j?.data?.total_number ?? j?.total_number); break; }
  got += users.length; cur = (j.data?.next_cursor ?? j.next_cursor ?? cur + 20);
  await new Promise(r => setTimeout(r, 800));
}
```

在 A.2 末尾追加"粉丝墙观测"：实际翻到数量 vs 自报 total。若明显翻不全 → 记为 H4 命中，作为 §2 移除粉丝功能的实测依据。

- [ ] **Step 5: 校准 A.3 帖子点赞者 + mid 提取**

在目标博主主页找一条**有多人点赞**的微博，先定位 mid 的 DOM 来源，再打接口：

```js
// mid DOM 探测：观察一条微博根节点的 data 属性 / 点赞按钮 action-data
const card = document.querySelector('[action-type="feed_list_item"], article');
console.log('card outerHTML head:', card && card.outerHTML.slice(0, 400));
console.log('mid candidates:', card && (card.getAttribute('mid') || card.querySelector('[action-data*="mid"]')?.getAttribute('action-data')));
// 接口探测（端点名以实测为准，spec 给了两个候选）：
const MID = '（填入上面拿到的 mid）';
await probe(`/ajax/statuses/likeShow?id=${MID}&attitude=heart&count=20&page=1`, 'likeShow 第1页');
await probe(`/ajax/statuses/likeShow?id=${MID}&attitude=heart&count=20&page=2`, 'likeShow 第2页');
```

若 `likeShow` 返回 4xx/非预期，改试 `/ajax/statuses/attitudes`（旧代码写法），把真正返回点赞者列表的端点记入 A.3。填满 A.3 所有字段 + mid 的确切 DOM 提取路径 + 非本人可翻深度 vs total。

- [ ] **Step 6: 校准 A.4 评论点赞者 + cid 提取**

展开某条微博的评论，定位一条评论节点的 cid：

```js
const cmt = document.querySelector('[comment_id], [action-type="comment_list_item"], div[class*="Comment"]');
console.log('comment outerHTML head:', cmt && cmt.outerHTML.slice(0, 400));
const CID = '（填入拿到的 cid）';
await probe(`/ajax/comments/attitudes?cid=${CID}&count=20&page=1`, 'comment attitudes 第1页');
await probe(`/ajax/comments/attitudes?cid=${CID}&count=20&page=2`, 'comment attitudes 第2页');
```

填满 A.4 + cid 的确切 DOM 提取路径。

- [ ] **Step 7: 校准 A.5 拉黑接口（保留现有 filterUser，采样各类响应）**

> 采样需谨慎：**只对 1 个你确实想屏蔽的账号**试成功样本，避免误伤。

```js
async function probeBlock(uid) {
  const token = (document.cookie.match(/(?:^|;\s*)XSRF-TOKEN=([^;]+)/) || [])[1];
  const r = await fetch('/ajax/statuses/filterUser', {
    method: 'POST', credentials: 'include',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded',
      'X-XSRF-TOKEN': decodeURIComponent(token || ''), 'X-Requested-With': 'XMLHttpRequest', 'client-version': '3.0.0' },
    body: new URLSearchParams({ uid: String(uid), status: '1', interact: '1', follow: '1' }).toString(),
  });
  console.log('block status', r.status, 'body:', await r.text());
}
// probeBlock('（某个你确实要屏蔽的 uid）');   // 成功样本
// probeBlock('（同一个 uid 再来一次）');       // 已屏蔽样本
```

记录 A.5：成功响应结构（现判据 `data.ok===1` 是否成立）、**已屏蔽响应**（用于把"重复"识别为成功而非失败）、认证失败响应、**风控响应**（若能触发限流的样子——退避依据）。

- [ ] **Step 8: 校准闸门检查**

逐条核对 `docs/observations.md`：A.1–A.5 无空字段；A.2/A.3/A.4 各有明确的"分页类型 / 翻页字段 / 终止条件 / 命中假设"。任一空缺则回到对应 step 补测。

- [ ] **Step 9: 提交**

```bash
cd "$HOME/Downloads/开发与代码/weibo-blocker"
git add docs/observations.md
git commit -m "docs: 实测校准附录A，锁定接口字段/分页机制/拉黑响应（事实唯一来源）"
```

---

## Task 3: `core.js` 接口层 —— `weiboGet`/`weiboPost` + 通用 `paginate`（修 §3 分页）

> P0 地基。**开写前确认 `docs/observations.md` 的 A.2 已填**——`API_SPEC` 的每个值都从那里抄，不从本 spec 抄。

**Files:**
- Modify: `$HOME/Downloads/开发与代码/weibo-blocker/core.js`（追加接口层）
- Create: `$HOME/Downloads/开发与代码/weibo-blocker/test/core.paginate.test.js`

**Interfaces:**
- Consumes: `RATE`, `normalizeUid`, `sleep`, `log`（Task 1）；`docs/observations.md` A.2/A.3/A.4（字段值）。
- Produces:
  - `weiboGet(path) -> Promise<Object>`（解析失败抛错，不吞）
  - `weiboPost(path, bodyObj) -> Promise<Object>`
  - `API_SPEC`：`{ following, postLikers }`（`commentLikers` 已砍，见计划顶部范围变更说明与 `docs/observations.md` A.4），每项形如 `{ url(pointer,ids), pageMode:'page'|'cursor', initial, list(resp), uid(u), total(resp), next(resp) }`
  - `paginate(spec, opts) -> Promise<{ ids:string[], total:number|null, pages:number, endReason:'exhausted'|'max'|'stopped', reachedWall:boolean }>`
    - `opts = { onProgress(count,total), shouldStop()->bool, max=Infinity, fetchJson=weiboGet }`

- [ ] **Step 1: 写失败测试（覆盖 §3 四个假设的回归）**

```js
// test/core.paginate.test.js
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
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd "$HOME/Downloads/开发与代码/weibo-blocker" && node --test test/core.paginate.test.js`
Expected: FAIL — `paginate is not a function`

- [ ] **Step 3: 在 `core.js` 追加接口层（在 shim 内、`api` 定义之前）**

```js
  // ── 接口层 ────────────────────────────────────────────────
  const ORIGIN = 'https://weibo.com';

  // 请求头以 docs/observations.md A.2/A.5 实测为准；下方为现站实测默认值（无 MWeibo-Pwa）
  const GET_HEADERS = {
    'X-Requested-With': 'XMLHttpRequest',
    'Accept': 'application/json, text/plain, */*',
  };

  async function weiboGet(path) {
    const res = await fetch(ORIGIN + path, { credentials: 'include', headers: GET_HEADERS });
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch (e) {
      warn('weiboGet 非JSON（HTML回退？）', path, 'first200:', text.slice(0, 200));
      throw new Error('接口返回非JSON，可能未登录或被限流');
    }
  }

  async function weiboPost(path, bodyObj) {
    const res = await fetch(ORIGIN + path, {
      method: 'POST', credentials: 'include',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-XSRF-TOKEN': getXsrfToken(),
        'X-Requested-With': 'XMLHttpRequest',
        'client-version': '3.0.0',
      },
      body: new URLSearchParams(bodyObj).toString(),
    });
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch (e) {
      warn('weiboPost 非JSON', path, 'first200:', text.slice(0, 200));
      throw new Error('拉黑接口返回非JSON，可能被限流或XSRF失效');
    }
  }

  // API_SPEC：全部字段照抄 docs/observations.md 实测结果（2026-07-19 实测，见 A.2/A.3）。
  // following：cursor query 参数已实测确认被服务端忽略（cursor=0 与 cursor=20 返回完全相同的第1页数据），
  // 真正生效的是 page 参数（page=1/2/3 各自返回不同用户）——因此 pageMode 定死为 'page'，不留 cursor 分支。
  const API_SPEC = {
    following: {
      url: (page, uid) => `/ajax/friendships/friends?uid=${uid}&count=20&page=${page}`,
      pageMode: 'page',
      initial: 1,
      list: (r) => (r && r.users) || [],           // 响应是扁平结构，实测 r.data 恒为 undefined
      uid: (u) => u.id,
      total: (r) => r && r.total_number,
      next: () => null,                             // page 模式不使用；cursor 字段虽存在于响应但服务端不认输入
    },
    postLikers: {
      // 实测确认：不是 attitude=heart，是 attitude_type=0 + attitude_enable=1（从前端 bundle 反查得到）
      url: (page, mid) => `/ajax/statuses/likeShow?id=${mid}&attitude_type=0&attitude_enable=1&count=20&page=${page}`,
      pageMode: 'page',
      initial: 1,
      list: (r) => (r && r.data) || [],             // 响应 { ok, data:[...], total_number }，data 直接是数组
      uid: (u) => u.user.id,                         // 每条记录的 uid 恒嵌在 .user 下
      total: (r) => r && r.total_number,
      next: () => null,
    },
    // commentLikers 已砍：/ajax/comments/attitudes、/ajax/comments/likeShow、/ajax/comments/like
    // 实测均 404，前端 bundle 亦无任何调用点，见 docs/observations.md A.4。
  };

  async function paginate(spec, opts = {}) {
    const { onProgress, shouldStop, max = Infinity } = opts;
    const doFetch = opts.fetchJson || weiboGet;
    const ids = [];
    const seen = new Set();
    let pointer = spec.initial;
    let total = null;
    let pages = 0;
    let endReason = 'exhausted';

    while (true) {
      if (shouldStop && shouldStop()) { endReason = 'stopped'; break; }
      const resp = await doFetch(spec.url(pointer, opts.arg));
      const users = spec.list(resp) || [];
      if (total == null) { const t = spec.total(resp); total = (t == null ? null : Number(t)); }
      if (users.length === 0) { endReason = 'exhausted'; break; }

      let addedThisPage = 0;
      for (const u of users) {
        const id = normalizeUid(spec.uid(u));
        if (id && !seen.has(id)) { seen.add(id); ids.push(id); addedThisPage++; }
        if (ids.length >= max) break;
      }
      pages++;
      if (onProgress) onProgress(ids.length, total);
      if (ids.length >= max) { endReason = 'max'; break; }

      // 推进 / 终止（cursor 语义以 A.2 实测为准）
      if (spec.pageMode === 'cursor') {
        const next = spec.next(resp);
        if (next == null || next === 0 || next === pointer) { endReason = 'exhausted'; break; }
        pointer = next;
      } else { // page
        if (addedThisPage === 0) { endReason = 'exhausted'; break; } // 无新增即到底，防原地打转
        pointer += 1;
      }
      await sleep(RATE.PAGE_MS);
    }

    const reachedWall = endReason === 'exhausted' && total != null && ids.length < total;
    if (reachedWall) log(`已达平台可翻上限 ${ids.length}，total 自报 ${total}`);
    return { ids, total, pages, endReason, reachedWall };
  }
```

并把 `api` 那行补上新导出：

```js
  const api = { RATE, LIMITS, sleep, getXsrfToken, normalizeUid, log, warn,
    weiboGet, weiboPost, API_SPEC, paginate };
```

- [ ] **Step 4: 跑测试确认通过**

Run: `cd "$HOME/Downloads/开发与代码/weibo-blocker" && node --test`
Expected: PASS — 全部（含 Task 1 的 5 个 + 本任务 6 个）

- [ ] **Step 5: 浏览器 live 验收（§3 核心，不改 UI 也能验）**

在目标博主主页 Console 执行（复用真实 `WB.paginate`，需先在该页加载插件；或临时粘贴 core.js 内容）：

```js
WB.paginate(WB.API_SPEC.following, { arg: String(window.$CONFIG.oid),
  onProgress: (n, t) => console.log('progress', n, '/', t) })
  .then(r => console.log('抓到', r.ids.length, 'endReason', r.endReason, 'wall', r.reachedWall));
```

Expected: 打印的 `抓到 N` **远大于 20**（接近 total 或平台上限）；进度日志多次推进；若命中墙则见 `已达平台可翻上限 X，total 自报 Y`。若仍停在 20 → 回 Task 2 复核 A.2 的 pageMode/字段名/终止条件，改 `API_SPEC` 后重验。

- [ ] **Step 6: 提交**

```bash
cd "$HOME/Downloads/开发与代码/weibo-blocker"
git add core.js test/core.paginate.test.js
git commit -m "fix: 通用 paginate 修复分页失效（§3），weiboGet/Post 统一封装且不吞 HTML 回退"
```

---

## Task 4: `uid.js` —— `extractMyUid`（新增）+ `extractTargetUid`（迁移不改逻辑）

**Files:**
- Create: `$HOME/Downloads/开发与代码/weibo-blocker/uid.js`
- Create: `$HOME/Downloads/开发与代码/weibo-blocker/test/uid.test.js`
- Modify: `$HOME/Downloads/开发与代码/weibo-blocker/manifest.json`（`js` 加 `uid.js`）

**Interfaces:**
- Consumes: `normalizeUid`（间接，测试里用）；`docs/observations.md` A.1（我的 UID 来源）。
- Produces:
  - `extractTargetUid(doc?, loc?) -> string|null`（逻辑 = 现 `extractUidFromPage`，仅参数化 `document`/`location` 以便测试）
  - `extractMyUid(win?, doc?) -> string|null`（新增，取登录用户 UID，主来源来自 A.1，多级兜底）

- [ ] **Step 1: 写失败测试**

```js
// test/uid.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { extractTargetUid, extractMyUid } = require('../uid.js');

function fakeDoc({ scripts = [], dataUid = null } = {}) {
  return {
    querySelectorAll: (sel) => sel.includes('script') ? scripts.map(t => ({ textContent: t, getAttribute: () => null })) : [],
    querySelector: (sel) => sel.includes('data-uid') && dataUid ? { dataset: { uid: dataUid } } : null,
  };
}

test('extractTargetUid 优先从 URL /u/<uid> 取（迁移逻辑不变）', () => {
  assert.strictEqual(extractTargetUid(fakeDoc(), { pathname: '/u/1234567890' }), '1234567890');
});

test('extractTargetUid 退回内联脚本 oid', () => {
  assert.strictEqual(extractTargetUid(fakeDoc({ scripts: ['var x={"oid":"7778889990"}'] }), { pathname: '/n/somebody' }), '7778889990');
});

test('extractMyUid 主来源 $CONFIG.uid，且不等于目标 oid', () => {
  const win = { $CONFIG: { uid: '111', oid: '999' } };
  assert.strictEqual(extractMyUid(win, fakeDoc()), '111');
});

test('extractMyUid 主来源缺失时兜底 DOM，仍不误取 oid', () => {
  const win = { $CONFIG: { oid: '999' } };  // 只有 oid（目标），没有 uid
  const doc = { querySelector: (s) => s.includes('/u/') ? { getAttribute: () => '/u/222' } : null };
  assert.strictEqual(extractMyUid(win, doc), '222');
});

test('extractMyUid 全失败返回 null', () => {
  assert.strictEqual(extractMyUid({}, { querySelector: () => null }), null);
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd "$HOME/Downloads/开发与代码/weibo-blocker" && node --test test/uid.test.js`
Expected: FAIL — `Cannot find module '../uid.js'`

- [ ] **Step 3: 写 `uid.js`**

> `extractTargetUid` 逐行照搬现 `content.js:16-43` 的 `extractUidFromPage`，仅把 `document`/`location` 变成入参（默认取全局），逻辑一字不改（Global Constraints：目标 UID 逻辑不动）。`extractMyUid` 的主来源填 A.1 实测结果（下方以 `$CONFIG.uid` 为示例）。

```js
'use strict';
(function (root) {
  function extractTargetUid(doc, loc) {
    doc = doc || (typeof document !== 'undefined' ? document : null);
    loc = loc || (typeof location !== 'undefined' ? location : { pathname: '' });

    const urlMatch = loc.pathname.match(/\/u\/(\d{7,12})/);
    if (urlMatch) return urlMatch[1];

    try {
      const cfg = (typeof window !== 'undefined' ? window.$CONFIG : null);
      if (cfg && cfg.oid && /^\d{7,12}$/.test(String(cfg.oid))) return String(cfg.oid);
      if (cfg && cfg.page_id) {
        const stripped = String(cfg.page_id).replace(/^\d{6}/, '');
        if (/^\d{7,12}$/.test(stripped)) return stripped;
      }
    } catch (e) {}

    if (doc) {
      for (const s of doc.querySelectorAll('script:not([src])')) {
        const m = s.textContent.match(/"oid":"?(\d{7,12})"?/);
        if (m) return m[1];
      }
      const node = doc.querySelector('[data-uid]');
      if (node) return node.dataset.uid;
    }
    return null;
  }

  // 我的 UID（登录用户）——主来源以 docs/observations.md A.1 实测为准
  function extractMyUid(win, doc) {
    win = win || (typeof window !== 'undefined' ? window : {});
    doc = doc || (typeof document !== 'undefined' ? document : null);

    // 1. 主来源：$CONFIG.uid（A.1 实测；注意 oid 是目标博主，不能用）
    try {
      const cfg = win.$CONFIG;
      if (cfg && cfg.uid && /^\d{7,12}$/.test(String(cfg.uid))) return String(cfg.uid);
    } catch (e) {}

    // 2. 兜底：右上角"我的主页"链接 /u/<uid>
    if (doc) {
      const a = doc.querySelector('a[href*="/u/"]');
      if (a) {
        const m = (a.getAttribute('href') || '').match(/\/u\/(\d{7,12})/);
        if (m) return m[1];
      }
    }
    return null;
  }

  const api = { extractTargetUid, extractMyUid };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else Object.assign(root, api);
})(typeof window !== 'undefined' ? (window.WB = window.WB || {}) : {});
```

- [ ] **Step 4: 跑测试确认通过**

Run: `cd "$HOME/Downloads/开发与代码/weibo-blocker" && node --test test/uid.test.js`
Expected: PASS — 5 tests

- [ ] **Step 5: manifest 登记 `uid.js`**

`js` 数组改为：`["core.js", "uid.js", "content.js"]`

- [ ] **Step 6: 浏览器 live 校验 `extractMyUid`**

登录态下任意页 Console：`WB.extractMyUid()` 应返回**我的** uid（≠ 当前主页博主 oid）。若返回 null 或返回了 oid → 回 A.1 修正主来源，改 `uid.js` 第 1 来源。

- [ ] **Step 7: 提交**

```bash
cd "$HOME/Downloads/开发与代码/weibo-blocker"
git add uid.js test/uid.test.js manifest.json
git commit -m "feat: uid 模块——新增 extractMyUid（登录用户），迁移 extractTargetUid 不改逻辑"
```

---

## Task 5: `whitelist.js` —— `buildMyWhitelist`（共享白名单模块）

**Files:**
- Create: `$HOME/Downloads/开发与代码/weibo-blocker/whitelist.js`
- Create: `$HOME/Downloads/开发与代码/weibo-blocker/test/whitelist.test.js`
- Modify: `$HOME/Downloads/开发与代码/weibo-blocker/manifest.json`

**Interfaces:**
- Consumes: `normalizeUid`（Task 1）、`paginate` + `API_SPEC.following`（Task 3）、`extractMyUid`（Task 4）。
- Produces:
  - `buildMyWhitelist({ myUid, paginate, spec, onProgress }) -> Promise<Set<string>>`
    - 拉"我的关注"→ 归一化 Set；**无论如何都把 `myUid` 加入**；`myUid` 缺失时不静默放空（抛错，防止"白名单为空 = 谁都不跳过"的误伤）。

- [ ] **Step 1: 写失败测试**

```js
// test/whitelist.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { buildMyWhitelist } = require('../whitelist.js');

// 假 paginate：返回混了 number/string 的关注列表
const fakePaginate = async () => ({ ids: ['100', '200', '300'].map(String), total: 3, endReason: 'exhausted' });

test('白名单含我的全部关注（归一化字符串）', async () => {
  const wl = await buildMyWhitelist({ myUid: '999', paginate: fakePaginate, spec: {} });
  assert.ok(wl.has('100') && wl.has('200') && wl.has('300'));
});

test('白名单强制包含我自己（绝不拉黑自己）', async () => {
  const wl = await buildMyWhitelist({ myUid: '999', paginate: fakePaginate, spec: {} });
  assert.ok(wl.has('999'));
});

test('myUid 缺失时抛错，不返回空集合（防误伤）', async () => {
  await assert.rejects(() => buildMyWhitelist({ myUid: null, paginate: fakePaginate, spec: {} }), /myUid/);
});

test('number 型关注 id 也能被 string 型待查命中', async () => {
  const numPaginate = async () => ({ ids: [12345].map(String), total: 1, endReason: 'exhausted' });
  const wl = await buildMyWhitelist({ myUid: '999', paginate: numPaginate, spec: {} });
  assert.ok(wl.has('12345'));       // 待查方 normalizeUid(12345) === '12345'
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd "$HOME/Downloads/开发与代码/weibo-blocker" && node --test test/whitelist.test.js`
Expected: FAIL — `Cannot find module '../whitelist.js'`

- [ ] **Step 3: 写 `whitelist.js`**

```js
'use strict';
(function (root) {
  const N = (typeof module !== 'undefined' && module.exports)
    ? require('./core.js').normalizeUid
    : (root.normalizeUid);

  // 依赖注入：paginate/spec 由调用方传入（浏览器传 WB.paginate/WB.API_SPEC.following）
  async function buildMyWhitelist({ myUid, paginate, spec, onProgress }) {
    const self = N(myUid);
    if (!self) throw new Error('无法获取我的 UID（myUid 为空），拒绝构建空白名单以防误伤');
    const { ids } = await paginate(spec, { arg: self, onProgress });
    const set = new Set(ids.map(N));
    set.add(self);   // 防御性：绝不拉黑自己
    return set;
  }

  const api = { buildMyWhitelist };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else Object.assign(root, api);
})(typeof window !== 'undefined' ? (window.WB = window.WB || {}) : {});
```

> 注：浏览器里 `normalizeUid` 已由 `core.js` 挂在 `window.WB`，`root.normalizeUid` 可取到；Node 里走 `require('./core.js')`。这是本项目唯一需要跨模块取 util 的地方，用条件 require 处理。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd "$HOME/Downloads/开发与代码/weibo-blocker" && node --test test/whitelist.test.js`
Expected: PASS — 4 tests

- [ ] **Step 5: manifest 登记 `whitelist.js`**

`js`: `["core.js", "uid.js", "whitelist.js", "content.js"]`

- [ ] **Step 6: 提交**

```bash
cd "$HOME/Downloads/开发与代码/weibo-blocker"
git add whitelist.js test/whitelist.test.js manifest.json
git commit -m "feat: 共享白名单模块 buildMyWhitelist（§4/§5 共用，强制含自己，防空集合误伤）"
```

---

## Task 6: `blocker.js` —— `blockUid` + `blockWithWhitelist`（跳过/中断/分计/失败收集）

> **风险提示（来自 `docs/observations.md` A.5）**：用户决定跳过 A.5 的真实拉黑采样，`blockUid` 对 `already`/`ratelimited` 的识别只能靠基于消息文本的启发式正则，**未经真实样本验证**。为兜底"正则猜不中导致风控没被识别、继续按固定间隔硬打"的风险，本任务加一道**连续失败计数退避**：不管是否被正则识别为 `ratelimited`，只要连续 `fail`（非白名单跳过）达到 `CONSECUTIVE_FAIL_ABORT` 次，一律视同命中风控退避停机。这不是新功能，是对"判据本身可能不准"这个已知风险的直接兜底。

**Files:**
- Create: `$HOME/Downloads/开发与代码/weibo-blocker/blocker.js`
- Create: `$HOME/Downloads/开发与代码/weibo-blocker/test/blocker.test.js`
- Modify: `$HOME/Downloads/开发与代码/weibo-blocker/manifest.json`

**Interfaces:**
- Consumes: `normalizeUid`、`weiboPost`、`sleep`、`RATE`（Task 1/3）；`docs/observations.md` A.5（成功/已屏蔽/风控响应判据——本次未实测采样，沿用启发式）。
- Produces:
  - `blockUid(uid, { weiboPost }) -> Promise<'ok'|'already'|'ratelimited'|'fail'>`（判据来自 A.5，未经真实样本验证）
  - `blockWithWhitelist(ids, whitelist, opts) -> Promise<{ success, skipped, fail, failedIds, aborted }>`
    - `opts = { blockOne(uid)->status, whitelist, shouldStop()->bool, onProgress(done,total,s,skip,f), sleep, blockMs, consecutiveFailAbort }`
    - 命中白名单 → 计 `skipped`，日志"跳过（已关注）"；`already` 计入 `success`；`ratelimited` → 立即 `aborted=true` 退避停机；`fail` 收集进 `failedIds` 且计入**连续失败计数**（遇到 `ok`/`already` 清零）；连续失败达到 `consecutiveFailAbort`（默认常量 `CONSECUTIVE_FAIL_ABORT = 3`）→ 同样 `aborted=true` 退避停机。

- [ ] **Step 1: 写失败测试**

```js
// test/blocker.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { blockWithWhitelist } = require('../blocker.js');

const noSleep = async () => {};

test('命中白名单的跳过，不调用拉黑', async () => {
  const called = [];
  const wl = new Set(['200', '999']);
  const r = await blockWithWhitelist(['100', '200', '300'], wl, {
    blockOne: async (u) => { called.push(u); return 'ok'; }, sleep: noSleep, blockMs: 0,
  });
  assert.deepStrictEqual(called.sort(), ['100', '300']);
  assert.strictEqual(r.skipped, 1);
  assert.strictEqual(r.success, 2);
});

test('自己（在白名单里）绝不被拉黑', async () => {
  const called = [];
  const wl = new Set(['999']);
  await blockWithWhitelist(['999'], wl, { blockOne: async (u) => { called.push(u); return 'ok'; }, sleep: noSleep, blockMs: 0 });
  assert.strictEqual(called.length, 0);
});

test('already 计入 success，不算失败', async () => {
  const r = await blockWithWhitelist(['1', '2'], new Set(), {
    blockOne: async () => 'already', sleep: noSleep, blockMs: 0,
  });
  assert.strictEqual(r.success, 2);
  assert.strictEqual(r.fail, 0);
});

test('fail 被收集进 failedIds', async () => {
  const r = await blockWithWhitelist(['1', '2', '3'], new Set(), {
    blockOne: async (u) => (u === '2' ? 'fail' : 'ok'), sleep: noSleep, blockMs: 0,
  });
  assert.deepStrictEqual(r.failedIds, ['2']);
  assert.strictEqual(r.fail, 1);
});

test('ratelimited 立即退避停机 aborted=true，剩余不再打', async () => {
  let calls = 0;
  const r = await blockWithWhitelist(['1', '2', '3'], new Set(), {
    blockOne: async () => { calls++; return 'ratelimited'; }, sleep: noSleep, blockMs: 0,
  });
  assert.strictEqual(r.aborted, true);
  assert.strictEqual(calls, 1);   // 命中风控即停，不继续轰
});

test('连续失败达到阈值即退避，即便从未被识别为 ratelimited（兜底 A.5 判据不准的风险）', async () => {
  let calls = 0;
  const r = await blockWithWhitelist(['1', '2', '3', '4', '5'], new Set(), {
    blockOne: async () => { calls++; return 'fail'; }, sleep: noSleep, blockMs: 0, consecutiveFailAbort: 3,
  });
  assert.strictEqual(r.aborted, true);
  assert.strictEqual(calls, 3);   // 连续3次fail后停，不打满5个
  assert.strictEqual(r.fail, 3);
});

test('连续失败计数遇到 ok/already 会清零，不会跨越成功中断累加', async () => {
  let calls = 0;
  const sequence = ['fail', 'fail', 'ok', 'fail', 'fail', 'fail'];
  const r = await blockWithWhitelist(['1', '2', '3', '4', '5', '6'], new Set(), {
    blockOne: async () => sequence[calls++], sleep: noSleep, blockMs: 0, consecutiveFailAbort: 3,
  });
  assert.strictEqual(r.aborted, true);
  assert.strictEqual(calls, 6);   // 前2次fail被第3次ok清零，后3次fail才触发退避，共打了6次
});

test('shouldStop 中途中断，已拉黑的不回滚', async () => {
  let n = 0;
  const r = await blockWithWhitelist(['1', '2', '3', '4'], new Set(), {
    blockOne: async () => 'ok', shouldStop: () => (++n > 2), sleep: noSleep, blockMs: 0,
  });
  assert.ok(r.success <= 2);
  assert.strictEqual(r.aborted, true);
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd "$HOME/Downloads/开发与代码/weibo-blocker" && node --test test/blocker.test.js`
Expected: FAIL — `Cannot find module '../blocker.js'`

- [ ] **Step 3: 写 `blocker.js`**

> `blockUid` 的响应判据（`ok`/`already`/`ratelimited`）**以 A.5 实测样本为准**，下方为基于现有 `data.ok===1` + 常见风控形态的填法；A.5 若给出不同的 already/风控标志，改这三处判定。

```js
'use strict';
(function (root) {
  const core = (typeof module !== 'undefined' && module.exports) ? require('./core.js') : root;
  const N = core.normalizeUid;

  // 单个拉黑：返回 'ok' | 'already' | 'ratelimited' | 'fail'（判据来自 docs/observations.md A.5）
  async function blockUid(uid, deps = {}) {
    const post = deps.weiboPost || core.weiboPost;
    let data;
    try {
      data = await post('/ajax/statuses/filterUser', { uid: N(uid), status: '1', interact: '1', follow: '1' });
    } catch (e) {
      // weiboPost 对 HTML 回退会抛错；HTML 回退常见于风控/未登录
      return 'ratelimited';
    }
    if (data && data.ok === 1) return 'ok';
    // A.5 实测：已屏蔽 / 风控 的具体标志填这里
    const msg = String((data && (data.msg || data.error)) || '');
    if (/已|already|重复/i.test(msg)) return 'already';
    if (/频繁|限制|验证|risk|abnormal/i.test(msg)) return 'ratelimited';
    return 'fail';
  }

  // 兜底常量：A.5 未实测采样，ratelimited 正则可能识别不出真实风控——连续失败达到这个次数
  // 也一律视同风控退避，避免"判据不准+固定间隔硬打"的组合风险。
  const CONSECUTIVE_FAIL_ABORT = 3;

  async function blockWithWhitelist(ids, whitelist, opts = {}) {
    const blockOne = opts.blockOne || ((u) => blockUid(u, opts));
    const shouldStop = opts.shouldStop || (() => false);
    const onProgress = opts.onProgress || (() => {});
    const sleep = opts.sleep || core.sleep;
    const blockMs = opts.blockMs != null ? opts.blockMs : core.RATE.BLOCK_MS;
    const consecutiveFailAbort = opts.consecutiveFailAbort != null ? opts.consecutiveFailAbort : CONSECUTIVE_FAIL_ABORT;
    const wl = whitelist || new Set();

    let success = 0, skipped = 0, fail = 0, aborted = false, consecutiveFail = 0;
    const failedIds = [];
    const total = ids.length;

    for (let i = 0; i < total; i++) {
      if (shouldStop()) { aborted = true; break; }
      const id = N(ids[i]);
      if (wl.has(id)) {
        skipped++;
        (core.log || console.log)('跳过（已关注）：', id);
        onProgress(i + 1, total, success, skipped, fail);
        continue;
      }
      const status = await blockOne(id);
      if (status === 'ok' || status === 'already') { success++; consecutiveFail = 0; }
      else if (status === 'ratelimited') { aborted = true; (core.warn || console.warn)('命中风控，退避停机于', id); onProgress(i + 1, total, success, skipped, fail); break; }
      else {
        fail++; failedIds.push(id); consecutiveFail++;
        if (consecutiveFail >= consecutiveFailAbort) {
          aborted = true;
          (core.warn || console.warn)(`连续失败达到${consecutiveFailAbort}次，判据可能未识别出风控，主动退避停机于`, id);
          onProgress(i + 1, total, success, skipped, fail);
          break;
        }
      }
      onProgress(i + 1, total, success, skipped, fail);
      if (i < total - 1) await sleep(blockMs);
    }
    return { success, skipped, fail, failedIds, aborted };
  }

  const api = { blockUid, blockWithWhitelist };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else Object.assign(root, api);
})(typeof window !== 'undefined' ? (window.WB = window.WB || {}) : {});
```

- [ ] **Step 4: 跑测试确认通过**

Run: `cd "$HOME/Downloads/开发与代码/weibo-blocker" && node --test test/blocker.test.js`
Expected: PASS — 8 tests

- [ ] **Step 5: manifest 登记 `blocker.js`**

`js`: `["core.js", "uid.js", "whitelist.js", "blocker.js", "content.js"]`

- [ ] **Step 6: 提交**

```bash
cd "$HOME/Downloads/开发与代码/weibo-blocker"
git add blocker.js test/blocker.test.js manifest.json
git commit -m "feat: blocker 模块——白名单过滤/中断/成功失败跳过分计/失败收集/风控退避"
```

---

## Task 7: `ui.js` 浮窗改造 + `content.js` 引导器（§2 删粉丝 + §4 接白名单）

> 把现有浮窗逻辑从 `content.js` 迁到 `ui.js`，**移除粉丝按钮**，"屏蔽 TA 的所有关注"接入 `extractMyUid → buildMyWhitelist → paginate(target) → blockWithWhitelist`。`content.js` 瘦身为引导器。

**Files:**
- Create: `$HOME/Downloads/开发与代码/weibo-blocker/ui.js`（先放浮窗；Task 9 再加点赞按钮注入）
- Modify: `$HOME/Downloads/开发与代码/weibo-blocker/content.js`（删浮窗代码，只留 SPA 路由 + 调 `WB.mountPanel()`）
- Modify: `$HOME/Downloads/开发与代码/weibo-blocker/manifest.json`

**Interfaces:**
- Consumes: `extractTargetUid`/`extractMyUid`（Task 4）、`buildMyWhitelist`（Task 5）、`paginate`+`API_SPEC.following`（Task 3）、`blockWithWhitelist`（Task 6）、`LIMITS`（Task 1）。
- Produces:
  - `WB.mountPanel()`：在个人主页注入浮窗（幂等，已存在则跳过）
  - `WB.isProfilePage()`：判定当前是否个人主页（迁移现逻辑）

- [ ] **Step 1: 写 `ui.js`（浮窗；关注拉黑接白名单，删粉丝）**

> 面板样式/拖拽照搬现 `content.js:140-314`；关键变化：**只有一个"关注"按钮**，`runBlock` 走白名单流程，状态区分"成功/跳过/失败"，加中断按钮，>200 告警。

```js
'use strict';
(function (root) {
  const WB = root;

  function makeButtonStyle(bg) {
    return ['background:' + bg, 'color:#fff', 'border:none', 'border-radius:6px',
      'padding:9px 0', 'width:100%', 'cursor:pointer', 'font-size:13px', 'font-weight:600',
      'display:block', 'margin-bottom:8px'].join(';');
  }

  const SKIP_PATHS = /^\/(hot|search|discover|notifications|messages|setting)/;
  function isProfilePage() {
    const p = location.pathname;
    if (p === '/') return false;
    if (SKIP_PATHS.test(p)) return false;
    return true;
  }

  function mountPanel() {
    if (!isProfilePage()) return;
    if (document.getElementById('wb-blocker-panel')) return;

    const panel = document.createElement('div');
    panel.id = 'wb-blocker-panel';
    panel.style.cssText = ['position:fixed', 'top:80px', 'right:20px', 'z-index:99999', 'width:220px',
      'background:#fff', 'border:1px solid #ddd', 'border-radius:10px', 'box-shadow:0 4px 20px rgba(0,0,0,.15)',
      'font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif',
      'font-size:13px', 'color:#333', 'user-select:none'].join(';');

    const header = document.createElement('div');
    header.style.cssText = ['display:flex', 'justify-content:space-between', 'align-items:center',
      'padding:10px 12px', 'background:#f7f7f7', 'border-bottom:1px solid #eee', 'border-radius:10px 10px 0 0',
      'cursor:move', 'font-weight:600', 'font-size:14px'].join(';');
    header.innerHTML = '<span>🚫 批量屏蔽</span>';
    const closeBtn = document.createElement('button');
    closeBtn.textContent = '✕';
    closeBtn.style.cssText = 'border:none;background:none;cursor:pointer;font-size:15px;color:#888;padding:0;line-height:1;';
    closeBtn.addEventListener('click', () => panel.remove());
    header.appendChild(closeBtn);

    const bodyEl = document.createElement('div');
    bodyEl.style.cssText = 'padding:12px;';

    const btnFollow = document.createElement('button');
    btnFollow.textContent = '屏蔽 TA 的所有关注';
    btnFollow.style.cssText = makeButtonStyle('#ff8140');

    const btnStop = document.createElement('button');
    btnStop.textContent = '中断';
    btnStop.style.cssText = makeButtonStyle('#888');
    btnStop.style.display = 'none';

    const status = document.createElement('div');
    status.style.cssText = 'margin-top:10px;font-size:12px;color:#888;min-height:18px;word-break:break-all;';
    const progressWrap = document.createElement('div');
    progressWrap.style.cssText = 'margin-top:8px;height:4px;background:#eee;border-radius:2px;overflow:hidden;display:none;';
    const progressBar = document.createElement('div');
    progressBar.style.cssText = 'height:100%;width:0%;background:#e6162d;transition:width .2s;';
    progressWrap.appendChild(progressBar);

    bodyEl.append(btnFollow, btnStop, status, progressWrap);
    panel.append(header, bodyEl);

    let stopFlag = false;
    function setRunning(running) {
      btnFollow.disabled = running;
      btnFollow.style.opacity = running ? '0.5' : '1';
      btnFollow.style.cursor = running ? 'not-allowed' : 'pointer';
      btnStop.style.display = running ? 'block' : 'none';
    }
    btnStop.addEventListener('click', () => { stopFlag = true; status.textContent = '正在中断…'; });

    btnFollow.addEventListener('click', async () => {
      stopFlag = false;
      const targetUid = WB.extractTargetUid();
      const myUid = WB.extractMyUid();
      if (!targetUid) { status.textContent = '❌ 无法获取目标 UID，请刷新'; return; }
      if (!myUid) { status.textContent = '❌ 无法获取我的 UID，白名单不可用，已中止（防误伤）'; return; }

      setRunning(true);
      progressWrap.style.display = 'block';
      progressBar.style.width = '0%';
      try {
        status.textContent = '构建白名单（拉取我的关注）…';
        const whitelist = await WB.buildMyWhitelist({
          myUid, paginate: WB.paginate, spec: WB.API_SPEC.following,
          onProgress: (n) => { status.textContent = `白名单：已拉我的关注 ${n} 人`; },
        });

        status.textContent = '抓取 TA 的关注列表…';
        const { ids } = await WB.paginate(WB.API_SPEC.following, {
          arg: targetUid, shouldStop: () => stopFlag,
          onProgress: (n, t) => { status.textContent = `抓取 TA 的关注… ${n}/${t ?? '?'}`; },
        });

        const toBlock = ids.filter((id) => !whitelist.has(id));
        if (toBlock.length > WB.LIMITS.BLOCK_WARN_THRESHOLD) {
          if (!confirm(`将拉黑约 ${toBlock.length} 人（已排除你已关注的 ${ids.length - toBlock.length} 人）。数量较大，建议分批。继续？`)) {
            status.textContent = '已取消'; setRunning(false); return;
          }
        }

        status.textContent = `开始拉黑 ${toBlock.length} 人（已跳过白名单 ${ids.length - toBlock.length}）…`;
        const r = await WB.blockWithWhitelist(ids, whitelist, {
          shouldStop: () => stopFlag,
          onProgress: (done, tot, s, skip, f) => {
            progressBar.style.width = `${(done / tot) * 100}%`;
            status.textContent = `进行中 ${done}/${tot}｜成功 ${s} 跳过 ${skip} 失败 ${f}`;
          },
        });
        progressBar.style.width = '100%';
        status.textContent = `✅ 完成：成功 ${r.success}，跳过（已关注）${r.skipped}，失败 ${r.fail}` +
          (r.aborted ? '（已中断/风控退避）' : '');
      } catch (err) {
        status.textContent = `❌ ${err.message}`;
      } finally {
        setRunning(false);
      }
    });

    // 拖拽（照搬现逻辑）
    let dragging = false, sx, sy, sl, st;
    header.addEventListener('mousedown', (e) => {
      if (e.target === closeBtn) return;
      dragging = true; sx = e.clientX; sy = e.clientY;
      const rect = panel.getBoundingClientRect(); sl = rect.left; st = rect.top; e.preventDefault();
    });
    document.addEventListener('mousemove', (e) => {
      if (!dragging) return;
      panel.style.left = `${sl + e.clientX - sx}px`; panel.style.top = `${st + e.clientY - sy}px`; panel.style.right = 'auto';
    });
    document.addEventListener('mouseup', () => { dragging = false; });

    document.body.appendChild(panel);
  }

  const api = { mountPanel, isProfilePage };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else Object.assign(root, api);
})(typeof window !== 'undefined' ? (window.WB = window.WB || {}) : {});
```

- [ ] **Step 2: 改写 `content.js` 为引导器（删除所有浮窗/抓取/拉黑函数，只留路由）**

```js
'use strict';
// 薄引导器：所有逻辑在 WB.* 模块里（core/uid/whitelist/blocker/ui）。
(function () {
  function injectPanel() {
    if (!WB.isProfilePage()) return;
    if (document.getElementById('wb-blocker-panel')) return;
    // 等 UID 出现再挂（最多 5s）
    let timer;
    const obs = new MutationObserver(() => {
      if (WB.extractTargetUid()) {
        obs.disconnect(); clearTimeout(timer); WB.mountPanel();
      }
    });
    obs.observe(document.body, { childList: true, subtree: true });
    timer = setTimeout(() => { obs.disconnect(); if (WB.extractTargetUid()) WB.mountPanel(); }, 5000);
    if (WB.extractTargetUid()) { obs.disconnect(); clearTimeout(timer); WB.mountPanel(); }
  }

  function onRouteChange() {
    const p = document.getElementById('wb-blocker-panel');
    if (p) p.remove();
    setTimeout(injectPanel, 1000);
  }

  const _push = history.pushState.bind(history);
  const _replace = history.replaceState.bind(history);
  history.pushState = function (...a) { _push(...a); onRouteChange(); };
  history.replaceState = function (...a) { _replace(...a); onRouteChange(); };
  window.addEventListener('popstate', onRouteChange);

  injectPanel();
})();
```

- [ ] **Step 3: manifest 登记 `ui.js`（在 content.js 前）**

`js`: `["core.js", "uid.js", "whitelist.js", "blocker.js", "ui.js", "content.js"]`

- [ ] **Step 4: 跑现有单测确认未回归**

Run: `cd "$HOME/Downloads/开发与代码/weibo-blocker" && node --test`
Expected: PASS — 全部既有测试仍通过（本任务改的是浏览器 UI，无新单测）

- [ ] **Step 5: 浏览器手动验收（§2 + §4 + §3 集成）**

在 Chrome `chrome://extensions` 重新加载插件；打开一个**关注数 > 100 且与你有共同关注**的博主主页：
- **§2**：浮窗**只有"屏蔽 TA 的所有关注"一个按钮**，无粉丝按钮。
- **§3**：点击后"抓取 TA 的关注"计数**远超 20**、持续推进。
- **§4**：状态区最终显示"成功 N，跳过（已关注）M，失败 F"，且 M ≥ 你与该博主的共同关注数；Console 有"跳过（已关注）：<uid>"日志；你自己不被拉黑。
- 中断按钮可随时停；>200 时弹确认框。

> 若验收失败，按 systematic-debugging 定位是 §3（抓取停在 20 → 回 Task 3/A.2）还是 §4（白名单未命中 → 检查 `extractMyUid`/归一化）。

- [ ] **Step 6: 提交**

```bash
cd "$HOME/Downloads/开发与代码/weibo-blocker"
git add ui.js content.js manifest.json
git commit -m "feat: 浮窗改造——移除拉黑粉丝(§2)，关注拉黑接入白名单(§4)，content.js 瘦身为引导器"
```

---

## Task 8: `likers.js` —— 抓帖子点赞者 + mid 的 DOM 提取（§5 数据层）

> **范围变更**：评论点赞者子功能已砍（见计划顶部说明 + `docs/observations.md` A.4：`/ajax/comments/attitudes`/`likeShow`/`like` 三个变体名均 404，前端 bundle 无引用）。本任务只做帖子点赞者。
>
> mid 的 DOM 提取路径也已实测更新：当前 weibo.com 桌面版前端（Vue/Vite 重写版，bundle `index-B5WoL3JW.js`）**没有** `[mid]` 属性，真实来源是卡片内的永久链接 `<a href="https://weibo.com/{uid}/{mblogid}">`（`mblogid` 是 base62 短码）。但 `likeShow` 接口要求的 `id` 参数必须是**数字型长整数** mid，不是这个 base62 短码——需要额外一次 `/ajax/statuses/mymblog?uid={uid}&page=1&feature=0` 调用，在返回列表里按 `mblogid` 匹配找到对应的数字 `id` 字段。这个"base62短码→数字mid"的转换逻辑必须封在 `likers.js` 里，不能假设 DOM 上能直接拿到数字 mid。

**Files:**
- Create: `$HOME/Downloads/开发与代码/weibo-blocker/likers.js`
- Create: `$HOME/Downloads/开发与代码/weibo-blocker/test/likers.test.js`
- Modify: `$HOME/Downloads/开发与代码/weibo-blocker/manifest.json`

**Interfaces:**
- Consumes: `paginate` + `API_SPEC.postLikers`（Task 3）、`weiboGet`（Task 3）、`LIMITS.LIKERS_DEFAULT_MAX`（Task 1）。
- Produces:
  - `extractMblogidFromPost(node) -> string|null`（从卡片内永久链接 `<a href>` 提取 base62 短码，DOM 路径见下）
  - `resolveNumericMid(uid, mblogid, opts) -> Promise<string|null>`（调 `mymblog` 接口，按 `mblogid` 匹配拿数字 `id`；找不到返回 null，不抛错）
  - `fetchPostLikers(numericMid, opts) -> Promise<{ids,total,endReason,reachedWall}>`（默认 `max=LIKERS_DEFAULT_MAX`；`numericMid` 必须已经是数字型字符串，调用方负责先过一遍 `resolveNumericMid`）

- [ ] **Step 1: 写失败测试**

```js
// test/likers.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { fetchPostLikers, extractMblogidFromPost, resolveNumericMid } = require('../likers.js');

test('extractMblogidFromPost 从永久链接 href 提取 base62 短码', () => {
  const node = {
    querySelectorAll: () => [
      { getAttribute: () => '//weibo.com/u/8100000005' },
      { getAttribute: () => 'https://weibo.com/8100000005/Qrs1DefGh' },
    ],
  };
  assert.strictEqual(extractMblogidFromPost(node), 'Qrs1DefGh');
});

test('extractMblogidFromPost 找不到永久链接时返回 null（不抛错）', () => {
  const node = { querySelectorAll: () => [{ getAttribute: () => '//weibo.com/u/8100000005' }] };
  assert.strictEqual(extractMblogidFromPost(node), null);
});

test('resolveNumericMid 按 mblogid 匹配返回数字 id', async () => {
  const fakeGet = async () => ({
    data: { list: [
      { id: 1111111111111111, mblogid: 'AAAAAAAAA' },
      { id: 4900000000000002, mblogid: 'Qrs1DefGh' },
    ] },
  });
  const mid = await resolveNumericMid('8100000005', 'Qrs1DefGh', { weiboGet: fakeGet });
  assert.strictEqual(mid, '4900000000000002');
});

test('resolveNumericMid 匹配不到时返回 null（不抛错）', async () => {
  const fakeGet = async () => ({ data: { list: [{ id: 1, mblogid: 'other' }] } });
  const mid = await resolveNumericMid('8100000005', 'Qrs1DefGh', { weiboGet: fakeGet });
  assert.strictEqual(mid, null);
});

test('fetchPostLikers 默认套用 LIKERS_DEFAULT_MAX 上限', async () => {
  const fakePaginate = async (spec, opts) => { assert.strictEqual(opts.max, 500); return { ids: [], total: 0, endReason: 'max' }; };
  await fetchPostLikers('4900000000000002', { paginate: fakePaginate, spec: {} });
});

test('fetchPostLikers 透传 shouldStop 与自定义 max', async () => {
  let seen;
  const fakePaginate = async (spec, opts) => { seen = opts; return { ids: ['1'], total: 1, endReason: 'exhausted' }; };
  await fetchPostLikers('4900000000000002', { paginate: fakePaginate, spec: {}, max: 50, shouldStop: () => true });
  assert.strictEqual(seen.max, 50);
  assert.strictEqual(typeof seen.shouldStop, 'function');
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd "$HOME/Downloads/开发与代码/weibo-blocker" && node --test test/likers.test.js`
Expected: FAIL — `Cannot find module '../likers.js'`

- [ ] **Step 3: 写 `likers.js`**

```js
'use strict';
(function (root) {
  const core = (typeof module !== 'undefined' && module.exports) ? require('./core.js') : root;

  // 卡片内永久链接形如 https://weibo.com/{uid}/{mblogid}（区别于 /u/{uid} 这种主页链接）
  const PERMALINK_RE = /weibo\.com\/\d{7,12}\/([A-Za-z0-9]{6,})/;

  function extractMblogidFromPost(node) {
    if (!node || !node.querySelectorAll) return null;
    const links = node.querySelectorAll('a');
    for (const a of links) {
      const href = (a.getAttribute && a.getAttribute('href')) || '';
      const m = href.match(PERMALINK_RE);
      if (m) return m[1];
    }
    return null;
  }

  // base62短码 -> 数字mid：mymblog 接口返回的每条微博同时带 mblogid 与数字 id，按 mblogid 匹配
  async function resolveNumericMid(uid, mblogid, opts = {}) {
    const get = opts.weiboGet || core.weiboGet;
    const resp = await get(`/ajax/statuses/mymblog?uid=${uid}&page=1&feature=0`);
    const list = (resp && resp.data && resp.data.list) || [];
    const hit = list.find((s) => s.mblogid === mblogid);
    return hit ? String(hit.id) : null;
  }

  async function fetchPostLikers(numericMid, opts = {}) {
    const paginate = opts.paginate || core.paginate;
    const spec = opts.spec || core.API_SPEC.postLikers;
    return paginate(spec, {
      arg: numericMid, max: opts.max != null ? opts.max : core.LIMITS.LIKERS_DEFAULT_MAX,
      shouldStop: opts.shouldStop, onProgress: opts.onProgress,
    });
  }

  const api = { fetchPostLikers, extractMblogidFromPost, resolveNumericMid };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else Object.assign(root, api);
})(typeof window !== 'undefined' ? (window.WB = window.WB || {}) : {});
```

- [ ] **Step 4: 跑测试确认通过**

Run: `cd "$HOME/Downloads/开发与代码/weibo-blocker" && node --test test/likers.test.js`
Expected: PASS — 6 tests

- [ ] **Step 5: manifest 登记 `likers.js`（在 ui.js 前）**

`js`: `["core.js", "uid.js", "whitelist.js", "blocker.js", "likers.js", "ui.js", "content.js"]`

- [ ] **Step 6: 浏览器 live 校验提取与抓取**

在某条微博的 feed 页 Console：手动取一条微博卡片根节点，验证 `WB.extractMblogidFromPost(node)` 返回 base62 短码；再用 `WB.resolveNumericMid(uid, mblogid).then(id => WB.fetchPostLikers(id).then(r=>console.log(r.ids.length, r.total, r.reachedWall)))` 确认能抓到点赞者且**能翻过第 1 页**（也会遇到 §3 同款的约 200 条平台墙，属预期行为，`reachedWall` 应为 `true`）。若提取为 null → 回 `docs/observations.md` A.3 复核 DOM 路径（可能是永久链接的 `href` 格式变了）。

- [ ] **Step 7: 提交**

```bash
cd "$HOME/Downloads/开发与代码/weibo-blocker"
git add likers.js test/likers.test.js manifest.json
git commit -m "feat: likers 模块——抓帖子点赞者(复用paginate,默认上限500)+mblogid DOM提取+数字mid解析"
```

---

## Task 9: `ui.js` 点赞按钮注入 + MutationObserver + 抓取/拉黑分离确认流（§5 UI）

> **范围变更**：评论点赞者子功能已砍（见 Task 8 顶部说明），本任务只在帖子操作栏注入按钮，不再有评论分支。因此 `runLikerBlock` 不需要 `kind` 参数——单一场景不该留一个只有一条分支的 dispatch 参数，直接砍掉。

**Files:**
- Modify: `$HOME/Downloads/开发与代码/weibo-blocker/ui.js`（追加 `mountLikerButtons` + 点赞拉黑流程）
- Modify: `$HOME/Downloads/开发与代码/weibo-blocker/content.js`（引导器里启动点赞按钮注入 Observer）

**Interfaces:**
- Consumes: `fetchPostLikers`/`extractMblogidFromPost`/`resolveNumericMid`（Task 8）、`extractMyUid`/`extractTargetUid`/`buildMyWhitelist`/`paginate`+`API_SPEC.following`（Task 3–5）、`blockWithWhitelist`（Task 6）、`LIMITS`（Task 1）。
- Produces:
  - `WB.mountLikerButtons()`：扫描当前 DOM，为每条微博操作栏补注"拉黑点赞者"按钮（幂等，靠 `data-wb-liker` 标记去重）
  - `WB.runLikerBlock(mblogid, ownerUid, statusSink)`：执行 mblogid→数字mid 解析 → 抓取 → 显示总数 → confirm → 白名单拉黑

- [ ] **Step 1: 追加点赞拉黑流程与按钮注入到 `ui.js`（`api` 定义之前）**

> 帖子卡片的选择器**以实测为准**（当前前端用 `<article>` 作帖子根，见 `docs/observations.md` A.3）。按钮注入前用 `dataset.wbLiker` 标记去重。抓取用共享 `stopFlag`；抓完先 `confirm(总数)` 再拉黑；拉黑复用白名单。`ownerUid` 是这条微博的作者 UID（`resolveNumericMid` 需要它去查 `mymblog` 接口）。

```js
  // ── §5 点赞拉黑：mblogid→数字mid → 抓取(带上限/中断) → 显示总数 → 确认 → 白名单拉黑 ──
  async function runLikerBlock(mblogid, ownerUid, sink) {
    let stopFlag = false;
    const stopHint = sink.attachStop ? sink.attachStop(() => { stopFlag = true; }) : null;
    try {
      const myUid = WB.extractMyUid();
      if (!myUid) { sink.set('❌ 无法获取我的 UID，白名单不可用，已中止'); return; }

      sink.set('解析微博 mid…');
      const numericMid = await WB.resolveNumericMid(ownerUid, mblogid);
      if (!numericMid) { sink.set('❌ 无法解析这条微博的 mid，已中止'); return; }

      sink.set('构建白名单（拉我的关注）…');
      const whitelist = await WB.buildMyWhitelist({
        myUid, paginate: WB.paginate, spec: WB.API_SPEC.following,
        onProgress: (n) => sink.set(`白名单：已拉我的关注 ${n} 人`),
      });

      sink.set('抓取点赞者名单…');
      const { ids, total, reachedWall } = await WB.fetchPostLikers(numericMid, {
        shouldStop: () => stopFlag,
        onProgress: (n, t) => sink.set(`抓取点赞者… ${n}/${t ?? '?'}`),
      });

      const toBlock = ids.filter((x) => !whitelist.has(x));
      const wallNote = reachedWall ? `（受平台限制，仅抓到前 ${ids.length}，自报 ${total}）` : '';
      const ok = confirm(`共抓取到 ${ids.length} 名点赞者${wallNote}。\n将拉黑 ${toBlock.length} 人（跳过你已关注的 ${ids.length - toBlock.length} 人）。\n继续拉黑？`);
      if (!ok) { sink.set('已取消（仅抓取，未拉黑）'); return; }
      if (toBlock.length > WB.LIMITS.BLOCK_WARN_THRESHOLD &&
          !confirm(`数量较大（${toBlock.length}），建议分批。仍要继续？`)) { sink.set('已取消'); return; }

      const r = await WB.blockWithWhitelist(ids, whitelist, {
        shouldStop: () => stopFlag,
        onProgress: (done, tot, s, skip, f) => sink.set(`拉黑中 ${done}/${tot}｜成功 ${s} 跳过 ${skip} 失败 ${f}`),
      });
      sink.set(`✅ 完成：成功 ${r.success}，跳过（已关注）${r.skipped}，失败 ${r.fail}` + (r.aborted ? '（已中断/风控）' : ''));
    } catch (err) {
      sink.set(`❌ ${err.message}`);
    } finally {
      if (stopHint) stopHint();
    }
  }

  // 轻量浮动状态条（点赞按钮触发时显示在右下角），提供 set() 与中断
  function makeFloatingSink() {
    let box = document.getElementById('wb-liker-status');
    if (!box) {
      box = document.createElement('div');
      box.id = 'wb-liker-status';
      box.style.cssText = ['position:fixed', 'right:20px', 'bottom:20px', 'z-index:99999', 'max-width:280px',
        'background:#fff', 'border:1px solid #ddd', 'border-radius:8px', 'box-shadow:0 4px 16px rgba(0,0,0,.15)',
        'padding:10px 12px', 'font:13px/1.5 -apple-system,"PingFang SC",sans-serif', 'color:#333'].join(';');
      document.body.appendChild(box);
    }
    const msg = document.createElement('div');
    const stopBtn = document.createElement('button');
    stopBtn.textContent = '中断';
    stopBtn.style.cssText = 'margin-top:6px;border:none;background:#888;color:#fff;border-radius:5px;padding:4px 10px;cursor:pointer;font-size:12px;';
    box.innerHTML = ''; box.append(msg, stopBtn);
    return {
      set: (t) => { msg.textContent = t; },
      attachStop: (fn) => { stopBtn.onclick = fn; stopBtn.style.display = 'inline-block'; return () => { stopBtn.style.display = 'none'; }; },
    };
  }

  function addLikerButton(container, mblogid, ownerUid) {
    if (!container || container.dataset.wbLiker) return;
    container.dataset.wbLiker = '1';
    const btn = document.createElement('button');
    btn.textContent = '拉黑点赞者';
    btn.style.cssText = 'margin-left:8px;border:1px solid #e6162d;background:#fff;color:#e6162d;border-radius:4px;padding:2px 8px;cursor:pointer;font-size:12px;';
    btn.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); runLikerBlock(mblogid, ownerUid, makeFloatingSink()); });
    container.appendChild(btn);
  }

  function mountLikerButtons() {
    // 帖子：选择器以 A.3 实测为准（当前前端用 <article> 作帖子根）
    document.querySelectorAll('article').forEach((post) => {
      const mblogid = WB.extractMblogidFromPost(post);
      if (!mblogid) return;
      const ownerLink = post.querySelector('a[href*="/u/"]');
      const ownerMatch = ownerLink && (ownerLink.getAttribute('href') || '').match(/\/u\/(\d{7,12})/);
      if (!ownerMatch) return;
      const bar = post.querySelector('.woo-box-flex, footer, [class*="toolbar"]') || post;
      addLikerButton(bar, mblogid, ownerMatch[1]);
    });
  }
```

并把导出补上：

```js
  const api = { mountPanel, isProfilePage, mountLikerButtons, runLikerBlock };
```

- [ ] **Step 2: 引导器 `content.js` 启动点赞按钮 Observer（追加到 IIFE 内）**

```js
  // §5：监听 feed 渲染，动态补注"拉黑点赞者"按钮（SPA/加载更多兼容）
  let likerScheduled = false;
  const likerObs = new MutationObserver(() => {
    if (likerScheduled) return;
    likerScheduled = true;
    setTimeout(() => { likerScheduled = false; try { WB.mountLikerButtons(); } catch (e) {} }, 500);
  });
  likerObs.observe(document.body, { childList: true, subtree: true });
  WB.mountLikerButtons();
```

- [ ] **Step 3: 跑单测确认未回归**

Run: `cd "$HOME/Downloads/开发与代码/weibo-blocker" && node --test`
Expected: PASS — 全部既有单测通过

- [ ] **Step 4: 浏览器手动验收（§5 Given/When/Then）**

重新加载插件，打开有多人点赞的微博 feed：
- 每条微博操作栏出现"拉黑点赞者"按钮；**加载更多 / 翻页后新内容也有按钮**（Observer 生效）。
- 点击 → 先解析 mid、抓取并弹出"共抓取到 N 名点赞者…继续拉黑？"（**抓取/拉黑分离**）。
- 确认后逐个拉黑，状态条显示"成功/跳过（已关注）/失败"；**点赞者中我关注的人被跳过**。
- 抓取与拉黑过程"中断"按钮可随时停；中断后已拉黑不回滚。
- 点赞者分页**能翻过第 1 页**（复用 §3）；会遇到约 200 条的平台墙（属预期），确认框注明"仅抓到前 N，自报 X"。

- [ ] **Step 5: 提交**

```bash
cd "$HOME/Downloads/开发与代码/weibo-blocker"
git add ui.js content.js
git commit -m "feat: §5 点赞拉黑——帖子操作栏按钮注入+Observer补注+抓取拉黑分离确认+复用白名单"
```

---

## Task 10: manifest / popup 文案更新 + 死代码清理 + 假设值泄漏扫描

**Files:**
- Modify: `$HOME/Downloads/开发与代码/weibo-blocker/popup.html`
- Modify: `$HOME/Downloads/开发与代码/weibo-blocker/manifest.json`（version 升 2.0.0、description 更新）
- Modify: `$HOME/Downloads/开发与代码/weibo-blocker/content.js`（确认无遗留死函数）

**Interfaces:**
- Consumes: 无新增。
- Produces: 无新增导出；产出干净可发布状态。

- [ ] **Step 1: 更新 `popup.html` 文案（去粉丝、加点赞拉黑说明）**

把 `.hint` 段替换为：

```html
  <div class="hint">
    打开任意微博用户主页，右上角面板可批量屏蔽 TA 的关注（会自动跳过你已关注的人）。<br>
    在微博操作栏点击"拉黑点赞者"，可批量屏蔽给该微博点赞的人（先抓取、确认后再执行）。
  </div>
```

- [ ] **Step 2: 更新 `manifest.json` 元信息**

```json
  "version": "2.0.0",
  "description": "微博批量屏蔽：TA 的关注（跳过我已关注的人）/ 帖子点赞者",
```

- [ ] **Step 3: 死代码扫描**

Run: `cd "$HOME/Downloads/开发与代码/weibo-blocker" && grep -rn "fetchFollowers\|filterUser\|MWeibo-Pwa\|commentLikers\|CommentLikers\|attitude=heart" --include=*.js .`
Expected：
- `fetchFollowers`（粉丝抓取）**不应再出现**（§2 已删）；若仍在旧 content.js 残留 → 删除。
- `filterUser` 只应出现在 `blocker.js`（拉黑端点）。
- `MWeibo-Pwa` 不应出现（A.2/A.5 实测确认 weibo.com 桌面版不需要它）。
- `commentLikers`/`CommentLikers`（评论点赞者）**不应再出现**——已确认接口不存在并从范围移除；若有残留说明 Task 8/9 没删干净。
- `attitude=heart` **不应再出现**——这是被 spec 猜测但实测证伪的错误参数，正确参数是 `attitude_type=0&attitude_enable=1`（见 `docs/observations.md` A.3）。

逐条处理直至符合预期。

- [ ] **Step 4: 假设值泄漏扫描（对回 §8 接口漂移审查）**

Run: `cd "$HOME/Downloads/开发与代码/weibo-blocker" && grep -rn "likeShow\|attitudes\|friends\|total_number" --include=*.js core.js`
逐条核对每个端点/字段名与 `docs/observations.md` 一致；不一致 = 把 spec 假设当事实写死，回 `API_SPEC` 用实测值改正。

- [ ] **Step 5: 全量单测 + 加载验收**

Run: `cd "$HOME/Downloads/开发与代码/weibo-blocker" && node --test`
Expected: PASS — 全部
再 `chrome://extensions` 重新加载，确认无控制台报错、浮窗与点赞按钮均在。

- [ ] **Step 6: 提交**

```bash
cd "$HOME/Downloads/开发与代码/weibo-blocker"
git add popup.html manifest.json content.js
git commit -m "chore: 文案更新(去粉丝/加点赞拉黑)+死代码清理+假设值泄漏扫描 v2.0.0"
```

---

## Task 11（P1）: 白名单持久化到 `chrome.storage` + 刷新入口

> 非阻塞优化。避免每次拉黑都重拉"我的关注"。

**Files:**
- Modify: `$HOME/Downloads/开发与代码/weibo-blocker/whitelist.js`（加缓存读写）
- Modify: `$HOME/Downloads/开发与代码/weibo-blocker/ui.js`（浮窗加"刷新白名单"按钮）
- Create: `$HOME/Downloads/开发与代码/weibo-blocker/test/whitelist.cache.test.js`

**Interfaces:**
- Consumes: `chrome.storage.local`（浏览器）；Task 5 的 `buildMyWhitelist`。
- Produces:
  - `getCachedWhitelist(myUid, { store }) -> Promise<Set<string>|null>`（含 TTL，过期返回 null）
  - `saveWhitelistCache(myUid, set, { store }) -> Promise<void>`
  - `buildMyWhitelist` 增加 `opts.forceRefresh`：false 且缓存有效则直接用缓存。

- [ ] **Step 1: 写失败测试（用假 store 注入，避开 chrome API）**

```js
// test/whitelist.cache.test.js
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
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd "$HOME/Downloads/开发与代码/weibo-blocker" && node --test test/whitelist.cache.test.js`
Expected: FAIL — `getCachedWhitelist is not a function`

- [ ] **Step 3: `whitelist.js` 加缓存读写 + `forceRefresh`**

在 `buildMyWhitelist` 之外补充，并改造 `buildMyWhitelist` 顶部先查缓存：

```js
  function _store(opts) {
    if (opts && opts.store) return opts.store;
    return {
      get: (k) => new Promise((r) => chrome.storage.local.get(k, r)),
      set: (o) => new Promise((r) => chrome.storage.local.set(o, r)),
    };
  }
  const _key = (myUid) => `wb_whitelist_${myUid}`;

  async function saveWhitelistCache(myUid, set, opts) {
    const store = _store(opts);
    await store.set({ [_key(myUid)]: { ts: Date.now(), ids: Array.from(set) } });
  }
  async function getCachedWhitelist(myUid, opts) {
    const store = _store(opts);
    const ttlMs = (opts && opts.ttlMs != null) ? opts.ttlMs : 24 * 3600 * 1000;
    const rec = (await store.get(_key(myUid)))[_key(myUid)];
    if (!rec || (Date.now() - rec.ts) > ttlMs) return null;
    return new Set(rec.ids);
  }
```

`buildMyWhitelist` 顶部（`self` 校验之后）插入：

```js
    if (!opts.forceRefresh) {
      const cached = await getCachedWhitelist(self, opts).catch(() => null);
      if (cached) { cached.add(self); return cached; }
    }
```

尾部 `return set` 之前插入：`await saveWhitelistCache(self, set, opts).catch(() => {});`
并把三个函数加入 `api` 导出。

- [ ] **Step 4: `ui.js` 浮窗加"刷新白名单"按钮**

在 `btnFollow` 后加一个次要按钮，点击调用 `WB.buildMyWhitelist({..., forceRefresh:true})` 并提示"白名单已刷新（N 人）"。（复用现有 status 区。）

- [ ] **Step 5: 跑测试确认通过 + 浏览器验证**

Run: `cd "$HOME/Downloads/开发与代码/weibo-blocker" && node --test`
Expected: PASS。浏览器：第二次拉黑应跳过"拉我的关注"步骤（走缓存）；点"刷新白名单"后重拉。

- [ ] **Step 6: 提交**

```bash
cd "$HOME/Downloads/开发与代码/weibo-blocker"
git add whitelist.js ui.js test/whitelist.cache.test.js
git commit -m "feat(P1): 白名单 chrome.storage 持久化(TTL/按myUid隔离)+刷新入口"
```

---

## Task 12（P1）: 抓取上限可配置 UI

> 非阻塞。默认 500 已在 Task 8 生效；本任务让用户可调。

**Files:**
- Modify: `$HOME/Downloads/开发与代码/weibo-blocker/ui.js`（点赞状态条加数字输入）

**Interfaces:**
- Consumes: `runLikerBlock`（Task 9）、`LIMITS.LIKERS_DEFAULT_MAX`（Task 1）。
- Produces: `runLikerBlock` 接受 `opts.max` 并透传给 `fetchFn`。

- [ ] **Step 1: `runLikerBlock` 支持 `max` 透传**

签名改 `runLikerBlock(mblogid, ownerUid, sink, runOpts = {})`；调用 `WB.fetchPostLikers(numericMid, { max: runOpts.max, shouldStop, onProgress })`。

- [ ] **Step 2: `makeFloatingSink` 前置一个上限输入**

在点击"拉黑点赞者"时，先 `prompt` 或在状态条渲染一个 `<input type="number">`（默认 `WB.LIMITS.LIKERS_DEFAULT_MAX`），把值作为 `max` 传入 `runLikerBlock`。空/非法值回落默认。

```js
    btn.addEventListener('click', (e) => {
      e.preventDefault(); e.stopPropagation();
      const raw = prompt('最多抓取多少名点赞者？', String(WB.LIMITS.LIKERS_DEFAULT_MAX));
      if (raw === null) return;                    // 取消
      const max = Math.max(1, parseInt(raw, 10) || WB.LIMITS.LIKERS_DEFAULT_MAX);
      runLikerBlock(mblogid, ownerUid, makeFloatingSink(), { max });
    });
```

> 注意：`prompt` 是浏览器模态框，会阻塞页面事件——这是用户主动触发的一次性输入，可接受；但**禁止**在自动化流程里触发（见 harness 对 dialog 的约束）。

- [ ] **Step 3: 单测 + 浏览器验证**

Run: `cd "$HOME/Downloads/开发与代码/weibo-blocker" && node --test`（无回归）。浏览器：输入 20 → 只抓 20 人即停并进入确认。

- [ ] **Step 4: 提交**

```bash
cd "$HOME/Downloads/开发与代码/weibo-blocker"
git add ui.js
git commit -m "feat(P1): 点赞抓取上限可配置(默认500)"
```

---

## Task 13: 对抗性自审（§8 四轴多 Agent 审查 + findings 表）

> spec §8 硬性要求。用 superpowers:requesting-code-review 组织，四轴各派一个审查视角，产出"发现/严重级别/是否已修"表。

**Files:**
- Create: `$HOME/Downloads/开发与代码/weibo-blocker/docs/adversarial-review.md`

- [ ] **Step 1: 触发代码审查**

调用 superpowers:requesting-code-review，并**明确要求覆盖 §8 四轴**（每轴一个独立审查关注点）：
1. **接口漂移**：`core.js` `API_SPEC` 的每个端点/字段/分页机制是否都与 `docs/observations.md` 一致？有没有把本 spec 的假设值当事实写死（`likeShow`/`attitudes`/`friends`/`next_cursor`/`MWeibo-Pwa`）？
2. **误伤**：`normalizeUid` 是否覆盖所有 UID 比较点？白名单是否 number/string 混比？`myUid` 空时是否真的中止而非放空集合？自己是否恒在白名单？两个 UID（my vs target）有无取反/取错？
3. **跑飞**：`fetchPostLikers` 万级点赞下 `max`/`shouldStop`/分批告警是否真的生效？`paginate` 会不会原地打转（page 模式无新增未终止）？
4. **静默失败**：`weiboGet`/`weiboPost` 的 JSON 解析失败是否**抛出**而非吞掉？`blockWithWhitelist` 的 `fail`/`ratelimited` 是否被如实计数而非假装成功？§3 的"停在 20"回归是否被单测覆盖？**重点核查**：`docs/observations.md` A.5 明确记录用户跳过了真实拉黑响应采样，`already`/`ratelimited` 判据是未经验证的启发式正则——`CONSECUTIVE_FAIL_ABORT` 这道兜底是否真的接住了"正则识别不出风控"的情况？是否存在正则误判导致真实失败被当成 `already`（计入 success）从而虚报成功数的可能？

- [ ] **Step 2: 逐条按 receiving-code-review 技术核实**

对每条 finding 用 superpowers:receiving-code-review 的标准判断真伪（不盲从、不表演式同意），能证伪的证伪，属实的定级（Critical/High/Medium/Low）。

- [ ] **Step 3: 修复 Critical/High，记录到 `docs/adversarial-review.md`**

表格列：`# | 轴 | 发现 | 级别 | 是否已修 | 修复 commit / 证据`。每条属实且被修的项附回归测试或复验步骤。

- [ ] **Step 4: 修复后全量回归**

Run: `cd "$HOME/Downloads/开发与代码/weibo-blocker" && node --test`
Expected: PASS — 全部；新增回归测试覆盖修复项。

- [ ] **Step 5: 提交**

```bash
cd "$HOME/Downloads/开发与代码/weibo-blocker"
git add docs/adversarial-review.md core.js whitelist.js blocker.js likers.js test/
git commit -m "review: §8 四轴对抗性自审——发现清单/定级/修复与回归"
```

---

## Self-Review（对照 spec 的成稿自检）

**1. Spec 覆盖**
- §1 修分页 → Task 3（+Task 2 校准根因）；砍粉丝 → Task 7（+Task 2 验证墙）；关注拉黑排除已关注 → Task 4/5/6/7；点赞拉黑 → Task 8/9。✅
- §2 非目标：不做粉丝（Task 7 移除入口，Task 2 实证墙）；不做云同步/多账号（未纳入，白名单缓存按 myUid 隔离）；不做对抗手段（Global Constraints 明列）。✅
- §3 H1–H4 → Task 2 每接口结论对回假设；验收（>20、日志推进、命中墙提示）→ Task 3 Step5 + Task 7 Step5。✅
- §4 两个 UID → Task 4；白名单公共模块 → Task 5（唯一模块，§4/§5 共用）；防御性含自己 → Task 5/6 测试；验收（跳过日志、成功/跳过分计）→ Task 6/7。P1 持久化 → Task 11。✅
- §5 帖子点赞者场景 → Task 8/9（评论点赞者子场景经 Task 2 实测确认接口不存在，已从范围移除，见计划顶部说明）；DOM 取 mblogid + 数字mid解析 → Task 8；SPA 补注 → Task 9 Observer；抓取/拉黑分离 + 上限 + 中断 → Task 9（+P1 Task 12 可配置）；白名单复用 → Task 9 调 buildMyWhitelist/blockWithWhitelist。✅
- §6 weiboGet/Post 封装 + try/catch + 200 字符 → Task 3；限速常量集中 → Task 1；进度/中断/成败分计 → Task 6/7/9；失败收集/重试项 → Task 6（failedIds，UI 重试入口可后续接）；>200 告警 → Task 7/9。✅
- §7 白名单共用（已定）→ 贯穿；两 Open 项（分页机制、点赞者是否受限）→ Task 2 A.2/A.3/A.4 实测。✅
- §8 四轴审查 → Task 13。✅
- §9 优先级：P0=Task 1–10，P1=Task 11/12，审查=Task 13。✅
- 附录 A → Task 2 逐字段填 `docs/observations.md`（校准闸门）。✅

**2. Placeholder 扫描**：无 "TODO/后续实现/similar to Task N"；每个代码步骤给了完整代码；接口层"待实测值"集中在 `API_SPEC` 且由 Task 2 校准填入，非散落假设——这是 spec 铁律要求的形态，非占位符。✅

**3. 类型/命名一致性**：`normalizeUid`/`paginate({arg})`/`buildMyWhitelist({myUid,paginate,spec})`/`blockWithWhitelist(ids,whitelist,opts)`/`fetchPostLikers(numericMid,opts)`/`extractMblogidFromPost`/`resolveNumericMid`/`mountPanel`/`mountLikerButtons`/`runLikerBlock(mblogid,ownerUid,sink,runOpts)`——跨任务签名一致（Task 8/9/12 已同步改为二参数版本，不再有 `kind` 分发参数）。`paginate` 用 `opts.arg` 传 uid/numericMid，各 spec 的 `url(pointer,arg)` 统一。✅

**已知遗留（非阻塞，明确交代）**："重试失败项"入口 spec §6 提及但列为轻量增强，Task 6 已产出 `failedIds`，UI 重试按钮可在 Task 7/9 之上追加；未单列任务以免超范围。拉黑动作沿用 `filterUser`（屏蔽语义），A.5 需确认其与用户"拉黑"意图一致——已在 Task 2 Step7 记录，不擅自改端点。

---

## Execution Handoff

计划已保存到 `docs/superpowers/plans/2026-07-18-weibo-blocker-overhaul.md`。两种执行方式：

**1. Subagent-Driven（推荐）** — 每个 Task 派一个全新 subagent 执行，任务间两阶段 review，迭代快。

**2. Inline Execution** — 在本会话按批次执行，带 checkpoint 复核。

选哪种？
