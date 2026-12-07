import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../../src/workbench/knowledge/store.mjs';
import { AgentRepository, sourceFingerprint } from '../../src/workbench/agents/agent-store.mjs';
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'luli-agent-store-'));
  const store = new Store(root);
  store.publish([
    { id: 'ops', kind: 'ontology', name: '运营', body: '' },
    { id: 'product', kind: 'ontology', name: '产品', body: '' },
  ]);
  return { root, store, repo: new AgentRepository(store) };
}
test('one Agent configuration is versioned and running tasks keep their frozen definition', () => {
  const { store, repo } = setup();
  const first = repo.definition();
  const run = repo.createRun({ ontologyId: 'ops', requestId: 'first' });
  repo.saveDefinition({ expectedVersion: 1, instructions: '只补全新的来源依据' });
  assert.equal(repo.getRun(run.id).definition.instructions, first.instructions);
  assert.equal(repo.definition().version, 2);
  assert.throws(() => repo.saveDefinition({ expectedVersion: 1, goal: 'stale' }), /配置已更新/);
  store.close();
});
test('MCP retry is idempotent and cannot reuse a request for another ontology or instruction', () => {
  const { store, repo } = setup();
  const request = { ontologyId: 'ops', requestId: 'same', instruction: '补充职责' };
  const a = repo.createRun(request);
  assert.equal(repo.createRun(request).id, a.id);
  assert.throws(() => repo.createRun({ ...request, ontologyId: 'product' }), /不同任务/);
  assert.throws(() => repo.createRun({ ...request, instruction: 'other' }), /不同任务/);
  store.close();
});
test('legacy Agent settings allow every ontology while retaining source limits and historical settings', t => {
  const { store, repo } = setup();
  t.after(() => store.close());
  store.saveSource({ id: 's', ontologyId: 'product', title: '产品资料' });
  store.saveSource({ id: 'other', ontologyId: 'product', title: '其他资料' });
  const legacy = { ontologyIds: ['ops'], sourceIds: ['s'] };
  const current = { ontologyIds: [], sourceIds: ['s'] };
  store.db
    .prepare(
      "UPDATE agent_versions SET payload=json_set(payload,'$.scope',json(?)) WHERE version=1"
    )
    .run(JSON.stringify(legacy));
  store.db
    .prepare("UPDATE agent_directory SET payload=json_set(payload,'$.scope',json(?)) WHERE id=?")
    .run(JSON.stringify(legacy), 'independent-reviewer');

  assert.deepEqual(repo.definition(1).scope, legacy);
  assert.deepEqual(repo.getAgent('ontology-manager').scope, current);
  assert.deepEqual(repo.getAgent('independent-reviewer').scope, current);
  const run = repo.createRun({ ontologyId: 'product', sourceIds: ['s'] });
  assert.equal(run.ontologyId, 'product');
  assert.deepEqual(run.definition.scope, current);
  assert.throws(() => repo.createRun({ ontologyId: 'missing' }), /本体不存在/);
  assert.throws(() => repo.createRun({ ontologyId: 'ops', sourceIds: ['s'] }), /工作范围/);
  assert.throws(() => repo.createRun({ ontologyId: 'product', sourceIds: ['other'] }), /工作范围/);
  assert.deepEqual(repo.saveDefinition({ expectedVersion: 1, scope: legacy }).scope, current);
  assert.deepEqual(repo.saveAgent('independent-reviewer', { scope: legacy }).scope, current);
  assert.deepEqual(repo.definition(1).scope, legacy);
});
test('restart preserves pending work and marks live work interrupted without silently rerunning it', () => {
  const { root, store, repo } = setup();
  const a = repo.createRun({ ontologyId: 'ops', requestId: 'running' }),
    b = repo.createRun({ ontologyId: 'ops', requestId: 'queued' });
  repo.updateRun(a.id, { status: 'running', threadId: 'stored-thread' });
  store.close();
  const reopened = new Store(root),
    again = new AgentRepository(reopened);
  assert.equal(again.getRun(a.id).status, 'interrupted');
  assert.equal(again.getRun(a.id).threadId, 'stored-thread');
  assert.equal(again.nextRun().id, b.id);
  assert.throws(() => again.updateRun(a.id, { status: 'completed' }), /任务已停止/);
  reopened.close();
});
test('source comparison ignores capture clocks but includes images and solved comment changes', () => {
  const a = {
    blocks: [{ id: 'b', text: '原文' }],
    media: [{ id: 'i', asset: 'one' }],
    comments: [{ id: 'c', is_solved: false }],
    source: { coverage: { capturedAt: 'first' } },
  };
  assert.equal(
    sourceFingerprint(a),
    sourceFingerprint({ ...a, source: { coverage: { capturedAt: 'later' } } })
  );
  assert.notEqual(
    sourceFingerprint(a),
    sourceFingerprint({ ...a, media: [{ id: 'i', asset: 'two' }] })
  );
  assert.notEqual(
    sourceFingerprint(a),
    sourceFingerprint({ ...a, comments: [{ id: 'c', is_solved: true }] })
  );
});

test('selected maintenance knowledge is versioned, scoped and retained on retries', t => {
  const root = mkdtempSync(join(tmpdir(), 'luli-knowledge-scope-')),
    store = new Store(root);
  t.after(() => store.close());
  const claim = {
    id: 'claim-a',
    kind: 'claim',
    ontologyId: 'ops',
    name: '知识 A',
    text: '创建任务时的内容',
  };
  store.publish([
    { id: 'ops', kind: 'ontology', name: '测试', body: '' },
    { id: 'other', kind: 'ontology', name: '其他', body: '' },
    claim,
    { ...claim, id: 'claim-b', ontologyId: 'other' },
  ]);
  const repo = new AgentRepository(store),
    generation = store.publication().generation;
  const input = {
    ontologyId: 'ops',
    taskType: 'maintenance',
    knowledgeIds: ['claim-a'],
    knowledgeGeneration: generation,
    expectedGeneration: generation,
    requestId: 'maint-scope',
  };
  const run = repo.createRun(input);
  assert.deepEqual(run.knowledgeIds, ['claim-a']);
  assert.equal(run.knowledgeTargets[0].text, '创建任务时的内容');
  assert.throws(
    () => repo.createRun({ ...input, knowledgeIds: ['claim-b'], requestId: 'outside' }),
    /不在当前本体/
  );
  assert.throws(
    () => repo.createRun({ ...input, knowledgeIds: [], requestId: 'empty' }),
    /待核对知识/
  );
  assert.throws(
    () => repo.createRun({ ...input, taskType: 'extract', requestId: 'wrong-type' }),
    /待核对知识/
  );
  store.publish(
    store.snapshot.records.map(r => (r.id === 'claim-a' ? { ...r, text: '后来修改的内容' } : r))
  );
  assert.equal(repo.createRun(input).id, run.id);
  assert.equal(repo.getRun(run.id).knowledgeTargets[0].text, '创建任务时的内容');
  assert.throws(() => repo.createRun({ ...input, requestId: 'stale' }), /知识已变化/);
});
