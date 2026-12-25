import bridge from 'playable:bridge';
import { audio } from 'playable:audio';

const TARGET = 6;
const canvas = document.createElement('canvas');
canvas.style.cssText = 'position:fixed;left:0;top:0;width:100%;height:100%;display:block';
document.body.appendChild(canvas);
const ctx = canvas.getContext('2d');

const state = { w: 0, h: 0, dpr: 1, bubbles: [], score: 0, phase: 'play', touched: false, t: 0, last: 0, running: false };

function resize() {
    state.dpr = Math.min(window.devicePixelRatio || 1, 2);
    state.w = window.innerWidth;
    state.h = window.innerHeight;
    canvas.width = Math.round(state.w * state.dpr);
    canvas.height = Math.round(state.h * state.dpr);
    ctx.setTransform(state.dpr, 0, 0, state.dpr, 0, 0);
}

function playArea() {
    const top = state.h * 0.2;
    const bottom = state.h * 0.75;
    return { x: 70, y: top, w: Math.max(1, state.w - 140), h: Math.max(1, bottom - top) };
}

function spawn() {
    const a = playArea();
    const r = Math.max(22, Math.min(state.w, state.h) * 0.07);
    state.bubbles.push({ x: a.x + Math.random() * a.w, y: a.y + Math.random() * a.h, r, life: 0 });
}

function ctaRect() {
    if (state.phase === 'end') {
        const w = Math.min(260, state.w * 0.6);
        return { x: (state.w - w) / 2, y: state.h * 0.62, w, h: 64 };
    }
    if (!state.touched) return null;
    const w = 150;
    const h = 48;
    return { x: (state.w - w) / 2, y: Math.min(state.h * 0.78, state.h * 0.88 - h), w, h };
}

function scoreRect() {
    return { x: state.w / 2 - 80, y: state.h * 0.16, w: 160, h: 32 };
}

bridge.setUiRects(() => {
    const rects = [{ role: 'text', ...scoreRect() }];
    const cta = ctaRect();
    if (cta) rects.push({ role: 'cta', ...cta });
    return rects;
});

function inside(p, r) {
    return r && p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h;
}

function endGame() {
    if (state.phase === 'end') return;
    state.phase = 'end';
    state.touched = true;
    bridge.gameEnd();
}

bridge.setEndHook(endGame);

canvas.addEventListener('pointerup', (event) => {
    const startedOnCta = state.downOnCta;
    state.downOnCta = false;
    if (bridge.paused || !startedOnCta) return;
    if (inside({ x: event.clientX, y: event.clientY }, ctaRect())) bridge.cta();
});

canvas.addEventListener('pointerdown', (event) => {
    if (bridge.paused) return;
    const p = { x: event.clientX, y: event.clientY };
    state.downOnCta = Boolean(inside(p, ctaRect()));
    if (state.downOnCta || state.phase !== 'play') return;
    state.touched = true;
    bridge.progress();
    for (let i = state.bubbles.length - 1; i >= 0; i -= 1) {
        const b = state.bubbles[i];
        if (Math.hypot(b.x - p.x, b.y - p.y) <= b.r) {
            state.bubbles.splice(i, 1);
            state.score += 1;
            audio.tone(520 + state.score * 60, 0.15, 'triangle');
            if (state.score >= TARGET) endGame();
            return;
        }
    }
    audio.tone(180, 0.08, 'sine');
});

function roundRect(r, radius) {
    ctx.beginPath();
    ctx.moveTo(r.x + radius, r.y);
    ctx.arcTo(r.x + r.w, r.y, r.x + r.w, r.y + r.h, radius);
    ctx.arcTo(r.x + r.w, r.y + r.h, r.x, r.y + r.h, radius);
    ctx.arcTo(r.x, r.y + r.h, r.x, r.y, radius);
    ctx.arcTo(r.x, r.y, r.x + r.w, r.y, radius);
    ctx.closePath();
}

function drawButton(r, label, pulse) {
    const s = 1 + pulse;
    const cx = r.x + r.w / 2;
    const cy = r.y + r.h / 2;
    const b = { x: cx - (r.w * s) / 2, y: cy - (r.h * s) / 2, w: r.w * s, h: r.h * s };
    ctx.fillStyle = '#ff7a1a';
    roundRect(b, b.h / 2);
    ctx.fill();
    ctx.fillStyle = '#fff';
    ctx.font = `700 ${Math.round(b.h * 0.42)}px system-ui,sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, cx, cy);
}

function draw() {
    ctx.fillStyle = '#16213e';
    ctx.fillRect(0, 0, state.w, state.h);
    for (const b of state.bubbles) {
        ctx.beginPath();
        ctx.arc(b.x, b.y, b.r * Math.min(1, b.life * 4), 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(120,200,255,0.85)';
        ctx.fill();
    }
    const sr = scoreRect();
    ctx.fillStyle = '#fff';
    ctx.font = '700 24px system-ui,sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(`${state.score} / ${TARGET}`, sr.x + sr.w / 2, sr.y + sr.h / 2);
    if (state.phase === 'end') {
        ctx.fillStyle = 'rgba(0,0,0,0.6)';
        ctx.fillRect(0, 0, state.w, state.h);
        ctx.fillStyle = '#fff';
        ctx.font = '700 30px system-ui,sans-serif';
        ctx.fillText('Great job!', state.w / 2, state.h * 0.45);
    }
    const cta = ctaRect();
    if (cta) drawButton(cta, state.phase === 'end' ? 'Install' : 'Play Now', state.phase === 'end' ? Math.sin(state.t * 6) * 0.06 : 0);
}

function frame(now) {
    if (!state.running) return;
    const dt = Math.min(0.05, state.last ? (now - state.last) / 1000 : 0);
    state.last = now;
    state.t += dt;
    if (state.phase === 'play') {
        for (const b of state.bubbles) b.life += dt;
        if (state.bubbles.length < 4) spawn();
    }
    draw();
    requestAnimationFrame(frame);
}

function run() {
    if (state.running) return;
    state.running = true;
    state.last = 0;
    requestAnimationFrame(frame);
}

window.addEventListener('resize', resize);
resize();
bridge.onStart(run);
bridge.onResume(run);
bridge.onPause(() => {
    state.running = false;
});
