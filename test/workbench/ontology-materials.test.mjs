import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { startDataService, DataClient } from '../../src/materials/store/data-service.mjs';
import { MaterialMirror } from '../../src/workbench/knowledge/material-mirror.mjs';
import { KnowledgeStore } from '../../src/workbench/knowledge/knowledge-store.mjs';
import { OntologySources } from '../../src/workbench/knowledge/ontology-sources.mjs';
import { KnowledgeAgent } from '../../src/workbench/agents/knowledge-agent.mjs';
import { createBackup, restoreBackup } from '../../src/runtime/backup.mjs';
import { transientConnection } from '../../src/clients/codex-client.mjs';

test('an incomplete roster is a retryable service error, never an empty directory', async () => {
  const sources = new OntologySources({ snapshot: { records: [] } }, { request: async () => ({}) });
  sources.synchronize = async () => ({ id: 'frozen', versions: [], sources: [] });
  await assert.rejects(
    sources.freeze({ id: 'run' }, []),
    error =>
      error.status === 502 && transientConnection(error) && error.message.includes('人员列表')
  );
});

test('ontology reads every accepted chat window over HTTP and rebuilding never recollects or resets shared progress', async () => {
  const root = mkdtempSync(join(tmpdir(), 'luli-ontology-http-')),
    service = await startDataService({
      root: join(root, 'shared'),
      codeRoot: process.cwd(),
      automatic: false,
    });
  let store, agent;
  try {
    service.registry.setPolicy({
      kind: 'chat',
      version: 1,
      patch: { range: { from: '2026-10-29T00:00:00+08:00', to: '2026-11-12T00:00:00+08:00' } },
    });
    const source = service.registry.register({
      url: 'https://applink.feishu.cn/client/chat/open?openChatId=oc_multi',
    }).source;
    const identityContext = { provider: 'feishu', tenant: 'tenant', scope: 'app-a' };
    const capture = (messages, capturedAt) =>
      service.store.saveSource(
        { ...source, capturedAt },
        {
          source: { ...source, identityContext },
          blocks: messages.map(([id, text]) => ({
            id,
            messageId: id,
            type: 'message',
            createdAt: '2026-10-30T00:00:00Z',
            text,
          })),
          people: [{ openId: 'ou_one', aliases: ['原文中的人员'] }],
          media: [],
        }
      );
    const first = capture([['m1', '第一个窗口']], '2026-11-01T00:00:00Z');
    capture([['m2', '第二个窗口']], '2026-11-02T00:00:00Z');
    capture([], '2026-11-12T00:00:00Z');
    const pending = service.registry.register({
      url: 'https://example.larkoffice.com/docx/Pending',
      role: 'pending',
    }).source;
    service.store.saveSource(pending, {
      source: pending,
      blocks: [{ id: 'unknown', text: '归属待确认' }],
    });
    const client = new DataClient({
        url: 'http://127.0.0.1:' + service.port,
        root: service.store.root,
      }),
      mirror = new MaterialMirror(join(root, 'ontology'), client);
    await mirror.refresh();
    store = new KnowledgeStore(join(root, 'ontology'), {
      dataAccessor: mirror,
      sharedIdentities: true,
    });
    const command = input =>
      store.mutate({
        operationId: randomUUID(),
        expectedGeneration: store.publication().generation,
        ...input,
      });
    command({
      action: 'upsert',
      record: { id: 'ops', kind: 'ontology', name: '新本体', body: '' },
    });
    store.linkSource('ops', source.id);
    const sources = new OntologySources(store, client);
    let modelCalls = 0,
      delivered = [];
    agent = new KnowledgeAgent(store, sources, {
      codeRoot: process.cwd(),
      automatic: false,
      executor: async ({ run, tool }) => {
        modelCalls++;
        delivered = [];
        if (run.sourceVersions.length > 1)
          await assert.rejects(tool('read_source', { sourceId: source.id }), /多个采集窗口/);
        for (const version of run.sourceVersions) {
          let offset = 0;
          do {
            const page = await tool('read_source', {
              sourceId: version.id,
              snapshotId: version.snapshotId,
              offset,
            });
            delivered.push(...page.items.map(item => JSON.parse(item.jsonFragment).id));
            offset = page.nextOffset;
          } while (offset !== null);
        }
        return tool('finish', { summary: '已完成全部窗口的读取' });
      },
    });
    const run = agent.repo.createRun({ ontologyId: 'ops', refresh: true });
    await agent.execute(run);
    assert.equal(agent.repo.getRun(run.id).status, 'completed');
    assert.deepEqual(delivered.sort(), ['m1', 'm2']);
    assert.equal(mirror.db, undefined);
    assert.equal(service.pipeline.list({}).total, 0);
    assert.equal(agent.repo.pendingEvents().filter(event => event.type === 'source').length, 0);
    const person = service.people.list({}).items[0];
    assert.equal(service.people.list({}).total, 1);
    assert.equal(
      store.snapshot.records.find(record => record.id === person.id).identityStatus,
      'unverified'
    );
    const unchanged = agent.repo.createRun({ ontologyId: 'ops', refresh: true });
    await agent.execute(unchanged);
    assert.equal(modelCalls, 1);
    assert.equal(agent.repo.getRun(unchanged.id).sourceVersions.length, 0);
    capture(
      [
        ['m1', '第一个窗口'],
        ['m3', '第三个窗口'],
      ],
      '2026-11-12T01:00:00Z'
    );
    const update = agent.repo.createRun({ ontologyId: 'ops', refresh: true });
    await agent.execute(update);
    assert.deepEqual(delivered.sort(), ['m1', 'm2', 'm3']);
    assert.equal(service.people.list({}).total, 1);
    assert.equal(service.pipeline.list({}).total, 0);
    const originalVersions = service.store.versions(source.id).length;
    const backup = await createBackup(store),
      backupRoot = join(store.root, 'backups', backup.id),
      manifest = JSON.parse(readFileSync(join(backupRoot, 'manifest.json')));
    assert.equal(manifest.formatVersion, 3);
    assert.ok(
      manifest.files.every(
        file => !file.path.includes('data.sqlite') && !file.path.includes('service-token')
      )
    );
    const restored = join(root, 'restored');
    restoreBackup(backupRoot, restored);
    assert.ok(existsSync(join(restored, 'runtime', 'restore-review.json')));
    const offlineMirror = new MaterialMirror(restored, {
        request: async () => {
          throw Error('offline');
        },
      }),
      restoredStore = new KnowledgeStore(restored, {
        dataAccessor: offlineMirror,
        sharedIdentities: true,
      });
    assert.equal(restoredStore.readSnapshot(first.snapshotId).blocks[0].text, '第一个窗口');
    assert.equal(
      restoredStore.snapshot.records.find(record => record.id === person.id).sharedPersonId,
      person.id
    );
    restoredStore.close();
    assert.equal(service.store.versions(source.id).length, originalVersions);
  } finally {
    await agent?.close();
    store?.close();
    await service.close();
  }
});

