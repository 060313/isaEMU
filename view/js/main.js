// E3 路由与外壳：标题栏、活动栏、资源管理器、页签、面包屑、输出面板、状态栏、命令中心
import { CommandClient, EventChannel, EmuError } from './api.js';
import { ViewModelStore } from './store.js';
import home from './pages/home.js';
import spec from './pages/spec.js';
import editor from './pages/editor.js';
import runPage from './pages/run.js';
import inspect from './pages/inspect.js';
import trace from './pages/trace.js';
import regress from './pages/regress.js';

export const store = new ViewModelStore();
export const api = new CommandClient('');
const PAGES = [home, spec, editor, runPage, inspect, trace, regress];
const byId = Object.fromEntries(PAGES.map((p) => [p.id, p]));

export const ACTIONS = {};
for (const p of PAGES) Object.assign(ACTIONS, p.actions || {});

const el = (id) => document.getElementById(id);
const $content = el('content');

// ---------- 纯界面状态（不进 ViewModel，不参与业务） ----------
const UI = {
  theme: document.documentElement.dataset.theme === 'light' ? 'light' : 'dark',
  sidebar: ls('isaemu.sidebar') !== '0',
  panel: ls('isaemu.panel') === '1',
  tabs: [],
  menu: null,
  open: { files: true, specs: true, traces: true, caps: true },
  pal: { open: false, idx: 0, list: [] },
};
const LOG = [];

function ls(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
function lsSet(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* 隐私模式忽略 */ } }

export function toast(kind, title, err) {
  const body = typeof title === 'string' ? title : (title && title.message) || '';
  const e = err || (title && title.code ? title : null);
  store.dispatch({ type: 'toast', value: { kind, text: body, code: e ? e.code : null, where: e && e.where ? e.where : '' } });
  pushLog(kind === 'err' ? 'err' : kind === 'ok' ? 'ok' : 'inf', '提示', body + (e && e.code ? `（码值 ${e.code}）` : ''));
}

export function fail(e, scene) {
  const err = e instanceof EmuError ? e : new EmuError({ code: 2401, message: e.message });
  store.dispatch({ type: 'toast', value: { kind: 'err', text: (scene ? scene + '：' : '') + err.message, code: err.code, where: err.where } });
  pushLog('err', scene || '失败', `${err.message}${err.code ? ' · ' + err.code : ''}${err.where ? ' · ' + err.where : ''}`);
  return err;
}

export function go(id) {
  if (!byId[id]) return;
  location.hash = '#/' + id;
}

