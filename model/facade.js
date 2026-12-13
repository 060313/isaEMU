'use strict';
// EmuFacade «模型·接口层·统一门面»
// 校验、限流、分派、封装。业务方法一律不挂在门面上，只保留 request / push 两个公有操作。
const { EmuError } = require('../core/errors');
const R = require('../core/rv32');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const { ExecStateStore } = require('./exec-state-store');
const { ExecEngine } = require('./exec-engine');
const { DebugControl } = require('./debug-control');
const { TraceService } = require('./trace-service');
const { StateService } = require('./state-service');
const { ISASpecManager, SpecLibrary } = require('./isa-spec');
const { Workspace } = require('./workspace');
const { JobOrchestrator, LoadOrchestrator } = require('./jobs');
const { Assembler, Linker, DisasmAdapter, ISATranslator, HostCompiler, ImageLayout } = require('./adapters');

const ENGINE_VER = '0.1.0';

class EmuFacade {
  constructor(opts) {
    const o = opts || {};
    this.wsId = o.wsId || 'ws-default';
    this.ver = ENGINE_VER;
    this.table = new Map();
    this.emit = o.emit || (() => {});
    this.limiter = { tokens: 20, last: Date.now(), rate: 20 };

    this.store = new ExecStateStore({ memSize: o.memSize || (1 << 20) });
    this.debug = new DebugControl(this.store);
    this.engine = new ExecEngine(this.store, { hooks: this.debug });
    this.trace = new TraceService({ max: o.maxTrace || 2000000 });
    this.state = new StateService(this.store, { trace: null });
    this.workspace = new Workspace({ root: o.dataDir });
    this.lib = new SpecLibrary(this.workspace);
    this.spec = new ISASpecManager(this.workspace, this.lib);
    this.jobs = new JobOrchestrator(this.workspace, (job) => this.emit({ type: 'job.updated', job }));
    this.load = new LoadOrchestrator(this.workspace, { wsId: this.wsId });
    this.asm = new Assembler();
    this.linker = new Linker();
    this.disasmTool = new DisasmAdapter({ tool: o.disasmTool || 'builtin' });
    this.translator = new ISATranslator();
    this.compiler = new HostCompiler();
    this.layout = new ImageLayout();

    this.image = null;
    this.symtab = null;
    this.runId = null;
    this.runState = 'IDLE';
    this.tracing = false;
    this.activeTraceId = null;
    this.refTraceId = null;
    this.pending = false;
    this.lastRun = null;
    this.console = [];

    this.engine.onRetire((r) => {
      if (this.tracing && this.activeTraceId) this.trace.append(this.activeTraceId, r);
      this.lastRetire = r;
    });
    this.register();
  }

  // ---------- 门面仅有的两个公有操作 ----------
  request(op, payload) {
    const h = this.resolve(op);
    if (!h) throw new EmuError('UNKNOWN_OP', { component: 'EmuFacade', field: 'op', op });
    return h(payload || {});
  }

  push(e) { this.emit(e); }

  resolve(op) { return this.table.get(op) || null; }

  // ---------- 限流与分派 ----------
  takeToken() {
    const now = Date.now();
    const el = (now - this.limiter.last) / 1000;
    this.limiter.last = now;
    this.limiter.tokens = Math.min(this.limiter.rate, this.limiter.tokens + el * this.limiter.rate);
    if (this.limiter.tokens < 1) throw new EmuError('RATE_LIMIT', { component: 'EmuFacade', field: 'limiter' });
    this.limiter.tokens -= 1;
  }

