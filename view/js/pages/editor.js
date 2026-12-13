// P2 程序编辑：编辑、校验、保存、汇编与反汇编（UC04、UC05、UC06）
import { esc, diagRows } from '../main.js';

const EXAMPLES = {
  sum: ['# 1..10 求和，结果写回栈上', '    .text', '_start:', '    li   a0, 0', '    li   t0, 1', '    li   t1, 10', 'loop:', '    add  a0, a0, t0', '    addi t0, t0, 1', '    ble  t0, t1, loop', '    sw   a0, -4(sp)', '    li   a7, 93', '    ecall'].join('\n'),
  fact: ['# 计算 6!（递归），a0 返回结果', '    .text', '_start:', '    li   a0, 6', '    jal  ra, fact', '    li   a7, 93', '    ecall', 'fact:', '    li   t0, 1', '    ble  a0, t0, base', '    addi sp, sp, -8', '    sw   ra, 4(sp)', '    sw   a0, 0(sp)', '    addi a0, a0, -1', '    jal  ra, fact', '    lw   a1, 0(sp)', '    lw   ra, 4(sp)', '    addi sp, sp, 8', '    mul  a0, a0, a1', '    ret', 'base:', '    li   a0, 1', '    ret'].join('\n'),
  fib: ['# 斐波那契前 10 项写入 data 段', '    .text', '_start:', '    la   t0, buf', '    li   t1, 0', '    li   t2, 1', '    li   t3, 10', 'loop:', '    sw   t1, 0(t0)', '    add  t4, t1, t2', '    mv   t1, t2', '    mv   t2, t4', '    addi t0, t0, 4', '    addi t3, t3, -1', '    bnez t3, loop', '    li   a7, 93', '    ecall', '    .data', 'buf:', '    .space 40'].join('\n'),
};

