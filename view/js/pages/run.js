// P3 执行调试：运行、暂停、单步、复位与断点（UC03、UC07）
import { esc } from '../main.js';

export default {
  id: 'run',
  title: '执行调试',
  async onEnter(ctx) {
    try {
      const st = await ctx.api.send('run.status', {});
      ctx.store.dispatch({ type: 'run', value: { state: st.state, seq: st.seq, pc: st.pc, hasImage: st.hasImage, reason: st.reason, traceId: st.traceId, tracing: st.tracing } });
      if (st.hasImage) await refresh(ctx);
    } catch (e) { /* 未装载时正常 */ }
  },
  render(s) {
    const snap = s.snap;
    const run = s.run;
    const changed = new Set((snap && snap.changed) || []);
    const regs = snap ? snap.snapshot.regs : [];
    const dis = snap ? snap.disasm : [];
    const hist = run.history || [];
    return `
    <div class="page">
      <div class="panel">
        <div class="panel-head">
          <button class="btn primary" data-act="run:start" ${run.state === 'RUNNING' ? 'disabled' : ''}>运行</button>
          <button class="btn" data-act="run:pause" ${run.state !== 'RUNNING' ? 'disabled' : ''}>暂停</button>
          <button class="btn" data-act="run:step">单步</button>
          <button class="btn" data-act="run:reset">复位</button>
          <span style="width:8px"></span>
          <span class="badge ${stateBadge(run.state)}">${esc(run.state)}</span>
          <span class="mono dim">seq ${run.seq || 0}</span>
          <span class="mono dim">pc 0x${Number(run.pc || 0).toString(16)}</span>
          <span class="right">
            <span class="mono dim">${run.traceId ? esc(run.traceId.slice(0, 22)) : '未记录轨迹'}</span>
            <button class="btn mini" data-act="run:refresh">刷新快照</button>
          </span>
        </div>
      </div>

      <div class="grid" style="grid-template-columns: 320px 1fr 360px; min-height:0; flex:1;">
        <div class="panel">
          <div class="panel-head">寄存器 <span class="sub">调用约定分组</span><span class="right"><span class="badge">32 项</span></span></div>
          <div class="panel-body scroll">
            ${regs.length ? `<div class="reg-grid">${regs.map((r) => `
              <div class="reg ${changed.has(r.idx) ? 'changed' : ''} ${snap && snap.snapshot.pc === (r.value >>> 0) ? '' : ''}">
                <span class="n">${esc(r.abi)}</span><span class="v">${(r.value >>> 0).toString(16).padStart(8, '0')}</span>
              </div>`).join('')}</div>` : '<div class="empty"><div class="big">尚无现场</div><div>先汇编并运行程序</div></div>'}
            ${snap ? `<div class="split-h"></div><div class="kv">
              <div class="k">pc</div><div class="v acc-text">0x${snap.snapshot.pc.toString(16)}</div>
              <div class="k">sp</div><div class="v">0x${(snap.snapshot.regs[2].value >>> 0).toString(16)}</div>
              <div class="k">cycle</div><div class="v">${snap.snapshot.csr.cycle}</div>
              <div class="k">instret</div><div class="v">${snap.snapshot.csr.instret}</div>
            </div>` : ''}
          </div>
        </div>

        <div class="panel">
          <div class="panel-head">反汇编 <span class="sub">点序号列设断点</span>
            <span class="right">${(s.bp || []).length ? `<span class="badge err">${(s.bp || []).length} 个断点</span>` : '<span class="badge">无断点</span>'}</span>
          </div>
          <div class="panel-body flush scroll">
            ${dis.length ? `<div class="disasm">${dis.map((r) => {
              const isPc = snap && r.addr === (snap.snapshot.pc >>> 0);
              const isBp = (s.bp || []).some((b) => b.kind === 'pc' && b.addr === r.addr);
              return `<div class="ln ${isPc ? 'pc' : ''}" data-act="run:bp" data-addr="${r.addr}">
                <span class="bp">${isBp ? '●' : ''}</span>
                <span class="addr">${r.addr.toString(16).padStart(4, '0')}</span>
                <span class="word">${r.hex || (r.word >>> 0).toString(16).padStart(8, '0')}</span>
                <span class="txt">${esc(r.text)}</span>
              </div>`;
            }).join('')}</div>` : '<div class="empty"><div class="big">没有可显示的反汇编</div><div>装载程序后显示 pc 附近 16 条</div></div>'}
          </div>
        </div>

        <div class="stack fill">
          <div class="panel fill" style="min-height:0">
            <div class="panel-head">内存 <span class="sub">按页读取</span>
              <span class="right">
                <button class="btn mini" data-act="run:page" data-dir="-1">上页</button>
                <button class="btn mini" data-act="run:page" data-dir="1">下页</button>
              </span>
            </div>
            <div class="panel-body flush scroll">
              ${snap && snap.page ? `<div class="hex">${snap.page.rows.map((r) => `<div class="row"><span class="addr">${r.addr.toString(16).padStart(8, '0')}</span>  ${r.hex.map((b) => `<span class="b">${b}</span>`).join('')}<span class="ascii">${esc(r.ascii)}</span></div>`).join('')}</div>`
        : '<div class="empty"><div>尚无内存视图</div></div>'}
            </div>
          </div>
          <div class="panel h-200">
            <div class="panel-head">波形 <span class="sub">pc 随退休序</span>
              <span class="right"><span class="badge info">${hist.length} 点</span></span>
            </div>
            <div class="panel-body">
              <div class="wave-box"><canvas id="wave" width="640" height="120"></canvas></div>
              <div class="hint" style="margin-top:6px">${run.reason ? '停下原因：' + esc(run.reason.text) : '运行后显示 pc 轨迹'}</div>
            </div>
          </div>
        </div>
      </div>
    </div>`;
  },
  afterRender(s) {
    const c = document.getElementById('wave');
    if (c) drawWave(c, (s.run.history || []));
  },
  actions: {
    'run:start': async (t, e, ctx) => {
      try {
        const a = await ctx.api.send('run.start', { trace: true, chunk: 200, demo: true });
        ctx.store.dispatch({ type: 'run', value: { state: 'RUNNING', traceId: a.traceId, hasImage: true, history: [] } });
        ctx.toast('info', `已受理 ${a.jobId.slice(0, 8)}，按 200 条一批推进`);
      } catch (err) { ctx.fail(err, '运行'); }
    },
    'run:pause': async (t, e, ctx) => {
      try {
        const r = await ctx.api.send('run.pause', {});
        ctx.store.dispatch({ type: 'run', value: { state: r.state } });
        await refresh(ctx);
      } catch (err) { ctx.fail(err, '暂停'); }
    },
    'run:step': async (t, e, ctx) => {
      try {
        const r = await ctx.api.send('run.step', {});
        ctx.store.dispatch({ type: 'run', value: { state: r.state, seq: r.seq, pc: r.pc } });
        await refresh(ctx);
      } catch (err) { ctx.fail(err, '单步'); }
    },
    'run:reset': async (t, e, ctx) => {
      try {
        const r = await ctx.api.send('run.reset', {});
        ctx.store.dispatch({ type: 'run', value: { state: r.state, seq: 0, pc: r.pc, history: [] } });
        await refresh(ctx);
      } catch (err) { ctx.fail(err, '复位'); }
    },
    'run:refresh': async (t, e, ctx) => { await refresh(ctx); },
    'run:bp': async (t, e, ctx) => {
      const addr = Number(t.dataset.addr);
      const s = ctx.store.get();
      const hit = (s.bp || []).find((b) => b.kind === 'pc' && b.addr === addr);
      try {
        if (hit) await ctx.api.send('bp.remove', { id: hit.id });
        else await ctx.api.send('bp.set', { kind: 'pc', addr });
        const b = await ctx.api.send('bp.list', {});
        ctx.store.dispatch({ type: 'bp', value: b.items });
      } catch (err) { ctx.fail(err, '断点'); }
    },
    'run:page': async (t, e, ctx) => {
      const s = ctx.store.get();
      if (!s.snap || !s.snap.page) return;
      const dir = Number(t.dataset.dir);
      const base = (s.snap.page.addr || 0) + dir * 256;
      try {
        const pg = await ctx.api.send('state.page', { addr: Math.max(0, base), n: 256 });
        const snap = Object.assign({}, s.snap, { page: pg });
        ctx.store.dispatch({ type: 'snap', value: snap });
      } catch (err) { ctx.fail(err, '翻页'); }
    },
  },
};

