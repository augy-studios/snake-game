// The chat button and panel shared by every multiplayer game. One instance
// per page; the game that is hosting or joined drives it:
//
//   const chat = getChat();
//   chat.configure({ onSend(text), onKick(id), canKick() });
//   chat.setActive(true);                  // only while connected
//   chat.setPeople([{ id, name, self }]);
//   chat.receive({ from, name, text, self });
//   chat.slow();  chat.system("Bob left");  chat.reset();
//
// Everything is drawn with textContent, never innerHTML. Messages live in
// this page's memory only.

import { CHAT_KEEP, CHAT_MAX, QUICK_CHAT, chatEnabled, cleanChat, setChatEnabled } from "./chat-core.js";
import { icon } from "./icons.js";

let instance = null;

export function getChat() {
  instance ??= build();
  return instance;
}

function el(tag, props = {}, ...kids) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") node.className = v;
    else if (k === "text") node.textContent = v;
    else node.setAttribute(k, v);
  }
  for (const kid of kids) if (kid) node.append(kid);
  return node;
}

function build() {
  let config = { onSend: () => {}, onKick: null, canKick: () => false };
  let active = false;
  let open = false;
  let unread = 0;
  let peopleOpen = false;
  let people = [];
  let stuck = true; // the list follows new messages until the player scrolls up
  const muted = new Set();
  const lines = []; // { kind, from, name, text, self }

  const btn = el("button", { class: "chat-btn", type: "button", "aria-label": "Open chat", "aria-expanded": "false", hidden: "" });
  const iconBox = el("span", { class: "chat-icon" });
  iconBox.innerHTML = icon("chat"); // our own static SVG
  const badge = el("span", { class: "chat-badge", hidden: "", "aria-hidden": "true" });
  btn.append(iconBox, badge);

  const closeBtn = el("button", { class: "icon-btn small", type: "button", "aria-label": "Close chat" });
  closeBtn.innerHTML = icon("close");
  const peopleBtn = el("button", { class: "chat-link", type: "button", "aria-expanded": "false", text: "People" });
  const head = el("div", { class: "chat-head" }, el("h2", { class: "chat-title", text: "Chat" }), peopleBtn, closeBtn);

  const peopleList = el("ul", { class: "chat-people", "aria-label": "People in this game", hidden: "" });
  const log = el("div", { class: "chat-log", role: "log", "aria-live": "polite", "aria-label": "Chat messages", tabindex: "0" });
  const note = el("p", { class: "chat-note", role: "status", hidden: "" });

  const chips = el("div", { class: "chat-chips" });
  for (const phrase of QUICK_CHAT) chips.append(el("button", { class: "chat-chip", type: "button", text: phrase }));

  const input = el("input", {
    class: "field chat-input",
    type: "text",
    maxlength: String(CHAT_MAX),
    placeholder: "Say something",
    "aria-label": "Chat message",
    autocomplete: "off",
    enterkeyhint: "send",
  });
  const counter = el("span", { class: "chat-count", "aria-hidden": "true" });
  const send = el("button", { class: "btn btn-primary", type: "submit", text: "Send" });
  const form = el("form", { class: "chat-form" }, input, counter, send);
  const offLink = el("button", { class: "chat-link", type: "button", text: "Turn chat off" });
  const foot = el("div", { class: "chat-foot" }, offLink);

  const panel = el("section", { class: "chat-panel", role: "dialog", "aria-label": "Chat", hidden: "" }, head, peopleList, log, note, chips, form, foot);
  document.body.append(btn, panel);

  function isMuted(id) {
    return id != null && muted.has(String(id));
  }

  function renderBadge() {
    badge.hidden = unread === 0;
    badge.textContent = unread > 9 ? "9+" : String(unread);
    btn.setAttribute("aria-label", unread ? `Open chat, ${unread} unread` : "Open chat");
  }

  function renderLines() {
    log.replaceChildren();
    const shown = lines.filter((l) => l.kind !== "chat" || !isMuted(l.from));
    if (!shown.length) log.append(el("p", { class: "chat-empty", text: "No messages yet." }));
    for (const l of shown) {
      if (l.kind === "system") {
        log.append(el("p", { class: "chat-line system", text: l.text }));
      } else {
        log.append(el("p", { class: `chat-line${l.self ? " own" : ""}` }, el("b", { text: `${l.name}: ` }), document.createTextNode(l.text)));
      }
    }
    if (stuck) log.scrollTop = log.scrollHeight;
  }

  function renderPeople() {
    peopleList.hidden = !(peopleOpen && open);
    peopleBtn.setAttribute("aria-expanded", String(peopleOpen));
    peopleList.replaceChildren();
    if (!peopleOpen) return;
    for (const p of people) {
      const row = el("li", {}, el("span", { class: "pp-name", text: p.self ? `${p.name} (you)` : p.name }));
      if (!p.self) {
        const mute = el("button", { class: "chat-link", type: "button", text: isMuted(p.id) ? "Unmute" : "Mute", "aria-label": `${isMuted(p.id) ? "Unmute" : "Mute"} ${p.name}` });
        mute.addEventListener("click", () => {
          if (isMuted(p.id)) muted.delete(String(p.id));
          else muted.add(String(p.id));
          renderPeople();
          renderLines();
        });
        row.append(mute);
        if (config.canKick?.() && config.onKick) {
          const kick = el("button", { class: "chat-link danger", type: "button", text: "Remove", "aria-label": `Remove ${p.name}` });
          kick.addEventListener("click", () => {
            if (window.confirm(`Remove ${p.name}?`)) config.onKick(p.id);
          });
          row.append(kick);
        }
      }
      peopleList.append(row);
    }
  }

  function render() {
    const on = active && chatEnabled();
    btn.hidden = !on || open;
    panel.hidden = !(on && open);
    document.body.classList.toggle("chat-open", on && open);
    renderBadge();
    renderPeople();
  }

  function setOpen(next) {
    open = next && active && chatEnabled();
    btn.setAttribute("aria-expanded", String(open));
    if (open) {
      unread = 0;
      stuck = true;
      render();
      renderLines();
      input.focus({ preventScroll: true });
    } else {
      const had = !panel.hidden;
      render();
      if (had) btn.focus({ preventScroll: true });
    }
  }

  function showNote(text) {
    note.textContent = text;
    note.hidden = !text;
    clearTimeout(showNote.timer);
    if (text) showNote.timer = setTimeout(() => showNote(""), 3000);
  }

  function push(line) {
    lines.push(line);
    while (lines.length > CHAT_KEEP) lines.shift();
    if (open) renderLines();
  }

  btn.addEventListener("click", () => setOpen(true));
  closeBtn.addEventListener("click", () => setOpen(false));
  peopleBtn.addEventListener("click", () => {
    peopleOpen = !peopleOpen;
    renderPeople();
  });
  offLink.addEventListener("click", () => {
    setChatEnabled(false);
    open = false;
    render();
    window.dispatchEvent(new CustomEvent("uwugames:chat"));
  });
  log.addEventListener("scroll", () => {
    stuck = log.scrollTop + log.clientHeight >= log.scrollHeight - 8;
  });
  chips.addEventListener("click", (e) => {
    const chip = e.target.closest(".chat-chip");
    if (chip) submit(chip.textContent);
  });

  function submit(raw) {
    if (!active || !chatEnabled()) return;
    const text = cleanChat(raw);
    if (text === null) return;
    config.onSend(text);
  }
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    submit(input.value);
    input.value = "";
    counter.textContent = "";
  });
  input.addEventListener("input", () => {
    const n = [...input.value].length;
    counter.textContent = n >= CHAT_MAX - 40 ? `${n}/${CHAT_MAX}` : "";
  });
  // Keys typed here are never the game's: Escape closes the panel, nothing
  // else leaves it.
  panel.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Escape") setOpen(false);
  });
  panel.addEventListener("keyup", (e) => e.stopPropagation());

  return {
    // The game says how to send, how to remove someone, and whether this
    // device may.
    configure(next) {
      config = { ...config, ...next };
    },
    setActive(on) {
      if (active === on) return;
      active = on;
      if (!on) {
        open = false;
        unread = 0;
      }
      render();
    },
    setPeople(list) {
      people = list;
      if (peopleOpen && open) renderPeople();
    },
    receive({ from, name, text, self = false }) {
      if (!chatEnabled()) return;
      if (typeof text !== "string" || !text) return;
      if (!self && isMuted(from)) return;
      push({ kind: "chat", from: String(from), name: String(name || "Player").slice(0, 40), text: text.slice(0, CHAT_MAX * 2), self });
      if (!open && !self) {
        unread += 1;
        renderBadge();
      }
    },
    system(text) {
      if (!chatEnabled()) return;
      push({ kind: "system", text: String(text).slice(0, 80) });
    },
    slow() {
      showNote("Slow down a little.");
    },
    // The session ended: nothing is kept.
    reset() {
      lines.length = 0;
      muted.clear();
      people = [];
      unread = 0;
      open = false;
      active = false;
      config = { onSend: () => {}, onKick: null, canKick: () => false };
      showNote("");
      log.replaceChildren();
      render();
    },
    // The device-wide switch changed (Settings, or "Turn chat off").
    refresh() {
      if (!chatEnabled()) open = false;
      render();
    },
    isActive: () => active,
  };
}

// The Settings switch. Safe to call once at start.
export function initChatSetting() {
  const toggle = document.getElementById("chatToggle");
  if (!toggle) return;
  const render = () => {
    const on = chatEnabled();
    toggle.setAttribute("aria-checked", String(on));
    toggle.querySelector(".switch-state").textContent = on ? "On" : "Off";
  };
  toggle.addEventListener("click", () => {
    setChatEnabled(!chatEnabled());
    render();
    if (instance) instance.refresh();
  });
  window.addEventListener("uwugames:chat", render);
  render();
}
