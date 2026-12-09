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
    /(?:不含|包含|内含|含(?!义|蓄)|仅限|仅供|仅为|仅|不得|不可|不予|不准|不能|不再|不限|不计|不退|不补|不(?!断|过|妨|久|但|料|愧|免|禁|懈)|未(?!来)|(?<![一发引提想收挂拉升崛])起(?!来|初|草|源|见|码|色)|止|除外|排除|取消|暂停|停止|调整|提升|降低|必须|禁止|改为|截止|截至|以内|以上|以下|以外|范围|适用|条件|只限|限于|无须|无需|无效|除非|否则|豁免|例外)/u,
  ],
];

function sliceLocalContext(text, start, end, pad = 5) {
  let left = start;
  while (left > Math.max(0, start - pad) && text[left - 1] !== '\n' && text[left - 1] !== '|')
    left--;
  let right = end;
  while (right < Math.min(text.length, end + pad) && text[right] !== '\n' && text[right] !== '|')
    right++;
  return text.slice(left, right);
}

function singlePairSnippets(before, after) {
  let prefix = 0;
  const minLen = Math.min(before.length, after.length);
  while (prefix < minLen && before[prefix] === after[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  )
    suffix++;
  const beforeEnd = before.length - suffix;
  const afterEnd = after.length - suffix;
  if (prefix >= beforeEnd && prefix >= afterEnd) return [];
  return [
    sliceLocalContext(before, prefix, beforeEnd, 5),
    sliceLocalContext(after, prefix, afterEnd, 5),
  ].filter(Boolean);
}

function diffPairSnippets(beforeRaw, afterRaw) {
  const before = beforeRaw.normalize('NFKC');
  const after = afterRaw.normalize('NFKC');
  if (before === after) return [];
  if (before.includes(' | ') && after.includes(' | ')) {
    const beforeCells = before.split(' | ');
    const afterCells = after.split(' | ');
    if (beforeCells.length === afterCells.length) {
      return beforeCells.flatMap((cell, index) =>
        cell === afterCells[index] ? [] : singlePairSnippets(cell, afterCells[index])
      );
    }
  }
  return singlePairSnippets(before, after);
}

export function detectSensitiveMinorChanges(diffEntries) {
  const snippets = diffEntries.flatMap(({ beforeText, afterText, deletedText }) => {
    const current = [];
    if (typeof beforeText === 'string' && typeof afterText === 'string') {
      current.push(...diffPairSnippets(beforeText, afterText));
    } else {
      for (const value of [beforeText, afterText])
        if (typeof value === 'string') current.push(value.normalize('NFKC'));
    }
    if (typeof deletedText === 'string') current.push(deletedText.normalize('NFKC'));
    return current;
  });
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
const isTableRowBlock = block =>
  ['row', 'sheet-row', 'table-row'].includes(block.type) && tableIdOf(block) !== null;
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

function rowContentSignature(snapshot, block) {
  return canonical(
    normalizeSpaces({
      type: block.type,
      heading: sectionOf(block),
      text: originalText(block),
      cells: block.cells,
      tableId: tableIdOf(block),
      columnLabels: block.columnLabels,
      mergeSpans: block.cellDetails?.map(cell => [cell.rowSpan || 1, cell.colSpan || 1]),
      dictionaryEntries: dictionaryMeaning(snapshot, block),
    })
  );
}

function dpLcsPairs(oldKeys, newKeys) {
  const n = oldKeys.length,
    m = newKeys.length;
  const width = m + 1;
  const dp = new Uint16Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * width + j] =
        oldKeys[i] === newKeys[j]
          ? dp[(i + 1) * width + j + 1] + 1
          : Math.max(dp[(i + 1) * width + j], dp[i * width + j + 1]);
    }
  }
  const pairs = [];
  let i = 0,
    j = 0;
  while (i < n && j < m) {
    if (oldKeys[i] === newKeys[j]) {
      pairs.push([i++, j++]);
    } else if (dp[(i + 1) * width + j] >= dp[i * width + j + 1]) i++;
    else j++;
  }
  return pairs;
}

