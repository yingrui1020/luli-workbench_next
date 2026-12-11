import * as ui from '../core/ui.mjs';
import {
  escape as e,
  html as safeHtml,
  raw,
  toHtml,
  button as b,
  icon,
  field,
  searchInput,
  isComposingKey,
  select as selectField,
  factHint,
  mountTooltips,
  trapDialogFocus,
} from '../core/ui.mjs';
import * as swrCache from '../core/workspace-cache.mjs';
import {
  recordPeople,
  recordFace,
  ontologyMarks,
  relationPanel,
  meetingTurns,
} from './catalog-records.mjs';
import {
  latestCoverageEnd,
  parseSourceInputs,
  sourceImportItems,
  importScopeLabel,
  collectionItemOutcome,
} from './source-list.mjs';
import { catalogModule, resolveWorkbenchRoute, routeHash } from '../core/workbench-route.mjs';
import { personAvatar, chatAvatar, mountPersonAvatars } from '../people/person-avatar.mjs';
import {
  combinedRelations,
  extractionIds,
  extractionRecords,
  libraryDetail,
  matchLinks,
} from './material-search-results.mjs';
import {
  messageDistribution,
  mountMessageDistributions,
  hideDistributionTooltip,
} from './chat-distribution.mjs';
import {
  supportsOrganization,
  organizationView,
  organizationRangeFields,
  chatWindow,
  suggestionFor,
  splitSuggestedTurns,
  suggestedName,
} from './material-organization-ui.mjs';
import {
  utilityButton,
  columnMenu,
  listActions,
  actionMenu,
  mountListControls,
  catalogListTable,
} from '../core/list-controls.mjs';
import {
  runTypes,
  readbackLabels,
  workingPhases,
  issuePhases,
  onlineKinds,
  libraryPageKey,
  currentPageSelection,
  updateSelection,
  keepLibrarySelection,
  historyVersions,
  historicalVersion,
  updateLabel,
  attentionLabel,
  collectionSteps,
  followUpInput,
  hasActiveCollectionTasks,
  renderBatchSync,
  renderFollowUp,
  updateFollowUpFields,
  agentDirectory,
  readAgentDirectory,
  activeRunStatus,
  resolveRunStatus,
  runStatus,
  scheduleLabel,
  scheduleFields,
  updateScheduleFields,
  scheduleInput,
  planInputForType,
  checkStrategyFields,
  syncSettingsInput,
  fullCheckConfirmation,
  autoRepairOption,
  fullCheckInput,
  repairableSources,
  resultLabel,
  chatRangePurpose,
  currentReadbackStatus,
  chatRunGroups,
  runSummary,
} from './material-sync-ui.mjs';

export function librarySelectionBar() {
  return `<div class="library-selection" data-record-selection hidden><strong aria-live="polite"></strong>${b('清空选择', 'clear-records', '', 'inline-action')}</div>`;
}

export function libraryActionButtons(kind, selected = false) {
  const manual = kind === 'manual';
  const item = (label, action) =>
    b(label, action, 'role="menuitem" tabindex="-1"', 'list-action-item');
  const menu = actionMenu({
    label: '更多资料操作',
    id: 'library-more-actions',
    items:
      (manual
        ? ''
        : selected
          ? item('导入来源…', 'batch')
          : item('批量更新来源…', 'record-updates')) +
      '<button type="button" class="list-action-item" role="menuitem" tabindex="-1" data-removal-action="history">查看删除记录</button>' +
      (selected
        ? `<div role="separator"></div><button type="button" class="list-action-item danger" role="menuitem" tabindex="-1" data-removal-action="bulk">${manual ? '删除所选材料…' : '删除所选来源…'}</button>`
        : ''),
  });
  const [label, action, symbol] = manual
    ? ['添加人工材料', 'manual', 'plus']
    : selected
      ? ['更新所选', 'record-updates', 'list-update']
      : ['导入来源', 'batch', 'file-input'];
  return menu + b(icon(symbol) + label, action, '', 'secondary library-secondary');
}

export function dictionaryDetails(items, blockId, coverage) {
  const cards = new Map();
  for (const block of items) {
    if (blockId && block.id !== blockId) continue;
    for (const card of block.dictionaryEntries || [])
      cards.set(JSON.stringify([card.id, card.text]), card);
  }
  const detail = coverage?.detail;
  if (!cards.size && !detail) return '';
  const definitions = [...cards.values()]
    .map(
      card =>
        `<dt>${e(card.names.join(' / '))}</dt><dd>${card.definitions.map(value => `<p>${e(value)}</p>`).join('')}${card.aliases.length ? `<p class="muted">别名 · ${e(card.aliases.join(' / '))}</p>` : ''}</dd>`
    )
    .join('');
  return `<details class="section materials-diagnostics"${blockId && cards.size ? ' open' : ''}><summary>飞书词典${cards.size ? '（' + cards.size + '）' : ''}</summary>${definitions ? `<dl>${definitions}</dl>` : ''}${detail ? `<p class="muted">${e(detail)}</p>` : ''}</details>`;
}

const FEISHU_PAYLOAD_KEYS = new Set([
  'title',
  'elements',
  'content',
  'header',
  'body',
  'schema',
  'zh_cn',
  'en_us',
  'ja_jp',
  'text',
  'image_key',
  'img_key',
  'file_key',
  'file_name',
  'audio_key',
  'media_key',
  'sticker_key',
  'share_chat_id',
  'share_user_id',
]);

function safeExternalLink(href, label) {
  try {
    const parsed = new URL(href);
    if (['https:', 'http:'].includes(parsed.protocol)) {
      return `<a href="${e(parsed.href)}" target="_blank" rel="noopener noreferrer">${e(label || parsed.href)}</a>`;
    }
  } catch {}
  return e(label || href || '');
}

function renderFeishuInlineNode(node) {
  if (typeof node === 'string') return e(node);
  if (!node || typeof node !== 'object') return '';
  if (Array.isArray(node)) return node.map(renderFeishuInlineNode).join('');
  const tag = String(node.tag || '').toLowerCase();
  if (tag === 'text' || tag === 'plain_text' || tag === 'lark_md' || tag === 'markdown') {
    const value = node.text ?? node.content ?? '';
    return e(String(value));
  }
  if (tag === 'a') {
    const href = node.href || node.url || '';
    const label = node.text || node.content || href || '链接';
    return href ? safeExternalLink(href, label) : e(label);
  }
  if (tag === 'at') {
    const who = node.user_name || node.text || node.name || '成员';
    return `<span class="chat-mention">@${e(who.replace(/^@/, ''))}</span>`;
  }
  if (tag === 'img' || node.image_key || node.img_key) {
    const alt = typeof node.alt === 'string' ? node.alt : node.alt?.content || node.alt?.text || '';
    return `<span class="badge">[图片${alt ? '：' + e(alt) : ''}]</span>`;
  }
  if (tag === 'media' || node.media_key) {
    const label = node.file_name || node.name || '';
    return `<span class="badge">[媒体${label ? '：' + e(label) : ''}]</span>`;
  }
  if (tag === 'file' || node.file_key) {
    const label = node.file_name || node.name || '';
    return `<span class="badge">[附件${label ? '：' + e(label) : ''}]</span>`;
  }
  if (tag === 'emotion') {
    const emoji = node.emoji_type || '';
    return emoji ? `[${e(emoji)}]` : '';
  }
  if (tag === 'code_block') {
    return node.text ? `<pre class="diagnostic">${e(node.text)}</pre>` : '';
  }
  if (tag === 'hr') return '<hr>';
  if (tag === 'div') {
    const parts = [];
    if (node.text) parts.push(renderFeishuInlineNode(node.text));
    if (Array.isArray(node.fields)) {
      for (const field of node.fields) {
        const rendered = renderFeishuInlineNode(field?.text ?? field);
        if (rendered) parts.push(rendered);
      }
    }
    if (node.extra) {
      const rendered = renderFeishuInlineNode(node.extra);
      if (rendered) parts.push(rendered);
    }
    return parts.filter(Boolean).join(' ');
  }
  if (tag === 'note' && Array.isArray(node.elements)) {
    return node.elements.map(renderFeishuInlineNode).filter(Boolean).join(' ');
  }
  if (tag === 'action' && Array.isArray(node.actions)) {
    return node.actions
      .map(act => {
        const label =
          typeof act.text === 'string' ? act.text : act.text?.content || act.text?.text || '操作';
        const url = act.url || act.multi_url?.url || '';
        return url ? safeExternalLink(url, label) : `<span class="badge">${e(label)}</span>`;
      })
      .filter(Boolean)
      .join(' ');
  }
  if (tag === 'column_set' && Array.isArray(node.columns)) {
    return node.columns
      .flatMap(col => (Array.isArray(col.elements) ? col.elements : []))
      .map(renderFeishuInlineNode)
      .filter(Boolean)
      .join(' ');
  }
  if (tag === 'collapsible_panel') {
    const parts = [];
    const title = node.header?.title?.content || node.header?.title?.text || '';
    if (title) parts.push(`<strong>${e(title)}</strong>`);
    if (Array.isArray(node.elements)) {
      parts.push(...node.elements.map(renderFeishuInlineNode));
    }
    return parts.filter(Boolean).join(' ');
  }
  if (typeof node.content === 'string') return e(node.content);
  if (typeof node.text === 'string') return e(node.text);
  return '';
}

