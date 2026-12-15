// Fichas service worker: offline app shell + Periodic Background Sync.
//
// Registered from Dart (lib/core/platform/pwa_service_web.dart) in release
// builds only. Needs a build made with
//
//   flutter build web --web-content-hash --no-web-resources-cdn
//
// so that `precache_manifest.json` lists every static file with its content
// hash, and CanvasKit is served from this origin instead of a CDN.
//
// Model: the cache holds exactly one complete deploy (its files plus its
// precache manifest). `update()` compares it with the deployed manifest and,
// if they differ, downloads the new deploy into a staging cache and swaps it
// in only once everything arrived. A failed or interrupted update leaves
// the previous deploy intact, so an offline start always gets a consistent
// set of files.
//
// Requests:
// - App navigations, index.html and flutter_bootstrap.js: network first
//   (with a timeout), falling back to the cached deploy.
// - Other files listed in the manifest: cache first. Hashed URLs are always
//   safe to serve from the cache. Unhashed files (CanvasKit, drift_worker.js,
//   sqlite3.wasm, ...) are only served from the cache when it holds the
//   version the requesting page needs; see `pageDeploys`.
// - Anything not in the manifest (API calls, ...) is not handled here.
//
// Updating open pages: a page keeps running the deploy it started with. The
// app asks for an update check (`check-update`) on start, when it becomes
// visible and hourly; the worker answers with the deploy the page runs and
// the newest cached one, and announces every newly cached deploy
// (`deploy-installed`). The app then offers a reload, which starts the new
// deploy from the cache, offline included.
//
// Serving: index.html, flutter_bootstrap.js, sw.js and precache_manifest.json
// must be served with `Cache-Control: no-cache`.

'use strict';

const CACHE = 'fichas-shell-v1';
// Each update downloads into its own staging cache, so updates run by two
// worker versions at once (while sw.js itself updates) never share one.
const STAGING_PREFIX = 'fichas-staging-';
const STALE_STAGING_MS = 10 * 60 * 1000;
const MANIFEST = 'precache_manifest.json';
// Keep in sync with `periodicSyncTag` in lib/core/platform/pwa_service.dart.
const PERIODIC_SYNC_TAG = 'fichas-sync';
const NETWORK_TIMEOUT_MS = 4000;
const SHELL = ''; // The scope root: the cached copy of index.html.

// Never cached: the worker itself and files that only matter fresh.
const NEVER_CACHE = new Set(['sw.js', 'flutter_service_worker.js', 'version.json', MANIFEST]);
// Fetched from the network first; the cached copy is the offline fallback.
const NETWORK_FIRST = new Set([SHELL, 'index.html', 'flutter_bootstrap.js']);

// Large or optional files left out of the precache: each browser only uses
// one CanvasKit variant, and the license notices are rarely opened. They
// are cached once used: the app reports what it loaded before this worker
// took control ('cache-urls'), later requests are cached as they pass
// through, and updates keep (and refresh) the ones already cached.
//
// The PDF/InDesign export engine (`coreidml/`, 15 MB, tool/prepare_coreidml.sh
// web) is deliberately NOT lazy: the page only loads it on the first export,
// but it is precached with the deploy, so export works offline even if the
// user never exported while online (docs/TEMPLATES.md §6). Requests from its
// Web Worker go through `fromCache` like drift_worker.js's.
function isLazy(path) {
  return path.startsWith('canvaskit/') || path.startsWith('assets/NOTICES');
}

const scope = () => self.registration.scope;
const toUrl = (path) => new URL(path, scope()).href;

