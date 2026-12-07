import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startDataService, DataClient } from '../../src/materials/store/data-service.mjs';
import { MaterialMirror } from '../../src/workbench/knowledge/material-mirror.mjs';
import { KnowledgeStore } from '../../src/workbench/knowledge/knowledge-store.mjs';
import { AgentRepository } from '../../src/workbench/agents/agent-store.mjs';
import { OntologySources } from '../../src/workbench/knowledge/ontology-sources.mjs';
import { OntologyExtraction } from '../../src/workbench/knowledge/ontology-extraction.mjs';
import { KnowledgeAgent } from '../../src/workbench/agents/knowledge-agent.mjs';
import {
  assertScopeCurrent,
  frozenGuide,
  scopeTrigger,
  scheduleBusinessUpdates,
} from '../../src/workbench/knowledge/business-scope.mjs';

async function setup(t, { extra = 0 } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'luli-extraction-')),
    service = await startDataService({
      root: join(root, 'shared'),
      codeRoot: process.cwd(),
      automatic: false,
    });
  service.registry.setPolicy({
    kind: 'chat',
    version: 1,
    patch: { range: { from: '2026-10-29T00:00:00+08:00', to: '2026-11-12T00:00:00+08:00' } },
  });
  for (const [id, kind, role] of [
    ['doc', 'document', 'current'],
    ['chat', 'chat', 'current'],
    ['meeting', 'meeting', 'current'],
    ['manual', 'manual', 'current'],
    ['pending', 'meeting', 'pending'],
    ...Array.from({ length: extra }, (_, i) => ['extra' + i, 'document', 'current']),
  ]) {
    const source = {
      id,
      kind,
      title: id === 'manual' ? '手工整理材料' : id,
      url: kind === 'manual' ? '' : 'https://example.larkoffice.com/docx/' + id,
      capturedAt: '2026-11-11T00:00:00Z',
    };
    service.store.saveSource(source, {
      source,
      blocks:
        kind === 'chat'
          ? [
              {
                id: 'm1',
                messageId: 'm1',
                type: 'message',
                messageId: 'm1',
                createdAt: '2026-10-30T00:00:00Z',
                text: '第一时段',
              },
              {
                id: 'm2',
                messageId: 'm2',
                type: 'message',
                messageId: 'm2',
                createdAt: '2026-11-02T00:00:00Z',
                text: '第二时段',
              },
            ]
          : [
              {
                id: 'b',
                type: kind === 'meeting' ? 'transcript' : 'paragraph',
                text: '人工验收的业务原文',
              },
            ],
      media: [],
      people: [],
    });
    service.registry.setSource({ id, version: 0, role }, { actor: 'human' });
  }
  service.store.saveSource({ id: 'empty', kind: 'document', title: '尚未获取' });
  const client = new DataClient({
      url: 'http://127.0.0.1:' + service.port,
      root: service.store.root,
    }),
    mirror = new MaterialMirror(join(root, 'ontology'), client);
  await mirror.refresh();
  const store = new KnowledgeStore(join(root, 'ontology'), { dataAccessor: mirror });
  store.mutate({
    action: 'upsert',
    operationId: 'seed',
    expectedGeneration: store.publication().generation,
    record: {
      id: 'ops',
      kind: 'ontology',
      name: '测试本体',
      body: '已确认的指南',
      constructionMode: 'manual',
    },
  });
  const sources = new OntologySources(store, client),
    agent = { repo: new AgentRepository(store), pump() {} };
  const extraction = new OntologyExtraction(store, sources, agent);
  t.after(async () => {
    store.close();
    await service.close();
  });
  const select = async ids => {
    const page = await extraction.catalog({ ontologyId: 'ops', limit: 100 });
    return {
      ontologyId: 'ops',
      taskType: 'extract',
      expectedGeneration: page.generation,
      requestId: 'task-' + Math.random(),
      instruction: '整理本次资料中的业务规则',
      confirmSourceScope: true,
      force: true,
      materialSelection: ids.map(id => ({
        sourceId: id,
        versionToken: page.items.find(v => v.id === id).versionToken,
      })),
    };
  };
  return { service, mirror, store, sources, agent, extraction, select };
}

