// Host and guest pairing over PeerJS. The reference module from
// docs/STUN-p2p-spec.md, with the Cloudflare TURN fallback from
// docs/CFTURN-p2p-spec.md; read both before changing anything here.
//
// A guest tries STUN only first. When that reports `unreachable`, it fetches
// short-lived relay credentials from /api/turn and tries once more with them
// in its ICE list. The host stays STUN only: a relay address is public, so it
// can reach one with STUN alone. No TURN URL or credential is ever in this
// file; they arrive at runtime.
//
// Additions for party games: seats are keyed by the stable `pid` a guest
// passes in its metadata, so the same player on a new link replaces their old
// one, and the host can send a last message before closing a link
// (`dismiss`).

import { getPlayerId, validPlayerId } from "./player-id.js";

const PEERJS_URL = "https://cdnjs.cloudflare.com/ajax/libs/peerjs/1.5.4/peerjs.min.js";
const PEER_PREFIX = "uwusnek-";
const CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXYZ23456789";
export const CODE_LENGTH = 6;
export const PROTOCOL_VERSION = 3;
export const BANNED_PIDS_KEY = "uwusnek.bannedPids";
export const BANNED_PIDS_MAX = 50;
const CONNECT_TIMEOUT_MS = 15000;
// How long a host holds a new link for its hello before dropping it.
export const HELLO_WAIT_MS = 10000;

// Every new Peer passes its ICE list itself: PeerJS's default config
// includes PeerJS's own public TURN relay.
const STUN_SERVERS = [
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun.cloudflare.com:3478" },
];
const TURN_ENDPOINT = "/api/turn";
const TURN_FETCH_TIMEOUT_MS = 5000;
export const RELAY_TIMEOUT_MS = 20000; // allocation adds a little time
// The code that last needed the relay, for this tab only.
const RELAY_KEY = "uwusnek.relayCode";

function peerOptions(iceServers = STUN_SERVERS) {
  return { debug: 0, config: { iceServers } };
}

const BROKER_ERRORS = new Set([
  "network", "server-error", "socket-error", "socket-closed", "disconnected",
]);

/* ---- codes ---- */

export function generateCode() {
  // Bytes at or above this would make some characters likelier than others.
  const limit = 256 - (256 % CODE_ALPHABET.length);
  let code = "";
  while (code.length < CODE_LENGTH) {
    const [byte] = crypto.getRandomValues(new Uint8Array(1));
    if (byte < limit) code += CODE_ALPHABET[byte % CODE_ALPHABET.length];
  }
  return code;
}

export function normaliseCode(input) {
  return String(input || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, CODE_LENGTH);
}

export function isValidCode(input) {
  const code = normaliseCode(input);
  return code.length === CODE_LENGTH && [...code].every((c) => CODE_ALPHABET.includes(c));
}

/* ---- library ---- */

let peerLibrary = null;

function loadPeerJs() {
  if (peerLibrary) return Promise.resolve(peerLibrary);
  if (window.Peer) return Promise.resolve((peerLibrary = window.Peer));

  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = PEERJS_URL;
    script.async = true;
    script.onload = () =>
      window.Peer ? resolve((peerLibrary = window.Peer)) : reject(new Error("PeerJS did not define Peer"));
    script.onerror = () => {
      script.remove();
      reject(new Error("Could not load PeerJS"));
    };
    document.head.appendChild(script);
  });
}

export function describePeerError(error) {
  switch (error?.type) {
    case "peer-unavailable":
      return "Nobody is hosting with that code. Check it and try again.";
    case "unavailable-id":
      return "That code is already in use. Generate a new one.";
    case "network":
    case "server-error":
    case "socket-error":
    case "socket-closed":
      return "Cannot reach the pairing service. Playing alone still works.";
    case "browser-incompatible":
      return "This browser cannot make peer-to-peer connections.";
    default:
      return "The connection failed.";
  }
}

/* ---- relay ---- */

// In memory only: credentials are a spending token, never put in storage.
let relayCache = null; // { iceServers, expiresAt }

function hasTurn(iceServers) {
  return iceServers.some((s) => s && [].concat(s.urls).some((u) => /^turns?:/.test(u)));
}

