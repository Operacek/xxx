// Relay between page-bridge.js (registered in the manifest as a MAIN-world
// content script, so the WebSocket hook is installed synchronously before any
// page script runs) and the background service worker.
// Like the bridge, it loads on every botc.app page so it's already there when
// the app routes into /play without a page load.
//
// It also hosts the in-page companion overlay used in "local" UI mode: a
// draggable, resizable panel docked over the botc.app window, so there's no
// separate tab to switch to. Everything here is personal to this browser and
// touches no game state.

const safePost = (msg) => {
  try { chrome.runtime.sendMessage(msg); } catch { /* extension reloaded, ignore */ }
};

// Listen for messages from page-bridge.js and relay to background
window.addEventListener('message', (event) => {
  if (event.source !== window || event.data?.source !== 'botc-bridge') return;
  safePost({ type: 'BOTC_UPDATE', payload: event.data.payload });
});

// Messages the injector consumes itself — they must not be relayed to the page.
const OVERLAY_MSGS = new Set(['OVERLAY_TOGGLE', 'OVERLAY_SHOW', 'OVERLAY_HIDE', 'UI_MODE_CHANGED']);

// Listen for background requests. Overlay control is handled here; everything
// else is relayed verbatim to page-bridge.js, which dispatches on `type`.
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (typeof message?.type !== 'string') return;
  if (OVERLAY_MSGS.has(message.type)) {
    handleOverlayMessage(message);
    sendResponse({ ok: true });
    return;
  }
  window.postMessage({ source: 'botc-bridge-cmd', ...message }, '*');
  sendResponse({ ok: true });
});