/** Path relative to the scope (no query/fragment), or null outside it. */
function toPath(url) {
  const href = url.split(/[?#]/)[0];
  return href.startsWith(scope()) ? href.slice(scope().length) : null;
}

/**
 * A deploy, from its precache manifest. `id` identifies it (a hash of the
 * manifest, which lists every file with its content hash).
 * @typedef {{text: string, id: string, entries: Map<string, {hash: string, urlHashed: boolean}>}} Deploy
 */

/** @returns {Deploy} */
function parseDeploy(text) {
  const json = JSON.parse(text);
  return { text, id: fnv1a(text), entries: new Map((json.entries || []).map((e) => [e.url, e])) };
}

function fnv1a(text) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

// --- Deploy state ------------------------------------------------------------

/** The deploy in the cache. Memoized; the worker can be restarted any time. */
let installed = null; // Deploy

async function installedDeploy() {
  if (installed) return installed;
  const response = await (await caches.open(CACHE)).match(toUrl(MANIFEST));
  installed = parseDeploy(response ? await response.text() : '{"entries":[]}');
  return installed;
}

/** The deploy on the server, as last seen this worker run (may be null). */
let live = null; // Deploy
let liveAt = 0;
let liveFetch = null;

function fetchLive() {
  liveFetch ??= (async () => {
    try {
      const response = await fetch(toUrl(MANIFEST), { cache: 'no-cache' });
      if (!response.ok) throw new Error(`${MANIFEST}: HTTP ${response.status}`);
      live = parseDeploy(await response.text());
      liveAt = Date.now();
      return live;
    } finally {
      liveFetch = null;
    }
  })();
  return liveFetch;
}

/** The deploy on the server right now, or null if it can't be known soon. */
async function currentLive() {
  if (live && Date.now() - liveAt < 60 * 1000) return live;
  return withTimeout(fetchLive(), NETWORK_TIMEOUT_MS).catch(() => null);
}

// --- Which deploy each page runs ---------------------------------------------
//
// A page runs the deploy its flutter_bootstrap.js came from: the cached one
// if the network was unavailable or too slow, otherwise the live one. Its
// unhashed files must come from that same deploy: an old drift_worker.js or
// CanvasKit next to a new main.dart.js (or the reverse) can break the app.
// Dedicated workers the page starts (drift_worker.js) inherit its deploy.
//
// Kept in memory only: the record is needed while a page loads, when this
// worker is running anyway. Unknown pages are assumed to run the live deploy.

/** @type {Map<string, Promise<Deploy|null>>} client id -> its deploy */
const pageDeploys = new Map();

function rememberPageDeploy(clientId, deploy) {
  if (!clientId) return;
  pageDeploys.set(clientId, deploy);
  if (pageDeploys.size > 50) pageDeploys.delete(pageDeploys.keys().next().value);
}

/** The deploy a client runs, or null if unknown. */
function pageDeploy(clientId) {
  return pageDeploys.get(clientId) ?? currentLive();
}

let updating = null;

/** Brings the cache to the deployed version. Single flight; may reject. */
function update() {
  updating ??= doUpdate().finally(() => {
    updating = null;
  });
  return updating;
}

async function doUpdate() {
  const next = await fetchLive();
  const current = await installedDeploy();
  const cache = await caches.open(CACHE);
  if (next.text === current.text && (await cache.match(toUrl(SHELL)))) return;

  // Files the new deploy needs: its precache core plus the lazy files this
  // browser already uses. Unchanged ones are reused from the current cache.
  const cachedPaths = new Set(
    (await cache.keys()).map((r) => toPath(r.url)).filter((p) => p !== null),
  );
  const wanted = [SHELL];
  for (const [path] of next.entries) {
    if (NEVER_CACHE.has(path)) continue;
    if (!isLazy(path) || cachedPaths.has(path)) wanted.push(path);
  }
  const unchanged = (path) =>
    path !== SHELL &&
    !NETWORK_FIRST.has(path) &&
    cachedPaths.has(path) &&
    current.entries.get(path)?.hash === next.entries.get(path)?.hash;

  await deleteStaleStaging();
  const stagingName = `${STAGING_PREFIX}${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const staging = await caches.open(stagingName);
  try {
    await Promise.all(
      wanted
        .filter((path) => !unchanged(path))
        .map(async (path) => {
          // Hashed URLs are immutable: any copy in the HTTP cache (e.g. the
          // one the page just loaded) is the right one.
          const hashed = next.entries.get(path)?.urlHashed;
          const response = await fetch(toUrl(path), { cache: hashed ? 'force-cache' : 'no-cache' });
          if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
          await staging.put(toUrl(path), response);
        }),
    );

    // Swap: everything arrived, so the cache moves to the new deploy.
    for (const request of await staging.keys()) {
      await cache.put(request, await staging.match(request));
    }
    const keep = new Set(wanted);
    for (const request of await cache.keys()) {
      const path = toPath(request.url);
      if (path !== MANIFEST && !keep.has(path)) await cache.delete(request);
    }
    await cache.put(
      toUrl(MANIFEST),
      new Response(next.text, { headers: { 'Content-Type': 'application/json' } }),
    );
    installed = next;
  } finally {
    await caches.delete(stagingName);
  }
  await announceDeploy();
}

/** Staging caches left behind by an update that was killed midway. */
async function deleteStaleStaging() {
  for (const name of await caches.keys()) {
    if (!name.startsWith(STAGING_PREFIX)) continue;
    const startedAt = Number(name.slice(STAGING_PREFIX.length).split('-')[0]);
    if (!(Date.now() - startedAt < STALE_STAGING_MS)) await caches.delete(name);
  }
}

// --- Lifecycle ---------------------------------------------------------------

self.addEventListener('install', (event) => {
  event.waitUntil(update().then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      // Older cache versions. Staging caches are left alone: a previous
      // worker version may still be finishing an update into its own.
      for (const name of await caches.keys()) {
        if (name.startsWith('fichas-shell-') && name !== CACHE) await caches.delete(name);
      }
      await deleteStaleStaging();
      await self.clients.claim();
    })(),
  );
});

// --- Fetch -------------------------------------------------------------------

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const path = toPath(request.url);
  if (path === null || NEVER_CACHE.has(path)) return;

  if (request.mode === 'navigate') {
    // Hash routing: the app is only ever navigated to at its root.
    if (path !== SHELL && path !== 'index.html') return;
    event.respondWith(networkFirst(request, SHELL).then((r) => r.response));
    // A new deploy, if any, is cached while the page loads from the network.
    event.waitUntil(update().catch((e) => console.warn('[sw] update failed:', e)));
    return;
  }
  if (path === 'flutter_bootstrap.js') {
    // The bootstrap decides which deploy the page runs.
    event.respondWith(
      (async () => {
        const deployOfCache = await installedDeploy();
        const { response, fromCache } = await networkFirst(request, path);
        rememberPageDeploy(event.clientId, fromCache ? deployOfCache : currentLive());
        return response;
      })(),
    );
    return;
  }
  if (NETWORK_FIRST.has(path)) {
    event.respondWith(networkFirst(request, path).then((r) => r.response));
    return;
  }
  // A worker the page starts (drift_worker.js) runs the page's deploy.
  if (event.resultingClientId && pageDeploys.has(event.clientId)) {
    rememberPageDeploy(event.resultingClientId, pageDeploys.get(event.clientId));
  }
  event.respondWith(fromCache(event, path));
});

/** Network with a timeout, else the cached deploy's copy. Never writes. */
async function networkFirst(request, path) {
  const network = fetch(request, { cache: 'no-cache' });
  try {
    const response = await withTimeout(network, NETWORK_TIMEOUT_MS);
    if (response.ok) return { response, fromCache: false };
    throw new Error(`HTTP ${response.status}`);
  } catch (_) {
    const cached = await (await caches.open(CACHE)).match(toUrl(path));
    return cached ? { response: cached, fromCache: true } : { response: await network, fromCache: false };
  }
}

async function fromCache(event, path) {
  const { request } = event;
  const deploy = await installedDeploy();
  const entry = deploy.entries.get(path);
  if (!entry) return fetch(request);
  const cache = await caches.open(CACHE);
  if (!entry.urlHashed) {
    // Unhashed URL: the cached copy only fits a page running a deploy with
    // the same content. Otherwise the server has the right one (bypassing
    // the HTTP cache, which may hold an older copy); the cached copy is
    // only the offline fallback.
    const wanted = (await pageDeploy(event.clientId))?.entries.get(path);
    if (wanted?.hash !== entry.hash) {
      try {
        return await fetch(request, { cache: 'no-cache' });
      } catch (error) {
        const cached = await cache.match(toUrl(path));
        if (cached) return cached;
        throw error;
      }
    }
  }
  const cached = await cache.match(toUrl(path));
  if (cached) return cached;
  const response = await fetch(request, entry.urlHashed ? {} : { cache: 'no-cache' });
  // Lazy files are cached as they are used, if the cache still holds the
  // deploy this file belongs to.
  if (response.ok && response.type === 'basic' && installed === deploy) {
    await cache.put(toUrl(path), response.clone());
  }
  return response;
}

function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

// --- Messages from the app ---------------------------------------------------

self.addEventListener('message', (event) => {
  const data = event.data || {};
  if (data.type === 'cache-urls' && Array.isArray(data.urls)) {
    event.waitUntil(
      cacheLoaded(data.urls).catch((e) => console.warn('[sw] cache-urls failed:', e)),
    );
  } else if (data.type === 'check-update' && event.source) {
    event.waitUntil(checkUpdate(event.source));
  }
});

/**
 * Brings the cache up to date, then tells the page which deploy it runs and
 * which one is cached. The page only uses `running` from its first answer
 * (sent while it starts, when this worker still knows it).
 */
async function checkUpdate(client) {
  const running = await pageDeploy(client.id);
  await update().catch((e) => console.warn('[sw] update failed:', e));
  const latest = await installedDeploy();
  client.postMessage({ type: 'update-status', running: running?.id ?? latest.id, latest: latest.id });
}

/** Tells open pages that a new deploy is cached, ready to start offline. */
async function announceDeploy() {
  const { id } = await installedDeploy();
  for (const client of await self.clients.matchAll({ type: 'window', includeUncontrolled: true })) {
    client.postMessage({ type: 'deploy-installed', id });
  }
}

/**
 * Caches the lazy files the page loaded before this worker controlled it
 * (notably the CanvasKit variant this browser picked), once the cache holds
 * the deploy that page is running.
 */
async function cacheLoaded(urls) {
  await update();
  const deploy = await installedDeploy();
  const cache = await caches.open(CACHE);
  await Promise.all(
    urls.map(async (url) => {
      const path = toPath(url);
      const entry = path === null ? undefined : deploy.entries.get(path);
      if (!entry || NEVER_CACHE.has(path)) return;
      if (await cache.match(toUrl(path))) return;
      // The page just downloaded these: a hashed URL is immutable, so take
      // it from the HTTP cache instead of downloading it a second time.
      const response = await fetch(toUrl(path), {
        cache: entry.urlHashed ? 'force-cache' : 'no-cache',
      });
      if (response.ok && installed === deploy) await cache.put(toUrl(path), response);
    }),
  );
}

// --- Periodic Background Sync ------------------------------------------------
//
// Chromium only, and only for an installed app. The browser picks the real
// interval from site engagement (typically a few times a day at most).

self.addEventListener('periodicsync', (event) => {
  if (event.tag !== PERIODIC_SYNC_TAG) return;
  event.waitUntil(onPeriodicSync());
});

async function onPeriodicSync() {
  // 1. Cache the latest deploy, so the next (possibly offline) start runs it.
  await update().catch((e) => console.warn('[sw] periodic update failed:', e));

  // 2. Open windows run their own sync pass (SyncEngine, in Dart).
  const windows = await self.clients.matchAll({ type: 'window' });
  for (const client of windows) client.postMessage({ type: 'periodic-sync' });

  // 3. TODO: with no window open, drain the outbox from here. Not built
  //    until the server sync endpoint exists. Planned design: the app
  //    mirrors pending uploads into an IndexedDB outbox that this worker can
  //    send without the Dart runtime or the Drift database.
}
