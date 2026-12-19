// ── Panel placement toggle: "V záložce" vs "Ve hře" (in-game tab) ──────────
// Adds a small segmented control to the header. "V okně" (local) docks the whole
// panel inside the botc.app window as a movable overlay; "V záložce" keeps it in
// its own browser tab. The choice lives in the background (shared across tabs
// and the overlay) and is applied the moment it changes.
(() => {
  'use strict';
  const isEmbed = new URLSearchParams(location.search).get('embed') === '1';
  if (isEmbed) document.documentElement.setAttribute('data-embed', '1');

  function sendBg(msg) {
    return new Promise((resolve) => {
      try { chrome.runtime.sendMessage(msg, (r) => { void chrome.runtime?.lastError; resolve(r); }); }
      catch { resolve(null); }
    });
  }

  function build() {
    const header = document.querySelector('header');
    if (!header || document.getElementById('ui-mode-toggle')) return;

    const wrap = document.createElement('div');
    wrap.className = 'ui-mode';
    wrap.innerHTML = `
      <div id="ui-mode-toggle" class="ui-mode-seg" role="group" aria-label="Umístění panelu">
        <button type="button" class="ui-mode-btn" data-mode="tab" title="Panel v samostatné záložce prohlížeče">V záložce</button>
        <button type="button" class="ui-mode-btn" data-mode="local" title="Panel jako záložka přímo ve hře (vlevo pod Bluffs)">Ve hře</button>
      </div>`;
    header.appendChild(wrap);

    const reflect = (mode) => wrap.querySelectorAll('.ui-mode-btn').forEach((b) =>
      b.classList.toggle('active', b.dataset.mode === mode));

    sendBg({ type: 'GET_UI_MODE' }).then((r) => reflect(r?.mode === 'local' ? 'local' : 'tab'));
    // Another panel (the in-game one, or a second tab) may switch the mode.
    try {
      chrome.storage.onChanged.addListener((ch, area) => {
        if (area === 'local' && ch.uiMode) reflect(ch.uiMode.newValue === 'local' ? 'local' : 'tab');
      });
    } catch { /* no extension APIs (dev harness) */ }

    wrap.addEventListener('click', async (e) => {
      const btn = e.target.closest('.ui-mode-btn');
      if (!btn) return;
      const mode = btn.dataset.mode;
      reflect(mode);
      await sendBg({ type: 'SET_UI_MODE', mode });
      // Changing the mode makes the background show or tear down the overlay on
      // every botc.app tab. From inside the overlay, switching back to "V záložce"
      // also pops the real browser tab open.
      if (mode === 'tab' && isEmbed) await sendBg({ type: 'OPEN_COMPANION_TAB' });
      // From the separate tab, "Ve hře" takes you to the game, where the panel now is.
      if (mode === 'local' && !isEmbed) await sendBg({ type: 'FOCUS_GAME_TAB' });
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', build);
  else build();
})();
