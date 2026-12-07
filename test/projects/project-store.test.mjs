import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { ProjectStore } from '../../src/workbench/projects/project-store.mjs';
import { ProjectAgent } from '../../src/workbench/projects/project-agent.mjs';
import { projectTerms } from '../../public/projects/project-brief.mjs';

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = {
    db,
    snapshot: {
      records: [
        { kind: 'project', id: 'historic', ontologyId: 'ops', name: '历史入口', status: 'active' },
      ],
    },
  };
  const source = { id: 's', title: '访谈', kind: 'manual' },
    day = '2026-11-18',
    at = day + 'T10:00:00Z';
  const text = '负责人小卢明确确认首轮只验证打印环节。红色打印暂缓。';
  const versions = [
    { sourceId: 's', snapshotId: 'v1', title: '访谈', blockIds: ['b'], publishedAt: at },
  ];
  const mirror = {
    state: { manifest: { sources: [source], people: [{ id: 'lu', name: '小卢' }] } },
    getSource: () => source,
    isActive: id => id === 's',
    selectedVersions: () => versions,
    versions: () => versions,
    permitsCitation: r => r.sourceId === 's' && (!r.blockId || r.blockId === 'b'),
    readSnapshot: () => ({ source: { publishedAt: at }, blocks: [{ id: 'b', text }] }),
  };
  const repo = new ProjectStore(store, mirror);
  const command = (action, input) =>
    repo.command(action, { operationId: crypto.randomUUID(), ...input });
  const create = (patch = {}) =>
    command('create', {
      name: '验证打印目标',
      owner: 'lu',
      brief: '## 项目目标\n\n打印验证',
      ...patch,
    }).id;
  const change = (action, id, patch) =>
    command(action, { id, expectedVersion: repo.get(id).version, ...patch });
  return { db, store, mirror, versions, day, text, repo, command, create, change };
}
test('user actions survive restart, enforce optimistic concurrency and replay only identical requests', t => {
  const f = fixture(t),
    id = f.create(),
    { command, repo, change } = f;
  const input = {
    id,
    operationId: crypto.randomUUID(),
    expectedVersion: 1,
    title: '现场确认范围',
    on: f.day,
    details: '分工见 [小卢](person:lu)',
    key: true,
    basisIds: [],
  };
  const first = command('progress', input);
  assert.deepEqual(command('progress', input), first);
  assert.throws(() => command('progress', { ...input, title: '另外一件事' }), { status: 409 });
  assert.throws(() => command('progress', { ...input, operationId: crypto.randomUUID() }), {
    status: 409,
  });
  const next = change('progress', id, {
    title: '汇总确认',
    on: f.day,
    basisIds: [first.eventId],
    key: false,
  });
  assert.throws(() =>
    change('progress', id, {
      eventId: first.eventId,
      title: '循环引用',
      on: f.day,
      basisIds: [next.eventId],
    })
  );
  const again = new ProjectStore(f.store, f.mirror),
    p = again.detail(id),
    record = p.history.find(r => r.id === first.eventId);
  assert.equal(record.actor, '你');
  assert(record.recordedAt);
  assert.equal(record.keyOverride, true);
  assert.equal(again.references('person', 'lu')[0].id, id);
  change('state', id, { target: '已结束' });
  change('state', id, { target: '进行中' });
  const before = repo.list().map(p => p.id);
  const ordered = before.toReversed();
  command('order', { previous: before, order: ordered });
  assert.deepEqual(
    repo.list().map(p => p.id),
    ordered
  );
  assert.throws(() => command('order', { previous: before, order: ordered }), { status: 409 });
  assert.equal(repo.list().find(p => p.id === 'historic').legacy, true);
});
test('source changes are independently reviewed, dated, deduplicated and catch up after reopen', async t => {
  const f = fixture(t),
    id = f.create({ sources: ['s'], status: '待启动' }),
    { repo, change, versions, day, text } = f;
  assert.equal(repo.next(), null);
  change('state', id, { target: '进行中' });
  const finding = {
    title: '首轮验证打印环节',
    text: '负责人确认范围。',
    kind: '范围决定',
    on: day,
    key: true,
    refs: [{ block: 'b', quote: text }],
    confirmedBy: '小卢',
    scope: '打印环节',
    scopeNote: '红色打印暂缓。',
    followUp: '补充打印验证材料',
  };
  let findings = [finding],
    roles = [];
  const worker = new ProjectAgent(repo, () => ({ execute: {}, review: {} }), {
    turn: async role => {
      roles.push(role);
      return JSON.stringify({ findings });
    },
  });
  await worker.process(repo.next());
  assert.deepEqual(roles, ['execute', 'review']);
  let p = repo.detail(id),
    event = p.history.find(e => e.kind);
  assert.equal(event.on, day);
  assert(p.runs[0].startedAt);
  assert.equal(p.runs[0].status, 'completed');
  assert.equal(event.context.confirmedBy, 'lu');
  assert.equal(p.items.length, 1);
  assert.equal(projectTerms(p).scope, '打印环节');
  change('key', id, { eventId: event.id, key: false });
  change('state', id, { target: '已结束' });
  versions.push({ ...versions[0], snapshotId: 'v2' });
  repo.reconcile();
  assert.equal(repo.next(), null);
  const v1 = repo.recordReferences('s', 'v1'),
    v2 = repo.recordReferences('s', 'v2');
  assert.deepEqual(
    v1.citations.map(r => [r.id, r.entry, r.snapshotId, r.blockId, r.quote]),
    [[id, event.id, 'v1', 'b', text]]
  );
  assert.equal(v2.citations.length, 0);
  assert.deepEqual(
    v2.following.map(project => project.id),
    [id]
  );
  change('state', id, { target: '进行中' });
  findings = [{ ...finding, sameAs: event.id }];
  await worker.process(repo.next());
  p = repo.detail(id);
  event = p.history.find(e => e.kind);
  assert.equal(p.history.filter(e => e.kind).length, 1);
  assert.equal(event.keyOverride, false);
  assert.equal(event.refs.length, 2);
  assert.equal(p.items.length, 1);
  assert.equal(p.runs.length, 2);
  repo.reconcile();
  assert.equal(repo.next(), null);
  assert.equal(repo.references('source', 's')[0].id, id);
});
test('invalid evidence and an unrelated closure cannot publish. Stale analyses cannot override a human edit', async t => {
  const f = fixture(t),
    id = f.create({ sources: ['s'] }),
    { repo, change } = f;
  let row = {
    title: '错误的决定',
    kind: '决定',
    on: f.day,
    refs: [{ block: 'b', quote: '完全没有这句话' }],
  };
  const worker = new ProjectAgent(repo, () => ({ execute: {}, review: {} }), {
    turn: async () => JSON.stringify({ findings: [row] }),
  });
  await worker.process(repo.next());
  let p = repo.detail(id);
  assert.equal(p.runs[0].status, 'failed');
  assert(!p.history.some(e => e.kind));
  change('retry', id, { runId: p.runs[0].id });
  row = { ...row, refs: [{ block: 'b', quote: f.text }], confirmedBy: '别人', close: true };
  await worker.process(repo.next());
  assert.equal(repo.detail(id).status, '进行中');
  assert.equal(repo.detail(id).runs[0].status, 'failed');
  change('retry', id, { runId: p.runs[0].id });
  const next = repo.next();
  change('brief', id, { brief: '## 项目目标\n\n调整后的目标' });
  repo.finish(next.run, next.project, []);
  assert.equal(repo.detail(id).runs[0].status, 'queued');
  assert.equal(projectTerms(repo.get(id)).goal, '调整后的目标');
});

