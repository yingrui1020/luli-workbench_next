import { materialText } from '../store/material-library.mjs';
import { cleanReadableText, materialTime, recordRoster } from '../../shared/material-record.mjs';
import { BoundedCache } from '../../shared/bounded-cache.mjs';

export const normalized = text =>
  String(text || '')
    .trim()
    .toLocaleLowerCase();
const contains = (text, terms) => terms.every(term => normalized(text).includes(term));

function excerpt(text, terms) {
  const compact = cleanReadableText(text, 2000);
  const first = Math.min(
    ...terms.map(term => normalized(compact).indexOf(term)).filter(n => n >= 0)
  );
  const start = Number.isFinite(first) ? Math.max(0, first - 48) : 0;
  return (start ? '…' : '') + compact.slice(start, start + 220);
}

export function currentDocumentIndex(catalog) {
  const db = catalog.store.db;
  if (!db || db.isTransaction) return null;
  // Source policies, exclusions, people, summaries and decisions can all change
  // on this connection or another writer. Never reuse fields across a change.
  const state = (catalog.documentSearchIndex ??= {
    change: db.prepare(
      'SELECT total_changes() AS writes, data_version AS external FROM pragma_data_version'
    ),
    entries: new BoundedCache({
      maxBytes: 48 * 1024 ** 2,
      maxEntryBytes: 12 * 1024 ** 2,
      maxEntries: 512,
    }),
  });
  const { writes, external } = state.change.get();
  if (writes !== state.writes || external !== state.external) {
    state.entries.clear();
    Object.assign(state, { writes, external });
  }
  return state.entries;
}

function documentFields(catalog, row, readItem) {
  const item = readItem();
  const snapshot = catalog.library.readableSnapshot(row.source, row.snapshotId);
  const fields = [];
  const add = (section, block, value, position) => {
    if (value) fields.push({ section, blockId: block?.id || null, value, position });
  };
  add('title', null, item.title);
  add('summary', null, item.summaryPreview?.text || item.summary);
  const people = [...(item.roster?.members || []), ...(item.roster?.senders || [])];
  add('people', null, [item.submitter, ...people.map(p => p.name)].filter(Boolean).join(' '));
  for (const [section, rows] of [
    ['body', snapshot.blocks],
    ['comments', snapshot.comments],
    ['attachments', snapshot.attachments],
    ['images', snapshot.media],
  ]) {
    for (const [i, block] of (rows || []).entries())
      add(section, block, [block.name, materialText(block)].filter(Boolean).join(' '), i);
  }
  return fields;
}

export function documentMatch(catalog, row, readItem, terms, index) {
  if (!terms.length) return { matches: () => [], rank: 0 };
  // A record belongs to one physical entrance. Two entries for the same
  // document may authorize different fields even when their raw bytes match.
  const cache = row.source.kind === 'document' ? index : null;
  let entry = cache?.get(row.recordId);
  if (!entry) {
    const fields = documentFields(catalog, row, readItem);
    const text = normalized(fields.map(field => field.value).join('\n'));
    const title = normalized(readItem().title);
    entry = { title, text };
    cache?.set(row.recordId, entry, Buffer.byteLength(text) + Buffer.byteLength(title));
  }
  if (!terms.every(term => entry.text.includes(term))) return null;
  const rank =
    entry.title === terms.join(' ') ? 2 : Number(terms.every(term => entry.title.includes(term)));
  return {
    rank,
    // Produce quotations only for the page being returned, from the same
    // entrance and the same field projection used to match this record.
    matches: () =>
      documentFields(catalog, row, readItem)
        .filter(field => terms.some(term => normalized(field.value).includes(term)))
        .map(({ section, blockId, value, position }) => {
          const quote = excerpt(value, terms);
          return {
            sourceId: row.sourceId,
            snapshotId: row.snapshotId,
            section,
            blockId,
            position,
            excerpt: quote,
            text: quote,
          };
        }),
  };
}

