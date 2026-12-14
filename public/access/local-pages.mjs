import { pageList, defaults, maxPage } from '../../src/shared/page-list.mjs';
let byId = new Map(),
  byPath = new Map(),
  catalog = [];

// Only encrypted first-page payloads and their size/timestamps live on disk.
// The keys come back with the existing login check. Never persist a key.
const network = window.fetch.bind(window);
const bundles = {
  home: ['/home/home-workspace.mjs', '/home/home-charts.mjs', '/core/reading-markdown.mjs'],
  materials: [
    '/materials/catalog-ui.mjs',
    '/materials/materials-ui.mjs',
    '/materials/catalog-removals.mjs',
    '/materials/catalog-records.mjs',
    '/materials/material-sync-ui.mjs',
    '/materials/material-search-results.mjs',
  ],
  people: ['/people/people-ui.mjs', '/people/person-avatar.mjs', '/materials/catalog-ui.mjs'],
  ontology: [
    '/ontology/workbench.mjs',
    '/ontology/ontology-workspace.mjs',
    '/ontology/ontology-model.mjs',
  ],
  agents: ['/ontology/workbench.mjs', '/agents/agents-ui.mjs'],
  projects: ['/projects/project-workspace.mjs'],
};
const warmed = new Set(),
  entries = new Map(),
  errors = new Map(),
  partial = new Map();
const listeners = new Set();
const notify = () => listeners.forEach(fn => fn());
const queue = [];
const foreground = new Set();
// These pages can receive a new version on every agent progress update.
const frequent = new Set(['projects', 'agents', 'collections']);
const refreshInterval = 60000;

let session = '',
  tickets = {},
  pins = [],
  current,
  dbTask,
  hydrated = Promise.resolve(),
  idle,
  online = true,
  problem = '';
const storeName = 'luli-encrypted-page-cache-v1';
const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel(storeName) : null;
const ticket = id => tickets[id]?.[0];
let pinUser = '';
const pinKey = () => storeName + ':favorites:' + pinUser;
const stored = id => !!ticket(id) && entries.get(id)?.stamp === ticket(id);
const changed = (id, stamp) => stamp !== ticket(id) || !session;
const isFree = () =>
  !foreground.size &&
  !document.hidden &&
  navigator.onLine &&
  !navigator.connection?.saveData &&
  online;
export const listenPages = fn => listeners.add(fn);

// Let a slow first page finish saving before idle preloads compete for the same connection.
export function beginPageRequest(path) {
  if (!byPath.has(path)) return;
  const request = {};
  foreground.add(request);
  return () => {
    foreground.delete(request);
    if (!foreground.size) schedule();
  };
}

function openDb() {
  if (!dbTask)
    dbTask = new Promise((resolve, reject) => {
      const request = indexedDB.open(storeName, 1);
      request.onupgradeneeded = () => {
        for (const table of ['rows', 'info']) request.result.createObjectStore(table);
      };
      request.onsuccess = () => resolve(request.result);
      request.onblocked = request.onerror = () => reject(Error('本机存储不可用'));
    });
  return dbTask;
}
async function read(table, id) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const store = db.transaction(table).objectStore(table);
    const r = id ? store.get(id) : store.getAll();
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
async function write(info, bytes) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['rows', 'info'], 'readwrite');
    for (const key of ['rows', 'info']) {
      const store = tx.objectStore(key);
      if (info) store.put(key === 'rows' ? bytes : info, info.id);
      else store.clear();
    }
    tx.oncomplete = () => resolve();
    tx.onabort = tx.onerror = () => reject(Error('本机存储不可用'));
  });
}
async function cryptoKey(id) {
  const key = Uint8Array.from(atob(tickets[id][1]), c => c.charCodeAt(0));
  return crypto.subtle.importKey('raw', key, 'AES-GCM', false, ['encrypt', 'decrypt']);
}
async function save(page, stamp, parts) {
  const id = page.id;
  if (changed(id, stamp)) return;
  const plain = new TextEncoder().encode(JSON.stringify(parts));
  if (plain.length > maxPage) throw Error('页面过大，按需加载');
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const bytes = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await cryptoKey(id), plain);
  if (changed(id, stamp)) return;
  const info = { id, stamp, session, iv, bytes: bytes.byteLength, time: Date.now() };
  await write(info, bytes);
  if (changed(id, stamp)) return;
  entries.set(id, info);
  errors.delete(id);
  channel?.postMessage({ id, session });
  notify();
}
async function scan(owner) {
  try {
    const list = await read('info');
    if (session !== owner) return;
    for (const item of list)
      if (item.session === owner && byId.has(item.id)) entries.set(item.id, item);
  } catch {
    problem = '本机存储不可用，仍可在线浏览';
  }
  notify();
}
if (channel)
  channel.onmessage = e => {
    if (session && session === e.data.session) void scan(session);
  };
