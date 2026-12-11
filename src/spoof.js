// Runs in every page and iframe of a tab BEFORE the page's own scripts (a preload with
// contextIsolation disabled, so it patches the real `window` the page sees). protect.js
// also evaluates this file where preloads do not run, with a stand-in `require`: in workers
// (everything that only exists in windows comes after an early return below) and in empty
// iframes. It never runs in the browser UI. Time zone and locale are faked by protect.js.
const { ipcRenderer } = require('electron');

const identity = ipcRenderer.sendSync('spoof-config');
if (!identity) throw new Error('spoof: no identity for this tab');

// Already patched? Only our own Function.prototype.toString answers to the secret token.
try {
  if (Function.prototype.toString.call(identity.token) === identity.token) return;
} catch {}

// ---------------------------------------------------------------------------
// Native disguise. Every function this file replaces would otherwise show its
// JS source through fn.toString() — an obvious tell that the environment is
// patched. Function.prototype.toString becomes a WeakMap lookup so replaced
// functions report Chrome's "[native code]" source; everything else passes
// through to the real toString untouched.
// ---------------------------------------------------------------------------
const nativeSource = new WeakMap();
const origFnToString = Function.prototype.toString;
const patchedToString = function toString() {
  'use strict';
  if (this === identity.token) return identity.token;
  const fake = nativeSource.get(this);
  return fake !== undefined ? fake : origFnToString.call(this);
};
try {
  Object.defineProperty(Function.prototype, 'toString', {
    value: patchedToString,
    writable: true,
    configurable: true,
  });
  nativeSource.set(patchedToString, origFnToString.call(origFnToString));
} catch {}

// fn reports as `function <name>() { [native code] }`; kind is 'get'/'set'
// for accessor descriptors. fn.name is fixed too, since pages read it.
function disguise(fn, name, kind = '') {
  const label = kind ? `${kind} ${name}` : name;
  try { nativeSource.set(fn, `function ${label}() { [native code] }`); } catch {}
  try { Object.defineProperty(fn, 'name', { value: label, configurable: true }); } catch {}
  return fn;
}

// ---------------------------------------------------------------------------
// Small helpers. All fingerprint noise derives from the tab's seed, so the
// same tab always reports the same (fake) values — stable across reloads.
// ---------------------------------------------------------------------------
function hashNoise(x, y, c, key) {
  let h = Math.imul(x + 0x9E3779B9, 0x85EBCA6B) ^ Math.imul(y + 0x165667B1, 0xC2B2AE35) ^ Math.imul(c + 1, 0x27D4EB2F) ^ key;
  h = Math.imul(h ^ (h >>> 15), 0x2C1B3C6D);
  h = Math.imul(h ^ (h >>> 12), 0x297A2D39);
  h ^= h >>> 15;
  return ((h >>> 0) / 4294967296) * 2 - 1; // [-1, 1]
}

// Chrome keeps spoofable attributes as getters on prototypes (Navigator.prototype,
// Screen.prototype, ...), so we patch them there. An own property on the
// navigator/screen instance would itself be a detectable shape difference;
// the instance is only used as a fallback if the prototype refuses.
const defineGetter = (obj, prop, fn) => {
  const getter = disguise(fn, prop, 'get');
  try {
    Object.defineProperty(obj, prop, { get: getter, configurable: true });
    return true;
  } catch {
    return false;
  }
};
const define = (obj, prop, value) => defineGetter(obj, prop, () => value);
const defineProto = (proto, instance, prop, value) => {
  if (!define(proto, prop, value)) define(instance, prop, value);
};

// ---------------------------------------------------------------------------
// navigator
// ---------------------------------------------------------------------------
const nav = navigator;
const navProto = Object.getPrototypeOf(navigator); // Navigator.prototype

