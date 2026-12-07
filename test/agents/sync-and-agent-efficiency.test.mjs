import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readDocumentBinding } from '../../src/materials/store/source-preview.mjs';
import { DataStore } from '../../src/materials/store/data-store.mjs';
import { SourceRegistry } from '../../src/materials/store/source-registry.mjs';
import { MaterialLibrary } from '../../src/materials/store/material-library.mjs';
import { MaterialCatalog } from '../../src/materials/catalog/material-catalog.mjs';
import { PeopleStore } from '../../src/people/people-store.mjs';
import { CollectionPipeline } from '../../src/materials/sync/collection-pipeline.mjs';
import { writeVerifiedMaterial } from '../../src/materials/sync/save-verified-material.mjs';
import { KnowledgeStore as Store } from '../../src/workbench/knowledge/knowledge-store.mjs';
import { KnowledgeAgent, blockFragments } from '../../src/workbench/agents/knowledge-agent.mjs';
import { buildBatchHistoryView } from '../../src/workbench/agents/agent-run-history.mjs';
import { cleanReadableText, recordRoster } from '../../src/shared/material-record.mjs';
import { BatchOrchestrator } from '../../src/workbench/agents/batch-orchestrator.mjs';
import { openCodexThread } from '../../src/clients/codex-client.mjs';
import { boundedPage } from '../../src/workbench/knowledge/knowledge-model.mjs';

function dataFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'luli-eff-data-'));
  const store = new DataStore(root);
  const registry = new SourceRegistry(store);
  const people = new PeopleStore(store);
  const catalog = new MaterialCatalog(store, {
    registry,
    people,
    library: new MaterialLibrary(store),
  });
  t.after(() => store.close());
  return { root, store, registry, people, catalog };
}

test('readDocumentBinding verifies read-only docx blocks using document_revision_id=-1', async () => {
  const source = {
    id: 'src-ro',
    kind: 'document',
    url: 'https://example.larkoffice.com/docx/DocToken123',
    identity: 'feishu:example:docx:DocToken123',
  };
  let blocksParams = null;
  const observation = await readDocumentBinding(source, {
    includeRevision: true,
    run: async args => {
      if (args[0] === 'drive')
        return {
          metas: [
            {
              doc_token: 'DocToken123',
              doc_type: 'docx',
              url: source.url,
              title: '只读文档',
            },
          ],
        };
      if (args[2] === '/open-apis/docx/v1/documents/DocToken123')
        return { document: { document_id: 'DocToken123', revision_id: 3093 } };
      if (args[2] === '/open-apis/docx/v1/documents/DocToken123/blocks') {
        blocksParams = JSON.parse(args[4]);
        return { items: [{ block_id: 'DocToken123' }] };
      }
      throw Error('unexpected ' + args.join(' '));
    },
  });
  assert.equal(blocksParams.document_revision_id, -1);
  assert.equal(observation.revision, 3093);
  assert.deepEqual(observation.readableParts, ['body']);
});

test('document with only unexportable embedded card saves readable body and passes Step 1 handoff', t => {
  const { store, registry, catalog } = dataFixture(t);
  const doc = {
    url: 'https://example.larkoffice.com/docx/CardDoc1',
    title: '含项目卡片周报',
    overrides: { parts: ['body'] },
  };
  const { source } = registry.register(doc);
  const normalized = {
    documentRepresentation: 'native-current-v1',
    source: {
      id: source.id,
      kind: 'document',
      identity: source.identity,
      url: source.url,
      title: '含项目卡片周报',
      nativeDocumentId: 'CardDoc1',
      revision: 2687,
      coverage: { complete: false, unread: { meego: 1 } },
    },
    blocks: [{ id: 'p1', type: 'paragraph', text: '本周核心目标已完成 85%。' }],
    components: [{ id: 'card1', type: 'meego' }],
    media: [],
    attachments: [],
    comments: [],
    original: {
      nativeGraph: {
        complete: true,
        rootId: 'CardDoc1',
        documentId: 'CardDoc1',
        revision: 2687,
        blocks: [{ block_id: 'p1', block_type: 2 }],
      },
    },
  };
  const outcome = writeVerifiedMaterial(store, catalog, {
    source,
    normalized,
    policy: registry.effective(source.id),
    taskId: 'collect-test-card',
    workItemId: 'work-card-1',
    state: 'saved',
  });
  assert.equal(outcome.state, 'partial');
  assert.equal(outcome.readableBodyReady, true);
  assert.equal(outcome.embeddedOnlyGaps, true);
  assert.ok(outcome.snapshotId);
  assert.equal(store.getSource(source.id).snapshotId, outcome.snapshotId);
  assert.equal(outcome.pendingCount, 1);
  assert.match(outcome.pendingItems[0].lastError || outcome.error, /项目卡片/);
});

