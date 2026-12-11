const TABLE_ROW_TYPES = new Set(['row', 'sheet-row', 'table-row']);
const SUMMARY_OR_RULE_PATTERN =
  /合计|总计|汇总|小计|均值|平均|说明|口径|备注|规则|定义|指标|标准|门槛|公式|\btotal\b|\bsummary\b|\baverage\b|\bdefinition\b|\bnote\b|\bformula\b/i;

export const LARGE_TABLE_ROW_THRESHOLD = 250;

function rowNumberOf(block) {
  const value = block?.row ?? block?.tableRow;
  return Number.isFinite(Number(value)) ? Number(value) : null;
}

function tableKeyOf(block) {
  if (!block || !TABLE_ROW_TYPES.has(block.type)) return null;
  return (
    block.sheet ??
    block.table ??
    block.tableId ??
    (block.type === 'table-row' ? block.id?.match(/^(.+)-r\d+$/)?.[1] : null) ??
    null
  );
}

function rowTextOf(block) {
  if (typeof block?.text === 'string' && block.text.trim()) return block.text;
  if (Array.isArray(block?.cells)) return block.cells.map(c => String(c ?? '')).join(' | ');
  return '';
}

/**
 * Option A lightweight sampling for oversized tabular sheets (>250 rows):
 * preserves all non-table blocks, all normal-sized tables, and for oversized
 * tables retains header rows, summary/rule rows, head/middle/tail samples so
 * extraction extracts schema,口径/rules and summary conclusions without burning
 * hundreds of turns scanning tens of thousands of raw detail rows.
 */
export function sampleLargeTables(
  snapshot,
  allowedBlockIds = null,
  {
    sourceId = null,
    snapshotId = null,
    rowThreshold = LARGE_TABLE_ROW_THRESHOLD,
    headRows = 30,
    middleRows = 30,
    tailRows = 15,
    maxSummaryRows = 40,
  } = {}
) {
  const blocks = snapshot?.blocks || [];
  const allowed = allowedBlockIds
    ? allowedBlockIds instanceof Set
      ? allowedBlockIds
      : new Set(allowedBlockIds)
    : null;
  const scoped = blocks.filter(block => block && (!allowed || allowed.has(block.id)));
  const rowsByTable = new Map();
  for (const block of scoped) {
    const key = tableKeyOf(block);
    if (!key) continue;
    let list = rowsByTable.get(key);
    if (!list) {
      list = [];
      rowsByTable.set(key, list);
    }
    list.push(block);
  }
  const largeTables = [];
  const dropIds = new Set();
  for (const [tableKey, rows] of rowsByTable) {
    if (rows.length <= rowThreshold) continue;
    const kept = new Set();
    const columns = [];
    const seenSchemas = new Set();
    let summaryKept = 0;
    const dataRows = [];
    for (let idx = 0; idx < rows.length; idx++) {
      const row = rows[idx];
      const rnum = rowNumberOf(row);
      if (Array.isArray(row.columnLabels) && row.columnLabels.length) {
        const sig = JSON.stringify(row.columnLabels);
        if (!seenSchemas.has(sig)) {
          seenSchemas.add(sig);
          kept.add(row.id);
          if (!columns.length) columns.push(...row.columnLabels.slice(0, 30));
        }
      }
      if (idx < 3 || (rnum != null && rnum <= 3)) {
        kept.add(row.id);
        continue;
      }
      if (summaryKept < maxSummaryRows && SUMMARY_OR_RULE_PATTERN.test(rowTextOf(row))) {
        kept.add(row.id);
        summaryKept++;
      }
      dataRows.push(row);
    }
    for (const row of dataRows.slice(0, headRows)) kept.add(row.id);
    for (const row of dataRows.slice(-tailRows)) kept.add(row.id);
    const middle = dataRows.slice(headRows, Math.max(headRows, dataRows.length - tailRows));
    if (middle.length && middleRows > 0) {
      const step = middle.length / Math.min(middleRows, middle.length);
      for (let i = 0; i < Math.min(middleRows, middle.length); i++) {
        kept.add(middle[Math.floor(i * step)].id);
      }
    }
    for (const row of rows) {
      if (!kept.has(row.id)) dropIds.add(row.id);
    }
    largeTables.push({
      tableKey,
      totalRows: rows.length,
      sampledRows: kept.size,
      omittedRows: rows.length - kept.size,
      columns,
    });
  }
  if (!largeTables.length) {
    return {
      blockIds: allowedBlockIds ? [...allowedBlockIds] : scoped.map(block => block.id),
      largeTables: [],
      gaps: [],
    };
  }
  const keptBlockIds = scoped.filter(block => !dropIds.has(block.id)).map(block => block.id);
  const gaps = largeTables.map(item => ({
    ...(sourceId ? { sourceId } : {}),
    ...(snapshotId ? { snapshotId } : {}),
    kind: 'large_table_sampled',
    tableKey: item.tableKey,
    description: `超大明细表「${item.tableKey}」共 ${item.totalRows} 行，已按表头结构、口径汇总行与代表性样本（保留 ${item.sampledRows} 行）轻量提炼，未逐行遍历剩余 ${item.omittedRows} 行明细`,
  }));
  return { blockIds: keptBlockIds, largeTables, gaps };
}