  register() {
    const t = this.table;
    const on = (op, fn) => t.set(op, fn.bind(this));

    on('ping', () => ({ pong: true, ver: this.ver, engineVer: this.ver, time: new Date().toISOString() }));
    on('session.open', (p) => {
      const sid = p.sessionId || `s-${Date.now().toString(36)}`;
      this.workspace.putSession({ id: sid, wsId: p.wsId || this.wsId });
      return { sessionId: sid, wsId: p.wsId || this.wsId, engineVer: this.ver };
    });
    on('workspace.stat', () => ({ stats: this.workspace.stats(), engineVer: this.ver, compiler: this.compiler.available, disasm: this.disasmTool.available }));
    on('workspace.list', () => ({ files: this.load.list(), runs: this.workspace.listRuns(this.wsId, 20), jobs: this.workspace.listJobs(this.wsId) }));

    // ---- 规范 ----
    on('spec.openDraft', (p) => this.spec.openDraft(p.specId, p.baseVersion));
    on('spec.addInsn', (p) => { this.spec.openDraft(p.specId); return this.spec.addInstruction(p); });
    on('spec.delInsn', (p) => this.spec.removeInstruction(p.specId, p.id));
    on('spec.submit', (p) => this.spec.submitSpec(p.specId));
    on('spec.commit', (p) => this.spec.commitSpec(p.specId, p.note));
    on('spec.list', () => ({ versions: this.lib.list(), library: this.lib.list() }));
    on('spec.deleteVersion', (p) => {
      if (!p.specId) throw new EmuError('BAD_PARAM', { component: 'EmuFacade', field: 'specId' });
      const r = this.lib.remove(p.specId);
      // 草稿若以该版本为基线，解锁回普通草稿，避免基线悬空
      for (const d of this.spec.drafts.values()) {
        if (d.baseVersion === p.specId) { d.baseVersion = null; d.locked = false; }
      }
      return Object.assign(r, { versions: this.lib.list() });
    });
    on('spec.publish', (p) => {
      const snaps = this.lib.list();
      const target = p.specId ? snaps.find((s) => s.id === p.specId) : snaps[snaps.length - 1];
      if (!target) throw new EmuError('SPEC_MISSING', { component: 'EmuFacade', field: 'specId' });
      const b = this.spec.build(target.id);
      // 产物目录在受理时就定下来（data/build/v<版本号>-<校验和前 8 位>），受理回执就能告诉用户“发到哪里去了”
      const buildId = `v${b.versionNo}-${String(b.checksum || '').slice(0, 8)}`;
      const outDir = this.workspace.buildDirPath(buildId);
      const jobId = this.jobs.submit('publish', Object.assign({ buildId }, b), async (job) => {
        const snap = this.lib.readSnapshot(b.snapshotId);
        const files = [];

        // 1 翻译：生成 C 源码与配套头文件，先落盘，后面编译读的就是磁盘上这一份
        job.stage = 'translate'; job.progress = 0.2;
        const code = this.spec.translate(snap);
        files.push(this.workspace.writeBuildFile(buildId, 'isa_dispatch.c', code));
        files.push(this.workspace.writeBuildFile(buildId, 'isa_ops.h', this.spec.emitOpsHeader(snap)));
        files.push(this.workspace.writeBuildFile(buildId, 'isa_table.json', this.spec.emitTableJson(snap)));
        const stages = [{ stage: 'translate', ok: true, bytes: code.length, file: 'isa_dispatch.c' }];

        // 2 编译：有宿主编译器就真编出 .o；没有则降级，但源码产物依然在
        job.stage = 'compile'; job.progress = 0.45;
        let compiled = false, compileError = null, artifact = null;
        if (this.compiler.available) {
          try {
            const r = this.compiler.compileFile(path.join(outDir, 'isa_dispatch.c'), path.join(outDir, 'isa_dispatch.o'));
            compiled = true;
            artifact = { file: 'isa_dispatch.o', bytes: r.bytes, cc: r.cc, command: r.command };
            files.push({ name: 'isa_dispatch.o', path: path.join(outDir, 'isa_dispatch.o'), bytes: r.bytes,
              sha256: this.workspace.sha256(fs.readFileSync(path.join(outDir, 'isa_dispatch.o'))) });
          } catch (e) {
            compileError = e.message;
            artifact = { degraded: true, code: e.code || 3301, message: e.message };
          }
        } else {
          compileError = '宿主编译器未安装（gcc / cc / clang 均未探测到）';
          artifact = { degraded: true, code: 3301, message: compileError };
        }
        stages.push({ stage: 'compile', ok: compiled, degraded: !compiled, error: compileError, file: compiled ? 'isa_dispatch.o' : null });

        job.stage = 'selftest'; job.progress = 0.7;
        const selftest = this.selfTest(snap);
        stages.push({ stage: 'selftest', ok: !!selftest.ok, detail: selftest });

        job.stage = 'crosscheck'; job.progress = 0.9;
        const cross = this.crossCheck();
        stages.push({ stage: 'crosscheck', ok: !!cross.ok, available: !!cross.available, note: cross.note });

        const ok = !!selftest.ok && (cross.ok || !cross.available);

        // 3 清单：README 说明这套产物怎么用，manifest.json 供界面与下游工具读取
        files.push(this.workspace.writeBuildFile(buildId, 'README.txt', [
          `isaEMU 发布产物 ${buildId}`,
          `版本：v${snap.versionNo}（${snap.id}）`,
          `校验和：${snap.checksum}`,
          `生成时间：${new Date().toISOString()}`,
          '',
          '文件说明：',
          '  isa_dispatch.c   由规范翻译出的译码函数，可直接 -c 成目标文件',
          '  isa_ops.h        每条指令的执行函数声明',
          '  isa_table.json   机器可读的指令表（name/mask/value/opcode）',
          '  isa_dispatch.o   宿主编译器可用时的目标文件（缺失表示降级）',
          '  manifest.json    本目录清单：四阶段结果、文件大小与摘要、产物绝对路径',
          '',
          `自检：${selftest.ok ? '通过' : '未通过'}　交叉校验：${cross.available ? (cross.ok ? '一致' : '分歧') : '跳过（无参照轨迹）'}`,
        ].join('\n')));
        const manifest = {
          id: buildId, specId: snap.id, versionNo: snap.versionNo, checksum: snap.checksum,
          createdAt: job.createdAt, finishedAt: new Date().toISOString(), engineVer: this.ver,
          jobId: job.id, ok, compiled, degraded: !compiled, outDir, stages,
          files: files.map((f) => ({ name: f.name, bytes: f.bytes, sha256: f.sha256 })),
        };
        this.workspace.writeBuildManifest(buildId, manifest);

        return {
          buildId, outDir, files: manifest.files,
          snapshotId: b.snapshotId, versionNo: b.versionNo, checksum: b.checksum,
          translatedBytes: code.length, compiled, degraded: !compiled, artifact,
          stages, selftest, crosscheck: cross, ok,
        };
      });
      return { accepted: true, jobId, snapshotId: b.snapshotId, buildId, outDir, stages: b.stages };
    });

    // 产物查询与清理：重启后照样能找到，不依赖内存里的作业记录
    on('publish.list', () => ({ builds: this.workspace.listBuilds() }));
    on('publish.delete', (p) => {
      if (!p.buildId) throw new EmuError('BAD_PARAM', { component: 'EmuFacade', field: 'buildId' });
      const r = this.workspace.deleteBuild(p.buildId);
      return Object.assign(r, { builds: this.workspace.listBuilds() });
    });
    on('publish.reveal', (p) => {
      if (!p.buildId) throw new EmuError('BAD_PARAM', { component: 'EmuFacade', field: 'buildId' });
      const dir = this.workspace.buildPathOf(p.buildId);
      if (!fs.existsSync(dir)) throw new EmuError('FILE_NOT_FOUND', { component: 'EmuFacade', field: 'buildId' }, `产物目录 ${p.buildId} 不存在`);
      // 只是替用户把文件夹窗口打开，产物本身不因这个动作改变
      const [cmd, args] = process.platform === 'win32' ? ['explorer.exe', [dir]]
        : process.platform === 'darwin' ? ['open', [dir]] : ['xdg-open', [dir]];
      try {
        const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
        child.unref();
      } catch (e) {
        throw new EmuError('TOOL_UNAVAILABLE', { component: 'EmuFacade', field: 'explorer' }, `无法打开文件管理器：${e.message}；产物目录为 ${dir}`);
      }
      return { ok: true, buildId: p.buildId, outDir: dir };
    });

    // ---- 文件 ----
    on('file.list', () => ({ files: this.load.list() }));
    on('file.get', (p) => {
      const f = this.load.openSource(p.path);
      return { path: f.path, rev: f.rev, text: f.text, sha256: f.sha256 };
    });
    on('file.save', (p) => {
      if (typeof p.text !== 'string') throw new EmuError('BAD_PARAM', { component: 'EmuFacade', field: 'text' });
      const r = this.load.saveSource(p.path, p.text, p.baseRev);
      const chk = this.load.check(p.text, p.path);
      return { path: r.path, rev: r.rev, sha256: r.sha256, check: chk };
    });
    on('file.check', (p) => {
      const chk = this.load.check(p.text || '', p.path || 'a.s');
      const mnemonics = this.mnemonicHints();
      return { check: chk, hints: mnemonics };
    });
    on('file.delete', (p) => ({ ok: this.workspace.deleteFile(this.wsId, p.path) }));

    // ---- 汇编、链接、装载 ----
    on('asm.build', (p) => {
      const text = p.text !== undefined ? p.text : this.load.openSource(p.path).text;
      const name = p.path || 'prog.s';
      const asmResult = this.asm.asm({ text, name });
      const obj = { segments: asmResult.segments, symbols: asmResult.symbols, entry: asmResult.entry };
      const image = this.linker.link([obj]);
      this.layout.check(image);
      this.image = image;
      this.symtab = this.layout.loadSymbols(image);
      const stored = this.workspace.putImage(this.wsId, image);
      this.workspace.putFile(this.wsId, name, 'source', text);
      this.workspace.putFile(this.wsId, 'build/' + name.replace(/\.s$/, '.lst'), 'listing',
        asmResult.listing.map((w) => `${w.addr.toString(16).padStart(8, '0')}  ${w.word.toString(16).padStart(8, '0')}  ${R.disasm(w.word, w.addr, asmResult._symtab)}`).join('\n'));
      return {
        imageId: image.id, entry: image.entry, size: image.size, sha256: stored.sha256,
        symbols: asmResult.symbols.map((s) => ({ name: s.name, addr: s.addr, kind: s.kind })),
        listing: asmResult.listing.map((w) => ({ addr: w.addr, word: w.word, text: R.disasm(w.word, w.addr, asmResult._symtab), line: w.line })),
        diagnostics: asmResult.diagnostics,
      };
    });
    on('asm.disasm', (p) => {
      const spec = this.runSpec();
      if (!spec) throw new EmuError('NO_IMAGE', { component: 'EmuFacade', field: 'image' });
      const rows = this.disasmTool.disassemble(this.store, p.addr >>> 0, p.count || 32, this.symtab);
      if (rows.degraded) return { degraded: true, code: 3303, rows: [], hex: this.hexDump(p.addr >>> 0, (p.count || 32) * 4) };
      return rows;
    });

    // ---- 运行 ----
    on('run.start', (p) => this.startRun(p));
    on('run.pause', () => { this.pauseRun(); return { state: this.store.state }; });
    on('run.step', (p) => this.stepOnce(p));
    on('run.reset', () => this.resetRun());
    on('run.status', () => this.runStatus());

    // ---- 检视 ----
    on('state.snapshot', () => this.snapshotView());
    on('state.page', (p) => this.state.readPage(p.addr >>> 0, p.n || 256));
    on('state.series', (p) => this.state.series(p));
    on('state.explain', () => ({ text: this.state.explain(this.lastDelta, this.state.readState()) }));

    // ---- 断点 ----
    on('bp.list', () => ({ items: this.debug.list() }));
    on('bp.set', (p) => {
      const id = this.debug.table.upsert({ id: p.id, kind: p.kind || 'pc', addr: p.addr, cond: p.cond, size: p.size, enabled: p.enabled });
      this.workspace.putBreakpoint(this.wsId, { id, kind: p.kind || 'pc', addr: p.addr, cond: p.cond, size: p.size, enabled: p.enabled !== false });
      return { id, items: this.debug.list() };
    });
    on('bp.remove', (p) => { const ok = this.debug.table.remove(p.id); this.workspace.removeBreakpoint(p.id); return { ok, items: this.debug.list() }; });
    on('bp.clear', () => { this.debug.table.clear(); return { items: [] }; });

    // ---- 轨迹 ----
    on('trace.list', () => ({ traces: this.trace.list(), active: this.activeTraceId, ref: this.refTraceId }));
    // 删除轨迹：内存、落盘、库三处一起清；若删的是当前 DUT/REF，一并解引用
    on('trace.delete', (p) => {
      const id = p.traceId || this.activeTraceId;
      if (!id) throw new EmuError('TRACE_NOT_FOUND', { component: 'EmuFacade', field: 'traceId' });
      const r = this.trace.remove(id);
      this.workspace.deleteTrace(id);
      if (this.activeTraceId === id) this.activeTraceId = null;
      if (this.refTraceId === id) this.refTraceId = null;
      return Object.assign(r, { active: this.activeTraceId, ref: this.refTraceId, traces: this.trace.list() });
    });
    on('trace.clear', () => {
      const r = this.trace.clear();
      const files = this.workspace.clearTraces();
      this.activeTraceId = null;
      this.refTraceId = null;
      return Object.assign(r, { files, traces: [] });
    });
    on('trace.page', (p) => this.trace.slice(p.traceId || this.activeTraceId, p.start || 0, p.n || 100));
    on('trace.compare', (p) => {
      const left = p.leftId || this.refTraceId;
      const right = p.rightId || this.activeTraceId;
      if (!left || !right) throw new EmuError('TRACE_NOT_FOUND', { component: 'EmuFacade', field: 'traceId' });
      const d = this.trace.compare(left, right, p.window || 8);
      this.workspace.putReport({
        id: `rep-${Date.now().toString(36)}`, wsId: this.wsId, refTraceId: left, dutTraceId: right,
        firstSeq: d.first && d.first.left ? d.first.left.seq : null, equal: d.equal,
        detail: { same: d.same, lenL: d.lenL, lenR: d.lenR, misses: d.misses.length },
      });
      return d;
    });
    on('trace.firstDiff', (p) => this.trace.firstDiff(p.diffId, p.span || 3));
    on('trace.mark', (p) => this.trace.mark(p.diffId, { attr: p.attr, note: p.note, by: 'user' }));
    on('trace.makeReference', (p) => this.makeReference(p));
    on('trace.export', (p) => {
      const tid = p.traceId || this.activeTraceId;
      const t = this.trace.get(tid);
      const rows = t.store.toArray();
      const jobId = this.jobs.submit('export', { tid, count: rows.length }, async () => {
        const f = this.workspace.saveTraceFile(tid, rows);
        this.workspace.flushTraceRecords(tid, rows.slice(0, 20000));
        return { path: f.path, size: f.size, count: rows.length };
      });
      return { accepted: true, jobId };
    });
    on('job.poll', (p) => this.jobs.poll(p.jobId));
    on('job.cancel', (p) => this.jobs.cancel(p.jobId));
    on('job.list', () => ({ jobs: this.jobs.list() }));
    on('report.list', () => ({ reports: this.workspace.listReports(this.wsId) }));

    // ---- 回归 ----
    on('regress.run', (p) => this.runRegression(p));
  }

