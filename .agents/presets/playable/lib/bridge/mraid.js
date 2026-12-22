import { makeBridge, storeUrl } from './base.js';

function waitForMraid(cb) {
    if (window.mraid) {
        cb(window.mraid);
        return;
    }
    let tries = 0;
    const timer = setInterval(() => {
        tries += 1;
        if (window.mraid || tries > 100) {
            clearInterval(timer);
            cb(window.mraid || null);
        }
    }, 50);
}

function isViewable(m) {
    return typeof m.isViewable === 'function' ? Boolean(m.isViewable()) : Boolean(m.viewable);
}

export function mraidBridge(name) {
    return makeBridge({
        name,
        init(signals) {
            waitForMraid((m) => {
                if (!m) {
                    signals.start();
                    return;
                }
                const onReady = () => {
                    m.addEventListener('viewableChange', (viewable) => {
                        signals.setHidden('mraid', !viewable);
                        if (viewable) signals.start();
                    });
                    if (isViewable(m)) signals.start();
                    else signals.setHidden('mraid', true);
                };
                if (m.getState() === 'loading') m.addEventListener('ready', onReady);
                else onReady();
            });
        },
        cta() {
            if (window.mraid) window.mraid.open(storeUrl());
        },
    });
}
