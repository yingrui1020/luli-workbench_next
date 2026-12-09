import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { KnowledgeStore } from '../../src/workbench/knowledge/knowledge-store.mjs';
import { KnowledgeAgent, sourceFragments } from '../../src/workbench/agents/knowledge-agent.mjs';
import { SourceService } from '../../src/materials/store/source-service.mjs';
import {
  computeSectionCoverage,
  reviewCandidates,
} from '../../src/workbench/agents/agent-reviewer.mjs';
import {
  incompatibleCandidateIds,
  proposalHash,
  reusableCheckedRecords,
} from '../../src/workbench/agents/agent-review-flow.mjs';
import {
  candidatePacket,
  pendingCandidates,
} from '../../src/workbench/agents/agent-review-packet.mjs';
import { BatchOrchestrator } from '../../src/workbench/agents/batch-orchestrator.mjs';
import {
  detailHistory,
  buildBatchHistoryView,
} from '../../src/workbench/agents/agent-run-history.mjs';
import { startDataService } from '../../src/materials/store/data-service.mjs';
import { DataClient } from '../../src/clients/data-client.mjs';
import { MaterialMirror } from '../../src/workbench/knowledge/material-mirror.mjs';
import { OntologySources } from '../../src/workbench/knowledge/ontology-sources.mjs';
import { recordChange } from '../../src/materials/store/catalog-state.mjs';

const codeRoot = fileURLToPath(new URL('../..', import.meta.url));
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);

function setupAgent(t, executor, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'luli-retention-'));
  const store = new KnowledgeStore(root);
  store.mutate({
    action: 'upsert',
    operationId: randomUUID(),
    expectedGeneration: store.publication().generation,
    record: {
      id: 'ops',
      kind: 'ontology',
      name: '纸灯展运营',
      body: '记录纸灯展展位招商、押金标准与现场运营规则。',
      constructionMode: options.constructionMode ?? 'manual',
    },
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
    if (store.db.isOpen) store.close();
  });
  return { root, store, sources, agent };
}

function createMockRpcFactory(onTurn) {
  let threadSeq = 0;
  let turnSeq = 0;
  let closedCount = 0;
  const startedThreads = [];
  const factory = opts => {
    const rpc = new EventEmitter();
    rpc.initialize = async () => {};
    rpc.close = async () => {
      closedCount++;
    };
    rpc.request = async (method, params = {}) => {
      if (method === 'account/read') return { account: { type: 'chatgpt' } };
      if (method === 'model/list') {
        const efforts = ['low', 'medium', 'high', 'xhigh'].map(reasoningEffort => ({
          reasoningEffort,
        }));
        return {
          version: '1.0.0',
          data: [
            {
              id: 'gpt-6.1-sol',
              model: 'gpt-6.1-sol',
              isDefault: true,
              supportedReasoningEfforts: efforts,
            },
            {
              id: 'gpt-6.2-sol',
              model: 'gpt-6.2-sol',
              supportedReasoningEfforts: efforts,
            },
          ],
        };
      }
      if (method === 'config/read') return { config: {} };
      if (method === 'skills/list') return { data: [] };
      if (method === 'thread/start') {
        const id = `mock-review-thread-${++threadSeq}`;
        startedThreads.push({ id, instructions: params.developerInstructions });
        return {
          thread: { id },
          model: params.model || 'gpt-6.1-sol',
          reasoningEffort: 'high',
        };
      }
      if (method === 'turn/start') {
        const turnId = `mock-turn-${++turnSeq}`;
        const threadId = params.threadId;
        const prompt = params.input?.[0]?.text || '';
        queueMicrotask(async () => {
          try {
            rpc.emit('event', {
              method: 'turn/started',
              params: { threadId, turn: { id: turnId } },
            });
            const outcome =
              (await onTurn({
                threadId,
                turnId,
                prompt,
                tool: (name, args) =>
                  opts.onTool({ tool: name, arguments: args, callId: 'call-' + randomUUID() }),
                emitUsage: (inputTokens, outputTokens = 200) =>
                  rpc.emit('event', {
                    method: 'thread/tokenUsage/updated',
                    params: {
                      threadId,
                      turnId,
                      tokenUsage: {
                        total: {
                          inputTokens,
                          outputTokens,
                          totalTokens: inputTokens + outputTokens,
                        },
                        last: {
                          inputTokens,
                          outputTokens,
                          totalTokens: inputTokens + outputTokens,
                        },
                      },
                    },
                  }),
              })) || {};
            if (outcome.text) {
              rpc.emit('event', {
                method: 'item/completed',
                params: {
                  threadId,
                  turnId,
                  item: { type: 'agentMessage', text: outcome.text },
                },
              });
            }
            rpc.emit('event', {
              method: 'turn/completed',
              params: { threadId, turn: { id: turnId, status: 'completed' } },
            });
          } catch (error) {
            rpc.emit('event', {
              method: 'turn/completed',
              params: {
                threadId,
                turn: { id: turnId, status: 'failed', error: { message: error.message } },
              },
            });
          }
        });
        return { turn: { id: turnId } };
      }
      return {};
    };
    return rpc;
  };
  return {
    factory,
    startedThreads,
    getClosedCount: () => closedCount,
  };
}

function virtualNetwork(t) {
  const servers = new Map();
  const original = http.createServer;
  let nextPort = 29000;
  t.mock.method(http, 'createServer', handler => {
    const server = original(handler);
    server.listen = (port, host, ready) => {
      port ||= nextPort++;
      server.address = () => ({ address: host, port });
      servers.set(String(port), handler);
      ready?.();
      return server;
    };
    server.close = done => done?.();
    return server;
  });
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    const address = new URL(url);
    const handler = servers.get(address.port);
    if (!handler) throw Error('Unknown virtual port ' + address.port);
    const req = Readable.from(options.body ? [Buffer.from(options.body)] : []);
    req.method = options.method || 'GET';
    req.url = address.pathname + address.search;
    req.socket = { localPort: Number(address.port), remoteAddress: '127.0.0.1' };
    req.headers = { host: address.host, ...Object.fromEntries(new Headers(options.headers)) };
    let status, headers, response;
    await handler(req, {
      setHeader(key, value) {
        (headers ??= {})[key] = value;
      },
      writeHead(code, values) {
        status = code;
        headers = { ...headers, ...values };
      },
      end(value) {
        response = new Response(value, { status, headers });
      },
    });
    if (!response) throw Error('No virtual HTTP response for ' + address.pathname);
    return response;
  });
}

async function until(check, limit = 250) {
  for (let i = 0; i < limit; i++) {
    const value = check();
    if (value) return value;
    await delay(10);
  }
  throw Error('Timed out waiting for async condition');
}

