import { AppError } from '../../shared/storage-utils.mjs';
import { materialTime, recordedRange } from '../../shared/material-record.mjs';
import { materialKind } from '../store/material-library.mjs';
import {
  describeRecord,
  displayedVersions,
  newestFirst,
  recordKey,
  recordsFor,
  selectionDescriptor,
  selectRecords,
  updateEntries,
} from './select-material-records.mjs';
import {
  currentDocumentIndex,
  documentMatch,
  messageMatches,
  normalized,
  projectChat,
} from './material-search-fields.mjs';

const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' });

function ensureChatMetaCache(catalog) {
  if (!catalog._chatMetaCache) catalog._chatMetaCache = new Map();
  if (!catalog._chatMetaTableReady && catalog.store?.db) {
    try {
      catalog.store.db.exec(
        'CREATE TABLE IF NOT EXISTS chat_snapshot_meta(snapshot_id TEXT PRIMARY KEY, recent_message_at INTEGER)'
      );
      catalog._chatMetaTableReady = true;
    } catch {
      catalog._chatMetaTableReady = false;
    }
  }
}

function chatSnapshotRecentAt(catalog, row) {
  ensureChatMetaCache(catalog);
  const sid = row.snapshotId;
  if (!sid) return null;
  let cached = catalog._chatMetaCache.get(sid);
  if (cached === undefined && catalog._chatMetaTableReady) {
    try {
      const dbRow = catalog.store.db
        .prepare('SELECT recent_message_at FROM chat_snapshot_meta WHERE snapshot_id=?')
        .get(sid);
      if (dbRow) cached = dbRow.recent_message_at ?? null;
    } catch {
      // Ignore read errors on optional derived cache table.
    }
  }
  if (cached === undefined) {
    let maxAt = null;
    try {
      const snapshot = catalog.store.readSnapshot(sid);
      for (const b of snapshot.blocks || []) {
        if (!b.messageId && b.type !== 'message') continue;
        const t = materialTime(b.createdAt);
        if (t !== null && (maxAt === null || t > maxAt)) maxAt = t;
      }
    } catch {
      maxAt = null;
    }
    cached = maxAt;
    if (catalog._chatMetaCache.size > 4096) catalog._chatMetaCache.clear();
    catalog._chatMetaCache.set(sid, cached);
    if (catalog._chatMetaTableReady && !catalog.store.db.isTransaction) {
      try {
        catalog.store.db
          .prepare(
            'INSERT OR REPLACE INTO chat_snapshot_meta(snapshot_id, recent_message_at) VALUES(?,?)'
          )
          .run(sid, cached);
      } catch {
        // Non-fatal: in-memory cache still works.
      }
    }
  } else {
    if (catalog._chatMetaCache.size > 4096) catalog._chatMetaCache.clear();
    catalog._chatMetaCache.set(sid, cached);
  }
  return cached;
}

function chatRecentMessageAt(catalog, dated) {
  let latest = null;
  for (const r of dated) {
    const t = chatSnapshotRecentAt(catalog, r);
    if (t === null) continue;
    const effRange = catalog.registry.effective(r.sourceId)?.range;
    const fromT = effRange?.from ? materialTime(effRange.from) : null;
    const toT = effRange?.to ? materialTime(effRange.to) : null;
    if ((fromT !== null && t < fromT) || (toT !== null && t >= toT)) {
      // Snapshot contains messages outside effective range; fall back to exact range scan for this row.
      try {
        const snapshot = catalog.library.readableSnapshot(r.source, r.snapshotId);
        const range = recordedRange(snapshot, effRange);
        const rFrom = range.from ? materialTime(range.from) : null;
        const rTo = range.to ? materialTime(range.to) : null;
        for (const b of snapshot.blocks || []) {
          if (!b.messageId && b.type !== 'message') continue;
          const bt = materialTime(b.createdAt);
          if (bt === null) continue;
          if (rFrom !== null && bt < rFrom) continue;
          if (rTo !== null && bt >= rTo) continue;
          if (latest === null || bt > latest) latest = bt;
        }
      } catch {
        // Ignore unreadable snapshot during sort-key estimation.
      }
      continue;
    }
    if (latest === null || t > latest) latest = t;
  }
  return latest ?? -Infinity;
}
const requiredUpdate = item =>
  item.awaitingContent ||
  item.lastReadError ||
  item.syncState === 'outdated' ||
  item.newerPendingVersion ||
  item.pendingCount ||
  item.gaps?.length ||
  (item.coverage?.complete === false &&
    !(item.coverage.completeWithinScope && item.coverage.linkedVideoAttachments));

