import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DataStore } from '../../src/materials/store/data-store.mjs';
import { SourceRegistry } from '../../src/materials/store/source-registry.mjs';
import { readDocumentBinding, SourcePreview } from '../../src/materials/store/source-preview.mjs';
import { nativeEntry } from '../../src/shared/material-identity.mjs';
import { CollectionPipeline } from '../../src/materials/sync/collection-pipeline.mjs';

const direct = 'https://one.feishu.cn/docx/Original';
const wiki = 'https://two.larkoffice.com/wiki/FromClipboard';
function fixture(t) {
  const store = new DataStore(mkdtempSync(join(tmpdir(), 'luli-entry-test-')));
  const registry = new SourceRegistry(store);
  t.after(() => store.close());
  return { store, registry };
}
const observation = (entry, token = 'Original', tenant = null) => {
  const path = nativeEntry(entry),
    kind = path.kind === 'wiki' ? 'docx' : path.kind;
  return {
    entryUrl: entry.originalUrl || entry.url,
    entryIdentity: entry.identity,
    nativeKind: kind,
    nativeToken: token,
    checkedAt: new Date().toISOString(),
    revision: 4,
    readableParts: ['body'],
    original: {
      title: '示例资料',
      doc_type: kind,
      doc_token: token,
      url: 'https://standard.feishu.cn/docx/' + token,
      ...(tenant && { tenant_key: tenant }),
    },
    ...(path.kind === 'wiki' && {
      requestNode: path.token,
      node: { node_token: 'ProviderNode', obj_type: kind, obj_token: token },
    }),
  };
};
test('each original entry is verified; equivalent material keeps its separate history, authorization and receipt keys', async t => {
  const { store, registry } = fixture(t);
  const base = registry.register({ url: direct }).source;
  const parts = { parts: ['body'] };
  const other = registry.register({ url: wiki, overrides: parts }).source;
  for (const entry of [base, other]) {
    store.saveSource(entry, { source: entry, blocks: [{ id: 'same-location', text: entry.id }] });
    store.recordMaterialIdentity(entry.id, observation(entry));
  }
  assert.equal(store.materialId(base.id), store.materialId(other.id));
  assert.deepEqual(
    new Set(store.materialSources(store.materialId(base.id)).map(s => s.id)),
    new Set([base.id, other.id])
  );
  assert.equal(store.sameSource(base.id, other.id), false);
  assert.deepEqual(registry.effective(other.id).parts, ['body']);
  assert.notEqual(store.versions(base.id)[0].snapshotId, store.versions(other.id)[0].snapshotId);
  const [row] = registry.preview([direct + '?from=share#anchor']);
  assert.equal(row.id, base.id);
  const disabled = registry.setEntryEnabled({ id: other.id, enabled: false, version: 0 });
  assert.equal(registry.assertCollectable(base.id).id, base.id);
  assert.throws(() => registry.assertCollectable(other.id), /停用/);
  assert.ok(
    registry.readableSnapshot(other, store.readSnapshot(store.versions(other.id)[0].snapshotId))
  );
  assert.equal(
    registry.setEntryEnabled({ id: other.id, enabled: true, version: disabled.version }).enabled,
    true
  );
  const changed = observation(other, 'Changed');
  assert.throws(() => store.recordMaterialIdentity(other.id, changed), /指向已变更/);
  assert.equal(store.materialId(other.id), store.materialId(base.id));
  assert.equal(store.entryState(other.id).enabled, false);
  assert.equal(
    store.readSnapshot(store.versions(other.id)[0].snapshotId).blocks[0].id,
    'same-location'
  );
});
test('independent node and target permissions, metadata response and table or sheet scope determine the proposed group', async t => {
  const { registry, store } = fixture(t);
  const b = registry.register({ url: wiki }).source;
  let allow = false,
    calls = [];
  const read = entry =>
    readDocumentBinding(entry, {
      run: async args => {
        calls.push(args[0]);
        if (args[0] === 'wiki')
          return { node: { node_token: 'ActualNode', obj_token: 'Original', obj_type: 'docx' } };
        if (!allow) throw Error('原文无权');
        assert.equal(JSON.parse(args.at(-1)).with_url, true);
        return {
          metas: [
            {
              doc_type: 'docx',
              doc_token: 'Original',
              url: 'https://a.feishu.cn/docx/Original',
              title: '标题',
            },
          ],
        };
      },
    });
  const preview = new SourcePreview(registry, { bindingReader: read });
  const [unverified] = await preview.preview([wiki]);
  assert.equal(unverified.materialMatch, 'pending');
  assert.deepEqual(calls, ['wiki', 'drive']);
  assert.equal(store.materialBinding(b.id), null);
  allow = true;
  const a = registry.register({ url: direct }).source;
  store.recordMaterialIdentity(a.id, observation(a));
  const [verified] = await preview.preview([wiki]);
  assert.equal(verified.materialMatch, 'other-entry');
  assert.equal(store.materialBinding(b.id), null);
  const check = await read(b);
  assert.notEqual(check.node.node_token, check.requestNode);
  store.recordMaterialIdentity(b.id, check);
  const c = registry.register({ url: 'https://third.feishu.cn/wiki/Another' }).source;
  store.recordMaterialIdentity(a.id, observation(a, 'Original', 'tenantA'));
  assert.throws(
    () => store.recordMaterialIdentity(c.id, observation(c, 'Original', 'tenantB')),
    /租户/
  );
  assert.notEqual(store.materialId(c.id), store.materialId(a.id));
  const sheet = registry.register({ url: 'https://one.feishu.cn/sheets/Book?sheet=tabA' }).source;
  const workbook = registry.register({ url: 'https://one.feishu.cn/sheets/Book' }).source;
  const unknown = registry.register({
    url: 'https://one.feishu.cn/sheets/Book?restrictedRows=2',
  }).source;
  assert.notEqual(sheet.id, workbook.id);
  assert.equal(unknown.registrationScope.kind, 'unresolved');
  assert.throws(() => registry.assertCollectable(unknown.id), /范围/);
  const forged = await readDocumentBinding(sheet, {
    run: async args =>
      args[0] === 'sheets'
        ? { sheets: [{ sheet_id: 'tabA' }] }
        : {
            metas: [
              { doc_type: 'sheet', doc_token: 'Book', url: 'https://one.feishu.cn/sheets/Book' },
            ],
          },
  });
  assert.equal(forged.sheetId, 'tabA');
  assert.throws(
    () => store.recordMaterialIdentity(sheet.id, { ...forged, sheetId: 'tabB' }),
    /范围/
  );
});
test('legacy original mapping and group fences survive deletion and do not create permission aliases', t => {
  const { registry, store } = fixture(t);
  const legacy = store.saveSource({
    id: 'legacy-entry',
    identity: 'feishu:one:docx:Original',
    kind: 'document',
    url: direct,
    title: '旧来源',
  });
  assert.equal(registry.preview([direct])[0].duplicateId, legacy.id);
  store.recordMaterialIdentity(legacy.id, observation(legacy));
  store.fenceMaterial(legacy, 'remove', Date.now());
  store.fenceMaterial(legacy, 'remove', Date.now());
  const b = registry.register({ url: wiki }).source;
  assert.throws(() => store.recordMaterialIdentity(b.id, observation(b)), /已删除/);
  store.restoreMaterialFences('different');
  assert.throws(() => registry.assertCollectable(legacy.id), /已删除/);
  store.restoreMaterialFences('remove');
  store.recordMaterialIdentity(b.id, observation(b));
  assert.equal(store.materialId(b.id), store.materialId(legacy.id));
  assert.equal(store.resolveId(b.id), b.id);
});
test('inherited block exclusions filter text, comments, attachments, unknown origins and old summaries', t => {
  const { registry, store } = fixture(t);
  const a = registry.register({ url: direct, overrides: { parts: ['body'] } }).source,
    b = registry.register({ url: wiki }).source;
  for (const entry of [a, b]) store.recordMaterialIdentity(entry.id, observation(entry));
  store.db.prepare('INSERT INTO catalog_options VALUES(?,?)').run(
    'reference_scope',
    JSON.stringify({
      version: 1,
      allowed: [{ documentId: 'Foreign', blockId: 'Root' }],
      excluded: [
        { sourceId: b.id, componentId: 'remote-container', documentId: 'Foreign', blockId: 'Root' },
      ],
    })
  );
  const snapshot = {
    source: { id: a.id },
    blocks: [
      { id: 'safe', type: 'p', text: '公开' },
      {
        id: 'sync-local-text',
        text: '秘密',
        embeddedSource: {
          documentToken: 'Foreign',
          rootBlockId: 'Root',
          containerBlockId: 'local',
        },
      },
      { id: 'orphan', type: 'comment', text: '秘密' },
      { id: 'file', type: 'file', text: '秘密' },
    ],
    components: [
      { id: 'local', type: 'synced_reference', 'src-token': 'Foreign', 'src-block-id': 'Root' },
    ],
    attachments: [{ id: 'file', name: '秘密' }],
    comments: [{ comment_id: 'orphan', quote: '秘密' }],
    original: { xml: '秘密' },
    derived: { summary: '秘密' },
  };
  const safe = registry.readableSnapshot(a, snapshot);
  assert.equal(safe.readScope.restricted, true);
  assert.deepEqual(
    safe.blocks.map(row => row.id),
    ['safe']
  );
  assert.ok(!JSON.stringify(safe).includes('秘密'));
});
test('an inaccessible wiki target fails its own update while the authorized direct entry saves', async t => {
  const { registry, store } = fixture(t);
  const a = registry.register({ url: direct, overrides: { parts: ['body'] } }).source;
  const b = registry.register({ url: wiki, overrides: { parts: ['body'] } }).source;
  for (const entry of [a, b]) store.recordMaterialIdentity(entry.id, observation(entry));
  const reads = [];
  const pipeline = new CollectionPipeline(store, {
    registry,
    automatic: false,
    bindingReader: async entry => {
      if (entry.id === b.id) throw Error('节点可读，原文无权');
      return observation(entry);
    },
    executors: {
      local: async ({ item }) => {
        reads.push(item.sourceId);
        return {
          identity: item.source.identity,
          normalized: {
            source: {
              ...item.source,
              nativeKind: 'docx',
              nativeToken: 'Original',
              revision: 4,
              coverage: { complete: true },
            },
            blocks: [{ id: 'p', type: 'p', text: '正文' }],
            components: [],
            media: [],
            attachments: [],
            comments: [],
          },
        };
      },
    },
  });
  try {
    const task = pipeline.create({ requestId: 'source-permissions', sourceIds: [a.id, b.id] });
    await pipeline.tick();
    const done = pipeline.get(task.id);
    assert.deepEqual(reads, [a.id]);
    assert.equal(done.items.find(row => row.sourceId === b.id).state, 'failed');
    assert.match(done.items.find(row => row.sourceId === b.id).error, /原文无权/);
    assert.equal(store.versions(b.id).length, 0);
    assert.equal(store.versions(a.id).length, 1);
  } finally {
    await pipeline.close();
  }
});

