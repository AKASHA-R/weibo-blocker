'use strict';

// ─── helpers ────────────────────────────────────────────────────────────────

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function getXsrfToken() {
  const match = document.cookie.match(/(?:^|;\s*)XSRF-TOKEN=([^;]+)/);
  return match ? decodeURIComponent(match[1]) : '';
}

// ─── UID extraction ──────────────────────────────────────────────────────────

function extractUidFromPage() {
  // 1. URL /u/<uid> — most reliable, works immediately
  const urlMatch = location.pathname.match(/\/u\/(\d{7,12})/);
  if (urlMatch) return urlMatch[1];

  // 2. $CONFIG.oid = profile page owner (NOT the logged-in user)
  try {
    const cfg = window.$CONFIG;
    if (cfg?.oid && /^\d{7,12}$/.test(String(cfg.oid))) return String(cfg.oid);
    // page_id format: "1005051234567890" — strip 6-char type prefix to get UID
    if (cfg?.page_id) {
      const stripped = String(cfg.page_id).replace(/^\d{6}/, '');
      if (/^\d{7,12}$/.test(stripped)) return stripped;
    }
  } catch (e) {}

  // 3. Inline script scan for "oid" (profile-owner specific, unlike generic "id")
  for (const s of document.querySelectorAll('script:not([src])')) {
    const m = s.textContent.match(/"oid":"?(\d{7,12})"?/);
    if (m) return m[1];
  }

  // 4. Profile-specific DOM attribute
  const node = document.querySelector('[data-uid]');
  if (node) return node.dataset.uid;

  return null;
}

// ─── API calls ───────────────────────────────────────────────────────────────

async function weiboGet(path) {
  const res = await fetch(`https://weibo.com${path}`, {
    credentials: 'include',
    headers: {
      'X-Requested-With': 'XMLHttpRequest',
      'Accept': 'application/json, text/plain, */*',
    },
  });
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch (e) {
    console.error('[WB] weiboGet parse error, got HTML?', text.slice(0, 200));
    throw new Error('接口返回非JSON，可能未登录或被限流');
  }
}

async function fetchFollowers(uid, onProgress) {
  const uids = [];
  let cursor = 0;
  while (true) {
    const resp = await weiboGet(
      `/ajax/friendships/followers?uid=${uid}&count=20&cursor=${cursor}`
    );
    const payload = resp?.data ?? resp;
    const users = payload?.users;
    if (!users || users.length === 0) break;
    users.forEach(u => uids.push(u.id));
    onProgress(`正在抓取粉丝列表… 已获取 ${uids.length} / ${payload.total_number ?? '?'} 人`);
    const next = payload?.next_cursor;
    if (!next || next <= cursor) break;
    cursor = next;
    await sleep(800);
  }
  return uids;
}

async function fetchFollowing(uid, onProgress) {
  const uids = [];
  let cursor = 0;
  while (true) {
    const resp = await weiboGet(
      `/ajax/friendships/friends?uid=${uid}&count=20&cursor=${cursor}`
    );
    const payload = resp?.data ?? resp;
    const users = payload?.users;
    if (!users || users.length === 0) break;
    users.forEach(u => uids.push(u.id));
    onProgress(`正在抓取关注列表… 已获取 ${uids.length} / ${payload.total_number ?? '?'} 人`);
    const next = payload?.next_cursor;
    if (!next || next <= cursor) break;
    cursor = next;
    await sleep(800);
  }
  return uids;
}

async function blockUid(uid) {
  const token = getXsrfToken();
  const body = new URLSearchParams({ uid, status: '1', interact: '1', follow: '1' });
  const res = await fetch('/ajax/statuses/filterUser', {
    method: 'POST',
    credentials: 'include',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'X-XSRF-TOKEN': token,
      'X-Requested-With': 'XMLHttpRequest',
      'client-version': '3.0.0',
    },
    body: body.toString(),
  });
  const data = await res.json();
  return data?.ok === 1;
}

