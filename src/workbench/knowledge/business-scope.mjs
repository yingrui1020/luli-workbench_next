import { AppError, canonical, sha } from '../../shared/storage-utils.mjs';
import {
  directoryOwnsOrganization,
  updateDirectoryGuide,
} from '../../people/organization-scope.mjs';
import { guideReferenceIds } from './guide-markdown.mjs';
import { inOntology } from './knowledge-model.mjs';
import { findingKey } from '../agents/agent-review-flow.mjs';

export const scopeTrigger = 'business_update';

export function frozenGuide(store, ontologyId) {
  const ontology = store.snapshot.records.find(r => r.id === ontologyId);
  const body = ontology?.body || '';
  const section =
    body.match(/^## 已纳入业务[ \t]*\r?\n([\s\S]*?)(?=^#{1,2} |(?![\s\S]))/m)?.[1] || '';
  const objects = new Map(
    store.snapshot.records
      .filter(r => r.ontologyId === ontologyId && r.kind === 'concept')
      .map(r => [r.id, r])
  );
  const businesses = guideReferenceIds(section)
    .map(id => objects.get(id))
    .filter(Boolean)
    .map(r => ({
      id: r.id,
      name: r.name,
      aliases: r.aliases || [],
      objects: guideReferenceIds(r.body)
        .map(id => objects.get(id))
        .filter(Boolean)
        .map(({ id, name }) => ({ id, name })),
    }));
  return {
    body,
    businesses,
    version: sha(canonical([body, businesses])),
    recordVersion: ontology?.version,
  };
}

export function scopeEnabled(ontology) {
  return (
    ontology?.constructionMode === 'manual' &&
    Number.isSafeInteger(ontology.continuousFrom) &&
    ontology.continuousFrom >= 0
  );
}

export function applicableDecisions(store, ontologyId, businesses) {
  if (!businesses.length) return [];
  const terms = businesses
    .flatMap(b => [b.name, ...b.aliases, ...b.objects.map(o => o.name)])
    .map(s => s.toLowerCase());
  const rows = store.db
    .prepare(
      `SELECT d.value AS decision FROM agent_runs a,json_each(a.payload,'$.reviewDecisions') d
    WHERE a.ontology=? AND json_extract(a.payload,'$.archivedAt') IS NULL ORDER BY a.rowid,d.key`
    )
    .all(ontologyId);
  const relevant = new Map();
  for (const { decision } of rows) {
    const { key, question, answer, at } = JSON.parse(decision);
    if (terms.some(t => t && (question + ' ' + answer).toLowerCase().includes(t)))
      relevant.set(key, { key, question, answer, at });
  }
  return [...relevant.values()];
}

export function affectedRevisionKnowledge(store, ontologyId, versions) {
  const revisions = versions.filter(version => version.beforeAfter && version.previousSnapshotId);
  return store.snapshot.records
    .filter(record => inOntology(record, ontologyId))
    .flatMap(record => {
      const affected = (record.evidence || []).flatMap(evidence =>
        revisions.flatMap(version => {
          if (
            evidence.snapshotId !== version.previousSnapshotId ||
            !store.data.sameSource(evidence.sourceId, version.id)
          )
            return [];
          const { changed, deleted } = version.beforeAfter;
          const change = changed.some(block => block.blockId === evidence.blockId)
            ? 'modified'
            : deleted.some(block => block.blockId === evidence.blockId)
              ? 'deleted'
              : null;
          return change
            ? [
                {
                  sourceId: version.id,
                  snapshotId: evidence.snapshotId,
                  blockId: evidence.blockId,
                  change,
                  quote: evidence.quote,
                },
              ]
            : [];
        })
      );
      return affected.length
        ? [
            {
              id: record.id,
              name: record.name,
              objectId: record.objectId,
              version: record.version,
              text: record.text || record.body,
              evidence: affected,
            },
          ]
        : [];
    });
}

export function businessContext(store, run) {
  const sourceIds = new Set(run.sourceIds),
    knownObjects = new Set(
      (run.guideSnapshot?.businesses || []).flatMap(b => [b.id, ...b.objects.map(o => o.id)])
    );
  const usesSource = r =>
    r.evidence?.some(
      e =>
        sourceIds.has(e.sourceId) ||
        [...sourceIds].some(id => store.data.sameSource(id, e.sourceId))
    );
  const published = store.snapshot.records.filter(
    r => r.kind === 'claim' && r.ontologyId === run.ontologyId
  );
  const related = published.filter(r => usesSource(r) || knownObjects.has(r.objectId));
  const terms = (run.guideSnapshot?.businesses || [])
    .flatMap(b => [b.name, ...b.aliases, ...b.objects.map(o => o.name)])
    .map(s => s.toLowerCase());
  const pendingEvidence = [];
  const rows = store.db
    .prepare(
      `SELECT DISTINCT a.id, f.value AS finding FROM agent_runs a, json_each(a.payload,'$.qualityReview.findings') f
    WHERE a.ontology=? AND a.status='partial' AND json_extract(f.value,'$.severity')='needs_evidence'
    AND json_extract(a.payload,'$.revokedMaterial') IS NULL AND json_extract(a.payload,'$.archivedAt') IS NULL
    AND EXISTS (SELECT 1 FROM proposals p WHERE p.ontology=a.ontology AND p.state='pending' AND json_extract(p.payload,'$.runId')=a.id)`
    )
    .all(run.ontologyId);
  for (const row of rows) {
    const f = JSON.parse(row.finding),
      text = [f.description, ...(f.recordIds || [])].join(' ').toLowerCase();
    if (terms.some(s => s && text.includes(s)) || related.some(r => f.recordIds?.includes(r.id)))
      pendingEvidence.push({
        runId: row.id,
        key: f.issueKey || findingKey(f),
        recordIds: f.recordIds || [],
        question: f.description,
      });
  }
  const affected = new Map(
    affectedRevisionKnowledge(store, run.ontologyId, run.sourceVersions).map(item => [
      item.id,
      item.evidence,
    ])
  );
  return {
    affectedClaims: related
      .sort(
        (a, b) =>
          Number(affected.has(b.id)) - Number(affected.has(a.id)) ||
          Number(usesSource(b)) - Number(usesSource(a))
      )
      .filter((item, index) => index < 24 || affected.has(item.id))
      .map(claim => ({
        id: claim.id,
        name: claim.name,
        objectId: claim.objectId,
        text: String(claim.text || claim.body || '').slice(0, 260),
        scope:
          claim.scope?.label ||
          (claim.scope && typeof claim.scope === 'object'
            ? Object.keys(claim.scope).length
              ? claim.scope
              : null
            : claim.scope) ||
          null,
        validFrom: claim.validFrom || null,
        affectedBlocks: affected.get(claim.id) || [],
      })),
    pendingEvidence: pendingEvidence.slice(0, 12),
    sourceChanges: run.sourceVersions.map(({ id, diff }) => ({
      sourceId: id,
      kind: diff?.kind,
      removed: diff?.removed?.slice(0, 32),
    })),
  };
}

export function guideStillCurrent(store, ontologyId, prior) {
  const current = frozenGuide(store, ontologyId);
  if (current.version === prior?.version) return true;
  if (
    !directoryOwnsOrganization(ontologyId) ||
    typeof prior?.body !== 'string' ||
    !Array.isArray(prior.businesses)
  )
    return false;
  const revised = updateDirectoryGuide(prior.body);
  return (
    revised !== prior.body &&
    sha(canonical([prior.body, prior.businesses])) === prior.version &&
    sha(canonical([revised, prior.businesses])) === current.version
  );
}

export function assertScopeCurrent(store, run) {
  const ontology = store.snapshot.records.find(r => r.id === run.ontologyId);
  if (!scopeEnabled(ontology) || !guideStillCurrent(store, run.ontologyId, run.guideSnapshot))
    throw new AppError('持续更新的业务范围或指南已调整，请按当前版本重新核对', 409);
  for (const item of run.materialSelection) {
    if (
      !store.data.isActive(item.sourceId) ||
      store.materialRelations.edge(run.ontologyId, item.sourceId, item.snapshotId)?.active === 0 ||
      !store.data.permitsCitation(item)
    )
      throw new AppError('资料已移出可用范围', 409);
  }
}

export const scopeTool = {
  type: 'function',
  name: 'record_business_scope',
  deferLoading: false,
  description:
    '登记本次资料涉及的已纳入业务编号和判断依据。范围外传空数组，可基于标题、摘要或首屏明确判断，无需翻完全文。范围内读完本次原文后登记，再提交变更。',
  inputSchema: {
    type: 'object',
    properties: {
      businessIds: { type: 'array', items: { type: 'string' } },
      reason: { type: 'string' },
      evidenceRequestKeys: {
        type: 'array',
        items: { type: 'string' },
        description: '本份新原文可以补证的待补证问题编号，可为空',
      },
    },
    required: ['businessIds', 'reason'],
    additionalProperties: false,
  },
};

export function recordBusinessScope(agent, run, { businessIds, reason, evidenceRequestKeys = [] }) {
  if (
    run.trigger !== scopeTrigger ||
    !Array.isArray(businessIds) ||
    typeof reason !== 'string' ||
    !reason.trim() ||
    reason.length > 1500
  )
    throw new AppError('业务范围判断缺少依据');
  assertScopeCurrent(agent.store, run);
  const ids = [...new Set(businessIds)].sort();
  if (ids.some(id => !run.guideSnapshot.businesses.some(b => b.id === id)))
    throw new AppError('所选业务未纳入本体');
  const hasFirstPage = run.sourceVersions.some(
    version => agent.repo.readIds(run.id, version.id, version.snapshotId, 'fragment').length
  );
  if (
    !run.sourceVersions.length ||
    (ids.length && agent.coverage(run).some(g => g.unread || g.scopeChanged)) ||
    (!ids.length && !hasFirstPage && reason.trim().length < 6)
  )
    throw new AppError('请先核对本次新增或变化的原文');
  if (
    !Array.isArray(evidenceRequestKeys) ||
    evidenceRequestKeys.length > 12 ||
    (!ids.length && evidenceRequestKeys.length)
  )
    throw new AppError('请核对新材料可以回答的具体问题');
  if (run.businessMatch) {
    if (
      canonical(ids) !== canonical(run.businessMatch.ids) ||
      canonical([...new Set(evidenceRequestKeys)].sort()) !==
        canonical((run.businessMatch.followUps || []).map(f => f.key).sort())
    )
      throw new AppError('本次材料已有不同的归属判断', 409);
    return run.businessMatch;
  }
  const available = evidenceRequestKeys.length
    ? businessContext(agent.store, run).pendingEvidence
    : [];
  const followUps = [...new Set(evidenceRequestKeys)].map(key => {
    const request = available.find(f => f.key === key);
    if (!request) throw new AppError('待补证问题已更新或超出本次范围');
    return request;
  });
  const match = { ids, reason: reason.trim(), ...(followUps.length ? { followUps } : {}) };
  const { store, repo } = agent;
  store.db.exec('SAVEPOINT business_match');
  try {
    if (ids.length)
      for (const item of run.materialSelection) {
        if (!store.materialRelations.linked(run.ontologyId, item.sourceId, item.snapshotId))
          store.materialRelations.set(run.ontologyId, item.sourceId, item.snapshotId, true);
      }
    repo.updateRun(run.id, { businessMatch: match });
    for (const f of followUps)
      repo.log(f.runId, 'evidence-followup', '新材料已进入定向核对', {
        runId: run.id,
        key: f.key,
        materialSelection: run.materialSelection,
      });
    store.db.exec('RELEASE business_match');
  } catch (error) {
    store.db.exec('ROLLBACK TO business_match');
    store.db.exec('RELEASE business_match');
    throw error;
  }
  return match;
}

// The persisted sequence and the queued frozen selections advance together.
// An initial subscription starts at the user's decision, including arrivals during a restart.
export async function scheduleBusinessUpdates(agent) {
  const { store, repo } = agent,
    manifest = store.data.state?.manifest;
  if (!store.data.remote || !manifest || store.sourceRemovalBusy) return;
  const definition = repo.definition();
  if (!definition.enabled) return;
  const watches = store.snapshot.records.filter(scopeEnabled);
  let catalog, collectionCoverage;
  for (const ontology of watches) {
    const key =
      'business-inputs-' +
      ontology.id +
      '-' +
      (ontology.epoch || 0) +
      '-' +
      ontology.continuousFrom;
    const saved = JSON.parse(repo.metadata(key) || 'null');
    if (
      (!saved?.deferred && saved?.cursor === manifest.cursor) ||
      !frozenGuide(store, ontology.id).businesses.length
    )
      continue;
    if (!catalog) {
      catalog = [];
      let offset = 0;
      do {
        const page = await agent.sources.client.request(
          '/v1/library?usage=active&records=all&lite=1&limit=100&offset=' + offset
        );
        catalog.push(...page.items);
        offset = page.nextOffset;
      } while (offset !== null);
      catalog.reverse(); // The catalog returns the newest saved records first.
    }
    const arrived = new Set(),
      changedSources = new Set();
    if (!saved) {
      let after = ontology.continuousFrom;
      while (after < manifest.cursor) {
        const page = await store.data.changes(after);
        for (const e of page.items)
          if (e.sequence <= manifest.cursor) {
            if (
              ['material.saved', 'material.decision', 'meeting.participants'].includes(e.kind) &&
              e.snapshotId
            )
              arrived.add(e.objectId + '/' + e.snapshotId);
            if (['source.configured', 'source.restored'].includes(e.kind))
              changedSources.add(e.objectId);
          }
        if (page.nextAfter <= after) break;
        after = page.nextAfter;
      }
    }
    if (!collectionCoverage && agent.orchestrator)
      collectionCoverage = await agent.orchestrator.collectionCoverage();
    const versions = {};
    let deferred = false;
    // A change during pagination can move a record across pages. Repeat on the next tick.
    if ((await store.data.changes(manifest.cursor)).currentSequence !== manifest.cursor) return;
    const current = store.snapshot.records.find(r => r.id === ontology.id);
    if (
      !scopeEnabled(current) ||
      current.epoch !== ontology.epoch ||
      current.continuousFrom !== ontology.continuousFrom
    )
      continue;
    const due = [];
    for (const m of catalog) {
      if (
        m.usage !== 'active' ||
        !m.blockCount ||
        !m.recordToken ||
        !store.data.isActive(m.id) ||
        store.materialRelations.edge(ontology.id, m.id, m.snapshotId)?.active === 0 ||
        (definition.scope.sourceIds.length &&
          !definition.scope.sourceIds.some(id => store.data.sameSource(id, m.id)))
      )
        continue;
      const id = m.id + '/' + m.snapshotId;
      const collection = collectionCoverage?.get(ontology.id);
      if (collection?.records.has(id)) {
        versions[id] = m.recordToken;
        continue;
      }
      if (collection?.inFlight.has(m.id)) {
        deferred = true;
        if (saved?.versions[id]) versions[id] = saved.versions[id];
        continue;
      }
      versions[id] = m.recordToken;
      if (
        saved ? saved.versions[id] === m.recordToken : !arrived.has(id) && !changedSources.has(m.id)
      )
        continue;
      due.push({
        sourceId: m.id,
        snapshotId: m.snapshotId,
        versionToken: m.recordToken,
      });
    }
    if (due.length > 1 && typeof agent.orchestrator?.followUp === 'function') {
      const syncRunId =
        'business-' + ontology.id + '-' + (ontology.epoch || 0) + '-' + manifest.cursor;
      try {
        await agent.orchestrator.followUp({
          syncRunId,
          ontologyId: ontology.id,
          title: '持续更新资料整理',
          items: due,
          concurrencyMode: 'auto',
          updateOverview: Boolean(store.publicationPolicy(ontology.id)?.overviewEnabled),
          automatic: true,
        });
      } catch (error) {
        const created = agent.repo.findBatchBySyncRun?.(syncRunId);
        if (created && created.collectionReady === false) {
          agent.repo.updateBatch(created.id, {
            collectionReady: true,
            syncRunId: null,
            pendingSync: false,
          });
          if (!created.prepRunId) await agent.orchestrator.advanceSafely?.(created.id);
          queueMicrotask(() => agent.pump?.());
        } else throw error;
      }
      store.db.exec('SAVEPOINT queue_business_updates');
      try {
        repo.metadata(key, JSON.stringify({ cursor: manifest.cursor, versions, deferred }));
        store.db.exec('RELEASE queue_business_updates');
      } catch (error) {
        store.db.exec('ROLLBACK TO queue_business_updates');
        store.db.exec('RELEASE queue_business_updates');
        throw error;
      }
      continue;
    }
    store.db.exec('SAVEPOINT queue_business_updates');
    try {
      for (const item of due) {
        const materialSelection = [item];
        const requestKey = 'business-' + sha(canonical([key, materialSelection]));
        repo.createRun(
          {
            ontologyId: ontology.id,
            sourceIds: [item.sourceId],
            materialSelection,
            taskType: 'extract',
            refresh: false,
          },
          {
            trigger: scopeTrigger,
            requestKey,
            definition,
            groupId: 'business-' + ontology.epoch + '-' + manifest.cursor,
          }
        );
      }
      repo.metadata(key, JSON.stringify({ cursor: manifest.cursor, versions, deferred }));
      store.db.exec('RELEASE queue_business_updates');
    } catch (error) {
      store.db.exec('ROLLBACK TO queue_business_updates');
      store.db.exec('RELEASE queue_business_updates');
      throw error;
    }
  }
}
