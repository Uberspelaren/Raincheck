// Service worker: the app shell opens offline. Network first, so a deploy reaches the phone at once;
// the cache is only the offline fallback. Weather API calls are not touched (the app caches those
// in IndexedDB). Entries are cached one by one, so one failure cannot break the install.
const CACHE = "raincheck-v12";
const NET_TIMEOUT_MS = 3000;
const SLOW_MS = 30000; // after a timeout, serve cached files at once for a while
let slowUntil = 0;
const SHELL = [
  "./", "index.html", "css/app.css", "manifest.webmanifest", "places.json",
  "js/main.js", "js/model.js", "js/net.js", "js/cache.js", "js/data.js", "js/records.js", "js/pace.js", "js/diag.js", "js/diag-config.js",
  "js/providers/openmeteo.js", "js/providers/met.js", "js/providers/snapshot.js", "js/providers/smhi.js", "js/stations.js",
  "js/ui/dom.js", "js/ui/list.js", "js/ui/sheet.js", "js/ui/ribbon.js", "js/ui/place.js", "js/ui/records.js", "js/ui/consent.js",
  "fonts/familjen-grotesk-latin.woff2", "fonts/ibm-plex-mono-400-latin.woff2", "fonts/ibm-plex-mono-500-latin.woff2",
  "icons/icon.svg", "icons/icon-192.png", "icons/icon-512.png",
];

self.addEventListener("install", (e) => {
  e.waitUntil((async () => {
    const c = await caches.open(CACHE);
    await Promise.all(SHELL.map(async (p) => {
      try {
        const r = await fetch(p, { cache: "no-cache" });
        if (r.ok && !r.redirected) await c.put(p, r);
      } catch { /* tolerate one failure */ }
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // weather APIs: straight to the network
  e.respondWith((async () => {
    const c = await caches.open(CACHE);
    const cached = async () => (await c.match(req, { ignoreSearch: true })) || (req.mode === "navigate" ? await c.match("index.html") : undefined);
    const net = fetch(req).then((r) => {
      if (r.ok && r.type === "basic" && !r.redirected) c.put(req, r.clone()).catch(() => {});
      return r;
    });
    const settled = net.catch(() => {}); // a late failure after the timeout must not surface as unhandled
    e.waitUntil(settled); // keep the worker alive until the background cache refresh lands
    if (Date.now() < slowUntil) {
      // the network just stalled: don't pay the timeout again for every module of the shell
      const hit = await cached();
      if (hit) return hit;
    }
    // A stalled connection must not hang the shell: after NET_TIMEOUT_MS use the cache if it has the file.
    let timer;
    const slow = new Promise((resolve) => { timer = setTimeout(resolve, NET_TIMEOUT_MS, "timeout"); });
    try {
      const first = await Promise.race([net, slow]);
      if (first !== "timeout") { slowUntil = 0; return first; }
      slowUntil = Date.now() + SLOW_MS;
      const hit = await cached();
      return hit || (await net);
    } catch {
      const hit = await cached();
      if (hit) return hit;
      return new Response("offline", { status: 503, headers: { "content-type": "text/plain" } });
    } finally {
      clearTimeout(timer);
    }
  })());
});
