# 拉黑名单人工审核确认 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在"抓取待拉黑名单"和"执行拉黑"之间插入一个人工审核弹窗——已在白名单里的人不呈现给用户，其余候选人逐条展示，用户可手动移除不想拉黑的人，点击确认后才真正开始拉黑；取消则整个流程中止，不拉黑任何人。

**Architecture:** 复用现有 `paginate()` 抓到的 `ids`，新增可选的 `labels`（uid→显示名）一起返回；`ui.js` 新增纯函数 `buildReviewList`/`removeFromReviewList` 做名单过滤/编辑（可单测），再新增一个纯 DOM 组件 `showBlockReviewModal()` 渲染审核弹窗、返回一个 resolve `{confirmed, ids}` 的 Promise；`mountPanel` 的"屏蔽 TA 的所有关注"按钮和 `runLikerBlock`（拉黑点赞者）两条现有拉黑流程，都在"抓完名单"和"调用 `blockWithWhitelist`"之间插入这一步，替换掉原来的 `confirm()` 弹窗。

**Tech Stack:** 纯 vanilla JS（无构建、无框架），Chrome MV3 content script，`node:test` 做单测（Node 环境无 DOM，DOM 组件只能靠真机验收，这是本项目一贯做法）。

## Global Constraints

以下来自项目 `CLAUDE.md` 的铁律，本计划任何任务都必须遵守：

- 模块加载顺序即依赖顺序：`manifest.json` 的 `content_scripts[0].js` 数组必须保持 `core.js, uid.js, whitelist.js, blocker.js, likers.js, ui.js, content.js` 顺序；本计划不新增模块文件，不涉及这一项，但改动不能破坏顺序。
- 每个模块统一用双导出 shim（Node `module.exports` / 浏览器 `Object.assign(window.WB, api)`），新增导出项照抄现有写法。
- 白名单逻辑只有 `whitelist.js` 的 `buildMyWhitelist` 一份，本计划不新写第二套。
- UID 比较前必须过 `normalizeUid()`，禁止 number/string 混比。
- 不做拉黑粉丝、不做拉黑评论点赞者，本计划不改动这条边界。
- `uid.js` 里 `extractMyUid()` 的 DOM 兜底、`core.js` 里 `weiboGet()` 的 `ok===0` 抛错，本计划都不触碰，不得删除。
- **接口事实只认 `docs/observations.md`，不得凭空假设或抄 spec 猜测值**——本计划新增的"显示名"字段只对已在 `docs/observations.md` A.2 里实测确认的 `following` 列表 `screen_name` 字段生效；`postLikers`（点赞者列表）的 `user.screen_name` 未经实测确认，本计划**不**给它加显示名，只用 UID + 主页链接兜底展示，禁止在没有新实测证据前改这一点。
- 改动前后都要跑 `npm test`（= `node --test`），当前基线：**70 个测试全部通过**。

---

## 项目当前状态说明（执行前必读）

`git status` 显示 `core.js`、`docs/observations.md`、`manifest.json`、`test/core.paginate.test.js`、`test/uid.test.js`、`uid.js` 有未提交的改动，另有 `CLAUDE.md`、`config-bridge.js`、`icons/` 是未跟踪文件——这是今天早些时候的 UID 隔离世界修复 + H5 静默失败修复的产出，已通过全部 70 个测试，但还没提交。Task 1 会先把这批改动单独提交，避免和本计划的新改动混在一次 commit 里。

---

### Task 1: 提交当前未提交的改动，清空工作区

**Files:**
- 无新文件；提交现有的未提交/未跟踪改动。

**Interfaces:**
- 无代码接口，纯 git 操作。

- [ ] **Step 1: 确认改动内容与测试基线**

Run: `cd "$HOME/Downloads/开发与代码/weibo-blocker" && git status && npm test 2>&1 | tail -8`

Expected: `git status` 列出 modified: `core.js`, `docs/observations.md`, `manifest.json`, `test/core.paginate.test.js`, `test/uid.test.js`, `uid.js`；untracked: `CLAUDE.md`, `config-bridge.js`, `icons/`（可能还有 `.DS_Store`，不要提交它）。测试输出 `pass 70`、`fail 0`。

- [ ] **Step 2: 暂存并提交（排除 .DS_Store）**

```bash
cd "$HOME/Downloads/开发与代码/weibo-blocker"
git add core.js docs/observations.md manifest.json test/core.paginate.test.js test/uid.test.js uid.js CLAUDE.md config-bridge.js icons/
git commit -m "$(cat <<'EOF'
fix: content script隔离世界UID提取兜底 + weiboGet ok:0 接口级错误检测

真机实测发现两个独立问题：(1) content script默认跑在隔离世界，读不到
页面主世界的 window.$CONFIG，新增 config-bridge.js 在 MAIN world 转写
UID 到 DOM 属性兜底；(2) 目标账号设置"仅粉丝可见关注列表"时接口返回
HTTP 200 + {ok:0}，此前被 paginate 静默当空列表处理，导致假成功。

Co-Authored-By: Claude Sonnet 5 <noreply@anthropic.com>
EOF
)"
git status
```

