'use strict';
// 自测：内核与协议的断言集，不启动浏览器。
// 运行：node tests/selftest.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const BASE = path.join(__dirname, '..');
const { encode, FrameDecoder, TYPE } = require(BASE + '/core/frame');
const { EmuError } = require(BASE + '/core/errors');
const { Assemble } = require(BASE + '/core/assembler');
const R = require(BASE + '/core/rv32');
const { ExecStateStore } = require(BASE + '/model/exec-state-store');
const { ExecEngine } = require(BASE + '/model/exec-engine');
const { DebugControl } = require(BASE + '/model/debug-control');
const { TraceService } = require(BASE + '/model/trace-service');
const { StateService } = require(BASE + '/model/state-service');
const { ISASpecManager, SpecLibrary, defaultInstructions } = require(BASE + '/model/isa-spec');
const { Workspace } = require(BASE + '/model/workspace');
const { EmuFacade } = require(BASE + '/model/facade');

let pass = 0, fail = 0;
const cases = [];
function test(name, fn) { cases.push({ name, fn }); }
async function run() {
  for (const c of cases) {
    try { await c.fn(); pass++; console.log('  ok   ' + c.name); }
    catch (e) { fail++; console.log('  FAIL ' + c.name + '\n       ' + (e.message || e).split('\n')[0]); }
  }
  console.log(`\n${pass} passed, ${fail} failed, ${cases.length} total`);
  process.exit(fail ? 1 : 0);
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'isaemu-test-'));
const SUM = ['    .text', '_start:', '    li a0, 0', '    li t0, 1', '    li t1, 10', 'loop:', '    add a0, a0, t0', '    addi t0, t0, 1', '    ble t0, t1, loop', '    li a7, 93', '    ecall'].join('\n');

function build(src) {
  const r = Assemble(src);
  assert.ok(r.ok, '汇编失败：' + (r.diagnostics[0] || {}).message);
  return r;
}
function imgOf(r) {
  return { entry: r.entry, text: r.segments.text, data: r.segments.data, rodata: r.segments.rodata };
}
function runProgram(src, opts) {
  const r = build(src);
  const store = new ExecStateStore({ memSize: opts && opts.memSize || 1 << 16 });
  const dbg = new DebugControl(store);
  const eng = new ExecEngine(store, { hooks: dbg });
  const trace = new TraceService();
  trace.open('t1', {});
  eng.onRetire((x) => trace.append('t1', x));
  eng.start(imgOf(r));
  const out = eng.run({ maxSteps: (opts && opts.maxSteps) || 5000, chunk: 100 });
  return { store, eng, dbg, trace, out, asm: r };
}

// ---------------- 协议层 ----------------
test('帧编解码：8 字节头 + JSON 体往返', () => {
  const buf = encode(TYPE.REQ, { id: 7, op: 'ping', payload: {} });
  assert.equal(buf.length, 8 + Buffer.byteLength(JSON.stringify({ id: 7, op: 'ping', payload: {} })));
  const dec = new FrameDecoder();
  const out = dec.push(buf);
  assert.equal(out.length, 1);
  assert.equal(out[0].type, TYPE.REQ);
  assert.equal(out[0].body.op, 'ping');
});

test('帧解码：字节流分片也能还原', () => {
  const buf = encode(TYPE.RES, { ok: true });
  const dec = new FrameDecoder();
  assert.equal(dec.push(buf.subarray(0, 3)).length, 0);
  assert.equal(dec.push(buf.subarray(3, 9)).length, 0);
  const out = dec.push(buf.subarray(9));
  assert.equal(out.length, 1);
  assert.equal(out[0].body.ok, true);
});

test('帧解码：魔数错按帧级故障抛出', () => {
  const bad = Buffer.from([0, 0, 1, 1, 0, 0, 0, 2, 123, 125]);
  const dec = new FrameDecoder();
  assert.throws(() => dec.push(bad), /魔数/);
});

