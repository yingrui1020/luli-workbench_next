export function chatMessageBlocks(snapshot) {
  const originals = snapshot.original?.messages;
  const systemIds = new Set(
    (Array.isArray(originals) ? originals : [])
      .filter(row => (row.msg_type || row.message_type) === 'system' && row.message_id)
      .map(row => row.message_id)
  );
  return (snapshot.blocks || [])
    .filter(row => row.type === 'message' || row.type === 'message-excerpt')
    .map(row =>
      !row.messageType && systemIds.has(row.messageId || row.id)
        ? { ...row, messageType: 'system' }
        : row
    );
}
