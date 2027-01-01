// Service Worker for Daedalus PWA
// BEGIN GENERATED BRANDING (scripts/generate-branding.js; do not edit)
// prettier-ignore
const BRANDING = {
  "assets": {
    "/favicon.png": "/favicon.png?v=43e6b4979f3e136e",
    "/apple-touch-icon.png": "/apple-touch-icon.png?v=4227c25d7715de6c",
    "/apple-touch-icon-dark.png": "/apple-touch-icon-dark.png?v=0e59071a47028544",
    "/icons/icon-120x120.png": "/icons/icon-120x120.png?v=b215ac1a88dbbad1",
    "/icons/icon-144x144.png": "/icons/icon-144x144.png?v=5ba7912d63634efb",
    "/icons/icon-152x152.png": "/icons/icon-152x152.png?v=fa89e79bd958a483",
    "/icons/icon-16x16.png": "/icons/icon-16x16.png?v=8f75db6fd86afafe",
    "/icons/icon-180x180.png": "/icons/icon-180x180.png?v=f4c1f8efd93d4a45",
    "/icons/icon-192x192.png": "/icons/icon-192x192.png?v=9a3a268af07e9748",
    "/icons/icon-32x32.png": "/icons/icon-32x32.png?v=2ab74b9c1916776c",
    "/icons/icon-48x48.png": "/icons/icon-48x48.png?v=987facfadb6dd6e6",
    "/icons/icon-512x512-maskable.png": "/icons/icon-512x512-maskable.png?v=43e6b4979f3e136e",
    "/icons/icon-512x512.png": "/icons/icon-512x512.png?v=43e6b4979f3e136e",
    "/icons/icon-72x72.png": "/icons/icon-72x72.png?v=fe0003e4b0c55ce2",
    "/icons/icon-96x96.png": "/icons/icon-96x96.png?v=70ff6d5181094bbf"
  },
  "manifest": "/manifest.json?v=4e834b42ef922038",
  "version": "7b229613a4877b08"
};
// END GENERATED BRANDING
const CACHE_NAME = `daedalus-v3-${BRANDING.version}`;
const RUNTIME_CACHE = 'daedalus-runtime';
const LEGACY_PRIVATE_CACHE = 'daedalus-conversations-v1';

// Standardized logging for service worker
const swLog = {
  info: (msg, data) =>
    console.log(`[INFO] [SW] ${msg}`, data !== undefined ? data : ''),
  warn: (msg, data) =>
    console.warn(`[WARN] [SW] ${msg}`, data !== undefined ? data : ''),
  error: (msg, data) =>
    console.error(`[ERROR] [SW] ${msg}`, data !== undefined ? data : ''),
  debug: (msg, data) =>
    console.log(`[DEBUG] [SW] ${msg}`, data !== undefined ? data : ''),
};

// Optimized cache configuration for lower memory footprint
const MAX_CACHE_SIZE = 15 * 1024 * 1024; // Reduced to 15MB max cache size
const MAX_CACHE_ITEMS = 30; // Reduced maximum number of cached items
const CACHE_EXPIRY_TIME = 24 * 60 * 60 * 1000; // Reduced to 1 day
const MAX_IMAGE_CACHE_SIZE = 5 * 1024 * 1024; // 5MB for images specifically
const MAX_IMAGE_ITEMS = 10; // Max 10 cached images
// Assets to cache on install
const STATIC_ASSETS = [
  '/',
  ...Object.values(BRANDING.assets),
  BRANDING.manifest,
  '/offline.html',
];
// The build writes the hashed chunk list for the app shell to this manifest
// (scripts/inject-precache.js). Reading it at install keeps this file static:
// a build never rewrites a tracked source, and a development server without
// a build simply precaches the static assets only.
const BUILD_PRECACHE_MANIFEST = '/precache-manifest.json';
const ALL_PRECACHE_URLS = new Set(
  STATIC_ASSETS.map((asset) => new URL(asset, self.location.origin).href),
);

async function loadBuildPrecache() {
  try {
    const response = await fetch(BUILD_PRECACHE_MANIFEST, {
      cache: 'no-cache',
    });
    if (!response.ok) return [];
    const urls = await response.json();
    if (!Array.isArray(urls)) return [];
    const chunks = urls.filter(
      (url) => typeof url === 'string' && url.startsWith('/_next/static/'),
    );
    for (const url of chunks) {
      ALL_PRECACHE_URLS.add(new URL(url, self.location.origin).href);
    }
    return chunks;
  } catch (error) {
    swLog.warn('Build precache manifest unavailable', error);
    return [];
  }
}

