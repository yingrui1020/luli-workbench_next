import {
  escape as e,
  field,
  select,
  icon,
  searchInput,
  normalizeStatus,
  trapDialogFocus,
} from '../core/ui.mjs';
import { plainMarkdown, renderReadingMarkdown } from '../core/reading-markdown.mjs';
import { createProjectDocument } from '../projects/project-document.mjs';
import { projectMarkdown, sourceLine } from '../projects/project-document-model.mjs';
import { actionMenu, listActions, mountListControls } from '../core/list-controls.mjs';
import { readSwrCache, writeSwrCache, invalidateSwrCache } from '../core/workspace-cache.mjs';
import { personAvatar, mountPersonAvatars } from './person-avatar.mjs';

const title = { project: '项目分工', company: '公司组织', pending: '待核对' };
const orgRunSummaryNote = {
  empty: '未找到明确分工',
  unchanged: '所选原文无变化',
};
const orgRunStatusBadge = raw => {
  const mapped =
    raw === 'empty' || raw === 'unchanged'
      ? normalizeStatus('completed')
      : normalizeStatus(raw, '已完成');
  const note = orgRunSummaryNote[raw] || '';
  return (
    '<span class="' +
    e(mapped.badgeClass) +
    '">' +
    e(mapped.label) +
    '</span>' +
    (note ? ' <span class="small muted">' + e(note) + '</span>' : '')
  );
};
const recentOrgRevalidations = new Map();
const kindTitle = {
  node: '目录',
  duty: '项目角色',
  membership: '成员归属',
  position: '公司岗位',
  appointment: '岗位任职',
};
const href = values =>
  '#' +
  new URLSearchParams(
    Object.fromEntries(
      Object.entries({ module: 'people', view: 'orgbooks', ...values }).filter(
        ([, v]) => v != null && v !== ''
      )
    )
  );
const link = (name, values, attrs = '') =>
  '<a href="' + e(href(values)) + '" ' + attrs + '>' + e(name) + '</a>';
const btn = (action, label, extra = '', cls = 'secondary') =>
  '<button type="button" class="' +
  cls +
  '" data-org="' +
  action +
  '" ' +
  extra +
  '>' +
  label +
  '</button>';
const itemAttr = id => 'data-id="' + e(id) + '"';
const rowAction = (action, label, description, extra = '') =>
  btn(action, label, 'aria-label="' + e(description) + '" ' + extra, 'inline-action');
const editButton = (id, name) =>
  btn(
    'edit',
    icon('edit'),
    itemAttr(id) + ' aria-label="编辑' + e(name) + '" title="编辑"',
    'list-icon-button org-edit'
  );
const addButton = (action, label) =>
  btn(action, icon('plus'), 'aria-label="' + label + '" title="' + label + '"', 'list-icon-button');
const opts = items => items.map(v => [v.id, v.name || v.title]);
const linkedObjects = (objects, ontology, teams = false) =>
  (objects || []).filter(
    v =>
      (v.ontologyId === ontology || v.ontologyIds?.includes(ontology)) &&
      (teams ? v.kind === 'orgUnit' : v.kind !== 'orgUnit')
  );

const personHref = (id, back) =>
  '#' + new URLSearchParams({ module: 'people', view: 'person', id, ...(back ? { back } : {}) });
const personLink = (person, back, showSourceName = true) =>
  '<a href="' +
  e(personHref(person.id, back)) +
  '">' +
  e(person.name) +
  '</a>' +
  (showSourceName && person.sourceName && person.sourceName !== person.name
    ? ' <span class="small muted">（原表 ' + e(person.sourceName) + '）</span>'
    : '');
const personLinks = (v, back, showSourceName = true) =>
  (v.persons || []).map(p => personLink(p, back, showSourceName)).join('、');
const companyTeamLabel = (name, leaders = []) =>
  name + ' · ' + (leaders.map(p => p.name).join('、') || '未设负责人');
const designationTitles = { primary: '主部门', main: '本岗', secondary: '兼任', acting: '代理' };
const designationBadge = v =>
  v.designation && designationTitles[v.designation]
    ? '<span class="badge">' + designationTitles[v.designation] + '</span>'
    : '';
const personIdentity = (p, back, extra = '') =>
  '<span class="catalog-person-identity org-person">' +
  personAvatar(p) +
  personLink(p, back) +
  extra +
  '</span>';
const rosterPeople = (v, back) =>
  '<div class="org-people">' +
  (v.persons || []).map(p => personIdentity(p, back)).join('') +
  '</div>';
const rawLinks = (rows, back) =>
  (rows || [])
    .map(
      x =>
        '<li><a href="' +
        e(
          '#' +
            new URLSearchParams({
              module: 'materials',
              view: 'material',
              id: x.sourceId,
              snapshotId: x.snapshotId,
              blockId: x.blockId,
              tab: 'content',
              ...(x.cell ? { cell: x.cell } : {}),
              ...(back ? { back } : {}),
            })
        ) +
        '">' +
        e(x.cell ? '原表 ' + x.cell : '原句') +
        '</a>　' +
        e(x.quote) +
        '</li>'
    )
    .join('');
const sourceTarget = (hash, back) => {
  const params = new URLSearchParams(hash.slice(1));
  if (params.get('view') === 'material') params.set('back', back);
  return '#' + params;
};
const details = (label, content) =>
  '<details class="section"><summary>' + e(label) + '</summary>' + content + '</details>';
const actions = (...buttons) => '<div class="head-actions">' + buttons.join('') + '</div>';
const matches = (q, ...values) => values.some(v => (v || '').toLocaleLowerCase().includes(q));
const projectLabel = value => {
  const [name, translation] = value.split(/\s*(?:[｜|]| \/ )\s*/, 2);
  return translation && /\p{Script=Han}/u.test(name) && !/\p{Script=Han}/u.test(translation)
    ? name
    : value;
};
const inPeriod = (v, day) =>
  (!(v.from || v.confirmedOn) || (v.from || v.confirmedOn) <= day) && (!v.to || v.to >= day);
const period = v =>
  v.from
    ? v.to
      ? v.from + ' 至 ' + v.to
      : v.from + ' 起'
    : v.confirmedOn
      ? v.confirmedOn + ' 已确认 · 起始日未知' + (v.to ? '，至 ' + v.to : '')
      : v.to
        ? '截至 ' + v.to
        : '未登记';
const dates = new Intl.DateTimeFormat('en-CA', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  timeZone: 'Asia/Shanghai',
});
const openDirectories = new WeakMap();
const memberSelections = new WeakMap(),
  groupNotices = new WeakMap();

function indexDirectory(nodes) {
  const byId = new Map(nodes.map(node => [node.id, node]));
  const children = Map.groupBy(nodes, node => node.parentId || null);
  function path(id) {
    const result = [];
    for (let node = byId.get(id); node; node = byId.get(node.parentId)) result.unshift(node);
    return result;
  }
  return { byId, children, path };
}

function organizationTable(label, headers, rows, empty) {
  if (!rows.length) return '<p class="org-empty">' + e(empty) + '</p>';
  return (
    '<div class="table-wrap org-table-wrap"><table class="materials-table org-table" aria-label="' +
    e(label) +
    '"><thead><tr>' +
    headers
      .map(name =>
        typeof name === 'string'
          ? '<th scope="col">' + e(name) + '</th>'
          : '<th scope="col" class="org-select-cell">' + name.html + '</th>'
      )
      .join('') +
    '</tr></thead><tbody>' +
    rows
      .map(cells => '<tr>' + cells.map(cell => '<td>' + cell + '</td>').join('') + '</tr>')
      .join('') +
    '</tbody></table></div>'
  );
}

function companyContent({
  entries,
  positions,
  visibleMembers,
  selected,
  hasTargets,
  recordLink,
  back,
}) {
  const appointments = entries.filter(v => v.kind === 'appointment');
  const positionNames = new Map(positions.map(v => [v.id, v.name]));
  const appointmentsByPosition = Map.groupBy(appointments, v => v.positionId);
  const posts = positions.flatMap(position => {
    const assigned = appointmentsByPosition.get(position.id) || [];
    const editPosition = rowAction(
      'edit',
      '编辑岗位',
      '编辑岗位 ' + position.name,
      itemAttr(position.id)
    );
    const assign = rowAction(
      'add-appointment',
      '登记任职',
      '为岗位 ' + position.name + ' 登记任职',
      'data-position="' + e(position.id) + '"'
    );
    if (!assigned.length)
      return [
        [
          recordLink(position, position.name),
          '<span class="muted">暂无在任记录</span>',
          '—',
          actions(editPosition, assign),
        ],
      ];
    return assigned.map(term => [
      recordLink(position, position.name),
      rosterPeople(term, back) + designationBadge(term),
      recordLink(term, period(term)),
      actions(
        editPosition,
        rowAction(
          'edit',
          '编辑任职',
          '编辑 ' + position.name + ' 的任职 ' + (term.persons || []).map(p => p.name).join('、'),
          itemAttr(term.id)
        )
      ),
    ]);
  });
  const postsByPerson = new Map();
  for (const term of appointments)
    for (const person of term.persons || []) {
      if (!postsByPerson.has(person.id)) postsByPerson.set(person.id, []);
      postsByPerson
        .get(person.id)
        .push(
          recordLink(term, positionNames.get(term.positionId) || term.name) + designationBadge(term)
        );
    }
  const memberRows = visibleMembers.map(({ person, terms }) => [
    '<label class="checkbox org-select-cell"><input type="checkbox" data-org-member-choice value="' +
      e(person.id) +
      '" aria-label="选择 ' +
      e(person.name) +
      '"' +
      (selected.has(person.id) ? ' checked' : '') +
      (terms.length !== 1 ? ' disabled title="请先核对这位成员的归属记录"' : '') +
      '></label>',
    personIdentity(
      person,
      back,
      designationBadge(terms.find(v => v.designation === 'primary') || {})
    ),
    postsByPerson.get(person.id)?.join('、') || '<span class="muted">仅确认成员归属</span>',
    terms.map(term => recordLink(term, period(term))).join('、'),
    actions(
      ...terms.map(term =>
        rowAction('edit', '编辑归属', '编辑 ' + person.name + ' 的成员归属', itemAttr(term.id))
      ),
      ...(positions.length
        ? [
            rowAction(
              'add-appointment',
              '登记任职',
              '为 ' + person.name + ' 登记任职',
              'data-person="' + e(person.id) + '"'
            ),
          ]
        : [])
    ),
  ]);
  const section = (heading, control, body) =>
    '<section class="org-section"><div class="org-section-head"><h3>' +
    heading +
    '</h3>' +
    control +
    '</div>' +
    body +
    '</section>';
  const bulkControls =
    visibleMembers.length || selected.size
      ? listActions({
          leading:
            '<span role="status" class="muted" data-org-selected>已选 ' +
            selected.size +
            ' 人</span>' +
            btn('clear-members', '清空', '', 'inline-action'),
          secondary:
            btn(
              'group-members',
              '批量分组',
              'data-org-has-targets="' +
                hasTargets +
                '"' +
                (hasTargets ? '' : ' title="请先在左侧新增目标组织"') +
                (!hasTargets || !selected.size ? ' disabled' : '')
            ) +
            (!hasTargets
              ? '<span class="muted" data-org-no-targets hidden>请先新增目标组织</span>'
              : ''),
        })
      : '';
  return (
    section(
      '岗位与在任人员',
      btn('add-position', '登记岗位') +
        (positions.length ? btn('add-appointment', '登记任职') : ''),
      organizationTable(
        '岗位与在任人员',
        ['岗位', '在任人员', '任期', '操作'],
        posts,
        '该组织尚未登记岗位。登记后即可为人员安排任职。'
      )
    ) +
    section(
      '直属成员',
      bulkControls + btn('add-membership', '登记成员'),
      organizationTable(
        '直属成员',
        [
          {
            html: '<label class="checkbox"><input type="checkbox" data-org-member-page aria-label="选择当前列表的成员"></label>',
          },
          '姓名',
          '本组岗位',
          '成员期间',
          '操作',
        ],
        memberRows,
        '该组织没有符合条件的直属成员。'
      )
    )
  );
}

function departmentView(bookId, nodeId, tab) {
  const key = 'luli:org-team-view:' + JSON.stringify([bookId, nodeId]);
  if (tab === 'overview' || tab === 'members') {
    try {
      sessionStorage.setItem(key, tab);
    } catch {}
    return tab;
  }
  try {
    if (sessionStorage.getItem(key) === 'members') return 'members';
  } catch {}
  return 'overview';
}

function teamOverviewBody({
  node,
  children,
  leadersOf,
  groups,
  count,
  back,
  openMembers,
  openTeam,
}) {
  const leaders = leadersOf(node.id),
    direct = groups.get(node.id) || [],
    pending = groups.get('pending') || [];
  const viewMembers = (group, label, description, cls = 'content-link') =>
    '<a class="' +
    cls +
    '" href="' +
    e(openMembers(group)) +
    '" aria-label="' +
    e(description) +
    '">' +
    e(label) +
    '</a>';
  const personList = list =>
    '<ul class="overview-person-list">' +
    list.map(p => '<li>' + personIdentity(p, back) + '</li>').join('') +
    '</ul>';
  const facts =
    '<dl class="overview-facts"><div><dt>总负责人</dt><dd>' +
    (leaders.length ? personList(leaders) : '<span class="muted">未设负责人</span>') +
    '</dd></div><div><dt>部门成员</dt><dd>' +
    viewMembers('all', count + ' 人', '查看全部 ' + count + ' 名部门成员', 'overview-number') +
    '</dd></div><div><dt>未分配</dt><dd>' +
    (pending.length
      ? viewMembers(
          'pending',
          pending.length + ' 人',
          '查看 ' + pending.length + ' 名未分配成员',
          'overview-number'
        )
      : '0 人') +
    '</dd></div></dl>';
  const directPeople =
    '<section class="overview-section"><div class="overview-section-heading"><h3>直属人员</h3>' +
    '<span class="overview-quantity">' +
    (direct.length
      ? viewMembers(node.id, direct.length + ' 人', '查看全部 ' + direct.length + ' 名直属人员')
      : '0 人') +
    '</span>' +
    (direct.length > 6 ? viewMembers(node.id, '查看全部', '打开直属人员完整名单') : '') +
    '</div>' +
    (direct.length ? personList(direct.slice(0, 6)) : '<p class="org-empty">暂无直属人员。</p>') +
    '</section>';
  const hasScope = children.some(child => child.scope?.trim());
  const rows = children
    .map(team => {
      const members = groups.get(team.id) || [],
        leads = leadersOf(team.id);
      const roster =
        '<span class="overview-compact-label" aria-hidden="true">成员</span>' +
        (members.length
          ? viewMembers(
              team.id,
              members.length + ' 人',
              '查看' + team.name + '的 ' + members.length + ' 名成员',
              'overview-roster-count'
            )
          : '<span class="overview-roster-count">0 人</span>') +
        (members.length
          ? '<span class="overview-portrait-strip" data-overview-team="' +
            e(team.id) +
            '"><span class="overview-portraits"></span>' +
            viewMembers(
              team.id,
              '+' + members.length,
              '查看' + team.name + '完整名单',
              'overview-more-members'
            ) +
            '</span>'
          : '');
      return (
        '<tr><td><a class="content-link overview-team-name" href="' +
        e(openTeam(team.id)) +
        '">' +
        e(team.name) +
        '</a></td>' +
        (hasScope
          ? '<td class="overview-scope-column"><span class="overview-compact-label" aria-hidden="true">分工</span><span class="overview-team-scope">' +
            e(team.scope || '—') +
            '</span></td>'
          : '') +
        '<td><div class="overview-team-leaders">' +
        (leads.length ? personList(leads) : '<span class="muted">未设负责人</span>') +
        '</div>' +
        '</td><td><div class="overview-roster">' +
        roster +
        '</div></td></tr>'
      );
    })
    .join('');
  return (
    facts +
    directPeople +
    '<section class="overview-section"><div class="overview-section-heading">' +
    '<h3>下属团队</h3><span class="overview-quantity">' +
    children.length +
    ' 个</span></div>' +
    '<div class="table-wrap org-table-wrap overview-teams-wrap"><table class="materials-table org-table overview-teams" aria-label="下属团队">' +
    '<thead><tr><th scope="col">团队</th>' +
    (hasScope ? '<th scope="col" class="overview-scope-column">分工</th>' : '') +
    '<th scope="col">负责人</th><th scope="col">成员</th></tr></thead><tbody>' +
    rows +
    '</tbody></table></div></section>'
  );
}

