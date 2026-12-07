import { canonical, sha } from '../../shared/storage-utils.mjs';
import { topicAuditHash, topicKey } from './overview-topics.mjs';
import { topicSections } from './overview-catalog.mjs';

export const overviewRunId = ontology => ontology?.overviewMeta?.reviewRunId || ontology?.runId;

export function recordTopicIndex(db, ontology, index) {
  db.prepare(
    'INSERT OR IGNORE INTO overview_topic_indexes(ontology,epoch,id,payload) VALUES(?,?,?,?)'
  ).run(ontology.id, ontology.epoch || 0, ontology.overviewMeta.topicIndex, JSON.stringify(index));
}

// Older accepted editions predate the published index. Never infer membership from a pending run.
function earlierIndex(db, ontology, claims) {
  const runId = overviewRunId(ontology);
  if (!runId || ontology.overviewMeta?.humanModified) return null;
  const row = db
    .prepare(
      `SELECT json_extract(payload,'$.overviewTopicWork') groups,
    json_extract(payload,'$.overviewInventoryVersion') inventory,json_extract(payload,'$.qualityReview.overviewAudit.hash') audit
    FROM agent_runs WHERE id=? AND ontology=? AND coalesce(json_extract(payload,'$.epoch'),0)=?
    AND json_extract(payload,'$.contract.version')>=7 AND json_extract(payload,'$.qualityReview.verdict')='passed'`
    )
    .get(runId, ontology.id, ontology.epoch || 0);
  if (!row?.groups) return null;
  const accepted = db
    .prepare(
      `SELECT 1 FROM proposals p,json_each(p.payload,'$.records') r
    WHERE p.ontology=? AND p.state='accepted' AND json_extract(p.payload,'$.runId')=?
    AND json_extract(r.value,'$.id')=? AND json_extract(r.value,'$.overview')=? LIMIT 1`
    )
    .get(ontology.id, runId, ontology.id, ontology.overview);
  const groups = JSON.parse(row.groups);
  if (!accepted || !Array.isArray(groups) || row.audit !== topicAuditHash(row.inventory, groups))
    return null;
  const membership = new Map();
  for (const g of groups)
    for (const id of g.claimIds) {
      if (!membership.has(id)) membership.set(id, []);
      membership.get(id).push(topicKey(g));
    }
  const versions = claims
    .filter(c => membership.has(c.id))
    .map(c => [c.id, c.version])
    .sort(([a], [b]) => a.localeCompare(b));
  if (sha(canonical(versions)) === row.inventory) return { id: row.audit, groups, versions };
  const signed = new Map();
  for (const event of db
    .prepare(
      "SELECT payload FROM agent_run_events WHERE run_id=? AND type='overview-topic-check' ORDER BY id"
    )
    .all(runId)) {
    for (const check of JSON.parse(event.payload).records)
      signed.set(check.signature, !check.issue);
  }
  const verified = versions.filter(([id, v]) =>
    signed.get(sha(canonical([id, v, membership.get(id).sort()])))
  );
  return { id: row.audit, groups, versions: verified };
}

export function publishedTopicCatalog(db, ontology, claims) {
  const current = new Map(
    claims.filter(c => c.usable && c.answerPolicy === 'usable').map(c => [c.id, c.version])
  );
  const id = ontology?.overviewMeta?.topicIndex;
  let index;
  if (id) {
    const row = db
      .prepare('SELECT payload FROM overview_topic_indexes WHERE ontology=? AND epoch=? AND id=?')
      .get(ontology.id, ontology.epoch || 0, id);
    if (row) index = { id, ...JSON.parse(row.payload) };
  } else if (ontology?.overview) index = earlierIndex(db, ontology, claims);
  const versions = new Map(index?.versions),
    covered = new Set();
  const groups = [];
  for (const g of index?.groups || []) {
    const claimIds = g.claimIds.filter(
      id => current.has(id) && current.get(id) === versions.get(id)
    );
    if (claimIds.length) {
      groups.push({ section: g.section, topic: g.topic, claimIds });
      for (const id of claimIds) covered.add(id);
    }
  }
  const sectionOrder = new Map(
    [...(ontology?.overview || '').matchAll(/^## (.+)$/gm)].map((m, i) => [m[1], i])
  );
  groups.sort(
    (a, b) =>
      sectionOrder.get(a.section) - sectionOrder.get(b.section) ||
      a.topic.localeCompare(b.topic, 'zh-CN')
  );
  const sections = topicSections(groups);
  return {
    groups,
    sections,
    info: {
      available: !!index,
      version: index?.id || null,
      sectionCount: sections.length,
      topicCount: groups.length,
      indexedClaims: covered.size,
      unindexedClaims: current.size - covered.size,
    },
  };
}
