import { button as b, escape as e, icon } from '../core/ui.mjs';
import { branchContents, indexExploration } from '../ontology/exploration-relations.mjs';
import { mountRelationCanvas } from '../ontology/relation-canvas.mjs';
import { buildExplorationGraph } from '../ontology/knowledge-graph.mjs';
import {
  buildTeamGraph,
  companyTerms,
  contextsForTeam,
  currentKnowledge,
  dutyTitle,
  focusTeams,
  overlayProjectKnowledge,
  peopleInTeams,
  projectExampleKnowledge,
  teamPeople,
} from './team-graph-model.mjs';
import { mountGroupedTeams } from './team-grouped-view.mjs';
import { mountBusinessOverlay } from './business-team-overlay.mjs';
import { mountPortraits, portrait } from './graph-portraits.mjs';

const orgLink = (text, values) => link(text, { module: 'people', view: 'orgbooks', ...values });
const link = (text, values) =>
  '<a href="#' + e(new URLSearchParams(values).toString()) + '">' + e(text) + '</a>';
const attr = (key, value) => 'data-' + key + '="' + e(value) + '"';
const choices = (items, selected) =>
  items
    .map(
      ([id, label]) =>
        '<option value="' +
        e(id) +
        '" ' +
        (id === selected ? 'selected' : '') +
        '>' +
        e(label) +
        '</option>'
    )
    .join('');
const kindName = { business: '业务关系', project: '本届分工', company: '公司组织' };
const groupButton = (id, name) =>
  b(e(name), 'team-pick', attr('id', id), 'inline-action content-link');
const unique = values => [...new Set(values)];

function dutyLink(row, edition) {
  const type = row.kind === 'duty' ? 'project' : 'company';
  return orgLink(
    edition === 'cited'
      ? '引用时的分工 · 第 ' + row.version + ' 版'
      : '查看' + (type === 'project' ? '当前分工' : '任职记录'),
    {
      type,
      bookId: row.bookId,
      id: row.id,
      ...(edition === 'cited'
        ? {
            version: String(row.version),
            ...(row.groupVersion
              ? { teamId: row.directoryGroup || row.group, teamVersion: String(row.groupVersion) }
              : {}),
          }
        : {}),
    }
  );
}
function sources(rows, edition) {
  const refs = rows.map(
    row =>
      '<div class="business-knowledge-row">' +
      dutyLink(row, edition) +
      (row.cells.length
        ? '　' +
          row.cells
            .map(ref =>
              link(ref.cell || '原文', {
                module: 'materials',
                view: 'material',
                id: ref.sourceId,
                snapshotId: ref.snapshotId,
                blockId: ref.blockId,
                tab: 'content',
                ...(ref.cell ? { cell: ref.cell } : {}),
              })
            )
            .join('、')
        : '') +
      '</div>'
  );
  return refs.length
    ? '<details class="object-section"><summary>分工记录与原文</summary>' +
        refs.join('') +
        '</details>'
    : '';
}