Expected: commit 成功；`git status` 显示 `nothing to commit, working tree clean`（`.DS_Store` 若仍显示为 untracked，忽略即可，不要 add 它）。

---

### Task 2: `core.js` 的 `paginate()` 支持可选的显示名（label）抽取

**Files:**
- Modify: `core.js:99-121`（`API_SPEC`）、`core.js:123-170`（`paginate()`）
- Modify: `docs/observations.md`（A.3 后追加一条待验证备注）
- Test: `test/core.paginate.test.js`

**Interfaces:**
- Produces: `paginate(spec, opts)` 返回值新增 `labels` 字段，类型 `Map<string, string>`（uid → 显示名，缺失显示名的 uid 不会出现在这个 Map 里）。`spec.label` 是可选的 `(rawUser) => string` 抽取函数；`API_SPEC.following` 定义了它，`API_SPEC.postLikers` 不定义（保持 `undefined`）。
- Consumes: 无新依赖，复用 `normalizeUid`。

- [ ] **Step 1: 写失败测试——labels 收集与向后兼容**

在 `test/core.paginate.test.js` 文件末尾（`hardcap` 测试之后）追加：

```javascript
// ── labels（显示名）收集回归测试 ────────────────────────────

test('paginate 在 spec.label 存在时收集 uid→显示名 的 labels Map（用于拉黑前人工审核名单展示）', async () => {
  const fetchWithNames = async (url) => {
    const page = Number(new URL('https://x.com' + url).searchParams.get('page'));
    if (page > 1) return { data: { users: [], total_number: 2 } };
    return { data: { users: [{ id: 1, screen_name: '张三' }, { id: 2, screen_name: '' }], total_number: 2 } };
  };
  const specWithLabel = { ...pageSpec, label: (u) => u.screen_name || '' };
  const res = await paginate(specWithLabel, { fetchJson: fetchWithNames });
  assert.strictEqual(res.labels.get('1'), '张三');
  assert.strictEqual(res.labels.has('2'), false); // 空字符串显示名不写入，调用方回退展示 UID
});

test('paginate 在 spec 未定义 label 时仍返回空的 labels Map（向后兼容，不因缺失 label 崩溃）', async () => {
  const res = await paginate(pageSpec, { fetchJson: makePageFetcher(3) });
  assert.ok(res.labels instanceof Map);
  assert.strictEqual(res.labels.size, 0);
});

test('API_SPEC.following.label 读取 screen_name 作为显示名（字段来自 docs/observations.md A.2 实测）', () => {
  const spec = require('../core.js').API_SPEC.following;
  assert.strictEqual(spec.label({ id: 1, screen_name: '示例用户一' }), '示例用户一');
});

test('API_SPEC.postLikers 不应定义 label（user.screen_name 字段未经真机实测确认，禁止凭空假设，见 docs/observations.md A.3 附注）', () => {
  const spec = require('../core.js').API_SPEC.postLikers;
  assert.strictEqual(spec.label, undefined);
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `cd "$HOME/Downloads/开发与代码/weibo-blocker" && npm test 2>&1 | grep -A2 "labels\|following.label"`

Expected: 前两个 `labels` 测试因 `res.labels` 是 `undefined` 而失败（`TypeError: Cannot read properties of undefined (reading 'get')` / `assert.ok(undefined instanceof Map)` 失败）；`API_SPEC.following.label 读取 screen_name` 测试因 `spec.label` 是 `undefined`（不是函数）而失败（`TypeError: spec.label is not a function`）；`API_SPEC.postLikers 不应定义 label` 这条本来就该通过（现在 `spec.label` 本来就是 `undefined`），不算红灯，属于防回归的守卫测试。

- [ ] **Step 3: 实现——`API_SPEC.following` 加 `label`，`paginate()` 收集 `labels`**

编辑 `core.js`，把 `API_SPEC.following` 从：

```javascript
    following: {
      url: (page, uid) => `/ajax/friendships/friends?uid=${uid}&count=20&page=${page}`,
      pageMode: 'page',
      initial: 1,
      list: (r) => (r && r.users) || [],           // 响应是扁平结构，实测 r.data 恒为 undefined
      uid: (u) => u.id,
      total: (r) => r && r.total_number,
      next: () => null,                             // page 模式不使用；cursor 字段虽存在于响应但服务端不认输入
    },
```

改为：

```javascript
    following: {
      url: (page, uid) => `/ajax/friendships/friends?uid=${uid}&count=20&page=${page}`,
      pageMode: 'page',
      initial: 1,
      list: (r) => (r && r.users) || [],           // 响应是扁平结构，实测 r.data 恒为 undefined
      uid: (u) => u.id,
      label: (u) => u.screen_name || '',            // 显示名，字段来自 docs/observations.md A.2 实测（resp.users[].screen_name）
      total: (r) => r && r.total_number,
      next: () => null,                             // page 模式不使用；cursor 字段虽存在于响应但服务端不认输入
    },
