// A read model. People, duties and their editions always come from the directory.
import {
  organizationBooksFor,
  organizationHistoryFor,
  organizationPolicy,
  businessStructure,
  inDutyPeriod,
  directoryBooks,
  claimDirectoryScope,
} from './organization-scope.mjs';
import { SYSTEM_KINDS } from '../workbench/knowledge/knowledge-model.mjs';
import { rosterNames } from './organization-reading.mjs';

export const activityObject = r =>
  r && !r.mergedInto && ![...SYSTEM_KINDS, 'person', 'role', 'orgUnit'].includes(r.kind);
export const businessTeam = r => r?.kind === 'orgUnit' && !r.mergedInto;
const roleKinds = new Set(['duty', 'membership', 'appointment']);
const group = (v, b) => ({
  id: v.id,
  name: v.name,
  bookId: b.id,
  parentId: v.parentId,
  version: v.version,
  scope: v.scope || '',
  ontologyObjectId: v.ontologyObjectId || null,
});
function duty(v, persons) {
  return {
    id: v.id,
    bookId: v.bookId,
    group: v.parentId,
    version: v.version,
    kind: v.kind,
    name: v.name,
    scope: v.scope || '',
    from: v.from,
    to: v.to,
    unresolved: v.unresolved?.length || 0,
    people: persons.map(p => ({
      id: p.id,
      name: p.name,
      label: p.sourceName || v.sourceLabels?.find(label => label.id === p.id)?.name || p.name,
    })),
    cells: (v.evidence || []).map(({ sourceId, snapshotId, blockId, cell }) => ({
      sourceId,
      snapshotId,
      blockId,
      cell,
    })),
  };
}
export function directoryGraphScopes(
  directory,
  {
    ontology,
    objects,
    citations = [],
    citedOnly = false,
    binding = {},
    day = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date()),
  }
) {
  const byId = new Map(objects.map(o => [o.id, o])),
    books = directoryBooks(directory.books(), { ...binding, ontologyId: ontology }),
    scopes = [];
  for (const b of books) {
    const project = b.ontologyObjectId;
    if (b.type === 'project' && !activityObject(byId.get(project))) continue;
    const citedIds = citedOnly
      ? new Set(
          citations
            .flatMap(c => c.refs)
            .filter(r => r.bookId === b.id)
            .flatMap(r => [r.id, r.teamRef?.id])
        )
      : null;
    if (citedIds && !citedIds.size) continue;
    const entries = directory.currentItems(b).filter(v => !citedIds || citedIds.has(v.id));
    const citedNames = rosterNames(directory, b);
    const current = {
      groups: entries.filter(v => v.kind === 'node').map(v => group(v, b)),
      rows: entries
        .filter(v => roleKinds.has(v.kind) && inDutyPeriod(v, day))
        .map(v => duty(v, directory.personLabels(v))),
    };
    const cited = { groups: [], rows: [], knowledge: [] },
      seenRows = new Set(),
      seenGroups = new Set();
    for (const claim of citations) {
      const refs = claim.refs.filter(ref => ref.bookId === b.id);
      if (
        !refs.length ||
        !organizationBooksFor(books, { ...claim, ontologyId: ontology }).some(
          book => book.id === b.id
        )
      )
        continue;
      const verified = [];
      for (const ref of refs) {
        if (!ref.teamRef) continue;
        const item = directory.edition(b, ref.id, ref.version);
        if (!item || item.archived || !roleKinds.has(item.kind) || item.parentId !== ref.teamRef.id)
          continue;
        const parent = directory.edition(b, item.parentId, ref.teamRef.version);
        if (!parent || parent.archived || parent.kind !== 'node') continue;
        const key = JSON.stringify([parent.id, parent.version]),
          rowKey = JSON.stringify([item.id, item.version, key]);
        if (!seenGroups.has(key)) {
          cited.groups.push(group(parent, b));
          seenGroups.add(key);
        }
        if (!seenRows.has(rowKey)) {
          cited.rows.push({
            ...duty(item, citedNames(item, item.peopleAtSave || directory.personLabels(item))),
            groupVersion: parent.version,
          });
          seenRows.add(rowKey);
        }
        verified.push({ id: item.id, version: item.version, groupVersion: parent.version });
      }
      if (verified.length) cited.knowledge.push({ id: claim.id, name: claim.name, refs: verified });
    }
    const bindings = current.groups
      .filter(g => businessTeam(byId.get(g.ontologyObjectId)))
      .map(g => ({ group: g.id, objectId: g.ontologyObjectId }));
    scopes.push({
      id: b.type === 'company' ? b.id : project,
      bookId: b.id,
      type: b.type,
      name: b.name,
      version: b.version,
      current,
      cited,
      bindings,
    });
  }
  return scopes;
}

export function organizationGraphInput(data, ontology, binding = {}) {
  const objects = data.records
    .filter(r => activityObject(r) || businessTeam(r))
    .map(({ id, kind }) => ({ id, kind }));
  const citations = data.claims
    .filter(c => (c.usable || c.currentDutyChanged) && c.organizationRefs?.length)
    .map(c => ({ id: c.id, name: c.name, ...claimDirectoryScope(c), refs: c.organizationRefs }));
  return { ontology, objects, citations, binding };
}

export function organizationReading(data, books, ontologyId) {
  const policy = organizationPolicy(ontologyId, books, data.sources, data.claims);
  if (!policy.organizationManaged) return { ...data, ...policy };
  const history = new Map();
  for (const c of data.claims) {
    const kind = organizationHistoryFor(books, c);
    if (kind) history.set(c.id, kind);
  }
  const project = c =>
    history.has(c.id) ? { ...c, usable: false, organizationHistory: history.get(c.id) } : c;
  const amendType = t => (policy.allOrganizationManaged ? businessStructure(t) : t);
  const organizationClaimIds = data.claims
    .filter(
      c =>
        c.usable &&
        !history.has(c.id) &&
        organizationBooksFor(books, { ...claimDirectoryScope(c), ontologyId }).length
    )
    .map(c => c.id);
  return {
    ...data,
    ...policy,
    organizationClaimIds,
    types: data.types.map(amendType),
    claims: data.claims.map(project),
    records: data.records.map(r => (r.kind === 'type' ? amendType(r) : project(r))),
  };
}
