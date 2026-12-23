'use strict';
// Move planning: turns "move instance U to hierarchy node T" into a sequence
// of single-level steps (pull up one level / push down into a sibling) and
// each step into atomic operations (ops.js) that add ports, generics,
// signals and associations at the end of the existing lists.
const { tokenize, tightSpan, freeIdentifiers } = require('./lexer');
const { execOp, instanceBlock, formalBase } = require('./ops');
const T = require('./textedit');

const archRef = a => ({ entity: a.entityName, arch: a.name });
const archKey = a => `${a.entityLower}(${a.lower})`;
const span = n => ({ start: n.start, end: n.end });

function isSimpleToken(text) {
  const toks = tokenize(text);
  if (toks.length === 1) return true;
  // already parenthesized as a whole
  if (toks[0].text === '(' && toks[toks.length - 1].text === ')') {
    let d = 0;
    for (let i = 0; i < toks.length; i++) {
      if (toks[i].text === '(') d++;
      else if (toks[i].text === ')') { d--; if (d === 0 && i < toks.length - 1) return false; }
    }
    return true;
  }
  return false;
}
const isIdent = text => { const t = tokenize(text); return t.length === 1 && (t[0].type === 'id' || t[0].type === 'extid'); };
const { RESERVED } = require('./lexer');
/** Reason why `name` is not a valid (basic) VHDL identifier, or null. */
function invalidIdentifier(name) {
  if (/^\\.+\\$/.test(name)) return null; // extended identifier
  if (!/^[A-Za-z]/.test(name)) return '英字で始める必要があります';
  if (!/^[A-Za-z0-9_]+$/.test(name)) return '英数字と _ のみ使えます';
  if (/__/.test(name) || /_$/.test(name)) return '_ の連続・末尾の _ は使えません';
  if (RESERVED.has(name.toLowerCase())) return '予約語です';
  return null;
}
const isOpen = text => /^open$/i.test(text.trim());

function modeFromDir(dir) { return dir === 'in' ? 'in' : dir === 'inout' ? 'inout' : 'out'; }

/** Associations of an instance with resolved formals. */
function assocsOf(project, arch, inst) {
  const text = arch.file.text;
  const iface = project.unitInterface(arch, inst);
  const out = [];
  for (const [map, m, list] of [['generic', inst.generic_map, iface.generics], ['port', inst.port_map, iface.ports]]) {
    if (!m) continue;
    m.list.elems.forEach((e, i) => {
      let formal = null;
      if (e.formal) formal = formalBase(text, e.formal);
      else if (list[i]) formal = list[i].lower;
      const info = formal ? list.find(p => p.lower === formal) || null : null;
      const at = tightSpan(text, e.actual.start, e.actual.end);
      out.push({ map, index: i, formal, formalInfo: info, named: !!e.formal, actual: at, actualText: text.slice(at.start, at.end) });
    });
  }
  return { assocs: out, iface };
}

function classify(arch, lower) {
  const ent = arch.entity;
  if (ent) {
    const p = ent.ports.find(x => x.lower === lower);
    if (p) return { cls: 'port', info: p };
    const g = ent.generics.find(x => x.lower === lower);
    if (g) return { cls: 'generic', info: g };
  }
  const s = arch.signals.get(lower);
  if (s) return { cls: 'signal', info: s };
  const c = arch.constants.get(lower);
  if (c) return { cls: 'constant', info: c };
  return { cls: 'external', info: null };
}

const STANDARD_TYPES = new Set(`std_logic std_ulogic std_logic_vector std_ulogic_vector bit bit_vector boolean integer natural
positive real time string character`.split(/\s+/));

class StepPlanner {
  /**
   * kind 'up':   U is in B (the architecture of instance S), S is in A. U moves to A.
   * kind 'down': U and S are in A, U moves into B (the architecture of S).
   */
  constructor(project, kind, { A, B, S, U }, ov = {}, options = {}) {
    Object.assign(this, { project, kind, A, B, S, U, options });
    this.ov = ov || {};
    this.src = kind === 'up' ? B : A;
    this.dst = kind === 'up' ? A : B;
    this.nets = [];
    this.warnings = [];
    this.removals = [];
    this.additions = { iface: [], decl: [], assoc: [], stmt: [] };
    this.reserved = new Map();
    this.repl = new Map(); // lower id -> replacement text in dst scope
    this.valueCache = new Map(); // generic/constant translation cache
    this.usedCache = new Map();
    this.checks = [];
    this.formalOf = new Map(); // lower id -> formal port name of U it is connected to (first one)
    this.sAssocs = assocsOf(project, A, S).assocs;
  }