// A worker lifetime that starts without install or activate (browsers stop
// idle workers and start them again for the next fetch) has not read the
// build manifest. The precache bucket itself records what was installed, so
// routing indexes its keys once per lifetime before choosing a bucket. This
// index is kept apart from ALL_PRECACHE_URLS: activation prunes entries the
// current manifest no longer lists, which must include earlier builds' keys.
let installedPrecache = null;

function loadInstalledPrecache() {
  return (installedPrecache ??= caches
    .open(CACHE_NAME)
    .then((cache) => cache.keys())
    .then(
      (requests) =>
        new Set(
          requests.map(
            (request) => new URL(request.url, self.location.origin).href,
          ),
        ),
    )
    .catch((error) => {
      swLog.warn('Precache index unavailable', error);
      installedPrecache = null;
      return new Set();
    }));
}

function isHashedStaticAsset(url) {
  // Next.js content-hashes these names, so a cached copy never goes stale.
  return (
    url.origin === self.location.origin &&
    url.pathname.startsWith('/_next/static/')
  );
}

function isPrecachedUrl(value) {
  try {
    // Compare complete normalized cache keys. Substring checks are unsafe here:
    // the app-shell key `/` is contained in every absolute runtime URL and
    // previously made every entry immune to LRU eviction.
    return ALL_PRECACHE_URLS.has(new URL(value, self.location.origin).href);
  } catch {
    return false;
  }
}

// LRU Cache Manager with memory pressure detection
class CacheManager {
  constructor(cacheName, maxSize, maxItems) {
    this.cacheName = cacheName;
    this.cacheMetadata = new Map();
    this.memoryPressureThreshold = 0.7; // 70% storage usage triggers cleanup
    this.initialization = null;
    this.operations = Promise.resolve();
    this.contentTypeLimits = {
      image: { maxSize: MAX_IMAGE_CACHE_SIZE, maxItems: MAX_IMAGE_ITEMS },
      api: { maxSize: 5 * 1024 * 1024, maxItems: 10 },
      default: { maxSize: maxSize, maxItems: maxItems },
    };
  }

  init() {
    // A worker can restart without another install event. Initialize lazily for
    // every lifetime, and share the load across concurrent cache operations.
    return (this.initialization ??= this.loadMetadata());
  }

  mutate(operation) {
    // Keep limit checks and metadata updates in the same ordered operation.
    // Network requests and response sizing remain concurrent.
    const result = this.operations.then(async () => {
      await this.init();
      return operation();
    });
    this.operations = result.catch(() => {});
    return result;
  }

  async loadMetadata() {
    // Load metadata from IndexedDB if available
    if ('indexedDB' in self) {
      try {
        const db = await this.openDB();
        const tx = db.transaction(['cache-metadata'], 'readonly');
        const store = tx.objectStore('cache-metadata');
        const allData = await this.promisifyRequest(store.getAll());

        allData.forEach((item) => {
          this.cacheMetadata.set(item.url, {
            size: item.size,
            timestamp: item.timestamp,
            accessCount: item.accessCount || 0,
            contentType: item.contentType || 'default',
          });
        });
      } catch (err) {
        swLog.warn('Failed to load cache metadata', err);
      }
    }
  }

