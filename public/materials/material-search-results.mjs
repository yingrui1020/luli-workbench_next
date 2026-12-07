import { escape as e } from '../core/ui.mjs';

export function extractionRecords(item) {
  if (Array.isArray(item.records))
    return item.records.filter(
      record => record.eligible !== false && (!record.usage || record.usage === 'active')
    );
  return item.snapshotId && item.usage === 'active' && item.blockCount
    ? [{ sourceId: item.id, snapshotId: item.snapshotId, recordId: item.recordId }]
    : [];
}

export function extractionIds(items) {
  return [
    ...new Set(
      items
        .flatMap(item =>
          item.matchedVersions?.length > 1 ? item.matchedVersions : extractionRecords(item)
        )
        .map(record => record.recordId || record.sourceId + '~' + record.snapshotId)
    ),
  ];
}

export function libraryDetail(item, route, back) {
  const usage = ['active', 'pending', 'retained'].includes(route.tag) ? route.tag : 'all';
  return {
    view: 'material',
    kind: item.kind,
    id: item.id,
    snapshotId: item.kind === 'chat' ? undefined : item.snapshotId,
    recordKeys:
      item.kind === 'chat' && String(route.tag).startsWith('ontology:')
        ? JSON.stringify((item.records || []).map(record => record.recordId))
        : undefined,
    usage,
    back,
  };
}

export function matchLinks(item, detail, route, link) {
  const first = item.matches?.[0];
  const historical = route.tag === 'cited' || /^v\d/i.test(route.tag || '');
  const links = [];
  if (first && route.q) {
    const target =
      item.kind === 'chat' && !historical
        ? { ...detail, speechQuery: route.q, hit: 0 }
        : {
            ...detail,
            id: first.sourceId,
            snapshotId: first.snapshotId,
            blockId: first.blockId,
            section: first.section || 'body',
          };
    const prefix = item.kind === 'chat' ? '命中 ' + item.matchCount + ' 条 · ' : '';
    links.push(link(e(prefix + (first.excerpt || '查看原文')), target, 'materials-name'));
  }
  if (item.matchedVersions?.length > 1)
    for (const version of item.matchedVersions)
      links.push(
        link(
          e(
            [version.versionLabel || '保存记录', version.entryTitle || version.sourceId]
              .filter(Boolean)
              .join(' · ')
          ),
          {
            ...detail,
            id: version.sourceId,
            snapshotId: version.snapshotId,
            blockId: version.blockId || undefined,
          },
          'inline-action'
        )
      );
  return links.map(body => '<div class="record-brief-text">' + body + '</div>').join('');
}

export function combinedRelations(records) {
  const ontologies = new Map();
  const following = new Map();
  const citations = [];
  for (const record of records) {
    for (const origin of record.items) {
      let item = ontologies.get(origin.id);
      if (!item) {
        item = {
          id: origin.id,
          name: origin.name,
          linked: false,
          claims: [],
          sections: 0,
          sectionDescriptions: [],
          runs: [],
          records: [],
        };
        ontologies.set(origin.id, item);
      }
      item.linked ||= origin.linked;
      for (const claim of origin.claims) {
        const existing = item.claims.find(entry => entry.id === claim.id);
        if (existing) existing.evidence.push(...(claim.evidence || []));
        else item.claims.push({ ...claim, evidence: [...(claim.evidence || [])] });
      }
      for (const section of origin.sectionDescriptions || []) {
        const existing = item.sectionDescriptions.find(entry => entry.index === section.index);
        if (existing) existing.evidence.push(...(section.evidence || []));
        else item.sectionDescriptions.push({ ...section, evidence: [...(section.evidence || [])] });
      }
      item.sections = item.sectionDescriptions.length;
      for (const run of origin.runs)
        if (!item.runs.some(existing => existing.id === run.id)) item.runs.push(run);
      if (origin.linked) item.records.push(record);
    }
    for (const project of record.projects.following) following.set(project.id, project);
    for (const ref of record.projects.citations)
      if (
        !citations.some(
          other =>
            other.id === ref.id &&
            other.entry === ref.entry &&
            other.sourceId === ref.sourceId &&
            other.snapshotId === ref.snapshotId &&
            other.blockId === ref.blockId
        )
      )
        citations.push(ref);
  }
  return {
    items: [...ontologies.values()],
    projects: { following: [...following.values()], citations },
  };
}
