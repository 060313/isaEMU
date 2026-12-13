// P1 设计工作台：ISA 规范的定义、校验与发布（UC01、UC02）
import { esc } from '../main.js';

const fmtMask = (v) => '0x' + (Number(v) >>> 0).toString(16).padStart(8, '0');

export default {
  id: 'spec',
  title: '设计工作台',
  async onEnter(ctx) {
    try {
      const d = await ctx.api.send('spec.openDraft', {});
      ctx.store.dispatch({ type: 'draft', value: { instructions: d.instructions, count: d.count, baseVersion: d.baseVersion, specId: d.specId } });
      const sp = await ctx.api.send('spec.list', {});
      ctx.store.dispatch({ type: 'specs', value: sp.versions });
      // 产物落盘在 data/build/，重进页面照旧能列出来
      try {
        const pb = await ctx.api.send('publish.list', {});
        ctx.store.dispatch({ type: 'builds', value: pb.builds || [] });
      } catch (e) { /* 尚无产物时忽略 */ }
      // 作业结果只在事件里回推，页面重进过就看不到历史；进来先补一次
      try {
        const jl = await ctx.api.send('job.list', {});
        const pubs = (jl.jobs || []).filter((j) => j.kind === 'publish').slice(-8).reverse();
        if (pubs.length) ctx.store.dispatch({ type: 'jobs', value: pubs });
      } catch (e) { /* 无作业时忽略 */ }
    } catch (e) { ctx.fail(e, '打开草稿'); }
  },
  render(s) {
    const list = s.draft.instructions || [];
    const check = s.check;
    return `
    <div class="page">
      <div class="cols-3">
        <div class="panel">
          <div class="panel-head">规范草稿 <span class="sub">${list.length} 条</span>
            <span class="right"><span class="badge ${s.draft.baseVersion ? 'info' : ''}">${s.draft.baseVersion ? '基于 v' + s.draft.baseVersion : '默认表'}</span></span>
          </div>
          <div class="panel-body flush scroll">
            <table class="tbl">
              <thead><tr><th style="width:88px">助记符</th><th style="width:40px">格式</th><th>mask</th><th>value</th><th style="width:26px"></th></tr></thead>
              <tbody>${list.map((i) => `
                <tr data-act="spec:pick" data-name="${esc(i.name)}">
                  <td class="mono">${esc(i.name)}</td>
                  <td class="mono dim">${esc(i.fmt)}</td>
                  <td class="mono">${fmtMask(i.mask)}</td>
                  <td class="mono">${fmtMask(i.value)}</td>
                  <td><button class="btn ghost mini" data-act="spec:del" data-id="${i.id}" title="删除">×</button></td>
                </tr>`).join('')}
              </tbody>
            </table>
          </div>
        </div>

        <div class="stack fill">
          <div class="panel">
            <div class="panel-head">新增指令 <span class="sub">mask 为 1 的位固定，value 给出取值</span></div>
            <div class="panel-body">
              <div class="grid" style="grid-template-columns: 1fr 1fr 90px;">
                <label class="field">助记符<input type="text" data-input="form.name" value="${esc(s.form.name)}" placeholder="如 addi"></label>
                <label class="field">格式<select data-input="form.fmt">
                  ${['R', 'I', 'S', 'B', 'U', 'J'].map((f) => `<option value="${f}" ${s.form.fmt === f ? 'selected' : ''}>${f}</option>`).join('')}
                </select></label>
                <label class="field">扩展<input type="text" value="RV32I" readonly class="dim"></label>
                <label class="field">mask<input type="text" data-input="form.mask" value="${esc(s.form.mask)}"></label>
                <label class="field">value<input type="text" data-input="form.value" value="${esc(s.form.value)}"></label>
                <label class="field" style="grid-column:1 / -1">说明<input type="text" data-input="form.desc" value="${esc(s.form.desc)}" placeholder="一句说明，如：rd = rs1 + imm"></label>
              </div>
              <div class="row" style="margin-top:10px">
                <button class="btn primary" data-act="spec:add">写入草稿</button>
                <button class="btn" data-act="spec:submit">提交校验</button>
                <button class="btn" data-act="spec:commit">锁定为版本</button>
                <button class="btn" data-act="spec:publish">发布并自检</button>
                <span class="spacer"></span>
                <span class="hint" id="form-echo">mask ${esc(s.form.mask)} value ${esc(s.form.value)}</span>
              </div>
            </div>
          </div>

          <div class="panel fill">
            <div class="panel-head">校验结果 <span class="sub">冲突按登记顺序返回</span>
              <span class="right">${check ? (check.ok ? '<span class="badge ok">通过</span>' : `<span class="badge err">${check.diagnostics.length} 项</span>`) : '<span class="badge">未校验</span>'}</span>
            </div>
            <div class="panel-body flush scroll">
              ${renderCheck(check)}
            </div>
          </div>
        </div>

        <div class="stack fill">
          <div class="panel fill">
            <div class="panel-head">已发布版本 <span class="sub">只读快照</span></div>
            <div class="panel-body flush scroll">
              ${(s.specs || []).length ? `<table class="tbl"><thead><tr><th>版本</th><th>校验和</th><th>指令</th><th>时间</th><th style="width:54px"></th></tr></thead><tbody>
                ${s.specs.map((v) => {
                  const bd = (s.builds || []).find((b) => b.versionNo === v.versionNo);
                  return `<tr><td class="mono">v${v.versionNo}</td><td class="mono">${esc(v.checksum)}</td><td class="num">${v.count}</td><td class="hint">${esc((v.createdAt || '').slice(0, 19).replace('T', ' '))}</td><td>${bd ? `<span class="x" data-act="pub:reveal" data-id="${esc(bd.id)}" title="产物目录">↗</span>` : '<span class="dim">—</span>'}<span class="x" data-act="spec:delVersion" data-id="${esc(v.id)}" title="删除版本">×</span></td></tr>`;
                }).join('')}
              </tbody></table>` : '<div class="empty"><div class="big">尚无版本</div><div>提交校验通过后锁定为版本</div></div>'}
            </div>
          </div>
          <div class="panel h-200">
            <div class="panel-head">发布流水线 <span class="sub">受理与结果分离</span></div>
            <div class="panel-body scroll">
              ${(s.jobs || []).filter((j) => j.kind === 'publish').length ? (s.jobs || []).filter((j) => j.kind === 'publish').map(jobRow).join('') : '<div class="hint">发布将依次经过：翻译 C 源码 → 宿主编译 → 自检 → 轨迹交叉校验。</div>'}
            </div>
          </div>
        </div>
      </div>

      <div class="panel h-200" style="margin-top:10px">
        <div class="panel-head">发布产物 <span class="sub">落在 data/build/，重启后仍可查，不随作业记录消失</span>
          <span class="right"><span class="badge">${(s.builds || []).length} 套</span></span>
        </div>
        <div class="panel-body flush scroll">
          ${buildsTable(s.builds || [])}
        </div>
      </div>
    </div>`;
  },
  actions: {
    'spec:pick': async (t, e, ctx) => {
      if (e.target.closest('[data-act="spec:del"]')) return;
      const name = t.dataset.name;
      const insn = (ctx.store.get().draft.instructions || []).find((i) => i.name === name);
      if (!insn) return;
      ctx.store.dispatch({ type: 'form', value: { name: insn.name, fmt: insn.fmt, mask: '0x' + (insn.mask >>> 0).toString(16), value: '0x' + (insn.value >>> 0).toString(16), desc: insn.desc } });
      ctx.render();
    },
    'spec:add': async (t, e, ctx) => {
      const f = ctx.store.get().form;
      const seq = +1;
      try {
        const r = await ctx.api.send('spec.addInsn', { name: f.name, fmt: f.fmt, mask: parseInt(f.mask, 16) >>> 0, value: parseInt(f.value, 16) >>> 0, desc: f.desc });
        ctx.store.dispatch({ type: 'check', value: { ok: r.ok, diagnostics: r.diagnostics || [] } });
        if (r.ok) {
          const d = await ctx.api.send('spec.openDraft', {});
          ctx.store.dispatch({ type: 'draft', value: { instructions: d.instructions, count: d.count } });
          ctx.toast('ok', `已写入 ${r.instruction.name}`);
        } else {
          ctx.toast('err', '编码冲突，未写入');
        }
      } catch (err) { ctx.fail(err, '写入指令'); }
    },
    'spec:del': async (t, e, ctx) => {
      e.stopPropagation();
      try {
        await ctx.api.send('spec.delInsn', { id: Number(t.dataset.id) });
        const d = await ctx.api.send('spec.openDraft', {});
        ctx.store.dispatch({ type: 'draft', value: { instructions: d.instructions, count: d.count } });
      } catch (err) { ctx.fail(err, '删除指令'); }
    },
    'spec:submit': async (t, e, ctx) => {
      try {
        const r = await ctx.api.send('spec.submit', {});
        ctx.store.dispatch({ type: 'check', value: r });
        ctx.toast(r.ok ? 'ok' : 'err', r.ok ? '校验通过，可锁定为版本' : `校验未通过，${r.diagnostics.length} 项`);
      } catch (err) { ctx.fail(err, '提交校验'); }
    },
    'spec:commit': async (t, e, ctx) => {
      try {
        const r = await ctx.api.send('spec.commit', { note: '设计工作台提交' });
        const sp = await ctx.api.send('spec.list', {});
        ctx.store.dispatch({ type: 'specs', value: sp.versions });
        ctx.toast('ok', `已锁定为 v${r.version}（${r.checksum}）`);
      } catch (err) { ctx.fail(err, '锁定版本'); }
    },
    'spec:delVersion': async (t, e, ctx) => {
      e.stopPropagation();
      const id = t.dataset.id;
      const v = (ctx.store.get().specs || []).find((x) => x.id === id);
      if (!window.confirm(`删除版本 ${id}${v ? `（v${v.versionNo}，${v.count} 条指令）` : ''}？删除后不可恢复。`)) return;
      try {
        const r = await ctx.api.send('spec.deleteVersion', { specId: id });
        ctx.store.dispatch({ type: 'specs', value: r.versions });
        ctx.toast('ok', `已删除 v${r.versionNo}`);
      } catch (err) { ctx.fail(err, '删除版本'); }
    },
    'spec:publish': async (t, e, ctx) => {
      try {
        const r = await ctx.api.send('spec.publish', {});
        const jobs = (ctx.store.get().jobs || []).filter((j) => j.id !== r.jobId);
        jobs.unshift({ id: r.jobId, kind: 'publish', status: 'QUEUED', stage: '排队中', progress: 0 });
        ctx.store.dispatch({ type: 'jobs', value: jobs.slice(0, 12) });
        ctx.toast('info', `已受理发布作业 ${r.jobId.slice(0, 8)}，产物写入 ${r.outDir}`);
      } catch (err) { ctx.fail(err, '发布'); }
    },
    'pub:reveal': async (t, e, ctx) => {
      try {
        const r = await ctx.api.send('publish.reveal', { buildId: t.dataset.id });
        ctx.toast('ok', `已打开产物目录：${r.outDir}`);
      } catch (err) { ctx.fail(err, '打开产物目录'); }
    },
    'pub:del': async (t, e, ctx) => {
      e.stopPropagation();
      const id = t.dataset.id;
      if (!window.confirm(`删除产物 ${id}（整个目录连同 .c/.h/.o/清单）？删除后需重新发布。`)) return;
      try {
        const r = await ctx.api.send('publish.delete', { buildId: id });
        ctx.store.dispatch({ type: 'builds', value: r.builds || [] });
        ctx.toast('ok', `已删除产物 ${id}`);
      } catch (err) { ctx.fail(err, '删除产物'); }
    },
  },
};