function patienceAnchors(oldKeys, newKeys) {
  const oldCounts = new Map(),
    newCounts = new Map(),
    oldPos = new Map(),
    newPos = new Map();
  for (let i = 0; i < oldKeys.length; i++) {
    const k = oldKeys[i];
    oldCounts.set(k, (oldCounts.get(k) || 0) + 1);
    oldPos.set(k, i);
  }
  for (let j = 0; j < newKeys.length; j++) {
    const k = newKeys[j];
    newCounts.set(k, (newCounts.get(k) || 0) + 1);
    newPos.set(k, j);
  }
  const candidates = [];
  for (const [k, count] of oldCounts) {
    if (count === 1 && newCounts.get(k) === 1) candidates.push([oldPos.get(k), newPos.get(k)]);
  }
  if (!candidates.length) return [];
  candidates.sort((a, b) => a[0] - b[0]);
  const tails = [],
    prev = new Int32Array(candidates.length).fill(-1);
  for (let idx = 0; idx < candidates.length; idx++) {
    const target = candidates[idx][1];
    let lo = 0,
      hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (candidates[tails[mid]][1] < target) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) prev[idx] = tails[lo - 1];
    tails[lo] = idx;
  }
  const anchors = [];
  for (let cur = tails.at(-1); cur !== undefined && cur >= 0; cur = prev[cur])
    anchors.push(candidates[cur]);
  return anchors.reverse();
}

export function orderedLcsPairs(oldItems, newItems, keyOf) {
  const oldKeys = oldItems.map(item => keyOf(item, 'old')),
    newKeys = newItems.map(item => keyOf(item, 'new'));
  function solve(oStart, oEnd, nStart, nEnd) {
    const pairs = [];
    while (oStart < oEnd && nStart < nEnd && oldKeys[oStart] === newKeys[nStart]) {
      pairs.push([oStart++, nStart++]);
    }
    let suffix = 0;
    while (
      oStart < oEnd - suffix &&
      nStart < nEnd - suffix &&
      oldKeys[oEnd - 1 - suffix] === newKeys[nEnd - 1 - suffix]
    )
      suffix++;
    const oMidEnd = oEnd - suffix,
      nMidEnd = nEnd - suffix;
    const oLen = oMidEnd - oStart,
      nLen = nMidEnd - nStart;
    if (oLen > 0 && nLen > 0) {
      if (oLen * nLen <= 160000) {
        for (const [i, j] of dpLcsPairs(
          oldKeys.slice(oStart, oMidEnd),
          newKeys.slice(nStart, nMidEnd)
        ))
          pairs.push([oStart + i, nStart + j]);
      } else {
        const anchors = patienceAnchors(
          oldKeys.slice(oStart, oMidEnd),
          newKeys.slice(nStart, nMidEnd)
        ).map(([i, j]) => [oStart + i, nStart + j]);
        if (anchors.length) {
          let prevO = oStart,
            prevN = nStart;
          for (const [aO, aN] of anchors) {
            pairs.push(...solve(prevO, aO, prevN, aN), [aO, aN]);
            prevO = aO + 1;
            prevN = aN + 1;
          }
          pairs.push(...solve(prevO, oMidEnd, prevN, nMidEnd));
        } else {
          const nextByKey = new Map();
          for (let j = nMidEnd - 1; j >= nStart; j--) {
            const list = nextByKey.get(newKeys[j]) || [];
            list.push(j);
            nextByKey.set(newKeys[j], list);
          }
          let cursor = nStart;
          for (let i = oStart; i < oMidEnd && cursor < nMidEnd; i++) {
            const positions = nextByKey.get(oldKeys[i]);
            if (!positions) continue;
            while (positions.length && positions.at(-1) < cursor) positions.pop();
            if (positions.length) {
              const matchedJ = positions.pop();
              pairs.push([i, matchedJ]);
              cursor = matchedJ + 1;
            }
          }
        }
      }
    }
    for (let k = suffix - 1; k >= 0; k--) pairs.push([oEnd - 1 - k, nEnd - 1 - k]);
    return pairs;
  }
  return solve(0, oldKeys.length, 0, newKeys.length);
}

function rowSimilarity(oldBlock, newBlock) {
  const aCells = (oldBlock.cells || String(originalText(oldBlock)).split('|'))
    .map(c => plain(String(c || '')))
    .filter(Boolean);
  const bCells = (newBlock.cells || String(originalText(newBlock)).split('|'))
    .map(c => plain(String(c || '')))
    .filter(Boolean);
  if (aCells.length && bCells.length && aCells[0] === bCells[0]) return 0.8;
  const a = plain(originalText(oldBlock)),
    b = plain(originalText(newBlock));
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return a === b ? 1 : 0;
  const bigrams = new Map();
  for (let i = 0; i < a.length - 1; i++) {
    const bg = a.slice(i, i + 2);
    bigrams.set(bg, (bigrams.get(bg) || 0) + 1);
  }
  let shared = 0;
  for (let i = 0; i < b.length - 1; i++) {
    const bg = b.slice(i, i + 2);
    const count = bigrams.get(bg) || 0;
    if (count > 0) {
      bigrams.set(bg, count - 1);
      shared++;
    }
  }
  return (2 * shared) / (a.length - 1 + b.length - 1);
}