export function parseFeishuMessageHtml(rawInput) {
  if (rawInput == null) return null;
  let parsed = null;
  let rawText = '';
  if (typeof rawInput === 'string') {
    const trimmed = rawInput.trim();
    if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
    try {
      parsed = JSON.parse(trimmed);
      rawText = trimmed;
    } catch {
      return null;
    }
  } else if (typeof rawInput === 'object' && !Array.isArray(rawInput)) {
    parsed = rawInput;
    rawText = JSON.stringify(rawInput, null, 2);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const keys = Object.keys(parsed);
  if (!keys.some(k => FEISHU_PAYLOAD_KEYS.has(k))) return null;

  const localized = parsed.zh_cn || parsed.en_us || parsed.ja_jp;
  const root = localized && typeof localized === 'object' ? localized : parsed;
  const lines = [];

  const title =
    typeof root.title === 'string'
      ? root.title.trim()
      : typeof root.header?.title === 'string'
        ? root.header.title.trim()
        : String(root.header?.title?.content || root.header?.title?.text || '').trim();
  if (title) lines.push(`<p class="chat-rich-title"><strong>${e(title)}</strong></p>`);

  const rows = Array.isArray(root.content)
    ? root.content
    : Array.isArray(root.elements)
      ? root.elements
      : Array.isArray(root.body?.elements)
        ? root.body.elements
        : null;

  if (rows) {
    for (const row of rows) {
      const htmlLine = Array.isArray(row)
        ? row.map(renderFeishuInlineNode).filter(Boolean).join('')
        : renderFeishuInlineNode(row);
      if (htmlLine && htmlLine.trim()) {
        lines.push(
          htmlLine.startsWith('<pre') || htmlLine === '<hr>' ? htmlLine : `<p>${htmlLine}</p>`
        );
      }
    }
  } else {
    if (typeof root.text === 'string' && root.text.trim()) {
      lines.push(`<p>${e(root.text)}</p>`);
    }
    if (root.image_key || root.img_key) {
      lines.push('<p><span class="badge">[图片]</span></p>');
    }
    if (root.file_key) {
      lines.push(
        `<p><span class="badge">[附件${root.file_name ? '：' + e(root.file_name) : ''}]</span></p>`
      );
    }
    if (root.audio_key) lines.push('<p><span class="badge">[语音消息]</span></p>');
    if (root.media_key) {
      lines.push(
        `<p><span class="badge">[视频/媒体${root.file_name ? '：' + e(root.file_name) : ''}]</span></p>`
      );
    }
    if (root.sticker_key) lines.push('<p><span class="badge">[表情]</span></p>');
    if (root.share_chat_id) lines.push('<p><span class="badge">[分享群聊]</span></p>');
    if (root.share_user_id) lines.push('<p><span class="badge">[分享名片]</span></p>');
  }

  if (!lines.length) {
    lines.push('<p class="muted">[结构化消息]</p>');
  }
  return (
    `<div class="chat-rich-body">${lines.join('')}</div>` +
    `<details class="materials-diagnostics"><summary>查看原始消息数据</summary><pre class="diagnostic">${e(rawText)}</pre></details>`
  );
}

export function createCatalog({
  app,
  shell,
  isActive,
  onRoute,
  integrated = false,
  navigate,
  onExtract,
}) {
  let active = false,
    loadedHash = '';
  const tip = document.createElement('div');
  tip.id = 'catalog-material-tip';
  tip.className = 'wb-hint-tip';
  tip.setAttribute('role', 'tooltip');
  tip.hidden = true;
  document.body.append(tip);
  const hideTip = mountTooltips(app, tip);
  const selectedRecords = new Set();
  function syncRecords() {
    const feedback = app.querySelector('[data-record-selection]');
    if (!feedback) return;
    const boxes = [...app.querySelectorAll('[data-record-select]:not(:disabled)')];
    boxes.forEach(box => {
      box.checked = selectedRecords.has(box.dataset.recordSelect);
    });
    const head = app.querySelector('[data-record-page]'),
      n = boxes.filter(b => b.checked).length;
    if (head) {
      head.checked = !!n && n === boxes.length;
      head.indeterminate = !!n && n < boxes.length;
      head.disabled = !boxes.length;
    }
    const hasSelection = n > 0;
    if (feedback.hidden !== !hasSelection) {
      app.querySelector('[data-library-actions]').innerHTML = libraryActionButtons(
        route.kind,
        n > 0
      );
    }
    feedback.hidden = !hasSelection;
    feedback.querySelector('strong').textContent = `本页已选 ${n} 项`;
    const chosen = chosenRecords();
    const extract = app.querySelector('[data-action="extract-knowledge"], [data-library-extract]');
    if (extract) {
      const unavailable = chosen.filter(item => !item.eligible).length;
      extract.textContent = n ? '提炼所选资料' : '提炼业务知识';
      extract.setAttribute('aria-disabled', String(Boolean(unavailable || extract.disabled)));
      extract.toggleAttribute('data-toolbar-hint', unavailable > 0);
      if (unavailable)
        extract.dataset.tip = `所选资料中有 ${unavailable} 项暂无可读原文或未允许提炼，请调整选择。`;
      else delete extract.dataset.tip;
      if (extract.matches('a')) {
        extract.dataset.libraryExtract ||= extract.href;
        if (unavailable) {
          extract.removeAttribute('href');
          extract.tabIndex = 0;
          return;
        }
        extract.removeAttribute('tabindex');
        const url = new URL(extract.dataset.libraryExtract);
        const params = new URLSearchParams(url.hash.slice(1));
        params.set(
          'materialIds',
          extractionIds(currentPageSelection(data.items || [], selectedRecords)).join(',')
        );
        url.hash = params.toString();
        extract.href = url.href;
      }
    }
  }
  const localSwrMap = new Map();
  const SWR_TTL_MS = 300_000;
  function swrKeyFor(req) {
    if (!req?.view || req.view === 'orgbooks') return '';
    const prefix = catalogModule(req.view) === 'people' ? 'people:' : 'materials:';
    if (req.view === 'library') {
      return `${prefix}library:${req.kind || 'document'}:${req.tag || 'all'}:${req.q || ''}:${req.offset || 0}`;
    }
    if (req.view === 'collections') {
      return `${prefix}collections:${req.tab || 'records'}:${req.runType || 'all'}:${req.attention || '0'}:${req.offset || 0}`;
    }
    if (req.view === 'collection') {
      return `${prefix}collection:${req.id || ''}`;
    }
    if (req.view === 'material') {
      return `${prefix}material:${req.id || ''}:${req.snapshotId || ''}:${req.tab || 'content'}:${req.section || 'body'}:${req.usage || 'all'}:${req.speechQuery || ''}:${req.offset || 0}:${req.recordKeys || ''}`;
    }
    if (req.view === 'people') {
      return `${prefix}people:${req.q || ''}:${req.offset || 0}`;
    }
    if (req.view === 'person') {
      return `${prefix}person:${req.id || ''}:${req.tab || 'basic'}:${req.scope || ''}:${req.q || ''}:${req.offset || 0}`;
    }
    if (req.view === 'voices' || req.view === 'review') {
      return `${prefix}${req.view}:${req.scope || ''}:${req.q || ''}:${req.offset || 0}`;
    }
    return '';
  }
  async function readViewCache(key) {
    if (!key) return null;
    if (typeof swrCache.readSwrCache === 'function') {
      return swrCache.readSwrCache(key, { persist: false, maxAgeMs: SWR_TTL_MS });
    }
    const entry = localSwrMap.get(key);
    if (!entry) return null;
    if (Date.now() - entry.savedAt > SWR_TTL_MS) {
      localSwrMap.delete(key);
      return null;
    }
    return entry;
  }
  async function writeViewCache(key, value) {
    if (!key || !value) return;
    if (typeof swrCache.writeSwrCache === 'function') {
      await swrCache.writeSwrCache(key, { data: value }, { persist: false, ttlMs: SWR_TTL_MS });
      return;
    }
    localSwrMap.set(key, { data: value, savedAt: Date.now() });
    if (localSwrMap.size > 32) {
      const oldest = localSwrMap.keys().next().value;
      if (oldest) localSwrMap.delete(oldest);
    }
  }
  function hasWarmViewCache(req) {
    const key = swrKeyFor(req || readRoute());
    if (!key) return false;
    if (typeof swrCache.hasWarmCache === 'function') return swrCache.hasWarmCache(key);
    const entry = localSwrMap.get(key);
    return Boolean(entry && Date.now() - entry.savedAt <= SWR_TTL_MS);
  }
  function invalidateViewCache(prefix = '') {
    if (typeof swrCache.invalidateSwrCache === 'function') {
      if (prefix) swrCache.invalidateSwrCache(prefix);
      else {
        swrCache.invalidateSwrCache('materials:');
        swrCache.invalidateSwrCache('people:');
      }
      return;
    }
    for (const key of [...localSwrMap.keys()]) {
      if (!prefix || key.startsWith(prefix)) localSwrMap.delete(key);
    }
  }
  let removalUI,
    closeOrg,
    tocObserver = null,
    syncSettingsDirty = false;
  import('./catalog-removals.mjs')
    .then(({ createRemovalUI }) => {
      removalUI = createRemovalUI({
        app,
        api,
        selectedSources: () => [],
        selectedLibrary: () => chosenRecords().map(item => item.materialId || item.id),
        forget(items) {
          const ids = new Set(items.map(s => s.id));
          if (typeof selectedRecords !== 'undefined') {
            for (const key of selectedRecords)
              if (ids.has(key.split('~')[0])) selectedRecords.delete(key);
          }
        },
        async afterChange(items) {
          invalidateViewCache();
          if (route.view === 'material' && items.some(s => s.id === route.id)) {
            location.hash = hash({
              view: 'library',
              kind: items[0].kind,
              usage: route.usage,
            });
            return;
          }
          await load();
        },
      });
      if (active && data) load({ quiet: true });
    })
    .catch(error => console.warn('资料删除界面尚未就绪', error.name));
  const kinds = { document: '文档', chat: '群聊', meeting: '会议纪要', manual: '人工材料' };
  const states = {
    active: '使用中',
    pending: '待确认',
    retained: '仅留存',
    inherit: '跟随采集策略',
  };
  const meetingStates = {
    inherit: states.inherit,
    active: '允许用于 AI 整理',
    pending: '待确认后参与',
    retained: '暂不参与',
  };
  const parts = {
    body: '正文',
    comments: '评论',
    images: '图片',
    attachments: '附件',
    messages: '消息',
    members: '成员快照',
    transcript: '逐字稿',
    summary: '平台总结',
    recording: '录音／录屏',
    roster: '参会人名单',
  };
  const phases = {
    pending: resolveRunStatus('pending').label,
    queued: resolveRunStatus('queued').label,
    running: resolveRunStatus('running').label,
    saved: resolveRunStatus('completed').label,
    unchanged: '内容未变化',
    completed: resolveRunStatus('completed').label,
    partial: resolveRunStatus('partial').label,
    failed: resolveRunStatus('failed').label,
    blocked: resolveRunStatus('blocked').label,
    interrupted: resolveRunStatus('interrupted').label,
    cancelled: resolveRunStatus('cancelled').label,
  };
  const componentNames = {
    synced_reference: '同步引用',
    calendar_event: '日程卡片',
    iframe: '内嵌页面',
    file: '原始附件',
    source: '原始附件',
    dynamic_html: '动态图表',
    isv: '平台小组件',
    meego: '项目卡片',
  };
  const product = {
    acquired: '已获取',
    unavailable: '未获取',
    not_requested: '未配置获取',
    unknown: '待核对',
    absent: '飞书本次未提供',
  };
  const at = value => {
    const date =
      typeof value === 'number' || /^\d{10,13}$/.test(String(value))
        ? new Date(Number(value) * (Number(value) < 1e11 ? 1000 : 1))
        : new Date(value);
    return value && Number.isFinite(date.getTime())
      ? date.toLocaleString('zh-CN', {
          timeZone: 'Asia/Shanghai',
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
          hour12: false,
        })
      : '待核对';
  };
  const recordDate = (value, label) =>
    value && at(value) !== '待核对'
      ? at(value)
      : factHint(label, '这份记录没有提供可核对的' + label + '。');
  const day = value => (value ? at(value).split(' ')[0] : '待核对');
  const stamp = value => {
    const seconds = Math.floor(Number(value) / 1000);
    return Number.isFinite(seconds)
      ? (seconds >= 3600
          ? `${Math.floor(seconds / 3600)}:${String(Math.floor(seconds / 60) % 60).padStart(2, '0')}`
          : `${Math.floor(seconds / 60)}`) + `:${String(seconds % 60).padStart(2, '0')}`
      : '—';
  };
  const span = range =>
    range?.from
      ? `${at(range.from)} — ${range.to ? at(range.to) + '（不含）' : '持续更新'}`
      : '未配置';
  const name = value =>
    typeof value === 'string' ? value : value?.name || value?.display_name || '待核对';
  const text = value => (typeof value === 'string' ? value : value?.text || value?.content || '');
  const hash = params =>
    '#' +
    new URLSearchParams(
      Object.fromEntries(
        Object.entries({ ...params, module: catalogModule(params.view) }).filter(
          ([, v]) => v !== undefined && v !== null && v !== ''
        )
      )
    ).toString();
  const link = (label, params, cls = '') =>
    `<a class="${cls}" href="${e(hash(params))}">${label}</a>`;
  const note = (message, error = false) =>
    message
      ? `<p class="materials-notice ${error ? 'is-error' : ''}" role="${error ? 'alert' : 'status'}">${e(message)}</p>`
      : '';
  const sub = message => `<p class="materials-row-meta">${e(message)}</p>`;
  const status = (label, tone = '') => `<span class="materials-status ${tone}">${e(label)}</span>`;
  const external = source => {
    try {
      const url = new URL(source.url);
      if (url.protocol !== 'https:') return '';
      return `<a class="external-icon" href="${e(url.href)}" target="_blank" rel="noopener noreferrer" aria-label="在原平台打开 ${e(source.title)}" title="在原平台打开">${icon('link')}</a>`;
    } catch {
      return '';
    }
  };
  const chatIdentity = (source, content) =>
    source.kind === 'chat'
      ? `<span class="catalog-chat-identity">${chatAvatar(source)}${content}</span>`
      : content;
  const title = (source, view = 'material', extra = {}) =>
    chatIdentity(
      source,
      `<span class="catalog-title-link">${link(e(source.title), { view, id: source.id, usage: route.usage || 'active', back: location.hash.slice(1), ...extra }, 'materials-name')}${external(source)}</span>`
    );
  const empty = (message, detail = '') =>
    `<div class="materials-empty"><h2>${e(message)}</h2>${detail ? `<p>${e(detail)}</p>` : ''}</div>`;
  const tabs = (items, selected, key = 'kind') =>
    `<nav class="materials-tabs" aria-label="${key === 'kind' ? '资料类型' : '当前页面内容'}">${items.map(([value, label]) => link(e(label), key === 'kind' ? memory('last:' + route.view + ':' + value) || { view: route.view, kind: value } : { ...route, [key]: value, offset: 0 }, `tab ${selected === value ? 'active' : ''}`)).join('')}</nav>`;
  const listKey = () =>
    `catalog:${route.view === 'library' ? 'records-v2' : route.view}:${route.view === 'collections' ? route.tab || 'records' : route.view === 'people' ? 'directory' : route.kind}`;
  const catalogActions = (primary = '', secondary = '', leading = '') =>
    listActions({
      leading,
      tools:
        utilityButton(
          '刷新列表',
          'reload',
          'refresh',
          route.view === 'library' ? 'data-toolbar-hint' : ''
        ) + columnMenu(listKey(), route.view === 'library'),
      primary,
      secondary,
    });
  const table = (head, rows, cls = '', columns = []) =>
    `<div class="table-wrap"><table class="materials-table catalog-table ${cls}" ${['library', 'people', 'collections'].includes(route.view) ? `data-column-table="${e(listKey())}" data-fixed-columns="${route.view === 'library' ? '0,1' : cls === 'meeting' ? 1 : 0}"` : ''}>${columns.length ? `<colgroup>${columns.map(key => `<col class="source-col-${e(key)}">`).join('')}</colgroup>` : ''}<thead><tr>${head.map(label => (typeof label === 'string' ? `<th scope="col">${e(label)}</th>` : `<th scope="col"${label.cls ? ` class="${e(label.cls)}"` : ''} data-column-name="${e(label.label)}">${label.html ?? e(label.label)}</th>`)).join('')}</tr></thead><tbody>${rows}</tbody></table></div>`;
  const choices = (label, key, value, options) =>
    `<label class="materials-filter"><span>${label}</span><select name="${key}">${options.map(([id, label]) => `<option value="${e(id)}" ${value === id ? 'selected' : ''}>${e(label)}</option>`).join('')}</select></label>`;
  let workbenchUrl = null;
  const workbenchLink = (label, fragment, cls = '', attrs = '') =>
    workbenchUrl === null
      ? ''
      : `<a class="${cls}" href="${e(workbenchUrl + '/' + fragment)}" ${attrs}>${label}</a>`;
  let route = {},
    data,
    session = '',
    generation = 0,
    poll,
    modal,
    modalContext = {},
    focusBeforeModal,
    noticeText = '',
    trackedUpdate;
  function readRoute() {
    const value = Object.fromEntries(new URLSearchParams(location.hash.slice(1)));
    if (
      ![
        'library',
        'material',
        'sources',
        'source',
        'collections',
        'collection',
        'people',
        'orgbooks',
        'person',
        'voices',
        'review',
      ].includes(value.view)
    )
      value.view = 'library';
    if (value.view === 'sources') value.view = 'library';
    if (value.view === 'source') {
      value.view = 'material';
      value.usage ||= 'all';
      value.tab = value.blockId ? 'content' : 'history';
    }
    if (value.view === 'material' && value.tab === 'source') value.tab = 'history';
    if (
      value.view === 'library' &&
      !value.tag &&
      ['pending', 'retained', 'active'].includes(value.usage)
    )
      value.tag = value.usage;
    if (!kinds[value.kind]) value.kind = 'document';
    if (!['active', 'pending', 'retained', 'all'].includes(value.usage))
      value.usage = ['library', 'material'].includes(value.view) ? 'all' : 'active';
    value.offset = Math.max(0, Number(value.offset) || 0);
    return value;
  }
  function memory(key, value) {
    try {
      if (value !== undefined) sessionStorage.setItem('luli:catalog:' + key, JSON.stringify(value));
      else return JSON.parse(sessionStorage.getItem('luli:catalog:' + key) || 'null');
    } catch {}
    return null;
  }
  function remember() {
    memory('scroll:' + loadedHash, scrollY);
    if (['library', 'sources', 'collections', 'people', 'voices', 'review'].includes(route.view)) {
      memory('last:' + route.view, route);
      if (['library', 'sources'].includes(route.view))
        memory('last:' + route.view + ':' + route.kind, route);
    }
  }
  async function api(path, input) {
    if (input !== undefined && !session)
      session = (await (await fetch('/materials/api/session')).json()).session;
    const response = await fetch('/materials/api/' + path, {
      method: input === undefined ? 'GET' : 'POST',
      headers:
        input === undefined
          ? {}
          : { 'Content-Type': 'application/json', 'X-Luli-Data-Session': session },
      body: input === undefined ? undefined : JSON.stringify(input),
    });
    const value = await response.json();
    if (!response.ok) {
      const error = Error(value.error || '操作未完成');
      error.status = response.status;
      // Obtain a fresh session on the next explicit attempt if the service was restarted.
      if (response.status === 403 && input !== undefined) session = '';
      throw error;
    }
    return value;
  }
  async function workbenchApi(path, input, token) {
    const response = await fetch(
      (workbenchUrl || '') + path,
      input === undefined
        ? {}
        : {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Luli-Session': token },
            body: JSON.stringify(input),
          }
    );
    if (!response.ok) {
      const value = await response.json().catch(() => ({}));
      const error = Error(value.error || '工作台请求未完成');
      error.status = response.status;
      throw error;
    }
    return response.json();
  }
  async function orchestrationContext(fallback = []) {
    if (!integrated) return { agents: [], ontologies: fallback };
    const directory = await readAgentDirectory(workbenchApi).catch(() => null);
    if (directory?.ontologies?.length) return directory;
    const workspace = await workbenchApi('/api/agent/workspace?deferPending=1').catch(() => null);
    return {
      agents: directory?.agents || agentDirectory(workspace),
      ontologies:
        workspace?.ontologies ||
        workspace?.records?.filter(record => record.kind === 'ontology') ||
        fallback,
    };
  }
  const query = (path, params) =>
    api(
      path +
        '?' +
        new URLSearchParams(Object.fromEntries(Object.entries(params).filter(([, v]) => v != null)))
    );
  function readingBack(fallback, label = '返回列表') {
    try {
      const value = JSON.parse(sessionStorage.getItem('luli:catalog-return:' + route.returnKey));
      if (value?.hash?.startsWith('#')) {
        const from = resolveWorkbenchRoute(value.hash);
        const runs =
          from.module === 'agents' &&
          from.agentPage !== 'models' &&
          (from.agentTab === 'runs' || (!from.agentTab && from.id));
        const detail =
          (from.readingId && ['library', 'graph'].includes(from.view)) ||
          (from.view === 'library' &&
            from.id &&
            (from.subview === 'list' || from.kind === 'claim'));
        const object =
          from.view === 'library' && from.id && (!from.subview || from.subview === 'explore');
        const backLabel =
          from.module === 'projects'
            ? '返回项目'
            : runs
              ? '返回执行记录'
              : detail
                ? '返回知识详情'
                : object
                  ? '返回对象档案'
                  : '返回上一页';
        return `<a href="${e(integrated ? value.hash : '/?materialReturn=' + encodeURIComponent(route.returnKey) + value.hash)}" ${integrated ? `data-workbench-return="${e(route.returnKey)}"` : ''}>${backLabel}</a>`;
      }
    } catch {}
    return link(
      fallback.view === 'material'
        ? '← 返回资料详情'
        : fallback.view === 'orgbooks'
          ? '返回组织与分工'
          : label,
      fallback
    );
  }
  function pageHead(label, pageTabs = '', description = '', portrait = '', top = '') {
    return `<header class="materials-heading">${top}<div class="materials-title"><div><h1 id="page-title" tabindex="-1">${portrait ? `<span class="catalog-person-identity">${portrait}<span>${e(label)}</span></span>` : e(label)}</h1>${description ? sub(description) : ''}</div></div>${pageTabs}</header>`;
  }
  function panel(heading, content, actions = '', cls = '') {
    return `<section class="materials-panel ${cls}">${heading || actions ? `<div class="materials-panel-heading">${heading ? `<h2>${e(heading)}</h2>` : '<span></span>'}<div class="head-actions">${actions}</div></div>` : ''}${content}</section>`;
  }
  function pagination(result) {
    const offset = Number(result.offset) || 0;
    const step = route.view === 'material' ? 100 : route.view === 'collections' ? 20 : 50;
    return `<footer class="materials-pagination"><span>共 ${result.total} 条${result.total ? ` · ${offset + 1}–${Math.min(offset + result.items.length, result.total)}` : ''}</span><div>${offset ? link('上一页', { ...route, offset: Math.max(0, offset - step) }) : '<span>上一页</span>'}${result.nextOffset != null ? link('下一页', { ...route, offset: result.nextOffset }) : '<span>下一页</span>'}</div></footer>`;
  }
  function filters({
    usage = false,
    placeholder = '搜索标题与原文',
    extra = '',
    actions = '',
  } = {}) {
    return `<form class="materials-filters workspace-filter list-filter-row" id="catalog-search"><div class="filter-controls"><label class="materials-filter"><span>搜索</span>${searchInput({ name: 'q', value: route.q, placeholder, maxLength: 300 })}</label>${
      usage
        ? choices(
            '使用状态',
            'usage',
            route.usage,
            Object.entries({ ...states, all: '全部状态' }).filter(([key]) => key !== 'inherit')
          )
        : ''
    }${extra}<div class="query-actions"><button type="submit" class="query-action">查找</button>${b('重置', 'clear', '', 'inline-action')}</div></div>${actions}</form>`;
  }
  function mountMaterialToc() {
    tocObserver?.disconnect();
    tocObserver = null;
    const buttons = [...app.querySelectorAll('[data-action="material-toc-jump"]')];
    if (!buttons.length || typeof IntersectionObserver === 'undefined') return;
    const map = new Map();
    for (const btn of buttons) {
      const target = document.getElementById(btn.dataset.target);
      if (target) map.set(target, btn);
    }
    if (!map.size) return;
    tocObserver = new IntersectionObserver(
      entries => {
        const visible = entries
          .filter(entry => entry.isIntersecting)
          .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)[0];
        if (!visible) return;
        const activeBtn = map.get(visible.target);
        if (!activeBtn) return;
        for (const btn of buttons) {
          if (btn === activeBtn) btn.setAttribute('aria-current', 'location');
          else btn.removeAttribute('aria-current');
        }
      },
      { rootMargin: '-12% 0px -75% 0px', threshold: 0 }
    );
    for (const target of map.keys()) tocObserver.observe(target);
  }
  function renderPage(content) {
    if (!active) return;
    hideTip();
    syncSettingsDirty = false;
    const section = ['collections', 'collection'].includes(route.view)
      ? 'collections'
      : ['people', 'person'].includes(route.view)
        ? 'people'
        : ['voices', 'review'].includes(route.view)
          ? 'voices'
          : 'library';
    const people = catalogModule(route.view) === 'people';
    app.innerHTML = `${noticeText ? `<div class="catalog-feedback" role="status">${e(noticeText)}${trackedUpdate?.hash === location.hash ? ' · ' + link('查看运行', { view: 'collection', id: trackedUpdate.id, back: location.hash.slice(1) }) : ''}</div>` : ''}${content}`;
    shell.update(
      { module: people ? 'people' : 'materials', section },
      `${people ? '人员管理' : '资料中心'}<span>/</span>${e(people ? { people: '人员目录', person: data?.person?.name || '人员详情', voices: '发言与录音', review: '发言与录音' }[route.view] : { library: '资料库', material: '资料详情', collections: '采集管理', collection: '采集详情' }[route.view])}`
    );
    removalUI?.mount(route, data);
    mountListControls(app);
    mountPersonAvatars(app);
    mountSpeechReview();
    mountMessageDistributions(app);
    mountMaterialToc();
    syncRecords();
    onRoute();
  }

  function productState(value, label) {
    return product[value] && value !== 'unknown'
      ? e(product[value])
      : factHint(label, '平台还没有提供' + label + '的获取情况。');
  }
  function libraryView(result) {
    const kind = route.kind,
      chat = kind === 'chat';
    const names = {
      document: ['文档标题', '维护人', '原文修改'],
      chat: ['群名称', '群成员', '消息时段'],
      meeting: ['会议标题', '参会人员', '会议开始'],
      manual: ['材料标题', '提交人', '原始记录'],
    };
    const [subject, person, original] = names[kind];
    const tagOptions = [
      ['all', '全部标签'],
      ['updates', '待处理更新'],
      ['brief', '已整理，待补摘要'],
      ['active', '使用中'],
      ['pending', '待确认'],
      ['retained', '仅留存'],
    ];
    if (integrated)
      tagOptions.push(
        ['cited', '已有引用'],
        ...(result.ontologies || []).map(o => ['ontology:' + o.id, o.name])
      );
    for (const label of result.versionLabels || []) tagOptions.push([label.toLowerCase(), label]);
    const headers = [
      {
        label: '选择',
        html: '<label class="checkbox"><input type="checkbox" data-record-page aria-label="选择当前页"></label>',
      },
      subject,
      person,
      '摘要',
      ...(chat ? ['消息分布'] : []),
      '时间',
      '操作',
    ];
    const rows = result.items
      .map(item => {
        const detail = libraryDetail(item, route, location.hash.slice(1));
        const hasContent = item.hasContent ?? (!!item.snapshotId || !!item.records?.length);
        const key = item.materialId || item.recordId;
        const neutralTags = [];
        const statusTags = [];
        if (item.versionLabel && kind !== 'chat') neutralTags.push(item.versionLabel);
        if (kind === 'meeting' && item.meetingArtifacts) {
          if (item.meetingArtifacts.hasNote) neutralTags.push('含智能纪要');
          else if (!item.meetingArtifacts.hasRecording && !item.meetingArtifacts.hasTranscript)
            statusTags.push(['无纪要/录屏', 'is-warning']);
        }
        if (item.role === 'reference') neutralTags.push('历史参考');
        if (item.awaitingContent && !attentionLabel(item))
          statusTags.push(['尚无原文', 'is-warning']);
        if (item.usage === 'pending') statusTags.push([states.pending, 'is-warning']);
        else if (item.usage === 'retained') statusTags.push([states.retained, '']);
        if (item.newerPendingVersion) statusTags.push(['新版待确认', 'is-warning']);
        if (item.newerVersionLabel)
          statusTags.push(['有新版 ' + item.newerVersionLabel, 'is-warning']);
        const attention = attentionLabel(item);
        const badges =
          neutralTags.map(label => `<span class="badge">${e(label)}</span>`).join('') +
          ontologyMarks(
            (item.ontologies || []).map(o =>
              route.tag === 'ontology:' + o.id && item.versionLabel
                ? { ...o, name: o.name + ' · 关联 ' + item.versionLabel }
                : o
            )
          ) +
          statusTags.map(([label, tone]) => status(label, tone)).join('');
        const headline =
          chatIdentity(
            item,
            `<span class="catalog-title-link">${link(e(item.title), detail, 'materials-name')}${external(item)}</span>`
          ) +
          (badges ? `<div class="record-tags">${badges}</div>` : '') +
          (attention ? `<div class="record-tags">${status(attention, 'is-warning')}</div>` : '');
        const roster = item.roster;
        const chatRosterTip =
          chat && roster ? `当前范围 ${roster.senders?.length || 0} 位已识别发言人` : '';
        const participants =
          kind === 'manual'
            ? `<span class="nowrap-text" style="white-space:nowrap">${e(item.submitter || '未注明')}</span>`
            : chatRosterTip
              ? `<div title="${e(chatRosterTip)}" data-tip="${e(chatRosterTip)}">${recordPeople(item, true)}</div>`
              : recordPeople(item, true);
        const preview = item.summaryPreview || {};
        const summary =
          `<div class="record-brief-text">${e(preview.text || '暂无可读文字')}</div>` +
          (preview.origin ? sub(preview.origin) : '') +
          matchLinks(item, detail, route, link);
        const originalValue = chat
          ? item.messageRange?.from
            ? span(item.messageRange)
            : '未注明'
          : kind === 'meeting'
            ? item.meetingTime
              ? at(item.meetingTime) +
                (item.durationMs != null ? ' · ' + stamp(item.durationMs) : '')
              : '未注明'
            : kind === 'document'
              ? item.revisedAt
                ? at(item.revisedAt)
                : '未注明'
              : item.publishedAt
                ? at(item.publishedAt)
                : '未注明';
        const nowrapTime = value =>
          `<span class="nowrap-time source-date" style="white-space:nowrap;overflow-wrap:normal;word-break:keep-all"><time class="catalog-time-value">${e(value)}</time></span>`;
        const times = chat
          ? `<div title="${e('采集范围：' + originalValue)}" data-tip="${e('采集范围：' + originalValue)}">${item.recentMessageAt ? '<div class="catalog-time-line" style="white-space:nowrap">最近消息 ' + nowrapTime(at(item.recentMessageAt)) + '</div>' : '暂无可见消息'}${item.lastCheckedAt ? `<p class="materials-row-meta catalog-time-line" style="white-space:nowrap">最近核实 ${nowrapTime(at(item.lastCheckedAt))}</p>` : ''}</div>`
          : `<div class="catalog-time-line" style="white-space:nowrap">${e(original)} ${nowrapTime(originalValue)}</div><p class="materials-row-meta catalog-time-line" style="white-space:nowrap">资料库更新 ${nowrapTime(item.fetchedAt ? at(item.fetchedAt) : '尚未入库')}</p>`;
        const attrs = `data-id="${e(item.id)}"`,
          compact = (label, action, extra = '') =>
            b(label, action, attrs + ' ' + extra, 'inline-action');
        const update =
          kind === 'manual'
            ? compact('编辑出处', 'source-edit')
            : compact(
                updateLabel(item),
                'collect',
                trackedUpdate?.pending && trackedUpdate.sourceId === item.id ? 'disabled' : ''
              );
        const second =
          item.matchedVersions?.length > 1
            ? compact('查看总结', 'choose-summary')
            : hasContent
              ? item.usage === 'pending'
                ? link('确认用途', { ...detail, tab: 'history' }, 'inline-action')
                : link('查看总结', { ...detail, tab: 'organization' }, 'inline-action')
              : '';
        const actions = `<div class="catalog-actions inline-actions" style="display:inline-flex;align-items:center;flex-wrap:nowrap;white-space:nowrap;gap:10px">${update}${second}<button type="button" class="inline-action" data-removal-action="one" data-id="${e(item.id)}">删除</button></div>`;
        const cells = [
          `<label class="checkbox"><input type="checkbox" data-record-select="${e(key)}" aria-label="选择 ${e(item.title)}"></label>`,
          headline,
          participants || '未注明',
          summary,
          ...(chat
            ? [
                hasContent || item.messageRange
                  ? messageDistribution(item) + sub(item.messages + ' 条可见消息')
                  : '尚未获取',
              ]
            : []),
          times,
          actions,
        ];
        const timeIndex = cells.length - 2;
        const actionIndex = cells.length - 1;
        return `<tr data-record-key="${e(key)}">${cells.map((c, i) => `<td class="${i === 0 ? 'record-check' : i === 3 ? 'catalog-summary' : i === timeIndex ? 'catalog-time-cell' : i === actionIndex ? 'catalog-actions-cell' : ''}">${c}</td>`).join('')}</tr>`;
      })
      .join('');
    const selection = librarySelectionBar();
    const main = onExtract
      ? b('提炼业务知识', 'extract-knowledge', '', 'primary')
      : workbenchLink(
          '提炼业务知识',
          '#' +
            new URLSearchParams({
              module: 'ontology',
              view: 'library',
              extract: '1',
              materialKind: kind,
            }),
          'primary-link',
          'data-library-extract role="link"'
        ) ||
        b(
          '提炼业务知识',
          'extract-knowledge',
          'disabled title="连接工作台后可提炼业务知识"',
          'primary'
        );
    const actions = catalogActions(
      main,
      `<div class="library-business-actions" data-library-actions>${libraryActionButtons(kind)}</div>`,
      selection
    );
    const search = filters({
      placeholder: '搜索标题、原文或姓名',
      extra: choices('标签', 'tag', route.tag || 'all', tagOptions),
      actions,
    });
    return (
      pageHead('资料库', tabs(Object.entries(kinds), kind)) +
      search +
      `<div class="materials-work">${panel('', table(headers, rows || `<tr><td colspan="${headers.length}">${empty('没有匹配的资料', '可更换标签或调整搜索词。')}</td></tr>`, 'record-list unified-records ' + kind) + pagination(result))}</div>`
    );
  }
  function selectionInfo(item) {
    return {
      id: item.id,
      materialId: item.materialId,
      title: item.title,
      kind: item.kind,
      snapshotId: item.snapshotId,
      range: item.messageRange,
      canBackfill: item.canBackfill,
      eligible: extractionRecords(item).length > 0,
    };
  }
  function chosenRecords() {
    return route.view === 'library'
      ? currentPageSelection(data?.items || [], selectedRecords).map(selectionInfo)
      : [];
  }
  function coverageText(item) {
    const { source, coverage } = item,
      c = source.coverage || {};
    if (!source.snapshotId)
      return (
        {
          document: '尚无本地内容',
          chat: '尚未获取消息',
          meeting: '尚无会议资料',
          manual: '尚无材料内容',
        }[source.kind] || '尚未获取'
      );
    if (source.kind === 'chat') {
      const end = latestCoverageEnd(coverage);
      return end
        ? '最晚已检查到 ' + at(end) + (item.gaps?.length ? '，采集范围内仍有时段未获取。' : '')
        : '消息覆盖待核对';
    }
    if (source.kind === 'meeting')
      return (
        Object.entries(c.parts || {})
          .map(([key, value]) => `${parts[key]}：${product[value] || '待核对'}`)
          .join('；') || '会议产物待核对'
      );
    if (source.kind === 'document') {
      if (source.syncState === 'current') return '上次检查时，本地与在线版本号一致';
      if (source.syncState === 'outdated') return '在线内容已更新，待获取';
      if (!source.revisedAt) return '版本差异待核对';
      return '本地内容修改于 ' + at(source.revisedAt);
    }
    return '已保存人工提供的内容';
  }
  function policySummary(policy) {
    return { local: '本机采集', manual: '人工导入' }[policy.executor] || '待核对';
  }
  function policyBody(item) {
    return `<p>${e(policySummary(item.policy))}</p>${sub(item.policy.parts.map(key => parts[key]).join('、'))}${sub(item.policy.review === 'automatic' ? '校验通过后使用' : '确认后使用')}<div class="catalog-actions">${b('调整采集策略', 'policy', `data-id="${item.source.id}"`)}</div>`;
  }
  function collectionsView(value) {
    const tab = route.tab || 'records',
      pageTabs = tabs(
        [
          ['records', '运行记录'],
          ['policies', '采集策略'],
        ],
        tab,
        'tab'
      );
    if (tab === 'policies') {
      const { syncSettings, items } = value;
      const typePlans = Object.entries(onlineKinds)
        .map(([kind, name]) => {
          const { plan, inherits } = planInputForType(syncSettings, kind);
          return scheduleFields(kind, plan, { name, inherits });
        })
        .join('');
      const schedule = `<div class="sync-plan-grid">${scheduleFields('global', syncSettings.schedule.global, { name: '全局默认', global: true })}${typePlans}<div class="sync-plan" role="group" aria-label="人工材料"><h3>人工材料</h3><p class="materials-row-meta">仅手动</p></div></div>`;
      const types = table(
        ['类型', '执行方式', '获取内容', '资料使用规则', '操作'],
        items
          .map(
            policy =>
              `<tr><td>${kinds[policy.kind]}</td><td>${e({ local: '本机采集', manual: '人工导入' }[policy.executor])}${policy.kind === 'chat' ? sub(span(policy.range)) : ''}</td><td>${e(policy.parts.map(key => parts[key] || key).join('、'))}</td><td>${policy.review === 'automatic' ? '校验通过后使用' : '确认后使用'}</td><td class="catalog-actions-cell">${b('调整策略', 'default-policy', `data-kind="${policy.kind}"`, 'inline-action')}</td></tr>`
          )
          .join('')
      );
      return (
        pageHead('采集管理', pageTabs) +
        `<div class="materials-work"><form id="sync-settings-form">
          <p class="form-error" data-sync-error role="alert" tabindex="-1" hidden></p>
          ${panel('步骤 1 · 自动更新计划', schedule)}
          ${panel(
            '步骤 2 · 本体整理（可选）',
            renderFollowUp({
              ...value.orchestration,
              value: syncSettings.ontologyFollowUp || {},
              label: '日常更新启用步骤 2（本体整理）',
            })
          )}
          ${panel('全量检查策略', checkStrategyFields(syncSettings.checkStrategy))}
          <div class="form-actions sync-save"><span class="small muted">以上三项配置一并保存；下方「类型默认采集范围」按行单独调整。</span><button type="submit" class="primary">保存更新与检查策略</button></div>
        </form>${panel('类型默认采集范围', types)}</div>`
      );
    }
    const rows = value.items
      .map(task => {
        const type = runTypes[task.runType] || runTypes.manual;
        const destination = { view: 'collection', id: task.id, back: location.hash.slice(1) };
        const [first, second] = collectionSteps(
          task,
          value.orchestration?.agents,
          value.orchestration?.ontologies
        );
        const fallbackTitles = Array.isArray(task.items)
          ? [...new Set(task.items.map(item => item.source?.title).filter(Boolean))]
          : [];
        const titles = task.targetTitles?.length ? task.targetTitles : fallbackTitles;
        const targetCount = task.targetCount ?? (fallbackTitles.length || runSummary(task).sources);
        const targetText =
          task.targetSummary ||
          (titles.length
            ? titles.slice(0, 2).join('、') +
              (targetCount > Math.min(2, titles.length) ? ` 等 ${targetCount} 项` : '')
            : first.scope || '—');
        const targetTitleAttr = titles.length ? ` title="${e(titles.join('、'))}"` : '';
        const kindLabels = (task.targetKinds || [])
          .map(kind => kinds[kind] || kind)
          .filter(Boolean)
          .join(' · ');
        const rowActions = [];
        if (second.batchId) rowActions.push(batchHistoryLink(second));
        if (task.hasAttention || issuePhases.includes(first.status))
          rowActions.push(link('查看异常', { ...destination, attention: '1' }, 'inline-action'));
        return `<tr><td>${link(e(task.reason || type), destination, 'materials-name')}</td>
        <td class="collections-target-cell"${targetTitleAttr}><div>${e(targetText)}</div>${kindLabels ? sub(kindLabels) : ''}</td>
        <td><span class="badge">${e(type)}</span></td>
        <td>${runStatus(first.status)}${sub(first.summary)}</td>
        <td>${runStatus(second.status)}${second.scope && second.scope !== '—' ? sub(second.scope) : ''}</td>
        <td class="catalog-time-cell"><span class="nowrap-time source-date" style="white-space:nowrap;overflow-wrap:normal;word-break:keep-all"><time class="catalog-time-value">${e(at(task.createdAt))}</time></span></td>
        <td class="catalog-actions-cell"><div class="catalog-actions inline-actions" style="display:inline-flex;align-items:center;flex-wrap:nowrap;white-space:nowrap;gap:12px">${rowActions.join('') || '—'}</div></td></tr>`;
      })
      .join('');
    const toolbar = `<form id="catalog-search" class="materials-filters workspace-filter list-filter-row">
      <div class="filter-controls">${choices('运行类型', 'runType', route.runType || 'all', Object.entries(runTypes))}
      ${choices('结果', 'attention', route.attention || '0', [
        ['0', '全部记录'],
        ['1', '只看需关注'],
      ])}</div>
      ${catalogActions(b('全量检查', 'confirm-full-check', '', 'primary'))}
    </form>`;
    return (
      pageHead('采集管理', pageTabs) +
      toolbar +
      `<div class="materials-work">${panel('', table(['运行记录', '采集对象', '类型', '步骤 1 · 资料同步与可读核验', '步骤 2 · 本体整理', '发起时间', '操作'], rows || `<tr><td colspan="7">${empty('当前筛选条件下暂无运行记录')}</td></tr>`, 'collections') + pagination(value))}</div>`
    );
  }
  function remoteTaskDetails(task) {
    if (!task.remoteJobs?.length) return '';
    return `<details class="materials-diagnostics"><summary>云端执行与恢复</summary>${task.remoteJobs.map(job => `<div class="catalog-history"><p>${e(task.items.find(item => item.itemId === job.itemId)?.source.title || '采集对象')} · ${e(job.state === 'finished_without_receipt' ? '云端任务已结束，尚未收到原文的归档回执。' : job.state === 'received' ? '原文已接收' : job.dispatchUncertain ? '提交结果未知' : '保留原任务继续接收')}</p>${job.runId ? sub('原云端任务：' + job.runId) : sub('尚未确认云端任务标识')}${job.reportedDiagnostic ? `<pre class="diagnostic">${e(job.reportedDiagnostic)}</pre>` : ''}${job.dispatchUncertain ? b('关联原任务', 'remote-attach', `data-item="${e(job.itemId)}"`) : ''}</div>`).join('')}</details>`;
  }
  function pendingList(items = []) {
    if (!items.length) return '';
    return `<ul class="sync-pending-list">${items
      .map(item => {
        const { detail = {} } = item;
        const range = detail.range || detail;
        return `<li>${e(item.label || '待补内容')}${range.from ? sub(span(range)) : ''}${detail.reason || item.lastError ? sub(detail.reason || item.lastError) : ''}</li>`;
      })
      .join('')}</ul>`;
  }
  function batchHistoryLink(step) {
    return workbenchLink(
      '查看执行记录',
      routeHash({
        module: 'agents',
        view: 'agents',
        id: step.batchId,
        batch: '1',
        ontology: step.ontologyId,
      }),
      'inline-action'
    );
  }
  function syncStepsTable(task) {
    const [first, second] = collectionSteps(
      task,
      task.orchestration?.agents,
      task.orchestration?.ontologies
    );
    const working = workingPhases.includes(first.status);
    const firstAction = working
      ? b('取消此步骤', 'task-control', 'data-control="cancel"', 'inline-action danger')
      : [...issuePhases, 'cancelled'].includes(first.status) &&
          task.items.some(
            item =>
              [...issuePhases, 'cancelled'].includes(item.state) &&
              !item.machineOnly &&
              !item.targetMessage
          )
        ? b('恢复此步骤', 'task-control', 'data-control="resume"', 'inline-action')
        : '';
    const action = (label, control, tone = '') =>
      b(label, 'sync-step2', `data-control="${control}"`, 'inline-action ' + tone);
    const canControl = integrated;
    let secondAction = second.batchId ? batchHistoryLink(second) : '';
    if (canControl && second.batchId && activeRunStatus(second.status))
      secondAction += action('停止此步骤', 'stop', 'danger');
    if (canControl && !second.batchId) {
      if (second.status === 'pending') secondAction += action('取消此步骤', 'cancel', 'danger');
      if (working && second.status === 'cancelled') secondAction += action('恢复此步骤', 'restore');
      if (second.canLaunch) secondAction += action('发起此步骤', 'launch');
    }
    const rows = [
      [first, firstAction],
      [second, secondAction],
    ]
      .map(
        ([step, actions]) =>
          `<tr><td><span class="badge">步骤 ${step.number}</span></td><td>${step.label}</td><td>${step.actor}</td>
      <td>${e(step.scope)}</td><td>${runStatus(step.status)}</td><td>${e(step.summary)}</td>
      <td><div class="catalog-actions">${actions || '—'}</div></td></tr>`
      )
      .join('');
    return table(
      ['步骤', '动作名称', '执行者', '目标范围', '动作状态', '处理摘要', '本步骤操作'],
      rows,
      'sync-step-table'
    );
  }
  function collectionView(task) {
    const working = workingPhases.includes(task.phase);
    const repairable = repairableSources(task);
    const isCheck = task.runType === 'full_check';
    const chatRun =
      !isCheck && task.items.length > 0 && task.items.every(item => item.source.kind === 'chat');
    const groups = chatRun ? chatRunGroups(task) : [];
    const purposeLabels = {
      history: '历史消息复核',
      new: '新消息',
      message_repair: '单条消息补核',
    };
    const renderItem = item => {
      const { summary, details } = collectionItemOutcome(item, componentNames);
      const retry =
        !item.machineOnly &&
        !item.targetMessage &&
        !working &&
        [...issuePhases, 'cancelled'].includes(item.state);
      const remainder = (item.remainingPending || []).filter(row => !row.detail?.code);
      const readback = currentReadbackStatus(item);
      const warning =
        ['missing_found', 'unverifiable'].includes(item.outcome) ||
        issuePhases.includes(item.state) ||
        readback === 'failed' ||
        item.unverifiedSegments;
      const valid = !item.removedBy;
      const original = valid
        ? link(
            '打开资料',
            {
              ...(item.source.kind === 'chat' &&
                item.range && { from: item.range.from, to: item.range.to }),
              view: 'material',
              kind: item.source.kind,
              id: item.sourceId,
              snapshotId: item.source.kind === 'chat' ? undefined : item.snapshotId,
              usage: 'all',
              back: location.hash.slice(1),
            },
            'inline-action'
          )
        : '';
      const repair =
        valid &&
        !item.machineOnly &&
        !item.targetMessage &&
        !working &&
        item.source.kind !== 'manual' &&
        (isCheck
          ? repairable.has(item.sourceId)
          : remainder.length > 0 || issuePhases.includes(item.state))
          ? b(
              '立即补齐',
              isCheck ? 'repair-check' : 'collect',
              `data-id="${e(item.sourceId)}" aria-label="立即补齐 ${e(item.source.title)}"`,
              'inline-action'
            )
          : '';
      const diagnostic =
        details.length && !item.machineOnly
          ? `<details class="materials-diagnostics"><summary>查看诊断</summary><pre class="diagnostic">${e(details.join('\n'))}</pre></details>`
          : '';
      const segments = item.segments?.filter(segment => segment.outcome === 'unverifiable') || [];
      const exceptions = item.messageDiagnostics || [];
      const codes = exceptions
        .map(
          issue =>
            '<div>' +
            b(
              e(issue.code),
              'chat-diagnostic',
              'data-code="' + e(issue.code) + '" aria-label="查看异常 ' + e(issue.code) + '"',
              'content-link'
            ) +
            sub(issue.status === 'resolved' ? '已自动补齐' : issue.reason) +
            '</div>'
        )
        .join('');
      const rowResult = item.automaticallyRepaired
        ? '已自动补齐'
        : item.machineOnly
          ? '已保存 ' + item.savedMessages + ' 条 · 跳过 ' + item.skippedMessages + ' 条'
          : resultLabel(item, phases);
      const rowTone = item.automaticallyRepaired
        ? 'is-success'
        : item.state === 'failed'
          ? 'is-error'
          : warning
            ? 'is-warning'
            : ['saved', 'completed', 'checked'].includes(item.state)
              ? 'is-success'
              : '';
      return `<tr><td>${chatRun ? e(purposeLabels[chatRangePurpose(item)] || '指定时段') : e(item.source.title) + sub(kinds[item.source.kind] || '')}</td>
        <td>${item.range ? e(span(item.range)) : e((item.policy?.parts || []).map(key => parts[key] || key).join('、'))}</td>
        <td>${status(rowResult, rowTone)}${item.reason ? sub(item.reason) : ''}${!item.machineOnly && summary && summary !== item.reason ? sub(summary) : ''}${diagnostic}
        ${segments.length ? `<details><summary>${segments.length} 段未能核实</summary>${segments.map(segment => sub(span(segment.range) + ' · ' + segment.reason)).join('')}</details>` : ''}</td>
        <td>${status(readbackLabels[readback] || readbackLabels.skipped, readback === 'passed' ? 'is-success' : readback === 'failed' ? 'is-warning' : '')}
        ${!item.machineOnly && (item.readback?.issues || []).length ? `<details><summary>打开验证说明</summary>${item.readback.issues.map(issue => sub(issue.reason)).join('')}</details>` : ''}</td>
        <td>${codes}${remainder.length ? status('待补 ' + remainder.length + ' 项', 'is-warning') + pendingList(remainder) : codes ? '' : '—'}</td>
        <td><div class="catalog-actions">${original}${repair}${retry && valid ? b('重试此项', 'task-control', `data-control="resume" data-source="${e(item.sourceId)}" aria-label="重试 ${e(item.source.title)}"`, 'inline-action') : ''}</div></td></tr>`;
    };
    const onlyIssues = route.attention === '1';
    const showItem = item =>
      !onlyIssues ||
      issuePhases.includes(item.state) ||
      item.remainingPending?.length ||
      item.messageDiagnostics?.length;
    const groupTables = groups
      .map(group => {
        const rows = group.items.filter(showItem);
        if (!rows.length) return '';
        const scope = [
          group.fresh && group.fresh + ' 段新消息',
          group.history && group.history + ' 段历史复核',
        ]
          .filter(Boolean)
          .join(' · ');
        return (
          '<section class="sync-chat-group"><h3>' +
          e(group.title) +
          '</h3>' +
          sub(scope || group.items.length + ' 段') +
          table(
            ['任务内容', '本次范围', '结果', '打开验证', '异常', '操作'],
            rows.map(renderItem).join(''),
            'sync-run-results'
          ) +
          '</section>'
        );
      })
      .join('');
    const filter = chatRun
      ? link(
          onlyIssues ? '查看全部时段' : '只看异常时段',
          { ...route, attention: onlyIssues ? undefined : '1' },
          'inline-action'
        )
      : '';
    const rowTable = chatRun
      ? filter + (groupTables || sub('本次没有异常时段'))
      : task.items.length
        ? table(
            ['来源', '本次范围', '结果', '打开验证', '剩余待补', '操作'],
            task.items.map(renderItem).join(''),
            'sync-run-results'
          )
        : sub('本次没有登记来源');
    const back = route.back
      ? Object.fromEntries(new URLSearchParams(route.back))
      : { view: 'collections' };
    const backLabel =
      back.view === 'material'
        ? '返回资料详情'
        : back.view === 'library'
          ? '返回资料库'
          : back.view === 'collection'
            ? '返回原运行'
            : '返回运行记录';
    const bulk = repairable.size
      ? b(`一键补齐本次漏存（${repairable.size} 个）`, 'repair-check', '', 'primary')
      : '';
    const linked = task.autoRepairRunId
      ? link(
          '查看自动补齐运行',
          { view: 'collection', id: task.autoRepairRunId, back: location.hash.slice(1) },
          'secondary-link'
        )
      : task.checkRunId
        ? link('查看原全量检查', { view: 'collection', id: task.checkRunId }, 'secondary-link')
        : '';
    const totals = runSummary(task);
    const checked = task.items.filter(item => currentReadbackStatus(item) === 'passed').length;
    const failed = task.items.filter(item => currentReadbackStatus(item) === 'failed').length;
    const partial = task.items.filter(item => currentReadbackStatus(item) === 'partial').length;
    const skipped = task.items.length - checked - failed - partial;
    const outcome = isCheck
      ? `已检查 ${totals.completed} 个 · 漏存 ${totals.missing} 个 · 含未能核实 ${totals.unverified} 个`
      : `已完成 ${totals.completed} 个 · 异常 ${totals.attention} 个`;
    const facts = `<dl class="catalog-facts">
      <dt>发起时间</dt><dd>${e(at(task.createdAt))}</dd>
      <dt>执行状态</dt><dd>${runStatus(task.currentPhase || task.phase)}</dd>
      <dt>覆盖来源</dt><dd>${chatRun ? [groups.length + ' 个群', groups.some(group => group.fresh) && groups.reduce((n, g) => n + g.fresh, 0) + ' 段新消息', groups.some(group => group.history) && groups.reduce((n, g) => n + g.history, 0) + ' 段历史复核'].filter(Boolean).join(' · ') : totals.sources + ' 个'}</dd>
      <dt>结果汇总</dt><dd>${e(outcome)}</dd>
      <dt>资料库打开验证</dt><dd>通过 ${checked} 项${partial ? ` · 部分可读 ${partial} 项` : ''} · 失败 ${failed} 项 · 未执行 ${skipped} 项</dd>
      ${task.strategyNote ? `<dt>本次策略</dt><dd>${e(task.strategyNote)}</dd>` : ''}
    </dl>`;
    const blocked = task.autoRepairBlockedSources?.length
      ? note(
          `${task.autoRepairBlockedSources.length} 个来源当前无法自动补齐，可在来源设置查看采集范围与执行方式。`
        )
      : '';
    return `<header class="materials-heading"><div class="materials-reading-actions">${link(backLabel, back)}</div>
      <div class="materials-title"><div><h1 id="page-title" tabindex="-1">${e(task.reason || runTypes[task.runType] || '运行详情')}</h1>${sub(runTypes[task.runType] || '手工更新')}</div>
      <div class="head-actions">${linked}${bulk}</div></div></header>
      <div class="materials-work">${panel('运行概况', facts + blocked + note(task.autoRepairError || task.error, true))}
      ${panel('执行步骤', syncStepsTable(task))}
      ${panel('步骤 1 明细', rowTable)}
      ${remoteTaskDetails(task)}</div>`;
  }
  function assetUrl(
    value,
    sourceId = value.sourceId || data?.source?.id || route.id,
    snapshotId = value.snapshotId ?? data?.source?.snapshotId
  ) {
    return (
      '/materials/api/material/asset?' +
      new URLSearchParams({ id: sourceId, snapshotId, asset: value.asset })
    );
  }
  function citedCell(row, index, html) {
    if (row.type !== 'sheet-row' || row.id !== route.blockId || !route.cell) return html;
    const match = /^([A-Z]+)([1-9][0-9]*)(?::[A-Z]+[1-9][0-9]*)?$/.exec(route.cell);
    if (!match || Number(match[2]) !== row.row) return html;
    const number = [...match[1]].reduce((n, letter) => n * 26 + letter.charCodeAt(0) - 64, 0);
    const selected = row.colIndices
      ? row.colIndices[index] === match[1]
      : (row.columnStart || 1) + index === number;
    return selected
      ? '<small>' +
          e(route.cell) +
          '</small><mark data-cited-cell tabindex="-1">' +
          html +
          '</mark>'
      : html;
  }
  function originalBlock(item, index) {
    const ownSource = item.sourceId || route.id,
      snapshotId = item.snapshotId || data.source.snapshotId;
    let body;
    if (item.asset && (/image/.test(item.type) || /^image\//.test(item.mime || '')))
      body = `<figure><img src="${e(assetUrl(item, ownSource, snapshotId))}" alt="${e(item.heading || item.name || '资料原图')}" loading="lazy"></figure>`;
    else if (item.cells)
      body = `<div class="reading-table"><table><tbody><tr>${item.cells.map((cell, i) => `<td>${item.columnLabels?.[i] ? `<small>${e(item.columnLabels[i])}</small>` : ''}<p>${citedCell(item, i, e(typeof cell === 'string' ? cell : JSON.stringify(cell)))}</p></td>`).join('')}</tr></tbody></table></div>`;
    else if (item.type === 'html5')
      body = `<p>${e(item.visibleText)}</p>${(item.literalData || []).map(literal => literalTable(literal.value)).join('')}${item.renderState === 'pending' ? note('原始内嵌文件已保存，动态内容尚未解析。请打开原平台核对。') : sub('内嵌内容按原始数据展示；原始 HTML 保存在附件中。')}`;
    else if (
      item.type === 'transcript' &&
      (item.speakerId != null || item.speaker != null || Number.isFinite(item.startMs))
    ) {
      const label = String(item.speakerId ?? item.speaker ?? ''),
        binding =
          data.source.speakerBindings?.find(row => row.segmentId === item.id) ||
          data.source.speakerBindings?.find(row => row.label === label && !row.segmentId);
      return `<section class="catalog-transcript ${route.blockId === item.id ? 'is-target' : ''}" data-block="${e(item.id)}" id="block-${index}" tabindex="-1"><button class="inline-action" type="button" data-action="seek" data-ms="${item.startMs || 0}" aria-label="播放 ${stamp(item.startMs)} 附近录音">${stamp(item.startMs)}</button><span class="catalog-speaker">${binding ? link(e(binding.personName), { view: 'person', id: binding.personId, back: location.hash.slice(1) }) : e(label || '未标注发言人')}</span><p>${e(item.text)}</p></section>`;
    } else {
      const heading = /^(h[1-9]|heading.*|title)$/.test(item.type || '');
      if (heading) {
        const match = /^h([1-9])|heading[_-]?([1-9])/i.exec(item.type || '');
        const level = match ? Math.min(6, Math.max(2, Number(match[1] || match[2]))) : 2;
        body = `<h${level} id="doc-heading-${index}" tabindex="-1">${e(item.text || item.heading || '')}</h${level}>`;
      } else {
        const rawText = item.text || item.heading || '';
        const parsedChat = data.source.kind === 'chat' ? parseFeishuMessageHtml(rawText) : null;
        body = parsedChat || `<p>${e(rawText)}</p>`;
      }
    }
    if (
      data.source.kind === 'chat' &&
      item.messageType === 'merge_forward' &&
      !item.deleted &&
      !item.revisionUncertain
    ) {
      const children = item.forwardedMessages || [];
      const childBody = child => {
        if (child.deleted) return '<p class="muted">消息已撤回</p>';
        const parsed = parseFeishuMessageHtml(child.content);
        if (parsed) return parsed;
        if (typeof child.content === 'string') return `<p>${e(child.content)}</p>`;
        return '<p class="muted">未取得正文</p>';
      };
      body =
        '<p>合并转发' +
        (typeof item.edited === 'boolean' ? ' · ' + (item.edited ? '已编辑' : '未编辑') : '') +
        '</p>' +
        (children.length
          ? '<details class="materials-diagnostics"><summary>查看 ' +
            children.length +
            ' 条转发内容</summary><ol>' +
            children.map(child => '<li>' + childBody(child) + '</li>').join('') +
            '</ol></details>'
          : body);
    }
    const sender =
      item.authorName ||
      item.sender?.name ||
      item.sender?.id ||
      item.sender?.sender_id?.open_id ||
      item.author?.name;
    const senderId =
      item.sender?.id || item.sender?.open_id || item.sender?.sender_id?.open_id || item.authorId;
    const who =
      data.source.kind === 'chat'
        ? (data.source.roster?.senders || []).find(p =>
            senderId ? [p.accountId, p.key].includes(senderId) : p.name && p.name === sender
          )
        : null;
    const meta = [sender, item.createdAt ? at(item.createdAt) : ''].filter(Boolean).join(' · ');
    const target = data.navigation?.target || route.blockId;
    if (
      integrated &&
      target &&
      target === (item.blockId || item.id) &&
      data.source.kind === 'chat' &&
      !item.deleted &&
      !item.revisionUncertain &&
      extractionRecords(data.source).some(
        record => record.sourceId === ownSource && record.snapshotId === snapshotId
      )
    )
      body += b(
        '提炼所在时段',
        'extract-message',
        'data-source="' + e(ownSource) + '" data-snapshot="' + e(snapshotId) + '"',
        'inline-action'
      );
    if (data.source.kind === 'chat' && who)
      return `<section class="materials-block" data-block="${e(item.id)}" tabindex="-1"><div class="record-byline">${recordFace(who, data.source)}${e(who.name || '姓名未获取')} ${item.createdAt ? e(at(item.createdAt)) : ''}</div>${body}</section>`;
    return `<section class="materials-block ${item.type === 'meeting-metadata' ? 'catalog-meeting-meta' : ''} ${route.blockId === item.id ? 'is-target' : ''}" data-block="${e(item.id)}" id="block-${index}" tabindex="-1">${meta ? sub(meta) : ''}${body}</section>`;
  }
  function originalBlocks(items) {
    let html = '';
    for (let index = 0; index < items.length; index++) {
      const first = items[index];
      if (data.source.kind === 'meeting' && first.type === 'transcript') {
        const group = [];
        while (index < items.length && items[index].type === 'transcript')
          group.push(items[index++]);
        for (const turns of splitSuggestedTurns(group, data.organization))
          html += meetingTurns(data.source, turns, data.navigation?.target || route.blockId, stamp);
        index--;
        continue;
      }
      if (!first.table || !first.cells) {
        html += originalBlock(first, index);
        continue;
      }
      const group = [];
      let end = index;
      while (end < items.length && items[end].table === first.table) group.push(items[end++]);
      const rows = group.filter(item => item.cells);
      const spans = [];
      html +=
        '<div class="reading-table"><table><tbody>' +
        rows
          .map((row, offset) => {
            const cells = row.cells
              .map((cell, column) => {
                const inherited = spans[column] > 0;
                if (inherited) spans[column]--;
                const detail = row.cellDetails?.[column];
                if (inherited && !cell) return '';
                if (detail?.rowSpan > 1) spans[column] = detail.rowSpan - 1;
                const content = group.filter(
                  item =>
                    !item.cells && item.tableRow === row.row && item.tableColumn === column + 1
                );
                return `<td ${detail?.rowSpan > 1 ? `rowspan="${detail.rowSpan}"` : ''} ${detail?.colSpan > 1 ? `colspan="${detail.colSpan}"` : ''}>${content.length ? content.map((item, i) => originalBlock(item, index + i)).join('') : citedCell(row, column, e(cell))}</td>`;
              })
              .join('');
            return `<tr id="block-${index + offset}" data-block="${e(row.id)}" class="${route.blockId === row.id ? 'is-target' : ''}" tabindex="-1">${cells}</tr>`;
          })
          .join('') +
        '</tbody></table></div>';
      index = end - 1;
    }
    return html;
  }
  function commentThread(item) {
    const replies = item.reply_list?.replies || item.replies || [];
    const replyNodes = replies.length
      ? replies.map(
          reply =>
            safeHtml`<div class="catalog-history">${raw(sub(name(reply.user || reply.author) + ' · ' + at(reply.create_time || reply.createdAt)))}<p>${reply.text || '此条回复没有可展示的文字'}</p></div>`
        )
      : raw(sub(text(item.content) || '没有文字回复'));
    return toHtml(
      safeHtml`<details class="materials-comment" open><summary>${item.is_solved ? '已解决的评论' : '评论'} · ${at(item.create_time || item.createdAt)}</summary>${item.quote ? safeHtml`<blockquote>${item.quote}</blockquote>` : ''}${item.relation?.content_deleted ? raw(sub('被评论的原文已在平台删除，评论记录保留。')) : ''}${replyNodes}</details>`
    );
  }
  function literalTable(value) {
    if (
      Array.isArray(value) &&
      value.length &&
      value.every(item => item && typeof item === 'object' && !Array.isArray(item))
    ) {
      const keys = [...new Set(value.flatMap(Object.keys))];
      return table(
        keys,
        toHtml(
          value.map(
            row =>
              safeHtml`<tr>${keys.map(key => {
                const value = row[key];
                return safeHtml`<td>${typeof value === 'string' ? value : JSON.stringify(value)}</td>`;
              })}</tr>`
          )
        ),
        'literal'
      );
    }
    if (value?.rows && Array.isArray(value.rows))
      return `<div class="reading-table"><table><tbody>${value.rows.map(row => '<tr>' + row.map(cell => `<td>${e(cell)}</td>`).join('') + '</tr>').join('')}</tbody></table></div>${value.dates ? sub('原始时间标尺：' + value.dates.join('、')) : ''}`;
    return `<pre class="diagnostic">${e(JSON.stringify(value, null, 2))}</pre>`;
  }
  function attachmentOrigin(item) {
    if (item.asset || !item.sourceLink || data.source?.kind !== 'document') return '';
    const anchor = item.containerBlockId || item.sourceBlockId;
    if (!/^[\w-]+$/.test(anchor || '')) return '';
    try {
      const url = new URL(data.source.url);
      url.search = '';
      url.hash = anchor;
      if (url.protocol !== 'https:' || url.href !== item.sourceLink) return '';
      const bytes = item.sourceSize ?? item.declaredSize;
      const size = Number.isSafeInteger(bytes) ? ' · ' + (bytes / 2 ** 20).toFixed(1) + ' MiB' : '';
      const description =
        item.representation === 'source_link' ? '仅保存飞书链接' : item.error || '原件待补';
      return (
        sub(description + size) +
        `<a href="${e(url.href)}" target="_blank" rel="noopener noreferrer">在飞书查看附件</a>`
      );
    } catch {
      return '';
    }
  }
  function attachments(items) {
    return items
      .map(
        item =>
          `<section class="materials-attachment" data-media="${e(item.id || '')}" tabindex="-1"><h2>${e(item.type === 'recording' ? '原始录制' : item.name || item.heading || '附件')}</h2>${item.asset ? (/^(audio|video)\//.test(item.mime || '') ? `<${item.mime.startsWith('video') ? 'video' : 'audio'} id="meeting-recording" controls preload="metadata" src="${e(assetUrl(item))}"></${item.mime.startsWith('video') ? 'video' : 'audio'}>${sub('录制来源：' + data.source.title)}` : /^image\//.test(item.mime || '') ? `<img src="${e(assetUrl(item))}" alt="${e(item.name || '原图')}" loading="lazy">` : `<a href="${e(assetUrl(item))}" download>${item.representation === 'platform_preview' ? '下载平台预览文件' : '下载原始附件'}</a>`) : attachmentOrigin(item) || note(item.error || '原始文件未取得')}${item.representation === 'platform_preview' ? sub('由平台预览接口取得，原始附件下载接口未开放；文件出处和校验值已保留。') : ''}</section>`
      )
      .join('');
  }
  function meetingTools() {
    return (
      panel(
        '',
        `<details id="recording-details"><summary>会议录制</summary>${attachments(data.media?.items?.filter(item => /^(audio|video)\//.test(item.mime || '')) || []) || sub('当前没有已保存的录音／录屏。')}${b('登记录音样本', 'sample')}</details>`
      ) + speakerPanel()
    );
  }
  async function meetingExtras(result) {
    const sourceId = result.source.id,
      snapshotId = result.source.snapshotId;
    const [media, review, organization] = await Promise.all([
      query('library/material', {
        id: sourceId,
        snapshotId,
        section: 'images',
        usage: 'all',
        limit: 200,
      }),
      pendingSpeech(sourceId, snapshotId),
      query('organization', { sourceId, snapshotId }).catch(error => ({
        items: [],
        jobs: [],
        canStart: false,
        error: error.message,
      })),
    ]);
    review.items = review.items.filter(
      row => row.sourceId === sourceId && row.snapshotId === snapshotId
    );
    Object.assign(result, { media, review, organization });
  }
  function completeMeeting(result, version) {
    const tools = app.querySelector('.catalog-meeting-tools');
    if (!tools || result.review) return;
    result.extrasPromise = meetingExtras(result)
      .then(() => {
        if (!active || generation !== version || data !== result || !tools.isConnected) return;
        tools.innerHTML = meetingTools();
        const transcript = app.querySelector('.catalog-meeting-text');
        if (
          transcript &&
          result.organization?.items?.[0]?.speakers?.length &&
          (route.section || 'body') === 'body'
        ) {
          const focused = document.activeElement?.closest('[data-block]')?.dataset.block;
          transcript.innerHTML = originalBlocks(result.items);
          if (focused)
            [...transcript.querySelectorAll('[data-block]')]
              .find(node => node.dataset.block === focused)
              ?.focus({ preventScroll: true });
        }
        mountSpeechReview();
        mountPersonAvatars(tools);
      })
      .catch(error => {
        if (active && generation === version && tools.isConnected)
          tools.innerHTML = note(error.message, true) + b('重新读取', 'reload');
      });
  }
  function speakerPanel() {
    const review = data.review?.items || [],
      binding = data.source.speakerBindings || [],
      engine = data.source.voiceEngine;
    const engineMessage = ['disabled', 'not_enabled'].includes(engine?.state)
      ? '跨会议自动识别尚未启用。'
      : engine?.message || '可先登记清晰的单人录音。跨会议自动识别的启用状态暂时未知。';
    return panel(
      '',
      `<details id="speakers" tabindex="-1" ${route.anchor === 'speakers' ? 'open' : ''}><summary>发言人 · ${review.length ? review.length + ' 个平台标签待核对' : '已保存的人员关联'}</summary>${review.length ? table(['平台标签', '待核对发言', '操作'], review.map(row => `<tr><td>${e(row.label)}</td><td>${row.remaining} 段</td><td>${b('关联人员', 'speaker', `data-label="${e(row.label)}"`)}</td></tr>`).join('')) : sub('目前没有需要核对发言人的记录。')}${binding.length ? table(['平台标签', '已核对人员', '核对依据'], binding.map(row => `<tr><td>${e(row.label)}</td><td>${link(e(row.personName), { view: 'person', id: row.personId, back: location.hash.slice(1) })}</td><td>${e(row.reason)}</td></tr>`).join('')) : ''}${sub(engineMessage)}<div class="catalog-actions">${engine?.ready ? b('重新识别本场会议', 'voice-process') : ''}</div></details>`
    );
  }
  function speechTools(result) {
    const nav = result.navigation;
    const chat = result.source.kind === 'chat' && result.source.aggregate;
    if (!nav || (!nav.turns && !chat)) return '';
    const queryText = route.speechQuery || '';
    const steps =
      queryText && nav.matches
        ? link('上一处', { ...route, hit: nav.hit - 1, blockId: '' }) +
          ' ' +
          link('下一处', { ...route, hit: nav.hit + 1, blockId: '' })
        : '';
    const prompt = chat ? '查找群消息' : '查找发言人或原文';
    return `<div class="record-speech-tools"><span>${chat ? result.source.messages + ' 条可见消息' : '已保存 ' + nav.turns + ' 段发言'}</span><form id="record-speech-search" role="search">${searchInput({ name: 'speechQuery', value: queryText, placeholder: prompt, label: prompt, maxLength: 300 })}<button type="submit" class="query-action">查找</button></form>${queryText ? metaSearch() : ''}${nav.anchors?.length > 1 ? `<label>跳至 <select name="speechJump" aria-label="跳至会议时间或议题"><option value="">选择位置</option>${nav.anchors.map(a => `<option value="${e(a.blockId)}">${e(stamp(a.ms) + (a.title ? '　' + a.title : ''))}</option>`).join('')}</select></label>` : ''}</div>`;
    function metaSearch() {
      return `<span role="status">${nav.matches ? nav.hit + 1 + ' / ' + nav.matches : '没有找到匹配发言'}</span>${steps}`;
    }
  }
  function usageSettings(s) {
    return panel(
      '',
      `<div class="catalog-setting-row"><strong>资料使用设置</strong><span>${(s.kind === 'meeting' ? meetingStates : states)[s.usage]} · ${s.decision.mode === 'inherit' ? '跟随采集策略' : '单条设置'}</span>${b('调整设置', 'decision')}</div>${s.decision.reason ? sub(s.decision.reason) : ''}`
    );
  }
  function projectReferences(result) {
    const refs = result.projectReferences || [];
    return refs.length
      ? panel(
          '相关项目',
          refs
            .map(p =>
              workbenchLink(
                e(p.name),
                '#' +
                  new URLSearchParams(
                    Object.entries({
                      module: 'projects',
                      view: 'projects',
                      id: p.id,
                      tab: p.tab,
                      entry: p.entry,
                    }).filter(([, value]) => value)
                  ),
                'materials-name'
              )
            )
            .join(' · ')
        )
      : '';
  }
  function updateHistory(result) {
    const s = result.source,
      config = result.config,
      attrs = `data-id="${e(s.id)}"`;
    const settings = b(
      s.kind === 'manual' ? '编辑出处' : '来源与采集设置',
      s.kind === 'manual' ? 'source-edit' : 'source-settings',
      attrs
    );
    const checkStates = {
      current: '内容未变化',
      outdated: '发现新版',
      not_fetched: '尚未获取原文',
      unknown: '已检查线上版本',
    };
    const updates = (config.updates || [])
      .map(row => {
        const check = row.kind === 'check';
        const label = check
          ? checkStates[row.syncState] || checkStates.unknown
          : resultLabel(row, phases);
        const detail =
          check && row.revision != null
            ? sub('在线修订号 ' + row.revision)
            : row.reason || row.error
              ? sub(row.reason || row.error.message || row.error)
              : '';
        const action = check
          ? ''
          : link(
              '查看运行',
              { view: 'collection', id: row.id, back: location.hash.slice(1) },
              'inline-action'
            );
        return `<tr><td class="catalog-time-cell"><time class="catalog-time-value">${e(at(row.at))}</time></td><td>${check ? '在线检查' : runTypes[row.runType] || '手工更新'}</td><td>${e(label)}${detail}</td><td class="catalog-actions-cell">${action || '—'}</td></tr>`;
      })
      .join('');
    const counts = new Map(
      (config.versions || []).map(version => [
        (version.sourceId || config.source.id) + '~' + version.snapshotId,
        version.referenceCount,
      ])
    );
    const versions = historyVersions(result.versions, counts, s.snapshotId, s.id)
      .map(
        version =>
          `<tr><td>${e(version.versionLabel || '—')}${result.entries?.length > 1 ? sub(result.entries.find(entry => entry.id === version.sourceId)?.url || version.sourceId) : ''}${version.reading ? sub('正在阅读') : ''}</td>
      <td class="catalog-time-cell"><time class="catalog-time-value">${e(at(version.capturedAt))}</time></td><td>${e(version.versionReason || '历史保存版本')}</td><td class="number">${version.referenceCount ?? '—'}</td>
      <td class="catalog-actions-cell">${link('阅读原文', { ...route, id: version.sourceId || s.id, snapshotId: version.snapshotId, usage: 'all', tab: 'content', blockId: '', section: 'body', offset: 0 }, 'inline-action')}</td></tr>`
      )
      .join('');
    const progress = config.confirmedProgress;
    const progressText = progress
      ? [
          progress.lastVerifiedVersionLabel,
          progress.progressSummary,
          '确认于 ' + at(progress.lastVerifiedAt),
        ]
          .filter(Boolean)
          .join(' · ')
      : '尚未记录已确认进度';
    const action =
      s.kind === 'manual'
        ? ''
        : b(
            updateLabel(config),
            'collect',
            attrs + (trackedUpdate?.pending && trackedUpdate.sourceId === s.id ? ' disabled' : ''),
            'secondary'
          );
    const windows =
      s.aggregate && result.coveredSpans
        ? result.coveredSpans
        : progress?.coveredSpans?.length
          ? progress.coveredSpans
          : (config.coverage || []).flatMap(row =>
              row.complete
                ? [{ from: row.from, to: row.to }]
                : row.actualComplete
                  ? [{ from: row.from, to: row.actualTo }]
                  : []
            );
    const saved =
      s.kind === 'chat'
        ? panel(
            '已覆盖时段',
            windows.length
              ? table(
                  ['消息时段'],
                  windows.map(range => `<tr><td>${e(span(range))}</td></tr>`).join('')
                )
              : sub('尚未确认覆盖时段')
          )
        : panel(
            '保存版本',
            versions
              ? table(
                  ['版本', '入库时间', '变化说明', { label: '引用数', cls: 'number' }, '操作'],
                  versions,
                  'sync-versions'
                )
              : sub('尚无原文')
          );
    const pendingWindows =
      s.kind === 'chat'
        ? [
            ...new Set([
              ...(config.gaps || []).map(span),
              ...(config.pendingItems || []).flatMap(({ detail = {} }) => {
                const range = detail.range || detail;
                return range.from ? [span(range)] : [];
              }),
            ]),
          ]
        : [];
    const entries = (result.entries || [])
      .map(entry => {
        const state = entry.state;
        if (!state || s.kind === 'manual') return '';
        const entryLabel = entry.title || kinds[s.kind] || '原始入口';
        const entryLink = entry.url ? safeExternalLink(entry.url, entryLabel) : e(entryLabel);
        return (
          '<div class="catalog-setting-row"><span>' +
          entryLink +
          sub(state.reason || (state.enabled ? '正在跟进' : '已停止采集')) +
          '</span>' +
          b(
            state.enabled ? '停用入口' : '启用入口',
            'entry-state',
            'data-id="' +
              e(entry.id) +
              '" data-version="' +
              e(state.version) +
              '" data-enable="' +
              String(!state.enabled) +
              '"',
            'inline-action'
          ) +
          '</div>'
        );
      })
      .join('');
    return (
      (entries ? panel('采集入口', entries) : '') +
      panel(
        '获取情况',
        `<p>${e(progressText)}</p>${sub(coverageText(config))}${s.kind !== 'manual' ? sub('自动更新 · ' + scheduleLabel(config.updatePlan)) : ''}${note(config.source.lastReadError, true)}${config.pendingCount ? `<h3>待补 ${config.pendingCount} 项</h3>${pendingList(config.pendingItems)}` : ''}`,
        action + settings
      ) +
      (s.snapshotId ? usageSettings(s) : '') +
      saved +
      (pendingWindows.length ? panel('待补时段', pendingWindows.map(sub).join('')) : '') +
      panel(
        '更新与检查记录',
        updates ? table(['时间', '运行类型', '结果', '操作'], updates) : sub('暂无更新或检查记录')
      )
    );
  }
  function recordReferencesView(result) {
    const relations = result.relations;
    if (!relations)
      return panel(
        '关联与引用',
        workbenchLink(
          '在工作台查看此版本的引用',
          '#' + new URLSearchParams({ ...route, module: 'materials', usage: 'all' }),
          'secondary-link'
        ) || sub('当前资料服务未连接本体工作台。')
      );
    const project = relations.projects || {},
      business = relations.items.reduce((n, o) => n + o.claims.length + o.sections, 0);
    const projectLink = p =>
      workbenchLink(
        e(p.name),
        '#' +
          new URLSearchParams(
            Object.entries({
              module: 'projects',
              view: 'projects',
              id: p.id,
              tab: p.tab,
              entry: p.entry,
            }).filter(([, v]) => v)
          ),
        'materials-name'
      );
    const original = ref =>
      link(
        e(ref.quote || '查看原文依据'),
        {
          view: 'material',
          id: ref.sourceId,
          snapshotId: ref.snapshotId,
          blockId: ref.blockId,
          imageId: ref.imageId || ref.assetId,
          quote: ref.quote,
          section: ref.imageId ? 'images' : ref.assetId ? 'attachments' : ref.section || 'body',
          usage: 'all',
          back: location.hash.slice(1),
        },
        'materials-name'
      );
    const knowledgeCitations = relations.items
      .flatMap(o =>
        o.claims.map(
          claim =>
            `<li>${e(claim.name || '业务知识')} ${(claim.evidence || []).map(original).join(' · ')}</li>`
        )
      )
      .join('');
    const overviewCitations = relations.items
      .flatMap(o =>
        (o.sectionDescriptions || []).map(section => {
          const title = o.name + ' · ' + section.title + ' · 第 ' + (section.index + 1) + ' 段';
          const guide = workbenchLink(
            e(title),
            '#' + new URLSearchParams({ module: 'ontology', view: 'guide', ontology: o.id }),
            'materials-name'
          );
          return (
            '<li>' +
            (guide || e(title)) +
            ' ' +
            section.evidence.map(original).join(' · ') +
            '</li>'
          );
        })
      )
      .join('');
    const citations =
      knowledgeCitations +
      overviewCitations +
      (project.citations || [])
        .map(
          ref =>
            `<li>${projectLink(ref)} ${link(e(ref.quote || '阅读采用的原文'), { view: 'material', id: ref.sourceId, snapshotId: ref.snapshotId, blockId: ref.blockId, quote: ref.quote, section: 'body', usage: 'all', back: location.hash.slice(1) }, 'materials-name')}</li>`
        )
        .join('');
    return (
      panel('关联本体', relationPanel(relations), b('管理关联', 'manage-record')) +
      panel(
        '业务引用',
        `<p>${business} 处知识及综述引用，${project.citations?.length || 0} 处项目引用。</p>${citations ? '<ul>' + citations + '</ul>' : ''}`
      ) +
      (project.following?.length
        ? panel('跟进此来源的项目', project.following.map(projectLink).join(' · '))
        : '')
    );
  }
  function materialView(result) {
    const s = result.source,
      tab = route.tab || 'content',
      back = route.back
        ? Object.fromEntries(new URLSearchParams(route.back))
        : { view: 'library', kind: s.kind };
    if (s.awaitingContent)
      return (
        `<header class="materials-heading record-reading-head"><div class="materials-reading-actions">${readingBack(back)}</div><div class="materials-title"><h1 id="page-title" tabindex="-1">${e(s.title)}</h1><div class="head-actions">${external(s)}</div></div>${sub(kinds[s.kind] + ' · 尚未获取原文')}</header>` +
        `<div class="materials-work">${updateHistory(result)}</div>`
      );
    const options = [
      ['content', s.kind === 'meeting' ? '会议发言' : '原文'],
      ['organization', '总结'],
      ['relations', '关联与引用'],
      ['history', '版本与更新'],
    ];
    const projectLink =
      integrated && s.usage === 'active' && s.snapshotId
        ? `<a class="secondary-link" href="#module=projects&amp;view=projects&amp;fromSource=${encodeURIComponent(s.id)}&amp;fromSnapshot=${encodeURIComponent(s.snapshotId || '')}${route.blockId ? '&amp;fromBlock=' + encodeURIComponent(route.blockId) : ''}">用于项目</a>`
        : '';
    const controls =
      integrated && (s.snapshotId || s.records?.length)
        ? (s.usage === 'pending' ? b('确认资料用途', 'decision') : '') +
          b(
            '提炼业务知识',
            'extract-record',
            extractionRecords(s).length
              ? ''
              : 'disabled title="这条记录暂无可提炼的原文或尚未允许使用"',
            'primary'
          )
        : '';
    const heading = `<header class="materials-heading record-reading-head"><div class="materials-reading-actions">${readingBack(back)}</div><div class="materials-title"><h1 id="page-title" tabindex="-1">${e(s.title)}</h1><div class="head-actions">${external(s)}${projectLink}${controls}</div></div>${sub(kinds[s.kind] + ' · ' + (s.kind === 'chat' && s.messageRange ? span(s.messageRange) : '保存于 ' + at(s.capturedAt)))}${recordPeople(s)}${tabs(options, tab, 'tab')}</header>`;
    let body = '';
    if (tab === 'organization' && supportsOrganization(s.kind))
      body = organizationView(result, { panel, link, at, stamp, back: location.hash.slice(1) });
    else if (tab === 'organization')
      body = panel(
        '摘要',
        `<p>${e(s.summaryPreview?.text || '暂无可读文字')}</p>${sub(s.summaryPreview?.origin || '')}`
      );
    else if (tab === 'relations') body = recordReferencesView(result);
    else if (tab === 'history') body = updateHistory(result);
    else {
      const section = route.section || 'body';
      const readingControls = `<nav class="overview-views reading-section-switch" aria-label="内容分区">${[
        ['body', '正文'],
        ['comments', '评论'],
        ['images', '原图'],
        ['attachments', '附件'],
      ]
        .map(([key, label]) => {
          const href = hash({ ...route, section: key, offset: 0, blockId: '' });
          return `<a href="${e(href)}"${section === key ? ' aria-current="page"' : ''}>${e(label)}</a>`;
        })
        .join('')}</nav>`;
      let original =
        section === 'body'
          ? originalBlocks(result.items)
          : ['images', 'attachments'].includes(section)
            ? attachments(result.items)
            : result.items.map(commentThread).join('');
      if (
        !original &&
        section === 'body' &&
        s.kind === 'meeting' &&
        s.summaryPreview?.origin === '平台总结'
      )
        original = '<h3>平台总结</h3><p>' + e(s.summaryPreview.text) + '</p>';
      if (result.gaps?.length)
        original = note(result.gaps.map(gap => span(gap) + ' 消息未获取').join('\n')) + original;
      if (result.unidentified?.length)
        original +=
          '<details class="materials-diagnostics"><summary>缺少消息编号的原记录（' +
          result.unidentified.length +
          '）</summary><ul>' +
          result.unidentified
            .map(
              ref =>
                '<li>' +
                link(e(ref.createdAt ? at(ref.createdAt) : '查看原记录'), {
                  ...route,
                  id: ref.sourceId,
                  snapshotId: ref.snapshotId,
                  blockId: ref.blockId,
                  recordKeys: undefined,
                  speechQuery: undefined,
                  hit: undefined,
                }) +
                '</li>'
            )
            .join('') +
          '</ul></details>';
      const dictionary =
        section === 'body'
          ? dictionaryDetails(
              result.items,
              route.blockId,
              s.aggregate ? null : s.coverage?.dictionary
            )
          : '';
      const latest = historicalVersion(s, result.versions);
      const historical = latest
        ? `<div class="sync-history-notice" role="status"><span>正在阅读历史版本 ${e(s.versionLabel || '')}</span>${link('切回最新版' + (latest.versionLabel ? ' ' + e(latest.versionLabel) : ''), { ...route, id: latest.sourceId || s.id, snapshotId: latest.snapshotId, blockId: '', anchor: '', imageId: '', quote: '', returnKey: route.returnKey, offset: 0, section: 'body', tab: 'content', usage: 'all' }, 'inline-action')}</div>`
        : '';
      const tocHeadings =
        section === 'body' && s.kind !== 'chat'
          ? (result.items || [])
              .map((item, index) => {
                if (!/^(h[1-9]|heading.*|title)$/.test(item.type || '')) return null;
                const headingText = String(item.text || item.heading || '').trim();
                if (!headingText) return null;
                const match = /^h([1-9])|heading[_-]?([1-9])/i.exec(item.type || '');
                const rawLevel = match ? Number(match[1] || match[2]) : 2;
                return { targetId: `doc-heading-${index}`, title: headingText, level: rawLevel };
              })
              .filter(Boolean)
          : [];
      const minHeadingLevel = tocHeadings.length ? Math.min(...tocHeadings.map(h => h.level)) : 2;
      const tocHtml = tocHeadings.length
        ? `<aside class="reader-toc" aria-labelledby="material-toc-title"><p id="material-toc-title">目录</p><nav class="reader-toc-menu" aria-label="文档目录">${tocHeadings
            .map(
              (h, i) =>
                `<button type="button" class="toc-entry" data-action="material-toc-jump" data-target="${e(h.targetId)}" data-depth="${Math.min(3, Math.max(0, h.level - minHeadingLevel))}"${i === 0 ? ' aria-current="location"' : ''}>${e(h.title)}</button>`
            )
            .join('')}</nav></aside>`
        : '';
      const articleClass =
        s.kind === 'meeting'
          ? 'catalog-meeting-text reading-document reading-article'
          : 'materials-document reading-document reading-article';
      const contentBody = `<div class="reader-content"><article class="${articleClass}">${original || empty(s.kind === 'meeting' && s.recording === 'acquired' ? '仅保存了录音，暂无文字稿' : s.kind === 'meeting' && s.meetingArtifacts && !s.meetingArtifacts.hasNote && !s.meetingArtifacts.hasRecording ? '该会议未开启录制与智能纪要' : '这个分区暂无已保存内容')}</article>${tocHtml}</div>`;
      body =
        historical +
        panel(
          '已保存原文',
          `${section === 'body' ? speechTools(result) : ''}${dictionary}${s.kind === 'meeting' && section === 'body' && s.noteMarkdown ? `<details class="catalog-note-summary" open><summary>飞书智能纪要（AI 参考总结，知识引用请以原始逐字稿为准）</summary><pre class="catalog-note-body">${e(s.noteMarkdown)}</pre></details>` : ''}${contentBody}${pagination(result)}`,
          readingControls
        );
    }
    if (s.kind === 'meeting' && tab === 'content')
      body +=
        '<div class="catalog-meeting-tools">' +
        (result.review ? meetingTools() : '<p role="status">正在读取录制和发言人信息…</p>') +
        '</div>';
    return heading + `<div class="materials-work record-reader-work">${body}</div>`;
  }
  function recordTitle(record) {
    return [
      record.versionLabel,
      record.range?.from && span(record.range),
      record.sourceTitle,
      at(record.capturedAt),
    ]
      .filter(Boolean)
      .join(' · ');
  }
  function manageRecord(index) {
    const records = data.relationRecords || [];
    if (index == null && data.source.kind !== 'chat' && data.source.snapshotId) {
      const selected = records.findIndex(
        record => record.sourceId === data.source.id && record.snapshotId === data.source.snapshotId
      );
      if (selected >= 0) index = selected;
    }
    if (index == null && (records.length > 1 || data.source.aggregate)) {
      const targets = data.relations.items
        .filter(o => o.linked)
        .map(o =>
          b(
            e(o.name),
            'select-relation-ontology',
            'data-ontology="' + e(o.id) + '"',
            'inline-action'
          )
        )
        .join(' ');
      const additions = records
        .map(
          (record, i) =>
            '<li>' +
            b(
              e(recordTitle(record)),
              'manage-saved-record',
              'data-index="' + i + '"',
              'inline-action'
            ) +
            '</li>'
        )
        .join('');
      dialog(
        '管理关联',
        (targets ? '<h3>选择要取消关联的本体</h3>' + targets : '') +
          '<h3>按保存记录添加关联</h3><ul>' +
          additions +
          '</ul>',
        { submit: '' }
      );
      return;
    }
    const record = records[index ?? 0];
    if (!record) return;
    const list = record.items,
      linked = list.filter(o => o.linked),
      available = list.filter(o => !o.linked);
    const current = linked
      .map(
        o =>
          `<div class="record-manage-row"><span>${e(o.name)}</span>${b('取消关联', 'unlink-record', `data-index="${index ?? 0}" data-ontology="${e(o.id)}"`, 'inline-action')}</div>`
      )
      .join('');
    const add = available
      .map(
        o =>
          `<label class="checkbox"><input type="checkbox" name="ontologyIds" value="${e(o.id)}">${e(o.name)}</label>`
      )
      .join('');
    dialog(
      '管理关联',
      `${current ? '<h3>已关联</h3>' + current : ''}${add ? '<fieldset class="record-add"><legend>添加到本体</legend>' + add + '</fieldset>' : ''}`,
      {
        submit: add ? '添加关联' : '完成',
        context: { action: 'record-links', generation: record.generation, record },
      }
    );
  }
  function selectRelationOntology(id) {
    const o = data.relations.items.find(o => o.id === id);
    if (!o) return;
    const rows = o.records
      .map(record => {
        const i = data.relationRecords.indexOf(record);
        const own = record.items.find(item => item.id === id);
        return (
          '<li>' +
          e(recordTitle(record)) +
          sub(own.runs.length + ' 轮提炼使用') +
          b(
            '核对取消影响',
            'unlink-record',
            'data-index="' + i + '" data-ontology="' + e(id) + '"',
            'inline-action'
          ) +
          '</li>'
        );
      })
      .join('');
    dialog('选择「' + o.name + '」下的保存记录', '<ul>' + rows + '</ul>', { submit: '' });
  }
  function confirmUnlink(id, index) {
    const record = data.relationRecords[index];
    const o = record?.items.find(o => o.id === id && o.linked);
    if (!o) return;
    const labels = {
      keep: '其他依据仍充分',
      review: '原表述停用，需核对剩余依据',
      withdraw: '失去唯一依据，知识失效',
    };
    const claims = o.claims.map(c => `<li>${e(c.name)}　${labels[c.outcome]}</li>`).join('');
    const rounds = o.runs
      .filter(run => !run.revoked)
      .map(
        run =>
          '<li>' +
          e(at(run.createdAt)) +
          ' · ' +
          e(run.instruction || '提炼任务') +
          sub(
            o.claims
              .filter(c => run.claimIds?.includes(c.id))
              .map(c => c.name)
              .join('、') || '这一轮没有可单独确认的知识产出'
          ) +
          '</li>'
      )
      .join('');
    const sections = (o.sectionDescriptions || [])
      .map(section => '<li>' + e(section.title) + ' · 第 ' + (section.index + 1) + ' 段</li>')
      .join('');
    dialog(
      '取消在「' + o.name + '」的关联',
      `<p>${e(recordTitle(record))}</p>${rounds ? '<h3>一并取消这条依据的提炼轮次</h3><ul>' + rounds + '</ul>' : ''}${claims ? '<h3>受影响的知识</h3><ul>' + claims + '</ul>' : '<p>当前没有知识引用这条记录。</p>'}${sections ? '<h3>需重新核对的综述</h3><ul>' + sections + '</ul>' : ''}${o.runs.some(r => ['queued', 'reading', 'running', 'waiting', 'interrupted'].includes(r.status)) ? '<p>仍使用这条记录的未完成任务将停止。</p>' : ''}`,
      {
        submit: o.claims.length || o.sections ? '取消关联并停用这份依据' : '确认取消关联',
        context: {
          action: 'record-unlink',
          id,
          stamp: o.stamp,
          generation: record.generation,
          record,
        },
      }
    );
  }
  function peopleView(result) {
    const rows = result.items
      .map(
        person =>
          `<tr><td><div class="catalog-person-identity">${personAvatar(person)}<div>${link(e(person.name), { view: 'person', id: person.id, back: location.hash.slice(1) }, 'materials-name')}${sub(person.body)}</div></div></td><td>${e(person.aliases.join('、') || '—')}</td><td>${person.accounts.length ? person.accounts.map(account => sub(account.displayName || '已绑定飞书账号')).join('') : '未绑定'}</td><td>${person.identityStatus === 'confirmed' ? '身份已核实' : '身份未核实'}</td><td>${person.sampleCount} 份有效录音${person.sampleCount ? sub('可在详情回听') : ''}</td><td class="catalog-actions-cell">${b('编辑', 'person-edit', `data-id="${person.id}"`, 'inline-action')}</td></tr>`
      )
      .join('');
    return (
      pageHead('人员目录') +
      filters({
        placeholder: '搜索姓名、别名、飞书账号',
        actions: catalogActions(b(`${icon('plus')}新建人员`, 'person-new', '', 'primary')),
      }) +
      `<div class="materials-work">${panel('', table(['名称', '别名', '飞书身份', '身份核实', '声纹与录音', '操作'], rows || `<tr><td colspan="6">${route.q?.trim() ? empty('没有找到匹配的人员。试试姓名、别名或飞书账号。') : empty('目录里还没有人员', '可点击「新建人员」添加，也可在核对会议发言人时创建。')}</td></tr>`, 'people') + pagination(result))}</div>`
    );
  }
  function sampleRows(items) {
    return items
      .map(
        sample =>
          `<tr><td>${sample.personName ? link(e(sample.personName), { view: 'person', id: sample.personId, back: location.hash.slice(1) }) : e(data.person?.name)}</td><td>${link(e(sample.sourceTitle || '查看来源会议'), { view: 'material', id: sample.sourceId, snapshotId: sample.snapshotId, blockId: sample.blockId, usage: 'all', back: location.hash.slice(1) })}${sub(`${stamp(sample.startMs)} — ${stamp(sample.endMs)} · ${sample.label || '未标注平台标签'}`)}</td><td>${sample.needsReview ? '归属待复核' : sample.status === 'active' ? '有效样本' : '已停用'}${sub('确认于 ' + at(sample.confirmedAt))}</td><td class="catalog-actions-cell"><div class="catalog-actions">${b('回听', 'play-sample', `data-id="${sample.id}"`, 'inline-action')}${b(sample.status === 'active' ? '停用' : '恢复', 'sample-state', `data-id="${sample.id}"`, 'inline-action')}${b('更正归属', 'sample-correct', `data-id="${sample.id}"`, 'inline-action')}</div></td></tr>`
      )
      .join('');
  }
  function speechTime(value) {
    return value ? `<time datetime="${e(value)}">${e(at(value))}</time>` : '—';
  }

  function speechPagination(result, unit) {
    const change = (label, offset) =>
      offset == null ? `<span>${label}</span>` : link(label, { ...route, offset });
    return `<footer class="materials-pagination"><span>共 ${result.total} ${unit}</span>${result.total > 20 ? `<nav aria-label="结果分页">${change('上一页', result.offset ? Math.max(0, result.offset - 20) : null)} <span>${result.offset + 1}–${result.offset + result.items.length}</span> ${change('下一页', result.nextOffset)}</nav>` : ''}</footer>`;
  }

  function speechRoom(rooms) {
    const names = rooms.map(r => r.name).join('、'),
      short = [...new Set(rooms.map(r => r.short))];
    const avatar =
      '<span class="person-avatar speech-room-avatar" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M4 3.5h16v10H4zM12 13.5v3m-4 0h8M3 18h18m-16 0v3m14-3v3"/></svg></span>';
    return `<span class="catalog-person-identity" title="${e(names)}">${avatar}<span class="speech-room-label">${e(short.join('、'))}</span></span>`;
  }

  function speechWorkspace(result) {
    const review = route.view === 'review',
      key = review ? 'catalog:review-meetings' : 'catalog:recording-people';
    const scopes = [
      ['confirmed', '已登记样本'],
      ['candidate', '样本候选'],
    ];
    const scope = route.scope === 'candidate' ? 'candidate' : 'confirmed';
    const nav = [
      ['voices', '录音样本'],
      ['review', '待核对发言'],
    ]
      .map(([view, label]) =>
        link(
          label,
          view === route.view ? route : memory('last:' + view) || { view },
          `tab${view === route.view ? ' active' : ''}`
        )
      )
      .join('');
    const head = pageHead(
      '发言与录音',
      `<nav class="materials-tabs" aria-label="发言与录音">${nav}</nav>`
    );
    const tools = listActions({ tools: utilityButton('刷新列表', 'reload') + columnMenu(key) });
    const search = filters({
      placeholder: review ? '会议名称或会议室' : '人员、会议或平台标签',
      extra: review ? '' : choices('范围', 'scope', scope, scopes),
      actions: tools,
    });
    const columns = review
      ? [
          { label: '会议名称', field: 'meeting' },
          { label: '开会时间', field: 'date' },
          { label: '会议室', field: 'room' },
          { label: '待核对发言（段）', field: 'pending', numeric: true },
          { label: '操作', field: 'action' },
        ]
      : [
          { label: '人员', field: 'person' },
          { label: '最近来源会议', field: 'meeting' },
          { label: '录音段数', field: 'count', numeric: true },
          { label: '来源会议数', field: 'count', numeric: true },
          { label: '操作', field: 'action' },
        ];
    const rowAction = (target, label, subject) =>
      `<a class="inline-action" href="${e(hash(target))}" data-row-action aria-label="${e(label + '，' + subject)}">${label}</a>`;
    const back = location.hash.slice(1);
    const rows = result.items.map(row => {
      if (review) {
        const meetingTarget = {
          view: 'material',
          id: row.sourceId,
          snapshotId: row.snapshotId,
          usage: 'all',
          back,
        };
        const reviewTarget = {
          ...meetingTarget,
          reviewSpeech: 1,
          blockId: row.firstBlockId,
        };
        const rooms = row.rooms.length ? speechRoom(row.rooms) : '—';
        return [
          link(e(row.title), meetingTarget, 'materials-name'),
          speechTime(row.meetingTime),
          rooms,
          row.remaining,
          rowAction(reviewTarget, '去核对', row.title),
        ];
      }
      const person = row.person,
        profileTarget = { view: 'person', id: person.id, back },
        voiceTarget = { view: 'person', id: person.id, tab: 'voice', scope, q: route.q, back };
      const account = person.accounts
        .map(a => a.displayName)
        .filter(Boolean)
        .join('、');
      const identity = `<div class="catalog-person-identity">${personAvatar(person)}<div>${link(e(person.name), profileTarget, 'materials-name')}${account ? sub(account) : ''}</div></div>`;
      const count =
        String(row.count) + (row.needsReview ? sub(row.needsReview + ' 段归属待复核') : '');
      return [
        identity,
        e(row.latest.title) +
          `<p class="materials-row-meta">${speechTime(row.latest.meetingTime)}</p>`,
        count,
        row.sourceCount,
        rowAction(voiceTarget, scope === 'candidate' ? '查看候选' : '查看样本', person.name),
      ];
    });
    const emptyTitle = route.q
      ? '没有找到匹配的' + (review ? '会议' : '录音')
      : review
        ? '暂无需要核对发言的会议'
        : scope === 'confirmed'
          ? '暂无已登记的录音样本'
          : '暂无样本候选';
    const emptyHtml = empty(
      emptyTitle,
      route.q
        ? '试试其他关键词。'
        : review
          ? ''
          : scope === 'confirmed'
            ? '可切换到「样本候选」查看清晰的单人录音。'
            : '归属明确、通过音质检查的片段会出现在这里。'
    );
    const list = catalogListTable({
      columns,
      rows,
      key,
      label: review ? '待核对发言' : '按人员汇总的录音样本',
      emptyHtml,
      layout: 'speech',
    });
    return (
      head +
      search +
      `<div class="materials-work">${panel('', list + speechPagination(result, review ? '场会议' : '位人员'))}</div>`
    );
  }

  function personalRecordings(result) {
    const scope = route.scope === 'candidate' ? 'candidate' : 'confirmed',
      list = result.recordings;
    const search = filters({
      placeholder: '人员、会议或平台标签',
      extra: choices('范围', 'scope', scope, [
        ['confirmed', '已登记样本'],
        ['candidate', '样本候选'],
      ]),
    });
    let rows;
    if (scope === 'confirmed') rows = sampleRows(list.items);
    else
      rows = list.items
        .map(s => {
          const target = {
            view: 'material',
            id: s.sourceId,
            snapshotId: s.snapshotId,
            blockId: s.blockId,
            usage: 'all',
            back: location.hash.slice(1),
          };
          return `<tr><td>${link(e(s.sourceTitle), target, 'materials-name')}${sub(stamp(s.startMs) + ' – ' + stamp(s.endMs))}</td><td>${e(s.text)}</td><td>样本候选</td><td class="catalog-actions-cell">${b('回听', 'play-sample', `data-id="${e(s.id)}"`, 'inline-action')}</td></tr>`;
        })
        .join('');
    const headers =
      scope === 'candidate'
        ? ['来源会议', '发言原文', '状态', '操作']
        : ['人员', '录音来源及片段', '状态', '操作'];
    return (
      search +
      panel(
        '',
        (rows
          ? table(headers, rows, 'voices')
          : empty(
              route.q
                ? '没有找到匹配的录音'
                : scope === 'candidate'
                  ? '暂无样本候选'
                  : '暂无已登记的录音样本'
            )) + speechPagination(list, '段')
      )
    );
  }

  async function pendingSpeech(sourceId, snapshotId) {
    const params = { sourceId, snapshotId, group: 'pending', limit: 100 };
    const result = await query('people/review', params);
    let offset = result.nextOffset;
    while (offset != null) {
      const page = await query('people/review', { ...params, offset });
      result.items.push(...page.items);
      offset = page.nextOffset;
    }
    return result;
  }

  function pendingPositions(result) {
    return result.items
      .flatMap(row => row.blocks.map(block => ({ row, block })))
      .sort((a, b) => (a.block.startMs ?? Infinity) - (b.block.startMs ?? Infinity));
  }

  function mountSpeechReview() {
    if (route.view !== 'material' || data?.source?.kind !== 'meeting' || !data.review) return;
    const positions = pendingPositions(data.review),
      pending = new Map(positions.map(p => [p.block.id, p.row]));
    const blocks = new Map((data.items || []).map(b => [b.id, b])),
      labels = new Map((data.review.labels || []).map(row => [row.label, row]));
    for (const fragment of app.querySelectorAll('[data-block]')) {
      const id = fragment.dataset.block,
        block = blocks.get(id),
        turn = fragment.closest('.catalog-transcript');
      if (!turn || !block) continue;
      const raw = String(
        block.speakerId ?? block.speaker_id ?? block.speaker?.id ?? block.speaker ?? ''
      );
      const facts = labels.get(raw),
        byline = turn.querySelector('.record-byline,.catalog-speaker');
      if (!facts || !byline) continue;
      const active = route.reviewSpeech === '1' && id === route.blockId && pending.has(id);
      if (!byline.dataset.speechLabel) {
        byline.dataset.speechLabel = 'true';
        if (pending.has(id)) {
          byline.title = raw;
          const suggestion = suggestionFor(data.organization, block);
          if (suggestion) {
            byline.innerHTML = suggestedName(suggestion);
            mountPersonAvatars(byline);
            byline.title = [facts.display, facts.room, suggestion.reason]
              .filter(Boolean)
              .join(' · ');
          } else if (facts.room) {
            byline.classList.add('transcript-room-byline');
            const speaker =
              facts.display !== facts.room
                ? `<span class="transcript-room-person">${e(facts.display)}</span>`
                : '';
            byline.innerHTML = speaker + speechRoom([{ name: raw, short: facts.room }]);
          } else byline.textContent = facts.display;
        }
        if (route.reviewSpeech !== '1') {
          const button = document.createElement('button');
          button.type = 'button';
          button.className = 'inline-action speech-correction';
          button.dataset.action = 'speaker';
          button.dataset.label = raw;
          button.dataset.segment =
            turn.querySelector('.is-target[data-block]')?.dataset.block || id;
          const name =
            byline.querySelector(
              ':scope > .transcript-room-person, :scope > .record-face + span, :scope > .catalog-person-identity'
            ) ||
            (byline.childNodes.length === 1 && byline.firstChild.nodeType === Node.TEXT_NODE
              ? byline.firstChild
              : null);
          const label =
            '更正' + (name?.textContent || byline.textContent || facts.display) + '的发言归属';
          button.setAttribute('aria-label', label);
          button.setAttribute('aria-haspopup', 'dialog');
          button.title = label;
          button.innerHTML =
            '<svg class="speech-edit-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m15 5 4 4M4 20l4-1L20 7a2.8 2.8 0 0 0-4-4L4 15z"/></svg>';
          if (name) {
            name.replaceWith(button);
            button.prepend(name);
          } else byline.append(button);
        }
      }
      if (!active) continue;
      const actions = document.createElement('div');
      actions.className = 'catalog-actions speech-review-actions';
      actions.innerHTML = `<span>本场剩余 ${data.review.remaining} 段</span>${b('关联人员', 'speaker', `data-label="${e(raw)}" data-segment="${e(id)}"`)}${positions.length > 1 ? b('跳过', 'speech-skip', '', 'inline-action') : ''}`;
      turn.after(actions);
    }
  }

  function personOrganizations(records = []) {
    if (!records.length) return '';
    const today = localDate(new Date().toISOString()).slice(0, 10);
    const labels = { primary: '主部门', main: '本岗', secondary: '兼任', acting: '代理' };
    const ended = records.filter(v => v.type === 'company' && v.to && v.to < today);
    const current = records.filter(
      v =>
        v.type !== 'company' ||
        ((!(v.from || v.confirmedOn) || (v.from || v.confirmedOn) <= today) &&
          (!v.to || v.to >= today))
    );
    const upcoming = records.filter(v => v.type === 'company' && (v.from || v.confirmedOn) > today);
    function rows(items) {
      return items
        .map(v => {
          const organization = [
            v.bookName,
            v.organizationName === v.bookName ? '' : v.organizationName,
          ]
            .filter(Boolean)
            .join(' / ');
          const label =
            v.kind === 'membership'
              ? labels[v.designation] || '成员归属'
              : [v.name, labels[v.designation]].filter(Boolean).join(' · ');
          const time =
            v.confirmedOn && !v.from
              ? v.confirmedOn + ' 已确认 · 起始日未知' + (v.to ? '，至 ' + v.to : '')
              : v.from || v.to
                ? (v.from || '起始未登记') + ' 至 ' + (v.to || '长期')
                : '';
          return (
            '<p>' +
            link(e(organization + ' · ' + label), {
              view: 'orgbooks',
              bookId: v.bookId,
              id: v.id,
            }) +
            (time ? '　' + e(time) : '') +
            '</p>'
          );
        })
        .join('');
    }
    return panel(
      '组织与项目分工',
      (rows(current) || '<p class="muted">暂无当前组织或项目分工记录。</p>') +
        (ended.length
          ? '<details class="section"><summary>历史组织与任职</summary>' +
            rows(ended) +
            '</details>'
          : '') +
        (upcoming.length
          ? '<details class="section"><summary>尚未生效的归属与任职</summary>' +
            rows(upcoming) +
            '</details>'
          : '')
    );
  }

  function personView(result) {
    const p = result.person,
      tab = route.tab || 'basic';
    let body;
    if (tab === 'voice')
      body =
        (result.engine?.ready === false
          ? sub('自动识别尚未启用。已登记的录音仍可回听，也可以查看来源和确认依据。')
          : '') + personalRecordings(result);
    else if (tab === 'references')
      body =
        panel(
          '原文出现记录',
          result.appearances?.length
            ? table(
                ['来源', '原文中的姓名', '说明'],
                result.appearances
                  .map(
                    item =>
                      `<tr><td>${link(e(item.title), { view: 'material', id: item.sourceId, snapshotId: item.snapshotId, usage: 'all', back: location.hash.slice(1) })}</td><td>${e(item.aliases.join('、'))}</td><td>这处原文记录匹配此人的账号。</td></tr>`
                  )
                  .join('')
              )
            : empty('暂无带账号范围的原文出现记录')
        ) +
        panel(
          '会议发言关联',
          result.references.length
            ? table(
                ['来源会议', '平台标签', '关联方式', '核对依据'],
                result.references
                  .map(
                    ref =>
                      `<tr><td>${link('阅读对应发言', { view: 'material', id: ref.sourceId, snapshotId: ref.snapshotId, blockId: ref.segmentId, usage: 'all', back: location.hash.slice(1) })}</td><td>${e(ref.label)}</td><td>${ref.method === 'human' ? '人工确认' : '声纹自动识别'}</td><td>${e(ref.reason)}</td></tr>`
                  )
                  .join('')
              )
            : empty('暂无资料引用')
        );
    else {
      const accountDisplay = p.accounts.length
        ? p.accounts
            .map(
              account =>
                `<p>${e(account.displayName || '已绑定飞书账号')}${account.tenant ? `（${e(account.tenant)}）` : ''}</p>`
            )
            .join('')
        : '未绑定';
      const accountDiagnostics = p.accounts.length
        ? `<dl class="catalog-facts">${p.accounts
            .map(
              account =>
                `<dt>${e(account.displayName || '飞书账号')}</dt><dd><code>${e(account.openId || '—')}</code>${sub([account.tenant, account.scope].filter(Boolean).join(' · '))}</dd>`
            )
            .join('')}</dl>`
        : '<p class="materials-row-meta">尚未绑定外部平台账号。</p>';
      body =
        panel(
          '基本信息',
          `<dl class="catalog-facts"><dt>名称</dt><dd>${e(p.name)}</dd><dt>别名</dt><dd>${e(p.aliases.join('、') || '—')}</dd><dt>对象说明</dt><dd>${e(p.body || '未填写')}</dd><dt>飞书身份</dt><dd>${accountDisplay}</dd><dt>身份核实</dt><dd>${p.identityStatus === 'confirmed' ? '身份已核实' : '身份未核实'}${p.identityVerification ? sub(p.identityVerification.reason) : ''}</dd><dt>对象来源</dt><dd>${p.createdBy === 'agent' ? '从原文出现记录建立，核实状态单独维护' : '共享人员目录'}${sub('创建于 ' + at(p.createdAt))}</dd></dl><details class="materials-diagnostics"><summary>账号与诊断</summary>${accountDiagnostics}<h3>修改历史</h3>${result.history.map(event => `<div class="catalog-history"><p>${e({ create: '创建人员', update: '修改人员资料', verify: '核实人员身份', merge: '合并人员身份', bindSpeaker: '关联会议发言', registerSample: '登记录音样本', sampleState: '调整样本状态', correctSample: '更正录音归属' }[event.action] || event.action)} · ${at(event.at)}</p>${sub(event.reason || '')}</div>`).join('')}</details>`,
          b('核实人员身份', 'person-verify') +
            b('合并重复身份', 'person-merge') +
            b('编辑', 'person-edit', `data-id="${p.id}"`)
        ) +
        personOrganizations(result.organizationDuties) +
        projectReferences(result);
    }
    const backBar = `<div class="materials-reading-actions">${readingBack(route.back ? Object.fromEntries(new URLSearchParams(route.back)) : { view: 'people' }, new URLSearchParams(route.back).get('view') === 'voices' ? '返回录音样本' : '返回人员目录')}${(result.ontologyReferences || []).length ? `<div class="head-actions">${result.ontologyReferences.map(item => workbenchLink('查看' + e(item.name) + '中的知识与协作', '#' + new URLSearchParams({ ontology: item.id, view: 'library', subview: 'explore', kind: 'person', id: item.personId, filter: p.name }))).join('')}</div>` : ''}</div>`;
    return (
      pageHead(
        p.name,
        tabs(
          [
            ['basic', '基本信息'],
            ['voice', '声纹与录音'],
            ['references', '资料引用'],
          ],
          tab,
          'tab'
        ),
        '',
        personAvatar(p, { large: true }),
        backBar
      ) + `<div class="materials-work">${body}</div>`
    );
  }

  function deferQuietRefresh(quiet) {
    if (
      !quiet ||
      !(
        document.querySelector('dialog[open]') ||
        app.querySelector('[data-column-menu][open],[data-action-menu][open]') ||
        document.activeElement?.matches('input,textarea,select')
      )
    )
      return false;
    clearTimeout(poll);
    poll = setTimeout(() => load({ quiet: true }), 5000);
    return true;
  }
  async function load({ quiet = false } = {}) {
    if (!active || deferQuietRefresh(quiet)) return;
    const focused = quiet ? document.activeElement : null,
      focusKey = focused
        ? {
            href: focused.getAttribute('href'),
            action: focused.dataset.action,
            id: focused.dataset.id,
          }
        : null;
    clearTimeout(poll);
    const version = ++generation;
    const next = readRoute();
    keepLibrarySelection(selectedRecords, route, next);
    route = next;
    const requested = route;
    loadedHash = location.hash;
    closeOrg?.();
    closeOrg = null;
    if (requested.view === 'orgbooks') {
      shell.update({ module: 'people', section: 'orgbooks' }, '人员管理<span>/</span>组织与分工');
      try {
        const { organizationWorkspace } = await import('../people/org-workspace.mjs');
        const live = () => active && generation === version;
        if (live()) {
          const cleanup = await organizationWorkspace({
            app,
            api,
            route: requested,
            live,
            reload: () => load(),
            integrated,
          });
          if (live()) closeOrg = cleanup;
          else cleanup?.();
        }
        if (live()) onRoute();
      } catch (error) {
        if (active && version === generation)
          app.innerHTML =
            '<div class="materials-work"><p role="alert">' +
            e(error.message) +
            '</p>' +
            b('重新读取', 'reload') +
            '</div>';
      }
      return;
    }
    const cacheKey = swrKeyFor(requested);
    const views = {
      library: libraryView,
      collections: collectionsView,
      collection: collectionView,
      material: materialView,
      people: peopleView,
      person: personView,
      voices: speechWorkspace,
      review: speechWorkspace,
    };
    let servedFromCache = false;
    if (!quiet && cacheKey) {
      const cached = await readViewCache(cacheKey);
      if (!active || version !== generation) return;
      if (cached?.data && views[requested.view]) {
        servedFromCache = true;
        data = cached.data;
        route = requested;
        renderPage(views[route.view](data));
        if (route.view === 'collections' && route.tab === 'policies')
          updateFollowUpFields(
            app.querySelector('#sync-settings-form'),
            data.orchestration?.agents
          );
      }
    }
    if (!quiet && !servedFromCache)
      renderPage(
        pageHead(
          {
            library: '资料库',
            collections: '采集管理',
            collection: '采集记录',
            people: '人员目录',
            person: '人员档案',
            material: '资料详情',
            voices: '发言与录音',
            review: '发言与录音',
          }[requested.view] || '资料中心'
        ) + '<div class="materials-work"><p role="status">正在读取本地资料…</p></div>'
      );
    try {
      let result;
      if (requested.view === 'library')
        result = await query('library', {
          records: 'workspace',
          kind: requested.kind,
          usage: 'all',
          tag: requested.tag || 'all',
          q: requested.q || '',
          offset: requested.offset,
          limit: 50,
        });
      else if (requested.view === 'collections') {
        if (requested.tab === 'policies') {
          const [policies, syncSettings, orchestration] = await Promise.all([
            api('policies'),
            api('sync-settings'),
            orchestrationContext(),
          ]);
          result = { ...policies, syncSettings, orchestration };
        } else {
          const [tasks, orchestration] = await Promise.all([
            query('collection-tasks', {
              offset: requested.offset,
              limit: 20,
              runType: requested.runType || 'all',
              attention: requested.attention,
            }),
            orchestrationContext(),
          ]);
          result = { ...tasks, orchestration };
        }
      } else if (requested.view === 'collection') {
        const [task, orchestration] = await Promise.all([
          query('collection-task', { id: requested.id }),
          orchestrationContext(),
        ]);
        result = { ...task, orchestration };
      } else if (requested.view === 'people')
        result = await query('people', {
          q: requested.q || '',
          offset: requested.offset,
          limit: 50,
        });
      else if (requested.view === 'person') {
        const personId = requested.id;
        const [personData, orgData, recordingsData, projectData, usageData] = await Promise.all([
          query('person', { id: personId }),
          query('org/directory', { personId }).catch(() => ({ items: [] })),
          requested.tab === 'voice'
            ? query('voice-samples', {
                group: 'clips',
                personId,
                scope: requested.scope,
                q: requested.q || '',
                offset: requested.offset,
                limit: 20,
              })
            : Promise.resolve(null),
          integrated
            ? fetch(
                '/api/projects/references?' + new URLSearchParams({ kind: 'person', id: personId })
              )
                .then(response => (response.ok ? response.json() : null))
                .catch(() => null)
            : Promise.resolve(null),
          workbenchUrl !== null
            ? fetch(workbenchUrl + '/api/people/usage?' + new URLSearchParams({ id: personId }))
                .then(response => (response.ok ? response.json() : null))
                .catch(() => null)
            : Promise.resolve(null),
        ]);
        result = personData;
        if (result.person?.id && result.person.id !== personId) {
          const canonicalId = result.person.id;
          const [orgCanonical, recCanonical, projCanonical, usageCanonical] = await Promise.all([
            query('org/directory', { personId: canonicalId }).catch(() => ({ items: [] })),
            requested.tab === 'voice'
              ? query('voice-samples', {
                  group: 'clips',
                  personId: canonicalId,
                  scope: requested.scope,
                  q: requested.q || '',
                  offset: requested.offset,
                  limit: 20,
                })
              : Promise.resolve(null),
            integrated
              ? fetch(
                  '/api/projects/references?' +
                    new URLSearchParams({ kind: 'person', id: canonicalId })
                )
                  .then(response => (response.ok ? response.json() : null))
                  .catch(() => null)
              : Promise.resolve(null),
            workbenchUrl !== null
              ? fetch(
                  workbenchUrl + '/api/people/usage?' + new URLSearchParams({ id: canonicalId })
                )
                  .then(response => (response.ok ? response.json() : null))
                  .catch(() => null)
              : Promise.resolve(null),
          ]);
          result.organizationDuties = orgCanonical?.items || [];
          if (recCanonical) result.recordings = recCanonical;
          if (projCanonical?.items) result.projectReferences = projCanonical.items;
          if (usageCanonical?.items) result.ontologyReferences = usageCanonical.items;
        } else {
          result.organizationDuties = orgData?.items || [];
          if (recordingsData) result.recordings = recordingsData;
          if (projectData?.items) result.projectReferences = projectData.items;
          if (usageData?.items) result.ontologyReferences = usageData.items;
        }
      } else if (requested.view === 'voices')
        result = await query('voice-samples', {
          group: 'person',
          scope: requested.scope,
          q: requested.q || '',
          offset: requested.offset,
          limit: 20,
        });
      else if (requested.view === 'review')
        result = await query('people/review', {
          group: 'meeting',
          q: requested.q || '',
          offset: requested.offset,
          limit: 20,
        });
      else if (requested.view === 'material') {
        const detailParams = {
          id: requested.id,
          snapshotId: requested.snapshotId,
          usage: requested.usage,
          section: requested.section || 'body',
          blockId: requested.blockId,
          speechQuery: requested.speechQuery,
          recordKeys: requested.recordKeys,
          from: requested.from,
          to: requested.to,
          history: requested.tab === 'history' ? '1' : undefined,
          hit: requested.hit,
          offset: requested.offset,
          limit: 100,
        };
        result = requested.recordKeys
          ? await api('library/material', detailParams)
          : await query('library/material', detailParams);
        const sourceId = result.source.id,
          snapshotId = result.source.snapshotId;
        if (requested.tab === 'history' || result.source.awaitingContent)
          result.config = await query('source-config', { id: sourceId, history: '1' });
        if (requested.tab === 'relations' && integrated && !result.source.awaitingContent) {
          const [info, projectData] = await Promise.all([
            query('record-relations', { sourceId, group: '1' }),
            fetch(
              '/api/projects/references?' + new URLSearchParams({ kind: 'source', id: sourceId })
            )
              .then(response => (response.ok ? response.json() : null))
              .catch(() => null),
          ]);
          result.relationRecords = info.records;
          result.relations = combinedRelations(info.records);
          if (projectData?.items) result.projectReferences = projectData.items;
        }
        if (requested.tab === 'organization' && supportsOrganization(result.source.kind))
          result.organization = await query('organization', {
            sourceId,
            snapshotId,
            materialId: result.source.aggregate ? result.materialId : undefined,
          }).catch(error => ({ items: [], jobs: [], canStart: false, error: error.message }));
        if (result.source.kind === 'meeting' && requested.reviewSpeech === '1')
          await meetingExtras(result);
      }
      if (trackedUpdate?.pending && trackedUpdate.hash === loadedHash) {
        const update = trackedUpdate;
        const task = await query('collection-task', { id: update.id }).catch(() => null);
        if (task && trackedUpdate === update && version === generation) {
          update.pending = workingPhases.includes(task.phase);
          const item = task.items.find(item => item.sourceId === update.sourceId);
          noticeText = update.pending
            ? '正在更新资料'
            : item
              ? resultLabel(item, phases) + (item.error ? ' · ' + item.error : '')
              : phases[task.phase] || '更新结束';
        }
      }
      if (!active || version !== generation || deferQuietRefresh(quiet)) return;
      if (cacheKey && result) writeViewCache(cacheKey, result);
      if (
        requested.reviewSpeech === '1' &&
        result.review &&
        !result.review.items.some(row => row.blocks.some(block => block.id === requested.blockId))
      ) {
        if (result.review.firstBlockId) {
          location.replace(hash({ ...requested, blockId: result.review.firstBlockId, offset: 0 }));
          return;
        }
        noticeText = '本场待核对发言已处理完';
        location.replace(
          hash(
            requested.back
              ? Object.fromEntries(new URLSearchParams(requested.back))
              : { view: 'review' }
          )
        );
        return;
      }
      data = result;
      route = requested;
      if (route.view === 'library') {
        const keys = new Set(data.items.map(item => item.materialId || item.recordId));
        for (const key of selectedRecords) if (!keys.has(key)) selectedRecords.delete(key);
      }
      renderPage(views[route.view](data));
      if (route.view === 'collections' && route.tab === 'policies')
        updateFollowUpFields(app.querySelector('#sync-settings-form'), data.orchestration.agents);
      if (result.source?.kind === 'meeting') completeMeeting(result, version);
      if (focusKey) {
        const target = [...app.querySelectorAll('a,button')].find(node =>
          focusKey.href
            ? node.getAttribute('href') === focusKey.href
            : focusKey.action &&
              node.dataset.action === focusKey.action &&
              node.dataset.id === focusKey.id
        );
        target?.focus({ preventScroll: true });
      }
      const pageName =
        {
          library: '资料库',
          collections: '采集管理',
          people: '人员目录',
          voices: '发言与录音',
          review: '发言与录音',
        }[route.view] ||
        data?.source?.title ||
        data?.person?.name;
      document.title = pageName ? `${pageName} · 陆离工作台` : '陆离工作台';
      if (route.imageId) {
        const image = [...document.querySelectorAll('[data-media]')].find(
          node => node.dataset.media === route.imageId
        );
        image?.scrollIntoView({ block: 'center' });
        image?.focus({ preventScroll: true });
      }
      if (route.anchor) {
        const node = document.getElementById(route.anchor);
        node?.scrollIntoView({ block: 'center' });
        node?.focus({ preventScroll: true });
      }
      if (route.blockId || result.navigation?.target) {
        const target = result.navigation?.target || route.blockId;
        let node = [...app.querySelectorAll('[data-block]')].find(
          el => el.dataset.block === target
        );
        const quote = route.quote;
        if (
          (!route.tab || route.tab === 'content') &&
          target === route.blockId &&
          quote &&
          result.originalText?.includes(quote) &&
          !node?.innerText.includes(quote)
        ) {
          const container = node?.matches('tr')
            ? node.querySelector('td,th')
            : node || app.querySelector('.materials-document,.catalog-meeting-text');
          if (container) {
            const excerpt = document.createElement('blockquote');
            excerpt.setAttribute('aria-label', '引用原句');
            excerpt.textContent = quote;
            excerpt.tabIndex = -1;
            if (!node) excerpt.dataset.block = target;
            container.prepend(excerpt);
            node = excerpt;
          }
        }
        const focus = node?.querySelector('[data-cited-cell]') || node;
        focus?.scrollIntoView({ block: 'center', inline: 'nearest' });
        focus?.focus({ preventScroll: true });
      }
      if (trackedUpdate?.pending && trackedUpdate.hash === loadedHash && !modal?.open)
        poll = setTimeout(() => load({ quiet: true }), 2500);
      else if (data.organization?.jobs.some(job => job.state === 'running') && !modal?.open)
        poll = setTimeout(() => load({ quiet: true }), 3000);
      else if (
        (route.view === 'collection' ||
          (route.view === 'collections' && route.tab !== 'policies')) &&
        hasActiveCollectionTasks(route.view, data) &&
        !modal?.open
      )
        poll = setTimeout(() => load({ quiet: true }), 5000);
    } catch (error) {
      if (active && version === generation && !deferQuietRefresh(quiet))
        renderPage(
          pageHead('页面暂时无法读取') +
            `<div class="materials-work">${note(error.message, true)}${b('重试', 'reload')}</div>`
        );
    }
  }
  function dialog(title, content, { submit = '保存', context = {}, footer = '' } = {}) {
    if (!modal.open) focusBeforeModal = document.activeElement;
    modalContext = context;
    modal.innerHTML = `<div class="modal-head"><h2 id="catalog-dialog-title">${e(title)}</h2>${b(icon('close'), 'close', 'aria-label="关闭"', 'icon-only dialog-close')}</div><form id="catalog-form"><div class="modal-body"><p id="catalog-form-error" class="form-error" role="alert" tabindex="-1" hidden></p>${content}</div><footer class="catalog-dialog-footer"><div>${footer}</div><div class="form-actions">${b(submit ? '取消' : '关闭', 'close')}${submit ? `<button type="submit" class="primary">${submit}</button>` : ''}</div></footer></form>`;
    modal.showModal();
    (
      modal.querySelector('input:not([type=hidden]),select,textarea') ||
      modal.querySelector('button')
    )?.focus();
  }
  function dialogError(error) {
    const node = modal.open ? modal.querySelector('#catalog-form-error') : null;
    if (node) {
      node.hidden = false;
      node.textContent = error.message;
      node.scrollIntoView({ block: 'nearest' });
      node.focus({ preventScroll: true });
    } else {
      noticeText = error.message;
      load();
    }
  }
  const required = (label, key, value = '', options = {}) =>
    field(label, key, value, { required: true, ...options });
  function policyFields(policy, kind) {
    return `<div class="fields">${selectField(
      '执行方式',
      'executor',
      policy.executor,
      kind === 'manual' ? [['manual', '人工导入']] : [['local', '本地采集']],
      { required: true }
    )}<fieldset><legend>获取内容</legend><div class="catalog-checkboxes">${(policy.availableParts || { document: ['body', 'comments', 'images', 'attachments'], chat: ['messages', 'members', 'attachments'], meeting: ['transcript', 'summary', 'recording', 'roster'], manual: ['body', 'attachments'] }[kind]).map(key => `<label class="checkbox"><input name="parts" value="${key}" type="checkbox" ${policy.parts.includes(key) ? 'checked' : ''}>${parts[key]}</label>`).join('')}</div></fieldset>${kind === 'chat' ? required('起始时间（上海时区）', 'from', localDate(policy.range?.from), { type: 'datetime-local' }) + field('截止时间（不含；留空持续更新）', 'to', localDate(policy.range?.to), { type: 'datetime-local' }) : ''}${selectField(
      '资料使用规则',
      'review',
      policy.review,
      [
        ['automatic', '校验通过后使用'],
        ['confirm', '确认后使用'],
      ],
      { required: true }
    )}${field('排除说明', 'exclude', (policy.exclude || []).join('\n'), { textarea: true, help: '每行写一项要排除的内容。整理时会根据这些说明判断哪些内容相关，已获取的原文会保留。' })}</div>`;
  }
  function localDate(value) {
    return value ? new Date(Date.parse(value) + 8 * 3600000).toISOString().slice(0, 16) : '';
  }
  function policyInput(form) {
    const values = new FormData(form);
    return {
      executor: values.get('executor'),
      parts: values.getAll('parts'),
      review: values.get('review'),
      exclude: String(values.get('exclude') || '')
        .split('\n')
        .map(item => item.trim())
        .filter(Boolean),
      ...(values.has('from')
        ? {
            range: {
              from: new Date(String(values.get('from')) + '+08:00').toISOString(),
              to: values.get('to')
                ? new Date(String(values.get('to')) + '+08:00').toISOString()
                : null,
            },
          }
        : {}),
    };
  }
  function peopleSelect(items, selected = '', key = 'personId', exclude = '') {
    return `<div class="people-picker" data-key="${key}" data-exclude="${e(exclude)}">${field('搜索人员', 'peopleQuery', '', { type: 'search', help: '按姓名或别名搜索完整人员目录。' })}<div class="catalog-actions">${b('搜索人员', 'people-search')}${b('下一页', 'people-next', 'data-offset="' + items.length + '"')}</div>${selectField(key === 'intoId' ? '合并到' : '人员', key, selected, [...(selected && !items.some(p => p.id === selected) ? [[selected, '当前已选人员']] : []), ...items.filter(p => p.id !== exclude).map(person => [person.id, person.name + (person.accounts.length ? ' · 已绑定飞书' : '')])], { required: true })}<p class="small muted" data-people-count aria-live="polite">当前 ${items.length} 位，可搜索其他人员</p></div>`;
  }
  async function searchPeople(node, next = false) {
    const wrap = node.closest('.people-picker'),
      input = wrap.querySelector('[name=peopleQuery]'),
      selector = wrap.querySelector('select'),
      current = selector.selectedOptions[0],
      selected = selector.value,
      offset = next ? Number(node.dataset.offset) || 0 : 0,
      queryText = next ? wrap.dataset.query || '' : input.value.trim();
    node.disabled = true;
    try {
      const result = await query('people', { q: queryText, offset, limit: 50 }),
        items = result.items.filter(p => p.id !== wrap.dataset.exclude);
      selector.innerHTML =
        '<option value="">请选择人员</option>' +
        items.map(p => `<option value="${e(p.id)}">${e(p.name)}</option>`).join('');
      if (selected && !items.some(p => p.id === selected)) {
        if (current?.textContent === '当前已选人员') {
          const found = await query('person', { id: selected });
          current.textContent = found.person.name;
        }
        selector.add(current.cloneNode(true));
      }
      selector.value = selected;
      wrap.dataset.query = queryText;
      const more = wrap.querySelector('[data-action=people-next]');
      more.dataset.offset = result.nextOffset ?? '';
      more.disabled = result.nextOffset == null;
      wrap.querySelector('[data-people-count]').textContent =
        `匹配 ${result.total} 位 · 当前 ${offset + 1}–${offset + items.length}`;
    } finally {
      node.disabled = false;
      if (next && wrap.querySelector('[data-action=people-next]').dataset.offset === '')
        node.disabled = true;
    }
  }

  function findSample(id) {
    return (data.recordings?.items || data.samples || data.items)?.find(item => item.id === id);
  }
  async function uploadedFiles(form) {
    const items = [...form.querySelector('[name=uploads]').files];
    if (items.length > 12) throw Error('一次最多添加 12 个文件');
    if (items.reduce((sum, file) => sum + file.size, 0) > 20 * 1024 * 1024)
      throw Error('文件一次合计最多 20 MB');
    const result = { images: [], files: [] },
      mime = {
        pdf: 'application/pdf',
        docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        txt: 'text/plain',
        md: 'text/markdown',
        csv: 'text/csv',
      };
    for (const file of items) {
      const data = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result).split(',')[1]);
        reader.onerror = () => reject(Error('文件读取失败：' + file.name));
        reader.readAsDataURL(file);
      });
      if (/^image\/(png|jpeg|webp)$/.test(file.type)) result.images.push({ name: file.name, data });
      else {
        const type = mime[file.name.split('.').at(-1).toLowerCase()];
        if (!type) throw Error('文件支持文本、Markdown、CSV、PDF、Word 和 PNG／JPEG／WebP 图片');
        result.files.push({ name: file.name, mime: type, data });
      }
    }
    return result;
  }
  async function speakerDialog(context, selected = '') {
    const range = context.canGroup
      ? selectField('应用范围', 'bindingScope', context.singleVersion ? 'single' : 'group', [
          ['group', `本场同组发言（${context.count} 段）`],
          ['single', '只改当前段'],
        ])
      : sub('应用范围：只改当前段');
    const people = await query('people', { limit: 50 });
    dialog(
      '关联会议发言人',
      `<p>${e(context.display || context.label || '未署名')}</p><details><summary>飞书原始标记</summary>${e(context.label || '未署名')}</details>${range}${peopleSelect(people.items, selected)}${required('核对依据', 'reason', context.reason || '', { textarea: true })}${sub('此次关联只用于这场会议。要建立此人的录音样本，请另行登记清晰的单人发言。')}`,
      {
        context: { ...context, action: 'speaker' },
        footer: b('新建人员', 'person-new-from-speaker', '', 'inline-action'),
      }
    );
  }
  function batchInputDialog(pastedText = '') {
    dialog(
      '批量导入来源',
      `<p>可粘贴带标题的清单、文档、群聊或会议链接及完整群 ID。多维表格请粘贴指定视图的链接。</p>${required('来源链接或群 ID', 'links', pastedText, { textarea: true })}`,
      { submit: '预览来源', context: { action: 'batch-preview' } }
    );
  }
  async function batchDialog(items, pastedText) {
    if (!items.length) throw Error('没有找到来源。请粘贴飞书链接或完整的群 ID。');
    const context = modalContext;
    const preview = await api('source/preview', { items });
    if (!modal.open || modalContext !== context) return;
    if (context.action === 'batch-policy' && preview.items[context.index]?.error)
      throw Error(preview.items[context.index].error);
    const valid = preview.items.filter(row => !row.error),
      rejected = preview.items.length - valid.length;
    if (!valid.length)
      throw Error(preview.items.map(row => `第 ${row.index + 1} 条：${row.error}`).join('\n'));
    const confirmed = sourceImportItems(items, preview.items);
    const missingNames = valid.some(row => row.nameLookup?.status === 'unavailable');
    const count = new Set(valid.map(row => row.identity)).size;
    const rows = preview.items
      .map((row, index) => {
        if (row.error)
          return `<tr><td colspan="5">${status('跳过')}${sub(items[index].url)}${sub(row.error)}</td></tr>`;
        return `<tr><td><span class="catalog-title-link"><span>${e(row.title || items[index].url)}</span>${external(row)}</span>${row.kind === 'chat' ? `<p class="materials-row-meta source-import-id" title="${e(row.chatId)}">${e(row.chatId)}</p>` : ''}${row.nameLookup?.status === 'unavailable' ? sub(row.nameLookup.reason) : ''}</td><td>${row.bitable ? '多维表格' : kinds[row.kind]}${sub({ current: '本期范围', reference: '历史参考', pending: '来源用途待确认' }[row.role])}</td><td>${row.kind === 'chat' ? e(span(row.policy.range)) : row.bitable ? '指定视图的字段和记录' : e(row.policy.parts.map(key => parts[key]).join('、'))}${row.kind === 'document' ? sub(importScopeLabel(row)) : ''}${sub(policySummary(row.policy))}</td><td>${row.repeated ? '同批重复，复用第一条' : row.duplicateId ? '已登记的入口' : e(row.identityLabel || '新来源')}${row.identityReason ? sub(row.identityReason) : ''}</td><td>${row.duplicateId ? link('打开已有来源', { view: 'material', id: row.duplicateId, tab: 'history', usage: 'all', back: location.hash.slice(1) }, 'inline-action') : b('调整采集策略', 'batch-policy', `data-index="${index}"`, 'inline-action')}</td></tr>`;
      })
      .join('');
    const summary = sub(`已识别 ${valid.length} 条，去重后 ${count} 个来源`);
    const warning = rejected ? note(`${rejected} 条无法导入，确认后将跳过。原因见下方清单。`) : '';
    const footer =
      (rejected ? b('修改清单', 'batch-edit-input', '', 'inline-action') : '') +
      (missingNames ? b('重试获取标题', 'batch-retry-names', '', 'inline-action') : '');
    dialog(
      '确认批量导入',
      summary +
        warning +
        table(['来源', '类型与用途', '采用范围', '登记情况', '操作'], rows, 'source-import', [
          'title',
          'kind',
          'range',
          'registration',
          'actions',
        ]) +
        sub('范围已确认的入口会开始首次获取。已有入口沿用原来的设置和资料进度。'),
      {
        submit: rejected ? `导入 ${count} 个来源并获取` : '导入并获取',
        context: { action: 'batch-import', items: confirmed, preview: preview.items, pastedText },
        footer,
      }
    );
  }
  const batchSyncPageSize = 20;
  const batchSyncPage = (kind, offset) =>
    query('library', {
      records: 'workspace',
      kind,
      usage: 'all',
      offset,
      limit: batchSyncPageSize,
    });
  function updateBatchSyncPicker(context, page) {
    const picker = modal.querySelector('[data-batch-sync-picker]');
    const items =
      context.kind === 'all' && !context.offset
        ? [...new Map([...context.initial, ...page.items].map(item => [item.id, item])).values()]
        : page.items;
    picker.innerHTML = renderBatchSync({
      items,
      selected: context.selected,
      kind: context.kind,
      hasNext: page.nextOffset != null,
      hasPrevious: context.offset > 0,
    });
    syncBatchSelection(context);
  }
  function syncBatchSelection(context) {
    const form = modal.querySelector('#catalog-form');
    form.querySelector('[data-batch-sync-count]').textContent = context.selected.size;
    form.querySelector('[type="submit"]').disabled = !context.selected.size;
    updateFollowUpFields(form, context.orchestration.agents, context.selected.size);
  }
  const followUpFields = (orchestration, settings, options = {}) =>
    renderFollowUp({
      ...orchestration,
      value: {
        ...settings.ontologyFollowUp,
        enabled: options.enabled ?? settings.ontologyFollowUp?.enabled ?? false,
      },
      ...options,
    });
  async function controlStep2(task, action, extra = {}) {
    const { session: token } = await workbenchApi('/api/agent/workspace?deferPending=1');
    return workbenchApi(
      '/api/materials/sync/step2',
      { syncRunId: task.id, action, ...extra },
      token
    );
  }
  async function action(action, node) {
    if (action === 'material-toc-jump') {
      const target = document.getElementById(node.dataset.target);
      if (target) {
        target.scrollIntoView({ behavior: 'smooth', block: 'start' });
        target.focus({ preventScroll: true });
        for (const btn of app.querySelectorAll('[data-action="material-toc-jump"]')) {
          if (btn === node) btn.setAttribute('aria-current', 'location');
          else btn.removeAttribute('aria-current');
        }
      }
      return;
    }
    if (action === 'source-settings') {
      const opening = location.hash;
      const [item, schedule] = await Promise.all([
        query('source-config', { id: node.dataset.id }),
        query('source/schedule', { id: node.dataset.id }),
      ]);
      if (!active || opening !== location.hash) return;
      const source = item.source,
        attrs = `data-id="${e(source.id)}"`;
      dialog(
        '来源与采集设置',
        `<p>${e(source.title)} ${external(source)}</p>
        ${scheduleFields('source', schedule.effectivePlan, { name: '自动更新计划', inherits: schedule.updatePlan.inherit })}
        ${sub('当前生效 · ' + scheduleLabel(schedule.effectivePlan))}
        ${sub('修改采集设置不会升级资料版本。')}
        <details class="materials-diagnostics"><summary>来源用途与采集范围</summary><p>${e(item.settings.purpose || '未填写用途说明')}</p>${b('编辑来源', 'source-edit', attrs, 'inline-action')}${policyBody(item)}</details>`,
        {
          context: { action: 'source-schedule', id: source.id, schedule },
          footer: `<button type="button" class="inline-action" data-action="settings-delete" ${attrs}>删除</button>`,
        }
      );
      return;
    }
    if (action === 'settings-delete') {
      modal.close();
      node.dataset.removalAction = 'one';
      await removalUI.click({ target: node, preventDefault() {} });
      return;
    }
    if (action === 'record-updates' || action === 'confirm-full-check') {
      if (node.hasAttribute('aria-busy')) return;
      node.setAttribute('aria-busy', 'true');
      const opening = location.hash;
      const batch = action === 'record-updates';
      const initial = batch
        ? currentPageSelection(data.items || [], selectedRecords).filter(
            item => item.kind !== 'manual'
          )
        : [];
      try {
        const [settings, orchestration, page] = await Promise.all([
          api('sync-settings'),
          orchestrationContext(data.ontologies),
          batch ? batchSyncPage('all', 0) : null,
        ]);
        if (!active || opening !== location.hash) return;
        const context = {
          action: batch ? 'record-updates' : 'full-check',
          version: settings.version,
          orchestration,
          settings,
          back: opening.slice(1),
          ...(batch && {
            initial,
            selected: new Set(updateSelection(initial).sourceIds),
            kind: 'all',
            offset: 0,
          }),
        };
        const step2 = `<section class="sync-follow-up-section"><h3>步骤 2 · 本体整理（可选）</h3>
          ${followUpFields(orchestration, settings, {
            enabled: Boolean(settings?.ontologyFollowUp?.enabled),
            itemCount: batch ? context.selected.size : 2,
            label: batch ? '步骤 1 验收完成后触发步骤 2' : '补齐验收通过后触发步骤 2',
          })}</section>`;
        const step1 = batch
          ? '<div data-batch-sync-picker></div>'
          : `<section class="sync-follow-up-section"><h3>步骤 1 · 核对与补齐</h3>
            ${fullCheckConfirmation(settings.checkStrategy)}${autoRepairOption}</section>`;
        dialog(batch ? '批量更新资料' : '发起全量检查', step1 + step2, {
          submit: batch ? '开始更新' : '开始检查',
          context,
        });
        if (batch) updateBatchSyncPicker(context, page);
        else updateFollowUpFields(modal.querySelector('#catalog-form'), orchestration.agents);
      } finally {
        node.removeAttribute('aria-busy');
      }
      return;
    }
    if (action === 'batch-sync-kind' || action === 'batch-sync-page') {
      const context = modalContext;
      const kind = node.dataset.kind || context.kind;
      const offset =
        action === 'batch-sync-kind'
          ? 0
          : context.offset + Number(node.dataset.dir) * batchSyncPageSize;
      const request = (context.pickerRequest || 0) + 1;
      context.pickerRequest = request;
      node.disabled = true;
      try {
        const page = await batchSyncPage(kind, offset);
        if (!modal.open || modalContext !== context || request !== context.pickerRequest) return;
        Object.assign(context, { kind, offset });
        updateBatchSyncPicker(context, page);
        const picker = modal.querySelector('[data-batch-sync-picker]');
        (action === 'batch-sync-kind'
          ? picker.querySelector('[aria-pressed="true"]')
          : picker.querySelector('[data-action="batch-sync-page"]:not(:disabled)')
        )?.focus();
      } finally {
        if (node.isConnected) node.disabled = false;
      }
      return;
    }
    if (action === 'sync-step2') {
      const control = node.dataset.control;
      const task = data;
      if (control === 'launch') {
        const orchestration = task.orchestration;
        dialog(
          '发起本体整理',
          renderFollowUp({
            ...orchestration,
            value: task.step2 || {},
            optional: false,
            itemCount: task.step1Items?.length ?? runSummary(task).completed,
          }),
          { submit: '发起此步骤', context: { action: 'sync-launch', task, orchestration } }
        );
        updateFollowUpFields(modal.querySelector('#catalog-form'), orchestration?.agents || []);
        return;
      }
      node.disabled = true;
      try {
        await controlStep2(
          task,
          control,
          task.step2?.batchId ? { batchId: task.step2.batchId } : {}
        );
        invalidateViewCache('materials:');
        if (active && route.view === 'collection' && route.id === task.id)
          await load({ quiet: true });
      } finally {
        if (node.isConnected) node.disabled = false;
      }
      return;
    }
    if (action === 'repair-check') {
      node.disabled = true;
      node.dataset.request ||= crypto.randomUUID();
      try {
        const result = await api('collection/full-check/repair', {
          runId: route.id,
          requestId: node.dataset.request,
          sourceId: node.dataset.id,
          ...(data.step2 && {
            ontologyFollowUp: {
              enabled: !!data.step2.enabled && data.step2.status !== 'cancelled',
              ontologyId: data.step2.ontologyId || '',
              concurrencyMode: data.step2.concurrencyMode || 'auto',
              deferPendingGaps: data.step2.deferPendingGaps !== false,
              updateOverview: !!data.step2.updateOverview,
              guardOversized: data.step2.guardOversized !== false,
              maxAutoBlocks: data.step2.maxAutoBlocks ?? 800,
              maxAutoImages: data.step2.maxAutoImages ?? 30,
            },
          }),
        });
        if (result.task)
          location.hash = hash({
            view: 'collection',
            id: result.task.id,
            back: location.hash.slice(1),
          });
        else {
          noticeText =
            result.status === 'blocked'
              ? '当前采集范围或执行方式无法补齐这些来源'
              : '本次漏存已补齐';
          await load({ quiet: true });
        }
      } finally {
        if (node.isConnected) node.disabled = false;
      }
      return;
    }
    if (action === 'entry-state') {
      node.disabled = true;
      try {
        await api('source/entry-state', {
          id: node.dataset.id,
          version: Number(node.dataset.version),
          enabled: node.dataset.enable === 'true',
        });
        invalidateViewCache('materials:');
        noticeText = node.dataset.enable === 'true' ? '入口已启用' : '已停止从这个入口采集';
        await load();
      } finally {
        if (node.isConnected) node.disabled = false;
      }
      return;
    }
    if (action === 'brief') {
      const source = data.source;
      const materialId = node.dataset.entry
        ? node.dataset.material
        : source.aggregate && data.materialId;
      const scope =
        source.kind === 'chat'
          ? {
              sourceId: node.dataset.entry || source.id,
              ...(materialId ? { materialId } : {}),
              ...(node.dataset.from
                ? { from: node.dataset.from, to: node.dataset.to }
                : source.messageRange),
            }
          : { sourceId: source.id, snapshotId: source.snapshotId };
      node.disabled = true;
      try {
        const run = await api('organization', { ...scope, mode: 'brief' });
        noticeText = run.state === 'saved' ? '摘要已保存' : '已受理摘要任务';
      } catch (error) {
        noticeText = error.message;
      } finally {
        if (node.isConnected) node.disabled = false;
      }
      await load({ quiet: true });
      return;
    }
    if (action === 'organize-window') {
      node.disabled = true;
      try {
        await api('organization', {
          sourceId: node.dataset.entry,
          ...(node.dataset.material ? { materialId: node.dataset.material } : {}),
          from: node.dataset.from,
          to: node.dataset.to,
          refresh: true,
        });
        await load({ quiet: true });
      } finally {
        if (node.isConnected) node.disabled = false;
      }
      return;
    }
    if (action === 'organize') {
      const source = data.source;
      if (source.kind === 'chat') {
        dialog(
          '整理群聊',
          organizationRangeFields(source.messageRange || data.range || data.config?.policy?.range),
          {
            submit: '开始整理',
            context: {
              action: 'organize-chat',
              sourceId: source.id,
              ...(source.aggregate ? { materialId: data.materialId } : {}),
            },
          }
        );
        return;
      }
      node.disabled = true;
      try {
        await api('organization', {
          sourceId: source.id,
          snapshotId: source.snapshotId,
          refresh: !!data.organization?.items.length,
        });
        await load({ quiet: true });
      } finally {
        if (node.isConnected) node.disabled = false;
      }
      return;
    }
    if (action === 'extract-knowledge') {
      if (chosenRecords().some(item => item.eligible === false))
        throw Error('所选资料含尚无原文或待确认的记录，请调整选择');
      if (onExtract)
        await onExtract({
          kind: route.kind || 'all',
          sourceIds: extractionIds(currentPageSelection(data.items || [], selectedRecords)),
          returnFocus: node,
        });
      return;
    }
    if (action === 'extract-message') {
      const found = extractionRecords(data.source).find(
        record =>
          record.sourceId === node.dataset.source && record.snapshotId === node.dataset.snapshot
      );
      if (!found) throw Error('这个时段当前不能用于提炼');
      await onExtract?.({ kind: 'chat', sourceIds: [found.recordId], returnFocus: node });
      return;
    }
    if (action === 'choose-summary') {
      const item = data.items.find(row => row.id === node.dataset.id);
      if (!item) return;
      const links = item.matchedVersions
        .map(
          version =>
            '<li>' +
            link(
              e(
                [
                  version.versionLabel,
                  at(version.capturedAt),
                  version.entryTitle || version.sourceId,
                ]
                  .filter(Boolean)
                  .join(' · ')
              ),
              {
                view: 'material',
                kind: item.kind,
                id: version.sourceId,
                snapshotId: version.snapshotId,
                usage: 'all',
                tab: 'organization',
                back: location.hash.slice(1),
              }
            ) +
            '</li>'
        )
        .join('');
      dialog('选择要查看总结的保存记录', '<ul>' + links + '</ul>', {
        submit: '',
        context: { action: 'choose-summary' },
      });
      return;
    }
    if (action === 'close') {
      if (modalContext.returnBatch) {
        await batchDialog(modalContext.returnBatch, modalContext.pastedText);
        return;
      }
      modal.close();
      return;
    }
    if (action === 'reload') {
      const focusId = node.id,
        top = window.scrollY;
      invalidateViewCache();
      await load();
      if (focusId) document.getElementById(focusId)?.focus({ preventScroll: true });
      window.scrollTo(0, top);
      return;
    }
    if (action === 'clear') {
      if (route.view === 'library') {
        node.form?.reset();
        location.hash = hash({ view: 'library', kind: route.kind });
        return;
      }
      if (
        (route.view === 'person' && route.tab === 'voice') ||
        ['voices', 'review'].includes(route.view)
      )
        location.hash = hash({ ...route, q: '', offset: 0 });
      else location.hash = hash({ view: route.view, kind: route.kind, usage: 'active' });
      return;
    }
    if (action === 'clear-records') {
      selectedRecords.clear();
      syncRecords();
      app.querySelector('[data-record-page]')?.focus({ preventScroll: true });
      return;
    }
    if (action === 'extract-record') {
      let sourceIds = extractionIds([data.source]);
      if (node.dataset.ontology) {
        const linked =
          data.relations?.items.find(o => o.id === node.dataset.ontology)?.records || [];
        sourceIds = linked
          .filter(record => record.eligible && record.usage === 'active')
          .map(record => record.sourceId + '~' + record.snapshotId);
        if (!sourceIds.length) throw Error('这个本体关联的记录当前没有可提炼的原文');
      }
      if (onExtract)
        await onExtract({
          kind: data.source.kind,
          sourceIds,
          ontologyId: node.dataset.ontology,
          returnFocus: node,
        });
      return;
    }
    if (action === 'manage-record') {
      manageRecord();
      return;
    }
    if (action === 'manage-saved-record') {
      manageRecord(Number(node.dataset.index));
      return;
    }
    if (action === 'select-relation-ontology') {
      selectRelationOntology(node.dataset.ontology);
      return;
    }
    if (action === 'unlink-record') {
      confirmUnlink(node.dataset.ontology, Number(node.dataset.index));
      return;
    }
    if (action === 'open') {
      location.hash = hash({
        view: node.dataset.view,
        id: node.dataset.id,
        usage: route.usage,
        kind: route.kind,
        snapshotId: node.dataset.snapshot,
        tab: node.dataset.tab,
        anchor: node.dataset.anchor,
        back: location.hash.slice(1),
      });
      return;
    }
    if (action === 'batch') {
      batchInputDialog();
      return;
    }
    if (action === 'batch-edit-input') {
      batchInputDialog(modalContext.pastedText);
      return;
    }
    if (action === 'batch-retry-names') {
      node.disabled = true;
      node.textContent = '正在获取标题…';
      try {
        await batchDialog(modalContext.items, modalContext.pastedText);
      } finally {
        if (node.isConnected) {
          node.disabled = false;
          node.textContent = '重试获取标题';
        }
      }
      return;
    }
    if (action === 'batch-policy') {
      const index = Number(node.dataset.index),
        items = modalContext.items,
        row = modalContext.preview[index];
      dialog(
        '调整采集策略',
        `<div class="fields">${field('来源名称', 'title', items[index].title || '')}${selectField(
          '来源用途',
          'role',
          row.role,
          [
            ['current', '本期范围'],
            ['reference', '历史参考'],
            ['pending', '来源用途待确认'],
          ]
        )}${field('用途说明', 'purpose', items[index].purpose || '')}</div>${policyFields(row.policy, row.kind)}`,
        {
          submit: '应用到本次导入',
          context: {
            action: 'batch-policy',
            index,
            returnBatch: items,
            kind: row.kind,
            pastedText: modalContext.pastedText,
          },
        }
      );
      return;
    }
    if (action === 'manual') {
      dialog(
        '添加人工材料',
        `<div class="fields">${required('材料标题', 'title')}${field('提交人', 'submitterName', '')}${field('原始记录时间（北京时间）', 'publishedAt', '', { type: 'datetime-local' })}${field('摘要（选填）', 'summary', '', { textarea: true })}${field('材料原文', 'text', '', { textarea: true, long: true })}<label class="field"><span>原始文件</span><input type="file" name="uploads" multiple accept=".txt,.md,.csv,.pdf,.docx,.png,.jpg,.jpeg,.webp"><small>文字或文件至少提供一项。最多 12 个文件、合计 20 MB；PDF 与 Word 保存原件，正文提取状态单独说明。</small></label>${field('原文链接', 'url', '', { type: 'url' })}${field('出处说明', 'purpose', '', { textarea: true })}</div>`,
        { submit: '保存材料', context: { action: 'manual' } }
      );
      return;
    }
    if (action === 'collect') {
      node.disabled = true;
      node.dataset.request ||= crypto.randomUUID();
      try {
        const id = node.dataset.id,
          back = location.hash,
          row = route.view === 'library' ? data.items.find(item => item.id === id) : data.source,
          sourceIds = ['material', 'library'].includes(route.view)
            ? (row?.updateEntryIds ?? row?.entryIds ?? data.updateEntryIds ?? data.entryIds)
            : null,
          task = await api('source/update', {
            requestId: node.dataset.request,
            ...(sourceIds ? { sourceIds } : { id }),
          });
        if (!active || back !== location.hash) return;
        if (['material', 'library'].includes(route.view)) {
          trackedUpdate = { id: task.id, hash: back, sourceId: id, pending: true };
          noticeText = '已发起更新';
          await load({ quiet: true });
        } else location.hash = hash({ view: 'collection', id: task.id, back: back.slice(1) });
      } finally {
        if (node.isConnected) node.disabled = false;
      }
      return;
    }
    if (action === 'check-online') {
      node.disabled = true;
      try {
        const { syncState } = await api('source/check', { id: node.dataset.id || route.id });
        noticeText =
          {
            current: '已检查在线版本，版本号与本地一致。',
            outdated: '在线版本已更新，可点击「获取更新」。',
            not_fetched: '已检查在线版本，本地尚未获取原文。',
          }[syncState] || '已检查，版本差异仍待核对。';
        await load({ quiet: true });
      } finally {
        if (node.isConnected) node.disabled = false;
      }
      return;
    }
    if (action === 'policy' || action === 'default-policy') {
      const item =
          action === 'policy' ? await query('source-config', { id: node.dataset.id }) : null,
        policies = await api('policies'),
        kind = item?.source.kind || node.dataset.kind,
        policy = item?.policy || policies.items.find(policy => policy.kind === kind);
      const legacy = Object.fromEntries(
        Object.entries(item?.settings.overrides || {}).filter(([key]) =>
          ['updateMode', 'intervalMinutes'].includes(key)
        )
      );
      const inherited =
        item && Object.keys(item.settings.overrides).length === Object.keys(legacy).length;
      dialog(
        item ? '调整采集策略' : kinds[kind] + '默认策略',
        `${item ? `<label class="checkbox catalog-inherit"><input type="checkbox" name="inherit" ${inherited ? 'checked' : ''}>继承类型默认采集设置</label>` : ''}<fieldset id="catalog-policy-controls" ${inherited ? 'disabled' : ''}><legend class="sr-only">采集设置</legend>${policyFields(policy, kind)}</fieldset>`,
        {
          context: { action: 'policy', item, policy, kind, legacy },
          footer: item
            ? '<details><summary>类型默认策略</summary>' +
              policyBody({
                source: item.source,
                policy: policies.items.find(value => value.kind === kind),
              }).replace(/<div class="catalog-actions">.*?<\/div>/, '') +
              '</details>'
            : '',
        }
      );
      return;
    }
    if (action === 'source-edit') {
      const item = node.dataset.id ? await query('source-config', { id: node.dataset.id }) : data;
      dialog(
        item.source.kind === 'manual' ? '编辑材料说明' : '编辑来源',
        `<div class="fields">${required(item.source.kind === 'manual' ? '材料标题' : '来源名称', 'title', item.source.title)}${field(item.source.kind === 'manual' ? '出处链接' : '原始地址', 'url', item.source.url, { help: item.source.kind === 'manual' ? '可补充这份人工材料的出处链接。' : '只能补充同一资源的地址；更换资源请批量导入新来源。' })}${field(item.source.kind === 'manual' ? '出处说明' : '用途说明', 'purpose', item.settings.purpose, { textarea: true })}${selectField(
          item.source.kind === 'manual' ? '材料用途' : '来源用途',
          'role',
          item.settings.role,
          [
            ['current', '本期范围'],
            ['reference', '历史参考'],
            ['pending', '来源用途待确认'],
          ]
        )}</div>`,
        { context: { action: 'source-edit', item } }
      );
      return;
    }
    if (action === 'decision') {
      const s = data.source;
      dialog(
        s.kind === 'meeting' ? '参与 AI 整理' : '资料使用设置',
        `${selectField(s.kind === 'meeting' ? '参与方式' : '使用状态', 'mode', s.decision.mode, Object.entries(s.kind === 'meeting' ? meetingStates : states), { required: true })}${required('设置原因', 'reason', s.decision.reason || '', { textarea: true })}<p>设置不启动转写、声纹识别或本体生成，原文和处理进度继续保留。</p>`,
        { context: { action: 'decision' } }
      );
      return;
    }
    if (action === 'voice-process') {
      const result = await api('voice-jobs', { sourceId: route.id });
      noticeText = result.reason || '已创建或复用本场语音处理任务';
      await load({ quiet: true });
      return;
    }
    if (action === 'remote-attach') {
      dialog(
        '关联原云端任务',
        sub('请填写当时的云端任务编号。系统会核对原任务的输入，匹配后继续接收该任务的结果。') +
          required('原云端任务编号', 'remoteId', ''),
        { context: { action, itemId: node.dataset.item } }
      );
      return;
    }
    if (action === 'chat-diagnostic') {
      const issue = await query('collection-diagnostic', { code: node.dataset.code });
      const field = (label, value) => '<dt>' + label + '</dt><dd>' + e(value) + '</dd>';
      const facts = [
        field('异常码', issue.code),
        field('群聊', issue.sourceTitle),
        field('消息时间', at(issue.createdAt)),
        field('状态', issue.status === 'resolved' ? '已自动补齐，打开验证通过' : '已跳过这条消息'),
        field('原因', issue.reason),
        field('消息编号', issue.messageId),
        field('原任务', issue.taskId),
        field('核对时段', span(issue.range)),
        field('规则版本', String(issue.ruleVersion)),
      ];
      if (issue.evidence.timeoutSeconds != null)
        facts.push(field('等候飞书响应', issue.evidence.timeoutSeconds + ' 秒'));
      if (issue.evidence.platformCode != null)
        facts.push(field('飞书错误码', String(issue.evidence.platformCode)));
      if (issue.evidence.returned != null)
        facts.push(
          field(
            '飞书返回',
            '共 ' +
              issue.evidence.returned +
              ' 条记录，匹配主消息 ' +
              issue.evidence.parents +
              ' 条，其中 ' +
              issue.evidence.distinctParents +
              ' 种内容'
          )
        );
      if (issue.resolution)
        facts.push(
          field(
            '已核对的原文',
            [
              issue.resolution.edited ? '已编辑' : '未编辑',
              issue.resolution.deleted ? '已撤回' : '未撤回',
            ].join(' · ')
          )
        );
      if (issue.resolvedAt) facts.push(field('补齐时间', at(issue.resolvedAt)));
      dialog('群消息异常', '<dl class="catalog-facts">' + facts.join('') + '</dl>', {
        submit: null,
        footer: b(
          '复制异常码',
          'copy-chat-code',
          'data-code="' + e(issue.code) + '"',
          'inline-action'
        ),
      });
      return;
    }
    if (action === 'copy-chat-code') {
      await navigator.clipboard.writeText(node.dataset.code);
      node.textContent = '已复制';
      return;
    }
    if (action === 'task-control') {
      node.disabled = true;
      try {
        await api('collection-task/control', {
          id: route.id,
          action: node.dataset.control,
          ...(node.dataset.source ? { sourceIds: [node.dataset.source] } : {}),
        });
        invalidateViewCache('materials:');
        await load();
      } finally {
        if (node.isConnected) node.disabled = false;
      }
      return;
    }
    if (
      action === 'person-new' ||
      action === 'person-edit' ||
      action === 'person-new-from-speaker'
    ) {
      const returnSpeaker =
        action === 'person-new-from-speaker'
          ? { ...modalContext, reason: modal.querySelector('[name=reason]').value }
          : null;
      const value =
        action === 'person-edit'
          ? (route.view === 'person' ? data : await query('person', { id: node.dataset.id })).person
          : null;
      dialog(
        value ? '编辑人员' : '新建人员',
        `<div class="fields">${required('名称', 'name', value?.name)}${field('别名', 'aliases', value?.aliases.join('、'), { help: '多个别名用顿号或换行分隔。' })}${field('对象说明', 'body', value?.body, { textarea: true })}<fieldset><legend>飞书身份</legend>${value?.accounts.length ? value.accounts.map(account => sub('已绑定：' + (account.displayName || account.openId))).join('') : sub('可先手工创建，之后补充绑定账号。')}${field('搜索飞书人员', 'contactQuery', value?.name || '', { help: '按姓名或企业邮箱查找，再核对部门与账号。' })}<div>${b('搜索账号', 'contacts')}</div><div id="contact-candidates" aria-live="polite"></div></fieldset></div>`,
        { context: { action: 'person-save', person: value, returnSpeaker } }
      );
      return;
    }
    if (action === 'people-search' || action === 'people-next') {
      await searchPeople(node, action === 'people-next');
      return;
    }
    if (action === 'contacts') {
      const input = modal.querySelector('[name=contactQuery]'),
        target = modal.querySelector('#contact-candidates');
      node.disabled = true;
      try {
        const result = await query('contacts', { q: input.value });
        target.innerHTML = result.items.length
          ? result.items
              .map(
                item =>
                  `<label class="checkbox catalog-contact"><input type="radio" name="contactSelection" value="${e(item.selectionId)}" ${item.boundPerson ? 'disabled' : ''}>${personAvatar(item, { selectionId: item.selectionId })}<span>${e(item.name)}${sub([item.department, item.email].filter(Boolean).join(' · '))}${item.boundPerson ? link('已绑定 ' + e(item.boundPerson.name) + '，打开人员', { view: 'person', id: item.boundPerson.id, back: location.hash.slice(1) }) : ''}</span></label>`
              )
              .join('') +
            (result.hasMore ? sub('还有其他同名账号，请补充姓名或企业邮箱缩小范围。') : '')
          : sub('没有找到匹配账号，可修改关键词，或先保存为手工人员。');
        mountPersonAvatars(target);
      } finally {
        node.disabled = false;
      }
      return;
    }
    if (action === 'person-verify') {
      dialog(
        '核实人员身份',
        `<p>确认「${e(data.person.name)}」对应的人员身份。任职与职责仍按各自的知识核实。</p>${required('核实依据', 'reason', '', { textarea: true })}`,
        { submit: '确认身份', context: { action: 'person-verify' } }
      );
      return;
    }
    if (action === 'person-merge') {
      const people = await query('people', { limit: 50 });
      dialog(
        '合并人员身份',
        `<p>把「${e(data.person.name)}」的引用归入另一位人员，原记录和合并依据保留。仅同名不能作为合并依据。</p>${peopleSelect(people.items, '', 'intoId', data.person.id)}${required('身份依据', 'reason', '', { textarea: true })}`,
        { submit: '合并身份', context: { action: 'person-merge', people: people.items } }
      );
      return;
    }
    if (action === 'speech-skip') {
      const positions = pendingPositions(data.review),
        index = positions.findIndex(p => p.block.id === route.blockId);
      if (positions.length > 1)
        location.hash = hash({
          ...route,
          blockId: positions[(index + 1) % positions.length].block.id,
          offset: 0,
        });
      return;
    }
    if (action === 'speaker') {
      const row = data.review?.labels?.find(row => row.label === node.dataset.label);
      if (!row) {
        await load();
        return;
      }
      const segment =
        node.dataset.segment || data.review.items.find(p => p.label === row.label)?.blocks[0]?.id;
      const bindings = data.source.speakerBindings || [],
        single = bindings.find(b => b.segmentId === segment),
        group = bindings.find(b => !b.segmentId && b.label === row.label);
      const context = {
        sourceId: route.id,
        snapshotId: data.source.snapshotId,
        label: row.label,
        display: row.display,
        segment,
        canGroup: row.canGroup,
        count: row.total - row.separate,
        singleVersion: single?.version,
        groupVersion: group?.version,
      };
      const suggested =
        node.dataset.suggested ||
        data.organization?.items[0]?.speakers.find(s =>
          s.group ? s.group === row.label : s.blockId === segment
        )?.personId;
      await speakerDialog(context, (single || group)?.personId || suggested || '');
      return;
    }
    if (action === 'seek') {
      const current = data;
      await current.extrasPromise;
      if (current !== data) return;
      let audio = document.getElementById('meeting-recording');
      if (!audio) {
        noticeText = '当前版本没有可播放的会议录制';
        await load();
        return;
      }
      const disclosure = audio.closest('details');
      if (disclosure) disclosure.open = true;
      audio.currentTime = Number(node.dataset.ms) / 1000;
      audio.scrollIntoView({ block: 'center' });
      try {
        await audio.play();
      } catch {}
      return;
    }
    if (action === 'preview-sample') {
      const player = modal.querySelector('audio,video');
      if (!player || player.error) throw Error('当前没有可播放的录音。');
      const start = modal.querySelector('[name=start]').valueAsNumber,
        end = modal.querySelector('[name=end]').valueAsNumber;
      if (
        !Number.isFinite(start) ||
        !Number.isFinite(end) ||
        start < 0 ||
        end <= start ||
        (Number.isFinite(player.duration) && end > player.duration)
      )
        throw Error('请输入片段的起止秒数。起点至少为 0，终点须晚于起点，且不能超过录音时长。');
      player.currentTime = start;
      player.ontimeupdate = () => {
        if (player.currentTime >= end) player.pause();
      };
      await player.play();
      return;
    }
    if (action === 'sample') {
      const media = data.media?.items.find(
        item => item.asset && /^(audio|video)\//.test(item.mime || '')
      );
      if (!media) throw Error('当前资料版本没有已保存的录音／录屏');
      const people = await query('people', { limit: 50 });
      dialog(
        '登记录音样本',
        `${peopleSelect(people.items)}${attachments([media])}<div class="catalog-two-fields">${required('起点（秒）', 'start', '0', { type: 'number' })}${required('终点（秒）', 'end', '15', { type: 'number' })}</div><div class="catalog-actions">${b('播放所选片段', 'preview-sample')}</div>${field('平台说话人标签', 'label')}${required('确认依据', 'reason', '', { textarea: true })}<label class="checkbox catalog-inherit"><input name="listened" type="checkbox" required>已回听，片段为清晰的单人发言，确认属于所选人员</label>`,
        { submit: '确认并登记', context: { action: 'sample', media } }
      );
      return;
    }
    if (action === 'play-sample') {
      const sample = findSample(node.dataset.id),
        media = { asset: sample.asset };
      dialog(
        sample.status === 'candidate' ? '回听样本候选' : '回听已登记样本',
        `<p>${e(sample.personName || data.person.name)}</p>${sub((sample.sourceTitle || '原始会议') + ' · ' + stamp(sample.startMs) + ' — ' + stamp(sample.endMs))}<audio controls id="sample-player" preload="metadata" src="${e(assetUrl(media, sample.sourceId, sample.snapshotId))}"></audio>${sample.reason ? sub('确认依据：' + sample.reason) : ''}`,
        { submit: '完成', context: { action: 'play' } }
      );
      const audio = modal.querySelector('audio');
      audio.addEventListener(
        'loadedmetadata',
        () => {
          audio.currentTime = sample.startMs / 1000;
        },
        { once: true }
      );
      audio.addEventListener('timeupdate', () => {
        if (audio.currentTime >= sample.endMs / 1000) audio.pause();
      });
      return;
    }
    if (action === 'sample-state' || action === 'sample-correct') {
      const sample = findSample(node.dataset.id),
        people = action === 'sample-correct' ? await query('people', { limit: 50 }) : null;
      dialog(
        action === 'sample-correct'
          ? '更正录音归属'
          : sample.status === 'active'
            ? '停用录音样本'
            : '恢复录音样本',
        `${people ? peopleSelect(people.items, sample.personId) : sub('更改样本状态不修改已保存的历史发言关联。')}${required('修改依据', 'reason', '', { textarea: true })}`,
        { context: { action, sample } }
      );
      return;
    }
  }
  async function submit(form) {
    const c = modalContext,
      values = Object.fromEntries(new FormData(form));
    const button = form.querySelector('button[type=submit]');
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    const buttonLabel = button.textContent;
    if (c.action === 'batch-preview') button.textContent = '正在识别来源…';
    else if (c.action === 'record-updates' || c.action === 'full-check')
      button.textContent = '正在提交…';
    else if (c.action === 'source-schedule') button.textContent = '正在保存…';
    const stable = input => {
      const json = JSON.stringify(input);
      if (form.dataset.input !== json) {
        form.dataset.input = json;
        form.dataset.request = crypto.randomUUID();
      }
      return form.dataset.request;
    };
    try {
      if (c.action === 'record-updates' || c.action === 'full-check') {
        const formData = new FormData(form);
        const group = form.querySelector('[data-ontology-follow-up]');
        const config = followUpInput(formData, group, c.settings.ontologyFollowUp);
        const ontologyFollowUp = config.ontologyId ? config : undefined;
        let task;
        if (c.action === 'record-updates') {
          if (!c.selected.size || location.hash.slice(1) !== c.back)
            throw Error('请重新选择要更新的来源');
          const input = {
            sourceIds: [...c.selected],
            ...(ontologyFollowUp && { ontologyFollowUp }),
          };
          task = await api('source/update', { ...input, requestId: stable(input) });
          selectedRecords.clear();
        } else {
          task = await api(
            'collection/full-check',
            fullCheckInput(formData, c.version, stable, ontologyFollowUp)
          );
        }
        modal.close();
        invalidateViewCache('materials:');
        location.hash = hash({ view: 'collection', id: task.id, back: c.back });
        return;
      }
      if (c.action === 'sync-launch') {
        const {
          ontologyId,
          concurrencyMode,
          deferPendingGaps,
          updateOverview,
          guardOversized,
          maxAutoBlocks,
          maxAutoImages,
        } = followUpInput(
          new FormData(form),
          form.querySelector('[data-ontology-follow-up]'),
          c.task.step2 || {}
        );
        if (!ontologyId) throw Error('请选择目标本体');
        await controlStep2(c.task, 'launch', {
          ontologyId,
          concurrencyMode,
          deferPendingGaps,
          updateOverview,
          guardOversized,
          maxAutoBlocks,
          maxAutoImages,
        });
        modal.close();
        invalidateViewCache('materials:');
        await load({ quiet: true });
        return;
      }
      if (c.action === 'source-schedule') {
        const updatePlan = scheduleInput(new FormData(form), 'source');
        const catchUp = c.schedule.updatePlan.catchUpMissedDay;
        await api('source/schedule', {
          id: c.id,
          version: c.schedule.version,
          updatePlan:
            updatePlan.inherit || catchUp === undefined
              ? updatePlan
              : { ...updatePlan, catchUpMissedDay: catchUp },
        });
        modal.close();
        invalidateViewCache('materials:');
        noticeText = '已保存来源更新计划';
        await load();
        return;
      }
      if (c.action === 'organize-chat') {
        const range = chatWindow(values);
        await api('organization', {
          sourceId: c.sourceId,
          ...(c.materialId ? { materialId: c.materialId } : {}),
          ...range,
        });
        modal.close();
        await load({ quiet: true });
        return;
      }
      if (c.action === 'record-links' || c.action === 'record-unlink') {
        const remove = c.action === 'record-unlink',
          ids = remove ? [c.id] : new FormData(form).getAll('ontologyIds');
        if (!ids.length) {
          if (c.record.items.every(o => o.linked)) {
            modal.close();
            return;
          }
          throw Error('请选择要关联的本体');
        }
        const scope = {
          sourceId: c.record.sourceId,
          snapshotId: c.record.snapshotId,
          expectedGeneration: c.generation,
          ontologyIds: ids,
          mode: remove ? 'unlink' : 'link',
          ...(remove ? { impactStamp: c.stamp } : {}),
        };
        const result = await api('record-relations', { ...scope, operationId: stable(scope) });
        noticeText = result.overviewRunId
          ? '已取消关联，已创建综述更新任务'
          : result.overviewError
            ? '已取消关联，综述待更新。' + result.overviewError
            : remove
              ? '已取消这条记录在所选本体的关联'
              : '已添加关联';
        modal.close();
        await load();
        return;
      }
      if (c.action === 'remote-attach') {
        await api('collection-task/control', {
          id: route.id,
          action: 'attach',
          itemId: c.itemId,
          remoteId: values.remoteId,
        });
      }
      if (c.action === 'batch-preview') {
        await batchDialog(parseSourceInputs(values.links), values.links);
        return;
      }
      if (c.action === 'batch-policy') {
        const items = structuredClone(c.returnBatch);
        items[c.index] = {
          ...items[c.index],
          title: values.title,
          role: values.role,
          purpose: values.purpose,
          overrides: policyInput(form),
        };
        await batchDialog(items, c.pastedText);
        return;
      }
      if (c.action === 'batch-import') {
        const items = c.items.filter((_, index) => !c.preview[index].error);
        const result = await api('source/import', { requestId: stable(items), items });
        modal.close();
        invalidateViewCache('materials:');
        if (!result.taskId) {
          noticeText = result.results?.some(row => row.pendingScope)
            ? '入口已登记，范围待核实，尚未开始获取。'
            : '入口已登记，待确认后可以获取资料。';
          await load({ quiet: true });
          return;
        }
        location.hash = hash({
          view: 'collection',
          id: result.taskId,
          back: hash({ view: 'library' }).slice(1),
        });
        return;
      }
      if (c.action === 'manual') {
        const uploads = await uploadedFiles(form),
          input = {
            title: values.title,
            text: values.text,
            submitterName: values.submitterName,
            summary: values.summary,
            publishedAt: values.publishedAt
              ? new Date(values.publishedAt + ':00+08:00').toISOString()
              : null,
            url: values.url,
            purpose: values.purpose,
            role: 'current',
            ...uploads,
          };
        if (!input.text.trim() && !uploads.images.length && !uploads.files.length)
          throw Error('请补充材料原文或文件');
        const result = await api('source/manual', { ...input, requestId: stable(input) });
        modal.close();
        location.hash = hash({
          view: 'material',
          id: result.source.id,
          usage: 'all',
          back: 'view=library&kind=manual',
        });
        return;
      }
      if (c.action === 'policy') {
        if (c.item)
          await api('source/config', {
            id: c.item.source.id,
            version: c.item.settings.version,
            overrides: { ...c.legacy, ...(values.inherit ? {} : policyInput(form)) },
          });
        else
          await api('policy', {
            kind: c.kind,
            version: c.policy.version,
            patch: policyInput(form),
          });
      }
      if (c.action === 'source-edit')
        await api('source/config', {
          id: c.item.source.id,
          version: c.item.settings.version,
          ...values,
        });
      if (c.action === 'decision')
        await api('material/decision', {
          id: route.id,
          snapshotId: data.source.snapshotId,
          version: data.source.decision.version,
          ...values,
        });
      if (c.action === 'person-save') {
        const input = {
          action: c.person ? 'update' : 'create',
          ...(c.person ? { id: c.person.id, version: c.person.version } : {}),
          name: values.name,
          aliases: values.aliases
            .split(/[、\n]/)
            .map(s => s.trim())
            .filter(Boolean),
          body: values.body,
          ...(values.contactSelection ? { accountSelections: [values.contactSelection] } : {}),
        };
        const result = await api('people/command', { ...input, operationId: stable(input) });
        if (c.returnSpeaker) {
          await speakerDialog(c.returnSpeaker, result.id);
          return;
        }
        modal.close();
        location.hash = hash({ view: 'person', id: result.id, back: 'view=people' });
        if (route.id === result.id) await load();
        return;
      }
      if (c.action === 'person-verify') {
        const input = {
          action: 'verify',
          id: data.person.id,
          version: data.person.version,
          reason: values.reason,
        };
        await api('people/command', { ...input, operationId: stable(input) });
      }
      if (c.action === 'person-merge') {
        const into = c.people.find(person => person.id === values.intoId),
          input = {
            action: 'merge',
            id: data.person.id,
            version: data.person.version,
            intoId: into.id,
            intoVersion: into.version,
            reason: values.reason,
          };
        await api('people/command', { ...input, operationId: stable(input) });
        modal.close();
        location.hash = hash({ view: 'person', id: into.id, back: 'view=people' });
        return;
      }
      if (c.action === 'speaker') {
        const input = {
          action: 'bindSpeaker',
          sourceId: c.sourceId,
          snapshotId: c.snapshotId,
          label: c.label,
          personId: values.personId,
          reason: values.reason,
        };
        if (!c.canGroup || values.bindingScope === 'single') input.segmentId = c.segment;
        input.bindingVersion = input.segmentId ? c.singleVersion : c.groupVersion;
        await api('people/command', { ...input, operationId: stable(input) });
        if (route.reviewSpeech === '1') {
          const remaining = await pendingSpeech(c.sourceId, c.snapshotId);
          const previous = pendingPositions(data.review).find(p => p.block.id === c.segment);
          const sorted = pendingPositions(remaining);
          const next =
            sorted.find(p => p.block.startMs >= (previous?.block.startMs ?? 0)) || sorted[0];
          modal.close();
          noticeText = next ? '已关联，继续核对下一段' : '本场待核对发言已处理完';
          location.hash = hash(
            next
              ? { ...route, blockId: next.block.id, offset: 0 }
              : route.back
                ? Object.fromEntries(new URLSearchParams(route.back))
                : { view: 'review' }
          );
          return;
        }
      }
      if (c.action === 'sample') {
        const input = {
          action: 'registerSample',
          personId: values.personId,
          sourceId: route.id,
          snapshotId: data.source.snapshotId,
          asset: c.media.asset,
          startMs: Math.round(Number(values.start) * 1000),
          endMs: Math.round(Number(values.end) * 1000),
          label: values.label,
          listened: values.listened === 'on',
          reason: values.reason,
        };
        await api('people/command', { ...input, operationId: stable(input) });
      }
      if (c.action === 'sample-state' || c.action === 'sample-correct') {
        const input = {
          action: c.action === 'sample-correct' ? 'correctSample' : 'sampleState',
          id: c.sample.id,
          version: c.sample.version,
          reason: values.reason,
          ...(c.action === 'sample-correct'
            ? { personId: values.personId }
            : { status: c.sample.status === 'active' ? 'disabled' : 'active' }),
        };
        await api('people/command', { ...input, operationId: stable(input) });
      }
      modal.close();
      invalidateViewCache();
      noticeText = c.action === 'play' ? '' : c.action === 'decision' ? '已保存使用设置' : '已保存';
      await load({ quiet: true });
    } catch (error) {
      dialogError(error);
    } finally {
      if (button.isConnected) {
        button.disabled = false;
        button.removeAttribute('aria-busy');
        button.textContent = buttonLabel;
      }
    }
  }
  document.addEventListener('click', event => {
    if (!isActive()) return;
    if (
      event.target.closest(
        '.list-actions [aria-disabled="true"][data-action="extract-knowledge"], [data-library-extract][aria-disabled="true"]'
      )
    ) {
      event.preventDefault();
      return;
    }
    const node = event.target.closest('[data-action]');
    if (node && !node.disabled) {
      event.preventDefault();
      action(node.dataset.action, node).catch(dialogError);
    }
    const link = event.target.closest('a[href^="#"]');
    if (link) {
      remember();
      if (
        modal.open &&
        modal.contains(link) &&
        modalContext.action === 'choose-summary' &&
        !event.defaultPrevented &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.shiftKey &&
        !event.altKey &&
        event.button === 0
      )
        modal.close();
      if (
        navigate &&
        app.contains(link) &&
        link.hash.includes('=') &&
        !event.defaultPrevented &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.shiftKey &&
        !event.altKey &&
        event.button === 0 &&
        !link.hasAttribute('data-workbench-return')
      ) {
        event.preventDefault();
        navigate(link.hash);
      }
    }
  });
  document.addEventListener('submit', event => {
    if (!isActive()) return;
    if (event.target.id === 'record-speech-search') {
      event.preventDefault();
      location.hash = hash({
        ...route,
        speechQuery: new FormData(event.target).get('speechQuery').trim(),
        blockId: '',
        hit: 0,
        offset: 0,
      });
    } else if (event.target.id === 'catalog-search') {
      event.preventDefault();
      location.hash = hash({
        ...route,
        ...Object.fromEntries(new FormData(event.target)),
        offset: 0,
      });
    } else if (event.target.id === 'catalog-form') {
      event.preventDefault();
      submit(event.target);
    } else if (event.target.id === 'sync-settings-form') {
      event.preventDefault();
      saveSyncSettings(event.target);
    }
  });
  async function saveSyncSettings(form) {
    const button = form.querySelector('button[type=submit]'),
      errorNode = form.querySelector('[data-sync-error]');
    if (button.disabled) return;
    const label = button.textContent;
    button.disabled = true;
    button.textContent = '正在保存…';
    button.setAttribute('aria-busy', 'true');
    errorNode.hidden = true;
    try {
      const values = new FormData(form);
      const input = syncSettingsInput(values, data.syncSettings);
      if (data.orchestration.ontologies.length) {
        const prior = data.syncSettings.ontologyFollowUp || {};
        const next = followUpInput(values, form.querySelector('[data-ontology-follow-up]'), prior);
        if (Object.keys(next).some(key => next[key] !== prior[key])) input.ontologyFollowUp = next;
      }
      if (input.schedule || input.checkStrategy || input.ontologyFollowUp)
        await api('sync-settings', input);
      syncSettingsDirty = false;
      invalidateViewCache('materials:');
      noticeText = '已保存更新与检查策略';
      await load();
    } catch (error) {
      errorNode.textContent = error.message;
      errorNode.hidden = false;
      errorNode.focus();
    } finally {
      button.disabled = false;
      button.textContent = label;
      button.removeAttribute('aria-busy');
    }
  }
  document.addEventListener('input', event => {
    if (!isActive()) return;
    if (event.target.form?.id === 'sync-settings-form') syncSettingsDirty = true;
  });
  document.addEventListener('change', event => {
    if (!isActive()) return;
    const { target } = event;
    if (target.form?.id === 'sync-settings-form') syncSettingsDirty = true;
    if (target.name === 'syncSources' && modalContext.action === 'record-updates') {
      const batch = modalContext;
      const entries = JSON.parse(target.dataset.entries || JSON.stringify([target.value]));
      if (target.checked) {
        if (new Set([...batch.selected, ...entries]).size > 100) {
          target.checked = false;
          dialogError(Error('一次最多可更新 100 个来源'));
          return;
        }
        for (const id of entries) batch.selected.add(id);
      } else for (const id of entries) batch.selected.delete(id);
      syncBatchSelection(batch);
      return;
    }
    if (
      ['followUpEnabled', 'followUpOntology', 'concurrencyMode', 'guardOversized'].includes(
        target.name
      )
    ) {
      const orchestration =
        target.form?.id === 'sync-settings-form' ? data?.orchestration : modalContext.orchestration;
      updateFollowUpFields(target.form, orchestration?.agents || []);
    }
    updateScheduleFields(event.target);
    if (
      ['tag', 'runType', 'attention'].includes(event.target.name) &&
      event.target.form?.id === 'catalog-search'
    ) {
      event.target.form.requestSubmit();
      return;
    }
    if (
      event.target.name === 'scope' &&
      event.target.form?.id === 'catalog-search' &&
      (route.view === 'voices' || (route.view === 'person' && route.tab === 'voice'))
    ) {
      event.target.form.requestSubmit();
      return;
    }
    if (
      route.view === 'library' &&
      (event.target.matches('[data-record-page]') || event.target.matches('[data-record-select]'))
    ) {
      const keys = event.target.matches('[data-record-page]')
        ? [...app.querySelectorAll('[data-record-select]:not(:disabled)')].map(
            n => n.dataset.recordSelect
          )
        : [event.target.dataset.recordSelect];
      if (event.target.checked && new Set([...selectedRecords, ...keys]).size > 1000) {
        noticeText = '一次最多可选 1000 份材料';
        renderPage(libraryView(data));
        return;
      }
      for (const key of keys) {
        if (event.target.checked) selectedRecords.add(key);
        else selectedRecords.delete(key);
      }
      syncRecords();
      return;
    }
    if (event.target.name === 'speechJump' && event.target.value) {
      location.hash = hash({
        ...route,
        speechQuery: '',
        hit: '',
        blockId: event.target.value,
        offset: 0,
      });
      return;
    }
    if (event.target.name === 'inherit') {
      const controls = modal.querySelector('#catalog-policy-controls');
      if (controls) controls.disabled = event.target.checked;
    }
  });
  function isFormDirty(form) {
    if (!form) return false;
    return [...form.elements].some(
      node =>
        node.matches('input,textarea,select') &&
        !node.disabled &&
        (node.type === 'checkbox' || node.type === 'radio'
          ? node.checked !== node.defaultChecked
          : (node.value !== node.defaultValue && node.tagName !== 'SELECT') ||
            (node.tagName === 'SELECT' &&
              [...node.options].some(option => option.selected !== option.defaultSelected)))
    );
  }
  window.addEventListener('beforeunload', event => {
    if (!active) return;
    remember();
    const modalDirty = modal?.open && isFormDirty(modal.querySelector('form'));
    const policiesDirty =
      syncSettingsDirty && isFormDirty(app.querySelector('#sync-settings-form'));
    if (modalDirty || policiesDirty) {
      event.preventDefault();
      event.returnValue = '';
    }
  });
  let scrollTimer;
  window.addEventListener(
    'scroll',
    () => {
      if (active) hideDistributionTooltip();
      clearTimeout(scrollTimer);
      scrollTimer = setTimeout(() => {
        if (active) remember();
      }, 150);
    },
    { passive: true }
  );
  modal = document.getElementById('catalog-modal');
  modal.addEventListener('keydown', event => {
    trapDialogFocus(modal, event);
    if (event.key !== 'Enter' || isComposingKey(event) || event.target.name !== 'peopleQuery')
      return;
    event.preventDefault();
    event.target.closest('.people-picker').querySelector('[data-action="people-search"]').click();
  });
  modal.addEventListener('close', () => {
    modal.querySelectorAll('audio,video').forEach(media => media.pause());
    modalContext = {};
    focusBeforeModal?.focus({ preventScroll: true });
  });
  let contextReady;
  return {
    async activate() {
      active = true;
      noticeText = '';
      if (integrated) {
        workbenchUrl = '';
        contextReady = Promise.resolve();
      } else {
        contextReady ||= api('context')
          .then(context => {
            workbenchUrl = context.workbenchUrl;
          })
          .catch(() => {});
        await contextReady;
      }
      await load();
    },
    deactivate() {
      closeOrg?.();
      closeOrg = null;
      tocObserver?.disconnect();
      tocObserver = null;
      removalUI?.close();
      hideTip();
      hideDistributionTooltip();
      remember();
      selectedRecords.clear();
      app.querySelectorAll('audio,video').forEach(media => media.pause());
      active = false;
      syncSettingsDirty = false;
      generation++;
      clearTimeout(poll);
      clearTimeout(scrollTimer);
      if (modal.open) modal.close();
    },
    capture() {
      if (active) remember();
    },
    href(view) {
      return hash(memory('last:' + view) || { view });
    },
    scroll() {
      return memory('scroll:' + location.hash) || 0;
    },
    hasLocation() {
      return !!(route.anchor || route.blockId || route.imageId);
    },
    hasWarmCache(targetRoute) {
      return hasWarmViewCache(targetRoute);
    },
    beforeLeave() {
      if (closeOrg?.canLeave && !closeOrg.canLeave()) return false;
      const modalForm = modal.open && modal.querySelector('form');
      if (modalForm && isFormDirty(modalForm)) {
        return confirm('还有未保存的修改。离开此页将放弃这些修改，是否继续？');
      }
      const policiesForm = app.querySelector('#sync-settings-form');
      if (syncSettingsDirty && policiesForm && isFormDirty(policiesForm)) {
        const leave = confirm('采集策略有尚未保存的修改。离开此页将放弃这些修改，是否继续？');
        if (leave) syncSettingsDirty = false;
        return leave;
      }
      return true;
    },
    closeDialog() {
      if (modal.open) modal.close();
      removalUI?.close();
    },
  };
}
