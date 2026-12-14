'use strict';
// ISASpecManager «模型·业务·ISA 描述管理» + SpecLibrary «模型·基础设施·规范库»
// 草稿与版本分离：草稿可任意改，提交时校验冲突，通过才锁定为只读快照。
const crypto = require('crypto');
const { EmuError } = require('../core/errors');
const R = require('../core/rv32');

const OPCODE_FIELD = 0x7f;
const MAX_INSN = 4096;

function defaultInstructions() {
  return R.TABLE.map((t, i) => ({
    id: i + 1, name: t.name, fmt: t.fmt, mask: t.mask >>> 0, value: t.value >>> 0,
    desc: t.desc, ext: /^RV32M/.test(t.ext) || ['mul', 'mulh', 'mulhsu', 'mulhu', 'div', 'divu', 'rem', 'remu'].includes(t.name) ? 'RV32M' : 'RV32I',
    enabled: true,
  })).concat([
    { id: 9001, name: 'ecall', fmt: 'R', mask: 0xffffffff, value: 0x00000073, desc: '环境调用', ext: 'RV32I', enabled: true },
    { id: 9002, name: 'ebreak', fmt: 'R', mask: 0xffffffff, value: 0x00100073, desc: '断点陷入', ext: 'RV32I', enabled: true },
    { id: 9003, name: 'mret', fmt: 'R', mask: 0xffffffff, value: 0x30200073, desc: '从机器态返回', ext: 'RV32I', enabled: true },
  ]);
}

class SpecLibrary {
  constructor(db) {
    this.db = db;
    this.snaps = new Map();
    this.restore();
  }

  // 启动时从库里恢复已发布版本：库里只存元数据，指令体在规范文件中
  restore() {
    if (!this.db || !this.db.available) return;
    let rows = [];
    try { rows = this.db.listSpecVersions(); } catch (e) { return; }
    for (const r of rows.slice().sort((a, b) => a.version_no - b.version_no)) {
      const instructions = r.path ? this.db.readSpecFile(r.path) : null;
      if (!instructions) continue;
      this.snaps.set(r.id, {
        id: r.id, versionNo: r.version_no, checksum: r.checksum, status: r.status,
        project: r.project, instructions, createdAt: r.created_at, note: '',
      });
    }
  }

  commitSpec(snapshot) {
    const checksum = crypto.createHash('sha256')
      .update(JSON.stringify(snapshot.instructions.map((x) => [x.name, x.mask, x.value]))).digest('hex').slice(0, 16);
    // 用现有最大版本号 +1：删过中间版本后 snaps.size 会退，按 size 算会撞号
    const ver = (Array.from(this.snaps.values()).reduce((m, x) => Math.max(m, x.versionNo || 0), 0) + 1);
    // 传入的 id 若已被占用（删过中间版本后会重号），退回按版本号命名，避免覆盖旧版本
    const id = (snapshot.id && !this.snaps.has(snapshot.id)) ? snapshot.id : `spec-v${ver}`;
    const rec = {
      id, versionNo: ver, checksum, status: 'PUBLISHED',
      project: snapshot.project || 'isaEMU', instructions: snapshot.instructions,
      createdAt: new Date().toISOString(), note: snapshot.note || '',
    };
    this.snaps.set(rec.id, rec);
    if (this.db && this.db.available) {
      rec.path = this.db.saveSpecFile(rec.id, rec.instructions);
      this.db.putSpecVersion(rec);
    }
    return rec;
  }

  remove(id) {
    const s = this.snaps.get(id);
    if (!s) throw new EmuError('SPEC_MISSING', { component: 'SpecLibrary', field: 'specId', specId: id });
    this.snaps.delete(id);
    if (this.db && this.db.available) this.db.deleteSpecVersion(id, s.path);
    return { ok: true, specId: id, versionNo: s.versionNo };
  }

  readSnapshot(id) {
    const s = this.snaps.get(id);
    if (!s) throw new EmuError('SPEC_MISSING', { component: 'SpecLibrary', field: 'specId', specId: id });
    return s;
  }

  list() { return Array.from(this.snaps.values()).map((s) => ({ id: s.id, versionNo: s.versionNo, checksum: s.checksum, status: s.status, createdAt: s.createdAt, count: s.instructions.length })); }
}

class ISASpecManager {
  constructor(db, lib) {
    this.db = db;
    this.lib = lib || new SpecLibrary(db);
    this.drafts = new Map();   // specId -> {instructions, baseVersion, dirty}
    this.rev = 0;
  }

