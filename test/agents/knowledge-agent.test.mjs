import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeStore } from '../../src/workbench/knowledge/knowledge-store.mjs';
import { KnowledgeAgent, sourceFragments } from '../../src/workbench/agents/knowledge-agent.mjs';
import { SourceService } from '../../src/materials/store/source-service.mjs';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const codeRoot = fileURLToPath(new URL('../..', import.meta.url));
function setup(t, executor, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'luli-agent-v2-')),
    store = new KnowledgeStore(root);
  store.mutate({
    action: 'upsert',
    operationId: randomUUID(),
    expectedGeneration: store.publication().generation,
    record: { id: 'ops', kind: 'ontology', name: '测试本体', body: '测试用途' },
  });
  const sources = new SourceService(store, { codeRoot });
  const agent = new KnowledgeAgent(store, sources, {
    codeRoot,
    automatic: false,
    executor,
    ...options,
  });
  t.after(async () => {
    await agent.close();
    await sources.close();
    store.close();
  });
  return { store, sources, agent };
}
function source(store, { text = '有据可查的业务规则', metadata = {} } = {}) {
  return store.saveSource(
    { id: 'doc', ontologyId: 'ops', title: '原始文档' },
    {
      source: { id: 'doc', coverage: {} },
      blocks: [{ id: 'block', text, type: 'paragraph', ...metadata }],
      people: [],
      media: [],
    }
  );
}

test('extraction revisits an unexplained term and finds renamed dictionary entries by stable id', async t => {
  const { store, agent } = setup(t, async ({ tool, run, prompt }) => {
    assert.match(prompt, /业务术语/);
    const saved = run.sourceVersions[0],
      loc = { sourceId: saved.id, snapshotId: saved.snapshotId, blockId: 'block' };
    await tool('read_source', { sourceId: 'doc' });
    if (!run.instruction) {
      await assert.rejects(
        tool('finish', {
          summary: '待补证',
          gaps: [{ ...loc, kind: 'term', term: '捏造', description: '出处不明' }],
        }),
        /原文中的写法/
      );
      return tool('finish', {
        summary: '只提到了名称',
        gaps: [{ ...loc, kind: 'term', term: 'VQC', description: '没有释义' }],
      });
    }
    const prior = await tool('find_existing_objects', { query: 'VQC' });
    assert.equal(prior.pastMentions[0].term, 'VQC');
    const evidence = { ...loc, dictionaryEntityId: 'entry123', quote: '出库前的核对' };
    const term = {
      id: 'vqc',
      kind: 'concept',
      ontologyId: 'ops',
      name: 'VQC',
      fields: { category: '术语' },
      aliases: ['旧称'],
      evidence: [evidence],
    };
    await assert.rejects(
      tool('submit_changes', {
        reason: '引用了错误的词义',
        records: [{ ...term, evidence: [{ ...evidence, dictionaryEntityId: 'different' }] }],
      }),
      /词条编号/
    );
    await assert.rejects(
      tool('submit_changes', {
        reason: '把词卡内容误作正文',
        records: [{ ...term, evidence: [{ ...loc, quote: evidence.quote }] }],
      }),
      /词条编号/
    );
    await tool('submit_changes', { reason: '词典释义有出处', records: [term] });
    const renamed = await tool('find_existing_objects', {
      query: '完全不同的新名字',
      dictionaryEntityId: 'entry123',
    });
    assert.equal(renamed.items[0].id, 'vqc');
    assert.equal((await tool('find_existing_objects', { query: '旧称' })).items[0].id, 'vqc');
    return tool('finish', { summary: '已记录有依据的术语' });
  });
  source(store, { text: '明天讨论 VQC。' });
  const first = agent.repo.createRun({ ontologyId: 'ops', sourceIds: ['doc'], refresh: false });
  await agent.execute(first);
  assert.equal(
    agent.repo.getRun(first.id).gaps.some(g => g.term === 'VQC'),
    true
  );
  const card = {
    id: 'entry123',
    names: ['VQC'],
    aliases: [],
    definitions: ['出库前的核对'],
    text: 'VQC\n出库前的核对',
  };
  store.saveSource(
    { id: 'doc', ontologyId: 'ops', title: '原始文档' },
    {
      source: { id: 'doc', coverage: {} },
      dictionaryCards: { entry123: card },
      blocks: [
        {
          id: 'block',
          type: 'paragraph',
          text: '排期统一写 VQC。',
          dictionaryMentions: [{ entityId: 'entry123', name: 'VQC' }],
        },
      ],
      people: [],
      media: [],
    }
  );
  const second = agent.repo.createRun({
    ontologyId: 'ops',
    sourceIds: ['doc'],
    refresh: false,
    instruction: '核对本次资料',
  });
  await agent.execute(second);
  const completed = agent.repo.getRun(second.id);
  assert.equal(completed.status, 'completed', completed.error || completed.summary);
});

