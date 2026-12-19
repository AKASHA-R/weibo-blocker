# 2026-12-18 提速 + 抓全 + 昵称主页 修复设计

> 事实依据一律见 `docs/observations.md` A.6（2026-12-18 真机复测）。本文件定接口，三个实现子代理按此并行开发，互不改对方文件。

## 根因（已实测，不再讨论）

| 用户症状 | 根因 | 证据 |
|---|---|---|
| 纯汉字用户名识别不出来 | `/n/昵称`、个性域名主页的 URL 里没有数字 uid，`extractTargetUid()` 四级查找全为 null → 面板不挂载 | A.6.1 |
| 200 个关注只抓到一部分 | ① `paginate()` 遇第一个空页就停，漏掉 `ceil(total/20)` 那一"漏出页"；② 中途 418 限流时整批抛错、已抓数据全丢；③ 平台按页过滤（自保护）+ 第 11 页起的墙——这部分不可修 | A.6.2、A.6.4 |
| 拉黑点赞者常失败/抓不到 | `resolveNumericMid` 只查 `mymblog` 第 1 页 | A.6.3 |
| 拉黑太慢 | 串行 + 每人固定 `BLOCK_MS=1500`（≈0.5 人/秒）；实测 POST 4 并发 ≈11 次/秒无 418 | A.6.5 |

## 接口契约（三个子代理必须严格遵守，名字/签名不得改动）

### core.js（子代理 A）

```js
class RateLimitedError extends Error   // this.code = 'RATE_LIMITED'; this.status = HTTP 状态码（418 等）
class StoppedError extends Error       // this.code = 'STOPPED'

// weiboGet / weiboPost：res.status === 418 时 throw new RateLimitedError(...)（在 !res.ok 通用分支之前判断）。
// 其余行为（ok:0 抛错、非 JSON 抛错）不变——铁律，不得删。

LIMITS.PAGE_SIZE = 20;      // 服务端强制，count 传多少都是 20（A.6.2 #3）
LIMITS.WALL_PAGES = 10;     // 非本人列表第 11 页起被墙

const SPEED_PRESETS = {     // 拉黑 POST 用
  safe:   { concurrency: 1, minIntervalMs: 1000 },
  normal: { concurrency: 4, minIntervalMs: 150 },
  fast:   { concurrency: 6, minIntervalMs: 60 },
};
const FETCH_PACING = { concurrency: 3, minIntervalMs: 250 };  // 抓列表 GET 用（GET 约 300 次/5 分钟就会 418）
const COOLDOWN = { baseMs: 60000, maxCooldowns: 3 };          // 实测 418 冷却 2–3 分钟

function createThrottle(opts) -> { run(fn) -> Promise, snapshot() -> {concurrency, minIntervalMs, cooldowns} }
// opts: { concurrency, minIntervalMs, cooldownBaseMs = COOLDOWN.baseMs, maxCooldowns = COOLDOWN.maxCooldowns,
//         shouldStop = () => false, onCooldown = (ms, nth) => {}, sleep = core.sleep, now = Date.now }
// 语义：
// - 同时在跑的 fn 不超过 concurrency；任意两次 fn 启动间隔 ≥ minIntervalMs（全局，跨所有 worker）。
// - fn 抛出 err.code === 'RATE_LIMITED'：进入**全局**冷却（所有排队/新启动的任务都等），冷却时长
//   cooldownBaseMs * 2^(连续冷却次数-1)；冷却后对该 fn **重试**（不是丢弃）。冷却期间回调 onCooldown(ms, nth)。
//   每次冷却后执行乘性降速：minIntervalMs *= 2，concurrency = max(1, floor(concurrency/2))，本次 run 生命周期内不再回升。
// - 连续冷却次数（中间没有任何 fn 成功）超过 maxCooldowns → 该 run(fn) reject 原 RateLimitedError。任一 fn 成功即清零连续计数。
// - 冷却等待必须可中断：按 ≤1000ms 分片 sleep，每片检查 shouldStop()，为真则 reject StoppedError。
//   排队等待中 shouldStop() 为真同样 reject StoppedError。
// - 其他错误原样 reject，不重试。

async function paginate(spec, opts) -> { ids, total, pages, endReason, reachedWall, labels, error? }
// opts 新增：throttle（可选，默认 createThrottle({...FETCH_PACING, shouldStop})）；fetchJson、max、shouldStop、onProgress、arg 保持原义。
// spec.pageMode === 'page' 时的新策略（cursor 分支保持旧的顺序逻辑不动）：
//  1. 顺序请求第 1 页，得到 total。total == null → 退回旧的逐页顺序逻辑（遇空页即止），后面步骤不做。
//  2. lastPage = ceil(total / PAGE_SIZE)。经 throttle 并发请求第 2..min(lastPage, WALL_PAGES) 页。
//  3. 若 lastPage > WALL_PAGES：请求第 WALL_PAGES+1 页。
//     - 非空 → 无墙（本人列表）：并发请求剩余 WALL_PAGES+2..lastPage+1 页（受 PAGINATE_HARD_PAGE_CAP 约束）。
//     - 为空 → 有墙：只再请求 {lastPage-1, lastPage, lastPage+1} 中 > WALL_PAGES+1 的页（"漏出页"探测，A.6.2 #1）。
//  4. 合并按**页号升序**、页内顺序去重，保证结果确定（并发不改变顺序）。max 截断在合并后做，endReason='max'。
//  5. 任一页抛 RateLimitedError（throttle 已重试到放弃）→ **不抛**，返回已抓到的部分，endReason='ratelimited'，error=该错误。
//     抛 StoppedError → 返回已抓到的部分，endReason='stopped'。
//     其他错误（含 ok:0 的 H5 隐私错误）照旧向上抛——铁律。
//  6. reachedWall = total != null && ids.length < total（不再要求 endReason==='exhausted'）。
//  7. onProgress(ids数, total) 每完成一页调一次（ids 数按已完成页累计即可）。

API_SPEC.postLikers.label = (u) => (u && u.user && u.user.screen_name) || ''   // A.6.3 已实测存在
```

