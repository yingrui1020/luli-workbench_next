import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ContactDirectory } from '../../src/people/contact-directory.mjs';
import { AppError } from '../../src/shared/storage-utils.mjs';
import { DataStore } from '../../src/materials/store/data-store.mjs';
import { SourceRegistry } from '../../src/materials/store/source-registry.mjs';
import { PeopleStore } from '../../src/people/people-store.mjs';
import { OrganizationDirectory } from '../../src/people/organization-directory.mjs';
import { CollectionPipeline } from '../../src/materials/sync/collection-pipeline.mjs';
import { MaterialConsumer } from '../../src/materials/store/material-consumer.mjs';
import { MaterialCatalog } from '../../src/materials/catalog/material-catalog.mjs';
import { MaterialLibrary } from '../../src/materials/store/material-library.mjs';
import { runMetadata } from '../../src/materials/store/source-preview.mjs';
import { startDataService } from '../../src/materials/store/data-service.mjs';
import { KnowledgeStore } from '../../src/workbench/knowledge/knowledge-store.mjs';
import { AgentRepository } from '../../src/workbench/agents/agent-store.mjs';
import { ProjectStore } from '../../src/workbench/projects/project-store.mjs';
import { homeOverview } from '../../src/workbench/queries/home-overview.mjs';

const accountA = {
  provider: 'feishu',
  tenant: 'example.feishu.cn',
  scope: 'lark-app:cli_test',
  openId: 'ou_avatar_missing_1',
};
const accountB = {
  provider: 'feishu',
  tenant: 'example.feishu.cn',
  scope: 'lark-app:cli_test',
  openId: 'ou_avatar_ok_2',
};
const pngBytes = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=',
  'base64'
);
const validImage = { mime: 'image/png', data: pngBytes.toString('base64') };

test('avatar persistent disk negative cache suppresses repeated lookups across restarts and updates hasAvatar', async t => {
  const cacheDir = mkdtempSync(join(tmpdir(), 'luli-avatar-neg-'));
  t.after(() => rmSync(cacheDir, { recursive: true, force: true }));

  let calls = 0;
  const dir1 = new ContactDirectory(process.cwd(), {
    cacheDir,
    avatarReader: async accounts => {
      calls++;
      if (accounts[0].openId === accountA.openId) throw new AppError('飞书未返回此账号的头像', 404);
      return validImage;
    },
  });

  // Eligible unprobed account starts as true; ineligible is false
  assert.equal(dir1.hasAvatar([]), false);
  assert.equal(
    dir1.hasAvatar([{ provider: 'other', tenant: 't', scope: 's', openId: 'ou_1' }]),
    false
  );
  assert.equal(dir1.hasAvatar([accountA]), true);

  // First lookup 404s and persists negative cache on disk
  await assert.rejects(dir1.avatar([accountA]), err => err.status === 404);
  assert.equal(calls, 1);
  assert.equal(dir1.hasAvatar([accountA]), false);

  // Second lookup (even for large size) hits negative cache without invoking reader
  await assert.rejects(dir1.avatar([accountA], { size: 'large' }), err => err.status === 404);
  assert.equal(calls, 1);

  // Positive lookup caches image on disk
  const img = await dir1.avatar([accountB]);
  assert.equal(img.mime, 'image/png');
  assert.equal(calls, 2);
  assert.equal(dir1.hasAvatar([accountB]), true);

  // Simulate server restart: new instance reading same cacheDir
  let calls2 = 0;
  const dir2 = new ContactDirectory(process.cwd(), {
    cacheDir,
    avatarReader: async () => {
      calls2++;
      return validImage;
    },
  });
  assert.equal(dir2.hasAvatar([accountA]), false);
  assert.equal(dir2.hasAvatar([accountB]), true);
  await assert.rejects(dir2.avatar([accountA]), err => err.status === 404);
  const img2 = await dir2.avatar([accountB]);
  assert.equal(img2.mime, 'image/png');
  assert.equal(calls2, 0);
});

