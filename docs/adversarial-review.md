# §8 四轴对抗性自审报告

> 审查范围：全分支 `7a383ba`（基线）→ `4408342`（Task 1-12 全部完成后），4 个独立视角（接口漂移/误伤/跑飞/静默失败）并行审查，均用 opus 模型跑完整 diff（137KB，19 个commit）。
> 审查方法：每轴独立读完整 diff + `docs/observations.md`，不预设结论，逐条给出 file:line 证据。
> 修复方式：9 项 Important 级发现在一次综合 fix（commit `d970ed3`）中集中处理；修复本身又经过一轮终审（opus 复核），终审发现的 1 项注释措辞问题已追加修正（commit `bb6a851`）。

## 汇总结论

- **Critical：0 项**（四轴 + 终审复核，全程无 Critical 级发现）。
- **Important：10 项**（7 项独立发现 + 2 项两轴交叉印证 + 1 项终审复核新发现），**全部已修复**。
- **Minor：多项**，按风险/成本取舍：8 项低成本项一并修复，其余记录在案、评估为"当前不可达或方向安全，不需要修复"。

## 发现与处置表

| # | 轴 | 发现 | 级别 | 是否已修 | 证据/commit |
|---|---|---|---|---|---|
| 1 | 接口漂移 + 静默失败（交叉印证） | `blocker.js` 判据读 `data.msg\|\|data.error`，但微博真实错误响应字段名是 `message`（见 A.2/A.4 实测样本），导致 `already`/`ratelimited` 分支在真实响应下基本是死代码 | Important | ✅ 已修 | `d970ed3`：改为 `data.message \|\| data.msg \|\| data.error`；新增回归测试 |
| 2 | 静默失败 | `weiboPost` 缺少与 `weiboGet` 对称的 HTTP 状态码检查，非 2xx + 合法 JSON 的响应会被当正常数据放行 | Important | ✅ 已修 | `d970ed3`：`weiboPost` 加 `if (!res.ok) throw`；新增 403 回归测试 |
| 3 | 静默失败 | 上述 #2 缺口是 #1 的根因放大器——`filterUser` 若返回 403+合法JSON，会绕过 `blockUid` 的 catch，直接落入判据分支 | Important | ✅ 已修 | 随 #1/#2 一并关闭（同一 commit） |
| 4 | 静默失败 | `weiboPost` 的非 2xx 行为此前无任何回归测试覆盖，`weiboGet` 有对称测试但 `weiboPost` 没有 | Important | ✅ 已修 | `d970ed3`：补齐对称测试 |
| 5 | 误伤 | `extractMyUid` 的 DOM 兜底（`$CONFIG.uid` 缺失时）取页面第一个 `/u/` 链接，可能抓到第三方 UID，导致白名单用错误身份构建——我的关注不再被跳过、我自己不再被强制保护 | Important | ✅ 已修 | `d970ed3`：删除不安全兜底，`$CONFIG.uid` 缺失直接返回 `null`（触发既有的"myUid 缺失即中止"安全网）；终审重点验证主路径（`$CONFIG.uid` 存在时）未被删坏 |
| 6 | 跑飞 | `buildMyWhitelist` 抓"我的关注"无 `max`（默认 Infinity）也无 `shouldStop`，关注数极大的用户会遭遇十几到二十分钟不可中断的抓取，且卡在整个拉黑流程最前面 | Important | ✅ 已修 | `d970ed3`：`shouldStop` 透传 + 新增 `LIMITS.WHITELIST_MAX=20000` 作为 `max` |
| 7 | 跑飞 | `paginate` 的终止条件依赖"整页零新增"，无 `max` 的调用方在服务端返回异常数据时理论上可无限翻页，缺少独立的绝对页数硬顶 | Important | ✅ 已修 | `d970ed3`：新增 `LIMITS.PAGINATE_HARD_PAGE_CAP=2000`，独立于 `max`/零新增判据的第二层刹车；新增专项测试验证硬顶生效 |
| 8 | 跑飞 | `resolveLikerMax` 对用户输入的抓取上限无天花板，可输入 `999999999` | Important | ✅ 已修 | `d970ed3`：新增 `LIMITS.LIKERS_HARD_MAX=2000`，`Math.min` clamp |
| 9 | 接口漂移 | 帖子的 `ownerUid`（`a[href*="/u/"]` 单独查询）与 `mblogid`（永久链接提取）来自两次独立 DOM 查询，转发/引用/@提及场景可能取到不匹配的一对，导致 `resolveNumericMid` 查错人（fail-safe：会返回 null 中止，不会误拉黑，但功能静默失效） | Important | ✅ 已修 | `d970ed3`：新增 `extractPostPermalink` 从同一条永久链接成对提取 `{uid, mblogid}`；`extractMblogidFromPost` 改为薄包装保持向后兼容；`mountLikerButtons` 改为单次查询 |
| 10 | 静默失败（终审新发现） | 修复 #1 时把"blocker.js 判据字段名"的注释从"A.5 实测"改成了另一种不准确表述（"真实响应字段名为 message，见 A.5"），但 A.5 从未记录这个字段，是从姊妹接口推断沿用的 | Important | ✅ 已修 | `bb6a851`：注释改为如实说明"推断沿用，非 filterUser 实测" |
| 11 | 误伤 | `blockWithWhitelist` 的 `whitelist \|\| new Set()` 若未来被传入 `null`/`undefined`，会静默降级成空白名单（等于无保护），当前所有调用点不可达但是隐患 | Minor（低成本，一并修） | ✅ 已修 | `d970ed3`：改为对非 `Set` 类型显式 `throw` |
| 12 | 静默失败 | `content.js` 的 `MutationObserver` 回调有空 `catch (e) {}`，按钮注入失败无任何痕迹 | Minor（低成本，一并修） | ✅ 已修 | `d970ed3`：改为 `WB.warn && WB.warn(...)` |
| 13 | 接口漂移 | `docs/observations.md` A.5 记录用户主动跳过了 `filterUser` 真实响应采样，`already`/`ratelimited` 判据本质仍是未经验证的启发式正则 | Minor（已知风险，用户知情决定） | 不修复（用户决定） | 已有 `CONSECUTIVE_FAIL_ABORT` 连续失败退避机制作为兜底；风险已在 `docs/observations.md` A.5 明确记录 |
| 14 | 跑飞 | `blockUid` 把任何 `weiboPost` 抛错一律映射成 `'ratelimited'`，单次网络抖动会让整批拉黑提前退避停机 | Minor | 不修复 | 方向偏保守安全（宁可早停不狂奔），非跑飞风险 |
| 15 | 跑飞 | `mountLikerButtons` 每次全量 `document.querySelectorAll('article')` 而非只扫新增节点 | Minor | 不修复 | 纯 DOM 扫描无网络请求，不触发风控，只是可选性能打磨 |
| 16 | 接口漂移 | `uid.js` `extractTargetUid` 保留了已确认失效的 `$CONFIG.oid`/`page_id` 分支 | Minor | 不修复 | 死分支但无害；`docs/observations.md` A.1 明确"目标UID逻辑不用改（第一优先级顶住了）"，与计划决定一致 |
| 17 | 跑飞 | `WHITELIST_MAX=20000` 对关注数 > 2万的极端账号会截断白名单，理论上使超出部分不受保护 | Minor | 不修复 | 已文档化的"宁可白名单不完整也不能卡死"权衡，正常用户不触及 |

