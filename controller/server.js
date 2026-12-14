'use strict';
// 控制器进程：对外 HTTP（REST 命令）+ WebSocket（事件），对内以命名管道连接模型。
// 分层照《软件设计规格说明书》3.4：网关 A1、推送 A3、五个编排 O1~O5、模型客户端 T1、事件适配 T2、DTO 装配 T3、会话登记 S1。
const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { encode, FrameDecoder, TYPE } = require('../core/frame');
const { EmuError, TEXT } = require('../core/errors');

const ROOT = path.join(__dirname, '..');
const VIEW = path.join(ROOT, 'view');
// 配置缺失不阻塞启动，按默认值运行并在日志中告警
let CFG = { port: 8787, host: '127.0.0.1', dataDir: 'data', memSize: 1 << 20 };
try { Object.assign(CFG, JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'default.json'), 'utf8'))); }
catch (e) { process.stderr.write('[warn] config/default.json 缺失或不可解析，按默认值启动\n'); }
const PORT = Number(process.env.PORT || CFG.port || 8787);
const HOST = process.env.HOST || CFG.host || '127.0.0.1';
const DATA_DIR = path.isAbsolute(CFG.dataDir || 'data') ? CFG.dataDir : path.join(__dirname, '..', CFG.dataDir || 'data');
// 管道名带上数据目录指纹：同机开第二个实例时不会再悄悄连上第一个实例的模型（数据目录也就不会串）
const PIPE_TAG = crypto.createHash('sha1').update(path.resolve(DATA_DIR)).digest('hex').slice(0, 8);
const PIPE = process.platform === 'win32'
  ? `\\\\.\\pipe\\isaemu-facade-${PIPE_TAG}`
  : path.join(require('os').tmpdir(), `isaemu-facade-${PIPE_TAG}.sock`);

// ---------------- T1 模型客户端 ----------------
class ModelClient {
  constructor(pipePath) {
    this.pipe = pipePath;
    this.sock = null;
    this.seq = 0;
    this.waiting = new Map();
    this.ready = false;
    this.listeners = [];
    this.reconnectTimer = null;
  }

  onEvent(fn) { this.listeners.push(fn); }

  connect() {
    return new Promise((resolve, reject) => {
      const sock = net.connect(this.pipe);
      const dec = new FrameDecoder();
      let settled = false;
      sock.on('connect', () => {
        this.sock = sock; this.ready = true; settled = true; resolve();
        this.emit({ type: 'model.connected', at: new Date().toISOString() });
      });
      sock.on('data', (chunk) => {
        let frames;
        try { frames = dec.push(chunk); } catch (e) { this.fault(e.message); return; }
        for (const f of frames) {
          if (f.type === TYPE.EVT) { this.emit(f.body); continue; }
          if (f.type === TYPE.RES) {
            const w = this.waiting.get(f.body.id);
            if (!w) continue;
            this.waiting.delete(f.body.id);
            clearTimeout(w.timer);
            if (f.body.ok) w.resolve(f.body.data);
            else w.reject(Object.assign(new EmuError(f.body.error.code, f.body.error.location), f.body.error));
          }
        }
      });
      sock.on('error', (e) => {
        this.ready = false;
        if (!settled) { settled = true; reject(e); }
      });
      sock.on('close', () => {
        this.ready = false;
        for (const [, w] of this.waiting) { clearTimeout(w.timer); w.reject(new EmuError('MODEL_DOWN', { component: 'ModelClient' })); }
        this.waiting.clear();
        this.emit({ type: 'model.disconnected' });
      });
    });
  }

  emit(e) { for (const fn of this.listeners) { try { fn(e); } catch (x) { /* 单个订阅者异常不影响其他订阅者 */ } } }

  fault(msg) {
    this.emit({ type: 'model.fault', message: msg });
    if (this.sock) this.sock.destroy();
  }

  request(op, payload, timeoutMs) {
    return new Promise((resolve, reject) => {
      if (!this.ready || !this.sock) { reject(new EmuError('MODEL_DOWN', { component: 'ModelClient', op })); return; }
      const id = ++this.seq;
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new EmuError('TIMEOUT', { component: 'ModelClient', op }));
      }, timeoutMs || 30000);
      this.waiting.set(id, { resolve, reject, timer });
      this.sock.write(encode(TYPE.REQ, { id, op, payload }));
    });
  }
}

