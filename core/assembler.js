'use strict';
// 内置 RV32I 汇编器 —— 替代 GNU as，纯实现无 GPL 传染
// 两遍扫描：第一遍定址与收集标签，第二遍编码；伪指令在第一遍就展开，保证标签地址稳定。
const R = require('./rv32');

const SEG_BASE = { text: 0x00000000, rodata: 0x00001000, data: 0x00002000, bss: 0x00003000 };
const REG = new Map();
R.ABI.forEach((n, i) => REG.set(n, i));
for (let i = 0; i < 32; i++) REG.set('x' + i, i);

const CSR = {
  cycle: 0xc00, time: 0xc01, instret: 0xc02, cycleh: 0xc80, instreth: 0xc82,
  mstatus: 0x300, misa: 0x301, mie: 0x304, mtvec: 0x305, mscratch: 0x340,
  mepc: 0x341, mcause: 0x342, mtval: 0x343, mip: 0x344,
};

const PSEUDO = new Set([
  'nop', 'li', 'mv', 'not', 'neg', 'seqz', 'snez', 'sltz', 'sgtz',
  'j', 'jr', 'ret', 'call', 'tail',
  'beqz', 'bnez', 'blez', 'bgez', 'bltz', 'bgtz', 'bgt', 'ble', 'bgtu', 'bleu',
  'csrr', 'csrw', 'csrs', 'csrc', 'la', 'lla',
]);

function strip(line) {
  let out = '', i = 0, inStr = false;
  while (i < line.length) {
    const c = line[i];
    if (inStr) { out += c; if (c === '"' && line[i - 1] !== '\\') inStr = false; i++; continue; }
    if (c === '"') { inStr = true; out += c; i++; continue; }
    if (c === '#' || c === ';') break;
    if (c === '/' && line[i + 1] === '/') break;
    out += c; i++;
  }
  return out.replace(/\s+$/, '');
}

class Assembler {
  constructor(source, opts) {
    this.src = source || '';
    this.opts = Object.assign({ name: 'a.s', base: SEG_BASE }, opts);
    this.diags = [];
    this.symbols = [];
    this.equs = new Map();
    this.items = [];        // 指令与数据项
    this.segs = new Map();  // seg -> {base, size, chunks:[{off,bytes}], cur}
  }
  diag(code, line, message, col) {
    this.diags.push({ code, line: line || 0, col: col || 1, message, severity: 'error' });
  }

  seg(name) {
    if (!this.segs.has(name)) {
      this.segs.set(name, { name, base: this.opts.base[name] || 0, cur: 0, size: 0, chunks: [] });
    }
    return this.segs.get(name);
  }

  // 解析数值/符号表达式：支持 0x、十进制、-、label、label+4、'c'
  evalExpr(expr, line, allowUndef) {
    const e = (expr || '').trim();
    if (!e) { this.diag(3202, line, '缺少表达式'); return 0; }
    if (/^'.'$/.test(e)) return e.charCodeAt(1);
    const s = e.replace(/\s+/g, '');
    const m = s.match(/^([A-Za-z_.$][\w.$]*)(?:\+|-)(.+)$/);
    if (m && !this.isNum(m[2])) {
      const b = this.symbolValue(m[1], line, allowUndef);
      const off = this.evalExpr(m[2], line, allowUndef);
      return s.includes('-') ? b - off : b + off;
    }
    if (this.isNum(s)) return this.parseNum(s);
    if (/^[A-Za-z_.$][\w.$]*$/.test(s)) return this.symbolValue(s, line, allowUndef);
    const m2 = s.match(/^([A-Za-z_.$][\w.$]*)([+-])(0x[0-9a-fA-F]+|\d+)$/);
    if (m2) return this.symbolValue(m2[1], line, allowUndef) + (m2[2] === '-' ? -1 : 1) * this.parseNum(m2[3]);
    this.diag(3202, line, `无法解析的表达式：${expr}`);
    return 0;
  }
  isNum(s) { return /^(-?)(0x[0-9a-fA-F]+|\d+)$/.test(s); }
  parseNum(s) { return /^-?0x/i.test(s) ? (s.startsWith('-') ? -parseInt(s.slice(3), 16) : parseInt(s.slice(2), 16)) : parseInt(s, 10); }
  symbolValue(name, line, allowUndef) {
    if (this.equs.has(name)) return this.equs.get(name);
    const s = this.symbols.find((x) => x.name === name);
    if (s) return s.addr;
    if (!allowUndef) this.diag(3202, line, `未定义的符号：${name}`);
    return 0;
  }
  reg(tok, line) {
    const t = (tok || '').trim();
    if (!REG.has(t)) { this.diag(3202, line, `非法寄存器：${t || '（空）'}`); return 0; }
    return REG.get(t);
  }

