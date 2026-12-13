'use strict';
// ExecEngine «模型·业务·执行引擎»
// 一条指令走完取指、译码、执行、提交四段，随后退休一次，退休序号即轨迹序号。
// 入口只有 start / step / reset / inject / onRetire 五个。
const R = require('../core/rv32');
const { EmuError } = require('../core/errors');

const MAX_STEPS_DEFAULT = 2000000;

class ExecEngine {
  constructor(store, opts) {
    const o = opts || {};
    this.store = store;
    this.hooks = o.hooks || {};        // hitPc(pc) / hitWatch(retire)，由 DebugControl 注入
    this.retireCbs = [];
    this.spec = null;
    this.limit = o.limit || MAX_STEPS_DEFAULT;
    this.console = [];
    this.stopReason = null;
  }

  onRetire(cb) { this.retireCbs.push(cb); }

  inject(item) { if (this.hooks.inject) this.hooks.inject(item); }

  start(spec) {
    const s = this.store;
    s.reset();
    const seg = (x) => (x && (x.bytes || x.base64) ? Buffer.from(x.bytes || x.base64, 'base64') : null);
    if (spec && seg(spec.text)) s.loadSegment(spec.text.base, seg(spec.text));
    if (spec && seg(spec.data)) s.loadSegment(spec.data.base, seg(spec.data));
    if (spec && seg(spec.rodata)) s.loadSegment(spec.rodata.base, seg(spec.rodata));
    s.gpr[2] = s.spInit;           // sp
    s.pc = (spec && spec.entry) >>> 0;
    s.state = 'RUNNING';
    this.console = [];
    this.stopReason = null;
    return { jobId: null, entry: s.pc, sp: s.spInit };
  }

  reset() {
    this.store.reset();
    this.store.gpr[2] = this.store.spInit;
    this.stopReason = null;
  }

  // 《软件设计规格说明书》3.5（一）01~17 行的直译
  step() {
    const s = this.store;
    if (s.state !== 'RUNNING') return { kind: 'none', state: s.state };

    const pc = s.pc;
    let word;
    try {
      word = s.read32(pc);                 // 取指；低两位非 11 视为 16 位压缩指令，本版不支持
    } catch (e) {
      s.state = 'FAULT';
      return this.fault(3405, pc, '取指越界');
    }
    if ((word & 0x3) !== 0x3) {
      s.state = 'FAULT';
      return this.fault(3404, pc, `非 32 位指令编码 0x${word.toString(16)}`);
    }
    const d = R.decode(word);
    if (!d) {
      s.state = 'FAULT';
      return this.fault(3404, pc, `未定义编码 0x${word.toString(16)}`);
    }
    if (this.hooks.hitPc && this.hooks.hitPc(pc)) {   // 断点停在指令之前
      s.state = 'PAUSED';
      this.stopReason = { kind: 'breakpoint', pc, seq: s.seq, text: `断点命中 @0x${pc.toString(16)}` };
      return { kind: 'stop', reason: this.stopReason };
    }
    let r;
    try {
      r = this.execute(d, word);
    } catch (e) {
      s.state = 'FAULT';
      return this.fault(e.code || 3405, pc, e.detail || e.message);
    }
    const seq = s.seq;
    if (r.halt) r.nextPC = pc;   // 停下时不推进 pc，界面停在真正执行的那条
    r.seq = seq;
    r.pc = pc;
    r.insn = word >>> 0;
    r.name = d.name;
    r.text = R.disasm(word, pc, null);
    s.commit(r);                                   // 唯一改写现场的地方
    s.seq = seq + 1;
    s.csr.cycle += 1;

    const retire = {
      seq, pc, insn: word >>> 0, rd: r.rd || 0, val: r.val >>> 0,
      addr: r.addr >>> 0, size: r.size || 0, wen: !!r.wen, name: d.name, text: r.text,
    };
    this.lastRetire = retire;
    for (const cb of this.retireCbs) cb(retire);

    if (r.trap) {
      s.state = 'FAULT';
      this.stopReason = { kind: 'fault', pc, seq: seq + 1, text: r.trapText || '陷入' };
      return { kind: 'fault', retire, reason: this.stopReason, code: r.trapCode || 3404 };
    }
    if (this.hooks.hitWatch && this.hooks.hitWatch(retire)) {   // 观察点在写之后判
      s.state = 'PAUSED';
      this.stopReason = { kind: 'watchpoint', pc: r.nextPC, seq: seq + 1, text: `观察点命中 @0x${(r.addr >>> 0).toString(16)}` };
      return { kind: 'stop', retire, reason: this.stopReason };
    }
    if (r.halt) {
      s.state = 'HALTED';
      this.stopReason = { kind: 'halt', pc, seq: seq + 1, text: r.haltText || '程序结束' };
      return { kind: 'halt', retire, reason: this.stopReason };
    }
    return { kind: 'retire', retire };
  }

