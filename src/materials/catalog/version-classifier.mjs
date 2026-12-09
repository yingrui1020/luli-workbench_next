import { canonical, plain } from '../../shared/storage-utils.mjs';
import { orderedLcsPairs, pairTableGap } from '../store/source-diff.mjs';

const same = (a, b) => canonical(a) === canonical(b);
const heading = row => /^(h[1-9]\d*|heading(?:[-_]?[1-9]\d*)?)$/i.test(row.type || '');
const tableRow = row => ['row', 'sheet-row', 'table-row'].includes(row.type);
const tableKeyOf = row =>
  tableRow(row)
    ? (row.tableId ??
      row.table ??
      row.sheet ??
      (row.type === 'table-row' ? row.id?.match(/^(.+)-r\d+$/)?.[1] : null) ??
      null)
    : null;
const body = snapshot =>
  (snapshot.blocks || []).filter(
    row =>
      ![
        'title',
        'comment',
        'image',
        'img',
        'image-ocr',
        'attachment',
        'file',
        'component-placeholder',
      ].includes(row.type) &&
      !row.inTableCell &&
      (!row.cellId || tableRow(row))
  );
const rowText = row => (row.cells ? canonical(row.cells) : String(row.text || '').trim());
const unit = row => ({
  type: row.type || 'paragraph',
  text: rowText(row),
  style: row.style ?? row.format,
});
function nativeStyles(snapshot) {
  const result = new Map();
  for (const node of snapshot.original?.nativeGraph?.blocks || []) {
    const content = Object.values(node).find(value => Array.isArray(value?.elements));
    if (!content) continue;
    const inline = content.elements
      .map(element => element.text_run?.text_element_style)
      .filter(style => style && Object.keys(style).length);
    if (content.style || inline.length) result.set(node.block_id, { block: content.style, inline });
  }
  return result;
}

const structure = snapshot => {
  const blocks = body(snapshot);
  const bitable = snapshot.original?.bitable;
  return {
    headings: blocks.filter(heading).map(row => [row.type, row.id, plain(row.text)]),
    tables: (snapshot.tables || []).map(table => [
      table.sheet || table.id || table.token,
      table.name,
      table.column_count,
    ]),
    rowSchemas: [
      ...new Set(
        blocks
          .filter(tableRow)
          .filter(row => row.sheet || row.table || row.columnLabels)
          .map(row => canonical([row.sheet || row.table, row.columnLabels]))
      ),
    ],
    mergedCells: blocks
      .filter(row => row.cellDetails?.some(cell => cell.rowSpan > 1 || cell.colSpan > 1))
      .map(row => [
        row.table || row.sheet || row.id,
        row.cellDetails.map(cell => [cell.rowSpan, cell.colSpan]),
      ]),
    view: bitable && { fields: bitable.fields, filter: bitable.view?.filter },
  };
};

// Count insertions, deletions and substitutions between the unchanged edges.
function editDistance(before, after, limit) {
  let start = 0,
    end = 0;
  const shared = Math.min(before.length, after.length);
  while (start < shared && before[start] === after[start]) start++;
  while (end < shared - start && before.at(-end - 1) === after.at(-end - 1)) end++;
  before = before.slice(start, before.length - end);
  after = after.slice(start, after.length - end);
  if (before.length > after.length) [before, after] = [after, before];
  if (!before.length || after.length - before.length >= limit) return Math.min(limit, after.length);

  // The bits represent the vertical differences in one column of the edit
  // distance matrix, so long paragraphs do not need a quadratic-size array.
  const positions = new Map();
  let bit = 1n;
  for (let index = 0; index < before.length; index++, bit <<= 1n)
    positions.set(before[index], (positions.get(before[index]) || 0n) | bit);
  const last = bit >> 1n;
  let positive = -1n,
    negative = 0n,
    distance = before.length;
  for (let index = 0; index < after.length; index++) {
    const matches = positions.get(after[index]) || 0n;
    const vertical = matches | negative;
    const horizontal = (((matches & positive) + positive) ^ positive) | matches;
    const increase = negative | ~(horizontal | positive);
    const decrease = positive & horizontal;
    if (increase & last) distance++;
    else if (decrease & last) distance--;
    if (distance - (after.length - index - 1) >= limit) return limit;
    const shifted = (increase << 1n) | 1n;
    positive = (decrease << 1n) | ~(vertical | shifted);
    negative = shifted & vertical;
  }
  return Math.min(limit, distance);
}