export function pairTableGap(oldGap, newGap) {
  if (!oldGap.length || !newGap.length)
    return { paired: [], deleted: [...oldGap], added: [...newGap] };
  if (oldGap.length === newGap.length)
    return {
      paired: oldGap.map((oldRow, index) => [oldRow, newGap[index]]),
      deleted: [],
      added: [],
    };
  const paired = [],
    deleted = [],
    added = [];
  let oIdx = 0,
    nIdx = 0;
  while (oIdx < oldGap.length && nIdx < newGap.length) {
    let bestO = -1,
      bestN = -1,
      bestScore = 0.35;
    const oLimit = Math.min(oldGap.length, oIdx + 8);
    const nLimit = Math.min(newGap.length, nIdx + 8);
    for (let i = oIdx; i < oLimit; i++) {
      for (let j = nIdx; j < nLimit; j++) {
        const score = rowSimilarity(oldGap[i], newGap[j]);
        if (score > bestScore) {
          bestScore = score;
          bestO = i;
          bestN = j;
        }
      }
    }
    if (bestO < 0) break;
    while (oIdx < bestO) deleted.push(oldGap[oIdx++]);
    while (nIdx < bestN) added.push(newGap[nIdx++]);
    paired.push([oldGap[bestO], newGap[bestN]]);
    oIdx = bestO + 1;
    nIdx = bestN + 1;
  }
  while (oIdx < oldGap.length) deleted.push(oldGap[oIdx++]);
  while (nIdx < newGap.length) added.push(newGap[nIdx++]);
  return { paired, deleted, added };
}

function distinctNonEmptyCellCount(rows) {
  const seen = new Set();
  for (const row of rows) {
    const rawCells = Array.isArray(row.cells)
      ? row.cells
      : String(originalText(row) || '').split('|');
    for (const cell of rawCells) {
      const cleaned = plain(String(cell ?? ''));
      if (cleaned) seen.add(cleaned);
    }
  }
  return seen.size;
}

