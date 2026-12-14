import { canonical, sha } from '../../shared/storage-utils.mjs';
import { topicKey } from './overview-topics.mjs';

export function overviewGaps(items, groups, seen, required) {
  const assigned = new Set(groups.flatMap(g => g.claimIds));
  const unread = [],
    unassigned = [];
  items.forEach(({ id }, i) => {
    if (!assigned.has(id)) unassigned.push(i + 1);
    if ((!required || required.has(id)) && !seen.has(id)) unread.push(i + 1);
  });
  const pending = unread.length ? unread : unassigned;
  return {
    pending,
    info: {
      requiredUnread: unread.length,
      unassigned: unassigned.length,
      readyForBody: !pending.length,
      nextNumbers: pending.slice(0, 12),
      next: pending.length
        ? 'read_overview_knowledge(view=pending,offset=0)，读后按事项保存。清单实时缩短，每次从 0 开始。'
        : '用 read_overview_knowledge(view=sections) 核对标题和各项可引用序号，再提交正文。',
    },
  };
}

export function sectionIndex(items, groups) {
  const numbers = new Map(items.map((c, i) => [c.id, i + 1]));
  const sections = new Map();
  for (const group of groups) {
    if (!sections.has(group.section)) sections.set(group.section, new Set());
    const set = sections.get(group.section);
    for (const id of group.claimIds) if (numbers.has(id)) set.add(numbers.get(id));
  }
  return [...sections].map(([section, set]) => ({
    section,
    count: set.size,
    examples: [...set].slice(0, 6),
  }));
}

// Transfer individual independent checks only. Never inherit a verdict or a proposal.
export function carryOverview(repo, run, corpus, current) {
  if (
    run.trigger !== 'publication' ||
    run.previewOnly ||
    !run.overviewSince ||
    run.reviewReady ||
    run.repairRound ||
    run.changes?.length ||
    run.overviewCarry?.inventory === corpus.version
  )
    return current;
  const marker = { inventory: corpus.version, read: 0, assigned: 0, checked: 0 };
  const row = repo.db
    .prepare(
      `SELECT id FROM agent_runs WHERE ontology=? AND (status='partial' OR
        (status='interrupted' AND json_extract(payload,'$.reviewReady')=1
          AND json_extract(payload,'$.qualityReview.verdict')='running'))
    AND created_at<? AND json_extract(payload,'$.taskType')='overview'
    AND json_extract(payload,'$.trigger')='publication'
    AND json_extract(payload,'$.overviewSince')=? ORDER BY created_at DESC LIMIT 1`
    )
    .get(run.ontologyId, run.createdAt, run.overviewSince);
  const old = row && repo.getRun(row.id);
  const base = r => r.baseRecords?.find(b => b.id === r.ontologyId);
  if (
    !old ||
    old.legacy ||
    old.archivedAt ||
    old.revokedMaterial ||
    old.previewOnly ||
    old.epoch !== run.epoch ||
    !(
      old.qualityReview?.verdict === 'changes_requested' ||
      (old.status === 'interrupted' && old.reviewReady && old.qualityReview?.verdict === 'running')
    ) ||
    !old.overviewInventoryVersion ||
    !old.overviewTopicWork?.length ||
    !old.publishedGeneration ||
    old.publishedGeneration > run.publishedGeneration ||
    !base(old) ||
    !base(run) ||
    canonical([
      old.contract,
      old.guideSnapshot,
      old.sourceIds,
      base(old).overview,
      base(old).overviewMeta,
    ]) !==
      canonical([
        run.contract,
        run.guideSnapshot,
        run.sourceIds,
        base(run).overview,
        base(run).overviewMeta,
      ])
  ) {
    repo.updateRun(run.id, { overviewCarry: marker });
    return current;
  }
  const touched = new Set(
    repo.db
      .prepare('SELECT DISTINCT record_id FROM audit WHERE generation>?')
      .all(old.publishedGeneration)
      .map(r => r.record_id)
  );
  const read = new Set(repo.readIds(old.id, 'overview', old.overviewInventoryVersion, 'claim'));
  const seen = new Set(repo.readIds(run.id, 'overview', corpus.version, 'claim'));
  const proofs = new Map();
  for (const { payload } of repo.db
    .prepare(
      "SELECT payload FROM agent_run_events WHERE run_id=? AND type='overview-topic-check' ORDER BY id"
    )
    .all(old.id)) {
    for (const proof of JSON.parse(payload).records || []) proofs.set(proof.id, proof);
  }
  function index(groups) {
    const map = new Map();
    for (const g of groups)
      for (const id of g.claimIds) {
        if (!map.has(id)) map.set(id, []);
        map.get(id).push(topicKey(g));
      }
    return map;
  }
  const before = index(old.overviewTopicWork),
    now = index(current);
  const merged = new Map(current.map(g => [topicKey(g), { ...g, claimIds: [...g.claimIds] }]));
  const oldGroups = new Map(old.overviewTopicWork.map(g => [topicKey(g), g]));
  const ids = [],
    checks = [];
  for (const claim of corpus.items) {
    const id = claim.id,
      proof = proofs.get(id),
      topics = before.get(id)?.sort();
    if (
      !proof ||
      proof.issue ||
      !topics?.length ||
      !read.has(id) ||
      [id, claim.objectId, claim.fromId, claim.toId].some(dep => dep && touched.has(dep)) ||
      proof.signature !== sha(canonical([id, claim.version, topics]))
    )
      continue;
    if (now.has(id) && canonical(now.get(id).sort()) !== canonical(topics)) continue;
    // Never undo removals or introduce whole new sections halfway through a draft.
    if (!now.has(id)) {
      if (run.overviewTopicWork && (seen.has(id) || topics.some(t => !merged.has(t)))) continue;
      for (const key of topics) {
        if (!merged.has(key)) merged.set(key, { ...oldGroups.get(key), claimIds: [] });
        merged.get(key).claimIds.push(id);
      }
      marker.assigned++;
    }
    if (!seen.has(id)) ids.push(id);
    checks.push({ id, signature: proof.signature });
  }
  Object.assign(marker, { source: old.id, read: ids.length, checked: checks.length });
  const groups = [...merged.values()];
  repo.db.exec('SAVEPOINT overview_resume');
  try {
    if (ids.length) repo.read(run.id, 'overview', corpus.version, 'claim', ids);
    // Separate event type preserves provenance and prevents transitive handoffs.
    if (checks.length)
      repo.log(
        run.id,
        'overview-inherited',
        '沿用上一轮逐条核验且未变更的事项归属 ' + checks.length + ' 条，正文仍需独立审查',
        { source: old.id, inventory: corpus.version, records: checks }
      );
    repo.updateRun(run.id, {
      overviewCarry: marker,
      ...(marker.assigned ? { overviewTopicWork: groups } : {}),
    });
    repo.db.exec('RELEASE overview_resume');
  } catch (error) {
    repo.db.exec('ROLLBACK TO overview_resume; RELEASE overview_resume');
    throw error;
  }
  return groups;
}
