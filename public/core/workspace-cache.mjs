const DB_NAME = 'luli-workbench-cache-v1';
const STORE_NAME = 'pages';
const MAX_ENTRIES = 24;

let dbPromise = null;

function openDb() {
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
  const db = await openDb();
  if (!db) return null;
  return new Promise(resolve => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function putCachedWorkspace(key, { etag = null, revision = null, data }) {
  if (!key || !data) return;
  const db = await openDb();
  if (!db) return;
  return new Promise(resolve => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.put({ key, etag, revision, data, savedAt: Date.now() });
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
  const db = await openDb();
  if (!db) return;
  return new Promise(resolve => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      if (!ontologyId) {
        store.clear();
      } else {
        const prefix = `${ontologyId}/`;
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
