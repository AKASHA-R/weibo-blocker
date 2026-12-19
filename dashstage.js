'use strict';
// 看板主视觉「粒子黑洞」：上半是 Node 可测的纯函数（节点布局、从流水里挑出新结果、曲线取点），
// 下半是画布引擎 createStage(canvas, opts) → { update(model), resize(), destroy(), vortex() }。
// 设计见 docs/superpowers/specs/2026-12-19-dashboard-v2-and-resume-design.md §5.2 第 2 项；
// 绘制移植自示意稿 dashboard-motion-v2.html 的 D 对象，但数据全部来自 model。
// 引擎不读存储、不算业务数字、不写任何 DOM 文字（数字面板由 dashboard.js 负责），画布文字只用 fillText。
// 粒子语义（反目标 X2）：亮的「实粒子」只由 newEvents 挑出的新结果触发（done/already 进洞，failed 红色折返，
// skipped 不发，第一次 update 不回放历史）；淡的「装饰粒子」只在 model.status==='running' 时从 state==='running' 的节点发。
// shim 不需要 self 分支：只有看板页面（dashboard.html）加载它，不进 service worker。
// 模块加载时不碰 window / document / requestAnimationFrame——这些只在 createStage 里取。
(function (root) {
  const MAX_NODES = 6;
  const MAX_BURST = 20;
  const MAX_PARTICLES = 400;
  const MAX_PULSES = 64;
  const PICK_RADIUS = 26;
  const DECOR_PER_SEC = 16;
  const REAL_STATUS = new Set(['done', 'already', 'failed']);
  const FONT = '-apple-system, "PingFang SC", "Microsoft YaHei", sans-serif';
  const TONES = {
    blue: { hex: '#2F5BEA', rgb: '47,91,234' },
    amber: { hex: '#E8A93A', rgb: '232,169,58' },
    red: { hex: '#D64545', rgb: '214,69,69' },
    gray: { hex: '#9AA3B2', rgb: '154,163,178' },
  };

  const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
  const isObj = (v) => v !== null && typeof v === 'object';

  // ───────── 纯函数 ─────────

  function stageNodes(rows, w, h) {
    const list = Array.isArray(rows) ? rows.filter(isObj) : [];
    const take = list.slice(0, MAX_NODES);
    const n = take.length;
    // x=168：标题画在节点左侧（右边缘 x-40），左边要留出 10 个字的位置（2026-12-19 任务 14）
    const nodes = take.map((row, i) => ({
      id: row.id,
      x: 168,
      y: n === 1 ? h / 2 : 56 + i * (h - 112) / (n - 1),
      row,
    }));
    return { nodes, more: Math.max(0, list.length - MAX_NODES) };
  }

  function orbitCount(row) {
    const r = isObj(row) ? row : {};
    return Math.max(0, Math.min(46, Math.ceil((num(r.pending) + num(r.resumable)) / 4)));
  }

  function newEvents(events, seenAt) {
    const list = Array.isArray(events) ? events.filter((e) => isObj(e) && Number.isFinite(e.at)) : [];
    let max = seenAt == null ? 0 : num(seenAt);
    for (const e of list) if (e.at > max) max = e.at;
    if (seenAt == null) return { fresh: [], seenAt: max };
    const fresh = list
      .filter((e) => e.at > seenAt && REAL_STATUS.has(e.status))
      .sort((a, b) => a.at - b.at)
      .slice(-MAX_BURST);
    return { fresh, seenAt: max };
  }

  function curvePoint(n, v, u) {
    const x1 = n.x + (v.x - n.x) * 0.5, y1 = n.y;
    const x2 = v.x - (v.x - n.x) * 0.4, y2 = v.y + (n.y - v.y) * 0.2;
    const m = 1 - u;
    return [
      m * m * m * n.x + 3 * m * m * u * x1 + 3 * m * u * u * x2 + u * u * u * v.x,
      m * m * m * n.y + 3 * m * m * u * y1 + 3 * m * u * u * y2 + u * u * u * v.y,
    ];
  }

  function truncate(text, max = 12) {
    if (text == null) return '';
    const chars = Array.from(String(text));
    return chars.length > max ? chars.slice(0, max).join('') + '…' : chars.join('');
  }

  // 节点标题：先按字数截（最多 max 个字），量出来比 maxWidth 宽就继续往少里截。
  // 标题右对齐、右边缘固定，全是汉字的长昵称 10 个字会伸出画布左边（任务 14 截图实测）；measure 量不出宽度时只按字数截
  function fitTitle(text, max, maxWidth, measure) {
    let s = truncate(text, max);
    const chars = Array.from(text == null ? '' : String(text));
    let k = Math.min(max, chars.length);
    while (k > 1 && num(measure(s)) > maxWidth) {
      k--;
      s = chars.slice(0, k).join('') + '…';
    }
    return s;
  }

  function toneOf(row) {
    if (row.state === 'waiting') return TONES.gray;
    return TONES[row.tone] || TONES.blue;
  }

  // ───────── 画布引擎（仅浏览器；Node 里可用桩画布） ─────────

  function createStage(canvas, opts) {
    const o = opts || {};
    const reduced = !!o.reducedMotion;
    const raf = o.raf || (typeof requestAnimationFrame === 'function' ? requestAnimationFrame : null);
    const caf = o.caf || (typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame : null);
    const dpr = Math.min(2, num(o.dpr) || (typeof devicePixelRatio === 'number' ? devicePixelRatio : 1) || 1);
    const g = canvas.getContext('2d');
    const rand = (a, b) => a + Math.random() * (b - a);

    let W = 0, H = 0, vx = 0, vy = 0;
    let model = { status: 'idle', rows: [], selectedId: null, events: [] };
    let hasModel = false;
    let nodes = [], more = 0;
    const phase = new Map(); // 节点绕行点的相位按任务 id 保留，重排不跳
    let seenAt = null;
    const parts = [], pulses = [];
    let clock = 0, decorAcc = 0, last = null, rafId = null, destroyed = false;
    let rings = 0, bounces = 0, absorbed = 0; // 仅供 _debug：进洞光环数、失败折返红圈数（都在 pulse() 里计）、进洞粒子总数

    function measure() {
      const r = canvas.getBoundingClientRect();
      W = num(r && r.width); H = num(r && r.height);
      canvas.width = Math.round(W * dpr);
      canvas.height = Math.round(H * dpr);
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      vx = W < 900 ? W * 0.5 : W * 0.52;
      vy = H / 2;
    }

    function layout() {
      const r = stageNodes(model.rows, W, H);
      more = r.more;
      nodes = r.nodes.map((n) => {
        if (!phase.has(n.id)) phase.set(n.id, Math.random() * 6);
        return { ...n, ph: phase.get(n.id), tone: toneOf(n.row) };
      });
    }

    function emit(node, bad, real, wait) {
      if (parts.length >= MAX_PARTICLES) {
        const i = parts.findIndex((p) => !p.real);
        parts.splice(i >= 0 ? i : 0, 1);
      }
      parts.push({ from: node.id, n: { x: node.x, y: node.y }, u: 0, sp: rand(0.55, 0.95), bad, real, wait: wait || 0, off: rand(-34, 34), a: 0, r: 0, trail: [], back: false, spiral: false });
    }

    function pulse(p) {
      if (p.red) bounces++; else rings++;
      if (pulses.length >= MAX_PULSES) pulses.shift();
      pulses.push(p);
    }

    function draw(dt) {
      g.clearRect(0, 0, W, H);
      if (W <= 0 || H <= 0) return;
      const status = model.status;
      clock += dt * 1000 * (status === 'running' ? 1 : 0.25);
      const t = clock;
      const v = { x: vx, y: vy };

      // 流场线
      for (let i = 0; i < 16; i++) {
        g.beginPath();
        g.strokeStyle = `rgba(47,91,234,${0.05 + 0.03 * Math.sin(t / 900 + i)})`;
        g.lineWidth = 1;
        for (let x = 0; x <= W; x += 18) {
          const pull = Math.exp(-Math.pow((x - vx) / 260, 2));
          const y0 = H * (i + 0.5) / 16;
          const y = y0 + (vy - y0) * pull * 0.55 + Math.sin(x / 90 + t / 1300 + i * 0.7) * 9;
          if (x) g.lineTo(x, y); else g.moveTo(x, y);
        }
        g.stroke();
      }

      // 装饰粒子：只在运行中、只从正在跑的节点发
      const runNode = status === 'running' ? nodes.find((n) => n.row.state === 'running') : null;
      if (runNode && dt > 0) {
        decorAcc += dt * DECOR_PER_SEC;
        while (decorAcc >= 1) { decorAcc -= 1; emit(runNode, false, false, 0); }
      } else decorAcc = 0;

      // 节点 → 黑洞连线
      for (const n of nodes) {
        const running = n.row.state === 'running';
        g.beginPath(); g.moveTo(n.x, n.y);
        for (let u = 0.04; u <= 1; u += 0.04) { const [x, y] = curvePoint(n, v, u); g.lineTo(x, y); }
        g.setLineDash([3, 9]); g.lineDashOffset = -t / (running ? 18 : 90);
        g.strokeStyle = n.tone.hex + (running ? 'AA' : '44'); g.lineWidth = 1.4; g.stroke(); g.setLineDash([]);
      }

      // 粒子与拖尾
      for (let i = parts.length - 1; i >= 0; i--) {
        const p = parts[i];
        if (p.wait > 0) { p.wait -= dt; continue; }
        let x, y;
        if (p.spiral) {
          p.a += dt * (5 + 60 / (p.r + 8)); p.r -= dt * 95;
          x = vx + Math.cos(p.a) * p.r; y = vy + Math.sin(p.a) * p.r * 0.92;
          if (p.r <= 6) { parts.splice(i, 1); absorbed++; if (p.real) pulse({ r: 80, a: 1 }); continue; }
        } else {
          p.u += dt * p.sp * (p.back ? -1.3 : 1);
          [x, y] = curvePoint(p.n, v, Math.max(0, p.u));
          y += p.off * Math.sin(Math.PI * Math.max(0, p.u));
          if (p.bad && !p.back && p.u > 0.62) { p.back = true; pulse({ r: 4, a: 0.9, x, y, red: true }); }
          if (p.back && p.u <= 0) { parts.splice(i, 1); continue; }
          if (p.u >= 1) { p.spiral = true; p.r = 150; p.a = Math.atan2(y - vy, x - vx); }
        }
        p.trail.push([x, y]); if (p.trail.length > 14) p.trail.shift();
        const col = p.bad ? TONES.red.rgb : p.spiral ? '124,92,245' : TONES.blue.rgb;
        g.beginPath();
        p.trail.forEach(([tx, ty], k) => (k ? g.lineTo(tx, ty) : g.moveTo(tx, ty)));
        g.strokeStyle = `rgba(${col},${p.real ? 0.35 : 0.18})`; g.lineWidth = p.real ? 2.4 : 1.2; g.stroke();
        g.beginPath(); g.arc(x, y, p.real ? 4.2 : 2.4, 0, 7);
        g.fillStyle = p.real ? `rgb(${col})` : `rgba(${col},.55)`; g.fill();
      }

      // 黑洞：七层反向旋转的弧线（暂停时琥珀色）、三条旋臂、渐变圆盘
      const paused = status === 'paused';
      for (let k = 0; k < 7; k++) {
        const r = 92 + k * 13, dir = k % 2 ? -1 : 1, a0 = dir * t / (600 + k * 260);
        g.beginPath(); g.arc(vx, vy, r, a0, a0 + 1.2 + k * 0.35);
        const rgb = paused ? (k % 2 ? '214,140,30' : TONES.amber.rgb) : (k % 2 ? '124,92,245' : TONES.blue.rgb);
        g.strokeStyle = `rgba(${rgb},${0.8 - k * 0.08})`; g.lineWidth = 3.4 - k * 0.3;
        g.setLineDash(k % 3 === 0 ? [2, 6] : []); g.stroke(); g.setLineDash([]);
      }
      for (let arm = 0; arm < 3; arm++) {
        for (let k = 0; k < 46; k++) {
          const th = k * 0.21 + arm * 2.094 + t / 700, r = 8 + k * 3.9;
          g.beginPath(); g.arc(vx + Math.cos(th) * r, vy + Math.sin(th) * r * 0.92, 1.9, 0, 7);
          g.fillStyle = `rgba(124,92,245,${0.75 - k * 0.014})`; g.fill();
        }
      }
      const br = 76 + Math.sin(t / 500) * 3;
      const gr = g.createRadialGradient(vx - 14, vy - 16, 6, vx, vy, br);
      gr.addColorStop(0, '#5B6CF5'); gr.addColorStop(1, '#3B2A9E');
      g.beginPath(); g.arc(vx, vy, br, 0, 7); g.fillStyle = gr;
      g.shadowColor = 'rgba(79,70,229,.5)'; g.shadowBlur = 30; g.fill(); g.shadowBlur = 0;

      // 光环（实粒子进洞、失败折返）
      for (let i = pulses.length - 1; i >= 0; i--) {
        const p = pulses[i];
        p.r += dt * (p.red ? 60 : 190); p.a -= dt * 1.5;
        if (p.a <= 0) { pulses.splice(i, 1); continue; }
        g.beginPath(); g.arc(p.x == null ? vx : p.x, p.y == null ? vy : p.y, p.r, 0, 7);
        g.strokeStyle = `rgba(${p.red ? TONES.red.rgb : '124,92,245'},${p.a})`; g.lineWidth = 2.5; g.stroke();
      }

      // 节点
      g.textBaseline = 'middle';
      for (const n of nodes) {
        const row = n.row, tone = n.tone, resumable = num(row.resumable) > 0;
        const dots = orbitCount(row);
        for (let j = 0; j < dots; j++) {
          // 轨道半径 23–28，封顶 28：6 个节点时间距约 65px，相邻两圈（2×28）之间仍留 8px 以上，压不到别的节点和标题
          const a = j * 2.4 + t / (1500 + j * 37) + n.ph, r = 24 + (j % 5) * 0.75 + Math.sin(t / 400 + j);
          g.beginPath(); g.arc(n.x + Math.cos(a) * r, n.y + Math.sin(a) * r, 1.7, 0, 7);
          g.fillStyle = resumable ? 'rgba(232,169,58,.8)' : 'rgba(154,163,178,.8)'; g.fill();
        }
        if (resumable) {
          g.beginPath(); g.arc(n.x, n.y, 21, 0, 7); g.setLineDash([4, 5]); g.lineDashOffset = t / 60;
          g.strokeStyle = TONES.amber.hex; g.lineWidth = 2; g.stroke(); g.setLineDash([]);
        }
        if (model.selectedId != null && row.id === model.selectedId) {
          g.beginPath(); g.arc(n.x, n.y, 25, 0, 7); g.strokeStyle = tone.hex; g.lineWidth = 2; g.stroke();
        }
        const pct = Math.max(0, Math.min(100, num(row.percent))) / 100;
        g.beginPath(); g.arc(n.x, n.y, 15, 0, 7); g.fillStyle = '#fff'; g.fill();
        g.strokeStyle = '#E6E8EE'; g.lineWidth = 4; g.stroke();
        g.beginPath(); g.arc(n.x, n.y, 15, -Math.PI / 2, -Math.PI / 2 + pct * 6.283);
        g.strokeStyle = tone.hex; g.lineWidth = 4; g.stroke();
        if (row.state === 'running') {
          const pr = 20 + (t / 16 % 22);
          g.beginPath(); g.arc(n.x, n.y, pr, 0, 7);
          g.strokeStyle = `rgba(${tone.rgb},${1 - (pr - 20) / 22})`; g.lineWidth = 1.5; g.stroke();
        }
        // 标题在节点左侧、与节点垂直居中、右对齐，右边缘在 n.x - 40（绕行圈之外）；画完恢复原对齐设置
        const align = g.textAlign, base = g.textBaseline;
        g.font = `600 12px ${FONT}`; g.fillStyle = '#1F2937'; g.textAlign = 'right'; g.textBaseline = 'middle';
        const room = n.x - 40 - 8;   // 左边留 8px
        g.fillText(fitTitle(row.title, 10, room, (s) => { const m = g.measureText(s); return m && m.width; }), n.x - 40, n.y);
        g.textAlign = align; g.textBaseline = base;
        g.font = `11px ${FONT}`; g.fillStyle = tone.hex; g.textAlign = 'center';
        g.fillText(String(Math.round(pct * 100)), n.x, n.y + 0.5);
      }
      if (more > 0) {
        g.font = `12px ${FONT}`; g.fillStyle = '#6B7280'; g.textAlign = 'left';
        g.fillText(`另有 ${more} 个任务`, 16, H - 16);
      }
    }

    function frame(now) {
      rafId = null;
      if (destroyed) return;
      const dt = Number.isFinite(now) && last != null ? Math.max(0, Math.min(0.05, (now - last) / 1000)) : 1 / 60;
      if (Number.isFinite(now)) last = now;
      draw(dt);
      schedule();
    }

    function schedule() {
      if (destroyed || reduced || rafId != null || !raf) return;
      rafId = raf(frame);
    }

    function update(next) {
      if (destroyed) return;
      const m = isObj(next) ? next : {};
      model = {
        status: m.status,
        rows: Array.isArray(m.rows) ? m.rows : [],
        selectedId: m.selectedId == null ? null : m.selectedId,
        events: Array.isArray(m.events) ? m.events : [],
      };
      hasModel = true;
      layout();
      const r = newEvents(model.events, seenAt);
      seenAt = r.seenAt;
      if (!reduced) {
        r.fresh.forEach((e, k) => {
          if (e.taskId == null) return;
          const node = nodes.find((n) => n.id === e.taskId);
          if (node) emit(node, e.status === 'failed', true, k * 0.06);
        });
        schedule();
      } else draw(0);
    }

    function resize() {
      if (destroyed) return;
      measure();
      layout();
      if (reduced && hasModel) draw(0);
    }

    function hit(e) {
      const r = canvas.getBoundingClientRect() || {};
      const x = num(e && e.clientX) - num(r.left), y = num(e && e.clientY) - num(r.top);
      return nodes.find((n) => n.id != null && Math.hypot(n.x - x, n.y - y) <= PICK_RADIUS) || null;
    }
    function onClick(e) { const n = hit(e); if (n && typeof o.onPick === 'function') o.onPick(n.id); }
    function onMove(e) { if (canvas.style) canvas.style.cursor = hit(e) ? 'pointer' : ''; }

    // 换账号等场合：丢掉所有粒子（含还在排队的实粒子）与光环，以及当前模型与节点（下一次 update 之前画空场、
    // 不发装饰粒子、点不中旧节点）；下一次 update 按第一次处理（不回放历史）。不停帧循环；destroy 之后调用也安全。
    function reset() {
      parts.length = 0; pulses.length = 0;
      decorAcc = 0;
      seenAt = null;
      model = { status: 'idle', rows: [], selectedId: null, events: [] };
      hasModel = false;
      nodes = []; more = 0;
      if (canvas.style) canvas.style.cursor = '';
    }

    function destroy() {
      if (destroyed) return;
      destroyed = true;
      if (rafId != null && caf) caf(rafId);
      rafId = null;
      canvas.removeEventListener('click', onClick);
      canvas.removeEventListener('mousemove', onMove);
      parts.length = 0; pulses.length = 0;
    }

    measure();
    canvas.addEventListener('click', onClick);
    canvas.addEventListener('mousemove', onMove);

    return {
      update,
      reset,
      resize,
      destroy,
      vortex: () => ({ x: vx, y: vy }),
      // 仅供测试
      _debug: () => ({
        particles: parts.length,
        real: parts.filter((p) => p.real).length,
        list: parts.map((p) => ({ from: p.from, real: p.real, bad: p.bad })),
        pulses: pulses.length,
        rings,
        bounces,
        absorbed,
      }),
    };
  }

  const api = { MAX_NODES, MAX_BURST, MAX_PARTICLES, stageNodes, orbitCount, newEvents, curvePoint, truncate, fitTitle, createStage };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else Object.assign(root, api);
})(typeof window !== 'undefined' ? (window.WB = window.WB || {}) : {});
