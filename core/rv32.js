'use strict';
// RV32I + M 指令编码表与译码 —— 数据驱动，新增指令只改规范表，不改执行引擎
// 每条指令写成一对位模式：mask 为 1 的位是固定的，value 给出这些位的取值。
// 判据与《软件设计规格说明书》3.5（三）一致：word & mask === value。

const OPC = {
  LUI: 0x37, AUIPC: 0x17, JAL: 0x6f, JALR: 0x67,
  BRANCH: 0x63, LOAD: 0x03, STORE: 0x23,
  OPIMM: 0x13, OP: 0x33, MISCMEM: 0x0f, SYSTEM: 0x73,
};

// mask 按格式决定：R 型固定 funct7，其余只固定 funct3 与 opcode；
// 少数条目（移位立即数、CSR）单独给 mask。value 由 funct7/funct3/opcode 拼成。
const FMT_MASK = { R: 0xfe00707f, I: 0x707f, S: 0x707f, B: 0x707f, U: 0x7f, J: 0x7f };

function def(name, opcode, funct3, funct7, fmt, desc, opt) {
  const o = opt || {};
  const mask = (o.mask !== undefined ? o.mask : FMT_MASK[fmt]) >>> 0;
  const value = ((((funct7 || 0) & 0x7f) << 25) | (((funct3 || 0) & 7) << 12) | (opcode & 0x7f)) >>> 0;
  return { name, fmt, mask, value, desc, ext: o.ext || 'RV32I' };
}

