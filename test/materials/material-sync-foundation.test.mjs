import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, chmodSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CollectionPipeline } from '../../src/materials/sync/collection-pipeline.mjs';
import { DataStore } from '../../src/materials/store/data-store.mjs';
import { SourceRegistry } from '../../src/materials/store/source-registry.mjs';
import { SourceService } from '../../src/materials/store/source-service.mjs';
import { sha } from '../../src/shared/storage-utils.mjs';
import { classifyVersion } from '../../src/materials/catalog/version-classifier.mjs';
import { planAcquisition } from '../../src/materials/sync/update-planner.mjs';

const range = { from: '2026-10-01T00:00:00.000Z', to: '2026-10-04T00:00:00.000Z' };
const document = { url: 'https://example.larkoffice.com/docx/Fixture', title: '纸灯展入口说明' };
const paragraph = {
  id: 'p1',
  type: 'p',
  text: '纸灯展入口标牌放在入口左侧，信息台需要预留充足的排队空间。'.repeat(10),
};

function fixture(t) {
  const store = new DataStore(mkdtempSync(join(tmpdir(), 'luli-sync-foundation-')));
  const registry = new SourceRegistry(store);
  registry.setPolicy({ kind: 'chat', version: 1, patch: { range } });
  let capture,
    sequence = 0,
    run;
  const pipeline = new CollectionPipeline(store, {
    registry,
    automatic: false,
    executors: Object.fromEntries(
      ['local', 'manual'].map(executor => [
        executor,
        ({ item }) => ({ identity: item.source.identity, ...capture }),
      ])
    ),
  });
  t.after(async () => {
    await pipeline.close();
    store.close();
  });
  return {
    store,
    registry,
    pipeline,
    catalog: pipeline.catalog,
    async collect(source, result, { resume = false, window } = {}) {
      capture = result;
      if (resume) pipeline.control({ id: run.id, action: 'resume' });
      else
        run = pipeline.create({
          requestId: 'capture-' + ++sequence,
          sourceIds: [source.id],
          ...(window && { windows: { [source.id]: [window] } }),
        });
      await pipeline.tick();
      return { ...pipeline.get(run.id).items[0], runId: run.id };
    },
  };
}

const captureDocument = (revision, body = [paragraph], extra = {}) => {
  const { source, ...content } = extra;
  return {
    normalized: {
      source: { title: document.title, revision, coverage: { complete: true }, ...source },
      blocks: body,
      ...content,
    },
  };
};

function asset(content, suffix, extra = {}) {
  const bytes = Buffer.from(content),
    name = sha(bytes) + '.' + suffix;
  return {
    row: { id: 'file-' + suffix, asset: name, ...extra },
    upload: { name, base64: bytes.toString('base64') },
    bytes,
  };
}

test('待补项去重并保存历史，旧 SQLite 重开后保留原文与引用', () => {
  const root = mkdtempSync(join(tmpdir(), 'luli-sync-migration-'));
  let store = new DataStore(root);
  try {
    const registry = new SourceRegistry(store),
      { source } = registry.register(document);
    const first = store.saveSource(source, captureDocument(1).normalized);
    store.close();
    const legacy = new DatabaseSync(join(root, 'runtime', 'data.sqlite'));
    legacy.exec(`DROP TABLE source_sync_progress; DROP TABLE source_pending_items;
      ALTER TABLE source_versions DROP COLUMN version_label;
      ALTER TABLE source_versions DROP COLUMN version_bump;
      ALTER TABLE source_versions DROP COLUMN version_reason;`);
    legacy.close();

    const oldReader = new DataStore(root, { readOnly: true });
    try {
      assert.equal(oldReader.sync.progress(source.id), null);
      assert.equal(oldReader.versions(source.id)[0].snapshotId, first.snapshotId);
    } finally {
      oldReader.close();
    }
    store = new DataStore(root);
    const gap = {
      origin: 'full_check_missing',
      itemType: 'document_comments',
      scopeKey: 'comments',
      label: '缺评论',
      detail: { expectedCount: 2 },
      runId: 'check-one',
    };
    const item = store.sync.register(source.id, gap);
    const duplicate = store.sync.register(source.id, {
      ...gap,
      origin: 'update_failure',
      runId: 'check-two',
      detail: { revision: 1 },
    });
    assert.equal(item.id, duplicate.id);
    assert.equal(duplicate.detectedRunId, 'check-one');
    assert.deepEqual(duplicate.detail, { expectedCount: 2, revision: 1 });
    assert.equal(store.sync.recordFailure(item.id, '服务限流').retryCount, 1);
    assert.equal(store.sync.resolve(source.id, { ids: [], runId: 'unrelated' }), 0);
    assert.equal(store.sync.resolve(source.id, { ids: [item.id], runId: 'repair' }), 1);
    assert.equal(store.sync.resolve(source.id, { ids: [item.id], runId: 'repair' }), 0);
    store.sync.confirm(source.id, {
      snapshotId: first.snapshotId,
      revision: 1,
      versionLabel: 'V1',
    });
    store.close();

    store = new DataStore(root);
    assert.deepEqual(store.sync.openItems(source.id), []);
    assert.equal(
      store.sync.pendingItems(source.id, { status: 'resolved' })[0].resolvedRunId,
      'repair'
    );
    assert.notEqual(store.sync.register(source.id, gap).id, item.id);
    assert.equal(store.sync.progress(source.id).lastVerifiedSnapshotId, first.snapshotId);
    assert.equal(
      store.readSnapshot(first.snapshotId, { fresh: true }).blocks[0].text,
      paragraph.text
    );
  } finally {
    store.close();
  }
});

