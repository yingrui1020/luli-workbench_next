import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  buildBatchHistoryView,
  buildRunHistory,
  detailHistory,
} from '../../src/workbench/agents/agent-run-history.mjs';
import { historyView } from '../../public/agents/agent-run-view.mjs';

const epoch = Date.parse('2026-12-03T08:00:00+08:00');
const at = seconds => epoch + seconds * 1000;
const iso = seconds => new Date(at(seconds)).toISOString();

test('Codex turns follow the recorded thread and turn, while legacy messages keep their shape', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE agent_run_events(id INTEGER PRIMARY KEY, run_id TEXT, type TEXT, text TEXT, payload TEXT, created_at TEXT);
    CREATE TABLE proposals(id TEXT PRIMARY KEY, payload TEXT);
  `);
  const insert = db.prepare(
    'INSERT INTO agent_run_events(run_id,type,text,payload,created_at) VALUES(?,?,?,?,?)'
  );
  const event = (type, text, second, payload = {}, id = 'lane') =>
    insert.run(id, type, text, JSON.stringify(payload), iso(second));

  event('prompt', '提炼已冻结的原文', 1, { threadId: 'exec' });
  event('tool', '读取资料第 3 段', 5, {
    threadId: 'exec',
    tool: 'read_source',
    summary: '读取原文',
    input: { block: 3 },
    output: { count: 1 },
  });
  event('message', '已核对原文', 9, { threadId: 'exec' });
  event('instruction', '补充活动日期', 12);
  event('retry', '继续此轮核对', 13, { threadId: 'exec', turnId: 'e2' });
  event('tool', '审查员读取候选', 15, { threadId: 'review', tool: 'read_candidates' });
  event('tool', '审查员回读依据', 16);
  event('system', '已打开独立审查会话', 17, { threadId: 'review' });
  event('message', '审查通过', 18, { threadId: 'review' });
  event('message', '属于其他会话', 17, { threadId: 'unknown' });
  event('prompt', '属于其他任务', 4, { threadId: 'exec' }, 'another-run');

  const run = {
    id: 'lane',
    status: 'completed',
    taskType: 'extract',
    definition: { name: '本体管理 Agent' },
    modelConfiguration: { execute: { effort: 'high' }, review: { effort: 'low' } },
    qualityReview: { threadId: 'review', verdict: 'passed', effort: 'xhigh' },
    reviewHistory: [
      {
        threadId: 'legacy-review',
        verdict: 'passed',
        startedAt: iso(20),
        completedAt: iso(22),
      },
    ],
  };
  const summary = {
    changes: [],
    tokenUsage: {
      turns: [
        {
          stage: 'execute',
          threadId: 'exec',
          turnId: 'e1',
          model: 'exec-model',
          effort: 'medium',
          startedAt: iso(2),
          endedAt: iso(10),
        },
        {
          stage: 'execute',
          threadId: 'exec',
          turnId: 'e2',
          model: 'exec-model',
          startedAt: iso(10),
          endedAt: iso(15),
        },
        {
          stage: 'review',
          threadId: 'review',
          turnId: 'r1',
          model: 'review-model',
          startedAt: iso(15),
          endedAt: iso(19),
        },
      ],
    },
  };
  assert.equal(buildRunHistory, detailHistory);
  const history = buildRunHistory({ db }, run, summary);
  const find = turn => history.calls.find(call => call.turn === turn);
  const first = find('e1');
  assert.equal(first.effort, 'medium');
  assert.deepEqual(first.turns, [
    {
      kind: 'prompt',
      time: '08:00:01',
      createdAt: iso(1),
      actor: '工作台唤起 Codex',
      body: '提炼已冻结的原文',
    },
    {
      kind: 'tool',
      time: '08:00:05',
      createdAt: iso(5),
      actor: '工具调用 · read_source',
      tool: 'read_source',
      summary: '读取原文',
      body: '读取资料第 3 段',
      input: { block: 3 },
      output: { count: 1 },
    },
    {
      kind: 'reply',
      time: '08:00:09',
      createdAt: iso(9),
      actor: '本体管理 Agent（Codex 回复）',
      body: '已核对原文',
    },
  ]);
  assert.deepEqual(first.messages, [
    { type: 'message', text: '已核对原文', createdAt: iso(9), threadId: 'exec' },
  ]);
  assert.equal(first.result, '已核对原文');
  assert.equal(find('e2').effort, 'high');
  assert.deepEqual(
    find('e2').turns.map(turn => [turn.kind, turn.actor]),
    [
      ['instruction', '用户补充'],
      ['system', '工作台'],
    ]
  );
  assert.equal(find('r1').effort, 'xhigh');
  assert.deepEqual(
    find('r1').turns.map(turn => [turn.kind, turn.actor, turn.body]),
    [
      ['tool', '工具调用 · read_candidates', '审查员读取候选'],
      ['tool', '工具调用 · 工具', '审查员回读依据'],
      ['system', '工作台', '已打开独立审查会话'],
      ['reply', '独立审查员（Codex 回复）', '审查通过'],
    ]
  );
  assert.equal(history.calls.find(call => call.thread === 'legacy-review').effort, 'low');
  assert.deepEqual(
    history.unassigned.map(event => event.text),
    ['属于其他会话']
  );
});

function call(key, start, end, tokens, fields = {}) {
  return {
    key,
    stage: 'execute',
    thread: key,
    start: at(start),
    end: end == null ? null : at(end),
    duration: end == null ? null : (end - start) * 1000,
    tokens,
    messages: [],
    turns: [],
    ...fields,
  };
}
function entry(run, calls, tokens, items = []) {
  return { run: { status: 'completed', ...run }, history: { calls, totals: { tokens }, items } };
}

function batchFixture() {
  const prepSummary = {
    summary: '完成拆批',
    decisions: [{ title: '行政公告', disposition: '范围外跳过', note: '不属于本体' }],
  };
  const wrapSummary = {
    summary: '完成跨任务汇总',
    summaryItems: [{ category: '对象对齐', detail: '同名对象已归并' }],
  };
  const batch = {
    id: 'batch',
    title: '日常更新',
    ontologyId: 'ops',
    triggerType: 'followup',
    triggerLabel: '采集管理步骤 2',
    syncRunId: 'sync',
    concurrencyMode: 'auto',
    concurrency: 4,
    status: 'completed',
    createdAt: iso(-2),
    updatedAt: iso(82),
    prepRunId: 'prep',
    lightRunIds: ['light'],
    laneRunIds: ['a', 'b'],
    wrapRunId: 'wrap',
    prepSummary,
    wrapSummary,
  };
  const diffPreview = { before: '旧句', after: '新句' };
  const reply = { kind: 'reply', createdAt: iso(49), body: '提交候选' };
  const runs = new Map([
    ['prep', entry({}, [call('p', 0, 5, 50, { model: 'coord', effort: 'high' })], 50)],
    [
      'light',
      entry(
        { title: '志愿者手册', version: 'V2.1', diffPreview },
        [call('l', 10, 20, 10, { model: 'small', effort: 'low' })],
        10
      ),
    ],
    [
      'a',
      entry(
        {
          title: '票务方案',
          channel: 'incremental',
          sourceVersions: [{ versionLabel: 'V2' }],
          diffPreview,
          contextItems: ['已冻结增量原文'],
        },
        [
          call('a-e1', 12, 40, 100, {
            thread: 'a-exec',
            model: 'extract',
            effort: 'medium',
            input: 75,
          }),
          call('a-e2', 45, 50, 20, {
            thread: 'a-exec',
            model: 'extract',
            effort: 'high',
            input: 15,
            turns: [reply],
          }),
          call('a-r', 55, 65, 35, {
            stage: 'review',
            model: 'review',
            effort: 'xhigh',
            review: { summary: '依据充分', verdict: 'passed' },
          }),
        ],
        155,
        [{ id: 'fact', kind: 'create', name: '入口限流阈值', state: 'adopted' }]
      ),
    ],
    [
      'b',
      entry(
        { title: '应急方案', version: 'V1' },
        [
          call('b-e', 16, 33, 80, { model: 'extract-previous', effort: 'medium' }),
          call('b-r', 40, 45, 30, { stage: 'review', model: 'review', effort: 'high' }),
        ],
        110
      ),
    ],
    ['wrap', entry({}, [call('w', 75, 80, 22, { model: 'coord', effort: 'xhigh' })], 22)],
    ['outside', entry({}, [call('other', -100, 200, 999)], 999)],
  ]);
  return { batch, runs, diffPreview, reply };
}

test('a coordinated batch projects prep, one Agent per Step 2 row, and wrap', () => {
  const { batch, runs, diffPreview, reply } = batchFixture();
  const view = buildBatchHistoryView(batch, runs, {
    'ontology-manager': { name: '本体维护 Agent' },
  });
  const { prep, step2Runs, wrap } = view.steps;
  assert.equal(view.id, 'batch');
  assert.equal(view.ontologyId, 'ops');
  assert.equal(view.syncRunId, 'sync');
  assert.equal(view.durationMs, 84000);
  assert.equal(view.totalTokens, 347);
  assert.equal(prep.agentId, 'ontology-coordinator');
  assert.equal(prep.summary, '完成拆批');
  assert.deepEqual(prep.decisions, batch.prepSummary.decisions);
  assert.equal(wrap.agentId, 'ontology-coordinator');
  assert.equal(wrap.summary, '完成跨任务汇总');
  assert.deepEqual(wrap.summaryItems, batch.wrapSummary.summaryItems);
  assert.deepEqual(
    step2Runs.map(row => [row.key, row.laneIndex, row.kind, row.badge, row.agentId]),
    [
      ['light:exec', 0, 'light', '轻量核对', 'light-verifier'],
      ['a:exec', 1, 'execute', '#1 提炼', 'ontology-manager'],
      ['a:review', 1, 'review', '#1 审查', 'independent-reviewer'],
      ['b:exec', 2, 'execute', '#2 提炼', 'ontology-manager'],
      ['b:review', 2, 'review', '#2 审查', 'independent-reviewer'],
    ]
  );
  const [light, extraction, review] = step2Runs;
  assert.deepEqual(light.diffPreview, diffPreview);
  assert.equal(extraction.version, 'V2');
  assert.equal(extraction.durationMs, 33000);
  assert.equal(extraction.tokens, 120);
  assert.equal(extraction.call.threadId, 'a-exec');
  assert.deepEqual(extraction.call.tokens, { total: 120, input: 90, cached: null, output: null });
  assert.deepEqual(extraction.call.turns, [reply]);
  assert.deepEqual(extraction.contextItems, ['已冻结增量原文']);
  assert.deepEqual(extraction.records, [
    { id: 'fact', kind: 'create', verb: '新建', name: '入口限流阈值', state: '已发布' },
  ]);
  assert.equal(review.call.threadId, 'a-r');
  assert.equal(review.summary, '依据充分');
  assert.equal(review.tokens, 35);
  assert.equal(review.effort, 'xhigh');
  assert.deepEqual(
    view.agentIds.map(({ id, model, effort }) => [id, model, effort]),
    [
      ['ontology-coordinator', 'coord', 'xhigh'],
      ['light-verifier', 'small', 'low'],
      ['ontology-manager', 'extract', 'high'],
      ['independent-reviewer', 'review', 'xhigh'],
    ]
  );
  assert.equal(view.agentIds.find(agent => agent.id === 'ontology-manager').name, '本体维护 Agent');
});

test('the two timelines share real call boundaries and fold only gaps across all Agents', () => {
  const { batch, runs } = batchFixture();
  const { timeline } = buildBatchHistoryView(batch, runs);
  assert.equal(timeline.firstStart, at(0));
  assert.equal(timeline.lastEnd, at(80));
  assert.equal(timeline.totalWallMs, 80000);
  assert.equal(timeline.activeMs, 60000);
  assert.equal(timeline.waitMs, 20000);
  assert.deepEqual(timeline.waitGaps, [
    { start: at(5), end: at(10) },
    { start: at(50), end: at(55) },
    { start: at(65), end: at(75) },
  ]);
  assert.deepEqual(timeline.wallTicks, [
    '08:00:00',
    '08:00:20',
    '08:00:40',
    '08:01:00',
    '08:01:20',
  ]);
  assert.deepEqual(timeline.foldedTicks, ['00:00', '00:15', '00:30', '00:45', '01:00']);
  assert.equal(timeline.maxConcurrency, 3);
  assert.deepEqual(timeline.overlapRanges, [
    { start: at(12), end: at(16), concurrency: 2 },
    { start: at(16), end: at(20), concurrency: 3 },
    { start: at(20), end: at(33), concurrency: 2 },
  ]);
  assert.match(timeline.overlapSummary, /最大并发 3 个 Agent/);
  assert.deepEqual(timeline.parallelSpan, {
    start: at(10),
    end: at(65),
    leftPct: 12.5,
    widthPct: 68.75,
  });
  const closeTo = (actual, expected) =>
    assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} ≈ ${expected}`);
  closeTo(timeline.foldedParallelSpan.leftPct, (5 / 60) * 100);
  closeTo(timeline.foldedParallelSpan.widthPct, (50 / 60) * 100);
  const lane = timeline.lanes.find(item => item.id === 'a');
  assert.deepEqual(
    lane.segs.map(({ callKey, runKey, cls }) => [callKey, runKey, cls]),
    [
      ['a-e1', 'a:exec', 'is-execute'],
      ['a-e2', 'a:exec', 'is-execute'],
      ['a-r', 'a:review', 'is-review'],
    ]
  );
  assert.equal(lane.segs[0].l, 15);
  assert.equal(lane.segs[0].w, 35);
  assert.equal(lane.segs[0].effort, 'medium');
  assert.equal(lane.segs[2].summary, '依据充分');
  closeTo(lane.foldedSegs[0].l, (7 / 60) * 100);
  closeTo(lane.foldedSegs[0].w, (28 / 60) * 100);
  assert.equal(timeline.prepSegs[0].w, 6.25);
  closeTo(timeline.foldedPrepSegs[0].w, (5 / 60) * 100);
  assert.equal(timeline.wrapSegs[0].l, 93.75);
  closeTo(timeline.foldedWrapSegs[0].l, (55 / 60) * 100);
});