function readPins() {
  const allowed = new Set(catalog.map(p => p.id).filter(id => id !== 'home'));
  let selected = allowed.has('reading') ? ['reading'] : defaults;
  try {
    const list = JSON.parse(localStorage.getItem(pinKey()));
    if (Array.isArray(list)) selected = list;
  } catch {}
  return [...new Set(selected.filter(id => allowed.has(id)))];
}
window.addEventListener('storage', ev => {
  if (ev.key === pinKey()) {
    pins = readPins();
    notify();
    schedule();
  }
});

export function clearPages() {
  pinUser = '';
  session = '';
  tickets = {};
  pins = [];
  queue.length = 0;
  entries.clear();
  partial.clear();
  errors.clear();
  current?.abort.abort();
  clearTimeout(idle);
  void write(null).catch(() => {});
  notify();
}
export function bindPages(model) {
  const fresh = model.tickets;
  const routes = pageList(model.day, model.ontology);
  const first = session !== model.instance;
  byId = routes.byId;
  byPath = routes.byPath;
  catalog = routes.catalog.filter(page => Object.hasOwn(fresh, page.id));
  if (first) {
    if (!globalThis.crypto?.subtle || !globalThis.indexedDB)
      problem = '当前浏览器无法加密保存，请使用 HTTPS 或本机地址。仍可在线浏览。';
    session = model.instance;
    pinUser = model.view.id;
    pins = readPins();
    entries.clear();
    hydrated = problem ? Promise.resolve() : scan(session);
  }
  for (const { id } of catalog)
    if (ticket(id) !== fresh[id]?.[0]) {
      partial.delete(id);
      errors.delete(id);
      if (current?.id === id) current.abort.abort();
    }
  tickets = fresh;
  pins = pins.filter(id => !!ticket(id));
  notify();
  void hydrated.then(schedule);
}
export function setOnline(state) {
  online = state;
  if (state) schedule();
}
export function pageState() {
  return {
    problem,
    active: current?.id,
    rest: queue.length,
    pages: catalog.map(page => {
      const { id } = page,
        entry = entries.get(id);
      return {
        ...page,
        ready: stored(id),
        saved: entry?.time,
        bytes: entry?.bytes || 0,
        auto: id === 'home' || pins.includes(id),
        error: errors.get(id),
        busy: current?.id === id,
        queued: queue.some(job => job.id === id),
      };
    }),
  };
}

