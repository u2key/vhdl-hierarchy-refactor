'use strict';
// Text-level editing primitives that keep diffs minimal: new items are appended
// after the last existing item of a list / declarative part / statement part,
// following the indentation and column alignment of that last item.
const { tokenize, tightSpan } = require('./lexer');

function lineStart(text, pos) { return text.lastIndexOf('\n', pos - 1) + 1; }
function lineEnd(text, pos) { const i = text.indexOf('\n', pos); return i < 0 ? text.length : i; }
function col(text, pos) { return pos - lineStart(text, pos); }
function indentOf(text, pos) { const s = lineStart(text, pos); return /^[ \t]*/.exec(text.slice(s))[0]; }
function onlyWsBefore(text, pos) { return /^[ \t]*$/.test(text.slice(lineStart(text, pos), pos)); }
/** After `pos` until the end of the line there is only whitespace and/or a line comment. */
function onlyWsOrCommentAfter(text, pos) {
  const rest = text.slice(pos, lineEnd(text, pos));
  return /^[ \t\r]*(--.*)?$/.test(rest);
}
function sameLine(text, a, b) { return !text.slice(Math.min(a, b), Math.max(a, b)).includes('\n'); }
function isBlankLine(text, s) { const e = lineEnd(text, s); return /^[ \t\r]*$/.test(text.slice(s, e)); }

/** Guess one indentation step of a file (default two spaces). */
function indentUnit(text) {
  const counts = new Map();
  let prev = 0;
  for (const line of text.split('\n')) {
    if (!line.trim() || line.trim().startsWith('--')) continue;
    if (line.startsWith('\t')) return '\t';
    const n = /^ */.exec(line)[0].length;
    const d = n - prev;
    if (d > 0 && d <= 8) counts.set(d, (counts.get(d) || 0) + 1);
    prev = n;
  }
  let best = 2, bestN = 0;
  for (const [d, n] of counts) if (n > bestN) { best = d; bestN = n; }
  return ' '.repeat(best);
}

/** Position of the first token at/after `pos` (skipping comments/whitespace). */
function nextTokenAt(text, pos) {
  const t = tokenize(text, pos, Math.min(text.length, pos + 4096))[0];
  return t || null;
}

function padTo(s, width) { return s.length < width ? s + ' '.repeat(width - s.length) : s + ' '; }

/**
 * Append items to a separated list (interface list with ';' or association list with ',').
 * elems: tight spans of existing elements, open/close: offsets of '(' and ')'.
 * Returns edits.
 */
function appendToList(text, elems, open, close, sep, items) {
  const last = elems[elems.length - 1];
  const first = elems[0];
  const multiLine = !sameLine(text, open, last.end) || !sameLine(text, first.start, last.end);
  if (!multiLine) {
    return [{ start: last.end, end: last.end, text: items.map(i => `${sep} ${i}`).join('') }];
  }
  const indent = onlyWsBefore(text, last.start) ? indentOf(text, last.start) : ' '.repeat(col(text, last.start));
  if (sameLine(text, last.end, close)) {
    // `last);` -> `last;\n  new);`
    return [{ start: last.end, end: last.end, text: items.map(i => `${sep}\n${indent}${i}`).join('') }];
  }
  const le = lineEnd(text, last.end);
  return [
    { start: last.end, end: last.end, text: sep },
    { start: le, end: le, text: items.map(i => `\n${indent}${i}`).join(sep) },
  ];
}

/** Format an interface element aligned like `ref` (an iface AST node). */
function formatIfaceElem(text, ref, name, mode, type, dflt) {
  let s;
  if (ref && ref.kind === 'iface' && sameLine(text, ref.names[0].start, ref.subtype.start)) {
    const nameW = ref.colon - ref.names[0].start;
    const afterColonStart = ref.mode ? ref.mode.start : ref.subtype.start;
    const gap = Math.max(1, afterColonStart - ref.colon - 1);
    s = padTo(name, nameW) + ':' + ' '.repeat(gap);
    if (mode) {
      if (ref.mode) s += padTo(mode, ref.subtype.start - ref.mode.start);
      else s += mode + ' ';
    }
  } else {
    s = name + ' : ' + (mode ? mode + ' ' : '');
  }
  s += type;
  if (dflt) s += ' := ' + dflt;
  return s;
}

