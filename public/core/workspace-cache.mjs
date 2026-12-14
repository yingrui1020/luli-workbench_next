const DB_NAME = 'luli-workbench-cache-v1';
const STORE_NAME = 'pages';
const MAX_ENTRIES = 24;
const MAX_MEMORY_ENTRIES = 60;
const DEFAULT_TTL_MS = 5 * 60 * 1000;

let dbPromise = null;
let encryptedOnly = false;
export function useScopedCache() {
  encryptedOnly = true;
  invalidateMemoryCache();
}
const memoryStore = new Map();

function pruneMemory() {
  if (memoryStore.size <= MAX_MEMORY_ENTRIES) return;
  const entries = [...memoryStore.entries()].sort(
    (a, b) => (a[1].savedAt || 0) - (b[1].savedAt || 0)
  );
  for (const [key] of entries.slice(0, memoryStore.size - MAX_MEMORY_ENTRIES)) {
    memoryStore.delete(key);
  }
}

export function getMemoryCache(key, { maxAgeMs = DEFAULT_TTL_MS } = {}) {
  if (!key) return null;
  const entry = memoryStore.get(key);
  if (!entry) return null;
  const ttl = maxAgeMs ?? entry.ttlMs ?? DEFAULT_TTL_MS;
  const age = Date.now() - (entry.savedAt || 0);
  return {
    ...entry,
    stale: ttl > 0 ? age > ttl : false,
  };
}

export function setMemoryCache(
  key,
  { etag = null, revision = null, data, ttlMs = DEFAULT_TTL_MS } = {}
) {
  if (!key || data === undefined) return;
  memoryStore.set(key, { key, etag, revision, data, ttlMs, savedAt: Date.now() });
  pruneMemory();
}

export function hasWarmCache(prefixOrKey) {
  if (!prefixOrKey) return false;
  if (memoryStore.has(prefixOrKey)) return true;
  for (const key of memoryStore.keys()) {
    if (key.startsWith(prefixOrKey)) return true;
  }
  return false;
}

export function invalidateMemoryCache(prefix = null) {
  if (!prefix) {
    memoryStore.clear();
    return;
  }
  for (const key of [...memoryStore.keys()]) {
    if (key === prefix || key.startsWith(prefix)) memoryStore.delete(key);
  }
}

function openDb() {
  if (encryptedOnly) return Promise.resolve(null);
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (dbPromise) return dbPromise;
  dbPromise = new Promise(resolve => {
    try {
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: 'key' });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return dbPromise;
}

export async function getCachedWorkspace(key) {
  if (!key) return null;
  const mem = memoryStore.get(key);
  if (mem) return mem;
  const db = await openDb();
  if (!db) return null;
  return new Promise(resolve => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(key);
      req.onsuccess = () => {
        const result = req.result || null;
        if (result) {
          memoryStore.set(key, result);
          pruneMemory();
        }
        resolve(result);
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function putCachedWorkspace(key, { etag = null, revision = null, data }) {
  if (!key || !data) return;
  const record = { key, etag, revision, data, savedAt: Date.now() };
  memoryStore.set(key, record);
  pruneMemory();
  const db = await openDb();
  if (!db) return;
  return new Promise(resolve => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.put(record);
      const allReq = store.getAll();
      allReq.onsuccess = () => {
        const items = allReq.result || [];
        if (items.length > MAX_ENTRIES) {
          items
            .sort((a, b) => (a.savedAt || 0) - (b.savedAt || 0))
            .slice(0, items.length - MAX_ENTRIES)
            .forEach(item => store.delete(item.key));
        }
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function invalidateWorkspaceCache(ontologyId = null) {
  if (!ontologyId) {
    memoryStore.clear();
  } else {
    const prefix =
      ontologyId.endsWith('/') || ontologyId.endsWith(':') ? ontologyId : `${ontologyId}/`;
    invalidateMemoryCache(prefix);
  }
  const db = await openDb();
  if (!db) return;
  return new Promise(resolve => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      if (!ontologyId) {
        store.clear();
      } else {
        const prefix =
          ontologyId.endsWith('/') || ontologyId.endsWith(':') ? ontologyId : `${ontologyId}/`;
        const keysReq = store.getAllKeys();
        keysReq.onsuccess = () => {
          for (const key of keysReq.result || []) {
            if (typeof key === 'string' && key.startsWith(prefix)) store.delete(key);
          }
        };
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function readSwrCache(key, { persist = false, maxAgeMs = DEFAULT_TTL_MS } = {}) {
  const mem = getMemoryCache(key, { maxAgeMs });
  if (mem) return mem;
  if (!persist) return null;
  const persisted = await getCachedWorkspace(key);
  if (!persisted) return null;
  const age = Date.now() - (persisted.savedAt || 0);
  return {
    ...persisted,
    stale: maxAgeMs > 0 ? age > maxAgeMs : false,
  };
}

export async function writeSwrCache(
  key,
  { etag = null, revision = null, data } = {},
  { persist = false, ttlMs = DEFAULT_TTL_MS } = {}
) {
  if (!key || data === undefined) return;
  setMemoryCache(key, { etag, revision, data, ttlMs });
  if (persist) {
    await putCachedWorkspace(key, { etag, revision, data });
  }
}

export async function invalidateSwrCache(prefix = null) {
  invalidateMemoryCache(prefix);
  await invalidateWorkspaceCache(prefix);
}
