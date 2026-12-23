import { Rive, RuntimeLoader } from '@rive-app/canvas-lite';
import { rive as names } from './rive/names.js';

// Serve the runtime's WASM from this app, never from a CDN (R6).
RuntimeLoader.setWasmUrl('./rive.wasm');
RuntimeLoader.setWasmFallbackUrl('./rive_fallback.wasm');
RuntimeLoader.awaitInstance();

const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
const canvas = document.getElementById('hero');

const hero = new Rive({
    src: './rive/hello.riv',
    canvas,
    artboard: names.hello.artboard,
    stateMachines: names.hello.stateMachine,
    autoplay: !reduceMotion.matches,
    onLoad: () => {
        hero.resizeDrawingSurfaceToCanvas();
        if (reduceMotion.matches) hero.drawFrame();
    },
});

window.addEventListener('resize', () => hero.resizeDrawingSurfaceToCanvas());
document.addEventListener('visibilitychange', () => {
    if (document.hidden) hero.stopRendering();
    else if (!reduceMotion.matches) hero.startRendering();
});
reduceMotion.addEventListener('change', () => {
    if (reduceMotion.matches) hero.pause();
    else hero.play();
});
window.addEventListener('pagehide', () => hero.cleanup());
