// The host's half of live chat, with no DOM so it can be tested: clean what a
// guest sent, rate limit each sender, and hand the result to everyone,
// including the sender. Names come from the host's own list, never from the
// message. Chat is never stored: it lives in memory until the game ends.
//
// A game builds one relay per hosted session:
//   const relay = createRelay({
//     nameOf: (id) => "Bob",            // from the host's own player list
//     toOne: (id, message) => ...,      // one guest
//     toAll: (message) => ...,          // every guest
//     show: (message) => ...,           // this device's own screen
//   });
//   relay.fromGuest(id, message.text);  relay.fromHost(hostId, text);
//   relay.ban(linkId, clientKey);       relay.isBanned(linkId, clientKey);

import { cleanChat, makeRateLimit } from "./chat-core.js";

export function createRelay({ nameOf, toOne, toAll, show }) {
  const limit = makeRateLimit();
  const banned = new Set();

  function relay(id, raw) {
    const text = cleanChat(raw);
    if (text === null) return false;
    if (!limit.allow(id)) {
      toOne(id, { type: "chatSlow" });
      return false;
    }
    const message = { type: "chat", from: String(id), name: String(nameOf(id) ?? "").slice(0, 40), text };
    toAll(message);
    show(message);
    return true;
  }

  return {
    // A guest's text, raw: anything but a string is dropped.
    fromGuest: relay,
    // The host's own text goes through the same clean and limit.
    fromHost: relay,
    // Refused for the rest of this session: each key is a peer id or the
    // guest's own stable id.
    ban(...keys) {
      for (const key of keys) if (key) banned.add(String(key));
    },
    isBanned(...keys) {
      return keys.some((key) => key && banned.has(String(key)));
    },
    forget(id) {
      limit.forget(id);
    },
  };
}
