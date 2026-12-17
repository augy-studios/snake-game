// Party games: people, best on the same wifi, playing on one board, together or
// against each other, with anyone past the four snakes watching and dropping
// walls in the way or extra fruit.
//
// One device hosts and runs the game (js/rules.js, through js/game.js); the
// others join with a six character code, a link or a QR code, and talk to it
// directly over WebRTC, set up through PeerJS's public broker, per
// STUN-p2p-spec.md: STUN first, and a Cloudflare TURN relay when the direct
// path will not open (docs/CFTURN-p2p-spec.md). The host is authoritative: guests send turns and
// placements, and the host sends the whole board back on every move and at
// least twenty times a second, which doubles as the heartbeat.

import { GRID, MAX_SNAKES } from "./rules.js";
import { cleanText } from "./replay-format.js";
import {
  CODE_LENGTH,
  Guest,
  Host,
  PROTOCOL_VERSION,
  clearBannedPids,
  loadBannedPids,
  saveBannedPids,
  RELAY_TIMEOUT_MS,
  forgetRelay,
  generateCode,
  getRelayIceServers,
  isValidCode,
  normaliseCode,
  relayRemembered,
  rememberRelay,
} from "./p2p.js";
import { qrToSvg } from "./qr.js";
import { getSettings } from "./settings.js";
import { closeModal, escapeHtml, openModal, store } from "./ui.js";
import { TOOL_COOLDOWN_MS } from "./game.js";
import { storedName, storedSkin } from "./slither-skins.js";
import { clientKey } from "./api.js";
import { MatchSearch, clearOnlineMatch, formatWait, loadOnlineMatch, saveOnlineMatch } from "./matchmaking.js";
import { getChat } from "./chat-ui.js";
import { createRelay } from "./chat-relay.js";
import { chatEnabled } from "./chat-core.js";

// Hidden player ids this host removed (js/player-id.js): kept in this tab so a
// reload that hosts the same code again still refuses them.
const bannedPids = new Set();

const MAX_GUESTS = 7;
const CODE_KEY = "uwusnek.hostCode";
const LAST_KEY = "uwusnek.lastCode";
const PID_KEY = "uwusnek.partyId";
const BEAT_MS = 50;
const STALE_MS = 2500;
const PING_MS = 1000;
// A guest that loses the host keeps trying the same code for this long, after
// 1.5s, 3s, then every 5s. No state for HOST_STALE_MS counts as a lost host.
const REJOIN_WINDOW_MS = 120000;
const REJOIN_DELAYS = [1500, 3000, 5000];
const HOST_STALE_MS = 6000;
// Relay credentials are fetched ahead while a direct attempt is this slow.
const PREFETCH_AFTER_MS = 5000;
// Online matches: how long a matched host waits for the others, and how long
// a matched guest keeps trying while the host registers with the broker.
const MATCH_WAIT_MS = 30000;
const MATCH_JOIN_RETRY_MS = 2000;
const MATCH_JOIN_GIVE_UP_MS = 20000;
const SIZE_KEY = "uwusnek.matchSize";
// A reload reopens the same code, as an ordinary party; how long a host keeps
// retrying while the broker still holds the old registration.
const RESUME_HOST_RETRY_MS = 2000;
const RESUME_HOST_GIVE_UP_MS = 20000;

// Per tab, never shared: sessionStorage may be blocked, then nothing resumes.
const tabStorage = () => {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
};
const forgetMatch = () => {
  const storage = tabStorage();
  if (storage) clearOnlineMatch(storage);
};

const $ = (id) => document.getElementById(id);

let game = null;
// Hands a connection over to Slither when the host turns out to be a world,
// or to Snakes & Ladders when it is one of those games.
let onSlither = null;
let onLadders = null;

/* ---- Snapshots ----
   The board in as few bytes as JSON allows: bodies as flat coordinate
   lists, fruit and walls as arrays. A long snake is still a few kilobytes. */

function packView(st) {
  return {
    grid: st.grid,
    seed: st.seed,
    mode: st.mode,
    settings: st.settings,
    level: st.level,
    timeMs: st.timeMs,
    tick: st.tick,
    over: st.over,
    snakes: st.snakes.map((s) => ({ id: s.id, alive: s.alive, dir: s.dir, score: s.score, longest: s.longest, body: s.body.flat() })),
    fruits: st.fruits.map((f) => [f.x, f.y, f.extra ? 1 : 0, f.bornMs, f.limitMs]),
    walls: st.walls.map((w) => [w.untilMs, ...w.cells.flat()]),
  };
}

const num = (v, min, max) => (Number.isFinite(v) ? Math.max(min, Math.min(max, Math.round(v))) : min);
const coord = (v) => num(v, 0, GRID - 1);

function pairs(flat, max) {
  const out = [];
  if (!Array.isArray(flat)) return out;
  for (let i = 0; i + 1 < flat.length && out.length < max; i += 2) out.push([coord(flat[i]), coord(flat[i + 1])]);
  return out;
}

// A snapshot from the host, checked like any other input from another device.
function unpackView(v) {
  if (!v || typeof v !== "object" || !Array.isArray(v.snakes)) return null;
  return {
    grid: GRID,
    seed: cleanText(v.seed, 24),
    mode: v.mode === "versus" ? "versus" : "coop",
    settings: {
      difficulty: ["easy", "normal", "hard"].includes(v.settings?.difficulty) ? v.settings.difficulty : "normal",
      start_level: num(v.settings?.start_level, 0, 99),
      game_seconds: num(v.settings?.game_seconds, 0, 3600),
      fruit_seconds: num(v.settings?.fruit_seconds, 0, 60),
      many_apples: v.settings?.many_apples === true,
    },
    level: num(v.level, 0, 9999),
    timeMs: num(v.timeMs, 0, 1e9),
    tick: num(v.tick, 0, 1e7),
    over: v.over === true,
    started: true,
    snakes: v.snakes.slice(0, MAX_SNAKES).map((s, i) => ({
      id: i,
      alive: s?.alive === true,
      dir: num(s?.dir, -1, 3),
      score: num(s?.score, 0, 1e9),
      longest: num(s?.longest, 1, GRID * GRID),
      body: pairs(s?.body, GRID * GRID),
      fruits: 0,
    })),
    fruits: (Array.isArray(v.fruits) ? v.fruits.slice(0, 32) : []).map((f) => ({
      x: coord(f?.[0]),
      y: coord(f?.[1]),
      extra: f?.[2] === 1,
      bornMs: num(f?.[3], 0, 1e9),
      limitMs: num(f?.[4], 0, 1e7),
    })),
    walls: (Array.isArray(v.walls) ? v.walls.slice(0, 32) : []).map((w) => ({
      untilMs: num(w?.[0], 0, 1e9),
      cells: pairs(Array.isArray(w) ? w.slice(1) : [], 3),
    })),
  };
}

