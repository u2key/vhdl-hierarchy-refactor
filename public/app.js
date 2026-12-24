'use strict';
// Browser GUI for vhdl-hierarchy-refactor.

const $ = sel => document.querySelector(sel);
const S = {
  project: null,
  nodes: new Map(),      // id -> hierarchy node
  selected: null,        // node id
  collapsed: new Set(),
  src: null,             // path array
  dst: null,             // path array
  overrides: {},
  plan: null,
  planSeq: 0,
  planTimer: null,
  dragId: null,
  file: null,            // {rel, base}
  pending: 0,            // running requests
  busy: 0,               // running changes (upload, apply, ...)
  remoteRev: null,       // newest revision announced by the server
  build: null,           // version of the GUI files this page was loaded with
  events: null,
};

const ACTION_LABEL = {
  'reuse-port': '既存ポートを再利用', 'move-signal': '信号を移動', 'new-port': 'ポート追加', 'export-port': 'ポート＋信号追加',
  'connect-through': '接続先に直結', 'substitute': '値に置換', 'unconnected': '未接続', 'new-signal': '信号追加',
  'new-generic': 'ジェネリック追加', 'reuse-generic': 'ジェネリック再利用', 'copy-constant': '定数をコピー', 'reuse-constant': '定数を再利用',
};
const CLS_LABEL = { port: 'ポート', signal: '信号', generic: 'ジェネリック', constant: '定数' };

// ---------------------------------------------------------------- helpers
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, v);
  }
  for (const c of children.flat(Infinity)) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

async function api(method, url, body) {
  S.pending++;
  // quick requests should not flicker
  const timer = setTimeout(() => { $('#progress').hidden = $('#spinner').hidden = false; }, 150);
  try {
    let res;
    try {
      res = await fetch(url, {
        method, headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined,
      });
    } catch { throw new Error('サーバに接続できません'); }
    const data = await res.json().catch(() => ({ error: res.statusText }));
    if (!res.ok) throw new Error(data.error || res.statusText);
    return data;
  } finally {
    clearTimeout(timer);
    if (!--S.pending) $('#progress').hidden = $('#spinner').hidden = true;
  }
}

/** Run a change (including the redraw that follows it) with the page covered by a "working" message. */
async function busy(message, fn) {
  S.busy++;
  $('#busy-text').textContent = message;
  if (S.busy === 1) hideBar();
  const timer = setTimeout(() => { $('#busy').hidden = false; }, 150);
  try { return await fn(); } catch (e) { status(e.message, 'error'); } finally {
    clearTimeout(timer);
    if (!--S.busy) { $('#busy').hidden = true; sync(); }
  }
}

function hideBar() {
  $('#busy-bar').hidden = $('#busy-detail').hidden = true;
  $('#busy-percent').textContent = '';
}

/** Progress in the "working" message: ratio 0..1. */
function progress(message, ratio, detail) {
  const pc = Math.round(Math.min(1, ratio) * 100);
  $('#busy-text').textContent = message;
  $('#busy-bar').hidden = $('#busy-detail').hidden = false;
  $('#busy-bar').setAttribute('aria-valuenow', pc);
  $('#busy-bar').firstElementChild.style.width = `${pc}%`;
  $('#busy-percent').textContent = `${pc}%`;
  $('#busy-detail').textContent = detail;
}

/** Have the server parse new files, following its progress; the bar runs from `from` to 100 %. */
async function parseFiles(from = 0) {
  let res;
  try { res = await fetch('api/parse'); } catch { throw new Error('サーバに接続できません'); }
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || res.statusText);
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    const lines = (buf + value).split('\n');
    buf = lines.pop();
    const p = lines.length && JSON.parse(lines[lines.length - 1]);
    if (p && (p.totalFiles > 1 || from)) progress('VHDL を解析しています…', from + (1 - from) * (p.total ? p.done / p.total : 1), `${p.files} / ${p.totalFiles} ファイル`);
  }
}

/** POST /api/upload with progress of the transfer (fetch does not report it). */
function sendUpload(body, onProgress) {
  return new Promise((ok, ng) => {
    const x = new XMLHttpRequest();
    x.open('POST', 'api/upload');
    x.setRequestHeader('Content-Type', 'application/json');
    x.upload.onprogress = ev => { if (ev.lengthComputable) onProgress(ev.loaded, ev.total); };
    x.onerror = () => ng(new Error('サーバに接続できません'));
    x.onload = () => {
      let data;
      try { data = JSON.parse(x.responseText); } catch { data = { error: x.statusText }; }
      if (x.status === 200) ok(data); else ng(new Error(data.error || x.statusText));
    };
    x.send(JSON.stringify(body));
  });
}

