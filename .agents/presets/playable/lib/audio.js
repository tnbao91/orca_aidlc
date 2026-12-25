import bridge from 'playable:bridge';

let ctx = null;
let unlocked = false;

function context() {
    if (!ctx) {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return null;
        ctx = new AC();
    }
    return ctx;
}

function unlock() {
    if (unlocked || bridge.paused) return;
    const c = context();
    if (!c) return;
    unlocked = true;
    c.resume();
}

window.addEventListener('pointerdown', unlock, true);
bridge.onPause(() => {
    if (ctx) ctx.suspend();
});
bridge.onResume(() => {
    if (ctx && unlocked) ctx.resume();
});

export const audio = {
    get ready() {
        return Boolean(unlocked && ctx && ctx.state === 'running');
    },
    tone(freq, seconds, type) {
        if (!this.ready) return;
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = type || 'sine';
        osc.frequency.value = freq;
        gain.gain.setValueAtTime(0.15, ctx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + seconds);
        osc.connect(gain).connect(ctx.destination);
        osc.start();
        osc.stop(ctx.currentTime + seconds);
    },
    async decode(dataUri) {
        const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
        const c = unlocked ? context() : (OAC ? new OAC(1, 1, 44100) : context());
        if (!c) return null;
        if (!unlocked && c === ctx && typeof c.suspend === 'function') c.suspend();
        const bytes = Uint8Array.from(atob(dataUri.split(',')[1]), (ch) => ch.charCodeAt(0));
        return c.decodeAudioData(bytes.buffer);
    },
    play(buffer) {
        if (!this.ready || !buffer) return;
        const src = ctx.createBufferSource();
        src.buffer = buffer;
        src.connect(ctx.destination);
        src.start();
    },
};
