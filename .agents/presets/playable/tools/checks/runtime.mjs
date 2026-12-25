import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { finding } from './static.mjs';
import { NETWORKS, SAFE_ZONE, VIEWPORTS } from '../networks.mjs';

const INSTRUMENT = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'instrument.js'), 'utf8');
const ORIGIN = 'https://playable.gate';
const STORE_URL = /^https:\/\/(apps\.apple\.com|itunes\.apple\.com|play\.google\.com)\//;
const CTA_ROLES = new Set(['cta', 'download']);
const DELAYED_CTA_WINDOW_MS = 1500;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function hostOf(network) {
    return NETWORKS[network].host;
}

async function openPage(browser, network, html, opts = {}) {
    const spec = NETWORKS[network];
    const context = await browser.newContext({
        viewport: opts.viewport || VIEWPORTS[0],
        hasTouch: Boolean(opts.touch),
        deviceScaleFactor: 1,
        recordVideo: opts.videoDir ? { dir: opts.videoDir, size: opts.viewport || VIEWPORTS[0] } : undefined,
    });
    const config = { host: hostOf(network), mraidVersion: spec.mraid, noWebgl: Boolean(opts.noWebgl) };
    await context.addInitScript({ content: `window.__gateConfig = ${JSON.stringify(config)};\n${INSTRUMENT}` });
    const external = [];
    const mainUrl = `${ORIGIN}/${network}/index.html`;
    await context.route('**/*', (route) => {
        const url = route.request().url();
        if (url === mainUrl) return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
        if (spec.sdk && url === spec.sdk) return route.fulfill({ status: 200, contentType: 'text/javascript', body: '/* gate stub */' });
        if (url.startsWith(`${ORIGIN}/favicon.ico`)) return route.fulfill({ status: 404, body: '' });
        external.push(url);
        return route.abort();
    });
    const page = await context.newPage();
    const pageErrors = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));
    return { context, page, external, pageErrors, mainUrl };
}

const state = (page) =>
    page.evaluate(() => {
        const g = window.__gate;
        const p = window.__playable;
        return {
            hasBridge: Boolean(p),
            st: p ? p.state() : null,
            rects: p ? p.uiRects() : [],
            draws: g.draws,
            firstDraw: g.firstDraw,
            frames: g.frames,
            cta: g.ctaCalls.slice(),
            forbidden: g.forbidden.slice(),
            audio: g.audioRunning(),
            earlyMedia: g.media.filter((m) => m.beforeInput).length,
            contexts: g.contexts.slice(),
            errors: g.errors.slice(),
            host: { readyCalls: g.host.readyCalls, endCalls: g.host.endCalls },
            vw: innerWidth,
            vh: innerHeight,
        };
    });

const clearCta = (page) => page.evaluate(() => {
    window.__gate.ctaCalls.length = 0;
});

function inRect(x, y, r, pad = 0) {
    return x >= r.x - pad && x <= r.x + r.w + pad && y >= r.y - pad && y <= r.y + r.h + pad;
}

export function safeZoneViolations(rects, vw, vh) {
    const bad = [];
    for (const r of rects) {
        const label = `${r.role || 'ui'} at ${Math.round(r.x)},${Math.round(r.y)} ${Math.round(r.w)}x${Math.round(r.h)}`;
        if (!(r.w > 0 && r.h > 0)) continue;
        if (r.x < 0 || r.y < 0 || r.x + r.w > vw || r.y + r.h > vh) bad.push(`${label} is off screen`);
        else if (r.y < vh * SAFE_ZONE.top) bad.push(`${label} is in the top ${SAFE_ZONE.top * 100}%`);
        else if (r.y + r.h > vh * (1 - SAFE_ZONE.bottom)) bad.push(`${label} is in the bottom ${SAFE_ZONE.bottom * 100}%`);
        else {
            const c = SAFE_ZONE.corner;
            const hitsLeft = r.x < c && r.y < c;
            const hitsRight = r.x + r.w > vw - c && r.y < c;
            if (hitsLeft || hitsRight) bad.push(`${label} is in a top corner`);
        }
    }
    return bad;
}

async function tap(page, touch, x, y) {
    if (touch) await page.touchscreen.tap(x, y);
    else await page.mouse.click(x, y);
}