test('a source withdrawn while the agent runs cannot create new facts, while original citations and collection progress remain readable', async () => {
  const root = mkdtempSync(join(tmpdir(), 'luli-late-withdrawal-')),
    service = await startDataService({
      root: join(root, 'shared'),
      codeRoot: process.cwd(),
      automatic: false,
    });
  let store, agent;
  try {
    const source = service.registry.register({
        url: 'https://example.larkoffice.com/docx/Withdraw',
      }).source,
      saved = service.store.saveSource(source, {
        source,
        blocks: [{ id: 'one', text: '需要先核对使用范围' }],
        media: [],
        people: [],
      });
    const client = new DataClient({
        url: 'http://127.0.0.1:' + service.port,
        root: service.store.root,
      }),
      mirror = new MaterialMirror(join(root, 'ontology'), client);
    await mirror.refresh();
    store = new KnowledgeStore(join(root, 'ontology'), {
      dataAccessor: mirror,
      sharedIdentities: true,
    });
    store.mutate({
      action: 'upsert',
      operationId: randomUUID(),
      expectedGeneration: store.publication().generation,
      record: { id: 'ops', kind: 'ontology', name: '本体', body: '' },
    });
    store.linkSource('ops', source.id);
    const sources = new OntologySources(store, client);
    agent = new KnowledgeAgent(store, sources, {
      codeRoot: process.cwd(),
      automatic: false,
      executor: async ({ tool }) => {
        await tool('read_source', { sourceId: source.id });
        service.registry.decide(
          {
            id: source.id,
            snapshotId: saved.snapshotId,
            version: 0,
            mode: 'pending',
            reason: '用户要求先核对',
          },
          { actor: 'human' }
        );
        await assert.rejects(
          tool('submit_changes', {
            records: [
              {
                id: 'dirty-topic',
                kind: 'concept',
                ontologyId: 'ops',
                name: '不应自动采纳',
                fields: {},
                body: '',
                evidence: [
                  {
                    sourceId: source.id,
                    snapshotId: saved.snapshotId,
                    blockId: 'one',
                    quote: '需要先核对使用范围',
                  },
                ],
              },
            ],
            reason: '不能用旧范围继续写入',
          }),
          /移出允许整理/
        );
        return tool('finish', { summary: '原文已读，范围变更后未自动采纳' });
      },
    });
    const run = agent.repo.createRun({ ontologyId: 'ops', refresh: false });
    await agent.execute(run);
    const result = agent.repo.getRun(run.id);
    assert.equal(result.status, 'partial');
    assert.ok(result.gaps.some(gap => gap.scopeChanged));
    assert.equal(agent.repo.sourceState('ops', source.id), undefined);
    assert.equal(
      store.snapshot.records.some(record => record.id === 'dirty-topic'),
      false
    );
    assert.equal(store.readSnapshot(saved.snapshotId).blocks[0].text, '需要先核对使用范围');
    assert.equal(service.store.getSource(source.id).snapshotId, saved.snapshotId);
  } finally {
    await agent?.close();
    store?.close();
    await service.close();
  }
});

