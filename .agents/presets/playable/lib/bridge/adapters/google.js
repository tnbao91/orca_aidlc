import { makeBridge, onDocumentReady } from '../base.js';

export default makeBridge({
    name: 'google',
    init(signals) {
        onDocumentReady(() => signals.start());
    },
    cta() {
        if (window.ExitApi) window.ExitApi.exit();
    },
});
