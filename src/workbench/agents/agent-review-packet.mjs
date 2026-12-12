import { AppError, canonical, sha } from '../../shared/storage-utils.mjs';
import { proposalHash } from './agent-review-flow.mjs';
import { citationText, dictionaryBlock } from '../../shared/dictionary-evidence.mjs';
import { scopeTrigger } from '../knowledge/business-scope.mjs';
import { isTermConcept, isTermDefinition } from '../knowledge/knowledge-schema.mjs';

export function pendingCandidates(agent, run) {
  return agent.store.db
    .prepare(
      "SELECT payload FROM proposals WHERE ontology=? AND state='pending' AND json_extract(payload,'$.runId')=? ORDER BY rowid"
    )
    .all(run.ontologyId, run.id)
    .map(row => JSON.parse(row.payload));
}

export const evidenceKey = e =>
  [e.sourceId, e.snapshotId, e.imageId || e.mediaId || e.appearanceId || e.blockId].join(':');
const integer = { type: 'integer', minimum: 0 },
  string = { type: 'string' };
function readTool(name, description, properties, required = []) {
  return {
    type: 'function',
    deferLoading: false,
    name,
    description,
    inputSchema: { type: 'object', properties, required, additionalProperties: false },
  };
}
export const packetTools = [
  readTool(
    'read_candidates',
    '分页读取本任务的候选知识及引用。按 offset 续读。可按建议编号或关键词定位返工项。',
    { offset: integer, proposalId: string, query: string, includeReviewed: { type: 'boolean' } }
  ),
  readTool(
    'read_cited_block',
    '读取冻结版本的指定原文块或人员出现记录，可按 offset 续读。图片使用 read_image。',
    { sourceId: string, snapshotId: string, blockId: string, offset: integer },
    ['sourceId', 'snapshotId', 'blockId']
  ),
];