export async function refresh(ctx) {
  try {
    const r = await ctx.api.send('state.snapshot', {});
    ctx.store.dispatch({ type: 'snap', value: Object.assign({ changed: [] }, r) });
    ctx.store.dispatch({ type: 'run', value: { state: r.snapshot.state, seq: r.snapshot.seq, pc: r.snapshot.pc } });
    if (r.breakpoints) ctx.store.dispatch({ type: 'bp', value: r.breakpoints });
  } catch (e) { /* 未装载程序时直接返回 */ }
}

function stateBadge(st) {
  if (st === 'RUNNING') return 'info';
  if (st === 'PAUSED') return 'warn';
  if (st === 'HALTED') return 'ok';
  if (st === 'FAULT') return 'err';
  return '';
}

export function drawWave(c, points) {
  const ctx = c.getContext('2d');
  const W = c.width, H = c.height;
  // 取当前主题的色值，切换主题后重绘即跟随
  const cs = getComputedStyle(document.documentElement);
  const tok = (k, fb) => (cs.getPropertyValue(k) || '').trim() || fb;
  const cBg = tok('--wave-bg', '#1E1E1E'), cGrid = tok('--wave-grid', '#2A2A2A');
  const cAcc = tok('--acc', '#3794FF'), cSub = tok('--sub', '#9D9D9D'), cDis = tok('--dis', '#6E7681');
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = cBg;
  ctx.fillRect(0, 0, W, H);
  ctx.strokeStyle = cGrid;
  ctx.lineWidth = 1;
  for (let y = 0; y <= H; y += 24) { ctx.beginPath(); ctx.moveTo(0, y + .5); ctx.lineTo(W, y + .5); ctx.stroke(); }
  if (!points.length) {
    ctx.fillStyle = cDis;
    ctx.font = '12px Consolas';
    ctx.fillText('运行后显示', 12, 24);
    return;
  }
  const pcs = points.map((p) => p.pc);
  const min = Math.min(...pcs), max = Math.max(...pcs) || 1;
  const span = Math.max(4, max - min);
  const X = (i) => 8 + (i / Math.max(1, points.length - 1)) * (W - 16);
  const Y = (v) => H - 10 - ((v - min) / span) * (H - 24);
  ctx.strokeStyle = cAcc;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  points.forEach((p, i) => { const x = X(i), y = Y(p.pc); if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y); });
  ctx.stroke();
  ctx.fillStyle = cSub;
  ctx.font = '10px Consolas';
  ctx.fillText('0x' + max.toString(16), 8, 12);
  ctx.fillText('0x' + min.toString(16), 8, H - 4);
}