test('thread rotation re-injects full extraction context, extractedSoFar and lastModelSummary, and respects skill/c-images switches', async t => {
  const prompts = [];
  let turnIndex = 0;
  const { store, agent } = setupAgent(
    t,
    async ({ run, prompt, tool }) => {
      prompts.push(prompt);
      const ver = run.sourceVersions[0];
      if (
        run.definition?.skills?.some(s => s.id === 'update-ontology-from-material' && !s.enabled)
      ) {
        await tool('read_source', { sourceId: ver.id, snapshotId: ver.snapshotId, offset: 0 });
        await tool('read_source', { sourceId: ver.id, snapshotId: ver.snapshotId, offset: 30 });
        await tool('finish', {
          summary: '已按禁用图片与方法开关核对',
          sourceCoverage: [{ sourceId: ver.id, summary: '已读正文，按配置跳过原图' }],
        });
        return { text: '开关验证完成' };
      }
      if (turnIndex === 0) {
        turnIndex++;
        const page = await tool('read_source', {
          sourceId: ver.id,
          snapshotId: ver.snapshotId,
          offset: 0,
        });
        assert.equal(page.items.length, 30);
        const ev = [
          {
            sourceId: ver.id,
            snapshotId: ver.snapshotId,
            blockId: 'b1',
            quote: '第 1 条展位押金规则为 800 元',
          },
        ];
        await tool('submit_changes', {
          reason: '提炼第 1 页展位规则',
          records: [
            {
              id: 'booth-policy',
              kind: 'concept',
              ontologyId: 'ops',
              name: '展位押金制度',
              aliases: ['灯位押金'],
              fields: { category: '规则' },
              evidence: ev,
            },
            {
              id: 'claim-deposit-1',
              kind: 'claim',
              ontologyId: 'ops',
              objectId: 'booth-policy',
              name: '押金金额',
              text: '第 1 条展位押金规则为 800 元。',
              evidence: ev,
            },
          ],
        });
        return { text: '已完成首轮第 1 页展位押金制度提炼' };
      }
      const page2 = await tool('read_source', {
        sourceId: ver.id,
        snapshotId: ver.snapshotId,
        offset: 30,
      });
      await tool('dispose_blocks', {
        sourceId: ver.id,
        snapshotId: ver.snapshotId,
        blockIds: page2.items.map(i => i.blockId),
        kind: 'background',
        reason: '活动寒暄与背景回顾，无新增业务规则',
      });
      await tool('finish', {
        summary: '已完成两页提炼与核销',
        sourceCoverage: [{ sourceId: ver.id, summary: '提炼了押金规则，核销了第二页背景说明。' }],
      });
      return { text: '全部章节核销完毕' };
    },
    {
      threadTurnRotate: 1,
      reviewer: async () => ({
        verdict: 'passed',
        summary: '独立核对通过',
      }),
    }
  );

  // Save initial v1 and v2 so beforeAfter revisionContext exists, plus an image
  const v1 = store.saveSource(
    { id: 'doc-rot', ontologyId: 'ops', title: '纸灯展招商细则' },
    {
      source: { id: 'doc-rot', coverage: {} },
      blocks: Array.from({ length: 35 }, (_, i) => ({
        id: `b${i + 1}`,
        type: 'paragraph',
        text: `旧版第 ${i + 1} 条展位押金规则为 500 元`,
      })),
      media: [],
      people: [],
    }
  );
  const seedRun = agent.repo.createRun({ ontologyId: 'ops', sourceIds: ['doc-rot'] });
  agent.repo.markSource(seedRun.id, {
    id: 'doc-rot',
    snapshotId: v1.snapshotId,
    contentHash: 'v1-hash',
  });
  const assetHash = 'a'.repeat(64) + '.png';
  mkdirSync(join(store.rawRoot, 'assets'), { recursive: true });
  writeFileSync(join(store.rawRoot, 'assets', assetHash), TINY_PNG);
  store.saveSource(
    { id: 'doc-rot', ontologyId: 'ops', title: '纸灯展招商细则' },
    {
      source: { id: 'doc-rot', coverage: {} },
      blocks: Array.from({ length: 35 }, (_, i) => ({
        id: `b${i + 1}`,
        type: 'paragraph',
        text: `第 ${i + 1} 条展位押金规则为 800 元`,
      })),
      media: [{ id: 'img-1', type: 'image', mime: 'image/png', asset: assetHash }],
      people: [],
    }
  );

  // 1) Disable skill + c-images on ontology-manager and verify both switches take effect
  const mgr = agent.repo.getAgent('ontology-manager');
  agent.repo.saveAgent('ontology-manager', {
    expectedVersion: mgr.version,
    skills: [{ id: 'update-ontology-from-material', enabled: false }],
    contextReads: [{ id: 'c-images', enabled: false }],
  });
  const switchRun = agent.repo.createRun({
    ontologyId: 'ops',
    sourceIds: ['doc-rot'],
    refresh: false,
    force: true,
  });
  await agent.execute(switchRun);
  const finishedSwitchRun = agent.repo.getRun(switchRun.id);
  assert.equal(finishedSwitchRun.status, 'completed');
  assert.deepEqual(finishedSwitchRun.sourceVersions[0].imageIds, []);
  assert.ok(!prompts[0].includes('提炼方法\n'));

  // 2) Re-enable skill (keep c-images disabled for clean 2-page text test) and test thread rotation
  prompts.length = 0;
  const mgr2 = agent.repo.getAgent('ontology-manager');
  agent.repo.saveAgent('ontology-manager', {
    expectedVersion: mgr2.version,
    skills: [{ id: 'update-ontology-from-material', enabled: true }],
    contextReads: [{ id: 'c-images', enabled: false }],
  });
  const resetSeed = agent.repo.createRun({ ontologyId: 'ops', sourceIds: ['doc-rot'] });
  agent.repo.markSource(resetSeed.id, {
    id: 'doc-rot',
    snapshotId: v1.snapshotId,
    contentHash: 'v1-hash',
  });
  let rotRun = agent.repo.createRun({
    ontologyId: 'ops',
    sourceIds: ['doc-rot'],
    refresh: false,
    force: true,
  });
  rotRun = agent.repo.updateRun(rotRun.id, {
    guideSnapshot: {
      body: '纸灯展招商指南正文',
      recordVersion: 1,
      businesses: [{ id: 'biz-lantern', name: '纸灯展招商', aliases: [], objects: [] }],
      decisions: [{ key: 'dec-1', question: '押金是否可退', answer: '撤展验收后全额退还' }],
    },
    organizationBooks: [
      {
        bookId: 'book-ops',
        name: '纸灯展筹备组名册',
        activityObjectId: 'act-2026',
        status: 'completed',
        refs: [{ id: 'ref-1' }],
      },
    ],
  });
  await agent.execute(rotRun);
  const doneRotRun = agent.repo.getRun(rotRun.id);
  assert.equal(doneRotRun.status, 'completed', doneRotRun.error);
  assert.equal(prompts.length, 2);

  // Both Turn 0 (initial thread) and Turn 1 (rotated new thread) MUST receive full context
  for (const [idx, p] of prompts.entries()) {
    assert.ok(p.includes('提炼方法\n'), `turn ${idx} missing extractionSkill`);
    assert.ok(p.includes('业务与关联对象'), `turn ${idx} missing guide.businesses`);
    assert.ok(p.includes('已确认裁决'), `turn ${idx} missing guide.decisions`);
    assert.ok(p.includes('纸灯展筹备组名册'), `turn ${idx} missing organizationBooks`);
    assert.ok(p.includes('冻结的改前改后对照'), `turn ${idx} missing revisionContext`);
    assert.ok(p.includes('本轮指南与综述'), `turn ${idx} missing reading context`);
  }
  // Turn 1 (rotated thread) MUST also carry lastModelSummary + extractedSoFar
  assert.ok(prompts[1].includes('跨会话工作记忆交接'));
  assert.ok(prompts[1].includes('已完成首轮第 1 页展位押金制度提炼'));
  assert.ok(prompts[1].includes('booth-policy'));
  assert.ok(prompts[1].includes('claim-deposit-1'));
  assert.equal(doneRotRun.lastModelSummary, '全部章节核销完毕');
});

test('mid-read thread rotation defers 1 turn when uncommitted and rolls back unread fragments on forced token rotation', async t => {
  let step = 0;
  const observedPrompts = [];
  const observedNextOffsets = [];
  const { store, agent } = setupAgent(
    t,
    async ({ run, prompt, tool }) => {
      observedPrompts.push(prompt);
      const current = agent.repo.getRun(run.id);
      const nw = agent.nextWork(current);
      observedNextOffsets.push(nw.sources[0]?.nextOffset ?? null);
      const ver = current.sourceVersions[0];
      if (step === 0) {
        step++;
        // Read page 0 (0..30), do NOT submit or dispose -> turn-based rotation should defer 1 turn!
        await tool('read_source', { sourceId: ver.id, snapshotId: ver.snapshotId, offset: 0 });
        return { text: '刚读完第 1 页准备下一轮提交' };
      }
      if (step === 1) {
        step++;
        // Commit page 0, THEN read page 1 (30..60) without committing, while spiking lastInputTokens
        await tool('dispose_blocks', {
          sourceId: ver.id,
          snapshotId: ver.snapshotId,
          blockIds: Array.from({ length: 30 }, (_, i) => `p${i}`),
          kind: 'background',
          reason: '第 1 页无新增规则',
        });
        await tool('read_source', { sourceId: ver.id, snapshotId: ver.snapshotId, offset: 30 });
        agent.repo.updateRun(run.id, {
          usage: {
            total: { inputTokens: 160_000, outputTokens: 1000, totalTokens: 161_000 },
            last: { inputTokens: 160_000, outputTokens: 1000, totalTokens: 161_000 },
          },
        });
        return { text: '刚翻开第 2 页但上下文逼近上限' };
      }
      // Step 2: New thread after forced token rotation; uncommitted page 1 must have been rolled back to offset 30!
      const p1 = await tool('read_source', {
        sourceId: ver.id,
        snapshotId: ver.snapshotId,
        offset: 30,
      });
      assert.equal(p1.items[0].blockId, 'p30');
      await tool('dispose_blocks', {
        sourceId: ver.id,
        snapshotId: ver.snapshotId,
        blockIds: p1.items.map(i => i.blockId),
        kind: 'chatter',
        reason: '第 2 页讨论过程核销',
      });
      const p2 = await tool('read_source', {
        sourceId: ver.id,
        snapshotId: ver.snapshotId,
        offset: 60,
      });
      const ev = [
        {
          sourceId: ver.id,
          snapshotId: ver.snapshotId,
          blockId: p2.items[0].blockId,
          quote: '段落 60 核心规则',
        },
      ];
      await tool('submit_changes', {
        reason: '提炼尾页核心规则',
        records: [
          {
            id: 'tail-topic',
            kind: 'concept',
            ontologyId: 'ops',
            name: '尾页规则主题',
            fields: {},
            evidence: ev,
          },
          {
            id: 'tail-claim',
            kind: 'claim',
            ontologyId: 'ops',
            objectId: 'tail-topic',
            name: '尾页核心规则',
            text: '段落 60 核心规则。',
            evidence: ev,
          },
        ],
      });
      await tool('finish', {
        summary: '三页全部核销与提炼完成',
        sourceCoverage: [{ sourceId: ver.id, summary: '前两页核销，第三页提炼规则。' }],
      });
      return { text: '完成' };
    },
    {
      threadTurnRotate: 1,
      threadLastInputRotate: 150_000,
      reviewer: async () => ({
        verdict: 'passed',
        summary: '通过',
      }),
    }
  );

  store.saveSource(
    { id: 'doc-65', ontologyId: 'ops', title: '长篇运营手册' },
    {
      source: { id: 'doc-65', coverage: {} },
      blocks: Array.from({ length: 65 }, (_, i) => ({
        id: `p${i}`,
        type: 'paragraph',
        text: `段落 ${i} 核心规则与运营说明`,
      })),
      media: [],
      people: [],
    }
  );
  const run = agent.repo.createRun({ ontologyId: 'ops', sourceIds: ['doc-65'], refresh: false });
  await agent.execute(run);
  const done = agent.repo.getRun(run.id);
  assert.equal(done.status, 'completed');
  // Turn 0 started at offset 0; Turn 1 was deferred (NOT rotated!) so prompt was continuation at offset 30;
  // Turn 2 rotated due to 160k inputTokens and rolled back uncommitted page 1 so nextOffset rewound to 30!
  assert.deepEqual(observedNextOffsets, [0, 30, 30]);
  assert.match(observedPrompts[1], /继续原任务，不要重复已保存的内容/);
  assert.match(observedPrompts[2], /尚未提交或核销的段落已回退至当前 nextOffset/);
  const events = agent.repo.events(run.id);
  assert.ok(events.some(e => e.type === 'thread-rotate-deferred'));
  assert.ok(events.some(e => e.type === 'thread-rotate' && e.payload?.rolledBackUncommitted));
});

