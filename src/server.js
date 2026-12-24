#!/usr/bin/env node
'use strict';
// HTTP server for the browser GUI.
//   node src/server.js [--port 33334] [--host 127.0.0.1] [--allow IP,...] [--data DIR]
// Files are uploaded from the browser; each browser has its own workspace (cookie).
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Diff = require('diff');
const { planMove, assocsOf } = require('./refactor');
const { Workspaces, fail } = require('./workspace');

const PUBLIC = path.join(__dirname, '..', 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };

function parseArgs(argv) {
  const o = { port: 33334, host: '127.0.0.1', data: path.join(__dirname, '..', 'data'), allow: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port' || a === '-p') o.port = Number(argv[++i]);
    else if (a === '--host') o.host = argv[++i];
    else if (a === '--allow') o.allow.push(...argv[++i].split(',').map(x => x.trim()).filter(Boolean));
    else if (a === '--help' || a === '-h') o.help = true;
    else if (a === '--data') o.data = path.resolve(argv[++i]);
    else { console.error(`不明な引数: ${a}（VHDL ファイルはブラウザからアップロードします）`); process.exit(1); }
  }
  return o;
}

const COOKIE = 'vhr_workspace';
const MAX_BODY = 96 * 1024 * 1024; // 64 MB of files as base64, with some margin

function hunksOf(rel, before, after) {
  const p = Diff.structuredPatch(rel, rel, before ?? '', after ?? '', '', '', { context: 3 });
  return p.hunks.map(h => ({ oldStart: h.oldStart, oldLines: h.oldLines, newStart: h.newStart, newLines: h.newLines, lines: h.lines }));
}

function computePlan(project, body) {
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
  return { after, diffs, errors, steps: r.steps, finalPath: r.finalPath };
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
    req.on('data', c => { size += c.length; if (size > MAX_BODY) { chunks.length = 0; reject(fail('アップロードが大きすぎます', 413)); } else chunks.push(c); });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (e) { reject(fail('invalid JSON')); }
    });
    req.on('error', reject);
  });
}

