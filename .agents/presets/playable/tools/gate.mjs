import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from './build.mjs';
import { staticChecks } from './checks/static.mjs';
import { frozenSpec, parseSpecText, validateSpec } from './spec.mjs';
import { ALL_NETWORKS } from './networks.mjs';

const USAGE = `Usage:
  node .agents/presets/playable/tools/gate.mjs --handoff .agents/handoff_<session>_<ticket>.md [--project playable]
  node .agents/presets/playable/tools/gate.mjs --project <dir> [--render CANVAS2D] [--networks a,b] [--optional endcard] [--out <dir>] [--idle-ms 30000] [--engines chromium,webkit]`;

function parseArgs(argv) {
    const args = { handoff: '', project: 'playable', out: '', render: '', networks: '', optional: '', 'idle-ms': '', engines: 'chromium,webkit', 'static-only': false };
    for (let i = 2; i < argv.length; i += 1) {
        const key = argv[i].replace(/^--/, '');
        if (key === 'static-only') args[key] = true;
        else if (key in args && argv[i + 1] !== undefined) args[key] = argv[++i];
        else throw new Error(`unknown argument '${argv[i]}'\n${USAGE}`);
    }
    return args;
}

function resolveSpec(args) {
    if (args.handoff) {
        for (const k of ['render', 'networks', 'optional', 'idle-ms', 'out']) {
            if (args[k]) throw new Error(`--${k} cannot be used with --handoff; the frozen spec decides it`);
        }
        if (args['static-only']) throw new Error('--static-only cannot be used with --handoff');
        const { stem, spec, file } = frozenSpec(args.handoff);
        let text = spec;
        if (text === null) {
            if (!fs.existsSync(args.handoff)) throw new Error(`handoff '${args.handoff}' not found`);
            text = fs.readFileSync(args.handoff, 'utf8');
            if (/^## (IMPLEMENTATION REPORT|AUDIT VERDICT|GATE FEEDBACK|VERIFY FEEDBACK)\b/m.test(text)) {
                throw new Error(`${path.basename(args.handoff)} already has worker output but dispatch has no frozen spec for it; tags cannot be trusted`);
            }
            console.log(`NOTE: no dispatcher state at ${file}; using the live handoff (dispatch has not frozen it yet)`);
        }
        const spec2 = parseSpecText(text);
        if (spec2.preset !== 'playable') throw new Error(`handoff has PRESET: '${spec2.preset}', expected 'playable'`);
        const evidence = path.join(path.dirname(args.handoff), `evidence_${stem}`);
        return { spec: spec2, out: path.join(evidence, 'playable'), evidence, idleMs: 30000 };
    }
    const spec = {
        preset: 'playable',
        render: (args.render || 'CANVAS2D').toUpperCase(),
        networks: args.networks ? args.networks.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean) : ALL_NETWORKS.slice(),
        optional: args.optional ? args.optional.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean) : [],
    };
    const out = args.out || path.join(args.project, 'dist');
    const idleMs = args['idle-ms'] ? Number(args['idle-ms']) : 30000;
    if (!(idleMs >= 0)) throw new Error('--idle-ms must be a number');
    return { spec, out, evidence: path.join(out, 'evidence'), idleMs };
}

function print(findings) {
    const order = { FAIL: 0, WARN: 1, INFO: 2 };
    const sorted = findings.slice().sort((a, b) => order[a.level] - order[b.level] || a.rule.localeCompare(b.rule, 'en', { numeric: true }));
    for (const f of sorted) console.log(`${f.level.padEnd(4)} ${f.rule.padEnd(4)} [${f.network}] ${f.msg}`);
}

export async function runGate(opts) {
    const { projectDir, spec, outDir, evidenceDir, idleMs, engines, staticOnly } = opts;
    const errors = validateSpec(spec);
    if (errors.length) return { findings: errors.map((msg) => ({ level: 'FAIL', rule: 'SPEC', network: '-', msg })) };
    const report = await build({ projectDir, outDir, networks: spec.networks });
    const { findings, htmlByNetwork } = staticChecks({ distDir: outDir, report, spec });
    if (!staticOnly) {
        fs.mkdirSync(evidenceDir, { recursive: true });
        const { runtimeChecks } = await import('./checks/runtime.mjs');
        findings.push(...(await runtimeChecks({ htmlByNetwork, spec, engines, idleMs, evidenceDir, concurrency: opts.concurrency, skip: opts.skip })));
    }
    fs.writeFileSync(path.join(outDir, 'gate-report.json'), JSON.stringify({ spec, findings }, null, 2));
    return { findings, report };
}

async function main() {
    let args;
    let resolved;
    try {
        args = parseArgs(process.argv);
        resolved = resolveSpec(args);
    } catch (err) {
        console.error(`PLAYABLE GATE FAILED:\n  - ${err.message}`);
        process.exit(1);
    }
    const engines = args.engines.split(',').map((s) => s.trim()).filter(Boolean);
    if (args.handoff && engines.join(',') !== 'chromium,webkit') {
        console.error('PLAYABLE GATE FAILED:\n  - --engines cannot be changed with --handoff');
        process.exit(1);
    }
    let result;
    try {
        result = await runGate({
            projectDir: args.project,
            spec: resolved.spec,
            outDir: resolved.out,
            evidenceDir: resolved.evidence,
            idleMs: resolved.idleMs,
            engines,
            staticOnly: args['static-only'],
        });
    } catch (err) {
        console.error(`PLAYABLE GATE FAILED:\n  - ${err.message}`);
        process.exit(1);
    }
    print(result.findings);
    const fails = result.findings.filter((f) => f.level === 'FAIL').length;
    const warns = result.findings.filter((f) => f.level === 'WARN').length;
    if (fails) {
        console.error(`PLAYABLE GATE FAILED (${fails} failures, ${warns} warnings). Report: ${path.join(resolved.out, 'gate-report.json')}`);
        process.exit(1);
    }
    if (args['static-only']) console.log(`STATIC CHECKS PASSED (${warns} warnings). Runtime checks were skipped, so this is not a gate pass.`);
    else console.log(`PLAYABLE GATE PASSED (${warns} warnings). Builds: ${resolved.out}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
