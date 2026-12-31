// Minimal offline shell: caches the app shell and static assets. API calls
// always go to the network so chats and the feed are never stale.
// v2: only real asset responses are stored (v1 could pin an HTML page under a script URL).
const CACHE = "unishare-shell-v2";
const SHELL = ["/", "/manifest.webmanifest", "/icons/icon-192.png?v=2"];

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key)))).then(() => self.clients.claim()),
  );
});

// A response worth keeping for an asset URL: a successful same-origin answer that is not a page.
// The server answers 404 for a missing asset; this check also covers older servers and proxies
// that answer with the app page instead.
function cacheable(response) {
  if (!response || !response.ok || response.status !== 200 || response.type !== "basic") return false;
  return !(response.headers.get("content-type") || "").includes("text/html");
}

function store(request, response) {
  if (!cacheable(response)) return;
  const copy = response.clone();
  caches.open(CACHE).then((cache) => cache.put(request, copy)).catch(() => undefined);
}

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET" || url.origin !== location.origin) return;
  if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/media/")) return;
  if (event.request.mode === "navigate") {
    event.respondWith(
      fetch(event.request)
        .then((response) => {
          // Keep the offline shell current: it names the script files of this build.
          if (response.ok && response.status === 200 && response.type === "basic" && (response.headers.get("content-type") || "").includes("text/html")) {
            const copy = response.clone();
            caches.open(CACHE).then((cache) => cache.put("/", copy)).catch(() => undefined);
          }
          return response;
        })
        .catch(() => caches.match("/")),
    );
    return;
  }
  // Build output: the file name carries a content hash, so a cached copy never goes stale.
  if (url.pathname.startsWith("/assets/")) {
    event.respondWith(
      caches.match(event.request).then(
        (cached) =>
          cached ||
          fetch(event.request).then((response) => {
            store(event.request, response);
            return response;
          }),
      ),
    );
    return;
  }
  // Fonts, icons and the logo keep their names when they change: answer from the cache
  // and refresh it in the background, so a new icon shows up on the next visit. The refresh
  // revalidates with the server: older servers sent these files as immutable for a year.
  // (Images that changed since then also carry a new ?v= in their URLs.)
  if (/^\/(fonts|brands|brand|icons)\//.test(url.pathname)) {
    event.respondWith(
      caches.match(event.request).then((cached) => {
        const fresh = fetch(event.request, { cache: "no-cache" }).then((response) => {
          store(event.request, response);
          return response;
        });
        if (!cached) return fresh;
        fresh.catch(() => undefined);
        return cached;
      }),
    );
  }
});
