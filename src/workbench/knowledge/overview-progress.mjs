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

// The V7 instructions in 59dd2d0 added one paragraph on paging, tool order
// and resumption. Ignore only that exact paragraph when comparing assignment
// criteria. All other wording, including evidence and scope requirements, matters.
const pagingInstructions = 'aa21df027832a6e039bdccf636d4a0b6e7f74959e9f45cf022ad88d3c4ff41d1';
function assignmentContract(contract) {
  if (contract?.version !== 7 || typeof contract.writingRequirements !== 'string') return contract;
  const paragraphs = contract.writingRequirements.split('\n\n');
  return {
    ...contract,
    writingRequirements: paragraphs.filter(text => sha(text) !== pagingInstructions).join('\n\n'),
  };
}

function compatibleSource(old, run) {
  const base = r => r.baseRecords?.find(b => b.id === r.ontologyId);
  const context = r =>
    canonical([
      assignmentContract(r.contract),
      r.guideSnapshot,
      r.sourceIds,
      base(r).overview,
      base(r).overviewMeta,
    ]);
  return (
    old &&
    !old.legacy &&
    !old.archivedAt &&
    !old.revokedMaterial &&
    !old.previewOnly &&
    old.ontologyId === run.ontologyId &&
    old.epoch === run.epoch &&
    old.trigger === 'publication' &&
    old.overviewSince === run.overviewSince &&
    (old.qualityReview?.verdict === 'changes_requested' ||
      (old.status === 'interrupted' &&
        old.reviewReady &&
        old.qualityReview?.verdict === 'running')) &&
    old.overviewInventoryVersion &&
    old.overviewTopicWork?.length &&
    old.publishedGeneration &&
    old.publishedGeneration <= run.publishedGeneration &&
    base(old) &&
    base(run) &&
    context(old) === context(run)
  );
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

// Inherited events only point to evidence. Reopen the original check, not a chain of approvals.
function checkedSource(repo, old) {
  const touched = new Set(
    repo.db
      .prepare('SELECT DISTINCT record_id FROM audit WHERE generation>?')
      .all(old.publishedGeneration)
      .map(r => r.record_id)
  );
  const read = new Set(repo.readIds(old.id, 'overview', old.overviewInventoryVersion, 'claim'));
  const proofs = new Map();
  for (const { payload } of repo.db
    .prepare(
      "SELECT payload FROM agent_run_events WHERE run_id=? AND type='overview-topic-check' ORDER BY id"
    )
    .iterate(old.id)) {
    for (const proof of JSON.parse(payload).records || []) proofs.set(proof.id, proof);
  }
  return { touched, read, proofs, groups: index(old.overviewTopicWork) };
}

function priorLinks(repo, old) {
  const marker = old.overviewCarry;
  if (!marker?.checked || marker.inventory !== old.overviewInventoryVersion) return new Map();
  const row = repo.db
    .prepare(
      "SELECT payload FROM agent_run_events WHERE run_id=? AND type='overview-inherited' ORDER BY id DESC LIMIT 1"
    )
    .get(old.id);
  const saved = row && JSON.parse(row.payload);
  if (!saved || saved.inventory !== marker.inventory || saved.source !== marker.source)
    return new Map();
  return new Map(saved.records.map(r => [r.id, { ...r, origin: r.origin || saved.source }]));
}

// When compatibility is re-evaluated after writing has begun, a not-yet-filled
// topic can be distinguished from a deletion only with an additive edit history.
function additiveDraft(repo, run) {
  let saved = false;
  for (const { payload } of repo.db
    .prepare(
      "SELECT payload FROM agent_run_events WHERE run_id=? AND type='tool' AND json_extract(payload,'$.tool')='save_overview_topics'"
    )
    .iterate(run.id)) {
    const edits = JSON.parse(payload).input?.groups;
    if (
      !Array.isArray(edits) ||
      !edits.length ||
      edits.some(
        g =>
          !g?.section ||
          !g.topic ||
          g.remove ||
          g.replace ||
          g.removeNumbers?.length ||
          !g.numbers?.length
      )
    )
      return false;
    saved = true;
  }
  return saved;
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
    (run.overviewCarry?.inventory === corpus.version &&
      (run.overviewCarry.source || run.overviewCarry.evaluated))
  )
    return current;
  const marker = { inventory: corpus.version, evaluated: true, read: 0, assigned: 0, checked: 0 };
  // A repaired draft can be interrupted before the next reviewer starts. Its
  // last verdict is then changes_requested, but the item receipts are newer
  // than the preceding draft's and still require the same per-item checks.
  const row = repo.db
    .prepare(
      `SELECT id FROM agent_runs WHERE ontology=? AND (status='partial' OR
        (status='interrupted' AND json_extract(payload,'$.reviewReady')=1
          AND json_extract(payload,'$.qualityReview.verdict') IN ('running','changes_requested')))
    AND created_at<? AND json_extract(payload,'$.taskType')='overview'
    AND json_extract(payload,'$.trigger')='publication'
    AND json_extract(payload,'$.overviewSince')=? ORDER BY created_at DESC LIMIT 1`
    )
    .get(run.ontologyId, run.createdAt, run.overviewSince);
  const old = row && repo.getRun(row.id);
  if (!compatibleSource(old, run)) {
    repo.updateRun(run.id, { overviewCarry: marker });
    return current;
  }
  const previous = checkedSource(repo, old);
  const links = priorLinks(repo, old);
  const originals = new Map();
  function original(id) {
    if (!originals.has(id)) {
      const row = repo.db
        .prepare(
          "SELECT id FROM agent_runs WHERE id=? AND status IN ('partial','interrupted') AND created_at<?"
        )
        .get(id, old.createdAt);
      const source = row && repo.getRun(row.id);
      originals.set(id, compatibleSource(source, old) ? checkedSource(repo, source) : null);
    }
    return originals.get(id);
  }
  const seen = new Set(repo.readIds(run.id, 'overview', corpus.version, 'claim'));
  const now = index(current);
  const merged = new Map(current.map(g => [topicKey(g), { ...g, claimIds: [...g.claimIds] }]));
  const oldGroups = new Map(old.overviewTopicWork.map(g => [topicKey(g), g]));
  const sections = new Set(current.map(g => g.section));
  const mayFill =
    run.overviewTopicWork &&
    run.overviewCarry?.inventory === corpus.version &&
    !run.overviewCarry.source &&
    additiveDraft(repo, run);
  const ids = [],
    checks = [],
    corrections = [];
  for (const claim of corpus.items) {
    const id = claim.id;
    const topics = previous.groups.get(id)?.sort();
    if (!topics?.length || !previous.read.has(id)) continue;
    const signature = sha(canonical([id, claim.version, topics]));
    // A fresh objection always wins, even if an older reviewer accepted the assignment.
    const link = previous.proofs.has(id) ? null : links.get(id);
    if (link && (link.issue || link.signature !== signature)) continue;
    const source = link ? original(link.origin) : previous;
    const proof = source?.proofs.get(id);
    if (
      !proof ||
      proof.signature !== signature ||
      !source.read.has(id) ||
      (link && canonical(source.groups.get(id)?.sort() || []) !== canonical(topics)) ||
      [id, claim.objectId, claim.fromId, claim.toId].some(dep => dep && source.touched.has(dep))
    )
      continue;
    if (proof.issue) {
      if (!link) corrections.push([id, proof.issue]);
      continue;
    }
    if (now.has(id) && canonical(now.get(id).sort()) !== canonical(topics)) continue;
    // Never undo removals or introduce whole new sections halfway through a draft.
    if (!now.has(id)) {
      if (
        run.overviewTopicWork &&
        (seen.has(id) ||
          topics.some(t => !merged.has(t) && !(mayFill && sections.has(oldGroups.get(t).section))))
      )
        continue;
      for (const key of topics) {
        if (!merged.has(key)) merged.set(key, { ...oldGroups.get(key), claimIds: [] });
        merged.get(key).claimIds.push(id);
      }
      marker.assigned++;
    }
    if (!seen.has(id)) ids.push(id);
    checks.push({ id, signature, ...(link && { origin: link.origin }) });
  }
  Object.assign(marker, {
    source: old.id,
    read: ids.length,
    checked: checks.length,
    corrections: corrections.length,
  });
  const groups = [...merged.values()];
  repo.db.exec('SAVEPOINT overview_resume');
  try {
    if (ids.length) repo.read(run.id, 'overview', corpus.version, 'claim', ids);
    if (corrections.length)
      repo.log(run.id, 'overview-corrections', '上轮归属意见随待核对条目逐页提供', {
        inventory: corpus.version,
        corrections,
      });
    // Only reviewer events can serve as original proof.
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
  run.overviewCarry = marker;
  return groups;
}