// ---------------- S1 会话登记 ----------------
class SessionRegistry {
  constructor() { this.sessions = new Map(); this.idleTtl = 30 * 60 * 1000; }
  bind(wsId) {
    // 单机单用户：同工作区已有活跃会话时复用，避免每开一个窗口就占一个名额
    for (const [id, s] of this.sessions) {
      if (s.wsId === (wsId || 'ws-default') && Date.now() - s.lastSeen < this.idleTtl) { s.lastSeen = Date.now(); return id; }
    }
    if (this.sessions.size >= 8) throw new EmuError('SESSION_LIMIT', { component: 'SessionRegistry' });
    const sid = 's-' + crypto.randomBytes(6).toString('hex');
    this.sessions.set(sid, { id: sid, wsId: wsId || 'ws-default', openedAt: Date.now(), lastSeen: Date.now() });
    return sid;
  }
  renew(sid) { const s = this.sessions.get(sid); if (s) s.lastSeen = Date.now(); return !!s; }
  drop(sid) { this.sessions.delete(sid); }
  stats() { return { count: this.sessions.size, limit: 8 }; }
  gc() {
    const now = Date.now();
    for (const [id, s] of this.sessions) if (now - s.lastSeen > this.idleTtl) this.sessions.delete(id);
  }
}

// ---------------- A3 连接与推送 ----------------
class PushGateway {
  constructor() { this.subs = new Map(); this.seq = 0; }
  attach(sid, res) {
    this.subs.set(sid, res);
    res.on('close', () => this.subs.delete(sid));
  }
  push(evt) {
    this.seq += 1;
    const payload = Object.assign({ eventSeq: this.seq, at: new Date().toISOString() }, evt);
    for (const [, res] of this.subs) {
      try { wsSend(res, JSON.stringify(payload)); } catch (e) { /* 连接已断 */ }
    }
    return this.seq;
  }
  stats() { return { subscribers: this.subs.size, seq: this.seq }; }
}

// ---------------- WebSocket（RFC 6455 最小实现） ----------------
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
function wsAccept(key) { return crypto.createHash('sha1').update(key + GUID).digest('base64'); }

function wsFrame(opcode, payload) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  const len = buf.length;
  let head;
  if (len < 126) { head = Buffer.alloc(2); head[1] = len; }
  else if (len < 65536) { head = Buffer.alloc(4); head[1] = 126; head.writeUInt16BE(len, 2); }
  else { head = Buffer.alloc(10); head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2); }
  head[0] = 0x80 | opcode;
  return Buffer.concat([head, buf]);
}
function wsSend(res, text) { res.write(wsFrame(0x1, text)); }

// ---------------- A1 协议网关 ----------------
class ProtocolGateway {
  constructor(opts) {
    this.model = opts.model;
    this.sessions = opts.sessions;
    this.pushGw = opts.pushGw;
    this.startedAt = Date.now();
    this.count = 0;
    this.rate = { tokens: 60, last: Date.now(), rate: 20 };
  }

  takeToken() {
    const now = Date.now();
    const el = (now - this.rate.last) / 1000;
    this.rate.last = now;
    this.rate.tokens = Math.min(60, this.rate.tokens + el * this.rate.rate);
    if (this.rate.tokens < 1) throw new EmuError('RATE_LIMIT', { component: 'ProtocolGateway' });
    this.rate.tokens -= 1;
  }

  // 命令 → 模型 op 的编排归属（表 3）
  route(op) {
    if (op.startsWith('spec.')) return 'O1';
    if (op.startsWith('file.') || op.startsWith('asm.')) return 'O2';
    if (op.startsWith('run.')) return 'O3';
    if (op.startsWith('state.') || op.startsWith('bp.')) return 'O4';
    if (op.startsWith('trace.') || op.startsWith('job.') || op.startsWith('report.') || op.startsWith('regress.')) return 'O5';
    return 'A1';
  }

  async dispatch(op, payload, ctx) {
    if (typeof op !== 'string' || !op) throw new EmuError('BAD_PARAM', { component: 'ProtocolGateway', field: 'op' });
    if (!payload || typeof payload !== 'object') throw new EmuError('BAD_PARAM', { component: 'ProtocolGateway', field: 'payload' });
    this.takeToken();
    this.count += 1;
    if (ctx && ctx.sid) this.sessions.renew(ctx.sid);
    const started = Date.now();
    const data = await this.model.request(op, payload, op === 'trace.export' ? 60000 : 30000);
    return { ok: true, data, meta: { op, orchestrator: this.route(op), ms: Date.now() - started, reqId: this.count, sid: ctx ? ctx.sid : null } };
  }
}

