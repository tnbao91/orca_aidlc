// R4 (app side), R5 and the static part of R6, on app/.
import fs from 'node:fs';
import path from 'node:path';
import * as acorn from 'acorn';
import { RENDERERS } from '../spec.mjs';
import { finding } from './common.mjs';

export const NAMES_FILE = 'src/rive/names.js';
const RIVE_OPTION_KEYS = new Set(['artboard', 'stateMachines', 'animations']);
const RIVE_NAME_METHODS = new Set([
    'viewModelByName', 'instanceByName', 'viewModel', 'number', 'string', 'boolean', 'color', 'enum', 'trigger', 'list', 'image', 'artboard',
    'stateMachineInputs', 'setTextRunValue', 'getTextRunValue', 'play', 'pause', 'stop', 'reset',
]);
const CDN = /\bunpkg\.com\b|\bcdn\.jsdelivr\.net\b|\bcdn\.rive\.app\b/;
const LIMITS = { textRuns: 'text', audio: 'audio', layout: 'layout', scripting: 'scripting' };

function walkJs(dir) {
    if (!fs.existsSync(dir)) return [];
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) out.push(...walkJs(full));
        else if (/\.(m?js|html)$/.test(entry.name)) out.push(full);
    }
    return out;
}

function parse(code, file) {
    return acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'module', locations: true, allowHashBang: true, sourceFile: file });
}

function visit(node, fn, parent = null) {
    if (!node || typeof node.type !== 'string') return;
    fn(node, parent);
    for (const key of Object.keys(node)) {
        const v = node[key];
        if (Array.isArray(v)) for (const c of v) visit(c, fn, node);
        else if (v && typeof v.type === 'string') visit(v, fn, node);
    }
}

const isStr = (n) => n && ((n.type === 'Literal' && typeof n.value === 'string') || (n.type === 'TemplateLiteral' && n.expressions.length === 0));
const strOf = (n) => (n.type === 'Literal' ? n.value : n.quasis[0].value.cooked);

// names.js: export const rive = { <scene>: { ...strings, nested } } (or a default export of the same).
export function readNames(appDir) {
    const file = path.join(appDir, NAMES_FILE);
    if (!fs.existsSync(file)) return { error: `${NAMES_FILE} is missing; the app names Rive things only through it (R4)` };
    let ast;
    try {
        ast = parse(fs.readFileSync(file, 'utf8'), file);
    } catch (e) {
        return { error: `${NAMES_FILE} does not parse: ${e.message}` };
    }
    const scenes = {};
    const collect = (obj, scene, into) => {
        for (const prop of obj.properties) {
            if (prop.type !== 'Property') continue;
            if (isStr(prop.value)) into.push(strOf(prop.value));
            else if (prop.value.type === 'ObjectExpression') collect(prop.value, scene, into);
            else if (prop.value.type === 'ArrayExpression') for (const el of prop.value.elements) if (isStr(el)) into.push(strOf(el));
        }
    };
    visit(ast, (node) => {
        let obj = null;
        if (node.type === 'ExportNamedDeclaration' && node.declaration && node.declaration.type === 'VariableDeclaration') {
            for (const d of node.declaration.declarations) if (d.id.name === 'rive' && d.init && d.init.type === 'ObjectExpression') obj = d.init;
        }
        if (node.type === 'ExportDefaultDeclaration' && node.declaration.type === 'ObjectExpression') obj = node.declaration;
        if (!obj) return;
        for (const prop of obj.properties) {
            if (prop.type !== 'Property' || prop.value.type !== 'ObjectExpression') continue;
            const scene = prop.key.type === 'Identifier' ? prop.key.name : String(prop.key.value);
            collect(prop.value, scene, (scenes[scene] ||= []));
        }
    });
    if (!Object.keys(scenes).length) return { error: `${NAMES_FILE} must export \`rive\` as { <scene>: { ...names } }` };
    return { scenes };
}

function literalNameUses(file, code) {
    const out = [];
    let ast;
    try {
        ast = parse(code, file);
    } catch (e) {
        return { error: e.message, out };
    }
    visit(ast, (node) => {
        if (node.type === 'Property' && !node.computed) {
            const key = node.key.type === 'Identifier' ? node.key.name : node.key.value;
            if (RIVE_OPTION_KEYS.has(key)) {
                const vals = node.value.type === 'ArrayExpression' ? node.value.elements : [node.value];
                for (const v of vals) if (isStr(v)) out.push({ line: v.loc.start.line, name: strOf(v), via: key });
            }
        }
        if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression' && !node.callee.computed) {
            const method = node.callee.property.name;
            if (RIVE_NAME_METHODS.has(method) && node.arguments.length && isStr(node.arguments[0])) {
                out.push({ line: node.arguments[0].loc.start.line, name: strOf(node.arguments[0]), via: `${method}()` });
            }
        }
    });
    return { out };
}