test('continuous extraction starts at the approved cursor and grants only positively classified records', async t => {
  const { service, mirror, store, sources } = await setup(t);
  const initial = mirror.state.manifest.cursor;
  const body =
    '## 已纳入业务\n\n- [渠道业务](knowledge:channel-team)\n\n## 其他说明\n[不是业务名单](knowledge:elsewhere)';
  store.mutate({
    action: 'batch',
    operationId: 'scope-guide',
    expectedGeneration: store.publication().generation,
    ontologyId: 'ops',
    records: [
      {
        id: 'channel-team',
        kind: 'concept',
        ontologyId: 'ops',
        name: '渠道业务',
        aliases: ['FSA', 'HSA'],
        fields: { category: '业务' },
        body: '',
      },
      {
        id: 'elsewhere',
        kind: 'concept',
        ontologyId: 'ops',
        name: '文中其他引用',
        fields: {},
        body: '',
      },
      { id: 'ops', body, continuousFrom: initial },
    ],
  });
  const agent = new KnowledgeAgent(store, sources, {
    codeRoot: process.cwd(),
    automatic: false,
    concurrency: 2,
    executor: async ({ run, tool }) => {
      const id = run.sourceIds[0];
      await assert.rejects(
        tool('record_business_scope', { businessIds: [], reason: '未读' }),
        /先核对/
      );
      const source = await tool('read_source', { sourceId: id });
      const related = !source.items.some(item => item.jsonFragment.includes('办公室'));
      await tool('record_business_scope', {
        businessIds: related ? ['channel-team'] : [],
        reason: '已阅读实际业务安排',
      });
      if (!related)
        await assert.rejects(
          tool('submit_changes', { records: [], reason: '无关材料' }),
          /实际涉及/
        );
      await tool('finish', {
        summary: related ? '已核对渠道原文' : '工作场地通知',
        sourceCoverage: [{ sourceId: id, summary: '已核对这一段' }],
      });
    },
  });
  const add = (id, text, at) => {
    const source = {
      id,
      kind: 'document',
      title: id,
      url: 'https://example.larkoffice.com/docx/' + id,
      capturedAt: at,
    };
    const previous = service.store.getSource(id);
    const saved = service.store.saveSource(source, {
      source,
      blocks: [{ id: 'b', type: 'paragraph', text }],
      media: [],
      people: [],
    });
    if (!previous)
      service.registry.setSource({ id, version: 0, role: 'current' }, { actor: 'human' });
    return saved.snapshotId;
  };
  assert.deepEqual(
    frozenGuide(store, 'ops').businesses.map(b => b.id),
    ['channel-team']
  );
  add('channel-fsa', '仅 FSA 的渠道会议', '2026-11-20T00:00:00Z');
  await sources.synchronize();
  await scheduleBusinessUpdates(agent); // First tick may be after an arrival, including a restart.
  assert.deepEqual(
    agent.repo.listRuns().map(r => r.sourceIds[0]),
    ['channel-fsa']
  );
  const later = add('channel-fsa', 'FSA 渠道会议通过了新安排', '2026-11-21T00:00:00Z');
  const outside = add('office', '办公室场地检修', '2026-11-21T01:00:00Z');
  await sources.synchronize();
  await scheduleBusinessUpdates(agent);
  await scheduleBusinessUpdates(agent);
  assert.equal(agent.repo.listRuns().length, 3);
  const first = agent.repo.nextRun();
  assert.equal(first.sourceIds[0], 'channel-fsa');
  agent.repo.updateRun(first.id, { status: 'reading' });
  assert.equal(agent.repo.nextRun().sourceIds[0], 'office');
  agent.repo.updateRun(first.id, { status: 'interrupted' });
  new AgentRepository(store);
  assert.equal(agent.repo.getRun(first.id).status, 'queued');
  await agent.pump();
  const runs = agent.repo.listRuns();
  assert.ok(
    runs.every(
      r => r.status === 'completed' && r.trigger === scopeTrigger && r.guideSnapshot.body === body
    ),
    JSON.stringify(runs.map(r => [r.status, r.error, r.phase]))
  );
  assert.equal(store.materialRelations.linked('ops', 'channel-fsa', later), true);
  assert.equal(store.materialRelations.linked('ops', 'office', outside), false);
  assert.equal(runs.find(r => r.sourceIds[0] === 'office').businessMatch.ids.length, 0);
  assert.equal(agent.repo.sourceState('ops', 'office'), undefined);
  await scheduleBusinessUpdates(agent);
  assert.equal(agent.repo.listRuns().length, 3);
  const positive = runs.find(r => r.materialSelection[0].snapshotId === later);
  store.materialRelations.set('ops', 'channel-fsa', later, false);
  assert.throws(() => assertScopeCurrent(store, positive), /已移出/);
  store.mutate({
    action: 'upsert',
    operationId: 'adjust-guide',
    expectedGeneration: store.publication().generation,
    record: { id: 'ops', body: body + '\n本轮范围已调整。' },
  });
  assert.equal(
    store.readContext('ops', { section: 'guide' }, positive.guideSnapshot).items[0].body,
    body
  );
  assert.throws(() => assertScopeCurrent(store, first), /指南已调整/);
});

