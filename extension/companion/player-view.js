'use strict';
// ── Player view ─────────────────────────────────────────────────────────────
// What a player needs during a game, one question per tab:
//   Přehled    — who am I, what phase is it, what can I do right now
//   Hráči      — everyone at the table: alive / dead / vote, what they claim,
//                what I think of them, who has nominated today
//   Skript     — every character on the script with its ability, the setup
//                for this player count, and when each one wakes
//   Hlasování  — today's nominations, then the full log
//   Poznámky   — the existing per-phase notes grid
//   Deník      — timeline, conversations, messages
// Claims and reads are the same playerMeta the notes grid's Role / Align
// columns use, so both stay in step. Nothing here is sent to the game.
(() => {
  const TAB_KEY = 'botc-pw-tab';
  const I = VT.icon;
  const TABS = [
    { id: 'prehled', label: 'Přehled', icon: I('<path d="M3 11.5 12 4l9 7.5"></path><path d="M5 10v10h14V10"></path>') },
    { id: 'hraci', label: 'Hráči', icon: I('<circle cx="9" cy="8" r="3.5"></circle><path d="M2.5 20a6.5 6.5 0 0 1 13 0"></path><path d="M16 4.6a3.5 3.5 0 0 1 0 6.8M18.5 14.2A6.5 6.5 0 0 1 21.5 20"></path>') },
    { id: 'skript', label: 'Skript', icon: I('<path d="M4 4h12a3 3 0 0 1 3 3v13H7a3 3 0 0 1-3-3z"></path><path d="M8 9h7M8 13h7"></path>') },
    { id: 'hlasovani', label: 'Hlasování', icon: I('<path d="M18 11V6a2 2 0 0 0-4 0v5M14 10V4a2 2 0 0 0-4 0v6M10 10.5V6a2 2 0 0 0-4 0v8"></path><path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-6-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15"></path>') },
    { id: 'poznamky', label: 'Poznámky', icon: I('<path d="M12 20h9"></path><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"></path>') },
    { id: 'denik', label: 'Deník', icon: I('<circle cx="12" cy="12" r="9"></circle><path d="M12 7v5l3 2"></path>') },
  ];
  const SECTIONS = {
    prehled: [], hraci: [], skript: [],
    hlasovani: ['nominations-section'],
    poznamky: ['notes-section'],
    denik: ['timeline-section', 'chats-section', 'messages-section', 'ws-section'],
  };

  // Official setup per number of seated players (travellers don't count).
  const SETUP = {
    5: [3, 0, 1, 1], 6: [3, 1, 1, 1], 7: [5, 0, 1, 1], 8: [5, 1, 1, 1], 9: [5, 2, 1, 1],
    10: [7, 0, 2, 1], 11: [7, 1, 2, 1], 12: [7, 2, 2, 1], 13: [9, 0, 3, 1], 14: [9, 1, 3, 1], 15: [9, 2, 3, 1],
  };
  const TEAMS = [
    { id: 'townsfolk', one: 'Měšťan', many: 'Měšťané' },
    { id: 'outsider', one: 'Cizinec', many: 'Cizinci' },
    { id: 'minion', one: 'Přisluhovač', many: 'Přisluhovači' },
    { id: 'demon', one: 'Démon', many: 'Démoni' },
    { id: 'traveller', one: 'Cestovatel', many: 'Cestovatelé' },
    { id: 'fabled', one: 'Bájná postava', many: 'Bájné postavy' },
  ];
  const teamName = (t) => TEAMS.find(x => x.id === t)?.one ?? '';

  const root = document.getElementById('pv-root');
  const live = document.getElementById('pv-live');
  const nav = VT.buildNav(document.getElementById('pv-nav'), TABS, (id) => setTab(id, true));
  let tab = VT.store.get(TAB_KEY, 'prehled');
  if (!TABS.some(t => t.id === tab)) tab = 'prehled';

  // UI state that must survive re-renders.
  let playerFilter = 'all';     // all | alive | dead | evil | unknown
  let scriptQuery = '';
  let scriptTeam = '';          // '' = all teams
  let nightList = 'first';      // first | other
  let lastHtml = null;

  // ── Data helpers ───────────────────────────────────────────────────────────
  const st = () => currentState;
  const players = () => (st()?.players ?? []).filter(p => p);
  const isDay = () => !!st()?.phase && st().phase % 2 === 0;
  const isNight = () => !!st()?.phase && st().phase % 2 === 1;
  const czPhase = (phase) => !phase ? 'Před hrou' : phase % 2 ? `Noc ${Math.ceil(phase / 2)}` : `Den ${Math.ceil(phase / 2)}`;
  const me = () => {
    const id = st()?.myUserId;
    return id ? players().find(p => p.id && String(p.id) === String(id)) ?? null : null;
  };
  const roleInfo = (id) => {
    if (!id) return null;
    const norm = _normalizeId(id);
    const bundled = _roles().find(r => r.id === norm);
    const onScript = (st()?.roles ?? []).find(r => r.id === id || _normalizeId(r.id) === norm);
    if (!bundled && !onScript) return null;
    const r = { ...(bundled ?? {}), ...(onScript ?? {}) };
    r.name = r.name || bundled?.name || id;
    r.team = r.team || bundled?.team || '';
    r.ability = r.ability || bundled?.ability || '';
    r.icon = _iconUrl(r);
    r.norm = norm;
    return r;
  };
  const metaOf = (p) => playerMeta[notesNameOf(p)] ?? {};
  const readOf = (p) => {
    const a = metaOf(p).alignment;
    return a === 'good' || a === 'evil' ? a : '';
  };
  const nightIds = (which) => new Set((which === 'first' ? _nightOrder().firstNight : _nightOrder().otherNight)
    .filter(x => x.id).map(x => x.id));
  const scriptRoles = () => (st()?.roles ?? []).map(r => roleInfo(r.id)).filter(Boolean);
  const seatedCount = () => players().filter(p => p.team !== 'traveller').length;

  function todaysNominations() {
    if (!isDay()) return [];
    const label = phaseLabel(st().phase);
    const all = pendingNomination ? [...allNominations, pendingNomination] : allNominations;
    return all.filter(n => gamePhaseAt(n.ts) === label);
  }
  function nominationFacts() {
    const noms = todaysNominations();
    const nominated = new Set(), nominators = new Set();
    for (const n of noms) {
      nominators.add(nomSeatName(n, n.nominatorSeat));
      nominated.add(nomSeatName(n, n.nomineeSeat));
    }
    return { noms, nominated, nominators };
  }
  const yesCount = (n) => {
    const seats = n === pendingNomination && !n.counted
      ? Object.entries(n.handState ?? {}).filter(([, v]) => v === 1).map(([s]) => s)
      : (n.yesSeats ?? []);
    return seats.length;
  };
  function neededNow() {
    try { return votesToExecute(); } catch { return majorityNow(); }
  }
  const votesInPlay = () => players().filter(p => !p.isDead || !isVoteless(p)).length;

  const token = (role, size = 'md') => {
    if (!role) return `<span class="pw-token pw-token-${size} pw-token-empty" aria-hidden="true">?</span>`;
    return `<span class="pw-token pw-token-${size} team-${role.team}">${role.icon ? `<img src="${esc(role.icon)}" alt="" loading="lazy" />` : `<span>${esc((role.name ?? '?')[0])}</span>`}</span>`;
  };
  const statusLine = (p) => {
    if (!p.isDead) return { cls: 'alive', text: 'Živý' };
    return isVoteless(p) ? { cls: 'spent', text: 'Mrtvý, bez hlasu' } : { cls: 'ghost', text: 'Mrtvý, má hlas' };
  };

  // ── Tabs ─────────────────────────────────────────────────────────────────
  function setTab(id, focusTop) {
    tab = id;
    VT.store.set(TAB_KEY, id);
    nav.set(id);
    document.body.dataset.pvTab = id;
    if (VT.view() === 'player') VT.showOnly(SECTIONS[id]);
    render();
    if (focusTop) window.scrollTo({ top: 0 });
  }

  // ── Render ───────────────────────────────────────────────────────────────
  function render() {
    if (VT.view() !== 'player') return;
    renderLive();
    const s = st();
    if (!s) {
      parkVotePlan(); lastHtml = null;
      root.innerHTML = `<div class="pw-empty"><p>Panel zatím nevidí žádnou hru.</p><p class="pw-sub">Otevři nebo obnov záložku botc.app a připoj se ke hře.</p></div>`;
      return;
    }
    const facts = nominationFacts();
    nav.badge('hlasovani', facts.noms.length ? String(facts.noms.length) : '');

    // Rebuild only when something changed, so focus and scroll stay put
    // (the vote plan's inputs sit inside Přehled).
    const put = (html) => {
      if (html === lastHtml && root.dataset.tab === tab) return;
      parkVotePlan();
      root.innerHTML = html;
      lastHtml = html;
      root.dataset.tab = tab;
    };
    if (tab === 'prehled') put(overviewHtml(facts));
    else if (tab === 'hraci') { lastHtml = null; root.dataset.tab = tab; renderPlayersTab(facts); }
    else if (tab === 'skript') { lastHtml = null; root.dataset.tab = tab; renderScriptTab(); }
    else if (tab === 'hlasovani') put(todayHtml(facts, true));
    else put(tab === 'poznamky'
      ? `<p class="pw-hint">Klikni do buňky a zapiš, co se v té fázi stalo. Sloupce Role a Odhad jsou stejné jako na záložce Hráči.</p>`
      : '');
    placeVotePlan();
  }

  // The existing "vote plan" (auto-raise / lower your hand) lives on Přehled.
  // It must never be inside root while root is rebuilt, or companion.js loses it.
  function parkVotePlan() {
    const vp = document.getElementById('vote-plan');
    if (vp && root.contains(vp)) root.after(vp);
  }
  function placeVotePlan() {
    const vp = document.getElementById('vote-plan');
    const slot = document.getElementById('pv-vote-slot');
    if (vp && slot && vp.parentElement !== slot) slot.appendChild(vp);
    if (vp) vp.classList.toggle('vt-off', tab !== 'prehled');
  }

  // A nomination is on the floor: show it on every tab.
  function renderLive() {
    const n = pendingNomination;
    if (!n || n.counted || VT.view() !== 'player') { live.hidden = true; live.innerHTML = ''; return; }
    const nominator = nomSeatName(n, n.nominatorSeat), nominee = nomSeatName(n, n.nomineeSeat);
    const yes = yesCount(n), need = n.highscore ?? neededNow();
    const mine = me();
    const myHand = mine && (n.handState ?? {})[mine.seat] === 1;
    live.hidden = false;
    live.innerHTML = `
      <span class="pv-live-dot" aria-hidden="true"></span>
      <span class="pv-live-text"><b>${esc(dn(nominator))}</b> nominuje <b>${esc(dn(nominee))}</b></span>
      <span class="pv-live-count" title="Zvednuté ruce / potřeba k popravě">${yes}<span>/${need}</span></span>
      ${mine ? `<span class="pv-live-me ${myHand ? 'up' : ''}">${myHand ? 'Tvoje ruka je nahoře' : 'Tvoje ruka je dole'}</span>` : ''}
      ${tab !== 'prehled' ? '<button type="button" class="pw-link" data-go="prehled">Plán hlasu</button>' : ''}`;
  }

  // ── Přehled ──────────────────────────────────────────────────────────────
  function overviewHtml(facts) {
    const s = st();
    const m = me();
    const role = m && !amIStoryteller() ? roleInfo(m.roleId) : null;
    const alive = players().filter(p => !p.isDead).length;
    const total = players().length;
    const seated = seatedCount();
    const setup = SETUP[Math.min(15, seated)];
    const firstIds = nightIds('first'), otherIds = nightIds('other');
    const wakes = role ? [firstIds.has(role.norm) && 'první noc', otherIds.has(role.norm) && 'každou další noc'].filter(Boolean) : [];

    let who;
    if (amIStoryteller()) who = `<div class="pw-me-name">Jsi vypravěč</div><div class="pw-me-sub">Nástroje najdeš v pohledu Vypravěč.</div>`;
    else if (!m) who = `<div class="pw-me-name">Sleduješ hru</div><div class="pw-me-sub">Nesedíš u stolu, takže nevidíš žádnou roli.</div>`;
    else {
      const sl = statusLine(m);
      who = `
        <div class="pw-me-name">${role ? esc(role.name) : 'Role zatím neznámá'}</div>
        <div class="pw-me-sub">${role ? `${teamName(role.team)} · ` : ''}místo ${m.seat + 1} · <span class="pw-st pw-st-${sl.cls}">${sl.text}</span></div>
        ${role?.ability ? `<p class="pw-ability">${esc(role.ability)}</p>` : `<p class="pw-ability pw-muted">Jakmile ti vypravěč dá roli, uvidíš tady její schopnost.</p>`}
        ${role ? `<div class="pw-wakes">${wakes.length ? `Budíš se: ${wakes.join(' a ')}` : 'V noci se nebudíš'}</div>` : ''}`;
    }

    const bluffs = (s.bluffs ?? []).map(roleInfo).filter(Boolean);
    const bluffHtml = bluffs.length && !amIStoryteller() ? `
      <div class="pw-bluffs"><span class="pw-k">Tvoje blafy</span>
        ${bluffs.map(b => `<span class="pw-chip">${token(b, 'xs')}${esc(b.name)}</span>`).join('')}</div>` : '';

    const cells = [
      { k: 'Naživu', v: `${alive}<small>/${total}</small>` },
      { k: 'Hlasů ve hře', v: votesInPlay(), t: 'Živí hráči plus mrtví, kterým zbývá duchovní hlas' },
      isDay() ? { k: 'K popravě', v: neededNow(), t: 'Kolik zvednutých rukou poprava potřebuje' } : null,
    ].filter(Boolean);

    return `
      <section class="pw-hero">
        <div class="pw-hero-me">${token(role, 'lg')}<div class="pw-me">${who}${bluffHtml}</div></div>
        <div class="pw-hero-game">
          <div class="pw-phase ${isNight() ? 'night' : isDay() ? 'day' : ''}">${czPhase(s.phase)}</div>
          <div class="pw-edition">${esc(editionName(s) ?? '')}</div>
          <dl class="pw-stats">${cells.map(c => `<div${c.t ? ` title="${esc(c.t)}"` : ''}><dt>${c.k}</dt><dd>${c.v}</dd></div>`).join('')}</dl>
        </div>
      </section>
      <div id="pv-vote-slot"></div>
      ${nextStepHtml(m, facts)}
      ${setup ? setupHtml(seated, setup) : ''}
      ${isDay() ? todayHtml(facts, false) : ''}
      ${recentHtml()}`;
  }

  // One sentence on what this player can do right now.
  function nextStepHtml(m, facts) {
    const s = st();
    let text, action = '';
    if (!s.isRunning && !s.phase) { text = 'Hra ještě nezačala. Projdi si skript, ať víš, s čím se dá počítat.'; action = '<button type="button" class="pw-btn" data-go="skript">Otevřít skript</button>'; }
    else if (isNight()) { text = 'Je noc. Až tě vypravěč probudí, sleduj svůj signál. Mezitím si zapiš, co víš.'; action = '<button type="button" class="pw-btn" data-go="poznamky">Zapsat poznámky</button>'; }
    else if (isDay() && m && !amIStoryteller()) {
      const name = notesNameOf(m);
      if (m.isDead && isVoteless(m)) text = 'Jsi mrtvý a duchovní hlas už jsi použil. Dál můžeš mluvit a radit.';
      else if (m.isDead) text = 'Jsi mrtvý: nominovat už nemůžeš, ale jednou za hru můžeš hlasovat. Šetři si hlas na důležitou popravu.';
      else if (facts.nominators.has(name)) text = 'Dnes už jsi nominoval. Můžeš ale hlasovat u každé nominace.';
      else text = 'Je den. Dnes můžeš jednou nominovat a hlasovat u každé nominace.';
      action = '<button type="button" class="pw-btn" data-go="hraci">Projít hráče</button>';
    } else return '';
    return `<div class="pw-next"><p>${text}</p>${action}</div>`;
  }

  function setupHtml(seated, [t, o, mi, d]) {
    const row = [['townsfolk', t], ['outsider', o], ['minion', mi], ['demon', d]];
    return `
      <section class="pw-block">
        <h3 class="pw-h">Rozložení pro ${seated} ${seated < 5 ? 'hráče' : 'hráčů'} <span class="pw-sub">bez cestovatelů, některé role ho mění</span></h3>
        <div class="pw-setup">${row.map(([team, n]) => `<div class="pw-setup-cell team-${team}"><b>${n}</b><span>${n === 1 ? teamName(team) : TEAMS.find(x => x.id === team).many}</span></div>`).join('')}</div>
      </section>`;
  }

  // Today's nominations + who may still nominate / be nominated.
  function todayHtml(facts, full) {
    if (!isDay()) return full ? `<p class="pw-hint">V noci se nenominuje. Celou historii nominací najdeš níž.</p>` : '';
    const need = neededNow();
    const alivePlayers = players().filter(p => p.name && !p.isDead && p.team !== 'traveller');
    const canNominate = alivePlayers.filter(p => !facts.nominators.has(notesNameOf(p)));
    const canBeNominated = players().filter(p => p.name && !facts.nominated.has(notesNameOf(p)));
    let leader = null;
    for (const n of facts.noms) {
      if (n === pendingNomination && !n.counted) continue;
      const y = yesCount(n);
      if (y >= (n.highscore ?? need) && (!leader || y > leader.y)) leader = { n, y };
    }
    const rows = facts.noms.map(n => {
      const y = yesCount(n), needN = n.highscore ?? need, isLive = n === pendingNomination && !n.counted;
      const res = isLive ? 'probíhá' : y >= needN ? (leader?.n === n ? 'na popravu' : 'dost hlasů') : 'málo hlasů';
      return `<li class="pw-nom ${isLive ? 'live' : ''} ${leader?.n === n ? 'lead' : ''}">
        <span class="pw-nom-who"><b>${esc(dn(nomSeatName(n, n.nominatorSeat)))}</b> → <b>${esc(dn(nomSeatName(n, n.nomineeSeat)))}</b></span>
        <span class="pw-nom-n">${y}/${needN}</span><span class="pw-nom-res">${res}</span></li>`;
    }).join('');
    const names = (list) => list.length ? list.map(p => `<span class="pw-name">${esc(dn(notesNameOf(p)))}</span>`).join('') : '<span class="pw-muted">nikdo</span>';
    return `
      <section class="pw-block">
        <h3 class="pw-h">${czPhase(st().phase)}: nominace <span class="pw-sub">k popravě ${need} ${need === 1 ? 'hlas' : need < 5 ? 'hlasy' : 'hlasů'}</span></h3>
        ${rows ? `<ol class="pw-noms">${rows}</ol>` : '<p class="pw-muted pw-pad">Dnes zatím nikdo nikoho nenominoval.</p>'}
        <div class="pw-who">
          <div><span class="pw-k">Ještě může nominovat</span><div class="pw-names">${names(canNominate)}</div></div>
          <div><span class="pw-k">Ještě nebyl nominován</span><div class="pw-names">${names(canBeNominated)}</div></div>
        </div>
      </section>`;
  }

  function recentHtml() {
    const evs = fullTimeline.filter(e => e.type === 'death' || e.type === 'revive' || e.type === 'ghostvote').slice(-6).reverse();
    if (!evs.length) return '';
    const txt = (e) => e.type === 'revive' ? 'ožil' : e.type === 'ghostvote' ? 'použil duchovní hlas' : 'zemřel';
    return `
      <section class="pw-block">
        <h3 class="pw-h">Poslední události <button type="button" class="pw-link" data-go="denik">Celý deník</button></h3>
        <ul class="pw-recent">${evs.map(e => `<li class="ev-${e.type}"><span class="pw-name">${esc(dn(e.name))}</span> ${txt(e)}<span class="pw-when">${esc(czLabel(gamePhaseAt(e.ts)))}</span></li>`).join('')}</ul>
      </section>`;
  }
  const czLabel = (l) => String(l).replace(/^Night/, 'Noc').replace(/^Day/, 'Den').replace('Game started', 'Začátek');

  // ── Hráči ────────────────────────────────────────────────────────────────
  function renderPlayersTab(facts) {
    if (!root.querySelector('#pw-players')) {
      parkVotePlan();
      root.innerHTML = `
        <div id="pw-players" class="pw-block">
          <div class="pw-toolbar">
            <div class="pw-seg" role="group" aria-label="Filtr hráčů">
              ${[['all', 'Všichni'], ['alive', 'Živí'], ['dead', 'Mrtví'], ['evil', 'Podezřelí'], ['unknown', 'Bez odhadu']]
                .map(([v, l]) => `<button type="button" data-filter="${v}">${l}</button>`).join('')}
            </div>
            <span class="pw-tally"></span>
          </div>
          <p class="pw-hint">Role je to, co o sobě hráč tvrdí. Odhad je jen tvůj — nikdo jiný ho nevidí.</p>
          <ul class="pw-plist" aria-label="Hráči u stolu"></ul>
        </div>`;
    }
    root.querySelectorAll('[data-filter]').forEach(b => b.classList.toggle('active', b.dataset.filter === playerFilter));

    const all = players();
    const claims = {};
    for (const p of all) { const r = metaOf(p).roleId; if (r) (claims[r] ??= []).push(p); }
    const scriptIds = new Set((st()?.roles ?? []).map(r => _normalizeId(r.id)));
    const mine = me();

    const shown = all.filter(p => {
      if (playerFilter === 'alive') return !p.isDead;
      if (playerFilter === 'dead') return p.isDead;
      if (playerFilter === 'evil') return readOf(p) === 'evil';
      if (playerFilter === 'unknown') return !readOf(p) && p !== mine;
      return true;
    });
    const g = all.filter(p => readOf(p) === 'good').length, e = all.filter(p => readOf(p) === 'evil').length;
    root.querySelector('.pw-tally').textContent = `Tvůj odhad: ${g} dobří, ${e} zlí, ${all.length - g - e} nevíš`;

    setHtml(root.querySelector('.pw-plist'), shown.map(p => {
      const name = notesNameOf(p);
      const meta = metaOf(p);
      const claim = meta.roleId ? roleInfo(meta.roleId) ?? { name: meta.roleName || meta.roleId, team: meta.roleTeam } : null;
      const sl = statusLine(p);
      const read = readOf(p);
      const isMe = p === mine;
      const warns = [];
      if (claim && (claims[meta.roleId]?.length ?? 0) > 1) warns.push(`<span class="pw-warn" title="Tuhle roli tvrdí víc hráčů: ${esc(claims[meta.roleId].map(notesNameOf).join(', '))}">dvojí claim</span>`);
      if (claim && scriptIds.size && !scriptIds.has(_normalizeId(meta.roleId)) && claim.team !== 'traveller') warns.push('<span class="pw-warn" title="Tahle role ve skriptu není">mimo skript</span>');
      const flags = [
        facts.nominators.has(name) ? '<span class="pw-flag" title="Dnes už nominoval">nominoval</span>' : '',
        facts.nominated.has(name) ? '<span class="pw-flag" title="Dnes už byl nominován">nominován</span>' : '',
      ].join('');
      return `<li class="pw-p ${p.isDead ? 'dead' : ''} ${read ? `read-${read}` : ''} ${isMe ? 'me' : ''}" data-name="${esc(name)}">
        <span class="pw-seat" aria-label="Místo ${p.seat + 1}">${p.seat + 1}</span>
        <span class="pw-life pw-life-${sl.cls}" title="${sl.text}" aria-label="${sl.text}"></span>
        <span class="pw-pmain">
          <button type="button" class="pw-pname" data-act="timeline" title="Všechno, co tenhle hráč ve hře udělal">${esc(dn(p.name ?? name))}${isMe ? ' <small>(ty)</small>' : ''}</button>
          <span class="pw-pflags">${flags}${warns.join('')}</span>
        </span>
        <button type="button" class="pw-claim ${claim ? `team-${claim.team}` : 'empty'}" data-act="claim" title="Co hráč o sobě tvrdí">
          ${claim ? `${token(claim, 'xs')}<span>${esc(claim.name)}</span>` : '<span>+ role</span>'}
        </button>
        <span class="pw-read" role="group" aria-label="Tvůj odhad">
          <button type="button" data-read="good" class="${read === 'good' ? 'on' : ''}" title="Myslím, že je dobrý">Dobrý</button>
          <button type="button" data-read="" class="${!read ? 'on' : ''}" title="Nevím">?</button>
          <button type="button" data-read="evil" class="${read === 'evil' ? 'on' : ''}" title="Myslím, že je zlý">Zlý</button>
        </span>
      </li>`;
    }).join('') || '<li class="pw-muted pw-pad">Nikdo tomu filtru neodpovídá.</li>');
  }
  function setHtml(el, html) {
    if (el && el._pvHtml !== html) { el.innerHTML = html; el._pvHtml = html; }
  }

  function setRead(name, value) {
    playerMeta[name] = { ...(playerMeta[name] ?? {}), alignment: value, alignAuto: false };
    savePlayerMeta(name);
    try { refreshMetaCells(name); refreshPageColors(); } catch { /* notes grid not built yet */ }
    lastNotesKey = null;
    render();
  }

  // ── Skript ───────────────────────────────────────────────────────────────
  function renderScriptTab() {
    if (!root.querySelector('#pw-script')) {
      parkVotePlan();
      root.innerHTML = `
        <div id="pw-script">
          <div class="pw-toolbar pw-sticky">
            <input type="search" class="pw-search" placeholder="Hledej roli nebo slovo ze schopnosti…" aria-label="Hledat ve skriptu" />
            <div class="pw-seg pw-teams" role="group" aria-label="Typ role"></div>
            <button type="button" class="pw-link" data-act="jinx" title="Jinxy a pravidla mezi rolemi">Jinxy</button>
          </div>
          <div class="pw-roles"></div>
          <section class="pw-block">
            <h3 class="pw-h">Noční pořadí
              <span class="pw-seg pw-night" role="group" aria-label="Která noc">
                <button type="button" data-night="first">První noc</button><button type="button" data-night="other">Další noci</button>
              </span></h3>
            <ol class="pw-night-list"></ol>
          </section>
        </div>`;
      const search = root.querySelector('.pw-search');
      search.value = scriptQuery;
      search.addEventListener('input', () => { scriptQuery = search.value; renderScriptTab(); });
    }
    const roles = scriptRoles();
    const teamsPresent = TEAMS.filter(t => roles.some(r => r.team === t.id));
    root.querySelector('.pw-teams').innerHTML = [['', 'Vše'], ...teamsPresent.map(t => [t.id, t.many])]
      .map(([v, l]) => `<button type="button" data-team="${v}" class="${scriptTeam === v ? 'active' : ''}">${l}</button>`).join('');
    root.querySelectorAll('[data-night]').forEach(b => b.classList.toggle('active', b.dataset.night === nightList));

    const claimers = {};
    for (const p of players()) { const r = metaOf(p).roleId; if (r) (claimers[_normalizeId(r)] ??= []).push(notesNameOf(p)); }
    const first = nightIds('first'), other = nightIds('other');
    const q = scriptQuery.trim().toLowerCase();
    const list = roles.filter(r => (!scriptTeam || r.team === scriptTeam)
      && (!q || r.name.toLowerCase().includes(q) || (r.ability ?? '').toLowerCase().includes(q)));

    const box = root.querySelector('.pw-roles');
    let boxHtml;
    if (!roles.length) boxHtml = '<p class="pw-muted pw-pad">Skript zatím není načtený. Jakmile vypravěč vybere skript, objeví se tady.</p>';
    else if (!list.length) boxHtml = '<p class="pw-muted pw-pad">Nic neodpovídá hledání.</p>';
    else {
      boxHtml = TEAMS.filter(t => list.some(r => r.team === t.id)).map(t => `
        <section class="pw-team team-${t.id}">
          <h3 class="pw-team-h">${t.many} <span>${list.filter(r => r.team === t.id).length}</span></h3>
          <ul>${list.filter(r => r.team === t.id).map(r => {
            const who = claimers[r.norm] ?? [];
            const wake = [first.has(r.norm) && '1. noc', other.has(r.norm) && 'další noci'].filter(Boolean);
            return `<li class="pw-role">${token(r, 'sm')}
              <div><div class="pw-role-name">${esc(r.name)}${wake.length ? `<span class="pw-role-wake" title="Kdy se budí">${wake.join(', ')}</span>` : ''}</div>
              <p>${esc(r.ability || 'Popis schopnosti není k dispozici.')}</p>
              ${who.length ? `<div class="pw-role-claims">Tvrdí: ${who.map(n => `<span class="pw-name">${esc(dn(n))}</span>`).join('')}</div>` : ''}</div></li>`;
          }).join('')}</ul>
        </section>`).join('');
    }
    setHtml(box, boxHtml);

    const order = (nightList === 'first' ? _nightOrder().firstNight : _nightOrder().otherNight);
    const onScript = new Set(roles.map(r => r.norm));
    // Markers (Dusk, Minion info…) are steps of their own and always stay.
    const steps = order.filter(x => !x.id || onScript.has(x.id));
    setHtml(root.querySelector('.pw-night-list'), steps.length && roles.length
      ? steps.map(x => x.id
        ? (() => { const r = roleInfo(x.id); return `<li>${token(r, 'xs')}<span>${esc(r?.name ?? x.id)}</span></li>`; })()
        : `<li class="pw-night-marker">${esc(czMarker(x.label))}</li>`).join('')
      : '<li class="pw-muted">Bez skriptu není co řadit.</li>');
  }
  const czMarker = (l) => ({ Dusk: 'Soumrak', Dawn: 'Svítání', 'Minion Info': 'Přisluhovači se poznají', 'Demon Info & Bluffs': 'Démon se dozví přisluhovače a blafy' }[l] ?? l);

  // ── Events ───────────────────────────────────────────────────────────────
  function onClick(e) {
    const go = e.target.closest('[data-go]');
    if (go) { setTab(go.dataset.go, true); return; }
    const f = e.target.closest('[data-filter]');
    if (f) { playerFilter = f.dataset.filter; render(); return; }
    const t = e.target.closest('[data-team]');
    if (t) { scriptTeam = t.dataset.team; renderScriptTab(); return; }
    const n = e.target.closest('[data-night]');
    if (n) { nightList = n.dataset.night; renderScriptTab(); return; }
    const act = e.target.closest('[data-act]');
    if (act?.dataset.act === 'jinx') { document.getElementById('interactions-btn')?.click(); return; }
    const row = e.target.closest('.pw-p');
    if (!row) return;
    const name = row.dataset.name;
    const r = e.target.closest('[data-read]');
    if (r) { setRead(name, r.dataset.read); return; }
    if (act?.dataset.act === 'claim') {
      // The notes grid's role picker: same playerMeta, same list of roles.
      openRolePopover(name, act);
      return;
    }
    if (act?.dataset.act === 'timeline') openPlayerTimeline(name);
  }
  root.addEventListener('click', onClick);
  live.addEventListener('click', onClick);

  // ── Wiring ───────────────────────────────────────────────────────────────
  function sync() {
    const on = VT.view() === 'player';
    document.body.classList.toggle('pw-on', on);
    if (on) setTab(tab, false);
    else {
      live.hidden = true;
      parkVotePlan();
      document.getElementById('vote-plan')?.classList.remove('vt-off');
      delete document.body.dataset.pvTab;
    }
  }
  document.addEventListener('companion:view', sync);
  document.addEventListener('companion:render', render);
  // Claims picked in the notes grid's picker don't fire a render: refresh
  // whenever a picker closes while the player list is up.
  const afterPicker = (e) => {
    if (VT.view() === 'player' && (tab === 'hraci' || tab === 'skript') && e.target.closest?.('#list-picker')) setTimeout(render, 30);
  };
  document.addEventListener('click', afterPicker);
  document.addEventListener('keydown', (e) => { if (e.key === 'Enter') afterPicker(e); });
  sync();
})();