## 覆盖率说明

12 个功能任务（Task 1-12）在整体审查之前，每个任务都已经过至少一轮独立的任务级 spec+quality 审查（详见 `.superpowers/sdd/progress.md`），累计发现并处理的 Important/Critical 级问题：

- Task 3：3 项（API_SPEC 缺回归测试、weiboGet 非JSON测试缺失、weiboGet 缺 HTTP 状态检查）
- Task 7：1 项（manifest.json description 文案残留"粉丝"字样）
- Task 8：2 项（两轮：多候选永久链接静默取错 → 假阳性告警）
- Task 11：1 项（缓存命中路径缺集成测试覆盖）
- Task 12：1 项（负数输入 truthy 陷阱未回落默认值）

本次 §8 四轴审查是在这些任务级修复全部完成之后，对**整个分支**（而非单任务 diff）做的横向复查，重点关注跨任务组合出的风险（比如 uid.js 的 extractMyUid 与 whitelist.js 的组合风险、likers.js 的 DOM 提取与 ui.js 的调用方组合风险）——这类问题在单任务审查里天然看不到，因为每次只审一个任务的 diff。

## 已知未修复的风险（明确记录，非疏漏）

**A.5 拉黑响应判据未经真实数据验证**：用户在 Task 2 校准阶段明确选择跳过对真实账号的拉黑响应采样（涉及不可逆操作）。`blockUid` 对 `already`/`ratelimited` 的识别依赖启发式正则，`CONSECUTIVE_FAIL_ABORT`（连续失败达到阈值即退避）是对这个风险的直接兜底，但不能完全替代真实数据验证。若后续用户愿意在小范围（如 1-2 个账号）做一次真实拉黑采样，应回填 `docs/observations.md` A.5 并相应校准判据正则。

## 回归验证

修复全部完成后跑 `node --test`：**64/64 通过，0 失败**（Task 12 完成时为 53 个，本次新增 11 个针对 9 项修复的回归测试）。