// ---------------------------------------------------------------- automatic update
/** The server announces every change of the workspace, also those made in another tab. */
function connect() {
  if (S.events) S.events.close();
  S.events = null;
  if (document.hidden) return; // browsers allow only six connections per server; reconnected when shown again
  const es = S.events = new EventSource('api/events');
  es.onmessage = ev => {
    const { rev, build } = JSON.parse(ev.data);
    if (S.offline) { S.offline = false; status('サーバに再接続しました', 'ok'); }
    S.remoteRev = rev;
    if (S.build && S.build !== build) S.outdated = true;
    S.build = build;
    sync();
  };
  es.onerror = () => {
    if (S.events !== es) return;
    S.offline = true;
    status('サーバに接続できません。再接続を待っています…', 'error');
    if (es.readyState === EventSource.CLOSED) setTimeout(() => { if (S.events === es) connect(); }, 3000);
  };
}

async function sync() {
  if (S.busy || S.remoteRev === null) return;
  if (S.outdated && !(S.file && S.file.dirty) && !S.src) { location.reload(); return; }
  if (S.project && S.remoteRev === S.project.rev) return;
  S.busy++;
  try {
    await loadProject();
    connect(); // the workspace may be a new one
    if (S.src && (!S.nodes.has(idOf(S.src)) || (S.dst && !validDrop(idOf(S.src), idOf(S.dst))))) cancelMove();
    else if (S.src && S.dst) schedulePlan(0);
  } catch (e) { status(e.message, 'error'); } finally { S.busy--; }
}

function status(msg, kind = '') {
  const el = $('#status');
  el.textContent = msg;
  el.className = kind;
}

const pathOf = id => id.split('/');
const idOf = p => p.join('/');
const isPrefix = (a, b) => a.length <= b.length && a.every((x, i) => x.toLowerCase() === b[i].toLowerCase());

// ---------------------------------------------------------------- project / tree
async function loadProject(keepSelection = true, parseFrom = 0) {
  await parseFiles(parseFrom);
  const p = await api('GET', '/api/project');
  S.project = p;
  S.nodes.clear();
  const walk = n => { S.nodes.set(n.id, n); n.children.forEach(walk); };
  p.hierarchy.forEach(walk);
  $('#undo').disabled = !p.canUndo;
  $('#undo').title = p.undoLabel ? `元に戻す: ${p.undoLabel}` : '';
  if (!keepSelection || (S.selected && !S.nodes.has(S.selected))) S.selected = null;
  renderTree();
  renderFileErrors();
  renderFileSelect();
  renderFiles();
  renderMoveForm();
  await refreshEditor();
  if (S.selected) showDetails(S.selected); else $('#details').replaceChildren();
  const nErr = p.files.filter(f => f.error).length;
  status(!p.files.length ? '' : `${p.files.length} ファイル${nErr ? `（解析エラー ${nErr}）` : ''}`, nErr ? 'error' : '');
}

function renderFileErrors() {
  const errs = S.project.files.filter(f => f.error);
  $('#file-errors').replaceChildren(...errs.map(f => h('div', {}, h('a', { href: '#', onclick: ev => { ev.preventDefault(); openFile(f.rel); } }, f.rel), ': ', f.error)),
    ...S.project.duplicates.map(d => h('div', {}, `エンティティ ${d.name} が複数のファイルにあります: ${d.files.join(', ')}`)));
}

function validDrop(srcId, targetId) {
  if (!srcId || !targetId) return false;
  const t = S.nodes.get(targetId);
  if (!t || !t.arch || t.nested || t.recursive) return false;
  const src = pathOf(srcId), dst = pathOf(targetId);
  if (isPrefix(src, dst)) return false;              // itself or its subtree
  if (idOf(src.slice(0, -1)).toLowerCase() === targetId.toLowerCase()) return false; // already there
  return true;
}

