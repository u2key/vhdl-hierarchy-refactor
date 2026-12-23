'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const { Project } = require('../src/project');
const { planMove } = require('../src/refactor');

const DEMO = path.join(__dirname, 'fixtures', 'demo');
const loadDemo = () => Project.fromTexts('/', Object.fromEntries(fs.readdirSync(DEMO).sort().map(f => [f, fs.readFileSync(path.join(DEMO, f), 'utf8')])));
const ORDER = ['leaves.vhd', 'io_block.vhd', 'core.vhd', 'top.vhd'];

/** Compile with GHDL when the GHDL environment variable points to a ghdl binary. */
function ghdlCheck(texts) {
  const ghdl = process.env.GHDL;
  if (!ghdl) return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vhr-'));
  for (const [f, t] of Object.entries(texts)) fs.writeFileSync(path.join(dir, f), t);
  const files = ORDER.filter(f => texts[f] != null).map(f => path.join(dir, f));
  cp.execFileSync(ghdl, ['-a', '--std=08', `--workdir=${dir}`, ...files], { stdio: 'pipe' });
  cp.execFileSync(ghdl, ['-e', '--std=08', `--workdir=${dir}`, 'top'], { stdio: 'pipe' });
}

function move(src, dst, overrides = {}, options = {}) {
  const p = loadDemo();
  const r = planMove(p, src.split('/'), dst.split('/'), overrides, options);
  for (const f of r.project.files.values()) assert.strictEqual(f.error, null, `${f.rel}: ${f.error}`);
  return { before: p.texts(), after: r.project.texts(), r };
}

test('demo design parses', () => {
  const p = loadDemo();
  for (const f of p.files.values()) assert.strictEqual(f.error, null, f.rel);
  const roots = p.hierarchy();
  assert.strictEqual(roots[0].entity, 'top');
  assert.deepStrictEqual(roots[0].children.map(c => c.label), ['u_io', 'u_core', 'u_led']);
});

for (const [src, dst, opts] of [
  ['top/u_led', 'top/u_core', {}],
  ['top/u_led', 'top/u_core', { abbr: 'led' }],
  ['top/u_core/u_cnt', 'top', { abbr: 'cnt' }],
  ['top/u_core/u_filt', 'top', {}],
  ['top/u_io/u_sync', 'top/u_core', {}],
  ['top/u_core/u_filt', 'top/u_io', { abbr: 'flt' }],
  ['top/u_io', 'top/u_core', {}],
]) {
  test(`move ${src} -> ${dst} ${JSON.stringify(opts)}`, () => {
    const { after, r } = move(src, dst, {}, opts);
    assert.ok(r.steps.length >= 1);
    for (const s of r.steps) assert.deepStrictEqual(s.errors, []);
    ghdlCheck(after);
  });
}

test('abbreviation + formal port name is used for new ports', () => {
  const { after, r } = move('top/u_led', 'top/u_core', {}, { abbr: 'led' });
  assert.match(after['core.vhd'], /led_tick : in  std_logic;/);
  assert.match(after['core.vhd'], /tick => led_tick,/);
  assert.match(after['top.vhd'], /led_tick => tick,/);
  assert.strictEqual(r.steps[0].nets.find(n => n.id === 'clk').action, 'reuse-port');
});

test('generated name collisions are renamed and reported', () => {
  const { r } = move('top/u_led', 'top/u_core');
  const tick = r.steps[0].nets.find(n => n.id === 'tick');
  assert.strictEqual(tick.newName, 'tick_1');
  assert.strictEqual(tick.checks[0].level, 'renamed');
});

test('user supplied duplicate names are errors', () => {
  const { r } = move('top/u_led', 'top/u_core', { 0: { nets: { tick: { name: 'filt' } }, label: 'u_filt' } });
  const errs = r.steps[0].errors;
  assert.ok(errs.some(e => e.includes("'filt'")), errs.join('\n'));
  assert.ok(errs.some(e => e.includes("'u_filt'")), errs.join('\n'));
  const { r: r2 } = move('top/u_led', 'top/u_core', { 0: { nets: { tick: { name: 'signal' } } } });
  assert.ok(r2.steps[0].errors.some(e => e.includes('予約語')));
});

test('minimal edits: untouched lines stay byte-identical', () => {
  const { before, after } = move('top/u_led', 'top/u_core', {}, { abbr: 'led' });
  const D = require('diff');
  const changes = D.diffLines(before['core.vhd'], after['core.vhd']);
  const removed = changes.filter(c => c.removed).map(c => c.value);
  assert.deepStrictEqual(removed, ['    tick : out std_logic\n']);
});

test('pull-up removes an output port that becomes undriven', () => {
  const { after } = move('top/u_io/u_sync', 'top');
  assert.doesNotMatch(after['io_block.vhd'], /dout/);
  assert.doesNotMatch(after['top.vhd'], /dout => din_sync/);
  assert.match(after['top.vhd'], /q   => din_sync/);
});

test('invalid moves are rejected', () => {
  const p = loadDemo();
  assert.throws(() => planMove(p, ['top', 'u_core'], ['top']), /すでに/);
  assert.throws(() => planMove(p, ['top', 'u_core'], ['top', 'u_core', 'u_cnt']), /配下/);
  assert.throws(() => planMove(p, ['top', 'u_led'], ['top', 'u_core'], {}, { abbr: '1x' }), /略称/);
});