/* ---- Who is in the party ---- */

function myName() {
  return getSettings().name ?? "";
}

// A stable id for this browser, so a guest that reloads or drops gets its
// seat back rather than a new one.
function partyId() {
  let id = store.get(PID_KEY);
  if (!/^[A-Za-z0-9]{12}$/.test(id ?? "")) {
    id = Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => "abcdefghijkmnpqrstuvwxyz23456789"[b % 32]).join("");
    store.set(PID_KEY, id);
  }
  return id;
}

/* ---- Hosting ---- */

const hosting = {
  host: null,
  code: null,
  retriedTaken: false,
  mode: "coop",
  phase: "lobby",
  hostRole: "play",
  people: new Map(), // pid -> { pid, link, name, role, seat, heardAt, cooldowns }
  seats: [],
  hostSeat: null,
  gameId: 0,
  lastSent: 0,
  over: null,
  // An online match: its size and when this host started waiting.
  online: null, // { size, since }
  relay: null, // live chat: the host's cleaning, rate limit and bans
};

// Live chat ids: "host" for the host, a short random id per guest, shown to
// everyone as the sender's id. Never the browser's own stable id.
const newChatId = () => Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => "abcdefghjkmnpqrstuvwxyz23456789"[b % 31]).join("");
const HOST_CHAT_ID = "host";

function chatPeopleHost() {
  return [
    { id: HOST_CHAT_ID, name: myName() || "Host", self: true },
    ...guestList().map((p) => ({ id: p.cid, name: p.name, self: false })),
  ];
}

// The chat button shows while this device is hosting or joined and connected.
function syncChat() {
  const chat = getChat();
  const hostingNow = Boolean(hosting.host);
  const joined = Boolean(joining.guest) && joining.guest.status === "connected";
  if (!hostingNow && !joined) {
    chat.reset();
    return;
  }
  chat.configure({
    canKick: () => Boolean(hosting.host),
    onKick: (cid) => kickGuest(cid),
    onSend: (text) => {
      if (hosting.host) hosting.relay?.fromHost(HOST_CHAT_ID, text);
      else joining.guest?.send({ type: "chat", text });
    },
  });
  chat.setActive(true);
  if (hostingNow) chat.setPeople(chatPeopleHost());
}

function guestList() {
  return [...hosting.people.values()];
}

function lobbyPeople() {
  return [
    { id: HOST_CHAT_ID, name: myName() || "Host", role: hosting.hostRole, host: true },
    ...guestList().map((p) => ({ id: p.cid, name: p.name, role: p.role, away: performance.now() - p.heardAt > STALE_MS || !p.link })),
  ];
}

function hostMessage(base, p) {
  return { ...base, you: p.pid, me: p.cid, mySeat: p.seat ?? null, watching: p.seat == null };
}

function broadcast(force = false) {
  const h = hosting;
  if (!h.host) return;
  const now = performance.now();
  if (!force && now - h.lastSent < BEAT_MS) return;
  h.lastSent = now;
  const st = h.phase === "play" ? game.localState() : null;
  const base = {
    type: "state",
    v: PROTOCOL_VERSION,
    phase: h.phase,
    game: h.gameId,
    mode: h.mode,
    people: lobbyPeople(),
    seats: h.seats,
    view: st ? packView(st) : null,
    countdown: st ? Math.max(0, (game.session?.countdownUntil ?? 0) - now) : 0,
    paused: Boolean(game.session?.paused),
  };
  for (const p of guestList()) if (p.link) h.host.send(hostMessage(base, p), p.link);
}