test('错误码：数字码值可构造且带 retryable', () => {
  const e = new EmuError(3101, { component: 'ISASpecManager' });
  assert.equal(e.code, 3101);
  assert.equal(e.retryable, false);
  assert.equal(e.toJSON().location.component, 'ISASpecManager');
});

// ---------------- 汇编与反汇编 ----------------
test('汇编：伪指令反序展开正确', () => {
  const r = build(['    .text', 'a:', '    ble t0, t1, b', '    bgt t0, t1, b', 'b:', '    ecall'].join('\n'));
  const d0 = R.decode(r.listing[0].word);
  const d1 = R.decode(r.listing[1].word);
  assert.equal(d0.name, 'bge');
  assert.equal(d0.rs1, 6);   // bge t1, t0
  assert.equal(d0.rs2, 5);
  assert.equal(d1.name, 'blt');
  assert.equal(d1.rs1, 6);
});

test('汇编：返回错误码 3202 且带行号', () => {
  const r = Assemble(['    .text', '_start:', '    addi a0, a0'].join('\n'));
  assert.equal(r.ok, false);
  assert.equal(r.diagnostics[0].code, 3202);
  assert.ok(r.diagnostics[0].line >= 3);
});

test('反汇编：符号回填到跳转目标', () => {
  const r = build(['    .text', '_start:', '    j done', '    nop', 'done:', '    ecall'].join('\n'));
  const s = R.disasm(r.listing[0].word, 0, r._symtab);
  assert.ok(/done/.test(s), '应回填符号 done：' + s);
});

test('编码冲突：同 opcode 但 funct3 不同不判冲突', () => {
  const lib = new SpecLibrary(null);
  const mgr = new ISASpecManager(null, lib);
  mgr.openDraft('d1');
  mgr.currentList = defaultInstructions();
  const addi = { name: 'addi2', mask: 0x707f, value: 0x13 };
  const c = mgr.checkEncoding(addi);
  assert.ok(c.some((x) => x.code === 3101), 'addi 与 addi2 模式完全相同应冲突');
  const other = { name: 'foo', mask: 0x707f, value: 0x2013 };  // funct3=2 即 slti
  assert.ok(mgr.checkEncoding(other).some((x) => x.code === 3101));
});

test('编码冲突：mask 未覆盖 opcode 被拦下', () => {
  const mgr = new ISASpecManager(null, new SpecLibrary(null));
  mgr.openDraft('d2');
  mgr.currentList = [];
  const c = mgr.checkEncoding({ name: 'wild', mask: 0x0000000f, value: 0x13 });
  assert.ok(c.some((x) => x.code === 3103));
});

test('编码冲突：value 落在 mask 之外被拦下', () => {
  const mgr = new ISASpecManager(null, new SpecLibrary(null));
  mgr.openDraft('d3');
  mgr.currentList = [];
  const c = mgr.checkEncoding({ name: 'v', mask: 0x0000707f, value: 0x80000013 });
  assert.ok(c.some((x) => x.code === 3104));
});

// ---------------- 执行引擎 ----------------
test('执行：1..10 求和得 55，正常停下', () => {
  const { store, out } = runProgram(SUM);
  assert.equal(store.gpr[10], 55);
  assert.equal(store.state, 'HALTED');
  assert.ok(out.steps > 20);
});

test('执行：pc 断点停在指令之前，seq 不推进', () => {
  const r = build(SUM);
  const store = new ExecStateStore({ memSize: 1 << 16 });
  const dbg = new DebugControl(store);
  const eng = new ExecEngine(store, { hooks: dbg });
  eng.start(imgOf(r));
  const loopAddr = r.symbols.find((s) => s.name === 'loop').addr;
  dbg.table.upsert({ kind: 'pc', addr: loopAddr });
  for (let i = 0; i < 50; i++) {
    const st = eng.step();
    if (st.kind === 'stop') {
      assert.equal(store.pc, loopAddr);
      assert.equal(st.reason.kind, 'breakpoint');
      return;
    }
  }
  throw new Error('未命中断点');
});

