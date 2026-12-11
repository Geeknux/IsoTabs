// What does a website really see? Runs the REAL app (nothing stubbed) on a throwaway
// profile, opens a local page in a tab and compares what the page can read with the
// identity that tab claims. Run with `npm test`; it opens app windows for a few seconds.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const dgram = require('node:dgram');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { identityFromSeed } = require('../src/identity');

const ROOT = path.join(__dirname, '..');
const VERBOSE = process.argv.includes('-v');

// ---------- code that runs inside the page (also in frames and workers) ----------

async function collect() {
  const r = {};
  const n = navigator;
  r.ua = n.userAgent;
  r.appVersion = n.appVersion;
  r.platform = n.platform;
  r.languages = [...n.languages];
  r.cores = n.hardwareConcurrency;
  r.memory = n.deviceMemory;
  r.uad = n.userAgentData
    ? await n.userAgentData.getHighEntropyValues(['architecture', 'bitness', 'platformVersion', 'fullVersionList'])
    : null;
  r.timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  r.locale = Intl.DateTimeFormat().resolvedOptions().locale;
  r.explicitTimezone = new Intl.DateTimeFormat('en', { timeZone: 'Asia/Tokyo' }).resolvedOptions().timeZone;
  r.offset = new Date().getTimezoneOffset();
  r.dateString = new Date().toString();
  r.noon = new Date(2026, 0, 15, 12).getTime();
  r.now = Date.now();
  r.dateIntact = new Date().constructor === Date && new (class extends Date { x() { return 1; } })().x() === 1;
  try {
    const gl = new OffscreenCanvas(8, 8).getContext('webgl');
    gl.getExtension('WEBGL_debug_renderer_info');
    r.gpu = gl.getParameter(0x9246);
  } catch (e) {
    r.gpu = 'error: ' + e.message;
  }
  // Classic font probe: a font counts as installed when it changes the width of its fallback.
  const ctx = new OffscreenCanvas(8, 8).getContext('2d');
  const width = (font) => ((ctx.font = '72px ' + font), ctx.measureText('mmmmmmmmmmlli').width);
  r.fonts = PROBE_FONTS.filter((f) => width(`"${f}", monospace`) !== width('monospace') || width(`"${f}", serif`) !== width('serif'));
  return r;
}

