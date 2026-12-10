import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { agentView } from '../../public/agents/agent-view.mjs';
import {
  agentConfigInput,
  agentConfigView,
  modelSettingsView,
} from '../../public/agents/agent-model-settings.mjs';
import { batchTimelineView } from '../../public/agents/agent-run-chart.mjs';
import { batchRunDrawerView, historyView } from '../../public/agents/agent-run-view.mjs';
import { libraryActionButtons, librarySelectionBar } from '../../public/materials/catalog-ui.mjs';
import {
  collectionSteps,
  dispatchAgent,
  followUpInput,
  renderBatchSync,
  renderConcurrency,
  renderFollowUp,
} from '../../public/materials/material-sync-ui.mjs';

const [coordinator, manager, verifier, reviewer, people, projects] = [
  ['ontology-coordinator', '本体统筹 Agent', 'commander'],
  ['ontology-manager', '本体管理 Agent', 'robot'],
  ['light-verifier', '轻量核对 Agent', 'check'],
  ['independent-reviewer', '独立审查员', 'shield'],
  ['people-org-agent', '人员与组织 Agent', 'org'],
  ['project-agent', '项目跟进 Agent', 'project'],
].map(([id, name, icon]) => ({
  id,
  name,
  icon,
  role: '业务职责',
  version: 4,
  enabled: true,
  modelMode: id === 'independent-reviewer' ? 'default_review' : 'default_execute',
  effectiveModel: { model: 'gpt-execute', effort: 'high' },
}));
const agents = [coordinator, manager, verifier, reviewer, people, projects];
coordinator.rules = { concurrencyLimit: 6, deferPendingGaps: true, guardSensitiveMinor: true };
reviewer.rules = { maxReworkRounds: 2 };
const ontologies = [{ id: 'ops', name: '活动运营', kind: 'ontology' }];
const defaults = {
  version: 2,
  execute: { model: 'gpt-execute', effort: 'high' },
  review: { model: 'gpt-review', effort: 'xhigh' },
};

test('Agent 清单逐行展示六个身份，默认模型设置使用同一目录', () => {
  const data = { agents, defaults, ontologies, records: ontologies };
  const view = agentView({ ontology: 'ops', data, agentTab: 'list' });
  assert.equal((view.match(/<tbody>.*?<\/tbody>/s)[0].match(/<tr>/g) || []).length, 6);
  for (const { id, name } of agents) {
    assert.match(view, new RegExp('data-action="agent-detail" data-id="' + id + '"'));
    assert.ok(view.includes(name));
  }
  for (const column of ['职责', '作业手册与上下文', '模型与推理强度', '状态', '操作']) {
    assert.ok(view.includes('<th>' + column + '</th>'));
  }
  assert.match(view, /默认模型设置/);
  const models = modelSettingsView({
    snapshot: data,
    draft: { values: { execute: defaults.execute, review: defaults.review } },
  });
  assert.doesNotMatch(models, /DeepSeek API 配置/);
  assert.equal((models.match(/data-action="agent-model-detail"/g) || []).length, 6);
  const renamed = agentView({
    ontology: 'ops',
    data: {
      ...data,
      agents: [{ ...coordinator, name: '活动统筹', icon: 'project' }, ...agents.slice(1)],
    },
  });
  assert.match(renamed, /活动统筹/);
  assert.doesNotMatch(renamed, /本体统筹 Agent/);
});