test('native host comments and visible mentions keep their original citations without revealing an unlocated selection', t => {
  const { registry, store } = fixture(t);
  const source = registry.register({ url: direct }).source;
  store.db.prepare('INSERT INTO catalog_options VALUES(?,?)').run(
    'reference_scope',
    JSON.stringify({
      version: 1,
      allowed: [],
      excluded: [
        {
          sourceId: source.id,
          componentId: 'host-sync',
          documentId: 'Foreign',
          blockId: 'private-root',
        },
      ],
    })
  );
  const thread = {
    comment_id: 'host-comment',
    quote: '屏蔽的选区',
    extra: JSON.stringify({ content_anchor_id: 'original-thread-anchor' }),
    relation: { relation: JSON.stringify({ '22-Original': { objType: 22 } }) },
    reply_list: { replies: [{ reply_id: 'host-reply' }] },
  };
  const raw = {
    source: { ...source, nativeDocumentId: 'Original' },
    people: [{ openId: 'visible' }, { openId: 'hidden' }],
    original: {
      nativeGraph: {
        documentId: 'Original',
        blocks: [
          {
            block_id: 'header',
            heading1: { elements: [{ mention_user: { user_id: 'visible' } }] },
          },
        ],
      },
    },
    components: [
      {
        id: 'host-sync',
        type: 'synced_reference',
        'src-token': 'Foreign',
        'src-block-id': 'private-root',
      },
    ],
    blocks: [
      { id: 'header', type: 'h1', text: '可见的标题' },
      {
        id: 'discussion',
        type: 'comment',
        commentId: 'host-comment',
        heading: '评论 / 屏蔽的选区',
        text: '原始回复',
      },
      { id: 'unknown-comment', type: 'comment', commentId: 'unknown', text: '屏蔽的选区' },
    ],
    comments: [thread, { comment_id: 'unknown', quote: '屏蔽的选区' }],
    media: [
      {
        id: 'picture',
        type: 'img',
        commentId: 'host-comment',
        replyId: 'host-reply',
        asset: 'visible-asset',
      },
    ],
  };
  const shown = registry.readableSnapshot(source, raw);
  assert.deepEqual(
    shown.people.map(p => p.openId),
    ['visible']
  );
  assert.deepEqual(
    shown.blocks.map(b => b.id),
    ['header', 'discussion']
  );
  assert.deepEqual(
    shown.media.map(m => m.id),
    ['picture']
  );
  assert.equal(shown.comments[0].quote, undefined);
  assert.equal(JSON.stringify(shown).includes('屏蔽的选区'), false);
});

