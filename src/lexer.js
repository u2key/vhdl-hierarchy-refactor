'use strict';
// Lightweight VHDL tokenizer used for identifier-level analysis
// (usage counting, renaming inside a span, exact token boundaries).
// The structural parse itself is done by the peggy grammar (grammar/vhdl.peggy).

const ID_START = /[A-Za-z]/;
const ID_CHAR = /[A-Za-z0-9_]/;

// Multi-character delimiters, longest first.
const DELIMS = ['?/=', '?<=', '?>=', '<=>', '**', '=>', ':=', '/=', '>=', '<=', '<>', '??', '?=', '?<', '?>', '<<', '>>'];

/**
 * Tokenize `text` between offsets [start, end).
 * Returns tokens {type, text, start, end, lower}; comments and whitespace are skipped.
 * type: 'id' | 'extid' | 'num' | 'str' | 'bitstr' | 'char' | 'op'
 */
function tokenize(text, start = 0, end = text.length) {
  const toks = [];
  let i = start;
  const prevAllowsAttribute = () => {
    const p = toks[toks.length - 1];
    if (!p) return false;
    return (p.type === 'id' && !RESERVED.has(p.lower)) || p.type === 'extid' || (p.type === 'op' && (p.text === ')' || p.text === ']'))
      || p.type === 'str'; // e.g. "abc"'length is rare, keep simple
  };
  while (i < end) {
    const c = text[i];
    // whitespace
    if (c === ' ' || c === '\t' || c === '\r' || c === '\n' || c === '\f' || c === '\v') { i++; continue; }
    // line comment
    if (c === '-' && text[i + 1] === '-') {
      while (i < end && text[i] !== '\n') i++;
      continue;
    }
    // block comment (VHDL-2008)
    if (c === '/' && text[i + 1] === '*') {
      const j = text.indexOf('*/', i + 2);
      i = j < 0 ? end : j + 2;
      continue;
    }
    const s = i;
    if (ID_START.test(c)) {
      // bit string literal: [size]B"..." etc. handled when id followed directly by "
      while (i < end && ID_CHAR.test(text[i])) i++;
      const word = text.slice(s, i);
      if (text[i] === '"' && /^(b|o|x|d|ub|uo|ux|sb|so|sx)$/i.test(word)) {
        i++;
        while (i < end && text[i] !== '"') i++;
        i++;
        toks.push(mk('bitstr', text, s, i));
        continue;
      }
      toks.push(mk('id', text, s, i));
      continue;
    }
    if (c === '\\') { // extended identifier
      i++;
      while (i < end) {
        if (text[i] === '\\') {
          if (text[i + 1] === '\\') { i += 2; continue; }
          i++; break;
        }
        i++;
      }
      toks.push(mk('extid', text, s, i));
      continue;
    }
    if (/[0-9]/.test(c)) {
      // decimal / based literal, possibly followed by bit string (e.g. 8x"FF")
      while (i < end && /[0-9_]/.test(text[i])) i++;
      if (text[i] === '#' || text[i] === ':') {
        const d = text[i];
        const j = text.indexOf(d, i + 1);
        if (j > 0 && j - i < 64) {
          i = j + 1;
          if (/[eE]/.test(text[i])) { i++; if (/[+-]/.test(text[i])) i++; while (i < end && /[0-9_]/.test(text[i])) i++; }
          toks.push(mk('num', text, s, i));
          continue;
        }
      }
      if (/[A-Za-z]/.test(text[i])) {
        let k = i;
        while (k < end && /[A-Za-z]/.test(text[k])) k++;
        if (text[k] === '"' && /^(b|o|x|d|ub|uo|ux|sb|so|sx)$/i.test(text.slice(i, k))) {
          i = k + 1;
          while (i < end && text[i] !== '"') i++;
          i++;
          toks.push(mk('bitstr', text, s, i));
          continue;
        }
      }
      if (text[i] === '.' && /[0-9]/.test(text[i + 1])) { i++; while (i < end && /[0-9_]/.test(text[i])) i++; }
      if (/[eE]/.test(text[i]) && /[0-9+-]/.test(text[i + 1])) { i++; if (/[+-]/.test(text[i])) i++; while (i < end && /[0-9_]/.test(text[i])) i++; }
      toks.push(mk('num', text, s, i));
      continue;
    }
    if (c === '"') {
      i++;
      while (i < end) {
        if (text[i] === '"') { if (text[i + 1] === '"') { i += 2; continue; } i++; break; }
        if (text[i] === '\n') break;
        i++;
      }
      toks.push(mk('str', text, s, i));
      continue;
    }
    if (c === "'") {
      // character literal unless this tick is an attribute / qualified-expression tick
      if (!prevAllowsAttribute() && text[i + 2] === "'") {
        i += 3;
        toks.push(mk('char', text, s, i));
        continue;
      }
      i++;
      toks.push(mk('op', text, s, i));
      continue;
    }
    let matched = null;
    for (const d of DELIMS) {
      if (text.startsWith(d, i)) { matched = d; break; }
    }
    if (matched) { i += matched.length; toks.push(mk('op', text, s, i)); continue; }
    i++;
    toks.push(mk('op', text, s, i));
  }
  return toks;
}

function mk(type, text, s, e) {
  const t = text.slice(s, e);
  return { type, text: t, start: s, end: e, lower: type === 'extid' ? t : t.toLowerCase() };
}

/** Exact span [start,end) of the meaningful tokens inside a loose range. */
function tightSpan(text, start, end) {
  const toks = tokenize(text, start, end);
  if (!toks.length) return { start, end: start };
  return { start: toks[0].start, end: toks[toks.length - 1].end };
}

/**
 * Identifiers that are "free names" in an expression: skips selected-name suffixes (a.b -> only a),
 * attribute names (x'range -> only x), and formal names before '=>' inside the expression
 * (e.g. function calls with named association).
 */
function freeIdentifiers(text, start, end) {
  const toks = tokenize(text, start, end);
  const out = [];
  for (let k = 0; k < toks.length; k++) {
    const t = toks[k];
    if (t.type !== 'id' && t.type !== 'extid') continue;
    const prev = toks[k - 1];
    if (prev && prev.type === 'op' && (prev.text === '.' || prev.text === "'")) continue;
    const next = toks[k + 1];
    if (next && next.type === 'op' && next.text === '=>') continue;
    if (RESERVED.has(t.lower)) continue;
    out.push(t);
  }
  return out;
}

const RESERVED = new Set(`abs access after alias all and architecture array assert assume attribute begin block body buffer bus
case component configuration constant context cover default disconnect downto else elsif end entity exit fairness file for force
function generate generic group guarded if impure in inertial inout is label library linkage literal loop map mod nand new next nor
not null of on open or others out package parameter port postponed procedure process property protected pure range record register
reject release rem report restrict return rol ror select sequence severity shared signal sla sll sra srl strong subtype then to transport
type unaffected units until use variable view vmode vprop vunit wait when while with xnor xor`.split(/\s+/));

module.exports = { tokenize, tightSpan, freeIdentifiers, RESERVED };
