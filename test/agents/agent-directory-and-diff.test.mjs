import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentRepository } from '../../src/workbench/agents/agent-store.mjs';
import { Store } from '../../src/workbench/knowledge/store.mjs';
import { boundedPage } from '../../src/workbench/knowledge/knowledge-model.mjs';
import {
  buildBeforeAfterDiff,
  buildChatIncrementalSlice,
  detectSensitiveMinorChanges,
} from '../../src/materials/store/source-diff.mjs';

const newRepo = root => {
  const store = new Store(root);
  return { store, repo: new AgentRepository(store, { recover: false }) };
};
function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'luli-agent-directory-'));
  const { store, repo } = newRepo(root);
  store.publish([{ id: 'ops', kind: 'ontology', name: '纸灯展运营', body: '' }]);
  t.after(() => {
    if (store.db.isOpen) store.close();
  });
  return { store, repo, root };
}

test('initializes six independent agents and reads their built-in skill files', t => {
  const { repo } = setup(t);
  const agents = repo.listAgents();
  assert.deepEqual(
    agents.map(({ id, name, icon }) => [id, name, icon]),
    [
      ['ontology-coordinator', '本体统筹 Agent', 'commander'],
      ['ontology-manager', '本体管理 Agent', 'robot'],
      ['light-verifier', '轻量核对 Agent', 'check'],
      ['independent-reviewer', '独立审查员', 'shield'],
      ['people-org-agent', '人员与组织 Agent', 'org'],
      ['project-agent', '项目跟进 Agent', 'project'],
    ]
  );
  for (const agent of agents) {
    assert.ok(agent.enabled && agent.goal && agent.contextReads.length && agent.permissions.length);
    for (const skill of agent.skills) {
      const file = readFileSync(new URL(`../../${skill.path}`, import.meta.url), 'utf8');
      assert.ok(skill.name && skill.summary && skill.preview && file.includes(skill.preview));
      assert.equal(skill.scope, '内置');
    }
  }
  assert.deepEqual(repo.resolveAgentModel('ontology-coordinator'), {
    model: 'gpt-6.2-sol',
    effort: 'high',
    source: 'override',
  });
  assert.deepEqual(repo.resolveAgentModel('light-verifier'), {
    model: 'gpt-6.1-sol',
    effort: 'low',
    source: 'override',
  });
  assert.deepEqual(repo.resolveAgentModel('ontology-manager'), {
    model: 'gpt-6.1-sol',
    effort: 'high',
    source: 'default',
  });
  assert.equal(repo.getAgent('independent-reviewer').modelMode, 'default_review');
  assert.equal(repo.getAgent('ontology-coordinator').rules.concurrencyLimit, 8);
  assert.equal(repo.getAgent('independent-reviewer').rules.maxReworkRounds, 2);
  assert.throws(() => repo.getAgent('missing'), { status: 404 });
});

test('persists directory edits and synchronizes manager fields with both legacy entry points', t => {
  const { repo, root, store } = setup(t);
  const manager = repo.getAgent('ontology-manager');
  const optional = manager.contextReads.find(item => !item.required);
  const saved = repo.saveAgent(manager.id, {
    expectedVersion: manager.version,
    name: '  纸灯展知识 Agent  ',
    icon: 'project',
    scope: { ontologyIds: ['ops'], sourceIds: [] },
    skills: [{ id: manager.skills[0].id, enabled: false }],
    contextReads: [{ id: optional.id, enabled: false }],
    rules: { allowManualRun: false },
  });
  assert.equal(repo.definition().name, '纸灯展知识 Agent');
  assert.equal(repo.definition(manager.version).name, manager.name);
  assert.deepEqual(repo.definition().scope, saved.scope);
  assert.equal(saved.skills[0].enabled, false);
  assert.equal(saved.contextReads.find(item => item.id === optional.id).enabled, false);
  assert.equal(saved.rules.allowManualRun, false);
  repo.saveDefinition({ expectedVersion: saved.version, name: '活动知识 Agent', enabled: false });
  assert.equal(
    repo.saveAgent('ontology-coordinator', { rules: { concurrencyLimit: 24 } }).rules
      .guardSensitiveMinor,
    true
  );
  assert.equal(
    repo.saveAgent('independent-reviewer', { rules: { maxReworkRounds: 5 } }).rules.maxReworkRounds,
    5
  );
  for (const patch of [
    { name: ' ' },
    { icon: 'missing' },
    { modelMode: 'invalid' },
    { skills: [{ id: 'missing', enabled: true }] },
    { contextReads: [{ id: 'c-frozen', enabled: false }] },
  ])
    assert.throws(() => repo.saveAgent(manager.id, patch), { status: 400 });
  assert.equal(repo.definition().version, saved.version + 1);
  assert.throws(() => repo.saveAgent('ontology-coordinator', { rules: { concurrencyLimit: 25 } }), {
    status: 400,
  });
  assert.throws(() => repo.saveAgent('independent-reviewer', { rules: { maxReworkRounds: 0 } }), {
    status: 400,
  });
  assert.throws(() => repo.saveAgent(manager.id, { expectedVersion: manager.version }), {
    status: 409,
  });
  store.close();
  const reopened = newRepo(root);
  t.after(() => reopened.store.close());
  const current = reopened.repo.getAgent(manager.id);
  assert.equal(current.name, '活动知识 Agent');
  assert.equal(current.enabled, false);
  assert.equal(current.icon, 'project');
  assert.equal(current.skills[0].enabled, false);
  assert.equal(current.contextReads.find(item => item.id === optional.id).enabled, false);
  assert.equal(current.rules.allowManualRun, false);
});