const TABLE = [
  def('lui', OPC.LUI, 0, 0, 'U', '把 20 位立即数装入 rd 高 20 位'),
  def('auipc', OPC.AUIPC, 0, 0, 'U', 'pc 加 20 位立即数左移 12 位'),
  def('jal', OPC.JAL, 0, 0, 'J', '跳转并把下一条地址写入 rd'),
  def('jalr', OPC.JALR, 0, 0, 'I', '以 rs1+imm 为地址跳转'),
  def('beq', OPC.BRANCH, 0x0, 0, 'B', '相等则分支'),
  def('bne', OPC.BRANCH, 0x1, 0, 'B', '不等则分支'),
  def('blt', OPC.BRANCH, 0x4, 0, 'B', '有符号小于则分支'),
  def('bge', OPC.BRANCH, 0x5, 0, 'B', '有符号大于等于则分支'),
  def('bltu', OPC.BRANCH, 0x6, 0, 'B', '无符号小于则分支'),
  def('bgeu', OPC.BRANCH, 0x7, 0, 'B', '无符号大于等于则分支'),
  def('lb', OPC.LOAD, 0x0, 0, 'I', '读字节并符号扩展'),
  def('lh', OPC.LOAD, 0x1, 0, 'I', '读半字并符号扩展'),
  def('lw', OPC.LOAD, 0x2, 0, 'I', '读字'),
  def('lbu', OPC.LOAD, 0x4, 0, 'I', '读字节零扩展'),
  def('lhu', OPC.LOAD, 0x5, 0, 'I', '读半字零扩展'),
  def('sb', OPC.STORE, 0x0, 0, 'S', '写低字节'),
  def('sh', OPC.STORE, 0x1, 0, 'S', '写低半字'),
  def('sw', OPC.STORE, 0x2, 0, 'S', '写字'),
  def('addi', OPC.OPIMM, 0x0, 0, 'I', 'rd = rs1 + imm'),
  def('slti', OPC.OPIMM, 0x2, 0, 'I', 'rd = rs1 < imm（有符号）'),
  def('sltiu', OPC.OPIMM, 0x3, 0, 'I', 'rd = rs1 < imm（无符号）'),
  def('xori', OPC.OPIMM, 0x4, 0, 'I', 'rd = rs1 ^ imm'),
  def('ori', OPC.OPIMM, 0x6, 0, 'I', 'rd = rs1 | imm'),
  def('andi', OPC.OPIMM, 0x7, 0, 'I', 'rd = rs1 & imm'),
  def('slli', OPC.OPIMM, 0x1, 0, 'I', 'rd = rs1 << shamt', { mask: 0xfe00707f }),
  def('srli', OPC.OPIMM, 0x5, 0, 'I', 'rd = rs1 逻辑右移 shamt', { mask: 0xfe00707f }),
  def('srai', OPC.OPIMM, 0x5, 0x20, 'I', 'rd = rs1 算术右移 shamt', { mask: 0xfe00707f }),
  def('add', OPC.OP, 0x0, 0x00, 'R', 'rd = rs1 + rs2'),
  def('sub', OPC.OP, 0x0, 0x20, 'R', 'rd = rs1 - rs2'),
  def('sll', OPC.OP, 0x1, 0x00, 'R', 'rd = rs1 << rs2[4:0]'),
  def('slt', OPC.OP, 0x2, 0x00, 'R', 'rd = rs1 < rs2（有符号）'),
  def('sltu', OPC.OP, 0x3, 0x00, 'R', 'rd = rs1 < rs2（无符号）'),
  def('xor', OPC.OP, 0x4, 0x00, 'R', 'rd = rs1 ^ rs2'),
  def('srl', OPC.OP, 0x5, 0x00, 'R', 'rd = rs1 >> rs2[4:0]（逻辑）'),
  def('sra', OPC.OP, 0x5, 0x20, 'R', 'rd = rs1 >> rs2[4:0]（算术）'),
  def('or', OPC.OP, 0x6, 0x00, 'R', 'rd = rs1 | rs2'),
  def('and', OPC.OP, 0x7, 0x00, 'R', 'rd = rs1 & rs2'),
  def('fence', OPC.MISCMEM, 0x0, 0, 'I', '访存顺序约束'),
  def('fence.i', OPC.MISCMEM, 0x1, 0, 'I', '取指与数据写顺序约束'),
  def('csrrw', OPC.SYSTEM, 0x1, 0, 'I', '读写 CSR'),
  def('csrrs', OPC.SYSTEM, 0x2, 0, 'I', '置位 CSR'),
  def('csrrc', OPC.SYSTEM, 0x3, 0, 'I', '清位 CSR'),
  // M 扩展
  def('mul', OPC.OP, 0x0, 0x01, 'R', 'rd = rs1 * rs2 低 32 位'),
  def('mulh', OPC.OP, 0x1, 0x01, 'R', '有符号乘高 32 位'),
  def('mulhsu', OPC.OP, 0x2, 0x01, 'R', '有符号×无符号乘高'),
  def('mulhu', OPC.OP, 0x3, 0x01, 'R', '无符号乘高 32 位'),
  def('div', OPC.OP, 0x4, 0x01, 'R', '有符号除'),
  def('divu', OPC.OP, 0x5, 0x01, 'R', '无符号除'),
  def('rem', OPC.OP, 0x6, 0x01, 'R', '有符号取余'),
  def('remu', OPC.OP, 0x7, 0x01, 'R', '无符号取余'),
].map((x) => Object.assign(x, { ext: x.ext }));

// ecall/ebreak 需要再细分：funct12 不同
const SYSTEM_SPECIAL = [
  { name: 'ecall', word: 0x00000073, fmt: 'R', desc: '环境调用', ext: 'RV32I' },
  { name: 'ebreak', word: 0x00100073, fmt: 'R', desc: '断点陷入', ext: 'RV32I' },
  { name: 'mret', word: 0x30200073, fmt: 'R', desc: '从机器态返回', ext: 'RV32I' },
];

const OPS = Object.fromEntries(TABLE.filter((t) => !['ecall', 'ebreak', 'mret'].includes(t.name)).map((t) => [t.name, t]));
// ecall/ebreak/mret 走精确字匹配
const EXACT = Object.fromEntries(SYSTEM_SPECIAL.map((s) => [s.word >>> 0, s]));

const BUCKETS = (() => {
  const m = new Map();
  for (const t of TABLE) {
    const k = t.value & 0x7f; // 主操作码即 value 的低 7 位
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(t);
  }
  return m;
})();

