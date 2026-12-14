import {
  directoryOwnsOrganization,
  directoryClaimKind,
  directoryPolicyVersion,
} from '../../people/organization-scope.mjs';
import { overviewRunId } from '../knowledge/published-topic-catalog.mjs';
import { recordRefs } from '../knowledge/knowledge-model.mjs';
import { AppError, canonical, sha } from '../../shared/storage-utils.mjs';

export const repairLimit = 2;
export const proposalHash = p => sha(canonical({ records: p.records, baseHashes: p.baseHashes }));
const active = status => ['queued', 'reading', 'running'].includes(status);
export const findingKey = f =>
  sha(canonical([f.description, [...(f.proposalIds || [])].sort()])).slice(0, 28);

export function reviewedOverviewBaseline(db, ontology, contractVersion) {
  const runId = overviewRunId(ontology);
  if (
    !ontology?.overview ||
    !runId ||
    (ontology.overviewMeta?.humanModified && !ontology.overviewMeta?.topicIndex)
  )
    return '';
  const prior = db
    .prepare(
      `SELECT json_extract(payload,'$.contract.version') version FROM agent_runs
    WHERE id=? AND json_extract(payload,'$.taskType')='overview' AND json_extract(payload,'$.qualityReview.verdict')='passed'`
    )
    .get(runId);
  return prior?.version === contractVersion ? ontology.overview : '';
}

export function humanQuestions(review) {
  return (review?.findings || [])
    .filter(f => f.severity === 'needs_human')
    .map(f => ({ ...f, key: findingKey(f) }));
}

export function sourceCoverage(run, items) {
  if (run.taskType !== 'extract' || !run.sourceVersions?.length) return [];
  if (!Array.isArray(items)) throw new AppError('请逐份提交覆盖说明，列出已提炼内容和原文缺口');
  const ids = new Set(run.sourceVersions.map(source => source.id));
  if (
    items.length !== ids.size ||
    new Set(items.map(item => item?.sourceId)).size !== ids.size ||
    items.some(
      item =>
        !ids.has(item?.sourceId) ||
        typeof item.summary !== 'string' ||
        !item.summary.trim() ||
        item.summary.length > 3000
    )
  )
    throw new AppError('每个所选来源需要一条覆盖说明，重复的群聊窗口按来源汇总');
  return items.map(({ sourceId, summary }) => ({ sourceId, summary: summary.trim() }));
}

export function trackRepairIssues(run, review) {
  const previous = [run.qualityReview, ...(run.reviewHistory || []).slice().reverse()].filter(
    q => q?.findings && q.routingVersion
  );
  const prior = previous.flatMap((q, index) =>
    q.findings
      .filter(f => f.severity === 'blocking')
      .map(f => ({ f, index, decisions: q.decisionCount || 0 }))
  );
  const targets = f =>
    canonical([...(f.recordIds?.length ? f.recordIds : f.proposalIds || [])].sort());
  const overlap = (f, g) =>
    !f.proposalIds?.length ||
    !g.proposalIds?.length ||
    f.recordIds?.some(k => g.recordIds?.includes(k)) ||
    f.proposalIds.some(k => g.proposalIds.includes(k));
  const decisionCount = (run.reviewDecisions || []).length;
  for (const f of review.findings || []) {
    if (f.severity !== 'blocking') continue;
    const matches = prior.filter(({ f: g, index }) => index === 0 && targets(f) === targets(g));
    const linked = prior.find(
      ({ f: g }) => f.repeatOf && (g.issueKey || findingKey(g)) === f.repeatOf && overlap(f, g)
    );
    const old =
      linked ||
      prior.find(({ f: g }) => findingKey(g) === findingKey(f)) ||
      (matches.length === 1 ? matches[0] : null);
    f.issueMatch = old
      ? linked
        ? 'reviewer_link'
        : findingKey(old.f) === findingKey(f)
          ? 'same_finding'
          : 'same_target'
      : 'new_target';
    f.issueKey = old?.f.issueKey || (old ? findingKey(old.f) : findingKey(f));
    f.attemptedFixes = old && old.decisions === decisionCount ? (old.f.attemptedFixes || 0) + 1 : 0;
  }
  review.decisionCount = decisionCount;
  review.repairRound = run.repairRound || 0;
  review.coverageHash = sha(canonical(run.sourceCoverage || []));
  return review;
}