  netOv(lower) { return (this.ov.nets && this.ov.nets[lower]) || {}; }

  used(arch) {
    const k = archKey(arch);
    if (!this.usedCache.has(k)) this.usedCache.set(k, arch.usedNames());
    return this.usedCache.get(k);
  }
  /**
   * Allocate a name in `arch` (entity + architecture scope, case-insensitive) and record the result of the
   * name check on `net` (or on the step for the label):
   *  - explicit (user supplied) names are kept; an invalid or duplicate name is an error that blocks applying,
   *  - generated names are made unique with a _N suffix, which is reported as a rename.
   */
  alloc(arch, base, explicit, net) {
    const k = archKey(arch);
    if (!this.reserved.has(k)) this.reserved.set(k, new Set());
    const res = this.reserved.get(k);
    const used = this.used(arch);
    const where = `${arch.entityName}(${arch.name})`;
    const record = (level, message) => {
      const c = { level, message, target: net ? net.id : 'label' };
      this.checks.push(c);
      if (net) (net.checks || (net.checks = [])).push(c);
    };
    if (explicit) {
      const bad = invalidIdentifier(explicit);
      if (bad) record('error', `'${explicit}' は使えない名前です（${bad}）`);
      else if (res.has(explicit.toLowerCase())) record('error', `'${explicit}' はこの移動で作る別の名前と重複しています（${where}）`);
      else if (used.has(explicit.toLowerCase())) record('error', `'${explicit}' は ${where} で既に使われています`);
      res.add(explicit.toLowerCase());
      return explicit;
    }
    const bad = invalidIdentifier(base);
    if (bad) record('error', `生成した名前 '${base}' は使えません（${bad}）`);
    let name = base, n = 0;
    while (used.has(name.toLowerCase()) || res.has(name.toLowerCase())) name = `${base}_${++n}`;
    if (name !== base) {
      record('renamed', `'${base}' は ${where} で${res.has(base.toLowerCase()) ? 'この移動で作る別の名前と重複する' : '既に使われている'}ため '${name}' にしました`);
    }
    res.add(name.toLowerCase());
    return name;
  }

  /** Base for a new signal/port name: "<abbr>_<formal port of the moved instance>" when an abbreviation is set. */
  nameBase(lower, fallback) {
    const abbr = (this.options.abbr || '').trim();
    if (!abbr) return fallback;
    const formal = this.formalOf.get(lower) || fallback;
    return abbr.endsWith('_') ? abbr + formal : `${abbr}_${formal}`;
  }

  sAssoc(map, lower) { return this.sAssocs.find(a => a.map === map && a.formal === lower) || null; }

  otherInstantiations() {
    return this.project.instantiationsOf(this.B.entityLower).filter(x => !(x.inst === this.S));
  }

  // ------------------------------------------------------------------ value translation (types, defaults)
  /** Translate an expression written in src scope to dst scope (generics / constants only). */
  translate(text, what) {
    const toks = freeIdentifiers(text, 0, text.length);
    const edits = [];
    for (const t of toks) {
      const r = this.valueOf(t.lower, what);
      if (r == null) continue;
      edits.push({ start: t.start, end: t.end, text: r });
    }
    return T.applyEdits(text, edits);
  }

  /** Replacement for a generic/constant identifier of src scope, or null if it stays as is. */
  valueOf(lower, what) {
    if (this.valueCache.has(lower)) return this.valueCache.get(lower);
    const c = classify(this.src, lower);
    let r = null;
    if (c.cls === 'generic') r = this.kind === 'up' ? this.genericUp(c.info, true) : this.genericDown(c.info);
    else if (c.cls === 'constant') r = this.copyConstant(c.info);
    else if (c.cls === 'signal' || c.cls === 'port') this.warnings.push(`${what || '式'} が ${c.cls} '${c.info.name}' を参照しています。結果を確認してください`);
    this.valueCache.set(lower, r);
    return r;
  }

  genericUp(g, wrap) {
    const sa = this.sAssoc('generic', g.lower);
    let v = sa && !isOpen(sa.actualText) ? sa.actualText : g.defaultText;
    if (v == null) {
      this.warnings.push(`${this.B.entityName} のジェネリック '${g.name}' は ${this.S.label.name} で値が与えられていません`);
      return g.name;
    }
    if (!sa || isOpen(sa.actualText)) v = this.translate(v, `default of generic ${g.name}`);
    if (!this.nets.find(n => n.id === g.lower)) {
      this.nets.push({ id: g.lower, name: g.name, cls: 'generic', action: 'substitute', newName: v,
        note: `${this.S.label.name} での値に置換`, fields: [] });
    }
    return wrap && !isSimpleToken(v) ? `(${v})` : v;
  }

