import {
  escape as e,
  icon,
  searchAttributes,
  searchInput,
  onSearchInput,
  normalizeStatus,
  trapDialogFocus,
} from '../core/ui.mjs';
import { listActions, utilityButton } from '../core/list-controls.mjs';
import { routeHash } from '../core/workbench-route.mjs';
import { documentHeadings, renderReadingMarkdown } from '../core/reading-markdown.mjs';
import { readSwrCache, writeSwrCache, invalidateSwrCache } from '../core/workspace-cache.mjs';
import { makeBrief } from './project-brief.mjs';
import {
  addTimelineRecords,
  progressSurface,
  toggleTimelineEvidence,
  toggleTimelineRecord,
} from './project-progress-view.mjs';
import {
  currentTimeline,
  isKeyProgress,
  lifecycleAction,
  lifecycleStates,
  localDay,
  progressInputs,
  recordBatchSize,
  recordTime,
  referencingProgress,
  restoreTimelineView,
  setRecordExpanded,
  supportingProgress,
  timelineLimits,
} from './project-progress.mjs';

const tabs = { overview: '项目进展', notes: '项目说明', context: '项目资料' };
const runStatusBadge = raw => {
  const st = normalizeStatus(raw);
  return `<span class="${e(st.badgeClass)}">${e(st.label)}</span>`;
};
const projectHash = (id, params = {}) =>
  routeHash({ module: 'projects', view: 'projects', ...(id ? { id } : {}), ...params });
const link = (href, label, cls = 'pd-link') =>
  `<a class="${cls}" href="${e(href)}">${e(label)}</a>`;
const action = (act, label, cls = 'secondary', extra = '') =>
  `<button type="button" data-act="${act}" class="${cls}" ${extra}>${e(label)}</button>`;
const panel = (title, content, tools = '') =>
  `<section class="pd-panel"><header class="pd-panel-heading"><h2>${e(title)}</h2>${tools}</header>${content}</section>`;
const box = (text, extra = '') => `<div class="pp-empty"><p>${e(text)}</p>${extra}</div>`;
const badge = status =>
  `<span class="badge ${status === '进行中' ? 'is-info' : ''}">${e(status)}</span>`;
const selection = (values, id) =>
  values
    .map(v => `<option value="${e(v.id)}" ${v.id === id ? 'selected' : ''}>${e(v.name)}</option>`)
    .join('');
const prefsKey = 'luli:projects:timeline:v1';
const freshPrefs = () => ({
  keyOnly: {},
  expanded: {},
  openEvidence: {},
  extraRecords: {},
  extraKeyRecords: {},
});
function readPrefs() {
  const prefs = freshPrefs();
  try {
    const saved = JSON.parse(sessionStorage.getItem(prefsKey));
    for (const k of Object.keys(prefs))
      if (saved?.[k] && typeof saved[k] === 'object') prefs[k] = saved[k];
  } catch {}
  return prefs;
}
function ownerRoute(row) {
  return row.legacy
    ? projectHash(row.id, { ontology: row.ontology, legacy: 1 })
    : projectHash(row.id);
}
const projectHref = (list, section) =>
  section === 'projects'
    ? projectHash()
    : ownerRoute(list.find(p => p.id === section) || { id: section });
function materialHref(ref) {
  return routeHash({
    module: 'materials',
    view: 'material',
    id: ref.source,
    usage: 'all',
    snapshotId: ref.version,
    blockId: ref.block,
  });
}

