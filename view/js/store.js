// S1 视图状态：单一数据源；组件只能通过选择器读取状态，状态只能由 action 修改。
export const EMPTY = {
  page: 'home',
  conn: { modelReady: false, ws: false },
  sid: null,
  evtSeq: 0,
  caps: null,
  stats: null,
  files: [],
  specs: [],
  draft: { instructions: [], count: 0, baseVersion: null, specId: null },
  check: null,
  form: { name: '', fmt: 'I', mask: '0x0000707f', value: '0x00000013', desc: '' },
  editor: { path: '', text: '', rev: null, diags: [], hints: [], dirty: false, cursorLine: 1 },
  build: null,
  run: { state: 'IDLE', seq: 0, pc: 0, traceId: null, tracing: true, reason: null, hasImage: false },
  snap: null,
  mem: { addr: 0, len: 256 },
  bp: [],
  traces: [],
  activeTrace: null,
  refTrace: null,
  diff: null,
  first: null,
  jobs: [],
  builds: [],
  regress: null,
  explain: '',
  toasts: [],
  health: null,
  series: null,
  tracePage: null,
  refPage: null,
};

let uid = 1;

export class ViewModelStore {
  constructor() {
    this.state = JSON.parse(JSON.stringify(EMPTY));
    this.subs = [];
  }

  get() { return this.state; }

  select(fn) { return fn(this.state); }

  subscribe(fn) { this.subs.push(fn); return () => { const i = this.subs.indexOf(fn); if (i >= 0) this.subs.splice(i, 1); }; }

  emit(action) {
    // 输入类 action 只改状态不重渲染，避免重建 DOM 导致光标丢失
    if (action && action.noRender) return;
    for (const f of this.subs) { try { f(this.state, action); } catch (e) { console.error(e); } }
  }

  dispatch(action) {
    const a = action || {};
    switch (a.type) {
      case 'conn': Object.assign(this.state.conn, a.value); break;
      case 'page': this.state.page = a.value; break;
      case 'session': this.state.sid = a.value; break;
      case 'evtSeq': this.state.evtSeq = a.value; break;
      case 'caps': this.state.caps = a.value; break;
      case 'stats': this.state.stats = a.value; break;
      case 'health': this.state.health = a.value; break;
      case 'files': this.state.files = a.value || []; break;
      case 'specs': this.state.specs = a.value || []; break;
      case 'draft': this.state.draft = Object.assign({}, this.state.draft, a.value); break;
      case 'check': this.state.check = a.value; break;
      case 'form': Object.assign(this.state.form, a.value); break;
      case 'editor': Object.assign(this.state.editor, a.value); break;
      case 'build': this.state.build = a.value; break;
      case 'run': Object.assign(this.state.run, a.value); break;
      case 'snap': this.state.snap = a.value; break;
      case 'mem': Object.assign(this.state.mem, a.value); break;
      case 'bp': this.state.bp = a.value || []; break;
      case 'traces': this.state.traces = a.value || []; break;
      case 'activeTrace': this.state.activeTrace = a.value; break;
      case 'refTrace': this.state.refTrace = a.value; break;
      case 'diff': this.state.diff = a.value; break;
      case 'first': this.state.first = a.value; break;
      case 'jobs': this.state.jobs = a.value || []; break;
      case 'builds': this.state.builds = a.value || []; break;
      case 'regress': this.state.regress = a.value; break;
      case 'explain': this.state.explain = a.value || ''; break;
      case 'series': this.state.series = a.value; break;
      case 'tracePage': this.state.tracePage = a.value; break;
      case 'refPage': this.state.refPage = a.value; break;
      case 'toast': {
        const t = Object.assign({ id: uid++ }, a.value);
        this.state.toasts.push(t);
        const ttl = t.ttl || (t.kind === 'err' ? 7000 : 3500);
        setTimeout(() => { this.state.toasts = this.state.toasts.filter((x) => x.id !== t.id); this.emit({ type: 'toast.expire' }); }, ttl);
        break;
      }
      case 'reset':
        this.state = JSON.parse(JSON.stringify(EMPTY));
        break;
      default: break;
    }
    this.emit(action);
  }
}