  genericDown(g) {
    const ov = this.netOv(g.lower);
    const reuse = this.sAssocs.find(a => a.map === 'generic' && a.formalInfo && isIdent(a.actualText) && a.actualText.toLowerCase() === g.lower);
    if (reuse && !ov.forceNew) {
      this.nets.push({ id: g.lower, name: g.name, cls: 'generic', action: 'reuse-generic', newName: reuse.formalInfo.name,
        note: `${this.S.label.name} に ${reuse.formalInfo.name} として渡済みのものを再利用`, fields: [] });
      return reuse.formalInfo.name;
    }
    const net = { id: g.lower };
    const name = this.alloc(this.B, g.name, ov.name, net);
    const type = ov.type || g.typeText;
    const dflt = g.defaultText && !freeIdentifiers(g.defaultText, 0, g.defaultText.length).some(t => classify(this.A, t.lower).cls !== 'external')
      ? g.defaultText : null;
    this.additions.iface.push({ op: 'addInterface', entity: this.B.entityName, clause: 'generics', name, type, default: dflt });
    this.additions.assoc.push({ op: 'addAssoc', arch: archRef(this.A), label: this.S.label.name, map: 'generic', formal: name, actual: g.name });
    this.nets.push({ ...net, id: g.lower, name: g.name, cls: 'generic', action: 'new-generic', newName: name, type,
      note: `${this.B.entityName} にジェネリックを追加し ${this.S.label.name} で ${name} => ${g.name}`,
      fields: ['name', 'type'] });
    return name;
  }

  copyConstant(c) {
    const ov = this.netOv(c.nameTok.lower);
    const existing = this.dst.constants.get(c.nameTok.lower);
    const value = c.decl.default ? this.src.file.tightText(c.decl.default) : null;
    if (existing && !ov.name) {
      const dv = existing.decl.default ? this.dst.file.tightText(existing.decl.default) : null;
      const tv = value ? this.translate(value) : null;
      if (dv && tv && dv.replace(/\s+/g, '').toLowerCase() === tv.replace(/\s+/g, '').toLowerCase()) {
        this.nets.push({ id: c.nameTok.lower, name: c.name, cls: 'constant', action: 'reuse-constant', newName: existing.name, note: '移動先に同じ定数があるので再利用', fields: [] });
        return existing.name;
      }
    }
    const net = { id: c.nameTok.lower };
    const name = this.alloc(this.dst, c.name, ov.name, net);
    const type = this.translate(c.typeText, `type of constant ${c.name}`);
    const v = value ? this.translate(value, `value of constant ${c.name}`) : null;
    this.additions.decl.push({ op: 'addDecl', arch: archRef(this.dst), text: `constant ${name} : ${type}${v ? ' := ' + v : ''};` });
    this.nets.push({ ...net, id: c.nameTok.lower, name: c.name, cls: 'constant', action: 'copy-constant', newName: name, type,
      note: `定数を ${this.dst.entityName}(${this.dst.name}) にコピー`, fields: ['name'] });
    return name;
  }

