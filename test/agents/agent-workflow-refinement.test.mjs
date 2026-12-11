import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { KnowledgeStore } from '../../src/workbench/knowledge/knowledge-store.mjs';
import { AgentRepository } from '../../src/workbench/agents/agent-store.mjs';
import { proposalHash, reviewOutcome } from '../../src/workbench/agents/agent-review-flow.mjs';
import {
  buildBatchHistoryView,
  historyIndex,
} from '../../src/workbench/agents/agent-run-history.mjs';
import {
  batchPublishDrawerView,
  historyView,
  issueDrawerView,
} from '../../public/agents/agent-run-view.mjs';
import {
  buildInlineDiffHtml,
  humanizeDecisionText,
} from '../../public/agents/review-readability.mjs';
import { compactDuration, compactWan } from '../../public/agents/agent-run-chart.mjs';
import {
  adoptionPolicy,
  classifyPublishableRecords,
} from '../../src/workbench/knowledge/knowledge-model.mjs';
import { agentView } from '../../public/agents/agent-view.mjs';
import { agentConfigView, agentConfigInput } from '../../public/agents/agent-model-settings.mjs';
import { runStatus } from '../../public/materials/material-sync-ui.mjs';
import { workbenchModules } from '../../public/core/workbench-route.mjs';

test('repairCandidate supports atomic renameIds on unpublished draft objects and cascades references', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'luli-rename-'));
  const store = new KnowledgeStore(dir);
  new AgentRepository(store);
  t.after(async () => {
    store.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  store.mutate(
    {
      operationId: randomUUID(),
      expectedGeneration: store.publication().generation,
      action: 'upsert',
      record: {
        id: 'ops',
        kind: 'ontology',
        name: '活动运营',
        body: '指南',
        constructionMode: 'manual',
      },
    },
    { actor: 'human' }
  );
  const srcId = 'src-demo';
  const blockId = 'blk-1';
  const savedSource = store.saveSource(
    { id: srcId, kind: 'chat', title: '大促日会群', ontologyId: 'ops' },
    {
      source: { id: srcId },
      blocks: [
        { id: blockId, text: '2026 Holiday Haul 报名限定 SKM P4+ 商品池。', type: 'paragraph' },
      ],
      media: [],
      people: [],
    }
  );
  const snapId = savedSource.snapshotId;
  const ev = [
    {
      sourceId: srcId,
      snapshotId: snapId,
      blockId,
      quote: '2026 Holiday Haul 报名限定 SKM P4+ 商品池。',
    },
  ];
  const run = {
    id: 'run-1',
    ontologyId: 'ops',
    taskType: 'extract',
    repairRound: 1,
    sourceVersions: [{ id: srcId, snapshotId: snapId, title: '大促日会群', kind: 'chat' }],
  };
  store.db
    .prepare(
      "INSERT INTO agent_read_ledger(run_id,source_id,snapshot_id,kind,item_id) VALUES(?,?,?,'block',?)"
    )
    .run(run.id, srcId, snapId, blockId);

  const activity = {
    id: 'ops-us-holiday-haul-2026',
    kind: 'concept',
    ontologyId: 'ops',
    name: '2026 Holiday Haul',
    body: '',
    fields: { category: '活动' },
    aliases: [],
    evidence: ev,
  };
  const claim = {
    id: 'claim-hh-skm',
    kind: 'claim',
    claimType: 'fact',
    ontologyId: 'ops',
    objectId: 'ops-us-holiday-haul-2026',
    name: 'Holiday Haul 报名限定 SKM P4+',
    text: '2026 Holiday Haul 报名限定 SKM P4+ 商品池。',
    scope: { activityObjectId: 'ops-us-holiday-haul-2026' },
    state: 'adopted',
    evidence: ev,
  };
  const submitted = store.mutate(
    {
      operationId: randomUUID(),
      expectedGeneration: store.publication().generation,
      action: 'batch',
      ontologyId: 'ops',
      records: [activity, claim],
      reason: '首次提炼活动与报名知识',
      forceReview: true,
    },
    { actor: 'agent', runId: run.id }
  );
  const proposal = JSON.parse(
    store.db.prepare("SELECT payload FROM proposals WHERE state='pending' LIMIT 1").get().payload
  );

  const repaired = store.repairCandidate(
    run,
    {
      proposalId: proposal.id,
      expectedHash: proposalHash(proposal),
      renameIds: { 'ops-us-holiday-haul-2026': 'act-holiday-haul-2026' },
      patches: [{ id: 'ops-us-holiday-haul-2026', name: '2026 Holiday Haul（市场待核）' }],
      reason: '改用中性活动编号并同步关联知识',
    },
    'op-rename-draft-1'
  );

  assert.deepEqual(repaired.renamed, { 'ops-us-holiday-haul-2026': 'act-holiday-haul-2026' });
  const stored = JSON.parse(
    store.db.prepare('SELECT payload FROM proposals WHERE id=?').get(proposal.id).payload
  );
  const renamedAct = stored.records.find(r => r.id === 'act-holiday-haul-2026');
  const updatedClaim = stored.records.find(r => r.id === 'claim-hh-skm');
  assert.ok(renamedAct);
  assert.equal(renamedAct.name, '2026 Holiday Haul（市场待核）');
  assert.equal(updatedClaim.objectId, 'act-holiday-haul-2026');
  assert.equal(updatedClaim.scope.activityObjectId, 'act-holiday-haul-2026');
  assert.equal(Object.hasOwn(stored.baseHashes, 'act-holiday-haul-2026'), true);
  assert.equal(Object.hasOwn(stored.baseHashes, 'ops-us-holiday-haul-2026'), false);
});

