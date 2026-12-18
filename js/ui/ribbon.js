// Date ribbon docked at the bottom, the coarse adjustment: only dates (week ticks, months, years, today, holiday dots).
// The canvas is as wide as the viewport and sticky inside a wide track, and is redrawn for the visible
// window on each frame, so the ribbon can span decades without a giant canvas.
// Programmatic moves set scrollLeft directly (no smooth scroll); scrubbing renders once per frame.
import { dn, dt, landmarks, MON } from "../model.js";

/** Coarse adjustment: about 3 px per day, a month ≈ 90 px. */
export const PX = 3;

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
    g.textAlign = "left";
    for (let n = n0; n <= n1; n++) {
      const d = dt(n), dom = d.getUTCDate(), wd = d.getUTCDay(), m = d.getUTCMonth();
      const X = Math.round(x(n)) + 0.5;
      g.globalAlpha = n > today ? 0.5 : 1;
      if (dom === 1 && m === 0) {
        // year marker
        g.fillStyle = ink; g.fillRect(X - 0.5, 14, 1.5, 30);
        g.font = "700 11px 'IBM Plex Mono', monospace"; g.fillText(String(d.getUTCFullYear()), X + 3, 23);
        g.font = "600 11px 'Familjen Grotesk', sans-serif"; g.fillText("jan", X + 3, 49);
      } else if (dom === 1) {
        g.fillStyle = muted; g.fillRect(X - 0.5, 28, 1, 14);
        g.fillStyle = ink; g.font = "600 11px 'Familjen Grotesk', sans-serif"; g.fillText(MON[m], X + 3, 49);
      } else if (wd === 1) {
        g.fillStyle = muted; g.fillRect(X - 0.5, 33, 1, 5); // a tick per week
      }
    }
    g.globalAlpha = 1;
    g.textAlign = "center";
    for (const l of landmarks(n0, n1)) {
      g.fillStyle = l.kind === "jul" ? c("--past") : muted;
      g.beginPath(); g.arc(x(l.n) + PX / 2, 8, l.kind === "jul" ? 3 : 2, 0, 7); g.fill();
    }
    if (today >= n0 && today <= n1) {
      const xt = x(today) + PX / 2;
      g.fillStyle = c("--accent"); g.fillRect(xt - 1, 24, 2, 18);
      // Beside the marker, below the holiday dots (y 8), and on whichever side keeps it clear of the
      // needle at the centre: a few days ahead of today the needle used to cut through the label.
      g.font = "600 9px 'IBM Plex Mono', monospace";
      const w = g.measureText("IDAG").width, gap = 5, pad = 4;
      const right = !(xt + gap < off + pad && xt + gap + w > off - pad);
      const lx = right ? xt + gap : xt - gap - w;
      // the year label (y 15–23, right of 1 January) takes that row in early January; then go up by the dots
      const jan = x(dn(dt(today).getUTCFullYear(), 0, 1)) + 3;
      const y = lx < jan + 34 && lx + w > jan ? 12 : 21;
      g.textAlign = right ? "left" : "right";
      g.fillText("IDAG", right ? xt + gap : xt - gap, y);
      g.textAlign = "center";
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
