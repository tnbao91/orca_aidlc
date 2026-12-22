import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from '../tools/build.mjs';
import { checkHtml, loadArtifact, staticChecks } from '../tools/checks/static.mjs';
import { safeZoneViolations } from '../tools/checks/runtime.mjs';
import { ALL_NETWORKS, VIEWPORT_META } from '../tools/networks.mjs';
import { parseSpecText, validateSpec } from '../tools/spec.mjs';
import { readZip, writeZip } from '../tools/zip.mjs';
import { runGate } from '../tools/gate.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PRESET = path.resolve(HERE, '..');
const SAMPLE = path.join(PRESET, 'sample');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'playable-test-'));
const RUNTIME = !process.argv.includes('--static-only');
const ONLY = (process.argv.find((a) => a.startsWith('--only=')) || '').slice(7);

const results = [];
async function test(name, fn) {
    if (ONLY && !name.includes(ONLY)) return;
    const t0 = Date.now();
    try {
        await fn();
        results.push({ name, ok: true });
        console.log(`ok   ${name} (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
    } catch (err) {
        results.push({ name, ok: false });
        console.log(`FAIL ${name}\n     ${String(err.stack || err).split('\n').slice(0, 6).join('\n     ')}`);
    }
}

function fixture(name, { patches = [], append = '', files = {} } = {}) {
    const dir = path.join(TMP, name);
    fs.cpSync(SAMPLE, dir, { recursive: true });
    const main = path.join(dir, 'src', 'main.js');
    let code = fs.readFileSync(main, 'utf8');
    for (const [from, to] of patches) {
        assert.ok(code.includes(from), `fixture ${name}: patch anchor not found: ${from.slice(0, 60)}`);
        code = code.replace(from, to);
    }
    fs.writeFileSync(main, code + append);
    for (const [rel, data] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
        fs.writeFileSync(path.join(dir, rel), data);
    }
    return dir;
}

const SPEC_ALL = { preset: 'playable', render: 'CANVAS2D', networks: ALL_NETWORKS.slice(), optional: ['endcard'] };

async function staticRun(dir, spec = SPEC_ALL) {
    const outDir = path.join(dir, 'dist');
    const report = await build({ projectDir: dir, outDir, networks: spec.networks });
    return staticChecks({ distDir: outDir, report, spec }).findings;
}

function has(findings, level, rule, text) {
    return findings.some((f) => f.level === level && f.rule === rule && (!text || f.msg.includes(text)));
}

function expectFinding(findings, level, rule, text) {
    assert.ok(has(findings, level, rule, text), `expected ${level} ${rule}${text ? ` containing '${text}'` : ''}, got:\n${findings.map((f) => `  ${f.level} ${f.rule} [${f.network}] ${f.msg}`).join('\n')}`);
}

function expectClean(findings) {
    const fails = findings.filter((f) => f.level !== 'INFO');
    assert.equal(fails.length, 0, `expected no findings, got:\n${fails.map((f) => `  ${f.level} ${f.rule} [${f.network}] ${f.msg}`).join('\n')}`);
}

function png(width, height) {
    const buf = Buffer.alloc(33);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
    buf.writeUInt32BE(13, 8);
    buf.write('IHDR', 12, 'ascii');
    buf.writeUInt32BE(width, 16);
    buf.writeUInt32BE(height, 20);
    return buf;
}

function page(head, body) {
    return `<!DOCTYPE html>\n<html>\n<head>\n<meta charset="utf-8">\n${VIEWPORT_META}\n${head}\n</head>\n<body>\n${body}\n</body>\n</html>\n`;
}

await test('zip: round trip', async () => {
    const z = writeZip([{ name: 'a/b.html', data: 'x'.repeat(500) }, { name: 'c.json', data: '{}' }]);
    assert.deepEqual(readZip(z).map((e) => [e.name, e.data.length]), [['a/b.html', 500], ['c.json', 2]]);
});

await test('spec: parse and validate', async () => {
    const s = parseSpecText('PRESET: playable\nRENDER: webgl2d\nNETWORKS: Unity, meta\nOPTIONAL: none\n');
    assert.deepEqual(s, { preset: 'playable', render: 'WEBGL2D', networks: ['unity', 'meta'], optional: [] });
    assert.deepEqual(validateSpec(s), []);
    assert.equal(validateSpec({ ...s, render: '2D' }).length, 1);
    assert.equal(validateSpec({ ...s, networks: ['ironsource'] }).length, 1);
    assert.equal(validateSpec({ ...s, optional: ['confetti'] }).length, 1);
});

await test('R9 safe zone: inside passes, bands and corners fail', async () => {
    assert.deepEqual(safeZoneViolations([{ role: 'cta', x: 100, y: 300, w: 150, h: 50 }], 390, 844), []);
    assert.equal(safeZoneViolations([{ role: 'cta', x: 100, y: 40, w: 150, h: 50 }], 390, 844).length, 1);
    assert.equal(safeZoneViolations([{ role: 'cta', x: 100, y: 780, w: 150, h: 50 }], 390, 844).length, 1);
    assert.equal(safeZoneViolations([{ role: 'text', x: 860, y: 50, w: 30, h: 20 }], 900, 300).length, 1);
    assert.equal(safeZoneViolations([{ role: 'cta', x: 360, y: 300, w: 50, h: 50 }], 390, 844).length, 1);
});

await test('sample: static checks pass for all networks', async () => {
    expectClean(await staticRun(fixture('sample_static')));
});

await test('sample: package shapes', async () => {
    const dir = fixture('sample_shapes');
    const outDir = path.join(dir, 'dist');
    await build({ projectDir: dir, outDir, networks: ALL_NETWORKS });
    assert.deepEqual(readZip(fs.readFileSync(path.join(outDir, 'mintegral', 'sample_playable.zip'))).map((e) => e.name), ['sample_playable/sample_playable.html']);
    assert.deepEqual(readZip(fs.readFileSync(path.join(outDir, 'tiktok', 'sample_playable.zip'))).map((e) => e.name), ['index.html', 'config.json']);
    assert.deepEqual(readZip(fs.readFileSync(path.join(outDir, 'google', 'sample_playable.zip'))).map((e) => e.name), ['index.html']);
    for (const n of ['applovin', 'unity', 'liftoff', 'meta', 'moloco']) assert.ok(fs.existsSync(path.join(outDir, n, 'index.html')));
});

await test('build: rejects a name Mintegral cannot use', async () => {
    const dir = fixture('bad_name');
    const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'playable.json'), 'utf8'));
    fs.writeFileSync(path.join(dir, 'playable.json'), JSON.stringify({ ...cfg, name: 'bad-name' }));
    await assert.rejects(build({ projectDir: dir, outDir: path.join(dir, 'dist'), networks: ['mintegral'] }), /letters, digits and underscores/);
});

await test('R1 static: fetch fails', async () => {
    expectFinding(await staticRun(fixture('r1_fetch', { append: "\nif (window.__x) fetch('/a');\n" })), 'FAIL', 'R1', 'fetch');
});

await test('R1 static: missing doctype, viewport and external src fail', async () => {
    const out = [];
    checkHtml('meta', '<html><head><meta charset="utf-8"></head><body><img src="https://cdn.example.com/a.png"><script>FbPlayableAd.onCTAClick()</script></body></html>', SPEC_ALL, out);
    expectFinding(out, 'FAIL', 'R1', 'DOCTYPE');
    expectFinding(out, 'FAIL', 'R1', 'viewport');
    expectFinding(out, 'FAIL', 'R1', 'external reference');
});

await test('R1 static: mraid.js tag fails', async () => {
    const out = [];
    checkHtml('unity', page('<script src="mraid.js"></script>', '<script>mraid.open("https://apps.apple.com/app/id1")</script>'), SPEC_ALL, out);
    expectFinding(out, 'FAIL', 'R1', 'mraid.js');
});

await test('R2: core over 2 MB fails', async () => {
    const big = 'x'.repeat(2.2 * 1024 * 1024);
    const dir = fixture('r2_big', { append: "\nimport big from './big.txt';\nwindow.__big = big.length;\n", files: { 'src/big.txt': big } });
    expectFinding(await staticRun(dir, { ...SPEC_ALL, networks: ['meta'] }), 'FAIL', 'R2', 'over 2 MB');
});

await test('R3: engine outside the allowlist fails', async () => {
    const dir = fixture('r3_phaser', {
        append: "\nimport Phaser from 'phaser';\nwindow.__p = Phaser;\n",
        files: { 'node_modules/phaser/package.json': '{"name":"phaser","main":"index.js"}', 'node_modules/phaser/index.js': 'export default { Game: function Game() {} };\n' },
    });
    expectFinding(await staticRun(dir, { ...SPEC_ALL, networks: ['meta'] }), 'FAIL', 'R3', 'phaser');
});

await test('R3/R4: three.js without RENDER: 3D fails', async () => {
    const dir = fixture('r3_three', {
        append: "\nimport * as THREE from 'three';\nwindow.__t = THREE;\n",
        files: { 'node_modules/three/package.json': '{"name":"three","main":"index.js"}', 'node_modules/three/index.js': 'export const REVISION = "170";\nexport function WebGLRenderer() {}\n' },
    });
    const findings = await staticRun(dir, { ...SPEC_ALL, networks: ['meta'] });
    expectFinding(findings, 'FAIL', 'R3', 'RENDER: 3D');
    expectFinding(findings, 'FAIL', 'R4', 'three');
    const ok = await staticRun(dir, { ...SPEC_ALL, render: '3D', networks: ['meta'] });
    assert.ok(!has(ok, 'FAIL', 'R3') && !has(ok, 'FAIL', 'R4'), 'three.js should pass with RENDER: 3D');
});

await test('R4: a *Loader module fails for 2D', async () => {
    const dir = fixture('r4_loader', { append: "\nimport { load } from './GLTFLoader.js';\nwindow.__l = load();\n", files: { 'src/GLTFLoader.js': 'export const load = () => 1;\n' } });
    expectFinding(await staticRun(dir, { ...SPEC_ALL, networks: ['meta'] }), 'FAIL', 'R4', 'GLTFLoader');
});

await test('R4: unminified JS fails', async () => {
    const out = [];
    const code = Array.from({ length: 200 }, (_, i) => `    var value${i} = FbPlayableAd.onCTAClick;`).join('\n');
    checkHtml('meta', page('', `<script>\n${code}\n</script>`), SPEC_ALL, out);
    expectFinding(out, 'FAIL', 'R4', 'minified');
});

await test('R7: window.open and a store URL outside MRAID fail', async () => {
    const findings = await staticRun(fixture('r7_open', { append: "\nif (window.__x) window.open('https://apps.apple.com/app/id1');\n" }), { ...SPEC_ALL, networks: ['meta'] });
    expectFinding(findings, 'FAIL', 'R7', 'window.open');
    expectFinding(findings, 'FAIL', 'R7', 'store URL');
});

await test('R7: Google needs ad.orientation and exitapi.js in <head>', async () => {
    const out = [];
    checkHtml('google', page('', '<script>ExitApi.exit()</script>'), SPEC_ALL, out);
    expectFinding(out, 'FAIL', 'R7', 'ad.orientation');
    expectFinding(out, 'FAIL', 'R7', 'exitapi.js');
});

await test('R7: TikTok SDK must come before the game script', async () => {
    const out = [];
    checkHtml('tiktok', page('', '<script>openAppStore()</script>\n<script src="https://sf16-muse-va.ibytedtos.com/obj/union-fe-nc-i18n/Playable/sdk/Playable-sdk.js"></script>'), SPEC_ALL, out);
    expectFinding(out, 'FAIL', 'R7', 'before the game script');
});

await test('R7/R9: TikTok config and Mintegral ZIP layout', async () => {
    const dir = path.join(TMP, 'pkg');
    fs.mkdirSync(path.join(dir, 'tiktok'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'mintegral'), { recursive: true });
    const html = page('', '<script>openAppStore();install()</script>');
    fs.writeFileSync(path.join(dir, 'tiktok', 'x.zip'), writeZip([{ name: 'index.html', data: html }, { name: 'config.json', data: '{ "Playable_orientation": 1, }' }]));
    fs.writeFileSync(path.join(dir, 'mintegral', 'other.zip'), writeZip([{ name: 'index.html', data: html }]));
    const report = { name: 'sample_playable', networks: { tiktok: { files: [{ file: 'tiktok/x.zip' }] }, mintegral: { files: [{ file: 'mintegral/other.zip' }] } } };
    const out = [];
    loadArtifact('tiktok', dir, report, 'sample_playable', out);
    loadArtifact('mintegral', dir, report, 'sample_playable', out);
    expectFinding(out, 'FAIL', 'R7', 'strict JSON');
    expectFinding(out, 'FAIL', 'R7', "differs from the playable name");
    expectFinding(out, 'FAIL', 'R7', 'share one name');
});

await test('R10: close or skip labels warn', async () => {
    expectFinding(await staticRun(fixture('r10_skip', { append: "\nwindow.__label = 'Skip';\n" }), { ...SPEC_ALL, networks: ['meta'] }), 'WARN', 'R10');
});

await test('R11: HTMLAudioElement without Web Audio warns', async () => {
    const out = [];
    checkHtml('meta', page('', '<script>var a=new Audio();FbPlayableAd.onCTAClick()</script>'), SPEC_ALL, out);
    expectFinding(out, 'WARN', 'R11');
});

await test('R12: wide image and WAV audio fail', async () => {
    const dir = fixture('r12_assets', {
        append: "\nimport wide from './wide.png';\nimport beep from './beep.wav';\nwindow.__a = [wide, beep];\n",
        files: { 'src/wide.png': png(4096, 64), 'src/beep.wav': Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVEfmt '), Buffer.alloc(32)]) },
    });
    const findings = await staticRun(dir, { ...SPEC_ALL, networks: ['meta'] });
    expectFinding(findings, 'FAIL', 'R12', '4096 px');
    expectFinding(findings, 'FAIL', 'R12', 'WAV');
});

await test('R13: syntax newer than ES2018 and touch-only input fail', async () => {
    const out = [];
    checkHtml('meta', page('', '<script>var a=window.b??1;addEventListener("touchstart",function(){FbPlayableAd.onCTAClick()})</script>'), SPEC_ALL, out);
    expectFinding(out, 'FAIL', 'R13', 'ES2018');
    expectFinding(out, 'FAIL', 'R13', 'touch events only');
});

await test('R14: web storage and console overrides fail', async () => {
    const findings = await staticRun(fixture('r14_static', { append: "\nif (window.__x) { localStorage.getItem('a'); console.log = function () {}; }\n" }), { ...SPEC_ALL, networks: ['meta'] });
    expectFinding(findings, 'FAIL', 'R14', 'localStorage');
    expectFinding(findings, 'FAIL', 'R14', 'console');
});

await test('R15: Mintegral without an end card fails', async () => {
    expectFinding(await staticRun(fixture('r15_static'), { ...SPEC_ALL, networks: ['mintegral'], optional: [] }), 'FAIL', 'R15');
});

await test('check_slop: preset rules and protected config', async () => {
    const res = spawnSync('python3', [path.join(HERE, 'test_slop_hook.py')], { encoding: 'utf8' });
    assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
});

const RT_SPEC = { preset: 'playable', render: 'CANVAS2D', networks: ['applovin'], optional: ['endcard'] };

async function runtimeRun(name, opts, spec = RT_SPEC, skip = { perf: true, file: true }, engines = ['chromium']) {
    const dir = fixture(name, opts);
    const { findings } = await runGate({ projectDir: dir, spec, outDir: path.join(dir, 'dist'), evidenceDir: path.join(dir, 'evidence'), idleMs: 1500, engines, skip, concurrency: 2 });
    return findings;
}

if (RUNTIME) {
    await test('runtime: sample passes every network in Chromium and WebKit', async () => {
        const dir = fixture('rt_sample');
        const { findings } = await runGate({ projectDir: dir, spec: SPEC_ALL, outDir: path.join(dir, 'dist'), evidenceDir: path.join(dir, 'evidence'), idleMs: 3000, engines: ['chromium', 'webkit'], concurrency: 3 });
        expectClean(findings);
        assert.ok(fs.readdirSync(path.join(dir, 'evidence')).some((f) => f.endsWith('.png')), 'screenshots expected');
        assert.ok(fs.readdirSync(path.join(dir, 'evidence')).some((f) => f.endsWith('.webm')), 'video expected');
    });

    await test('runtime R1: a request at runtime fails', async () => {
        expectFinding(await runtimeRun('rt_r1', { append: "\nbridge.onStart(() => { new Image().src = 'https://example.com/pixel.png'; });\n" }), 'FAIL', 'R1', 'example.com');
    });

    await test('runtime R3: WebGL under RENDER: CANVAS2D fails', async () => {
        expectFinding(await runtimeRun('rt_r3', { append: "\ndocument.createElement('canvas').getContext('webgl');\n" }), 'FAIL', 'R3', 'webgl');
    });

    await test('runtime R5: slow first frame fails', async () => {
        const f = await runtimeRun('rt_r5', { patches: [['function run() {', 'function run() {\n    const until = performance.now() + 3300;\n    while (performance.now() < until) state.t += 0;']] }, { ...RT_SPEC, networks: ['meta'] }, { file: true });
        expectFinding(f, 'FAIL', 'R5', 'first frame');
    });

    await test('runtime R6: drawing before MRAID viewable and Mintegral gameStart fails', async () => {
        const f = await runtimeRun('rt_r6_early', { patches: [['bridge.onStart(run);', 'run();']] }, { ...RT_SPEC, networks: ['applovin', 'mintegral'] });
        expectFinding(f, 'FAIL', 'R6', 'not viewable');
        expectFinding(f, 'FAIL', 'R6', 'gameStart()');
    });

    await test('runtime R6: drawing while hidden fails', async () => {
        expectFinding(await runtimeRun('rt_r6_hidden', { patches: [['bridge.onPause(() => {\n    state.running = false;\n});', 'bridge.onPause(() => {});']] }), 'FAIL', 'R6', 'kept drawing');
    });

    await test('runtime R8: auto-redirect fails', async () => {
        expectFinding(await runtimeRun('rt_r8_auto', { append: '\nbridge.onStart(() => setTimeout(() => bridge.cta(), 300));\n' }), 'FAIL', 'R8', 'no input');
    });

    await test('runtime R8: a play-area tap that opens the store fails', async () => {
        expectFinding(await runtimeRun('rt_r8_area', { patches: [["if (inside(p, ctaRect()) || state.phase !== 'play') return;", "if (inside(p, ctaRect()) || state.phase !== 'play') return;\n    bridge.cta();"]] }), 'FAIL', 'R8', 'play area');
    });

    await test('runtime R8: a delayed store call fails', async () => {
        expectFinding(await runtimeRun('rt_r8_delay', { patches: [['ctaRect())) bridge.cta();', 'ctaRect())) setTimeout(() => bridge.cta(), 600);']] }), 'FAIL', 'R8', 'after a delay');
    });

    await test('runtime R8: a CTA before the first interaction fails', async () => {
        expectFinding(await runtimeRun('rt_r8_early', { patches: [['touched: false', 'touched: true']] }), 'FAIL', 'R8', 'before the first gameplay interaction');
    });

    await test('runtime R9: UI in the top band fails', async () => {
        expectFinding(await runtimeRun('rt_r9', { patches: [['y: state.h * 0.16, w: 160', 'y: state.h * 0.05, w: 160']] }), 'FAIL', 'R9', 'top 15%');
    });

    await test('runtime R11: audio before input fails', async () => {
        expectFinding(await runtimeRun('rt_r11', { append: '\nbridge.onStart(() => { const c = new AudioContext(); const o = c.createOscillator(); o.connect(c.destination); o.start(); });\n' }), 'FAIL', 'R11');
    });

    await test('runtime R13: touch-only input fails the mouse run', async () => {
        const f = await runtimeRun('rt_r13', { patches: [["canvas.addEventListener('pointerdown', (event) => {\n    if (bridge.paused) return;\n    const p = { x: event.clientX, y: event.clientY };", "canvas.addEventListener('touchstart', (event) => {\n    if (bridge.paused) return;\n    const p = { x: event.touches[0].clientX, y: event.touches[0].clientY };"]] }, { ...RT_SPEC, networks: ['meta'] });
        expectFinding(f, 'FAIL', 'R13', 'mouse');
    });

    await test('runtime R14: a runtime error fails', async () => {
        expectFinding(await runtimeRun('rt_r14', { patches: [['state.t += dt;', "state.t += dt;\n    if (state.t > 0.3 && !state.boom) {\n        state.boom = true;\n        throw new Error('boom');\n    }"]] }), 'FAIL', 'R14', 'boom');
    });

    await test('runtime R15: an end screen the gate cannot reach fails', async () => {
        expectFinding(await runtimeRun('rt_r15', { patches: [['bridge.setEndHook(endGame);', '']] }), 'FAIL', 'R15');
    });
} else {
    console.log('SKIP runtime tests (--static-only)');
}

fs.rmSync(TMP, { recursive: true, force: true });
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
