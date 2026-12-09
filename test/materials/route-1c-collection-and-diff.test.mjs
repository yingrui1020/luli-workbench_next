import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildBeforeAfterDiff,
  buildChatIncrementalSlice,
  chatMessageDigest,
  compareSnapshots,
  detectSensitiveMinorChanges,
  locateQuote,
} from '../../src/materials/store/source-diff.mjs';
import { classifyVersion } from '../../src/materials/catalog/version-classifier.mjs';
import { citationText } from '../../src/shared/dictionary-evidence.mjs';
import { MaterialLibrary, materialText } from '../../src/materials/store/material-library.mjs';
import { DataStore } from '../../src/materials/store/data-store.mjs';
import { SourceRegistry } from '../../src/materials/store/source-registry.mjs';
import { PeopleStore } from '../../src/people/people-store.mjs';
import { MaterialCatalog } from '../../src/materials/catalog/material-catalog.mjs';
import { MaterialConsumer } from '../../src/materials/store/material-consumer.mjs';
import { CollectionPipeline } from '../../src/materials/sync/collection-pipeline.mjs';
import {
  selectionDescriptor,
  recordsFor,
} from '../../src/materials/catalog/select-material-records.mjs';
import { beijingClock } from '../../src/materials/sync/schedule-policy.mjs';
import { sha } from '../../src/shared/storage-utils.mjs';

test('detectSensitiveMinorChanges scans only ±5 char local change windows and ignores unchanged columnLabels', () => {
  const longBefore =
    '1. 2026年纸灯展活动不仅要做好接待服务，预算5000元，不断优化未来体验，包含现场所有摊主统一佩戴微章入场。';
  const longAfter =
    '1. 2026年纸灯展活动不仅要做好接待服务，预算5000元，不断优化未来体验，包含现场所有摊主统一佩戴徽章入场。';
  assert.deepEqual(
    detectSensitiveMinorChanges([{ beforeText: longBefore, afterText: longAfter }]),
    {
      sensitive: false,
      reasons: [],
    }
  );
  for (const [beforeText, afterText] of [
    ['不断完善动线指引', '持续完善动线指引'],
    ['未来规划方向', '后续规划方向'],
    ['发起集中讨论', '展开集中讨论'],
    ['一起整理物料', '共同整理物料'],
  ]) {
    assert.equal(
      detectSensitiveMinorChanges([{ beforeText, afterText }]).sensitive,
      false,
      `${beforeText} -> ${afterText} should not be flagged sensitive`
    );
  }

  for (const [beforeText, afterText, expectedReason] of [
    ['2000元', '3000元', '金额'],
    ['12月1日', '12月2日', '日期或时间'],
    ['含手作摊', '不含手作摊', '范围、条件或否定'],
    ['10％', '15%', '比例'],
    ['门槛待定', '门槛降低', '门槛或阈值'],
    ['无特殊说明', '有豁免条款', '范围、条件或否定'],
  ]) {
    const res = detectSensitiveMinorChanges([{ beforeText, afterText }]);
    assert.equal(res.sensitive, true);
    assert.ok(res.reasons.includes(expectedReason));
  }

  // Table row with sensitive columnLabels ('预算金额', '截止日期', '是否含税') and unchanged number cell
  const baseRow = {
    id: 'rec-1',
    type: 'row',
    columnLabels: ['序号', '预算金额', '截止日期', '备注说明'],
    cells: ['1', '5000元', '2026-12-01', '现场统一佩戴微章'],
    text: '序号：1\n预算金额：5000元\n截止日期：2026-12-01\n备注说明：现场统一佩戴微章',
  };
  const typoRow = {
    ...baseRow,
    cells: ['1', '5000元', '2026-12-01', '现场统一佩戴徽章'],
    text: '序号：1\n预算金额：5000元\n截止日期：2026-12-01\n备注说明：现场统一佩戴徽章',
  };
  const diff = buildBeforeAfterDiff({ blocks: [baseRow] }, { blocks: [typoRow] });
  assert.equal(diff.changed.length, 1);
  assert.deepEqual(diff.sensitiveCheck, { sensitive: false, reasons: [] });
});

