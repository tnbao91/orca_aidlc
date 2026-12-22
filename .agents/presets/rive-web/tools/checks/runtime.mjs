// R6 (requests), R7 (pause when hidden), R8 (load, FPS, file size), R9 (labels, reduced motion)
// in headless Chromium, against a built app folder.
import fs from 'node:fs';
import path from 'node:path';
import { finding } from './common.mjs';

const ORIGIN = 'https://rive.gate';
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.wasm': 'application/wasm', '.riv': 'application/octet-stream', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.webp': 'image/webp', '.svg': 'image/svg+xml' };
const LOAD_BUDGET_MS = 3000;
const MIN_FPS = 30;
const RIV_WARN = 500 * 1024;
const RIV_FAIL = 2 * 1024 * 1024;
// Fast 4G as Chrome DevTools defines it. Applied per response, because responses served by the gate bypass the browser's own network emulation.
const FAST_4G = { latencyMs: 165, bytesPerSecond: (9 * 1000 * 1000) / 8 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const INSTRUMENT = `(() => {
  const g = (window.__gate = { frames: 0 });
  const raf = window.requestAnimationFrame.bind(window);
  window.requestAnimationFrame = (cb) => raf((t) => { g.frames += 1; cb(t); });
  window.__gateHide = (hidden) => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (hidden ? 'hidden' : 'visible') });
    document.dispatchEvent(new Event('visibilitychange'));
  };
})();`;

async function open(browser, distDir, opts = {}) {
    const context = await browser.newContext({ viewport: opts.viewport || { width: 390, height: 844 }, deviceScaleFactor: 1, reducedMotion: opts.reducedMotion || 'no-preference' });
    await context.addInitScript({ content: INSTRUMENT });
    const external = [];
    await context.route('**/*', async (route) => {
        const url = new URL(route.request().url());
        if (url.origin !== ORIGIN) {
            external.push(url.href);
            return route.abort();
        }
        const rel = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname).replace(/^\/+/, '');
        const file = path.join(distDir, rel);
        if (!file.startsWith(distDir) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return route.fulfill({ status: 404, body: '' });
        const body = fs.readFileSync(file);
        if (opts.network) await sleep(opts.network.latencyMs + (body.length * 1000) / opts.network.bytesPerSecond);
        return route.fulfill({ status: 200, contentType: TYPES[path.extname(file)] || 'application/octet-stream', body });
    });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    return { context, page, external, errors };
}

// A canvas counts as drawn when its screenshot has more than one colour.
async function drawnCanvases(page) {
    const canvases = await page.$$('canvas');
    let drawn = 0;
    for (const c of canvases) {
        const box = await c.boundingBox();
        if (!box || box.width < 2 || box.height < 2) continue;
        const png = await c.screenshot({ type: 'png' }).catch(() => null);
        if (png && (await distinctColours(page, png)) > 1) drawn += 1;
    }
    return { total: canvases.length, drawn };
}

async function distinctColours(page, png) {
    return page.evaluate(async (b64) => {
        const img = new Image();
        img.src = `data:image/png;base64,${b64}`;
        await img.decode();
        const c = document.createElement('canvas');
        c.width = Math.min(img.width, 200);
        c.height = Math.min(img.height, 200);
        const ctx = c.getContext('2d');
        ctx.drawImage(img, 0, 0, c.width, c.height);
        const d = ctx.getImageData(0, 0, c.width, c.height).data;
        const seen = new Set();
        for (let i = 0; i < d.length && seen.size < 3; i += 16) seen.add((d[i] << 16) | (d[i + 1] << 8) | d[i + 2]);
        return seen.size;
    }, png.toString('base64'));
}

async function canvasShot(page) {
    const c = await page.$('canvas');
    return c ? c.screenshot({ type: 'png' }).catch(() => null) : null;
}

export async function runtimeChecks({ distDir, evidenceDir, sizes }) {
    const findings = [];
    for (const [file, size] of Object.entries(sizes)) {
        if (!file.startsWith('rive/')) continue;
        if (size > RIV_FAIL) findings.push(finding('FAIL', 'R8', `${file} is ${(size / 1048576).toFixed(2)} MB; the limit is 2 MB`));
        else if (size > RIV_WARN) findings.push(finding('WARN', 'R8', `${file} is ${Math.round(size / 1024)} KB; aim for under 500 KB`));
    }
    const { chromium } = await import('playwright');
    const browser = await chromium.launch();
    try {
        // Load on a mid-range phone profile: 4x CPU slowdown, Fast 4G.
        const run = await open(browser, distDir, { network: FAST_4G });
        const cdp = await run.context.newCDPSession(run.page);
        await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
        const t0 = Date.now();
        await run.page.goto(`${ORIGIN}/index.html`, { waitUntil: 'commit' });
        let firstDraw = null;
        while (Date.now() - t0 < LOAD_BUDGET_MS * 2) {
            const { drawn } = await drawnCanvases(run.page).catch(() => ({ drawn: 0 }));
            if (drawn > 0) {
                firstDraw = Date.now() - t0;
                break;
            }
            await sleep(250);
        }
        await run.page.screenshot({ path: path.join(evidenceDir, 'app-mobile.png') }).catch(() => {});
        if (firstDraw === null) findings.push(finding('FAIL', 'R8', `no Rive canvas drew anything within ${(LOAD_BUDGET_MS * 2) / 1000} s. A scene with scripts plays nothing until it is published (signed), see R11`));
        else if (firstDraw > LOAD_BUDGET_MS) findings.push(finding('FAIL', 'R8', `the first Rive frame took ${(firstDraw / 1000).toFixed(1)} s on the phone profile; the budget is 3 s`));
        else findings.push(finding('INFO', 'R8', `first Rive frame after ${(firstDraw / 1000).toFixed(1)} s on the phone profile`));

        if (firstDraw !== null) {
            const f0 = await run.page.evaluate(() => window.__gate.frames);
            await sleep(3000);
            const fps = ((await run.page.evaluate(() => window.__gate.frames)) - f0) / 3;
            if (fps < MIN_FPS) findings.push(finding('FAIL', 'R8', `${fps.toFixed(0)} FPS on the phone profile; at least ${MIN_FPS} needed`));
            else findings.push(finding('INFO', 'R8', `${fps.toFixed(0)} FPS on the phone profile`));

            // R7: no frames while the page is hidden.
            await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
            await run.page.evaluate(() => window.__gateHide(true));
            await sleep(300);
            const h0 = await run.page.evaluate(() => window.__gate.frames);
            await sleep(1000);
            const hiddenFrames = (await run.page.evaluate(() => window.__gate.frames)) - h0;
            if (hiddenFrames > 3) findings.push(finding('FAIL', 'R7', `the app kept animating while the page was hidden (${hiddenFrames} frames in 1 s); pause on visibilitychange`));
            await run.page.evaluate(() => window.__gateHide(false));
        }

        // R9: every canvas labelled or marked decorative.
        const unlabelled = await run.page.$$eval('canvas', (cs) => cs.filter((c) => !(c.getAttribute('aria-hidden') === 'true' || (c.getAttribute('role') === 'img' && (c.getAttribute('aria-label') || '').trim()))).length);
        if (unlabelled) findings.push(finding('FAIL', 'R9', `${unlabelled} canvas(es) have neither role="img" with an aria-label nor aria-hidden="true"`));
        for (const url of run.external) findings.push(finding('FAIL', 'R6', `request to ${url}; the app may only load from its own origin`));
        for (const e of run.errors.slice(0, 10)) findings.push(finding('FAIL', 'R7', `page error: ${e}`));
        await run.context.close();

        // R9: reduced motion stops decorative animation.
        const rm = await open(browser, distDir, { reducedMotion: 'reduce' });
        await rm.page.goto(`${ORIGIN}/index.html`, { waitUntil: 'load' });
        await sleep(2500);
        const a = await canvasShot(rm.page);
        await sleep(1000);
        const b = await canvasShot(rm.page);
        if (a && b && !a.equals(b)) findings.push(finding('FAIL', 'R9', 'with prefers-reduced-motion: reduce the canvas keeps changing; stop decorative animation or show a still frame'));
        await rm.context.close();

        // Desktop screenshot for review.
        const desk = await open(browser, distDir, { viewport: { width: 1280, height: 800 } });
        await desk.page.goto(`${ORIGIN}/index.html`, { waitUntil: 'load' });
        await sleep(1500);
        await desk.page.screenshot({ path: path.join(evidenceDir, 'app-desktop.png') }).catch(() => {});
        await desk.context.close();
    } finally {
        await browser.close();
    }
    return findings;
}
