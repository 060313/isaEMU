// P0 工作区选择：入口页。显示工作区、能力表与最近运行，是十二个用例动线的起点。
import { esc } from '../main.js';

export default {
  id: 'home',
  title: '工作区',
  render(s) {
    const st = s.stats || { available: false, counts: {} };
    const caps = s.caps || {};
    const runs = (st.counts && st.counts.run_manifest) || 0;
    const files = s.files || [];
    const specs = s.specs || [];
    return `
    <div class="page">
      <div class="grid" style="grid-template-columns: 1.2fr 1fr; flex:0 0 auto">
        <div class="panel">
          <div class="panel-head">工作区 <span class="sub">ws-default</span>
            <span class="right"><span class="badge ${s.conn.modelReady ? 'ok' : 'err'}">${s.conn.modelReady ? '内核在线' : '内核离线'}</span></span>
          </div>
          <div class="panel-body">
            <div class="kv">
              <div class="k">文件</div><div class="v">${files.length} 个源文件 / 构建产物</div>
              <div class="k">规范版本</div><div class="v">${specs.length ? 'v' + specs[specs.length - 1].versionNo + '（' + esc(specs[specs.length - 1].checksum) + '）' : '尚未发布'}</div>
              <div class="k">运行清单</div><div class="v">${runs} 次运行</div>
              <div class="k">持久化</div><div class="v">${st.available ? 'SQLite · ' + st.tables + ' 张表' : '降级为内存态'}</div>
              <div class="k">引擎版本</div><div class="v">${esc((s.health && s.health.ver) || '0.1.0')}</div>
            </div>
            <div class="split-h"></div>
            <div class="row wrap">
              <button class="btn primary" data-act="nav:go" data-page="spec">进入设计工作台</button>
              <button class="btn" data-act="nav:go" data-page="editor">编写程序</button>
              <button class="btn ghost" data-act="home:demo">载入示例并运行</button>
            </div>
            <div class="split-h"></div>
            <div class="hint">一个用例可以跨两个页面完成：设计工作台承接规范的定义、校验与发布，程序编辑承接编写、汇编与反汇编。</div>
          </div>
        </div>

        <div class="panel">
          <div class="panel-head">能力表 <span class="sub">缺失的工具在入口处即关闭</span></div>
          <div class="panel-body">
            <table class="tbl">
              <thead><tr><th>能力</th><th>来源</th><th style="width:88px">状态</th></tr></thead>
              <tbody>
                <tr><td>RV32I 汇编 / 反汇编</td><td class="mono">内置适配器</td><td><span class="badge ok">可用</span></td></tr>
                <tr><td>宿主编译（发布流水线）</td><td class="mono">gcc / clang</td><td>${caps.compiler ? '<span class="badge ok">可用</span>' : '<span class="badge warn">未安装</span>'}</td></tr>
                <tr><td>ISA 描述翻译</td><td class="mono">内置生成</td><td><span class="badge ok">可用</span></td></tr>
                <tr><td>轨迹存储</td><td class="mono">列式 + SQLite</td><td><span class="badge ok">可用</span></td></tr>
                <tr><td>RTL 对照（Verilator）</td><td class="mono">外部工具</td><td><span class="badge warn">未安装</span></td></tr>
              </tbody>
            </table>
            <div class="split-h"></div>
            <div class="hint">发布流水线在宿主编译缺失时会停在编译阶段并返回 3301，界面据此把“发布”标为不可用，而不是等点击后才失败。</div>
          </div>
        </div>
      </div>

      <div class="panel fill">
        <div class="panel-head">数据落点 <span class="sub">结构化数据入 SQLite，大对象入文件系统</span></div>
        <div class="panel-body flush scroll">
          ${st.available ? `<table class="tbl"><thead><tr><th style="width:200px">表</th><th style="width:120px">行数</th><th>说明</th></tr></thead><tbody>
            ${tableRows(st.counts)}
          </tbody></table>` : '<div class="empty"><div class="big">未启用数据库</div><div>node:sqlite 不可用，本次以内存态运行</div></div>'}
        </div>
      </div>
    </div>`;
  },
  actions: {
    'home:demo': async (t, e, ctx) => {
      const { api, store, go, toast, fail } = ctx;
      const demo = [
        '# 冒泡排序前奏：求和并写入内存',
        '    .text',
        '_start:',
        '    li   a0, 0',
        '    li   t0, 1',
        '    li   t1, 10',
        'loop:',
        '    add  a0, a0, t0',
        '    addi t0, t0, 1',
        '    ble  t0, t1, loop',
        '    sw   a0, -4(sp)',
        '    li   a7, 93',
        '    ecall',
      ].join('\n');
      try {
        await api.send('file.save', { path: 'demo.s', text: demo, baseRev: null });
        await api.send('asm.build', { path: 'demo.s' });
        await api.send('run.start', { trace: true, chunk: 200 });
        toast('ok', '示例已装载并开始运行');
        setTimeout(() => go('run'), 300);
      } catch (err) { fail(err, '载入示例'); }
    },
  },
};

const DESC = {
  spec_version: 'ISA 规范版本（只读快照）', workspace: '工作区', ws_file: '工作区文件索引',
  image: '映像与产物', run_manifest: '运行清单（可复现）', breakpoint: '断点与观察点',
  trace_run: '轨迹登记', trace_record: '轨迹记录行', trace_event: '冲刷与陷入',
  report: '比对报告', session: '会话与审计', app_user: '用户', tool_job: '外部作业登记', manual_cache: '手册缓存',
};
function tableRows(counts) {
  return Object.keys(DESC).map((k) => `<tr><td class="mono">${k}</td><td class="num">${counts[k] === undefined ? 0 : counts[k]}</td><td class="hint">${DESC[k]}</td></tr>`).join('');
}
