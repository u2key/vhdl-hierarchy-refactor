'use strict';
// Every unit is instantiated through component declarations: they must follow the entity.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const { Project } = require('../src/project');
const { planMove } = require('../src/refactor');

const DEMO = path.join(__dirname, 'fixtures', 'demo');
const read = f => fs.readFileSync(path.join(DEMO, f), 'utf8');
const ORDER = ['leaves.vhd', 'comps.vhd', 'io_block.vhd', 'core.vhd', 'top.vhd'];

/** Component declaration from the entity in `text`. */
function component(text, name) {
  const m = new RegExp(`entity ${name} is\\n([\\s\\S]*?)end entity ${name};`).exec(text);
  return `component ${name} is\n${m[1]}end component;`.replace(/^/gm, '  ');
}

function design(where) {
  const comps = [component(read('io_block.vhd'), 'io_block'), component(read('core.vhd'), 'core')].join('\n') + '\n';
  const t = { 'leaves.vhd': read('leaves.vhd'), 'io_block.vhd': read('io_block.vhd'), 'core.vhd': read('core.vhd') };
  let top = read('top.vhd').replace(/entity work\.(io_block|core)/g, '$1');
  if (where === 'local') top = top.replace('  component led_driver', `${comps}  component led_driver`);
  else {
    t['comps.vhd'] = `library ieee;\nuse ieee.std_logic_1164.all;\n\npackage comps is\n${comps}end package comps;\n`;
    top = top.replace('use ieee.std_logic_1164.all;', 'use ieee.std_logic_1164.all;\nuse work.comps.all;');
  }
  t['top.vhd'] = top;
  return t;
}

function check(texts) {
  // same generics and ports in the entity and in each component declaration
  const p = Project.fromTexts('/', texts);
  for (const name of ['core', 'io_block']) {
    const sig = (f, n) => require('../src/project').flattenInterface(f, n).map(x => [x.lower, x.mode, x.typeText, x.defaultText].join(' '));
    const e = p.entity(name), decls = p.componentDeclsOf(name);
    assert.strictEqual(decls.length, 1);
    for (const d of decls) {
      assert.deepStrictEqual(sig(d.file, d.node.ports), sig(e.file, e.node.ports));
      assert.deepStrictEqual(sig(d.file, d.node.generics), sig(e.file, e.node.generics));
    }
  }
  if (!process.env.GHDL) return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vhr-'));
  for (const [f, t] of Object.entries(texts)) fs.writeFileSync(path.join(dir, f), t);
  const run = (...a) => cp.execFileSync(process.env.GHDL, [...a.slice(0, 1), '--std=08', `--workdir=${dir}`, ...a.slice(1)], { stdio: 'pipe' });
  try {
    run('-a', ...ORDER.filter(f => texts[f]).map(f => path.join(dir, f)));
    run('-e', 'top');
  } catch (e) { throw new Error(String(e.stderr)); }
}

for (const where of ['local', 'package']) {
  for (const [src, dst] of [
    ['top/u_led', 'top/u_core'], ['top/u_core/u_cnt', 'top'], ['top/u_core/u_cnt', 'top/u_io'],
    ['top/u_core/u_filt', 'top/u_io'], ['top/u_io/u_sync', 'top/u_core'], ['top/u_io/u_sync', 'top'],
  ]) {
    test(`component declarations (${where}) follow: ${src} -> ${dst}`, () => {
      check(planMove(Project.fromTexts('/', design(where)), src.split('/'), dst.split('/'), {}, { abbr: 'm' }).project.texts());
    });
  }
  test(`new generics reach the component declaration (${where})`, () => {
    const t = design(where);
    t['top.vhd'] = t['top.vhd'].replace('  -- LED blinker', '  u_x : entity work.filter\n    generic map (W => C_N)\n    port map (clk => clk, din => x_in, dout => open);\n  u_y : entity work.filter generic map (W => G_WIDTH) port map (clk => clk, din => din, dout => open);\n\n  -- LED blinker')
      .replace('  signal blink', '  constant C_N    : integer := 4 + 1;\n  signal x_in     : std_logic_vector(C_N-1 downto 0);\n  signal blink').replace('  led <= blink;', "  led <= blink;\n  x_in <= (others => '0');");
    t['core.vhd'] = t['core.vhd'];
    // without `W => G_WIDTH` at u_core the generic has to be added
    t['top.vhd'] = t['top.vhd'].replace(/(u_core : core\n)    generic map \(\n      W => G_WIDTH\n    \)\n/, '$1');
    let p = Project.fromTexts('/', t);
    check(planMove(p, ['top', 'u_x'], ['top', 'u_core']).project.texts());
    const after = planMove(p, ['top', 'u_y'], ['top', 'u_core']).project;
    assert.ok(after.entity('core').generics.some(g => g.lower === 'g_width'));
    check(after.texts());
  });
}

test('a port declared together with others changes its mode in place', () => {
  const p = Project.fromTexts('/', { 'a.vhd': `entity leaf is port (q : out bit); end entity;
architecture r of leaf is begin q <= '1'; end architecture;
entity mid is
  port (
    x, y, z : out bit
  );
end entity;
architecture r of mid is
  signal s : bit;
begin
  u : entity work.leaf port map (q => y);
  s <= y;
end architecture;
entity t is end entity;
architecture r of t is signal a, b, c : bit; begin
  m : entity work.mid port map (a, b, c);
end architecture;
` });
  const after = planMove(p, ['t', 'm', 'u'], ['t']).project;
  assert.deepStrictEqual(after.entity('mid').ports.map(x => `${x.name} ${x.mode}`), ['x out', 'y in', 'z out']);
});