  // li 展开长度：能放进 12 位立即数则一条，否则两条
  liWords(v) {
    if (v >= -2048 && v <= 2047) return 1;
    const hi = (v + 0x800) >> 12;
    const lo = v - (hi << 12);
    return lo === 0 ? 1 : 2;
  }

  pass1() {
    const lines = this.src.split(/\r?\n/);
    let cur = this.seg('text');
    for (let n = 0; n < lines.length; n++) {
      const line = n + 1;
      let raw = strip(lines[n]);
      if (!raw.trim()) continue;
      // 段指示
      let mSeg = raw.match(/^\s*\.(text|data|rodata|bss)\b/i);
      if (mSeg) { cur = this.seg(mSeg[1].toLowerCase()); continue; }
      // 标签（可多个，如 a: b:）
      let m;
      while ((m = raw.match(/^\s*([A-Za-z_.$][\w.$]*)\s*:\s*(.*)$/))) {
        const name = m[1];
        if (this.symbols.some((s) => s.name === name)) this.diag(3202, line, `标签重复定义：${name}`);
        this.symbols.push({ name, addr: (cur.base + cur.cur) >>> 0, kind: 'label', seg: cur.name, line });
        raw = m[2];
        if (!raw.trim()) break;
      }
      if (!raw.trim()) continue;
      if (/^\s*\./.test(raw)) { this.pass1Directive(raw, cur, line); continue; }
      const toks = raw.trim().split(/\s+/);
      const mnem = toks[0].toLowerCase();
      const operandStr = raw.trim().slice(toks[0].length).trim();
      const ops = this.splitOps(operandStr);
      const size = this.insnWords(mnem, ops, line);
      this.items.push({ kind: 'insn', seg: cur.name, off: cur.cur, addr: (cur.base + cur.cur) >>> 0, mnem, ops, size, line, raw: raw.trim() });
      cur.cur += size * 4;
      cur.size = Math.max(cur.size, cur.cur);
    }
    // .equ 在第二遍前解析完成
  }

