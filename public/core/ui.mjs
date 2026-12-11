import { escape, html, raw, toHtml } from './html.mjs';
export { escape, html, raw, toHtml };
export const button = (label, action, extra = '', style = 'secondary') =>
  `<button type="button" class="${style}" data-action="${action}" ${extra}>${label}</button>`;
export function factHint(label, description, value = '') {
  const name = [value, label].filter(Boolean).join('，');
  return `<button type="button" class="fact-hint" data-tip="${escape(description)}" aria-label="${escape(name)}">${value ? `<span>${escape(value)}</span>` : ''}<span class="fact-hint-mark" aria-hidden="true">?</span></button>`;
}

export function mountTooltips(root, tip, { signal } = {}) {
  const opts = signal ? { signal } : undefined;
  const hintSelector = '[data-tip]:not([data-rich-popover]), [data-toolbar-hint]';
  let host,
    pending,
    showTimer,
    pinned = false,
    leaveTimer;
  if (signal) signal.addEventListener('abort', () => hide(), { once: true });
  function hide() {
    clearTimeout(showTimer);
    pending = null;
    clearTimeout(leaveTimer);
    host?.removeAttribute('aria-describedby');
    host = null;
    pinned = false;
    tip.hidden = true;
  }
  function position() {
    if (!host) return;
    const r = host.getBoundingClientRect(),
      box = tip.getBoundingClientRect();
    if (
      !host.isConnected ||
      r.bottom <= 0 ||
      r.top >= innerHeight ||
      r.right <= 0 ||
      r.left >= innerWidth
    )
      return hide();
    const x = r.left + (r.width - box.width) / 2;
    const y = r.top >= box.height + 14 ? r.top - box.height - 6 : r.bottom + 6;
    tip.style.left = Math.max(8, Math.min(innerWidth - box.width - 8, x)) + 'px';
    tip.style.top = Math.max(8, Math.min(innerHeight - box.height - 8, y)) + 'px';
  }
  function show(el) {
    if (
      el.hasAttribute('data-toolbar-hint') &&
      el.closest('.list-actions')?.querySelector('details[open]')
    )
      return hide();
    clearTimeout(leaveTimer);
    if (el === host) return;
    hide();
    host = el;
    tip.textContent = el.dataset.tip || el.getAttribute('aria-label');
    tip.hidden = false;
    el.setAttribute('aria-describedby', tip.id);
    position();
  }
  function leave() {
    if (!pinned && host !== document.activeElement) {
      clearTimeout(leaveTimer);
      leaveTimer = setTimeout(hide, 150);
    }
  }
  root.addEventListener('pointerover', event => {
    const el = event.target.closest(hintSelector);
    if (!el || event.pointerType === 'touch') return;
    if (!el.hasAttribute('data-toolbar-hint')) return show(el);
    if (el === host || el === pending) return;
    hide();
    pending = el;
    showTimer = setTimeout(() => show(el), 320);
  });
  root.addEventListener('pointerout', event => {
    if (pending && !pending.contains(event.relatedTarget)) hide();
    if (host && !host.contains(event.relatedTarget)) leave();
  });
  tip.addEventListener('pointerenter', () => clearTimeout(leaveTimer));
  tip.addEventListener('pointerleave', leave);
  root.addEventListener('focusin', event => {
    const el = event.target.closest(hintSelector);
    if (el && (!el.hasAttribute('data-toolbar-hint') || el.matches(':focus-visible'))) show(el);
    else hide();
  });
  root.addEventListener('focusout', event => {
    if (host && !host.contains(event.relatedTarget)) hide();
  });
  document.addEventListener(
    'click',
    event => {
      if (tip.contains(event.target)) return;
      const el = root.contains(event.target) && event.target.closest('[data-tip]');
      if (!el || el.hasAttribute('data-image-preview') || (el === host && pinned)) return hide();
      show(el);
      pinned = el.classList.contains('fact-hint');
    },
    opts
  );
  document.addEventListener(
    'keydown',
    event => {
      if (event.key === 'Escape' && (host || pending)) hide();
    },
    opts
  );
  window.addEventListener(
    'scroll',
    () => {
      if (pinned || host === document.activeElement) position();
      else hide();
    },
    signal ? { capture: true, signal } : true
  );
  window.addEventListener('resize', position, opts);
  return hide;
}

