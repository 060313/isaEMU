// P4 状态检视：执行现场检视与信号可视化（UC08、UC10）
import { esc, hex } from '../main.js';
import { drawWave } from './run.js';

const SIGNALS = ['a0', 'a1', 'a2', 't0', 't1', 'sp', 'ra', 'mem[0x2000]', 'mem[0x1ffc]'];

export default {
  id: 'inspect',
  title: '状态检视',
  async onEnter(ctx) {
    await load(ctx);
  },
  render(s) {
    const snap = s.snap;
    if (!snap) {
      return `<div class="page"><div class="panel fill"><div class="panel-body">
        <div class="empty"><div class="big">尚无现场</div><div>先运行或单步一次，四类视图由同一份快照派生</div>
        <div style="margin-top:12px"><button class="btn primary" data-act="inspect:refresh">取现场</button></div></div>
      </div></div></div>`;
    }
    const st = snap.snapshot;
    const page = snap.page;
    return `
    <div class="page" style="display:grid; grid-template-rows:auto minmax(0,1fr) 200px">
      <div class="panel">
        <div class="panel-head">现场快照 <span class="sub">一份快照派生四类视图</span>
          <span class="badge ${st.state === 'HALTED' ? 'ok' : st.state === 'FAULT' ? 'err' : 'info'}">${esc(st.state)}</span>
          <span class="mono dim">seq ${st.seq}</span>
          <span class="mono dim">pc 0x${st.pc.toString(16)}</span>
          <span class="right">
            <button class="btn mini" data-act="inspect:refresh">刷新</button>
            <span class="hint">${snap.degraded ? '反汇编已降级（3303）' : '反汇编可用'}</span>
          </span>
        </div>
      </div>

      <div class="grid" style="grid-template-columns: 1fr 1fr; min-height:0; overflow:hidden;">
        <div class="panel">
          <div class="panel-head">寄存器与 CSR <span class="sub">x0 恒为零</span></div>
          <div class="panel-body flush scroll">
            <table class="tbl"><thead><tr><th style="width:40px">x</th><th style="width:56px">ABI</th><th>十六进制</th><th style="width:110px">有符号</th></tr></thead><tbody>
              ${st.regs.map((r) => `<tr><td class="mono dim">${r.idx}</td><td class="mono">${esc(r.abi)}</td><td class="mono">${hex(r.value)}</td><td class="num">${r.signed}</td></tr>`).join('')}
            </tbody></table>
          </div>
        </div>

        <div class="stack fill">
          <div class="panel" style="flex:0 1 52%">
            <div class="panel-head">停下位置 <span class="sub">符号回填</span></div>
            <div class="panel-body">
              <div class="kv">
                <div class="k">pc</div><div class="v acc-text">0x${st.pc.toString(16)}</div>
                <div class="k">指令</div><div class="v">${esc(st.current ? st.current.text : '—')}</div>
                <div class="k">编码</div><div class="v">${st.current ? hex(st.current.word) : '—'}</div>
                <div class="k">cycle</div><div class="v">${st.csr.cycle}</div>
              </div>
              <div class="split-h"></div>
              <div class="disasm">${(snap.disasm || []).map((r) => `<div class="ln ${r.addr === st.pc ? 'pc' : ''}">
                <span class="bp"></span><span class="addr">${r.addr.toString(16).padStart(4, '0')}</span>
                <span class="word">${r.hex}</span><span class="txt">${esc(r.text)}</span></div>`).join('')}</div>
            </div>
          </div>

          <div class="panel fill">
            <div class="panel-head">内存 <span class="sub">按 4 KB 页读</span>
              <span class="right">
                <button class="btn mini" data-act="inspect:page" data-dir="-1">上页</button>
                <button class="btn mini" data-act="inspect:page" data-dir="1">下页</button>
              </span>
            </div>
            <div class="panel-body flush scroll">
              ${page ? `<div class="hex">${page.rows.map((r) => `<div class="row"><span class="addr">${r.addr.toString(16).padStart(8, '0')}</span>  ${r.hex.map((b) => `<span class="b">${b}</span>`).join('')}<span class="ascii">${esc(r.ascii)}</span></div>`).join('')}</div>` : '<div class="empty">不可读</div>'}
            </div>
          </div>
        </div>
      </div>

      <div class="panel" style="min-height:0">
        <div class="panel-head">信号可视化 <span class="sub">切换信号只换聚合桶，不重新执行</span>
          <span class="right">
            <select data-act="inspect:signal">${SIGNALS.map((x) => `<option ${((s.series && s.series.signal) || 'a0') === x ? 'selected' : ''}>${x}</option>`).join('')}</select>
            <button class="btn mini" data-act="inspect:series">取序列</button>
          </span>
        </div>
        <div class="panel-body">
          <div class="row" style="align-items:flex-start; gap:12px">
            <div class="wave-box" style="flex:1"><canvas id="wave2" width="640" height="120"></canvas></div>
            <div class="kv" style="width:220px">
              <div class="k">信号</div><div class="v">${esc((s.series && s.series.signal) || '—')}</div>
              <div class="k">桶数</div><div class="v">${(s.series && s.series.buckets) || 0}</div>
              <div class="k">是否平坦</div><div class="v">${s.series ? (s.series.flat ? '是（水平线）' : '否') : '—'}</div>
              <div class="k">说明</div><div class="v">${esc((s.series && s.series.note) || '')}</div>
            </div>
          </div>
          <div class="hint" style="margin-top:6px">讲解：${esc(s.explain || '—')}</div>
        </div>
      </div>
    </div>`;
  },
  afterRender(s) {
    const c = document.getElementById('wave2');
    if (c && s.series) drawWave(c, (s.series.points || []).map((p) => ({ seq: p.seq, pc: p.value })));
  },
  actions: {
    'inspect:refresh': async (t, e, ctx) => { await load(ctx); },
    'inspect:page': async (t, e, ctx) => {
      const s = ctx.store.get();
      if (!s.snap || !s.snap.page) return;
      const dir = Number(t.dataset.dir);
      const base = (s.snap.page.addr || 0) + dir * 256;
      try {
        const pg = await ctx.api.send('state.page', { addr: Math.max(0, base), n: 256 });
        ctx.store.dispatch({ type: 'snap', value: Object.assign({}, s.snap, { page: pg }) });
      } catch (err) { ctx.fail(err, '翻页'); }
    },
    'inspect:signal': async (t, e, ctx) => {
      ctx.store.dispatch({ type: 'series', value: { signal: t.value, points: [] } });
      ctx.render();
    },
    'inspect:series': async (t, e, ctx) => {
      const sig = (ctx.store.get().series && ctx.store.get().series.signal) || 'a0';
      try {
        const r = await ctx.api.send('state.series', { signal: sig, buckets: 64 });
        ctx.store.dispatch({ type: 'series', value: r });
        const ex = await ctx.api.send('state.explain', {});
        ctx.store.dispatch({ type: 'explain', value: ex.text });
      } catch (err) { ctx.fail(err, '取序列'); }
    },
  },
};

async function load(ctx) {
  try {
    const r = await ctx.api.send('state.snapshot', {});
    ctx.store.dispatch({ type: 'snap', value: Object.assign({ changed: [] }, r) });
    ctx.store.dispatch({ type: 'bp', value: r.breakpoints || [] });
    // 状态栏与面包屑跟随同一份现场，避免显示上一次的 IDLE
    ctx.store.dispatch({ type: 'run', value: { state: r.snapshot.state, seq: r.snapshot.seq, pc: r.snapshot.pc, hasImage: true } });
  } catch (err) { ctx.fail(err, '取现场'); }
}