test('文档主版本、小版本和无变化复用原引用，历史标签保持稳定', async t => {
  const { store, registry, catalog, collect } = fixture(t);
  const { source } = registry.register(document);
  const legacy = store.saveSource(source, captureDocument(1).normalized);
  const current = await collect(
    source,
    captureDocument(2, [{ ...paragraph, text: paragraph.text.replace('左侧', '右侧') }])
  );
  assert.equal(current.state, 'saved');
  assert.equal(catalog.detail({ id: source.id }).source.versionLabel, 'V1.1');
  const comment = { id: 'comment-1', replies: [{ id: 'reply-1', text: '已核对' }] };
  const sameBody = store.readSnapshot(current.snapshotId).blocks;
  const commented = await collect(source, captureDocument(2, sameBody, { comments: [comment] }));
  assert.equal(catalog.detail({ id: source.id }).source.versionLabel, 'V1.2');
  const unchanged = await collect(source, captureDocument(3, sameBody, { comments: [comment] }));
  assert.equal(unchanged.state, 'unchanged');
  assert.equal(unchanged.snapshotId, commented.snapshotId);
  assert.equal(store.sync.progress(source.id).lastVerifiedRevision, 3);
  const renamed = await collect(
    source,
    captureDocument(4, sameBody, {
      comments: [comment],
      source: { title: '纸灯展新说明' },
    })
  );
  const detail = catalog.detail({ id: source.id, snapshotId: renamed.snapshotId });
  assert.deepEqual(
    detail.versions.map(version => version.versionLabel),
    ['V2', 'V1.2', 'V1.1', 'V1']
  );
  assert.equal(detail.versions[0].versionBump, 'major');
  assert.match(detail.versions[0].versionReason, /标题/);
  assert.equal(catalog.list({ kind: 'document' }).items[0].versionLabel, 'V2');
  const history = catalog.detail({ id: source.id, snapshotId: legacy.snapshotId });
  assert.equal(history.source.versionLabel, 'V1');
  assert.equal(history.source.latestVersionLabel, 'V2');
  assert.equal(history.items[0].text, paragraph.text);
});