function tableHeaders(blocks) {
  const byTable = Map.groupBy(
    blocks.filter(block => tableIdOf(block) !== null && [1, 2].includes(rowNumber(block))),
    tableIdOf
  );
  const headers = new Map();
  for (const [tableId, rows] of byTable) {
    const row1 = rows.filter(block => rowNumber(block) === 1);
    const row2 = rows.filter(block => rowNumber(block) === 2);
    const count1 = distinctNonEmptyCellCount(row1);
    const count2 = distinctNonEmptyCellCount(row2);
    if (!row1.length) {
      if (count2 > 1) headers.set(tableId, row2);
    } else if (count1 <= 1 && count2 > 1) {
      const nonEmptyRow1 = row1.filter(block => plain(originalText(block)));
      headers.set(tableId, [...nonEmptyRow1, ...row2]);
    } else {
      headers.set(tableId, row1);
    }
  }
  return headers;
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
  const includeCommentOrigin = block => {
    if (
      (block?.type === 'comment' || String(block?.id || '').startsWith('comment-')) &&
      block.originBlock &&
      (after.has(block.originBlock) || before.has(block.originBlock))
    )
      headerBlockIds.add(block.originBlock);
  };
  const context = (block, headers) => ({
    blockId: block.id,
    sectionHeading: sectionOf(block),
    tableHeaderRow:
      includeHeaders(headers, tableIdOf(block)) ?? block.columnLabels?.join(' | ') ?? null,
    tableId: tableIdOf(block),
    row: rowNumber(block),
  });
  const recordChangedSensitivity = (oldBlock, newBlock) => {
    if (
      Array.isArray(oldBlock.cells) &&
      Array.isArray(newBlock.cells) &&
      oldBlock.cells.length === newBlock.cells.length
    ) {
      const cellDiffs = [];
      for (let i = 0; i < newBlock.cells.length; i++) {
        const beforeCell = String(oldBlock.cells[i] ?? '');
        const afterCell = String(newBlock.cells[i] ?? '');
        if (plain(beforeCell) !== plain(afterCell))
          cellDiffs.push({ beforeText: beforeCell, afterText: afterCell });
      }
      if (cellDiffs.length) {
        sensitivityEntries.push(...cellDiffs);
        return;
      }
    }
    sensitivityEntries.push({
      beforeText: originalText(oldBlock),
      afterText: originalText(newBlock),
    });
  };

  const oldTables = Map.groupBy(beforeBlocks.filter(isTableRowBlock), tableIdOf);
  const newTables = Map.groupBy(afterBlocks.filter(isTableRowBlock), tableIdOf);
  const alignedTableChanges = new Map();
  const alignedNewMatched = new Set();
  const alignedOldMatched = new Set();
  const alignedTableAdded = new Set();
  const alignedTableDeleted = new Set();

  for (const tableId of new Set([...oldTables.keys(), ...newTables.keys()])) {
    const oldRows = oldTables.get(tableId) || [];
    const newRows = newTables.get(tableId) || [];
    const lcs = orderedLcsPairs(oldRows, newRows, (row, side) =>
      rowContentSignature(side === 'old' ? previous : currentSnapshot, row)
    );
    let prevO = -1,
      prevN = -1;
    for (const [oIdx, nIdx] of [...lcs, [oldRows.length, newRows.length]]) {
      const gap = pairTableGap(oldRows.slice(prevO + 1, oIdx), newRows.slice(prevN + 1, nIdx));
      for (const [oldRow, newRow] of gap.paired) {
        alignedOldMatched.add(oldRow.id);
        alignedNewMatched.add(newRow.id);
        alignedTableChanges.set(newRow.id, oldRow);
      }
      for (const delRow of gap.deleted) alignedTableDeleted.add(delRow.id);
      for (const addRow of gap.added) alignedTableAdded.add(addRow.id);
      if (oIdx < oldRows.length && nIdx < newRows.length) {
        alignedOldMatched.add(oldRows[oIdx].id);
        alignedNewMatched.add(newRows[nIdx].id);
      }
      prevO = oIdx;
      prevN = nIdx;
    }
  }

  for (const block of afterBlocks) {
    if (isTableRowBlock(block)) {
      if (alignedTableAdded.has(block.id)) {
        includeHeaders(oldHeaders, tableIdOf(block));
        added.push({ ...context(block, newHeaders), afterText: originalText(block) });
        sensitivityEntries.push({ afterText: originalText(block) });
      } else if (alignedTableChanges.has(block.id)) {
        const old = alignedTableChanges.get(block.id);
        const oldHeader = includeHeaders(oldHeaders, tableIdOf(old));
        const details = context(block, newHeaders);
        changed.push({
          ...details,
          tableHeaderRow: details.tableHeaderRow ?? oldHeader,
          beforeText: originalText(old),
          afterText: originalText(block),
        });
        recordChangedSensitivity(old, block);
      }
      continue;
    }
    const old = before.get(block.id);
    if (!old) {
      includeHeaders(oldHeaders, tableIdOf(block));
      includeCommentOrigin(block);
      added.push({ ...context(block, newHeaders), afterText: originalText(block) });
      sensitivityEntries.push({ afterText: originalText(block) });
    } else if (diffContent(previous, old) !== diffContent(currentSnapshot, block)) {
      const oldHeader = includeHeaders(oldHeaders, tableIdOf(old));
      const details = context(block, newHeaders);
      includeCommentOrigin(block);
      includeCommentOrigin(old);
      changed.push({
        ...details,
        tableHeaderRow: details.tableHeaderRow ?? oldHeader,
        beforeText: originalText(old),
        afterText: originalText(block),
      });
      recordChangedSensitivity(old, block);
    }
  }
  for (const block of beforeBlocks) {
    if (isTableRowBlock(block)) {
      if (!alignedTableDeleted.has(block.id)) continue;
      const details = context(block, oldHeaders);
      const newHeader = includeHeaders(newHeaders, tableIdOf(block));
      deleted.push({
        ...details,
        tableHeaderRow: details.tableHeaderRow ?? newHeader,
        deletedText: originalText(block),
      });
      sensitivityEntries.push({ deletedText: originalText(block) });
      continue;
    }
    if (after.has(block.id)) continue;
    includeCommentOrigin(block);
    const details = context(block, oldHeaders);
    const newHeader = includeHeaders(newHeaders, tableIdOf(block));
    deleted.push({
      ...details,
      tableHeaderRow: details.tableHeaderRow ?? newHeader,
      deletedText: originalText(block),
    });
    sensitivityEntries.push({ deletedText: originalText(block) });
  }
  const oldCommentsById = new Map(
    (previous.comments || []).map((c, idx) => [
      String(c.comment_id ?? c.id ?? idx),
      canonical(normalizeSpaces(c)),
    ])
  );
  for (const [idx, comment] of (currentSnapshot.comments || []).entries()) {
    const cid = String(comment.comment_id ?? comment.id ?? idx);
    if (oldCommentsById.get(cid) !== canonical(normalizeSpaces(comment))) {
      const anchor =
        comment.blockId ||
        comment.originBlock ||
        afterBlocks.find(b => b.commentId === cid || b.id === 'comment-' + cid)?.originBlock;
      if (anchor && (after.has(anchor) || before.has(anchor))) headerBlockIds.add(anchor);
    }
  }
  // A pure reorder may change how readers interpret steps even when each block is unchanged.
  const blockSequenceKey = block =>
    isTableRowBlock(block) ? `table:${tableIdOf(block)}` : `block:${block.id}`;
  const collapseTableRuns = list =>
    list.filter((item, idx) => !item.startsWith('table:') || item !== list[idx - 1]);
  const orderChanged =
    canonical(collapseTableRuns(beforeBlocks.map(blockSequenceKey))) !==
    canonical(collapseTableRuns(afterBlocks.map(blockSequenceKey)));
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
    zeroContentChange:
      !changed.length &&
      !added.length &&
      !deleted.length &&
      !orderChanged &&
      !commentsChanged &&
      !imagesChanged,
  };
}