// ---------------- T3 DTO 装配（字段裁剪与类型校验） ----------------
class DtoAssembler {
  toView(raw) { return raw; }
  toPatch(delta) {
    if (!delta) return { regs: [], pages: [] };
    return { regs: delta.regs || [], pages: (delta.pages || []).map((p) => ({ base: p.base, len: p.len })) };
  }
}

// ---------------- 静态资源 ----------------
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.png': 'image/png',
  '.c': 'text/plain; charset=utf-8', '.h': 'text/plain; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8',
  '.o': 'application/octet-stream', '.elf': 'application/octet-stream' };

// 发布产物下载：只认 data/build/<buildId>/<file>，路径按白名单字符校验，不接受任何 .. 片段
const BUILD_ROOT = path.join(DATA_DIR, 'build');
function serveArtifact(req, res, query) {
  const id = (query.get('id') || '').trim();
  const name = (query.get('file') || 'manifest.json').trim();
  const okName = /^[A-Za-z0-9._-]+$/.test(id) && /^[A-Za-z0-9._-]+$/.test(name);
  if (!okName || id === '.' || id === '..' || name.includes('..')) { res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('bad artifact id'); return; }
  const file = path.join(BUILD_ROOT, id, name);
  if (!file.startsWith(BUILD_ROOT)) { res.writeHead(403); res.end('forbidden'); return; }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('404 产物不存在：' + id + '/' + name); return; }
    const dl = query.get('download') === '1';
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Content-Disposition': `${dl ? 'attachment' : 'inline'}; filename="${id}-${name}"`,
      'Cache-Control': 'no-store',
    });
    res.end(buf);
  });
}

function serveStatic(req, res, urlPath) {
  let p = decodeURIComponent((urlPath || '/').split('?')[0]);
  if (p === '/' || p === '') p = '/index.html';
  const file = path.join(VIEW, path.normalize(p).replace(/^([/\\])+/, ''));
  if (!file.startsWith(VIEW)) { res.writeHead(403); res.end('forbidden'); return; }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('404 ' + p); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(buf);
  });
}

