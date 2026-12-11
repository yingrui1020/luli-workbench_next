import {
  escape as e,
  icon,
  date,
  isComposingKey,
  searchInput,
  trapDialogFocus,
} from '../core/ui.mjs';
import { taskSteps } from '../agents/agent-task-dialog.mjs';
import {
  materialGaps,
  materialVersion,
  readAgentDirectory,
  refreshConcurrency,
  renderConcurrency,
} from './material-sync-ui.mjs';
const kinds = {
  all: '全部',
  document: '文档',
  chat: '群聊',
  meeting: '会议纪要',
  manual: '人工材料',
};
const local = value =>
  value
    ? new Date(Date.parse(value) + 8 * 3600000)
        .toISOString()
        .slice(0, -1)
        .replace(/\.000$/, '')
        .replace(/T(\d\d:\d\d):00$/, 'T$1')
    : '';
const time = value => (value ? date(value) : '待核对');
const readiness = value =>
  ({
    acquired: '已获取',
    unavailable: '未获取',
    not_requested: '未配置获取',
    unknown: '待核对',
    absent: '飞书本次未提供',
  })[value] || '待核对';
const span = range =>
  range?.from && range?.to
    ? `${local(range.from).replace('T', ' ')} 至 ${local(range.to).replace('T', ' ')} 前（北京时间）`
    : '范围待核对';
const KNOWLEDGE_PAGE_SIZE = 40;
const EXTRACTION_STATUS_FILTERS = [
  ['all', '全部状态'],
  ['pending', '未提炼或有新版'],
  ['unextracted', '仅未提炼'],
  ['extracted', '已提炼'],
];

export function materialScaleCounts(item = {}) {
  const blockCount = Number(item.blockCount ?? item.versions?.[0]?.blocks) || 0;
  const imageCount = Number(item.imageCount) || 0;
  return { blockCount, imageCount, oversized: blockCount > 800 || imageCount > 30 };
}

export function materialScaleText(item = {}) {
  if (item.kind === 'chat') return '';
  const { blockCount, imageCount } = materialScaleCounts(item);
  return [blockCount > 0 ? `共 ${blockCount} 段` : '', imageCount > 0 ? `${imageCount} 张图` : '']
    .filter(Boolean)
    .join(' · ');
}

export function materialExtractionBadges(item = {}) {
  const badges = [];
  if (item.extractionStatus === 'extracted') {
    const claims =
      Number(item.publishedClaimCount) > 0 ? ` · 已产出 ${e(item.publishedClaimCount)} 条` : '';
    badges.push(`<span class="badge is-success">当前版已提炼${claims}</span>`);
  } else if (item.extractionStatus === 'updated') {
    badges.push('<span class="badge is-warning">有新版待提炼</span>');
  } else if (item.extractionStatus === 'unextracted') {
    badges.push('<span class="badge">未提炼</span>');
  }
  if (materialScaleCounts(item).oversized) {
    badges.push('<span class="badge is-warning">篇幅较大</span>');
  }
  if (item.pausedRunId) {
    badges.push('<span class="badge is-warning">已有暂停进度</span>');
  }
  return badges.join(' ');
}

export function filterExtractionItems(items = [], statusFilter = 'all') {
  if (!statusFilter || statusFilter === 'all') return items;
  if (!items.some(item => item?.extractionStatus)) return items;
  const isEmptyChat = item =>
    item?.kind === 'chat' && item?.eligible === false && Number(item?.blockCount || 0) === 0;
  if (statusFilter === 'pending')
    return items.filter(
      item =>
        !isEmptyChat(item) &&
        (!item.extractionStatus ||
          item.extractionStatus === 'unextracted' ||
          item.extractionStatus === 'updated')
    );
  if (statusFilter === 'unextracted')
    return items.filter(
      item =>
        !isEmptyChat(item) && (!item.extractionStatus || item.extractionStatus === 'unextracted')
    );
  if (statusFilter === 'extracted')
    return items.filter(item => item.extractionStatus === 'extracted');
  return items;
}

export function knowledgeRows(
  items = [],
  { query = '', selectedIds = [], page = 0, pageSize = KNOWLEDGE_PAGE_SIZE, loading = false } = {}
) {
  if (loading) return '<p role="status">正在读取已发布知识…</p>';
  const keyword = String(query || '')
    .trim()
    .toLowerCase();
  const matches = (items || []).filter(
    item => !keyword || `${item.name || ''} ${item.text || ''}`.toLowerCase().includes(keyword)
  );
  if (!matches.length)
    return '<p class="empty">没有可选择的已发布知识。请先提炼并确认知识，或调整关键词。</p>';
  const selectedSet = selectedIds instanceof Set ? selectedIds : new Set(selectedIds);
  const totalPages = Math.max(1, Math.ceil(matches.length / pageSize));
  const currentPage = Math.min(Math.max(0, Number(page) || 0), totalPages - 1);
  const slice = matches.slice(currentPage * pageSize, (currentPage + 1) * pageSize);
  const rowsHtml = slice
    .map(
      item =>
        `<label class="agent-knowledge-choice"><input type="checkbox" data-knowledge-select="${e(item.id)}" ${selectedSet.has(item.id) ? 'checked' : ''}><span><strong>${e(item.name)}</strong><small>${e(item.text)}</small></span></label>`
    )
    .join('');
  const footerHtml = `<div class="list-footer" data-knowledge-pagination><span class="small muted">第 ${currentPage + 1}/${totalPages} 页（共 ${matches.length} 条，已选 ${selectedSet.size} 条）</span><div class="pagination"><button type="button" data-extract="knowledge-prev" ${currentPage <= 0 ? 'disabled' : ''}>上一页</button><button type="button" data-extract="knowledge-next" ${currentPage >= totalPages - 1 ? 'disabled' : ''}>下一页</button></div></div>`;
  return rowsHtml + footerHtml;
}