export function reviewOutcome(run, review) {
  const current = run.repairRound || 0;
  const repairable =
    (review.findings || []).some(f => f.severity === 'blocking') ||
    (review.verdict === 'changes_requested' && !review.findings?.length);
  const previous = [run.qualityReview, ...(run.reviewHistory || []).slice().reverse()].find(
    q => q?.routingVersion && q.fingerprint && q.threadId !== review.threadId
  );
  const unchangedCandidates = previous ? review.fingerprint === previous.fingerprint : null;
  const blockers = (review.findings || []).filter(f => f.severity === 'blocking');
  const repeated =
    previous &&
    !run.publishedGeneration &&
    previous.coverageHash &&
    previous.coverageHash === review.coverageHash &&
    previous.decisionCount === review.decisionCount
      ? blockers.filter(
          f =>
            ['reviewer_link', 'same_finding'].includes(f.issueMatch) &&
            f.attemptedFixes > 0 &&
            f.proposalIds?.length &&
            f.proposalIds.every(
              id =>
                previous.proposalHashes?.[id] &&
                previous.proposalHashes[id] === review.proposalHashes?.[id]
            )
        )
      : [];
  for (const f of repeated) f.unchangedBlocker = true;
  const stalled = blockers.length > 0 && repeated.length === blockers.length;
  const systemBlocked = Boolean(run.repairErrors?.length);
  const circuitBroken = Boolean(
    repairable && current >= 1 && (systemBlocked || stalled || unchangedCandidates === true)
  );
  const numbered = (review.findings || []).filter(
    f => f.severity === 'blocking' && Number.isInteger(f.attemptedFixes)
  );
  if (
    repairable &&
    !circuitBroken &&
    current < repairLimit &&
    (!numbered.length || numbered.some(f => f.attemptedFixes < repairLimit))
  ) {
    return {
      status: 'queued',
      phase: '待 AI 返工',
      queuedAt: new Date().toISOString(),
      attempt: run.attempt + 1,
      repairRound: current + 1,
    };
  }
  if (repairable) {
    const blocked = (review.findings || []).filter(f => f.severity === 'blocking');
    return {
      status: 'partial',
      phase: systemBlocked
        ? '保存受限，等待系统处理'
        : circuitBroken
          ? '返工未产生改动，已停止空转'
          : '三轮审查完成，等待定向处理',
      reviewCheckpoint: {
        at: review.completedAt || new Date().toISOString(),
        completedRepairs: current,
        openIssues: blocked.length,
        repeatIssues: blocked.filter(f => ['reviewer_link', 'same_finding'].includes(f.issueMatch))
          .length,
        sameTarget: blocked.filter(f => f.issueMatch === 'same_target').length,
        newTargets: blocked.filter(f => f.issueMatch === 'new_target').length,
        unchangedBlockers: repeated.length,
        unchangedCandidates,
        unchangedCoverage: previous?.coverageHash
          ? review.coverageHash === previous.coverageHash
          : null,
        systemBlocked,
        circuitBroken,
        lastSaveError: run.repairErrors?.at(-1)?.message || null,
      },
    };
  }
  if (
    (review.findings || []).some(f => f.severity === 'needs_evidence') &&
    !humanQuestions(review).length
  )
    return { status: 'partial', phase: '等待补充原始依据' };
  if (review.verdict === 'needs_human') return { status: 'partial', phase: '等待业务裁决' };
  if (review.verdict === 'passed')
    return { status: run.gaps?.length ? 'partial' : 'completed', phase: '审查通过，待发布' };
  if (review.verdict === 'not_applicable')
    return { status: run.gaps?.length ? 'partial' : 'completed', phase: '核对完成，无候选' };
  return { status: 'partial', phase: '独立审查未完成，可继续执行' };
}