test('reviewOutcome circuit-breaks immediately on repair save error or unchanged candidates', () => {
  const prevReview = {
    routingVersion: 1,
    threadId: 'rev-1',
    fingerprint: 'fp-same',
    coverageHash: 'cov-1',
    findings: [{ severity: 'blocking', description: '编号带市场', proposalIds: ['p1'] }],
  };
  const nextReview = {
    routingVersion: 1,
    threadId: 'rev-2',
    fingerprint: 'fp-same',
    coverageHash: 'cov-1',
    verdict: 'changes_requested',
    findings: [
      {
        severity: 'blocking',
        description: '编号仍带市场',
        proposalIds: ['p1'],
        attemptedFixes: 1,
      },
    ],
  };

  const blockedBySave = reviewOutcome(
    {
      repairRound: 1,
      attempt: 2,
      qualityReview: prevReview,
      repairErrors: [{ message: '对象不在本体中' }],
    },
    nextReview
  );
  assert.equal(blockedBySave.status, 'partial');
  assert.equal(blockedBySave.reviewCheckpoint.circuitBroken, true);
  assert.equal(blockedBySave.reviewCheckpoint.systemBlocked, true);
  assert.equal(blockedBySave.reviewCheckpoint.lastSaveError, '对象不在本体中');

  const unchangedStop = reviewOutcome(
    {
      repairRound: 1,
      attempt: 2,
      qualityReview: prevReview,
      repairErrors: [],
    },
    nextReview
  );
  assert.equal(unchangedStop.status, 'partial');
  assert.equal(unchangedStop.reviewCheckpoint.circuitBroken, true);
  assert.equal(unchangedStop.reviewCheckpoint.unchangedCandidates, true);
});