test('picker lists four types without ontology links, includes disabled reasons and paginates', async t => {
  const { store, extraction } = await setup(t, { extra: 22 });
  assert.equal(store.sources('ops').length, 0);
  const first = await extraction.catalog({ ontologyId: 'ops', limit: 20 }),
    second = await extraction.catalog({ ontologyId: 'ops', offset: first.nextOffset, limit: 20 });
  assert.deepEqual(Object.keys(first.counts), ['document', 'chat', 'meeting', 'manual']);
  assert.equal(first.counts.manual, 1);
  assert.equal(first.counts.meeting, 2);
  assert.equal(first.total, 28);
  assert.equal(new Set([...first.items, ...second.items].map(v => v.id)).size, 28);
  const all = [...first.items, ...second.items];
  assert.ok(all.find(v => v.id === 'manual').eligible);
  assert.match(all.find(v => v.id === 'pending').reason, /来源用途待确认/);
  assert.equal(all.find(v => v.id === 'pending').eligible, false);
  assert.equal(all.find(v => v.id === 'empty').eligible, false);
  assert.equal(
    (await extraction.catalog({ ontologyId: 'ops', kind: 'manual', q: '手工' })).items[0].id,
    'manual'
  );
});

test('a newly created ontology can pick and queue allowed materials with a legacy Agent configuration', async t => {
  const { agent, extraction, store } = await setup(t);
  agent.repo.saveDefinition({
    expectedVersion: 1,
    scope: { ontologyIds: ['ops'], sourceIds: ['doc'] },
  });
  store.mutate({
    action: 'upsert',
    operationId: 'new-ontology',
    expectedGeneration: store.publication().generation,
    record: { id: 'new', kind: 'ontology', name: '新本体', constructionMode: 'manual' },
  });
  const page = await extraction.catalog({ ontologyId: 'new', records: 'all' });
  const selected = page.items.find(item => item.sourceId === 'doc');
  assert.ok(selected.eligible);
  assert.equal(page.items.find(item => item.sourceId === 'meeting').eligible, false);
  const run = await extraction.create({
    ontologyId: 'new',
    taskType: 'extract',
    instruction: '提炼所选资料',
    expectedGeneration: page.generation,
    requestId: 'extract-for-new',
    confirmSourceScope: true,
    materialSelection: [
      {
        sourceId: selected.sourceId,
        snapshotId: selected.snapshotId,
        versionToken: selected.versionToken,
      },
    ],
  });
  assert.equal(run.ontologyId, 'new');
  assert.deepEqual(run.sourceIds, ['doc']);
  assert.equal(store.hasSource('ops', 'doc'), false);
});

