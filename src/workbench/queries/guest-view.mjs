import { inDutyPeriod } from '../../people/organization-scope.mjs';
import { tokenizeMarkdown, tokenText } from '../../shared/markdown-structure.mjs';
import { AppError, safeTaskText } from '../../shared/storage-utils.mjs';
import { marked } from '../../shared/vendor/marked.esm.mjs';
import { dateInZone, validId } from '../knowledge/knowledge-model.mjs';
import { projectMarkdown } from '../projects/project-document-model.mjs';

// Keep visible prose, including knowledge labels, without sending destinations or image captions.
export function guestText(value) {
  if (typeof value !== 'string' || !value) return '';
  const tokens = tokenizeMarkdown(value);
  marked.walkTokens(tokens, token => {
    if (
      token.type === 'image' ||
      token.type === 'html' ||
      (token.type === 'link' &&
        /^(?:#(?:source=|module=materials|view=material)|\/(?:api|materials)\/|mailto:)/i.test(
          token.href
        ))
    )
      token.tokens = [];
  });
  return safeTaskText(tokens.map(tokenText).join('\n'))
    .replace(
      /(?:[a-z][a-z0-9+.-]{0,24}:\/\/|www\.|data:image\/|#(?:source|module|view|person)=|\/(?:materials|api)\/|(?:knowledge|person):|#person\/)[^\s<>"，。；、！？）】]+/gi,
      ''
    )
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n\s*/g, '\n')
    .trim();
}

export function guestAgents(repo) {
  return {
    items: repo.listAgents().map(({ name, role, enabled }) => ({
      name: guestText(name),
      role: guestText(role),
      enabled: enabled === true,
    })),
  };
}

function sectionsFor(items, bookId, day) {
  const current = items.filter(
    item => item.bookId === bookId && !item.archived && inDutyPeriod(item, day)
  );
  const nodes = Map.groupBy(
    current.filter(row => row.kind === 'node'),
    row => row.parentId || ''
  );
  const duties = Map.groupBy(
    current.filter(row => row.kind === 'duty' && !row.unresolved?.length),
    row => row.parentId
  );
  const sections = [];
  function append(node, path) {
    const name = guestText(node.name);
    const notes = new Set([guestText(projectMarkdown(node.markdown).body)]);
    const people = [];
    for (const row of duties.get(node.id) || []) {
      const role = [guestText(row.scope), guestText(row.name)].filter(Boolean).join(' · ');
      for (const person of row.persons || []) {
        const label = guestText(person.name);
        if (label) people.push({ name: label, role });
      }
      const body = guestText(projectMarkdown(row.markdown).body);
      if (body && body !== role) notes.add([role, body].filter(Boolean).join('　'));
    }
    sections.push({ name, path, text: [...notes].filter(Boolean).join('\n'), people });
    return name;
  }
  // A project roster has at most two levels. Never promote a child of an unavailable section.
  for (const parent of nodes.get('') || []) {
    const path = append(parent, '');
    for (const child of nodes.get(parent.id) || []) append(child, path);
  }
  return sections;
}

function unavailable() {
  throw new AppError('此项目分工未开放', 403);
}

export async function guestDuties(store, client, ontology, bookId) {
  if (!validId(ontology)) unavailable();
  const associated = () =>
    store
      .organizationBooks(ontology)
      .filter(b => b.type === 'project' && b.ontologyId === ontology && validId(b.id));
  const allowed = associated();
  const selected = bookId || allowed[0]?.id;
  if (!selected) return { books: [], bookId: '', sections: [] };
  if (!allowed.some(b => b.id === selected)) unavailable();
  const day = dateInZone();
  const query = new URLSearchParams({ bookId: selected, type: 'project', activeOn: day });
  const result = await client.request('/v1/org/directory?' + query);

  // Recheck the actual book and live scope after the cross-service read. A project link can
  // select a roster without its own ontology; a company directory must never qualify.
  const { book } = result;
  if (book?.id !== selected) unavailable();
  const live = new Map(result.books.map(b => [b.id, b]));
  live.set(selected, book);
  const books = associated().filter(b => {
    const book = live.get(b.id);
    return (
      book?.type === 'project' &&
      book.version === b.version &&
      (book.ontologyId ? book.ontologyId === ontology : b.linkedProjectIds?.length)
    );
  });
  if (!books.some(b => b.id === selected)) unavailable();
  return {
    books: books.map(({ id, name }) => ({ id, name: guestText(name) })),
    bookId: selected,
    sections: sectionsFor(result.items, selected, day),
  };
}
