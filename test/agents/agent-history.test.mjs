import test from 'node:test';
import assert from 'node:assert/strict';
import { intervals, overlaps } from '../../public/agents/agent-run-chart.mjs';
import {
  questionGroups,
  pendingBusinessCount,
} from '../../src/workbench/knowledge/review-questions.mjs';
import { replayHistory } from '../../src/workbench/agents/agent-run-history.mjs';

test('waiting compresses the union of this task only, and concurrency requires positive intersection', () => {
  const own = [
    { start: 1, end: 4 },
    { start: 3, end: 7 },
    { start: 10, end: 12 },
    { start: null, end: null },
  ];
  const { total, waiting, gaps } = intervals(own);
  assert.equal(total, 8);
  assert.equal(waiting, 3);
  assert.deepEqual(gaps, [{ start: 7, end: 10 }]);
  const parallel = overlaps(own, [
    { id: 'touch', calls: [{ start: 7, end: 10 }] },
    { id: 'peer', calls: [{ start: 5, end: 11 }] },
  ]);
  assert.deepEqual(
    parallel.map(p => [p.id, p.inside]),
    [
      [
        'peer',
        [
          { start: 5, end: 7 },
          { start: 10, end: 11 },
        ],
      ],
    ]
  );
});
test('questions merge only with a complete shared business identity and preserve separate evidence', () => {
  const identity = { subject: '承诺', scope: '美国', period: '11月', issue: '截止日' };
  const question = (id, v) => ({
    runId: id,
    key: 'key-' + id,
    fingerprint: 'proof',
    identity: v,
    description: '哪个日期有效',
    proposalIds: [id],
  });
  const work = {
    questions: [
      question('a', identity),
      question('b', identity),
      question('c', { ...identity, period: '12月' }),
      question('d', {}),
      question('f', {}),
    ],
    manualIds: [],
    humanPublishIds: [],
  };
  const proposals = work.questions.map(q => ({
    id: q.runId,
    expectedHash: q.key,
    records: [
      {
        id: 'fact',
        evidence: [{ sourceId: q.runId, snapshotId: 'v', blockId: 'a', quote: q.runId }],
      },
    ],
  }));
  work.questionGroups = questionGroups(work, proposals);
  assert.equal(pendingBusinessCount(work, proposals), 4);
  assert.deepEqual(
    work.questionGroups[0].sources.map(s => s.quote),
    ['a', 'b']
  );
  const previous = work.questionGroups[0].version;
  proposals[0].expectedHash = 'new';
  assert.notEqual(questionGroups(work, proposals)[0].version, previous);
});
test('historical replay calls retain original review, speaker, time, and counted input including cache', () => {
  const r = replayHistory({
    id: 'archive',
    body: '背景\n## 独立审查 · example\n\n会话编号 `sid`\n\n- 第 1 个模型回合 · 2026-11-22 10:00:00 · 20.0 秒 · 1,200 token（输入 1,000，其中缓存 700，输出 200）\n\n审查结果 · 通过\n\n原文可核实。\n\n### 执行消息\n\n2026-11-22 10:00:03\n\n已看到原文。',
  });
  assert.equal(r.totals.tokens, 1200);
  assert.equal(r.calls[0].review.verdict, 'passed');
  assert.equal(r.calls[0].messages[0].text, '已看到原文。');
  assert.match(r.calls[0].review.summary, /原文可核实/);
});
