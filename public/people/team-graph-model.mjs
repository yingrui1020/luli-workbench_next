const otherEnd = (claim, id) =>
  claim.fromId === id ? claim.toId : claim.toId === id ? claim.fromId : '';
const pairKey = (...parts) => JSON.stringify(parts);

export function dutyTitle(row) {
  const name = row.kind === 'membership' ? '成员归属' : row.name;
  const parts = name.split(' · ');
  if (!row.scope) return name;
  if (parts.at(-1).trim().toLowerCase() === row.scope.trim().toLowerCase()) parts.pop();
  return [...parts, row.scope].join(' · ');
}

export function contextsForTeam(scopes, claims, id) {
  return scopes.filter(
    s =>
      s.type === 'project' &&
      (s.id === id ||
        s.bindings?.some(binding => binding.objectId === id) ||
        claims.some(c => c.usable && c.claimType === 'relation' && otherEnd(c, s.id) === id))
  );
}

function citedData(data, knowledgeId) {
  const citation = data.knowledge?.find(c => c.id === knowledgeId);
  if (citation) {
    const rows = data.rows.filter(r =>
      citation.refs.some(
        ref => ref.id === r.id && ref.version === r.version && ref.groupVersion === r.groupVersion
      )
    );
    const groups = data.groups.filter(g =>
      rows.some(r => r.group === g.id && r.groupVersion === g.version)
    );
    const ids = new Set(),
      separate = new Set();
    for (const g of groups) {
      if (ids.has(g.id)) separate.add(g.id);
      ids.add(g.id);
    }
    if (!separate.size) return { groups, rows };
    const key = (id, version) => id + '@' + version;
    return {
      groups: groups.map(g =>
        separate.has(g.id)
          ? {
              ...g,
              directoryId: g.id,
              id: key(g.id, g.version),
              ontologyObjectId: null,
              name: g.name + ' · 第 ' + g.version + ' 版',
            }
          : g
      ),
      rows: rows.map(r =>
        separate.has(r.group)
          ? { ...r, directoryGroup: r.group, group: key(r.group, r.groupVersion) }
          : r
      ),
    };
  }
  const conflictingVersions = items => new Set(items.map(item => item.id)).size < items.length;
  if (knowledgeId || conflictingVersions(data.rows) || conflictingVersions(data.groups))
    return { groups: [], rows: [], chooseKnowledge: true };
  return data;
}

