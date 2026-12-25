import fs from 'node:fs';
import path from 'node:path';
import * as acorn from 'acorn';
import { readZip } from '../zip.mjs';
import { MB, NAME_PATTERN, NETWORKS, VIEWPORT_META } from '../networks.mjs';

const ENGINES = [
    { id: 'three', allowed: true, input: /node_modules\/three\//, text: /WebGLRenderer|THREE\.REVISION|three\.module/ },
    { id: 'pixi', allowed: true, input: /node_modules\/(pixi\.js|@pixi)\//, text: null },
    { id: 'littlejs', allowed: true, input: /node_modules\/littlejsengine\//, text: null },
    { id: 'phaser', allowed: false, input: /node_modules\/phaser\//, text: /Phaser\.Game|PHASER/ },
    { id: 'babylon', allowed: false, input: /node_modules\/(@babylonjs|babylonjs)\//, text: /BABYLON\.Engine/ },
    { id: 'playcanvas', allowed: false, input: /node_modules\/playcanvas\//, text: /pc\.Application|playcanvas/ },
    { id: 'cocos', allowed: false, input: /node_modules\/(cocos|cc)\//, text: /cc\.game|cocos2d/ },
    { id: 'createjs', allowed: false, input: /node_modules\/(createjs|@createjs)\//, text: /createjs\.Stage/ },
    { id: 'excalibur', allowed: false, input: /node_modules\/excalibur\//, text: null },
    { id: 'melonjs', allowed: false, input: /node_modules\/melonjs\//, text: null },
    { id: 'kaboom', allowed: false, input: /node_modules\/(kaboom|kaplay)\//, text: null },
];

const NETWORK_APIS = [
    [/\bfetch\s*\(/, 'fetch()'],
    [/XMLHttpRequest/, 'XMLHttpRequest'],
    [/\bWebSocket\b/, 'WebSocket'],
    [/\bEventSource\b/, 'EventSource'],
    [/sendBeacon/, 'navigator.sendBeacon'],
    [/\bimport\s*\(/, 'dynamic import()'],
    [/importScripts/, 'importScripts'],
    [/new\s+(Shared)?Worker\s*\(/, 'new Worker()'],
    [/<iframe|createElement\(\s*["']iframe/i, 'iframe'],
];

const NAVIGATION = [
    [/\bwindow\.open\b/, 'window.open'],
    [/\blocation\.(href\s*=(?!=)|assign\b|replace\b)/, 'location navigation'],
    [/\b(top|parent)\.location\b/, 'top/parent.location'],
    [/<a\s[^>]*href\s*=\s*["']?(?!#|javascript:)[^"'\s>]/i, 'navigating <a href>'],
    [/<form\s[^>]*action\s*=/i, '<form action>'],
];

const ROBUSTNESS = [
    [/\bconsole\s*\.\s*[A-Za-z]+\s*=(?!=)/, 'overrides a console method'],
    [/\blocalStorage\b/, 'uses localStorage'],
    [/\bsessionStorage\b/, 'uses sessionStorage'],
    [/\bHttpAPI\b|\bsendPoint\b/, "uses Mintegral's optional event reporting"],
];

const STORE_URL = /(apps\.apple\.com|itunes\.apple\.com|play\.google\.com)/;
const CLOSE_LABELS = /["'>](\s*(×|✕|X|Close|Skip|Loading)\s*)["'<]/;

const CTA_LITERAL = {
    'mraid.open': /mraid\.open\(/,
    'FbPlayableAd.onCTAClick': /FbPlayableAd\.onCTAClick\(/,
    install: /\.install\(/,
    'ExitApi.exit': /ExitApi\.exit\(/,
    openAppStore: /openAppStore\(/,
    core: /__playableCoreCta/,
};

export function finding(level, rule, network, msg) {
    return { level, rule, network, msg };
}

function inlineScripts(html) {
    const out = [];
    const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
    let m;
    while ((m = re.exec(html))) out.push({ attrs: m[1], code: m[2], index: m.index });
    return out;
}

function imageSize(mime, buf) {
    if (mime === 'image/png' && buf.length > 24) return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
    if (mime === 'image/gif' && buf.length > 10) return { w: buf.readUInt16LE(6), h: buf.readUInt16LE(8) };
    if (mime === 'image/webp' && buf.length > 30) {
        const kind = buf.toString('ascii', 12, 16);
        if (kind === 'VP8 ') return { w: buf.readUInt16LE(26) & 0x3fff, h: buf.readUInt16LE(28) & 0x3fff };
        if (kind === 'VP8L') {
            const b = buf.readUInt32LE(21);
            return { w: (b & 0x3fff) + 1, h: ((b >> 14) & 0x3fff) + 1 };
        }
        if (kind === 'VP8X') return { w: buf.readUIntLE(24, 3) + 1, h: buf.readUIntLE(27, 3) + 1 };
    }
    if (mime === 'image/jpeg') {
        let i = 2;
        while (i + 9 < buf.length) {
            if (buf[i] !== 0xff) return null;
            const marker = buf[i + 1];
            const len = buf.readUInt16BE(i + 2);
            if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
                return { w: buf.readUInt16BE(i + 7), h: buf.readUInt16BE(i + 5) };
            }
            i += 2 + len;
        }
    }
    return null;
}

export function assetInventory(html) {
    const assets = [];
    const re = /data:([a-z]+\/[a-z0-9.+-]+)(;[a-z0-9=-]+)*;base64,([A-Za-z0-9+/=]+)/gi;
    let m;
    while ((m = re.exec(html))) {
        const mime = m[1].toLowerCase();
        const buf = Buffer.from(m[3], 'base64');
        const wav = buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WAVE';
        assets.push({ mime: wav ? 'audio/wav' : mime, bytes: buf.length, size: imageSize(mime, buf) });
    }
    return assets;
}

export function checkHtml(network, html, spec, out) {
    const head = (html.match(/<head\b[^>]*>([\s\S]*?)<\/head>/i) || [])[1] || '';
    const body = (html.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i) || [])[1] || '';
    if (!/^\s*<!DOCTYPE html>/i.test(html)) out.push(finding('FAIL', 'R1', network, 'missing <!DOCTYPE html> at the start'));
    for (const tag of ['html', 'head', 'body']) {
        if (!new RegExp(`<${tag}\\b`, 'i').test(html) || !new RegExp(`</${tag}>`, 'i').test(html)) {
            out.push(finding('FAIL', 'R1', network, `missing <${tag}> element or its end tag`));
        }
    }
    if (!/<meta\s+charset\s*=\s*["']?utf-8["']?\s*\/?>/i.test(head)) out.push(finding('FAIL', 'R1', network, 'missing <meta charset="utf-8"> in <head>'));
    if (!head.replace(/\s+/g, ' ').includes(VIEWPORT_META)) out.push(finding('FAIL', 'R1', network, 'missing the standard viewport <meta> tag in <head>'));

    const allowedSdk = NETWORKS[network].sdk || null;
    const markup = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, (s) => s.replace(/>[\s\S]*<\/script>/i, '></script>'));
    const attrRe = /\b(src|href|srcset|action|poster|data)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;
    let m;
    while ((m = attrRe.exec(markup))) {
        const value = (m[2] ?? m[3] ?? m[4] ?? '').trim();
        if (!value || value.startsWith('data:') || value.startsWith('#') || value.startsWith('javascript:')) continue;
        if (allowedSdk && value === allowedSdk) continue;
        out.push(finding('FAIL', 'R1', network, `external reference ${m[1]}="${value.slice(0, 120)}"`));
    }
    const inlineStyles = [];
    const inlineStyleRe = /\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
    while ((m = inlineStyleRe.exec(markup))) inlineStyles.push(m[1] ?? m[2] ?? '');
    const styles = [...(html.match(/<style\b[^>]*>[\s\S]*?<\/style>/gi) || []), ...inlineStyles].join('\n');
    const urlRe = /url\(\s*["']?([^"')]+)["']?\s*\)|@import\s+["']([^"']+)["']/gi;
    while ((m = urlRe.exec(styles))) {
        const value = (m[1] || m[2] || '').trim();
        if (!value.startsWith('data:')) out.push(finding('FAIL', 'R1', network, `external CSS reference '${value.slice(0, 120)}'`));
    }

    const scripts = inlineScripts(html);
    const external = scripts.filter((s) => /\bsrc\s*=/.test(s.attrs));
    for (const s of external) {
        const sm = s.attrs.match(/\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s"'=<>`]+))/i);
        const src = sm ? (sm[1] ?? sm[2] ?? sm[3] ?? '') : '';
        if (/mraid\.js/i.test(src)) out.push(finding('FAIL', 'R1', network, 'mraid.js is added by the network; do not include it'));
    }
    const code = scripts.filter((s) => !/\bsrc\s*=/.test(s.attrs)).map((s) => s.code).join('\n;\n');
    for (const [re, label] of NETWORK_APIS) {
        if (re.test(code) || (label === 'iframe' && re.test(markup))) out.push(finding('FAIL', 'R1', network, `uses ${label}`));
    }

    const bytes = Buffer.byteLength(html, 'utf8');
    if (network === 'core') {
        if (bytes > NETWORKS.core.maxBytes) out.push(finding('FAIL', 'R2', network, `core index.html is ${(bytes / MB).toFixed(2)} MB, over 2 MB`));
        else if (bytes > NETWORKS.core.warnBytes) out.push(finding('WARN', 'R2', network, `core index.html is ${(bytes / MB).toFixed(2)} MB, over the 1.5 MB warning line`));
    }

    const lines = code.split('\n');
    const longest = lines.reduce((acc, l) => (l.length > acc ? l.length : acc), 0);
    const ws = (code.match(/\s/g) || []).length / Math.max(1, code.length);
    if (code.length > 2000 && (ws > 0.2 || longest < 200)) out.push(finding('FAIL', 'R4', network, `inline JS does not look minified (whitespace ${(ws * 100).toFixed(0)}%)`));

    for (const [re, label] of NAVIGATION) {
        if (re.test(code) || (label.startsWith('navigating') || label.startsWith('<form') ? re.test(markup) : false)) {
            out.push(finding('FAIL', 'R7', network, `uses ${label}; leave only through bridge.cta()`));
        }
    }
    const isMraid = NETWORKS[network].host === 'mraid';
    if (!isMraid && STORE_URL.test(html)) out.push(finding('FAIL', 'R7', network, 'store URL found outside an MRAID build'));
    if (isMraid && !STORE_URL.test(code)) out.push(finding('FAIL', 'R7', network, 'MRAID build has no store URL for mraid.open()'));
    const ctaRe = CTA_LITERAL[NETWORKS[network].cta];
    if (!ctaRe.test(code)) out.push(finding('FAIL', 'R7', network, `build never calls ${NETWORKS[network].cta}`));
    if (network === 'moloco' && /mraid/i.test(html)) out.push(finding('FAIL', 'R7', network, 'Moloco builds must not reference MRAID'));

    if (CLOSE_LABELS.test(html)) out.push(finding('WARN', 'R10', network, 'a label reads like close, skip or loading UI; the auditor must check the screenshots'));
    if (/new\s+Audio\s*\(|<audio\b/i.test(html) && !/AudioContext/.test(code)) {
        out.push(finding('WARN', 'R11', network, 'uses HTMLAudioElement without Web Audio; the iOS mute switch is not respected'));
    }

    const assets = assetInventory(html);
    for (const a of assets) {
        const kb = (a.bytes / 1024).toFixed(0);
        if (a.size && a.size.w > 2048) out.push(finding('FAIL', 'R12', network, `${a.mime} is ${a.size.w} px wide, over 2048 px`));
        if (/audio\/(wav|x-wav|wave)/.test(a.mime)) out.push(finding('FAIL', 'R12', network, `uncompressed WAV audio (${kb} KB)`));
        if (/^font\/|application\/(font|x-font)/.test(a.mime) && a.bytes > 50 * 1024) out.push(finding('FAIL', 'R12', network, `embedded font of ${kb} KB; subset it below 50 KB`));
        if (/image\/(png|jpeg)/.test(a.mime) && a.bytes > 100 * 1024) out.push(finding('WARN', 'R12', network, `${a.mime} of ${kb} KB; use WebP or shrink it`));
    }

    for (const s of scripts) {
        if (/\bsrc\s*=/.test(s.attrs)) continue;
        try {
            acorn.parse(s.code, { ecmaVersion: 2018, sourceType: 'script' });
        } catch (err) {
            out.push(finding('FAIL', 'R13', network, `inline script is not valid ES2018: ${err.message}`));
        }
    }
    if (/\btouch(start|move|end)\b/.test(code) && !/\bpointer(down|up|move)\b|\bmouse(down|up|move)\b/.test(code)) {
        out.push(finding('FAIL', 'R13', network, 'listens to touch events only; mouse input must work too (use Pointer Events)'));
    }

    for (const [re, label] of ROBUSTNESS) if (re.test(code)) out.push(finding('FAIL', 'R14', network, label));

    if (network === 'google') {
        if (!/<meta\s+name="ad\.orientation"\s+content="portrait,landscape"\s*\/?>/i.test(head)) out.push(finding('FAIL', 'R7', network, 'missing <meta name="ad.orientation" content="portrait,landscape"> in <head>'));
        if (!head.includes(`src="${NETWORKS.google.sdk}"`)) out.push(finding('FAIL', 'R7', network, 'exitapi.js must be loaded in <head>'));
    }
    if (network === 'tiktok') {
        const sdkAt = body.indexOf(`src="${NETWORKS.tiktok.sdk}"`);
        const firstInline = body.search(/<script>(?!<\/script>)/i);
        if (sdkAt < 0) out.push(finding('FAIL', 'R7', network, 'TikTok playable SDK script missing from <body>'));
        else if (firstInline >= 0 && firstInline < sdkAt) out.push(finding('FAIL', 'R7', network, 'TikTok SDK script must come before the game script'));
    }
    return { code, assets, bytes };
}

export function loadArtifact(network, distDir, report, name, out) {
    const info = report.networks[network];
    const file = path.join(distDir, info.files[0].file);
    const buf = fs.readFileSync(file);
    const spec = NETWORKS[network];
    if (buf.length > spec.maxBytes) out.push(finding('FAIL', 'R2', network, `${path.basename(file)} is ${(buf.length / MB).toFixed(2)} MB, over ${(spec.maxBytes / MB).toFixed(0)} MB`));
    if (spec.pkg === 'html') return buf.toString('utf8');
    let entries;
    try {
        entries = readZip(buf);
    } catch (err) {
        out.push(finding('FAIL', 'R2', network, `cannot read ${path.basename(file)}: ${err.message}`));
        return null;
    }
    if (spec.maxFiles && entries.length > spec.maxFiles) out.push(finding('FAIL', 'R2', network, `ZIP holds ${entries.length} files, over ${spec.maxFiles}`));
    if (spec.pkg === 'zip' || spec.pkg === 'tiktok-zip') {
        const index = entries.find((e) => e.name === 'index.html');
        if (!index) {
            out.push(finding('FAIL', 'R7', network, 'ZIP has no top-level index.html'));
            return null;
        }
        if (spec.pkg === 'tiktok-zip') {
            const config = entries.find((e) => e.name === 'config.json');
            if (!config) out.push(finding('FAIL', 'R7', network, 'ZIP has no top-level config.json'));
            else {
                try {
                    const parsed = JSON.parse(config.data.toString('utf8'));
                    if (parsed.Playable_orientation !== 0) out.push(finding('FAIL', 'R9', network, 'config.json must set "Playable_orientation": 0 (both orientations)'));
                } catch (err) {
                    out.push(finding('FAIL', 'R7', network, `config.json is not strict JSON: ${err.message}`));
                }
            }
        }
        return index.data.toString('utf8');
    }
    const zipBase = path.basename(file, '.zip');
    if (!NAME_PATTERN.test(zipBase)) out.push(finding('FAIL', 'R7', network, `ZIP name '${zipBase}' may use only letters, digits and underscores`));
    if (zipBase !== name) out.push(finding('FAIL', 'R7', network, `ZIP name '${zipBase}' differs from the playable name '${name}'`));
    const expected = `${zipBase}/${zipBase}.html`;
    const htmlEntry = entries.find((e) => e.name === expected);
    for (const e of entries) {
        const parts = e.name.split('/');
        if (parts[0] !== zipBase) out.push(finding('FAIL', 'R7', network, `'${e.name}' is outside the '${zipBase}/' folder`));
        for (const part of parts.filter(Boolean)) {
            const stem = part.replace(/\.[A-Za-z0-9]+$/, '');
            if (!NAME_PATTERN.test(stem)) out.push(finding('FAIL', 'R7', network, `file name '${part}' may use only letters, digits and underscores`));
        }
    }
    if (!htmlEntry) {
        out.push(finding('FAIL', 'R7', network, `ZIP must hold '${expected}' (ZIP, folder and HTML share one name)`));
        return null;
    }
    return htmlEntry.data.toString('utf8');
}

function checkEngines(network, info, code, spec, out) {
    const files = info.inputs.map((i) => i.file);
    const found = new Set();
    for (const e of ENGINES) {
        if (files.some((f) => e.input.test(f)) || (e.text && e.text.test(code))) found.add(e);
    }
    for (const e of found) {
        if (!e.allowed) out.push(finding('FAIL', 'R3', network, `engine '${e.id}' is not on the allowlist`));
    }
    const allowed = [...found].filter((e) => e.allowed);
    if (allowed.length > 1) out.push(finding('FAIL', 'R3', network, `more than one engine: ${allowed.map((e) => e.id).join(', ')}`));
    if ([...found].some((e) => e.id === 'three') && spec.render !== '3D') out.push(finding('FAIL', 'R3', network, `three.js needs RENDER: 3D (ticket says ${spec.render})`));
    if (spec.render !== '3D') {
        for (const f of files) {
            if (/node_modules\/three\//.test(f) || /Loader\.(m?js|ts)$/.test(f)) out.push(finding('FAIL', 'R4', network, `banned module for ${spec.render}: ${f}`));
        }
    }
    const total = info.inputs.reduce((a, i) => a + i.bytes, 0) || 1;
    for (const i of info.inputs) {
        if (i.bytes / total > 0.25 && total > 20 * 1024) out.push(finding('WARN', 'R4', network, `${i.file} is ${((i.bytes / total) * 100).toFixed(0)}% of the JS`));
    }
    return [...found].map((e) => e.id);
}

export function staticChecks({ distDir, report, spec }) {
    const out = [];
    const htmlByNetwork = {};
    const networks = ['core', ...spec.networks];
    if (spec.networks.includes('mintegral') && !spec.optional.includes('endcard')) {
        out.push(finding('FAIL', 'R15', 'mintegral', 'Mintegral requires an end screen with a store button; add endcard to OPTIONAL'));
    }
    for (const network of networks) {
        if (!report.networks[network]) {
            out.push(finding('FAIL', 'R2', network, 'no build output for this network'));
            continue;
        }
        const html = loadArtifact(network, distDir, report, report.name, out);
        if (html === null) continue;
        htmlByNetwork[network] = html;
        const { code, assets } = checkHtml(network, html, spec, out);
        checkEngines(network, report.networks[network], code, spec, out);
        if (network === 'core') {
            const top = assets.sort((a, b) => b.bytes - a.bytes).slice(0, 5);
            for (const a of top) out.push(finding('INFO', 'R2', network, `inlined ${a.mime} ${(a.bytes / 1024).toFixed(1)} KB${a.size ? ` (${a.size.w}x${a.size.h})` : ''}`));
        }
    }
    return { findings: out, htmlByNetwork };
}