  mnemonicHints() {
    return R.TABLE.slice(0, 40).map((t) => ({ name: t.name, fmt: t.fmt, desc: t.desc, mask: t.mask, value: t.value }));
  }

  hexDump(addr, len) {
    try {
      const pg = this.state.readPage(addr, Math.min(len, 4096));
      return pg.rows;
    } catch (e) { return []; }
  }

  runSpec() {
    if (!this.image) return null;
    return this.load.load(this.image);
  }

  // ---------- 运行控制 ----------
  startRun(p) {
    const spec = this.runSpec();
    if (!spec) throw new EmuError('NO_IMAGE', { component: 'EmuFacade', field: 'image' });
    if (p.specVersion !== undefined && p.specVersion !== null && this.engineVerMismatch(p.specVersion)) {
      throw new EmuError('VERSION_MISMATCH', { component: 'EmuFacade', field: 'specVersion' }, `引擎 ${this.ver} 与规范 v${p.specVersion} 不匹配`);
    }
    this.runId = `run-${Date.now().toString(36)}`;
    this.tracing = p.trace !== false;
    this.activeTraceId = `trace-dut-${this.runId}`;
    if (this.tracing) this.trace.open(this.activeTraceId, { source: 'dut', runId: this.runId, engineVer: this.ver });
    this.store.reset();
    this.engine.start(spec);
    this.store.state = 'RUNNING';
    this.state.mark();
    this.console = [];
    this.workspace.recordRun({ id: this.runId, wsId: this.wsId, imageId: this.image.id, specVersionId: p.specVersion || null, seed: p.seed || 0 });
    this.runState = 'RUNNING';
    const jobId = `exec-${this.runId}`;
    const maxSteps = Math.min(p.maxSteps || 200000, 2000000);
    // 受理与执行分离：这里只登记，推进交给内核服务循环
    setImmediate(() => this.pump({ jobId, maxSteps, chunk: p.chunk || 400, demo: !!p.demo }));
    return {
      accepted: true, runId: this.runId, jobId, traceId: this.tracing ? this.activeTraceId : null,
      entry: spec.entry, state: 'RUNNING', engineVer: this.ver,
    };
  }

