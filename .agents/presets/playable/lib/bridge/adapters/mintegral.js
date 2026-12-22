import { makeBridge, onDocumentReady } from '../base.js';

let button = null;

function addDownloadButton() {
    button = document.createElement('button');
    button.type = 'button';
    button.textContent = 'Download';
    button.setAttribute('data-playable-cta', 'download');
    button.style.cssText = [
        'position:fixed',
        'z-index:2147483646',
        'right:calc(env(safe-area-inset-right, 0px) + 12px)',
        'bottom:calc(env(safe-area-inset-bottom, 0px) + 10vh + 8px)',
        'width:112px',
        'height:40px',
        'border:0',
        'border-radius:20px',
        'background:#2fbf71',
        'color:#fff',
        'font:600 16px system-ui,sans-serif',
        'touch-action:manipulation',
    ].join(';');
    button.addEventListener('click', () => {
        if (window.install) window.install();
    });
    document.body.appendChild(button);
}

function buttonRect() {
    if (!button) return [];
    const r = button.getBoundingClientRect();
    return [{ role: 'download', x: r.left, y: r.top, w: r.width, h: r.height }];
}

export default makeBridge({
    name: 'mintegral',
    rects: buttonRect,
    init(signals) {
        window.gameStart = () => signals.start();
        window.gameClose = () => signals.close();
        onDocumentReady(addDownloadButton);
        const ready = () => {
            if (window.gameReady) window.gameReady();
            else setTimeout(() => signals.start(), 1000);
        };
        if (document.readyState === 'complete') ready();
        else window.addEventListener('load', ready, { once: true });
    },
    cta() {
        if (window.install) window.install();
    },
    gameEnd() {
        if (window.gameEnd) window.gameEnd();
    },
    gameRetry() {
        if (window.gameRetry) window.gameRetry();
    },
});
