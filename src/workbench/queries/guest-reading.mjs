import { assessedClaims } from '../knowledge/ontology-governance.mjs';
import { readingReferences } from '../knowledge/reading-context.mjs';
import { tokenizeMarkdown } from '../../shared/markdown-structure.mjs';
import { guestText } from './guest-view.mjs';

// Keep search and result counts on the same visible fields. Evidence, private aliases and
// unresolved claims must not influence even the number of matching results.
const publicText = new WeakMap();
function readable(claim) {
  if (!publicText.has(claim))
    publicText.set(claim, { name: guestText(claim.name), text: guestText(claim.text) });
  return publicText.get(claim);
}
function guestOverview(document, rows) {
  if (!document) return { overview: [], pending: false };
  const visible = new Set(rows.map(row => row.id));
  const changed = new Set(document.changed.map(row => row.id));
  let pending = document.stale;
  const sections = [];
  let hiddenHeading = 0;
  for (const token of tokenizeMarkdown(document.body)) {
    if (token.type === 'space' || token.type === 'html' || token.type === 'def') continue;
    if (hiddenHeading && (token.type !== 'heading' || token.depth > hiddenHeading)) continue;
    hiddenHeading = 0;
    const refs = readingReferences(token.raw);
    if (
      refs.proposals.length ||
      refs.sources.length ||
      refs.records.some(id => !visible.has(id) || changed.has(id))
    ) {
      pending = true;
      if (token.type === 'heading') hiddenHeading = token.depth;
      continue;
    }
    const text = guestText(token.raw);
    if (!text) continue;
    if (token.type === 'heading') {
      sections.push({ title: text, text: '' });
    } else {
      if (!sections.length) sections.push({ title: '', text: '' });
      const last = sections.at(-1);
      last.text += (last.text ? '\n\n' : '') + text;
    }
  }
  return { overview: sections.filter(s => s.text), pending };
}

export function guestReading(store, ontologyId, params) {
  const ontology = store.snapshot.records.find(r => r.kind === 'ontology' && r.id === ontologyId);
  const limit = 30;
  const q = (params.get('q') || '').trim().slice(0, 120).toLocaleLowerCase();
  const claims = ontology ? assessedClaims(store, { ontologyId, projectId: 'all' }) : [];
  const rows = claims.filter(
    c => c.usable && c.answerPolicy === 'usable' && !c.organizationHistory
  );
  const matches = q
    ? rows.filter(c => {
        const { name, text } = readable(c);
        return name.toLocaleLowerCase().includes(q) || text.toLocaleLowerCase().includes(q);
      })
    : rows;
  const total = matches.length;
  const page = Math.min(
    Math.max(1, Math.ceil(total / limit)),
    Math.max(1, Math.floor(Number(params.get('page'))) || 1)
  );
  return {
    title: guestText(ontology?.name) || '本体',
    ...guestOverview(
      ontology && page === 1 && !q ? store.overviewDocument(ontologyId) : null,
      rows
    ),
    items: matches.slice((page - 1) * limit, page * limit).map(readable),
    total,
    page,
    limit,
  };
}
