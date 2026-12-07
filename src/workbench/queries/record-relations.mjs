export async function materialRelationRecords(id, { client, store, projects }) {
  const detail = await client.request(
    '/v1/library/material?' +
      new URLSearchParams({
        id,
        usage: 'all',
        forRelations: '1',
        limit: 1,
      })
  );
  const records = [];
  for (const version of detail.savedRecords) {
    const sourceId = version.sourceId || detail.source.id;
    try {
      await store.data.prefetchCitation(sourceId, version.snapshotId);
    } catch (error) {
      if (error.status === 403 || error.status === 404) continue;
      throw error;
    }
    const source = detail.entries?.find(entry => entry.id === sourceId);
    const relations = store.materialRelations.detail(sourceId, version.snapshotId);
    records.push({
      sourceId,
      sourceTitle: source?.title || detail.source.title,
      snapshotId: version.snapshotId,
      capturedAt: version.capturedAt,
      versionLabel: version.versionLabel,
      range: version.range,
      eligible: version.eligible,
      usage: version.usage,
      ...relations,
      projects: projects.recordReferences(sourceId, version.snapshotId),
    });
  }
  return { records };
}