export function buildTeamGraph(scope, edition, records, claims, knowledgeId = '') {
  const byId = new Map(records.map(r => [r.id, r])),
    nodes = new Map(),
    edges = [],
    assignments = new Map();
  const shared = new Map(
    records
      .filter(r => r.kind === 'person' && !r.mergedInto)
      .map(r => [r.sharedPersonId || r.id, r.id])
  );
  const dateMode = edition === 'cited' && scope.type === 'project' ? 'cited' : 'current';
  const data =
      dateMode === 'cited'
        ? citedData(scope.cited, knowledgeId)
        : scope.current || { groups: [], rows: [] },
    company = scope.type === 'company';
  const root = scope.id,
    rootRecord = byId.get(scope.objectId || root);
  nodes.set(root, {
    id: root,
    name: rootRecord?.name || scope.name,
    kind: rootRecord?.kind || 'concept',
    objectId: rootRecord?.id,
    typeLabel: company ? '公司名册' : scope.type === 'team' ? '业务团队' : '本届项目',
  });
  const addEdge = (from, to, label, layer, key, extra = {}) => {
    if (from === to || !nodes.has(from) || !nodes.has(to)) return;
    const id = pairKey(layer, from, to, key);
    edges.push({
      id,
      from,
      to,
      label,
      layer,
      record: { id, name: label, relationType: layer },
      ...extra,
    });
  };
  const addObject = r => {
    if (!nodes.has(r.id))
      nodes.set(r.id, {
        id: r.id,
        kind: r.kind,
        name: r.name,
        typeLabel: r.kind === 'person' ? '业务协作人' : '业务团队',
        objectId: r.id,
        ...(r.kind === 'person' && r.sharedPersonId
          ? { person: { id: r.sharedPersonId, name: r.name } }
          : {}),
      });
  };
  if (!company) {
    for (const c of claims) {
      if (c.claimType !== 'relation' || !c.usable || c.organizationHistory) continue;
      const target = byId.get(otherEnd(c, scope.objectId || root));
      if (
        !target ||
        target.mergedInto ||
        target.kind !== (scope.type === 'team' ? 'person' : 'orgUnit')
      )
        continue;
      addObject(target);
      addEdge(root, target.id, c.name, 'business', c.id, { claimId: c.id });
    }
  }
  const groups = new Map(data.groups.map(g => [g.id, g])),
    groupRows = new Map();
  for (const row of data.rows) {
    if (!groups.has(row.group)) continue;
    if (!groupRows.has(row.group)) groupRows.set(row.group, []);
    groupRows.get(row.group).push(row);
  }
  function addGroup(group) {
    if (nodes.has(group.id)) return true;
    if (
      company &&
      group.parentId &&
      (!groups.has(group.parentId) || !addGroup(groups.get(group.parentId)))
    )
      return false;
    const name =
      group.scope && !group.name.includes(group.scope)
        ? group.name + ' · ' + group.scope
        : group.name;
    nodes.set(group.id, {
      ...group,
      name,
      kind: 'orgUnit',
      typeLabel: company ? '公司组织' : '项目分工板块',
      group,
    });
    addEdge(
      (company && group.parentId) || root,
      group.id,
      company ? '组织目录' : '本届分工板块',
      company ? 'company' : 'project',
      group.id,
      { group }
    );
    return true;
  }
  if (company) for (const group of groups.values()) addGroup(group);
  for (const [groupId, rows] of groupRows) {
    const group = groups.get(groupId);
    const match =
      dateMode === 'cited'
        ? { objectId: group.ontologyObjectId }
        : scope.bindings?.find(b => b.group === groupId);
    const target = byId.get(match?.objectId),
      binding = !company && target?.kind === 'orgUnit' && !target.mergedInto ? match : null;
    if (binding && !nodes.has(target.id)) {
      addObject(target);
      addEdge(root, target.id, '本届分工板块', 'project', group.id, { group });
    }
    for (const row of rows) {
      const bound = binding && (!binding.roleScope || row.scope === binding.roleScope);
      const parent = bound ? binding.objectId : groupId;
      if (!bound && !addGroup(group)) continue;
      const team = nodes.get(parent);
      team.group = group;
      if (!assignments.has(parent)) assignments.set(parent, []);
      assignments.get(parent).push(row);
      for (const p of row.people) {
        const id = shared.get(p.id) || 'directory-person:' + p.id;
        if (!nodes.has(id))
          nodes.set(id, {
            id,
            kind: 'person',
            name: p.label || p.name,
            typeLabel: '人员',
            person: p,
          });
        else if (!nodes.get(id).person) nodes.get(id).person = p;
        const label = (row.kind === 'appointment' ? '岗位任职 · ' : '') + dutyTitle(row);
        addEdge(
          parent,
          id,
          label,
          company ? 'company' : 'project',
          pairKey(row.bookId, row.id, row.version),
          { row, personId: p.id }
        );
      }
    }
  }
  return {
    root,
    scope,
    edition: dateMode,
    nodes,
    edges,
    assignments,
    chooseKnowledge: !!data.chooseKnowledge,
  };
}

export function teamPeople(graph, id) {
  const people = new Map();
  for (const edge of graph.edges)
    if (edge.from === id && edge.personId) people.set(edge.to, graph.nodes.get(edge.to));
  return [...people.values()];
}
export function companyTerms(scopes, personId) {
  return scopes
    .filter(s => s.type === 'company')
    .flatMap(book =>
      book.current.rows
        .filter(r => r.people.some(p => p.id === personId))
        .map(row => ({
          book,
          row,
          team: book.current.groups.find(g => g.id === row.group)?.name || book.name,
        }))
    );
}

// The two layouts are readings of the same scoped graph. A signature belongs to one duty.
export function teamRows(graph, teamId) {
  const members = new Map();
  for (const edge of graph.edges) {
    if (edge.from !== teamId || !edge.personId || !edge.row) continue;
    if (!members.has(edge.row)) members.set(edge.row, new Map());
    const signer = edge.row.people.find(p => p.id === edge.personId);
    members
      .get(edge.row)
      .set(edge.to, { id: edge.to, name: signer?.label || graph.nodes.get(edge.to).name });
  }
  return (graph.assignments.get(teamId) || []).map(row => ({
    row,
    people: [...(members.get(row)?.values() || [])],
  }));
}