  pass1Directive(raw, cur, line) {
    const t = raw.trim().split(/\s+/);
    const d = t[0].toLowerCase();
    const rest = raw.trim().slice(t[0].length).trim();
    if (d === '.equ' || d === '.set') {
      const [name, val] = rest.split(',').map((s) => s.trim());
      this.equs.set(name, this.evalExpr(val, line, true));
      return;
    }
    if (d === '.align' || d === '.balign') {
      const a = this.evalExpr(rest, line) || 4;
      cur.cur = Math.ceil(cur.cur / a) * a;
      return;
    }
    if (d === '.space' || d === '.zero') {
      const nbytes = this.evalExpr(rest, line) || 0;
      this.items.push({ kind: 'data', seg: cur.name, off: cur.cur, addr: (cur.base + cur.cur) >>> 0, bytes: Buffer.alloc(nbytes), line });
      cur.cur += nbytes; cur.size = Math.max(cur.size, cur.cur);
      return;
    }
    if (d === '.word' || d === '.int' || d === '.4byte') {
      const n = Math.max(1, this.splitOps(rest).length);
      this.items.push({ kind: 'dir', d, args: this.splitOps(rest), seg: cur.name, off: cur.cur, addr: (cur.base + cur.cur) >>> 0, size: n * 4, line });
      cur.cur += n * 4; cur.size = Math.max(cur.size, cur.cur);
      return;
    }
    if (d === '.half' || d === '.2byte') {
      const n = Math.max(1, this.splitOps(rest).length);
      this.items.push({ kind: 'dir', d, args: this.splitOps(rest), seg: cur.name, off: cur.cur, addr: (cur.base + cur.cur) >>> 0, size: n * 2, line });
      cur.cur += n * 2; cur.size = Math.max(cur.size, cur.cur);
      return;
    }
    if (d === '.byte') {
      const args = this.splitOps(rest);
      this.items.push({ kind: 'dir', d, args, seg: cur.name, off: cur.cur, addr: (cur.base + cur.cur) >>> 0, size: args.length, line });
      cur.cur += args.length; cur.size = Math.max(cur.size, cur.cur);
      return;
    }
    if (d === '.asciz' || d === '.string') {
      const s = this.parseString(rest, line);
      const bytes = Buffer.from(s + '\0', 'utf8');
      this.items.push({ kind: 'data', seg: cur.name, off: cur.cur, addr: (cur.base + cur.cur) >>> 0, bytes, line });
      cur.cur += bytes.length; cur.size = Math.max(cur.size, cur.cur);
      return;
    }
    if (d === '.ascii') {
      const bytes = Buffer.from(this.parseString(rest, line), 'utf8');
      this.items.push({ kind: 'data', seg: cur.name, off: cur.cur, addr: (cur.base + cur.cur) >>> 0, bytes, line });
      cur.cur += bytes.length; cur.size = Math.max(cur.size, cur.cur);
      return;
    }
    if (['.globl', '.global', '.type', '.size', '.file', '.ident', '.option', '.section', '.rodata'].includes(d)) return;
    this.diag(3202, line, `不支持的伪操作：${d}`);
  }

