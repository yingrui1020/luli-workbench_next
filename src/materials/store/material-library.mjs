import { readFileSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { AppError, sha } from '../../shared/storage-utils.mjs';
import { hashFile } from '../sync/collection-assets.mjs';
import { dictionaryBlock, forwardedMessagesText } from '../../shared/dictionary-evidence.mjs';
import { documentBlockWithAsset } from '../catalog/document-assets.mjs';

const pageNumber = (value, fallback, max) =>
  Math.min(max, Math.max(0, Math.floor(Number(value) || fallback)));
export function materialKind(source) {
  return (
    source.kind ||
    (/\/minutes\//.test(source.url || '')
      ? 'meeting'
      : source.chatId
        ? 'chat'
        : /\/(docx|wiki|sheets)\//.test(source.url || '')
          ? 'document'
          : 'other')
  );
}
export function completeness(coverage) {
  if (!coverage) return 'unknown';
  if (
    coverage.complete === false ||
    coverage.incompleteTables > 0 ||
    coverage.commentsRead?.complete === false ||
    coverage.attachmentsCoverage?.complete === false ||
    Object.values(coverage.unread || {}).some(Boolean) ||
    coverage.media?.saved < coverage.media?.total
  )
    return 'partial';
  return coverage.complete === true ? 'complete' : 'recorded';
}
export function materialText(item) {
  if (typeof item === 'string') return item;
  if (!item || typeof item !== 'object') return '';
  return [
    item.heading,
    item.title,
    item.quote,
    item.quotedText,
    item.text,
    item.text_run?.text,
    typeof item.content === 'string' ? item.content : materialText(item.content),
    ...(item.cells || []).map(materialText),
    ...(item.elements || []).map(materialText),
    ...(item.replies || item.reply_list?.replies || []).map(materialText),
    ...(item.deleted ? [] : [forwardedMessagesText(item.forwardedMessages)]),
  ]
    .filter(v => typeof v === 'string' && v)
    .join('\n');
}
function excerpt(text, query) {
  const lower = text.toLocaleLowerCase(),
    terms = query.toLocaleLowerCase().split(/\s+/).filter(Boolean),
    hits = terms.map(t => lower.indexOf(t)).filter(i => i >= 0),
    at = hits.length ? Math.max(0, Math.min(...hits) - 50) : 0;
  return (at ? '…' : '') + text.slice(at, at + 220) + (text.length > at + 220 ? '…' : '');
}

/** Search index is derived exclusively from immutable local snapshots. */
export class MaterialLibrary {
  constructor(store) {
    this.store = store;
    this.verifiedAssets = new Map();
    store.db.exec(
      'CREATE TABLE IF NOT EXISTS material_indexed(source_id TEXT,snapshot_id TEXT,PRIMARY KEY(source_id,snapshot_id)); CREATE TABLE IF NOT EXISTS material_text(source_id TEXT,snapshot_id TEXT,section TEXT,position INTEGER,block_id TEXT,body TEXT); CREATE INDEX IF NOT EXISTS material_text_version ON material_text(source_id,snapshot_id);'
    );
  }
  index() {
    const db = this.store.db,
      known = db.prepare('SELECT 1 FROM material_indexed WHERE source_id=? AND snapshot_id=?'),
      insert = db.prepare('INSERT INTO material_text VALUES(?,?,?,?,?,?)');
    for (const source of this.store.sources())
      for (const version of this.store.versions(source.id)) {
        if (known.get(source.id, version.snapshotId)) continue;
        const snapshot = this.store.readSnapshot(version.snapshotId);
        db.exec('BEGIN IMMEDIATE');
        try {
          insert.run(
            source.id,
            version.snapshotId,
            'body',
            -1,
            '',
            String(snapshot.source?.title || source.title || '')
          );
          for (const [section, items] of [
            ['body', snapshot.blocks || []],
            ['comments', snapshot.comments || []],
            ['attachments', snapshot.attachments || []],
          ])
            items.forEach((item, index) =>
              insert.run(
                source.id,
                version.snapshotId,
                section,
                index,
                String(item.id || ''),
                materialText(item)
              )
            );
          db.prepare('INSERT INTO material_indexed VALUES(?,?)').run(source.id, version.snapshotId);
          db.exec('COMMIT');
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
      }
  }
  readableSnapshot(source, snapshotId) {
    if (!source || (this.registry && !this.registry.inScope(source.id)))
      throw new AppError('当前没有这份资料的读取资格', 404);
    const snapshot = this.store.readSnapshot(snapshotId);
    return this.registry?.readableSnapshot?.(source, snapshot) ?? snapshot;
  }
  metadata(
    source,
    snapshotId = source.snapshotId,
    snap = snapshotId ? this.readableSnapshot(source, snapshotId) : null
  ) {
    const coverage = snap?.source?.coverage || source.coverage || null;
    const id = this.store.resolveId(source.id);
    const { count, capturedAt } = this.store.db
      .prepare(
        `SELECT count(*) AS count,
      (SELECT captured_at FROM source_versions WHERE source_id=? AND snapshot_id=?) AS capturedAt
      FROM source_versions WHERE source_id=?`
      )
      .get(id, snapshotId ?? null, id);
    return {
      id: source.id,
      title:
        (source.kind === 'manual' && snapshotId === source.snapshotId && source.title) ||
        snap?.source?.title ||
        source.title ||
        '未命名资料',
      kind: materialKind(source),
      url: source.url || '',
      snapshotId: snapshotId || null,
      current: snapshotId === source.snapshotId,
      versionCount: count,
      capturedAt: capturedAt || snap?.source?.capturedAt || source.capturedAt || null,
      publishedAt: snap?.source?.publishedAt || null,
      revisedAt: snap?.source?.revisedAt || null,
      lastCheckedAt: source.lastCheckedAt || null,
      coverage,
      completeness: completeness(coverage),
      status: source.status,
      blocks: snap?.blocks?.length || 0,
      comments: snap?.comments?.length || 0,
      assets: snap?.media?.length || 0,
      collection: source.collection || null,
      lastReadError: source.lastReadError || null,
    };
  }
  list({
    q = '',
    kind = '',
    coverage = '',
    from = '',
    to = '',
    history = false,
    offset = 0,
    limit = 20,
  } = {}) {
    q = String(q).trim();
    if (q.length > 300) throw new AppError('搜索词过长');
    if ((from && !/^\d{4}-\d{2}-\d{2}$/.test(from)) || (to && !/^\d{4}-\d{2}-\d{2}$/.test(to)))
      throw new AppError('日期格式无效');
    this.index();
    const matches = new Map();
    if (q) {
      const terms = q.toLocaleLowerCase().split(/\s+/).filter(Boolean).slice(0, 12);
      const rows = this.store.db
        .prepare(
          'SELECT t.* FROM material_text t JOIN sources s ON s.id=t.source_id WHERE ' +
            (history ? '' : "t.snapshot_id=json_extract(s.payload,'$.snapshotId') AND ") +
            terms.map(() => 'instr(lower(t.body),?)>0').join(' AND ') +
            ' ORDER BY t.position'
        )
        .all(...terms);
      for (const row of rows) {
        const key = row.source_id + ':' + row.snapshot_id;
        if (!matches.has(key)) matches.set(key, []);
        const entries = matches.get(key);
        if (entries.length < 3)
          entries.push({
            section: row.section,
            position: row.position,
            blockId: row.block_id,
            text: excerpt(row.body, q),
          });
      }
    }
    const items = [];
    for (const source of this.store.sources())
      for (const version of history
        ? this.store.versions(source.id)
        : [{ snapshotId: source.snapshotId }]) {
        if (!version.snapshotId) continue;
        const key = source.id + ':' + version.snapshotId;
        if (q && !matches.has(key)) continue;
        const item = this.metadata(source, version.snapshotId),
          day = item.capturedAt
            ? new Date(item.capturedAt).toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' })
            : '';
        if (
          (kind && kind !== 'all' && item.kind !== kind) ||
          (coverage && coverage !== 'all' && item.completeness !== coverage) ||
          (from && (!day || day < from)) ||
          (to && (!day || day > to))
        )
          continue;
        items.push({ ...item, matches: matches.get(key) || [] });
      }
    items.sort(
      (a, b) =>
        (Date.parse(b.capturedAt) || 0) - (Date.parse(a.capturedAt) || 0) ||
        a.title.localeCompare(b.title, 'zh-CN')
    );
    offset = pageNumber(offset, 0, 100000);
    limit = Math.max(1, pageNumber(limit, 20, 100));
    return {
      items: items.slice(offset, offset + limit),
      total: items.length,
      offset,
      nextOffset: offset + limit < items.length ? offset + limit : null,
      query: q,
      history: !!history,
    };
  }
  detail({ id, snapshotId, section = 'body', offset = 0, limit = 100, blockId } = {}) {
    const source = this.store.getSource(id);
    if (!source) throw new AppError('资料不存在', 404);
    snapshotId = snapshotId || source.snapshotId;
    const versions = this.store.versions(source.id);
    if (snapshotId && !versions.some(v => v.snapshotId === snapshotId))
      throw new AppError('该版本不属于这份资料', 404);
    const snapshot = snapshotId ? this.readableSnapshot(source, snapshotId) : {};
    const sections = {
      body: snapshot.blocks || [],
      comments: snapshot.comments || [],
      attachments: snapshot.attachments || [],
      images: snapshot.media || [],
    };
    if (!Object.hasOwn(sections, section)) throw new AppError('阅读分区无效');
    const all = sections[section];
    limit = Math.max(1, pageNumber(limit, 100, 200));
    offset = pageNumber(offset, 0, 100000);
    if (blockId) {
      const at = all.findIndex(b => b.id === blockId);
      if (at >= 0) offset = Math.floor(at / limit) * limit;
    }
    const items = all.slice(offset, offset + limit);
    return {
      source: this.metadata(source, snapshotId),
      versions: versions.map(v => ({ ...v, current: v.snapshotId === source.snapshotId })),
      section,
      items:
        section === 'body'
          ? items.map(block =>
              dictionaryBlock(
                snapshot,
                materialKind(source) === 'document'
                  ? documentBlockWithAsset(block, snapshot)
                  : block
              )
            )
          : items,
      offset,
      total: all.length,
      nextOffset: offset + limit < all.length ? offset + limit : null,
    };
  }
  asset({ id, snapshotId, asset }) {
    const info = this.assetInfo({ id, snapshotId, asset });
    return { bytes: readFileSync(info.path), mime: info.mime };
  }
  assetInfo({ id, snapshotId, asset }) {
    if (!snapshotId && this.catalog) {
      const selected = this.catalog.detail({ id, limit: 1 }).source;
      id = selected.id;
      snapshotId = selected.snapshotId;
      if (!snapshotId) throw new AppError('请指定附件所属的保存记录', 404);
    }
    const detail = this.detail({ id, snapshotId, section: 'images', limit: 1 }),
      snapshot = this.readableSnapshot(this.store.getSource(id), detail.source.snapshotId);
    if (
      !/^[a-f0-9]{64}\.(png|jpg|gif|webp|bin|wav|mp3|m4a|mp4|ogg|flac|webm)$/.test(asset || '') ||
      ![
        ...(snapshot.media || []),
        ...(snapshot.attachments || []),
        ...(snapshot.blocks || []),
      ].some(item => item.asset === asset)
    )
      throw new AppError('该资料版本没有此附件', 404);
    const { path, size } = this.verifyAsset(asset);
    const reference = [
      ...(snapshot.media || []),
      ...(snapshot.attachments || []),
      ...(snapshot.blocks || []),
    ].find(item => item.asset === asset);
    return {
      path,
      size,
      name: reference?.name || asset,
      mime:
        {
          png: 'image/png',
          jpg: 'image/jpeg',
          gif: 'image/gif',
          webp: 'image/webp',
          wav: 'audio/wav',
          mp3: 'audio/mpeg',
          m4a: 'audio/mp4',
          mp4: 'video/mp4',
          ogg: 'audio/ogg',
          flac: 'audio/flac',
          webm: 'video/webm',
        }[asset.split('.').at(-1)] || 'application/octet-stream',
    };
  }
  verifyAsset(asset, { fresh = false } = {}) {
    if (!/^[a-f0-9]{64}\.(png|jpg|gif|webp|bin|wav|mp3|m4a|mp4|ogg|flac|webm)$/.test(asset || ''))
      throw new AppError('附件编号无效');
    const path = join(this.store.rawRoot, 'assets', asset),
      stats = lstatSync(path),
      key = stats.size + ':' + stats.mtimeMs;
    if (!stats.isFile() || !stats.size) throw new AppError('附件为空或无法读取', 500);
    if (fresh || this.verifiedAssets.get(asset) !== key) {
      if (hashFile(path) !== asset.slice(0, 64)) throw new AppError('附件校验失败', 500);
      this.verifiedAssets.set(asset, key);
    }
    return { path, size: stats.size };
  }
}