// ---------- 字段提取 ----------
const bits = (w, hi, lo) => (w >>> lo) & ((1 << (hi - lo + 1)) - 1);
function signExt(v, n) {
  const m = 1 << (n - 1);
  return (((v & ((1 << n) - 1)) ^ m) - m) | 0;
}
const immI = (w) => signExt(bits(w, 31, 20), 12);
const immS = (w) => signExt((bits(w, 31, 25) << 5) | bits(w, 11, 7), 12);
const immB = (w) =>
  signExt((bits(w, 31, 31) << 12) | (bits(w, 7, 7) << 11) | (bits(w, 30, 25) << 5) | (bits(w, 11, 8) << 1), 13);
const immU = (w) => (w & 0xfffff000) | 0;
const immJ = (w) =>
  signExt((bits(w, 31, 31) << 20) | (bits(w, 19, 12) << 12) | (bits(w, 20, 20) << 11) | (bits(w, 30, 21) << 1), 21);

const rdOf = (w) => bits(w, 11, 7);
const rs1Of = (w) => bits(w, 19, 15);
const rs2Of = (w) => bits(w, 24, 20);
const funct3Of = (w) => bits(w, 14, 12);

// ---------- 译码 ----------
// 返回 {name, fmt, rd, rs1, rs2, imm, word} 或 null（未定义编码）
function decode(word) {
  word = word >>> 0;
  if (EXACT[word]) return { name: EXACT[word].name, fmt: 'R', rd: 0, rs1: 0, rs2: 0, imm: 0, word };
  const opcode = word & 0x7f;
  if (opcode === OPC.SYSTEM) {
    // CSR 指令：funct3 决定读写方式
    const f3 = funct3Of(word);
    const nm = f3 === 1 ? 'csrrw' : f3 === 2 ? 'csrrs' : f3 === 3 ? 'csrrc' : null;
    if (nm) return { name: nm, fmt: 'I', rd: rdOf(word), rs1: rs1Of(word), rs2: 0, imm: bits(word, 31, 20), csr: bits(word, 31, 20), word };
    return null;
  }
  const bucket = BUCKETS.get(opcode);
  if (!bucket) return null;
  for (const t of bucket) {
    if (((word & t.mask) >>> 0) === t.value) {
      const d = { name: t.name, fmt: t.fmt, rd: rdOf(word), rs1: rs1Of(word), rs2: rs2Of(word), imm: 0, word };
      if (t.fmt === 'I') d.imm = immI(word);
      if (t.fmt === 'S') d.imm = immS(word);
      if (t.fmt === 'B') d.imm = immB(word);
      if (t.fmt === 'U') d.imm = immU(word);
      if (t.fmt === 'J') d.imm = immJ(word);
      return d;
    }
  }
  return null;
}

// ---------- 反汇编 ----------
const ABI = ['zero', 'ra', 'sp', 'gp', 'tp', 't0', 't1', 't2', 's0', 's1', 'a0', 'a1', 'a2', 'a3', 'a4', 'a5',
  'a6', 'a7', 's2', 's3', 's4', 's5', 's6', 's7', 's8', 's9', 's10', 's11', 't3', 't4', 't5', 't6'];

