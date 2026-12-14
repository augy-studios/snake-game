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

console.log("\nAll passed.");
