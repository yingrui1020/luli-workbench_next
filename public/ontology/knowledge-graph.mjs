export function buildKnowledgeGraph(
  records,
  claims,
  { kinds, projectId = 'all', focus = '', depth = 1, orgUnitId = '', showIsolated = false } = {}
) {
  const types = records.filter(record => record.kind === 'type'),
    allowed = new Set(kinds || types.map(type => type.typeKey));
  const nodes = records
    .filter(record => types.some(type => type.typeKey === record.kind) && !record.mergedInto)
    .map(record => ({
      ...record,
      shape: types.find(type => type.typeKey === record.kind)?.shape || 'round-rectangle',
    }));
  const ids = new Set(nodes.map(record => record.id)),
    name = id => nodes.find(record => record.id === id)?.name || '';
  let edges = claims
    .filter(
      claim =>
        claim.usable &&
        (projectId === 'all' || (claim.projectId || null) === projectId) &&
        (!orgUnitId || claim.orgUnitId === orgUnitId || claim.scope?.orgUnitId === orgUnitId)
    )
    .flatMap(claim => {
      if (claim.claimType === 'assignment')
        return [
          {
            id: claim.id + '-person',
            from: claim.personId,
            to: claim.roleId,
            label: `承担 · ${name(claim.orgUnitId)}`,
            record: claim,
          },
          {
            id: claim.id + '-unit',
            from: claim.roleId,
            to: claim.orgUnitId,
            label: '任职范围',
            record: claim,
          },
        ];
      if (claim.claimType === 'relation')
        return [
          {
            id: claim.id,
            from: claim.fromId,
            to: claim.toId,
            label:
              types
                .find(
                  type => type.typeKey === nodes.find(record => record.id === claim.fromId)?.kind
                )
                ?.relations?.find(relation => relation.key === claim.relationType)?.label ||
              claim.name,
            record: claim,
          },
        ];
      return [];
    })
    .filter(edge => ids.has(edge.from) && ids.has(edge.to));
  let visible = ids;
  if (focus && ids.has(focus)) {
    visible = new Set([focus]);
    let frontier = new Set([focus]);
    for (let hop = 0; hop < depth; hop++) {
      const next = new Set();
      for (const edge of edges) {
        if (frontier.has(edge.from)) next.add(edge.to);
        if (frontier.has(edge.to)) next.add(edge.from);
      }
      for (const id of next) visible.add(id);
      frontier = next;
    }
  }
  // Connectedness is scoped to evidence, before type switches hide an endpoint.
  // Hiding one type must not hide a related object of another enabled type.
  const connected = new Set(edges.flatMap(edge => [edge.from, edge.to]));
  const candidates = nodes.filter(node => visible.has(node.id) && allowed.has(node.kind));
  const unconnected = candidates.filter(node => !connected.has(node.id));
  const shown = candidates.filter(
      node => showIsolated || connected.has(node.id) || node.id === focus
    ),
    shownIds = new Set(shown.map(node => node.id));
  const shownEdges = edges.filter(edge => shownIds.has(edge.from) && shownIds.has(edge.to));
  return {
    nodes: shown,
    edges: shownEdges,
    unconnectedCount: unconnected.length,
    hiddenUnconnectedCount: unconnected.filter(node => !shownIds.has(node.id)).length,
    relationshipCount: new Set(shownEdges.map(edge => edge.record.id)).size,
  };
}

export function buildExplorationGraph(records, claims, config = {}) {
  const all = buildKnowledgeGraph(records, claims, { showIsolated: true }),
    ids = config.mode === 'local' ? new Set(config.ids || []) : null;
  const allowed = new Set(config.kinds || all.nodes.map(n => n.kind));
  const candidateEdges = all.edges.filter(
    edge =>
      !config.relation ||
      config.relation === 'all' ||
      (config.relation === 'assignment'
        ? edge.record.claimType === 'assignment'
        : edge.record.relationType === config.relation)
  );
  const connected = new Set(candidateEdges.flatMap(edge => [edge.from, edge.to]));
  const candidates = all.nodes.filter(n => allowed.has(n.kind) && (!ids || ids.has(n.id)));
  const nodes = candidates.filter(n => ids || config.showIsolated || connected.has(n.id)),
    visible = new Set(nodes.map(n => n.id));
  const edges = candidateEdges.filter(edge => visible.has(edge.from) && visible.has(edge.to));
  // Each line retains its evidence record; assignment segments share the same record ID.
  return {
    nodes,
    edges,
    relationshipCount: new Set(edges.map(edge => edge.record.id)).size,
    hiddenUnconnectedCount: candidates.length - nodes.length,
  };
}

export function explorationNeighbors(records, claims, seeds, visible = []) {
  const graph = buildKnowledgeGraph(records, claims, { showIsolated: true }),
    from = new Set(seeds),
    shown = new Set(visible),
    byId = new Map(graph.nodes.map(n => [n.id, n]));
  const groups = new Map();
  for (const edge of graph.edges) {
    if (!from.has(edge.from) && !from.has(edge.to)) continue;
    const kind = edge.record.claimType === 'assignment' ? 'assignment' : edge.record.relationType;
    if (!groups.has(kind))
      groups.set(kind, {
        key: kind,
        label: kind === 'assignment' ? '人员任职' : edge.label,
        ids: new Set(),
      });
    // An assignment is one three-party fact. Include its organization/role/person together.
    const endpoints =
      edge.record.claimType === 'assignment'
        ? [edge.record.personId, edge.record.roleId, edge.record.orgUnitId]
        : [edge.from, edge.to];
    for (const id of endpoints) if (!from.has(id) && byId.has(id)) groups.get(kind).ids.add(id);
  }
  return [...groups.values()].map(g => ({
    ...g,
    objects: [...g.ids].map(id => byId.get(id)),
    ids: [...g.ids],
    newIds: [...g.ids].filter(id => !shown.has(id)),
  }));
}
