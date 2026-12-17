#!/usr/bin/env node
// Live chat without a DOM: the shared cleaning and rate limit, and the host's
// relay (clean, limit, broadcast to everyone including the sender, bans).
// Run: node scripts/test-chat.mjs
import assert from "node:assert/strict";
import { CHAT_MAX, cleanChat, makeRateLimit } from "../main-site/js/chat-core.js";
import { createRelay } from "../main-site/js/chat-relay.js";

assert.equal(cleanChat("hello there"), "hello there");
assert.equal(cleanChat(42), null);
assert.equal(cleanChat("   "), null);
assert.equal(cleanChat("  lots   of\nspace  "), "lots of space");
assert.equal([...cleanChat("x".repeat(500))].length, CHAT_MAX);
assert.notEqual(cleanChat("fuuuuck you"), "fuuuuck you");
assert.ok(!/fuck/i.test(cleanChat("F*ck") ?? ""));
assert.equal(cleanChat("classic assessment"), "classic assessment");
assert.ok(cleanChat("see https://x.y/z").includes("[link]"));

const r = makeRateLimit();
assert.deepEqual([0, 1, 2, 3].map((i) => r.allow("a", 1000 + i)), [true, true, true, false]);
assert.equal(r.allow("b", 1000), true);
assert.equal(r.allow("a", 7000), true);

const log = { one: [], all: [], shown: [] };
const names = { 1: "Bob", 2: "Cy", 0: "Host" };
const relay = createRelay({
  nameOf: (id) => names[id],
  toOne: (id, m) => log.one.push([id, m]),
  toAll: (m) => log.all.push(m),
  show: (m) => log.shown.push(m),
});
assert.equal(relay.fromGuest("1", "hi all"), true);
assert.deepEqual(log.all[0], { type: "chat", from: "1", name: "Bob", text: "hi all" });
assert.deepEqual(log.shown[0], log.all[0]);
// A guest cannot choose the name or an id, and a non-string is dropped.
assert.equal(relay.fromGuest("1", { text: "x" }), false);
assert.equal(relay.fromGuest("1", "   "), false);
assert.equal(log.all.length, 1);
// Rate limit: the fourth in the window goes nowhere, and only its sender hears.
relay.fromGuest("2", "a");
relay.fromGuest("2", "b");
relay.fromGuest("2", "c");
assert.equal(relay.fromGuest("2", "d"), false);
assert.deepEqual(log.one.at(-1), ["2", { type: "chatSlow" }]);
assert.equal(log.all.filter((m) => m.from === "2").length, 3);
// The host's own messages take the same path.
assert.equal(relay.fromHost("0", "welcome"), true);
assert.equal(log.all.at(-1).name, "Host");
// Bans cover a link id and a browser id.
relay.ban("link-9", "pid-9");
assert.equal(relay.isBanned("link-9", null), true);
assert.equal(relay.isBanned("other", "pid-9"), true);
assert.equal(relay.isBanned("other", "pid-1"), false);
assert.equal(relay.isBanned(null, undefined), false);

/* the hidden player id */
const fakeStorage = (init = {}) => {
  const m = new Map(Object.entries(init));
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), m };
};
let nth = 0;
const freshPlayerId = () => import(`../main-site/js/player-id.js?t=${nth++}`);
globalThis.localStorage = fakeStorage();
const pidA = await freshPlayerId();
const id1 = pidA.getPlayerId();
const { validPlayerId } = pidA;
assert.equal(validPlayerId(id1), id1);
assert.equal(pidA.getPlayerId(), id1, "stable across calls");
assert.equal(globalThis.localStorage.getItem("uwugames.playerId"), id1);
assert.equal((await freshPlayerId()).getPlayerId(), id1, "stable across a reload");
globalThis.localStorage = fakeStorage({ "uwugames.playerId": "not valid!!" });
const id2 = (await freshPlayerId()).getPlayerId();
assert.ok(validPlayerId(id2) === id2 && id2 !== "not valid!!", "junk is replaced");
assert.equal(globalThis.localStorage.getItem("uwugames.playerId"), id2);
for (const bad of [null, undefined, 12345678, {}, ["abcdefgh"], "abc1234", "a".repeat(65), "abcdefgh!", "abcd efgh", "abcdefg\u00e9h", "<b>abcdefgh"]) {
  assert.equal(validPlayerId(bad), null, String(bad));
}
assert.notEqual(validPlayerId("123e4567-e89b-12d3-a456-426614174000"), null);