async function blockAll(ids, onProgress) {
  let success = 0;
  let fail = 0;
  for (let i = 0; i < ids.length; i++) {
    try {
      const ok = await blockUid(ids[i]);
      ok ? success++ : fail++;
    } catch (_) {
      fail++;
    }
    onProgress(i + 1, ids.length, success, fail);
    await sleep(1500);
  }
  return { success, fail };
}

// ─── Panel UI ────────────────────────────────────────────────────────────────

function createPanel() {
  const panel = document.createElement('div');
  panel.id = 'wb-blocker-panel';
  panel.style.cssText = [
    'position:fixed',
    'top:80px',
    'right:20px',
    'z-index:99999',
    'width:220px',
    'background:#fff',
    'border:1px solid #ddd',
    'border-radius:10px',
    'box-shadow:0 4px 20px rgba(0,0,0,.15)',
    'font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif',
    'font-size:13px',
    'color:#333',
    'user-select:none',
  ].join(';');

  // Header (drag handle)
  const header = document.createElement('div');
  header.style.cssText = [
    'display:flex',
    'justify-content:space-between',
    'align-items:center',
    'padding:10px 12px',
    'background:#f7f7f7',
    'border-bottom:1px solid #eee',
    'border-radius:10px 10px 0 0',
    'cursor:move',
    'font-weight:600',
    'font-size:14px',
  ].join(';');
  header.innerHTML = '<span>🚫 批量屏蔽</span>';

  const closeBtn = document.createElement('button');
  closeBtn.textContent = '✕';
  closeBtn.style.cssText = [
    'border:none',
    'background:none',
    'cursor:pointer',
    'font-size:15px',
    'color:#888',
    'padding:0',
    'line-height:1',
  ].join(';');
  closeBtn.addEventListener('click', () => panel.remove());
  header.appendChild(closeBtn);

  // Body
  const body = document.createElement('div');
  body.style.cssText = 'padding:12px;';

  const btnFollow = document.createElement('button');
  btnFollow.textContent = '屏蔽 TA 的所有关注';
  btnFollow.style.cssText = makeButtonStyle('#ff8140');

  const btnFan = document.createElement('button');
  btnFan.textContent = '屏蔽 TA 的所有粉丝';
  btnFan.style.cssText = makeButtonStyle('#e6162d');

  const status = document.createElement('div');
  status.style.cssText = 'margin-top:10px;font-size:12px;color:#888;min-height:18px;word-break:break-all;';

  const progressWrap = document.createElement('div');
  progressWrap.style.cssText = [
    'margin-top:8px',
    'height:4px',
    'background:#eee',
    'border-radius:2px',
    'overflow:hidden',
    'display:none',
  ].join(';');

  const progressBar = document.createElement('div');
  progressBar.style.cssText = 'height:100%;width:0%;background:#e6162d;transition:width .2s;';
  progressWrap.appendChild(progressBar);

  body.append(btnFollow, btnFan, status, progressWrap);
  panel.append(header, body);

  // Button handlers
  function setButtons(disabled) {
    btnFollow.disabled = disabled;
    btnFan.disabled = disabled;
    btnFollow.style.opacity = disabled ? '0.5' : '1';
    btnFan.style.opacity = disabled ? '0.5' : '1';
    btnFollow.style.cursor = disabled ? 'not-allowed' : 'pointer';
    btnFan.style.cursor = disabled ? 'not-allowed' : 'pointer';
  }

  async function runBlock(fetchFn) {
    const uid = extractUidFromPage();
    if (!uid) {
      status.textContent = '❌ 无法获取用户 UID，请刷新后重试';
      return;
    }
    setButtons(true);
    progressWrap.style.display = 'block';
    progressBar.style.width = '0%';

    let allIds;
    try {
      status.textContent = '正在获取用户列表…';
      allIds = await fetchFn(uid, msg => { status.textContent = msg; });
    } catch (err) {
      status.textContent = `❌ ${err.message}`;
      setButtons(false);
      return;
    }

    if (allIds.length === 0) {
      status.textContent = '未找到任何用户';
      setButtons(false);
      return;
    }

    status.textContent = `开始屏蔽 ${allIds.length} 人…`;
    const { success, fail } = await blockAll(allIds, (done, total, s, f) => {
      progressBar.style.width = `${(done / total) * 100}%`;
      status.textContent = `屏蔽中 ${done}/${total}（成功 ${s} 失败 ${f}）`;
    });

    progressBar.style.width = '100%';
    status.textContent = `✅ 完成！成功 ${success} 人，失败 ${fail} 人`;
    setButtons(false);
  }

  btnFollow.addEventListener('click', () => runBlock(fetchFollowing));
  btnFan.addEventListener('click', () => runBlock(fetchFollowers));

  // Drag
  let dragging = false;
  let startX, startY, startLeft, startTop;

  header.addEventListener('mousedown', e => {
    if (e.target === closeBtn) return;
    dragging = true;
    startX = e.clientX;
    startY = e.clientY;
    const rect = panel.getBoundingClientRect();
    startLeft = rect.left;
    startTop = rect.top;
    e.preventDefault();
  });

  document.addEventListener('mousemove', e => {
    if (!dragging) return;
    const dx = e.clientX - startX;
    const dy = e.clientY - startY;
    panel.style.left = `${startLeft + dx}px`;
    panel.style.top = `${startTop + dy}px`;
    panel.style.right = 'auto';
  });

  document.addEventListener('mouseup', () => { dragging = false; });

  return panel;
}