test('inherits current defaults, preserves legacy role overrides and freezes queued models', t => {
  const { repo } = setup(t);
  const execute = { model: 'test-execute', effort: 'medium' };
  const review = { model: 'test-review', effort: 'max' };
  repo.saveModelDefaults({ expectedVersion: 1, execute, review });
  assert.deepEqual(repo.resolveAgentModel('project-agent'), { ...execute, source: 'default' });
  assert.deepEqual(repo.resolveAgentModel('independent-reviewer'), {
    ...review,
    source: 'default',
  });
  const id = 'ontology-manager';
  const initial = repo.createRun({ ontologyId: 'ops' });
  const legacyReview = { model: 'legacy-review', effort: 'low' };
  repo.saveDefinition({
    expectedVersion: 1,
    expectedDefaultsVersion: 2,
    modelOverrides: { execute: null, review: legacyReview },
  });
  repo.saveAgent(id, { modelMode: 'default_review' });
  assert.deepEqual(repo.resolveAgentModel(id), { ...review, source: 'default' });
  assert.equal(repo.definition().model, review.model);
  assert.equal(repo.definition().reviewModel, legacyReview.model);
  const newReview = { model: 'new-review', effort: 'high' };
  repo.saveModelDefaults({ expectedVersion: 2, execute, review: newReview });
  assert.equal(repo.definition().model, newReview.model);
  assert.equal(repo.getRun(initial.id).definition.model, execute.model);
  assert.equal(repo.definition(3).model, review.model);
  repo.saveAgent(id, { modelMode: 'override', model: 'test-override', effort: 'xhigh' });
  assert.equal(repo.definition().modelOverrides.execute.model, 'test-override');
  repo.saveDefinition({ expectedVersion: 4, model: 'legacy-override', effort: 'low' });
  assert.deepEqual(repo.resolveAgentModel(id), {
    model: 'legacy-override',
    effort: 'low',
    source: 'override',
  });
  repo.saveAgent(id, { modelMode: 'default_execute' });
  assert.deepEqual(repo.resolveAgentModel(id), { ...execute, source: 'default' });
  assert.equal(repo.definition().modelOverrides.execute, null);
  repo.saveAgent('people-org-agent', {
    modelMode: 'override',
    model: 'test-people',
    effort: 'high',
  });
  assert.equal(repo.resolveAgentModel('people-org-agent').model, 'test-people');
});

test('stores, filters, updates and removes batches from active history', t => {
  const { repo } = setup(t);
  const batch = repo.createBatch({
    ontologyId: 'ops',
    syncRunId: 'sync-a',
    source: 'sync',
    title: '展位登记',
  });
  repo.createBatch({ ontologyId: 'ops', source: 'manual', title: '照明验收' });
  assert.equal(repo.findBatchBySyncRun('sync-a').id, batch.id);
  const updated = repo.updateBatch(batch.id, { status: 'completed', lanes: ['a', 'b'] });
  assert.equal(updated.updatedAt >= batch.updatedAt, true);
  assert.equal(updated.createdAt, batch.createdAt);
  assert.deepEqual(
    repo.listBatches({
      ontologyId: 'ops',
      source: 'sync',
      status: 'completed',
      q: '展位',
      limit: 1,
    }),
    [updated]
  );
  assert.deepEqual(
    repo.listBatches({ source: 'manual' }).map(item => item.title),
    ['照明验收']
  );
  repo.deleteBatch(batch.id);
  assert.throws(() => repo.getBatch(batch.id), { status: 404 });
  assert.equal(repo.findBatchBySyncRun('sync-a'), null);
  assert.deepEqual(repo.listBatches({ q: '展位' }), []);
});

