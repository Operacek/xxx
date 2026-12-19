// ── Panel look + "Vzhled hry" picker ─────────────────────────────────────────
// The panel itself keeps one look: graphite in its own tab, and inside the
// game a see-through variant that blends with botc.app. The header's
// "Vzhled hry" button picks the look of the GAME (data/gameThemes.js): hovering
// an option previews it on the table at once, clicking keeps it. The choice is
// extension storage, applied to botc.app by game-themes.js — only in this
// browser; nobody else at the table sees it.
(() => {
  'use strict';
  const EMBED = new URLSearchParams(location.search).get('embed') === '1';
  if (EMBED) document.documentElement.setAttribute('data-embed', '1');

  // In-game panel: translucent, amber and violet, so it sits in the game.
  const EMBED_VARS = {
    '--bg': 'rgba(10,8,16,0.35)', '--sunken': 'rgba(0,0,0,0.35)', '--surface': 'rgba(24,18,36,0.62)',
    '--surface-2': 'rgba(34,26,50,0.66)', '--surface-3': 'rgba(48,36,70,0.72)',
    '--border': 'rgba(255,255,255,0.10)', '--line': 'rgba(255,255,255,0.07)',
    '--text': '#f3eee6', '--text2': '#d6cfc3', '--muted': '#a49cb2', '--dead': '#6e6680',
    '--accent': '#ffad00', '--accent-hover': '#ffc140', '--accent-text': '#ffc35a',
    '--on-accent': '#1f1300', '--accent-soft': 'rgba(255,173,0,0.15)', '--accent2': '#9b6bff',
  };
  if (EMBED) {
    const el = document.createElement('style');
    el.id = 'botc-panel-vars';
    el.textContent = `:root{color-scheme:dark;${Object.entries(EMBED_VARS).map(([k, v]) => `${k}:${v};`).join('')}}
      header { background: rgba(0,0,0,0.38); }
      .btn-primary { background: linear-gradient(180deg, #ffbe33, #ff9d00); }`;
    (document.head || document.documentElement).appendChild(el);
  }

  const THEMES = typeof BOTC_GAME_THEMES !== 'undefined' ? BOTC_GAME_THEMES : [];
  const hasStorage = typeof chrome !== 'undefined' && !!chrome.storage?.local;
  const get = () => (hasStorage
    ? chrome.storage.local.get('gameTheme').then((d) => d.gameTheme || 'original').catch(() => 'original')
    : Promise.resolve('original'));
  const set = (obj) => { if (hasStorage) chrome.storage.local.set(obj).catch(() => {}); };
  const clearPreview = () => { if (hasStorage) chrome.storage.local.remove('gameThemePreview').catch(() => {}); };

  function buildPicker() {
    const header = document.querySelector('header');
    if (!header || !THEMES.length || document.getElementById('theme-picker-btn')) return;

    const wrap = document.createElement('div');
    wrap.className = 'theme-picker';
    wrap.innerHTML = `
      <button id="theme-picker-btn" class="header-icon-btn" title="Vzhled hry — jen pro tebe" aria-haspopup="true" aria-expanded="false">
        <svg class="btn-icon" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M12 3a9 9 0 1 0 0 18c1.1 0 2-.9 2-2 0-.5-.2-1-.5-1.3-.3-.4-.5-.8-.5-1.3 0-1.1.9-2 2-2h2.4A4.6 4.6 0 0 0 21 9.8C21 6 17 3 12 3z"></path>
          <circle cx="7.5" cy="11" r="1.2" fill="currentColor" stroke="none"></circle><circle cx="10.5" cy="7.5" r="1.2" fill="currentColor" stroke="none"></circle>
          <circle cx="15" cy="7.5" r="1.2" fill="currentColor" stroke="none"></circle></svg>
        Vzhled hry
      </button>
      <div id="theme-menu" class="theme-menu" role="menu" hidden>
        <div class="theme-menu-head">Vzhled hry <span>jen u tebe · najeď pro náhled</span></div>
        <div class="theme-menu-list"></div>
      </div>`;
    header.appendChild(wrap);

    const menu = wrap.querySelector('#theme-menu');
    const list = wrap.querySelector('.theme-menu-list');
    list.innerHTML = THEMES.map((t) => `
      <button type="button" class="theme-opt" role="menuitemradio" data-theme-id="${t.id}" aria-pressed="false">
        <span class="theme-chips">${t.swatch.map((c) => `<span class="theme-chip" style="background:${c}"></span>`).join('')}</span>
        <span class="theme-opt-text"><span class="theme-opt-name">${t.name}</span><span class="theme-opt-note">${t.note}</span></span>
        <span class="theme-opt-check" aria-hidden="true">✓</span>
      </button>`).join('');

    const reflect = (id) => list.querySelectorAll('.theme-opt').forEach((b) =>
      b.setAttribute('aria-pressed', b.dataset.themeId === id ? 'true' : 'false'));
    get().then(reflect);

    const btn = wrap.querySelector('#theme-picker-btn');
    const openMenu = (v) => {
      menu.hidden = !v;
      btn.setAttribute('aria-expanded', v ? 'true' : 'false');
      if (!v) clearPreview();
    };
    btn.addEventListener('click', (e) => { e.stopPropagation(); openMenu(menu.hidden); });

    // Hover / keyboard focus previews on the table; leaving the list ends it.
    const idOf = (e) => e.target.closest?.('[data-theme-id]')?.dataset.themeId;
    list.addEventListener('pointerover', (e) => { const id = idOf(e); if (id) set({ gameThemePreview: id }); });
    list.addEventListener('focusin', (e) => { const id = idOf(e); if (id) set({ gameThemePreview: id }); });
    list.addEventListener('pointerleave', clearPreview);
    list.addEventListener('click', (e) => {
      const id = idOf(e);
      if (!id) return;
      set({ gameTheme: id });
      reflect(id);
      openMenu(false);
    });
    document.addEventListener('click', (e) => { if (!wrap.contains(e.target)) openMenu(false); });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !menu.hidden) openMenu(false); });
    window.addEventListener('pagehide', clearPreview);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', buildPicker);
  else buildPicker();
})();
