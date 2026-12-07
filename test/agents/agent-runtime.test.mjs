import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../../src/workbench/knowledge/store.mjs';
import { SourceService } from '../../src/materials/store/source-service.mjs';
import { AgentRuntime } from '../../src/workbench/agents/agent-runtime.mjs';
function setup(executor) {
  const root = mkdtempSync(join(tmpdir(), 'luli-runtime-')),
    store = new Store(root);
  store.publish([{ id: 'ops', kind: 'ontology', name: '运营', body: '' }]);
  const source = { id: 'source', ontologyId: 'ops', title: '原始访谈', kind: 'chat' };
  store.saveSource(source, {
    source,
    blocks: [
      { id: 'b', text: '长期保持稳定供给的商品称为长青品。李明担任行业负责人，负责家居行业招选。' },
    ],
    components: [],
    media: [],
  });
  const sources = new SourceService(store, { codeRoot: process.cwd() }),
    runtime = new AgentRuntime(store, sources, {
      codeRoot: process.cwd(),
      automatic: false,
      executor,
    });
  return { store, sources, runtime };
}
const candidate = snapshotId => ({
  id: 'evergreen',
  kind: 'concept',
  ontologyId: 'ops',
  name: '长青品',
  category: '货盘',
  body: '长期保持稳定供给的商品。',
  evidence: [
    { sourceId: 'source', snapshotId, blockId: 'b', quote: '长期保持稳定供给的商品称为长青品。' },
  ],
});
test('reads frozen evidence, adopts low-risk knowledge, avoids model on unchanged source and ignores own outbox', async () => {
  let calls = 0;
  const { store, runtime } = setup(async ({ run, tool }) => {
    calls++;
    const v = run.sourceVersions[0];
    await tool('read_source', { sourceId: 'source' }, 'read');
    await tool(
      'submit_changes',
      { records: [candidate(v.snapshotId)], reason: '补充来源直接定义的货盘概念' },
      'write'
    );
    await tool('finish', { summary: '已收录长青品' });
  });
  const first = runtime.repo.createRun({ ontologyId: 'ops', refresh: false });
  await runtime.execute(first);
  assert.equal(runtime.repo.getRun(first.id).status, 'completed');
  assert.equal(store.snapshot.records.find(r => r.id === 'evergreen').adoptedBy, 'agent');
  const second = runtime.repo.createRun({ ontologyId: 'ops', refresh: false });
  await runtime.execute(second);
  assert.equal(calls, 1);
  assert.match(runtime.repo.getRun(second.id).summary, /无需调用模型/);
  runtime.repo.saveDefinition({
    expectedVersion: 1,
    triggers: { ...runtime.repo.definition().triggers, daily: false },
  });
  for (const e of runtime.repo.pendingEvents().filter(e => e.type === 'source'))
    runtime.repo.consumeEvent(e.id);
  await runtime.tick();
  assert.equal(runtime.repo.pendingEvents().length, 0);
  await runtime.close();
  store.close();
});
test('fabricated quotes and unread blocks cannot be adopted, while responsibility changes enter one atomic review', async () => {
  const { store, runtime } = setup(async ({ run, tool }) => {
    const record = candidate(run.sourceVersions[0].snapshotId);
    await assert.rejects(tool('submit_changes', { records: [record], reason: 'new' }), /读完/);
    await tool('read_source', { sourceId: 'source' });
    await assert.rejects(
      tool('submit_changes', {
        records: [{ ...record, evidence: [{ ...record.evidence[0], quote: '这句话是伪造的' }] }],
        reason: 'new',
      }),
      /不匹配/
    );
    const role = {
      ...record,
      id: 'role',
      kind: 'role',
      name: '行业负责人',
      body: '负责家居行业招选。',
      evidence: [{ ...record.evidence[0], quote: '李明担任行业负责人，负责家居行业招选。' }],
    };
    const person = {
      ...role,
      id: 'person',
      kind: 'person',
      name: '李明',
      ontologyIds: ['ops'],
      aliases: [],
    };
    delete person.ontologyId;
    const assignment = {
      ...role,
      id: 'assignment',
      kind: 'assignment',
      name: '李明 / 行业负责人',
      personId: 'person',
      roleId: 'role',
      scope: '家居行业',
    };
    const result = await tool(
      'submit_changes',
      { records: [role, person, assignment], reason: '访谈说明职责' },
      'write'
    );
    assert.equal(result.state, 'pending');
    store.mutate({
      operationId: 'accept',
      expectedGeneration: store.publication().generation,
      action: 'review',
      proposalId: result.proposalId,
      decision: 'accepted',
    });
    assert.ok(store.snapshot.records.some(r => r.id === 'assignment'));
    await tool('finish', { summary: '职责已核对' });
  });
  await runtime.execute(runtime.repo.createRun({ ontologyId: 'ops', refresh: false }));
  assert.equal(runtime.repo.listRuns()[0].status, 'completed');
  await runtime.close();
  store.close();
});
test('finish cannot label unread images complete; image evidence is separately audited', async () => {
  const { store, runtime } = setup(async ({ tool }) => {
    await tool('read_source', { sourceId: 'source' });
    const before = await tool('finish', { summary: 'done' });
    assert.equal(before.complete, false);
    assert.match(before.remaining[0].description, /原图/);
    await tool('read_image', {
      sourceId: 'source',
      mediaId: 'image',
      region: { left: 0, top: 0, width: 1, height: 1 },
    });
    assert.equal((await tool('finish', { summary: '已看局部' })).complete, false);
    const image = await tool('read_image', { sourceId: 'source', mediaId: 'image' });
    assert.equal(image.contentItems[1].type, 'inputImage');
    await tool('finish', { summary: '已看图' });
  });
  const s = store.getSource('source'),
    snap = structuredClone(store.readSnapshot(s.snapshotId)),
    asset = 'a'.repeat(64) + '.png';
  const pixel = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
    'base64'
  );
  writeFileSync(join(store.rawRoot, 'assets', asset), pixel);
  snap.media = [{ id: 'image', asset, mime: 'image/png' }];
  store.saveSource(s, snap);
  await runtime.execute(runtime.repo.createRun({ ontologyId: 'ops', refresh: false }));
  assert.equal(runtime.repo.listRuns()[0].status, 'completed');
  await runtime.close();
  store.close();
});
test('manual knowledge cannot be silently overwritten, publication remains safe after concurrent edits', async () => {
  const { store, runtime } = setup(async ({ run, tool }) => {
    const candidateRecord = candidate(run.sourceVersions[0].snapshotId);
    await tool('read_source', { sourceId: 'source' });
    store.mutate({
      action: 'upsert',
      operationId: 'human',
      expectedGeneration: store.publication().generation,
      record: { ...candidateRecord, body: '用户已校正的范围' },
    });
    await assert.rejects(
      tool('submit_changes', { records: [candidateRecord], reason: 'update' }),
      /已在分析后更新/
    );
    await tool('finish', { summary: '人工变更已保留' });
  });
  await runtime.execute(runtime.repo.createRun({ ontologyId: 'ops', refresh: false }));
  assert.equal(store.snapshot.records.find(r => r.id === 'evergreen').body, '用户已校正的范围');
  await runtime.close();
  store.close();
});
test('daily trigger is durable once per local date, without repeated queued tasks', async () => {
  const { store, runtime } = setup(async () => {});
  const configured = runtime.repo.definition();
  runtime.repo.saveDefinition({
    expectedVersion: configured.version,
    triggers: { ...configured.triggers, daily: true },
  });
  runtime.processing = true;
  runtime.clock = () => new Date('2026-11-02T02:00:00Z');
  for (const e of runtime.repo.pendingEvents()) runtime.repo.consumeEvent(e.id);
  await runtime.tick();
  await runtime.tick();
  assert.equal(runtime.repo.listRuns().length, 1);
  runtime.clock = () => new Date('2026-11-03T02:00:00Z');
  await runtime.tick();
  assert.equal(runtime.repo.listRuns().length, 2);
  await runtime.close();
  store.close();
});
test('relations to pending new objects join one reviewable atomic proposal instead of becoming dangling edges', async () => {
  const { store, runtime } = setup(async ({ run, tool }) => {
    await tool('read_source', { sourceId: 'source' });
    const c = candidate(run.sourceVersions[0].snapshotId),
      role = { ...c, id: 'role', kind: 'role', name: '行业负责人' };
    const first = await tool(
      'submit_changes',
      { records: [c, role], reason: '建立知识与角色' },
      'first'
    );
    const second = await tool(
      'submit_changes',
      {
        records: [
          { ...c, id: 'relation', kind: 'relation', name: '维护', fromId: c.id, toId: role.id },
        ],
        reason: '补充角色和知识的关系',
      },
      'second'
    );
    assert.equal(
      store.bootstrap('ops').proposals.find(p => p.id === first.proposalId).state,
      'superseded'
    );
    assert.equal(
      store.bootstrap('ops').proposals.find(p => p.id === second.proposalId).records.length,
      3
    );
    store.mutate({
      action: 'review',
      operationId: 'reviewall',
      expectedGeneration: store.publication().generation,
      proposalId: second.proposalId,
      decision: 'accepted',
    });
    assert.equal(store.snapshot.records.find(r => r.id === 'relation').toId, 'role');
    await tool('finish', { summary: 'done' });
  });
  await runtime.execute(runtime.repo.createRun({ ontologyId: 'ops', refresh: false }));
  assert.equal(runtime.repo.listRuns()[0].status, 'completed');
  await runtime.close();
  store.close();
});
test('source context includes exact Feishu identities and original threaded comments', async () => {
  const { store, runtime } = setup(async ({ tool }) => {
    const result = await tool('read_source', { sourceId: 'source' });
    assert.equal(result.people[0].openId, 'ou_real');
    assert.equal(result.comments[0].reply_list.replies[0].text, '请核对');
    await tool('finish', { summary: 'done' });
  });
  const source = store.getSource('source'),
    snapshot = structuredClone(store.readSnapshot(source.snapshotId));
  snapshot.people = [{ openId: 'ou_real', aliases: ['李明'] }];
  snapshot.comments = [{ comment_id: 'comment', reply_list: { replies: [{ text: '请核对' }] } }];
  snapshot.blocks.push({
    id: 'comment-comment',
    commentId: 'comment',
    type: 'comment',
    text: '请核对',
  });
  store.saveSource(source, snapshot);
  await runtime.execute(runtime.repo.createRun({ ontologyId: 'ops', refresh: false }));
  assert.equal(runtime.repo.listRuns()[0].status, 'completed');
  await runtime.close();
  store.close();
});