  async openDB() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open('DaedalusCacheDB', 1);

      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result);

      request.onupgradeneeded = (event) => {
        const db = event.target.result;
        if (!db.objectStoreNames.contains('cache-metadata')) {
          db.createObjectStore('cache-metadata', { keyPath: 'url' });
        }
      };
    });
  }

  promisifyRequest(request) {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  getContentType(request, response) {
    // Check response content type
    const contentType = response.headers.get('content-type');
    if (contentType) {
      if (contentType.includes('image/')) return 'image';
      if (contentType.includes('application/json')) return 'api';
    }

    // Check URL patterns
    const url = request.url;
    if (/\.(jpg|jpeg|png|gif|webp|svg|ico)$/i.test(url)) return 'image';
    if (/\/api\//i.test(url)) return 'api';

    return 'default';
  }

  async addToCache(cache, request, response) {
    await this.init();
    const url = request.url;
    const clonedResponse = response.clone();
    const contentType = this.getContentType(request, response);

    // Get content-type specific limits
    const limits =
      this.contentTypeLimits[contentType] || this.contentTypeLimits.default;

    // Estimate size from content-length header or response
    let size = 0;
    const contentLength = response.headers.get('content-length');
    if (contentLength) {
      size = parseInt(contentLength, 10);
    } else {
      // Estimate size from response body
      try {
        const blob = await clonedResponse.blob();
        size = blob.size;
      } catch (err) {
        size = 1024; // Default 1KB estimate
      }
    }

    // Skip caching if item is too large for its type
    if (size > limits.maxSize / 2) {
      swLog.debug(
        `Skipping cache for large ${contentType} item: ${url} (${(
          size / 1024
        ).toFixed(1)}KB)`,
      );
      return;
    }

    return this.mutate(async () => {
      // Check if we need to evict items
      await this.enforceLimit(cache, size, contentType, url);

      // Add to cache
      await cache.put(request, response);

      // Update metadata
      this.cacheMetadata.set(url, {
        size,
        timestamp: Date.now(),
        accessCount: 1,
        contentType,
      });

      await this.saveMetadata(url);
    });
  }

  async enforceLimit(cache, newItemSize, contentType = 'default', replacedUrl) {
    const limits =
      this.contentTypeLimits[contentType] || this.contentTypeLimits.default;
    let totalSizeByType = { image: 0, api: 0, default: 0 };
    let itemCountByType = { image: 0, api: 0, default: 0 };

    // Calculate current cache size by type
    for (const [url, metadata] of this.cacheMetadata) {
      if (url === replacedUrl) continue;
      const type = metadata.contentType || 'default';
      totalSizeByType[type] = (totalSizeByType[type] || 0) + metadata.size;
      itemCountByType[type] = (itemCountByType[type] || 0) + 1;
    }

    // Add new item to counts
    totalSizeByType[contentType] += newItemSize;
    itemCountByType[contentType] += 1;

    // Evict items if necessary for specific content type
    while (
      (totalSizeByType[contentType] > limits.maxSize ||
        itemCountByType[contentType] > limits.maxItems) &&
      this.cacheMetadata.size > 0
    ) {
      const urlToEvict = this.findLRUItemByType(contentType, replacedUrl);
      if (!urlToEvict) break;

      const metadata = this.cacheMetadata.get(urlToEvict);
      if (metadata) {
        const type = metadata.contentType || 'default';
        totalSizeByType[type] -= metadata.size;
        itemCountByType[type] -= 1;
      }

      await cache.delete(urlToEvict);
      this.cacheMetadata.delete(urlToEvict);
      await this.deleteMetadata(urlToEvict);

      swLog.debug(`Evicted ${contentType} from cache: ${urlToEvict}`);
    }
  }

  findLRUItemByType(contentType, excludedUrl) {
    let lruUrl = null;
    let lruScore = -1;

    for (const [url, metadata] of this.cacheMetadata.entries()) {
      if (url === excludedUrl) continue;
      // Only consider items of the specified content type
      if ((metadata.contentType || 'default') !== contentType) continue;

      // Skip static assets
      if (isPrecachedUrl(url)) continue;

      // Calculate LRU score (higher is better candidate for eviction)
      const age = Date.now() - metadata.timestamp;
      const score = age / ((metadata.accessCount || 0) + 1);

      if (score > lruScore) {
        lruScore = score;
        lruUrl = url;
      }
    }

    return lruUrl;
  }

  async updateAccess(url) {
    return this.mutate(async () => {
      const metadata = this.cacheMetadata.get(url);
      if (metadata) {
        metadata.accessCount++;
        metadata.timestamp = Date.now();
        await this.saveMetadata(url);
      }
    });
  }

  async saveMetadata(url) {
    if (!('indexedDB' in self)) return;

    try {
      const db = await this.openDB();
      const tx = db.transaction(['cache-metadata'], 'readwrite');
      const store = tx.objectStore('cache-metadata');

      const metadata = this.cacheMetadata.get(url);
      if (metadata) {
        await this.promisifyRequest(
          store.put({
            url,
            ...metadata,
          }),
        );
      }
    } catch (err) {
      swLog.error('Failed to save cache metadata', err);
    }
  }

  async deleteMetadata(url) {
    if (!('indexedDB' in self)) return;

    try {
      const db = await this.openDB();
      const tx = db.transaction(['cache-metadata'], 'readwrite');
      const store = tx.objectStore('cache-metadata');
      await this.promisifyRequest(store.delete(url));
    } catch (err) {
      swLog.error('Failed to delete cache metadata', err);
    }
  }

  async cleanupExpiredItems(cache) {
    return this.mutate(async () => {
      const now = Date.now();
      const expiredUrls = [];

      for (const [url, metadata] of this.cacheMetadata.entries()) {
        if (now - metadata.timestamp > CACHE_EXPIRY_TIME) {
          expiredUrls.push(url);
        }
      }

      for (const url of expiredUrls) {
        await cache.delete(url);
        this.cacheMetadata.delete(url);
        await this.deleteMetadata(url);
        swLog.info(`Cleaned up expired cache item: ${url}`);
      }
    });
  }

  async checkMemoryPressure() {
    return this.mutate(async () => {
      // Check if we're approaching storage quota
      if ('storage' in navigator && 'estimate' in navigator.storage) {
        try {
          const estimate = await navigator.storage.estimate();
          if (estimate.usage && estimate.quota) {
            const usageRatio = estimate.usage / estimate.quota;

            if (usageRatio > this.memoryPressureThreshold) {
              swLog.warn(
                `Memory pressure detected: ${(usageRatio * 100).toFixed(
                  1,
                )}% of quota used`,
              );

              // Aggressively clean up cache
              const cache = await caches.open(this.cacheName);

              // Remove different percentages based on content type
              const removalTargets = {
                image: 0.8, // Remove 80% of images
                api: 0.5, // Remove 50% of API responses
                default: 0.6, // Remove 60% of other content
              };

              let totalRemoved = 0;
              for (const [contentType, removalRatio] of Object.entries(
                removalTargets,
              )) {
                const itemsOfType = Array.from(
                  this.cacheMetadata.entries(),
                ).filter(
                  ([, meta]) => (meta.contentType || 'default') === contentType,
                );

                const itemsToRemove = Math.ceil(
                  itemsOfType.length * removalRatio,
                );

                for (let i = 0; i < itemsToRemove; i++) {
                  const urlToEvict = this.findLRUItemByType(contentType);
                  if (urlToEvict) {
                    await cache.delete(urlToEvict);
                    this.cacheMetadata.delete(urlToEvict);
                    await this.deleteMetadata(urlToEvict);
                    totalRemoved++;
                  }
                }
              }

              swLog.info(
                `Cleared ${totalRemoved} items due to memory pressure`,
              );
            }
          }
        } catch (error) {
          swLog.error('Error checking storage estimate', error);
        }
      }
    });
  }
}

// Initialize cache manager
const cacheManager = new CacheManager(
  RUNTIME_CACHE,
  MAX_CACHE_SIZE,
  MAX_CACHE_ITEMS,
);

// Track if we should run background tasks (battery-aware)
let backgroundTasksEnabled = true;

// Listen for messages to enable/disable background tasks
self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SET_BACKGROUND_TASKS') {
    backgroundTasksEnabled = event.data.enabled;
    swLog.info(
      `Background tasks ${backgroundTasksEnabled ? 'enabled' : 'disabled'}`,
    );
  }
});