test('two work slots accept late arrivals and resume a stopped run only after its old execution exits', async t => {
  const calls = [];
  const gates = new Map(
    ['first/1', 'first/2', 'second/1', 'third/1'].map(key => [key, Promise.withResolvers()])
  );
  const { store, agent } = setup(
    t,
    async ({ run, tool, control }) => {
      const key = run.instruction + '/' + run.attempt;
      calls.push(key);
      await gates.get(key).promise;
      if (control.stopped) return;
      await tool('read_source', { sourceId: 'doc' });
      return tool('finish', { summary: '已核对' });
    },
    { concurrency: 2 }
  );
  source(store);
  const queue = instruction =>
    agent.create({ ontologyId: 'ops', sourceIds: ['doc'], instruction, force: true });
  const nextTick = () => new Promise(resolve => setImmediate(resolve));
  try {
    const first = queue('first');
    await nextTick();
    const second = queue('second');
    await nextTick();
    const third = queue('third');
    await nextTick();
    assert.deepEqual(calls, ['first/1', 'second/1']);
    assert.equal(agent.repo.getRun(third.id).status, 'queued');
    await agent.control(first.id, { action: 'stop' });
    await agent.control(first.id, { action: 'continue' });
    assert.equal(agent.repo.getRun(second.id).status, 'running');
    gates.get('second/1').resolve();
    await nextTick();
    assert.deepEqual(calls, ['first/1', 'second/1', 'third/1']);
    gates.get('first/1').resolve();
    await nextTick();
    assert.deepEqual(calls, ['first/1', 'second/1', 'third/1', 'first/2']);
    gates.get('third/1').resolve();
    await nextTick();
    gates.get('first/2').resolve();
    await agent.pump();
    assert.ok(
      [first, second, third].every(run => agent.repo.getRun(run.id).status === 'completed')
    );
    assert.equal(agent.repo.sourceState('ops', 'doc').run_id, third.id);
  } finally {
    for (const gate of gates.values()) gate.resolve();
    await agent.pump();
  }
});

test('eight active runs reserve separate slots and drain thirteen original jobs', async t => {
  const gates = Array.from({ length: 13 }, () => Promise.withResolvers());
  const started = [];
  const { store, agent } = setup(
    t,
    async ({ run, tool }) => {
      const index = Number(run.instruction);
      started.push(index);
      await gates[index].promise;
      await tool('read_source', { sourceId: 'doc' });
      return tool('finish', { summary: '已核对' });
    },
    { concurrency: 8 }
  );
  source(store);
  const runs = gates.map((_, index) =>
    agent.create({ ontologyId: 'ops', sourceIds: ['doc'], force: true, instruction: String(index) })
  );
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(started, [0, 1, 2, 3, 4, 5, 6, 7]);
    assert.deepEqual(
      runs.map(run => agent.repo.getRun(run.id).status),
      [...Array(8).fill('running'), ...Array(5).fill('queued')]
    );
    gates[1].resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(started, [0, 1, 2, 3, 4, 5, 6, 7, 8]);
    assert.equal(agent.controls.size, 8);
  } finally {
    for (const gate of gates) gate.resolve();
    await agent.pump();
  }
  assert.ok(runs.every(run => agent.repo.getRun(run.id).status === 'completed'));
});

