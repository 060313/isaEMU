'use strict';
// TraceStore «模型·基础设施·轨迹存储» + TraceService «模型·业务·轨迹服务»
// + NormalizedTrace «模型·基础设施·归一化中间表示»
// 记录按退休序流式追加，回看按区间切片，比对用窗口受限的贪心对齐。
const { EmuError } = require('../core/errors');
const R = require('../core/rv32');

const MAX_RECORDS = 2000000;
const CHUNK = 4096;

// 列式存储：每 4096 条一块，裁剪按块丢弃，避免百万条对象的内存开销
class TraceStore {
  constructor(opts) {
    const o = opts || {};
    this.max = o.max || MAX_RECORDS;
    this.chunks = [];
    this.count = 0;
    this.dropped = 0;
    this.truncated = false;
  }

  get length() { return this.count; }

  append(r) {
    const i = this.count % CHUNK;
    if (i === 0) {
      this.chunks.push({
        seq: new Uint32Array(CHUNK), pc: new Uint32Array(CHUNK), insn: new Uint32Array(CHUNK),
        val: new Uint32Array(CHUNK), addr: new Uint32Array(CHUNK),
        rd: new Uint8Array(CHUNK), size: new Uint8Array(CHUNK), wen: new Uint8Array(CHUNK),
      });
    }
    const c = this.chunks[this.chunks.length - 1];
    c.seq[i] = r.seq >>> 0; c.pc[i] = r.pc >>> 0; c.insn[i] = r.insn >>> 0;
    c.val[i] = r.val >>> 0; c.addr[i] = r.addr >>> 0;
    c.rd[i] = r.rd & 0xff; c.size[i] = (r.size || 0) & 0xff; c.wen[i] = r.wen ? 1 : 0;
    this.count++;
    if (this.count > this.max) this.trim();
    return r.seq;
  }

  trim() {
    const drop = Math.max(1, Math.floor((this.count - this.max) / CHUNK) || 1);
    // 按块丢弃最旧段：块内偏移会让序号错位，这里整块丢弃并记录已丢条数
    this.chunks.shift();
    this.count -= CHUNK;
    this.dropped += CHUNK;
    this.truncated = true;
  }

  at(i) {
    if (i < 0 || i >= this.count) return null;
    const ci = Math.floor(i / CHUNK), off = i % CHUNK;
    const c = this.chunks[ci];
    if (!c) return null;
    return {
      seq: c.seq[off], pc: c.pc[off], insn: c.insn[off], val: c.val[off],
      addr: c.addr[off], rd: c.rd[off], size: c.size[off], wen: !!c.wen[off],
    };
  }

  slice(start, n) {
    const out = [];
    const s = Math.max(0, start | 0);
    const end = Math.min(this.count, s + (n | 0));
    for (let i = s; i < end; i++) out.push(this.at(i));
    return out;
  }

  toArray() { return this.slice(0, this.count); }
}

// 归一化：只保留可比字段，位宽统一到 64 位，32 位指令高 32 位清零
function normalizeLine(x) {
  const word = (x.insn >>> 0);
  return {
    seq: Number(x.seq) >>> 0,
    pc: Number(x.pc) >>> 0,
    insn: word,
    rd: Number(x.rd || 0) & 0x1f,
    val: Number(x.val >>> 0) >>> 0,
    addr: Number(x.addr >>> 0) >>> 0,
    size: Number(x.size || 0),
    wen: !!x.wen,
  };
}

function eqLine(a, b) {
  return a.pc === b.pc && a.insn === b.insn && a.rd === b.rd && a.val === b.val &&
    a.addr === b.addr && a.size === b.size && a.wen === b.wen;
}

class NormalizedTrace {
  constructor(lines) { this.lines = lines || []; }
  static normalize(list) { return new NormalizedTrace(list.map(normalizeLine)); }
  readRange(from, n) { return this.lines.slice(Math.max(0, from | 0), Math.max(0, from | 0) + (n | 0)); }