export const CANONICAL_STATUSES = Object.freeze([
  '待触发',
  '排队中',
  '进行中',
  '审查中',
  '已完成',
  '部分完成',
  '已取消',
  '已停止',
  '失败',
]);

const STATUS_ENTRIES = [
  {
    key: 'pending',
    label: '待触发',
    tone: 'neutral',
    badgeClass: 'badge',
    runStatusClass: '',
    aliases: ['pending', 'idle', 'untriggered', '待触发', '未触发', '未开始', '等待触发'],
  },
  {
    key: 'queued',
    label: '排队中',
    tone: 'info',
    badgeClass: 'badge is-info',
    runStatusClass: 'is-running',
    aliases: ['queued', 'waiting', '排队中', '等待中', '等待跟进', '待执行', '待运行'],
  },
  {
    key: 'running',
    label: '进行中',
    tone: 'info',
    badgeClass: 'badge is-info',
    runStatusClass: 'is-running',
    aliases: [
      'running',
      'reading',
      'triggered',
      'active',
      'collecting',
      'syncing',
      'in_progress',
      'processing',
      '进行中',
      '执行中',
      '采集中',
      '同步中',
      '获取中',
      '读取资料',
      '正在核对',
      '正在核对原文',
      '正在运行',
      '运行中',
      '处理中',
    ],
  },
  {
    key: 'reviewing',
    label: '审查中',
    tone: 'info',
    badgeClass: 'badge is-info',
    runStatusClass: 'is-running',
    aliases: [
      'reviewing',
      'review',
      'blocked',
      'needs_decision',
      'decision',
      '审查中',
      '独立审查中',
      '复核中',
      '待确认',
      '待核对',
      '待审核',
      '需确认',
    ],
  },
  {
    key: 'completed',
    label: '已完成',
    tone: 'success',
    badgeClass: 'badge is-success',
    runStatusClass: 'is-done',
    aliases: [
      'completed',
      'done',
      'success',
      'succeeded',
      'passed',
      'published',
      'saved',
      'finished',
      '已完成',
      '已发布',
      '已核验',
      '已处理',
      '已完结',
      '成功',
      '完成',
      '通过',
    ],
  },
  {
    key: 'partial',
    label: '部分完成',
    tone: 'warning',
    badgeClass: 'badge is-warning',
    runStatusClass: 'is-partial',
    aliases: [
      'partial',
      'partially_completed',
      'paused',
      'degraded',
      'warning',
      '部分完成',
      '三轮审查结束',
      '部分成功',
      '已暂停',
      '待补全',
    ],
  },
  {
    key: 'cancelled',
    label: '已取消',
    tone: 'neutral',
    badgeClass: 'badge',
    runStatusClass: 'is-failed',
    aliases: ['cancelled', 'canceled', 'skipped', 'aborted', '已取消', '取消', '已跳过'],
  },
  {
    key: 'stopped',
    label: '已停止',
    tone: 'warning',
    badgeClass: 'badge is-warning',
    runStatusClass: 'is-failed',
    aliases: [
      'stopped',
      'interrupted',
      'terminated',
      'halted',
      '已停止',
      '已中断',
      '执行中断',
      '已停止跟进',
      '中断',
      '停止',
    ],
  },
  {
    key: 'failed',
    label: '失败',
    tone: 'error',
    badgeClass: 'badge is-error',
    runStatusClass: 'is-failed',
    aliases: [
      'failed',
      'error',
      'errored',
      'timeout',
      'timed_out',
      '失败',
      '执行失败',
      '获取失败',
      '采集失败',
      '出错',
      '错误',
      '异常',
    ],
  },
];

const STATUS_LOOKUP = new Map();
for (const entry of STATUS_ENTRIES) {
  const result = Object.freeze({
    key: entry.key,
    label: entry.label,
    tone: entry.tone,
    badgeClass: entry.badgeClass,
    runStatusClass: entry.runStatusClass,
  });
  for (const alias of entry.aliases) {
    STATUS_LOOKUP.set(alias.toLowerCase(), result);
  }
}