function makeButtonStyle(bg) {
  return [
    `background:${bg}`,
    'color:#fff',
    'border:none',
    'border-radius:6px',
    'padding:9px 0',
    'width:100%',
    'cursor:pointer',
    'font-size:13px',
    'font-weight:600',
    'display:block',
    'margin-bottom:8px',
  ].join(';');
}

// ─── Injection logic ─────────────────────────────────────────────────────────

const SKIP_PATHS = /^\/(hot|search|discover|notifications|messages|setting)/;

function isProfilePage() {
  const p = location.pathname;
  if (p === '/') return false;
  if (SKIP_PATHS.test(p)) return false;
  return true;
}

function injectPanel() {
  if (!isProfilePage()) return;
  if (document.getElementById('wb-blocker-panel')) return;

  // Wait up to 5s for UID to appear in DOM before creating the panel
  let timer;
  const obs = new MutationObserver(() => {
    if (extractUidFromPage()) {
      obs.disconnect();
      clearTimeout(timer);
      if (!document.getElementById('wb-blocker-panel')) {
        document.body.appendChild(createPanel());
      }
    }
  });
  obs.observe(document.body, { childList: true, subtree: true });
  timer = setTimeout(() => {
    obs.disconnect();

    if (!document.getElementById('wb-blocker-panel') && extractUidFromPage()) {
      document.body.appendChild(createPanel());
    }
  }, 5000);

  // If UID already present, inject immediately
  if (extractUidFromPage()) {
    obs.disconnect();
    clearTimeout(timer);
    document.body.appendChild(createPanel());
  }
}

// ─── SPA route change detection ──────────────────────────────────────────────

function onRouteChange() {
  const existing = document.getElementById('wb-blocker-panel');
  if (existing) existing.remove();
  setTimeout(injectPanel, 1000);
}

// Intercept history API — the only reliable way to catch SPA navigation
const _origPush = history.pushState.bind(history);
const _origReplace = history.replaceState.bind(history);

history.pushState = function (...args) {
  _origPush(...args);
  onRouteChange();
};

history.replaceState = function (...args) {
  _origReplace(...args);
  onRouteChange();
};

window.addEventListener('popstate', onRouteChange);

// Initial injection
injectPanel();
