// Bump on every release: installed files are served from this cache until the name changes.
const CACHE_NAME = "cytocount-v2.9.0";
const CACHE_PREFIX = "cytocount-";
const ASSETS = [
  "./",
  "./index.html",
  "./styles.css",
  "./app.js",
  "./db.js",
  "./export.js",
  "./manifest.json",
  "./icon.svg",
  "./engine/cv-core.js",
  "./engine/bokeh-refiner.js",
  "./engine/worker.js",
  "./engine/tiff-decoder.js",
  "./engine/fluorescence.js",
  "./engine/focus-stack.js",
  "./engine/fl-compensation.js",
  "./engine/lab-math.js",
  "./engine/bench-assist.js",
  "./ui/diameter-gate.js",
  "./ui/aopi-mode.js",
];
const ASSET_URLS = new Set(ASSETS.map((path) => new URL(path, self.location.href).href));

// addAll is all-or-nothing, so a failed download leaves the previous version in place.
self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(ASSETS.map((url) => new Request(url, { cache: "reload" }))))
      .then(() => self.skipWaiting())
  );
});

// Other sites on this origin keep caches here too: only old CytoCount caches may be removed.
self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((k) => k.startsWith(CACHE_PREFIX) && k !== CACHE_NAME).map((k) => caches.delete(k))
      ))
      .then(() => self.clients.claim())
  );
});

// App files come from this version's cache and are never replaced one by one, so versions cannot mix.
// Everything else goes to the network untouched and is not stored.
self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  const url = new URL(event.request.url);
  const key = url.origin + url.pathname;
  if (!ASSET_URLS.has(key)) return;
  event.respondWith(
    caches.open(CACHE_NAME)
      .then((cache) => cache.match(key))
      .then((cached) => cached || fetch(event.request))
  );
});
