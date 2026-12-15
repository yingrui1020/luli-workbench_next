import { escape as e, icon, showToast } from '../core/ui.mjs';
import { useScopedCache, invalidateMemoryCache } from '../core/workspace-cache.mjs';
import {
  beginPageRequest,
  bindPages,
  clearPages,
  localResponse,
  rememberResponse,
  setOnline,
} from './local-pages.mjs';
import {
  showProgress,
  finishProgress,
  syncLabel,
  receivedChange,
  updateScope,
} from './sync-status.mjs';

const raw = window.fetch.bind(window),
  bar = document.querySelector('#transfer');
let current,
  events,
  controller,
  pending,
  queued = false,
  refreshView,
  stopping = false;
const base = '#module=permissions&view=permissions&tab=';
const currentBuild = new URL(
  document.querySelector('script[src*="/core/app.mjs"]').src
).searchParams.get('v');
const broadcast =
  typeof BroadcastChannel === 'function' ? new BroadcastChannel('luli-workbench-access') : null;
function resetTab() {
  try {
    for (const k of Object.keys(sessionStorage))
      if (/^luli[:_-]/.test(k)) sessionStorage.removeItem(k);
  } catch {}
}
function leave() {
  if (stopping) return;
  stopping = true;
  events?.close();
  setOnline(false);
  clearPages();
  invalidateMemoryCache();
  resetTab();
  document.querySelectorAll('dialog[open]').forEach(d => d.close());
  document.getElementById('app').replaceChildren();
  location.reload();
}
if (broadcast) broadcast.onmessage = () => leave();
function login(guestAccess) {
  clearPages();
  resetTab();
  bar.hidden = true;
  const retry = new URLSearchParams(location.search).get('login') === 'retry';
  const message = guestAccess
    ? '用公司账号查看本体、Agent 和项目分工，无需共享资料。'
    : '用企业飞书账号登录，选择你愿意持续共享的资料。授权后可以阅读团队本体。';
  document.querySelector('#app').innerHTML =
    `<main class="team-login"><section class="perm-panel"><h1>陆离工作台</h1>
 <p>${message}</p>
 ${retry ? '<p role="alert">登录未完成，请核对公司账号和访问身份后重试。</p>' : ''}
 ${
   guestAccess
     ? '<div class="team-line"><a class="primary-link primary" href="/team/login?as=guest">飞书访客登录</a><a class="inline-action" href="/team/login">负责人和成员登录</a></div>'
     : '<a class="primary-link primary" href="/team/login">飞书登录</a>'
 }</section></main>`;
}
export const context = () => current;
export async function action(command, input = {}) {
  const res = await raw('/team/' + command, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Workbench-CSRF': current.csrf,
      'X-Workbench-Instance': current.instance,
    },
    body: JSON.stringify(input),
  });
  const result = await res.json();
  if (!res.ok) {
    if (res.status === 401) void inspect();
    throw Error(result.error || '未能完成操作，请重试');
  }
  if (command === 'logout' || command === 'disconnect') {
    broadcast?.postMessage('signed-out');
    leave();
  }
  return result;
}
function listen() {
  events?.close();
  const s = (events = new EventSource(
    '/team/events?instance=' + encodeURIComponent(current.instance) + '&watch=' + current.watch
  ));
  let reconnecting = false;
  s.addEventListener('versions', () => {
    setOnline(false);
    receivedChange();
    void inspect();
  });
  s.addEventListener('ready', () => {
    if (reconnecting) {
      reconnecting = false;
      void inspect();
    } else {
      setOnline(true);
      syncLabel('已同步');
    }
  });
  s.onerror = () => {
    setOnline(false);
    syncLabel('正在重连');
    reconnecting = true;
    if (s.readyState === 2)
      setTimeout(() => {
        if (s === events && !stopping) void inspect();
      }, 3500);
  };
}
function reloadBuild(build) {
  if (!build || build === currentBuild) return false;
  if (new URLSearchParams(location.search).get('build') === build) return false;
  location.replace('/?build=' + encodeURIComponent(build) + location.hash);
  return true;
}
async function check() {
  controller = new AbortController();
  const timer = setTimeout(() => showProgress('正在加载工作台数据…'), 450);
  const timeout = setTimeout(() => controller.abort(), 20000);
  try {
    const res = await raw('/team/start', {
      credentials: 'include',
      cache: current ? 'no-store' : 'default',
      signal: controller.signal,
    });
    if (!res.ok) throw Error('工作台连接失败');
    const next = await res.json();
    if (reloadBuild(next.build)) return false;
    if (next.login) {
      if (current) leave();
      else login(next.guestAccess);
      return false;
    }
    if (current && next.instance !== current.instance) {
      leave();
      return false;
    }
    if (
      current &&
      (next.view.access !== current.view.access || next.view.paused !== current.view.paused)
    ) {
      // Close the previous view even if storage is unavailable.
      leave();
      return false;
    }
    const previous = current;
    current = next;
    if (next.view.guest) {
      if (!previous) clearPages();
      finishProgress();
      bar.hidden = true;
      return true;
    }
    const changes = Object.keys(next.tickets).filter(
      k => next.tickets[k][0] !== previous?.tickets[k]?.[0]
    );
    if (previous && changes.length) invalidateMemoryCache();
    updateScope(next.view);
    bindPages(next);
    setOnline(true);
    finishProgress();
    if (!events || events.readyState === 2) listen();
    else if (events.readyState === 1) syncLabel('已同步');
    if (previous && changes.length) refreshView?.(changes);
    return true;
  } catch {
    setOnline(false);
    showProgress(
      !navigator.onLine ? '网络已断开，联网后重试' : '工作台加载未完成，请重试',
      null,
      'retry'
    );
    return false;
  } finally {
    clearTimeout(timer);
    clearTimeout(timeout);
    controller = null;
  }
}
export function inspect() {
  if (pending) {
    queued = true;
    return pending;
  }
  pending = check().finally(() => {
    pending = null;
    if (queued && !stopping) {
      queued = false;
      void inspect();
    }
  });
  return pending;
}
function watchRequests() {
  window.fetch = async (input, init = {}) => {
    const url = new URL(input.url || input, location.href),
      path = url.pathname + url.search;
    if (url.origin !== location.origin || !/^\/(api\/|materials\/api\/|team\/)/.test(url.pathname))
      return raw(input, init);
    const method = String(init.method || input.method || 'GET').toUpperCase();
    const get = method === 'GET';
    if (get && !['reload', 'no-store'].includes(init.cache) && !stopping) {
      const response = await localResponse(path, init.signal || input.signal);
      if (response && !stopping) return response;
    }
    const h = new Headers(init.headers || input.headers);
    h.set('X-Workbench-Instance', current.instance);
    const busy =
      get &&
      ['/materials/api/library', '/materials/api/library/material', '/api/source'].includes(
        url.pathname
      );
    let displayed = false;
    const timer = busy
      ? setTimeout(() => {
          if (!controller) {
            displayed = true;
            showProgress('正在加载资料…', null, 'wait', true);
          }
        }, 500)
      : null;
    const finish = get ? beginPageRequest(path) : null;
    let saving;
    try {
      const result = await raw(input, { ...init, headers: h });
      if (result.status === 401) {
        leave();
        throw Error('请重新登录');
      }
      if (get && result.ok) saving = rememberResponse(path, result);
      if (!get && result.ok) void inspect();
      return result;
    } finally {
      if (finish) {
        if (saving) void saving.then(finish, finish);
        else finish();
      }
      clearTimeout(timer);
      if (displayed && !controller) finishProgress(false);
    }
  };
}
export function attachAccount(shell, refresh) {
  refreshView = refresh;
  const u = current.view;
  if (!u.guest) document.querySelector('.topbar').append(bar);
  const bottom = document.querySelector('.sidebar-bottom');
  const nav = `<a id="perm-nav" class="nav-item" href="${base}overview" data-shell-menu="close">${icon('shield')}<span>授权管理</span></a>`;
  if (!current.team) {
    bottom.insertAdjacentHTML('afterbegin', nav);
    return;
  }
  bottom.innerHTML =
    (u.guest ? '' : nav) +
    `<div class="team-profile"><span class="avatar">${e(u.name.slice(0, 1))}</span><span>${e(u.name)}<small>${u.role}</small></span><button class="inline-action" type="button" id="wb-signout">退出</button></div>`;
  bottom.querySelector('#wb-signout').onclick = () =>
    action('logout').catch(err => showToast(err.message));
}
export function permitted(hash) {
  if (!current.team) return hash;
  const p = new URLSearchParams(hash.slice(1));
  if (p.get('module') === 'permissions' || (current.view.owner && current.view.access)) return hash;
  return base + (current.view.access ? 'reading' : 'overview');
}
export async function start() {
  useScopedCache();
  bar.addEventListener('click', async event => {
    if (!event.target.closest('#sync-action')) return;
    if (!current) {
      location.reload();
      return;
    }
    await inspect();
  });
  if ('serviceWorker' in navigator && currentBuild) {
    const worker = '/access/worker.mjs?v=' + currentBuild;
    const clean = () => {
      if (
        location.search === '?build=' + currentBuild &&
        navigator.serviceWorker.controller?.scriptURL === location.origin + worker
      )
        history.replaceState(null, '', '/' + location.hash);
    };
    navigator.serviceWorker.addEventListener('controllerchange', clean);
    navigator.serviceWorker
      .register(worker, { scope: '/', updateViaCache: 'none' })
      .then(clean)
      .catch(() => {});
  }
  if (!(await inspect())) return null;
  if (current.team)
    try {
      if (sessionStorage.getItem('luli:active-user') !== current.view.id) resetTab();
      sessionStorage.setItem('luli:active-user', current.view.id);
    } catch {}
  watchRequests();
  window.addEventListener('pageshow', ev => {
    if (ev.persisted) leave();
  });
  if (current.view.guest) {
    const { openGuest } = await import('./guest.mjs');
    openGuest(attachAccount);
    setTimeout(leave, current.validFor);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) void inspect();
    });
    return null;
  }
  window.addEventListener('online', () => void inspect());
  window.addEventListener('offline', () => {
    setOnline(false);
    syncLabel('网络已断开');
  });
  let sleepTimer;
  document.addEventListener('visibilitychange', () => {
    clearTimeout(sleepTimer);
    if (!document.hidden) {
      setOnline(false);
      void inspect();
    } else
      sleepTimer = setTimeout(() => {
        if (!document.hidden) return;
        events?.close();
        events = null;
        setOnline(false);
      }, 30000);
  });
  return current;
}
