// Relay between page-bridge.js (registered in the manifest as a MAIN-world
// content script, so the WebSocket hook is installed synchronously before any
// page script runs) and the background service worker.
// Like the bridge, it loads on every botc.app page so it's already there when
// the app routes into /play without a page load.
//
// In "V okně" (local) UI mode it also adds a Companion tab to the game's own
// left tab rail that opens the companion as a docked drawer, so there's no
// separate browser tab to switch to. Personal to this browser; no game state.

// The background re-injects this file into a botc.app tab that doesn't answer
// (one opened before the extension loaded, or after an extension update). It
// can land in the same isolated world as an earlier copy, so everything lives
// in one function scope — a second copy must not die on redeclared names.
// A copy whose extension instance is still alive stays in charge; one left
// over from before an update (its chrome.runtime is gone) hands over: its
// listeners are removed and its in-game tab and drawer taken down.
(() => {
const runtimeAlive = () => { try { return !!chrome.runtime?.id; } catch { return false; } };
const previous = window.__botcInjector;
if (previous?.alive?.()) return;
try { previous?.retire?.(); } catch { /* best effort */ }

const safePost = (msg) => {
  try { chrome.runtime.sendMessage(msg); } catch { /* extension reloaded, ignore */ }
};

// Listen for messages from page-bridge.js and relay to background
const onPageMessage = (event) => {
  if (event.source !== window || event.data?.source !== 'botc-bridge') return;
  safePost({ type: 'BOTC_UPDATE', payload: event.data.payload });
};
window.addEventListener('message', onPageMessage);

// Messages the injector consumes itself — they must not be relayed to the page.
const OVERLAY_MSGS = new Set(['OVERLAY_TOGGLE', 'OVERLAY_SHOW', 'OVERLAY_HIDE', 'UI_MODE_CHANGED']);

// Listen for background requests. Overlay control is handled here; everything
// else is relayed verbatim to page-bridge.js, which dispatches on `type`.
const onBackgroundMessage = (message, sender, sendResponse) => {
  if (typeof message?.type !== 'string') return;
  if (OVERLAY_MSGS.has(message.type)) {
    handleOverlayMessage(message);
    sendResponse({ ok: true });
    return;
  }
  window.postMessage({ source: 'botc-bridge-cmd', ...message }, '*');
  sendResponse({ ok: true });
};
chrome.runtime.onMessage.addListener(onBackgroundMessage);

// ── In-game companion tab ("V okně" mode) ───────────────────────────────────
// A "Companion" tab sits in botc.app's own left tab rail, under Voice / Text /
// Bluffs, using the game's own `tab` and `label` classes so it looks and
// behaves like one of them. Clicking it slides the companion in from the left
// edge as a docked drawer (same 0.25 s ease as the game's tabs); clicking it
// again, or Esc, slides it away. The drawer's right edge can be dragged to
// make it wider. Nothing here touches game state.
(() => {
  const OPEN_KEY = 'overlayOpen';
  const WIDTH_KEY = 'overlayWidth';
  const FRAME_URL = chrome.runtime.getURL('companion/index.html?embed=1');
  const LABEL_TEXT = 'Companion';
  let active = false;   // local mode on
  let tab = null;       // our <aside class="tab"> in #left (or a fixed fallback)
  let host = null;      // shadow host for the drawer
  let drawer = null;
  let open = false;
  let width = 460;
  let observer = null;

  const store = {
    get: async (k, d) => { try { const v = (await chrome.storage.local.get(k))[k]; return v ?? d; } catch { return d; } },
    set: (k, v) => { try { chrome.storage.local.set({ [k]: v }); } catch { /* ignore */ } },
  };
  const clampW = (w) => Math.max(340, Math.min(Math.round(window.innerWidth * 0.7), Math.round(w)));

  // The game's label for an existing left tab, to copy its look when our tab
  // can't sit in the rail itself.
  const gameLabel = () => document.querySelector('#left > aside.tab > .label');

  function makeTab() {
    const aside = document.createElement('aside');
    aside.className = 'tab botc-companion-tab';
    aside.dataset.botcCompanion = '1';
    const label = document.createElement('div');
    label.className = 'label';
    label.textContent = LABEL_TEXT;
    label.title = 'BOTC Companion — otevřít / zavřít (Alt+C)';
    label.setAttribute('role', 'button');
    label.tabIndex = 0;
    aside.appendChild(label);
    const toggle = (e) => { e.preventDefault(); e.stopPropagation(); setOpen(!open); };
    label.addEventListener('click', toggle);
    label.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') toggle(e); });
    return aside;
  }

  // Put our tab at the end of the game's left rail. botc.app re-renders that
  // rail when it changes screens, so an observer puts the tab back if it goes.
  function placeTab() {
    if (!active) return;
    const rail = document.getElementById('left');
    if (!tab) tab = makeTab();
    if (rail) {
      tab.classList.remove('botc-companion-floating');
      tab.removeAttribute('style');
      if (tab.parentElement !== rail || rail.lastElementChild !== tab) rail.appendChild(tab);
    } else if (tab.parentElement !== document.body) {
      // No rail on this screen (lobby, menus): a matching tab on the left edge.
      tab.classList.add('botc-companion-floating');
      document.body.appendChild(tab);
    }
    if (tab.classList.contains('botc-companion-floating')) styleFloating();
    tab.classList.toggle('botc-companion-open', open);
  }

  function styleFloating() {
    const label = tab.querySelector('.label');
    const ref = gameLabel();
    const cs = ref ? getComputedStyle(ref) : null;
    Object.assign(tab.style, { position: 'fixed', left: '0', top: '45%', zIndex: '2147483645', margin: '0' });
    Object.assign(label.style, {
      writingMode: 'vertical-lr', transform: 'rotate(180deg)', cursor: 'pointer', userSelect: 'none',
      background: cs?.backgroundColor || 'rgba(0,0,0,0.5)', color: cs?.color || '#fff',
      borderRadius: cs?.borderRadius || '0 10px 10px 0', padding: cs?.padding || '10px 5px',
      fontFamily: cs?.fontFamily || "'Sorts Mill Goudy', Georgia, serif", fontSize: cs?.fontSize || '18px',
      letterSpacing: cs?.letterSpacing || '1px', textTransform: 'uppercase',
    });
  }

  function buildDrawer() {
    if (host) return;
    host = document.createElement('div');
    host.id = 'botc-companion-drawer';
    host.style.cssText = 'all:initial;position:fixed;inset:0 auto 0 0;z-index:2147483644;pointer-events:none;';
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `
      <style>
        :host { all: initial; }
        .drawer {
          position: fixed; top: 10px; bottom: 10px; left: 44px; width: var(--w, 460px);
          pointer-events: auto; display: flex;
          background: rgba(10, 8, 16, 0.78);
          -webkit-backdrop-filter: blur(12px) saturate(1.15); backdrop-filter: blur(12px) saturate(1.15);
          border: 1px solid rgba(255, 255, 255, 0.08); border-radius: 0 14px 14px 0;
          box-shadow: 0 18px 50px -12px rgba(0, 0, 0, 0.8), inset 0 1px 0 rgba(255, 255, 255, 0.04);
          overflow: hidden;
          transform: translateX(calc(-100% - 60px)); opacity: 0;
          transition: transform .25s ease-in-out, opacity .25s ease-in-out;
        }
        .drawer.open { transform: none; opacity: 1; }
        iframe { flex: 1; width: 100%; height: 100%; border: 0; background: transparent; color-scheme: dark; }
        .edge {
          position: absolute; top: 0; right: 0; bottom: 0; width: 7px; cursor: ew-resize;
          background: linear-gradient(90deg, transparent, rgba(255, 255, 255, 0.06));
          opacity: 0; transition: opacity .15s;
        }
        .drawer:hover .edge, .edge.on { opacity: 1; }
        .shield { position: fixed; inset: 0; cursor: ew-resize; pointer-events: auto; display: none; }
        .shield.on { display: block; }
      </style>
      <div class="drawer" role="complementary" aria-label="BOTC Companion">
        <iframe title="BOTC Companion" allowtransparency="true" allow="clipboard-write"></iframe>
        <div class="edge" title="Táhni pro změnu šířky"></div>
      </div>
      <div class="shield"></div>`;
    drawer = root.querySelector('.drawer');
    drawer.style.setProperty('--w', width + 'px');
    root.querySelector('iframe').src = FRAME_URL;
    (document.body || document.documentElement).appendChild(host);

    // Widen or narrow from the right edge. A transparent shield keeps the
    // pointer while it's over the iframe.
    const edge = root.querySelector('.edge');
    const shield = root.querySelector('.shield');
    let startX = 0, startW = 0, dragging = false;
    const move = (e) => {
      if (!dragging) return;
      width = clampW(startW + (e.clientX - startX));
      drawer.style.setProperty('--w', width + 'px');
    };
    const up = () => {
      if (!dragging) return;
      dragging = false; edge.classList.remove('on'); shield.classList.remove('on');
      drawer.style.transition = '';
      store.set(WIDTH_KEY, width);
    };
    edge.addEventListener('pointerdown', (e) => {
      dragging = true; startX = e.clientX; startW = drawer.offsetWidth;
      edge.classList.add('on'); shield.classList.add('on');
      drawer.style.transition = 'none';
      e.preventDefault();
    });
    shield.addEventListener('pointermove', move);
    shield.addEventListener('pointerup', up);
    shield.addEventListener('pointerleave', up);
  }

  // The game's own floating panels in the lower left (the Text chat, Voice)
  // stay usable: the drawer ends just above whichever one sits under it.
  // They can be dragged around, so this is re-checked while the drawer is open.
  function fitBottom() {
    if (!drawer) return;
    const left = 44, right = left + drawer.offsetWidth;
    let top = window.innerHeight;
    document.querySelectorAll('[id^="tab-"].container').forEach((el) => {
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height || getComputedStyle(el).visibility === 'hidden') return;
      if (r.right <= left || r.left >= right) return;          // not under the drawer
      if (r.top < window.innerHeight * 0.4) return;            // a tall panel: leave it
      top = Math.min(top, r.top);
    });
    const bottom = top < window.innerHeight ? Math.round(window.innerHeight - top + 8) : 10;
    drawer.style.bottom = bottom + 'px';
  }
  let fitTimer = null;

  function setOpen(v) {
    open = !!v;
    clearInterval(fitTimer); fitTimer = null;
    if (open) { buildDrawer(); fitBottom(); fitTimer = setInterval(fitBottom, 800); }
    if (drawer) {
      // Let the closed position paint first so it slides in.
      requestAnimationFrame(() => drawer.classList.toggle('open', open));
    }
    if (tab) tab.classList.toggle('botc-companion-open', open);
    store.set(OPEN_KEY, open);
  }

  function injectRailCss() {
    if (document.getElementById('botc-companion-rail-css')) return;
    const css = document.createElement('style');
    css.id = 'botc-companion-rail-css';
    // Our tab takes the game's own .tab/.label look; this only marks it open,
    // the way the game's tabs light up, and keeps its label from reacting to
    // game-only rules for other tabs.
    css.textContent = `
      aside.botc-companion-tab > .label { cursor: pointer; user-select: none; }
      aside.botc-companion-tab.botc-companion-open > .label {
        background: rgba(0, 0, 0, 0.8) !important;
        box-shadow: inset -3px 0 0 #ffad00;
      }`;
    (document.head || document.documentElement).appendChild(css);
  }

  async function enter() {
    if (active) return;
    if (!document.body) { document.addEventListener('DOMContentLoaded', enter, { once: true }); return; }
    active = true;
    width = clampW(await store.get(WIDTH_KEY, 460));
    injectRailCss();
    placeTab();
    observer = new MutationObserver(() => { if (active && (!tab || !tab.isConnected || (document.getElementById('left') && tab.parentElement !== document.getElementById('left')))) placeTab(); });
    observer.observe(document.body, { childList: true, subtree: true });
    if (await store.get(OPEN_KEY, false)) setOpen(true);
  }

  function leave() {
    active = false;
    observer?.disconnect(); observer = null;
    tab?.remove(); tab = null;
    host?.remove(); host = null; drawer = null;
    open = false; clearInterval(fitTimer); fitTimer = null;
  }

  document.addEventListener('keydown', (e) => {
    if (!active) return;
    if (e.key === 'Escape' && open) { setOpen(false); return; }
    // Alt+C opens / closes the panel from anywhere in the game, except while typing.
    const typing = e.target?.closest?.('input, textarea, [contenteditable="true"]');
    if (e.altKey && !e.ctrlKey && !e.metaKey && (e.code === 'KeyC') && !typing) { e.preventDefault(); setOpen(!open); }
  });
  window.addEventListener('resize', () => {
    if (!drawer) return;
    width = clampW(width);
    drawer.style.setProperty('--w', width + 'px');
    fitBottom();
  });

  window.__botcOverlay = {
    toggle: () => { if (active) setOpen(!open); },
    show: () => { if (active) setOpen(true); },
    hide: () => setOpen(false),
    setMode: (mode) => { if (mode === 'local') enter().then(() => setOpen(true)); else leave(); },
  };

  (async () => {
    let mode = 'tab';
    try {
      const resp = await chrome.runtime.sendMessage({ type: 'GET_UI_MODE' });
      mode = resp?.mode === 'local' ? 'local' : 'tab';
    } catch { /* background asleep; stay in tab mode */ }
    if (mode === 'local') enter();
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

window.__botcInjector = {
  alive: runtimeAlive,
  retire: () => {
    window.removeEventListener('message', onPageMessage);
    try { chrome.runtime.onMessage.removeListener(onBackgroundMessage); } catch { /* context gone */ }
    try { window.__botcOverlay?.setMode?.('tab'); } catch { /* ignore */ }
  },
};
})();
