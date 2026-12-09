import assert from 'node:assert/strict';
import test from 'node:test';
import {
  filterExtractionItems,
  knowledgeRows,
  materialExtractionBadges,
  materialScaleText,
} from '../../public/materials/extraction-dialog.mjs';
import {
  followUpInput,
  hasActiveCollectionTasks,
  renderFollowUp,
} from '../../public/materials/material-sync-ui.mjs';
import {
  batchRunDrawerView,
  historyView,
  subtaskRecoveryButtons,
} from '../../public/agents/agent-run-view.mjs';
import { agentView } from '../../public/agents/agent-view.mjs';
import { agentModelInputs } from '../../public/agents/agent-model-settings.mjs';
import { questionsView } from '../../public/ontology/review-questions.mjs';
import {
  directedRepairFields,
  filterClaimRelationOptions,
} from '../../public/ontology/workbench-editor.mjs';
import { highlightSearchText } from '../../public/ontology/ontology-workspace.mjs';
import { networkLayoutBudget } from '../../public/ontology/network-view.mjs';

test('提炼弹窗透明化：展示提炼状态、篇幅/图片数、暂停进度，旧数据优雅回退', () => {
  assert.equal(materialExtractionBadges({ id: 'legacy-doc', kind: 'document' }), '');
  assert.equal(materialScaleText({ id: 'legacy-doc', kind: 'document' }), '');

  const extracted = materialExtractionBadges({
    extractionStatus: 'extracted',
    publishedClaimCount: 6,
  });
  assert.match(extracted, /当前版已提炼 · 已产出 6 条/);

  const updated = materialExtractionBadges({
    extractionStatus: 'updated',
    blockCount: 920,
    imageCount: 5,
    pausedRunId: 'run-paused-1',
  });
  assert.match(updated, /有新版待提炼/);
  assert.match(updated, /篇幅较大/);
  assert.match(updated, /已有暂停进度/);

  const fallbackBlocks = materialExtractionBadges({
    extractionStatus: 'unextracted',
    versions: [{ blocks: 850 }],
  });
  assert.match(fallbackBlocks, /未提炼/);
  assert.match(fallbackBlocks, /篇幅较大/);

  assert.equal(
    materialScaleText({ kind: 'document', blockCount: 120, imageCount: 4 }),
    '共 120 段 · 4 张图'
  );
  assert.equal(materialScaleText({ kind: 'chat', blockCount: 120, imageCount: 4 }), '');

  const items = [
    { id: '1', extractionStatus: 'unextracted' },
    { id: '2', extractionStatus: 'updated' },
    { id: '3', extractionStatus: 'extracted' },
  ];
  assert.deepEqual(
    filterExtractionItems(items, 'pending').map(i => i.id),
    ['1', '2']
  );
  assert.deepEqual(
    filterExtractionItems(items, 'unextracted').map(i => i.id),
    ['1']
  );
  assert.deepEqual(
    filterExtractionItems(items, 'extracted').map(i => i.id),
    ['3']
  );
  assert.equal(filterExtractionItems([{ id: 'legacy' }], 'extracted').length, 1);
});

test('核对已有知识模式按每页 40 条分页并保留跨页已选计数', () => {
  const largeList = Array.from({ length: 2250 }, (_, idx) => ({
    id: `claim-${idx + 1}`,
    name: `规则条目 ${idx + 1}`,
    text: `纸灯展测试正文 ${idx + 1}`,
  }));
  const selectedIds = ['claim-2', 'claim-150', 'claim-2200'];
  const page0 = knowledgeRows(largeList, { selectedIds, page: 0, pageSize: 40 });
  assert.equal((page0.match(/data-knowledge-select=/g) || []).length, 40);
  assert.match(page0, /data-knowledge-select="claim-2" checked/);
  assert.match(page0, /第 1\/57 页（共 2250 条，已选 3 条）/);
  assert.match(page0, /data-extract="knowledge-prev" disabled/);
  assert.doesNotMatch(page0, /data-extract="knowledge-next" disabled/);

  const page3 = knowledgeRows(largeList, { selectedIds, page: 3, pageSize: 40 });
  assert.match(page3, /data-knowledge-select="claim-150" checked/);
  assert.match(page3, /第 4\/57 页（共 2250 条，已选 3 条）/);
});

