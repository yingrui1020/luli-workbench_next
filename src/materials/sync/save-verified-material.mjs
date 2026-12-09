import { registerChatIssue, overlaps } from './chat-diagnostics.mjs';
import { unlinkSync } from 'node:fs';
import { safeTaskText } from '../../shared/storage-utils.mjs';
import {
  classifyVersion,
  displayVersions,
  meetingSummary,
  nextVersionLabel,
} from '../catalog/version-classifier.mjs';
import { collectionGaps, partTypes, syncGap, verifyReadback } from './readback-verifier.mjs';

const clean = value => safeTaskText(String(value || '')).slice(0, 400);
const iso = value => new Date(value).toISOString();

export function mergeSpans(spans) {
  const ordered = spans
    .filter(({ from, to }) => Date.parse(from) < Date.parse(to))
    .map(({ from, to }) => ({ from: iso(from), to: iso(to) }))
    .sort((a, b) => a.from.localeCompare(b.from));
  const merged = [];
  for (const span of ordered) {
    const last = merged.at(-1);
    if (!last || last.to < span.from) merged.push(span);
    else if (last.to < span.to) last.to = span.to;
  }
  return merged;
}

export function recordSyncFailure(store, source, { taskId, range, revision, origin, issues }) {
  const entries = new Map();
  const isolated = issues.length > 0 && issues.every(issue => issue.diagnostic);
  for (const {
    diagnostic,
    isolatedReadback,
    itemType,
    part,
    label,
    reason,
    assetKey,
    asset,
    expectedCount,
    expectedReplies,
  } of issues) {
    if (diagnostic) {
      registerChatIssue(store, source.id, taskId, range, diagnostic, {
        covered: isolated && isolatedReadback,
      });
      continue;
    }
    const scopeKey = [range && iso(range.from) + '/' + iso(range.to), part, assetKey || asset]
      .filter(Boolean)
      .join(':');
    entries.set(itemType + ':' + scopeKey, {
      itemType,
      scopeKey,
      label,
      reason: clean(reason),
      detail: {
        part,
        ...(assetKey && { assetKey }),
        ...(asset && { asset }),
        ...(expectedCount != null && { expectedCount }),
        ...(expectedReplies != null && { expectedReplies }),
        ...(range && { from: range.from, to: range.to }),
        ...(revision != null && { revision }),
      },
    });
  }
  for (const { reason, ...entry } of entries.values()) {
    const pending = store.sync.register(source.id, { origin, ...entry, runId: taskId });
    store.sync.recordFailure(pending.id, reason);
  }
  return store.sync.openItems(source.id);
}

export function acquisitionFailure(store, source, { taskId, range, error }) {
  return recordSyncFailure(store, source, {
    taskId,
    range,
    origin: 'update_failure',
    issues: [
      syncGap(
        source.kind === 'chat' ? 'messages' : 'body',
        error,
        source.kind === 'chat' || source.kind === 'manual'
          ? {}
          : { itemType: 'new_version', label: '获取来源原文' }
      ),
    ],
  });
}

function atLeast(revision, target) {
  if (target == null || (revision != null && String(revision) === String(target))) return true;
  return (
    /^\d+$/.test(String(revision)) &&
    /^\d+$/.test(String(target)) &&
    BigInt(revision) >= BigInt(target)
  );
}

const EMBEDDED_UNREAD_TYPES = new Set([
  'iframe',
  'diagram',
  'meego',
  'synced_reference',
  'calendar_event',
  'isv',
  'bitable',
  'mindnote',
  'native-18',
  'native-29',
]);

function hasReadableDocumentBody(snapshot) {
  return (snapshot.blocks || []).some(
    row =>
      !['title', 'comment', 'image-ocr', 'component-placeholder'].includes(row.type) &&
      Boolean(String(row.text ?? (row.cells || []).join('')).trim())
  );
}

