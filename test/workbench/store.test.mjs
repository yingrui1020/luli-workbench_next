import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../../src/workbench/knowledge/store.mjs';
const ontology = id => ({ id, kind: 'ontology', name: id, body: '' });
const person = {
  id: 'p1',
  kind: 'person',
  name: '测试人员',
  body: '',
  ontologyIds: ['ops'],
  openId: 'ou_test1',
  aliases: ['名字'],
};
const role = {
  id: 'r1',
  kind: 'role',
  ontologyId: 'ops',
  name: '价格对接',
  body: '维护价格规则',
  evidence: [],
};
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'luli-store-test-'));
  const s = new Store(root);
  s.publish([ontology('ops'), ontology('product'), person, role]);
  return { s, root };
}

test('history batches only published ancestors and preserves Unicode and trailing newlines', t => {
  const { s } = setup();
  t.after(() => s.close());
  for (const body of ['不同长度的内容🍂', '末尾有换行\n\n']) {
    s.publish(s.snapshot.records.map(r => (r.id === 'ops' ? { ...r, body } : r)));
  }
  const git = s.git.bind(s);
  const operations = [];
  s.git = (...args) => {
    operations.push(args[0][0]);
    return git(...args);
  };
  const rows = s.history('ops');
  assert.deepEqual(operations, ['log', 'cat-file']);
  assert.equal(rows.length, 3);
  for (const row of rows) assert.deepEqual(row.record, s.version('ops', row.commitId));
  s.git = (...args) => {
    if (args[0][0] === 'cat-file') return Buffer.from('incomplete');
    return git(...args);
  };
  assert.deepEqual(s.history('ops'), rows);
});
function cmd(s, record, id = 'operation-1') {
  return {
    operationId: id,
    expectedGeneration: s.publication().generation,
    action: 'upsert',
    record,
  };
}
test('writes persist across restart; corrupted index rebuilds from the exact Git commit', () => {
  const { s, root } = setup();
  const updated = { ...role, body: '更新职责\n保留第二行' };
  s.mutate(cmd(s, updated));
  const pub = s.publication();
  s.close();
  writeFileSync(join(root, 'derived', `${pub.indexId}.json`), 'corrupt');
  let store;
  try {
    store = new Store(root);
  } catch (e) {
    assert.fail(e.message);
  }
  assert.equal(store.snapshot.records.find(r => r.id === 'r1').body, updated.body);
  assert.equal(store.publication().generation, 2);
  store.close();
});
test('stale generation and reused idempotency key reject; retry returns original result', () => {
  const { s } = setup();
  const request = cmd(s, { ...role, body: 'new' });
  const a = s.mutate(request);
  assert.deepEqual(s.mutate(request), a);
  assert.throws(() => s.mutate({ ...request, operationId: 'operation-2' }), /已更新/);
  assert.throws(() => s.mutate({ ...request, record: { ...role, body: 'other' } }), /不同内容/);
  s.close();
});
test('failed publication keeps previous readable knowledge and restart restores it', () => {
  const { s, root } = setup();
  const before = s.publication();
  assert.throws(() => s.publish([ontology('ops')], { failure: 'before-pointer' }), /injected/);
  assert.deepEqual(s.publication(), before);
  s.close();
  const again = new Store(root);
  assert.ok(again.snapshot.records.some(r => r.id === 'r1'));
  again.close();
});
test('person identity is unique; identity can be linked to both ontologies', () => {
  const { s } = setup();
  assert.throws(() => s.mutate(cmd(s, { ...person, id: 'p2' })), /身份已存在/);
  s.mutate(cmd(s, { ...person, ontologyIds: ['ops', 'product'] }));
  assert.ok(s.bootstrap('product').records.some(r => r.id === 'p1'));
  assert.equal(
    s.bootstrap('product').records.some(r => r.id === 'r1'),
    false
  );
  s.close();
});
test('assignments require matching ontology, valid roles and bounded dates', () => {
  const { s } = setup();
  const a = {
    id: 'a1',
    kind: 'assignment',
    name: '测试任职',
    ontologyId: 'ops',
    personId: 'p1',
    roleId: 'r1',
    scope: '2026 黑五',
    body: '',
    validFrom: '2026-11-01',
    validTo: '2026-11-30',
    evidence: [],
  };
  s.mutate(cmd(s, a));
  assert.equal(s.bootstrap('ops').records.filter(r => r.kind === 'assignment').length, 1);
  assert.throws(
    () => s.mutate(cmd(s, { ...a, id: 'a2', ontologyId: 'product' }, 'bad-cross')),
    /人员和角色/
  );
  assert.throws(
    () => s.mutate(cmd(s, { ...a, id: 'a2', validTo: '2026-10-01' }, 'bad-date')),
    /结束日期/
  );
  s.close();
});
test('review atomically adopts proposal with exact evidence and keeps source versions', () => {
  const { s } = setup();
  const source = s.saveSource(
    {
      id: 's1',
      ontologyId: 'ops',
      title: 'Source',
      url: 'https://example.larkoffice.com/docx/Test',
    },
    { source: { id: 's1' }, blocks: [{ id: 'b1', text: '价格豁免负责人', heading: '分工' }] }
  );
  const r = {
    id: 'c1',
    kind: 'concept',
    ontologyId: 'ops',
    name: '价格豁免',
    body: '有据可查',
    evidence: [{ sourceId: 's1', snapshotId: source.snapshotId, blockId: 'b1' }],
  };
  s.addProposal({
    id: 'pr1',
    ontologyId: 'ops',
    title: '新业务知识',
    reason: '来源明确',
    record: r,
  });
  assert.equal(
    s.bootstrap('ops').records.some(x => x.id === 'c1'),
    false
  );
  s.mutate({
    operationId: 'review-1',
    expectedGeneration: s.publication().generation,
    action: 'review',
    proposalId: 'pr1',
    decision: 'accepted',
  });
  assert.equal(s.bootstrap('ops').proposals[0].state, 'accepted');
  assert.equal(s.search('ops', '价格豁免').passages.length, 1);
  assert.equal(s.search('product', '价格豁免').passages.length, 0);
  assert.throws(
    () =>
      s.mutate(cmd(s, { ...r, evidence: [{ ...r.evidence[0], blockId: 'missing' }] }, 'missing')),
    /原文位置/
  );
  s.close();
});
test('only one writer may open the same store', () => {
  const { s, root } = setup();
  assert.throws(() => new Store(root), /已有写入进程/);
  s.close();
});
test('an older proposal cannot overwrite a newer manual change', () => {
  const { s } = setup();
  s.addProposal({
    id: 'proposal-role',
    ontologyId: 'ops',
    targetId: role.id,
    title: '调整职责',
    reason: '建议',
    record: { ...role, body: '旧建议' },
  });
  s.mutate(cmd(s, { ...role, body: '新的人工职责' }));
  const request = {
    operationId: 'accept-old',
    expectedGeneration: s.publication().generation,
    action: 'review',
    proposalId: 'proposal-role',
    decision: 'accepted',
  };
  assert.throws(() => s.mutate(request), /对照最新内容/);
  assert.equal(s.snapshot.records.find(r => r.id === role.id).body, '新的人工职责');
  const proposal = s.bootstrap('ops').proposals[0];
  assert.equal(proposal.targetChanged, true);
  s.mutate({
    ...request,
    operationId: 'accept-revised',
    record: { ...role, body: '核对后的合并职责' },
    baseRecordHash: proposal.currentRecordHash,
  });
  assert.equal(s.snapshot.records.find(r => r.id === role.id).body, '核对后的合并职责');
  s.close();
});
test('one atomic batch can establish related objects and rejects stale analysis without partial writes', () => {
  const { s } = setup();
  const records = [
    {
      id: 'new-role',
      kind: 'role',
      ontologyId: 'ops',
      name: '新角色',
      body: '角色定义',
      evidence: [],
    },
    {
      id: 'new-assignment',
      kind: 'assignment',
      ontologyId: 'ops',
      name: '任职',
      personId: 'p1',
      roleId: 'new-role',
      scope: '测试范围',
      body: '分工',
      evidence: [],
    },
  ];
  const before = s.publication().generation;
  s.mutate({
    action: 'batch',
    operationId: 'batch-1',
    expectedGeneration: before,
    records,
    actor: 'agent',
    runId: 'run-1',
  });
  assert.equal(s.publication().generation, before + 1);
  assert.equal(s.snapshot.records.find(r => r.id === 'new-assignment').roleId, 'new-role');
  assert.throws(
    () =>
      s.mutate({
        action: 'batch',
        operationId: 'batch-2',
        expectedGeneration: before + 1,
        records: [{ ...records[0], body: '过期分析' }],
        baseHashes: { 'new-role': null },
      }),
    /分析后已更新/
  );
  assert.equal(s.snapshot.records.find(r => r.id === 'new-role').body, '角色定义');
  s.close();
});
test('revised statements remain in the current Markdown object and survive index reconstruction', () => {
  const { s, root } = setup();
  s.mutate(cmd(s, { ...role, body: '第一版职责' }, 'first'));
  const first = s.snapshot.records.find(r => r.id === role.id);
  s.mutate(cmd(s, { ...first, body: '第二版职责' }, 'second'));
  const current = s.snapshot.records.find(r => r.id === role.id);
  assert.ok(current.statements.some(x => x.text === '第一版职责' && x.state === 'superseded'));
  assert.ok(current.statements.some(x => x.text === '第二版职责' && x.state === 'adopted'));
  const pub = s.publication();
  s.close();
  unlinkSync(join(root, 'derived', pub.indexId + '.json'));
  const reopened = new Store(root);
  assert.deepEqual(
    reopened.snapshot.records.find(r => r.id === role.id).statements,
    current.statements
  );
  reopened.close();
});