function changedUnits(before, after, value) {
  const old = new Map(before.map((row, index) => [row.id ?? index, value(row)]));
  const added = [],
    changes = [];
  for (const [index, row] of after.entries()) {
    const key = row.id ?? index,
      current = value(row);
    if (old.has(key)) {
      if (!same(old.get(key), current)) changes.push([old.get(key), current]);
      old.delete(key);
    } else added.push(current);
  }
  // A parser can assign a new identifier to exactly the same passage.
  const removed = new Map();
  for (const entry of old.values()) {
    const key = canonical(entry);
    removed.set(key, { entry, count: (removed.get(key)?.count || 0) + 1 });
  }
  for (const entry of added) {
    const match = removed.get(canonical(entry));
    if (match?.count) match.count--;
    else changes.push([null, entry]);
  }
  for (const { entry, count } of removed.values())
    for (let index = 0; index < count; index++) changes.push([entry, null]);
  return changes;
}

function bodyChange(previous, next) {
  const bitable = next.original?.bitable || previous.original?.bitable;
  const rows = snap => snap.original?.bitable?.records || [];
  const compareNativeStyle = previous.original?.nativeGraph && next.original?.nativeGraph;
  const passages = snap => {
    const blocks = body(snap).filter(
      row => !bitable || (!tableRow(row) && row.id !== 'view-fields')
    );
    if (blocks.length || bitable) {
      if (!compareNativeStyle) return blocks;
      const styles = nativeStyles(snap);
      return blocks.map(row => ({
        ...row,
        style: row.style ?? row.format ?? styles.get(row.sourceBlockId || row.id),
      }));
    }
    const raw =
      snap.original?.text ??
      snap.text ??
      snap.raw ??
      (typeof snap.original === 'string' ? snap.original : snap.original?.xml);
    return typeof raw === 'string' && raw.trim() ? [{ id: 'original', text: raw }] : [];
  };
  const before = passages(previous),
    after = passages(next);
  const beforeNonTable = before.filter(row => tableKeyOf(row) === null),
    afterNonTable = after.filter(row => tableKeyOf(row) === null);
  const changes = changedUnits(beforeNonTable, afterNonTable, unit);
  const oldTables = Map.groupBy(
    before.filter(row => tableKeyOf(row) !== null),
    tableKeyOf
  );
  const newTables = Map.groupBy(
    after.filter(row => tableKeyOf(row) !== null),
    tableKeyOf
  );
  for (const tableId of new Set([...oldTables.keys(), ...newTables.keys()])) {
    const oldRows = oldTables.get(tableId) || [],
      newRows = newTables.get(tableId) || [];
    const lcs = orderedLcsPairs(oldRows, newRows, row => canonical(unit(row)));
    let prevO = -1,
      prevN = -1;
    for (const [oIdx, nIdx] of [...lcs, [oldRows.length, newRows.length]]) {
      const gap = pairTableGap(oldRows.slice(prevO + 1, oIdx), newRows.slice(prevN + 1, nIdx));
      for (const [oldRow, newRow] of gap.paired) {
        const oldUnit = unit(oldRow),
          newUnit = unit(newRow);
        if (!same(oldUnit, newUnit)) changes.push([oldUnit, newUnit]);
      }
      for (const delRow of gap.deleted) changes.push([unit(delRow), null]);
      for (const addRow of gap.added) changes.push([null, unit(addRow)]);
      prevO = oIdx;
      prevN = nIdx;
    }
  }
  const seqToken = row => (tableKeyOf(row) !== null ? `table:${tableKeyOf(row)}` : `id:${row.id}`);
  const collapseSeq = entries =>
    entries
      .map(seqToken)
      .filter((token, idx, arr) => !token.startsWith('table:') || token !== arr[idx - 1]);
  const oldSeq = collapseSeq(before),
    newSeq = collapseSeq(after);
  const oldSeqSet = new Set(oldSeq),
    newSeqSet = new Set(newSeq);
  const reordered = !same(
    oldSeq.filter(token => newSeqSet.has(token)),
    newSeq.filter(token => oldSeqSet.has(token))
  );
  const recordChanges = changedUnits(rows(previous), rows(next), row => row.values).length;
  const total = Math.max(
    1,
    ...[before, after].map(entries => entries.reduce((sum, row) => sum + rowText(row).length, 0))
  );
  const limit = Math.ceil(total * 0.15);
  let edited = 0;
  for (const [a, b] of changes) {
    edited += editDistance(a?.text || '', b?.text || '', Math.max(1, limit - edited));
    if (edited >= limit) break;
  }
  return {
    count: Math.max(changes.length + recordChanges, Number(reordered)),
    ratio: Math.max(
      edited / total,
      recordChanges / Math.max(1, rows(previous).length, rows(next).length)
    ),
  };
}