export function createTeamExplorer(ctx) {
  const { state, record, records, claims, render, url } = ctx;
  let graph,
    canvas,
    portraits,
    last,
    key = '',
    signature = '',
    activeConfig,
    activePanel,
    opener = '',
    starting = false,
    showAllNodes = false,
    sharedView = null;
  const scopes = () => state.data?.teamScopes || [];
  const opened = () => state.view === 'graph' && !!state.teamScope;
  const comparison = () => scopes().find(s => s.id === state.teamScope)?.comparison;
  const contactTeams = () => comparison()?.groups || [];
  const compare = () => state.teamCompare === 'contacts' && contactTeams().length > 0;
  function projectAnchor() {
    if (
      !opened() ||
      compare() ||
      state.teamScope === 'company' ||
      state.teamScope.startsWith('team:')
    )
      return '';
    const object = record(state.teamScope),
      scope = scopes().find(s => s.id === state.teamScope);
    if (!object || object.mergedInto || (scope && scope.type !== 'project')) return '';
    if (scope) return object.id;
    return !['orgUnit', 'role', 'person'].includes(object.kind) &&
      ctx.types().some(t => t.typeKey === object.kind)
      ? object.id
      : '';
  }
  const embedded = () => !!projectAnchor() && scopes().some(s => s.id === state.teamScope);
  const standalone = () => opened() && !projectAnchor();
  function missingNotice() {
    if (!projectAnchor()) return '';
    const message = state.data?.organizationError || '当前可见的名册中还没有这个项目的分工。';
    return (
      '<span class="small muted">' +
      e(message) +
      ' ' +
      orgLink('查看项目名册', { type: 'project' }) +
      '</span>'
    );
  }
  const grouped = () => graph?.scope.type === 'project';
  const dense = () => !!graph?.facts;
  const showRoster = () => state.teamMode !== 'knowledge';
  const rosterTeams = () =>
    [...graph.assignments.keys()].filter(id => teamPeople(graph, id).length);
  const storageKey = () =>
    JSON.stringify([
      'luli-team-graph',
      state.ontology,
      state.teamScope,
      state.teamEdition || 'current',
      state.teamKnowledge || '',
      dense() ? 'knowledge-roster-v2' : grouped() ? 'groups-v2' : 'people',
      compare(),
    ]);
  const read = k => {
    try {
      return JSON.parse(sessionStorage.getItem(k));
    } catch {
      return null;
    }
  };
  const remember = () => {
    if (!last || !key) return;
    try {
      const snap = last.snapshot,
        positions = dense() ? { ...read(key)?.positions, ...snap.positions } : snap.positions;
      const rosterOpen = dense() && !showRoster() ? activeConfig.openRosters : last.rosterOpen;
      sessionStorage.setItem(
        key,
        JSON.stringify({
          ...snap,
          positions,
          memberTeam: last.memberTeam,
          rosterOpen,
          pinned: activeConfig.pinned,
        })
      );
    } catch {}
  };
  function capture(destroy = true) {
    if (!canvas || sharedView) return;
    remember();
    if (destroy) {
      activePanel.inert = true;
      portraits?.destroy();
      canvas.destroy();
      canvas = null;
    }
  }
  function entry(config) {
    if (embedded()) return '';
    const id =
      config.selected?.length === 1
        ? config.selected[0]
        : config.seeds?.length === 1
          ? config.seeds[0]
          : '';
    const object = id && record(id),
      available = contextsForTeam(scopes(), claims(), id);
    if (!id || (!available.length && !(object?.kind === 'orgUnit' && scopes().length))) return '';
    const scope =
      available.find(s => config.seeds?.includes(s.id)) ||
      (available.length === 1 ? available[0] : null);
    const anchor = scope?.id || 'team:' + id;
    const label =
      object?.kind === 'orgUnit'
        ? '查看团队人员'
        : scope?.type === 'project'
          ? '叠加项目分工'
          : '查看团队与人员';
    return b(
      label,
      'team-open',
      'id="show-team-people" ' + attr('scope', anchor) + ' ' + attr('id', scope ? id : anchor),
      'secondary'
    );
  }
  function selectedScope() {
    const own = scopes().find(s => s.id === state.teamScope);
    if (own) return own;
    if (state.teamScope.startsWith('team:')) {
      const object = record(state.teamScope.slice(5));
      if (object?.kind === 'orgUnit')
        return { id: state.teamScope, objectId: object.id, type: 'team', name: object.name };
    }
    return null;
  }
  function overviewEntry() {
    const s = scopes().find(s => s.type === 'project') || scopes()[0];
    return s ? b('查看团队与人员', 'team-open', attr('scope', s.id), 'secondary') : '';
  }
  function html(inWorkspace = false) {
    const scope = selectedScope(),
      company = scope?.type === 'company' || state.teamScope === 'company';
    graph = scope
      ? buildTeamGraph(scope, state.teamEdition, records(), claims(), state.teamKnowledge)
      : null;
    if (graph && compare()) graph = focusTeams(graph, contactTeams());
    else if (graph?.scope.type === 'project') {
      const live = claims().filter(currentKnowledge);
      graph = overlayProjectKnowledge(graph, buildExplorationGraph(records(), live), live);
    }
    const list = scopes().map(s => [s.id, (s.type === 'company' ? '公司组织 · ' : '') + s.name]);
    if (scope?.type === 'team') list.unshift([scope.id, scope.name]);
    if (!scopes().some(s => s.type === 'company')) list.push(['company', '公司组织']);
    const buttons =
      b('返回业务关系', 'team-back', 'id="team-back"') +
      (graph
        ? b('适配画布', 'team-fit') +
          b('−', 'team-minus', 'aria-label="缩小"', 'secondary icon-only') +
          '<output data-team-zoom aria-label="画布缩放比例"></output>' +
          b('+', 'team-plus', 'aria-label="放大"', 'secondary icon-only')
        : '');
    const versions =
      scope?.type === 'project'
        ? '<label>分工版本<select id="team-edition" data-team-control="edition">' +
          choices(
            [
              ['current', '当前分工'],
              ['cited', '知识引用时'],
            ],
            graph.edition
          ) +
          '</select></label>'
        : '';
    const cited = scope?.cited?.knowledge || [];
    const knowledge =
      graph?.edition === 'cited' && (cited.length > 1 || graph.chooseKnowledge)
        ? '<label>引用知识<select id="team-knowledge" data-team-control="knowledge">' +
          choices(
            [
              ['', graph.chooseKnowledge ? '请选择知识' : '全部已引用分工'],
              ...cited.map(c => [c.id, c.name]),
            ],
            state.teamKnowledge || ''
          ) +
          '</select></label>'
        : '';
    const legend = company
      ? '<span><i class="company"></i>公司组织与任职</span>'
      : '<span><i></i>业务关系</span><span><i class="project"></i>' +
        (dense() ? '按业务合并的分工' : '本届分工') +
        '</span>';
    const example =
      contactTeams().length > 0 &&
      contactTeams().every(id => scope.current.rows.some(r => r.group === id));
    const modes =
      scope?.type === 'project'
        ? '<div class="roster-switch"><div class="roster-controls">' +
          (dense()
            ? '<label class="checkbox"><input type="checkbox" data-team-control="overlay"' +
              (showRoster() ? ' checked' : '') +
              '>显示项目团队</label>'
            : '<span>按业务合并</span>') +
          ((!dense() || showRoster()) && rosterTeams().length
            ? b('全部展开', 'team-rosters', 'title="展开所有团队的人员名单"', 'inline-action')
            : '') +
          '</div>' +
          (example || compare()
            ? b(
                compare() ? '返回项目知识全图' : e(comparison()?.label || '查看跨业务分工'),
                'team-compare',
                'id="team-compare"',
                'inline-action'
              )
            : '') +
          '</div>'
        : '';
    const missing = graph && state.teamFocus && !graph.nodes.has(state.teamFocus);
    const notice =
      state.data.organizationError ||
      (graph?.chooseKnowledge
        ? '请选择一条业务知识，查看它引用的分工版本。'
        : missing
          ? '所选人员或团队未出现在这版名册中，已显示当前范围的概览。'
          : '');
    if (inWorkspace) {
      const quickOptions = [...(graph?.nodes.values() || [])]
        .filter(n => n.id !== graph.root && n.name)
        .slice(0, 300)
        .map(n => '<option value="' + e(n.name) + '"></option>')
        .join('');
      return (
        '<div class="project-layer-tools"><label class="checkbox"><input type="checkbox" data-team-control="overlay"' +
        (showRoster() ? ' checked' : '') +
        '>显示项目团队</label>' +
        (showRoster() && rosterTeams().length
          ? b('全部展开', 'team-rosters', '', 'inline-action')
          : '') +
        '<input type="search" class="team-search-input" data-team-search list="team-graph-nodes-list" placeholder="搜索定位团队/人员" aria-label="搜索定位团队或人员">' +
        '<datalist id="team-graph-nodes-list">' +
        quickOptions +
        '</datalist>' +
        '<span class="small muted team-core-status" data-team-core-status hidden></span>' +
        b('显示全部', 'team-density', 'data-team-density hidden', 'inline-action') +
        '<details class="project-layer-settings"><summary>' +
        icon('settings') +
        '<span>分工设置</span></summary><div class="graph-settings-panel"><div class="filter-group"><label>范围<select id="team-scope" data-team-control="scope">' +
        choices(list, state.teamScope) +
        '</select></label>' +
        versions +
        knowledge +
        '</div><p class="small muted" data-team-count></p>' +
        '<p class="small muted">实线表示业务关系，虚线表示项目分工。</p><div class="head-actions">' +
        (example
          ? b(e(comparison().label || '查看跨业务分工'), 'team-compare', 'id="team-compare"')
          : '') +
        b('返回业务关系', 'team-back', 'id="team-back"') +
        '</div></div></details>' +
        (notice ? '<span class="small team-missing" role="status">' + e(notice) + '</span>' : '') +
        '</div>'
      );
    }
    const range = compare()
      ? contactTeams()
          .map(id => scope.current.groups.find(g => g.id === id)?.name)
          .filter(Boolean)
          .join(' / ')
      : '';
    const stage = graph
      ? modes +
        '<div class="graph-caption team-legend">' +
        (range
          ? '<strong>' + e(range) + '</strong>'
          : dense() && !showRoster()
            ? '<span><i></i>业务关系</span>'
            : legend) +
        '<span data-team-count></span></div>' +
        (notice ? '<p class="scope team-missing" role="status">' + notice + '</p>' : '') +
        '<div class="graph-stage-row">' +
        '<div class="network-stage"><div id="team-network" tabindex="0"></div></div><aside class="exploration-inspector" aria-label="团队与人员详情">' +
        '<div class="preview-toolbar"><h2>' +
        (dense() ? '对象详情' : '团队与人员') +
        '</h2></div><div class="inspector-content" data-team-details></div></aside></div>' +
        '<footer class="graph-footer"><span>' +
        (grouped() && (!dense() || showRoster())
          ? '点团队展开人员，点姓名看分工。'
          : dense()
            ? '点业务对象看知识，点连线看关系。'
            : '点团队展开人员，点连线看分工。') +
        '</span><span data-team-selection></span></footer>'
      : '<div class="empty">' +
        (state.data.organizationError
          ? '<p class="scope" role="status">' + e(state.data.organizationError) + '</p>'
          : '') +
        '<h3>' +
        (company ? '暂无可查看的公司组织名册' : '当前范围尚未关联名册') +
        '</h3><p>' +
        (company ? '已登记的成员和岗位任职按生效日期显示。' : '可在项目名册设置中关联本届活动。') +
        '</p>' +
        orgLink(company ? '查看公司组织' : '查看项目分工', {
          type: company ? 'company' : 'project',
        }) +
        '</div>';
    const quickNodes = [...(graph?.nodes.values() || [])]
      .filter(n => n.id !== graph.root && n.name)
      .slice(0, 300)
      .map(n => '<option value="' + e(n.name) + '"></option>')
      .join('');
    return (
      '<section class="network-panel graph-workspace team-graph' +
      (dense() ? ' business-team-graph' : '') +
      '" data-layout="' +
      (grouped() ? 'groups' : 'people') +
      '" aria-label="' +
      (dense() ? '知识与项目分工画布' : '团队与人员画布') +
      '"><div class="toolbar compact graph-controls">' +
      '<div class="graph-controls-left"><h2>' +
      (dense() ? '知识与项目分工' : '团队与人员') +
      '</h2><div class="filter-group"><label>范围<select id="team-scope" data-team-control="scope">' +
      choices(list, state.teamScope) +
      '</select></label>' +
      versions +
      knowledge +
      '<input type="search" class="team-search-input" data-team-search list="team-graph-nodes-list" placeholder="搜索定位团队/人员" aria-label="搜索定位团队或人员">' +
      '<datalist id="team-graph-nodes-list">' +
      quickNodes +
      '</datalist>' +
      '<span class="small muted team-core-status" data-team-core-status hidden></span>' +
      b('显示全部', 'team-density', 'data-team-density hidden', 'inline-action') +
      '</div></div><div class="head-actions">' +
      buttons +
      '</div></div>' +
      stage +
      '</section>'
    );
  }
  function evidence(claimId) {
    const c = record(claimId);
    return c ? b(e(c.name), 'open-record', attr('id', claimId), 'inline-action content-link') : '';
  }
  function personButton(id, name) {
    return b(
      portrait(graph.nodes.get(id)?.person, name) + e(name),
      'team-pick',
      attr('id', id),
      'person-link roster-member'
    );
  }
  function companyView(bookId, groupId) {
    return link('在图中查看组织', {
      module: 'ontology',
      ontology: state.ontology,
      view: 'graph',
      graphFocus: state.graphFocus || graph.root,
      teamScope: bookId,
      teamFocus: groupId,
    });
  }
  function comparisonKnowledge() {
    if (!compare()) return '';
    const items = projectExampleKnowledge(graph, claims());
    return items.length
      ? '<section class="object-section roster-knowledge"><h3>本届业务知识</h3>' +
          items
            .map(
              c =>
                '<div class="business-knowledge-row">' +
                evidence(c.id) +
                '<p>' +
                e(c.text || c.body || '') +
                '</p></div>'
            )
            .join('') +
          '</section>'
      : '';
  }
  function edgeDetail(edge) {
    const segments = edge.segments,
      labels = unique(segments.map(s => kindName[s.layer]));
    return (
      '<h3>' +
      e(graph.nodes.get(edge.line.from).name) +
      ' · ' +
      e(graph.nodes.get(edge.line.to).name) +
      '</h3><p class="scope">' +
      e(labels.join('、')) +
      '</p>' +
      segments
        .map(s =>
          s.claimId
            ? '<div class="business-knowledge-row">' + evidence(s.claimId) + '</div>'
            : s.row
              ? '<div class="business-knowledge-row"><strong>' +
                e(dutyTitle(s.row)) +
                '</strong><p>' +
                dutyLink(s.row, graph.edition) +
                '</p></div>'
              : '<p>' +
                e(s.label) +
                '　' +
                orgLink('查看目录', {
                  type: graph.scope.type,
                  bookId: s.group.bookId,
                  node: s.group.directoryId || s.group.id,
                }) +
                '</p>'
        )
        .join('') +
      sources(
        segments.flatMap(s => (s.row ? [s.row] : [])),
        graph.edition
      )
    );
  }
  function personDetail(node, supplement = false) {
    const roles = graph.edges.filter(edge => edge.to === node.id && edge.row);
    const p = node.person;
    const heading =
      '<div class="roster-person-heading">' +
      portrait(p, node.name, true) +
      '<h3>' +
      e(node.name) +
      '</h3></div><p class="scope">' +
      e(p && p.name !== node.name ? '名册用名 · 人员档案 ' + p.name : '人员') +
      '</p>';
    const personal = p
      ? link('人员档案', { module: 'people', view: 'person', id: p.id })
      : b('对象档案', 'open-record', attr('id', node.objectId), 'inline-action');
    const duties = roles
      .map(
        ({ from, row }) =>
          '<div class="business-knowledge-row"><strong>' +
          e(graph.nodes.get(from).name) +
          '</strong><p>' +
          e(dutyTitle(row)) +
          '</p>' +
          dutyLink(row, graph.edition) +
          '</div>'
      )
      .join('');
    const terms = p ? companyTerms(scopes(), p.id) : [];
    const formal =
      graph.scope.type !== 'company'
        ? '<details class="object-section"><summary>公司任职</summary>' +
          (terms
            .map(
              ({ row, team, book }) =>
                '<p>' +
                e(team + ' · ' + dutyTitle(row)) +
                '　' +
                companyView(book.id, row.group) +
                '</p>'
            )
            .join('') || '<p class="small muted">可见公司名册中尚无此人的有效任职记录。</p>') +
          '</details>'
        : '';
    const evidenceRows = graph.edges
      .filter(x => x.claimId && (x.from === node.id || x.to === node.id))
      .map(x => '<div class="business-knowledge-row">' + evidence(x.claimId) + '</div>')
      .join('');
    return (
      (supplement ? '' : heading) +
      personal +
      (duties
        ? '<section class="object-section"><h3>' +
          (graph.scope.type === 'company'
            ? '在任记录'
            : compare()
              ? '这两项业务中的分工'
              : '本届分工') +
          '</h3>' +
          duties +
          '</section>'
        : '') +
      formal +
      (!supplement && evidenceRows
        ? '<section class="object-section"><h3>业务协作记录</h3>' + evidenceRows + '</section>'
        : '')
    );
  }
  function factSection(id) {
    const facts = graph.facts?.get(id) || [];
    if (!facts.length) return '';
    const rows = list =>
      list.map(c => '<div class="business-knowledge-row">' + evidence(c.id) + '</div>').join('');
    return (
      '<section class="object-section"><h3>事实与规则 · ' +
      facts.length +
      '</h3>' +
      rows(facts.slice(0, 4)) +
      (facts.length > 4
        ? '<details><summary>其余 ' +
          (facts.length - 4) +
          ' 条</summary>' +
          rows(facts.slice(4)) +
          '</details>'
        : '') +
      '</section>'
    );
  }
  function inspector(model, supplement = false) {
    if (model.dutyCard) {
      const { row, team, people } = model.dutyCard;
      return (
        '<h3>' +
        e(dutyTitle(row)) +
        '</h3><p class="scope">' +
        e(graph.nodes.get(team).name) +
        ' · ' +
        people.length +
        ' 人</p>' +
        '<div class="roster-inspector-people">' +
        people.map(p => personButton(p.id, p.name)).join('') +
        '</div>' +
        (row.unresolved ? '<p class="scope">另有待核人员。</p>' : '') +
        sources([row], graph.edition)
      );
    }
    if (model.edge) return edgeDetail(model.edge);
    const node = graph.nodes.get(model.selected);
    if (!node) return supplement ? '' : '<p class="muted">选择团队、人员或连线查看详情。</p>';
    if (node.kind === 'person')
      return (
        (supplement && !node.person ? '' : personDetail(node, supplement)) + factSection(node.id)
      );
    const root = node.id === graph.root,
      company = graph.scope.type === 'company';
    const rows = graph.assignments.get(node.id) || [],
      people = teamPeople(graph, node.id);
    const meta =
      '<h3>' +
      e(node.name) +
      '</h3><p class="scope">' +
      e(node.typeLabel) +
      (rows.length ? ' · ' + rows.length + ' 项分工 · ' + people.length + ' 人' : '') +
      '</p>';
    if (root && graph.scope.type !== 'team') {
      const teams = graph.edges.filter(
        x => x.from === node.id && graph.nodes.get(x.to)?.kind === 'orgUnit'
      );
      if (compare()) {
        const stats = peopleInTeams(graph, contactTeams());
        return (
          '<h3>跨业务接口人</h3><p class="scope">本届分工表 · 所选板块</p>' +
          (stats.across.length
            ? '<section class="object-section"><h3>' +
              stats.across.length +
              ' 人同时参与两项业务</h3>' +
              (model.expanded.some(id => contactTeams().includes(id))
                ? '<div class="roster-inspector-people">' +
                  stats.across.map(id => personButton(id, graph.nodes.get(id).name)).join('') +
                  '</div>'
                : '') +
              '</section>'
            : '') +
          sources([...graph.assignments.values()].flat(), graph.edition)
        );
      }
      if (dense()) {
        const groups = [...graph.assignments.keys()],
          stats = peopleInTeams(graph, groups);
        const roster =
          showRoster() && groups.length
            ? '<section class="object-section"><h3>本届分工 · ' +
              stats.byPerson.size +
              ' 人</h3>' +
              groups
                .map(
                  id =>
                    '<div class="business-knowledge-row team-roster-row">' +
                    groupButton(id, graph.nodes.get(id).name) +
                    '<small class="muted team-roster-count">' +
                    teamPeople(graph, id).length +
                    ' 人</small></div>'
                )
                .join('') +
              '</section>'
            : '';
        return (supplement ? '' : meta) + factSection(node.id) + roster;
      }
      return (
        meta +
        '<section class="object-section"><h3>' +
        (company ? '组织目录' : '关联团队与分工板块') +
        '</h3>' +
        unique(teams.map(t => t.to))
          .map(id => {
            const n = teamPeople(graph, id).length;
            return (
              '<div class="business-knowledge-row team-roster-row">' +
              groupButton(id, graph.nodes.get(id).name) +
              '<small class="muted team-roster-count">' +
              (n ? n + ' 人' : '') +
              '</small></div>'
            );
          })
          .join('') +
        '</section>'
      );
    }
    const rosterExpanded = (model.rosterOpen || model.expanded).includes(node.id);
    const toggle =
      people.length && (dense() || model.toggle)
        ? b(
            rosterExpanded ? '收起人员' : '展开人员',
            dense() ? 'team-roster' : 'team-toggle',
            attr('id', node.id) + ' aria-expanded="' + rosterExpanded + '"',
            'secondary'
          )
        : '';
    const duties = (grouped() && !rosterExpanded ? [] : rows)
      .map(
        row =>
          '<div class="business-knowledge-row"><strong>' +
          e(dutyTitle(row)) +
          '</strong><p>' +
          (graph.edges
            .filter(edge => edge.from === node.id && edge.row === row)
            .map(edge =>
              personButton(
                edge.to,
                edge.row.people.find(p => p.id === edge.personId)?.label ||
                  graph.nodes.get(edge.to).name
              )
            )
            .join(' ') || '承担人待补充') +
          (row.unresolved ? ' <small class="muted">另有待核人员</small>' : '') +
          '</p></div>'
      )
      .join('');
    const gap = graph.chooseKnowledge
      ? '选定引用知识后可查看当时的人员。'
      : graph.edition === 'cited'
        ? state.teamKnowledge
          ? '所选知识没有引用这个团队的分工。'
          : '本届知识尚未引用这个团队的分工版本。'
        : company
          ? '可见名册中尚无有效成员或岗位任职。'
          : '可见资料中尚无这个团队的本届人员分工。';
    const linked =
      node.objectId && !company
        ? scopes()
            .filter(s => s.type === 'company')
            .flatMap(s =>
              s.current.groups.filter(
                g => g.id === node.objectId || g.ontologyObjectId === node.objectId
              )
            )
        : [];
    const companyHint =
      node.objectId && !company
        ? '<details class="object-section"><summary>公司任职</summary>' +
          (linked
            .map(g => '<p>' + e(g.name) + '　' + companyView(g.bookId, g.id) + '</p>')
            .join('') ||
            '<p class="small muted">这个业务团队尚未关联公司组织目录。</p>' +
              orgLink('查看公司组织', { type: 'company' })) +
          '</details>'
        : '';
    const business = graph.edges.filter(s => s.claimId && (s.from === node.id || s.to === node.id));
    if (dense()) {
      const refs = business.length
        ? '<details class="object-section"><summary>业务关系依据 · ' +
          business.length +
          '</summary>' +
          business
            .map(s => '<div class="business-knowledge-row">' + evidence(s.claimId) + '</div>')
            .join('') +
          '</details>'
        : '';
      const open = model.toggle
        ? b(
            model.expanded.includes(node.id) ? '收起业务关联' : '展开业务关联',
            'team-toggle',
            attr('id', node.id),
            'secondary'
          )
        : '';
      const hidePeople = sharedView && !activeConfig.kinds.includes('person');
      const details = hidePeople
        ? '<p class="small muted">勾选画布上的“人员”可查看名单。</p>'
        : toggle +
          (people.length && !rosterExpanded
            ? ''
            : duties || '<p class="small muted">' + gap + '</p>');
      const team =
        showRoster() && node.kind === 'orgUnit'
          ? '<section class="object-section"><h3>本届分工</h3>' +
            details +
            '</section>' +
            sources(rows, graph.edition)
          : '';
      return (
        (supplement ? '' : meta + open) + team + factSection(node.id) + (supplement ? '' : refs)
      );
    }
    if (root && graph.scope.type === 'team') {
      const projects = contextsForTeam(scopes(), claims(), node.objectId);
      const options = projects
        .map(
          s =>
            '<p>' +
            b(
              e(s.name),
              'team-open',
              attr('scope', s.id) + ' ' + attr('id', node.objectId),
              'inline-action content-link'
            ) +
            '</p>'
        )
        .join('');
      const peers = unique(business.map(s => (s.from === node.id ? s.to : s.from)));
      return (
        meta +
        '<section class="object-section"><h3>项目分工</h3>' +
        (options || '<p class="small muted">当前可见项目中尚未登记这个团队的分工。</p>') +
        '</section>' +
        companyHint +
        (peers.length
          ? '<section class="object-section"><h3>有业务协作记录的人员</h3>' +
            peers.map(id => '<p>' + personButton(id, graph.nodes.get(id).name) + '</p>').join('') +
            '</section>'
          : '')
      );
    }
    return (
      meta +
      '<section class="object-section"><h3>' +
      (company ? '成员与任职' : graph.edition === 'cited' ? '引用时的分工' : '本届分工') +
      '</h3>' +
      toggle +
      (grouped() && people.length && !rosterExpanded
        ? ''
        : duties || '<p class="small muted">' + gap + '</p>') +
      '</section>' +
      sources(rows, graph.edition) +
      companyHint +
      (business.length
        ? '<details class="object-section"' +
          (grouped() ? ' open' : '') +
          '><summary>业务关系依据</summary>' +
          business.map(s => '<p>' + evidence(s.claimId) + '</p>').join('') +
          '</details>'
        : '')
    );
  }
  function mount(workspace = null) {
    const host = workspace?.host || document.getElementById('team-network');
    if (!host || !graph) return;
    sharedView = workspace;
    const panel = host.closest('.team-graph');
    const index = workspace
      ? null
      : indexExploration({ nodes: [...graph.nodes.values()], edges: graph.edges });
    activePanel = panel;
    panel.inert = false;
    portraits = mountPortraits(panel);
    const focus = state.teamFocus || graph.root,
      keyNow = storageKey(),
      saved = read(keyNow);
    const branch = id =>
      id !== graph.root &&
      graph.nodes.has(id) &&
      (dense() || graph.nodes.get(id).kind === 'orgUnit');
    const requestedOpen = (state.teamOpen || '').split(',').filter(branch);
    const teams = rosterTeams(),
      requestedRosters = new Set((state.teamRosterOpen || '').split(','));
    const openRosters = dense() ? teams.filter(id => requestedRosters.has(id)) : [];
    const sameBranches =
      JSON.stringify([...(saved?.branchState?.expanded || [])].filter(branch).sort()) ===
      JSON.stringify([...requestedOpen].sort());
    const sameRosters =
      !dense() || JSON.stringify(saved?.rosterOpen || []) === JSON.stringify(openRosters);
    const valid =
      saved &&
      sameBranches &&
      sameRosters &&
      Array.isArray(saved.branchState?.expanded) &&
      saved.viewport?.pan &&
      saved.positions;
    activeConfig = {
      ...(valid ? saved : {}),
      seeds: [graph.root],
      kinds: unique([...graph.nodes.values()].map(n => n.kind).concat('role')),
      relation: 'all',
      openRosters,
      showRoster: showRoster(),
      showAllNodes,
      typeLabels: new Map(
        records()
          .filter(r => r.kind === 'type')
          .map(t => [t.typeKey, t.name])
      ),
      comparedTeams: compare() ? contactTeams() : [],
      selected: [focus],
      pinned: valid ? saved.pinned || [] : [],
    };
    if (!workspace && !valid && requestedOpen.length) {
      activeConfig.branchState = { expanded: unique([graph.root, ...requestedOpen]) };
      activeConfig.positions =
        saved?.positions && Object.keys(saved.positions).length
          ? saved.positions
          : { [graph.root]: { x: 0, y: 0 } };
      activeConfig.viewport = saved?.viewport || { zoom: 1, pan: { x: 0, y: 0 } };
    }
    if (workspace) {
      const { config, business } = workspace,
        stored = config.teamOverlay;
      Object.assign(activeConfig, config, {
        typeLabels: workspace.labels,
        openRosters,
        showRoster: showRoster(),
        showAllNodes,
      });
      if (
        stored?.scope === graph.root &&
        stored.edition === graph.edition &&
        (stored.knowledge || '') === (state.teamKnowledge || '')
      ) {
        activeConfig.memberTeam = stored.focus === state.teamFocus ? stored.memberTeam : '';
        activeConfig.positions = { ...stored.positions, ...config.positions };
        activeConfig.pinned = unique([...config.pinned, ...(stored.pinned || [])]).filter(
          id => business.nodes.has(id) || graph.assignments.has(id)
        );
      }
      if (state.teamFocus && graph.nodes.has(state.teamFocus))
        activeConfig.selected = [state.teamFocus];
      if (state.teamOpen && !config.viewport)
        activeConfig.branchState = {
          ...config.branchState,
          expanded: unique([graph.root, ...requestedOpen]),
        };
    }
    key = keyNow;
    signature = '';
    starting = true;
    const layer = index && new Map(index.lines.map(l => [l.id, l.segments[0].layer]));
    const notify = model => {
      last = model;
      if (workspace) updateWorkspace(model);
      else {
        const detail = panel.querySelector('[data-team-details]'),
          old = detail.querySelector(':focus');
        const next = JSON.stringify([
          model.selected,
          model.edge?.line.id,
          model.dutyCard?.id,
          model.expanded,
          model.rosterOpen,
        ]);
        if (signature !== next) {
          const changed = signature;
          signature = next;
          detail.innerHTML = inspector(model) + comparisonKnowledge();
          if (changed) detail.scrollTop = 0;
          if (old?.dataset.action)
            Array.from(detail.querySelectorAll('button'))
              .find(b => b.dataset.action === old.dataset.action && b.dataset.id === old.dataset.id)
              ?.focus({ preventScroll: true });
        }
      }
      for (const el of host.querySelectorAll('g[data-trace]'))
        el.dataset.teamLayer = (model.layers || layer).get(el.dataset.trace) || 'business';
      if (!dense())
        for (const el of host.querySelectorAll('.node.person .avatar')) {
          const node = graph.nodes.get(el.closest('.node').dataset.id);
          if (node) el.outerHTML = portrait(node.person, node.name);
        }
      portraits.refresh();
      const n = model.visible.filter(id => graph.nodes.get(id)?.kind === 'person').length;
      const t = model.visible.filter(id => graph.nodes.get(id)?.kind === 'orgUnit').length;
      const branches = model.expanded.filter(branch);
      const open = model.rosterOpen || branches,
        visibleTeams = teams.filter(id => model.visible.includes(id));
      const all = panel.querySelector('[data-action="team-rosters"]');
      if (all) {
        const full = visibleTeams.length > 0 && visibleTeams.every(id => open.includes(id));
        all.disabled = !visibleTeams.length || !activeConfig.kinds.includes('person');
        all.textContent = full ? '全部收起' : '全部展开';
        all.title = (full ? '收起' : '展开') + '所有团队的人员名单';
      }
      const stats = model.people || peopleInTeams(graph, branches);
      const count = panel.querySelector('[data-team-count]');
      if (dense()) {
        const direct = graph.edges.filter(
          x => x.layer === 'business' && (x.from === graph.root || x.to === graph.root)
        );
        const staff = peopleInTeams(graph, visibleTeams);
        count.textContent =
          direct.length +
          ' 条直接业务关系 · ' +
          (graph.facts.get(graph.root)?.length || 0) +
          ' 条事实与规则' +
          (showRoster()
            ? ' · ' + visibleTeams.length + ' 个分工板块 · ' + staff.byPerson.size + ' 位人员'
            : '');
      } else if (compare()) {
        const staff = peopleInTeams(graph, visibleTeams);
        count.textContent =
          visibleTeams.length +
          ' 个分工板块 · ' +
          staff.byPerson.size +
          ' 位人员' +
          (staff.across.length ? ' · ' + staff.across.length + ' 人跨业务' : '');
      } else
        count.textContent =
          graph.scope.type === 'project'
            ? stats.byPerson.size +
              ' 位人员 · ' +
              stats.signatures +
              ' 次列名' +
              (stats.across.length ? ' · ' + stats.across.length + ' 人跨业务' : '')
            : t + ' 个团队或板块 · ' + n + ' 位可见人员';
      const zoom = panel.querySelector('[data-team-zoom]');
      if (zoom) zoom.textContent = model.zoom + '%';
      const coreStatus = panel.querySelector('[data-team-core-status]');
      const densityBtn = panel.querySelector('[data-team-density]');
      if (model.coreFocus && model.coreFocus.total > 25) {
        const shown = model.visible.length;
        if (coreStatus) {
          coreStatus.hidden = false;
          coreStatus.textContent = model.coreFocus.showingAll
            ? `已显示全部 ${shown} 节点`
            : `核心 ${shown} / ${model.coreFocus.total} 节点`;
        }
        if (densityBtn) {
          densityBtn.hidden = false;
          densityBtn.textContent = model.coreFocus.showingAll
            ? '仅看核心节点'
            : `显示全部 (${model.coreFocus.total})`;
        }
      } else {
        if (coreStatus) coreStatus.hidden = true;
        if (densityBtn) densityBtn.hidden = true;
      }
      const selection = panel.querySelector('[data-team-selection]');
      if (selection)
        selection.textContent = model.edge
          ? '已选连线'
          : model.selected
            ? '已选 ' + graph.nodes.get(model.selected).name
            : '';
      const branchParam = branches.join(',') || 'none';
      const rosterParam =
        dense() && showRoster() && activeConfig.kinds.includes('person')
          ? open.join(',')
          : state.teamRosterOpen;
      if (
        !starting &&
        (model.selected !== state.teamFocus ||
          state.teamOpen !== branchParam ||
          state.teamRosterOpen !== rosterParam)
      ) {
        state.teamRosterOpen = rosterParam;
        state.teamFocus = model.selected || '';
        state.teamOpen = branchParam;
        if (!graph.chooseKnowledge) panel.querySelector('.team-missing')?.remove();
        url(true);
      }
    };
    if (dense()) canvas = mountBusinessOverlay(host, graph, activeConfig, notify, workspace?.data);
    else if (grouped()) canvas = mountGroupedTeams(host, graph, activeConfig, notify);
    else {
      canvas = mountRelationCanvas(
        host,
        activeConfig,
        index,
        new Map([
          ['orgUnit', '团队或板块'],
          ['person', '人员'],
          ['concept', '项目'],
        ]),
        notify
      );
      if (last?.zoom > 0 && last.zoom < 60) {
        canvas.zoom(68 / last.zoom);
      }
    }
    const searchBox = panel.querySelector('[data-team-search]');
    if (searchBox && !searchBox.dataset.boundTeamSearch) {
      searchBox.dataset.boundTeamSearch = '1';
      const locateByQuery = () => {
        const q = searchBox.value.trim().toLocaleLowerCase();
        if (!q || !graph) return;
        const candidates = [...graph.nodes.values()].filter(n => n.id !== graph.root && n.name);
        const exact = candidates.find(n => n.name.toLocaleLowerCase() === q);
        const partial = exact || candidates.find(n => n.name.toLocaleLowerCase().includes(q));
        if (partial) pick(partial.id, true);
      };
      searchBox.addEventListener('change', locateByQuery);
      searchBox.addEventListener('keydown', event => {
        if (event.key === 'Enter') {
          event.preventDefault();
          locateByQuery();
        }
      });
    }
    if (!workspace && !valid && requestedOpen.length) {
      canvas.select(graph.nodes.has(focus) ? focus : graph.root);
    }
    if (
      focus &&
      graph.nodes.has(focus) &&
      focus !== graph.root &&
      (!last.visible.includes(focus) || last.selected !== focus)
    )
      pick(focus, false);
    starting = false;
    if (
      dense() &&
      showRoster() &&
      activeConfig.kinds.includes('person') &&
      (state.teamRosterOpen || '') !== last.rosterOpen.join(',')
    ) {
      state.teamRosterOpen = last.rosterOpen.join(',');
      url(true);
    }
    if (workspace) {
      const mounted = canvas;
      return {
        ...mounted,
        snapshot: () => ({ ...workspace.snapshot, viewport: mounted.snapshot().viewport }),
        pin() {
          activeConfig.pinned = unique([
            ...workspace.config.pinned,
            ...activeConfig.pinned.filter(id => !workspace.business.nodes.has(id)),
          ]);
          mounted.pin();
        },
        destroy() {
          portraits.destroy();
          mounted.destroy();
          canvas = null;
          sharedView = null;
        },
      };
    }
    function updateWorkspace(model) {
      const { business, config, notify } = workspace,
        snap = model.snapshot;
      const native = branchContents(
        graph.root,
        new Set(model.expanded),
        snap.branchState.added.filter(id => business.nodes.has(id)),
        business
      ).ids;
      const only = ids => ids.filter(id => native.has(id)),
        positions = Object.entries(snap.positions);
      workspace.snapshot = {
        viewport: snap.viewport,
        positions: Object.fromEntries(positions.filter(([id]) => native.has(id))),
        pinned: only(activeConfig.pinned),
        branchState: {
          ...snap.branchState,
          expanded: only(snap.branchState.expanded),
          added: only(snap.branchState.added),
          hidden: only(snap.branchState.hidden),
        },
      };
      const directory = positions.filter(([id]) => !native.has(id) && graph.assignments.has(id));
      const lastPrefs = config.teamOverlay,
        sameEdition =
          lastPrefs?.scope === graph.root &&
          lastPrefs.edition === graph.edition &&
          (lastPrefs.knowledge || '') === (state.teamKnowledge || '');
      const directoryPositions = Object.fromEntries(directory);
      if (sameEdition)
        for (const id of activeConfig.pinned) {
          if (
            !native.has(id) &&
            graph.assignments.has(id) &&
            !directoryPositions[id] &&
            lastPrefs.positions[id]
          )
            directoryPositions[id] = lastPrefs.positions[id];
        }
      const retain = !showRoster() && sameEdition;
      config.teamOverlay = {
        scope: graph.root,
        edition: graph.edition,
        knowledge: state.teamKnowledge || '',
        visible: showRoster(),
        open:
          showRoster() && activeConfig.kinds.includes('person')
            ? model.rosterOpen
            : (state.teamRosterOpen || '').split(',').filter(Boolean),
        focus: model.selected || '',
        memberTeam: model.memberTeam || '',
        positions: retain ? lastPrefs.positions : directoryPositions,
        pinned: retain
          ? lastPrefs.pinned
          : activeConfig.pinned.filter(id => Object.hasOwn(directoryPositions, id)),
      };
      const edge = model.edge,
        segments = edge?.segments.filter(s => s.layer !== 'project'),
        businessEdge = segments?.length ? { ...edge, segments } : null;
      const replace =
        !!model.memberTeam ||
        (!!model.selected && !native.has(model.selected)) ||
        (!!edge && !businessEdge);
      const body = () =>
        replace ? inspector(model) : model.selected ? inspector(model, true) : '';
      const seen = new Set(model.claimIds),
        lines = model.lines.filter(l =>
          l.segments.some(s => s.layer !== 'project' && seen.has(s.record.id))
        );
      const claims = unique(
        lines.flatMap(l =>
          l.segments
            .filter(s => s.layer !== 'project' && seen.has(s.record.id))
            .map(s => s.record.id)
        )
      );
      notify(
        {
          ...model,
          snapshot: workspace.snapshot,
          ids: [...native],
          visible: only(model.visible),
          selected: native.has(model.selected) ? model.selected : '',
          claimIds: claims,
          lineCount: lines.length,
          edge: businessEdge,
        },
        {
          body,
          replace,
          key: [model.selected, model.memberTeam, model.edge?.line.id, model.rosterOpen],
          selected: !!(model.selected || edge),
          pins: model.visible.filter(id => activeConfig.pinned.includes(id)).length,
        }
      );
    }
  }
  function pick(id, expand) {
    if (!canvas || !graph.nodes.has(id)) return;
    if (grouped()) {
      canvas.reveal(id, expand);
      return;
    }
    if (!last.visible.includes(id)) {
      const queue = [graph.root],
        parent = new Map([[graph.root, null]]);
      for (let i = 0; i < queue.length && !parent.has(id); i++)
        for (const edge of graph.edges) {
          const other = edge.from === queue[i] ? edge.to : edge.to === queue[i] ? edge.from : null;
          if (other && !parent.has(other)) {
            parent.set(other, queue[i]);
            queue.push(other);
          }
        }
      const path = [];
      for (let p = parent.get(id); p; p = parent.get(p)) path.unshift(p);
      for (const p of path) if (!last.expanded.includes(p)) canvas.toggle(p);
    }
    if (expand && graph.nodes.get(id)?.kind === 'orgUnit' && !last.expanded.includes(id))
      canvas.toggle(id);
    canvas.select(id);
  }
  function enter(scope, focus = '') {
    capture();
    state.teamScope = scope;
    state.teamFocus = focus;
    state.teamEdition = 'current';
    state.teamKnowledge = '';
    state.teamCompare = '';
    state.teamOpen = '';
    state.teamRosterOpen = '';
    state.teamMode = '';
    url();
    render();
    document
      .querySelector('#network-canvas .relation-stage, #team-network .relation-stage, #team-back')
      ?.focus({ preventScroll: true });
  }
  function restore(prefs) {
    const scope = scopes().find(s => s.type === 'project' && s.id === prefs?.scope && record(s.id));
    if (!scope && !state.teamScope) return;
    Object.assign(state, {
      teamScope: scope?.id || '',
      teamEdition: scope ? prefs.edition : '',
      teamKnowledge: scope ? prefs.knowledge : '',
      teamCompare: '',
      teamFocus: scope ? prefs.focus : '',
      teamMode: scope && !prefs.visible ? 'knowledge' : '',
      teamOpen: '',
      teamRosterOpen: scope ? prefs.open.join(',') : '',
    });
    url(true);
  }
  function handle(action, data) {
    if (!action.startsWith('team-')) return false;
    if (action === 'team-compare') {
      const active = compare();
      capture();
      state.teamCompare = active ? '' : 'contacts';
      state.teamEdition = 'current';
      state.teamKnowledge = '';
      state.teamFocus = graph.root;
      state.teamOpen = '';
      state.teamRosterOpen = '';
      url();
      render();
      document.getElementById('team-compare')?.focus({ preventScroll: true });
    }
    if (action === 'team-open') {
      opener = document.activeElement?.id || '';
      enter(data.scope, data.id || '');
    }
    if (action === 'team-back') {
      capture();
      state.teamScope = '';
      state.teamFocus = '';
      state.teamEdition = '';
      state.teamKnowledge = '';
      state.teamCompare = '';
      state.teamOpen = '';
      state.teamRosterOpen = '';
      state.teamMode = '';
      url();
      render();
      (
        document.getElementById(opener) ||
        document.getElementById('show-team-people') ||
        document.getElementById('network-canvas')
      )?.focus({ preventScroll: true });
    }
    if (action === 'team-pick') pick(data.id, true);
    if (action === 'team-roster') {
      const open = last.rosterOpen || [];
      canvas.setRosters(
        open.includes(data.id) ? open.filter(id => id !== data.id) : [...open, data.id],
        data.id
      );
    }
    if (action === 'team-rosters') {
      const teams = rosterTeams().filter(id => last.visible.includes(id)),
        open = last.rosterOpen || last.expanded;
      const close = teams.length && teams.every(id => open.includes(id));
      if (dense())
        canvas.setRosters(
          close ? open.filter(id => !teams.includes(id)) : unique([...open, ...teams])
        );
      else {
        const selected = last.selected;
        const toToggle = teams.filter(id => open.includes(id) === Boolean(close));
        if (toToggle.length <= 1) {
          for (const id of toToggle) canvas.toggle(id);
          if (last.visible.includes(selected)) pick(selected, false);
          else canvas.select(graph.root);
        } else {
          const nextBranches = close
            ? open.filter(id => id !== graph.root && !teams.includes(id))
            : unique([...open.filter(id => id !== graph.root), ...teams]);
          const keepBearings = Object.fromEntries(
            Object.entries(last.snapshot?.positions || {}).filter(
              ([id]) => id === graph.root || teams.includes(id) || activeConfig.pinned.includes(id)
            )
          );
          capture();
          try {
            sessionStorage.setItem(
              key,
              JSON.stringify({
                positions: Object.keys(keepBearings).length
                  ? keepBearings
                  : { [graph.root]: { x: 0, y: 0 } },
                viewport: { zoom: 1, pan: { x: 0, y: 0 } },
                pinned: activeConfig.pinned,
              })
            );
          } catch {}
          state.teamOpen = nextBranches.join(',') || 'none';
          state.teamFocus = graph.nodes.has(selected) ? selected : graph.root;
          url(true);
          render();
          document.querySelector('[data-action="team-rosters"]')?.focus({ preventScroll: true });
        }
      }
    }
    if (action === 'team-density') {
      showAllNodes = !showAllNodes;
      capture();
      try {
        if (key) sessionStorage.removeItem(key);
      } catch {}
      render();
      document.querySelector('[data-team-density]')?.focus({ preventScroll: true });
      return true;
    }
    if (action === 'team-toggle') canvas?.toggle(data.id);
    if (action === 'team-fit') canvas?.fit();
    if (action === 'team-plus') canvas?.zoom(1.25);
    if (action === 'team-minus') canvas?.zoom(0.8);
    return true;
  }
  function focusControl(id) {
    const el = document.getElementById(id),
      settings = el?.closest('.project-layer-settings');
    if (settings) settings.open = true;
    el?.focus({ preventScroll: true });
  }
  function change(target) {
    if (target.dataset.teamControl === 'overlay') {
      const on = target.checked,
        selected = last?.selected;
      const anchored =
        selected === graph.root ||
        graph.edges.some(x => x.layer === 'business' && (x.from === selected || x.to === selected));
      const next = on || anchored ? selected : graph.root;
      if (next && next !== selected) canvas.select(next);
      capture();
      state.teamMode = on ? 'groups' : 'knowledge';
      state.teamFocus = next || graph.root;
      url();
      render();
      document.querySelector('[data-team-control="overlay"]')?.focus({ preventScroll: true });
      return true;
    }
    if (target.dataset.teamControl === 'scope') {
      enter(target.value);
      focusControl('team-scope');
      return true;
    }
    if (target.dataset.teamControl === 'edition') {
      capture();
      state.teamEdition = target.value;
      state.teamKnowledge = '';
      state.teamFocus = '';
      state.teamOpen = '';
      state.teamRosterOpen = '';
      url();
      render();
      focusControl('team-edition');
      return true;
    }
    if (target.dataset.teamControl === 'knowledge') {
      capture();
      state.teamKnowledge = target.value;
      state.teamFocus = '';
      state.teamOpen = '';
      state.teamRosterOpen = '';
      url();
      render();
      focusControl('team-knowledge');
      return true;
    }
    return false;
  }
  return {
    opened,
    embedded,
    standalone,
    projectAnchor,
    missingNotice,
    html,
    mount,
    capture,
    handle,
    change,
    entry,
    overviewEntry,
    restore,
    escape() {
      if (!opened()) return false;
      if (projectAnchor()) {
        const settings = document.querySelector('.project-layer-settings[open]');
        if (settings) {
          settings.open = false;
          settings.querySelector('summary').focus();
          return true;
        }
        return false;
      }
      canvas?.select('');
      return true;
    },
  };
}
