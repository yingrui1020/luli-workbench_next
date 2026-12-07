import { materialTime, recordedRange } from '../../shared/material-record.mjs';
import { sha } from '../../shared/storage-utils.mjs';
import { dictionaryBlock } from '../../shared/dictionary-evidence.mjs';
import { chatMessageBlocks } from '../../shared/chat-messages.mjs';
import { mergeSpans } from '../sync/save-verified-material.mjs';

const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' });
const iso = ms => new Date(ms).toISOString();

function intersection(...spans) {
  const starts = spans.map(span => materialTime(span?.from ?? span?.start)).filter(Number.isFinite);
  const ends = spans.map(span => materialTime(span?.to ?? span?.end)).filter(Number.isFinite);
  const start = Math.max(...starts),
    end = Math.min(...ends);
  return start >= end
    ? null
    : {
        from: Number.isFinite(start) ? iso(start) : null,
        to: Number.isFinite(end) ? iso(end) : null,
      };
}

function reliableTime(value) {
  if (
    /^\d{13}$/.test(String(value)) ||
    (typeof value === 'string' &&
      /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value))
  )
    return materialTime(value);
  return null;
}

function archivedParagraph(snapshot, block) {
  return Boolean(
    snapshot.source?.collection?.bundleId &&
    !block.messageId &&
    (!block.type || block.type === 'paragraph') &&
    block.id &&
    typeof block.text === 'string'
  );
}

function containsRecordWindow(snapshot, scope) {
  const window =
    snapshot.source?.coverage?.actualWindow ||
    snapshot.source?.coverage?.window ||
    snapshot.original?.window;
  const start = materialTime(window?.from ?? window?.start),
    end = materialTime(window?.to ?? window?.end);
  return (
    start != null &&
    end != null &&
    start < end &&
    (!scope.from || materialTime(scope.from) <= start) &&
    (!scope.to || materialTime(scope.to) >= end)
  );
}

function observedBlock(
  snapshot,
  sourceId,
  version,
  block,
  originals,
  range,
  legacyShortcut,
  wholeWindow
) {
  const original = originals.get(block.messageId || block.id);
  const nativeId =
    block.messageId || original?.message_id || (/^om_[\w-]+$/.test(block.id) ? block.id : null);
  const at = materialTime(original?.create_time) ?? materialTime(block.createdAt);
  const position = { sourceId, snapshotId: version.snapshotId, blockId: block.id };
  if (at == null) return wholeWindow ? { position } : null;
  if ((range.from && at < materialTime(range.from)) || (range.to && at >= materialTime(range.to)))
    return null;
  if (!nativeId) return { position };
  const value = {
    ...dictionaryBlock(snapshot, block),
    ...position,
    messageId: nativeId,
    createdAt: iso(at),
    observedAt: version.capturedAt,
  };
  const deleted = block.deleted === true || original?.deleted === true;
  const revision =
    legacyShortcut && !block.revisionSource && !original?.revisionSource
      ? null
      : (reliableTime(original?.update_time) ?? reliableTime(block.updatedAt));
  const current = original?.revisionSource === 'message' || block.revisionSource === 'message';
  const checkedAt =
    reliableTime(original?.revisionReadAt || block.revisionReadAt) ??
    (block.revisionSource === 'unverified' ? materialTime(version.capturedAt) : null);
  return {
    value,
    revision,
    current,
    checkedAt,
    deleted,
    uncertain: block.revisionUncertain === true || original?.revisionUncertain === true,
  };
}

