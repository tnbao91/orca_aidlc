import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { contractFrom, parseJson, rive } from './rive.mjs';
import { frozenState, parseSpecText, validateSpec, DEFAULT_VIEWPORTS } from './spec.mjs';
import { execFileSync } from 'node:child_process';
import { changedFiles, finding, repoRootOf } from './checks/common.mjs';
import { scopeChecks } from './checks/scope.mjs';
import { sceneChecks } from './checks/scene.mjs';
import { appChecks, readNames, NAMES_FILE } from './checks/app.mjs';

const USAGE = `Usage:
  node .agents/presets/rive-web/tools/gate.mjs --handoff .agents/handoff_<session>_<ticket>.md
  node .agents/presets/rive-web/tools/gate.mjs --kind scene --scene <name> [--viewports 390x844,1280x800] [--base HEAD] [--out <dir>]
  node .agents/presets/rive-web/tools/gate.mjs --kind app [--renderer canvas-lite] [--base HEAD] [--out <dir>] [--static-only]`;

function parseArgs(argv) {
    const args = { handoff: '', kind: '', scene: '', renderer: '', viewports: '', base: '', out: '', 'static-only': false };
    for (let i = 2; i < argv.length; i += 1) {
        const key = argv[i].replace(/^--/, '');
        if (key === 'static-only') args[key] = true;
        else if (key in args && argv[i + 1] !== undefined) args[key] = argv[++i];
        else throw new Error(`unknown argument '${argv[i]}'\n${USAGE}`);
    }
    return args;
}

function resolve(args, repoRoot) {
    if (args.handoff) {
        for (const k of ['kind', 'scene', 'renderer', 'viewports', 'base', 'out']) if (args[k]) throw new Error(`--${k} cannot be used with --handoff; the frozen spec decides it`);
        if (args['static-only']) throw new Error('--static-only cannot be used with --handoff');
        const { stem, state, file } = frozenState(args.handoff);
        let text = state && state.spec;
        if (!text) {
            if (!fs.existsSync(args.handoff)) throw new Error(`handoff '${args.handoff}' not found`);
            text = fs.readFileSync(args.handoff, 'utf8');
            if (/^## (IMPLEMENTATION REPORT|AUDIT VERDICT|GATE FEEDBACK|VERIFY FEEDBACK)\b/m.test(text)) {
                throw new Error(`${path.basename(args.handoff)} already has worker output but dispatch has no frozen spec for it; tags cannot be trusted`);
            }
            console.log(`NOTE: no dispatcher state at ${file}; using the live handoff and base HEAD`);
        }
        const spec = parseSpecText(text);
        const evidence = path.join(path.dirname(path.resolve(args.handoff)), `evidence_${stem}`, 'rive-web');
        return { spec, base: (state && state.base_sha) || 'HEAD', evidence };
    }
    const spec = {
        preset: 'rive-web',
        kind: (args.kind || '').toLowerCase(),
        scene: args.scene,
        renderer: (args.renderer || 'canvas-lite').toLowerCase(),
        viewports: args.viewports ? args.viewports.split(',').map((s) => s.trim()).filter(Boolean) : DEFAULT_VIEWPORTS.slice(),
    };
    return { spec, base: args.base || 'HEAD', evidence: path.resolve(args.out || path.join(repoRoot, '.rive-gate')) };
}

function sceneDirs(repoRoot) {
    const root = path.join(repoRoot, 'rive');
    if (!fs.existsSync(root)) return {};
    return Object.fromEntries(fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => [d.name, path.join(root, d.name)]));
}

function inspectContract(dir) {
    const res = rive(['inspect', dir, '--all', '--json']);
    const json = res.ok ? parseJson(res.stdout) : null;
    return json ? contractFrom(json) : null;
}

