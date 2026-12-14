import { AppError, canonical, sha } from '../../shared/storage-utils.mjs';
import { materialTime, recordId } from '../../shared/material-record.mjs';
import { displayVersions } from './version-classifier.mjs';
import { BoundedCache } from '../../shared/bounded-cache.mjs';

const states = ['active', 'pending', 'retained'];
export const recordKey = row => recordId(row.sourceId, row.snapshotId);

export function materialEntries(catalog, id) {
  const { store, registry } = catalog;
  const sources = store.materialSources?.(id) ?? [store.getSource(id)].filter(Boolean);
  return sources.filter(source => registry.inScope(source.id));
}

export function recordsFor(catalog, sources) {
  const { store, registry } = catalog;
  return sources.flatMap(source =>
    displayVersions(store, source).map(version => ({
      ...version,
      source,
      sourceId: source.id,
      recordId: recordId(source.id, version.snapshotId),
      usage: registry.state(source.id, version.snapshotId).effective,
    }))
  );
}

function contentIdentity(catalog, row) {
  if (!catalog.contentIdentities) catalog.contentIdentities = new Map();
  const cache = catalog.contentIdentities;
  if (!cache.has(row.snapshotId)) {
    const snap = catalog.store.readSnapshot(row.snapshotId),
      own = snap.source || {};
    // Compare all saved sections, including assets and comments. Retain unknown provider
    // metadata in the comparison so uncertain pairs stay as separate historical records.
    const { id, url, identity, capturedAt, revision, revisedAt, ...metadata } = own;
    const identityKey = sha(canonical({ ...snap, source: metadata }));
    if (cache.size >= 1024) cache.delete(cache.keys().next().value);
    cache.set(row.snapshotId, identityKey);
  }
  return cache.get(row.snapshotId);
}

function markFirstSaved(catalog, rows) {
  if (rows.length < 2 || rows[0].source.kind !== 'document') return;
  const earliest = new Map();
  for (const r of rows) {
    const key = contentIdentity(catalog, r),
      saved = ordering(catalog, r).saved;
    if (saved != null && (!earliest.has(key) || saved < earliest.get(key)))
      earliest.set(key, saved);
  }
  for (const r of rows)
    r.ordering.saved = earliest.get(contentIdentity(catalog, r)) ?? r.ordering.saved;
}

export function displayedVersions(catalog, rows, describe = describeRecord) {
  const identical = new Map(),
    result = [];
  for (const row of rows) {
    const displayed = describe(row);
    const revision = row.source.kind === 'document' && ordering(catalog, row).revision;
    const key =
      typeof revision === 'bigint' && row.versionLabel
        ? JSON.stringify([
            row.versionLabel,
            String(revision),
            row.usage,
            row.source.registrationScope || null,
            contentIdentity(catalog, row),
          ])
        : null;
    const existing = key && identical.get(key);
    if (existing && existing.sourceId !== row.sourceId) {
      existing.alternateRecords ||= [];
      existing.alternateRecords.push(displayed);
    } else {
      if (key) identical.set(key, displayed);
      result.push(displayed);
    }
  }
  return result;
}

function ordering(catalog, row) {
  if (row.ordering) return row.ordering;
  // The original is content-addressed. Keep just its ordering fields while
  // applying current metadata observations and eligibility on every search.
  const cache = (catalog.originalOrderFields ??= new BoundedCache({
    maxBytes: 2 * 1024 ** 2,
    maxEntryBytes: 4096,
    maxEntries: 4096,
  }));
  let own = cache.get(row.snapshotId);
  if (!own) {
    const original = catalog.store.readSnapshot(row.snapshotId).source || {};
    own = {
      revision: original.revision,
      capturedAt: original.capturedAt,
      modified: materialTime(original.revisedAt ?? original.modifiedAt),
    };
    cache.set(row.snapshotId, own);
  }
  const revision = String(own.revision ?? '');
  row.ordering = {
    revision: /^\d+$/.test(revision) ? BigInt(revision) : null,
    modified:
      own.modified ??
      materialTime(catalog.registry.metadata(row.sourceId, row.snapshotId, own)?.localModifiedAt),
    saved: materialTime(row.capturedAt || own.capturedAt),
  };
  return row.ordering;
}

export function newestFirst(catalog, a, b) {
  const x = ordering(catalog, a),
    y = ordering(catalog, b);
  if (x.revision !== null && y.revision !== null && x.revision !== y.revision)
    return x.revision < y.revision ? 1 : -1;
  if (x.modified !== null && y.modified !== null && x.modified !== y.modified)
    return y.modified - x.modified;
  return (y.saved ?? 0) - (x.saved ?? 0) || recordKey(a).localeCompare(recordKey(b));
}

export function selectRecords(
  catalog,
  rows,
  { usage = 'active', tag = 'all', history, scope } = {}
) {
  if (![...states, 'all'].includes(usage)) throw new AppError('资料使用状态无效');
  const allowed = rows.filter(row => usage === 'all' || row.usage === usage);
  markFirstSaved(catalog, allowed);
  const sorted = values => [...values].sort((a, b) => newestFirst(catalog, a, b));
  const visible = states.flatMap(state => sorted(allowed.filter(row => row.usage === state)));
  const latest = visible[0];
  const scoped = tag === 'cited' || tag.startsWith('ontology:');
  const savedVersion = /^v[1-9]\d*(\.\d+)?$/i.test(tag);
  let eligible = allowed.filter(
    row =>
      (!scoped || scope?.has(recordKey(row))) &&
      (!states.includes(tag) || row.usage === tag) &&
      (!savedVersion || row.versionLabel?.toLowerCase() === tag.toLowerCase())
  );
  const chronological = sorted(eligible);
  const chat = eligible[0]?.source.kind === 'chat';
  const historical = tag === 'cited' || savedVersion || history === true || history === 'true';
  if (chat || historical) eligible = chronological;
  else if (scoped || states.includes(tag)) eligible = chronological.slice(0, 1);
  else eligible = latest ? [latest] : [];
  return { latest, eligible, visible, historical };
}

export function describeRecord(row) {
  const { sourceId, snapshotId, capturedAt, versionLabel, versionBump, versionReason, usage } = row;
  return {
    sourceId,
    snapshotId,
    recordId: recordKey(row),
    capturedAt,
    versionLabel,
    versionBump,
    versionReason,
    usage,
  };
}

export function selectionDescriptor(catalog, row, displayedDocument) {
  const { snapshot, item } = displayedDocument
    ? { item: displayedDocument }
    : catalog.recordParts(row.source, row.snapshotId, {
        compactPending: true,
      });
  const hasFallbackNote =
    row.source.kind === 'meeting' &&
    item.blockCount === 0 &&
    typeof snapshot?.derived?.noteMarkdown === 'string' &&
    snapshot.derived.noteMarkdown.trim().length > 0;
  const blockCount = hasFallbackNote ? 1 : item.blockCount;
  return {
    ...describeRecord(row),
    range: item.messageRange,
    messageRange: item.messageRange,
    blockCount,
    eligible: row.usage === 'active' && blockCount > 0,
    recordToken: item.recordToken,
  };
}

export function updateEntries(catalog, entries) {
  return entries
    .filter(
      s =>
        s.kind !== 'manual' &&
        catalog.registry.entryState?.(s.id)?.enabled !== false &&
        s.registrationScope?.kind !== 'unresolved'
    )
    .map(s => s.id);
}