/* the host refuses a banned player id, over a fake PeerJS */
class FakeLink {
  constructor(peer, metadata = {}) {
    this.peer = peer;
    this.metadata = metadata;
    this.sent = [];
    this.closed = null;
    this.handlers = {};
  }
  on(ev, fn) {
    this.handlers[ev] = fn;
  }
  send(m) {
    this.sent.push(m);
  }
  close(opts) {
    this.closed = opts ?? {};
  }
}
let fakePeer;
globalThis.window = {
  Peer: class {
    constructor() {
      fakePeer = this;
      this.handlers = {};
    }
    on(ev, fn) {
      this.handlers[ev] = fn;
    }
    destroy() {}
  },
};
const p2p = await import("../main-site/js/p2p.js");
const { Host, PROTOCOL_VERSION, loadBannedPids, saveBannedPids, clearBannedPids, BANNED_PIDS_KEY } = p2p;
const PID = "123e4567-e89b-12d3-a456-426614174000";
const hello = (pid) => ({ type: "hello", v: PROTOCOL_VERSION, pid });
// A guest as the game sees it: the seat id in its connection metadata, the
// hidden player id only in its hello.
const connect = (peer, pid, { sayHello = true } = {}) => {
  const l = new FakeLink(peer, { pid: "tab-" + peer });
  fakePeer.handlers.connection(l);
  l.handlers.open?.();
  if (sayHello) l.handlers.data?.(hello(pid));
  return l;
};
const joined = [];
const messages = [];
const bans = new Set();
const host = new Host({ maxGuests: 7, bannedPids: bans });
await host.start("ABCDEF");
host.addEventListener("join", (e) => joined.push(e.detail.id));
host.addEventListener("message", (e) => messages.push(e.detail));
connect("g-1", PID);
assert.equal(joined.length, 1);
assert.equal(host.banPlayer("g-1"), true);
host.dismiss("g-1", { type: "kicked" });
assert.ok(bans.has(PID));
// A reload: a new peer id, the same hidden id. Refused before it takes a seat.
const again = connect("g-2", PID);
assert.equal(joined.length, 1, "no join event for a banned pid");
assert.equal(host.links.size, 0);
assert.deepEqual(again.sent, [{ type: "kicked" }]);
assert.deepEqual(again.closed, { flush: true });
assert.equal(messages.length, 1, "only the first guest's hello got through");
// Nothing happens for a link until its hello: no join, no seat, and a banned
// id on a new peer id and new seat id displaces nobody.
const quiet = connect("g-3", PID, { sayHello: false });
assert.equal(joined.length, 1);
assert.equal(host.links.size, 0);
assert.equal(host.pending.size, 1);
quiet.handlers.data?.({ type: "input", dir: 1 });
assert.equal(host.links.size, 0, "only a hello releases a held link");
quiet.handlers.data?.(hello(PID));
assert.deepEqual(quiet.sent, [{ type: "kicked" }]);
assert.equal(host.pending.size, 0);
assert.equal(joined.length, 1);
assert.equal(messages.length, 1);
// Someone else gets in, at the hello.
connect("g-4", "aaaaaaaa-bbbb-cccc");
assert.equal(joined.length, 2);
assert.equal(messages.length, 2);
// The hidden id is never in the connect metadata.
const src = (await import("node:fs")).readFileSync(new URL("../main-site/js/p2p.js", import.meta.url), "utf8");
assert.ok(!/hid\b/.test(src), "no hid in p2p.js");
assert.match(src, /peer\.connect\(PEER_PREFIX \+ code, \{ reliable: true, metadata \}\)/);
// A link that sends no hello is dropped after 10 s.
{
  const realSet = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  const timers = [];
  globalThis.setTimeout = (fn, ms) => (timers.push({ fn, ms }), timers.length);
  globalThis.clearTimeout = (id) => {
    if (timers[id - 1]) timers[id - 1].fn = null;
  };
  const hostT = new Host({ maxGuests: 7, bannedPids: new Set() });
  await hostT.start("ABCDEF");
  const mute = new FakeLink("g-mute", { pid: "tab-mute" });
  fakePeer.handlers.connection(mute);
  mute.handlers.open?.();
  const t = timers.find((x) => x.ms === p2p.HELLO_WAIT_MS && x.fn);
  assert.ok(t, "a 10 s timer is set for a held link");
  assert.equal(p2p.HELLO_WAIT_MS, 10000);
  t.fn();
  assert.ok(mute.closed, "the silent link is closed");
  assert.equal(hostT.pending.size, 0);
  // Stopping the host closes held links.
  const held = new FakeLink("g-held", { pid: "tab-held" });
  fakePeer.handlers.connection(held);
  hostT.close();
  assert.ok(held.closed);
  assert.equal(hostT.pending.size, 0);
  globalThis.setTimeout = realSet;
  globalThis.clearTimeout = realClear;
}
// A full game: a third device never displaces the seated guest, and the same
// seat key on a new link (a reload) replaces its old one.
{
  const solo = new Host({ maxGuests: 1, bannedPids: new Set() });
  await solo.start("ABCDEF");
  const seatedLeft = [];
  solo.addEventListener("leave", (e) => seatedLeft.push(e.detail.id));
  const asLink = (peer, seat, pid) => {
    const l = new FakeLink(peer, { pid: seat });
    fakePeer.handlers.connection(l);
    l.handlers.open?.();
    l.handlers.data?.(hello(pid));
    return l;
  };
  const seated = asLink("s-1", "seat-one", "aaaaaaaa-1111-2222");
  assert.equal(solo.links.size, 1);
  const third = asLink("s-2", "seat-two", "bbbbbbbb-3333-4444");
  assert.deepEqual(third.sent, [{ type: "full" }]);
  assert.deepEqual(third.closed, { flush: true });
  assert.ok(solo.links.has("s-1") && !seated.closed, "the seated guest is not disturbed");
  const noKey = new FakeLink("s-3", {});
  fakePeer.handlers.connection(noKey);
  noKey.handlers.open?.();
  noKey.handlers.data?.(hello("cccccccc-5555-6666"));
  assert.deepEqual(noKey.sent, [{ type: "full" }], "no seat key counts as another player");
  const back = asLink("s-4", "seat-one", "aaaaaaaa-1111-2222");
  assert.ok(solo.links.has("s-4") && !solo.links.has("s-1"), "the same guest on a new link takes its seat back");
  assert.ok(seated.closed && !back.closed);
}
// Bans survive a host reload on the same code.
const tab = fakeStorage();
saveBannedPids(bans, tab);
assert.deepEqual(JSON.parse(tab.getItem(BANNED_PIDS_KEY)), [PID]);
const restored = new Set();
loadBannedPids(restored, tab);
const host2 = new Host({ maxGuests: 7, bannedPids: restored });
await host2.start("ABCDEF");
const after = connect("g-5", PID);
assert.deepEqual(after.sent, [{ type: "kicked" }]);
tab.setItem(BANNED_PIDS_KEY, "{junk");
const junked = new Set();
loadBannedPids(junked, tab);
assert.equal(junked.size, 0);
clearBannedPids(restored, tab);
assert.equal(restored.size, 0);
assert.equal(tab.getItem(BANNED_PIDS_KEY), null);
const many = new Set();
const host3 = new Host({ maxGuests: 7, bannedPids: many });
await host3.start("ABCDEF");
for (let i = 0; i < 60; i++) {
  connect(`m-${i}`, `pid-number-${String(i).padStart(3, "0")}`);
  host3.banPlayer(`m-${i}`);
}
assert.equal(many.size, 50, "bans are capped at 50");

console.log("\nAll passed.");