// STUN + TURN list, or null if the relay is unavailable for any reason: a
// 403, 429, 503, timeout or bad answer all mean "stay STUN only".
export async function getRelayIceServers() {
  if (relayCache && Date.now() < relayCache.expiresAt) return relayCache.iceServers;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TURN_FETCH_TIMEOUT_MS);
  try {
    const r = await fetch(TURN_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
      signal: controller.signal,
    });
    if (!r.ok) return null;
    const { iceServers, ttl } = await r.json();
    if (!Array.isArray(iceServers) || !hasTurn(iceServers)) return null;

    // Keep the STUN entries so a direct pair can still win.
    const list = [...STUN_SERVERS, ...iceServers];
    // Reuse until ten minutes before expiry.
    relayCache = { iceServers: list, expiresAt: Date.now() + Math.max(0, (Number(ttl) || 0) - 600) * 1000 };
    return list;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Whether this code needed the relay last time, so a reconnect can skip the
// direct attempt instead of spending fifteen seconds failing it again.
export function relayRemembered(code) {
  try {
    return sessionStorage.getItem(RELAY_KEY) === code;
  } catch {
    return false;
  }
}

export function rememberRelay(code, relayed) {
  try {
    if (relayed) sessionStorage.setItem(RELAY_KEY, code);
    else if (sessionStorage.getItem(RELAY_KEY) === code) sessionStorage.removeItem(RELAY_KEY);
  } catch {
    // Storage blocked: reconnects just try direct first.
  }
}

export function forgetRelay() {
  try {
    sessionStorage.removeItem(RELAY_KEY);
  } catch {
    // As above.
  }
}

// Options for Guest.connect on a reconnect: through the relay when the first
// join needed it, otherwise STUN only as before.
export async function rejoinOptions(code) {
  if (!relayRemembered(code)) return {};
  const iceServers = await getRelayIceServers();
  return iceServers ? { iceServers, timeoutMs: RELAY_TIMEOUT_MS } : {};
}

// Whether a link's selected candidate pair goes through a relay, on either
// side. The host sees a relayed guest as a `relay` remote candidate.
export async function isRelayed(link) {
  const pc = link?.peerConnection;
  if (!pc) return false;
  const stats = await pc.getStats();

  let pair = null;
  stats.forEach((s) => {
    if (s.type === "transport" && s.selectedCandidatePairId) pair = stats.get(s.selectedCandidatePairId);
  });
  if (!pair) {
    stats.forEach((s) => {
      if (s.type === "candidate-pair" && s.nominated && s.state === "succeeded") pair = s;
    });
  }
  if (!pair) return false;

  const local = stats.get(pair.localCandidateId);
  const remote = stats.get(pair.remoteCandidateId);
  return local?.candidateType === "relay" || remote?.candidateType === "relay";
}

/* ---- shared ---- */

class Connection extends EventTarget {
  constructor() {
    super();
    this.peer = null;
    this.status = "idle";
  }

  setStatus(status, detail = {}) {
    this.status = status;
    this.dispatchEvent(new CustomEvent("status", { detail: { status, ...detail } }));
  }

  // A message from a link, before anyone sees it. The host refuses banned
  // players here; everything else is let through.
  accept() {
    return true;
  }

  deliver(link, message) {
    if (!message || typeof message !== "object" || typeof message.type !== "string") return;
    if (!this.accept(link, message)) return;
    this.dispatchEvent(new CustomEvent("message", { detail: { message, from: link.peer } }));
  }

  // `alreadyOpen`: the host admits a link only after its hello, so it is open.
  bindLink(link, alreadyOpen = false) {
    // A link that closes without ever opening never reached the other device.
    let everOpened = false;
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      this.onLinkClosed(link, everOpened);
    };

    if (alreadyOpen) {
      everOpened = true;
      this.onLinkOpen(link);
    } else {
      link.on("open", () => {
        everOpened = true;
        this.onLinkOpen(link);
      });
    }
    link.on("data", (message) => this.deliver(link, message));
    link.on("close", finish);
    link.on("error", finish);
  }

  // The broker socket can drop while channels stay up. Re-register under the
  // same id, backing off while it keeps failing.
  watchBroker() {
    const peer = this.peer;
    let delay = 1000;
    peer.on("open", () => { delay = 1000; });
    peer.on("disconnected", () => {
      setTimeout(() => {
        if (this.peer === peer && !peer.destroyed && peer.disconnected) peer.reconnect();
      }, delay);
      delay = Math.min(delay * 2, 30000);
    });
  }

  destroyPeer() {
    // Cleared first, so the disconnect that destroy() causes is not retried.
    const peer = this.peer;
    this.peer = null;
    peer?.destroy();
  }
}

/* ---- host ---- */

export class Host extends Connection {
  constructor({ maxGuests = 1, bannedPids = new Set() } = {}) {
    super();
    this.maxGuests = maxGuests;
    this.links = new Map(); // guest peer id -> open link
    this.bannedPids = bannedPids; // hidden player ids the host removed (js/player-id.js)
    this.pids = new Map(); // guest peer id -> its player id. Never sent anywhere.
    this.pending = new Map(); // guest peer id -> { link, timer }: no hello yet
  }