function nameExists(name, contractNames) {
    if (contractNames.has(name)) return true;
    if (name.includes('/')) return name.split('/').every((part) => contractNames.has(part));
    return false;
}

export function appChecks({ appDir, spec, contracts }) {
    const findings = [];
    // R5: one pinned runtime that matches RENDERER.
    const pkgFile = path.join(appDir, 'package.json');
    if (!fs.existsSync(pkgFile)) findings.push(finding('FAIL', 'R5', 'app/package.json is missing'));
    else {
        const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
        const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
        const runtimes = Object.keys(deps).filter((d) => d.startsWith('@rive-app/'));
        if (runtimes.includes('@rive-app/webgl')) findings.push(finding('FAIL', 'R5', '@rive-app/webgl is deprecated (no updates after 2.37.0); use webgl2'));
        if (runtimes.length !== 1) findings.push(finding('FAIL', 'R5', `app/package.json needs exactly one @rive-app runtime (found ${runtimes.length ? runtimes.join(', ') : 'none'})`));
        for (const r of runtimes) if (!/^\d+\.\d+\.\d+$/.test(deps[r])) findings.push(finding('FAIL', 'R5', `${r} must be pinned to an exact version (got '${deps[r]}')`));
        const want = RENDERERS[spec.renderer];
        if (runtimes.length === 1 && runtimes[0] !== want) findings.push(finding('FAIL', 'R5', `RENDERER ${spec.renderer} needs ${want}, but the app uses ${runtimes[0]}`));
        if (spec.renderer === 'canvas-lite') {
            for (const [scene, c] of Object.entries(contracts)) {
                if (!c) continue;
                const missing = c.features.filter((f) => Object.values(LIMITS).includes(f));
                if (missing.length) findings.push(finding('FAIL', 'R5', `scene ${scene} uses ${missing.join(', ')}, which canvas-lite does not render; use canvas or webgl2`));
            }
        }
    }

    // R4: names only through names.js, and every name exists in its scene.
    const names = readNames(appDir);
    if (names.error) findings.push(finding('FAIL', 'R4', names.error));
    else {
        for (const [scene, list] of Object.entries(names.scenes)) {
            const contract = contracts[scene];
            if (contract === undefined) {
                findings.push(finding('FAIL', 'R4', `${NAMES_FILE} names scene '${scene}', but rive/${scene}/ does not exist`));
                continue;
            }
            if (!contract) continue; // inspect failed; already reported
            const known = new Set(Object.values(contract.names).flat());
            for (const n of list) if (!nameExists(n, known)) findings.push(finding('FAIL', 'R4', `${NAMES_FILE}: '${n}' is not in scene ${scene} (rive inspect)`));
        }
    }

    const srcDir = path.join(appDir, 'src');
    let wasmSet = false;
    for (const file of [...walkJs(srcDir), path.join(appDir, 'index.html')].filter((f) => fs.existsSync(f))) {
        const rel = path.relative(appDir, file);
        const code = fs.readFileSync(file, 'utf8');
        if (CDN.test(code)) findings.push(finding('FAIL', 'R6', `app/${rel} references a CDN; the app serves the runtime and its files itself`));
        if (/\bsetWasmUrl\s*\(|\bsetWasmBinary\s*\(/.test(code)) wasmSet = true;
        if (!file.endsWith('.html') && path.relative(appDir, file) !== NAMES_FILE) {
            const { error, out } = literalNameUses(file, code);
            if (error) findings.push(finding('FAIL', 'R4', `app/${rel} does not parse: ${error}`));
            for (const u of out) findings.push(finding('FAIL', 'R4', `app/${rel}:${u.line}: '${u.name}' passed to ${u.via} as a literal; import it from ${NAMES_FILE}`));
        }
    }
    if (!wasmSet) findings.push(finding('FAIL', 'R6', 'the app never calls RuntimeLoader.setWasmUrl() or setWasmBinary(), so the runtime downloads its WASM from unpkg'));
    return findings;
}
