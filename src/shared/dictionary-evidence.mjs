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

export function citationText(block, evidence) {
  if (!block) return '';
  if (!Object.hasOwn(evidence, 'dictionaryEntityId')) return block.text || '';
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
