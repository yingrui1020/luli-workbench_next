import { canonical, digest, plain } from '../../shared/storage-utils.mjs';
import {
  citationText,
  dictionaryBlock,
  dictionaryMeaning,
} from '../../shared/dictionary-evidence.mjs';
import { materialTime } from '../../shared/material-record.mjs';
import { chatMessageBlocks } from '../../shared/chat-messages.mjs';

export const PARSER_VERSION = 'ontology-blocks-2';
const contents = block => ({
  type: block.type,
  text: plain(block.text),
  heading: plain(block.heading),
  cells: block.cells,
  asset: block.asset,
  originBlock: block.originBlock,
  sheet: block.sheet,
  row: block.row,
});
export const blockFingerprint = block => digest(contents(block));
export function contextOf(snapshot, id) {
  const blocks = snapshot.blocks || [],
    index = blocks.findIndex(block => block.id === id);
  if (index < 0) return null;
  return {
    heading: blocks[index].heading || '',
    before: blocks.slice(Math.max(0, index - 2), index).map(contents),
    after: blocks.slice(index + 1, index + 3).map(contents),
    publishedAt: snapshot.source?.publishedAt || null,
    revisedAt: snapshot.source?.revisedAt || null,
    sourceScope: snapshot.source?.scope || null,
  };
}
export function compareSnapshots(previous, next) {
  if (!previous)
    return {
      kind: 'initial',
      added: (next.blocks || []).map(block => block.id),
      changed: [],
      removed: [],
      unchanged: [],
      imageChanges: (next.media || []).map(image => image.id),
    };
  const before = new Map((previous.blocks || []).map(block => [block.id, block]));
  const after = new Map((next.blocks || []).map(block => [block.id, block]));
  const added = [],
    changed = [],
    removed = [],
    unchanged = [];
  let dictionaryChanged = false;
  for (const [id, block] of after) {
    const entries = dictionaryMeaning(next, block),
      oldEntries = dictionaryMeaning(previous, before.get(id));
    const changedCards = canonical(entries || []) !== canonical(oldEntries || []);
    if (changedCards) dictionaryChanged = true;
    if (!before.has(id)) added.push(id);
    else if (
      changedCards ||
      blockFingerprint(block) !== blockFingerprint(before.get(id)) ||
      canonical(contextOf(previous, id)) !== canonical(contextOf(next, id))
    )
      changed.push(id);
    else unchanged.push(id);
  }
  for (const [id, block] of before)
    if (!after.has(id)) {
      removed.push(id);
      if (dictionaryMeaning(previous, block)) dictionaryChanged = true;
    }
  const images = new Map(
    (previous.media || []).map(image => [image.id, image.asset || image.error])
  );
  const imageChanges = (next.media || [])
    .filter(image => images.get(image.id) !== (image.asset || image.error))
    .map(image => image.id);
  const removedImages = (previous.media || [])
    .filter(image => !(next.media || []).some(other => other.id === image.id))
    .map(image => image.id);
  const sameOriginal =
    !!previous.original &&
    !!next.original &&
    canonical(previous.original) === canonical(next.original);
  const metadataChanged =
    canonical({
      publishedAt: previous.source?.publishedAt,
      revisedAt: previous.source?.revisedAt,
      scope: previous.source?.scope,
    }) !==
    canonical({
      publishedAt: next.source?.publishedAt,
      revisedAt: next.source?.revisedAt,
      scope: next.source?.scope,
    });
  const kind =
    !added.length &&
    !changed.length &&
    !removed.length &&
    !imageChanges.length &&
    !removedImages.length &&
    !metadataChanged
      ? 'unchanged'
      : sameOriginal &&
          !dictionaryChanged &&
          !metadataChanged &&
          !imageChanges.length &&
          !removedImages.length
        ? 'parser_only'
        : 'changed';
  return { kind, added, changed, removed, unchanged, imageChanges, removedImages, metadataChanged };
}

export function locateQuote(snapshot, evidence) {
  const quote = plain(evidence.quote);
  if (!quote) return null;
  const matches = (snapshot.blocks || []).filter(block =>
    plain(citationText(dictionaryBlock(snapshot, block), evidence)).includes(quote)
  );
  const exact = matches.find(block => block.id === evidence.blockId);
  return exact || (matches.length === 1 ? matches[0] : null);
}