```

`API_SPEC.postLikers` 保持不变，不加 `label`（在它的 `next: () => null,` 后面加一行注释说明为什么故意不加）：

```javascript
    postLikers: {
      // 实测确认：不是 attitude=heart，是 attitude_type=0 + attitude_enable=1（从前端 bundle 反查得到）
      url: (page, mid) => `/ajax/statuses/likeShow?id=${mid}&attitude_type=0&attitude_enable=1&count=20&page=${page}`,
      pageMode: 'page',
      initial: 1,
      list: (r) => (r && r.data) || [],             // 响应 { ok, data:[...], total_number }，data 直接是数组
      uid: (u) => u.user.id,                         // 每条记录的 uid 恒嵌在 .user 下
      total: (r) => r && r.total_number,
      next: () => null,
      // 无 label：resp.data[].user.screen_name 是否存在未经真机实测确认（见 docs/observations.md A.3 附注），
      // 按铁律不凭空假设，拉黑点赞者的审核弹窗对这份名单只展示 UID + 主页链接。
    },
```

再把 `paginate()` 函数体从：

```javascript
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
      if (pages >= LIMITS.PAGINATE_HARD_PAGE_CAP) {
        warn(`paginate 已达硬性页数上限 ${LIMITS.PAGINATE_HARD_PAGE_CAP}，强制终止（可能是服务端返回异常数据）`);
        endReason = 'hardcap';
        break;
      }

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

改为（只有两处新增：`labels` 声明 + 收集，`return` 里加一个字段）：

```javascript
  async function paginate(spec, opts = {}) {
    const { onProgress, shouldStop, max = Infinity } = opts;
    const doFetch = opts.fetchJson || weiboGet;
    const ids = [];
    const labels = new Map();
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
        if (id && !seen.has(id)) {
          seen.add(id); ids.push(id); addedThisPage++;
          if (spec.label) {
            const lbl = spec.label(u);
            if (lbl) labels.set(id, lbl);
          }
        }
        if (ids.length >= max) break;
      }
      pages++;
      if (onProgress) onProgress(ids.length, total);
      if (ids.length >= max) { endReason = 'max'; break; }
      if (pages >= LIMITS.PAGINATE_HARD_PAGE_CAP) {
        warn(`paginate 已达硬性页数上限 ${LIMITS.PAGINATE_HARD_PAGE_CAP}，强制终止（可能是服务端返回异常数据）`);
        endReason = 'hardcap';
        break;
      }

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
    return { ids, total, pages, endReason, reachedWall, labels };
  }
```

- [ ] **Step 4: 运行测试确认通过**

Run: `cd "$HOME/Downloads/开发与代码/weibo-blocker" && npm test 2>&1 | tail -8`

Expected: `pass 74`（70 + 4 新增），`fail 0`。

- [ ] **Step 5: 在 `docs/observations.md` 追加待验证备注**

在 `docs/observations.md` 的 A.3 小节末尾（第 71 行，"H1（spec 猜测的...）+ H4..." 那一行之后，A.4 标题之前）插入一段：

```markdown

**显示名字段（screen_name）未实测确认**：A.2 已确认 `following` 列表 `resp.users[].screen_name` 存在且可用（见上文"首个用户 `id=3100000010 screen_name=示例用户一`"）；本节 `postLikers` 的 `resp.data[].user` 是否同样带 `screen_name` **未经真机验证**（当前只确认了 `.user.id`/`.user.idstr`），`core.js` 的 `API_SPEC.postLikers` 因此不定义 `label`。若要给拉黑点赞者的审核名单也加显示名，需按本文件既有方法（DevTools Console 实测 → 用户粘贴结果 → 回填本文件）验证 `screen_name` 字段后再改代码，不能直接抄 `following` 的假设。
```

- [ ] **Step 6: 提交**

```bash
cd "$HOME/Downloads/开发与代码/weibo-blocker"
git add core.js test/core.paginate.test.js docs/observations.md
git commit -m "$(cat <<'EOF'
feat: paginate() 支持可选显示名抽取，为拉黑审核名单准备数据

following 列表的 screen_name 字段已在 docs/observations.md A.2 实测确认，
新增 API_SPEC.following.label 读取它；postLikers 的 user.screen_name 未
经实测确认，按铁律不凭空假设，暂不加 label，审核名单对这份数据只能退回
展示 UID。

Co-Authored-By: Claude Sonnet 5 <noreply@anthropic.com>
EOF
)"
```

---

### Task 3: `ui.js` 新增纯函数 `buildReviewList` / `removeFromReviewList`

**Files:**
- Modify: `ui.js:236-240`（`resolveLikerMax` 之后插入新函数）、`ui.js:271`（导出 `api` 对象）
- Test: `test/ui.test.js`

**Interfaces:**
- Consumes: 无新依赖，纯数据变换。
- Produces:
  - `buildReviewList(ids: string[], whitelist: Set<string>, labels?: Map<string,string>) => Array<{uid: string, label: string}>`——按 `ids` 原有顺序，过滤掉 `whitelist.has(id)` 为真的条目，`label` 取自 `labels.get(id)`，缺失时为 `''`。
  - `removeFromReviewList(list: Array<{uid,label}>, uid: string) => Array<{uid,label}>`——返回移除了匹配项的新数组，不修改入参，uid 不存在时原样返回等价新数组。
  - 这两个函数会被 Task 4 的 `showBlockReviewModal` 和 Task 5/6 的集成代码使用。

