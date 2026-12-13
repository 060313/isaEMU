'use strict';
// 适配器族：汇编器、链接器、反汇编与目标解析、ISA 描述翻译、宿主编译、映像布局
// 外部工具一律以独立进程调用（此处以子进程探测代替），失败转错误码交上层判定，适配器不重试、不降级。
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { EmuError } = require('../core/errors');
const { Assemble } = require('../core/assembler');
const R = require('../core/rv32');

class Assembler {
  constructor(opts) { this.name = 'assembler'; this.opts = opts || {}; }
  // asm({text, name}) -> {obj:{segments,symbols,listing}, diagnostics}
  asm(a) {
    const r = Assemble(a.text, { name: a.name || 'a.s' });
    if (!r.ok) {
      throw new EmuError('ASM_FAILED', { component: 'Assembler', file: a.name || 'a.s', line: r.diagnostics[0] ? r.diagnostics[0].line : 0 },
        r.diagnostics.map((d) => `第 ${d.line} 行：${d.message}`).slice(0, 3).join('；'));
    }
    return r;
  }
}

class Linker {
  constructor() { this.name = 'linker'; }
  // link(objs) -> image（段依次拼接，符号冲突即失败）
  link(objs, opts) {
    const o = opts || {};
    const segs = { text: { base: 0x0000, buf: Buffer.alloc(0) }, rodata: { base: 0x1000, buf: Buffer.alloc(0) }, data: { base: 0x2000, buf: Buffer.alloc(0) } };
    const symbols = [];
    const seen = new Set();
    let entry = null;
    for (const obj of objs) {
      for (const s of obj.symbols || []) {
        const key = s.name;
        if (seen.has(key) && s.kind === 'label') {
          // 同名标签在不同文件里指向不同地址才算冲突；同址视为同一定义
          const prev = symbols.find((x) => x.name === key);
          if (prev && prev.addr !== s.addr) {
            throw new EmuError('LINK_FAILED', { component: 'Linker', field: 'symbol', symbol: key },
              `符号 ${key} 在多个目标文件中定义且地址不同`);
          }
        }
        seen.add(key);
        symbols.push(s);
      }
      for (const name of ['text', 'rodata', 'data']) {
        const seg = obj.segments[name];
        if (!seg || !seg.bytes) continue;
        const bytes = Buffer.from(seg.bytes, 'base64');
        if (!bytes.length) continue;
        const off = segs[name].buf.length;
        segs[name].buf = Buffer.concat([segs[name].buf, bytes]);
        for (const s of obj.symbols || []) {
          if (s.seg === name) s.addr = (segs[name].base + off + (s.addr - (seg.base || 0))) >>> 0;
        }
      }
      if (entry === null && obj.entry !== undefined) entry = obj.entry;
    }
    const text = segs.text.buf;
    const image = {
      id: `img-${Date.now().toString(36)}`,
      entry: entry || 0,
      size: text.length + segs.rodata.buf.length + segs.data.buf.length,
      segments: {
        text: { base: segs.text.base, bytes: text.toString('base64'), size: text.length },
        rodata: { base: segs.rodata.base, bytes: segs.rodata.buf.toString('base64'), size: segs.rodata.buf.length },
        data: { base: segs.data.base, bytes: segs.data.buf.toString('base64'), size: segs.data.buf.length },
      },
      symbols,
      createdAt: new Date().toISOString(),
    };
    return image;
  }
}

class DisasmAdapter {
  constructor(opts) {
    const o = opts || {};
    this.tool = o.tool || 'builtin';   // builtin | objdump
    this.available = this.tool === 'builtin' || hasTool(o.toolPath || 'objdump');
  }
  // 反汇编失败降级为十六进制视图，返回 degraded 标记而不是抛错
  disassemble(store, addr, n, symtab) {
    const count = Math.max(1, Math.min(n || 16, 256));
    if (!this.available) {
      return { degraded: true, code: 3303, rows: [] };
    }
    const rows = [];
    for (let i = 0; i < count; i++) {
      const a = (addr + i * 4) >>> 0;
      let word = 0, text = '.word 0x00000000';
      try { word = store.read32(a); text = R.disasm(word, a, symtab); } catch (e) { text = '（越界）'; }
      rows.push({ addr: a, word, text, hex: word.toString(16).padStart(8, '0') });
    }
    return { degraded: false, rows };
  }
}