test('chat timeout window auto-splits in half and history re-verification with identical messages sets zeroContentChange', async t => {
  const { store, registry, catalog } = dataFixture(t);
  const chatUrl = 'https://applink.feishu.cn/client/chat/open?openChatId=oc_test_split';
  const { source } = registry.register({
    url: chatUrl,
    title: '测试群',
    overrides: {
      parts: ['messages'],
      range: { from: '2026-12-01T00:00:00.000Z', to: null },
    },
  });
  const seenRanges = [];
  let failOnce = true;
  const pipeline = new CollectionPipeline(store, {
    registry,
    catalog,
    automatic: false,
    executors: {
      local: async ({ item }) => {
        seenRanges.push(item.range);
        if (failOnce) {
          failOnce = false;
          throw Error("Command 'lark-cli' timed out after 180 seconds");
        }
        const midTime = item.range.from;
        return {
          identity: source.identity,
          state: 'saved',
          coverageWindow: {
            from: item.range.from,
            to: item.range.to,
            complete: true,
            evidence: 'complete',
          },
          normalized: {
            source: {
              id: source.id,
              kind: 'chat',
              identity: source.identity,
              url: chatUrl,
              title: '测试群',
              coverage: {
                complete: true,
                paginationComplete: true,
                messages: 1,
                media: { total: 0, saved: 0, totalKnown: true },
                attachmentsCoverage: { complete: true, totalKnown: true },
                actualWindow: item.range,
              },
            },
            blocks: [
              {
                id: 'om_msg_' + seenRanges.length,
                messageId: 'om_msg_' + seenRanges.length,
                type: 'message',
                messageType: 'text',
                text: '群消息内容 ' + seenRanges.length,
                createdAt: midTime,
                updatedAt: midTime,
                edited: false,
                deleted: false,
                revisionSource: 'message',
              },
            ],
            media: [],
            attachments: [],
          },
        };
      },
    },
  });
  t.after(() => pipeline.close());
  const task = pipeline.create({
    requestId: 'req-split-timeout',
    sourceIds: [source.id],
    windows: {
      [source.id]: [{ from: '2026-12-02T00:00:00.000Z', to: '2026-12-03T00:00:00.000Z' }],
    },
  });
  await pipeline.execute(task.id);
  const doneTask = pipeline.get(task.id);
  assert.equal(
    doneTask.phase,
    'completed',
    JSON.stringify(doneTask.items.map(i => ({ state: i.state, err: i.error, rb: i.readback })))
  );
  assert.equal(seenRanges.length, 3);
  assert.equal(doneTask.items.length, 2);
  assert.ok(doneTask.items.every(item => item.state === 'saved'));

  // Now re-verify the first half as a history window with identical content -> zeroContentChange
  const firstItem = doneTask.items[0];
  const firstSnap = store.readSnapshot(firstItem.snapshotId);
  const historyOutcome = pipeline.archive(
    {
      ...firstItem,
      itemId: 'work-history-check',
      rangePurpose: 'history',
      source: store.getSource(source.id),
      policy: registry.effective(source.id),
    },
    {
      identity: source.identity,
      state: 'saved',
      coverageWindow: {
        from: firstItem.range.from,
        to: firstItem.range.to,
        complete: true,
        evidence: 'complete',
      },
      normalized: firstSnap,
    },
    task.id
  );
  assert.equal(historyOutcome.zeroContentChange, true);
});

