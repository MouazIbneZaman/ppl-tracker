const CACHE_NAME = "ppl-tracker-v8";
const CORE_ASSETS = ["./", "./index.html"];
// A missing optional file does not stop the install
const OPTIONAL_ASSETS = ["./manifest.json", "./icon-192.png", "./icon-512.png"];

// Libraries the app needs in order to start offline
const LIBRARY_ASSETS = [
  "https://cdn.tailwindcss.com/",
  "https://cdn.jsdelivr.net/npm/chart.js@4.4.3/dist/chart.umd.min.js",
  "https://unpkg.com/lucide@1.24.0/dist/umd/lucide.min.js",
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

// Background sync: upload queued sets even when the app is closed
const FIREBASE_API_KEY = "AIzaSyBhiGSZkQLaeMWUe4Bi6a5GixvorQg8hN8";
const PROJECT_ID = "makes-setup-faster";

function openDb(name) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name);
    // Never create an empty database: the app has to set it up itself
    req.onupgradeneeded = () => req.transaction.abort();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function runStore(db, store, mode, action) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, mode);
    const req = action(tx.objectStore(store));
    tx.oncomplete = () => resolve(req.result);
    tx.onerror = () => reject(tx.error);
  });
}

// Uses the sign-in that Firebase saved in this browser to get a fresh token
async function getSignedInUser() {
  const db = await openDb("firebaseLocalStorageDb");
  const rows = await runStore(db, "firebaseLocalStorage", "readonly", (s) => s.getAll());
  db.close();
  const user = rows.find((r) => String(r.fbase_key).startsWith("firebase:authUser:"))?.value;
  const refreshToken = user?.stsTokenManager?.refreshToken;
  if (!refreshToken) return null;
  const res = await fetch(`https://securetoken.googleapis.com/v1/token?key=${FIREBASE_API_KEY}`, {
    method: "POST",
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken })
  });
  if (!res.ok) throw new Error(`Token refresh failed: ${res.status}`);
  return { uid: user.uid, token: (await res.json()).id_token };
}

function toValue(v) {
  if (typeof v !== "number") return { stringValue: String(v ?? "") };
  return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
}

async function uploadQueuedSets() {
  const db = await openDb("ppl_offline_sync_db");
  try {
    const queue = await runStore(db, "workout_outbox", "readonly", (s) => s.getAll());
    const adds = queue.filter((item) => !item.op);
    if (!adds.length) return;
    const user = await getSignedInUser();
    if (!user) return;

    for (const item of adds.filter((i) => i.userId === user.uid)) {
      const fields = {};
      ["clientId", "userId", "day", "exercise", "weight", "reps", "set", "date", "weekday", "setType"]
        .forEach((key) => {
          if (item[key] !== undefined) fields[key] = toValue(item[key]);
        });
      fields.timestamp = { timestampValue: new Date(item.createdAtMs || Date.now()).toISOString() };
      const mask = Object.keys(fields).map((k) => `updateMask.fieldPaths=${k}`).join("&");
      const res = await fetch(
        `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents/workouts/${encodeURIComponent(item.clientId)}?${mask}`,
        {
          method: "PATCH",
          headers: { Authorization: `Bearer ${user.token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ fields })
        }
      );
      // Throwing tells the browser to try again later
      if (!res.ok) throw new Error(`Upload failed: ${res.status}`);
      await runStore(db, "workout_outbox", "readwrite", (s) => s.delete(item.clientId));
    }
  } finally {
    db.close();
  }
}

self.addEventListener("sync", (event) => {
  if (event.tag !== "ppl-sync-workouts") return;
  event.waitUntil(
    uploadQueuedSets().then(async () => {
      // An open app then refreshes and handles deletes and tags
      const clients = await self.clients.matchAll({ type: "window" });
      clients.forEach((client) => client.postMessage({ type: "TRIGGER_OUTBOX_SYNC" }));
    })
  );
});
