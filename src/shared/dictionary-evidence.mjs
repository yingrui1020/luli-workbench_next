// Cards are frozen with a source. Expose only those recognized in this particular block.
export function dictionaryBlock(snapshot, block) {
  if (!block) return block;
  if (Object.hasOwn(block, 'dictionaryEntries')) {
    const { dictionaryEntries, ...original } = block;
    block = original;
  }
  if (!block.dictionaryMentions?.length) return block;
  const ids = new Set(block.dictionaryMentions.map(mention => mention.entityId));
  const entries = [...ids].flatMap(id => {
    const entry = snapshot.dictionaryCards?.[id];
    return entry?.id === id && typeof entry.text === 'string' ? [entry] : [];
  });
  return entries.length ? { ...block, dictionaryEntries: entries } : block;
}

export function forwardedMessagesText(messages) {
  if (!Array.isArray(messages) || !messages.length) return '';
  const parts = [];
  for (const item of messages) {
    if (!item || typeof item !== 'object' || item.deleted) continue;
    const sender = item.sender?.name || item.sender?.open_id || item.sender?.id || '';
    const body =
      typeof item.text === 'string' && item.text
        ? item.text
        : typeof item.content === 'string'
          ? item.content
          : '';
    const header = [sender, item.createdAt || item.create_time].filter(Boolean).join(' ');
    const line = [header, body].filter(Boolean).join(': ');
    if (line) parts.push(line);
    const nested = forwardedMessagesText(item.forwardedMessages);
    if (nested) parts.push(nested);
  }
  return parts.join('\n');
}

export function citationText(block, evidence = {}) {
  if (!block) return '';
  if (!evidence || !Object.hasOwn(evidence, 'dictionaryEntityId')) {
    const base = block.text || '';
    const forwarded = block.deleted ? '' : forwardedMessagesText(block.forwardedMessages);
    return forwarded ? (base ? base + '\n' + forwarded : forwarded) : base;
  }
  const id = evidence.dictionaryEntityId;
  if (
    typeof id !== 'string' ||
    !id ||
    !evidence.blockId ||
    evidence.imageId ||
    evidence.mediaId ||
    evidence.appearanceId
  )
    return '';
  return block.dictionaryEntries?.find(card => card.id === id)?.text || '';
}

export function dictionaryMeaning(snapshot, block) {
  const entries = dictionaryBlock(snapshot, block)?.dictionaryEntries;
  if (entries?.length)
    return entries
      .map(({ id, names, aliases, definitions }) => ({
        id,
        names,
        aliases,
        definitions,
        mentions: block.dictionaryMentions
          .filter(mention => mention.entityId === id)
          .map(mention => mention.name)
          .sort(),
      }))
      .sort((a, b) => a.id.localeCompare(b.id));
}