  fault(code, pc, detail) {
    this.stopReason = { kind: 'fault', pc, seq: this.store.seq, text: detail };
    return { kind: 'fault', code, reason: this.stopReason, error: { code, message: detail, location: { component: 'ExecEngine', pc } } };
  }

  execute(d, word) {
    const s = this.store;
    const g = s.gpr;
    const pc = s.pc;
    const rs1 = g[d.rs1] >>> 0;
    const rs2 = g[d.rs2] >>> 0;
    const imm = d.imm | 0;
    const r = { rd: d.rd, val: 0, nextPC: (pc + 4) >>> 0, wen: false, addr: 0, size: 0, trap: false };

    switch (d.name) {
      case 'lui': r.val = imm >>> 0; break;
      case 'auipc': r.val = ((pc + imm) >>> 0); break;
      case 'jal': r.val = (pc + 4) >>> 0; r.nextPC = ((pc + imm) >>> 0); break;
      case 'jalr': {
        const t = ((rs1 + imm) >>> 0) & 0xfffffffe;
        r.val = (pc + 4) >>> 0; r.nextPC = t >>> 0; break;
      }
      case 'beq': if (rs1 === rs2) r.nextPC = ((pc + imm) >>> 0); break;
      case 'bne': if (rs1 !== rs2) r.nextPC = ((pc + imm) >>> 0); break;
      case 'blt': if ((rs1 | 0) < (rs2 | 0)) r.nextPC = ((pc + imm) >>> 0); break;
      case 'bge': if ((rs1 | 0) >= (rs2 | 0)) r.nextPC = ((pc + imm) >>> 0); break;
      case 'bltu': if (rs1 < rs2) r.nextPC = ((pc + imm) >>> 0); break;
      case 'bgeu': if (rs1 >= rs2) r.nextPC = ((pc + imm) >>> 0); break;
      case 'lb': r.addr = (rs1 + imm) >>> 0; r.val = (s.read8(r.addr) << 24) >> 24; r.val >>>= 0; break;
      case 'lh': r.addr = (rs1 + imm) >>> 0; r.val = (s.read16(r.addr) << 16) >> 16; r.val >>>= 0; break;
      case 'lw': r.addr = (rs1 + imm) >>> 0; r.val = s.read32(r.addr); break;
      case 'lbu': r.addr = (rs1 + imm) >>> 0; r.val = s.read8(r.addr); break;
      case 'lhu': r.addr = (rs1 + imm) >>> 0; r.val = s.read16(r.addr); break;
      case 'sb': r.addr = (rs1 + imm) >>> 0; r.val = rs2; r.size = 1; r.wen = true; break;
      case 'sh': r.addr = (rs1 + imm) >>> 0; r.val = rs2; r.size = 2; r.wen = true; break;
      case 'sw': r.addr = (rs1 + imm) >>> 0; r.val = rs2; r.size = 4; r.wen = true; break;
      case 'addi': r.val = (rs1 + imm) >>> 0; break;
      case 'slti': r.val = ((rs1 | 0) < imm) ? 1 : 0; break;
      case 'sltiu': r.val = (rs1 < (imm >>> 0)) ? 1 : 0; break;
      case 'xori': r.val = (rs1 ^ imm) >>> 0; break;
      case 'ori': r.val = (rs1 | imm) >>> 0; break;
      case 'andi': r.val = (rs1 & imm) >>> 0; break;
      case 'slli': r.val = (rs1 << (imm & 31)) >>> 0; break;
      case 'srli': r.val = (rs1 >>> (imm & 31)) >>> 0; break;
      case 'srai': r.val = ((rs1 | 0) >> (imm & 31)) >>> 0; break;
      case 'add': r.val = (rs1 + rs2) >>> 0; break;
      case 'sub': r.val = (rs1 - rs2) >>> 0; break;
      case 'sll': r.val = (rs1 << (rs2 & 31)) >>> 0; break;
      case 'slt': r.val = ((rs1 | 0) < (rs2 | 0)) ? 1 : 0; break;
      case 'sltu': r.val = (rs1 < rs2) ? 1 : 0; break;
      case 'xor': r.val = (rs1 ^ rs2) >>> 0; break;
      case 'srl': r.val = (rs1 >>> (rs2 & 31)) >>> 0; break;
      case 'sra': r.val = ((rs1 | 0) >> (rs2 & 31)) >>> 0; break;
      case 'or': r.val = (rs1 | rs2) >>> 0; break;
      case 'and': r.val = (rs1 & rs2) >>> 0; break;
      case 'mul': r.val = Math.imul(rs1 | 0, rs2 | 0) >>> 0; break;
      case 'mulh': r.val = Number((BigInt(rs1 | 0) * BigInt(rs2 | 0)) >> 32n) >>> 0; break;
      case 'mulhsu': r.val = Number((BigInt(rs1 | 0) * BigInt(rs2 >>> 0)) >> 32n) >>> 0; break;
      case 'mulhu': r.val = Number((BigInt(rs1 >>> 0) * BigInt(rs2 >>> 0)) >> 32n) >>> 0; break;
      case 'div': {
        if (rs2 === 0) r.val = 0xffffffff;
        else if ((rs1 | 0) === -2147483648 && (rs2 | 0) === -1) r.val = 0x80000000;
        else r.val = (Math.trunc((rs1 | 0) / (rs2 | 0))) >>> 0;
        break;
      }
      case 'divu': r.val = rs2 === 0 ? 0xffffffff : Math.floor(rs1 / rs2) >>> 0; break;
      case 'rem': {
        if (rs2 === 0) r.val = rs1;
        else if ((rs1 | 0) === -2147483648 && (rs2 | 0) === -1) r.val = 0;
        else r.val = ((rs1 | 0) % (rs2 | 0)) >>> 0;
        break;
      }
      case 'remu': r.val = rs2 === 0 ? rs1 : (rs1 % rs2) >>> 0; break;
      case 'fence': case 'fence.i': break;
      case 'ecall': {
        const a7 = g[17] >>> 0;
        if (a7 === 93) { r.halt = true; r.haltText = `程序以退出码 ${g[10] | 0} 结束`; break; }
        if (a7 === 64) {  // write(fd, buf, len)：把输出收集到控制台缓冲区
          const fd = g[10] >>> 0, buf = g[11] >>> 0, len = g[12] >>> 0;
          let txt = '';
          for (let i = 0; i < len && buf + i < s.memSize; i++) txt += String.fromCharCode(s.mem[buf + i]);
          this.console.push({ fd, text: txt });
          r.val = len; r.rd = 10;
          break;
        }
        r.trap = true; r.trapCode = 3404; r.trapText = `未实现的环境调用 a7=${a7}`;
        break;
      }
      case 'ebreak': r.halt = true; r.haltText = 'ebreak 主动停下'; break;
      case 'mret': break;
      case 'csrrw': { const old = s.csr[csrName(imm)] || 0; s.csr[csrName(imm)] = rs1 >>> 0; r.val = old >>> 0; break; }
      case 'csrrs': { const old = s.csr[csrName(imm)] || 0; if (d.rs1 !== 0) s.csr[csrName(imm)] = (old | rs1) >>> 0; r.val = old >>> 0; break; }
      case 'csrrc': { const old = s.csr[csrName(imm)] || 0; if (d.rs1 !== 0) s.csr[csrName(imm)] = (old & ~rs1) >>> 0; r.val = old >>> 0; break; }
      default:
        throw new EmuError('RV_UNDEF', { component: 'ExecEngine', field: 'name', name: d.name });
    }
    return r;
  }

