// ── Appearance themes for the companion UI ──────────────────────────────
// Self-contained: applies the saved theme as early as possible (before the
// companion script runs, so there's no flash), then on DOMContentLoaded adds a
// palette button + swatch menu to the header. Everything is persisted in
// localStorage. The in-game drawer keeps its own choice (default "Hra", which
// blends into botc.app) apart from the separate tab's. Only the look changes, and only for you;
// no game state is touched.
(() => {
  'use strict';
  const KEY = 'botc-companion-theme';
  const DEFAULT = 'graphite';

  // Each theme overrides a subset of the :root custom properties from style.css.
  // `vars` are custom-property overrides; `extra` is optional extra CSS for the
  // richer themes (glows, glass). Game-meaning colours (good/evil/teams) stay
  // close to the default everywhere so roles stay readable.
  const THEMES = [
    {
      id: 'clocktower', name: 'Hra', scheme: 'dark',
      swatch: ['#120d1c', '#ffad00', '#6a2ee0'],
      note: 'Splyne s botc.app — průsvitné, jantar a fialová',
      vars: {
        '--bg': 'rgba(10,8,16,0.35)', '--sunken': 'rgba(0,0,0,0.35)', '--surface': 'rgba(24,18,36,0.62)',
        '--surface-2': 'rgba(34,26,50,0.66)', '--surface-3': 'rgba(48,36,70,0.72)',
        '--border': 'rgba(255,255,255,0.10)', '--line': 'rgba(255,255,255,0.07)',
        '--text': '#f3eee6', '--text2': '#d6cfc3', '--muted': '#a49cb2', '--dead': '#6e6680',
        '--accent': '#ffad00', '--accent-hover': '#ffc140', '--accent-text': '#ffc35a',
        '--on-accent': '#1f1300', '--accent-soft': 'rgba(255,173,0,0.15)', '--accent2': '#9b6bff',
        '--font-display': "'Cormorant Garamond', 'Sorts Mill Goudy', Georgia, serif",
      },
      extra: `
        header { background: rgba(0,0,0,0.38); backdrop-filter: blur(6px); }
        header h1 { letter-spacing: .04em; text-shadow: 0 1px 0 rgba(0,0,0,.6), 0 0 18px rgba(255,173,0,.25); }
        .btn-primary { background: linear-gradient(180deg, #ffbe33, #ff9d00); box-shadow: 0 6px 18px -8px rgba(255,173,0,.6); }
      `,
    },
    {
      id: 'graphite', name: 'Grafit', scheme: 'dark',
      swatch: ['#0c0c0e', '#e9b44c', '#26262b'],
      note: 'Výchozí — jantar na grafitové černé',
      vars: {},
    },
    {
      id: 'parchment', name: 'Pergamen', scheme: 'light',
      swatch: ['#f6f2e9', '#a9741a', '#d9d2c2'],
      note: 'Světlý, klidný — na denní hraní',
      vars: {
        '--bg': '#f4f0e7', '--sunken': '#ece7db', '--surface': '#fbf9f3',
        '--surface-2': '#f1ece1', '--surface-3': '#e7e1d1', '--border': '#d9d2c1',
        '--line': '#e4ddcc', '--text': '#2a2722', '--text2': '#4d473d',
        '--muted': '#857c6b', '--dead': '#b4ab98',
        '--accent': '#a9741a', '--accent-hover': '#8a5e12', '--accent-text': '#8a5e12',
        '--on-accent': '#fff8ec', '--accent-soft': 'rgba(169,116,26,0.14)', '--accent2': '#8a5e12',
        '--good': '#3f6fd1', '--evil': '#d23b32', '--townsfolk': '#3f6fd1',
        '--outsider': '#4f74c9', '--minion': '#d23b32', '--demon': '#c62f27',
        '--traveller': '#7d58c9', '--night': '#6a5fd0', '--night-dot': '#6a5fd0', '--yes': '#2f9e57',
      },
    },
    {
      id: 'midnight', name: 'Půlnoc', scheme: 'dark',
      swatch: ['#080b16', '#5f8fea', '#263253'],
      note: 'Hluboká modrá, klidná',
      vars: {
        '--bg': '#080b16', '--sunken': '#0b1020', '--surface': '#0f1424',
        '--surface-2': '#161d33', '--surface-3': '#1f2942', '--border': '#263253',
        '--line': '#1b2238', '--text': '#e7ecf7', '--text2': '#c0cae0', '--muted': '#7e8bab',
        '--accent': '#5f8fea', '--accent-hover': '#7ba4f2', '--accent-text': '#9db9f5',
        '--on-accent': '#06111f', '--accent-soft': 'rgba(95,143,234,0.16)', '--accent2': '#9db9f5',
      },
    },
    {
      id: 'crimson', name: 'Karmín', scheme: 'dark',
      swatch: ['#0e0809', '#e0564c', '#3a1d20'],
      note: 'Temná červená, ponurá nálada',
      vars: {
        '--bg': '#0e0809', '--sunken': '#140a0b', '--surface': '#180c0e',
        '--surface-2': '#221113', '--surface-3': '#2c171a', '--border': '#3a1d20',
        '--line': '#2a1518', '--text': '#f3e9e9', '--text2': '#d8c2c2', '--muted': '#a07f80',
        '--accent': '#e0564c', '--accent-hover': '#ef6c62', '--accent-text': '#f2887f',
        '--on-accent': '#1c0706', '--accent-soft': 'rgba(224,86,76,0.16)', '--accent2': '#f2887f',
      },
    },
    {
      id: 'neon', name: 'Neon', scheme: 'dark',
      swatch: ['#06070f', '#22e3d6', '#ff4bd3'],
      note: 'Kyberpunk — azurová a purpurová, září',
      vars: {
        '--bg': '#06070f', '--sunken': '#090b17', '--surface': '#0c0f1f',
        '--surface-2': '#12172e', '--surface-3': '#1a2142', '--border': '#223a52',
        '--line': '#141c33', '--text': '#e8f6ff', '--text2': '#b9d2e6', '--muted': '#6f87a3',
        '--accent': '#22e3d6', '--accent-hover': '#58f0e6', '--accent-text': '#5ef3e8',
        '--on-accent': '#022725', '--accent-soft': 'rgba(34,227,214,0.14)', '--accent2': '#ff4bd3',
      },
      extra: `
        body { background-image: radial-gradient(1200px 500px at 80% -10%, rgba(255,75,211,0.10), transparent 60%),
                                 radial-gradient(900px 500px at -10% 110%, rgba(34,227,214,0.10), transparent 60%); }
        header h1 { text-shadow: 0 0 14px rgba(34,227,214,0.45); }
        .badge, #phase-badge { box-shadow: 0 0 0 1px rgba(34,227,214,0.25), 0 0 18px -6px rgba(34,227,214,0.5); }
        .btn-primary, .ct-switch.on { box-shadow: 0 0 20px -6px rgba(34,227,214,0.6); }
      `,
    },
    {
      id: 'aurora', name: 'Aurora', scheme: 'dark',
      swatch: ['#080b12', '#6ad1c9', '#b08bff'],
      note: 'Futuristické sklo — teal a fialová, rozostření',
      vars: {
        '--bg': '#080b12', '--sunken': '#0a0e18', '--surface': 'rgba(20,26,40,0.72)',
        '--surface-2': 'rgba(28,36,56,0.72)', '--surface-3': 'rgba(38,48,74,0.8)',
        '--border': 'rgba(120,160,200,0.18)', '--line': 'rgba(120,160,200,0.12)',
        '--text': '#eaf2f8', '--text2': '#c2d2e2', '--muted': '#8098b0',
        '--accent': '#6ad1c9', '--accent-hover': '#8ee0d9', '--accent-text': '#8ee0d9',
        '--on-accent': '#04201d', '--accent-soft': 'rgba(106,209,201,0.16)', '--accent2': '#b08bff',
      },
      extra: `
        body { background-image:
          radial-gradient(1100px 600px at 85% -15%, rgba(176,139,255,0.16), transparent 60%),
          radial-gradient(1000px 650px at -10% 115%, rgba(106,209,201,0.16), transparent 60%),
          linear-gradient(160deg, #0a0e18, #080b12); background-attachment: fixed; }
        header, [class*="side-panel"], [class*="card"], [class*="panel"], .modal, [class*="window"] {
          backdrop-filter: blur(14px) saturate(1.1); -webkit-backdrop-filter: blur(14px) saturate(1.1); }
        header h1 { text-shadow: 0 0 16px rgba(106,209,201,0.4); }
        .btn-primary { box-shadow: 0 0 22px -8px rgba(106,209,201,0.6); }
      `,
    },
  ];

  const byId = (id) => THEMES.find((t) => t.id === id) || THEMES[0];
  // Inside the game (the drawer) the default is the theme that blends with it.
  const EMBED = new URLSearchParams(location.search).get('embed') === '1';
  if (EMBED) document.documentElement.setAttribute('data-embed', '1');
  const read = () => {
    try { return localStorage.getItem(EMBED ? KEY + '-embed' : KEY) || (EMBED ? 'clocktower' : DEFAULT); }
    catch { return EMBED ? 'clocktower' : DEFAULT; }
  };

  function apply(id) {
    const t = byId(id);
    const varCss = Object.entries(t.vars).map(([k, v]) => `${k}:${v};`).join('');
    let el = document.getElementById('botc-theme-vars');
    if (!el) {
      el = document.createElement('style');
      el.id = 'botc-theme-vars';
      (document.head || document.documentElement).appendChild(el);
    }
    el.textContent = `:root{color-scheme:${t.scheme};${varCss}}\n${t.extra || ''}`;
    document.documentElement.setAttribute('data-theme', t.id);
    try { localStorage.setItem(EMBED ? KEY + '-embed' : KEY, t.id); } catch { /* applies for this session anyway */ }
    document.querySelectorAll('[data-theme-swatch]').forEach((b) => {
      b.setAttribute('aria-pressed', b.dataset.themeSwatch === t.id ? 'true' : 'false');
    });
  }

  // Apply immediately, before the companion renders, to avoid a flash.
  apply(read());

  window.BOTCThemes = { list: () => THEMES.slice(), apply, current: read };

  // ── Header picker ──
  function buildPicker() {
    const header = document.querySelector('header');
    if (!header || document.getElementById('theme-picker-btn')) return;

    const wrap = document.createElement('div');
    wrap.className = 'theme-picker';
    wrap.innerHTML = `
      <button id="theme-picker-btn" class="header-icon-btn icon-only" title="Vzhled" aria-label="Vzhled" aria-haspopup="true" aria-expanded="false">
        <svg class="btn-icon" viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <circle cx="12" cy="12" r="9"></circle><circle cx="8.5" cy="9.5" r="1.3" fill="currentColor" stroke="none"></circle>
          <circle cx="15.5" cy="9.5" r="1.3" fill="currentColor" stroke="none"></circle><circle cx="9" cy="15" r="1.3" fill="currentColor" stroke="none"></circle>
          <circle cx="15" cy="15" r="1.3" fill="currentColor" stroke="none"></circle></svg>
      </button>
      <div id="theme-menu" class="theme-menu" role="menu" hidden></div>`;
    header.appendChild(wrap);

    const menu = wrap.querySelector('#theme-menu');
    menu.innerHTML = THEMES.map((t) => `
      <button type="button" class="theme-opt" role="menuitemradio" data-theme-swatch="${t.id}" aria-pressed="${t.id === read() ? 'true' : 'false'}">
        <span class="theme-chips">${t.swatch.map((c) => `<span class="theme-chip" style="background:${c}"></span>`).join('')}</span>
        <span class="theme-opt-text"><span class="theme-opt-name">${t.name}</span><span class="theme-opt-note">${t.note}</span></span>
      </button>`).join('');

    const btn = wrap.querySelector('#theme-picker-btn');
    const open = (v) => { menu.hidden = !v; btn.setAttribute('aria-expanded', v ? 'true' : 'false'); };
    btn.addEventListener('click', (e) => { e.stopPropagation(); open(menu.hidden); });
    menu.addEventListener('click', (e) => {
      const opt = e.target.closest('[data-theme-swatch]');
      if (opt) { apply(opt.dataset.themeSwatch); open(false); }
    });
    document.addEventListener('click', (e) => { if (!wrap.contains(e.target)) open(false); });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') open(false); });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', buildPicker);
  else buildPicker();
})();
