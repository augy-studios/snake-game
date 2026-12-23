// Liquid glass: what is glass here. js/glass-page.js bends the real page for
// every bar, button and panel. While Slither's world fills the screen and no
// window is up, js/liquid-glass.js draws its controls over the canvas, which
// reaches every browser with WebGL2. Off on Low graphics.

import { createLiquidGlass } from "./liquid-glass.js";
import { startGlass } from "./glass-page.js";
import { getSettings } from "./settings.js";

const clearer = ["(prefers-reduced-transparency: reduce)", "(forced-colors: active)"].map((q) => matchMedia(q));
const high = () => getSettings().graphics !== "low" && !clearer.some((q) => q.matches);

let glass = null;
let wanted = false;

export function initGlass(world) {
  startGlass({
    lens: [
      ".hud-right .glass-btn", ".tray-tab", ".join-chip", ".boost-btn", ".stage-note", ".tool-dock",
      ".ladders-dock", ".replay-bar", ".overlay .modal", ".modal-backdrop .modal", ".chat-btn",
      ".chat-panel", ".update-notice",
    ],
    shapes: false,
    chosen: {
      get: () => getSettings().graphics,
      on: (fn) => document.addEventListener("uwusnek:settings", fn),
    },
  });
  glass = createLiquidGlass({
    source: () => world,
    layers: [{ host: "body", z: 1, select: ".hud-right .glass-btn, .tray-tab, .join-chip, .boost-btn, .slither-note" }],
    merge: [".tray"],
    maxDpr: 1.5,
    governor: true,
    // Stepping aside takes the root's class with it, which the lens needs.
    onChange: (on) => {
      if (!on && !wanted && high()) document.documentElement.classList.add("liquid-glass");
    },
  });
  glass.setEnabled(false);
}

// Call straight after the world is drawn, or with false when it is not.
export function worldFrame(now, showing) {
  if (!glass) return;
  wanted = showing && high() && !document.querySelector(".overlay:not(.hidden), .modal-backdrop:not(.hidden)");
  glass.setEnabled(wanted);
  if (wanted || glass.active) glass.frame(now);
}
