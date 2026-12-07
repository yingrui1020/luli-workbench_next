import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DataStore } from '../../src/materials/store/data-store.mjs';
import { SourceRegistry, identifySource } from '../../src/materials/store/source-registry.mjs';
import { readChanges } from '../../src/materials/store/catalog-state.mjs';
const setup = () => {
  const data = new DataStore(mkdtempSync(join(tmpdir(), 'luli-source-registry-')));
  return { data, registry: new SourceRegistry(data) };
};

test('a user can confirm only exact references found in the registered host on the chosen live revision', async () => {
  const { data, registry } = setup();
  try {
    const { source } = registry.register({
      url: 'https://example.larkoffice.com/docx/RegisteredHost',
    });
    const saved = data.saveSource(source, {
      source: { revision: 7 },
      blocks: [{ id: 'a', text: '已保存正文' }],
    });
    const pair = { documentId: 'Target', blockId: 'ReferencedPart' };
    const input = {
      requestId: 'confirmed-part',
      reason: '用户选择原文片段',
      version: 0,
      allowed: [pair],
      excluded: [],
      onlineSource: { sourceId: source.id, snapshotId: saved.snapshotId, revision: 8 },
    };
    let checks = 0;
    const checkOnline = async (host, options) => {
      checks++;
      assert.equal(host.identity, source.identity);
      assert.equal(options.includeReferences, true);
      return {
        identity: host.identity,
        nativeKind: 'docx',
        revision: 8,
        checkedAt: new Date().toISOString(),
        references: [
          { componentId: 'new-location', ...pair },
          { componentId: 'unselected', documentId: 'Other', blockId: 'Another' },
        ],
      };
    };
    await assert.rejects(
      () => registry.confirmReferenceScope(input, { actor: 'agent', checkOnline }),
      /用户明确决定/
    );
    assert.equal(checks, 0);
    await assert.rejects(
      () =>
        registry.confirmReferenceScope(
          { ...input, onlineSource: undefined },
          { actor: 'human', checkOnline }
        ),
      /明确引用/
    );
    await assert.rejects(
      () =>
        registry.confirmReferenceScope(
          { ...input, onlineSource: { ...input.onlineSource, revision: 9 } },
          { actor: 'human', checkOnline }
        ),
      /已变化/
    );
    await assert.rejects(
      () =>
        registry.confirmReferenceScope(
          { ...input, allowed: [{ ...pair, blockId: 'Unrelated' }] },
          { actor: 'human', checkOnline }
        ),
      /明确引用/
    );
    assert.equal(registry.referenceScope().version, 0);
    const accepted = await registry.confirmReferenceScope(input, { actor: 'human', checkOnline });
    assert.deepEqual(accepted.allowed, [pair]);
    assert.equal(accepted.verifiedOrigin.revision, 8);
    assert.deepEqual(
      await registry.confirmReferenceScope(input, {
        actor: 'human',
        checkOnline: () => assert.fail('同一决定不重新访问飞书'),
      }),
      accepted
    );
  } finally {
    data.close();
  }
});

test('a bare chat ID and its platform links share one identity and preserve existing settings and history', () => {
  const { data, registry } = setup(),
    chatId = 'oc_2f92bae60d27d63ebc355cf052ea26bc';
  try {
    const parsed = identifySource('  ' + chatId + '\n');
    assert.equal(parsed.kind, 'chat');
    assert.equal(parsed.chatId, chatId);
    const links = ['feishu.cn', 'larkoffice.com', 'larksuite.com'].map(
      host => 'https://applink.' + host + '/client/chat/open?openChatId=' + chatId
    );
    for (const url of links) assert.equal(identifySource(url).identity, parsed.identity);
    const preview = registry.preview([chatId, ...links]);
    assert.equal(preview[0].repeated, false);
    assert.ok(preview.slice(1).every(row => row.repeated));
    assert.equal(data.sources().length, 0);
    const first = registry.register({
      url: links[1],
      title: '已有群',
      overrides: { range: { from: '2026-11-01T00:00:00Z', to: '2026-11-02T00:00:00Z' } },
    }).source;
    const saved = data.saveSource(first, {
      source: { id: first.id },
      blocks: [{ id: 'message', text: '已保存消息' }],
    });
    const existing = registry.register({ url: chatId });
    assert.equal(existing.created, false);
    assert.equal(existing.source.id, first.id);
    assert.equal(existing.source.snapshotId, saved.snapshotId);
    assert.equal(existing.source.title, '已有群');
    assert.equal(existing.settings.overrides.range.from, '2026-11-01T00:00:00Z');
    assert.equal(data.sources().length, 1);
    assert.equal(registry.preview([chatId])[0].duplicateId, first.id);
    for (const invalid of [
      'oc_',
      'oc_ab',
      'oc_group?extra=value',
      'oc_group/extra',
      'oc_group another',
      'oc_' + 'a'.repeat(129),
    ])
      assert.throws(() => identifySource(invalid), /群 ID/);
    for (const invalid of [
      'https://evil.example/client/chat/open?openChatId=' + chatId,
      'http://applink.feishu.cn/client/chat/open?openChatId=' + chatId,
    ])
      assert.throws(() => identifySource(invalid), /链接/);
  } finally {
    data.close();
  }
});

