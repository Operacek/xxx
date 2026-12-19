// Service worker: relays game state from content script to companion tab.
// Uses chrome.storage.session to survive MV3 service worker restarts.

let companionTabId = null;

// The single botc.app tab whose bridge feeds game state. With several /play
// tabs open, merging their payloads corrupts state (phantom death diffs,
// flip-flopping game detection) and fanning commands out executes them once
// per tab — so one tab is adopted and the rest are ignored until it closes.
// Mirrored to session storage: a service worker restart would otherwise adopt
// whichever tab posts first, and route commands to tabs[0] until then.
let activeBridgeTabId = null;
const bridgeTabRestored = chrome.storage.session.get('activeBridgeTabId')
  .then(d => { if (activeBridgeTabId === null) activeBridgeTabId = d.activeBridgeTabId ?? null; })
  .catch(() => {});

function setActiveBridgeTab(tabId) {
  activeBridgeTabId = tabId;
  chrome.storage.session.set({ activeBridgeTabId: tabId }).catch(() => {});
}

// The adopted tab among `tabs`, else the first of them.
async function pickBridgeTab(tabs) {
  await bridgeTabRestored;
  return tabs.find(t => t.id === activeBridgeTabId) ?? tabs[0];
}

async function isActiveBridgeTab(tabId) {
  await bridgeTabRestored;
  if (tabId == null || tabId === activeBridgeTabId) return true;
  if (activeBridgeTabId === null) { setActiveBridgeTab(tabId); return true; }
  try {
    // A tab that has left /play (back to the lobby, another site) no longer
    // runs a game — holding on to it would shut out the tab that does.
    const active = await chrome.tabs.get(activeBridgeTabId);
    if (isPlayUrl(active.url)) return false;
  } catch { /* closed */ }
  setActiveBridgeTab(tabId);
  return true;
}

const isPlayUrl = (url) => typeof url === 'string' && url.startsWith('https://botc.app/play');

// ── UI mode: 'tab' (companion opens in its own browser tab) or 'local' (it
//    overlays directly on the botc.app window, so there's nothing to switch to).
//    The toolbar icon and the panel's own toggle both drive this; stored so it
//    survives a restart.
let uiMode = 'tab';
const uiModeRestored = chrome.storage.local.get('uiMode')
  .then(d => { uiMode = d.uiMode === 'local' ? 'local' : 'tab'; })
  .catch(() => {});
async function getUiMode() { await uiModeRestored; return uiMode; }
async function setUiMode(mode) {
  uiMode = mode === 'local' ? 'local' : 'tab';
  await chrome.storage.local.set({ uiMode }).catch(() => {});
  const tabs = await chrome.tabs.query({ url: 'https://botc.app/*' });
  for (const t of tabs) chrome.tabs.sendMessage(t.id, { type: 'UI_MODE_CHANGED', mode: uiMode }).catch(() => {});
}
async function anyBotcTab() {
  const tabs = await chrome.tabs.query({ url: 'https://botc.app/*' });
  return tabs.length ? (await pickBridgeTab(tabs)) : null;
}

async function resolveCompanionTabId() {
  if (companionTabId !== null) {
    try { await chrome.tabs.get(companionTabId); return companionTabId; } catch { companionTabId = null; }
  }
  const url = chrome.runtime.getURL('companion/index.html');
  const tabs = await chrome.tabs.query({ url });
  if (tabs.length > 0) { companionTabId = tabs[0].id; return companionTabId; }
  return null;
}

async function sendToCompanion(msg) {
  // Broadcast to every extension context that listens (the companion tab and
  // the in-page overlay iframe both do), so updates reach whichever is open.
  // Content scripts don't receive runtime messages, so the botc.app bridge is
  // untouched. Rejects when nothing is listening — ignored.
  chrome.runtime.sendMessage(msg).catch(() => {});
}

const store = {
  async get() {
    const data = await chrome.storage.session.get(['latestState', 'timeline', 'wsEvents', 'processedIds', 'nameMap', 'currentGameId', 'nominations', 'pendingNomination', 'chatSessions', 'cellTokens', 'materializedStatus', 'playerMeta', 'textMessages', 'channelPresence']);
    return {
      latestState: data.latestState ?? null,
      timeline: data.timeline ?? [],
      wsEvents: data.wsEvents ?? [],
      processedIds: new Set(data.processedIds ?? []),
      nameMap: data.nameMap ?? {},
      currentGameId: data.currentGameId ?? null,
      nominations: data.nominations ?? [],
      pendingNomination: data.pendingNomination ?? null,
      chatSessions: data.chatSessions ?? [],
      cellTokens: data.cellTokens ?? {},
      materializedStatus: data.materializedStatus ?? [],
      playerMeta: data.playerMeta ?? {},
      textMessages: data.textMessages ?? [],
      channelPresence: data.channelPresence ?? {},
    };
  },
  async set(patch) {
    await chrome.storage.session.set(patch);
  },
};

// All storage-mutating handlers run through one promise chain — concurrent
// read-modify-write cycles on chrome.storage.session would lose updates.
let _chain = Promise.resolve();
function enqueue(fn) {
  const next = _chain.then(fn);
  _chain = next.catch(e => console.error('botc-tool:', e));
  return next;
}

// ── Bridge connectivity ───────────────────────────────────────────────────

// Ping the content script in a botc.app tab; if it's missing (tab was open
// before the extension loaded), inject the scripts programmatically. A
// late-injected WebSocket hook can't capture an already-open socket, but only
// the raw WS log depends on it: state, nominations, chats and messages all
// come from the store, which can be subscribed to at any time.
async function ensureBridge(tab) {
  try {
    await chrome.tabs.sendMessage(tab.id, { type: 'FORCE_UPDATE' });
    return 'alive';
  } catch {
    try {
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['page-bridge.js'], world: 'MAIN' });
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['injector.js'] });
      await chrome.tabs.sendMessage(tab.id, { type: 'FORCE_UPDATE' });
      return 'injected';
    } catch {
      return 'failed';
    }
  }
}