test('dehydrates redundant table/block metadata, paginates at 30 items, attaches relatedExisting, and supports dispose_blocks & 200 skippedItems', async t => {
  const { store, agent } = setupAgent(t, async () => {});
  const seedSnap = store.saveSource(
    { id: 'seed', ontologyId: 'ops', title: '既有基线文档' },
    {
      source: { id: 'seed', coverage: {} },
      dictionaryCards: {
        'dict-booth': { id: 'dict-booth', text: '标准参展单元' },
      },
      blocks: [
        {
          id: 'sb1',
          type: 'paragraph',
          text: '花灯展位（别名标准灯位）早鸟押金为 600 元。',
          dictionaryMentions: [{ entityId: 'dict-booth', name: '花灯展位' }],
        },
      ],
      media: [],
      people: [],
    }
  );
  const seedEv = [
    {
      sourceId: 'seed',
      snapshotId: seedSnap.snapshotId,
      blockId: 'sb1',
      dictionaryEntityId: 'dict-booth',
      quote: '标准参展单元',
    },
  ];
  const claimEv = [
    {
      sourceId: 'seed',
      snapshotId: seedSnap.snapshotId,
      blockId: 'sb1',
      quote: '花灯展位（别名标准灯位）早鸟押金为 600 元',
    },
  ];
  store.mutate({
    action: 'batch',
    operationId: randomUUID(),
    expectedGeneration: store.publication().generation,
    records: [
      {
        id: 'paper-booth',
        kind: 'concept',
        ontologyId: 'ops',
        name: '花灯展位',
        aliases: ['标准灯位'],
        fields: { category: '资源' },
        evidence: seedEv,
      },
      {
        id: 'claim-early-bird',
        kind: 'claim',
        ontologyId: 'ops',
        objectId: 'paper-booth',
        name: '早鸟押金标准',
        text: '花灯展位早鸟押金为 600 元。',
        timeText: '2026年10月前',
        evidence: claimEv,
      },
    ],
  });

  // Create noisy table snapshot with inTableCell duplicates, redundant cells, repeated columnLabels & nativeStyles
  const noisyBlocks = [
    {
      id: 'cell-dup-1',
      type: 'paragraph',
      inTableCell: true,
      text: '单元格重复子段落应被过滤',
    },
    {
      id: 'cell-dup-2',
      type: 'paragraph',
      cellId: 'cell-99',
      text: '带 cellId 的非行块也应被过滤',
    },
    ...Array.from({ length: 35 }, (_, i) => ({
      id: `row-${i + 1}`,
      type: 'row',
      tableId: 'tbl-booth',
      columnLabels: ['展位类型', '押金标准'],
      cells: ['标准灯位', `${700 + i}元`],
      text: `展位类型: 标准灯位 | 押金标准: ${700 + i}元`,
      nativeStyles: { bold: true, color: '#333' },
      nativeDocumentId: 'lark-doc-xyz',
      sourceBlockId: `raw-block-${i + 1}`,
    })),
  ];
  const saved = store.saveSource(
    { id: 'table-doc', ontologyId: 'ops', title: '2026 展位价目表' },
    {
      source: { id: 'table-doc', coverage: {} },
      blocks: noisyBlocks,
      media: [],
      people: [],
    }
  );
  const snapshot = store.readSnapshot(saved.snapshotId);
  const fragments = sourceFragments(snapshot);
  // 2 cell sub-paragraphs filtered out -> exactly 35 row fragments
  assert.equal(fragments.length, 35);

  const run = agent.repo.createRun({ ontologyId: 'ops', sourceIds: ['table-doc'], refresh: false });
  agent.repo.updateRun(run.id, {
    status: 'running',
    baseRecords: store.snapshot.records,
    sourceVersions: [
      {
        id: 'table-doc',
        kind: 'document',
        title: '2026 展位价目表',
        snapshotId: saved.snapshotId,
        contentHash: 'table-doc-hash',
        blocks: snapshot.blocks.length,
        blockIds: snapshot.blocks.map(b => b.id),
        imageIds: [],
      },
    ],
  });

  const page1 = await agent.invoke(run.id, 'read_source', {
    sourceId: 'table-doc',
    snapshotId: saved.snapshotId,
    offset: 0,
  });
  assert.equal(page1.items.length, 30);
  assert.equal(page1.nextOffset, 30);

  const firstRow = JSON.parse(page1.items[0].jsonFragment);
  const secondRow = JSON.parse(page1.items[1].jsonFragment);
  assert.deepEqual(firstRow.columnLabels, ['展位类型', '押金标准']);
  assert.equal(secondRow.columnLabels, undefined);
  assert.equal(firstRow.cells, undefined);
  assert.equal(firstRow.nativeStyles, undefined);
  assert.equal(firstRow.nativeDocumentId, undefined);
  assert.equal(firstRow.sourceBlockId, undefined);

  // Page 1 matches "标准灯位" alias -> attaches paper-booth and claim-early-bird in relatedExisting
  assert.ok(Array.isArray(page1.relatedExisting));
  const matched = page1.relatedExisting.find(obj => obj.id === 'paper-booth');
  assert.ok(matched);
  assert.equal(matched.claims[0].id, 'claim-early-bird');
  assert.match(matched.claims[0].text, /600 元/);

  // Page 2 (offset 30) re-emits columnLabels at the 30-row page boundary
  const page2 = await agent.invoke(run.id, 'read_source', {
    sourceId: 'table-doc',
    snapshotId: saved.snapshotId,
    offset: 30,
  });
  assert.equal(page2.items.length, 5);
  assert.equal(page2.nextOffset, null);
  assert.deepEqual(JSON.parse(page2.items[0].jsonFragment).columnLabels, ['展位类型', '押金标准']);

  // dispose_blocks records block dispositions cleanly
  const disposed = await agent.invoke(run.id, 'dispose_blocks', {
    sourceId: 'table-doc',
    snapshotId: saved.snapshotId,
    blockIds: ['row-1', 'row-2', 'row-3'],
    kind: 'formatting',
    reason: '表头示例与格式说明行',
  });
  assert.equal(disposed.disposed, 3);

  // finish accepts > 60 skippedItems (up to 200)
  const skippedItems = Array.from({ length: 75 }, (_, i) => ({
    name: `常规明细跳过项 ${i + 1}`,
    reason: '仅作流水台账留档，无通用规则增量',
    sourceId: 'table-doc',
    snapshotId: saved.snapshotId,
    blockId: `row-${(i % 35) + 1}`,
  }));
  const finished = await agent.invoke(run.id, 'finish', {
    summary: '已完成表格脱水读取与 75 条核销说明',
    sourceCoverage: [
      { sourceId: 'table-doc', summary: '全部 35 行有效表格行均已核对并登记跳过原因。' },
    ],
    skippedItems,
  });
  assert.equal(finished.complete, true);
  assert.ok(agent.repo.getRun(run.id).skippedItems.length >= 75);
});

