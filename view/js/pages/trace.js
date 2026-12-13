// P5 轨迹比对：回看、两侧比对与首错定位（UC09、UC11、UC12）
import { esc, refreshTraces } from '../main.js';

// 删掉轨迹后，两侧页码、比对结果与首错都必须复位，否则页面仍指向已消失的数据
function resetTraceState(ctx) {
  ctx.store.dispatch({ type: 'diff', value: null });
  ctx.store.dispatch({ type: 'first', value: null });
  ctx.store.dispatch({ type: 'tracePage', value: null });
  ctx.store.dispatch({ type: 'refPage', value: null });
  ctx.store.dispatch({ type: 'activeTrace', value: null });
  ctx.store.dispatch({ type: 'refTrace', value: null });
}

export default {
  id: 'trace',
  title: '轨迹比对',
  async onEnter(ctx) {
    try {
      const r = await ctx.api.send('trace.list', {});
      ctx.store.dispatch({ type: 'traces', value: r.traces });
      if (r.active) ctx.store.dispatch({ type: 'activeTrace', value: r.active });
      if (r.ref) ctx.store.dispatch({ type: 'refTrace', value: r.ref });
      if (r.active) await loadPage(ctx, r.active, 0);
      // 两侧都在时自动比对一次，进入页面即可看到对齐结果
      if (r.active && r.ref) {
        const d = await ctx.api.send('trace.compare', { leftId: r.ref, rightId: r.active, window: 8 });
        ctx.store.dispatch({ type: 'diff', value: d });
        if (d.first) {
          const f = await ctx.api.send('trace.firstDiff', { diffId: d.id, span: 3 });
          ctx.store.dispatch({ type: 'first', value: f });
        }
        await loadPage(ctx, r.ref, 0, 'ref');
      }
    } catch (e) { /* 尚无轨迹 */ }
  },
  render(s) {
    const dut = s.activeTrace;
    const ref = s.refTrace;
    const diff = s.diff;
    const first = s.first;
    const page = s.tracePage;
    const refPage = s.refPage;
    return `
    <div class="page" style="display:grid; grid-template-rows:auto minmax(0,1fr) 280px">
      <div class="panel">
        <div class="panel-head">
          <span class="mono dim">DUT</span><span class="badge info">${esc((dut || '—').slice(0, 24))}</span>
          <span class="mono dim">REF</span><span class="badge ref">${esc((ref || '未生成').slice(0, 24))}</span>
          <span class="spacer"></span>
          <label class="field" style="flex-direction:row;align-items:center;gap:4px">注入位置
            <input type="text" id="ref-at" value="3" style="width:56px;height:24px">
          </label>
          <button class="btn mini" data-act="trace:ref">生成参照轨迹</button>
          <button class="btn primary" data-act="trace:compare" ${!ref || !dut ? 'disabled' : ''}>比对</button>
          <button class="btn" data-act="trace:first" ${!diff ? 'disabled' : ''}>首错定位</button>
          <button class="btn" data-act="trace:export" ${!dut ? 'disabled' : ''}>导出</button>
          <button class="btn" data-act="trace:del" ${!dut ? 'disabled' : ''}>删除当前</button>
          <button class="btn" data-act="trace:clear" ${!(s.traces || []).length ? 'disabled' : ''}>清空全部</button>
        </div>
        <div class="panel-body" style="padding:8px 12px">
          <div class="row wrap">
            <span class="hint">比对只报事实差异，不裁决对错；长度不等时以短的一侧为准比完，剩余标为未比对。</span>
            <span class="spacer"></span>
            ${diff ? `<span class="badge ${diff.equal ? 'ok' : 'err'}">${diff.equal ? '两侧一致' : '发现分歧'}</span>
            <span class="mono dim">一致 ${diff.same} / 左 ${diff.lenL} 右 ${diff.lenR} / 跳过段 ${diff.misses ? diff.misses.length : 0}</span>` : '<span class="badge">未比对</span>'}
          </div>
        </div>
      </div>

      <div class="panel fill">
        <div class="panel-head">两侧轨迹 <span class="sub">按退休序号对齐</span>
          <span class="right">
            <button class="btn mini" data-act="trace:page" data-side="dut" data-dir="-1">上一页</button>
            <button class="btn mini" data-act="trace:page" data-side="dut" data-dir="1">下一页</button>
          </span>
        </div>
        <div class="panel-body flush scroll">
          <div class="cmp">
            <div class="side ref">
              <div class="h"><span class="badge ref">REF 仿真侧</span>${refPage ? `<span class="mono">共 ${refPage.total} 条</span>` : '<span>未生成参照轨迹</span>'}</div>
              ${refPage ? refPage.rows.map((r) => rowLine(r, first && first.left && first.left.seq === r.seq)).join('') : '<div class="empty"><div>点“生成参照轨迹”按当前位置注入一处差异</div></div>'}
            </div>
            <div class="side dut">
              <div class="h"><span class="badge info">DUT 模拟器侧</span>${page ? `<span class="mono">共 ${page.total} 条${page.truncated ? ' · 已裁剪 ' + page.dropped : ''}</span>` : '<span>尚未运行</span>'}</div>
              ${page ? page.rows.map((r) => rowLine(r, first && first.right && first.right.seq === r.seq)).join('') : '<div class="empty"><div>先运行一次程序，轨迹按退休序记录</div></div>'}
            </div>
          </div>
        </div>
      </div>

      <div class="grid" style="grid-template-columns: 1.4fr 1fr; min-height:0; overflow:hidden">
        <div class="panel">
          <div class="panel-head">首个分歧 <span class="sub">字段级对比</span>
            <span class="right">${first ? `<span class="badge err">seq ${first.seq}</span>` : '<span class="badge">尚未定位</span>'}</span>
          </div>
          <div class="panel-body flush scroll">
            ${first ? `<table class="tbl"><thead><tr><th style="width:110px">字段</th><th>REF</th><th>DUT</th></tr></thead><tbody>
              ${(first.fields || []).map((f) => `<tr><td>${esc(f.label)}</td><td class="mono ref-text">${esc(f.left)}</td><td class="mono acc-text">${esc(f.right)}</td></tr>`).join('') || '<tr><td colspan="3" class="hint">两侧字段一致，差异来自长度或错位</td></tr>'}
            </tbody></table>
            <div class="split-h"></div>
            <div class="row" style="padding:0 12px 8px">
              <select id="mark-attr" style="height:26px">
                <option>写回值不同</option><option>PC 不同</option><option>模拟器多退休</option><option>模拟器少退休</option><option>访存宽度不同</option>
              </select>
              <button class="btn mini" data-act="trace:mark">记录归因</button>
              <span class="hint">归因随报告保存，不改轨迹本体</span>
            </div>` : '<div class="empty"><div class="big">未定位首错</div><div>先比对，再点“首错定位”</div></div>'}
          </div>
        </div>

        <div class="panel">
          <div class="panel-head">上下文 <span class="sub">前后各三条</span></div>
          <div class="panel-body flush scroll">
            ${first ? `<div class="cmp">
              <div class="side ref"><div class="h"><span class="badge ref">REF</span></div>
                ${(first.ctxL || []).map((r) => `<div class="rowline ${first.left && r.seq === first.left.seq ? 'diff' : ''}"><span class="seq">${r.seq}</span><span class="addr">${(r.pc >>> 0).toString(16).padStart(4, '0')}</span><span class="t">${esc(r.text || '')}</span></div>`).join('')}
              </div>
              <div class="side dut"><div class="h"><span class="badge info">DUT</span></div>
                ${(first.ctxR || []).map((r) => `<div class="rowline ${first.right && r.seq === first.right.seq ? 'diff' : ''}"><span class="seq">${r.seq}</span><span class="addr">${(r.pc >>> 0).toString(16).padStart(4, '0')}</span><span class="t">${esc(r.text || '')}</span></div>`).join('')}
              </div>
            </div>` : '<div class="empty">—</div>'}
          </div>
        </div>
      </div>
    </div>`;
  },
  actions: {
    'trace:ref': async (t, e, ctx) => {
      const at = Number((document.getElementById('ref-at') || {}).value || 3);
      try {
        const r = await ctx.api.send('trace.makeReference', { at, field: 'val', delta: 1 });
        ctx.store.dispatch({ type: 'refTrace', value: r.traceId });
        ctx.toast('info', `参照轨迹已生成（${r.count} 条，第 ${r.injectedAt} 条注入差异）`);
        await loadPage(ctx, r.traceId, 0, 'ref');
      } catch (err) { ctx.fail(err, '生成参照'); }
    },
    'trace:compare': async (t, e, ctx) => {
      const s = ctx.store.get();
      try {
        const d = await ctx.api.send('trace.compare', { leftId: s.refTrace, rightId: s.activeTrace, window: 8 });
        ctx.store.dispatch({ type: 'diff', value: d });
        ctx.toast(d.equal ? 'ok' : 'info', d.equal ? '两侧完全一致' : `发现分歧：一致 ${d.same} 条`);
      } catch (err) { ctx.fail(err, '比对'); }
    },
    'trace:first': async (t, e, ctx) => {
      const s = ctx.store.get();
      if (!s.diff) return;
      try {
        const f = await ctx.api.send('trace.firstDiff', { diffId: s.diff.id, span: 3 });
        ctx.store.dispatch({ type: 'first', value: f });
      } catch (err) { ctx.fail(err, '首错定位'); }
    },
    'trace:mark': async (t, e, ctx) => {
      const s = ctx.store.get();
      if (!s.diff) return;
      const attr = (document.getElementById('mark-attr') || {}).value || '未标注';
      try {
        await ctx.api.send('trace.mark', { diffId: s.diff.id, attr, note: '' });
        ctx.toast('ok', `归因已记录：${attr}`);
      } catch (err) { ctx.fail(err, '记录归因'); }
    },
    // 删除当前 DUT 轨迹（含内存、落盘与库记录），并把比对状态一并复位
    'trace:del': async (t, e, ctx) => {
      const s = ctx.store.get();
      const id = s.activeTrace;
      if (!id) { ctx.toast('info', '当前没有可删除的轨迹'); return; }
      if (!window.confirm(`删除轨迹 ${String(id).slice(0, 16)}？该轨迹的记录会一并清除，不可恢复。`)) return;
      try {
        await ctx.api.send('trace.delete', { traceId: id });
        resetTraceState(ctx);
        await refreshTraces();
        ctx.toast('ok', '轨迹已删除');
      } catch (err) { ctx.fail(err, '删除轨迹'); }
    },
    'trace:clear': async (t, e, ctx) => {
      const n = (ctx.store.get().traces || []).length;
      if (!n) { ctx.toast('info', '没有可清空的轨迹'); return; }
      if (!window.confirm(`清空全部 ${n} 条轨迹？记录会从库中与磁盘上一并删除，不可恢复。`)) return;
      try {
        await ctx.api.send('trace.clear', {});
        resetTraceState(ctx);
        await refreshTraces();
        ctx.toast('ok', `已清空 ${n} 条轨迹`);
      } catch (err) { ctx.fail(err, '清空轨迹'); }
    },
    'trace:export': async (t, e, ctx) => {
      const s = ctx.store.get();
      try {
        const r = await ctx.api.send('trace.export', { traceId: s.activeTrace });
        ctx.toast('info', `导出已受理 ${r.jobId.slice(0, 8)}，完成后写入轨迹文件`);
      } catch (err) { ctx.fail(err, '导出'); }
    },
    'trace:page': async (t, e, ctx) => {
      const s = ctx.store.get();
      const side = t.dataset.side;
      const dir = Number(t.dataset.dir);
      const cur = side === 'ref' ? s.refPage : s.tracePage;
      const start = Math.max(0, ((cur && cur.start) || 0) + dir * 40);
      const id = side === 'ref' ? s.refTrace : s.activeTrace;
      if (!id) return;
      await loadPage(ctx, id, start, side);
    },
  },
};

function rowLine(r, hit) {
  return `<div class="rowline ${hit ? 'diff' : ''}">
    <span class="seq">${r.seq}</span>
    <span class="addr">${(r.pc >>> 0).toString(16).padStart(4, '0')}</span>
    <span class="t">${esc(r.text || '')}</span>
  </div>`;
}

async function loadPage(ctx, traceId, start, side) {
  try {
    const r = await ctx.api.send('trace.page', { traceId, start, n: 40 });
    if (side === 'ref') ctx.store.dispatch({ type: 'refPage', value: r });
    else {
      ctx.store.dispatch({ type: 'activeTrace', value: traceId });
      ctx.store.dispatch({ type: 'tracePage', value: r });
    }
  } catch (e) { /* 无轨迹 */ }
}