test('table row LCS alignment eliminates shifted-row avalanche, detects multi-row headers, comment anchors and heading edits', () => {
  const makeRow = (n, category, detail) => ({
    id: `tbl-row-${n}`,
    type: 'row',
    table: 'tbl',
    row: n,
    heading: '展区排期',
    cells: [category, detail],
    text: `${category} | ${detail}`,
  });

  const beforeRows = [makeRow(1, '2026 纸灯展总表', ''), makeRow(2, '展区名称', '值班说明')];
  for (let i = 3; i <= 122; i++) {
    beforeRows.push(makeRow(i, `展区-${i - 2}`, `常规巡检说明第 ${i - 2} 项`));
  }

  // Insert 1 row right after the 2-row header (at row 3), shifting 120 rows down by +1
  const afterRows = [
    makeRow(1, '2026 纸灯展总表', ''),
    makeRow(2, '展区名称', '值班说明'),
    makeRow(3, '新增临时展区', '东门补充引导'),
  ];
  for (let i = 3; i <= 122; i++) {
    afterRows.push(makeRow(i + 1, `展区-${i - 2}`, `常规巡检说明第 ${i - 2} 项`));
  }

  const prevSnap = {
    source: { title: '纸灯展排期', revisedAt: '2026-11-01T00:00:00Z' },
    blocks: beforeRows,
  };
  const nextSnap = {
    source: { title: '纸灯展排期', revisedAt: '2026-11-02T00:00:00Z' },
    blocks: afterRows,
  };

  const diff = buildBeforeAfterDiff(prevSnap, nextSnap);
  assert.equal(diff.changed.length, 0);
  assert.equal(diff.deleted.length, 0);
  assert.equal(diff.added.length, 1);
  assert.equal(diff.added[0].blockId, 'tbl-row-3');
  assert.equal(diff.added[0].afterText, '新增临时展区 | 东门补充引导');
  // Multi-row header: row 1 is single-cell spanning title, row 2 has column names
  assert.deepEqual(diff.headerBlockIds, ['tbl-row-1', 'tbl-row-2']);
  assert.equal(diff.added[0].tableHeaderRow, '2026 纸灯展总表 | \n展区名称 | 值班说明');

  // Version classifier also treats 1 inserted row in 120-row table as minor, not major
  assert.equal(classifyVersion('document', prevSnap, nextSnap).versionBump, 'minor');

  // compareSnapshots does not mark all blocks changed when only revisedAt changes
  const revisedOnly = compareSnapshots(prevSnap, {
    ...prevSnap,
    source: { ...prevSnap.source, revisedAt: '2026-11-05T00:00:00Z' },
  });
  assert.deepEqual(revisedOnly.changed, []);
  assert.equal(revisedOnly.metadataChanged, true);

  // Comment update automatically pulls originBlock into headerBlockIds
  const docBefore = {
    blocks: [
      { id: 'h1', type: 'h1', text: '2025 旧版规范' },
      { id: 'p-target', type: 'p', text: '东入口采用圆形标牌。' },
    ],
    comments: [],
  };
  const docWithComment = {
    blocks: [
      ...docBefore.blocks,
      {
        id: 'comment-c1',
        type: 'comment',
        originBlock: 'p-target',
        commentId: 'c1',
        text: '[林青 2026-11-02 10:00:00] 请确认标牌尺寸',
      },
    ],
    comments: [
      {
        comment_id: 'c1',
        blockId: 'p-target',
        replies: [{ reply_id: 'r1', text: '请确认标牌尺寸' }],
      },
    ],
  };
  const commentDiff = buildBeforeAfterDiff(docBefore, docWithComment);
  assert.ok(commentDiff.headerBlockIds.includes('p-target'));

  // In-place heading text edit triggers major version bump
  const docRenamedHeading = {
    source: { title: '规范' },
    blocks: [
      { id: 'h1', type: 'h1', text: '2026 新版规范' },
      { id: 'p-target', type: 'p', text: '东入口采用圆形标牌。' },
    ],
  };
  assert.equal(
    classifyVersion('document', { source: { title: '规范' }, ...docBefore }, docRenamedHeading)
      .versionBump,
    'major'
  );
});

