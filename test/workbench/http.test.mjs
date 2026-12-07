import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { sha } from '../../src/workbench/knowledge/store.mjs';
import { KnowledgeStore as Store } from '../../src/workbench/knowledge/knowledge-store.mjs';
import { SourceRegistry } from '../../src/materials/store/source-registry.mjs';
test('工作台重启时跳过已失去权限的旧引用，继续预取获准的历史原句', async t => {
  const root = mkdtempSync(join(tmpdir(), 'luli-startup-citations-'));
  const store = new Store(root);
  store.mutate({
    action: 'upsert',
    operationId: 'seed-ontology',
    expectedGeneration: store.publication().generation,
    record: { id: 'ops', kind: 'ontology', name: '测试本体', body: '' },
  });
  const save = (id, text) =>
    store.saveSource(
      {
        id,
        kind: 'document',
        ontologyId: 'ops',
        title: id,
        url: 'https://example.larkoffice.com/docx/' + id,
      },
      {
        source: { id, title: id },
        blocks: [{ id: 'body', type: 'paragraph', text }],
      }
    );
  const denied = save('denied', '已收回的原句');
  const permitted = save('permitted', '获准的旧原句');
  const registry = new SourceRegistry(store.data);
  for (const item of [denied, permitted])
    registry.setSource({ id: item.id, version: 0, role: 'current' }, { actor: 'human' });
  store.mutate({
    action: 'upsert',
    operationId: 'seed-citations',
    expectedGeneration: store.publication().generation,
    record: {
      id: 'example',
      kind: 'concept',
      ontologyId: 'ops',
      name: '实例',
      category: '词条',
      body: '保留历史依据。',
      evidence: [denied, permitted].map(s => ({
        sourceId: s.id,
        snapshotId: s.snapshotId,
        blockId: 'body',
        quote: s.id === denied.id ? '已收回的原句' : '获准的旧原句',
      })),
    },
  });
  save('permitted', '获准的新版原句');
  registry.activateScope({ id: 'readable-origin', sourceIds: [permitted.id] });
  store.close();

  const listener = createServer();
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
  const { port } = listener.address();
  await new Promise(resolve => listener.close(resolve));
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: new URL('../..', import.meta.url),
    env: {
      ...process.env,
      LULI_AUTOMATION_DISABLED: '1',
      LULI_DATA_ROOT: root,
      LULI_CONFIG_FILE: join(root, 'missing-config.json'),
      PORT: String(port),
    },
    stdio: 'ignore',
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null)
      await new Promise(resolve => {
        child.once('exit', resolve);
        child.kill();
      });
  });
  let ready = false;
  for (let i = 0; i < 100 && child.exitCode === null; i++) {
    try {
      ready = (await fetch('http://127.0.0.1:' + port + '/api/health')).ok;
    } catch {}
    if (ready) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(ready, true);
  const cache = join(root, 'material-cache', 'raw');
  assert.equal(existsSync(join(cache, permitted.snapshotId + '.json')), true);
  assert.equal(existsSync(join(cache, denied.snapshotId + '.json')), false);
});

