'use strict';
// Workspace «模型·基础设施·工作区与运行清单»
// 结构化数据落 SQLite（14 张表），大对象（源文件、映像、轨迹）落文件系统，库里存路径与摘要。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EmuError } = require('../core/errors');

let DatabaseSync = null;
try { ({ DatabaseSync } = require('node:sqlite')); } catch (e) { DatabaseSync = null; }

const SCHEMA = `
CREATE TABLE IF NOT EXISTS spec_version (id TEXT PRIMARY KEY, project TEXT, version_no INTEGER, checksum TEXT UNIQUE, status TEXT, created_at TEXT, path TEXT);
CREATE TABLE IF NOT EXISTS workspace (id TEXT PRIMARY KEY, name TEXT, owner_id TEXT, spec_version_id TEXT, created_at TEXT);
CREATE TABLE IF NOT EXISTS ws_file (id TEXT PRIMARY KEY, ws_id TEXT, path TEXT, kind TEXT, rev INTEGER, sha256 TEXT, size INTEGER, updated_at TEXT, UNIQUE(ws_id, path));
CREATE TABLE IF NOT EXISTS image (id TEXT PRIMARY KEY, ws_id TEXT, entry INTEGER, load_addr INTEGER, size INTEGER, sha256 TEXT, path TEXT, created_at TEXT);
CREATE TABLE IF NOT EXISTS run_manifest (id TEXT PRIMARY KEY, ws_id TEXT, image_id TEXT, spec_version_id TEXT, seed INTEGER, engine_ver TEXT, created_at TEXT, state TEXT, reasons TEXT);
CREATE TABLE IF NOT EXISTS breakpoint (id TEXT PRIMARY KEY, ws_id TEXT, run_id TEXT, addr INTEGER, kind TEXT, cond TEXT, size INTEGER, enabled INTEGER);
CREATE TABLE IF NOT EXISTS trace_run (id TEXT PRIMARY KEY, run_id TEXT, source TEXT, record_count INTEGER, truncated INTEGER, dropped INTEGER, path TEXT, created_at TEXT);
CREATE TABLE IF NOT EXISTS trace_record (trace_id TEXT, seq INTEGER, pc INTEGER, insn INTEGER, rd INTEGER, val INTEGER, addr INTEGER, size INTEGER, wen INTEGER, PRIMARY KEY(trace_id, seq));
CREATE TABLE IF NOT EXISTS trace_event (trace_id TEXT, seq INTEGER, type TEXT, detail TEXT, PRIMARY KEY(trace_id, seq));
CREATE TABLE IF NOT EXISTS report (id TEXT PRIMARY KEY, ws_id TEXT, ref_trace_id TEXT, dut_trace_id TEXT, first_seq INTEGER, equal INTEGER, detail TEXT, created_at TEXT);
CREATE TABLE IF NOT EXISTS session (id TEXT PRIMARY KEY, user_id TEXT, ws_id TEXT, token_hash TEXT, opened_at TEXT, last_seen TEXT);
CREATE TABLE IF NOT EXISTS app_user (id TEXT PRIMARY KEY, account TEXT UNIQUE, role TEXT, created_at TEXT);
CREATE TABLE IF NOT EXISTS tool_job (id TEXT PRIMARY KEY, ws_id TEXT, kind TEXT, status TEXT, started_at TEXT, finished_at TEXT, result TEXT);
CREATE TABLE IF NOT EXISTS manual_cache (id TEXT PRIMARY KEY, mnemonic TEXT, body TEXT, fetched_at TEXT);
CREATE INDEX IF NOT EXISTS idx_run_ws ON run_manifest(ws_id, created_at);
CREATE INDEX IF NOT EXISTS idx_file_ws ON ws_file(ws_id, path);
`;

