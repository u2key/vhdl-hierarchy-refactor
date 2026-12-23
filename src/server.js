#!/usr/bin/env node
'use strict';
// HTTP server for the browser GUI.
//   node src/server.js [project-dir] [--port 33334] [--host 127.0.0.1]
const http = require('http');
const fs = require('fs');
const path = require('path');
const Diff = require('diff');
const { Project } = require('./project');
const { planMove } = require('./refactor');

const PUBLIC = path.join(__dirname, '..', 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };

function parseArgs(argv) {
  const o = { port: 33334, host: '127.0.0.1', root: process.cwd(), allow: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port' || a === '-p') o.port = Number(argv[++i]);
    else if (a === '--host') o.host = argv[++i];
    else if (a === '--allow') o.allow.push(...argv[++i].split(',').map(x => x.trim()).filter(Boolean));
    else if (a === '--help' || a === '-h') o.help = true;
    else o.root = path.resolve(a);
  }
  return o;
}

class State {
  constructor(root) { this.setRoot(root); }
  setRoot(root) {
    const st = fs.statSync(root);
    if (!st.isDirectory()) throw new Error(`${root} はディレクトリではありません`);
    this.root = path.resolve(root);
    this.undo = [];
  }
  load() { return Project.load(this.root); }
  abs(rel) {
    const a = path.resolve(this.root, rel);
    if (a !== this.root && !a.startsWith(this.root + path.sep)) throw new Error('プロジェクト外のパスです');
    return a;
  }
}

function hunksOf(rel, before, after) {
  const p = Diff.structuredPatch(rel, rel, before ?? '', after ?? '', '', '', { context: 3 });
  return p.hunks.map(h => ({ oldStart: h.oldStart, oldLines: h.oldLines, newStart: h.newStart, newLines: h.newLines, lines: h.lines }));
}

function computePlan(state, body) {
  const project = state.load();
  const r = planMove(project, body.src, body.dst, body.overrides || {}, body.options || {});
  const before = project.texts();
  const after = r.project.texts();
  const diffs = [];
  for (const rel of Object.keys(after)) {
    if (before[rel] === after[rel]) continue;
    const unified = Diff.createTwoFilesPatch(`a/${rel}`, `b/${rel}`, before[rel], after[rel], '', '', { context: 3 });
    diffs.push({ rel, hunks: hunksOf(rel, before[rel], after[rel]), unified });
  }
  const errors = r.steps.flatMap(s => s.errors);
  return { project, before, after, diffs, errors, steps: r.steps, finalPath: r.finalPath };
}

function nodeDetails(project, parts) {
  const { arch, chain } = project.resolvePath(parts);
  const last = chain[chain.length - 1];
  const ent = arch ? arch.entity : null;
  const out = {
    path: parts,
    entity: ent ? ent.name : null,
    arch: arch ? arch.name : null,
    file: arch ? arch.file.rel : null,
    entityFile: ent ? ent.file.rel : null,
    entityLine: ent ? ent.file.lineOf(ent.node.start) : null,
    archLine: arch ? arch.file.lineOf(arch.node.start) : null,
    ports: ent ? ent.ports.map(p => ({ name: p.name, mode: p.mode, type: p.typeText })) : [],
    generics: ent ? ent.generics.map(g => ({ name: g.name, type: g.typeText, default: g.defaultText })) : [],
    signals: arch ? [...arch.signals.values()].map(s => ({ name: s.name, type: s.typeText })) : [],
    instances: arch ? arch.allInstances().length : 0,
  };
  if (last.inst) {
    const { assocsOf } = require('./refactor');
    const { assocs } = assocsOf(project, last.parentArch, last.inst);
    out.instance = {
      label: last.inst.label.name,
      file: last.parentArch.file.rel,
      line: last.parentArch.file.lineOf(last.inst.label.start),
      parent: `${last.parentArch.entityName}(${last.parentArch.name})`,
      assocs: assocs.map(a => ({ map: a.map, formal: a.formalInfo ? a.formalInfo.name : a.formal, mode: a.formalInfo ? a.formalInfo.mode : null, actual: a.actualText })),
    };
  }
  return out;
}

function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', c => { size += c.length; if (size > 64 * 1024 * 1024) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (e) { reject(new Error('invalid JSON')); }
    });
    req.on('error', reject);
  });
}