// Check memory pressure periodically - reduced frequency for battery efficiency
// Only runs every 5 minutes instead of every minute
setInterval(() => {
  if (backgroundTasksEnabled) {
    return cacheManager.checkMemoryPressure();
  }
}, 5 * 60000); // Check every 5 minutes (reduced from 1 minute)

// Install event - cache static assets and App Shell
self.addEventListener('install', (event) => {
  event.waitUntil(
    Promise.all([
      Promise.all([caches.open(CACHE_NAME), loadBuildPrecache()]).then(
        ([cache, buildPrecache]) =>
          // Revalidate the unversioned shell/offline page even when the HTTP
          // cache still contains a response from the previous deployment.
          cache.addAll(
            STATIC_ASSETS.concat(buildPrecache).map(
              (url) => new Request(url, { cache: 'reload' }),
            ),
          ),
      ),
      cacheManager.init(),
    ]),
  );
  // Skip waiting and activate immediately
  self.skipWaiting();
});

// Precache entries of earlier builds share CACHE_NAME (its version tracks
// branding, not the build), are never served once their chunk URLs leave the
// manifest, and sit outside the runtime cache's LRU and expiry. Drop them so
// the bucket does not grow with every deployment.
async function pruneStalePrecacheEntries() {
  // Without the manifest the current build's chunks are unknown; pruning
  // then would remove entries this install just added.
  if (!(await loadBuildPrecache()).length) return;
  const cache = await caches.open(CACHE_NAME);
  const requests = await cache.keys();
  await Promise.all(
    requests
      .filter((request) => !isPrecachedUrl(request.url))
      .map((request) => cache.delete(request)),
  );
}