export const partIsImage = row =>
  ['image', 'img', 'whiteboard', 'image-ocr'].includes(row.type) ||
  /^image\//.test(row.mime || '') ||
  /\.(png|jpg|gif|webp)$/.test(row.asset || '');

export const meetingRecordings = snapshot =>
  [...(snapshot.media || []), ...(snapshot.attachments || [])].filter(
    item => item.type === 'recording' || /^(audio|video)\//.test(item.mime || '')
  );
function summaryContents(value) {
  if (typeof value === 'string') return value.trim();
  if (Array.isArray(value)) return value.map(summaryContents).filter(Boolean).join('\n');
  if (!value || typeof value !== 'object') return '';
  return [
    'summary',
    'content',
    'text',
    'outline',
    'overview',
    'sections',
    'points',
    'markdown',
    'document',
  ]
    .map(key => summaryContents(value[key]))
    .filter(Boolean)
    .join('\n');
}

export const meetingSummary = snapshot =>
  summaryContents(
    snapshot.derived?.summary ??
      snapshot.derived?.noteMarkdown ??
      snapshot.original?.summaryDocument
  );

function files(snapshot, comments) {
  const found = new Map();
  const entries = [
    ...(snapshot.blocks || []).filter(
      row => row.asset && !['comment', 'image-ocr'].includes(row.type)
    ),
    ...(snapshot.media || []),
    ...(snapshot.attachments || []),
  ];
  for (const row of entries) {
    const file =
      row.asset ||
      (row.representation === 'source_link' &&
        JSON.stringify([row.token, row.name, row.sourceSize]));
    if ((!!row.commentId || String(row.id).startsWith('comment-image-')) !== comments || !file)
      continue;
    found.set(row.id || row.token || row.name || row.asset, file);
  }
  return found;
}
function fileChanges(previous, next, comments = false) {
  const before = files(previous, comments),
    after = files(next, comments);
  return {
    replacedOrRemoved: [...before].some(([id, asset]) => after.get(id) !== asset),
    added: [...after].some(([id]) => !before.has(id)),
  };
}
function comments(snapshot) {
  const reply = row => [
    row.id || row.comment_id || row.reply_id,
    row.is_solved,
    row.text,
    row.content,
    row.extra?.image_list,
  ];
  const entries = snapshot.comments || [];
  return entries.length
    ? entries.map(row => [...reply(row), (row.replies || row.reply_list?.replies || []).map(reply)])
    : (snapshot.blocks || []).filter(b => b.type === 'comment').map(b => [b.id, b.text]);
}
const decision = (versionBump, versionReason, keepSnapshot = versionBump !== 'none') => ({
  versionBump,
  versionReason,
  keepSnapshot,
});