export function repairInstructions(run) {
  if (!run.repairRound && !run.reviewDecisions?.length) return '';
  const review = run.qualityReview?.findings ? run.qualityReview : run.reviewHistory?.at(-1);
  if (run.publishedGeneration)
    return (
      '\n本次修订已发布知识的综述。用 read_candidates 找原综述，用 read_published_brief 按编号核对相关知识的正文、时间和适用范围。事实已经过原文核验，本次复查的是综述与这些知识是否一致。只修正受影响的段落和引用，用 revise_candidate 保存，再 finish。上轮意见：' +
      JSON.stringify(review?.findings || [])
    );
  const retained = review?.findings?.filter(f => f.unchangedBlocker) || [];
  const focus =
    retained.length && !run.reviewDecisions?.length && !run.reviewCheckpoint
      ? review.findings.filter(f => !f.unchangedBlocker)
      : review?.findings;
  return (
    (focus !== review?.findings
      ? '另有 ' +
        retained.length +
        ' 条审查问题没有新证据或改动，保留待核实。先处理下列可推进的问题，不重复改写未变内容。'
      : '') +
    '\n返工沿用本任务、原资料版本和候选。优先修复能由原文核实的具体意见，保留业务分歧。同一问题已尝试两轮且没有新证据时，说明所缺证据或检验失败的具体原因，继续处理其他未解决的问题。用 read_candidates 按 proposalId 核对当前建议，按组用 revise_candidate 局部修改或有依据地撤回。expectedHash 填 "read"，不抄写版本号。引用未改就省略 evidence，新增引用先读原文，唯一匹配时 snapshotId 填 "read"。版本变化后重新读取核对，禁止重复发送失败请求。先核实具体分歧，原文无法支持的宽口径可以收窄为已证实观察，缺少外部材料在 gaps 说明。只把必须选择业务口径的问题留给用户。同一来源的多个群聊窗口按来源汇总 sourceCoverage。新增知识使用 submit_changes。' +
    '\n上次独立审查：' +
    JSON.stringify({ summary: review?.summary, findings: focus }) +
    '\n用户已经裁决的问题：' +
    JSON.stringify(run.reviewDecisions || [])
  );
}

// These fields describe how a reviewed version was recorded; the business fields must still agree.
export function mergeReviewedRecord(first, next) {
  if (!first) return next;
  const metadata = new Set([
    'evidence',
    'runId',
    'version',
    'updatedAt',
    'createdAt',
    'provenance',
  ]);
  const entity =
    first.kind === next.kind &&
    !['claim', 'type', 'ontology', 'project', 'person'].includes(first.kind);
  if (entity) {
    metadata.add('aliases');
    metadata.add('fields');
    metadata.add('name');
  }
  const core = r => Object.fromEntries(Object.entries(r).filter(([k]) => !metadata.has(k)));
  if (canonical(core(first)) !== canonical(core(next))) return null;
  const merged = { ...first },
    union = values => [...new Map(values.map(v => [canonical(v), v])).values()];
  if (entity) {
    if (
      first.name !== next.name &&
      !(first.aliases || []).includes(next.name) &&
      !(next.aliases || []).includes(first.name)
    )
      return null;
    const fields = { ...(first.fields || {}) };
    for (const [key, v] of Object.entries(next.fields || {})) {
      if (Object.hasOwn(fields, key) && canonical(fields[key]) !== canonical(v)) return null;
      fields[key] = v;
    }
    merged.fields = fields;
    merged.aliases = union([...(first.aliases || []), ...(next.aliases || []), next.name]).filter(
      n => n !== first.name
    );
  }
  merged.evidence = union([...(first.evidence || []), ...(next.evidence || [])]);
  return merged;
}