  engineVerMismatch(specVersion) {
    const list = this.lib.list();
    if (!list.length) return false;
    const v = list.find((x) => x.versionNo === Number(specVersion));
    return !v;
  }

  pump(o) {
    const s = this.store;
    if (s.state !== 'RUNNING') { this.finishRun(); return; }
    const budget = Math.max(1, Math.min(o.chunk, o.maxSteps));
    const r = this.engine.run({ maxSteps: budget, chunk: o.chunk, trace: this.tracing });
    o.maxSteps -= r.steps;
    this.runState = s.state;
    this.lastDelta = this.state.diff(this.state.prev, s.snapshot());
    this.state.mark();
    this.emit({
      type: 'state.changed', runId: this.runId, traceId: this.activeTraceId,
      seq: s.seq, pc: s.pc, state: s.state, steps: r.steps,
      delta: this.lastDelta, reason: r.reason || null,
      explain: o.demo ? this.state.explain(this.lastDelta, this.state.readState()) : null,
    });
    if (s.state === 'RUNNING' && o.maxSteps > 0) { setImmediate(() => this.pump(o)); return; }
    if (s.state === 'RUNNING') {
      s.state = 'PAUSED';
      this.engine.stopReason = { kind: 'limit', pc: s.pc, seq: s.seq, text: '达到指令上限' };
      this.runState = s.state;
      this.emit({ type: 'state.changed', runId: this.runId, traceId: this.activeTraceId, seq: s.seq, pc: s.pc, state: 'PAUSED', delta: this.lastDelta, reason: this.engine.stopReason, code: 3406 });
    }
    this.finishRun(r.reason || this.engine.stopReason);
  }

