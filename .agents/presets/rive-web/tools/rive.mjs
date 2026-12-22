// Thin wrapper around the Rive CLI. RIVE_CLI overrides the executable (tests use a fake).
import { spawnSync } from 'node:child_process';

export function riveCommand() {
    return process.env.RIVE_CLI || 'rive';
}

export function rive(args, opts = {}) {
    const res = spawnSync(riveCommand(), args, {
        encoding: 'utf8',
        timeout: opts.timeoutMs || 10 * 60 * 1000,
        maxBuffer: 64 * 1024 * 1024,
        env: { ...process.env, ...(opts.env || {}) },
    });
    if (res.error) return { ok: false, code: -1, stdout: '', stderr: String(res.error.message || res.error), missing: res.error.code === 'ENOENT' };
    return { ok: res.status === 0, code: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

export function parseJson(text) {
    const trimmed = (text || '').trim();
    if (!trimmed) return null;
    try {
        return JSON.parse(trimmed);
    } catch {
        const last = trimmed.split('\n').filter(Boolean).pop();
        try {
            return JSON.parse(last);
        } catch {
            return null;
        }
    }
}

// Collects every name the inspect JSON reports, grouped by what it names.
// The JSON shape is read defensively: any object with a string `name` counts,
// and its kind comes from the nearest key or `type` field that says what it is.
const KIND_PATTERNS = [
    ['artboard', /artboard/i],
    ['stateMachine', /state.?machine/i],
    ['viewModel', /view.?model/i],
    ['property', /propert/i],
    ['input', /input/i],
    ['event', /event/i],
    ['text', /^text|text.?run/i],
    ['animation', /animation/i],
];

function kindOf(hint) {
    for (const [kind, re] of KIND_PATTERNS) if (re.test(hint || '')) return kind;
    return 'other';
}

export function contractFrom(inspect) {
    const names = {};
    const features = new Set();
    const add = (kind, name) => {
        (names[kind] ||= new Set()).add(name);
    };
    const walk = (node, hint) => {
        if (Array.isArray(node)) {
            for (const item of node) walk(item, hint);
            return;
        }
        if (!node || typeof node !== 'object') return;
        const type = typeof node.type === 'string' ? node.type : typeof node.kind === 'string' ? node.kind : '';
        // Object types as `rive inspect --all --json` reports them (CLI 1.16.0). Every artboard
        // carries a LayoutComponentStyle, so only a LayoutComponent counts as layout.
        if (type) {
            if (/^Text/.test(type)) features.add('text');
            if (/^Audio/.test(type)) features.add('audio');
            if (type === 'LayoutComponent') features.add('layout');
            if (/^Script/.test(type)) features.add('scripting');
        }
        if (typeof node.name === 'string') {
            const byType = kindOf(type);
            add(byType === 'other' ? kindOf(hint) : byType, node.name);
        }
        if (typeof node.path === 'string' && /propert/i.test(hint || type)) add('property', node.path);
        for (const [k, v] of Object.entries(node)) {
            if (/^(audio|sounds?)$/i.test(k) && v && (Array.isArray(v) ? v.length : true)) features.add('audio');
            if (/^(scripts?)$/i.test(k) && v && (Array.isArray(v) ? v.length : true)) features.add('scripting');
            if (/^(texts?|textRuns)$/i.test(k) && v && (Array.isArray(v) ? v.length : true)) features.add('text');
            if (v && typeof v === 'object') walk(v, k);
        }
    };
    walk(inspect, '');
    const out = {};
    for (const [k, v] of Object.entries(names)) out[k] = [...v].sort();
    return { names: out, features: [...features].sort() };
}

export function allNames(contract) {
    const set = new Set();
    for (const list of Object.values(contract.names)) for (const n of list) set.add(n);
    return set;
}