test('data-service avatar HTTP returns public max-age=3600 on 404 and long max-age on 200', async t => {
  const root = mkdtempSync(join(tmpdir(), 'luli-avatar-http-'));
  const service = await startDataService({
    root,
    automatic: false,
    contactDirectoryOptions: {
      avatarReader: async accounts => {
        if (accounts[0].openId === accountA.openId) throw new AppError('无头像', 404);
        return validImage;
      },
    },
  });
  t.after(async () => {
    await service.close();
    rmSync(root, { recursive: true, force: true });
  });

  const missingPerson = service.people.command(
    { operationId: 'op-a', action: 'create', name: '甲', accounts: [accountA] },
    { actor: 'human' }
  );
  const okPerson = service.people.command(
    { operationId: 'op-b', action: 'create', name: '乙', accounts: [accountB] },
    { actor: 'human' }
  );

  const base = `http://127.0.0.1:${service.port}`;
  const res404 = await fetch(`${base}/materials/api/people/avatar?id=${missingPerson.id}`);
  assert.equal(res404.status, 404);
  assert.equal(res404.headers.get('cache-control'), 'public, max-age=3600');

  const res200 = await fetch(`${base}/materials/api/people/avatar?id=${okPerson.id}`);
  assert.equal(res200.status, 200);
  assert.match(res200.headers.get('cache-control') || '', /max-age=86400/);

  // After 404 negative cache, /materials/api/people exposes hasAvatar: false for missingPerson and true for okPerson
  const listRes = await (await fetch(`${base}/materials/api/people`)).json();
  const rowA = listRes.items.find(p => p.id === missingPerson.id);
  const rowB = listRes.items.find(p => p.id === okPerson.id);
  assert.equal(rowA.hasAvatar, false);
  assert.equal(rowB.hasAvatar, true);
});