function fitTeamPortraits(panel, groups) {
  const observer = new ResizeObserver(entries => {
    for (const { target: strip, contentRect } of entries) {
      const members = groups.get(strip.dataset.overviewTeam);
      const portraits = strip.firstElementChild,
        more = strip.lastElementChild;
      const styles = getComputedStyle(strip),
        gap = parseFloat(styles.columnGap);
      const step = parseFloat(styles.getPropertyValue('--overview-portrait-size')) + gap;
      let visible = Math.min(members.length, Math.floor((contentRect.width + gap) / step));
      more.hidden = visible === members.length;
      if (!more.hidden) {
        // Reserve enough room for the overflow count even when it gains a digit.
        more.textContent = '+' + members.length;
        visible = Math.max(0, Math.floor((contentRect.width - more.offsetWidth) / step));
        more.textContent = '+' + (members.length - visible);
      }
      while (portraits.childElementCount > visible) portraits.lastElementChild.remove();
      const rendered = portraits.childElementCount;
      if (rendered < visible) {
        const added = members
          .slice(rendered, visible)
          .map(p => personAvatar(p, { hint: p.name }))
          .join('');
        portraits.insertAdjacentHTML('beforeend', added);
        for (let i = rendered; i < visible; i++) mountPersonAvatars(portraits.children[i]);
      }
    }
  });
  for (const strip of panel.querySelectorAll('[data-overview-team]')) observer.observe(strip);
  return observer;
}

function companyPersonnel({
  subteams,
  activeNode,
  entries,
  roles,
  teamMembers,
  targets,
  path,
  recordLink,
  back,
  leaderNames,
}) {
  const appointments = entries.filter(v => v.kind === 'appointment');
  const positions = entries.filter(v => v.kind === 'position');
  const teamId = activeNode.id;
  const upper = subteams.length > 0;
  const section = (heading, control, body) =>
    '<section class="org-section"><div class="org-section-head"><h3>' +
    heading +
    '</h3>' +
    control +
    '</div>' +
    body +
    '</section>';
  const posts = positions.flatMap(position => {
    const terms = appointments.filter(v => v.positionId === position.id);
    const editPosition = rowAction(
      'edit',
      '编辑岗位',
      '编辑岗位 ' + position.name,
      itemAttr(position.id)
    );
    const row = term => [
      recordLink(position, position.name),
      term ? rosterPeople(term, back) : '<span class="muted">还没有人</span>',
      actions(
        editPosition,
        term
          ? rowAction('edit', '编辑任职', '编辑 ' + position.name + ' 的任职', itemAttr(term.id))
          : rowAction(
              'add-appointment',
              '设置任职',
              '为 ' + position.name + ' 设置任职',
              'data-position="' + e(position.id) + '"'
            )
      ),
    ];
    return terms.length ? terms.map(row) : [row()];
  });
  const teamOptions = [
    ['pending', '未分配'],
    [teamId, '直属'],
    ...subteams.map(n => [n.id, n.name]),
  ];
  const memberRows = [...teamMembers.values()].map(({ person, terms, groups = [] }) => {
    const names = groups.map(id => teamOptions.find(v => v[0] === id)?.[1]).filter(Boolean);
    const assigned = roles.filter(
      v =>
        v.kind === 'appointment' &&
        v.persons?.some(p => p.id === person.id) &&
        (v.parentId === teamId || path(v.parentId).some(n => n.id === teamId))
    );
    return [
      ...(upper
        ? [
            '<label class="checkbox org-select-cell"><input type="checkbox" data-org-member-choice value="' +
              e(person.id) +
              '" aria-label="选择 ' +
              e(person.name) +
              '"' +
              (terms.length !== 1
                ? ' disabled title="此成员有多个归属，可进入对应团队分别调整"'
                : '') +
              '></label>',
          ]
        : []),
      '<span data-org-member-search-text="' +
        e([person.name, ...assigned.map(v => v.name)].join(' ').toLocaleLowerCase()) +
        '" data-org-team-ids="' +
        e(groups.join(' ')) +
        '">' +
        personIdentity(person, back) +
        '</span>',
      ...(upper ? [e(names.join('、'))] : []),
      assigned.map(v => recordLink(v, v.name)).join('、') || '<span class="muted">未设置</span>',
      actions(
        rowAction(
          'edit-member-team',
          '编辑归属',
          '编辑 ' + person.name + ' 的归属',
          'data-person="' + e(person.id) + '"'
        ),
        ...(positions.length
          ? [
              rowAction(
                'add-appointment',
                '设置任职',
                '为 ' + person.name + ' 设置任职',
                'data-person="' + e(person.id) + '"'
              ),
            ]
          : [])
      ),
    ];
  });
  const bulkActions = listActions({
    leading: upper
      ? '<span role="status" class="muted" data-org-selected hidden>已选 0 人</span>' +
        btn('clear-members', '清空', 'hidden', 'inline-action')
      : '',
    secondary: upper
      ? btn(
          'group-members',
          '批量分组',
          'data-org-has-targets="' +
            Boolean(targets.length) +
            '" title="' +
            (targets.length ? '先勾选下方成员后再分组' : '请先在左侧新增目标组织') +
            '" disabled'
        )
      : '',
    primary: btn('add-membership', '添加成员'),
  });
  const heading = upper ? '部门成员' : '成员';
  const filters =
    '<div class="org-member-filters">' +
    searchInput({
      placeholder: '搜索姓名或岗位',
      label: '搜索本部门成员',
      attributes: 'data-org-member-search',
    }) +
    (upper
      ? '<select data-org-team-filter aria-label="按团队筛选"><option value="">全部团队</option>' +
        teamOptions
          .map(
            ([id, name]) =>
              '<option value="' +
              e(id) +
              '">' +
              e(id === 'pending' ? name : companyTeamLabel(name, leaderNames[id])) +
              '</option>'
          )
          .join('') +
        '</select>'
      : '') +
    '</div>';
  return (
    section(
      upper ? '本级岗位' : '岗位',
      actions(
        btn('add-position', '添加岗位'),
        positions.length ? btn('add-appointment', '设置任职') : ''
      ),
      organizationTable('岗位', ['岗位', '在任人员', '操作'], posts, '还没有添加岗位。')
    ) +
    section(
      heading,
      bulkActions,
      filters +
        organizationTable(
          heading,
          [
            ...(upper
              ? [
                  {
                    html: '<label class="checkbox"><input type="checkbox" data-org-member-page aria-label="选择当前列表的成员"></label>',
                  },
                ]
              : []),
            '姓名',
            ...(upper ? ['所在团队'] : []),
            '岗位',
            '操作',
          ],
          memberRows,
          '还没有添加成员。'
        ) +
        '<p class="org-empty" data-org-members-empty hidden>没有找到匹配的成员。</p>'
    )
  );
}

function companyPeopleFields(label) {
  return (
    '<fieldset class="org-source-picker" data-org-people-picker><legend>' +
    e(label) +
    '</legend>' +
    searchInput({ placeholder: '搜索姓名或别名', label: '搜索人员', maxLength: 200 }) +
    '<div data-org-people-chosen></div><div class="org-source-options" data-org-people-results></div>' +
    '<div class="org-people-footer"><span role="status" data-org-people-status></span>' +
    '<button type="button" class="inline-action" data-org-people-more hidden>查看更多人员</button></div></fieldset>'
  );
}

function mountCompanyPeoplePicker(host, api, initial) {
  const query = host.querySelector('input[type="search"]'),
    chosen = host.querySelector('[data-org-people-chosen]');
  const results = host.querySelector('[data-org-people-results]'),
    status = host.querySelector('[data-org-people-status]');
  const more = host.querySelector('[data-org-people-more]'),
    selection = new Map(initial.map(p => [p.id, p])),
    visible = new Map();
  let next = null,
    request = 0,
    timer;
  function renderChosen() {
    chosen.innerHTML =
      '<span>已选 ' +
      selection.size +
      ' 人</span>' +
      [...selection.values()]
        .map(
          p =>
            '<input type="hidden" name="people" value="' +
            e(p.id) +
            '"><button type="button" class="inline-action" data-remove-person="' +
            e(p.id) +
            '" aria-label="移除 ' +
            e(p.name) +
            '">' +
            e(p.name) +
            ' ×</button>'
        )
        .join('');
  }
  function renderResults() {
    results.innerHTML = [...visible.values()]
      .map(
        p =>
          '<div class="org-picker-person">' +
          personAvatar(p) +
          '<label class="checkbox"><input type="checkbox" data-org-person="' +
          e(p.id) +
          '"' +
          (selection.has(p.id) ? ' checked' : '') +
          '> <span>' +
          e(p.name) +
          (p.aliases?.length ? ' <small>（' + e(p.aliases.join('、')) + '）</small>' : '') +
          '</span></label></div>'
      )
      .join('');
    mountPersonAvatars(results);
  }
  async function load(offset = 0) {
    if (!host.isConnected) return;
    const version = ++request,
      q = query.value.trim();
    more.disabled = true;
    status.textContent = '正在查找人员…';
    try {
      const page = await api('people?' + new URLSearchParams({ q, offset, limit: 30 }));
      if (!host.isConnected || version !== request) return;
      if (offset === 0) visible.clear();
      for (const person of page.items) visible.set(person.id, person);
      next = page.nextOffset;
      renderResults();
      status.textContent = page.total
        ? '找到 ' + page.total + ' 人，已显示 ' + visible.size + ' 人'
        : '没有找到匹配人员。';
    } catch {
      if (!host.isConnected || version !== request) return;
      next = offset;
      status.textContent = '暂时无法读取人员，请重试。';
    }
    more.hidden = next == null;
    more.textContent = next === 0 ? '重试' : '查看更多人员';
    more.disabled = false;
  }
  function search(event) {
    if (event.isComposing) return;
    clearTimeout(timer);
    request++;
    next = null;
    more.hidden = true;
    visible.clear();
    renderResults();
    timer = setTimeout(() => load(), 180);
  }
  query.addEventListener('input', search);
  query.addEventListener('compositionend', search);
  query.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    clearTimeout(timer);
    load();
  });
  results.addEventListener('change', event => {
    const person = visible.get(event.target.dataset.orgPerson);
    if (!person) return;
    if (event.target.checked) selection.set(person.id, person);
    else selection.delete(person.id);
    renderChosen();
  });
  chosen.addEventListener('click', event => {
    const target = event.target.closest('[data-remove-person]');
    if (!target) return;
    selection.delete(target.dataset.removePerson);
    host.closest('dialog').dispatchEvent(new Event('input'));
    renderChosen();
    renderResults();
    query.focus();
  });
  more.addEventListener('click', () => {
    if (next != null) load(next);
  });
  renderChosen();
  load();
}