- [ ] **Step 1: 写失败测试**

在 `test/ui.test.js` 顶部把：

```javascript
const { resolveLikerMax } = require('../ui.js');
```

改为：

```javascript
const { resolveLikerMax, buildReviewList, removeFromReviewList } = require('../ui.js');
```

在文件末尾追加：

```javascript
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
```

- [ ] **Step 2: 运行测试确认失败**

Run: `cd "$HOME/Downloads/开发与代码/weibo-blocker" && npm test 2>&1 | tail -15`

Expected: 报错 `buildReviewList is not defined` / `removeFromReviewList is not defined`（`require('../ui.js')` 解构出的是 `undefined`，因为 `ui.js` 还没导出它们）。

- [ ] **Step 3: 实现**

编辑 `ui.js`，在 `resolveLikerMax` 函数（第 236-240 行）之后、`addLikerButton` 函数（第 242 行）之前插入：

```javascript
  // 拉黑前人工审核：ids 是本次抓取到的候选全量，whitelist 在这里被排除掉
  // （"已在白名单里就不需要呈现给用户"）；labels 是可选的 uid→显示名 Map，
  // 来自 paginate() 的 spec.label（目前只有 following 列表有，postLikers 没有，
  // 见 core.js 里 API_SPEC.postLikers 的注释）。缺显示名时 label 留空字符串，
  // 由渲染层（showBlockReviewModal）回退展示 "UID: {uid}"。
  function buildReviewList(ids, whitelist, labels) {
    const lbl = labels || new Map();
    return ids
      .filter((id) => !whitelist.has(id))
      .map((id) => ({ uid: id, label: lbl.get(id) || '' }));
  }

  // 从审核名单里手动移除一个人（用户在弹窗里点"移除"），返回新数组，不修改入参。
  function removeFromReviewList(list, uid) {
    return list.filter((c) => c.uid !== uid);
  }

```

再把文件末尾的 `api` 对象从：

```javascript
  const api = { mountPanel, isProfilePage, mountLikerButtons, runLikerBlock, resolveLikerMax };
```

改为：

```javascript
  const api = { mountPanel, isProfilePage, mountLikerButtons, runLikerBlock, resolveLikerMax,
    buildReviewList, removeFromReviewList };
```

- [ ] **Step 4: 运行测试确认通过**

Run: `cd "$HOME/Downloads/开发与代码/weibo-blocker" && npm test 2>&1 | tail -8`

Expected: `pass 81`（74 + 7 新增），`fail 0`。

- [ ] **Step 5: 提交**

```bash
cd "$HOME/Downloads/开发与代码/weibo-blocker"
git add ui.js test/ui.test.js
git commit -m "$(cat <<'EOF'
feat: 新增 buildReviewList/removeFromReviewList 纯函数

为拉黑前人工审核弹窗准备数据层：buildReviewList 排除白名单成员并附带
显示名，removeFromReviewList 支持用户手动移除候选人。均为纯函数，
不碰 DOM，可单测。

Co-Authored-By: Claude Sonnet 5 <noreply@anthropic.com>
EOF
)"
```

---

### Task 4: `ui.js` 新增 `showBlockReviewModal()` 审核弹窗组件

**Files:**
- Modify: `ui.js`（在 Task 3 新增的 `removeFromReviewList` 之后插入，`mountPanel` 之前）、`ui.js` 的 `api` 导出对象

**Interfaces:**
- Consumes: `removeFromReviewList`（Task 3，本文件内直接调用，不经过 `WB.`）、`core.LIMITS.BLOCK_WARN_THRESHOLD`（沿用文件顶部已有的 `core` 别名，和 `resolveLikerMax` 里 `core.LIMITS.LIKERS_HARD_MAX` 用法一致）。
- Produces: `showBlockReviewModal(candidates: Array<{uid,label}>) => Promise<{confirmed: boolean, ids: string[]}>`。`confirmed:true` 时 `ids` 是用户最终保留（未被移除）的 uid 列表；`confirmed:false`（点取消或✕）时 `ids` 是空数组，调用方必须整体中止拉黑，不能拉黑任何人。会被 Task 5 的 `btnFollow` 点击处理器和 Task 6 的 `runLikerBlock` 使用。

**关于测试**：这是一个纯 DOM 组件（弹窗渲染、按钮点击、`document.body.appendChild`），项目里同类代码（`mountPanel`）历来没有自动化测试——`node:test` 环境没有 DOM，`CLAUDE.md` 已把"整个 UI/DOM 层从未做过真机验证"记为已知风险，验收方式是真机手测，不是单测。本任务照抄这个既有惯例：不写自动化测试，改为在 Step 3 给出手动验收清单。

- [ ] **Step 1: 实现 `showBlockReviewModal`**

编辑 `ui.js`，在 Task 3 插入的 `removeFromReviewList` 函数之后（仍在 `addLikerButton` 之前）插入：