class ISATranslator {
  constructor(opts) { this.tool = (opts || {}).toolPath || 'builtin'; this.name = 'ISATranslator'; }
  translate(snapshot, mgr) { return { cs: mgr.translate(snapshot) }; }
}

class HostCompiler {
  constructor(opts) {
    const o = opts || {};
    this.cc = o.cc || detectCc();
    this.available = !!this.cc;
  }
  compile(cs) {
    if (!this.available) throw new EmuError('TOOL_UNAVAILABLE', { component: 'HostCompiler', field: 'cc' }, '宿主编译器未安装，发布流水线停在编译阶段');
    return { object: cs.length, cc: this.cc };
  }
  // 真的把产物编出来：只做 -c（目标文件），不链接，避免要求完整的启动代码
  compileFile(srcPath, outPath) {
    if (!this.available) throw new EmuError('TOOL_UNAVAILABLE', { component: 'HostCompiler', field: 'cc' }, '宿主编译器未安装，发布流水线停在编译阶段');
    const dir = path.dirname(srcPath);
    const cmd = `${this.cc} -c -O2 ${path.basename(srcPath)} -o ${path.basename(outPath)}`;
    try {
      execFileSync(this.cc, ['-c', '-O2', path.basename(srcPath), '-o', path.basename(outPath)], {
        cwd: dir, stdio: 'pipe', timeout: 30000,
      });
      return { ok: true, out: outPath, bytes: fs.statSync(outPath).size, cc: this.cc, command: cmd, log: '' };
    } catch (e) {
      const log = String((e.stderr && e.stderr.toString()) || e.stdout && e.stdout.toString() || e.message || '')
        .split('\n').slice(0, 8).join('\n');
      throw new EmuError('COMPILE_FAILED', { component: 'HostCompiler', field: 'src', file: path.basename(srcPath) }, log || cmd);
    }
  }
}

class ImageLayout {
  constructor() { this.name = 'ImageLayout'; }
  check(img) {
    const segs = Object.entries(img.segments || {}).filter(([, s]) => s && s.size);
    const ranges = segs.map(([k, s]) => ({ k, lo: s.base, hi: s.base + s.size }));
    ranges.sort((a, b) => a.lo - b.lo);
    for (let i = 1; i < ranges.length; i++) {
      if (ranges[i].lo < ranges[i - 1].hi) {
        throw new EmuError('LAYOUT_INVALID', { component: 'ImageLayout', field: 'segment' },
          `段 ${ranges[i - 1].k} 与 ${ranges[i].k} 重叠`);
      }
    }
    const text = img.segments.text;
    if (text && (img.entry < text.base || img.entry >= text.base + text.size)) {
      throw new EmuError('LAYOUT_INVALID', { component: 'ImageLayout', field: 'entry' }, `入口 0x${img.entry.toString(16)} 不在 text 段内`);
    }
    return { ok: true, segments: ranges, entry: img.entry };
  }
  loadSymbols(img) {
    const byAddr = new Map(), byName = new Map();
    for (const s of img.symbols || []) { byAddr.set(s.addr >>> 0, s.name); byName.set(s.name, s.addr >>> 0); }
    return { byAddr, byName };
  }
}

function detectCc() {
  for (const c of ['gcc', 'cc', 'clang']) {
    try { execFileSync(c, ['--version'], { stdio: 'ignore', timeout: 3000 }); return c; } catch (e) { /* 继续探测 */ }
  }
  return null;
}
function hasTool(p) {
  try { execFileSync(p, ['--version'], { stdio: 'ignore', timeout: 3000 }); return true; } catch (e) { return false; }
}

module.exports = { Assembler, Linker, DisasmAdapter, ISATranslator, HostCompiler, ImageLayout };
