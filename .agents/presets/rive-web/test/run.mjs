// Tests for the Rive web gate with a fake Rive CLI (test/fake_rive.mjs).
// The real CLI and the browser run in CI's sample run (test/sample-e2e.sh).
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { contractFrom } from '../tools/rive.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PRESET = path.dirname(HERE);
const GATE = path.join(PRESET, 'tools', 'gate.mjs');
const FAKE = path.join(HERE, 'fake_rive.mjs');
let failed = 0;
let passed = 0;

async function test(name, fn) {
    try {
        await fn();
        passed += 1;
        console.log(`ok   ${name}`);
    } catch (e) {
        failed += 1;
        console.log(`FAIL ${name}\n     ${e.message.split('\n').join('\n     ')}`);
    }
}

function git(cwd, ...args) {
    return execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' });
}

function repo(extraIgnore = '') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rive-gate-'));
    fs.cpSync(path.join(PRESET, 'sample'), dir, { recursive: true });
    const yaml = path.join(dir, 'rive', 'hello', 'rive.yaml');
    if (!fs.existsSync(yaml)) fs.writeFileSync(yaml, '# test placeholder; the fake CLI does not read it\n');
    fs.writeFileSync(path.join(dir, '.gitignore'), `node_modules/\n.rive-gate/\nrive/*/build/\n${extraIgnore}`);
    git(dir, 'init', '-q');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'base');
    return dir;
}

function gate(dir, ...args) {
    const res = spawnSync(process.execPath, [GATE, ...args], { cwd: dir, encoding: 'utf8', env: { ...process.env, RIVE_CLI: FAKE } });
    return { code: res.status, out: `${res.stdout}\n${res.stderr}` };
}

const edit = (dir, file, fn) => fs.writeFileSync(path.join(dir, file), fn(fs.readFileSync(path.join(dir, file), 'utf8')));
const scene = (dir, ...a) => gate(dir, '--kind', 'scene', '--scene', 'hello', ...a);
const app = (dir, ...a) => gate(dir, '--kind', 'app', '--static-only', ...a);

function expectPass(r) {
    assert.equal(r.code, 0, r.out);
}
function expectFail(r, rule, text) {
    assert.equal(r.code, 1, r.out);
    // A finding is its FAIL line plus any indented lines after it.
    const blocks = r.out.split(/\n(?=\S)/);
    const hit = blocks.find((b) => b.startsWith('FAIL') && b.split('\n')[0].includes(rule) && (!text || b.includes(text)));
    assert.ok(hit, `no FAIL ${rule}${text ? ` with '${text}'` : ''} in:\n${r.out}`);
}

await test('scene ticket on the sample passes', () => {
    const d = repo();
    edit(d, 'rive/hello/scene.rml', (s) => s.replace('FF57A5E0', 'FF7AC943'));
    const r = scene(d);
    expectPass(r);
    for (const f of ['hello.contract.json', 'hello-390x844.png', 'hello-1280x800.png', 'hello.bench.txt']) assert.ok(fs.existsSync(path.join(d, '.rive-gate', f)), `missing evidence ${f}`);
});

await test('R2: a scene that does not compile fails', () => {
    const d = repo();
    edit(d, 'rive/hello/scene.rml', (s) => s.replace('<Fill name="Background">', '<!-- BROKEN --><Fill name="Background">'));
    expectFail(scene(d), 'R2', 'unknown element');
});

await test('R2: failing Luau tests and inspect problems fail', () => {
    const d = repo();
    edit(d, 'rive/hello/scene.rml', (s) => `${s}<!-- FAILTEST PROBLEM -->\n`);
    const r = scene(d);
    expectFail(r, 'R2', 'rive --test failed');
    expectFail(r, 'R2', 'missing id');
});

await test('R1: a scene ticket that changes the app fails', () => {
    const d = repo();
    edit(d, 'app/src/main.js', (s) => `${s}\n// x\n`);
    expectFail(scene(d), 'R1', 'changes only rive/hello/');
});

await test('R1: a .riv file in the diff fails', () => {
    const d = repo();
    fs.mkdirSync(path.join(d, 'public', 'rive'), { recursive: true });
    fs.writeFileSync(path.join(d, 'public', 'rive', 'hello.riv'), 'x');
    expectFail(app(d), 'R1', 'never changed by a ticket');
});

await test('R1: rive --publish or login in a script fails', () => {
    const d = repo();
    edit(d, 'app/package.json', (s) => s.replace('"private": true,', '"private": true,\n  "scripts": { "ship": "rive ../rive/hello --publish" },'));
    expectFail(app(d), 'R1', 'need your Rive account');
});

await test('R4: renaming a state machine the app still uses fails the scene ticket', () => {
    const d = repo();
    edit(d, 'rive/hello/scene.rml', (s) => s.replace('name="State Machine 1"', 'name="Main"'));
    expectFail(scene(d), 'R4', "still uses 'State Machine 1'");
});

await test('app ticket on the sample passes the static checks', () => {
    const d = repo();
    edit(d, 'app/src/main.js', (s) => `${s}\n// tweak\n`);
    expectPass(app(d));
});

await test('R4: a literal name in app code fails', () => {
    const d = repo();
    edit(d, 'app/src/main.js', (s) => s.replace('artboard: names.hello.artboard', "artboard: 'Artboard'"));
    expectFail(app(d), 'R4', "'Artboard' passed to artboard");
});