test('buildChatIncrementalSlice detects edited/withdrawn historical messages and supports optional adjacent context', () => {
  const t1 = '2026-11-01T08:00:00.000Z';
  const t2 = '2026-11-01T08:05:00.000Z';
  const t3 = '2026-11-01T08:10:00.000Z';
  const t4 = '2026-11-01T08:20:00.000Z';
  const watermark = {
    lastMessageAt: t2,
    lastMessageId: 'om_2',
    processedMessageIds: ['om_1', 'om_2'],
  };

  // om_1 was edited at t3 (> t2), no new message added
  const editedSnapshot = {
    blocks: [
      {
        id: 'om_1',
        messageId: 'om_1',
        type: 'message',
        createdAt: t1,
        updatedAt: t3,
        edited: true,
        deleted: false,
        text: '改口后的东入口集合点',
      },
      {
        id: 'om_2',
        messageId: 'om_2',
        type: 'message',
        createdAt: t2,
        updatedAt: t2,
        edited: false,
        deleted: false,
        text: '收到',
      },
    ],
  };
  const sliceEdited = buildChatIncrementalSlice(editedSnapshot, watermark);
  assert.deepEqual(sliceEdited.newBlockIds, ['om_1']);
  assert.equal(sliceEdited.zeroContentChange, false);

  // om_2 (the cursor message itself!) was withdrawn at t3
  const withdrawnCursor = {
    blocks: [
      {
        id: 'om_1',
        messageId: 'om_1',
        type: 'message',
        createdAt: t1,
        updatedAt: t1,
        edited: false,
        deleted: false,
        text: '原集合点',
      },
      {
        id: 'om_2',
        messageId: 'om_2',
        type: 'message',
        createdAt: t2,
        updatedAt: t3,
        edited: false,
        deleted: true,
        text: '',
      },
    ],
  };
  const sliceWithdrawn = buildChatIncrementalSlice(withdrawnCursor, watermark);
  assert.deepEqual(sliceWithdrawn.newBlockIds, ['om_2']);
  assert.equal(sliceWithdrawn.zeroContentChange, false);

  // messageDigests comparison + optional includeAdjacentContext
  const baseBlock1 = withdrawnCursor.blocks[0];
  const withNewIsolated = {
    blocks: [
      baseBlock1,
      {
        id: 'om_2',
        messageId: 'om_2',
        type: 'message',
        createdAt: t2,
        updatedAt: t2,
        edited: false,
        deleted: false,
        text: '方案按第二版执行',
      },
      {
        id: 'om_3',
        messageId: 'om_3',
        type: 'message',
        createdAt: t4,
        updatedAt: t4,
        edited: false,
        deleted: false,
        text: '同意上述安排',
      },
    ],
  };
  const digestWatermark = {
    ...watermark,
    messageDigests: {
      om_1: chatMessageDigest(baseBlock1),
      om_2: chatMessageDigest(withNewIsolated.blocks[1]),
    },
  };
  assert.deepEqual(
    buildChatIncrementalSlice(withNewIsolated, digestWatermark).replyContextBlockIds,
    []
  );
  assert.deepEqual(
    buildChatIncrementalSlice(withNewIsolated, digestWatermark, { includeAdjacentContext: true })
      .replyContextBlockIds,
    ['om_1', 'om_2']
  );
});

