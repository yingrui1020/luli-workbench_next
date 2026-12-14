import { AppError, canonical, sha } from '../../shared/storage-utils.mjs';
import { boundedPage } from './knowledge-model.mjs';
import { topicKey } from './overview-topics.mjs';

// Each receipt binds the reviewer’s decision to the knowledge version and every assigned matter.
// Edits to the prose alone do not invalidate a semantic check of an unchanged assignment.
export function topicReviewQueue({ db, repo, run, items, objects, prior = [], changed = null }) {
  const assignments = new Map(),
    priorAssignments = new Map();
  function index(groups, map) {
    for (const group of groups)
      for (const id of group.claimIds) {
        if (!map.has(id)) map.set(id, []);
        map.get(id).push(topicKey(group));
      }
    for (const topics of map.values()) topics.sort();
  }
  index(run.overviewTopicWork || [], assignments);
  index(prior, priorAssignments);
  const saved = new Map(),
    receipts = new Set();
  if (run.overviewCarry?.checked && run.overviewCarry.inventory === run.overviewInventoryVersion) {
    const inherited = db
      .prepare(
        "SELECT payload FROM agent_run_events WHERE run_id=? AND type='overview-inherited' ORDER BY id DESC LIMIT 1"
      )
      .get(run.id);
    const proof = inherited && JSON.parse(inherited.payload);
    if (
      proof &&
      proof.inventory === run.overviewInventoryVersion &&
      proof.source === run.overviewCarry.source
    )
      for (const r of proof.records) saved.set(r.signature, '');
  }
  for (const row of db
    .prepare(
      "SELECT payload FROM agent_run_events WHERE run_id=? AND type='overview-topic-check' ORDER BY id"
    )
    .all(run.id)) {
    const proof = JSON.parse(row.payload);
    receipts.add(proof.batchId);
    for (const record of proof.records) saved.set(record.signature, record.issue || '');
  }
  const rows = items
    .map((claim, i) => {
      const topics = assignments.get(claim.id) || [];
      const trusted =
        changed &&
        !changed.has(claim.id) &&
        canonical(priorAssignments.get(claim.id)) === canonical(topics);
      const signature = sha(canonical([claim.id, claim.version, topics]));
      return { claim, n: i + 1, topics, signature, trusted };
    })
    .sort((a, b) => (a.topics[0] || '').localeCompare(b.topics[0] || '', 'zh-CN') || a.n - b.n);
  let offered = null;
  const pending = row => !row.trusted && !saved.has(row.signature);
  function status() {
    const issues = rows
      .filter(r => saved.get(r.signature))
      .map(r => ({ n: r.n, issue: saved.get(r.signature) }));
    const remaining = rows.filter(pending).length;
    return { total: rows.length, verified: rows.length - remaining, remaining, issues };
  }
  function next(confirmation, threadId) {
    if (confirmation && !receipts.has(confirmation.batchId)) {
      if (!offered || offered.id !== confirmation.batchId)
        throw new AppError('请先领取这批实际知识，再提交对应的核验结果');
      const note = confirmation.note?.trim(),
        issues = confirmation.issues;
      if (
        confirmation.checkedEach !== true ||
        !note ||
        note.length > 1200 ||
        !Array.isArray(issues)
      )
        throw new AppError('请逐项核对，并说明本批已核对的具体事项、范围或差异');
      const exceptions = new Map();
      for (const item of issues) {
        if (
          !offered.rows.some(r => r.n === item.n) ||
          !item.reason?.trim() ||
          item.reason.length > 800
        )
          throw new AppError('请用本批序号登记实际发现的错归或缺失');
        exceptions.set(item.n, item.reason.trim());
      }
      const records = offered.rows.map(r => ({
        id: r.claim.id,
        signature: r.signature,
        issue: exceptions.get(r.n),
      }));
      repo.log(run.id, 'overview-topic-check', note, { batchId: offered.id, threadId, records });
      for (const item of records) saved.set(item.signature, item.issue || '');
      receipts.add(offered.id);
      offered = null;
    }
    const progress = status();
    const remaining = rows.filter(pending);
    const cards = remaining.slice(0, 32).map(({ n, claim: c, topics }) => ({
      n,
      name: c.name,
      text: c.text,
      scope: c.scope?.label || c.scope,
      object: objects.get(c.objectId),
      from: objects.get(c.fromId),
      to: objects.get(c.toId),
      time: c.timeText || c.applicability?.label,
      validFrom: c.validFrom,
      validTo: c.validTo,
      limitations: c.limitations?.length ? c.limitations : undefined,
      topics,
    }));
    const batch = boundedPage(cards, { maxItems: 32, maxBytes: 18000 });
    const selected = remaining.slice(0, batch.items.length);
    offered = selected.length
      ? { id: sha(canonical(selected.map(r => r.signature))).slice(0, 24), rows: selected }
      : null;
    return {
      total: progress.total,
      verified: progress.verified,
      remaining: progress.remaining,
      issues: progress.issues.length,
      batchId: offered?.id || null,
      items: batch.items,
      ...(!offered && progress.issues.length
        ? {
            findings: progress.issues.slice(0, 8),
            ...(progress.issues.length > 8 && {
              notice:
                '这里只列前 8 条。全部意见均已保存，请概述问题并交回修订。撰写员可用 read_overview_knowledge(view=corrections) 分页核对。',
            }),
          }
        : {}),
    };
  }
  return { next, status };
}