  // 服务线程的推进循环：每 n 条或每 t 毫秒回调一次
  run(opts) {
    const o = opts || {};
    const maxSteps = o.maxSteps || this.limit;
    const chunk = o.chunk || 200;
    const trace = !!o.trace;
    const s = this.store;
    let done = 0;
    const events = [];
    while (s.state === 'RUNNING' && done < maxSteps) {
      let k = 0;
      while (k < chunk && s.state === 'RUNNING' && done < maxSteps) {
        const r = this.step();
        done++;
        k++;
        if (r.kind === 'retire') { if (trace && o.onTrace) o.onTrace(r.retire); }
        else if (r.kind === 'stop' || r.kind === 'halt' || r.kind === 'fault') { events.push(r); break; }
        if (o.onStep) o.onStep(r);
      }
      if (o.onChunk) o.onChunk(done);
      if (events.length) break;
    }
    // 本轮步数用尽而状态仍为 RUNNING，说明是分片推进，由调用方决定是否继续
    const limitHit = s.state === 'RUNNING' && done >= maxSteps;
    return { steps: done, state: s.state, events, reason: this.stopReason, limitHit };
  }
}

const CSR_NAMES = { 0xc00: 'cycle', 0xc01: 'time', 0xc02: 'instret', 0x300: 'mstatus', 0x305: 'mtvec', 0x341: 'mepc', 0x342: 'mcause', 0x343: 'mtval' };
function csrName(n) { return CSR_NAMES[n] || ('csr' + n); }

module.exports = { ExecEngine, CSR_NAMES };