  openDraft(specId, baseVersion) {
    const id = specId || 'spec-draft';
    if (!this.drafts.has(id)) {
      let base = [];
      if (baseVersion) {
        const snaps = this.lib.list();
        const s = snaps.find((x) => x.versionNo === baseVersion);
        if (s) base = this.lib.readSnapshot(s.id).instructions.map((x) => Object.assign({}, x));
      } else {
        base = defaultInstructions();
      }
      this.drafts.set(id, { id, instructions: base, baseVersion: baseVersion || null, dirty: false });
    }
    const d = this.drafts.get(id);
    return { specId: d.id, baseVersion: d.baseVersion, instructions: d.instructions, count: d.instructions.length };
  }

  // 《软件设计规格说明书》3.5（三）01~10 行：位运算判冲突，不枚举编码空间
  checkEncoding(x) {
    const out = [];
    const opcode = (x.value >>> 0) & OPCODE_FIELD;
    const bucket = [];
    for (const y of (this.currentList || [])) {
      if (y.name === x.name) continue;
      if (((y.value >>> 0) & OPCODE_FIELD) === opcode) bucket.push(y);
    }
    for (const y of bucket) {
      const commonFixed = ((x.mask & y.mask) >>> 0);
      const contradiction = ((x.value ^ y.value) >>> 0);
      if ((commonFixed & contradiction) === 0) {
        out.push({
          kind: 'conflict', code: 3101,
          message: `与已登记条目 ${y.name} 的编码有交集`,
          both: [pick(x), pick(y)],
        });
      }
    }
    if (((x.mask & OPCODE_FIELD) >>> 0) !== OPCODE_FIELD) {
      out.push({ kind: 'rule', code: 3103, message: 'mask 必须覆盖主操作码字段（低 7 位）' });
    }
    if (((x.value & ~x.mask) >>> 0) !== 0) {
      out.push({ kind: 'rule', code: 3104, message: 'value 在 mask 之外还有置位，同一条编码会有多种写法' });
    }
    return out;
  }

  addInstruction(i) {
    const list = this.drafts.get(i.specId || 'spec-draft');
    if (!list) throw new EmuError('SPEC_MISSING', { component: 'ISASpecManager', field: 'specId' });
    if (list.locked) throw new EmuError('SPEC_LOCKED', { component: 'ISASpecManager', field: 'specId' });
    const insn = {
      // id 用「现有最大号 + 1」而不是长度 + 1：删过中间条目后，长度会退，按长度算会撞上在用 id 并把它覆盖掉
      id: i.id || (list.instructions.reduce((m, x) => Math.max(m, Number(x.id) || 0), 0) + 1),
      name: String(i.name || '').trim(),
      fmt: i.fmt || 'R',
      mask: Number(i.mask) >>> 0,
      value: Number(i.value) >>> 0,
      desc: i.desc || '',
      ext: i.ext || 'RV32I',
      enabled: i.enabled !== false,
    };
    const diags = [];
    if (!insn.name) diags.push({ kind: 'rule', code: 3102, message: '指令缺少助记符' });
    if (!Number.isFinite(insn.mask)) diags.push({ kind: 'rule', code: 3102, message: 'mask 不是合法的 32 位值' });
    // 同名不同条：写入时就拦下，不要等提交校验才报「助记符重复」
    const dup = list.instructions.find((x) => x.name === insn.name && x.id !== insn.id);
    if (dup) diags.push({ kind: 'rule', code: 3102, message: `助记符重复：${insn.name}（已有 #${dup.id}）`, insn: insn.name });
    this.currentList = list.instructions;
    const conflicts = diags.length ? diags : this.checkEncoding(insn);
    if (conflicts.length) {
      return { ok: false, code: conflicts[0].code || 3101, diagnostics: conflicts, instruction: insn, written: false };
    }
    if (list.instructions.length >= MAX_INSN) throw new EmuError('SPEC_MISSING', { component: 'ISASpecManager', field: 'count' });
    const exist = list.instructions.findIndex((x) => x.id === insn.id && insn.id);
    if (exist >= 0) list.instructions[exist] = insn; else list.instructions.push(insn);
    list.dirty = true;
    this.rev++;
    return { ok: true, instruction: insn, written: true, diagnostics: [], rev: this.rev };
  }

  removeInstruction(specId, id) {
    const list = this.drafts.get(specId || 'spec-draft');
    if (!list) throw new EmuError('SPEC_MISSING', { component: 'ISASpecManager', field: 'specId' });
    const i = list.instructions.findIndex((x) => x.id === id);
    if (i >= 0) list.instructions.splice(i, 1);
    return { ok: true, count: list.instructions.length };
  }

