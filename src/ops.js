'use strict';
// Atomic edit operations. Each operation is located by names (entity,
// architecture, instance label, port name, ...) in the *current* project
// state, turned into minimal text edits on one file, applied, and the file is
// re-parsed. Executing operations one by one keeps every edit simple and
// guarantees that later operations see up-to-date positions.
const { Project, SourceFile, flattenInterface } = require('./project');
const { tightSpan } = require('./lexer');
const T = require('./textedit');

function withFileText(project, rel, text) {
  const p = new Project(project.root);
  for (const [r, f] of project.files) p.files.set(r, r === rel ? new SourceFile(rel, text) : f);
  const nf = p.files.get(rel);
  if (nf.error) {
    const err = new Error(`internal error: edit produced unparsable VHDL in ${rel}: ${nf.error}`);
    err.text = text;
    throw err;
  }
  p.index();
  return p;
}

function tight(file, node) { return tightSpan(file.text, node.start, node.end); }

function getArch(project, ref) {
  const a = project.findArch(ref.entity, ref.arch);
  if (!a) throw new Error(`architecture ${ref.arch} of ${ref.entity} not found`);
  return a;
}
function getInst(arch, label) {
  const f = arch.allInstances().find(x => x.inst.label.lower === label.toLowerCase());
  if (!f) throw new Error(`instance ${label} not found in ${arch.entityName}(${arch.name})`);
  return f.inst;
}

/** Span of an instance statement including directly preceding comment lines. */
function instanceBlock(file, inst) {
  const text = file.text;
  const s = inst.label.start;
  const e = inst.semi + 1;
  let blockStart = s;
  const wholeLines = T.onlyWsBefore(text, s) && T.onlyWsOrCommentAfter(text, e);
  if (wholeLines) {
    let ls = T.lineStart(text, s);
    while (ls > 0) {
      const pls = T.lineStart(text, ls - 1);
      if (/^[ \t]*--/.test(text.slice(pls, ls - 1))) ls = pls; else break;
    }
    blockStart = ls;
    const blockEnd = T.lineEnd(text, e);
    return { start: blockStart, end: blockEnd, instStart: s, instEnd: e, indent: T.indentOf(text, s), wholeLines,
      text: text.slice(blockStart, blockEnd) };
  }
  return { start: s, end: e, instStart: s, instEnd: e, indent: T.indentOf(text, s), wholeLines, text: text.slice(s, e) };
}

function ifaceSpans(file, clause) { return clause.list.map(el => tight(file, el)); }

function findIface(ent, clauseName, lower) {
  const list = clauseName === 'ports' ? ent.ports : ent.generics;
  return list.find(p => p.lower === lower) || null;
}

/** The entity, or with op.comp one of its component declarations, whose generics/ports an operation edits. */
function interfaceOwner(project, op) {
  const ent = project.entity(op.entity);
  if (!ent) throw new Error(`entity ${op.entity} not found`);
  if (!op.comp) return ent;
  const key = JSON.stringify(op.comp);
  const c = project.componentDeclsOf(ent.lower).find(d => JSON.stringify(d.ref) === key);
  if (!c) throw new Error(`component ${op.entity} not found`);
  return { name: ent.name, file: c.file, node: c.node, generics: flattenInterface(c.file, c.node.generics), ports: flattenInterface(c.file, c.node.ports) };
}

