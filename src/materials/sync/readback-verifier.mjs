import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { AppError } from '../../shared/storage-utils.mjs';
import { chatIssueReason, scopedMessageIssues } from './chat-diagnostics.mjs';
import { materialText } from '../store/material-library.mjs';
import { meetingRecordings, meetingSummary, partIsImage } from '../catalog/version-classifier.mjs';
import { selectedChatAssets } from '../../shared/chat-assets.mjs';
import { chatMessageBlocks } from '../../shared/chat-messages.mjs';
import { documentBlockWithAsset, verifiedVideoReferences } from '../catalog/document-assets.mjs';

export const partTypes = {
  body: 'readability',
  messages: 'chat_gap',
  members: 'chat_gap',
  comments: 'document_comments',
  images: 'document_attachments',
  attachments: 'document_attachments',
  transcript: 'meeting_transcript',
  summary: 'meeting_summary',
  recording: 'meeting_recording',
  roster: 'meeting_roster',
};
const labels = {
  body: '原文',
  messages: '群聊消息',
  members: '群成员名单',
  comments: '文档评论',
  images: '图片',
  attachments: '附件',
  transcript: '会议逐字稿',
  summary: '飞书会议总结',
  recording: '会议录音',
  roster: '参会人名单',
};
const meetingParts = ['transcript', 'summary', 'recording', 'roster'];
const filePart = row =>
  !['file', 'attachment'].includes(row.type) && partIsImage(row) ? 'images' : 'attachments';
const messageKey = row => row.messageId || row.id;
const assetKey = row => row.id || row.token || row.name || row.asset;
const fileRows = snapshot => [...(snapshot.media || []), ...(snapshot.attachments || [])];
const replyCount = row => (row.replies || row.reply_list?.replies || []).length;
const text = row => materialText({ text: row.text, cells: row.cells, content: row.content }).trim();
const readableMessage = row =>
  row.deleted === true ||
  row.revisionUncertain === true ||
  row.messageType === 'system' ||
  (row.messageType === 'merge_forward' &&
    Array.isArray(row.forwardedMessages) &&
    row.forwardedMessages.length > 0) ||
  !!row.asset ||
  !!text(row);

function confirmedEmptyMeetingPart(snapshot, part) {
  if (snapshot.source?.coverage?.parts?.[part] !== 'absent') return false;
  const original = snapshot.original || {};
  const meeting = original.meeting || null;
  const hasMeetingMeta = Boolean(meeting && (meeting.meeting_id || meeting.id));
  const hasMinute = Boolean(meeting?.minute_token || snapshot.source?.minuteToken);
  const hasNote = Boolean(meeting?.note_id || original.note);
  if (part === 'recording') {
    return hasMeetingMeta && !hasMinute && !meetingRecordings(snapshot).length;
  }
  if (hasMeetingMeta && !hasNote && !hasMinute) {
    if (part === 'summary') return !meetingSummary(snapshot);
    if (part === 'transcript')
      return !(snapshot.blocks || []).some(row => row.type === 'transcript' && text(row));
  }
  const minutes = original.minutes?.minutes;
  const entry = minutes?.length === 1 && minutes[0];
  if (
    !entry?.minute_token ||
    entry.minute_token !== snapshot.source.minuteToken ||
    (!Object.hasOwn(entry, 'note_id') && !hasMeetingMeta) ||
    entry.note_id ||
    hasNote
  )
    return false;
  const artifacts = entry.artifacts || {};
  if (part === 'summary')
    return (
      (!artifacts.summary ||
        (typeof artifacts.summary === 'string' && !artifacts.summary.trim())) &&
      !meetingSummary(snapshot)
    );
  if (part !== 'transcript') return false;
  const metadataOnly = (snapshot.blocks || []).every(
    row =>
      row.type === 'meeting-metadata' &&
      /^(?:\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} [A-Z]+\s*\|\s*(?:\d+\s*(?:h|min|s)\s*)+|Keywords:|关键词：)$/.test(
        (row.text || '').trim()
      )
  );
  return (
    metadataOnly &&
    ((typeof artifacts.transcript === 'string' && !artifacts.transcript.trim()) ||
      !!(artifacts.transcript_file || artifacts.saved_path))
  );
}

