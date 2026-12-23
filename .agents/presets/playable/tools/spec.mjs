import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ALL_NETWORKS, OPTIONAL_CONTENT, RENDER_MODES } from './networks.mjs';

function tag(text, key) {
    const m = text.match(new RegExp(`^\\s*${key}:\\s*(.+?)\\s*$`, 'im'));
    return m ? m[1] : null;
}

function list(value) {
    return (value || '')
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter((s) => s && s !== 'none');
}

export function parseSpecText(text) {
    return {
        preset: (tag(text, 'PRESET') || '').toLowerCase(),
        render: (tag(text, 'RENDER') || '').toUpperCase(),
        networks: list(tag(text, 'NETWORKS')),
        optional: list(tag(text, 'OPTIONAL')),
    };
}

export function validateSpec(spec) {
    const errors = [];
    if (!RENDER_MODES.includes(spec.render)) errors.push(`RENDER must be one of ${RENDER_MODES.join(', ')} (got '${spec.render}')`);
    if (!spec.networks.length) errors.push('NETWORKS is empty');
    for (const n of spec.networks) if (!ALL_NETWORKS.includes(n)) errors.push(`unknown network '${n}' (known: ${ALL_NETWORKS.join(', ')})`);
    for (const o of spec.optional) if (!OPTIONAL_CONTENT.includes(o)) errors.push(`unknown OPTIONAL item '${o}' (known: ${OPTIONAL_CONTENT.join(', ')})`);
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

export function frozenSpec(handoff) {
    const stem = path.basename(handoff, '.md').replace(/^handoff_/, '');
    const common = execFileSync('git', ['rev-parse', '--git-common-dir'], { encoding: 'utf8' }).trim();
    const file = path.resolve(common, 'aidlc-state', `${stem}.json`);
    if (!fs.existsSync(file)) return { stem, spec: null, file };
    return { stem, spec: readStateFile(file, stem).spec, file };
}