const handlers = {
  addInterface(project, op) {
    const ent = interfaceOwner(project, op);
    if (op.comp && findIface(ent, op.clause, op.name.toLowerCase())) return { file: ent.file, edits: [] };
    const file = ent.file, text = file.text, node = ent.node;
    const isPort = op.clause === 'ports';
    const clause = isPort ? node.ports : node.generics;
    if (clause) {
      const ref = [...clause.list].reverse().find(e => e.kind === 'iface');
      const item = T.formatIfaceElem(text, ref, op.name, isPort ? op.mode : null, op.type, op.default);
      return { file, edits: T.appendToList(text, ifaceSpans(file, clause), clause.open, clause.close, ';', [item]) };
    }
    const unit = T.indentUnit(text);
    const ind = T.indentOf(text, node.start) + unit;
    const item = `${op.name} : ${isPort ? op.mode + ' ' : ''}${op.type}${op.default ? ' := ' + op.default : ''}`;
    let anchor;
    if (isPort && node.generics) anchor = node.generics.semi + 1;
    else {
      const is = T.nextTokenAt(text, node.name.end); // optional in component declarations
      anchor = is && is.lower === 'is' ? is.end : node.name.end;
    }
    const kw = isPort ? 'port' : 'generic';
    return { file, edits: [T.insertLinesAfter(text, anchor, [`${ind}${kw} (`, `${ind}${unit}${item}`, `${ind});`])] };
  },

  removeInterface(project, op) {
    const ent = interfaceOwner(project, op);
    const file = ent.file, text = file.text;
    const p = findIface(ent, op.clause, op.name.toLowerCase());
    if (!p && op.comp) return { file, edits: [] };
    if (!p) throw new Error(`${op.clause === 'ports' ? 'port' : 'generic'} ${op.name} not found in ${ent.name}`);
    const elem = p.elem;
    const names = elem.names;
    if (names.length > 1) {
      const i = names.findIndex(n => n.lower === p.lower);
      const e = i > 0 ? { start: names[i - 1].end, end: names[i].end, text: '' } : { start: names[0].start, end: names[1].start, text: '' };
      return { file, edits: [e] };
    }
    const clause = op.clause === 'ports' ? ent.node.ports : ent.node.generics;
    const idx = clause.list.indexOf(elem);
    const edits = T.removeFromList(text, ifaceSpans(file, clause), idx, ';');
    if (edits) return { file, edits };
    return { file, edits: [T.removeSpanLines(text, clause.kw, clause.semi + 1)] };
  },

  changePortMode(project, op) {
    const ent = interfaceOwner(project, op);
    const file = ent.file, text = file.text;
    const p = findIface(ent, 'ports', op.name.toLowerCase());
    if (!p && op.comp) return { file, edits: [] };
    if (!p) throw new Error(`port ${op.name} not found in ${ent.name}`);
    if (p.elem.names.length > 1) {
      // `a, b : out t` -> one element per name, keeping the port order
      const ts = tight(file, p.elem);
      const sep = T.onlyWsBefore(text, ts.start) ? `;\n${T.indentOf(text, ts.start)}` : '; ';
      const items = p.elem.names.map(n => `${n.name} : ${n.lower === p.lower ? op.mode : p.mode} ${p.typeText}${p.defaultText ? ' := ' + p.defaultText : ''}`);
      return { file, edits: [{ start: ts.start, end: ts.end, text: items.join(sep) }] };
    }
    const elem = p.elem;
    if (elem.mode) {
      return { file, edits: [{ start: elem.mode.start, end: elem.subtype.start, text: padKeep(op.mode, elem.subtype.start - elem.mode.start) }] };
    }
    return { file, edits: [{ start: elem.subtype.start, end: elem.subtype.start, text: op.mode + ' ' }] };
  },

  addAssoc(project, op) {
    const arch = getArch(project, op.arch);
    const inst = getInst(arch, op.label);
    const file = arch.file, text = file.text;
    const m = op.map === 'port' ? inst.port_map : inst.generic_map;
    if (m) {
      const elems = m.list.elems;
      const item = T.formatAssoc(text, elems[elems.length - 1], op.formal, op.actual);
      return { file, edits: T.appendToList(text, elems.map(e => tight(file, e)), m.list.open, m.list.close, ',', [item]) };
    }
    const kw = op.map === 'port' ? 'port map' : 'generic map';
    const anchor = op.map === 'port' && inst.generic_map ? inst.generic_map.list.close + 1 : tight(file, inst.unit).end;
    if (T.sameLine(text, inst.label.start, inst.semi)) {
      return { file, edits: [{ start: anchor, end: anchor, text: ` ${kw} (${op.formal} => ${op.actual})` }] };
    }
    const unit = T.indentUnit(text);
    const ind = T.indentOf(text, inst.label.start) + unit;
    return { file, edits: [{ start: anchor, end: anchor, text: `\n${ind}${kw} (\n${ind}${unit}${op.formal} => ${op.actual}\n${ind})` }] };
  },

  removeAssoc(project, op) {
    const arch = getArch(project, op.arch);
    const inst = getInst(arch, op.label);
    const file = arch.file, text = file.text;
    const m = op.map === 'port' ? inst.port_map : inst.generic_map;
    if (!m) return { file, edits: [] };
    const elems = m.list.elems;
    let idx = -1;
    if (op.index != null && !elems.some(e => e.formal)) idx = op.index;
    else idx = elems.findIndex(e => e.formal && formalBase(text, e.formal) === op.formal.toLowerCase());
    if (idx < 0 || idx >= elems.length) return { file, edits: [] };
    const edits = T.removeFromList(text, elems.map(e => tight(file, e)), idx, ',');
    if (edits) return { file, edits };
    const before = op.map === 'port' && inst.generic_map ? inst.generic_map.list.close + 1 : tight(file, inst.unit).end;
    return { file, edits: [{ start: before, end: m.list.close + 1, text: '' }] };
  },

  removeInstance(project, op) {
    const arch = getArch(project, op.arch);
    const inst = getInst(arch, op.label);
    const file = arch.file, text = file.text;
    const b = instanceBlock(file, inst);
    if (!b.wholeLines) return { file, edits: [T.removeSpanLines(text, b.start, b.end)] };
    let start = b.start;
    let end = Math.min(text.length, b.end + 1);
    // avoid leaving two consecutive blank lines behind
    if (start > 0) {
      const prevLs = T.lineStart(text, start - 1);
      const nextIsBlankOrEnd = end >= text.length || T.isBlankLine(text, end) || /^[ \t]*end\b/i.test(text.slice(end, T.lineEnd(text, end)));
      if (T.isBlankLine(text, prevLs) && nextIsBlankOrEnd) start = prevLs;
    }
    return { file, edits: [{ start, end, text: '' }] };
  },

  /** Append a statement block (lines without base indentation) to the statement part. */
  addStatement(project, op) {
    const arch = getArch(project, op.arch);
    const file = arch.file, text = file.text, node = arch.node;
    const stmts = node.stmts;
    const unit = T.indentUnit(text);
    let indent, lastEnd, lastMulti = false;
    if (stmts.length) {
      const last = stmts[stmts.length - 1];
      const ts = tight(file, last);
      lastEnd = ts.end;
      indent = T.onlyWsBefore(text, ts.start) ? T.indentOf(text, ts.start) : T.indentOf(text, node.start) + unit;
      lastMulti = !T.sameLine(text, ts.start, ts.end);
    } else {
      indent = T.indentOf(text, node.start) + unit;
    }
    const block = T.reindent(op.text, '', indent).split('\n');
    const multi = block.length > 1;
    const lines = (stmts.length && (multi || lastMulti) && op.blankBefore !== false) ? ['', ...block] : block;
    if (stmts.length) return { file, edits: [T.insertLinesAfter(text, lastEnd, lines)] };
    return { file, edits: [T.insertLinesBefore(text, node.endKw, lines)] };
  },

  /** Append a declaration (text without base indentation) to the declarative part. */
  addDecl(project, op) {
    const arch = getArch(project, op.arch);
    const file = arch.file, text = file.text, node = arch.node;
    const decls = node.decls;
    const unit = T.indentUnit(text);
    let declText = op.text;
    if (op.signal) declText = formatSignalDecl(file, decls[decls.length - 1], op.signal);
    if (decls.length) {
      const last = decls[decls.length - 1];
      const ts = tight(file, last);
      const indent = T.onlyWsBefore(text, ts.start) ? T.indentOf(text, ts.start) : T.indentOf(text, node.start) + unit;
      const lines = T.reindent(declText, '', indent).split('\n');
      if (lines.length > 1 && !T.sameLine(text, ts.start, ts.end)) lines.unshift('');
      else if (lines.length > 1) lines.unshift('');
      return { file, edits: [T.insertLinesAfter(text, ts.end, lines)] };
    }
    const indent = T.indentOf(text, node.start) + unit;
    return { file, edits: [T.insertLinesBefore(text, node.begin, T.reindent(declText, '', indent).split('\n'))] };
  },

  /**
   * Add a use clause (and its library clause when missing) after the last context item of a unit:
   * op.arch (or its entity when in the same file), op.pkg, or op.entity.
   */
  addContext(project, op) {
    let file, target;
    if (op.arch) {
      const arch = getArch(project, op.arch), ent = arch.entity;
      file = arch.file;
      target = ent && ent.file === file ? ent.node : arch.node;
    } else ({ file, node: target } = op.pkg ? project.packages.get(op.pkg.toLowerCase()) : project.entity(op.entity));
    const text = file.text;
    const units = file.ast.units;
    const norm = t => t.replace(/\s+/g, '').toLowerCase();
    let i = units.indexOf(target) - 1;
    let lastCtx = null;
    const libs = new Set(['work', 'std']);
    while (i >= 0 && ['library', 'use', 'contextref'].includes(units[i].kind)) {
      if (!lastCtx) lastCtx = units[i];
      if (units[i].kind === 'use' && norm(file.tightText(units[i])) === norm(op.text)) return { file, edits: [] };
      if (units[i].kind === 'library') units[i].names.forEach(n => libs.add(n.lower));
      i--;
    }
    const lines = [];
    if (op.lib && !libs.has(op.lib.toLowerCase())) lines.push(`library ${op.lib};`);
    lines.push(op.text);
    if (lastCtx) {
      const ts = tight(file, lastCtx);
      return { file, edits: [T.insertLinesAfter(text, ts.end, lines.map(l => T.indentOf(text, ts.start) + l))] };
    }
    return { file, edits: [T.insertLinesBefore(text, target.start, lines)] };
  },

  removeSignal(project, op) {
    const arch = getArch(project, op.arch);
    const file = arch.file, text = file.text;
    const s = arch.signals.get(op.name.toLowerCase());
    if (!s) return { file, edits: [] };
    const names = s.decl.names;
    if (names.length > 1) {
      const i = names.findIndex(n => n.lower === op.name.toLowerCase());
      const e = i > 0 ? { start: names[i - 1].end, end: names[i].end, text: '' } : { start: names[0].start, end: names[1].start, text: '' };
      return { file, edits: [e] };
    }
    const ts = tight(file, s.decl);
    return { file, edits: [T.removeSpanLines(text, ts.start, ts.end)] };
  },
};