// Compare the record, the candidate records it actually depends on and frozen external reference versions.
export function recordReviewProofs(p) {
  const local = new Map(p.records.map(r => [r.id, r])),
    own = new Map(p.records.map(r => [r.id, sha(canonical(r))]));
  const links = new Map(p.records.map(r => [r.id, dependencies(r, p).filter(id => local.has(id))]));
  const external = Object.fromEntries(
    Object.entries(p.baseHashes || {}).filter(([id]) => !local.has(id))
  );
  return Object.fromEntries(
    p.records.map(r => {
      const stack = [r.id],
        visited = new Set();
      while (stack.length) {
        const id = stack.pop();
        if (visited.has(id)) continue;
        visited.add(id);
        stack.push(...links.get(id));
      }
      return [
        r.id,
        sha(
          canonical([
            external,
            [...visited].sort().map(id => [id, own.get(id), p.baseHashes?.[id] ?? null]),
          ])
        ),
      ];
    })
  );
}

export function approvedRecords(p, q) {
  if (!q || !['passed', 'changes_requested', 'needs_human'].includes(q.verdict)) return [];
  if (q.proposalHashes?.[p.id] === proposalHash(p)) {
    if (q.verdict === 'passed' || q.clearedProposalIds?.includes(p.id))
      return p.records.map(r => r.id);
    return q.clearedRecords?.find(g => g.proposalId === p.id)?.recordIds || [];
  }
  const carry = p.splitApproval;
  if (
    carry &&
    q.threadId === carry.threadId &&
    q.proposalHashes?.[p.id] === carry.reviewedHash &&
    proposalHash(p) === carry.remainingHash
  )
    return carry.ids;
  if (!q.recordProofs) return [];
  const proofs = recordReviewProofs(p);
  return closedSelection(
    p,
    p.records.filter(r => q.recordProofs[r.id] === proofs[r.id]).map(r => r.id)
  );
}

// A publication decision alone does not prove that a later review can skip reading this record.
export function reusableCheckedRecords(p, review, affected, approved = approvedRecords(p, review)) {
  if (!review?.verificationByRecord || !approved.length) return [];
  const proofs = recordReviewProofs(p),
    allowed = new Set(approved);
  const ids = p.records
    .filter(r => {
      const receipt = review.verificationByRecord[p.id + '/' + r.id];
      if (!allowed.has(r.id) || !receipt || receipt.proof !== proofs[r.id]) return false;
      return !(r.evidence || []).some(e =>
        affected.has(
          [e.sourceId, e.snapshotId, e.imageId || e.mediaId || e.appearanceId || e.blockId].join(
            ':'
          )
        )
      );
    })
    .map(r => r.id);
  return closedSelection(p, ids);
}

export function changedReviewEvidence(db, runId, review, candidates) {
  if (!review?.proposalHashes) return new Set();
  const old = new Map(),
    current = new Map(candidates.flatMap(p => p.records.map(r => [r.id, r])));
  for (const row of db
    .prepare("SELECT payload FROM proposals WHERE json_extract(payload,'$.runId')=?")
    .all(runId)) {
    const p = JSON.parse(row.payload),
      id = p.originalProposalId || p.id;
    if (review.proposalHashes[id] === proposalHash(p)) for (const r of p.records) old.set(r.id, r);
  }
  const changed = new Set();
  for (const id of new Set([...old.keys(), ...current.keys()])) {
    const a = old.get(id),
      b = current.get(id);
    if (a && b && canonical(a) === canonical(b)) continue;
    let affected = [...(a?.evidence || []), ...(b?.evidence || [])];
    if (a && b) {
      const { evidence: before = [], ...oldContent } = a,
        { evidence: after = [], ...newContent } = b;
      const prior = new Set(before.map(canonical)),
        next = new Set(after.map(canonical));
      if (
        canonical(oldContent) === canonical(newContent) &&
        before.every(e => next.has(canonical(e)))
      )
        affected = after.filter(e => !prior.has(canonical(e)));
    }
    for (const e of affected)
      changed.add(
        [e.sourceId, e.snapshotId, e.imageId || e.mediaId || e.appearanceId || e.blockId].join(':')
      );
  }
  return changed;
}

