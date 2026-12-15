import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { sha, canonical } from '../../src/shared/storage-utils.mjs';
import { carryOverview, overviewGaps } from '../../src/workbench/knowledge/overview-progress.mjs';
import { topicReviewQueue } from '../../src/workbench/knowledge/overview-topic-review.mjs';
import { reviewSlices } from '../../src/workbench/agents/agent-reviewer.mjs';
import { reviewOutcome } from '../../src/workbench/agents/agent-review-flow.mjs';
import { KnowledgeAgent } from '../../src/workbench/agents/knowledge-agent.mjs';
import { TASK_CONTRACTS } from '../../src/workbench/agents/agent-contracts.mjs';
import {
  checkTopicCoverage,
  composeTopicOverview,
} from '../../src/workbench/knowledge/overview-topics.mjs';

test('自动综述只沿用未变、已读且逐条无异议的归属，正文与已改归属仍要审查', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE agent_runs(id TEXT,ontology TEXT,status TEXT,created_at TEXT,payload TEXT);
    CREATE TABLE audit(record_id TEXT,generation INTEGER);
    CREATE TABLE agent_run_events(id INTEGER PRIMARY KEY,run_id TEXT,type TEXT,payload TEXT);
    INSERT INTO agent_runs VALUES('prior','ops','partial','1','{"taskType":"overview","trigger":"publication","overviewSince":1}');
    INSERT INTO audit VALUES('related',5)`);
  const ids = ['ok', 'revised', 'disputed', 'edge', 'noRead', 'noProof', 'edited'];
  const items = ids.map(id => ({
    id,
    version: id === 'revised' ? 2 : 1,
    ...(id === 'edge' ? { fromId: 'related' } : {}),
  }));
  const group = { section: '业务', topic: '日期', claimIds: ids };
  const base = {
    ontologyId: 'ops',
    epoch: 1,
    trigger: 'publication',
    contract: TASK_CONTRACTS.overview,
    overviewSince: 1,
    baseRecords: [{ id: 'ops', overview: '初稿' }],
  };
  const prior = {
    ...base,
    contract: {
      ...base.contract,
      writingRequirements: base.contract.writingRequirements.replace(
        /^先用 read_overview_knowledge.*\n\n/m,
        ''
      ),
    },
    id: 'prior',
    publishedGeneration: 4,
    overviewTopicWork: [group],
    overviewInventoryVersion: 'old',
    qualityReview: { verdict: 'changes_requested' },
  };
  const run = {
    ...base,
    overviewCarry: { inventory: 'new', read: 0, assigned: 0, checked: 0 },
    id: 'new',
    createdAt: '2',
    publishedGeneration: 5,
    overviewInventoryVersion: 'new',
  };
  const reads = new Set();
  const repo = {
    db,
    getRun: () => prior,
    readIds: id => (id === 'prior' ? ids.filter(i => i !== 'noRead') : [...reads]),
    read: (id, src, version, kind, list) => list.forEach(i => reads.add(i)),
    updateRun: (id, patch) => Object.assign(run, patch),
    log: (id, type, text, payload) =>
      db
        .prepare('insert into agent_run_events(run_id,type,payload) values(?,?,?)')
        .run(id, type, JSON.stringify(payload)),
  };
  repo.log('prior', 'overview-topic-check', '', {
    records: ids
      .filter(id => id !== 'noProof')
      .map(id => ({
        id,
        signature: sha(canonical([id, 1, ['业务 · 日期']])),
        issue: id === 'disputed' ? '归属有误' : '',
      })),
  });
  const corpus = { items, version: 'new' };
  const current = [{ ...group, topic: '改后', claimIds: ['edited'] }];
  assert.notEqual(prior.contract.writingRequirements, run.contract.writingRequirements);
  const different = {
    ...run,
    contract: {
      ...base.contract,
      writingRequirements: base.contract.writingRequirements + '\n按新的地区划分逐条核对。',
    },
  };
  repo.updateRun = (id, patch) => Object.assign(different, patch);
  assert.deepEqual(carryOverview(repo, different, corpus, current), current);
  assert.equal(different.overviewCarry.checked, 0);
  assert.ok(different.overviewCarry.evaluated);
  const draft = { ...run, id: 'draft', overviewTopicWork: current };
  const edit = group => ({ tool: 'save_overview_topics', input: { groups: [group] } });
  repo.log(draft.id, 'tool', '', edit({ section: '业务', topic: '日期', remove: true }));
  repo.updateRun = (id, patch) => Object.assign(draft, patch);
  assert.deepEqual(carryOverview(repo, draft, corpus, current), current);
  assert.equal(draft.overviewCarry.checked, 0);
  run.overviewTopicWork = current;
  repo.log(run.id, 'tool', '', edit({ section: '业务', topic: '改后', numbers: [7] }));
  repo.updateRun = (id, patch) => Object.assign(run, patch);
  assert.deepEqual(carryOverview(repo, { ...run, previewOnly: true }, corpus, current), current);
  const groups = carryOverview(repo, run, corpus, current);
  assert.deepEqual(
    groups.map(g => g.claimIds),
    [['edited'], ['ok']]
  );
  assert.deepEqual([...reads], ['ok']);
  assert.equal(run.overviewCarry.checked, 1);
  assert.equal(run.overviewCarry.corrections, 1);
  const page = KnowledgeAgent.prototype.overviewKnowledgePage.call(
    { repo, store: { snapshot: { records: [] } } },
    run,
    { view: 'pending' },
    groups,
    corpus,
    overviewGaps(items, groups, reads, null)
  );
  assert.deepEqual(
    page.items.filter(r => r.previousReviewIssue).map(r => [r.id, r.previousReviewIssue]),
    [['disputed', '归属有误']]
  );
  assert.equal(run.qualityReview, undefined);
  assert.equal(overviewGaps(items, groups, reads, null).info.requiredUnread, 6);
  const audit = () => topicReviewQueue({ db, repo, items, run, objects: new Map() }).status();
  assert.equal(audit().verified, 1);
  carryOverview(repo, run, corpus, groups);
  assert.equal(
    db.prepare("SELECT count(*) n FROM agent_run_events WHERE type='overview-inherited'").get().n,
    1
  );
  run.overviewTopicWork[1].topic = '另一个事项';
  assert.equal(audit().verified, 0);
  const changed = { ...run, epoch: 2, overviewCarry: null, overviewTopicWork: null };
  assert.deepEqual(carryOverview(repo, changed, corpus, []), []);
  db.exec(`UPDATE agent_runs SET status='interrupted',
    payload=json_set(payload,'$.reviewReady',1,'$.qualityReview',json('{"verdict":"running"}'))`);
  Object.assign(prior, {
    status: 'interrupted',
    reviewReady: true,
    qualityReview: { verdict: 'running' },
  });
  const resumed = { ...run, overviewCarry: null, overviewTopicWork: null };
  assert.deepEqual(
    carryOverview(repo, resumed, corpus, current).flatMap(g => g.claimIds),
    ['edited', 'ok']
  );
  assert.equal(resumed.qualityReview, undefined);

  // Repeated interruptions must refer back to the original evidence, even when
  // an intermediate attempt didn't need a new reviewer decision for this item.
  prior.createdAt = '1';
  const middle = {
    ...run,
    taskType: 'overview',
    id: 'new',
    status: 'interrupted',
    reviewReady: true,
    qualityReview: { verdict: 'running' },
  };
  db.prepare("INSERT INTO agent_runs VALUES('new','ops','interrupted','2',?)").run(
    JSON.stringify(middle)
  );
  repo.getRun = id => (id === 'prior' ? prior : middle);
  const follow = {
    ...base,
    id: 'follow',
    createdAt: '3',
    publishedGeneration: 6,
    overviewInventoryVersion: 'follow',
  };
  repo.updateRun = (id, patch) => Object.assign(follow, patch);
  const transfer = () => {
    follow.overviewCarry = null;
    follow.overviewTopicWork = null;
    return carryOverview(repo, follow, corpus, []).flatMap(g => g.claimIds);
  };
  assert.deepEqual(transfer(), ['ok']);
  middle.qualityReview = { verdict: 'changes_requested' };
  middle.repairRound = 1;
  db.prepare("UPDATE agent_runs SET payload=? WHERE id='new'").run(JSON.stringify(middle));
  assert.deepEqual(transfer(), ['ok']);
  assert.equal(follow.overviewCarry.source, middle.id);
  const proof = JSON.parse(
    db
      .prepare(
        "SELECT payload FROM agent_run_events WHERE run_id='follow' AND type='overview-inherited'"
      )
      .get().payload
  );
  assert.equal(proof.records[0].origin, prior.id);
  prior.revokedMaterial = true;
  assert.deepEqual(transfer(), []);
  prior.revokedMaterial = false;
  db.exec("INSERT INTO audit VALUES('ok',5)");
  assert.deepEqual(transfer(), []);
  db.exec("UPDATE audit SET generation=4 WHERE record_id='ok'");
  repo.log(middle.id, 'overview-topic-check', '', {
    records: [{ ...proof.records[0], issue: '需要重新核对' }],
  });
  assert.deepEqual(transfer(), []);
});

test('大批归属问题只回显少量样例，逐条修订意见仍完整保留', () => {
  const items = Array.from({ length: 18 }, (_, i) => ({ id: String(i), version: 1, text: '样例' }));
  const queue = topicReviewQueue({
    db: { prepare: () => ({ all: () => [] }) },
    repo: { log() {} },
    run: {
      id: 'demo',
      overviewTopicWork: [{ section: '活动', topic: '时间', claimIds: items.map(r => r.id) }],
    },
    items,
    objects: new Map(),
  });
  const batch = queue.next(null, 'reviewer');
  const last = queue.next(
    {
      batchId: batch.batchId,
      checkedEach: true,
      note: '逐条核对',
      issues: batch.items.map(({ n }) => ({ n, reason: '需要调整归属' })),
    },
    'reviewer'
  );
  assert.equal(last.remaining, 0);
  assert.equal(last.issues, 18);
  assert.equal(last.findings.length, 8);
  assert.equal(queue.status().issues.length, 18);
});

test('旧稿依赖变更后结束本次审查，保留检查记录，不按连接错误循环重试', async () => {
  const run = {
    id: 'old',
    ontologyId: 'ops',
    trigger: 'publication',
    contract: { version: 7 },
    sourceIds: [],
    reviewerConfig: { enabled: true, scope: { sourceIds: [] } },
  };
  const state = { status: 'running', qualityReview: { verdict: 'running' } };
  await KnowledgeAgent.prototype.finishReview.call(
    {
      store: {
        publicationPolicy: () => ({
          overviewEnabled: true,
          overview_run: run.id,
          scheduled: 4,
          dirty: 5,
        }),
      },
      reviewCurrentCandidates: async () => {
        throw Object.assign(new Error('知识范围发生变化'), { code: 'OVERVIEW_CHANGED' });
      },
    },
    run,
    {},
    patch => Object.assign(state, patch)
  );
  assert.equal(state.status, 'interrupted');
  assert.equal(state.qualityReview.verdict, 'running');
  assert.match(state.phase, /已保留核验进度/);
});

test('综述一次提示所有错配标题和引用，按原序号找缺口', () => {
  const items = [
    { id: 'a', name: '甲' },
    { id: 'b', name: '乙' },
  ];
  const groups = items.map(c => ({ section: c.name, topic: '范围', claimIds: [c.id] }));
  const check = sections =>
    checkTopicCoverage(composeTopicOverview('总览', sections, items), groups, new Set(['a', 'b']));
  assert.throws(
    () => check([{ section: '丙', introduction: '[[1]]' }]),
    /缺少 甲、乙。多出或重复 丙/
  );
  assert.throws(
    () =>
      check([
        { section: '甲', introduction: '[[2]]' },
        { section: '乙', introduction: '[[1]]' },
      ]),
    /「甲」「乙」/
  );
  assert.deepEqual(overviewGaps(items, groups, new Set(), new Set(['b'])).pending, [2]);
});

test('按章节组织大批审查，跨章节材料和无引用候选不丢失、不拆分', () => {
  const index = new Map([
    ['a:s:i', '一'],
    ['a:s:j', '二'],
  ]);
  const rows = ['i', 'j', 'i', 'j', 'i', 'j', null].map((id, i) => ({
    id: i,
    records: [{ evidence: id ? [{ sourceId: 'a', snapshotId: 's', blockId: id }] : [] }],
  }));
  const parts = reviewSlices(rows, 3, index);
  assert.deepEqual(
    parts.map(p => p.map(r => r.id)),
    [[0, 2, 4], [1, 3, 5], [6]]
  );
  assert.equal(new Set(parts.flat()).size, rows.length);
});

test('无证据变化且所有阻断意见原样重复时停止空转，改动和新问题继续审查', () => {
  const prev = {
    threadId: 'a',
    fingerprint: 'one',
    routingVersion: 1,
    coverageHash: 'c',
    decisionCount: 0,
    proposalHashes: { x: 'stable', y: 'changed' },
  };
  const run = { attempt: 1, repairRound: 1, qualityReview: prev };
  const go = (extra = {}, other = []) =>
    reviewOutcome(run, {
      ...prev,
      threadId: 'b',
      fingerprint: 'two',
      verdict: 'changes_requested',
      proposalHashes: { x: 'stable', y: 'new' },
      findings: [
        {
          severity: 'blocking',
          issueMatch: 'reviewer_link',
          attemptedFixes: 1,
          proposalIds: ['x'],
        },
        ...other,
      ],
      ...extra,
    });
  assert.equal(go().reviewCheckpoint.unchangedBlockers, 1);
  assert.equal(go({ coverageHash: 'fresh' }).status, 'queued');
  assert.equal(go({ decisionCount: 1 }).status, 'queued');
  assert.equal(go({ proposalHashes: { x: 'new' } }).status, 'queued');
  assert.equal(go({}, [{ severity: 'blocking', proposalIds: ['y'] }]).status, 'queued');
});