test('mixed task atomically grants only selected sources, freezes input and stays unpublished; retries reuse task', async t => {
  const { store, service, extraction, select } = await setup(t),
    input = await select(['doc', 'chat', 'meeting', 'manual']);
  const generation = store.publication().generation,
    run = await extraction.create(input);
  assert.equal(run.status, 'queued');
  assert.equal(run.refresh, false);
  assert.deepEqual(run.sourceIds, ['chat', 'doc', 'manual', 'meeting']);
  assert.equal(run.materialManifest.sources.length, 4);
  assert.equal(store.sources('ops').length, 4);
  assert.equal(store.hasSource('ops', 'pending'), false);
  assert.equal(
    store.snapshot.records.some(v => v.kind === 'claim'),
    false
  );
  assert.equal(store.publication().generation, generation);
  const current = service.store.getSource('doc');
  service.store.saveSource(
    { ...current, capturedAt: '2026-11-12T01:00:00Z' },
    { source: current, blocks: [{ id: 'new', text: '后续修改' }], people: [], media: [] }
  );
  assert.equal((await extraction.create(input)).id, run.id);
  assert.equal(run.materialManifest.versions.find(v => v.sourceId === 'doc').blockIds[0], 'b');
  await assert.rejects(
    () => extraction.create({ ...input, instruction: '换一个选题' }),
    /操作编号已用于不同/
  );
  assert.equal(store.db.prepare('SELECT COUNT(*) n FROM agent_runs').get().n, 1);
});

test('chat task narrows exact message blocks without replacing global scope or collection progress', async t => {
  const { store, mirror, service, sources, agent, extraction, select } = await setup(t),
    input = await select(['chat']);
  input.materialSelection[0].range = {
    from: '2026-10-29T00:00:00+08:00',
    to: '2026-11-01T00:00:00+08:00',
  };
  const global = mirror.state.manifest.id,
    sourceCount = mirror.sources().length,
    run = await extraction.create(input);
  assert.equal(mirror.state.manifest.id, global);
  assert.equal(mirror.sources().length, sourceCount);
  assert.deepEqual(
    run.materialManifest.versions.flatMap(v => v.blockIds),
    ['m1']
  );
  const frozen = await sources.freeze(run, ['chat']);
  assert.deepEqual(
    frozen.versions.flatMap(v => v.blockIds),
    ['m1']
  );
  const reader = new KnowledgeAgent(store, sources, { codeRoot: process.cwd(), automatic: false });
  const versions = await reader.freezeMaterials(run, store.sources('ops'), []);
  assert.deepEqual(
    versions.flatMap(v => v.blockIds),
    ['m1']
  );
  reader.repo.updateRun(run.id, { sourceVersions: versions });
  assert.equal(
    service.store.db.prepare('SELECT COUNT(*) n FROM scoped_collection_tasks').get().n,
    0
  );
  assert.equal(
    agent.repo.getRun(run.id).materialSelection[0].range.to,
    input.materialSelection[0].range.to
  );
  for (const range of [
    { from: '2026-10-01T00:00:00Z', to: '2026-11-01T00:00:00Z' },
    { from: '2026-11-03T00:00:00Z', to: '2026-11-04T00:00:00Z' },
    { from: 'bad', to: 'bad' },
  ])
    await assert.rejects(
      () =>
        extraction.create({
          ...input,
          requestId: 'bad-' + Math.random(),
          materialSelection: [{ ...input.materialSelection[0], range }],
        }),
      /不能超出|没有已获取|无效/
    );
});

test('stale, unconfirmed, empty, unknown and pending selections fail without widening scope', async t => {
  const { store, service, extraction, select } = await setup(t),
    input = await select(['doc']);
  await assert.rejects(
    () => extraction.create({ ...input, confirmSourceScope: false }),
    /明确选择/
  );
  await assert.rejects(() => extraction.create({ ...input, materialSelection: [] }), /明确选择/);
  await assert.rejects(
    () =>
      extraction.create({
        ...input,
        materialSelection: [{ sourceId: 'unknown', versionToken: 'fake' }],
      }),
    /范围/
  );
  const pending = await select(['pending']);
  pending.materialSelection[0].versionToken = 'disabled-version';
  await assert.rejects(() => extraction.create(pending), /来源用途待确认/);
  const source = service.store.getSource('doc');
  service.store.saveSource(
    { ...source, capturedAt: '2026-11-12T01:00:00Z' },
    { source, blocks: [{ id: 'new', text: '新版本' }], media: [], people: [] }
  );
  await assert.rejects(() => extraction.create(input), /版本或可用范围已变化.*「[^」]+」/);
  assert.equal(store.sources('ops').length, 0);
  assert.equal(store.db.prepare('SELECT COUNT(*) n FROM agent_runs').get().n, 0);
});

