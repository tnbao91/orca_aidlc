import { makeBridge, onDocumentReady } from '../base.js';

export default makeBridge({
    name: 'core',
    init(signals) {
        onDocumentReady(() => signals.start());
    },
    cta() {
        if (typeof window.__playableCoreCta === 'function') window.__playableCoreCta();
    },
});
