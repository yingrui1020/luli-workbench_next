import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DataStore } from '../../src/materials/store/data-store.mjs';
import { SourceRegistry } from '../../src/materials/store/source-registry.mjs';
import { PeopleStore } from '../../src/people/people-store.mjs';
import { MaterialLibrary } from '../../src/materials/store/material-library.mjs';
import { MaterialCatalog, uncoveredRanges } from '../../src/materials/catalog/material-catalog.mjs';
const setup = () => {
  const data = new DataStore(mkdtempSync(join(tmpdir(), 'luli-material-catalog-'))),
    registry = new SourceRegistry(data),
    people = new PeopleStore(data),
    library = new MaterialLibrary(data);
  return {
    data,
    registry,
    people,
    catalog: new MaterialCatalog(data, { registry, people, library }),
  };
};

test('saved library pages hydrate visible records only and keep searchable text consistent with current use', () => {
  const { data, registry, catalog } = setup();
  try {
    const saved = [];
    for (let index = 1; index <= 3; index++) {
      const title = '纪要 ' + index;
      const { source } = registry.register({
        url: 'https://example.larkoffice.com/docx/Page' + index,
        title,
      });
      saved.push(
        data.saveSource(
          { ...source, capturedAt: '2026-11-0' + index + 'T01:00:00Z' },
          {
            source: { id: source.id },
            blocks: [
              { id: 'title', text: title },
              { id: 'text', text: '**条目** ' + index + ' [阅读](https://example.org/page)' },
            ],
          }
        )
      );
    }
    let hydrated = 0;
    const original = catalog.savedRecord.bind(catalog);
    catalog.savedRecord = (...args) => {
      hydrated++;
      return original(...args);
    };
    const filters = {
      records: 'workspace',
      kind: 'document',
      tag: 'active',
      usage: 'all',
      limit: 1,
    };
    const first = catalog.list(filters);
    assert.equal(first.total, 3);
    assert.equal(first.items[0].snapshotId, saved[2].snapshotId);
    assert.equal(first.items[0].summaryPreview.text, '条目 3 阅读');
    assert.equal(hydrated, 1);
    first.items[0].summaryPreview.text = '局部修改';
    assert.equal(catalog.list(filters).items[0].summaryPreview.text, '条目 3 阅读');
    assert.equal(catalog.list({ ...filters, offset: 1 }).items[0].snapshotId, saved[1].snapshotId);
    assert.equal(catalog.list({ ...filters, q: '条目 3' }).total, 1);
    registry.decide({
      id: saved[2].id,
      snapshotId: saved[2].snapshotId,
      version: 0,
      mode: 'pending',
      reason: '核对使用范围',
    });
    assert.equal(catalog.list({ ...filters, q: '条目 3' }).total, 0);
    assert.equal(catalog.list({ ...filters, tag: 'pending', q: '条目 3' }).total, 1);
  } finally {
    data.close();
  }
});