const roleNotes = v =>
  (v.markdown || '')
    .replace(/^[ \t]*\[原表[^\]\n]*\]\(#(?:module|view)=[^\n)]*\)[ \t]*$/gm, '')
    .trim();
const rosterSourceLinks = /\[(原表[^\]\n]*)\]\((#(?:module|view)=[^)\n]*)\)/g;
const pageSize = 24;

function projectContent({
  entries,
  activeNode,
  directory,
  nodeLabel,
  recordLink,
  listRoute,
  back,
  renderMarkdown,
  page,
  classic,
}) {
  const count = entries.length,
    pages = Math.max(1, Math.ceil(count / pageSize));
  page = Math.min(page, pages);
  const groups = Map.groupBy(
    classic ? entries.slice((page - 1) * pageSize, page * pageSize) : entries,
    v => v.parentId
  );
  const sections = classic
    ? [...groups]
    : [...directory.byId.values()].map(node => [node.id, groups.get(node.id) || []]);
  const html = sections
    .map(([id, rows]) => {
      const group = directory.path(id),
        showHeading = !classic || id !== activeNode?.id;
      const topics = [
        ...Map.groupBy(rows, v => ((v.scope || '').includes('；') ? '' : v.scope || '')),
      ];
      topics.sort(([a], [b]) => Number(Boolean(a)) - Number(Boolean(b)));
      return (
        '<section class="org-brief-group"' +
        (!classic ? ' data-org-chapter="' + e(id) + '" tabindex="-1"' : '') +
        '>' +
        (showHeading
          ? '<h4>' +
            (classic
              ? link(group.map(nodeLabel).join(' / '), {
                  ...listRoute,
                  node: id,
                  q: null,
                  page: null,
                })
              : e(group.map(nodeLabel).join(' / '))) +
            '</h4>'
          : '') +
        (!classic && group.at(-1)?.markdown ? renderMarkdown(group.at(-1)) : '') +
        topics
          .map(
            ([scope, items]) =>
              (scope
                ? '<h' +
                  (showHeading ? '5' : '4') +
                  ' title="' +
                  e(scope) +
                  '">' +
                  e(projectLabel(scope)) +
                  '</h' +
                  (showHeading ? '5' : '4') +
                  '>'
                : '') +
              items
                .map(v => {
                  const people = personLinks(v, back),
                    notes = roleNotes(v);
                  const repeatsPerson = v.persons?.some(p => notes.startsWith(p.name + ' '));
                  const description =
                    notes && (!classic || (!repeatsPerson && plainMarkdown(notes) !== scope))
                      ? renderMarkdown(v, notes)
                      : '';
                  const sharedScope =
                    !scope && v.scope ? v.scope.split('；').map(projectLabel).join('、') : '';
                  return (
                    '<div class="org-brief-row"><div><div class="org-brief-line"><span class="org-role-name">' +
                    e(v.name) +
                    '</span>' +
                    (people
                      ? '<span>' + people + '</span>'
                      : '<span class="muted">' +
                        (v.unresolved?.length ? '人员待核对' : '未设置人员') +
                        '</span>') +
                    '</div>' +
                    (description ||
                      (sharedScope ? '<p class="org-note">' + e(sharedScope) + '</p>' : '')) +
                    '</div>' +
                    recordLink(
                      v,
                      '职位详情',
                      'class="inline-action org-role-link" aria-label="' +
                        e('查看' + (scope ? scope + '的' : '') + v.name + '详情') +
                        '"'
                    ) +
                    '</div>'
                  );
                })
                .join('')
          )
          .join('') +
        '</section>'
      );
    })
    .join('');
  const pager =
    classic && pages > 1
      ? '<footer class="materials-pagination"><span>共 ' +
        count +
        ' 项 · 第 ' +
        page +
        ' / ' +
        pages +
        ' 页</span><div>' +
        (page > 1 ? link('上一页', { ...listRoute, page: page - 1 }) : '') +
        (page < pages ? link('下一页', { ...listRoute, page: page + 1 }) : '') +
        '</div></footer>'
      : '';
  return (
    '<section class="org-section"><div class="org-section-head"><h3>分工说明</h3>' +
    (activeNode ? btn('edit', '编辑板块说明', itemAttr(activeNode.id), 'inline-action') : '') +
    '</div>' +
    (html || '<p class="org-empty">没有符合条件的分工。</p>') +
    pager +
    '</section>'
  );
}

function projectReading({
  entries,
  activeNode,
  roots,
  children,
  nodeLabel,
  nodeLink,
  recordLink,
  notesFor,
  renderMarkdown,
  back,
}) {
  const groups = Map.groupBy(entries, v => v.parentId);
  function readNode(node, depth, showTitle = true) {
    const { body } = notesFor(node),
      heading = 'h' + Math.min(6, depth);
    const byScope = Map.groupBy(groups.get(node.id) || [], v => v.scope || '');
    const scopeHeading = 'h' + Math.min(6, depth + Number(showTitle));
    const duties = [...byScope]
      .map(
        ([scope, rows]) =>
          (scope
            ? '<' +
              scopeHeading +
              ' class="org-scope-heading">' +
              e(projectLabel(scope)) +
              '</' +
              scopeHeading +
              '>'
            : '') +
          rows
            .map(v => {
              const { body } = notesFor(v),
                people = personLinks(v, back, false);
              return (
                '<div class="org-reading-duty"><p class="org-brief-line">' +
                recordLink(
                  v,
                  v.name,
                  'class="org-role-name" aria-label="' + e('查看' + v.name + '详情') + '"'
                ) +
                (people
                  ? '<span>' + people + '</span>'
                  : '<span class="muted">' +
                    (v.unresolved?.length ? '人员待确认' : '尚未指定人员') +
                    '</span>') +
                '</p>' +
                (body ? renderMarkdown(v, body) : '') +
                '</div>'
              );
            })
            .join('')
      )
      .join('');
    const descendants = (children.get(node.id) || [])
      .map(child => readNode(child, depth + Number(showTitle)))
      .join('');
    return (
      '<section class="org-project-section" data-org-chapter="' +
      e(node.id) +
      '">' +
      (showTitle
        ? '<' + heading + '>' + nodeLink(nodeLabel(node), node.id) + '</' + heading + '>'
        : '') +
      (body ? renderMarkdown(node, body) : '') +
      duties +
      descendants +
      (!body && !duties && !descendants ? '<p class="org-empty">暂无分工。</p>' : '') +
      '</section>'
    );
  }
  const body = activeNode
    ? readNode(activeNode, 3, false)
    : roots.map(root => readNode(root, 3)).join('');
  return (
    '<div class="org-project-reading">' +
    (body || '<p class="org-empty">添加板块后即可填写分工。</p>') +
    '</div>'
  );
}

export async function organizationWorkspace({
  app,
  api,
  route,
  live,
  reload,
  integrated,
  classic = false,
  projectDocumentView = createProjectDocument,
  companyTeamComparison,
}) {
  let editor = null,
    timer,
    dialog,
    closed = false,
    dirty = false;
  const requestedType = route.type || (classic ? 'project' : 'company');
  const reviewList = { type: 'pending' };
  const params = new URLSearchParams();
  for (const key of [
    'bookId',
    'id',
    'version',
    'bookVersion',
    'teamId',
    'teamVersion',
    'reviewJob',
  ])
    if (route[key]) params.set(key, route[key]);
  const requestedDay = /^\d{4}-\d{2}-\d{2}$/.test(route.on || '') ? route.on : '';
  if (requestedDay && requestedType !== 'project') params.set('leadersOn', requestedDay);
  if (!classic) params.set('pending', requestedType === 'pending' ? 'details' : 'count');
  if (!classic && requestedType === 'company' && !route.bookId) {
    params.set('type', 'company');
    params.set('includeDefault', '1');
  }
  const fetchOrgDirectory = async () => {
    let result = await api('org/directory?' + params);
    let orgs = result.organizations;
    if (
      !classic &&
      requestedType === 'company' &&
      !result.book &&
      result.books?.some(v => v.type === 'company')
    ) {
      const first = (orgs || [])[0] || result.books.find(v => v.type === 'company');
      const fallbackParams = new URLSearchParams(params);
      fallbackParams.set('bookId', first.bookId || first.id);
      result = await api('org/directory?' + fallbackParams);
      if (Array.isArray(result.organizations)) orgs = result.organizations;
    } else if (!classic && result.book?.type === 'company' && !Array.isArray(orgs)) {
      const organizationParams = new URLSearchParams({
        pending: 'organizations',
        ...(requestedDay ? { leadersOn: requestedDay } : {}),
      });
      orgs = (await api('org/directory?' + organizationParams)).organizations || [];
    }
    return { ...result, organizations: orgs || [] };
  };
  const cacheKey = `people:org:${classic ? 'classic' : 'modern'}:${requestedType}:${params.toString()}`;
  const swr = await readSwrCache(cacheKey, { maxAgeMs: 120000 }).catch(() => null);
  let data;
  let usedCache = false;
  if (swr?.data) {
    data = swr.data;
    usedCache = true;
  } else {
    data = await fetchOrgDirectory();
    if (!live()) return;
    void writeSwrCache(cacheKey, { data });
  }
  if (!live()) return;
  let organizations = [...(data.organizations || [])];
  const b = data.book,
    items = data.items || [],
    nodes = items.filter(v => v.kind === 'node'),
    roles = items.filter(v => v.kind !== 'node');
  const type = b?.type || (Object.hasOwn(title, requestedType) ? requestedType : 'company'),
    company = type === 'company',
    books = data.books.filter(x => x.type === type);
  const picked = data.item,
    isReview = route.tab === 'review',
    q = classic ? (route.q || '').trim().slice(0, 200) : '',
    query = q.toLocaleLowerCase();
  const date = company ? requestedDay : '';
  const day = date || dates.format(new Date());
  const base = { type, bookId: b?.id, on: date };
  const directory = indexDirectory(nodes),
    { byId, children, path } = directory,
    roots = children.get(null) || [];
  const labels = new Map();
  for (const siblings of children.values()) {
    const byLabel = Map.groupBy(siblings, v => (company ? v.name : projectLabel(v.name)));
    for (const [label, group] of byLabel)
      for (const v of group) labels.set(v.id, group.length > 1 ? v.name : label);
  }
  const nodeLabel = v => labels.get(v.id);
  const direct = byId.get(route.node);
  const nodeMatch = n => matches(query, n.name, n.scope);
  const roleMatch = v =>
    matches(query, v.name, v.scope, ...(v.persons || []).map(p => p.name)) ||
    matches(query, plainMarkdown(roleNotes(v)));
  const companyRoles = company ? roles.filter(v => inPeriod(v, day)) : [];
  const leaderNames = data.teamLeaders || {};
  const teamChoiceLabel = (id, name) =>
    company && data.teamLeaders ? companyTeamLabel(name, leaderNames[id]) : name;
  const teamOptions = values =>
    company ? values.map(v => [v.id, teamChoiceLabel(v.id, v.name)]) : opts(values);
  const matchedUnits =
    query && company
      ? new Set([
          ...nodes.filter(nodeMatch).map(v => v.id),
          ...companyRoles.filter(roleMatch).map(v => v.parentId),
        ])
      : null;
  const all = !company && (route.node === 'all' || Boolean(q && !direct) || (!classic && !direct));
  const firstRoot = roots[0];
  const preferred = company
    ? matchedUnits
      ? nodes.find(n => matchedUnits.has(n.id))
      : firstRoot
    : children.get(firstRoot?.id)?.[0] || firstRoot;
  const activeNode = picked
    ? byId.get(picked.kind === 'node' ? picked.id : picked.parentId)
    : all
      ? null
      : direct || preferred;
  const subteams = children.get(activeNode?.id) || [];
  const companyTab =
    company && !classic && !companyTeamComparison && activeNode && subteams.length
      ? departmentView(b.id, activeNode.id, route.tab)
      : null;
  const teamEntries =
    company && activeNode ? companyRoles.filter(v => v.parentId === activeNode.id) : [];
  const targets =
    company && activeNode
      ? nodes.filter(
          v => v.id !== activeNode.id && (classic || path(v.id).some(n => n.id === activeNode.id))
        )
      : [];
  const membersScope = new Set([activeNode?.id, ...(classic ? [] : targets.map(v => v.id))]);
  const teamMembers = new Map();
  for (const term of companyRoles.filter(
    v => v.kind === 'membership' && membersScope.has(v.parentId)
  )) {
    for (const person of term.persons || []) {
      if (!teamMembers.has(person.id)) teamMembers.set(person.id, { person, terms: [] });
      teamMembers.get(person.id).terms.push(term);
    }
  }
  const groupedPeople = new Map();
  if (!classic && targets.length) {
    const branchByTeam = new Map(
      targets.map(team => {
        const ancestry = path(team.id);
        return [team.id, ancestry[ancestry.findIndex(node => node.id === activeNode.id) + 1].id];
      })
    );
    for (const member of teamMembers.values()) {
      const assigned = member.terms.filter(
        term => term.parentId !== activeNode.id || term.pendingTeam === false
      );
      if (assigned.length) member.terms = assigned;
      member.groups = [
        ...new Set(
          member.terms.map(term =>
            term.parentId === activeNode.id
              ? term.pendingTeam === false
                ? activeNode.id
                : 'pending'
              : branchByTeam.get(term.parentId)
          )
        ),
      ];
      for (const group of member.groups) {
        if (!groupedPeople.has(group)) groupedPeople.set(group, []);
        groupedPeople.get(group).push(member.person);
      }
    }
  }
  if (!memberSelections.has(app)) memberSelections.set(app, new Map());
  const selectionKey = JSON.stringify([b?.id, activeNode?.id, day]),
    savedSelections = memberSelections.get(app);
  const selected = savedSelections.get(selectionKey) || new Set();
  for (const id of selected) if (teamMembers.get(id)?.terms.length !== 1) selected.delete(id);
  const selectedPath = path(activeNode?.id);
  const treeVisible =
    matchedUnits &&
    new Set(
      [...matchedUnits, ...(activeNode ? [activeNode.id] : [])].flatMap(id =>
        path(id).map(v => v.id)
      )
    );
  const page = Math.max(1, Number.parseInt(route.page, 10) || 1);
  const listRoute = {
    ...base,
    node: route.node || activeNode?.id,
    q,
    page: classic && page > 1 ? page : null,
    ...(companyTab ? { tab: companyTab } : {}),
  };
  const detailRoute = {
    ...listRoute,
    id: picked?.id,
    version: route.version,
    bookVersion: route.bookVersion,
    teamId: route.teamId,
    teamVersion: route.teamVersion,
  };
  const back = href(picked ? detailRoute : listRoute).slice(1);
  const recordLink = (v, label, attrs = '') => link(label, { ...listRoute, id: v.id }, attrs);
  const projectNotes = new Map();
  const notesFor = v => {
    if (!projectNotes.has(v.id)) projectNotes.set(v.id, projectMarkdown(v.markdown));
    return projectNotes.get(v.id);
  };
  const documentMode = Boolean(projectDocumentView && b && !company && !classic && !isReview);
  const propertyTab =
    documentMode && ['properties', 'sources'].includes(route.tab) ? 'properties' : null;
  const nodeRoute = id => ({ ...base, node: id, ...(propertyTab ? { tab: propertyTab } : {}) });
  const nodeLink = (label, id) => link(label, nodeRoute(id));
  const renderMarkdown = (v, markdown = v.markdown, suffix = '', returnTo = back) =>
    '<div class="reading-document org-reading">' +
    renderReadingMarkdown(
      markdown.replace(
        rosterSourceLinks,
        (_match, label, hash) => '[' + label + '](' + sourceTarget(hash, returnTo) + ')'
      ),
      {
        prefix: 'org-' + v.id + suffix,
        resolvePerson: id => ({ href: personHref(id, back) }),
        resolveKnowledge: id =>
          b?.ontologyId
            ? {
                href:
                  '#' +
                  new URLSearchParams({
                    module: 'ontology',
                    ontology: b.ontologyId,
                    view: 'library',
                    subview: 'list',
                    kind: 'claim',
                    id,
                  }),
              }
            : null,
      }
    ) +
    '</div>';
  const feedback = '<p data-org-error class="form-error" role="alert" tabindex="-1" hidden></p>';
  if (!openDirectories.has(app)) openDirectories.set(app, new Map());
  const bookDirectories = openDirectories.get(app);
  if (!bookDirectories.has(b?.id)) bookDirectories.set(b?.id, new Set());
  const expanded = bookDirectories.get(b?.id);
  if (!classic && !company && expanded.size === 0) for (const root of roots) expanded.add(root.id);
  for (const entry of selectedPath) expanded.add(entry.id);
  if (query && treeVisible) for (const id of treeVisible) expanded.add(id);
  const tree = parent => {
    const currentChildren = (children.get(parent) || []).filter(
      n => !treeVisible || treeVisible.has(n.id)
    );
    if (!currentChildren.length) return '';
    return (
      '<ul class="org-directory-tree"' +
      (parent
        ? ' id="org-children-' + e(parent) + '"' + (expanded.has(parent) ? '' : ' hidden')
        : '') +
      '>' +
      currentChildren
        .map(n => {
          const nested = tree(n.id),
            current = n.id === activeNode?.id,
            foldable = Boolean(nested);
          const toggle = foldable
            ? btn(
                'toggle-directory',
                icon('down'),
                itemAttr(n.id) +
                  ' aria-expanded="' +
                  expanded.has(n.id) +
                  '" aria-controls="org-children-' +
                  e(n.id) +
                  '" aria-label="展开或收起' +
                  e(n.name) +
                  '"',
                'list-icon-button org-fold'
              )
            : '<span class="org-fold-spacer" aria-hidden="true"></span>';
          return (
            '<li><div class="org-nav-row' +
            (current ? ' is-current' : '') +
            '">' +
            toggle +
            link(
              nodeLabel(n),
              { ...nodeRoute(n.id), q: company ? q : null },
              'class="org-directory-link" title="' +
                e(n.name) +
                '"' +
                (current ? ' aria-current="page"' : '') +
                (foldable && (classic || company) ? ' data-org-directory="' + e(n.id) + '"' : '')
            ) +
            (documentMode ? '' : editButton(n.id, n.name)) +
            '</div>' +
            nested +
            '</li>'
          );
        })
        .join('') +
      '</ul>'
    );
  };
  const tabType = !classic && route.returnReview ? 'pending' : type;
  const sections =
    '<nav class="view-segments" aria-label="组织与分工">' +
    (classic ? ['project', 'company'] : ['company', 'project', 'pending'])
      .map(k =>
        link(
          title[k] + (k === 'pending' && data.pendingCount ? '（' + data.pendingCount + '）' : ''),
          { type: k },
          'class="view-segment ' +
            (tabType === k ? 'active' : '') +
            '"' +
            (tabType === k ? ' aria-current="page"' : '')
        )
      )
      .join('') +
    '</nav>';
  const header =
    '<header class="workspace-heading"><div class="page-head"><h1>组织与分工</h1></div><div class="workspace-viewbar">' +
    sections +
    '</div></header>';
  const newBook = btn(
    'create',
    company ? (classic ? '新建组织名册' : '新建组织') : '新建项目分工',
    '',
    'primary'
  );
  const current = items.find(v => v.id === picked?.id),
    history = picked && Number(route.version) > 0;
  function sourcesButton(v) {
    if (!v || !(v.evidence?.length || notesFor(v).appendix)) return '';
    const target = picked ? detailRoute : { ...base, node: v.id };
    return link('查看来源', { ...target, tab: 'sources' }, 'class="inline-action"');
  }
  function sourceLinks(v, returnTo, inlineNotes = '') {
    const cellKey = ({ sourceId, snapshotId, blockId, cell }) =>
      JSON.stringify([sourceId, snapshotId, blockId, cell || '']);
    const locationKey = hash => {
      const p = new URLSearchParams(hash.slice(1));
      return cellKey({
        sourceId: p.get('id'),
        snapshotId: p.get('snapshotId'),
        blockId: p.get('blockId'),
        cell: p.get('cell'),
      });
    };
    const covered = new Set((v.evidence || []).map(cellKey));
    for (const match of inlineNotes.matchAll(rosterSourceLinks)) covered.add(locationKey(match[2]));
    let html = rawLinks(v.evidence, returnTo);
    for (const [, label, hash] of (v.markdown || '').matchAll(rosterSourceLinks)) {
      const key = locationKey(hash);
      if (covered.has(key)) continue;
      covered.add(key);
      html += '<li><a href="' + e(sourceTarget(hash, returnTo)) + '">' + e(label) + '</a></li>';
    }
    return html;
  }
  function projectSources(v) {
    const reading = picked ? detailRoute : listRoute;
    const returnTo = href({ ...reading, tab: 'sources' }).slice(1);
    const links = sourceLinks(v, returnTo);
    const remarks = projectMarkdown(v.markdown)
      .appendix.split('\n')
      .filter(line => !sourceLine.test(line.trim()))
      .join('\n')
      .trim();
    return (
      '<div class="detail-heading"><h2>来源</h2>' +
      link('返回分工', reading, 'class="inline-action"') +
      '</div>' +
      '<p class="org-note">' +
      e(v.name) +
      (history ? ' · 第 ' + e(v.version) + ' 版' : '') +
      '</p>' +
      (links ? '<section class="org-section"><h3>原文</h3><ul>' + links + '</ul></section>' : '') +
      (remarks
        ? '<section class="org-section"><h3>历史备注</h3>' +
          renderMarkdown(v, remarks, '-sources', returnTo) +
          '</section>'
        : '') +
      (!links && !remarks ? '<p class="org-empty">这条分工暂无来源记录。</p>' : '')
    );
  }
  function rolePage(v) {
    const projectPart = !company && !classic ? notesFor(v) : null;
    const notes = projectPart?.body ?? roleNotes(v),
      people = company && (v.persons || []).length ? rosterPeople(v, back) : personLinks(v, back),
      membership = v.kind === 'membership';
    const older =
      v.version > 1 ? link('上一版', { ...listRoute, id: v.id, version: v.version - 1 }) : '';
    const currentVersion =
      history && current
        ? link(
            v.kind === 'node' ? '查看当前组织' : '查看当前记录',
            v.kind === 'node' ? { ...listRoute, node: v.id } : { ...listRoute, id: v.id }
          )
        : '';
    const storedSources = projectPart ? '' : sourceLinks(v, back);
    const snapshotSource = storedSources
      ? '<ul>' + storedSources + '</ul>'
      : '<p class="muted">这版未登记原文依据。</p>';
    const versionLinks =
      older || currentVersion
        ? '<div class="org-history-links">' + older + currentVersion + '</div>'
        : '';
    return (
      (company || classic
        ? '<div class="org-record-back">' +
          link(company ? '返回团队' : '返回分工说明', listRoute) +
          '</div>'
        : '') +
      '<div class="detail-heading"><h2>' +
      e(membership ? '成员归属' : v.name) +
      '</h2>' +
      actions(
        projectPart ? sourcesButton(v) : '',
        !history ? btn('edit', '编辑' + kindTitle[v.kind], itemAttr(v.id)) : '',
        !history && v.kind === 'position'
          ? btn('add-appointment', '登记任职', 'data-position="' + e(v.id) + '"')
          : ''
      ) +
      '</div>' +
      '<dl class="org-record-facts">' +
      (v.scope ? '<dt>工作范围</dt><dd>' + e(v.scope) + '</dd>' : '') +
      (people
        ? '<dt>' +
          (membership ? '成员' : v.kind === 'appointment' ? '任职人员' : '承担人') +
          '</dt><dd>' +
          people +
          '</dd>'
        : '') +
      (v.from || v.to || v.confirmedOn ? '<dt>有效期间</dt><dd>' + e(period(v)) + '</dd>' : '') +
      (v.designation && designationTitles[v.designation]
        ? '<dt>' +
          (membership ? '归属类型' : '任职方式') +
          '</dt><dd>' +
          e(designationTitles[v.designation]) +
          '</dd>'
        : '') +
      (v.decisionReason && !projectPart
        ? '<dt>核对依据</dt><dd>' + e(v.decisionReason) + '</dd>'
        : '') +
      (v.endReason ? '<dt>结束依据</dt><dd>' + e(v.endReason) + '</dd>' : '') +
      '</dl>' +
      (history
        ? '<p class="org-note">' +
          e(
            (data.citedTeam
              ? '引用时所属目录为「' + data.citedTeam.name + '」。'
              : '正在查看历史版本。') + (!current ? ' 当前记录已归档。' : '')
          ) +
          '</p>'
        : '') +
      (notes
        ? '<section class="org-section"><h3>' +
          (company ? '说明' : '职位说明') +
          '</h3>' +
          renderMarkdown(v, notes) +
          '</section>'
        : '') +
      (projectPart
        ? versionLinks || v.decisionReason
          ? details(
              '历史版本 · 第 ' + v.version + ' 版',
              (v.decisionReason ? '<p>' + e(v.decisionReason) + '</p>' : '') + versionLinks
            )
          : ''
        : '<details class="section"' +
          (history ? ' open' : '') +
          '><summary>依据与版本 · 第 ' +
          e(v.version) +
          ' 版</summary>' +
          snapshotSource +
          versionLinks +
          '</details>') +
      (!company && integrated && b.ontologyId
        ? '<details class="section" data-org-knowledge><summary>关联业务知识</summary><div data-org-knowledge-result aria-live="polite"></div></details>'
        : '')
    );
  }
  const sourceButton = b?.sourceId ? btn('run', company ? '从资料核对组织' : '从资料生成分工') : '';
  const pending = (data.jobs || []).flatMap(j =>
    (j.items || []).filter(i => i.status === 'pending').map(i => ({ j, i }))
  );
  const jobRows = pending
    .map(
      ({ j, i }) =>
        '<article class="org-duty"><h3>' +
        e([i.section, i.unit, i.scope, i.role].filter(Boolean).join(' / ')) +
        '</h3><p>' +
        e(
          [...(i.persons || []).map(p => p.name), ...i.unresolved.map(s => s + '（待核）')].join(
            '、'
          ) || '人员待核'
        ) +
        '</p><p>' +
        e(i.verdict.reason) +
        '</p>' +
        details(
          '查看原格',
          '<ul>' + rawLinks(i.evidence, href({ ...base, tab: 'review' }).slice(1)) + '</ul>'
        ) +
        actions(
          btn('decide', '核对并采纳', 'data-key="' + i.key + '" data-job="' + j.id + '"'),
          btn('keep', '保留原值', 'data-key="' + i.key + '" data-job="' + j.id + '"')
        ) +
        '</article>'
    )
    .join('');
  const leads = data.leads || [];
  const leadRows = leads
    .map(
      i =>
        '<article class="org-duty"><h3>业务资料提交的分工线索</h3><p>' +
        e(i.note) +
        '</p>' +
        details('查看原句', '<ul>' + rawLinks(i.evidence) + '</ul>') +
        actions(
          btn('lead-accept', '核实并登记', 'data-id="' + e(i.id) + '"'),
          btn('lead-keep', '保留原值', 'data-id="' + e(i.id) + '"')
        ) +
        '</article>'
    )
    .join('');
  const recent = (data.jobs || [])
    .map(
      j =>
        '<p>' +
        orgRunStatusBadge(j.status) +
        ' · ' +
        j.total +
        ' 项' +
        (j.error ? '　' + e(j.error) : '') +
        (j.notes ? '　' + e(j.notes) : '') +
        '</p>'
    )
    .join('');
  const review = () =>
    '<div class="detail-heading"><h2>' +
    (company ? '组织核对' : '分工核对') +
    '</h2>' +
    (!company && pending.length
      ? btn('accept-reviewed', '采纳本版已核对的分工', 'data-job="' + pending[0].j.id + '"')
      : '') +
    '</div>' +
    jobRows +
    leadRows +
    (pending.length || leads.length ? '' : '<p>当前没有待核对的记录。</p>') +
    details('执行记录', recent || '<p>尚未运行。</p>');
  function companyPage() {
    if (!activeNode)
      return (
        '<h2>组织架构</h2><p class="org-empty">' +
        (q ? '没有匹配的组织或成员。' : '请先新增一个组织。') +
        '</p>'
      );
    if (!classic) {
      const personnel = () =>
        companyPersonnel({
          subteams,
          activeNode,
          entries: teamEntries,
          roles: companyRoles,
          teamMembers,
          targets,
          path,
          recordLink,
          back,
          leaderNames,
        });
      if (!subteams.length) return personnel();
      if (companyTeamComparison)
        return (
          companyTeamComparison({
            subteams,
            groupedPeople,
            leaderNames,
            base,
            back,
            link,
            personLink,
            organizationTable,
          }) + personnel()
        );
      const viewRoute = { ...base, node: activeNode.id };
      const tabs =
        '<nav class="overview-views" aria-label="团队视图">' +
        [
          ['overview', '团队概览'],
          ['members', '成员与岗位'],
        ]
          .map(([tab, label]) =>
            link(label, { ...viewRoute, tab }, tab === companyTab ? 'aria-current="page"' : '')
          )
          .join('') +
        '</nav>';
      if (companyTab === 'members') return tabs + personnel();
      const people = new Map(
        companyRoles.flatMap(entry => (entry.persons || []).map(person => [person.id, person]))
      );
      return (
        tabs +
        '<div class="team-overview-panel">' +
        teamOverviewBody({
          node: activeNode,
          children: subteams,
          groups: groupedPeople,
          count: teamMembers.size,
          back,
          leadersOf: id => (leaderNames[id] || []).map(p => people.get(p.id) || p),
          openMembers: membersOf => href({ ...viewRoute, tab: 'members', membersOf }),
          openTeam: node => href({ ...base, node }),
        }) +
        '</div>'
      );
    }
    const positions = teamEntries.filter(v => v.kind === 'position');
    const visibleMembers = [...teamMembers.values()].filter(
      ({ person }) => !q || nodeMatch(activeNode) || matches(query, person.name)
    );
    return (
      (subteams.length
        ? '<section class="org-section"><h3>下级组织</h3><ul class="org-subteams">' +
          subteams.map(v => '<li>' + link(v.name, { ...base, node: v.id }) + '</li>').join('') +
          '</ul></section>'
        : '') +
      companyContent({
        entries: teamEntries,
        positions,
        visibleMembers,
        selected,
        hasTargets: targets.length > 0,
        recordLink,
        back,
      })
    );
  }
  function projectPage() {
    if (!classic)
      return projectReading({
        entries: roles,
        activeNode,
        roots,
        children,
        nodeLabel,
        nodeLink,
        recordLink,
        notesFor,
        renderMarkdown,
        back,
      });
    const entries = roles.filter(
      v =>
        (!activeNode ||
          v.parentId === activeNode.id ||
          byId.get(v.parentId)?.parentId === activeNode.id) &&
        (!q || roleMatch(v) || path(v.parentId).some(nodeMatch))
    );
    return projectContent({
      entries,
      activeNode,
      directory,
      nodeLabel,
      recordLink,
      listRoute,
      back,
      renderMarkdown,
      page,
      classic,
    });
  }
  function projectTrail() {
    const nodes = picked ? path(picked.parentId) : selectedPath;
    const context = [
      { name: b.name, node: 'all' },
      ...nodes.map(n => ({ name: nodeLabel(n), node: n.id })),
    ];
    if (picked) context.push({ name: picked.name, record: detailRoute });
    if (route.tab === 'sources') context.push({ name: '来源' });
    if (isReview) context.push({ name: '分工核对' });
    const crumbs = [
      link(
        route.returnReview ? '返回待核对' : '项目分工',
        route.returnReview ? reviewList : { type: 'project' }
      ),
      ...context.map(({ name, node, record }, index) =>
        index === context.length - 1
          ? '<span aria-current="page">' + e(name) + '</span>'
          : record
            ? link(name, record)
            : nodeLink(name, node)
      ),
    ];
    return (
      '<nav class="org-location org-project-location" aria-label="当前位置">' +
      crumbs.join('<span aria-hidden="true">/</span>') +
      '</nav>'
    );
  }
  const headerPath = selectedPath.slice(0, -1);
  const sourceControl = btn('configure', '名单来源');
  const teamHeading = () =>
    '<div class="org-team-heading">' +
    ((classic || company) && headerPath.length
      ? '<nav class="org-location" aria-label="当前组织层级">' +
        headerPath
          .map(v => link(nodeLabel(v), { ...base, node: v.id }))
          .join('<span aria-hidden="true">/</span>') +
        '</nav>'
      : '') +
    '<div class="detail-heading"><h2>' +
    e(activeNode ? nodeLabel(activeNode) : company ? '组织架构' : classic ? '全部分工' : b.name) +
    '</h2>' +
    (!company
      ? classic
        ? nodes.length
          ? btn('add-role', '新增分工')
          : ''
        : actions(
            ...(!activeNode
              ? [
                  sourceControl,
                  btn(
                    'rename-book',
                    icon('edit'),
                    'aria-label="重命名项目分工" title="重命名项目分工"',
                    'list-icon-button'
                  ),
                ]
              : [sourcesButton(activeNode)]),
            ...(nodes.length
              ? [btn('add-role', '新增分工'), btn('edit-project', '编辑分工', '', 'primary')]
              : [])
          )
      : activeNode
        ? actions(
            activeNode.version > 1
              ? link(
                  '变更记录',
                  { ...listRoute, id: activeNode.id, version: activeNode.version - 1 },
                  'class="inline-action"'
                )
              : '',
            editButton(activeNode.id, activeNode.name)
          )
        : '') +
    '</div>' +
    ((classic || company) && activeNode?.scope
      ? '<p class="org-note">' + e(activeNode.scope) + '</p>'
      : '') +
    ((classic || company) && activeNode?.markdown
      ? company
        ? (!classic && !companyTeamComparison
            ? '<h3 class="overview-note-heading">组织说明</h3>'
            : '') + renderMarkdown(activeNode)
        : '<details class="org-team-note"><summary>板块说明</summary>' +
          renderMarkdown(activeNode) +
          '</details>'
      : '') +
    '</div>';
  const sourceView = !classic && !company && route.tab === 'sources' && (picked || activeNode);
  const projectDocument = documentMode
    ? projectDocumentView({
        app,
        api,
        live,
        integrated,
        book: b,
        nodes,
        roles,
        roots,
        children,
        path,
        activeNode,
        picked,
        history,
        current,
        citedTeam: data.citedTeam,
        base,
        detailRoute,
        notesFor,
        nodeLabel,
        link,
        href,
        renderMarkdown,
        sourceLinks,
        propertyTab,
        reload,
        onStructure: node => editProjectStructure(node),
      })
    : null;
  const detail = b
    ? projectDocument
      ? projectDocument.detail()
      : sourceView
        ? projectSources(sourceView)
        : picked
          ? rolePage(picked)
          : isReview
            ? review()
            : teamHeading() + (company ? companyPage() : projectPage())
    : '';
  const filterLabel = company ? '查找组织或成员' : '查找项目分工';
  const search =
    classic && b
      ? '<form data-org-filter class="workspace-filter list-filter-row org-filter"><div class="filter-controls">' +
        searchInput({
          name: 'q',
          value: q,
          placeholder: company ? '组织或成员姓名' : '板块、角色或人员',
          label: filterLabel,
          maxLength: 200,
        }) +
        (company
          ? '<label class="org-date"><span>查看日期</span><input type="date" name="on" value="' +
            e(day) +
            '" max="9999-12-31"></label>'
          : '') +
        '<button type="submit" class="query-action">查找</button>' +
        (q || date
          ? link('重置', { ...base, on: null, node: activeNode?.id }, 'class="inline-action"')
          : '') +
        '</div>' +
        listActions({
          secondary:
            btn('configure', '名册设置') +
            sourceButton +
            link(
              '核对建议' +
                (pending.length + leads.length
                  ? '（' + (pending.length + leads.length) + '）'
                  : ''),
              { ...base, node: activeNode?.id, tab: 'review' },
              'class="secondary-link"' + (isReview ? ' aria-current="page"' : '')
            ),
        }) +
        '</form>'
      : '';
  const agentButton = integrated ? btn('assist', '人员分工 Agent') : '';
  const more =
    b && !classic
      ? actionMenu({
          id: 'org-more-menu',
          label: '更多操作',
          items: [
            '<button type="button" role="menuitem" class="inline-action" data-org="configure">导入专用名单</button>',
            ...(b.sourceId
              ? [
                  '<button type="button" role="menuitem" class="inline-action" data-org="run">核对原表更新</button>',
                ]
              : []),
            ...(company
              ? []
              : [
                  '<button type="button" role="menuitem" class="inline-action" data-org="rename-book">重命名</button>',
                ]),
          ].join(''),
        })
      : '';
  const currentOrg = selectedPath[0]?.id;
  if (!classic && company)
    for (const book of books)
      if (!organizations.some(org => org.bookId === book.id))
        organizations.push({ bookId: book.id, id: '', name: book.name });
  const organizationSwitch = company
    ? '<div class="org-switch-actions">' +
      '<label class="org-switch"><span>切换组织</span><select data-org-switch aria-label="切换组织">' +
      organizations
        .map(
          v =>
            '<option value="' +
            e(href({ type, bookId: v.bookId, node: v.id })) +
            '"' +
            (b?.id === v.bookId && (v.id === currentOrg || !v.id) ? ' selected' : '') +
            '>' +
            e(companyTeamLabel(v.name, v.leaders)) +
            '</option>'
        )
        .join('') +
      '</select></label>' +
      btn('create', '新建组织') +
      '</div>'
    : '';
  const bookHeading = classic
    ? link('返回' + title[type], { type }, 'class="catalog-back"') +
      '<span aria-hidden="true">/</span><strong>' +
      e(b?.name) +
      '</strong>'
    : (route.returnReview
        ? link('返回待核对', reviewList, 'class="catalog-back"')
        : company
          ? organizationSwitch
          : link('返回项目分工', { type }, 'class="catalog-back"')) +
      listActions({ secondary: more + (company ? agentButton : '') });
  const reviewEntries = data.reviews || [];
  const reviewBooks = [...new Map(reviewEntries.map(({ book }) => [book.id, book.name])).entries()];
  const reviews = reviewEntries
    .map(({ book, item, jobId, lead }) => {
      const target = {
        type: book.type,
        bookId: book.id,
        tab: 'review',
        returnReview: '1',
        reviewJob: jobId,
        reviewKey: item?.key,
        reviewLead: lead?.id,
      };
      const names = values => (values || []).map(p => p.name).join('、');
      const context = [item?.section, item?.unit, item?.scope, item?.role]
        .filter(Boolean)
        .join(' / ');
      const leadHeadline = (() => {
        const text = String(lead?.note || '').trim();
        if (!text) return '业务资料中的分工线索';
        const first = text.split(/[。\n]/)[0].trim();
        return first.length > 48 ? first.slice(0, 48) + '…' : first;
      })();
      const headingText = context || leadHeadline;
      const searchBlob = [
        book.name,
        headingText,
        item?.verdict?.reason,
        lead?.note,
        names(item?.previous?.persons),
        names(item?.persons),
        ...(item?.unresolved || []),
      ]
        .filter(Boolean)
        .join(' ')
        .toLocaleLowerCase();
      return (
        '<article class="org-duty" data-review-book="' +
        e(book.id) +
        '" data-review-kind="' +
        (item ? 'diff' : 'lead') +
        '" data-review-search="' +
        e(searchBlob) +
        '"><div class="org-duty-body reading-article"><p class="muted">' +
        e(book.name) +
        ' · <span class="badge">' +
        (item ? '名单变更' : '分工线索') +
        '</span></p><h3>' +
        e(headingText) +
        '</h3>' +
        (item
          ? '<p><strong>现有人员</strong> ' +
            e(names(item.previous?.persons) || '未设置') +
            '</p><p><strong>建议人员</strong> ' +
            e(
              [names(item.persons), ...(item.unresolved || [])].filter(Boolean).join('、') ||
                '待确认'
            ) +
            '</p><p>' +
            e(item.verdict?.reason) +
            '</p>'
          : '<p>' + e(lead.note) + '</p>') +
        details(
          '查看原文',
          '<ul>' + rawLinks(item?.evidence || lead?.evidence, href(reviewList).slice(1)) + '</ul>'
        ) +
        '</div><div class="org-duty-actions">' +
        link('核对', target, 'class="secondary-link"') +
        '</div></article>'
      );
    })
    .join('');
  const reviewFilterBar = reviewEntries.length
    ? '<div class="workspace-filter list-filter-row org-review-filters"><div class="filter-controls filter-group">' +
      searchInput({
        placeholder: '搜索名册、人员或线索说明',
        label: '搜索待核对记录',
        attributes: 'data-org-review-search',
      }) +
      (reviewBooks.length > 1
        ? '<select data-org-review-book aria-label="按名册筛选"><option value="">全部名册</option>' +
          reviewBooks
            .map(([id, name]) => '<option value="' + e(id) + '">' + e(name) + '</option>')
            .join('') +
          '</select>'
        : '') +
      '<select data-org-review-kind aria-label="按类型筛选"><option value="">全部类型</option><option value="diff">名单变更</option><option value="lead">分工线索</option></select>' +
      '</div><div class="list-actions"><span class="small muted" data-org-review-count>共 ' +
      reviewEntries.length +
      ' 条</span></div></div>'
    : '';
  const body =
    type === 'pending'
      ? reviewFilterBar +
        '<section class="materials-panel org-review-list">' +
        (reviews || '<p class="org-empty">当前没有待核对的记录。</p>') +
        '<p class="org-empty" data-org-review-empty hidden>没有符合条件的待核对记录。</p>' +
        '</section>'
      : b
        ? (classic || company
            ? '<div class="materials-reading-actions org-book-heading' +
              (!classic ? ' org-workspace-toolbar workspace-filter' : '') +
              '">' +
              bookHeading +
              '</div>'
            : '<div class="materials-reading-actions org-book-heading org-workspace-toolbar">' +
              (projectDocument ? projectDocument.location() : projectTrail()) +
              listActions({ secondary: more + agentButton }) +
              '</div>') +
          '<div class="split org-split"><aside class="org-directory"><div class="org-directory-heading"><h2>' +
          (company ? '组织层级' : '分工目录') +
          '</h2>' +
          addButton(
            'add-node',
            company ? (!classic && activeNode ? '添加下属团队' : '新增组织') : '新增目录'
          ) +
          '</div>' +
          '<nav aria-label="' +
          (company ? '组织层级' : '项目分工目录') +
          '">' +
          (!company
            ? link(
                '全部分工',
                nodeRoute('all'),
                'class="org-all-link org-directory-link' +
                  (all ? ' is-current' : '') +
                  '"' +
                  (all ? ' aria-current="page"' : '')
              )
            : '') +
          tree(null) +
          '</nav></aside><article class="detail org-detail" aria-label="' +
          (company ? '团队详情' : '分工详情') +
          '">' +
          detail +
          '</article></div>'
        : '<div class="workspace-filter list-filter-row"><div class="filter-controls">' +
          searchInput({
            placeholder: company ? '搜索组织名称' : '搜索项目名称',
            label: company ? '搜索组织' : '搜索项目分工',
            attributes: 'data-org-book-search',
          }) +
          '</div>' +
          listActions({ secondary: agentButton, primary: newBook }) +
          '</div><section class="materials-panel">' +
          (books.length
            ? organizationTable(
                title[type],
                [company ? '组织名称' : '项目名称', '名单来源', '版本', '操作'],
                books.map(v => [
                  '<span data-org-book-name="' +
                    e(v.name.toLocaleLowerCase()) +
                    '">' +
                    link(v.name, { type, bookId: v.id }, 'class="text-title content-link"') +
                    '</span>',
                  v.sourceId
                    ? v.follow
                      ? '已关联来源 · 自动跟进'
                      : '已关联来源'
                    : '<span class="muted">手工维护</span>',
                  v.version ? '第 ' + e(v.version) + ' 版' : '初始版本',
                  '<div class="inline-actions" style="display:inline-flex;align-items:center;gap:12px;white-space:nowrap;flex-wrap:nowrap">' +
                    btn(
                      'rename-list-book',
                      '重命名',
                      itemAttr(v.id) + ' aria-label="重命名 ' + e(v.name) + '"',
                      'inline-action'
                    ) +
                    (v.sourceId
                      ? btn(
                          'run-list-book',
                          '核对更新',
                          itemAttr(v.id) + ' aria-label="核对更新 ' + e(v.name) + '"',
                          'inline-action'
                        )
                      : '') +
                    '</div>',
                ]),
                ''
              ) +
              '<p class="org-empty" data-org-books-empty hidden>没有匹配的' +
              (company ? '组织' : '项目分工') +
              '。</p><footer class="materials-pagination"><span data-org-books-count>共 ' +
              books.length +
              ' 个' +
              (company ? '组织' : '项目分工') +
              '</span></footer>'
            : '<p class="org-empty">' +
              (company ? '还没有公司组织。' : '还没有项目分工。') +
              '</p>') +
          '</section>';
  const notice = groupNotices.get(app);
  groupNotices.delete(app);
  app.innerHTML =
    header +
    '<div class="materials-work org-work">' +
    feedback +
    (notice ? '<p class="catalog-feedback" role="status">' + e(notice) + '</p>' : '') +
    search +
    body +
    '</div>';
  mountListControls(app);
  projectDocument?.mount();
  document.title = (b?.name || '组织与分工') + ' · 陆离工作台';
  mountPersonAvatars(app);
  const overviewPanel = app.querySelector('.team-overview-panel');
  const teamPortraits = overviewPanel && fitTeamPortraits(overviewPanel, groupedPeople);
  const directoryPanel = app.querySelector('.org-directory'),
    selection = directoryPanel?.querySelector('[aria-current="page"]');
  if (selection && selection.offsetTop + selection.offsetHeight > directoryPanel.clientHeight) {
    directoryPanel.scrollTop =
      selection.offsetTop + selection.offsetHeight - directoryPanel.clientHeight + 16;
  }
  let currentUri = location.hash;
  const memberTeamFilter = app.querySelector('[data-org-team-filter]');
  const teamFilterKey = memberTeamFilter
    ? 'luli:org-team-filter:' + JSON.stringify([b.id, activeNode.id])
    : null;
  function rememberTeam(value) {
    try {
      if (value) sessionStorage.setItem(teamFilterKey, value);
      else sessionStorage.removeItem(teamFilterKey);
    } catch {}
  }
  if (memberTeamFilter) {
    const requested = companyTab === 'members' ? route.membersOf : null;
    let value = requested === 'all' ? '' : requested;
    if (value == null)
      try {
        value = sessionStorage.getItem(teamFilterKey);
      } catch {}
    if ([...memberTeamFilter.options].some(option => option.value === value))
      memberTeamFilter.value = value;
    rememberTeam(memberTeamFilter.value);
    if (requested != null)
      requestAnimationFrame(() => {
        const heading = memberTeamFilter.closest('section')?.querySelector('h3');
        if (heading?.isConnected && heading.getBoundingClientRect().top > window.innerHeight - 160)
          heading.scrollIntoView({ block: 'start' });
      });
  }
  const report = (error, parent = app) => {
    const el = parent.querySelector('[data-org-error]');
    if (el) {
      el.textContent = error.message;
      el.hidden = false;
      el.focus();
    }
  };
  const filter = app.querySelector('[data-org-filter]');
  const dateField = filter?.querySelector('[name="on"]');
  const knowledge = app.querySelector('[data-org-knowledge]');
  const controller = new AbortController();
  function cleanup() {
    closed = true;
    controller.abort();
    teamPortraits?.disconnect();
    projectDocument?.destroy();
    clearTimeout(timer);
    app.removeEventListener('click', clicked);
    app.removeEventListener('change', changeMemberSelection);
    app.removeEventListener('input', memberSearch);
    filter?.removeEventListener('submit', applyFilter);
    dateField?.removeEventListener('change', applyFilter);
    knowledge?.removeEventListener('toggle', loadKnowledge);
    if (dialog?.open) dialog.close();
    editor?.destroy();
    dialog?.remove();
  }
  function refresh() {
    if (!closed && location.hash === currentUri) {
      if (dialog?.open) return;
      reload();
    }
  }
  if (usedCache && Date.now() - (recentOrgRevalidations.get(cacheKey) || 0) > 2000) {
    recentOrgRevalidations.set(cacheKey, Date.now());
    void fetchOrgDirectory()
      .then(fresh => {
        if (closed || !live()) return;
        const changed = JSON.stringify(fresh) !== JSON.stringify(data);
        void writeSwrCache(cacheKey, { data: fresh });
        if (changed && !dialog?.open && !dirty) refresh();
      })
      .catch(() => {});
  }
  function modal(name, content, submit, handler, footer = '') {
    const triggerEl = document.activeElement;
    const box = document.createElement('dialog');
    box.className = 'org-dialog';
    box.setAttribute('aria-labelledby', 'org-dialog-title');
    box.innerHTML =
      '<form><header class="modal-head"><h2 id="org-dialog-title">' +
      e(name) +
      '</h2>' +
      btn('cancel', icon('close'), 'aria-label="关闭" title="关闭"', 'icon-only dialog-close') +
      '</header><div class="modal-body fields">' +
      feedback +
      content +
      '</div><footer class="catalog-dialog-footer"><div>' +
      footer +
      '</div>' +
      actions(
        btn('cancel', '取消'),
        '<button class="primary" type="submit">' + e(submit) + '</button>'
      ) +
      '</footer></form>';
    dialog = box;
    dirty = false;
    app.append(box);
    box.addEventListener('input', event => {
      if (!event.target.closest('[data-org-leaf-choice]')) dirty = true;
    });
    box.addEventListener(
      'close',
      () => {
        if (dialog === box) {
          editor?.destroy();
          editor = null;
          dialog = null;
        }
        box.remove();
      },
      { once: true }
    );
    box.querySelector('form').onsubmit = async ev => {
      ev.preventDefault();
      const form = ev.target,
        button = form.querySelector('[type=submit]');
      if (button.disabled) return;
      button.disabled = true;
      const entryPicker = form.querySelector('[data-org-leaf-choice] select');
      if (entryPicker) entryPicker.disabled = true;
      try {
        await handler(new FormData(form));
      } catch (error) {
        report(error, box);
      } finally {
        button.disabled = false;
        if (entryPicker) entryPicker.disabled = false;
      }
    };
    box.showModal();
    trapDialogFocus(box, triggerEl);
    mountPersonAvatars(box);
    return box;
  }
  const cmd = async (action, values) => {
    const result = await api('org/command', {
      ...values,
      action,
      bookId: values.bookId ?? b?.id,
      version: values.version ?? b?.version,
      operationId: values.operationId || crypto.randomUUID(),
    });
    void invalidateSwrCache('people:org:');
    recentOrgRevalidations.clear();
    return result;
  };
  const go = values => {
    dialog?.close();
    const next = href(values);
    if (location.hash === next) refresh();
    else location.hash = next;
  };
  function editProjectStructure(old) {
    const parents = nodes.filter(v => !v.parentId && v.id !== old?.id),
      hasChildren = old && children.get(old.id)?.length;
    const parentId = old ? old.parentId : activeNode?.parentId || activeNode?.id;
    modal(
      old ? '板块设置' : '添加板块',
      field('板块名称', 'name', old?.name || '', { required: true }) +
        (hasChildren
          ? ''
          : select('上级板块', 'parentId', parentId, opts(parents), { empty: '无（一级板块）' })),
      '保存',
      async form => {
        const saved = await cmd('entry', {
          ...old,
          kind: 'node',
          name: form.get('name'),
          parentId: hasChildren ? old.parentId : form.get('parentId'),
        });
        go({ ...base, node: saved.itemId, tab: old ? 'properties' : null });
      },
      old ? btn('archive', '删除板块', itemAttr(old.id), 'danger') : ''
    );
  }
  const memberCheckboxes = () => [
    ...app.querySelectorAll('tr:not([hidden]) [data-org-member-choice]:not(:disabled)'),
  ];
  function syncMemberSelection() {
    const boxes = memberCheckboxes(),
      page = app.querySelector('[data-org-member-page]');
    const group = app.querySelector('[data-org-has-targets]'),
      clear = app.querySelector('[data-org="clear-members"]');
    if (!group) return;
    for (const box of boxes) box.checked = selected.has(box.value);
    const visibleCount = boxes.filter(box => box.checked).length;
    if (page) {
      page.disabled = !boxes.length;
      page.checked = !!boxes.length && visibleCount === boxes.length;
      page.indeterminate = visibleCount > 0 && !page.checked;
    }
    const summary = app.querySelector('[data-org-selected]');
    summary.textContent = '已选 ' + selected.size + ' 人';
    summary.hidden = clear.hidden = !selected.size;
    const noTargets = app.querySelector('[data-org-no-targets]');
    if (noTargets) noTargets.hidden = !selected.size;
    group.disabled = !selected.size || !targets.length;
    group.title = !targets.length
      ? '请先在左侧新增目标组织'
      : !selected.size
        ? '先勾选下方成员后再分组'
        : '';
  }
  function filterBooks() {
    const query = (app.querySelector('[data-org-book-search]')?.value || '')
      .trim()
      .toLocaleLowerCase();
    const rows = [...app.querySelectorAll('[data-org-book-name]')];
    let shown = 0;
    for (const row of rows) {
      const match = !query || row.dataset.orgBookName.includes(query);
      row.closest('tr').hidden = !match;
      if (match) shown++;
    }
    const empty = app.querySelector('[data-org-books-empty]');
    if (empty) empty.hidden = !rows.length || shown > 0;
    const count = app.querySelector('[data-org-books-count]');
    if (count) count.textContent = '共 ' + shown + ' 个' + (company ? '组织' : '项目分工');
  }
  function filterReviews() {
    const query = (app.querySelector('[data-org-review-search]')?.value || '')
      .trim()
      .toLocaleLowerCase();
    const bookId = app.querySelector('[data-org-review-book]')?.value || '';
    const kind = app.querySelector('[data-org-review-kind]')?.value || '';
    const cards = [...app.querySelectorAll('.org-duty[data-review-book]')];
    let shown = 0;
    for (const card of cards) {
      const match =
        (!bookId || card.dataset.reviewBook === bookId) &&
        (!kind || card.dataset.reviewKind === kind) &&
        (!query || (card.dataset.reviewSearch || '').includes(query));
      card.hidden = !match;
      if (match) shown++;
    }
    const empty = app.querySelector('[data-org-review-empty]');
    if (empty) empty.hidden = !cards.length || shown > 0;
    const count = app.querySelector('[data-org-review-count]');
    if (count) count.textContent = '共 ' + shown + ' 条';
  }
  function changeMemberSelection(event) {
    const box = event.target;
    if (box.matches('[data-org-review-book], [data-org-review-kind]')) {
      filterReviews();
      return;
    }
    if (box.matches('[data-org-switch]')) {
      location.hash = box.value;
      return;
    }
    if (box === memberTeamFilter) {
      rememberTeam(box.value);
      if (companyTab === 'members') {
        const locationFields = new URLSearchParams(location.hash.slice(1));
        locationFields.set('tab', 'members');
        locationFields.set('membersOf', box.value || 'all');
        window.history.replaceState(window.history.state, '', '#' + locationFields);
        currentUri = location.hash;
      }
      filterMembers();
      return;
    }
    const choices = box.matches('[data-org-member-page]')
      ? memberCheckboxes()
      : box.matches('[data-org-member-choice]')
        ? [box]
        : [];
    if (!choices.length) return;
    for (const choice of choices)
      if (box.checked) selected.add(choice.value);
      else selected.delete(choice.value);
    if (selected.size) savedSelections.set(selectionKey, selected);
    else savedSelections.delete(selectionKey);
    syncMemberSelection();
  }
  function filterMembers() {
    const query = (app.querySelector('[data-org-member-search]')?.value || '')
      .trim()
      .toLocaleLowerCase();
    const team = memberTeamFilter?.value;
    const rows = [...app.querySelectorAll('[data-org-member-search-text]')];
    for (const row of rows)
      row.closest('tr').hidden =
        !row.dataset.orgMemberSearchText.includes(query) ||
        Boolean(team && !row.dataset.orgTeamIds.split(' ').includes(team));
    const empty = app.querySelector('[data-org-members-empty]');
    if (empty) empty.hidden = !rows.length || rows.some(row => !row.closest('tr').hidden);
    syncMemberSelection();
  }
  function memberSearch(event) {
    if (event.target.matches('[data-org-member-search]')) filterMembers();
    else if (event.target.matches('[data-org-book-search]')) filterBooks();
    else if (event.target.matches('[data-org-review-search]')) filterReviews();
  }
  function departmentTeams(department) {
    return nodes
      .filter(
        n => n.id !== department.id && path(n.id).some(ancestor => ancestor.id === department.id)
      )
      .map(n => [
        n.id,
        teamChoiceLabel(
          n.id,
          path(n.id)
            .slice(path(department.id).length)
            .map(v => v.name)
            .join(' / ')
        ),
      ]);
  }
  function teamChoices(department, teams) {
    return teams.length
      ? [['pending', '未分配'], [department.id, teamChoiceLabel(department.id, '直属')], ...teams]
      : [[department.id, teamChoiceLabel(department.id, department.name)]];
  }
  function saveTeamChanges(department, target, assignments) {
    const today = dates.format(new Date()),
      unassigned = target === 'pending';
    return cmd('groupMembers', {
      withinDepartment: true,
      sourceNodeId: department.id,
      selectedOn: today,
      effectiveOn: today,
      mode: 'move',
      assignments: assignments.map(v => ({
        ...v,
        targetId: unassigned ? department.id : target,
        pendingTeam: unassigned,
      })),
    });
  }
  function editMemberTeam(personId) {
    const member = teamMembers.get(personId);
    if (!member) return;
    const { person, terms } = member;
    const department = targets.length ? activeNode : byId.get(activeNode.parentId) || activeNode;
    const teams = departmentTeams(department),
      choices = teamChoices(department, teams);
    const teamValue = term =>
      teams.length && term.parentId === department.id && term.pendingTeam !== false
        ? 'pending'
        : term.parentId;
    const teamLabel = term =>
      choices.find(([id]) => id === teamValue(term))?.[1] || byId.get(term.parentId)?.name;
    modal(
      '编辑归属',
      '<p><strong>' +
        e(person.name) +
        '</strong></p>' +
        (terms.length > 1
          ? select(
              '要调整的归属',
              'membershipId',
              null,
              terms.map(v => [v.id, teamLabel(v)]),
              { empty: '请选择当前归属', required: true }
            )
          : '<p class="org-note">当前归属 ' + e(teamLabel(terms[0])) + '</p>') +
        select('所属团队', 'target', terms.length === 1 ? teamValue(terms[0]) : null, choices, {
          empty: '选择团队',
          required: true,
        }),
      '保存',
      async f => {
        await saveTeamChanges(department, f.get('target'), [
          { personId, membershipId: f.get('membershipId') || terms[0].id },
        ]);
        groupNotices.set(app, '已保存 ' + person.name + ' 的归属。');
        go(listRoute);
      }
    );
  }
  function groupSelectedMembers() {
    const people = [...selected].map(id => teamMembers.get(id)),
      operationIds = new Map();
    if (!people.length || !targets.length) return;
    if (!classic) {
      const roster =
        '<ul class="org-group-selection" aria-label="已选成员">' +
        people
          .map(
            ({ person }) =>
              '<li class="catalog-person-identity">' +
              personAvatar(person) +
              '<span>' +
              e(person.name) +
              '</span></li>'
          )
          .join('') +
        '</ul>';
      modal(
        '批量分组',
        '<div><p>已选 ' +
          people.length +
          ' 人</p>' +
          roster +
          '</div>' +
          select('分到', 'target', null, teamChoices(activeNode, departmentTeams(activeNode)), {
            empty: '选择团队',
            required: true,
          }),
        '保存',
        async f => {
          await saveTeamChanges(
            activeNode,
            f.get('target'),
            people.map(({ person, terms }) => ({ personId: person.id, membershipId: terms[0].id }))
          );
          groupNotices.set(app, '已更新 ' + people.length + ' 人的分组。');
          selected.clear();
          savedSelections.delete(selectionKey);
          go(listRoute);
        }
      );
      return;
    }
    const choices = targets.map(v => [
      v.id,
      teamChoiceLabel(
        v.id,
        path(v.id)
          .map(n => n.name)
          .join(' / ')
      ),
    ]);
    const choiceLabels = new Map(choices);
    const options = choices
      .map(([id, label]) => '<option value="' + e(id) + '">' + e(label) + '</option>')
      .join('');
    const box = modal(
      '批量分组',
      '<p class="org-note">来源组织 ' +
        e(activeNode.name) +
        ' · 已选 ' +
        people.length +
        ' 人</p>' +
        '<div class="org-batch-options">' +
        select(
          '操作',
          'mode',
          'add',
          [
            ['add', '加入组织'],
            ['move', '调组'],
          ],
          { required: true }
        ) +
        field('新归属生效日', 'effectiveOn', dates.format(new Date()), {
          type: 'date',
          required: true,
        }) +
        '</div>' +
        '<p class="org-note" data-org-group-explainer></p><div class="org-batch-fill">' +
        select('统一填入目标组织', 'fillTarget', '', choices, { empty: '选择目标组织' }) +
        '<button type="button" class="secondary" data-org-fill-target>填入未分组成员</button></div>' +
        organizationTable(
          '成员目标组织',
          ['成员', '目标组织'],
          people.map(({ person }) => [
            '<span class="catalog-person-identity org-person">' +
              personAvatar(person) +
              e(person.name) +
              '</span>',
            '<select name="target:' +
              e(person.id) +
              '" aria-label="' +
              e(person.name + ' 的目标组织') +
              '" required><option value="">请选择</option>' +
              options +
              '</select>',
          ]),
          ''
        ) +
        field('核对依据', 'reason', '', { textarea: true }) +
        '<section class="org-group-preview" aria-label="分组核对" data-org-group-preview></section>',
      '确认保存',
      async form => {
        const payload = {
          sourceNodeId: activeNode.id,
          selectedOn: day,
          effectiveOn: form.get('effectiveOn'),
          mode: form.get('mode'),
          reason: form.get('reason') || '',
          assignments: people.map(({ person, terms }) => ({
            personId: person.id,
            membershipId: terms[0].id,
            targetId: form.get('target:' + person.id),
          })),
        };
        const key = JSON.stringify(payload);
        if (!operationIds.has(key)) operationIds.set(key, crypto.randomUUID());
        const { grouping } = await cmd('groupMembers', {
          ...payload,
          operationId: operationIds.get(key),
        });
        const { added, ended, kept } = grouping;
        groupNotices.set(
          app,
          '批量分组已保存，新增 ' +
            added +
            ' 人' +
            (ended ? '，结束原归属 ' + ended + ' 人' : '') +
            (kept ? '，目标已有归属 ' + kept + ' 人' : '') +
            '。'
        );
        selected.clear();
        savedSelections.delete(selectionKey);
        go(listRoute);
      }
    );
    const form = box.querySelector('form'),
      fill = form.elements.namedItem('fillTarget');
    const dateInput = form.elements.namedItem('effectiveOn'),
      mode = form.elements.namedItem('mode');
    const preview = box.querySelector('[data-org-group-preview]');
    function showPreview() {
      box.querySelector('[data-org-group-explainer]').textContent =
        mode.value === 'move'
          ? '调组会在新组生效前一天结束来源组织的归属。'
          : '加入组织会保留现有归属。';
      const groups = Map.groupBy(
        people,
        ({ person }) => form.elements.namedItem('target:' + person.id).value
      );
      const pending = groups.get('')?.length || 0;
      groups.delete('');
      preview.innerHTML =
        '<h3>保存前核对</h3><p>新归属生效日 ' +
        e(dateInput.value || '待填写') +
        (pending ? ' · ' + pending + ' 人待选目标组织' : '') +
        '</p>' +
        (groups.size
          ? '<ul>' +
            [...groups]
              .map(
                ([target, rows]) =>
                  '<li><strong>' +
                  e(choiceLabels.get(target)) +
                  '</strong>　' +
                  e(rows.map(({ person }) => person.name).join('、')) +
                  '</li>'
              )
              .join('') +
            '</ul>'
          : '');
    }
    form.addEventListener('change', showPreview);
    box.querySelector('[data-org-fill-target]').addEventListener('click', () => {
      if (!fill.value) {
        fill.focus();
        return;
      }
      for (const { person } of people) {
        const target = form.elements.namedItem('target:' + person.id);
        if (!target.value) target.value = fill.value;
      }
      dirty = true;
      showPreview();
    });
    showPreview();
  }
  function applyFilter(event) {
    event.preventDefault();
    const values = new FormData(filter),
      term = String(values.get('q') || '').trim(),
      on = values.get('on') || '';
    go({
      ...base,
      on: company && on !== dates.format(new Date()) ? on : '',
      q: term,
      node: company ? (term === q ? activeNode?.id : null) : term ? 'all' : activeNode?.id,
    });
  }
  async function loadKnowledge() {
    if (!knowledge.open || knowledge.dataset.state) return;
    const result = knowledge.querySelector('[data-org-knowledge-result]');
    knowledge.dataset.state = 'loading';
    result.textContent = '正在读取引用…';
    const url =
      '/api/workspace?' + new URLSearchParams({ section: 'knowledge', ontology: b.ontologyId });
    try {
      const response = await fetch(url, { signal: controller.signal });
      if (!response.ok) throw Error('读取失败');
      const workspace = await response.json();
      if (!live() || closed) return;
      const usable = new Set(workspace.claims.filter(v => v.usable).map(v => v.id));
      const related = workspace.records.filter(
        v =>
          usable.has(v.id) &&
          v.organizationRefs?.some(
            ref =>
              ref.bookId === b.id &&
              ref.id === picked.id &&
              (!history || ref.version === picked.version)
          )
      );
      result.innerHTML = related.length
        ? '<ul>' +
          related
            .map(
              v =>
                '<li><a href="' +
                e(
                  '#' +
                    new URLSearchParams({
                      module: 'ontology',
                      ontology: b.ontologyId,
                      view: 'library',
                      subview: 'list',
                      kind: 'claim',
                      id: v.id,
                    })
                ) +
                '">' +
                e(v.name) +
                '</a></li>'
            )
            .join('') +
          '</ul>'
        : '<p class="muted">暂无可查看的业务知识引用。</p>';
      knowledge.dataset.state = 'loaded';
    } catch {
      if (closed || !live()) return;
      result.textContent = '暂时无法读取引用，请收起后重新打开。';
      delete knowledge.dataset.state;
    }
  }
  function toggleDirectory(id) {
    const trigger = app.querySelector('[aria-controls="org-children-' + CSS.escape(id) + '"]');
    if (!trigger) return;
    const group = document.getElementById(trigger.getAttribute('aria-controls')),
      open = group.hidden;
    group.hidden = !open;
    trigger.setAttribute('aria-expanded', String(open));
    if (open) expanded.add(id);
    else expanded.delete(id);
  }
  async function personOptions(chosen = []) {
    const all = [];
    let offset = 0;
    do {
      const page = await api('people?limit=100&offset=' + offset);
      all.push(...page.items);
      offset = page.nextOffset;
    } while (offset != null);
    return select('承担人（可多选）', 'people', chosen, opts(all), { multiple: true });
  }
  async function editEntry(kind, old, { position, person, returnToReading = false, leaf } = {}) {
    if (!kind || (dialog?.open && dialog !== leaf?.box)) return;
    const parents = nodes.filter(
      v => v.id !== old?.id && (kind !== 'node' || type === 'company' || !v.parentId)
    );
    const member = kind === 'membership',
      appointment = kind === 'appointment',
      companyPersonnel = member || appointment;
    const rawPeople = companyPersonnel
      ? companyPeopleFields(member ? '选择成员' : '选择任职人员')
      : kind === 'duty'
        ? await personOptions(old?.people)
        : '';
    const ontologyTargets =
      kind === 'node' && b.ontologyId && (type === 'company' || b.ontologyObjectId) && integrated
        ? await api('org/options')
        : null;
    if (!live() || (leaf?.box && !leaf.box.open)) return;
    const parentId = old
      ? old.parentId
      : (kind === 'node' && !company && activeNode?.parentId
          ? activeNode.parentId
          : activeNode?.id) || (!company && kind === 'duty' ? firstRoot?.id : null);
    const noteLabel =
      kind === 'node'
        ? company
          ? '组织说明'
          : '板块说明'
        : kind === 'duty'
          ? classic
            ? '职位说明'
            : '分工正文'
          : '说明';
    const assignedPositions = appointment
      ? roles.filter(
          v =>
            v.kind === 'position' &&
            v.parentId === parentId &&
            (inPeriod(v, day) || v.id === old?.positionId)
        )
      : [];
    if (!classic && companyPersonnel && (!old || appointment)) {
      const today = dates.format(new Date());
      const scopedPeople = [...teamMembers.values()].map(v => v.person);
      const preselected = scopedPeople.filter(p => p.id === person);
      const already = new Set(
        companyRoles
          .filter(v => v.kind === 'membership' && v.parentId === parentId)
          .flatMap(v => v.persons.map(p => p.id))
      );
      const scopedApi = async endpoint => {
        const query = new URLSearchParams(endpoint.split('?')[1]),
          offset = Number(query.get('offset')),
          limit = Number(query.get('limit'));
        const filter = (query.get('q') || '').toLocaleLowerCase();
        const people = appointment
          ? scopedPeople.filter(p => p.name.toLocaleLowerCase().includes(filter))
          : await api(endpoint);
        if (!appointment) return { ...people, items: people.items.filter(p => !already.has(p.id)) };
        return {
          items: people.slice(offset, offset + limit),
          total: people.length,
          nextOffset: offset + limit < people.length ? offset + limit : null,
        };
      };
      const box = modal(
        appointment ? '设置任职' : '添加成员',
        (appointment
          ? select(
              '岗位',
              'positionId',
              old?.positionId || position || '',
              opts(assignedPositions),
              { empty: '请选择岗位', required: true }
            )
          : '<p class="org-note">添加到 ' +
            e(activeNode.name) +
            (targets.length ? '，团队默认为「未分配」。' : '。') +
            '</p>') + companyPeopleFields(appointment ? '人员' : '从人员目录选择'),
        '保存',
        async f => {
          const people = f.getAll('people');
          if (!people.length) throw Error('请至少选择一人。');
          const selectedPosition = assignedPositions.find(v => v.id === f.get('positionId'));
          if (appointment && !selectedPosition) throw Error('请选择岗位。');
          await cmd('entry', {
            ...old,
            kind,
            parentId,
            id: old?.id,
            people,
            name: appointment ? selectedPosition.name : '成员归属',
            positionId: selectedPosition?.id,
            from: old?.from || (!old ? today : null),
            confirmedOn: old?.confirmedOn,
            reason: old?.decisionReason,
            ...(appointment
              ? { withinDepartment: true, memberDay: today }
              : { pendingTeam: targets.length > 0 }),
          });
          go(listRoute);
        },
        old ? btn('end-appointment', '结束任职', itemAttr(old.id), 'inline-action') : ''
      );
      mountCompanyPeoplePicker(
        box.querySelector('[data-org-people-picker]'),
        scopedApi,
        old?.persons || preselected
      );
      return;
    }
    const fields = appointment
      ? select('岗位', 'positionId', old?.positionId || position || '', opts(assignedPositions), {
          empty: '请选择岗位',
          required: true,
        })
      : member
        ? '<input type="hidden" name="name" value="' + e(old?.name || '成员归属') + '">'
        : field(kind === 'position' ? '岗位名称' : '名称', 'name', old?.name || '', {
            required: true,
          });
    const changeHelp =
      old && companyPersonnel
        ? '<p class="org-note">' +
          (member
            ? '成员离组时，填写这段归属的最后有效日。'
            : '换人或调岗时，先填写原任职的最后有效日，再登记新任职。') +
          '</p>'
        : '';
    const designationOptions = member ? ['primary'] : ['main', 'secondary', 'acting'];
    const formalFields = companyPersonnel
      ? select(
          member ? '归属类型' : '任职方式',
          'designation',
          old?.designation || '',
          designationOptions.map(value => [value, designationTitles[value]]),
          { empty: '未标注' }
        ) +
        field('核对依据', 'reason', old?.decisionReason || '', {
          help: '标注主部门或任职方式时，填写核对依据。',
          textarea: true,
        })
      : '';
    const endField = field('最后有效日', 'to', old?.to || '', { type: 'date' });
    const datesHTML = companyPersonnel
      ? '<div class="org-term-dates">' +
        field('生效日（选填）', 'from', old?.from || '', { type: 'date' }) +
        endField +
        '</div>' +
        '<div data-org-confirmation-date><p class="org-note">' +
        (old?.confirmedOn
          ? '生效日留空时，沿用 ' + e(old.confirmedOn) + ' 作为确认日期，起始日仍为未知。'
          : '生效日留空即可保存。系统以今天为确认日期，起始日记为未知。') +
        '</p>' +
        '<details><summary>指定确认日期</summary>' +
        field('确认日期（选填）', 'confirmedOn', old?.confirmedOn || '', { type: 'date' }) +
        '</details></div>'
      : kind === 'duty'
        ? field('生效日', 'from', old?.from || '', { type: 'date' }) + endField
        : '';
    const editTitle =
      !classic && !company
        ? kind === 'node'
          ? '编辑板块说明'
          : '编辑分工'
        : '编辑' + kindTitle[kind];
    const metadata =
      fields +
      (appointment
        ? '<input type="hidden" name="parentId" value="' + e(parentId) + '">'
        : select(
            kind === 'node' ? '上级目录' : company ? '所属组织' : '所属板块',
            'parentId',
            parentId,
            teamOptions(parents),
            { empty: kind === 'node' ? '无（一级目录）' : '请选择', required: kind !== 'node' }
          )) +
      (member
        ? '<input type="hidden" name="scope" value="' + e(old?.scope || '') + '">'
        : field(kind === 'node' ? '副标题' : '负责范围', 'scope', old?.scope || '')) +
      (ontologyTargets
        ? select(
            '图中对应的业务团队',
            'ontologyObjectId',
            old?.ontologyObjectId,
            opts(linkedObjects(ontologyTargets.objects, b.ontologyId, true)),
            { empty: '单独显示此板块' }
          )
        : '') +
      rawPeople +
      formalFields +
      changeHelp +
      datesHTML;
    const notes = !classic && !company && old ? notesFor(old) : null;
    const documentFields =
      '<label class="field">' + noteLabel + '</label><div data-org-markdown></div>';
    const modalTitle = old
      ? editTitle
      : {
          position: classic ? '登记岗位' : '添加岗位',
          appointment: '登记任职',
          membership: '登记成员',
        }[kind] ||
        (company && kind === 'node'
          ? !classic && activeNode
            ? '添加下属团队'
            : '新增组织'
          : '新增' + kindTitle[kind]);
    const recordInfo = details(
      kind === 'node' ? '板块信息' : '名称、人员和范围',
      '<div class="fields">' + metadata + '</div>'
    );
    const content =
      !classic && !company && old
        ? leaf && kind === 'duty'
          ? recordInfo + documentFields
          : documentFields + recordInfo
        : metadata + documentFields;
    const footer = old ? btn('archive', '删除', 'data-id="' + e(old.id) + '"', 'danger') : '';
    const save = async f => {
      const values = Object.fromEntries(f),
        people = f.getAll('people');
      delete values.entry;
      if (companyPersonnel && !people.length) throw Error('请从人员目录选择至少一人。');
      if (companyPersonnel && !values.from && !values.confirmedOn)
        values.confirmedOn = old?.confirmedOn || dates.format(new Date());
      if (appointment) values.name = assignedPositions.find(v => v.id === values.positionId)?.name;
      const draft = editor.getMarkdown();
      const markdown = notes?.appendix
        ? [draft.trimEnd(), notes.appendix].filter(Boolean).join('\n\n')
        : draft;
      const result = await cmd('entry', { kind, ...values, id: old?.id, people, markdown });
      if (company && kind !== 'node') go({ ...listRoute, node: values.parentId });
      else if (returnToReading) go(listRoute);
      else
        go(
          kind === 'node' ? { ...base, node: result.itemId } : { ...listRoute, id: result.itemId }
        );
    };
    let box;
    if (leaf?.box) {
      box = leaf.box;
      editor?.destroy();
      editor = null;
      box.querySelector('[data-org-leaf-fields]').innerHTML = content;
      box.querySelector('.catalog-dialog-footer>div').innerHTML = footer;
      box.querySelector('[data-org-error]').hidden = true;
      dirty = false;
    } else if (leaf) {
      const choice =
        leaf.choices.length > 1
          ? '<div data-org-leaf-choice>' +
            select('编辑内容', 'entry', old.id, leaf.choices, {
              required: true,
              empty: '请选择内容',
            }) +
            '</div>'
          : '';
      box = leaf.box = modal(
        '编辑分工',
        choice + '<div class="fields" data-org-leaf-fields>' + content + '</div>',
        '保存',
        f => leaf.save(f),
        footer
      );
      const picker = box.querySelector('[name="entry"]');
      picker?.querySelector('option[value=""]')?.remove();
      picker?.addEventListener('change', async () => {
        const next = items.find(v => v.id === picker.value),
          previous = leaf.entry;
        if (!next) return;
        if (dirty && !confirm('切换内容会放弃当前未保存的修改，是否继续？')) {
          picker.value = previous;
          return;
        }
        const submit = box.querySelector('[type="submit"]');
        submit.disabled = picker.disabled = true;
        try {
          await editEntry(next.kind, next, { returnToReading: true, leaf });
        } catch (error) {
          picker.value = previous;
          report(error, box);
        } finally {
          picker.disabled = false;
          submit.disabled = !editor;
        }
      });
    } else box = modal(modalTitle, content, '保存', save, footer);
    if (leaf) {
      leaf.save = save;
      leaf.entry = old.id;
    }
    if (companyPersonnel) {
      const preselected =
        person &&
        companyRoles
          .filter(v => v.kind === 'membership' && v.parentId === parentId)
          .flatMap(v => v.persons || [])
          .find(p => p.id === person);
      mountCompanyPeoplePicker(
        box.querySelector('[data-org-people-picker]'),
        api,
        old?.persons || (preselected ? [preselected] : [])
      );
      const start = box.querySelector('[name="from"]'),
        confirmation = box.querySelector('[data-org-confirmation-date]');
      function updateDateFields() {
        confirmation.querySelector('input').disabled = confirmation.hidden = Boolean(start.value);
      }
      start.addEventListener('input', updateDateFields);
      updateDateFields();
    }
    const host = box.querySelector('[data-org-markdown]'),
      submit = box.querySelector('[type="submit"]');
    if (submit) submit.disabled = true;
    const { mountMarkdownEditor } = await import('../core/markdown-editor.mjs');
    if (!live() || !host.isConnected || !box.open) return;
    editor = mountMarkdownEditor(host, {
      value: notes?.body ?? old?.markdown ?? '',
      label: noteLabel,
      findReferences:
        !classic && !company
          ? async (_kind, q) => {
              const { items } = await api('people?' + new URLSearchParams({ q, limit: 30 }));
              return items.map(({ id, name }) => ({ id, name }));
            }
          : undefined,
      onChange: () => {
        dirty = true;
      },
    });
    if (submit) submit.disabled = false;
  }
  async function chooseProjectEntry() {
    const grouped = Map.groupBy(
      roles.filter(v => v.kind === 'duty'),
      v => v.parentId
    );
    if (activeNode && !children.get(activeNode.id)?.length) {
      const duties = grouped.get(activeNode.id) || [];
      const choices = [
        [activeNode.id, '板块说明'],
        ...duties.map(v => [v.id, [v.scope, v.name].filter(Boolean).join(' · ')]),
      ];
      const initial = notesFor(activeNode).body || !duties.length ? activeNode : duties[0];
      await editEntry(initial.kind, initial, { returnToReading: true, leaf: { choices } });
      return;
    }
    const choices = nodes
      .filter(n => !activeNode || path(n.id).some(parent => parent.id === activeNode.id))
      .flatMap(n => {
        const label = path(n.id).map(nodeLabel).join(' / ');
        return [
          [n.id, label + ' · 板块说明'],
          ...(grouped.get(n.id) || []).map(v => [
            v.id,
            [label, v.scope, v.name].filter(Boolean).join(' · '),
          ]),
        ];
      });
    const box = modal(
      '编辑分工',
      select('编辑内容', 'entry', activeNode?.id, choices, {
        empty: '请选择板块说明或分工',
        required: true,
      }),
      '继续',
      async f => {
        const entry = items.find(v => v.id === f.get('entry'));
        if (!entry) return;
        box.addEventListener(
          'close',
          () => {
            if (live())
              editEntry(entry.kind, entry, { returnToReading: true }).catch(error =>
                report(error, dialog || app)
              );
          },
          { once: true }
        );
        box.close();
      }
    );
  }
  async function clicked(event) {
    const directoryLink = event.target.closest('[data-org-directory][aria-current="page"]');
    if (
      directoryLink &&
      !picked &&
      !isReview &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.shiftKey &&
      !event.altKey
    ) {
      event.preventDefault();
      toggleDirectory(directoryLink.dataset.orgDirectory);
      return;
    }
    const el = event.target.closest('[data-org]');
    if (!el || el.disabled) return;
    const action = el.dataset.org;
    try {
      if (action === 'rename-list-book') {
        const targetBook = books.find(v => v.id === el.dataset.id);
        if (!targetBook) return;
        modal(
          '重命名',
          field(company ? '组织名称' : '项目名称', 'name', targetBook.name, { required: true }),
          '保存',
          async f => {
            await cmd('configure', {
              ...targetBook,
              bookId: targetBook.id,
              version: targetBook.version,
              name: f.get('name'),
              type,
            });
            go({ type });
          }
        );
        return;
      }
      if (action === 'run-list-book') {
        const targetBook = books.find(v => v.id === el.dataset.id);
        if (!targetBook) return;
        el.disabled = true;
        await api('org/run', { bookId: targetBook.id });
        void invalidateSwrCache('people:org:');
        go({ type, bookId: targetBook.id, tab: 'review' });
        return;
      }
      if (projectDocument && action === 'add-node') {
        editProjectStructure();
        return;
      }
      if (action === 'edit-project') {
        await chooseProjectEntry();
        return;
      }
      if (action === 'toggle-directory') {
        toggleDirectory(el.dataset.id);
        return;
      }
      if (action === 'cancel') {
        dialog?.close();
        return;
      }
      if (action === 'edit-member-team') {
        editMemberTeam(el.dataset.person);
        return;
      }
      if (action === 'group-members') {
        groupSelectedMembers();
        return;
      }
      if (action === 'clear-members') {
        selected.clear();
        savedSelections.delete(selectionKey);
        syncMemberSelection();
        return;
      }
      if (action === 'run') {
        el.disabled = true;
        await api('org/run', { bookId: b.id });
        void invalidateSwrCache('people:org:');
        go({ ...base, node: activeNode?.id, tab: 'review' });
        return;
      }
      if (action === 'assist') {
        const box = modal(
          '人员分工 Agent',
          (company && activeNode
            ? '<p class="org-note">当前组织 ' + e(activeNode.name) + '</p>'
            : '') +
            field('你想核对什么？', 'prompt', '', {
              required: true,
              textarea: true,
              help: company
                ? '可以询问当前组织的岗位、成员和分工。'
                : '可以询问一个或多个项目的分工，也可以描述要核对的问题。',
            }) +
            '<div data-org-agent-result class="reading-document" role="status"></div>',
          '交给 Agent',
          async f => {
            const output = box.querySelector('[data-org-agent-result]');
            output.textContent = 'Agent 正在查看相关信息…';
            try {
              const result = await api('org/assist', {
                scope: company ? 'company' : 'project',
                ...(company && b ? { bookId: b.id, nodeId: activeNode?.id } : {}),
                prompt: f.get('prompt'),
              });
              output.textContent = result.answer;
            } catch (error) {
              output.textContent = '';
              throw error;
            }
          }
        );
        return;
      }
      if (!classic && (action === 'create' || action === 'rename-book')) {
        const renaming = action === 'rename-book';
        modal(
          renaming ? '重命名' : company ? '新建组织' : '新建项目分工',
          field(company ? '组织名称' : '项目名称', 'name', renaming ? b.name : '', {
            required: true,
          }),
          '保存',
          async f => {
            const values = { name: f.get('name'), type };
            const result = await cmd(
              renaming ? 'configure' : 'create',
              renaming ? { ...b, ...values } : { ...values, createRoot: company }
            );
            go({ type, bookId: result.bookId, node: result.itemId });
          }
        );
        return;
      }
      if (!classic && company && action === 'configure') {
        const { items: sources } = await api('org/sources');
        if (!live()) return;
        modal(
          '导入专用名单',
          '<p class="org-note">选择资料库里专门记录人员或分工的表。核对结果可在「待核对」查看。</p>' +
            select(
              '资料',
              'sourceId',
              b.sourceId,
              opts(sources.filter(v => ['manual', 'document'].includes(v.kind))),
              { empty: '选择已有资料', required: true }
            ) +
            field('工作表 ID', 'sheet', b.sheet || '', {
              help: '表格链接里 sheet= 后的值。文档可留空。',
            }) +
            field('单元格范围', 'range', b.range || '', {
              help: '例如 G2:J30。留空使用所选工作表。',
            }) +
            (!company
              ? '<label class="checkbox"><input type="checkbox" name="follow" ' +
                (b.follow ? 'checked' : '') +
                '>跟进这份名单的更新</label>'
              : ''),
          '开始核对',
          async f => {
            await cmd('configure', { ...b, ...Object.fromEntries(f), follow: f.has('follow') });
            await api('org/run', { bookId: b.id });
            go({ ...base, node: activeNode?.id, tab: 'review' });
          }
        );
        return;
      }
      if (!classic && action === 'configure') {
        const { items: sources } = await api('org/sources');
        if (!live()) return;
        modal(
          '名单来源',
          '<p class="org-note">选一份专门记录人员或分工的资料。已有来源时，可按当前设置核对新版。需要人工确认的差异会进入「待核对」。</p>' +
            select(
              '名单资料',
              'sourceId',
              b.sourceId,
              opts(sources.filter(v => ['manual', 'document'].includes(v.kind))),
              { empty: '选择已有资料', required: true }
            ) +
            details(
              '表格范围和更新设置',
              '<div class="fields">' +
                field('工作表 ID', 'sheet', b.sheet || '', {
                  help: '表格链接里 sheet= 后的值。文档可留空。',
                }) +
                field('单元格范围', 'range', b.range || '', {
                  help: '例如 G2:J30。留空使用所选工作表。',
                }) +
                (!company
                  ? '<label class="checkbox"><input type="checkbox" name="follow" ' +
                    (b.follow ? 'checked' : '') +
                    '>跟进这份名单的更新</label>'
                  : '') +
                '</div>'
            ),
          '开始核对',
          async f => {
            const sourceId = f.get('sourceId'),
              sheet = f.get('sheet').trim(),
              range = f.get('range').trim().toUpperCase(),
              follow = f.has('follow');
            if (
              sourceId !== b.sourceId ||
              sheet !== (b.sheet || '') ||
              range !== (b.range || '') ||
              follow !== Boolean(b.follow)
            ) {
              await cmd('configure', { ...b, sourceId, sheet, range, follow });
            }
            await api('org/run', { bookId: b.id });
            go({ ...base, node: activeNode?.id, tab: 'review' });
          }
        );
        return;
      }
      if (action === 'create' || action === 'configure') {
        const existing = action === 'configure' ? b : null;
        const [sourceData, options] = await Promise.all([
          api('org/sources'),
          integrated ? api('org/options') : { ontologies: [], projects: [] },
        ]);
        if (!live()) return;
        const sourceList = sourceData.items.map(s => [s.id, s.title]);
        modal(
          existing ? '名册设置' : type === 'company' ? '新建公司组织名册' : '新建项目分工',
          field('名称', 'name', existing?.name || '', { required: true }) +
            select(
              '用于核对分工的资料',
              'sourceId',
              existing?.sourceId,
              sourceList.filter(([id]) =>
                sourceData.items.some(v => v.id === id && ['manual', 'document'].includes(v.kind))
              ),
              { empty: '手工维护' }
            ) +
            field('工作表 ID', 'sheet', existing?.sheet || '', {
              help: '表格链接里 sheet= 后的值。文档可留空。',
            }) +
            field('原格范围', 'range', existing?.range || '', {
              help: '例如 G2:J30。留空使用所选工作表。',
            }) +
            (integrated
              ? select(
                  '引用分工的本体',
                  'ontologyId',
                  existing?.ontologyId,
                  opts(options.ontologies)
                ) +
                select('对应的工作项目', 'projectId', existing?.projectId, opts(options.projects)) +
                (type === 'project'
                  ? select(
                      '本届活动对象',
                      'ontologyObjectId',
                      existing?.ontologyObjectId,
                      opts(linkedObjects(options.objects, existing?.ontologyId)),
                      { empty: '暂不关联' }
                    )
                  : '')
              : '') +
            '<fieldset class="org-source-picker"><legend>使用这份名册的业务资料</legend><label class="field"><span>搜索资料（可多选）</span><input type="search" data-org-source-search placeholder="输入资料名称"></label>' +
            '<div class="org-source-options">' +
            sourceList
              .map(
                ([id, title]) =>
                  '<label class="checkbox"><input type="checkbox" name="knowledgeSourceIds" value="' +
                  e(id) +
                  '" ' +
                  (existing?.knowledgeSourceIds?.includes(id) ? 'checked' : '') +
                  '>' +
                  e(title) +
                  '</label>'
              )
              .join('') +
            '</div><p data-org-source-empty hidden>没有匹配的资料</p><div data-org-source-selected></div></fieldset>' +
            (type === 'project'
              ? '<label class="checkbox"><input type="checkbox" name="follow" ' +
                (existing?.follow ? 'checked' : '') +
                '>跟进原表的后续版本</label><p class="small muted" data-follow-help></p>'
              : ''),
          '保存',
          async f => {
            const v = Object.fromEntries(f),
              follow = f.has('follow');
            const followFromSnapshot =
              follow && canUseCurrent(v) ? data.followSource.snapshotId : undefined;
            const res = await cmd(existing ? 'configure' : 'create', {
              ...v,
              type,
              ontologyId: integrated ? v.ontologyId : existing?.ontologyId,
              projectId: integrated ? v.projectId : existing?.projectId,
              follow,
              followFromSnapshot,
              knowledgeSourceIds: f.getAll('knowledgeSourceIds'),
            });
            go({ type, bookId: res.bookId });
          }
        );
        function canUseCurrent(v) {
          return (
            existing &&
            data.followSource &&
            !data.followSource.confirmed &&
            roles.some(r => r.kind === 'duty') &&
            v.sourceId === existing.sourceId &&
            (v.sheet || '').trim() === existing.sheet &&
            (v.range || '').trim().toUpperCase() === existing.range
          );
        }
        const help = dialog.querySelector('[data-follow-help]');
        if (help) {
          const explain = () => {
            const f = new FormData(dialog.querySelector('form'));
            help.textContent =
              data.followSource?.confirmed &&
              existing?.sourceId === f.get('sourceId') &&
              existing.sheet === f.get('sheet') &&
              existing.range === f.get('range')
                ? '已确认这份来源。收到新版后会核对所选范围，人工维护的名单会先请你确认。'
                : canUseCurrent(Object.fromEntries(f))
                  ? '勾选并保存，即确认以当前名册和当前原表为起点。以后原表换人，手工维护的名单会先请你核对。'
                  : '首次采纳这份来源的分工后，资料中心收到新版时会核对有变化的分工。';
          };
          dialog.addEventListener('input', explain);
          explain();
        }
        const picker = dialog.querySelector('.org-source-picker');
        const query = picker.querySelector('[data-org-source-search]');
        const boxes = [...picker.querySelectorAll('[name="knowledgeSourceIds"]')];
        const selected = picker.querySelector('[data-org-source-selected]');
        function updatePicker() {
          const term = query.value.trim().toLocaleLowerCase();
          for (const box of boxes)
            box.parentElement.hidden = !box.parentElement.textContent
              .toLocaleLowerCase()
              .includes(term);
          picker.querySelector('[data-org-source-empty]').hidden = boxes.some(
            box => !box.parentElement.hidden
          );
          const chosen = boxes.filter(box => box.checked);
          selected.innerHTML =
            '<span role="status">已选 ' +
            chosen.length +
            ' 份</span>' +
            chosen
              .map(
                box =>
                  '<button type="button" class="inline-action" data-remove-source="' +
                  e(box.value) +
                  '" aria-label="移除 ' +
                  e(box.parentElement.textContent) +
                  '">' +
                  e(box.parentElement.textContent) +
                  ' ×</button>'
              )
              .join('');
        }
        query.addEventListener('input', updatePicker);
        picker.addEventListener('change', event => {
          if (event.target.matches('[name="knowledgeSourceIds"]')) updatePicker();
        });
        selected.addEventListener('click', event => {
          const remove = event.target.closest('[data-remove-source]');
          if (!remove) return;
          const box = boxes.find(input => input.value === remove.dataset.removeSource);
          if (box) {
            box.checked = false;
            dirty = true;
            updatePicker();
            query.focus();
          }
        });
        updatePicker();
        const ontology = dialog.querySelector('[name=ontologyId]'),
          activity = dialog.querySelector('[name=ontologyObjectId]');
        if (ontology && activity)
          ontology.addEventListener('change', () => {
            activity.replaceChildren(
              new Option('暂不关联', ''),
              ...linkedObjects(options.objects, ontology.value).map(v => new Option(v.name, v.id))
            );
          });
        return;
      }
      const additions = {
        'add-node': 'node',
        'add-role': 'duty',
        'add-position': 'position',
        'add-appointment': 'appointment',
        'add-membership': 'membership',
      };
      if (additions[action] || action === 'edit') {
        const old = items.find(v => v.id === el.dataset.id);
        el.disabled = true;
        await editEntry(old?.kind || additions[action], old, {
          position: el.dataset.position,
          person: el.dataset.person,
        });
        return;
      }
      if (action === 'end-appointment') {
        const old = items.find(v => v.id === el.dataset.id);
        if (!old || !confirm('结束这段任职？')) return;
        const today = dates.format(new Date());
        if ((old.from || old.confirmedOn) === today) await cmd('archive', { id: old.id });
        else {
          const previousDay = new Date(Date.parse(today + 'T00:00:00Z') - 86400000)
            .toISOString()
            .slice(0, 10);
          await cmd('entry', { ...old, reason: old.decisionReason, to: previousDay });
        }
        go(listRoute);
        return;
      }
      if (action === 'archive') {
        const old = items.find(v => v.id === el.dataset.id);
        if (!confirm('删除「' + old.name + '」并保留历史版本？')) return;
        await cmd('archive', { id: old.id });
        go({ ...base, node: old.parentId });
        return;
      }
      if (action === 'lead-keep' || action === 'lead-accept') {
        const lead = leads.find(i => i.id === el.dataset.id);
        if (action === 'lead-keep') {
          await cmd('resolveLead', { leadId: lead.id, decision: 'keep' });
          if (route.returnReview) go(reviewList);
          else refresh();
          return;
        }
        if (!nodes.length) throw Error('请先在名册中建立这项分工所属的目录');
        const people = await personOptions();
        if (!live()) return;
        modal(
          '从业务资料登记分工',
          '<p>' +
            e(lead.note) +
            '</p>' +
            details('查看原句', '<ul>' + rawLinks(lead.evidence) + '</ul>') +
            field('角色或岗位名称', 'name', '', { required: true }) +
            select('关联的上级', 'parentId', null, teamOptions(nodes), { required: true }) +
            people +
            (type === 'company'
              ? select(
                  '归属类型',
                  'kind',
                  'appointment',
                  [
                    ['appointment', '岗位任职'],
                    ['membership', '成员归属'],
                  ],
                  { required: true }
                ) + field('生效日', 'from', '', { type: 'date', required: true })
              : '') +
            field('核对依据', 'reason', '', { required: true, textarea: true }),
          '确认采纳',
          async f => {
            const v = await cmd('resolveLead', {
              kind: 'duty',
              ...Object.fromEntries(f),
              people: f.getAll('people'),
              leadId: lead.id,
              decision: 'accept',
            });
            go(route.returnReview ? reviewList : { ...base, id: v.itemId });
          },
          route.returnReview ? btn('lead-keep', '保留原值', itemAttr(lead.id)) : ''
        );
        return;
      }
      if (action === 'accept-reviewed') {
        await cmd('acceptReviewed', { jobId: el.dataset.job });
        refresh();
        return;
      }
      if (action === 'keep' || action === 'decide') {
        const j = data.jobs.find(j => j.id === el.dataset.job),
          i = j.items.find(i => i.key === el.dataset.key);
        if (action === 'keep') {
          await cmd('decide', { jobId: j.id, key: i.key, decision: 'keep' });
          if (route.returnReview) go(reviewList);
          else refresh();
          return;
        }
        const prior = i.previous,
          override = !i.people.length || i.unresolved.length;
        const targets = i.chooseTarget
          ? roles.filter(
              r => r.kind === 'duty' && (!i.matchingIds.length || i.matchingIds.includes(r.id))
            )
          : [];
        const targetField = targets.length
          ? select(
              '对应分工',
              'target',
              null,
              [
                ...(i.allowNew ? [['new', '作为新分工登记']] : []),
                ...targets.map(r => [
                  r.id,
                  [...path(r.parentId).map(n => n.name), r.name, r.scope]
                    .filter(Boolean)
                    .join(' / '),
                ]),
              ],
              { empty: '请选择要更新的分工', required: true }
            )
          : '';
        const selector = override ? await personOptions(i.people) : '';
        if (!live()) return;
        modal(
          '核对并采纳',
          '<p>' +
            e(i.role) +
            '　' +
            e(i.scope) +
            '</p>' +
            (prior ? '<p>现有承担人　' + personLinks(prior) + '</p>' : '') +
            '<p>原表名单　' +
            e([...i.persons.map(p => p.name), ...i.unresolved].join('、')) +
            '</p>' +
            targetField +
            selector +
            (type === 'company'
              ? select(
                  '归属类型',
                  'kind',
                  'appointment',
                  [
                    ['appointment', '岗位任职'],
                    ['membership', '成员归属'],
                  ],
                  { required: true }
                ) +
                field('生效日', 'from', '', { type: 'date', required: true }) +
                field('最后有效日', 'to', '', { type: 'date' })
              : '') +
            field('核对依据', 'reason', '', {
              textarea: true,
              required: !!override || !i.verdict.pass || type === 'company',
            }) +
            details('原文', '<ul>' + rawLinks(i.evidence) + '</ul>'),
          '确认采纳',
          async f => {
            const target = targets.find(r => r.id === f.get('target'));
            await cmd('decide', {
              ...Object.fromEntries(f),
              jobId: j.id,
              key: i.key,
              targetId: target?.id,
              separate: f.get('target') === 'new',
              expectedEntryVersion: target?.version || prior?.version,
              decision: 'accept',
              ...(override ? { personIds: f.getAll('people') } : {}),
            });
            go(route.returnReview ? reviewList : { ...base, tab: 'review' });
          },
          route.returnReview
            ? btn('keep', '保留原值', 'data-key="' + e(i.key) + '" data-job="' + e(j.id) + '"')
            : ''
        );
        return;
      }
    } catch (error) {
      report(error, dialog || app);
    } finally {
      el.disabled = false;
    }
  }
  app.addEventListener('click', clicked);
  app.addEventListener('change', changeMemberSelection);
  app.addEventListener('input', memberSearch);
  if (memberTeamFilter?.value) filterMembers();
  else syncMemberSelection();
  filter?.addEventListener('submit', applyFilter);
  dateField?.addEventListener('change', applyFilter);
  knowledge?.addEventListener('toggle', loadKnowledge);
  if (data.jobs?.some(j => j.status === 'running')) timer = setTimeout(refresh, 3000);
  if (route.returnReview) {
    const button = [...app.querySelectorAll('[data-org="decide"],[data-org="lead-accept"]')].find(
      el =>
        route.reviewLead
          ? el.dataset.id === route.reviewLead
          : el.dataset.job === route.reviewJob && el.dataset.key === route.reviewKey
    );
    button?.click();
  }
  cleanup.canLeave = () =>
    !dialog?.open || !dirty || confirm('离开将放弃尚未保存的分工修改，是否继续？');
  return cleanup;
}
