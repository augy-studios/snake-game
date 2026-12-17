#!/usr/bin/env node
// Checks /api/match's input validation with a stub database.
// Run: node scripts/test-match.mjs
import assert from "node:assert/strict";

process.env.SUPABASE_URL = "http://stub.invalid";
process.env.SUPABASE_SERVICE_KEY = "stub";
const calls = [];
globalThis.fetch = async (url, init) => {
  const name = String(url).split("/rpc/")[1];
  calls.push({ name, body: JSON.parse(init.body) });
  return new Response(JSON.stringify(name === "uwusnek_match_skill" ? 0.75 : { status: "waiting" }), { status: 200 });
};
const handler = (await import("../main-site/api/match.js")).default;

async function post(body) {
  let status = 0, json = null;
  const res = { setHeader() {}, headersSent: false, status(s) { status = s; return this; }, json(j) { json = j; this.headersSent = true; } };
  await handler({ method: "POST", body }, res);
  return { status, json };
}
const key = "abcdefghijklmnopqrstu";
const ok = { client_key: key, size: 3, code: "abc123", name: " Ann <b> ", settings: { mode: "Together", "bad key": 1, n: 2, o: {} } };

let r = await post({ ...ok });
assert.equal(r.status, 200);
const poll = calls.find((c) => c.name === "uwugames_match_poll").body;
assert.equal(poll.p_app, "snake");
assert.equal(poll.p_size, 3);
assert.equal(poll.p_code, "ABC123");
assert.equal(poll.p_skill, 0.75);
assert.equal(poll.p_name, "Ann b");
assert.deepEqual(poll.p_settings, { mode: "Together", n: 2 });

assert.equal((await post({ ...ok, size: 1 })).json.error, "bad_size");
assert.equal((await post({ ...ok, size: 5 })).json.error, "bad_size");
assert.equal((await post({ ...ok, code: "x" })).json.error, "bad_code");
assert.equal((await post({ ...ok, ticket: "nope" })).json.error, "bad_ticket");
assert.equal((await post({ ...ok, client_key: "short" })).json.error, "bad_client_key");
assert.equal((await post({ ...ok, action: "zap" })).json.error, "bad_action");

// A failing skill function leaves the player unrated.
calls.length = 0;
const real = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (String(url).includes("match_skill")) return new Response("{}", { status: 404 });
  return real(url, init);
};
await post({ ...ok });
assert.equal(calls.find((c) => c.name === "uwugames_match_poll").body.p_skill, null);

// Reopening a match after a reload: remembered per tab, 15 minutes, validated.
const { RESUME_KEY, RESUME_MAX_AGE_MS, clearOnlineMatch, loadOnlineMatch, saveOnlineMatch } = await import("../main-site/js/matchmaking.js");
const mem = () => {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
};
const store = mem();
assert.equal(loadOnlineMatch(store, 1000), null);
const match = { role: "host", code: "ABC234", size: 3, players: [{ name: "A", host: true }], settings: { mode: "Together" }, mode: "versus" };
saveOnlineMatch(store, match, 1000);
const back = loadOnlineMatch(store, 1000 + 60000);
assert.equal(back.role, "host");
assert.equal(back.code, "ABC234");
assert.equal(back.size, 3);
assert.equal(back.mode, "versus");
// Older than 15 minutes: gone, and removed.
assert.equal(loadOnlineMatch(store, 1000 + RESUME_MAX_AGE_MS), null);
assert.equal(store.getItem(RESUME_KEY), null);
// Rubbish is rejected and removed.
for (const bad of ["not json", JSON.stringify({ role: "x", code: "ABC234", size: 2, at: 1 }), JSON.stringify({ role: "guest", code: "nope", size: 2, at: 1 }), JSON.stringify({ role: "guest", code: "ABC234", size: 99, at: 1 })]) {
  store.setItem(RESUME_KEY, bad);
  assert.equal(loadOnlineMatch(store, 2), null);
  assert.equal(store.getItem(RESUME_KEY), null);
}
saveOnlineMatch(store, { ...match, role: "guest" }, 5);
assert.equal(loadOnlineMatch(store, 6).role, "guest");
clearOnlineMatch(store);
assert.equal(loadOnlineMatch(store, 6), null);
// An ordinary party and a ladders lobby keep their marks.
saveOnlineMatch(store, { ...match, party: true }, 5);
assert.equal(loadOnlineMatch(store, 6).party, true);
saveOnlineMatch(store, { ...match, party: true, edition: "ladders" }, 5);
assert.equal(loadOnlineMatch(store, 6).edition, "ladders");
saveOnlineMatch(store, match, 5);
assert.equal(loadOnlineMatch(store, 6).party, false);
assert.equal(loadOnlineMatch(store, 6).edition, "");
clearOnlineMatch(store);
// Blocked storage never throws.
const blocked = { getItem() { throw new Error("x"); }, setItem() { throw new Error("x"); }, removeItem() { throw new Error("x"); } };
saveOnlineMatch(blocked, match);
assert.equal(loadOnlineMatch(blocked), null);
clearOnlineMatch(blocked);
console.log("\nAll passed.");
