import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  homeRangeLabel,
  renderAgentTooltip,
  renderUpdatesChart,
  renderTasksChart,
  renderTokenAgentChart,
  renderTokenCacheChart,
} from '../../public/home/home-charts.mjs';
import { readHomeMetrics } from '../../src/materials/store/home-metrics.mjs';
import {
  homeOverview,
  readHomeReport,
  saveHomeReport,
  buildDefaultReportMarkdown,
} from '../../src/workbench/queries/home-overview.mjs';

function createMaterialFixtureDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE sources (
      id TEXT PRIMARY KEY,
      payload TEXT NOT NULL
    );
    CREATE TABLE source_versions (
      source_id TEXT NOT NULL,
      captured_at TEXT NOT NULL,
      version_bump TEXT
    );
    CREATE TABLE source_pending_items (
      source_id TEXT NOT NULL,
      item_type TEXT NOT NULL,
      label TEXT,
      status TEXT NOT NULL
    );
    CREATE TABLE org_books (
      id TEXT PRIMARY KEY,
      payload TEXT NOT NULL
    );
    CREATE TABLE org_leads (
      id TEXT PRIMARY KEY,
      payload TEXT NOT NULL
    );
  `);

  db.prepare('INSERT INTO sources(id, payload) VALUES (?, ?)').run(
    'doc-1',
    JSON.stringify({ id: 'doc-1', kind: 'document', title: '示例规范文档' })
  );
  db.prepare('INSERT INTO sources(id, payload) VALUES (?, ?)').run(
    'chat-1',
    JSON.stringify({ id: 'chat-1', kind: 'chat', title: '示例项目群' })
  );
  db.prepare('INSERT INTO sources(id, payload) VALUES (?, ?)').run(
    'meet-1',
    JSON.stringify({ id: 'meet-1', kind: 'meeting', title: '示例周会纪要' })
  );

  // 2026-04-10 10:15 Beijing = 2026-04-10T02:15:00.000Z
  db.prepare(
    'INSERT INTO source_versions(source_id, captured_at, version_bump) VALUES (?, ?, ?)'
  ).run('doc-1', '2026-04-10T02:15:00.000Z', 'major');
  // 2026-04-10 16:30 Beijing = 2026-04-10T08:30:00.000Z
  db.prepare(
    'INSERT INTO source_versions(source_id, captured_at, version_bump) VALUES (?, ?, ?)'
  ).run('chat-1', '2026-04-10T08:30:00.000Z', 'minor');
  // 2026-04-08 09:00 Beijing = 2026-04-08T01:00:00.000Z
  db.prepare(
    'INSERT INTO source_versions(source_id, captured_at, version_bump) VALUES (?, ?, ?)'
  ).run('meet-1', '2026-04-08T01:00:00.000Z', 'major');

  db.prepare(
    'INSERT INTO source_pending_items(source_id, item_type, label, status) VALUES (?, ?, ?, ?)'
  ).run('doc-1', 'document_comments', '评论待补', 'open');
  db.prepare(
    'INSERT INTO source_pending_items(source_id, item_type, label, status) VALUES (?, ?, ?, ?)'
  ).run('chat-1', 'new_version', '有新消息', 'open');

  db.prepare('INSERT INTO org_books(id, payload) VALUES (?, ?)').run(
    'book-1',
    JSON.stringify({ id: 'book-1', name: '示例部门分工', type: 'project', follow: true })
  );
  db.prepare('INSERT INTO org_leads(id, payload) VALUES (?, ?)').run(
    'lead-1',
    JSON.stringify({ id: 'lead-1', bookId: 'book-1', state: 'pending' })
  );
  db.prepare('INSERT INTO org_leads(id, payload) VALUES (?, ?)').run(
    'lead-2',
    JSON.stringify({ id: 'lead-2', bookId: 'book-1', state: 'dismissed' })
  );

  return db;
}

function createAgentFixtureDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE agent_runs (
      id TEXT PRIMARY KEY,
      ontology TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      payload TEXT NOT NULL
    );
    CREATE TABLE agent_usage_turns (
      run_id TEXT NOT NULL,
      thread_id TEXT,
      turn_id TEXT,
      model TEXT,
      stage TEXT NOT NULL,
      started_at TEXT NOT NULL,
      ended_at TEXT,
      baseline TEXT,
      reported TEXT
    );
    CREATE TABLE agent_run_events (
      run_id TEXT NOT NULL,
      type TEXT NOT NULL,
      payload TEXT NOT NULL
    );
    CREATE TABLE agent_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE goal_runs (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      source_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      status TEXT NOT NULL,
      body TEXT NOT NULL
    );
  `);

  db.prepare(
    'INSERT INTO goal_runs(id, project_id, source_id, revision, status, body) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(
    'goal-run-1',
    'goal-1',
    'doc-1',
    1,
    'completed',
    JSON.stringify({ createdAt: '2026-04-10T03:00:00.000Z', updatedAt: '2026-04-10T03:05:00.000Z' })
  );

  db.prepare(
    'INSERT INTO agent_runs(id, ontology, status, created_at, updated_at, payload) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(
    'run-1',
    'ops',
    'completed',
    '2026-04-10T08:05:00.000Z',
    '2026-04-10T08:25:00.000Z',
    JSON.stringify({ taskType: 'extract', title: '示例文档提炼' })
  );
  db.prepare(
    'INSERT INTO agent_runs(id, ontology, status, created_at, updated_at, payload) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(
    'run-2',
    'ops',
    'partial',
    '2026-04-08T02:00:00.000Z',
    '2026-04-08T02:15:00.000Z',
    JSON.stringify({ taskType: 'extract', title: '示例待定向任务', phase: '三轮审查结束' })
  );

  // Legacy run without usage_turns (tests targeted fallback query)
  db.prepare(
    'INSERT INTO agent_runs(id, ontology, status, created_at, updated_at, payload) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(
    'run-legacy-1',
    'ops',
    'completed',
    '2026-04-09T04:00:00.000Z',
    '2026-04-09T04:05:00.000Z',
    JSON.stringify({
      taskType: 'extract',
      usage: {
        total: {
          totalTokens: 20000,
          inputTokens: 19000,
          cachedInputTokens: 15000,
          outputTokens: 1000,
        },
      },
    })
  );

  // Execute turn at 16:10 Beijing (08:10 UTC)
  db.prepare(
    'INSERT INTO agent_usage_turns(run_id, stage, started_at, ended_at, baseline, reported) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(
    'run-1',
    'execute',
    '2026-04-10T08:10:00.000Z',
    '2026-04-10T08:12:00.000Z',
    JSON.stringify({ totalTokens: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 }),
    JSON.stringify({
      totalTokens: 100000,
      inputTokens: 98000,
      cachedInputTokens: 90000,
      outputTokens: 2000,
    })
  );
  // Review turn at 16:20 Beijing (08:20 UTC)
  db.prepare(
    'INSERT INTO agent_usage_turns(run_id, stage, started_at, ended_at, baseline, reported) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(
    'run-1',
    'review',
    '2026-04-10T08:20:00.000Z',
    '2026-04-10T08:22:00.000Z',
    null,
    JSON.stringify({
      totalTokens: 50000,
      inputTokens: 48000,
      cachedInputTokens: 45000,
      outputTokens: 2000,
    })
  );

  return db;
}

