'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const iconv = require('iconv-lite');
const { zipSync, unzipSync } = require('fflate');
const { Workspaces } = require('../src/workspace');
const { makeServer } = require('../src/server');

const DEMO = path.join(__dirname, 'fixtures', 'demo');
const demo = fs.readdirSync(DEMO).map(f => ({ rel: `rtl/${f}`, data: fs.readFileSync(path.join(DEMO, f)) }));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'vhr-'));
const b64 = items => items.map(i => ({ rel: i.rel, b64: Buffer.from(i.data).toString('base64') }));

async function withServer(fn) {
  const dir = tmp();
  const srv = makeServer(new Workspaces(dir));
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const client = () => {
    let cookie = '';
    return Object.assign(async (method, url, body) => {
      const res = await fetch(`http://127.0.0.1:${srv.address().port}${url}`, { method, headers: { cookie }, body: body && JSON.stringify(body) });
      const sc = res.headers.get('set-cookie');
      if (sc) cookie = sc.split(';')[0];
      const buf = Buffer.from(await res.arrayBuffer());
      return { status: res.status, buf, json: /json/.test(res.headers.get('content-type')) ? JSON.parse(buf) : null };
    }, { port: srv.address().port });
  };
  try { await fn(client, dir); } finally { srv.closeAllConnections(); srv.close(); fs.rmSync(dir, { recursive: true }); }
}

test('upload, move, download, undo; workspaces are separate', () => withServer(async (client, dir) => {
  const a = client(), b = client();
  assert.deepStrictEqual((await a('GET', '/api/project')).json.files, []);
  assert.strictEqual((await a('POST', '/api/undo')).status, 404);
  const up = (await a('POST', '/api/upload', { files: b64([...demo, { rel: 'rtl/readme.txt', data: 'x' }]) })).json;
  assert.deepStrictEqual([up.count, up.skipped], [4, 1]);
  assert.strictEqual((await b('GET', '/api/project')).json.files.length, 0);

  const move = { src: ['top', 'u_led'], dst: ['top', 'u_core'], options: { abbr: 'led' } };
  const plan = (await a('POST', '/api/plan', move)).json;
  assert.strictEqual((await a('POST', '/api/apply', { ...move, expect: plan.diffs })).status, 200);
  const z = unzipSync((await a('GET', '/download/changed.zip')).buf);
  assert.deepStrictEqual(Object.keys(z).sort(), ['rtl/core.vhd', 'rtl/top.vhd']);
  assert.match(Buffer.from(z['rtl/core.vhd']).toString(), /led_tick/);
  assert.strictEqual(Object.keys(unzipSync((await a('GET', '/download/all.zip')).buf)).length, 4);

  // edited files are not overwritten without confirmation
  assert.deepStrictEqual((await a('POST', '/api/upload', { files: b64(demo) })).json.needConfirm.sort(), ['rtl/core.vhd', 'rtl/top.vhd']);

  // a new server process sees the same workspace
  const ws = new Workspaces(dir).get(fs.readdirSync(dir)[0].replace('.json', ''));
  assert.strictEqual(ws.changed().length, 2);

  await a('POST', '/api/undo');
  assert.ok((await a('GET', '/api/project')).json.files.every(f => !f.changed));
  await a('POST', '/api/clear');
  assert.deepStrictEqual(fs.readdirSync(dir), []);
}));

for (const enc of ['utf-8', 'cp932', 'euc-jp']) {
  test(`${enc} + CRLF sources keep their encoding, and the patch applies to them`, () => {
    const items = demo.map(d => ({ rel: d.rel, data: iconv.encode(('-- 日本語のコメントと表示テスト\n' + d.data).replace(/\n/g, '\r\n'), enc) }));
    const dir = tmp();
    const { ws } = new Workspaces(dir).create();
    ws.upload(items);
    for (const i of items) assert.ok(ws.bytes(i.rel).equals(i.data), `${i.rel} round trip`);
    assert.match(ws.files.get('rtl/top.vhd').text, /日本語/);
    const { planMove } = require('../src/refactor');
    const after = planMove(ws.project, ['top', 'u_led'], ['top', 'u_core']).project.texts();
    ws.setTexts('move', { 'rtl/top.vhd': after['rtl/top.vhd'], 'rtl/core.vhd': after['rtl/core.vhd'] });
    assert.doesNotMatch(ws.bytes('rtl/core.vhd').toString('latin1'), /[^\r]\n/);

    const work = tmp();
    fs.mkdirSync(path.join(work, 'rtl'));
    for (const i of items) fs.writeFileSync(path.join(work, i.rel), i.data);
    fs.writeFileSync(path.join(work, 'x.patch'), ws.patch());
    cp.execFileSync('git', ['init', '-q'], { cwd: work });
    cp.execFileSync('git', ['-c', 'core.autocrlf=false', 'apply', 'x.patch'], { cwd: work, stdio: 'pipe' });
    for (const i of items) assert.ok(fs.readFileSync(path.join(work, i.rel)).equals(ws.bytes(i.rel)), `${i.rel} patched`);
  });
}

