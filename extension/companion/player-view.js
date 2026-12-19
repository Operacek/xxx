'use strict';
// ── Player view ─────────────────────────────────────────────────────────────
// One page, laid out like the storyteller's:
//   left    — me: my character, its ability, when I wake, my status, what I
//             can do now, the setup for this player count
//   middle  — the table: everyone in a circle as they sit. Clicking a token
//             puts a character on that seat in botc.app itself (the same
//             SET_PLAYER_PROPERTY the storyteller's circle uses), so it shows
//             in the game at once — for a player it only changes their own
//             screen. The small badge is my private read: ? / good / evil.
//   right   — the day: the vote plan, today's nominations, who may still
//             nominate; at night, who may wake tonight
// Below: the script with every ability, then the notes grid and the logs as
// in the storyteller view.
(() => {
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
  const SCRIPT_OPEN_KEY = 'botc-pw-script-open';

  const root = document.getElementById('pv-root');
  let built = false;
  let scriptQuery = '';
  let scriptTeam = '';
  let nightList = 'first';

  // ── Data helpers ───────────────────────────────────────────────────────────
  const st = () => currentState;
  const players = () => (st()?.players ?? []).filter(Boolean);
  const isDay = () => !!st()?.phase && st().phase % 2 === 0;
  const isNight = () => !!st()?.phase && st().phase % 2 === 1;
  const czPhase = (phase) => !phase ? 'Před hrou' : phase % 2 ? `Noc ${Math.ceil(phase / 2)}` : `Den ${Math.ceil(phase / 2)}`;
  const czOrdinal = (phase, night) => (night
    ? ['První', 'Druhá', 'Třetí', 'Čtvrtá', 'Pátá', 'Šestá', 'Sedmá', 'Osmá', 'Devátá', 'Desátá']
    : ['První', 'Druhý', 'Třetí', 'Čtvrtý', 'Pátý', 'Šestý', 'Sedmý', 'Osmý', 'Devátý', 'Desátý'])[Math.ceil(phase / 2) - 1] ?? `${Math.ceil(phase / 2)}.`;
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
  // A seat's character as this player sees it: what is on the seat in the game
  // (their own role, or one they put there), else a claim noted in the grid.
  const seatRole = (p) => {
    const game = p.roleId ? roleInfo(p.roleId) : null;
    if (game) return { role: game, fromGame: true };
    const meta = metaOf(p);
    const noted = meta.roleId ? roleInfo(meta.roleId) ?? { name: meta.roleName || meta.roleId, team: meta.roleTeam, icon: meta.roleIconUrl } : null;
    return noted ? { role: noted, fromGame: false } : null;
  };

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
  const handSeats = (n) => n === pendingNomination && !n.counted
    ? Object.entries(n.handState ?? {}).filter(([, v]) => v === 1).map(([s]) => Number(s))
    : (n.yesSeats ?? []);
  function neededNow() {
    try { return votesToExecute(); } catch { return majorityNow(); }
  }
  const votesInPlay = () => players().filter(p => !p.isDead || !isVoteless(p)).length;
  const statusLine = (p) => {
    if (!p.isDead) return { cls: 'alive', text: 'Živý' };
    return isVoteless(p) ? { cls: 'spent', text: 'Mrtvý, bez hlasu' } : { cls: 'ghost', text: 'Mrtvý, má duchovní hlas' };
  };
  const token = (role, size = 'md') => {
    if (!role) return `<span class="pw-token pw-token-${size} pw-token-empty" aria-hidden="true">?</span>`;
    return `<span class="pw-token pw-token-${size} team-${role.team}">${role.icon ? `<img src="${esc(role.icon)}" alt="" loading="lazy" />` : `<span>${esc((role.name ?? '?')[0])}</span>`}</span>`;
  };
  const plural = (n, one, few, many) => n === 1 ? one : n >= 2 && n <= 4 ? few : many;
  // Who this player counts as evil: their own read first, else an evil
  // character on the seat. A "good" read overrides an evil token.
  const sideOf = (p) => {
    const read = readOf(p);
    if (read) return read;
    const team = seatRole(p)?.role?.team;
    return team === 'minion' || team === 'demon' ? 'evil' : '';
  };
  const noteOf = (p) => String(metaOf(p).circleNote ?? '');
  // The storyteller's shroud: a dark cloth over the top of a dead player's token.
  const ICON_PENCIL = '<svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"></path></svg>';
  const SHROUD = `<svg class="pw-shroud" viewBox="0 0 60 44" aria-hidden="true"><path class="pw-shroud-cloth" d="M3 3 Q30 -1 57 3 L52 22 Q44 30 30 40 Q16 30 8 22 Z"/><path class="pw-shroud-fold" d="M18 6 L22 30 M30 5 V38 M42 6 L38 30"/></svg>`;
  // Editing seats in the game is safe only for a player: for the storyteller
  // the same change would rewrite the real grimoire for everyone.
  const canEditGame = () => !amIStoryteller();

  function setHtml(el, html) {
    if (el && el._pwHtml !== html) { el.innerHTML = html; el._pwHtml = html; }
  }

  // ── Skeleton (built once, parts updated in place) ─────────────────────────
  function build() {
    if (built) return;
    built = true;
    root.innerHTML = `
      <div class="pw-board">
        <aside class="pw-col pw-col-me" aria-label="Já">
          <div class="pw-me-box"></div>
          <div class="pw-next-box"></div>
          <div class="pw-setup-box"></div>
        </aside>
        <section class="pw-col pw-col-table" aria-label="Stůl">
          <div class="pw-table-hint"></div>
          <div class="pw-circle player-circle"></div>
          <div class="pw-legend">
            <span><i class="pw-lg pw-lg-evil"></i>zlý (tvůj odhad nebo zlá role)</span><span><i class="pw-lg pw-lg-good"></i>dobrý</span>
            <span><i class="pw-lg pw-lg-shroud"></i>mrtvý</span><span><i class="pw-lg pw-lg-vote"></i>má duchovní hlas</span>
          </div>
        </section>
        <aside class="pw-col pw-col-day" aria-label="Den">
          <div id="pv-vote-slot"></div>
          <div class="pw-evil-box"></div>
          <div class="pw-day-box"></div>
          <div class="pw-warn-box"></div>
        </aside>
      </div>
      <details class="pw-script-wrap"${VT.store.get(SCRIPT_OPEN_KEY, '1') === '1' ? ' open' : ''}>
        <summary><span class="pw-script-title">Skript a schopnosti</span></summary>
        <div class="pw-toolbar">
          <input type="search" class="pw-search" placeholder="Hledej roli nebo slovo ze schopnosti…" aria-label="Hledat ve skriptu" />
          <div class="pw-seg pw-teams" role="group" aria-label="Typ role"></div>
          <button type="button" class="pw-link" data-act="jinx" title="Jinxy a pravidla mezi rolemi">Jinxy</button>
        </div>
        <div class="pw-roles"></div>
        <div class="pw-block">
          <h3 class="pw-h">Noční pořadí
            <span class="pw-seg pw-night" role="group" aria-label="Která noc">
              <button type="button" data-night="first">První noc</button><button type="button" data-night="other">Další noci</button>
            </span></h3>
          <ol class="pw-night-list"></ol>
        </div>
      </details>`;
    const search = root.querySelector('.pw-search');
    search.addEventListener('input', () => { scriptQuery = search.value; renderScript(); });
    root.querySelector('.pw-script-wrap').addEventListener('toggle', (e) => VT.store.set(SCRIPT_OPEN_KEY, e.target.open ? '1' : '0'));
    // The existing vote plan (auto-raise / lower your hand) sits on top of the day column.
    const vp = document.getElementById('vote-plan');
    if (vp) root.querySelector('#pv-vote-slot').appendChild(vp);
  }

  // ── Render ───────────────────────────────────────────────────────────────
  function render() {
    if (VT.view() !== 'player') return;
    build();
    const s = st();
    const facts = s ? nominationFacts() : { noms: [], nominated: new Set(), nominators: new Set() };
    setHtml(root.querySelector('.pw-me-box'), s ? meHtml() : '<p class="pw-muted pw-pad">Panel zatím nevidí žádnou hru. Obnov záložku botc.app.</p>');
    setHtml(root.querySelector('.pw-next-box'), s ? nextStepHtml(facts) : '');
    const seated = seatedCount();
    const setup = SETUP[Math.min(15, seated)];
    setHtml(root.querySelector('.pw-setup-box'), setup ? setupHtml(seated, setup) : '');
    setHtml(root.querySelector('.pw-table-hint'), tableHintHtml());
    renderCircle(facts);
    setHtml(root.querySelector('.pw-evil-box'), s ? evilHtml() : '');
    setHtml(root.querySelector('.pw-day-box'), s ? (isNight() ? tonightHtml() : todayHtml(facts)) : '');
    setHtml(root.querySelector('.pw-warn-box'), s ? warningsHtml() : '');
    renderScript();
  }

  function meHtml() {
    const m = me();
    if (amIStoryteller()) return `<div class="pw-me">${token(null, 'lg')}<div class="pw-me-text"><div class="pw-me-name">Jsi vypravěč</div><p class="pw-me-sub">Tady vidíš hru očima hráče. Role na stole se mění v pohledu Vypravěč.</p></div></div>`;
    if (!m) return `<div class="pw-me">${token(null, 'lg')}<div class="pw-me-text"><div class="pw-me-name">Sleduješ hru</div><p class="pw-me-sub">Nesedíš u stolu, takže nemáš roli. Na stůl si přesto můžeš rozkládat své tipy.</p></div></div>`;
    const role = roleInfo(m.roleId);
    const sl = statusLine(m);
    const first = nightIds('first'), other = nightIds('other');
    const wakes = role ? [first.has(role.norm) && 'první noc', other.has(role.norm) && 'každou další noc'].filter(Boolean) : [];
    const bluffs = (st().bluffs ?? []).map(roleInfo).filter(Boolean);
    return `
      <div class="pw-me">${token(role, 'lg')}
        <div class="pw-me-text">
          <div class="pw-me-name">${role ? esc(role.name) : 'Role zatím neznámá'}</div>
          <div class="pw-me-sub">${role ? `${teamName(role.team)} · ` : ''}místo ${m.seat + 1}<br><span class="pw-st-${sl.cls}">${sl.text}</span></div>
        </div>
      </div>
      ${role?.ability ? `<p class="pw-ability">${esc(role.ability)}</p>` : '<p class="pw-ability pw-muted">Jakmile ti vypravěč dá roli, uvidíš tady její schopnost.</p>'}
      ${role ? `<div class="pw-wakes">${wakes.length ? `Budíš se: ${wakes.join(' a ')}` : 'V noci se nebudíš'}</div>` : ''}
      ${bluffs.length ? `<div class="pw-bluffs"><span class="pw-k">Tvoje blafy</span>${bluffs.map(b => `<span class="pw-chip">${token(b, 'xs')}${esc(b.name)}</span>`).join('')}</div>` : ''}`;
  }

  function nextStepHtml(facts) {
    const s = st(), m = me();
    let text = '';
    if (!s.phase) text = 'Hra ještě nezačala. Projdi si skript, ať víš, s čím se dá počítat.';
    else if (isNight()) text = 'Je noc. Až tě vypravěč probudí, sleduj svůj signál. Mezitím si na stůl rozlož, co si o kom myslíš.';
    else if (m && !amIStoryteller()) {
      if (m.isDead && isVoteless(m)) text = 'Jsi mrtvý a duchovní hlas už jsi použil. Dál můžeš mluvit a radit.';
      else if (m.isDead) text = 'Jsi mrtvý: nominovat nemůžeš, ale jednou za hru můžeš hlasovat. Šetři si hlas na důležitou popravu.';
      else if (facts.nominators.has(notesNameOf(m))) text = 'Dnes už jsi nominoval. Hlasovat můžeš u každé nominace.';
      else text = 'Je den. Dnes můžeš jednou nominovat a hlasovat u každé nominace.';
    }
    const stats = s.phase ? `
      <dl class="pw-stats">
        <div><dt>Naživu</dt><dd>${players().filter(p => !p.isDead).length}<small>/${players().length}</small></dd></div>
        <div title="Živí hráči plus mrtví, kterým zbývá duchovní hlas"><dt>Hlasů ve hře</dt><dd>${votesInPlay()}</dd></div>
        ${isDay() ? `<div title="Kolik zvednutých rukou poprava potřebuje"><dt>K popravě</dt><dd>${neededNow()}</dd></div>` : ''}
      </dl>` : '';
    return `${text ? `<p class="pw-next">${text}</p>` : ''}${stats}`;
  }

  function setupHtml(seated, [t, o, mi, d]) {
    const cells = [['townsfolk', t], ['outsider', o], ['minion', mi], ['demon', d]];
    return `
      <h3 class="pw-h">Rozložení pro ${seated} ${plural(seated, 'hráče', 'hráče', 'hráčů')}</h3>
      <div class="pw-setup">${cells.map(([team, n]) => `<div class="team-${team}"><b>${n}</b><span>${n === 1 ? teamName(team) : TEAMS.find(x => x.id === team).many}</span></div>`).join('')}</div>
      <p class="pw-fine">Bez cestovatelů. Některé role rozložení mění (třeba Baron).</p>`;
  }

  function tableHintHtml() {
    if (!st()) return '';
    if (!canEditGame()) return '<p class="pw-hint">Jsi vypravěč: v tomhle pohledu se role na stole nemění, aby ses nedotkl skutečného grimoáru.</p>';
    return '<p class="pw-hint">Žeton: vyber roli (hned se ti ukáže i ve hře, vidíš ji jen ty). Kolečko vpravo nahoře: komu věříš. Tužka vpravo dole: poznámka do kroužku.</p>';
  }

  // ── The circle ───────────────────────────────────────────────────────────
  function renderCircle(facts) {
    const circle = root.querySelector('.pw-circle');
    const ps = players();
    const n = ps.length;
    if (!n) { setHtml(circle, '<p class="pw-muted pw-circle-empty">U stolu zatím nikdo nesedí.</p>'); return; }
    // Same sizing rule as the storyteller's circle: keep neighbours apart.
    const needed = n > 1 ? 100 / (0.84 * Math.sin(Math.PI / n)) : 420;
    circle.style.maxWidth = `${Math.round(Math.max(480, Math.min(860, needed)))}px`;
    const mine = me();
    const nom = pendingNomination;
    const hands = new Set(nom ? handSeats(nom) : []);
    const editable = canEditGame();

    const seats = ps.map((p, idx) => {
      const name = notesNameOf(p);
      const info = seatRole(p);
      const role = info?.role ?? null;
      const read = readOf(p);
      const isMe = p === mine;
      const pos = seatPos(idx, n, SEAT_R);
      const team = role?.team ?? '';
      const side = sideOf(p);
      const tokenTeam = side === 'evil' ? 'demon' : side === 'good' ? 'townsfolk' : team;
      const note = noteOf(p);
      const fill = role?.icon ? ` style="background-image:url('${esc(role.icon)}')"` : '';
      const flags = [facts.nominators.has(name) ? 'nominoval' : '', facts.nominated.has(name) ? 'nominován' : ''].filter(Boolean);
      const sl = statusLine(p);
      void sl;
      const locked = isMe || !editable;
      const tokenTitle = isMe ? 'Tvoje role od vypravěče' : !editable ? (role?.name ?? '') : role ? `${role.name} — klikni pro změnu` : 'Vybrat roli';
      const cls = ['player-seat', 'pw-seat', p.isDead ? 'dead' : '', isMe ? 'pw-me-seat' : '', side ? `pw-side-${side}` : '',
        nom && !nom.counted && p.seat === nom.nomineeSeat ? 'pw-nominee' : ''].filter(Boolean).join(' ');
      return `<div class="${cls}" data-seat="${p.seat}" style="left:${pos.x.toFixed(2)}%;top:${pos.y.toFixed(2)}%">
        <div class="seat-token-wrap">
          <span class="seat-num-badge">${p.seat + 1}</span>
          <button type="button" class="seat-token pw-seat-token ${role ? tokenTeam : 'token-empty'}${info && !info.fromGame ? ' pw-noted' : ''}${locked ? ' pw-locked' : ''}" data-act="role" data-seat="${p.seat}"${fill}
            title="${esc(tokenTitle)}"${locked ? ' aria-disabled="true"' : ''}>${role?.icon ? '' : esc(role ? (role.name ?? '?').slice(0, 1) : (locked ? '?' : '+'))}</button>
          ${isMe ? '' : `<button type="button" class="pw-read-badge read-${read || 'none'}" data-act="read" data-name="${esc(name)}" title="Tvůj odhad: ${read === 'good' ? 'dobrý' : read === 'evil' ? 'zlý' : 'nevím'} — klikni pro změnu" aria-label="Tvůj odhad">${read === 'good' ? '✓' : read === 'evil' ? '✕' : '?'}</button>`}
          ${p.isDead ? SHROUD : ''}
          ${p.isDead && !isVoteless(p) ? '<span class="pw-vote" title="Má ještě duchovní hlas"></span>' : ''}
          <button type="button" class="pw-note-btn${note ? ' has-note' : ''}" data-act="note" data-name="${esc(name)}" title="${note ? 'Upravit poznámku' : 'Přidat poznámku'}" aria-label="Poznámka">${ICON_PENCIL}</button>
          ${hands.has(p.seat) ? `<span class="seat-hand-badge" title="Ruka nahoře">${ICON_SVG.hand}</span>` : ''}
        </div>
        <div class="seat-name-row"><span class="player-name role-name ${tokenTeam}" data-player="${esc(name)}">${esc(dn(p.name ?? name))}</span>${isMe ? '<small class="pw-you">ty</small>' : ''}</div>
        ${role ? `<div class="seat-role-label ${tokenTeam}">${esc(role.name)}${info.fromGame ? '' : ' <small>(pozn.)</small>'}</div>` : ''}
        ${flags.length ? `<div class="pw-seat-flags">${flags.join(' · ')}</div>` : ''}
        ${note ? `<button type="button" class="pw-note" data-act="note" data-name="${esc(name)}" title="${esc(note)}">${esc(note)}</button>` : ''}
      </div>`;
    }).join('');
    setHtml(circle, centerHtml(nom, hands, mine) + seats);
  }

  function centerHtml(nom, hands, mine) {
    const s = st();
    if (nom && !nom.counted) {
      const need = typeof nom.highscore === 'number' ? nom.highscore : neededNow();
      const myHand = mine && hands.has(mine.seat);
      return `<div class="pw-center is-nom">
        <span class="pw-c-small">${esc(dn(nomSeatName(nom, nom.nominatorSeat)))} nominuje</span>
        <span class="pw-c-name">${esc(dn(nomSeatName(nom, nom.nomineeSeat)))}</span>
        <span class="pw-c-count">${hands.size}<small>/${need}</small></span>
        ${mine ? `<span class="pw-c-me${myHand ? ' up' : ''}">${myHand ? 'Tvoje ruka je nahoře' : 'Tvoje ruka je dole'}</span>` : ''}
      </div>`;
    }
    if (!s?.phase) return `<div class="pw-center"><span class="pw-c-phase">Před hrou</span><span class="pw-c-small">${esc(editionName(s) ?? '')}</span></div>`;
    const alive = players().filter(p => !p.isDead).length;
    return `<div class="pw-center ${isNight() ? 'is-night' : 'is-day'}">
      <span class="pw-c-small">${czOrdinal(s.phase, isNight())} ${isNight() ? 'noc' : 'den'}</span>
      <span class="pw-c-phase">${isNight() ? 'Noc' : 'Den'}</span>
      <span class="pw-c-small">${alive} naživu${isDay() ? ` · k popravě ${neededNow()}` : ''}</span>
    </div>`;
  }

  // ── Right column ─────────────────────────────────────────────────────────
  // Everyone this player counts as evil, against how many evil players the
  // setup has. Good ones and the unknown are counted beneath.
  function evilHtml() {
    const ps = players().filter(p => p !== me() || sideOf(p) === 'evil'); // me only if I'm evil myself
    const evil = ps.filter(p => sideOf(p) === 'evil');
    const good = ps.filter(p => sideOf(p) === 'good');
    const unknown = ps.length - evil.length - good.length;
    const setup = SETUP[Math.min(15, seatedCount())];
    const expected = setup ? setup[2] + setup[3] : null;
    const why = (p) => readOf(p) === 'evil' ? 'tvůj odhad' : 'zlá role';
    const rows = evil.map(p => {
      const role = seatRole(p)?.role;
      return `<li data-player="${esc(notesNameOf(p))}">
        <span class="pw-ev-seat">${p.seat + 1}</span>
        ${role ? token(role, 'xs') : '<span class="pw-token pw-token-xs pw-token-empty">?</span>'}
        <span class="pw-ev-name${p.isDead ? ' dead' : ''}">${esc(dn(notesNameOf(p)))}</span>
        <span class="pw-ev-why">${role ? esc(role.name) : why(p)}</span></li>`;
    }).join('');
    return `
      <h3 class="pw-h pw-h-evil">Tým zla podle tebe
        <span class="pw-evil-count${expected !== null && evil.length > expected ? ' over' : ''}" title="Kolik zlých hráčů má hra podle rozložení (bez vlivu rolí jako Baron)">${evil.length}${expected !== null ? `<small>/${expected}</small>` : ''}</span></h3>
      ${rows ? `<ul class="pw-evil-list">${rows}</ul>` : '<p class="pw-muted pw-pad">Zatím nikoho nepodezíráš. Klikni na kolečko u žetonu a dej mu ✕.</p>'}
      <p class="pw-fine">Dobří: ${good.length} · bez odhadu: ${unknown}${expected !== null && evil.length > expected ? ' · podezíráš víc lidí, než kolik je zlých' : ''}</p>`;
  }

  function todayHtml(facts) {
    if (!st().phase) return '';
    const need = neededNow();
    const canNominate = players().filter(p => p.name && !p.isDead && p.team !== 'traveller' && !facts.nominators.has(notesNameOf(p)));
    const canBeNominated = players().filter(p => p.name && !facts.nominated.has(notesNameOf(p)));
    let leader = null;
    for (const n of facts.noms) {
      if (n === pendingNomination && !n.counted) continue;
      const y = handSeats(n).length;
      if (y >= (n.highscore ?? need) && (!leader || y > leader.y)) leader = { n, y };
    }
    const rows = facts.noms.map(n => {
      const y = handSeats(n).length, needN = n.highscore ?? need, isLive = n === pendingNomination && !n.counted;
      const res = isLive ? 'probíhá' : y >= needN ? (leader?.n === n ? 'na popravu' : 'dost hlasů') : 'málo hlasů';
      return `<li class="pw-nom${isLive ? ' live' : ''}${leader?.n === n ? ' lead' : ''}">
        <span class="pw-nom-who">${esc(dn(nomSeatName(n, n.nominatorSeat)))} → <b>${esc(dn(nomSeatName(n, n.nomineeSeat)))}</b></span>
        <span class="pw-nom-n">${y}/${needN}</span><span class="pw-nom-res">${res}</span></li>`;
    }).join('');
    const names = (list) => list.length ? list.map(p => `<span class="pw-name" data-player="${esc(notesNameOf(p))}">${esc(dn(notesNameOf(p)))}</span>`).join('') : '<span class="pw-muted">nikdo</span>';
    return `
      <h3 class="pw-h">${czPhase(st().phase)}: nominace <span class="pw-sub">k popravě ${need} ${plural(need, 'hlas', 'hlasy', 'hlasů')}</span></h3>
      ${rows ? `<ol class="pw-noms">${rows}</ol>` : '<p class="pw-muted pw-pad">Dnes zatím nikdo nikoho nenominoval.</p>'}
      <span class="pw-k">Ještě může nominovat</span><div class="pw-names">${names(canNominate)}</div>
      <span class="pw-k">Ještě nebyl nominován</span><div class="pw-names">${names(canBeNominated)}</div>`;
  }

  function tonightHtml() {
    const which = st().phase === 1 ? 'first' : 'other';
    const onScript = new Set(scriptRoles().map(r => r.norm));
    const list = (which === 'first' ? _nightOrder().firstNight : _nightOrder().otherNight)
      .filter(x => x.id && onScript.has(x.id)).map(x => roleInfo(x.id)).filter(Boolean);
    return `
      <h3 class="pw-h">${czPhase(st().phase)}: kdo se může budit</h3>
      ${list.length ? `<ol class="pw-tonight">${list.map(r => `<li>${token(r, 'xs')}<span class="role-name ${r.team}">${esc(r.name)}</span></li>`).join('')}</ol>`
        : '<p class="pw-muted pw-pad">Skript zatím není načtený.</p>'}
      <p class="pw-fine">Pořadí podle skriptu. Kdo z nich ve hře opravdu je, ví jen vypravěč.</p>`;
  }

  function warningsHtml() {
    const byRole = {};
    for (const p of players()) {
      const info = seatRole(p);
      if (info?.role?.norm) (byRole[info.role.norm] ??= { role: info.role, who: [] }).who.push(notesNameOf(p));
    }
    const scriptIds = new Set(scriptRoles().map(r => r.norm));
    const items = [];
    for (const { role, who } of Object.values(byRole)) {
      if (who.length > 1 && role.team !== 'traveller') items.push(`<li><b>${esc(role.name)}</b> má víc hráčů: ${who.map(esc).join(', ')}</li>`);
      if (scriptIds.size && !scriptIds.has(role.norm) && role.team !== 'traveller') items.push(`<li><b>${esc(role.name)}</b> není ve skriptu (${who.map(esc).join(', ')})</li>`);
    }
    return items.length ? `<h3 class="pw-h">Stojí za pozornost</h3><ul class="pw-warns">${items.join('')}</ul>` : '';
  }

  // ── Script ───────────────────────────────────────────────────────────────
  function renderScript() {
    const roles = scriptRoles();
    const teamsPresent = TEAMS.filter(t => roles.some(r => r.team === t.id));
    setHtml(root.querySelector('.pw-teams'), [['', 'Vše'], ...teamsPresent.map(t => [t.id, t.many])]
      .map(([v, l]) => `<button type="button" data-team="${v}" class="${scriptTeam === v ? 'active' : ''}">${l}</button>`).join(''));
    root.querySelectorAll('[data-night]').forEach(b => b.classList.toggle('active', b.dataset.night === nightList));

    const seatedBy = {};
    for (const p of players()) { const info = seatRole(p); if (info?.role?.norm) (seatedBy[info.role.norm] ??= []).push(notesNameOf(p)); }
    const first = nightIds('first'), other = nightIds('other');
    const q = scriptQuery.trim().toLowerCase();
    const list = roles.filter(r => (!scriptTeam || r.team === scriptTeam)
      && (!q || r.name.toLowerCase().includes(q) || (r.ability ?? '').toLowerCase().includes(q)));
    let html;
    if (!roles.length) html = '<p class="pw-muted pw-pad">Skript zatím není načtený. Jakmile vypravěč vybere skript, objeví se tady.</p>';
    else if (!list.length) html = '<p class="pw-muted pw-pad">Nic neodpovídá hledání.</p>';
    else html = TEAMS.filter(t => list.some(r => r.team === t.id)).map(t => `
      <section class="pw-team team-${t.id}">
        <h3 class="pw-team-h">${t.many} <span>${list.filter(r => r.team === t.id).length}</span></h3>
        <ul>${list.filter(r => r.team === t.id).map(r => {
          const who = seatedBy[r.norm] ?? [];
          const wake = [first.has(r.norm) && '1. noc', other.has(r.norm) && 'další noci'].filter(Boolean);
          return `<li class="pw-role">${token(r, 'sm')}
            <div><div class="pw-role-name">${esc(r.name)}${wake.length ? `<span class="pw-role-wake" title="Kdy se budí">${wake.join(', ')}</span>` : ''}</div>
            <p>${esc(r.ability || 'Popis schopnosti není k dispozici.')}</p>
            ${who.length ? `<div class="pw-role-claims">Na stole: ${who.map(n => `<span class="pw-name" data-player="${esc(n)}">${esc(dn(n))}</span>`).join('')}</div>` : ''}</div></li>`;
        }).join('')}</ul>
      </section>`).join('');
    setHtml(root.querySelector('.pw-roles'), html);

    const onScript = new Set(roles.map(r => r.norm));
    const steps = (nightList === 'first' ? _nightOrder().firstNight : _nightOrder().otherNight).filter(x => !x.id || onScript.has(x.id));
    setHtml(root.querySelector('.pw-night-list'), steps.length && roles.length
      ? steps.map(x => x.id
        ? (() => { const r = roleInfo(x.id); return `<li>${token(r, 'xs')}<span>${esc(r?.name ?? x.id)}</span></li>`; })()
        : `<li class="pw-night-marker">${esc(czMarker(x.label))}</li>`).join('')
      : '<li class="pw-muted">Bez skriptu není co řadit.</li>');
  }
  const czMarker = (l) => ({ Dusk: 'Soumrak', Dawn: 'Svítání', 'Minion Info': 'Přisluhovači se poznají', 'Demon Info & Bluffs': 'Démon se dozví přisluhovače a blafy' }[l] ?? l);

  // ── Actions ──────────────────────────────────────────────────────────────
  function setRead(name, value) {
    playerMeta[name] = { ...(playerMeta[name] ?? {}), alignment: value, alignAuto: false };
    savePlayerMeta(name);
    try { refreshMetaCells(name); refreshPageColors(); } catch { /* notes grid not built yet */ }
    render();
  }
  const READ_CYCLE = { '': 'good', good: 'evil', evil: '' };

  // A short note that shows under the player in the circle. Kept in the
  // player's notes meta (circleNote), next to the role and alignment.
  const QUICK_NOTES = ['Podezřelý', 'Věřím mu', 'Lže', 'Mění claim', 'Hlasuje divně', 'Chrání někoho', 'Info sedí', 'Možný blaf'];
  let notePop = null;
  function openNote(name, anchor) {
    closeNote();
    const p = players().find(x => notesNameOf(x) === name);
    notePop = document.createElement('div');
    notePop.className = 'pw-note-pop';
    notePop.setAttribute('role', 'dialog');
    notePop.setAttribute('aria-label', `Poznámka: ${name}`);
    notePop.innerHTML = `
      <div class="pw-np-head">Poznámka k hráči <b>${esc(dn(name))}</b></div>
      <textarea class="pw-np-text" rows="3" maxlength="120" placeholder="Co si o něm myslíš… (Enter uloží)">${esc(p ? noteOf(p) : '')}</textarea>
      <div class="pw-np-quick">${QUICK_NOTES.map(q => `<button type="button" data-q="${esc(q)}">${esc(q)}</button>`).join('')}</div>
      <div class="pw-np-acts">
        <button type="button" class="pw-np-clear">Smazat</button>
        <button type="button" class="pw-np-save">Uložit</button>
      </div>`;
    document.body.appendChild(notePop);
    const r = anchor.getBoundingClientRect();
    const w = 280;
    notePop.style.left = `${Math.max(8, Math.min(window.innerWidth - w - 8, r.left + r.width / 2 - w / 2))}px`;
    const below = r.bottom + 8;
    notePop.style.top = `${below + 220 > window.innerHeight ? Math.max(8, r.top - 228) : below}px`;
    const ta = notePop.querySelector('textarea');
    ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length);
    const save = (text) => { setNote(name, text); closeNote(); anchor.isConnected && anchor.focus?.(); };
    notePop.addEventListener('click', (e) => {
      const q = e.target.closest('[data-q]');
      if (q) { ta.value = ta.value.trim() ? `${ta.value.trim()}, ${q.dataset.q.toLowerCase()}` : q.dataset.q; ta.focus(); return; }
      if (e.target.closest('.pw-np-save')) save(ta.value);
      if (e.target.closest('.pw-np-clear')) save('');
    });
    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); save(ta.value); }
      if (e.key === 'Escape') { e.preventDefault(); closeNote(); }
    });
    setTimeout(() => document.addEventListener('pointerdown', outside, true), 0);
  }
  function outside(e) { if (notePop && !notePop.contains(e.target)) closeNote(); }
  function closeNote() {
    document.removeEventListener('pointerdown', outside, true);
    notePop?.remove(); notePop = null;
  }
  function setNote(name, text) {
    const value = String(text ?? '').trim().slice(0, 120);
    playerMeta[name] = { ...(playerMeta[name] ?? {}), circleNote: value };
    if (!value) delete playerMeta[name].circleNote;
    savePlayerMeta(name);
    render();
  }

  // Put a character on a seat in botc.app (or clear it). For a player this
  // only changes their own screen; the next state update confirms it.
  function setGameRole(seat, roleId) {
    if (!canEditGame()) return;
    sendBg({ type: 'SET_PLAYER_PROPERTY', seat, property: 'role', roleId: roleId ?? null });
    const p = players().find(x => x.seat === seat);
    if (p) { p.roleId = roleId ?? ''; render(); }
  }

  root.addEventListener('click', (e) => {
    const act = e.target.closest('[data-act]');
    if (act?.dataset.act === 'jinx') { document.getElementById('interactions-btn')?.click(); return; }
    if (act?.dataset.act === 'note') { openNote(act.dataset.name, act); return; }
    if (act?.dataset.act === 'read') {
      const name = act.dataset.name;
      const p = players().find(x => notesNameOf(x) === name);
      setRead(name, READ_CYCLE[p ? readOf(p) : '']);
      return;
    }
    if (act?.dataset.act === 'role') {
      if (act.getAttribute('aria-disabled') === 'true') return;
      const seat = Number(act.dataset.seat);
      const p = players().find(x => x.seat === seat);
      openListPicker(act, roleListItems(), (roleId) => setGameRole(seat, roleId),
        { placeholder: 'Hledej roli…', activeValue: p?.roleId, clearLabel: 'Smazat', onClear: () => setGameRole(seat, null) });
      return;
    }
    const t = e.target.closest('[data-team]');
    if (t) { scriptTeam = t.dataset.team; renderScript(); return; }
    const nb = e.target.closest('[data-night]');
    if (nb) { nightList = nb.dataset.night; renderScript(); }
  });

  // ── Wiring ───────────────────────────────────────────────────────────────
  function sync() {
    const on = VT.view() === 'player';
    document.body.classList.toggle('pv-on', on);
    const vp = document.getElementById('vote-plan');
    if (!on) closeNote();
    if (on) {
      render();
      if (vp && !root.contains(vp)) root.querySelector('#pv-vote-slot')?.appendChild(vp);
    } else if (vp && root.contains(vp)) root.after(vp); // back where the other views expect it
  }
  document.addEventListener('companion:view', sync);
  document.addEventListener('companion:render', render);
  sync();
})();
