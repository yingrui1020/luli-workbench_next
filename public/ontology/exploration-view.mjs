import { createTeamExplorer } from '../people/team-graph.mjs';
import { graphDutyKnowledge } from '../people/organization-knowledge.mjs';
import {
  utilityButton,
  listActions,
  ontologySearch,
  ontologyFilters,
  ontologyToolbar,
} from '../core/list-controls.mjs';
import { indexExploration } from './exploration-relations.mjs';
import { mountRelationCanvas } from './relation-canvas.mjs';
import {
  escape as e,
  button as b,
  field,
  date,
  icon,
  onSearchInput,
  trapDialogFocus,
} from '../core/ui.mjs';
import { typeName, knowledgeRefs, objectsOf, filterObjects } from './ontology-model.mjs';
import {
  buildKnowledgeGraph,
  buildExplorationGraph,
  explorationNeighbors,
} from './knowledge-graph.mjs';

export function createExplorationView(ctx) {
  const {
    state,
    records,
    types,
    claims,
    record,
    api,
    go,
    render,
    mountNetwork,
    toast,
    filterSelect,
  } = ctx;
  const teamExplorer = createTeamExplorer(ctx);
  const byOntology = new Map();
  let network,
    networkOntology,
    dialog,
    previousFocus,
    dialogAction,
    settingsOpen = false,
    settingsOntology;
  const fresh = () => ({
    mode: 'all',
    ids: [],
    claimIds: [],
    seeds: [],
    selected: [],
    pinned: [],
    kinds: types().map(t => t.typeKey),
    relation: 'all',
    positions: {},
    viewport: null,
    layout: 'free',
    labels: 'smart',
    showIsolated: false,
  });
  function startConfig(ids) {
    const seeds = [...new Set(ids)],
      neighbours = explorationNeighbors(records(), claims(), seeds, []);
    return {
      ...fresh(),
      mode: 'local',
      seeds,
      selected: [...seeds],
      ids: [...new Set([...seeds, ...neighbours.flatMap(g => g.ids)])],
      ...(seeds.length === 1
        ? { branchState: { expanded: [...seeds], added: [], hidden: [] } }
        : {}),
    };
  }
  const usesBranches = config =>
    config.mode === 'local' &&
    config.seeds.length === 1 &&
    !!record(config.seeds[0]) &&
    !record(config.seeds[0]).mergedInto &&
    !!config.branchState &&
    (config.layout !== 'hierarchy' || teamExplorer.embedded());
  function current() {
    if (!byOntology.has(state.ontology)) {
      let saved;
      try {
        saved = JSON.parse(sessionStorage.getItem(`luli-canvas:${state.ontology}`));
      } catch {}
      byOntology.set(
        state.ontology,
        saved?.config
          ? saved
          : { config: fresh(), saved: null, query: state.filter || '', notice: '' }
      );
    }
    const value = byOntology.get(state.ontology);
    const project = teamExplorer.projectAnchor(),
      focus = project || state.graphFocus;
    if (focus && record(focus)) {
      if (
        !project ||
        value.config.seeds.length !== 1 ||
        value.config.seeds[0] !== focus ||
        !value.config.branchState
      ) {
        value.config = startConfig([focus]);
        value.saved = null;
        value.notice = '';
      }
      state.graphFocus = '';
    }
    if (
      state.data?.allOrganizationManaged &&
      ['assignment', 'parent'].includes(value.config.relation)
    ) {
      value.config.relation = 'all';
      value.notice = '原探索的组织关系已移入名册，现显示业务关系。';
    }
    return value;
  }
  const CORE_NODE_THRESHOLD = 80;
  const CORE_NODE_LIMIT = 45;
  function graph() {
    const value = current(),
      config = value.config,
      full = buildExplorationGraph(records(), claims(), config);
    if (
      config.mode === 'all' &&
      value.presentation === 'network' &&
      full.nodes.length > CORE_NODE_THRESHOLD &&
      value.showAllNetwork !== true
    ) {
      const degree = new Map();
      for (const edge of full.edges) {
        degree.set(edge.from, (degree.get(edge.from) || 0) + 1);
        degree.set(edge.to, (degree.get(edge.to) || 0) + 1);
      }
      const keep = new Set(config.selected || []);
      const ranked = full.nodes
        .slice()
        .sort((a, b) => (degree.get(b.id) || 0) - (degree.get(a.id) || 0));
      for (const node of ranked) {
        if (keep.size >= CORE_NODE_LIMIT) break;
        keep.add(node.id);
      }
      const coreNodes = full.nodes.filter(n => keep.has(n.id));
      const coreEdges = full.edges.filter(e => keep.has(e.from) && keep.has(e.to));
      return {
        ...full,
        nodes: coreNodes,
        edges: coreEdges,
        relationshipCount: new Set(coreEdges.map(edge => edge.record.id)).size,
        totalNetworkNodes: full.nodes.length,
        totalNetworkRelationships: full.relationshipCount,
        isCoreSubset: true,
      };
    }
    return {
      ...full,
      totalNetworkNodes: full.nodes.length,
      totalNetworkRelationships: full.relationshipCount,
      isCoreSubset: false,
    };
  }
  const persist = () => {
    try {
      sessionStorage.setItem(`luli-canvas:${state.ontology}`, JSON.stringify(current()));
    } catch {}
  };
  function capture(destroy = true) {
    teamExplorer.capture(destroy);
    if (state.view !== 'graph') settingsOpen = false;
    if (!network) return;
    const value = byOntology.get(networkOntology),
      snap = network.snapshot();
    if (network.isBranchCanvas) Object.assign(value.config, snap);
    else
      Object.assign(value.config, snap, {
        positions: { ...value.config.positions, ...snap.positions },
      });
    if (destroy) {
      network.destroy();
      network = null;
    }
    try {
      sessionStorage.setItem(`luli-canvas:${networkOntology}`, JSON.stringify(value));
    } catch {}
  }
  function update() {
    persist();
    render();
  }
  function syncNetworkSelection() {
    persist();
    if (!network || network.isBranchCanvas) {
      render();
      return;
    }
    const value = current(),
      config = value.config;
    network.setHighlight(config.selected, value.emphasis || []);
    network.pin(config.pinned);
    const panel =
        typeof document !== 'undefined' ? document.querySelector?.('.graph-workspace') : null,
      aside = panel?.querySelector?.('.exploration-inspector');
    if (!aside) return;
    const foot = panel.querySelector?.('.graph-footer');
    if (foot?.lastElementChild) {
      const pinnedSet = new Set(config.pinned);
      const visibleNodes = graph().nodes;
      foot.lastElementChild.textContent = `${config.selected.length} 个选中 · ${visibleNodes.filter(n => pinnedSet.has(n.id)).length} 个固定`;
    }
    const prevContent = aside.querySelector?.('.inspector-content');
    const prevKey = prevContent?.dataset?.scrollKey || '';
    const prevScroll = prevContent?.scrollTop || 0;
    const focusAction =
      typeof document !== 'undefined'
        ? document.activeElement?.closest?.('.exploration-inspector [data-action]')?.dataset?.action
        : '';
    const tpl = document.createElement('template');
    tpl.innerHTML = inspector(config);
    const next = tpl.content.firstElementChild;
    const nextContent = next?.querySelector?.('.inspector-content');
    aside.replaceWith(next);
    if (nextContent && nextContent.dataset.scrollKey === prevKey) {
      nextContent.scrollTop = prevScroll;
    }
    if (focusAction) {
      next?.querySelector?.(`[data-action="${focusAction}"]`)?.focus({ preventScroll: true });
    }
  }
  function settings(value) {
    const config = value.config;
    if (usesBranches(config))
      return `<div class="graph-settings">${b(icon('settings') + '画布设置', 'ex-settings', `id="graph-settings-trigger" aria-controls="graph-settings-panel" aria-expanded="${settingsOpen}"`, 'secondary graph-settings-trigger')}<div class="graph-settings-panel" id="graph-settings-panel" role="region" aria-label="画布设置" ${settingsOpen ? '' : 'hidden'}>${filterSelect(
        '布局',
        'exLayout',
        config.layout,
        [
          ['free', '自由布局'],
          ['hierarchy', '层级布局'],
        ]
      )}${b('重新布局', 'ex-layout')}</div></div>`;
    return `<div class="graph-settings">
  ${b(`${icon('settings')}画布设置`, 'ex-settings', `id="graph-settings-trigger" aria-expanded="${settingsOpen}" aria-controls="graph-settings-panel"`, 'secondary graph-settings-trigger')}
  <div id="graph-settings-panel" class="graph-settings-panel" role="region" aria-label="画布设置" ${settingsOpen ? '' : 'hidden'}>
   <div class="filter-group">${filterSelect('布局', 'exLayout', config.layout, [
     ['free', '自由布局'],
     ['hierarchy', '层级布局'],
   ])}${filterSelect('名称', 'exLabels', config.labels, [
     ['smart', '随缩放显示'],
     ['all', '全部显示'],
   ])}</div>
   <label class="checkbox"><input id="graph-isolated" type="checkbox" data-ex-isolated ${config.showIsolated ? 'checked' : ''}>显示未关联对象</label>
   <fieldset><legend>高亮对象类型</legend><div class="graph-emphasis-options">${types()
     .map(
       t =>
         `<label class="checkbox"><input id="graph-emphasis-${e(t.typeKey)}" type="checkbox" data-ex-emphasis="${e(t.typeKey)}" ${(value.emphasis || []).includes(t.typeKey) ? 'checked' : ''} ${config.kinds.includes(t.typeKey) ? '' : 'disabled'}>${e(typeName(t))}</label>`
     )
     .join('')}</div></fieldset>
   ${b('重新布局', 'ex-layout')}
  </div></div>`;
  }
  function searchFilters(value) {
    const kinds = [['all', '全部类型'], ...types().map(t => [t.typeKey, typeName(t)])];
    const group = value.group || 'all';
    return ontologyFilters(
      'graph-filters',
      '对象搜索筛选条件',
      kinds.find(([key]) => key === group)?.[1] || '全部类型',
      filterSelect('对象类型', 'exSearchKind', group, kinds)
    );
  }
  function searchActions(value, overviewMode) {
    const back = overviewMode ? '' : b('返回本体全景', 'ex-global');
    const secondary =
      back +
      b('新建探索', 'ex-new') +
      b('已保存探索', 'ex-list') +
      (!overviewMode && value.saved ? b('更新当前探索', 'ex-update') : '') +
      (!overviewMode ? b(value.saved ? '另存为' : '保存探索', 'ex-save') : '');
    const search = `<div class="graph-search-anchor">
   ${ontologySearch({ id: 'graph-search', value: value.query, placeholder: '搜对象名称或别名', label: '在本体中查找对象' })}
   <div id="graph-search-results" class="graph-search-results" role="region" aria-label="对象搜索结果" ${value.searchOpen ? '' : 'hidden'}>${value.searchOpen ? searchResults() : ''}</div>
  </div>`;
    return ontologyToolbar({
      label: '查找对象与管理探索',
      className: 'exploration-search-row',
      search,
      filters: searchFilters(value),
      actions: listActions({
        tools: utilityButton('刷新列表', 'agent-refresh'),
        secondary,
        primary: b('提炼业务知识', 'extract-knowledge', '', 'primary'),
      }),
    });
  }

  function toolbar(value, rules, overviewMode) {
    const config = value.config;
    const expandButton =
      !ctx.headerManagesExpand && (!overviewMode || state.expanded === '1')
        ? b(
            state.expanded === '1' ? '收起工作区' : '展开工作区',
            'ow-expand',
            `id="${state.expanded === '1' ? 'collapse-workspace' : 'expand-workspace'}" aria-expanded="${state.expanded === '1'}"`
          )
        : '';
    return `${value.saved ? `<p class="small muted">已打开：${e(value.saved.name)} · 画布调整后请保存</p>` : ''}${value.notice ? `<p class="scope" role="status">${e(value.notice)}</p>` : ''}
 <div class="toolbar compact graph-controls"><div class="graph-controls-left">
  <div class="filter-group">${filterSelect('关系类别', 'exRelation', config.relation, [['all', '全部关系'], ...(state.data?.allOrganizationManaged ? [] : [['assignment', '人员任职']]), ...rules])}</div>
  <div class="graph-visible-types" role="group" aria-label="显示对象类型">${types()
    .map(
      t =>
        `<label class="checkbox"><input id="graph-kind-${e(t.typeKey)}" type="checkbox" data-ex-kind="${e(t.typeKey)}" ${config.kinds.includes(t.typeKey) ? 'checked' : ''}>${e(typeName(t))}</label>`
    )
    .join('')}</div>
 </div><div class="head-actions">${expandButton}${settings(value)}${config.mode === 'local' && config.seeds.length ? b('回到起点', 'ex-home', 'id="exploration-home" title="收起后续分支，回到起点和直接关联"') : ''}${b('适配画布', 'ex-fit')}${b('−', 'ex-zoom-out', 'aria-label="缩小"', 'secondary icon-only')}<output data-graph-zoom aria-label="画布缩放比例"></output>${b('+', 'ex-zoom-in', 'aria-label="放大"', 'secondary icon-only')}</div></div>`;
  }
  function toggleSettings(open, focus = false) {
    settingsOpen = open;
    const panel = document.getElementById('graph-settings-panel'),
      trigger = document.getElementById('graph-settings-trigger');
    if (!panel) return;
    panel.hidden = !open;
    trigger.setAttribute('aria-expanded', String(open));
    if (focus) (open ? panel.querySelector('select') : trigger)?.focus({ preventScroll: true });
  }
  function matches() {
    const value = current();
    return filterObjects(objectsOf(records(), types()), claims(), {
      kind: value.group,
      filter: value.query,
      namesOnly: true,
    });
  }
  function searchResults() {
    const value = current(),
      config = value.config,
      all = matches(),
      page = Math.min(value.searchPage || 0, Math.max(0, Math.ceil(all.length / 12) - 1)),
      shown = all.slice(page * 12, page * 12 + 12);
    value.searchPage = page;
    return `<div class="toolbar compact"><span class="small muted">${all.length} 个匹配对象${value.group ? ' · ' + e(typeName(types().find(t => t.typeKey === value.group))) : ''}</span>${b('关闭', 'ex-search-close', '', 'inline-action')}</div>${shown.map(o => `<div class="graph-search-row"><div><span>${e(o.name)}</span><small>${e(typeName(types().find(t => t.typeKey === o.kind)))}</small></div>${b(value.config.mode === 'all' && value.presentation !== 'network' ? '以此对象开始探索' : config.ids.includes(o.id) ? '定位对象' : '加入当前画布', 'ex-add', `data-id="${e(o.id)}"`, 'inline-action content-link')}</div>`).join('') || '<p class="muted">没有匹配对象，可换个名称或别名。</p>'}<div class="toolbar compact"><span class="small muted">第 ${page + 1} / ${Math.max(1, Math.ceil(all.length / 12))} 页</span><div class="head-actions">${b('上一页', 'ex-search-page', `data-page="${page - 1}" ${page === 0 ? 'disabled' : ''}`)}${b('下一页', 'ex-search-page', `data-page="${page + 1}" ${(page + 1) * 12 >= all.length ? 'disabled' : ''}`)}</div></div>`;
  }
  function inspector(config) {
    const selected = config.selected.map(record).filter(Boolean),
      related = claims().filter(
        c =>
          c.usable &&
          ['assignment', 'relation'].includes(c.claimType) &&
          knowledgeRefs(c).some(id => config.selected.includes(id))
      );
    return `<aside class="exploration-inspector" aria-label="关系详情"><div class="preview-toolbar"><h2>${selected.length > 1 ? `所选对象 · ${selected.length}` : '关系详情'}</h2>${selected.length ? b('取消选择', 'ex-clear-selection', '', 'inline-action') : ''}</div><div class="inspector-content" data-scroll-key="graph:${e(state.ontology)}:${e(config.selected.join(','))}">${selected.length ? `<h3>${selected.map(o => e(o.name)).join('、')}</h3><p class="small muted">${selected.length === 1 ? e(typeName(types().find(t => t.typeKey === selected[0].kind))) : `${selected.length} 个对象`} · ${related.length} 条可用关系知识</p><div class="inspector-actions">${teamExplorer.entry(config)}${b('展开关联', 'ex-expand', '', 'primary')}${b(config.selected.every(id => config.pinned.includes(id)) ? '取消固定' : '固定位置', 'ex-pin')}${b('移出画布', 'ex-remove')}</div>${selected.length === 1 ? `<div class="toolbar compact">${b('对象档案', 'open-record', `data-id="${e(selected[0].id)}"`, 'inline-action content-link')}${b('查看全部知识', 'ow-knowledge', `data-id="${e(selected[0].id)}"`, 'inline-action content-link')}</div>` : ''}${graphDutyKnowledge(claims(), config.selected)}<section class="object-section"><h3>关系依据</h3>${related.map(c => `<div class="business-knowledge-row">${b(e(c.name), 'open-record', `id="graph-knowledge-${e(c.id)}" data-id="${e(c.id)}"`, 'text-title')}<p class="small muted">${e(ctx.scope(c))}</p></div>`).join('') || '<p class="muted">暂无当前可用关系，可查看对象档案中的其他知识。</p>'}</section>` : '<div class="empty"><p>选择一个对象</p><p class="small">在上方查找，或点击画布中的对象，在这里查看关系和依据。</p></div>'}</div></aside>`;
  }
  function overview(data) {
    const all = objectsOf(records(), types()),
      active = new Set(data.edges.flatMap(edge => [edge.from, edge.to]));
    return `<section class="graph-overview"><div class="toolbar"><div><h2 id="graph-overview-title" tabindex="-1">本体全景</h2><p class="small muted">本体共 ${all.length} 个对象 · ${data.relationshipCount} 条当前可用关系知识</p></div><div class="head-actions">${teamExplorer.overviewEntry()}${b('查看完整关系图', 'ex-network')}</div></div><div class="overview-groups">${types()
      .map(t => {
        const rows = all.filter(o => o.kind === t.typeKey);
        return b(
          `<span>${icon(t.typeKey === 'person' ? 'person' : t.typeKey === 'orgUnit' ? 'network' : t.typeKey === 'role' ? 'notebook' : 'shapes')}${e(typeName(t))}</span><strong>${rows.length}</strong><small>${rows.filter(o => active.has(o.id)).length} 个有当前可用关系</small>`,
          'ex-group',
          `data-kind="${e(t.typeKey)}"`,
          'overview-group'
        );
      })
      .join(
        ''
      )}</div><p class="small muted">选择类型查找对象，或直接搜索名称与别名。${state.data?.allOrganizationManaged ? '连线表示当前可用的业务关系。' : '关系来自当前可用的任职和对象关系知识。'}</p></section>`;
  }
  function html() {
    const project = teamExplorer.embedded();
    if (teamExplorer.standalone()) return teamExplorer.html();
    if (settingsOntology !== state.ontology) settingsOpen = false;
    settingsOntology = state.ontology;
    const value = current(),
      config = value.config,
      data = graph(),
      overviewMode = config.mode === 'all' && value.presentation !== 'network',
      rules = [
        ...new Map(
          types()
            .flatMap(t => t.relations)
            .map(r => [r.key, r.label])
        ).entries(),
      ];
    const coreToggle =
      config.mode === 'all' && data.totalNetworkNodes > CORE_NODE_THRESHOLD
        ? b(
            data.isCoreSubset
              ? `查看全部 ${data.totalNetworkNodes} 个对象`
              : `切换核心视图（前 ${CORE_NODE_LIMIT} 个枢纽）`,
            'ex-toggle-core',
            '',
            'inline-action'
          )
        : '';
    const captionPrefix =
      config.mode === 'all'
        ? data.isCoreSubset
          ? `核心关系视图 · 已聚焦核心 ${data.nodes.length} / 共 ${data.totalNetworkNodes} 个对象`
          : `完整关系图 · ${data.nodes.length} 个对象`
        : `局部探索 · ${config.seeds.length} 个起点 · ${data.nodes.length} 个对象`;
    return `${searchActions(value, overviewMode)}<section class="network-panel graph-workspace ${overviewMode ? 'is-overview' : ''} ${project ? 'team-graph project-exploration' : ''}">${toolbar(value, rules, overviewMode)}${overviewMode ? overview(data) : `<div class="graph-caption"><span>${captionPrefix} · ${data.relationshipCount} 条可用关系知识 · ${data.edges.length} 段连线${data.hiddenUnconnectedCount ? ` · 隐藏 ${data.hiddenUnconnectedCount} 个未关联对象` : ''}</span>${coreToggle}${project ? teamExplorer.html(true) : teamExplorer.missingNotice()}</div><div class="graph-stage-row"><div class="network-stage"><div id="network-canvas" tabindex="0" role="application" aria-label="知识关系画布，方向键平移，加减缩放，Shift 点击或框选多个对象"></div>${!data.nodes.length ? '<div class="canvas-empty">查找一个对象，开始探索它的关联。</div>' : ''}</div>${inspector(config)}</div><footer class="graph-footer"><span>拖动调整位置；Shift 点击或框选多个对象。</span><span>${config.selected.length} 个选中 · ${data.nodes.filter(n => config.pinned.includes(n.id)).length} 个固定</span></footer>`}</section>`;
  }
  function updateBranch(model, roster = null) {
    const value = current(),
      config = value.config;
    Object.assign(config, model.snapshot);
    config.ids = model.ids;
    config.selected = model.selected ? [model.selected] : [];
    config.claimIds = model.claimIds;
    value.selectedRelation = model.edge?.line.id || '';
    persist();
    const panel = document.querySelector('.graph-workspace'),
      aside = panel?.querySelector('.exploration-inspector');
    if (!aside) return;
    panel.querySelector('.graph-caption>span').textContent =
      `局部探索 · 1 个起点 · ${model.visible.length} 个对象 · ${model.claimIds.length} 条可用关系知识 · ${model.lineCount} 段连线`;
    const foot = panel.querySelector('.graph-footer');
    foot.firstElementChild.setAttribute('role', 'status');
    if (foot.firstElementChild.textContent !== model.notice)
      foot.firstElementChild.textContent = model.notice;
    foot.lastElementChild.textContent = `${roster?.selected || model.selected || model.edge ? 1 : 0} 个选中 · ${roster?.pins ?? model.visible.filter(id => config.pinned.includes(id)).length} 个固定`;
    const zoom = panel.querySelector('[data-graph-zoom]');
    if (zoom) zoom.textContent = model.zoom + '%';
    const signature = JSON.stringify([
      model.selected,
      value.selectedRelation,
      model.edge?.segments.map(s => s.id),
      model.toggle,
      model.expanded.includes(model.selected),
      config.pinned,
      roster?.key,
    ]);
    if (model.home) aside.querySelector('.inspector-content').scrollTop = 0;
    if (aside.dataset.selection === signature) return;
    const scroll = aside.querySelector('.inspector-content').scrollTop,
      focus = document.activeElement?.closest('.exploration-inspector [data-action]')?.dataset
        .action;
    const tpl = document.createElement('template');
    tpl.innerHTML = inspector(config);
    const next = tpl.content.firstElementChild,
      content = next.querySelector('.inspector-content');
    if (model.edge) {
      const { line, segments } = model.edge;
      next
        .querySelector('.preview-toolbar')
        .insertAdjacentHTML('beforeend', b('取消选择', 'ex-clear-selection', '', 'inline-action'));
      const facts = new Map(segments.map(s => [s.record.id, s]));
      content.innerHTML = `<h3>${e(record(line.from)?.name)} · ${e(record(line.to)?.name)}</h3><p class="small muted">${facts.size} 条可用关系知识</p>${graphDutyKnowledge(claims(), config.selected)}<section class="object-section"><h3>关系依据</h3>${[...facts.values()].map(s => `<div class="business-knowledge-row">${b(e(s.record.name), 'open-record', `data-id="${e(s.record.id)}"`, 'text-title')}<p class="small muted">${e(record(s.from)?.name)} → ${e(record(s.to)?.name)} · ${e(s.label)}</p><p class="small muted">${e(ctx.scope(s.record))}</p></div>`).join('')}</section>`;
    } else {
      const toggle = next.querySelector('[data-action="ex-expand"]');
      if (toggle && !model.toggle) toggle.remove();
      else if (toggle && model.expanded.includes(model.selected)) toggle.textContent = '收起关联';
      if (model.selected === model.seed) next.querySelector('[data-action="ex-remove"]')?.remove();
    }
    if (roster) {
      content.dataset.teamDetails = '';
      if (roster.replace) {
        content.innerHTML = roster.body();
        if (!next.querySelector('[data-action="ex-clear-selection"]'))
          next
            .querySelector('.preview-toolbar')
            .insertAdjacentHTML(
              'beforeend',
              b('取消选择', 'ex-clear-selection', '', 'inline-action')
            );
      } else {
        const related = content.querySelector('.object-section');
        if (related) related.insertAdjacentHTML('beforebegin', roster.body());
        else content.insertAdjacentHTML('beforeend', roster.body());
      }
    }
    const same =
      aside.dataset.object === model.selected && aside.dataset.edge === value.selectedRelation;
    next.dataset.selection = signature;
    next.dataset.object = model.selected;
    next.dataset.edge = value.selectedRelation;
    aside.replaceWith(next);
    if (same) content.scrollTop = scroll;
    if (focus) next.querySelector('[data-action="' + focus + '"]')?.focus({ preventScroll: true });
  }

  function mount() {
    const project = teamExplorer.embedded();
    if (teamExplorer.standalone()) {
      teamExplorer.mount();
      return;
    }
    const canvas = document.getElementById('network-canvas');
    if (!canvas) return;
    const value = current(),
      data = graph(),
      config = value.config;
    if (usesBranches(config)) {
      const business = buildKnowledgeGraph(records(), claims(), { showIsolated: true }),
        index = indexExploration(business);
      if (index.nodes.has(config.seeds[0])) {
        const labels = new Map(types().map(t => [t.typeKey, typeName(t)]));
        networkOntology = state.ontology;
        network = project
          ? teamExplorer.mount({
              host: canvas,
              config,
              business: index,
              data: business,
              labels,
              notify: updateBranch,
            })
          : mountRelationCanvas(canvas, config, index, labels, updateBranch);
        return;
      }
    }
    if (!config.ids.length && config.mode === 'all') config.ids = data.nodes.map(n => n.id);
    networkOntology = state.ontology;
    network = mountNetwork(canvas, data, {
      key: `exploration-${state.ontology}`,
      selected: config.selected,
      emphasis: value.emphasis || [],
      initial: { positions: config.positions, viewport: config.viewport },
      pinned: config.pinned,
      labels: config.labels,
      onDragPin: id => {
        config.pinned = [...new Set([...config.pinned, id])];
        config.selected = [id];
        syncNetworkSelection();
      },
      onChange: snapshot => {
        if (snapshot.positions) config.positions = { ...config.positions, ...snapshot.positions };
        if (snapshot.viewport) config.viewport = snapshot.viewport;
        persist();
      },
      onSelect: ids => {
        config.selected = ids;
        syncNetworkSelection();
      },
      onEdge: id => {
        const edge = data.edges.find(x => x.id === id);
        if (edge)
          show(
            '关系依据',
            `<p>${e(edge.label)}</p><p class="scope">${e(ctx.scope(edge.record))}</p><p class="prose">${e(edge.record.text)}</p>${b('打开知识详情', 'ex-evidence', `data-id="${e(edge.record.id)}"`, 'primary')}`
          );
      },
    });
    persist();
  }
  function show(title, body, action) {
    previousFocus = document.activeElement;
    dialogAction = action;
    if (!dialog) {
      dialog = document.createElement('dialog');
      dialog.className = 'workspace-dialog';
      dialog.setAttribute('aria-labelledby', 'exploration-title');
      document.body.append(dialog);
      dialog.addEventListener('keydown', event => trapDialogFocus(dialog, event));
      dialog.addEventListener('cancel', event => {
        event.preventDefault();
        close();
      });
      dialog.addEventListener('submit', async event => {
        event.preventDefault();
        const button = event.submitter;
        button.disabled = true;
        try {
          await submit(new FormData(event.target));
        } catch (error) {
          dialog.querySelector('[role="alert"]').textContent = error.message;
        } finally {
          button.disabled = false;
        }
      });
    }
    dialog.innerHTML = `<header class="modal-head"><h2 id="exploration-title">${title}</h2>${b(icon('close'), 'ex-close', 'aria-label="关闭对话框" title="关闭"', 'icon-only dialog-close')}</header><div class="modal-body">${action ? `<form>${body}<p class="form-error" role="alert"></p><div class="form-actions">${b('取消', 'ex-close')}<button type="submit" class="primary">${action === 'expand' ? '展开所选对象' : '保存'}</button></div></form>` : body}</div>`;
    if (!dialog.open) dialog.showModal();
    queueMicrotask(() =>
      (dialog.querySelector('input') || dialog.querySelector('button'))?.focus()
    );
  }
  function close() {
    dialog?.close();
    previousFocus?.isConnected
      ? previousFocus.focus()
      : document.querySelector('#network-canvas')?.focus();
  }
  async function submit(form) {
    const value = current();
    if (dialogAction === 'expand') {
      localize();
      value.config.ids = [...new Set([...value.config.ids, ...form.getAll('neighbor')])];
      value.config.mode = 'local';
      close();
      update();
      return;
    }
    const name = String(form.get('name') || '').trim(),
      rename = dialogAction === 'rename',
      target = rename ? value.renameTarget : null;
    const payload = {
      name,
      config: rename ? target.config : saveConfig(),
      ...(rename ? { id: target.id, expectedRevision: target.revision } : {}),
    };
    const saved = await api(
      `/api/explorations?ontology=${encodeURIComponent(state.ontology)}`,
      payload
    );
    if (!rename || value.saved?.id === saved.id) value.saved = saved;
    close();
    persist();
    if (rename) await list();
    else toast('探索已保存，可从“已保存探索”再次打开');
    render();
  }
  function saveConfig() {
    capture(false);
    const config = current().config,
      data = graph(),
      ids = [...new Set([...config.ids, ...data.nodes.map(n => n.id)])],
      known = new Set(ids);
    const claimIds = network?.isBranchCanvas
      ? config.claimIds
      : [...new Set(data.edges.map(edge => edge.record.id))];
    const { branchState, teamOverlay, ...settings } = config;
    const branches = {};
    if (branchState && config.seeds.length === 1 && config.mode === 'local') {
      const members = list => list.filter(id => known.has(id));
      branches.branchState = {
        ...branchState,
        expanded: members(branchState.expanded),
        added: members(branchState.added),
        hidden: members(branchState.hidden),
      };
    }
    return {
      ...settings,
      ...branches,
      ...(teamExplorer.embedded() && teamOverlay ? { teamOverlay } : {}),
      ids,
      claimIds,
      pinned: config.pinned.filter(id => known.has(id)),
      positions: Object.fromEntries(
        Object.entries(config.positions).filter(([id]) => known.has(id))
      ),
    };
  }
  async function list() {
    const items = await api(`/api/explorations?ontology=${encodeURIComponent(state.ontology)}`);
    show(
      '已保存探索',
      items
        .map(
          item =>
            `<section class="section"><h3>${e(item.name)}</h3><p class="small muted">${item.objectCount} 个对象 · 保存于 ${date(item.updatedAt)}</p><div class="toolbar">${b('打开', 'ex-open', `data-id="${item.id}"`, 'primary')}${b('重命名', 'ex-rename', `data-id="${item.id}"`)}${b('移除', 'ex-delete', `data-id="${item.id}" data-revision="${item.revision}"`)}</div></section>`
        )
        .join('') || '<p>还没有保存的探索。调整画布后点击“保存探索”。</p>'
    );
  }
  function localize() {
    const value = current();
    if (value.config.mode === 'all') value.config.ids = graph().nodes.map(n => n.id);
    value.config.mode = 'local';
  }
  function start(ids) {
    const origin = { hash: location.hash, scrollY: window.scrollY, historyState: history.state };
    capture();
    go('graph', undefined, { subview: 'graph', readingId: '' });
    history.replaceState({ ...history.state, returnTo: origin }, '', location.hash);
    render();
    current().pendingSeeds = [...ids];
    show(
      '开始关系探索',
      `<p>已选择 ${ids.length} 个对象。</p><div class="form-actions">${b('添加到当前画布', 'ex-start-add')}${b('从所选对象新建探索', 'ex-start-new', '', 'primary')}</div>`
    );
  }
  async function handle(action, data) {
    if (teamExplorer.handle(action, data)) return true;
    if (action === 'object-graph') {
      start([data.id]);
      return true;
    }
    if (!action.startsWith('ex-')) return false;
    const value = current(),
      config = value.config;
    if (action === 'ex-home') {
      toggleSettings(false);
      if (network?.isBranchCanvas) {
        network.restart();
        capture(false);
        return true;
      }
      const seeds = config.seeds.filter(id => record(id));
      if (!seeds.length) return true;
      capture();
      const initial = startConfig(seeds),
        known = new Set(initial.ids);
      const pinned = config.pinned.filter(id => known.has(id));
      value.config = {
        ...initial,
        kinds: [...new Set([...config.kinds, ...seeds.map(id => record(id).kind)])],
        relation: config.relation,
        pinned,
        positions: Object.fromEntries(
          Object.entries(config.positions).filter(([id]) => pinned.includes(id))
        ),
      };
      value.notice = '已回到探索起点。';
      update();
      return true;
    }
    if (network?.isBranchCanvas) {
      if (action === 'ex-expand') {
        network.toggle(config.selected[0]);
        return true;
      }
      if (action === 'ex-clear-selection') {
        network.select('');
        return true;
      }
      if (action === 'ex-layout') {
        network.relayout();
        toggleSettings(false, true);
        return true;
      }
      if (action === 'ex-remove') {
        network.removeSelection();
        return true;
      }
      if (action === 'ex-pin') {
        const id = config.selected[0];
        config.pinned = config.pinned.includes(id)
          ? config.pinned.filter(k => k !== id)
          : [...config.pinned, id];
        network.pin();
        return true;
      }
      if (action === 'ex-add') {
        const kind = record(data.id)?.kind;
        if (!kind) return true;
        value.searchOpen = false;
        refreshSearch();
        if (!config.kinds.includes(kind)) {
          config.kinds.push(kind);
          const input = document.getElementById('graph-kind-' + kind);
          if (input) input.checked = true;
          if (teamExplorer.embedded() && kind === 'person') {
            capture();
            update();
          } else network.setTypes(config.kinds, config.relation);
        }
        network.findObject(data.id);
        return true;
      }
    }
    if (action === 'ex-network') {
      capture();
      value.presentation = 'network';
      value.searchOpen = false;
      update();
      document.getElementById('network-canvas')?.focus({ preventScroll: true });
    }
    if (action === 'ex-toggle-core') {
      capture();
      value.showAllNetwork = !value.showAllNetwork;
      value.config.viewport = null;
      update();
    }
    if (action === 'ex-group') {
      value.group = data.kind;
      value.searchOpen = true;
      value.searchPage = 0;
      value.query = '';
      update();
      document.getElementById('graph-search')?.focus();
    }
    if (action === 'ex-search-page') {
      value.searchPage = Number(data.page);
      refreshSearch();
    }
    if (action === 'ex-search-close') {
      document.getElementById('graph-search')?.focus();
      value.searchOpen = false;
      refreshSearch();
    }
    if (action === 'ex-settings') {
      toggleSettings(!settingsOpen, true);
      return true;
    }
    if (action === 'ex-close') close();
    if (action === 'ex-new') {
      capture();
      teamExplorer.restore(null);
      value.presentation = 'network';
      value.searchOpen = false;
      value.config = { ...fresh(), mode: 'local' };
      value.saved = null;
      value.notice = '';
      update();
      document.getElementById('graph-search')?.focus();
    }
    if (action === 'ex-global') {
      capture();
      teamExplorer.restore(null);
      value.presentation = 'overview';
      value.searchOpen = false;
      value.config = { ...fresh(), positions: config.positions, viewport: config.viewport };
      value.saved = null;
      value.notice = '';
      update();
      document.getElementById('graph-overview-title')?.focus({ preventScroll: true });
    }
    if (action === 'ex-save') {
      capture(false);
      show(
        '保存探索',
        field('探索名称', 'name', value.saved ? `${value.saved.name} 副本` : '', {
          required: true,
        }),
        'save'
      );
    }
    if (action === 'ex-update') {
      const saved = await api(`/api/explorations?ontology=${encodeURIComponent(state.ontology)}`, {
        id: value.saved.id,
        expectedRevision: value.saved.revision,
        name: value.saved.name,
        config: saveConfig(),
      });
      value.saved = saved;
      update();
      toast('当前探索已更新');
    }
    if (action === 'ex-list') await list();
    if (action === 'ex-open') {
      const saved = await api(
        `/api/explorations?ontology=${encodeURIComponent(state.ontology)}&id=${encodeURIComponent(data.id)}`
      );
      capture();
      teamExplorer.restore(saved.config.teamOverlay);
      value.config = saved.config;
      value.presentation = 'network';
      value.searchOpen = false;
      value.saved = saved;
      value.notice =
        saved.changed || saved.missingObjectIds.length || saved.unavailableClaimIds.length
          ? `按当前数据打开：${saved.missingObjectIds.length} 个对象已失效，${saved.unavailableClaimIds.length} 条原关系知识当前不可用。保留其余位置，不恢复旧事实。`
          : '';
      close();
      update();
    }
    if (action === 'ex-rename') {
      value.renameTarget = await api(
        `/api/explorations?ontology=${encodeURIComponent(state.ontology)}&id=${encodeURIComponent(data.id)}`
      );
      show(
        '重命名探索',
        field('探索名称', 'name', value.renameTarget.name, { required: true }),
        'rename'
      );
    }
    if (action === 'ex-delete')
      show(
        '移除保存的探索',
        `<p>只移除这份配置，对象、知识和关系继续保留。</p><div class="form-actions">${b('取消', 'ex-close')}${b('移除这份探索', 'ex-confirm-delete', `data-id="${e(data.id)}" data-revision="${e(data.revision)}"`, 'primary')}</div>`
      );
    if (action === 'ex-confirm-delete') {
      await api(`/api/explorations/remove?ontology=${encodeURIComponent(state.ontology)}`, {
        id: data.id,
        expectedRevision: Number(data.revision),
      });
      if (value.saved?.id === data.id) value.saved = null;
      persist();
      await list();
      render();
    }
    if (action === 'ex-evidence') {
      close();
      ctx.openRecord(data.id);
    }
    if (action === 'ex-start-new' || action === 'ex-start-add') {
      capture();
      const ids = value.pendingSeeds || [];
      value.presentation = 'network';
      value.searchOpen = false;
      if (action === 'ex-start-new') {
        teamExplorer.restore(null);
        value.config = startConfig(ids);
        value.saved = null;
      } else {
        localize();
        if (config.branchState)
          config.branchState.added = [
            ...new Set([
              ...config.branchState.added,
              ...ids.filter(id => !config.ids.includes(id)),
            ]),
          ];
        config.ids = [...new Set([...config.ids, ...ids])];
        config.selected = ids;
      }
      close();
      update();
    }
    if (action === 'ex-add') {
      capture();
      if (
        (config.mode === 'all' && value.presentation !== 'network') ||
        (config.mode === 'local' && !config.seeds.length && !config.ids.length)
      ) {
        value.config = startConfig([data.id]);
        value.saved = null;
      } else {
        localize();
        config.ids = [...new Set([...config.ids, data.id])];
        config.selected = [data.id];
        if (!config.kinds.includes(record(data.id)?.kind)) config.kinds.push(record(data.id).kind);
      }
      value.presentation = 'network';
      value.searchOpen = false;
      update();
      if (network?.focus) network.focus(data.id);
      else network?.ensureVisible(data.id);
    }
    if (action === 'ex-clear-selection') {
      config.selected = [];
      syncNetworkSelection();
    }
    if (action === 'ex-pin') {
      config.pinned = config.selected.every(id => config.pinned.includes(id))
        ? config.pinned.filter(id => !config.selected.includes(id))
        : [...new Set([...config.pinned, ...config.selected])];
      syncNetworkSelection();
      toast('固定状态已更新');
    }
    if (action === 'ex-remove') {
      capture();
      localize();
      config.ids = config.ids.filter(id => !config.selected.includes(id));
      config.pinned = config.pinned.filter(id => config.ids.includes(id));
      config.seeds = config.seeds.filter(id => config.ids.includes(id));
      for (const id of config.selected) delete config.positions[id];
      config.selected = [];
      update();
    }
    if (action === 'ex-expand') {
      capture(false);
      const groups = explorationNeighbors(
        records(),
        claims(),
        config.selected,
        config.mode === 'all' ? graph().nodes.map(n => n.id) : config.ids
      );
      show(
        '展开关联',
        groups
          .map(
            group =>
              `<fieldset class="agent-fieldset"><legend>${e(group.label)} · ${group.ids.length} 个关联对象 · 新增 ${group.newIds.length} 个</legend>${group.objects.map(o => `<label class="checkbox"><input type="checkbox" name="neighbor" value="${e(o.id)}" checked>${e(o.name)}${config.ids.includes(o.id) ? '（已在画布）' : ''}</label>`).join('')}</fieldset>`
          )
          .join('') || '<p>所选对象暂无当前可用关系。</p>',
        'expand'
      );
    }
    if (action === 'ex-layout') {
      network?.layout(config.layout);
      persist();
    }
    if (action === 'ex-fit') network?.fit();
    if (action === 'ex-zoom-in') network?.zoom(1.25);
    if (action === 'ex-zoom-out') network?.zoom(0.8);
    return true;
  }
  function change(target) {
    if (teamExplorer.change(target)) return true;
    const value = current(),
      config = value.config;
    if (target.dataset.filter === 'exSearchKind') {
      value.group = target.value === 'all' ? '' : target.value;
      const summary = target.closest('details').querySelector('summary');
      summary.title = target.selectedOptions[0].textContent;
      summary.querySelector('.knowledge-filter-values').textContent = summary.title;
      value.searchOpen = true;
      value.searchPage = 0;
      refreshSearch();
      return true;
    }
    if (
      network?.isBranchCanvas &&
      (target.dataset.exKind || target.dataset.filter === 'exRelation')
    ) {
      if (target.dataset.exKind)
        config.kinds = target.checked
          ? [...new Set([...config.kinds, target.dataset.exKind])]
          : config.kinds.filter(k => k !== target.dataset.exKind);
      else config.relation = target.value;
      if (teamExplorer.embedded() && target.dataset.exKind === 'person') {
        capture();
        update();
        document.getElementById('graph-kind-person')?.focus({ preventScroll: true });
        return true;
      }
      network.setTypes(config.kinds, config.relation);
      return true;
    }
    if (
      network &&
      !network.isBranchCanvas &&
      (target.dataset.exKind || target.dataset.filter === 'exRelation')
    ) {
      capture();
      if (target.dataset.exKind)
        config.kinds = target.checked
          ? [...new Set([...config.kinds, target.dataset.exKind])]
          : config.kinds.filter(k => k !== target.dataset.exKind);
      else config.relation = target.value;
      const present = new Set(graph().nodes.map(n => n.id));
      config.selected = config.selected.filter(id => present.has(id));
      update();
      if (present.size) network?.layout(config.layout);
      return true;
    }
    if (target.dataset.exKind) {
      config.kinds = target.checked
        ? [...new Set([...config.kinds, target.dataset.exKind])]
        : config.kinds.filter(k => k !== target.dataset.exKind);
      update();
      return true;
    }
    if (target.dataset.exEmphasis) {
      value.emphasis = target.checked
        ? [...new Set([...(value.emphasis || []), target.dataset.exEmphasis])]
        : value.emphasis.filter(k => k !== target.dataset.exEmphasis);
      syncNetworkSelection();
      return true;
    }
    if (target.hasAttribute('data-ex-isolated')) {
      config.showIsolated = target.checked;
      update();
      return true;
    }
    const map = { exRelation: 'relation', exLayout: 'layout', exLabels: 'labels' };
    if (map[target.dataset.filter]) {
      config[map[target.dataset.filter]] = target.value;
      if (target.dataset.filter === 'exLayout') {
        capture();
        if (teamExplorer.embedded()) {
          config.positions = Object.fromEntries(
            Object.entries(config.positions).filter(([id]) => config.pinned.includes(id))
          );
          config.viewport = null;
          if (config.teamOverlay)
            config.teamOverlay.positions = Object.fromEntries(
              Object.entries(config.teamOverlay.positions).filter(([id]) =>
                config.teamOverlay.pinned.includes(id)
              )
            );
        }
        update();
        if (!network?.isBranchCanvas) network?.layout(config.layout);
        return true;
      }
      update();
      return true;
    }
    return false;
  }
  function refreshSearch() {
    const value = current(),
      results = document.getElementById('graph-search-results');
    if (results) {
      results.hidden = !value.searchOpen;
      results.innerHTML = value.searchOpen ? searchResults() : '';
    }
    persist();
  }
  onSearchInput(document, '#graph-search', input => {
    if (ctx.isActive && !ctx.isActive()) return;
    const value = current();
    value.query = input.value;
    value.searchPage = 0;
    value.searchOpen = true;
    refreshSearch();
  });
  document.addEventListener('focusin', event => {
    if (ctx.isActive && !ctx.isActive()) return;
    if (event.target.id === 'graph-search') {
      current().searchOpen = true;
      refreshSearch();
    }
  });
  document.addEventListener('click', event => {
    if (ctx.isActive && !ctx.isActive()) return;
    if (settingsOpen && !event.target.closest('.graph-settings')) toggleSettings(false);
    if (
      state.view === 'graph' &&
      current().searchOpen &&
      !event.target.closest('.graph-search-anchor') &&
      !event.target.closest('[data-action="ex-group"]')
    ) {
      current().searchOpen = false;
      refreshSearch();
    }
  });
  function escape() {
    if (teamExplorer.escape()) return true;
    if (dialog?.open) {
      close();
      return true;
    }
    if (settingsOpen) {
      toggleSettings(false, true);
      return true;
    }
    if (state.view === 'graph' && current().searchOpen) {
      current().searchOpen = false;
      refreshSearch();
      return true;
    }
    if (
      network?.isBranchCanvas &&
      (current().config.selected.length ||
        current().selectedRelation ||
        (teamExplorer.embedded() && state.teamFocus))
    ) {
      network.select('');
      return true;
    }
    if (state.view === 'graph' && current().config.selected.length) {
      current().config.selected = [];
      syncNetworkSelection();
      return true;
    }
    return false;
  }
  return {
    html,
    mount,
    capture,
    handle,
    change,
    escape,
    start,
    suspend() {
      if (dialog?.open) close();
    },
  };
}
