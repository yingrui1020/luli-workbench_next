import { ownershipSummary, historyOptions } from '../people/organization-knowledge.mjs';
import {
  utilityButton,
  columnMenu,
  listActions,
  ontologySearch,
  ontologyFilters,
  ontologyOrder,
  ontologyToolbar,
} from '../core/list-controls.mjs';
import {
  escape as e,
  button as b,
  icon,
  date,
  typeDescription,
  referencePending,
  trapDialogFocus,
} from '../core/ui.mjs';
import { documentHeadings } from '../core/reading-markdown.mjs';
import { TERM_CONCEPT_FILTER, TERM_DEFINITION_FILTER } from '../core/workbench-route.mjs';
import {
  typeName,
  knowledgeTypeName,
  knowledgeRefs,
  objectsOf,
  relatedKnowledge,
  usableKnowledgeCounts,
  relationRules,
  ruleClaims,
  filterKnowledge,
  filterObjects,
  knowledgeSearchPattern,
  knowledgeExcerpt,
} from './ontology-model.mjs';
import { findTopics, matchingTopicIds } from './overview-catalog.mjs';
import { primaryView } from '../core/workspace-state.mjs';

export function highlightSearchText(value, globalPattern) {
  const text = String(value ?? '');
  if (!globalPattern) return e(text);
  const matcher = globalPattern.global ? globalPattern : new RegExp(globalPattern.source, 'giu');
  let html = '',
    end = 0;
  for (const match of text.matchAll(matcher)) {
    html += e(text.slice(end, match.index)) + '<mark>' + e(match[0]) + '</mark>';
    end = match.index + match[0].length;
  }
  return html + e(text.slice(end));
}