function playPoints(s) {
    const pts = [];
    for (const fy of [0.3, 0.42, 0.54, 0.66]) {
        for (const fx of [0.25, 0.5, 0.75]) pts.push({ x: Math.round(s.vw * fx), y: Math.round(s.vh * fy) });
    }
    return pts;
}

async function tapPlayArea(page, touch, count) {
    let tapped = 0;
    for (const p of playPoints(await state(page))) {
        if (tapped >= count) break;
        const s = await state(page);
        if (s.rects.some((r) => CTA_ROLES.has(r.role) && inRect(p.x, p.y, r, 8))) continue;
        await tap(page, touch, p.x, p.y);
        tapped += 1;
        await sleep(120);
    }
    return tapped;
}

async function startAd(page, network, out, label) {
    const host = hostOf(network);
    await sleep(800);
    let s = await state(page);
    if (!s.hasBridge) {
        out.push(finding('FAIL', 'R6', label, 'window.__playable is missing; the game must import playable:bridge'));
        return false;
    }
    if (host === 'mraid') {
        if (s.draws > 0 || s.st.started) out.push(finding('FAIL', 'R6', label, 'drew or started before MRAID ready'));
        await page.evaluate(() => window.__gate.host.ready());
        await sleep(800);
        s = await state(page);
        if (s.draws > 0 || s.st.started) out.push(finding('FAIL', 'R6', label, 'drew or started while the ad was not viewable'));
        if (s.audio || s.earlyMedia) out.push(finding('FAIL', 'R11', label, 'audio played before the ad was viewable'));
        await page.evaluate(() => window.__gate.host.setViewable(true));
    } else if (host === 'mintegral') {
        const t0 = Date.now();
        while (Date.now() - t0 < 5000 && (await state(page)).host.readyCalls === 0) await sleep(100);
        s = await state(page);
        if (s.host.readyCalls === 0) out.push(finding('FAIL', 'R6', label, 'never called window.gameReady()'));
        if (s.draws > 0 || s.st.started) out.push(finding('FAIL', 'R6', label, 'drew or started before Mintegral called gameStart()'));
        await page.evaluate(() => window.__gate.host.start());
    }
    await sleep(800);
    s = await state(page);
    if (!s.st.started) {
        out.push(finding('FAIL', 'R6', label, 'did not start after the start signal'));
        return false;
    }
    if (s.draws === 0) out.push(finding('FAIL', 'R5', label, 'nothing was drawn after the start signal'));
    return true;
}

async function expectPaused(page, out, label, rule, how) {
    await sleep(200);
    const a = await state(page);
    if (a.audio) out.push(finding('FAIL', 'R11', label, `audio still running 200 ms after ${how}`));
    await sleep(500);
    const b = await state(page);
    if (b.draws !== a.draws) out.push(finding('FAIL', rule, label, `kept drawing after ${how}`));
}

async function expectResumed(page, out, label, how) {
    const a = await state(page);
    await sleep(600);
    const b = await state(page);
    if (b.draws === a.draws) out.push(finding('WARN', 'R6', label, `did not resume drawing after ${how}`));
}

async function tapCta(page, touch, out, label, network, rect, what) {
    await clearCta(page);
    await tap(page, touch, Math.round(rect.x + rect.w / 2), Math.round(rect.y + rect.h / 2));
    await sleep(DELAYED_CTA_WINDOW_MS);
    const s = await state(page);
    const expected = NETWORKS[network].cta;
    if (s.cta.length !== 1) {
        out.push(finding('FAIL', 'R7', label, `tapping the ${what} made ${s.cta.length} store calls, expected 1`));
        return;
    }
    const call = s.cta[0];
    if (call.api !== expected) out.push(finding('FAIL', 'R7', label, `${what} called ${call.api}, expected ${expected}`));
    if (!call.inTap) out.push(finding('FAIL', 'R8', label, `${what} opened the store after a delay, not during the tap`));
    if (expected === 'FbPlayableAd.onCTAClick' && call.argc !== 0) out.push(finding('FAIL', 'R7', label, 'FbPlayableAd.onCTAClick() must be called with no arguments'));
    if (expected === 'mraid.open' && !STORE_URL.test(call.arg)) out.push(finding('FAIL', 'R7', label, `mraid.open() got '${call.arg}', not a store URL`));
    await clearCta(page);
}