```javascript
  const REVIEW_ROW_STYLE = ['display:flex', 'align-items:center', 'justify-content:space-between',
    'padding:6px 4px', 'border-bottom:1px solid #f0f0f0', 'font-size:13px'].join(';');

  // 拉黑前的人工审核弹窗：展示 candidates（调用方已排除白名单），用户可逐条"移除"，
  // 点"确认拉黑"时 resolve 用户最终保留的 uid 列表；点"取消"或✕一律 resolve confirmed:false，
  // 调用方必须整体中止，不能只拉黑一部分。
  function showBlockReviewModal(candidates) {
    return new Promise((resolve) => {
      let list = candidates.slice();
      let settled = false;
      function settle(result) {
        if (settled) return;
        settled = true;
        overlay.remove();
        resolve(result);
      }

      const overlay = document.createElement('div');
      overlay.id = 'wb-review-overlay';
      overlay.style.cssText = ['position:fixed', 'inset:0', 'z-index:100000', 'background:rgba(0,0,0,.4)',
        'display:flex', 'align-items:center', 'justify-content:center'].join(';');

      const modal = document.createElement('div');
      modal.style.cssText = ['width:360px', 'max-height:70vh', 'display:flex', 'flex-direction:column',
        'background:#fff', 'border-radius:10px', 'box-shadow:0 8px 30px rgba(0,0,0,.25)',
        'font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif',
        'font-size:13px', 'color:#333'].join(';');

      const header = document.createElement('div');
      header.style.cssText = ['display:flex', 'justify-content:space-between', 'align-items:center',
        'padding:12px 14px', 'border-bottom:1px solid #eee', 'font-weight:600', 'font-size:14px'].join(';');
      const title = document.createElement('span');
      const closeBtn = document.createElement('button');
      closeBtn.textContent = '✕';
      closeBtn.style.cssText = 'border:none;background:none;cursor:pointer;font-size:15px;color:#888;padding:0;line-height:1;';
      closeBtn.addEventListener('click', () => settle({ confirmed: false, ids: [] }));
      header.append(title, closeBtn);

      const warnEl = document.createElement('div');
      warnEl.style.cssText = 'padding:8px 14px;background:#fff7e6;color:#996a13;font-size:12px;display:none;';
      if (candidates.length > core.LIMITS.BLOCK_WARN_THRESHOLD) {
        warnEl.textContent = `数量较大（${candidates.length}），建议分批处理。`;
        warnEl.style.display = 'block';
      }

      const listEl = document.createElement('div');
      listEl.style.cssText = 'overflow-y:auto;flex:1;padding:4px 14px;';

      const footer = document.createElement('div');
      footer.style.cssText = ['display:flex', 'gap:8px', 'padding:12px 14px', 'border-top:1px solid #eee'].join(';');
      const cancelBtn = document.createElement('button');
      cancelBtn.textContent = '取消';
      cancelBtn.style.cssText = ['flex:1', 'background:#999', 'color:#fff', 'border:none', 'border-radius:6px',
        'padding:9px 0', 'cursor:pointer', 'font-size:13px', 'font-weight:600'].join(';');
      cancelBtn.addEventListener('click', () => settle({ confirmed: false, ids: [] }));
      const confirmBtn = document.createElement('button');
      confirmBtn.style.cssText = ['flex:1', 'background:#e6162d', 'color:#fff', 'border:none', 'border-radius:6px',
        'padding:9px 0', 'cursor:pointer', 'font-size:13px', 'font-weight:600'].join(';');
      confirmBtn.addEventListener('click', () => settle({ confirmed: true, ids: list.map((c) => c.uid) }));
      footer.append(cancelBtn, confirmBtn);

      function render() {
        title.textContent = `确认拉黑名单（${list.length} 人）`;
        listEl.innerHTML = '';
        if (list.length === 0) {
          const empty = document.createElement('div');
          empty.style.cssText = 'padding:16px 0;color:#999;text-align:center;';
          empty.textContent = '名单已清空，没有需要拉黑的对象';
          listEl.appendChild(empty);
        }
        list.forEach((c) => {
          const row = document.createElement('div');
          row.style.cssText = REVIEW_ROW_STYLE;
          const nameEl = document.createElement('span');
          nameEl.textContent = c.label || `UID: ${c.uid}`;
          nameEl.style.cssText = 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;margin-right:8px;';
          const removeBtn = document.createElement('button');
          removeBtn.textContent = '移除';
          removeBtn.style.cssText = 'border:1px solid #ddd;background:#fff;color:#888;border-radius:4px;padding:2px 8px;cursor:pointer;font-size:12px;flex-shrink:0;';
          removeBtn.addEventListener('click', () => {
            list = removeFromReviewList(list, c.uid);
            render();
          });
          row.append(nameEl, removeBtn);
          listEl.appendChild(row);
        });
        confirmBtn.textContent = list.length > 0 ? `确认拉黑（${list.length}）` : '无可拉黑对象';
        confirmBtn.disabled = list.length === 0;
        confirmBtn.style.opacity = list.length === 0 ? '0.5' : '1';
        confirmBtn.style.cursor = list.length === 0 ? 'not-allowed' : 'pointer';
      }

      render();
      modal.append(header, warnEl, listEl, footer);
      overlay.appendChild(modal);
      document.body.appendChild(overlay);
    });
  }

```

再把文件末尾的 `api` 对象从：

