'use strict';
// StateService «模型·业务·状态与可视化服务»
// 一份快照派生四类视图；增量按寄存器逐字 + 内存脏页计算；序列按桶聚合。
const { EmuError } = require('../core/errors');
const R = require('../core/rv32');
const { PAGE } = require('./exec-state-store');

const ZERO_PAGE = Buffer.alloc(PAGE);

class StateService {
  constructor(store, opts) {
    const o = opts || {};
    this.store = store;
    this.trace = o.trace || null;
    this.prev = null;
  }

  readState() {
    const s = this.store;
    const regs = [];
    for (let i = 0; i < 32; i++) {
      regs.push({ idx: i, abi: R.ABI[i], x: 'x' + i, value: s.gpr[i] >>> 0, signed: s.gpr[i] | 0 });
    }
    const cur = s.snapshot();
    const dis = this.disasmAt(s.pc);
    return {
      seq: cur.seq, pc: cur.pc, state: cur.state,
      regs, csr: cur.csr,
      current: dis,
      sp: s.gpr[2] >>> 0,
      memSize: s.memSize,
    };
  }

  disasmAt(addr) {
    try {
      const w = this.store.read32(addr);
      return { addr, word: w, text: R.disasm(w, addr, null) };
    } catch (e) {
      return { addr, word: 0, text: '（不可读）' };
    }
  }

  readPage(addr, n) {
    const len = Math.min(n || 256, 4096);
    const a = ((addr >>> 0) & ~0xf) >>> 0;
    const bytes = this.store.loadMem(a, Math.min(len, this.store.memSize - a));
    const rows = [];
    for (let off = 0; off < bytes.length; off += 16) {
      const chunk = bytes.subarray(off, Math.min(off + 16, bytes.length));
      const hex = Array.from(chunk).map((b) => b.toString(16).padStart(2, '0'));
      let asc = '';
      for (const b of chunk) asc += b >= 32 && b < 127 ? String.fromCharCode(b) : '.';
      rows.push({ addr: (a + off) >>> 0, hex, ascii: asc });
    }
    return { addr: a, len: bytes.length, rows };
  }

  // 《软件设计规格说明书》3.5（五）01~14 行
  diff(prev, cur) {
    const out = { regs: [], pages: [], seq: cur.seq, pc: cur.pc, state: cur.state };
    if (!prev) return out;
    for (let i = 0; i < 32; i++) {
      if ((prev.gpr[i] >>> 0) !== (cur.gpr[i] >>> 0)) out.regs.push({ idx: i, abi: R.ABI[i], value: cur.gpr[i] >>> 0 });
    }
    if (this.prev && this.prev.pages) {
      for (const pg of Array.from(this.store.dirty)) {
        // 上次 mark 时该页不脏，说明其内容仍是复位后的零页
        const oldBuf = this.prev.pages.get(pg) || ZERO_PAGE;
        const base = pg * PAGE;
        const nowBuf = this.store.mem.subarray(base, base + oldBuf.length);
        let n = -1;
        for (let k = 0; k < oldBuf.length; k++) if (oldBuf[k] !== nowBuf[k]) { n = k; break; }
        if (n < 0) continue;
        let hi = n + 1;
        while (hi < oldBuf.length && (oldBuf[hi] !== nowBuf[hi] || hi < n + 8)) hi++;
        out.pages.push({ base: base + n, len: hi - n, bytes: Array.from(nowBuf.subarray(n, hi)) });
      }
    }
    out.changed = out.regs.length + out.pages.length > 0;
    return out;
  }

  // 记录一份用于下一次 diff 的基准
  mark() {
    this.prev = this.store.snapshot();
    this.prev.pages = this.store.copyDirtyPages();
    this.store.dirty.clear();   // 脏位按“上次 diff 之后”计，比较范围因此收敛到这一步改过的页
    return this.prev;
  }

  // 序列：某信号在区间内的取值，按桶聚合；无变化返回 flat
  series(req) {
    const r = req || {};
    const signal = r.signal || 'a0';
    const buckets = Math.max(1, Math.min(r.buckets || 64, 512));
    const t = this.trace && this.trace.traces ? this.trace : null;
    const rows = [];
    if (t && t.store && t.store.count) {
      const st = t.store;
      const total = st.count;
      const start = Math.max(0, Math.min(r.start || 0, total - 1));
      const end = Math.min(total, r.end || total);
      const step = Math.max(1, Math.floor((end - start) / buckets));
      const isReg = R.ABI.includes(signal);
      const ri = R.ABI.indexOf(signal);
      const memAddr = (signal.match(/^mem\[(.+)\]$/) || [])[1];
      for (let i = start; i < end; i += step) {
        let v = null;
        if (isReg) {
          // 取该窗口内最后一次写该寄存器的值，没有写则沿用前值
          for (let k = Math.min(i + step - 1, end - 1); k >= i; k--) {
            const row = st.at(k);
            if (row && row.rd === ri && ri !== 0) { v = row.val >>> 0; break; }
          }
          if (v === null) { const row = st.at(i); v = 0; }
        } else if (memAddr !== undefined) {
          const addr = parseInt(memAddr, 16);
          for (let k = Math.min(i + step - 1, end - 1); k >= i; k--) {
            const row = st.at(k);
            if (row && row.wen && (row.addr >>> 0) === (addr >>> 0)) { v = row.val >>> 0; break; }
          }
          if (v === null) v = 0;
        }
        rows.push({ seq: i, value: v >>> 0 });
      }
    }
    const flat = rows.length > 1 && rows.every((x) => x.value === rows[0].value);
    return { signal, buckets, points: rows, flat, unit: 'retire', note: flat ? '本区间内该信号无变化' : '' };
  }

  // 概念演示：每次推进后生成一段逐步讲解，与快照一起返回，不落库
  explain(delta, state) {
    const s = state || this.readState();
    const parts = [];
    if (delta && delta.regs && delta.regs.length) {
      const names = delta.regs.map((r) => `${r.abi}=0x${r.value.toString(16)}`).join('、');
      parts.push(`这一步改写了 ${names}`);
    } else if (delta) {
      parts.push('这一步没有改寄存器');
    }
    if (delta && delta.pages && delta.pages.length) parts.push(`内存有 ${delta.pages.length} 处变化`);
    if (s.current && s.current.text) parts.push(`当前停在 0x${s.current.addr.toString(16)}：${s.current.text}`);
    parts.push(`已退休 ${s.seq} 条指令`);
    return parts.join('；') + '。';
  }
}

module.exports = { StateService };