test('source import persists original records and media is bound to its source snapshot', async () => {
  const root = mkdtempSync(join(tmpdir(), 'luli-http-')),
    store = new Store(root);
  store.mutate({
    action: 'upsert',
    operationId: 'test-ontology',
    expectedGeneration: store.publication().generation,
    record: { id: 'ops', kind: 'ontology', name: '测试本体', body: '' },
  });
  const image = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jJ1kAAAAASUVORK5CYII=',
      'base64'
    ),
    asset = sha(image) + '.png';
  writeFileSync(join(store.rawRoot, 'assets', asset), image);
  const source = store.saveSource(
    {
      id: 'doc',
      ontologyId: 'ops',
      title: '测试文档',
      url: 'https://example.larkoffice.com/docx/test',
    },
    {
      source: { id: 'doc', title: '测试文档' },
      blocks: [],
      media: [{ id: 'img', asset, mime: 'image/png' }],
      comments: [],
    }
  );
  const registry = new SourceRegistry(store.data);
  registry.setSource({ id: source.id, version: 0, role: 'current' }, { actor: 'human' });
  registry.setPolicy({
    kind: 'chat',
    version: 1,
    patch: { range: { from: '2026-10-29T00:00:00+08:00', to: '2026-11-12T00:00:00+08:00' } },
  });
  const chat = registry.register({
    url: 'https://applink.feishu.cn/client/chat/open?openChatId=oc_httpwindows',
  }).source;
  const messages = items =>
    items.map(([id, time, text]) => ({
      id,
      messageId: id,
      type: 'message',
      createdAt: time,
      text,
    }));
  const deniedBytes = Buffer.from('不可取得的旧文件');
  const deniedFile = sha(deniedBytes) + '.bin';
  writeFileSync(join(store.rawRoot, 'assets', deniedFile), deniedBytes);
  const firstChat = store.data.saveSource(
    { ...chat, capturedAt: '2026-11-01T00:00:00Z' },
    {
      source: chat,
      blocks: messages([
        ['old', '2026-10-20T00:00:00Z', '范围外旧消息'],
        ['m1', '2026-10-30T00:00:00Z', '第一个窗口消息'],
      ]),
      media: [
        { id: 'img-current', messageId: 'm1', asset, mime: 'image/png' },
        { id: 'img-old', messageId: 'old', asset, mime: 'image/png' },
      ],
      attachments: [
        {
          id: 'old-file',
          messageId: 'old',
          asset: deniedFile,
          name: '不应显示的文件名.txt',
          mime: 'application/octet-stream',
        },
      ],
    }
  );
  const secondChat = store.data.saveSource(
    { ...chat, capturedAt: '2026-11-02T00:00:00Z' },
    {
      source: chat,
      blocks: messages([['m2', '2026-11-01T00:00:00Z', '第二个窗口消息']]),
      media: [],
    }
  );
  store.data.saveSource(
    { ...chat, capturedAt: '2026-11-12T00:00:00Z' },
    { source: chat, blocks: [], media: [] }
  );
  store.linkSource('ops', chat.id);
  store.close();
  const listener = createServer();
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: new URL('../..', import.meta.url),
    env: {
      ...process.env,
      LULI_AUTOMATION_DISABLED: '1',
      LULI_DATA_ROOT: root,
      PORT: String(port),
    },
    stdio: 'ignore',
  });
  const base = `http://127.0.0.1:${port}`;
  try {
    let ready = false;
    for (let i = 0; i < 50; i++) {
      try {
        if ((await fetch(base + '/api/health')).ok) {
          ready = true;
          break;
        }
      } catch {}
      await new Promise(r => setTimeout(r, 50));
    }
    assert.ok(ready, 'server started');
    const boot = await (await fetch(base + '/api/bootstrap')).json();
    assert.deepEqual(
      boot.knowledgeTypes.map(type => type.key),
      ['fact', 'relation']
    );
    const chatPage = await (
      await fetch(base + `/api/read/source?ontology=ops&id=${chat.id}`)
    ).json();
    assert.equal(chatPage.aggregate, true);
    assert.equal(chatPage.snapshotId, null);
    assert.deepEqual(chatPage.items.map(item => item.blockId).sort(), ['m1', 'm2']);
    assert.deepEqual(
      new Set(chatPage.items.map(item => item.snapshotId)),
      new Set([firstChat.snapshotId, secondChat.snapshotId])
    );
    const chatImages = await (
      await fetch(base + `/api/read/source?ontology=ops&id=${chat.id}&section=images`)
    ).json();
    assert.deepEqual(
      chatImages.items.map(item => item.id),
      ['img-current']
    );
    assert.equal(chatImages.items[0].snapshotId, firstChat.snapshotId);
    for (const path of ['/api/read/source', '/api/source']) {
      const historical = await (
        await fetch(
          base +
            path +
            '?' +
            new URLSearchParams({
              ontology: 'ops',
              id: chat.id,
              snapshot: firstChat.snapshotId,
            })
        )
      ).json();
      assert.ok(JSON.stringify(historical).includes('第一个窗口消息'));
      assert.ok(!JSON.stringify(historical).includes('范围外旧消息'));
    }
    const deniedDownload = await fetch(
      base +
        '/api/source/attachment?' +
        new URLSearchParams({
          source: chat.id,
          snapshot: firstChat.snapshotId,
          asset: deniedFile,
        })
    );
    assert.equal(deniedDownload.status, 404);
    assert.equal(deniedDownload.headers.get('content-disposition'), null);
    const currentChat = await (
      await fetch(base + `/api/source?ontology=ops&id=${chat.id}&q=第一个`)
    ).json();
    assert.equal(currentChat.blocks[0].snapshotId, firstChat.snapshotId);
    const catalogImages = await (
      await fetch(base + `/materials/api/library/material?id=${chat.id}&section=images`)
    ).json();
    assert.deepEqual(
      catalogImages.items.map(item => item.id),
      ['img-current']
    );
    assert.equal(catalogImages.items[0].snapshotId, firstChat.snapshotId);

    let r = await fetch(base + '/api/sources', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(r.status, 403);
    const headers = { 'Content-Type': 'application/json', 'X-Luli-Session': boot.session };
    r = await fetch(base + '/api/explorations?ontology=ops', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(r.status, 403);
    const canvas = {
      mode: 'local',
      ids: [],
      claimIds: [],
      seeds: [],
      selected: [],
      pinned: [],
      kinds: ['concept'],
      positions: {},
    };
    r = await fetch(base + '/api/explorations?ontology=ops', {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: '隔离探索', config: canvas }),
    });
    assert.equal(r.status, 200);
    const exploration = await r.json();
    r = await fetch(base + '/api/explorations?ontology=ops', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        id: exploration.id,
        name: '覆盖',
        expectedRevision: 0,
        config: canvas,
      }),
    });
    assert.equal(r.status, 409);
    r = await fetch(base + '/api/explorations?ontology=wrong');
    assert.equal(r.status, 404);
    r = await fetch(base + '/api/explorations/remove?ontology=ops', {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: exploration.id, expectedRevision: exploration.revision }),
    });
    assert.equal(r.status, 200);
    r = await fetch(base + '/api/sources', {
      method: 'POST',
      headers,
      body: JSON.stringify({ kind: 'chat', ontologyId: 'ops', title: '旧入口', text: '粘贴内容' }),
    });
    assert.equal(r.status, 409);
    const materialHeaders = {
      'Content-Type': 'application/json',
      'X-Luli-Data-Session': boot.session,
    };
    r = await fetch(base + '/materials/api/source/manual', {
      method: 'POST',
      headers: materialHeaders,
      body: JSON.stringify({
        requestId: 'manual-chat-copy',
        title: '人工提供的聊天记录',
        text: '2026-11-02 10:00 小王：待确认\n2026-11-02 10:01 小李：已查看',
      }),
    });
    assert.equal(r.status, 200);
    const saved = (await r.json()).source;
    r = await fetch(base + '/api/source-links', {
      method: 'POST',
      headers,
      body: JSON.stringify({ ontologyId: 'ops', sourceId: saved.id, archiveOnly: true }),
    });
    assert.equal(r.status, 200);
    const detail = await (await fetch(base + `/api/source?id=${saved.id}&ontology=ops`)).json();
    assert.equal(detail.source.kind, 'manual');
    assert.match(detail.blocks[0].text, /小王：待确认\n2026/);
    r = await fetch(base + `/api/media?source=doc&snapshot=${source.snapshotId}&asset=${asset}`);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type'), 'image/png');
    assert.equal((await r.arrayBuffer()).byteLength, image.length);
    r = await fetch(
      base + `/api/media?source=${saved.id}&snapshot=${source.snapshotId}&asset=${asset}`
    );
    assert.equal(r.status, 404);
    r = await fetch(base + '/api/media?source=doc&asset=../../runtime/runtime.sqlite');
    assert.equal(r.status, 404);
    const command = async input => {
      const current = await (await fetch(base + '/api/bootstrap')).json();
      return fetch(base + '/api/command', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          operationId: crypto.randomUUID(),
          expectedGeneration: current.publication.generation,
          ...input,
        }),
      });
    };
    r = await command({
      action: 'batch',
      records: [
        { id: 'activity', kind: 'concept', ontologyId: 'ops', name: '2026 活动', fields: {} },
        {
          id: 'workspace',
          kind: 'project',
          ontologyId: 'ops',
          name: '工作入口',
          sourceIds: ['doc'],
          objectIds: ['activity'],
        },
        {
          id: 'fact',
          kind: 'claim',
          ontologyId: 'ops',
          name: '活动安排',
          text: '原始计划',
          objectId: 'activity',
          projectId: 'workspace',
        },
      ],
    });
    assert.equal(r.status, 200);
    r = await command({
      action: 'upsert',
      record: {
        id: 'bad-fact',
        kind: 'claim',
        ontologyId: 'ops',
        name: '错误引用',
        text: '不允许项目作为对象',
        objectId: 'workspace',
      },
    });
    assert.equal(r.status, 400);
    const current = await (await fetch(base + '/api/bootstrap?ontology=ops')).json();
    for (const section of ['guide', 'review', 'knowledge', 'graph']) {
      const response = await fetch(base + '/api/workspace?ontology=ops&section=' + section);
      assert.equal(response.status, 200, section);
      const scoped = await response.json();
      assert.equal(scoped.publication.generation, current.publication.generation);
      assert.ok(scoped.records.some(record => record.id === 'ops'));
      assert.deepEqual(scoped.knowledgeTypes, current.knowledgeTypes);
      if (section === 'knowledge' || section === 'graph') {
        assert.equal(scoped.claimAssessments, true);
        const record = scoped.records.find(item => item.id === 'fact');
        const assessment = scoped.claims.find(item => item.id === 'fact');
        assert.equal(record.text, '原始计划');
        assert.equal(
          assessment.effectiveState,
          current.claims.find(item => item.id === 'fact').effectiveState
        );
        assert.equal(assessment.text, undefined);
      }
      if (section === 'review')
        assert.equal(
          scoped.pendingCount,
          (await (await fetch(base + '/api/workspace/pending?ontology=ops')).json()).pendingCount
        );
    }
    const activity = await (await fetch(base + '/api/read/record?ontology=ops&id=activity')).json();
    assert.equal(activity.context.projects[0].id, 'workspace');
    let activityClaims = await (
      await fetch(base + '/api/read?ontology=ops&section=claims&object=activity')
    ).json();
    assert.equal(activityClaims.total, 1);
    assert.equal(activityClaims.items[0].projectId, 'workspace');
    r = await command({
      action: 'deleteProject',
      recordId: 'workspace',
      reason: '隔离测试删除入口',
    });
    assert.equal(r.status, 200);
    activityClaims = await (
      await fetch(base + '/api/read?ontology=ops&section=claims&object=activity')
    ).json();
    assert.equal(activityClaims.total, 1);
    const linked = await (
      await fetch(base + '/api/read?ontology=ops&section=projects&object=activity')
    ).json();
    assert.equal(linked.items[0].openable, false);
    r = await fetch(base + `/api/media?source=doc&snapshot=${source.snapshotId}&asset=${asset}`);
    assert.equal(r.status, 200);
  } finally {
    child.kill('SIGTERM');
    await new Promise(resolve => child.once('exit', resolve));
  }
});