export function normalizeStatus(raw, fallbackLabel = '') {
  const tryLookup = value => {
    if (value == null) return null;
    const text = String(value).trim();
    if (!text) return null;
    return STATUS_LOOKUP.get(text.toLowerCase()) || null;
  };
  const matched = tryLookup(raw) || tryLookup(fallbackLabel);
  if (matched) return matched;
  const rawText = raw == null ? '' : String(raw).trim();
  const fallbackText = fallbackLabel == null ? '' : String(fallbackLabel).trim();
  if (rawText === 'none' || rawText === '未启用' || fallbackText === '未启用') {
    return {
      key: 'none',
      label: '未启用',
      tone: 'neutral',
      badgeClass: 'badge',
      runStatusClass: '',
    };
  }
  return {
    key: rawText || 'unknown',
    label: fallbackText || rawText || '未记录',
    tone: 'neutral',
    badgeClass: 'badge',
    runStatusClass: '',
  };
}

let toastTimer = null;
export function showToast(message, { duration = 2600, tone = '' } = {}) {
  if (typeof document === 'undefined') return;
  let node = document.getElementById('toast');
  if (!node && document.body) {
    node = document.createElement('div');
    node.id = 'toast';
    node.setAttribute('role', 'status');
    node.setAttribute('aria-live', 'polite');
    document.body.appendChild(node);
  }
  if (!node) return;
  node.textContent = String(message ?? '');
  node.classList.remove('show');
  if (tone) node.dataset.tone = tone;
  else delete node.dataset.tone;
  node.classList.add('visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    node.classList.remove('visible');
    delete node.dataset.tone;
  }, duration);
}

const overlayClosers = new Set();
export function registerOverlayCloser(fn) {
  if (typeof fn !== 'function') return () => {};
  overlayClosers.add(fn);
  return () => overlayClosers.delete(fn);
}

export function closeTransientOverlays(root = typeof document !== 'undefined' ? document : null) {
  for (const closer of overlayClosers) {
    try {
      closer();
    } catch {}
  }
  if (!root) return;
  const dialogSelectors = '#modal, #catalog-modal, dialog.rh-drawer, dialog[open]';
  for (const dialog of root.querySelectorAll(dialogSelectors)) {
    if (dialog.open && typeof dialog.close === 'function') {
      try {
        dialog.close();
      } catch {}
    }
  }
  for (const menu of root.querySelectorAll('.ontology-menu')) {
    menu.hidden = true;
    menu.classList.remove('open');
  }
  for (const trigger of root.querySelectorAll('.ontology-trigger[aria-expanded="true"]')) {
    trigger.setAttribute('aria-expanded', 'false');
  }
  for (const details of root.querySelectorAll(
    'details.list-columns[open], details.list-action-menu[open], details.list-more-menu[open], details.toolbar-popover[open]'
  )) {
    details.open = false;
  }
  root.body?.classList?.remove('image-preview-open');
}

export const dialogCloseButton = (label = '关闭', extra = '') =>
  `<button type="button" class="icon-only dialog-close" aria-label="${escape(label)}" ${extra}>${icon('close')}</button>`;

const focusTrapRegistry = new WeakMap();
function handleDialogFocusTab(dialog, event) {
  if (event.key !== 'Tab' || event.defaultPrevented || isComposingKey(event) || !dialog.open)
    return;
  const nodes = [
    ...dialog.querySelectorAll('button,input,select,textarea,a[href],summary,[tabindex]'),
  ].filter(node => !node.disabled && node.tabIndex >= 0 && node.getClientRects().length);
  if (!nodes.length) return;
  if (!dialog.contains(document.activeElement)) {
    event.preventDefault();
    (event.shiftKey ? nodes.at(-1) : nodes[0]).focus();
    return;
  }
  if (event.shiftKey && document.activeElement === nodes[0]) {
    event.preventDefault();
    nodes.at(-1).focus();
  } else if (!event.shiftKey && document.activeElement === nodes.at(-1)) {
    event.preventDefault();
    nodes[0].focus();
  }
}

