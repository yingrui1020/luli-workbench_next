import { tokenizeMarkdown, tokenText, referenceTarget } from '../../shared/markdown-structure.mjs';

const sheetNote = /^业务范围取自同一行的\s*\$?[A-Z]+\$?\d+。$/;
export const sourceLine = /^\[原表[^\]\n]*\]\(#(?:module|view)=[^\n)]*\)$/;
const joinedSourceNote =
  /^(业务范围取自同一行的\s*\$?[A-Z]+\$?\d+。)\s*(\[原表[^\]\n]*\]\(#(?:module|view)=[^\n)]*\))$/;
export function projectMarkdown(markdown) {
  const body = [],
    appendix = [];
  let appendixDepth = 0,
    lastGroup;
  for (const token of tokenizeMarkdown(markdown)) {
    if (token.type === 'space') {
      lastGroup?.push(token.raw);
      continue;
    }
    const text = token.raw.trim();
    if (token.type === 'heading') {
      if (token.depth <= appendixDepth) appendixDepth = 0;
      if (/^(原表未列人员|待核对)$/.test(token.text)) appendixDepth = token.depth;
    }
    const joined = token.type === 'paragraph' ? joinedSourceNote.exec(text) : null;
    const metadata =
      token.type === 'paragraph' &&
      (joined ||
        text
          .split('\n')
          .every(line => sourceLine.test(line.trim()) || sheetNote.test(line.trim())));
    const group = appendixDepth || metadata ? appendix : body;
    if (group.length && group !== lastGroup && !/\n\s*\n$/.test(group.at(-1))) group.push('\n\n');
    group.push(joined ? joined.slice(1).join('\n\n') : token.raw);
    lastGroup = group;
  }
  if (!appendix.length)
    return { body: String(markdown ?? '').replace(/^\n+|\n+$/g, ''), appendix: '' };
  return { body: body.join('').trim(), appendix: appendix.join('').trim() };
}

const mdText = value =>
  String(value ?? '')
    .replace(/[\\`*_\[\]<>~]/g, '\\$&')
    .replace(/[\r\n]+/g, ' ');

export function dutyMarkdown(duty, body, format = {}) {
  const people = (duty.persons || []).map(p => '[' + mdText(p.name) + '](person:' + p.id + ')');
  people.push(...(duty.unresolved || []).map(p => mdText(p) + '（待确认）'));
  const label = format.separator
    ? mdText(duty.name) + format.separator
    : '**' + mdText(duty.name) + '**　';
  return [(format.marker || '') + label + (people.join('、') || '待定'), body]
    .filter(Boolean)
    .join('\n\n');
}

export function sectionMarkdown(node, entries, notesFor) {
  const parts = [notesFor(node).body];
  for (const [scope, rows] of Map.groupBy(entries, row => row.scope || '')) {
    if (scope) parts.push('### ' + mdText(scope));
    const sharedNote = scope && rows.length > 1 ? notesFor(rows[0]).body : '';
    const shared = Boolean(sharedNote) && rows.every(row => notesFor(row).body === sharedNote);
    for (const duty of rows) parts.push(dutyMarkdown(duty, shared ? '' : notesFor(duty).body));
    if (shared) parts.push(sharedNote);
  }
  return parts.filter(Boolean).join('\n\n');
}

export const documentBasis = (node, rows) =>
  JSON.stringify([node.version, ...rows.map(row => [row.id, row.version])]);
const trimLines = value => value.replace(/^(?:[ \t]*\n)+|(?:\n[ \t]*)+$/g, '');

// A saved chapter references the live duty in each slot. Historical reads supply the pinned editions.
export function composeDocument(node, rows) {
  const notesFor = record => projectMarkdown(record.markdown);
  if (!node.documentLayout) return sectionMarkdown(node, rows, notesFor);
  const remaining = new Map(rows.map(row => [row.id, row]));
  const parts = [notesFor(node).body];
  for (const slot of node.documentLayout) {
    if (typeof slot === 'string') {
      parts.push(slot);
      continue;
    }
    const row = remaining.get(slot.id);
    if (!row) continue;
    remaining.delete(slot.id);
    parts.push(dutyMarkdown(row, slot.hideNote ? '' : notesFor(row).body, slot));
  }
  if (remaining.size) parts.push(sectionMarkdown({}, [...remaining.values()], notesFor));
  return parts.filter(Boolean).join('\n\n');
}

function assignmentLine(line, knownNames) {
  const plain = /^([^\s*_[\]#|`][^:：\n*[\]|`]{0,219}?)([ \t]*[：:]\s*)(\S.*)$/.exec(line);
  if (!plain && !/^(?:\*\*|__)/.test(line)) return;
  const content = tokenizeMarkdown(plain ? plain[3] : line);
  if (content.length !== 1 || content[0].type !== 'paragraph') return;
  const [label, ...tail] = content[0].tokens;
  if (!plain && (label?.type !== 'strong' || !tail.length)) return;
  const name = plain ? plain[1] : tokenText(label),
    rest = plain ? content[0].tokens : tail;
  const people = [],
    rawNames = [];
  for (const token of rest) {
    const ref = token.type === 'link' && referenceTarget(token.href);
    if (ref?.kind === 'person') {
      people.push(ref.id);
      continue;
    }
    if (!['text', 'escape'].includes(token.type)) return;
    rawNames.push(tokenText(token));
  }
  const other = rawNames
    .join('')
    .replace(/^[\s:：]+/, '')
    .trim();
  if (!people.length && !knownNames.has(name) && other !== '待定' && !other.includes('（待确认）'))
    return;
  if (plain && people.length && other.replace(/[\s、，,；;]/g, '') && !other.includes('（待确认）'))
    return;
  const unresolved = other
    .split(/[、，,；;]/)
    .map(v => v.trim().replace(/（待确认）$/, ''))
    .filter(v => v && v !== '待定');
  return {
    name,
    people: [...new Set(people)],
    unresolved,
    ...(plain ? { separator: plain[2] } : {}),
  };
}

export function parseProjectDocument(markdown, rows) {
  const text = markdown.replace(/\r\n?/g, '\n'),
    parts = [],
    knownNames = new Set(rows.map(row => row.name));
  let cursor = 0,
    start = 0,
    scope = '',
    assignment = null;
  function finish(end) {
    const body = trimLines(text.slice(start, end));
    if (assignment) parts.push({ ...assignment, body });
    else if (body) parts.push(body);
    assignment = null;
  }
  function readLine(line, offset, marker = '') {
    const duty = assignmentLine(line.slice(marker.length), knownNames);
    if (!duty) return;
    finish(offset);
    assignment = { ...duty, scope, ...(marker ? { marker } : {}) };
    start = offset + line.length;
  }
  for (const token of tokenizeMarkdown(text)) {
    const at = text.indexOf(token.raw, cursor);
    if (at < 0) continue;
    cursor = at + token.raw.length;
    if (token.type === 'heading' && token.depth <= 3) {
      finish(at);
      start = at;
      scope = token.depth === 3 ? tokenText(token) : '';
    }
    if (token.type === 'paragraph') {
      let offset = at;
      for (const line of token.raw.split('\n')) {
        readLine(line, offset);
        offset += line.length + 1;
      }
    } else if (token.type === 'list') {
      let offset = at;
      for (const item of token.items) {
        const itemAt = text.indexOf(item.raw, offset);
        if (itemAt < 0) continue;
        const line = item.raw.split('\n', 1)[0];
        const marker = /^\s*(?:[-+*]|\d+[.)])[ \t]+/.exec(line);
        if (marker) readLine(line, itemAt, marker[0]);
        offset = itemAt + item.raw.length;
      }
    }
  }
  finish(text.length);
  return parts;
}