  // ------------------------------------------------------------------ main
  plan() {
    const { project, src, dst, U } = this;
    const { assocs } = assocsOf(project, src, U);
    const text = src.file.text;
    const uSpan = { start: U.label.start, end: U.semi + 1 };

    // occurrences of free identifiers in the actuals
    const occ = new Map();
    for (const a of assocs) {
      if (isOpen(a.actualText)) continue;
      if (a.map === 'port' && !a.formalInfo) this.warnings.push(`${U.label.name} の接続 '${a.actualText}' の仮ポートを特定できないため in とみなします`);
      for (const t of freeIdentifiers(text, a.actual.start, a.actual.end)) {
        if (!occ.has(t.lower)) occ.set(t.lower, { name: t.text, uses: [] });
        occ.get(t.lower).uses.push({ tok: t, assoc: a });
        if (a.map === 'port' && a.formalInfo && !this.formalOf.has(t.lower)) this.formalOf.set(t.lower, a.formalInfo.name);
      }
    }

    if (this.project.instantiationsOf(this.B.entityLower).length > 1) {
      this.warnings.push(`${this.B.entityName} は ${this.project.instantiationsOf(this.B.entityLower).length} 箇所でインスタンス化されています。` +
        `アーキテクチャの変更はすべてのインスタンスに影響します`);
    }

    for (const [lower, o] of occ) {
      if (this.repl.has(lower)) continue;
      const portUses = o.uses.filter(u => u.assoc.map === 'port');
      let dir = null;
      if (portUses.length) {
        const modes = new Set(portUses.map(u => (u.assoc.formalInfo && u.assoc.formalInfo.mode) || 'in'));
        if (modes.has('inout') || (modes.has('in') && (modes.has('out') || modes.has('buffer')))) dir = modes.has('inout') ? 'inout' : 'out';
        else if (modes.has('out') || modes.has('buffer')) dir = 'out';
        else dir = 'in';
        if (modes.has('in') && (modes.has('out') || modes.has('buffer'))) this.warnings.push(`'${o.name}' は ${U.label.name} の入力と出力の両方に接続されています`);
      }
      const c = classify(src, lower);
      const whole = portUses.every(u => u.assoc.actualText.toLowerCase() === lower);
      let r = null;
      if (c.cls === 'external') continue;
      if (c.cls === 'generic' || c.cls === 'constant') r = this.valueOf(lower);
      else if (!dir) { this.warnings.push(`${c.cls} '${o.name}' がジェネリックマップで使われています`); continue; }
      else if (this.kind === 'up') r = c.cls === 'port' ? this.upPort(c.info, dir, whole, uSpan) : this.upSignal(c.info, dir, uSpan);
      else r = this.downSignalOrPort(c, dir, uSpan);
      if (r != null) this.repl.set(lower, r);
    }

    // label, unit visibility
    const label = this.alloc(dst, U.label.name, this.ov.label);
    this.checkUnitVisibility();

    // moved instance text
    const block = instanceBlock(src.file, U);
    const edits = [];
    for (const a of assocs) {
      if (isOpen(a.actualText)) continue;
      const exact = this.repl.get(a.actualText.toLowerCase());
      if (exact != null && isIdent(a.actualText)) { edits.push({ start: a.actual.start, end: a.actual.end, text: exact }); continue; }
      for (const t of freeIdentifiers(text, a.actual.start, a.actual.end)) {
        const r = this.repl.get(t.lower);
        if (r == null) continue;
        if (!isSimpleToken(r)) {
          if (a.map === 'port') this.warnings.push(`${U.label.name} の接続 '${a.actualText}' の中で '${r}' に置換しました。確認してください`);
          edits.push({ start: t.start, end: t.end, text: `(${r})` });
        } else edits.push({ start: t.start, end: t.end, text: r });
      }
    }
    if (label !== U.label.name) edits.push({ start: U.label.start, end: U.label.end, text: label });
    const moved = T.applyEdits(text.slice(block.start, block.end), edits.map(e => ({ ...e, start: e.start - block.start, end: e.end - block.start })));
    const movedText = T.reindent(moved, block.indent, '');

    this.removals.unshift({ op: 'removeInstance', arch: archRef(src), label: U.label.name });
    this.additions.stmt.unshift({ op: 'addStatement', arch: archRef(dst), text: movedText });
    this.label = label;
    // positional association removals must run from the highest index down
    this.removals.sort((a, b) => (a.op === 'removeAssoc' && b.op === 'removeAssoc') ? (b.index ?? -1) - (a.index ?? -1) : 0);
    this.updateComponentDecls();
    const ops = [...this.removals, ...this.additions.iface, ...this.additions.decl, ...this.additions.assoc, ...this.additions.stmt];
    return {
      kind: this.kind,
      title: this.kind === 'up'
        ? `${U.label.name} を ${this.B.entityName} から ${this.A.entityName} へ引き上げ`
        : `${U.label.name} を ${this.A.entityName} から ${this.S.label.name} (${this.B.entityName}) へ押し下げ`,
      src: { entity: src.entityName, arch: src.name, file: src.file.rel },
      dst: { entity: dst.entityName, arch: dst.name, file: dst.file.rel },
      via: this.S.label.name,
      instance: U.label.name,
      label,
      nets: this.nets,
      checks: this.checks,
      errors: this.checks.filter(c => c.level === 'error').map(c => c.message),
      warnings: [...new Set(this.warnings)],
      ops,
    };
  }

