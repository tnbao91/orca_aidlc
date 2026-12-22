import { makeBridge, onDocumentReady } from '../base.js';

export default makeBridge({
    name: 'moloco',
    init(signals) {
        onDocumentReady(() => signals.start());
    },
    cta() {
        if (window.FbPlayableAd) window.FbPlayableAd.onCTAClick();
    },
});
