// Tiny DOM helpers. All text goes in through textContent; nothing from an API ever reaches innerHTML.
import { CONDS } from "../model.js";

const SVG = "http://www.w3.org/2000/svg";
export const $ = (id) => document.getElementById(id);

/** h("span", { class: "x", "aria-label": "y" }, "text", child, ...) */
export function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === null || v === undefined || v === false) continue;
      if (k === "class") el.className = v;
      else if (k === "dataset") Object.assign(el.dataset, v);
      else el.setAttribute(k, v === true ? "" : String(v));
    }
  }
  for (const c of children) append(el, c);
  return el;
}
function append(el, c) {
  if (c === null || c === undefined || c === false) return;
  if (Array.isArray(c)) { c.forEach((x) => append(el, x)); return; }
  el.append(c instanceof Node ? c : document.createTextNode(String(c)));
}

/** Weather icon (or the "pen") from the inline sprite; an empty box when the condition is unknown. */
export function icon(cond) {
  const s = document.createElementNS(SVG, "svg");
  s.setAttribute("aria-hidden", "true");
  if (CONDS.includes(cond) || cond === "pen") {
    const u = document.createElementNS(SVG, "use");
    u.setAttribute("href", `#i-${cond}`);
    s.append(u);
  }
  return s;
}

export function replace(el, ...children) {
  el.replaceChildren();
  for (const c of children) append(el, c);
}
