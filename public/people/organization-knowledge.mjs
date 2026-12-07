import { button, escape } from '../core/ui.mjs';

export const organizationLink =
  '<a href="#module=people&view=orgbooks&type=project">组织与分工</a>';
export const historyName = key =>
  ({ 'history:assignment': '历史任职', 'history:parent': '历史组织隶属' })[key] || '';
export function historyOptions(claims) {
  return [...new Set(claims.map(c => c.organizationHistory).filter(Boolean))]
    .map(k => [k, historyName(k)])
    .filter(([, label]) => label);
}
export function ownershipSummary(claims) {
  const actions = historyOptions(claims)
    .map(([id, label]) =>
      button(
        label + ' · ' + claims.filter(c => c.organizationHistory === id).length + ' 条',
        'ow-claim-type',
        'data-kind="' + escape(id) + '"',
        'inline-action'
      )
    )
    .join('');
  return (
    '<section class="section"><h3>组织与分工</h3><p>公司岗位、组织隶属和本届项目分工可在名册中核对。业务知识引用当时确认的版本。 ' +
    organizationLink +
    '</p>' +
    (actions
      ? '<details><summary>查看历史记录</summary><div class="toolbar compact">' +
        actions +
        '</div></details>'
      : '') +
    '</section>'
  );
}
const href = params => '#' + escape(new URLSearchParams(params).toString());
export function referenceSection(claim, scopes = [], canEdit = false) {
  const refs = claim.organizationRefs || [];
  const edit = canEdit
    ? button(
        refs.length ? '编辑分工引用' : '引用项目分工',
        'edit-duty-refs',
        'data-id="' + escape(claim.id) + '"',
        'inline-action'
      )
    : '';
  if (!refs.length) return edit ? '<div class="toolbar section">' + edit + '</div>' : '';
  function entry(ref) {
    const scope = scopes.find(s => s.bookId === ref.bookId);
    const citation = scope?.cited.knowledge
      .find(c => c.id === claim.id)
      ?.refs.find(
        r =>
          r.id === ref.id &&
          r.version === ref.version &&
          (!ref.teamRef || r.groupVersion === ref.teamRef.version)
      );
    const row =
      citation &&
      scope.cited.rows.find(
        r =>
          r.id === ref.id && r.version === ref.version && r.groupVersion === citation.groupVersion
      );
    const current = scope?.current.rows.find(r => r.id === ref.id);
    const route = {
      module: 'people',
      view: 'orgbooks',
      ...(scope?.type ? { type: scope.type } : {}),
      bookId: ref.bookId,
      id: ref.id,
    };
    const edition = ref.bookVersion ? { bookVersion: String(ref.bookVersion) } : {};
    const section =
      ref.bookVersion && ref.teamRef && scope?.type !== 'company'
        ? '<a href="' +
          href({ ...route, ...edition, id: ref.teamRef.id, version: String(ref.teamRef.version) }) +
          '">引用时的板块正文</a> '
        : '';
    const separate =
      row &&
      scope.cited.rows.some(
        r =>
          r.group === row.group &&
          r.groupVersion !== row.groupVersion &&
          scope.cited.knowledge
            .find(c => c.id === claim.id)
            ?.refs.some(
              ref =>
                ref.id === r.id && ref.version === r.version && ref.groupVersion === r.groupVersion
            )
      );
    const graph =
      row && scope.type === 'project'
        ? '<a href="' +
          href({
            module: 'ontology',
            ontology: claim.ontologyId,
            view: 'graph',
            graphFocus: scope.id,
            teamScope: scope.id,
            teamEdition: 'cited',
            teamKnowledge: claim.id,
            teamFocus: separate ? row.group + '@' + row.groupVersion : row.group,
          }) +
          '">在图中看当时的人员</a>'
        : '';
    const parent =
      row && scope.cited.groups.find(g => g.id === row.group && g.version === row.groupVersion);
    const label = row
      ? [parent?.name, row.scope, row.name].filter(Boolean).join(' · ')
      : '关联分工';
    const people = row?.people
      .map(p => (p.label && p.label !== p.name ? p.name + '（原表 ' + p.label + '）' : p.name))
      .join('、');
    return (
      '<div class="business-knowledge-row"><strong>' +
      escape(label) +
      '</strong>' +
      (people ? '<p>' + escape(people) + '</p>' : '') +
      '<div class="toolbar compact"><a href="' +
      href({
        ...route,
        ...edition,
        version: String(ref.version),
        ...(ref.teamRef
          ? { teamId: ref.teamRef.id, teamVersion: String(ref.teamRef.version) }
          : {}),
      }) +
      '">引用时的分工 · 第 ' +
      escape(String(ref.version)) +
      ' 版</a> ' +
      section +
      (current || !scope
        ? '<a href="' + href(route) + '">当前分工</a>'
        : '<a href="' +
          href({ module: 'people', view: 'orgbooks', bookId: ref.bookId }) +
          '">查看当前名册</a>') +
      ' ' +
      graph +
      '</div></div>'
    );
  }
  return (
    '<section class="section" aria-label="关联分工"><div class="detail-heading"><h3>关联分工</h3>' +
    edit +
    '</div>' +
    entry(refs[0]) +
    (refs.length > 1
      ? '<details><summary>其余 ' +
        (refs.length - 1) +
        ' 项分工</summary>' +
        refs.slice(1).map(entry).join('') +
        '</details>'
      : '') +
    '</section>'
  );
}
export function graphDutyKnowledge(claims, selected) {
  const ids = new Set(selected),
    items = claims.filter(
      c =>
        c.usable &&
        c.organizationRefs?.length &&
        [c.objectId, c.fromId, c.toId].some(id => ids.has(id))
    );
  const item = c =>
    '<div class="business-knowledge-row">' +
    button(escape(c.name), 'open-record', 'data-id="' + escape(c.id) + '"', 'text-title') +
    '</div>';
  return items.length
    ? '<section class="object-section"><h3>引用分工的知识 · ' +
        items.length +
        '</h3>' +
        items.slice(0, 3).map(item).join('') +
        (items.length > 3
          ? '<details><summary>其余 ' +
            (items.length - 3) +
            ' 条</summary>' +
            items.slice(3).map(item).join('') +
            '</details>'
          : '') +
        '</section>'
    : '';
}