test('body-only sibling receipts reuse a complete identical revision only after each independently proves permission', async t => {
  const { registry, store } = fixture(t);
  const entries = [direct, wiki].map(
    url => registry.register({ url, overrides: { parts: ['body'] } }).source
  );
  for (const entry of entries) store.recordMaterialIdentity(entry.id, observation(entry));
  const checks = new Set(),
    fullReads = [];
  const pipeline = new CollectionPipeline(store, {
    registry,
    automatic: false,
    bindingReader: async entry => {
      checks.add(entry.id);
      return observation(entry);
    },
    executors: {
      local: async ({ item }) => {
        fullReads.push(item.sourceId);
        return {
          identity: item.source.identity,
          normalized: {
            source: {
              ...item.source,
              nativeKind: 'docx',
              nativeToken: 'Original',
              revision: 4,
              coverage: { complete: true },
            },
            blocks: [{ id: 'p', type: 'p', text: '正文' }],
            components: [],
            comments: [],
            media: [],
            attachments: [],
          },
        };
      },
    },
  });
  try {
    const request = { requestId: 'same-content', sourceIds: entries.map(e => e.id) };
    const task = pipeline.create(request);
    await pipeline.tick();
    assert.deepEqual(new Set(entries.map(e => e.id)), checks);
    assert.equal(fullReads.length, 1);
    for (const entry of entries) {
      assert.equal(store.versions(entry.id).length, 1);
      assert.equal(store.readSnapshot(store.versions(entry.id)[0].snapshotId).source.id, entry.id);
    }
    assert.equal(
      store.db
        .prepare('select count(*) n from scoped_archive_receipts_v2 where task_id=?')
        .get(task.id).n,
      2
    );
    assert.equal(pipeline.create(request).id, task.id);
  } finally {
    await pipeline.close();
  }
});