test('document search gives priority to titles, returns one matching version, and includes saved comments and attachment names', () => {
  const { data, registry, catalog } = setup();
  try {
    const title = '活动交接清单';
    const { source } = registry.register({
      url: 'https://example.larkoffice.com/docx/Handoff',
      title,
    });
    const old = data.saveSource(
      { ...source, capturedAt: '2026-11-01T00:00:00Z' },
      { source: { id: source.id, title }, blocks: [{ id: 'body', text: '旧版专用术语' }] }
    );
    const current = data.saveSource(
      { ...old, capturedAt: '2026-11-02T00:00:00Z' },
      {
        source: { id: source.id, title },
        blocks: [{ id: 'body', text: '现行核对步骤' }],
        comments: [
          {
            id: 'comment',
            reply_list: {
              replies: [{ content: { elements: [{ text_run: { text: '评论中的审核人补充' } }] } }],
            },
          },
        ],
        attachments: [{ id: 'file', name: '执行排期表.xlsx' }],
      }
    );
    const { source: reference } = registry.register({
      url: 'https://example.larkoffice.com/docx/Reference',
      title: '团队周报',
    });
    const mentioned = data.saveSource(
      { ...reference, capturedAt: '2026-11-03T00:00:00Z' },
      { source: { id: reference.id }, blocks: [{ id: 'body', text: '请查看' + title }] }
    );
    const filters = { records: 'workspace', kind: 'document', usage: 'all' };
    const search = (q, overrides) => catalog.list({ ...filters, q, ...overrides });
    const first = search(title, { limit: 1 });
    assert.equal(first.total, 2);
    assert.equal(first.items[0].snapshotId, current.snapshotId);
    assert.equal(
      search(title, { offset: first.nextOffset, limit: 1 }).items[0].snapshotId,
      mentioned.snapshotId
    );
    assert.equal(search('旧版专用术语').total, 0);
    assert.equal(search('旧版专用术语', { tag: 'v1' }).items[0].snapshotId, old.snapshotId);
    const scope = [{ sourceId: source.id, snapshotId: old.snapshotId, blockIds: ['body'] }];
    const linked = search('旧版专用术语', { tag: 'ontology:example', recordScope: scope }).items[0];
    assert.equal(linked.snapshotId, old.snapshotId);
    assert.equal(linked.newerVersionLabel, 'V2');
    assert.equal(search('现行核对步骤', { tag: 'ontology:example', recordScope: scope }).total, 0);
    assert.equal(
      search('旧版专用术语', { tag: 'cited', recordScope: scope }).items[0].snapshotId,
      old.snapshotId
    );
    assert.equal(search('现行核对步骤', { tag: 'cited', recordScope: scope }).total, 0);
    assert.equal(
      search(title, { tag: 'v1' }).items.find(item => item.id === source.id).snapshotId,
      old.snapshotId
    );
    const historical = search(title, { records: 'workspace-history' });
    assert.equal(historical.total, 2);
    assert.deepEqual(
      historical.items[0].matchedVersions.map(v => v.snapshotId),
      [current.snapshotId, old.snapshotId]
    );
    for (const query of ['现行核对步骤', '审核人补充', '执行排期表.xlsx']) {
      assert.deepEqual(
        search(query).items.map(item => item.snapshotId),
        [current.snapshotId]
      );
    }
  } finally {
    data.close();
  }
});

test('new document keywords reuse the readable text and historical ordering until permissions change', () => {
  const { data, registry, catalog } = setup();
  let second;
  try {
    const { source } = registry.register({
      url: 'https://example.larkoffice.com/docx/IndexScopes',
      overrides: { parts: ['body', 'comments'] },
    });
    const save = revision =>
      data.saveSource(
        { ...source, capturedAt: '2026-11-0' + revision + 'T00:00:00Z' },
        {
          source: { id: source.id, revision },
          blocks: [{ id: 'body', text: '正文版本 ' + revision }],
          comments: [{ id: 'review', text: '指定评论原句' }],
        }
      );
    save(1);
    const latest = save(2);
    const search = q => catalog.list({ records: 'workspace', kind: 'document', q });
    assert.equal(search('指定评论').items[0].snapshotId, latest.snapshotId);
    data.cache.clear();
    const reads = [];
    const read = data.readSnapshot.bind(data);
    data.readSnapshot = (id, options) => {
      reads.push(id);
      return read(id, options);
    };
    assert.equal(search('另一个未命中的搜索').total, 0);
    assert.deepEqual(reads, []);
    registry.setSource({ id: source.id, version: 1, overrides: { parts: ['body'] } });
    assert.equal(search('指定评论').total, 0);
    const allowComments = db =>
      db
        .prepare(
          "UPDATE source_settings SET payload=json_set(payload, '$.overrides.parts', json(?)) WHERE source_id=?"
        )
        .run(JSON.stringify(['body', 'comments']), source.id);
    data.db.exec('BEGIN');
    allowComments(data.db);
    assert.equal(search('指定评论').total, 1);
    data.db.exec('ROLLBACK');
    assert.equal(search('指定评论').total, 0);
    second = new DatabaseSync(join(data.root, 'runtime', 'data.sqlite'));
    allowComments(second);
    assert.equal(
      search('指定评论').items[0].matches.some(hit => hit.blockId === 'review'),
      true
    );
  } finally {
    second?.close();
    data.close();
  }
});