  async start(code) {
    const Peer = await loadPeerJs();
    this.code = code;
    this.setStatus("connecting");

    this.peer = new Peer(PEER_PREFIX + code, peerOptions());
    this.watchBroker();

    this.peer.on("open", () => this.refreshStatus());
    this.peer.on("connection", (link) => this.hold(link));
    this.peer.on("error", (error) => {
      if (error?.type === "unavailable-id") {
        this.setStatus("error", { message: describePeerError(error), taken: true });
        return;
      }
      // Guests already attached do not need the broker.
      if (this.links.size > 0 && BROKER_ERRORS.has(error?.type)) return;
      this.setStatus("error", { message: describePeerError(error) });
    });
  }

  // A new link takes no seat, shows in no list and displaces nobody until its
  // hello says who it is (the hidden player id travels only there). Without
  // one inside HELLO_WAIT_MS it is dropped.
  hold(link) {
    this.pending.get(link.peer)?.link.close();
    const entry = {
      link,
      timer: setTimeout(() => {
        this.release(link, entry);
        try {
          link.close();
        } catch {
          // Already closing.
        }
      }, HELLO_WAIT_MS),
    };
    this.pending.set(link.peer, entry);
    link.on("data", (message) => {
      if (this.pending.get(link.peer) !== entry) return;
      if (!message || typeof message !== "object" || message.type !== "hello") return;
      this.release(link, entry);
      this.admit(link, message);
    });
    const gone = () => this.release(link, entry);
    link.on("close", gone);
    link.on("error", gone);
  }

  release(link, entry) {
    clearTimeout(entry.timer);
    if (this.pending.get(link.peer) === entry) this.pending.delete(link.peer);
  }

  // The hello is in. A removed player on a new link (a reload gives a new peer
  // id) is refused before it can take a seat, or push anyone else out.
  admit(link, hello) {
    const hidden = validPlayerId(hello.pid);
    if (hidden && this.bannedPids.has(hidden)) {
      try {
        link.send({ type: "kicked" });
      } catch {
        // Already closing.
      }
      link.close({ flush: true });
      return;
    }
    if (hidden) this.pids.set(link.peer, hidden);
    // The same player on a new link, after a reload or a dropped channel:
    // the old link is stale, and holding it would cost them their seat.
    const seat = link.metadata?.pid;
    if (seat) {
      for (const old of [...this.links.values()]) if (old.metadata?.pid === seat) this.drop(old);
    }
    // Only the same seat key (above) replaces a link. Anyone else over the cap,
    // with or without a key, is told the game is full and disturbs nobody.
    if (this.links.size >= this.maxGuests) {
      link.send({ type: "full" });
      link.close({ flush: true });
      return;
    }
    this.bindLink(link, true);
    this.deliver(link, hello);
  }

  onLinkOpen(link) {
    this.links.set(link.peer, link);
    this.dispatchEvent(new CustomEvent("join", { detail: { id: link.peer, metadata: link.metadata } }));
    this.refreshStatus();
  }

  onLinkClosed(link) {
    // Links this end dropped, and links that never opened, are not in the map.
    if (this.links.get(link.peer) !== link) return;
    this.links.delete(link.peer);
    this.dispatchEvent(new CustomEvent("leave", { detail: { id: link.peer } }));
    this.refreshStatus();
  }

  // A guest that dropped and one that never came look the same from here.
  refreshStatus() {
    if (this.peer) this.setStatus(this.links.size > 0 ? "connected" : "waiting");
  }

  // A later hello from an admitted link that carries a banned player id is
  // refused the same way (the first hello is checked in admit()).
  accept(link, message) {
    if (message.type !== "hello") return true;
    const pid = validPlayerId(message.pid);
    if (pid) this.pids.set(link.peer, pid);
    if (!pid || !this.bannedPids.has(pid)) return true;
    this.links.delete(link.peer);
    this.pids.delete(link.peer);
    try {
      link.send({ type: "kicked" });
    } catch {
      // Already closing.
    }
    link.close({ flush: true });
    this.refreshStatus();
    return false;
  }

  // Call before dismissing a removed guest: its player id is refused for as
  // long as this set lives.
  banPlayer(id) {
    const pid = this.pids.get(id);
    if (pid && this.bannedPids.size < BANNED_PIDS_MAX) this.bannedPids.add(pid);
    return Boolean(pid);
  }

  // Removed before closing: close() emits "close" synchronously.
  drop(link) {
    this.links.delete(link.peer);
    link.close();
  }