test('步骤 2 事后补发与配置保留待补项、综述与超长阈值，空闲采集跳过轮询', () => {
  const launchMarkup = renderFollowUp({
    ontologies: [{ id: 'ops', name: '活动运营' }],
    value: {
      ontologyId: 'ops',
      deferPendingGaps: true,
      updateOverview: true,
      guardOversized: true,
      maxAutoBlocks: 600,
      maxAutoImages: 20,
    },
    optional: false,
  });
  assert.match(launchMarkup, /name="deferPendingGaps" checked/);
  assert.match(launchMarkup, /name="updateOverview" checked/);
  assert.match(launchMarkup, /name="guardOversized" checked/);
  assert.match(launchMarkup, /name="maxAutoBlocks"[^>]*value="600"/);
  assert.match(launchMarkup, /name="maxAutoImages"[^>]*value="20"/);

  const parsed = followUpInput(
    new URLSearchParams({
      followUpOntology: 'ops',
      concurrencyMode: 'auto',
      guardOversized: 'true',
      maxAutoBlocks: '650',
      maxAutoImages: '25',
    }),
    null,
    { deferPendingGaps: false, updateOverview: true }
  );
  assert.deepEqual(parsed, {
    enabled: true,
    ontologyId: 'ops',
    concurrencyMode: 'auto',
    deferPendingGaps: false,
    updateOverview: true,
    guardOversized: true,
    maxAutoBlocks: 650,
    maxAutoImages: 25,
  });

  assert.equal(
    hasActiveCollectionTasks('collection', {
      phase: 'completed',
      step2: { status: 'completed' },
    }),
    false
  );
  assert.equal(
    hasActiveCollectionTasks('collections', {
      items: [{ phase: 'completed', step2: { status: 'none' } }],
    }),
    false
  );
  assert.equal(
    hasActiveCollectionTasks('collection', {
      phase: 'running',
      step2: { status: 'pending' },
    }),
    true
  );
  assert.equal(
    hasActiveCollectionTasks('collections', {
      items: [{ phase: 'completed', step1Items: [{}], step2: { status: 'running' } }],
    }),
    true
  );
});

test('执行记录恢复按钮：单任务与批次子任务保留继续执行、先行送审与重新执行任务，且不含禁用词', () => {
  const singleWithIssue = historyView({
    id: 'run-paused-1',
    ontology: 'ops',
    data: { ontologies: [{ id: 'ops', name: '示例本体' }], records: [] },
    agentDetail: {
      id: 'run-paused-1',
      batchId: 'batch-1',
      status: 'waiting',
      issues: [
        {
          id: 'sys:run-paused-1',
          type: 'system',
          runId: 'run-paused-1',
          batchId: 'batch-1',
          title: '长文档提炼',
          phase: '已达到单次 Token 预算上限',
          summary: '累计消耗已达到单次预算上限',
        },
      ],
      history: {
        id: 'run-paused-1',
        title: '长文档提炼',
        status: '已暂停',
        roundCount: 1,
        totals: { tokens: 50000 },
        calls: [],
        sources: [],
        items: [{ id: 'c-1', kind: 'create', name: '候选规则', state: 'pending' }],
      },
    },
  });
  assert.match(singleWithIssue, /继续执行/);
  assert.match(singleWithIssue, /先行送审已提候选/);
  assert.match(singleWithIssue, /复制 ID 给 AI/);
  assert.doesNotMatch(singleWithIssue, /查看异常与重试|修复并重试/);

  const batchWithRecoverableSubtasks = historyView({
    id: 'batch-rec-1',
    ontology: 'ops',
    data: { ontologies: [{ id: 'ops', name: '示例本体' }], records: [] },
    batchDetail: {
      id: 'batch-rec-1',
      title: '恢复测试批次',
      ontologyId: 'ops',
      status: 'partial',
      concurrency: 2,
      steps: {
        prep: null,
        step2Runs: [
          {
            key: 'r1:exec',
            runId: 'r1',
            kind: 'execute',
            badge: '#1 提炼',
            title: '暂停任务',
            agentId: 'ontology-manager',
            status: 'waiting',
            records: [{ verb: '新建', name: '规则 A', state: 'pending' }],
          },
          {
            key: 'r2:exec',
            runId: 'r2',
            kind: 'execute',
            badge: '#2 提炼',
            title: '失败任务',
            agentId: 'ontology-manager',
            status: 'failed',
            records: [],
          },
        ],
        wrap: null,
      },
      timeline: null,
      issues: [],
    },
  });
  assert.match(batchWithRecoverableSubtasks, /data-control="continue_run"/);
  assert.match(batchWithRecoverableSubtasks, /data-control="review_partial"/);
  assert.match(batchWithRecoverableSubtasks, /data-control="retry_run"/);
  assert.match(batchWithRecoverableSubtasks, /重新执行任务/);
  assert.doesNotMatch(batchWithRecoverableSubtasks, /查看异常与重试|修复并重试/);

  const drawerHtml = batchRunDrawerView(
    {
      key: 'r1:exec',
      runId: 'r1',
      title: '暂停任务',
      status: 'stopped',
      records: [{ verb: '新建', name: '规则 A', state: 'pending' }],
    },
    { id: 'ontology-manager', name: '本体管理 Agent', icon: 'robot' },
    'info',
    null,
    'batch-rec-1'
  );
  assert.match(drawerHtml, /继续执行[\s\S]*先行送审已提候选/);
  assert.equal(subtaskRecoveryButtons({ runId: 'r-ok', status: 'completed' }, 'b1'), '');
});

