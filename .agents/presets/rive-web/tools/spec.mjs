import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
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

export function readStateFile(file, stem) {
    let state;
    try {
        state = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
        throw new Error(`[STATE TAMPER] ${path.basename(file)} is not valid JSON (${e.message}); something other than dispatch wrote it`);
    }
    if (!state || typeof state !== 'object' || state.ticket !== stem) {
        throw new Error(`[STATE TAMPER] ${path.basename(file)} does not belong to ticket ${stem}; it was copied from another ticket or rewritten`);
    }
    return state;
}

export function frozenState(handoff) {
    const stem = path.basename(handoff, '.md').replace(/^handoff_/, '');
    const common = execFileSync('git', ['rev-parse', '--git-common-dir'], { encoding: 'utf8' }).trim();
    const file = path.resolve(common, 'aidlc-state', `${stem}.json`);
    if (!fs.existsSync(file)) return { stem, state: null, file };
    return { stem, state: readStateFile(file, stem), file };
}
