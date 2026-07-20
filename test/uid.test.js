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
  const win = { $CONFIG: { uid: '1112222', oid: '9992222' } };
  assert.strictEqual(extractMyUid(win, fakeDoc()), '1112222');
});

test('extractMyUid 主来源（$CONFIG.uid）缺失时返回 null，即便 DOM 里存在 /u/ 链接也不应被当成我的 UID（防止误取第三方 UID 建错白名单）', () => {
  const win = { $CONFIG: { oid: '9992222' } };  // 只有 oid（目标），没有 uid
  // 页面上存在一个 /u/ 链接（可能是被查看博主本人、@提及第三方等），不应被当作"我的主页"链接兜底
  const doc = { querySelector: (s) => s.includes('/u/') ? { getAttribute: () => '/u/2222222' } : null };
  assert.strictEqual(extractMyUid(win, doc), null);
});

test('extractMyUid 全失败返回 null', () => {
  assert.strictEqual(extractMyUid({}, { querySelector: () => null }), null);
});

function fakeDocWithBridgeAttr(attrValue) {
  return {
    documentElement: {
      getAttribute: (name) => (name === 'data-wb-my-uid' ? attrValue : null),
    },
  };
}

test('extractMyUid：隔离世界下 window.$CONFIG 不可见时，从 config-bridge.js 转写的 data-wb-my-uid 属性兜底取值（2026-07-20 真机实测）', () => {
  const win = {}; // 隔离世界下 window.$CONFIG === undefined
  assert.strictEqual(extractMyUid(win, fakeDocWithBridgeAttr('8100000001')), '8100000001');
});

test('extractMyUid：DOM 兜底属性格式不合法（非 7-12 位纯数字）时仍返回 null', () => {
  const win = {};
  assert.strictEqual(extractMyUid(win, fakeDocWithBridgeAttr('not-a-uid')), null);
});

test('extractMyUid：$CONFIG.uid 命中时优先于 DOM 兜底属性', () => {
  const win = { $CONFIG: { uid: '1112222' } };
  assert.strictEqual(extractMyUid(win, fakeDocWithBridgeAttr('9999999999')), '1112222');
});
