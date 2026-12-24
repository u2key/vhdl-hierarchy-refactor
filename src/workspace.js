'use strict';
// A workspace holds the files one browser has uploaded: the original and the current text of each file
// and the undo history. It is kept in <data>/<id>.json so that it survives a server restart.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Diff = require('diff');
const { unzipSync, zipSync } = require('fflate');
const { Project, SourceFile, VHDL_EXT } = require('./project');
const { decode, encode, rawText, canEncode } = require('./textcodec');

const MAX_BYTES = 64 * 1024 * 1024;
const MAX_UNDO = 50;
const EXPIRE_MS = 7 * 24 * 3600 * 1000; // since the last access
const TOUCH_MS = 10 * 60 * 1000;         // how precisely the last access is recorded
const ID = /^[0-9a-f]{32}$/;
const fail = (message, code = 400) => Object.assign(new Error(message), { code });

/** Relative path with '/' separators, or null when the name is unusable. */
function cleanPath(name) {
  const parts = String(name).replace(/\\/g, '/').split('/').filter(p => p && p !== '.');
  if (!parts.length || parts.includes('..') || /[\0-\x1f]/.test(name)) return null;
  if (parts.includes('__MACOSX') || parts[parts.length - 1].startsWith('._')) return null;
  return parts.join('/');
}

class Workspace {
  constructor(file, data = {}) {
    this.file = file;
    this.files = new Map(Object.entries(data.files || {})); // rel -> {orig, text, enc, bom, crlf}
    this.undo = data.undo || [];                            // [{label, files: {rel: record | null}}]
    this.parsed = new Map();                                // rel -> SourceFile, reused while the text is the same
    this.listeners = new Set();                             // called with the new revision after every change
    this.rev = crypto.randomBytes(6).toString('hex');
  }

  save() {
    this._stale = true;
    this.rev = crypto.randomBytes(6).toString('hex');
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ files: Object.fromEntries(this.files), undo: this.undo }), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    for (const f of this.listeners) f(this.rev);
  }

  get project() {
    if (!this._project || this._stale) {
      const rels = [...this.files.keys()].sort((a, b) => a.localeCompare(b));
      this._project = Project.fromTexts('/', Object.fromEntries(rels.map(r => [r, this.files.get(r).text])), { files: this.parsed });
      this.parsed = new Map(this._project.files);
      this._stale = false;
    }
    return this._project;
  }

  /**
   * Parse what is not parsed yet, file by file, giving other requests a turn now and then.
   * progress({done, total, files, totalFiles}) counts characters and files.
   */
  async parse(progress) {
    const todo = [...this.files].filter(([rel, r]) => (this.parsed.get(rel) || {}).text !== r.text);
    const total = todo.reduce((a, [, r]) => a + r.text.length, 0);
    let done = 0, files = 0, last = Date.now();
    const report = () => progress({ done, total, files, totalFiles: todo.length });
    report();
    for (const [rel, { text }] of todo) {
      // another request may have parsed, replaced or removed it meanwhile
      const now = this.files.get(rel);
      if (now && now.text === text && (this.parsed.get(rel) || {}).text !== text) this.parsed.set(rel, new SourceFile(rel, text));
      done += text.length;
      files++;
      if (Date.now() - last > 40 || files === todo.length) {
        report();
        await new Promise(r => setImmediate(r));
        last = Date.now();
      }
    }
  }

  /** Replace records ({rel: record | null}) as one undoable change. */
  change(label, records) {
    const before = {};
    for (const [rel, rec] of Object.entries(records)) {
      before[rel] = this.files.get(rel) || null;
      if (rec) this.files.set(rel, rec); else this.files.delete(rel);
    }
    this.undo.push({ label, files: before });
    if (this.undo.length > MAX_UNDO) this.undo.shift();
    this.save();
  }

  setTexts(label, texts) {
    const records = {};
    for (const [rel, text] of Object.entries(texts)) {
      const rec = this.files.get(rel);
      if (!rec) throw fail(`${rel} がありません`, 404);
      if (!canEncode(text, rec.enc)) throw fail(`${rel} の文字コード（${rec.enc}）で表せない文字が含まれています`);
      records[rel] = { ...rec, text };
    }
    this.change(label, records);
  }

  undoLast() {
    const u = this.undo.pop();
    if (!u) throw fail('元に戻す操作がありません');
    for (const [rel, rec] of Object.entries(u.files)) if (rec) this.files.set(rel, rec); else this.files.delete(rel);
    this.save();
    return u.label;
  }

  /** items: [{rel, data: Buffer}]; ZIP files are expanded, anything that is not VHDL is skipped. */
  upload(items, overwrite) {
    const found = new Map();
    let skipped = 0, total = 0;
    const add = (name, data) => {
      const rel = cleanPath(name);
      if (!rel || !VHDL_EXT.test(rel)) { skipped++; return; }
      total += data.length;
      if (total > MAX_BYTES) throw fail('合計サイズが大きすぎます（64 MB まで）', 413);
      found.set(rel, Buffer.from(data));
    };
    for (const it of items) {
      if (!/\.zip$/i.test(it.rel)) { add(it.rel, it.data); continue; }
      let entries, size = 0;
      try {
        entries = unzipSync(it.data, { filter: f => {
          if (f.name.endsWith('/')) return false;
          if (!VHDL_EXT.test(f.name)) { skipped++; return false; }
          size += f.originalSize;
          if (size > MAX_BYTES) throw fail('ZIP の中身が大きすぎます（64 MB まで）', 413);
          return true;
        } });
      } catch (e) { throw e.code === 413 ? e : fail(`${it.rel} を展開できません: ${e.message}`); }
      for (const [name, data] of Object.entries(entries)) add(name, data);
    }
    if (!found.size) throw fail('VHDL ファイル（.vhd / .vhdl）が見つかりません');

    const records = {}, edited = [];
    let replaced = 0;
    for (const [rel, data] of found) {
      const d = decode(data);
      const old = this.files.get(rel);
      if (old) {
        if (old.text === d.text && old.orig === d.text) continue;
        replaced++;
        if (old.text !== old.orig) edited.push(rel);
      }
      records[rel] = { orig: d.text, text: d.text, enc: d.enc, bom: d.bom, crlf: d.crlf };
    }
    if (edited.length && !overwrite) return { needConfirm: edited };
    const n = Object.keys(records).length;
    if (n) this.change(`${n} ファイルのアップロード`, records);
    return { ok: true, count: found.size, replaced, skipped };
  }

  /** ASCII-only files that receive non-ASCII text follow the encoding used elsewhere in the project. */
  encodingOf(rec) {
    if (rec.enc) return rec.enc;
    const other = [...this.files.values()].find(r => r.enc && canEncode(rec.text, r.enc));
    return other ? other.enc : 'utf-8';
  }
  bytes(rel) {
    const rec = this.files.get(rel);
    if (!rec) throw fail(`${rel} がありません`, 404);
    return encode(rawText(rec.text, rec), this.encodingOf(rec));
  }
  changed() { return [...this.files].filter(([, r]) => r.text !== r.orig).map(([rel]) => rel); }

  zip(rels) { return Buffer.from(zipSync(Object.fromEntries(rels.map(r => [r, new Uint8Array(this.bytes(r))])))); }

  /** Patch from the uploaded state to the current state, in the encoding and line endings of each file. */
  patch() {
    return Buffer.concat(this.changed().sort().map(rel => {
      const r = this.files.get(rel);
      const p = Diff.createTwoFilesPatch(`a/${rel}`, `b/${rel}`, rawText(r.orig, r), rawText(r.text, r), '', '', { context: 3 });
      return encode(p.replace(/^=+\n/, ''), this.encodingOf(r));
    }));
  }
}

