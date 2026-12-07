import { AppError, safeTaskText } from '../../shared/storage-utils.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { uncoveredRanges } from '../catalog/material-catalog.mjs';
import { collectionGaps, syncGap, verifyReadback } from './readback-verifier.mjs';

const day = 86400_000;
const stamp = time => new Date(time).toISOString();
const timestamp = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
const key = value => typeof value === 'string' && value.trim().length > 0;
const revision = value =>
  (Number.isSafeInteger(value) && value >= 0) ||
  (key(value) && value === value.trim() && !/^(unknown|null|undefined|n\/a|-\d+)$/i.test(value));
const listOf = (value, predicate) => Array.isArray(value) && value.every(predicate);
const count = value => Number.isSafeInteger(value) && value >= 0;
const skipped = reason => ({ status: 'skipped', reason, issues: [] });
const errorText = error => safeTaskText(error?.message || error).slice(0, 400);
const limited = error =>
  error?.status === 429 ||
  /限流|rate.limit|too many requests|\b(429|99991400)\b/i.test(errorText(error));

export function checkRange(policy, asOf) {
  const from = Date.parse(policy.range?.from);
  const to = Math.min(asOf, policy.range?.to ? Date.parse(policy.range.to) : asOf);
  return from < to ? { from: stamp(from), to: stamp(to) } : null;
}

export function registerCheckFindings(store, sourceId, runId, findings) {
  const ids = new Set();
  for (const { range, itemType, label, reason, ...detail } of findings) {
    const scopeKey = [
      range && range.from + '/' + range.to,
      detail.part,
      detail.assetKey || detail.asset || detail.messageId,
    ]
      .filter(Boolean)
      .join(':');
    const pending = store.sync.register(sourceId, {
      origin: 'full_check_missing',
      itemType,
      scopeKey,
      label,
      runId,
      detail: { ...detail, ...range, reason },
    });
    ids.add(pending.id);
  }
  return [...ids];
}

function probeWithDeadline(probe, input, timeoutSec, signal) {
  signal?.throwIfAborted();
  const controller = new AbortController();
  const requestSignal = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
  let stopped;
  const interrupt = new Promise((_, reject) => {
    stopped = () => reject(requestSignal.reason);
  });
  requestSignal.addEventListener('abort', stopped, { once: true });
  const timeout = setTimeout(
    () => controller.abort(new AppError('在线核对超时，已超过 ' + timeoutSec + ' 秒', 504)),
    timeoutSec * 1000
  );
  return Promise.race([
    Promise.resolve().then(() => probe({ ...input, signal: requestSignal })),
    interrupt,
  ]).finally(() => {
    clearTimeout(timeout);
    requestSignal.removeEventListener('abort', stopped);
  });
}

function observation(value, source) {
  if (value?.identity !== source.identity) throw new AppError('飞书返回结果与登记来源不匹配', 502);
  if (value.reason) throw new AppError(value.reason, 502);
  return value;
}

const bodyGap = reason => syncGap('body', reason);
const found = (findings, extra = {}) => ({
  outcome: findings.length ? 'missing_found' : 'consistent',
  findings,
  ...extra,
});
const unknown = (reason, extra = {}) => ({
  outcome: 'unverifiable',
  reason,
  findings: [],
  ...extra,
});

