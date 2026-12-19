'use strict';
// ── Storyteller, "přehledný" layout ──────────────────────────────────────────
// The same storyteller tools as the classic view, split into tabs by what the
// storyteller is doing at that moment. Nothing is rebuilt: each tab shows a
// subset of the existing controls (see views.css, body[data-se-tab]), so every
// button behaves exactly as in the classic view. A one-line guide above the
// tabs says what usually comes next, and the tabs can follow the phase.
(() => {
  const TAB_KEY = 'botc-se-tab';
  const FOLLOW_KEY = 'botc-se-follow';
  const I = VT.icon;
  const TABS = [
    { id: 'stul', label: 'Stůl', icon: I('<circle cx="12" cy="12" r="8.5"></circle><circle cx="12" cy="3.5" r="1.4"></circle><circle cx="20.5" cy="12" r="1.4"></circle><circle cx="12" cy="20.5" r="1.4"></circle><circle cx="3.5" cy="12" r="1.4"></circle>') },
    { id: 'noc', label: 'Noc', icon: I('<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"></path>') },
    { id: 'signal', label: 'Signály', icon: I('<path d="M22 2 11 13M22 2l-7 20-4-9-9-4z"></path>') },
    { id: 'casovac', label: 'Časovač', icon: I('<circle cx="12" cy="13" r="8"></circle><path d="M12 9v4l2 2M9 2h6"></path>') },
    { id: 'sezeni', label: 'Sezení', icon: I('<path d="M7 3 3 7l4 4M3 7h18M17 13l4 4-4 4M21 17H3"></path>') },
    { id: 'zabava', label: 'Zábava', icon: I('<path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.3 6.4 20.2l1.1-6.2L3 9.6l6.2-.9z"></path>') },
    { id: 'poznamky', label: 'Poznámky', icon: I('<path d="M12 20h9"></path><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"></path>') },
    { id: 'zaznamy', label: 'Záznamy', icon: I('<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"></path>') },
  ];
  const TOOLS = ['st-tools-section'];
  const SECTIONS = {
    stul: TOOLS, noc: TOOLS, signal: TOOLS, casovac: TOOLS, sezeni: TOOLS, zabava: TOOLS,
    poznamky: ['notes-section'],
    zaznamy: ['timeline-section', 'nominations-section', 'whispers-section', 'chats-section', 'messages-section', 'ws-section'],
  };

  const guide = document.getElementById('se-guide');
  const nav = VT.buildNav(document.getElementById('se-nav'), TABS, (id) => setTab(id, true));
  let tab = VT.store.get(TAB_KEY, 'stul');
  if (!TABS.some(t => t.id === tab)) tab = 'stul';
  let follow = VT.store.get(FOLLOW_KEY, '1') === '1';
  let lastPhase = null;
  let lastGuide = '';

  function setTab(id, byHand) {
    tab = id;
    VT.store.set(TAB_KEY, id);
    nav.set(id);
    document.body.dataset.seTab = id;
    if (VT.view() === 'st-easy') VT.showOnly(SECTIONS[id]);
    // At night the phase column shows either the night order or the timer.
    if (id === 'noc') pickNightView('order');
    if (id === 'casovac') pickNightView('timer');
    renderGuide();
    if (byHand) window.scrollTo({ top: 0 });
  }
  function pickNightView(v) {
    const b = document.querySelector(`#night-view-switch [data-view="${v}"]`);
    if (b && !b.closest('[hidden]') && b.getAttribute('aria-pressed') !== 'true') b.click();
  }

  const s = () => currentState;
  const isNight = () => !!s()?.phase && s().phase % 2 === 1;
  const isDay = () => !!s()?.phase && s().phase % 2 === 0;
  const n = () => Math.ceil((s()?.phase ?? 0) / 2);

  // What the storyteller usually does next, with buttons that do it.
  function guideContent() {
    const st = s();
    if (!st) return { text: 'Čekám na hru. Obnov záložku botc.app, ať se panel připojí.', acts: [] };
    if (!amIStoryteller()) return {
      text: 'Nejsi vypravěč této hry, takže tlačítka nástrojů nic neudělají.',
      acts: [{ label: 'Stát se vypravěčem', click: 'st-role-btn' }],
    };
    if (matchEntries().end) return {
      text: 'Hra skončila. Odhal grimoár a případně připrav další hru.',
      acts: [{ label: 'Záznamy hry', go: 'zaznamy' }],
    };
    if (!st.phase) return {
      text: 'Příprava: vyber skript, rozesaď hráče a rozdej role. Pak spusť první noc.',
      acts: [{ label: 'Skript', click: 'script-btn' }, { label: 'Sezení', go: 'sezeni' }, { label: 'Spustit první noc', click: 'next-phase-btn', primary: true }],
    };
    if (isNight()) return {
      text: `Noc ${n()}: projdi noční pořadí shora dolů a hráčům posílej signály. Až skončíš, přepni na den.`,
      acts: [{ label: 'Noční pořadí', go: 'noc' }, { label: 'Signály', go: 'signal' }, { label: 'Ráno', click: 'next-phase-btn', primary: true }],
    };
    const alive = (st.players ?? []).filter(p => !p.isDead).length;
    let need; try { need = votesToExecute(); } catch { need = majorityNow(); }
    const live = pendingNomination && !pendingNomination.counted;
    return {
      text: live
        ? 'Probíhá nominace: spusť hlasování a po sečtení ji uzavři nebo označ k popravě.'
        : `Den ${n()}: ${alive} živých, k popravě ${need} hlasů. Nominaci zadáš na Stole tlačítkem Nominate.`,
      acts: [{ label: 'Stůl', go: 'stul' }, { label: 'Časovač', go: 'casovac' }, { label: 'Do noci', click: 'next-phase-btn', primary: !live }],
    };
  }

  function renderGuide() {
    if (VT.view() !== 'st-easy') return;
    const g = guideContent();
    const html = `
      <p class="se-guide-text">${g.text}</p>
      <div class="se-guide-acts">
        ${g.acts.map(a => `<button type="button" class="se-btn${a.primary ? ' primary' : ''}" ${a.go ? `data-go="${a.go}"` : `data-click="${a.click}"`}>${a.label}</button>`).join('')}
        <label class="se-follow" title="Večer se otevře záložka Noc, ráno Stůl"><input type="checkbox" ${follow ? 'checked' : ''} /> Záložky podle fáze</label>
      </div>`;
    if (html !== lastGuide) { guide.innerHTML = html; lastGuide = html; }
    nav.badge('stul', pendingNomination && !pendingNomination.counted ? 'živě' : '', 'live');
    nav.badge('noc', isNight() ? String(n()) : '', 'night');
  }

  guide.addEventListener('click', (e) => {
    const b = e.target.closest('.se-btn');
    if (!b) return;
    if (b.dataset.go) setTab(b.dataset.go, true);
    else document.getElementById(b.dataset.click)?.click();
  });
  guide.addEventListener('change', (e) => {
    if (e.target.matches('.se-follow input')) { follow = e.target.checked; VT.store.set(FOLLOW_KEY, follow ? '1' : '0'); lastGuide = ''; renderGuide(); }
  });

  function onRender() {
    if (VT.view() !== 'st-easy') return;
    const phase = s()?.phase ?? null;
    if (follow && lastPhase !== null && phase !== lastPhase && phase) setTab(phase % 2 ? 'noc' : 'stul', false);
    lastPhase = phase;
    renderGuide();
  }

  function sync() {
    const on = VT.view() === 'st-easy';
    document.body.classList.toggle('se-on', on);
    if (on) { lastPhase = s()?.phase ?? null; lastGuide = ''; setTab(tab, false); }
    else delete document.body.dataset.seTab;
  }
  document.addEventListener('companion:view', sync);
  document.addEventListener('companion:render', onRender);
  sync();
})();
