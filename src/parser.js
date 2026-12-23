'use strict';
// Builds the peggy parser from grammar/vhdl.peggy (once, at load time) and
// exposes parseVhdl(text) -> { units } or throws an Error with line/column.
const fs = require('fs');
const path = require('path');
const peggy = require('peggy');

const GRAMMAR_PATH = path.join(__dirname, '..', 'grammar', 'vhdl.peggy');
let parser = null;

function getParser() {
  if (!parser) {
    parser = peggy.generate(fs.readFileSync(GRAMMAR_PATH, 'utf8'), { cache: true });
  }
  return parser;
}

function parseVhdl(text) {
  try {
    return getParser().parse(text);
  } catch (e) {
    if (e.location) {
      const { line, column } = e.location.start;
      const err = new Error(`line ${line}, column ${column}: ${e.message}`);
      err.line = line;
      err.column = column;
      throw err;
    }
    throw e;
  }
}

module.exports = { parseVhdl };
