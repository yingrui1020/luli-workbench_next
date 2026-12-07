import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DataStore } from '../../src/materials/store/data-store.mjs';
import { SourceRegistry } from '../../src/materials/store/source-registry.mjs';
import { PeopleStore } from '../../src/people/people-store.mjs';
import { MaterialCatalog } from '../../src/materials/catalog/material-catalog.mjs';
import { MaterialLibrary } from '../../src/materials/store/material-library.mjs';
import { MaterialDerivations } from '../../src/materials/store/material-derivations.mjs';
import { MaterialConsumer } from '../../src/materials/store/material-consumer.mjs';
import { MaterialOrganization } from '../../src/materials/organization/material-organization.mjs';
const day = n => `2026-11-${String(n).padStart(2, '0')}T00:00:00.000Z`;
const range = (a, b) => ({ from: day(a), to: day(b) });
const msg = (id, at, text, options = {}) => ({
  id,
  messageId: id,
  type: 'message',
  createdAt: at,
  text,
  ...options,
});
function fixture(t) {
  const store = new DataStore(mkdtempSync(join(tmpdir(), 'luli-chat-')));
  t.after(() => store.close());
  const registry = new SourceRegistry(store),
    people = new PeopleStore(store);
  registry.setPolicy({ kind: 'chat', version: 1, patch: { range: range(1, 7) } });
  const { source } = registry.register({
    url: 'https://applink.feishu.cn/client/chat/open?openChatId=oc_fixture',
  });
  const catalog = new MaterialCatalog(store, {
    registry,
    people,
    library: new MaterialLibrary(store),
  });
  catalog.derivations = new MaterialDerivations(store, { registry });
  const consumer = new MaterialConsumer(store, { registry, people, catalog });
  let captures = 0;
  function save(blocks, window) {
    const capturedAt = new Date(Date.parse(day(12)) + ++captures * 1000).toISOString();
    const coverage = window ? { actualWindow: window, paginationComplete: true } : {};
    return store.saveSource({ ...source, capturedAt }, { source: { ...source, coverage }, blocks });
  }
  return { store, registry, people, source, catalog, consumer, save };
}

test('重叠时段按平台修订、撤回和原始位置合并，无法裁定的正文从当前视图移出', t => {
  const { catalog, source, save } = fixture(t);
  const a = save([
    msg('om_edit', day(1), '旧词', { updatedAt: '1793491200100' }),
    msg('om_withdrawn', day(1), '已撤回的旧文'),
    msg('om_conflict', day(2), '争议甲'),
    { id: 'unknown-local', type: 'message-excerpt', createdAt: day(2), text: '未识别' },
  ]);
  const b = save([
    msg('om_edit', day(1), '新词', { updatedAt: '1793491200200' }),
    msg('om_withdrawn', day(1), '旧文本残留', { deleted: true, sender: { id: 'ou_retired' } }),
    msg('om_conflict', day(2), '争议乙'),
    msg('om_system', day(3), '系统', { messageType: 'system' }),
  ]);
  save([
    msg('om_edit', day(1), '迟到旧词', { updatedAt: '1793491200100' }),
    msg('om_withdrawn', day(1), '迟到旧消息'),
  ]);
  const result = catalog.conversation(source);
  assert.equal(result.messages, 4);
  const byId = new Map(result.items.map(row => [row.messageId, row]));
  assert.equal(byId.get('om_edit').text, '新词');
  assert.equal(byId.get('om_edit').snapshotId, b.snapshotId);
  assert.equal(byId.get('om_withdrawn').text, '消息已撤回');
  assert.equal(byId.get('om_withdrawn').sender, undefined);
  assert.equal(byId.get('om_conflict').revisionUncertain, true);
  assert.ok(!JSON.stringify(result.items).includes('争议'));
  assert.deepEqual(result.unidentified, [
    { sourceId: source.id, snapshotId: a.snapshotId, blockId: 'unknown-local' },
  ]);
});