async function collectWindow() {
  const r = await collect();
  r.screen = [screen.width, screen.height, devicePixelRatio];
  r.chromeApp = !!(window.chrome && chrome.app);
  r.webdriver = navigator.webdriver;
  r.plugins = navigator.plugins.length;
  r.pluginItem = navigator.plugins.item(0).name;
  r.native = [
    navigator.getBattery, document.fonts.check, HTMLCanvasElement.prototype.toDataURL,
    CanvasRenderingContext2D.prototype.getImageData, WebGLRenderingContext.prototype.getParameter,
    Object.getOwnPropertyDescriptor(Navigator.prototype, 'platform').get, Function.prototype.toString, RTCPeerConnection, Date,
  ].every((f) => /^function [^{]*\{ \[native code\] \}$/.test(Function.prototype.toString.call(f)));
  r.ownProps = Object.getOwnPropertyNames(navigator);

  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const ctx = c.getContext('2d');
  const blank = [...ctx.getImageData(0, 0, 64, 64).data].every((v) => v === 0);
  ctx.fillStyle = '#8040c0';
  ctx.fillRect(4, 4, 40, 40);
  const whole = ctx.getImageData(0, 0, 64, 64).data;
  const part = ctx.getImageData(10, 10, 4, 4).data;
  const at = (x, y) => [...whole.slice((y * 64 + x) * 4, (y * 64 + x) * 4 + 4)].join();
  r.canvas = {
    blank,
    stable: c.toDataURL() === c.toDataURL(),
    noised: [...whole].some((v, i) => v !== 0 && ![0x80, 0x40, 0xc0, 255].includes(v) && i % 4 !== 3),
    partMatches: [...part.slice(0, 4)].join() === at(10, 10),
  };
  // Asking for a data URL must not lock the canvas to a 2d context.
  const lazy = document.createElement('canvas');
  lazy.toDataURL();
  r.canvas.webglAfterDataUrl = !!lazy.getContext('webgl');

  // A web font the page itself loads must keep working on canvas.
  const face = new FontFace('Probe Web Font', 'local("Courier New"), local("Liberation Mono"), local("DejaVu Sans Mono")');
  try {
    document.fonts.add(await face.load());
    ctx.font = '72px "Probe Web Font", serif';
    const a = ctx.measureText('mmmmlli').width;
    ctx.font = '72px serif';
    r.webFontWorks = a !== ctx.measureText('mmmmlli').width;
  } catch {
    r.webFontWorks = null; // none of the base fonts exist on this machine
  }
  // Lists every installed font if the permission is ever granted.
  r.localFonts = await Promise.race([
    window.queryLocalFonts ? queryLocalFonts().then((f) => f.length, () => 0) : 0,
    new Promise((r) => setTimeout(r, 1500, 0)),
  ]);
  r.history = history.length;
  r.permissions = [Notification.permission];
  for (const name of ['geolocation', 'camera', 'notifications']) r.permissions.push((await navigator.permissions.query({ name })).state);
  r.fontCheck = Object.fromEntries(PROBE_FONTS.map((f) => [f, document.fonts.check(`12px "${f}"`)]));
  try {
    const b = await navigator.getBattery();
    b.addEventListener('levelchange', () => {});
    r.battery = b.level;
  } catch (e) {
    r.battery = 'error: ' + e.message;
  }
  return r;
}

async function webrtc(stun) {
  const pc = new RTCPeerConnection({ iceServers: [{ urls: stun }] });
  const seen = [];
  pc.onicecandidate = (e) => e.candidate && seen.push(e.candidate.candidate);
  pc.createDataChannel('x');
  await pc.setLocalDescription(await pc.createOffer());
  await new Promise((r) => setTimeout(r, 4000));
  const stats = [];
  (await pc.getStats()).forEach((s) => s.type === 'local-candidate' && stats.push(JSON.stringify(s)));
  return { seen, sdp: pc.localDescription.sdp, stats };
}

// Never present on a real machine / in no OS profile / usually present on the test machine.
const PROBE_FONTS = ['Zz Not A Font', 'B Nazanin', 'Vazirmatn', 'Bahnschrift', 'Sitka Text', 'HoloLens MDL2 Assets', 'Noto Sans Mono', 'Ubuntu Sans Mono'];

const lib = `const PROBE_FONTS=${JSON.stringify(PROBE_FONTS)};${collect};${collectWindow};${webrtc};
const post=(name,data)=>fetch('/report/'+name,{method:'POST',body:JSON.stringify(data)});
const attempt=async(name,fn)=>{try{await post(name,await fn())}catch(e){await post(name,{error:String(e&&e.stack||e)})}};`;
const html = (body) => `<!doctype html><meta charset="utf-8"><body><script>${lib}${body}</script>`;
const startWorker = (name) => `{const w=new Worker('/worker.js');w.onmessage=e=>post('${name}',e.data);w.onerror=e=>post('${name}',{error:e.message});}`;

// ---------- one run of the app ----------

async function run({ seed, proxied = false }) {
  const reports = {};
  const headers = {};
  let resolve;
  const done = new Promise((r) => (resolve = r));
  const expected = proxied
    ? ['top', 'rtc']
    : ['top', 'frame', 'blank', 'srcdoc', 'cross', 'worker', 'crossworker', 'nested', 'popup', 'rtc', 'popuprtc'];

  // A STUN server on this machine's own address: any packet here means WebRTC sends UDP
  // straight from the machine, i.e. a real STUN server would learn the real IP.
  let stunPackets = 0;
  const stun = dgram.createSocket('udp4');
  stun.on('message', () => stunPackets++);
  await new Promise((r) => stun.bind(0, '0.0.0.0', r));
  const addresses = Object.values(os.networkInterfaces()).flat().filter((a) => !a.internal);
  const lan = addresses.find((a) => a.family === 'IPv4');
  const stunUrl = JSON.stringify(`stun:${lan ? lan.address : '127.0.0.1'}:${stun.address().port}`);

  let proxiedRequests = 0;
  const server = http.createServer((req, res) => {
    const viaProxy = /^http:\/\//.test(req.url);
    if (viaProxy) proxiedRequests++;
    const url = new URL(req.url, 'http://127.0.0.1');
    const local = `http://localhost:${server.address().port}`;
    if (req.method === 'POST') {
      let body = '';
      req.on('data', (d) => (body += d)).on('end', () => {
        res.end();
        const name = url.pathname.split('/').pop();
        reports[name] = { ...JSON.parse(body), receivedAt: Date.now() };
        if (expected.every((e) => reports[e])) resolve();
      });
      return;
    }
    headers[url.pathname] = req.headers;
    res.setHeader('Accept-CH', 'Sec-CH-UA-Platform-Version, Sec-CH-UA-Arch, Sec-CH-UA-Bitness, Sec-CH-UA-Full-Version-List, Sec-CH-UA-Full-Version, Sec-CH-UA-Model, Device-Memory, Sec-CH-Device-Memory, Sec-CH-DPR');
    res.setHeader('Content-Type', url.pathname.endsWith('.js') ? 'text/javascript' : 'text/html');
    const pages = {
      '/': proxied
        ? html(`attempt('top',collect);attempt('rtc',()=>webrtc(${stunUrl}));`)
        : html(`attempt('top',collectWindow);attempt('rtc',()=>webrtc(${stunUrl}));
          const add=(a)=>document.body.appendChild(Object.assign(document.createElement('iframe'),a));
          add({src:'/frame'});add({src:'${local}/cross'});add({srcdoc:${JSON.stringify(html("collectWindow().catch(e=>({error:String(e.stack)})).then(d=>parent.postMessage({srcdoc:d},'*'))")).replace(/<\//g, '<\\/')}});
          addEventListener('message',e=>e.data.srcdoc&&post('srcdoc',e.data.srcdoc));
          {const w=add({}).contentWindow;post('blank',{platform:w.navigator.platform,cores:w.navigator.hardwareConcurrency,memory:w.navigator.deviceMemory,
            timezone:w.Intl.DateTimeFormat().resolvedOptions().timeZone,ua:w.navigator.userAgent,appVersion:w.navigator.appVersion,languages:[...w.navigator.languages],
            gpu:(()=>{const g=w.document.createElement('canvas').getContext('webgl');g.getExtension('WEBGL_debug_renderer_info');return g.getParameter(0x9246)})()});}
          ${startWorker('worker')}
          fetch('/hints');setTimeout(()=>window.open('${local}/popup','p','width=500,height=400'),500);`),
      '/frame': html(`attempt('frame',collectWindow);`),
      '/cross': html(`attempt('cross',collectWindow);${startWorker('crossworker')}{const w=new Worker('/outer.js');w.onmessage=e=>post('nested',e.data);}`),
      '/popup': html(`attempt('popup',collectWindow);attempt('popuprtc',()=>webrtc(${stunUrl}));`),
      '/worker.js': `const PROBE_FONTS=${JSON.stringify(PROBE_FONTS)};${collect};collect().then(d=>postMessage(d),e=>postMessage({error:String(e)}));`,
      '/outer.js': `const w=new Worker('/worker.js');w.onmessage=e=>postMessage(e.data);`,
    };
    res.statusCode = url.pathname in pages || url.pathname === '/hints' ? 200 : 404;
    res.end(pages[url.pathname] || '');
  });
  server.on('connect', (_req, socket) => socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));

  const port = server.address().port;
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'isotabs-test-'));
  fs.writeFileSync(
    path.join(profile, 'tabs.json'),
    JSON.stringify({
      activeId: 'probe',
      tabs: [{
        id: 'probe', name: 'probe', color: '#8ab4f8', seed,
        url: proxied ? 'http://probe.test/' : `http://127.0.0.1:${port}/`,
        proxy: proxied ? `http://127.0.0.1:${port}` : '',
      }],
    }),
  );
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = spawn(require('electron'), [ROOT, `--user-data-dir=${profile}`], { env });
  let log = '';
  app.stdout.on('data', (d) => (log += d));
  app.stderr.on('data', (d) => (log += d));
  const exited = new Promise((r) => app.on('exit', r));
  const timer = setTimeout(resolve, 45000);
  await done;
  clearTimeout(timer);
  app.kill();
  await Promise.race([exited, new Promise((r) => setTimeout(r, 5000))]);
  stun.close();
  server.closeAllConnections();
  server.close();
  await new Promise((r) => setTimeout(r, 800)); // let Chromium's child processes release the profile
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  return { reports, headers, stunPackets, proxiedRequests, addresses: addresses.map((a) => a.address), expected, log };
}

