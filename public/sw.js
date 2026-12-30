// Wolfpack push notification service worker

/**
 * Sanitize a notification-click URL against an open-redirect attack.
 *
 * History: a previous version guarded with `url.startsWith("/")` and treated
 * any leading-slash input as a safe relative path. That allowed
 * protocol-relative URLs like `//evil.com` to pass through (they literally
 * start with `/`), and the browser would navigate to `https://evil.com/`.
 *
 * Strategy: resolve through the URL parser using `origin` as the base, then
 * confirm the resolved origin matches. The parser handles every wonky form
 * (protocol-relative, backslash variants, fragments, etc.) so we don't have
 * to maintain a guard-list.
 *
 * @param {string} url - raw URL from the push payload (may be hostile)
 * @param {string} origin - service-worker origin (e.g. self.location.origin)
 * @returns {string} a same-origin path-only URL, or `"/"` on any mismatch
 */
function sanitizeNotificationUrl(url, origin) {
  try {
    const resolved = new URL(url, origin);
    if (resolved.origin !== origin) return "/";
    return resolved.pathname + resolved.search + resolved.hash;
  } catch {
    return "/";
  }
}

async function routeNotificationClick(windowClients, url, origin, openWindow) {
  const targetUrl = new URL(sanitizeNotificationUrl(url, origin), origin).href;
  for (const client of windowClients) {
    let clientOrigin;
    try { clientOrigin = new URL(client.url).origin; }
    catch { continue; }
    if (clientOrigin !== origin) continue;

    const navigated = typeof client.navigate === "function"
      ? await client.navigate(targetUrl)
      : null;
    const focusTarget = navigated && typeof navigated.focus === "function" ? navigated : client;
    if (typeof focusTarget.focus === "function") return focusTarget.focus();
    return navigated;
  }
  return openWindow(targetUrl);
}

// Exposed for unit tests (Node `vm` context). No-op in browsers where
// `module` is undefined.
if (typeof module !== "undefined" && module.exports) {
  module.exports = { sanitizeNotificationUrl, routeNotificationClick, shouldBypassAuthorityRequest };
}


// The whole build revision changes even when only the offline HTML changed.
const SHELL_CACHE = "wolfpack-shell-__WOLFPACK_ASSET_VERSION__";
const SHELL_ASSETS = [
  "/",
  "/styles.css?v=__WOLFPACK_ASSET_VERSION__",
  "/inbox.css?v=__WOLFPACK_ASSET_VERSION__",
  "/inbox.bundle.js?v=__WOLFPACK_ASSET_VERSION__",
  "/workspace.css?v=__WOLFPACK_ASSET_VERSION__",
  "/workspace.bundle.js?v=__WOLFPACK_ASSET_VERSION__",
  "/tree.css?v=__WOLFPACK_ASSET_VERSION__",
  "/tree.bundle.js?v=__WOLFPACK_ASSET_VERSION__",
  "/sidebar-bootstrap.js?v=__WOLFPACK_ASSET_VERSION__",
  "/app.bundle.js?v=__WOLFPACK_ASSET_VERSION__",
  "/manifest.json",
  "/wolfpack-icon.svg",
];

function shouldBypassAuthorityRequest(requestUrl, method = "GET") {
  if (method !== "GET") return true;
  const path = new URL(requestUrl, self.location.origin).pathname;
  return path.startsWith("/api/") || path === "/api" || path.startsWith("/ws/") || path === "/ws";
}

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(SHELL_CACHE)
    .then((cache) => cache.addAll(SHELL_ASSETS))
    .then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(caches.keys().then((keys) => Promise.all(
    keys.filter((key) => key.startsWith("wolfpack-shell-") && key !== SHELL_CACHE)
      .map((key) => caches.delete(key)),
  )).then(() => self.clients.claim()));
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (shouldBypassAuthorityRequest(request.url, request.method)) return;
  if (request.mode === "navigate") {
    event.respondWith(fetch(request).catch(async () => {
      const cache = await caches.open(SHELL_CACHE);
      return (await cache.match("/")) || Response.error();
    }));
    return;
  }
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  event.respondWith(caches.open(SHELL_CACHE).then(async (cache) => {
    const cached = await cache.match(request);
    if (cached) return cached;
    const response = await fetch(request);
    if (response.ok && (["script", "style", "image", "font", "manifest"].includes(request.destination)
      || url.pathname === "/ghostty-vt.wasm")) {
      event.waitUntil(cache.put(request, response.clone()));
    }
    return response;
  }));
});

self.addEventListener("push", (event) => {
  const data = event.data?.json() || {};
  event.waitUntil(
    self.registration.showNotification(data.title || "Wolfpack", {
      body: data.body || "",
      tag: data.tag || "wolfpack",
      icon: "/icon-192.png",
      data: { url: data.url || "/" },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  // Only allow same-origin URLs to prevent open-redirect via push payload.
  // See sanitizeNotificationUrl above for the rationale.
  const url = sanitizeNotificationUrl(
    event.notification.data?.url || "/",
    self.location.origin,
  );
  event.waitUntil(
    clients.matchAll({ type: "window", includeUncontrolled: true }).then((windowClients) =>
      routeNotificationClick(
        windowClients,
        url,
        self.location.origin,
        (targetUrl) => clients.openWindow(targetUrl),
      )),
  );
});