const proofCache = new WeakMap();
export function withSavedProofs(db, runId, review) {
  if (!review?.routingVersion || review.recordProofs || !review.proposalHashes) return review;
  const key = runId + '/' + review.threadId + '/' + review.completedAt + '/' + review.fingerprint;
  const cache = proofCache.get(db) || new Map();
  proofCache.set(db, cache);
  if (cache.has(key)) return { ...review, recordProofs: cache.get(key) };
  const result = {};
  for (const row of db
    .prepare("SELECT payload FROM proposals WHERE json_extract(payload,'$.runId')=?")
    .all(runId)) {
    const stored = JSON.parse(row.payload),
      id = stored.originalProposalId || stored.id;
    if (!review.proposalHashes[id] || review.proposalHashes[id] !== proposalHash(stored)) continue;
    const p = { ...stored, id },
      proofs = recordReviewProofs(p);
    for (const recordId of approvedRecords(p, review)) result[recordId] = proofs[recordId];
  }
  if (cache.size >= 64) cache.delete(cache.keys().next().value);
  cache.set(key, result);
  return { ...review, recordProofs: result };
}

const completedVerdicts = new Set(['passed', 'changes_requested', 'needs_human']);

export function completedReviews(run) {
  const sessions = new Map();
  for (const q of [...(run.reviewHistory || []), run.qualityReview]) {
    if (!completedVerdicts.has(q?.verdict)) continue;
    sessions.set(
      q.threadId || q.completedAt || q.startedAt || q.fingerprint || JSON.stringify(q),
      q
    );
  }
  return [...sessions.values()];
}

export function reviewProgress(run) {
  const inProgress = run.status === 'running' && run.qualityReview?.verdict === 'running';
  return {
    completed: completedReviews(run).length,
    inProgress,
    repairs: run.repairRound || 0,
    checkpoint: atReviewCheckpoint(run),
  };
}

export function publishedRunChanges(db, run) {
  const state = db.prepare(
    "SELECT state,json_extract(payload,'$.publishedSubsets') subsets FROM proposals WHERE id=?"
  );
  const accepted = db.prepare("SELECT payload FROM proposals WHERE id=? AND state='accepted'");
  return run.changes.flatMap(change => {
    if (!change.proposalId) return [change];
    const row = state.get(change.proposalId);
    if (!row) return [change];
    const published = new Set();
    const parts = [];
    for (const id of JSON.parse(row.subsets || '[]')) {
      const entry = accepted.get(id);
      if (!entry) continue;
      const ids = new Set(JSON.parse(entry.payload).records.map(r => r.id));
      const recordIds = change.recordIds.filter(id => ids.has(id));
      if (recordIds.length) {
        recordIds.forEach(id => published.add(id));
        parts.push({ ...change, proposalId: id, recordIds, state: 'adopted' });
      }
    }
    const recordIds = change.recordIds.filter(id => !published.has(id));
    if (recordIds.length)
      parts.push({ ...change, recordIds, state: row.state === 'accepted' ? 'adopted' : row.state });
    return parts;
  });
}

export function displayRunPhase(run, changes) {
  const phase = String(run.phase || '');
  const legacy = /^(AI 返工中|提炼中|整理综述中|核对知识中) · 第 \d+ 轮$/u.exec(phase);
  if (legacy) return legacy[1];
  if (
    run.qualityReview?.verdict === 'passed' &&
    changes?.some(c => c.state === 'adopted') &&
    !changes.some(c => c.state === 'pending')
  )
    return '审查通过，已发布';
  if (atReviewCheckpoint(run)) return '三轮审查完成，等待定向处理';
  return phase;
}

export function atReviewCheckpoint(run) {
  return (
    run.status === 'partial' &&
    (!!run.reviewCheckpoint ||
      ((run.repairRound || 0) >= repairLimit &&
        ['changes_requested', 'needs_human'].includes(run.qualityReview?.verdict)))
  );
}