test('ontology navigation removes 待确认, Agent 管理 keeps 2 tabs with badge, and batch detail puts 逐条产出结果 at bottom', () => {
  const ontologyMod = workbenchModules.find(m => m.id === 'ontology');
  assert.equal(
    ontologyMod.sections.some(([id]) => id === 'review'),
    false
  );

  const agentMarkup = agentView({
    ontology: 'ops',
    agentTab: 'runs',
    data: { agents: [], defaults: {}, records: [], pendingCount: 2 },
    runIssues: { decisions: [{ id: 'd1' }, { id: 'd2' }], systems: [] },
    batchIndex: [],
    runIndex: [],
  });
  assert.match(agentMarkup, /Agent 清单/);
  assert.match(agentMarkup, /执行记录[\s\S]*<span class="badge"[^>]*>2<\/span>/);
  assert.match(agentMarkup, /待确认（2）/);

  const batch = buildBatchHistoryView(
    {
      id: 'b-1',
      title: '日会整理',
      ontologyId: 'ops',
      status: 'partial',
      concurrency: 1,
      laneRunIds: ['r-1'],
      createdAt: '2026-12-04T01:48:00.000Z',
      updatedAt: '2026-12-04T01:53:00.000Z',
    },
    new Map([
      [
        'r-1',
        {
          run: {
            id: 'r-1',
            status: 'partial',
            title: '日会群',
            gaps: [{ description: '12 月 GMV 表未收录' }],
          },
          history: {
            sources: [{ id: 's-1', title: '日会群' }],
            calls: [],
            items: [{ id: 'cl-1', kind: 'create', name: '报名限定 SKM P4+', state: 'pending' }],
          },
        },
      ],
    ])
  );
  batch.issues = [
    { id: 'd-1', type: 'decision', description: '确认适用市场', sources: [], options: [] },
  ];

  const detailMarkup = historyView({
    id: batch.id,
    ontology: 'ops',
    data: { records: [] },
    batchDetail: batch,
  });
  assert.ok(detailMarkup.includes('去确认'));
  assert.ok(detailMarkup.includes('逐条产出结果'));
  assert.ok(detailMarkup.includes('未收录资料说明'));
  assert.ok(detailMarkup.indexOf('执行步骤') < detailMarkup.indexOf('任务全程时间线'));
  assert.ok(detailMarkup.indexOf('任务全程时间线') < detailMarkup.indexOf('逐条产出结果'));
  assert.ok(detailMarkup.indexOf('逐条产出结果') < detailMarkup.indexOf('未收录资料说明'));
});

test('independent-reviewer config includes auto-publish toggle and 执行记录 surfaces 待发布 & policy link', () => {
  const reviewer = {
    id: 'independent-reviewer',
    name: '独立审查员',
    role: '核对原文与候选',
    goal: '独立审查',
    instructions: '逐条核对',
    enabled: true,
    version: 1,
    modelMode: 'default_review',
    skills: [],
    contextReads: [],
    rules: { maxReworkRounds: 2 },
  };
  const manager = { ...reviewer, id: 'ontology-manager', name: '本体管理 Agent', rules: {} };
  const policies = [
    { ontologyId: 'ops', ontologyName: '活动运营本体', enabled: false, overviewEnabled: true },
  ];

  const reviewerHtml = agentConfigView(reviewer, { defaults: {}, publicationPolicies: policies });
  assert.match(reviewerHtml, /审查后发布方式/);
  assert.match(reviewerHtml, /审查通过后自动发布/);
  assert.match(reviewerHtml, /name="pub:ops"/);

  const managerHtml = agentConfigView(manager, { defaults: {}, publicationPolicies: policies });
  assert.doesNotMatch(managerHtml, /审查后发布方式/);

  const values = new Map([
    ['name', '独立审查员'],
    ['role', '核对原文与候选'],
    ['goal', '独立审查'],
    ['instructions', '逐条核对'],
    ['enabled', 'on'],
    ['modelMode', 'default_review'],
    ['rule:maxReworkRounds', '2'],
    ['pub:ops', 'on'],
  ]);
  const savedInput = agentConfigInput(reviewer, {}, values, { publicationPolicies: policies });
  assert.deepEqual(savedInput.publicationPolicies, [{ ontologyId: 'ops', enabled: true }]);

  const runsHtml = agentView({
    ontology: 'ops',
    agentTab: 'runs',
    publicationPolicy: { ontologyId: 'ops', enabled: false },
    data: {
      agents: [],
      defaults: {},
      records: [{ id: 'ops', kind: 'ontology', name: '活动运营本体' }],
    },
    runIssues: {
      decisions: [],
      publishables: [
        {
          id: 'pub:p-1',
          type: 'publish',
          proposalId: 'p-1',
          title: '2026 Holiday Haul',
          recordIds: ['ops-holiday-haul-2026'],
        },
      ],
      systems: [],
    },
    batchIndex: [
      {
        id: 'b-1',
        title: '手动获取',
        status: 'partial',
        publishCount: 1,
        firstPublishId: 'pub:p-1',
      },
    ],
    runIndex: [],
  });
  assert.doesNotMatch(runsHtml, /自动发布：已关闭/);
  assert.match(runsHtml, /待发布（1）/);
  assert.match(runsHtml, /data-action="history-publish-batch"/);
  assert.match(runsHtml, /去发布/);

  const drawerHtml = batchPublishDrawerView(
    [
      {
        id: 'pub:p-1',
        type: 'publish',
        proposalId: 'p-1',
        title: '2026 Holiday Haul',
        businessObject: '2026 BFCM',
        publishCategory: 'human_edited',
        publishLabel: '涉及人工内容',
        publishReason: '修改了人工编辑过的内容',
        recordIds: ['ops-holiday-haul-2026'],
        records: [
          {
            id: 'ops-holiday-haul-2026',
            name: '2026 Holiday Haul',
            beforeText: '旧版说明',
            text: '新版说明',
            evidenceCount: 2,
            beforeEvidenceCount: 2,
          },
        ],
      },
      {
        id: 'pub:p-2',
        type: 'publish',
        proposalId: 'p-2',
        title: '核心品重保进度',
        publishCategory: 'evidence_reduced',
        publishLabel: '删减原有依据',
        publishReason: '删减了原有依据',
        recordIds: ['ops-core-2026'],
        records: [
          {
            id: 'ops-core-2026',
            name: '核心品重保进度',
            beforeText: '含历史配图',
            text: '不再引用历史配图',
            evidenceCount: 1,
            beforeEvidenceCount: 2,
            evidenceChanges: [
              {
                status: 'removed',
                sourceId: 's-old',
                sourceTitle: '旧进度表配图',
                sourceType: '图片',
                quote: '已失效配图',
              },
              {
                status: 'kept',
                sourceId: 's-keep',
                sourceTitle: '11月3日筹备会纪要',
                sourceType: '会议纪要',
                quote: '已有约 11.2 万核心品获得重保资源',
              },
            ],
          },
        ],
      },
    ],
    { ontologyId: 'ops', enabled: false }
  );
  assert.match(drawerHtml, /当前本体未开启自动发布/);
  assert.match(drawerHtml, /data-id="independent-reviewer"/);
  assert.match(drawerHtml, /涉及人工内容（1）/);
  assert.match(drawerHtml, /删减原有依据（1）/);
  // human_edited defaults unchecked while evidence_reduced defaults checked -> 1 selected
  assert.match(drawerHtml, /批量发布已选（1）/);
  assert.match(drawerHtml, /rh-diff-del/);
  assert.match(drawerHtml, /rh-diff-add/);
  assert.match(drawerHtml, /展开改动/);
});