test('readHomeMetrics aggregates hourly day buckets, by-day summary buckets, and source health', () => {
  const db = createMaterialFixtureDb();
  const registry = {
    syncSettings: () => ({
      version: 1,
      schedule: { global: { enabled: true, days: [1, 2, 3, 4, 5], time: '08:00' } },
      ontologyFollowUp: { enabled: true, ontologyId: 'ops', deferPendingGaps: true },
    }),
  };

  const day = readHomeMetrics(
    { mode: 'day', date: '2026-04-10' },
    { store: { db }, registry },
    new Date('2026-04-10T12:00:00.000Z')
  );
  assert.equal(day.buckets.length, 24);
  assert.equal(day.buckets[10].syncDoc, 1);
  assert.equal(day.buckets[16].syncChat, 1);
  assert.equal(day.updatedSummary.distinctTotal, 2);
  assert.equal(day.sourceHealth.total, 3);
  assert.equal(day.sourceHealth.newVersionCount, 1);
  assert.equal(day.sourceHealth.gapCount, 1);
  assert.equal(day.orgBooks.pendingLeadsCount, 1);

  const summary = readHomeMetrics(
    { mode: 'summary', start: '2026-04-08', end: '2026-04-10' },
    { store: { db }, registry },
    new Date('2026-04-10T12:00:00.000Z')
  );
  assert.equal(summary.buckets.length, 3);
  assert.equal(summary.buckets[0].key, '2026-04-08');
  assert.equal(summary.buckets[0].syncMeet, 1);
  assert.equal(summary.buckets[2].key, '2026-04-10');
  assert.equal(summary.buckets[2].syncTotal, 2);
});

