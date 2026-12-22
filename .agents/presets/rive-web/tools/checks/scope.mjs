// R1: text sources only; a ticket touches only its own side.
import fs from 'node:fs';
import path from 'node:path';
import { finding } from './common.mjs';

const PUBLISH = /\brive\s+(login|push|pull)\b|--publish\b|--rev\b|\brive\s+[^\n]*\s--rev=/;
const PUBLISH_FILES = /(^|\/)(package\.json|[^/]+\.(sh|mjs|js|cjs|ya?ml|json|toml)|Makefile)$/;

export function scopeChecks({ repoRoot, changes, spec }) {
    const findings = [];
    for (const { file, status } of changes) {
        if (/\.(riv|rev)$/i.test(file)) findings.push(finding('FAIL', 'R1', `${file}: .riv and .rev files are never changed by a ticket; you publish them (R11)`));
        if (spec.kind === 'scene' && !file.startsWith(`rive/${spec.scene}/`) && !file.startsWith('.agents/')) {
            findings.push(finding('FAIL', 'R1', `${file}: a scene ticket changes only rive/${spec.scene}/`));
        }
        if (spec.kind === 'app' && file.startsWith('rive/')) {
            findings.push(finding('FAIL', 'R1', `${file}: an app ticket does not change scenes; that is a scene ticket`));
        }
        if (status !== 'D' && PUBLISH_FILES.test(file) && !file.startsWith('.agents/presets/rive-web/')) {
            const full = path.join(repoRoot, file);
            if (fs.existsSync(full) && fs.statSync(full).size < 2 * 1024 * 1024) {
                const text = fs.readFileSync(full, 'utf8');
                if (PUBLISH.test(text)) findings.push(finding('FAIL', 'R1', `${file}: rive login, push, pull, --publish and --rev need your Rive account and stay out of scripts and CI`));
            }
        }
    }
    return findings;
}