test('scales get_record to 12000 chars & read_organization to 10000 chars, and unlocks first-round revise_candidate self-correction', async t => {
  const { store, agent } = setupAgent(t, async () => {});
  const saved = store.saveSource(
    { id: 'doc-self', ontologyId: 'ops', title: '招商章程正本' },
    {
      source: { id: 'doc-self', coverage: {} },
      blocks: [
        { id: 'b1', type: 'paragraph', text: '暂定展位服务费为 1200 元。' },
        {
          id: 'b2',
          type: 'paragraph',
          text: '补充修正：正式展位服务费统一调整为 1000 元，旧草案作废。',
        },
      ],
      media: [],
      people: [],
    }
  );
  const ev1 = [
    {
      sourceId: 'doc-self',
      snapshotId: saved.snapshotId,
      blockId: 'b1',
      quote: '暂定展位服务费为 1200 元',
    },
  ];
  store.mutate({
    action: 'batch',
    operationId: randomUUID(),
    expectedGeneration: store.publication().generation,
    records: [
      {
        id: 'long-obj',
        kind: 'concept',
        ontologyId: 'ops',
        name: '长篇规则对象',
        body: '详细展位搭建与消防验收规范说明。'.repeat(350), // ~5600 chars: >2200 old limit, <12000 new limit
        fields: {},
        evidence: ev1,
      },
    ],
  });

  // Seed organization book section with 5600 chars (>1800 old limit, <10000 new limit) and 14000 chars (>10000)
  store.organizationBooks = () => [
    { id: 'proj-book', ontologyId: 'ops', type: 'project', sourceId: 'doc-self' },
  ];
  agent.sources.client = {
    request: async url => ({
      item: {
        documentMarkdown: url.includes('sec-medium')
          ? '搭建规范正文。'.repeat(800)
          : '应急预案正文。'.repeat(2000),
      },
    }),
  };
  const run = agent.repo.createRun({
    ontologyId: 'ops',
    sourceIds: ['doc-self'],
    refresh: false,
  });
  agent.repo.updateRun(run.id, {
    status: 'running',
    repairRound: 0,
    baseRecords: store.snapshot.records,
    organizationBooks: [
      {
        bookId: 'proj-book',
        type: 'project',
        name: '纸灯展项目分工册',
        version: 2,
        status: 'completed',
        sections: [
          { id: 'sec-medium', version: 1, heading: '现场搭建组' },
          { id: 'sec-large', version: 1, heading: '安保应急组' },
        ],
        refs: [],
      },
    ],
    sourceVersions: [
      {
        id: 'doc-self',
        kind: 'document',
        title: '招商章程正本',
        snapshotId: saved.snapshotId,
        blocks: 2,
        blockIds: ['b1', 'b2'],
        imageIds: [],
      },
    ],
  });

  // 1) get_record returns 5600+ char record in 1 page (nextOffset: null)
  const recPage = await agent.invoke(run.id, 'get_record', { id: 'long-obj', offset: 0 });
  assert.equal(recPage.nextOffset, null);

  // 2) read_organization returns 5600 char section in 1 part (parts: 1, nextOffset: null), and splits 14000 char section at 10000 chars!
  const orgMedium = await agent.invoke(run.id, 'read_organization', {
    bookId: 'proj-book',
    sectionId: 'sec-medium',
    offset: 0,
  });
  assert.equal(orgMedium.items[0].parts, 1);
  assert.equal(orgMedium.nextOffset, null);
  const orgLarge = await agent.invoke(run.id, 'read_organization', {
    bookId: 'proj-book',
    sectionId: 'sec-large',
    offset: 0,
  });
  assert.equal(orgLarge.items[0].parts, 2);
  assert.equal(orgLarge.items[0].body.length, 10000);
  assert.equal(orgLarge.nextOffset, 1);

  // 3) First-round extraction (repairRound === 0): read b1, submit draft, read b2, self-correct via revise_candidate!
  await agent.invoke(run.id, 'read_source', {
    sourceId: 'doc-self',
    snapshotId: saved.snapshotId,
    offset: 0,
  });
  const submitted = await agent.invoke(run.id, 'submit_changes', {
    reason: '首轮读前半段提交初稿',
    records: [
      {
        id: 'temp-fee-obj',
        kind: 'concept',
        ontologyId: 'ops',
        name: '展位服务费',
        fields: {},
        evidence: ev1,
      },
      {
        id: 'claim-fee-main',
        kind: 'claim',
        ontologyId: 'ops',
        objectId: 'temp-fee-obj',
        name: '服务费标准',
        text: '暂定展位服务费为 1200 元。',
        evidence: ev1,
      },
      {
        id: 'claim-fee-obsolete',
        kind: 'claim',
        ontologyId: 'ops',
        objectId: 'temp-fee-obj',
        name: '临时附加说明',
        text: '暂定展位服务费为 1200 元。',
        evidence: ev1,
      },
    ],
  });
  const proposalId = submitted.proposalIds[0];
  const listed = await agent.invoke(run.id, 'read_candidates', { proposalId });
  assert.equal(listed.items.length, 3);

  const ev2 = [
    {
      sourceId: 'doc-self',
      snapshotId: saved.snapshotId,
      blockId: 'b2',
      quote: '正式展位服务费统一调整为 1000 元，旧草案作废',
    },
  ];
  const revised = await agent.invoke(run.id, 'revise_candidate', {
    proposalId,
    expectedHash: listed.items[0].hash,
    renameIds: { 'temp-fee-obj': 'formal-fee-obj' },
    withdrawIds: ['claim-fee-obsolete'],
    patches: [
      {
        id: 'claim-fee-main',
        text: '正式展位服务费统一调整为 1000 元。',
        evidence: ev2,
      },
    ],
    reason: '读到后文补充修正条款，当场自修初稿并撤回作废条目',
  });
  assert.equal(revised.proposalId, proposalId);
  const updatedCandidates = pendingCandidates(agent, agent.repo.getRun(run.id));
  assert.equal(updatedCandidates.length, 1);
  const records = updatedCandidates[0].records;
  assert.ok(records.some(r => r.id === 'formal-fee-obj'));
  assert.ok(!records.some(r => r.id === 'temp-fee-obj'));
  assert.ok(!records.some(r => r.id === 'claim-fee-obsolete'));
  const updatedClaim = records.find(r => r.id === 'claim-fee-main');
  assert.equal(updatedClaim.objectId, 'formal-fee-obj');
  assert.equal(updatedClaim.text, '正式展位服务费统一调整为 1000 元。');
});

test('isolates zombie pending proposals of stopped/failed/waiting runs from find_existing_objects, distinctMaterialChanges and incompatibleCandidateIds', async t => {
  const { store, agent } = setupAgent(t, async () => {});
  const saved = store.saveSource(
    { id: 'doc-zombie', ontologyId: 'ops', title: '展位安全责任书' },
    {
      source: { id: 'doc-zombie', coverage: {} },
      blocks: [{ id: 'zb1', type: 'paragraph', text: '参展商须配备灭火器并签署安全责任书。' }],
      media: [],
      people: [],
    }
  );
  const ev = [
    {
      sourceId: 'doc-zombie',
      snapshotId: saved.snapshotId,
      blockId: 'zb1',
      quote: '参展商须配备灭火器并签署安全责任书',
    },
  ];

  // Create a stopped run and a waiting run leaving behind zombie pending proposals
  const stoppedRun = agent.repo.createRun({ ontologyId: 'ops', sourceIds: ['doc-zombie'] });
  agent.repo.read(stoppedRun.id, 'doc-zombie', saved.snapshotId, 'block', ['zb1']);
  store.mutate(
    {
      action: 'batch',
      operationId: randomUUID(),
      expectedGeneration: store.publication().generation,
      records: [
        {
          id: 'fire-safety-dead',
          kind: 'concept',
          ontologyId: 'ops',
          name: '消防安全规范',
          fields: {},
          evidence: ev,
        },
        {
          id: 'fire-claim-dead',
          kind: 'claim',
          ontologyId: 'ops',
          objectId: 'fire-safety-dead',
          name: '灭火器配备要求',
          text: '参展商须配备灭火器并签署安全责任书。',
          evidence: ev,
        },
      ],
    },
    { actor: 'agent', runId: stoppedRun.id }
  );
  agent.repo.updateRun(stoppedRun.id, { status: 'stopped' });

  const waitingOtherRun = agent.repo.createRun({ ontologyId: 'ops', sourceIds: ['doc-zombie'] });
  agent.repo.read(waitingOtherRun.id, 'doc-zombie', saved.snapshotId, 'block', ['zb1']);
  store.mutate(
    {
      action: 'upsert',
      operationId: randomUUID(),
      expectedGeneration: store.publication().generation,
      record: {
        id: 'fire-safety-waiting',
        kind: 'concept',
        ontologyId: 'ops',
        name: '消防安全规范待续',
        fields: {},
        evidence: ev,
      },
    },
    { actor: 'agent', runId: waitingOtherRun.id }
  );
  agent.repo.updateRun(waitingOtherRun.id, { status: 'waiting' });

  // Active new run extracting the same source (with materialSelection so distinctMaterialChanges runs!)
  const activeRun = agent.repo.createRun({
    ontologyId: 'ops',
    sourceIds: ['doc-zombie'],
    materialSelection: [{ sourceId: 'doc-zombie', snapshotId: saved.snapshotId }],
  });
  agent.repo.updateRun(activeRun.id, {
    status: 'running',
    baseRecords: store.snapshot.records,
    materialSelection: [{ sourceId: 'doc-zombie', snapshotId: saved.snapshotId }],
    sourceVersions: [
      {
        id: 'doc-zombie',
        kind: 'document',
        title: '展位安全责任书',
        snapshotId: saved.snapshotId,
        blocks: 1,
        blockIds: ['zb1'],
        imageIds: [],
      },
    ],
  });
  await agent.invoke(activeRun.id, 'read_source', {
    sourceId: 'doc-zombie',
    snapshotId: saved.snapshotId,
    offset: 0,
  });

  // 1) find_existing_objects excludes stopped/failed runs' zombie candidates
  const foundBefore = await agent.invoke(activeRun.id, 'find_existing_objects', {
    query: '消防安全规范',
  });
  assert.ok(!foundBefore.items.some(item => item.id === 'fire-safety-dead'));

  // 2) submit_changes is NOT swallowed by identical pending records on stopped or waiting runs!
  const sub1 = await agent.invoke(
    activeRun.id,
    'submit_changes',
    {
      reason: '新任务正常提炼消防规范',
      records: [
        {
          id: 'fire-safety-dead', // same objectId as stoppedRun to test exact claimFingerprint collision!
          kind: 'concept',
          ontologyId: 'ops',
          name: '消防安全规范',
          fields: {},
          evidence: ev,
        },
        {
          id: 'fire-claim-live',
          kind: 'claim',
          ontologyId: 'ops',
          objectId: 'fire-safety-dead',
          name: '灭火器配备要求',
          text: '参展商须配备灭火器并签署安全责任书。',
          evidence: ev,
        },
      ],
    },
    'call-live-1'
  );
  assert.equal(sub1.proposalIds.length, 1);

  // Submitting the identical claim a second time within the SAME activeRun IS deduplicated by distinctMaterialChanges
  const subDup = await agent.invoke(
    activeRun.id,
    'submit_changes',
    {
      reason: '本任务内重复提交同内容事实',
      records: [
        {
          id: 'fire-claim-live-dup',
          kind: 'claim',
          ontologyId: 'ops',
          objectId: 'fire-safety-dead',
          name: '灭火器配备要求',
          text: '参展商须配备灭火器并签署安全责任书。',
          evidence: ev,
        },
      ],
    },
    'call-live-2'
  );
  assert.equal(subDup.state, 'no_change');

  // 3) incompatibleCandidateIds does NOT mark activeRun's proposal incompatible due to stoppedRun's same-name concept!
  const incompatible = incompatibleCandidateIds(store.db, 'ops');
  assert.equal(incompatible.has(sub1.proposalIds[0]), false);
});