function classifyDocument(previous, next, sameRevision, pendingItems) {
  if (previous.source?.title != null && previous.source.title !== next.source?.title)
    return decision('major', '文档标题变更');
  const assets = fileChanges(previous, next);
  const missingFiles = previous.source?.coverage;
  const supplement =
    sameRevision &&
    assets.added &&
    (missingFiles?.media?.saved < missingFiles?.media?.total ||
      missingFiles?.attachmentsCoverage?.complete === false ||
      [...(previous.media || []), ...(previous.attachments || [])].some(
        row => !row.asset && row.representation !== 'source_link'
      ) ||
      pendingItems.some(item => item.itemType === 'document_attachments'));
  if (assets.replacedOrRemoved || (assets.added && !supplement))
    return decision('major', '正文图片或附件增删、替换');
  if (!same(structure(previous), structure(next)))
    return decision('major', '章节、表格结构或多维表格字段与筛选发生变化');
  const change = bodyChange(previous, next);
  if (change.ratio >= 0.15 || change.count > 5)
    return decision('major', '正文或表格记录改动达到主版本标准');
  if (change.count || change.ratio) return decision('minor', '正文或表格内容小幅调整');
  if (supplement) return decision('minor', '补齐同一飞书版本的图片或附件');
  const commentImages = fileChanges(previous, next, true);
  if (
    !same(comments(previous), comments(next)) ||
    commentImages.added ||
    commentImages.replacedOrRemoved
  )
    return decision('minor', '评论或回复有更新');
  return decision('none', '原文内容无变化');
}

export function classifyVersion(kind, previous, next, { revision, pendingItems = [] } = {}) {
  if (kind === 'chat') return decision('none', '群聊按时间线合并', true);
  if (!previous) return decision('initial', '首次保存原文');
  if (kind === 'meeting') {
    const transcript = snapshot =>
      (snapshot.blocks || [])
        .filter(row => row.type === 'transcript' && row.text?.trim())
        .map(row => [row.startMs, row.endMs, row.text.trim()]);
    const audio = snapshot =>
      [
        ...new Set(
          meetingRecordings(snapshot)
            .map(item => item.asset)
            .filter(Boolean)
        ),
      ].sort();
    const before = [transcript(previous), audio(previous)],
      after = [transcript(next), audio(next)];
    if (after.some((entries, index) => entries.length && !before[index].length))
      return decision('major', '补齐会议逐字稿或录音');
    if (same(before, after) && !same(meetingSummary(previous), meetingSummary(next)))
      return decision('minor', '飞书会议总结已补齐或更新');
    return decision(
      'none',
      same(before, after) ? '会议产物无变化' : '保留本次核验通过的会议产物',
      !same(before, after)
    );
  }
  if (kind === 'manual') {
    const assets = fileChanges(previous, next);
    const change = bodyChange(previous, next);
    if (assets.added || assets.replacedOrRemoved || change.ratio >= 0.15 || change.count > 5)
      return decision('major', '正文或附件有较大变更');
    if (change.count || change.ratio || previous.source?.summary !== next.source?.summary)
      return decision('minor', '小幅补充正文或备注');
    return decision('none', '人工材料原文无变化');
  }
  const older = revision ?? previous.source?.revision,
    newer = next.source?.revision;
  return classifyDocument(
    previous,
    next,
    older != null && newer != null && String(older) === String(newer),
    pendingItems
  );
}

export function nextVersionLabel(previous, bump) {
  if (bump === 'initial') return 'V1';
  if (bump === 'none') return previous ?? null;
  const [major, minor = 0] = (previous || 'V1').slice(1).split('.').map(Number);
  return bump === 'major' ? 'V' + (major + 1) : 'V' + major + '.' + (minor + 1);
}

export function displayVersions(store, source, versions = store.versions(source.id)) {
  let legacyNumber = versions.filter(version => !version.versionBump).length;
  return versions.map(version => ({
    ...version,
    versionLabel:
      source.kind === 'chat'
        ? null
        : version.versionBump
          ? version.versionLabel
          : 'V' + legacyNumber--,
    versionBump: version.versionBump || null,
    versionReason: version.versionReason || null,
  }));
}