  parseString(rest, line) {
    const m = rest.match(/^"((?:[^"\\]|\\.)*)"/);
    if (!m) { this.diag(3202, line, '字符串缺少结束引号'); return ''; }
    return m[1].replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\0/g, '\0').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }

  splitOps(s) {
    const out = []; let cur = '', depth = 0, inStr = false;
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (c === '"' && s[i - 1] !== '\\') inStr = !inStr;
      if (!inStr) { if (c === '(') depth++; if (c === ')') depth--; }
      if (c === ',' && depth === 0 && !inStr) { out.push(cur.trim()); cur = ''; continue; }
      cur += c;
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
  }

  insnWords(mnem, ops, line) {
    if (mnem === 'li' || mnem === 'la' || mnem === 'lla') {
      const v = this.evalExpr(ops[1] || '', line, true);
      return this.liWords(v);
    }
    return 1;
  }

  pass2() {
    for (const seg of this.segs.values()) seg.buf = Buffer.alloc(Math.max(seg.size, 0));
    const words = [];
    for (const it of this.items) {
      const seg = this.segs.get(it.seg);
      if (it.kind === 'data') { it.bytes.copy(seg.buf, it.off); continue; }
      if (it.kind === 'dir') {
        let off = it.off;
        for (const a of it.args) {
          if (it.d === '.word' || it.d === '.4byte' || it.d === '.int') { seg.buf.writeUInt32LE(this.evalExpr(a, it.line) >>> 0, off); off += 4; }
          else if (it.d === '.half' || it.d === '.2byte') { seg.buf.writeUInt16LE(this.evalExpr(a, it.line) & 0xffff, off); off += 2; }
          else { seg.buf.writeUInt8(this.evalExpr(a, it.line) & 0xff, off); off += 1; }
        }
        continue;
      }
      const ws = this.encodeInsn(it);
      ws.forEach((w, i) => {
        seg.buf.writeUInt32LE(w >>> 0, it.off + i * 4);
        words.push({ addr: (it.addr + i * 4) >>> 0, word: w >>> 0, text: it.raw, line: it.line, seg: it.seg });
      });
    }
    return words;
  }

  encodeInsn(it) {
    const { mnem, ops, line, addr } = it;
    const rd = (i) => this.reg(ops[i], line);
    const imm = (i) => this.evalExpr(ops[i], line);
    // 形如 4(sp) 的操作数
    const memOp = (tok) => {
      const m = (tok || '').match(/^(.*?)\(\s*([A-Za-z0-9]+)\s*\)$/);
      if (!m) return { imm: this.evalExpr(tok, line), rs1: 0 };
      return { imm: this.evalExpr(m[1] || '0', line), rs1: this.reg(m[2], line) };
    };
    const chk12 = (v) => { if (v < -2048 || v > 2047) this.diag(3202, line, `立即数超出 12 位范围：${v}`); return v & 0xfff; };
    const chkI = chk12;

    switch (mnem) {
      case 'lui': return [R.encU(imm(1) << 12, rd(0), R.OPC.LUI)];
      case 'auipc': return [R.encU(imm(1) << 12, rd(0), R.OPC.AUIPC)];
      case 'jal': {
        const off = this.evalExpr(ops[1], line) - addr;
        if (off < -(1 << 20) || off > (1 << 20) - 2) this.diag(3202, line, `跳转目标超出范围：${off}`);
        return [R.encJ(off, rd(0), R.OPC.JAL)];
      }
      case 'jalr': {
        if (ops.length === 1) { const o = memOp(ops[0]); return [R.encI(chkI(o.imm), o.rs1, 0, 1, R.OPC.JALR)]; }
        const o = memOp(ops[1]);
        return [R.encI(chkI(o.imm), o.rs1, 0, rd(0), R.OPC.JALR)];
      }
      case 'beq': case 'bne': case 'blt': case 'bge': case 'bltu': case 'bgeu': {
        const f3 = { beq: 0, bne: 1, blt: 4, bge: 5, bltu: 6, bgeu: 7 }[mnem];
        const off = this.evalExpr(ops[2], line) - addr;
        if (off < -4096 || off > 4094 || (off & 1)) this.diag(3202, line, `分支目标不合法：${off}`);
        return [R.encB(off, rd(1), rd(0), f3, R.OPC.BRANCH)];
      }
      case 'lb': case 'lh': case 'lw': case 'lbu': case 'lhu': {
        const f3 = { lb: 0, lh: 1, lw: 2, lbu: 4, lhu: 5 }[mnem];
        const o = memOp(ops[1]);
        return [R.encI(chkI(o.imm), o.rs1, f3, rd(0), R.OPC.LOAD)];
      }
      case 'sb': case 'sh': case 'sw': {
        const f3 = { sb: 0, sh: 1, sw: 2 }[mnem];
        const o = memOp(ops[1]);
        return [R.encS(chkI(o.imm), rd(0), o.rs1, f3, R.OPC.STORE)];
      }
      case 'addi': case 'slti': case 'sltiu': case 'xori': case 'ori': case 'andi': {
        const f3 = { addi: 0, slti: 2, sltiu: 3, xori: 4, ori: 6, andi: 7 }[mnem];
        return [R.encI(chkI(imm(2)), rd(1), f3, rd(0), R.OPC.OPIMM)];
      }
      case 'slli': case 'srli': case 'srai': {
        const f3 = mnem === 'slli' ? 1 : 5;
        const sh = imm(2) & 31;
        const f7 = mnem === 'srai' ? 0x20 : 0;
        return [R.encI((f7 << 5) | sh, rd(1), f3, rd(0), R.OPC.OPIMM)];
      }
      case 'add': case 'sub': case 'sll': case 'slt': case 'sltu': case 'xor': case 'srl': case 'sra': case 'or': case 'and':
      case 'mul': case 'mulh': case 'mulhsu': case 'mulhu': case 'div': case 'divu': case 'rem': case 'remu': {
        const map = {
          add: [0, 0x00], sub: [0, 0x20], sll: [1, 0], slt: [2, 0], sltu: [3, 0], xor: [4, 0],
          srl: [5, 0], sra: [5, 0x20], or: [6, 0], and: [7, 0],
          mul: [0, 0x01], mulh: [1, 0x01], mulhsu: [2, 0x01], mulhu: [3, 0x01],
          div: [4, 0x01], divu: [5, 0x01], rem: [6, 0x01], remu: [7, 0x01],
        };
        const [f3, f7] = map[mnem];
        return [R.encR(f7, rd(2), rd(1), f3, rd(0), R.OPC.OP)];
      }
      case 'fence': return [0x0ff0000f];
      case 'fence.i': return [0x0000100f];
      case 'ecall': return [0x00000073];
      case 'ebreak': return [0x00100073];
      case 'mret': return [0x30200073];
      case 'csrrw': case 'csrrs': case 'csrrc': {
        const f3 = { csrrw: 1, csrrs: 2, csrrc: 3 }[mnem];
        const csr = this.csrVal(ops[1], line);
        return [R.encI(csr, rd(2), f3, rd(0), R.OPC.SYSTEM)];
      }
      default:
        if (!PSEUDO.has(mnem)) { this.diag(3202, line, `未知指令：${mnem}`); return [0]; }
        return this.expandPseudo(it);
    }
  }

  csrVal(tok, line) {
    const t = (tok || '').trim();
    if (CSR[t] !== undefined) return CSR[t];
    const v = this.evalExpr(t, line);
    if (v < 0 || v > 0xfff) this.diag(3202, line, `CSR 编号越界：${v}`);
    return v & 0xfff;
  }

  expandPseudo(it) {
    const { mnem, ops, line, addr } = it;
    const rd = (i) => this.reg(ops[i], line);
    const imm = (i) => this.evalExpr(ops[i], line);
    const li = (r, v) => {
      if (v >= -2048 && v <= 2047) return [R.encI(v & 0xfff, 0, 0, r, R.OPC.OPIMM)];
      const hi = (v + 0x800) >> 12;
      const lo = v - (hi << 12);
      const out = [R.encU((hi << 12) >>> 0, r, R.OPC.LUI)];
      if (lo !== 0) out.push(R.encI(lo & 0xfff, r, 0, r, R.OPC.OPIMM));
      return out;
    };
    switch (mnem) {
      case 'nop': return [0x00000013];
      case 'li': return li(rd(0), imm(1));
      case 'la': case 'lla': return li(rd(0), this.evalExpr(ops[1], line));
      case 'mv': return [R.encI(0, rd(1), 0, rd(0), R.OPC.OPIMM)];
      case 'not': return [R.encI(0xfff, rd(1), 4, rd(0), R.OPC.OPIMM)];
      case 'neg': return [R.encR(0x20, rd(1), 0, 0, rd(0), R.OPC.OP)];
      case 'seqz': return [R.encI(1, rd(1), 3, rd(0), R.OPC.OPIMM)];
      case 'snez': return [R.encR(0, rd(1), 0, 3, rd(0), R.OPC.OP)];
      case 'sltz': return [R.encR(0, 0, rd(1), 2, rd(0), R.OPC.OP)];
      case 'sgtz': return [R.encR(0, rd(1), 0, 2, rd(0), R.OPC.OP)];
      case 'j': return [R.encJ(this.evalExpr(ops[0], line) - addr, 0, R.OPC.JAL)];
      case 'jr': return [R.encI(0, rd(0), 0, 0, R.OPC.JALR)];
      case 'ret': return [R.encI(0, 1, 0, 0, R.OPC.JALR)];
      case 'call': case 'tail': {
        const off = this.evalExpr(ops[0], line) - addr;
        return [R.encJ(off, mnem === 'call' ? 1 : 0, R.OPC.JAL)];
      }
      // encB(imm, rs2 位段, rs1 位段, funct3, opcode)：伪指令按反向比较展开
      case 'beqz': return [R.encB(this.evalExpr(ops[1], line) - addr, 0, rd(0), 0, R.OPC.BRANCH)];
      case 'bnez': return [R.encB(this.evalExpr(ops[1], line) - addr, 0, rd(0), 1, R.OPC.BRANCH)];
      case 'blez': return [R.encB(this.evalExpr(ops[1], line) - addr, rd(0), 0, 5, R.OPC.BRANCH)];   // bge x0, rs
      case 'bgez': return [R.encB(this.evalExpr(ops[1], line) - addr, 0, rd(0), 5, R.OPC.BRANCH)];   // bge rs, x0
      case 'bltz': return [R.encB(this.evalExpr(ops[1], line) - addr, 0, rd(0), 4, R.OPC.BRANCH)];   // blt rs, x0
      case 'bgtz': return [R.encB(this.evalExpr(ops[1], line) - addr, rd(0), 0, 4, R.OPC.BRANCH)];   // blt x0, rs
      case 'bgt': return [R.encB(this.evalExpr(ops[2], line) - addr, rd(0), rd(1), 4, R.OPC.BRANCH)];   // blt rs2, rs1
      case 'ble': return [R.encB(this.evalExpr(ops[2], line) - addr, rd(0), rd(1), 5, R.OPC.BRANCH)];   // bge rs2, rs1
      case 'bgtu': return [R.encB(this.evalExpr(ops[2], line) - addr, rd(0), rd(1), 6, R.OPC.BRANCH)];  // bltu rs2, rs1
      case 'bleu': return [R.encB(this.evalExpr(ops[2], line) - addr, rd(0), rd(1), 7, R.OPC.BRANCH)];  // bgeu rs2, rs1
      case 'csrr': return [R.encI(this.csrVal(ops[1], line), 0, 2, rd(0), R.OPC.SYSTEM)];
      case 'csrw': return [R.encI(this.csrVal(ops[0], line), rd(1), 1, 0, R.OPC.SYSTEM)];
      case 'csrs': return [R.encI(this.csrVal(ops[0], line), rd(1), 2, 0, R.OPC.SYSTEM)];
      case 'csrc': return [R.encI(this.csrVal(ops[0], line), rd(1), 3, 0, R.OPC.SYSTEM)];
      default: this.diag(3202, line, `未展开的伪指令：${mnem}`); return [0];
    }
  }

  assemble() {
    this.pass1();
    const words = this.pass2();
    const segs = {};
    for (const s of this.segs.values()) {
      segs[s.name] = { base: s.base >>> 0, bytes: s.buf ? s.buf.toString('base64') : '', size: s.size };
    }
    const symtab = { byAddr: new Map(), byName: new Map() };
    for (const s of this.symbols) { symtab.byAddr.set(s.addr, s.name); symtab.byName.set(s.name, s.addr); }
    const errors = this.diags.filter((d) => d.severity === 'error');
    return {
      ok: errors.length === 0,
      diagnostics: this.diags,
      segments: segs,
      symbols: this.symbols,
      listing: words,
      entry: (symtab.byName.get('_start') || symtab.byName.get('main') || 0) >>> 0,
      size: Object.values(segs).reduce((a, s) => Math.max(a, s.base + s.size), 0),
      _symtab: symtab,
    };
  }
}

function assemble(source, opts) { return new Assembler(source, opts).assemble(); }

module.exports = { Assemble: assemble, Assembler, SEG_BASE, CSR };
