import { makeBridge, onDocumentReady } from '../base.js';

export default makeBridge({
    name: 'tiktok',
    init(signals) {
        onDocumentReady(() => signals.start());
    },
    cta() {
        if (typeof window.openAppStore === 'function') window.openAppStore();
    },
});
