'use strict';
// JobOrchestrator «模型·业务·外部集成编排» + LoadOrchestrator «模型·业务·程序装载编排»
// 长耗时动作先返受理标识，结果经事件回推；装载编排负责开文件、校验、保存与装载。
const { EmuError } = require('../core/errors');
const { Assemble } = require('../core/assembler');

let jobSeq = 1;

class JobOrchestrator {
  constructor(workspace, onUpdate) {
    this.ws = workspace;
    this.jobs = new Map();
    this.onUpdate = onUpdate || (() => {});
  }

  submit(kind, args, fn) {
    const id = `job-${(jobSeq++).toString(36)}-${Date.now().toString(36).slice(-4)}`;
    const job = {
      id, kind, args, status: 'QUEUED', createdAt: new Date().toISOString(),
      startedAt: null, finishedAt: null, result: null, error: null, cancelFlag: false, stage: '排队中', progress: 0,
    };
    this.jobs.set(id, job);
    this.ws.putJob({ id, kind, status: 'QUEUED', startedAt: job.createdAt });
    setImmediate(async () => {
      if (job.cancelFlag) { job.status = 'CANCELLED'; this.emit(job); return; }
      job.status = 'RUNNING'; job.startedAt = new Date().toISOString(); job.stage = '执行中';
      this.emit(job);
      try {
        const result = await fn(job);
        if (job.cancelFlag) { job.status = 'CANCELLED'; } else { job.status = 'SUCCEEDED'; job.result = result; job.progress = 1; }
      } catch (e) {
        job.status = 'FAILED';
        job.error = e instanceof EmuError ? e.toJSON() : { code: 2401, message: e.message, retryable: false };
      } finally {
        job.finishedAt = new Date().toISOString();
        job.stage = job.status;
        this.ws.putJob({ id, kind, status: job.status, startedAt: job.startedAt, finishedAt: job.finishedAt, result: job.result || job.error });
        this.emit(job);
      }
    });
    return id;
  }

  emit(job) { try { this.onUpdate(job); } catch (e) { /* 推送失败不阻断作业 */ } }

  poll(id) {
    const j = this.jobs.get(id);
    if (!j) throw new EmuError('JOB_NOT_FOUND', { component: 'JobOrchestrator', field: 'jobId', jobId: id });
    return publicView(j);
  }

  cancel(id) {
    const j = this.jobs.get(id);
    if (!j) throw new EmuError('JOB_NOT_FOUND', { component: 'JobOrchestrator', field: 'jobId', jobId: id });
    j.cancelFlag = true;
    if (j.status === 'QUEUED') { j.status = 'CANCELLED'; this.emit(j); }
    return publicView(j);
  }

  list() { return Array.from(this.jobs.values()).map(publicView); }
}

function publicView(j) {
  return {
    id: j.id, kind: j.kind, status: j.status, stage: j.stage, progress: j.progress,
    result: j.result, error: j.error, startedAt: j.startedAt, finishedAt: j.finishedAt,
  };
}

class LoadOrchestrator {
  constructor(workspace, opts) {
    const o = opts || {};
    this.ws = workspace;
    this.wsId = o.wsId || 'ws-default';
  }

  openSource(p) {
    const f = this.ws.getFile(this.wsId, p);
    if (!f) throw new EmuError('FILE_NOT_FOUND', { component: 'LoadOrchestrator', file: p });
    return f;
  }

  // 只标记不阻断：校验结果用于问题面板，编辑不被拦截
  check(text, name) {
    const r = Assemble(text, { name: name || 'a.s' });
    return {
      ok: r.ok,
      diagnostics: r.diagnostics.map((d) => ({ code: 3202, line: d.line, col: d.col || 1, message: d.message, severity: d.severity })),
    };
  }

  saveSource(p, text, baseRev) {
    const cur = this.ws.getFile(this.wsId, p);
    if (baseRev !== undefined && baseRev !== null && cur && Number(baseRev) !== cur.rev) {
      throw new EmuError('SAVE_CONFLICT', { component: 'LoadOrchestrator', file: p, field: 'rev' },
        `当前修订 ${cur.rev}，提交修订 ${baseRev}`);
    }
    return this.ws.putFile(this.wsId, p, 'source', text);
  }

  load(image) {
    if (!image || !image.segments) throw new EmuError('NO_IMAGE', { component: 'LoadOrchestrator', field: 'image' });
    return {
      entry: image.entry >>> 0,
      text: image.segments.text, data: image.segments.data, rodata: image.segments.rodata,
      symbols: image.symbols || [], imageId: image.id,
    };
  }

  list() { return this.ws.listFiles(this.wsId); }
}

module.exports = { JobOrchestrator, LoadOrchestrator, publicView };