export function messageMatches(items, terms) {
  if (!terms.length) return [];
  return items
    .filter(m => !m.deleted && !m.revisionUncertain && contains(materialText(m), terms))
    .sort(
      (a, b) =>
        (materialTime(b.createdAt) || 0) - (materialTime(a.createdAt) || 0) ||
        String(b.messageId || b.id).localeCompare(String(a.messageId || a.id))
    )
    .map(m => ({
      sourceId: m.sourceId,
      snapshotId: m.snapshotId,
      blockId: m.blockId || m.id,
      messageId: m.messageId,
      createdAt: m.createdAt,
      section: 'body',
      excerpt: excerpt(materialText(m), terms),
      text: excerpt(materialText(m), terms),
    }));
}

export function projectChat(catalog, item, conversation, hits, records) {
  const { items, range, memberSnapshot, distribution, coveredSpans = [], gaps } = conversation;
  const readable = items.filter(m => !m.deleted && !m.revisionUncertain);
  const last = [...readable].reverse().find(m => materialText(m));
  const roster = recordRoster(
    { id: item.id, kind: 'chat' },
    { memberSnapshot },
    catalog.people,
    readable,
    []
  );
  const validated =
    item.brief?.evidence?.length &&
    item.brief.evidence.every(ref => {
      const message = readable.find(
        m =>
          ref.sourceId === m.sourceId &&
          ref.snapshotId === m.snapshotId &&
          ref.blockId === m.blockId
      );
      return message && ref.quote && materialText(message).includes(ref.quote);
    });
  const organized = catalog.organization?.exactChatOrganization(conversation);
  const latestSummary = item.snapshotId
    ? catalog.derivations?.summary(item.id, item.snapshotId)
    : null;
  const exactSummary = catalog.organization
    ? organized?.brief || latestSummary || null
    : records.length === 1 &&
        item.messageRange?.from === range?.from &&
        item.messageRange?.to === range?.to &&
        !conversation.unidentified?.length &&
        readable.length === items.length &&
        item.blockCount === items.length &&
        validated
      ? item.brief
      : latestSummary || null;
  const name = last?.sender?.name || last?.author?.name;
  const lastCleaned = last ? cleanReadableText(materialText(last), 220) : '';
  const summary =
    exactSummary?.summary ||
    (last
      ? (name && !lastCleaned.startsWith(name) ? name + '：' : '') + lastCleaned
      : gaps.length ||
          !coveredSpans.length ||
          !range?.from ||
          !range.to ||
          conversation.unidentified?.length
        ? '此时段覆盖不足'
        : items.length
          ? '暂无可读文字'
          : '已核实没有消息');
  return {
    ...item,
    aggregate: true,
    snapshotId: null,
    latestSnapshotId: item.snapshotId,
    messageRange: range,
    messages: conversation.messages,
    blockCount: conversation.messages,
    recentMessageAt: conversation.recentMessageAt || items.at(-1)?.createdAt || null,
    lastCheckedAt: conversation.lastCheckedAt || item.lastCheckedAt,
    memberSnapshot,
    speakingMembers: conversation.speakingMembers,
    identifiedSenders: conversation.identifiedSenders,
    unknownSenders: conversation.unknownSenders,
    memberCount: memberSnapshot?.user_total ?? null,
    memberSnapshotAt: memberSnapshot?.capturedAt || null,
    messageDistribution: distribution,
    coveredSpans,
    gaps,
    otherStateSpans: conversation.otherStateSpans,
    unidentified: conversation.unidentified || [],
    warnings: conversation.warnings,
    roster,
    brief: exactSummary,
    summary: exactSummary?.summary || null,
    summaryPreview: { text: summary, origin: exactSummary?.origin || (last ? '末条消息' : '') },
    canBackfill: catalog.organization
      ? Boolean(organized?.findings.length && !exactSummary && item.usage === 'active')
      : records.length === 1 && item.canBackfill,
    matches: hits,
    matchCount: hits.length,
  };
}