test('待确认与待发布可读性增强：清理内部编号、前置选项、折叠多余依据与红绿对比', () => {
  const cleaned1 = humanizeDecisionText(
    '冻结价格力表 FmoudIUWvowNh1xCeTXmImWEyTh-row-2 写「两者取低」；招选 WIP 锚 WBnod18oMo2rIRxWp4SmP0e5y8b 的未解决评论 comment-7673469597567160375 写「取高」。'
  );
  assert.equal(cleaned1.hadRawIds, true);
  assert.doesNotMatch(cleaned1.text, /FmoudIUW|WBnod18|comment-767/);
  assert.match(cleaned1.text, /第 2 行/);

  const cleaned2 = humanizeDecisionText(
    '12 月 4 日群消息 om_x100b7e1c8619fcb4e84e4d2dc7b7be1 写明 JP，录屏首帧 om_x100b7e00c69784a50cfb012c877cca4-resource-1 可见。'
  );
  assert.equal(cleaned2.hadRawIds, true);
  assert.doesNotMatch(cleaned2.text, /om_x100/);

  const diff = buildInlineDiffHtml('要求至少 3 条素材', '要求至少 5 条素材');
  assert.equal(diff.kind, 'changed');
  assert.match(diff.html, /<del class="rh-diff-del">3<\/del>/);
  assert.match(diff.html, /<ins class="rh-diff-add">5<\/ins>/);

  const sameDiff = buildInlineDiffHtml('完全一致', '完全一致');
  assert.equal(sameDiff.kind, 'unchanged');

  const cleaned3 = humanizeDecisionText(
    '3.1 在线报名演示截图（图 LqOvdZO7MoxFvMxXoI8mP825ywh，Test Merchant 测试店铺）；价格门槛表（FmoudIUWvowNh1xCeTXmImWEyTh）行 2。'
  );
  assert.doesNotMatch(cleaned3.text, /LqOvdZO7|FmoudIUW/);
  assert.match(cleaned3.text, /（Test Merchant 测试店铺）/);

  const decHtml = issueDrawerView(
    {
      id: 'q-1',
      version: 'v1',
      type: 'decision',
      ontologyId: 'ops',
      businessObject: '2026 BFCM 大促',
      knowledgeTitle: '商品报名价格门槛口径',
      description: cleaned1.original,
      records: [
        {
          id: 'c-1',
          name: 'HH Standard 档价格要求',
          text: '对外版：商家一页纸写 lower of，两条件取较低者。旧记录：早期文档写两者取价格要求最高的一项。另，演示截图（图 LqOvdZO7MoxFvMxXoI8mP825ywh，Test Merchant 测试店铺）仅为测试店铺。',
        },
      ],
      options: [
        { label: '取较低金额', description: '沿用正式表格口径' },
        { label: '取较高金额', description: '按评论修订口径' },
      ],
      sources: [
        {
          sourceId: 's1',
          sourceTitle: '价格力口径表',
          sourceUrl: 'https://example.feishu.cn/sheets/demo123',
          sourceType: '表格',
          quote: '两者取低',
        },
        { sourceId: 's2', sourceTitle: '招选规则草稿', sourceType: '文档评论', quote: '取最高' },
        { sourceId: 's3', sourceTitle: 'Seller Hub 指南', sourceType: '文档', quote: 'lower of' },
        { sourceId: 's4', sourceTitle: '补充沟通记录', sourceType: '群聊', quote: '待确认' },
      ],
    },
    [{ id: 'q-1', type: 'decision' }]
  );
  assert.match(decHtml, /2026 BFCM 大促/);
  assert.match(decHtml, /商品报名价格门槛口径/);
  assert.match(decHtml, /事件背景（AI 读到的两方说法与依据情况）/);
  assert.match(decHtml, /对外版：商家一页纸写 lower of/);
  assert.doesNotMatch(decHtml, /LqOvdZO7/);
  assert.match(decHtml, /查看原始审查记录/);
  assert.match(decHtml, /价格力口径表/);
  assert.match(decHtml, /在飞书打开 ↗/);
  assert.match(decHtml, /查看留痕/);
  assert.match(decHtml, /展开其余 1 条依据（共 4 条）/);
  // Decision options appear BEFORE evidence list
  assert.ok(decHtml.indexOf('请选择处理方式') < decHtml.indexOf('原文依据（4 条）'));

  const pubDetailHtml = issueDrawerView(
    {
      id: 'pub:p-2',
      type: 'publish',
      proposalId: 'p-2',
      title: '核心品重保进度',
      businessObject: '2026 BFCM 核心品池',
      publishCategory: 'evidence_reduced',
      publishLabel: '删减原有依据',
      publishReason: '删减了原有依据',
      recordIds: ['ops-core'],
      records: [
        {
          id: 'ops-core',
          name: '核心品重保进度',
          beforeText: '旧说明',
          text: '新说明',
          beforeEvidenceCount: 2,
          evidenceCount: 1,
          evidenceChanges: [
            {
              status: 'removed',
              sourceId: 's-old',
              sourceTitle: '历史配图',
              sourceType: '图片',
              quote: '已失效配图',
            },
          ],
        },
      ],
    },
    [{ id: 'pub:p-2', type: 'publish' }]
  );
  assert.match(pubDetailHtml, /返回批量总览/);
  assert.match(pubDetailHtml, /移除依据/);
  assert.match(pubDetailHtml, /历史配图/);
  assert.match(pubDetailHtml, /左右原文/);
});