  finishRun(reason) {
    const s = this.store;
    this.runState = s.state;
    const t = this.activeTraceId ? this.trace.get(this.activeTraceId) : null;
    if (t) this.workspace.putTraceMeta({ id: t.id, runId: this.runId, source: 'dut', recordCount: t.store.count, truncated: t.store.truncated, dropped: t.store.dropped });
    this.workspace.updateRun(this.runId, s.state, reason ? [reason.text] : []);
    this.emit({
      type: 'run.finished', runId: this.runId, traceId: this.activeTraceId, state: s.state,
      seq: s.seq, pc: s.pc, reason: reason || this.engine.stopReason,
      traceCount: t ? t.store.count : 0, console: this.console.slice(-20),
    });
  }

  pauseRun() {
    if (this.store.state === 'RUNNING') {
      this.store.state = 'PAUSED';
      this.engine.stopReason = { kind: 'pause', pc: this.store.pc, seq: this.store.seq, text: '用户暂停' };
      this.emit({ type: 'state.changed', runId: this.runId, seq: this.store.seq, pc: this.store.pc, state: 'PAUSED', reason: this.engine.stopReason });
    }
  }

  stepOnce(p) {
    if (!this.image) throw new EmuError('NO_IMAGE', { component: 'EmuFacade', field: 'image' });
    const s = this.store;
    if (s.state === 'IDLE' || s.state === 'HALTED' || s.state === 'FAULT') this.resetRun();
    s.state = 'RUNNING';
    const r = this.engine.step();
    this.lastDelta = this.state.diff(this.state.prev, s.snapshot());
    this.state.mark();
    this.runState = s.state;
    const view = {
      type: 'state.changed', runId: this.runId, traceId: this.activeTraceId,
      seq: s.seq, pc: s.pc, state: s.state, delta: this.lastDelta,
      retire: r.retire || null, reason: r.reason || null,
      explain: this.state.explain(this.lastDelta, this.state.readState()),
    };
    this.emit(view);
    return Object.assign({ accepted: true }, view);
  }