// Set here as well as on the session, which leaves popups and cross-site frames out.
defineProto(navProto, nav, 'userAgent', identity.ua);
defineProto(navProto, nav, 'appVersion', identity.ua.slice('Mozilla/'.length));
defineProto(navProto, nav, 'language', identity.languages[0]);
// A FrozenArray attribute: the same frozen array on every access.
defineProto(navProto, nav, 'languages', Object.freeze([...identity.languages]));
defineProto(navProto, nav, 'platform', identity.platform);
defineProto(navProto, nav, 'hardwareConcurrency', identity.hardwareConcurrency);
defineProto(navProto, nav, 'deviceMemory', identity.deviceMemory);

if (nav.userAgentData) {
  const uad = nav.userAgentData;
  const brands = identity.brands;
  const uadProto = Object.getPrototypeOf(uad);
  try {
    defineProto(uadProto, uad, 'mobile', false);
    defineProto(uadProto, uad, 'platform', identity.uadPlatform);
    // A FrozenArray attribute: a fresh frozen array per access.
    if (!defineGetter(uadProto, 'brands', () => Object.freeze([...brands]))) {
      define(uad, 'brands', Object.freeze([...brands]));
    }
    const getHighEntropyValues = disguise(async (hints) => {
      const out = {
        architecture: identity.architecture,
        bitness: identity.bitness,
        brands: [...brands],
        fullVersionList: identity.fullVersionList.map((b) => ({ ...b })),
        formFactors: ['Desktop'],
        mobile: false,
        model: '',
        platform: identity.uadPlatform,
        platformVersion: identity.platformVersion,
        uaFullVersion: identity.chrome,
        wow64: false,
      };
      // The low-entropy values always come along, asked for or not.
      const want = new Set(['brands', 'mobile', 'platform', ...hints]);
      return Object.fromEntries(Object.entries(out).filter(([k]) => want.has(k)));
    }, 'getHighEntropyValues');
    try { uadProto.getHighEntropyValues = getHighEntropyValues; } catch {}
    if (uad.getHighEntropyValues !== getHighEntropyValues) uad.getHighEntropyValues = getHighEntropyValues;
  } catch {}
}

// ---------------------------------------------------------------------------
// Canvas — deterministic seeded noise on every pixel read. The drawing itself is
// never modified, so repeated reads agree (fingerprinters check exactly this).
// ---------------------------------------------------------------------------
const CANVAS_AMPLITUDE = 0.006;

// sx/sy: where these pixels sit on the canvas, so any read of a pixel gives the same value.
function noisify(data, w, sx = 0, sy = 0) {
  if (!(data instanceof Uint8ClampedArray)) return; // float pixel formats
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] === 0) continue; // transparent pixels have no color to alter
    const px = sx + ((i / 4) % w), py = sy + (i / 4 / w | 0);
    for (let c = 0; c < 3; c++) {
      const n = hashNoise(px, py, c, identity.noise.canvas);
      data[i + c] = Math.max(0, Math.min(255, data[i + c] + n * 255 * CANVAS_AMPLITUDE));
    }
  }
}

const contexts2d = [globalThis.CanvasRenderingContext2D, globalThis.OffscreenCanvasRenderingContext2D].filter(Boolean);
const rawContext2d = new Map(); // prototype -> the original methods noisedCopy needs
for (const { prototype } of contexts2d) {
  const { getImageData, drawImage, putImageData } = prototype;
  rawContext2d.set(prototype, { getImageData, drawImage, putImageData });
  prototype.getImageData = disguise(function (...args) {
    const image = getImageData.apply(this, args);
    noisify(image.data, image.width, args[0] | 0, args[1] | 0);
    return image;
  }, 'getImageData');
}

