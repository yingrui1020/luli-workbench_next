/** Data owns visibility and version choice; the workbench supplies exact linked or cited records. */
export async function workspaceLibrary(search, { client, store, projects }) {
  const params = new URLSearchParams(search);
  const tag = params.get('tag') || 'all';
  const ontologies = store.snapshot.records
    .filter(r => r.kind === 'ontology')
    .map(({ id, name }) => ({ id, name }));
  const { materialRelations } = store;
  const withOntologies = item => {
    const records = item.snapshotId
      ? [{ sourceId: item.id, snapshotId: item.snapshotId }]
      : item.records || [];
    const linked = new Map();
    for (const r of records)
      for (const row of materialRelations.lists(r.sourceId, r.snapshotId)) linked.set(row.id, row);
    return { ...item, ontologies: [...linked.values()] };
  };
  let result;
  if (tag !== 'cited' && !tag.startsWith('ontology:')) {
    result = await client.request('/v1/library?' + params);
  } else {
    const probe = new URLSearchParams({
      records: 'workspace-records',
      kind: params.get('kind') || 'all',
      usage: params.get('usage') || 'all',
      limit: '200',
    });
    const recordScope = [];
    let offset = 0;
    do {
      probe.set('offset', String(offset));
      const page = await client.request('/v1/library?' + probe);
      for (const row of page.items) {
        const sourceId = row.sourceId || row.id;
        const { snapshotId } = row;
        if (tag !== 'cited') {
          if (materialRelations.linked(tag.slice('ontology:'.length), sourceId, snapshotId))
            recordScope.push({ sourceId, snapshotId });
          continue;
        }
        const refs = [
          ...materialRelations.citations(sourceId, snapshotId),
          ...projects.recordReferences(sourceId, snapshotId).citations,
        ];
        if (refs.length)
          recordScope.push({
            sourceId,
            snapshotId,
            blockIds: [...new Set(refs.map(ref => ref.blockId).filter(Boolean))],
            assetIds: [
              ...new Set(
                refs.flatMap(ref => [ref.imageId, ref.assetId, ref.attachmentId]).filter(Boolean)
              ),
            ],
            wholeRecord: refs.some(
              ref => !ref.blockId && !ref.imageId && !ref.assetId && !ref.attachmentId
            ),
          });
      }
      offset = page.nextOffset;
    } while (offset !== null);
    result = await client.request('/v1/library/search', {
      ...Object.fromEntries(params),
      recordScope,
    });
  }
  return { ...result, items: result.items.map(withOntologies), ontologies };
}
