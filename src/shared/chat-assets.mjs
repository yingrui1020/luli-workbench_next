export function selectedChatPeople(snapshot, blockIds) {
  const ids = new Set(blockIds),
    all = snapshot.blocks || [];
  if (ids.size && all.every(b => ids.has(b.id))) return snapshot.people || [];
  const people = new Set(
    all
      .filter(b => ids.has(b.id))
      .flatMap(b => [
        b.sender?.id,
        b.sender?.open_id,
        b.sender?.sender_id?.open_id,
        b.authorId,
        ...(b.mentions || []).map(p => p.openId || p.id),
      ])
      .filter(Boolean)
  );
  return (snapshot.people || []).filter(p => people.has(p.openId));
}

export function selectedChatAssets(snapshot, blockIds) {
  const selected = new Set(blockIds),
    blocks = snapshot.blocks || [],
    messages = new Set(
      blocks
        .filter(block => selected.has(block.id))
        .flatMap(block => [block.id, block.messageId])
        .filter(Boolean)
    );
  const entireWindow =
    selected.size > 0 &&
    blocks
      .filter(block => ['message', 'message-excerpt'].includes(block.type))
      .every(block => selected.has(block.id));
  const keep = item => {
    const id = item.messageId || item.message_id;
    return id ? messages.has(id) : entireWindow;
  };
  return {
    media: (snapshot.media || []).filter(keep),
    attachments: (snapshot.attachments || []).filter(keep),
    unknownMediaScope: entireWindow
      ? 0
      : [...(snapshot.media || []), ...(snapshot.attachments || [])].filter(
          item => !item.messageId && !item.message_id
        ).length,
  };
}
