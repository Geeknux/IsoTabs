// The parts of a tab's fake identity that page-level JavaScript cannot fake, applied to
// every WebContents of a tab (the tab itself and its popups):
//  - WebRTC must not send UDP around the proxy, which would reveal the real IP
//  - time zone and locale are overridden inside Chromium, so Date, Intl and workers all
//    agree and the clock itself stays correct
//  - workers and empty iframes run no preload, so spoof.js is injected into them
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const SPOOF_SOURCE = fs.readFileSync(path.join(__dirname, 'spoof.js'), 'utf8');

// Lets spoof.js recognize a window it has already patched, without pages being able to.
const token = crypto.randomUUID();

/**
 * Call this as soon as the WebContents exists. The commands only get answered once a page
 * starts loading, but they queue up ahead of it, so there is nothing to wait for.
 */
function protect(wc, identity) {
  wc.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');

  const dbg = wc.debugger;
  // Failures are expected here: targets vanish mid-command, and frames sharing a process
  // find the time zone already overridden.
  const send = async (method, params, sessionId) => {
    try {
      await dbg.sendCommand(method, params, sessionId);
    } catch {}
  };

  const config = JSON.stringify({ ...identity, token });
  const spoof = `(() => { const require = () => ({ ipcRenderer: { sendSync: () => (${config}) } });\n${SPOOF_SOURCE}\n})()`;

  const emulate = (sessionId) =>
    Promise.all([
      send('Emulation.setTimezoneOverride', { timezoneId: identity.timezone }, sessionId),
      // ICU wants de_DE, not de-DE.
      send('Emulation.setLocaleOverride', { locale: identity.locale.replace('-', '_') }, sessionId),
      // New workers and cross-site frames start paused until prepared below.
      send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, sessionId),
    ]);

  const injectIntoFrames = (sessionId) =>
    Promise.all([
      send('Page.enable', {}, sessionId),
      send('Page.addScriptToEvaluateOnNewDocument', { source: spoof }, sessionId),
    ]);

  dbg.on('message', async (_e, method, params) => {
    if (method !== 'Target.attachedToTarget') return;
    const { sessionId, targetInfo } = params;
    // Whatever happens, the target must be resumed or it hangs forever.
    const prepared = /worker/.test(targetInfo.type)
      ? Promise.all([emulate(sessionId), send('Runtime.evaluate', { expression: spoof, silent: true }, sessionId)])
      : Promise.all([emulate(sessionId), injectIntoFrames(sessionId)]);
    await Promise.race([prepared, new Promise((r) => setTimeout(r, 3000))]);
    send('Runtime.runIfWaitingForDebugger', {}, sessionId);
  });

  dbg.attach('1.3');
  emulate();
  injectIntoFrames();
}

module.exports = { protect, token };