export function reviewRun(db, id) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='agent_runs'").get()) return null;
  const row = db
    .prepare(
      "SELECT id,status,ontology,json_extract(payload,'$.qualityReview') review,json_extract(payload,'$.reviewHistory[#-1]') priorReview,json_extract(payload,'$.reviewDecisions') decisions,json_extract(payload,'$.repairRound') repairRound,json_extract(payload,'$.revokedMaterial') revoked,json_extract(payload,'$.archivedAt') archived,json_extract(payload,'$.phase') phase,json_extract(payload,'$.legacy') legacy FROM agent_runs WHERE id=?"
    )
    .get(id);
  return row
    ? {
        ...row,
        qualityReview: JSON.parse(row.review),
        priorReview: JSON.parse(row.priorReview),
        reviewDecisions: JSON.parse(row.decisions) || [],
      }
    : null;
}

export function incompatibleCandidateIds(db, ontologyId) {
  const conflicts = new Set(),
    versions = new Map();
  if (!ontologyId || !db.prepare("SELECT 1 FROM sqlite_master WHERE name='agent_runs'").get())
    return conflicts;
  const hasIndexCols = db
    .prepare('PRAGMA table_info(agent_runs)')
    .all()
    .some(col => col.name === 'revoked_material');
  const peers = hasIndexCols
    ? db.prepare(`WITH eligible AS MATERIALIZED (
      SELECT id FROM agent_runs
      WHERE ontology=? AND status NOT IN ('stopped','failed')
        AND revoked_material=0 AND archived_at='' AND legacy=0
    )
    SELECT p.payload FROM proposals p JOIN eligible r ON r.id=json_extract(p.payload,'$.runId')
    WHERE p.ontology=? AND p.state='pending' AND coalesce(json_extract(p.payload,'$.type'),'')<>'conflict'
    ORDER BY p.rowid`)
    : db.prepare(`SELECT p.payload FROM proposals p JOIN agent_runs r ON r.id=json_extract(p.payload,'$.runId')
    WHERE p.ontology=? AND p.state='pending' AND coalesce(json_extract(p.payload,'$.type'),'')<>'conflict'
    AND r.status NOT IN ('stopped','failed')
    AND coalesce(json_extract(r.payload,'$.revokedMaterial'),0)=0 AND coalesce(json_extract(r.payload,'$.archivedAt'),'')=''
    AND coalesce(json_extract(r.payload,'$.legacy'),0)=0 ORDER BY p.rowid`);
  for (const row of hasIndexCols
    ? peers.iterate(ontologyId, ontologyId)
    : peers.iterate(ontologyId)) {
    for (const r of JSON.parse(row.payload).records) {
      if (conflicts.has(r.id)) continue;
      const merged = mergeReviewedRecord(versions.get(r.id), r);
      if (merged) versions.set(r.id, merged);
      else conflicts.add(r.id);
    }
  }
  return conflicts;
}

