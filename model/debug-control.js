'use strict';
// DebugControl «模型·业务·调试控制» + BreakpointTable «模型·基础设施·断点与观察点表»
// 命中判定只在这里做一次，控制器与视图不重复实现。
const { EmuError } = require('../core/errors');
const R = require('../core/rv32');

const PAGE = 4096;

class BreakpointTable {
  constructor() {
    this.items = [];
    this.nextId = 1;
    this.reindex();
  }

  reindex() {
    this.pcBucket = new Map();   // 页号 -> PC 断点
    this.watches = [];           // 观察点，按起始地址排序，二分求交
    for (const b of this.items) {
      if (!b.enabled) continue;
      if (b.kind === 'pc') {
        const k = (b.addr / PAGE) | 0;
        if (!this.pcBucket.has(k)) this.pcBucket.set(k, []);
        this.pcBucket.get(k).push(b);
      } else if (b.kind === 'watch') {
        this.watches.push(b);
      }
    }
    this.watches.sort((a, b) => a.addr - b.addr);
  }

  upsert(b) {
    if (b.kind !== 'pc' && b.kind !== 'watch') throw new EmuError('BP_INVALID', { component: 'BreakpointTable', field: 'kind' });
    const addr = Number(b.addr);
    if (!Number.isFinite(addr) || addr < 0 || addr > 0xffffffff) throw new EmuError('BP_INVALID', { component: 'BreakpointTable', field: 'addr' });
    if (b.id) {
      const it = this.items.find((x) => x.id === b.id);
      if (!it) throw new EmuError('BP_INVALID', { component: 'BreakpointTable', field: 'id' });
      Object.assign(it, { addr, enabled: b.enabled !== false, cond: b.cond || '', size: b.size || 4 });
      this.reindex();
      return it.id;
    }
    const item = { id: this.nextId++, kind: b.kind, addr, enabled: b.enabled !== false, cond: b.cond || '', size: b.size || 4, hits: 0 };
    this.items.push(item);
    this.reindex();
    return item.id;
  }

  remove(id) {
    const i = this.items.findIndex((x) => x.id === id);
    if (i < 0) return false;
    this.items.splice(i, 1);
    this.reindex();
    return true;
  }

  clear() { this.items = []; this.reindex(); }

  // PC 断点按页哈希，查一次常数
  matchPc(pc) {
    const bucket = this.pcBucket.get((pc / PAGE) | 0);
    if (!bucket) return null;
    for (const b of bucket) if (b.addr === (pc >>> 0)) return b;
    return null;
  }

  // 观察点按区间，写发生时才有意义；一条指令命中多处只取地址最低的一段
  matchWatch(r) {
    if (!r.wen || !r.size) return null;
    const lo = r.addr >>> 0, hi = lo + r.size;
    let best = null;
    for (const b of this.watches) {
      const bhi = b.addr + (b.size || 4);
      if (lo < bhi && b.addr < hi) { if (!best || b.addr < best.addr) best = b; }
    }
    return best;
  }
}

// 条件求值：只支持可判定的简单形式，超时按未命中处理
function evalCond(cond, snap, timeoutMs) {
  if (!cond) return true;
  const t0 = Date.now();
  const m = cond.trim().match(/^([A-Za-z_][\w.\[\]x0-9]*|mem\[[^\]]+\])\s*(==|!=|>=|<=|>|<|%)\s*([^%]+)?(?:\s*==\s*(-?\d+))?$/);
  if (!m) return false;
  const [, lhs, op, mid, modv] = m;
  let v;
  if (/^mem\[/.test(lhs)) v = 0; // 内存条件需要快照内存，本版按未命中处理
  else {
    const key = lhs.replace(/^x(\d+)$/, '$1');
    const idx = R.ABI.indexOf(key);
    v = idx >= 0 ? (snap.gpr[idx] >>> 0) : (key === 'pc' ? snap.pc : parseInt(key, 10));
  }
  if (Number.isNaN(v)) return false;
  const num = (x) => (/^0x/i.test(x) ? parseInt(x, 16) : parseInt(x, 10));
  let rhs = mid !== undefined && modv === undefined ? num(mid) : num(modv || mid || '0');
  if (op === '%') return (v % rhs) === 0;
  if (Date.now() - t0 > timeoutMs) return false;
  switch (op) {
    case '==': return v === rhs;
    case '!=': return v !== rhs;
    case '>': return v > rhs;
    case '<': return v < rhs;
    case '>=': return v >= rhs;
    case '<=': return v <= rhs;
    default: return false;
  }
}

class DebugControl {
  constructor(store, opts) {
    const o = opts || {};
    this.store = store;
    this.table = new BreakpointTable();
    this.last = null;
    this.timeoutMs = o.condTimeoutMs || 5;
  }

  hitPc(pc) {
    const b = this.table.matchPc(pc);
    if (!b) return false;
    if (b.cond && !evalCond(b.cond, this.store.snapshot(), this.timeoutMs)) return false;
    b.hits++;
    this.last = { kind: 'breakpoint', id: b.id, addr: b.addr, pc, seq: this.store.seq };
    return true;
  }

  hitWatch(r) {
    const b = this.table.matchWatch(r);
    if (!b) return false;
    if (b.cond && !evalCond(b.cond, this.store.snapshot(), this.timeoutMs)) return false;
    b.hits++;
    this.last = { kind: 'watchpoint', id: b.id, addr: b.addr, pc: r.pc, seq: r.seq + 1 };
    return true;
  }

  resolvePc(sid, addr) {
    const a = addr >>> 0;
    const exact = this.table.items.find((b) => b.kind === 'pc' && b.addr === a);
    return {
      addr: a,
      hasBreakpoint: !!exact,
      symbol: null,
      text: R.disasm(this.store.read32(a), a, null),
    };
  }

  reason() { return this.last; }

  reset() { this.last = null; this.table.clear(); }

  list() { return this.table.items.map((b) => Object.assign({}, b)); }
}

module.exports = { DebugControl, BreakpointTable, evalCond };