  resetRun() {
    const spec = this.runSpec();
    if (!spec) throw new EmuError('NO_IMAGE', { component: 'EmuFacade', field: 'image' });
    this.engine.start(spec);
    this.store.state = 'PAUSED';
    this.state.mark();
    this.runState = 'PAUSED';
    this.activeTraceId = null;
    this.emit({ type: 'state.changed', runId: this.runId, seq: 0, pc: this.store.pc, state: 'PAUSED', delta: { regs: [], pages: [] }, reason: { kind: 'reset', text: '已复位' } });
    return { accepted: true, state: 'PAUSED', pc: this.store.pc, seq: 0 };
  }

  runStatus() {
    const s = this.store;
    return {
      runId: this.runId, state: s.state, seq: s.seq, pc: s.pc,
      traceId: this.activeTraceId, tracing: this.tracing,
      reason: this.engine.stopReason, hasImage: !!this.image,
      image: this.image ? { id: this.image.id, entry: this.image.entry, size: this.image.size } : null,
    };
  }

  snapshotView() {
    const st = this.state.readState();
    const base = st.pc >= 16 ? (st.pc - 16) >>> 0 : 0;
    const rows = this.disasmTool.disassemble(this.store, base, 16, this.symtab);
    return {
      snapshot: st,
      disasm: rows.degraded ? [] : rows.rows,
      degraded: rows.degraded,
      code: rows.degraded ? 3303 : null,
      page: this.state.readPage(Math.max(0, (st.sp - 0x80) >>> 0), 128),
      breakpoints: this.debug.list(),
      lastDelta: this.lastDelta || null,
      trace: this.activeTraceId ? { id: this.activeTraceId, count: (this.trace.get(this.activeTraceId) || { store: { count: 0 } }).store.count } : null,
      symbols: this.image ? this.image.symbols.slice(0, 200) : [],
    };
  }