async function networkFlow(browser, engineName, network, html, spec, opts, out) {
    const label = `${network}/${engineName}`;
    const { context, page, external, pageErrors, mainUrl } = await openPage(browser, network, html, { touch: true });
    try {
        await page.goto(mainUrl, { waitUntil: 'load' });
        const s0 = await state(page);
        if (s0.audio || s0.earlyMedia) out.push(finding('FAIL', 'R11', label, 'audio started before any input'));
        if (!(await startAd(page, network, out, label))) return;

        let s = await state(page);
        const isMintegral = network === 'mintegral';
        const earlyCta = s.rects.filter((r) => r.role === 'cta');
        if (earlyCta.length) out.push(finding('FAIL', 'R8', label, 'a CTA is shown before the first gameplay interaction'));
        const download = s.rects.find((r) => r.role === 'download');
        if (isMintegral && !download) out.push(finding('FAIL', 'R7', label, 'Mintegral persistent download button is missing'));
        if (!isMintegral && download) out.push(finding('FAIL', 'R7', label, 'download button is only for Mintegral'));
        for (const v of safeZoneViolations(s.rects, s.vw, s.vh)) out.push(finding('FAIL', 'R9', label, v));

        await sleep(opts.idleMs);
        s = await state(page);
        if (s.cta.length) out.push(finding('FAIL', 'R8', label, `store opened with no input (${s.cta[0].api})`));
        if (s.audio || s.earlyMedia) out.push(finding('FAIL', 'R11', label, 'audio started before any input'));
        if (isMintegral && !s.rects.some((r) => r.role === 'download')) out.push(finding('FAIL', 'R7', label, 'Mintegral download button disappeared'));

        const tapped = await tapPlayArea(page, true, 6);
        s = await state(page);
        if (tapped === 0) out.push(finding('FAIL', 'R8', label, 'no free play-area point to tap; CTA rects cover the play area'));
        if (s.cta.length) out.push(finding('FAIL', 'R8', label, `a tap on the play area opened the store (${s.cta[0].api})`));
        if (s.st.progress === 0) out.push(finding('FAIL', 'R13', label, 'touch taps on the play area made no progress (bridge.progress() never called)'));
        for (const v of safeZoneViolations(s.rects, s.vw, s.vh)) out.push(finding('FAIL', 'R9', label, v));
        await clearCta(page);

        if (isMintegral) {
            const dl = s.rects.find((r) => r.role === 'download');
            if (dl) await tapCta(page, true, out, label, network, dl, 'download button');
        }
        s = await state(page);
        const cta = s.rects.find((r) => r.role === 'cta');
        const needsEnd = spec.optional.includes('endcard') || isMintegral;
        if (cta) await tapCta(page, true, out, label, network, cta, 'CTA');
        else if (!needsEnd) out.push(finding('FAIL', 'R7', label, 'no CTA (role "cta") after the first gameplay interaction'));

        await page.evaluate(() => window.__gate.setHidden(true));
        await expectPaused(page, out, label, 'R6', 'the page was hidden');
        await page.evaluate(() => window.__gate.setHidden(false));
        await expectResumed(page, out, label, 'the page was shown again');
        if (hostOf(network) === 'mraid') {
            await page.evaluate(() => window.__gate.host.setViewable(false));
            await expectPaused(page, out, label, 'R6', 'viewableChange(false)');
            await page.evaluate(() => window.__gate.host.setViewable(true));
            await expectResumed(page, out, label, 'viewableChange(true)');
        }

        if (needsEnd) {
            for (const vp of VIEWPORTS) {
                await page.setViewportSize(vp);
                await sleep(250);
                s = await state(page);
                for (const v of safeZoneViolations(s.rects, s.vw, s.vh)) out.push(finding('FAIL', 'R9', label, `${vp.width}x${vp.height} (play): ${v}`));
            }
            await page.setViewportSize(VIEWPORTS[0]);
            await page.evaluate(() => window.__playable.skipToEnd());
            await sleep(800);
            s = await state(page);
            if (s.st.phase !== 'end') out.push(finding('FAIL', 'R15', label, 'skipToEnd() did not reach the end screen (bridge.gameEnd() not called)'));
            if (isMintegral && s.host.endCalls < 1) out.push(finding('FAIL', 'R15', label, 'window.gameEnd() was not called at the end screen'));
            const endCta = s.rects.find((r) => r.role === 'cta');
            if (!endCta) out.push(finding('FAIL', 'R15', label, 'the end screen has no CTA'));
            else await tapCta(page, true, out, label, network, endCta, 'end screen CTA');
            for (const v of safeZoneViolations(s.rects, s.vw, s.vh)) out.push(finding('FAIL', 'R9', label, v));
        }

        for (const vp of VIEWPORTS) {
            await page.setViewportSize(vp);
            await sleep(400);
            s = await state(page);
            for (const v of safeZoneViolations(s.rects, s.vw, s.vh)) out.push(finding('FAIL', 'R9', label, `${vp.width}x${vp.height}: ${v}`));
            if (opts.evidenceDir && engineName === 'chromium') {
                await page.screenshot({ path: path.join(opts.evidenceDir, `${network}_${vp.width}x${vp.height}.png`) });
            }
        }

        if (isMintegral) {
            await page.evaluate(() => window.__gate.host.close());
            await expectPaused(page, out, label, 'R6', 'gameClose()');
        }

        s = await state(page);
        for (const f of s.forbidden) out.push(finding('FAIL', 'R7', label, `called ${f}`));
        if (spec.render === 'CANVAS2D' && s.contexts.some((c) => /webgl/i.test(c))) {
            out.push(finding('FAIL', 'R3', label, `RENDER: CANVAS2D but a ${s.contexts.find((c) => /webgl/i.test(c))} context was created`));
        }
        for (const e of [...new Set([...s.errors, ...pageErrors])]) out.push(finding('FAIL', 'R14', label, `runtime error: ${e}`));
    } finally {
        for (const url of [...new Set(external)]) out.push(finding('FAIL', 'R1', label, `network request at runtime: ${url.slice(0, 160)}`));
        await context.close();
    }
}