test('graduated auto-publish allows AI-owned non-shrinking claim enrichment while guarding human edits and evidence drops', () => {
  const baseClaim = {
    id: 'c-1',
    kind: 'claim',
    ontologyId: 'ops',
    claimType: 'fact',
    state: 'adopted',
    provenance: 'agent',
    text: '原始描述',
    evidence: [{ sourceId: 's1', snapshotId: 'a'.repeat(64), blockId: 'b1', quote: 'q1' }],
  };
  const enriched = {
    ...baseClaim,
    text: '补充最新周报细节后的描述',
    evidence: [
      ...baseClaim.evidence,
      { sourceId: 's2', snapshotId: 'b'.repeat(64), blockId: 'b2', quote: 'q2' },
    ],
  };
  // Unreviewed submit still goes through independent review
  assert.ok(adoptionPolicy(enriched, baseClaim).review.length > 0);
  // After independent review, AI-owned non-shrinking enrichment auto-publishes
  assert.deepEqual(adoptionPolicy(enriched, baseClaim, { autoPublish: true }).review, []);

  // Human-edited claim is always protected
  const humanClaim = { ...baseClaim, provenance: 'human' };
  assert.deepEqual(adoptionPolicy(enriched, humanClaim, { autoPublish: true }).review, [
    '修改了人工编辑过的内容',
  ]);
  const clsHuman = classifyPublishableRecords([enriched], new Map([[humanClaim.id, humanClaim]]), {
    automaticEnabled: true,
  });
  assert.equal(clsHuman.category, 'human_edited');

  // Evidence-shrinking claim stays held for human review
  const shrunk = { ...enriched, evidence: [] };
  assert.deepEqual(adoptionPolicy(shrunk, baseClaim, { autoPublish: true }).review, [
    '删减了原有依据',
  ]);
  const clsShrunk = classifyPublishableRecords([shrunk], new Map([[baseClaim.id, baseClaim]]), {
    automaticEnabled: true,
  });
  assert.equal(clsShrunk.category, 'evidence_reduced');
});