function checkDocument({ online, snapshot, progress, source, policy, readback, strategy }) {
  if (online.editing || online.revisionChanged)
    return unknown('检查期间文档发生变化，请稍后重新检查', { readback });
  if (!revision(online.revision) || !timestamp(online.modifiedAt))
    return unknown('飞书未返回可靠的文档版本或修改时间', { readback });
  const onlineCheck = { revision: online.revision, modifiedAt: online.modifiedAt };
  const localRevision = snapshot?.source?.revision;
  const verifiedRevision = progress?.lastVerifiedRevision;
  const target = { revision: online.revision };
  const confirmedSnapshot = progress?.lastVerifiedSnapshotId === source.snapshotId;
  const baseline =
    confirmedSnapshot && revision(verifiedRevision) ? verifiedRevision : localRevision;
  if (revision(baseline) && String(baseline) !== String(online.revision)) {
    if (
      /^\d+$/.test(String(baseline)) &&
      /^\d+$/.test(String(online.revision)) &&
      BigInt(online.revision) < BigInt(baseline)
    )
      return unknown('飞书返回的版本早于本地已保存版本', { readback, onlineCheck });
    return found(
      [
        syncGap('body', '飞书有新版 ' + online.revision, {
          ...target,
          itemType: 'new_version',
          label: '文档新版',
        }),
      ],
      { readback, onlineCheck }
    );
  }
  const gaps = [
    ...readback.issues,
    ...(snapshot
      ? collectionGaps('document', snapshot, { policy, allowLegacyCoverage: true })
      : []),
  ];
  if (!source.snapshotId) gaps.push(bodyGap('资料库尚未保存原文'));
  if (strategy.depth === 'deep') {
    const { comments, attachments, inventoryUnavailable } = online;
    const parts = policy.parts;
    if (
      parts.includes('comments') &&
      (!count(comments?.count) || (comments.replies != null && !count(comments.replies)))
    )
      return unknown('飞书未返回完整评论清单', { readback, onlineCheck });
    if (
      parts.some(part => ['images', 'attachments'].includes(part)) &&
      !listOf(attachments, row => key(row?.id) && ['images', 'attachments'].includes(row.part))
    )
      return unknown(inventoryUnavailable || '飞书未返回完整图片或附件清单', {
        readback,
        onlineCheck,
      });
    if (parts.includes('comments')) {
      const local = readback.verifiedArtifacts?.comments;
      if ((local?.count ?? 0) < comments.count || (local?.replies ?? 0) < (comments.replies ?? 0))
        gaps.push(
          syncGap(
            'comments',
            `飞书有 ${comments.count} 条评论，本地可读 ${local?.count ?? 0} 条` +
              (comments.replies == null
                ? ''
                : `，飞书有 ${comments.replies} 条回复，本地可读 ${local?.replies ?? 0} 条`),
            { expectedCount: comments.count, expectedReplies: comments.replies }
          )
        );
    }
    for (const asset of attachments || []) {
      if (
        parts.includes(asset.part) &&
        !(readback.assetKeys || []).includes(asset.id) &&
        !(asset.part === 'attachments' && readback.linkedFileKeys?.includes(asset.id))
      )
        gaps.push(
          syncGap(asset.part, '飞书清单中的文件未在资料库打开验证通过', { assetKey: asset.id })
        );
    }
  }
  if (gaps.length)
    return found(
      gaps.map(gap => ({ ...gap, ...target })),
      { readback, onlineCheck }
    );
  const localModified = snapshot?.source?.modifiedAt || snapshot?.source?.revisedAt;
  const fromProgress = confirmedSnapshot && String(verifiedRevision) === String(online.revision);
  const fromHistory =
    snapshot?.source?.coverage?.complete === true ||
    snapshot?.source?.coverage?.completeWithinScope === true;
  if (!revision(localRevision) || (progress ? !fromProgress : !fromHistory))
    return unknown('缺少与本地原文对应的已确认版本记录', { readback, onlineCheck });
  if (timestamp(localModified) && Date.parse(localModified) !== Date.parse(online.modifiedAt))
    return unknown('线上版本相同，但修改时间与本地版本记录不一致', { readback, onlineCheck });
  const lastConfirmed =
    progress?.lastVerifiedAt || snapshot?.source?.capturedAt || source.capturedAt;
  if (
    !timestamp(localModified) &&
    timestamp(lastConfirmed) &&
    Date.parse(online.modifiedAt) > Date.parse(lastConfirmed) &&
    strategy.depth === 'standard'
  )
    return unknown('线上修改时间晚于上次确认，但平台版本未变化', { readback, onlineCheck });
  return found([], { readback, onlineCheck });
}