test('publish maintains incremental knowledge/current mirror without creating per-commit version copies and supports on-demand export', () => {
  const { s, root } = setup();
  s.mutate(cmd(s, { ...role, body: '首版正文' }, 'mirror-1'));
  const firstCommit = s.publication().commitId;
  assert.equal(existsSync(join(root, 'knowledge', 'versions')), false);
  assert.match(
    readFileSync(join(root, 'knowledge', 'current', `${role.id}.md`), 'utf8'),
    /首版正文/
  );

  const current = s.snapshot.records.find(r => r.id === role.id);
  s.mutate(cmd(s, { ...current, body: '二版正文' }, 'mirror-2'));
  assert.match(
    readFileSync(join(root, 'knowledge', 'current', `${role.id}.md`), 'utf8'),
    /二版正文/
  );

  const exportedDir = join(root, 'exported-v1');
  const exported = s.exportVersion(firstCommit, exportedDir);
  assert.equal(exported.commitId, firstCommit);
  assert.match(readFileSync(join(exportedDir, `${role.id}.md`), 'utf8'), /首版正文/);
  s.close();
});

test('opening an existing publication repairs missing, stale and partial Markdown mirrors', () => {
  const { s, root } = setup();
  const publication = s.publication();
  const current = join(root, 'knowledge', 'current');
  const versions = join(root, 'knowledge', 'versions');
  s.close();
  mkdirSync(versions);
  const historical = join(versions, publication.commitId);
  renameSync(current, historical);

  // An index with reordered metadata is equivalent for lookups, but serializes differently.
  const indexPath = join(root, 'derived', publication.indexId + '.json');
  const index = JSON.parse(readFileSync(indexPath, 'utf8'));
  index.records = index.records.map(record => Object.fromEntries(Object.entries(record).reverse()));
  writeFileSync(indexPath, JSON.stringify(index));
  const upgraded = new Store(root);
  assert.deepEqual(upgraded.publication(), publication);
  assert.deepEqual(readdirSync(current).sort(), readdirSync(historical).sort());
  const unchanged = statSync(join(current, 'p1.md')).ino;
  upgraded.close();

  unlinkSync(join(current, 'ops.md'));
  renameSync(join(current, 'r1.md'), join(current, 'unpublished.md'));
  writeFileSync(join(current, 'r1.md'), '未提交的正文');
  writeFileSync(join(current, 'r1.md.6ae7cb73-81b7-49fc-a055-79eeb281d6e3.tmp'), '未完成');
  const reopened = new Store(root);
  assert.deepEqual(readdirSync(current).sort(), readdirSync(historical).sort());
  for (const name of readdirSync(historical)) {
    assert.deepEqual(readFileSync(join(current, name)), readFileSync(join(historical, name)));
  }
  assert.equal(statSync(join(current, 'p1.md')).ino, unchanged);
  reopened.close();
});

test('a partial mirror write rolls back the publication and the same request can be retried', () => {
  const { s, root } = setup();
  const current = join(root, 'knowledge', 'current');
  const original = readFileSync(join(current, 'r1.md'), 'utf8');
  const before = s.publication();
  const request = {
    operationId: 'retry-mirror',
    expectedGeneration: before.generation,
    action: 'batch',
    records: [
      { ...role, body: '更新职责' },
      { ...role, id: 'z-new', name: '新职责' },
    ],
  };
  const blocked = join(current, 'z-new.md');
  mkdirSync(blocked);
  assert.throws(() => s.mutate(request));
  assert.deepEqual(s.publication(), before);
  assert.equal(readFileSync(join(current, 'r1.md'), 'utf8'), original);
  assert.equal(
    readdirSync(current).some(name => name.endsWith('.tmp')),
    false
  );
  rmdirSync(blocked);
  const saved = s.mutate(request);
  assert.equal(saved.generation, before.generation + 1);
  assert.deepEqual(s.mutate(request), saved);
  for (const record of request.records) {
    const file = record.id + '.md';
    assert.equal(
      readFileSync(join(current, file), 'utf8'),
      s.git(['show', saved.commitId + ':' + file])
    );
  }
  s.close();
});