export function syncGap(part, reason, detail = {}) {
  return { itemType: partTypes[part], part, label: labels[part], reason, ...detail };
}

function documentGapReasons(snapshot = {}, policy) {
  const reasons = new Map();
  const add = (part, reason) => reasons.set(part, [...(reasons.get(part) || []), reason]);
  const unread = snapshot.source?.coverage?.unread || {};
  const names = {
    synced_reference: '同步引用',
    calendar_event: '日程卡片',
    iframe: '内嵌网页',
    meego: '项目卡片',
    diagram: '绘图',
    isv: '文档插件组件',
    bitable: '内嵌多维表格',
    mindnote: '思维笔记',
    'native-18': '内嵌多维表格',
    'native-29': '思维笔记',
  };
  for (const [kind, count] of Object.entries(unread)) {
    if (!count || !names[kind]) continue;
    const unresolved = (snapshot.components || []).filter(
      row => row.type === kind && row.resolved !== 'true' && !row.excluded && !row.nativeAcquired
    );
    if (kind === 'synced_reference') {
      const outside = unresolved.filter(row => {
        const ref = row.nativeBlock?.reference_synced;
        const doc = ref?.source_document_id || row['src-token'];
        const block = ref?.source_block_id || row['src-block-id'];
        return (
          doc &&
          block &&
          !policy?.allowedSyncedBlocks?.some(
            entry => entry.documentId === doc && entry.blockId === block
          )
        );
      }).length;
      if (outside) add('body', outside + ' 处同步引用的原文块未纳入本来源采集范围');
      if (outside >= count) continue;
      add('body', count - outside + ' 处同步引用的原文未取回');
    } else {
      add('body', count + ' 处' + names[kind] + '未取回内嵌内容');
    }
  }
  const limits = new Map();
  for (const row of snapshot.attachments || []) {
    const limit = !row.asset && row.error?.match(/超过单文件 (\d+ MiB) 归档上限/)?.[1];
    if (limit) limits.set(limit, (limits.get(limit) || 0) + 1);
  }
  for (const [limit, count] of limits)
    add('attachments', count + ' 个附件超过单文件 ' + limit + ' 上限');
  return reasons;
}