class Workspaces {
  constructor(dir) {
    this.dir = path.resolve(dir);
    this.open = new Map();
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.expire();
  }
  path(id) { return path.join(this.dir, `${id}.json`); }
  /** The workspace of a request; the modification time of its file records the last access. */
  get(id) {
    if (!ID.test(id || '')) return null;
    if (!this.open.has(id)) {
      let data;
      try { data = JSON.parse(fs.readFileSync(this.path(id), 'utf8')); } catch { return null; }
      this.open.set(id, new Workspace(this.path(id), data));
    }
    this.touch(id);
    return this.open.get(id);
  }
  touch(id, now = Date.now()) {
    const ws = this.open.get(id);
    if (now - (ws.accessed || 0) < TOUCH_MS) return;
    try { fs.utimesSync(this.path(id), now / 1000, now / 1000); ws.accessed = now; } catch { /* not saved yet */ }
  }
  create() {
    const id = crypto.randomBytes(16).toString('hex');
    const ws = new Workspace(this.path(id));
    this.open.set(id, ws);
    return { id, ws };
  }
  remove(id) {
    if (!ID.test(id || '')) return;
    const ws = this.open.get(id);
    this.open.delete(id);
    if (ws) for (const f of ws.listeners) f('');
    fs.rmSync(this.path(id), { force: true });
    fs.rmSync(`${this.path(id)}.tmp`, { force: true });
  }
  /** Delete workspaces that have not been accessed for a week; an open page counts as access. */
  expire(now = Date.now()) {
    for (const [id, ws] of this.open) if (ws.listeners.size) this.touch(id, now);
    for (const f of fs.readdirSync(this.dir)) {
      const id = f.replace(/\.json(\.tmp)?$/, '');
      if (!ID.test(id)) continue;
      const st = fs.statSync(path.join(this.dir, f), { throwIfNoEntry: false });
      if (!st || now - st.mtimeMs <= EXPIRE_MS) continue;
      if (f.endsWith('.tmp')) fs.rmSync(path.join(this.dir, f), { force: true }); else this.remove(id);
    }
  }
}

module.exports = { Workspace, Workspaces, cleanPath, fail };