test('CollectionPipeline.summaryView omits items[] and provides targetSummary and step1 counts', t => {
  const root = mkdtempSync(join(tmpdir(), 'luli-pipeline-summary-'));
  const store = new DataStore(root);
  const registry = new SourceRegistry(store);
  const people = new PeopleStore(store);
  const pipeline = new CollectionPipeline(store, { registry, people, automatic: false });
  t.after(async () => {
    await pipeline.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  const s1 = registry.register({
    kind: 'document',
    title: '大促主文档',
    url: 'https://example.feishu.cn/docx/doc1',
  }).source;
  const s2 = registry.register({
    kind: 'document',
    title: '排期表',
    url: 'https://example.feishu.cn/docx/doc2',
  }).source;
  const s3 = registry.register({
    kind: 'document',
    title: '复盘纪要',
    url: 'https://example.feishu.cn/docx/doc3',
  }).source;

  const task = pipeline.create({
    requestId: 'req-summary-1',
    sourceIds: [s1.id, s2.id, s3.id],
    reason: '手动获取',
  });
  const list = pipeline.list({ limit: 20 });
  assert.equal(list.total, 1);
  const item = list.items[0];
  assert.equal(item.id, task.id);
  assert.equal('items' in item, false);
  assert.equal(item.targetCount, 3);
  assert.deepEqual(new Set(item.targetTitles), new Set(['大促主文档', '复盘纪要', '排期表']));
  assert.equal(item.targetSummary, `${item.targetTitles.slice(0, 2).join('、')} 等 3 项`);
  assert.equal(item.summary.sources, 3);
  assert.equal(item.step1.scope, '3 个来源');

  // Detail still includes full items[]
  const detail = pipeline.detail(task.id);
  assert.equal(Array.isArray(detail.items), true);
  assert.equal(detail.items.length, 3);
  assert.equal(detail.targetSummary, item.targetSummary);
});

test('PeopleStore indexed appearances/history and OrganizationDirectory single-call company view', t => {
  const root = mkdtempSync(join(tmpdir(), 'luli-people-idx-'));
  const store = new DataStore(root);
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const registry = new SourceRegistry(store);
  const people = new PeopleStore(store);
  const orgDirectory = new OrganizationDirectory(store, { people, registry });

  const person = people.command(
    { operationId: 'op-p1', action: 'create', name: '张三', accounts: [accountB] },
    { actor: 'human' }
  );
  const src = registry.register({
    kind: 'document',
    title: '协作方案',
    url: 'https://example.feishu.cn/docx/p1',
  }).source;
  const saved = store.saveSource(src, {
    source: {
      id: src.id,
      kind: 'document',
      title: '协作方案',
      identityContext: { provider: 'feishu', tenant: accountB.tenant, scope: accountB.scope },
    },
    blocks: [{ id: 'b1', type: 'paragraph', text: '测试' }],
    people: [{ openId: accountB.openId, aliases: ['张三'] }],
  });
  people.observe(src.id, saved.snapshotId);

  const detail = people.detail(person.id);
  assert.equal(detail.person.hasAvatar, true);
  assert.equal(detail.appearances.length, 1);
  assert.equal(detail.appearances[0].sourceId, src.id);
  assert.equal(detail.history.length, 1);

  // Single-call company org directory auto-selects first company book and includes organizations
  const createdBook = orgDirectory.command({
    action: 'create',
    type: 'company',
    name: '核心业务部',
    createRoot: true,
    operationId: 'op-book-1',
  });
  const oneCall = orgDirectory.view({ type: 'company', pending: 'count' });
  assert.equal(oneCall.book.id, createdBook.bookId);
  assert.equal(Array.isArray(oneCall.items), true);
  assert.equal(Array.isArray(oneCall.organizations), true);
  assert.equal(oneCall.organizations.length, 1);
});

test('KnowledgeStore section=structure, slim knowledge/graph, and MaterialRelations.referenceCount', t => {
  const root = mkdtempSync(join(tmpdir(), 'luli-kb-perf-'));
  const store = new KnowledgeStore(root);
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  const structure = store.workspacePage('ops', 'structure');
  assert.ok(Array.isArray(structure.objectTypes));
  assert.ok(Array.isArray(structure.knowledgeTypes));
  assert.ok(Array.isArray(structure.relationRules));
  assert.ok(Array.isArray(structure.ontologies));
  assert.equal(structure.claims.length, 0);
  assert.ok(structure.records.every(r => r.kind === 'ontology' || r.kind === 'type'));
  assert.ok(Buffer.byteLength(JSON.stringify(structure)) < 25_000);

  const slimKnowledge = store.workspacePage('ops', 'knowledge', null, '', {
    slim: true,
    limit: 10,
  });
  assert.equal(slimKnowledge.slim, true);
  assert.equal(slimKnowledge.pagination.limit, 10);
  assert.ok(slimKnowledge.counts);

  const slimGraph = store.workspacePage('ops', 'graph', null, '', { slim: true });
  assert.equal(slimGraph.graphSlim, true);
  assert.ok(Array.isArray(slimGraph.graph.nodes));
  assert.ok(Array.isArray(slimGraph.graph.edges));

  // referenceCount should match impact claims + sections without throwing when agent_runs is absent
  assert.equal(store.materialRelations.referenceCount('ops', 'src-missing', 'snap-missing'), 0);
});

test('ProjectStore resolves ownerName from manifest people and homeOverview emits agentTab=runs deep-links', async t => {
  const root = mkdtempSync(join(tmpdir(), 'luli-proj-owner-'));
  const store = new KnowledgeStore(root);
  const agentRepo = new AgentRepository(store);
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  const mirror = {
    state: {
      manifest: {
        people: [{ id: 'person-1', name: '林陆离', displayName: '林陆离' }],
        sources: [],
      },
    },
    getSource: () => null,
    isActive: () => false,
    canReadEvidence: () => true,
  };
  const projects = new ProjectStore(store, mirror);
  const created = projects.command('create', {
    operationId: 'proj-op-1',
    name: '双十一项目',
    owner: 'person-1',
    goal: '完成筹备',
  });
  const list = projects.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].id, created.id);
  assert.equal(list[0].owner, 'person-1');
  assert.equal(list[0].ownerName, '林陆离');
  assert.equal(projects.detail(created.id).ownerName, '林陆离');

  // Verify homeOverview deep-links include agentTab=runs & status & batchId/runId
  const fakeAgent = {
    concurrency: 4,
    repo: agentRepo,
  };
  const overview = await homeOverview(
    { mode: 'day', date: '2026-12-11' },
    {
      client: {
        request: async () => ({
          buckets: [],
          orgBooks: { total: 0, autoFollowCount: 0, pendingLeadsCount: 0, books: [] },
        }),
      },
      store,
      agent: fakeAgent,
      projects,
      actionableIssues: () => ({
        decisions: [
          {
            id: 'd1',
            ontologyId: 'ops',
            knowledgeTitle: '分歧A',
            batchId: 'batch-1',
            runIds: ['run-1'],
          },
        ],
        publishables: [
          { id: 'p1', proposalId: 'prop-1', ontologyId: 'ops', title: '待发B', runId: 'run-2' },
        ],
        systems: [
          { id: 's1', ontologyId: 'ops', title: '异常C', batchId: 'batch-3', runId: 'run-3' },
        ],
      }),
    }
  );
  const byType = Object.fromEntries(overview.todos.items.map(item => [item.type, item]));
  assert.match(byType.decision.route, /agentTab=runs/);
  assert.match(byType.decision.route, /status=decision/);
  assert.match(byType.decision.route, /batchId=batch-1/);
  assert.match(byType.publish.route, /agentTab=runs/);
  assert.match(byType.publish.route, /status=publish/);
  assert.match(byType.publish.route, /runId=run-2/);
  assert.match(byType.system.route, /agentTab=runs/);
  assert.match(byType.system.route, /status=system/);
  assert.match(byType.system.route, /batchId=batch-3/);
  assert.match(byType.system.route, /runId=run-3/);
});

