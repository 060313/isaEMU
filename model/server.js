'use strict';
// 模型进程入口：只创建套接字文件等待控制器连接，不监听任何网络端口。
// 帧格式见 core/frame.js；只处理请求与事件，不做任何协议层判断。
const net = require('net');
const path = require('path');
const os = require('os');
const { EmuFacade } = require('./facade');
const { encode, FrameDecoder, TYPE } = require('../core/frame');
const { EmuError } = require('../core/errors');

const dataDir = process.argv[2] || path.join(__dirname, '..', 'data');
// 管道名与控制器一致：按数据目录指纹区分，避免同机两套实例共用一条管道而串数据
const crypto = require('crypto');
const PIPE_TAG = crypto.createHash('sha1').update(path.resolve(dataDir)).digest('hex').slice(0, 8);
const PIPE = process.platform === 'win32'
  ? `\\\\.\\pipe\\isaemu-facade-${PIPE_TAG}`
  : path.join(os.tmpdir(), `isaemu-facade-${PIPE_TAG}.sock`);

const clients = new Set();
function broadcast(evt) {
  const buf = encode(TYPE.EVT, evt);
  for (const s of clients) { try { s.write(buf); } catch (e) { /* 连接已断，等 close 事件清理 */ } }
}

const facade = new EmuFacade({ dataDir, emit: broadcast });

const server = net.createServer((sock) => {
  clients.add(sock);
  const dec = new FrameDecoder();
  sock.on('data', (chunk) => {
    let frames;
    try { frames = dec.push(chunk); } catch (e) {
      // 只有帧级故障才断连；未知类型回错误码但不断连
      try { sock.write(encode(TYPE.RES, { id: null, ok: false, error: { code: 2302, message: '帧级故障：' + e.message, retryable: true } })); } catch (x) { /* ignore */ }
      sock.destroy();
      return;
    }
    for (const f of frames) {
      if (f.type === TYPE.PING) { sock.write(encode(TYPE.PONG, { t: Date.now() })); continue; }
      if (f.type !== TYPE.REQ) continue;
      const req = f.body || {};
      let res;
      try {
        facade.takeToken();
        const data = facade.request(req.op, req.payload || {});
        res = { id: req.id, ok: true, data };
      } catch (e) {
        const err = e instanceof EmuError ? e.toJSON() : { code: 2401, message: e.message, retryable: false, location: { component: 'EmuFacade' } };
        res = { id: req.id, ok: false, error: err };
      }
      sock.write(encode(TYPE.RES, res));
    }
  });
  sock.on('error', () => { clients.delete(sock); });
  sock.on('close', () => { clients.delete(sock); });
  sock.write(encode(TYPE.EVT, { type: 'model.ready', engineVer: facade.ver, pid: process.pid, at: new Date().toISOString() }));
});

server.on('error', (e) => {
  process.stderr.write(JSON.stringify({ level: 'fatal', message: '模型进程启动失败：' + e.message }) + '\n');
  process.exit(1);
});

server.listen(PIPE, () => {
  process.stdout.write(JSON.stringify({ level: 'info', message: 'model listening', pipe: PIPE, pid: process.pid, engineVer: facade.ver }) + '\n');
});

function shutdown() {
  try { facade.workspace.db && facade.workspace.db.close(); } catch (e) { /* ignore */ }
  try { server.close(); } catch (e) { /* ignore */ }
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('uncaughtException', (e) => {
  process.stderr.write(JSON.stringify({ level: 'error', message: e.message, stack: (e.stack || '').split('\n').slice(0, 3) }) + '\n');
});