  // 窗口受限的贪心对齐：代价 O(n·k)，两指针单调前进，不回退
  // 同一条指令（pc 与指令字相同）而结果不同，判真分歧；只有错位才允许跳过。
  align(other, k) {
    const W = k || 8;
    const L = this.lines, Rt = other.lines;
    const lenL = L.length, lenR = Rt.length;
    let i = 0, j = 0, same = 0;
    const misses = [];
    const mkFirst = (x, y, tail) => ({
      equal: false, same,
      first: {
        i: x, j: y, left: L[x] || null, right: Rt[y] || null,
        ctxL: L.slice(Math.max(0, x - 3), x + 4), ctxR: Rt.slice(Math.max(0, y - 3), y + 4),
        tail: !!tail,
      },
      misses, lenL, lenR,
    });
    while (i < lenL && j < lenR) {
      if (eqLine(L[i], Rt[j])) { i++; j++; same++; continue; }
      // 同址同指令：不是错位，是结果不一致，直接报首错
      if (L[i].pc === Rt[j].pc && L[i].insn === Rt[j].insn) return mkFirst(i, j, false);
      let best = null;
      for (let d = 1; d <= W && !best; d++) {
        if (i + d < lenL && eqLine(L[i + d], Rt[j])) best = { di: d, dj: 0 };
        else if (j + d < lenR && eqLine(L[i], Rt[j + d])) best = { di: 0, dj: d };
      }
      if (!best) {
        for (let di = 1; di <= W && !best; di++) {
          for (let dj = 1; dj <= W - di; dj++) {
            if (i + di < lenL && j + dj < lenR && eqLine(L[i + di], Rt[j + dj])) { best = { di, dj }; break; }
          }
        }
      }
      if (!best) return mkFirst(i, j, false);
      misses.push({ at: i, skipLeft: best.di, atRight: j, skipRight: best.dj });
      i += best.di; j += best.dj;
    }
    const tail = (i < lenL || j < lenR);
    if (tail) return mkFirst(i, j, true);
    return { equal: misses.length === 0 && lenL === lenR, same, first: null, misses, lenL, lenR };
  }
}

class TraceService {
  constructor(opts) {
    const o = opts || {};
    this.max = o.max || MAX_RECORDS;
    this.traces = new Map();     // traceId -> {store, meta}
    this.diffs = new Map();      // traceId -> 比对结果
  }

  open(traceId, meta) {
    if (!this.traces.has(traceId)) {
      this.traces.set(traceId, {
        id: traceId, store: new TraceStore({ max: this.max }),
        meta: Object.assign({ source: 'dut', createdAt: new Date().toISOString(), recordCount: 0, truncated: false }, meta || {}),
      });
    }
    return traceId;
  }

  append(traceId, r) {
    const t = this.traces.get(traceId);
    if (!t) throw new EmuError('TRACE_NOT_FOUND', { component: 'TraceService', field: 'traceId', traceId });
    t.store.append(r);
    t.meta.recordCount = t.store.count;
    t.meta.truncated = t.store.truncated;
    t.meta.dropped = t.store.dropped;
    return r.seq;
  }

  get(traceId) {
    const t = this.traces.get(traceId);
    if (!t) throw new EmuError('TRACE_NOT_FOUND', { component: 'TraceService', field: 'traceId', traceId });
    return t;
  }

  list() {
    return Array.from(this.traces.values()).map((t) => Object.assign({ id: t.id }, t.meta));
  }

  // 删除单条轨迹：连带清掉基于它的比对结果，避免出现指向已删轨迹的 diff
  remove(traceId) {
    const t = this.traces.get(traceId);
    if (!t) throw new EmuError('TRACE_NOT_FOUND', { component: 'TraceService', field: 'traceId', traceId });
    const count = t.store.count;
    this.traces.delete(traceId);
    let diffs = 0;
    for (const [k, d] of this.diffs) {
      if (d.leftId === traceId || d.rightId === traceId) { this.diffs.delete(k); diffs++; }
    }
    return { ok: true, traceId, removed: 1, records: count, diffs };
  }

  clear() {
    const n = this.traces.size;
    this.traces.clear();
    this.diffs.clear();
    return { ok: true, removed: n, traces: 0 };
  }