```javascript
  const api = { mountPanel, isProfilePage, mountLikerButtons, runLikerBlock, resolveLikerMax,
    buildReviewList, removeFromReviewList };
```

改为：

```javascript
  const api = { mountPanel, isProfilePage, mountLikerButtons, runLikerBlock, resolveLikerMax,
    buildReviewList, removeFromReviewList, showBlockReviewModal };
```

- [ ] **Step 2: 跑全量测试确认没有破坏既有测试（此任务本身不加新自动化测试）**

Run: `cd "$HOME/Downloads/开发与代码/weibo-blocker" && npm test 2>&1 | tail -8`

Expected: `pass 81`，`fail 0`（数量不变，因为本任务没加自动化测试，只是新增了一个此刻还没被任何流程调用的函数）。

- [ ] **Step 3: 手动真机验收清单（记录在本文件，执行时找用户要真实浏览器结果）**

这一步不是自动化测试，是给"真机验收"环节的检查清单，执行者应引导用户在已登录 weibo.com 的浏览器里加载插件后逐条确认：

1. 在浏览器 Console 里临时挂载测试：`WB.showBlockReviewModal([{uid:'1',label:'张三'},{uid:'2',label:''},{uid:'3',label:'李四'}]).then(r=>console.log(r))`，确认弹窗正确渲染 3 行，第 2 行显示 `UID: 2`（因为 label 为空）。
2. 点某一行的"移除"按钮，确认该行消失、标题里的人数和"确认拉黑"按钮上的人数同步减 1。
3. 把所有行都移除，确认列表区域显示"名单已清空，没有需要拉黑的对象"，"确认拉黑"按钮变灰、文案变成"无可拉黑对象"且点击无效。
4. 点✕关闭按钮，确认 Console 打印 `{confirmed:false, ids:[]}`。
5. 重新触发一次，这次点"取消"按钮，确认同样 resolve `{confirmed:false, ids:[]}`。
6. 重新触发一次（3 条候选，不做任何移除），点"确认拉黑（3）"，确认 Console 打印 `{confirmed:true, ids:['1','2','3']}`。
7. 用超过 `LIMITS.BLOCK_WARN_THRESHOLD`（200）条的候选数组触发一次，确认顶部出现黄色"数量较大…建议分批处理"提示条。

- [ ] **Step 4: 提交**

```bash
cd "$HOME/Downloads/开发与代码/weibo-blocker"
git add ui.js
git commit -m "$(cat <<'EOF'
feat: 新增拉黑审核弹窗 showBlockReviewModal

抓完待拉黑名单后先弹窗展示（已排除白名单），用户可逐条移除不想拉黑的
人，确认后才 resolve 最终名单；取消/关闭一律返回空名单，调用方据此整体
中止拉黑流程。DOM 组件，尚未接入任何调用方（下个任务接入），真机验收
清单见计划文档 Task 4 Step 3。

Co-Authored-By: Claude Sonnet 5 <noreply@anthropic.com>
EOF
)"
```

---

### Task 5: 接入"屏蔽 TA 的所有关注"确认流程

**Files:**
- Modify: `ui.js:98-145`（`mountPanel()` 内 `btnFollow` 的点击处理器）

**Interfaces:**
- Consumes: `buildReviewList`、`showBlockReviewModal`（本文件内直接调用，不经过 `WB.`，用法同文件里 `addLikerButton` 直接调用 `resolveLikerMax` 的方式）；`WB.paginate` 现在会额外返回 `labels`（Task 2）。
- Produces: 无新导出，只改内部逻辑；用户可观察的行为变化——原来"数量超过阈值才 `confirm()`，否则直接拉黑"，改成"任何数量都先弹审核名单，用户确认后才拉黑"。

- [ ] **Step 1: 修改 `btnFollow` 点击处理器**

在 `ui.js` 里把 `btnFollow.addEventListener('click', async () => { ... })`（第 98-145 行）整段替换为：

```javascript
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
          shouldStop: () => stopFlag,
        });

        status.textContent = '抓取 TA 的关注列表…';
        const { ids, labels } = await WB.paginate(WB.API_SPEC.following, {
          arg: targetUid, shouldStop: () => stopFlag,
          onProgress: (n, t) => { status.textContent = `抓取 TA 的关注… ${n}/${t ?? '?'}`; },
        });

        const reviewList = buildReviewList(ids, whitelist, labels);
        if (reviewList.length === 0) {
          status.textContent = `没有需要拉黑的对象（TA 的关注 ${ids.length} 人均已在白名单）`;
          setRunning(false); return;
        }

        status.textContent = `已排除白名单 ${ids.length - reviewList.length} 人，等待人工审核 ${reviewList.length} 人…`;
        const { confirmed, ids: finalIds } = await showBlockReviewModal(reviewList);
        if (!confirmed) { status.textContent = '已取消'; setRunning(false); return; }

        status.textContent = `开始拉黑 ${finalIds.length} 人…`;
        const r = await WB.blockWithWhitelist(finalIds, whitelist, {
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
```

（与原版的区别：删掉了"数量超阈值才 `confirm()`"那段，改成一律 `buildReviewList` 过滤白名单 → 若为空直接提示并返回 → 否则 `showBlockReviewModal` 弹窗审核 → 未确认则提示"已取消"并返回 → 确认后用 `finalIds`（用户审核后的最终名单）而不是原来的全量 `ids` 去调用 `blockWithWhitelist`。）