export function collectionGaps(
  kind,
  snapshot,
  { policy, range, window, state, allowLegacyCoverage, error, targetMessage }
) {
  const coverage = snapshot?.source?.coverage || {};
  const parts = new Set(policy?.parts || []);
  const issues = [];
  const add = (part, reason, detail) => issues.push(syncGap(part, reason, detail));
  if (kind === 'chat') {
    const messageIssues = parts.has('messages') ? scopedMessageIssues(snapshot, range) : [];
    for (const diagnostic of messageIssues)
      add('messages', chatIssueReason(diagnostic.rule), { diagnostic });
    if (messageIssues.length) {
      const individual = new Set(messageIssues.map(issue => '单条消息已跳过：' + issue.messageId));
      for (const warning of new Set(coverage.warnings || []))
        if (!individual.has(warning)) add('messages', warning);
    }
    if (
      parts.has('messages') &&
      range &&
      !targetMessage &&
      (window?.complete !== true || coverage.paginationComplete === false)
    )
      add('messages', '未确认本次消息时段已完整读取');
    if (parts.has('members') && coverage.membersComplete === false)
      add('members', '群成员名单未完整获取');
  }
  if (kind === 'meeting')
    for (const part of meetingParts)
      if (
        parts.has(part) &&
        coverage.parts?.[part] != null &&
        coverage.parts[part] !== 'acquired' &&
        !confirmedEmptyMeetingPart(snapshot, part)
      )
        add(part, labels[part] + '尚未完整获取');
  if (
    parts.has('comments') &&
    (coverage.commentsRead?.complete === false ||
      coverage.commentsRead?.requested === false ||
      coverage.comments === '未读取')
  )
    add('comments', '评论未完整获取');
  if (
    (parts.has('images') || (kind === 'chat' && parts.has('attachments'))) &&
    coverage.media?.saved < coverage.media?.total
  )
    add('images', '图片未完整获取');
  if (
    parts.has('attachments') &&
    (coverage.attachmentsCoverage?.complete === false ||
      coverage.attachmentsCoverage?.requested === false)
  )
    add('attachments', '附件未完整获取');
  if (coverage.scopeReviewRequired) add('body', '本次采集范围仍待核对');
  if (coverage.incompleteTables > 0) add('body', '表格未完整获取');
  const reasons = kind === 'document' ? documentGapReasons(snapshot, policy) : new Map();
  for (const [type, count] of Object.entries(coverage.unread || {})) {
    if (!count) continue;
    const part = type === 'file' ? 'attachments' : partIsImage({ type }) ? 'images' : 'body';
    if ((part === 'body' || parts.has(part)) && !issues.some(gap => gap.part === part))
      add(part, reasons.get(part)?.join('，') || labels[part] + '仍有未获取内容');
  }
  if (
    !issues.length &&
    (['partial', 'failed'].includes(state) ||
      (coverage.complete !== true &&
        !(allowLegacyCoverage && coverage.complete == null) &&
        !(
          coverage.completeWithinScope === true &&
          (coverage.exclusions?.length || coverage.linkedVideoAttachments > 0) &&
          !coverage.scopeReviewRequired
        )))
  )
    add(
      kind === 'chat' ? 'messages' : 'body',
      error || coverage.warnings?.[0] || '采集结果未确认完整'
    );
  return issues;
}

function documentBody(snapshot, detail, localOriginal, nextPage) {
  for (let page = detail; page; page = page.nextOffset == null ? null : nextPage(page.nextOffset))
    if (
      page.items.some(
        row =>
          !['title', 'comment', 'image-ocr', 'component-placeholder'].includes(row.type) &&
          text(row)
      )
    )
      return true;
  const original = snapshot.original || {},
    bitable = original.bitable;
  if (bitable)
    return (
      Array.isArray(bitable.fields) &&
      bitable.fields.length > 0 &&
      Array.isArray(bitable.records) &&
      bitable.records.every(row => Array.isArray(row.values))
    );
  const raw =
    snapshot.text ||
    snapshot.raw ||
    original.text ||
    original.xml ||
    (typeof original === 'string' ? original : null);
  return (
    (typeof raw === 'string' && !!raw.replace(/<[^>]*>/g, '').trim()) ||
    !!(localOriginal && fileRows(snapshot).some(row => row.asset))
  );
}

function verifyHistoricalAsset(store, asset, expectedSizes) {
  if (!/^[a-f0-9]{64}\.(png|jpg|gif|webp|bin|wav|mp3|m4a|mp4|ogg|flac|webm)$/.test(asset || ''))
    throw new AppError('附件编号无效');
  const path = join(store.rawRoot, 'assets', asset),
    stats = lstatSync(path);
  if (!stats.isFile() || !stats.size) throw new AppError('附件为空或无法读取', 500);
  if (expectedSizes?.size && ![...expectedSizes].every(size => stats.size === size))
    throw new AppError('附件校验失败', 500);
  return { path, size: stats.size };
}