function checkMeeting({ online, snapshot, progress, source, read, parts }) {
  const states = online.artifacts;
  const available = parts.filter(part => states?.[part] === true);
  const unavailable = parts.filter(part => typeof states?.[part] !== 'boolean');
  const { evidence, ...readback } = available.length
    ? read({ parts: available })
    : skipped('飞书暂无策略内产物');
  const onlineCheck = {
    artifacts: Object.fromEntries(parts.map(part => [part, states?.[part] ?? null])),
  };
  if (unavailable.length)
    return unknown(
      '飞书未明确返回' + unavailable.map(part => syncGap(part).label).join('、') + '是否可用',
      { readback, onlineCheck }
    );
  if (available.includes('roster') && !listOf(online.rosterIds, key))
    return unknown('飞书未返回完整的参会人名单', { readback, onlineCheck });
  if (!available.length && source.snapshotId && !snapshot)
    return unknown('本地原件无法打开，飞书暂无可用于核对的产物', {
      readback: { status: 'failed', issues: [bodyGap('资料库原件缺失或损坏')] },
      onlineCheck,
    });

  const gaps = source.snapshotId
    ? [...readback.issues]
    : available.map(part => syncGap(part, '飞书已有产物，资料库尚未保存'));
  for (const part of available) {
    if (readback.verifiedArtifacts?.[part]?.status === 'absent')
      gaps.push(syncGap(part, '飞书已经提供' + syncGap(part).label + '，资料库尚未补入'));
  }
  if (available.includes('roster')) {
    const missing = online.rosterIds.filter(id => !evidence?.rosterIds?.has(id));
    if (missing.length)
      gaps.push(
        syncGap('roster', `参会名单漏存 ${missing.length} 个平台账号`, {
          expectedRosterIds: missing,
        })
      );
  }
  if (gaps.length) return found(gaps, { readback, onlineCheck, repairParts: available });
  if (
    available.some(part =>
      progress
        ? progress.lastVerifiedSnapshotId !== source.snapshotId || !progress.verifiedArtifacts[part]
        : snapshot?.source?.coverage?.parts?.[part] !== 'acquired' &&
          snapshot?.source?.coverage?.complete !== true
    )
  )
    return unknown('缺少与本地原文对应的会议产物验收记录', { readback, onlineCheck });
  return found([], { readback, onlineCheck });
}

function compareChatSegment(range, online, readback, covered) {
  if (
    online.complete !== true ||
    !listOf(online.messages, row => key(row?.id) && timestamp(row.createdAt))
  )
    throw new AppError('飞书未返回完整的群消息分页或时间标识', 502);
  const start = Date.parse(range.from),
    end = Date.parse(range.to);
  const ids = new Set(online.messages.map(row => row.id));
  if (
    ids.size !== online.messages.length ||
    online.messages.some(
      row => Date.parse(row.createdAt) < start || Date.parse(row.createdAt) >= end
    )
  )
    throw new AppError('飞书返回的消息标识或时间与分段不一致', 502);
  const { evidence, ...opened } = readback;
  const byId = new Map(online.messages.map(row => [row.id, row]));
  const findings = uncoveredRanges(range, covered, end).map(gap => ({
    ...syncGap('messages', '历史更新未确认已覆盖该时段'),
    range: gap,
  }));
  const missing = online.messages.filter(
    row => Date.parse(evidence?.messages?.get(row.id)?.createdAt) !== Date.parse(row.createdAt)
  );
  if (missing.length) {
    const times = missing.map(row => Date.parse(row.createdAt)).sort((a, b) => a - b);
    findings.push({
      ...syncGap('messages', `资料库漏存 ${missing.length} 条飞书消息`, {
        expectedMessages: missing.map(({ id, createdAt, threadId }) => ({
          id,
          createdAt,
          ...(threadId && { threadId }),
        })),
      }),
      range: { from: stamp(times[0]), to: stamp(Math.min(end, times.at(-1) + 1000)) },
    });
  }
  for (const issue of opened.issues) {
    const time = Date.parse(evidence?.messages?.get(issue.messageId)?.createdAt);
    const threadId = byId.get(issue.messageId)?.threadId;
    findings.push({
      ...issue,
      ...(threadId && { threadId }),
      range: Number.isFinite(time)
        ? { from: stamp(time), to: stamp(Math.min(end, time + 1000)) }
        : range,
    });
  }
  for (const row of online.messages) {
    if (
      !row.hasAttachment ||
      !evidence?.messages?.has(row.id) ||
      evidence?.chatWithAssets?.has(row.id) ||
      opened.issues.some(issue => issue.messageId === row.id && issue.assetKey)
    )
      continue;
    findings.push({
      ...syncGap('attachments', '群消息附件未在资料库打开验证通过', {
        messageId: row.id,
        ...(row.threadId && { threadId: row.threadId }),
      }),
      range: {
        from: stamp(Date.parse(row.createdAt)),
        to: stamp(Math.min(end, Date.parse(row.createdAt) + 1000)),
      },
    });
  }
  return found(findings, { readback: opened, onlineCount: online.messages.length });
}