function renderTree() {
  const q = $('#filter').value.trim().toLowerCase();
  const matches = n => !q || (n.label || '').toLowerCase().includes(q) || (n.entity || '').toLowerCase().includes(q) || n.children.some(matches);
  const mk = n => {
    if (!matches(n)) return null;
    const hasKids = n.children.length > 0;
    const open = q || !S.collapsed.has(n.id);
    const cls = ['row'];
    if (S.selected === n.id) cls.push('selected');
    if (S.src && idOf(S.src) === n.id) cls.push('is-src');
    if (S.dst && idOf(S.dst) === n.id) cls.push('is-dst');
    if (n.label && !n.resolved) cls.push('unresolved');
    const row = h('div', {
      class: cls.join(' '), draggable: n.movable ? 'true' : null, dataset: { id: n.id },
      title: `${n.file || ''}${n.line ? ':' + n.line : ''}`,
      onclick: () => select(n.id),
      ondragstart: ev => { S.dragId = n.id; ev.dataTransfer.effectAllowed = 'move'; ev.dataTransfer.setData('text/plain', n.id); markDrops(); },
      ondragend: () => { S.dragId = null; clearDrops(); },
      ondragover: ev => { if (validDrop(S.dragId, n.id)) { ev.preventDefault(); ev.dataTransfer.dropEffect = 'move'; } },
      ondrop: ev => { ev.preventDefault(); const sid = S.dragId; clearDrops(); if (validDrop(sid, n.id)) startMove(pathOf(sid), pathOf(n.id)); },
    },
      h('span', { class: 'tw', onclick: ev => { ev.stopPropagation(); if (S.collapsed.has(n.id)) S.collapsed.delete(n.id); else S.collapsed.add(n.id); renderTree(); } },
        hasKids ? (open ? '▾' : '▸') : ''),
      n.label ? [h('span', { class: 'lbl' }, n.label), h('span', { class: 'ent' }, ': ' + (n.entity || n.unit || '?'))]
        : h('span', { class: 'lbl' }, `${n.entity} (${n.arch})`),
      n.nested ? h('span', { class: 'tag', title: `${n.container} の中` }, n.container) : null,
      n.label && !n.resolved ? h('span', { class: 'tag' }, '未解決') : null,
    );
    const li = h('li', {}, row);
    if (hasKids && open) {
      const ul = h('ul', {}, n.children.map(mk));
      li.append(ul);
    }
    return li;
  };
  $('#tree').replaceChildren(h('ul', {}, S.project.hierarchy.map(mk)));
}

function markDrops() {
  for (const row of document.querySelectorAll('.tree .row')) {
    row.classList.toggle('drop-ok', validDrop(S.dragId, row.dataset.id));
    row.classList.toggle('drop-ng', row.dataset.id !== S.dragId && !validDrop(S.dragId, row.dataset.id));
  }
}
function clearDrops() { for (const row of document.querySelectorAll('.tree .row')) row.classList.remove('drop-ok', 'drop-ng'); }

async function select(id) {
  S.selected = id;
  renderTree();
  showDetails(id);
}

async function showDetails(id) {
  const n = S.nodes.get(id);
  if (!n) return;
  const box = $('#details');
  if (!n.arch) {
    box.replaceChildren(h('div', {}, h('h3', {}, n.label || n.entity), h('div', { class: 'meta' }, `${n.unit || n.entity} の定義（アーキテクチャ）が見つかりません`),
      n.movable ? h('div', { class: 'btns' }, h('button', { onclick: () => setSrc(pathOf(id)) }, '移動元にする')) : null));
    return;
  }
  let d;
  try { d = await api('GET', `/api/node?path=${encodeURIComponent(id)}`); } catch (e) { box.textContent = e.message; return; }
  if (S.selected !== id) return;
  const link = (rel, line) => h('a', { onclick: () => openFile(rel, line) }, `${rel}:${line}`);
  box.replaceChildren(h('div', {},
    h('h3', {}, n.label ? `${n.label} : ${d.entity}(${d.arch})` : `${d.entity}(${d.arch})`),
    h('div', { class: 'meta' },
      d.instance ? [h('div', {}, 'インスタンス ', link(d.instance.file, d.instance.line))] : null,
      h('div', {}, 'エンティティ ', link(d.entityFile, d.entityLine)),
      h('div', {}, 'アーキテクチャ ', link(d.file, d.archLine))),
    h('div', { class: 'btns' },
      n.movable ? h('button', { onclick: () => setSrc(pathOf(id)) }, '移動元にする') : null,
      S.src && validDrop(idOf(S.src), id) ? h('button', { onclick: () => startMove(S.src, pathOf(id)) }, '移動先にする') : null),
    d.generics.length ? [h('div', { class: 'sec' }, 'ジェネリック'), h('table', {}, d.generics.map(g => h('tr', {}, h('td', {}, g.name), h('td', {}, g.type), h('td', {}, g.default ? ':= ' + g.default : ''))))] : null,
    d.instance ? [h('div', { class: 'sec' }, `接続（${d.instance.parent} 内）`),
      h('table', {}, d.instance.assocs.map(a => h('tr', {}, h('td', {}, a.formal || '?'), h('td', {}, a.mode || (a.map === 'generic' ? 'generic' : '')), h('td', {}, '=> ' + a.actual))))]
      : [h('div', { class: 'sec' }, 'ポート'), h('table', {}, d.ports.map(p => h('tr', {}, h('td', {}, p.name), h('td', {}, p.mode), h('td', {}, p.type))))],
  ));
}

