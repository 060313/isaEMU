'use strict';
// 帧编解码 —— 《软件设计规格说明书》3.7（二）：8 字节头 + JSON 体
// 头：魔数 'IE'(2B) | 版本(1B) | 类型(1B) | 体长度(4B, 大端)
const MAGIC = 0x4945; // 'I','E'
const VERSION = 1;
const HEADER = 8;
const MAX_BODY = 64 * 1024 * 1024; // 64 MB，越界按帧级故障断连

const TYPE = { REQ: 1, RES: 2, EVT: 3, PING: 4, PONG: 5 };

function encode(type, obj) {
  const body = Buffer.from(JSON.stringify(obj === undefined ? null : obj), 'utf8');
  const head = Buffer.allocUnsafe(HEADER);
  head.writeUInt16BE(MAGIC, 0);
  head.writeUInt8(VERSION, 2);
  head.writeUInt8(type, 3);
  head.writeUInt32BE(body.length, 4);
  return Buffer.concat([head, body]);
}

// 增量解码器：TCP/管道是字节流，一次 read 可能只有半个帧
class FrameDecoder {
  constructor() {
    this.buf = Buffer.alloc(0);
  }
  // 返回 [{type, body}]；帧级故障抛 FrameFault
  push(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    const out = [];
    while (this.buf.length >= HEADER) {
      if (this.buf.readUInt16BE(0) !== MAGIC) {
        throw Object.assign(new Error('魔数错'), { fault: 'BAD_MAGIC' });
      }
      const ver = this.buf.readUInt8(2);
      const type = this.buf.readUInt8(3);
      const len = this.buf.readUInt32BE(4);
      if (ver !== VERSION) throw Object.assign(new Error('版本不符'), { fault: 'BAD_VERSION' });
      if (len > MAX_BODY) throw Object.assign(new Error('长度越界'), { fault: 'BAD_LENGTH' });
      if (this.buf.length < HEADER + len) break;
      const body = this.buf.subarray(HEADER, HEADER + len).toString('utf8');
      this.buf = this.buf.subarray(HEADER + len);
      let parsed = null;
      try { parsed = body.length ? JSON.parse(body) : null; } catch (e) {
        throw Object.assign(new Error('体不是合法 JSON'), { fault: 'BAD_BODY' });
      }
      out.push({ type, body: parsed });
    }
    return out;
  }
}

module.exports = { encode, FrameDecoder, TYPE, MAGIC, VERSION, HEADER };