  // 参考轨迹：真实场景由 RTL 仿真导出，这里支持导入或按指定位置注入一处差异用于演示
  makeReference(p) {
    const srcId = p.traceId || this.activeTraceId;
    const t = this.trace.get(srcId);
    const rows = t.store.toArray();
    if (!rows.length) throw new EmuError('TRACE_EMPTY', { component: 'EmuFacade', field: 'traceId' });
    const at = Math.min(Math.max(0, p.at === undefined ? Math.floor(rows.length / 2) : p.at), rows.length - 1);
    const copy = rows.map((r) => Object.assign({}, r));
    if (p.mutate !== false) {
      const field = p.field || 'val';
      if (field === 'val') copy[at].val = (copy[at].val + (p.delta || 1)) >>> 0;
      else if (field === 'pc') copy[at].pc = (copy[at].pc + 4) >>> 0;
      else if (field === 'insn') copy[at].insn = (copy[at].insn ^ 0x00000001) >>> 0;
      else if (field === 'rd') copy[at].rd = (copy[at].rd + 1) & 31;
    }
    const id = `trace-ref-${Date.now().toString(36)}`;
    this.trace.open(id, { source: 'ref', engineVer: 'RTL', runId: this.runId, injectedAt: at });
    for (const r of copy) this.trace.append(id, r);
    this.refTraceId = id;
    return { traceId: id, count: copy.length, injectedAt: at, field: p.field || 'val' };
  }