export function trapDialogFocus(dialog, eventOrTrigger) {
  if (!dialog) return () => {};
  if (eventOrTrigger && typeof eventOrTrigger === 'object' && 'key' in eventOrTrigger) {
    handleDialogFocusTab(dialog, eventOrTrigger);
    return;
  }
  const triggerEl =
    eventOrTrigger && typeof eventOrTrigger === 'object' && 'focus' in eventOrTrigger
      ? eventOrTrigger
      : typeof document !== 'undefined'
        ? document.activeElement
        : null;
  let state = focusTrapRegistry.get(dialog);
  if (state) {
    if (triggerEl && triggerEl !== dialog && !dialog.contains(triggerEl)) {
      state.triggerEl = triggerEl;
    }
    return state.cleanup;
  }
  state = {
    triggerEl: triggerEl && triggerEl !== dialog && !dialog.contains(triggerEl) ? triggerEl : null,
    cleanup: () => {},
  };
  const onKeydown = event => handleDialogFocusTab(dialog, event);
  const onClose = () => {
    const target = state.triggerEl;
    state.triggerEl = null;
    if (target?.isConnected && typeof target.focus === 'function') {
      try {
        target.focus({ preventScroll: true });
      } catch {}
    }
  };
  dialog.addEventListener('keydown', onKeydown);
  dialog.addEventListener('close', onClose);
  state.cleanup = () => {
    dialog.removeEventListener('keydown', onKeydown);
    dialog.removeEventListener('close', onClose);
    focusTrapRegistry.delete(dialog);
  };
  focusTrapRegistry.set(dialog, state);
  return state.cleanup;
}
const paths = {
  home: 'M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6h-6v6H4a1 1 0 0 1-1-1z',
  shield: 'M12 3l8 3v6c0 5-4 8-8 10-4-2-8-5-8-10V6z M8 12l3 3 5-6',
  edit: 'M4 20l4-1 12-12-3-3L5 16z M14 7l3 3',
  book: 'M4 4h7a3 3 0 0 1 3 3v14a4 4 0 0 0-4-3H4z M20 4h-3a3 3 0 0 0-3 3 M20 4v14h-2',
  folder: 'M3 7V4h6l2 3h10v13H3z',
  agent: 'M5 7h14v13H5z M12 3v4 M9 12h.01 M15 12h.01 M9 16h6',
  source: 'M6 3h9l4 4v14H6z M14 3v5h5 M9 12h7 M9 16h7',
  plus: 'M12 5v14 M5 12h14',
  menu: 'M4 6h16 M4 12h16 M4 18h16',
  more: 'M4 12h.01 M12 12h.01 M20 12h.01',
  refresh: 'M20 8a8 8 0 1 0 0 8 M20 3v5h-5',
  'file-input': 'M6 8V4h9l5 5v11H6v-4 M15 4v5h5 M2 12h11 m-4-4 4 4-4 4',
  'list-update': 'M3 5h15 M3 11h6 M3 17h4 M21 14a5 5 0 1 0 0 4 M21 10v4h-4',
  close: 'm6 6 12 12 M6 18 18 6',
  down: 'm6 9 6 6 6-6',
  branch: 'M5 3v12a4 4 0 0 0 4 4h10 M5 9h14 M16 6l3 3-3 3',
};
export const icon = name =>
  `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${paths[name] || paths.book}" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
Object.assign(paths, {
  person: 'M16 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0 M4 21v-2a8 8 0 0 1 16 0v2',
  link: 'M14 3h7v7 M21 3 11 13 M10 3H3v18h18v-7',
  mic: 'M9 5a3 3 0 0 1 6 0v7a3 3 0 0 1-6 0z M5 10v2a7 7 0 0 0 14 0v-2 M12 19v3 M8 22h8',
  chat: 'M3 3h18v14H8l-5 4z M7 8h10 M7 12h7',
  search: 'M21 21l-4.4-4.4 M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0',
  compass: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0 M16 8l-2.5 5.5L8 16l2.5-5.5z',
  list: 'M8 6h13 M8 12h13 M8 18h13 M3 6h.01 M3 12h.01 M3 18h.01',
  network: 'M9 3h6v5H9z M2 16h6v5H2z M16 16h6v5h-6z M12 8v4 M5 16v-4h14v4',
  shapes: 'm5 3 4 7H1z M14 3h7v7h-7z M10 18a4 4 0 1 1-8 0 4 4 0 0 1 8 0 M14 14h7v7h-7z',
  notebook: 'M6 3h14v18H6z M3 7h5 M3 12h5 M3 17h5 M11 7h5 M11 11h5',
  'git-branch':
    'M6 3v12 M9 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0 M21 6a3 3 0 1 1-6 0 3 3 0 0 1 6 0 M18 9a9 9 0 0 1-9 9',
  columns: 'M3 5h18v14H3z M10 5v14 M16 5v14',
  settings: 'M4 6h4 M12 6h8 M4 12h9 M17 12h3 M4 18h2 M10 18h10 M8 3v6 M13 9v6 M6 15v6',
});
export const searchAttributes = 'type="search" autocomplete="off"';
export const searchInput = ({
  id = '',
  name = '',
  value = '',
  placeholder = '',
  label = placeholder,
  action = '',
  maxLength,
  attributes = '',
}) =>
  `<span class="search-field">${icon('search')}<input ${searchAttributes} ${attributes} ${id ? `id="${escape(id)}"` : ''} ${name ? `name="${escape(name)}"` : ''} ${maxLength ? `maxlength="${escape(maxLength)}"` : ''} value="${escape(value)}" placeholder="${escape(placeholder)}" aria-label="${escape(label)}">${action}</span>`;

// Some IMEs deliver the confirmation key with keyCode 229 after compositionend.
export const isComposingKey = event => event.isComposing || event.keyCode === 229;

// Browsers may send the final input before or after compositionend.
export function onSearchInput(root, selector, onChange) {
  const composing = new WeakSet();
  const lastValue = new WeakMap();
  function apply(input) {
    if (input.value === lastValue.get(input)) return;
    lastValue.set(input, input.value);
    onChange(input);
  }
  root.addEventListener('compositionstart', ({ target }) => {
    if (!target.matches(selector)) return;
    composing.add(target);
    lastValue.set(target, target.value);
  });
  root.addEventListener('compositionend', ({ target }) => {
    if (!target.matches(selector)) return;
    composing.delete(target);
    apply(target);
  });
  root.addEventListener('input', event => {
    if (event.target.matches(selector) && !event.isComposing && !composing.has(event.target))
      apply(event.target);
  });
}
export const date = value =>
  value
    ? new Date(value).toLocaleString('zh-CN', {
        year: 'numeric',
        month: 'numeric',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      })
    : '未记录';
export const external = (url, label) => {
  try {
    const parsed = new URL(url);
    return ['https:', 'http:'].includes(parsed.protocol)
      ? `<a href="${escape(parsed.href)}" target="_blank" rel="noopener noreferrer">${escape(label)}</a>`
      : escape(label);
  } catch {
    return escape(label);
  }
};
export const field = (label, name, value = '', options = {}) =>
  `<label class="field"><span>${escape(label)}${options.required ? ' *' : ''}</span>${options.textarea ? `<textarea name="${escape(name)}" ${options.required ? 'required' : ''} ${options.long ? 'class="long-editor"' : ''}>${escape(value)}</textarea>` : `<input name="${escape(name)}" ${options.type === 'search' ? searchAttributes : `type="${options.type || 'text'}"`} value="${escape(value)}" ${options.required ? 'required' : ''} ${options.readOnly ? 'readonly' : ''}>`}${options.help ? `<small>${escape(options.help)}</small>` : ''}</label>`;
export const select = (
  label,
  name,
  value,
  options,
  { multiple = false, empty = '请选择', required = false } = {}
) =>
  `<label class="field"><span>${escape(label)}${required ? ' *' : ''}</span><select name="${escape(name)}" ${multiple ? 'multiple' : ''} ${required ? 'required' : ''}>${multiple ? '' : `<option value="">${escape(empty)}</option>`}${options
    .map(option => {
      const [id, text] = Array.isArray(option) ? option : [option.id, option.name];
      return `<option value="${escape(id)}" ${multiple ? ((value || []).includes(id) ? 'selected' : '') : value === id ? 'selected' : ''}>${escape(text)}</option>`;
    })
    .join('')}</select></label>`;

// Adapt stored system copy without changing schema versions or pending review references.
export const typeDescription = type =>
  type.builtin && type.provenance === 'system'
    ? String(type.body || '')
        .replaceAll('论断', '知识')
        .replaceAll('知识条目', '知识')
    : type.body || '';

// Kept for existing rendering callers; citations now use the shared material reader.
export const referencePending = () => '';