export default {
  id: 'editor',
  title: '程序编辑',
  async onEnter(ctx) {
    const s = ctx.store.get();
    if (!s.editor.text) {
      try {
        const files = await ctx.api.send('file.list', {});
        ctx.store.dispatch({ type: 'files', value: files.files });
        const first = (files.files || []).find((f) => /\.s$/i.test(f.path));
        if (first) await openFile(ctx, first.path);
        else await setText(ctx, EXAMPLES.sum, 'demo.s');
      } catch (e) { ctx.fail(e, '打开工作区'); }
    }
    try { const r = await ctx.api.send('file.check', { text: ctx.store.get().editor.text, path: 'a.s' }); ctx.store.dispatch({ type: 'editor', value: { hints: r.hints } }); } catch (e) { /* ignore */ }
  },
  render(s) {
    const ed = s.editor;
    const lines = ed.text.split('\n');
    const bad = new Set((ed.diags || []).filter((d) => d.severity === 'error').map((d) => d.line));
    const fileList = (s.files || []).filter((f) => /\.s$/i.test(f.path));
    return `
    <div class="page">
      <div class="cols-2">
        <div class="stack fill">
          <div class="panel fill">
            <div class="panel-head">
              <span class="mono">${esc(ed.path || 'untitled.s')}</span>
              ${ed.rev ? `<span class="badge">r${ed.rev}</span>` : ''}
              ${ed.dirty ? '<span class="badge warn">未保存</span>' : '<span class="badge ok">已保存</span>'}
              <span class="right">
                <button class="btn mini" data-act="editor:example" data-name="sum">示例：求和</button>
                <button class="btn mini" data-act="editor:example" data-name="fact">阶乘</button>
                <button class="btn mini" data-act="editor:example" data-name="fib">斐波那契</button>
                <span style="width:8px"></span>
                <button class="btn" data-act="editor:save">保存</button>
                <button class="btn" data-act="editor:build">汇编并装载</button>
                <button class="btn primary" data-act="editor:run">载入并运行</button>
              </span>
            </div>
            <div class="panel-body flush fill" style="min-height:240px">
              <div class="editor-wrap">
                <div class="gutter">${lines.map((_, i) => `<div class="${bad.has(i + 1) ? 'err' : ''}">${i + 1}</div>`).join('')}</div>
                <div class="code-area">
                  <textarea data-input="editor.text" spellcheck="false" wrap="off">${esc(ed.text)}</textarea>
                </div>
              </div>
            </div>
          </div>

          <div class="panel h-200">
            <div class="panel-head">问题 <span class="sub">输入后 200 ms 防抖校验，只标记不阻断</span>
              <span class="right"><span class="badge ${(ed.diags || []).length ? 'err' : 'ok'}" id="diag-count">${(ed.diags || []).length}</span></span>
            </div>
            <div class="panel-body flush scroll" id="diags">${diagRows(ed.diags)}</div>
          </div>
        </div>

        <div class="stack fill">
          <div class="panel">
            <div class="panel-head">文件 <span class="sub">按工作区目录</span>
              <span class="right"><button class="btn mini" data-act="editor:new">新建</button></span>
            </div>
            <div class="panel-body flush scroll" style="max-height:200px">
              ${(s.files || []).length ? `<table class="tbl"><tbody>
                ${s.files.map((f) => `<tr data-act="editor:open" data-path="${esc(f.path)}" class="${f.path === ed.path ? 'sel' : ''}">
                  <td class="mono">${esc(f.path)}</td><td class="num dim">r${f.rev}</td></tr>`).join('')}
              </tbody></table>` : '<div class="empty"><div>尚无文件</div></div>'}
            </div>
          </div>

          <div class="panel">
            <div class="panel-head">构建产物 <span class="sub">汇编与链接结果</span></div>
            <div class="panel-body scroll" style="max-height:220px">
              ${s.build ? `<div class="kv">
                <div class="k">映像</div><div class="v">${esc(s.build.imageId)}</div>
                <div class="k">入口</div><div class="v">0x${Number(s.build.entry).toString(16)}</div>
                <div class="k">大小</div><div class="v">${s.build.size} 字节</div>
                <div class="k">符号</div><div class="v">${(s.build.symbols || []).map((x) => esc(x.name) + '=0x' + x.addr.toString(16)).join(' ') || '—'}</div>
              </div>
              <div class="split-h"></div>
              <div class="disasm">${(s.build.listing || []).slice(0, 60).map((w) => `<div class="ln"><span class="bp"></span><span class="addr">${w.addr.toString(16).padStart(4, '0')}</span><span class="word">${w.word.toString(16).padStart(8, '0')}</span><span class="txt">${esc(w.text)}</span></div>`).join('')}</div>`
        : '<div class="hint">点“汇编并装载”生成映像与清单</div>'}
            </div>
          </div>

          <div class="panel fill">
            <div class="panel-head">助记符提示 <span class="sub">按当前 ISA 版本</span></div>
            <div class="panel-body flush scroll">
              <table class="tbl"><thead><tr><th style="width:80px">助记符</th><th style="width:40px">格式</th><th>说明</th></tr></thead><tbody>
                ${(s.editor.hints || []).slice(0, 30).map((h) => `<tr><td class="mono">${esc(h.name)}</td><td class="mono dim">${esc(h.fmt)}</td><td class="hint">${esc(h.desc)}</td></tr>`).join('')}
              </tbody></table>
            </div>
          </div>
        </div>
      </div>
    </div>`;
  },
  actions: {
    'editor:open': async (t, e, ctx) => { await openFile(ctx, t.dataset.path); },
    'editor:new': async (t, e, ctx) => {
      const name = prompt('新文件名', 'prog.s');
      if (!name) return;
      await ctx.api.send('file.save', { path: name, text: '    .text\n_start:\n    li a7, 93\n    ecall\n', baseRev: null });
      const r = await ctx.api.send('file.list', {});
      ctx.store.dispatch({ type: 'files', value: r.files });
      await openFile(ctx, name);
    },
    'editor:example': async (t, e, ctx) => {
      const name = t.dataset.name;
      await setText(ctx, EXAMPLES[name], name + '.s');
      ctx.toast('info', '示例已载入，保存后可汇编');
    },
    'editor:save': async (t, e, ctx) => {
      const s = ctx.store.get();
      const path = s.editor.path || 'untitled.s';
      try {
        const r = await ctx.api.send('file.save', { path, text: s.editor.text, baseRev: s.editor.rev });
        ctx.store.dispatch({ type: 'editor', value: { path: r.path, rev: r.rev, dirty: false, diags: r.check.diagnostics || [] } });
        const f = await ctx.api.send('file.list', {});
        ctx.store.dispatch({ type: 'files', value: f.files });
        ctx.toast('ok', `已保存 ${path}（r${r.rev}）`);
      } catch (err) { ctx.fail(err, '保存'); }
    },
    'editor:build': async (t, e, ctx) => {
      const s = ctx.store.get();
      try {
        const r = await ctx.api.send('asm.build', { text: s.editor.text, path: s.editor.path || 'untitled.s' });
        ctx.store.dispatch({ type: 'build', value: r });
        ctx.store.dispatch({ type: 'editor', value: { diags: r.diagnostics || [] } });
        ctx.toast('ok', `装载完成：入口 0x${Number(r.entry).toString(16)}，${r.size} 字节`);
      } catch (err) { ctx.fail(err, '汇编'); }
    },
    'editor:run': async (t, e, ctx) => {
      const s = ctx.store.get();
      try {
        const r = await ctx.api.send('asm.build', { text: s.editor.text, path: s.editor.path || 'untitled.s' });
        ctx.store.dispatch({ type: 'build', value: r });
        const a = await ctx.api.send('run.start', { trace: true, chunk: 200 });
        ctx.store.dispatch({ type: 'run', value: { state: 'RUNNING', traceId: a.traceId, hasImage: true } });
        ctx.toast('ok', `已受理 ${a.jobId.slice(0, 8)}，结果经事件回推`);
        setTimeout(() => ctx.go('run'), 200);
      } catch (err) { ctx.fail(err, '载入并运行'); }
    },
  },
};

async function openFile(ctx, path) {
  try {
    const f = await ctx.api.send('file.get', { path });
    const chk = await ctx.api.send('file.check', { text: f.text, path });
    ctx.store.dispatch({ type: 'editor', value: { path: f.path, text: f.text, rev: f.rev, dirty: false, diags: chk.check.diagnostics || [] } });
    ctx.render({ force: true });
  } catch (e) { ctx.fail(e, '打开文件'); }
}

async function setText(ctx, text, path) {
  ctx.store.dispatch({ type: 'editor', value: { path, text, rev: null, dirty: true, diags: [] } });
  ctx.render({ force: true });
}
