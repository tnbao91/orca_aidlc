// Builds app/ into a static folder: main.js (esbuild), index.html, static files,
// the runtime's WASM next to it, and the scenes under rive/<scene>.riv.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

export const WASM_FILES = ['rive.wasm', 'rive_fallback.wasm'];

function copyDir(from, to) {
    if (!fs.existsSync(from)) return;
    fs.mkdirSync(to, { recursive: true });
    for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
        const src = path.join(from, entry.name);
        const dst = path.join(to, entry.name);
        if (entry.isDirectory()) copyDir(src, dst);
        else fs.copyFileSync(src, dst);
    }
}

export function runtimePackage(appDir) {
    const pkg = JSON.parse(fs.readFileSync(path.join(appDir, 'package.json'), 'utf8'));
    const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
    return Object.keys(deps).find((d) => d.startsWith('@rive-app/')) || null;
}

// scenes: { name: path to .riv }. Without it, public/rive/*.riv in the repo root are used.
export async function buildApp({ appDir, outDir, scenes = null, repoRoot = path.dirname(appDir) }) {
    const entry = path.join(appDir, 'src', 'main.js');
    if (!fs.existsSync(entry)) throw new Error('app/src/main.js is missing');
    if (!fs.existsSync(path.join(appDir, 'index.html'))) throw new Error('app/index.html is missing');
    const runtime = runtimePackage(appDir);
    if (!runtime) throw new Error('app/package.json has no @rive-app runtime');
    const runtimeDir = path.join(appDir, 'node_modules', ...runtime.split('/'));
    if (!fs.existsSync(runtimeDir)) throw new Error(`${runtime} is not installed; run npm ci in app/`);

    fs.rmSync(outDir, { recursive: true, force: true });
    fs.mkdirSync(outDir, { recursive: true });
    await esbuild.build({
        entryPoints: [entry],
        outfile: path.join(outDir, 'main.js'),
        bundle: true,
        format: 'esm',
        minify: true,
        target: ['es2020'],
        absWorkingDir: appDir,
        logLevel: 'silent',
    });
    fs.copyFileSync(path.join(appDir, 'index.html'), path.join(outDir, 'index.html'));
    copyDir(path.join(appDir, 'static'), outDir);
    for (const w of WASM_FILES) if (fs.existsSync(path.join(runtimeDir, w))) fs.copyFileSync(path.join(runtimeDir, w), path.join(outDir, w));

    const rivOut = path.join(outDir, 'rive');
    fs.mkdirSync(rivOut, { recursive: true });
    const list = scenes || Object.fromEntries(
        (fs.existsSync(path.join(repoRoot, 'public', 'rive')) ? fs.readdirSync(path.join(repoRoot, 'public', 'rive')) : [])
            .filter((f) => f.endsWith('.riv'))
            .map((f) => [f.replace(/\.riv$/, ''), path.join(repoRoot, 'public', 'rive', f)]),
    );
    for (const [name, file] of Object.entries(list)) fs.copyFileSync(file, path.join(rivOut, `${name}.riv`));

    const sizes = {};
    for (const f of fs.readdirSync(outDir)) {
        const full = path.join(outDir, f);
        if (fs.statSync(full).isFile()) sizes[f] = fs.statSync(full).size;
    }
    for (const f of fs.readdirSync(rivOut)) sizes[`rive/${f}`] = fs.statSync(path.join(rivOut, f)).size;
    return { runtime, sizes };
}

async function main() {
    const appDir = path.resolve(process.argv[2] || 'app');
    const outDir = path.resolve(process.argv[3] || path.join(appDir, 'dist'));
    const { sizes } = await buildApp({ appDir, outDir });
    for (const [f, n] of Object.entries(sizes)) console.log(`${String(Math.round(n / 1024)).padStart(6)} KB  ${f}`);
    console.log(`Built ${outDir}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch((e) => {
    console.error(e.message);
    process.exit(1);
});