test('mixed-source preview identifies documents, meetings and groups without registering invalid or duplicate resources', () => {
  const { data, registry } = setup();
  try {
    const urls = [
      'https://example.larkoffice.com/wiki/Document',
      'https://applink.feishu.cn/client/chat/open?openChatId=oc_testgroup',
      'https://applink.larkoffice.com/client/vctab/open?source=chat&action=detail&meetingId=7706381902479904390',
    ];
    const rows = registry.preview([...urls, urls[0], 'https://unrelated.example/docx/Bad']);
    assert.deepEqual(
      rows.slice(0, 3).map(row => row.kind),
      ['document', 'chat', 'meeting']
    );
    assert.equal(rows[3].repeated, true);
    assert.ok(rows[4].error);
    assert.equal(data.sources().length, 0);
    const first = registry.register({ url: urls[0], title: '文档' });
    assert.equal(registry.preview(urls)[0].duplicateId, first.source.id);
    assert.equal(registry.register({ url: urls[0] }).created, false);
    assert.equal(data.sources().length, 1);
    assert.throws(
      () => identifySource('https://applink.feishu.cn/client/chat/open?chatId=oc_testgroup'),
      /链接/
    );
  } finally {
    data.close();
  }
});

test('type defaults, explicit overrides and frozen effective configurations stay separate', () => {
  const { data, registry } = setup();
  try {
    const { source } = registry.register({ url: 'https://example.larkoffice.com/docx/One' });
    const original = registry.effective(source.id);
    registry.setSource({ id: source.id, version: 1, overrides: { review: 'confirm' } });
    registry.setPolicy({
      kind: 'document',
      version: 1,
      patch: { updateMode: 'scheduled', intervalMinutes: 60 },
    });
    assert.equal(registry.effective(source.id).review, 'confirm');
    assert.equal(registry.effective(source.id).intervalMinutes, 60);
    assert.equal(original.updateMode, 'manual');
    assert.throws(
      () => registry.setPolicy({ kind: 'document', version: 1, patch: { executor: 'local' } }),
      /已变化/
    );
    assert.throws(
      () => registry.setSource({ id: source.id, version: 1, purpose: '过期编辑' }),
      /已变化/
    );
    assert.throws(
      () =>
        registry.setSource({
          id: source.id,
          version: 2,
          url: 'https://example.larkoffice.com/docx/Other',
        }),
      /其他资源/
    );
    assert.throws(
      () =>
        registry.setPolicy({
          kind: 'document',
          version: 2,
          patch: { range: { from: '2026-10-29' } },
        }),
      /其他类型/
    );
    assert.throws(
      () => registry.setPolicy({ kind: 'manual', version: 1, patch: { updateMode: 'scheduled' } }),
      /人工材料/
    );
    assert.equal(data.versions(source.id).length, 0);
  } finally {
    data.close();
  }
});

