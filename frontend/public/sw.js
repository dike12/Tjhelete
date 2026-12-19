/* Tjhelete Service Worker: app shell cache + Android Web Share Target receiver.
 * Financial API calls (/api/*) are ALWAYS strictly network-only.
 */
const SHELL_CACHE = "tjhelete-shell-v3";
const SHARE_CACHE = "tjhelete-share-target-v1";
const SHARE_KEY = "/__shared-receipt__";

const PRECACHE_URLS = [
  "/",
  "/manifest.webmanifest",
  "/favicon.svg",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
  "/icons/apple-touch-icon.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => cache.addAll(PRECACHE_URLS))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key !== SHELL_CACHE && key !== SHARE_CACHE)
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

async function handleShareTarget(request) {
  try {
    const formData = await request.formData();
    let sharedFile = formData.get("receipt");
    if (!(sharedFile instanceof File)) {
      for (const value of formData.values()) {
        if (value instanceof File) {
          sharedFile = value;
          break;
        }
      }
    }

    if (sharedFile instanceof File && sharedFile.size > 0) {
      const shareCache = await caches.open(SHARE_CACHE);
      const headers = new Headers({
        "Content-Type": sharedFile.type || "application/octet-stream",
        "X-Shared-Filename": encodeURIComponent(sharedFile.name || "shared-receipt"),
      });
      await shareCache.put(SHARE_KEY, new Response(sharedFile, { headers }));
      return Response.redirect("/capture?shared=1", 303);
    }
  } catch {
    // Fall through to capture page if reading shared payload fails
  }
  return Response.redirect("/capture", 303);
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);

  // Only handle same-origin traffic
  if (url.origin !== self.location.origin) {
    return;
  }

  // Android Web Share Target (POST /share-target)
  if (request.method === "POST" && url.pathname === "/share-target") {
    event.respondWith(handleShareTarget(request));
    return;
  }

  // Never intercept non-GET requests or live financial API routes
  if (request.method !== "GET" || url.pathname.startsWith("/api/")) {
    return;
  }

  // Navigation requests: network-first so fresh container builds apply immediately,
  // with cached app-shell fallback when offline
  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response.ok) {
            const copy = response.clone();
            caches.open(SHELL_CACHE).then((cache) => cache.put("/", copy)).catch(() => {});
          }
          return response;
        })
        .catch(() => caches.match("/").then((cached) => cached || Response.error())),
    );
    return;
  }

  // Manifest: network-first with same-origin credentials (works behind auth proxies)
  if (url.pathname === "/manifest.webmanifest") {
    event.respondWith(
      fetch(new Request(request.url, { credentials: "include" }))
        .then((response) => {
          if (response.ok) {
            const copy = response.clone();
            caches.open(SHELL_CACHE).then((cache) => cache.put(request, copy)).catch(() => {});
          }
          return response;
        })
        .catch(() => caches.match(request).then((cached) => cached || Response.error())),
    );
    return;
  }

  // Immutable hashed Vite bundles & static icons: cache-first
  if (
    url.pathname.startsWith("/assets/") ||
    url.pathname.startsWith("/icons/") ||
    url.pathname === "/favicon.svg"
  ) {
    event.respondWith(
      caches.match(request).then((cached) => {
        if (cached) return cached;
        return fetch(request).then((response) => {
          if (response.ok) {
            const copy = response.clone();
            caches.open(SHELL_CACHE).then((cache) => cache.put(request, copy)).catch(() => {});
          }
          return response;
        });
      }),
    );
  }
});