test('版本判定覆盖正文 15%、段落上限、表格行与多维表格结构', () => {
  const snap = (blocks, extra = {}) => ({ source: { title: document.title }, blocks, ...extra });
  const classify = (before, after) => classifyVersion('document', before, after).versionBump;
  const line = text => ({ ...paragraph, text });
  const baseline = snap([line('甲'.repeat(100))]);
  assert.equal(classify(baseline, snap([line('乙'.repeat(14) + '甲'.repeat(86))])), 'minor');
  assert.equal(classify(baseline, snap([line('乙'.repeat(15) + '甲'.repeat(85))])), 'major');
  const styled = { ...baseline.blocks[0], style: { bold: true } };
  assert.equal(classify(baseline, snap([styled])), 'minor');
  const rows = Array.from({ length: 10 }, (_, i) => ({
    id: 'row-' + i,
    type: 'sheet-row',
    sheet: 'sheet',
    cells: ['甲'.repeat(100)],
  }));
  for (const [count, bump] of [
    [5, 'minor'],
    [6, 'major'],
  ])
    assert.equal(
      classify(
        snap(rows),
        snap(rows.map((row, i) => (i < count ? { ...row, cells: ['乙' + '甲'.repeat(99)] } : row)))
      ),
      bump
    );
  assert.equal(
    classify(baseline, snap([...baseline.blocks, { id: 'h', type: 'h2', text: '新节' }])),
    'major'
  );
  assert.equal(
    classify(baseline, snap(baseline.blocks, { tables: [{ id: 'table', column_count: 2 }] })),
    'major'
  );

  const bitable = (count, filter = {}, fields = [{ id: 'field' }]) =>
    snap([], {
      original: {
        bitable: {
          fields,
          view: { filter },
          records: Array.from({ length: 20 }, (_, i) => ({
            id: String(i),
            values: [i < count ? '已调整' : i],
          })),
        },
      },
    });
  assert.equal(classify(bitable(0), bitable(2)), 'minor');
  assert.equal(classify(bitable(0), bitable(3)), 'major');
  assert.equal(classify(bitable(0), bitable(0, { conditions: [{ field: 'field' }] })), 'major');
  assert.equal(classify(bitable(0), bitable(0, {}, [{ id: 'new' }])), 'major');
});

test('缺失、损坏或空附件拦下更新，重试修复后推进进度并关闭对应待补', async t => {
  const { store, registry, catalog, collect } = fixture(t);
  const { source } = registry.register(document);
  const initial = await collect(source, captureDocument(1));
  assert.equal(initial.readback.status, 'passed');
  const original = store.sync.progress(source.id);
  const file = asset('纸灯展附件', 'bin');
  const rev2 = captureDocument(2, [paragraph], { attachments: [file.row] });
  const broken = await collect(source, rev2);
  assert.equal(broken.state, 'failed');
  assert.equal(broken.readback.status, 'failed');
  assert.equal(broken.pendingItems[0].origin, 'readback_failed');
  assert.equal(catalog.detail({ id: source.id }).source.versionLabel, 'V1');
  assert.deepEqual(store.sync.progress(source.id), original);
  assert.equal(store.versions(source.id).length, 1);

  const unrelated = store.sync.register(source.id, {
    origin: 'full_check_missing',
    itemType: 'document_comments',
    scopeKey: 'comments',
    label: '评论待补',
    detail: { expectedCount: 2, revision: 2 },
  });
  const fixed = await collect(source, { ...rev2, assets: [file.upload] }, { resume: true });
  assert.equal(fixed.state, 'saved');
  assert.equal(fixed.readback.status, 'passed');
  assert.equal(catalog.detail({ id: source.id }).source.versionLabel, 'V2');
  assert.deepEqual(
    fixed.pendingItems.map(item => item.id),
    [unrelated.id]
  );
  assert.equal(
    store.sync.pendingItems(source.id, { status: 'resolved' })[0].resolvedRunId,
    fixed.runId
  );

  const path = join(store.rawRoot, 'assets', file.row.asset);
  chmodSync(path, 0o600);
  writeFileSync(path, 'corrupt');
  const corrupted = await collect(source, rev2);
  assert.equal(corrupted.readback.status, 'failed');
  assert.equal(store.sync.progress(source.id).lastVerifiedSnapshotId, fixed.snapshotId);
  const restored = await collect(source, { ...rev2, assets: [file.upload] }, { resume: true });
  assert.equal(restored.state, 'unchanged');
  assert.equal(restored.snapshotId, fixed.snapshotId);
  assert.equal(catalog.detail({ id: source.id }).source.pendingCount, 1);

  const empty = asset('', 'bin');
  const rejected = await collect(source, {
    ...captureDocument(3, [paragraph], { attachments: [empty.row] }),
    assets: [empty.upload],
  });
  assert.equal(rejected.readback.status, 'failed');
  assert.equal(store.sync.progress(source.id).lastVerifiedRevision, 2);
});

