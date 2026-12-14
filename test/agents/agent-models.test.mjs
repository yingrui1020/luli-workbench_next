import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../../src/workbench/knowledge/store.mjs';
import { AgentRepository } from '../../src/workbench/agents/agent-store.mjs';
import {
  AgentModelService,
  readModelCatalog,
} from '../../src/workbench/agents/agent-model-service.mjs';
import { modelForRun } from '../../src/workbench/agents/agent-models.mjs';
import {
  configureCodexProviders,
  openCodexThread,
  openOntologyThread,
  resolveCodexProvider,
} from '../../src/clients/codex-client.mjs';
import { workbenchModules, resolveWorkbenchRoute } from '../../public/core/workbench-route.mjs';
import { normalizeWorkspaceRoute } from '../../public/core/workspace-state.mjs';
import { agentView, agentSettings } from '../../public/agents/agent-view.mjs';
import {
  agentModelInputs,
  modelSettingsView,
  pairSupported,
} from '../../public/agents/agent-model-settings.mjs';
import { detailHistory, replayHistory } from '../../src/workbench/agents/agent-run-history.mjs';
import * as ui from '../../public/core/ui.mjs';

const pair = (model = 'model-a', effort = 'max') => ({ model, effort });
const catalog = {
  models: [
    { id: 'model-a', efforts: ['high', 'max', 'ultra'] },
    { id: 'model-b', efforts: ['low', 'max'] },
  ],
};
function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'luli-models-')),
    store = new Store(root);
  store.publish([{ id: 'ops', kind: 'ontology', name: '测试本体', body: '' }]);
  t.after(() => store.close());
  return { store, repo: new AgentRepository(store) };
}
test('migration preserves the latest configured model and is idempotent', t => {
  const { store, repo } = setup(t);
  store.db.prepare('DELETE FROM agent_model_versions').run();
  store.db
    .prepare('UPDATE agent_versions SET payload=? WHERE version=1')
    .run(JSON.stringify({ ...repo.definition(1), model: 'previous-model', effort: 'high' }));
  const migrated = new AgentRepository(store);
  assert.deepEqual(migrated.modelDefaults().review, pair('previous-model', 'high'));
  assert.deepEqual(migrated.definition().modelOverrides, { execute: null, review: null });
  migrated.saveModelDefaults({ expectedVersion: 1, execute: pair(), review: pair('model-b') });
  assert.equal(new AgentRepository(store).modelDefaults().version, 2);
});
test('default inheritance and per-role overrides resolve independently, with optimistic versions', t => {
  const { repo } = setup(t);
  repo.saveModelDefaults({ expectedVersion: 1, execute: pair(), review: pair('model-b') });
  let config = repo.definition();
  assert.equal(config.reviewModel, 'model-b');
  assert.equal(config.modelConfiguration.execute.source, 'default');
  config = repo.saveDefinition({
    expectedVersion: config.version,
    expectedDefaultsVersion: 2,
    modelOverrides: { execute: pair('model-a', 'ultra'), review: null },
  });
  repo.saveModelDefaults({
    expectedVersion: 2,
    execute: pair('model-b'),
    review: pair('model-a', 'high'),
  });
  assert.deepEqual(
    [repo.definition().model, repo.definition().effort, repo.definition().reviewEffort],
    ['model-a', 'ultra', 'high']
  );
  assert.throws(
    () =>
      repo.saveDefinition({
        expectedVersion: config.version,
        expectedDefaultsVersion: 2,
        modelOverrides: { execute: null, review: null },
      }),
    /默认模型配置已更新/
  );
  assert.throws(
    () => repo.saveModelDefaults({ expectedVersion: 2, execute: pair(), review: pair() }),
    /默认模型配置已更新/
  );
  repo.saveDefinition({
    expectedVersion: config.version,
    expectedDefaultsVersion: 3,
    modelOverrides: { execute: null, review: null },
  });
  assert.equal(repo.definition().model, 'model-b');
  assert.throws(
    () => repo.saveDefinition({ expectedVersion: config.version, goal: '旧页面' }),
    /Agent 配置已更新/
  );
});
test('queued tasks, retry and continued runs keep both model snapshots after defaults or overrides change', t => {
  const { repo } = setup(t);
  repo.saveModelDefaults({ expectedVersion: 1, execute: pair(), review: pair('model-b', 'low') });
  const input = { ontologyId: 'ops', requestId: 'frozen' },
    run = repo.createRun(input);
  repo.saveModelDefaults({
    expectedVersion: 2,
    execute: pair('model-b'),
    review: pair('model-a', 'ultra'),
  });
  repo.saveDefinition({
    expectedVersion: 1,
    expectedDefaultsVersion: 3,
    modelOverrides: { execute: pair('model-a', 'high'), review: null },
  });
  assert.deepEqual(modelForRun(repo.createRun(input)), pair());
  assert.equal(repo.createRun(input).id, run.id);
  repo.updateRun(run.id, { status: 'running' });
  repo.updateRun(run.id, { status: 'interrupted' });
  repo.updateRun(run.id, { status: 'queued' });
  assert.deepEqual(modelForRun(repo.getRun(run.id), 'review'), pair('model-b', 'low'));
  assert.deepEqual(
    modelForRun(repo.createRun({ ontologyId: 'ops', requestId: 'new' })),
    pair('model-a', 'high')
  );
  assert.deepEqual(
    modelForRun({ definition: { model: 'legacy', effort: 'high' } }, 'review'),
    pair('legacy', 'high')
  );
  assert.deepEqual(modelForRun({ definition: { model: null, effort: null } }), {
    model: null,
    effort: null,
  });
});
test('settings service rejects unavailable pairs and stale overrides without changing saved configuration', async t => {
  const { repo } = setup(t),
    service = new AgentModelService(repo, { loadCatalog: async () => catalog });
  const before = service.settings();
  await assert.rejects(
    service.saveDefaults({ expectedVersion: 1, execute: pair('model-b', 'ultra'), review: pair() }),
    /不支持/
  );
  assert.deepEqual(service.settings(), before);
  await service.saveDefaults({ expectedVersion: 1, execute: pair(), review: pair('model-b') });
  await assert.rejects(
    service.saveOverrides({
      agentId: 'ontology-manager',
      expectedVersion: 1,
      expectedDefaultsVersion: 1,
      modelOverrides: { execute: pair(), review: null },
    }),
    /默认模型配置已更新/
  );
  assert.equal(repo.definition().version, 1);
  await assert.rejects(
    service.saveDefinition({ expectedVersion: 1, model: 'missing', effort: 'max' }),
    /不可用/
  );
  await service.saveDefinition({ expectedVersion: 1, goal: '保留工作职责' });
  assert.equal(repo.definition().goal, '保留工作职责');
  assert.equal(repo.definition().modelConfiguration.review.source, 'default');
  await service.saveDefinition({ expectedVersion: 2, model: 'model-a', effort: 'high' });
  assert.equal(repo.definition().modelConfiguration.review.effort, 'high');
  assert.equal(repo.definition().modelConfiguration.review.source, 'override');
});
test('catalog cache coalesces reads and failed refresh never returns stale availability', async t => {
  const { repo } = setup(t);
  let calls = 0,
    fail = false;
  const service = new AgentModelService(repo, {
    loadCatalog: async () => {
      calls++;
      if (fail) throw Error('离线');
      return catalog;
    },
  });
  await Promise.all([service.catalog(), service.catalog()]);
  assert.equal(calls, 1);
  await service.catalog();
  assert.equal(calls, 1);
  fail = true;
  await assert.rejects(service.catalog({ refresh: true }), /离线/);
  await assert.rejects(
    service.saveDefaults({ expectedVersion: 1, execute: pair(), review: pair() }),
    /离线/
  );
  assert.equal(repo.modelDefaults().version, 1);
  fail = false;
  await service.catalog();
  assert.equal(calls, 4);
});
test('catalog reads all pages, excludes account data and does not start model work', async () => {
  const methods = [];
  let closed = false;
  const rpc = {
    initialize: async () => {},
    close: async () => {
      closed = true;
    },
    request: async (method, params) => {
      methods.push(method);
      if (method === 'account/read')
        return { account: { type: 'chatgpt', email: 'private@example.invalid' } };
      if (method === 'model/list')
        return params.cursor
          ? { data: [{ id: 'model-b', supportedReasoningEfforts: [{ reasoningEffort: 'low' }] }] }
          : {
              data: [{ id: 'model-a', supportedReasoningEfforts: [{ reasoningEffort: 'max' }] }],
              nextCursor: 'page-2',
            };
      throw Error('unexpected inference');
    },
  };
  const result = await readModelCatalog({ rpcFactory: () => rpc });
  assert.deepEqual(
    result.models.map(item => item.id),
    ['model-a', 'model-b']
  );
  assert.ok(closed);
  assert.deepEqual(methods, ['account/read', 'model/list', 'model/list']);
  assert.doesNotMatch(JSON.stringify(result), /private@example/);
});
test('execution connection receives the selected role and checks paginated availability', async () => {
  const calls = [],
    run = {
      definition: { modelConfiguration: { execute: pair(), review: pair('model-b', 'low') } },
    };
  const rpc = {
    initialize: async () => {},
    request: async (method, params) => {
      calls.push({ method, params });
      if (method === 'account/read') return { account: { type: 'chatgpt' } };
      if (method === 'model/list')
        return params.cursor
          ? { data: [{ id: 'model-b', supportedReasoningEfforts: [{ reasoningEffort: 'low' }] }] }
          : { data: [], nextCursor: 'second' };
      if (method === 'config/read') return { config: {} };
      if (method === 'thread/start')
        return { thread: { id: 'review-thread' }, model: params.model };
      throw Error(method);
    },
  };
  const connection = await openCodexThread(rpc, { ...modelForRun(run, 'review') });
  assert.equal(connection.model, 'model-b');
  assert.equal(connection.effort, 'low');
  assert.equal(calls.find(call => call.method === 'thread/start').params.model, 'model-b');
  await openOntologyThread(rpc, {
    title: '成果审查',
    ephemeral: false,
    ...modelForRun(run, 'review'),
  });
  assert.ok(
    calls
      .filter(call => call.method === 'thread/start')
      .every(call => call.params.ephemeral === true)
  );
  assert.ok(
    !calls.some(call => call.method === 'thread/name/set' || call.method === 'thread/resume')
  );
  await assert.rejects(openOntologyThread(rpc, { threadId: 'old-visible-thread' }), /当前连接/);
});
test('replay receipts are idempotent, isolated from executable runs and scoped to the current ontology epoch', t => {
  const { store, repo } = setup(t);
  const receipt = {
    runId: '00000000-0000-4000-8000-000000000001',
    ontologyId: 'ops',
    title: '承接页 · 提炼',
    createdAt: '2026-11-21T10:00:00.000Z',
    expectedEpoch: 0,
    body: '## 一轮审查\n\n<script>test</script>',
  };
  const saved = repo.saveReplay(receipt);
  assert.deepEqual(repo.saveReplay(receipt), saved);
  assert.throws(() => repo.saveReplay({ ...receipt, body: '另一份内容' }), /另一份/);
  const replay = repo.getReplay(saved.id);
  assert.equal(replay.body, receipt.body);
  assert.equal(repo.listReplays('ops').length, 1);
  assert.equal(repo.listRuns().length, 0);
  assert.throws(() => repo.getRun(saved.id), /任务不存在/);
  const detail = agentView(
    {
      ontology: 'ops',
      agentTab: 'runs',
      id: saved.id,
      agentDetail: { ...replay, history: replayHistory(replay) },
      data: {
        agent: repo.definition(),
        records: store.snapshot.records,
        runs: [],
        replays: repo.listReplays('ops'),
      },
    },
    ui
  );
  assert.match(detail, /隔离回放 · 只读/);
  assert.doesNotMatch(detail, /<script>|agent-continue|agent-stop|agent-review"/);
  store.publish(store.snapshot.records.map(item => ({ ...item, epoch: 1 })));
  assert.deepEqual(repo.listReplays('ops'), []);
  assert.throws(() => repo.getReplay(saved.id), /不存在/);
  assert.throws(() => repo.saveReplay(receipt), /重置/);
});
test('background session details include early executor messages, independent reviews and unassigned historical text', t => {
  const { store, repo } = setup(t),
    base = repo.createRun({ ontologyId: 'ops' });
  for (let i = 0; i < 201; i++) repo.log(base.id, 'tool', '读取资料');
  repo.log(base.id, 'message', '早期执行消息', { threadId: 'exec' });
  repo.log(base.id, 'message', '历史消息');
  repo.log(base.id, 'message', '独立审查消息', { threadId: 'review' });
  const run = {
    ...base,
    threadId: 'exec',
    priorExecutions: [{ threadId: 'older' }],
    qualityReview: { threadId: 'review', summary: '依据充分', verdict: 'passed' },
    messages: repo.messages(base.id),
    configVersion: 1,
  };
  assert.equal(repo.events(base.id).length, 200);
  assert.equal(run.messages.length, 3);
  const history = detailHistory(repo, run, { tokenUsage: repo.tokens.summary(run), changes: [] });
  assert.equal(history.calls.length, 3);
  assert.equal(history.calls.find(c => c.thread === 'exec').messages[0].text, '早期执行消息');
  assert.equal(history.calls.find(c => c.thread === 'review').messages[0].text, '独立审查消息');
  assert.equal(history.calls.find(c => c.thread === 'review').review.summary, '依据充分');
  assert.equal(history.unassigned[0].text, '历史消息');
});
test('Agent navigation has one child, model settings is only on list tab and historical run URLs still open records', () => {
  assert.deepEqual(workbenchModules.find(item => item.id === 'agents').sections, [
    ['agents', 'Agent 管理'],
  ]);
  const config = {
      id: 'ontology-manager',
      name: '本体管理 Agent',
      enabled: true,
      goal: '已确认职责',
      scope: { ontologyIds: [], sourceIds: [] },
      triggers: {},
    },
    state = { data: { agent: config, records: [], runs: [] }, agentTab: 'list' };
  const list = agentView(state, ui),
    runs = agentView({ ...state, agentTab: 'runs' }, ui);
  assert.match(list, /data-action="agent-model-open"/);
  assert.doesNotMatch(runs, /data-action="agent-model-open"/);
  assert.match(runs, /还没有执行记录/);
  assert.doesNotMatch(agentSettings(config, [], [], ui), /name="(model|effort)"/);
  assert.match(list, /data-action="agent-detail"/);
  assert.match(list, /data-action="agent-launch"/);
  assert.doesNotMatch(
    list,
    /运行一次|data-action="agent-settings"|data-action="agent-model-override"/
  );
  assert.doesNotMatch(runs, /data-action="agent-launch"/);
  assert.ok(list.indexOf('data-action="agent-model-open"') > list.indexOf('list-toolbar'));
  const legacy = resolveWorkbenchRoute('#view=agents&id=old-run');
  normalizeWorkspaceRoute(legacy, new URLSearchParams('view=agents&id=old-run'));
  assert.equal(legacy.agentTab, 'runs');
  const models = resolveWorkbenchRoute('#module=agents&view=agents&agentPage=models&agentTab=list');
  assert.equal(models.navSection, 'agents');
  assert.equal(pairSupported(catalog, pair('model-b', 'ultra')), false);
  const snapshot = { defaults: { execute: pair(), review: pair(), version: 1 }, agents: [] };
  assert.match(
    modelSettingsView({
      snapshot,
      draft: { version: 1, values: { execute: pair(), review: pair() } },
      catalog,
    }),
    /排队及继续执行的任务保留启动时的配置/
  );
});

test('custom local model providers aggregate into catalog, group UI options, and route threads cleanly', async t => {
  t.after(() => configureCodexProviders([]));
  const providers = configureCodexProviders([
    {
      id: 'local-gateway',
      label: '本地网关',
      codexHome: '/tmp/luli-custom-codex-home',
      modelProvider: 'custom_gateway',
      authMode: 'custom',
      modelPrefix: 'gw/',
      defaultEfforts: ['low', 'medium', 'high', 'xhigh'],
    },
  ]);
  assert.equal(providers.length, 2);
  assert.equal(resolveCodexProvider('gw/demo-fast').id, 'local-gateway');
  assert.equal(resolveCodexProvider('gpt-default').id, 'chatgpt');

  const seenHomes = [];
  const merged = await readModelCatalog({
    providers,
    rpcFactory: ({ codexHome }) => {
      seenHomes.push(codexHome || null);
      return {
        initialize: async () => {},
        close: async () => {},
        request: async method => {
          if (method === 'account/read') {
            return codexHome ? { account: null } : { account: { type: 'chatgpt' } };
          }
          if (method === 'model/list') {
            return codexHome
              ? {
                  data: [
                    {
                      id: 'gw/demo-fast',
                      displayName: '[本地网关] Demo Fast',
                      supportedReasoningEfforts: [],
                    },
                  ],
                }
              : {
                  data: [
                    {
                      id: 'gpt-default',
                      displayName: 'gpt-default',
                      supportedReasoningEfforts: [{ reasoningEffort: 'high' }],
                    },
                  ],
                };
          }
          throw Error(method);
        },
      };
    },
  });
  assert.deepEqual(seenHomes, [null, '/tmp/luli-custom-codex-home']);
  assert.equal(merged.provider, 'multi');
  assert.deepEqual(
    merged.models.map(item => [item.id, item.providerLabel, item.efforts]),
    [
      ['gpt-default', 'ChatGPT 订阅', ['high']],
      ['gw/demo-fast', '本地网关', ['low', 'medium', 'high', 'xhigh']],
    ]
  );

  // Partial failure: if the custom provider is offline, ChatGPT models still remain usable.
  const partial = await readModelCatalog({
    providers,
    rpcFactory: ({ codexHome }) => ({
      initialize: async () => {
        if (codexHome) throw Error('offline');
      },
      close: async () => {},
      request: async method => {
        if (method === 'account/read') return { account: { type: 'chatgpt' } };
        if (method === 'model/list')
          return {
            data: [{ id: 'gpt-default', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }],
          };
        throw Error(method);
      },
    }),
  });
  assert.equal(partial.models.length, 1);
  assert.equal(partial.warnings.length, 1);

  // Custom provider thread skips ChatGPT forced_login_method and applies configured provider.
  let boundProvider = null;
  let threadParams = null;
  const customRpc = {
    configureProvider: p => {
      boundProvider = p;
    },
    initialize: async () => {},
    request: async (method, params) => {
      if (method === 'account/read')
        throw Error('custom provider should not require chatgpt account');
      if (method === 'model/list')
        return { data: [{ id: 'gw/demo-fast', supportedReasoningEfforts: [] }] };
      if (method === 'config/read') return { config: {} };
      if (method === 'skills/list') return { data: [] };
      if (method === 'thread/start') {
        threadParams = params;
        return { thread: { id: 'custom-thread-1' }, model: params.model };
      }
      throw Error(method);
    },
  };
  const opened = await openCodexThread(customRpc, { model: 'gw/demo-fast', effort: 'high' });
  assert.equal(boundProvider?.codexHome, '/tmp/luli-custom-codex-home');
  assert.equal(opened.model, 'gw/demo-fast');
  assert.equal(opened.effort, 'high');
  assert.equal(threadParams.modelProvider, 'custom_gateway');
  assert.equal(threadParams.config.forced_login_method, undefined);

  // UI groups multi-provider models with optgroups and displays active sources.
  const snapshot = {
    defaults: {
      execute: pair('gw/demo-fast', 'high'),
      review: pair('gpt-default', 'high'),
      version: 3,
    },
    agents: [],
  };
  const settingsHtml = modelSettingsView({
    snapshot,
    draft: {
      version: 3,
      values: { execute: snapshot.defaults.execute, review: snapshot.defaults.review },
    },
    catalog: merged,
  });
  assert.match(settingsHtml, /已接入来源：ChatGPT 订阅、本地网关/);
  assert.match(settingsHtml, /<optgroup label="ChatGPT 订阅">/);
  assert.match(settingsHtml, /<optgroup label="本地网关">/);
  assert.match(settingsHtml, /\[本地网关\] Demo Fast/);

  const inputsHtml = agentModelInputs(
    'override',
    { model: 'gw/demo-fast', effort: 'high' },
    snapshot.defaults,
    merged
  );
  assert.match(inputsHtml, /<optgroup label="本地网关">/);
  assert.match(inputsHtml, /value="gw\/demo-fast" selected/);
});

const isolated = {
  id: 'gateway',
  authMode: 'custom',
  modelPrefix: 'gw/',
  modelProvider: 'local_gateway',
  codexHome: '/tmp/luli-isolated-gateway',
  label: '指定模型服务',
};

test('指定服务独占模型目录和连接，不探测个人账号，缺失或错误配置不回退', async t => {
  t.after(() => configureCodexProviders([]));
  const [personal] = configureCodexProviders([]);
  const only = { only: isolated.id };
  for (const invalid of [
    [],
    [{ ...isolated, enabled: false }],
    [{ ...isolated, modelPrefix: '' }],
    [{ ...isolated, authMode: 'chatgpt' }],
  ]) {
    assert.throws(() => configureCodexProviders(invalid, only), /唯一模型服务/);
  }
  const [provider] = configureCodexProviders([isolated], only);
  const calls = [];
  const rpc = {
    configureProvider(value) {
      assert.equal(value, provider);
    },
    initialize: async () => calls.push('init'),
    close: async () => {},
    request: async (method, params) => {
      calls.push(method);
      if (method === 'model/list')
        return { data: [{ id: 'gw/extract' }, { id: 'gw/check' }, { id: 'personal' }] };
      if (method === 'thread/start') {
        assert.equal(params.modelProvider, 'local_gateway');
        return { thread: { id: 'test' }, model: params.model };
      }
      if (method === 'config/read') return { config: {} };
      throw Error(method);
    },
  };
  for (const options of [{ model: 'personal' }, {}, { model: 'gw/check', provider: personal }]) {
    await assert.rejects(openCodexThread(rpc, options), /模型服务/);
  }
  assert.deepEqual(calls, []);
  const data = await readModelCatalog({
    providers: [personal],
    rpcFactory: ({ codexHome }) => {
      assert.equal(codexHome, isolated.codexHome);
      return rpc;
    },
  });
  assert.equal(data.exclusive, true);
  assert.deepEqual(
    data.models.map(m => m.id),
    ['gw/extract', 'gw/check']
  );
  assert.equal((await openOntologyThread(rpc, pair('gw/check', 'high'))).model, 'gw/check');
  await assert.rejects(openOntologyThread(rpc, pair('gw/missing', 'high')), /不可用/);
  assert.equal(calls.includes('account/read'), false);
  assert.equal(calls.filter(c => c === 'thread/start').length, 1);
});

test('旧任务切换到唯一服务后保留原记录、已获准角色、候选和审查进度，重复排队不跟随新默认值', t => {
  t.after(() => configureCodexProviders([]));
  const { repo, store } = setup(t);
  const run = repo.createRun({ ontologyId: 'ops', requestId: 'old-failed' });
  repo.updateRun(run.id, {
    status: 'failed',
    error: '旧账号未登录',
    attempt: 4,
    reviewChunkProgress: { done: 3 },
    changes: [{ proposalId: 'p1' }],
  });
  repo.saveModelDefaults({
    expectedVersion: 1,
    execute: pair('gw/extract', 'high'),
    review: pair('gw/check', 'high'),
  });
  const waiting = repo.createRun({ ontologyId: 'ops', requestId: 'old-queued' });
  repo.updateRun(waiting.id, {
    definition: { model: 'gw/special', effort: 'low', reviewModel: 'old', reviewEffort: 'high' },
  });
  configureCodexProviders([isolated], { only: isolated.id });
  const resumed = repo.updateRun(run.id, { status: 'queued', attempt: 5 });
  assert.deepEqual(resumed.definition, run.definition);
  assert.deepEqual(modelForRun(resumed), pair('gw/extract', 'high'));
  assert.deepEqual(modelForRun(resumed, 'review'), pair('gw/check', 'high'));
  assert.equal(resumed.providerMigration.attempt, 5);
  assert.equal(resumed.reviewChunkProgress.done, 3);
  assert.equal(resumed.changes[0].proposalId, 'p1');
  const mixed = repo.prepareQueuedModels(repo.getRun(waiting.id));
  assert.equal(modelForRun(mixed).model, 'gw/special');
  assert.equal(modelForRun(mixed, 'review').model, 'gw/check');
  repo.saveModelDefaults({ expectedVersion: 2, execute: pair('gw/new'), review: pair('gw/other') });
  repo.updateRun(run.id, { status: 'running' });
  repo.updateRun(run.id, { status: 'interrupted' });
  const again = repo.updateRun(run.id, { status: 'queued' });
  assert.deepEqual(again.providerMigration, resumed.providerMigration);
  assert.equal(
    store.db
      .prepare("SELECT count(*) n FROM agent_run_events WHERE run_id=? AND type='model-migration'")
      .get(run.id).n,
    1
  );
});