test('queuing failure rolls back source grants and receipt so the same request can recover', async t => {
  const { store, agent, extraction, select } = await setup(t),
    input = await select(['manual']),
    create = agent.repo.createRun.bind(agent.repo);
  agent.repo.createRun = () => {
    throw Error('injected queue failure');
  };
  await assert.rejects(() => extraction.create(input), /queue failure/);
  assert.equal(store.sources('ops').length, 0);
  assert.equal(store.db.prepare('SELECT COUNT(*) n FROM agent_runs').get().n, 0);
  agent.repo.createRun = create;
  assert.equal((await extraction.create(input)).status, 'queued');
  assert.equal(store.sources('ops').length, 1);
});

test('revoking a selected chat window blocks frozen input before the model can read it', async t => {
  const { service, sources, extraction, select } = await setup(t),
    input = await select(['chat']);
  const run = await extraction.create(input);
  const policy = service.registry.policy('chat');
  service.registry.setPolicy({
    kind: 'chat',
    version: policy.version,
    patch: { range: { from: '2026-11-01T00:00:00Z', to: '2026-11-12T00:00:00+08:00' } },
  });
  await assert.rejects(() => sources.freeze(run, ['chat']), /时间范围已变化/);
});

test('model reading tools cannot escape frozen chat blocks or images with all=true or another image ID', async t => {
  const { store, service, sources, extraction, select } = await setup(t),
    chat = service.store.getSource('chat'),
    snapshot = service.store.readSnapshot(chat.snapshotId);
  service.store.saveSource(
    { ...chat, capturedAt: '2026-11-12T01:00:00Z' },
    {
      ...snapshot,
      media: [
        {
          id: 'outside-image',
          type: 'image',
          mime: 'image/png',
          messageId: 'm2',
          asset: 'a'.repeat(64) + '.png',
        },
      ],
    }
  );
  const input = await select(['chat']);
  input.materialSelection[0].range = {
    from: '2026-10-29T00:00:00+08:00',
    to: '2026-11-01T00:00:00+08:00',
  };
  const run = await extraction.create(input),
    reader = new KnowledgeAgent(store, sources, { codeRoot: process.cwd(), automatic: false });
  const versions = await reader.freezeMaterials(run, store.sources('ops'), []);
  reader.repo.updateRun(run.id, {
    status: 'running',
    sourceVersions: versions,
    baseRecords: store.snapshot.records,
  });
  const page = await reader.invoke(run.id, 'read_source', { sourceId: 'chat', all: true });
  assert.equal(page.total, 1);
  assert.equal(page.range, 'frozen_selection');
  assert.ok(page.items.every(item => item.blockId === 'm1'));
  assert.equal((await reader.invoke(run.id, 'read_images', { sourceId: 'chat' })).total, 0);
  await assert.rejects(
    () => reader.invoke(run.id, 'read_image', { sourceId: 'chat', mediaId: 'outside-image' }),
    /不在本次冻结/
  );
});