test('大视频仅保存经当前飞书文件块核对的链接，独立统计本地文件数，拒绝错链', async t => {
  const { store, registry, catalog, collect } = fixture(t);
  const { source } = registry.register(document);
  const raw = {
    block_id: 'clip',
    block_type: 23,
    file: { token: 'file-current', name: 'BFCM.mp4.zip' },
  };
  const component = {
    id: 'clip',
    sourceBlockId: 'clip',
    type: 'file',
    token: raw.file.token,
    name: raw.file.name,
    declaredSize: 120 * 2 ** 20,
  };
  const link = {
    ...component,
    sourceSize: component.declaredSize,
    representation: 'source_link',
    sourceLink: document.url + '#clip',
  };
  const capture = (row, revision) =>
    captureDocument(revision, [paragraph, { id: 'clip', type: 'file', text: raw.file.name }], {
      documentRepresentation: 'native-current-v1',
      original: {
        nativeGraph: {
          complete: true,
          rootId: 'Fixture',
          documentId: 'Fixture',
          revision,
          blocks: [raw],
        },
      },
      source: {
        nativeDocumentId: 'Fixture',
        coverage: { complete: false, completeWithinScope: true, linkedVideoAttachments: 1 },
      },
      components: [component],
      attachments: [row],
    });
  const good = await collect(source, capture(link, 2));
  assert.equal(good.state, 'saved');
  assert.deepEqual(good.readback.verifiedArtifacts.attachments, { count: 0, linked: 1 });
  assert.equal(good.pendingCount, 0);
  assert.ok(good.readback.linkedFileKeys.includes('clip'));
  assert.deepEqual(good.readback.assetKeys, []);
  const next = await planAcquisition({
    store,
    catalog,
    source: store.getSource(source.id),
    item: { sourceId: source.id, policy: registry.effective(source.id) },
    checkOnline: async () => ({
      identity: source.identity,
      checkedAt: new Date().toISOString(),
      revision: 2,
    }),
  });
  assert.equal(next.outcome.state, 'unchanged');
  assert.equal(next.outcome.pendingCount, 0);
  const withMissingImage = capture(link, 3);
  const image = { id: 'photo', type: 'image', token: 'photo-current' };
  Object.assign(withMissingImage.normalized.source.coverage, {
    completeWithinScope: false,
    unread: { image: 1, iframe: 1 },
    media: { total: 1, saved: 0 },
  });
  withMissingImage.normalized.components.push(image, { id: 'embed', type: 'iframe' });
  withMissingImage.normalized.media = [{ ...image, error: '飞书暂时未返回图片' }];
  const readable = await collect(source, withMissingImage);
  assert.equal(readable.archiveStatus, 'partial');
  assert.deepEqual(readable.readback.verifiedArtifacts.attachments, { count: 0, linked: 1 });
  assert.equal(readable.readback.verifiedArtifacts.images, undefined);
  assert.equal(store.sync.progress(source.id).lastVerifiedRevision, 2);
  const corrupt = structuredClone(withMissingImage);
  corrupt.normalized.media[0].asset = '1'.repeat(64) + '.png';
  const rejected = await collect(source, corrupt);
  assert.equal(rejected.archiveStatus, 'unverified');
  assert.equal(store.getSource(source.id).snapshotId, readable.snapshotId);
  const wrong = await collect(source, capture({ ...link, sourceLink: document.url + '#other' }, 3));
  assert.equal(wrong.state, 'failed');
  assert.equal(store.sync.progress(source.id).lastVerifiedRevision, 2);
  const different = await collect(source, capture({ ...link, token: 'old-file' }, 3));
  assert.equal(different.state, 'failed');
});

