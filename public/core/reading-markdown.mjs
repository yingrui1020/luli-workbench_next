// The workbench reads the same Markdown that its editors save. Raw HTML stays literal.
import { Renderer, Parser } from '../vendor/marked.esm.mjs';
import { escape as e } from './ui.mjs';

import {
  documentHeadings,
  headingSlug,
  referenceTarget,
  tokenizeMarkdown,
  tokenText,
} from '../../src/shared/markdown-structure.mjs';
export * from '../../src/shared/markdown-structure.mjs';

export const safeDocumentHref = href =>
  typeof href === 'string' &&
  !/[\u0000-\u001f\u007f]/.test(href) &&
  /^(?:https?:\/\/|#)/i.test(href);
export function renderReadingMarkdown(
  body,
  {
    prefix = 'reading',
    resolvePerson = () => null,
    resolveKnowledge = () => null,
    resolveTopicSection = () => null,
    questionGroups = [],
  } = {}
) {
  const tokens = tokenizeMarkdown(body),
    headings = documentHeadings(body);
  const renderer = new Renderer();
  const defaultTable = renderer.table.bind(renderer);
  if (questionGroups.length) {
    const groups = new Map(questionGroups.map(g => [g.question, g.claimIds])),
      after = new Map();
    let ids = null,
      last = null;
    for (const token of tokens) {
      const question =
        token.type === 'paragraph' &&
        token.tokens?.length === 1 &&
        token.tokens[0].type === 'strong'
          ? tokenText(token)
          : '';
      if (token.type === 'heading' || (question && groups.has(question))) {
        if (ids && last) after.set(last, ids);
        ids = groups.get(question) || null;
        last = null;
      }
      if (ids && token.type === 'paragraph') last = token;
    }
    if (ids && last) after.set(last, ids);
    const paragraph = renderer.paragraph.bind(renderer);
    renderer.paragraph = token => {
      const links = (after.get(token) || [])
        .map(resolveKnowledge)
        .filter(r => r?.name && safeDocumentHref(r.href));
      return (
        paragraph(token) +
        (links.length
          ? '<details><summary>本题涉及的 ' +
            links.length +
            ' 条知识</summary><ul>' +
            links
              .map(
                r =>
                  '<li><a class="guide-link" data-md-reference="knowledge" href="' +
                  e(r.href) +
                  '">' +
                  e(r.name) +
                  '</a></li>'
              )
              .join('') +
            '</ul></details>'
          : '')
      );
    };
  }
  let nextHeading = 0;
  renderer.heading = token => {
    const h = headings[nextHeading++],
      level = Math.min(6, token.depth + 1);
    const heading =
      '<h' +
      level +
      ' id="' +
      e(prefix + '-' + h.id) +
      '" tabindex="-1">' +
      renderer.parser.parseInline(token.tokens) +
      '</h' +
      level +
      '>';
    const route = token.depth === 2 && resolveTopicSection(h.title);
    if (!route || !safeDocumentHref(route.href)) return heading + '\n';
    return (
      '<div class="reading-section-heading">' +
      heading +
      '<a class="small" href="' +
      e(route.href) +
      '" aria-label="' +
      e(h.title + '，查阅 ' + route.count + ' 条知识') +
      '">查阅 ' +
      e(route.count) +
      ' 条知识</a></div>\n'
    );
  };
  renderer.html = token => e(token.raw);
  renderer.image = token => e(token.raw);
  renderer.table = token =>
    '<div class="reading-table" role="region" aria-label="' +
    e(token.header.map(tokenText).join('、')) +
    '" tabindex="0">' +
    defaultTable(token) +
    '</div>\n';
  renderer.link = token => {
    const label = renderer.parser.parseInline(token.tokens),
      href = token.href,
      ref = referenceTarget(href);
    if (ref) {
      const resolved = (ref.kind === 'person' ? resolvePerson : resolveKnowledge)(ref.id);
      return resolved && safeDocumentHref(resolved.href)
        ? '<a class="guide-link" data-md-reference="' +
            ref.kind +
            '" href="' +
            e(resolved.href) +
            '">' +
            label +
            '</a>'
        : '<span class="muted">' + label + '（引用暂不可用）</span>';
    }
    if (href.startsWith('#') && !href.includes('=')) {
      const id = href.slice(1),
        h =
          headings.find(item => item.id === id) ||
          headings.find(item => headingSlug(item.title) === id);
      const target = h && e(prefix + '-' + h.id);
      return target
        ? '<a href="#' +
            target +
            '" data-action="document-section" data-target="' +
            target +
            '">' +
            label +
            '</a>'
        : label;
    }
    if (!safeDocumentHref(href)) return label;
    return (
      '<a href="' +
      e(href) +
      '"' +
      (href[0] === '#' ? '' : ' target="_blank" rel="noopener noreferrer"') +
      '>' +
      label +
      '</a>'
    );
  };
  return Parser.parse(tokens, { renderer, gfm: true });
}