// A noised copy of any canvas (2d or WebGL), painted on `scratch`. Reading through a copy
// never touches the page's canvas, not even to create a context on it.
function noisedCopy(canvas, scratch) {
  if (!canvas.width || !canvas.height) return canvas;
  try {
    scratch.width = canvas.width;
    scratch.height = canvas.height;
    const ctx = scratch.getContext('2d');
    const raw = rawContext2d.get(Object.getPrototypeOf(ctx));
    raw.drawImage.call(ctx, canvas, 0, 0);
    const image = raw.getImageData.call(ctx, 0, 0, canvas.width, canvas.height);
    noisify(image.data, image.width);
    raw.putImageData.call(ctx, image, 0, 0);
    return scratch;
  } catch {
    return canvas; // cross-origin content: the real call throws the error the page expects
  }
}

// transferToImageBitmap is left alone: a bitmap must be drawn on a canvas to be read.
if (typeof OffscreenCanvas !== 'undefined') {
  const { convertToBlob } = OffscreenCanvas.prototype;
  OffscreenCanvas.prototype.convertToBlob = disguise(function (...args) {
    return convertToBlob.apply(noisedCopy(this, new OffscreenCanvas(1, 1)), args);
  }, 'convertToBlob');
}

// ---------------------------------------------------------------------------
// WebGL — fake vendor/renderer + tiny noise on readback.
// ---------------------------------------------------------------------------
for (const C of [globalThis.WebGLRenderingContext, globalThis.WebGL2RenderingContext].filter(Boolean)) {
  const { getParameter, readPixels } = C.prototype;
  C.prototype.getParameter = disguise(function (param) {
    const real = getParameter.call(this, param);
    // UNMASKED_VENDOR_WEBGL / UNMASKED_RENDERER_WEBGL; null until the page enables the extension.
    if (real && param === 0x9245) return identity.gpu.vendor;
    if (real && param === 0x9246) return identity.gpu.renderer;
    return real;
  }, 'getParameter');
  C.prototype.readPixels = disguise(function (...args) {
    readPixels.apply(this, args);
    const [x, y, w, h, format, , pixels, start = 0] = args;
    // Small reads are apps asking "which object is under the mouse"; noise would break them.
    if (format !== 0x1908 || w * h < 256 || !(pixels instanceof Uint8Array || pixels instanceof Uint8ClampedArray)) return;
    const end = Math.min(pixels.length, start + w * h * 4);
    for (let i = start; i < end; i += 4) {
      const at = (i - start) / 4;
      for (let c = 0; c < 3; c++) {
        const n = hashNoise(x + (at % w), y + (at / w | 0), c, identity.noise.webgl);
        pixels[i + c] = Math.max(0, Math.min(255, Math.round(pixels[i + c] + n * 255 * 0.004)));
      }
    }
  }, 'readPixels');
}

// ---------------------------------------------------------------------------
// Fonts — a canvas only ever sees the claimed OS's fonts and web fonts the page loaded
// itself. Any other family is dropped from the list, exactly as if it were not installed.
// (Measuring DOM text still reveals installed fonts: that is layout, out of JavaScript's reach.)
// ---------------------------------------------------------------------------
const claimedFonts = new Set(identity.fonts.map((f) => f.toLowerCase()));
const GENERIC_FONT =
  /^(serif|sans-serif|monospace|cursive|fantasy|system-ui|ui-serif|ui-sans-serif|ui-monospace|ui-rounded|math|emoji|inherit|initial|unset)$/;
