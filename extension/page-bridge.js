// Registered in the manifest as a MAIN-world content script at document_start,
// so it runs in the page context before any page script — guaranteeing the
// WebSocket hook is in place before botc.app opens its connection.
// It has to load on every botc.app page, not just /play: the site is one
// single-page app, so going from the lobby (/) or a /join link into a game is a
// client-side route change that never loads /play as a page. And socket.io
// keeps the WebSocket constructor it found when its module loaded, so a hook
// installed any later than that never sees a socket — not even a new one.
// Reads the Vuex store and localStorage (scraping the DOM only as a fallback
// and for script icons), and posts structured state to
// injector.js via window.postMessage.

(function () {
  'use strict';

  // A bridge from before an extension reload/update is still running here (MAIN
  // world outlives the extension) and keeps the WebSocket hook, which can't be
  // re-installed on a live socket — so this copy steps aside and asks for a tab
  // reload. Delayed because ensureBridge injects the new injector right after us.
  if (window.__botcBridgeActive) {
    setTimeout(() => window.postMessage({ source: 'botc-bridge', payload: { type: 'STALE_BRIDGE' } }, '*'), 1000);
    return;
  }
  window.__botcBridgeActive = true;

  // ── Helpers ───────────────────────────────────────────────────────────────

  // Only the grimoire page is a game; in the lobby the bridge just waits.
  const onPlayPage = () => location.pathname.startsWith('/play');

  const post = (payload) => {
    if (!onPlayPage()) return;
    window.postMessage({ source: 'botc-bridge', payload }, '*');
  };

  const getMyUserId = () => {
    try { return JSON.parse(atob(localStorage.getItem('token').split('.')[1])).id ?? null; }
    catch { return null; }
  };

  const getStore = () => document.querySelector('#main')?.__vue_app__?.config?.globalProperties?.$store;

  // ── Storyteller shows (shared) ──
  // Short shows the whole table sees, built only from what a storyteller can
  // do in botc.app anyway: the timer and its title, public chat
  // messages and the whispers switch. A show registers its command in SHOWS,
  // what the panel needs to know in SHOW_STATE and the store mutations it
  // watches in SHOW_HOOKS. One timer show runs at a time; when it ends, the
  // timer the storyteller had before is put back.
  // Lives only in this page — a reload forgets a show mid-way.
  const SHOWS = {};
  const SHOW_STATE = {};
  const SHOW_HOOKS = [];
  let showLang = 'en'; // language of what the table sees: 'en' | 'cs'
  const tr = (en, cs) => (showLang === 'cs' ? cs : en);
  let showRun = null; // { kind, timers: Set, prevTimer, onEnd, info, restoreTimer }

  const showIsST = (store) => !!store?.getters?.['user/isStoryteller'];
  const showTimerOf = (store) => {
    const t = store.state.session?.timer ?? {};
    return { expiration: t.expiration ?? 0, title: t.title ?? '', isPausedDuringVotes: !!t.isPausedDuringVotes, paused: t.paused ?? 0 };
  };
  const showSetTimer = (store, timer) => { store.commit('session/setTimer', timer); debouncedSend(); };
  // botc.app plays its timer gong for everyone the moment a timer reaches zero
  // (and for ~5 s after). So nothing here may ever let a short timer run out.
  // A show's title is a *paused* timer: it stays frozen on every client, even
  // ones whose clock is off, and is cleared (not run out) when it's done.
  // An empty timer ({}) shows nothing and never gongs.
  const QUIET = {};
  const nearEnd = (t) => !!t?.expiration && !t.paused && t.expiration - Date.now() < 2500;
  // The timer to put back after a show: one that's about to run out (or just
  // has) would gong the moment it's restored, so it goes back empty instead.
  const titleExpirations = new Set(); // frozen show titles this page has put up
  // A show title that's already past its time would stay frozen forever if put
  // back, so it goes back empty too. A storyteller's own paused timer is kept.
  const staleTitle = (t) => !!t?.paused && titleExpirations.has(t.expiration) && t.expiration <= Date.now();
  const quietPrev = (t) => (nearEnd(t) || staleTitle(t) ? QUIET : t);
  // A title everyone sees for about `ms`, with no gong at the end.
  const showTitle = (store, title, ms) => {
    const now = Date.now();
    const timer = { expiration: now + ms, title, isPausedDuringVotes: false, paused: now };
    titleExpirations.add(timer.expiration);
    showSetTimer(store, timer);
    setTimeout(() => {
      const s = getStore();
      const cur = s?.state.session?.timer;
      if (cur && cur.expiration === timer.expiration && cur.title === title) showSetTimer(s, QUIET);
    }, ms);
  };
  // Public chat, typed as the storyteller. One message per line (botc.app
  // cuts a message at 250 characters), a moment apart so they arrive in order.
  const showSay = (lines) => {
    (Array.isArray(lines) ? lines : [lines]).map(l => String(l ?? '').trim()).filter(Boolean)
      .forEach((line, i) => setTimeout(() => {
        getStore()?.dispatch('chat/textMessage', { recipientId: '', message: line.slice(0, 250) });
      }, i * 700));
  };
  const showName = (store, seat) => {
    const p = store.state.players?.players?.[seat];
    const user = p?.id != null ? store.state.session?.users?.get?.(p.id) : null;
    return user?.username || `Seat ${seat + 1}`;
  };
  const showOccupied = (store) => (store.state.players?.players ?? []).flatMap((p, i) => (p?.id != null ? [i] : []));
  // Seats whose player has a hand up outside a nomination (botc.app's raise-hand).
  const showRaised = (store) => {
    const raised = store.state.session?.raisedHands;
    const ids = raised instanceof Map ? new Set([...raised.keys()].map(String)) : new Set();
    const players = store.state.players?.players ?? [];
    return showOccupied(store).filter(seat => ids.has(String(players[seat].id)));
  };

  // Seats. Other tricks hold their seat as an empty one (Shut up and listen,
  // the wheel…), so seat shows only start with no empty seat and no open
  // nomination, and any empty seat left when they end is theirs to remove.
  const showEmpties = (store) => (store.state.players?.players ?? []).flatMap((p, i) => (p?.id == null ? [i] : []));
  const showSeatsFree = (store) => !store.state.vote?.nomination && !showEmpties(store).length && seatCount(store) >= 2;
  const showDropEmpties = (store, upTo) => {
    const empties = showEmpties(store);
    if (empties.length && empties.length <= upTo) store.dispatch('players/removePlayers', empties);
  };
  // Moves the seat at `from` to `to` (both ends included), the rest closing up.
  const showMoveSeat = (store, from, to) => {
    const order = [...Array(seatCount(store)).keys()];
    order.splice(to, 0, order.splice(from, 1)[0]);
    return store.dispatch('players/movePlayers', order);
  };
  // An empty seat walks the circle: added at the end, then one place along
  // `moves` (-1 / +1) every stepMs. The show removes it when it ends.
  const showWalkEmpty = (moves, stepMs, startMs = 0) => {
    let at = -1;
    showLater(async (s) => { await s.dispatch('players/addPlayer'); at = seatCount(s) - 1; }, startMs);
    moves.forEach((d, i) => showLater((s) => {
      const to = at + d;
      if (at < 0 || to < 0 || to >= seatCount(s) || s.state.players.players[at]?.id != null) return;
      const from = at;
      at = to;
      return showMoveSeat(s, from, to);
    }, startMs + 400 + i * stepMs));
    return startMs + 400 + moves.length * stepMs;
  };

  const showEnd = () => {
    const run = showRun;
    if (!run) return;
    showRun = null;
    run.timers.forEach(clearTimeout);
    const store = getStore();
    if (store) {
      try { run.onEnd?.(store, run); } catch { /* put the timer back regardless */ }
      if (run.restoreTimer) showSetTimer(store, quietPrev(run.prevTimer));
    }
    postClock();
  };
  const showBegin = (store, kind, onEnd = null) => {
    showEnd();
    showRun = { kind, timers: new Set(), prevTimer: showTimerOf(store), onEnd, info: null, restoreTimer: true };
    postClock();
    return showRun;
  };
  // Runs fn(store) after ms, unless the show has ended (or another began) by then.
  const showLater = (fn, ms) => {
    const run = showRun;
    if (!run) return;
    const id = setTimeout(() => {
      run.timers.delete(id);
      const store = getStore();
      if (store && showRun === run) Promise.resolve(fn(store)).catch(() => showEnd());
    }, ms);
    run.timers.add(id);
  };

  // Hand poll: the timer title goes round the players one by one, and a hand
  // raised during someone's turn counts for them (not their own). Hands go
  // down between turns, so only hands that came up during the turn count.
  const POLL_TURN_MS = 7000;
  const POLL_GAP_MS = 3000;
  const showPoll = (store, kind, { intro, ask, done }) => {
    const seats = showOccupied(store);
    if (seats.length < 2) return;
    const counts = new Map();
    showBegin(store, kind);
    let t = 0;
    showLater((s) => { showTitle(s, intro, 5000); }, t);
    t += 4500;
    for (const seat of seats) {
      let before = new Set();
      showLater((s) => {
        before = new Set(showRaised(s));
        showRun.info = { seat };
        showTitle(s, ask(showName(s, seat)), POLL_TURN_MS + 1500);
        postClock();
      }, t);
      t += POLL_TURN_MS;
      showLater((s) => {
        counts.set(seat, showRaised(s).filter(x => x !== seat && !before.has(x)).length);
        showTitle(s, tr('✋⬇️ Hands down', '✋⬇️ Ruce dolů'), POLL_GAP_MS + 1500);
      }, t);
      t += POLL_GAP_MS;
    }
    showLater((s) => {
      const results = seats.map(seat => ({ seat, name: showName(s, seat), votes: counts.get(seat) ?? 0 }))
        .sort((a, b) => b.votes - a.votes);
      done(s, results);
      showEnd();
    }, t);
  };

  // The storyteller's script reveal: a few names flash on the timer, the
  // last one stays and that script is loaded for everyone (before the game only).
  SHOWS.script = ({ script, decoys, intro, from }) => {
    const store = getStore();
    if (!store || !showIsST(store) || store.state.game?.isRunning || !script?.roles?.length) return;
    showBegin(store, 'script');
    showRun.info = { from: from ?? null };
    postClock();
    let t = 0;
    showLater((s) => { showTitle(s, intro || tr('🎲 Drawing a script…', '🎲 Losuji skript…'), 4000); }, t);
    t += 2500;
    const names = (Array.isArray(decoys) ? decoys : []).slice(0, 8);
    names.forEach((name, i) => {
      showLater((s) => showTitle(s, `📜 ${name}`, 3000), t);
      t += 180 + 90 * i * i / Math.max(1, names.length - 1);
    });
    showLater((s) => { showTitle(s, `📜 ${script.name}`, 6000); }, t);
    t += 1200;
    showLater((s) => {
      window.postMessage({ ...script, source: 'botc-bridge-cmd', type: 'LOAD_CUSTOM_SCRIPT' }, location.origin);
      showSay(script.author ? tr(`📜 Script: ${script.name} (by ${script.author})`, `📜 Skript: ${script.name} (autor ${script.author})`)
        : tr(`📜 Script: ${script.name}`, `📜 Skript: ${script.name}`));
    }, t);
    t += 5000;
    showLater(() => showEnd(), t);
  };
  // Lines for the public chat, from the panel.
  SHOWS.say = ({ lines }) => {
    const store = getStore();
    if (store && showIsST(store)) showSay(lines);
  };
  SHOWS.stop = () => showEnd();
  const showsState = () => ({
    running: showRun?.kind ?? null,
    info: showRun?.info ?? null,
    ...Object.fromEntries(Object.entries(SHOW_STATE).map(([k, f]) => { try { return [k, f()]; } catch { return [k, null]; } })),
  });

  // Matches the shape seen in a real "grimoire" signal token's wire payload:
  // { players: [{role, reminders:[{id,name,role,flags}]}], storytellers: [...], bluffs: [...] }
  // Role fields are plain id strings on the wire even though the live store
  // sometimes holds a full role object — normalize both cases the same way.
  // Built fresh from the live store (not the companion's own thinner scraped
  // state) so reminder ids/flags come through accurately, and copied into
  // plain objects/arrays since store values are reactive Proxies that can't
  // be sent through postMessage/chrome.runtime messaging as-is.
  const roleIdOf = (r) => (typeof r === 'string' ? r : r?.id) ?? null;
  const mapReminders = (reminders) => (Array.isArray(reminders) ? reminders : []).map(rem => ({
    id: rem?.id ?? null,
    name: rem?.name ?? null,
    role: roleIdOf(rem?.role),
    flags: Array.isArray(rem?.flags) ? [...rem.flags] : [],
  }));
  // ── Show: Rest in peace ──
  // A player who dies by day (and is still dead a few seconds later — a quick
  // flicker or a misclick doesn't count) gets "🪦 Rest in peace, X" on the
  // timer for a few seconds. Only while switched on, and never over a show.
  let ripAuto = true;
  let ripDead = null; // Set of userIds dead at the last look (null until primed)
  const RIP_CONFIRM_MS = 2500;
  const RIP_SHOW_MS = 5000;
  SHOW_HOOKS.push((store, mutation) => {
    if (!mutation.type.startsWith('players/') && !mutation.type.startsWith('game/')) return;
    const players = store.state.players?.players ?? [];
    const dead = new Set(players.flatMap(p => (p?.id != null && p.status?.includes?.('dead') ? [String(p.id)] : [])));
    const fresh = ripDead ? [...dead].filter(id => !ripDead.has(id)) : [];
    ripDead = dead;
    if (!ripAuto || !fresh.length || !store.state.game?.isRunning || store.getters['game/isNight']) return;
    setTimeout(() => {
      const s = getStore();
      if (!s || showRun || !showIsST(s) || s.getters['game/isNight']) return;
      const ps = s.state.players?.players ?? [];
      const seats = fresh.map(id => ps.findIndex(p => String(p?.id) === id)).filter(i => i >= 0 && ps[i].status?.includes?.('dead'));
      if (!seats.length) return;
      showBegin(s, 'rip');
      showTitle(s, tr(`🪦 Rest in peace, ${seats.map(i => showName(s, i)).join(', ')}`, `🪦 Odpočívej v pokoji, ${seats.map(i => showName(s, i)).join(', ')}`), RIP_SHOW_MS + 1500);
      showLater(() => showEnd(), RIP_SHOW_MS);
    }, RIP_CONFIRM_MS);
  });
  SHOW_STATE.rip = () => ({ auto: ripAuto });
  SHOWS.rip = ({ value }) => { ripAuto = !!value; postClock(); };

  const buildGrimoireSnapshot = (store) => {
    const mapToken = (p) => ({ role: roleIdOf(p?.role), reminders: mapReminders(p?.reminders) });
    return {
      players: (store.state.players?.players ?? []).map(mapToken),
      storytellers: (store.state.players?.storytellers ?? []).map(mapToken),
      bluffs: (store.state.bluffs ?? []).map(roleIdOf).filter(Boolean),
    };
  };

  // ── Show: Sunrise ──
  // At night: "🌅 The sun is rising…" on the timer for a few seconds,
  // then the day starts (the app's own phase change). Clicking again during
  // the wait calls it off and the night goes on.
  const SUNRISE_MS = 5000;
  SHOWS.sunrise = () => {
    const store = getStore();
    if (!store || !showIsST(store)) return;
    if (showRun?.kind === 'sunrise') { showEnd(); return; }
    if (!store.state.game?.isRunning || !store.getters['game/isNight']) return;
    showBegin(store, 'sunrise');
    showTitle(store, tr('🌅 The sun is rising…', '🌅 Slunce vychází…'), SUNRISE_MS + 1500);
    showLater((s) => { if (s.getters['game/isNight']) s.dispatch('game/togglePhase'); showEnd(); }, SUNRISE_MS);
  };

  // Only the keys buildState uses — this runs on every (debounced) DOM
  // mutation, so parsing the whole store would be wasted work
  const STORAGE_KEYS = ['game', 'players', 'roles', 'storytellers', 'edition', 'bluffs', 'reminders', 'timer', 'session', 'token'];

  // ── Show: Magnet ──
  // Empty seats fill the far side of the circle for a few seconds, so the
  // players bunch up round one of them; then the empty seats go again and
  // the seating is as it was.
  const MAGNET_HOLD_MS = 5000;
  SHOWS.magnet = async () => {
    const store = getStore();
    if (!store || !showIsST(store)) return;
    if (showRun?.kind === 'magnet') { showEnd(); return; }
    if (!showSeatsFree(store)) return;
    const n = seatCount(store);
    const k = Math.min(MAX_SEATS - n, n - 1);
    if (k < 1) return;
    const seats = showOccupied(store);
    const target = seats[Math.floor(Math.random() * seats.length)];
    const cut = (target + Math.floor(n / 2)) % n; // the empties go in after this seat
    showBegin(store, 'magnet', (s) => showDropEmpties(s, k));
    const run = showRun;
    run.info = { seat: target };
    showTitle(store, `🧲 Magnet: ${showName(store, target)}`, MAGNET_HOLD_MS + 3000);
    for (let i = 0; i < k; i++) {
      if (showRun !== run) return;
      await store.dispatch('players/addPlayer');
    }
    if (showRun !== run) return;
    // order[newSeat] = oldSeat: the seats up to the cut, the new empties, the rest.
    const order = [...Array(cut + 1).keys(), ...Array.from({ length: k }, (_, i) => n + i),
      ...Array.from({ length: n - cut - 1 }, (_, i) => cut + 1 + i)];
    await store.dispatch('players/movePlayers', order);
    showLater(() => showEnd(), MAGNET_HOLD_MS);
  };

  // Where botc.app's vote clock is, straight from the store. `locked` is the
  // hand: -1 during the start countdown, 0 before the first tick (and after a
  // reset), then L puts the hand on seat (nominee + L - 1) % players; past the
  // player count the count is done. The storyteller's client ticks it every
  // `speed` ms and broadcasts each tick, so every client's store follows it.
  // `paused` is only knowable on the storyteller's own client.
  // The role that allows a secret vote, if one's in play — botc.app only offers
  // the toggle then (any seat, storyteller token or fabled/loric with a
  // 'hidden' vote special).
  const secretVoteRoleName = () => {
    const ps = getStore()?.state?.players;
    if (!ps) return null;
    const holders = [...(ps.players ?? []), ...(ps.storytellers ?? []), ...(ps.npcs ?? []).map(role => ({ role }))];
    const hit = holders.find(h => h?.role?.special?.some?.(x => x.type === 'vote' && x.name === 'hidden'));
    return hit?.role?.name ?? null;
  };

  // ── Show: Little train ──
  // An empty seat runs round the circle one way and back, with "🚂" on the
  // timer, then leaves. The players' order never changes; only indices shift
  // while it runs, so it waits for no nomination to be open.
  const TRAIN_STEP_MS = 220;
  SHOWS.train = () => {
    const store = getStore();
    if (!store || !showIsST(store)) return;
    if (showRun?.kind === 'train') { showEnd(); return; }
    if (!showSeatsFree(store) || seatCount(store) >= MAX_SEATS) return;
    const n = seatCount(store);
    showBegin(store, 'train', (s) => showDropEmpties(s, 1));
    showTitle(store, tr('🚂 Choo choo!', '🚂 Huhú!'), 4000 + 2 * n * TRAIN_STEP_MS);
    const end = showWalkEmpty([...Array(n).fill(-1), ...Array(n).fill(1)], TRAIN_STEP_MS);
    showLater(() => showEnd(), end + 300);
  };

  const voteClockOf = () => {
    const v = getStore()?.state?.vote;
    if (!v) return null;
    // The driver loses the clock whenever something else owns the timer: the
    // app's own Pause→resume, Stop, a closed nomination.
    if (drive.active && v.voteTimer !== drive.timerId && v.voteTimer !== 'paused') drive.active = false;
    return {
      nomination: Array.isArray(v.nomination) ? [...v.nomination] : false,
      // A closed nomination only means something while the session is live —
      // before the gamestate lands (page load, reconnect) the store is just empty.
      connected: !!getStore()?.state?.session?.isConnected,
      locked: v.locked,
      speed: v.speed,
      isInProgress: !!v.isInProgress,
      paused: v.voteTimer === 'paused',
      // Most votes any nomination got today (0 after each phase change). What
      // players see as needed is max(majority, highscore + 1) — tie at it.
      highscore: v.highscore ?? 0,
      // For the Mark button: botc.app hides it for a traveller, blocks it during
      // a count or a secret vote, and turns it into "Remove mark" when the result
      // ties a player who's already marked.
      isHidden: !!v.isHidden,
      tally: (v.votes ?? []).reduce((sum, x) => sum + (x || 0), 0),
      // Seats with a hand up, straight from the app's own tally — the truth the
      // nomination history is reconciled against (WS frames alone miss votes).
      yesSeats: (v.votes ?? []).flatMap((x, seat) => (x ? [seat] : [])),
      markedSeat: (getStore()?.state?.players?.players ?? []).findIndex(pl => pl?.status?.includes('marked')),
      nomineeIsTraveller: Array.isArray(v.nomination)
        && getStore()?.state?.players?.players?.[v.nomination[1]]?.role?.team === 'traveller',
      // regular | focus | phases | bigwig — audio modes for the nomination.
      // Phases runs locked -3 (accusation) → -2 (defense) → 0 (open chat).
      nominationType: v.nominationType ?? 'regular',
      selectedPlayer: v.selectedPlayer ?? -1, // Big Wig's defense attorney
      bigwigInPlay: (getStore()?.state?.players?.npcs ?? []).some(r => r?.id === 'bigwig'),
      secretVoteRole: secretVoteRoleName(),
      shows: showsState(),
      votePlan: votePlanOf(getStore()),
      // While we're not driving, the app's own speed is the truth (it may have
      // been changed in botc.app's settings).
      drive: { active: drive.active, pattern: drive.pattern, speed: drive.active ? drive.speed : v.speed },
      shutUp: !!shutUp,
      handFx: handFx?.kind ?? null,
      carousel: !!carousel,
      markTease: !!markTease,
      wheel: wheel && { status: wheel.status, target: wheel.target },
      fun: fun && { kind: fun.kind, status: fun.status, info: fun.info },
      // Why each table trick can't start now ('' = free to start).
      funBlockers: (() => { const st = getStore(); return st ? Object.fromEntries(FUN_KINDS.map(k => [k, funBlocker(st, k)])) : null; })(),
    };
  };

  // ── Vote clock driver ──
  // The app's clock is just the storyteller's client committing vote/lockVote
  // on a timer kept in vote.voteTimer; each commit goes out as a `lock` frame
  // and every client draws the hand from it. Driving it ourselves = putting
  // our own timer there and committing whatever `locked` we like, whenever we
  // like. Our timer lives in vote.voteTimer too, so the app's Stop, Pause and
  // nomination-close all cancel it exactly as they would their own.
  const DRIVE_MIN_MS = 250;
  const DRIVE_MAX_MS = 5000;
  // baseSpeed: the speed before Speed up / Slow down started drifting it.
  // faked: the Fake finish pattern has already swung back once this count.
  // stumbles: steps back the Drunk pattern has taken this count (capped, so it always gets there).
  const drive = { active: false, pattern: 'steady', speed: null, baseSpeed: null, timerId: null, faked: false, stumbles: 0 };
  const clampMs = (ms) => Math.round(Math.min(DRIVE_MAX_MS, Math.max(DRIVE_MIN_MS, ms)));
  const seatCount = (store) => store.state.players?.players?.length ?? 0;
  const postClock = () => post({ type: 'VOTE_CLOCK', data: voteClockOf() });

  // ── Vote plan (player) ──
  // Flips our own hand at the last moment (up → down, down → up), optionally only
  // when the votes already counted before us are in a range. The storyteller's client locks the seat
  // `offset` places after the nominee (0 = the next seat, the nominee last) at
  // locked = offset + 2, using the vote it holds at that tick, and it accepts
  // our `vote` frames until then. So we act at locked = offset + 1 (the hand is
  // pointing at us) and have one tick for the frame to get there.
  // Flips iff the conditions hold: counted < fewer and/or counted > more
  // (null = no condition; none set = always flip). Otherwise the hand stays.
  // The player is free to move their hand while armed: the flip acts on
  // whatever it shows when the clock hand reaches them.
  // status: armed → done | missed. Only for the nomination it was made in;
  // lives only in this page.
  let votePlan = null; // { fewer, more, join, nomKey, status, flipped, value, counted }
  const nomKeyOf = (v) => (Array.isArray(v?.nomination) ? v.nomination.join('>') : null);

  // ── Show: Quiet please ──
  // Whispers off for the whole table, Shut up and listen (only the
  // storyteller has the floor) and a 🤫 title on the timer. Clicking again
  // turns whispers back to how they were, drops the Shut up and listen this
  // show started, and puts the timer back.
  const QUIET_MS = 10 * 60 * 1000;
  SHOWS.quiet = async () => {
    const store = getStore();
    if (!store || !showIsST(store)) return;
    if (showRun?.kind === 'quiet') { showEnd(); return; }
    const prevWhispersOff = !!store.state.session?.isWhispersDisabled;
    let ownShutUp = false;
    showBegin(store, 'quiet', (s) => {
      if (!prevWhispersOff && s.state.session?.isWhispersDisabled) s.commit('session/toggleWhispers', { value: false });
      if (ownShutUp && shutUp) handleShutUp().catch(() => {});
    });
    const run = showRun;
    if (!prevWhispersOff) store.commit('session/toggleWhispers', { value: true });
    if (!shutUp) {
      await handleShutUp().catch(() => {});
      ownShutUp = !!shutUp;
    }
    if (showRun !== run) { if (ownShutUp && shutUp) handleShutUp().catch(() => {}); return; }
    showTitle(store, tr('🤫 Quiet please — the storyteller has the floor', '🤫 Ticho — slovo má vypravěč'), QUIET_MS);
  };

  // Our seat, how far after the nominee it is, and the votes locked before it
  // (summed like the app's own running count: multipliers and spent ghost votes included).
  const mySeatInfo = (store) => {
    const v = store.state.vote;
    const players = store.state.players?.players ?? [];
    const n = players.length;
    const myId = getMyUserId();
    const seat = myId == null ? -1 : players.findIndex(p => p?.id != null && String(p.id) === String(myId));
    if (seat < 0 || !Array.isArray(v?.nomination) || !n) return null;
    const nominee = v.nomination[1];
    const offset = (seat - 1 + n - nominee) % n;
    const lockedBefore = Math.min(offset, Math.max(0, (v.locked ?? 0) - 1));
    let counted = 0;
    for (let j = 0; j < lockedBefore; j++) counted += Number(v.votes?.[(nominee + 1 + j) % n]) || 0;
    // Same "needed" players see: majority (of everyone for a traveller), or one more than today's best.
    const nomineeIsTraveller = players[nominee]?.role?.team === 'traveller';
    const pool = nomineeIsTraveller ? n : players.filter(p => !p?.status?.includes?.('dead')).length;
    const needed = Math.max(Math.ceil(pool / 2), (v.highscore ?? 0) + 1);
    // botc.app's canVote: a dead player who spent their ghost vote can't raise
    // (except for a traveller nominee, a Banshee, or with a living Voudon).
    const me = players[seat];
    const voudon = players.some(p => p?.role?.id === 'voudon' && !p?.status?.includes?.('dead'));
    const voteless = !!me?.status?.includes?.('voteless') && !nomineeIsTraveller && me?.role?.id !== 'banshee' && !voudon && !v.votes?.[seat];
    return { seat, offset, counted, needed, voteless, hand: Number(v.votes?.[seat]) || 0 };
  };

  const checkVotePlan = (store) => {
    if (!votePlan) return;
    const v = store.state.vote;
    if (nomKeyOf(v) !== votePlan.nomKey) { votePlan = null; return; }
    // The storyteller reset the clock for a recount: the plan gets another go.
    if ((votePlan.status === 'done' || votePlan.status === 'missed') && (v.locked ?? 0) <= 0) votePlan.status = 'armed';
    if (votePlan.status !== 'armed') return;
    const me = mySeatInfo(store);
    if (!me || typeof v.locked !== 'number') return;
    if (v.locked > me.offset + 1) { votePlan.status = 'missed'; return; }
    if (v.locked !== me.offset + 1) return;
    const inRange = planHolds(votePlan, me.counted);
    // A spent ghost vote can't be raised, so a down hand stays down.
    const value = inRange ? (me.hand ? 0 : me.voteless ? 0 : 1) : me.hand;
    Object.assign(votePlan, { status: 'done', flipped: value !== me.hand, inRange, value, counted: me.counted });
    if (me.hand !== value) store.commit('vote/castVote', { index: me.seat, value });
  };

  const planHolds = ({ fewer, more, join }, n) => {
    const set = [fewer != null && n < fewer, more != null && n > more].filter((_, i) => [fewer, more][i] != null);
    if (!set.length) return true;
    return join === 'or' ? set.some(Boolean) : set.every(Boolean);
  };

  const setVotePlan = (plan) => {
    const store = getStore();
    const v = store?.state?.vote;
    const bound = (x) => (x === '' || x == null || !Number.isFinite(Number(x)) ? null : Math.max(0, Math.floor(Number(x))));
    votePlan = plan && nomKeyOf(v)
      ? { fewer: bound(plan.fewer), more: bound(plan.more), join: plan.join === 'or' ? 'or' : 'and', nomKey: nomKeyOf(v), status: 'armed', flipped: null, inRange: null, value: null, counted: null }
      : null;
    if (store) checkVotePlan(store);
    postClock();
  };

  const votePlanOf = (store) => {
    const me = mySeatInfo(store);
    const plan = votePlan && votePlan.nomKey === nomKeyOf(store.state.vote) ? votePlan : null;
    return {
      canPlan: !!me && !store.getters?.['user/isStoryteller'],
      counted: me?.counted ?? 0,
      needed: me?.needed ?? null,
      voteless: !!me?.voteless,
      // Seats still to be counted before ours (0 = the hand is on us).
      seatsBefore: me && typeof store.state.vote.locked === 'number' ? Math.max(0, me.offset + 1 - Math.max(0, store.state.vote.locked)) : null,
      hand: me?.hand ?? 0,
      plan: plan && { fewer: plan.fewer, more: plan.more, join: plan.join, status: plan.status, flipped: plan.flipped, inRange: plan.inRange, value: plan.value, counted: plan.counted },
    };
  };

  // ── Show: Secret vote reveal ──
  // botc.app keeps a secret vote's hands from the players; the storyteller
  // sees them. After the count, this reveals that vote: the timer title names
  // each player who voted, in the clock's order, then the total, and the
  // public chat gets the same as one line. Only when the storyteller asks —
  // with an Organ Grinder in play the vote is meant to stay secret.
  let lastSecret = null; // { nominator, nominee, voters: [seat], revealed }
  SHOW_HOOKS.push((store, mutation) => {
    if (!mutation.type.startsWith('vote/')) return;
    const v = store.state.vote;
    if (!v?.isHidden || !Array.isArray(v.nomination) || !(v.locked > 0)) return;
    const [nominator, nominee] = v.nomination;
    const voters = (v.votes ?? []).flatMap((x, seat) => (x ? [seat] : []));
    const same = lastSecret && lastSecret.nominator === nominator && lastSecret.nominee === nominee && !lastSecret.revealed;
    lastSecret = { nominator, nominee, voters, revealed: false };
    if (!same) postClock();
  });
  SHOW_STATE.secret = () => (lastSecret && !lastSecret.revealed
    ? { nominee: showName(getStore(), lastSecret.nominee), votes: lastSecret.voters.length } : null);
  SHOWS.secretReveal = () => {
    const store = getStore();
    if (!store || !showIsST(store)) return;
    if (showRun?.kind === 'secretReveal') { showEnd(); return; }
    const sv = lastSecret;
    const v = store.state.vote;
    if (!sv || sv.revealed || v.isInProgress) return;
    sv.revealed = true;
    const n = seatCount(store);
    const order = Array.from({ length: n }, (_, j) => (sv.nominee + 1 + j) % n).filter(seat => sv.voters.includes(seat));
    const nominee = showName(store, sv.nominee);
    showBegin(store, 'secretReveal');
    let t = 0;
    showLater((s) => { showTitle(s, tr(`🗳️ The secret vote on ${nominee}…`, `🗳️ Tajné hlasování o ${nominee}…`), 5000); }, t);
    t += 4000;
    for (const seat of order) {
      showLater((s) => showTitle(s, `✋ ${showName(s, seat)}`, 3500), t);
      t += 1800;
    }
    showLater((s) => {
      showTitle(s, tr(`🗳️ ${order.length} vote(s) for ${nominee}`, `🗳️ ${nominee}: ${order.length} hlas(ů)`), 7000);
      const names = order.map(seat => showName(s, seat)).join(', ');
      showSay(order.length
        ? tr(`🗳️ Secret vote on ${nominee}: ${names} (${order.length})`, `🗳️ Tajné hlasování o ${nominee}: ${names} (${order.length})`)
        : tr(`🗳️ Secret vote on ${nominee}: nobody voted`, `🗳️ Tajné hlasování o ${nominee}: nikdo nehlasoval`));
    }, t);
    t += 6000;
    showLater(() => showEnd(), t);
  };

  // Non-internal commit: the app's socket layer turns it into a `lock` frame,
  // locking that seat's vote with its modifiers (ghost vote spent, Banshee…).
  const lockTo = (store, locked) => store.commit('vote/lockVote', locked);

  // Speed only reaches players inside the voteInProgress frame, and it sets
  // how long their hand takes to swing — re-send it so animations keep pace.
  const broadcastSpeed = (store, ms) => {
    store.commit('vote/setVotingSpeed', ms);
    if (store.state.vote.isInProgress) store.commit('vote/toggleVoteInProgress', true);
  };

  const driveSchedule = (store, delay) => {
    const id = setTimeout(driveTick, delay);
    drive.timerId = id;
    store.commit('vote/setVoteTimer', id); // clears whatever timer was there
  };

  // Decisive vote: whether the seat the hand points at could take the count
  // to what's needed to execute — the votes already locked are one short.
  // Summed and "needed" the same way as mySeatInfo; a player whose ghost vote
  // is spent can't tip anything, so they get no pause.
  const handOnDecider = (store) => {
    const v = store.state.vote;
    const players = store.state.players?.players ?? [];
    const n = players.length;
    if (!Array.isArray(v?.nomination) || !n || !(v.locked >= 1 && v.locked <= n)) return false;
    const nominee = v.nomination[1];
    let counted = 0;
    for (let j = 0; j < v.locked - 1; j++) counted += Number(v.votes?.[(nominee + 1 + j) % n]) || 0;
    const nomineeIsTraveller = players[nominee]?.role?.team === 'traveller';
    const pool = nomineeIsTraveller ? n : players.filter(p => !p?.status?.includes?.('dead')).length;
    const needed = Math.max(Math.ceil(pool / 2), (v.highscore ?? 0) + 1);
    const seat = (nominee + v.locked) % n;
    const spent = !!players[seat]?.status?.includes?.('voteless') && !nomineeIsTraveller && !v.votes?.[seat];
    return counted === needed - 1 && !spent;
  };

  const nextDelay = (store) => {
    switch (drive.pattern) {
      case 'accelerate':
        drive.speed = clampMs(drive.speed * 0.85);
        broadcastSpeed(store, drive.speed);
        return drive.speed;
      case 'decelerate':
        drive.speed = clampMs(drive.speed * 1.18);
        broadcastSpeed(store, drive.speed);
        return drive.speed;
      case 'stutter':
        // Random gaps, but the swing itself stays at the set speed.
        return clampMs(DRIVE_MIN_MS + Math.random() * 2750);
      case 'fakeout':
        // Rests on the nominee as if the count were over (driveTick then swings it back).
        return !drive.faked && store.state.vote.locked === seatCount(store)
          ? clampMs(Math.max(2500, drive.speed * 2))
          : drive.speed;
      case 'finale': {
        // Normal pace until the last two voters before the nominee, then the
        // hand crawls, and lingers on the nominee before the count closes.
        const locked = store.state.vote.locked;
        const n = seatCount(store);
        if (locked >= n) return clampMs(Math.max(3000, drive.speed * 3));
        if (locked >= n - 2) return clampMs(Math.max(2000, drive.speed * 2));
        return drive.speed;
      }
      case 'drunk': {
        // Every swing at its own speed (half to one and a half times the set
        // one) and an uneven pause after it; the stumbles back are in driveTick.
        const base = drive.baseSpeed ?? drive.speed;
        drive.speed = clampMs(base * (0.5 + Math.random()));
        broadcastSpeed(store, drive.speed);
        return clampMs(drive.speed * (1 + Math.random() * 1.5));
      }
      case 'decisive':
        // Steady, but holds on anyone whose hand could decide the execution
        // — they can still change it while everyone watches.
        return handOnDecider(store) ? clampMs(Math.max(4000, drive.speed * 3)) : drive.speed;
      default:
        return drive.speed;
    }
  };

  function driveTick() {
    const store = getStore();
    const v = store?.state?.vote;
    if (!v?.nomination || !v.isInProgress || v.voteTimer !== drive.timerId) {
      drive.active = false;
      postClock();
      return;
    }
    const n = seatCount(store);
    const locked = Math.max(v.locked, 0);
    // Fake finish: after resting on the nominee, once per count the hand swings back two seats and counts
    // them again. Like Wobble, the seats it goes back over are unlocked, so
    // those players get to change their hands a second time.
    if (drive.pattern === 'fakeout' && !drive.faked && locked === n && n > 2) {
      drive.faked = true;
      lockTo(store, n - 2);
      driveSchedule(store, nextDelay(store));
      return;
    }
    // Wobble: now and then the hand slips back a seat, unlocking it again.
    // Drunk stumbles back the same way, at most as many times as there are seats.
    const slip = locked > 1 && (
      (drive.pattern === 'wobble' && Math.random() < 0.3)
      || (drive.pattern === 'drunk' && drive.stumbles < n && Math.random() < 0.25));
    if (slip && drive.pattern === 'drunk') drive.stumbles++;
    const next = slip ? locked - 1 : locked + 1;
    lockTo(store, next);
    if (next > n) { driveEnd(store); return; }
    driveSchedule(store, nextDelay(store));
  }

  // Same ending as the app's own clock: locked past the seat count (that's
  // what makes the result count), timer cleared, vote no longer in progress.
  const driveEnd = (store) => {
    drive.active = false;
    if (drive.baseSpeed) { drive.speed = drive.baseSpeed; store.commit('vote/setVotingSpeed', drive.speed); }
    drive.baseSpeed = null;
    store.commit('vote/setVoteTimer');
    store.commit('vote/toggleVoteInProgress', false);
    postClock();
  };

  // A manual move while driving pushes the next automatic tick back a full
  // beat, so it doesn't land straight on top of the move.
  const afterManualMove = (store) => {
    if (drive.active && store.state.vote.voteTimer !== 'paused') driveSchedule(store, drive.speed);
    postClock();
  };

  // The app's Close: logs the vote (only once it was counted) and clears the
  // nomination for everyone.
  const closeNomination = (store) => {
    drive.active = false;
    store.commit('vote/setVoteTimer');
    store.dispatch('vote/addLogEntry');
    store.commit('vote/nomination');
  };

  // Shut up and listen: an empty seat that nominates itself under nominee
  // focus (overriding any open nomination), so the room's attention goes to
  // nobody and the storyteller can talk.
  // Toggled off, the nomination is dropped unlogged, the previous type comes
  // back and the seat goes. Lives only in this page — a reload forgets it.
  const MAX_SEATS = 20;
  let shutUp = null; // { seat, prevType }
  const handleShutUp = async () => {
    const store = getStore();
    const v = store?.state?.vote;
    if (!v) return;
    const players = () => store.state.players?.players ?? [];
    if (shutUp) {
      const { seat, prevType } = shutUp;
      shutUp = null;
      if (Array.isArray(v.nomination) && v.nomination[0] === seat && v.nomination[1] === seat) {
        drive.active = false;
        store.commit('vote/setVoteTimer');
        store.commit('vote/nomination');
      }
      if (!v.nomination && v.nominationType !== prevType) store.commit('vote/setNominationType', prevType);
      if (players()[seat]?.id === null) await store.dispatch('players/removePlayers', [seat]);
      postClock();
      return;
    }
    const npcs = store.state.players?.npcs ?? [];
    const n = players().length;
    // An open nomination is overridden — closed the app's way (logged only if
    // it was counted) — but not one whose count is under way.
    const counting = v.isInProgress || (v.nomination && v.locked > 0 && v.locked <= n);
    if (counting || wheel || carousel || markTease || fun || npcs.some(r => r?.id === 'bigwig') || n >= MAX_SEATS) return;
    const prevType = v.nominationType ?? 'regular';
    if (v.nomination) closeNomination(store);
    await store.dispatch('players/addPlayer');
    const seat = players().length - 1;
    if (seat < 0 || players()[seat]?.id !== null) return;
    shutUp = { seat, prevType };
    store.commit('vote/setNominationType', 'focus');
    store.dispatch('vote/nominatePlayer', [seat, seat]);
    postClock();
  };

  // ── Wheel of fortune ──
  // The vote clock as a spinner: an empty seat nominates itself (the same
  // trick as Shut up and listen) and the hand sweeps round from it, slowing
  // down, until it stops on a random player. A few seconds later the
  // nomination is dropped unlogged, the nomination type and clock speed come
  // back and the seat goes. Nobody is voting, so nothing that matters gets
  // locked; should someone raise a hand anyway, the hand stops on them rather
  // than locking it, so a dead player's ghost vote is never spent.
  // Our timer sits in vote.voteTimer, so the app's Stop and Close cancel the
  // wheel like they would their own clock (checkWheel then tidies up).
  // One sweep, no laps: going past the empty seat again would end the count.
  // Lives only in this page — a reload forgets it.
  const WHEEL_FAST_MS = 250;
  const WHEEL_SLOW_MS = 1200;
  const WHEEL_HOLD_MS = 6000;
  let wheel = null; // { seat, prevType, prevSpeed, offset, target, status: 'spinning' | 'landed', timerId }

  const wheelOpen = (store, w) => {
    const nom = store.state.vote?.nomination;
    return Array.isArray(nom) && nom[0] === w.seat && nom[1] === w.seat;
  };

  const wheelSchedule = (store, fn, delay) => {
    const id = setTimeout(fn, delay);
    wheel.timerId = id;
    store.commit('vote/setVoteTimer', id); // clears whatever timer was there
  };

  // Puts everything back; also runs when the app took the wheel's nomination
  // or timer away.
  const wheelFinish = async (store) => {
    const w = wheel;
    if (!w) return;
    wheel = null;
    const v = store.state.vote;
    if (wheelOpen(store, w)) {
      store.commit('vote/setVoteTimer');
      if (v.isInProgress) store.commit('vote/toggleVoteInProgress', false);
      store.commit('vote/nomination');
    }
    if (!v.nomination && v.nominationType !== w.prevType) store.commit('vote/setNominationType', w.prevType);
    if (w.prevSpeed) store.commit('vote/setVotingSpeed', w.prevSpeed);
    if (store.state.players?.players?.[w.seat]?.id === null) await store.dispatch('players/removePlayers', [w.seat]);
    postClock();
  };

  const checkWheel = (store) => {
    if (wheel && (!wheelOpen(store, wheel) || store.state.vote.voteTimer !== wheel.timerId)) {
      wheelFinish(store).catch(() => { /* store unavailable */ });
    }
  };

  const wheelLand = (store, seat) => {
    Object.assign(wheel, { status: 'landed', target: seat });
    store.commit('vote/toggleVoteInProgress', false);
    wheelSchedule(store, () => { const s = getStore(); if (s) wheelFinish(s).catch(() => {}); }, WHEEL_HOLD_MS);
    postClock();
  };

  function wheelTick() {
    const store = getStore();
    if (!store || !wheel) return;
    const v = store.state.vote;
    const n = seatCount(store);
    const locked = Math.max(v.locked, 0);
    // The next step locks the seat the hand points at now: a raised hand
    // there wins the wheel instead.
    const pointed = (wheel.seat + locked) % n;
    if (locked >= 1 && Number(v.votes?.[pointed])) { wheelLand(store, pointed); return; }
    const next = locked + 1;
    lockTo(store, next);
    if (next >= wheel.offset) { wheelLand(store, (wheel.seat + next) % n); return; }
    // Ease out: full speed at first, crawling over the last few seats.
    const delay = Math.round(WHEEL_FAST_MS + (WHEEL_SLOW_MS - WHEEL_FAST_MS) * (next / wheel.offset) ** 3);
    if (Math.abs(delay - v.speed) > 40) broadcastSpeed(store, delay);
    wheelSchedule(store, wheelTick, delay);
  }

  // Spins (or, while a wheel is up, scraps it). Not over an open nomination,
  // with Shut up and listen on, with all 20 seats taken or with the Big Wig
  // in play (it fixes the nomination type).
  const handleWheel = async () => {
    const store = getStore();
    const v = store?.state?.vote;
    if (!v) return;
    if (wheel) { await wheelFinish(store); return; }
    const players = () => store.state.players?.players ?? [];
    const npcs = store.state.players?.npcs ?? [];
    if (v.nomination || shutUp || carousel || markTease || fun || players().length >= MAX_SEATS || npcs.some(r => r?.id === 'bigwig')) return;
    if (players().filter(p => p?.id != null).length < 2) return;
    const prevType = v.nominationType ?? 'regular';
    const prevSpeed = v.speed;
    await store.dispatch('players/addPlayer');
    const seat = players().length - 1;
    if (seat < 0 || players()[seat]?.id !== null) return;
    const n = players().length;
    const candidates = players().flatMap((p, i) => (i !== seat && p?.id != null ? [i] : []));
    const target = candidates[Math.floor(Math.random() * candidates.length)];
    if (prevType !== 'regular') store.commit('vote/setNominationType', 'regular');
    await store.dispatch('vote/nominatePlayer', [seat, seat]);
    const nom = store.state.vote.nomination;
    if (!Array.isArray(nom) || nom[0] !== seat || nom[1] !== seat) {
      // Didn't take: put the type back and drop the seat.
      if (!store.state.vote.nomination && prevType !== 'regular') store.commit('vote/setNominationType', prevType);
      if (players()[seat]?.id === null) await store.dispatch('players/removePlayers', [seat]);
      return;
    }
    lockTo(store, 0);
    store.commit('vote/setVotingSpeed', WHEEL_FAST_MS);
    store.commit('vote/toggleVoteInProgress', true);
    wheel = { seat, prevType, prevSpeed, offset: (target - seat + n) % n, target: null, status: 'spinning', timerId: null };
    wheelSchedule(store, wheelTick, 1000);
    postClock();
  };

  // ── Carousel ──
  // Everyone moves one seat clockwise, again and again, until they're back
  // where they started: a full lap, so the seating is unchanged at the end.
  // Clicking again finishes the lap in one jump. It waits while a nomination
  // is open (seats moving under it would scramble it) and gives up if a seat
  // is added or removed, since the lap no longer adds up.
  const CAROUSEL_STEP_MS = 700;
  let carousel = null; // { n, left, timer }
  const rotateSeats = (store, n, steps) => {
    // movePlayers takes order[newSeat] = oldSeat; clockwise = the seat after yours.
    store.dispatch('players/movePlayers', Array.from({ length: n }, (_, j) => (j - steps % n + n) % n));
  };
  const carouselTick = () => {
    const store = getStore();
    const c = carousel;
    if (!store || !c) return;
    if (seatCount(store) !== c.n) { carousel = null; postClock(); return; }
    if (!store.state.vote?.nomination) {
      rotateSeats(store, c.n, 1);
      c.left--;
    }
    if (c.left <= 0) { carousel = null; postClock(); return; }
    c.timer = setTimeout(carouselTick, CAROUSEL_STEP_MS);
  };
  const handleCarousel = () => {
    const store = getStore();
    if (!store) return;
    if (carousel) {
      const { n, left, timer } = carousel;
      clearTimeout(timer);
      carousel = null;
      if (seatCount(store) === n && left > 0 && !store.state.vote?.nomination) rotateSeats(store, n, left);
      postClock();
      return;
    }
    const n = seatCount(store);
    if (n < 2 || store.state.vote?.nomination || wheel || shutUp || markTease || fun) return;
    carousel = { n, left: n, timer: null };
    carouselTick();
    postClock();
  };

  // ── Mark tease ──
  // The execution mark travels round the circle seat by seat — one and a half
  // laps, slowing down — then goes back to whoever really has it, or to
  // nobody. Moved the same way as the panel's Mark mode: the seat's status.
  // Only between nominations (a closing nomination is what marks someone);
  // stops and puts the mark back if one opens or a seat comes or goes.
  const TEASE_FAST_MS = 120;
  const TEASE_SLOW_MS = 650;
  let markTease = null; // { home, at, n, seats, step, timer }
  const setMarked = (store, seat, on) => {
    const player = store.state.players?.players?.[seat];
    if (!player) return;
    const status = (player.status ?? []).filter(x => x !== 'marked');
    if (on === (player.status ?? []).includes('marked')) return;
    store.commit('players/updatePlayer', { player, property: 'status', value: on ? [...status, 'marked'] : status });
  };
  const teaseEnd = (store) => {
    const t = markTease;
    if (!t) return;
    markTease = null;
    clearTimeout(t.timer);
    if (seatCount(store) === t.n) {
      if (t.at >= 0 && t.at !== t.home) setMarked(store, t.at, false);
      if (t.home >= 0) setMarked(store, t.home, true);
    }
    postClock();
  };
  const teaseTick = () => {
    const store = getStore();
    const t = markTease;
    if (!store || !t) return;
    if (store.state.vote?.nomination || seatCount(store) !== t.n || t.step >= t.seats.length) { teaseEnd(store); return; }
    if (t.at >= 0) setMarked(store, t.at, false);
    t.at = t.seats[t.step++];
    setMarked(store, t.at, true);
    const delay = TEASE_FAST_MS + (TEASE_SLOW_MS - TEASE_FAST_MS) * (t.step / t.seats.length) ** 2;
    t.timer = setTimeout(teaseTick, Math.round(delay));
  };
  const handleMarkTease = () => {
    const store = getStore();
    if (!store) return;
    if (markTease) { teaseEnd(store); return; }
    const players = store.state.players?.players ?? [];
    const n = players.length;
    if (store.state.vote?.nomination || carousel || wheel || shutUp || fun) return;
    const occupied = players.flatMap((p, i) => (p?.id != null ? [i] : []));
    if (occupied.length < 2) return;
    const home = players.findIndex(p => p?.status?.includes?.('marked'));
    // From the seat after the marked one (or the top), one and a half laps.
    const from = occupied.findIndex(i => i > home);
    const lap = [...occupied.slice(Math.max(0, from)), ...occupied.slice(0, Math.max(0, from))];
    const seats = [...lap, ...lap.slice(0, Math.ceil(lap.length / 2))];
    markTease = { home, at: home, n, seats, step: 0, timer: null };
    teaseTick();
    postClock();
  };

  // ── Table tricks ──
  // Short, harmless shows the whole table sees, each ending exactly where it
  // started (Musical chairs aside, which is meant to leave a new seating).
  // Only one runs at a time, never next to an open nomination (seat indices
  // would shift under it), the Wheel, Shut up and listen, the Carousel, Mark
  // tease or a hand trick. Clicking the running trick's button again stops
  // it early and puts things back.
  // Lives only in this page — a reload forgets a trick mid-way, so the seat,
  // status or hand it was holding stays as it was at that moment.
  const FUN_KINDS = ['chairs', 'teleport', 'ghost', 'bomb'];
  let fun = null; // { kind, status, timers: Set, restore: async fn | null, info }

  // The socket.io connection the app sends its own `message` frames on, and
  // the prefix those frames carry ("42", or "42/namespace,"). Learnt from the
  // app's outgoing traffic in the WebSocket hook below.
  const sockOut = { ws: null, prefix: null };
  const learnSocketFrame = (ws, data) => {
    if (typeof data !== 'string') return;
    const m = /^(42(?:\/[^,[]*,)?)\["message",/.exec(data);
    if (m) { sockOut.ws = ws; sockOut.prefix = m[1]; }
  };

  // Puts a player's hand up or down for everyone. botc.app's storyteller
  // client never sends its own castVote commits (only players send `vote`),
  // but every client accepts a `vote` frame from a storyteller for any seat —
  // so the frame goes out by hand, framed exactly like the app's own
  // sendMessage('vote', [seat, value]), and the local store gets the same
  // commit. Used by setHand (the hand tricks below), only before the count.
  const sendVote = (store, seat, value) => {
    const { ws, prefix } = sockOut;
    if (!ws || ws.readyState !== 1 || !prefix) return false;
    store.commit('vote/castVote', { index: seat, value });
    ws.send(prefix + JSON.stringify(['message', 'vote', [seat, value]]));
    return true;
  };

  const occupiedSeats = (store) => (store.state.players?.players ?? []).flatMap((p, i) => (p?.id != null ? [i] : []));
  const pickRandom = (xs) => xs[Math.floor(Math.random() * xs.length)];
  const statusWith = (p, flag, on) => {
    const s = (p?.status ?? []).filter(x => x !== flag);
    return on ? [...s, flag] : s;
  };
  const setFlag = (store, seat, flag, on) => {
    const p = store.state.players?.players?.[seat];
    if (!p || !!p.status?.includes?.(flag) === on) return;
    store.commit('players/updatePlayer', { player: p, property: 'status', value: statusWith(p, flag, on) });
  };

  const funLater = (fn, ms) => {
    const id = setTimeout(() => {
      fun?.timers.delete(id);
      const store = getStore();
      if (store && fun) Promise.resolve(fn(store)).catch(() => funEnd(false));
    }, ms);
    fun.timers.add(id);
  };

  // restore = false when the table moved under the trick (seats added or
  // removed, a nomination opened by hand): then nothing is put back, since it
  // would land on the wrong players.
  const funEnd = async (restore = true) => {
    const f = fun;
    if (!f) return;
    fun = null;
    f.timers.forEach(clearTimeout);
    const store = getStore();
    try {
      if (store && restore && f.restore) await f.restore(store);
    } finally {
      postClock();
    }
  };

  // Why a trick can't start right now ('' = it can).
  const funBlocker = (store, kind) => {
    const v = store.state.vote;
    const occupied = occupiedSeats(store).length;
    if (!store.getters?.['user/isStoryteller']) return 'storyteller only';
    if (wheel || shutUp || carousel || markTease || handFx) return 'another trick is on';
    if (v.nomination) return 'nomination open';
    if (kind === 'chairs' && store.state.game?.isRunning) return 'game running';
    if (kind !== 'bomb' && occupied < 2) return 'too few players';
    return '';
  };

  const handleFun = async (kind) => {
    const store = getStore();
    if (!store?.state?.vote) return;
    if (fun) {
      const same = fun.kind === kind || kind === 'stop';
      await funEnd(true);
      if (same) return;
    }
    if (!FUN_KINDS.includes(kind) || funBlocker(store, kind)) return;
    fun = { kind, status: 'running', timers: new Set(), restore: null, info: null };
    const players = () => store.state.players?.players ?? [];
    const n = seatCount(store);
    // Seats added or removed mid-trick: stop without putting anything back.
    const sameTable = () => seatCount(store) === n;

    if (kind === 'chairs') {
      // Before the game: a few visible reshuffles, the last one stays.
      let left = 8;
      const step = async (s) => {
        if (!sameTable() || s.state.game?.isRunning || s.state.vote.nomination) { await funEnd(false); return; }
        const order = [...Array(n).keys()];
        for (let i = n - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [order[i], order[j]] = [order[j], order[i]]; }
        await s.dispatch('players/movePlayers', order);
        if (--left <= 0) { await funEnd(false); return; }
        funLater(step, left > 2 ? 350 : 700);
      };
      funLater(step, 100);
    }

    if (kind === 'teleport') {
      // Two random players trade seats, and trade back 5 s later.
      const occ = occupiedSeats(store);
      const a = pickRandom(occ);
      const b = pickRandom(occ.filter(x => x !== a));
      const idA = players()[a].id;
      const idB = players()[b].id;
      const swapOrder = () => { const o = [...Array(n).keys()]; [o[a], o[b]] = [o[b], o[a]]; return o; };
      fun.info = { seats: [a, b] };
      fun.restore = async (s) => {
        const p = s.state.players?.players ?? [];
        if (sameTable() && !s.state.vote.nomination && p[a]?.id === idB && p[b]?.id === idA) await s.dispatch('players/movePlayers', swapOrder());
      };
      await store.dispatch('players/movePlayers', swapOrder());
      funLater(() => funEnd(true), 5000);
    }

    if (kind === 'ghost') {
      // A living player's death shroud flickers for a second or so. A plain
      // status commit adds no death to the game's history (only the app's
      // own token menu does that), and it always ends alive.
      const living = occupiedSeats(store).filter(i => !players()[i]?.status?.includes?.('dead'));
      if (!living.length) { fun = null; return; }
      const seat = pickRandom(living);
      const id = players()[seat].id;
      fun.info = { seat };
      fun.restore = async (s) => { if (s.state.players?.players?.[seat]?.id === id) setFlag(s, seat, 'dead', false); };
      let flips = 0;
      const beats = [140, 220, 120, 300, 160, 450];
      const step = async (s) => {
        if (s.state.players?.players?.[seat]?.id !== id) { await funEnd(false); return; }
        flips++;
        setFlag(s, seat, 'dead', flips % 2 === 1);
        if (flips >= beats.length) { await funEnd(); return; }
        funLater(step, beats[flips]);
      };
      funLater(step, 100);
    }

    if (kind === 'bomb') {
      // The day timer becomes a 10 s bomb, "goes off", then the real timer is back.
      const t = store.state.session?.timer ?? {};
      const prev = { expiration: t.expiration ?? 0, title: t.title ?? '', isPausedDuringVotes: !!t.isPausedDuringVotes, paused: t.paused ?? 0 };
      const setTimer = (s, x) => { s.commit('session/setTimer', x); debouncedSend(); };
      fun.restore = async (s) => setTimer(s, quietPrev(prev));
      setTimer(store, { expiration: Date.now() + 10000, title: '💣 Bomb', isPausedDuringVotes: false, paused: 0 });
      // Swapped for the boom while the countdown still shows ~2 s, so it never
      // reaches zero (which would gong). The boom itself is a frozen title.
      funLater((s) => {
        fun.status = 'boom';
        const now = Date.now();
        setTimer(s, { expiration: now + 4000, title: '💥 Boom! …just kidding', isPausedDuringVotes: false, paused: now });
        funLater(() => funEnd(true), 4000);
      }, 8500);
    }

    postClock();
  };

  // ── Hands (storyteller) ──
  // Until the count starts, hands are only a show of intent: nothing counts
  // before the clock locks a seat. So while a nomination is open and not yet
  // being counted, the storyteller can move hands too — each change goes to
  // everyone as a storyteller `vote` frame (see setHand).
  const handsFree = (v) => Array.isArray(v?.nomination) && !v.isInProgress && (v.locked ?? 0) <= 0 && v.locked !== -1;
  const handOf = (v, seat) => Number(v.votes?.[seat]) || 0;
  // Seats whose hand can go up: someone sits there, and a dead player still
  // has their ghost vote (or the nominee is a traveller, where it isn't spent).
  const canRaise = (store, seat) => {
    const v = store.state.vote;
    const players = store.state.players?.players ?? [];
    const p = players[seat];
    if (!p || p.id == null) return false;
    const nomineeIsTraveller = players[v.nomination?.[1]]?.role?.team === 'traveller';
    return !(p.status?.includes?.('voteless') && !nomineeIsTraveller);
  };
  // A storyteller's castVote commit stays on their own screen (botc.app only
  // sends a player's own hand), so it goes out as a storyteller `vote` frame,
  // which every client accepts for any seat (sendVote above).
  const setHand = (store, seat, value) => { if (!sendVote(store, seat, value)) store.commit('vote/castVote', { index: seat, value }); };

  // Hand tricks: a few seconds of moving hands, then each one goes back to
  // what it was — unless its player moved it in the meantime, which wins.
  // If the count starts or the nomination closes mid-trick, it stops and
  // puts the hands back at once (checkHandFx), before the clock locks anyone.
  // Clicking any trick while one runs stops it the same way.
  let handFx = null; // { kind, nomKey, touched: Map(seat → { orig, set }), timer }
  const fxSet = (store, seat, value) => {
    const v = store.state.vote;
    if (!handFx.touched.has(seat)) handFx.touched.set(seat, { orig: handOf(v, seat), set: null });
    handFx.touched.get(seat).set = value;
    if (handOf(v, seat) !== value) setHand(store, seat, value);
  };
  const fxRestore = (store, seat) => fxSet(store, seat, handFx.touched.get(seat)?.orig ?? handOf(store.state.vote, seat));
  const fxStop = (store) => {
    const fx = handFx;
    if (!fx) return;
    handFx = null;
    clearTimeout(fx.timer);
    const v = store.state.vote;
    if (nomKeyOf(v) === fx.nomKey) {
      for (const [seat, { orig, set }] of fx.touched) {
        if (set !== orig && handOf(v, seat) === set) setHand(store, seat, orig);
      }
    }
    postClock();
  };
  const checkHandFx = (store) => {
    const v = store.state.vote;
    if (handFx && (!handsFree(v) || nomKeyOf(v) !== handFx.nomKey)) fxStop(store);
  };
  // Runs one step every `delay` ms, then puts everything back.
  const fxRun = (store, kind, steps, delay) => {
    handFx = { kind, nomKey: nomKeyOf(store.state.vote), touched: new Map(), timer: null };
    let i = 0;
    const tick = () => {
      const s = getStore();
      if (!s || handFx?.kind !== kind) return;
      if (i >= steps.length) { fxStop(s); return; }
      steps[i++](s);
      if (handFx) handFx.timer = setTimeout(tick, delay);
    };
    tick();
    postClock();
  };
  // Occupied seats from the one after the nominee, clockwise — the clock's order.
  const seatsFromNominee = (store) => {
    const n = seatCount(store);
    const nominee = store.state.vote.nomination[1];
    return Array.from({ length: n }, (_, j) => (nominee + 1 + j) % n).filter(seat => canRaise(store, seat));
  };

  // Mexican wave: hands go up round the circle in the clock's order, each
  // dropping back two seats later, so a little band of hands travels round.
  const WAVE_STEP_MS = 160;
  const WAVE_WIDTH = 2;
  const startWave = (store) => {
    const seats = seatsFromNominee(store);
    const steps = Array.from({ length: seats.length + WAVE_WIDTH }, (_, k) => (s) => {
      if (k < seats.length) fxSet(s, seats[k], 1);
      if (k >= WAVE_WIDTH) fxRestore(s, seats[k - WAVE_WIDTH]);
    });
    fxRun(store, 'wave', steps, WAVE_STEP_MS);
  };

  // Hand roulette: random hands flick up and down for a few seconds.
  const ROULETTE_STEP_MS = 140;
  const ROULETTE_STEPS = 25;
  const startRoulette = (store) => {
    const seats = seatsFromNominee(store);
    if (!seats.length) return;
    const steps = Array.from({ length: ROULETTE_STEPS }, () => (s) => {
      const seat = seats[Math.floor(Math.random() * seats.length)];
      fxSet(s, seat, handOf(s.state.vote, seat) ? 0 : 1);
    });
    fxRun(store, 'roulette', steps, ROULETTE_STEP_MS);
  };

  const handleVoteDrive = (msg) => {
    const store = getStore();
    const v = store?.state?.vote;
    if (msg.action === 'type' && v) {
      // The app's nomination-type toggle: not mid-count, not while the Big Wig
      // forces its own type. Switching with a nomination open moves it into or
      // out of the accusation stage, as the app does.
      const npcs = store.state.players?.npcs ?? [];
      if (v.locked > 0 || v.isInProgress || npcs.some(r => r?.id === 'bigwig')) return;
      if (!['regular', 'focus', 'phases'].includes(msg.value)) return;
      store.commit('vote/setNominationType', msg.value);
      if (v.nomination) {
        if (msg.value === 'phases' && v.locked === 0) store.commit('vote/lockVote', -3);
        else if (msg.value !== 'phases' && v.locked < -1) store.commit('vote/lockVote', 0);
      }
      postClock();
      return;
    }
    // Not driving: start from whatever speed the app has now.
    if (v && !drive.active) drive.speed = v.speed;
    if (msg.action === 'speed' && v && !v.nomination) {
      // Like botc.app's settings slider: a speed for the next vote, set with no
      // nomination open. It reaches players with the next voteInProgress frame.
      drive.speed = clampMs(Number(msg.ms) || drive.speed);
      drive.baseSpeed = null;
      store.commit('vote/setVotingSpeed', drive.speed);
      postClock();
      return;
    }
    if (!v?.nomination) return;
    const n = seatCount(store);
    if (!n) return;
    switch (msg.action) {
      case 'start':
      case 'countdown': {
        if (v.isInProgress) return; // already running: patterns and speed take over instead
        if (msg.pattern) drive.pattern = msg.pattern;
        drive.active = true;
        drive.faked = false;
        drive.stumbles = 0;
        drive.baseSpeed ??= drive.speed;
        if (!v.isInProgress) {
          // Same openings as the app's Start (hand on the nominee, a beat, go)
          // and Countdown (locked -1 plays the 3-2-1 for everyone, 4s, go).
          const countdown = msg.action === 'countdown';
          lockTo(store, countdown ? -1 : 0);
          store.commit('vote/setVotingSpeed', drive.speed);
          store.commit('vote/toggleVoteInProgress', true);
          driveSchedule(store, countdown ? 4000 : 1000);
        }
        break;
      }
      case 'pattern':
        if (!drive.active) Object.assign(drive, { faked: false, stumbles: 0 }); // taking over a count the app started
        drive.pattern = msg.pattern;
        drive.baseSpeed ??= drive.speed;
        if (v.isInProgress && !drive.active) { drive.active = true; driveSchedule(store, drive.speed); }
        break;
      case 'speed':
        drive.speed = clampMs(Number(msg.ms) || drive.speed);
        drive.baseSpeed = drive.speed; // a deliberate pick becomes the new baseline
        broadcastSpeed(store, drive.speed);
        // Mid-count, the app's own interval would keep its old rate while
        // players' hands animate at the new one — so a speed change takes over.
        if (v.isInProgress && v.voteTimer !== 'paused') {
          drive.active = true;
          driveSchedule(store, drive.speed);
        }
        break;
      case 'pause':
        if (v.isInProgress && v.voteTimer !== 'paused') store.commit('vote/setVoteTimer', 'paused');
        break;
      case 'resume':
        if (v.isInProgress && v.voteTimer === 'paused') { drive.active = true; driveSchedule(store, drive.speed); }
        break;
      case 'step': {
        if (!v.isInProgress) return;
        const locked = Math.min(n, Math.max(1, Math.max(v.locked, 0) + (msg.delta < 0 ? -1 : 1)));
        lockTo(store, locked);
        afterManualMove(store);
        break;
      }
      case 'point': {
        if (!v.isInProgress) return;
        // The hand sits on nominee + locked; the nominee itself is the last stop.
        const nominee = v.nomination[1];
        const locked = ((Number(msg.seat) - nominee) % n + n) % n || n;
        lockTo(store, locked);
        afterManualMove(store);
        break;
      }
      case 'finish':
        if (!v.isInProgress) return;
        lockTo(store, n + 1);
        driveEnd(store);
        break;
      case 'reset':
        // The app's Reset: clock off, hand home, count over.
        drive.active = false;
        drive.faked = false;
        drive.stumbles = 0;
        store.commit('vote/setVoteTimer');
        lockTo(store, 0);
        store.commit('vote/setSelectedPlayer', -1);
        store.commit('vote/toggleVoteInProgress', false);
        if (drive.baseSpeed) { drive.speed = drive.baseSpeed; store.commit('vote/setVotingSpeed', drive.speed); }
        drive.baseSpeed = null;
        break;
      case 'mark':
        // The app's Mark: refused mid-count or on a secret vote; marks (or, on a
        // tie with the marked player, unmarks) and always closes the nomination.
        if (v.isHidden || v.isInProgress) return;
        if (store.state.players.players[v.nomination[1]]?.role?.team !== 'traveller') {
          store.dispatch('vote/setMarkedPlayer');
        }
        closeNomination(store);
        break;
      case 'close':
        closeNomination(store);
        break;
      case 'hand': {
        // Raise or lower one player's hand — before the count only. A raised
        // hand stays up into the count unless its player lowers it.
        const seat = Number(msg.seat);
        if (!handsFree(v) || !Number.isInteger(seat) || seat < 0 || seat >= n) return;
        if (handOf(v, seat)) setHand(store, seat, 0);
        else if (canRaise(store, seat)) setHand(store, seat, 1);
        break;
      }
      case 'wave':
        if (handFx) { fxStop(store); break; }
        if (handsFree(v)) startWave(store);
        break;
      case 'roulette':
        if (handFx) { fxStop(store); break; }
        if (handsFree(v)) startRoulette(store);
        break;
      case 'next-phase':
        // Accusation & defense: accusation (-3) → defense (-2) → open chat (0).
        if (v.locked === -3) store.commit('vote/lockVote', -2);
        else if (v.locked === -2) store.commit('vote/lockVote', 0);
        break;
      case 'secret':
        if (v.isInProgress || v.locked > 0) return;
        store.commit('vote/toggleIsHidden', !v.isHidden);
        break;
      case 'attorney': {
        // Big Wig's defense attorney; -1 clears it.
        const seat = Number(msg.seat);
        store.commit('vote/setSelectedPlayer', Number.isInteger(seat) && seat >= 0 && seat < n ? seat : -1);
        break;
      }
      case 'release': {
        // Hand the clock back to the app's own steady tick at the current speed.
        drive.active = false;
        if (v.isInProgress && v.voteTimer !== 'paused') {
          store.commit('vote/setVoteTimer', setInterval(() => {
            const s = getStore();
            if (!s?.state?.vote?.nomination) return;
            s.commit('vote/lockVote');
            if (s.state.vote.locked > seatCount(s)) {
              s.commit('vote/setVoteTimer');
              s.commit('vote/toggleVoteInProgress', false);
            }
          }, v.speed));
        }
        break;
      }
    }
    postClock();
  };

  // ── Show: Traveller's arrival ──
  // When a traveller joins a running game, an empty seat "drives" them in:
  // it comes round the circle to their seat and leaves, with "🧳" on the
  // timer. Only while switched on in the panel, between nominations, and
  // never over another show.
  let arrivalAuto = true;
  let arrivalSeen = null; // Set of "userId|roleId" (null until primed)
  const ARRIVAL_STEP_MS = 260;
  SHOW_HOOKS.push((store, mutation) => {
    if (!mutation.type.startsWith('players/') && !mutation.type.startsWith('game/')) return;
    const players = store.state.players?.players ?? [];
    const now = players.flatMap((p, seat) => (p?.id != null && p.role?.team === 'traveller' ? [{ seat, key: `${p.id}|${p.role.id}` }] : []));
    if (!arrivalSeen) { arrivalSeen = new Set(now.map(x => x.key)); return; }
    for (const x of now) {
      if (arrivalSeen.has(x.key)) continue;
      arrivalSeen.add(x.key);
      if (!arrivalAuto || !showIsST(store) || showRun || !store.state.game?.isRunning) continue;
      if (!showSeatsFree(store) || seatCount(store) >= MAX_SEATS) continue;
      const n = seatCount(store);
      showBegin(store, 'arrival', (s) => showDropEmpties(s, 1));
      showRun.info = { seat: x.seat };
      showTitle(store, tr(`🧳 Here comes ${showName(store, x.seat)}…`, `🧳 Přijíždí ${showName(store, x.seat)}…`), 4000 + n * ARRIVAL_STEP_MS);
      // The empty seat starts at the end and stops just after the traveller.
      const end = showWalkEmpty(Array(Math.max(0, n - x.seat - 1)).fill(-1), ARRIVAL_STEP_MS);
      showLater(() => showEnd(), end + 1500);
    }
  });
  SHOW_STATE.arrival = () => ({ auto: arrivalAuto });
  SHOWS.arrival = ({ value }) => { arrivalAuto = !!value; postClock(); };

  const readStorage = () => {
    const raw = {};
    for (const key of STORAGE_KEYS) {
      const val = localStorage.getItem(key);
      if (val === null) continue;
      try { raw[key] = JSON.parse(val); }
      catch { raw[key] = val; }
    }
    return raw;
  };

  // ── Show: Nomination queue ──
  // Players who want to nominate raise their own hand (between nominations);
  // the timer title shows who's next and who follows, in the order the hands
  // went up. A lowered hand leaves the queue; whoever nominates is done.
  // Hands raised while a nomination is open are votes, so they're left alone.
  let queue = null; // [seat] while the queue show runs
  const QUEUE_MS = 15 * 60 * 1000;
  const queueTitle = (store) => {
    if (showRun?.kind !== 'queue' || !queue) return;
    const names = queue.map(seat => showName(store, seat));
    const title = !names.length ? tr('✋ Want to nominate? Raise your hand', '✋ Chceš nominovat? Zvedni ruku')
      : names.length === 1 ? tr(`🗣️ Next to nominate: ${names[0]}`, `🗣️ Nominuje: ${names[0]}`)
      : tr(`🗣️ Next: ${names[0]} · then ${names.slice(1, 4).join(', ')}`, `🗣️ Nominuje: ${names[0]} · pak ${names.slice(1, 4).join(', ')}`);
    const prev = showRun.prevTimer;
    const expiration = prev.expiration > Date.now() ? prev.expiration : Date.now() + QUEUE_MS;
    if (store.state.session?.timer?.title !== title) showSetTimer(store, { ...prev, expiration, title });
    showRun.info = { queue: names };
  };
  const queueSync = (store) => {
    if (!queue || Array.isArray(store.state.vote?.nomination)) return;
    const raised = showRaised(store);
    const before = queue.join();
    queue = queue.filter(seat => raised.includes(seat));
    for (const seat of raised) if (!queue.includes(seat)) queue.push(seat);
    if (queue.join() !== before) { queueTitle(store); postClock(); }
  };
  SHOW_HOOKS.push((store, mutation) => {
    if (!queue) return;
    if (mutation.type.startsWith('vote/')) {
      const nom = store.state.vote?.nomination;
      if (Array.isArray(nom) && queue.includes(nom[0])) { queue = queue.filter(seat => seat !== nom[0]); queueTitle(store); postClock(); }
      if (!Array.isArray(nom)) queueSync(store);
    }
    if (mutation.type === 'session/raiseHand' || mutation.type === 'session/setRaisedHands') queueSync(store);
  });
  SHOWS.queue = ({ action }) => {
    const store = getStore();
    if (!store || !showIsST(store)) return;
    if (action === 'next') { if (queue?.length) { queue.shift(); queueTitle(store); postClock(); } return; }
    if (showRun?.kind === 'queue') { showEnd(); return; }
    showBegin(store, 'queue', () => { queue = null; });
    queue = [];
    showSay(tr('✋ Nomination queue: raise your hand if you want to nominate — you go in the order you raised it.',
      '✋ Fronta nominací: kdo chce nominovat, zvedne ruku — na řadu přijdete v pořadí zvednutí.'));
    queueSync(store);
    queueTitle(store);
    postClock();
  };

  // Returns [{name, pronouns}] for players in seat order (grimoire, #center only).
  // Nameless plates are kept as placeholders — buildState pairs names to seat
  // tokens by index, so dropping one would shift every later player's name up
  // a seat. An empty name is normalized to null and resolved downstream.
  const scrapeNameplates = () => {
    return [...document.querySelectorAll('#center .nameplate')]
      .map(el => ({
        name: el.querySelector('.name')?.innerText?.trim() || null,
        pronouns: el.querySelector('.pronouns')?.innerText?.trim() || null,
      }));
  };

  const scrapeStorytellersFromDOM = () => {
    return [...document.querySelectorAll('#left .nameplate .name')]
      .map(el => el.innerText.trim())
      .filter(Boolean);
  };

  // ── Show: First come, first seated ──
  // Before the game: players raise their own hand, and Seat them puts them
  // in seats 1, 2, 3… in the order the hands went up; everyone else keeps
  // their order after them. Clicking the show again without seating cancels.
  let firstCome = null; // [userId] in the order the hands went up
  const firstComeSync = (store) => {
    if (!firstCome) return;
    const raised = new Set(showRaised(store).map(seat => String(store.state.players.players[seat].id)));
    const before = firstCome.join();
    firstCome = firstCome.filter(id => raised.has(id));
    for (const id of raised) if (!firstCome.includes(id)) firstCome.push(id);
    if (firstCome.join() !== before) {
      const names = firstCome.map(id => showName(store, store.state.players.players.findIndex(p => String(p?.id) === id)));
      showRun.info = { order: names };
      showTitle(store, names.length ? `🪑 ${names.slice(0, 6).join(' · ')}${names.length > 6 ? ' …' : ''}` : tr('🪑 Raise your hand to pick your seat', '🪑 Zvedni ruku a vyber si místo'), 10 * 60 * 1000);
      postClock();
    }
  };
  SHOW_HOOKS.push((store, mutation) => {
    if (showRun?.kind === 'firstCome' && (mutation.type === 'session/raiseHand' || mutation.type === 'session/setRaisedHands')) firstComeSync(store);
  });
  SHOWS.firstCome = async ({ action }) => {
    const store = getStore();
    if (!store || !showIsST(store)) return;
    if (action === 'seat') {
      if (showRun?.kind !== 'firstCome' || store.state.game?.isRunning || store.state.vote?.nomination) return;
      const players = store.state.players?.players ?? [];
      const firsts = firstCome.map(id => players.findIndex(p => String(p?.id) === id)).filter(i => i >= 0);
      const rest = [...players.keys()].filter(i => !firsts.includes(i));
      const names = firsts.map(seat => showName(store, seat));
      await store.dispatch('players/movePlayers', [...firsts, ...rest]);
      showSay(tr(`🪑 Seated: ${names.join(', ')}`, `🪑 Usazeni: ${names.join(', ')}`));
      showEnd();
      return;
    }
    if (showRun?.kind === 'firstCome') { showEnd(); return; }
    if (store.state.game?.isRunning) return;
    showBegin(store, 'firstCome', () => { firstCome = null; });
    firstCome = [];
    showSay(tr('🪑 Raise your hand: you will be seated in the order you raised it.', '🪑 Zvedněte ruku: usadím vás v pořadí, v jakém ji zvednete.'));
    showRun.info = { order: [] };
    showTitle(store, tr('🪑 Raise your hand to pick your seat', '🪑 Zvedni ruku a vyber si místo'), 10 * 60 * 1000);
    firstComeSync(store);
  };

  // botc.app's own list of everyone in the session (players, storytellers,
  // spectators, online or not): user id → { id, username, pronouns, isOnline, … }.
  // The server fills it on join and keeps it current, whatever panels are open.
  const sessionUsers = () => {
    const users = getStore()?.state?.session?.users;
    return typeof users?.get === 'function' ? users : null;
  };
  const sessionUser = (id) => (id ? sessionUsers()?.get(id) ?? null : null);

  // ── Show: Character quiz ──
  // The ability goes to the public chat; then the timer offers the options
  // one at a time and players raise a hand on the one they think it is
  // (hands go down between options). Whoever backed only the right one is
  // named in the chat.
  const QUIZ_TURN_MS = 7000;
  const QUIZ_GAP_MS = 3000;
  SHOWS.quiz = ({ ability, options, answer }) => {
    const store = getStore();
    if (!store || !showIsST(store)) return;
    if (showRun?.kind === 'quiz') { showEnd(); return; }
    if (!ability || !Array.isArray(options) || options.length < 2 || !options.includes(answer)) return;
    const backers = options.map(() => new Set());
    showBegin(store, 'quiz');
    showSay(tr(`🧩 Which character is it? "${ability}"`, `🧩 Která postava to je? „${ability}“`));
    showTitle(store, tr('🧩 Which character? Read the chat', '🧩 Která postava? Čti chat'), 7000);
    let t = 6000;
    const letters = ['🅰️', '🅱️', '🅲', '🅳'];
    options.forEach((name, i) => {
      let before = new Set();
      showLater((s) => { before = new Set(showRaised(s)); showRun.info = { option: name }; showTitle(s, `${letters[i] ?? '•'} ${name}? ✋`, QUIZ_TURN_MS + 1500); postClock(); }, t);
      t += QUIZ_TURN_MS;
      showLater((s) => {
        for (const seat of showRaised(s)) if (!before.has(seat)) backers[i].add(seat);
        showTitle(s, tr('✋⬇️ Hands down', '✋⬇️ Ruce dolů'), QUIZ_GAP_MS + 1500);
      }, t);
      t += QUIZ_GAP_MS;
    });
    showLater((s) => {
      const right = options.indexOf(answer);
      const winners = [...backers[right]].filter(seat => backers.every((b, i) => i === right || !b.has(seat)));
      showTitle(s, `✅ ${answer}`, 7000);
      showSay(winners.length
        ? tr(`✅ It's the ${answer}! Right: ${winners.map(seat => showName(s, seat)).join(', ')}`, `✅ Je to ${answer}! Uhodli: ${winners.map(seat => showName(s, seat)).join(', ')}`)
        : tr(`✅ It's the ${answer}! Nobody got it`, `✅ Je to ${answer}! Nikdo neuhodl`));
    }, t);
    showLater(() => showEnd(), t + 6000);
  };

  // Returns [{id, name}] for spectators: session users who hold no seat and
  // aren't a storyteller (botc.app's own `user/isSpectator` rule). Gone ones
  // stay listed, so their old messages still resolve to a name.
  const sessionSpectators = () => {
    const users = sessionUsers();
    if (!users) return scrapeSpectators();
    const seated = getStore()?.getters?.['players/seatedPlayerMap'];
    return [...users.values()]
      .filter(u => u?.id && u.username && !seated?.has(u.id))
      .map(u => ({ id: String(u.id), name: u.username }));
  };

  // ── Show: Final day ──
  // When a day starts with three players alive (travellers aside),
  // a 🔥 title and a public message; the day timer then runs on with
  // FINAL_DAY_EXTRA_MS more. Once per game, and only while switched on in the
  // panel; the panel can also start it by hand.
  const FINAL_DAY_EXTRA_MS = 3 * 60 * 1000;
  let finaleAuto = true;
  let finaleDoneFor = null; // the game (its start entry) it already ran for
  const finaleGameKey = (store) => [...(store.state.game?.history ?? [])].reverse().find(h => h.type === 'start')?.id ?? null;
  const finaleAlive = (store) => showOccupied(store).filter(seat => {
    const p = store.state.players.players[seat];
    return !p.status?.includes?.('dead') && p.role?.team !== 'traveller';
  });
  const runFinale = (store) => {
    const alive = finaleAlive(store);
    finaleDoneFor = finaleGameKey(store);
    showBegin(store, 'finale');
    const run = showRun;
    const prev = run.prevTimer;
    run.prevTimer = {
      ...prev,
      title: `🔥 ${prev.title || tr('Final day', 'Finálový den')}`,
      expiration: prev.expiration > Date.now() ? prev.expiration + FINAL_DAY_EXTRA_MS : prev.expiration,
    };
    showLater((s) => showTitle(s, tr(`🔥 FINAL DAY — ${alive.length} alive`, `🔥 FINÁLE — ${alive.length} živí`), 9000), 0);
    showLater((s) => showSay(tr(`🔥 Final day! Still alive: ${alive.map(seat => showName(s, seat)).join(', ')}.`,
      `🔥 Finálový den! Naživu zůstávají: ${alive.map(seat => showName(s, seat)).join(', ')}.`)), 1500);
    showLater(() => showEnd(), 8000);
  };
  let finalePrimed = false;
  SHOW_HOOKS.push((store, mutation) => {
    const game = store.state.game;
    const due = () => game?.isRunning && !store.getters['game/isNight'] && finaleAlive(store).length === 3;
    // Opened mid-way through a final day (a reload): it already began.
    if (!finalePrimed) { finalePrimed = true; if (due()) finaleDoneFor = finaleGameKey(store); }
    if (!finaleAuto || showRun || !mutation.type.startsWith('game/')) return;
    if (!due() || !showIsST(store) || finaleDoneFor === finaleGameKey(store)) return;
    setTimeout(() => { const s = getStore(); if (s && !showRun && !s.getters['game/isNight']) runFinale(s); }, 1500);
    finaleDoneFor = finaleGameKey(store);
  });
  SHOW_STATE.finale = () => ({ auto: finaleAuto });
  SHOWS.finale = ({ action, value }) => {
    const store = getStore();
    if (!store || !showIsST(store)) return;
    if (action === 'auto') { finaleAuto = !!value; postClock(); return; }
    if (showRun?.kind === 'finale') { showEnd(); return; }
    runFinale(store);
  };

  // DOM fallback: spectators visible in the users panel (only while it's open)
  const scrapeSpectators = () => {
    return [...document.querySelectorAll('li.spectator')]
      .map(el => {
        const idCls = [...el.classList].find(c => c.startsWith('id-'));
        const id = idCls ? idCls.replace('id-', '') : null;
        const name = el.querySelector('.name')?.textContent?.trim() ?? null;
        return id && name ? { id, name } : null;
      })
      .filter(Boolean);
  };

  // ── Show: Travellers ──
  // A traveller joining a running game gets a public welcome with
  // their (public) character. An exile — a nomination of a traveller — puts
  // "🧳 Exile: …" on the timer until the nomination closes. Both only while
  // switched on in the panel, and never over another show.
  let travAuto = true;
  let travSeen = null; // Set of "userId|roleId" already greeted (null until primed)
  SHOW_HOOKS.push((store, mutation) => {
    if (!travAuto || !showIsST(store)) return;
    if (mutation.type.startsWith('players/') || mutation.type.startsWith('game/')) {
      const players = store.state.players?.players ?? [];
      const now = players.flatMap((p, seat) => (p?.id != null && p.role?.team === 'traveller' ? [{ seat, key: `${p.id}|${p.role.id}`, role: p.role.name ?? p.role.id }] : []));
      if (!travSeen) { travSeen = new Set(now.map(x => x.key)); return; }
      for (const x of now) {
        if (travSeen.has(x.key)) continue;
        travSeen.add(x.key);
        if (!store.state.game?.isRunning) continue;
        showSay(tr(`🧳 A traveller arrives: ${showName(store, x.seat)} as the ${x.role}.`,
          `🧳 Přichází cestovatel: ${showName(store, x.seat)} jako ${x.role}.`));
      }
    }
    if (mutation.type.startsWith('vote/')) {
      const nom = store.state.vote?.nomination;
      const nominee = Array.isArray(nom) ? store.state.players?.players?.[nom[1]] : null;
      if (nominee?.role?.team === 'traveller' && !showRun) {
        showBegin(store, 'exile');
        showRun.info = { seat: nom[1] };
        const prev = showRun.prevTimer;
        showSetTimer(store, { ...prev, title: tr(`🧳 Exile: ${showName(store, nom[1])}`, `🧳 Vyhnání: ${showName(store, nom[1])}`),
          expiration: prev.expiration > Date.now() ? prev.expiration : Date.now() + 5 * 60 * 1000 });
      } else if (showRun?.kind === 'exile' && (!Array.isArray(nom) || nom[1] !== showRun.info?.seat)) {
        showEnd();
      }
    }
  });
  SHOW_STATE.travellers = () => ({ auto: travAuto });
  SHOWS.travellers = ({ value }) => {
    travAuto = !!value;
    if (!travAuto && showRun?.kind === 'exile') showEnd();
    postClock();
  };

  // Returns [{id, name, team}] from the script sheet in the DOM
  const scrapeScriptRoles = () => {
    return [...document.querySelectorAll('li[class*="team-"][class*="role-"]')]
      .map(el => {
        const cls = [...el.classList];
        const roleId = (cls.find(c => c.startsWith('role-')) ?? '').replace('role-', '');
        const team = (cls.find(c => c.startsWith('team-')) ?? '').replace('team-', '');
        const name = el.querySelector('.name')?.title?.trim() ?? null;
        const iconStyle = el.querySelector('.icon')?.style?.backgroundImage ?? '';
        const iconUrl = iconStyle.match(/url\("?([^"')]+)"?\)/)?.[1] ?? null;
        return roleId && name ? { id: roleId, name, team, iconUrl } : null;
      })
      .filter(Boolean);
  };

  // ── Show: Demon bets ──
  // A hand poll round the table: who's the Demon? The tally goes to the
  // public chat; once the game has ended, so does who the Demon really was.
  SHOWS.demonBets = () => {
    const store = getStore();
    if (!store || !showIsST(store)) return;
    if (showRun?.kind === 'demonBets') { showEnd(); return; }
    showPoll(store, 'demonBets', {
      intro: tr('🎯 Who is the Demon? Raise your hand on your pick', '🎯 Kdo je démon? Zvedni ruku u svého tipu'),
      ask: (name) => tr(`🎯 Is ${name} the Demon? ✋`, `🎯 Je ${name} démon? ✋`),
      done: (s, results) => {
        const tally = results.filter(r => r.votes > 0).map(r => `${r.name} ${r.votes}`).join(' · ');
        const lines = [tally ? tr(`🎯 Demon bets: ${tally}`, `🎯 Sázky na démona: ${tally}`)
          : tr('🎯 Demon bets: no hands', '🎯 Sázky na démona: žádná ruka')];
        const ended = (s.state.game?.history ?? []).some(h => h.type === 'end');
        if (ended) {
          const demons = (s.state.players?.players ?? []).flatMap((p, seat) => (p?.id != null && p.role?.team === 'demon' ? [showName(s, seat)] : []));
          if (demons.length) lines.push(tr(`😈 The Demon was: ${demons.join(', ')}`, `😈 Démonem byl: ${demons.join(', ')}`));
        }
        showSay(lines);
      },
    });
  };

  // Returns [{alignment, roleId, team, isDead}] in seat order from .player elements
  const scrapePlayerTokens = () => {
    return [...document.querySelectorAll('#center .player:not(.player-avatar)')]
      .map(el => {
        const classes = el.className.split(' ');
        const alignment = classes.includes('alignment-g') ? 'good'
                        : classes.includes('alignment-e') ? 'evil' : '';
        const isDead = classes.includes('dead');

        const token = el.querySelector('.token');
        const tokenClasses = token ? token.className.split(' ') : [];
        const roleId = (tokenClasses.find(c => c.startsWith('role-')) ?? '').replace('role-', '');
        const team = (tokenClasses.find(c => c.startsWith('team-')) ?? '').replace('team-', '');

        return { alignment, roleId, team, isDead };
      });
  };

  // ── Show: Speaker queue ──
  // Who wants to speak raises their own hand; the timer title shows who has
  // the floor and who's next, in the order the hands went up, and the day
  // timer keeps running. Next gives the floor on. A lowered hand leaves the
  // queue (the speaker keeps the floor until Next). Hands raised while a
  // nomination is open are votes, so they're left alone.
  let speakers = null; // [seat]; the first has the floor
  const speakersTitle = (store) => {
    if (showRun?.kind !== 'speakers' || !speakers) return;
    const names = speakers.map(seat => showName(store, seat));
    const title = !names.length ? tr('🎤 Want to speak? Raise your hand', '🎤 Chceš mluvit? Zvedni ruku')
      : names.length === 1 ? tr(`🎤 ${names[0]} has the floor`, `🎤 Mluví: ${names[0]}`)
      : tr(`🎤 ${names[0]} · next ${names.slice(1, 4).join(', ')}`, `🎤 Mluví: ${names[0]} · pak ${names.slice(1, 4).join(', ')}`);
    const prev = showRun.prevTimer;
    const expiration = prev.expiration > Date.now() ? prev.expiration : Date.now() + 15 * 60 * 1000;
    if (store.state.session?.timer?.title !== title) showSetTimer(store, { ...prev, expiration, title });
    showRun.info = { queue: names };
  };
  const speakersSync = (store) => {
    if (!speakers || Array.isArray(store.state.vote?.nomination)) return;
    const raised = showRaised(store);
    const before = speakers.join();
    speakers = speakers.filter((seat, i) => i === 0 || raised.includes(seat));
    for (const seat of raised) if (!speakers.includes(seat)) speakers.push(seat);
    if (speakers.join() !== before) { speakersTitle(store); postClock(); }
  };
  SHOW_HOOKS.push((store, mutation) => {
    if (!speakers) return;
    if (mutation.type === 'session/raiseHand' || mutation.type === 'session/setRaisedHands' || mutation.type === 'vote/nomination') speakersSync(store);
  });
  SHOWS.speakers = ({ action }) => {
    const store = getStore();
    if (!store || !showIsST(store)) return;
    if (action === 'next') {
      if (!speakers?.length) return;
      speakers.shift();
      const raised = showRaised(store);
      while (speakers.length && !raised.includes(speakers[0])) speakers.shift();
      speakersTitle(store);
      postClock();
      return;
    }
    if (showRun?.kind === 'speakers') { showEnd(); return; }
    showBegin(store, 'speakers', () => { speakers = null; });
    speakers = [];
    showSay(tr('🎤 Speaker queue: raise your hand to speak — you get the floor in the order you raised it.',
      '🎤 Fronta řečníků: kdo chce mluvit, zvedne ruku — slovo dostanete v pořadí zvednutí.'));
    speakersSync(store);
    speakersTitle(store);
    postClock();
  };

  // Raised hands outside nominations. botc.app's session.raisedHands is a Map
  // in raise order: raising adds the user at the end, changing the hand icon
  // keeps their place, lowering removes them (so a re-raise goes last), and
  // opening a nomination clears it. It holds no times, so each raise is
  // stamped here when the store applies it; the 150ms state debounce would
  // blur raises that land close together.
  const handRaisedAt = new Map();
  const syncRaisedHands = () => {
    const raised = getStore()?.state?.session?.raisedHands;
    if (!(raised instanceof Map)) return [];
    for (const id of handRaisedAt.keys()) if (!raised.has(id)) handRaisedAt.delete(id);
    const now = Date.now();
    return [...raised.keys()].map(id => {
      if (!handRaisedAt.has(id)) handRaisedAt.set(id, now);
      return { id: String(id), at: handRaisedAt.get(id) };
    });
  };

  // ── Show: Vote meter ──
  // While a vote is counted, the timer title shows the hands so far against
  // what an execution needs ("🗳️ 4/6 to execute"), then the timer is put
  // back. Only while switched on, and never over another show.
  let tachoAuto = true;
  const tachoNeeded = (store) => {
    const v = store.state.vote;
    const players = store.state.players?.players ?? [];
    const occupied = players.filter(p => p?.id != null);
    if (players[v.nomination?.[1]]?.role?.team === 'traveller') return Math.ceil(occupied.length / 2);
    const alive = occupied.filter(p => !p.status?.includes?.('dead')).length;
    return Math.max(Math.ceil(alive / 2), (v.highscore ?? 0) + 1);
  };
  SHOW_HOOKS.push((store, mutation) => {
    if (!mutation.type.startsWith('vote/')) return;
    const v = store.state.vote;
    const n = seatCount(store);
    const counting = Array.isArray(v.nomination) && !v.isHidden && (v.isInProgress || (v.locked > 0 && v.locked <= n));
    if (showRun?.kind === 'tacho' && !counting) { showLater(() => showEnd(), 2500); showRun.kind = 'tacho-done'; return; }
    if (!counting || !tachoAuto || !showIsST(store)) return;
    if (showRun && showRun.kind !== 'tacho') return;
    if (!showRun) showBegin(store, 'tacho');
    const nominee = v.nomination[1];
    const locked = Math.max(0, Math.min(v.locked, n));
    let yes = 0;
    for (let j = 1; j <= locked; j++) if (Number(v.votes?.[(nominee + j) % n])) yes++;
    const need = tachoNeeded(store);
    const title = yes >= need ? tr(`🗳️ ${yes}/${need} — enough to execute`, `🗳️ ${yes}/${need} — stačí na popravu`)
      : tr(`🗳️ ${yes}/${need} to execute`, `🗳️ ${yes}/${need} do popravy`);
    if (store.state.session?.timer?.title !== title) showTitle(store, title, 60 * 1000);
  });
  SHOW_STATE.tacho = () => ({ auto: tachoAuto });
  SHOWS.tacho = ({ value }) => {
    tachoAuto = !!value;
    if (!tachoAuto && showRun?.kind?.startsWith?.('tacho')) showEnd();
    postClock();
  };

  const buildState = () => {
    const storage = readStorage();
    const nameplates = scrapeNameplates();
    const tokens = scrapePlayerTokens();
    // localStorage's 'players' entry never reflects alignment edits (it's null there
    // even right after a confirmed store commit) — read it from the live store instead.
    const storePlayers = getStore()?.state?.players?.players ?? [];

    const hasStore = !!getStore()?.state?.players;

    // The store's seat array is the seat list. Without it, fall back to the DOM,
    // where nameplates are authoritative: extra .player elements appear when the
    // token picker is open.
    const playerCount = hasStore ? storePlayers.length : Math.min(tokens.length, nameplates.length);

    // First playerCount nameplates are players (in seat order); rest are storytellers
    const playerNames = nameplates.slice(0, playerCount);

    // Storytellers and their names from the store, by id. The DOM column and
    // the localStorage list are only a fallback, paired by position.
    const storeSTs = getStore()?.state?.players?.storytellers;
    const storytellers = Array.isArray(storeSTs) && storeSTs.length
      ? storeSTs.map(st => ({ id: st?.id ?? null }))
      : (storage.storytellers ?? []);
    const domSTNames = scrapeStorytellersFromDOM();
    const storytellerNames = storytellers
      .map((st, i) => sessionUser(st.id)?.username ?? domSTNames[i] ?? null)
      .filter(Boolean);

    // Build a lookup map from role id → role name
    const roleMap = {};
    for (const role of (storage.roles ?? [])) {
      if (role.id) roleMap[role.id] = role.name ?? role.id;
    }

    // Fallback ID list from game.history start entry (always present, has all player IDs)
    const historyIds = (storage.game?.history ?? [])
      .find(h => h.type === 'start')?.data?.players?.map(p => p.id) ?? [];

    const myUserId = getMyUserId();

    // Script roles: prefer the DOM script sheet (has icon URLs), but it only
    // exists while the script panel is rendered — fall back to localStorage
    // so role pickers keep working when the panel is closed. The companion
    // resolves missing icons from its bundled data by role id.
    const scrapedRoles = scrapeScriptRoles();
    const storageRoles = (storage.roles ?? [])
      .map(r => typeof r === 'string'
        ? { id: r, name: null, team: '', iconUrl: null }
        // Some custom roles carry image as [goodUrl, evilUrl] instead of a single string.
        : (r?.id ? { id: r.id, name: r.name ?? null, team: r.team ?? '', iconUrl: (Array.isArray(r.image) ? r.image[0] : r.image) ?? null } : null))
      .filter(Boolean);

    return {
      myUserId,
      phase: storage.game?.phase ?? null,
      isRunning: storage.game?.isRunning ?? false,
      history: storage.game?.history ?? [],
      players: Array.from({ length: playerCount }, (_, i) => {
        // Pair by array/DOM index, not by the stored .seat field — that field goes stale
        // after movePlayers/removePlayers reorders the array (the array position IS the
        // current seat; .seat is a leftover value that doesn't get updated on reorder).
        const stored = (storage.players ?? [])[i] ?? { seat: i };
        const live = storePlayers[i];
        const token = tokens[i] ?? {};
        const id = live?.id || stored.id || historyIds[i] || null;
        // Username and pronouns from the session's user list; the nameplate
        // still covers seats nobody holds and grimoires outside a session.
        const user = sessionUser(id);
        const roleId = roleIdOf(live?.role) || token.roleId || stored.role?.id || '';
        // Read straight from the live store, not the DOM-scraped token class or
        // localStorage: the grimoire always draws minion/demon tokens evil-red
        // regardless of their actual alignment field (so the DOM class is not a
        // reliable "unset" signal for them), and localStorage's mirror of this
        // field never updates at all. An unset field is genuinely unset — it must
        // not fall back to the DOM's team-implied color, or a cleared alignment on
        // an evil-team seat would immediately re-read back as "evil" from the DOM.
        const rawAlignment = storePlayers[i]?.alignment;
        const alignment = rawAlignment === 'g' ? 'good' : rawAlignment === 'e' ? 'evil' : '';
        return {
          ...stored,
          id,
          seat: i,
          name: user?.username || playerNames[i]?.name || null,
          pronouns: user?.pronouns || playerNames[i]?.pronouns || null,
          roleId,
          roleName: roleMap[roleId] ?? null,
          team: (typeof live?.role === 'object' && live.role?.team) || token.team || '',
          alignment,
          // Shallow copy — storePlayers[i].status is a live Vue reactive Proxy(Array),
          // which throws a DataCloneError if passed straight into postMessage.
          status: Array.isArray(storePlayers[i]?.status) ? [...storePlayers[i].status] : [],
          // Reminder tokens on this seat, from the live store — localStorage's
          // mirror of them is unreliable. Nomination alerts read these to tell a
          // spent ability from a live one ('No Ability' on the Virgin, etc).
          reminders: mapReminders(storePlayers[i]?.reminders),
          isDead: Array.isArray(live?.status) ? live.status.includes('dead') : (token.isDead || false),
        };
      }),
      storytellers,
      storytellerNames,
      spectators: sessionSpectators(),
      raisedHands: syncRaisedHands(),
      roles: scrapedRoles.length ? scrapedRoles : storageRoles,
      // Live store first: botc.app only mirrors the edition to localStorage
      // after its initial load, so a spectator who joins a running game (and
      // gets the script with the gamestate) never sees it there. Plain fields
      // only — the store object is a Vue proxy postMessage can't clone.
      edition: (() => {
        const live = getStore()?.state?.edition;
        if (!live?.id) return storage.edition ?? null;
        return { edition: { id: live.id, name: live.name ?? null, author: live.author ?? null, isOfficial: live.isOfficial !== false }, theme: storage.edition?.theme ?? 0 };
      })(),
      // Demon bluffs as role ids — live store first (the localStorage mirror
      // can lag behind or be missing), same source as the grimoire snapshot.
      bluffs: (() => {
        const live = getStore()?.state?.bluffs;
        const src = Array.isArray(live) ? live : (Array.isArray(storage.bluffs) ? storage.bluffs : []);
        return src.map(roleIdOf).filter(Boolean);
      })(),
      reminders: storage.reminders ?? [],
      // Live store first — the localStorage mirror can lag behind a pause/resume.
      voteClock: voteClockOf(),
      timer: (() => {
        const t = getStore()?.state?.session?.timer;
        return t ? JSON.parse(JSON.stringify(t)) : (storage.timer ?? null);
      })(),
      session: storage.session ?? null,
      // Signal history lives only in the live Vuex store (session.signals), never
      // persisted to localStorage — keyed by recipient id, "storyteller" mirrors
      // outbound-only signals while each specific user id holds the full two-way
      // conversation with them (both sent and received).
      // JSON round-trip strips the Vue reactive Proxy wrapper — postMessage's
      // structured clone can't serialize that directly (DataCloneError).
      signals: JSON.parse(JSON.stringify(getStore()?.state?.session?.signals ?? {})),
      // Voice channel we are currently in ('' when not in a call) — live store only,
      // never persisted. Drives the companion's join/leave button state.
      chatChannel: getStore()?.state?.chat?.channel ?? '',
      // Who is in which voice channel right now (chat.userChannels: userId →
      // channel id), grouped per channel. `private-…` is a whisper, `night-…` a
      // night call. Only someone with grimoire access (the storyteller) may join
      // a private one — botc.app's own rule (toggleChannel), mirrored below.
      channels: (() => {
        const uc = getStore()?.state?.chat?.userChannels;
        const by = {};
        try { uc?.forEach?.((ch, uid) => { if (ch) (by[ch] ||= []).push(String(uid)); }); } catch { /* ignore */ }
        return Object.entries(by).map(([id, members]) => ({ id, kind: String(id).split('-')[0], members }));
      })(),
      canJoinPrivate: !!getStore()?.getters?.['user/hasGrimoireAccess'],
      // The end-of-game reveal: botc.app is in it while the game runs and its
      // history has an 'end'. The result is announced once a storyteller is
      // 'revealed'; each seat's own 'revealed' is in its status.
      revealing: getStore()?.state?.session?.hook?.name === 'reveal-grimoire',
      resultRevealed: (getStore()?.state?.players?.storytellers ?? []).some(st => !!st?.status?.includes?.('revealed')),
    };
  };

  // ── Initial state — wait for grimoire to render ───────────────────────────

  // ── Show: Nomination guard ──
  // Each player may nominate once a day and be nominated once a day, and the
  // dead can't nominate. When a nomination breaks one of these, the timer
  // title says so to the table for a few seconds (the storyteller decides
  // what happens). Exiles of travellers are exempt. Only while switched on.
  let guardAuto = true;
  let guardDay = null; // { key, nominators: Set, nominees: Set } of userIds today
  let guardLast = null;
  SHOW_HOOKS.push((store, mutation) => {
    if (!guardAuto || mutation.type !== 'vote/nomination' || !showIsST(store)) return;
    const nom = store.state.vote?.nomination;
    if (!Array.isArray(nom) || !store.state.game?.isRunning || store.getters['game/isNight']) return;
    const key = nom.join('>');
    if (guardLast === key) return;
    guardLast = key;
    const players = store.state.players?.players ?? [];
    const [a, b] = nom;
    const by = players[a];
    const on = players[b];
    if (by?.id == null || on?.id == null || a === b || on.role?.team === 'traveller') return;
    const day = `${guardGameKey(store)}|${store.state.game.phase}`;
    if (guardDay?.key !== day) guardDay = { key: day, nominators: new Set(), nominees: new Set() };
    const issues = [];
    if (by.status?.includes?.('dead')) issues.push(tr(`${showName(store, a)} is dead and can't nominate`, `${showName(store, a)} je mrtvý/á a nemůže nominovat`));
    else if (guardDay.nominators.has(String(by.id))) issues.push(tr(`${showName(store, a)} has already nominated today`, `${showName(store, a)} už dnes nominoval/a`));
    if (guardDay.nominees.has(String(on.id))) issues.push(tr(`${showName(store, b)} has already been nominated today`, `${showName(store, b)} už dnes byl/a nominován/a`));
    guardDay.nominators.add(String(by.id));
    guardDay.nominees.add(String(on.id));
    if (!issues.length || showRun) return;
    showBegin(store, 'guard');
    showTitle(store, `⚠️ ${issues.join(' · ')}`, 8000);
    showLater(() => showEnd(), 6500);
  });
  const guardGameKey = (store) => [...(store.state.game?.history ?? [])].reverse().find(h => h.type === 'start')?.id ?? '';
  SHOW_STATE.guard = () => ({ auto: guardAuto });
  SHOWS.guard = ({ value }) => { guardAuto = !!value; postClock(); };

  const sendState = () => { if (onPlayPage()) post({ type: 'STATE', data: buildState() }); };

  const waitForGrimoire = () => {
    const poll = () => {
      if (document.querySelectorAll('#center .nameplate').length > 0) {
        sendState();
      } else {
        setTimeout(poll, 500);
      }
    };
    poll();
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', waitForGrimoire);
  } else {
    waitForGrimoire();
  }

  // ── Watch localStorage ────────────────────────────────────────────────────

  // ── Show: Nobody hangs today ──
  // When a day turns to night with nobody marked for execution and nobody
  // having died that day, "🌙 Nobody hangs today" on the timer
  // for a few seconds. Only while switched on, never over another show.
  let noVictimAuto = true;
  let nvDay = null; // { marked, deadAtStart, phase } for the day under way
  const nvState = (store) => {
    const players = (store.state.players?.players ?? []).filter(p => p?.id != null);
    return { marked: players.some(p => p.status?.includes?.('marked')), dead: players.filter(p => p.status?.includes?.('dead')).length };
  };
  SHOW_HOOKS.push((store, mutation) => {
    const game = store.state.game;
    if (!game?.isRunning) { nvDay = null; return; }
    const night = store.getters['game/isNight'];
    if (mutation.type.startsWith('game/') && night && nvDay && nvDay.phase !== game.phase) {
      const day = nvDay;
      nvDay = null;
      const now = nvState(store);
      if (!noVictimAuto || !showIsST(store) || showRun || day.marked || now.dead > day.deadAtStart) return;
      showBegin(store, 'noVictim');
      showTitle(store, tr('🌙 Nobody hangs today', '🌙 Dnes nikdo nevisí'), 8000);
      showLater(() => showEnd(), 6000);
      return;
    }
    if (night) return;
    const now = nvState(store);
    if (!nvDay || nvDay.phase !== game.phase) nvDay = { phase: game.phase, deadAtStart: now.dead, marked: false };
    // The mark as it stood before this change — the phase change itself may clear it.
    if (!mutation.type.startsWith('game/')) nvDay.marked = nvDay.marked || now.marked;
  });
  SHOW_STATE.noVictim = () => ({ auto: noVictimAuto });
  SHOWS.noVictim = ({ value }) => { noVictimAuto = !!value; postClock(); };

  let debounceTimer = null;
  // ── Show: MVP vote ──
  // A hand poll round the table for the player of the game; the winner (or
  // the tie) and the tally go to the public chat.
  SHOWS.mvp = () => {
    const store = getStore();
    if (!store || !showIsST(store)) return;
    if (showRun?.kind === 'mvp') { showEnd(); return; }
    showPoll(store, 'mvp', {
      intro: tr('🏆 Player of the game: raise your hand for your pick', '🏆 Hráč hry: zvedni ruku u svého favorita'),
      ask: (name) => tr(`🏆 MVP: ${name}? ✋`, `🏆 MVP: ${name}? ✋`),
      done: (s, results) => {
        const top = results[0]?.votes ?? 0;
        if (!top) { showSay(tr('🏆 MVP: no hands this time', '🏆 MVP: tentokrát žádná ruka')); return; }
        const winners = results.filter(r => r.votes === top).map(r => r.name);
        const rest = results.filter(r => r.votes > 0 && r.votes < top).slice(0, 4).map(r => `${r.name} ${r.votes}`).join(' · ');
        showTitle(s, `🏆 ${winners.join(' & ')}`, 8000);
        showSay([
          tr(`🏆 MVP: ${winners.join(' & ')} (${top})`, `🏆 MVP: ${winners.join(' & ')} (${top})`),
          rest ? tr(`Also voted: ${rest}`, `Další hlasy: ${rest}`) : '',
        ]);
      },
    });
  };

  // botc.app's game/endGame action from after its Good / Evil dialogue (which
  // can't be answered from here), step for step. The bare game/endGame commit
  // skips the preparation: at night the end doesn't happen, an earlier 'end'
  // stays in the history (the reveal's Cancel then removes that stale one and
  // the server answers "history entry not found"), and "is the X" tokens
  // (Drunk, …) aren't swapped in, so the end entry holds the token role.
  const endGameAsApp = (store, isEvilWin) => {
    const { state, getters } = store;
    const game = state.game;
    if (!getters['user/isStoryteller'] || state.session?.hook?.name) return;
    if (!(game.isRunning || game.history.some(h => h.type === 'end'))) return; // isEndable
    if (state.vote?.nomination) store.commit('vote/nomination', undefined);
    if (getters['game/isNight']) store.dispatch('game/togglePhase');
    if (state.session?.timer?.expiration) store.commit('session/setTimer', {});
    store.commit('chat/togglePrompt', false);
    const teamAlign = { townsfolk: 'g', outsider: 'g', minion: 'e', demon: 'e' };
    for (const p of state.players.players) {
      const token = (p.reminders ?? []).find(({ role, name }) => {
        const { special, remindersGlobal } = state.roles.get(role) || {};
        return special?.some(s => s.type === 'reveal' && s.name === 'replace-character') && remindersGlobal?.[0] === name;
      });
      if (!token) continue;
      // botc.app compares the alignment against teamAlign[role object], which
      // is always undefined, so it always writes the alignment back: same here.
      const align = p.alignment || teamAlign[p.role?.team];
      store.commit('players/updatePlayer', { player: p, property: 'role', value: state.roles.get(token.role) });
      if (align) store.commit('players/updatePlayer', { player: p, property: 'alignment', value: align });
    }
    if ([...state.players.players, ...state.players.storytellers].some(x => x.status?.includes('revealed'))) {
      store.commit('players/removePlayersStatus', 'revealed');
    }
    if (!game.isRunning && game.history.some(h => h.type === 'end')) store.commit('game/toggleRunning', true);
    game.history.filter(h => h.type === 'end').forEach(h => store.commit('game/removeHistory', h));
    if (state.session?.sessionId) {
      store.commit('game/endGame', isEvilWin);
    } else {
      store.dispatch('game/addHistory', {
        time: Date.now(), type: 'end',
        data: {
          players: state.players.players.map(({ status, role, alignment }) => ({ role: role || undefined, status, alignment: alignment || undefined })),
          npcs: (state.players.npcs ?? []).map(({ id }) => id),
          isEvilWin,
        },
      });
    }
  };

  // ── Show: Everyone awake ──
  // At night, every living player gets a harmless 👍 signal at a random
  // moment over the next 20 seconds, so being woken (getting a signal)
  // tells no one anything about who has a night action.
  const MASK_SPREAD_MS = 20000;
  SHOWS.maskWake = () => {
    const store = getStore();
    if (!store || !showIsST(store)) return;
    if (showRun?.kind === 'maskWake') { showEnd(); return; }
    if (!store.state.game?.isRunning || !store.getters['game/isNight']) return;
    const living = showOccupied(store).filter(seat => !store.state.players.players[seat].status?.includes?.('dead'));
    if (!living.length) return;
    showBegin(store, 'maskWake');
    showRun.info = { count: living.length };
    showRun.restoreTimer = false; // it never touches the timer
    for (const seat of living) {
      const id = store.state.players.players[seat].id;
      showLater((s) => s.commit('session/addSignal', { userIds: [String(id)], message: [{ id: 'acknowledge' }], isInbound: false }),
        Math.floor(Math.random() * MASK_SPREAD_MS));
    }
    showLater(() => showEnd(), MASK_SPREAD_MS + 500);
  };

  const debouncedSend = () => {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(sendState, 150);
  };

  // ── Connection status ─────────────────────────────────────────────────────
  // botc.app's own view of its session socket, straight from the store — the
  // companion's connection indicator. Counting WebSocket frames instead says
  // nothing in a quiet lobby (the app pings once a minute) and nothing at all
  // while socket.io is still on its HTTP long-polling transport.
  // `ping` is the app's last round trip in ms: -1 never measured, 0 disconnected.
  let hookedSockets = 0;
  // ── Show: Dealing countdown ──
  // "🎴 Characters in 5… 4… 3…" on the timer, then the app's own
  // Send the characters. Only when every taken seat has a character.
  SHOWS.deal = () => {
    const store = getStore();
    if (!store || !showIsST(store)) return;
    if (showRun?.kind === 'deal') { showEnd(); return; }
    const players = store.state.players?.players ?? [];
    const taken = players.filter(p => p?.id != null);
    if (!taken.length || taken.some(p => !p.role?.id) || store.state.vote?.nomination) return;
    showBegin(store, 'deal');
    for (let i = 5; i >= 1; i--) showLater((s) => showTitle(s, tr(`🎴 Characters in ${i}…`, `🎴 Postavy za ${i}…`), 2500), (5 - i) * 1000);
    showLater((s) => { showTitle(s, tr('🎴 Here they come!', '🎴 Tady jsou!'), 4000); return s.dispatch('game/distributeRoles'); }, 5000);
    showLater(() => showEnd(), 8000);
  };

  const connOf = () => {
    const s = getStore()?.state?.session;
    return {
      attached: !!s,
      connected: !!s?.isConnected,
      reconnecting: !!s?.isReconnecting,
      ping: typeof s?.ping === 'number' ? s.ping : -1,
      sessionId: s?.sessionId || '',
      // When the session was created (ms; 0 unknown). botc.app sends it with
      // the session's meta on join; its session menu shows it as "created X ago".
      createdAt: s?.sessionId && s?.meta?.createdAt ? new Date(s.meta.createdAt).getTime() || 0 : 0,
      // Whether the WebSocket hook caught any socket. False with a live session
      // means the bridge got here after the app's code had loaded.
      wsHooked: hookedSockets > 0,
    };
  };
  // ── Show: Are you awake? ──
  // At night, when the storyteller's signal asks a player for something
  // ("Make a choice!" or "Use your ability?") and NUDGE_MS pass with no
  // signal back from them, they get one more "Make a choice!" — once per ask.
  // Only while switched on.
  let nudgeAuto = true;
  let nudging = false;
  const NUDGE_MS = 30000;
  const nudgeTimers = new Map(); // userId → timeout
  const signalsOf = (store, uid) => {
    const list = store.state.session?.signals?.[uid];
    return Array.isArray(list) ? list : Object.values(list ?? {});
  };
  SHOW_HOOKS.push((store, mutation) => {
    if (mutation.type !== 'session/addSignal' || nudging || !nudgeAuto) return;
    const p = mutation.payload;
    if (p?.isInbound || !Array.isArray(p?.userIds) || !showIsST(store) || !store.getters['game/isNight']) return;
    if (!(p.message ?? []).some(t => t?.id === 'choice' || t?.id === 'ability')) return;
    const askedAt = Date.now();
    for (const uid of p.userIds.map(String)) {
      clearTimeout(nudgeTimers.get(uid));
      nudgeTimers.set(uid, setTimeout(() => {
        nudgeTimers.delete(uid);
        const s = getStore();
        if (!s || !nudgeAuto || !s.getters['game/isNight']) return;
        if (signalsOf(s, uid).some(e => e?.isInbound && (e.timestamp ?? 0) >= askedAt)) return;
        nudging = true;
        try { s.commit('session/addSignal', { userIds: [uid], message: [{ id: 'choice' }], isInbound: false }); } finally { nudging = false; }
      }, NUDGE_MS));
    }
  });
  SHOW_STATE.nudge = () => ({ auto: nudgeAuto, waiting: nudgeTimers.size });
  SHOWS.nudge = ({ value }) => {
    nudgeAuto = !!value;
    if (!nudgeAuto) { nudgeTimers.forEach(clearTimeout); nudgeTimers.clear(); }
    postClock();
  };

  const postConn = () => post({ type: 'CONN', data: connOf() });
  const CONN_MUTATIONS = new Set([
    'session/toggleConnected', 'session/toggleReconnecting', 'session/setPing', 'session/setSessionId',
    'session/updateMeta',
  ]);

  const waitForStoreSubscribe = () => {
    const store = getStore();
    if (!store) { setTimeout(waitForStoreSubscribe, 500); return; }
    postConn();
    store.subscribe((mutation) => {
      if (CONN_MUTATIONS.has(mutation.type)) postConn();
      for (const hook of SHOW_HOOKS) { try { hook(store, mutation); } catch { /* a show must never break the subscriber */ } }
      // Vote clock ticks go out on their own, undebounced — a full state
      // rebuild per tick would be wasted work and lag the hand.
      if (mutation.type.startsWith('vote/')) {
        checkVotePlan(store);
        checkHandFx(store);
        checkWheel(store);
        post({ type: 'VOTE_CLOCK', data: voteClockOf() });
      }
      // Voice channels and text messages, as the app itself applied them. Same
      // events the WebSocket hook reads off the wire, but these don't depend on
      // the hook having caught the socket (or on the socket being a WebSocket at
      // all); the background dedups the two sources against each other.
      if (mutation.type === 'chat/setUserChannel' && mutation.payload?.userId != null) {
        post({ type: 'STORE_EVENT', name: 'channelChange', data: { userId: String(mutation.payload.userId), channel: mutation.payload.value || '' } });
        debouncedSend(); // the panel's live list of conversations
      }
      if (mutation.type === 'chat/addTextMessageIndicator' && mutation.payload?.senderId != null && mutation.payload?.recipientId) {
        const { senderId, recipientId, length } = mutation.payload;
        post({ type: 'STORE_EVENT', name: 'textMessageIndicator', data: { senderId: String(senderId), recipientId: String(recipientId), length: length ?? null } });
      }
      if (mutation.type === 'session/setUsers' || mutation.type === 'session/updateUser') debouncedSend();
      // The reveal stage and who's revealed in it (see `revealing` in buildState).
      if (['session/setHook', 'players/updatePlayer', 'players/updateStoryteller', 'players/removePlayersStatus', 'game/toggleRunning'].includes(mutation.type)) debouncedSend();
      if (mutation.type === 'session/raiseHand' || mutation.type === 'session/setRaisedHands') { syncRaisedHands(); debouncedSend(); }
      if (mutation.type === 'session/addSignal' || mutation.type === 'session/clearSignals' || mutation.type.startsWith('session/') && /timer/i.test(mutation.type)) debouncedSend();
    });
  };
  waitForStoreSubscribe();

  // ── Show: Today's weather ──
  // When a day starts, a made-up forecast on the timer for a few seconds —
  // "☀️ Sunny, 23 °C · 40 % chance of an execution". Only while switched on;
  // the panel can also run it by hand.
  let weatherAuto = true;
  let weatherPhase = null;
  const WEATHER = [
    ['☀️ Sunny', '☀️ Jasno'], ['🌧️ Rain', '🌧️ Déšť'], ['⛈️ Thunderstorms', '⛈️ Bouřky'], ['🌫️ Fog', '🌫️ Mlha'],
    ['❄️ Snow', '❄️ Sněžení'], ['🌪️ Gales', '🌪️ Vichřice'], ['🌈 Rainbows', '🌈 Duha'], ['🌑 Strangely dark', '🌑 Podivná tma'],
    ['🦇 Bats', '🦇 Netopýři'], ['🐸 Raining frogs', '🐸 Prší žáby'],
  ];
  const runWeather = (store) => {
    const [en, cs] = WEATHER[Math.floor(Math.random() * WEATHER.length)];
    const temp = Math.round(-5 + Math.random() * 35);
    const chance = 10 * Math.round(Math.random() * 10);
    showBegin(store, 'weather');
    showTitle(store, tr(`${en}, ${temp} °C · ${chance} % chance of an execution`, `${cs}, ${temp} °C · šance na popravu ${chance} %`), 9000);
    showLater(() => showEnd(), 8000);
  };
  SHOW_HOOKS.push((store, mutation) => {
    const phase = store.state.game?.phase;
    const was = weatherPhase;
    weatherPhase = phase;
    if (!mutation.type.startsWith('game/') || was == null || was === phase || !weatherAuto || showRun || !showIsST(store)) return;
    if (!store.state.game?.isRunning || store.getters['game/isNight']) return;
    setTimeout(() => { const s = getStore(); if (s && !showRun && !s.getters['game/isNight']) runWeather(s); }, 2500);
  });
  SHOW_STATE.weather = () => ({ auto: weatherAuto });
  SHOWS.weather = ({ action, value }) => {
    const store = getStore();
    if (!store || !showIsST(store)) return;
    if (action === 'auto') { weatherAuto = !!value; postClock(); return; }
    if (showRun?.kind === 'weather') { showEnd(); return; }
    runWeather(store);
  };

  // Text messages are read from the action, not the addTextMessage mutation:
  // the mutation rewrites the text into sanitized HTML, the action still has
  // it as typed (and as it travels on the wire). No senderId = sent by us.
  const waitForActionSubscribe = () => {
    const store = getStore();
    if (!store) { setTimeout(waitForActionSubscribe, 500); return; }
    store.subscribeAction((action, state) => {
      if (action.type !== 'chat/textMessage') return;
      const { message, recipientId, senderId, isSystem } = action.payload ?? {};
      if (isSystem || typeof message !== 'string' || !message || !state.session?.sessionId) return;
      post({ type: 'STORE_EVENT', name: 'textMessage', data: {
        senderId: senderId == null ? 'me' : String(senderId),
        recipientId: recipientId ? String(recipientId) : '',
        message: message.substring(0, 250),
      } });
    });
  };
  waitForActionSubscribe();

  const _setItem = localStorage.setItem.bind(localStorage);
  localStorage.setItem = function (key, value) {
    _setItem(key, value);
    debouncedSend();
  };

  // ── Watch DOM for name changes (MutationObserver) ─────────────────────────

  const observer = new MutationObserver(() => debouncedSend());
  const startObserver = () => {
    // Class changes matter too: alignment rings, death shrouds, and role tokens
    // are toggled via classes without adding/removing nodes, and not all of
    // them are mirrored to localStorage where the setItem hook would catch them.
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', startObserver);
  } else {
    startObserver();
  }

  // ── Handle commands from injector ────────────────────────────────────────
  // Every command and the store call behind it is documented in docs/botc-app-commands.md
  window.addEventListener('message', (event) => {
    if (event.source !== window || event.data?.source !== 'botc-bridge-cmd') return;
    if (event.data?.type === 'FORCE_UPDATE') { sendState(); return; }
    // Liveness check from the background: the answer proves this bridge (not
    // just the injector) is alive, and carries the app's connection state.
    if (event.data?.type === 'PING') { postConn(); return; }
    if (event.data?.type === 'SHOW') {
      if (event.data.lang === 'cs' || event.data.lang === 'en') showLang = event.data.lang;
      try { Promise.resolve(SHOWS[event.data.kind]?.(event.data)).catch(() => {}); } catch { /* page not ready or store unavailable */ }
      return;
    }
    if (event.data?.type === 'SEND_SIGNAL') {
      try {
        const store = getStore();
        if (!store) return;
        const message = (event.data.message ?? []).map(t =>
          t?.id === 'grimoire' ? { id: 'grimoire', data: buildGrimoireSnapshot(store) } : t);
        store.commit('session/addSignal', { userIds: event.data.userIds, message, isInbound: false });
      } catch { /* page not ready or store unavailable */ }
    }
    if (event.data?.type === 'JOIN_CHANNEL') {
      try {
        const store = getStore();
        // The app has no join action — a store plugin watches this mutation and
        // does both halves (emits channelChange on the socket and opens the
        // local audio connection), so committing it is the whole join. '' leaves.
        const channel = event.data.channel ?? '';
        const isPrivate = ['private', 'night'].includes(String(channel).split('-')[0]);
        // Same rule as the app's own toggleChannel: private and night calls are
        // open only to someone with grimoire access; anyone may leave.
        if (store && channel && isPrivate && !store.getters?.['user/hasGrimoireAccess']) return;
        if (store) {
          if (store.state.chat?.following) store.commit('chat/setFollowing', '');
          store.commit('chat/setChannel', channel);
        }
        debouncedSend();
      } catch { /* page not ready or store unavailable */ }
    }
    if (event.data?.type === 'SET_TIMER') {
      try {
        const store = getStore();
        // Store expects an absolute expiration timestamp, not a relative duration —
        // 0 is the sentinel for "no timer running" (produces a negative duration on the wire).
        const expiration = event.data.duration > 0 ? Date.now() + event.data.duration : 0;
        if (store) store.commit('session/setTimer', {
          expiration,
          title: event.data.title,
          isPausedDuringVotes: event.data.isPausedDuringVotes,
          paused: event.data.paused,
        });
        debouncedSend();
      } catch { /* page not ready or store unavailable */ }
    }
    if (event.data?.type === 'SET_HIGHSCORE') {
      try {
        // Same commit as the pen icon on the vote overlay; works with no
        // nomination open too, and a new nomination keeps it.
        const value = Math.max(0, Math.round(Number(event.data.value) || 0));
        getStore()?.commit('vote/setHighscore', value);
      } catch { /* page not ready or store unavailable */ }
    }
    if (event.data?.type === 'SHUT_UP') {
      handleShutUp().catch(() => { /* page not ready or store unavailable */ });
    }
    if (event.data?.type === 'MARK_TEASE') {
      try { handleMarkTease(); } catch { /* page not ready or store unavailable */ }
    }
    if (event.data?.type === 'CAROUSEL') {
      try { handleCarousel(); } catch { /* page not ready or store unavailable */ }
    }
    if (event.data?.type === 'WHEEL') {
      handleWheel().catch(() => { /* page not ready or store unavailable */ });
    }
    if (event.data?.type === 'FUN') {
      handleFun(String(event.data.kind ?? '')).catch(() => { fun = null; postClock(); });
    }
    if (event.data?.type === 'VOTE_DRIVE') {
      try { handleVoteDrive(event.data); } catch { /* page not ready or store unavailable */ }
    }
    if (event.data?.type === 'VOTE_PLAN') {
      try { setVotePlan(event.data.plan); } catch { /* page not ready or store unavailable */ }
    }
    if (event.data?.type === 'PAUSE_TIMER') {
      try {
        const store = getStore();
        const timer = store?.state?.session?.timer;
        if (timer?.expiration) {
          const { expiration, title, isPausedDuringVotes, paused } = timer;
          const now = Date.now();
          // Same shape botc.app uses for its pause-during-votes: `paused` is the
          // moment the pause began, and resuming pushes expiration out by the
          // time spent paused. A plain setTimer commit broadcasts it to everyone.
          if (event.data.pause && !paused && expiration > now) {
            store.commit('session/setTimer', { expiration, title, isPausedDuringVotes, paused: now });
          } else if (!event.data.pause && paused) {
            store.commit('session/setTimer', { expiration: expiration + (now - paused), title, isPausedDuringVotes, paused: 0 });
          }
          debouncedSend();
        }
      } catch { /* page not ready or store unavailable */ }
    }
    if (event.data?.type === 'END_GAME') {
      try {
        const store = getStore();
        if (store) endGameAsApp(store, !!event.data.isEvilWin);
      } catch { /* page not ready or store unavailable */ }
    }
    // The end-of-game grimoire reveal, as botc.app's reveal overlay does it:
    // a seat gets 'revealed' in its status (players then see its true role),
    // the result is the first storyteller's 'revealed', and Close stops the
    // game and leaves the reveal. Only during the reveal stage; Close only
    // once someone is revealed (before that botc.app's Close cancels the end).
    if (event.data?.type === 'REVEAL') {
      try {
        const store = getStore();
        if (store && store.state.session?.hook?.name === 'reveal-grimoire') {
          const { players = [], storytellers = [] } = store.state.players ?? {};
          const isRevealed = (x) => !!x?.status?.includes?.('revealed');
          const withRevealed = (x) => [...(x.status ?? []), 'revealed'];
          const { what, seat } = event.data;
          if (what === 'player') {
            const p = players[seat];
            if (p && !isRevealed(p)) store.commit('players/updatePlayer', { player: p, property: 'status', value: withRevealed(p) });
          } else if (what === 'result') {
            const st = storytellers[0];
            if (st && !isRevealed(st)) store.commit('players/updateStoryteller', { storyteller: st, property: 'status', value: withRevealed(st) });
          } else if (what === 'switch') {
            // The other result, mid-reveal. botc.app only ends a game outside
            // the reveal, so leave it, end again (a new 'end' entry from the
            // server; the old one goes), and once the reveal is back with the
            // new entry, re-reveal the seats that were revealed. The result
            // itself starts unannounced again.
            const history = store.state.game.history;
            const oldEnd = [...history].reverse().find(h => h.type === 'end');
            if (oldEnd) {
              const wasRevealed = players.map(isRevealed);
              store.commit('session/setHook', { name: '', isInternal: true });
              endGameAsApp(store, !oldEnd.data?.isEvilWin);
              const started = Date.now();
              const reReveal = () => {
                const s = store.state;
                const end = [...s.game.history].reverse().find(h => h.type === 'end');
                if (!end || end === oldEnd || end.id === oldEnd.id || s.session?.hook?.name !== 'reveal-grimoire') {
                  if (Date.now() - started < 8000) setTimeout(reReveal, 200);
                  return;
                }
                s.players.players.forEach((p, i) => {
                  if (wasRevealed[i] && !isRevealed(p)) store.commit('players/updatePlayer', { player: p, property: 'status', value: withRevealed(p) });
                });
                debouncedSend();
              };
              setTimeout(reReveal, 200);
            }
          } else if (what === 'close' && players.some(isRevealed)) {
            store.commit('game/toggleRunning', false);
            store.commit('setGrimoireMode', 'grimoire');
            store.commit('session/setHook', { name: '', isInternal: true });
          }
          debouncedSend();
        }
      } catch { /* page not ready or store unavailable */ }
    }
    if (event.data?.type === 'GONG') {
      try {
        const store = getStore();
        if (store) store.dispatch('session/triggerHook', { name: 'attention-gong', delay: 1000 });
      } catch { /* page not ready or store unavailable */ }
    }
    if (event.data?.type === 'NEXT_PHASE') {
      try {
        // The real action already guards against accidental double-clicks (a
        // quick second click reverts instead of advancing) — dispatch it as-is
        // rather than re-implementing that logic ourselves.
        const store = getStore();
        if (store) store.dispatch('game/togglePhase');
      } catch { /* page not ready or store unavailable */ }
    }
    if (event.data?.type === 'ADD_SEAT') {
      try {
        const store = getStore();
        if (store) store.dispatch('players/addPlayer');
      } catch { /* page not ready or store unavailable */ }
    }
    if (event.data?.type === 'SHUFFLE_SEATS') {
      try {
        const store = getStore();
        if (store) store.dispatch('players/movePlayers', event.data.order);
      } catch { /* page not ready or store unavailable */ }
    }
    if (event.data?.type === 'NOMINATE') {
      try {
        const store = getStore();
        if (store) store.dispatch('vote/nominatePlayer', [event.data.nominatorSeat, event.data.nomineeSeat]);
      } catch { /* page not ready or store unavailable */ }
    }
    if (event.data?.type === 'SET_PLAYER_PROPERTY') {
      try {
        const store = getStore();
        const player = store?.state?.players?.players?.[event.data.seat];
        if (!store || !player) return;
        // Role edits arrive as a roleId — resolve to the full role object. The
        // current script's role list (localStorage 'roles') is the source that
        // actually covers homebrew/custom roles (rolesAvailable is just the
        // official catalog, ~156 entries, and never has custom script roles);
        // fall back to rolesAvailable for anything not found there. An
        // unresolved/cleared id commits an empty object, mirroring clearRoles' output.
        const value = event.data.property === 'role'
          ? ((JSON.parse(localStorage.getItem('roles') || '[]').find(r => r?.id === event.data.roleId))
              ?? store.state.rolesAvailable?.get(event.data.roleId)
              ?? {})
          : event.data.value;
        store.commit('players/updatePlayer', { player, property: event.data.property, value });
        // Alignment edits on minion/demon seats don't touch the DOM or localStorage
        // (the grimoire never recolors them), so none of the passive watchers below
        // would otherwise notice this changed — force a refresh explicitly.
        debouncedSend();
      } catch { /* page not ready or store unavailable */ }
    }
    if (event.data?.type === 'SYNC_REMINDER') {
      // Puts one role's reminder (e.g. the Poisoner's "Poisoned") on exactly
      // the given seats: added where missing, removed everywhere else — the
      // same addReminder/removeReminder commits the reminder picker makes, so
      // botc.app syncs them to everyone itself.
      try {
        const store = getStore();
        if (!store) return;
        const { role, name, seats } = event.data;
        const norm = (id) => String(id ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
        const want = new Set(seats);
        (store.state.players?.players ?? []).forEach((player, seat) => {
          const has = (player.reminders ?? []).filter(r => norm(r.role) === norm(role) && r.name === name);
          if (want.has(seat)) {
            if (!has.length) {
              const id = String(Date.now()).substring(6, 10) + Math.round(Math.random() * 1e3);
              store.commit('players/addReminder', { user: player, reminder: { id, role, name, flags: [] } });
            }
          } else {
            has.forEach(reminder => store.commit('players/removeReminder', { user: player, reminder }));
          }
        });
        debouncedSend();
      } catch { /* page not ready or store unavailable */ }
    }
    if (event.data?.type === 'CLEAR_GRIMOIRE') {
      try {
        const store = getStore();
        // Dispatched with no payload — mirrors what the real "Clear Grimoire" menu
        // item does; the app's own action cascades roles/history/signals internally.
        if (store) store.dispatch('players/clearRoles');
      } catch { /* page not ready or store unavailable */ }
    }
    if (event.data?.type === 'REMOVE_SEAT') {
      try {
        const store = getStore();
        // Same action REMOVE_EMPTY_SEATS uses below, just targeting one arbitrary seat.
        if (store) store.dispatch('players/removePlayers', [event.data.seat]);
      } catch { /* page not ready or store unavailable */ }
    }
    if (event.data?.type === 'REMOVE_EMPTY_SEATS') {
      try {
        const store = getStore();
        // Computed fresh from the real store state (id === null marks a vacant seat) rather
        // than our scraped/derived state, which can drift and misidentify a filled seat as empty.
        const indices = (store?.state?.players?.players ?? [])
          .map((p, i) => (p.id === null ? i : null))
          .filter(i => i !== null);
        if (store && indices.length) store.dispatch('players/removePlayers', indices);
      } catch { /* page not ready or store unavailable */ }
    }
    if (event.data?.type === 'BECOME_STORYTELLER') {
      try {
        const store = getStore();
        const myUserId = getMyUserId();
        if (store && myUserId) store.commit('players/addStoryteller', { id: myUserId });
      } catch { /* page not ready or store unavailable */ }
    }
    if (event.data?.type === 'STEP_DOWN_STORYTELLER') {
      try {
        const store = getStore();
        const myUserId = getMyUserId();
        if (store && myUserId) store.commit('players/removeStoryteller', { id: myUserId });
      } catch { /* page not ready or store unavailable */ }
    }
    if (event.data?.type === 'LOAD_CUSTOM_SCRIPT') {
      try {
        const store = getStore();
        if (!store) return;
        // Order matches the real upload flow: roles committed first, then
        // clearRoles — reversed, clearRoles would wipe the just-set roles.
        store.commit('setCustomRoles', event.data.roles);
        store.dispatch('players/clearRoles', { clearNPCs: true });
        const edition = { author: event.data.author, name: event.data.name, isOfficial: false, id: 'custom' };
        if (event.data.background) edition.background = event.data.background;
        if (event.data.logo) edition.logo = event.data.logo;
        if (event.data.almanac) edition.almanac = event.data.almanac;
        if (event.data.bootlegger) edition.bootlegger = event.data.bootlegger;
        store.commit('setEdition', { edition, theme: event.data.background ? 1 : 0 });
        // Fabled/homebrew "loric" reference roles (Bootlegger, Sentinel, Djinn, etc.)
        // are listed in the script's role array as bare ids with no data — the real
        // upload flow resolves them against store.state.npcs (a bundled catalog
        // distinct from rolesAvailable) and additionally commits them as NPCs, which
        // is what actually populates the grimoire's reference-card panel.
        const npcs = (event.data.roles ?? [])
          .map(r => store.state.npcs?.get(r.id))
          .filter(Boolean);
        if (npcs.length) store.commit('players/setNPC', { npc: npcs });
      } catch { /* page not ready or store unavailable */ }
    }
  });

  // ── Hook WebSocket ────────────────────────────────────────────────────────

  const _WS = window.WebSocket;

  window.WebSocket = function (url, protocols) {
    const ws = protocols ? new _WS(url, protocols) : new _WS(url);

    hookedSockets++;
    post({ type: 'WS_OPEN', url });

    const _send = ws.send.bind(ws);
    ws.send = function (data) {
      let parsed;
      try { parsed = JSON.parse(data); } catch { parsed = data; }
      post({ type: 'WS_SEND', url, data: parsed });
      learnSocketFrame(ws, data);
      return _send(data);
    };

    ws.addEventListener('message', (event) => {
      let parsed;
      try { parsed = JSON.parse(event.data); } catch { parsed = event.data; }
      post({ type: 'WS_RECV', url, data: parsed });
      debouncedSend();
    });

    ws.addEventListener('close', () => post({ type: 'WS_CLOSE', url }));

    return ws;
  };

  Object.assign(window.WebSocket, _WS);
  window.WebSocket.prototype = _WS.prototype;

})();
