export const otherEnd = (edge, id) => (edge.from === id ? edge.to : edge.from);

// Build the canvas from the same usable evidence segments as the complete graph.
// An assignment is a single fact with two segments and three participating objects.
export function indexExploration(graph) {
  const nodes = new Map(graph.nodes.map(node => [node.id, node]));
  const byPair = new Map();
  const byFact = new Map();
  const factsAt = new Map();
  for (const segment of graph.edges) {
    const { from, to, record } = segment;
    if (!nodes.has(from) || !nodes.has(to)) continue;
    const pair = JSON.stringify(from <= to ? [from, to] : [to, from]);
    let line = byPair.get(pair);
    if (!line) {
      line = { id: pair, from, to, segments: [] };
      byPair.set(pair, line);
    }
    line.segments.push(segment);
    if (!byFact.has(record.id)) byFact.set(record.id, new Set());
    byFact.get(record.id).add(line);
    for (const id of [from, to]) {
      if (!factsAt.has(id)) factsAt.set(id, new Set());
      factsAt.get(id).add(record.id);
    }
  }
  const neighbourhood = new Map();
  for (const id of nodes.keys()) {
    const facts = factsAt.get(id) || new Set();
    const lines = new Set();
    const ids = new Set();
    for (const fact of facts)
      for (const line of byFact.get(fact)) {
        lines.add(line.id);
        ids.add(line.from);
        ids.add(line.to);
      }
    ids.delete(id);
    neighbourhood.set(id, { facts, lines, ids });
  }
  return { nodes, lines: [...byPair.values()], neighbourhood };
}

export function branchContents(root, expanded, added, index) {
  const queue = [...new Set([root, ...added])].filter(id => index.nodes.has(id));
  const ids = new Set(queue),
    edges = new Set(),
    facts = new Set(),
    hubs = new Set(),
    discoveredBy = new Map();
  for (let i = 0; i < queue.length; ++i) {
    const id = queue[i];
    if (!expanded.has(id) || hubs.has(id)) continue;
    hubs.add(id);
    const near = index.neighbourhood.get(id);
    for (const fact of near.facts) facts.add(fact);
    for (const line of near.lines) edges.add(line);
    for (const other of near.ids) {
      if (!ids.has(other)) {
        ids.add(other);
        discoveredBy.set(other, id);
      }
      if (expanded.has(other) && !hubs.has(other)) queue.push(other);
    }
  }
  return { ids, edges, facts, hubs, discoveredBy };
}

export function matchingSegments(line, facts, relation) {
  return line.segments.filter(
    ({ record }) =>
      facts.has(record.id) &&
      (relation === 'all' ||
        (record.claimType === 'assignment'
          ? relation === 'assignment'
          : record.relationType === relation))
  );
}

export function relationCaption(segments) {
  return [
    ...new Set(
      segments
        .map(({ label, record }) =>
          record.claimType === 'relation' && (record.relationType === 'related' || !label)
            ? record.name
            : label
        )
        .filter(Boolean)
    ),
  ].join('、');
}