// ---------------------------------------------------------------- move planning
function setSrc(path) {
  S.src = path;
  S.dst = null;
  S.overrides = {};
  S.plan = null;
  const label = path[path.length - 1];
  $('#abbr').value = '';
  $('#abbr').placeholder = label.replace(/^(u|i|inst|ins)_/i, '');
  switchTab('move');
  renderMoveForm();
  renderTree();
  status(`移動先をツリーから選ぶか、移動先リストから指定してください`);
}

function startMove(src, dst) {
  if (!S.src || idOf(S.src) !== idOf(src)) setSrc(src);
  S.dst = dst;
  S.overrides = {};
  renderMoveForm();
  renderTree();
  schedulePlan(0);
}

function cancelMove() {
  clearTimeout(S.planTimer);
  S.planSeq++; // ignore a plan that is still being computed
  $('#plan-busy').hidden = true;
  $('#steps').classList.remove('stale');
  $('#diffs').classList.remove('stale');
  S.src = S.dst = S.plan = null;
  S.overrides = {};
  renderMoveForm();
  renderTree();
}

function renderMoveForm() {
  const any = S.project && S.project.files.length > 0;
  $('#upload-empty').hidden = !S.project || any;
  $('#move-empty').hidden = !any || !!S.src;
  $('#move-panel').hidden = !S.src;
  if (!S.src) return;
  $('#src-path').textContent = idOf(S.src);
  const sel = $('#dst-select');
  const opts = [h('option', { value: '' }, '— 移動先を選択 —')];
  for (const [id, n] of S.nodes) {
    if (!validDrop(idOf(S.src), id)) continue;
    opts.push(h('option', { value: id, selected: S.dst && idOf(S.dst) === id }, `${id}  [${n.entity}]`));
  }
  sel.replaceChildren(...opts);
  if (!S.dst) {
    $('#steps').replaceChildren();
    $('#diffs').replaceChildren();
    $('#plan-error').hidden = true;
    $('#apply').disabled = true;
  }
}

function options() {
  return {
    abbr: $('#abbr').value.trim(),
    removeUnused: $('#opt-remove-unused').checked,
    addUse: $('#opt-add-use').checked,
  };
}

function schedulePlan(delay = 350) {
  clearTimeout(S.planTimer);
  $('#apply').disabled = true; // until the preview matches the input again
  S.planTimer = setTimeout(runPlan, delay);
}

async function runPlan() {
  if (!S.src || !S.dst) return;
  const seq = ++S.planSeq;
  $('#apply').disabled = true;
  const timer = setTimeout(() => {
    if (seq !== S.planSeq) return;
    $('#plan-busy').hidden = false;
    $('#steps').classList.add('stale');
    $('#diffs').classList.add('stale');
  }, 150);
  try {
    const plan = await api('POST', '/api/plan', { src: S.src, dst: S.dst, overrides: S.overrides, options: options() });
    if (seq !== S.planSeq) return;
    S.plan = plan;
    $('#plan-error').hidden = true;
    renderPlan();
    const nWarn = plan.steps.reduce((a, s) => a + s.warnings.length, 0);
    if (plan.errors.length) status(`名前のエラーが ${plan.errors.length} 件あります`, 'error');
    else status(`${plan.steps.length} 段階・${plan.diffs.length} ファイルを変更${nWarn ? `（注意 ${nWarn} 件）` : ''}`);
    $('#apply').disabled = plan.errors.length > 0 || plan.diffs.length === 0;
  } catch (e) {
    if (seq !== S.planSeq) return;
    S.plan = null;
    $('#plan-error').hidden = false;
    $('#plan-error').textContent = e.message;
    $('#steps').replaceChildren();
    $('#diffs').replaceChildren();
    status('移動できません', 'error');
  } finally {
    clearTimeout(timer);
    if (seq === S.planSeq) {
      $('#plan-busy').hidden = true;
      $('#steps').classList.remove('stale');
      $('#diffs').classList.remove('stale');
    }
  }
}

function setOverride(step, id, field, value) {
  const o = S.overrides[step] || (S.overrides[step] = { nets: {} });
  if (id === null) { if (value) o[field] = value; else delete o[field]; }
  else {
    const n = o.nets[id] || (o.nets[id] = {});
    if (value === '' || value === false || value == null) delete n[field]; else n[field] = value;
  }
  schedulePlan();
}

function checkBadges(checks) {
  return (checks || []).map(c => h('div', { class: `chk ${c.level}` }, c.level === 'error' ? '✖ ' : '↻ ', c.message));
}