test('只有被允许记录的完整证明产生零消息时段；待确认的时段只向显式请求该状态的视图标注', t => {
  const { catalog, source, save, registry, store } = fixture(t);
  const target = range(1, 5);
  save([msg('om_a', day(1), '甲'), msg('om_b', day(1), '乙')], range(1, 2));
  const pending = save([msg('om_c', day(2), '丙')], range(2, 3));
  registry.decide({
    id: source.id,
    snapshotId: pending.snapshotId,
    version: 0,
    mode: 'pending',
    reason: '待确认',
  });
  const empty = save([], range(3, 4));
  store.sync.confirm(source.id, { snapshotId: empty.snapshotId, coveredSpans: [range(1, 4)] });
  const visible = catalog.conversation(source, { ...target, showOtherStates: true });
  assert.equal(visible.messages, 2);
  assert.deepEqual(visible.coveredSpans, [range(1, 2), range(3, 4)]);
  assert.deepEqual(visible.gaps, [range(2, 3), range(4, 5)]);
  assert.deepEqual(visible.otherStateSpans.pending, [range(2, 3)]);
  assert.equal(visible.recentMessageAt, day(1));
  assert.deepEqual(catalog.conversation(source, target).otherStateSpans, {});
});

test('选多条重叠与不连续群记录后，每条原消息交付一次，空隙和撤回原文无法进入任务', t => {
  const { catalog, source, save, consumer, store } = fixture(t);
  const a = save(
    [
      msg('om_a', day(1), '甲', { updatedAt: day(1) }),
      msg('om_b', day(2), '乙', { updatedAt: day(2) }),
    ],
    range(1, 3)
  );
  const b = save(
    [
      msg('om_b', day(2), '乙已编辑', { updatedAt: day(3) }),
      msg('om_void', day(3), '已撤回', { deleted: true }),
    ],
    range(2, 4)
  );
  save([msg('om_gap', day(4), '不得交付')], range(4, 5));
  const c = save([msg('om_c', day(5), '丙')], range(5, 6));
  const records = [a, b, c].map(({ snapshotId }) => ({
    sourceId: source.id,
    snapshotId,
    versionToken: catalog.recordParts(source, snapshotId).item.recordToken,
  }));
  const manifest = consumer.freeze({
    requestId: 'exact-revisions',
    sourceIds: [source.id],
    records,
  });
  assert.deepEqual(
    manifest.versions.map(v => [v.snapshotId, v.blockIds]),
    [
      [a.snapshotId, ['om_a']],
      [b.snapshotId, ['om_b']],
      [c.snapshotId, ['om_c']],
    ]
  );
  for (const version of manifest.versions)
    for (const id of version.blockIds)
      assert.ok(store.readSnapshot(version.snapshotId).blocks.find(block => block.id === id));
  const view = catalog.conversation(source, {
    records: records.map((r, i) => ({ ...r, range: [range(1, 3), range(2, 4), range(5, 6)][i] })),
  });
  assert.deepEqual(view.ranges, [range(1, 4), range(5, 6)]);
});