  // ---------------------------------------------------------------- up: U in B -> A
  upPort(p, dir, whole, uSpan) {
    const { A, B, S } = this;
    const ov = this.netOv(p.lower);
    const sa = this.sAssoc('port', p.lower);
    const actualA = sa && !isOpen(sa.actualText) ? sa.actualText : null;
    const refs = B.countRefs(p.lower, [uSpan, span(p.nameTok)]);
    const net = { id: p.lower, name: p.name, cls: 'port', dir, fields: [] };
    let r;
    if (dir === 'in') {
      if (actualA) { r = actualA; net.action = 'connect-through'; net.note = `${S.label.name} での接続先 '${actualA}' に直結`; }
      else if (p.defaultText) { r = this.translate(p.defaultText); net.action = 'substitute'; net.note = `${S.label.name} で未接続のため既定値を使用`; }
      else { r = 'open'; net.action = 'unconnected'; this.warnings.push(`${B.entityName} の入力ポート '${p.name}' は ${S.label.name} で未接続です`); }
      if (refs === 0) {
        if (this.options.removeUnused) { this.removePortEverywhere(p); net.note += `／未使用になるポート ${p.name} を削除`; }
        else net.note += `／${B.entityName} のポート ${p.name} は未使用になります`;
      }
    } else {
      if (actualA) {
        r = actualA; net.action = 'connect-through'; net.note = `'${actualA}' を直接駆動`;
      } else {
        const name = this.alloc(A, this.nameBase(p.lower, p.name), ov.name, net);
        const type = ov.type || this.translate(p.typeText, `type of port ${p.name}`);
        this.additions.decl.push({ op: 'addDecl', arch: archRef(A), signal: { name, type } });
        r = name; net.action = 'new-signal'; net.type = type; net.fields = ['name', 'type'];
        net.note = `${S.label.name} で open のため ${A.entityName} に信号を追加`;
      }
      if (!whole) this.warnings.push(`${this.U.label.name} はポート '${p.name}' の一部だけを駆動しています。残りのドライバを確認してください`);
      if (refs === 0) {
        this.removePortEverywhere(p);
        net.note += `／${B.entityName} からポート ${p.name} を削除`;
      } else if (dir === 'out' && p.mode !== 'in') {
        this.removals.push({ op: 'changePortMode', entity: B.entityName, name: p.name, mode: 'in' });
        net.note += `／${B.entityName} 内で参照が残るためポート ${p.name} を in に変更`;
      }
    }
    net.newName = r;
    this.nets.push(net);
    return r;
  }

  removePortEverywhere(p) {
    for (const { arch, inst } of this.project.instantiationsOf(this.B.entityLower)) {
      this.removals.push({ op: 'removeAssoc', arch: archRef(arch), label: inst.label.name, map: 'port', formal: p.lower, index: p.index });
    }
    this.removals.push({ op: 'removeInterface', entity: this.B.entityName, clause: 'ports', name: p.name });
  }

  upSignal(x, dir, uSpan) {
    const { A, B, S } = this;
    const ov = this.netOv(x.nameTok.lower);
    const refs = B.countRefs(x.nameTok.lower, [uSpan, span(x.nameTok)]);
    const net = { id: x.nameTok.lower, name: x.name, cls: 'signal', dir };
    const type = ov.type || this.translate(x.typeText, `type of signal ${x.name}`);
    const sdefault = x.decl.default ? this.translate(B.file.tightText(x.decl.default)) : null;
    if (refs === 0) {
      const name = this.alloc(A, this.nameBase(x.nameTok.lower, x.name), ov.name, net);
      this.additions.decl.push({ op: 'addDecl', arch: archRef(A), signal: { name, type, default: sdefault } });
      if (this.options.removeUnused) this.removals.push({ op: 'removeSignal', arch: archRef(B), name: x.name });
      Object.assign(net, { action: 'move-signal', newName: name, type, fields: ['name', 'type'],
        note: `${this.U.label.name} 専用の信号なので ${A.entityName} に宣言` + (this.options.removeUnused ? `し ${B.entityName} から削除` : '') });
      this.nets.push(net);
      return name;
    }
    const suffix = dir === 'in' ? '_o' : dir === 'out' ? '_i' : '_io';
    const pmode = dir === 'in' ? 'out' : dir === 'out' ? 'in' : 'inout';
    const abbr = (this.options.abbr || '').trim();
    const pname = this.alloc(B, abbr ? this.nameBase(x.nameTok.lower, x.name) : x.name + suffix, ov.portName, net);
    const sname = this.alloc(A, this.nameBase(x.nameTok.lower, x.name), ov.name, net);
    this.additions.iface.push({ op: 'addInterface', entity: B.entityName, clause: 'ports', name: pname, mode: ov.mode || pmode, type: this.portType(B, x.typeText) });
    if (dir === 'in') this.additions.stmt.push({ op: 'addStatement', arch: archRef(B), text: `${pname} <= ${x.name};` });
    else if (dir === 'out') this.additions.stmt.push({ op: 'addStatement', arch: archRef(B), text: `${x.name} <= ${pname};` });
    else this.warnings.push(`inout の信号 '${x.name}' をポート '${pname}' で外に出しました。${B.entityName} 内の接続は手で行ってください`);
    this.additions.decl.push({ op: 'addDecl', arch: archRef(A), signal: { name: sname, type } });
    this.additions.assoc.push({ op: 'addAssoc', arch: archRef(A), label: S.label.name, map: 'port', formal: pname, actual: sname });
    if (pmode === 'in') {
      for (const o of this.otherInstantiations()) this.warnings.push(`新しい入力ポート '${pname}' を ${o.arch.entityName}/${o.inst.label.name} でも接続する必要があります`);
    }
    Object.assign(net, { action: 'export-port', newName: sname, portName: pname, mode: ov.mode || pmode, type, fields: ['name', 'portName', 'mode', 'type'],
      note: `${B.entityName} 内でも使われるため ポート ${pname} (${ov.mode || pmode}) と ${A.entityName} の信号 ${sname} を追加` });
    this.nets.push(net);
    return sname;
  }

