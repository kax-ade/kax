/*
 * The phone app's service worker (registered by src/mobile/pwa.ts).
 *
 * Its job is to make the installed app *open* without a network round trip for the shell, and
 * nothing more. The rules, each about not serving something stale, private or someone else's:
 *
 * - **Navigations are network-first**, falling back to the cached `mobile.html` only when offline.
 *   A cache-first shell would pin a phone to whatever build it first saw, and the hashed asset
 *   names it references would 404 after the next deploy.
 * - **The shell's own assets are precached on install**, read out of `mobile.html` itself. The
 *   worker registers after the page has loaded, so the first visit's JS and CSS were fetched before
 *   it could see them; without this, going offline after one visit returns HTML with no code.
 * - **Only hashed build assets are cache-first.** `/assets/*` names carry a content hash, so a
 *   cached copy can never be stale. Icons keep stable names across deploys, so they are
 *   network-first with the cache as the offline fallback.
 * - **Nothing under the API or relay paths is ever touched**: those carry credentials and
 *   end-to-end-encrypted data, and the relay WebSocket is not something a worker can intercept.
 * - **Only this worker's own caches are deleted.** Cache Storage is shared by the whole origin.
 */
const PREFIX = "cadre-mobile-";
const CACHE = `${PREFIX}v2`;
const SHELL = "/mobile.html";

/** Every same-origin `/assets/…` file the shell document names: its entry, preloads and CSS. */
function shellAssets(html) {
  const found = new Set();
  for (const match of html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)) found.add(match[1]);
  return [...found];
}

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    const response = await fetch(SHELL, { cache: "no-cache" });
    if (!response.ok) return;
    const html = await response.clone().text();
    await cache.put(SHELL, response);
    await cache.addAll(["/manifest.webmanifest", ...shellAssets(html)]);
  })().catch(() => undefined));
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((key) => key.startsWith(PREFIX) && key !== CACHE).map((key) => caches.delete(key)),
      ))
      .then(() => self.clients.claim()),
  );
});

/** Store a copy, holding the event open until the write lands so the browser cannot cut it off. */
function keep(event, key, response) {
  if (!response.ok) return;
  const copy = response.clone();
  event.waitUntil(caches.open(CACHE).then((cache) => cache.put(key, copy)));
}

function networkFirst(event, key) {
  event.respondWith(
    fetch(event.request)
      .then((response) => {
        keep(event, key, response);
        return response;
      })
      .catch(() => caches.match(key).then((hit) => hit ?? Response.error())),
  );
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (request.mode === "navigate" && url.pathname === SHELL) {
    networkFirst(event, SHELL);
    return;
  }
  if (url.pathname.startsWith("/icons/") || url.pathname === "/manifest.webmanifest") {
    networkFirst(event, request);
    return;
  }
  if (!url.pathname.startsWith("/assets/")) return;
  // Hashed names never change content, so cache-first is safe for them.
  event.respondWith(
    caches.match(request).then((hit) => hit ?? fetch(request).then((response) => {
      keep(event, request, response);
      return response;
    })),
  );
});