function renderPlan() {
  // keep focus and caret while re-rendering editable fields
  const act = document.activeElement;
  const focusKey = act && act.dataset ? act.dataset.key : null;
  const caret = focusKey && act.selectionStart != null ? [act.selectionStart, act.selectionEnd] : null;

  const steps = S.plan.steps.map(step => {
    const ov = S.overrides[step.index] || { nets: {} };
    const labelChecks = step.checks.filter(c => c.target === 'label');
    const labelBad = labelChecks.some(c => c.level === 'error');
    const showPort = step.nets.some(n => (n.fields || []).includes('portName'));
    const rows = step.nets.map(net => {
      const nov = (ov.nets && ov.nets[net.id]) || {};
      const bad = (net.checks || []).some(c => c.level === 'error');
      const renamed = (net.checks || []).some(c => c.level === 'renamed');
      const key = f => `${step.index}:${net.id}:${f}`;
      const text = (f, val) => h('input', {
        type: 'text', value: nov[f] ?? val ?? '', dataset: { key: key(f) }, spellcheck: 'false',
        class: f === 'name' || f === 'portName' ? (bad ? 'bad' : renamed ? 'renamed' : null) : null,
        oninput: ev => setOverride(step.index, net.id, f, ev.target.value.trim()),
      });
      const fields = net.fields || [];
      return h('tr', {},
        h('td', { class: 'mono' }, net.name, h('div', { class: 'cls' }, CLS_LABEL[net.cls] || net.cls, net.dir ? ` / ${net.dir}` : '')),
        h('td', {}, h('span', { class: `action ${net.action}` }, ACTION_LABEL[net.action] || net.action),
          fields.includes('forceNew') ? h('div', { class: 'chk nowrap' }, h('label', {}, h('input', {
            type: 'checkbox', checked: !!nov.forceNew, dataset: { key: key('forceNew') },
            onchange: ev => setOverride(step.index, net.id, 'forceNew', ev.target.checked),
          }), ' 新しいポートにする')) : null),
        h('td', {}, fields.includes('name') ? text('name', net.newName) : h('code', {}, net.newName ?? ''), checkBadges(net.checks)),
        showPort ? h('td', {}, fields.includes('portName') ? text('portName', net.portName) : null) : null,
        h('td', {}, fields.includes('mode') ? h('select', {
          dataset: { key: key('mode') }, onchange: ev => setOverride(step.index, net.id, 'mode', ev.target.value),
        }, ['in', 'out', 'inout', 'buffer'].map(m => h('option', { value: m, selected: (nov.mode || net.mode) === m }, m))) : (net.mode ? h('code', {}, net.mode) : null)),
        h('td', {}, fields.includes('type') ? text('type', net.type) : (net.type ? h('code', {}, net.type) : null)),
        h('td', { class: 'note' }, net.note || ''),
      );
    });
    return h('div', { class: 'step' },
      h('div', { class: 'step-head' },
        h('span', { class: 'num' }, `${step.index + 1}`),
        h('span', { class: 'title' }, step.title),
        h('span', { class: 'files' }, step.src.file === step.dst.file ? step.src.file : `${step.src.file} → ${step.dst.file}`),
        h('span', { class: 'label-edit' }, 'ラベル', h('input', {
          type: 'text', value: ov.label ?? step.label, dataset: { key: `${step.index}::label` }, spellcheck: 'false',
          class: labelBad ? 'bad' : labelChecks.length ? 'renamed' : null,
          oninput: ev => setOverride(step.index, null, 'label', ev.target.value.trim()),
        }))),
      labelChecks.length ? h('div', { class: 'step-empty' }, checkBadges(labelChecks)) : null,
      rows.length ? h('table', { class: 'nets' },
        h('tr', {}, ['接続', '処理', '新しい名前', showPort ? 'ポート名' : null, 'モード', '型', '説明'].filter(Boolean).map(t => h('th', {}, t))), rows)
        : h('div', { class: 'step-empty' }, '配線の変更はありません'),
      step.warnings.length ? h('div', { class: 'step-warn' }, h('ul', {}, step.warnings.map(w => h('li', {}, w)))) : null,
    );
  });
  $('#steps').replaceChildren(...steps);
  renderDiffs();

  if (focusKey) {
    const el = document.querySelector(`[data-key="${CSS.escape(focusKey)}"]`);
    if (el) { el.focus(); if (caret && el.setSelectionRange) try { el.setSelectionRange(caret[0], caret[1]); } catch { /* select */ } }
  }
}

