import { canonical, sha } from '../../shared/storage-utils.mjs';

export function briefId(scope, revision) {
  return 'organization-brief-' + sha(canonical([scope, revision]));
}

export function savedOrganizations(db, sourceId) {
  const rows = db
    .prepare(
      "SELECT payload FROM material_derivations WHERE source_id=? AND kind='organization' ORDER BY rowid DESC"
    )
    .all(sourceId);
  const latest = new Map();
  for (const row of rows) {
    const item = JSON.parse(row.payload),
      key = canonical(item.scope);
    if (!latest.has(key)) latest.set(key, item);
  }
  return latest;
}

export function existingBrief(db, organization, legacy) {
  if (legacy?.summary)
    return {
      ...legacy,
      evidence: (legacy.evidence || []).map(ref => ({
        sourceId: legacy.sourceId,
        snapshotId: legacy.snapshotId,
        ...ref,
      })),
    };
  if (!organization) return null;
  if (organization.brief) return organization.brief;
  const row = db
    .prepare('SELECT payload FROM material_derivations WHERE id=?')
    .get(briefId(organization.scope, organization.revision));
  return row ? JSON.parse(row.payload) : null;
}

export function recordScope(item) {
  if (item.kind === 'chat')
    return item.messageRange?.from && item.messageRange?.to
      ? { sourceId: item.id, kind: 'chat', from: item.messageRange.from, to: item.messageRange.to }
      : null;
  return item.snapshotId
    ? { sourceId: item.id, kind: item.kind, snapshotId: item.snapshotId }
    : null;
}
