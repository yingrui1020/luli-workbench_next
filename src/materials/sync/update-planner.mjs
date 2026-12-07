import { safeTaskText } from '../../shared/storage-utils.mjs';
import { uncoveredRanges } from '../catalog/material-catalog.mjs';
import { mergeSpans } from './save-verified-material.mjs';
import { partTypes, verifyReadback } from './readback-verifier.mjs';

export function planChatRanges(range, progress, pending, asOf, policy) {
  const spans =
    policy.parts.includes('attachments') && !progress?.verifiedArtifacts.attachments
      ? []
      : progress?.coveredSpans || [];
  const covered = spans.map(span => ({
    ...span,
    complete: true,
    at: progress.lastVerifiedAt,
  }));
  // An isolated parser error already has a bounded, version-triggered single read.
  // Its successfully read neighbours do not need to be collected again.
  for (const entry of pending)
    if (entry.detail.code && entry.detail.verifiedRemainder)
      covered.push({ ...entry.detail.verifiedRemainder, complete: true, at: entry.detectedAt });
  const gaps = uncoveredRanges(range, covered, asOf);
  for (const item of pending) {
    if (item.detail.code || item.detail.messageDiagnosticIds) continue;
    const detail = item.detail.range || item.detail;
    const from = Date.parse(detail.from),
      to = Date.parse(detail.to);
    if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to) return [range];
    const start = Math.max(from, Date.parse(range.from));
    const end = Math.min(to, Date.parse(range.to));
    if (start < end)
      gaps.push({ from: new Date(start).toISOString(), to: new Date(end).toISOString() });
  }
  return mergeSpans(gaps);
}

const unchanged = (snapshotId, readback, pendingItems, detail) => ({
  state: 'unchanged',
  snapshotId,
  readback,
  pendingItems,
  pendingCount: pendingItems.length,
  ...detail,
});

/** Read current material when a task starts so a preceding manual update can supply the baseline. */
export async function planAcquisition({ store, catalog, item, source, checkOnline, signal }) {
  const progress = store.sync.progress(item.sourceId);
  const pending = store.sync.openItems(item.sourceId);
  const snapshotId = source?.snapshotId;
  if (!snapshotId || progress?.lastVerifiedSnapshotId !== snapshotId) return {};
  const read = () =>
    verifyReadback(store, catalog, {
      id: source.id,
      snapshotId,
      kind: source.kind,
      policy: item.policy,
    });
  if (
    source.kind === 'chat' &&
    item.range &&
    !item.explicitWindow &&
    !(item.knownMessages || []).some(hint => hint.uncertain || hint.revision == null) &&
    !planChatRanges(item.range, progress, pending, Date.parse(item.range.to), item.policy).length
  ) {
    const readback = verifyReadback(store, catalog, {
      id: source.id,
      snapshotId,
      kind: source.kind,
      policy: item.policy,
      range: item.range,
      existingCoverage: true,
      window: { complete: true },
    });
    if (readback.status === 'passed')
      return {
        outcome: unchanged(snapshotId, readback, pending, {
          scopeAlreadyCovered: true,
          unchangedReason: '排队期间已验收该群聊时段',
        }),
      };
  }
  if (
    source.kind === 'document' &&
    checkOnline &&
    !pending.length &&
    progress.lastVerifiedRevision != null
  ) {
    let observation;
    try {
      observation = await checkOnline(source, { signal });
      if (
        observation?.identity !== source.identity ||
        !Number.isFinite(Date.parse(observation.checkedAt))
      )
        throw Error('在线检查结果与来源不匹配');
    } catch (error) {
      return {
        onlineCheck: { status: 'unavailable', reason: safeTaskText(error.message).slice(0, 400) },
      };
    }
    const revision = observation.revision;
    const same = revision != null && String(revision) === String(progress.lastVerifiedRevision);
    const onlineCheck = {
      status: revision == null ? 'unknown' : same ? 'current' : 'outdated',
      revision: revision ?? null,
      checkedAt: observation.checkedAt,
    };
    if (same && item.policy.parts.every(part => progress.verifiedArtifacts[part])) {
      const readback = read();
      if (readback.status === 'passed')
        return {
          observation,
          onlineCheck,
          outcome: unchanged(snapshotId, readback, pending, {
            unchangedReason: '在线修订未变，资料库原文可读',
          }),
        };
    }
    return { observation, onlineCheck };
  }
  if (source.kind === 'meeting') {
    const readback = read();
    const retained = readback.verifiedArtifacts;
    const missing = new Set(
      item.policy.parts.filter(
        part =>
          !progress.verifiedArtifacts[part] ||
          !retained[part]?.count ||
          readback.issues.some(issue => issue.part === part)
      )
    );
    for (const entry of pending) {
      const part =
        entry.detail.part || item.policy.parts.find(value => partTypes[value] === entry.itemType);
      if (!part || part === 'body') for (const value of item.policy.parts) missing.add(value);
      else if (item.policy.parts.includes(part)) missing.add(part);
    }
    if (!missing.size && readback.status === 'passed')
      return {
        outcome: unchanged(snapshotId, readback, pending, {
          unchangedReason: '策略内会议产物已齐全并核验可读',
        }),
      };
    let previous;
    try {
      previous = store.readSnapshot(snapshotId, { fresh: true });
    } catch {}
    return {
      captureParts: missing.size
        ? item.policy.parts.filter(part => missing.has(part))
        : item.policy.parts,
      previous,
      reuseSnapshotId: previous ? snapshotId : null,
    };
  }
  return {};
}

