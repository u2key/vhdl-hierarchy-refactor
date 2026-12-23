'use strict';
// Project model: loads VHDL files, parses them and indexes entities,
// architectures, instances and the instance hierarchy.
const fs = require('fs');
const path = require('path');
const { parseVhdl } = require('./parser');
const { tightSpan, tokenize } = require('./lexer');

const VHDL_EXT = /\.(vhd|vhdl|vho|vhf)$/i;
const SKIP_DIRS = new Set(['.git', 'node_modules', '.svn', '.hg']);

function listVhdlFiles(root) {
  const out = [];
  (function walk(dir) {
    let ents;
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    ents.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of ents) {
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(path.join(dir, e.name)); }
      else if (e.isFile() && VHDL_EXT.test(e.name)) out.push(path.join(dir, e.name));
    }
  })(root);
  return out;
}

function lineCol(text, offset) {
  let line = 1, last = 0;
  for (let i = 0; i < offset && i < text.length; i++) if (text.charCodeAt(i) === 10) { line++; last = i + 1; }
  return { line, column: offset - last + 1 };
}

class SourceFile {
  constructor(rel, text) {
    this.rel = rel;
    this.text = text;
    this.ast = null;
    this.error = null;
    try { this.ast = parseVhdl(text); } catch (e) { this.error = e.message; }
  }
  slice(a, b) { return this.text.slice(a, b); }
  tight(node) { return tightSpan(this.text, node.start, node.end); }
  tightText(node) { const s = this.tight(node); return this.text.slice(s.start, s.end); }
  lineOf(offset) { return lineCol(this.text, offset).line; }
}

/** Interface element list -> flat [{name, lower, mode, typeText, defaultText, elem, nameTok, index}] */
function flattenInterface(file, clause) {
  if (!clause) return [];
  const out = [];
  for (const elem of clause.list) {
    if (elem.kind !== 'iface') continue;
    const typeText = file.tightText(elem.subtype);
    const defaultText = elem.default ? file.tightText(elem.default) : null;
    for (const n of elem.names) {
      out.push({
        name: n.name, lower: n.lower, mode: elem.mode ? elem.mode.mode : (clause.kind === 'port-clause' ? 'in' : null),
        explicitMode: !!elem.mode, typeText, defaultText, elem, nameTok: n, index: out.length,
      });
    }
  }
  return out;
}

class Project {
  constructor(root) {
    this.root = path.resolve(root);
    this.files = new Map();
  }

  static load(root) {
    const p = new Project(root);
    for (const abs of listVhdlFiles(p.root)) {
      const rel = path.relative(p.root, abs).split(path.sep).join('/');
      p.files.set(rel, new SourceFile(rel, fs.readFileSync(abs, 'utf8')));
    }
    p.index();
    return p;
  }

  /** Create a project from an in-memory {rel: text} map (used for previews and tests). */
  static fromTexts(root, texts) {
    const p = new Project(root);
    for (const [rel, text] of Object.entries(texts)) p.files.set(rel, new SourceFile(rel, text));
    p.index();
    return p;
  }

  texts() {
    const o = {};
    for (const [rel, f] of this.files) o[rel] = f.text;
    return o;
  }

  index() {
    this.entities = new Map();
    this.archs = [];
    this.packages = new Map();
    for (const file of this.files.values()) {
      if (!file.ast) continue;
      for (const u of file.ast.units) {
        if (u.kind === 'entity') {
          this.entities.set(u.name.lower, {
            name: u.name.name, lower: u.name.lower, file, node: u, archs: [],
            generics: flattenInterface(file, u.generics), ports: flattenInterface(file, u.ports),
          });
        } else if (u.kind === 'package') {
          const comps = new Map();
          for (const d of u.decls) if (d.kind === 'component') comps.set(d.name.lower, { file, node: d });
          this.packages.set(u.name.lower, { name: u.name.name, file, node: u, components: comps });
        }
      }
    }
    for (const file of this.files.values()) {
      if (!file.ast) continue;
      for (const u of file.ast.units) {
        if (u.kind !== 'architecture') continue;
        const arch = new Arch(this, file, u);
        this.archs.push(arch);
        const ent = this.entities.get(u.entity.lower);
        if (ent) ent.archs.push(arch);
      }
    }
  }