async function connectToTabs() {
  const tabs = await chrome.tabs.query({ url: 'https://botc.app/play*' });
  if (tabs.length === 0) return 'no-tab';
  const results = await Promise.all(tabs.map(ensureBridge));
  if (results.includes('alive')) return 'alive';
  if (results.includes('injected')) return 'injected';
  return 'failed';
}

// A tab the browser has frozen or discarded never answers, so nothing waits
// on one for long.
const TIMED_OUT = Symbol('timed-out');
const within = (ms, promise) => Promise.race([promise, new Promise(r => setTimeout(() => r(TIMED_OUT), ms))]);

// The companion's periodic liveness check. PING goes through the injector to
// the page bridge, which answers with a CONN payload (relayed to the companion
// like any other bridge message) — so 'alive' here only means the injector
// took the message; the CONN arriving is what proves the bridge itself.
// → 'no-tab' | 'asleep' | 'alive' | 'injected' | 'failed'
async function checkConnection() {
  const tabs = await chrome.tabs.query({ url: 'https://botc.app/play*' });
  if (tabs.length === 0) return 'no-tab';
  const tab = await pickBridgeTab(tabs);
  if (tab.discarded || tab.frozen) return 'asleep';
  try {
    const res = await within(3500, chrome.tabs.sendMessage(tab.id, { type: 'PING' }));
    return res === TIMED_OUT ? 'asleep' : 'alive';
  } catch {
    // No injector in the tab (it was open before the extension loaded).
    const res = await within(5000, ensureBridge(tab));
    if (res === TIMED_OUT) return 'asleep';
    if (res !== 'failed') chrome.tabs.sendMessage(tab.id, { type: 'PING' }).catch(() => {});
    return res;
  }
}

// ── Screenshot ────────────────────────────────────────────────────────────

// Only hides things, never moves or resizes them: token size, camera size and
// grimoire offset are user settings applied through Vue-generated CSS
// variables, so the circle must render exactly as the user has it. opacity
// rather than visibility because several children set visibility: visible
// themselves; transition: none so fade-outs are finished before the capture.
// Seat avatars stay — camera feeds, if asked to go, are switched off through the
// app's own settings instead (setCameraFeeds), so seats fall back to their avatar art.
// The reveal dialog only exists at the end of a game; the rule is a no-op otherwise.
const SCREENSHOT_CSS = `
#reveal .info.overlay { display: none !important; }
#grimoire > #left,
#grimoire > aside,
#app > #controls,
#app > #version { opacity: 0 !important; transition: none !important; }
`;

const nextFrames = (ms) => new Promise(r => setTimeout(r, ms));

// Runs in the page. The bounding box (CSS px) of what each seat draws — token,
// avatar card or camera feed, nameplate — plus the end-of-game banner, and the
// viewport, so the capture can be cropped to the circle wherever the grimoire
// offset put it. Each seat is an li "arm" from the centre; the arms themselves
// are skipped, being much larger than what they show.
function circleBox() {
  const rects = [...document.querySelectorAll(
    '#center .circle > li > .player, #center .circle > li > .player-avatar, #center .circle > li .nameplate, #center > h1')]
    .map(el => el.getBoundingClientRect()).filter(r => r.width && r.height);
  if (!rects.length) return null;
  const left = Math.min(...rects.map(r => r.left)), top = Math.min(...rects.map(r => r.top));
  const right = Math.max(...rects.map(r => r.right)), bottom = Math.max(...rects.map(r => r.bottom));
  return { left, top, right, bottom, vw: innerWidth, vh: innerHeight };
}

// Runs in the page's MAIN world. Mirrors App Settings → Chat: "Show Camera
// Feeds" is !chat.video.isDeafened and "Hide Your Own Camera" is isHidden; the
// mutations only toggle, so each is committed only when the value differs.
// Returns the previous values so they can be restored afterwards.
function setCameraFeeds(show, restore) {
  const store = document.querySelector('#main')?.__vue_app__?.config?.globalProperties?.$store;
  const video = store?.state?.chat?.video;
  if (!video) return null;
  const prev = { isDeafened: video.isDeafened, isHidden: video.isHidden };
  const want = restore ?? { isDeafened: !show, isHidden: !show };
  if (video.isDeafened !== want.isDeafened) store.commit('chat/toggleVideoDeafened');
  if (video.isHidden !== want.isHidden) store.commit('chat/toggleVideoHidden');
  return prev;
}

