import { canonical, sha, AppError } from '../../shared/storage-utils.mjs';

const normal = v =>
  typeof v === 'string' ? v.trim().normalize('NFKC').replace(/\s+/g, ' ').toLowerCase() : '';
function signature(q) {
  const v = q.identity;
  if (!v || !['subject', 'scope', 'period', 'issue'].every(k => normal(v[k])))
    return [q.runId, q.key];
  return ['business', ...['subject', 'scope', 'period', 'issue'].map(k => normal(v[k]))];
}
export function findingSources(question, byId) {
  const refs = new Map();
  for (const id of question.proposalIds || [])
    for (const record of byId.get(id)?.records || []) {
      if (question.recordIds?.length && !question.recordIds.includes(record.id)) continue;
      for (const ev of record.evidence || []) {
        if (!ev.sourceId || !ev.snapshotId) continue;
        const ref = {
          sourceId: ev.sourceId,
          snapshotId: ev.snapshotId,
          blockId: ev.blockId,
          imageId: ev.imageId || ev.mediaId,
          quote: ev.quote || ev.excerpt,
          label: record.name,
        };
        refs.set(canonical(ref), ref);
      }
    }
  return [...refs.values()];
}
export function questionGroups(work, proposals) {
  const byId = new Map(proposals.map(p => [p.id, p])),
    groups = new Map();
  for (const q of work.questions) {
    const id = sha(canonical(signature(q))),
      group = groups.get(id) || {
        id,
        description: q.description,
        identity: q.identity || null,
        options: Array.isArray(q.options) ? q.options : [],
        proposalTitles: [],
        recordNames: [],
        records: [],
        subjectIds: [],
        members: [],
        sources: [],
      };
    if (!group.identity && q.identity) group.identity = q.identity;
    if (!group.options.length && Array.isArray(q.options) && q.options.length)
      group.options = q.options;
    const proposalsFor = (q.proposalIds || []).map(i => byId.get(i)).filter(Boolean);
    for (const p of proposalsFor) {
      if (p.title && !group.proposalTitles.includes(p.title)) group.proposalTitles.push(p.title);
      for (const rec of p.records || []) {
        if (q.recordIds?.length && !q.recordIds.includes(rec.id)) continue;
        const rName = rec.name || rec.title;
        if (rName && !group.recordNames.includes(rName)) group.recordNames.push(rName);
        if (rec.subjectId && !group.subjectIds.includes(rec.subjectId))
          group.subjectIds.push(rec.subjectId);
        const text = String(rec.text || rec.summary || '').trim();
        if (text && !group.records.some(item => item.id === rec.id)) {
          group.records.push({
            id: rec.id,
            name: rName || p.title || '',
            text,
            subjectId: rec.subjectId || '',
          });
        }
      }
    }
    group.members.push({
      runId: q.runId,
      key: q.key,
      fingerprint: q.fingerprint,
      versions: proposalsFor
        .map(p => [p.id, p.expectedHash || sha(canonical(p.records)), !!p.targetChanged])
        .sort(),
    });
    for (const ref of findingSources(q, byId))
      if (!group.sources.some(s => canonical(s) === canonical(ref))) group.sources.push(ref);
    groups.set(id, group);
  }
  return [...groups.values()].map(g => ({
    ...g,
    version: sha(
      canonical(
        g.members.sort((a, b) => a.runId.localeCompare(b.runId) || a.key.localeCompare(b.key))
      )
    ),
  }));
}
export function answerGroup(agent, input) {
  const db = agent.store.db,
    { ontologyId, id, version } = input,
    answer = String(input.answer || '').trim();
  if (!answer || answer.length > 4000 || typeof id !== 'string' || typeof version !== 'string')
    throw new AppError('请填写 1 至 4000 字的业务答复');
  db.exec(
    'CREATE TABLE IF NOT EXISTS agent_question_answers(ontology TEXT, question_id TEXT, version TEXT, body TEXT NOT NULL, PRIMARY KEY(ontology,question_id,version))'
  );
  const prior = db
    .prepare(
      'SELECT body FROM agent_question_answers WHERE ontology=? AND question_id=? AND version=?'
    )
    .get(ontologyId, id, version);
  if (prior) {
    const saved = JSON.parse(prior.body);
    if (saved.answer !== answer) throw new AppError('这个问题已有其他答复，请刷新后核对', 409);
    return saved;
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    const boot = agent.store.bootstrap(ontologyId);
    const group = questionGroups(boot.reviewWork, boot.proposals).find(g => g.id === id);
    if (!group || group.version !== version || group.members.some(m => m.versions.some(v => v[2])))
      throw new AppError('候选或审查意见已更新，请重新核对原文后提交', 409);
    const at = new Date().toISOString(),
      followups = [];
    const byRun = new Map();
    for (const member of group.members) {
      const q = boot.reviewWork.questions.find(
        q => q.key === member.key && q.runId === member.runId
      );
      if (!byRun.has(member.runId)) byRun.set(member.runId, []);
      byRun.get(member.runId).push(q);
    }
    for (const [runId, questions] of byRun) {
      const run = agent.repo.getRun(runId);
      if (
        run.legacy ||
        run.archivedAt ||
        run.revokedMaterial ||
        ['reading', 'running', 'queued'].includes(run.status)
      )
        throw new AppError('任务状态已变化，请刷新后核对', 409);
      agent.repo.ensureScope(ontologyId, run.sourceIds);
      const decisions = questions.map(q => ({
        key: q.key,
        question: q.description,
        answer,
        proposalIds: q.proposalIds || [],
        at,
      }));
      agent.repo.updateRun(run.id, {
        reviewDecisions: [...(run.reviewDecisions || []), ...decisions],
      });
      if (
        decisions.every(d => d.proposalIds.length) &&
        agent.store.publicationPolicy(ontologyId)?.enabled
      ) {
        const child = agent.reviewDecision(run.id, decisions[0].key, {
          scoped: true,
          keys: decisions.map(d => d.key),
        });
        followups.push(child.id);
      } else {
        const instruction = questions.map(q => q.description).join('；') + '。业务答复：' + answer;
        agent.repo.updateRun(run.id, {
          status: 'queued',
          attempt: run.attempt + 1,
          queuedAt: at,
          phase: '按业务答复修订',
          instruction,
          reviewReady: false,
        });
        followups.push(run.id);
      }
    }
    const receipt = { answer, at, followups: [...new Set(followups)] };
    db.prepare('INSERT INTO agent_question_answers VALUES(?,?,?,?)').run(
      ontologyId,
      id,
      version,
      JSON.stringify(receipt)
    );
    db.exec('COMMIT');
    queueMicrotask(() => agent.pump());
    return receipt;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function pendingBusinessCount(work, proposals) {
  const linked = new Set(work.questions.flatMap(q => q.proposalIds || []));
  const protectedIds = new Set([
    ...(work.humanPublishIds || []),
    ...proposals.filter(p => p.type === 'conflict' && work.manualIds.includes(p.id)).map(p => p.id),
  ]);
  return work.questionGroups.length + [...protectedIds].filter(id => !linked.has(id)).length;
}
