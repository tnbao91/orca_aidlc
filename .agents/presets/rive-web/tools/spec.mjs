import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const KINDS = ['scene', 'app'];
export const RENDERERS = {
    'canvas-lite': '@rive-app/canvas-lite',
    canvas: '@rive-app/canvas',
    webgl2: '@rive-app/webgl2',
};
export const DEFAULT_VIEWPORTS = ['390x844', '1280x800'];

function tag(text, key) {
    const m = text.match(new RegExp(`^\\s*${key}:\\s*(.+?)\\s*$`, 'im'));
    return m ? m[1] : null;
}

export function parseSpecText(text) {
    const viewports = (tag(text, 'VIEWPORTS') || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    return {
        preset: (tag(text, 'PRESET') || '').toLowerCase(),
        kind: (tag(text, 'RIVE_TICKET') || '').toLowerCase(),
        scene: tag(text, 'RIVE_SCENE') || '',
        renderer: (tag(text, 'RENDERER') || 'canvas-lite').toLowerCase(),
        viewports: viewports.length ? viewports : DEFAULT_VIEWPORTS.slice(),
    };
}

export function validateSpec(spec) {
    const errors = [];
    if (spec.preset !== 'rive-web') errors.push(`PRESET must be rive-web (got '${spec.preset}')`);
    if (!KINDS.includes(spec.kind)) errors.push(`RIVE_TICKET must be one of ${KINDS.join(', ')} (got '${spec.kind}')`);
    if (spec.kind === 'scene' && !/^[A-Za-z0-9_-]+$/.test(spec.scene)) errors.push(`RIVE_SCENE must be a folder name under rive/ (got '${spec.scene}')`);
    if (!(spec.renderer in RENDERERS)) errors.push(`RENDERER must be one of ${Object.keys(RENDERERS).join(', ')} (got '${spec.renderer}')`);
    for (const v of spec.viewports) if (!/^\d{2,4}x\d{2,4}$/.test(v)) errors.push(`VIEWPORTS entry '${v}' is not WxH`);
    return errors;
}

const SIG_DOMAIN = Buffer.from('aidlc-state-v1\0', 'utf8');

function stateKeyPath() {
    return process.env.AIDLC_STATE_KEY_FILE || path.join(os.homedir(), '.config', 'aidlc', 'state.key');
}

export function verifyStateFile(file, stem) {
    const keyFile = stateKeyPath();
    if (!fs.existsSync(keyFile)) throw new Error(`[STATE TAMPER] no state key at ${keyFile}, so ${path.basename(file)} cannot be checked`);
    const key = Buffer.from(fs.readFileSync(keyFile, 'utf8').trim(), 'hex');
    if (key.length < 32) throw new Error(`[STATE TAMPER] the state key ${keyFile} is not a 32-byte hex key`);
    const sigFile = `${file}.sig`;
    if (!fs.existsSync(sigFile)) throw new Error(`[STATE TAMPER] ${path.basename(file)} has no signature file`);
    const data = fs.readFileSync(file);
    const expected = crypto.createHmac('sha256', key).update(Buffer.concat([SIG_DOMAIN, Buffer.from(stem, 'utf8'), Buffer.from([0]), data])).digest();
    const actual = Buffer.from(fs.readFileSync(sigFile, 'utf8').trim(), 'hex');
    if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
        throw new Error(`[STATE TAMPER] ${path.basename(file)} does not match its signature; something other than dispatch changed it`);
    }
    return JSON.parse(data.toString('utf8'));
}

export function frozenState(handoff) {
    const stem = path.basename(handoff, '.md').replace(/^handoff_/, '');
    const common = execFileSync('git', ['rev-parse', '--git-common-dir'], { encoding: 'utf8' }).trim();
    const file = path.resolve(common, 'aidlc-state', `${stem}.json`);
    if (!fs.existsSync(file)) return { stem, state: null, file };
    return { stem, state: verifyStateFile(file, stem), file };
}