test('原生文档先保存可读的新正文，大附件待补保留到原件验收通过', async t => {
  const { store, registry, catalog, collect } = fixture(t);
  const { source } = registry.register(document);
  const first = await collect(source, captureDocument(1));
  const component = { type: 'file', id: 'video', token: 'media', declaredSize: 95 * 2 ** 20 };
  const pendingFile = { ...component, archiveState: 'pending', error: '磁盘可用空间不足' };
  const graph = {
    complete: true,
    rootId: 'Fixture',
    documentId: 'Fixture',
    revision: 2,
    blocks: [{ block_id: 'video', block_type: 23, file: { token: 'media' } }],
  };
  const next = captureDocument(2, [{ ...paragraph, text: '入口已改到南门，今天起生效。' }], {
    documentRepresentation: 'native-current-v1',
    original: { nativeGraph: graph },
    source: { nativeDocumentId: 'Fixture', coverage: { complete: false, unread: { file: 1 } } },
    components: [component],
    attachments: [pendingFile],
  });
  const pending = await collect(source, next);
  assert.equal(pending.state, 'partial');
  assert.equal(pending.archiveStatus, 'partial');
  assert.notEqual(pending.snapshotId, first.snapshotId);
  assert.equal(catalog.detail({ id: source.id }).items[0].text, next.normalized.blocks[0].text);
  assert.equal(store.sync.progress(source.id).lastVerifiedSnapshotId, first.snapshotId);
  const repeat = await collect(source, next);
  assert.equal(repeat.snapshotId, pending.snapshotId);
  assert.equal(repeat.pendingItems[0].id, pending.pendingItems[0].id);
  const file = asset('补齐的原件', 'bin');
  const fixed = await collect(source, {
    ...captureDocument(2, next.normalized.blocks, {
      source: { nativeDocumentId: 'Fixture', coverage: { complete: true } },
      components: [{ ...component, declaredSize: file.bytes.length }],
      attachments: [
        {
          ...component,
          declaredSize: file.bytes.length,
          asset: file.upload.name,
          size: file.bytes.length,
        },
      ],
    }),
    assets: [file.upload],
  });
  assert.equal(fixed.readback.status, 'passed');
  assert.equal(fixed.pendingCount, 0);
  assert.equal(store.sync.progress(source.id).lastVerifiedSnapshotId, fixed.snapshotId);
  assert.equal(store.readSnapshot(first.snapshotId).blocks[0].text, paragraph.text);
});

test('采集部分完成或失败时保留待补项，补齐同飞书版本的历史图片只升小版本', async t => {
  const { store, registry, catalog, collect } = fixture(t);
  const { source } = registry.register(document);
  const image = asset('图片原始文件', 'png', { type: 'image' });
  const missing = captureDocument(7, [paragraph], {
    media: [{ id: image.row.id, type: 'image' }],
    source: { coverage: { complete: false, media: { total: 1, saved: 0 } } },
  });
  const history = store.saveSource(source, missing.normalized);
  const partial = await collect(source, { ...missing, state: 'partial' });
  assert.equal(partial.state, 'partial');
  assert.equal(partial.readback.status, 'skipped');
  assert.equal(partial.pendingItems[0].itemType, 'document_attachments');
  const failed = await collect(source, { ...missing, state: 'failed' }, { resume: true });
  assert.equal(failed.state, 'failed');
  assert.equal(failed.pendingItems[0].id, partial.pendingItems[0].id);
  assert.equal(store.sync.progress(source.id), null);
  assert.equal(store.getSource(source.id).snapshotId, history.snapshotId);
  const supplemented = await collect(
    source,
    {
      ...captureDocument(7, [paragraph], { media: [image.row] }),
      assets: [image.upload],
    },
    { resume: true }
  );
  assert.equal(supplemented.pendingCount, 0);
  assert.equal(catalog.detail({ id: source.id }).source.versionLabel, 'V1.1');
});

test('群聊按编号合并消息并核验实际窗口，空窗口要有完整分页证据', async t => {
  const { store, registry, catalog, collect } = fixture(t);
  const { source } = registry.register({ url: 'oc_fixture' });
  const window = { from: range.from, to: '2026-10-03T00:00:00.000Z' };
  const later = { from: window.to, to: range.to };
  const message = (id, createdAt, text) => ({
    id,
    messageId: id,
    type: 'message',
    createdAt,
    text,
  });
  const capture = (window, blocks) => ({
    normalized: { source: { coverage: { complete: true } }, blocks },
    coverageWindow: { ...window, complete: true, evidence: '平台分页结束' },
  });
  const first = await collect(
    source,
    capture(window, [{ ...message('m1', window.from, '原文'), updatedAt: window.from }]),
    {
      window,
    }
  );
  assert.equal(first.state, 'saved');
  const mismatch = capture(window, [message('m1', window.from, '更新')]);
  mismatch.normalized.blocks[0].type = 'paragraph';
  assert.equal((await collect(source, mismatch, { window })).readback.status, 'failed');
  assert.equal(store.sync.progress(source.id).lastVerifiedSnapshotId, first.snapshotId);
  assert.equal((await collect(source, capture(later, []), { window: later })).state, 'saved');
  assert.equal(store.sync.openItems(source.id).length, 1);
  const retry = await collect(
    source,
    capture(window, [
      { ...message('m1', window.from, '更新'), updatedAt: '2026-10-03T01:00:00.000Z' },
      message('m2', '2026-10-02T00:00:00Z', '接续'),
    ]),
    { window }
  );
  assert.equal(retry.pendingCount, 0);
  const detail = catalog.detail({ id: source.id });
  assert.deepEqual(
    detail.items.map(row => row.text),
    ['更新', '接续']
  );
  assert.deepEqual(detail.source.confirmedProgress.coveredSpans, [range]);
  assert.equal(detail.source.versionLabel, null);
  assert.ok(
    detail.versions.every(
      version => version.versionLabel === null && version.versionBump === 'none'
    )
  );
});

