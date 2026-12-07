import { AppError, canonical, sha, plain } from '../shared/storage-utils.mjs';
import { savedBlocks } from '../shared/material-record.mjs';

export function cellPoint(value) {
  const match = /^([A-Z]{1,3})([1-9]\d{0,5})$/.exec(value || '');
  if (!match) throw new AppError('范围请使用工作表原格，例如 I3:J30');
  return {
    column: [...match[1]].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0),
    row: Number(match[2]),
  };
}
export function rectangle(value) {
  if (!value) return null;
  const ends = value.split(':');
  if (ends.length > 2) throw new AppError('单元格范围无效');
  const start = cellPoint(ends[0]),
    end = cellPoint(ends.at(-1));
  if (end.row < start.row || end.column < start.column)
    throw new AppError('单元格范围起止顺序有误');
  return { start, end };
}
function columnName(n) {
  let name = '';
  while (n > 0) {
    n--;
    name = String.fromCharCode(65 + (n % 26)) + name;
    n = Math.floor(n / 26);
  }
  return name;
}
const inside = (r, c, area) =>
  !area ||
  (r >= area.start.row && r <= area.end.row && c >= area.start.column && c <= area.end.column);
// Native sheet mentions are ordered. Older captures stored their account IDs separately from the displayed cell.
// Only align a legacy cell made entirely of labelled or unlabelled lists of @names.
function displayedMentions(text, ids, people, nativeNames) {
  if (!ids?.length || people.length !== ids.length) return people;
  if (Array.isArray(nativeNames))
    return nativeNames.length === ids.length &&
      nativeNames.every(s => typeof s === 'string' && s.trim())
      ? people.map((p, i) => ({ ...p, sourceName: nativeNames[i] }))
      : people;
  const names = [];
  for (const line of String(text).trim().split(/\r?\n/)) {
    const list = line.trim().match(/^(?:[^@：:]*[：:]\s*)?(@.+)$/u);
    if (!list) return people;
    const parts = list[1]
      .slice(1)
      .split('@')
      .map(v => v.trim());
    if (parts.some(s => s.length > 100 || !/^\p{L}[\p{L}\p{M} .’'·-]*$/u.test(s))) return people;
    names.push(...parts);
  }
  if (names.length !== ids.length) return people;
  return people.map((p, i) => ({ ...p, sourceName: names[i] }));
}
export function rosterReading(
  directory,
  book,
  { resolve = false, snapshotId, allowEmpty = false } = {}
) {
  const { store, registry, people } = directory,
    { sourceId, sheet, range } = book;
  const source = store.getSource(sourceId);
  snapshotId ??= source?.snapshotId;
  if (
    !source ||
    !snapshotId ||
    !['document', 'manual'].includes(source.kind) ||
    !directory.active(sourceId, snapshotId)
  )
    throw new AppError('这份名册资料尚未保存或已移出使用范围', 409);
  const snapshot = store.readSnapshot(snapshotId),
    area = rectangle(range),
    rows = [];
  const shared = new Map(),
    appearances = new Map((snapshot.people || []).map(p => [p.openId, p]));
  function identities(ids) {
    const values = [];
    for (const id of ids || []) {
      if (!appearances.has(id)) continue;
      if (!shared.has(id)) {
        const a = appearances.get(id),
          account =
            a.account ||
            (snapshot.source?.identityContext && {
              ...snapshot.source.identityContext,
              openId: id,
            });
        let person = null;
        try {
          if (resolve)
            person = people.resolveAppearance({ sourceId, snapshotId, appearanceId: id });
          else if (account) person = people.lookup(account);
        } catch (error) {
          if (![400, 404, 409].includes(error.status)) throw error;
        }
        shared.set(id, person ? { id: person.id, name: person.name } : null);
      }
      if (shared.get(id)) values.push(shared.get(id));
    }
    return values;
  }
  for (const block of savedBlocks(source, snapshot, null, registry.referenceScope())) {
    if (sheet && block.sheet !== sheet) continue;
    if (block.type === 'sheet-row' && Array.isArray(block.cells)) {
      for (const [index, raw] of block.cells.entries()) {
        const col = block.colIndices?.[index] || columnName((block.columnStart || 1) + index),
          addr = col + block.row;
        if (!inside(block.row, cellPoint(addr).column, area) || !String(raw || '').trim()) continue;
        const span = block.mergedCells?.[addr] || '';
        const bounds = span ? rectangle(span) : null;
        const merge =
          bounds &&
          inside(bounds.start.row, bounds.start.column, area) &&
          inside(bounds.end.row, bounds.end.column, area)
            ? span
            : '';
        const ids = block.cellPeople?.[addr];
        rows.push({
          ref: block.id + '/' + addr,
          blockId: block.id,
          sheet: block.sheet,
          cell: addr,
          merge,
          text: String(raw),
          people: displayedMentions(raw, ids, identities(ids), block.cellDisplayNames?.[addr]),
        });
      }
    } else if (!area && block.text?.trim()) {
      const ids =
        block.personOpenIds || [...appearances.keys()].filter(id => block.text.includes(id));
      rows.push({ ref: block.id, blockId: block.id, text: block.text, people: identities(ids) });
    }
  }
  if (!rows.length && !allowEmpty)
    throw new AppError('所选工作表或范围没有可用原文，请核对工作表 ID 与范围', 409);
  return {
    sourceId,
    snapshotId,
    title: source.title,
    rows,
    revision: sha(
      canonical([
        book.id,
        sourceId,
        snapshotId,
        sheet,
        range,
        rows.map(r => [r.ref, r.people.map(({ id, name }) => ({ id, name }))]),
      ])
    ),
  };
}

// Compare only the authorized sheet/range. Other tabs can change the workbook snapshot.
export function rosterChanges(previous, current) {
  const before = new Map(previous.rows.map(row => [row.ref, row])),
    after = new Map(current.rows.map(row => [row.ref, row]));
  const refs = [],
    occupied = [],
    removed = [];
  const value = row => row && canonical([row.text, row.merge || '', row.people.map(p => p.id)]);
  let structureChanged = false;
  for (const ref of new Set([...before.keys(), ...after.keys()])) {
    const old = before.get(ref),
      next = after.get(ref);
    if (value(old) === value(next)) continue;
    refs.push(ref);
    if (old) occupied.push(ref);
    if (!next) removed.push(ref);
    if (old && (!next || old.merge !== next.merge || (!old.people.length && !next.people.length)))
      structureChanged = true;
  }
  return { refs, occupied, removed, structureChanged };
}

// Earlier manually checked rosters kept their original cell links in Markdown.
export function linkedCells(markdown) {
  const links = [];
  for (const match of (markdown || '').matchAll(/\]\(#([^\s)]+)\)/g)) {
    const p = new URLSearchParams(match[1]);
    if (p.get('module') === 'materials' && p.has('cell') && p.has('blockId'))
      links.push({
        sourceId: p.get('id'),
        snapshotId: p.get('snapshotId'),
        blockId: p.get('blockId'),
        cell: p.get('cell'),
      });
  }
  return links;
}
export function linksOriginalCell(markdown, anchor) {
  return (
    !!anchor.cell &&
    linkedCells(markdown).some(
      e =>
        e.sourceId === anchor.sourceId &&
        e.blockId === anchor.blockId &&
        e.cell.split(':')[0] === anchor.cell.split(':')[0]
    )
  );
}
export function rosterNames(directory, book) {
  const editions = new Map();
  return (item, persons) => {
    const anchor =
      item.evidence?.[0] || linkedCells(item.markdown).find(e => e.sourceId === book.sourceId);
    const snapshot = anchor?.snapshotId;
    if (!snapshot || !anchor.cell || anchor.sourceId !== book.sourceId) return persons;
    if (!editions.has(snapshot)) {
      const rows = directory.active(book.sourceId, snapshot)
        ? rosterReading(directory, book, { snapshotId: snapshot, allowEmpty: true }).rows
        : [];
      editions.set(snapshot, new Map(rows.map(r => [r.ref, r])));
    }
    const row = editions.get(snapshot).get(anchor.blockId + '/' + anchor.cell.split(':')[0]);
    return persons.map(p => {
      const original = row?.people.find(v => v.id === p.id);
      return original?.sourceName && original.sourceName !== p.name
        ? { ...p, sourceName: original.sourceName }
        : p;
    });
  };
}

export function verifyRosterDraft(reading, items) {
  if (!Array.isArray(items) || items.length > 1200) throw new AppError('分工建议格式无效');
  const byRef = new Map(reading.rows.map(r => [r.ref, r])),
    keys = new Set();
  return items.map(item => {
    const role = plain(item.role),
      section = plain(item.section),
      unit = plain(item.unit),
      scope = plain(item.scope);
    if (!role || !section || [role, section, unit, scope].some(s => s.length > 220))
      throw new AppError('请写明板块、角色与业务范围');
    if (!Array.isArray(item.evidence) || !item.evidence.length || item.evidence.length > 30)
      throw new AppError('每项分工需要原格或原句');
    const evidence = item.evidence.map(({ ref, quote }) => {
      const row = byRef.get(ref);
      if (!row || typeof quote !== 'string' || !quote.trim() || !row.text.includes(quote))
        throw new AppError('请逐字引用已选范围内的原文', 422);
      return {
        sourceId: reading.sourceId,
        snapshotId: reading.snapshotId,
        blockId: row.blockId,
        sheet: row.sheet || '',
        cell: row.merge || row.cell || '',
        ref,
        quote,
      };
    });
    const anchor = evidence[0],
      persons = new Set(byRef.get(anchor.ref).people.map(p => p.id));
    if (!Array.isArray(item.people) || item.people.some(id => !persons.has(id)))
      throw new AppError('人员编号须来自这项分工原格中的账号', 422);
    const unresolved = item.unresolved || [];
    if (
      !Array.isArray(unresolved) ||
      unresolved.some(
        name =>
          typeof name !== 'string' || !name.trim() || !evidence.some(e => e.quote.includes(name))
      )
    )
      throw new AppError('待核姓名须逐字出现在引文中', 422);
    const key = sha(canonical([reading.sourceId, anchor.ref, role, scope]));
    if (keys.has(key)) throw new AppError('同一原格、角色和负责范围重复，请合并共同分工', 422);
    keys.add(key);
    return {
      key,
      section,
      unit,
      role,
      scope,
      people: [...new Set(item.people)],
      unresolved: [...new Set(unresolved)],
      evidence,
    };
  });
}