class Workspace {
  constructor(opts) {
    const o = opts || {};
    this.root = o.root || path.join(__dirname, '..', 'data');
    this.filesDir = path.join(this.root, 'files');
    this.traceDir = path.join(this.root, 'traces');
    fs.mkdirSync(this.filesDir, { recursive: true });
    fs.mkdirSync(this.traceDir, { recursive: true });
    this.dbPath = o.dbPath || path.join(this.root, 'isaemu.db');
    this.db = null;
    this.available = false;
    try {
      if (!DatabaseSync) throw new Error('node:sqlite 不可用');
      this.db = new DatabaseSync(this.dbPath);
      this.db.exec(SCHEMA);
      this.available = true;
      this.bootstrap();
    } catch (e) {
      this.lastError = e.message;
    }
    // 库与磁盘对齐：手工清理过 data/files 后，image 表会留下指向不存在文件的孤儿行
    this.orphanImages = 0;
    try { this.orphanImages = this.pruneOrphanImages(); } catch (e) { /* 清理失败不影响启动 */ }
  }

  pruneOrphanImages() {
    if (!this.available) return 0;
    const rows = this.db.prepare('SELECT id, path FROM image').all();
    let n = 0;
    for (const r of rows) {
      if (r.path && fs.existsSync(r.path)) continue;
      this.db.prepare('DELETE FROM image WHERE id=?').run(r.id);
      n++;
    }
    return n;
  }

  bootstrap() {
    const now = new Date().toISOString();
    this.db.prepare('INSERT OR IGNORE INTO app_user (id, account, role, created_at) VALUES (?,?,?,?)').run('u-local', 'local', 'owner', now);
    this.db.prepare('INSERT OR IGNORE INTO workspace (id, name, owner_id, spec_version_id, created_at) VALUES (?,?,?,?,?)')
      .run('ws-default', '默认工作区', 'u-local', null, now);
  }

  tx(fn) {
    if (!this.available) return fn(null);
    this.db.exec('BEGIN');
    try { const r = fn(this.db); this.db.exec('COMMIT'); return r; } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }

  sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }

  // ---- 规范 ----
  saveSpecFile(id, instructions) {
    const dir = path.join(this.root, 'specs');
    fs.mkdirSync(dir, { recursive: true });
    const p = path.join(dir, id + '.json');
    fs.writeFileSync(p, JSON.stringify(instructions));
    return p;
  }
  readSpecFile(p) {
    try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return null; }
  }
  deleteSpecVersion(id, specPath) {
    if (!this.available) return;
    this.db.prepare('DELETE FROM spec_version WHERE id=?').run(id);
    if (specPath) { try { if (fs.existsSync(specPath)) fs.unlinkSync(specPath); } catch (e) { /* ignore */ } }
  }

  putSpecVersion(rec) {
    if (!this.available) return;
    this.db.prepare('INSERT OR REPLACE INTO spec_version (id, project, version_no, checksum, status, created_at, path) VALUES (?,?,?,?,?,?,?)')
      .run(rec.id, rec.project, rec.versionNo, rec.checksum, rec.status, rec.createdAt, rec.path || null);
  }
  listSpecVersions() {
    if (!this.available) return [];
    return this.db.prepare('SELECT * FROM spec_version ORDER BY version_no DESC').all();
  }

  // ---- 工作区与文件 ----
  putFile(wsId, filePath, kind, text) {
    if (!filePath) throw new EmuError('FILE_NOT_FOUND', { component: 'Workspace', field: 'path' });
    const buf = Buffer.from(text === undefined || text === null ? '' : String(text), 'utf8');
    const sha = this.sha256(buf);
    const name = `${wsId}-${filePath.replace(/[\\/:*?"<>|]/g, '_')}`;
    const disk = path.join(this.filesDir, name);
    fs.writeFileSync(disk, buf);
    let rev = 1;
    if (this.available) {
      const old = this.db.prepare('SELECT rev, sha256 FROM ws_file WHERE ws_id=? AND path=?').get(wsId, filePath);
      if (old) {
        rev = old.rev + 1;
        this.db.prepare('UPDATE ws_file SET rev=?, sha256=?, size=?, updated_at=? WHERE ws_id=? AND path=?')
          .run(rev, sha, buf.length, new Date().toISOString(), wsId, filePath);
      } else {
        this.db.prepare('INSERT INTO ws_file (id, ws_id, path, kind, rev, sha256, size, updated_at) VALUES (?,?,?,?,?,?,?,?)')
          .run(`${wsId}:${filePath}`, wsId, filePath, kind, rev, sha, buf.length, new Date().toISOString());
      }
    }
    return { path: filePath, rev, sha256: sha, size: buf.length, diskPath: disk };
  }

  getFile(wsId, filePath) {
    if (!filePath) return null;
    if (!this.available) return null;
    const row = this.db.prepare('SELECT * FROM ws_file WHERE ws_id=? AND path=?').get(wsId, filePath);
    if (!row) return null;
    const disk = path.join(this.filesDir, `${wsId}-${filePath.replace(/[\\/:*?"<>|]/g, '_')}`);
    const text = fs.existsSync(disk) ? fs.readFileSync(disk, 'utf8') : '';
    return Object.assign({}, row, { text });
  }

  listFiles(wsId) {
    if (!this.available) return [];
    return this.db.prepare('SELECT id, ws_id, path, kind, rev, sha256, size, updated_at FROM ws_file WHERE ws_id=? ORDER BY path').all(wsId);
  }

  deleteFile(wsId, filePath) {
    if (!this.available) return false;
    this.db.prepare('DELETE FROM ws_file WHERE ws_id=? AND path=?').run(wsId, filePath);
    return true;
  }

  // ---- 映像 ----
  putImage(wsId, image) {
    const id = image.id || `img-${Date.now()}`;
    const buf = Buffer.from(JSON.stringify(image.segments));
    const sha = this.sha256(buf);
    const disk = path.join(this.filesDir, id + '.json');
    fs.writeFileSync(disk, buf);
    if (this.available) {
      this.db.prepare('INSERT OR REPLACE INTO image (id, ws_id, entry, load_addr, size, sha256, path, created_at) VALUES (?,?,?,?,?,?,?,?)')
        .run(id, wsId, image.entry >>> 0, 0, image.size || buf.length, sha, disk, new Date().toISOString());
    }
    return { id, sha256: sha, path: disk };
  }

  // ---- 发布产物 ----
  // 发布不是「只在内存里算一遍」：每个版本在 data/build/<buildId>/ 下留一套可查可取的产物。
  buildRoot() {
    const dir = path.join(this.root, 'build');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }
  buildPathOf(id) {
    const safe = String(id || '').replace(/[^A-Za-z0-9._-]/g, '_');
    if (!safe || safe === '.' || safe === '..') throw new EmuError('BAD_PARAM', { component: 'Workspace', field: 'buildId' });
    return path.join(this.buildRoot(), safe);
  }
  buildDirPath(id) {
    const dir = this.buildPathOf(id);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }
  writeBuildFile(id, name, content) {
    const dir = this.buildDirPath(id);
    const file = path.join(dir, path.basename(String(name)));
    const buf = Buffer.from(content === undefined || content === null ? '' : String(content), 'utf8');
    fs.writeFileSync(file, buf);
    return { name: path.basename(file), path: file, bytes: buf.length, sha256: this.sha256(buf) };
  }
  writeBuildManifest(id, manifest) {
    const dir = this.buildDirPath(id);
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 1));
    return path.join(dir, 'manifest.json');
  }
  readBuildFile(id, name) {
    const dir = this.buildPathOf(id);
    const file = path.join(dir, path.basename(String(name || 'manifest.json')));
    if (!fs.existsSync(file)) throw new EmuError('FILE_NOT_FOUND', { component: 'Workspace', field: 'path' }, `${id}/${name} 不存在`);
    return { name: path.basename(file), path: file, bytes: fs.statSync(file).size };
  }
  listBuilds() {
    const root = path.join(this.root, 'build');
    if (!fs.existsSync(root)) return [];
    const out = [];
    for (const name of fs.readdirSync(root)) {
      const dir = path.join(root, name);
      const mf = path.join(dir, 'manifest.json');
      if (!fs.existsSync(mf)) continue;
      try {
        const m = JSON.parse(fs.readFileSync(mf, 'utf8'));
        out.push(Object.assign({ id: name }, m, { outDir: dir }));
      } catch (e) { /* 清单损坏的目录跳过，不阻断列表 */ }
    }
    return out.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  }
  deleteBuild(id) {
    const dir = this.buildPathOf(id);
    fs.rmSync(dir, { recursive: true, force: true });
    return { ok: true, buildId: id, outDir: dir };
  }

  // ---- 运行清单 ----
  recordRun(manifest) {
    const id = manifest.id || `run-${Date.now()}`;
    if (this.available) {
      this.db.prepare('INSERT OR REPLACE INTO run_manifest (id, ws_id, image_id, spec_version_id, seed, engine_ver, created_at, state, reasons) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(id, manifest.wsId, manifest.imageId || null, manifest.specVersionId || null, manifest.seed || 0,
          manifest.engineVer || '0.1.0', new Date().toISOString(), manifest.state || 'ACCEPTED', JSON.stringify(manifest.reasons || []));
    }
    return id;
  }
  updateRun(id, state, reasons) {
    if (!this.available) return;
    this.db.prepare('UPDATE run_manifest SET state=?, reasons=? WHERE id=?').run(state, JSON.stringify(reasons || []), id);
  }
  listRuns(wsId, limit) {
    if (!this.available) return [];
    return this.db.prepare('SELECT * FROM run_manifest WHERE ws_id=? ORDER BY created_at DESC LIMIT ?').all(wsId, limit || 20);
  }

  // ---- 断点 ----
  putBreakpoint(wsId, b) {
    if (!this.available) return;
    this.db.prepare('INSERT OR REPLACE INTO breakpoint (id, ws_id, run_id, addr, kind, cond, size, enabled) VALUES (?,?,?,?,?,?,?,?)')
      .run(String(b.id), wsId, b.runId || null, b.addr >>> 0, b.kind, b.cond || '', b.size || 4, b.enabled ? 1 : 0);
  }
  removeBreakpoint(id) {
    if (!this.available) return;
    this.db.prepare('DELETE FROM breakpoint WHERE id=?').run(String(id));
  }
  listBreakpoints(wsId) {
    if (!this.available) return [];
    return this.db.prepare('SELECT * FROM breakpoint WHERE ws_id=?').all(wsId);
  }

  // ---- 轨迹 ----
  putTraceMeta(rec) {
    if (!this.available) return;
    this.db.prepare('INSERT OR REPLACE INTO trace_run (id, run_id, source, record_count, truncated, dropped, path, created_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(rec.id, rec.runId || null, rec.source || 'dut', rec.recordCount || 0, rec.truncated ? 1 : 0, rec.dropped || 0, rec.path || null, new Date().toISOString());
  }

  // 记录行只在导出或落盘时批量写入，运行期不写库（文档 3.6：轨迹写入刻意不走事务）
  flushTraceRecords(traceId, rows) {
    if (!this.available || !rows.length) return 0;
    const stmt = this.db.prepare('INSERT OR REPLACE INTO trace_record (trace_id, seq, pc, insn, rd, val, addr, size, wen) VALUES (?,?,?,?,?,?,?,?,?)');
    this.tx(() => {
      for (const r of rows) stmt.run(traceId, r.seq >>> 0, r.pc >>> 0, r.insn >>> 0, r.rd || 0, r.val >>> 0, r.addr >>> 0, r.size || 0, r.wen ? 1 : 0);
    });
    return rows.length;
  }

  deleteTrace(traceId) {
    if (this.available) {
      this.db.prepare('DELETE FROM trace_record WHERE trace_id=?').run(traceId);
      this.db.prepare('DELETE FROM trace_run WHERE id=?').run(traceId);
    }
    const p = path.join(this.traceDir, traceId + '.json');
    try { if (fs.existsSync(p)) fs.unlinkSync(p); } catch (e) { /* 文件已不在 */ }
    return true;
  }

  clearTraces() {
    if (this.available) {
      this.db.prepare('DELETE FROM trace_record').run();
      this.db.prepare('DELETE FROM trace_run').run();
    }
    let n = 0;
    try {
      for (const f of fs.readdirSync(this.traceDir)) {
        if (!f.endsWith('.json')) continue;
        try { fs.unlinkSync(path.join(this.traceDir, f)); n++; } catch (e) { /* ignore */ }
      }
    } catch (e) { /* 目录还不存在 */ }
    return n;
  }

  saveTraceFile(traceId, rows) {
    const p = path.join(this.traceDir, traceId + '.json');
    const tmp = p + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(rows));
    fs.renameSync(tmp, p);   // 原子改名，避免半个文件被当成完整轨迹
    return { path: p, size: fs.statSync(p).size };
  }

  // ---- 报告 ----
  putReport(rec) {
    if (!this.available) return;
    this.db.prepare('INSERT OR REPLACE INTO report (id, ws_id, ref_trace_id, dut_trace_id, first_seq, equal, detail, created_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(rec.id, rec.wsId, rec.refTraceId, rec.dutTraceId, rec.firstSeq === undefined ? null : rec.firstSeq,
        rec.equal ? 1 : 0, JSON.stringify(rec.detail || {}), new Date().toISOString());
  }
  listReports(wsId) {
    if (!this.available) return [];
    return this.db.prepare('SELECT * FROM report WHERE ws_id=? ORDER BY created_at DESC').all(wsId);
  }

  // ---- 作业 ----
  putJob(rec) {
    if (!this.available) return;
    this.db.prepare('INSERT OR REPLACE INTO tool_job (id, ws_id, kind, status, started_at, finished_at, result) VALUES (?,?,?,?,?,?,?)')
      .run(rec.id, rec.wsId || 'ws-default', rec.kind, rec.status, rec.startedAt || new Date().toISOString(),
        rec.finishedAt || null, rec.result ? JSON.stringify(rec.result).slice(0, 4000) : null);
  }
  listJobs(wsId) {
    if (!this.available) return [];
    return this.db.prepare('SELECT * FROM tool_job WHERE ws_id=? ORDER BY started_at DESC LIMIT 50').all(wsId || 'ws-default');
  }

  // ---- 会话 ----
  putSession(rec) {
    if (!this.available) return;
    this.db.prepare('INSERT OR REPLACE INTO session (id, user_id, ws_id, token_hash, opened_at, last_seen) VALUES (?,?,?,?,?,?)')
      .run(rec.id, rec.userId || 'u-local', rec.wsId || 'ws-default', rec.tokenHash || '', rec.openedAt || new Date().toISOString(), new Date().toISOString());
  }
  touchSession(id) {
    if (!this.available) return;
    this.db.prepare('UPDATE session SET last_seen=? WHERE id=?').run(new Date().toISOString(), id);
  }
  stats() {
    if (!this.available) return { available: false, error: this.lastError, tables: 0 };
    const rows = this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
    const counts = {};
    for (const r of rows) counts[r.name] = this.db.prepare(`SELECT COUNT(*) c FROM ${r.name}`).get().c;
    return { available: true, path: this.dbPath, tables: rows.length, counts, orphanImages: this.orphanImages || 0 };
  }
}

module.exports = { Workspace, SCHEMA };