export async function runGate({ repoRoot, spec, base, evidence, staticOnly = false }) {
    const errors = validateSpec(spec);
    if (errors.length) return errors.map((msg) => finding('FAIL', 'SPEC', msg));
    fs.mkdirSync(evidence, { recursive: true });
    const findings = [];
    const changes = changedFiles(repoRoot, base);
    findings.push(...scopeChecks({ repoRoot, changes, spec }));
    const scenes = sceneDirs(repoRoot);
    const appDir = path.join(repoRoot, 'app');

    if (spec.kind === 'scene') {
        if (!scenes[spec.scene]) return [...findings, finding('FAIL', 'R2', `rive/${spec.scene}/ does not exist`)];
        const { findings: sf, contract } = sceneChecks({ sceneDir: scenes[spec.scene], viewports: spec.viewports, evidenceDir: evidence });
        findings.push(...sf);
        // R4, scene side: the app still finds every name it uses in this scene.
        if (contract && fs.existsSync(path.join(appDir, NAMES_FILE))) {
            const names = readNames(appDir);
            const used = names.scenes ? names.scenes[spec.scene] || [] : [];
            const known = new Set(Object.values(contract.names).flat());
            for (const n of used) {
                const ok = known.has(n) || (n.includes('/') && n.split('/').every((p) => known.has(p)));
                if (!ok) findings.push(finding('FAIL', 'R4', `the app's ${NAMES_FILE} still uses '${n}', which scene ${spec.scene} no longer has; keep it or change the app in its own ticket first`));
            }
        }
        return findings;
    }

    // App ticket.
    const contracts = {};
    for (const [name, dir] of Object.entries(scenes)) {
        contracts[name] = inspectContract(dir);
        if (!contracts[name]) findings.push(finding('FAIL', 'R4', `rive inspect failed for scene ${name}`));
        else fs.writeFileSync(path.join(evidence, `${name}.contract.json`), JSON.stringify(contracts[name], null, 2));
    }
    findings.push(...appChecks({ appDir, spec, contracts }));
    if (staticOnly) return findings;
    if (findings.some((f) => f.level === 'FAIL')) {
        findings.push(finding('INFO', 'RUN', 'runtime checks skipped until the static failures above are fixed'));
        return findings;
    }
    // The CLI writes a .riv only when you publish (it needs your login), so the app plays
    // the published files in public/rive/ (R11).
    const names = readNames(appDir);
    const used = names.scenes ? Object.keys(names.scenes) : [];
    const built = {};
    for (const name of used) {
        const file = path.join(repoRoot, 'public', 'rive', `${name}.riv`);
        if (!fs.existsSync(file)) {
            findings.push(finding('FAIL', 'R11', `public/rive/${name}.riv is missing; publish scene ${name} (rive rive/${name} --publish) and commit the file before an app ticket uses it`));
            continue;
        }
        built[name] = file;
        const last = (p) => {
            try {
                return Number(execFileSync('git', ['log', '-1', '--format=%ct', '--', p], { cwd: repoRoot, encoding: 'utf8' }).trim() || 0);
            } catch {
                return 0;
            }
        };
        if (last(`rive/${name}`) > last(`public/rive/${name}.riv`)) {
            findings.push(finding('WARN', 'R11', `rive/${name}/ changed after public/rive/${name}.riv was last committed; publish it again so the app plays the current scene`));
        }
    }
    if (findings.some((f) => f.level === 'FAIL')) return findings;
    const { buildApp } = await import('./build.mjs');
    const distDir = path.join(evidence, 'dist');
    let sizes;
    try {
        ({ sizes } = await buildApp({ appDir, outDir: distDir, scenes: built, repoRoot }));
    } catch (e) {
        return [...findings, finding('FAIL', 'BUILD', e.message)];
    }
    if (!fs.readdirSync(path.join(appDir, 'src'), { recursive: true }).some((f) => /\.m?js$/.test(f) && /\bcleanup\s*\(/.test(fs.readFileSync(path.join(appDir, 'src', f), 'utf8')))) {
        findings.push(finding('WARN', 'R7', 'the app never calls cleanup() on a Rive instance; call it when a view is removed'));
    }
    const { runtimeChecks } = await import('./checks/runtime.mjs');
    findings.push(...(await runtimeChecks({ distDir, evidenceDir: evidence, sizes })));
    return findings;
}

function print(findings) {
    const order = { FAIL: 0, WARN: 1, INFO: 2 };
    const sorted = findings.slice().sort((a, b) => order[a.level] - order[b.level] || a.rule.localeCompare(b.rule, 'en', { numeric: true }));
    for (const f of sorted) console.log(`${f.level.padEnd(4)} ${f.rule.padEnd(5)} ${f.msg}`);
}

async function main() {
    let args;
    let resolved;
    let repoRoot;
    try {
        args = parseArgs(process.argv);
        repoRoot = repoRootOf(process.cwd());
        resolved = resolve(args, repoRoot);
    } catch (err) {
        console.error(`RIVE GATE FAILED:\n  - ${err.message}`);
        process.exit(1);
    }
    let findings;
    try {
        findings = await runGate({ repoRoot, ...resolved, staticOnly: args['static-only'] });
    } catch (err) {
        console.error(`RIVE GATE FAILED:\n  - ${err.stack || err.message}`);
        process.exit(1);
    }
    fs.mkdirSync(resolved.evidence, { recursive: true });
    fs.writeFileSync(path.join(resolved.evidence, 'gate-report.json'), JSON.stringify({ spec: resolved.spec, findings }, null, 2));
    print(findings);
    const fails = findings.filter((f) => f.level === 'FAIL').length;
    const warns = findings.filter((f) => f.level === 'WARN').length;
    if (fails) {
        console.error(`RIVE GATE FAILED (${fails} failures, ${warns} warnings). Evidence: ${resolved.evidence}`);
        process.exit(1);
    }
    if (args['static-only']) console.log(`STATIC CHECKS PASSED (${warns} warnings). Runtime checks were skipped, so this is not a gate pass.`);
    else console.log(`RIVE GATE PASSED (${warns} warnings). Evidence: ${resolved.evidence}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