test('complete serialized source pages stay bounded with huge metadata and mark a block only after every fragment', async t => {
  const { store, agent } = setup(t, async () => {});
  const saved = source(store, { metadata: { cells: Array(500).fill('长表格单元'.repeat(20)) } });
  const run = agent.repo.createRun({ ontologyId: 'ops', sourceIds: ['doc'], refresh: false });
  const snapshot = store.readSnapshot(saved.snapshotId);
  agent.repo.updateRun(run.id, {
    status: 'running',
    baseRecords: store.snapshot.records,
    sourceVersions: [
      { id: 'doc', title: '资料', snapshotId: saved.snapshotId, blockIds: ['block'], imageIds: [] },
    ],
  });
  let offset = 0,
    pages = 0,
    complete = '';
  do {
    const result = await agent.invoke(run.id, 'read_source', { sourceId: 'doc', offset });
    assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 12000);
    complete += result.items.map(item => item.jsonFragment).join('');
    pages++;
    if (pages === 1)
      assert.deepEqual(agent.repo.readIds(run.id, 'doc', saved.snapshotId, 'block'), []);
    offset = result.nextOffset;
  } while (offset !== null);
  assert.ok(pages > 10);
  assert.deepEqual(JSON.parse(complete), snapshot.blocks[0]);
  assert.deepEqual(agent.repo.readIds(run.id, 'doc', saved.snapshotId, 'block'), ['block']);
});

test('a natural model turn ending resumes automatically and does not reread completed fragments', async t => {
  let turns = 0;
  const { store, agent } = setup(t, async ({ run, tool }) => {
    turns++;
    if (turns === 1) {
      await tool('read_source', { sourceId: 'doc', offset: 0 }, 'read');
      return { text: '本轮读完第一部分' };
    }
    assert.equal(agent.nextWork(run).sources.length, 0);
    return tool('finish', { summary: '本次核对完成', gaps: [] }, 'finish');
  });
  source(store);
  const run = agent.repo.createRun({ ontologyId: 'ops', sourceIds: ['doc'], refresh: false });
  await agent.execute(run);
  assert.equal(turns, 2);
  assert.equal(agent.repo.getRun(run.id).status, 'completed');
  assert.equal(agent.repo.getRun(run.id).turnCount, 2);
});

test('stall and execution budgets retain the same task and its durable progress for continuation', async t => {
  const { store, agent } = setup(t, async () => ({ text: '尚未完成' }), {
    stallLimit: 2,
    turnLimit: 4,
  });
  source(store);
  const run = agent.repo.createRun({ ontologyId: 'ops', refresh: false });
  await agent.execute(run);
  const saved = agent.repo.getRun(run.id);
  assert.equal(saved.status, 'waiting');
  assert.equal(saved.turnCount, 2);
  assert.equal(saved.sourceVersions[0].id, 'doc');
  agent.closed = true;
  await agent.control(run.id, { action: 'continue' });
  assert.equal(agent.repo.getRun(run.id).id, run.id);
  assert.equal(agent.repo.getRun(run.id).status, 'queued');
});