test('online metadata is bound to a matching revision and never rewrites the original or invents its author', () => {
  const { data, registry, catalog } = setup();
  try {
    const { source } = registry.register({
      url: 'https://example.larkoffice.com/docx/Metadata',
      title: '文档',
    });
    const saved = data.saveSource(source, {
      source: { id: source.id, revision: 7 },
      blocks: [{ id: 'one', text: '未修改的原文' }],
    });
    const input = {
      identity: source.identity,
      checkedAt: new Date().toISOString(),
      modifiedAt: '2026-11-01T00:00:00Z',
      revision: 7,
      ownerId: 'owner-is-not-author',
    };
    registry.recordMetadata(source.id, input);
    let row = catalog.list().items[0];
    assert.equal(row.revisedAt, input.modifiedAt);
    assert.equal(row.syncState, 'current');
    assert.equal(row.author, null);
    registry.recordMetadata(source.id, {
      ...input,
      revision: 8,
      modifiedAt: '2026-11-02T00:00:00Z',
    });
    row = catalog.list().items[0];
    assert.equal(row.revisedAt, null);
    assert.equal(row.syncState, 'outdated');
    assert.equal(row.remoteRevisedAt, '2026-11-02T00:00:00Z');
    assert.equal(data.versions(source.id).length, 1);
    assert.equal(data.readSnapshot(saved.snapshotId).source.revisedAt, undefined);
  } finally {
    data.close();
  }
});

test('the library uses the latest allowed document while retaining pending versions and original author semantics', () => {
  const { data, registry, catalog } = setup();
  try {
    const { source } = registry.register({
      url: 'https://example.larkoffice.com/docx/One',
      title: '文档',
    });
    const one = data.saveSource(
      { ...source, capturedAt: '2026-11-01T00:00:00Z' },
      {
        source: { id: source.id, owner: '所有者不是作者' },
        blocks: [{ id: 'one', text: '已使用的原文' }],
      }
    );
    const two = data.saveSource(
      { ...one, capturedAt: '2026-11-02T00:00:00Z' },
      { source: { id: source.id }, blocks: [{ id: 'one', text: '待确认的新内容' }] }
    );
    registry.decide({
      id: source.id,
      snapshotId: two.snapshotId,
      version: 0,
      mode: 'pending',
      reason: '相关性待核对',
    });
    const listed = catalog.list();
    assert.equal(listed.total, 1);
    assert.equal(listed.items[0].snapshotId, one.snapshotId);
    assert.equal(listed.items[0].newerPendingVersion, true);
    assert.equal(listed.items[0].author, null);
    assert.equal(catalog.list({ q: '待确认的新内容' }).total, 0);
    assert.equal(catalog.list({ usage: 'pending' }).items[0].snapshotId, two.snapshotId);
    assert.equal(
      catalog.detail({ id: source.id, snapshotId: one.snapshotId }).items[0].snapshotId,
      one.snapshotId
    );
    assert.equal(catalog.detail({ id: source.id }).items[0].text, '已使用的原文');
    assert.throws(() => catalog.detail({ id: source.id, snapshotId: 'f'.repeat(64) }), /不属于/);
  } finally {
    data.close();
  }
});