test('MaterialConsumer deduplicates table cell blocks, skips decorative images, indexes merge_forward quotes, and enables note-only meetings', () => {
  const root = mkdtempSync(join(tmpdir(), 'luli-1c-consumer-'));
  const store = new DataStore(root);
  const registry = new SourceRegistry(store);
  const people = new PeopleStore(store);
  const library = new MaterialLibrary(store);
  const catalog = new MaterialCatalog(store, { registry, people, library });
  const consumer = new MaterialConsumer(store, { registry, catalog, people });
  try {
    // 1. Docx table with row + cell child blocks + real image vs decorative icon
    const doc = registry.register({ url: 'https://example.larkoffice.com/docx/TableDedup' }).source;
    const realImg = sha(Buffer.from('real-diagram')) + '.png';
    const iconImg = sha(Buffer.from('tiny-icon')) + '.png';
    store.saveSource(doc, {
      source: { ...doc, revision: 1, coverage: { complete: true } },
      blocks: [
        { id: 'intro', type: 'p', text: '前言说明' },
        {
          id: 'tbl-row-1',
          type: 'row',
          table: 'tbl',
          row: 1,
          cells: ['展区', '负责人'],
          text: '展区 | 负责人',
        },
        {
          id: 'cell-p1',
          type: 'p',
          table: 'tbl',
          cellId: 'c1',
          inTableCell: true,
          text: '展区',
        },
        {
          id: 'cell-p2',
          type: 'p',
          table: 'tbl',
          cellId: 'c2',
          inTableCell: true,
          text: '负责人',
        },
      ],
      media: [
        { id: 'diagram-1', asset: realImg, mime: 'image/png', width: 800, height: 600 },
        {
          id: 'icon-1',
          asset: iconImg,
          mime: 'image/png',
          width: 32,
          height: 32,
          decorative: true,
        },
      ],
    });
    const docManifest = consumer.freeze({ requestId: 'doc-dedup', sourceIds: [doc.id] });
    assert.deepEqual(docManifest.versions[0].blockIds, ['intro', 'tbl-row-1']);
    assert.deepEqual(docManifest.versions[0].imageIds, ['diagram-1']);

    // 2. Chat merge_forward full-text search & quote citation verification + sticker skip
    registry.setPolicy({
      kind: 'chat',
      version: 1,
      patch: { range: { from: '2026-11-01T00:00:00Z', to: '2026-11-10T00:00:00Z' } },
    });
    const chat = registry.register({
      url: 'https://applink.feishu.cn/client/chat/open?openChatId=oc_forward_test',
    }).source;
    const stickerAsset = sha(Buffer.from('sticker-bytes')) + '.png';
    const chatSaved = store.saveSource(chat, {
      source: { ...chat, coverage: { complete: true, paginationComplete: true } },
      blocks: [
        {
          id: 'om_fwd',
          messageId: 'om_fwd',
          type: 'message',
          messageType: 'merge_forward',
          createdAt: '2026-11-02T02:00:00Z',
          updatedAt: '1793584800000',
          text: '合并转发聊天记录',
          forwardedMessages: [
            {
              type: 'text',
              deleted: false,
              sender: { id: 'ou_alice', name: '林青' },
              create_time: '1793584700000',
              content: '西入口检票口增加双通道围栏',
            },
          ],
        },
        {
          id: 'om_sticker',
          messageId: 'om_sticker',
          type: 'message',
          messageType: 'sticker',
          decorative: true,
          createdAt: '2026-11-02T02:01:00Z',
          updatedAt: '1793584860000',
          text: '[表情包]',
        },
      ],
      media: [
        {
          id: 'om_sticker-resource-0',
          messageId: 'om_sticker',
          messageType: 'sticker',
          decorative: true,
          asset: stickerAsset,
          mime: 'image/png',
        },
      ],
    });
    assert.match(materialText(store.readSnapshot(chatSaved.snapshotId).blocks[0]), /双通道围栏/);
    assert.match(
      citationText(store.readSnapshot(chatSaved.snapshotId).blocks[0], { blockId: 'om_fwd' }),
      /西入口检票口增加双通道围栏/
    );
    assert.equal(
      locateQuote(store.readSnapshot(chatSaved.snapshotId), {
        blockId: 'om_fwd',
        quote: '西入口检票口增加双通道围栏',
      })?.id,
      'om_fwd'
    );
    const searchHits = library.list({ q: '双通道围栏' });
    assert.equal(searchHits.total, 1);
    assert.equal(searchHits.items[0].id, chat.id);
    const chatManifest = consumer.freeze({ requestId: 'chat-fwd', sourceIds: [chat.id] });
    assert.deepEqual(chatManifest.versions[0].imageIds, []);

    // 3. Meeting without transcript blocks but with derived.noteMarkdown is eligible
    const meeting = registry.register({
      url: 'https://example.larkoffice.com/minutes/NoteOnlyMeeting',
    }).source;
    store.saveSource(meeting, {
      source: { ...meeting, coverage: { complete: true, parts: { summary: 'acquired' } } },
      blocks: [],
      derived: {
        provider: 'Feishu',
        summary: '智能纪要摘要',
        noteMarkdown: '会议确认北广场搭设应急雨棚。',
      },
    });
    const [meetingRecord] = recordsFor(catalog, [store.getSource(meeting.id)]);
    const descriptor = selectionDescriptor(catalog, meetingRecord);
    assert.equal(descriptor.blockCount, 1);
    assert.equal(descriptor.eligible, true);
  } finally {
    store.close();
  }
});

