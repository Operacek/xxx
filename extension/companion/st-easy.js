'use strict';
// ── Storyteller, "přehledný" layout ──────────────────────────────────────────
// One page, laid out like the classic view, with less on it: the tools for
// running the game (signals, grimoire, nomination, phase, night order, timer)
// stay, the rarely used ones hide behind two switches — seat editing (swap,
// shuffle, rotate, add/remove seats) and fun (clock tools, table tricks,
// shows). A one-line guide on top says what usually comes next and has
// buttons that do it or scroll to the right place.
(() => {
  const SEATS_KEY = 'botc-se-seats';
  const FUN_KEY = 'botc-se-fun';

  const guide = document.getElementById('se-guide');
  let seats = VT.store.get(SEATS_KEY, '0') === '1';
  let fun = VT.store.get(FUN_KEY, '0') === '1';
  let lastGuide = '';

  const s = () => currentState;
  const isNight = () => !!s()?.phase && s().phase % 2 === 1;
  const n = () => Math.ceil((s()?.phase ?? 0) / 2);

  // What the storyteller usually does next. `click` presses an existing
  // button, `to` scrolls to a part of the page.
  function guideContent() {
    const st = s();
    if (!st) return { text: 'Čekám na hru. Obnov záložku botc.app, ať se panel připojí.', acts: [] };
    if (!amIStoryteller()) return {
      text: 'Nejsi vypravěč této hry, takže tlačítka nástrojů nic neudělají.',
      acts: [{ label: 'Stát se vypravěčem', click: 'st-role-btn' }],
    };
    if (matchEntries().end) return {
      text: 'Hra skončila. Odhal grimoár a případně připrav další hru.',
      acts: [{ label: 'Záznamy hry', to: 'timeline-section' }],
    };
    if (!st.phase) return {
      text: 'Příprava: vyber skript, rozesaď hráče a rozdej role. Pak spusť první noc.',
      acts: [{ label: 'Skript', click: 'script-btn' }, { label: 'Spustit první noc', click: 'next-phase-btn', primary: true }],
    };
    if (isNight()) return {
      text: `Noc ${n()}: projdi noční pořadí shora dolů a hráčům posílej signály. Až skončíš, přepni na den.`,
      acts: [{ label: 'Noční pořadí', to: 'night-order-section' }, { label: 'Signály', to: 'st-tab-signal' }, { label: 'Ráno', click: 'next-phase-btn', primary: true }],
    };
    const alive = (st.players ?? []).filter(p => !p.isDead).length;
    let need; try { need = votesToExecute(); } catch { need = majorityNow(); }
    const live = pendingNomination && !pendingNomination.counted;
    return {
      text: live
        ? 'Probíhá nominace: spusť hlasování a po sečtení ji uzavři nebo označ k popravě.'
        : `Den ${n()}: ${alive} živých, k popravě ${need} hlasů. Nominaci zadáš tlačítkem Nominate nad grimoárem.`,
      acts: [{ label: 'Grimoár', to: 'players-section' }, { label: 'Časovač', to: 'st-tab-timer' }, { label: 'Do noci', click: 'next-phase-btn', primary: !live }],
    };
  }

  function renderGuide() {
    if (VT.view() !== 'st-easy') return;
    const g = guideContent();
    const html = `
      <p class="se-guide-text">${g.text}</p>
      <div class="se-guide-acts">
        ${g.acts.map(a => `<button type="button" class="se-btn${a.primary ? ' primary' : ''}" ${a.to ? `data-to="${a.to}"` : `data-click="${a.click}"`}>${a.label}</button>`).join('')}
        <span class="se-toggles">
          <label class="se-follow" title="Prohodit, zamíchat, otočit, přidat nebo odebrat místa"><input type="checkbox" data-opt="seats" ${seats ? 'checked' : ''} /> Úprava sezení</label>
          <label class="se-follow" title="Nástroje ručičky, triky u stolu, show a další hříčky"><input type="checkbox" data-opt="fun" ${fun ? 'checked' : ''} /> Zábava</label>
        </span>
      </div>`;
    if (html !== lastGuide) { guide.innerHTML = html; lastGuide = html; }
  }

  function applyOptions() {
    const on = VT.view() === 'st-easy';
    document.body.classList.toggle('se-seats', on && seats);
    document.body.classList.toggle('se-fun', on && fun);
  }

  guide.addEventListener('click', (e) => {
    const b = e.target.closest('.se-btn');
    if (!b) return;
    if (b.dataset.click) { document.getElementById(b.dataset.click)?.click(); return; }
    const el = document.getElementById(b.dataset.to);
    if (!el) return;
    const top = el.getBoundingClientRect().top + window.scrollY - (document.querySelector('header')?.offsetHeight ?? 0) - 12;
    window.scrollTo({ top, behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  });
  guide.addEventListener('change', (e) => {
    const opt = e.target.dataset?.opt;
    if (opt === 'seats') { seats = e.target.checked; VT.store.set(SEATS_KEY, seats ? '1' : '0'); }
    else if (opt === 'fun') { fun = e.target.checked; VT.store.set(FUN_KEY, fun ? '1' : '0'); }
    else return;
    lastGuide = '';
    applyOptions(); renderGuide();
  });

  function sync() {
    document.body.classList.toggle('se-on', VT.view() === 'st-easy');
    applyOptions();
    lastGuide = '';
    renderGuide();
  }
  document.addEventListener('companion:view', sync);
  document.addEventListener('companion:render', renderGuide);
  sync();
})();