async function mouseFlow(browser, engineName, network, html, out) {
    const label = `${network}/${engineName}/mouse`;
    const { context, page, mainUrl } = await openPage(browser, network, html, { touch: false });
    try {
        await page.goto(mainUrl, { waitUntil: 'load' });
        if (!(await startAd(page, network, out, label))) return;
        await tapPlayArea(page, false, 4);
        const s = await state(page);
        const mid = { x: Math.round(s.vw * 0.3), y: Math.round(s.vh * 0.5) };
        await page.mouse.move(mid.x, mid.y);
        await page.mouse.down();
        await page.mouse.move(Math.round(s.vw * 0.7), mid.y, { steps: 8 });
        await page.mouse.up();
        await sleep(200);
        const after = await state(page);
        if (after.st.progress === 0) out.push(finding('FAIL', 'R13', label, 'mouse input made no progress; interactions must work with a mouse'));
        if (after.cta.length) out.push(finding('FAIL', 'R8', label, 'a mouse click on the play area opened the store'));
    } finally {
        await context.close();
    }
}

async function perfFlow(chromium, html, opts, out) {
    for (const vp of VIEWPORTS.slice(0, 2)) {
        const label = `core/chromium/${vp.width}x${vp.height}`;
        const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
        const videoDir = opts.evidenceDir && vp === VIEWPORTS[0] ? opts.evidenceDir : null;
        const { context, page, mainUrl } = await openPage(browser, 'core', html, { touch: true, viewport: vp, videoDir });
        try {
            const cdp = await context.newCDPSession(page);
            await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
            await cdp.send('Network.enable');
            await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 40, downloadThroughput: (9 * 1024 * 1024) / 8, uploadThroughput: (1.5 * 1024 * 1024) / 8 });
            await page.goto(mainUrl, { waitUntil: 'load' });
            const t0 = Date.now();
            let s = await state(page);
            while (s.firstDraw === null && Date.now() - t0 < 5000) {
                await sleep(100);
                s = await state(page);
            }
            if (s.firstDraw === null) out.push(finding('FAIL', 'R5', label, 'no frame drawn within 5 s'));
            else if (s.firstDraw > 3000) out.push(finding('FAIL', 'R5', label, `first frame at ${Math.round(s.firstDraw)} ms, over 3 s`));
            else if (s.firstDraw > 2000) out.push(finding('WARN', 'R5', label, `first frame at ${Math.round(s.firstDraw)} ms, over 2 s`));
            else out.push(finding('INFO', 'R5', label, `first frame at ${Math.round(s.firstDraw)} ms`));
            const f0 = s.frames;
            const start = Date.now();
            while (Date.now() - start < 10000) {
                const p = { x: Math.round(vp.width * (0.3 + Math.random() * 0.4)), y: Math.round(vp.height * (0.35 + Math.random() * 0.3)) };
                const cur = await state(page);
                if (!cur.rects.some((r) => CTA_ROLES.has(r.role) && inRect(p.x, p.y, r, 8))) await page.touchscreen.tap(p.x, p.y);
                await sleep(500);
            }
            const s2 = await state(page);
            const fps = ((s2.frames - f0) * 1000) / (Date.now() - start);
            if (fps < 30) out.push(finding('FAIL', 'R5', label, `${fps.toFixed(1)} FPS under 4x CPU throttling, below 30`));
            else out.push(finding('INFO', 'R5', label, `${fps.toFixed(1)} FPS under 4x CPU throttling`));
        } finally {
            await context.close();
            await browser.close();
        }
    }
}

