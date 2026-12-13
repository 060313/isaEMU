'use strict';
// ExecStateStore «模型·基础设施·执行现场存储»
// 寄存器与内存的权威副本，唯一改写现场的地方是 commit。
// 内存按 4 KB 页用脏位筛，供 StateService.diff 做增量。
const { EmuError } = require('../core/errors');

const PAGE = 4096;
const DEFAULT_MEM = 1 << 20; // 1 MB，单个工作区映像上限之内

class ExecStateStore {
  constructor(opts) {
    const o = opts || {};
    this.memSize = o.memSize || DEFAULT_MEM;
    this.memBase = 0;
    this.mem = Buffer.alloc(this.memSize);
    this.gpr = new Uint32Array(32);
    this.csr = { cycle: 0, instret: 0, mstatus: 0, mtvec: 0, mepc: 0, mcause: 0, mtval: 0 };
    this.pc = 0;
    this.seq = 0;
    this.state = 'IDLE'; // IDLE | RUNNING | PAUSED | HALTED | FAULT
    this.dirty = new Set();
    this.spInit = (this.memSize - 0x100) >>> 0;
    this.reset();
  }

  reset() {
    this.gpr.fill(0);
    this.mem.fill(0);
    this.csr = { cycle: 0, instret: 0, mstatus: 0, mtvec: 0, mepc: 0, mcause: 0, mtval: 0 };
    this.pc = 0;
    this.seq = 0;
    this.state = 'IDLE';
    this.dirty.clear();
  }

  loadSegment(base, bytes, isRom) {
    const b = base >>> 0;
    if (b + bytes.length > this.memSize) throw new EmuError('LAYOUT_INVALID', { component: 'ExecStateStore', field: 'segment' });
    bytes.copy(this.mem, b);
    this.dirty.add(b >> 12);
    if (isRom) this.romEnd = Math.max(this.romEnd || 0, b + bytes.length);
  }

  check(addr, n) {
    const a = addr >>> 0;
    if (a + n > this.memSize) throw new EmuError('MEM_OOB', { component: 'ExecStateStore', field: 'addr', addr: a, size: n });
    return a;
  }

  read8(addr) { return this.mem[this.check(addr, 1)]; }
  read16(addr) { const a = this.check(addr, 2); return this.mem.readUInt16LE(a); }
  read32(addr) { const a = this.check(addr, 4); return this.mem.readUInt32LE(a) >>> 0; }

  write8(addr, v) { const a = this.check(addr, 1); this.mem.writeUInt8(v & 0xff, a); this.dirty.add(a >> 12); }
  write16(addr, v) { const a = this.check(addr, 2); this.mem.writeUInt16LE(v & 0xffff, a); this.dirty.add(a >> 12); }
  write32(addr, v) { const a = this.check(addr, 4); this.mem.writeUInt32LE(v >>> 0, a); this.dirty.add(a >> 12); }

  // 唯一改写现场的地方：一条指令四段走完，才在这里落一次
  commit(r) {
    if (r.rd !== undefined && r.rd !== 0) this.gpr[r.rd] = r.val >>> 0;
    if (r.wen) {
      const a = r.addr >>> 0;
      if (r.size === 1) this.write8(a, r.val);
      else if (r.size === 2) this.write16(a, r.val);
      else this.write32(a, r.val);
    }
    if (r.nextPC !== undefined) this.pc = r.nextPC >>> 0;
    this.seq = r.seq >>> 0;
    this.csr.instret = this.seq;
  }

  loadRegs() {
    const out = [];
    for (let i = 0; i < 32; i++) out.push(this.gpr[i] >>> 0);
    return { gpr: out, pc: this.pc, seq: this.seq, state: this.state, csr: Object.assign({}, this.csr) };
  }

  loadMem(addr, n) {
    const a = this.check(addr, n);
    return this.mem.subarray(a, a + n);
  }

  snapshot() {
    return {
      seq: this.seq, pc: this.pc, state: this.state,
      gpr: Array.from(this.gpr), csr: Object.assign({}, this.csr),
      dirty: Array.from(this.dirty),
      memSize: this.memSize,
    };
  }

  // 供 StateService 保存上一份内存用于比较：只拷脏页，避免整块复制
  copyDirtyPages() {
    const m = new Map();
    for (const p of this.dirty) m.set(p, Buffer.from(this.mem.subarray(p * PAGE, Math.min((p + 1) * PAGE, this.memSize))));
    return m;
  }
}

module.exports = { ExecStateStore, PAGE, DEFAULT_MEM };