### blocker.js + 新文件 blockedcache.js（子代理 B）

```js
// blocker.js
async function blockUid(uid, deps) -> 'ok' | 'already' | 'ratelimited' | 'fail'
//   data.ok === 1 && data.is_new === false → 'already'（A.6.5 实测）；data.ok === 1 → 'ok'；
//   weiboPost 抛任何错（含 RateLimitedError）→ 'ratelimited'（保持保守）；文本正则判据保留作兜底。

async function blockWithWhitelist(ids, whitelist, opts) ->
  { success, already, skipped, fail, failedIds, blockedIds, aborted, abortReason, remaining }
// opts: { blockOne, shouldStop, onProgress(done,total,success,skipped,fail), onCooldown(ms,nth),
//         speed: 'safe'|'normal'|'fast'（默认 'normal'，查 core.SPEED_PRESETS）, throttle（可选，注入则优先）,
//         consecutiveFailAbort（默认 3）, sleep, now }
// - whitelist 非 Set 照旧 throw（铁律）。白名单命中直接计 skipped，不发请求。
// - 其余 id 经 throttle 并发拉黑。blockOne 返回 'ratelimited' 时，在传给 throttle.run 的 fn 内 throw RateLimitedError，
//   让 throttle 冷却+重试；throttle 最终放弃 → aborted=true, abortReason='ratelimited'。
// - 'fail' 计入 fail/failedIds；**按完成顺序**连续 fail 达 consecutiveFailAbort → aborted=true, abortReason='fails'，
//   停止发新请求（已在途的允许跑完并计数）。任一 ok/already 清零连续计数。
// - shouldStop() → aborted=true, abortReason='stopped'，不再发新请求。
// - success 包含 already（兼容旧 UI 文案）；already 单独再计一份。blockedIds = 状态为 ok/already 的 id。
// - remaining = 从未发出请求的 id（不含白名单跳过的）——UI 用来告诉用户还剩谁没拉黑。
// - 兼容：旧测试传的 blockMs/sleep 可继续接受（blockMs 若给出 → 视作 minIntervalMs 覆盖）。

// blockedcache.js（新模块，双导出 shim 照抄 whitelist.js）
async function getBlockedCache(myUid, opts) -> Set<string>        // 键 `wb_blocked_${myUid}`，值 {uid: ts}，过期 30 天的条目视为不存在
async function addToBlockedCache(myUid, ids, opts) -> void         // 合并写入，ts=now
// opts.store 可注入（同 whitelist.js 的 _store 写法），opts.now 可注入，opts.ttlMs 可覆盖。
```