async function checkChat({ source, item, progress, registry, strategy, request, read, signal }) {
  if (!item.range) return unknown('群聊尚无可核对的已设定时间范围');
  const covered = progress
    ? [
        ...registry.coverage(source.id),
        ...progress.coveredSpans.map(span => ({
          ...span,
          complete: true,
          at: progress.lastVerifiedAt,
        })),
      ]
    : registry.coverage(source.id);
  const segments = [];
  // Feishu lists replies separately and does not support a time filter on that endpoint.
  // Hold only ID/time evidence inside this check's frozen range, reusing it across segments.
  const checkedThreads = new Set();
  const laterReplies = new Map();
  for (let start = Date.parse(item.range.from); start < Date.parse(item.range.to);) {
    const end = Math.min(start + strategy.segmentDays * day, Date.parse(item.range.to));
    const range = { from: stamp(start), to: stamp(end) };
    start = end;
    signal?.throwIfAborted();
    const readback = read({ parts: item.policy.parts }, range);
    try {
      const call = () =>
        request({ range, scopeRange: item.range, checkedThreads: [...checkedThreads] });
      let online;
      try {
        online = await call();
      } catch (error) {
        if (!limited(error)) throw error;
        await delay(500, null, { signal });
        online = await call();
      }
      const pendingReplies = Array.isArray(online.laterReplies) ? online.laterReplies : [];
      const ids = new Set(Array.isArray(online.messages) ? online.messages.map(row => row.id) : []);
      const messages = Array.isArray(online.messages)
        ? [
            ...online.messages,
            ...[...laterReplies.values()].filter(
              row =>
                Date.parse(row.createdAt) >= Date.parse(range.from) &&
                Date.parse(row.createdAt) < end &&
                !ids.has(row.id)
            ),
          ]
        : online.messages;
      const filtered =
        item.policy.parts.includes('attachments') || !Array.isArray(messages)
          ? messages
          : messages.map(row => ({ ...row, hasAttachment: false }));
      segments.push({
        range,
        ...compareChatSegment(range, { ...online, messages: filtered }, readback, covered),
      });
      for (const thread of online.checkedThreads || []) checkedThreads.add(thread);
      for (const row of pendingReplies) laterReplies.set(row.id, row);
      for (const [id, row] of laterReplies)
        if (Date.parse(row.createdAt) < end) laterReplies.delete(id);
    } catch (error) {
      signal?.throwIfAborted();
      const { evidence, ...opened } = readback;
      segments.push({ range, ...unknown(errorText(error), { readback: opened }) });
    }
  }
  const findings = segments.flatMap(segment => segment.findings);
  const failures = segments.filter(segment => segment.outcome === 'unverifiable');
  const readback = {
    status: segments.some(segment => segment.readback.status !== 'passed') ? 'failed' : 'passed',
    issues: segments.flatMap(segment =>
      segment.readback.issues.map(issue => ({ ...issue, range: segment.range }))
    ),
  };
  return {
    ...(failures.length && !findings.length ? unknown(failures[0].reason) : found(findings)),
    ...(failures.length && { unverifiedSegments: failures.length, reason: failures[0].reason }),
    readback,
    segments: segments.map(({ findings, ...segment }) => segment),
  };
}