function renderDiffs() {
  const files = S.plan.diffs.map(d => {
    let add = 0, del = 0;
    const rows = [];
    for (const hk of d.hunks) {
      rows.push(h('tr', { class: 'hunk' }, h('td', { colspan: 4 }, `@@ -${hk.oldStart},${hk.oldLines} +${hk.newStart},${hk.newLines} @@`)));
      let o = hk.oldStart, n = hk.newStart;
      for (const line of hk.lines) {
        const sign = line[0], body = line.slice(1);
        if (sign === '\\') continue;
        if (sign === '+') { add++; rows.push(h('tr', { class: 'add' }, h('td', { class: 'ln' }, ''), h('td', { class: 'ln' }, n++), h('td', { class: 'sign' }, '+'), h('td', { class: 'code' }, body))); }
        else if (sign === '-') { del++; rows.push(h('tr', { class: 'del' }, h('td', { class: 'ln' }, o++), h('td', { class: 'ln' }, ''), h('td', { class: 'sign' }, '-'), h('td', { class: 'code' }, body))); }
        else rows.push(h('tr', {}, h('td', { class: 'ln' }, o++), h('td', { class: 'ln' }, n++), h('td', { class: 'sign' }, ''), h('td', { class: 'code' }, body)));
      }
    }
    const box = h('div', { class: 'diff-file' },
      h('div', { class: 'fh', onclick: () => box.classList.toggle('collapsed') }, h('span', {}, d.rel), h('span', { class: 'stat-add' }, `+${add}`), h('span', { class: 'stat-del' }, `-${del}`)),
      h('table', { class: 'diff' }, rows));
    return box;
  });
  $('#diffs').replaceChildren(...(files.length ? files : [h('div', { class: 'empty' }, '変更はありません')]));
}

async function applyPlan() {
  if (!S.plan) return;
  $('#apply').disabled = true;
  await busy('移動を適用しています…', async () => {
    let r;
    try {
      r = await api('POST', '/api/apply', { src: S.src, dst: S.dst, overrides: S.overrides, options: options(), expect: S.plan.diffs.map(d => ({ rel: d.rel, unified: d.unified })) });
    } catch (e) { $('#apply').disabled = false; throw e; }
    cancelMove();
    S.selected = idOf(r.finalPath);
    for (let i = 1; i < r.finalPath.length; i++) S.collapsed.delete(idOf(r.finalPath.slice(0, i))); // show where it went
    await loadProject();
    status(`適用しました: ${r.changed.join(', ')}（「ファイル」タブからダウンロードできます）`, 'ok');
  });
}

// ---------------------------------------------------------------- source tab
function renderFileSelect() {
  const sel = $('#file-select');
  const cur = S.file ? S.file.rel : null;
  sel.replaceChildren(h('option', { value: '' }, '— ファイルを選択 —'),
    ...S.project.files.map(f => h('option', { value: f.rel, selected: f.rel === cur }, f.rel + (f.error ? '  ⚠' : ''))));
}

/** Show the server's text again after an operation changed or removed the open file; unsaved edits are kept. */
async function refreshEditor() {
  if (!S.file) return;
  if (!S.project.files.some(f => f.rel === S.file.rel)) {
    S.file = null;
    $('#source').value = '';
  } else if (!S.file.dirty) {
    const f = await api('GET', `/api/file?rel=${encodeURIComponent(S.file.rel)}`);
    if (f.text !== S.file.base) {
      $('#source').value = f.text;
      S.file.base = f.text;
      S.file.shown = $('#source').value;
    }
  }
  updateGutter();
  updateFileState();
}

async function openFile(rel, line) {
  if (S.file && S.file.dirty && !confirm(`${S.file.rel} の未保存の変更を破棄しますか？`)) return;
  try {
    const f = await api('GET', `/api/file?rel=${encodeURIComponent(rel)}`);
    $('#source').value = f.text;
    S.file = { rel, base: f.text, shown: $('#source').value, dirty: false }; // the textarea normalizes line ends
    $('#file-select').value = rel;
    updateGutter();
    updateFileState();
    switchTab('source');
    if (line) {
      const ta = $('#source');
      const lines = f.text.split('\n');
      const pos = lines.slice(0, line - 1).reduce((a, l) => a + l.length + 1, 0);
      ta.focus();
      ta.setSelectionRange(pos, pos + (lines[line - 1] || '').length);
      const lh = parseFloat(getComputedStyle(ta).lineHeight) || 19;
      ta.scrollTop = Math.max(0, (line - 6) * lh);
      syncGutter();
    }
  } catch (e) { status(e.message, 'error'); }
}

function updateGutter() {
  const n = $('#source').value.split('\n').length;
  let s = '';
  for (let i = 1; i <= n; i++) s += i + '\n';
  $('#gutter').textContent = s;
}
function syncGutter() { $('#gutter').scrollTop = $('#source').scrollTop; }

function updateFileState() {
  const st = $('#file-state');
  if (!S.file) { st.textContent = ''; $('#save-file').disabled = true; return; }
  const err = (S.project.files.find(f => f.rel === S.file.rel) || {}).error;
  S.file.dirty = $('#source').value !== S.file.shown;
  $('#save-file').disabled = !S.file.dirty;
  st.className = S.file.dirty ? 'dirty' : err ? 'error' : '';
  st.textContent = S.file.dirty ? '未保存' : err ? `解析エラー: ${err}` : '保存済み';
}