function makeServer(state, allow = []) {
  const allowed = addr => {
    if (!allow.length) return true;
    const a = String(addr || '').replace(/^::ffff:/, '');
    return a === '127.0.0.1' || a === '::1' || allow.includes(a);
  };
  const api = {
    'GET /api/project': () => {
      const p = state.load();
      return {
        root: state.root,
        files: [...p.files.values()].map(f => ({ rel: f.rel, error: f.error })),
        hierarchy: p.hierarchy(),
        canUndo: state.undo.length > 0,
        undoLabel: state.undo.length ? state.undo[state.undo.length - 1].label : null,
      };
    },
    'GET /api/file': (q) => {
      const rel = q.get('rel');
      return { rel, text: fs.readFileSync(state.abs(rel), 'utf8') };
    },
    'POST /api/file': (q, body) => {
      const abs = state.abs(body.rel);
      const old = fs.readFileSync(abs, 'utf8');
      if (body.base != null && body.base !== old) throw Object.assign(new Error('ファイルがディスク上で変更されています。再読込してください'), { code: 409 });
      if (old !== body.text) {
        fs.writeFileSync(abs, body.text);
        state.undo.push({ label: `${body.rel} の編集`, files: { [body.rel]: { before: old, after: body.text } } });
      }
      const f = state.load().files.get(body.rel);
      return { ok: true, error: f ? f.error : null };
    },
    'GET /api/node': (q) => nodeDetails(state.load(), q.get('path').split('/')),
    'POST /api/open': (q, body) => {
      state.setRoot(path.resolve(body.root.replace(/^~(?=$|\/)/, process.env.HOME || '~')));
      return { ok: true, root: state.root };
    },
    'POST /api/plan': (q, body) => {
      const r = computePlan(state, body);
      return { steps: r.steps.map(s => ({ ...s, ops: undefined, opCount: s.ops.length })), diffs: r.diffs, errors: r.errors, finalPath: r.finalPath };
    },
    'POST /api/apply': (q, body) => {
      const r = computePlan(state, body);
      if (r.errors.length) throw Object.assign(new Error('名前のエラーを解消してから適用してください'), { code: 400 });
      if (body.expect) {
        // the GUI sends the diffs it showed; refuse when the result would differ (files changed meanwhile)
        const shown = body.expect.map(d => d.rel + '\0' + d.unified).sort().join('\0');
        const now = r.diffs.map(d => d.rel + '\0' + d.unified).sort().join('\0');
        if (shown !== now) throw Object.assign(new Error('表示中の差分と結果が異なります（ファイルが変更された可能性）。プレビューを更新してください'), { code: 409 });
      }
      const files = {};
      for (const d of r.diffs) {
        const abs = state.abs(d.rel);
        files[d.rel] = { before: r.before[d.rel], after: r.after[d.rel] };
        fs.writeFileSync(abs, r.after[d.rel]);
      }
      const label = `${body.src.join('/')} → ${body.dst.join('/')}`;
      state.undo.push({ label, files });
      return { ok: true, changed: Object.keys(files), finalPath: r.finalPath };
    },
    'POST /api/undo': () => {
      const u = state.undo.pop();
      if (!u) throw Object.assign(new Error('元に戻す操作がありません'), { code: 400 });
      const conflicts = Object.entries(u.files).filter(([rel, f]) => fs.readFileSync(state.abs(rel), 'utf8') !== f.after).map(([rel]) => rel);
      if (conflicts.length) {
        state.undo.push(u);
        throw Object.assign(new Error(`適用後に変更されたファイルがあるため戻せません: ${conflicts.join(', ')}`), { code: 409 });
      }
      for (const [rel, f] of Object.entries(u.files)) fs.writeFileSync(state.abs(rel), f.before);
      return { ok: true, label: u.label, restored: Object.keys(u.files) };
    },
  };

  return http.createServer(async (req, res) => {
    if (!allowed(req.socket.remoteAddress)) { res.writeHead(403); return res.end('forbidden'); }
    const url = new URL(req.url, 'http://localhost');
    const key = `${req.method} ${url.pathname}`;
    try {
      if (api[key]) {
        const body = req.method === 'POST' ? await readBody(req) : null;
        return send(res, 200, await api[key](url.searchParams, body));
      }
      if (req.method !== 'GET') return send(res, 404, { error: 'not found' });
      let rel = decodeURIComponent(url.pathname);
      if (rel === '/') rel = '/index.html';
      const abs = path.join(PUBLIC, path.normalize(rel));
      if (!abs.startsWith(PUBLIC + path.sep) || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) return send(res, 404, { error: 'not found' });
      res.writeHead(200, { 'Content-Type': MIME[path.extname(abs)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
      fs.createReadStream(abs).pipe(res);
    } catch (e) {
      send(res, e.code && Number.isInteger(e.code) ? e.code : 500, { error: e.message });
    }
  });
}

if (require.main === module) {
  const o = parseArgs(process.argv.slice(2));
  if (o.help) {
    console.log([
      '使い方: node src/server.js [プロジェクトディレクトリ] [オプション]',
      '  --port N        待ち受けポート（既定 33334）',
      '  --host ADDR     待ち受けアドレス（既定 127.0.0.1。他のPCから使うなら 0.0.0.0）',
      '  --allow IP,...  接続を許可するクライアントIP（指定時はこれと localhost のみ許可）',
    ].join('\n'));
    process.exit(0);
  }
  const state = new State(o.root);
  if (o.host !== '127.0.0.1' && o.host !== 'localhost' && !o.allow.length) {
    console.warn('警告: ファイルを書き換えられるサーバを外部に公開しています。--allow で接続元を制限してください');
  }
  makeServer(state, o.allow).listen(o.port, o.host, () => {
    console.log(`vhdl-hierarchy-refactor: http://${o.host === '0.0.0.0' ? 'localhost' : o.host}:${o.port}/  (project: ${state.root})`);
  });
}

module.exports = { makeServer, State, computePlan };