  // ---------------------------------------------------------------- down: U in A -> B
  downSignalOrPort(c, dir, uSpan) {
    const { A, B, S } = this;
    const x = c.info;
    const lower = x.nameTok.lower;
    const ov = this.netOv(lower);
    const net = { id: lower, name: x.name, cls: c.cls, dir };
    if (!ov.forceNew) {
      const reuse = this.sAssocs.find(a => a.map === 'port' && a.formalInfo && isIdent(a.actualText) && a.actualText.toLowerCase() === lower);
      if (reuse && dir === 'in' && ['in', 'inout', 'buffer'].includes(reuse.formalInfo.mode)) {
        Object.assign(net, { action: 'reuse-port', newName: reuse.formalInfo.name, fields: ['forceNew'],
          note: `${S.label.name}.${reuse.formalInfo.name} に接続済みなので再利用` });
        this.nets.push(net);
        return reuse.formalInfo.name;
      }
    }
    const type0 = x.typeText;
    if (c.cls === 'signal' && A.countRefs(lower, [uSpan, span(x.nameTok)]) === 0) {
      const name = this.alloc(B, this.nameBase(lower, x.name), ov.name, net);
      const type = ov.type || this.translate(type0, `type of signal ${x.name}`);
      const dflt = x.decl.default ? this.translate(A.file.tightText(x.decl.default)) : null;
      this.additions.decl.push({ op: 'addDecl', arch: archRef(B), signal: { name, type, default: dflt } });
      if (this.options.removeUnused) this.removals.push({ op: 'removeSignal', arch: archRef(A), name: x.name });
      Object.assign(net, { action: 'move-signal', newName: name, type, fields: ['name', 'type'],
        note: `${this.U.label.name} 専用の信号なので ${B.entityName} に宣言` + (this.options.removeUnused ? `し ${A.entityName} から削除` : '') });
      this.nets.push(net);
      return name;
    }
    const name = this.alloc(B, this.nameBase(lower, x.name), ov.name, net);
    const mode = ov.mode || modeFromDir(dir);
    const type = ov.type || this.translate(this.portType(A, type0), `type of ${c.cls} ${x.name}`);
    this.additions.iface.push({ op: 'addInterface', entity: B.entityName, clause: 'ports', name, mode, type });
    this.additions.assoc.push({ op: 'addAssoc', arch: archRef(A), label: S.label.name, map: 'port', formal: name, actual: x.name });
    if (mode === 'in') {
      for (const o of this.otherInstantiations()) this.warnings.push(`新しい入力ポート '${name}' を ${o.arch.entityName}/${o.inst.label.name} でも接続する必要があります`);
    }
    if (c.cls === 'port' && x.mode === 'out' && dir === 'in') this.warnings.push(`'${x.name}' は ${A.entityName} の out ポートを読み出します（VHDL-2008 が必要）`);
    Object.assign(net, { action: 'new-port', newName: name, mode, type, fields: ['name', 'mode', 'type'],
      note: `${B.entityName} にポート ${name} (${mode}) を追加し ${S.label.name} で ${name} => ${x.name}` });
    this.nets.push(net);
    return name;
  }