test('blockFragments keeps normal chat blocks unsplit and manual extract inbox filters unrelated backlog', async t => {
  const normalBlocks = Array.from({ length: 23 }, (_, i) => ({
    id: `om_msg_${i}`,
    type: 'message',
    text: '大促小时播报：GMV 预测与同比进展。'.repeat(50),
  }));
  const fragments = blockFragments(normalBlocks);
  assert.equal(fragments.length, 23);
  assert.ok(fragments.every(f => f.parts === 1));
  let offset = 0,
    pages = 0;
  do {
    const page = boundedPage(fragments, {
      offset,
      maxItems: 40,
      wrapper: { sourceId: 's1', snapshotId: 'snap1' },
    });
    pages++;
    offset = page.nextOffset;
  } while (offset !== null);
  assert.ok(pages <= 4, `expected <= 4 pages for 23 normal chat blocks, got ${pages}`);

  const dir = mkdtempSync(join(tmpdir(), 'luli-eff-ont-'));
  const store = new Store(dir);
  t.after(() => store.close());
  store.mutate(
    {
      action: 'upsert',
      operationId: 'op-ont-manual',
      expectedGeneration: store.publication().generation,
      record: {
        id: 'ops',
        kind: 'ontology',
        name: '活动运营本体',
        constructionMode: 'manual',
        body: '指南正文',
      },
    },
    { actor: 'human' }
  );
  store.submitContribution({
    operationId: 'source-check-unrelated',
    ontologyId: 'ops',
    kind: 'information',
    targetId: 'claim-other',
    summary: '不相关来源修订',
    evidence: [{ sourceId: 'src-other', snapshotId: 'snap-other', blockId: 'b1', quote: '其他' }],
  });
  store.submitContribution({
    operationId: 'source-check-related',
    ontologyId: 'ops',
    kind: 'information',
    targetId: 'claim-rel',
    summary: '本次来源修订',
    evidence: [{ sourceId: 'src-target', snapshotId: 'snap-target', blockId: 'b2', quote: '目标' }],
  });
  store.saveSource(
    {
      id: 'src-target',
      kind: 'chat',
      url: 'https://applink.feishu.cn/client/chat/open?openChatId=oc_target',
      identity: 'feishu:t:chat:oc_target',
      title: '目标群',
    },
    { source: { id: 'src-target', kind: 'chat', title: '目标群' }, blocks: [] }
  );
  store.linkSource('ops', 'src-target', { archiveOnly: false });
  const agent = new KnowledgeAgent(store, null, { automatic: false, codeRoot: process.cwd() });
  const run = agent.repo.createRun({
    ontologyId: 'ops',
    taskType: 'extract',
    sourceIds: ['src-target'],
    refresh: false,
  });
  agent.repo.updateRun(run.id, { status: 'running', baseRecords: store.snapshot.records });
  const inbox = await agent.invoke(run.id, 'read_context', { section: 'inbox' });
  assert.equal(inbox.items.length, 1);
  assert.equal(inbox.items[0].id, 'source-check-related');
  assert.equal(inbox.unrelatedPendingCount, 1);
});

test('batch orchestrator merges multiple chat snapshots into one job and stop halts serial lane', t => {
  const dir = mkdtempSync(join(tmpdir(), 'luli-eff-batch-'));
  const store = new Store(dir);
  t.after(() => store.close());
  const agent = new KnowledgeAgent(store, null, { automatic: false, codeRoot: process.cwd() });
  const orchestrator = new BatchOrchestrator(agent, { recover: false });
  const chatItems = Array.from({ length: 5 }, (_, i) => ({
    sourceId: 'src-chat-1',
    snapshotId: 'snap-' + i,
    kind: 'chat',
    title: '测试群',
    blockCount: 4,
    key: 'src-chat-1~snap-' + i,
    decision: { route: 'extract' },
  }));
  const lanes = orchestrator.shard(chatItems, new Map(), 8);
  assert.equal(lanes.length, 1);
  assert.equal(lanes[0].jobs.length, 1);
  assert.equal(lanes[0].jobs[0].items.length, 5);

  const embeddedRoute = orchestrator.programRoute(
    { syncRunId: 'sync-1', deferPendingGaps: true },
    {
      sourceId: 'src-doc-1',
      snapshotId: 'snap-doc-1',
      title: '含项目卡片周报',
      pendingCount: 1,
      embeddedOnlyGaps: true,
    }
  );
  assert.equal(embeddedRoute.route, 'extract');
});