export function candidatePacket(
  agent,
  run,
  candidates,
  retained = new Set(),
  { reviewPublishedTerms = false, showChangedReferences = false } = {}
) {
  const cache = new Map(),
    hashes = new Map(),
    evidence = new Set(),
    reviewed = new Set(),
    delivered = new Set(),
    parts = new Map();
  const updateTargets = new Map();
  const oldRecords = new Map(
    (run.baseRecords || agent.store?.snapshot?.records || []).map(r => [r.id, r])
  );
  const current = showChangedReferences
    ? new Map(agent.store.snapshot.records.map(r => [r.id, r]))
    : null;
  const entries = candidates.flatMap(p => {
    hashes.set(p.id, proposalHash(p));
    const changedReferences = current ? agent.store.proposalChangedReferences(p, current) : [];
    return p.records.flatMap(r => {
      if (retained.has(p.id + '/' + r.id)) reviewed.add(p.id + '/' + r.id);
      const item = { ...r };
      if (item.body === item.text) delete item.body;
      if (r.kind === 'ontology' && run.contract?.version >= 7) {
        item.topicCount = run.overviewTopicWork?.length || 0;
        item.coverageReadTool = 'read_overview_knowledge';
        delete item.overviewQuestions;
      } else if (r.kind === 'ontology' && run.contract?.version === 6 && r.overviewQuestions) {
        item.questionCount = r.overviewQuestions.length;
        item.questionReadTool = 'read_overview_knowledge';
        delete item.overviewQuestions;
      }
      const old = oldRecords.get(r.id);
      const previous =
        old && p.baseHashes?.[r.id] === sha(canonical(old))
          ? {
              id: old.id,
              kind: old.kind,
              name: old.name,
              objectId: old.objectId,
              text: old.text || old.overview,
              scope: old.scope,
            }
          : undefined;
      if (
        r.kind === 'claim' &&
        previous &&
        run.trigger === scopeTrigger &&
        canonical(previous.text) !== canonical(r.text)
      )
        updateTargets.set(p.id + '/' + r.id, previous);
      return { p, r, item, previous, changedReferences };
    });
  });
  const recordsByKey = new Map(entries.map(({ p, r }) => [p.id + '/' + r.id, r])),
    verifications = new Map();
  const inherited = new Map();
  if (reviewPublishedTerms && run.trigger === scopeTrigger && run.businessMatch?.ids.length) {
    const published = new Map(
      agent.store.snapshot.records.filter(r => r.ontologyId === run.ontologyId).map(r => [r.id, r])
    );
    for (const { p, r } of entries) {
      const old = published.get(r.id);
      const publishedTerm =
        old?.kind === 'claim'
          ? isTermDefinition(old, published.get(old.objectId))
          : isTermConcept(old);
      if (!publishedTerm || p.baseHashes?.[r.id] !== sha(canonical(old))) continue;
      const prior = new Set((old.evidence || []).map(canonical));
      for (const ref of r.evidence || []) {
        if (!prior.has(canonical(ref)) || ref.appearanceId) continue;
        const key = JSON.stringify([
          ref.sourceId,
          ref.snapshotId,
          ref.imageId ? 'image' : 'block',
          ref.imageId || ref.blockId,
        ]);
        if (!inherited.has(key)) inherited.set(key, []);
        inherited.get(key).push(ref);
      }
    }
  }
  // Automatic business updates may recheck the exact citations the term already had.
  // They cannot browse a historical source or use it as new extraction input.
  function priorCitation(ev) {
    const store = agent.store,
      refs = inherited.get(
        JSON.stringify([
          ev.sourceId,
          ev.snapshotId,
          ev.imageId ? 'image' : 'block',
          ev.imageId || ev.blockId,
        ])
      );
    if (
      !refs ||
      run.revokedMaterial ||
      !store.materialRelations.linked(run.ontologyId, ev.sourceId, ev.snapshotId)
    )
      return;
    const scope = run.definition.scope.sourceIds;
    if (scope.length && !scope.some(id => store.data.sameSource(id, ev.sourceId))) return;
    if (!refs.every(ref => store.data.permitsCitation(ref))) return;
    const snapshot = store.readSnapshot(ev.snapshotId);
    if (store.snapshotBelongsTo(snapshot, { id: ev.sourceId })) return { snapshot, refs };
  }
  function material(ev) {
    const key = ev.sourceId + '/' + ev.snapshotId;
    if (!cache.has(key)) cache.set(key, agent.evidenceSource(run, ev.sourceId, ev.snapshotId));
    return cache.get(key);
  }
  function original(ev) {
    let source;
    try {
      source = material(ev);
    } catch (error) {
      if (!inherited.size) throw error;
    }
    if (ev.appearanceId) return source?.snapshot.people?.find(p => p.openId === ev.appearanceId);
    if (source?.version.blockIds.includes(ev.blockId))
      return dictionaryBlock(
        source.snapshot,
        source.snapshot.blocks.find(b => b.id === ev.blockId)
      );
    const prior = priorCitation(ev);
    if (!prior) return;
    const raw = prior.snapshot.blocks.find(b => b.id === ev.blockId);
    if (!raw) return;
    const ids = new Set(prior.refs.map(r => r.dictionaryEntityId).filter(Boolean));
    return dictionaryBlock(prior.snapshot, {
      ...raw,
      dictionaryMentions: raw.dictionaryMentions?.filter(m => ids.has(m.entityId)),
    });
  }
  function priorImage(args) {
    return priorCitation({
      sourceId: args.sourceId,
      snapshotId: args.snapshotId,
      imageId: args.mediaId,
    })?.snapshot;
  }
  function readBlock(a) {
    const e = { sourceId: a.sourceId, snapshotId: a.snapshotId, blockId: a.blockId };
    let block = original(e);
    if (!block) {
      e.appearanceId = a.blockId;
      block = original(e);
    }
    if (!block) throw new AppError('原文块不在本次冻结范围', 404);
    const json = JSON.stringify(block),
      offset = Math.max(0, Number(a.offset) || 0),
      size = 6500;
    if (offset % size !== 0 || offset >= json.length) throw new AppError('请使用返回的原文偏移');
    const id = evidenceKey(e),
      seen = parts.get(id) || new Set();
    seen.add(offset);
    parts.set(id, seen);
    if (seen.size === Math.ceil(json.length / size)) evidence.add(id);
    return {
      sourceId: e.sourceId,
      snapshotId: e.snapshotId,
      blockId: a.blockId,
      original: json.slice(offset, offset + size),
      nextOffset: offset + size < json.length ? offset + size : null,
    };
  }
  function read(a = {}) {
    if (a.includeReviewed && !a.proposalId && !a.query)
      throw new AppError('请指定要重新核对的建议编号或关键词');
    const scope = a.includeReviewed
      ? entries
      : entries.filter(({ p, r }) => !retained.has(p.id + '/' + r.id));
    const rows =
      a.proposalId || a.query
        ? scope.filter(
            ({ p, r }) =>
              (!a.proposalId || p.id === a.proposalId) &&
              (!a.query ||
                (r.id + ' ' + r.name + ' ' + (r.text || r.body || ''))
                  .toLowerCase()
                  .includes(a.query.toLowerCase()))
          )
        : scope;
    const offset = Math.max(0, Number(a.offset) || 0),
      items = [],
      originals = {},
      omitted = new Set();
    let size = 0;
    for (let i = offset; i < rows.length; i++) {
      const { p, r, item, previous, changedReferences } = rows[i],
        row = {
          proposalId: p.id,
          hash: hashes.get(p.id),
          record: item,
          ...(previous ? { previous } : {}),
        };
      if (changedReferences.length) row.changedReferences = changedReferences;
      const extra = {},
        keys = [];
      for (const ev of r.evidence || []) {
        const key = evidenceKey(ev);
        if (
          Object.hasOwn(originals, key) ||
          Object.hasOwn(extra, key) ||
          omitted.has(key) ||
          evidence.has(key) ||
          ev.imageId ||
          ev.mediaId
        )
          continue;
        let raw;
        try {
          raw = original(ev);
        } catch {}
        if (!raw) continue;
        const bytes = JSON.stringify(raw).length;
        if (bytes > 3800) {
          omitted.add(key);
          continue;
        }
        extra[key] = raw;
        keys.push(key);
      }
      const nextSize = JSON.stringify(row).length + JSON.stringify(extra).length;
      if (items.length && (size + nextSize > 18000 || items.length >= 40)) break;
      size += nextSize;
      items.push(row);
      Object.assign(originals, extra);
      for (const key of keys) evidence.add(key);
      reviewed.add(p.id + '/' + r.id);
      delivered.add(p.id + '/' + r.id);
    }
    return {
      offset,
      nextOffset: offset + items.length < rows.length ? offset + items.length : null,
      totalRecords: rows.length,
      items,
      originals,
    };
  }
  function recordChecks({ checks }) {
    if (!Array.isArray(checks) || !checks.length || checks.length > 30)
      throw new AppError('每次登记 1 至 30 条已核对的记录');
    const batch = new Map();
    for (const check of checks) {
      const key = check?.proposalId + '/' + check?.recordId,
        r = recordsByKey.get(key);
      if (!r || !delivered.has(key)) throw new AppError('请先在当前审查中读取相应候选');
      const fact = String(check.fact || '').trim(),
        refs = r.evidence || [],
        anchors = check.anchors;
      if (
        fact.length < 8 ||
        fact.length > 450 ||
        !Array.isArray(anchors) ||
        !anchors.length ||
        anchors.length > refs.length
      )
        throw new AppError('请写明已核对的业务含义、适用条件及对应原文位置');
      if (!refs.every(e => evidence.has(evidenceKey(e))))
        throw new AppError('该记录仍有本轮未读取的引文或图片');
      const snapshots = new Set(refs.map(e => e.sourceId + '/' + e.snapshotId)),
        indices = new Set(),
        checked = [];
      for (const anchor of anchors) {
        const index = anchor?.index,
          excerpt = String(anchor?.excerpt || '').trim(),
          e = refs[index];
        if (
          !Number.isInteger(index) ||
          index < 0 ||
          !e ||
          indices.has(index) ||
          excerpt.length < 2 ||
          excerpt.length > 240
        )
          throw new AppError('核验依据须使用本条引文序号和可定位的原句或图中字段值');
        if (!e.imageId && !e.mediaId) {
          const raw = original(e),
            normalize = s => s.replace(/\s+/g, '');
          const content = e.appearanceId ? JSON.stringify(raw ?? null) : citationText(raw, e);
          if (!raw || !normalize(content).includes(normalize(excerpt)))
            throw new AppError('核验摘句与指定的冻结原文不符');
        }
        indices.add(index);
        snapshots.delete(e.sourceId + '/' + e.snapshotId);
        checked.push({ index, excerpt });
      }
      if (snapshots.size) throw new AppError('请为该记录的每个引用版本至少列出一处具体核验依据');
      const target = String(check.targetMatch || '').trim();
      if (updateTargets.has(key) && (!target || target.length > 600))
        throw new AppError(
          '请对照旧知识与新原文，说明为什么属于同一对象、具体事项和范围；不一致时请退回。'
        );
      batch.set(key, { fact, anchors: checked, ...(target ? { targetMatch: target } : {}) });
    }
    for (const [key, value] of batch) verifications.set(key, value);
    return { recorded: batch.size, total: verifications.size };
  }
  function unreadSummary() {
    const allRows = entries.filter(({ p, r }) => !retained.has(p.id + '/' + r.id));
    const unreadOffsets = [];
    for (let i = 0; i < allRows.length; i++) {
      const { p, r } = allRows[i];
      if (!reviewed.has(p.id + '/' + r.id)) unreadOffsets.push(i);
    }
    return {
      total: entries.length,
      read: reviewed.size,
      remaining: Math.max(0, entries.length - reviewed.size),
      firstUnreadOffset: unreadOffsets[0] ?? null,
      sampleUnreadOffsets: unreadOffsets.slice(0, 12),
    };
  }
  return {
    read,
    readBlock,
    recordChecks,
    unreadSummary,
    priorImage,
    updateTargets,
    verifications,
    evidence,
    reviewed,
    delivered,
  };
}