// Intercept exact, unfiltered GET requests from the actual pages. A miss
// falls through to the original page loader (including its retry controls).
export async function localResponse(path, signal) {
  const page = byPath.get(path);
  if (!page || !session || !ticket(page.id) || !online || !navigator.onLine) return null;
  const { id } = page,
    stamp = ticket(id);
  await hydrated;
  if (!stored(id) || changed(id, stamp)) return null;
  try {
    const info = entries.get(id);
    const bytes = await read('rows', id);
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: info.iv },
      await cryptoKey(id),
      bytes
    );
    if (changed(id, stamp) || !online) return null;
    signal?.throwIfAborted();
    const body = JSON.parse(new TextDecoder().decode(plain))[path];
    if (body == null) throw Error('缓存不完整');
    return Response.json(body);
  } catch (error) {
    if (signal?.aborted) throw error;
    if (!changed(id, stamp)) {
      entries.delete(id);
      notify();
    }
    return null;
  }
}
export async function rememberResponse(path, response) {
  const page = byPath.get(path);
  if (!page || !session || !response.ok || problem) return;
  const { id, paths } = page,
    stamp = response.headers.get('X-Page-Stamp');
  if (!stamp || changed(id, stamp) || Number(response.headers.get('Content-Length')) > maxPage)
    return;
  try {
    const body = await response.clone().json();
    if (body.dataUnavailable) return;
    if (changed(id, stamp)) return;
    const parts = partial.get(id) || {};
    parts[path] = body;
    if (paths.every(p => Object.hasOwn(parts, p))) {
      partial.delete(id);
      await save(page, stamp, parts);
    } else partial.set(id, parts);
  } catch {
    if (!changed(id, stamp)) {
      errors.set(id, '保存失败');
      notify();
    }
  }
}
async function warmCode(page, signal) {
  const paths = bundles[page.group] || [];
  for (let i = 0; i < paths.length; i += 2) {
    await Promise.all(
      paths
        .slice(i, i + 2)
        .filter(path => !warmed.has(path))
        .map(async path => {
          const res = await network(path, { signal, cache: 'force-cache', priority: 'low' });
          if (!res.ok) throw Error('页面资源加载失败');
          await res.arrayBuffer();
          warmed.add(path);
        })
    );
  }
}
async function pull(job) {
  const { id, stamp, abort, manual } = job,
    signal = abort.signal,
    page = byId.get(id);
  if (!manual) {
    // A different tab might already have saved this page while we waited.
    const existing = await read('info', id);
    if (existing?.stamp === stamp) {
      entries.set(id, existing);
      return;
    }
  }
  signal.throwIfAborted();
  if (changed(id, stamp)) return;
  const parts = {};
  for (const path of page.paths) {
    const res = await network(path, {
      headers: { 'X-Workbench-Instance': session },
      signal,
      priority: 'low',
      cache: 'no-store',
    });
    if (!res.ok || res.headers.get('X-Page-Stamp') !== stamp) throw Error('页面发生变化');
    if (Number(res.headers.get('Content-Length')) > maxPage) throw Error('页面过大，按需加载');
    parts[path] = await res.json();
    if (parts[path].dataUnavailable) throw Error('页面数据暂不可用');
  }
  await warmCode(page, signal);
  signal.throwIfAborted();
  await save(page, stamp, parts);
}
async function drain() {
  if (current || !session || !queue.length) return;
  if (!queue[0].manual && !isFree()) return;
  const job = queue.shift();
  const { id } = job;
  if (!ticket(id) || (!job.manual && (stored(id) || (id !== 'home' && !pins.includes(id))))) {
    notify();
    return drain();
  }
  job.abort = new AbortController();
  job.stamp = ticket(id);
  current = job;
  notify();
  const timeout = setTimeout(() => {
    job.timedOut = true;
    job.abort.abort();
  }, 25000);
  try {
    if (navigator.locks)
      await navigator.locks.request(storeName, { signal: job.abort.signal }, () => pull(job));
    else await pull(job);
  } catch (err) {
    if (!changed(id, job.stamp) && (job.timedOut || !job.abort.signal.aborted))
      errors.set(id, err.message.includes('过大') ? err.message : '加载失败');
  } finally {
    clearTimeout(timeout);
    current = null;
    notify();
    if (queue.length) setTimeout(drain, 120);
  }
}
export function invalidatePage(path) {
  const page = byPath.get(path);
  if (!page) return;
  entries.delete(page.id);
  errors.delete(page.id);
  partial.delete(page.id);
  notify();
}
function schedule() {
  clearTimeout(idle);
  if (!session || !isFree() || problem) return;
  idle = setTimeout(() => {
    if (!session || !isFree()) return;
    let retry = Infinity;
    for (const id of ['home', ...pins]) {
      if (!ticket(id)) continue;
      if (stored(id) || errors.has(id) || current?.id === id || queue.some(q => q.id === id))
        continue;
      // Defer background work only. A visit or a manual refresh still fetches current data.
      const lastSaved = entries.get(id)?.time;
      const age = Date.now() - lastSaved;
      if (frequent.has(id) && age >= 0 && age < refreshInterval) {
        retry = Math.min(retry, refreshInterval - age);
        continue;
      }
      queue.push({ id, manual: false });
    }
    if (Number.isFinite(retry)) idle = setTimeout(schedule, retry);
    notify();
    void drain();
  }, 1250);
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) schedule();
});
window.addEventListener('online', schedule);
export function pageAction(id, op) {
  if (problem) return problem;
  if (!byId.has(id) || !session || !ticket(id)) return;
  if (op === 'favorite') {
    if (id === 'home') return;
    if (pins.includes(id)) {
      pins = pins.filter(k => k !== id);
      const idx = queue.findIndex(q => q.id === id && !q.manual);
      if (idx >= 0) queue.splice(idx, 1);
      if (current?.id === id && !current.manual) current.abort.abort();
    } else {
      pins.push(id);
      errors.delete(id);
    }
    try {
      localStorage.setItem(pinKey(), JSON.stringify(pins));
    } catch {}
    schedule();
  } else if (op === 'cancel') {
    if (current?.id === id) current.abort.abort();
    const idx = queue.findIndex(q => q.id === id);
    if (idx >= 0) queue.splice(idx, 1);
    errors.set(id, '已取消');
  } else if (op === 'pull') {
    if (current?.id === id) return;
    errors.delete(id);
    const idx = queue.findIndex(q => q.id === id);
    if (idx >= 0) queue.splice(idx, 1);
    queue.splice(queue.filter(q => q.manual).length, 0, { id, manual: true });
    void drain();
  }
  notify();
}