export function verifyReadback(
  store,
  catalog,
  {
    id,
    snapshotId,
    kind,
    policy,
    range,
    window,
    localOriginal,
    legacyChatArchive,
    existingCoverage = false,
    evidence,
    preVerifiedAssets,
  }
) {
  const issues = [],
    verifiedArtifacts = {},
    assetKeys = new Set(),
    assets = new Map();
  let linkedFiles = new Map();
  const fail = (part, reason, detail) => issues.push(syncGap(part, reason, detail));
  const addAsset = (row, part, { historical = existingCoverage } = {}) => {
    const key = assetKey(row);
    if (!row.asset) {
      const link = part === 'attachments' && linkedFiles.get(row.id);
      if (link && (!row.token || row.token === link.token)) return;
      fail(part, labels[part] + '缺少本地文件', { assetKey: key, messageId: row.messageId });
      return;
    }
    if (!assets.has(row.asset))
      assets.set(row.asset, { entries: new Map(), current: false, sizes: new Set() });
    const bucket = assets.get(row.asset);
    if (!historical) bucket.current = true;
    if (Number.isInteger(row.size) && row.size > 0) bucket.sizes.add(row.size);
    bucket.entries.set(part + ':' + key, {
      part,
      key,
      token: row.token || row.src,
      messageId: row.messageId,
    });
  };
  try {
    const snapshot = store.readSnapshot(snapshotId, { fresh: true });
    const aggregate = kind === 'chat' && !localOriginal && !legacyChatArchive;
    const reader = legacyChatArchive ? catalog.library : catalog;
    const detail = reader.detail({
      id,
      snapshotId: aggregate ? undefined : snapshotId,
      usage: 'all',
      from: range?.from,
      to: range?.to,
      readback: aggregate,
    });
    const coverage = snapshot.source?.coverage || {};
    const parts = new Set(policy?.parts || []);
    if (kind === 'document' && parts.has('attachments')) {
      linkedFiles = verifiedVideoReferences(snapshot);
      if (linkedFiles.size !== (coverage.linkedVideoAttachments || 0))
        fail('attachments', '大视频链接与当前文档的附件清单不一致');
    }
    const wantsFile = (row, part = filePart(row)) =>
      localOriginal ||
      legacyChatArchive ||
      kind === 'manual' ||
      parts.has(part) ||
      (kind === 'chat' && parts.has('attachments')) ||
      (partIsImage(row) &&
        parts.has('comments') &&
        (row.commentId || String(row.id).startsWith('comment-image-')));
    if (kind === 'meeting' && !localOriginal) {
      if (parts.has('transcript')) {
        const turns = (snapshot.blocks || []).filter(row => row.type === 'transcript' && text(row));
        if (confirmedEmptyMeetingPart(snapshot, 'transcript'))
          verifiedArtifacts.transcript = { count: 0, status: 'absent' };
        else if (!detail.navigation?.turns || !turns.length)
          fail('transcript', '未能从资料库读到会议逐字稿');
        else verifiedArtifacts.transcript = { count: turns.length };
      }
      if (parts.has('summary')) {
        if (confirmedEmptyMeetingPart(snapshot, 'summary'))
          verifiedArtifacts.summary = { count: 0, status: 'absent' };
        else if (!meetingSummary(snapshot)) fail('summary', '未能从资料库读到飞书会议总结');
        else verifiedArtifacts.summary = { count: 1 };
      }
      if (parts.has('recording')) {
        const recordings = meetingRecordings(snapshot);
        if (confirmedEmptyMeetingPart(snapshot, 'recording'))
          verifiedArtifacts.recording = { count: 0, status: 'absent' };
        else if (!recordings.length) fail('recording', '未能从资料库读到会议录音');
        else for (const row of recordings) addAsset(row, 'recording');
      }
      if (parts.has('roster')) {
        const members =
          snapshot.source?.participantDirectory?.members ??
          snapshot.original?.participants?.participants ??
          snapshot.source?.participants;
        if (!Array.isArray(members) || !members.length)
          fail('roster', '未能从资料库读到参会人名单');
        else verifiedArtifacts.roster = { count: members.length };
        if (evidence)
          evidence.rosterIds = new Set(
            (members || []).map(row => row.openId || row.open_id || row.id).filter(Boolean)
          );
      }
      if (!meetingParts.some(part => parts.has(part))) fail('body', '采集策略未指定会议产物');
    } else if (aggregate) {
      const allBlocks = chatMessageBlocks(snapshot);
      const unidentified = allBlocks.filter(
        row => !row.messageId && /^unidentified-\d+$/.test(row.id)
      );
      const messages = allBlocks.filter(row => !unidentified.includes(row));
      const stored = new Map(detail.items.map(row => [messageKey(row), row]));
      if (evidence) {
        evidence.messages = stored;
        evidence.checkedMessages = new Map(
          messages
            .filter(
              row =>
                row.revisionSource === 'message' &&
                !row.revisionUncertain &&
                typeof row.edited === 'boolean' &&
                typeof row.deleted === 'boolean' &&
                /^\d{13}$/.test(String(row.updatedAt)) &&
                Number.isFinite(Date.parse(row.createdAt))
            )
            .map(row => [messageKey(row), row])
        );
      }
      if (
        (!existingCoverage &&
          (allBlocks.length !== snapshot.blocks.length ||
            unidentified.length !== (coverage.unidentifiedMessages || 0) ||
            coverage.messages > messages.length ||
            messages.some(row => !stored.has(messageKey(row)) || !readableMessage(row)))) ||
        ((!evidence || !existingCoverage) && detail.items.some(row => !readableMessage(row))) ||
        (!allBlocks.length && parts.has('messages') && window?.complete !== true)
      )
        fail('messages', '未能从资料库合并视图读到本次消息');
      else verifiedArtifacts.messages = { count: detail.total };
      if (parts.has('members') && coverage.membersComplete === true && !detail.memberSnapshot)
        fail('members', '未能从资料库读到群成员名单');
      else if (parts.has('members') && detail.memberSnapshot)
        verifiedArtifacts.members = { count: detail.memberSnapshot.items?.length || 0 };
      const byVersion = new Map();
      for (const row of detail.items) {
        if (row.deleted || row.revisionUncertain) continue;
        if (!byVersion.has(row.snapshotId)) byVersion.set(row.snapshotId, []);
        byVersion.get(row.snapshotId).push(row.blockId);
        if (!readableMessage(row) && evidence)
          fail('messages', '资料库中的消息无法读出', { messageId: messageKey(row) });
        if (row.asset && wantsFile(row))
          addAsset({ ...row, messageId: messageKey(row) }, filePart(row), {
            historical: existingCoverage || row.snapshotId !== snapshotId,
          });
      }
      for (const [version, blocks] of byVersion) {
        if (version === snapshotId && !existingCoverage) continue;
        const storedSnapshot = store.readSnapshot(version);
        const selected = selectedChatAssets(storedSnapshot, blocks);
        const historical = existingCoverage || version !== snapshotId;
        for (const row of selected.media)
          if (wantsFile(row)) addAsset(row, filePart(row), { historical });
        for (const row of selected.attachments)
          if (wantsFile(row, 'attachments')) addAsset(row, 'attachments', { historical });
      }
    } else {
      const nextPage = offset => reader.detail({ id, snapshotId, usage: 'all', offset });
      if (!documentBody(snapshot, detail, localOriginal || kind === 'manual', nextPage))
        fail('body', '从资料库读到的原文为空');
      else verifiedArtifacts.body = { count: detail.total };
      if (parts.has('comments')) {
        const comments = catalog.detail({
          id,
          snapshotId,
          section: 'comments',
          usage: 'all',
          limit: 1,
        });
        const replies = (snapshot.comments || []).reduce((sum, row) => sum + replyCount(row), 0);
        if (
          coverage.commentsRead?.count > comments.total ||
          coverage.commentsRead?.replies > replies
        )
          fail('comments', '评论或回复数量少于原文声明', {
            expectedCount: coverage.commentsRead?.count,
            expectedReplies: coverage.commentsRead?.replies,
          });
        else verifiedArtifacts.comments = { count: comments.total, replies };
      }
    }
    const files = fileRows(snapshot);
    if (!existingCoverage) {
      for (const row of snapshot.media || []) if (wantsFile(row)) addAsset(row, filePart(row));
      for (const row of snapshot.attachments || [])
        if (wantsFile(row, 'attachments')) addAsset(row, 'attachments');
      for (const row of snapshot.blocks || [])
        if (
          (row.asset || ['image', 'img', 'attachment', 'file'].includes(row.type)) &&
          wantsFile(row) &&
          !assets.has(row.asset)
        )
          addAsset(
            kind === 'document' ? documentBlockWithAsset(row, snapshot) : row,
            filePart(row)
          );
    }
    if (localOriginal || kind === 'manual')
      for (const row of snapshot.original?.attachments || [])
        if (row.asset && !assets.has(row.asset)) addAsset(row, 'attachments');
    if (kind === 'document') {
      for (const row of snapshot.components || []) {
        if (
          row.excluded ||
          !(partIsImage(row) || ['file', 'attachment'].includes(row.type)) ||
          !wantsFile(row)
        )
          continue;
        if (
          ![...files, ...snapshot.blocks].some(
            file =>
              file.asset &&
              ((row.id && file.id === row.id) ||
                (row.token && file.token === row.token) ||
                (row.src && file.src === row.src) ||
                file.asset === row['captured-asset'])
          )
        )
          addAsset(row, filePart(row));
      }
    }
    if (
      !existingCoverage &&
      wantsFile({ type: 'image' }) &&
      coverage.media?.saved > files.filter(row => row.asset && partIsImage(row)).length
    )
      fail('images', '本地图片清单少于采集结果声明');
    const counts = {};
    for (const [asset, bucket] of assets) {
      const { entries, current, sizes } = bucket;
      try {
        if (!current) verifyHistoricalAsset(store, asset, sizes);
        else if (preVerifiedAssets?.has(asset))
          catalog.library.verifyAsset(asset, { fresh: false });
        else catalog.library.verifyAsset(asset, { fresh: true });
        assetKeys.add(asset);
        for (const { key, token, messageId } of entries.values()) {
          if (key) assetKeys.add(key);
          if (token) assetKeys.add(token);
          if (evidence && messageId) {
            evidence.chatWithAssets ??= new Set();
            evidence.chatWithAssets.add(messageId);
          }
        }
        for (const part of new Set([...entries.values()].map(entry => entry.part)))
          counts[part] = (counts[part] || 0) + 1;
      } catch (error) {
        for (const { part, key, messageId } of entries.values())
          fail(part, labels[part] + (error.code === 'ENOENT' ? '本地文件缺失' : '为空或校验失败'), {
            assetKey: key,
            asset,
            ...(messageId && { messageId }),
          });
      }
    }
    for (const part of ['images', 'attachments', 'recording'])
      if (
        parts.has(part) ||
        counts[part] ||
        (part === 'images' && kind === 'chat' && parts.has('attachments'))
      )
        verifiedArtifacts[part] = {
          count: counts[part] || 0,
          ...(part === 'attachments' && linkedFiles.size && { linked: linkedFiles.size }),
        };
  } catch (error) {
    fail(
      kind === 'chat' && range ? 'messages' : 'body',
      error.code === 'ENOENT' ? '资料库原件缺失' : '无法从资料库打开原文',
      { snapshotId }
    );
  }
  return {
    status: issues.length ? 'failed' : 'passed',
    issues,
    verifiedArtifacts,
    assetKeys: [...assetKeys],
    ...(linkedFiles.size && {
      linkedFileKeys: [...linkedFiles.values()].flatMap(row => [row.id, row.token]),
    }),
  };
}