/** Format an association `formal => actual` aligned like `ref` (an assoc AST node). */
function formatAssoc(text, ref, formal, actual) {
  if (ref && ref.formal) {
    const ft = tightSpan(text, ref.formal.start, ref.formal.end);
    const arrow = text.indexOf('=>', ft.end);
    const at = tightSpan(text, ref.actual.start, ref.actual.end);
    if (arrow >= 0 && sameLine(text, ft.start, at.start)) {
      const gap = Math.max(1, at.start - arrow - 2);
      return padTo(formal, arrow - ft.start) + '=>' + ' '.repeat(gap) + actual;
    }
  }
  return `${formal} => ${actual}`;
}

/**
 * Remove element `index` of a separated list. Returns edits, or null when it is the only element
 * (the caller has to remove the whole clause).
 */
function removeFromList(text, elems, index, sep) {
  if (elems.length <= 1) return null;
  const t = elems[index];
  if (index < elems.length - 1) {
    const sepTok = nextTokenAt(text, t.end);
    const sepEnd = sepTok && sepTok.text === sep ? sepTok.end : t.end;
    const next = elems[index + 1];
    if (onlyWsBefore(text, t.start) && onlyWsOrCommentAfter(text, sepEnd) && !sameLine(text, sepEnd, next.start)) {
      return [{ start: lineStart(text, t.start), end: lineEnd(text, sepEnd) + 1, text: '' }];
    }
    return [{ start: t.start, end: next.start, text: '' }];
  }
  const prev = elems[index - 1];
  const sepTok = nextTokenAt(text, prev.end);
  if (sepTok && sepTok.text === sep && onlyWsBefore(text, t.start) && onlyWsOrCommentAfter(text, t.end)) {
    return [
      { start: sepTok.start, end: sepTok.end, text: '' },
      { start: lineStart(text, t.start), end: lineEnd(text, t.end) + 1, text: '' },
    ];
  }
  return [{ start: prev.end, end: t.end, text: '' }];
}

/** Remove [start,end) and, when it occupies whole lines, those lines. */
function removeSpanLines(text, start, end) {
  if (onlyWsBefore(text, start) && onlyWsOrCommentAfter(text, end)) {
    return { start: lineStart(text, start), end: Math.min(text.length, lineEnd(text, end) + 1), text: '' };
  }
  // remove leading whitespace too so that `a  b` does not become `a   b`
  let s = start;
  while (s > 0 && (text[s - 1] === ' ' || text[s - 1] === '\t')) s--;
  return { start: s, end, text: '' };
}

/** Insert one or more lines right after the line that contains `pos`. */
function insertLinesAfter(text, pos, lines) {
  const le = lineEnd(text, pos);
  return { start: le, end: le, text: lines.map(l => '\n' + l).join('') };
}

/** Insert lines before the line containing `pos` (or inline if `pos` is not at a line start). */
function insertLinesBefore(text, pos, lines) {
  if (onlyWsBefore(text, pos)) {
    const ls = lineStart(text, pos);
    return { start: ls, end: ls, text: lines.map(l => l + '\n').join('') };
  }
  return { start: pos, end: pos, text: '\n' + lines.join('\n') + '\n' };
}

/** Re-indent a block of lines: strip `fromIndent` where present, then prefix `toIndent`. */
function reindent(block, fromIndent, toIndent) {
  return block.split('\n').map(l => {
    if (!l.trim()) return '';
    const stripped = l.startsWith(fromIndent) ? l.slice(fromIndent.length) : l.replace(/^[ \t]+/, '');
    return toIndent + stripped;
  }).join('\n');
}

/** Apply non-overlapping edits {start,end,text}; edits at the same position keep their order. */
function applyEdits(text, edits) {
  const sorted = edits.map((e, i) => ({ ...e, i })).sort((a, b) => a.start - b.start || a.i - b.i);
  for (let k = 1; k < sorted.length; k++) {
    if (sorted[k].start < sorted[k - 1].end) throw new Error('internal error: overlapping edits');
  }
  let out = '', pos = 0;
  for (const e of sorted) { out += text.slice(pos, e.start) + e.text; pos = e.end; }
  return out + text.slice(pos);
}

module.exports = {
  lineStart, lineEnd, col, indentOf, onlyWsBefore, onlyWsOrCommentAfter, sameLine, isBlankLine, indentUnit,
  nextTokenAt, appendToList, formatIfaceElem, formatAssoc, removeFromList, removeSpanLines,
  insertLinesAfter, insertLinesBefore, reindent, applyEdits,
};
