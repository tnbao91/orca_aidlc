const handlers = { start: [], pause: [], resume: [] };
const hiddenReasons = new Set();
if (typeof document !== 'undefined' && document.hidden) hiddenReasons.add('document');
let started = false;
let startRequested = false;
let closed = false;
let paused = false;
let phase = 'idle';
let interactions = 0;
let progress = 0;
let gameRects = () => [];
let adapterRects = () => [];
let endHook = null;

function emit(kind) {
    handlers[kind].slice().forEach((fn) => fn());
}

function syncPause() {
    const shouldPause = closed || hiddenReasons.size > 0;
    if (!started) {
        if (startRequested && !shouldPause) signals.start();
        return;
    }
    if (shouldPause && !paused) {
        paused = true;
        emit('pause');
    } else if (!shouldPause && paused) {
        paused = false;
        emit('resume');
    }
}

export const signals = {
    start() {
        if (started || closed) return;
        startRequested = true;
        if (hiddenReasons.size > 0) return;
        started = true;
        phase = 'play';
        emit('start');
    },
    setHidden(reason, hidden) {
        if (hidden) hiddenReasons.add(reason);
        else hiddenReasons.delete(reason);
        syncPause();
    },
    close() {
        closed = true;
        syncPause();
    },
    get started() {
        return started;
    },
};

function isCtaTarget(target) {
    return Boolean(target && target.closest && target.closest('[data-playable-cta]'));
}

export function makeBridge(adapter) {
    document.addEventListener('visibilitychange', () => signals.setHidden('document', document.hidden));
    window.addEventListener(
        'pointerdown',
        (event) => {
            if (!isCtaTarget(event.target)) interactions += 1;
        },
        true,
    );
    if (adapter.rects) adapterRects = adapter.rects;

    const bridge = {
        network: adapter.name,
        onStart(fn) {
            handlers.start.push(fn);
            if (started) fn();
        },
        onPause(fn) {
            handlers.pause.push(fn);
        },
        onResume(fn) {
            handlers.resume.push(fn);
        },
        get paused() {
            return paused || !started;
        },
        cta() {
            adapter.cta();
        },
        gameEnd() {
            phase = 'end';
            if (adapter.gameEnd) adapter.gameEnd();
        },
        gameRetry() {
            phase = 'play';
            if (adapter.gameRetry) adapter.gameRetry();
        },
        progress() {
            progress += 1;
        },
        setUiRects(fn) {
            gameRects = fn;
        },
        setEndHook(fn) {
            endHook = fn;
        },
    };

    window.__playable = {
        network: adapter.name,
        uiRects: () => gameRects().concat(adapterRects()),
        state: () => ({ phase, started, paused: paused || !started, closed, interactions, progress }),
        skipToEnd: () => {
            if (endHook) endHook();
        },
    };

    adapter.init(signals);
    return bridge;
}

export function onDocumentReady(fn) {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', fn, { once: true });
    else fn();
}

export function storeUrl() {
    return /android/i.test(navigator.userAgent) ? __PLAYABLE_STORE_ANDROID__ : __PLAYABLE_STORE_IOS__;
}