function renderHost() {
  const h = hosting;
  $("hostCode").textContent = h.code ?? "";
  const link = h.code ? `${location.origin}/join?id=${h.code}` : "";
  $("hostLink").textContent = link.replace(/^https?:\/\//, "");
  $("hostLink").dataset.link = link;
  $("hostQr").innerHTML = h.code ? qrToSvg(link, { label: `Join link for code ${h.code}` }) : "";
  document.querySelectorAll("#partyModeToggle [data-party-mode]").forEach((el) => {
    const on = el.dataset.partyMode === h.mode;
    el.classList.toggle("active", on);
    el.setAttribute("aria-pressed", String(on));
  });
  document.querySelectorAll("#hostRoleToggle [data-role]").forEach((el) => {
    const on = el.dataset.role === h.hostRole;
    el.classList.toggle("active", on);
    el.setAttribute("aria-pressed", String(on));
  });
  $("hostPeople").innerHTML = peopleHtml(lobbyPeople(), -1, { kick: true });
  syncChat();
  const players = lobbyPeople().filter((p) => p.role === "play").length;
  $("partyStartBtn").disabled = players === 0 || h.phase === "play";
  $("partyStartBtn").textContent = h.phase === "play" ? "Playing" : "Start";
  $("hostCount").textContent =
    players === 0 ? "Nobody is set to play yet." : players > MAX_SNAKES ? `${players} want to play; the first ${MAX_SNAKES} do, the rest watch.` : "";
}

function peopleHtml(list, youIndex = -1, { kick = false } = {}) {
  return list
    .map(
      (p, i) =>
        `<li><span class="pp-name">${escapeHtml(p.name || `Player ${i + 1}`)}${p.host ? " (host)" : ""}${i === youIndex ? " (you)" : ""}</span>` +
        `<span class="pp-role">${p.role === "play" ? "Plays" : "Watches"}${p.away ? ", away" : ""}</span>` +
        (kick && !p.host
          ? `<button class="chat-link danger" type="button" data-kick="${escapeHtml(p.id)}" aria-label="Remove ${escapeHtml(p.name || `Player ${i + 1}`)}">Remove</button>`
          : "") +
        `</li>`
    )
    .join("");
}

// Host only: the guest is told, their link closed, their seat freed, and
// their browser refused for the rest of this party.
function kickGuest(cid) {
  const p = guestList().find((g) => g.cid === cid);
  if (!p || !hosting.host) return;
  hosting.relay?.ban(p.link, p.pid);
  if (p.link) hosting.host.banPlayer(p.link);
  saveBannedPids(bannedPids);
  hosting.relay?.forget(p.cid);
  hosting.people.delete(p.pid);
  if (p.link) hosting.host.dismiss(p.link, { type: "kicked" });
  getChat().system(`${p.name} was removed`);
  renderHost();
  broadcast(true);
}

function setHostStatus(text) {
  $("hostStatus").textContent = text;
}

// `online` hosts an online match under exactly the code the match gave, which
// is never saved as this player's own host code.
async function startHosting(online = null) {
  if (hosting.host) return showView("host");
  if (!online || online.type) {
    // A click on Host a game.
    online = null;
    stopSearch();
  }
  showView("host");
  let code;
  let sameCode = false;
  if (online) {
    code = online.code;
    sameCode = online.resume === true;
    if (online.party) store.set(CODE_KEY, code);
  } else {
    const stored = store.get(CODE_KEY);
    sameCode = isValidCode(stored);
    code = sameCode ? stored : generateCode();
    store.set(CODE_KEY, code);
  }
  // The same code again after a reload keeps the bans; a new one starts clean.
  if (sameCode) loadBannedPids(bannedPids);
  else clearBannedPids(bannedPids);
  hosting.online = online ? { size: online.size, since: performance.now(), resume: online.resume === true, first: online.first ?? performance.now(), party: online.party === true } : null;
  $("hostOnline").textContent = online?.party
    ? `Reopened your game. Players can rejoin with code ${code}.`
    : online?.resume
      ? `Reopened your online match, Unranked: players can rejoin with code ${code}.`
      : "Online match, Unranked";
  getChat().reset();
  hosting.relay = createRelay({
    nameOf: (cid) => (cid === HOST_CHAT_ID ? myName() || "Host" : guestList().find((p) => p.cid === cid)?.name),
    toOne: (cid, message) => {
      const p = guestList().find((g) => g.cid === cid);
      if (p?.link) hosting.host?.send(message, p.link);
    },
    toAll: (message) => hosting.host?.send(message),
    show: (message) => chatEnabled() && getChat().receive({ from: message.from, name: message.name, text: message.text, self: message.from === HOST_CHAT_ID }),
  });
  $("hostOnline").hidden = !online;
  hosting.code = code;
  hosting.phase = "lobby";
  renderHost();
  setHostStatus("Opening the party.");

  const host = new Host({ maxGuests: MAX_GUESTS, bannedPids });
  hosting.host = host;
  host.addEventListener("status", ({ detail }) => {
    if (hosting.host !== host) return;
    if (detail.taken && hosting.online?.resume) {
      // Reopening after a reload: the broker may still hold the old
      // registration for a few seconds, so try the same code again.
      const again = hosting.online;
      if (performance.now() - again.first < RESUME_HOST_GIVE_UP_MS) {
        hosting.host = null;
        host.close();
        setTimeout(() => {
          if (!hosting.host) startHosting({ code, size: again.size, resume: true, first: again.first, party: again.party });
        }, RESUME_HOST_RETRY_MS);
        return;
      }
    }
    if (detail.taken && hosting.online && !hosting.online.party) {
      // The match's code is taken: others are already on their way to it.
      matchFailed("That match could not start.");
      return;
    }
    if (detail.taken && !hosting.retriedTaken) {
      // Another tab, or the broker still holding the code from a reload:
      // a fresh code, once.
      hosting.retriedTaken = true;
      restartWithFreshCode();
      return;
    }
    if (detail.status === "waiting" || detail.status === "connected") {
      // A reopened match is an ordinary party from here: no auto start.
      if (hosting.online?.resume) hosting.online = null;
    }
    if (detail.status === "waiting") {
      hosting.retriedTaken = false;
      setHostStatus("Waiting for people to join. The same wifi works best.");
    } else if (detail.status === "connected") {
      setHostStatus("");
    } else if (detail.status === "error") {
      setHostStatus(detail.message);
    } else if (detail.status === "connecting") {
      setHostStatus("Opening the party.");
    }
    renderHost();
    syncChat();
  });
  host.addEventListener("join", ({ detail }) => {
    const pid = typeof detail.metadata?.pid === "string" ? detail.metadata.pid.slice(0, 16) : detail.id;
    if (hosting.relay?.isBanned(detail.id, pid)) {
      host.dismiss(detail.id, { type: "kicked" });
      return;
    }
    const name = cleanText(detail.metadata?.name, 20) || `Player ${hosting.people.size + 2}`;
    const known = hosting.people.get(pid);
    if (known) {
      known.link = detail.id;
      known.heardAt = performance.now();
    } else {
      const role = detail.metadata?.role === "watch" ? "watch" : "play";
      hosting.people.set(pid, { pid, cid: newChatId(), link: detail.id, name, role, seat: null, heardAt: performance.now(), cooldowns: { wall: 0, fruit: 0 } });
      getChat().system(`${name} joined`);
    }
    renderHost();
    broadcast(true);
  });
  host.addEventListener("leave", ({ detail }) => {
    for (const p of guestList()) {
      if (p.link !== detail.id) continue;
      p.link = null;
      // In the lobby a guest who went is gone; mid-game they keep their seat
      // to come back to, and their snake carries on.
      if (hosting.phase !== "play") {
        hosting.people.delete(p.pid);
        getChat().system(`${p.name} left`);
      }
    }
    renderHost();
    broadcast(true);
  });
  host.addEventListener("message", ({ detail: { message, from } }) => onGuestMessage(message, from));

  try {
    await host.start(code);
  } catch {
    hosting.host = null;
    setHostStatus("Could not load pairing. Check your connection.");
  }
}

function personByLink(link) {
  return guestList().find((p) => p.link === link) ?? null;
}

function onGuestMessage(message, from) {
  const p = personByLink(from);
  if (!p) return;
  p.heardAt = performance.now();
  switch (message.type) {
    case "hello":
      if (message.v !== PROTOCOL_VERSION) {
        hosting.host.send({ type: "reload" }, from);
        return;
      }
      broadcast(true);
      if (hosting.over) hosting.host.send({ type: "over", game: hosting.gameId, ...hosting.over }, from);
      break;
    case "role":
      if (hosting.phase === "play") return;
      p.role = message.role === "watch" ? "watch" : "play";
      renderHost();
      broadcast(true);
      break;
    case "name": {
      const name = cleanText(message.name, 20);
      if (name) p.name = name;
      renderHost();
      broadcast(true);
      break;
    }
    case "input":
      if (hosting.phase === "play" && p.seat != null && Number.isInteger(message.dir) && message.dir >= 0 && message.dir <= 3) {
        game.queueInput(p.seat, message.dir);
      }
      break;
    case "place": {
      if (hosting.phase !== "play" || p.seat != null) return;
      const tool = ["across", "down", "fruit"].includes(message.tool) ? message.tool : null;
      const kind = tool === "fruit" ? "fruit" : "wall";
      const now = performance.now();
      if (!tool || !Number.isInteger(message.x) || !Number.isInteger(message.y) || p.cooldowns[kind] > now) {
        hosting.host.send({ type: "refused", kind }, from);
        return;
      }
      p.cooldowns[kind] = now + TOOL_COOLDOWN_MS - 200;
      game.queuePlace(tool, message.x, message.y).then((ok) => {
        if (ok) return;
        p.cooldowns[kind] = 0;
        hosting.host?.send({ type: "refused", kind }, from);
      });
      break;
    }
    case "chat":
      if (typeof message.text === "string") hosting.relay?.fromGuest(p.cid, message.text);
      break;
    case "bye":
      // Leaving on purpose: the seat goes too.
      getChat().system(`${p.name} left`);
      hosting.people.delete(p.pid);
      hosting.host.dropId(from);
      renderHost();
      broadcast(true);
      break;
    default:
      // Pings, and anything from a newer build: ignored, never thrown on.
      break;
  }
}

function startPartyGame() {
  const h = hosting;
  if (!h.host || h.phase === "play") return;
  const everyone = [{ pid: null, name: myName() || "Host", role: h.hostRole }, ...guestList().filter((p) => p.link)];
  const players = everyone.filter((p) => p.role === "play").slice(0, MAX_SNAKES);
  if (!players.length) return;
  for (const p of guestList()) p.seat = null;
  players.forEach((p, i) => {
    if (p.pid) h.people.get(p.pid).seat = i;
  });
  h.hostSeat = players.findIndex((p) => p.pid === null);
  if (h.hostSeat < 0) h.hostSeat = null;
  h.seats = players.map((p) => p.name);
  h.phase = "play";
  h.over = null;
  h.gameId += 1;
  closeModal("partyModal");
  game.startHost({
    mode: h.mode,
    seats: h.seats,
    mySeat: h.hostSeat,
    onTick: () => broadcast(true),
    onEnd: (result, replay) => {
      h.phase = "over";
      h.over = { result, replay };
      broadcast(true);
      hosting.host?.send({ type: "over", game: h.gameId, result, replay });
    },
  });
  wakeLock(true);
  broadcast(true);
}

function backToLobby() {
  if (hosting.host) {
    hosting.phase = "lobby";
    hosting.over = null;
    game.showStart();
    renderHost();
    broadcast(true);
    showView("host");
    openModal("partyModal");
  } else if (joining.guest) {
    game.showStart();
    showView("guest");
    openModal("partyModal");
  }
}

function stopHosting({ quiet = false } = {}) {
  const host = hosting.host;
  if (!host) return;
  if (!quiet) host.send({ type: "closed" });
  hosting.host = null;
  // A moment for the goodbye to go out before the links close.
  setTimeout(() => host.close(), 150);
  hosting.people.clear();
  clearBannedPids(bannedPids); // leaving on purpose ends the bans
  hosting.phase = "lobby";
  hosting.over = null;
  hosting.online = null;
  hosting.relay = null;
  forgetMatch();
  $("hostOnline").hidden = true;
  syncChat();
  wakeLock(false);
}

async function restartWithFreshCode() {
  stopHosting({ quiet: true });
  store.set(CODE_KEY, "");
  await startHosting();
}

/* ---- Joining ---- */

const joining = {
  guest: null,
  code: "",
  you: null,
  gameId: 0,
  heardAt: 0,
  pinger: null,
  lastState: null,
  // The direct attempt, or the one retry through the relay after it.
  mode: "direct",
  attempt: 0,
  prefetch: null,
  prefetchTimer: null,
  // An online match being joined: { since, retry } while it can still retry.
  online: null,
  me: "", // this guest's live chat id, from the host
  rejoin: null, // { since, n, timer } while the host is being retried
  recovering: false, // the party window was opened to show a rejoin
};

function setGuestStatus(text) {
  $("guestStatus").textContent = text;
}

async function join(input, { forceRelay = false, online = null, rejoining = false } = {}) {
  clearTimeout(joining.rejoin?.timer);
  if (!rejoining) joining.rejoin = null;
  const code = normaliseCode(input);
  if (!isValidCode(code)) {
    $("partyMsg").textContent = `A code is ${CODE_LENGTH} characters.`;
    return;
  }
  if (hosting.host) stopHosting();
  stopSearch();
  joining.online = online;
  joining.code = code;
  showView("guest");
  $("guestOnline").hidden = !online;
  $("guestAgainBtn").hidden = true;
  $("reconnectBtn").hidden = true;
  $("guestRelay").hidden = true;

  clearInterval(joining.pinger);
  joining.pinger = setInterval(() => {
    const guest = joining.guest;
    if (!guest) return;
    guest.send({ type: "ping" });
    // The host's snapshots are the heartbeat. Measured in time, so an
    // ordinary wifi stall does not trip it.
    if (guest.status === "connected" && !guest.halted && joining.heardAt) {
      const quiet = performance.now() - joining.heardAt;
      if (quiet > HOST_STALE_MS) startRejoin(guest);
      else if (quiet > STALE_MS) {
        setGuestStatus("The connection looks stale. It may come back, or Reconnect.");
        $("reconnectBtn").hidden = false;
      }
    }
  }, PING_MS);

  // A code that needed the relay last time in this tab skips the direct
  // attempt, so a reconnect does not spend fifteen seconds failing it again.
  await attempt(code, forceRelay || relayRemembered(code) ? "relay" : "direct");
}

// One connection attempt. "direct" is STUN only, as before the relay;
// "relay" adds the TURN servers from /api/turn and is tried at most once,
// after the direct attempt reports unreachable.
async function attempt(code, mode) {
  const turn = ++joining.attempt;
  joining.mode = mode;
  clearTimeout(joining.prefetchTimer);
  // Cleared first, so the old attempt's closing status is ignored.
  const old = joining.guest;
  joining.guest = null;
  old?.close();

  let iceServers; // undefined means STUN only
  if (mode === "relay") {
    showGuestStatus(code, { status: "connecting" });
    iceServers = await (joining.prefetch || getRelayIceServers());
    joining.prefetch = null;
    if (turn !== joining.attempt) return; // left, or joined again, meanwhile
    if (!iceServers) {
      // Relay unavailable for whatever reason: say what the STUN-only build says.
      if (joining.rejoin) nextRejoin();
      else showGuestStatus(code, { status: "unreachable" });
      return;
    }
  }

  const guest = new Guest();
  joining.guest = guest;
  guest.addEventListener("status", ({ detail }) => {
    if (joining.guest === guest && !guest.halted) onGuestStatus(code, detail);
  });
  guest.addEventListener("message", ({ detail: { message } }) => {
    if (joining.guest === guest) onHostMessage(message);
  });

  try {
    // The seat key, the name and whether to play travel with the connection,
    // so a reconnect brings all three back.
    // A Slither host reads the skin and the name for the world as well.
    await guest.connect(
      code,
      { pid: partyId(), name: myName(), role: wantedRole, skin: storedSkin(store), sname: storedName(store) || myName() },
      { iceServers, timeoutMs: mode === "relay" ? RELAY_TIMEOUT_MS : undefined }
    );
  } catch {
    if (joining.guest === guest) {
      if (joining.rejoin) nextRejoin();
      else if (joining.online) matchFailed("Could not load pairing. Check your connection.");
      else setGuestStatus("Could not load pairing. Check your connection.");
    }
  }
}

function onGuestStatus(code, detail) {
  const s = detail.status;
  const direct = joining.mode === "direct";

  if (s === "connected") {
    joining.rejoin = null;
    joining.heardAt = performance.now();
  }
  // Rejoining: a host that is not there yet has not re-registered, so keep trying.
  if (joining.rejoin && (s === "error" || (s === "unreachable" && !direct))) {
    nextRejoin();
    return;
  }
  if (s === "dropped") {
    startRejoin(joining.guest);
    return;
  }

  // An online match's host may still be registering with the broker: try
  // again every couple of seconds for a while before giving up.
  const match = joining.online;
  if (match && s === "error" && detail.type === "peer-unavailable") {
    if (performance.now() - match.since < MATCH_JOIN_GIVE_UP_MS) {
      setGuestStatus("Joining the match.");
      clearTimeout(match.retry);
      match.retry = setTimeout(() => {
        if (joining.online === match && joining.guest) attempt(code, "direct");
      }, MATCH_JOIN_RETRY_MS);
    } else {
      matchFailed("The host did not show up.");
    }
    return;
  }

  // Warm the relay credentials while a slow direct attempt is still running.
  if (s === "connecting" && direct) {
    clearTimeout(joining.prefetchTimer);
    joining.prefetchTimer = setTimeout(() => {
      if (joining.mode === "direct" && joining.guest?.status === "connecting") joining.prefetch = getRelayIceServers();
    }, PREFETCH_AFTER_MS);
  }

  // Only unreachable earns the relay: a wrong code or a broker error will not
  // reach the host through it either. One retry, never more; the user stays
  // on "connecting" across the two.
  if (s === "unreachable" && direct) {
    attempt(code, "relay");
    return;
  }

  if (s !== "connecting") clearTimeout(joining.prefetchTimer);
  if (s === "connected") rememberRelay(code, !direct);
  showGuestStatus(code, detail);
  syncChat();
}

function showGuestStatus(code, { status: s, message }) {
  const relay = joining.mode === "relay";
  if (joining.online && (s === "unreachable" || s === "error")) {
    matchFailed(s === "error" ? message : "Could not reach the other players.");
    return;
  }
  if (joining.rejoin && s !== "connected") {
    $("reconnectBtn").hidden = true;
    setGuestStatus("Host disconnected. Reconnecting.");
    return;
  }
  $("reconnectBtn").hidden = !(s === "dropped" || s === "unreachable" || s === "error");
  $("guestRelay").hidden = !(s === "connected" && relay);
  if (s === "connecting") setGuestStatus(relay ? "Trying another route…" : "Connecting.");
  else if (s === "connected") {
    setGuestStatus("Connected. Waiting for the host to start.");
    store.set(LAST_KEY, code);
    wakeLock(true);
  } else if (s === "dropped") setGuestStatus("The connection dropped. Reconnect to get your place back.");
  else if (s === "unreachable") {
    setGuestStatus(
      "Could not reach the host. Try joining the same wifi, or turn on a hotspot on one and join it from the other. Check the code is still the one on screen."
    );
  } else if (s === "error") setGuestStatus(message);
}

// The host is gone (reloading, dropped or silent): hang up and retry the
// same code with backoff for a couple of minutes.
function startRejoin(guest) {
  if (!guest || joining.guest !== guest || guest.halted) return;
  if (!joining.rejoin) joining.rejoin = { since: performance.now(), n: 0, timer: null };
  joining.guest = null;
  guest.close();
  if (game.session?.kind === "remote" && !joining.recovering) {
    // The party window is closed in a game: open it so the status shows.
    joining.recovering = true;
    showView("guest");
    openModal("partyModal");
  }
  setGuestStatus("Host disconnected. Reconnecting.");
  $("reconnectBtn").hidden = true;
  nextRejoin();
}

function nextRejoin() {
  const r = joining.rejoin;
  if (!r) return;
  clearTimeout(r.timer);
  if (performance.now() - r.since > REJOIN_WINDOW_MS) {
    joining.rejoin = null;
    if (joining.online) matchFailed("Lost the connection to the host.");
    else {
      setGuestStatus("Could not reach the host. Check the code and try again.");
      $("reconnectBtn").hidden = false;
    }
    return;
  }
  const delay = REJOIN_DELAYS[Math.min(r.n, REJOIN_DELAYS.length - 1)];
  r.n += 1;
  r.timer = setTimeout(() => joining.rejoin === r && join(joining.code, { online: joining.online, rejoining: true }), delay);
}

// A refusal from the host is not to be retried.
function haltGuest() {
  const guest = joining.guest;
  if (!guest) return;
  guest.halted = true;
  clearTimeout(joining.rejoin?.timer);
  joining.rejoin = null;
}

function onHostMessage(message) {
  joining.heardAt = performance.now();
  switch (message.type) {
    case "edition":
      // The code is a Slither world's: it takes this connection from here.
      const take = message.edition === "slither" ? onSlither : message.edition === "ladders" ? onLadders : null;
      if (take) {
        const guest = joining.guest;
        clearInterval(joining.pinger);
        clearTimeout(joining.prefetchTimer);
        joining.guest = null;
        syncChat(); // the game that takes over runs chat itself
        store.set(LAST_KEY, joining.code);
        take(guest, joining.code, message);
      }
      break;
    case "state":
      onHostState(message);
      break;
    case "over": {
      if (message.game !== joining.gameId) return;
      const result = message.result && typeof message.result === "object" ? message.result : null;
      if (result) game.remoteOver(sanitizeResult(result), message.replay);
      break;
    }
    case "refused":
      game.placeRefused(message.kind === "fruit" ? "fruit" : "wall");
      break;
    case "full":
      haltGuest();
      setGuestStatus("This game is full.");
      break;
    case "reload":
      haltGuest();
      setGuestStatus("The host is on a newer version. Reload this page to join.");
      break;
    case "host-reload":
      startRejoin(joining.guest);
      break;
    case "closed":
      leave({ quiet: true });
      game.endParty();
      game.showStart({ message: "The host ended the party." });
      break;
    case "kicked":
      leave({ quiet: true });
      game.endParty();
      game.showStart({ message: "The host removed you from the game." });
      break;
    case "chat":
      if (typeof message.text === "string" && chatEnabled()) {
        const from = cleanText(message.from, 12);
        getChat().receive({ from, name: cleanText(message.name, 20) || "Player", text: cleanText(message.text, 140), self: from === joining.me });
      }
      break;
    case "chatSlow":
      getChat().slow();
      break;
    default:
      break;
  }
}

function sanitizeResult(r) {
  return {
    score: num(r.score, 0, 1e9),
    fruits: num(r.fruits, 0, 1e6),
    length: num(r.length, 1, GRID * GRID),
    level: num(r.level, 0, 9999),
    durationMs: num(r.durationMs, 0, 1e9),
    reason: r.reason === "time" ? "time" : r.reason === "last" ? "last" : "crash",
    winner: Number.isInteger(r.winner) ? num(r.winner, 0, MAX_SNAKES - 1) : null,
    autoplayed: false,
    snakes: (Array.isArray(r.snakes) ? r.snakes.slice(0, MAX_SNAKES) : []).map((s) => ({
      score: num(s?.score, 0, 1e9),
      fruits: num(s?.fruits, 0, 1e6),
      length: num(s?.length, 1, GRID * GRID),
      cause: ["self", "wall", "snake", "head"].includes(s?.cause) ? s.cause : null,
    })),
  };
}

function onHostState(m) {
  joining.lastState = m;
  if (joining.recovering) {
    // Back after a rejoin: the game window again, unless the host is in the lobby.
    joining.recovering = false;
    if (m.phase === "play" && m.view) closeModal("partyModal");
  }
  const people = Array.isArray(m.people) ? m.people.slice(0, MAX_GUESTS + 1) : [];
  joining.me = cleanText(m.me, 12);
  const clean = people.map((p) => ({ id: cleanText(p?.id, 12), name: cleanText(p?.name, 20), role: p?.role === "watch" ? "watch" : "play", host: p?.host === true, away: p?.away === true }));
  const mine = guestRole();
  $("guestPeople").innerHTML = peopleHtml(clean);
  getChat().setPeople(clean.map((p, i) => ({ id: p.id, name: p.name || `Player ${i + 1}`, self: p.id === joining.me })));
  $("guestMode").textContent = m.mode === "versus" ? "Against each other" : "Playing together";
  document.querySelectorAll("#guestRoleToggle [data-role]").forEach((el) => {
    const on = el.dataset.role === mine;
    el.classList.toggle("active", on);
    el.setAttribute("aria-pressed", String(on));
  });

  if ((m.phase === "play" || m.phase === "over") && m.view) {
    const seats = (Array.isArray(m.seats) ? m.seats.slice(0, MAX_SNAKES) : []).map((s, i) => cleanText(s, 20) || `Player ${i + 1}`);
    const mySeat = Number.isInteger(m.mySeat) && m.mySeat < seats.length ? m.mySeat : null;
    if (m.game !== joining.gameId) {
      if (m.phase === "over") return;
      joining.gameId = m.game;
      closeModal("partyModal");
      game.startRemote({
        seats,
        mySeat,
        watching: mySeat === null,
        send: (msg) => joining.guest?.send(msg),
      });
    }
    const view = unpackView(m.view);
    if (view) game.showRemote(view, { countdown: num(m.countdown, 0, 10000), paused: m.paused === true });
  } else if (m.phase === "lobby" && game.session?.kind === "remote" && !game.session.view?.over) {
    // The host went back to the lobby mid-game.
    backToLobby();
  }
}

let wantedRole = store.get("uwusnek.partyRole") === "watch" ? "watch" : "play";
function guestRole() {
  return wantedRole;
}

function leave({ quiet = false } = {}) {
  clearTimeout(joining.rejoin?.timer);
  joining.rejoin = null;
  joining.recovering = false;
  clearTimeout(joining.online?.retry);
  joining.online = null;
  $("guestOnline").hidden = true;
  clearInterval(joining.pinger);
  clearTimeout(joining.prefetchTimer);
  joining.attempt += 1; // drops a relay attempt still fetching credentials
  joining.prefetch = null;
  const guest = joining.guest;
  joining.guest = null;
  if (!quiet) guest?.leave();
  else guest?.close();
  forgetRelay();
  forgetMatch();
  joining.gameId = 0;
  joining.me = "";
  store.set(LAST_KEY, "");
  syncChat();
  wakeLock(false);
}

/* ---- Online matches ----
   "Find a match" queues with strangers (js/matchmaking.js, POST /api/match).
   The longest waiting player hosts, under the code and with the options the
   server hands back; the others join that code. From there it is an ordinary
   party, the same lobby and the same rules. */

let search = null;
let matchSize = Math.min(4, Math.max(2, Number(store.get(SIZE_KEY)) || 2));

function matchOptions() {
  const s = getSettings();
  return { mode: hosting.mode === "versus" ? "Against each other" : "Together", difficulty: s.difficulty ?? "normal" };
}

function optionsText(settings) {
  return Object.entries(settings ?? {})
    .map(([k, v]) => `${k}: ${v}`)
    .join(", ");
}

function renderSize() {
  document.querySelectorAll("#findSizeToggle [data-size]").forEach((el) => {
    const on = Number(el.dataset.size) === matchSize;
    el.classList.toggle("active", on);
    el.setAttribute("aria-pressed", String(on));
  });
}

function stopSearch() {
  search?.cancel();
  search = null;
}

function showFind(text, { again = false, count = "" } = {}) {
  showView("find");
  $("findStatus").textContent = text;
  $("findCount").textContent = count;
  $("findCancelBtn").hidden = again;
  $("findAgainBtn").hidden = !again;
}

// Anything that stops a match from starting: say so and offer another search.
function matchFailed(message) {
  if (hosting.host) stopHosting({ quiet: true });
  if (joining.guest || joining.online) leave({ quiet: true });
  game.endParty();
  stopSearch();
  showFind(message, { again: true });
}

function startSearch() {
  if (search || hosting.host || joining.guest) return;
  const mine = new MatchSearch({
    clientKey: clientKey(),
    size: matchSize,
    code: generateCode(),
    name: myName(),
    settings: matchOptions(),
  });
  search = mine;
  mine.addEventListener("status", ({ detail }) => {
    if (search !== mine) return;
    const others = Math.max(0, detail.searching - 1);
    showFind(`Searching for players… ${formatWait(detail.waitedMs)}`, {
      count: others > 0 ? `${others} other${others === 1 ? " is" : "s are"} searching.` : "Nobody else is searching yet.",
    });
  });
  mine.addEventListener("error", ({ detail }) => {
    if (search !== mine) return;
    search = null;
    showFind(detail.message, { again: true });
  });
  mine.addEventListener("matched", ({ detail }) => {
    if (search !== mine) return;
    search = null;
    onMatched(detail);
  });
  showFind("Searching for players… 0:00");
  mine.start();
}

function onMatched(m) {
  const mode = m.settings.mode === "Against each other" ? "versus" : "coop";
  const storage = tabStorage();
  if (storage) saveOnlineMatch(storage, { role: m.role, code: m.code, size: m.size, players: m.players, settings: m.settings, mode });
  const names = m.players.map((p, i) => p.name || `Player ${i + 1}`);
  const summary = `Match found, Unranked (party games stay off the leaderboard): ${names.join(", ")}.${optionsText(m.settings) ? ` Host's options: ${optionsText(m.settings)}.` : ""}`;
  if (m.role === "host") {
    // The options the match was queued with are the ones hosting starts with.
    hosting.mode = m.settings.mode === "Against each other" ? "versus" : "coop";
    startHosting({ code: m.code, size: m.size });
    setHostStatus(summary);
    scheduleAutoStart();
  } else {
    $("guestOnline").textContent = `Online match, Unranked. ${summary}`;
    join(m.code, { online: { since: performance.now(), retry: null } });
  }
}

// The host starts once everyone is here, or after 30 seconds with at least
// two; with nobody by then, the search is offered again.
let autoTimer = null;
function scheduleAutoStart() {
  clearInterval(autoTimer);
  autoTimer = setInterval(() => {
    const h = hosting;
    if (!h.host || !h.online) return clearInterval(autoTimer);
    if (h.phase === "play") return clearInterval(autoTimer);
    const here = 1 + guestList().filter((p) => p.link).length;
    const waited = performance.now() - h.online.since;
    if (here >= h.online.size || (here >= 2 && waited >= MATCH_WAIT_MS)) {
      clearInterval(autoTimer);
      startPartyGame();
    } else if (here < 2 && waited >= MATCH_WAIT_MS) {
      clearInterval(autoTimer);
      matchFailed("Nobody joined the match.");
    }
  }, 500);
}

/* ---- Screen wake lock, while a party is on ---- */

let lock = null;
let wantLock = false;
async function wakeLock(on) {
  wantLock = on;
  if (!on) {
    lock?.release?.().catch(() => {});
    lock = null;
    return;
  }
  if (lock || !("wakeLock" in navigator) || document.visibilityState !== "visible") return;
  try {
    lock = await navigator.wakeLock.request("screen");
    lock.addEventListener("release", () => {
      lock = null;
    });
  } catch {
    // Refused, as on low battery: the screen may sleep.
  }
}

/* ---- The window ---- */

function showView(which) {
  $("partyChoose").hidden = which !== "choose";
  $("partyFind").hidden = which !== "find";
  $("partyHost").hidden = which !== "host";
  $("partyGuest").hidden = which !== "guest";
}

// `joinOnly` from Snakes & Ladders' Join a game: hosting from here would
// start a Classic party, so only the code is asked for.
export function openParty({ code = "", joinOnly = false } = {}) {
  game.pause();
  $("hostBtn").hidden = joinOnly;
  $("partyIntro").hidden = joinOnly;
  $("partyOrJoin").hidden = joinOnly;
  $("findBox").hidden = joinOnly;
  $("partyJoinNote").hidden = !joinOnly;
  if (hosting.host) {
    renderHost();
    showView("host");
  } else if (joining.guest || joining.online) {
    showView("guest");
  } else if (search) {
    showView("find");
  } else {
    showView("choose");
    $("partyMsg").textContent = navigator.onLine === false ? "Playing with others needs a connection to pair." : "";
    $("joinCode").value = code || store.get(LAST_KEY) || "";
  }
  openModal("partyModal");
  if (joinOnly && !$("partyChoose").hidden) $("joinCode").focus();
}

export function initParty(controller, hooks = {}) {
  game = controller;
  onSlither = hooks.onSlither ?? null;
  onLadders = hooks.onLadders ?? null;
  $("hostBtn").addEventListener("click", () => startHosting());
  renderSize();
  $("findSizeToggle").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-size]");
    if (!btn) return;
    matchSize = Math.min(4, Math.max(2, Number(btn.dataset.size) || 2));
    store.set(SIZE_KEY, String(matchSize));
    renderSize();
  });
  $("findBtn").addEventListener("click", startSearch);
  $("findAgainBtn").addEventListener("click", startSearch);
  $("findCancelBtn").addEventListener("click", () => {
    stopSearch();
    showView("choose");
  });
  $("guestAgainBtn").addEventListener("click", () => {
    leave({ quiet: true });
    game.endParty();
    startSearch();
  });
  // Closing the window ends a search.
  new MutationObserver(() => {
    if ($("partyModal").classList.contains("hidden") && search) {
      stopSearch();
      showView("choose");
    }
  }).observe($("partyModal"), { attributes: true, attributeFilter: ["class"] });
  $("joinForm").addEventListener("submit", (e) => {
    e.preventDefault();
    stopSearch();
    join($("joinCode").value);
  });
  $("partyModeToggle").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-party-mode]");
    if (!btn || hosting.phase === "play") return;
    hosting.mode = btn.dataset.partyMode === "versus" ? "versus" : "coop";
    renderHost();
    broadcast(true);
  });
  $("hostRoleToggle").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-role]");
    if (!btn || hosting.phase === "play") return;
    hosting.hostRole = btn.dataset.role === "watch" ? "watch" : "play";
    renderHost();
    broadcast(true);
  });
  $("guestRoleToggle").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-role]");
    if (!btn) return;
    wantedRole = btn.dataset.role === "watch" ? "watch" : "play";
    store.set("uwusnek.partyRole", wantedRole);
    joining.guest?.send({ type: "role", role: wantedRole });
    if (joining.lastState) onHostState(joining.lastState);
  });
  $("hostPeople").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-kick]");
    if (!btn) return;
    const p = guestList().find((g) => g.cid === btn.dataset.kick);
    if (p && window.confirm(`Remove ${p.name}?`)) kickGuest(p.cid);
  });
  window.addEventListener("uwugames:chat", () => getChat().refresh());
  // The page is going away: tell the guests, so they rejoin the reopened code.
  window.addEventListener("pagehide", () => {
    if (!hosting.host) return;
    // An ordinary party with someone in it or a game on: kept for the reload.
    const storage = tabStorage();
    if (storage && !hosting.online && (hosting.phase === "play" || guestList().some((p) => p.link))) {
      saveOnlineMatch(storage, { role: "host", code: hosting.code, size: 2, mode: hosting.mode, party: true });
    }
    hosting.host.send({ type: "host-reload" });
  });
  $("partyStartBtn").addEventListener("click", startPartyGame);
  $("newCodeBtn").addEventListener("click", () => {
    if (hosting.phase !== "play") restartWithFreshCode();
  });
  $("stopHostBtn").addEventListener("click", () => {
    stopHosting();
    game.endParty();
    showView("choose");
  });
  $("copyJoinBtn").addEventListener("click", async () => {
    const label = $("copyJoinBtn").querySelector(".copy-label");
    try {
      await navigator.clipboard.writeText($("hostLink").dataset.link);
      label.textContent = "Copied";
    } catch {
      getSelection()?.selectAllChildren($("hostLink"));
      label.textContent = "Selected";
    }
    setTimeout(() => {
      label.textContent = "Copy";
    }, 1500);
  });
  $("leaveBtn").addEventListener("click", () => {
    leave();
    game.endParty();
    showView("choose");
  });
  $("reconnectBtn").addEventListener("click", () => join(joining.code));

  // A new name goes to the host as soon as it is saved.
  document.addEventListener("uwusnek:settings", () => {
    joining.guest?.send({ type: "name", name: myName() });
    if (hosting.host) {
      renderHost();
      broadcast(true);
    }
  });

  // The lobby list redraws now and then so "away" stays true, and the host
  // keeps a beat going while nobody is playing.
  setInterval(() => {
    if (!hosting.host) return;
    if (hosting.phase !== "play") broadcast();
    if (!$("partyHost").hidden) renderHost();
  }, 1000);
  setInterval(() => hosting.host && broadcast(), BEAT_MS);

  resumeOnlineMatch();

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    if (wantLock) wakeLock(true);
    // Back from the background with a channel that died meanwhile.
    if (joining.guest?.status === "dropped") join(joining.code);
  });
}

// After a reload: reopen this tab's online match as an ordinary party. The
// host hosts the same code again; a guest rejoins it with the match flow's own
// retry for a host that is reloading too. Never searches again.
function resumeOnlineMatch() {
  if (/^\/(join|r)(\/|$)/.test(location.pathname)) return;
  const storage = tabStorage();
  const saved = storage ? loadOnlineMatch(storage) : null;
  if (!saved || saved.edition) return;
  openParty();
  if (saved.role === "host") {
    hosting.mode = saved.mode;
    startHosting({ code: saved.code, size: saved.size, resume: true, party: saved.party });
  } else {
    $("guestOnline").textContent = `Reopened your online match, Unranked: rejoining code ${saved.code}.`;
    join(saved.code, { online: { since: performance.now(), retry: null } });
  }
}

export const partyHooks = {
  onBackToLobby: () => backToLobby(),
  onLeaveParty: () => {
    if (hosting.host) stopHosting();
    if (joining.guest) leave();
    game.endParty();
  },
};
