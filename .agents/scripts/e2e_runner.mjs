import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

function parseArgs(argv) {
    const args = { url: 'http://localhost:3000', evidence: '', flow: '' };
    for (let i = 2; i < argv.length; i += 1) {
        if (argv[i] === '--url' && argv[i + 1]) args.url = argv[++i];
        else if (argv[i] === '--evidence' && argv[i + 1]) args.evidence = argv[++i];
        else if (argv[i] === '--flow' && argv[i + 1]) args.flow = argv[++i];
    }
    return args;
}

async function main() {
    const { url, evidence, flow } = parseArgs(process.argv);
    if (!evidence) {
        console.error('ERROR: --evidence <dir> is required (e.g., .agents/evidence_s1_T03)');
        process.exit(1);
    }

    fs.mkdirSync(evidence, { recursive: true });
    const consoleErrors = [];
    const browser = await chromium.launch({ headless: true });
    let context = null;
    let page = null;

    let exitCode = 0;
    try {
        context = await browser.newContext({
            viewport: { width: 1280, height: 720 },
            recordVideo: { dir: evidence, size: { width: 1280, height: 720 } },
        });
        page = await context.newPage();

        page.on('console', (msg) => {
            if (msg.type() === 'error') consoleErrors.push(msg.text());
        });
        page.on('pageerror', (err) => {
            consoleErrors.push(err.message);
        });

        await page.goto(url, { waitUntil: 'networkidle', timeout: 30000 });
        await page.screenshot({ path: path.join(evidence, '01_initial.png'), fullPage: true });

        if (flow) {
            const flowModule = await import(pathToFileURL(path.resolve(flow)).href);
            if (typeof flowModule.runFlow !== 'function') {
                throw new Error(`Flow module '${flow}' must export an async function runFlow(page, evidence)`);
            }
            await flowModule.runFlow(page, evidence);
        } else {
            await page.waitForTimeout(1500);
        }

        if (consoleErrors.length > 0) {
            throw new Error(`Console/Page errors detected:\n${consoleErrors.join('\n')}`);
        }
    } catch (err) {
        exitCode = 1;
        console.error('E2E RUNNER FAILED:', err);
    } finally {
        if (page) {
            try {
                await page.screenshot({ path: path.join(evidence, 'final_state.png'), fullPage: true });
            } catch (err) {
                console.error('E2E RUNNER WARNING: could not capture final screenshot:', err.message);
            }
        }
        if (context) await context.close().catch(() => {});
        await browser.close().catch(() => {});
    }

    process.exit(exitCode);
}

main();
