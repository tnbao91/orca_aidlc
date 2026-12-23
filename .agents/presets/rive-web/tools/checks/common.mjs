import { execFileSync } from 'node:child_process';

export function finding(level, rule, msg) {
    return { level, rule, msg };
}

function git(args, cwd) {
    return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

// Files changed since base: committed, staged, unstaged and untracked.
export function changedFiles(repoRoot, base) {
    const out = new Map();
    for (const line of git(['diff', '--name-status', '--no-renames', base], repoRoot).split('\n')) {
        if (!line.trim()) continue;
        const [status, file] = line.split('\t');
        out.set(file, status[0]);
    }
    for (const f of git(['ls-files', '--others', '--exclude-standard'], repoRoot).split('\n')) if (f) out.set(f, 'A');
    return [...out.entries()].map(([file, status]) => ({ file, status }));
}

export function repoRootOf(dir) {
    return git(['rev-parse', '--show-toplevel'], dir).trim();
}