  /** Repeat every change of B's generics/ports in the component declarations of B. */
  updateComponentDecls() {
    const { project, src, B } = this;
    const INTERFACE = ['addInterface', 'removeInterface', 'changePortMode'];
    const added = this.additions.iface.slice();
    const removed = this.removals.filter(o => INTERFACE.includes(o.op));
    if (added.length && B.entity.file !== B.file) this.ensureTypesVisible({ entity: B.entityName }, B.entity.file, added);
    if (!added.length && !removed.length) return;
    const decls = project.componentDeclsOf(B.entityLower);
    for (const { ref, file } of decls) {
      for (const o of removed) this.removals.push({ ...o, comp: ref });
      for (const o of added) this.additions.iface.push({ ...o, comp: ref });
      if (file !== src.file) this.ensureTypesVisible(ref, file, added);
    }
    if (decls.length) this.warnings.push(`${B.entityName} のコンポーネント宣言にも反映します（${[...new Set(decls.map(d => d.file.rel))].join(', ')}）`);
  }

  /** Bring the use clauses of the source file to a unit that receives ports of a type it does not mention yet. */
  ensureTypesVisible(unit, file, ifaces) {
    const { src } = this;
    const known = new Set(tokenize(file.text).map(t => t.lower));
    const unknown = ifaces.some(o => { const t = tokenize(o.type)[0]; return !STANDARD_TYPES.has(t.lower) && !known.has(t.lower); });
    if (!unknown) return;
    const norm = (f, u) => f.tightText(u).replace(/\s+/g, ' ').toLowerCase();
    const uses = f => f.ast.units.filter(u => u.kind === 'use').map(u => norm(f, u));
    const have = new Set(uses(file));
    for (const clause of new Set(uses(src.file))) {
      if (have.has(clause)) continue;
      if (this.options.addUse === false) { this.warnings.push(`${file.rel} に '${clause}' がありません（${src.file.rel} では使用）`); continue; }
      const lib = /^use\s+([a-z]\w*)\./i.exec(clause);
      this.additions.decl.push({ op: 'addContext', ...unit, text: clause, lib: lib ? lib[1] : null });
      this.warnings.push(`${file.rel} に '${clause}' を追加します`);
    }
  }

  /**
   * Type for a new port: constants of the architecture are not visible in the entity, so they are replaced
   * by their value; types declared in the architecture cannot be used in a port at all.
   */
  portType(arch, text, depth = 0) {
    const edits = [];
    for (const t of freeIdentifiers(text, 0, text.length)) {
      const c = classify(arch, t.lower);
      if (c.cls === 'constant' && c.info.decl.default && depth < 8) {
        const v = this.portType(arch, arch.file.tightText(c.info.decl.default), depth + 1);
        edits.push({ start: t.start, end: t.end, text: isSimpleToken(v) ? v : `(${v})` });
      } else if (arch.node.decls.some(d => (d.kind === 'type' || d.kind === 'decl') && (() => {
        const k = tokenize(arch.file.text, d.start, d.end);
        return ['type', 'subtype'].includes(k[0].lower) && k[1].lower === t.lower;
      })())) {
        this.warnings.push(`型 ${t.text} は ${arch.entityName}(${arch.name}) の中で宣言されているため、ポートに使えません。パッケージに移してください`);
      }
    }
    return T.applyEdits(text, edits);
  }

  checkUnitVisibility() {
    const { src, dst, U } = this;
    const unit = U.unit;
    const parts = unit.name.parts;
    if (unit.kind === 'component') {
      const lower = parts[parts.length - 1].lower;
      const decl = src.componentDecl(lower);
      const have = dst.node.decls.find(d => d.kind === 'component' && d.name.lower === lower);
      if (decl && decl.local && !have) {
        const f = decl.file;
        const ts = tightSpan(f.text, decl.node.start, decl.node.end);
        const blockStart = T.onlyWsBefore(f.text, ts.start) ? T.lineStart(f.text, ts.start) : ts.start;
        const txt = T.reindent(f.text.slice(blockStart, ts.end), T.indentOf(f.text, ts.start), '');
        this.additions.decl.push({ op: 'addDecl', arch: archRef(dst), text: txt });
        this.warnings.push(`コンポーネント宣言 ${decl.node.name.name} を ${dst.entityName}(${dst.name}) にコピーします`);
      } else if (decl && !decl.local && !have) {
        if (!new RegExp(`\\buse\\s+[\\w.]*\\b${decl.pkg}\\b`, 'i').test(dst.file.text)) {
          this.warnings.push(`コンポーネント ${parts[parts.length - 1].name} はパッケージ ${decl.pkg} のものです。${dst.file.rel} に use 節が必要です`);
        }
      } else if (!decl && !have) {
        this.warnings.push(`コンポーネント ${parts[parts.length - 1].name} の宣言が見つかりません`);
      }
    } else if (parts.length > 1) {
      const lib = parts[0].lower;
      if (lib !== 'work' && !(dst.file.ast.units.some(u => u.kind === 'library' && u.names.some(n => n.lower === lib)))) {
        this.warnings.push(`${dst.file.rel} でライブラリ ${parts[0].name} が宣言されていません`);
      }
    }
    if (src.file !== dst.file) {
      const norm = u => src.file.text.slice(u.start, u.end).replace(/\s+/g, ' ').trim().toLowerCase();
      const dstUses = new Set(dst.file.ast.units.filter(u => u.kind === 'use').map(u => dst.file.text.slice(u.start, u.end).replace(/\s+/g, ' ').trim().toLowerCase()));
      for (const u of src.file.ast.units.filter(u => u.kind === 'use')) {
        const clause = norm(u).replace(/\s*;$/, '') + ';';
        if (dstUses.has(norm(u))) continue;
        if (this.options.addUse === false) {
          this.warnings.push(`${dst.file.rel} に '${clause}' がありません（${src.file.rel} では使用）`);
        } else {
          const lib = /^use\s+([a-z]\w*)\./i.exec(clause);
          this.additions.decl.unshift({ op: 'addContext', arch: archRef(dst), text: clause, lib: lib ? lib[1] : null });
          this.warnings.push(`${dst.file.rel} に '${clause}' を追加します`);
        }
      }
    }
  }
}