### uid.js + likers.js（子代理 C）

```js
// uid.js
function parseProfilePath(pathname) -> { kind: 'uid'|'name'|'custom', value: string } | null
//   /u/{数字}            → uid（含 /u/{数字}/ 后缀；/u/page/follow/{数字} 等 /u/page/*/{数字} 也 → uid）
//   /n/{昵称}            → name（decodeURIComponent，解码失败返回 null）
//   /p/{x}              → custom（x 以 100808 开头是超话 → null）
//   /{单段}             → 纯 7–12 位数字 → uid；在 RESERVED 里 → null；否则 custom（decode）
//   多段（如 /{uid}/{mblogid} 帖子详情）、'/' → null
//   RESERVED（来自线上路由表，宁多勿少）：acg all approval at audio channel choose city comment detail details
//     entertainment evaluation explode groupchat hot inbox index life like list manage message messages mine mygroups
//     n newlogin outbox p page prefer privacy rss schedule search set shield social sports summary tech topic trendRank
//     u upload videoManage weibo winner tv home login signup logout setting notifications discover fav ajax
function extractTargetUid(doc, loc) -> string | null
//   改为：仅 parseProfilePath(loc.pathname) 为 uid 时返回该值，否则 null。
//   删除 $CONFIG.oid / page_id / 内联脚本 "oid" / [data-uid] 这些猜测兜底（A.1 已证 oid 恒 undefined；
//   [data-uid] 可能取到页面上别人的 uid → 拉黑错人的关注）。
async function resolveTargetUser(opts) -> { uid, screenName } | null
//   opts: { weiboGet = core.weiboGet, pathname = location.pathname }
//   uid  → GET /ajax/profile/info?uid=X（为了拿 screen_name 显示给用户确认身份；失败时仍返回 {uid, screenName:null}）
//   name → GET /ajax/profile/info?screen_name=encodeURIComponent(v)
//   custom → GET /ajax/profile/info?custom=encodeURIComponent(v)
//   用户对象：resp.abnormal ? resp.user : resp.data && resp.data.user；uid = String(user.idstr || user.id)，
//   必须匹配 /^\d{5,12}$/ 否则返回 null。parseProfilePath 为 null → 返回 null（不发请求）。
//   ok:0 / HTTP 错误让 weiboGet 的异常向上抛（UI 显示真实原因）。
// extractMyUid 及其 data-wb-my-uid 兜底：一个字都不许动（铁律）。

// likers.js
async function resolveNumericMid(ownerUid, mblogid, opts) -> string | null
//   改用 GET /ajax/statuses/show?id={mblogid}（A.6.3）：返回 String(resp.idstr || resp.id)，非数字串返回 null。
//   resp.user.idstr 与 ownerUid 不一致时 core.warn 一次但仍返回 mid（转发卡片 ownerUid 可能取的是转发者）。
//   opts.weiboGet 可注入。不再调用 mymblog。
```

### ui.js + content.js + manifest.json（控制器亲自做，子代理不碰）

- `isProfilePage()` 改为 `WB.parseProfilePath(location.pathname) !== null`；`content.js` 不再等 UID 出现，是主页就挂面板。
- 点击时 `await WB.resolveTargetUser()`，面板显示"目标：@昵称"；失败给出真实错误。
- 面板加速度选择（稳妥/标准/极速，`chrome.storage.local` 键 `wb_speed`，默认标准）。
- 审核名单排除 `getBlockedCache` 里的人并告知数量；拉黑完成后 `addToBlockedCache(blockedIds)`。
- 冷却时状态栏显示「触发限流，冷却 Ns 后自动继续…」；结束时显示 remaining 数量与 abortReason。
- `manifest.json` 的 js 顺序：`core.js, uid.js, whitelist.js, blockedcache.js, blocker.js, likers.js, ui.js, content.js`；同步更新 CLAUDE.md 铁律里的顺序。

## 测试要求（所有子代理）

- TDD：先写失败测试，跑红，再实现，跑绿。`npm test`（`node --test`）**同步前台跑**，不要后台。
- 现有 81 个测试必须继续通过；若某个旧测试断言的正是被本设计推翻的旧行为（如"遇空页即停"），改测试并在 commit message 里写明依据 A.6.x。
- 并发相关测试用注入的假 sleep/now，不许真等 60 秒。
