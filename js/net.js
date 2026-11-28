// fetch with a timeout, at most one retry with backoff, and no retry on 429.
// One Net per app (or per test) so the 429 cool-down does not leak between instances.

export class FetchError extends Error {
  /** kind: "http" | "rate" | "timeout" | "network" | "invalid" | "cooldown" */
  constructor(kind, message, status = 0) {
    super(message);
    this.name = "FetchError";
    this.kind = kind;
    this.status = status;
  }
}

const MAX_BYTES = 5_000_000;
const MAX_TEXT_BYTES = 12_000_000; // SMHI station archives as CSV

export function createNet({ fetchImpl = globalThis.fetch?.bind(globalThis), timeoutMs = 8000, retryDelayMs = 700, cooldownMs = 15 * 60e3, now = () => Date.now(), headers = {} } = {}) {
  const cooldown = new Map(); // host -> until (ms)
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function once(url, asText = false) {
    const ctl = typeof AbortController === "function" ? new AbortController() : null;
    let timer;
    const timeout = new Promise((_, rej) => {
      timer = setTimeout(() => { ctl?.abort(); rej(new FetchError("timeout", `timeout after ${timeoutMs} ms`)); }, timeoutMs);
    });
    try {
      let res;
      try {
        res = await Promise.race([fetchImpl(url, { signal: ctl?.signal, headers, credentials: "omit", referrerPolicy: "no-referrer" }), timeout]);
      } catch (e) {
        if (e instanceof FetchError) throw e;
        throw new FetchError("network", e?.message || "network error");
      }
      if (res.status === 429) throw new FetchError("rate", "rate limited", 429);
      if (!res.ok) throw new FetchError("http", `HTTP ${res.status}`, res.status);
      let text;
      try { text = await Promise.race([res.text(), timeout]); } catch (e) {
        if (e instanceof FetchError) throw e;
        throw new FetchError("network", e?.message || "body read failed");
      }
      if (text.length > (asText ? MAX_TEXT_BYTES : MAX_BYTES)) throw new FetchError("invalid", "response too large");
      if (asText) return text;
      try { return JSON.parse(text); } catch { throw new FetchError("invalid", "invalid JSON"); }
    } finally {
      clearTimeout(timer);
    }
  }

  /** GET JSON. Retries once on timeout, network error and 5xx. Never on 429, 4xx or invalid JSON. */
  async function getJSON(url, asText = false) {
    const host = new URL(url, "http://x/").host;
    const until = cooldown.get(host);
    if (until && until > now()) throw new FetchError("cooldown", `${host} rate limited, cooling down`, 429);
    for (let attempt = 0; ; attempt++) {
      try {
        return await once(url, asText);
      } catch (e) {
        if (e.kind === "rate") { cooldown.set(host, now() + cooldownMs); throw e; }
        const transient = e.kind === "timeout" || e.kind === "network" || (e.kind === "http" && e.status >= 500);
        if (!transient || attempt >= 1) throw e;
        await sleep(retryDelayMs * (1 + Math.random() * 0.5));
      }
    }
  }
  /** GET text (CSV), same timeout and retry rules. */
  const getText = (url) => getJSON(url, true);
  return { getJSON, getText, cooldown };
}