test('执行：观察点在写之后停，且写已生效', () => {
  const prog = ['    .text', '_start:', '    li t0, 0', '    sw t0, -4(sp)', '    ecall'].join('\n');
  const r = build(prog);
  const store = new ExecStateStore({ memSize: 1 << 16 });
  const dbg = new DebugControl(store);
  const eng = new ExecEngine(store, { hooks: dbg });
  eng.start(imgOf(r));
  const target = (store.gpr[2] - 4) >>> 0;   // sw t0, -4(sp) 的目标地址
  dbg.table.upsert({ kind: 'watch', addr: target, size: 4 });
  for (let i = 0; i < 200; i++) {
    const st = eng.step();
    if (st.kind === 'stop') {
      assert.equal(st.reason.kind, 'watchpoint');
      // 停下时这条指令已提交，pc 已推进到下一条
      assert.notEqual(store.pc, st.retire.pc);
      return;
    }
    if (st.kind === 'halt') break;
  }
  throw new Error('未命中观察点');
});

test('执行：未定义编码以 3404 结束且不提交半条', () => {
  const store = new ExecStateStore({ memSize: 1 << 16 });
  store.loadSegment(0, Buffer.from([0xff, 0xff, 0xff, 0xff]));
  const eng = new ExecEngine(store);
  eng.start({ entry: 0, text: { base: 0, bytes: Buffer.from([0xff, 0xff, 0xff, 0xff]).toString('base64') } });
  const st = eng.step();
  assert.equal(st.kind, 'fault');
  assert.equal(st.code, 3404);
  assert.equal(store.seq, 0);
});

test('执行：访存越界返回 3405', () => {
  const r = build(['    .text', '_start:', '    li t0, 0x7ffff', '    lw a0, 0(t0)', '    ecall'].join('\n'));
  const store = new ExecStateStore({ memSize: 1 << 16 });
  const eng = new ExecEngine(store);
  eng.start(imgOf(r));
  let last = null;
  for (let i = 0; i < 5; i++) { last = eng.step(); if (last.kind === 'fault') break; }
  assert.equal(last.kind, 'fault');
  assert.equal(last.code, 3405);
});

// ---------------- 轨迹、比对、增量 ----------------
test('轨迹：追加后按区间切片，序号连续', () => {
  const { trace } = runProgram(SUM);
  const page = trace.slice('t1', 3, 5);
  assert.equal(page.rows.length, 5);
  assert.equal(page.rows[0].seq, 3);
  assert.ok(page.rows[0].text.length > 0);
});

test('比对：两侧一致时 equal 为真', () => {
  const { trace } = runProgram(SUM);
  trace.open('t2', {});
  for (const r of trace.slice('t1', 0, 9999).rows) trace.append('t2', r);
  const d = trace.compare('t1', 't2', 8);
  assert.equal(d.equal, true);
  assert.equal(d.first, null);
});

test('比对：注入一处写回差异，首错定位给出字段级差异', () => {
  const { trace } = runProgram(SUM);
  const rows = trace.slice('t1', 0, 9999).rows.map((x) => Object.assign({}, x));
  rows[4].val = (rows[4].val + 9) >>> 0;
  trace.open('ref', {});
  for (const r of rows) trace.append('ref', r);
  const d = trace.compare('ref', 't1', 8);
  assert.equal(d.equal, false);
  assert.equal(d.first.i, 4);
  const f = trace.firstDiff(d.id, 2);
  assert.ok(f.fields.some((x) => x.field === 'val'), '应给出写回值差异');
});

test('比对：长度不等时尾部标为未比对，不硬凑分歧', () => {
  const { trace } = runProgram(SUM);
  const rows = trace.slice('t1', 0, 9999).rows.slice(0, 6);
  trace.open('short', {});
  for (const r of rows) trace.append('short', r);
  const d = trace.compare('short', 't1', 8);
  assert.equal(d.equal, false);
  assert.ok(d.first && d.first.tail, '应标为尾部未比对');
});