// Activate event - clean up old caches
self.addEventListener('activate', (event) => {
  event.waitUntil(
    Promise.all([
      caches.keys().then((cacheNames) => {
        return Promise.all(
          cacheNames
            .filter((name) => name !== CACHE_NAME && name !== RUNTIME_CACHE)
            .map((name) => caches.delete(name)),
        );
      }),
      pruneStalePrecacheEntries().catch((error) =>
        swLog.warn('Stale precache cleanup failed', error),
      ),
      // Clean up expired items on activation
      caches.open(RUNTIME_CACHE).then((cache) => {
        return cacheManager.cleanupExpiredItems(cache);
      }),
    ]),
  );
  // Take control of all pages immediately
  self.clients.claim();
});

// Fetch event - serve from cache, fallback to network
self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);

  // Pass non-GET requests (POST, PUT, DELETE, etc.) directly to the network.
  // IMPORTANT: On iOS Safari in standalone PWA mode, a bare `return` without
  // `event.respondWith()` can silently swallow the request. Explicitly proxying
  // through `fetch(request)` ensures the request always reaches the server.
  if (request.method !== 'GET') {
    event.respondWith(
      fetch(request).catch(
        () =>
          new Response(JSON.stringify({ error: 'Network request failed' }), {
            status: 503,
            headers: { 'Content-Type': 'application/json' },
          }),
      ),
    );
    return;
  }

  // Skip websocket connections
  if (url.protocol === 'ws:' || url.protocol === 'wss:') {
    return;
  }

  // Voice Studio shares this HTTPS origin so browser microphone APIs are
  // available, but its workspace and artifact responses are private. Let the
  // authenticated gateway handle every GET without service-worker caching.
  if (
    url.pathname === '/voice-studio' ||
    url.pathname.startsWith('/voice-studio/')
  ) {
    return;
  }

  // Authenticated APIs are never handled or cached by the service worker.
  if (url.pathname.startsWith('/api/')) {
    return;
  }

  // Old open pages and installed apps can still request unversioned branding.
  // Revalidate these URLs instead of serving the old year-long HTTP/SW cache.
  if (
    url.origin === self.location.origin &&
    (BRANDING.assets[url.pathname] || url.pathname === '/manifest.json') &&
    url.pathname + url.search !==
      (BRANDING.assets[url.pathname] || BRANDING.manifest)
  ) {
    event.respondWith(
      fetch(request, { cache: 'no-cache' })
        .then(async (response) => {
          if (response.status === 200) {
            const cache = await caches.open(RUNTIME_CACHE);
            await cacheManager.addToCache(cache, request, response.clone());
          }
          return response;
        })
        .catch(async () => {
          const runtime = await caches.open(RUNTIME_CACHE);
          const precache = await caches.open(CACHE_NAME);
          return (
            (await runtime.match(request)) ||
            (await precache.match(
              BRANDING.assets[url.pathname] || BRANDING.manifest,
            )) ||
            Response.error()
          );
        }),
    );
    return;
  }

  // Network-first strategy for HTML pages with App Shell fallback
  if (
    request.mode === 'navigate' ||
    request.headers.get('accept')?.includes('text/html')
  ) {
    event.respondWith(
      fetch(request)
        .then(async (response) => {
          if (response.status === 200) {
            const cache = await caches.open(RUNTIME_CACHE);
            await cacheManager.addToCache(cache, request, response.clone());
          }
          return response;
        })
        .catch(async () => {
          // Fallback to cache
          const runtime = await caches.open(RUNTIME_CACHE);
          const precache = await caches.open(CACHE_NAME);
          const cachedResponse =
            (await runtime.match(request)) || (await precache.match(request));
          if (cachedResponse) return cachedResponse;

          // If not in cache and it's a navigation, try App Shell then offline page
          if (request.mode === 'navigate') {
            const appShell = await precache.match('/');
            if (appShell) return appShell;

            const offlinePage = await precache.match('/offline.html');
            if (offlinePage) return offlinePage;
          }

          // Return a proper error response instead of null (null is not a valid
          // Response and causes a TypeError inside respondWith).
          return new Response('Offline - no cached version available', {
            status: 503,
            headers: { 'Content-Type': 'text/plain' },
          });
        }),
    );
    return;
  }

  // Read and refresh the SAME bucket. Global caches.match() could repeatedly
  // return a stale install entry even after its runtime copy had been refreshed.
  const immutable = isHashedStaticAsset(url);
  event.respondWith(
    loadInstalledPrecache().then(async (installed) => {
      const precached =
        isPrecachedUrl(request.url) || installed.has(request.url);
      const cache = await caches.open(precached ? CACHE_NAME : RUNTIME_CACHE);
      const refresh = async () => {
        const response = await (immutable
          ? fetch(request)
          : fetch(request, { cache: 'no-cache' }));
        const contentLength = response.headers.get('content-length');
        const size = contentLength ? parseInt(contentLength, 10) : 0;
        if (response.status === 200 && size < 5 * 1024 * 1024) {
          if (precached) await cache.put(request, response.clone());
          else await cacheManager.addToCache(cache, request, response.clone());
        }
        return response;
      };

      const cachedResponse = await cache.match(request);
      if (cachedResponse) {
        // Update access count for LRU
        if (!precached) cacheManager.updateAccess(request.url);

        // Hashed assets cannot change; anything else is refreshed in the
        // background while the cached copy is returned.
        if (!immutable) {
          event.waitUntil(
            refresh().catch(() => {
              /* Ignore network errors */
            }),
          );
        }
        return cachedResponse;
      }

      // Not in cache, fetch from network
      return refresh();
    }),
  );
});