test('extends tokenBudgetLimit on continue after hitting budget cap and supports review-partial immediate review', async t => {
  let turnCall = 0;
  const { store, agent } = setupAgent(
    t,
    async ({ run, tool }) => {
      turnCall++;
      const ver = run.sourceVersions[0];
      if (turnCall === 1) {
        const p1 = await tool('read_source', {
          sourceId: ver.id,
          snapshotId: ver.snapshotId,
          offset: 0,
        });
        const ev = [
          {
            sourceId: ver.id,
            snapshotId: ver.snapshotId,
            blockId: p1.items[0].blockId,
            quote: '第 1 段预算测试规则',
          },
        ];
        await tool('submit_changes', {
          reason: '首段已提炼候选',
          records: [
            {
              id: 'budget-obj',
              kind: 'concept',
              ontologyId: 'ops',
              name: '预算续跑规则',
              fields: {},
              evidence: ev,
            },
            {
              id: 'budget-claim-1',
              kind: 'claim',
              ontologyId: 'ops',
              objectId: 'budget-obj',
              name: '首段规则',
              text: '第 1 段预算测试规则。',
              evidence: ev,
            },
          ],
        });
        agent.repo.tokens.start(
          run,
          { threadId: 'budget-t1', model: 'gpt-6.1-sol', effort: 'high' },
          'turn-1',
          'execute'
        );
        agent.repo.tokens.observe(run.id, 'budget-t1', 'turn-1', {
          total: { inputTokens: 1100, outputTokens: 100, totalTokens: 1200 },
          last: { inputTokens: 1100, outputTokens: 100, totalTokens: 1200 },
        });
        return { text: '第 1 段已提交，达到首轮预算' };
      }
      // Turn 2 after `continue`: budget was extended by +1000 (to 2200), so Turn 2 actually runs!
      const p2 = await tool('read_source', {
        sourceId: ver.id,
        snapshotId: ver.snapshotId,
        offset: 30,
      });
      const ev2 = [
        {
          sourceId: ver.id,
          snapshotId: ver.snapshotId,
          blockId: p2.items[0].blockId,
          quote: '第 31 段预算测试规则',
        },
      ];
      await tool('submit_changes', {
        reason: '第二段续跑提炼候选',
        records: [
          {
            id: 'budget-claim-2',
            kind: 'claim',
            ontologyId: 'ops',
            objectId: 'budget-obj',
            name: '次段规则',
            text: '第 31 段预算测试规则。',
            evidence: ev2,
          },
        ],
      });
      // Exceed the extended 2200 budget while page 3 (offset 60) + 1 image remain unread
      agent.repo.tokens.start(
        run,
        { threadId: 'budget-t2', model: 'gpt-6.1-sol', effort: 'high' },
        'turn-2',
        'execute'
      );
      agent.repo.tokens.observe(run.id, 'budget-t2', 'turn-2', {
        total: { inputTokens: 1100, outputTokens: 100, totalTokens: 1200 },
        last: { inputTokens: 1100, outputTokens: 100, totalTokens: 1200 },
      });
      return { text: '第 2 段已提交，剩余第 3 段和图片待处理' };
    },
    {
      tokenBudget: 1000,
      reviewer: async () => ({
        verdict: 'passed',
        summary: '阶段候选独立核对通过',
      }),
    }
  );

  const assetHash = 'b'.repeat(64) + '.png';
  mkdirSync(join(store.rawRoot, 'assets'), { recursive: true });
  writeFileSync(join(store.rawRoot, 'assets', assetHash), TINY_PNG);
  store.saveSource(
    { id: 'doc-budget', ontologyId: 'ops', title: '分阶段长文档' },
    {
      source: { id: 'doc-budget', coverage: {} },
      blocks: Array.from({ length: 65 }, (_, i) => ({
        id: `bb-${i + 1}`,
        type: 'paragraph',
        text: `第 ${i + 1} 段预算测试规则与说明`,
      })),
      media: [{ id: 'img-plan', type: 'image', mime: 'image/png', asset: assetHash }],
      people: [],
    }
  );

  const run = agent.repo.createRun({
    ontologyId: 'ops',
    sourceIds: ['doc-budget'],
    refresh: false,
  });
  await agent.execute(run);
  const paused1 = agent.repo.getRun(run.id);
  assert.equal(paused1.status, 'waiting');
  assert.equal(paused1.phase, '已达到单次 Token 预算上限');

  // Calling continue extends tokenBudgetLimit from 1200 -> 2200 and runs Turn 2
  const resumed = await agent.control(run.id, { action: 'continue' });
  assert.equal(resumed.tokenBudgetLimit, 2200);
  await until(() => agent.repo.getRun(run.id).status === 'waiting' && turnCall === 2);
  const paused2 = agent.repo.getRun(run.id);
  assert.equal(turnCall, 2);
  assert.equal(paused2.status, 'waiting');

  // Calling review-partial records remaining unread blocks/images in gaps and runs independent review immediately
  const partialQueued = await agent.control(run.id, { action: 'review-partial' });
  assert.equal(partialQueued.reviewReady, true);
  assert.ok(partialQueued.gaps.some(g => /阶段性先行送审，剩余 5 段\/1 图/.test(g.description)));

  await until(() => ['partial', 'completed'].includes(agent.repo.getRun(run.id).status));
  const reviewed = agent.repo.getRun(run.id);
  assert.equal(reviewed.status, 'partial');
  assert.equal(reviewed.qualityReview?.verdict, 'passed');
  assert.equal(turnCall, 2); // Did not burn another extraction turn during review-partial
});