const sensitivePatterns = [
  [
    '数字',
    /\p{N}|[零〇一二两三四五六七八九十百千万亿壹贰叁肆伍陆柒捌玖拾佰仟]+\s*(?:元|块钱|个|人|件|名|次|天|日|周|月|年|点|时|分|秒|岁|折|成|倍)/u,
  ],
  [
    '金额',
    /\p{Sc}|金额|预算|人民币|美元|港币|欧元|(?:\p{N}|[零〇一二两三四五六七八九十百千万亿壹贰叁肆伍陆柒捌玖拾佰仟])\s*(?:万?元|块钱)|\b(?:CNY|RMB|USD|HKD|EUR)\b/iu,
  ],
  [
    '日期或时间',
    /\d{1,4}\s*[-/.]\s*\d{1,2}(?:\s*[-/.]\s*\d{1,2})?|\d{1,2}\s*:\s*\d{2}|(?:\p{N}|[零〇一二两三四五六七八九十])\s*(?:年|月|日|号|天|点|时|分钟|秒)|(?:星期|周)[一二三四五六日天]|日期|时段|今天|明天|昨天|工作日|自然日|早上|上午|中午|下午|晚上|凌晨|午夜|月底|月初/u,
  ],
  [
    '比例',
    /[%‰‱]|百分之|千分之|万分之|比例|占比|折扣|(?:\p{N}|[一二两三四五六七八九十])\s*(?:折|成|倍)/u,
  ],
  [
    '门槛或阈值',
    /门槛|阈值|上限|下限|至少|至多|最多|最少|不超过|不低于|低于|高于|不少于|不多于|未达|达到|超过|[<>≤≥≦≧]/u,
  ],
  [
    '范围、条件或否定',
    /含|仅|不|未|除外|排除|取消|暂停|停止|调整|提升|降低|必须|禁止|改为|起|截止|截至|以内|以上|以下|以外|范围|适用|条件|只限|限于|无须|无需|无效|除非|否则/u,
  ],
];

export function detectSensitiveMinorChanges(diffEntries) {
  const snippets = diffEntries.flatMap(({ beforeText, afterText, deletedText }) =>
    [beforeText, afterText, deletedText]
      .filter(value => typeof value === 'string')
      .map(value => value.normalize('NFKC'))
  );
  const reasons = sensitivePatterns
    .filter(([, pattern]) => snippets.some(text => pattern.test(text)))
    .map(([label]) => label);
  return { sensitive: reasons.length > 0, reasons };
}

const rowNumber = block => block.row ?? block.tableRow ?? null;
const tableIdOf = block =>
  block.tableId ??
  block.table ??
  block.sheet ??
  (block.type === 'table-row' ? block.id.match(/^(.+)-r\d+$/)?.[1] : null) ??
  null;
const originalText = block => block.text ?? (block.cells || []).join(' | ');
const sectionOf = block => block.sectionHeading ?? block.heading ?? '';
const normalizeSpaces = value => {
  if (typeof value === 'string') return plain(value);
  if (Array.isArray(value)) return value.map(normalizeSpaces);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, normalizeSpaces(item)])
    );
  return value;
};

function diffContent(snapshot, block) {
  return canonical(
    normalizeSpaces({
      ...contents(block),
      heading: sectionOf(block),
      text: originalText(block),
      tableId: tableIdOf(block),
      row: rowNumber(block),
      columnLabels: block.columnLabels,
      tableColumn: block.tableColumn,
      cellDetails: block.cellDetails,
      commentId: block.commentId,
      reference: block.reference,
      dictionaryEntries: dictionaryMeaning(snapshot, block),
    })
  );
}

function tableHeaders(blocks) {
  return Map.groupBy(
    blocks.filter(block => block.row === 1 && tableIdOf(block) !== null),
    tableIdOf
  );
}

function imageContents(snapshot) {
  return (snapshot.media || [])
    .map(({ id, asset, originBlock, commentId, table, tableRow, tableColumn }) => ({
      id,
      asset,
      originBlock,
      commentId,
      table,
      tableRow,
      tableColumn,
    }))
    .sort((a, b) => String(a.id).localeCompare(String(b.id)));
}

