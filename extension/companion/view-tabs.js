'use strict';
// ── Shared bits of the tabbed views (player view, storyteller "přehledný") ──
// Both views keep the existing sections where they are and only decide which
// of them show (the `.vt-off` class), so every id-based handler in
// companion.js keeps working. The classic storyteller view never gets any of
// these classes.

const VT = (() => {
  // Keep the tab bar just under the sticky header, whatever height it wraps to.
  const header = document.querySelector('header');
  const syncHeaderHeight = () => {
    if (header) document.documentElement.style.setProperty('--hdr-h', `${Math.round(header.getBoundingClientRect().height)}px`);
  };
  if (header && 'ResizeObserver' in window) new ResizeObserver(syncHeaderHeight).observe(header);
  syncHeaderHeight();

  // Every section one of the tabbed views shows or hides.
  const MANAGED = [
    'notes-section', 'st-tools-section', 'timeline-section', 'nominations-section',
    'whispers-section', 'chats-section', 'messages-section', 'ws-section',
  ];

  function showOnly(ids) {
    const keep = new Set(ids);
    for (const id of MANAGED) document.getElementById(id)?.classList.toggle('vt-off', !keep.has(id));
  }
  function clearAll() {
    for (const id of MANAGED) document.getElementById(id)?.classList.remove('vt-off');
  }

  // Section titles in Czech for the tabbed views; the classic view keeps its own.
  const TITLES = {
    'notes-section': 'Poznámky', 'timeline-section': 'Časová osa', 'nominations-section': 'Nominace',
    'chats-section': 'Rozhovory', 'messages-section': 'Zprávy', 'ws-section': 'Technický log',
  };
  function titleNode(h2) {
    for (const n of h2.childNodes) if (n.nodeType === 3 && n.textContent.trim()) return n;
    return null;
  }
  function localizeTitles(on) {
    for (const [id, cz] of Object.entries(TITLES)) {
      const h2 = document.querySelector(`#${id} > h2`);
      const node = h2 && titleNode(h2);
      if (!node) continue;
      if (!h2.dataset.vtOrig) h2.dataset.vtOrig = node.textContent;
      node.textContent = on ? ` ${cz} ` : h2.dataset.vtOrig;
    }
  }

  // A tab bar. tabs: [{ id, label, icon? }]. Returns { set(id), badge(id, text) }.
  function buildNav(nav, tabs, onPick) {
    nav.innerHTML = tabs.map(t => `
      <button type="button" class="vtab" role="tab" data-tab="${t.id}" aria-selected="false">
        ${t.icon ?? ''}<span class="vtab-label">${t.label}</span><span class="vtab-badge" hidden></span>
      </button>`).join('');
    nav.addEventListener('click', (e) => {
      const b = e.target.closest('.vtab');
      if (b) onPick(b.dataset.tab);
    });
    nav.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
      const btns = [...nav.querySelectorAll('.vtab')];
      const i = btns.indexOf(document.activeElement);
      if (i < 0) return;
      const next = btns[(i + (e.key === 'ArrowRight' ? 1 : btns.length - 1)) % btns.length];
      next.focus(); onPick(next.dataset.tab);
    });
    return {
      set(id) {
        nav.querySelectorAll('.vtab').forEach(b => {
          const on = b.dataset.tab === id;
          b.classList.toggle('active', on);
          b.setAttribute('aria-selected', String(on));
          b.tabIndex = on ? 0 : -1;
        });
      },
      badge(id, text, tone = '') {
        const el = nav.querySelector(`.vtab[data-tab="${id}"] .vtab-badge`);
        if (!el) return;
        el.hidden = !text;
        el.textContent = text ?? '';
        el.className = `vtab-badge${tone ? ` vtab-badge-${tone}` : ''}`;
      },
    };
  }

  const store = {
    get: (k, d) => { try { return localStorage.getItem(k) ?? d; } catch { return d; } },
    set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* ignore */ } },
  };

  const icon = (body, size = 15) =>
    `<svg class="btn-icon" viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;

  const view = () => document.body.dataset.view || 'st-classic';

  // When neither tabbed view is on, undo everything.
  const apply = () => {
    // Only the player view hides whole sections; both storyteller looks show them all.
    if (view() !== 'player') clearAll();
    localizeTitles(view() !== 'st-classic');
  };
  document.addEventListener('companion:view', apply);
  apply(); // companion.js set the first view before this file loaded

  return { showOnly, clearAll, buildNav, store, icon, view };
})();
