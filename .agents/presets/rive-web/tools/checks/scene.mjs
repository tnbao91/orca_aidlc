// R2, R3, R4 (scene side) and R10 for one scene folder.
import fs from 'node:fs';
import path from 'node:path';
import { contractFrom, parseJson, rive } from '../rive.mjs';
import { finding } from './common.mjs';

const MAX_IMAGE_PX = 2048;
const WARN_IMAGE_BYTES = 100 * 1024;
const MAX_FONT_BYTES = 50 * 1024;

function imageSize(buf) {
    if (buf.length > 24 && buf.readUInt32BE(0) === 0x89504e47) return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
    if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
        let i = 2;
        while (i + 9 < buf.length) {
            if (buf[i] !== 0xff) return null;
            const marker = buf[i + 1];
            const len = buf.readUInt16BE(i + 2);
            if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { w: buf.readUInt16BE(i + 7), h: buf.readUInt16BE(i + 5) };
            i += 2 + len;
        }
    }
    if (buf.length > 30 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
        const chunk = buf.toString('ascii', 12, 16);
        if (chunk === 'VP8X') return { w: 1 + buf.readUIntLE(24, 3), h: 1 + buf.readUIntLE(27, 3) };
        if (chunk === 'VP8 ') return { w: buf.readUInt16LE(26) & 0x3fff, h: buf.readUInt16LE(28) & 0x3fff };
        if (chunk === 'VP8L') {
            const b = buf.readUInt32LE(21);
            return { w: (b & 0x3fff) + 1, h: ((b >> 14) & 0x3fff) + 1 };
        }
    }
    return null;
}

function walkFiles(dir) {
    if (!fs.existsSync(dir)) return [];
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) out.push(...walkFiles(full));
        else out.push(full);
    }
    return out;
}

export function assetChecks(sceneDir) {
    const findings = [];
    for (const file of walkFiles(sceneDir)) {
        const rel = path.relative(sceneDir, file);
        const size = fs.statSync(file).size;
        if (/\.(png|jpe?g|webp)$/i.test(file)) {
            const dim = imageSize(fs.readFileSync(file));
            if (dim && (dim.w > MAX_IMAGE_PX || dim.h > MAX_IMAGE_PX)) findings.push(finding('FAIL', 'R10', `${rel} is ${dim.w}x${dim.h}; images are at most ${MAX_IMAGE_PX} px`));
            if (/\.(png|jpe?g)$/i.test(file) && size > WARN_IMAGE_BYTES) findings.push(finding('WARN', 'R10', `${rel} is ${Math.round(size / 1024)} KB; consider WebP or a smaller image`));
        }
        if (/\.(ttf|otf|woff2?)$/i.test(file) && size > MAX_FONT_BYTES) findings.push(finding('FAIL', 'R10', `${rel} is ${Math.round(size / 1024)} KB; subset fonts to the glyphs used (at most ${MAX_FONT_BYTES / 1024} KB)`));
        if (/\.luau$/i.test(file) && /\brive\/cloud\b|\bcloud\s*[.:]/.test(fs.readFileSync(file, 'utf8'))) {
            findings.push(finding('FAIL', 'R10', `${rel} uses Rive's cloud calls; a ticket must allow them`));
        }
    }
    return findings;
}

function cliErrors(res) {
    const json = parseJson(res.stdout);
    const list = json && (json.errors || json.diagnostics || json.messages);
    if (Array.isArray(list) && list.length) return list.map((e) => (typeof e === 'string' ? e : e.message || JSON.stringify(e))).slice(0, 20).join('\n    ');
    return (res.stderr || res.stdout).trim().split('\n').slice(-20).join('\n    ');
}

export function sceneChecks({ sceneDir, viewports, evidenceDir }) {
    const findings = [];
    const name = path.basename(sceneDir);
    if (!fs.existsSync(path.join(sceneDir, 'rive.yaml'))) return { findings: [finding('FAIL', 'R2', `${sceneDir} has no rive.yaml; create the scene with rive create`)], contract: null };
    fs.mkdirSync(evidenceDir, { recursive: true });

    const verify = rive([sceneDir, '--verify', '--format=json']);
    if (verify.missing) return { findings: [finding('FAIL', 'SETUP', 'the Rive CLI is not installed (rive on PATH, or set RIVE_CLI); see the preset README')], contract: null };
    if (!verify.ok) findings.push(finding('FAIL', 'R2', `rive --verify failed for ${name}:\n    ${cliErrors(verify)}`));
    const warnings = (parseJson(verify.stdout) || {}).warnings;
    if (Array.isArray(warnings)) for (const w of warnings.slice(0, 20)) findings.push(finding('WARN', 'R2', `${name}: ${typeof w === 'string' ? w : w.message || JSON.stringify(w)}`));

    const test = rive([sceneDir, '--test', '--format=json']);
    if (!test.ok) findings.push(finding('FAIL', 'R2', `rive --test failed for ${name}:\n    ${cliErrors(test)}`));

    let contract = null;
    const inspect = rive(['inspect', sceneDir, '--all', '--json']);
    const json = inspect.ok ? parseJson(inspect.stdout) : null;
    if (!json) findings.push(finding('FAIL', 'R4', `rive inspect failed for ${name}:\n    ${cliErrors(inspect)}`));
    else {
        contract = contractFrom(json);
        fs.writeFileSync(path.join(evidenceDir, `${name}.inspect.json`), JSON.stringify(json, null, 2));
        fs.writeFileSync(path.join(evidenceDir, `${name}.contract.json`), JSON.stringify(contract, null, 2));
        if (!(contract.names.artboard || []).length) findings.push(finding('FAIL', 'R4', `rive inspect lists no artboard for ${name}`));
        const problems = Array.isArray(json.problems) ? json.problems : [];
        for (const p of problems.slice(0, 20)) findings.push(finding('FAIL', 'R2', `${name}: ${typeof p === 'string' ? p : p.message || JSON.stringify(p)}`));
    }

    for (const vp of viewports) {
        const file = path.join(evidenceDir, `${name}-${vp}.png`);
        const shot = rive([sceneDir, `--screenshot=${file}`, '--advance=1s', `--viewport=${vp}`]);
        if (!shot.ok || !fs.existsSync(file)) findings.push(finding('FAIL', 'R3', `screenshot ${vp} failed for ${name}:\n    ${cliErrors(shot)}`));
    }

    const bench = rive([sceneDir, '--bench=600']);
    fs.writeFileSync(path.join(evidenceDir, `${name}.bench.txt`), `${bench.stdout}\n${bench.stderr}`);
    if (!bench.ok) findings.push(finding('WARN', 'R3', `rive --bench did not finish for ${name}; timing not recorded`));

    findings.push(...assetChecks(sceneDir));
    return { findings, contract };
}

// Builds the unsigned .riv the runtime test plays (no login needed).
export function buildUnsigned(sceneDir) {
    const res = rive([sceneDir, '--once', '--format=json']);
    const json = parseJson(res.stdout) || {};
    const out = json.output || json.path || json.riv || (json.value && (json.value.output || json.value.path));
    return { ok: res.ok, file: typeof out === 'string' ? out : null, error: res.ok ? '' : cliErrors(res) };
}