// Clear caches that may hold user-private data so one user's offline-cached
// data is never served to the next user on a shared device. Private API
// responses are no longer cached; the legacy cache is still deleted during
// upgrades and identity changes. RUNTIME_CACHE holds HTML navigations.
async function clearPrivateCaches() {
  try {
    await cacheManager.mutate(async () => {
      await Promise.all([
        caches.delete(LEGACY_PRIVATE_CACHE),
        caches.delete(RUNTIME_CACHE),
      ]);
      // RUNTIME_CACHE was just dropped — reset the in-memory LRU accounting so it
      // does not reference evicted entries.
      cacheManager.cacheMetadata.clear();
      // Also wipe the persisted LRU metadata so the in-memory clear is not undone
      // when the worker reloads metadata from IndexedDB on next startup.
      if ('indexedDB' in self) {
        try {
          const db = await cacheManager.openDB();
          const tx = db.transaction(['cache-metadata'], 'readwrite');
          await cacheManager.promisifyRequest(
            tx.objectStore('cache-metadata').clear(),
          );
        } catch (err) {
          swLog.warn('Failed to clear persisted cache metadata', err);
        }
      }
    });
    swLog.info('Cleared private caches on identity change');
  } catch (error) {
    swLog.error('Error clearing private caches', error);
  }
}

// Message event handler for cache management
self.addEventListener('message', (event) => {
  // Clear user-private caches on login/logout (shared-device PII protection)
  // The page deletes the same buckets itself before posting this message
  // (utils/app/pwa.ts), so it does not wait for a reply; this resets the
  // worker's LRU accounting for the dropped runtime cache.
  if (event.data && event.data.type === 'CLEAR_PRIVATE_CACHES') {
    event.waitUntil(clearPrivateCaches());
  }
});

// Periodic cleanup task - reduced frequency for battery efficiency
// Runs every 4 hours instead of every hour, only when background tasks enabled
setInterval(() => {
  if (backgroundTasksEnabled) {
    caches
      .open(RUNTIME_CACHE)
      .then(async (cache) => {
        await cacheManager.cleanupExpiredItems(cache);
        swLog.info('Periodic cache cleanup completed');
      })
      .catch((error) => {
        swLog.error('Periodic cache cleanup failed', error);
      });
  }
}, 4 * 60 * 60 * 1000); // 4 hours (increased from 1 hour for battery efficiency)