test('unread facts cannot be adopted, reviewed contributions cannot impersonate human approval', async t => {
  let rejected = false;
  const { store, agent } = setup(t, async ({ run, tool }) => {
    const evidence = [
      {
        sourceId: 'doc',
        snapshotId: run.sourceVersions[0].snapshotId,
        blockId: 'block',
        quote: '有据可查的业务规则',
      },
    ];
    const record = {
      id: 'topic',
      kind: 'concept',
      name: '主题',
      ontologyId: 'ops',
      fields: {},
      evidence,
    };
    await assert.rejects(
      tool('submit_changes', { records: [record], reason: '资料明确' }, 'before-read'),
      /先读取/
    );
    rejected = true;
    await tool('read_source', { sourceId: 'doc', offset: 0 }, 'read');
    const result = await tool(
      'submit_changes',
      {
        records: [
          record,
          {
            id: 'fact',
            kind: 'claim',
            ontologyId: 'ops',
            name: '规则',
            objectId: 'topic',
            text: '有据可查的业务规则',
            evidence,
          },
        ],
        reason: '原文明确陈述',
      },
      'after-read'
    );
    assert.equal(result.adoptedIds.length, 2);
    return tool('finish', { summary: '已收录规则', gaps: [] }, 'finish');
  });
  source(store);
  const run = agent.repo.createRun({ ontologyId: 'ops', refresh: false });
  await agent.execute(run);
  assert.equal(rejected, true);
  assert.equal(agent.repo.getRun(run.id).status, 'completed');
  assert.equal(store.summary('ops').count, 1);
  assert.equal(store.snapshot.records.find(record => record.id === 'fact').confirmedAt, undefined);
});

test('incremental context includes nearby blocks without expanding to the entire document', async t => {
  let second = false,
    received;
  const { store, agent } = setup(t, async ({ run, tool }) => {
    received = run.sourceVersions[0].blockIds;
    let offset = 0;
    do {
      const result = await tool('read_source', { sourceId: 'doc', offset });
      offset = result.nextOffset;
    } while (offset !== null);
    return tool('finish', { summary: second ? '核对变化' : '核对首次读取', gaps: [] });
  });
  const snapshot = {
    source: { id: 'doc', coverage: {} },
    blocks: Array.from({ length: 30 }, (_, id) => ({
      id: `block-${id}`,
      type: 'paragraph',
      text: `内容 ${id}`,
    })),
  };
  store.saveSource({ id: 'doc', ontologyId: 'ops', title: '长文档' }, snapshot);
  let run = agent.repo.createRun({ ontologyId: 'ops', refresh: false });
  await agent.execute(run);
  assert.equal(received.length, 30);
  second = true;
  const revised = structuredClone(snapshot);
  revised.blocks[2].text = '更新内容';
  store.saveSource(store.getSource('doc'), revised);
  run = agent.repo.createRun({ ontologyId: 'ops', refresh: false });
  await agent.execute(run);
  assert.ok(received.length <= 9);
  assert.ok(received.includes('block-2'));
  assert.ok(!received.includes('block-29'));
});

test('conflict verification is included in the task result and links to the human decision', async t => {
  const { store, agent } = setup(t, async ({ run, tool }) => {
    await tool('read_source', { sourceId: 'doc' }, 'read');
    const evidence = [
      {
        sourceId: 'doc',
        snapshotId: run.sourceVersions[0].snapshotId,
        blockId: 'block',
        quote: '有据可查的业务规则',
      },
    ];
    await tool(
      'verify_conflict',
      {
        contributionId: 'conflict',
        alternative: {
          id: 'alternative',
          kind: 'claim',
          ontologyId: 'ops',
          name: '对照规则',
          objectId: 'topic',
          text: '不同的规则',
          evidence,
        },
        outcome: 'needs_review',
        reason: '适用时间和范围无法解释分歧',
      },
      'verify'
    );
    await tool('finish', { summary: '双方待人工裁决' }, 'finish');
  });
  const saved = source(store),
    evidence = [
      {
        sourceId: 'doc',
        snapshotId: saved.snapshotId,
        blockId: 'block',
        quote: '有据可查的业务规则',
      },
    ];
  store.mutate({
    action: 'batch',
    operationId: randomUUID(),
    expectedGeneration: store.publication().generation,
    records: [
      { id: 'topic', kind: 'concept', ontologyId: 'ops', name: '主题', fields: {}, evidence },
      {
        id: 'original',
        kind: 'claim',
        ontologyId: 'ops',
        name: '原规则',
        objectId: 'topic',
        text: '有据可查的业务规则',
        evidence,
      },
    ],
  });
  store.submitContribution({
    operationId: 'conflict',
    ontologyId: 'ops',
    kind: 'conflict',
    targetId: 'original',
    summary: '资料发生分歧',
  });
  const run = agent.repo.createRun({ ontologyId: 'ops', refresh: false });
  await agent.execute(run);
  const savedRun = agent.repo.getRun(run.id);
  assert.equal(savedRun.status, 'completed');
  assert.equal(savedRun.changes.length, 1);
  assert.equal(savedRun.changes[0].state, 'pending');
  assert.ok(savedRun.changes[0].proposalId);
  assert.deepEqual(savedRun.changes[0].recordIds, ['original', 'alternative']);
});