function resolvedMessage(copies) {
  copies.sort(
    (a, b) =>
      a.value.sourceId.localeCompare(b.value.sourceId) ||
      a.value.snapshotId.localeCompare(b.value.snapshotId) ||
      a.value.blockId.localeCompare(b.value.blockId)
  );
  const deleted = copies
    .filter(copy => copy.deleted)
    .sort(
      (a, b) => Number(b.current) - Number(a.current) || (b.revision ?? 0) - (a.revision ?? 0)
    )[0];
  let candidates = copies;
  if (!deleted) {
    const latest = copies.reduce(
      (time, copy) => Math.max(time, copy.revision ?? -Infinity),
      -Infinity
    );
    candidates = copies.filter(copy => copy.revision == null || copy.revision === latest);
    const confirmed = candidates.filter(
      copy => copy.current && !copy.uncertain && copy.revision != null
    );
    if (confirmed.length) {
      const latestCheck = Math.max(...confirmed.map(copy => copy.checkedAt ?? -Infinity));
      candidates = confirmed.filter(copy => (copy.checkedAt ?? -Infinity) === latestCheck);
      // A list genuinely read after the last single-message check still needs
      // reconciliation if it reports another body at the same platform revision.
      candidates.push(
        ...copies.filter(
          copy =>
            !copy.current &&
            copy.checkedAt != null &&
            copy.checkedAt > latestCheck &&
            (copy.uncertain ||
              (copy.revision === latest &&
                !candidates.some(known => known.value.text === copy.value.text)))
        )
      );
    }
  }
  const winner =
    deleted || candidates.find(copy => !copy.uncertain && copy.revision != null) || candidates[0];
  const first = winner.value;
  const ambiguous =
    !deleted &&
    (candidates.some(copy => copy.uncertain) ||
      new Set(candidates.map(copy => copy.value.text ?? '')).size > 1 ||
      new Set(candidates.map(copy => copy.value.messageType).filter(Boolean)).size > 1);
  if (!deleted && !ambiguous) return first;
  return {
    id: first.id,
    type: first.type,
    messageType: first.messageType,
    messageId: first.messageId,
    sourceId: first.sourceId,
    snapshotId: first.snapshotId,
    blockId: first.blockId,
    observedAt: first.observedAt,
    createdAt: first.createdAt,
    updatedAt: first.updatedAt,
    text: deleted ? '消息已撤回' : '内容待核',
    ...(deleted && typeof first.edited === 'boolean' && { edited: first.edited }),
    deleted: !!deleted,
    revisionUncertain: !!ambiguous,
  };
}

function coverageProofs(registryRecords, progress, snapshot, version, scope, originals) {
  const windows = [];
  if (snapshot.original?.singleMessageId) return windows;
  if (
    snapshot.source?.coverage?.unidentifiedMessages ||
    (snapshot.blocks || []).some(block => {
      if (archivedParagraph(snapshot, block)) return true;
      if (!['message', 'message-excerpt'].includes(block.type)) return false;
      const original = originals.get(block.messageId || block.id);
      return (
        (!block.messageId && !/^om_[\w-]+$/.test(block.id) && !original) ||
        (materialTime(original?.create_time) == null && materialTime(block.createdAt) == null)
      );
    })
  )
    return windows;
  function add(span, checkedAt) {
    const last = materialTime(span?.to ?? span?.end);
    if (
      !Number.isFinite(last) ||
      last > (materialTime(checkedAt) ?? -Infinity) ||
      last > Date.now()
    )
      return;
    const bounded = intersection(scope, span);
    if (bounded?.from && bounded.to) windows.push(bounded);
  }
  for (const row of registryRecords.filter(row => row.snapshotId === version.snapshotId)) {
    if (row.complete === true) add(row, row.at);
    if (row.actualComplete === true) add({ from: row.from, to: row.actualTo }, row.at);
  }
  const evidence = snapshot.source?.coverage || {};
  const verifiedHere =
    progress?.lastVerifiedSnapshotId === version.snapshotId &&
    evidence.complete === true &&
    evidence.paginationComplete !== false;
  const actual =
    evidence.actualWindow ||
    ((evidence.paginationComplete === true || verifiedHere) &&
      (evidence.window || snapshot.original?.window));
  if (actual && evidence.paginationComplete === true) add(actual, version.capturedAt);
  // Progress accumulates across versions. Only the interval proven by this physical
  // record can inherit a successful readback, never a pending neighbour's interval.
  if (
    actual &&
    progress &&
    (verifiedHere || evidence.paginationComplete === true || actual.complete === true)
  ) {
    for (const span of progress.coveredSpans || []) {
      const common = intersection(actual, span);
      if (common) add(common, progress.lastVerifiedAt || version.capturedAt);
    }
  }
  return windows;
}

function readableSpans(spans, messages) {
  const skipped = messages
    .filter(row => row.revisionUncertain)
    .map(row => materialTime(row.createdAt))
    .sort((a, b) => a - b);
  if (!skipped.length) return spans;
  return spans.flatMap(span => {
    const kept = [];
    let cursor = materialTime(span.from);
    const end = materialTime(span.to);
    for (const at of skipped) {
      if (at < cursor || at >= end) continue;
      if (cursor < at) kept.push({ from: iso(cursor), to: iso(at) });
      cursor = at + 1;
    }
    if (cursor < end) kept.push({ from: iso(cursor), to: span.to });
    return kept;
  });
}