test('原生修订待核仍保存安全占位并保留待补，既有旧文无法重新进入当前检索', async t => {
  const { registry, catalog, collect } = fixture(t);
  const { source } = registry.register({ url: 'oc_fixture' });
  const row = {
    id: 'om_review',
    messageId: 'om_review',
    type: 'message',
    createdAt: range.from,
    text: '旧文本',
  };
  const window = { ...range, complete: true, evidence: '原始分页结束' };
  const first = await collect(
    source,
    {
      normalized: { source: { coverage: { complete: true } }, blocks: [row] },
      coverageWindow: window,
    },
    { window: range }
  );
  assert.equal(first.state, 'saved');
  const result = await collect(
    source,
    {
      normalized: {
        source: {
          coverage: { complete: false, paginationComplete: true, warnings: ['原始消息修订待核'] },
        },
        original: { nativePageResults: [{ data: { items: [] } }] },
        blocks: [{ ...row, text: '', revisionUncertain: true, revisionSource: 'unverified' }],
      },
      coverageWindow: window,
    },
    { window: range }
  );
  assert.equal(result.state, 'partial');
  assert.notEqual(result.snapshotId, first.snapshotId);
  assert.ok(result.pendingCount);
  const current = catalog.conversation(source);
  assert.equal(current.items[0].text, '内容待核');
  assert.ok(!JSON.stringify(current.items).includes('旧文本'));
});

test('群聊只接受有平台类型依据的空系统消息，历史记录也可在合并视图辨认', async t => {
  const { registry, catalog, collect } = fixture(t);
  const { source } = registry.register({ url: 'oc_fixture' });
  const block = {
    id: 'event',
    type: 'message',
    messageId: 'event',
    createdAt: range.from,
    text: '',
  };
  const pack = (nativeType, row = block) => ({
    normalized: {
      source: { coverage: { complete: true } },
      blocks: [row],
      original: { messages: [{ message_id: 'event', msg_type: nativeType }] },
    },
    coverageWindow: { ...range, complete: true, evidence: '平台分页结束' },
  });
  assert.equal((await collect(source, pack('text'), { window: range })).state, 'failed');
  const saved = await collect(source, pack('system'), { window: range });
  assert.equal(
    saved.state,
    'saved',
    JSON.stringify({ error: saved.error, readback: saved.readback })
  );
  assert.equal(catalog.detail({ id: source.id }).items[0].messageType, 'system');
});

test('正文图片从本版本同一块打开，缺少或错配的文件仍然阻止验收', async t => {
  const { registry, catalog, collect } = fixture(t);
  const { source } = registry.register(document);
  const img = asset('原图', 'png', { type: 'image', token: 'photo' });
  const block = { type: 'image', id: img.row.id, token: 'photo' };
  const pack = token => ({
    ...captureDocument(1, [paragraph, { ...block, token }], { media: [img.row] }),
    assets: [img.upload],
  });
  assert.equal((await collect(source, pack('other'))).state, 'failed');
  const saved = await collect(source, pack('photo'));
  assert.equal(saved.readback.status, 'passed');
  assert.equal(
    catalog.detail({ id: source.id }).items.find(row => row.id === block.id).asset,
    img.row.asset
  );
});