test('maintenance selection reaches the queued run and invalid knowledge rolls back material links', async t => {
  const { store, extraction, select } = await setup(t);
  store.publish([
    ...store.snapshot.records,
    { id: 'knowledge-a', kind: 'claim', ontologyId: 'ops', name: '已发布知识', text: '原有表述' },
  ]);
  const input = {
    ...(await select(['doc'])),
    taskType: 'maintenance',
    knowledgeIds: ['knowledge-a'],
    knowledgeGeneration: store.publication().generation,
  };
  const run = await extraction.create(input);
  assert.deepEqual(run.knowledgeIds, ['knowledge-a']);
  assert.equal(run.knowledgeTargets[0].name, '已发布知识');
  const invalid = {
    ...(await select(['manual'])),
    taskType: 'maintenance',
    knowledgeIds: ['missing'],
    knowledgeGeneration: store.publication().generation,
  };
  await assert.rejects(() => extraction.create(invalid), /知识不在当前本体/);
  assert.equal(store.hasSource('ops', 'manual'), false);
  assert.equal((await extraction.create(input)).id, run.id);
});

test('saved records link independently and revocation reconciles evidence, proposals and overview for one ontology', async t => {
  const { service, store, extraction, agent } = await setup(t);
  const knowledge = input =>
    store.mutate(
      {
        ...input,
        operationId: crypto.randomUUID(),
        expectedGeneration: store.publication().generation,
      },
      { actor: 'human' }
    );
  knowledge({
    action: 'upsert',
    record: { id: 'other', kind: 'ontology', name: '另一本体', constructionMode: 'manual' },
  });
  const catalog = await extraction.catalog({ ontologyId: 'ops', records: 'all', limit: 100 });
  const doc = catalog.items.find(i => i.sourceId === 'doc'),
    meeting = catalog.items.find(i => i.sourceId === 'meeting');
  const details = () => store.materialRelations.detail('doc', doc.snapshotId).items;
  const set = (mode, ontologyIds, record = doc, extra = {}) =>
    store.mutate(
      {
        action: 'setMaterialRelations',
        mode,
        ontologyIds,
        sourceId: record.sourceId,
        snapshotId: record.snapshotId,
        expectedGeneration: store.publication().generation,
        operationId: crypto.randomUUID(),
        ...(mode === 'unlink'
          ? { impactStamp: details().find(o => o.id === ontologyIds[0]).stamp }
          : {}),
        ...extra,
      },
      {
        actor: 'human',
        materialRecord: true,
        queueOverview: ontologyId =>
          agent.repo.createRun({
            ontologyId,
            taskType: 'overview',
            overviewRepair: true,
            sourceIds: [],
          }).id,
      }
    );
  set('link', ['ops', 'other']);
  set('link', ['ops'], meeting);
  assert.equal(store.db.prepare('SELECT COUNT(*) n FROM agent_runs').get().n, 0);
  const selected = { sourceId: 'doc', snapshotId: doc.snapshotId, versionToken: doc.versionToken };
  const task = () =>
    extraction.create({
      ontologyId: 'ops',
      requestId: crypto.randomUUID(),
      taskType: 'extract',
      expectedGeneration: store.publication().generation,
      materialSelection: [selected],
      confirmSourceScope: true,
      instruction: '核对材料中的表述',
    });
  const first = await task(),
    stale = details().find(o => o.id === 'ops').stamp,
    second = await task();
  assert.notEqual(first.id, second.id);
  assert.throws(() => set('unlink', ['ops'], doc, { impactStamp: stale }), /重新打开/);
  const ref = { ...selected, blockId: 'b', quote: '人工验收的业务原文' };
  delete ref.versionToken;
  const otherRef = {
    sourceId: 'meeting',
    snapshotId: meeting.snapshotId,
    blockId: 'b',
    quote: ref.quote,
  };
  knowledge({
    action: 'batch',
    records: ['ops', 'other'].map(ontologyId => ({
      id: 'topic-' + ontologyId,
      ontologyId,
      kind: 'concept',
      name: '测试口径',
      fields: {},
    })),
  });
  const claim = (id, ontologyId, text, evidence) => ({
    kind: 'claim',
    id,
    name: id,
    ontologyId,
    objectId: 'topic-' + ontologyId,
    text,
    evidence,
  });
  knowledge({
    action: 'batch',
    records: [
      claim('single', 'ops', '仅此纪要有依据', [ref]),
      claim('shared', 'ops', ref.quote, [ref, otherRef]),
      claim('partial', 'ops', '需要两份依据说明', [ref, otherRef]),
      claim('elsewhere', 'other', '其他本体的知识', [ref]),
    ],
  });
  knowledge({
    action: 'upsert',
    record: {
      id: 'ops',
      overview:
        '保留这一段。\n\n[单一依据](knowledge:single)\n\n[直接引用](#source=doc&snapshot=' +
        doc.snapshotId +
        ')',
    },
  });
  const records = () => store.snapshot.records;
  const reader = new KnowledgeAgent(store, {}, { codeRoot: process.cwd(), automatic: false });
  assert.deepEqual(
    reader.distinctMaterialChanges(first, [claim('different-id', 'ops', '仅此纪要有依据', [ref])]),
    []
  );
  const stored = {
    id: 'pending-material',
    type: 'change',
    runId: first.id,
    records: [claim('pending-fact', 'ops', '候选', [ref])],
  };
  store.db
    .prepare('INSERT INTO proposals(id,ontology,state,payload,updated_at) VALUES(?,?,?,?,?)')
    .run(stored.id, 'ops', 'pending', JSON.stringify(stored), 'today');
  const receipt = set('unlink', ['ops']);
  assert.ok(receipt.overviewRunId);
  assert.equal(receipt.sections, 2);
  assert.deepEqual(new Set(receipt.stopped), new Set([first.id, second.id]));
  assert.equal(
    store.db.prepare('SELECT state FROM proposals WHERE id=?').get(stored.id).state,
    'superseded'
  );
  assert.equal(records().find(r => r.id === 'single').state, 'withdrawn');
  assert.deepEqual(records().find(r => r.id === 'single').evidence, []);
  assert.equal(records().find(r => r.id === 'shared').state, 'adopted');
  assert.equal(records().find(r => r.id === 'shared').evidence.length, 1);
  assert.equal(records().find(r => r.id === 'partial').state, 'withdrawn');
  assert.ok(
    store
      .contributions('ops')
      .some(v => v.targetId === 'partial' || v.submitted?.targetId === 'partial')
  );
  assert.equal(records().find(r => r.id === 'elsewhere').state, 'adopted');
  assert.match(store.overviewDocument('ops').body, /保留这一段/);
  assert.equal(store.overviewDocument('ops').stale, true);
  const affectedOntology = records().find(r => r.id === 'ops');
  assert.doesNotThrow(() =>
    store.materialRelations.checkOverviewRepair(affectedOntology, '保留这一段。')
  );
  assert.throws(
    () => store.materialRelations.checkOverviewRepair(affectedOntology, '删掉无关内容。'),
    /保留其他段落/
  );
  assert.throws(
    () =>
      store.materialRelations.checkOverviewRepair(
        affectedOntology,
        '保留这一段。\n\n[旧结论](knowledge:single)'
      ),
    /已失效/
  );
  assert.equal(details().find(o => o.id === 'other').linked, true);
  assert.equal(details().find(o => o.id === 'ops').linked, false);
  set('link', ['ops']);
  assert.equal(records().find(r => r.id === 'single').state, 'withdrawn');
  assert.equal(agent.repo.getRun(first.id).status, 'stopped');
  assert.ok(agent.repo.getRun(first.id).revokedMaterial);
  assert.equal(service.store.readSnapshot(doc.snapshotId).blocks[0].text, ref.quote);
});

