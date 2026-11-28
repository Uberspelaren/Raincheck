// Date ribbon docked at the bottom: only dates (day ticks, Monday numbers, months, today, holiday dots).
// The canvas is as wide as the viewport and sticky inside a wide track, and is redrawn for the visible
// window on each frame, so the ribbon can span decades without a giant canvas.
// Programmatic moves set scrollLeft directly (no smooth scroll); scrubbing renders once per frame.
import { dt, landmarks, MON } from "../model.js";

export const PX = 7;

export function createRibbon({ rib, track, canvas, range, onScrub }) {
  let prog = false, progTimer = 0, raf = 0, scrubPending = false, vw = 0;
  const g = canvas.getContext("2d");

  function layout() {
    const { start, end } = range();
    vw = rib.clientWidth;
    track.style.width = (end - start + 1) * PX + vw + "px";
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.max(1, Math.round(vw * dpr));
    canvas.height = 52 * dpr;
    canvas.style.width = vw + "px";
    canvas.style.height = "52px";
    draw();
  }

  function draw() {
    if (!g) return;
    const { start, end, today } = range();
    const dpr = canvas.width / Math.max(1, vw);
    const cs = getComputedStyle(document.documentElement), c = (k) => cs.getPropertyValue(k).trim();
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, vw, 52);
    const sl = rib.scrollLeft, off = vw / 2;
    const x = (n) => off + (n - start) * PX - sl;
    const n0 = Math.max(start, start + Math.floor((sl - off) / PX) - 45);
    const n1 = Math.min(end, start + Math.ceil((sl + vw - off) / PX) + 1);
    const muted = c("--muted"), ink = c("--ink");
    g.textAlign = "center";
    for (let n = n0; n <= n1; n++) {
      const X = x(n), d = dt(n), dom = d.getUTCDate(), wd = d.getUTCDay(), future = n > today;
      g.fillStyle = muted; g.globalAlpha = future ? 0.5 : 1;
      const tall = wd === 1;
      g.fillRect(X + PX / 2 - 0.5, tall ? 26 : 30, 1, tall ? 10 : 6);
      if (tall) {
        g.font = "500 10px 'IBM Plex Mono', monospace"; g.fillStyle = ink; g.globalAlpha = future ? 0.55 : 0.85;
        g.fillText(String(dom), X + PX / 2, 22);
      }
      if (dom === 1) {
        g.globalAlpha = 1; g.fillStyle = ink; g.font = "600 11px 'Familjen Grotesk', sans-serif"; g.textAlign = "left";
        g.fillText(d.getUTCMonth() === 0 ? `jan ${d.getUTCFullYear()}` : MON[d.getUTCMonth()], X + 2, 48);
        g.textAlign = "center"; g.fillStyle = muted; g.fillRect(X, 38, 1, 12);
      }
      g.globalAlpha = 1;
    }
    for (const l of landmarks(n0, n1)) {
      g.fillStyle = l.kind === "jul" ? c("--past") : muted;
      g.beginPath(); g.arc(x(l.n) + PX / 2, 8, l.kind === "jul" ? 3.5 : 2.5, 0, 7); g.fill();
    }
    if (today >= n0 && today <= n1) {
      const xt = x(today) + PX / 2;
      g.fillStyle = c("--accent"); g.fillRect(xt - 1, 26, 2, 14);
      // beside the marker, clear of the needle at the centre
      g.font = "600 9px 'IBM Plex Mono', monospace"; g.textAlign = "left"; g.fillText("IDAG", xt + 5, 12); g.textAlign = "center";
    }
  }

  function frame() {
    raf = 0;
    draw();
    if (scrubPending) {
      scrubPending = false;
      const { start } = range();
      onScrub(start + Math.round(rib.scrollLeft / PX));
    }
  }
  const schedule = () => { if (!raf) raf = requestAnimationFrame(frame); };

  /** Put day n under the needle, instantly. */
  function syncTo(n, force = false) {
    const { start } = range();
    const target = (n - start) * PX;
    if (!force && Math.abs(rib.scrollLeft - target) < PX / 2) return;
    prog = target;
    rib.scrollLeft = target;
    clearTimeout(progTimer);
    progTimer = setTimeout(() => { prog = false; }, 100);
    schedule();
  }

  rib.addEventListener("scroll", () => {
    if (prog !== false && Math.abs(rib.scrollLeft - prog) < 2) { schedule(); return; }
    prog = false;
    scrubPending = true;
    schedule();
  }, { passive: true });

  // mouse drag (touch scrolls natively)
  let rdx = null, rsl = 0;
  rib.addEventListener("pointerdown", (e) => { if (e.pointerType !== "mouse") return; rdx = e.clientX; rsl = rib.scrollLeft; rib.setPointerCapture(e.pointerId); });
  rib.addEventListener("pointermove", (e) => { if (rdx === null) return; rib.scrollLeft = rsl - (e.clientX - rdx) * 1.5; });
  const up = () => { rdx = null; };
  rib.addEventListener("pointerup", up);
  rib.addEventListener("pointercancel", up);

  return { layout, draw, syncTo };
}