const isRecording = row => row.type === 'recording' || /^(audio|video)\//.test(row.mime || '');
const mergeBy = (previous, next, key) => [
  ...new Map([...previous, ...next].map(row => [row[key] || row.asset, row])).values(),
];

/** Join the fetched meeting parts with the already saved original before the full readback. */
export function mergeMeetingCapture(previous, next, captureParts) {
  if (!previous || !captureParts) return next;
  const acquired = new Set(captureParts);
  const oldSource = previous.source || {},
    newSource = next.source || {};
  const oldCoverage = oldSource.coverage || {},
    newCoverage = newSource.coverage || {};
  const statuses = { ...oldCoverage.parts };
  for (const part of captureParts) {
    // Older collectors attest the returned parts through the content itself.
    delete statuses[part];
    if (newCoverage.parts?.[part] != null) statuses[part] = newCoverage.parts[part];
  }
  const mergeFiles = key =>
    mergeBy(
      (previous[key] || []).filter(row => !acquired.has('recording') || !isRecording(row)),
      next[key] || [],
      'id'
    );
  const original = { ...previous.original, ...next.original };
  const oldMinutes = previous.original?.minutes?.minutes?.[0];
  const newMinutes = next.original?.minutes?.minutes?.[0];
  if (oldMinutes?.minute_token && oldMinutes.minute_token === newMinutes?.minute_token) {
    // A targeted lookup only returns the artifacts it was asked for.
    const artifacts = { ...newMinutes.artifacts };
    for (const [part, keys] of [
      ['summary', ['summary']],
      ['transcript', ['transcript', 'transcript_file', 'saved_path']],
    ]) {
      if (acquired.has(part)) continue;
      for (const key of keys)
        if (Object.hasOwn(oldMinutes.artifacts || {}, key))
          artifacts[key] = oldMinutes.artifacts[key];
    }
    original.minutes = { ...next.original.minutes, minutes: [{ ...newMinutes, artifacts }] };
  }
  const derived = { ...previous.derived, ...next.derived };
  if (acquired.has('summary')) {
    if (next.derived?.summary == null) delete derived.summary;
    if (next.original?.summaryDocument == null) delete original.summaryDocument;
  } else {
    derived.summary = previous.derived?.summary;
    if (previous.original?.summaryDocument != null)
      original.summaryDocument = previous.original.summaryDocument;
  }
  const source = { ...oldSource, ...newSource, coverage: { ...newCoverage, parts: statuses } };
  if (acquired.has('roster')) {
    if (next.original?.participants == null) delete original.participants;
    for (const field of ['participantDirectory', 'participants'])
      if (newSource[field] == null) delete source[field];
  }
  if (!acquired.has('transcript') && oldSource.transcriptOrigin)
    source.transcriptOrigin = oldSource.transcriptOrigin;
  return {
    ...next,
    source,
    original,
    derived,
    blocks: acquired.has('transcript') ? next.blocks : previous.blocks,
    media: mergeFiles('media'),
    attachments: mergeFiles('attachments'),
    people: acquired.has('roster') ? next.people : previous.people,
  };
}