function samePrefix(a, b) {
  let i = 0;
  while (i < a.length && i < b.length && a[i].toLowerCase() === b[i].toLowerCase()) i++;
  return i;
}

/**
 * Plan (and simulate) moving instance `srcPath` (array: root, ..., label) so that it becomes a child of
 * hierarchy node `dstPath` (array: root, ..., label). Returns { steps, project (after), error? }.
 * overrides: { [stepIndex]: { label, nets: { [lowerId]: { name, portName, mode, type, forceNew } } } }
 */
function planMove(project, srcPath, dstPath, overrides = {}, options = {}) {
  if (srcPath.length < 2) throw new Error('トップは移動できません');
  if (options.abbr && options.abbr.trim()) {
    const bad = invalidIdentifier(options.abbr.trim().replace(/_$/, ''));
    if (bad) throw new Error(`略称 '${options.abbr}' は使えません（${bad}）`);
  }
  const parent = srcPath.slice(0, -1);
  const pre = samePrefix(srcPath, dstPath);
  if (pre === srcPath.length) throw new Error('自分自身やその配下には移動できません');
  if (parent.length === dstPath.length && samePrefix(parent, dstPath) === parent.length) throw new Error('すでにその階層にあります');
  const lca = samePrefix(parent, dstPath);
  const ups = parent.length - lca;
  const downs = dstPath.slice(lca);

  let cur = project;
  let parentPath = parent.slice();
  let label = srcPath[srcPath.length - 1];
  const steps = [];
  const run = (kind, ctx) => {
    const idx = steps.length;
    const step = new StepPlanner(cur, kind, ctx, overrides[idx], options).plan();
    step.index = idx;
    for (const op of step.ops) cur = execOp(cur, op);
    steps.push(step);
    label = step.label;
  };
  for (let i = 0; i < ups; i++) {
    const { arch: B, chain } = cur.resolvePath(parentPath);
    const last = chain[chain.length - 1];
    if (last.nested) throw new Error(`${last.inst.label.name} は generate/block 文の中にあるため、そこからの移動には対応していません`);
    const A = last.parentArch;
    const S = last.inst;
    const U = B.instance(label);
    if (!U) throw new Error(`${B.entityName} の直下にインスタンス ${label} がありません`);
    run('up', { A, B, S, U });
    parentPath = parentPath.slice(0, -1);
  }
  for (const d of downs) {
    const { arch: A } = cur.resolvePath(parentPath);
    const found = A.allInstances().find(x => x.inst.label.lower === d.toLowerCase());
    if (!found) throw new Error(`${A.entityName} にインスタンス ${d} がありません`);
    if (found.nested) throw new Error(`${d} は generate/block 文の中にあるため、そこへの移動には対応していません`);
    const S = found.inst;
    const r = cur.resolveInstance(A, S);
    if (!r.arch) throw new Error(`${d} (${r.unitName}) のアーキテクチャが見つかりません`);
    const B = r.arch;
    const U = A.instance(label);
    if (!U) throw new Error(`${A.entityName} の直下にインスタンス ${label} がありません`);
    run('down', { A, B, S, U });
    parentPath = [...parentPath, d];
  }
  return { steps, project: cur, finalPath: [...parentPath, label] };
}

module.exports = { planMove, assocsOf, classify, invalidIdentifier };