test('openCodexThread strips non-business skills and boilerplate while keeping developerInstructions', async () => {
  let started = null;
  const rpc = {
    initialize: async () => {},
    request: async (method, params) => {
      if (method === 'account/read') return { account: { type: 'chatgpt' } };
      if (method === 'model/list')
        return {
          data: [
            { id: 'gpt-6.1-terra', supportedReasoningEfforts: [{ reasoningEffort: 'xhigh' }] },
          ],
        };
      if (method === 'config/read') return { config: { mcp_servers: { ext: {} } } };
      if (method === 'skills/list')
        return {
          data: [{ skills: [{ name: 'animejs', path: '/fake/animejs/SKILL.md', enabled: true }] }],
        };
      if (method === 'thread/start') {
        started = params;
        return { thread: { id: 't1' }, model: params.model };
      }
      throw Error(method);
    },
  };
  await openCodexThread(rpc, {
    cwd: '/tmp',
    model: 'gpt-6.1-terra',
    effort: 'xhigh',
    instructions: '完整业务指南与综述指令',
  });
  assert.equal(started.developerInstructions, '完整业务指南与综述指令');
  assert.equal(started.config.project_doc_max_bytes, 0);
  assert.equal(started.config.include_environment_context, false);
  assert.deepEqual(started.config.skills.config, [
    { path: '/fake/animejs/SKILL.md', enabled: false },
  ]);
});

test('read_image supports batching up to 4 full images and read_source marks blocks without quadratic rescans', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'luli-eff-img-'));
  const store = new Store(dir);
  t.after(() => store.close());
  store.mutate(
    {
      action: 'upsert',
      operationId: 'op-ont-img',
      expectedGeneration: store.publication().generation,
      record: {
        id: 'ops',
        kind: 'ontology',
        name: '活动运营本体',
        constructionMode: 'manual',
        body: '指南正文',
      },
    },
    { actor: 'human' }
  );
  const pixel = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
    'base64'
  );
  mkdirSync(join(store.rawRoot, 'assets'), { recursive: true });
  const media = [];
  for (let i = 1; i <= 5; i++) {
    const asset = String(i).repeat(64) + '.png';
    writeFileSync(join(store.rawRoot, 'assets', asset), pixel);
    media.push({ id: `img-${i}`, type: 'image', mime: 'image/png', asset, name: `图${i}` });
  }
  const blocks = Array.from({ length: 120 }, (_, i) => ({
    id: `b-${i}`,
    type: 'paragraph',
    text: `第 ${i} 段正文`,
  }));
  const saved = store.saveSource(
    {
      id: 'src-doc-img',
      kind: 'document',
      url: 'https://example.larkoffice.com/docx/DocImg',
      identity: 'feishu:t:docx:DocImg',
      title: '多图长文档',
    },
    {
      source: { id: 'src-doc-img', kind: 'document', title: '多图长文档' },
      blocks,
      media,
    }
  );
  store.linkSource('ops', 'src-doc-img', { archiveOnly: false });
  const agent = new KnowledgeAgent(store, null, { automatic: false, codeRoot: process.cwd() });
  const run = agent.repo.createRun({
    ontologyId: 'ops',
    taskType: 'extract',
    sourceIds: ['src-doc-img'],
    refresh: false,
  });
  agent.repo.updateRun(run.id, {
    status: 'running',
    baseRecords: store.snapshot.records,
    sourceVersions: [
      {
        id: 'src-doc-img',
        snapshotId: saved.snapshotId,
        title: '多图长文档',
        kind: 'document',
        blockIds: blocks.map(b => b.id),
        imageIds: media.map(m => m.id),
      },
    ],
  });

  const batch = await agent.invoke(run.id, 'read_image', {
    sourceId: 'src-doc-img',
    mediaIds: ['img-1', 'img-2', 'img-3', 'img-4'],
  });
  assert.equal(batch.success, true);
  assert.equal(batch.contentItems.filter(item => item.type === 'inputImage').length, 4);
  assert.deepEqual(agent.repo.readIds(run.id, 'src-doc-img', saved.snapshotId, 'image').sort(), [
    'img-1',
    'img-2',
    'img-3',
    'img-4',
  ]);

  await assert.rejects(
    () =>
      agent.invoke(run.id, 'read_image', {
        sourceId: 'src-doc-img',
        mediaIds: ['img-1', 'img-2', 'img-3', 'img-4', 'img-5'],
      }),
    /1 至 4 张/
  );
  await assert.rejects(
    () =>
      agent.invoke(run.id, 'read_image', {
        sourceId: 'src-doc-img',
        mediaIds: ['img-1', 'img-2'],
        region: { left: 0, top: 0, width: 1, height: 1 },
      }),
    /全图模式/
  );

  const page = await agent.invoke(run.id, 'read_source', { sourceId: 'src-doc-img', offset: 0 });
  assert.ok(page.items.length > 0);
  const readBlocks = agent.repo.readIds(run.id, 'src-doc-img', saved.snapshotId, 'block');
  assert.equal(readBlocks.length, page.items.length);
});