// ── In-page companion overlay ───────────────────────────────────────────────
(() => {
  const GEOM_KEY = 'overlayGeom';
  const OPEN_KEY = 'overlayOpen';
  const FRAME_URL = chrome.runtime.getURL('companion/index.html?embed=1');
  let host = null;      // shadow host element
  let root = null;      // shadow root
  let panel = null;     // the floating panel
  let fab = null;       // launcher button when the panel is hidden
  let built = false;

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  async function getGeom() {
    try {
      const d = await chrome.storage.local.get(GEOM_KEY);
      return d[GEOM_KEY] || null;
    } catch { return null; }
  }
  const saveGeom = (g) => { try { chrome.storage.local.set({ [GEOM_KEY]: g }); } catch { /* ignore */ } };
  const saveOpen = (v) => { try { chrome.storage.local.set({ [OPEN_KEY]: v }); } catch { /* ignore */ } };
  async function getOpen() {
    try { const d = await chrome.storage.local.get(OPEN_KEY); return d[OPEN_KEY] !== false; } catch { return true; }
  }

  function build() {
    if (built) return;
    built = true;
    host = document.createElement('div');
    host.id = 'botc-overlay-host';
    host.style.cssText = 'all:initial;position:fixed;z-index:2147483646;';
    root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `
      <style>
        :host { all: initial; }
        * { box-sizing: border-box; font-family: 'Inter', system-ui, -apple-system, 'Segoe UI', sans-serif; }
        .panel {
          position: fixed; display: flex; flex-direction: column;
          background: #151518; color: #ececef; border: 1px solid #2a2a30;
          border-radius: 14px; overflow: hidden;
          box-shadow: 0 24px 60px -18px rgba(0,0,0,0.75), 0 0 0 1px rgba(255,255,255,0.03);
          min-width: 320px; min-height: 220px;
        }
        .bar {
          display: flex; align-items: center; gap: 8px; height: 34px; padding: 0 8px 0 12px;
          background: #1b1b1f; border-bottom: 1px solid #26262b; cursor: grab; user-select: none; flex: 0 0 auto;
        }
        .bar.drag { cursor: grabbing; }
        .bar .title { font-size: 12px; font-weight: 600; letter-spacing: .02em; color: #e9b44c; flex: 1; }
        .bar .grip { color: #6b6b73; font-size: 13px; letter-spacing: 2px; }
        .bar button {
          all: unset; cursor: pointer; width: 24px; height: 24px; border-radius: 7px;
          display: grid; place-items: center; color: #b6b6bd;
        }
        .bar button:hover { background: #2a2a30; color: #fff; }
        iframe { flex: 1; width: 100%; border: 0; background: #0c0c0e; display: block; }
        .collapsed iframe { display: none; }
        .collapsed { min-height: 0; height: auto !important; resize: none; }
        .rsz {
          position: absolute; width: 16px; height: 16px; right: 2px; bottom: 2px; cursor: nwse-resize;
          background: linear-gradient(135deg, transparent 50%, #4a4a52 50%, #4a4a52 60%, transparent 60%, transparent 72%, #4a4a52 72%, #4a4a52 82%, transparent 82%);
        }
        .fab {
          position: fixed; right: 18px; bottom: 18px; width: 46px; height: 46px; border-radius: 50%;
          background: #e9b44c; color: #1d1405; border: 0; cursor: pointer;
          box-shadow: 0 10px 26px -8px rgba(0,0,0,0.7); display: grid; place-items: center;
          font-weight: 800; font-size: 14px;
        }
        .fab:hover { background: #f2c466; }
        [hidden] { display: none !important; }
      </style>
      <div class="panel" hidden>
        <div class="bar">
          <span class="grip">⋮⋮</span>
          <span class="title">BOTC Companion</span>
          <button class="min" title="Sbalit" aria-label="Sbalit">–</button>
          <button class="pop" title="Otevřít v samostatné záložce" aria-label="Otevřít v záložce">⧉</button>
          <button class="close" title="Zavřít" aria-label="Zavřít">✕</button>
        </div>
        <iframe title="BOTC Companion" allow="clipboard-write"></iframe>
        <div class="rsz" title="Změnit velikost"></div>
      </div>
      <button class="fab" hidden title="Otevřít BOTC Companion">BOTC</button>`;
    panel = root.querySelector('.panel');
    fab = root.querySelector('.fab');
    const iframe = root.querySelector('iframe');
    iframe.src = FRAME_URL;

    (document.body || document.documentElement).appendChild(host);

    // Restore geometry
    getGeom().then((g) => {
      const w = clamp(g?.w ?? 400, 320, window.innerWidth - 20);
      const h = clamp(g?.h ?? Math.round(window.innerHeight * 0.72), 220, window.innerHeight - 20);
      const x = clamp(g?.x ?? (window.innerWidth - w - 18), 0, window.innerWidth - 60);
      const y = clamp(g?.y ?? 18, 0, window.innerHeight - 40);
      Object.assign(panel.style, { width: w + 'px', height: h + 'px', left: x + 'px', top: y + 'px' });
    });

    // Drag by the bar
    const bar = root.querySelector('.bar');
    let drag = null;
    bar.addEventListener('pointerdown', (e) => {
      if (e.target.closest('button')) return;
      const r = panel.getBoundingClientRect();
      drag = { dx: e.clientX - r.left, dy: e.clientY - r.top };
      bar.classList.add('drag'); bar.setPointerCapture(e.pointerId);
    });
    bar.addEventListener('pointermove', (e) => {
      if (!drag) return;
      const w = panel.offsetWidth, h = panel.offsetHeight;
      const x = clamp(e.clientX - drag.dx, 0, window.innerWidth - Math.min(w, 60));
      const y = clamp(e.clientY - drag.dy, 0, window.innerHeight - 34);
      panel.style.left = x + 'px'; panel.style.top = y + 'px';
    });
    const endDrag = (e) => {
      if (!drag) return; drag = null; bar.classList.remove('drag');
      try { bar.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
      persist();
    };
    bar.addEventListener('pointerup', endDrag);
    bar.addEventListener('pointercancel', endDrag);

    // Resize from the corner
    const rsz = root.querySelector('.rsz');
    let res = null;
    rsz.addEventListener('pointerdown', (e) => {
      const r = panel.getBoundingClientRect();
      res = { x: e.clientX, y: e.clientY, w: r.width, h: r.height };
      rsz.setPointerCapture(e.pointerId); e.preventDefault();
    });
    rsz.addEventListener('pointermove', (e) => {
      if (!res) return;
      panel.style.width = clamp(res.w + (e.clientX - res.x), 320, window.innerWidth - panel.offsetLeft - 6) + 'px';
      panel.style.height = clamp(res.h + (e.clientY - res.y), 220, window.innerHeight - panel.offsetTop - 6) + 'px';
    });
    const endRes = (e) => { if (!res) return; res = null; try { rsz.releasePointerCapture(e.pointerId); } catch { /* ignore */ } persist(); };
    rsz.addEventListener('pointerup', endRes);
    rsz.addEventListener('pointercancel', endRes);

    root.querySelector('.min').addEventListener('click', () => {
      panel.classList.toggle('collapsed');
      persist();
    });
    root.querySelector('.close').addEventListener('click', () => show(false));
    root.querySelector('.pop').addEventListener('click', () => safePost({ type: 'OPEN_COMPANION_TAB' }));
    fab.addEventListener('click', () => show(true));

    // Keep the panel on screen if the window shrinks
    window.addEventListener('resize', () => {
      if (!panel || panel.hidden) return;
      panel.style.left = clamp(panel.offsetLeft, 0, window.innerWidth - 60) + 'px';
      panel.style.top = clamp(panel.offsetTop, 0, window.innerHeight - 34) + 'px';
    });
  }

  function persist() {
    if (!panel) return;
    saveGeom({ x: panel.offsetLeft, y: panel.offsetTop, w: panel.offsetWidth, h: panel.offsetHeight, collapsed: panel.classList.contains('collapsed') });
  }

  function show(v) {
    if (!built) build();
    const run = () => { panel.hidden = !v; fab.hidden = v; saveOpen(v); };
    if (panel) run(); else setTimeout(run, 0);
  }

  function teardown() {
    if (host) { host.remove(); host = null; panel = null; fab = null; built = false; }
  }

  async function enterLocalMode() {
    if (!document.body) { document.addEventListener('DOMContentLoaded', enterLocalMode, { once: true }); return; }
    build();
    show(await getOpen());
  }

  // Exposed to the message handler below.
  window.__botcOverlay = {
    toggle: () => { if (!panel || panel.hidden) show(true); else show(false); },
    show: () => show(true),
    hide: () => show(false),
    setMode: (mode) => { if (mode === 'local') enterLocalMode(); else teardown(); },
  };

  // Decide the starting mode.
  safePost; // keep reference
  (async () => {
    let mode = 'tab';
    try {
      const resp = await chrome.runtime.sendMessage({ type: 'GET_UI_MODE' });
      mode = resp?.mode === 'local' ? 'local' : 'tab';
    } catch { /* background asleep; stay in tab mode */ }
    if (mode === 'local') enterLocalMode();
  })();
})();

function handleOverlayMessage(message) {
  const o = window.__botcOverlay;
  if (!o) return;
  if (message.type === 'OVERLAY_TOGGLE') o.toggle();
  else if (message.type === 'OVERLAY_SHOW') o.show();
  else if (message.type === 'OVERLAY_HIDE') o.hide();
  else if (message.type === 'UI_MODE_CHANGED') o.setMode(message.mode);
}
