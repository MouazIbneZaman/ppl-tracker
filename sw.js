const CACHE_NAME = "ppl-tracker-v4";
const CORE_ASSETS = ["./", "./index.html"];
// A missing optional file does not stop the install
const OPTIONAL_ASSETS = ["./manifest.json", "./icon-192.png", "./icon-512.png"];

// Libraries the app needs in order to start offline
const LIBRARY_ASSETS = [
  "https://cdn.tailwindcss.com/",
  "https://cdn.jsdelivr.net/npm/chart.js@4.4.3/dist/chart.umd.min.js",
  "https://unpkg.com/lucide@latest/dist/umd/lucide.min.js",
  "https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&family=Manrope:wght@600;700;800&display=swap",
  "https://www.gstatic.com/firebasejs/11.0.1/firebase-app.js",
  "https://www.gstatic.com/firebasejs/11.0.1/firebase-auth.js",
  "https://www.gstatic.com/firebasejs/11.0.1/firebase-firestore.js"
];
// Only static files from these hosts are cached, never Firebase data or login calls
const LIBRARY_HOSTS = [
  "cdn.tailwindcss.com",
  "cdn.jsdelivr.net",
  "unpkg.com",
  "fonts.googleapis.com",
  "fonts.gstatic.com",
  "www.gstatic.com"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      await cache.addAll(CORE_ASSETS);
      await Promise.allSettled(
        OPTIONAL_ASSETS.map(async (url) => {
          const res = await fetch(url, { cache: "no-store" });
          if (res.ok) await cache.put(url, res);
        })
      );
      await Promise.allSettled(
        LIBRARY_ASSETS.map(async (url) => {
          // Plain script tags need no-cors; module imports and fonts need cors
          const noCors = /tailwindcss|jsdelivr|unpkg/.test(url);
          const res = await fetch(url, { mode: noCors ? "no-cors" : "cors" });
          if (res.ok || res.type === "opaque") await cache.put(url, res);
        })
      );
    })
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  const url = new URL(event.request.url);
  const isLibrary = LIBRARY_HOSTS.includes(url.hostname);
  if (url.origin !== self.location.origin && !isLibrary) return;

  if (event.request.mode === "navigate") {
    event.respondWith(
      fetch(event.request)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            event.waitUntil(caches.open(CACHE_NAME).then((c) => c.put("./index.html", copy)));
          }
          return res;
        })
        .catch(() => caches.match("./index.html"))
    );
    return;
  }

  event.respondWith(
    caches.match(event.request).then(
      (cached) =>
        cached ||
        fetch(event.request).then((res) => {
          if (isLibrary && (res.ok || res.type === "opaque")) {
            const copy = res.clone();
            event.waitUntil(caches.open(CACHE_NAME).then((c) => c.put(event.request, copy)));
          }
          return res;
        })
    )
  );
});

// Background sync: ask the open app to send its queued workouts
self.addEventListener("sync", (event) => {
  if (event.tag !== "ppl-sync-workouts") return;
  event.waitUntil(
    self.clients.matchAll({ type: "window" }).then((clients) => {
      clients.forEach((client) => client.postMessage({ type: "TRIGGER_OUTBOX_SYNC" }));
    })
  );
});