async function fileFlow(chromium, html, out) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'playable-file-'));
    const file = path.join(dir, 'index.html');
    fs.writeFileSync(file, html);
    const browser = await chromium.launch();
    try {
        const context = await browser.newContext({ viewport: VIEWPORTS[0] });
        await context.addInitScript({ content: `window.__gateConfig = {"host":"core"};\n${INSTRUMENT}` });
        const page = await context.newPage();
        await page.goto(pathToFileURL(file).href, { waitUntil: 'load' });
        await sleep(1500);
        const draws = await page.evaluate(() => window.__gate.draws);
        if (!draws) out.push(finding('FAIL', 'R1', 'core/file', 'does not draw when opened from a local file'));
    } finally {
        await browser.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

async function noWebglFlow(chromium, html, out) {
    const browser = await chromium.launch();
    const label = 'core/chromium/no-webgl';
    const { context, page, mainUrl } = await openPage(browser, 'core', html, { touch: true, noWebgl: true });
    try {
        await page.goto(mainUrl, { waitUntil: 'load' });
        await sleep(1200);
        await tapPlayArea(page, true, 3);
        await sleep(1500);
        const s = await state(page);
        if (!s.rects.some((r) => r.role === 'cta')) out.push(finding('FAIL', 'R14', label, 'with WebGL unavailable no CTA is shown'));
    } finally {
        await context.close();
        await browser.close();
    }
}

async function pool(tasks, size) {
    const queue = tasks.slice();
    const workers = Array.from({ length: size }, async () => {
        while (queue.length) await queue.shift()();
    });
    await Promise.all(workers);
}

export async function runtimeChecks({ htmlByNetwork, spec, engines, idleMs, evidenceDir, concurrency, skip = {} }) {
    const out = [];
    const pw = await import('playwright');
    const launchers = { chromium: pw.chromium, webkit: pw.webkit };
    const browsers = {};
    try {
        for (const name of engines) {
            try {
                browsers[name] =
                    name === 'chromium'
                        ? await launchers.chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] })
                        : await launchers[name].launch();
            } catch (err) {
                out.push(finding('FAIL', 'R13', name, `cannot launch ${name}: ${err.message.split('\n')[0]}. Run: npx playwright install ${name}`));
            }
        }
        if (out.length) return out;
        if (htmlByNetwork.core) {
            if (!skip.perf) await perfFlow(launchers.chromium, htmlByNetwork.core, { evidenceDir }, out);
            if (!skip.file) await fileFlow(launchers.chromium, htmlByNetwork.core, out);
            if (spec.render !== 'CANVAS2D') await noWebglFlow(launchers.chromium, htmlByNetwork.core, out);
        }
        const tasks = [];
        for (const [network, html] of Object.entries(htmlByNetwork)) {
            for (const engine of engines) {
                tasks.push(() => networkFlow(browsers[engine], engine, network, html, spec, { idleMs, evidenceDir }, out));
                if (network === 'core' || network === 'mintegral') tasks.push(() => mouseFlow(browsers[engine], engine, network, html, out));
            }
        }
        await pool(tasks, concurrency || 3);
    } finally {
        for (const b of Object.values(browsers)) await b.close();
    }
    return out;
}
