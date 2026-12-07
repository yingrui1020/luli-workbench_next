import { tokenizeMarkdown, tokenText, plainMarkdown } from '../../shared/markdown-structure.mjs';

const names = {
  goal: ['项目目标', '目标', '独立目标'],
  scope: ['当前范围', '项目范围', '范围'],
  acceptance: ['验收条件', '验收标准'],
};
const keys = Object.keys(names);
function sections(markdown) {
  const result = [];
  let offset = 0;
  for (const token of tokenizeMarkdown(markdown)) {
    if (token.type === 'heading') {
      if (result.length) result.at(-1).end = offset;
      result.push({
        name: tokenText(token).trim(),
        bodyStart: offset + token.raw.length,
        end: markdown.length,
      });
    }
    offset += token.raw.length;
  }
  return result;
}
function findSection(all, key, labels = {}) {
  const primary = labels[key] || names[key][0];
  const options = labels[key] || all.some(s => s.name === primary) ? [primary] : names[key];
  const matches = all.filter(s => options.includes(s.name));
  return matches.length === 1 ? matches[0] : null;
}
function bodyText(body, section) {
  return section ? plainMarkdown(body.slice(section.bodyStart, section.end)) : '';
}
export function makeBrief({ goal = '', scope = '', acceptance = '' }, notes = '') {
  const values = { goal, scope, acceptance },
    labels = {};
  const used = new Set(sections(notes).map(s => s.name));
  const parts = keys.map(key => {
    let title = names[key][0];
    while (used.has(title)) title += '（项目约定）';
    if (title !== names[key][0]) labels[key] = title;
    return ('## ' + title + '\n\n' + (values[key] || '')).trimEnd();
  });
  if (notes) parts.push(notes);
  return { brief: parts.join('\n\n'), sectionNames: labels };
}
export function projectTerms(p) {
  const all = sections(p.brief);
  return Object.fromEntries(
    keys.map(key => [key, bodyText(p.brief, findSection(all, key, p.sectionNames))])
  );
}
export function editBrief(p, body) {
  const before = projectTerms(p),
    oldSections = sections(p.brief),
    next = sections(body);
  const labels = { ...p.sectionNames };
  for (const key of keys) {
    if (findSection(next, key, labels)) continue;
    // Keep a renamed section bound by its text or its single slot between known neighbours.
    const old = findSection(oldSections, key, labels),
      text = bodyText(p.brief, old);
    if (!old) continue;
    const matches = text ? next.filter(s => bodyText(body, s) === text) : [];
    let renamed = matches.length === 1 ? matches[0] : null;
    if (!renamed) {
      const index = oldSections.indexOf(old);
      const left = oldSections[index - 1],
        right = oldSections[index + 1];
      const pos = name =>
        next.filter(s => s.name === name).length === 1
          ? next.findIndex(s => s.name === name)
          : null;
      const a = left ? pos(left.name) : -1,
        b = right ? pos(right.name) : next.length;
      if (
        (left || right) &&
        a !== null &&
        b !== null &&
        b === a + 2 &&
        !oldSections.some(s => s.name === next[a + 1].name)
      )
        renamed = next[a + 1];
    }
    if (
      renamed &&
      !keys.some(other => other !== key && findSection(next, other, labels) === renamed)
    )
      labels[key] = renamed.name;
  }
  p.brief = body;
  p.sectionNames = labels;
  const after = projectTerms(p);
  return keys.filter(key => before[key] !== after[key]);
}
export function writeScope(p, value) {
  const all = sections(p.brief),
    section = findSection(all, 'scope', p.sectionNames);
  if (!section) {
    const label = p.sectionNames?.scope || names.scope[0];
    if (all.some(s => (p.sectionNames?.scope ? [label] : names.scope).includes(s.name)))
      return false;
    p.brief = (p.brief.trimEnd() + '\n\n## ' + label + '\n\n' + value).trim();
    return true;
  }
  const next = p.brief.slice(section.end);
  p.brief =
    p.brief.slice(0, section.bodyStart).trimEnd() + '\n\n' + value + (next ? '\n\n' + next : '');
  return true;
}