test('同一确认群的两个原入口独立授权，全群整理和提炼都保留真实来源', t => {
  const { store, source, catalog, registry, consumer, people, save } = fixture(t);
  const alternate = store.saveSource(
    { ...source, id: 'src-alt', identity: 'legacy:chat:second' },
    null,
    { register: true }
  );
  registry.setSource(
    { id: alternate.id, version: registry.settings(alternate.id).version, role: 'current' },
    { actor: 'human' }
  );
  for (const entry of [source, alternate])
    store.bindChatEvidence(entry, { tenant_key: 'tenant_fixture', chat_id: entry.chatId });
  const first = save([msg('om_common', day(1), '旧', { updatedAt: day(1) })], range(1, 3));
  const second = store.saveSource(alternate, {
    source: alternate,
    blocks: [
      msg('om_common', day(1), '新', { updatedAt: day(2) }),
      msg('om_extra', day(2), '另一个入口专有'),
    ],
  });
  assert.deepEqual(
    catalog.conversation(source, { sourceIds: [source.id] }).items.map(m => m.text),
    ['旧']
  );
  assert.deepEqual(
    catalog.conversation(source).items.map(m => [m.text, m.sourceId, m.snapshotId]),
    [
      ['新', alternate.id, second.snapshotId],
      ['另一个入口专有', alternate.id, second.snapshotId],
    ]
  );
  const exact = consumer.freeze({ requestId: 'only-first', sourceIds: [source.id] });
  assert.deepEqual(
    exact.versions.map(v => [v.sourceId, v.snapshotId, v.blockIds]),
    [[source.id, first.snapshotId, ['om_common']]]
  );
  const organization = new MaterialOrganization(store, { catalog, registry, people });
  assert.deepEqual(
    organization.read({ sourceId: source.id, ...range(1, 3) }).blocks.map(b => b.text),
    ['旧']
  );
  catalog.organization = organization;
  const approved = organization.read({
    sourceId: source.id,
    materialId: store.materialId(source.id),
    ...range(1, 3),
  });
  assert.deepEqual(
    approved.blocks.map(b => [b.sourceId, b.blockId]),
    [
      [alternate.id, 'om_common'],
      [alternate.id, 'om_extra'],
    ]
  );
  const writeBrief = (reading, summary, quote) => {
    const evidence = [{ ref: 'b1', quote }];
    organization.save({
      scope: reading.scope,
      revision: reading.revision,
      model: 'mock',
      draft: {
        brief: { summary, evidence },
        findings: [{ kind: '决定', text: summary, evidence }],
        speakers: [],
      },
    });
  };
  const narrow = organization.read({ sourceId: source.id, ...range(1, 3) });
  writeBrief(narrow, '入口时段总结', '旧');
  writeBrief(approved, '多入口群总结', '新');
  const materialId = store.materialId(source.id);
  const results = organization.results({ sourceId: alternate.id, materialId }).items;
  assert.deepEqual(
    results.map(item => [item.brief?.summary, !!item.entryOnly]),
    [
      ['多入口群总结', false],
      ['入口时段总结', true],
    ]
  );
  assert.deepEqual(organization.results({ sourceId: alternate.id }).items, []);
  const all = catalog.conversation(alternate, range(1, 3));
  assert.equal(organization.exactChatOrganization(all)?.brief.summary, '多入口群总结');
  const onlyOriginal = catalog.conversation(source, { ...range(1, 3), sourceIds: [source.id] });
  assert.equal(organization.exactChatOrganization(onlyOriginal)?.brief.summary, '入口时段总结');
  assert.equal(organization.exactChatOrganization(catalog.conversation(source, range(1, 4))), null);
  const shown = catalog.detail({ id: alternate.id, group: '1', materialId, ...range(1, 3) });
  assert.equal(shown.source.summaryPreview.text, '多入口群总结');
});

test('旧提炼清单重新打开时按当前原入口验证每条原句', t => {
  const { source, store, consumer, registry, save } = fixture(t);
  save([msg('om_one', day(1), '原句甲'), msg('om_two', day(2), '原句乙')], range(1, 3));
  const manifest = consumer.freeze({ requestId: 'legacy-recheck', sourceIds: [source.id] });
  const legacy = structuredClone(manifest);
  delete legacy.readPolicies;
  store.db
    .prepare('UPDATE material_consumer_manifests SET payload=? WHERE id=?')
    .run(JSON.stringify(legacy), legacy.id);
  assert.equal(consumer.get(legacy.id).id, legacy.id);
  registry.setSource(
    {
      id: source.id,
      version: registry.settings(source.id).version,
      overrides: { range: range(2, 3) },
    },
    { actor: 'human' }
  );
  assert.throws(() => consumer.get(legacy.id), /不可读取/);
});

test('旧总结的依据被撤回后不再输出旧摘要、判断或原句', t => {
  const { catalog, source, save, registry, people, store } = fixture(t);
  const organization = new MaterialOrganization(store, { catalog, registry, people });
  save([msg('om_e', day(2), '过期的秘密信息')]);
  const scope = { sourceId: source.id, ...range(1, 3) };
  const { revision } = organization.read(scope);
  const evidence = [{ ref: 'b1', quote: '过期的秘密信息' }];
  organization.save({
    scope,
    revision,
    model: 'mock',
    draft: {
      brief: { summary: '过期的秘密信息', evidence },
      findings: [{ kind: '决定', text: '过期的秘密信息', evidence }],
      speakers: [],
    },
  });
  save([msg('om_e', day(2), '旧文残留', { deleted: true })]);
  const saved = organization.results(scope);
  assert.equal(saved.items[0].contentChanged, true);
  assert.ok(!JSON.stringify(saved).includes('秘密'));
});