test('a durable feed retains a superseded document version during a pause and resumes without duplicate jobs', async t => {
  const f = fixture(t),
    { repo, mirror, versions } = f;
  mirror.state.manifest.cursor = 10;
  await repo.catchUp();
  const id = f.create({ sources: ['s'] });
  f.change('state', id, { target: '已结束' });
  mirror.state.manifest.cursor = 12;
  let pages = 0,
    reads = 0;
  mirror.changes = async after => {
    pages++;
    assert.equal(after, 10);
    return {
      items: ['v2', 'v3'].map((snapshotId, i) => ({
        sequence: 11 + i,
        objectId: 's',
        kind: 'material.saved',
        snapshotId,
      })),
      hasMore: false,
    };
  };
  mirror.prefetchCitation = async (source, version) => {
    assert.equal(version, 'v2');
    reads++;
  };
  versions.splice(0, versions.length, {
    sourceId: 's',
    snapshotId: 'v3',
    title: '访谈',
    blockIds: ['b'],
  });
  await repo.catchUp();
  repo.reconcile();
  await repo.catchUp();
  assert.equal(pages, 1);
  assert.equal(reads, 1);
  assert.equal(repo.next(), null);
  f.change('state', id, { target: '进行中' });
  assert.deepEqual(
    repo
      .runs(id)
      .map(r => r.snapshotId)
      .sort(),
    ['v1', 'v2', 'v3']
  );
  const recovered = new ProjectStore(f.store, mirror);
  await recovered.catchUp();
  assert.equal(recovered.runs(id).length, 3);
});