const message = (id, createdAt, extra = {}) => ({
  id: 'block-' + id,
  messageId: id,
  type: 'message',
  createdAt,
  text: `纸灯展消息 ${id}`,
  ...extra,
});
const day = n => `2026-12-0${n}T00:00:00.000Z`;

test('derives the chat checkpoint from a completed run using only its frozen message scope', t => {
  const { store, repo } = setup(t);
  const scoped = [message('one', day(1)), message('two', day(2))];
  const blocks = [...scoped, message('three', day(3))];
  const source = store.saveSource(
    { id: 'chat', ontologyId: 'ops', title: '纸灯展登记群', kind: 'chat' },
    {
      source: { id: 'chat', kind: 'chat' },
      original: { text: '群聊归档' },
      blocks,
    }
  );
  assert.equal(repo.getWatermark('ops', 'chat'), null);
  const run = repo.createRun({ ontologyId: 'ops', sourceIds: ['chat'] });
  const version = { id: 'chat', kind: 'chat', snapshotId: source.snapshotId };
  repo.updateRun(run.id, { status: 'running' });
  repo.updateRun(run.id, {
    status: 'completed',
    sourceVersions: [{ ...version, blockIds: scoped.map(block => block.id) }],
  });
  const partial = repo.createRun({ ontologyId: 'ops', sourceIds: ['chat'] });
  repo.updateRun(partial.id, { status: 'running' });
  repo.updateRun(partial.id, { status: 'partial', sourceVersions: [version] });
  const baseline = repo.getWatermark('ops', 'chat');
  assert.equal(baseline.snapshotId, source.snapshotId);
  assert.equal(baseline.lastMessageId, 'two');
  assert.equal(baseline.lastMessageAt, day(2));
  assert.deepEqual(baseline.processedMessageIds, ['one', 'two']);
  assert.deepEqual(buildChatIncrementalSlice({ blocks }, baseline).newBlockIds, ['block-three']);
  const saved = repo.setWatermark('ops', 'chat', {
    snapshotId: source.snapshotId,
    lastMessageId: 'three',
    lastMessageAt: day(3),
  });
  assert.equal(saved.lastMessageId, 'three');
  assert.deepEqual(repo.getWatermark('ops', 'chat'), saved);
  assert.equal(repo.setWatermark('ops', 'chat', baseline).lastMessageId, 'three');
  assert.equal(repo.getWatermark('other', 'chat'), null);
});

test('returns the complete ordered conversation, including full prompt and tool payload', t => {
  const { repo } = setup(t);
  const run = repo.createRun({ ontologyId: 'ops' });
  const meta = { threadId: 'review-thread', stage: 'review' };
  const prompt = '核对原文'.repeat(5000);
  repo.logCodexPrompt(run.id, prompt, meta);
  repo.logCodexTool(run.id, {
    ...meta,
    tool: 'read_source',
    summary: '回读展位规则',
    input: { blockId: 'row-1', Cookie: 'fake-cookie' },
    output: { text: '备注' },
  });
  repo.log(run.id, 'message', '已读表头', meta);
  repo.log(run.id, 'instruction', '核对金额单位');
  for (let i = 0; i < 201; i++) repo.log(run.id, 'system', '记录原文进度');
  const entries = repo.transcript(run.id);
  assert.equal(entries.length, 205);
  assert.deepEqual(
    entries.slice(0, 5).map(event => event.type),
    ['prompt', 'tool', 'message', 'instruction', 'system']
  );
  assert.equal(entries[0].text, prompt);
  assert.equal(entries[1].threadId, meta.threadId);
  assert.equal(entries[1].stage, meta.stage);
  assert.deepEqual(entries[1].payload.input, { blockId: 'row-1', Cookie: '[已隐藏凭证]' });
  assert.deepEqual(entries[1].payload.output, { text: '备注' });
  assert.ok(
    entries.every((item, i) => Date.parse(item.createdAt) && (!i || item.id > entries[i - 1].id))
  );
});