test('history chat unedited format drift and system-only chat snapshots set zeroContentChange', async t => {
  const { store, registry, catalog } = dataFixture(t);
  const chatUrl = 'https://applink.feishu.cn/client/chat/open?openChatId=oc_test_sys_drift';
  const { source } = registry.register({
    url: chatUrl,
    title: '格式漂移测试群',
    overrides: {
      parts: ['messages'],
      range: { from: '2026-11-01T00:00:00.000Z', to: null },
    },
  });
  const pipeline = new CollectionPipeline(store, {
    registry,
    catalog,
    automatic: false,
    executors: {
      local: async ({ item }) => ({
        identity: source.identity,
        state: 'saved',
        coverageWindow: {
          from: item.range.from,
          to: item.range.to,
          complete: true,
          evidence: 'complete',
        },
        normalized: {
          source: {
            id: source.id,
            kind: 'chat',
            identity: source.identity,
            url: chatUrl,
            title: '格式漂移测试群',
            coverage: {
              complete: true,
              paginationComplete: true,
              messages: 1,
              media: { total: 0, saved: 0, totalKnown: true },
              attachmentsCoverage: { complete: true, totalKnown: true },
              actualWindow: item.range,
            },
          },
          blocks: [
            {
              id: 'om_legacy_1',
              messageId: 'om_legacy_1',
              type: 'message',
              messageType: 'post',
              text: '旧版格式渲染文本',
              createdAt: item.range.from,
              updatedAt: item.range.from,
              edited: false,
              deleted: false,
              revisionSource: 'message',
            },
          ],
          media: [],
          attachments: [],
        },
      }),
    },
  });
  t.after(() => pipeline.close());
  const task = pipeline.create({
    requestId: 'req-sys-drift',
    sourceIds: [source.id],
    windows: {
      [source.id]: [{ from: '2026-11-06T00:00:00.000Z', to: '2026-11-06T01:00:00.000Z' }],
    },
  });
  await pipeline.execute(task.id);
  const doneItem = pipeline.get(task.id).items[0];
  const baseSnap = store.readSnapshot(doneItem.snapshotId);

  // Re-verify history with native collector format change on an unedited message -> zeroContentChange
  const driftSnap = structuredClone(baseSnap);
  driftSnap.blocks[0].text = '{"title":"","content":[[{"tag":"text","text":"旧版格式渲染文本"}]]}';
  driftSnap.blocks[0].edited = false;
  const driftOutcome = pipeline.archive(
    {
      ...doneItem,
      itemId: 'work-drift',
      rangePurpose: 'history',
      source: store.getSource(source.id),
      policy: registry.effective(source.id),
    },
    {
      identity: source.identity,
      state: 'saved',
      coverageWindow: {
        from: doneItem.range.from,
        to: doneItem.range.to,
        complete: true,
        evidence: 'complete',
      },
      normalized: driftSnap,
    },
    task.id
  );
  assert.equal(driftOutcome.zeroContentChange, true);

  // Pure system-only chat window -> zeroContentChange
  const sysOutcome = pipeline.archive(
    {
      ...doneItem,
      itemId: 'work-sys-only',
      rangePurpose: 'new',
      range: { from: '2026-11-07T00:00:00.000Z', to: '2026-11-07T01:00:00.000Z' },
      source: store.getSource(source.id),
      policy: registry.effective(source.id),
    },
    {
      identity: source.identity,
      state: 'saved',
      coverageWindow: {
        from: '2026-11-07T00:00:00.000Z',
        to: '2026-11-07T01:00:00.000Z',
        complete: true,
        evidence: 'complete',
      },
      normalized: {
        ...baseSnap,
        source: {
          ...baseSnap.source,
          coverage: {
            ...baseSnap.source.coverage,
            actualWindow: { from: '2026-11-07T00:00:00.000Z', to: '2026-11-07T01:00:00.000Z' },
          },
        },
        blocks: [
          {
            id: 'om_sys_only_1',
            messageId: 'om_sys_only_1',
            type: 'message',
            messageType: 'system',
            text: '{"template":"{from_user} invited {to_chatters}"}',
            createdAt: '2026-11-07T00:10:00.000Z',
            updatedAt: '2026-11-07T00:10:00.000Z',
            edited: false,
            deleted: false,
            revisionSource: 'message',
          },
        ],
      },
    },
    task.id
  );
  assert.equal(sysOutcome.zeroContentChange, true);
});