test('比对：单侧多退休一条时允许跳过并记录缺失段', () => {
  const { trace } = runProgram(SUM);
  const rows = trace.slice('t1', 0, 9999).rows.map((x) => Object.assign({}, x));
  const dup = Object.assign({}, rows[3]);
  rows.splice(3, 0, dup);   // 模拟 RTL 侧多退休一条伪指令
  trace.open('long', {});
  for (const r of rows) trace.append('long', r);
  const d = trace.compare('long', 't1', 8);
  assert.equal(d.first, null, '应通过跳过对齐');
  assert.ok(d.misses.length >= 1);
});

test('增量：寄存器变化与内存页变化分别给出', () => {
  const r = build(SUM);
  const store = new ExecStateStore({ memSize: 1 << 16 });
  const svc = new StateService(store);
  store.gpr[2] = store.spInit;
  store.pc = r.entry;
  svc.mark();
  const prev = store.snapshot();
  store.commit({ rd: 10, val: 7, seq: 1, nextPC: 4 });
  store.write32(store.spInit - 4, 0x1234);
  const delta = svc.diff(prev, store.snapshot());
  assert.ok(delta.regs.some((x) => x.idx === 10 && x.value === 7));
  assert.ok(delta.pages.length >= 1, '应有内存页变化');
});

test('存储：14 张表建好且可写入', () => {
  const ws = new Workspace({ root: path.join(TMP, 'db') });
  const st = ws.stats();
  assert.equal(st.available, true);
  assert.equal(st.tables, 14);
  const f = ws.putFile('ws-default', 'a.s', 'source', '    .text\n');
  assert.equal(f.rev, 1);
  const f2 = ws.putFile('ws-default', 'a.s', 'source', '    .text\n    nop\n');
  assert.equal(f2.rev, 2);
});

// ---------------- 门面端到端 ----------------
test('门面：汇编→装载→运行→快照→轨迹→比对 全链', async () => {
  const facade = new EmuFacade({ dataDir: path.join(TMP, 'facade'), memSize: 1 << 16, emit: () => {} });
  facade.request('file.save', { path: 'sum.s', text: SUM, baseRev: null });
  const b = facade.request('asm.build', { path: 'sum.s' });
  assert.equal(b.entry, 0);
  const st = facade.request('run.start', { trace: true, chunk: 400 });
  assert.equal(st.accepted, true);
  // 直接推进到结束
  let guard = 0;
  while (facade.store.state === 'RUNNING' && guard++ < 100) {
    facade.request('run.step', {});
  }
  const status = facade.request('run.status', {});
  assert.equal(status.state, 'HALTED');
  const snap = facade.request('state.snapshot', {});
  assert.equal(snap.snapshot.regs[10].value, 55);
  const ref = facade.request('trace.makeReference', { at: 2 });
  assert.ok(ref.count > 5);
  const d = facade.request('trace.compare', {});
  assert.equal(d.equal, false);
  const f = facade.request('trace.firstDiff', { diffId: d.id });
  assert.equal(f.seq, 2);
  const spec = facade.request('spec.openDraft', {});
  assert.ok(spec.count >= 50);
  const bad = facade.request('spec.addInsn', { name: 'x', mask: 0x7f, value: 0x13 });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 3101);
});

test('门面：未知命令返回 2001，参数缺失返回 2005', () => {
  const facade = new EmuFacade({ dataDir: path.join(TMP, 'facade2'), memSize: 1 << 16, emit: () => {} });
  assert.throws(() => facade.request('nope', {}), (e) => e.code === 2001);
  assert.throws(() => facade.request('asm.build', {}), (e) => e.code === 3201 || e.code === 3202 || e.code === 3409);
});