async function saveFile() {
  if (!S.file) return;
  await busy('保存しています…', async () => {
    const text = $('#source').value;
    const r = await api('POST', '/api/file', { rel: S.file.rel, text, base: S.file.base });
    S.file.base = S.file.shown = text;
    S.file.dirty = false;
    await loadProject();
    updateFileState();
    status(r.error ? `保存しました（解析エラー: ${r.error}）` : `${S.file.rel} を保存しました`, r.error ? 'error' : 'ok');
    if (S.src && S.dst) schedulePlan(0);
  });
}

function switchTab(name) {
  for (const b of document.querySelectorAll('.tabs button')) b.classList.toggle('active', b.dataset.tab === name);
  for (const t of document.querySelectorAll('.tab')) t.classList.toggle('active', t.id === `tab-${name}`);
}

// ---------------------------------------------------------------- files tab / upload
function renderFiles() {
  const files = S.project.files;
  const nChanged = files.filter(f => f.changed).length;
  $('#changed-count').hidden = !nChanged;
  $('#changed-count').textContent = nChanged;
  $('#changed-count').title = `アップロード時から変更されたファイル ${nChanged} 件`;
  for (const a of document.querySelectorAll('.files-bar [data-need]')) a.classList.toggle('disabled', !(a.dataset.need === 'changed' ? nChanged : files.length));
  $('#clear').disabled = !S.project.rev; // the history may remain even without files
  $('#files').replaceChildren(!files.length ? h('div', { class: 'empty' }, 'まだファイルがありません') : h('table', { class: 'files' },
    h('tr', {}, ['ファイル', '状態', '行数', '文字コード / 改行', ''].map(t => h('th', {}, t))),
    files.map(f => h('tr', {},
      h('td', { class: 'rel' }, h('a', { onclick: () => openFile(f.rel) }, f.rel)),
      h('td', {}, f.error ? h('span', { class: 'badge error', title: f.error }, '解析エラー') : null, f.changed ? h('span', { class: 'badge changed' }, '変更あり') : null),
      h('td', {}, f.lines),
      h('td', {}, `${f.enc.toUpperCase()} / ${f.crlf ? 'CRLF' : 'LF'}`),
      h('td', {}, h('a', { href: `download/file?rel=${encodeURIComponent(f.rel)}` }, 'ダウンロード'),
        h('button', { class: 'link', onclick: () => removeFile(f.rel) }, '削除'))))));
}

async function removeFile(rel) {
  await busy('削除しています…', async () => {
    await api('POST', '/api/remove', { rel });
    cancelMove();
    await loadProject();
    status(`${rel} を削除しました（「元に戻す」で戻せます）`, 'ok');
  });
}

const UPLOADABLE = /\.(vhd|vhdl|vho|vhf|zip)$/i;
const MAX_UPLOAD = 64 * 1024 * 1024;

/** Files under a dropped entry as [{rel, file}]; readEntries returns at most 100 entries per call. */
async function walkEntry(entry, prefix = '') {
  if (entry.isFile) {
    if (!UPLOADABLE.test(entry.name)) return [];
    return [{ rel: prefix + entry.name, file: await new Promise((ok, ng) => entry.file(ok, ng)) }];
  }
  if (['.git', '.svn', '.hg', 'node_modules'].includes(entry.name)) return [];
  const reader = entry.createReader();
  const out = [];
  for (;;) {
    const batch = await new Promise((ok, ng) => reader.readEntries(ok, ng));
    if (!batch.length) return out;
    for (const e of batch) out.push(...await walkEntry(e, `${prefix}${entry.name}/`));
  }
}

function toBase64(file) {
  return new Promise((ok, ng) => {
    const r = new FileReader();
    r.onload = () => ok(r.result.slice(r.result.indexOf(',') + 1));
    r.onerror = () => ng(new Error(`${file.name} を読めません`));
    r.readAsDataURL(file);
  });
}

