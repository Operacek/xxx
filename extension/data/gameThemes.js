// Appearance themes for botc.app itself, for your eyes only.
// Each is plain CSS layered over the game in this browser: colours, tints,
// glows and backgrounds only — no layout changes, nothing sent to anyone, and
// "Původní" puts the game back exactly as it was. Shared by the content script
// that applies them (game-themes.js) and the panel's picker (themes.js).
// eslint-disable-next-line no-unused-vars
const BOTC_GAME_THEMES = (() => {
  // Side tabs (Voice / Text / Bluffs, Characters / Nights, Companion).
  const tabs = (bg, color, extra = '') => `
    #left > aside.tab > .label, #grimoire > aside.tab > .label {
      background: ${bg} !important; color: ${color} !important; ${extra}
    }`;
  // The game's movable panels (chat, voice, …).
  const panels = (bg, extra = '') => `
    #grimoire .container.positioned {
      background-color: ${bg} !important;
      -webkit-backdrop-filter: blur(8px); backdrop-filter: blur(8px); ${extra}
    }`;
  // Tint the table's background art to one colour, keeping its detail.
  const tint = (color) => `
    #center { background-color: ${color} !important; background-blend-mode: luminosity !important; }`;
  const glow = (color) => `
    #grimoire .token, #grimoire .life { filter: drop-shadow(0 0 7px ${color}); }`;
  const reduceMotion = `
    @media (prefers-reduced-motion: reduce) { #center { animation: none !important; } }`;

  return [
    {
      id: 'original', name: 'Původní', note: 'Hra přesně tak, jak vypadá',
      swatch: ['#3d3366', '#6b5a9e', '#c9b98f'], css: '',
    },
    {
      id: 'clean', name: 'Čistý', note: 'Klidné tmavé pozadí bez kresby, nic neruší',
      swatch: ['#141418', '#2a2a33', '#e9e4d8'],
      css: `
        #center { background-image: radial-gradient(ellipse at 50% 45%, #2b2b34 0%, #17171c 58%, #0c0c0f 100%) !important; }
        ${tabs('rgba(20,20,24,0.82)', '#e9e4d8')}
        ${panels('rgba(14,14,18,0.86)')}`,
    },
    {
      id: 'sepia', name: 'Sépie', note: 'Teplý starý pergamen',
      swatch: ['#3a2a18', '#8a6a3c', '#e6d2a6'],
      css: `
        ${tint('#6e5a3e')}
        ${tabs('rgba(52,36,18,0.78)', '#f1e2bf')}
        ${panels('rgba(40,28,14,0.82)')}`,
    },
    {
      id: 'midnight', name: 'Půlnoc', note: 'Studená modrá noc nad městečkem',
      swatch: ['#0d1430', '#2a4a9a', '#b9cbff'],
      css: `
        ${tint('#2e3d6e')}
        ${tabs('rgba(10,18,44,0.78)', '#cfdcff')}
        ${panels('rgba(8,14,36,0.82)')}
        ${glow('rgba(120,160,255,0.35)')}`,
    },
    {
      id: 'bloodmoon', name: 'Krvavý měsíc', note: 'Temně rudá — pro večery démonů',
      swatch: ['#1e0607', '#8a1a1a', '#ffb4a8'],
      css: `
        ${tint('#6e2626')}
        ${tabs('rgba(40,6,8,0.8)', '#ffd2ca')}
        ${panels('rgba(30,4,6,0.84)')}
        ${glow('rgba(255,70,60,0.35)')}`,
    },
    {
      id: 'neon', name: 'Neon', note: 'Kyberpunk — tmavá mřížka a zářící obrysy',
      swatch: ['#07060f', '#22e3d6', '#ff4bd3'],
      css: `
        #center {
          background-image:
            linear-gradient(rgba(34,227,214,0.07) 1px, transparent 1px),
            linear-gradient(90deg, rgba(34,227,214,0.07) 1px, transparent 1px),
            radial-gradient(circle at 50% 45%, #1d1146 0%, #0b0820 55%, #05040c 100%) !important;
          background-size: 46px 46px, 46px 46px, cover !important;
        }
        ${tabs('rgba(6,10,24,0.86)', '#7ff7ee', 'box-shadow: inset -2px 0 0 #22e3d6, 0 0 14px -4px rgba(34,227,214,0.7); text-shadow: 0 0 8px rgba(34,227,214,0.7);')}
        ${panels('rgba(6,8,22,0.85)', 'box-shadow: 0 0 0 1px rgba(34,227,214,0.35), 0 0 24px -8px rgba(255,75,211,0.5);')}
        ${glow('rgba(34,227,214,0.55)')}
        #grimoire .name, #grimoire .nameplate { text-shadow: 0 0 6px rgba(255,75,211,0.8); }`,
    },
    {
      id: 'aurora', name: 'Aurora', note: 'Futuristické sklo s pomalu plynoucí polární září',
      swatch: ['#06101a', '#3fd8c8', '#a37bff'],
      css: `
        @keyframes botcAuroraDrift { 0% { background-position: 0% 40%; } 100% { background-position: 100% 60%; } }
        #center {
          background-image:
            radial-gradient(60% 50% at 20% 25%, rgba(63,216,200,0.30), transparent 70%),
            radial-gradient(55% 45% at 80% 70%, rgba(163,123,255,0.32), transparent 70%),
            radial-gradient(40% 35% at 65% 20%, rgba(80,140,255,0.22), transparent 70%),
            linear-gradient(160deg, #061019, #0a0f22 50%, #07070f) !important;
          background-size: 220% 220%, 220% 220%, 220% 220%, cover !important;
          animation: botcAuroraDrift 38s ease-in-out infinite alternate;
        }
        ${tabs('rgba(14,22,38,0.55)', '#e8fbff', '-webkit-backdrop-filter: blur(10px); backdrop-filter: blur(10px); box-shadow: inset 0 0 0 1px rgba(160,220,255,0.18);')}
        ${panels('rgba(14,22,38,0.55)', 'box-shadow: inset 0 0 0 1px rgba(160,220,255,0.16), 0 18px 40px -18px rgba(0,0,0,0.8);')}
        ${glow('rgba(110,220,230,0.45)')}
        ${reduceMotion}`,
    },
  ];
})();