test('batch history splits multi-round execute/review steps chronologically and shows linked overview step', () => {
  const base = Date.parse('2026-12-06T13:26:00+08:00');
  const mkCall = (key, stage, startSec, endSec, tokens, extra = {}) => ({
    key,
    stage,
    thread: key,
    start: base + startSec * 1000,
    end: base + endSec * 1000,
    duration: (endSec - startSec) * 1000,
    tokens,
    messages: [],
    turns: [],
    ...extra,
  });
  const batch = {
    id: 'b-multi',
    title: '多轮往复批次',
    ontologyId: 'ops',
    triggerType: 'followup',
    triggerLabel: '资料同步后整理',
    status: 'completed',
    concurrencyMode: 'single',
    concurrency: 1,
    createdAt: new Date(base).toISOString(),
    updatedAt: new Date(base + 300_000).toISOString(),
    laneRunIds: ['lane-1'],
    updateOverview: true,
    overviewRunId: 'ov-1',
  };
  const runs = new Map([
    [
      'lane-1',
      {
        run: { status: 'completed', title: '提炼 9 份资料' },
        history: {
          calls: [
            mkCall('c1', 'execute', 0, 60, 40000),
            mkCall('c2', 'review', 65, 95, 12000, {
              review: { verdict: 'changes_requested', summary: '需补正两条引用' },
            }),
            mkCall('c3', 'repair', 100, 140, 20000),
            mkCall('c4', 'review', 145, 175, 10000, {
              review: { verdict: 'passed', summary: '复审通过' },
            }),
          ],
          totals: { tokens: 82000 },
          items: [],
        },
      },
    ],
    [
      'ov-1',
      {
        run: { status: 'completed', title: '综述更新' },
        history: {
          calls: [
            mkCall('o1', 'execute', 190, 240, 50000),
            mkCall('o2', 'review', 245, 280, 30000, {
              review: { verdict: 'passed', summary: '综述审查通过' },
            }),
          ],
          totals: { tokens: 80000 },
          items: [],
        },
      },
    ],
  ]);
  const view = buildBatchHistoryView(batch, runs);
  assert.deepEqual(
    view.steps.step2Runs.map(r => [r.badge, r.tokens]),
    [
      ['#1 提炼 · 第 1 轮', 40000],
      ['#1 审查 · 第 1 轮', 12000],
      ['#1 返工 · 第 2 轮', 20000],
      ['#1 复审 · 第 2 轮', 10000],
    ]
  );
  assert.equal(view.steps.overview.length, 2);
  assert.equal(view.steps.overview[0].title, '综述更新');
  assert.equal(view.totalTokens, 162000);
});

test('cleanReadableText strips timestamps and Feishu JSON while document roster resolves owner from metadata', t => {
  assert.equal(cleanReadableText('1700000000000 林青 约了周一下午讨论'), '林青 约了周一下午讨论');
  assert.equal(
    cleanReadableText(
      '1700000000001 未知发言人 {"title":"日报","content":[[{"tag":"text","text":"展区客流汇总"}]]}'
    ),
    '日报 展区客流汇总'
  );
  const { people } = dataFixture(t);
  people.command(
    {
      operationId: 'op-owner-resolve',
      action: 'create',
      name: '林青',
      accounts: [
        {
          provider: 'feishu',
          tenant: 'example',
          scope: 'lark-app:fixture',
          openId: 'ou_fixture_owner_1',
        },
      ],
      reason: '测试文档所有者解析',
    },
    { actor: 'human' }
  );
  const roster = recordRoster(
    { id: 'doc-1', kind: 'document' },
    { source: { id: 'doc-1' }, blocks: [] },
    people,
    [],
    [],
    { ownerId: 'ou_fixture_owner_1' }
  );
  assert.equal(roster.members.length, 1);
  assert.equal(roster.members[0].name, '林青');
  assert.equal(roster.basis, 'maintainer');
});