test('independent reviewer computes zeroYieldSections, auto-retains recordProofs for cleared records, and rotates topicReview threads', async t => {
  const { store, agent } = setupAgent(t, async () => {});
  const saved = store.saveSource(
    { id: 'doc-rev', ontologyId: 'ops', title: '参展商管理规范' },
    {
      source: { id: 'doc-rev', coverage: {} },
      blocks: [
        {
          id: 'h1',
          type: 'heading',
          level: 1,
          heading: '第一章 准入资格',
          text: '第一章 准入资格',
        },
        {
          id: 'c1',
          type: 'paragraph',
          heading: '第一章 准入资格',
          text: '参展商须持有有效营业执照。',
        },
        {
          id: 'c2',
          type: 'paragraph',
          heading: '第一章 准入资格',
          text: '联合参展需提前 15 日报备。',
        },
        {
          id: 'h2',
          type: 'heading',
          level: 1,
          heading: '第二章 宣传背景',
          text: '第二章 宣传背景',
        },
        { id: 'bg1', type: 'paragraph', heading: '第二章 宣传背景', text: '往届活动回顾一。' },
        { id: 'bg2', type: 'paragraph', heading: '第二章 宣传背景', text: '往届活动回顾二。' },
        { id: 'bg3', type: 'paragraph', heading: '第二章 宣传背景', text: '往届活动回顾三。' },
        {
          id: 'h3',
          type: 'heading',
          level: 1,
          heading: '第三章 违约退费细则',
          text: '第三章 违约退费细则',
        },
        {
          id: 'z1',
          type: 'paragraph',
          heading: '第三章 违约退费细则',
          text: '开馆前 7 日内退展扣除 50% 押金。',
        },
        {
          id: 'z2',
          type: 'paragraph',
          heading: '第三章 违约退费细则',
          text: '开馆当日无故缺席扣除 100% 押金。',
        },
        {
          id: 'z3',
          type: 'paragraph',
          heading: '第三章 违约退费细则',
          text: '因不可抗力延期可全额结转下届。',
        },
      ],
      media: [],
      people: [],
    }
  );
  const ev1 = [
    {
      sourceId: 'doc-rev',
      snapshotId: saved.snapshotId,
      blockId: 'c1',
      quote: '参展商须持有有效营业执照',
    },
  ];
  const ev2 = [
    {
      sourceId: 'doc-rev',
      snapshotId: saved.snapshotId,
      blockId: 'c2',
      quote: '联合参展需提前 15 日报备',
    },
  ];
  const run = agent.repo.createRun({ ontologyId: 'ops', sourceIds: ['doc-rev'], refresh: false });
  agent.repo.read(run.id, 'doc-rev', saved.snapshotId, 'block', ['c1', 'c2']);
  store.mutate(
    {
      action: 'batch',
      operationId: randomUUID(),
      expectedGeneration: store.publication().generation,
      records: [
        {
          id: 'qual-obj',
          kind: 'concept',
          ontologyId: 'ops',
          name: '参展准入资格',
          fields: {},
          evidence: ev1,
        },
        {
          id: 'claim-license',
          kind: 'claim',
          ontologyId: 'ops',
          objectId: 'qual-obj',
          name: '营业执照要求',
          text: '参展商须持有有效营业执照。',
          evidence: ev1,
        },
        {
          id: 'claim-joint',
          kind: 'claim',
          ontologyId: 'ops',
          objectId: 'qual-obj',
          name: '联合参展报备',
          text: '联合参展需提前 15 日报备。',
          evidence: ev2,
        },
      ],
    },
    { actor: 'agent', runId: run.id }
  );
  agent.repo.updateRun(run.id, {
    status: 'running',
    reviewReady: true,
    summary: '已提炼第一章准入规则',
    sourceVersions: [
      {
        id: 'doc-rev',
        kind: 'document',
        title: '参展商管理规范',
        snapshotId: saved.snapshotId,
        blocks: 11,
        blockIds: ['h1', 'c1', 'c2', 'h2', 'bg1', 'bg2', 'bg3', 'h3', 'z1', 'z2', 'z3'],
        imageIds: [],
      },
    ],
    disposedBlocks: [
      {
        sourceId: 'doc-rev',
        snapshotId: saved.snapshotId,
        blockIds: ['h2', 'bg1', 'bg2', 'bg3'],
        kind: 'background',
        reason: '往届回顾无规则',
      },
    ],
  });

  // 1) computeSectionCoverage pinpoints Chapter 3 as a zeroYieldSection (4 blocks, 0 citations, 0 skips)
  const freshRun = agent.repo.getRun(run.id);
  const candidates = pendingCandidates(agent, freshRun);
  const matrix = computeSectionCoverage(agent, freshRun, candidates);
  assert.equal(matrix.sources.length, 1);
  assert.equal(matrix.sectionCoverage.zeroYieldSections.length, 1);
  assert.equal(matrix.sectionCoverage.zeroYieldSections[0].section, '第三章 违约退费细则');
  assert.equal(matrix.sectionCoverage.zeroYieldSections[0].firstBlockId, 'z1');
  assert.equal(matrix.sectionCoverage.zeroYieldSections[0].offset, 8);

  // 2) reviewCandidates auto-populates recordProofs + verificationByRecord when clearedRecords is used without record_checks
  const mockReviewRpc = createMockRpcFactory(async ({ prompt, tool }) => {
    assert.ok(prompt.includes('zeroYieldSections'));
    assert.ok(prompt.includes('第三章 违约退费细则'));
    const page = await tool('read_candidates', { offset: 0 });
    assert.equal(page.items.length, 3);
    const pid = page.items[0].proposalId;
    const curRun = agent.repo.getRun(run.id);
    await tool('submit_review', {
      verdict: 'changes_requested',
      summary: '营业执照条款核实无误先放行；联合参展条款需补充违约退费章节核对',
      checks: curRun.contract.criteria.map(criterion => ({
        criterion,
        status: criterion === 'coverage' ? 'failed' : 'passed',
        reason: criterion === 'coverage' ? '第三章违约退费细则零产出漏提' : '已逐项核实原文',
      })),
      clearedRecords: [{ proposalId: pid, recordIds: ['qual-obj', 'claim-license'] }],
      findings: [
        {
          severity: 'blocking',
          category: 'coverage',
          proposalIds: [pid],
          recordIds: ['claim-joint'],
          description: '第三章违约退费细则尚未提炼，请补提后一并送审',
          action: '读取 offset=7 补提第三章退费规则',
        },
      ],
    });
    return { text: '完成首轮独立审查' };
  });

  const reviewOut = await reviewCandidates(
    agent,
    agent.repo.getRun(run.id),
    { stopped: false },
    { rpcFactory: mockReviewRpc.factory }
  );
  assert.equal(reviewOut.verdict, 'changes_requested');
  assert.ok(reviewOut.recordProofs['qual-obj']);
  assert.ok(reviewOut.recordProofs['claim-license']);
  assert.equal(reviewOut.recordProofs['claim-joint'], undefined);

  // Verify round 2 reusableCheckedRecords & candidatePacket reuse cleared qual-obj & claim-license without re-reading!
  const runAfterR1 = agent.repo.updateRun(run.id, { qualityReview: reviewOut, repairRound: 1 });
  const candsR2 = pendingCandidates(agent, runAfterR1);
  const reusableIds = reusableCheckedRecords(candsR2[0], reviewOut, new Set());
  assert.deepEqual(reusableIds.sort(), ['claim-license', 'qual-obj']);
  const retainedSet = new Set(reusableIds.map(id => `${candsR2[0].id}/${id}`));
  const packetR2 = candidatePacket(agent, runAfterR1, candsR2, retainedSet);
  const unreadPageR2 = packetR2.read({ offset: 0 });
  assert.deepEqual(
    unreadPageR2.items.map(i => i.record.id),
    ['claim-joint']
  );

  // 3) topicReview multi-thread rotation when inputTokens >= 140_000
  const topicClaims = Array.from({ length: 30 }, (_, i) => ({
    id: `pub-claim-${i + 1}`,
    kind: 'claim',
    ontologyId: 'ops',
    objectId: 'pub-topic-obj',
    name: `展务规则 ${i + 1}`,
    text: `第 ${i + 1} 项已发布展务执行标准与适用范围说明。`,
    evidence: ev1,
  }));
  store.mutate({
    action: 'batch',
    operationId: randomUUID(),
    expectedGeneration: store.publication().generation,
    records: [
      {
        id: 'pub-topic-obj',
        kind: 'concept',
        ontologyId: 'ops',
        name: '展务总则',
        fields: {},
        evidence: ev1,
      },
      ...topicClaims,
    ],
  });
  agent.pump = () => {};
  const ovRun = agent.create({
    ontologyId: 'ops',
    taskType: 'overview',
    previewOnly: true,
    sourceIds: [],
    instruction: '整理纸灯展业务综述',
  });
  agent.repo.updateRun(ovRun.id, {
    status: 'running',
    baseRecords: [store.snapshot.records.find(r => r.id === 'ops')],
  });
  const firstPage = await agent.invoke(ovRun.id, 'read_overview_knowledge', {
    view: 'full',
    offset: 0,
  });
  const secondPage = firstPage.nextOffset
    ? await agent.invoke(ovRun.id, 'read_overview_knowledge', {
        view: 'full',
        offset: firstPage.nextOffset,
      })
    : { items: [] };
  const allNumbers = [...firstPage.items, ...secondPage.items].map(item => item.n);
  await agent.invoke(ovRun.id, 'save_overview_topics', {
    groups: [{ section: '展务管理', topic: '执行标准', numbers: allNumbers }],
  });
  await agent.invoke(ovRun.id, 'submit_overview', {
    opening: '纸灯展运营综述涵盖展务执行标准。',
    sections: [{ section: '展务管理', introduction: '核心执行标准见 [[1]] 与 [[2]]。' }],
    reason: '提交综述初稿',
  });
  const readyOvRun = agent.repo.updateRun(ovRun.id, {
    reviewReady: true,
    summary: '已提交综述候选',
  });

  let reviewTurnCount = 0;
  let lastBatch = null;
  const topicRpc = createMockRpcFactory(async ({ tool, emitUsage }) => {
    reviewTurnCount++;
    if (reviewTurnCount === 1) {
      await tool('read_candidates', { offset: 0 });
      await tool('review_overview_routes', {});
      await tool('review_overview_routes', {
        query: '执行标准',
        topicSection: '展务管理',
        topic: '执行标准',
      });
      lastBatch = await tool('review_topic_batch', {});
      assert.ok(lastBatch.batchId);
      // Emit >= 140k input tokens to trigger topicReview thread rotation!
      emitUsage(145_000, 300);
      return { text: '完成第 1 批综述主题抽检，准备切轻量新会话续审' };
    }
    // Turn 2 runs on a freshly rotated review thread and seamlessly continues topicQueue from SQLite!
    let guard = 0;
    while (lastBatch?.batchId && ++guard < 10) {
      lastBatch = await tool('review_topic_batch', {
        confirmation: {
          batchId: lastBatch.batchId,
          checkedEach: true,
          note: '核对本批事项归属与范围一致。',
          issues: [],
        },
      });
    }
    assert.equal(lastBatch.remaining, 0);
    const cands = pendingCandidates(agent, agent.repo.getRun(ovRun.id));
    await tool('submit_review', {
      verdict: 'passed',
      summary: '跨会话续审全部事项批次核对通过',
      checks: readyOvRun.contract.criteria.map(criterion => ({
        criterion,
        status: 'passed',
        reason: '跨会话抽检与事项归属全部通过',
      })),
      clearedProposalIds: cands.map(c => c.id),
      findings: [],
    });
    emitUsage(28_000, 250);
    return { text: '综述独立审查通过' };
  });

  const ovVerdict = await reviewCandidates(
    agent,
    agent.repo.getRun(ovRun.id),
    { stopped: false },
    { rpcFactory: topicRpc.factory }
  );
  assert.equal(ovVerdict.verdict, 'passed');
  assert.equal(topicRpc.startedThreads.length, 2);
  assert.ok(topicRpc.getClosedCount() >= 2);
  assert.equal(ovVerdict.threadIds.length, 2);

  // detailHistory groups both rotated review threads into the same review round
  const savedOvRun = agent.repo.updateRun(ovRun.id, { qualityReview: ovVerdict });
  const hist = detailHistory(agent.repo, savedOvRun, {
    phase: savedOvRun.phase,
    tokenUsage: agent.repo.tokens.summary(savedOvRun),
    changes: [],
  });
  const reviewCalls = hist.calls.filter(r => r.stage === 'review');
  assert.equal(reviewCalls.length, 2);
  assert.ok(reviewCalls.every(r => r.round === 1));
});