export async function resolveSavedMaterials(api, ontology, ids) {
  const unique = [...new Set(ids)],
    items = [];
  const path = '/api/ontology/materials/resolve?' + new URLSearchParams({ ontology });
  for (let start = 0; start < unique.length; start += 100) {
    const page = await api(path, { ids: unique.slice(start, start + 100) });
    items.push(...page.items);
  }
  return items;
}

/** Both entry points use this dialog; selection is independent of the visible page. */
export function createExtractionDialog({
  modal,
  api,
  getOntologies,
  getOntology,
  onCreated,
  resolveMaterials,
  savedRecords = false,
  progressHint = '在「Agent 管理 → 执行记录」查看进度并审核待确认候选。',
}) {
  let draft = null,
    returnFocus = null,
    serial = 0,
    onBack = null,
    knowledgeSerial = 0,
    fromSelection = false;
  let pickerOpen = true,
    selectionSerial = 0,
    recordPicker = false;
  const modeParams = () => (recordPicker ? { records: 'all' } : {});
  const editingRanges = new Set();
  const key = 'luli:extraction-draft:v1';
  const remember = () => {
    if (draft && !fromSelection)
      try {
        sessionStorage.setItem(
          key,
          JSON.stringify({ ...draft, agents: undefined, items: [], selected: [...draft.selected] })
        );
      } catch {}
  };
  const dirty = () => {
    if (draft) {
      draft.requestId = null;
      const confirmation = modal.querySelector('[name="confirmSourceScope"]');
      if (confirmation) confirmation.checked = false;
      remember();
    }
  };
  function close(saved = false) {
    if (!draft || draft.busy) return;
    if (!fromSelection) {
      if (!saved) remember();
      else sessionStorage.removeItem(key);
    }
    fromSelection = false;
    draft = null;
    serial++;
    knowledgeSerial++;
    modal.close();
    modal.classList.remove(
      'extraction-dialog',
      'extraction-from-selection',
      'extraction-orchestration'
    );
    returnFocus?.focus?.();
  }
  function metadata(item) {
    const scale = materialScaleText(item);
    const scalePart = scale ? ` · ${e(scale)}` : '';
    if (item.kind === 'document')
      return `修改 ${time(item.revisedAt)} · 获取 ${time(item.fetchedAt)}${scalePart}${item.snapshotId ? '' : `<span class="row-summary">${item.versions?.length ?? 0} 份可用原文快照 · 本次固定使用最新可用内容</span>`}`;
    if (item.kind === 'chat')
      return `允许时间范围 ${e(span(item.range))}<span class="row-summary">已获取 ${item.messages ?? '待核对'} 条消息${item.gaps?.length ? ' · 部分时段未获取' : ''}</span>`;
    if (item.kind === 'meeting')
      return `会议 ${time(item.meeting?.time)}${scalePart}<span class="row-summary">文字稿：${readiness(item.meeting?.transcript)} · 录音：${readiness(item.meeting?.recording)}</span>`;
    return `来源 ${e(item.url ? '外部材料' : '手工提供')} · 获取 ${time(item.fetchedAt)}${scalePart}<span class="row-summary">${item.eligible ? '原文可提炼' : e(item.reason)}</span>`;
  }
  function rangeError(item) {
    if (item.kind !== 'chat' || !item.eligible) return '';
    const start = Date.parse(item.range?.from),
      end = Date.parse(item.range?.to);
    if (!Number.isFinite(start) || !Number.isFinite(end)) return '请填全群聊的起止时间。';
    if (start >= end) return '结束时间须晚于开始时间。';
    if (start < Date.parse(item.rangeLimits?.from) || end > Date.parse(item.rangeLimits?.to))
      return '所选时段超出了已保存的记录范围。';
    return '';
  }
  function keepBounds(item) {
    return fromSelection && item.kind === 'chat' && item.range
      ? { ...item, rangeLimits: { ...item.range } }
      : item;
  }
  function rangeEditor(item, range, bounded = false) {
    const limits =
      bounded && item.rangeLimits
        ? ` min="${local(item.rangeLimits.from)}" max="${local(item.rangeLimits.to)}"`
        : '';
    return `<div class="extraction-range"><label>本次开始（北京时间）<input type="datetime-local" step="0.001" data-extract-range="from" data-id="${e(item.id)}" value="${local(range?.from)}"${limits}></label><label>本次结束（不含）<input type="datetime-local" step="0.001" data-extract-range="to" data-id="${e(item.id)}" value="${local(range?.to)}"${limits}></label></div>`;
  }
  function scopeRow(item) {
    const id = e(item.id),
      canEdit = item.kind === 'chat' && item.eligible,
      editing = editingRanges.has(item.id);
    const version = e(kinds[item.kind]) + (item.versionLabel ? ' · ' + materialVersion(item) : '');
    const relation = !item.eligible ? e(item.reason) : item.selected ? '已关联' : '提交时关联';
    const issue = rangeError(item);
    return `<li class="scope-item" data-scope-id="${id}"${item.eligible ? '' : ' data-ineligible'}><div class="scope-item-main"><strong>${e(item.title)}</strong>
      <span class="scope-item-meta">${version} ${materialGaps(item)}<span aria-hidden="true"> · </span><span class="scope-link-state">${relation}</span></span>
      ${item.range ? `<div class="scope-time"><span data-scope-time>${e(span(item.range))}</span>${canEdit ? `<button type="button" class="inline-action" data-extract="edit-range" data-id="${id}" aria-expanded="${editing}">${editing ? '收起时段' : '调整时段'}</button>` : ''}</div>` : ''}
      ${canEdit && editing ? rangeEditor(item, item.range, true) : ''}<span class="scope-range-error" role="status"${issue ? '' : ' hidden'}>${e(issue)}</span></div>
      <button type="button" class="inline-action" data-extract="remove" data-id="${id}" aria-label="移除 ${e(item.title)}">移除</button></li>`;
  }
  function updateAction(selected) {
    refreshConcurrency(modal, draft.agents, selected.length);
    const submit = modal.querySelector('[type="submit"]');
    const unavailable = selected.some(item => item.eligible === false);
    const missingKnowledge = draft.taskType === 'maintenance' && !draft.knowledgeIds.length;
    const loading = draft.loading || draft.knowledgeLoading || draft.loadingSelection;
    if (!fromSelection) {
      submit.disabled =
        draft.busy || !selected.length || unavailable || loading || missingKnowledge;
      return;
    }
    const label = modal.querySelector('[data-scope-consent]');
    const target = getOntologies().find(o => o.id === draft.ontologyId)?.name || '';
    const adding = selected.filter(item => item.eligible && !item.selected).length;
    const scope = selected.some(item => item.kind === 'chat') ? '资料和群聊时段' : '资料';
    label.textContent = selected.length
      ? '我已核对本次使用的' +
        scope +
        (adding ? '，同意把其中 ' + adding + ' 份尚未关联的资料加入「' + target + '」。' : '。')
      : '确认本次使用的资料范围';
    const consent = modal.querySelector('[name="confirmSourceScope"]');
    consent.disabled = !selected.length;
    const issue = selected.map(rangeError).find(Boolean);
    let hint = '';
    if (loading) hint = '正在读取资料。';
    else if (unavailable) hint = '请移除不可用的资料，或更换目标本体。';
    else if (issue) hint = issue;
    else if (missingKnowledge) hint = '请选择本次要核对的知识。';
    else if (!selected.length) hint = '先选择本次使用的资料。';
    else if (!draft.instruction.trim())
      hint = draft.taskType === 'maintenance' ? '请填写核对要求。' : '请填写提炼主题。';
    else if (!consent.checked) hint = '请核对资料范围并勾选确认。';
    submit.disabled = draft.busy || !!hint;
    modal.querySelector('[data-submit-hint]').textContent = hint || progressHint;
  }
  function renderSummary() {
    const node = modal.querySelector('[data-selection-summary]');
    if (!node || !draft) return;
    const selected = [...draft.selected.values()];
    updateAction(selected);
    if (fromSelection) {
      const count = modal.querySelector('[data-picked-count]');
      count.textContent = '已选 ' + selected.length + ' 份';
      const toggle = modal.querySelector('[data-extract="toggle-picker"]');
      toggle.setAttribute('aria-expanded', String(pickerOpen));
      toggle.textContent = pickerOpen ? '收起资料库' : selected.length ? '调整资料' : '选择资料';
      node.innerHTML = selected.length
        ? `<ul class="extraction-selected scope-list">${selected.map(scopeRow).join('')}</ul>`
        : '<p class="small muted">请选择要提炼的资料。</p>';
      return;
    }
    node.innerHTML = `<div class="work-heading"><h3>已选 ${selected.length} 份资料</h3>${selected.length ? '<button type="button" class="inline-action" data-extract="clear">清空选择</button>' : ''}</div>${selected.length ? `<ul class="extraction-selected">${selected.map(item => `<li><span>${e(kinds[item.kind])} · ${e(item.title)} ${item.versionLabel ? materialVersion(item) : ''} ${materialGaps(item)}${item.range ? `<span class="row-summary">本次范围：${e(span(item.range))}</span>` : ''}${item.eligible === false ? `<span class="row-summary form-error">不可使用：${e(item.reason)}</span>` : !item.selected ? '<span class="row-summary">提交时关联到目标本体</span>' : ''}</span><button type="button" class="inline-action" data-extract="remove" data-id="${e(item.id)}" aria-label="移除 ${e(item.title)}">移除</button></li>`).join('')}</ul>` : '<p class="small muted">请勾选本次要使用的资料；未选资料不会读取。</p>'}`;
  }
  function renderList() {
    const node = modal.querySelector('[data-material-picker]');
    if (!node || !draft) return;
    node.hidden = fromSelection && !pickerOpen;
    if (node.hidden) {
      node.replaceChildren();
      renderSummary();
      return;
    }
    const page = draft.page || { counts: {}, total: 0, nextOffset: null };
    if (!node.querySelector('.extraction-search')) {
      node.innerHTML = `<nav class="tabs" role="tablist" aria-label="提炼资料类型">${Object.entries(
        kinds
      )
        .map(
          ([kind, label]) =>
            `<button type="button" class="tab" role="tab" data-extract="kind" data-kind="${kind}">${label} <span></span></button>`
        )
        .join(
          ''
        )}</nav><div class="extraction-search"><label for="extraction-query">查找资料</label>${searchInput({ id: 'extraction-query', name: 'materialQuery', value: draft.q, placeholder: '标题或摘要', label: '查找资料' })}<button type="button" class="query-action" data-extract="search">查找</button><select name="extractionFilter" aria-label="提炼状态">${EXTRACTION_STATUS_FILTERS.map(([val, label]) => `<option value="${val}" ${(draft.extractionFilter || 'all') === val ? 'selected' : ''}>${label}</option>`).join('')}</select><span class="small muted">切换类型或翻页会保留选择</span></div><div class="extraction-table table-wrap"></div><footer class="list-footer"></footer>`;
    } else {
      const statusSelect = node.querySelector('[name="extractionFilter"]');
      if (statusSelect) statusSelect.value = draft.extractionFilter || 'all';
    }
    for (const tab of node.querySelectorAll('[data-extract="kind"]')) {
      const kind = tab.dataset.kind,
        active = kind === draft.kind;
      tab.classList.toggle('active', active);
      tab.setAttribute('aria-selected', String(active));
      tab.tabIndex = active ? 0 : -1;
      tab.querySelector('span').textContent =
        kind === 'all'
          ? Object.values(page.counts).reduce((a, b) => a + b, 0)
          : page.counts[kind] || 0;
    }
    const visibleItems = filterExtractionItems(draft.items, draft.extractionFilter);
    const table = node.querySelector('.extraction-table');
    table.setAttribute('aria-busy', String(draft.loading));
    table.innerHTML = `<table class="data-table"><thead><tr><th scope="col">选择</th><th scope="col">资料标题</th><th scope="col">版本</th><th scope="col">完整性</th><th scope="col">原文与本次范围</th></tr></thead><tbody>${
      draft.loading
        ? '<tr><td colspan="5"><p role="status">正在读取资料…</p></td></tr>'
        : visibleItems
            .map(item => {
              const checked = draft.selected.has(item.id),
                range = draft.selected.get(item.id)?.range || item.range,
                badges = materialExtractionBadges(item);
              return `<tr><td><input type="checkbox" data-extract-select="${e(item.id)}" aria-label="选择 ${e(item.title)}" ${checked ? 'checked' : ''} ${item.eligible ? '' : 'disabled'}></td><td><span class="list-name">${e(item.title)}</span><span class="row-summary">${e(kinds[item.kind])}${item.selected ? ' · 已关联本体' : ''}</span>${badges ? `<div class="record-tags">${badges}</div>` : ''}${!item.eligible ? `<div class="record-tags"><span class="badge is-error">不可选择</span><span class="small muted">${e(item.reason)}</span></div>` : ''}</td><td>${materialVersion(item)}</td><td>${materialGaps(item) || '—'}</td><td>${metadata(item)}${!fromSelection && item.kind === 'chat' && checked ? rangeEditor(item, range) : ''}</td></tr>`;
            })
            .join('') ||
          '<tr><td colspan="5"><div class="empty">没有符合条件的资料。可以切换类型或调整关键词。</div></td></tr>'
    }</tbody></table>`;
    node.querySelector('.list-footer').innerHTML =
      `<span class="small muted">${page.total} 份资料 · 第 ${Math.floor(draft.offset / 20) + 1} 页</span><div class="pagination"><button type="button" data-extract="prev" ${draft.offset === 0 || draft.loading ? 'disabled' : ''}>上一页</button><button type="button" data-extract="next" ${page.nextOffset === null || draft.loading ? 'disabled' : ''}>下一页</button></div>`;
    renderSummary();
  }
  function renderKnowledge() {
    const node = modal.querySelector('[data-knowledge-picker]');
    if (!node || !draft) return;
    node.hidden = draft.taskType !== 'maintenance';
    if (node.hidden) return;
    const keyword = String(draft.knowledgeQuery || '')
      .trim()
      .toLowerCase();
    const matchCount = (draft.knowledge || []).filter(
      item => !keyword || `${item.name || ''} ${item.text || ''}`.toLowerCase().includes(keyword)
    ).length;
    const maxPage = Math.max(0, Math.ceil(matchCount / KNOWLEDGE_PAGE_SIZE) - 1);
    draft.knowledgePage = Math.min(Math.max(0, Number(draft.knowledgePage) || 0), maxPage);
    if (!node.querySelector('.extraction-search')) {
      node.innerHTML = `<div class="work-heading"><h3>本次核对的知识</h3><span class="small muted" data-knowledge-count></span></div><p class="small muted">勾选知识后带入可用依据，可在下方调整本次资料。</p><div class="extraction-search"><label for="knowledge-query">查找知识</label>${searchInput({ id: 'knowledge-query', value: draft.knowledgeQuery || '', placeholder: '知识名称或正文', label: '查找知识' })}<button type="button" class="query-action" data-extract="knowledge-search">查找</button><button type="button" class="inline-action" data-extract="knowledge-reload">重新读取</button></div><div class="agent-knowledge-options"></div>`;
    }
    node.querySelector('[data-knowledge-count]').textContent =
      `已选 ${draft.knowledgeIds.length} 条`;
    node.querySelector('.agent-knowledge-options').innerHTML = knowledgeRows(draft.knowledge, {
      query: draft.knowledgeQuery,
      selectedIds: draft.knowledgeIds,
      page: draft.knowledgePage,
      pageSize: KNOWLEDGE_PAGE_SIZE,
      loading: draft.knowledgeLoading,
    });
  }
  async function fetchKnowledge() {
    if (!draft || draft.taskType !== 'maintenance') return;
    const version = ++knowledgeSerial;
    draft.knowledgeLoading = true;
    renderKnowledge();
    renderSummary();
    try {
      const data = await api(
        '/api/workspace/knowledge-options?ontology=' + encodeURIComponent(draft.ontologyId)
      );
      if (version !== knowledgeSerial || !draft) return;
      draft.knowledge = data.records.filter(
        r => r.kind === 'claim' && r.ontologyId === draft.ontologyId
      );
      draft.knowledgeGeneration = data.publication.generation;
      draft.knowledgeIds = draft.knowledgeIds.filter(id => draft.knowledge.some(r => r.id === id));
      draft.knowledgeLoading = false;
      renderKnowledge();
      renderSummary();
      remember();
    } catch (error) {
      if (version === knowledgeSerial && draft) {
        draft.knowledgeLoading = false;
        draft.knowledge = [];
        draft.knowledgeIds = [];
        renderKnowledge();
        renderSummary();
        showError(error);
      }
    }
  }
  async function includeEvidence(id) {
    const item = draft.knowledge.find(r => r.id === id),
      sourceIds = new Set((item?.evidence || []).map(v => v.sourceId));
    if (!sourceIds.size) return;
    const activeDraft = draft,
      ontologyId = draft.ontologyId;
    let offset = 0;
    if (recordPicker && resolveMaterials) {
      const ids = item.evidence
        .filter(ref => ref.sourceId && ref.snapshotId)
        .map(ref => ref.sourceId + '~' + ref.snapshotId);
      const rows = await resolveMaterials(ontologyId, ids);
      if (
        draft !== activeDraft ||
        draft.ontologyId !== ontologyId ||
        !draft.knowledgeIds.includes(id)
      )
        return;
      for (const material of rows)
        if (material.eligible && !draft.selected.has(material.id))
          draft.selected.set(material.id, keepBounds(material));
      dirty();
      renderList();
      return;
    }
    do {
      const page = await api(
        '/api/ontology/materials?' +
          new URLSearchParams({ ontology: ontologyId, offset, limit: 100, ...modeParams() })
      );
      if (
        draft !== activeDraft ||
        draft.ontologyId !== ontologyId ||
        !draft.knowledgeIds.includes(id)
      )
        return;
      for (const material of page.items)
        if (
          sourceIds.has(material.sourceId || material.id) &&
          (!material.snapshotId ||
            item.evidence.some(
              e => e.sourceId === material.sourceId && e.snapshotId === material.snapshotId
            )) &&
          material.eligible &&
          !draft.selected.has(material.id)
        )
          draft.selected.set(material.id, keepBounds(material));
      offset = page.nextOffset;
    } while (offset !== null);
    dirty();
    renderList();
  }
  async function fetchPage() {
    const version = ++serial;
    draft.loading = true;
    renderList();
    try {
      const page = await api(
        '/api/ontology/materials?' +
          new URLSearchParams({
            ontology: draft.ontologyId,
            kind: draft.kind,
            q: draft.q,
            offset: draft.offset,
            limit: 20,
            ...(draft.extractionFilter && draft.extractionFilter !== 'all'
              ? { extractionStatus: draft.extractionFilter }
              : {}),
            ...modeParams(),
          })
      );
      if (version !== serial || !draft) return;
      draft.page = page;
      draft.generation = page.generation;
      draft.items = page.items;
      draft.loading = false;
      renderList();
      remember();
    } catch (error) {
      if (version === serial && draft) {
        draft.loading = false;
        renderList();
        showError(error);
      }
    }
  }
  function showError(error) {
    const node = modal.querySelector('.form-error[role="alert"]');
    if (node) {
      node.hidden = false;
      node.textContent = error.message;
      node.tabIndex = -1;
      node.focus();
    }
  }
  function render() {
    modal.classList.toggle('extraction-orchestration', !onBack);
    const scope = fromSelection
      ? `<section class="scope-workspace" aria-labelledby="scope-heading"><div class="work-heading scope-heading"><h3 id="scope-heading">本次资料 <span data-picked-count aria-live="polite"></span></h3><button type="button" class="inline-action" data-extract="toggle-picker" aria-controls="extraction-catalog"></button></div><div data-selection-summary></div><div id="extraction-catalog" class="extraction-picker" data-material-picker></div></section>`
      : '<fieldset class="extraction-picker"><legend>本次资料</legend><div data-material-picker></div></fieldset><section class="extraction-confirm" data-selection-summary aria-live="polite"></section>';
    modal.innerHTML = `<header class="modal-head"><h2 id="extraction-title">${draft.taskType === 'maintenance' ? '核对已有知识' : '提炼业务知识'}</h2><button type="button" class="icon-only dialog-close" data-extract="close" aria-label="关闭对话框">${icon('close')}</button></header><form id="extraction-form"><div class="modal-body">${onBack ? taskSteps(2) : ''}<p class="scope" data-publication-hint role="status">${e(draft.publicationHint || '正在读取发布设置…')}</p><div class="field-pair"><div class="fields"><label class="field"><span>目标本体</span><select name="ontologyId">${getOntologies()
      .map(
        item =>
          `<option value="${e(item.id)}" ${item.id === draft.ontologyId ? 'selected' : ''}>${e(item.name)}</option>`
      )
      .join(
        ''
      )}</select></label>${onBack ? '' : `<label class="field"><span>任务类型</span><select name="taskType"><option value="extract" ${draft.taskType === 'extract' ? 'selected' : ''}>提炼业务知识</option><option value="maintenance" ${draft.taskType === 'maintenance' ? 'selected' : ''}>核对已有知识</option></select></label>`}</div><label class="field"><span data-instruction-label>${fromSelection ? (draft.taskType === 'maintenance' ? '核对要求' : '提炼主题') : '本次选题与要求'}</span><textarea name="instruction" required rows="2" placeholder="${fromSelection ? '例如，整理大促期间的备货规则和交接责任' : '这次希望提炼什么问题、主题或业务规则？'}">${e(draft.instruction)}</textarea></label></div><section class="agent-task-basis" data-knowledge-picker></section>${scope}<div class="extraction-options-group">${renderConcurrency({ agents: draft.agents, mode: draft.concurrencyMode, itemCount: draft.selected.size })}<div class="orchestration-key"><span>综述更新</span><label class="checkbox"><input type="checkbox" name="updateOverview"${draft.updateOverview ? ' checked' : ''}><span>本次提炼并发布完成后，顺带自动更新业务综述</span></label></div></div><p class="form-error" role="alert" hidden></p></div><footer class="extraction-footer"><label class="checkbox"><input type="checkbox" name="forceFullRecheck"${draft.force ? ' checked' : ''}><span>重新全量核对已提炼过的无变化段落</span></label><label class="checkbox"><input type="checkbox" name="confirmSourceScope" required><span data-scope-consent>我已核对本次使用的资料和时段，同意把尚未关联的资料加入目标本体。</span></label><div class="form-actions extraction-submit-row"><span class="small muted" data-submit-hint>${e(progressHint)}</span>${onBack ? '<button type="button" data-extract="back">上一步</button>' : '<button type="button" data-extract="close">取消</button>'}<button type="submit" class="primary">生成候选</button></div></footer></form>`;
    modal.setAttribute('aria-labelledby', 'extraction-title');
    renderList();
    renderKnowledge();
  }
  // An explicit entry selection replaces saved drafts. Resolve by record ID across the whole catalog.
  async function refreshSelected(ontologyId, ids, previous = new Map()) {
    const unique = [...new Set(ids)],
      current = draft,
      version = ++selectionSerial;
    current.loadingSelection = true;
    let rows;
    try {
      rows = unique.length ? await resolveMaterials(ontologyId, unique) : [];
    } catch (error) {
      if (current !== draft || version !== selectionSerial) return;
      rows = [];
      showError(error);
    }
    if (current !== draft || version !== selectionSerial) return;
    const items = new Map(rows.map(item => [item.id, item]));
    const next = new Map();
    for (const id of unique) {
      const raw = items.get(id),
        fresh = raw && keepBounds(raw),
        old = previous.get(id);
      if (!fresh) {
        next.set(id, {
          id,
          title: old?.title || '不可用的材料',
          kind: old?.kind || 'manual',
          eligible: false,
          reason: '当前本体无法使用这条记录',
        });
        continue;
      }
      // Keep a range the user narrowed even if the destination changes; validate it before queuing.
      next.set(
        id,
        old?.range && fresh.kind === 'chat' ? { ...fresh, range: { ...old.range } } : fresh
      );
    }
    draft.selected = next;
    draft.loadingSelection = false;
    if (!next.size) pickerOpen = true;
    renderList();
  }
  async function readPublicationPolicy() {
    const current = draft,
      id = current.ontologyId;
    const hint = modal.querySelector('[data-publication-hint]');
    current.publicationHint = '正在读取发布设置…';
    if (hint) hint.textContent = current.publicationHint;
    let value;
    try {
      const policy = await api(
        '/api/ontology/publication-policy?ontology=' + encodeURIComponent(id)
      );
      value = policy.enabled
        ? '独立审查通过的普通事实和对象可自动发布。业务分歧、人工维护内容及结构或任职变化仍需人工确认。'
        : '独立审查通过后，由你确认发布。';
    } catch {
      value = '发布设置暂时无法读取，处理方式以目标本体当前设置为准。';
    }
    if (draft !== current || draft.ontologyId !== id) return;
    current.publicationHint = value;
    const node = modal.querySelector('[data-publication-hint]');
    if (node) node.textContent = value;
  }
  async function open({
    kind = 'all',
    sourceId,
    sourceIds,
    ontologyId,
    taskType = 'extract',
    agents,
    onBack: back = null,
    returnFocus: focus = null,
  } = {}) {
    if (draft) return;
    returnFocus = focus || document.activeElement;
    onBack = back;
    fromSelection = Array.isArray(sourceIds) && typeof resolveMaterials === 'function';
    let saved;
    if (!fromSelection)
      try {
        saved = JSON.parse(sessionStorage.getItem(key) || 'null');
      } catch {}
    const ontologies = getOntologies();
    if (!ontologies.length) throw Error('请先新建本体，再选择资料提炼业务知识');
    draft = {
      ontologyId: ontologies.some(o => o.id === ontologyId)
        ? ontologyId
        : ontologies.find(o => o.id === getOntology())?.id || ontologies[0].id,
      concurrencyMode: 'auto',
      kind,
      taskType,
      q: '',
      extractionFilter: 'all',
      offset: 0,
      selected: new Map(),
      items: [],
      instruction: '',
      force: false,
      loading: false,
      requestId: null,
      knowledgeIds: [],
      knowledge: [],
      knowledgeQuery: '',
      knowledgePage: 0,
      knowledgeLoading: false,
      busy: false,
    };
    if (saved && ontologies.some(v => v.id === saved.ontologyId) && saved.taskType === taskType) {
      draft = {
        ...draft,
        ...saved,
        kind,
        items: [],
        offset: 0,
        selected: new Map(saved.selected || []),
        loading: false,
        busy: false,
        knowledgeLoading: false,
      };
    }
    draft.agents = agents || [];
    recordPicker =
      savedRecords && (fromSelection || ![...draft.selected.values()].some(v => !v.snapshotId));
    draft.loadingSelection = fromSelection && !!sourceIds.length;
    pickerOpen = !fromSelection || !sourceIds.length;
    editingRanges.clear();
    modal.classList.toggle('extraction-from-selection', fromSelection);
    modal.classList.add('extraction-dialog');
    render();
    if (!modal.open) modal.showModal();
    const openedDraft = draft;
    modal
      .querySelector(
        fromSelection && pickerOpen ? '[name="materialQuery"]' : '[name="instruction"]'
      )
      ?.focus();
    await Promise.all([
      readPublicationPolicy(),
      fetchPage(),
      fetchKnowledge(),
      fromSelection ? refreshSelected(draft.ontologyId, sourceIds) : null,
      agents?.length
        ? null
        : readAgentDirectory(api)
            .then(directory => {
              if (draft !== openedDraft || !directory) return;
              draft.agents = directory.agents || [];
              const control = modal.querySelector('[data-concurrency-options]');
              if (control)
                control.outerHTML = renderConcurrency({
                  agents: draft.agents,
                  mode: draft.concurrencyMode,
                  itemCount: draft.selected.size,
                });
            })
            .catch(() => {}),
    ]);
    if (draft === openedDraft && sourceId && !fromSelection) {
      const item = draft.items.find(v => v.id === sourceId || v.sourceId === sourceId);
      if (item?.eligible) {
        draft.selected.set(item.id, item);
        renderList();
      }
    }
  }
  modal.addEventListener('click', async event => {
    const button = event.target.closest('[data-extract]');
    if (!draft || draft.busy || !button) return;
    const action = button.dataset.extract;
    if (action === 'close') {
      close();
      return;
    }
    if (action === 'back') {
      const back = onBack;
      close();
      await back?.();
      return;
    }
    if (action === 'knowledge-search') {
      draft.knowledgeQuery = modal.querySelector('#knowledge-query').value.trim();
      draft.knowledgePage = 0;
      renderKnowledge();
      return;
    }
    if (action === 'knowledge-prev' || action === 'knowledge-next') {
      draft.knowledgePage = Math.max(
        0,
        (draft.knowledgePage || 0) + (action === 'knowledge-next' ? 1 : -1)
      );
      renderKnowledge();
      return;
    }
    if (action === 'knowledge-reload') {
      dirty();
      draft.knowledgePage = 0;
      await fetchKnowledge();
      return;
    }
    if (action === 'toggle-picker') {
      pickerOpen = !pickerOpen;
      renderList();
      if (pickerOpen) modal.querySelector('[name="materialQuery"]')?.focus();
      return;
    }
    if (action === 'edit-range') {
      const id = button.dataset.id;
      if (editingRanges.has(id)) editingRanges.delete(id);
      else editingRanges.add(id);
      renderSummary();
      const row = modal.querySelector('[data-scope-id="' + CSS.escape(id) + '"]');
      row
        ?.querySelector(
          editingRanges.has(id) ? '[data-extract-range="from"]' : '[data-extract="edit-range"]'
        )
        ?.focus({ preventScroll: true });
      return;
    }
    if (action === 'remove') {
      const id = button.dataset.id,
        index = [...draft.selected.keys()].indexOf(id);
      draft.selected.delete(id);
      editingRanges.delete(id);
      if (fromSelection && !draft.selected.size) pickerOpen = true;
      dirty();
      renderList();
      if (fromSelection) {
        const remaining = modal.querySelectorAll('[data-extract="remove"]');
        (
          remaining[Math.min(index, remaining.length - 1)] ||
          modal.querySelector('[name="materialQuery"]')
        )?.focus({ preventScroll: true });
      }
      return;
    }
    if (action === 'clear') {
      draft.selected.clear();
      dirty();
      renderList();
      return;
    }
    if (action === 'kind') {
      draft.kind = button.dataset.kind;
      draft.offset = 0;
      button.focus();
      await fetchPage();
      return;
    }
    if (action === 'search') {
      const input = modal.querySelector('[name="materialQuery"]');
      draft.q = input.value.trim();
      draft.offset = 0;
      input.focus();
    }
    if (action === 'prev') draft.offset = Math.max(0, draft.offset - 20);
    if (action === 'next') draft.offset = draft.page.nextOffset;
    await fetchPage();
  });
  modal.addEventListener('input', event => {
    if (draft && event.target.name === 'instruction') {
      draft.instruction = event.target.value;
      dirty();
      if (fromSelection) updateAction([...draft.selected.values()]);
    }
  });
  modal.addEventListener('change', async event => {
    if (!draft || draft.busy) return;
    const node = event.target;
    if (node.name === 'concurrencyMode') {
      draft.concurrencyMode = node.value;
      draft.requestId = null;
      remember();
      refreshConcurrency(modal, draft.agents, draft.selected.size);
      return;
    }
    if (node.name === 'updateOverview') {
      draft.updateOverview = node.checked;
      draft.requestId = null;
      remember();
      return;
    }
    if (node.name === 'forceFullRecheck') {
      draft.force = node.checked;
      draft.requestId = null;
      remember();
      return;
    }
    if (node.name === 'extractionFilter') {
      draft.extractionFilter = node.value || 'all';
      draft.offset = 0;
      await fetchPage();
      return;
    }
    if (fromSelection && node.name === 'confirmSourceScope') {
      updateAction([...draft.selected.values()]);
      return;
    }
    if (node.dataset.knowledgeSelect) {
      const id = node.dataset.knowledgeSelect;
      draft.knowledgeIds = node.checked
        ? [...draft.knowledgeIds, id]
        : draft.knowledgeIds.filter(v => v !== id);
      dirty();
      renderKnowledge();
      renderSummary();
      modal
        .querySelector(`[data-knowledge-select="${CSS.escape(id)}"]`)
        ?.focus({ preventScroll: true });
      if (node.checked)
        try {
          await includeEvidence(id);
        } catch (error) {
          showError(error);
        }
      return;
    }
    if (node.dataset.extractSelect) {
      const item = draft.items.find(v => v.id === node.dataset.extractSelect);
      if (item?.eligible) {
        if (node.checked) draft.selected.set(item.id, keepBounds(item));
        else {
          draft.selected.delete(item.id);
          editingRanges.delete(item.id);
        }
        dirty();
        renderList();
        modal
          .querySelector(`[data-extract-select="${CSS.escape(item.id)}"]`)
          ?.focus({ preventScroll: true });
      }
    }
    if (node.dataset.extractRange) {
      const item = draft.selected.get(node.dataset.id);
      if (item) {
        const range = {
          ...item.range,
          [node.dataset.extractRange]: node.value
            ? new Date(
                node.value + (node.value.length === 16 ? ':00' : '') + '+08:00'
              ).toISOString()
            : '',
        };
        const updated = { ...item, range };
        draft.selected.set(item.id, updated);
        dirty();
        if (fromSelection) {
          const row = node.closest('[data-scope-id]'),
            error = row.querySelector('.scope-range-error');
          row.querySelector('[data-scope-time]').textContent = span(range);
          error.textContent = rangeError(updated);
          error.hidden = !error.textContent;
          updateAction([...draft.selected.values()]);
        } else renderSummary();
      }
    }
    if (node.name === 'taskType') {
      draft.taskType = node.value;
      if (fromSelection)
        modal.querySelector('[data-instruction-label]').textContent =
          node.value === 'maintenance' ? '核对要求' : '提炼主题';
      modal.querySelector('#extraction-title').textContent =
        node.value === 'maintenance' ? '核对已有知识' : '提炼业务知识';
      dirty();
      renderKnowledge();
      await fetchKnowledge();
      renderSummary();
    }
    if (node.name === 'ontologyId') {
      draft.ontologyId = node.value;
      const prior = new Map(draft.selected);
      if (!fromSelection) draft.selected.clear();
      draft.knowledgeIds = [];
      draft.offset = 0;
      dirty();
      await Promise.all([
        readPublicationPolicy(),
        fetchPage(),
        fetchKnowledge(),
        fromSelection ? refreshSelected(node.value, prior.keys(), prior) : null,
      ]);
    }
  });
  modal.addEventListener('keydown', event => {
    if (!draft || isComposingKey(event)) return;
    trapDialogFocus(modal, event);
    if (event.target.id === 'knowledge-query' && event.key === 'Enter') {
      event.preventDefault();
      modal.querySelector('[data-extract="knowledge-search"]').click();
    }
    if (event.target.name === 'materialQuery' && event.key === 'Enter') {
      event.preventDefault();
      modal.querySelector('[data-extract="search"]').click();
    }
    if (
      event.target.matches('[role="tab"]') &&
      ['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)
    ) {
      event.preventDefault();
      const tabs = [...modal.querySelectorAll('[role="tab"]')],
        index = tabs.indexOf(event.target),
        next =
          event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? tabs.length - 1
              : (index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
      tabs[next].click();
    }
  });
  modal.addEventListener('cancel', event => {
    if (draft) {
      event.preventDefault();
      close();
    }
  });
  modal.addEventListener('submit', async event => {
    if (!draft || event.target.id !== 'extraction-form') return;
    event.preventDefault();
    if (draft.busy || draft.loadingSelection || draft.loading) return;
    const formData = new FormData(event.target),
      confirmSourceScope = formData.has('confirmSourceScope'),
      force = formData.has('forceFullRecheck'),
      submit = modal.querySelector('[type="submit"]');
    submit.disabled = true;
    const errorNode = modal.querySelector('.form-error[role="alert"]');
    if (errorNode) {
      errorNode.textContent = '';
      errorNode.hidden = true;
    }
    try {
      if (!draft.instruction.trim()) throw Error('请填写本次要提炼的主题或业务问题');
      if (!draft.selected.size) throw Error('请至少选择一份资料');
      if ([...draft.selected.values()].some(item => item.eligible === false))
        throw Error('请移除不可用的资料或切换目标本体');
      if (draft.taskType === 'maintenance' && !draft.knowledgeIds.length)
        throw Error('请选择本次需要核对的知识');
      const materialSelection = [...draft.selected.values()].map(item => ({
        sourceId: item.sourceId || item.id,
        ...(item.snapshotId ? { snapshotId: item.snapshotId } : {}),
        versionToken: item.versionToken,
        ...(item.kind === 'chat' && item.range ? { range: item.range } : {}),
      }));
      if (
        materialSelection.some(
          item =>
            item.range &&
            (!Number.isFinite(Date.parse(item.range.from)) ||
              !Number.isFinite(Date.parse(item.range.to)) ||
              Date.parse(item.range.from) >= Date.parse(item.range.to))
        )
      )
        throw Error('请填全群聊的起止时间。结束时间须晚于开始时间。');
      draft.requestId ||= crypto.randomUUID();
      draft.busy = true;
      remember();
      modal
        .querySelectorAll('input,textarea,select,button')
        .forEach(node => (node.disabled = true));
      const result = await api('/api/agent/run', {
        ontologyId: draft.ontologyId,
        taskType: draft.taskType,
        instruction: draft.instruction,
        materialSelection,
        concurrencyMode: draft.concurrencyMode || 'auto',
        updateOverview: Boolean(draft.updateOverview),
        confirmSourceScope,
        expectedGeneration: draft.generation,
        ...(draft.taskType === 'maintenance'
          ? { knowledgeIds: draft.knowledgeIds, knowledgeGeneration: draft.knowledgeGeneration }
          : {}),
        requestId: draft.requestId,
        force,
      });
      const ontologyId = draft.ontologyId;
      draft.busy = false;
      close(true);
      await onCreated(result, ontologyId);
    } catch (error) {
      if (draft) {
        draft.busy = false;
        render();
        showError(error);
      }
    }
  });
  return { open, close, isOpen: () => !!draft };
}
