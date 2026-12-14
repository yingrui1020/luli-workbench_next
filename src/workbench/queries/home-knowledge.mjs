import { assessedClaims } from '../knowledge/ontology-governance.mjs';
import { dateInZone } from '../knowledge/knowledge-model.mjs';

// Keep only counts for the last version. Agent progress does not change this calendar.
const calendars = new WeakMap();
const empty = () => ({ fact: 0, relation: 0, usable: 0, pending: 0 });
function add(target, counts) {
  for (const key of ['fact', 'relation', 'usable', 'pending']) target[key] += counts[key];
}

function calendar(store, ontologyId, now, revision) {
  const cached = calendars.get(store);
  const key = revision == null ? null : JSON.stringify([ontologyId, dateInZone(now), revision]);
  if (key && cached?.key === key && cached.snapshot === store.snapshot) return cached;

  const days = new Map();
  let undated = 0;
  if (store.snapshot.records.some(r => r.kind === 'claim' && r.ontologyId === ontologyId)) {
    const claims = assessedClaims(store, { ontologyId, projectId: 'all', includeAll: true, now });
    // IDs may be reused after a rebuild. Edits and extra citations are not new publications.
    const dates = new Map();
    for (const row of store.db
      .prepare(
        `
      SELECT record_id, min(created_at) AS first_at FROM audit
      WHERE generation > coalesce((SELECT max(generation) FROM audit
        WHERE action='reset-ontology' AND record_id=?), -1)
      GROUP BY record_id`
      )
      .iterate(ontologyId)) {
      dates.set(row.record_id, row.first_at);
    }
    for (const claim of claims) {
      const time = Date.parse(dates.get(claim.id));
      if (!Number.isFinite(time)) {
        undated++;
        continue;
      }
      const day = dateInZone(new Date(time));
      const item = days.get(day) || empty();
      item[
        claim.claimType === 'relation' || claim.claimType === 'assignment' ? 'relation' : 'fact'
      ]++;
      item[claim.usable && claim.answerPolicy === 'usable' ? 'usable' : 'pending']++;
      days.set(day, item);
    }
  }
  const result = { key, snapshot: store.snapshot, days, undated };
  if (key) calendars.set(store, result);
  return result;
}

export function homeKnowledge(store, ontology, dates, range, now, revision) {
  if (!ontology) return null;
  const { days, undated } = calendar(store, ontology.id, now, revision);
  const totals = empty();
  for (const [date, counts] of days) {
    if (date < dates[0]) add(totals, counts);
  }
  let added = 0;
  const rows = dates.map(date => {
    const counts = days.get(date) || empty();
    add(totals, counts);
    const value = counts.fact + counts.relation;
    if (date >= range.start) added += value;
    return { date, ...counts, added: value, total: totals.fact + totals.relation };
  });
  return {
    ontologyId: ontology.id,
    name: ontology.name,
    undated,
    rows,
    totals: { ...totals, total: totals.fact + totals.relation, added },
  };
}
