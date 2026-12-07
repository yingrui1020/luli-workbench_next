import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startDataService, DataClient } from '../../src/materials/store/data-service.mjs';

test('catalog HTTP and browser actions share persistent state; clients cannot impersonate human confirmation', async () => {
  const service = await startDataService({
    root: mkdtempSync(join(tmpdir(), 'luli-catalog-http-')),
    codeRoot: process.cwd(),
    automatic: false,
    collectionExecutors: {
      local: async ({ item }) => ({
        identity: item.source.identity,
        normalized: {
          source: { id: item.sourceId, coverage: { complete: true } },
          blocks: [{ id: 'body', text: '已授权资料原文' }],
        },
      }),
    },
  });
  const url = 'http://127.0.0.1:' + service.port,
    client = new DataClient({ url, root: service.store.root });
  try {
    const input = {
      requestId: 'catalog-batch',
      items: [{ url: 'https://example.larkoffice.com/docx/Source', title: '文档' }],
    };
    const imported = await client.request('/v1/source/import', input);
    assert.equal(imported.task.phase, 'queued');
    assert.equal(imported.task.counts.document, 1);
    await service.pipeline.tick();
    assert.equal(
      (await client.request('/v1/collection-task?id=' + imported.taskId)).phase,
      'completed'
    );
    assert.equal(
      (await client.request('/v1/source-catalog')).items[0].source.snapshotId,
      service.store.sources()[0].snapshotId
    );
    const person = await client.request('/v1/people/command', {
      operationId: 'person',
      action: 'create',
      name: '人员',
    });
    const verify = {
      operationId: 'verify',
      action: 'verify',
      id: person.id,
      version: person.version,
      reason: '用户核对',
      actor: 'human',
    };
    await assert.rejects(client.request('/v1/people/command', verify), /用户确认/);
    const session = await (await fetch(url + '/materials/api/session')).json();
    const response = await fetch(url + '/materials/api/people/command', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-luli-data-session': session.session },
      body: JSON.stringify(verify),
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).identityStatus, 'confirmed');
    assert.equal(
      (await client.request('/v1/person?id=' + person.id)).person.identityStatus,
      'confirmed'
    );
    const forged = await fetch(url + '/materials/api/source/config', {
      method: 'POST',
      body: '{}',
    });
    assert.equal(forged.status, 403);
    const foreign = await fetch(url + '/materials/api/people', {
      headers: { Origin: 'https://other.example' },
    });
    assert.equal(foreign.status, 403);
    const changes = await client.request('/v1/changes');
    assert.ok(changes.items.some(item => item.kind === 'people.verify'));
    assert.equal((await client.request('/v1/materials')).total, 1);
    const manualInput = {
      requestId: 'manual-once',
      title: '人工补充',
      text: '用户提交的原始内容',
      url: 'https://example.larkoffice.com/docx/Source',
    };
    const manual = await client.request('/v1/source/manual', manualInput);
    assert.notEqual(manual.source.id, imported.sourceIds[0]);
    assert.ok(manual.source.identity.startsWith('local:'));
    assert.equal((await client.request('/v1/source/manual', manualInput)).task.id, manual.task.id);
    await service.pipeline.tick();
    assert.equal(service.pipeline.get(manual.task.id).phase, 'completed');
    assert.equal(service.store.versions(manual.source.id).length, 1);
  } finally {
    await service.close();
  }
});