export function buildBeforeAfterDiff(previousSnapshot, currentSnapshot) {
  const previous = previousSnapshot || {};
  const beforeBlocks = previous.blocks || [];
  const afterBlocks = currentSnapshot.blocks || [];
  const before = new Map(beforeBlocks.map(block => [block.id, block]));
  const after = new Map(afterBlocks.map(block => [block.id, block]));
  const oldHeaders = tableHeaders(beforeBlocks);
  const newHeaders = tableHeaders(afterBlocks);
  const headerBlockIds = new Set();
  const changed = [];
  const deleted = [];
  const added = [];
  const sensitivityEntries = [];
  const includeHeaders = (headers, tableId) => {
    const rows = headers.get(tableId) || [];
    for (const header of rows) headerBlockIds.add(header.id);
    return rows.length ? rows.map(originalText).join('\n') : null;
  };
  const context = (block, headers) => ({
    blockId: block.id,
    sectionHeading: sectionOf(block),
    tableHeaderRow:
      includeHeaders(headers, tableIdOf(block)) ?? block.columnLabels?.join(' | ') ?? null,
    tableId: tableIdOf(block),
    row: rowNumber(block),
  });
  const sensitivityText = block =>
    [originalText(block), ...(block.cells || []), ...(block.columnLabels || [])].join('\n');
  for (const block of afterBlocks) {
    const old = before.get(block.id);
    if (!old) {
      includeHeaders(oldHeaders, tableIdOf(block));
      added.push({ ...context(block, newHeaders), afterText: originalText(block) });
      sensitivityEntries.push({ afterText: sensitivityText(block) });
    } else if (diffContent(previous, old) !== diffContent(currentSnapshot, block)) {
      const oldHeader = includeHeaders(oldHeaders, tableIdOf(old));
      const details = context(block, newHeaders);
      changed.push({
        ...details,
        tableHeaderRow: details.tableHeaderRow ?? oldHeader,
        beforeText: originalText(old),
        afterText: originalText(block),
      });
      sensitivityEntries.push({
        beforeText: sensitivityText(old),
        afterText: sensitivityText(block),
      });
    }
  }
  for (const block of beforeBlocks) {
    if (after.has(block.id)) continue;
    const details = context(block, oldHeaders);
    const newHeader = includeHeaders(newHeaders, tableIdOf(block));
    deleted.push({
      ...details,
      tableHeaderRow: details.tableHeaderRow ?? newHeader,
      deletedText: originalText(block),
    });
    sensitivityEntries.push({ deletedText: sensitivityText(block) });
  }
  // A pure reorder may change how readers interpret steps even when each block is unchanged.
  const orderChanged =
    canonical(beforeBlocks.map(block => block.id)) !==
    canonical(afterBlocks.map(block => block.id));
  const commentsChanged =
    canonical(normalizeSpaces(previous.comments || [])) !==
    canonical(normalizeSpaces(currentSnapshot.comments || []));
  const imagesChanged =
    canonical(imageContents(previous)) !== canonical(imageContents(currentSnapshot));
  return {
    changed,
    deleted,
    added,
    headerBlockIds: [...headerBlockIds],
    sensitiveCheck: detectSensitiveMinorChanges(sensitivityEntries),
    zeroContentChange: !changed.length && !orderChanged && !commentsChanged && !imagesChanged,
  };
}

export function buildChatIncrementalSlice(snapshot, watermark) {
  const blocks = chatMessageBlocks(snapshot);
  const byReference = new Map();
  for (const block of blocks) {
    byReference.set(block.id, block.id);
    if (block.messageId) byReference.set(block.messageId, block.id);
  }
  const boundary = materialTime(watermark?.lastMessageAt);
  const processed =
    watermark?.processedMessageIds == null ? null : new Set(watermark.processedMessageIds);
  const lastIndex =
    boundary === null && watermark?.lastMessageId
      ? blocks.findIndex(block => (block.messageId || block.id) === watermark.lastMessageId)
      : -1;
  const newBlocks = blocks.filter((block, index) => {
    const id = block.messageId || block.id;
    if (id === watermark?.lastMessageId) return false;
    const time = materialTime(block.createdAt);
    const later = boundary !== null ? time !== null && time > boundary : index > lastIndex;
    return later || (processed !== null && !processed.has(id));
  });
  const newIds = new Set(newBlocks.map(block => block.id));
  const replyIds = new Set();
  let latestMessageId = watermark?.lastMessageId ?? null;
  let latestMessageAt = watermark?.lastMessageAt ?? null;
  let latestTime = boundary;
  for (const block of newBlocks) {
    for (const reference of [block.replyTo, block.parentId, block.parent_id]) {
      const id = byReference.get(reference);
      if (id && !newIds.has(id)) replyIds.add(id);
    }
    const time = materialTime(block.createdAt);
    if (latestTime === null || (time !== null && time >= latestTime)) {
      latestMessageId = block.messageId || block.id;
      latestMessageAt = block.createdAt ?? null;
      latestTime = time;
    }
  }
  return {
    newBlockIds: [...newIds],
    replyContextBlockIds: [...replyIds],
    totalNewCount: newIds.size,
    latestMessageId,
    latestMessageAt,
    zeroContentChange: newIds.size === 0,
  };
}
