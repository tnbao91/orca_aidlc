(() => {
    const cfg = window.__gateConfig || {};
    const g = {
        draws: 0,
        firstDraw: null,
        frames: 0,
        frameTimes: [],
        contexts: [],
        audioContexts: [],
        media: [],
        ctaCalls: [],
        forbidden: [],
        firstInput: null,
        inTap: false,
        errors: [],
        host: {},
    };
    window.__gate = g;
    g.record = (api, args) => {
        g.ctaCalls.push({ api, argc: args ? args.length : 0, arg: args && args[0] !== undefined ? String(args[0]) : '', inTap: g.inTap, t: performance.now() });
    };

    const mark = () => {
        g.draws += 1;
        if (g.firstDraw === null) g.firstDraw = performance.now();
    };
    const wrap = (proto, names) => {
        if (!proto) return;
        for (const name of names) {
            const orig = proto[name];
            if (typeof orig !== 'function') continue;
            proto[name] = function wrapped(...args) {
                mark();
                return orig.apply(this, args);
            };
        }
    };
    wrap(window.CanvasRenderingContext2D && CanvasRenderingContext2D.prototype, [
        'fillRect', 'strokeRect', 'drawImage', 'fill', 'stroke', 'fillText', 'strokeText', 'putImageData',
    ]);
    wrap(window.WebGLRenderingContext && WebGLRenderingContext.prototype, ['drawArrays', 'drawElements']);
    wrap(window.WebGL2RenderingContext && WebGL2RenderingContext.prototype, [
        'drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced', 'drawRangeElements',
    ]);

    const getContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function patchedGetContext(type, ...rest) {
        g.contexts.push(String(type));
        if (cfg.noWebgl && /webgl/i.test(String(type))) return null;
        return getContext.call(this, type, ...rest);
    };

    const AC = window.AudioContext || window.webkitAudioContext;
    if (AC) {
        const Wrapped = function AudioContextGate(...args) {
            const c = new AC(...args);
            g.audioContexts.push(c);
            return c;
        };
        Wrapped.prototype = AC.prototype;
        window.AudioContext = Wrapped;
        if (window.webkitAudioContext) window.webkitAudioContext = Wrapped;
    }
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function patchedPlay(...args) {
        g.media.push({ el: this, beforeInput: g.firstInput === null, t: performance.now() });
        return play.apply(this, args);
    };
    g.audioRunning = () =>
        g.audioContexts.some((c) => c.state === 'running') || g.media.some((m) => m.el && !m.el.paused && !m.el.muted);

    const raf = window.requestAnimationFrame.bind(window);
    let lastTs = -1;
    window.requestAnimationFrame = (cb) =>
        raf((ts) => {
            if (ts !== lastTs) {
                lastTs = ts;
                g.frames += 1;
                g.frameTimes.push(ts);
                if (g.frameTimes.length > 2000) g.frameTimes.shift();
            }
            cb(ts);
        });

    const onInput = () => {
        if (g.firstInput === null) g.firstInput = performance.now();
        g.inTap = true;
        setTimeout(() => {
            g.inTap = false;
        }, 0);
    };
    for (const ev of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'touchstart', 'touchend', 'click', 'keydown']) {
        window.addEventListener(ev, onInput, true);
    }

    window.open = function blockedOpen(...args) {
        g.forbidden.push(`window.open(${args[0] === undefined ? '' : String(args[0])})`);
        return null;
    };

    let hidden = false;
    Object.defineProperty(Document.prototype, 'hidden', { configurable: true, get: () => hidden });
    Object.defineProperty(Document.prototype, 'visibilityState', { configurable: true, get: () => (hidden ? 'hidden' : 'visible') });
    g.setHidden = (value) => {
        hidden = value;
        document.dispatchEvent(new Event('visibilitychange'));
    };

    window.addEventListener('error', (e) => g.errors.push(String(e.message || e)));
    window.addEventListener('unhandledrejection', (e) => g.errors.push(`unhandled rejection: ${String(e.reason)}`));

    const host = cfg.host;
    if (host === 'mraid') {
        let state = 'loading';
        let viewable = false;
        const listeners = {};
        const fire = (name, ...args) => (listeners[name] || []).slice().forEach((f) => f(...args));
        const forbid = (name) => () => g.forbidden.push(`mraid.${name}`);
        window.mraid = {
            getVersion: () => cfg.mraidVersion || '3.0',
            getState: () => state,
            isViewable: () => viewable,
            get viewable() {
                return viewable;
            },
            addEventListener(name, fn) {
                (listeners[name] = listeners[name] || []).push(fn);
            },
            removeEventListener(name, fn) {
                listeners[name] = (listeners[name] || []).filter((f) => f !== fn);
            },
            open(...args) {
                g.record('mraid.open', args);
            },
            close: forbid('close'),
            expand: forbid('expand'),
            resize: forbid('resize'),
            useCustomClose: forbid('useCustomClose'),
            storePicture: forbid('storePicture'),
            createCalendarEvent: forbid('createCalendarEvent'),
            getPlacementType: () => 'interstitial',
            getMaxSize: () => ({ width: innerWidth, height: innerHeight }),
            getScreenSize: () => ({ width: screen.width, height: screen.height }),
            supports: () => false,
        };
        g.host = {
            ready() {
                state = 'default';
                fire('ready');
            },
            setViewable(v) {
                viewable = v;
                fire('viewableChange', v);
            },
        };
    } else if (host === 'fb') {
        window.FbPlayableAd = {
            onCTAClick(...args) {
                g.record('FbPlayableAd.onCTAClick', args);
            },
        };
    } else if (host === 'google') {
        window.ExitApi = {
            exit(...args) {
                g.record('ExitApi.exit', args);
            },
        };
    } else if (host === 'tiktok') {
        window.openAppStore = (...args) => g.record('openAppStore', args);
    } else if (host === 'mintegral') {
        g.host = { readyCalls: 0, endCalls: 0, retryCalls: 0 };
        window.install = (...args) => g.record('install', args);
        window.gameReady = () => {
            g.host.readyCalls += 1;
        };
        window.gameEnd = () => {
            g.host.endCalls += 1;
        };
        window.gameRetry = () => {
            g.host.retryCalls += 1;
        };
        g.host.start = () => window.gameStart && window.gameStart();
        g.host.close = () => window.gameClose && window.gameClose();
    } else if (host === 'core') {
        window.__playableCoreCta = (...args) => g.record('core', args);
    }
})();