function renderCheck(check) {
  if (!check) return '<div class="empty"><div class="big">尚未校验</div><div>点“提交校验”检查编码冲突与规范完整性</div></div>';
  if (check.ok) return '<div class="empty"><div class="big ok-text">校验通过</div><div>没有编码冲突，必需项齐全</div></div>';
  return `<table class="tbl"><thead><tr><th style="width:66px">码值</th><th style="width:88px">指令</th><th>说明</th></tr></thead><tbody>
    ${check.diagnostics.map((d) => `<tr><td class="mono err-text">${d.code}</td><td class="mono">${esc(d.insn || '—')}</td><td>${esc(d.message)}</td></tr>`).join('')}
  </tbody></table>`;
}

function jobRow(j) {
  const pct = Math.round((j.progress || 0) * 100);
  const cls = j.status === 'SUCCEEDED' ? 'ok' : j.status === 'FAILED' ? 'err' : '';
  const r = j.result || {};
  const err = j.error || (j.result && j.result.error);
  // 成功时把四个阶段和降级原因摊开；失败时把错误码与原因直接写出来，不用再去翻日志
  const detail = j.status === 'FAILED' && err
    ? `<span class="badge err">${err.code}</span><span class="hint">${esc(err.message || '')}</span>`
    : (j.status === 'SUCCEEDED'
      ? `<span class="hint">${r.compiled ? '编译产物已生成' : '宿主编译器不可用，编译阶段降级'} · 自检${r.selftest && r.selftest.ok ? '通过' : '未通过'} · 交叉校验${r.crosscheck && r.crosscheck.available ? (r.crosscheck.ok ? '一致' : '分歧') : '跳过'}</span>`
      : '');
  // 产物位置必须能一眼看到：路径 + 直接打开 + 下载入口
  const where = j.status === 'SUCCEEDED' && r.outDir
    ? `<div class="job-detail"><span class="mono hint">${esc(r.outDir)}</span>
        <button class="btn mini" data-act="pub:reveal" data-id="${esc(r.buildId || '')}">打开文件夹</button>
        <a class="btn mini" href="/api/artifact?id=${encodeURIComponent(r.buildId || '')}&file=isa_dispatch.c" target="_blank">看源码</a></div>`
    : '';
  return `<div class="job ${cls}">
    <div class="row" style="gap:8px">
      <span class="badge ${cls || 'info'}">${esc(j.stage || j.status)}</span>
      <span class="mono hint">${esc(j.id.slice(0, 10))}</span>
      <span class="bar"><i style="width:${j.status === 'SUCCEEDED' ? 100 : pct}%"></i></span>
    </div>
    ${detail ? `<div class="job-detail">${detail}</div>` : ''}
    ${where}
  </div>`;
}