async function upload(items) {
  items = items.filter(i => UPLOADABLE.test(i.rel));
  if (!items.length) { status('VHDL ファイル（.vhd / .vhdl）が見つかりません', 'error'); return; }
  if (items.reduce((a, i) => a + i.file.size, 0) > MAX_UPLOAD) { status('合計サイズが大きすぎます（64 MB まで）', 'error'); return; }
  await busy('ファイルを読み込んでいます…', async () => {
    // share of the bar: reading 10 %, sending 20 %, parsing 70 %
    const mb = n => (n / 1048576).toFixed(1);
    const files = [];
    for (const i of items) {
      files.push({ rel: i.rel, b64: await toBase64(i.file) });
      progress('ファイルを読み込んでいます…', 0.1 * files.length / items.length, `${files.length} / ${items.length} ファイル`);
    }
    const sending = (n, total) => progress('アップロードしています…', 0.1 + 0.2 * n / total, `${mb(n)} / ${mb(total)} MB`);
    let r = await sendUpload({ files }, sending);
    if (r.needConfirm) {
      if (!confirm(`次のファイルはこのツールで変更済みです。アップロードしたもので上書きしますか？\n\n${r.needConfirm.join('\n')}`)) { status('アップロードを中止しました'); return; }
      r = await sendUpload({ files, overwrite: true }, sending);
    }
    cancelMove();
    await loadProject(true, 0.3);
    const nErr = S.project.files.filter(f => f.error).length;
    status(`${r.count} ファイルをアップロードしました${r.replaced ? `（${r.replaced} 件を上書き）` : ''}${nErr ? `・解析エラー ${nErr} 件` : ''}`, nErr ? 'error' : 'ok');
  });
}

for (const b of document.querySelectorAll('[data-pick]')) b.addEventListener('click', () => $(`#pick-${b.dataset.pick}`).click());
for (const id of ['#pick-files', '#pick-folder']) {
  $(id).addEventListener('change', ev => {
    const items = [...ev.target.files].map(f => ({ rel: f.webkitRelativePath || f.name, file: f }));
    ev.target.value = '';
    if (items.length) upload(items);
  });
}
// Files dragged in from outside the page, not instances dragged inside the tree.
const isFileDrag = ev => ev.dataTransfer && [...ev.dataTransfer.types].includes('Files');
document.addEventListener('dragover', ev => { if (isFileDrag(ev)) { ev.preventDefault(); ev.dataTransfer.dropEffect = 'copy'; $('#drop-screen').hidden = false; } });
document.addEventListener('dragleave', ev => { if (!ev.relatedTarget) $('#drop-screen').hidden = true; });
document.addEventListener('drop', async ev => {
  if (!isFileDrag(ev)) return;
  ev.preventDefault();
  $('#drop-screen').hidden = true;
  // the entries must be taken before the first await
  const entries = [...ev.dataTransfer.items].filter(i => i.kind === 'file').map(i => i.webkitGetAsEntry()).filter(Boolean);
  try { upload((await Promise.all(entries.map(e => walkEntry(e)))).flat()); } catch (e) { status(`読み込めません: ${e.message}`, 'error'); }
});

$('#clear').addEventListener('click', async () => {
  if (!confirm('アップロードしたファイルと変更履歴をサーバからすべて消去します。元に戻せません。\n必要な結果は先に「ファイル」タブからダウンロードしてください。\n\n消去しますか？')) return;
  await busy('消去しています…', async () => {
    await api('POST', '/api/clear', {});
    S.file = null; $('#source').value = ''; updateGutter(); updateFileState();
    cancelMove();
    await loadProject(false);
    switchTab('move');
    status('作業内容を消去しました', 'ok');
  });
});

// ---------------------------------------------------------------- wiring
document.querySelectorAll('.tabs button').forEach(b => b.addEventListener('click', () => switchTab(b.dataset.tab)));
$('#filter').addEventListener('input', renderTree);
$('#undo').addEventListener('click', async () => {
  await busy('元に戻しています…', async () => {
    const r = await api('POST', '/api/undo');
    cancelMove();
    await loadProject();
    status(`元に戻しました: ${r.label}`, 'ok');
  });
});
$('#dst-select').addEventListener('change', ev => { if (ev.target.value) startMove(S.src, pathOf(ev.target.value)); });
$('#abbr').addEventListener('input', () => schedulePlan());
$('#opt-remove-unused').addEventListener('change', () => schedulePlan(0));
$('#opt-add-use').addEventListener('change', () => schedulePlan(0));
$('#cancel-move').addEventListener('click', cancelMove);
$('#apply').addEventListener('click', applyPlan);
$('#file-select').addEventListener('change', ev => { if (ev.target.value) openFile(ev.target.value); });
$('#source').addEventListener('input', () => { updateGutter(); updateFileState(); });
$('#source').addEventListener('scroll', syncGutter);
$('#source').addEventListener('keydown', ev => {
  if ((ev.ctrlKey || ev.metaKey) && ev.key === 's') { ev.preventDefault(); saveFile(); }
});
$('#save-file').addEventListener('click', saveFile);
window.addEventListener('beforeunload', ev => { if (S.file && S.file.dirty) { ev.preventDefault(); ev.returnValue = ''; } });

document.addEventListener('visibilitychange', connect);

busy('読み込んでいます…', () => loadProject(false)).then(connect);