function sendFile(res, name, type, bytes) {
  res.writeHead(200, {
    'Content-Type': type, 'Content-Length': bytes.length, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16))}`,
  });
  res.end(bytes);
}

/** Entities / architectures defined in more than one place (e.g. the same file uploaded under two paths). */
function duplicates(project) {
  const seen = new Map();
  for (const f of project.files.values()) {
    for (const u of f.ast ? f.ast.units : []) {
      if (u.kind !== 'entity') continue;
      seen.set(u.name.lower, [...(seen.get(u.name.lower) || []), f.rel]);
    }
  }
  return [...seen].filter(([, files]) => files.length > 1).map(([name, files]) => ({ name, files }));
}

/** Changes when the GUI files change, so that open pages know they are outdated. */
function buildId() {
  const h = crypto.createHash('sha1');
  for (const f of fs.readdirSync(PUBLIC).sort()) h.update(f).update(fs.readFileSync(path.join(PUBLIC, f)));
  return h.digest('hex');
}

/** Server-sent events: the workspace revision now and after every change (any tab), and the GUI version. */
function events(req, res, ws, waiting) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
  const build = buildId();
  const push = rev => {
    if (!rev) waiting.add(push); // the workspace has been removed
    res.write(`data: ${JSON.stringify({ rev, build })}\n\n`);
  };
  if (ws) ws.listeners.add(push);
  push(ws ? ws.rev : '');
  const beat = setInterval(() => res.write(':\n\n'), 25000);
  res.on('close', () => { clearInterval(beat); waiting.delete(push); if (ws) ws.listeners.delete(push); });
}

function makeServer(spaces, allow = []) {
  const allowed = addr => {
    if (!allow.length) return true;
    const a = String(addr || '').replace(/^::ffff:/, '');
    return a === '127.0.0.1' || a === '::1' || allow.includes(a);
  };
  const waiting = new Set(); // event streams of browsers without a workspace
  // handlers get (workspace, query, body); only /api/project and /api/upload work without one
  const api = {
    'GET /api/project': ws => {
      if (!ws) return { rev: '', files: [], hierarchy: [], duplicates: [], canUndo: false, undoLabel: null };
      const p = ws.project;
      return {
        rev: ws.rev,
        files: [...p.files.values()].map(f => {
          const r = ws.files.get(f.rel);
          return { rel: f.rel, error: f.error, changed: r.text !== r.orig, lines: f.text.split('\n').length, enc: r.enc || 'ascii', crlf: r.crlf };
        }),
        hierarchy: p.hierarchy(),
        duplicates: duplicates(p),
        canUndo: ws.undo.length > 0,
        undoLabel: ws.undo.length ? ws.undo[ws.undo.length - 1].label : null,
      };
    },
    'POST /api/upload': (ws, q, body) => {
      if (!Array.isArray(body.files) || body.files.some(f => typeof f.rel !== 'string' || typeof f.b64 !== 'string')) throw fail('invalid upload');
      return ws.upload(body.files.map(f => ({ rel: f.rel, data: Buffer.from(f.b64, 'base64') })), !!body.overwrite);
    },
    'POST /api/remove': (ws, q, body) => {
      if (!ws.files.has(body.rel)) throw fail(`${body.rel} がありません`, 404);
      ws.change(`${body.rel} の削除`, { [body.rel]: null });
      return { ok: true };
    },
    'GET /api/file': (ws, q) => {
      const r = ws.files.get(q.get('rel'));
      if (!r) throw fail(`${q.get('rel')} がありません`, 404);
      return { rel: q.get('rel'), text: r.text };
    },
    'POST /api/file': (ws, q, body) => {
      const r = ws.files.get(body.rel);
      if (!r) throw fail(`${body.rel} がありません`, 404);
      if (body.base != null && body.base !== r.text) throw fail('このファイルは開いたあとに別の操作で変更されています。開き直してください', 409);
      if (typeof body.text !== 'string') throw fail('invalid text');
      if (r.text !== body.text) ws.setTexts(`${body.rel} の編集`, { [body.rel]: body.text });
      return { ok: true, error: ws.project.files.get(body.rel).error };
    },
    'GET /api/node': (ws, q) => nodeDetails(ws.project, q.get('path').split('/')),
    'POST /api/plan': (ws, q, body) => {
      const r = computePlan(ws.project, body);
      return { steps: r.steps.map(s => ({ ...s, ops: undefined })), diffs: r.diffs, errors: r.errors, finalPath: r.finalPath };
    },
    'POST /api/apply': (ws, q, body) => {
      const r = computePlan(ws.project, body);
      if (r.errors.length) throw fail('名前のエラーを解消してから適用してください');
      if (body.expect) {
        // the GUI sends the diffs it showed; refuse when the result would differ (changed in another tab)
        const key = ds => ds.map(d => d.rel + '\0' + d.unified).sort().join('\0');
        if (key(body.expect) !== key(r.diffs)) throw fail('表示中の差分と結果が異なります（別のタブで変更された可能性）。プレビューを更新してください', 409);
      }
      const changed = r.diffs.map(d => d.rel);
      ws.setTexts(`${body.src.join('/')} → ${body.dst.join('/')}`, Object.fromEntries(changed.map(rel => [rel, r.after[rel]])));
      return { ok: true, changed, finalPath: r.finalPath };
    },
    'POST /api/undo': ws => ({ ok: true, label: ws.undoLast() }),
  };
  const downloads = {
    'GET /download/file': (ws, q) => [q.get('rel').split('/').pop(), 'application/octet-stream', ws.bytes(q.get('rel'))],
    'GET /download/all.zip': ws => ['vhdl.zip', 'application/zip', ws.zip([...ws.files.keys()])],
    'GET /download/changed.zip': ws => ['vhdl-changed.zip', 'application/zip', ws.zip(ws.changed())],
    'GET /download/changes.patch': ws => ['vhdl-changes.patch', 'application/octet-stream', ws.patch()],
  };

  return http.createServer(async (req, res) => {
    if (!allowed(req.socket.remoteAddress)) { res.writeHead(403); return res.end('forbidden'); }
    try {
      const url = new URL(req.url, 'http://localhost');
      const key = `${req.method} ${url.pathname}`;
      const id = (new RegExp(`(?:^|;\\s*)${COOKIE}=([0-9a-f]{32})(?:;|$)`).exec(req.headers.cookie || '') || [])[1];
      if (key === 'GET /api/events') return events(req, res, spaces.get(id), waiting);
      if (key === 'GET /api/parse') { // progress as one JSON object per line
        const ws = spaces.get(id);
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
        if (ws) await ws.parse(p => res.write(JSON.stringify(p) + '\n'));
        return res.end();
      }
      if (api[key] || downloads[key] || key === 'POST /api/clear') {
        const body = req.method === 'POST' ? await readBody(req) : null;
        if (key === 'POST /api/clear') { spaces.remove(id); return send(res, 200, { ok: true }); }
        let ws = spaces.get(id);
        if (key === 'POST /api/upload' && !ws) {
          const made = spaces.create();
          ws = made.ws;
          res.setHeader('Set-Cookie', `${COOKIE}=${made.id}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${365 * 24 * 3600}`);
        }
        if (!ws && key !== 'GET /api/project') throw fail('アップロードされたファイルがありません', 404);
        if (downloads[key]) return sendFile(res, ...downloads[key](ws, url.searchParams));
        const result = api[key](ws, url.searchParams, body);
        // other tabs of this browser may have been waiting for its first upload
        if (key === 'POST /api/upload') for (const push of waiting) push('new');
        return send(res, 200, result);
      }
      if (req.method !== 'GET') return send(res, 404, { error: 'not found' });
      const abs = path.join(PUBLIC, path.normalize(url.pathname === '/' ? '/index.html' : decodeURIComponent(url.pathname)));
      if (!abs.startsWith(PUBLIC + path.sep) || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) return send(res, 404, { error: 'not found' });
      res.writeHead(200, { 'Content-Type': MIME[path.extname(abs)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
      fs.createReadStream(abs).pipe(res);
    } catch (e) {
      if (res.headersSent) return res.destroy();
      send(res, Number.isInteger(e.code) ? e.code : 500, { error: e.message });
    }
  });
}

if (require.main === module) {
  const o = parseArgs(process.argv.slice(2));
  if (o.help) {
    console.log([
      '使い方: node src/server.js [オプション]',
      '  --port N        待ち受けポート（既定 33334）',
      '  --host ADDR     待ち受けアドレス（既定 127.0.0.1。他のPCから使うなら 0.0.0.0）',
      '  --allow IP,...  接続を許可するクライアントIP（指定時はこれと localhost のみ許可）',
      '  --data DIR      アップロードされたファイルの保存先（既定 data/）',
    ].join('\n'));
    process.exit(0);
  }
  if (o.host !== '127.0.0.1' && o.host !== 'localhost' && !o.allow.length) {
    console.warn('警告: 誰でもアップロードできる状態で公開しています。--allow で接続元を制限できます');
  }
  const spaces = new Workspaces(o.data);
  setInterval(() => spaces.expire(), 24 * 3600 * 1000).unref();
  makeServer(spaces, o.allow).listen(o.port, o.host, () => {
    console.log(`vhdl-hierarchy-refactor: http://${o.host === '0.0.0.0' ? 'localhost' : o.host}:${o.port}/`);
  });
}

module.exports = { makeServer };