// ---------- checks ----------

let failures = 0;
function check(name, fn) {
  try {
    fn();
    console.log(`  ok    ${name}`);
  } catch (e) {
    failures++;
    console.log(`  FAIL  ${name}\n          ${String(e.message).split('\n').join('\n          ')}`);
  }
}

function checkWebrtc(result) {
  for (const name of ['rtc', 'popuprtc']) {
    const rtc = result.reports[name];
    if (!rtc) continue;
    check(`${name}: no real address in WebRTC`, () => {
      const text = [...(rtc.seen || []), rtc.sdp, ...(rtc.stats || [])].join('\n');
      const leaked = result.addresses.filter((a) => text.includes(a));
      assert.equal(rtc.error, undefined);
      assert.equal(leaked.length, 0, `${leaked.length} real address(es) exposed`); // never print them
    });
  }
  check('WebRTC sends no UDP past the proxy', () => assert.equal(result.stunPackets, 0));
}

function offsetOf(timeZone, date) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }).formatToParts(date).map((p) => [p.type, p.value]));
  const local = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  return Math.round((Math.floor(date / 1000) * 1000 - local) / 60000);
}

function checkIdentity(result, id) {
  for (const name of result.expected.filter((n) => !/rtc/.test(n))) {
    const r = result.reports[name];
    if (!r) {
      check(`${name}: reported`, () => assert.fail('no report arrived'));
      continue;
    }
    if (VERBOSE) console.log(name, r);
    check(`${name}: identity`, () => {
      assert.equal(r.error, undefined);
      const seen = { ua: r.ua, appVersion: r.appVersion, platform: r.platform, languages: r.languages, cores: r.cores, memory: r.memory, timezone: r.timezone, gpu: r.gpu };
      assert.deepEqual(seen, { ua: id.ua, appVersion: id.ua.replace('Mozilla/', ''), platform: id.platform, languages: id.languages, cores: id.hardwareConcurrency, memory: id.deviceMemory, timezone: id.timezone, gpu: id.gpu.renderer });
    });
    if (name === 'blank') continue;
    check(`${name}: client hints`, () => {
      assert.deepEqual(r.uad, {
        architecture: id.architecture, bitness: id.bitness, platformVersion: id.platformVersion,
        fullVersionList: id.fullVersionList, brands: id.brands, mobile: false, platform: id.uadPlatform,
      });
    });
    check(`${name}: clock and time zone`, () => {
      assert.ok(Math.abs(r.now - r.receivedAt) < 15000, `clock is off by ${Math.round((r.now - r.receivedAt) / 60000)} min`);
      assert.equal(r.offset, offsetOf(id.timezone, new Date()) || 0);
      assert.equal(r.noon, Date.UTC(2026, 0, 15, 12) + offsetOf(id.timezone, new Date(Date.UTC(2026, 0, 15, 12))) * 60000);
      assert.equal(r.explicitTimezone, 'Asia/Tokyo');
      assert.equal(r.locale, id.locale);
      assert.ok(r.dateIntact, 'Date is broken for subclasses or constructor checks');
      const gmt = -offsetOf(id.timezone, new Date());
      const label = `GMT${gmt < 0 ? '-' : '+'}${String(Math.floor(Math.abs(gmt) / 60)).padStart(2, '0')}${String(Math.abs(gmt) % 60).padStart(2, '0')}`;
      assert.ok(r.dateString.includes(label), `${r.dateString} does not say ${label}`);
    });
    check(`${name}: canvas shows no extra fonts`, () => {
      const allowed = new Set(id.fonts);
      assert.deepEqual(r.fonts.filter((f) => !allowed.has(f)), []);
    });
    if (!r.screen) continue;
    check(`${name}: window`, () => {
      assert.deepEqual(r.screen, [id.screen.w, id.screen.h, id.screen.dpr]);
      assert.deepEqual([r.chromeApp, r.webdriver, r.plugins, r.pluginItem], [true, false, 5, 'PDF Viewer']);
      assert.ok(r.native, 'a patched function shows its source');
      assert.deepEqual(r.ownProps, []);
      assert.deepEqual(r.canvas, { blank: true, stable: true, noised: true, partMatches: true, webglAfterDataUrl: true });
      assert.notEqual(r.webFontWorks, false, 'web fonts do not work on canvas');
      assert.equal(r.battery, 0.87);
      assert.equal(r.localFonts, 0, 'installed fonts can be listed');
      assert.deepEqual(r.permissions, ['default', 'prompt', 'prompt', 'prompt']);
      if (name === 'top') assert.equal(r.history, 1, 'the tab starts with extra history');
      for (const [font, yes] of Object.entries(r.fontCheck)) assert.equal(yes, id.fonts.includes(font), `fonts.check says ${yes} for ${font}`);
    });
  }
  for (const request of ['/', '/frame', '/cross', '/worker.js', '/outer.js', '/popup', '/hints']) check(`request headers of ${request}`, () => {
    const h = result.headers[request];
    assert.ok(h, 'no request');
    const quoted = (list) => list.map((b) => `"${b.brand}";v="${b.version}"`).join(', ');
    const want = {
      'user-agent': id.ua,
      'sec-ch-ua': quoted(id.brands),
      'sec-ch-ua-mobile': '?0',
      'sec-ch-ua-platform': id.chPlatform,
      'sec-ch-ua-platform-version': `"${id.platformVersion}"`,
      'sec-ch-ua-arch': `"${id.architecture}"`,
      'sec-ch-ua-bitness': `"${id.bitness}"`,
      'sec-ch-ua-full-version-list': quoted(id.fullVersionList),
      'sec-ch-ua-full-version': `"${id.chrome}"`,
      'device-memory': String(id.deviceMemory),
      'sec-ch-device-memory': String(id.deviceMemory),
      'sec-ch-dpr': String(id.screen.dpr),
    };
    // High-entropy hints are only sent once a site asked for them; whatever is sent must match.
    const always = ['user-agent', 'sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform'];
    for (const [k, v] of Object.entries(want)) if (always.includes(k) || h[k] !== undefined) assert.equal(h[k], v, `${k}: ${h[k]}`);
    assert.ok(h['accept-language'].startsWith(id.languages[0]), h['accept-language']);
  });
}

(async () => {
  for (const want of ['windows', 'macos', 'linux']) {
    let seed = 1;
    // A different zone than this machine's, so a leak of the real one cannot pass unnoticed.
    const here = Intl.DateTimeFormat().resolvedOptions().timeZone;
    while (identityFromSeed(seed).os !== want || identityFromSeed(seed).timezone === here) seed++;
    console.log(`\n${want} identity (seed ${seed})`);
    const result = await run({ seed });
    checkIdentity(result, identityFromSeed(seed));
    checkWebrtc(result);
    if (VERBOSE && result.log.trim()) console.log(result.log.trim());
  }
  console.log('\nproxied tab');
  const result = await run({ seed: 2, proxied: true });
  check('page loads through the proxy', () => {
    assert.ok(result.reports.top, 'no report arrived');
    assert.ok(result.proxiedRequests > 0);
  });
  check('no client hints over plain http', () => assert.equal(result.headers['/']?.['sec-ch-ua'], undefined));
  checkWebrtc(result);
  console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
  process.exit(failures ? 1 : 0);
})();