- [ ] **Step 2: 跑全量测试确认没有破坏既有测试**

Run: `cd "$HOME/Downloads/开发与代码/weibo-blocker" && npm test 2>&1 | tail -8`

Expected: `pass 81`，`fail 0`（这段改动是 DOM 事件处理器内部逻辑，不影响任何已有单测）。

- [ ] **Step 3: 手动真机验收（记录检查项，执行时找用户要真实浏览器结果）**

1. 打开一个关注数不多（几十人以内）的目标账号主页，点击"屏蔽 TA 的所有关注"，确认状态文案依次显示"构建白名单…"→"抓取 TA 的关注列表…"→"已排除白名单 N 人，等待人工审核 M 人…"，然后弹出审核弹窗（不再是浏览器原生 `confirm()`）。
2. 弹窗里移除几个人后点"确认拉黑"，确认后续拉黑进度条只跑被保留的人数，不包含被移除的人。
3. 弹窗里点"取消"，确认状态文案变成"已取消"，且没有发出任何拉黑请求（可用 Network 面板确认没有 `filterUser` 请求）。
4. 找一个 TA 的关注全部在白名单里的场景（或临时构造），确认直接显示"没有需要拉黑的对象"，不弹窗。

- [ ] **Step 4: 提交**

```bash
cd "$HOME/Downloads/开发与代码/weibo-blocker"
git add ui.js
git commit -m "$(cat <<'EOF'
feat: "屏蔽TA的所有关注"接入拉黑前人工审核弹窗

原来只有名单超过 BLOCK_WARN_THRESHOLD 才弹原生 confirm() 提示数量，其余
情况直接拉黑；现在一律先排除白名单、弹审核弹窗展示名单，用户可手动移除
不想拉黑的人，确认后才用审核后的最终名单执行拉黑，取消则整体中止。

Co-Authored-By: Claude Sonnet 5 <noreply@anthropic.com>
EOF
)"
```

---

### Task 6: 接入"拉黑点赞者"确认流程

**Files:**
- Modify: `ui.js:164-206`（`runLikerBlock` 函数）

**Interfaces:**
- Consumes: `buildReviewList`、`showBlockReviewModal`（本文件内直接调用）；`WB.fetchPostLikers` 现在会额外返回 `labels`（因为它内部透传给 `paginate()`，Task 2 已让 `paginate()` 返回 `labels`；`postLikers` 的 spec 没有 `label` 抽取函数，所以这里的 `labels` 始终是空 Map，`buildReviewList` 会对每个人回退成 `label: ''`，弹窗展示 `UID: {uid}`——这是预期行为，不是 bug）。
- Produces: 无新导出，只改内部逻辑；用户可观察的行为变化——原来"先 `confirm()` 问是否继续，超阈值再问一次"，改成"一律弹审核名单，大批量时弹窗内有警示条，不再有第二次原生弹窗"。

- [ ] **Step 1: 修改 `runLikerBlock`**

在 `ui.js` 里把整个 `runLikerBlock` 函数（第 164-206 行）替换为：

```javascript
  // ── §5 点赞拉黑：mblogid→数字mid → 抓取(带上限/中断) → 人工审核确认 → 白名单拉黑 ──
  async function runLikerBlock(mblogid, ownerUid, sink, runOpts = {}) {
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
        shouldStop: () => stopFlag,
      });

      sink.set('抓取点赞者名单…');
      const { ids, total, reachedWall, labels } = await WB.fetchPostLikers(numericMid, {
        max: runOpts.max,
        shouldStop: () => stopFlag,
        onProgress: (n, t) => sink.set(`抓取点赞者… ${n}/${t ?? '?'}`),
      });

      const reviewList = buildReviewList(ids, whitelist, labels);
      const wallNote = reachedWall ? `（受平台限制，仅抓到前 ${ids.length}，自报 ${total}）` : '';
      if (reviewList.length === 0) {
        sink.set(`共抓取到 ${ids.length} 名点赞者${wallNote}，均已在白名单，没有需要拉黑的对象`);
        return;
      }

      sink.set(`共抓取到 ${ids.length} 名点赞者${wallNote}，已排除白名单 ${ids.length - reviewList.length} 人，等待人工审核 ${reviewList.length} 人…`);
      const { confirmed, ids: finalIds } = await showBlockReviewModal(reviewList);
      if (!confirmed) { sink.set('已取消（仅抓取，未拉黑）'); return; }

      sink.set(`开始拉黑 ${finalIds.length} 人…`);
      const r = await WB.blockWithWhitelist(finalIds, whitelist, {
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
```

（与原版的区别：删掉了两次 `confirm()`——"共抓取到…继续拉黑？"和"数量较大…仍要继续？"——统一改成 `buildReviewList` 过滤白名单 → 空则提示返回 → `showBlockReviewModal` 弹窗审核（弹窗内置了超阈值警示条，见 Task 4）→ 未确认提示"已取消"并返回 → 确认后用 `finalIds` 而不是全量 `ids` 调用 `blockWithWhitelist`。）

