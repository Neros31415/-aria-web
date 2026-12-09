// OMNIA service worker — caches the application shell only.
// Never caches API responses, conversations or third-party map data.
const CACHE = "omnia-shell-v3";
const SHELL = ["./", "./index.html", "./omnia.css", "./omnia.js", "./map.js", "./map3d.js", "./geo.js", "./glb.js", "./store.js", "./manifest.webmanifest",
  "./icons/apple-touch-icon.png", "./icons/icon-192.png", "./icons/icon-512.png"];
self.addEventListener("install", (e) => e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())));
self.addEventListener("activate", (e) => e.waitUntil(caches.keys()
  .then((keys) => Promise.all(keys.filter((k) => k.startsWith("omnia-") && k !== CACHE).map((k) => caches.delete(k))))
  .then(() => self.clients.claim())));
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin) return; // API & map data: network only
  // Network-first for the shell so updates arrive; cache as offline fallback.
  e.respondWith(fetch(e.request).then((res) => {
    if (res.ok && SHELL.some((p) => url.pathname.endsWith(p.replace("./", "/")) || p === "./")) {
      const copy = res.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy));
    }
    return res;
  }).catch(() => caches.match(e.request).then((hit) => hit || (e.request.mode === "navigate" ? caches.match("./index.html") : Response.error()))));
});
