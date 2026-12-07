export const GRAPH_KINDS = ['concept', 'role', 'person'];

// Visibility never invents shortcuts through a hidden node.
export function buildGraph(
  records,
  { focus = '', depth = 1, people = false, kinds, scope = '' } = {}
) {
  const allowed = new Set(kinds ?? GRAPH_KINDS.filter(kind => people || kind !== 'person'));
  const nodes = records.filter(r => GRAPH_KINDS.includes(r.kind)),
    ids = new Set(nodes.map(n => n.id));
  let edges = records
    .filter(r => r.kind === 'relation' || r.kind === 'assignment')
    .map(r => ({
      id: r.id,
      from: r.kind === 'assignment' ? r.roleId : r.fromId,
      to: r.kind === 'assignment' ? r.personId : r.toId,
      label: r.kind === 'assignment' ? '由其承担' : r.name,
      record: r,
    }))
    .filter(e => ids.has(e.from) && ids.has(e.to) && (!scope || e.record.scope === scope));
  let visible = new Set(
    nodes
      .filter(n => n.kind !== 'person' || edges.some(e => e.from === n.id || e.to === n.id))
      .map(n => n.id)
  );
  if (focus && visible.has(focus)) {
    visible = new Set([focus]);
    let frontier = new Set([focus]);
    for (let i = 0; i < depth; i++) {
      const next = new Set();
      for (const e of edges) {
        if (frontier.has(e.from)) next.add(e.to);
        if (frontier.has(e.to)) next.add(e.from);
      }
      for (const id of next) visible.add(id);
      frontier = next;
    }
  }
  const shown = nodes.filter(n => visible.has(n.id) && allowed.has(n.kind)),
    shownIds = new Set(shown.map(n => n.id));
  edges = edges.filter(e => shownIds.has(e.from) && shownIds.has(e.to));
  return { nodes: shown, edges };
}

// All cancellation paths use this contract, including the lookup, canvas and Escape.
export function reduceGraphView(view, action) {
  const emphasis = Array.isArray(view.emphasis)
    ? view.emphasis
    : typeof view.emphasis === 'string'
      ? view.emphasis.split(',')
      : [];
  const next = {
    focus: '',
    selected: '',
    depth: 1,
    ...view,
    kinds: [...(view.kinds ?? GRAPH_KINDS)],
    emphasis: GRAPH_KINDS.filter(kind => emphasis.includes(kind)),
  };
  if (action.type === 'overview' || action.type === 'reset') {
    next.focus = '';
    next.selected = '';
    if (action.type === 'reset') {
      next.kinds = [...GRAPH_KINDS];
      next.emphasis = [];
    }
  } else if (action.type === 'select') {
    if (!action.id || action.id === next.selected)
      return reduceGraphView(next, { type: 'overview' });
    next.selected = action.id;
    if (action.outside) next.focus = '';
  } else if (action.type === 'focus') {
    if (!action.id || action.id === next.focus) return reduceGraphView(next, { type: 'overview' });
    next.focus = action.id;
    next.selected = action.id;
  } else if (action.type === 'emphasize') {
    const kinds = action.kinds ?? (action.kind ? [action.kind] : []);
    next.emphasis = GRAPH_KINDS.filter(kind => kinds.includes(kind));
  } else if (action.type === 'kinds') {
    next.kinds = GRAPH_KINDS.filter(kind => action.kinds.includes(kind));
    if (action.hiddenIds?.includes(next.focus)) next.focus = '';
    if (action.hiddenIds?.includes(next.selected)) next.selected = '';
  } else if (action.type === 'depth') next.depth = action.depth === 2 ? 2 : 1;
  return next;
}