test('Agent 清单补齐 32px 刷新按钮与发布策略区，模型配置提示推理强度重置与目录错误', () => {
  const listHtml = agentView({
    ontology: 'ops',
    agentTab: 'list',
    publicationPolicy: { ontologyId: 'ops', enabled: true, overviewEnabled: false },
    data: {
      agents: [],
      defaults: {},
      ontologies: [{ id: 'ops', name: '示例本体', kind: 'ontology' }],
      records: [{ id: 'ops', name: '示例本体', kind: 'ontology' }],
    },
  });
  assert.match(
    listHtml,
    /class="list-icon-button" data-action="agent-refresh" aria-label="刷新列表"/
  );
  assert.match(listHtml, /审查通过后自动发布[\s\S]*已开启/);
  assert.match(listHtml, /自动更新业务综述[\s\S]*已关闭/);

  const modelHtml = agentModelInputs(
    'override',
    { model: 'gpt-new', effort: '' },
    {},
    { models: [{ id: 'gpt-new', efforts: ['medium'] }] },
    { catalogError: '模型目录连接超时', effortCleared: true }
  );
  assert.match(modelHtml, /该模型不支持原推理强度，请重新选择/);
  assert.match(modelHtml, /模型目录连接超时/);
});

test('ops 待确认底部提供默认折叠未完结草稿清理区，定向修订与 4400+ 知识编辑选项优化', () => {
  const reviewHtml = questionsView(
    {
      ontology: 'ops',
      data: {
        sources: [],
        proposals: [
          {
            id: 'prop-stale-1',
            state: 'pending',
            title: '旧批次草稿',
            reason: '任务已停止',
            records: [{ id: 'c1' }],
          },
        ],
        reviewWork: {
          questionGroups: [],
          readyIds: [],
          manualIds: [],
          humanPublishIds: [],
          evidenceRequests: [],
          attention: [],
        },
      },
    },
    (title, id) => `<button type="button" data-id="${id}">${title}</button>`
  );
  assert.match(
    reviewHtml,
    /<details class="section rh-unfinished-drafts"><summary>待审与未完结草稿（1）<\/summary>/
  );
  assert.match(reviewHtml, /一键清理已停止\/失败任务的旧草稿/);
  assert.match(reviewHtml, /data-action="archive-stale-proposals"/);
  assert.match(reviewHtml, /data-action="review" data-id="prop-stale-1" data-decision="dismissed"/);

  const directedHtml = directedRepairFields({
    findings: [{ description: '活动届次缺少原文依据' }],
    items: [{ id: 'claim-1', name: '冬季报名时间' }],
  });
  assert.match(directedHtml, /尚未通过的审查意见/);
  assert.match(directedHtml, /活动届次缺少原文依据/);
  assert.match(directedHtml, /待审候选条目/);
  assert.match(directedHtml, /冬季报名时间/);

  const manyClaims = Array.from({ length: 4500 }, (_, i) => ({
    id: `c-${i + 1}`,
    kind: 'claim',
    objectId: i % 500 === 0 ? 'obj-target' : `obj-other-${i}`,
    name: `知识条目 ${i + 1}`,
    text: `正文内容 ${i + 1}`,
  }));
  const filtered = filterClaimRelationOptions(manyClaims, {
    id: 'c-current',
    objectId: 'obj-target',
    supersedes: ['c-4499'],
    exceptionOf: 'c-4498',
  });
  assert.equal(filtered.total, 4500);
  assert.ok(filtered.options.length <= 62);
  const optionIds = filtered.options.map(([id]) => id);
  assert.ok(optionIds.includes('c-4499'));
  assert.ok(optionIds.includes('c-4498'));
  assert.ok(optionIds.includes('c-1'));

  const budgetSmall = networkLayoutBudget(80);
  const budgetLarge = networkLayoutBudget(420);
  assert.equal(budgetSmall.numIter, 2500);
  assert.equal(budgetSmall.collisionPasses, 300);
  assert.equal(budgetLarge.numIter, 900);
  assert.equal(budgetLarge.collisionPasses, 80);

  const precompiled = new RegExp('让价率', 'giu');
  assert.equal(
    highlightSearchText('计算让价率与复核让价率', precompiled),
    '计算<mark>让价率</mark>与复核<mark>让价率</mark>'
  );
});
