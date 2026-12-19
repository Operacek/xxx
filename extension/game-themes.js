// Applies the chosen game theme (data/gameThemes.js) to botc.app in this
// browser only. Runs at document_start so the game never flashes in the old
// look. The panel's "Vzhled hry" picker writes `gameTheme` (kept) and
// `gameThemePreview` (while hovering an option) to extension storage; this
// script follows both live. Pure CSS — no game state, nothing sent to anyone.
(() => {
  if (window.__botcGameThemes) return;
  window.__botcGameThemes = true;
  const themes = typeof BOTC_GAME_THEMES !== 'undefined' ? BOTC_GAME_THEMES : [];
  let kept = 'original';
  let preview = null;

  function styleEl() {
    let el = document.getElementById('botc-game-theme');
    if (!el) {
      el = document.createElement('style');
      el.id = 'botc-game-theme';
      (document.head || document.documentElement).appendChild(el);
    }
    // botc.app adds its own styles to <head> as it loads; ours must come last
    // to win ties, so move it back to the end whenever something lands after it.
    if (el.nextElementSibling && el.parentElement === document.head) document.head.appendChild(el);
    return el;
  }

  function apply() {
    const id = preview || kept;
    const t = themes.find((x) => x.id === id) || themes[0];
    styleEl().textContent = t?.css || '';
    document.documentElement.dataset.botcGameTheme = t?.id || 'original';
  }

  chrome.storage.local.get(['gameTheme', 'gameThemePreview']).then((d) => {
    kept = d.gameTheme || 'original';
    preview = null; // a preview never outlives the panel that started it
    if (d.gameThemePreview) chrome.storage.local.remove('gameThemePreview').catch(() => {});
    apply();
  }).catch(() => {});

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if ('gameTheme' in changes) kept = changes.gameTheme.newValue || 'original';
    if ('gameThemePreview' in changes) preview = changes.gameThemePreview.newValue || null;
    if ('gameTheme' in changes || 'gameThemePreview' in changes) apply();
  });

  // Keep our style last once the page has put its own in place.
  const keepLast = () => { if (document.getElementById('botc-game-theme')) styleEl(); };
  document.addEventListener('DOMContentLoaded', keepLast, { once: true });
  window.addEventListener('load', keepLast, { once: true });
  setTimeout(keepLast, 4000);
})();