test('guide context preserves inline references and opens the current record version', async t => {
  const { store, agent } = setup(t, async () => {});
  const save = record =>
    store.mutate({
      action: 'upsert',
      operationId: randomUUID(),
      expectedGeneration: store.publication().generation,
      record,
    });
  save({ id: 'guide-target', kind: 'concept', ontologyId: 'ops', name: '原条目', body: '第一版' });
  const legacy = save({ id: 'ops', body: '指南旧版', guideRefs: ['guide-target'] });

  const link = '[原条目](knowledge:guide-target)';
  const body = '范围说明'.repeat(60) + '\n\n遇到相关问题时，查阅' + link + '。';
  save({ id: 'ops', body, guideRefs: ['stale-legacy-id'] });
  const run = agent.repo.createRun({ ontologyId: 'ops', refresh: false });
  agent.repo.updateRun(run.id, { status: 'running', baseRecords: store.snapshot.records });
  const guide = (await agent.invoke(run.id, 'read_context', { section: 'guide' })).items[0];
  assert.equal(guide.body, body);
  assert.deepEqual(guide.guideRefs, ['guide-target']);

  save({ id: 'guide-target', name: '当前名称', body: '第二版' });
  const linked = JSON.parse(
    (await agent.invoke(run.id, 'get_record', { id: guide.guideRefs[0] })).jsonFragment
  );
  assert.equal(linked.body, '第二版');
  assert.equal(linked.name, '当前名称');
  assert.throws(
    () => save({ id: 'ops', body: '[失效条目](knowledge:missing)' }),
    /指南引用不在当前本体/
  );

  save({ id: 'ops', body: '已删除引用' });
  assert.deepEqual(store.snapshot.records.find(item => item.id === 'ops').guideRefs, []);
  store.mutate({
    action: 'restore',
    recordId: 'ops',
    commitId: legacy.commitId,
    operationId: randomUUID(),
    expectedGeneration: store.publication().generation,
  });
  assert.deepEqual(store.snapshot.records.find(item => item.id === 'ops').guideRefs, [
    'guide-target',
  ]);
});

test('task entry prefetches the shared Guide and overview and records the delivered version', async t => {
  let delivered = false;
  const { store, agent } = setup(t, async ({ run, prompt, tool }) => {
    assert.ok(prompt.includes('组织分行业和横向'));
    assert.ok(prompt.includes('核对当前知识版本'));
    assert.equal(run.readingContext.mode, 'full');
    const page = await tool('read_context', { section: 'summary' });
    assert.equal(page.items.map(item => item.body).join(''), '## 组织\n\n组织分行业和横向');
    await tool('read_source', { sourceId: 'doc', offset: 0 });
    delivered = true;
    return tool('finish', { summary: '模拟执行器已核对上下文交付' });
  });
  store.mutate({
    action: 'upsert',
    operationId: randomUUID(),
    expectedGeneration: store.publication().generation,
    record: { id: 'ops', body: '核对当前知识版本', overview: '## 组织\n\n组织分行业和横向' },
  });
  source(store);
  const run = agent.repo.createRun({ ontologyId: 'ops', sourceIds: ['doc'], refresh: false });
  await agent.execute(run);
  assert.equal(delivered, true);
  assert.equal(agent.repo.getRun(run.id).status, 'completed');
  assert.equal(agent.repo.getRun(run.id).readingContext.overviewRevision, 1);
});