function disasm(word, pc, symtab) {
  const d = decode(word);
  if (!d) return `.word 0x${(word >>> 0).toString(16).padStart(8, '0')}`;
  const n = d.name;
  const r = (i) => ABI[i] || `x${i}`;
  const symAt = (addr) => (symtab && symtab.byAddr && symtab.byAddr.get(addr >>> 0)) || null;
  const target = (base, off) => {
    const a = (base + off) >>> 0;
    const s = symAt(a);
    return s ? `${s} <${a.toString(16)}>` : `0x${a.toString(16)}`;
  };
  if (['lui', 'auipc'].includes(n)) return `${n} ${r(d.rd)}, 0x${(d.imm >>> 12).toString(16)}`;
  if (n === 'jal') return `${n} ${r(d.rd)}, ${target(pc, d.imm)}`;
  if (n === 'jalr') return d.rd === 0 && d.imm === 0 ? `jr ${r(d.rs1)}` : `${n} ${r(d.rd)}, ${d.imm}(${r(d.rs1)})`;
  if (n.startsWith('b') && ['beq', 'bne', 'blt', 'bge', 'bltu', 'bgeu'].includes(n)) return `${n} ${r(d.rs1)}, ${r(d.rs2)}, ${target(pc, d.imm)}`;
  if (['lb', 'lh', 'lw', 'lbu', 'lhu'].includes(n)) return `${n} ${r(d.rd)}, ${d.imm}(${r(d.rs1)})`;
  if (['sb', 'sh', 'sw'].includes(n)) return `${n} ${r(d.rs2)}, ${d.imm}(${r(d.rs1)})`;
  if (['addi', 'slti', 'sltiu', 'xori', 'ori', 'andi'].includes(n)) return `${n} ${r(d.rd)}, ${r(d.rs1)}, ${d.imm}`;
  if (n === 'slli' || n === 'srli' || n === 'srai') return `${n} ${r(d.rd)}, ${r(d.rs1)}, ${bits(d.word, 24, 20)}`;
  if (['add', 'sub', 'sll', 'slt', 'sltu', 'xor', 'srl', 'sra', 'or', 'and',
    'mul', 'mulh', 'mulhsu', 'mulhu', 'div', 'divu', 'rem', 'remu'].includes(n)) return `${n} ${r(d.rd)}, ${r(d.rs1)}, ${r(d.rs2)}`;
  if (n.startsWith('csrr')) return `${n} ${r(d.rd)}, 0x${(d.imm & 0xfff).toString(16)}, ${r(d.rs1)}`;
  if (n === 'fence' || n === 'fence.i' || n === 'ecall' || n === 'ebreak' || n === 'mret') return n;
  return `.word 0x${(word >>> 0).toString(16).padStart(8, '0')}`;
}

// ---------- 编码辅助（汇编器用）----------
function encR(f7, rs2, rs1, f3, rd, op) {
  return (((f7 & 0x7f) << 25) | ((rs2 & 31) << 20) | ((rs1 & 31) << 15) | ((f3 & 7) << 12) | ((rd & 31) << 7) | (op & 0x7f)) >>> 0;
}
function encI(imm, rs1, f3, rd, op) {
  return (((imm & 0xfff) << 20) | ((rs1 & 31) << 15) | ((f3 & 7) << 12) | ((rd & 31) << 7) | (op & 0x7f)) >>> 0;
}
function encS(imm, rs2, rs1, f3, op) {
  const i = imm & 0xfff;
  return ((((i >> 5) & 0x7f) << 25) | ((rs2 & 31) << 20) | ((rs1 & 31) << 15) | ((f3 & 7) << 12) | ((i & 0x1f) << 7) | (op & 0x7f)) >>> 0;
}
function encB(imm, rs2, rs1, f3, op) {
  const i = imm & 0x1fff;
  return (((((i >> 12) & 1) << 31) | (((i >> 5) & 0x3f) << 25) | ((rs2 & 31) << 20) | ((rs1 & 31) << 15) |
    ((f3 & 7) << 12) | (((i >> 1) & 0xf) << 8) | (((i >> 11) & 1) << 7) | (op & 0x7f))) >>> 0;
}
function encU(imm, rd, op) {
  return (((imm & 0xfffff000) | ((rd & 31) << 7) | (op & 0x7f))) >>> 0;
}
function encJ(imm, rd, op) {
  const i = imm & 0x1fffff;
  return (((((i >> 20) & 1) << 31) | (((i >> 1) & 0x3ff) << 21) | (((i >> 11) & 1) << 20) |
    (((i >> 12) & 0xff) << 12) | ((rd & 31) << 7) | (op & 0x7f))) >>> 0;
}

module.exports = {
  OPC, TABLE, OPS, BUCKETS, ABI, decode, disasm,
  encR, encI, encS, encB, encU, encJ,
  bits, immI, immS, immB, immU, immJ, rdOf, rs1Of, rs2Of, funct3Of,
};