export function createProjects({ app, shell, isActive, navigate }) {
  app.innerHTML =
    '<div data-project-page></div><dialog id="project-dialog" aria-labelledby="project-dialog-title"></dialog>';
  const page = app.querySelector('[data-project-page]'),
    dialog = app.querySelector('dialog'),
    prefs = readPrefs();
  let list = [],
    p = null,
    route = {},
    session = '',
    options = { person: [], knowledge: [], source: [] },
    epoch = 0,
    menuEpoch = 0,
    poll,
    editor,
    dialogType = '',
    editing = null,
    baseVersion,
    baseline = null,
    pendingRequest = null,
    order = [],
    previous = [],
    busy = false,
    edited = false;
  const filters = { query: '', status: '' };
  const persist = () => {
    try {
      sessionStorage.setItem(prefsKey, JSON.stringify(prefs));
    } catch {}
  };
  const announce = text => {
    const node = page.querySelector('[data-project-message]');
    if (node) {
      node.hidden = false;
      node.textContent = text;
    }
  };
  async function api(path = '', body) {
    const response = await fetch(
      '/api/projects' + path,
      body
        ? {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Luli-Session': session },
            body: JSON.stringify(body),
          }
        : {}
    );
    const value = await response.json();
    if (!response.ok)
      throw Object.assign(Error(value.error || '操作暂未完成'), { status: response.status });
    return value;
  }
  async function refreshMenu() {
    const seq = ++menuEpoch,
      result = await api();
    if (seq !== menuEpoch) return;
    session = result.session;
    list = result.items;
    shell.setSections('projects', [
      ...list.filter(p => p.status === '进行中').map(p => [p.id, p.name]),
      ['projects', '项目列表'],
    ]);
  }
  const find = (kind, id) => options[kind].find(item => item.id === id);
  const personHref = id => routeHash({ module: 'people', view: 'person', id });
  const personLink = (id, fallbackName = '') => {
    if (!id) return '未指定';
    const who = find('person', id);
    const name = who?.name || fallbackName;
    return name ? link(personHref(id), name, 'pp-person-link') : '未指定';
  };
  const markdown = (text, prefix) =>
    renderReadingMarkdown(text, {
      prefix,
      resolvePerson: id => find('person', id) && { href: personHref(id) },
      resolveKnowledge: id => {
        const k = find('knowledge', id);
        return (
          k && {
            href: routeHash({
              module: 'ontology',
              view: 'library',
              subview: 'list',
              ontology: k.ontology,
              readingId: id,
            }),
          }
        );
      },
    });
  const currentTab = () =>
    Object.hasOwn(tabs, route.tab) ? route.tab : route.run ? 'context' : 'overview';
  function links(project) {
    const p = project,
      source = ref => {
        const material = p.materials.find(s => s.id === ref.source);
        return {
          name: ref.name || material?.name || '历史资料',
          versionLabel: ref.version ? '版本 ' + ref.version.slice(0, 8) : '',
          position: ref.position || ref.block,
          excerpt: ref.quote,
          href: materialHref(ref),
        };
      };
    return {
      source,
      markdown,
      context: event => event.context || {},
      supporting: event => supportingProgress(p, event),
      referencing: event => referencingProgress(p, event),
      person: id => {
        const who = find('person', id);
        return who && { name: who.name, link: personLink(id) };
      },
      followUp: hint =>
        hint.itemId ? link(projectHash(p.id, { item: hint.itemId }), hint.text) : e(hint.text),
      output: ref =>
        ref.removedBy || ref.unavailable
          ? e(source(ref).name) + ' · ' + (ref.removedBy ? '依据已移除' : '依据当前不可读')
          : link(materialHref(ref), source(ref).name, 'pp-output-link'),
      locate: event =>
        link(
          projectHash(p.id, { entry: event.id, from: route.entry || undefined }),
          '在时间轴中查看',
          'pp-locate'
        ),
      returnToReference: event =>
        route.entry === event.id && history.state?.projectOrigin
          ? action('return-entry', '返回引用处', 'inline-action')
          : '',
      run: id =>
        link(
          projectHash(p.id, { tab: 'context', run: id }),
          '执行记录',
          'inline-action pp-run-link'
        ),
      materials: link(projectHash(p.id, { tab: 'context' }), '选择项目资料'),
    };
  }
  function listTable() {
    const query = filters.query.trim().toLocaleLowerCase();
    const items = list.filter(
      x =>
        (!filters.status || filters.status === x.status) &&
        (x.name + ' ' + (x.goal || '') + ' ' + (x.ownerName || ''))
          .toLocaleLowerCase()
          .includes(query)
    );
    const countLabel =
      items.length === list.length
        ? `共 ${items.length} 个项目`
        : `显示 ${items.length} / ${list.length} 个项目`;
    if (!items.length)
      return (
        box(
          list.length ? '没有符合条件的项目' : '还没有项目。新建项目后，就可以记录进展。',
          list.length
            ? action('reset-filters', '清除筛选条件', 'inline-action')
            : action('new-project', '新建项目', 'secondary')
        ) + (list.length ? `<footer class="pd-count">${e(countLabel)}</footer>` : '')
      );
    return (
      '<div class="table-wrap"><table class="pd-table"><thead><tr><th>项目名称</th><th>当前进展</th><th>负责人</th><th>状态</th></tr></thead><tbody>' +
      items
        .map(
          x =>
            `<tr><td>${link(ownerRoute(x), x.name, 'pd-name')}${x.goal ? '<small>' + e(x.goal) + '</small>' : ''}</td><td>${e(x.latest || (x.legacy ? '查看历史项目记录' : '尚无进展'))}</td><td>${personLink(x.owner, x.ownerName)}</td><td>${badge(x.status)}</td></tr>`
        )
        .join('') +
      `</tbody></table></div><footer class="pd-count">${e(countLabel)}</footer>`
    );
  }
  function updateListResults() {
    const host = page.querySelector('[data-project-results]');
    if (host) host.innerHTML = listTable();
    const reset = page.querySelector('[data-act="reset-filters"]');
    if (reset && reset.closest('.pd-filterbar')) {
      reset.hidden = !filters.query.trim() && !filters.status;
    }
  }
  function listPage() {
    const from = find('source', route.fromSource);
    const hasFilter = Boolean(filters.query.trim() || filters.status);
    const sourceBox = route.fromSource
      ? panel(
          '用于项目',
          from
            ? `<div class="pd-prose"><p>${e(from.name)}</p><div class="pd-action-row">${action('new-project', '从这份资料新建项目', 'primary')}${list.some(x => !x.legacy) ? action('attach-existing', '添加到已有项目') : ''}</div></div>`
            : box('这份资料当前无法跟进。')
        )
      : '';
    return (
      '<header class="pd-head"><div class="pd-head-inner"><h1>项目列表</h1></div></header><div class="pd-body pd-list-body">' +
      sourceBox +
      '<div class="pd-filterbar workspace-filter"><div><label class="pd-filter-field">搜索项目' +
      searchInput({
        id: 'project-list-query',
        attributes: 'data-list-query',
        value: filters.query,
        placeholder: '搜索项目名称、目标或负责人',
        label: '搜索项目',
      }) +
      '</label><label class="pd-filter-field">状态<select aria-label="项目状态" data-list-status><option value="">全部状态</option>' +
      selection(
        lifecycleStates.map(id => ({ id, name: id })),
        filters.status
      ) +
      '</select></label>' +
      action('reset-filters', '重置', 'inline-action', hasFilter ? '' : 'hidden') +
      '</div>' +
      listActions({
        tools: utilityButton('刷新列表', 'refresh-list', 'refresh', 'data-act="refresh-list"'),
        secondary: list.length > 1 ? action('sort', '调整排序') : '',
        primary: action('new-project', '新建项目', 'primary'),
      }) +
      '</div><section class="pd-panel" aria-label="项目列表" data-project-results>' +
      listTable() +
      '</section></div>'
    );
  }
  function notes() {
    const owner = p.owner ? '负责人 ' + personLink(p.owner, p.ownerName) : '';
    const duty = p.dutyReference;
    const headings = p.brief ? documentHeadings(p.brief) : [];
    const outline = headings.length
      ? '<nav class="pp-outline" aria-label="项目说明目录"><h3>目录</h3>' +
        headings
          .map(
            h =>
              `<a href="#brief-${e(h.id)}" data-target="brief-${e(h.id)}" class="pp-outline-level-${Math.min(4, h.depth)}">${e(h.title)}</a>`
          )
          .join('') +
        '</nav>'
      : '';
    const docBody = p.brief
      ? `<div class="pp-sheet-inner"><article class="pp-document reading-document">${markdown(p.brief, 'brief')}</article>${outline}</div>`
      : box('可以写下目标、范围、验收条件和分工。');
    return (
      panel(
        '项目说明',
        docBody,
        '<span class="pp-doc-owner">' + owner + '</span>' + action('brief', '编辑说明')
      ) +
      panel(
        '项目分工',
        duty
          ? '<div class="project-reading-row">' +
              link(
                routeHash({ module: 'people', view: 'orgbooks', type: 'project', bookId: duty.id }),
                duty.name,
                'pd-name'
              ) +
              '</div>'
          : box('还没有引用项目分工。'),
        action('duty-reference', duty ? '更换引用' : '引用项目分工')
      )
    );
  }
  function runs() {
    const row = run =>
      `<div class="project-reading-row"><div>${link(projectHash(p.id, { tab: 'context', run: run.id }), run.name, 'pd-name')}<small>${run.startedAt ? '开始于 ' + e(recordTime(run.startedAt)) : '排队于 ' + e(recordTime(run.queuedAt))}</small></div>${runStatusBadge(run.status)}</div>`;
    return panel(
      '执行记录',
      p.runs.length
        ? p.runs.map(row).join('')
        : box('还没有执行记录。项目启动并选好资料后，Agent 会自动核对。')
    );
  }
  function materialRow(m, archived = false) {
    const label = archived ? '历史引用' : m.available ? '正在跟进' : '资料已停用';
    return (
      '<div class="project-reading-row"><div>' +
      link(materialHref({ source: m.id }), m.name, 'pd-name') +
      '</div><small>' +
      label +
      '</small></div>'
    );
  }
  function materials() {
    const active = p.materials.filter(m => p.sources.includes(m.id)),
      historical = p.materials.filter(m => !p.sources.includes(m.id));
    return (
      panel(
        '跟进的资料',
        active.length
          ? active.map(m => materialRow(m)).join('')
          : box('选择与项目有关的资料。资料有更新时，Agent 会去读原文。'),
        action('sources', '选择资料')
      ) +
      (historical.length
        ? panel('历史引用', historical.map(m => materialRow(m, true)).join(''))
        : '') +
      runs()
    );
  }
  function runDetail() {
    const run = p.runs.find(row => row.id === route.run);
    const back = link(projectHash(p.id, { tab: 'context' }), '返回项目资料', 'pd-back');
    if (!run) return back + box('这次执行不存在');
    const entries = (run.entries || [])
      .map(id => p.history.find(item => item.id === id))
      .filter(Boolean);
    const fields = [
      ['状态', runStatusBadge(run.status), true],
      ['进入队列', recordTime(run.queuedAt)],
      ...(run.startedAt ? [['开始时间', recordTime(run.startedAt)]] : []),
      ...(run.finishedAt ? [['结束时间', recordTime(run.finishedAt)]] : []),
    ];
    return (
      back +
      panel(
        '执行记录',
        '<div class="pd-prose"><h3>' +
          e(run.name) +
          '</h3><dl class="pd-facts">' +
          fields
            .map(([k, v, rawHtml]) => '<dt>' + k + '</dt><dd>' + (rawHtml ? v : e(v)) + '</dd>')
            .join('') +
          '<dt>依据</dt><dd>' +
          (run.removedBy
            ? '依据已移除'
            : link(
                materialHref({ source: run.sourceId, version: run.snapshotId }),
                run.name + ' · ' + run.snapshotId.slice(0, 8)
              )) +
          '</dd></dl>' +
          (run.summary ? '<p>' + e(run.summary) + '</p>' : '') +
          entries
            .map(
              event => '<p>' + link(projectHash(p.id, { entry: event.id }), event.title) + '</p>'
            )
            .join('') +
          '</div>',
        run.status === 'failed' && p.status === '进行中' ? action('retry', '重新执行') : ''
      )
    );
  }
  function itemsPage() {
    const back = link(projectHash(p.id), '返回项目进展', 'pd-back'),
      items = p.items || [];
    if (!route.item)
      return (
        back +
        panel(
          '跟进事项',
          items
            .map(
              i =>
                '<div class="project-reading-row">' +
                link(projectHash(p.id, { item: i.id }), i.text) +
                '<small>' +
                e(i.state) +
                '</small></div>'
            )
            .join('') || box('暂无跟进事项')
        )
      );
    const item = items.find(row => row.id === route.item);
    if (!item) return back + box('这条跟进事项不存在');
    const source = p.history.find(row => row.id === item.eventId);
    return (
      back +
      panel(
        '跟进事项',
        '<div class="pd-prose"><h3>' +
          e(item.text) +
          '</h3><p>' +
          e(item.state) +
          '</p>' +
          (item.note ? '<p>' + e(item.note) + '</p>' : '') +
          (source ? link(projectHash(p.id, { entry: source.id }), '查看对应进展') : '') +
          '</div>',
        (source?.refs?.length ? action('suggestion', '提交知识建议', 'inline-action') : '') +
          action('item', '更新事项')
      )
    );
  }
  function timeline() {
    const allItems = p.items || [];
    const hints = p.status === '进行中' ? allItems.filter(row => row.state !== '已完成') : [];
    const reminder = hints.length
      ? '<details class="pp-reminder"><summary><span>跟进提示</span><small>' +
        hints.length +
        ' 条</small></summary><ul>' +
        hints
          .map(row => '<li>' + link(projectHash(p.id, { item: row.id }), row.text) + '</li>')
          .join('') +
        '</ul>' +
        link(projectHash(p.id, { items: 1 }), '查看全部跟进事项', 'pd-more') +
        '</details>'
      : allItems.length
        ? '<div class="pp-secondary-nav">' +
          link(projectHash(p.id, { items: 1 }), '查看跟进事项（' + allItems.length + '）') +
          '</div>'
        : '';
    return '<div class="pp-overview">' + progressSurface(p, prefs, links(p)) + reminder + '</div>';
  }
  function detailPage() {
    const tab = currentTab(),
      state = lifecycleAction(p);
    const nav =
      '<nav class="pd-tabs" role="tablist" aria-label="项目视图">' +
      Object.entries(tabs)
        .map(
          ([id, title]) =>
            `<a role="tab" class="tab ${tab === id ? 'active' : ''}" aria-selected="${tab === id}" tabindex="${tab === id ? '0' : '-1'}" id="pt-${id}" aria-controls="project-panel" href="${e(projectHash(p.id, id === 'overview' ? {} : { tab: id }))}">${title}</a>`
        )
        .join('') +
      '</nav>';
    return (
      `<header class="pd-head"><div class="pd-head-inner"><div class="pd-title-group"><h1>${e(p.name)}</h1>${badge(p.status)}</div>${action('state', state.label, 'secondary pp-state-button')}</div>${nav}</header><div class="pd-body" id="project-panel" role="tabpanel" aria-labelledby="pt-${tab}">` +
      (route.item || route.items
        ? itemsPage()
        : route.run
          ? runDetail()
          : tab === 'notes'
            ? notes()
            : tab === 'context'
              ? materials()
              : timeline()) +
      '</div>'
    );
  }
  function render() {
    const section = p?.status === '进行中' ? p.id : 'projects';
    shell.update({ module: 'projects', section }, '项目<span>/</span>' + e(p?.name || '项目列表'));
    document.title = (p?.name || '项目列表') + ' · 陆离工作台';
    page.innerHTML =
      '<p role="status" data-project-message hidden></p>' + (p ? detailPage() : listPage());
  }
  function reveal(id) {
    const row = p?.history.find(item => item.id === id);
    if (!row) return false;
    if (prefs.keyOnly[p.id] && !isKeyProgress(row)) prefs.keyOnly[p.id] = false;
    const view = currentTimeline(p, prefs, id);
    timelineLimits(p, prefs)[p.id] = view.added;
    setRecordExpanded(prefs, p.id, view.latest?.id, row.id, true);
    persist();
    return true;
  }
  async function load({ locate = true, skipCache = false } = {}) {
    const seq = ++epoch;
    const params = Object.fromEntries(new URLSearchParams(location.hash.slice(1)));
    const cacheKey = params.id
      ? `projects:detail:${params.id}:${params.tab || 'overview'}`
      : 'projects:list';
    if (!skipCache && !params.fromSource) {
      const swr = await readSwrCache(cacheKey, { maxAgeMs: 120000 }).catch(() => null);
      if (swr?.data && isActive() && seq === epoch) {
        if (swr.data.list) list = swr.data.list;
        if (swr.data.options) Object.assign(options, swr.data.options);
        route = params;
        p = params.id ? swr.data.detail || null : null;
        if (!params.id || p) {
          if (locate && route.entry) reveal(route.entry);
          render();
        }
      }
    }
    const wanted = [
      ...(params.id ? ['person', 'knowledge'] : []),
      ...(params.fromSource ? ['source'] : []),
    ];
    const [detail, values] = await Promise.all([
      params.id
        ? api(
            '/detail?id=' +
              encodeURIComponent(params.id) +
              (params.tab === 'notes' ? '&dutyReference=1' : '')
          )
        : null,
      Promise.all(wanted.map(kind => api('/options?kind=' + kind))),
      refreshMenu(),
    ]);
    if (!isActive() || seq !== epoch) return;
    wanted.forEach((k, n) => (options[k] = values[n].items));
    if (!params.id && list.some(x => x.owner && !x.ownerName) && !options.person.length) {
      const people = await api('/options?kind=person').catch(() => ({ items: [] }));
      if (!isActive() || seq !== epoch) return;
      options.person = people.items || [];
    }
    const saved = history.state?.projectTimeline;
    if (saved && saved.id === params.id) {
      for (const [key, value] of Object.entries(saved.choices))
        if (Object.hasOwn(prefs, key)) {
          if (value === null) delete prefs[key][params.id];
          else prefs[key][params.id] = value;
        }
      const { projectTimeline, ...other } = history.state;
      history.replaceState(other, '', location.href);
      persist();
    }
    route = params;
    p = detail;
    void writeSwrCache(cacheKey, {
      data: params.id
        ? { detail, list, options: { person: options.person, knowledge: options.knowledge } }
        : { list, options: { person: options.person } },
    });
    const found = locate && route.entry && reveal(route.entry);
    render();
    if (found)
      requestAnimationFrame(() =>
        page
          .querySelector('[data-record="' + CSS.escape(route.entry) + '"] [data-act=point]')
          ?.focus()
      );
  }
  function closeDialog() {
    if (dialog.open) dialog.close();
    editor?.destroy();
    editor = null;
    edited = false;
    dialogType = '';
    busy = false;
  }
  const draftChanged = () => {
    edited = true;
  };
  function openForm(type, title, body, submitLabel) {
    const triggerEl = document.activeElement;
    closeDialog();
    dialogType = type;
    baseVersion = p?.version;
    baseline = p;
    pendingRequest = null;
    editing = null;
    edited = false;
    dialog.innerHTML = `<form><header class="pd-dialog-head"><h2 id="project-dialog-title">${e(title)}</h2>${action('cancel', '关闭', 'icon-only dialog-close', 'aria-label="关闭" title="关闭"')}</header><div class="pd-dialog-body">${body}<p class="form-error" role="alert" hidden></p></div><footer>${action('cancel', '取消')}<button type="submit" class="primary">${e(submitLabel)}</button></footer></form>`;
    dialog.querySelector('header [data-act=cancel]').innerHTML = icon('close');
    dialog.showModal();
    trapDialogFocus(dialog, triggerEl);
  }
  async function mount(value, label, kinds = ['person', 'knowledge']) {
    const host = dialog.querySelector('[data-md-host]');
    const { mountMarkdownEditor } = await import('../core/markdown-editor.mjs');
    if (!dialog.open || !host.isConnected) return;
    editor = mountMarkdownEditor(host, {
      value,
      label,
      kinds,
      onChange: draftChanged,
      findReferences: async (kind, q) =>
        (await api('/options?' + new URLSearchParams({ kind, q }))).items.slice(0, 60),
    });
  }
  const personSelect = id =>
    '<div class="pd-form-field"><label for="project-owner-select">负责人</label><select id="project-owner-select" name="owner"><option value="">未指定</option>' +
    selection(options.person, id) +
    '</select></div>';
  async function openProgress(id) {
    const entry = id ? p.history.find(e => e.id === id) : null,
      inputs = progressInputs(p, id);
    openForm(
      'progress',
      entry ? '编辑进展' : '记录进展',
      '<label>一句话进展<input name="title" required maxlength="300" value="' +
        e(entry?.title || '') +
        '" autofocus></label><label>发生日期<input type="date" name="on" required value="' +
        e(entry?.on || localDay()) +
        '"></label><label class="checkbox"><input type="checkbox" name="key" ' +
        (isKeyProgress(entry) ? 'checked' : '') +
        '>标为关键进展</label>' +
        '<details class="project-extra" ' +
        (entry?.details || entry?.derivedFrom?.length ? 'open' : '') +
        '><summary>补充说明与引用</summary><div data-md-host></div>' +
        (inputs.length
          ? '<fieldset><legend>引用已有进展</legend>' +
            inputs
              .map(
                row =>
                  '<label class="checkbox"><input type="checkbox" name="basis" value="' +
                  e(row.id) +
                  '" ' +
                  (entry?.derivedFrom?.includes(row.id) ? 'checked' : '') +
                  '>' +
                  e(row.on + ' · ' + row.title) +
                  '</label>'
              )
              .join('') +
            '</fieldset>'
          : '') +
        '</details>',
      '保存进展'
    );
    editing = entry;
    await mount(entry?.details || '', '补充说明');
  }
  function openSort() {
    order = list.map(x => x.id);
    previous = [...order];
    openForm('sort', '调整项目排序', '<div data-sort-list></div>', '保存排序');
    renderOrder();
  }
  function renderOrder() {
    dialog.querySelector('[data-sort-list]').innerHTML = order
      .map(
        (id, n) =>
          `<div class="project-reading-row"><span>${e(list.find(x => x.id === id).name)}</span><div>${action('up', '上移', 'inline-action', `data-id="${e(id)}" ${n === 0 ? 'disabled' : ''}`)}${action('down', '下移', 'inline-action', `data-id="${e(id)}" ${n === order.length - 1 ? 'disabled' : ''}`)}</div></div>`
      )
      .join('');
  }
  async function forms(type) {
    if (type === 'new-project') {
      const current = epoch,
        result = await api('/options?kind=person');
      if (current !== epoch || !isActive()) return;
      options.person = result.items;
      const body =
        '<div class="pd-form-field"><label for="project-name-input">项目名称</label><input id="project-name-input" name="name" required maxlength="150" autofocus></div>' +
        personSelect('') +
        '<div class="pd-form-field"><label for="project-status-select">初始状态</label><select id="project-status-select" name="status"><option>进行中</option><option>待启动</option></select></div>' +
        '<div class="pd-form-field"><span id="project-brief-label" class="pd-field-label">项目说明</span><div data-md-host aria-labelledby="project-brief-label"></div></div>';
      openForm('create', '新建项目', body, '创建项目');
      await mount(makeBrief({}).brief, '项目说明正文');
    } else if (type === 'brief') {
      openForm(
        type,
        '编辑项目说明',
        '<div class="pd-form-field"><label for="project-name-input">项目名称</label><input id="project-name-input" name="name" maxlength="150" required value="' +
          e(p.name) +
          '"></div>' +
          personSelect(p.owner) +
          '<div class="pd-form-field"><span id="project-brief-label" class="pd-field-label">项目说明</span><div data-md-host aria-labelledby="project-brief-label"></div></div>',
        '保存说明'
      );
      await mount(p.brief, '项目说明正文');
    } else if (type === 'duty-reference') {
      const seq = epoch,
        { items } = await api('/options?kind=duty-reference');
      if (seq !== epoch || !isActive()) return;
      if (!items.length) {
        announce('请先在「组织与分工」中新建项目分工。');
        return;
      }
      openForm(
        type,
        '引用项目分工',
        '<label for="project-duty-book">项目分工</label><select id="project-duty-book" name="bookId">' +
          '<option value="">' +
          (p.dutyReference ? '移除引用' : '请选择') +
          '</option>' +
          selection(items, p.dutyReference?.id) +
          '</select>',
        '保存'
      );
    } else if (type === 'item') {
      const item = p.items.find(i => i.id === route.item);
      openForm(
        type,
        '更新跟进事项',
        '<p>' +
          e(item.text) +
          '</p><label>状态<select name="state">' +
          selection(
            ['待跟进', '已完成'].map(id => ({ id, name: id })),
            item.state
          ) +
          '</select></label><label>跟进说明<textarea name="note">' +
          e(item.note || '') +
          '</textarea></label>',
        '保存'
      );
    } else if (type === 'suggestion') {
      const seq = epoch,
        values = await api('/options?kind=object');
      if (seq !== epoch) return;
      if (!values.items.length) {
        announce('目前没有可接收建议的业务对象。');
        return;
      }
      options.object = values.items;
      openForm(
        type,
        '向本体提交知识建议',
        '<label>描述的业务对象<select name="target" required>' +
          selection(values.items, '') +
          '</select></label><label>可复用的发现及适用范围<textarea name="summary" required></textarea></label><p>建议会附上这条事项的原文依据，供本体核对。</p>',
        '提交建议'
      );
    } else if (type === 'attach-existing') {
      openForm(
        type,
        '添加到已有项目',
        '<label>项目<select name="project" required>' +
          selection(
            list.filter(x => !x.legacy),
            ''
          ) +
          '</select></label>',
        '添加资料'
      );
    } else {
      const target = p.id,
        seq = epoch,
        result = await api('/options?kind=source');
      if (seq !== epoch || p?.id !== target) return;
      const map = new Map(
        [...p.materials.filter(m => p.sources.includes(m.id)), ...result.items].map(m => [m.id, m])
      );
      openForm(
        'sources',
        '选择项目资料',
        '<input ' +
          searchAttributes +
          ' data-source-search aria-label="搜索资料" placeholder="搜索资料名称">' +
          (map.size
            ? [...map.values()]
                .map(
                  m =>
                    '<label class="checkbox project-source-choice"><input type="checkbox" name="source" value="' +
                    e(m.id) +
                    '" ' +
                    (p.sources.includes(m.id) ? 'checked' : '') +
                    '>' +
                    e(m.name) +
                    '</label>'
                )
                .join('')
            : box('资料中心还没有可跟进的资料。')),
        '保存选择'
      );
    }
  }
  function showError(error) {
    if (dialog.open) {
      const el = dialog.querySelector('.form-error');
      el.textContent = error.message;
      el.hidden = false;
      el.focus();
    } else announce(error.message);
  }
  async function save(form) {
    if (busy) return;
    busy = true;
    form.querySelector('[type=submit]').disabled = true;
    const data = new FormData(form),
      type = dialogType,
      id = p?.id,
      md = editor?.getMarkdown();
    const input = { id, expectedVersion: baseVersion };
    let cmd = type;
    try {
      if (type === 'create' || type === 'brief') {
        if (md === undefined) throw Error('编辑器正在打开，请稍后保存');
        Object.assign(input, { brief: md, name: data.get('name'), owner: data.get('owner') || '' });
        if (type === 'create')
          Object.assign(input, {
            name: data.get('name'),
            status: data.get('status'),
            sources: route.fromSource ? [route.fromSource] : [],
            origin:
              route.fromSource && route.fromSnapshot
                ? { source: route.fromSource, version: route.fromSnapshot, block: route.fromBlock }
                : undefined,
          });
      } else if (type === 'progress') {
        Object.assign(input, {
          eventId: editing?.id,
          title: data.get('title'),
          on: data.get('on'),
          key: data.has('key'),
          details: md ?? editing?.details ?? '',
          basisIds: data.getAll('basis'),
        });
      } else if (type === 'sort') {
        cmd = 'order';
        Object.assign(input, { order, previous });
      } else if (type === 'item')
        Object.assign(input, {
          itemId: route.item,
          state: data.get('state'),
          note: data.get('note'),
        });
      else if (type === 'suggestion') {
        const target = find('object', data.get('target'));
        Object.assign(input, {
          itemId: route.item,
          targetId: target.id,
          ontologyId: target.ontology,
          summary: data.get('summary'),
        });
      } else if (type === 'sources') input.sources = data.getAll('source');
      else if (type === 'duty-reference') input.bookId = data.get('bookId');
      else if (type === 'attach-existing') {
        const dest = await api('/detail?id=' + encodeURIComponent(data.get('project')));
        cmd = 'sources';
        Object.assign(input, {
          id: dest.id,
          expectedVersion: dest.version,
          sources: [...new Set([...dest.sources, route.fromSource])],
        });
      }
      const signature = JSON.stringify([cmd, input]);
      if (pendingRequest?.signature !== signature)
        pendingRequest = { signature, id: crypto.randomUUID() };
      const result = await api('/' + cmd, { ...input, operationId: pendingRequest.id });
      void invalidateSwrCache('projects:');
      closeDialog();
      if (type === 'create' || type === 'attach-existing') {
        await refreshMenu();
        navigate(projectHash(result.id, type === 'attach-existing' ? { tab: 'context' } : {}), {
          focus: true,
        });
      } else {
        if (type === 'progress' && result.eventId) {
          (prefs.expanded[id] ??= {})[result.eventId] = true;
          persist();
        }
        await load({ locate: false, skipCache: true });
        announce(type === 'suggestion' ? '建议已提交，等待本体核对。' : '已保存');
      }
    } catch (error) {
      if (error.status === 409 && id) {
        const latest = await api(
          '/detail?id=' +
            encodeURIComponent(id) +
            (type === 'duty-reference' ? '&dutyReference=1' : '')
        );
        const editedRecord =
          type === 'progress' && editing
            ? latest.history.find(record => record.id === editing.id)
            : null;
        const current =
          type === 'brief' &&
          [latest.brief, latest.name, latest.owner].some(
            (v, i) => v !== [baseline.brief, baseline.name, baseline.owner][i]
          )
            ? [latest.name, find('person', latest.owner)?.name, latest.brief]
                .filter(Boolean)
                .join('\n')
            : type === 'sources' &&
                JSON.stringify(latest.sources) !== JSON.stringify(baseline.sources)
              ? latest.materials
                  .filter(m => latest.sources.includes(m.id))
                  .map(m => m.name)
                  .join('、')
              : type === 'duty-reference' && latest.dutyReference?.id !== baseline.dutyReference?.id
                ? latest.dutyReference?.name || '未引用项目分工'
                : editedRecord && JSON.stringify(editedRecord) !== JSON.stringify(editing)
                  ? [editedRecord.on, editedRecord.title, editedRecord.details]
                      .filter(Boolean)
                      .join('\n')
                  : null;
        if (current !== null) {
          dialog.querySelector('[data-latest]')?.remove();
          dialog
            .querySelector('.form-error')
            .insertAdjacentHTML(
              'beforebegin',
              '<details open data-latest><summary>当前已保存的内容</summary><pre>' +
                e(current) +
                '</pre></details>'
            );
          form.querySelector('[type=submit]').textContent = '保存核对后的内容';
        }
        p = latest;
        baseline = latest;
        baseVersion = latest.version;
        editing = editedRecord || editing;
      }
      showError(error);
    } finally {
      busy = false;
      if (form.isConnected) form.querySelector('[type=submit]').disabled = false;
    }
  }
  async function direct(cmd, input, focus) {
    if (busy) return;
    busy = true;
    try {
      await api('/' + cmd, {
        ...input,
        id: p.id,
        expectedVersion: p.version,
        operationId: crypto.randomUUID(),
      });
      void invalidateSwrCache('projects:');
      await load({ locate: false, skipCache: true });
      if (focus) {
        const el = page.querySelector(focus) || page.querySelector('[data-progress-filter]');
        el?.focus({ preventScroll: true });
      }
    } catch (error) {
      if (error.status === 409) await load({ locate: false });
      showError(error);
    } finally {
      busy = false;
    }
  }
  async function act(node) {
    const name = node.dataset.act,
      id = node.dataset.id;
    if (name === 'cancel') {
      if (!busy) closeDialog();
      return;
    }
    if (name === 'refresh-list') {
      void invalidateSwrCache('projects:');
      await load({ locate: false, skipCache: true });
      announce('项目列表已刷新');
      return;
    }
    if (name === 'reset-filters') {
      filters.query = '';
      filters.status = '';
      const qInput = page.querySelector('#project-list-query');
      if (qInput) qInput.value = '';
      const statusSel = page.querySelector('[data-list-status]');
      if (statusSel) statusSel.value = '';
      updateListResults();
      qInput?.focus();
      return;
    }
    if (name === 'sort') {
      openSort();
      return;
    }
    if (name === 'up' || name === 'down') {
      const from = order.indexOf(id),
        to = from + (name === 'up' ? -1 : 1);
      [order[from], order[to]] = [order[to], order[from]];
      renderOrder();
      dialog.querySelector('[data-id="' + CSS.escape(id) + '"]:not(:disabled)')?.focus();
      return;
    }
    if (
      [
        'new-project',
        'brief',
        'duty-reference',
        'sources',
        'attach-existing',
        'suggestion',
        'item',
      ].includes(name)
    )
      return forms(name);
    if (!p) return;
    if (name === 'record-progress' || name === 'edit-progress') return openProgress(id);
    if (name === 'state')
      return direct('state', { target: lifecycleAction(p).target }, '[data-act=state]');
    if (name === 'retry') return direct('retry', { runId: route.run });
    if (name === 'return-entry') {
      history.back();
      return;
    }
    const adapter = links(p);
    if (name === 'point') toggleTimelineRecord(node, p, prefs, adapter);
    if (name === 'toggle-evidence') toggleTimelineEvidence(node, p, prefs, adapter);
    if (name === 'toggle-key')
      return direct(
        'key',
        { eventId: id, key: !isKeyProgress(p.history.find(e => e.id === id)) },
        '[data-act=toggle-key][data-id="' + CSS.escape(id) + '"]'
      );
    if (name === 'more-records') {
      const limits = timelineLimits(p, prefs);
      limits[p.id] = (limits[p.id] || 0) + recordBatchSize;
      const first = addTimelineRecords(page.querySelector('.pp-progress'), p, prefs, adapter);
      first?.focus({ preventScroll: true });
    }
    if (name === 'restore-timeline' || name === 'less-records') {
      if (name === 'restore-timeline') {
        restoreTimelineView(prefs, p.id);
        if (route.entry) {
          delete route.entry;
          delete route.from;
          history.replaceState({}, '', projectHash(p.id));
        }
      } else delete timelineLimits(p, prefs)[p.id];
      render();
      page
        .querySelector(
          name === 'restore-timeline' ? '[data-act=restore-timeline]' : '#progress-heading'
        )
        ?.focus({ preventScroll: true });
      page.querySelector('[data-record-status]').textContent =
        name === 'restore-timeline' ? '已恢复默认视图' : '已收起补充记录';
    }
    persist();
  }
  app.addEventListener('click', event => {
    const node = event.target.closest('[data-act]');
    if (node && !node.disabled) {
      event.preventDefault();
      act(node).catch(showError);
      return;
    }
    const a = event.target.closest('a');
    if (
      !a ||
      event.metaKey ||
      event.ctrlKey ||
      event.altKey ||
      event.shiftKey ||
      event.button !== 0
    )
      return;
    if (a.dataset.target) {
      event.preventDefault();
      const targetEl = document.getElementById(a.dataset.target);
      targetEl?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      targetEl?.focus({ preventScroll: true });
      return;
    }
    const target = new URLSearchParams(a.hash.slice(1));
    if (['materials', 'people'].includes(target.get('module'))) {
      const key = crypto.randomUUID();
      sessionStorage.setItem(
        'luli:catalog-return:' + key,
        JSON.stringify({ hash: location.hash, scrollY, historyState: history.state })
      );
      target.set('returnKey', key);
      event.preventDefault();
      navigate('#' + target);
      return;
    }
    if (a.classList.contains('pp-locate')) {
      const choices = Object.fromEntries(Object.keys(prefs).map(k => [k, prefs[k][p.id] ?? null]));
      history.replaceState(
        { ...history.state, projectTimeline: { id: p.id, choices } },
        '',
        location.href
      );
      event.preventDefault();
      navigate(a.hash, { historyState: { projectOrigin: location.hash } });
    }
  });
  onSearchInput(page, '#project-list-query', input => {
    filters.query = input.value;
    updateListResults();
  });
  onSearchInput(dialog, '[data-source-search]', input => {
    const q = input.value.trim().toLocaleLowerCase();
    for (const el of dialog.querySelectorAll('.project-source-choice'))
      el.hidden = !el.textContent.toLocaleLowerCase().includes(q);
  });
  dialog.addEventListener('input', () => {
    edited = true;
  });
  app.addEventListener('change', event => {
    if (event.target.matches('[data-list-status]')) {
      filters.status = event.target.value;
      updateListResults();
    }
    if (event.target.matches('[data-progress-filter]')) {
      prefs.keyOnly[p.id] = event.target.checked;
      persist();
      render();
      page.querySelector('[data-progress-filter]').focus();
    }
  });
  app.addEventListener('keydown', event => {
    const tab = event.target.closest('[role=tab]');
    if (!tab) return;
    const all = [...page.querySelectorAll('[role=tab]')],
      i = all.indexOf(tab);
    const n = {
      ArrowLeft: (i + all.length - 1) % all.length,
      ArrowRight: (i + 1) % all.length,
      Home: 0,
      End: all.length - 1,
    }[event.key];
    if (n !== undefined) {
      event.preventDefault();
      all[n].focus();
      all[n].click();
    }
  });
  dialog.addEventListener('cancel', event => {
    event.preventDefault();
    if (!busy) closeDialog();
  });
  dialog.addEventListener('submit', event => {
    event.preventDefault();
    save(event.target).catch(showError);
  });
  async function update() {
    if (!isActive() || document.hidden || dialog.open || busy || !p) return;
    const seq = epoch,
      id = p.id,
      latest = await api(
        '/detail?id=' +
          encodeURIComponent(id) +
          (currentTab() === 'notes' ? '&dutyReference=1' : '')
      );
    if (seq !== epoch || !isActive() || dialog.open || busy) return;
    if (latest.version === p.version && JSON.stringify(latest.runs) === JSON.stringify(p.runs))
      return;
    const focused = document.activeElement?.closest('[data-record]')?.dataset.record;
    p = latest;
    await refreshMenu();
    if (seq !== epoch || !isActive()) return;
    render();
    if (focused)
      page
        .querySelector('[data-record="' + CSS.escape(focused) + '"] [data-act=point]')
        ?.focus({ preventScroll: true });
  }
  return {
    refreshMenu,
    href: section => projectHref(list, section),
    activate: async () => {
      clearInterval(poll);
      closeDialog();
      await load();
      if (isActive()) poll = setInterval(() => update().catch(() => {}), 8000);
    },
    deactivate() {
      clearInterval(poll);
      epoch++;
      closeDialog();
    },
    capture: persist,
    hasLocation: () => Boolean(route.entry),
    beforeLeave: () =>
      !dialog.open || (!busy && (!edited || window.confirm('放弃尚未保存的修改？'))),
  };
}