function pendingEntry(catalog, source) {
  return {
    id: source.id,
    title: source.title,
    kind: materialKind(source),
    url: source.url,
    snapshotId: null,
    awaitingContent: true,
    blockCount: 0,
    lastReadError: source.lastReadError,
    usage: catalog.registry.state(source.id, null).effective,
    summaryPreview: { text: '尚未获取', origin: '' },
    lastCheckedAt: source.lastCheckedAt,
    ...catalog.store.pendingSummary(source.id),
  };
}

function citedMessages(catalog, records, scope) {
  return records.flatMap(row => {
    const ids = new Set(scope.get(recordKey(row))?.blockIds || []);
    const snapshot = catalog.library.readableSnapshot(row.source, row.snapshotId);
    const range = recordedRange(snapshot, catalog.registry.effective(row.sourceId).range);
    return (snapshot.blocks || [])
      .filter(
        b =>
          ids.has(b.id) &&
          (b.messageId || b.type === 'message') &&
          (!range.from || materialTime(b.createdAt) >= materialTime(range.from)) &&
          (!range.to || materialTime(b.createdAt) < materialTime(range.to))
      )
      .map(b => ({ ...b, sourceId: row.sourceId, snapshotId: row.snapshotId, blockId: b.id }));
  });
}

function capturedIn(row, from, to) {
  if (!from && !to) return true;
  const captured = materialTime(row.capturedAt);
  if (captured === null) return false;
  const date = day.format(captured);
  return (!from || date >= from) && (!to || date <= to);
}

function readableCitation(catalog, row, reference) {
  if (!reference) return false;
  if (reference.wholeRecord) return true;
  const snapshot = catalog.library.readableSnapshot(row.source, row.snapshotId);
  const blocks = new Set(reference.blockIds || []);
  const assets = new Set(reference.assetIds || []);
  return (
    [...(snapshot.blocks || []), ...(snapshot.comments || [])].some(b => blocks.has(b.id)) ||
    [...(snapshot.attachments || []), ...(snapshot.media || [])].some(
      a => assets.has(a.id) || assets.has(a.asset)
    )
  );
}