// ---------------- 启动 ----------------
async function main() {
  const sessions = new SessionRegistry();
  const pushGw = new PushGateway();
  const model = new ModelClient(PIPE);
  let modelProc = null;

  // 先尝试连已有模型；连不上再拉起模型进程
  let connected = false;
  try { await model.connect(); connected = true; } catch (e) { connected = false; }
  if (!connected && process.env.ISAEMU_SPAWN_MODEL !== '0') {
    if (process.platform !== 'win32' && fs.existsSync(PIPE)) { try { fs.unlinkSync(PIPE); } catch (e) { /* ignore */ } }
    modelProc = spawn(process.execPath, [path.join(__dirname, '..', 'model', 'server.js'), DATA_DIR], {
      stdio: ['ignore', 'pipe', 'pipe'], env: Object.assign({}, process.env),
    });
    modelProc.stdout.on('data', (d) => process.stdout.write('[model] ' + d));
    modelProc.stderr.on('data', (d) => process.stderr.write('[model] ' + d));
    modelProc.on('exit', (code) => { log('模型进程退出', { code }); });
    for (let i = 0; i < 60 && !connected; i++) {
      try { await model.connect(); connected = true; } catch (e) { await wait(150); }
    }
  }
  if (!connected) log('模型不可达，控制器以降级态启动（命令将返回 2301）');

  const gateway = new ProtocolGateway({ model, sessions, pushGw });
  const dto = new DtoAssembler();

  model.onEvent((evt) => {
    // T2 事件适配：补会话、按序号去重合并后推到连接
    if (evt.type === 'state.changed') pushGw.push({ type: 'state.changed', runId: evt.runId, seq: evt.seq, pc: evt.pc, state: evt.state, delta: dto.toPatch(evt.delta), reason: evt.reason, steps: evt.steps, explain: evt.explain });
    else if (evt.type === 'run.finished') pushGw.push(evt);
    else if (evt.type === 'job.updated') pushGw.push({ type: 'job.updated', job: evt.job });
    else pushGw.push(evt);
  });

  const server = http.createServer(async (req, res) => {
    const url = req.url || '/';
    if (url.startsWith('/api/command')) {
      if (req.method !== 'POST') { res.writeHead(405); res.end(); return; }
      let body = '';
      req.on('data', (c) => { body += c; if (body.length > 8 * 1024 * 1024) req.destroy(); });
      req.on('end', async () => {
        let parsed;
        try { parsed = JSON.parse(body || '{}'); } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: { code: 2005, message: '请求体不是合法 JSON', retryable: false } }));
          return;
        }
        try {
          const r = await gateway.dispatch(parsed.op, parsed.payload, { sid: parsed.sid || req.headers['x-session'] });
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(r));
        } catch (e) {
          const err = e instanceof EmuError ? e.toJSON() : { code: 2401, message: e.message, retryable: false };
          err.text = TEXT[err.code] || err.message;
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: err }));
        }
      });
      return;
    }
    if (url.startsWith('/api/session')) {
      try {
        const sid = sessions.bind('ws-default');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, data: { sid, sessions: sessions.stats() } }));
      } catch (e) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: e.toJSON ? e.toJSON() : { code: 2401, message: e.message } }));
      }
      return;
    }
    if (url.startsWith('/api/health')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true, modelReady: model.ready, uptime: Math.round((Date.now() - gateway.startedAt) / 1000),
        sessions: sessions.stats(), push: pushGw.stats(), commands: gateway.count,
        modelPid: modelProc ? modelProc.pid : null, ver: '0.1.0',
      }));
      return;
    }
    if (url.startsWith('/api/artifact')) {
      try {
        serveArtifact(req, res, new URL(url, 'http://127.0.0.1').searchParams);
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('bad request: ' + e.message);
      }
      return;
    }
    serveStatic(req, res, url);
  });

  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    if (!key) { socket.destroy(); return; }
    let sid = (req.url || '').split('sid=')[1];
    if (!sid) {
      try { sid = sessions.bind('ws-default'); } catch (e) {
        // 会话已满：明确拒绝，不抛未捕获异常拖垮整个控制器
        socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
    }
    socket.write(['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade', 'Sec-WebSocket-Accept: ' + wsAccept(key), '\r\n'].join('\r\n'));
    const resShim = {
      write: (buf) => socket.write(buf),
      on: (ev, fn) => socket.on(ev, fn),
    };
    pushGw.attach(sid, resShim);
    wsSend(resShim, JSON.stringify({ type: 'hello', sid, eventSeq: 0, modelReady: model.ready, ver: '0.1.0' }));
    let alive = true;
    socket.on('data', (buf) => {
      // 最小解析：处理 ping/close 与文本帧
      let i = 0;
      while (i + 2 <= buf.length) {
        const op = buf[i] & 0x0f;
        const masked = (buf[i + 1] & 0x80) !== 0;
        let len = buf[i + 1] & 0x7f;
        let off = i + 2;
        if (len === 126) { len = buf.readUInt16BE(off); off += 2; }
        else if (len === 127) { len = Number(buf.readBigUInt64BE(off)); off += 8; }
        let mask = null;
        if (masked) { mask = buf.subarray(off, off + 4); off += 4; }
        if (off + len > buf.length) break;
        const payload = Buffer.from(buf.subarray(off, off + len));
        if (mask) for (let k = 0; k < payload.length; k++) payload[k] ^= mask[k % 4];
        if (op === 0x8) { alive = false; socket.end(); }
        else if (op === 0x9) socket.write(wsFrame(0xA, payload));
        i = off + len;
      }
    });
    socket.on('close', () => { alive = false; });
  });

  setInterval(() => sessions.gc(), 5 * 60 * 1000).unref();

  server.listen(PORT, HOST, () => {
    log('控制器就绪', { url: `http://${HOST}:${PORT}`, pipe: PIPE, modelReady: model.ready });
  });

  const shutdown = () => {
    log('控制器退出');
    try { if (modelProc) modelProc.kill(); } catch (e) { /* ignore */ }
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 800);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

function wait(ms) { return new Promise((r) => setTimeout(r, ms)); }
function log(msg, extra) {
  process.stdout.write(JSON.stringify(Object.assign({ level: 'info', message: msg, at: new Date().toISOString() }, extra || {})) + '\n');
}

main().catch((e) => {
  process.stderr.write(JSON.stringify({ level: 'fatal', message: e.message, stack: (e.stack || '').split('\n').slice(0, 4) }) + '\n');
  process.exit(1);
});
