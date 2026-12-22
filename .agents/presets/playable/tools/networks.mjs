export const MB = 1024 * 1024;

export const SDK_URLS = {
    google: 'https://tpc.googlesyndication.com/pagead/gadgets/html5/api/exitapi.js',
    tiktok: 'https://sf16-muse-va.ibytedtos.com/obj/union-fe-nc-i18n/Playable/sdk/Playable-sdk.js',
};

export const NETWORKS = {
    core: { pkg: 'html', maxBytes: 2 * MB, warnBytes: 1.5 * MB, cta: 'core', host: 'core' },
    applovin: { pkg: 'html', maxBytes: 5 * MB, cta: 'mraid.open', host: 'mraid', mraid: '2.0' },
    unity: { pkg: 'html', maxBytes: 5 * MB, cta: 'mraid.open', host: 'mraid', mraid: '3.0' },
    liftoff: { pkg: 'html', maxBytes: 5 * MB, cta: 'mraid.open', host: 'mraid', mraid: '3.0' },
    meta: { pkg: 'html', maxBytes: 2 * MB, cta: 'FbPlayableAd.onCTAClick', host: 'fb' },
    moloco: { pkg: 'html', maxBytes: 5 * MB, cta: 'FbPlayableAd.onCTAClick', host: 'fb' },
    mintegral: { pkg: 'mintegral-zip', maxBytes: 5 * MB, cta: 'install', host: 'mintegral' },
    google: { pkg: 'zip', maxBytes: 5 * MB, maxFiles: 512, cta: 'ExitApi.exit', host: 'google', sdk: SDK_URLS.google },
    tiktok: { pkg: 'tiktok-zip', maxBytes: 5 * MB, cta: 'openAppStore', host: 'tiktok', sdk: SDK_URLS.tiktok },
};

export const ALL_NETWORKS = Object.keys(NETWORKS).filter((n) => n !== 'core');

export const RENDER_MODES = ['CANVAS2D', 'WEBGL2D', '3D'];
export const OPTIONAL_CONTENT = ['endcard', 'tutorial', 'retry', 'timer'];
export const NAME_PATTERN = /^[A-Za-z0-9_]+$/;

export const VIEWPORT_META =
    '<meta name="viewport" content="width=device-width,user-scalable=no,initial-scale=1.0,minimum-scale=1.0,maximum-scale=1.0">';

export const SAFE_ZONE = { top: 0.15, bottom: 0.1, corner: 60 };

export const VIEWPORTS = [
    { width: 390, height: 844 },
    { width: 844, height: 390 },
    { width: 768, height: 1024 },
    { width: 1024, height: 768 },
];
