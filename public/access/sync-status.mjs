import { listenPages, pageAction, pageState } from './local-pages.mjs';
import { icon, escape as e } from '../core/ui.mjs';
const bar = document.querySelector('#transfer');
bar.removeAttribute('role');
bar.innerHTML = `<button type="button" id="sync-summary" aria-expanded="false" aria-controls="sync-details">
 <svg class="sync-icon" viewBox="0 0 20 20" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
 <circle cx="10" cy="10" r="8" pathLength="100"/><circle cx="10" cy="10" r="8" opacity=".18"/><path d="M6.3 10.4 8.8 13 14 7.6"/></svg>
 <span role="status" aria-atomic="true"></span>${icon('down')}</button>
 <section id="sync-details" aria-label="同步详情" hidden>
   <div class="sync-title"><strong></strong><span id="sync-channel"></span></div><p></p><progress aria-label="下载进度" max="100" hidden></progress>
   <div id="sync-scope"></div>
   <footer><small></small><button id="sync-action" class="inline-action" type="button" hidden></button></footer>
 </section>`;
const summary = bar.querySelector('#sync-summary'),
  panel = bar.querySelector('section');
const action = panel.querySelector('#sync-action'),
  progress = panel.querySelector('progress');
const time = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});
let last = '',
  connection = '连接中',
  transfer,
  view,
  lastPush = '';