  entity(lower) { return this.entities.get(lower.toLowerCase()); }

  /** Default architecture of an entity (VHDL: the most recently analysed one; we take the last one found). */
  archOf(entityLower, archLower) {
    const ent = this.entity(entityLower);
    if (!ent || !ent.archs.length) return null;
    if (archLower) return ent.archs.find(a => a.lower === archLower.toLowerCase()) || null;
    return ent.archs[ent.archs.length - 1];
  }

  findArch(entityLower, archLower) {
    return this.archs.find(a => a.entityLower === entityLower.toLowerCase() && a.lower === archLower.toLowerCase()) || null;
  }

  /** Resolve the design unit an instance refers to. */
  resolveInstance(arch, inst) {
    const unit = inst.unit;
    const parts = unit.name.parts;
    const last = parts[parts.length - 1].lower;
    const res = { kind: unit.kind, unitName: parts[parts.length - 1].name, unitLower: last, entity: null, arch: null, component: null };
    if (unit.kind === 'configuration') return res;
    if (unit.kind === 'component') res.component = arch.componentDecl(last);
    res.entity = this.entity(last) || null;
    if (res.entity) res.arch = this.archOf(last, unit.arch ? unit.arch.lower : null);
    return res;
  }

  /** Port interface of the unit an instance refers to (entity preferred, else component declaration). */
  unitInterface(arch, inst) {
    const r = this.resolveInstance(arch, inst);
    if (r.entity) return { ports: r.entity.ports, generics: r.entity.generics, source: 'entity', resolved: r };
    if (r.component) {
      return {
        ports: flattenInterface(r.component.file, r.component.node.ports),
        generics: flattenInterface(r.component.file, r.component.node.generics),
        source: 'component', resolved: r,
      };
    }
    return { ports: [], generics: [], source: null, resolved: r };
  }

  /** All instantiations of an entity anywhere in the project: [{arch, inst}] */
  instantiationsOf(entityLower) {
    const out = [];
    for (const a of this.archs) {
      for (const { inst } of a.allInstances()) {
        const r = this.resolveInstance(a, inst);
        if (r.entity && r.entity.lower === entityLower) out.push({ arch: a, inst });
      }
    }
    return out;
  }

  /** Instance hierarchy as a tree (roots = entities with an architecture that nobody instantiates). */
  hierarchy() {
    const instantiated = new Set();
    for (const a of this.archs) {
      for (const { inst } of a.allInstances()) {
        const r = this.resolveInstance(a, inst);
        if (r.entity) instantiated.add(r.entity.lower);
      }
    }
    const roots = [];
    for (const ent of this.entities.values()) {
      if (instantiated.has(ent.lower) || !ent.archs.length) continue;
      const arch = this.archOf(ent.lower);
      roots.push(this._node(ent.name, arch, null, null, [], new Set()));
    }
    roots.sort((a, b) => b.descendants - a.descendants || a.entity.localeCompare(b.entity));
    return roots;
  }

  _node(pathName, arch, inst, parentArch, pathParts, seen) {
    const parts = [...pathParts, pathName];
    const node = {
      id: parts.join('/'),
      path: parts,
      label: inst ? inst.label.name : null,
      entity: arch ? arch.entityName : null,
      arch: arch ? arch.name : null,
      file: arch ? arch.file.rel : null,
      line: inst ? parentArch.file.lineOf(inst.label.start) : (arch ? arch.file.lineOf(arch.node.start) : null),
      instFile: inst ? parentArch.file.rel : null,
      children: [],
      descendants: 0,
      movable: false,
      nested: false,
    };
    if (!arch) return node;
    const key = arch.entityLower + '(' + arch.lower + ')';
    if (seen.has(key)) { node.recursive = true; return node; }
    const seen2 = new Set(seen); seen2.add(key);
    for (const { inst: ci, nested, container } of arch.allInstances()) {
      const r = this.resolveInstance(arch, ci);
      const child = this._node(ci.label.name, r.arch, ci, arch, parts, seen2);
      child.unit = r.unitName;
      child.unitKind = r.kind;
      child.nested = nested;
      child.container = container;
      child.movable = !nested;
      child.resolved = !!r.arch;
      if (!r.arch) { child.entity = r.entity ? r.entity.name : r.unitName; }
      node.children.push(child);
      node.descendants += 1 + child.descendants;
    }
    return node;
  }

