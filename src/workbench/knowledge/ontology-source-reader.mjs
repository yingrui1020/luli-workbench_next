import { AppError } from '../../shared/storage-utils.mjs';
import { selectedChatAssets, selectedChatPeople } from '../../shared/chat-assets.mjs';
import { dictionaryBlock } from '../../shared/dictionary-evidence.mjs';

/** A current chat is the union of accepted windows; each item keeps its own citation. */
export function ontologySourceContent(store, source, snapshotId = null) {
  const aggregate = store.data.remote && source.kind === 'chat' && !snapshotId;
  const selections = aggregate
    ? store.data.selectedVersions(source.id)
    : [{ snapshotId: snapshotId || source.snapshotId, blockIds: null }];
  if (!selections.length)
    return {
      source: { ...source, aggregate, snapshotId: null },
      blocks: [],
      media: [],
      attachments: [],
      comments: [],
      people: [],
    };
  const result = {
    source: { ...source, aggregate, snapshotId: aggregate ? null : selections[0].snapshotId },
    blocks: [],
    media: [],
    attachments: [],
    comments: [],
    people: [],
  };
  for (const selection of selections) {
    const snapshot = store.data.remote
      ? store.data.readableSnapshot(source.id, selection.snapshotId)
      : store.readSnapshot(selection.snapshotId);
    if (!store.snapshotBelongsTo(snapshot, source)) throw new AppError('来源版本不匹配', 404);
    const blocks = (snapshot.blocks || []).filter(
      block => !selection.blockIds || selection.blockIds.includes(block.id)
    );
    const assets = aggregate ? selectedChatAssets(snapshot, selection.blockIds) : snapshot;
    const append = items =>
      items.map(item => ({
        ...item,
        ...(aggregate ? { sourceId: source.id, snapshotId: selection.snapshotId } : {}),
      }));
    result.blocks.push(...append(blocks.map(block => dictionaryBlock(snapshot, block))));
    result.people.push(
      ...append(
        aggregate ? selectedChatPeople(snapshot, selection.blockIds) : snapshot.people || []
      )
    );
    result.comments.push(...append(snapshot.comments || []));
    result.media.push(...append(assets.media || []));
    result.attachments.push(...append(assets.attachments || []));
    if (!aggregate)
      result.source = {
        ...source,
        ...snapshot.source,
        id: source.id,
        snapshotId: selection.snapshotId,
      };
  }
  if (aggregate) {
    result.blocks.sort(
      (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.id.localeCompare(b.id)
    );
    result.source = {
      ...result.source,
      latestSnapshotId: source.snapshotId,
      messageRange: selections[0].range,
      gaps: selections[0].gaps || [],
    };
  }
  return result;
}