function findGaps(requested, covered) {
  const gaps = [];
  for (const span of requested) {
    let cursor = materialTime(span.from);
    const end = Math.min(materialTime(span.to), Date.now());
    for (const proof of covered) {
      const start = materialTime(proof.from),
        stop = materialTime(proof.to);
      if (stop <= cursor || start >= end) continue;
      if (start > cursor) gaps.push({ from: iso(cursor), to: iso(start) });
      cursor = Math.max(cursor, stop);
    }
    if (cursor < end) gaps.push({ from: iso(cursor), to: iso(end) });
  }
  return gaps;
}

// Only send identifiers from records at this exact registered entry whose sending
// time falls inside the job. No old message body is sent to the remote collector.
export function chatRevisionHints(catalog, source, range) {
  const hints = new Map();
  const inside = intersection(range, catalog.registry.effective(source.id).range);
  if (!inside || !source.snapshotId || !catalog.registry.inScope(source.id)) return [];
  for (const version of catalog.versions(source.id, 'all')) {
    let snapshot;
    try {
      snapshot = catalog.registry.readableSnapshot(
        source,
        catalog.store.readSnapshot(version.snapshotId)
      );
    } catch {
      continue;
    }
    for (const block of chatMessageBlocks(snapshot)) {
      const id = block.messageId || (/^om_[\w-]+$/.test(block.id) && block.id);
      const at = materialTime(block.createdAt);
      if (
        !/^om_[\w-]+$/.test(id || '') ||
        at == null ||
        (inside.from && at < materialTime(inside.from)) ||
        (inside.to && at >= materialTime(inside.to))
      )
        continue;
      const revision = reliableTime(block.updatedAt);
      if (!hints.has(id)) hints.set(id, []);
      hints.get(id).push({
        value: {
          sourceId: source.id,
          snapshotId: version.snapshotId,
          blockId: block.id,
          messageId: id,
          createdAt: iso(at),
          updatedAt: revision,
          text: sha(String(block.text || '')),
          messageType: block.messageType,
        },
        revision,
        deleted: block.deleted === true,
        uncertain: block.revisionUncertain === true,
        current: block.revisionSource === 'message',
        checkedAt:
          reliableTime(block.revisionReadAt) ??
          (block.revisionUncertain ? materialTime(version.capturedAt) : null),
      });
    }
  }
  return [...hints.values()]
    .map(copies => {
      const row = resolvedMessage(copies);
      return {
        id: row.messageId,
        createdAt: row.createdAt,
        revision: row.updatedAt,
        digest: row.deleted ? sha('') : row.text,
        uncertain: row.revisionUncertain === true,
        deleted: row.deleted === true,
      };
    })
    .sort((a, b) => a.id.localeCompare(b.id));
}