test('a single queue exposes only Step 2 and preserves zero token usage', () => {
  const run = entry(
    { title: '气象预警联络单' },
    [
      call('single-e', 0, 10, 0),
      call('single-r', 10, 15, null, { stage: 'review', review: { verdict: 'passed' } }),
    ],
    0
  );
  const view = buildBatchHistoryView(
    {
      id: 'single',
      status: 'completed',
      concurrency: 1,
      concurrencyMode: 'single',
      laneRunIds: ['single'],
    },
    new Map([['single', run]])
  );
  assert.equal(view.steps.prep, null);
  assert.equal(view.steps.wrap, null);
  assert.deepEqual(
    view.steps.step2Runs.map(row => row.kind),
    ['execute', 'review']
  );
  assert.equal(view.steps.step2Runs[0].tokens, 0);
  assert.equal(view.steps.step2Runs[1].tokens, null);
  assert.equal(view.totalTokens, 0);
  assert.equal(view.timeline.parallelSpan, null);
  assert.equal(view.timeline.foldedParallelSpan, null);
  assert.equal(view.timeline.waitMs, 0);
  assert.equal(view.timeline.maxConcurrency, 1);
  assert.deepEqual(view.timeline.overlapRanges, []);
  assert.deepEqual(view.timeline.prepSegs, []);
  assert.deepEqual(view.timeline.wrapSegs, []);
});