function padKeep(mode, width) { return mode.length < width ? mode + ' '.repeat(width - mode.length) : mode + ' '; }

function formatSignalDecl(file, ref, { name, type, default: dflt }) {
  const text = file.text;
  let s = `signal ${name} : ${type}`;
  if (ref && ref.kind === 'signal' && T.sameLine(text, ref.start, ref.subtype.start)) {
    const n0 = ref.names[0];
    const colon = text.indexOf(':', ref.names[ref.names.length - 1].end);
    const sigKw = text.slice(tight(file, ref).start, n0.start); // "signal" + spacing
    if (colon > 0 && colon < ref.subtype.start) {
      const gap = Math.max(1, ref.subtype.start - colon - 1);
      s = sigKw + padTo(name, colon - n0.start) + ':' + ' '.repeat(gap) + type;
    }
  }
  if (dflt) s += ' := ' + dflt;
  return s + ';';
}
function padTo(s, w) { return s.length < w ? s + ' '.repeat(w - s.length) : s + ' '; }

/** Lower-case base identifier of a formal designator (`a`, `a(3)`, `to_x(a)` -> a/a/to_x... uses last-level name). */
function formalBase(text, formal) {
  const { tokenize } = require('./lexer');
  const toks = tokenize(text, formal.start, formal.end);
  // conversion function `f(a)` -> formal is `a`
  if (toks.length >= 4 && toks[1].text === '(' && toks[toks.length - 1].text === ')' && toks[2].type === 'id' && toks.length === 4) return toks[2].lower;
  const t = toks.find(x => x.type === 'id' || x.type === 'extid');
  return t ? t.lower : null;
}

/** Execute one operation, returning the new project state and a description of the change. */
function execOp(project, op) {
  const h = handlers[op.op];
  if (!h) throw new Error(`unknown operation ${op.op}`);
  const { file, edits } = h(project, op);
  if (!edits.length) return project;
  return withFileText(project, file.rel, T.applyEdits(file.text, edits));
}

module.exports = { execOp, instanceBlock, formalBase, withFileText };
