#!/usr/bin/env node
// A stand-in for the Rive CLI, for the preset's own tests. It reads scene.rml with
// regular expressions. Markers in scene.rml steer it: BROKEN (verify fails),
// FAILTEST (tests fail), PROBLEM (inspect reports a problem), TEXT (text in the scene).
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const flag = (name) => args.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
const value = (name) => (flag(name) || '').split('=').slice(1).join('=');
const log = process.env.FAKE_RIVE_LOG;
if (log) fs.appendFileSync(log, `${args.join(' ')}\n`);

function scene(dir) {
    const file = path.join(dir, 'scene.rml');
    if (!fs.existsSync(file)) {
        console.error(`no scene.rml in ${dir}`);
        process.exit(1);
    }
    return fs.readFileSync(file, 'utf8');
}

const names = (text, tag) => [...text.matchAll(new RegExp(`<${tag}\\b[^>]*\\bname="([^"]+)"`, 'g'))].map((m) => m[1]);

if (args[0] === 'inspect') {
    const text = scene(args[1]);
    const out = {
        artboards: names(text, 'Artboard').map((name) => ({
            name,
            stateMachines: names(text, 'StateMachine').map((n) => ({ name: n, inputs: names(text, 'StateMachineNumber').map((i) => ({ name: i })) })),
            animations: names(text, 'LinearAnimation').map((n) => ({ name: n })),
            textRuns: /TEXT/.test(text) ? [{ name: 'Title' }] : [],
        })),
        viewModels: names(text, 'ViewModel').map((n) => ({ name: n, properties: names(text, 'ViewModelPropertyNumber').map((p) => ({ name: p, type: 'number' })) })),
        problems: /PROBLEM/.test(text) ? ['Shape 0:99 references a missing id'] : [],
    };
    console.log(JSON.stringify(out));
    process.exit(0);
}

const dir = args[0];
const text = scene(dir);
if (flag('verify')) {
    if (/BROKEN/.test(text)) {
        console.log(JSON.stringify({ ok: false, errors: [{ message: 'scene.rml:3: unknown element <Brokn>' }] }));
        process.exit(1);
    }
    console.log(JSON.stringify({ ok: true, warnings: [] }));
} else if (flag('test')) {
    if (/FAILTEST/.test(text)) {
        console.log(JSON.stringify({ ok: false, errors: ['Tests: 1 failed'] }));
        process.exit(6);
    }
    console.log(JSON.stringify({ ok: true }));
} else if (flag('screenshot')) {
    const png = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
    fs.writeFileSync(value('screenshot'), png);
} else if (flag('bench')) {
    console.log('600 frames, 1.2 ms average');
} else if (flag('once')) {
    const out = path.join(dir, 'build', `${path.basename(dir)}.riv`);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, 'RIVE fake');
    console.log(JSON.stringify({ ok: true, output: out }));
} else {
    console.error(`fake rive: unsupported arguments ${args.join(' ')}`);
    process.exit(2);
}
