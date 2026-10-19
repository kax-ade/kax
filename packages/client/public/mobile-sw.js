/*
 * The phone app's service worker (registered by src/mobile/pwa.ts).
 *
 * Its job is to make the installed app *open* without a network round trip for the shell, and
 * nothing more. Two rules, and both are about not serving something stale or private:
 *
 * - **Navigations are network-first**, falling back to the cached `mobile.html` only when offline.
 *   A cache-first shell would pin a phone to whatever build it first saw, and the hashed asset
 *   names it references would 404 after the next deploy.
 * - **Only same-origin, hashed build assets and the icons are cached.** Nothing under the API or
 *   relay paths is ever touched: those carry credentials and end-to-end-encrypted data, and the
 *   relay WebSocket is not something a worker can or should intercept.
 */
const CACHE = "cadre-mobile-v1";
const SHELL = "/mobile.html";

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll([SHELL, "/manifest.webmanifest"])).catch(() => undefined));
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

function cacheable(url) {
  return url.pathname.startsWith("/assets/") || url.pathname.startsWith("/icons/");
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (request.mode === "navigate" && url.pathname === SHELL) {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response.ok) {
            const copy = response.clone();
            void caches.open(CACHE).then((cache) => cache.put(SHELL, copy));
          }
          return response;
        })
        .catch(() => caches.match(SHELL).then((hit) => hit ?? Response.error())),
    );
    return;
  }

  if (!cacheable(url)) return;
  // Hashed names never change content, so cache-first is safe for them.
  event.respondWith(
    caches.match(request).then((hit) => hit ?? fetch(request).then((response) => {
      if (response.ok) {
        const copy = response.clone();
        void caches.open(CACHE).then((cache) => cache.put(request, copy));
      }
      return response;
    })),
  );
});
