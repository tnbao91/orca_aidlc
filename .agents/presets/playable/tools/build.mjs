import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';
import { writeZip } from './zip.mjs';
import { NETWORKS, NAME_PATTERN, SDK_URLS, VIEWPORT_META } from './networks.mjs';

const PRESET_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ADAPTER_DIR = path.join(PRESET_DIR, 'lib', 'bridge', 'adapters');

const LOADERS = {
    '.png': 'dataurl',
    '.jpg': 'dataurl',
    '.jpeg': 'dataurl',
    '.webp': 'dataurl',
    '.gif': 'dataurl',
    '.svg': 'dataurl',
    '.mp3': 'dataurl',
    '.ogg': 'dataurl',
    '.m4a': 'dataurl',
    '.wav': 'dataurl',
    '.woff': 'dataurl',
    '.woff2': 'dataurl',
    '.ttf': 'dataurl',
    '.otf': 'dataurl',
    '.json': 'json',
    '.txt': 'text',
    '.glsl': 'text',
};

export function readProject(projectDir) {
    const file = path.join(projectDir, 'playable.json');
    if (!fs.existsSync(file)) throw new Error(`no playable.json in '${projectDir}'`);
    const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const key of ['name', 'entry', 'title']) {
        if (typeof cfg[key] !== 'string' || !cfg[key]) throw new Error(`playable.json: '${key}' is required`);
    }
    if (!NAME_PATTERN.test(cfg.name)) {
        throw new Error(`playable.json: name '${cfg.name}' may use only letters, digits and underscores (Mintegral)`);
    }
    const urls = cfg.storeUrls || {};
    for (const key of ['ios', 'android']) {
        if (typeof urls[key] !== 'string' || !/^https:\/\//.test(urls[key])) {
            throw new Error(`playable.json: storeUrls.${key} must be an https URL`);
        }
    }
    return cfg;
}

function escapeHtml(text) {
    return text.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
}

export function renderHtml(network, title, js) {
    const head = [
        '<meta charset="utf-8">',
        VIEWPORT_META,
        `<title>${escapeHtml(title)}</title>`,
        '<style>html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:#000;touch-action:none;-webkit-user-select:none;user-select:none}</style>',
    ];
    if (network === 'google') {
        head.push('<meta name="ad.orientation" content="portrait,landscape">');
        head.push(`<script type="text/javascript" src="${SDK_URLS.google}"></script>`);
    }
    const body = [];
    if (network === 'tiktok') body.push(`<script src="${SDK_URLS.tiktok}"></script>`);
    body.push(`<script>${js.replace(/<\/script/gi, '<\\/script')}</script>`);
    return `<!DOCTYPE html>\n<html lang="en">\n<head>\n${head.join('\n')}\n</head>\n<body>\n${body.join('\n')}\n</body>\n</html>\n`;
}

async function bundle(projectDir, cfg, network) {
    const result = await esbuild.build({
        absWorkingDir: path.resolve(projectDir),
        entryPoints: [path.resolve(projectDir, cfg.entry)],
        bundle: true,
        minify: true,
        treeShaking: true,
        format: 'iife',
        target: ['es2018'],
        platform: 'browser',
        charset: 'utf8',
        legalComments: 'none',
        write: false,
        metafile: true,
        logLevel: 'silent',
        loader: LOADERS,
        alias: {
            'playable:bridge': path.join(ADAPTER_DIR, `${network}.js`),
            'playable:audio': path.join(PRESET_DIR, 'lib', 'audio.js'),
        },
        define: {
            __PLAYABLE_STORE_IOS__: JSON.stringify(cfg.storeUrls.ios),
            __PLAYABLE_STORE_ANDROID__: JSON.stringify(cfg.storeUrls.android),
            'process.env.NODE_ENV': '"production"',
        },
        outfile: 'bundle.js',
    });
    const js = result.outputFiles[0].text;
    const output = Object.values(result.metafile.outputs)[0];
    const inputs = Object.entries(output.inputs).map(([file, info]) => ({ file, bytes: info.bytesInOutput }));
    return { js, inputs };
}

function packageNetwork(network, cfg, html) {
    const spec = NETWORKS[network];
    if (spec.pkg === 'html') return [{ file: 'index.html', data: Buffer.from(html, 'utf8') }];
    if (spec.pkg === 'zip') {
        return [{ file: `${cfg.name}.zip`, data: writeZip([{ name: 'index.html', data: html }]) }];
    }
    if (spec.pkg === 'tiktok-zip') {
        const config = JSON.stringify({ Playable_orientation: 0 });
        return [
            {
                file: `${cfg.name}.zip`,
                data: writeZip([
                    { name: 'index.html', data: html },
                    { name: 'config.json', data: config },
                ]),
            },
        ];
    }
    if (spec.pkg === 'mintegral-zip') {
        return [{ file: `${cfg.name}.zip`, data: writeZip([{ name: `${cfg.name}/${cfg.name}.html`, data: html }]) }];
    }
    throw new Error(`unknown package type for ${network}`);
}

export async function build({ projectDir, outDir, networks }) {
    const cfg = readProject(projectDir);
    fs.rmSync(outDir, { recursive: true, force: true });
    fs.mkdirSync(outDir, { recursive: true });
    const report = { name: cfg.name, title: cfg.title, networks: {} };
    for (const network of ['core', ...networks]) {
        if (!NETWORKS[network]) throw new Error(`unknown network '${network}'`);
        const { js, inputs } = await bundle(projectDir, cfg, network);
        const html = renderHtml(network, cfg.title, js);
        const dir = path.join(outDir, network);
        fs.mkdirSync(dir, { recursive: true });
        const files = packageNetwork(network, cfg, html);
        for (const f of files) fs.writeFileSync(path.join(dir, f.file), f.data);
        report.networks[network] = {
            files: files.map((f) => ({ file: path.join(network, f.file), bytes: f.data.length })),
            jsBytes: Buffer.byteLength(js, 'utf8'),
            inputs,
        };
    }
    fs.writeFileSync(path.join(outDir, 'build-report.json'), JSON.stringify(report, null, 2));
    return report;
}

function parseArgs(argv) {
    const args = { project: 'playable', out: '', networks: '' };
    for (let i = 2; i < argv.length; i += 1) {
        const key = argv[i].replace(/^--/, '');
        if (key in args && argv[i + 1] !== undefined) args[key] = argv[++i];
        else throw new Error(`unknown argument '${argv[i]}'`);
    }
    return args;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    try {
        const args = parseArgs(process.argv);
        const networks = args.networks ? args.networks.split(',').map((s) => s.trim()).filter(Boolean) : Object.keys(NETWORKS).filter((n) => n !== 'core');
        const outDir = args.out || path.join(args.project, 'dist');
        const report = await build({ projectDir: args.project, outDir, networks });
        for (const [network, info] of Object.entries(report.networks)) {
            for (const f of info.files) console.log(`${network.padEnd(10)} ${f.file} ${(f.bytes / 1024).toFixed(1)} KB`);
        }
    } catch (err) {
        console.error(`BUILD FAILED: ${err.message}`);
        process.exit(1);
    }
}