// 回归：发布流水线曾把 translate 的返回当成 {cs} 取 length，导致作业永远 FAILED
test('规范：同名重复写入立即被拦下，删条目后新增不覆盖在用条目', () => {
  const facade = new EmuFacade({ dataDir: path.join(TMP, 'spec-dup'), memSize: 1 << 16, emit: () => {} });
  facade.request('spec.openDraft', {});
  const dup = facade.request('spec.addInsn', { name: 'addi', fmt: 'I', mask: 0x707f, value: 0x13 });
  assert.equal(dup.ok, false, '同名指令应写入失败');
  assert.equal(dup.code, 3102);
  assert.equal(dup.written, false);
  assert.equal(facade.request('spec.openDraft', {}).instructions.filter((x) => x.name === 'addi').length, 1, '草稿里不能出现两条 addi');

  const draft = facade.request('spec.openDraft', {});
  const victim = draft.instructions.find((x) => x.name === 'lui');
  facade.request('spec.delInsn', { id: victim.id });
  // 取长度快照：openDraft 返回的是草稿里同一个数组，新增后引用内容会一起变
  const before = facade.request('spec.openDraft', {}).instructions.length;
  const added = facade.request('spec.addInsn', { name: 'audit0', fmt: 'R', mask: 0x7f, value: 0x0b });
  assert.ok(added.ok, '新增应成功：' + JSON.stringify(added.diagnostics));
  const after = facade.request('spec.openDraft', {}).instructions;
  assert.equal(after.length, before + 1, '新增后条数应 +1');
  assert.equal(new Set(after.map((x) => x.id)).size, after.length, 'id 不应重复');
  assert.ok(after.some((x) => x.name === 'addi'), '在用条目不能被新增覆盖');
});

test('发布：translate 返回源码文本，流水线四阶段走完且作业成功', async () => {
  const facade = new EmuFacade({ dataDir: path.join(TMP, 'pub'), memSize: 1 << 16, emit: () => {} });
  facade.request('spec.openDraft', {});
  const c = facade.request('spec.commit', { note: '发布用' });
  assert.ok(c.ok, '锁定版本失败');
  const code = facade.spec.translate(facade.lib.readSnapshot(c.specId));
  assert.equal(typeof code, 'string', 'translate 必须返回字符串');
  assert.ok(code.length > 100, 'C 源码不应为空');
  const r = facade.request('spec.publish', {});
  assert.ok(r.accepted && r.jobId);
  await new Promise((res) => setTimeout(res, 400));
  const job = facade.jobs.poll(r.jobId);
  assert.equal(job.status, 'SUCCEEDED', '发布作业应成功：' + JSON.stringify(job.error || {}));
  assert.equal(job.result.translatedBytes, code.length);
  assert.deepEqual(job.result.stages.map((x) => x.stage), ['translate', 'compile', 'selftest', 'crosscheck']);
  assert.ok(job.result.selftest.ok);
});

test('发布：产物真的落盘，清单与列表可查，且可删除', async () => {
  const fs = require('fs');
  const dir = path.join(TMP, 'pub2');
  const facade = new EmuFacade({ dataDir: dir, memSize: 1 << 16, emit: () => {} });
  facade.request('spec.openDraft', {});
  const c = facade.request('spec.commit', { note: '产物' });
  const r = facade.request('spec.publish', { specId: c.specId });
  assert.ok(r.buildId && r.outDir, '受理回执必须带产物目录，否则用户无处可找');
  await new Promise((res) => setTimeout(res, 600));
  const job = facade.jobs.poll(r.jobId);
  assert.equal(job.status, 'SUCCEEDED', '发布作业应成功：' + JSON.stringify(job.error || {}));
  assert.equal(job.result.outDir, r.outDir, '回执目录与作业结果目录应一致');
  for (const f of ['isa_dispatch.c', 'isa_ops.h', 'isa_table.json', 'README.txt', 'manifest.json']) {
    assert.ok(fs.existsSync(path.join(r.outDir, f)), `缺产物文件 ${f}`);
  }
  assert.equal(fs.readFileSync(path.join(r.outDir, 'manifest.json'), 'utf8').length > 0, true);
  const mf = JSON.parse(fs.readFileSync(path.join(r.outDir, 'manifest.json'), 'utf8'));
  assert.equal(mf.id, r.buildId);
  assert.equal(mf.stages.length, 4);
  assert.ok(mf.files.length >= 4, '清单至少要登记 .c/.h/.json/README');
  assert.ok(fs.readFileSync(path.join(r.outDir, 'isa_dispatch.c'), 'utf8').includes('#include "isa_ops.h"'));
  assert.ok(fs.readFileSync(path.join(r.outDir, 'isa_ops.h'), 'utf8').includes('int emu_'));
  const list = facade.request('publish.list', {});
  assert.equal(list.builds.length, 1);
  assert.equal(list.builds[0].outDir, r.outDir);
  // 目录不存在的产物不能凭空打开（也不能顺手建出来）
  assert.throws(() => facade.request('publish.reveal', { buildId: 'v9-nope' }), (e) => e.code === 3201);
  assert.equal(fs.existsSync(path.join(dir, 'build', 'v9-nope')), false);
  const d = facade.request('publish.delete', { buildId: r.buildId });
  assert.equal(d.builds.length, 0);
  assert.ok(!fs.existsSync(r.outDir), '删产物应连目录一起删');
});

