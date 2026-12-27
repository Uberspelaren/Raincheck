// Keeps long background work from freezing the page: it runs in short slices with a pause between them,
// so a tap, a scroll or a frame never waits for more than about one slice.
export const SLICE_MS = 8;

const clock = () => (globalThis.performance ? performance.now() : Date.now());
const pause = () => (globalThis.scheduler?.yield ? scheduler.yield() : new Promise((r) => setTimeout(r, 0)));

/** const p = pacer(); then in the loop: if (p.due()) await p.rest(); */
export function pacer(sliceMs = SLICE_MS, now = clock) {
  let start = now();
  return {
    due: () => now() - start >= sliceMs,
    async rest() { await pause(); start = now(); },
  };
}