export function reviewWork(db, proposals, peerConflicts, { completeQueue = false } = {}) {
  const pending = proposals.filter(p => p.state === 'pending'),
    byRun = new Map(),
    readyIds = [],
    readyRecords = {},
    manualIds = [],
    questions = [],
    evidenceRequests = [],
    attention = [];
  const policyRechecks = new Set();
  let conflicts = peerConflicts;
  if (completeQueue) {
    conflicts = new Set();
    const versions = new Map();
    for (const proposal of pending) {
      if (!proposal.runId || proposal.type === 'conflict') continue;
      if (!byRun.has(proposal.runId)) byRun.set(proposal.runId, reviewRun(db, proposal.runId));
      const run = byRun.get(proposal.runId);
      if (
        !run ||
        run.revoked ||
        run.archived ||
        run.legacy ||
        run.status === 'stopped' ||
        run.status === 'failed'
      )
        continue;
      for (const record of proposal.records) {
        if (conflicts.has(record.id)) continue;
        const merged = mergeReviewedRecord(versions.get(record.id), record);
        if (merged) versions.set(record.id, merged);
        else conflicts.add(record.id);
      }
    }
  }
  conflicts ??= incompatibleCandidateIds(db, pending.find(p => p.runId)?.ontologyId);
  for (const p of pending) {
    if (!p.runId || p.type === 'conflict') {
      manualIds.push(p.id);
      continue;
    }
    if (!byRun.has(p.runId)) byRun.set(p.runId, reviewRun(db, p.runId));
    const run = byRun.get(p.runId);
    if (!run || p.targetChanged) continue;
    if (run.revoked || run.archived) continue;
    const q = ['running', 'error'].includes(run.qualityReview?.verdict)
      ? run.priorReview
      : run.qualityReview;
    const signed =
      q?.proposalHashes && q.proposalHashes[p.id] !== proposalHash(p)
        ? withSavedProofs(db, p.runId, q)
        : q;
    const rechecking =
      run.qualityReview?.verdict === 'running'
        ? new Set(run.qualityReview.recheckingIds || [])
        : new Set();
    const blocked = new Set(rechecking);
    if (conflicts.size)
      for (const r of p.records) {
        if (conflicts.has(r.id) || dependencies(r, p).some(id => conflicts.has(id)))
          blocked.add(r.id);
      }
    const approved = approvedRecords(p, signed);
    if (directoryOwnsOrganization(p.ontologyId)) {
      for (const r of p.records) {
        if (r.kind !== 'claim' || !approved.includes(r.id)) continue;
        if (signed?.directoryPolicy !== directoryPolicyVersion || directoryClaimKind(r)) {
          blocked.add(r.id);
          if (signed?.directoryPolicy !== directoryPolicyVersion) policyRechecks.add(p.runId);
        }
      }
    }
    const selected = closedSelection(
      p,
      approved.filter(id => !blocked.has(id))
    );
    if (selected.length) {
      readyIds.push(p.id);
      readyRecords[p.id] = selected;
    }
  }
  const ids = new Set(pending.map(p => p.id));
  for (const [runId, run] of byRun) {
    if (!run || run.revoked || run.archived || active(run.status)) continue;
    const review = run.qualityReview;
    if (!review?.routingVersion) continue;
    for (const f of (review.findings || []).filter(f => f.severity === 'needs_evidence'))
      evidenceRequests.push({ ...f, runId });
    for (const f of humanQuestions(review)) {
      if (f.proposalIds?.length && !f.proposalIds.some(id => ids.has(id))) continue;
      if (!run.reviewDecisions.some(d => d.key === f.key))
        questions.push({ ...f, runId, fingerprint: review.fingerprint });
    }
    if (
      run.status === 'partial' &&
      review?.findings?.some(f => f.severity === 'blocking') &&
      (run.repairRound || 0) >= repairLimit
    )
      attention.push({ runId, summary: review.summary });
  }
  for (const runId of policyRechecks)
    if (!active(byRun.get(runId).status) && !attention.some(a => a.runId === runId))
      attention.push({ runId, summary: '分工维护规则已更新，原候选需要再核对一次。' });
  return {
    readyIds,
    readyRecords,
    manualIds,
    questions,
    evidenceRequests,
    attention,
    policyRechecks: [...policyRechecks],
    incompatibleIds: [...conflicts],
  };
}

function dependencies(r, p) {
  return [
    ...recordRefs(r),
    ...Object.values(r.fields || {}).flat(),
    ...p.records.filter(t => t.kind === 'type' && t.typeKey === r.kind).map(t => t.id),
  ];
}
export function closedSelection(p, ids) {
  const chosen = new Set(ids),
    all = new Set(p.records.map(r => r.id));
  let changed;
  do {
    changed = false;
    for (const r of p.records)
      if (chosen.has(r.id) && dependencies(r, p).some(ref => all.has(ref) && !chosen.has(ref))) {
        chosen.delete(r.id);
        changed = true;
      }
  } while (changed);
  return [...chosen];
}

