// P6 回归结果：批量回归与报告下载（UC02 的交叉校验侧）
import { esc } from '../main.js';

export default {
  id: 'regress',
  title: '回归结果',
  async onEnter(ctx) {
    try {
      const r = await ctx.api.send('job.list', {});
      ctx.store.dispatch({ type: 'jobs', value: r.jobs });
    } catch (e) { /* ignore */ }
  },
  render(s) {
    const jobs = s.jobs || [];
    const reg = jobs.filter((j) => j.kind === 'regression');
    const latest = reg.find((j) => j.status === 'SUCCEEDED');
    const res = latest && latest.result;
    return `
    <div class="page">
      <div class="panel">
        <div class="panel-head">批量回归 <span class="sub">对工作区内全部 .s 源文件逐个装载并运行</span>
          <span class="right">
            <button class="btn primary" data-act="regress:run">运行回归</button>
            <button class="btn" data-act="regress:report" ${res ? '' : 'disabled'}>下载报告</button>
          </span>
        </div>
        <div class="panel-body">
          ${res ? `<div class="row wrap">
            <span class="badge ok">通过 ${res.passed}</span>
            <span class="badge ${res.failed ? 'err' : ''}">失败 ${res.failed}</span>
            <span class="badge">合计 ${res.total}</span>
            <span class="hint">判定口径：程序以 ecall(93) 结束后状态为 HALTED 即通过。</span>
          </div>` : '<div class="hint">尚无回归结果。运行一次后，结果按用例逐条列出。</div>'}
        </div>
      </div>

      <div class="grid" style="grid-template-columns: 1fr 340px; min-height:0; flex:1">
        <div class="panel">
          <div class="panel-head">用例结果</div>
          <div class="panel-body flush scroll">
            ${res ? `<table class="tbl"><thead><tr><th style="width:50px">#</th><th>用例</th><th style="width:80px">结果</th><th style="width:80px">退休条数</th><th>终态</th><th>说明</th></tr></thead><tbody>
              ${res.results.map((r, i) => `<tr>
                <td class="num dim">${i + 1}</td>
                <td class="mono">${esc(r.file)}</td>
                <td><span class="badge ${r.pass ? 'ok' : 'err'}">${r.pass ? '通过' : '失败'}</span></td>
                <td class="num">${r.steps === undefined ? '—' : r.steps}</td>
                <td class="mono">${esc(r.state)}</td>
                <td class="hint">${esc(r.error || r.reason || (r.a0 !== undefined ? 'a0=' + r.a0 : ''))}</td>
              </tr>`).join('')}
            </tbody></table>` : '<div class="empty"><div class="big">暂无结果</div><div>点“运行回归”开始</div></div>'}
          </div>
        </div>

        <div class="panel">
          <div class="panel-head">作业 <span class="sub">受理与结果分离</span></div>
          <div class="panel-body scroll">
            ${jobs.length ? jobs.map((j) => `<div class="job ${j.status === 'SUCCEEDED' ? 'ok' : j.status === 'FAILED' ? 'err' : ''}">
              <span class="badge ${j.status === 'SUCCEEDED' ? 'ok' : j.status === 'FAILED' ? 'err' : 'info'}">${esc(j.kind)}</span>
              <span class="mono hint">${esc(String(j.id).slice(0, 10))}</span>
              <span class="bar"><i style="width:${j.status === 'SUCCEEDED' ? 100 : Math.round((j.progress || 0) * 100)}%"></i></span>
              <span class="hint">${esc(j.stage || j.status)}</span>
            </div>`).join('') : '<div class="hint">尚无作业</div>'}
          </div>
        </div>
      </div>
    </div>`;
  },
  actions: {
    'regress:run': async (t, e, ctx) => {
      try {
        const r = await ctx.api.send('regress.run', { maxSteps: 100000 });
        ctx.toast('info', `回归已受理 ${r.jobId.slice(0, 8)}`);
      } catch (err) { ctx.fail(err, '运行回归'); }
    },
    'regress:report': async (t, e, ctx) => {
      const jobs = ctx.store.get().jobs || [];
      const latest = jobs.find((j) => j.kind === 'regression' && j.status === 'SUCCEEDED');
      if (!latest) return;
      const blob = new Blob([JSON.stringify(latest.result, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `regression-${latest.id}.json`;
      a.click();
      URL.revokeObjectURL(a.href);
    },
  },
};