// The native document tree identifies the current files even when a file or a
// separate embedded view is unavailable. Other acquisition failures still need
// a fresh, complete capture before they can replace the visible original.
function pendingDocumentFiles(snapshot, gaps) {
  const graph = snapshot.original?.nativeGraph;
  const { coverage, nativeDocumentId, revision } = snapshot.source || {};
  if (
    snapshot.documentRepresentation !== 'native-current-v1' ||
    !nativeDocumentId ||
    !graph?.complete ||
    graph.rootId !== nativeDocumentId ||
    graph.documentId !== nativeDocumentId ||
    revision == null ||
    graph.revision !== revision ||
    coverage?.scopeReviewRequired ||
    coverage?.incompleteTables ||
    !gaps.every(gap => ['body', 'images', 'attachments'].includes(gap.part))
  )
    return null;
  const unread = Object.entries(coverage?.unread || {}).filter(([, count]) => count > 0);
  const components = new Map((snapshot.components || []).map(row => [row.id, row]));
  const files = (snapshot.attachments || []).filter(
    row =>
      row.token &&
      components.get(row.id)?.type === 'file' &&
      components.get(row.id).token === row.token
  );
  const embeddedOnly =
    unread.length > 0 &&
    unread.every(([type]) => EMBEDDED_UNREAD_TYPES.has(type)) &&
    !files.some(row => row.archiveState === 'pending' && !row.asset) &&
    hasReadableDocumentBody(snapshot);
  if (
    coverage.warnings?.length ||
    !unread.length ||
    !unread.every(
      ([type]) =>
        ['file', 'image', 'img', 'whiteboard'].includes(type) || EMBEDDED_UNREAD_TYPES.has(type)
    ) ||
    (!embeddedOnly &&
      !files.some(row => row.archiveState === 'pending' || row.representation === 'source_link'))
  )
    return null;
  const attachments = new Set(
    files.filter(row => row.archiveState === 'pending' && !row.asset).map(row => row.id)
  );
  const images = new Set(
    (snapshot.media || []).filter(row => row.id && row.error && !row.asset).map(row => row.id)
  );
  const missingImages = ['image', 'img', 'whiteboard'].reduce(
    (sum, type) => sum + (coverage.unread[type] || 0),
    0
  );
  if (
    (coverage.unread.file || 0) !== attachments.size ||
    missingImages !== images.size ||
    (coverage.media && coverage.media.total - coverage.media.saved !== images.size)
  )
    return null;
  return { attachments, images, embeddedOnly };
}

function repaired(pending, { revision, range, readback, kind, evidence }) {
  const { itemType, detail } = pending;
  if (detail.messageDiagnosticIds) return false;
  if (detail.code) {
    const row = evidence.messages?.get(detail.messageId);
    const native = evidence.checkedMessages?.get(detail.messageId);
    return (
      !!row &&
      !!native &&
      !row.revisionUncertain &&
      (native.deleted || row.text === native.text) &&
      Date.parse(row.createdAt) === Date.parse(native.createdAt) &&
      (row.deleted === true) === native.deleted &&
      row.edited === native.edited &&
      String(row.updatedAt) === String(native.updatedAt)
    );
  }
  if (!atLeast(revision, detail.revision)) return false;
  const { from, to } = detail.range || detail;
  const scoped = from && to;
  if (
    scoped &&
    (!range || Date.parse(range.from) > Date.parse(from) || Date.parse(range.to) < Date.parse(to))
  )
    return false;
  const part = detail.part || Object.keys(partTypes).find(key => partTypes[key] === itemType);
  if (
    detail.expectedMessages?.some(
      row => Date.parse(evidence.messages?.get(row.id)?.createdAt) !== Date.parse(row.createdAt)
    )
  )
    return false;
  if (detail.expectedRosterIds?.some(id => !evidence.rosterIds?.has(id))) return false;
  if (detail.messageId && !detail.asset && !detail.assetKey) {
    if (part === 'messages' && !evidence.messages?.has(detail.messageId)) return false;
    if (['attachments', 'images'].includes(part) && !evidence.chatWithAssets?.has(detail.messageId))
      return false;
  }
  const artifacts = readback.verifiedArtifacts;
  if (detail.asset || detail.assetKey) {
    const found =
      [detail.assetKey, detail.asset].some(key => readback.assetKeys.includes(key)) ||
      (!detail.asset &&
        part === 'attachments' &&
        readback.linkedFileKeys?.includes(detail.assetKey));
    if (
      !found &&
      !(
        kind === 'document' &&
        detail.revision != null &&
        String(revision) !== String(detail.revision)
      )
    )
      return false;
  }
  if (itemType === 'new_version') return true;
  if (itemType === 'readability' && !detail.part) return true;
  if (itemType === 'readability' && kind === 'meeting') return true;
  if (itemType === 'chat_gap' && !scoped && !detail.part) return false;
  const verified = artifacts[part];
  if (verified?.status === 'absent' && pending.origin === 'full_check_missing') return false;
  if (detail.expectedCount != null && (verified?.count ?? -1) < detail.expectedCount) return false;
  if (detail.expectedReplies != null && (verified?.replies ?? -1) < detail.expectedReplies)
    return false;
  return !!verified;
}