  /** Locate the architecture context of a hierarchy path (array of names). Returns {arch, chain:[{arch, inst}]}. */
  resolvePath(parts) {
    const rootEnt = this.entity(parts[0]);
    if (!rootEnt) throw new Error(`unknown root entity '${parts[0]}'`);
    let arch = this.archOf(rootEnt.lower);
    const chain = [{ arch, inst: null }];
    for (let i = 1; i < parts.length; i++) {
      if (!arch) throw new Error(`no architecture for '${parts.slice(0, i).join('/')}'`);
      const found = arch.allInstances().find(x => x.inst.label.lower === parts[i].toLowerCase());
      if (!found) throw new Error(`instance '${parts[i]}' not found in ${arch.entityName}(${arch.name})`);
      const r = this.resolveInstance(arch, found.inst);
      chain.push({ arch: r.arch, inst: found.inst, parentArch: arch, nested: found.nested });
      arch = r.arch;
    }
    return { arch, chain };
  }
}

class Arch {
  constructor(project, file, node) {
    this.project = project;
    this.file = file;
    this.node = node;
    this.name = node.name.name;
    this.lower = node.name.lower;
    this.entityName = node.entity.name;
    this.entityLower = node.entity.lower;
  }
  get entity() { return this.project.entity(this.entityLower); }

  get signals() {
    if (!this._signals) {
      this._signals = new Map();
      for (const d of this.node.decls) {
        if (d.kind !== 'signal') continue;
        for (const n of d.names) this._signals.set(n.lower, { name: n.name, decl: d, nameTok: n, typeText: this.file.tightText(d.subtype) });
      }
    }
    return this._signals;
  }
  get constants() {
    if (!this._constants) {
      this._constants = new Map();
      for (const d of this.node.decls) {
        if (d.kind !== 'constant') continue;
        for (const n of d.names) this._constants.set(n.lower, { name: n.name, decl: d, nameTok: n, typeText: this.file.tightText(d.subtype) });
      }
    }
    return this._constants;
  }
  componentDecl(lower) {
    for (const d of this.node.decls) if (d.kind === 'component' && d.name.lower === lower) return { file: this.file, node: d, local: true };
    // components visible through packages (any package in the project; good enough for a hint)
    for (const pkg of this.project.packages.values()) {
      const c = pkg.components.get(lower);
      if (c) return { file: c.file, node: c.node, local: false, pkg: pkg.name };
    }
    return null;
  }
  /** Top-level instances (movable). */
  get instances() { return this.node.stmts.filter(s => s.kind === 'instance'); }
  instance(lowerLabel) { return this.instances.find(i => i.label.lower === lowerLabel.toLowerCase()) || null; }

  /** All instances including those nested in generate/block statements. */
  allInstances() {
    const out = [];
    const walk = (stmts, nested, container) => {
      for (const s of stmts) {
        if (s.kind === 'instance') out.push({ inst: s, nested, container });
        else if (s.kind === 'block') walk(s.stmts, true, s.label.name);
        else if (s.kind === 'generate') for (const b of s.bodies) walk(b.stmts, true, s.label.name);
      }
    };
    walk(this.node.stmts, false, null);
    return out;
  }

  /** Lower-case identifiers that appear anywhere in the entity + architecture text. */
  usedNames() {
    const set = new Set();
    const add = (file, node) => { for (const t of tokenize(file.text, node.start, node.end)) if (t.type === 'id' || t.type === 'extid') set.add(t.lower); };
    add(this.file, this.node);
    const ent = this.entity;
    if (ent) add(ent.file, ent.node);
    return set;
  }

  /** Count identifier references inside the architecture, excluding the given [start,end) ranges. */
  countRefs(lower, excludes = []) {
    let n = 0;
    for (const t of tokenize(this.file.text, this.node.start, this.node.end)) {
      if (t.lower !== lower) continue;
      if (excludes.some(r => t.start >= r.start && t.start < r.end)) continue;
      const prev = this.file.text.slice(Math.max(0, t.start - 1), t.start);
      if (prev === '.') continue;
      n++;
    }
    return n;
  }
}

module.exports = { Project, Arch, SourceFile, flattenInterface, lineCol, listVhdlFiles };