export async function checkSource({ store, catalog, registry, item, strategy, probe, signal }) {
  const source = store.getSource(item.sourceId);
  if (!source || source.identity !== item.source.identity) return unknown('来源已移除或已变更');
  const kind = source.kind || 'document';
  const progress = store.sync.progress(source.id);
  const read = (policy, range) => {
    const evidence = {};
    const readback = source.snapshotId
      ? verifyReadback(store, catalog, {
          id: source.id,
          snapshotId: source.snapshotId,
          kind,
          policy,
          range,
          evidence,
          ...(kind === 'chat' && { existingCoverage: true, window: { complete: true } }),
        })
      : {
          status: 'failed',
          issues: [
            kind === 'chat'
              ? syncGap('messages', '资料库尚未保存群聊原文')
              : bodyGap('资料库尚未保存原文'),
          ],
        };
    return range || kind === 'meeting' ? { ...readback, evidence } : readback;
  };
  if (kind === 'manual') {
    const readback = read(item.policy);
    return {
      outcome: 'local_only',
      readback,
      findings: readback.issues.map(issue => ({
        ...issue,
        itemType: 'readability',
      })),
      ...(readback.status !== 'passed' && { reason: '本地原件或附件存在打开异常' }),
      snapshotId: source.snapshotId,
    };
  }
  if (!item.inScope || !registry.inScope(source.id)) {
    const { evidence, ...readback } = read(item.policy, item.range);
    return unknown('来源不在当前已确认的在线采集范围内', {
      readback,
      snapshotId: source.snapshotId,
    });
  }
  const parts = item.policy.parts.filter(
    part => part !== 'roster' || strategy.meeting.verifyRoster
  );
  const request = async extra =>
    observation(
      await probeWithDeadline(
        input => {
          if (!registry.inScope(source.id)) throw new AppError('在线采集范围已调整', 403);
          if (!probe) throw new AppError('未配置飞书在线核对程序', 503);
          return probe(input);
        },
        {
          source: { ...source, kind },
          policy: { ...item.policy, parts },
          strategy: strategy[kind],
          ...extra,
        },
        kind === 'document' ? strategy.document.timeoutSec : 120,
        signal
      ),
      source
    );
  let snapshot;
  try {
    if (source.snapshotId && kind !== 'chat')
      snapshot = store.readSnapshot(source.snapshotId, { fresh: true });
  } catch {
    /* The normal readback reports the damaged or missing original. */
  }
  let readback = skipped('未执行打开核验');
  let result;
  try {
    if (kind === 'chat')
      result = await checkChat({
        source,
        item,
        progress,
        registry,
        strategy: strategy.chat,
        request,
        read,
        signal,
      });
    if (kind === 'document') {
      readback = read(item.policy);
      const online = await request();
      result = checkDocument({
        online,
        snapshot,
        progress,
        source,
        policy: item.policy,
        readback,
        strategy: strategy.document,
      });
    }
    if (kind === 'meeting') {
      const { evidence, ...opened } = read({ parts });
      readback = opened;
      result = parts.length
        ? checkMeeting({ online: await request(), snapshot, progress, source, read, parts })
        : unknown('当前会议没有启用可核对的产物', { readback });
    }
  } catch (error) {
    signal?.throwIfAborted();
    result = unknown(errorText(error), { readback });
  }
  if (store.getSource(source.id)?.snapshotId !== source.snapshotId)
    return unknown('检查期间资料库版本已变化，请重新检查', {
      readback,
      snapshotId: source.snapshotId,
    });
  return { ...result, snapshotId: source.snapshotId };
}