await test('R4: a name the scene does not have fails', () => {
    const d = repo();
    edit(d, 'app/src/rive/names.js', (s) => s.replace("'State Machine 1'", "'Missing'"));
    expectFail(app(d), 'R4', "'Missing' is not in scene hello");
});

await test('R4: names.js for a scene that does not exist fails', () => {
    const d = repo();
    edit(d, 'app/src/rive/names.js', (s) => s.replace('hello:', 'ghost:'));
    expectFail(app(d), 'R4', "scene 'ghost'");
});

await test('R5: unpinned, deprecated or wrong runtime fails', () => {
    const d = repo();
    edit(d, 'app/package.json', (s) => s.replace('"2.61.0"', '"^2.61.0"'));
    expectFail(app(d), 'R5', 'exact version');
    edit(d, 'app/package.json', (s) => s.replace('"@rive-app/canvas-lite": "^2.61.0"', '"@rive-app/webgl": "2.37.0"'));
    expectFail(app(d), 'R5', 'deprecated');
    edit(d, 'app/package.json', (s) => s.replace('"@rive-app/webgl": "2.37.0"', '"@rive-app/canvas": "2.61.0"'));
    expectFail(app(d), 'R5', 'RENDERER canvas-lite needs');
    expectPass(app(d, '--renderer', 'canvas'));
});

await test('R5: canvas-lite with a scene that has text fails', () => {
    const d = repo();
    edit(d, 'rive/hello/scene.rml', (s) => `${s}<!-- TEXT -->\n`);
    expectFail(app(d), 'R5', 'canvas-lite does not render');
});

await test('R6: a CDN reference or no setWasmUrl fails', () => {
    const d = repo();
    edit(d, 'app/src/main.js', (s) => s.replace("RuntimeLoader.setWasmUrl('./rive.wasm');", "RuntimeLoader.setWasmUrl('https://unpkg.com/@rive-app/canvas-lite@2.61.0/rive.wasm');"));
    expectFail(app(d), 'R6', 'references a CDN');
    edit(d, 'app/src/main.js', (s) => s.replace(/RuntimeLoader\.setWasmUrl\([^)]*\);/, ''));
    expectFail(app(d), 'R6', 'never calls RuntimeLoader.setWasmUrl');
});

await test('R10: an oversized image and a cloud call fail', () => {
    const d = repo();
    const png = Buffer.alloc(33);
    Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(png);
    png.writeUInt32BE(3000, 16);
    png.writeUInt32BE(100, 20);
    fs.mkdirSync(path.join(d, 'rive', 'hello', 'assets'), { recursive: true });
    fs.writeFileSync(path.join(d, 'rive', 'hello', 'assets', 'big.png'), png);
    fs.mkdirSync(path.join(d, 'rive', 'hello', 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(d, 'rive', 'hello', 'scripts', 'score.luau'), 'local cloud = require("rive/cloud")\n');
    const r = scene(d);
    expectFail(r, 'R10', '3000x100');
    expectFail(r, 'R10', 'cloud calls');
});

await test('SPEC: bad tags fail before anything runs', () => {
    const d = repo();
    expectFail(gate(d, '--kind', 'scene', '--scene', '../x'), 'SPEC', 'RIVE_SCENE');
    expectFail(gate(d, '--kind', 'other'), 'SPEC', 'RIVE_TICKET');
    expectFail(gate(d, '--kind', 'app', '--renderer', 'webgl', '--static-only'), 'SPEC', 'RENDERER');
});

await test('handoff mode reads the tags from the handoff', () => {
    const d = repo('.agents/\n');
    fs.mkdirSync(path.join(d, '.agents'), { recursive: true });
    const h = path.join(d, '.agents', 'handoff_s_T1.md');
    fs.writeFileSync(h, 'PRESET: rive-web\nRIVE_TICKET: scene\nRIVE_SCENE: hello\n\n## Allowed Files\n- `rive/hello/scene.rml`\n');
    const r = gate(d, '--handoff', h);
    expectPass(r);
    assert.ok(fs.existsSync(path.join(d, '.agents', 'evidence_s_T1', 'rive-web', 'hello.contract.json')));
    const bad = gate(d, '--handoff', h, '--kind', 'app');
    assert.equal(bad.code, 1, bad.out);
    assert.match(bad.out, /--kind cannot be used with --handoff/);
});

await test('contract walker: names, kinds and features', () => {
    const c = contractFrom({ artboards: [{ name: 'A', stateMachines: [{ name: 'SM', inputs: [{ name: 'go' }] }], textRuns: [{ name: 'T' }] }], viewModels: [{ name: 'VM', properties: [{ name: 'score', type: 'number' }] }] });
    assert.deepEqual(c.names.artboard, ['A']);
    assert.deepEqual(c.names.stateMachine, ['SM']);
    assert.ok(c.names.input.includes('go'));
    assert.ok(c.names.property.includes('score'));
    assert.ok(c.features.includes('text'));
});

await test('check_slop: preset rules protect published files and the preset', () => {
    const rules = JSON.parse(fs.readFileSync(path.join(PRESET, 'slop_rules.json'), 'utf8'));
    assert.ok(rules.protected_config.includes('public/rive/'));
    assert.ok(rules.banned.some((b) => new RegExp(b.pattern).test("fetch('https://unpkg.com/x')")));
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
