import { digest } from '../../shared/storage-utils.mjs';

export function catalogAuthority(store, registry) {
  const entries = store
    .sources()
    .filter(source => registry.inScope(source.id))
    .map(source => ({
      source,
      materialId: store.materialId(source.id),
      versions: store.versions(source.id),
    }));
  const sourceIds = new Set(entries.map(e => e.source.id));
  const aliases = store.db
    .prepare('SELECT id,source_id AS sourceId FROM source_aliases ORDER BY id')
    .all()
    .filter(row => sourceIds.has(row.sourceId));
  const cursor = Number(
    store.db.prepare('SELECT COALESCE(MAX(sequence),0) AS n FROM catalog_changes').get().n
  );
  const mapping = entries.map(e => [
    e.source.id,
    e.materialId,
    e.source.snapshotId,
    e.versions.map(v => v.snapshotId),
  ]);
  return { cursor, entries, aliases, batch: digest([cursor, mapping, aliases]) };
}