/** Each candidate carries its own physical entry, usage decision and exact half-open window. */
export function readConversation(
  catalog,
  source,
  {
    usage = 'active',
    from,
    to,
    sourceIds,
    records,
    rangesBySource,
    readback = false,
    showOtherStates = false,
  } = {}
) {
  const { registry, store } = catalog;
  const physical = store.materialSources?.(source.id) || [source];
  const groups = new Map(),
    unidentified = [],
    versions = [],
    verified = [],
    requested = [],
    warnings = new Set();
  const otherStates = new Map();
  let memberSnapshot = null,
    lastChecked = null;
  for (const origin of physical) {
    if (!registry.inScope(origin.id) || (sourceIds && !sourceIds.includes(origin.id))) continue;
    const policy = registry.effective(origin.id);
    const base = intersection(policy.range, { from, to }, rangesBySource?.[origin.id]);
    if (!base) continue;
    const entries = records?.filter(r => r.sourceId === origin.id);
    if (entries && !entries.length) continue;
    if (!entries && base.from) requested.push({ from: base.from, to: base.to || iso(Date.now()) });
    const canReadMessages = policy.parts.includes('messages') && !policy.exclude?.length;
    const proofRows = registry.coverage(origin.id),
      progress = store.sync?.progress(origin.id);
    const eligible = catalog.versions(origin.id, showOtherStates ? 'all' : usage);
    for (const version of eligible) {
      const entry = entries?.find(record => record.snapshotId === version.snapshotId);
      if (entries && !entry) continue;
      const scope = intersection(base, entry?.range || entry?.messageRange);
      if (!scope) continue;
      const state = registry.state(origin.id, version.snapshotId).effective;
      const matches = usage === 'all' || state === usage;
      let raw, snapshot;
      try {
        raw = store.readSnapshot(version.snapshotId, { fresh: readback });
        snapshot = registry.readableSnapshot(origin, raw);
      } catch {
        if (matches) warnings.add('部分群聊原件无法打开，当前仅显示可读消息');
        continue;
      }
      const knownWindow = recordedRange(raw, scope);
      const originals = new Map(
        (raw.original?.messages || [])
          .filter(row => row.message_id)
          .map(row => [row.message_id, row])
      );
      const proofs = canReadMessages
        ? coverageProofs(proofRows, progress, raw, version, scope, originals)
        : [];
      if (
        !proofs.length &&
        knownWindow.from &&
        knownWindow.to &&
        materialTime(knownWindow.from) >= materialTime(knownWindow.to)
      )
        continue;
      if (!matches) {
        if (showOtherStates && ['pending', 'archived', 'retained'].includes(state)) {
          if (!otherStates.has(state)) otherStates.set(state, []);
          otherStates.get(state).push(...proofs);
          if (canReadMessages && knownWindow.from && knownWindow.to)
            otherStates.get(state).push(knownWindow);
        }
        continue;
      }
      versions.push({ ...version, sourceId: origin.id });
      const observed = materialTime(version.capturedAt);
      if (observed != null) lastChecked = Math.max(lastChecked ?? -Infinity, observed);
      if ((entries || !base.from) && knownWindow.from && knownWindow.to)
        requested.push(knownWindow);
      verified.push(...proofs);
      if (
        snapshot.memberSnapshot &&
        (!memberSnapshot ||
          materialTime(snapshot.memberSnapshot.capturedAt) >
            materialTime(memberSnapshot.capturedAt))
      )
        memberSnapshot = snapshot.memberSnapshot;
      if (!canReadMessages) continue;
      const wholeWindow = containsRecordWindow(raw, scope);
      if (wholeWindow) {
        for (const block of snapshot.blocks || []) {
          if (archivedParagraph(raw, block))
            unidentified.push({
              sourceId: origin.id,
              snapshotId: version.snapshotId,
              blockId: block.id,
            });
        }
      }
      const legacyShortcut =
        !raw.original?.nativePageResults &&
        raw.original?.pageResults?.some(page => page.args?.includes('+chat-messages-list'));
      for (const block of chatMessageBlocks(snapshot)) {
        const observation = observedBlock(
          snapshot,
          origin.id,
          version,
          block,
          originals,
          scope,
          legacyShortcut,
          wholeWindow
        );
        if (!observation) continue;
        if (!observation.value) {
          unidentified.push(observation.position);
          continue;
        }
        const id = observation.value.messageId;
        if (!groups.has(id)) groups.set(id, []);
        groups.get(id).push(observation);
      }
    }
  }
  const items = [...groups.values()]
    .map(resolvedMessage)
    .sort(
      (a, b) =>
        materialTime(a.createdAt) - materialTime(b.createdAt) ||
        a.messageId.localeCompare(b.messageId)
    );
  const days = new Map(),
    senders = new Set();
  let unknownSenders = 0;
  for (const message of items) {
    const key = day.format(new Date(message.createdAt));
    days.set(key, (days.get(key) || 0) + 1);
    if (message.deleted || message.revisionUncertain) continue;
    const sender =
      message.sender?.id ||
      message.sender?.open_id ||
      message.sender?.sender_id?.open_id ||
      message.author?.openId ||
      message.author?.open_id ||
      message.authorId;
    if (sender) senders.add(sender);
    else unknownSenders++;
  }
  if (unidentified.length) warnings.add('部分记录缺少可靠的平台消息编号或发送时间，未计入统计');
  const coveredSpans = readableSpans(mergeSpans(verified), items),
    ranges = mergeSpans(requested);
  const range = { from: ranges[0]?.from || from || null, to: ranges.at(-1)?.to || to || null };
  return {
    items,
    versions,
    range,
    ranges,
    memberSnapshot,
    distribution: [...days].map(([date, count]) => ({ date, count })),
    messages: items.length,
    speakingMembers: unknownSenders ? null : senders.size,
    identifiedSenders: senders.size,
    unknownSenders,
    gaps: findGaps(ranges, coveredSpans),
    coveredSpans,
    unidentified,
    warnings: [...warnings],
    otherStateSpans: Object.fromEntries(
      [...otherStates].map(([state, spans]) => [state, mergeSpans(spans)])
    ),
    recentMessageAt: items.at(-1)?.createdAt ?? null,
    lastCheckedAt: lastChecked == null ? null : iso(lastChecked),
  };
}