test('执行记录 参与 Agent 列最多 3 行（超过 3 个第 3 行显示更多），耗时与 Token 精简展示', () => {
  const html = historyView({
    ontology: 'ops',
    data: { agents: [], records: [{ id: 'ops', kind: 'ontology', name: '活动运营本体' }] },
    batchIndex: [
      {
        id: 'b-4agents',
        title: '多 Agent 批次',
        status: 'partial',
        durationMs: (28 * 3600 + 4 * 60 + 48) * 1000,
        totalTokens: 480337300,
        agentIds: [
          {
            id: 'ontology-coordinator',
            name: '本体统筹 Agent',
            model: 'm1',
            effort: 'low',
            runs: 2,
            tokens: 10000,
          },
          {
            id: 'ontology-manager',
            name: '本体管理 Agent',
            model: 'm2',
            effort: 'high',
            runs: 8,
            tokens: 500000,
          },
          {
            id: 'independent-reviewer',
            name: '独立审查员',
            model: 'm3',
            effort: 'high',
            runs: 8,
            tokens: 200000,
          },
          {
            id: 'light-verifier',
            name: '轻量核对 Agent',
            model: 'm4',
            effort: 'low',
            runs: 1,
            tokens: 5000,
          },
        ],
      },
      {
        id: 'b-3agents',
        title: '三 Agent 批次',
        status: 'partial',
        durationMs: (3 * 3600 + 18 * 60 + 14) * 1000,
        totalTokens: 203028900,
        agentIds: [
          { id: 'ontology-coordinator', name: '本体统筹 Agent' },
          { id: 'ontology-manager', name: '本体管理 Agent' },
          { id: 'independent-reviewer', name: '独立审查员' },
        ],
      },
    ],
    runIndex: [],
  });
  assert.match(html, /class="rh-agents-stack"/);
  assert.match(html, /data-rich-popover="1"/);
  // 4-agent row: 2 visible agents + line 3 "+2 更多（共 4 个）"
  assert.match(html, /\+2 更多（共 4 个）/);
  assert.doesNotMatch(html, /\+1 更多（共 4 个）/);
  assert.doesNotMatch(html, /<span>轻量核对 Agent<\/span>/);
  // Compact duration & integer token with exact tooltips
  assert.match(html, /title="28 小时 4 分 48 秒">1 天 4 小时</);
  assert.match(html, /title="3 小时 18 分 14 秒">3 小时 18 分</);
  assert.match(html, /title="48,033\.73 万">48,034</);
  assert.match(html, /title="20,302\.89 万">20,303</);

  assert.equal(compactDuration(null), '未记录');
  assert.equal(compactDuration(15_000), '＜1 分钟');
  assert.equal(compactDuration(125_000), '2 分钟');
  assert.equal(compactDuration((9 * 3600 + 8) * 1000), '9 小时');
  assert.equal(compactDuration((23 * 3600 + 45 * 60 + 59) * 1000), '23 小时 46 分');
  assert.equal(compactDuration((23 * 3600 + 59 * 60 + 45) * 1000), '1 天');
  assert.equal(compactDuration((27 * 3600 + 5 * 60 + 47) * 1000), '1 天 3 小时');
  assert.equal(compactDuration((48 * 3600 + 10 * 60) * 1000), '2 天');

  assert.equal(compactWan(null), '未记录');
  assert.equal(compactWan(0), '0');
  assert.equal(compactWan(5000), '＜1');
  assert.equal(compactWan(68_700), '7');
  assert.equal(compactWan(1_684_182_500), '168,418');
});