function buildsTable(builds) {
  if (!builds.length) {
    return '<div class="empty"><div class="big">尚无产物</div><div>点“发布并自检”后，C 源码、头文件、指令表与清单会写到 data/build/&lt;版本&gt;-&lt;校验和&gt;/</div></div>';
  }
  return `<table class="tbl"><thead><tr><th style="width:170px">产物</th><th style="width:120px">版本</th><th style="width:150px">时间</th><th>目录</th><th style="width:300px">操作</th></tr></thead><tbody>
    ${builds.map((b) => `<tr>
      <td class="mono">${esc(b.id)}<div class="hint">${b.compiled ? '含 isa_dispatch.o' : '编译降级'}</div></td>
      <td><span class="badge ${b.ok ? 'ok' : 'err'}">${b.ok ? '成功' : '异常'}</span> <span class="mono">v${b.versionNo}</span></td>
      <td class="hint">${esc(String(b.createdAt || '').slice(0, 19).replace('T', ' '))}</td>
      <td class="mono hint">${esc(b.outDir || '')}</td>
      <td>
        <button class="btn mini" data-act="pub:reveal" data-id="${esc(b.id)}">打开文件夹</button>
        <a class="btn mini" href="/api/artifact?id=${encodeURIComponent(b.id)}&file=isa_dispatch.c" target="_blank">看源码</a>
        <a class="btn mini" href="/api/artifact?id=${encodeURIComponent(b.id)}&file=manifest.json&download=1">清单</a>
        <span class="x" data-act="pub:del" data-id="${esc(b.id)}" title="删除产物">×</span>
      </td>
    </tr>`).join('')}
  </tbody></table>`;
}