test('batch orchestrator accounts for image weights, skips no-op prep on heavy manual batches, guards sensitive light sync, blocks same-source lane on waiting, and supports controlBatch & oversized deferral', async t => {
  // Full BatchOrchestrator integration + unit tests over virtualNetwork
  virtualNetwork(t);
  const root = mkdtempSync(join(tmpdir(), 'luli-batch-1a-'));
  const service = await startDataService({ root: join(root, 'shared'), automatic: false });
  const client = new DataClient({
    url: 'http://127.0.0.1:' + service.port,
    root: service.store.root,
    retryDelays: [5, 10, 15],
  });
  const mirror = new MaterialMirror(join(root, 'ontology'), client);
  await mirror.refresh();
  const store = new KnowledgeStore(join(root, 'ontology'), { dataAccessor: mirror });
  store.mutate({
    action: 'upsert',
    operationId: randomUUID(),
    expectedGeneration: store.publication().generation,
    record: {
      id: 'ops',
      kind: 'ontology',
      name: '纸灯展',
      body: '业务指南',
      constructionMode: 'manual',
    },
  });
  const sources = new OntologySources(store, client);
  const stageCalls = [];
  let pauseDocAV1Once = false;

  const agent = new KnowledgeAgent(store, sources, {
    codeRoot,
    automatic: false,
    tokenBudget: 5000,
    executor: async ({ stage, run, tool }) => {
      stageCalls.push(`${stage}:${run.sourceIds?.join(',') || ''}`);
      if (stage !== 'execute') return { text: '{}' };
      if (pauseDocAV1Once && run.sourceIds?.includes('doc-serial-a')) {
        pauseDocAV1Once = false;
        const ver = run.sourceVersions[0];
        await tool('read_source', { sourceId: ver.id, snapshotId: ver.snapshotId, offset: 0 });
        agent.repo.tokens.start(
          run,
          { threadId: 'th-pause', model: 'gpt-6.1-sol', effort: 'high' },
          'tu-pause',
          'execute'
        );
        agent.repo.tokens.observe(run.id, 'th-pause', 'tu-pause', {
          total: { inputTokens: 5500, outputTokens: 100, totalTokens: 5600 },
          last: { inputTokens: 5500, outputTokens: 100, totalTokens: 5600 },
        });
        return { text: 'V1 达到预算暂停' };
      }
      for (const ver of run.sourceVersions) {
        let offset = 0;
        do {
          const page = await tool('read_source', {
            sourceId: ver.id,
            snapshotId: ver.snapshotId,
            offset,
          });
          offset = page.nextOffset;
        } while (offset != null);
      }
      await tool('finish', {
        summary: '已完成核对',
        sourceCoverage: [...new Set(run.sourceVersions.map(v => v.id))].map(sourceId => ({
          sourceId,
          summary: '已完整核对原文',
        })),
      });
      return { text: '完成' };
    },
    reviewer: async () => ({
      verdict: 'passed',
      summary: '通过',
    }),
  });
  const orchestrator = new BatchOrchestrator(agent);
  t.after(async () => {
    await agent.close();
    if (store.db.isOpen) store.close();
    await service.close();
  });

  // 0) shard() accounts for imageCount * 4: two same-topic 20-block + 60-image docs (weight 260 each >= 70) stay in separate lanes!
  const imageHeavyLanes = orchestrator.shard(
    [
      {
        key: 'img-a~s1',
        sourceId: 'img-a',
        title: '纸灯展｜图册一',
        topic: '纸灯展',
        blockCount: 20,
        imageCount: 60,
        decision: { route: 'extract' },
      },
      {
        key: 'img-b~s2',
        sourceId: 'img-b',
        title: '纸灯展｜图册二',
        topic: '纸灯展',
        blockCount: 20,
        imageCount: 60,
        decision: { route: 'extract' },
      },
    ],
    new Map(),
    8
  );
  assert.equal(imageHeavyLanes.length, 2);
  assert.equal(imageHeavyLanes[0].weight, 260);

  const saveSharedDoc = (id, blocks, { versionBump = 'initial', day = '20', media = [] } = {}) => {
    const previous = service.store.getSource(id);
    const src = { id, title: id, kind: 'document', capturedAt: `2026-11-${day}T12:00:00Z` };
    const saved = service.store.saveSource(src, { source: src, blocks, media, people: [] });
    service.store.recordVersion(id, saved.snapshotId, {
      versionLabel: versionBump === 'minor' ? 'V1.1' : versionBump === 'major' ? 'V2' : 'V1',
      versionBump,
      versionReason: '测试版本',
    });
    if (!previous)
      service.registry.setSource({ id, version: 0, role: 'current' }, { actor: 'human' });
    return { sourceId: id, snapshotId: saved.snapshotId };
  };

  // A) Heavy manual batch (each doc >= 70 blocks) skips redundant `prep` LLM call and shards deterministically
  const heavy1 = saveSharedDoc(
    'heavy-1',
    Array.from({ length: 75 }, (_, i) => ({
      id: `h1-${i}`,
      type: 'paragraph',
      text: `重文档一第 ${i} 段`,
    }))
  );
  const heavy2 = saveSharedDoc(
    'heavy-2',
    Array.from({ length: 75 }, (_, i) => ({
      id: `h2-${i}`,
      type: 'paragraph',
      text: `重文档二第 ${i} 段`,
    }))
  );
  await sources.synchronize();
  const catHeavy = await orchestrator.extraction.recordCatalog({
    ontologyId: 'ops',
    ids: [`${heavy1.sourceId}~${heavy1.snapshotId}`, `${heavy2.sourceId}~${heavy2.snapshotId}`],
    limit: 10,
  });
  const heavyBatch = await orchestrator.createManualBatch({
    ontologyId: 'ops',
    instruction: '提炼两份大型手册',
    requestId: randomUUID(),
    expectedGeneration: store.publication().generation,
    confirmSourceScope: true,
    materialSelection: catHeavy.items.map(r => ({
      sourceId: r.sourceId,
      snapshotId: r.snapshotId,
      versionToken: r.versionToken,
    })),
  });
  await until(() => agent.repo.getBatch(heavyBatch.batchId)?.status === 'completed');
  assert.equal(agent.repo.getBatch(heavyBatch.batchId).lanes.length, 2);
  assert.equal(
    stageCalls.some(c => c.startsWith('prep:')),
    false,
    'expected heavy manual batch to skip no-op prep LLM call'
  );

  // B) Single-item minor bump with sensitive price/threshold change is NOT blindly routed to `light`
  const sensV1 = saveSharedDoc('doc-sens', [
    { id: 's1', type: 'paragraph', text: '标准灯位违约金上限为 100 元。' },
  ]);
  await sources.synchronize();
  const catSens1 = await orchestrator.extraction.recordCatalog({
    ontologyId: 'ops',
    ids: [`${sensV1.sourceId}~${sensV1.snapshotId}`],
    limit: 10,
  });
  const bSens1 = await orchestrator.createManualBatch({
    ontologyId: 'ops',
    instruction: '核实违约金基线',
    requestId: randomUUID(),
    expectedGeneration: store.publication().generation,
    confirmSourceScope: true,
    materialSelection: catSens1.items.map(r => ({
      sourceId: r.sourceId,
      snapshotId: r.snapshotId,
      versionToken: r.versionToken,
    })),
  });
  await until(() => agent.repo.getBatch(bSens1.batchId)?.status === 'completed');

  const sensV2 = saveSharedDoc(
    'doc-sens',
    [{ id: 's1', type: 'paragraph', text: '标准灯位违约金上限不得低于 500 元。' }],
    { versionBump: 'minor', day: '21' }
  );
  const queueCollectionHandoff = (
    id,
    { ontologyId = 'ops', runType = 'manual', step1Items = [], step2Extra = {} }
  ) => {
    const task = {
      id,
      requestId: id,
      runType,
      phase: 'completed',
      reason: '资料更新交接',
      items: [],
      step1Items,
      step2: {
        enabled: true,
        ontologyId,
        concurrencyMode: 'auto',
        deferPendingGaps: true,
        status: 'pending',
        batchId: null,
        ...step2Extra,
      },
      createdAt: new Date().toISOString(),
    };
    service.store.db
      .prepare('INSERT INTO scoped_collection_tasks VALUES(?,?,?,?)')
      .run(id, id, id, JSON.stringify(task));
    recordChange(service.store.db, 'sync.step1_completed', id, {
      syncRunId: id,
      runType,
      step2: task.step2,
      items: step1Items,
    });
    return task;
  };

  queueCollectionHandoff('sync-sens-1', {
    ontologyId: 'ops',
    step1Items: [
      {
        sourceId: 'doc-sens',
        snapshotId: sensV2.snapshotId,
        previousSnapshotId: sensV1.snapshotId,
        status: 'updated',
        versionBump: 'minor',
        minorChangeCandidate: true,
      },
    ],
  });
  await sources.synchronize();
  await orchestrator.consumeCollectionChanges();
  const sensBatch = await until(() =>
    agent.repo
      .listBatches({ ontologyId: 'ops' })
      .find(b => b.syncRunId === 'sync-sens-1' && b.status === 'completed')
  );
  const sensRun = agent.repo.getRun(sensBatch.lanes[0].currentRunId);
  assert.notEqual(
    sensRun.batchStage,
    'light',
    'sensitive minor change in single-item sync must escalate to extract'
  );
  assert.equal(sensBatch.lightRunIds.length, 0);
  assert.deepEqual(sensBatch.laneRunIds, [sensRun.id]);

  // C) Same-source multi-version lane blocks V2 when V1 stops in `waiting`, marks batch `partial`, and resumes via controlBatch(continue_run)
  const serA1 = saveSharedDoc('doc-serial-a', [
    { id: 'a1', type: 'paragraph', text: '第一版展位规则条款。' },
  ]);
  const serA2 = saveSharedDoc(
    'doc-serial-a',
    [
      { id: 'a1', type: 'paragraph', text: '第二版展位规则大幅扩充条款。' },
      { id: 'a2', type: 'paragraph', text: '新增夜间巡检责任条款。' },
    ],
    { versionBump: 'major', day: '22' }
  );
  const serB1 = saveSharedDoc('doc-serial-b', [
    { id: 'b1', type: 'paragraph', text: '独立并行资料条款。' },
  ]);
  await sources.synchronize();
  const catSerial = await orchestrator.extraction.recordCatalog({
    ontologyId: 'ops',
    ids: [
      `${serA1.sourceId}~${serA1.snapshotId}`,
      `${serA2.sourceId}~${serA2.snapshotId}`,
      `${serB1.sourceId}~${serB1.snapshotId}`,
    ],
    limit: 10,
  });
  pauseDocAV1Once = true;
  const serialBatch = await orchestrator.createManualBatch({
    ontologyId: 'ops',
    instruction: '核实多版本并行与串行资料',
    requestId: randomUUID(),
    expectedGeneration: store.publication().generation,
    confirmSourceScope: true,
    materialSelection: catSerial.items.map(r => ({
      sourceId: r.sourceId,
      snapshotId: r.snapshotId,
      versionToken: r.versionToken,
    })),
  });
  const pausedSerial = await until(() => {
    const b = agent.repo.getBatch(serialBatch.batchId);
    return b?.status === 'partial' ? b : null;
  });
  const laneA = pausedSerial.lanes.find(l =>
    agent.repo.getRun(l.currentRunId)?.sourceIds?.includes('doc-serial-a')
  );
  // Only V1 ran and paused in `waiting`; V2 was held back!
  assert.equal(laneA.runIds.length, 1);
  const v1RunId = laneA.runIds[0];
  const v1Run = agent.repo.getRun(v1RunId);
  assert.equal(v1Run.status, 'waiting');
  const histMap = new Map(
    pausedSerial.lanes.flatMap(l =>
      (l.runIds || []).map(rid => {
        const r = agent.repo.getRun(rid);
        return [
          rid,
          {
            run: r,
            history: detailHistory(agent.repo, r, {
              phase: r.phase,
              tokenUsage: agent.repo.tokens.summary(r),
              changes: [],
            }),
          },
        ];
      })
    )
  );
  const batchView = buildBatchHistoryView(pausedSerial, histMap);
  assert.equal(
    batchView.incompleteTasks.some(item => item.runId === v1RunId),
    true
  );

  // Resume V1 via controlBatch({ action: 'continue_run', runId: v1RunId }) -> reactivates batch, completes V1 AND V2 + wrap!
  const reactivated = await orchestrator.controlBatch(serialBatch.batchId, {
    action: 'continue_run',
    runId: v1RunId,
  });
  assert.equal(reactivated.status, 'running');
  const completedSerial = await until(() => {
    const b = agent.repo.getBatch(serialBatch.batchId);
    return b?.status === 'completed' ? b : null;
  });
  const finishedLaneA = completedSerial.lanes.find(l =>
    l.runIds.some(rid => agent.repo.getRun(rid)?.sourceIds?.includes('doc-serial-a'))
  );
  assert.equal(finishedLaneA.runIds.length, 2);
  assert.ok(completedSerial.wrapRunId);
  assert.equal(agent.repo.getRun(completedSerial.wrapRunId).status, 'completed');
  assert.equal(agent.repo.getRun(completedSerial.wrapRunId).attempt, 2);

  // D) Oversized auto-sync deferral (guardOversized) & missing ontology cleanup in consumeCollectionChanges
  const hugeDoc = saveSharedDoc(
    'doc-oversized',
    Array.from({ length: 820 }, (_, i) => ({
      id: `ov-${i}`,
      type: 'paragraph',
      text: `超长自动同步段落 ${i}`,
    }))
  );
  queueCollectionHandoff('sync-missing-onto', {
    ontologyId: 'non-existent-ontology',
    step1Items: [
      {
        sourceId: hugeDoc.sourceId,
        snapshotId: hugeDoc.snapshotId,
        status: 'created',
        versionBump: 'initial',
      },
    ],
  });
  queueCollectionHandoff('sync-oversized-auto', {
    ontologyId: 'ops',
    runType: 'schedule',
    step2Extra: { guardOversized: true, maxAutoBlocks: 800, maxAutoImages: 30 },
    step1Items: [
      {
        sourceId: hugeDoc.sourceId,
        snapshotId: hugeDoc.snapshotId,
        status: 'created',
        versionBump: 'initial',
      },
    ],
  });
  await sources.synchronize();
  await orchestrator.consumeCollectionChanges();

  // Missing ontology event was marked stopped/cancelled and removed from pending retry metadata!
  const pendingMeta = JSON.parse(agent.repo.metadata('ontology-collection-step1-pending') || '{}');
  assert.equal(Object.hasOwn(pendingMeta, 'sync-missing-onto'), false);
  const coverageAfterCleanup = await orchestrator.collectionCoverage();
  assert.equal(coverageAfterCleanup.has('non-existent-ontology'), false);

  // Oversized auto-sync batch deferred the 820-block document without starting an extraction run
  const deferredBatch = agent.repo
    .listBatches({ ontologyId: 'ops' })
    .find(b => b.syncRunId === 'sync-oversized-auto');
  assert.ok(deferredBatch);
  assert.equal(deferredBatch.lanes.length, 0);
  assert.equal(deferredBatch.deferred.length, 1);
  assert.match(deferredBatch.deferred[0].reason, /超长资料已暂缓自动提炼/);
});