test('interrupted task does not freeze daily schedule, runtime lock is per active item, and synced_reference saves partial readable snapshot', async t => {
  const root = mkdtempSync(join(tmpdir(), 'luli-1c-pipeline-'));
  const store = new DataStore(root);
  const registry = new SourceRegistry(store);
  let holdFirst, releaseFirst;
  const firstEntered = new Promise(resolve => {
    holdFirst = resolve;
  });
  const firstGate = new Promise(resolve => {
    releaseFirst = resolve;
  });

  const captureDoc = item => ({
    identity: item.source.identity,
    normalized: {
      source: { title: item.source.title, revision: 1, coverage: { complete: true } },
      blocks: [{ id: 'p1', type: 'p', text: `正文：${item.source.title}` }],
    },
  });

  let pipeline = new CollectionPipeline(store, {
    registry,
    automatic: false,
    executors: {
      local: async ({ item }) => {
        if (item.source.title === 'SlowDaily1') {
          holdFirst();
          await firstGate;
        }
        if (item.source.title === 'SyncedHost') {
          const isExcluded = item.policy.excludedComponents?.some(c => c.componentId === 'sync1');
          return {
            identity: item.source.identity,
            normalized: {
              documentRepresentation: 'native-current-v1',
              original: {
                nativeGraph: {
                  complete: true,
                  rootId: 'SyncedHost',
                  documentId: 'SyncedHost',
                  revision: 3,
                  blocks: [
                    { block_id: 'SyncedHost', block_type: 1, children: ['p1', 'sync1'] },
                    {
                      block_id: 'p1',
                      block_type: 2,
                      text: { elements: [{ text_run: { content: '宿主文档本身的可读正文' } }] },
                    },
                    {
                      block_id: 'sync1',
                      block_type: 50,
                      reference_synced: {
                        source_document_id: 'ExternalDoc',
                        source_block_id: 'ExternalBlock',
                      },
                    },
                  ],
                },
              },
              source: {
                title: 'SyncedHost',
                nativeDocumentId: 'SyncedHost',
                revision: 3,
                coverage: isExcluded
                  ? {
                      complete: false,
                      completeWithinScope: true,
                      exclusions: item.policy.excludedComponents,
                      unread: {},
                    }
                  : { complete: false, unread: { synced_reference: 1 } },
              },
              blocks: [{ id: 'p1', type: 'p', text: '宿主文档本身的可读正文' }],
              components: [
                {
                  id: 'sync1',
                  type: 'synced_reference',
                  'src-token': 'ExternalDoc',
                  'src-block-id': 'ExternalBlock',
                  ...(isExcluded && { excluded: true }),
                  nativeBlock: {
                    block_id: 'sync1',
                    block_type: 50,
                    reference_synced: {
                      source_document_id: 'ExternalDoc',
                      source_block_id: 'ExternalBlock',
                    },
                  },
                },
              ],
            },
          };
        }
        return captureDoc(item);
      },
    },
  });
  t.after(async () => {
    releaseFirst();
    await pipeline.close();
    store.close();
  });

  const s1 = registry.register({
    url: 'https://example.larkoffice.com/docx/SlowDaily1',
    title: 'SlowDaily1',
  }).source;
  const s2 = registry.register({
    url: 'https://example.larkoffice.com/docx/DailyQueued2',
    title: 'DailyQueued2',
  }).source;
  const sSync = registry.register({
    url: 'https://example.larkoffice.com/docx/SyncedHost',
    title: 'SyncedHost',
  }).source;

  // 1. SyncedHost saves partial snapshot on first capture with readableBodyReady, breaking deadlock
  const syncTask = pipeline.update({ id: sSync.id, requestId: 'first-synced-host' });
  await pipeline.tick();
  const [syncOutcome] = pipeline.get(syncTask.id).items;
  assert.equal(syncOutcome.state, 'partial');
  assert.equal(syncOutcome.archiveStatus, 'partial');
  assert.equal(syncOutcome.readableBodyReady, true);
  assert.equal(syncOutcome.embeddedOnlyGaps, true);
  assert.ok(store.getSource(sSync.id).snapshotId);
  // Now user can immediately exclude sync1 because the partial snapshot is saved!
  const refScope = registry.setReferenceScope(
    {
      requestId: 'exclude-sync1',
      version: 0,
      allowed: [],
      excluded: [{ sourceId: sSync.id, componentId: 'sync1', reason: '外部引用不纳入' }],
      reason: '排除外部同步块',
    },
    { actor: 'human' }
  );
  assert.equal(refScope.excluded.length, 1);

  // 2. While daily batch [s1, s2] is blocked executing s1, a manual update on s2 runs immediately!
  const monday = Date.parse('2026-11-23T00:05:00Z');
  const [daily] = pipeline.schedule(monday);
  assert.ok(daily.items.some(item => item.sourceId === s1.id));
  assert.ok(daily.items.some(item => item.sourceId === s2.id));
  const runningDaily = pipeline.tick();
  await firstEntered;
  const manualS2 = pipeline.update({ id: s2.id, requestId: 'manual-s2-fast' });
  // Trigger another tick while s1 is still held; s2 is not the active item, so manualS2 completes!
  await new Promise(resolve => setTimeout(resolve, 20));
  const tickManual = pipeline.tick();
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(pipeline.get(manualS2.id).phase, 'completed');
  releaseFirst();
  await Promise.all([runningDaily, tickManual]);
  assert.equal(pipeline.get(daily.id).phase, 'completed');

  // 3. Historical interrupted task does NOT freeze next day's schedule(), and today's interrupted schedule auto-recovers
  const staleManual = pipeline.update({ id: s1.id, requestId: 'stale-interrupted' });
  pipeline.save({
    ...staleManual,
    phase: 'interrupted',
    items: staleManual.items.map(i => ({ ...i, state: 'interrupted' })),
  });
  const tuesday = monday + 24 * 3600 * 1000;
  const [tuesdayDaily] = pipeline.schedule(tuesday);
  assert.ok(
    tuesdayDaily.items.some(item => item.sourceId === s1.id),
    'Interrupted manual task must not block next day scheduled run'
  );

  const todayDate = beijingClock(Date.now()).date;
  pipeline.save({
    ...tuesdayDaily,
    createdBy: 'schedule',
    scheduledFor: { date: todayDate, time: '08:00', catchUp: false },
    phase: 'running',
    items: tuesdayDaily.items.map(i => ({ ...i, state: 'running' })),
  });
  await pipeline.close();
  pipeline = new CollectionPipeline(store, {
    registry,
    automatic: false,
    executors: { local: async ({ item }) => captureDoc(item) },
  });
  assert.equal(pipeline.get(tuesdayDaily.id).phase, 'queued');
});