test('import confirms the same original as the preview; a changed wiki and a mixed batch make no registrations', async t => {
  const { registry, store } = fixture(t);
  let target = 'Before';
  const preview = new SourcePreview(registry, {
    bindingReader: async entry => observation(entry, target),
  });
  const { sourceImportItems, importScopeLabel } =
    await import('../../public/materials/source-list.mjs');
  const pipeline = new CollectionPipeline(store, { registry, automatic: false });
  try {
    const items = [{ url: wiki }];
    const rows = await preview.preview(items);
    const confirmed = sourceImportItems(items, rows);
    assert.equal(confirmed[0].previewIdentity.materialId, rows[0].materialId);
    target = 'After';
    const changed = await preview.observations(confirmed);
    assert.throws(
      () => pipeline.importBatch({ requestId: 'confirm-before', items: confirmed }, changed),
      /预览后变化/
    );
    assert.equal(store.sources().length, 0);
    assert.equal(pipeline.all().length, 0);
    const pending = [{ url: 'https://one.feishu.cn/sheets/Book?unknown=selected' }];
    const pendingRows = await preview.preview(pending);
    assert.equal(importScopeLabel(pendingRows[0]), '范围待核实');
    const pendingItems = sourceImportItems(pending, pendingRows);
    const result = pipeline.importBatch(
      { requestId: 'scope-pending', items: pendingItems },
      await preview.observations(pendingItems)
    );
    assert.equal(result.taskId, null);
    assert.equal(pipeline.all().length, 0);
    assert.equal(result.results[0].pendingScope, true);
    const retried = pipeline.importBatch({ requestId: 'scope-pending', items: pendingItems });
    assert.deepEqual(retried, result);
    assert.equal(store.sources().length, 1);
  } finally {
    await pipeline.close();
  }
});