test('today keeps the full Beijing time axis but only plots and selects hours through now', async () => {
  const db = createAgentFixtureDb();
  db.prepare('INSERT INTO agent_runs VALUES (?,?,?,?,?,?)').run(
    'morning',
    'ops',
    'completed',
    '2026-04-11T00:02:00.000Z',
    '2026-04-11T00:05:00.000Z',
    JSON.stringify({ usage: { total: { totalTokens: 500 } } })
  );
  const services = {
    client: { request: async () => ({ buckets: [] }) },
    store: { snapshot: { records: [] }, publication: () => ({ generation: 0 }) },
    agent: { repo: { db, listAgents: () => [] } },
  };
  const today = await homeOverview({}, services, new Date('2026-04-11T00:17:00Z'));
  const { buckets } = today;
  assert.equal(homeRangeLabel(today), '2026-04-11 · 截至 08:17');
  assert.match(today.report.markdown, /数据截至北京时间 08:17/);
  assert.equal(buckets.length, 24);
  assert.equal(buckets[7].runs, 0);
  assert.equal(buckets[8].runs, 1);
  assert.equal(buckets[8].totalTokens, 500);
  assert.match(buckets[8].titleLabel, /08 时（截至 08:17）/);
  for (const hour of buckets.slice(9)) {
    for (const key of ['syncTotal', 'runs', 'peakConcurrency', 'totalTokens', 'freshTokens']) {
      assert.equal(hour[key], null);
    }
  }
  for (const render of [
    renderUpdatesChart,
    renderTasksChart,
    renderTokenAgentChart,
    renderTokenCacheChart,
  ]) {
    const svg = render(buckets, 'day', -1);
    assert.match(svg, /home-current-hour/);
    assert.match(svg, />23时<\/text>/);
    assert.equal(svg.match(/data-col-idx=/g).length, 9);
    assert.match(svg, /data-col-idx="8"/);
    if (render === renderTasksChart || render === renderTokenCacheChart) {
      assert.equal(svg.match(/<polyline [^>]*points="([^"]+)"/)[1].split(' ').length, 9);
    }
  }

  const midnight = new Date('2026-04-11T16:00:00Z');
  const nextDay = await homeOverview({}, services, midnight);
  assert.equal(homeRangeLabel(nextDay), '2026-04-12 · 截至 00:00');
  assert.equal(nextDay.buckets[0].runs, 0);
  assert.equal(nextDay.buckets[1].runs, null);
  const yesterday = await homeOverview({ date: '2026-04-11' }, services, midnight);
  assert.match(homeRangeLabel(yesterday), /全天（24 小时）/);
  assert.doesNotMatch(yesterday.report.markdown, /数据截至北京时间/);
  assert.equal(yesterday.buckets[23].runs, 0);
  const svg = renderTasksChart(yesterday.buckets, 'day', -1);
  assert.doesNotMatch(svg, /home-current-hour/);
  assert.equal(svg.match(/data-col-idx=/g).length, 24);
  db.close();
});