- [ ] **Step 2: 跑全量测试确认没有破坏既有测试**

Run: `cd "$HOME/Downloads/开发与代码/weibo-blocker" && npm test 2>&1 | tail -8`

Expected: `pass 81`，`fail 0`。

- [ ] **Step 3: 手动真机验收（记录检查项，执行时找用户要真实浏览器结果）**

1. 打开一条帖子，点"拉黑点赞者"按钮，输入抓取上限，确认浮动状态条依次显示抓取进度，然后弹出审核弹窗（不再是浏览器原生 `confirm()`），弹窗里每一行显示 `UID: {数字}`（因为 postLikers 目前没有显示名，这是预期行为）。
2. 弹窗里移除几个人后确认拉黑，确认只拉黑被保留的人。
3. 点取消，确认浮动状态条显示"已取消（仅抓取，未拉黑）"，Network 面板没有 `filterUser` 请求。
4. 用一条点赞数超过 200（`BLOCK_WARN_THRESHOLD`）的帖子触发，确认弹窗里出现"数量较大…建议分批处理"提示条。

- [ ] **Step 4: 提交**

```bash
cd "$HOME/Downloads/开发与代码/weibo-blocker"
git add ui.js
git commit -m "$(cat <<'EOF'
feat: "拉黑点赞者"接入拉黑前人工审核弹窗

原来是两层原生 confirm()（先问是否继续，超阈值再问一次），现在统一改成
先排除白名单、弹审核弹窗展示名单（点赞者列表没有显示名字段，展示 UID），
用户可手动移除后确认，取消则整体中止，不拉黑任何人。

Co-Authored-By: Claude Sonnet 5 <noreply@anthropic.com>
EOF
)"
```

---

### Task 7: 更新 `CLAUDE.md` 已知风险 + 重新打包 Chrome Store 发布包

**Files:**
- Modify: `CLAUDE.md`
- 生成: `$HOME/Downloads/开发与代码/weibo-blocker-store.zip`（覆盖现有文件，不纳入 git）

**Interfaces:**
- 无代码接口，纯文档与打包操作。

- [ ] **Step 1: 更新 `CLAUDE.md` 已知风险**

把 `CLAUDE.md` 里这一行：

```markdown
- **整个 UI/DOM 层从未做过真机验证**——所有涉及真实登录会话的验收步骤全程跳过。改动 DOM 选择器（`extractPostPermalink`、`mountLikerButtons` 等）前，先确认能拿到真实浏览器环境测试，别裸改。
```

改为（追加一行）：

```markdown
- **整个 UI/DOM 层从未做过真机验证**——所有涉及真实登录会话的验收步骤全程跳过。改动 DOM 选择器（`extractPostPermalink`、`mountLikerButtons` 等）前，先确认能拿到真实浏览器环境测试，别裸改。
- **`showBlockReviewModal` 拉黑审核弹窗（2026-07-20 新增）同样未经真机验证**——弹窗渲染、"移除"交互、"确认拉黑"/"取消"按钮的完整点击路径全靠 `docs/superpowers/plans/2026-07-20-block-review-confirmation.md` 里 Task 4/5/6 的手动验收清单跑通，别假设它能正常工作。点赞拉黑名单（`API_SPEC.postLikers`）没有显示名，只展示 UID——`resp.data[].user.screen_name` 字段是否存在未经实测确认（见 `docs/observations.md` A.3 附注），不要凭空给它加 `label`。
```

- [ ] **Step 2: 重新打包 Chrome Store 发布包**

```bash
cd "$HOME/Downloads/开发与代码/weibo-blocker"
rm -f "../weibo-blocker-store.zip"
zip -r "../weibo-blocker-store.zip" manifest.json *.js popup.html \
  icons/icon-16.png icons/icon-32.png icons/icon-48.png icons/icon-128.png \
  -x "*.DS_Store"
unzip -l "../weibo-blocker-store.zip"
```

Expected: `unzip -l` 列出 16 个文件（9 个 `.js` + `manifest.json` + `popup.html` + 4 个 icon PNG + `icons/` 目录项），不包含 `icon-master-1024.png`、`.DS_Store`、`CLAUDE.md`、`docs/`、`test/`、`package.json`、`.git*`。

- [ ] **Step 3: 提交**

```bash
cd "$HOME/Downloads/开发与代码/weibo-blocker"
git add CLAUDE.md
git commit -m "$(cat <<'EOF'
docs: 记录拉黑审核弹窗为未经真机验证的已知风险

呼应 Task 4/5/6 的手动验收清单；同时重新打包 Chrome Store 发布 zip
（打包产物不纳入版本控制）。

Co-Authored-By: Claude Sonnet 5 <noreply@anthropic.com>
EOF
)"
```

---

## 完成后整体验收

- [ ] `npm test` 显示 `pass 81`，`fail 0`。
- [ ] `git status` 干净，7 个任务各自独立成 commit，`git log --oneline -8` 能看到从"提交遗留改动"到"重新打包"的完整链路。
- [ ] Task 4/5/6 的手动真机验收清单已经找用户在真实登录会话里跑过一遍，结果符合预期（不能假设通过）。
