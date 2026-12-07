import { marked } from './vendor/marked.esm.mjs';

export const headingSlug = text =>
  String(text)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .trim()
    .replace(/\s+/g, '-');
export const tokenizeMarkdown = body =>
  marked.lexer(String(body ?? '').replace(/\r\n?/g, '\n'), { gfm: true });
export function tokenText(token) {
  if (token.tokens) return token.tokens.map(tokenText).join('');
  if (token.items) return token.items.map(tokenText).join('\n');
  if (token.header)
    return [token.header, ...token.rows].map(row => row.map(tokenText).join(' ')).join('\n');
  return token.text ?? (token.type === 'space' || token.type === 'br' ? '\n' : '');
}
export const plainMarkdown = body => tokenizeMarkdown(body).map(tokenText).join('\n').trim();
export function documentHeadings(body) {
  const headings = [],
    seen = new Map();
  marked.walkTokens(tokenizeMarkdown(body), token => {
    if (token.type !== 'heading') return;
    const title = tokenText(token),
      base = headingSlug(token.text || title) || 'section',
      count = seen.get(base) || 0;
    seen.set(base, count + 1);
    headings.push({ level: token.depth, title, id: base + (count ? '-' + count : '') });
  });
  return headings;
}
export function referenceTarget(href) {
  const match = String(href).match(/^(person:|#person\/|knowledge:)([a-zA-Z0-9_-]{1,160})$/);
  return match ? { kind: match[1] === 'knowledge:' ? 'knowledge' : 'person', id: match[2] } : null;
}
export function referencedIds(body, kind) {
  const ids = new Set();
  marked.walkTokens(tokenizeMarkdown(body), token => {
    const ref = token.type === 'link' && referenceTarget(token.href);
    if (ref?.kind === kind) ids.add(ref.id);
  });
  return ids;
}