test('chat incremental archive does not run fresh full-file SHA-256 on historical attachments inside SQLite write lock', async t => {
  const root = mkdtempSync(join(tmpdir(), 'luli-1c-hash-lock-'));
  const store = new DataStore(root);
  const registry = new SourceRegistry(store);
  registry.setPolicy({
    kind: 'chat',
    version: 1,
    patch: { range: { from: '2026-10-01T00:00:00.000Z', to: '2026-10-10T00:00:00.000Z' } },
  });
  const chat = registry.register({
    url: 'https://applink.feishu.cn/client/chat/open?openChatId=oc_no_lock_hash',
  }).source;

  const oldBytes = Buffer.from('historical-large-chat-attachment');
  const oldAsset = sha(oldBytes) + '.bin';
  const newBytes = Buffer.from('new-window-chat-attachment');
  const newAsset = sha(newBytes) + '.bin';

  let nextCapture;
  const pipeline = new CollectionPipeline(store, {
    registry,
    automatic: false,
    executors: { local: () => nextCapture },
  });
  t.after(async () => {
    await pipeline.close();
    store.close();
  });

  const w1 = { from: '2026-10-01T00:00:00.000Z', to: '2026-10-05T00:00:00.000Z' };
  nextCapture = {
    identity: chat.identity,
    normalized: {
      source: { coverage: { complete: true, paginationComplete: true } },
      blocks: [
        {
          id: 'om_old_file',
          messageId: 'om_old_file',
          type: 'message',
          messageType: 'file',
          createdAt: '2026-10-02T00:00:00.000Z',
          text: '旧附件消息',
        },
      ],
      attachments: [
        {
          id: 'om_old_file-resource-0',
          messageId: 'om_old_file',
          asset: oldAsset,
          size: oldBytes.length,
        },
      ],
    },
    assets: [{ name: oldAsset, base64: oldBytes.toString('base64') }],
    coverageWindow: { ...w1, complete: true, evidence: '分页完成' },
  };
  const firstTask = pipeline.create({
    requestId: 'chat-w1',
    sourceIds: [chat.id],
    windows: { [chat.id]: [w1] },
  });
  await pipeline.tick();
  assert.equal(pipeline.get(firstTask.id).phase, 'completed');

  // Simulate cold cache on restart and monitor fresh verifyAsset calls during overlapping window archive
  pipeline.catalog.library.verifiedAssets.clear();
  const freshCalls = [];
  const origVerify = pipeline.catalog.library.verifyAsset.bind(pipeline.catalog.library);
  pipeline.catalog.library.verifyAsset = (assetName, opts = {}) => {
    if (opts.fresh) freshCalls.push(assetName);
    return origVerify(assetName, opts);
  };

  const fullWindow = { from: '2026-10-01T00:00:00.000Z', to: '2026-10-08T00:00:00.000Z' };
  nextCapture = {
    identity: chat.identity,
    normalized: {
      source: { coverage: { complete: true, paginationComplete: true } },
      blocks: [
        {
          id: 'om_new_file',
          messageId: 'om_new_file',
          type: 'message',
          messageType: 'file',
          createdAt: '2026-10-06T00:00:00.000Z',
          text: '新附件消息',
        },
      ],
      attachments: [
        {
          id: 'om_new_file-resource-0',
          messageId: 'om_new_file',
          asset: newAsset,
          size: newBytes.length,
        },
      ],
    },
    assets: [{ name: newAsset, base64: newBytes.toString('base64') }],
    coverageWindow: { ...fullWindow, complete: true, evidence: '分页完成' },
  };
  const secondTask = pipeline.create({
    requestId: 'chat-w2',
    sourceIds: [chat.id],
    windows: { [chat.id]: [fullWindow] },
  });
  await pipeline.tick();
  assert.equal(pipeline.get(secondTask.id).phase, 'completed');
  // Neither oldAsset nor newAsset ran fresh:true SHA-256 inside readback transaction!
  assert.deepEqual(freshCalls, []);
});