const target = panel.querySelector('#sync-scope');
export function receivedChange() {
  lastPush = time.format(new Date());
  if (!panel.hidden) describe();
}
export function updateScope(current) {
  view = current;
  if (!panel.hidden) describe();
}
function describe() {
  const linked = connection === '已同步' || connection === '已就绪';
  const channel = panel.querySelector('#sync-channel');
  channel.textContent = linked ? '推送已连接' : connection;
  channel.classList.toggle('connected', linked);
  if (!view) {
    target.innerHTML = '';
    return;
  }
  if (!view.access) {
    target.textContent = '获得工作台访问权限后，可以提前加载常用页面。';
    return;
  }
  const { pages, problem } = pageState();
  const automatic = pages.filter(p => p.auto).length;
  const hasHome = pages.some(p => p.id === 'home');
  const ready = pages.filter(p => p.ready);
  const size = pages.reduce((sum, p) => sum + p.bytes, 0);
  const when = value =>
    new Date(value).toLocaleString('zh-CN', {
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
  const previous = document.activeElement;
  const selected = previous?.dataset?.cacheOp;
  const position = target.querySelector('.cache-pages')?.scrollTop || 0;
  const star = p =>
    `<button type="button" class="cache-star" data-cache-op="favorite" data-page="${p.id}" aria-pressed="${p.auto}" title="${p.auto ? '取消自动更新' : '设为常用，自动更新'}" aria-label="${p.title}自动更新"><svg viewBox="0 0 24 24" stroke-width="1.7" stroke-linejoin="round" aria-hidden="true"><path d="m12 2.8 2.8 5.7 6.3.9-4.55 4.45 1.08 6.25L12 17.15 6.37 20.1l1.08-6.25L2.9 9.4l6.3-.9z"/></svg></button>`;
  const rows = pages
    .map(p => {
      const doing = p.busy || p.queued;
      const status = p.busy
        ? '加载中'
        : p.queued
          ? '已排队'
          : p.error || (p.ready ? '已存本机' : p.saved ? '待更新' : '未下载');
      const verb = doing
        ? '取消'
        : p.error
          ? '重试'
          : p.ready
            ? '刷新'
            : p.saved
              ? '提前更新'
              : '提前加载';
      const title = p.saved
        ? '上次保存 ' + when(p.saved) + ' · ' + (p.bytes / 1024).toFixed(1) + ' KB'
        : '';
      return `<div class="cache-page" data-cache-row="${p.id}">
      ${p.id === 'home' ? '<span></span>' : star(p)}<a href="${e(p.hash)}" title="打开${p.title}">${p.title}</a>
      <span class="cache-state ${doing ? 'fetching' : p.error ? 'failed' : p.ready ? 'ready' : ''}" title="${title}">${p.id === 'home' && p.ready && !doing && !p.error ? '已自动保存' : e(status)}</span>
      <button type="button" class="inline-action" data-cache-op="${doing ? 'cancel' : 'pull'}" data-page="${p.id}" aria-label="${verb}${p.title}">${verb}</button></div>`;
    })
    .join('');
  target.innerHTML = `<div class="cache-total"><b>已存本机 ${ready.length} / ${pages.length} 页</b><span>数据占用 ${size < 1024 * 1024 ? (size / 1024).toFixed(1) + ' KB' : (size / 1024 / 1024).toFixed(2) + ' MB'}</span></div>
    <div class="cache-sub"><b>自动更新 ${automatic} 页</b><span>${hasHome ? '主页自动更新，其他页面点星标加入' : '点星标选择自动更新的页面'}</span></div>
    <div class="cache-pages">${rows}</div>
    <div id="cache-note" role="status">${e(problem || '')}</div>
    <div class="sync-hint">仅保存各页首屏。浏览时，后台会逐页加载。关闭工作台后暂停更新，重新打开时先核对权限和版本。</div>`;
  target.querySelector('.cache-pages').scrollTop = position;
  if (selected)
    target
      .querySelector(
        '[data-page="' + previous.dataset.page + '"][data-cache-op="' + selected + '"]'
      )
      ?.focus({ preventScroll: true });
}

target.addEventListener('click', event => {
  const btn = event.target.closest('[data-cache-op]');
  if (!btn) return;
  event.preventDefault();
  const error = pageAction(btn.dataset.page, btn.dataset.cacheOp);
  if (error) target.querySelector('#cache-note').textContent = error;
});
listenPages(() => paint());
export function toggleDetails(show) {
  if (show) describe();
  panel.hidden = !show;
  summary.setAttribute('aria-expanded', String(show));
}
summary.onclick = () => toggleDetails(panel.hidden);
document.addEventListener('pointerdown', event => {
  if (!bar.contains(event.target)) toggleDetails(false);
});
document.addEventListener('focusin', event => {
  if (!bar.contains(event.target)) toggleDetails(false);
});
document.addEventListener('keydown', event => {
  if (!panel.hidden && event.key === 'Escape') {
    event.preventDefault();
    toggleDetails(false);
    summary.focus();
  }
});
addEventListener('hashchange', () => toggleDetails(false));
function paint() {
  const { text, ratio, command, material } = transfer || {};
  const working = command === 'wait',
    waiting = !!transfer && !working;
  const state = pageState();
  const preloading = !!state.active && !transfer;
  const label = working
    ? (material ? '资料加载中' : '工作台加载中') + (ratio != null ? ' ' + ratio + '%' : '')
    : waiting
      ? text.includes('停止')
        ? '已停止'
        : '需重试'
      : preloading
        ? '缓存中' + (state.rest ? ' · ' + (state.rest + 1) : '')
        : connection === '已同步' && view?.access
          ? '页面缓存'
          : connection;
  const kind =
    working || preloading
      ? 'running'
      : waiting || !['已同步', '已就绪'].includes(connection)
        ? 'warning'
        : 'done';
  bar.hidden = false;
  bar.dataset.state = kind;
  const live = summary.querySelector('span');
  if (live.textContent !== label) live.textContent = label;
  summary.setAttribute('aria-label', label + '，查看同步详情');
  summary
    .querySelector('circle')
    .setAttribute(
      'stroke-dasharray',
      working || preloading ? (ratio == null ? '67 100' : Math.max(3, ratio) + ' 100') : '100 100'
    );
  summary
    .querySelector('path')
    .setAttribute(
      'd',
      kind === 'done' ? 'M6.3 10.4 8.8 13 14 7.6' : kind === 'warning' ? 'M10 5.7v5m0 3v.4' : ''
    );
  bar.classList.toggle('sync-spin', (working || preloading) && ratio == null);
  panel.querySelector('strong').textContent = material ? '资料下载' : '工作台同步';
  if (connection === '已同步' && lastPush)
    panel.querySelector('#sync-channel').title = '最近推送 ' + lastPush;
  panel.querySelector('p').textContent =
    text ||
    (connection === '已就绪'
      ? '页面已就绪。登录后可同步工作台数据。'
      : connection === '已同步'
        ? ''
        : connection === '正在重连'
          ? '连接中断，正在尝试重新连接。'
          : connection);
  panel.querySelector('p').hidden = !panel.querySelector('p').textContent;
  progress.hidden = !working;
  if (ratio == null) progress.removeAttribute('value');
  else progress.value = ratio;
  if (!panel.hidden) describe();
  panel.querySelector('small').textContent = last ? '上次检查 ' + last : '';

  action.hidden = working || (!command && !view);
  if (command) {
    action.dataset.team = command;
    action.textContent = '重试';
  } else {
    action.dataset.team = 'sync-check';
    action.textContent = '立即检查';
  }
}
export const showing = () => !!transfer;
export function showProgress(text, ratio, command = 'wait', material = false) {
  transfer = { text, ratio, command, material };
  paint();
  if (command === 'retry' && !document.querySelector('.topbar')) toggleDetails(true);
}
export function finishProgress(success = true) {
  transfer = null;
  if (success) last = time.format(new Date());
  paint();
}
export function syncLabel(label) {
  connection = label;
  if (!transfer) paint();
}
showProgress('正在加载工作台数据…');