test('narrowing a chat range blocks new facts from removed messages and retains historical citations for review', async () => {
  const root = mkdtempSync(join(tmpdir(), 'luli-narrowed-chat-')),
    service = await startDataService({
      root: join(root, 'shared'),
      codeRoot: process.cwd(),
      automatic: false,
    });
  let store, agent;
  try {
    service.registry.setPolicy({
      kind: 'chat',
      version: 1,
      patch: { range: { from: '2026-10-29T00:00:00+08:00', to: '2026-11-12T00:00:00+08:00' } },
    });
    const source = service.registry.register({
      url: 'https://applink.feishu.cn/client/chat/open?openChatId=oc_narrow',
    }).source;
    const saved = service.store.saveSource(source, {
      source,
      blocks: [
        {
          id: 'early',
          messageId: 'early',
          type: 'message',
          createdAt: '2026-10-30T00:00:00Z',
          text: '已移出范围的消息',
        },
        {
          id: 'late',
          messageId: 'late',
          type: 'message',
          createdAt: '2026-11-02T00:00:00Z',
          text: '保留在范围内的消息',
        },
      ],
      media: [],
      people: [],
    });
    const client = new DataClient({
        url: 'http://127.0.0.1:' + service.port,
        root: service.store.root,
      }),
      mirror = new MaterialMirror(join(root, 'ontology'), client);
    await mirror.refresh();
    store = new KnowledgeStore(join(root, 'ontology'), {
      dataAccessor: mirror,
      sharedIdentities: true,
    });
    const command = input =>
      store.mutate({
        operationId: randomUUID(),
        expectedGeneration: store.publication().generation,
        ...input,
      });
    command({ action: 'upsert', record: { id: 'ops', kind: 'ontology', name: '本体', body: '' } });
    store.linkSource('ops', source.id);
    const evidence = id => ({
      sourceId: source.id,
      snapshotId: saved.snapshotId,
      blockId: id,
      quote: id === 'early' ? '已移出范围的消息' : '保留在范围内的消息',
    });
    command({
      action: 'upsert',
      record: {
        id: 'old-fact',
        kind: 'concept',
        ontologyId: 'ops',
        name: '原有知识',
        body: '',
        fields: {},
        evidence: [evidence('early')],
      },
    });
    const sources = new OntologySources(store, client);
    agent = new KnowledgeAgent(store, sources, {
      codeRoot: process.cwd(),
      automatic: false,
      executor: async ({ tool }) => {
        await tool('read_source', { sourceId: source.id });
        service.registry.setSource(
          {
            id: source.id,
            version: service.registry.settings(source.id).version,
            overrides: {
              range: { from: '2026-11-01T00:00:00+08:00', to: '2026-11-12T00:00:00+08:00' },
            },
          },
          { actor: 'human' }
        );
        await assert.rejects(
          tool('submit_changes', {
            records: [
              {
                id: 'removed-fact',
                kind: 'concept',
                ontologyId: 'ops',
                name: '不能新增',
                body: '',
                fields: {},
                evidence: [evidence('early')],
              },
            ],
            reason: '旧任务不能继续使用已移出范围的消息',
          }),
          /移出允许整理/
        );
        await tool('submit_changes', {
          records: [
            {
              id: 'retained-fact',
              kind: 'concept',
              ontologyId: 'ops',
              name: '范围内知识',
              body: '',
              fields: {},
              evidence: [evidence('late')],
            },
          ],
          reason: '仍可处理保留范围',
        });
        return tool('finish', { summary: '已保留历史引用，未自动采纳范围外消息' });
      },
    });
    const run = agent.repo.createRun({ ontologyId: 'ops', refresh: false });
    await agent.execute(run);
    assert.equal(agent.repo.getRun(run.id).status, 'partial');
    assert.ok(agent.repo.getRun(run.id).gaps.some(gap => gap.scopeChanged));
    assert.equal(agent.repo.sourceState('ops', source.id), undefined);
    assert.equal(
      store.snapshot.records.some(record => record.id === 'removed-fact'),
      false
    );
    assert.ok(store.snapshot.records.some(record => record.id === 'retained-fact'));
    assert.equal(store.readSnapshot(saved.snapshotId).blocks.length, 2);
    assert.equal(service.store.getSource(source.id).snapshotId, saved.snapshotId);
    assert.equal(service.pipeline.list({}).total, 0);
  } finally {
    await agent?.close();
    store?.close();
    await service.close();
  }
});