test('DataClient retries read/idempotent endpoints across 502/503/504 & network drops, fails fast on mutations, and reloads rotated service-token on 401/403', async t => {
  const root = mkdtempSync(join(tmpdir(), 'luli-dataclient-'));
  mkdirSync(join(root, 'runtime'), { recursive: true });
  const tokenFile = join(root, 'runtime', 'service-token');
  writeFileSync(tokenFile, 'token-v1\n', 'utf8');

  let currentServerToken = 'token-v1';
  const attempts = new Map();
  const count = key => {
    const next = (attempts.get(key) || 0) + 1;
    attempts.set(key, next);
    return next;
  };

  const server = http.createServer((req, res) => {
    const auth = req.headers.authorization;
    if (auth !== `Bearer ${currentServerToken}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'token expired' }));
      return;
    }
    const n = count(`${req.method} ${req.url}`);
    if (req.url === '/v1/health') {
      if (n === 1) {
        req.socket.destroy();
        return;
      }
      if (n === 2) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'service unavailable' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, attempts: n }));
      return;
    }
    if (req.url === '/v1/consumer/bootstrap' || req.url === '/v1/org/context') {
      if (n <= 2) {
        res.writeHead(n === 1 ? 502 : 504, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'gateway timeout' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, path: req.url, attempts: n }));
      return;
    }
    if (req.url.startsWith('/v1/material/asset?')) {
      if (n === 1) {
        res.writeHead(503, { 'content-type': 'text/plain' });
        res.end('temporarily busy');
        return;
      }
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(TINY_PNG);
      return;
    }
    if (req.url === '/v1/sources' && req.method === 'POST') {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'write unavailable' }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address();

  const client = new DataClient({
    url: `http://127.0.0.1:${port}`,
    root,
    retryDelays: [5, 10, 15],
  });

  // 1) GET /v1/health survives socket drop + 503 and succeeds on 3rd attempt
  const health = await client.request('/v1/health');
  assert.equal(health.ok, true);
  assert.equal(health.attempts, 3);

  // 2) POST /v1/consumer/bootstrap & /v1/org/context survive 502 + 504
  const boot = await client.request('/v1/consumer/bootstrap', {});
  assert.equal(boot.attempts, 3);
  const orgCtx = await client.request('/v1/org/context', {});
  assert.equal(orgCtx.attempts, 3);

  // 3) file() / assetResponse() retries 503 and returns asset bytes
  const assetRes = await client.file('/v1/material/asset?id=hash-abc');
  assert.deepEqual(assetRes.bytes, TINY_PNG);
  const streamRes = await client.assetResponse('/v1/material/asset?id=hash-def');
  assert.equal(streamRes.status, 200);

  // 4) Non-idempotent mutation POST /v1/sources fails fast without retrying
  await assert.rejects(() => client.request('/v1/sources', { id: 'x' }), /write unavailable/);
  assert.equal(attempts.get('POST /v1/sources'), 1);

  // 5) Rotate service-token on disk and on server -> client hits 401 once, reloads disk token, and succeeds!
  currentServerToken = 'token-v2';
  writeFileSync(tokenFile, 'token-v2\n', 'utf8');
  const afterRotate = await client.request('/v1/catalog');
  assert.equal(afterRotate.ok, true);
});
