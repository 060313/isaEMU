// S2 命令客户端 + S3 事件与流式适配
// 组帧、超时、错误码翻译；事件按序号去重合并。视图不直接访问模型。

const ERR_TEXT = {
  1001: '界面参数不完整', 1002: '连接已断开，正在重连', 1003: '请求超时，可重试',
  2001: '该命令未在网关注册', 2002: '会话已过期，请重新进入工作区',
  2003: '并发会话已达上限，请关闭其他窗口', 2004: '操作过于频繁，请稍候',
  2005: '参数不合法', 2101: '引擎版本与规范快照不匹配，需重新发布',
  2201: '作业已结束或不存在', 2202: '作业已取消', 2301: '内核不可达',
  2302: '协议帧损坏，连接已断开', 2401: '控制器内部错误',
  3101: '指令编码与已有条目冲突', 3102: '规范缺少必需项', 3103: 'mask 必须覆盖主操作码字段',
  3104: 'value 含 mask 之外的位', 3105: '已发布版本不可修改，请基于它新建草稿',
  3106: '自检轨迹与参照不一致', 3107: '所引用的扩展未定义',
  3201: '文件不存在', 3202: '汇编未通过', 3203: '文件已被他处修改',
  3204: '链接未通过', 3205: '映像布局不合法',
  3301: '所需外部工具未安装', 3303: '反汇编工具不可达，已降级为十六进制',
  3401: '轨迹不存在', 3402: '轨迹为空', 3403: '轨迹已被裁剪，该区段不可读',
  3404: '未定义编码', 3405: '访存越界', 3406: '达到指令上限',
  3407: '断点地址不合法', 3408: '分歧记录已失效，请重新比对', 3409: '尚未装载程序',
};

export class EmuError extends Error {
  constructor(raw) {
    const e = raw || {};
    super(e.text || ERR_TEXT[e.code] || e.message || '未知错误');
    this.name = 'EmuError';
    this.code = e.code || 0;
    this.detail = e.detail || '';
    this.location = e.location || null;
    this.retryable = !!e.retryable;
    this.raw = e.message || '';
  }
  get where() {
    const l = this.location || {};
    if (l.file) return `${l.file}${l.line ? ':' + l.line : ''}`;
    if (l.component) return `${l.component}${l.field ? '.' + l.field : ''}`;
    return '';
  }
}

export class CommandClient {
  constructor(base) {
    this.base = base || '';
    this.seq = 0;
    this.timeout = 30000;
    this.sid = null;
    this.pending = new Map();
  }

  setSession(sid) { this.sid = sid; }

  async send(op, payload, opts) {
    const o = opts || {};
    const id = ++this.seq;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), o.timeout || this.timeout);
    try {
      const res = await fetch(this.base + '/api/command', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ op, payload: payload || {}, sid: this.sid }),
        signal: ctrl.signal,
      });
      if (!res.ok) throw new EmuError({ code: 2401, message: 'HTTP ' + res.status });
      const j = await res.json();
      if (!j.ok) throw new EmuError(j.error);
      return j.data;
    } catch (e) {
      if (e.name === 'AbortError') throw new EmuError({ code: 1003, message: '请求超时', retryable: true });
      if (e instanceof EmuError) throw e;
      throw new EmuError({ code: 1002, message: e.message, retryable: true });
    } finally {
      clearTimeout(timer);
    }
  }
}

export class EventChannel {
  constructor(opts) {
    const o = opts || {};
    this.url = (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/api/events';
    this.handlers = new Map();
    this.ws = null;
    this.seq = 0;
    this.retry = 0;
    this.closed = false;
    this.onStatus = o.onStatus || (() => {});
  }

  subscribe(type, fn) {
    if (!this.handlers.has(type)) this.handlers.set(type, []);
    this.handlers.get(type).push(fn);
    return () => {
      const arr = this.handlers.get(type) || [];
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
    };
  }

  connect() {
    this.closed = false;
    const ws = new WebSocket(this.url);
    this.ws = ws;
    ws.onopen = () => { this.retry = 0; this.onStatus(true); };
    ws.onmessage = (m) => {
      let evt;
      try { evt = JSON.parse(m.data); } catch (e) { return; }
      if (evt.eventSeq) {
        if (evt.eventSeq <= this.seq) return;   // 重复事件丢弃
        this.seq = evt.eventSeq;
      }
      for (const fn of this.handlers.get(evt.type) || []) { try { fn(evt); } catch (e) { console.error(e); } }
      for (const fn of this.handlers.get('*') || []) { try { fn(evt); } catch (e) { console.error(e); } }
    };
    ws.onclose = () => {
      this.onStatus(false);
      if (this.closed) return;
      this.retry = Math.min(this.retry + 1, 6);
      setTimeout(() => this.connect(), 500 * this.retry);
    };
    ws.onerror = () => { try { ws.close(); } catch (e) { /* ignore */ } };
  }

  close() { this.closed = true; if (this.ws) this.ws.close(); }
}

export const errText = (code) => ERR_TEXT[code] || ('错误码 ' + code);
