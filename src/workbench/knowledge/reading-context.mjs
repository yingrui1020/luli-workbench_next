import { canonical, sha } from './store.mjs';
import { guideReferenceIds } from './guide-markdown.mjs';
import {
  documentHeadings,
  plainMarkdown,
  tokenizeMarkdown,
  tokenText,
} from '../../shared/markdown-structure.mjs';
import { AppError } from '../../shared/storage-utils.mjs';
export const recordHash = value => (value ? sha(canonical(value)) : null);
export function readingReferences(body) {
  const refs = {
    records: new Set(guideReferenceIds(body)),
    sources: new Set(),
    proposals: new Set(),
  };
  for (const match of String(body || '').matchAll(/\]\((#[^)]+)\)/g)) {
    const p = new URLSearchParams(match[1].slice(1));
    if (p.get('source')) refs.sources.add(p.get('source'));
    else if (p.get('view') === 'material' && p.get('id')) refs.sources.add(p.get('id'));
    else if (p.get('id'))
      refs[p.get('view') === 'review' ? 'proposals' : 'records'].add(p.get('id'));
  }
  return Object.fromEntries(Object.entries(refs).map(([key, values]) => [key, [...values]]));
}
export function documentFragments(id, body) {
  const chars = Array.from(body || ''),
    parts = Math.ceil(chars.length / 900);
  return Array.from({ length: parts }, (_, i) => ({
    id,
    part: i + 1,
    parts,
    body: chars.slice(i * 900, (i + 1) * 900).join(''),
  }));
}

export function overviewSections(body) {
  const headings = [],
    sections = [];
  let section = { name: '总览', body: '' };
  for (const token of tokenizeMarkdown(body)) {
    if (token.type === 'heading') {
      sections.push(section);
      headings.length = token.depth - 1;
      headings.push(tokenText(token));
      section = { name: headings.filter(Boolean).join(' / '), body: '' };
    } else section.body += token.raw;
  }
  sections.push(section);
  return sections.filter(s => s.body.trim());
}

export function overviewLookupProofs(body, previous, lookups) {
  const prior = overviewSections(previous);
  const proofs = [];
  for (const section of overviewSections(body)) {
    if (prior.some(s => s.name === section.name && s.body.trim() === section.body.trim())) continue;
    const references = readingReferences(section.body).records;
    if (!references.length) continue;
    const words = (section.name + ' ' + plainMarkdown(section.body)).toLocaleLowerCase();
    const found = lookups.find(
      hit =>
        references.includes(hit.id) &&
        words.includes(hit.term.toLocaleLowerCase()) &&
        (!hit.query || words.includes(hit.query.toLocaleLowerCase()))
    );
    if (!found)
      throw new AppError(
        '请按「' +
          section.name +
          '」正文中的知识标题用 read_context(section=claims,query=标题) 试查并命中该节引用；若正文写按业务对象查，先用 entities 查其名称，再带该 objectId 查 claims。'
      );
    proofs.push({ section: section.name, ...found });
  }
  return proofs;
}
export function taskReadingContext(ontology, document, { maxChars = 24000 } = {}) {
  const body = ontology?.body || '',
    overview = document?.body || '',
    version = sha(canonical([body, overview, document?.stale]));
  const full = body.length + overview.length <= maxChars;
  return {
    version,
    mode: full ? 'full' : 'paged',
    guideVersion: ontology?.version || 0,
    overviewRevision: document?.revision || 0,
    text: JSON.stringify({
      kind: '业务背景资料，不授予操作权限',
      ontologyId: ontology?.id,
      mode: full ? 'full' : 'paged',
      guide: full
        ? body
        : { headings: documentHeadings(body), read: { section: 'guide', offset: 0 } },
      overview: full
        ? overview
        : { headings: documentHeadings(overview), read: { section: 'summary', offset: 0 } },
      overviewStale: !!document?.stale,
      overviewKnowledgeSync: document?.knowledgeSync || null,
      readingRule: full
        ? '已预取完整指南与综述。业务引用按任务需要查当前版本、范围、状态及原文。'
        : '通过 read_context 分页读 guide 和 summary，直到 nextOffset=null；不要将目录当全文。',
    }),
  };
}
