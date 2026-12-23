import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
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

export function frozenSpec(handoff) {
    const stem = path.basename(handoff, '.md').replace(/^handoff_/, '');
    const common = execFileSync('git', ['rev-parse', '--git-common-dir'], { encoding: 'utf8' }).trim();
    const file = path.resolve(common, 'aidlc-state', `${stem}.json`);
    if (!fs.existsSync(file)) return { stem, spec: null, file };
    return { stem, spec: verifyStateFile(file, stem).spec, file };
}
