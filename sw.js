// Service worker: the app shell opens offline. Network first, so a deploy reaches the phone at once;
// the cache is only the offline fallback. Weather API calls are not touched (the app caches those
// in IndexedDB). Entries are cached one by one, so one failure cannot break the install.
const CACHE = "raincheck-v1";
const SHELL = [
  "./", "index.html", "css/app.css", "manifest.webmanifest", "places.json",
  "js/main.js", "js/model.js", "js/net.js", "js/cache.js", "js/data.js",
  "js/providers/openmeteo.js", "js/providers/met.js", "js/providers/snapshot.js",
  "js/ui/dom.js", "js/ui/list.js", "js/ui/sheet.js", "js/ui/ribbon.js", "js/ui/place.js",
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
    try {
      const r = await fetch(req);
      if (r.ok && r.type === "basic" && !r.redirected) c.put(req, r.clone()).catch(() => {});
      return r;
    } catch {
      const hit = await c.match(req, { ignoreSearch: true });
      if (hit) return hit;
      if (req.mode === "navigate") { const shell = await c.match("index.html"); if (shell) return shell; }
      return new Response("offline", { status: 503, headers: { "content-type": "text/plain" } });
    }
  })());
});