export function chatMessageDigest(block) {
  return digest({
    deleted: block.deleted === true,
    edited: block.edited === true,
    text: block.deleted === true ? '' : plain(block.text || ''),
  });
}

export function buildChatIncrementalSlice(
  snapshot,
  watermark,
  { includeAdjacentContext = false } = {}
) {
  const blocks = chatMessageBlocks(snapshot);
  const byReference = new Map();
  for (const block of blocks) {
    byReference.set(block.id, block.id);
    if (block.messageId) byReference.set(block.messageId, block.id);
  }
  const boundary = materialTime(watermark?.lastMessageAt);
  const processed =
    watermark?.processedMessageIds == null ? null : new Set(watermark.processedMessageIds);
  const digests = watermark?.messageDigests;
  const getPriorDigest = id =>
    digests instanceof Map
      ? digests.get(id)
      : digests && Object.hasOwn(digests, id)
        ? digests[id]
        : undefined;
  const lastIndex =
    boundary === null && watermark?.lastMessageId
      ? blocks.findIndex(block => (block.messageId || block.id) === watermark.lastMessageId)
      : -1;
  const isRevisedProcessed = (block, id) => {
    if (!watermark) return false;
    const priorDigest = getPriorDigest(id);
    if (priorDigest !== undefined) {
      const textOnlyDigest = digest(block.deleted === true ? '' : plain(block.text || ''));
      return priorDigest !== chatMessageDigest(block) && priorDigest !== textOnlyDigest;
    }
    const wasProcessed = processed !== null ? processed.has(id) : !watermark.snapshotId;
    if (!wasProcessed) return false;
    if (block.deleted !== true && block.edited !== true) return false;
    const updatedTime = materialTime(block.updatedAt);
    return boundary !== null
      ? updatedTime !== null && updatedTime > boundary
      : updatedTime !== null;
  };
  const newBlocks = blocks.filter((block, index) => {
    const id = block.messageId || block.id;
    if (isRevisedProcessed(block, id)) return true;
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
  if (includeAdjacentContext && newBlocks.length) {
    const firstNew = newBlocks[0];
    const hasExplicitReply = [firstNew.replyTo, firstNew.parentId, firstNew.parent_id].some(
      ref => ref && byReference.has(ref)
    );
    if (!hasExplicitReply) {
      const firstIndex = blocks.findIndex(b => b.id === firstNew.id);
      for (const prev of blocks.slice(Math.max(0, firstIndex - 2), firstIndex)) {
        if (!newIds.has(prev.id)) replyIds.add(prev.id);
      }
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