test('会议明确没有总结时核对飞书原回执，下次仍可补入新生成的总结', async t => {
  const { registry, collect, store } = fixture(t);
  const { source } = registry.register({
    url: 'https://example.larkoffice.com/minutes/Fixture',
    overrides: { parts: ['summary'] },
  });
  const normalized = {
    source: { minuteToken: 'Fixture', coverage: { complete: true, parts: { summary: 'absent' } } },
    blocks: [],
    original: {
      minutes: { minutes: [{ minute_token: 'Fixture', note_id: '', artifacts: { summary: '' } }] },
    },
  };
  const missing = await collect(source, { normalized: { ...normalized, original: {} } });
  assert.notEqual(missing.readback.status, 'passed');
  const verified = await collect(source, { normalized });
  assert.deepEqual(verified.readback.verifiedArtifacts.summary, { count: 0, status: 'absent' });
  assert.equal(verified.pendingCount, 0);
  store.sync.register(source.id, {
    origin: 'full_check_missing',
    itemType: 'meeting_summary',
    scopeKey: 'summary',
    label: '线上已见总结',
    runId: 'check-summary',
    detail: { part: 'summary' },
  });
  assert.equal((await collect(source, { normalized })).pendingCount, 1);
  const produced = await collect(source, {
    normalized: {
      ...normalized,
      source: {
        minuteToken: 'Fixture',
        coverage: { complete: true, parts: { summary: 'acquired' } },
      },
      derived: { summary: '平台后来生成的总结' },
    },
  });
  assert.equal(produced.readback.verifiedArtifacts.summary.count, 1);
  assert.equal(produced.pendingCount, 0);
  assert.equal(store.readSnapshot(produced.snapshotId).derived.summary, '平台后来生成的总结');
});

test('会议按策略核对逐字稿、平台总结、录音和名单，区分主、小及不升版本', async t => {
  const { store, registry, catalog, collect } = fixture(t);
  const { source } = registry.register({
    url: 'https://example.larkoffice.com/minutes/Fixture',
    overrides: { parts: ['summary'] },
  });
  const base = {
    source: { coverage: { complete: true } },
    blocks: [],
    derived: { summary: '会上确认入口位置' },
  };
  const capture = normalized => collect(source, { normalized });
  assert.equal((await capture(base)).state, 'saved');
  assert.equal(catalog.detail({ id: source.id }).source.versionLabel, 'V1');
  await capture({ ...base, derived: { summary: '会上确认入口位置和开门时间' } });
  assert.equal(catalog.detail({ id: source.id }).source.versionLabel, 'V1.1');
  registry.setSource({
    id: source.id,
    version: 1,
    overrides: { parts: ['transcript', 'summary'] },
  });
  assert.equal((await capture(base)).readback.status, 'failed');
  assert.equal(catalog.detail({ id: source.id }).source.versionLabel, 'V1.1');
  const transcript = {
    ...base,
    blocks: [{ id: 't1', type: 'transcript', text: '入口设在左侧。' }],
  };
  assert.equal((await capture(transcript)).pendingCount, 0);
  assert.equal(catalog.detail({ id: source.id }).source.versionLabel, 'V2');

  registry.setSource({
    id: source.id,
    version: 2,
    overrides: { parts: ['transcript', 'summary', 'roster', 'recording'] },
  });
  const roster = {
    participantDirectory: { members: [{ id: 'fixture-person', name: '测试参会者' }] },
  };
  const recording = asset('本地录音文件', 'mp3', { type: 'recording', mime: 'audio/mpeg' });
  const missing = {
    ...transcript,
    source: { ...transcript.source, ...roster },
    media: [recording.row],
  };
  assert.equal((await capture(missing)).readback.status, 'failed');
  const finished = await collect(source, { normalized: missing, assets: [recording.upload] });
  assert.equal(finished.pendingCount, 0);
  assert.equal(catalog.detail({ id: source.id }).source.versionLabel, 'V3');
  const binding = {
    ...missing,
    blocks: missing.blocks.map(row => ({ ...row, speaker: '测试参会者' })),
  };
  assert.equal((await capture(binding)).state, 'unchanged');
  assert.equal(store.versions(source.id).length, 4);
});