export function unifiedSearch(catalog, options = {}) {
  const { kind = 'all', usage = 'active', tag = 'all', q = '', from, to, coverage } = options;
  const terms = normalized(q).split(/\s+/).filter(Boolean);
  if (String(q).length > 300) throw new AppError('搜索词过长');
  if ([from, to].some(date => date && !/^\d{4}-\d{2}-\d{2}$/.test(date)))
    throw new AppError('日期格式无效');
  if (!['all', 'active', 'pending', 'retained'].includes(usage))
    throw new AppError('资料使用状态无效');
  const offset = Math.max(0, Math.trunc(Number(options.offset)) || 0);
  const limit = Math.min(200, Math.max(1, Math.trunc(Number(options.limit)) || 50));
  const scope = new Map((options.recordScope || []).map(record => [recordKey(record), record]));
  const sources = catalog.store
    .sources()
    .filter(
      s => catalog.registry.inScope(s.id) && (!kind || kind === 'all' || materialKind(s) === kind)
    );
  const groups = new Map();
  for (const s of sources) {
    const id = catalog.store.materialId?.(s.id) || s.id;
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(s);
  }
  const issues = options.records === 'workspace' ? catalog.syncIssueReader?.() : null;
  const versionLabels = new Set(),
    candidates = [];
  let maxVersion = 0;
  const descriptorOnly = options.records === 'workspace-records';
  const index =
    terms.length && (kind === 'all' || kind === 'document') ? currentDocumentIndex(catalog) : null;
  for (const [materialId, entries] of groups) {
    const rows = recordsFor(catalog, entries);
    if (tag === 'cited')
      for (const row of rows)
        if (scope.has(recordKey(row)) && !readableCitation(catalog, row, scope.get(recordKey(row))))
          scope.delete(recordKey(row));
    const { eligible, visible, latest, historical } = selectRecords(catalog, rows, {
      usage,
      tag,
      history: options.history || options.records === 'workspace-history',
      scope,
    });
    for (const row of visible) if (row.versionLabel) versionLabels.add(row.versionLabel);
    maxVersion = Math.max(maxVersion, visible.length);
    if (descriptorOnly) {
      for (const row of visible)
        candidates.push({
          rank: 0,
          at: 0,
          key: recordKey(row),
          read: () => ({
            id: row.sourceId,
            materialId,
            kind: row.source.kind,
            ...describeRecord(row),
          }),
        });
      continue;
    }
    const entryIds = entries.map(s => s.id);
    const updateEntryIds = updateEntries(catalog, entries);
    if (!eligible.length) {
      if (
        rows.length ||
        usage !== 'all' ||
        options.records !== 'workspace' ||
        !['all', 'updates'].includes(tag) ||
        from ||
        to ||
        coverage
      )
        continue;
      const entry = entries.find(s => terms.every(term => normalized(s.title).includes(term)));
      if (entry)
        candidates.push({
          rank: Number(terms.length > 0),
          at: 0,
          key: materialId,
          read: () => ({
            ...pendingEntry(catalog, entry),
            materialId,
            entryIds,
            updateEntryIds,
            hasContent: false,
            recordId: materialId,
            records: [],
            matchedVersions: [],
            matches: [],
            matchCount: 0,
          }),
        });
      continue;
    }
    const dated = eligible.filter(r => capturedIn(r, from, to));
    if (!dated.length) continue;
    const show = r => {
      const item = catalog.savedRecord(r.source, r.snapshotId, { compactPending: true });
      const newer = rows
        .filter(
          other =>
            other.usage === 'pending' &&
            recordKey(other) !== recordKey(r) &&
            newestFirst(catalog, other, r) < 0
        )
        .sort((a, b) => newestFirst(catalog, a, b))[0];
      item.newerPendingVersion = !!newer;
      item.newerPendingVersionLabel = newer?.versionLabel || null;
      return item;
    };
    const wrap = (item, chosen, selected, hits) => {
      const available =
        latest &&
        recordKey(latest) !== recordKey(chosen) &&
        newestFirst(catalog, latest, chosen) < 0
          ? latest
          : null;
      // The displayed document has already been projected to the current read scope.
      const permitted = selected.map(r =>
        selectionDescriptor(catalog, r, r === chosen && r.source.kind === 'document' ? item : null)
      );
      return {
        ...item,
        materialId,
        entryIds,
        updateEntryIds,
        hasContent: true,
        records: permitted,
        matches: hits,
        matchCount: hits.length,
        matchedVersions: historical
          ? displayedVersions(catalog, selected, r => permitted[selected.indexOf(r)])
          : [],
        linkedVersionLabel: tag.startsWith('ontology:') ? chosen.versionLabel : null,
        latestVersionLabel: latest?.versionLabel ?? null,
        newerVersionLabel: available?.versionLabel ?? null,
        newerVersion: available ? describeRecord(available) : null,
        ...(issues?.has(chosen.sourceId) ? { lastSyncIssue: issues.get(chosen.sourceId) } : {}),
      };
    };
    const allowRow = item => {
      if (coverage && coverage !== 'all' && coverage !== item.completeness) return false;
      if (tag === 'brief' && !item.canBackfill) return false;
      if (
        tag === 'updates' &&
        !requiredUpdate(item) &&
        !entries.some(
          s =>
            !s.snapshotId ||
            issues?.get(s.id) ||
            s.lastReadError ||
            catalog.store.pendingSummary(s.id).pendingCount ||
            catalog.registry.metadata(s.id, s.snapshotId)?.syncState === 'outdated'
        )
      )
        return false;
      return true;
    };
    if (dated[0].source.kind === 'chat') {
      const chosen = dated[0];
      const chatUsage = ['active', 'pending', 'retained'].includes(tag) ? tag : usage;
      const restrictRecords = tag.startsWith('ontology:') || from || to;
      const hydrateChat = () => {
        const descriptions = dated.map(r => ({
          ...describeRecord(r),
          range: recordedRange(
            catalog.library.readableSnapshot(r.source, r.snapshotId),
            catalog.registry.effective(r.sourceId).range
          ),
        }));
        const chat = catalog.conversation(chosen.source, {
          usage: chatUsage,
          sourceIds: entryIds,
          ...(restrictRecords && { records: descriptions }),
          showOtherStates: options.records === 'workspace',
        });
        const fields = tag === 'cited' ? citedMessages(catalog, dated, scope) : chat.items;
        const hits = messageMatches(fields, terms);
        const item = projectChat(catalog, show(chosen), chat, hits, descriptions);
        const row = wrap(item, chosen, dated, hits);
        if (historical && terms.length) {
          const matched = new Set(hits.map(recordKey));
          row.matchedVersions = row.records.filter(r => matched.has(recordKey(r)));
        }
        return { item, hits, row };
      };
      if (!terms.length && !coverage && tag !== 'brief' && tag !== 'updates' && tag !== 'cited') {
        candidates.push({
          rank: 0,
          at: chatRecentMessageAt(catalog, dated),
          key: materialId,
          read: () => hydrateChat().row,
        });
        continue;
      }
      const { item, hits, row } = hydrateChat();
      const rank =
        terms.length && terms.every(t => normalized(item.title).includes(t))
          ? normalized(item.title) === terms.join(' ')
            ? 2
            : 1
          : 0;
      if ((terms.length && !rank && !hits.length) || !allowRow(item, chosen)) continue;
      candidates.push({
        rank,
        at: materialTime(item.recentMessageAt) ?? -Infinity,
        key: materialId,
        read: () => row,
      });
      continue;
    }
    if (!terms.length && !coverage && tag !== 'brief' && tag !== 'updates') {
      const chosen = dated[0];
      candidates.push({
        rank: 0,
        at: materialTime(chosen.capturedAt) || 0,
        key: materialId,
        read: () => wrap(show(chosen), chosen, dated, []),
      });
      continue;
    }
    const matched = [];
    for (const row of dated) {
      let item;
      const readItem = () => (item ??= show(row));
      if ((coverage || tag === 'brief' || tag === 'updates') && !allowRow(readItem())) continue;
      const found = documentMatch(catalog, row, readItem, terms, index);
      if (found) matched.push({ row, readItem, ...found });
    }
    if (!matched.length) continue;
    const chosen = matched[0],
      rank = Math.max(...matched.map(m => m.rank));
    candidates.push({
      rank,
      at: materialTime(chosen.row.capturedAt) || 0,
      key: materialId,
      read: () =>
        wrap(
          chosen.readItem(),
          chosen.row,
          matched.map(m => m.row),
          matched.flatMap(m => m.matches())
        ),
    });
  }
  candidates.sort((a, b) => b.rank - a.rank || b.at - a.at || a.key.localeCompare(b.key));
  return {
    items: candidates.slice(offset, offset + limit).map(c => c.read()),
    total: candidates.length,
    offset,
    nextOffset: offset + limit < candidates.length ? offset + limit : null,
    usage,
    kind,
    q,
    query: q,
    history: options.history === true || options.history === 'true',
    maxVersion,
    versionLabels: [...versionLabels].sort((a, b) => b.localeCompare(a, 'en', { numeric: true })),
    contractVersion: 2,
  };
}