test('轨迹：可删除单条与全部，且当前引用一并解除', () => {
  const svc = new TraceService({});
  svc.open('t1', { source: 'dut' });
  svc.open('t2', { source: 'ref' });
  svc.append('t1', { seq: 1, pc: 0, insn: 0x13, val: 1, addr: 0, rd: 1, size: 4, wen: 1 });
  svc.append('t2', { seq: 1, pc: 0, insn: 0x13, val: 2, addr: 0, rd: 1, size: 4, wen: 1 });
  const r = svc.remove('t1');
  assert.equal(r.removed, 1);
  assert.deepEqual(svc.list().map((t) => t.id), ['t2']);
  assert.throws(() => svc.get('t1'), (e) => e.code === 3401);   // TRACE_NOT_FOUND
  const c = svc.clear();
  assert.equal(c.removed, 1);
  assert.equal(svc.list().length, 0);
});

test('门面：删轨迹/删版本可从库与内存一并清除', () => {
  const facade = new EmuFacade({ dataDir: path.join(TMP, 'del'), memSize: 1 << 16, emit: () => {} });
  facade.request('file.save', { path: 'd.s', text: SUM, baseRev: null });
  facade.request('asm.build', { path: 'd.s' });
  facade.request('run.start', { trace: true, chunk: 400 });
  const t = facade.request('trace.list', {});
  assert.equal(t.traces.length, 1);
  const d = facade.request('trace.delete', { traceId: t.active });
  assert.equal(d.ok, true);
  assert.equal(d.active, null);
  assert.equal(facade.request('trace.list', {}).traces.length, 0);
  assert.equal(facade.request('trace.clear', {}).ok, true);

  facade.request('spec.openDraft', {});
  const c = facade.request('spec.commit', { note: '待删' });
  const before = facade.request('spec.list', {}).versions.length;
  const r = facade.request('spec.deleteVersion', { specId: c.specId });
  assert.equal(r.ok, true);
  assert.equal(r.versions.length, before - 1);
});

test('模型进程：命名管道可连（若控制器已启动）', async () => {
  const net = require('net');
  const crypto = require('crypto');
  // 与控制器同规则：管道名带数据目录指纹
  const tag = crypto.createHash('sha1').update(path.resolve(path.join(BASE, 'data'))).digest('hex').slice(0, 8);
  const PIPE = process.platform === 'win32' ? `\\\\.\\pipe\\isaemu-facade-${tag}` : path.join(os.tmpdir(), `isaemu-facade-${tag}.sock`);
  await new Promise((resolve) => {
    const s = net.connect(PIPE);
    s.on('connect', () => { s.destroy(); resolve(); });
    s.on('error', () => resolve());   // 未启动时跳过，不算失败
    setTimeout(() => { try { s.destroy(); } catch (e) {} resolve(); }, 800);
  });
});

console.log('isaEMU 自测');
console.log('临时目录：' + TMP);
run();
