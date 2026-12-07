import { AppError } from '../../shared/storage-utils.mjs';

export function initializeChanges(db) {
  db.exec(
    'CREATE TABLE IF NOT EXISTS catalog_options(key TEXT PRIMARY KEY,payload TEXT NOT NULL);'
  );
  db.exec(`CREATE TABLE IF NOT EXISTS catalog_changes(
    sequence INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL,
    object_id TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL
  );`);
}

// Call inside the domain transaction: a visible change always has a durable cursor.
export function recordChange(db, kind, objectId, payload = {}) {
  return Number(
    db
      .prepare('INSERT INTO catalog_changes(kind,object_id,payload,created_at) VALUES(?,?,?,?)')
      .run(kind, objectId, JSON.stringify(payload), new Date().toISOString()).lastInsertRowid
  );
}

export function readChanges(db, { after = 0, limit = 100 } = {}) {
  after = Number(after);
  limit = Number(limit);
  if (
    !Number.isSafeInteger(after) ||
    after < 0 ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 500
  )
    throw new AppError('变更读取位置或分页大小无效');
  const rows = db
    .prepare('SELECT * FROM catalog_changes WHERE sequence>? ORDER BY sequence LIMIT ?')
    .all(after, limit + 1);
  const items = rows.slice(0, limit).map(row => ({
    sequence: row.sequence,
    kind: row.kind,
    objectId: row.object_id,
    ...JSON.parse(row.payload),
    createdAt: row.created_at,
  }));
  return {
    items,
    after,
    nextAfter: items.at(-1)?.sequence ?? after,
    hasMore: rows.length > limit,
    currentSequence: db.prepare('SELECT COALESCE(MAX(sequence),0) value FROM catalog_changes').get()
      .value,
  };
}