test('shared identity updates and merges project into ontology while local identity writes remain forbidden', async () => {
  const root = mkdtempSync(join(tmpdir(), 'luli-projected-people-')),
    service = await startDataService({
      root: join(root, 'shared'),
      codeRoot: process.cwd(),
      automatic: false,
    });
  let store;
  try {
    const source = service.registry.register({
      url: 'https://example.larkoffice.com/docx/Identity',
    }).source;
    const saved = service.store.saveSource(source, {
      source,
      blocks: [{ id: 'e', text: '人员与业务事实分别维护' }],
      media: [],
      people: [],
    });
    const client = new DataClient({
        url: 'http://127.0.0.1:' + service.port,
        root: service.store.root,
      }),
      mirror = new MaterialMirror(join(root, 'ontology'), client);
    await mirror.refresh();
    store = new KnowledgeStore(join(root, 'ontology'), {
      dataAccessor: mirror,
      sharedIdentities: true,
    });
    const command = input =>
      store.mutate({
        operationId: randomUUID(),
        expectedGeneration: store.publication().generation,
        ...input,
      });
    command({ action: 'upsert', record: { id: 'ops', kind: 'ontology', name: '本体', body: '' } });
    store.linkSource('ops', source.id);
    const person = scope =>
      service.people.command(
        {
          action: 'create',
          operationId: randomUUID(),
          name: '同名人员',
          accounts: [{ provider: 'feishu', tenant: 'tenant', scope, openId: 'ou_same' }],
        },
        { actor: 'human' }
      );
    const one = person('app-a'),
      two = person('app-b'),
      sources = new OntologySources(store, client);
    sources.projectPeople([one, two], { ontologyId: 'ops', personIds: [one.id, two.id] });
    assert.equal(store.snapshot.records.filter(record => record.kind === 'person').length, 2);
    assert.throws(
      () =>
        command({ action: 'projectPeople', people: [one], personIds: [one.id], ontologyId: 'ops' }),
      /服务核对/
    );
    assert.throws(
      () =>
        command({
          action: 'upsert',
          record: {
            ...store.snapshot.records.find(record => record.id === one.id),
            name: '从本体修改姓名',
          },
        }),
      /共享人员/
    );
    const renamed = service.people.command(
      {
        action: 'update',
        operationId: randomUUID(),
        id: one.id,
        version: one.version,
        name: '已核准的新姓名',
      },
      { actor: 'human' }
    );
    await sources.synchronize({ force: true });
    assert.equal(store.snapshot.records.find(record => record.id === one.id).name, renamed.name);
    command({
      action: 'upsert',
      record: {
        id: 'fact',
        kind: 'claim',
        claimType: 'fact',
        name: '人员事实',
        text: '人员与业务事实分别维护',
        objectId: one.id,
        ontologyId: 'ops',
        evidence: [
          {
            sourceId: source.id,
            snapshotId: saved.snapshotId,
            blockId: 'e',
            quote: '人员与业务事实分别维护',
          },
        ],
      },
    });
    const into = service.people.command(
      { action: 'create', operationId: randomUUID(), name: '手工人员', accounts: [] },
      { actor: 'human' }
    );
    service.people.command(
      {
        action: 'merge',
        operationId: randomUUID(),
        id: one.id,
        version: renamed.version,
        intoId: into.id,
        intoVersion: into.version,
        reason: '已核对为同一人员',
      },
      { actor: 'human' }
    );
    await sources.synchronize({ force: true });
    assert.equal(store.snapshot.records.find(record => record.id === one.id).mergedInto, into.id);
    assert.equal(store.snapshot.records.find(record => record.id === 'fact').objectId, into.id);
    assert.equal(
      store.snapshot.records.find(record => record.id === into.id).sharedPersonId,
      into.id
    );
    service.registry.setSource(
      { id: source.id, version: service.registry.settings(source.id).version, role: 'pending' },
      { actor: 'human' }
    );
    await sources.synchronize({ force: true });
    assert.equal(mirror.isActive(source.id), false);
    assert.ok(store.contributions('ops').some(item => item.state === 'pending'));
    assert.equal(store.readSnapshot(saved.snapshotId).blocks[0].text, '人员与业务事实分别维护');
  } finally {
    store?.close();
    await service.close();
  }
});

