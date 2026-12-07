// The guide supports internal knowledge links in otherwise plain Markdown prose.
const referencePattern =
  /(?<!\\)\[((?:\\[\\[\]]|[^\[\]\\\r\n])+)]\(knowledge:([A-Za-z0-9_-]{1,100})\)/g;

export function guideReferences(body) {
  return Array.from(String(body ?? '').matchAll(referencePattern), match => ({
    id: match[2],
    label: match[1].replace(/\\([\\[\]])/g, '$1'),
    start: match.index,
    end: match.index + match[0].length,
  }));
}

export function guideReferenceIds(body) {
  return [...new Set(guideReferences(body).map(reference => reference.id))];
}

export function formatGuideReference(id, name) {
  const label = name.replace(/\s*\r?\n\s*/g, ' ').replace(/[\\[\]]/g, '\\$&');
  return `[${label}](knowledge:${id})`;
}