  submitSpec(specId) {
    const list = this.drafts.get(specId || 'spec-draft');
    if (!list) throw new EmuError('SPEC_MISSING', { component: 'ISASpecManager', field: 'specId' });
    this.currentList = list.instructions;
    const diags = [];
    const seen = new Map();
    for (const insn of list.instructions) {
      if (!insn.enabled) continue;
      if (seen.has(insn.name)) diags.push({ code: 3102, kind: 'rule', message: `助记符重复：${insn.name}`, insn: insn.name });
      seen.set(insn.name, true);
      for (const c of this.checkEncoding(insn)) {
        diags.push(Object.assign({ insn: insn.name }, c));
      }
    }
    // 必需项：RV32I 基础指令齐全
    for (const need of ['addi', 'lw', 'sw', 'beq', 'jal', 'jalr', 'ecall']) {
      if (!list.instructions.some((x) => x.name === need && x.enabled)) {
        diags.push({ code: 3102, kind: 'rule', message: `规范缺项：缺少 ${need}` });
      }
    }
    if (diags.length) {
      return { ok: false, code: diags[0].code, diagnostics: diags, count: list.instructions.length };
    }
    list.locked = true;
    list.dirty = false;
    return { ok: true, diagnostics: [], count: list.instructions.length };
  }

  commitSpec(specId, note) {
    const list = this.drafts.get(specId || 'spec-draft');
    if (!list) throw new EmuError('SPEC_MISSING', { component: 'ISASpecManager', field: 'specId' });
    if (!list.locked) {
      const r = this.submitSpec(specId);
      if (!r.ok) return r;
    }
    const rec = this.lib.commitSpec({ id: `spec-v${this.lib.snaps.size + 1}`, project: 'isaEMU', instructions: list.instructions, note });
    list.locked = true;
    this.rev++;
    return { ok: true, version: rec.versionNo, specId: rec.id, checksum: rec.checksum };
  }

  // 发布流水线：读快照 → 翻译 C 源码 → 宿主编译 → 自检 → 轨迹交叉校验
  build(snapshotId) {
    const snap = this.lib.readSnapshot(snapshotId);
    return {
      snapshotId, versionNo: snap.versionNo, checksum: snap.checksum,
      stages: ['translate', 'compile', 'selftest', 'crosscheck'],
    };
  }

  translate(snapshot) {
    const lines = [];
    lines.push('// 由 isaEMU ISATranslator 生成，勿手工修改');
    lines.push(`// snapshot=${snapshot.id} checksum=${snapshot.checksum} version=${snapshot.versionNo}`);
    lines.push('#include <stdint.h>');
    lines.push('#include "isa_ops.h"');
    lines.push('int emu_step(uint32_t insn, uint32_t pc) {');
    lines.push('  switch (insn) {');
    for (const i of snapshot.instructions) {
      if (!i.enabled) continue;
      lines.push(`    case 0x${(i.value >>> 0).toString(16).padStart(8, '0')}: /* ${i.name} mask=0x${(i.mask >>> 0).toString(16)} */`);
      lines.push(`      return emu_${i.name.replace(/\./g, '_')}(insn, pc);`);
    }
    lines.push('    default: return -1;');
    lines.push('  }');
    lines.push('}');
    return lines.join('\n');
  }

  // 与 translate 配套的头文件：只有声明，所以生成的 .c 能单独 -c 成目标文件
  emitOpsHeader(snapshot) {
    const lines = [];
    lines.push('// 由 isaEMU ISATranslator 生成，勿手工修改');
    lines.push(`// snapshot=${snapshot.id} checksum=${snapshot.checksum} version=${snapshot.versionNo}`);
    lines.push('#ifndef ISAEMU_OPS_H');
    lines.push('#define ISAEMU_OPS_H');
    lines.push('#include <stdint.h>');
    for (const i of snapshot.instructions) {
      if (!i.enabled) continue;
      lines.push(`int emu_${i.name.replace(/\./g, '_')}(uint32_t insn, uint32_t pc); /* 0x${(i.value >>> 0).toString(16).padStart(8, '0')} */`);
    }
    lines.push('#endif');
    return lines.join('\n');
  }

  // 机器可读的指令表：下游工具按 mask/value 判冲突，不必再解析 C
  emitTableJson(snapshot) {
    return JSON.stringify({
      id: snapshot.id, versionNo: snapshot.versionNo, checksum: snapshot.checksum,
      createdAt: snapshot.createdAt, count: snapshot.instructions.filter((i) => i.enabled).length,
      instructions: snapshot.instructions.filter((i) => i.enabled).map((i) => ({
        name: i.name, fmt: i.fmt, mask: i.mask >>> 0, value: i.value >>> 0, desc: i.desc || '',
        opcode: ((i.value >>> 0) & 0x7f),
      })),
    }, null, 1);
  }
}

const pick = (x) => ({ name: x.name, mask: (x.mask >>> 0), value: (x.value >>> 0), fmt: x.fmt });

module.exports = { ISASpecManager, SpecLibrary, defaultInstructions };