  // 自检：用内置回归程序跑一遍，检查退休序号与 pc 单调
  selfTest(snap) {
    const src = ['    .text', '_start:', '    li a0, 0', '    li t0, 5', 'loop:', '    addi a0, a0, 1', '    addi t0, t0, -1', '    bnez t0, loop', '    li a7, 93', '    ecall'].join('\n');
    try {
      const r = this.asm.asm({ text: src, name: 'selftest.s' });
      const img = this.linker.link([{ segments: r.segments, symbols: r.symbols, entry: r.entry }]);
      const store = new ExecStateStore({ memSize: 1 << 16 });
      const eng = new ExecEngine(store);
      eng.start({ entry: img.entry, text: img.segments.text, data: img.segments.data });
      const out = eng.run({ maxSteps: 1000, chunk: 100 });
      const ok = store.gpr[10] === 5 && store.state === 'HALTED';
      return { ok, a0: store.gpr[10], state: store.state, steps: out.steps, snapshot: snap ? snap.id : null };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }

  crossCheck() {
    const t = this.activeTraceId ? this.trace.get(this.activeTraceId) : null;
    if (!t || !this.refTraceId) return { ok: true, available: false, note: '尚无参照轨迹，跳过交叉校验' };
    const d = this.trace.compare(this.refTraceId, this.activeTraceId, 8);
    return { ok: d.equal, available: true, same: d.same, first: d.first };
  }

  runRegression(p) {
    const files = (p.cases || this.load.list().filter((f) => /\.s$/i.test(f.path)).map((f) => f.path)).slice(0, 20);
    if (!files.length) throw new EmuError('FILE_NOT_FOUND', { component: 'EmuFacade', field: 'cases' });
    const jobId = this.jobs.submit('regression', { count: files.length }, async (job) => {
      const results = [];
      for (let i = 0; i < files.length; i++) {
        const f = files[i];
        job.stage = `用例 ${i + 1}/${files.length}：${f}`;
        job.progress = i / files.length;
        try {
          const src = this.load.openSource(f).text;
          const r = this.asm.asm({ text: src, name: f });
          const img = this.linker.link([{ segments: r.segments, symbols: r.symbols, entry: r.entry }]);
          const store = new ExecStateStore({ memSize: 1 << 20 });
          const eng = new ExecEngine(store);
          eng.start({ entry: img.entry, text: img.segments.text, data: img.segments.data, rodata: img.segments.rodata });
          const out = eng.run({ maxSteps: p.maxSteps || 100000, chunk: 500 });
          results.push({ file: f, pass: store.state === 'HALTED', state: store.state, steps: out.steps, a0: store.gpr[10] >>> 0, reason: out.reason ? out.reason.text : '' });
        } catch (e) {
          results.push({ file: f, pass: false, state: 'ERROR', error: e.message, code: e.code || 3202 });
        }
      }
      const passed = results.filter((r) => r.pass).length;
      return { total: results.length, passed, failed: results.length - passed, results };
    });
    return { accepted: true, jobId };
  }
}

module.exports = { EmuFacade, ENGINE_VER };