test('独立资料服务与主工作台代理共享更新配置、核对策略、运行详情和补齐结果', async t => {
  const root = mkdtempSync(join(tmpdir(), 'luli-sync-proxy-'));
  let revision = 7;
  const service = await startDataService({
    root: join(root, 'materials'),
    automatic: false,
    checkProbe: ({ source }) => {
      if (source.title === '范围受限') throw Error('飞书无权限');
      return {
        identity: source.identity,
        revision,
        modifiedAt: '2026-11-23T00:00:00Z',
        comments: { count: revision === 7 ? 0 : 1 },
        attachments: [],
      };
    },
    collectionExecutors: {
      local: ({ item }) => ({
        identity: item.source.identity,
        normalized: {
          source: { revision, coverage: { complete: true } },
          blocks: [{ id: 'body', type: 'p', text: '纸灯展入口位于北侧' }],
          comments: revision === 7 ? [] : [{ id: 'comment', content: '入口标识已确认' }],
        },
      }),
    },
  });
  t.after(() => service.close());
  const dataOrigin = 'http://127.0.0.1:' + service.port;
  const workbench = spawn(process.execPath, ['server.mjs'], {
    cwd: new URL('../..', import.meta.url),
    env: {
      ...process.env,
      LULI_CONFIG_FILE: join(root, 'unused.json'),
      LULI_DATA_ROOT: root,
      LULI_DATA_SERVICE_URL: dataOrigin,
      LULI_MATERIAL_ROOT: service.store.root,
      LULI_AUTOMATION_DISABLED: '1',
      PORT: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => workbench.kill());
  const workbenchOrigin = await new Promise((resolve, reject) => {
    let output = '',
      failure = '';
    const timer = setTimeout(() => reject(Error('等待工作台启动超时')), 10_000);
    workbench.stderr.on('data', part => {
      failure += part;
    });
    workbench.stdout.on('data', part => {
      output += part;
      const bound = output.match(/陆离工作台 (http:\/\/127\.0\.0\.1:\d+)/);
      if (bound) {
        clearTimeout(timer);
        resolve(bound[1]);
      }
    });
    workbench.once('error', error => {
      clearTimeout(timer);
      reject(error);
    });
    workbench.once('exit', () => {
      clearTimeout(timer);
      reject(Error(failure || '工作台已停止'));
    });
  });
  const browser = async origin => {
    const { session } = await (await fetch(origin + '/materials/api/session')).json();
    return async (path, input) => {
      const response = await fetch(
        origin + '/materials/api/' + path,
        input === undefined
          ? {}
          : {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'X-Luli-Data-Session': session },
              body: JSON.stringify(input),
            }
      );
      const value = await response.json();
      assert.ok(response.ok, value.error);
      return value;
    };
  };
  const standalone = await browser(dataOrigin),
    main = await browser(workbenchOrigin);
  const initial = await standalone('sync-settings');
  const configured = await main('sync-settings', {
    version: initial.version,
    schedule: { global: { time: '09:15' }, types: { chat: { enabled: false, days: [] } } },
    checkStrategy: { document: { depth: 'deep', timeoutSec: 60 }, chat: { segmentDays: 14 } },
  });
  assert.deepEqual(await standalone('sync-settings'), configured);

  const register = (slug, title) =>
    service.registry.register({
      title,
      url: 'https://example.larkoffice.com/docx/' + slug,
    }).source;
  const a = register('A', '入口说明'),
    b = register('B', '摊位说明');
  const denied = register('C', '范围受限');
  const schedule = await main('source/schedule?id=' + b.id);
  await standalone('source/schedule', {
    id: b.id,
    version: schedule.version,
    updatePlan: { enabled: false, days: [] },
  });
  assert.equal((await main('source/schedule?id=' + b.id)).effectivePlan.enabled, false);

  const initialUpdate = await main('source/update', { id: a.id, requestId: 'single' });
  await service.pipeline.tick();
  assert.equal(
    (await standalone('collection-task?id=' + initialUpdate.id)).items[0].readback.status,
    'passed'
  );
  const original = service.store.getSource(a.id).snapshotId;

  revision = 8;
  const check = await standalone('collection/full-check', {
    autoRepair: false,
    settingsVersion: configured.version,
    requestId: 'check',
  });
  await service.pipeline.tick();
  const filtered = await main('collection-tasks?runType=full_check&attention=1');
  assert.equal(filtered.total, 1);
  assert.equal(filtered.items[0].id, check.id);
  const detail = await main('collection-task?runType=all&id=' + check.id);
  assert.match(detail.strategyNote, /60 秒/);
  assert.equal(detail.items.find(item => item.sourceId === denied.id).outcome, 'unverifiable');
  assert.equal(detail.items.find(item => item.sourceId === a.id).remainingPending.length, 1);
  assert.equal(service.store.getSource(a.id).snapshotId, original);

  const repair = await main('collection/full-check/repair', {
    runId: check.id,
    requestId: 'repair',
  });
  assert.deepEqual(new Set(repair.task.items.map(item => item.sourceId)), new Set([a.id, b.id]));
  await service.pipeline.tick();
  assert.equal(
    (await standalone('collection/full-check/repair', { runId: check.id })).status,
    'no_pending'
  );
  const history = await main('source-config?history=1&id=' + a.id);
  assert.deepEqual(
    history.versions.map(row => row.versionLabel),
    ['V1.1', 'V1']
  );
  assert.equal(history.versions[0].referenceCount, 0);
  assert.ok(
    history.updates.some(row => row.runType === 'full_check' && row.outcome === 'missing_found')
  );
  const checkedVersion = await main(
    'library/material?usage=all&id=' + a.id + '&snapshotId=' + original
  );
  assert.equal(checkedVersion.source.versionLabel, 'V1');
  const labels = await main('library?records=workspace&kind=document&tag=v1.1&usage=all');
  assert.ok(labels.versionLabels.includes('V1.1'));
  assert.equal(labels.items[0].id, a.id);
  for (const origin of [dataOrigin, workbenchOrigin])
    assert.equal(
      (await fetch(origin + '/materials/assets/materials/material-sync-ui.mjs')).status,
      200
    );
});