  slice(traceId, start, n) {
    const t = this.get(traceId);
    if (t.store.count === 0) throw new EmuError('TRACE_EMPTY', { component: 'TraceService', field: 'traceId', traceId });
    if (start < t.store.dropped) throw new EmuError('TRACE_TRUNCATED', { component: 'TraceService', field: 'start' });
    const rows = t.store.slice(start, n);
    return {
      traceId, start, total: t.store.count, truncated: t.store.truncated, dropped: t.store.dropped,
      rows: rows.map((r) => Object.assign({}, r, { text: R.disasm(r.insn, r.pc, null) })),
    };
  }

  // 比对：归一到同一表示后对齐；只报事实差异，不裁决对错
  compare(leftId, rightId, window) {
    const L = this.get(leftId), Rt = this.get(rightId);
    const ln = NormalizedTrace.normalize(L.store.toArray());
    const rn = NormalizedTrace.normalize(Rt.store.toArray());
    const res = ln.align(rn, window || 8);
    const id = `${leftId}|${rightId}`;
    const diff = {
      id, leftId, rightId, equal: res.equal, same: res.same,
      lenL: res.lenL, lenR: res.lenR, first: res.first, misses: res.misses,
      createdAt: new Date().toISOString(),
      leftMeta: L.meta, rightMeta: Rt.meta,
    };
    this.diffs.set(id, diff);
    L.meta.lastDiffId = id;
    return diff;
  }

  // 首错定位：建立在比对产生的分歧记录上，读前后若干条上下文
  firstDiff(diffId, span) {
    // 没给 diffId 是调用方漏参（2005），与「给了一个过期的 diffId」（3408）要分开报
    if (diffId === undefined || diffId === null || diffId === '') {
      throw new EmuError('BAD_PARAM', { component: 'TraceService', field: 'diffId' });
    }
    const d = this.diffs.get(diffId);
    if (!d || !d.first) throw new EmuError(d ? 'TRACE_EMPTY' : 'DIFF_STALE', { component: 'TraceService', field: 'diffId', diffId });
    const n = span || 3;
    const L = this.get(d.leftId), Rt = this.get(d.rightId);
    const i = d.first.i, j = d.first.j;
    const ctxL = L.store.slice(Math.max(0, i - n), 2 * n + 1);
    const ctxR = Rt.store.slice(Math.max(0, j - n), 2 * n + 1);
    return {
      diffId, i, j, seq: d.first.left ? d.first.left.seq : d.first.i,
      left: d.first.left, right: d.first.right,
      ctxL: ctxL.map((x) => Object.assign({}, x, { text: R.disasm(x.insn, x.pc, null) })),
      ctxR: ctxR.map((x) => Object.assign({}, x, { text: R.disasm(x.insn, x.pc, null) })),
      fields: d.first.left && d.first.right ? fieldDiff(d.first.left, d.first.right) : [],
      misses: d.misses,
    };
  }

  // 归因标注随报告保存，不修改轨迹本体
  mark(diffId, attr) {
    const d = this.diffs.get(diffId);
    if (!d) throw new EmuError('DIFF_STALE', { component: 'TraceService', field: 'diffId', diffId });
    d.attr = Object.assign({ at: new Date().toISOString() }, attr || {});
    d.marked = true;
    return { diffId, attr: d.attr };
  }

  getDiff(diffId) { return this.diffs.get(diffId) || null; }
}

const FIELD_NAMES = { pc: 'PC', insn: '指令字', rd: '目的寄存器', val: '写回值', addr: '访存地址', size: '宽度', wen: '是否有写' };
function fieldDiff(a, b) {
  const out = [];
  for (const k of Object.keys(FIELD_NAMES)) {
    const x = k === 'wen' ? (a.wen ? 1 : 0) : a[k];
    const y = k === 'wen' ? (b.wen ? 1 : 0) : b[k];
    if (x !== y) out.push({ field: k, label: FIELD_NAMES[k], left: fmt(k, a), right: fmt(k, b) });
  }
  return out;
}
function fmt(k, r) {
  if (k === 'wen') return r.wen ? '有' : '无';
  if (k === 'rd') return R.ABI[r.rd] || ('x' + r.rd);
  if (k === 'size') return r.size === 4 ? '字' : r.size === 2 ? '半字' : r.size === 1 ? '字节' : '—';
  return '0x' + (Number(r[k]) >>> 0).toString(16).padStart(8, '0');
}

module.exports = { TraceService, TraceStore, NormalizedTrace, normalizeLine, eqLine, MAX_RECORDS };