test('CollectionPipeline schedule/hasPhase/tasksMentioningSource avoid full-table scans', t => {
  const root = mkdtempSync(join(tmpdir(), 'luli-pipeline-indexed-'));
  const store = new DataStore(root);
  const registry = new SourceRegistry(store);
  const people = new PeopleStore(store);
  const pipeline = new CollectionPipeline(store, { registry, people, automatic: false });
  t.after(async () => {
    await pipeline.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  const idx = store.db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type='index' AND name='idx_scoped_collection_tasks_phase'"
    )
    .get();
  assert.equal(idx?.name, 'idx_scoped_collection_tasks_phase');

  const s1 = registry.register({
    kind: 'document',
    title: '目标文档A',
    url: 'https://example.feishu.cn/docx/docA',
  }).source;
  const s2 = registry.register({
    kind: 'document',
    title: '目标文档B',
    url: 'https://example.feishu.cn/docx/docB',
  }).source;

  const t1 = pipeline.create({ requestId: 'req-idx-1', sourceIds: [s1.id], reason: '手动获取' });
  const t2 = pipeline.create({ requestId: 'req-idx-2', sourceIds: [s2.id], reason: '手动获取' });
  assert.equal(pipeline.hasPhase('queued'), true);
  assert.equal(pipeline.hasPhase('running'), false);

  const forS1 = pipeline.tasksMentioningSource(s1.id);
  assert.deepEqual(
    forS1.map(task => task.id),
    [t1.id]
  );
  const forS2 = pipeline.tasksMentioningSource(s2.id);
  assert.deepEqual(
    forS2.map(task => task.id),
    [t2.id]
  );

  // schedule() must not invoke full-table pipeline.all()
  const originalAll = pipeline.all.bind(pipeline);
  pipeline.all = () => {
    throw new Error('schedule must not call full-table all()');
  };
  try {
    pipeline.schedule(Date.now());
  } finally {
    pipeline.all = originalAll;
  }
});

test('runMetadata retries retryable rate-limit/timeout failures and does not retry permission failures', async () => {
  let retryCalls = 0;
  const ok = await runMetadata(['drive', 'metas', 'batch_query'], {
    timeout: 5000,
    label: '文档元数据',
    retryDelays: [1, 1],
    execOnce: async () => {
      retryCalls += 1;
      if (retryCalls < 3) {
        const err = new AppError('飞书接口限流，文档元数据暂时无法读取，请稍后重试', 502);
        err.retryable = true;
        throw err;
      }
      return { metas: [{ doc_token: 'ok' }] };
    },
  });
  assert.equal(retryCalls, 3);
  assert.equal(ok.metas[0].doc_token, 'ok');

  let permCalls = 0;
  await assert.rejects(
    runMetadata(['drive', 'metas', 'batch_query'], {
      timeout: 5000,
      label: '文档元数据',
      retryDelays: [1, 1],
      execOnce: async () => {
        permCalls += 1;
        const err = new AppError('当前飞书账号无法读取文档元数据，请检查访问权限', 502);
        err.retryable = false;
        throw err;
      },
    }),
    /访问权限/
  );
  assert.equal(permCalls, 1);
});

test('document list calculates visible blocks once per displayed version', t => {
  const store = new DataStore(mkdtempSync(join(tmpdir(), 'luli-visible-doc-')));
  t.after(() => store.close());
  const registry = new SourceRegistry(store);
  const library = new MaterialLibrary(store);
  const catalog = new MaterialCatalog(store, { registry, people: new PeopleStore(store), library });
  const source = { id: 'exhibit', kind: 'document', title: '展板说明' };
  const saved = store.saveSource(source, { source, blocks: [{ id: 'b', text: '入口位置' }] });
  const read = library.readableSnapshot.bind(library);
  let reads = 0;
  library.readableSnapshot = (...args) => {
    reads++;
    return read(...args);
  };
  const result = catalog.list({ kind: 'document', usage: 'all', records: 'workspace' });
  assert.equal(reads, 1);
  const item = result.items[0];
  assert.equal(item.records[0].snapshotId, saved.snapshotId);
  assert.equal(item.records[0].blockCount, 1);
  assert.equal(item.records[0].recordToken, item.recordToken);
  assert.equal(
    item.recordToken,
    catalog.selectionItem(store.getSource(source.id), saved.snapshotId).recordToken
  );
});

test('MaterialConsumer prunes stale full-catalog workbench sync manifests while preserving task manifests', t => {
  const root = mkdtempSync(join(tmpdir(), 'luli-manifest-prune-'));
  const store = new DataStore(root);
  const registry = new SourceRegistry(store);
  const people = new PeopleStore(store);
  const catalog = new MaterialCatalog(store, {
    registry,
    people,
    library: new MaterialLibrary(store),
  });
  const consumer = new MaterialConsumer(store, { registry, catalog, people });
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  // Preserve non-workbench task manifests
  consumer.freeze({ requestId: 'batch-keep-001' });
  consumer.freeze({ requestId: 'task-keep-002' });

  // Create 8 ephemeral full-catalog workbench UUID manifests; only latest 5 should remain
  const uuidKeys = [];
  for (let i = 0; i < 8; i++) {
    const key = `workbench-00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`;
    uuidKeys.push(key);
    consumer.freeze({ requestId: key });
  }

  const remaining = store.db
    .prepare('SELECT request_key FROM material_consumer_manifests ORDER BY rowid ASC')
    .all()
    .map(row => row.request_key);
  assert.ok(remaining.includes('batch-keep-001'));
  assert.ok(remaining.includes('task-keep-002'));
  const remainingWorkbench = remaining.filter(k => k.startsWith('workbench-'));
  assert.deepEqual(remainingWorkbench, uuidKeys.slice(-5));
});