test('ZIP upload; unsafe paths and non-VHDL files are skipped', () => {
  const { ws } = new Workspaces(tmp()).create();
  const zip = Buffer.from(zipSync({ 'p/a.vhd': demo[0].data, '../evil.vhd': demo[0].data, 'p/x.bin': new Uint8Array(3), '__MACOSX/p/._a.vhd': new Uint8Array(3) }));
  const r = ws.upload([{ rel: 'p.zip', data: zip }]);
  assert.deepStrictEqual([...ws.files.keys()], ['p/a.vhd']);
  assert.strictEqual(r.skipped, 3);
  assert.throws(() => ws.upload([{ rel: 'x.zip', data: Buffer.from('broken') }]), /展開/);
  assert.throws(() => ws.upload([{ rel: 'x.txt', data: Buffer.from('a') }]), /見つかりません/);
});

test('text that the encoding cannot represent is rejected', () => {
  const { ws } = new Workspaces(tmp()).create();
  ws.upload([{ rel: 'a.vhd', data: iconv.encode('-- 日本語のコメント\n', 'cp932') }]);
  assert.throws(() => ws.setTexts('e', { 'a.vhd': '-- 한국어\n' }), /文字コード/);
});

test('changes are announced to every open page of the browser', () => withServer(async (client, dir) => {
  const a = client();
  await a('POST', '/api/upload', { files: b64(demo) });
  const id = fs.readdirSync(dir)[0].replace('.json', '');
  const port = a.port;
  const res = await fetch(`http://127.0.0.1:${port}/api/events`, { headers: { cookie: `vhr_workspace=${id}` } });
  const reader = res.body.getReader();
  const next = async () => JSON.parse(Buffer.from((await reader.read()).value).toString().replace(/^data: /, ''));
  assert.strictEqual((await next()).rev, (await a('GET', '/api/project')).json.rev);
  await a('POST', '/api/remove', { rel: 'rtl/top.vhd' });
  assert.strictEqual((await next()).rev, (await a('GET', '/api/project')).json.rev);
  await a('POST', '/api/clear');
  assert.strictEqual((await next()).rev, '');
  await reader.cancel();
}));

test('parsing reports its progress and skips files that are already parsed', async () => {
  const { ws } = new Workspaces(tmp()).create();
  ws.upload(demo);
  const run = async () => { const out = []; await ws.parse(p => out.push(p)); return out; };
  const first = await run();
  assert.deepStrictEqual([first[0].files, first[0].totalFiles], [0, 4]);
  const last = first[first.length - 1];
  assert.deepStrictEqual([last.files, last.done], [4, last.total]);
  const sf = ws.parsed.get('rtl/top.vhd');
  assert.strictEqual(ws.project.files.get('rtl/top.vhd'), sf);
  ws.setTexts('edit', { 'rtl/core.vhd': ws.files.get('rtl/core.vhd').text + '-- x\n' });
  assert.strictEqual((await run())[0].totalFiles, 1);
  assert.strictEqual(ws.project.files.get('rtl/top.vhd'), sf);
  assert.match(ws.project.files.get('rtl/core.vhd').text, /-- x/);
});

test('workspaces expire one week after the last access, not the last change', () => {
  const DAY = 24 * 3600 * 1000, now = Date.now();
  const dir = tmp();
  const make = days => {
    const { id, ws } = new Workspaces(dir).create();
    ws.upload(demo);
    fs.utimesSync(path.join(dir, `${id}.json`), (now - days * DAY) / 1000, (now - days * DAY) / 1000);
    return id;
  };
  const old = make(7.1), recent = make(6.9);
  // expiry also runs at startup
  const spaces = new Workspaces(dir);
  assert.strictEqual(spaces.get(old), null);
  assert.ok(spaces.get(recent)); // this access restarts the week
  spaces.expire(now + 6.9 * DAY);
  assert.ok(fs.existsSync(path.join(dir, `${recent}.json`)));
  // a page that is still open keeps its workspace
  const page = () => {};
  spaces.get(recent).listeners.add(page);
  spaces.expire(now + 8 * DAY);
  assert.ok(fs.existsSync(path.join(dir, `${recent}.json`)));
  spaces.get(recent).listeners.delete(page);
  spaces.expire(now + 16 * DAY);
  assert.deepStrictEqual(fs.readdirSync(dir), []);
  assert.strictEqual(spaces.get(recent), null);
});