export function saveVerifiedMaterial(
  store,
  catalog,
  {
    source,
    normalized,
    policy,
    range,
    window,
    taskId,
    workItemId,
    state,
    error,
    allowLegacyCoverage,
    legacyChatArchive,
    localOriginal,
    archiveReceipt,
    historical = false,
    repairFindingIds = [],
    targetMessage,
    preVerifiedAssets,
  }
) {
  const db = store.db;
  const options = {
    policy,
    range,
    window,
    state,
    error,
    allowLegacyCoverage,
    localOriginal,
    legacyChatArchive,
    targetMessage,
    preVerifiedAssets,
  };
  const previous = store.findIdentity(source.identity) || store.getSource(source.id);
  const revision = normalized.source?.revision ?? null;
  const openItems = store.sync.openItems(source.id);
  const coverage = normalized.source?.coverage || {};
  const gaps = collectionGaps(source.kind, normalized, options);
  const retainedFiles =
    gaps.length && source.kind === 'document' && workItemId && !historical && state !== 'failed'
      ? pendingDocumentFiles(normalized, gaps)
      : null;
  // A platform-confirmed withdrawal or an unresolved native revision still hides
  // the old body when ancillary collection is incomplete. Preserve that immutable
  // evidence without advancing verified coverage or closing its outstanding parts.
  const retainChat =
    gaps.length &&
    source.kind === 'chat' &&
    !historical &&
    state !== 'failed' &&
    !coverage.scopeReviewRequired &&
    Array.isArray(normalized.original?.nativePageResults) &&
    gaps.every(gap => ['messages', 'members', 'attachments', 'images'].includes(gap.part)) &&
    (coverage.unidentifiedMessages > 0 ||
      normalized.blocks.some(row => row.deleted || row.revisionUncertain));
  const partial = retainedFiles || retainChat;
  const fail = (origin, issues, readback, state) => {
    issues = issues.map(issue => ({ ...issue, reason: clean(issue.reason) }));
    if (targetMessage)
      for (const id of repairFindingIds)
        store.sync.recordFailure(id, issues[0]?.reason || '单条消息打开核验失败');
    const pendingItems = targetMessage
      ? store.sync.openItems(source.id)
      : recordSyncFailure(store, source, {
          taskId,
          range,
          revision,
          origin,
          issues,
        });
    return {
      state,
      archiveStatus: 'unverified',
      error: clean(issues[0]?.reason),
      snapshotId: previous?.snapshotId || null,
      coverage,
      readback: { ...readback, issues },
      pendingItems,
      pendingCount: pendingItems.length,
    };
  };
  if (gaps.length && !partial)
    return fail(
      'update_failure',
      gaps,
      { status: 'skipped', issues: gaps },
      state === 'failed' ? 'failed' : 'partial'
    );

  const progress = store.sync.progress(source.id);
  const previousId = previous?.snapshotId;
  let previousSnapshot = null;
  if (previousId) {
    try {
      previousSnapshot = store.readSnapshot(previousId, { fresh: true });
    } catch {
      // A fresh capture can restore current readability even if the old copy is damaged.
    }
  }
  if (source.kind === 'meeting' && previousSnapshot) {
    const wasAvailable = {
      summary: !!meetingSummary(previousSnapshot),
      transcript: previousSnapshot.blocks?.some(
        row => row.type === 'transcript' && row.text?.trim()
      ),
    };
    const disappeared = Object.keys(wasAvailable).filter(
      part => wasAvailable[part] && coverage.parts?.[part] === 'absent'
    );
    if (disappeared.length) {
      const issues = disappeared.map(part =>
        syncGap(part, '飞书本次未返回此前已保存的' + syncGap(part).label)
      );
      return fail('update_failure', issues, { status: 'skipped' }, 'partial');
    }
  }
  const version =
    previousId && displayVersions(store, previous).find(v => v.snapshotId === previousId);
  let created,
    candidateOpen = true;
  const discard = () => {
    db.exec('ROLLBACK TO readback_candidate; RELEASE readback_candidate');
    candidateOpen = false;
    if (!created) return;
    store.cache.delete(created.hash);
    unlinkSync(created.path);
    created = null;
  };
  db.exec('SAVEPOINT readback_candidate');
  try {
    let saved = store.saveSource(source, normalized, {
      taskId: workItemId ? taskId : null,
      workItemId,
      archiveReceipt,
      historical,
      forceSnapshot: !retainedFiles,
      comparisonBase: previousSnapshot,
      onSnapshotWritten: (hash, path) => {
        created = { hash, path };
      },
    });
    let evidence;
    const verify = location => {
      evidence = {};
      const result = verifyReadback(store, catalog, {
        id: saved.id,
        snapshotId: location,
        kind: saved.kind,
        ...options,
        evidence,
      });
      if (!retainedFiles) return result;
      // Each available file must pass the normal byte check. Only an explicitly
      // pending file may lack bytes, and its part remains unconfirmed.
      const hardErrors = result.issues.filter(
        issue => issue.asset || !retainedFiles[issue.part]?.has(issue.assetKey)
      );
      const verifiedArtifacts = { ...result.verifiedArtifacts };
      for (const gap of gaps) delete verifiedArtifacts[gap.part];
      return {
        ...result,
        status: hardErrors.length ? 'failed' : 'passed',
        issues: hardErrors,
        verifiedArtifacts,
      };
    };
    const isRepaired = (item, result) =>
      !(targetMessage && gaps.length) &&
      !(
        partial &&
        gaps.some(
          gap =>
            gap.part === (item.detail.part || 'body') &&
            (!item.detail.code ||
              !gap.diagnostic ||
              gap.diagnostic.messageId === item.detail.messageId)
        )
      ) &&
      repaired(item, { revision, range, readback: result, kind: saved.kind, evidence });
    let readback = verify(saved.snapshotId);
    if (readback.status !== 'passed') {
      discard();
      return fail('readback_failed', readback.issues, readback, 'failed');
    }
    const required = new Set(repairFindingIds);
    const outstanding = openItems.filter(
      item => required.has(item.id) && !isRepaired(item, readback)
    );
    if (
      outstanding.some(
        item => !partial || !gaps.some(gap => gap.part === (item.detail.part || 'body'))
      )
    ) {
      discard();
      const error = '打开核验后，本次指定的漏存仍未补齐';
      for (const item of outstanding) store.sync.recordFailure(item.id, error);
      const pendingItems = store.sync.openItems(source.id);
      return {
        state: 'partial',
        archiveStatus: 'unverified',
        error,
        snapshotId: previousId || null,
        coverage,
        pendingItems,
        pendingCount: pendingItems.length,
        readback: {
          ...readback,
          status: 'failed',
          issues: outstanding.map(item => ({
            itemType: item.itemType,
            part: item.detail.part,
            label: item.label,
            reason: error,
          })),
        },
      };
    }
    const classification = historical
      ? { versionBump: 'none', versionReason: '核验通过的历史归档', keepSnapshot: true }
      : previousId && !previousSnapshot
        ? {
            versionBump: 'none',
            versionReason: '重新取得可读原文',
            keepSnapshot: true,
          }
        : classifyVersion(saved.kind, previousSnapshot, normalized, {
            revision:
              progress?.lastVerifiedSnapshotId === previousId
                ? progress?.lastVerifiedRevision
                : undefined,
            pendingItems: openItems,
          });
    const versionLabel = historical
      ? null
      : nextVersionLabel(version?.versionLabel, classification.versionBump);
    const canReuse =
      !historical &&
      !partial &&
      previousSnapshot &&
      (!classification.keepSnapshot ||
        (saved.kind === 'chat' && previous.contentHash === saved.contentHash));
    if (
      canReuse &&
      saved.snapshotId !== previousId &&
      !collectionGaps(saved.kind, previousSnapshot, options).length
    ) {
      const previousReadback = verify(previousId);
      if (
        previousReadback.status === 'passed' &&
        openItems.every(item => !required.has(item.id) || isRepaired(item, previousReadback))
      ) {
        discard();
        saved = store.saveSource(
          {
            ...previous,
            ...source,
            snapshotId: previousId,
            contentHash: previous.contentHash,
            status: 'read',
            capturedAt: previous.capturedAt,
            comparison: previous.comparison,
          },
          null,
          { archiveReceipt }
        );
        readback = previousReadback;
      } else {
        readback = verify(saved.snapshotId);
      }
    }
    if (candidateOpen) {
      if (saved.snapshotId !== previousId)
        store.recordVersion(saved.id, saved.snapshotId, { ...classification, versionLabel });
      db.exec('RELEASE readback_candidate');
      candidateOpen = false;
    }
    const resolvedSpans = [];
    if (!historical) {
      const resolved = openItems.filter(item => isRepaired(item, readback));
      for (const entry of resolved.filter(item => item.detail.code)) {
        const message = evidence.checkedMessages.get(entry.detail.messageId);
        const resolution = {
          snapshotId: saved.snapshotId,
          createdAt: message.createdAt,
          updatedAt: message.updatedAt,
          edited: message.edited,
          deleted: message.deleted,
        };
        db.prepare(
          'UPDATE source_pending_items SET detail_json=json_patch(detail_json,?) WHERE id=?'
        ).run(JSON.stringify({ resolution }), entry.id);
      }
      store.sync.resolve(saved.id, { ids: resolved.map(item => item.id), runId: taskId });
      const remaining = store.sync.openItems(saved.id);
      const stillOpen = new Set(remaining.map(entry => entry.id));
      for (const group of remaining.filter(entry => entry.detail.messageDiagnosticIds))
        if (group.detail.messageDiagnosticIds.every(id => !stillOpen.has(id)))
          store.sync.resolve(saved.id, { ids: [group.id], runId: taskId });
      const outstanding = store.sync
        .openItems(saved.id)
        .filter(entry => !entry.detail.messageDiagnosticIds);
      for (const entry of resolved) {
        const span = entry.detail.verifiedRemainder;
        if (
          span &&
          !outstanding.some(row => overlaps(span, row.detail.range || row.detail)) &&
          !gaps.length
        )
          resolvedSpans.push(span);
      }
    }
    const coveredSpans = mergeSpans([
      ...resolvedSpans,
      ...(progress?.coveredSpans || []),
      ...(range && window?.complete && !partial && !targetMessage ? [range] : []),
    ]);
    const verifiedArtifacts = targetMessage
      ? { ...progress?.verifiedArtifacts }
      : readback.verifiedArtifacts;
    if (!historical && !partial) {
      store.sync.confirm(saved.id, {
        snapshotId: saved.snapshotId,
        revision,
        versionLabel,
        coveredSpans,
        verifiedArtifacts,
        progressSummary:
          saved.kind === 'chat'
            ? `已验收 ${coveredSpans.length} 段群聊时段`
            : '资料库原文已打开核验',
      });
    }
    if (partial && targetMessage && !gaps.some(gap => gap.diagnostic)) {
      for (const id of repairFindingIds) store.sync.recordFailure(id, clean(gaps[0]?.reason));
    } else if (partial)
      recordSyncFailure(store, source, {
        taskId,
        ...(retainChat && { range }),
        revision,
        origin: 'update_failure',
        issues: (targetMessage ? gaps.filter(gap => gap.diagnostic) : gaps).map(gap => ({
          ...gap,
          ...(retainedFiles?.embeddedOnly && { embeddedOnly: true }),
          isolatedReadback:
            window?.complete === true &&
            coverage.paginationComplete === true &&
            !coverage.unidentifiedMessages,
        })),
      });
    const pendingItems = store.sync.openItems(saved.id);
    return {
      saved,
      state: partial ? 'partial' : saved.snapshotId === previousId ? 'unchanged' : 'saved',
      snapshotId: saved.snapshotId,
      archiveStatus: partial ? 'partial' : 'archived',
      blocks: normalized.blocks.length,
      coverage,
      ...(gaps.some(gap => gap.diagnostic) && {
        skippedMessages: gaps.filter(gap => gap.diagnostic).length,
        savedMessages: normalized.blocks.filter(
          row => row.messageId && !row.revisionUncertain && row.revisionSource !== 'unverified'
        ).length,
      }),
      readback: partial ? { ...readback, status: 'partial', issues: gaps } : readback,
      ...(retainedFiles?.embeddedOnly &&
        readback.status === 'passed' && {
          readableBodyReady: true,
          embeddedOnlyGaps: true,
        }),
      ...(partial && { error: gaps.map(gap => gap.reason).join('，') }),
      pendingItems,
      pendingCount: pendingItems.length,
    };
  } catch (error) {
    if (candidateOpen) discard();
    throw error;
  }
}

export function writeVerifiedMaterial(store, catalog, input) {
  store.db.exec('SAVEPOINT verified_material');
  try {
    const result = saveVerifiedMaterial(store, catalog, input);
    store.db.exec('RELEASE verified_material');
    return result;
  } catch (error) {
    store.db.exec('ROLLBACK TO verified_material; RELEASE verified_material');
    throw error;
  }
}