test('pending wrap and incomplete calls keep unknown values and do not invent time intervals', () => {
  const batch = {
    id: 'pending-wrap',
    status: 'running',
    concurrencyMode: 'auto',
    concurrency: 2,
    laneRunIds: ['unfinished', 'not-started'],
  };
  const running = entry(
    { status: 'running' },
    [
      call('initial', 0, 10, 15, { model: 'initial-model', effort: 'medium' }),
      call('retry', 30, 40, 10, { model: 'retry-model', effort: 'high', stage: 'repair' }),
      call('review', 41, null, null, { stage: 'review', review: { verdict: 'running' } }),
    ],
    null
  );
  const view = buildBatchHistoryView(batch, new Map([['unfinished', running]]));
  const [execution, review, queued] = view.steps.step2Runs;
  assert.equal(execution.call.threadId, 'retry');
  assert.equal(execution.tokens, 10);
  assert.equal(execution.status, 'completed');
  assert.equal(review.status, 'running');
  assert.equal(review.call.end, null);
  assert.equal(queued.call, null);
  assert.equal(view.steps.wrap.status, 'pending');
  assert.equal(view.steps.wrap.call, null);
  assert.equal(view.totalTokens, 25);
  assert.equal(view.timeline.partial, true);
  assert.equal(view.timeline.overlapSummary, '并行情况未知');
  assert.deepEqual(
    view.timeline.lanes[0].segs.map(segment => segment.model),
    ['initial-model', 'retry-model']
  );
});