export function createOntologyWorkspace(ctx) {
  const {
    state,
    records,
    types,
    claims,
    record,
    go,
    url,
    render,
    filterSelect,
    empty,
    pagination,
    claimDetail,
    renderGuideBody,
    summaryView,
  } = ctx;
  let graph;
  async function loadGraph() {
    if (!graph) {
      const { createExplorationView } = await import('./exploration-view.mjs');
      graph ??= createExplorationView({ ...ctx, headerManagesExpand: true });
    }
    return graph;
  }
  const columnKey = name => `ontology:${state.ontology}:${name}`;
  let tocKey = '',
    tocActive = '';
  const choices = {
    guide: [
      ['guide', '指南'],
      ['summary', '综述'],
    ],
    library: [
      ['explore', '知识探索'],
      ['list', '知识清单'],
      ['graph', '知识关系'],
    ],
    structure: [
      ['objects', '对象类型'],
      ['knowledge', '知识类型'],
      ['rules', '关系规则'],
    ],
  };
  const follow = (view, id, patch) => {
    const origin = { hash: location.hash, scrollY: window.scrollY, historyState: history.state };
    go(view, id, patch);
    history.replaceState({ ...history.state, returnTo: origin }, '', location.hash);
    render();
  };
  const objects = () => objectsOf(records(), types());
  const typeFor = kind => types().find(t => t.typeKey === kind);
  const search = (label, placeholder) =>
    ontologySearch({ id: 'list-filter', value: state.filter, placeholder, label });
  const termHelp = selected =>
    selected
      ? `<details class="scope"><summary>术语如何收录</summary><p>提炼业务知识时，工作台会从资料里查找缩写、全称和别名。有依据的释义经审查发布后，就能在这里查到。遇到只有缩写的原文，会留下出处，等后续资料补充。团队用名以业务资料或团队说明为准。</p></details>`
      : '';
  const selectRow = (id, label, selected, attr = 'data-object-select') =>
    `<label class="checkbox"><input id="select-${e(id)}" type="checkbox" ${attr}="${e(id)}" aria-label="${e(label)}" ${selected ? 'checked' : ''}></label>`;
  function viewbar() {
    const group = choices[primaryView(state.view)];
    if (!group) return '';
    const sub = state.view === 'graph' ? 'graph' : state.subview;
    return `<div class="workspace-viewbar"><div class="view-segments" role="tablist" aria-label="${primaryView(state.view) === 'guide' ? '指南与综述' : primaryView(state.view) === 'library' ? '业务知识' : '知识结构'}视图">${group.map(([id, label]) => b(label, 'ow-view', `id="view-${id}" data-sub="${id}" role="tab" aria-controls="workspace-panel" aria-selected="${id === sub}" tabindex="${id === sub ? 0 : -1}"`, `view-segment ${id === sub ? 'active' : ''}`)).join('')}</div></div>`;
  }
  function readingDocument() {
    const summary = state.subview === 'summary',
      ontology = record(state.ontology),
      doc = summary ? state.data.summary.document : null,
      body = summary ? doc?.body || '' : ontology.body || '',
      prefix = summary ? 'overview' : 'guide';
    return { summary, ontology, doc, body, prefix, headings: documentHeadings(body) };
  }
  function readerToc() {
    if (state.view !== 'guide' || state.source) {
      tocKey = '';
      return '';
    }
    const { prefix, headings } = readingDocument(),
      key = state.ontology + ':' + prefix;
    if (key !== tocKey) {
      tocKey = key;
      tocActive = headings.length ? prefix + '-' + headings[0].id : '';
    }
    if (!headings.length) return '';
    const level = Math.min(...headings.map(h => h.level));
    return `<aside class="reader-toc" aria-labelledby="reader-toc-title"><p id="reader-toc-title">目录</p><nav id="reader-toc-menu" class="reader-toc-menu" aria-label="文档目录">${headings.map(h => b(e(h.title), 'ow-heading', `id="toc-${prefix}-${e(h.id)}" data-target="${prefix}-${e(h.id)}" data-depth="${Math.min(3, h.level - level)}" ${tocActive === prefix + '-' + h.id ? 'aria-current="location"' : ''}`, 'toc-entry')).join('')}</nav></aside>`;
  }
  function setReadingHeading(target) {
    if (!target) return;
    tocActive = target.id;
    const label = document.getElementById('reader-section');
    if (label) label.textContent = target.textContent;
    document.querySelectorAll('#reader-toc-menu [data-target]').forEach(button => {
      if (button.dataset.target === tocActive) {
        button.setAttribute('aria-current', 'location');
        const toc = button.closest('.reader-toc'),
          area = toc.getBoundingClientRect(),
          item = button.getBoundingClientRect();
        if (item.top < area.top) toc.scrollTop += item.top - area.top;
        else if (item.bottom > area.bottom) toc.scrollTop += item.bottom - area.bottom;
      } else button.removeAttribute('aria-current');
    });
  }
  function guide() {
    const { summary, ontology, doc, body, prefix } = readingDocument();
    const autoOverview =
      summary && ontology.constructionMode === 'manual'
        ? `<span class="guide-policy-status"><span class="badge ${state.data.overviewEnabled ? 'is-success' : ''}">自动更新：${state.data.overviewEnabled ? '已开启' : '已关闭'}</span>` +
          b(
            state.data.overviewEnabled ? '关闭自动更新' : '开启自动更新',
            'overview-policy',
            '',
            'inline-action'
          ) +
          '</span>'
        : '';
    return `<section class="content-panel guide-reader"><div class="work-heading"><h2>${summary ? '业务综述' : '提炼与判断规则'}</h2><div class="head-actions">${summary ? b('整理综述', 'agent-start', 'data-task="overview"' + (!(state.data.hasClaims ?? claims().length) ? ' disabled title="请先确认并发布知识"' : '')) : ''}${autoOverview}${b(summary ? '编辑综述' : '编辑指南', summary ? 'edit-overview' : 'edit', `data-id="${e(ontology.id)}"`, 'secondary')}</div></div><div class="reader-toolbar compact"><div class="reader-tools"><span id="reader-section" class="small muted"></span></div><span class="small muted">${summary && !body ? '尚未生成' : `保存于 ${date(doc?.updatedAt || ontology.updatedAt)} · 第 ${doc?.revision ?? ontology.version ?? 1} 版`}</span></div>${doc?.stale ? '<p class="scope reader-notice" role="status">相关知识或依据已有变化，请核对综述中的引用。</p>' : ''}${doc?.knowledgeSync && !['processed', 'no_change'].includes(doc.knowledgeSync.state) ? '<p class="scope reader-notice">你编辑的综述已保存，相关知识仍待核对。</p>' : ''}<div class="reader-content">${readerToc()}<div class="reading-document">${summary && !body ? `<div class="empty"><p>尚未建立业务综述</p><p>先选择资料并提炼知识，确认后再整理综述。也可以直接手工编写。</p><div class="form-actions">${b('提炼业务知识', 'extract-knowledge', '', 'primary')}</div></div>` : renderGuideBody(body || '写清这个本体涵盖哪些业务、要回答哪些问题，以及如何提炼、核对和维护知识。', prefix)}</div></div>${!summary ? `<p class="small muted reader-footer">${ontology.guideHumanModified ? '包含人工修改，Agent 改写须经确认。' : '由本体管理 Agent 起草和维护，可直接修改。'}</p>` : ''}</section>`;
  }
  const objectLink = id =>
    b(
      e(record(id)?.name || '对象已不存在'),
      'open-record',
      `data-id="${e(id)}"`,
      'inline-action content-link'
    );
  function knowledgeLine(c) {
    return `<div class="business-knowledge-row"><div class="detail-meta"><span class="badge ${c.usable ? '' : 'amber'}">${c.organizationHistory ? '历史记录' : c.usable ? '当前可用' : e(c.applicability?.label || ctx.labels[c.effectiveState] || '当前不可用')}</span><span>${e(knowledgeTypeName(c, record(c.objectId)))}</span></div>${b(e(c.name), 'open-record', `id="knowledge-${e(c.id)}" data-id="${e(c.id)}"`, 'text-title')}<p class="knowledge-excerpt">${e(c.text)}</p><p class="small muted">${e(ctx.scope(c))}${c.evidence?.length ? ` · ${c.evidence.length} 处引用 ${referencePending()}` : ''}</p></div>`;
  }
  function objectFields(item) {
    const type = typeFor(item.kind);
    return `<dl class="time-facts">${(type?.fields || [])
      .map(def => {
        const value = item.fields?.[def.key];
        return `<dt>${e(def.label)}</dt><dd>${def.type === 'reference' && value ? objectLink(value) : def.type === 'referenceList' ? (value || []).map(objectLink).join('、') : e(value ?? '未填写')}</dd>`;
      })
      .join(
        ''
      )}</dl>${item.kind === 'person' && !item.mergedInto ? `<div class="toolbar">${item.identityStatus !== 'confirmed' ? b('核实人员身份', 'verify-identity', `data-id="${e(item.id)}"`, 'inline-action') : ''}${b('合并重复身份', 'merge-person', `data-id="${e(item.id)}"`, 'inline-action')}</div>` : ''}${b('查看类型定义', 'ow-type', `data-kind="${e(item.kind)}"`, 'inline-action')}${ctx.evidence(item.evidence, 'object')}`;
  }
  function collaboration(item, related) {
    const assignments = related.filter(c => c.usable && c.claimType === 'assignment'),
      relations = related.filter(c => c.usable && c.claimType === 'relation');
    return `${assignments.length ? `<section class="object-section"><h3>人员与职责 <span class="muted">${assignments.length} 条任职</span></h3><div class="table-wrap"><table class="data-table collaboration-table"><thead><tr><th>人员</th><th>角色与组织</th><th>适用范围</th><th>知识依据</th></tr></thead><tbody>${assignments.map(c => `<tr><td>${objectLink(c.personId)}</td><td>${objectLink(c.roleId)}<br>${objectLink(c.orgUnitId)}</td><td>${e(ctx.scope(c))}</td><td>${b('查看任职', 'open-record', `data-id="${e(c.id)}"`, 'inline-action content-link')}</td></tr>`).join('')}</tbody></table></div></section>` : ''}${
      relations.length
        ? `<section class="object-section"><h3>相关对象 <span class="muted">${relations.length} 条关系</span></h3>${relations
            .map(
              c =>
                `<div class="business-knowledge-row"><div class="toolbar compact"><span>${knowledgeRefs(
                  c
                )
                  .filter(id => id !== item.id)
                  .map(objectLink)
                  .join(
                    '、'
                  )}</span>${b('查看关系依据', 'open-record', `data-id="${e(c.id)}"`, 'inline-action content-link')}</div><p class="knowledge-excerpt">${e(c.text || c.name)}</p><p class="small muted">${e(ctx.scope(c))}</p></div>`
            )
            .join('')}</section>`
        : ''
    }${!assignments.length && !relations.length ? empty('暂无当前可用的任职或对象关系', b('新增知识', 'new-claim', `data-object="${e(item.id)}"`)) : ''}`;
  }
  function objectReader(item) {
    const related = relatedKnowledge(claims(), item.id),
      usable = related.filter(c => c.usable),
      facts = usable.filter(c => c.claimType === 'fact'),
      relations = usable.filter(c => ['assignment', 'relation'].includes(c.claimType)),
      tab = ['overview', 'knowledge', 'relations'].includes(state.objectTab)
        ? state.objectTab
        : 'overview';
    const scoped = claims().filter(
      c => c.scope?.orgUnitId === item.id && !knowledgeRefs(c).includes(item.id)
    );
    const scopeSection = scoped.length
      ? `<section class="object-section"><h3>适用于本组织的知识</h3>${scoped.map(knowledgeLine).join('')}</section>`
      : '';
    const overview =
      scopeSection +
      `<section class="object-section"><div class="toolbar compact"><h3>当前知识</h3>${b(`全部知识 ${related.length}`, 'ow-object-tab', 'data-tab="knowledge"', 'inline-action')}</div>${facts.slice(0, 4).map(knowledgeLine).join('') || '<p class="muted">暂无当前可用的事实与规则。</p>'}${facts.length > 4 ? b(`查看其余 ${facts.length - 4} 条事实与规则`, 'ow-object-tab', 'data-tab="knowledge"', 'inline-action') : ''}</section><section class="object-section"><div class="toolbar compact"><h3>协作与关系</h3>${b(`查看全部 ${relations.length} 条`, 'ow-object-tab', 'data-tab="relations"', 'inline-action')}</div>${relations.slice(0, 3).map(knowledgeLine).join('') || '<p class="muted">暂无当前可用的任职或对象关系。</p>'}</section><details class="object-section"><summary>对象属性与来源 ${referencePending()}</summary>${objectFields(item)}</details>`;
    const knowledge = `<section class="object-section"><div class="toolbar compact"><h3>相关知识</h3><div class="head-actions"><label class="checkbox"><input type="checkbox" data-object-history ${state.objectHistory === '1' ? 'checked' : ''}>包含历史及当前不可用</label>${b('在清单中查看', 'ow-knowledge', `data-id="${e(item.id)}"`, 'inline-action')}${b('新增知识', 'new-claim', `data-object="${e(item.id)}"`, 'inline-action')}</div></div>${(state.objectHistory === '1' ? related : usable).map(knowledgeLine).join('') || empty('当前条件下暂无相关知识')}</section>`;
    return `<article class="object-reader" aria-label="对象阅读区"><div class="detail-meta"><span>${e(typeName(typeFor(item.kind)))}</span>${item.kind === 'person' ? `<span class="badge ${item.identityStatus === 'confirmed' ? '' : 'amber'}">${item.identityStatus === 'confirmed' ? '身份已核实' : '身份未核实'}</span>` : ''}</div><div class="detail-heading"><h2 id="object-reader-title" tabindex="-1">${e(item.name)}</h2><div class="head-actions">${b('编辑', 'edit', `data-id="${e(item.id)}"`, 'inline-action')}${b(`${icon('network')}探索关系`, 'object-graph', `data-id="${e(item.id)}"`)}</div></div>${item.aliases?.length ? `<p class="scope">别名：${e(item.aliases.join('、'))}</p>` : ''}${item.body ? `<p class="prose">${e(item.body)}</p>` : ''}<p class="object-summary small muted">${usable.length} 条当前可用 · ${related.length} 条相关知识 · ${new Set([...(item.evidence || []), ...related.flatMap(c => c.evidence || [])].map(ref => ref.sourceId)).size} 份来源 ${referencePending()}</p><div class="tabs object-tabs" role="tablist" aria-label="对象内容">${[
      ['overview', '概览'],
      ['knowledge', '知识'],
      ['relations', '协作与关系'],
    ]
      .map(([id, label]) =>
        b(
          label,
          'ow-object-tab',
          `id="object-tab-${id}" data-tab="${id}" role="tab" aria-controls="object-content" aria-selected="${tab === id}" tabindex="${tab === id ? 0 : -1}"`,
          `tab ${tab === id ? 'active' : ''}`
        )
      )
      .join(
        ''
      )}</div><div id="object-content" role="tabpanel" aria-labelledby="object-tab-${tab}">${tab === 'overview' ? overview : tab === 'knowledge' ? knowledge : collaboration(item, related)}</div>${ctx.footer(item)}</article>`;
  }
  function explorer() {
    const all = objects(),
      knowledge = claims(),
      counts = usableKnowledgeCounts(knowledge);
    const filtered = filterObjects(all, knowledge, state, counts);
    state.page = Math.min(state.page, Math.max(0, Math.ceil(filtered.length / 20) - 1));
    const shown = filtered.slice(state.page * 20, state.page * 20 + 20),
      selected = state.selectedIds || [],
      item = state.id ? all.find(o => o.id === state.id) : shown[0];
    const kinds = [['all', '全部类型'], ...types().map(t => [t.typeKey, typeName(t)])];
    const selectedKind =
      state.kind === TERM_CONCEPT_FILTER
        ? '术语'
        : kinds.find(([key]) => key === state.kind)?.[1] || '全部类型';
    const fields =
      filterSelect('对象类型', 'kind', state.kind, kinds, {
        concept: [[TERM_CONCEPT_FILTER, '术语']],
      }) +
      `<label class="checkbox"><input id="only-related" type="checkbox" data-filter="onlyRelated" ${state.onlyRelated ? 'checked' : ''}>仅看有可用关系</label>`;
    const toolbar = ontologyToolbar({
      label: '搜索与筛选对象',
      search: search('查找对象', '搜名称、别名或相关知识'),
      filters: ontologyFilters(
        'object-filters',
        '对象筛选条件',
        state.onlyRelated ? selectedKind + ' · 有可用关系' : selectedKind,
        fields
      ),
      order: ontologyOrder(filterSelect, 'objectSort', state.objectSort, state.filter, '知识条数'),
      actions: listActions({
        tools: utilityButton('刷新列表', 'agent-refresh'),
        primary: b('提炼业务知识', 'extract-knowledge', '', 'primary'),
        secondary: b(
          `${icon('plus')}${state.data.sharedIdentities && state.kind === 'person' ? '引用人员' : '新增对象'}`,
          'new-entity',
          state.kind === 'person' ? 'data-kind="person"' : ''
        ),
      }),
    });
    return `${toolbar}${termHelp(state.kind === TERM_CONCEPT_FILTER)}<section class="object-workspace content-panel" data-filter-region="objects"><aside class="object-directory" aria-label="对象目录"><div class="work-heading"><h2>对象目录</h2></div><div class="directory-select">${selectRow('page', '选择当前页', shown.length > 0 && shown.every(o => selected.includes(o.id)), 'data-object-page')}<span>选择当前页</span></div><div class="object-options" data-scroll-key="directory:${e(state.ontology)}:${state.page}:${e(state.filter)}:${e(state.kind)}">${shown.map(o => `<div class="object-option ${o.id === item?.id ? 'active' : ''}">${selectRow(o.id, `选择 ${o.name}`, selected.includes(o.id))}${b(`<span>${e(o.name)}</span><small>${e(o.fields?.category || typeName(typeFor(o.kind)))} · ${counts.get(o.id) || 0} 条可用知识</small>`, 'ow-object', `id="object-${e(o.id)}" data-id="${e(o.id)}" ${item?.id === o.id ? 'aria-current="true"' : ''}`, 'object-option-button')}</div>`).join('') || empty(all.length ? '没有匹配的对象' : '本体尚无对象', all.length ? b('清除筛选', 'ow-clear') : state.data.sharedIdentities && state.kind === 'person' ? '点击「引用人员」，从人员目录选择。' : '点击「新增对象」建立对象。')}</div><footer class="directory-footer">${selected.length ? `<div class="selection-actions"><span>已选 ${selected.length} 个（含其他页）</span>${b('探索所选关系', 'ow-seeds', '', 'primary')}${b('清空', 'ow-clear-selection', '', 'inline-action')}</div>` : ''}${pagination(filtered.length, '个对象')}</footer></aside><div class="object-reading-column">${item ? `${!filtered.some(o => o.id === item.id) ? `<div class="scope outside-filter">当前对象不在筛选结果中。${b('清除筛选', 'ow-clear', '', 'inline-action')}</div>` : ''}${objectReader(item)}` : empty(state.id ? '该对象已不存在，或不在当前本体' : '选择左侧对象，查看知识与协作', state.id ? b('返回对象目录', 'ow-clear') : '')}</div></section>`;
  }
  function knowledgeResults() {
    let rows = claims();
    if (state.topicSection) {
      const ids = matchingTopicIds(
        state.data.topicCatalog?.groups || [],
        state.topicSection,
        state.topic
      );
      rows = rows.filter(c => ids.has(c.id));
    }
    let filtered = filterKnowledge(rows, records(), state);
    const rule = relationRules(types()).find(r => r.id === state.ruleFilter);
    if (rule) {
      const ids = new Set(ruleClaims(rule, claims(), records()).map(c => c.id));
      filtered = filtered.filter(c => ids.has(c.id));
    }
    return { filtered, rule };
  }
  function knowledgeFilters() {
    const types = [
      ['all', '全部类型'],
      ...state.data.knowledgeTypes.map(t => [t.key, t.name]),
      ...historyOptions(claims()),
    ];
    const term = [TERM_DEFINITION_FILTER, '术语释义'];
    const statuses = [
      ['usable', '当前可用'],
      ['all', '全部记录'],
      ['unavailable', '历史及当前不可用'],
    ];
    const label = (options, value) => options.find(([id]) => id === value)?.[1];
    const catalog = state.data.topicCatalog;
    const sectionOptions = (catalog?.sections || []).map(g => [
      g.section,
      g.section + '（' + g.claimCount + '）',
    ]);
    const topicOptions = (catalog?.groups || [])
      .filter(g => g.section === state.topicSection)
      .map(g => [g.topic, g.topic + '（' + g.claimIds.length + '）']);
    if (state.topicSection && !sectionOptions.some(s => s[0] === state.topicSection))
      sectionOptions.push([state.topicSection, state.topicSection + '（0）']);
    if (state.topic && !topicOptions.some(s => s[0] === state.topic))
      topicOptions.push([state.topic, state.topic + '（0）']);
    const sectionFilter = sectionOptions.length
      ? filterSelect('业务分项', 'topicSection', state.topicSection, [
          ['', '全部分项'],
          ...sectionOptions,
        ])
      : '';
    const topicFilter = state.topicSection
      ? filterSelect('业务事项', 'topic', state.topic, [['', '全部事项'], ...topicOptions])
      : '';
    const summary = [
      state.topic || state.topicSection,
      label(statuses, state.claimStatus),
      state.claimType !== 'all' && label([...types, term], state.claimType),
    ]
      .filter(Boolean)
      .join(' · ');
    return ontologyFilters(
      'knowledge-filters',
      '知识筛选条件',
      summary,
      sectionFilter +
        topicFilter +
        filterSelect('知识类型', 'claimType', state.claimType, types, { fact: [term] }) +
        filterSelect('可用状态', 'claimStatus', state.claimStatus, statuses)
    );
  }
  function relatedTopics() {
    if (!state.filter.trim() || state.topic || !state.data.topicCatalog?.groups.length) return '';
    const groups = state.data.topicCatalog.groups.filter(
      g => !state.topicSection || g.section === state.topicSection
    );
    const matches = findTopics(groups, state.filter, records()).slice(0, 4);
    if (!matches.length) return '';
    return (
      '<div class="topic-results"><span class="small muted">相关业务事项</span>' +
      matches
        .map(g =>
          b(
            e(g.topic),
            'ow-topic',
            `data-section="${e(g.section)}" data-topic="${e(g.topic)}" title="${e(g.section)}"`,
            'inline-action content-link'
          )
        )
        .join('') +
      '</div>'
    );
  }
  function highlight(value, globalPattern) {
    return highlightSearchText(value, globalPattern);
  }
  function knowledgeRow(c, selected, pattern, highlightPattern, showUpdated) {
    const references = knowledgeRefs(c);
    const related = knowledgeRefs(c, true).map(id => {
      const object = record(id),
        name = object?.name || '对象已不存在';
      const nameMatches = pattern?.test(name);
      const alias = pattern && !nameMatches && object?.aliases?.find(value => pattern.test(value));
      const label = alias ? `别名 ${alias}（${name}）` : name;
      return {
        label: references.includes(id) ? label : '适用组织 ' + label,
        matched: !!(nameMatches || alias),
      };
    });
    related.sort((a, b) => Number(b.matched) - Number(a.matched));
    const context = [related.map(item => item.label).join('、'), ctx.scope(c)]
      .filter(Boolean)
      .join(' · ');
    const contextOnly = pattern && !pattern.test(c.name || '') && !pattern.test(c.text || '');
    const visibleContext = contextOnly ? knowledgeExcerpt(context, pattern) : context;
    const evidence = c.evidence || [],
      first = evidence[0],
      excerpt = knowledgeExcerpt(c.text, pattern);
    const sourceTitle =
      first && (state.data.sources.find(s => s.id === first.sourceId)?.title || '原始资料');
    return `<tr class="knowledge-list-row ${selected ? 'is-selected' : ''}">
   <td>${b('<span>' + highlight(c.name, highlightPattern) + '</span>', 'ow-read', `id="knowledge-${e(c.id)}" data-id="${e(c.id)}" ${selected ? 'aria-current="true"' : ''}`, 'text-title')}
    ${excerpt ? `<p class="result-excerpt">${highlight(excerpt, highlightPattern)}</p>` : ''}
    <span class="row-summary result-context" title="${e(context)}">${highlight(visibleContext, highlightPattern)}</span>
    ${showUpdated ? `<span class="row-summary">${c.updatedAt ? '更新于 ' + e(date(c.updatedAt)) : '更新时间未记录'}</span>` : ''}</td>
   <td>${e(knowledgeTypeName(c, record(c.objectId)))}<span class="row-summary">${c.organizationHistory ? '历史记录' : c.usable ? '当前可用' : e(ctx.labels[c.effectiveState] || c.applicability?.label || '当前不可用')}</span></td>
   <td>${first ? b(e(sourceTitle), 'evidence', `data-source="${e(first.sourceId)}" data-snapshot="${e(first.snapshotId)}" data-block="${e(first.blockId || '')}" data-image="${e(first.imageId || '')}"`, 'inline-action content-link evidence-title') : `<span class="list-support muted">${c.provenance === 'human' ? '人工维护' : '暂无原文依据'}</span>`}${first || state.knowledgeSort === 'count' ? `<span class="row-summary">${evidence.length} 处引用</span>` : ''}</td>
  </tr>`;
  }
  function knowledge() {
    const { filtered, rule } = knowledgeResults();
    const serverPaged = Boolean(state.data?.slim && state.data?.pagination && !state.ruleFilter);
    const totalCount = serverPaged
      ? (state.data.pagination.total ?? state.data.pagination.claimsTotal ?? filtered.length)
      : filtered.length;
    state.page = Math.min(state.page, Math.max(0, Math.ceil(totalCount / 20) - 1));
    const shown = serverPaged ? filtered : filtered.slice(state.page * 20, state.page * 20 + 20),
      open = state.previewClosed !== '1';
    // A link from the guide can target a claim outside this filtered page.
    const linked = state.id && record(state.id);
    const selected = state.id
        ? (claims().find(c => c.id === state.id) ??
          (linked?.kind === 'claim' && linked.ontologyId === state.ontology ? linked : null))
        : shown[0],
      index = filtered.findIndex(c => c.id === selected?.id);
    const pattern = knowledgeSearchPattern(state.filter);
    const highlightPattern = pattern ? new RegExp(pattern.source, 'giu') : null;
    const showUpdated =
      state.knowledgeSort === 'updated' || (!pattern && state.knowledgeSort === 'auto');
    const openPreview = extra => b('展开阅读区', 'ow-preview-open', `id="preview-open" ${extra}`);
    const previewControl = open
      ? !state.id
        ? openPreview('data-compact-preview-open')
        : ''
      : openPreview('');
    const actions = listActions({
      tools:
        utilityButton('刷新列表', 'agent-refresh') +
        columnMenu(columnKey('knowledge')) +
        previewControl,
      primary: b('提炼业务知识', 'extract-knowledge', '', 'primary'),
      secondary: b(`${icon('plus')}新增知识`, 'new-claim'),
    });
    const toolbar = ontologyToolbar({
      label: '搜索与筛选知识',
      search: search('查找知识', '搜名称、正文、对象或别名'),
      filters: knowledgeFilters(),
      order: ontologyOrder(
        filterSelect,
        'knowledgeSort',
        state.knowledgeSort,
        state.filter,
        '引用次数'
      ),
      actions,
    });
    return `${toolbar}${termHelp(state.claimType === TERM_DEFINITION_FILTER)}${state.objectFilter || state.ruleFilter ? `<div class="toolbar scope context-filter"><span>${state.objectFilter ? `相关对象：${e(record(state.objectFilter)?.name || '对象已不存在')}` : ''}${rule ? `关系规则：${e(typeName(typeFor(rule.from)))} → ${e(rule.label)} → ${e(typeName(typeFor(rule.to)))}` : ''}</span>${b('清除关联条件', 'ow-clear-context', '', 'inline-action')}</div>` : ''}
  <div data-filter-region="knowledge" class="knowledge-workspace ${open ? 'has-preview' : ''} ${open && !state.id ? 'auto-preview' : ''}">
   <section class="content-panel knowledge-table-panel list-table-panel">${relatedTopics()}<div class="table-wrap">
    <table class="data-table knowledge-table" data-column-table="${e(columnKey('knowledge'))}" data-fixed-columns="0">
     <caption class="sr-only">知识列表</caption><colgroup><col><col class="kind"><col class="source-column"></colgroup>
     <thead><tr><th scope="col">知识 / 关联对象</th><th scope="col">类型 / 状态</th><th scope="col">依据 ${referencePending()}</th></tr></thead>
     <tbody>${shown.map(c => knowledgeRow(c, open && c.id === selected?.id, pattern, highlightPattern, showUpdated)).join('') || `<tr><td colspan="3">${empty(claims().length ? '没有符合条件的知识' : '尚未建立知识', claims().length ? b('清除筛选', 'ow-clear') : '选择资料提炼业务知识，也可以手工新增知识。')}</td></tr>`}</tbody>
    </table></div><footer class="list-footer">${pagination(totalCount, '条知识')}</footer>
   </section>${open ? `<aside class="knowledge-preview content-panel" aria-label="知识阅读区"><div class="preview-toolbar"><span class="small muted">${index >= 0 ? `${serverPaged ? state.page * 20 + index + 1 : index + 1} / ${totalCount} 条` : '知识详情'}</span><div class="head-actions">${b('上一条', 'ow-read-step', `id="read-previous" data-index="${index - 1}" ${index <= 0 ? 'disabled' : ''}`)}${b('下一条', 'ow-read-step', `id="read-next" data-index="${index + 1}" ${index < 0 || index >= filtered.length - 1 ? 'disabled' : ''}`)}${b(icon('close'), 'ow-preview-close', 'id="preview-close" aria-label="收起阅读区" title="收起阅读区"', 'icon-only dialog-close')}</div></div><div class="preview-content" data-scroll-key="preview:${e(state.ontology)}:${e(selected?.id || '')}">${selected ? `${index < 0 ? '<p class="scope">这条知识不在当前筛选结果中，筛选条件已保留。</p>' : ''}${claimDetail(selected)}` : empty(state.id ? '该知识已不存在，或不在当前本体' : '选择一条知识开始阅读')}</div></aside>` : ''}</div>`;
  }
  function typeCount(typeKey) {
    const byKind = state.data?.counts?.objectsByKind;
    if (byKind && Object.hasOwn(byKind, typeKey)) return byKind[typeKey];
    return objects().filter(o => o.kind === typeKey).length;
  }
  function claimTypeCount(key) {
    const byType = state.data?.counts?.claimsByType;
    if (byType && Object.hasOwn(byType, key)) return byType[key];
    return claims().filter(c => !c.organizationHistory && c.claimType === key).length;
  }
  function typeList() {
    return `<div class="list-toolbar"><span class="small muted">${types().length} 种对象类型</span>${listActions({ tools: utilityButton('刷新列表', 'agent-refresh') + columnMenu(columnKey('types')), primary: b(`${icon('plus')}新增对象类型`, 'new-type', '', 'primary') })}</div><section class="content-panel object-table-panel list-table-panel"><div class="table-wrap"><table class="data-table schema-table" data-column-table="${e(columnKey('types'))}" data-fixed-columns="0"><colgroup><col class="schema-name"><col><col class="schema-fields"><col class="schema-number"><col class="schema-actions"></colgroup><thead><tr><th scope="col">对象类型</th><th scope="col">用途</th><th scope="col">主要字段</th><th scope="col" class="number">已有对象</th><th scope="col" class="actions">操作</th></tr></thead><tbody>${types()
      .map(
        t =>
          `<tr><td>${b(e(typeName(t)), 'open-record', `data-id="${e(t.id)}"`, 'text-title')}</td><td>${e(typeDescription(t))}<span class="row-summary">${t.evidenceRequired ? 'Agent 新增内容须附原文依据' : t.typeKey === 'person' ? '身份与任职分别核实' : '来源要求见类型定义'}</span></td><td class="list-support-cell">名称、别名、说明${t.fields.length ? '、' + t.fields.map(f => e(f.label)).join('、') : ''}</td><td class="number">${typeCount(t.typeKey)}</td><td class="actions">${b('查看对象', 'ow-objects', `data-kind="${e(t.typeKey)}"`, 'inline-action')}${b('编辑', 'edit', `data-id="${e(t.id)}"`, 'inline-action')}</td></tr>`
      )
      .join(
        ''
      )}</tbody></table></div><footer class="list-footer"><div class="pagination"><span>${types().length} 种对象类型</span><span>点击类型名称查看定义。事实和任职在「业务知识」中维护。</span></div></footer></section>`;
  }
  function knowledgeTypeList() {
    return `<div class="list-toolbar"><span class="small muted">${state.data.knowledgeTypes.length} 种知识类型</span>${listActions({ tools: utilityButton('刷新列表', 'agent-refresh') + columnMenu(columnKey('knowledge-types')) })}</div><section class="content-panel knowledge-table-panel list-table-panel"><div class="table-wrap"><table class="data-table schema-table" data-column-table="${e(columnKey('knowledge-types'))}" data-fixed-columns="0"><colgroup><col class="schema-name"><col><col class="schema-fields"><col class="schema-number"><col class="schema-actions"></colgroup><thead><tr><th scope="col">知识类型</th><th scope="col">用途</th><th scope="col">引用对象</th><th scope="col" class="number">已有知识</th><th scope="col" class="actions">操作</th></tr></thead><tbody>${state.data.knowledgeTypes.map(t => `<tr><td><span class="list-name">${e(t.name)}</span></td><td>${e(t.description)}</td><td class="list-support-cell">${t.references.map(r => `<span class="schema-ref-item">${e(r.label)}${r.required ? '<span class="schema-required">（必填）</span>' : ''}</span>`).join('、')}</td><td class="number">${claimTypeCount(t.key)}</td><td class="actions">${b('查看知识', 'ow-claim-type', `data-kind="${e(t.key)}"`, 'inline-action')}</td></tr>`).join('')}</tbody></table></div><footer class="list-footer"><div class="pagination"><span>${state.data.knowledgeTypes.length} 种知识类型</span><span>共同内容：名称、正文、范围与时间、原文依据、可用状态</span></div></footer><div class="schema-explanation"><p class="small muted">Agent 新增知识需核对原文；人工内容保留维护者记录。</p>${assignmentDiagram()}</div></section>`;
  }
  function structures() {
    const selected = state.id && types().find(t => t.id === state.id);
    if (state.subview === 'objects' && !selected) return typeList();
    if (state.subview === 'objects')
      return `<div class="list-toolbar">${b('← 返回全部对象类型', 'ow-all-types', '', 'inline-action')}${listActions({ primary: b(`${icon('plus')}新增对象类型`, 'new-type', '', 'primary') })}</div><section class="content-panel type-detail-card"><div class="toolbar"><h2>${e(typeName(selected))}</h2><span class="badge">${typeCount(selected.typeKey)} 个对象</span></div><p class="prose">${e(typeDescription(selected))}</p><dl class="time-facts"><dt>公共字段</dt><dd>名称、别名、说明、来源依据</dd>${selected.fields.map(f => `<dt>${e(f.label)}</dt><dd>${e({ text: '文字', number: '数字', boolean: '是 / 否', date: '日期', choice: '选项', reference: '关联对象', referenceList: '多个关联对象' }[f.type])}${f.required ? ' · 必填' : ''}</dd>`).join('')}<dt>来源要求</dt><dd>${selected.evidenceRequired ? 'Agent 新增内容须附原文依据' : '允许建立参考名册，身份与任职分别核实'}</dd></dl><div class="toolbar">${b('查看对象', 'ow-objects', `data-kind="${e(selected.typeKey)}"`, 'inline-action')}${b('编辑类型', 'edit', `data-id="${e(selected.id)}"`, 'inline-action')}</div></section>`;
    if (state.subview === 'knowledge') return knowledgeTypeList();
    const rules = relationRules(types()),
      chosen = rules.find(r => r.id === state.ruleFilter) || rules[0],
      ruleStat = chosen && state.data?.counts?.rules?.[chosen.id],
      matches = chosen && !ruleStat ? ruleClaims(chosen, claims(), records()) : [],
      totalMatches = ruleStat ? ruleStat.total : matches.length,
      usableMatches = ruleStat ? ruleStat.usable : matches.filter(c => c.usable).length,
      examples = ruleStat ? ruleStat.examples || [] : matches.slice(0, 3);
    return `<div class="workspace-filter list-filter-row rules-toolbar"><div class="filter-group">${filterSelect(
      '选择关系规则',
      'ruleFilter',
      chosen?.id || '',
      rules.map(r => [
        r.id,
        `${typeName(typeFor(r.from))} → ${r.label} → ${typeName(typeFor(r.to))}`,
      ])
    )}</div><span class="small muted">${rules.length} 条类型规则</span></div><section class="content-panel network-panel"><p class="small muted">箭头表示允许建立的关系。选择规则查看已有知识。</p><div id="rules-canvas" tabindex="0" role="application" aria-label="类型关系规则图，支持拖动和缩放"></div>${
      chosen
        ? `<div class="rule-direction"><span>${e(typeName(typeFor(chosen.from)))}</span><span>→ ${e(chosen.label)} →</span><span>${e(typeName(typeFor(chosen.to)))}</span></div><div class="toolbar section"><span>${totalMatches ? `${usableMatches} 条当前可用 · 共 ${totalMatches} 条知识` : '已定义规则，暂无对应知识'}</span>${b('查看对应知识', 'ow-rule', `data-rule="${e(chosen.id)}"`, 'inline-action')}</div>${examples.length ? `<div class="rule-examples">${examples.map(c => b(e(c.name), 'open-record', `data-id="${e(c.id)}"`, 'inline-action content-link')).join('')}</div>` : ''}`
        : empty('尚未定义关系规则')
    }${assignmentDiagram()}</section>`;
  }
  function assignmentDiagram() {
    if (state.data.organizationManaged) return ownershipSummary(claims());
    return `<section class="section"><h3>人员任职</h3><div class="assignment-diagram"><div><span>人员</span><span>角色</span><span>组织</span></div><strong aria-label="共同关联">→</strong><span>一条任职知识</span></div><p class="small muted">三个对象共同描述一条任职，数量按知识记录计算。</p></section>`;
  }
  const scrollPositions = new Map();
  let returnFocus = '',
    expandedScroll = 0;
  const isBusiness = () => !state.source && ['library', 'graph'].includes(state.view);
  function actions() {
    return (
      (history.state?.returnTo ? b('返回原位置', 'ow-back', '', 'inline-action') : '') +
      b('展开工作区', 'ow-expand', 'id="expand-workspace" aria-expanded="false"')
    );
  }
  function expandedBar() {
    return `<div class="expanded-toolbar"><h1>${state.view === 'graph' ? '知识关系' : state.subview === 'list' ? '知识清单' : '知识探索'}</h1><span class="small muted">${e(record(state.ontology)?.name)}</span>${history.state?.returnTo ? b('返回原位置', 'ow-back', '', 'inline-action') : ''}${b('收起工作区', 'ow-expand', 'id="collapse-workspace" aria-expanded="true"')}</div>`;
  }
  function readKnowledge(id) {
    if (!claims().some(c => c.id === id)) return;
    if (state.view === 'library' && state.subview === 'list') {
      state.id = id;
      state.previewClosed = '0';
    } else {
      returnFocus = document.activeElement?.id || '';
      state.readingId = id;
    }
    url();
    render();
    ctx.ensureFullRecord?.(id);
  }
  function openRecord(id) {
    if (!isBusiness()) return false;
    const item = record(id);
    if (!item) return false;
    if (item.kind === 'claim') {
      readKnowledge(id);
      return true;
    }
    if (!objects().some(o => o.id === id)) return false;
    if (state.view === 'library' && state.subview === 'explore' && !state.readingId) {
      state.id = id;
      const filtered = filterObjects(objects(), claims(), state),
        index = filtered.findIndex(o => o.id === id);
      if (index >= 0) state.page = Math.floor(index / 20);
      url();
      render();
    } else
      follow('library', id, {
        subview: 'explore',
        filter: '',
        kind: 'all',
        onlyRelated: false,
        page: Math.floor(objects().findIndex(o => o.id === id) / 20),
        readingId: '',
        objectTab: 'overview',
      });
    return true;
  }
  function overlay() {
    if (!isBusiness() || !state.readingId) return '';
    const item = claims().find(c => c.id === state.readingId);
    return `<dialog id="knowledge-drawer" class="knowledge-drawer" aria-labelledby="knowledge-drawer-title"><header class="preview-toolbar"><h2 id="knowledge-drawer-title">知识详情</h2>${b(icon('close'), 'ow-close-reading', 'id="knowledge-drawer-close" aria-label="关闭知识详情" title="关闭"', 'icon-only dialog-close')}</header><div class="preview-content" data-scroll-key="drawer:${e(state.ontology)}:${e(state.readingId)}"><p class="form-error" role="alert" hidden></p>${item ? claimDetail(item) : empty('该知识已不存在，或不在当前本体')}</div></dialog>`;
  }
  function closeReading() {
    state.readingId = '';
    url();
    render();
    document.getElementById(returnFocus)?.focus({ preventScroll: true });
  }
  let structureNetwork, observer, layoutObserver;
  function body() {
    if (state.view === 'guide') return guide();
    if (state.view === 'graph') return graph.html();
    if (state.view === 'structure') return structures();
    if (state.view === 'review') return ctx.reviewView();
    return state.subview === 'list' ? knowledge() : explorer();
  }
  function content() {
    const back =
      history.state?.returnTo && state.view === 'structure'
        ? `<div class="toolbar compact">${b('返回原位置', 'ow-back', '', 'inline-action')}</div>`
        : '';
    return back + body();
  }
  function measureAuxiliary() {
    document
      .querySelectorAll('.object-directory,.knowledge-preview')
      .forEach(node =>
        node.style.setProperty(
          '--auxiliary-top',
          `${Math.max(16, node.getBoundingClientRect().top)}px`
        )
      );
  }
  function capture() {
    window.removeEventListener('scroll', measureAuxiliary);
    window.removeEventListener('resize', measureAuxiliary);
    document
      .querySelectorAll('[data-scroll-key]')
      .forEach(node => scrollPositions.set(node.dataset.scrollKey, node.scrollTop));
    graph?.capture();
    structureNetwork?.destroy();
    structureNetwork = null;
    observer?.disconnect();
    layoutObserver?.disconnect();
  }
  function mount() {
    measureAuxiliary();
    window.addEventListener('scroll', measureAuxiliary, { passive: true });
    window.addEventListener('resize', measureAuxiliary);
    document
      .querySelectorAll('[data-scroll-key]')
      .forEach(node => (node.scrollTop = scrollPositions.get(node.dataset.scrollKey) || 0));
    const drawer = document.getElementById('knowledge-drawer');
    document.body.classList.toggle('knowledge-reading', !!drawer);
    if (drawer) {
      drawer.showModal();
      drawer.addEventListener('keydown', event => trapDialogFocus(drawer, event));
      drawer.addEventListener('cancel', event => {
        event.preventDefault();
        closeReading();
      });
      document.getElementById('knowledge-drawer-close')?.focus({ preventScroll: true });
    }
    const root = document.querySelector('.workspace'),
      primary = document.querySelector('.workspace-heading'),
      viewbar = document.querySelector('.workspace-viewbar'),
      reader = document.querySelector('.reader-toolbar');
    const measure = () => {
      for (const [name, node] of [
        ['heading', primary],
        ['viewbar', viewbar],
        ['reader', reader],
      ])
        root?.style.setProperty(
          `--${name}-height`,
          `${node?.getBoundingClientRect().height || 0}px`
        );
    };
    measure();
    layoutObserver = new ResizeObserver(measure);
    [primary, viewbar, reader].filter(Boolean).forEach(node => layoutObserver.observe(node));
    if (state.view === 'graph') graph.mount();
    if (state.view === 'structure' && state.subview === 'rules') {
      const rules = relationRules(types());
      structureNetwork = ctx.mountNetwork(
        document.querySelector('#rules-canvas'),
        {
          nodes: types().map(t => ({
            id: t.typeKey,
            kind: t.typeKey,
            name: typeName(t),
            shape: t.shape,
          })),
          edges: rules.map(r => ({ id: r.id, from: r.from, to: r.to, label: r.label })),
        },
        {
          key: `rules-${state.ontology}`,
          labels: 'all',
          selectedEdge: state.ruleFilter || rules[0]?.id,
          onSelect: () => {},
          onEdge: id => {
            state.ruleFilter = id;
            url();
            render();
          },
        }
      );
    }
    if (state.view === 'guide') {
      observer = new IntersectionObserver(
        entries => {
          for (const entry of entries)
            if (entry.isIntersecting) {
              setReadingHeading(entry.target);
            }
        },
        { rootMargin: '-5% 0px -75% 0px' }
      );
      document
        .querySelectorAll('.reading-document :is(h2,h3,h4,h5,h6)')
        .forEach(n => observer.observe(n));
    }
  }
  async function handle(action, data, node) {
    if (!graph && (action === 'object-graph' || action === 'ow-seeds')) {
      const origin = location.hash;
      await loadGraph();
      if (location.hash !== origin || (node && !node.isConnected) || ctx.isActive?.() === false)
        return true;
    }
    if (await graph?.handle(action, data, node)) return true;
    if (!action.startsWith('ow-')) return false;
    if (action === 'ow-object') {
      state.id = data.id;
      state.readingId = '';
      url();
      render();
      ctx.ensureObjectClaims?.(data.id);
      document.getElementById('object-reader-title')?.focus({ preventScroll: true });
    }
    if (action === 'ow-object-tab') {
      state.objectTab = data.tab;
      url();
      render();
      document.getElementById(`object-tab-${data.tab}`)?.focus({ preventScroll: true });
    }
    if (action === 'ow-topic') {
      state.topicSection = data.section;
      state.topic = data.topic;
      state.filter = '';
      state.id = '';
      state.page = 0;
      url();
      if (state.data?.slim && state.view === 'library' && state.subview === 'list') {
        await ctx.load();
      } else {
        render();
      }
      document.getElementById('knowledge-filters-toggle')?.focus();
    }
    if (action === 'ow-read') readKnowledge(data.id);
    if (action === 'ow-read-step') {
      const c = knowledgeResults().filtered[Number(data.index)];
      if (c) {
        state.page = Math.floor(Number(data.index) / 20);
        readKnowledge(c.id);
      }
    }
    if (action === 'ow-preview-close' || action === 'ow-preview-open') {
      if (action === 'ow-preview-open' && !state.id)
        state.id = knowledgeResults().filtered[state.page * 20]?.id || '';
      state.previewClosed = action === 'ow-preview-close' ? '1' : '0';
      url();
      render();
      if (state.previewClosed === '1')
        (
          document.getElementById(`knowledge-${state.id}`) ||
          document.getElementById('preview-open')
        )?.focus({ preventScroll: true });
    }
    if (action === 'ow-close-reading') closeReading();
    if (action === 'ow-expand') {
      const open = state.expanded !== '1';
      if (open) expandedScroll = window.scrollY;
      state.expanded = open ? '1' : '0';
      url();
      render();
      window.scrollTo(0, open ? 0 : expandedScroll);
      document
        .getElementById(open ? 'collapse-workspace' : 'expand-workspace')
        ?.focus({ preventScroll: true });
    }
    if (action === 'ow-view') {
      const sub = data.sub;
      go(sub === 'graph' ? 'graph' : primaryView(state.view), undefined, {
        subview: sub,
        readingId: '',
      });
    }
    if (action === 'ow-clear') {
      state.id = '';
      state.filter = '';
      state.kind = 'all';
      state.claimType = 'all';
      state.claimStatus = 'all';
      state.onlyRelated = false;
      state.topicSection = '';
      state.topic = '';
      state.objectFilter = '';
      state.ruleFilter = '';
      state.page = 0;
      url();
      if (state.data?.slim && state.view === 'library' && state.subview === 'list') {
        await ctx.load();
      } else {
        render();
      }
    }
    if (action === 'ow-clear-context') {
      state.id = '';
      state.objectFilter = '';
      state.ruleFilter = '';
      state.page = 0;
      url();
      if (state.data?.slim && state.view === 'library' && state.subview === 'list') {
        await ctx.load();
      } else {
        render();
      }
    }
    if (action === 'ow-clear-selection') {
      state.selectedIds = [];
      url();
      render();
    }
    if (action === 'ow-seeds') graph.start(state.selectedIds);
    if (action === 'ow-knowledge')
      follow('library', '', {
        subview: 'list',
        topicSection: '',
        topic: '',
        claimType: 'all',
        objectFilter: data.id,
        ruleFilter: '',
        filter: '',
        page: 0,
      });
    if (action === 'ow-claim-type')
      follow('library', '', {
        subview: 'list',
        topicSection: '',
        topic: '',
        claimType: data.kind,
        objectFilter: '',
        ruleFilter: '',
        filter: '',
        claimStatus: 'all',
        page: 0,
      });
    if (action === 'ow-type')
      follow('structure', typeFor(data.kind)?.id || '', { subview: 'objects' });
    if (action === 'ow-objects')
      follow('library', '', { subview: 'explore', kind: data.kind, filter: '', page: 0 });
    if (action === 'ow-all-types') {
      state.id = '';
      url();
      render();
    }
    if (action === 'ow-rule')
      follow('library', '', {
        subview: 'list',
        topicSection: '',
        topic: '',
        ruleFilter: data.rule,
        objectFilter: '',
        claimType: 'relation',
        claimStatus: 'all',
        filter: '',
        page: 0,
      });
    if (action === 'ow-back') await ctx.returnContext();
    if (action === 'ow-heading') {
      const target = document.getElementById(data.target);
      target?.scrollIntoView({ block: 'start' });
      setReadingHeading(target);
      target?.focus({ preventScroll: true });
      ctx.remember();
    }
    return true;
  }
  function change(target) {
    if (target.hasAttribute('data-object-history')) {
      state.objectHistory = target.checked ? '1' : '0';
      url();
      render();
      return true;
    }
    if (target.hasAttribute('data-workspace-primary')) {
      go(target.value);
      return true;
    }
    if (target.hasAttribute('data-object-select')) {
      const id = target.dataset.objectSelect;
      state.selectedIds = target.checked
        ? [...new Set([...state.selectedIds, id])]
        : state.selectedIds.filter(x => x !== id);
      url(true);
      render();
      return true;
    }
    if (target.hasAttribute('data-object-page')) {
      const filtered = filterObjects(objects(), claims(), state),
        shown = filtered.slice(state.page * 20, state.page * 20 + 20).map(o => o.id);
      state.selectedIds = target.checked
        ? [...new Set([...state.selectedIds, ...shown])]
        : state.selectedIds.filter(id => !shown.includes(id));
      url(true);
      render();
      return true;
    }
    return graph?.change(target) ?? false;
  }
  function escape() {
    if (state.readingId && isBusiness()) {
      closeReading();
      return true;
    }
    if (graph?.escape()) return true;
    if (isBusiness() && state.expanded === '1') {
      handle('ow-expand', {});
      return true;
    }
    return false;
  }
  return {
    viewbar,
    content,
    capture,
    mount,
    handle,
    change,
    escape,
    loadGraph,
    get graph() {
      return graph;
    },
    actions,
    expandedBar,
    overlay,
    openRecord,
  };
}