  dropId(id) {
    const link = this.links.get(id);
    if (link) this.drop(link);
    this.refreshStatus();
  }

  // One last message, then a close queued behind it. No "leave" event: the
  // caller already knows why the guest is going.
  dismiss(id, message) {
    const link = this.links.get(id);
    if (!link) return;
    this.links.delete(id);
    try {
      link.send(message);
    } catch {
      // Already closing; nothing more to tell it.
    }
    link.close({ flush: true });
    this.refreshStatus();
  }

  // To one guest when `to` is given, otherwise to all of them.
  send(message, to) {
    for (const [id, link] of this.links) {
      if (to && id !== to) continue;
      try {
        link.send(message);
      } catch {
        // Closed between the check and the send; its close handler reports it.
      }
    }
  }

  close() {
    for (const { link, timer } of [...this.pending.values()]) {
      clearTimeout(timer);
      link.close();
    }
    this.pending.clear();
    for (const link of [...this.links.values()]) this.drop(link);
    this.destroyPeer();
    this.setStatus("idle");
  }
}

/* ---- guest ---- */

export class Guest extends Connection {
  constructor() {
    super();
    this.link = null;
    this.timer = null;
  }

  // `iceServers` left out means STUN only; the relay attempt passes
  // getRelayIceServers()'s list and RELAY_TIMEOUT_MS.
  async connect(code, metadata, { iceServers, timeoutMs = CONNECT_TIMEOUT_MS } = {}) {
    const Peer = await loadPeerJs();
    this.setStatus("connecting");

    this.peer = new Peer(peerOptions(iceServers));
    this.watchBroker();

    // Nothing errors when ICE cannot find a path; it just keeps trying.
    this.timer = setTimeout(() => {
      if (this.status !== "connecting") return;
      this.hangUp();
      this.setStatus("unreachable");
    }, timeoutMs);

    // once, not on: a broker reconnect fires "open" again.
    this.peer.once("open", () => {
      this.link = this.peer.connect(PEER_PREFIX + code, { reliable: true, metadata });
      this.bindLink(this.link);
    });
    this.peer.on("error", (error) => {
      if (this.status === "connected" && BROKER_ERRORS.has(error?.type)) return;
      this.hangUp();
      this.setStatus("error", { message: describePeerError(error), type: error?.type });
    });
  }

  onLinkOpen(link) {
    if (link !== this.link) return;
    clearTimeout(this.timer);
    this.setStatus("connected");
    this.send({ type: "hello", v: PROTOCOL_VERSION, pid: getPlayerId() });
  }

  onLinkClosed(link, everOpened) {
    if (link !== this.link) return;
    this.link = null;
    this.setStatus(everOpened ? "dropped" : "unreachable");
  }

  send(message) {
    if (!this.link?.open) return;
    try {
      this.link.send(message);
    } catch {
      // As on the host.
    }
  }

  // Leaving on purpose: `bye` first, and a flushed close so it arrives.
  leave() {
    this.send({ type: "bye" });
    clearTimeout(this.timer);
    const link = this.link;
    const peer = this.peer;
    this.link = null;
    this.peer = null;
    link?.close({ flush: true });
    setTimeout(() => peer?.destroy(), 1000);
    this.setStatus("idle");
  }

  hangUp() {
    clearTimeout(this.timer);
    const link = this.link;
    this.link = null;
    link?.close();
    this.destroyPeer();
  }

  close() {
    this.hangUp();
    this.setStatus("idle");
  }
}

/* ---- banned player ids, kept for this tab ---- */

function tabStorage() {
  try {
    return sessionStorage;
  } catch {
    return null;
  }
}

// So a host that reloads and hosts the same code again still refuses them.
export function loadBannedPids(set, storage = tabStorage()) {
  try {
    const list = JSON.parse(storage?.getItem(BANNED_PIDS_KEY) ?? "[]");
    if (Array.isArray(list)) for (const id of list.slice(0, BANNED_PIDS_MAX)) if (validPlayerId(id)) set.add(id);
  } catch {
    // Unreadable: no bans restored.
  }
}

export function saveBannedPids(set, storage = tabStorage()) {
  try {
    storage?.setItem(BANNED_PIDS_KEY, JSON.stringify([...set].slice(-BANNED_PIDS_MAX)));
  } catch {
    // Storage refused: the bans last until the page does.
  }
}

export function clearBannedPids(set, storage = tabStorage()) {
  set.clear();
  try {
    storage?.removeItem(BANNED_PIDS_KEY);
  } catch {
    // Nothing to clear.
  }
}