test('waiting/stalled runs normalize to 已暂停 status badge instead of dumping raw phase prose', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'luli-status-'));
  const store = new KnowledgeStore(dir);
  const repo = new AgentRepository(store);
  t.after(async () => {
    store.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  store.mutate(
    {
      operationId: randomUUID(),
      expectedGeneration: store.publication().generation,
      action: 'upsert',
      record: { id: 'ops', kind: 'ontology', name: '活动运营本体' },
    },
    { actor: 'human' }
  );
  const run = repo.createRun({ ontologyId: 'ops', taskType: 'overview', sourceIds: [] });
  repo.updateRun(run.id, {
    status: 'waiting',
    phase: '连续执行没有新进展，等待调整要求',
  });
  const items = historyIndex(repo, 'ops');
  assert.equal(items[0].status, '已暂停');
  assert.match(runStatus(items[0].status), /run-status is-partial/);
  assert.match(runStatus('已发布'), /run-status is-done/);
  assert.match(runStatus('执行失败'), /run-status is-failed/);
});

test('reviewed publication replaces superseded source-snapshot evidence instead of stacking past 40-evidence limit', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'luli-ev-replace-'));
  const store = new KnowledgeStore(dir);
  t.after(async () => {
    store.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  store.mutate(
    {
      operationId: randomUUID(),
      expectedGeneration: store.publication().generation,
      action: 'upsert',
      record: { id: 'ops', kind: 'ontology', name: '活动运营本体' },
    },
    { actor: 'human' }
  );
  const oldSnap = 'a'.repeat(64);
  const newSnap = 'b'.repeat(64);
  const otherSnap = 'c'.repeat(64);
  const existing = {
    id: 'claim-grid-2',
    kind: 'claim',
    ontologyId: 'ops',
    claimType: 'fact',
    name: '直播资源表记录 2',
    text: '旧版说明',
    evidence: [
      ...Array.from({ length: 28 }, (_, i) => ({
        sourceId: 'src-grid',
        snapshotId: oldSnap,
        blockId: `old-row-${i}`,
        quote: `old ${i}`,
      })),
      {
        sourceId: 'src-other',
        snapshotId: otherSnap,
        blockId: 'other-1',
        quote: 'other',
      },
    ],
  };
  const refreshed = {
    ...existing,
    text: '新版说明',
    evidence: Array.from({ length: 26 }, (_, i) => ({
      sourceId: 'src-grid',
      snapshotId: newSnap,
      blockId: `new-row-${i}`,
      quote: `new ${i}`,
    })),
  };

  // Human reviewed publish honors exact reviewed evidence (26 entries, drops oldSnap and removed src-other)
  const humanNorm = store.normalize(refreshed, existing, {
    actor: 'human',
    reviewedEvidence: 'replace',
  });
  assert.equal(humanNorm.evidence.length, 26);
  assert.ok(humanNorm.evidence.every(ev => ev.snapshotId === newSnap));

  // Automatic reviewed publish replaces older snapshot of refreshed src-grid while keeping untouched src-other
  const autoNorm = store.normalize(refreshed, existing, {
    actor: 'agent',
    reviewedEvidence: 'replace-same-source',
  });
  assert.equal(autoNorm.evidence.length, 27);
  assert.equal(autoNorm.evidence.filter(ev => ev.sourceId === 'src-grid').length, 26);
  assert.equal(autoNorm.evidence.filter(ev => ev.sourceId === 'src-other').length, 1);

  // Direct non-reviewed normalize preserves additive evidence behavior
  const directNorm = store.normalize(
    { ...existing, evidence: [refreshed.evidence[0]] },
    { ...existing, evidence: existing.evidence.slice(0, 2) },
    { actor: 'human' }
  );
  assert.equal(directNorm.evidence.length, 3);
});