test('two saved windows of one group keep distinct ranges and record identities throughout selection', async t => {
  const { service, store, extraction, sources } = await setup(t),
    source = service.store.getSource('chat'),
    old = source.snapshotId;
  service.store.saveSource(
    { ...source, capturedAt: '2026-11-08T00:00:00Z' },
    {
      source: {
        id: 'chat',
        coverage: { actualWindow: { from: '2026-11-06T00:00:00Z', to: '2026-11-07T00:00:00Z' } },
      },
      blocks: [
        {
          id: 'third',
          messageId: 'third',
          type: 'message',
          createdAt: String(Date.parse('2026-11-06T12:00:00Z') / 1000),
          text: '第三时段',
        },
      ],
    }
  );
  const rows = (await extraction.catalog({ ontologyId: 'ops', kind: 'chat', records: 'all' }))
    .items;
  assert.equal(rows.length, 2);
  const submit = items =>
    extraction.create({
      ontologyId: 'ops',
      requestId: crypto.randomUUID(),
      expectedGeneration: store.publication().generation,
      materialSelection: items.map(r => ({
        sourceId: r.sourceId,
        snapshotId: r.snapshotId,
        versionToken: r.versionToken,
      })),
      confirmSourceScope: true,
      instruction: '按记录核对',
    });
  const older = rows.find(r => r.snapshotId === old),
    newer = rows.find(r => r.snapshotId !== old);
  assert.equal(older.messages, 2);
  assert.equal(newer.messages, 1);
  const run = await submit([newer]);
  assert.equal(store.materialRelations.linked('ops', 'chat', old), false);
  assert.deepEqual(
    (await sources.freeze(run, ['chat'])).versions.map(v => v.blockIds),
    [['third']]
  );
  const both = await submit(rows);
  assert.equal(both.materialManifest.versions.length, 2);
  assert.deepEqual(
    new Set(both.materialManifest.versions.flatMap(v => v.blockIds)),
    new Set(['m1', 'm2', 'third'])
  );
  await assert.rejects(() => submit([{ ...older, versionToken: 'obsolete' }]), /版本或可用范围/);
});