// Captures the botc.app tab with side panels (and the reveal dialog, at the
// end of a game) hidden, so only the circle remains — with the "<team> has
// won!" banner once there is one. Cameras go too unless hideCameras is false.
// captureVisibleTab only sees a window's active tab, so the botc.app tab is
// brought forward for the capture and the previously active tab restored.
async function takeScreenshot({ hideCameras = true } = {}) {
  const tabs = await chrome.tabs.query({ url: 'https://botc.app/play*' });
  const tab = await pickBridgeTab(tabs);
  if (!tab) throw new Error('No botc.app game tab is open.');

  const [previous] = await chrome.tabs.query({ windowId: tab.windowId, active: true });
  const target = { tabId: tab.id };
  const [{ result: prevVideo } = {}] = hideCameras
    ? await chrome.scripting.executeScript({ target, world: 'MAIN', func: setCameraFeeds, args: [false, null] })
    : [];
  await chrome.scripting.insertCSS({ target, css: SCREENSHOT_CSS });
  try {
    if (!tab.active) await chrome.tabs.update(tab.id, { active: true });
    await nextFrames(400);   // let the feeds drop and the freshly shown tab paint
    const [{ result: box } = {}] = await chrome.scripting.executeScript({ target, func: circleBox }).catch(() => []);
    return { dataUrl: await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' }), box: box ?? null };
  } finally {
    await chrome.scripting.removeCSS({ target, css: SCREENSHOT_CSS }).catch(() => {});
    if (prevVideo) {
      await chrome.scripting.executeScript({
        target, world: 'MAIN', func: setCameraFeeds, args: [true, prevVideo],
      }).catch(() => {});
    }
    if (previous && previous.id !== tab.id) await chrome.tabs.update(previous.id, { active: true }).catch(() => {});
  }
}

// ── WS frame parsing & dedup ──────────────────────────────────────────────

function parseSocketIO(raw) {
  if (typeof raw !== 'string') return null;
  const m = raw.match(/^\d+(?:\/[^,]+,)?(\[.*)/s);
  if (!m) return null;
  try { return JSON.parse(m[1]); } catch { return null; }
}

// In-memory dedup: server sends each WS message 4x. Survives only as long as
// the service worker, but duplicate bursts arrive within milliseconds.
function isDup(map, key, windowMs = 1500) {
  const now = Date.now();
  if (now - (map.get(key) ?? 0) < windowMs) return true;
  map.set(key, now);
  if (map.size > 500) {
    for (const [k, t] of map) if (now - t > windowMs) map.delete(k);
  }
  return false;
}

const _nomDedupMap = new Map();
const _msgDedupMap = new Map();
const _chanDedupMap = new Map();

// ── Nomination processing ─────────────────────────────────────────────────

// Votes an execution needs, the way botc.app's vote overlay works it out:
// `highscore` is the most votes any nomination got today, and it has to be
// beaten, not tied — unless that's still under a majority of the living. A
// traveller's exile always takes a majority of everyone.
function votesNeeded(players, nomineeSeat, highscore) {
  const nominee = players.find(p => p.seat === nomineeSeat);
  if (nominee?.team === 'traveller') return Math.ceil(players.length / 2);
  const alive = players.filter(p => !p.isDead).length;
  return Math.max(Math.ceil(alive / 2), (highscore ?? 0) + 1);
}

// An empty seat nominating itself is Shut up and listen, not a real
// nomination: it's kept out of the history when it closes.
const isShutUpNomination = (n) => !!n && n.nominatorSeat === n.nomineeSeat && n.seatNames?.[n.nomineeSeat] == null;

// Snapshot seat→name when a nomination opens: seats get shuffled/rotated later,
// so resolving them against the then-current player list would rewrite history.
function seatNameSnapshot(state) {
  const seatNames = {};
  for (const p of state?.players ?? []) {
    if (p.name != null) seatNames[p.seat] = p.name;
  }
  return seatNames;
}

// Archives a nomination that closed (or was replaced). closedTs lets
// handleVoteClock tell a store resync from a genuinely new nomination.
const archiveNomination = (nominations, n) =>
  isShutUpNomination(n) ? nominations : [...nominations, { ...n, closedTs: Date.now() }];

async function handleNominationFrame(eventName, eventData, ts) {
  if (isDup(_nomDedupMap, eventName + JSON.stringify(eventData))) return;

  const { nominations, pendingNomination, latestState } = await store.get();

  if (eventName === 'nomination') {
    if (Array.isArray(eventData.nomination)) {
      const [nominatorSeat, nomineeSeat] = eventData.nomination;
      // `highscore` on the entry is the votes needed, not the app's raw value.
      const highscore = votesNeeded(latestState?.players ?? [], nomineeSeat, eventData.highscore);
      const seatNames = seatNameSnapshot(latestState);
      // The store's vote clock may have opened this one already (it sees the
      // same nomination, and can beat the frame here).
      if (pendingNomination && pendingNomination.nominatorSeat === nominatorSeat && pendingNomination.nomineeSeat === nomineeSeat) return;
      // A different one still open means its close was missed: archive it.
      const archived = pendingNomination ? archiveNomination(nominations, pendingNomination) : nominations;
      const entry = { ts, nominatorSeat, nomineeSeat, seatNames, highscore, handState: {}, yesSeats: [] };
      await store.set({ nominations: archived, pendingNomination: entry });
      // The companion needs the open nomination too, not just closed ones: it
      // counts toward the per-day nominate-once limits the moment it's made.
      await sendToCompanion({ type: 'NOMINATIONS_UPDATE', nominations: archived, pendingNomination: entry });
    } else if (eventData.nomination === false && pendingNomination) {
      const archived = archiveNomination(nominations, pendingNomination);
      await store.set({ nominations: archived, pendingNomination: null });
      await sendToCompanion({ type: 'NOMINATIONS_UPDATE', nominations: archived, pendingNomination: null });
    }
    return;
  }

  if (!pendingNomination) return;

  // The storyteller edited the number mid-nomination (pen icon or companion).
  if (eventName === 'voteHighscore' && typeof eventData === 'number') {
    const entry = { ...pendingNomination, highscore: votesNeeded(latestState?.players ?? [], pendingNomination.nomineeSeat, eventData) };
    await store.set({ pendingNomination: entry });
    await sendToCompanion({ type: 'NOMINATIONS_UPDATE', nominations, pendingNomination: entry });
    return;
  }

  // lock [L] / lock [L, vote] — the clock hand. L > 1 locks the seat L − 1
  // places clockwise of the nominee (the nominee last, at L = seats + 1) and
  // carries the vote the storyteller's client held for it at that moment.
  // That value is what the app counts, whatever `vote` frames said or say later.
  if (eventName === 'lock' && Array.isArray(eventData) && typeof eventData[0] === 'number') {
    const [locked, value] = eventData;
    const seatCount = latestState?.players?.length ?? 0;
    const entry = { ...pendingNomination, locked };
    if (locked > 1 && seatCount > 0 && (value === 0 || value === 1)) {
      const seat = (pendingNomination.nomineeSeat + locked - 1) % seatCount;
      entry.handState = { ...pendingNomination.handState, [seat]: value };
    }
    await store.set({ pendingNomination: entry });
    await sendToCompanion({ type: 'NOMINATIONS_UPDATE', nominations, pendingNomination: entry });
    return;
  }

  if (eventName === 'vote' && Array.isArray(eventData)) {
    // vote [seat, 0|1] — track live hand state; seat indices here are real seat numbers
    const [seat, value] = eventData;
    // The hand has already passed this seat: its vote is locked in, and a late
    // hand change (the frame still arrives) doesn't count.
    const seatCount = latestState?.players?.length ?? 0;
    if (seatCount > 0 && typeof pendingNomination.locked === 'number') {
      const offset = (((seat - pendingNomination.nomineeSeat) % seatCount) + seatCount) % seatCount;
      if (pendingNomination.locked >= (offset || seatCount) + 1) return;
    }
    // A real toggle (up→down→up) must not be eaten by the duplicate window
    _nomDedupMap.delete('vote' + JSON.stringify([seat, value ? 0 : 1]));
    const handState = { ...pendingNomination.handState, [seat]: value };
    const entry = { ...pendingNomination, handState };
    await store.set({ pendingNomination: entry });
    await sendToCompanion({ type: 'NOMINATIONS_UPDATE', nominations, pendingNomination: entry });
    return;
  }

  if (eventName === 'voteInProgress' && Array.isArray(eventData)) {
    let entry;
    if (eventData[0] === false) {
      // Counting ended — snapshot who has hand up as the final yes votes
      const yesSeats = Object.entries(pendingNomination.handState)
        .filter(([, v]) => v === 1)
        .map(([s]) => Number(s));
      entry = { ...pendingNomination, yesSeats, voting: false, counted: true };
    } else {
      entry = { ...pendingNomination, voting: true, counted: false };
    }
    await store.set({ pendingNomination: entry });
    await sendToCompanion({ type: 'NOMINATIONS_UPDATE', nominations, pendingNomination: entry });
  }
}

// The app's own vote state, posted by the page bridge on every vote mutation.
// It does two jobs. It opens, advances and closes the nomination entry on its
// own, so the log doesn't depend on WS frames (they're missed whenever the hook
// didn't catch the socket; when frames do arrive, both paths agree and the
// second to land is a no-op). And its tally overrides the hands rebuilt from
// frames, which drop votes: our own vote as a player is never echoed back, and
// frames get lost to the dedup window or a reconnect.
const REOPEN_WINDOW_MS = 10000;

async function handleVoteClock(clock) {
  if (!clock) return;
  let { nominations, pendingNomination, latestState } = await store.get();
  const open = Array.isArray(clock.nomination) && clock.nomination.length >= 2 ? clock.nomination : null;
  const isOpen = (n) => !!n && !!open && n.nominatorSeat === open[0] && n.nomineeSeat === open[1];
  const before = pendingNomination;
  const countBefore = nominations.length;

  // Closed, or replaced by another nomination. An empty store before the
  // session is live (page load, reconnect) is not a close.
  if (pendingNomination && !isOpen(pendingNomination) && (open || clock.connected)) {
    nominations = archiveNomination(nominations, pendingNomination);
    pendingNomination = null;
  }

  if (open && !pendingNomination) {
    const last = nominations[nominations.length - 1];
    if (isOpen(last) && last.closedTs && Date.now() - last.closedTs < REOPEN_WINDOW_MS) {
      // Same nomination back within seconds: the store was resyncing (it's
      // briefly empty while a gamestate is applied), not a new nomination.
      const { closedTs, ...entry } = last;
      nominations = nominations.slice(0, -1);
      pendingNomination = entry;
    } else {
      const [nominatorSeat, nomineeSeat] = open;
      const seatNames = seatNameSnapshot(latestState);
      pendingNomination = {
        ts: Date.now(), nominatorSeat, nomineeSeat, seatNames,
        highscore: votesNeeded(latestState?.players ?? [], nomineeSeat, clock.highscore),
        handState: {}, yesSeats: [],
      };
    }
  }

  // Only while the store actually shows this nomination — an empty store has
  // no hands, and would wipe the ones recorded.
  if (isOpen(pendingNomination)) {
    let entry = pendingNomination;
    const handsUp = (e) => Object.entries(e.handState ?? {})
      .filter(([, v]) => v === 1).map(([s]) => Number(s)).sort((a, b) => a - b);

    if (typeof clock.locked === 'number' && clock.locked !== entry.locked) entry = { ...entry, locked: clock.locked };

    // A secret vote hides other hands from players — the store knows less than the frames.
    if (!clock.isHidden && Array.isArray(clock.yesSeats)) {
      const yes = [...clock.yesSeats].sort((a, b) => a - b);
      const current = handsUp(entry);
      if (yes.length !== current.length || yes.some((s, i) => s !== current[i])) {
        entry = { ...entry, handState: Object.fromEntries(yes.map(s => [s, 1])) };
      }
    }

    // Count started / ended — what the voteInProgress frame says.
    if (clock.isInProgress && !entry.voting) entry = { ...entry, voting: true, counted: false };
    else if (!clock.isInProgress && entry.voting) entry = { ...entry, voting: false, counted: true, yesSeats: handsUp(entry) };

    // Once counted, the final yes votes follow the app's tally too.
    if (entry.counted && !clock.isInProgress && !clock.isHidden) {
      const yes = handsUp(entry);
      const final = entry.yesSeats ?? [];
      if (yes.length !== final.length || yes.some(s => !final.includes(s))) entry = { ...entry, yesSeats: yes };
    }
    pendingNomination = entry;
  }

  if (pendingNomination === before && nominations.length === countBefore) return;
  await store.set({ nominations, pendingNomination });
  await sendToCompanion({ type: 'NOMINATIONS_UPDATE', nominations, pendingNomination });
}

// ── Text messages ─────────────────────────────────────────────────────────

async function handleTextMessage(senderId, recipientId, message, length, ts) {
  const { nameMap, textMessages, latestState } = await store.get();
  // Normalize the 'me' sentinel to the real user ID so a server echo of our
  // own message dedups against the locally-recorded send
  const myId = latestState?.myUserId ? String(latestState.myUserId) : null;
  if (senderId === 'me' && myId) senderId = myId;
  const key = `${senderId}|${recipientId}|${message ?? length}`;
  if (isDup(_msgDedupMap, key)) return;
  const senderName = nameMap[String(senderId)] ?? String(senderId);
  const recipientName = recipientId ? (nameMap[String(recipientId)] ?? String(recipientId)) : null;
  const entry = { ts, senderId: String(senderId), senderName, recipientId: recipientId || null, recipientName, message: message ?? null, length: length ?? null };
  const updated = [...textMessages, entry];
  await store.set({ textMessages: updated });
  await sendToCompanion({ type: 'TEXT_MESSAGES_UPDATE', textMessages: updated });
}

// ── Channel / chat tracking ───────────────────────────────────────────────
// channelPresence (persisted): channelId → { start, participants: {userId: joinTs}, allParticipants: [userId] }

async function saveSession(channelId, start, end, participants) {
  if (participants.length < 2) return;
  const type = channelId.startsWith('public') ? 'public'
             : channelId.startsWith('night')  ? 'night' : 'private';
  const { chatSessions } = await store.get();
  const session = { ts: start, end, channel: channelId, type, participants };
  const updated = [...chatSessions, session];
  await store.set({ chatSessions: updated });
  await sendToCompanion({ type: 'CHAT_SESSIONS_UPDATE', sessions: updated });
}

async function handleChannelChange(userId, newChannel, ts) {
  const { latestState, channelPresence } = await store.get();
  // Normalize 'me' to the real user ID so the server echoing our own
  // channelChange doesn't track us twice
  const myId = latestState?.myUserId ? String(latestState.myUserId) : null;
  if (userId === 'me' && myId) userId = myId;
  if (isDup(_chanDedupMap, `${userId}|${newChannel}`)) return;
  // Already there: the second source reporting the same move, or the app
  // re-listing who is where after a voice reconnect.
  if (newChannel && channelPresence[newChannel] && userId in channelPresence[newChannel].participants) return;

  // Leave old channel
  for (const [ch, info] of Object.entries(channelPresence)) {
    if (userId in info.participants) {
      const joinTs = info.participants[userId];
      delete info.participants[userId];

      if (ch.startsWith('night-')) {
        // Log each player's individual night visit (storyteller stays, so don't close channel)
        const others = Object.keys(info.participants);
        await saveSession(ch, joinTs, ts, [userId, ...others]);
      } else if (Object.keys(info.participants).length === 0) {
        await saveSession(ch, info.start, ts, info.allParticipants);
        delete channelPresence[ch];
      }
      break;
    }
  }

  // Join new channel
  if (newChannel) {
    if (!channelPresence[newChannel]) {
      channelPresence[newChannel] = { start: ts, participants: {}, allParticipants: [] };
    }
    channelPresence[newChannel].participants[userId] = ts;
    if (!channelPresence[newChannel].allParticipants.includes(userId)) {
      channelPresence[newChannel].allParticipants.push(userId);
    }
  }

  await store.set({ channelPresence });
}

// Events the page bridge read from botc.app's store rather than off the wire.
// They feed the same handlers as the WS frames; those dedup the two sources.
async function handleStoreEvent(payload) {
  const d = payload.data ?? {};
  if (payload.name === 'channelChange' && d.userId) {
    await handleChannelChange(String(d.userId), d.channel ?? '', Date.now());
  } else if (payload.name === 'textMessage' && d.message !== undefined) {
    await handleTextMessage(d.senderId ?? 'unknown', d.recipientId ?? '', d.message, null, Date.now());
  } else if (payload.name === 'textMessageIndicator' && d.recipientId) {
    await handleTextMessage(d.senderId ?? 'unknown', d.recipientId, null, d.length ?? null, Date.now());
  }
}

// ── Timeline ──────────────────────────────────────────────────────────────

function phaseLabel(phase) {
  const isNight = phase % 2 === 1;
  const round = Math.ceil(phase / 2);
  return isNight ? `Night ${round}` : `Day ${round}`;
}

// Who a death/revive/vote history entry is about. botc.app writes the
// player's id, or for a seat nobody holds its 1-based seat number — resolve
// that to the seat so it gets the seat's name ("Seat 2") and the same dedup
// key as diffDeaths.
function historySubject(data, players, nameMap) {
  const raw = data?.id ?? data;
  if (typeof raw === 'number') {
    const p = players?.[raw - 1];
    return { key: deathKey(p?.id, raw - 1), playerId: p?.id ?? null, name: p?.name ?? `Seat ${raw}` };
  }
  const pid = String(raw);
  return { key: pid, playerId: pid, name: nameMap[pid] ?? null };
}
const deathKey = (id, seat) => (id ? String(id) : `seat-${seat + 1}`);

function eventsFromHistory(history, nameMap, processedIds, players) {
  const events = [];
  for (const entry of history) {
    if (processedIds.has(entry.id)) continue;
    processedIds.add(entry.id);
    if (entry.type === 'start') {
      events.push({ ts: entry.time, type: 'start', label: 'Game started' });
    } else if (entry.type === 'phase') {
      events.push({ ts: entry.time, type: 'phase', label: phaseLabel(entry.data) });
    } else if (entry.type === 'death') {
      const { key, playerId, name } = historySubject(entry.data, players, nameMap);
      // dom-death marker is shared with diffDeaths: whichever source records a
      // death first wins, the other is skipped
      const domKey = `dom-death-${key}`;
      if (!processedIds.has(domKey)) {
        processedIds.add(domKey);
        events.push({ ts: entry.time, type: 'death', playerId, name });
      }
    } else if (entry.type === 'revive') {
      const { key, playerId, name } = historySubject(entry.data, players, nameMap);
      processedIds.delete(`dom-death-${key}`);
      events.push({ ts: entry.time, type: 'revive', playerId, name });
    } else if (entry.type === 'vote') {
      const { playerId, name } = historySubject(entry.data, players, nameMap);
      events.push({ ts: entry.time, type: 'ghostvote', playerId, name });
    } else if (entry.type === 'end') {
      const isEvilWin = entry.data?.isEvilWin;
      events.push({ ts: entry.time, type: 'end', label: isEvilWin ? 'Evil wins' : 'Good wins', isEvilWin, entryId: entry.id });
      if (entry.data?.players) {
        events.push({ ts: entry.time, type: 'roles_revealed', roles: entry.data.players, entryId: entry.id });
      }
    }
  }
  return events;
}

function diffDeaths(prevPlayers, nextPlayers, processedIds, nameMap) {
  const events = [];
  if (!prevPlayers || !nextPlayers) return events;
  for (const np of nextPlayers) {
    if (!np.isDead) continue;
    const pp = np.id ? prevPlayers.find(p => p.id === np.id) : prevPlayers.find(p => !p.id && p.seat === np.seat);
    if (pp && !pp.isDead) {
      const key = `dom-death-${deathKey(np.id, np.seat)}`;
      if (!processedIds.has(key)) {
        processedIds.add(key);
        events.push({ ts: Date.now(), type: 'death', playerId: np.id, name: np.name ?? nameMap[np.id] ?? null });
      }
    }
  }
  return events;
}

// A death undone by a revive of the same player within a minute, in the same
// phase, is the storyteller fixing a misclick — not a death and a revival.
// Both events are dropped. Real revivals (Professor, Shabaloth, …) come in a
// later phase. botc.app itself keeps both history entries.
const MISTAKEN_DEATH_MS = 60000;
function dropMistakenDeaths(timeline) {
  const drop = new Set();
  const samePlayer = (a, b) => (a.playerId != null && String(a.playerId) === String(b.playerId)) || (a.name && a.name === b.name);
  for (let i = 0; i < timeline.length; i++) {
    const rev = timeline[i];
    if (rev.type !== 'revive') continue;
    for (let j = i - 1; j >= 0; j--) {
      const ev = timeline[j];
      if (ev.type === 'phase' || rev.ts - ev.ts >= MISTAKEN_DEATH_MS) break;
      if (drop.has(ev) || !samePlayer(ev, rev)) continue;
      if (ev.type === 'revive') break;
      if (ev.type === 'death') { drop.add(ev); drop.add(rev); break; }
    }
  }
  return drop.size ? timeline.filter(ev => !drop.has(ev)) : timeline;
}

async function pushStateToCompanion() {
  const { latestState, timeline, wsEvents, nominations, pendingNomination, chatSessions, nameMap, cellTokens, materializedStatus, playerMeta, textMessages } = await store.get();
  chrome.runtime.sendMessage({
    type: 'FULL_REFRESH',
    state: latestState,
    timeline,
    wsEvents,
    nominations,
    pendingNomination,
    chatSessions,
    nameMap,
    cellTokens,
    materializedStatus,
    playerMeta,
    textMessages,
  }).catch(() => {});
}

// ── Message handlers ──────────────────────────────────────────────────────

async function handleStatePayload(payload) {
  const { latestState, timeline, processedIds, nameMap, currentGameId } = await store.get();

  // Update nameMap with any newly named players
  for (const p of payload.data.players ?? []) {
    if (p.id && p.name) nameMap[p.id] = p.name;
  }

  // Map 'me' sentinel to the local user's actual ID so channel sessions resolve correctly
  if (payload.data.myUserId) {
    for (const p of payload.data.players ?? []) {
      if (p.id === payload.data.myUserId && p.name) {
        nameMap['me'] = p.name;
        break;
      }
    }
  }

  // Spectator names scraped from the users panel (only present when panel is open)
  for (const s of payload.data.spectators ?? []) {
    if (s.id && s.name) nameMap[String(s.id)] = s.name;
  }

  // Match storyteller IDs (localStorage) to names (DOM) by position
  const storytellers = payload.data.storytellers ?? [];
  const storytellerNames = payload.data.storytellerNames ?? [];
  for (let i = 0; i < Math.min(storytellers.length, storytellerNames.length); i++) {
    if (storytellers[i].id) nameMap[String(storytellers[i].id)] = storytellerNames[i];
  }

  // Detect new game: start entry ID changed → reset timeline
  const history = payload.data.history ?? [];
  const startEntry = history.find(h => h.type === 'start');
  const isNewGame = startEntry && startEntry.id !== currentGameId;
  if (isNewGame) {
    timeline.length = 0;
    processedIds.clear();
    await store.set({ currentGameId: startEntry.id, nominations: [], pendingNomination: null, chatSessions: [], cellTokens: {}, materializedStatus: [], playerMeta: {}, textMessages: [], channelPresence: {} });
  }

  const historyEvents = eventsFromHistory(history, nameMap, processedIds, payload.data.players);
  const domEvents = diffDeaths(latestState?.players, payload.data.players, processedIds, nameMap);
  const newEvents = [...historyEvents, ...domEvents];

  // A cancelled Good/Evil wins removes its 'end' entry from botc.app's
  // history (and a re-click replaces it): drop timeline events of ends that
  // are gone. Only while the game's start is still there — a cleared history
  // isn't a cancel.
  const historyIds = new Set(history.map(h => h.id));
  const kept = startEntry
    ? timeline.filter(ev => !((ev.type === 'end' || ev.type === 'roles_revealed') && ev.entryId != null && !historyIds.has(ev.entryId)))
    : timeline;
  const endCancelled = kept.length !== timeline.length;

  const merged = [...kept, ...newEvents].sort((a, b) => a.ts - b.ts);
  const seen = new Set();
  const newTimeline = dropMistakenDeaths(merged.filter(ev => {
    const key = `${ev.ts}|${ev.type}|${ev.playerId ?? ''}|${ev.label ?? ''}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }));
  // A death the companion already has can only be taken back with a full refresh.
  const kept2 = new Set(newTimeline);
  const deathUndone = kept.some(ev => ev.type === 'death' && !kept2.has(ev));
  const sentEvents = newEvents.filter(ev => kept2.has(ev));

  await store.set({
    latestState: payload.data,
    timeline: newTimeline,
    processedIds: [...processedIds],
    nameMap,
  });

  if (isNewGame || endCancelled || deathUndone) {
    // FULL_REFRESH makes an open companion drop its in-memory copies of the
    // old game — otherwise it keeps rendering them and writes them back into
    // the freshly cleared store on its next materialize/save pass.
    await pushStateToCompanion();
    return;
  }

  await sendToCompanion({ type: 'BOTC_UPDATE', payload, nameMap });
  if (sentEvents.length > 0) await sendToCompanion({ type: 'TIMELINE_EVENTS', events: sentEvents });
}

async function handleWsPayload(payload) {
  const frame = parseSocketIO(payload.data);
  if (frame && typeof frame[0] === 'string') {
    if (payload.type === 'WS_RECV') {
      // Covers both player and storyteller perspectives: ["vote",[seat,value]] / ["vote",[seat,value],userId]
      await handleNominationFrame(frame[0], frame[1], Date.now());
      if (frame[0] === 'channelChange' && frame[1] && typeof frame[1] === 'object') {
        await handleChannelChange(String(frame[1].userId), frame[1].channel ?? '', Date.now());
      }
      // ["textMessage", {message, recipientId}, senderUserId] — public messages (plaintext)
      if (frame[0] === 'textMessage' && frame[1]?.message !== undefined) {
        await handleTextMessage(frame[2] ?? 'unknown', frame[1].recipientId ?? '', frame[1].message, null, Date.now());
      }
      // ["textMessageIndicator", {recipientId, length}, senderUserId] — private messages (no plaintext)
      if (frame[0] === 'textMessageIndicator' && frame[1]?.recipientId) {
        await handleTextMessage(frame[2] ?? 'unknown', frame[1].recipientId, null, frame[1].length ?? null, Date.now());
      }
    } else if (payload.type === 'WS_SEND') {
      if (frame[0] === 'channelChange' && typeof frame[1] === 'string') {
        await handleChannelChange('me', frame[1], Date.now());
      }
      // Storyteller sends all events wrapped as ["message",eventName,eventData]
      if (frame[0] === 'message' && typeof frame[1] === 'string') {
        await handleNominationFrame(frame[1], frame[2], Date.now());
      }
      // User sending a text message: ["textMessage", {message, recipientId}]
      if (frame[0] === 'textMessage' && frame[1]?.message !== undefined) {
        await handleTextMessage('me', frame[1].recipientId ?? '', frame[1].message, null, Date.now());
      }
      // User sending a private message: ["textMessageIndicator", {recipientId, length}]
      if (frame[0] === 'textMessageIndicator' && frame[1]?.recipientId) {
        await handleTextMessage('me', frame[1].recipientId, null, frame[1].length ?? null, Date.now());
      }
    }
  }

  const { wsEvents } = await store.get();
  const updated = [...wsEvents, { ...payload, ts: Date.now() }];
  if (updated.length > 100) updated.shift();
  await store.set({ wsEvents: updated });
  await sendToCompanion({ type: 'BOTC_UPDATE', payload });
}

chrome.action.onClicked.addListener(async () => {
  // In local mode the panel lives inside the botc.app window; the icon just
  // shows or hides that overlay. With no botc.app tab open there's nothing to
  // overlay, so fall through to opening the tab panel.
  if (await getUiMode() === 'local') {
    const tab = await anyBotcTab();
    if (tab) {
      await chrome.tabs.update(tab.id, { active: true });
      if (tab.windowId !== undefined) chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
      chrome.tabs.sendMessage(tab.id, { type: 'OVERLAY_TOGGLE' }).catch(() => {});
      return;
    }
  }
  // resolveCompanionTabId also finds the tab by URL, so a service worker restart
  // (which wipes companionTabId) doesn't open a second companion.
  const tabId = await resolveCompanionTabId();
  if (tabId !== null) {
    const tab = await chrome.tabs.update(tabId, { active: true });
    if (tab?.windowId !== undefined) chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
    await pushStateToCompanion();
    return;
  }
  const companion = await chrome.tabs.create({ url: chrome.runtime.getURL('companion/index.html') });
  companionTabId = companion.id;
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (tabId === companionTabId) companionTabId = null;
  if (tabId === activeBridgeTabId) setActiveBridgeTab(null);
});

// Pick up botc.app tabs that were already open when the extension was
// (re)loaded — content scripts are only auto-injected into new page loads.
chrome.runtime.onInstalled.addListener(() => { connectToTabs(); });
chrome.runtime.onStartup.addListener(() => { connectToTabs(); });

// Companion commands (storyteller, and the player's VOTE_PLAN) relayed verbatim to the active botc.app tab's bridge.
const COMPANION_COMMANDS = new Set([
  'SEND_SIGNAL', 'SET_TIMER', 'PAUSE_TIMER', 'VOTE_DRIVE', 'SHUT_UP', 'WHEEL', 'CAROUSEL', 'MARK_TEASE', 'FUN', 'SET_HIGHSCORE', 'END_GAME', 'GONG',
  'ADD_SEAT', 'SHUFFLE_SEATS', 'REMOVE_EMPTY_SEATS',
  'BECOME_STORYTELLER', 'STEP_DOWN_STORYTELLER', 'LOAD_CUSTOM_SCRIPT',
  'NEXT_PHASE', 'NOMINATE', 'REMOVE_SEAT', 'CLEAR_GRIMOIRE', 'SET_PLAYER_PROPERTY', 'SYNC_REMINDER',
  'JOIN_CHANNEL', 'VOTE_PLAN', 'REVEAL', 'SHOW',
]);

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Restore companionTabId if service worker restarted
  if (sender.tab?.url?.includes(chrome.runtime.getURL('companion'))) {
    companionTabId = sender.tab.id;
  }
  if (message.type === 'BOTC_UPDATE') {
    const payload = message.payload;
    const senderTabId = sender.tab?.id ?? null;
    enqueue(async () => {
      if (!(await isActiveBridgeTab(senderTabId))) return;
      if (payload.type === 'STATE') return handleStatePayload(payload);
      if (payload.type === 'WS_RECV' || payload.type === 'WS_SEND') return handleWsPayload(payload);
      if (payload.type === 'STORE_EVENT') return handleStoreEvent(payload);
      if (payload.type === 'VOTE_CLOCK') await handleVoteClock(payload.data);
      await sendToCompanion({ type: 'BOTC_UPDATE', payload });
    });
    return;
  }

  if (message.type === 'SAVE_TOKENS') {
    enqueue(async () => {
      const { cellTokens } = await store.get();
      const key = `${message.player}|${message.phase}`;
      const updated = { ...cellTokens, [key]: message.tokens };
      await store.set({ cellTokens: updated });
    });
    return;
  }

  if (message.type === 'CLEAR_TOKENS') {
    enqueue(() => store.set({ cellTokens: {}, playerMeta: {} }));
    return;
  }

  if (message.type === 'SAVE_MATERIALIZED_STATUS') {
    enqueue(() => store.set({ materializedStatus: message.keys ?? [] }));
    return;
  }

  if (message.type === 'SAVE_PLAYER_META') {
    enqueue(async () => {
      const { playerMeta } = await store.get();
      const updated = { ...playerMeta, [message.name]: message.meta };
      await store.set({ playerMeta: updated });
    });
    return;
  }

  if (COMPANION_COMMANDS.has(message.type)) {
    (async () => {
      // Send to the single active bridge tab only — every /play tab executes
      // the command independently, so fanning out duplicates it (two signals,
      // two added seats, two shuffles).
      const tabs = await chrome.tabs.query({ url: 'https://botc.app/play*' });
      const target = await pickBridgeTab(tabs);
      if (target) chrome.tabs.sendMessage(target.id, message).catch(() => {});
      sendResponse({ ok: true });
    })();
    return true;
  }

  // Session preview's Join: take the botc.app tab that's already open to the
  // session instead of piling up tabs; open one only if there is none.
  if (message.type === 'JOIN_SESSION') {
    (async () => {
      const url = `https://botc.app/join/${encodeURIComponent(String(message.session ?? ''))}`;
      const tabs = await chrome.tabs.query({ url: 'https://botc.app/*' });
      const target = await pickBridgeTab(tabs);
      if (target) {
        await chrome.tabs.update(target.id, { url, active: true });
        if (target.windowId != null) chrome.windows?.update(target.windowId, { focused: true }).catch(() => {});
      } else {
        await chrome.tabs.create({ url });
      }
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (message.type === 'TAKE_SCREENSHOT') {
    takeScreenshot({ hideCameras: message.hideCameras !== false })
      .then(({ dataUrl, box }) => sendResponse({ dataUrl, box }))
      .catch(e => sendResponse({ error: String(e?.message ?? e) }));
    return true;
  }

  if (message.type === 'CHECK_CONNECTION') {
    (async () => {
      let result;
      try { result = await checkConnection(); } catch { result = 'failed'; }
      sendResponse({ result });
    })();
    return true;
  }

  if (message.type === 'OPEN_COMPANION_TAB') {
    (async () => {
      const tabId = await resolveCompanionTabId();
      if (tabId !== null) {
        const tab = await chrome.tabs.update(tabId, { active: true });
        if (tab?.windowId !== undefined) chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
        await pushStateToCompanion();
      } else {
        const companion = await chrome.tabs.create({ url: chrome.runtime.getURL('companion/index.html') });
        companionTabId = companion.id;
      }
    })();
    return false;
  }
  if (message.type === 'FOCUS_GAME_TAB') {
    (async () => {
      const tab = await anyBotcTab();
      if (!tab) return;
      await chrome.tabs.update(tab.id, { active: true }).catch(() => {});
      if (tab.windowId !== undefined) chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
    })();
    return false;
  }
  if (message.type === 'GET_UI_MODE') {
    getUiMode().then((mode) => sendResponse({ mode }));
    return true;
  }
  if (message.type === 'SET_UI_MODE') {
    setUiMode(message.mode).then(() => sendResponse({ ok: true, mode: uiMode }));
    return true;
  }
  if (message.type === 'GET_STATE') {
    (async () => {
      const { latestState, timeline, wsEvents, nominations, pendingNomination, chatSessions, nameMap, cellTokens, materializedStatus, playerMeta, textMessages } = await store.get();
      sendResponse({ state: latestState, timeline, wsEvents, nominations, pendingNomination, chatSessions, nameMap, cellTokens, materializedStatus, playerMeta, textMessages });
      // Ask open botc.app tabs for a fresh push, injecting the bridge if missing
      const result = await connectToTabs();
      if (result === 'failed') await sendToCompanion({ type: 'NEEDS_RELOAD' });
    })();
    return true;
  }
});