export function esc(v) {
  return String(v === undefined || v === null ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function hex(v, w) {
  const n = Number(v) >>> 0;
  return '0x' + n.toString(16).padStart(w || 8, '0');
}

// ---------- 图标 ----------
const I = (d, extra) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">${d}${extra || ''}</svg>`;
const ICON = {
  home: I('<path d="M4 10.5 12 4l8 6.5V20H4z"/><path d="M9.6 20v-5.4h4.8V20"/>'),
  spec: I('<path d="M4 7h8M18 7h2M4 12h4M12 12h8M4 17h9M19 17h1"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="12" r="2"/><circle cx="16" cy="17" r="2"/>'),
  editor: I('<path d="M13 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V9z"/><path d="M13 3v6h6"/><path d="M10 13.5 8 15.5l2 2M14 13.5l2 2-2 2"/>'),
  run: I('<circle cx="12" cy="12" r="9"/><path d="M10 8.4 16 12l-6 3.6z"/>'),
  inspect: I('<rect x="6" y="6" width="12" height="12" rx="1.4"/><rect x="9.6" y="9.6" width="4.8" height="4.8"/><path d="M9.5 3v3M14.5 3v3M9.5 18v3M14.5 18v3M3 9.5h3M3 14.5h3M18 9.5h3M18 14.5h3"/>'),
  trace: I('<circle cx="7" cy="6" r="2.2"/><circle cx="17" cy="18" r="2.2"/><path d="M7 8.2V14a2 2 0 0 0 2 2h5.6"/><path d="M17 15.8V10a2 2 0 0 0-2-2H9.4"/>'),
  regress: I('<rect x="5" y="3.5" width="14" height="17" rx="2"/><path d="M9 3.5V2.6h6v.9"/><path d="M8.6 12.4l2.2 2.2 4.4-4.4"/>'),
  gear: I('<circle cx="12" cy="12" r="3"/><path d="M12 3v2.6M12 18.4V21M3 12h2.6M18.4 12H21M5.7 5.7l1.9 1.9M16.4 16.4l1.9 1.9M18.3 5.7l-1.9 1.9M7.6 16.4l-1.9 1.9"/>'),
  help: I('<circle cx="12" cy="12" r="9"/><path d="M9.7 9.4a2.5 2.5 0 1 1 3.4 2.3c-.7.4-1.1 1-1.1 1.8"/><circle cx="12" cy="17" r=".9" fill="currentColor" stroke="none"/>'),
  file: I('<path d="M13 3H7a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1V8z"/><path d="M13 3v5h5"/>'),
  layer: I('<path d="M12 3 3.5 7.5 12 12l8.5-4.5z"/><path d="M3.5 12.5 12 17l8.5-4.5"/>'),
  route: I('<path d="M5 19V7a3 3 0 0 1 3-3h9"/><path d="M14.5 2.4 17 4l-2.5 1.6"/><circle cx="5" cy="20" r="1.6"/>'),
  chev: '<svg class="chev i" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M4.5 6.5 8 10l3.5-3.5"/></svg>',
  plug: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M9 3v5M15 3v5"/><path d="M6.5 8h11v3a5.5 5.5 0 0 1-11 0z"/><path d="M12 16.5V21"/></svg>',
  x: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/></svg>',
  sun: I('<circle cx="12" cy="12" r="4"/><path d="M12 2.6v2.2M12 19.2v2.2M2.6 12h2.2M19.2 12h2.2M5.5 5.5l1.6 1.6M16.9 16.9l1.6 1.6M18.5 5.5l-1.6 1.6M7.1 16.9l-1.6 1.6"/>'),
  moon: I('<path d="M20 14.5A8 8 0 0 1 9.5 4a8.2 8.2 0 1 0 10.5 10.5z"/>'),
};

const PAGEMETA = {
  home: { group: '入口', crumb: '工作区选择' },
  spec: { group: '设计', crumb: 'ISA 规范定义' },
  editor: { group: '编辑', crumb: '源程序' },
  run: { group: '运行', crumb: '执行与断点' },
  inspect: { group: '检视', crumb: '现场与信号' },
  trace: { group: '比对', crumb: '参照 / 实测' },
  regress: { group: '回归', crumb: '用例结果' },
};

// ---------- 输出面板日志 ----------
function pushLog(kind, tag, text) {
  const d = new Date();
  const t = [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':');
  LOG.push({ t, kind, tag, text });
  if (LOG.length > 300) LOG.shift();
}

// 所有命令都留痕：面板里能看到发出与返回
const rawSend = api.send.bind(api);
api.send = async (op, payload, o) => {
  const t0 = (window.performance || Date).now();
  try {
    const r = await rawSend(op, payload, o);
    pushLog('ok', op, `完成 ${Math.round(((window.performance || Date).now() - t0))}ms`);
    if (UI.panel) renderPanel();
    return r;
  } catch (e) {
    pushLog('err', op, `${e.code || ''} ${e.message}`);
    if (UI.panel) renderPanel();
    throw e;
  }
};

// ---------- 渲染 ----------
export function render(opts) {
  const s = store.get();
  const page = byId[s.page] || home;
  const ctx = { api, store, go, toast, fail, render };

  ensureTab(s.page);
  $content.innerHTML = page.render(s, ctx);

  el('main').classList.toggle('no-side', !UI.sidebar);
  renderActivity(s);
  renderTabs(s);
  renderSidebar(s);
  renderCrumbs(s);
  renderStatus(s);
  renderTitle(s);
  renderPanel();
  renderMenus();

  if (page.afterRender) { try { page.afterRender(s, opts); } catch (e) { console.error(e); } }
  el('toasts').innerHTML = s.toasts.map((t) =>
    `<div class="toast ${t.kind === 'err' ? 'err' : t.kind === 'ok' ? 'ok' : ''}">${esc(t.text)}${t.code ? `<div class="code">码值 ${t.code}${t.where ? ' · ' + esc(t.where) : ''}</div>` : ''}</div>`).join('');
}

function renderTitle(s) {
  el('theme-icon').innerHTML = UI.theme === 'dark' ? ICON.sun : ICON.moon;
  const chip = el('tb-model');
  chip.textContent = s.conn.modelReady ? '内核在线' : '内核离线';
  chip.className = 'tb-chip ' + (s.conn.modelReady ? 'ok' : 'bad');
}

function renderActivity(s) {
  const items = PAGES.map((p) => `
    <button class="act ${p.id === s.page ? 'on' : ''}" data-act="nav:go" data-page="${p.id}" title="${esc(p.title)}">${ICON[p.id] || ICON.home}</button>`).join('');
  const extra = `
    <div class="act-bottom">
      <button class="act" data-act="ui:panel" title="输出面板（Ctrl+J）">${ICON.layer}</button>
      <button class="act" data-act="ui:theme" title="切换主题">${UI.theme === 'dark' ? ICON.sun : ICON.moon}</button>
      <button class="act" data-act="ui:about" title="关于 isaEMU">${ICON.help}</button>
    </div>`;
  el('activity').innerHTML = items + extra;
}

function tabLabel(id) {
  const p = byId[id];
  if (!p) return id;
  return id === 'editor' ? (store.get().editor.path || 'untitled.s') : p.title;
}

function ensureTab(id) {
  if (!id || !byId[id]) return;
  if (!UI.tabs.includes(id)) {
    UI.tabs.push(id);
    if (UI.tabs.length > 8) UI.tabs.shift();
    try { sessionStorage.setItem('isaemu.tabs', UI.tabs.join(',')); } catch (e) { /* ignore */ }
  }
}

function renderTabs(s) {
  const box = el('tabs');
  if (!UI.tabs.length) { box.innerHTML = '<div class="tab-empty">没有打开的页签</div>'; return; }
  box.innerHTML = UI.tabs.map((id) => {
    const p = byId[id];
    const dirty = id === 'editor' && s.editor.dirty;
    return `<div class="tab ${id === s.page ? 'on' : ''} ${dirty ? 'dirty' : ''}" data-act="tab:go" data-page="${id}" title="${esc(tabLabel(id))}">
      <span class="ico">${(ICON[id] || ICON.file)}</span>
      <span class="nm">${esc(tabLabel(id))}</span>
      <span class="x" data-act="tab:close" data-page="${id}" title="关闭">${ICON.x}</span>
    </div>`;
  }).join('');
}

function renderCrumbs(s) {
  const id = s.page;
  const p = byId[id];
  const m = PAGEMETA[id] || { group: '工作区', crumb: p ? p.title : '' };
  const right = [
    s.sid ? `<span class="mono">sid ${esc(s.sid.slice(0, 10))}</span>` : '',
    s.run && s.run.state ? `<span>状态 <b class="acc-text">${esc(s.run.state)}</b></span>` : '',
    `<span class="mono">seq ${s.run ? s.run.seq || 0 : 0}</span>`,
  ].filter(Boolean).join('<span class="sep">·</span>');
  el('crumbs').innerHTML = `
    <span>isaEMU</span><span class="sep">›</span>
    <span>${esc(m.group)}</span><span class="sep">›</span>
    <span class="cur">${esc(m.crumb)}</span>
    ${id === 'editor' && s.editor.path ? `<span class="sep">·</span><span class="mono">${esc(s.editor.path)}</span>` : ''}
    <span class="push">${right}</span>`;
}

function renderSidebar(s) {
  const files = (s.files || []).filter((f) => /\.s$/i.test(f.path));
  const specs = s.specs || [];
  const traces = (s.traces || []).slice().reverse().slice(0, 8);
  const group = (key, icon, title, count, body) => `
    <div class="side-group">
      <div class="side-group-head ${UI.open[key] ? '' : 'closed'}" data-act="ui:group" data-group="${key}">
        <span class="ico">${icon}</span>${chevSvg(UI.open[key])}
        <span>${title}</span><span class="cnt">${count}</span>
      </div>
      ${UI.open[key] ? body : ''}
    </div>`;

  const fileRows = files.length ? files.map((f) => `
    <div class="side-item ${(s.editor.path || '') === f.path && s.page === 'editor' ? 'on' : ''}" data-act="side:file" data-path="${esc(f.path)}">
      <span class="fi">${ICON.file}</span><span class="nm">${esc(f.path)}</span><span class="k">r${f.rev}</span>
    </div>`).join('') : '<div class="side-empty">尚无源文件</div>';

  const specRows = specs.length ? specs.slice().reverse().map((v) => `
    <div class="side-item" data-act="nav:go" data-page="spec">
      <span class="fi">${ICON.file}</span><span class="nm">v${v.versionNo} · ${v.count} 条</span><span class="k">${esc(String(v.checksum || '').slice(0, 6))}</span>
      <span class="x" data-act="spec:del" data-id="${esc(v.id)}" title="删除该版本">×</span>
    </div>`).join('') : '<div class="side-empty">未发布版本</div>';

  const traceRows = traces.length ? traces.map((t) => `
    <div class="side-item ${s.activeTrace === t.id ? 'on' : ''}" data-act="nav:go" data-page="trace">
      <span class="fi">${ICON.route}</span><span class="nm mono">${esc(String(t.id).slice(0, 12))}</span><span class="k">${t.recordCount || 0}</span>
      <span class="x" data-act="trace:del" data-id="${esc(t.id)}" title="删除该轨迹">×</span>
    </div>`).join('') : '<div class="side-empty">尚无轨迹</div>';

  const caps = s.caps || {};
  const capBody = `<div class="caps">
    <div>宿主编译 <b class="${caps.compiler ? 'ok-text' : 'warn-text'}">${caps.compiler ? '可用' : '未安装'}</b></div>
    <div>反汇编 <b class="${caps.disasm ? 'ok-text' : 'warn-text'}">${caps.disasm ? '内置' : '降级'}</b></div>
    <div>规范库 <b>${specs.length} 个版本</b></div>
    <div>轨迹 <b>${(s.traces || []).length} 条</b></div>
    <div>数据 <b>${s.stats && s.stats.available ? 'SQLite · ' + s.stats.tables + ' 表' : '内存态'}</b></div>
  </div>`;

  el('side-body').innerHTML =
    group('files', ICON.file, '工作区', files.length, fileRows) +
    group('specs', ICON.spec, '规范版本', specs.length, specRows) +
    group('traces', ICON.trace, '轨迹', (s.traces || []).length, traceRows) +
    group('caps', ICON.gear, '能力', '', capBody);
}

function chevSvg(open) {
  return `<svg class="chev i" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" style="width:12px;height:12px;${open ? '' : 'transform:rotate(-90deg)'}"><path d="M4.5 6.5 8 10l3.5-3.5"/></svg>`;
}

function renderStatus(s) {
  const diags = s.editor.diags || [];
  const errs = diags.filter((d) => d.severity === 'error').length;
  const warns = diags.length - errs;
  const run = s.run || {};
  const jobs = (s.jobs || []).filter((j) => j.status === 'RUNNING' || j.status === 'QUEUED').length;
  el('status').innerHTML = `
    <span class="st clickable" data-act="st:model" title="模型进程状态">${ICON.plug}${s.conn.modelReady ? '内核已连接' : '内核不可达'}</span>
    <span class="st" title="工作区">ws-default</span>
    <span class="st clickable" data-act="nav:go" data-page="editor" title="问题"><span class="st-ico">✖</span> ${errs} <span class="st-sep">·</span> <span class="st-ico">▲</span> ${warns}</span>
    <span class="st" title="未完成作业">队列 ${jobs}</span>
    <span class="st-right">
      <span class="st mono" title="当前状态">${esc(run.state || 'IDLE')}</span>
      <span class="st mono">seq ${run.seq || 0}</span>
      <span class="st mono">pc 0x${Number(run.pc || 0).toString(16)}</span>
      <span class="st">空格: 4</span>
      <span class="st">UTF-8</span>
      <span class="st">LF</span>
      <span class="st">RISC-V ASM</span>
      <span class="st clickable" data-act="ui:about" title="服务地址">:8787</span>
      <span class="st" id="status-clock">--:--:--</span>
    </span>`;
  const c = el('status-clock');
  if (c) c.textContent = new Date().toLocaleTimeString('zh-CN', { hour12: false });
}

function renderPanel() {
  const box = el('panelview');
  box.hidden = !UI.panel;
  if (!UI.panel) return;
  const body = el('pv-body');
  body.innerHTML = LOG.length ? LOG.map((l) =>
    `<div class="logline ${l.kind === 'err' ? 'err' : l.kind === 'ok' ? 'ok' : ''}"><span class="t">${l.t}</span><span class="k">${esc(l.tag)}</span><span class="m">${esc(l.text)}</span></div>`).join('')
    : '<div class="logline"><span class="m dim">暂无输出。命令与事件会追加到这里。</span></div>';
  body.scrollTop = body.scrollHeight;
}

// ---------- 菜单 ----------
const MENUS = [
  { name: '文件', items: [
    { label: '新建源文件', kbd: 'Ctrl+N', act: 'editor:new' },
    { label: '保存', kbd: 'Ctrl+S', act: 'editor:save' },
    { sep: true },
    { label: '关闭当前页签', kbd: 'Ctrl+W', fn: () => closeTab(store.get().page) },
  ] },
  { name: '编辑', items: [
    { label: '示例：1..10 求和', fn: () => invoke('editor:example', { name: 'sum' }) },
    { label: '示例：阶乘（递归）', fn: () => invoke('editor:example', { name: 'fact' }) },
    { label: '示例：斐波那契', fn: () => invoke('editor:example', { name: 'fib' }) },
  ] },
  { name: '运行', items: [
    { label: '汇编并装载', fn: () => invoke('editor:build') },
    { label: '载入并运行', kbd: 'Ctrl+F5', fn: () => invoke('editor:run') },
    { sep: true },
    { label: '单步', fn: () => invoke('run:step') },
    { label: '暂停', fn: () => invoke('run:pause') },
    { label: '复位', fn: () => invoke('run:reset') },
    { sep: true },
    { label: '运行批量回归', fn: () => invoke('regress:run') },
  ] },
  { name: '视图', items: [
    { label: '命令中心', kbd: 'Ctrl+Shift+P', fn: () => openPalette() },
    { label: '切换侧栏', kbd: 'Ctrl+B', fn: () => toggleSidebar() },
    { label: '切换输出面板', kbd: 'Ctrl+J', fn: () => togglePanel() },
    { label: '切换主题（Dark+ / Light+）', fn: () => toggleTheme() },
  ] },
  { name: '帮助', items: [
    { label: '关于 isaEMU', fn: () => invoke('ui:about') },
    { label: '内核状态', fn: () => invoke('st:model') },
  ] },
];

function renderMenus() {
  const box = el('menus');
  const openIdx = UI.menu;
  box.innerHTML = MENUS.map((m, i) => `
    <div class="menu ${openIdx === i ? 'on' : ''}">
      <button data-act="menu:toggle" data-i="${i}">${m.name}</button>
      ${openIdx === i ? `<div class="dropdown">${m.items.map((it, k) => it.sep
        ? '<div class="sep"></div>'
        : `<button data-act="menu:item" data-i="${i}" data-k="${k}">${esc(it.label)}${it.kbd ? `<span class="kbd">${it.kbd}</span>` : ''}</button>`).join('')}</div>` : ''}
    </div>`).join('');
}

// ---------- 命令中心 ----------
function commands() {
  const list = PAGES.map((p) => ({ label: `前往：${p.title}`, tag: p.id, kbd: '', run: () => go(p.id) }));
  const extra = [
    { label: '载入示例并运行', tag: 'demo', run: () => invoke('home:demo') },
    { label: '汇编并装载', tag: 'asm', run: () => invoke('editor:build') },
    { label: '载入并运行', tag: 'run', run: () => invoke('editor:run') },
    { label: '单步执行', tag: 'step', run: () => invoke('run:step') },
    { label: '复位模拟器', tag: 'reset', run: () => invoke('run:reset') },
    { label: '生成参照轨迹', tag: 'trace', run: () => invoke('trace:ref') },
    { label: '比对两侧轨迹', tag: 'cmp', run: () => invoke('trace:compare') },
    { label: '首错定位', tag: 'diff', run: () => invoke('trace:first') },
    { label: '运行批量回归', tag: 'regress', run: () => invoke('regress:run') },
    { label: '切换主题', tag: 'theme', run: () => toggleTheme() },
    { label: '切换侧栏', tag: 'view', kbd: 'Ctrl+B', run: () => toggleSidebar() },
    { label: '切换输出面板', tag: 'view', kbd: 'Ctrl+J', run: () => togglePanel() },
  ];
  return list.concat(extra);
}

function openPalette() {
  UI.pal.open = true;
  UI.pal.idx = 0;
  UI.pal.list = commands();
  el('palette').hidden = false;
  const input = el('palette-input');
  input.value = '';
  renderPalette('');
  input.focus();
}

function closePalette() {
  UI.pal.open = false;
  el('palette').hidden = true;
}

function renderPalette(q) {
  const query = (q || '').toLowerCase();
  const list = commands().filter((c) => !query || c.label.toLowerCase().includes(query) || (c.tag || '').includes(query));
  UI.pal.list = list;
  if (UI.pal.idx >= list.length) UI.pal.idx = Math.max(0, list.length - 1);
  el('palette-list').innerHTML = list.length ? list.map((c, i) => `
    <div class="palette-item ${i === UI.pal.idx ? 'on' : ''}" data-act="pal:pick" data-i="${i}">
      <span>${esc(c.label)}</span><span class="tag">${esc(c.tag || '')}</span>${c.kbd ? `<span class="kbd">${c.kbd}</span>` : ''}
    </div>`).join('') : '<div class="palette-item dim">没有匹配的命令</div>';
}

function runPalette() {
  const c = UI.pal.list[UI.pal.idx];
  closePalette();
  if (c) Promise.resolve(c.run()).catch((e) => fail(e, '执行命令'));
}

// ---------- 界面动作 ----------
function toggleTheme() {
  UI.theme = UI.theme === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = UI.theme;
  lsSet('isaemu.theme', UI.theme);
  render();
}

function toggleSidebar() {
  UI.sidebar = !UI.sidebar;
  lsSet('isaemu.sidebar', UI.sidebar ? '1' : '0');
  render();
}

function togglePanel() {
  UI.panel = !UI.panel;
  lsSet('isaemu.panel', UI.panel ? '1' : '0');
  renderPanel();
}

function closeTab(id) {
  const i = UI.tabs.indexOf(id);
  if (i < 0) return;
  UI.tabs.splice(i, 1);
  try { sessionStorage.setItem('isaemu.tabs', UI.tabs.join(',')); } catch (e) { /* ignore */ }
  if (id === store.get().page) {
    const next = UI.tabs[Math.max(0, i - 1)] || 'home';
    go(next);
  } else render();
}

function invoke(act, ds) {
  const fn = ACTIONS[act];
  if (!fn) return Promise.resolve();
  const node = { dataset: ds || {}, tagName: 'BUTTON' };
  const ctx = { api, store, go, toast, fail, render };
  return Promise.resolve(fn(node, { preventDefault() {}, target: node, stopPropagation() {} }, ctx));
}

ACTIONS['nav:go'] = async (t) => { go(t.dataset.page); };
ACTIONS['tab:go'] = async (t) => {
  go(t.dataset.page);
};
ACTIONS['tab:close'] = async (t, e) => { e.stopPropagation(); closeTab(t.dataset.page); };
ACTIONS['ui:theme'] = async () => { toggleTheme(); };
ACTIONS['ui:sidebar'] = async () => { toggleSidebar(); };
ACTIONS['ui:panel'] = async () => { togglePanel(); };
ACTIONS['ui:group'] = async (t) => { UI.open[t.dataset.group] = !UI.open[t.dataset.group]; render(); };
ACTIONS['ui:about'] = async () => {
  const s = store.get();
  toast('info', `isaEMU v0.1.0 · 模型${s.conn.modelReady ? '在线' : '离线'} · 会话 ${s.sid ? s.sid.slice(0, 8) : '—'} · 命令 ${s.evtSeq} 事件`);
};
ACTIONS['side:file'] = async (t) => {
  if (store.get().page !== 'editor') { go('editor'); await wait(60); }
  try { await ACTIONS['editor:open'](t, {}, { api, store, go, toast, fail, render }); } catch (e) { fail(e, '打开文件'); }
};
ACTIONS['spec:del'] = async (t, e) => {
  e.stopPropagation();
  const id = t.dataset.id;
  const v = (store.get().specs || []).find((x) => x.id === id);
  if (!window.confirm(`删除版本 ${id}${v ? `（v${v.versionNo}，${v.count} 条指令）` : ''}？删除后不可恢复。`)) return;
  try {
    const r = await api.send('spec.deleteVersion', { specId: id });
    store.dispatch({ type: 'specs', value: r.versions });
    render();
    toast('ok', `已删除 v${r.versionNo}`);
  } catch (err) { fail(err, '删除版本'); }
};
ACTIONS['trace:del'] = async (t, e) => {
  e.stopPropagation();
  const id = t.dataset.id;
  if (!window.confirm(`删除轨迹 ${String(id).slice(0, 16)}？记录会一并清除，不可恢复。`)) return;
  try {
    await api.send('trace.delete', { traceId: id });
    // 删掉的可能正是当前 DUT/REF，页面上的页码与比对结果一并复位
    store.dispatch({ type: 'diff', value: null });
    store.dispatch({ type: 'first', value: null });
    store.dispatch({ type: 'tracePage', value: null });
    store.dispatch({ type: 'refPage', value: null });
    store.dispatch({ type: 'activeTrace', value: null });
    store.dispatch({ type: 'refTrace', value: null });
    await refreshTraces();
    render();
    toast('ok', '轨迹已删除');
  } catch (err) { fail(err, '删除轨迹'); }
};
ACTIONS['side:files'] = async () => { try { await refreshFiles(); render(); toast('ok', '文件列表已刷新'); } catch (e) { fail(e, '刷新文件'); } };
ACTIONS['st:model'] = async () => {
  try {
    const h = await fetch('/api/health').then((r) => r.json());
    toast(h.modelReady ? 'ok' : 'err', `内核${h.modelReady ? '在线' : '离线'} · 已运行 ${h.uptime}s · 处理 ${h.commands} 条命令`);
  } catch (e) { toast('err', '控制器不可达'); }
};
ACTIONS['menu:toggle'] = async (t) => {
  const i = Number(t.dataset.i);
  UI.menu = UI.menu === i ? null : i;
  renderMenus();
};
ACTIONS['menu:item'] = async (t) => {
  const m = MENUS[Number(t.dataset.i)];
  const it = m && m.items[Number(t.dataset.k)];
  UI.menu = null;
  renderMenus();
  if (!it) return;
  if (it.fn) await it.fn();
  else if (it.act) await invoke(it.act);
};
ACTIONS['pal:pick'] = async (t) => { UI.pal.idx = Number(t.dataset.i); runPalette(); };
ACTIONS['ui:palette'] = async () => { openPalette(); };

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- 事件委托 ----------
document.addEventListener('click', async (e) => {
  // 菜单外点关闭
  if (UI.menu !== null && !e.target.closest('.menu')) { UI.menu = null; renderMenus(); }
  const t = e.target.closest('[data-act]');
  if (!t || t.tagName === 'SELECT') return;
  const fn = ACTIONS[t.dataset.act];
  if (!fn) return;
  e.preventDefault();
  try { await fn(t, e, { api, store, go, toast, fail, render }); }
  catch (err) { fail(err, t.dataset.act); }
});

document.addEventListener('change', async (e) => {
  const t = e.target.closest('[data-act]');
  if (!t || t.tagName !== 'SELECT' || !$content.contains(t)) return;
  const fn = ACTIONS[t.dataset.act];
  if (!fn) return;
  try { await fn(t, e, { api, store, go, toast, fail, render }); } catch (err) { fail(err, t.dataset.act); }
});

$content.addEventListener('input', (e) => {
  const t = e.target.closest('[data-input]');
  if (!t) return;
  const key = t.dataset.input;
  const v = t.type === 'checkbox' ? t.checked : t.value;
  const [grp, field] = key.split('.');
  if (grp && field) {
    const nr = { noRender: true };
    if (grp === 'form') store.dispatch({ type: 'form', value: { [field]: v }, ...nr });
    else if (grp === 'editor') store.dispatch({ type: 'editor', value: { [field]: v }, ...nr });
    else if (grp === 'mem') store.dispatch({ type: 'mem', value: { [field]: v }, ...nr });
  }
  if (key === 'editor.text') { onEditorInput(t.value); renderTabs(store.get()); }
  if (key === 'form.name' || key === 'form.mask' || key === 'form.value' || key === 'form.fmt' || key === 'form.desc') renderFormEcho();
});

// ---------- 编辑器输入（防抖校验，只标记不阻断） ----------
let checkTimer = null;
function onEditorInput(text) {
  store.dispatch({ type: 'editor', value: { text, dirty: true }, noRender: true });
  updateGutterOnly();
  clearTimeout(checkTimer);
  checkTimer = setTimeout(async () => {
    const s = store.get();
    try {
      const r = await api.send('file.check', { text: s.editor.text, path: s.editor.path || 'untitled.s' });
      store.dispatch({ type: 'editor', value: { diags: r.check.diagnostics || [], hints: r.hints || s.editor.hints } });
      renderDiagOnly();
    } catch (e) { /* 校验失败不打断输入 */ }
  }, 200);
}

function updateGutterOnly() {
  const g = document.querySelector('.gutter');
  if (!g) return;
  const lines = store.get().editor.text.split('\n').length;
  g.innerHTML = Array.from({ length: Math.max(lines, 1) }, (_, i) => `<div>${i + 1}</div>`).join('');
}

function renderDiagOnly() {
  const s = store.get();
  const box = document.querySelector('#diags');
  if (box) box.innerHTML = diagRows(s.editor.diags);
  const g = document.querySelector('.gutter');
  if (g) {
    const bad = new Set(s.editor.diags.filter((d) => d.severity === 'error').map((d) => d.line));
    g.querySelectorAll('div').forEach((d, i) => d.classList.toggle('err', bad.has(i + 1)));
  }
  const badge = document.querySelector('#diag-count');
  if (badge) badge.textContent = s.editor.diags.length;
  renderStatus(s);
}

export function diagRows(list) {
  if (!list || !list.length) return '<div class="empty" style="padding:14px"><div class="big">没有问题</div><div>当前文件可汇编</div></div>';
  return `<table class="tbl"><thead><tr><th style="width:80px">码值</th><th style="width:90px">位置</th><th>说明</th></tr></thead><tbody>` +
    list.map((d) => `<tr><td class="mono ${d.severity === 'error' ? 'err-text' : 'warn-text'}">${d.code}</td><td class="mono">第 ${d.line} 行</td><td>${esc(d.message)}</td></tr>`).join('') +
    '</tbody></table>';
}

function renderFormEcho() {
  const s = store.get();
  const out = document.querySelector('#form-echo');
  if (out) out.textContent = `mask ${s.form.mask}  value ${s.form.value}`;
}

// ---------- 命令面板交互 ----------
el('palette-input').addEventListener('input', (e) => { UI.pal.idx = 0; renderPalette(e.target.value); });
el('palette-input').addEventListener('keydown', (e) => {
  const n = UI.pal.list.length;
  if (e.key === 'ArrowDown') { e.preventDefault(); UI.pal.idx = (UI.pal.idx + 1) % Math.max(1, n); renderPalette(el('palette-input').value); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); UI.pal.idx = (UI.pal.idx - 1 + n) % Math.max(1, n); renderPalette(el('palette-input').value); }
  else if (e.key === 'Enter') { e.preventDefault(); runPalette(); }
  else if (e.key === 'Escape') { closePalette(); }
});
el('palette').addEventListener('mousedown', (e) => { if (e.target === el('palette')) closePalette(); });

// ---------- 快捷键 ----------
document.addEventListener('keydown', (e) => {
  const mod = e.ctrlKey || e.metaKey;
  if (mod && e.shiftKey && (e.key === 'P' || e.key === 'p')) { e.preventDefault(); openPalette(); return; }
  if (mod && !e.shiftKey && (e.key === 'p' || e.key === 'P')) { e.preventDefault(); openPalette(); return; }
  if (e.key === 'F1') { e.preventDefault(); openPalette(); return; }
  if (mod && (e.key === 'b' || e.key === 'B')) { e.preventDefault(); toggleSidebar(); return; }
  if (mod && (e.key === 'j' || e.key === 'J')) { e.preventDefault(); togglePanel(); return; }
  if (mod && (e.key === 's' || e.key === 'S')) { e.preventDefault(); invoke('editor:save'); return; }
  if (mod && (e.key === 'w' || e.key === 'W')) { e.preventDefault(); closeTab(store.get().page); return; }
  if (mod && e.key === 'F5') { e.preventDefault(); invoke('editor:run'); return; }
  if (e.key === 'Escape' && UI.pal.open) closePalette();
});

// ---------- 路由 ----------
function route() {
  const id = (location.hash || '').replace(/^#\/?/, '') || 'home';
  const page = byId[id] ? id : 'home';
  const changed = store.get().page !== page;
  if (changed) store.dispatch({ type: 'page', value: page });
  if (changed || !byId[page]._entered) {
    byId[page]._entered = true;
    if (byId[page].onEnter) byId[page].onEnter({ api, store, go, toast, fail, render });
  }
  refreshTraces();
  render();
}

window.addEventListener('hashchange', route);

// ---------- 启动 ----------
async function boot() {
  // 上次离开时打开的页签
  try {
    const saved = sessionStorage.getItem('isaemu.tabs');
    if (saved) UI.tabs = saved.split(',').filter((x) => byId[x]).slice(0, 8);
  } catch (e) { /* ignore */ }
  store.subscribe(() => render());
  route();

  const ev = new EventChannel({
    onStatus: (ok) => { store.dispatch({ type: 'conn', value: { ws: ok } }); pushLog(ok ? 'ok' : 'err', '事件通道', ok ? 'WebSocket 已连接' : 'WebSocket 断开，自动重连'); },
  });
  window.__ev = ev;

  ev.subscribe('hello', (e) => { store.dispatch({ type: 'conn', value: { modelReady: !!e.modelReady } }); });
  ev.subscribe('model.connected', () => { store.dispatch({ type: 'conn', value: { modelReady: true } }); pushLog('ok', '模型', '进程已连接'); });
  ev.subscribe('model.disconnected', () => { store.dispatch({ type: 'conn', value: { modelReady: false } }); pushLog('err', '模型', '进程断开'); });
  ev.subscribe('state.changed', (e) => {
    store.dispatch({ type: 'evtSeq', value: e.eventSeq });
    store.dispatch({
      type: 'run',
      value: { state: e.state, seq: e.seq, pc: e.pc, reason: e.reason || store.get().run.reason, traceId: e.runId ? (store.get().run.traceId || e.traceId) : store.get().run.traceId },
    });
    const s = store.get();
    if (s.snap) {
      const changed = new Set((e.delta && e.delta.regs || []).map((r) => r.idx));
      s.snap.changed = Array.from(changed);
      if (e.pc !== undefined) s.snap.snapshot.pc = e.pc;
      if (e.seq !== undefined) s.snap.snapshot.seq = e.seq;
      s.snap.snapshot.state = e.state;
    }
    const hs = s.run.history || [];
    hs.push({ seq: e.seq, pc: e.pc });
    while (hs.length > 240) hs.shift();
    s.run.history = hs;
    if (e.explain) store.dispatch({ type: 'explain', value: e.explain });
    if (s.page === 'run' || s.page === 'inspect') render();
    else renderStatus(store.get());
  });
  ev.subscribe('run.finished', (e) => {
    store.dispatch({ type: 'run', value: { state: e.state, seq: e.seq, pc: e.pc, reason: e.reason, traceId: e.traceId } });
    store.dispatch({ type: 'evtSeq', value: e.eventSeq });
    toast(e.state === 'HALTED' ? 'ok' : 'info', `运行结束：${e.reason ? e.reason.text : e.state}，轨迹 ${e.traceCount} 条`);
    refreshTraces();
    render();
  });
  ev.subscribe('job.updated', (e) => {
    const s = store.get();
    const jobs = (s.jobs || []).filter((j) => j.id !== e.job.id);
    jobs.unshift(e.job);
    store.dispatch({ type: 'jobs', value: jobs.slice(0, 12) });
    pushLog(e.job.status === 'FAILED' ? 'err' : 'inf', '作业', `${e.job.kind} ${String(e.job.id).slice(0, 8)} → ${e.job.status}${e.job.stage ? ' · ' + e.job.stage : ''}`);
    if (e.job.status === 'SUCCEEDED' && e.job.kind === 'publish') {
      const r = e.job.result || {};
      // 发布成功就把“写到哪儿了”写进输出面板，并把产物列表刷一遍
      if (r.outDir) pushLog('inf', '产物', `${r.buildId || ''} → ${r.outDir}`);
      api.send('publish.list', {}).then((pb) => store.dispatch({ type: 'builds', value: pb.builds || [] })).catch(() => {});
      toast('ok', `发布成功，产物在 ${r.outDir || 'data/build/'}`);
    }
    if (e.job.status === 'SUCCEEDED' || e.job.status === 'FAILED') render();
  });
  ev.connect();

  try {
    const r = await fetch('/api/session').then((x) => x.json());
    if (r.ok) { api.setSession(r.data.sid); store.dispatch({ type: 'session', value: r.data.sid }); }
  } catch (e) { /* 会话失败不阻断启动 */ }
  try {
    const st = await api.send('workspace.stat', {});
    store.dispatch({ type: 'stats', value: st.stats });
    store.dispatch({ type: 'caps', value: { compiler: st.compiler, disasm: st.disasm } });
  } catch (e) { /* 降级启动 */ }
  try { await refreshFiles(); } catch (e) { /* ignore */ }
  try { await refreshStatus(); } catch (e) { /* 未装载时忽略 */ }
  try { const sp = await api.send('spec.list', {}); store.dispatch({ type: 'specs', value: sp.versions }); } catch (e) { /* ignore */ }
  try { const b = await api.send('bp.list', {}); store.dispatch({ type: 'bp', value: b.items }); } catch (e) { /* ignore */ }
  render();

  // 演示/截图用：?ui=palette|panel 直接展开对应界面，不写入偏好
  try {
    const ui = new URLSearchParams(location.search).get('ui');
    if (ui === 'palette') setTimeout(openPalette, 260);
    if (ui === 'panel') { UI.panel = true; renderPanel(); }
  } catch (e) { /* ignore */ }

  setInterval(() => {
    const c = el('status-clock');
    if (c) c.textContent = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  }, 1000);
}

export async function refreshFiles() {
  const r = await api.send('file.list', {});
  store.dispatch({ type: 'files', value: r.files });
  return r.files;
}

export async function refreshTraces() {
  try {
    const r = await api.send('trace.list', {});
    store.dispatch({ type: 'traces', value: r.traces });
    if (r.active) store.dispatch({ type: 'activeTrace', value: r.active });
    if (r.ref) store.dispatch({ type: 'refTrace', value: r.ref });
  } catch (e) { /* 无轨迹时静默 */ }
}

export async function refreshStatus() {
  try {
    const r = await api.send('run.status', {});
    store.dispatch({ type: 'run', value: { state: r.state, seq: r.seq, pc: r.pc, hasImage: r.hasImage, reason: r.reason, tracing: r.tracing } });
    return r;
  } catch (e) { return null; }
}

boot();