test('人工材料导入先验收本地原件，标题不升级，补备注与替换附件按规则升级', async t => {
  const { store, registry, catalog, collect } = fixture(t);
  const sources = new SourceService(store, { materialCatalog: catalog });
  const input = {
    requestId: 'manual-fixture',
    title: '入口备忘',
    text: paragraph.text,
    files: [{ name: '附件.txt', data: Buffer.from('资料').toString('base64') }],
  };
  const { source } = registry.registerManual(input, sources);
  const saved = store.sync.progress(source.id);
  assert.equal(saved.lastVerifiedVersionLabel, 'V1');
  assert.equal(saved.verifiedArtifacts.attachments.count, 1);
  const updated = sources.register({ ...input, id: source.id, kind: 'manual', title: '标题调整' });
  assert.equal(updated.snapshotId, source.snapshotId);
  assert.equal(catalog.detail({ id: source.id }).source.title, '标题调整');
  sources.register({ ...input, id: source.id, kind: 'manual', summary: '备注' });
  assert.equal(catalog.detail({ id: source.id }).source.versionLabel, 'V1.1');
  const replaced = sources.register({
    ...input,
    id: source.id,
    kind: 'manual',
    files: [{ name: '附件.txt', data: Buffer.from('替换资料').toString('base64') }],
  });
  assert.equal(catalog.detail({ id: source.id }).source.versionLabel, 'V2');
  const reference = store.readSnapshot(replaced.snapshotId).attachments[0];
  const path = join(store.rawRoot, 'assets', reference.asset);
  chmodSync(path, 0o600);
  writeFileSync(path, 'broken');
  const progress = store.sync.progress(source.id);
  const failed = await collect(source, { normalized: store.readSnapshot(replaced.snapshotId) });
  assert.equal(failed.readback.status, 'failed');
  assert.deepEqual(store.sync.progress(source.id), progress);
  assert.equal(store.sync.openItems(source.id)[0].origin, 'readback_failed');
  sources.register({
    ...input,
    id: source.id,
    kind: 'manual',
    files: [{ name: '附件.txt', data: Buffer.from('替换资料').toString('base64') }],
  });
  assert.equal(catalog.detail({ id: source.id }).source.versionLabel, 'V2');
  assert.equal(store.sync.openItems(source.id).length, 0);
});

test('空文档和评论声明缺口不能替换已验收正文，能打开有记录的表格', async t => {
  const { store, registry, collect } = fixture(t);
  const { source } = registry.register(document);
  assert.equal((await collect(source, captureDocument(1, []))).readback.status, 'failed');
  assert.equal(store.getSource(source.id).snapshotId, undefined);
  const historical = await collect(source, captureDocument(1), { resume: true });
  assert.equal(historical.pendingCount, 0);
  const comments = captureDocument(2, [paragraph], {
    source: {
      coverage: { complete: true, commentsRead: { complete: true, count: 1, replies: 1 } },
    },
    comments: [{ id: 'one', replies: [] }],
  });
  assert.equal((await collect(source, comments)).readback.status, 'failed');
  assert.equal(store.sync.progress(source.id).lastVerifiedRevision, 1);
  const table = captureDocument(2, [{ id: 'r', type: 'sheet-row', cells: ['有效记录'] }], {
    tables: [{ id: 'sheet', column_count: 1 }],
    comments: [{ id: 'one', replies: [{ id: 'reply', text: '核对完毕' }] }],
  });
  assert.equal((await collect(source, table, { resume: true })).pendingCount, 0);
});

test('恢复曾经保存过的正文会产生新版本，原快照仍按原版本打开', async t => {
  const { store, registry, catalog, collect } = fixture(t);
  const { source } = registry.register(document);
  const original = { ...captureDocument(1), capturedAt: range.from };
  const first = await collect(source, original);
  await collect(source, {
    ...captureDocument(2, [{ ...paragraph, text: '原文已替换' }]),
    capturedAt: range.from,
  });
  const reverted = await collect(source, original);
  assert.notEqual(reverted.snapshotId, first.snapshotId);
  assert.equal(store.sync.progress(source.id).lastVerifiedVersionLabel, 'V3');
  const historic = catalog.detail({ id: source.id, snapshotId: first.snapshotId });
  assert.equal(historic.source.versionLabel, 'V1');
  assert.equal(historic.items[0].text, paragraph.text);
});
