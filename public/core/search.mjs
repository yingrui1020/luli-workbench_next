const text = value => String(value || '').toLocaleLowerCase();

// Choose candidates before ranking and limiting, so another view cannot crowd out matches.
export function searchCurrentView(
  data,
  { query = '', view = 'knowledge', review = false, category = '全部', graphNodes = [] } = {}
) {
  const normalized = text(query.trim());
  if (!normalized) return { records: [], total: 0, query: query.trim() };
  const words = [
    ...new Set([normalized, ...normalized.split(/[\s，,？?、]+/).filter(word => word.length > 1)]),
  ];
  const byId = new Map(data.records.map(record => [record.id, record]));
  const assignments = data.records.filter(record => record.kind === 'assignment');
  let candidates;
  if (review)
    candidates = data.proposals
      .filter(p => p.state === 'pending')
      .map(p => ({
        ...p.record,
        id: p.id,
        name: p.title,
        body: [p.record?.body, p.reason].filter(Boolean).join(' '),
        kind: 'proposal',
        proposal: p,
      }));
  else if (view === 'graph') candidates = graphNodes;
  else if (view === 'people')
    candidates = data.records.filter(record => record.kind === 'person' || record.kind === 'role');
  else
    candidates = data.records.filter(
      record => record.kind === 'concept' && (category === '全部' || record.category === category)
    );
  const matches = candidates
    .map(record => {
      const names = [record.name, ...(record.aliases || [])].map(text);
      const duties =
        view === 'people'
          ? assignments
              .filter(a => a.personId === record.id || a.roleId === record.id)
              .flatMap(a => [a.scope, a.timeLabel, a.body, byId.get(a.roleId)?.name])
          : [];
      const body = text([record.body, record.scope, ...duties].join(' '));
      const score = words.reduce(
        (total, word) =>
          total +
          (names.some(name => name === word)
            ? 40
            : names.some(name => name.includes(word))
              ? 20
              : body.includes(word)
                ? 5
                : 0),
        0
      );
      return { record, score };
    })
    .filter(match => match.score)
    .sort((a, b) => b.score - a.score || a.record.name.localeCompare(b.record.name, 'zh'));
  return {
    records: matches.slice(0, 20).map(match => match.record),
    total: matches.length,
    query: query.trim(),
  };
}