const familyName = (f) => f.trim().replace(/^["']|["']$/g, '').toLowerCase();
const splitFamilies = (list) => list.match(/"[^"]*"|'[^']*'|[^,]+/g)?.map((f) => f.trim()).filter(Boolean) ?? [];
const isClaimedFont = (f) => GENERIC_FONT.test(familyName(f)) || claimedFonts.has(familyName(f));
const pageFonts = globalThis.document?.fonts ?? globalThis.fonts; // workers have self.fonts
function webFonts() {
  const names = new Set();
  try {
    pageFonts.forEach((face) => names.add(familyName(face.family)));
  } catch {}
  return names;
}
// A canvas's `font` reads back normalized, with the size always in px: "bold 12px Foo, serif".
function hideFonts(font) {
  const m = /^(.*?[\d.]+px(?:\/\S+)?) (.+)$/.exec(font);
  if (!m) return font;
  const families = splitFamilies(m[2]);
  if (families.every(isClaimedFont)) return font;
  const loaded = webFonts();
  const kept = families.filter((f) => isClaimedFont(f) || loaded.has(familyName(f)));
  return `${m[1]} ${kept.join(', ') || 'serif'}`;
}
for (const { prototype } of contexts2d) {
  const font = Object.getOwnPropertyDescriptor(prototype, 'font');
  Object.defineProperty(prototype, 'font', {
    ...font,
    set: disguise(function (value) {
      font.set.call(this, value);
      const current = font.get.call(this);
      const safe = hideFonts(current);
      if (safe !== current) font.set.call(this, safe);
    }, 'font', 'set'),
  });
}

// fonts.check — answer from the claim, not the host. Web fonts get their real load state.
if (pageFonts?.check) {
  const proto = Object.getPrototypeOf(pageFonts);
  const check = pageFonts.check;
  const patched = disguise(function (font, ...rest) {
    const real = check.call(this, font, ...rest); // also throws on invalid input
    const m = /^(.*?[\d.]+(?:px|pt|pc|in|cm|mm|q|r?em|ex|ch|v[wh]|%)(?:\s*\/\s*\S+)?\s+)(.+)$/i.exec(String(font));
    if (!m) return real;
    const families = splitFamilies(m[2]);
    const loaded = webFonts();
    const own = families.filter((f) => loaded.has(familyName(f)));
    if (own.length) return check.call(this, m[1] + own.join(', '), ...rest);
    return families.some(isClaimedFont);
  }, 'check');
  for (let o = proto; o; o = Object.getPrototypeOf(o)) {
    if (Object.hasOwn(o, 'check')) o.check = patched;
  }
}

// ---------------------------------------------------------------------------
// Everything below only exists in windows.
// ---------------------------------------------------------------------------
if (typeof window === 'undefined') return;

const { toDataURL, toBlob } = HTMLCanvasElement.prototype;
HTMLCanvasElement.prototype.toDataURL = disguise(function (...args) {
  return toDataURL.apply(noisedCopy(this, document.createElement('canvas')), args);
}, 'toDataURL');
HTMLCanvasElement.prototype.toBlob = disguise(function (...args) {
  return toBlob.apply(noisedCopy(this, document.createElement('canvas')), args);
}, 'toBlob');

// navigator.plugins / mimeTypes — exactly what a real Chrome reports.
const pluginData = [
  ['PDF Viewer', 'internal-pdf-viewer'],
  ['Chrome PDF Viewer', 'internal-pdf-viewer'],
  ['Chromium PDF Viewer', 'internal-pdf-viewer'],
  ['Microsoft Edge PDF Viewer', 'internal-pdf-viewer'],
  ['WebKit built-in PDF', 'internal-pdf-viewer'],
];
const mimes = [];
const mimeObjs = {};
const pluginObjs = pluginData.map(([name, filename]) => {
  const plugin = { name, description: 'Portable Document Format viewer', filename, length: 2 };
  ['application/pdf', 'text/pdf'].forEach((type) => {
    if (!mimeObjs[type]) {
      mimeObjs[type] = { type, suffixes: 'pdf', description: 'Portable Document Format', enabledPlugin: null };
      mimes.push(mimeObjs[type]);
    }
  });
  // The same two mimes per plugin, exactly like Chrome's built-in PDF entries.
  plugin[0] = mimeObjs['application/pdf'];
  plugin[1] = mimeObjs['text/pdf'];
  plugin[0].enabledPlugin = plugin;
  plugin[1].enabledPlugin = plugin;
  return plugin;
});
try {
  Object.setPrototypeOf(pluginObjs, Object.getPrototypeOf(navigator.plugins));
  Object.setPrototypeOf(mimes, Object.getPrototypeOf(navigator.mimeTypes));
} catch {}
pluginObjs.item = disguise((i) => pluginObjs[i >>> 0] ?? null, 'item');
pluginObjs.refresh = disguise(() => {}, 'refresh');
mimes.item = disguise((i) => mimes[i >>> 0] ?? null, 'item');
pluginObjs.namedItem = disguise((name) => {
  for (const p of pluginObjs) if (p.name === name) return p;
  return null;
}, 'namedItem');
mimes.namedItem = disguise((type) => mimeObjs[type] || null, 'namedItem');
defineProto(navProto, nav, 'plugins', pluginObjs);
defineProto(navProto, nav, 'mimeTypes', mimes);

// navigator.battery — a sane, stable mid-charge laptop battery.
if (nav.getBattery) {
  // A real EventTarget, so pages can add listeners, that answers instanceof BatteryManager.
  const battery = new EventTarget();
  for (const [prop, value] of Object.entries({
    charging: true, chargingTime: 0, dischargingTime: Infinity, level: 0.87,
    onchargingchange: null, onchargingtimechange: null, ondischargingtimechange: null, onlevelchange: null,
  })) Object.defineProperty(battery, prop, { value, writable: true });
  try {
    if (typeof BatteryManager !== 'undefined') Object.setPrototypeOf(battery, BatteryManager.prototype);
  } catch {}
  const getBattery = disguise(() => Promise.resolve(battery), 'getBattery');
  try { navProto.getBattery = getBattery; } catch {}
  if (nav.getBattery !== getBattery) nav.getBattery = getBattery;
}

// keyboard layout map — standard US layout.
if (nav.keyboard && nav.keyboard.getLayoutMap) {
  const kbProto = Object.getPrototypeOf(nav.keyboard);
  const getLayoutMap = disguise(async () => {
    const map = new Map();
    'abcdefghijklmnopqrstuvwxyz'.split('').forEach((c) => map.set('Key' + c.toUpperCase(), c));
    map.set('Space', ' ');
    map.set('Period', '.'); map.set('Comma', ','); map.set('Minus', '-'); map.set('Equal', '=');
    return map;
  }, 'getLayoutMap');
  try { kbProto.getLayoutMap = getLayoutMap; } catch {}
  if (nav.keyboard.getLayoutMap !== getLayoutMap) nav.keyboard.getLayoutMap = getLayoutMap;
}

// ---------------------------------------------------------------------------
// mediaDevices.enumerateDevices — real hardware counts are a fingerprint.
// Before any permission is granted, Chrome exposes only the device kinds with
// empty labels and ids, so present a stable per-tab inventory in exactly that
// shape instead of the host's real microphones/cameras.
// ---------------------------------------------------------------------------
if (navigator.mediaDevices && navigator.mediaDevices.enumerateDevices) {
  const md = navigator.mediaDevices;
  const mdProto = Object.getPrototypeOf(md);
  const devices = [];
  const counts = {
    audioinput: 1 + (identity.noise.audio & 1),
    audiooutput: 1 + ((identity.noise.audio >> 1) & 1),
    videoinput: 1,
  };
  for (const [kind, n] of Object.entries(counts)) {
    for (let i = 0; i < n; i++) devices.push({ deviceId: '', kind, label: '', groupId: '' });
  }
  const enumerateDevices = disguise(async () => devices.map((d) => ({ ...d })), 'enumerateDevices');
  try { mdProto.enumerateDevices = enumerateDevices; } catch {}
  if (md.enumerateDevices !== enumerateDevices) md.enumerateDevices = enumerateDevices;
}

// ---------------------------------------------------------------------------
// window.chrome — Electron omits it; its absence flags "not really Chrome".
// ---------------------------------------------------------------------------
window.chrome = window.chrome || {};
if (!window.chrome.app) {
  window.chrome.app = {
    isInstalled: false,
    InstallState: { DISABLED: 'disabled', INSTALLED: 'installed', NOT_INSTALLED: 'not_installed' },
    RunningState: { CANNOT_RUN: 'cannot_run', READY_TO_RUN: 'ready_to_run', RUNNING: 'running' },
    getDetails() { return null; }, getIsInstalled() { return false; },
  };
}

// ---------------------------------------------------------------------------
// Permissions. Electron reports everything as already granted, which no real Chrome does.
// Say "not asked yet" instead; actually using one still goes through main's dialog.
// ---------------------------------------------------------------------------
const UNASKED = new Set(['geolocation', 'notifications', 'camera', 'microphone', 'clipboard-read', 'midi', 'persistent-storage', 'idle-detection', 'local-fonts', 'window-management']);
if (window.Notification) define(Notification, 'permission', 'default');
if (navigator.permissions && navigator.permissions.query) {
  const perms = navigator.permissions;
  const permProto = Object.getPrototypeOf(perms);
  const origQuery = perms.query.bind(perms);
  const query = disguise((desc) =>
    origQuery(desc).then((status) => {
      if (UNASKED.has(desc?.name)) Object.defineProperty(status, 'state', { value: 'prompt' });
      return status;
    }).catch(() => ({
      state: 'denied', onchange: null,
      addEventListener() {}, removeEventListener() {}, dispatchEvent() { return false; },
    })), 'query');
  try { permProto.query = query; } catch {}
  if (perms.query !== query) perms.query = query;
}

// ---------------------------------------------------------------------------
// screen / devicePixelRatio / window geometry
// ---------------------------------------------------------------------------
const realDpr = window.devicePixelRatio;
const screenProto = Object.getPrototypeOf(screen);
defineProto(screenProto, screen, 'width', identity.screen.w);
defineProto(screenProto, screen, 'height', identity.screen.h);
defineProto(screenProto, screen, 'availWidth', identity.screen.w);
defineProto(screenProto, screen, 'availHeight', identity.screen.h - 40);
defineProto(screenProto, screen, 'colorDepth', 24);
defineProto(screenProto, screen, 'pixelDepth', 24);
const winProto = Object.getPrototypeOf(window);
// devicePixelRatio is an own property of window in Chromium (unlike most
// window attributes), so patch wherever its descriptor actually lives — a
// getter on the prototype alone would be shadowed by the real own property.
define(Object.getOwnPropertyDescriptor(window, 'devicePixelRatio') ? window : winProto, 'devicePixelRatio', identity.screen.dpr);

// Window geometry vs the claimed screen: clamp position and outer size so a
// window maximized on a real monitor bigger than the claimed screen cannot
// overflow it (outerWidth > screen.availWidth is impossible on real hardware).
const clampTo = (v, max) => Math.max(0, Math.min(v, Math.max(0, max)));
const patchWindowRead = (prop, max) => {
  const target = Object.getOwnPropertyDescriptor(window, prop) ? window : winProto;
  const desc = Object.getOwnPropertyDescriptor(target, prop);
  if (desc && desc.get) {
    const origGet = desc.get;
    defineGetter(target, prop, function () {
      return Math.round(clampTo(origGet.call(window), max));
    });
  }
};
patchWindowRead('screenX', identity.screen.w);
patchWindowRead('screenY', identity.screen.h - 40);
patchWindowRead('outerWidth', identity.screen.w);
patchWindowRead('outerHeight', identity.screen.h - 40);
// screenLeft/screenTop are aliases of the (now patched) screenX/screenY.
for (const [alias, read] of [['screenLeft', () => window.screenX], ['screenTop', () => window.screenY]]) {
  if (alias in window) {
    const target = Object.getOwnPropertyDescriptor(window, alias) ? window : winProto;
    defineGetter(target, alias, read);
  }
}

// matchMedia resolution queries must agree with the claimed dpr: a page asking
// "(min-resolution: 2dppx)" on a claimed-Retina tab has to hear "yes" even
// though the real display is 1x. Rewrite dppx/dpi/device-pixel-ratio values by
// real/claimed before evaluating, and only patch when they actually differ.
if (identity.screen.dpr !== realDpr) {
  const scale = realDpr / identity.screen.dpr;
  const origMatchMedia = window.matchMedia;
  window.matchMedia = disguise(function (query) {
    let q = String(query);
    if (/resolution|device-pixel-ratio/i.test(q)) {
      q = q
        .replace(/(\d+(?:\.\d+)?)(\s*)(dppx)/gi, (_, n, sp) => parseFloat(n) * scale + sp + 'dppx')
        .replace(/(\d+(?:\.\d+)?)(\s*)(dpi)/gi, (_, n, sp) => parseFloat(n) * scale + sp + 'dpi')
        .replace(/((?:-webkit-)?(?:min-|max-)?device-pixel-ratio\s*:\s*)(\d+(?:\.\d+)?)/gi, (_, p, n) => p + parseFloat(n) * scale);
    }
    return origMatchMedia(q);
  }, 'matchMedia');
}

// ---------------------------------------------------------------------------
// WebRTC — when the tab has its own proxy, present the proxy's exit IP
// (identity.webrtcIp, fetched by main through the proxied session) as the
// public srflx candidate, so WebRTC agrees with the tab's HTTP IP. Chromium
// never routes STUN/UDP through a proxy, so the real gathering (already kept
// off UDP by protect.js) is swallowed and the page instead receives a small,
// deterministic, plausible candidate set.
// ---------------------------------------------------------------------------
(() => {
  const RealPC = window.RTCPeerConnection;
  const ip = identity.webrtcIp;
  if (!RealPC || !ip) return; // no proxy (or exit IP unknown): WebRTC stays hidden

  const r = identity.noise.webgl >>> 0;
  const hex4 = (n) => ((r >>> n) & 0xffff).toString(16).padStart(4, '0');
  const mdns = hex4(0) + hex4(8) + hex4(16) + hex4(24) + '.local';
  const portUdp = 1024 + (r % 64512);
  const portTcp = 1024 + ((r >>> 8) % 64512);
  const portSrflx = 1024 + ((r >>> 16) % 64512);
  const foundation = 1 + (r % 8);
  const raddr = ip.includes(':') ? '::' : '0.0.0.0';
  const FAKE_CANDIDATES = [
    `candidate:${foundation} 1 udp 2113667327 ${mdns} ${portUdp} typ host generation 0`,
    `candidate:${foundation + 1} 2 tcp 1677729535 ${mdns} ${portTcp} typ host tcptype passive generation 0`,
    `candidate:${foundation + 2} 1 udp 1694498815 ${ip} ${portSrflx} typ srflx raddr ${raddr} rport 0 generation 0`,
  ];

  // Add the fake candidate lines to a gathered SDP so pages that parse
  // pc.localDescription instead of the events see the same story.
  const injectIntoSdp = (sdp) => {
    if (typeof sdp !== 'string' || sdp.includes(ip)) return sdp;
    const block = FAKE_CANDIDATES.map((c) => 'a=' + c).join('\r\n');
    if (sdp.includes('a=end-of-candidates')) return sdp.replace(/a=end-of-candidates/g, block + '\r\na=end-of-candidates');
    return sdp.endsWith('\r\n') || sdp.endsWith('\n') ? sdp + block + '\r\n' : sdp + '\r\n' + block + '\r\n';
  };

  const makeIceEvent = (candidate) => {
    const ev = new Event('icecandidate');
    Object.defineProperty(ev, 'candidate', { get: () => candidate });
    return ev;
  };

  function PatchedRTCPeerConnection(...args) {
    const pc = new RealPC(...args);
    let delivered = false;
    let dispatching = false; // our own synthetic events flow through untouched
    const deliverFakes = () => {
      if (delivered) return;
      delivered = true;
      dispatching = true;
      try {
        for (const line of FAKE_CANDIDATES) {
          try {
            pc.dispatchEvent(makeIceEvent(new RTCIceCandidate({ candidate: line, sdpMid: '0', sdpMLineIndex: 0 })));
          } catch {}
        }
      } finally {
        dispatching = false;
      }
    };
    // Registered in the constructor, so it always runs BEFORE handlers the
    // page registers: real candidates are swallowed, our fakes go out first,
    // and the end-of-gathering (null) event keeps its normal timing.
    pc.addEventListener('icecandidate', (e) => {
      if (dispatching) return; // synthetic — let the page's handlers have it
      const c = e.candidate;
      if (!c) {
        deliverFakes();
        return;
      }
      e.stopImmediatePropagation();
      deliverFakes();
      // Relay (TURN) candidates are functional and reveal nothing about this
      // machine — pass them through after the fakes.
      if (/ typ relay/.test(c.candidate || '')) {
        dispatching = true;
        try {
          pc.dispatchEvent(makeIceEvent(c));
        } finally {
          dispatching = false;
        }
      }
    });
    // Descriptions: the SDP gets the fake candidates injected. The original
    // string is read BEFORE the getter is replaced, or the getter would call
    // itself forever.
    for (const prop of ['localDescription', 'currentDescription']) {
      const desc = Object.getOwnPropertyDescriptor(RealPC.prototype, prop);
      if (desc && desc.get) {
        Object.defineProperty(pc, prop, {
          get() {
            const d = desc.get.call(pc);
            if (d) {
              try {
                const origSdp = d.sdp;
                Object.defineProperty(d, 'sdp', { get: () => injectIntoSdp(origSdp) });
              } catch {}
            }
            return d;
          },
          configurable: true,
        });
      }
    }
    // getStats: any srflx local candidate reports the claimed IP.
    const origGetStats = pc.getStats.bind(pc);
    pc.getStats = disguise(async function (...args) {
      const report = await origGetStats(...args);
      try {
        const out = new Map();
        report.forEach((v) => {
          if (v && v.type === 'local-candidate' && v.candidateType === 'srflx') {
            const copy = Object.assign(Object.create(Object.getPrototypeOf(v)), v);
            if (copy.address) copy.address = ip;
            if (copy.ip) copy.ip = ip;
            v = copy;
          }
          out.set(v && v.id, v);
        });
        return out;
      } catch {
        return report;
      }
    }, 'getStats');
    return pc;
  }
  Object.setPrototypeOf(PatchedRTCPeerConnection, RealPC);
  PatchedRTCPeerConnection.prototype = RealPC.prototype;
  window.RTCPeerConnection = disguise(PatchedRTCPeerConnection, 'RTCPeerConnection');
  if (window.webkitRTCPeerConnection) window.webkitRTCPeerConnection = PatchedRTCPeerConnection;
})();

// ---------------------------------------------------------------------------
// Audio — samples read back are perturbed by a seeded constant. The same channel
// always returns the same Float32Array, so keying the WeakSet on that array noises
// each channel exactly once, and the noise itself is keyed by the channel index.
// ---------------------------------------------------------------------------
if (typeof AudioBuffer !== 'undefined') {
  const { getChannelData, copyFromChannel } = AudioBuffer.prototype;
  const noisedArrays = new WeakSet();
  const noised = (buffer, channel) => {
    const data = getChannelData.call(buffer, channel);
    if (!noisedArrays.has(data)) {
      noisedArrays.add(data);
      for (let i = 0; i < data.length; i++) {
        data[i] += hashNoise(i, channel, 0, identity.noise.audio) * 1e-7 * (data[i] + 1e-7);
      }
    }
    return data;
  };
  AudioBuffer.prototype.getChannelData = disguise(function (channel) {
    return noised(this, channel);
  }, 'getChannelData');
  AudioBuffer.prototype.copyFromChannel = disguise(function (target, channel, ...rest) {
    noised(this, channel);
    return copyFromChannel.call(this, target, channel, ...rest);
  }, 'copyFromChannel');
}