test('chat windows form a stable union with native revisions, per-message citations and member snapshot provenance', () => {
  const { data, registry, catalog } = setup();
  try {
    const range = { from: '2026-10-29T00:00:00Z', to: '2026-11-02T00:00:00Z' };
    registry.setPolicy({ kind: 'chat', version: 1, patch: { range } });
    const { source } = registry.register({
      url: 'https://applink.feishu.cn/client/chat/open?openChatId=oc_group',
      title: '群',
    });
    const message = (id, date, text, updatedAt) => ({
      id,
      messageId: id,
      type: 'message',
      createdAt: date,
      updatedAt,
      text,
      sender: { id: 'ou_sender' },
    });
    const first = data.saveSource(
      { ...source, capturedAt: '2026-11-02T01:00:00Z' },
      {
        source: { id: source.id },
        blocks: [
          message('m1', '2026-10-30T00:00:00Z', '旧窗口消息'),
          message('m2', '2026-11-01T00:00:00Z', '旧内容', '2026-11-01T01:00:00Z'),
        ],
      }
    );
    const second = data.saveSource(
      { ...first, capturedAt: '2026-11-03T01:00:00Z' },
      {
        source: { id: source.id },
        blocks: [
          message('m2', '2026-11-01T00:00:00Z', '更新内容', '2026-11-01T02:00:00Z'),
          message('m3', '2026-11-01T03:00:00Z', '新窗口消息'),
        ],
        memberSnapshot: { capturedAt: '2026-11-03T01:00:00Z', user_total: 5 },
      }
    );
    data.saveSource(
      { ...second, capturedAt: '2026-11-04T01:00:00Z' },
      {
        source: { id: source.id },
        blocks: [message('m2', '2026-11-01T00:00:00Z', '迟到旧版本', '2026-11-01T01:00:00Z')],
      }
    );
    registry.recordCoverage({
      sourceId: source.id,
      taskId: 'first',
      snapshotId: first.snapshotId,
      from: range.from,
      to: '2026-11-01T00:00:00Z',
      complete: true,
      evidence: '分页结束',
    });
    registry.recordCoverage({
      sourceId: source.id,
      taskId: 'second',
      snapshotId: second.snapshotId,
      from: '2026-11-01T00:00:00Z',
      to: range.to,
      complete: true,
      evidence: '分页结束',
    });
    const detail = catalog.detail({ id: source.id });
    assert.equal(detail.total, 3);
    assert.equal(detail.items.find(item => item.id === 'm2').text, '更新内容');
    assert.equal(detail.items.find(item => item.id === 'm1').snapshotId, first.snapshotId);
    assert.equal(detail.items.find(item => item.id === 'm2').snapshotId, second.snapshotId);
    assert.equal(detail.source.snapshotId, null);
    assert.equal(detail.gaps.length, 0);
    assert.equal(catalog.list({ kind: 'chat' }).items[0].memberCount, 5);
    assert.equal(catalog.list({ q: '旧窗口消息' }).total, 1);
    assert.equal(catalog.list({ q: '迟到旧版本' }).total, 0);
    assert.equal(data.readSnapshot(first.snapshotId).blocks[1].text, '旧内容');
  } finally {
    data.close();
  }
});

test('meeting labels are not counted as known people and media absence remains explicit', () => {
  const { data, registry, people, catalog } = setup();
  try {
    const { source } = registry.register({
      url: 'https://example.larkoffice.com/minutes/One',
      title: '会议',
    });
    const saved = data.saveSource(source, {
      source: {
        id: source.id,
        coverage: { parts: { transcript: 'acquired', recording: 'not_requested' } },
      },
      blocks: [
        { id: 'a', type: 'transcript', speakerId: '1', text: '发言一' },
        { id: 'b', type: 'transcript', speakerId: '2', text: '发言二' },
      ],
    });
    let item = catalog.list({ kind: 'meeting' }).items[0];
    assert.equal(item.speakerLabelCount, 2);
    assert.equal(item.speakerCount, null);
    assert.equal(item.recording, 'not_requested');
    const person = people.command({ action: 'create', operationId: 'person', name: '已核对人员' });
    for (const label of ['1', '2'])
      people.command(
        {
          action: 'bindSpeaker',
          operationId: 'bind-' + label,
          personId: person.id,
          sourceId: source.id,
          snapshotId: saved.snapshotId,
          label,
          reason: '回听确认是同一人',
        },
        { actor: 'human' }
      );
    item = catalog.list({ kind: 'meeting' }).items[0];
    assert.equal(item.speakerCount, 1);
    assert.equal(item.participantCount, null);
    assert.equal(item.processing[2].state, 'complete');
    const withAudio = data.saveSource(saved, {
      source: {
        id: source.id,
        coverage: { parts: { transcript: 'acquired', recording: 'acquired' } },
      },
      blocks: data.readSnapshot(saved.snapshotId).blocks,
      media: [{ type: 'recording', mime: 'audio/mp4' }],
    });
    assert.notEqual(withAudio.snapshotId, saved.snapshotId);
    item = catalog.list({ kind: 'meeting' }).items[0];
    assert.equal(item.speakerCount, 1);
    assert.equal(people.review().total, 0);
    assert.equal(item.recording, 'unavailable', 'metadata without archived media is not acquired');
  } finally {
    data.close();
  }
});