test('selected knowledge maintenance requires every current record page and rejects unrelated claim changes', async t => {
  const { store, agent } = setup(t, async () => {}),
    saved = source(store);
  const evidence = [
    {
      sourceId: 'doc',
      snapshotId: saved.snapshotId,
      blockId: 'block',
      quote: '有据可查的业务规则',
    },
  ];
  store.mutate({
    action: 'batch',
    operationId: randomUUID(),
    expectedGeneration: store.publication().generation,
    records: [
      { id: 'topic', kind: 'concept', ontologyId: 'ops', name: '主题', fields: {}, evidence },
      {
        id: 'selected',
        kind: 'claim',
        ontologyId: 'ops',
        name: '待核对规则',
        objectId: 'topic',
        text: '有据可查的业务规则。'.repeat(1195),
        evidence,
      },
      {
        id: 'outside',
        kind: 'claim',
        ontologyId: 'ops',
        name: '其他规则',
        objectId: 'topic',
        text: '有据可查的业务规则',
        evidence,
      },
    ],
  });
  const run = agent.repo.createRun({
    ontologyId: 'ops',
    taskType: 'maintenance',
    knowledgeIds: ['selected'],
    knowledgeGeneration: store.publication().generation,
    sourceIds: ['doc'],
    refresh: false,
  });
  store.submitContribution({
    operationId: 'another-claim',
    ontologyId: 'ops',
    kind: 'information',
    targetId: 'outside',
    summary: '请单独核对另一条知识',
  });
  agent.repo.updateRun(run.id, {
    status: 'running',
    baseRecords: store.snapshot.records,
    sourceVersions: [],
  });
  assert.deepEqual(agent.nextWork(agent.repo.getRun(run.id)).knowledgeIds, ['selected']);
  assert.equal(agent.nextWork(agent.repo.getRun(run.id)).inboxPending, 0);
  assert.equal((await agent.invoke(run.id, 'read_context', { section: 'inbox' })).total, 0);
  await assert.rejects(
    agent.invoke(run.id, 'close_suggestion', {
      contributionId: 'another-claim',
      outcome: 'no_change',
      reason: '隔离核对',
    }),
    /选定的核对范围/
  );
  assert.ok(
    agent
      .coverage(agent.repo.getRun(run.id))
      .some(gap => gap.knowledgeId === 'selected' && gap.unread)
  );
  let page = await agent.invoke(run.id, 'get_record', { id: 'selected', offset: 0 });
  assert.ok(page.nextOffset > 0);
  assert.ok(agent.coverage(agent.repo.getRun(run.id)).some(gap => gap.unread));
  while (page.nextOffset !== null)
    page = await agent.invoke(run.id, 'get_record', { id: 'selected', offset: page.nextOffset });
  assert.ok(!agent.coverage(agent.repo.getRun(run.id)).some(gap => gap.knowledgeId === 'selected'));
  await assert.rejects(
    agent.invoke(
      run.id,
      'submit_changes',
      { records: [{ id: 'outside', text: '试图修改未选知识' }], reason: '超出范围测试' },
      'outside-change'
    ),
    /本次选定的核对范围/
  );
  assert.equal(
    store.snapshot.records.find(record => record.id === 'outside').text,
    '有据可查的业务规则'
  );
  store.mutate({
    action: 'upsert',
    operationId: randomUUID(),
    expectedGeneration: store.publication().generation,
    record: { id: 'selected', text: '已更新的业务规则' },
  });
  assert.ok(
    agent
      .coverage(agent.repo.getRun(run.id))
      .some(gap => gap.knowledgeId === 'selected' && gap.unread)
  );
  let last = await agent.invoke(run.id, 'get_record', { id: 'selected' });
  while (last.nextOffset !== null)
    last = await agent.invoke(run.id, 'get_record', { id: 'selected', offset: last.nextOffset });
  assert.equal(
    (await agent.invoke(run.id, 'finish', { summary: '已核对选定知识' })).complete,
    true
  );
  assert.equal(store.contributions('ops').find(c => c.id === 'another-claim').state, 'pending');
});
