import { materialKind } from '../store/material-library.mjs';
import { materialTime, recordId } from '../../shared/material-record.mjs';
import { AppError } from '../../shared/storage-utils.mjs';
import { MATERIAL_KINDS } from '../../shared/material-kinds.mjs';

/** Read saved versions inside the material service. Only returned rows need full metadata. */
export class SavedVersionSelection {
  constructor(catalog) {
    this.catalog = catalog;
    const db = catalog.store.db;
    // Older source rows can derive their kind from the URL or chat ID.
    db.function('selection_kind', { deterministic: true }, (kind, url, chatId) =>
      materialKind({ kind, url, chatId })
    );
    const type =
      "selection_kind(json_extract(s.payload,'$.kind'),json_extract(s.payload,'$.url'),json_extract(s.payload,'$.chatId'))";
    const scope = '($scope IS NULL OR s.id IN (SELECT value FROM json_each($scope)))';
    this.counts =
      db.prepare(`SELECT ${type} kind, sum((SELECT count(*) FROM source_versions WHERE source_id=s.id)) n
      FROM sources s WHERE ${scope} GROUP BY kind`);
    const filters = `${scope} AND ($kind='all' OR ${type}=$kind)`;
    const columns =
      'v.source_id AS sourceId,v.snapshot_id AS snapshotId,v.captured_at AS capturedAt';
    this.list = db.prepare(
      `SELECT ${columns} FROM source_versions v JOIN sources s ON s.id=v.source_id WHERE ${filters}`
    );
    // Drive this join from the requested pairs so SQLite looks up their composite primary keys.
    this.batch =
      db.prepare(`SELECT ${columns} FROM json_each($pairs) p CROSS JOIN source_versions v CROSS JOIN sources s
      WHERE v.source_id=json_extract(p.value,'$[0]') AND v.snapshot_id=json_extract(p.value,'$[1]') AND s.id=v.source_id AND ${filters}`);
  }

  page(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input))
      throw new AppError('资料筛选无效');
    const { kind = 'all', q = '', ids } = input;
    if (
      (kind !== 'all' && !Object.hasOwn(MATERIAL_KINDS, kind)) ||
      typeof q !== 'string' ||
      q.length > 300 ||
      (ids !== undefined && (!Array.isArray(ids) || ids.some(id => typeof id !== 'string')))
    )
      throw new AppError('资料筛选无效');
    const offset = Math.max(0, Math.trunc(Number(input.offset)) || 0);
    const limit = Math.min(100, Math.max(1, Math.trunc(Number(input.limit)) || 20));
    const { store, registry } = this.catalog,
      active = registry.activeScope();
    const scope = active ? JSON.stringify(active.sourceIds) : null;
    const counts = Object.fromEntries(Object.keys(MATERIAL_KINDS).map(key => [key, 0]));
    for (const { kind, n } of this.counts.iterate({ scope }))
      if (Object.hasOwn(counts, kind)) counts[kind] = n;

    let rows;
    if (ids === undefined) rows = this.list.iterate({ scope, kind });
    else {
      const pairs = [];
      for (const id of new Set(ids)) {
        const split = id.lastIndexOf('~');
        if (split > 0) pairs.push([id.slice(0, split), id.slice(split + 1)]);
      }
      rows = this.batch.iterate({ pairs: JSON.stringify(pairs), scope, kind });
    }
    const sources = new Map();
    function sourceFor(id) {
      if (!sources.has(id)) sources.set(id, store.getSource(id));
      return sources.get(id);
    }
    const needle = q.toLowerCase(),
      matches = [];
    for (const row of rows) {
      if (
        needle &&
        !this.catalog.selectionText(sourceFor(row.sourceId), row.snapshotId).includes(needle)
      )
        continue;
      const captured =
        row.capturedAt ||
        store.readSnapshot(row.snapshotId).source?.capturedAt ||
        sourceFor(row.sourceId).capturedAt;
      matches.push({
        ...row,
        id: recordId(row.sourceId, row.snapshotId),
        time: materialTime(captured) || 0,
      });
    }
    matches.sort((a, b) => b.time - a.time || a.id.localeCompare(b.id));
    const items = matches
      .slice(offset, offset + limit)
      .map(row => this.catalog.selectionItem(sourceFor(row.sourceId), row.snapshotId));
    return {
      counts,
      items,
      total: matches.length,
      offset,
      nextOffset: offset + limit < matches.length ? offset + limit : null,
    };
  }
}