test('coverage never proves future time or hides a missing middle window', () => {
  const range = { from: '2026-10-29T00:00:00Z', to: '2026-11-02T00:00:00Z' };
  const records = [
    { from: range.from, to: '2026-10-30T00:00:00Z', complete: true, at: '2026-11-03T00:00:00Z' },
    { from: '2026-10-31T00:00:00Z', to: range.to, complete: true, at: '2026-11-03T00:00:00Z' },
    { from: range.from, to: range.to, complete: true, at: '2026-10-29T12:00:00Z' },
  ];
  assert.deepEqual(uncoveredRanges(range, records, Date.parse('2026-11-03T00:00:00Z')), [
    { from: '2026-10-30T00:00:00.000Z', to: '2026-10-31T00:00:00.000Z' },
  ]);
});

test('record rosters distinguish confirmed speakers, explicit silence, platform accounts and missing names', async () => {
  const { recordRoster } = await import('../../src/shared/material-record.mjs'),
    { recordPeople } = await import('../../public/materials/catalog-records.mjs');
  const context = { tenant: 'tenant', scope: 'scope' },
    person = { id: 'shared', name: '已核对', accounts: [{ ...context, openId: 'ou_speaker' }] };
  const lookup = {
    lookup: account => (account.openId === 'ou_speaker' ? person : null),
    resolve: () => person,
  };
  const parts = [
    { id: 'ou_speaker', user_type: 1, first_join_time: 1 },
    { id: 'ou_quiet', name: '静听', user_type: 1, first_join_time: 1, spoke: false },
    { id: 'ou_unknown', user_type: 1, first_join_time: 1 },
    { id: 'room', user_type: 2, first_join_time: 1 },
  ];
  const source = { id: 'meeting', kind: 'meeting' },
    snapshot = {
      source: { identityContext: context, meetingRooms: 1, participantAccounts: 3 },
      original: { participants: { participants: parts } },
    };
  const roster = recordRoster(
    source,
    snapshot,
    lookup,
    [{ id: 't', type: 'transcript', speakerId: 'A' }],
    [{ label: 'A', personId: 'shared' }]
  );
  assert.deepEqual(
    roster.spoken.map(p => p.id),
    ['shared']
  );
  assert.deepEqual(
    roster.silent.map(p => p.name),
    ['静听']
  );
  assert.equal(roster.unknown.length, 1);
  assert.equal(roster.total, null);
  assert.match(recordPeople({ ...source, roster }, true), /实际人数未知/);
  const docs = recordRoster({ kind: 'document' }, { source: { owner: '仅为所有者' } }, lookup, []);
  assert.equal(docs.members.length, 0);
  assert.match(recordPeople({ kind: 'document', roster: docs }), /fact-hint/);
  const countOnly = recordRoster(
    source,
    { source: { participantCount: 6, participantCountBasis: 'people' } },
    lookup,
    []
  );
  assert.match(recordPeople({ ...source, roster: countOnly }, true), /6 人[\s\S]*fact-hint-mark/);
});