export function validateTargets(
  review,
  candidates,
  seenEvidence,
  readRecords,
  retained = new Set()
) {
  const byId = new Map(candidates.map(p => [p.id, p]));
  const findings = review.findings || [],
    blocked = findings.filter(f => f.severity !== 'suggestion');
  for (const f of findings) {
    if (!Array.isArray(f.proposalIds) || f.proposalIds.some(id => !byId.has(id)))
      throw new AppError('审查意见须指向本批建议。涉及整个任务时可传空数组');
    const ids = new Set(f.proposalIds.flatMap(id => byId.get(id).records.map(r => r.id)));
    if (f.recordIds?.some(id => !ids.has(id)))
      throw new AppError('记录编号与审查意见涉及的建议不一致');
  }
  if (review.verdict !== 'passed' && !blocked.length)
    throw new AppError('请指出仍需修订、补证或裁决的问题及具体影响范围');
  if (review.verdict === 'needs_human' && blocked.some(f => f.severity === 'blocking'))
    throw new AppError('仍有 AI 能修的问题，请提交 changes_requested');
  const full = review.verdict === 'passed' ? [...byId.keys()] : review.clearedProposalIds || [];
  const parts = review.clearedRecords || [];
  const selected = new Map(full.map(id => [id, byId.get(id)?.records.map(r => r.id)]));
  if (selected.size !== full.length) throw new AppError('建议编号重复');
  for (const g of parts) {
    if (!g?.recordIds?.length || selected.has(g.proposalId))
      throw new AppError('部分通过记录不能为空，不能重复提交同组建议');
    selected.set(g.proposalId, g.recordIds);
  }
  for (const [id, ids] of selected) {
    const p = byId.get(id);
    if (
      !p ||
      !Array.isArray(ids) ||
      new Set(ids).size !== ids.length ||
      ids.some(r => !p.records.some(v => v.id === r))
    )
      throw new AppError('可发布清单包含未知或重复记录');
    const chosen = new Set(ids),
      siblings = new Set(p.records.map(r => r.id));
    for (const r of p.records.filter(r => chosen.has(r.id))) {
      if (readRecords && !readRecords.has(id + '/' + r.id))
        throw new AppError('请先独立读取候选 ' + r.id);
      if (
        blocked.some(
          f =>
            (!f.proposalIds.length || f.proposalIds.includes(id)) &&
            (!f.recordIds?.length || f.recordIds.includes(r.id))
        )
      )
        throw new AppError('候选仍有未解决的意见 ' + r.id);
      const refs = dependencies(r, p);
      if (refs.some(ref => siblings.has(ref) && !chosen.has(ref)))
        throw new AppError('请一起核验候选所依赖的对象，或保留该条 ' + r.id);
      if (retained.has(id + '/' + r.id)) continue;
      for (const e of r.evidence || []) {
        const key = [
          e.sourceId,
          e.snapshotId,
          e.imageId || e.mediaId || e.appearanceId || e.blockId,
        ].join(':');
        if (!seenEvidence.has(key))
          throw new AppError('请独立读取原始依据 ' + key + '，对应 ' + r.id);
      }
    }
  }
  return full;
}

export function publicationTopics(proposals, readyIds, records) {
  const allowed = new Set(readyIds),
    names = new Map(records.map(r => [r.id, r.name])),
    topics = new Map();
  for (const p of proposals)
    if (allowed.has(p.id)) for (const r of p.records) names.set(r.id, r.name);
  for (const p of proposals)
    if (allowed.has(p.id)) {
      const objects = [
        ...new Set(
          p.records
            .filter(r => r.kind === 'claim')
            .flatMap(r => [r.objectId || r.orgUnitId || r.fromId])
            .filter(Boolean)
        ),
      ];
      const key =
        objects.length === 1
          ? objects[0]
          : objects.length
            ? 'multiple:' + p.id
            : p.records[0]?.id || p.id;
      const title = objects.length > 1 ? p.title : names.get(key) || p.title;
      if (!topics.has(key)) topics.set(key, { key, title, proposalIds: [] });
      topics.get(key).proposalIds.push(p.id);
    }
  return [...topics.values()];
}
