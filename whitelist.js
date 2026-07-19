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