test('builds before and after excerpts with deleted text and native table headings', () => {
  const header = {
    id: 'head',
    type: 'row',
    table: 'booths',
    row: 1,
    text: '摊位 | 费用',
    cells: ['摊位', '费用'],
  };
  const oldRow = {
    id: 'row',
    type: 'row',
    table: 'booths',
    row: 2,
    heading: '招募 / 收费',
    text: '木工 | 2000 元',
  };
  const newRow = { ...oldRow, text: '木工 | 3000 元' };
  const oldParagraph = { id: 'scope', heading: '适用范围', text: '含手作摊位。' };
  const added = { id: 'new', text: '统一领取徽章。' };
  const before = { blocks: [header, oldRow, oldParagraph] };
  const after = { blocks: [header, newRow, added] };
  assert.deepEqual(buildBeforeAfterDiff(before, after), {
    changed: [
      {
        blockId: 'row',
        beforeText: oldRow.text,
        afterText: newRow.text,
        sectionHeading: '招募 / 收费',
        tableId: 'booths',
        row: 2,
        tableHeaderRow: header.text,
      },
    ],
    deleted: [
      {
        blockId: 'scope',
        deletedText: oldParagraph.text,
        sectionHeading: '适用范围',
        tableHeaderRow: null,
        tableId: null,
        row: null,
      },
    ],
    added: [
      {
        blockId: 'new',
        afterText: added.text,
        sectionHeading: '',
        tableHeaderRow: null,
        tableId: null,
        row: null,
      },
    ],
    headerBlockIds: ['head'],
    sensitiveCheck: { sensitive: true, reasons: ['数字', '金额', '范围、条件或否定'] },
    zeroContentChange: false,
  });
  assert.equal(
    buildBeforeAfterDiff(before, {
      blocks: [header, { ...oldRow, text: `  ${oldRow.text}\n` }, oldParagraph],
    }).zeroContentChange,
    true
  );
  assert.equal(
    buildBeforeAfterDiff(before, { ...before, comments: [{ id: 'comment', text: '入口待确认' }] })
      .zeroContentChange,
    false
  );
  assert.equal(
    buildBeforeAfterDiff(before, { ...before, media: [{ id: 'photo', asset: 'new.png' }] })
      .zeroContentChange,
    false
  );
  const withImage = { ...before, media: [{ id: 'photo', asset: 'same.png', capturedAt: day(1) }] };
  assert.equal(
    buildBeforeAfterDiff(withImage, {
      ...before,
      media: [{ id: 'photo', asset: 'same.png', capturedAt: day(2) }],
    }).zeroContentChange,
    true
  );
});

test('flags sensitive terms in either edition, including deleted text', () => {
  assert.deepEqual(detectSensitiveMinorChanges([{ beforeText: '微章', afterText: '徽章' }]), {
    sensitive: false,
    reasons: [],
  });
  for (const [beforeText, afterText] of [
    ['2000元', '3000元'],
    ['12月1日', '12月2日'],
    ['含手作摊', '不含手作摊'],
    ['10％', '15%'],
    ['门槛待定', '门槛降低'],
  ])
    assert.equal(detectSensitiveMinorChanges([{ beforeText, afterText }]).sensitive, true);
  assert.equal(detectSensitiveMinorChanges([{ deletedText: '截止日期待补' }]).sensitive, true);
});

test('selects new and backfilled chat messages and resolves replies by message or block id', () => {
  const blocks = [
    message('old', day(1)),
    message('gap', day(1), { replyTo: 'old' }),
    message('cursor', day(2)),
    message('new', '1796256000000', { parentId: 'block-cursor' }),
    { id: 'image', type: 'image' },
  ];
  const watermark = {
    lastMessageAt: day(2),
    lastMessageId: 'cursor',
    processedMessageIds: new Set(['old', 'cursor']),
  };
  assert.deepEqual(buildChatIncrementalSlice({ blocks }, watermark), {
    newBlockIds: ['block-gap', 'block-new'],
    replyContextBlockIds: ['block-old', 'block-cursor'],
    totalNewCount: 2,
    latestMessageId: 'new',
    latestMessageAt: '1796256000000',
    zeroContentChange: false,
  });
  const backfill = buildChatIncrementalSlice({ blocks: blocks.slice(0, 3) }, watermark);
  assert.equal(backfill.latestMessageId, 'cursor');
  assert.equal(backfill.latestMessageAt, day(2));
  assert.equal(
    buildChatIncrementalSlice({ blocks: [blocks[0], blocks[2]] }, watermark).zeroContentChange,
    true
  );
});

test('uses the larger default page budget and respects an explicit smaller budget', () => {
  const items = ['a'.repeat(8000), 'b'.repeat(8000), 'c'.repeat(8000)];
  assert.deepEqual(boundedPage(items).items, items);
  assert.equal(boundedPage(items, { maxBytes: 12000 }).nextOffset, 1);
  const wrapper = { sourceId: 'doc', snapshotId: 'frozen' };
  const fragments = items.map((jsonFragment, index) => ({
    jsonFragment,
    part: index + 1,
    parts: items.length,
  }));
  assert.equal(boundedPage(fragments, { wrapper }).nextOffset, 1);
  assert.equal(boundedPage(fragments, { wrapper, maxBytes: 36000 }).nextOffset, null);
});