test('a confirmed meeting speaker reuses a manually created shared person and corrections trigger review without changing originals', async () => {
  const root = mkdtempSync(join(tmpdir(), 'luli-speaker-consumer-')),
    service = await startDataService({
      root: join(root, 'shared'),
      codeRoot: process.cwd(),
      automatic: false,
    });
  let store, agent;
  try {
    const source = service.registry.register({
      url: 'https://example.larkoffice.com/minutes/Meeting',
    }).source;
    const saved = service.store.saveSource(source, {
      source,
      blocks: [
        {
          id: 'turn',
          type: 'transcript',
          speakerId: 'speaker-1',
          startMs: 0,
          endMs: 2000,
          text: '团队协作说明',
        },
      ],
      media: [],
      people: [],
    });
    const person = service.people.command(
      { action: 'create', operationId: randomUUID(), name: '手工会议人员', accounts: [] },
      { actor: 'human' }
    );
    const binding = service.people.command(
      {
        action: 'bindSpeaker',
        operationId: randomUUID(),
        personId: person.id,
        sourceId: source.id,
        snapshotId: saved.snapshotId,
        label: 'speaker-1',
        reason: '已回听确认',
      },
      { actor: 'human' }
    );
    const client = new DataClient({
        url: 'http://127.0.0.1:' + service.port,
        root: service.store.root,
      }),
      mirror = new MaterialMirror(join(root, 'ontology'), client);
    await mirror.refresh();
    store = new KnowledgeStore(join(root, 'ontology'), {
      dataAccessor: mirror,
      sharedIdentities: true,
    });
    store.mutate({
      action: 'upsert',
      operationId: randomUUID(),
      expectedGeneration: store.publication().generation,
      record: { id: 'ops', kind: 'ontology', name: '本体', body: '' },
    });
    store.linkSource('ops', source.id);
    const sources = new OntologySources(store, client);
    let roster;
    agent = new KnowledgeAgent(store, sources, {
      codeRoot: process.cwd(),
      automatic: false,
      executor: async ({ tool }) => {
        roster = await tool('read_roster', { sourceId: source.id });
        await tool('read_source', { sourceId: source.id });
        const pending = store.contributions('ops').find(item => item.state === 'pending');
        if (pending) {
          await tool('get_record', { id: 'claim' });
          await tool('submit_changes', {
            records: [
              {
                id: 'claim',
                objectId: roster.items.find(item => item.kind === 'speaker_binding').personId,
              },
            ],
            reason: '发言关联已经更正，提交归属修订供审核',
            contributionId: pending.id,
          });
        }
        return tool('finish', { summary: '读完已确认发言关联' });
      },
    });
    const run = agent.repo.createRun({ ontologyId: 'ops', refresh: false });
    await agent.execute(run);
    assert.equal(agent.repo.getRun(run.id).status, 'completed');
    assert.equal(roster.items.find(item => item.kind === 'speaker_binding').personId, person.id);
    assert.equal(
      store.snapshot.records.find(record => record.id === person.id).sharedPersonId,
      person.id
    );
    store.mutate({
      action: 'upsert',
      operationId: randomUUID(),
      expectedGeneration: store.publication().generation,
      record: {
        id: 'claim',
        kind: 'claim',
        claimType: 'fact',
        ontologyId: 'ops',
        objectId: person.id,
        name: '发言记录',
        text: '团队协作说明',
        evidence: [
          {
            sourceId: source.id,
            snapshotId: saved.snapshotId,
            blockId: 'turn',
            quote: '团队协作说明',
          },
        ],
      },
    });
    const corrected = service.people.command(
      { action: 'create', operationId: randomUUID(), name: '更正后的共享人员', accounts: [] },
      { actor: 'human' }
    );
    service.people.command(
      {
        action: 'bindSpeaker',
        operationId: randomUUID(),
        personId: corrected.id,
        sourceId: source.id,
        snapshotId: saved.snapshotId,
        label: 'speaker-1',
        bindingVersion: binding.version,
        reason: '回听后更正归属',
      },
      { actor: 'human' }
    );
    await sources.synchronize({ force: true });
    assert.ok(
      store.contributions('ops').some(item => item.submitted.summary.includes('发言人关联发生变化'))
    );
    assert.ok(
      agent.repo
        .pendingEvents()
        .some(event => event.type === 'source' && event.payload.sourceId === source.id)
    );
    assert.equal(service.store.getSource(source.id).snapshotId, saved.snapshotId);
    const next = agent.repo.createRun({ ontologyId: 'ops', refresh: false });
    await agent.execute(next);
    assert.equal(agent.repo.getRun(next.id).status, 'completed');
    assert.equal(roster.items.find(item => item.kind === 'speaker_binding').personId, corrected.id);
    assert.equal(
      store.snapshot.records.find(record => record.id === corrected.id).sharedPersonId,
      corrected.id
    );
    assert.equal(service.store.versions(source.id).length, 1);
    assert.ok(store.bootstrap('ops').proposals.some(proposal => proposal.state === 'pending'));
  } finally {
    await agent?.close();
    store?.close();
    await service.close();
  }
});