export function peopleInTeams(graph, teams) {
  const byPerson = new Map();
  let signatures = 0;
  for (const team of new Set(teams))
    for (const { people } of teamRows(graph, team))
      for (const p of people) {
        if (!byPerson.has(p.id)) byPerson.set(p.id, new Set());
        byPerson.get(p.id).add(team);
        signatures++;
      }
  return {
    byPerson,
    signatures,
    across: [...byPerson.keys()].filter(id => byPerson.get(id).size > 1),
  };
}

export function focusTeams(graph, ids) {
  if (!ids.length) return graph;
  const teams = new Set(ids.filter(id => graph.nodes.get(id)?.kind === 'orgUnit'));
  const edges = graph.edges.filter(
    edge =>
      (edge.from === graph.root && teams.has(edge.to)) || (teams.has(edge.from) && edge.personId)
  );
  const visible = new Set([graph.root, ...edges.flatMap(edge => [edge.from, edge.to])]);
  return {
    ...graph,
    nodes: new Map([...graph.nodes].filter(([id]) => visible.has(id))),
    edges,
    assignments: new Map([...graph.assignments].filter(([team]) => teams.has(team))),
  };
}

export function projectExampleKnowledge(graph, claims) {
  const examples = graph.scope.comparison?.knowledge || [];
  const usable = claims.filter(
    c => c.usable && !c.organizationHistory && (!c.answerPolicy || c.answerPolicy === 'usable')
  );
  const nearby = new Set(
    usable
      .filter(c => c.claimType === 'relation')
      .map(c => otherEnd(c, graph.root))
      .filter(Boolean)
  );
  return examples.flatMap(id => {
    const claim = usable.find(c => c.id === id);
    return claim && (otherEnd(claim, graph.root) || nearby.has(claim.objectId)) ? [claim] : [];
  });
}

export const currentKnowledge = c =>
  c.usable && !c.organizationHistory && (!c.answerPolicy || c.answerPolicy === 'usable');

// Join the native exploration graph by record ID. Roster-only branches keep their own evidence and line style.
export function overlayProjectKnowledge(graph, business, claims) {
  const byId = new Map(business.nodes.map(node => [node.id, node])),
    adjacent = new Map();
  for (const edge of business.edges) {
    if (
      !currentKnowledge(edge.record) ||
      !['assignment', 'relation'].includes(edge.record.claimType)
    )
      continue;
    for (const id of [edge.from, edge.to]) {
      if (!adjacent.has(id)) adjacent.set(id, []);
      adjacent.get(id).push(edge);
    }
  }
  const included = new Set([graph.root]),
    relations = new Map();
  for (const id of included)
    for (const edge of adjacent.get(id) || []) {
      included.add(edge.from);
      included.add(edge.to);
      relations.set(edge.id, { ...edge, layer: 'business', claimId: edge.record.id });
    }
  const nodes = new Map(
    [...graph.nodes].filter(([id, n]) => included.has(id) || n.group || n.person || !n.objectId)
  );
  for (const id of included) {
    const record = byId.get(id);
    if (!record) continue;
    const existing = nodes.get(id);
    nodes.set(id, {
      ...existing,
      id,
      name: record.name,
      kind: record.kind,
      objectId: id,
      typeLabel:
        existing?.typeLabel ||
        { person: '业务协作人', orgUnit: '业务团队' }[record.kind] ||
        '业务对象',
      ...(record.sharedPersonId
        ? { person: { id: record.sharedPersonId, name: record.name } }
        : {}),
    });
  }
  const facts = new Map();
  for (const claim of claims)
    if (currentKnowledge(claim) && claim.claimType === 'fact' && included.has(claim.objectId)) {
      if (!facts.has(claim.objectId)) facts.set(claim.objectId, []);
      facts.get(claim.objectId).push(claim);
    }
  return {
    ...graph,
    nodes,
    edges: [...relations.values(), ...graph.edges.filter(edge => edge.layer !== 'business')],
    facts,
  };
}