test('exact lookup keeps searchable meeting status, current summaries and explicit selection failures', async t => {
  const { service, extraction, store } = await setup(t);
  const query = options => extraction.catalog({ ontologyId: 'ops', records: 'all', ...options });
  const doc = service.store.getSource('doc');
  service.catalog.derivations.saveSummary({
    operationId: 'paper-summary',
    id: 'doc',
    snapshotId: doc.snapshotId,
    summary: '验收摘要',
    evidence: [{ blockId: 'b', quote: '业务原文' }],
  });
  const baseline = service.catalog.list({ usage: 'all', records: 'all', lite: true, limit: 100 });
  for (const q of ['unknown', 'doc 验收摘要', '业务原文']) {
    const page = await query({ q });
    assert.deepEqual(
      page.items.map(i => i.id),
      baseline.items
        .filter(m => (m.title + ' ' + (m.summary || '')).toLowerCase().includes(q))
        .map(m => m.recordId)
    );
  }
  const rows = (await query({ ids: baseline.items.map(r => r.recordId) })).items;
  const selected = rows.find(m => m.sourceId === 'doc'),
    other = rows.find(m => m.sourceId === 'meeting');
  const pick = row => ({
    sourceId: row.sourceId,
    snapshotId: row.snapshotId,
    versionToken: row.versionToken,
  });
  const input = {
    ontologyId: 'ops',
    instruction: '核对指定版本',
    expectedGeneration: store.publication().generation,
    requestId: 'exact-retry',
    materialSelection: [pick(selected)],
    confirmSourceScope: true,
  };
  await assert.rejects(
    extraction.create({
      ...input,
      materialSelection: [{ ...pick(selected), snapshotId: other.snapshotId }],
    }),
    /当前允许的范围/
  );
  await assert.rejects(
    extraction.create({
      ...input,
      materialSelection: [{ ...pick(selected), versionToken: 'stale' }],
    }),
    /版本或可用范围/
  );
  assert.equal(store.hasSource('ops', 'doc'), false);
  const created = await extraction.create(input);
  assert.equal((await extraction.create(input)).id, created.id);
  service.registry.decide(
    {
      id: 'doc',
      snapshotId: selected.snapshotId,
      version: 0,
      mode: 'retained',
      reason: '本条仅保留原文',
    },
    { actor: 'human' }
  );
  const held = (await query({ ids: [selected.id] })).items[0];
  assert.equal(held.eligible, false);
  assert.match(held.reason, /确认该记录可用/);
  await assert.rejects(
    extraction.create({ ...input, requestId: 'exact-after-withdrawal' }),
    /确认该记录可用/
  );
});