test('pending attribution, historical references and material decisions do not mutate source content', () => {
  const { data, registry } = setup();
  try {
    const { source } = registry.register({
      url: 'https://example.larkoffice.com/minutes/Meeting',
      role: 'pending',
    });
    const saved = data.saveSource(source, {
      source: { id: source.id },
      blocks: [{ id: 'one', text: '会议原文' }],
    });
    assert.equal(registry.state(saved.id, saved.snapshotId).effective, 'pending');
    assert.throws(
      () =>
        registry.decide({
          id: saved.id,
          snapshotId: saved.snapshotId,
          version: 0,
          mode: 'active',
          reason: '未经人工核对',
        }),
      /用户核对/
    );
    assert.throws(
      () => registry.setSource({ id: saved.id, version: 1, role: 'current' }),
      /用户核对/
    );
    const result = registry.decide({
      id: saved.id,
      snapshotId: saved.snapshotId,
      version: 0,
      mode: 'retained',
      reason: '归属待核对',
    });
    assert.equal(result.effective, 'retained');
    assert.equal(data.readSnapshot(saved.snapshotId).blocks[0].text, '会议原文');
    assert.equal(data.versions(saved.id).length, 1);
    assert.throws(
      () =>
        registry.decide({
          id: saved.id,
          snapshotId: saved.snapshotId,
          version: 0,
          mode: 'active',
          reason: '过期',
        }),
      /已变化/
    );
    const changes = readChanges(data.db, { limit: 2 });
    assert.equal(changes.hasMore, true);
    assert.ok(
      readChanges(data.db, { after: changes.nextAfter }).items.some(
        item => item.kind === 'material.decision'
      )
    );
  } finally {
    data.close();
  }
});

test('source configuration and change cursor roll back together on storage failure', () => {
  const { data, registry } = setup();
  try {
    data.db.exec(
      "CREATE TRIGGER deny_settings BEFORE INSERT ON source_settings BEGIN SELECT RAISE(ABORT,'test failure'); END;"
    );
    assert.throws(
      () => registry.register({ url: 'https://example.larkoffice.com/docx/Atomic' }),
      /test failure/
    );
    assert.equal(data.sources().length, 0);
    assert.equal(readChanges(data.db).currentSequence, 0);
  } finally {
    data.close();
  }
});

test('a curated scope rejects unsolicited archives even after reopening without registry helpers', () => {
  const { data, registry } = setup();
  const root = data.root;
  const included = registry.register({
    url: 'https://example.larkoffice.com/docx/Included',
  }).source;
  const excluded = registry.register({
    url: 'https://example.larkoffice.com/docx/Excluded',
  }).source;
  try {
    registry.activateScope({
      id: 'promotion-scope',
      sourceIds: [included.id],
      window: { from: '2026-10-28T16:00:00Z', to: '2026-11-11T16:00:00Z' },
      exclusions: ['SKM'],
    });
    assert.equal(registry.list().total, 1);
    assert.throws(
      () =>
        data.saveSource(excluded, {
          source: { id: excluded.id },
          blocks: [{ id: 'one', text: '范围外' }],
        }),
      /不在当前确认范围/
    );
    assert.equal(data.versions(excluded.id).length, 0);
    assert.equal(registry.state(excluded.id, null).effective, 'retained');
  } finally {
    data.close();
  }
  const reopened = new DataStore(root);
  try {
    assert.throws(
      () => reopened.saveSource(excluded, { source: { id: excluded.id }, blocks: [] }),
      /不在当前确认范围/
    );
  } finally {
    reopened.close();
  }
});

test('manual source metadata accepts an optional provenance URL without changing identity or original snapshots', () => {
  const { data, registry } = setup();
  try {
    const original = data.saveSource(
      {
        id: 'manual-source',
        kind: 'manual',
        identity: 'local:manual-source',
        title: '人工材料',
        url: '',
      },
      { source: { id: 'manual-source' }, blocks: [{ id: 'one', text: '保留手工原文' }], media: [] }
    );
    registry.setSource(
      { id: original.id, version: 0, url: '', purpose: '更新出处说明' },
      { actor: 'human' }
    );
    const remote = registry.register({
      url: 'https://example.larkoffice.com/docx/Existing',
    }).source;
    registry.setSource(
      { id: original.id, version: 1, url: remote.url, title: '人工材料新标题' },
      { actor: 'human' }
    );
    const saved = data.getSource(original.id);
    assert.equal(saved.identity, original.identity);
    assert.equal(saved.snapshotId, original.snapshotId);
    assert.equal(saved.url, remote.url);
    assert.equal(data.sources().length, 2);
    assert.equal(data.readSnapshot(saved.snapshotId).blocks[0].text, '保留手工原文');
    for (const url of ['javascript:alert(1)', 'https://user:pass@example.com/source', 'invalid'])
      assert.throws(
        () => registry.setSource({ id: original.id, version: 2, url }, { actor: 'human' }),
        /出处链接/
      );
    assert.equal(registry.settings(original.id).version, 2);
    registry.setSource({ id: original.id, version: 2, url: '' }, { actor: 'human' });
    assert.equal(data.getSource(original.id).url, '');
  } finally {
    data.close();
  }
});