test('部分完成按队列最终任务解释原因，保留已结束的提炼和审查动作', () => {
  const review = { verdict: 'changes_requested', summary: '候选引用的日期仍需核对。' };
  const current = entry(
    {
      title: '活动日程',
      taskType: 'extract',
      status: 'partial',
      phase: '等待定向处理',
      qualityReview: review,
      gaps: [{ description: '缺少 <日程表> 原文' }],
    },
    [
      call('exec', 0, 10, 80, { outcome: 'completed' }),
      call('review', 20, 30, 60, { outcome: 'completed', stage: 'review', review }),
    ],
    140
  );
  const runs = new Map([
    ['old', entry({ status: 'failed', error: '早期核对失败，已转提炼' }, [], 0)],
    ['final', current],
  ]);
  const batch = buildBatchHistoryView(
    {
      id: 'partial-batch',
      ontologyId: 'ops',
      status: 'partial',
      concurrency: 1,
      lanes: [{ currentRunId: 'final' }],
      lightRunIds: ['old'],
      laneRunIds: ['final'],
    },
    runs
  );
  assert.deepEqual(batch.incompleteTasks, [
    {
      runId: 'final',
      title: '活动日程',
      taskType: 'extract',
      status: 'partial',
      phase: '等待定向处理',
      summary: review.summary,
      gaps: ['缺少 <日程表> 原文'],
    },
  ]);
  assert.deepEqual(
    batch.steps.step2Runs.filter(row => row.runId === 'final').map(row => row.status),
    ['completed', 'completed']
  );
  const view = historyView({ id: batch.id, ontology: 'ops', data: {}, batchDetail: batch });
  assert.match(view, /部分完成原因[\s\S]*等待定向处理[\s\S]*候选引用的日期仍需核对/);
  assert.match(view, /缺少 &lt;日程表&gt; 原文/);
  assert.match(view, /rh-step-toggle[^<]*[\s\S]*?<td><span class="badge is-warning">部分完成/);
  assert.match(view, /data-action="agent-refresh-progress"/);
  const runHref = '#module=agents&amp;view=agents&amp;agentTab=runs&amp;ontology=ops&amp;id=final';
  assert.ok(view.includes('href="' + runHref + '">打开这次提炼任务</a>'));
  assert.ok(view.includes('href="' + runHref + '" title="活动日程"'));
  assert.doesNotMatch(view, /id=old">打开这次提炼任务/);
  const legacy = { ...batch, incompleteTasks: undefined };
  assert.match(historyView({ id: legacy.id, data: {}, batchDetail: legacy }), /未保存具体原因/);
});

test('任务详情按实际处理方式显示定向修订、业务答复和所属批次', () => {
  const history = {
    id: 'child',
    title: '活动日程',
    status: '三轮审查结束',
    roundCount: 0,
    totals: {},
    calls: [],
    sources: [],
  };
  const render = options =>
    historyView({
      id: 'child',
      ontology: 'ops',
      data: { records: [] },
      agentDetail: { id: 'child', status: 'partial', history, ...options },
    });
  const repair = render({ batchId: 'parent', reviewProgress: { checkpoint: true } });
  assert.match(
    repair,
    /href="#module=agents&amp;view=agents&amp;agentTab=runs&amp;ontology=ops&amp;id=parent&amp;batch=1">查看所属批次/
  );
  assert.match(repair, /data-action="agent-directed" data-id="child"/);
  assert.doesNotMatch(repair, /查看待确认事项|去待确认填写答复|data-action="agent-continue"/);
  const question = render({ hasOpenQuestions: true });
  assert.match(
    question,
    /href="#module=agents&amp;view=agents&amp;agentTab=runs&amp;ontology=ops&amp;status=decision">查看待确认事项/
  );
  assert.doesNotMatch(question, /查看所属批次|data-action="agent-continue"/);
  assert.match(render({ status: 'interrupted' }), /data-action="agent-continue"/);
  assert.doesNotMatch(render({ replay: true }), /data-action="agent-continue"/);
});