test('配置抽屉省去本体勾选，保留必读上下文和保存版本', () => {
  const agent = {
    ...coordinator,
    goal: '统筹任务',
    instructions: '核对证据',
    scope: { ontologyIds: ['ops', 'archived'], sourceIds: ['source-1'] },
    skills: [
      { id: 'method', name: '资料初筛', scope: '内置', preview: '核对原文 <范围>', enabled: true },
    ],
    contextReads: [
      { id: 'guide', label: '本体指南', required: true },
      { id: 'extra', label: '资料原图' },
    ],
    permissions: [
      { label: '指南', mode: 'read' },
      { label: '批次记录', mode: 'write' },
      { label: '知识正文', mode: 'deny' },
    ],
  };
  const markup = agentConfigView(agent, { defaults, ontologies });
  assert.doesNotMatch(markup, /作用本体|name="ontology:/);
  assert.deepEqual(
    [...markup.matchAll(/<h3>\d\. ([^<]+)/g)].map(match => match[1]),
    [
      '基础信息',
      '目标与工作要求',
      '作业手册（Skills）',
      '读取的本体与资料上下文 · 读写权限',
      '模型与运行规则',
    ]
  );
  assert.equal((markup.match(/type="radio" name="icon"/g) || []).length, 6);
  assert.match(markup, /<details><summary[^>]*>查看要点<\/summary>/);
  assert.match(markup, /核对原文 &lt;范围&gt;/);
  assert.match(markup, /name="context:guide" checked disabled/);
  assert.match(markup, /name="context:extra"><span>资料原图/);
  assert.match(markup, /只读 · 指南[\s\S]*可写 · 批次记录[\s\S]*禁止 · 知识正文/);
  assert.match(markup, /name="model" disabled/);
  assert.match(markup, /name="rule:concurrencyLimit" type="number" min="1" max="24"/);
  assert.match(
    agentConfigView(reviewer, { defaults, ontologies }),
    /name="rule:maxReworkRounds".*max="5"/
  );

  const values = new URLSearchParams({
    name: ' 新名称 ',
    icon: 'project',
    role: agent.role,
    goal: agent.goal,
    instructions: agent.instructions,
    enabled: 'on',
    modelMode: 'default_review',
    'ontology:ops': 'on',
    'context:extra': 'on',
    'rule:concurrencyLimit': '3',
    'rule:guardSensitiveMinor': 'on',
  });
  assert.deepEqual(agentConfigInput(agent, defaults, values), {
    id: coordinator.id,
    expectedVersion: 4,
    expectedDefaultsVersion: 2,
    name: '新名称',
    icon: 'project',
    role: agent.role,
    goal: agent.goal,
    instructions: agent.instructions,
    enabled: true,
    modelMode: 'default_review',
    ...defaults.review,
    skills: [{ id: 'method', enabled: false }],
    contextReads: [
      { id: 'guide', enabled: true },
      { id: 'extra', enabled: true },
    ],
    rules: { concurrencyLimit: 3, deferPendingGaps: false, guardSensitiveMinor: true },
  });
});

const call = {
  key: 'call-1',
  actor: manager.name,
  thread: 'session-1',
  start: 1000,
  end: 2000,
  duration: 1000,
  model: 'actual-model',
  effort: 'high',
  tokens: { total: 42000, input: 36000, cached: 8000, output: 6000 },
  outcome: 'completed',
  turns: [
    { kind: 'prompt', actor: '工作台', body: '核对改动的段落。' },
    { kind: 'tool', summary: '读取原文', body: '工具明细 <需转义>' },
    { kind: 'reply', actor: 'Codex', body: '已完成核对。' },
  ],
};
const execute = {
  key: 'doc-1:exec',
  runId: 'doc-1',
  kind: 'execute',
  badge: '#1 提炼',
  title: '活动规则与分工',
  version: 'V2.1 · 仅修改小节上限',
  agentId: manager.id,
  model: call.model,
  effort: call.effort,
  status: 'running',
  summary: '核对最新规则及对应原文。',
  durationMs: 1000,
  tokens: 42000,
  call,
  diffPreview: { before: '旧规则', after: '新规则' },
  records: [{ verb: '更新', name: '分工说明', state: 'pending' }],
};
const batch = {
  id: 'batch-1',
  title: '活动资料整理',
  ontologyId: 'ops',
  triggerType: 'manual_batch',
  triggerLabel: '手工批量',
  syncRunId: 'sync-1',
  status: 'running',
  concurrency: 3,
  createdAt: '2026-12-03T10:00:00.000Z',
  durationMs: 30000,
  totalTokens: 90000,
  agentIds: [{ id: manager.id, name: '启动时的名字', model: 'actual-model', effort: 'high' }],
  steps: {
    prep: { agentId: coordinator.id, runId: 'prep', status: 'completed' },
    step2Runs: [
      { ...execute, key: 'light:exec', kind: 'light', badge: '轻量核对', agentId: verifier.id },
      execute,
      { ...execute, key: 'doc-1:review', kind: 'review', badge: '#1 审查', agentId: reviewer.id },
    ],
    wrap: { agentId: coordinator.id, status: 'pending' },
  },
  timeline: {
    wallTicks: ['18:00:00', '18:00:30'],
    foldedTicks: ['00:00', '00:20'],
    parallelSpan: { leftPct: 10, widthPct: 70 },
    foldedParallelSpan: { leftPct: 0, widthPct: 100 },
    waitMs: 10000,
    waitGaps: [{ start: 2000, end: 12000 }],
    lanes: [
      {
        id: 'doc-1',
        laneIndex: 1,
        title: execute.title,
        segs: [
          {
            l: 10,
            w: 35,
            cls: 'is-execute',
            runKey: execute.key,
            callKey: call.key,
            title: execute.title,
          },
        ],
        foldedSegs: [
          {
            l: 0,
            w: 50,
            cls: 'is-execute',
            runKey: execute.key,
            callKey: call.key,
            title: execute.title,
          },
        ],
      },
    ],
  },
};

test('批次详情按概览、固定列步骤、时间线呈现，各次 Agent 执行独立成行', async () => {
  const view = historyView({
    id: batch.id,
    ontology: 'ops',
    data: { agents, ontologies },
    batchDetail: batch,
  });
  for (const [first, second] of [
    ['批次概览', '执行步骤'],
    ['执行步骤', '任务全程时间线'],
  ]) {
    assert.ok(view.indexOf(first) !== -1 && view.indexOf(first) < view.indexOf(second));
  }
  assert.match(view, /rh-steps-table/);
  const css = await readFile(
    new URL('../../public/styles/agent-run-history.css', import.meta.url),
    'utf8'
  );
  assert.match(css, /\.rh-steps-table\s*{[^}]*table-layout:\s*fixed/);
  assert.equal((view.match(/class="is-step-sub"/g) || []).length, 3);
  assert.match(view, /title="活动规则与分工 · V2\.1 · 仅修改小节上限"/);
  assert.doesNotMatch(view, /class="badge[^"]*">[^<]*仅修改小节上限/);
  assert.match(view, /data-action="history-stop-lane" data-id="batch-1" data-run-id="doc-1"/);
  assert.match(view, /rh-span-bar/);
  assert.match(view, /rh-legend[\s\S]*剔除等待时间/);
  const folded = batchTimelineView(batch, true);
  assert.match(folded, /00:20/);
  assert.match(folded, /data-key="doc-1:exec" data-call="call-1"\s+data-tab="codex"/);
});

test('单 Agent 抽屉独立显示实际会话、用量和产物', () => {
  const info = batchRunDrawerView(execute, manager);
  assert.match(info, /信息与结果[\s\S]*Codex 会话记录/);
  assert.match(info, /会话 ID[\s\S]*session-1[\s\S]*复制会话 ID/);
  assert.match(info, /总计 4\.20 · 输入 3\.60 · 缓存命中 0\.80 · 输出 0\.60/);
  assert.match(info, /改动前后原文对照[\s\S]*旧规则[\s\S]*新规则[\s\S]*逐条处理结果/);
  const codex = batchRunDrawerView(execute, manager, 'codex');
  assert.match(codex, /工作台唤起 Codex[\s\S]*<details[^>]*>[\s\S]*工具调用[\s\S]*Codex 回复/);
  assert.match(codex, /工具明细 &lt;需转义&gt;/);
  assert.doesNotMatch(codex, /切换 Codex 会话|<select/);
});

test('批次和旧单次运行共用列表，保留旧详情入口', () => {
  const view = historyView({
    ontology: 'ops',
    data: { agents, records: ontologies },
    batchIndex: [batch],
    runIndex: [
      { id: 'old-1', title: '旧版单次运行', sources: [], status: '已完成', reviewer: true },
    ],
  });
  assert.match(view, /data-action="agent-batch" data-id="batch-1"/);
  assert.match(view, /data-action="agent-run" data-id="old-1"/);
  assert.deepEqual(
    [...view.matchAll(/<th scope="col" class="rh-number">([^<]+)<\/th>/g)].map(match => match[1]),
    ['Agent 并发数', '耗时', 'Token（万）']
  );
  assert.match(view, /独立审查员/);
  assert.match(view, /data-tip="模型：actual-model · 推理强度：high"/);
  assert.doesNotMatch(view, /<th[^>]*>模型/);
});

test('并发控件按数量和队列选择展示调度 Agent，资料显示版本与待补项', () => {
  const renamed = [{ ...coordinator, name: '活动统筹' }, ...agents.slice(1)];
  const options = renderConcurrency({ agents: renamed, itemCount: 3 });
  assert.match(options, /按需并发（上限 6）/);
  assert.match(options, /单一队列（并发数：1）/);
  assert.match(options, /data-dispatch-agent[\s\S]*活动统筹/);
  assert.equal(dispatchAgent(renamed, 'single', 3).id, manager.id);
  assert.equal(dispatchAgent(renamed, 'auto', 1).id, manager.id);
  assert.match(
    renderFollowUp({ agents: renamed, ontologies, value: { enabled: true } }),
    /目标本体[\s\S]*活动运营[\s\S]*Agent 并发数[\s\S]*超长资料暂缓自动提炼（转人工确认）[\s\S]*单份段落上限[\s\S]*必看图片上限/
  );
  const markup = renderBatchSync({
    items: [
      { id: 'doc', title: '工作安排', kind: 'document', versionLabel: 'V3', pendingCount: 2 },
      { id: 'meeting', title: '会议', kind: 'meeting', versionLabel: 'V2.1' },
      { id: 'manual', title: '手工材料', kind: 'manual' },
    ],
    selected: new Set(['doc']),
  });
  assert.match(markup, /name="syncSources" value="doc"[^>]* checked/);
  assert.match(markup, /V3[\s\S]*待补 2 项[\s\S]*V2\.1/);
  assert.doesNotMatch(markup, /手工材料/);
  assert.deepEqual(
    followUpInput(new URLSearchParams({ followUpOntology: 'ops', concurrencyMode: 'single' })),
    {
      enabled: true,
      ontologyId: 'ops',
      concurrencyMode: 'single',
      deferPendingGaps: true,
      updateOverview: false,
      guardOversized: true,
      maxAutoBlocks: 800,
      maxAutoImages: 30,
    }
  );
});

test('采集记录分别使用资料核验结果和本体整理批次状态', () => {
  const task = {
    id: 'sync-1',
    phase: 'completed',
    items: [{ sourceId: 'doc', state: 'saved' }],
    step1Items: [{}],
    step2: { status: 'running', batchId: 'batch-1', concurrencyMode: 'single', ontologyId: 'ops' },
  };
  const [one, two] = collectionSteps(task, agents, ontologies);
  assert.equal(one.label, '资料同步与可读核验');
  assert.equal(one.status, 'completed');
  assert.match(one.actor, /资料服务/);
  assert.equal(two.status, 'running');
  assert.equal(two.batchId, 'batch-1');
  assert.equal(two.scope, '活动运营');
  assert.equal(two.canLaunch, false);
  assert.equal(collectionSteps({ ...task, step2: {} }, agents, ontologies)[1].canLaunch, true);
});

test('资料库按当前选择显示次按钮，把其他入口收进独立菜单', () => {
  for (const kind of ['document', 'chat', 'meeting', 'manual']) {
    for (const selected of [false, true]) {
      const [menu, secondary] = libraryActionButtons(kind, selected).split('</details>');
      assert.match(menu, /data-action-menu="more"/);
      assert.match(menu, /aria-label="更多资料操作"/);
      assert.match(menu, /data-removal-action="history">查看删除记录/);
      assert.equal(menu.includes('data-removal-action="bulk"'), selected);
      assert.equal(menu.includes('role="separator"'), selected);
      assert.match(secondary, /<svg [^>]*aria-hidden="true"/);
      if (kind === 'manual') {
        assert.match(secondary, /data-action="manual".*添加人工材料/);
        assert.doesNotMatch(menu, /导入来源|批量更新来源/);
        if (selected) assert.match(menu, /删除所选材料/);
      } else if (selected) {
        assert.match(secondary, /data-action="record-updates".*更新所选/);
        assert.match(menu, /导入来源…/);
        assert.match(menu, /删除所选来源…/);
      } else {
        assert.match(secondary, /data-action="batch".*导入来源/);
        assert.match(menu, /批量更新来源…/);
      }
    }
  }
  const bar = librarySelectionBar();
  assert.match(bar, /data-record-selection hidden/);
  assert.match(bar, /清空选择/);
  assert.doesNotMatch(bar, /删除|更新|提炼/);
});

test('旧采集记录与尚未生成步骤的批次可在字段为空时打开', () => {
  const markup = historyView({
    id: 'empty-batch',
    ontology: 'ops',
    data: { agents: null, records: ontologies },
    batchDetail: {
      id: 'empty-batch',
      status: 'queued',
      steps: { prep: null, step2Runs: null, wrap: null },
      timeline: null,
    },
  });
  assert.match(markup, /排队中[\s\S]*0 次 Agent 执行[\s\S]*时间未记录/);
  const [, step] = collectionSteps({ phase: 'completed', items: [], step1: null, step2: null });
  assert.equal(step.status, 'none');
  assert.equal(step.canLaunch, false);
});
