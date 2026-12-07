import { materialTime } from '../../shared/material-record.mjs';

const imageTypes = new Set(['image', 'img', 'image-ocr', 'whiteboard', 'ocr']);
const fileTypes = new Set(['attachment', 'file', 'file-link']);
const baseParts = {
  document: ['body', 'comments', 'images', 'attachments'],
  manual: ['body', 'attachments'],
  chat: ['messages', 'members', 'attachments'],
};
const originOf = row =>
  row.originBlock ||
  row.blockId ||
  row.sourceBlockId ||
  row.containerBlockId ||
  row.embeddedSource?.containerBlockId;
const isReply = row => Boolean(row.commentId || row.type === 'comment' || row.comment_id);

export function projectSnapshot(source, snapshot, policy) {
  if (!snapshot) return null;
  const parts = new Set(policy.parts || baseParts[source.kind] || []);
  const excluded = policy.excludedComponents || [];
  const manualExclusions = policy.exclude || [];
  const chat = source.kind === 'chat';
  const from = chat ? materialTime(policy.range?.from) : null,
    to = chat ? materialTime(policy.range?.to) : null;
  const timeAllowed = ms => ms != null && (from == null || ms >= from) && (to == null || ms < to);
  const pairs = new Set(excluded.map(row => row.documentId + '/' + row.blockId));
  const blocked = new Set(
    excluded
      .filter(row => (row.originalSourceId || row.sourceId) === source.id)
      .map(row => row.componentId)
  );
  const nativeId = snapshot.source?.nativeToken || snapshot.source?.nativeDocumentId;
  const allowedRefs =
    policy.allowedSyncedBlocks &&
    new Set(policy.allowedSyncedBlocks.map(row => row.documentId + '/' + row.blockId));
  const graph = new Map(
    (snapshot.original?.nativeGraph?.blocks || []).map(row => [row.block_id, row])
  );
  const absentRefs = new Set();
  function denyDescendants(id) {
    if (!id || absentRefs.has(id)) return;
    absentRefs.add(id);
    blocked.add(id);
    for (const child of graph.get(id)?.children || []) denyDescendants(child);
  }
  for (const row of excluded) if (row.documentId === nativeId) denyDescendants(row.blockId);
  for (const item of snapshot.components || []) {
    const native = item.nativeBlock?.reference_synced;
    const document = native?.source_document_id || item['src-token'];
    const root = native?.source_block_id || item['src-block-id'];
    if (
      pairs.has(document + '/' + root) ||
      (item.type === 'synced_reference' && allowedRefs && !allowedRefs.has(document + '/' + root))
    )
      blocked.add(item.id);
    if (item.type === 'synced_reference' && excluded.length && (!document || !root))
      blocked.add(item.id);
  }
  const protectedId = id =>
    Boolean(
      id && (blocked.has(id) || [...blocked].some(root => id.startsWith('sync-' + root + '-')))
    );
  const safeOrigin = row => {
    const embed = row.embeddedSource || {};
    if (
      excluded.length &&
      row.id?.startsWith('sync-') &&
      !embed.documentToken &&
      !row.containerBlockId
    )
      return false;
    if (
      allowedRefs &&
      embed.documentToken &&
      !allowedRefs.has(embed.documentToken + '/' + embed.rootBlockId)
    )
      return false;
    return (
      ![
        row.id,
        row.nativeBlock?.block_id,
        originOf(row),
        row.containerBlockId,
        embed.containerBlockId,
      ].some(protectedId) &&
      !pairs.has(embed.documentToken + '/' + embed.rootBlockId) &&
      !pairs.has(row.nativeDocumentId + '/' + (row.sourceBlockId || row.id))
    );
  };
  // A native host comment is itself a pinned original (file, comment, reply).
  // An ambiguous selected passage may include a foreign synced block: in that
  // case show only the independently located discussion and omit the selection.
  const scopedComments = new Map();
  const hostId = nativeId || snapshot.original?.nativeGraph?.documentId;
  const foreignOnly =
    hostId && excluded.length && excluded.every(rule => rule.documentId !== hostId);
  for (const comment of snapshot.comments || []) {
    let targets = comment.relation?.relation,
      extra = comment.extra;
    try {
      if (typeof targets === 'string') targets = JSON.parse(targets);
    } catch {
      targets = null;
    }
    try {
      if (typeof extra === 'string') extra = JSON.parse(extra);
    } catch {
      extra = null;
    }
    const hostRelation = targets && Object.hasOwn(targets, '22-' + hostId);
    if (
      comment.comment_id &&
      foreignOnly &&
      !originOf(comment) &&
      hostRelation &&
      extra?.content_anchor_id &&
      safeOrigin(comment)
    )
      scopedComments.set(comment.comment_id, comment);
  }
  const defaultParts =
    source.bitable || source.registrationScope?.kind === 'view'
      ? ['body']
      : baseParts[source.kind] || [];
  const reduced = defaultParts.some(part => !parts.has(part));
  const rawWindow =
    snapshot.source?.coverage?.actualWindow ||
    snapshot.source?.coverage?.window ||
    snapshot.original?.window ||
    {};
  const rawFrom = materialTime(rawWindow.from ?? rawWindow.start),
    rawTo = materialTime(rawWindow.to ?? rawWindow.end);
  const legacyWindow =
    chat &&
    (snapshot.source?.collection?.bundleId || source.collection?.bundleId) &&
    rawFrom != null &&
    rawTo != null &&
    rawFrom < rawTo &&
    (from == null || from <= rawFrom) &&
    (to == null || rawTo <= to);
  const rangeReduced =
    chat &&
    ((snapshot.blocks || []).some(
      row => row.createdAt && !timeAllowed(materialTime(row.createdAt))
    ) ||
      (from != null && rawFrom != null && rawFrom < from) ||
      (to != null && rawTo != null && rawTo > to));
  if (!reduced && !rangeReduced && !excluded.length && !blocked.size && !manualExclusions.length)
    return { ...snapshot, readScope: { restricted: false } };
  const documents = ['document', 'manual'].includes(source.kind);
  const visibleIds = new Set();
  const bodyParts = row => {
    if (row.commentId && !parts.has('comments')) return false;
    if (imageTypes.has(row.type)) return parts.has('images');
    if (fileTypes.has(row.type)) return parts.has('attachments');
    if (isReply(row)) return parts.has('comments');
    return !documents || parts.has('body');
  };
  // Free-text policy exclusions require review before any content can be provided.
  const blocks = manualExclusions.length
    ? []
    : (snapshot.blocks || []).filter(row => {
        if (!safeOrigin(row)) return false;
        if (chat)
          return (
            parts.has('messages') &&
            (timeAllowed(materialTime(row.createdAt)) ||
              (legacyWindow && !row.createdAt && !row.messageId && !row.message_id))
          );
        if (
          excluded.length &&
          (isReply(row) || imageTypes.has(row.type) || fileTypes.has(row.type)) &&
          !originOf(row) &&
          !scopedComments.has(row.commentId) &&
          !(snapshot.components || []).some(c => c.id === row.id && safeOrigin(c))
        )
          return false;
        return bodyParts(row);
      });
  for (let i = 0; i < blocks.length; i++) {
    const row = blocks[i];
    if (row.commentId && scopedComments.has(row.commentId)) blocks[i] = { ...row, heading: '评论' };
  }
  for (const row of blocks) {
    visibleIds.add(row.id);
    if (row.sourceBlockId) visibleIds.add(row.sourceBlockId);
    if (row.messageId) visibleIds.add(row.messageId);
  }
  const components = manualExclusions.length
    ? []
    : (snapshot.components || []).filter(row => safeOrigin(row) && bodyParts(row));
  for (const row of components) visibleIds.add(row.id);
  const childVisible = row => {
    if (!safeOrigin(row) || manualExclusions.length) return false;
    if (!(excluded.length || rangeReduced) || (!documents && !chat)) return true;
    if (scopedComments.has(row.commentId || row.comment_id)) return true;
    return [originOf(row), row.messageId, row.message_id, row.containerBlockId, row.id].some(
      id => id && visibleIds.has(id)
    );
  };
  const trim = (key, permit) => (permit ? (snapshot[key] || []).filter(childVisible) : []);
  const allowedPeople = new Set(
    blocks
      .flatMap(row => [
        row.authorId,
        row.sender?.id,
        row.sender?.sender_id?.open_id,
        ...(row.mentions || []).map(person => person.openId || person.id),
      ])
      .filter(Boolean)
  );
  // Old native snapshots keep user IDs on typed runs, separately from the
  // visible block text. Qualify appearances by the actual visible host block.
  if (documents && parts.has('body') && !manualExclusions.length) {
    for (const id of visibleIds) {
      const node = graph.get(id);
      if (!node || !safeOrigin({ id })) continue;
      for (const text of Object.values(node))
        for (const element of Array.isArray(text?.elements) ? text.elements : [])
          if (element.mention_user?.user_id) allowedPeople.add(element.mention_user.user_id);
    }
  }
  const keepMembers = chat && parts.has('members') && !manualExclusions.length;
  const projectedSource = Object.fromEntries(
    [
      'id',
      'kind',
      'identity',
      'url',
      'title',
      'capturedAt',
      'publishedAt',
      'revisedAt',
      'revision',
      'identityContext',
      'chatId',
      'nativeDocumentId',
      'nativeKind',
      'nativeToken',
    ]
      .filter(key => snapshot.source?.[key] !== undefined)
      .map(key => [key, snapshot.source[key]])
  );
  if (keepMembers) projectedSource.participantDirectory = snapshot.source?.participantDirectory;
  const coverage = snapshot.source?.coverage || {};
  if (chat) {
    projectedSource.coverage = Object.fromEntries(
      ['actualWindow', 'window', 'complete', 'coverageKind']
        .filter(k => coverage[k] != null)
        .map(k => [k, coverage[k]])
    );
  }
  const comments = trim('comments', parts.has('comments')).map(row => {
    if (!scopedComments.has(row.comment_id)) return row;
    const { quote, extra, relation, ...thread } = row;
    return thread;
  });
  const commentIds = new Set(comments.map(row => row.comment_id || row.id));
  const media = trim('media', chat ? parts.has('attachments') : parts.has('images')).filter(
    row => !row.commentId || commentIds.has(row.commentId)
  );
  const originals = {};
  if (chat && snapshot.original?.window) originals.window = snapshot.original.window;
  const result = {
    source: projectedSource,
    blocks,
    components,
    comments,
    media,
    attachments: trim('attachments', parts.has('attachments')),
    tables: trim('tables', parts.has('body')),
    people: (snapshot.people || []).filter(row => allowedPeople.has(row.openId)),
    original: originals,
    readScope: { restricted: true },
  };
  if (keepMembers && snapshot.memberSnapshot) result.memberSnapshot = snapshot.memberSnapshot;
  if (keepMembers && snapshot.members) result.members = snapshot.members;
  if (snapshot.parserVersion) result.parserVersion = snapshot.parserVersion;
  if (documents && snapshot.source?.coverage) {
    projectedSource.coverage = Object.fromEntries(
      [
        'complete',
        'completeWithinScope',
        'scopeReviewRequired',
        'incompleteTables',
        'linkedVideoAttachments',
      ]
        .filter(key => coverage[key] !== undefined)
        .map(key => [key, coverage[key]])
    );
    if (parts.has('comments') && !excluded.length && coverage.commentsRead)
      projectedSource.coverage.commentsRead = coverage.commentsRead;
    if (parts.has('attachments') && !excluded.length && coverage.attachmentsCoverage)
      projectedSource.coverage.attachmentsCoverage = coverage.attachmentsCoverage;
    if (parts.has('images') && !excluded.length && coverage.media)
      projectedSource.coverage.media = coverage.media;
    if (manualExclusions.length) projectedSource.coverage.scopeReviewRequired = true;
    if (excluded.length)
      projectedSource.coverage.exclusions = excluded.map(row => ({
        componentId: row.componentId,
        documentId: row.documentId,
        blockId: row.blockId,
      }));
    projectedSource.coverage.blocks = blocks.length;
  }
  return result;
}
