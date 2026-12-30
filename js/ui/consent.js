// The one question about anonymous diagnostics, and the switch under Plats. See js/diag.js.
import * as diag from "../diag.js";
import { $ } from "./dom.js";

const ASK_AFTER_MS = 6000;

export function createConsent({ mayAsk }) {
  const ask = $("ask"), box = $("diagBox"), sw = $("diagSwitch");
  if (!ask || !box || !sw) return; // an older index.html from the offline cache
  const render = () => {
    const yes = diag.consent() === "yes";
    sw.textContent = yes ? "På" : "Av";
    sw.classList.toggle("on", yes);
    sw.setAttribute("aria-checked", String(yes));
  };
  const answer = (yes) => { diag.setConsent(yes); ask.hidden = true; render(); if (yes) diag.checkLayout("list"); };
  box.hidden = !diag.available();
  if (!diag.available()) return;
  render();
  sw.addEventListener("click", () => answer(diag.consent() !== "yes"));
  $("askYes").addEventListener("click", () => answer(true));
  $("askNo").addEventListener("click", () => answer(false));
  // once there is weather on screen, and not on the very first visit, which already asks for the position
  if (mayAsk && diag.consent() === null) setTimeout(() => { if (diag.consent() === null) ask.hidden = false; }, ASK_AFTER_MS);
}