test('homeOverview combines metrics, token splits, agent ranking, todos, and report persistence', async () => {
  const matDb = createMaterialFixtureDb();
  const agDb = createAgentFixtureDb();
  const registry = {
    syncSettings: () => ({
      version: 2,
      schedule: { global: { enabled: true, days: [1, 2, 3, 4, 5], time: '08:00' } },
      ontologyFollowUp: { enabled: true, ontologyId: 'ops', deferPendingGaps: true },
    }),
  };

  const client = {
    async request(path) {
      const url = new URL(path, 'http://127.0.0.1');
      return readHomeMetrics(
        Object.fromEntries(url.searchParams),
        { store: { db: matDb }, registry },
        new Date('2026-04-10T12:00:00.000Z')
      );
    },
  };
  const store = {
    snapshot: { records: [{ id: 'ops', kind: 'ontology', name: '示例业务本体' }] },
    publication: () => ({ generation: 12 }),
    publicationPolicy: () => ({ enabled: 1, overviewEnabled: true }),
  };
  const agent = {
    repo: {
      db: agDb,
      listAgents: () => [
        { id: 'ontology-manager', name: '本体管理 Agent', role: '知识提炼', model: 'gpt-5' },
        { id: 'independent-reviewer', name: '独立审查员', role: '独立质检', model: 'gpt-5' },
        {
          id: 'ontology-coordinator',
          name: '统筹调度 Agent',
          role: '批次编排',
          rules: { concurrencyLimit: 6 },
        },
      ],
    },
  };
  const currentReview = () => ({
    value: {
      work: {
        pendingBusinessCount: 1,
        questions: [{ id: 'q1', title: '示例口径确认问题' }],
        evidenceRequests: [],
      },
    },
  });

  const actionableIssues = () => ({
    decisions: [{ id: 'q1', ontologyId: 'ops', knowledgeTitle: '示例口径确认问题' }],
    publishables: [],
    systems: [{ id: 'sys:run-2', runId: 'run-2', ontologyId: 'ops', title: '示例待定向任务' }],
  });

  const data = await homeOverview(
    { mode: 'day', date: '2026-04-10' },
    { client, store, agent, projects: { list: () => [] }, currentReview, actionableIssues },
    new Date('2026-04-10T12:00:00.000Z')
  );

  assert.equal(data.dataUnavailable, false);
  assert.equal(data.knowledge.rows.length, 7);
  assert.equal(data.knowledge.rows[0].date, '2026-04-04');
  assert.match(data.report.markdown, /本体知识 \| 新增 0 条/);
  assert.equal(data.totals.syncTotal, 2);
  assert.equal(data.totals.runs, 2);
  assert.equal(data.totals.agentInstances, 3);
  assert.equal(data.totals.peakConcurrency, 1);
  assert.equal(data.totals.concurrencyLimit, 6);
  assert.equal(data.buckets[11].runs, 1);
  assert.equal(data.buckets[16].agentInstances, 2);
  assert.equal(data.buckets[16].peakConcurrency, 1);
  assert.equal(data.totals.totalTokens, 150000);
  assert.equal(data.totals.cachedInputTokens, 135000);
  assert.equal(data.totals.freshTokens, 15000);
  assert.equal(data.totals.cachePct, 90);
  assert.equal(data.buckets[16].agManagerTokens, 100000);
  assert.equal(data.buckets[16].agReviewTokens, 50000);
  assert.equal(data.agentsRank[0].id, 'ontology-manager');
  assert.equal(data.todos.counts.decision, 1);
  assert.equal(data.todos.counts.publish, 0);
  assert.equal(data.todos.counts.system, 1);
  assert.equal(data.todos.counts.roster, 1);
  assert.equal(data.todos.counts.total, 3);
  assert.match(data.report.markdown, /# 工作日报 · 2026-04-10/);
  assert.doesNotMatch(data.report.markdown, /Markdown/);

  // Save and reload custom report
  const saved = saveHomeReport(
    { key: 'day:2026-04-10', markdown: '# 自定义日报\n\n测试正文' },
    { db: agDb }
  );
  assert.equal(saved.saved, true);
  assert.equal(readHomeReport('day:2026-04-10', { db: agDb }).markdown, '# 自定义日报\n\n测试正文');

  const reloaded = await homeOverview(
    { mode: 'day', date: '2026-04-10' },
    { client, store, agent, projects: { list: () => [] }, currentReview },
    new Date('2026-04-10T12:00:00.000Z')
  );
  assert.equal(reloaded.report.saved, true);
  assert.equal(reloaded.report.markdown, '# 自定义日报\n\n测试正文');

  // Reset returns to auto-generated report
  saveHomeReport({ key: 'day:2026-04-10', reset: true }, { db: agDb });
  assert.equal(readHomeReport('day:2026-04-10', { db: agDb }), null);

  // Summary mode stays strictly by-day even across 30 days
  const summary30 = await homeOverview(
    { mode: 'summary', start: '2026-03-12', end: '2026-04-10' },
    { client, store, agent, projects: { list: () => [] }, currentReview },
    new Date('2026-04-10T12:00:00.000Z')
  );
  assert.equal(summary30.buckets.length, 30);
  assert.equal(summary30.range.asOfTime, undefined);
  assert.doesNotMatch(renderTasksChart(summary30.buckets, 'summary', -1), /home-current-hour/);
  assert.equal(summary30.knowledge.rows.length, 30);
  const apr9 = summary30.buckets.find(b => b.key === '2026-04-09');
  assert.equal(apr9.runs, 1);
  assert.equal(apr9.totalTokens, 20000);
  assert.match(buildDefaultReportMarkdown(summary30), /共 30 天/);
});

test('rank tooltips separate the exact models used in each role and period from current defaults', async t => {
  const db = createAgentFixtureDb();
  t.after(() => db.close());
  const current = 'example/deepseek-v4.1-flash';
  const old = current + '-1017';
  const latest = current + '-1214';
  const agents = [
    {
      id: 'ontology-manager',
      name: '示例执行',
      effectiveModel: { model: current, effort: 'high', source: 'default' },
      model: 'other',
      effort: 'low',
    },
    { id: 'independent-reviewer', name: '示例审查', model: 'review', effort: 'high' },
    { id: 'light-verifier', name: '示例核对', effectiveModel: 'light', effectiveEffort: 'low' },
    { id: 'ontology-coordinator', name: '示例统筹' },
    { id: 'people-org-agent', name: '示例组织', model: 'org' },
  ];
  const read = async params => {
    const data = await homeOverview(params, {
      client: { request: async () => ({ buckets: [] }) },
      store: { snapshot: { records: [] }, publication: () => ({ generation: 0 }) },
      agent: { repo: { db, listAgents: () => agents } },
    });
    return Object.fromEntries(data.agentsRank.map(a => [a.id, a]));
  };
  db.prepare(
    "UPDATE agent_usage_turns SET thread_id=stage, turn_id='1', model=? WHERE stage='execute'"
  ).run(latest);
  db.prepare(
    "UPDATE agent_usage_turns SET thread_id=stage, turn_id='1', model=? WHERE stage='review'"
  ).run('example/DeepSeek-V4-Pro');
  const prompt = db.prepare("INSERT INTO agent_run_events VALUES ('run-1','prompt',?)");
  prompt.run(JSON.stringify({ threadId: 'execute', turnId: '1', effort: 'medium' }));
  prompt.run(JSON.stringify({ threadId: 'review', turnId: '1', effort: 'high' }));
  db.prepare(
    "UPDATE agent_runs SET payload=json_set(payload,'$.model',?,'$.effort','low') WHERE id='run-legacy-1'"
  ).run(old);
  for (const stage of ['light', 'prep']) {
    const at = '2026-04-10T04:00:00.000Z';
    db.prepare('INSERT INTO agent_runs VALUES (?,?,?,?,?,?)').run(
      stage,
      'ops',
      'completed',
      at,
      at,
      JSON.stringify({ taskType: 'extract', batchStage: stage })
    );
    db.prepare(
      'INSERT INTO agent_usage_turns(run_id,stage,started_at,model,reported) VALUES (?,?,?,?,?)'
    ).run(stage, stage, at, stage === 'light' ? 'example/light' : null, '{"totalTokens":35}');
  }
  const day = await read({ date: '2026-04-10' });
  const manager = day['ontology-manager'];
  assert.equal(manager.model, current);
  assert.equal(manager.effort, 'high');
  assert.equal(manager.runs, 1);
  assert.equal(manager.tokens, 100000);
  assert.deepEqual(manager.usedModels, [{ model: latest, effort: 'medium' }]);
  const html = renderAgentTooltip(manager);
  assert.ok(html.includes('DS V4.1 Flash-1214 · medium'));
  assert.ok(html.includes('DS V4.1 Flash · high'));
  assert.doesNotMatch(html, /1017|object Object|V4 Pro|example\//);
  assert.deepEqual(day['independent-reviewer'].usedModels, [
    { model: 'example/DeepSeek-V4-Pro', effort: 'high' },
  ]);
  assert.match(renderAgentTooltip(day['independent-reviewer']), /DS V4 Pro · high/);
  assert.equal(day['light-verifier'].runs, 1);
  assert.equal(day['light-verifier'].model, 'light');
  assert.equal(day['light-verifier'].tokens, 35);
  assert.equal(day['ontology-coordinator'].runs, 1);
  assert.match(renderAgentTooltip(day['ontology-coordinator']), /本时段模型.*未记录/);
  assert.doesNotMatch(renderAgentTooltip(day['people-org-agent']), /本时段模型/);
  const summary = await read({ mode: 'summary', start: '2026-04-09', end: '2026-04-10' });
  const period = renderAgentTooltip(summary['ontology-manager']);
  assert.ok(
    period.includes('DS V4.1 Flash-1017 · low') && period.includes('DS V4.1 Flash-1214 · medium')
  );
  const legacy = renderAgentTooltip({
    ...manager,
    model: agents[0].effectiveModel,
    usedModels: undefined,
  });
  assert.ok(legacy.includes('DS V4.1 Flash · high'));
  assert.doesNotMatch(legacy, /object Object/);
});

test('rank abbreviations keep provider collisions distinct and never infer a version from an alias', () => {
  const html = renderAgentTooltip({
    name: '测试执行',
    active: true,
    tokens: 10,
    runs: 1,
    pct: 100,
    model: 'a/deepseek-v4.1-flash',
    usedModels: [
      { model: 'b/deepseek-v4.1-flash' },
      { model: 'deepseek-flash' },
      { model: 'example/deepseek-v4.1-flash-vision-exp' },
      { model: 'example/model<test>' },
    ],
  });
  assert.ok(html.includes('a/deepseek-v4.1-flash') && html.includes('b/deepseek-v4.1-flash'));
  assert.match(html, /DS Flash<br>/);
  assert.match(html, /DS V4.1 Flash-vision-exp/);
  assert.match(html, /model&lt;test&gt;/);
  assert.doesNotMatch(html, /1017|1214|<test>/);
});

test('homeOverview degrades gracefully when data-service is unavailable', async () => {
  const agDb = createAgentFixtureDb();
  // A stale run updated today, an empty usage receipt and a long queued job
  // must not replay past usage or raise the peak of actual model calls.
  for (const id of ['past', 'empty', 'queued']) {
    agDb
      .prepare('INSERT INTO agent_runs VALUES (?,?,?,?,?,?)')
      .run(
        id,
        'ops',
        id === 'queued' ? 'queued' : 'completed',
        '2026-04-08T01:00:00.000Z',
        '2026-04-10T09:00:00.000Z',
        JSON.stringify(id === 'queued' ? {} : { usage: { total: { totalTokens: 999 } } })
      );
  }
  agDb
    .prepare(
      "INSERT INTO agent_usage_turns(run_id,stage,started_at,ended_at,baseline,reported) VALUES ('past','execute','2026-04-08T01:00:00Z','2026-04-08T01:01:00Z',NULL,'{}'),('empty','review','2026-04-10T10:00:00Z','2026-04-10T10:01:00Z',NULL,'{}')"
    )
    .run();
  const data = await homeOverview(
    { mode: 'day', date: '2026-04-10' },
    {
      client: {
        async request() {
          throw new Error('ECONNREFUSED');
        },
      },
      store: {
        snapshot: { records: [] },
        publication: () => ({ generation: 0 }),
        publicationPolicy: () => ({ enabled: 0, overviewEnabled: false }),
      },
      agent: { repo: { db: agDb, listAgents: () => [] } },
      projects: { list: () => [] },
      currentReview: () => null,
    },
    new Date('2026-04-10T12:00:00.000Z')
  );
  assert.equal(data.dataUnavailable, true);
  assert.equal(data.totals.peakConcurrency, 1);
  assert.equal(data.buckets.length, 24);
  assert.equal(data.totals.totalTokens, 150000);
});
