import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { fork, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import {
  sources,
  claimId,
  objectId,
  claimTitle,
  newText,
  caveat,
} from '../../test/fixtures/paper-lantern/materials.mjs';
import { startDataService } from '../../src/materials/store/data-service.mjs';

const code = resolve(import.meta.dirname, '../..');
const { chromium } = await import(
  process.env.LULI_PLAYWRIGHT_PATH
    ? pathToFileURL(process.env.LULI_PLAYWRIGHT_PATH).href
    : 'playwright'
);
const dataDir = mkdtempSync(join(tmpdir(), 'luli-evidence-case-')),
  materials = join(dataDir, 'sources'),
  workbench = join(dataDir, 'workbench');
const isolatedEnv = { PATH: process.env.PATH, HOME: dataDir, TMPDIR: tmpdir() };
const date = '2026-11-11T00:00:00Z';
const service = await startDataService({ root: materials, codeRoot: code, automatic: false });
const materialUrl = 'http://127.0.0.1:' + service.port;
const configFile = join(dataDir, 'local.config.json');
writeFileSync(
  configFile,
  JSON.stringify({ dataRoot: workbench, dataService: { root: materials, url: materialUrl } }),
  { mode: 0o600 }
);
let app, client, browser, mcpReader, base, nonce;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function bounded(promise, millis, description) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('Timeout ' + description)), millis);
      timer.unref();
    }),
  ]).finally(() => clearTimeout(timer));
}
async function stopped(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const done = once(child, 'exit');
  child.kill('SIGTERM');
  await bounded(done, 7000, 'isolated process exit');
}
function save(spec, text = spec.text, at = date, additionalBlocks = []) {
  const source = {
    id: spec.id,
    kind: spec.kind,
    title: spec.name,
    capturedAt: at,
    url: 'https://example.larkoffice.com/docx/fixture-' + spec.id,
  };
  const block = {
    id: spec.block,
    type: spec.type,
    text,
    ...(spec.kind === 'chat' ? { messageId: spec.block, createdAt: '2026-11-04T03:00:00Z' } : {}),
  };
  const blocks = [block, ...additionalBlocks];
  if (spec.kind === 'chat')
    blocks.push({
      id: 'chat-msg-out',
      type: 'message',
      messageId: 'chat-msg-out',
      createdAt: '2026-11-09T03:00:00Z',
      text: caveat,
    });
  const rawSource = {
    ...source,
    ...(spec.kind === 'chat'
      ? { coverage: { actualWindow: { from: '2026-11-01T00:00:00Z', to: '2026-11-11T00:00:00Z' } } }
      : {}),
  };
  return service.store.saveSource(source, { source: rawSource, blocks, media: [], people: [] });
}
async function http(path, input) {
  const res = await fetch(
    base + path,
    input === undefined
      ? { signal: AbortSignal.timeout(12000) }
      : {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Luli-Session': nonce || '',
            Origin: base,
          },
          body: JSON.stringify(input),
          signal: AbortSignal.timeout(18000),
        }
  );
  const value = await res.json();
  if (!res.ok) throw Error(res.status + ' ' + path + ' ' + (value.error || 'unknown'));
  return value;
}
async function startApp() {
  const child = fork(join(code, 'server.mjs'), [], {
    cwd: code,
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    env: {
      ...isolatedEnv,
      PORT: '0',
      LULI_CONFIG_FILE: configFile,
      LULI_DATA_ROOT: workbench,
      LULI_MATERIAL_ROOT: materials,
      LULI_DATA_SERVICE_URL: materialUrl,
      LULI_AUTOMATION_DISABLED: '1',
      LULI_CODEX_BIN: join(code, 'test/fixtures/paper-lantern/model.mjs'),
    },
  });
  let diag = '';
  child.stderr.on('data', chunk => {
    diag = (diag + chunk).slice(-2000);
  });
  app = child;
  const address = await bounded(
    Promise.race([
      once(child, 'message').then(([msg]) => msg.port),
      once(child, 'exit').then(([status]) => {
        throw Error('workbench exited ' + status + ' ' + diag);
      }),
    ]),
    12000,
    'workbench start'
  );
  base = 'http://127.0.0.1:' + address;
  const state = await http('/api/bootstrap?ontology=ops');
  nonce = state.session;
  return state;
}
function mcp() {
  client = spawn(process.execPath, [join(code, 'mcp-server.mjs')], {
    cwd: code,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...isolatedEnv, LULI_WORKBENCH_PORT: new URL(base).port },
  });
  client.stderr.resume();
  let counter = 0;
  const pending = new Map();
  mcpReader = createInterface({ input: client.stdout });
  mcpReader.on('line', line => {
    const msg = JSON.parse(line),
      item = pending.get(msg.id);
    if (!item) return;
    pending.delete(msg.id);
    if (msg.error) item.reject(Error(msg.error.message));
    else item.resolve(msg.result);
  });
  function rpc(method, params) {
    const id = ++counter;
    const result = new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      client.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
    return bounded(result, 8000, method);
  }
  return {
    rpc,
    async call(name, args) {
      const v = await rpc('tools/call', { name, arguments: args });
      const out = JSON.parse(v.content[0].text);
      assert.ok(!v.isError, name + ' ' + (out.error || ''));
      return out;
    },
  };
}
try {
  service.registry.setPolicy({
    kind: 'chat',
    version: 1,
    patch: { range: { from: '2026-11-01T00:00:00Z', to: '2026-11-11T00:00:00Z' } },
  });
  const first = new Map();
  for (const spec of sources) {
    first.set(spec.id, save(spec).snapshotId);
    service.registry.setSource({ id: spec.id, version: 0, role: 'current' }, { actor: 'human' });
  }
  const boot = await startApp();
  if (!boot.records.some(r => r.id === 'ops' && r.kind === 'ontology'))
    await http('/api/command', {
      action: 'upsert',
      operationId: randomUUID(),
      expectedGeneration: boot.publication.generation,
      record: {
        id: 'ops',
        kind: 'ontology',
        name: '纸灯展资料验收',
        body: '按选定的原文核对本届纸灯展。',
        constructionMode: 'manual',
      },
    });
  assert.equal((await http('/api/projects')).items.length, 0);
  const catalogPage = await http('/api/ontology/materials?ontology=ops&records=all');
  const ids = sources.map(s => s.id + '~' + first.get(s.id));
  const list = await http('/api/ontology/materials/resolve?ontology=ops', { ids });
  assert.deepEqual(list.items, catalogPage.items);
  const chosen = sources.map(spec => {
    const r = list.items.find(
      item => item.sourceId === spec.id && item.snapshotId === first.get(spec.id)
    );
    assert.ok(r?.eligible, spec.id);
    return {
      sourceId: r.sourceId,
      snapshotId: r.snapshotId,
      versionToken: r.versionToken,
      ...(spec.kind === 'chat'
        ? { range: { from: '2026-11-03T00:00:00Z', to: '2026-11-05T00:00:00Z' } }
        : {}),
    };
  });
  const input = {
    ontologyId: 'ops',
    taskType: 'extract',
    requestId: randomUUID(),
    expectedGeneration: list.generation,
    confirmSourceScope: true,
    // The claim combines evidence from all three sources in one extraction task.
    concurrencyMode: 'single',
    materialSelection: chosen,
    instruction: '核对本届纸灯展首轮验收的范围、标牌和登记情况。',
  };
  const queued = await http('/api/agent/run', input);
  assert.equal((await http('/api/agent/run', input)).id, queued.id);
  console.log('三份资料按版本入选，同一次提交得到同一任务。');
  let run;
  const until = Date.now() + 35000;
  do {
    run = await http('/api/agent/run?id=' + queued.id);
    if (!['queued', 'reading', 'running'].includes(run.status)) break;
    await sleep(150);
  } while (Date.now() < until);
  assert.equal(
    run.status,
    'completed',
    JSON.stringify({
      status: run.status,
      phase: run.phase,
      error: run.error,
      review: run.qualityReview?.summary,
      summary: run.summary,
      gaps: run.gaps,
    })
  );
  assert.equal(run.qualityReview.verdict, 'passed');
  assert.ok(run.qualityReview.threadId.startsWith('fixture-review-'));
  assert.ok(run.threadId.startsWith('fixture-extract-'));
  assert.notEqual(run.threadId, run.qualityReview.threadId);
  assert.ok(run.sourceVersions.find(v => v.id === 'chat').blockIds.every(b => b === 'chat-msg-in'));
  assert.ok(
    run.qualityReview.verificationByRecord &&
      JSON.stringify(run.qualityReview.verificationByRecord).includes(claimId)
  );
  const before = await http('/api/bootstrap?ontology=ops');
  assert.ok(!before.records.some(r => r.id === claimId));
  const ready = await http('/api/ontology/review?ontology=ops');
  const group = ready.items.find(row => row.recordIds.includes(claimId));
  assert.ok(group, 'reviewed candidate ready without adoption');
  const admit = {
    action: 'publishReviewed',
    ontologyId: 'ops',
    operationId: randomUUID(),
    expectedGeneration: ready.generation,
    proposals: [{ id: group.id, expectedHash: group.expectedHash, recordIds: group.recordIds }],
  };
  await http('/api/command', admit);
  const generation = (await http('/api/bootstrap?ontology=ops')).publication.generation;
  await http('/api/command', admit);
  assert.equal((await http('/api/bootstrap?ontology=ops')).publication.generation, generation);
  const detail = await http('/api/record?id=' + claimId);
  assert.equal(detail.record.name, claimTitle);
  assert.equal(detail.record.objectId, objectId);
  assert.equal(detail.record.evidence.length, 3);
  assert.deepEqual(
    detail.record.evidence.map(e => e.snapshotId).sort(),
    [...first.values()].sort()
  );
  console.log('独立审查通过，人工采纳前查不到该条知识，重复采纳保留同一版本。');
  const second = save(sources[0], newText, '2026-11-12T02:00:00Z', [
    {
      id: 'acceptance-table',
      type: 'html5',
      text: '入口检查结果',
      visibleText: '入口检查结果',
      renderState: 'data',
      literalData: [{ value: [{ 入口: '东入口', 已验收: false, 已登记: true, 数量: 0 }] }],
    },
  ]).snapshotId;
  assert.notEqual(second, first.get('doc'));
  await stopped(app);
  await startApp();
  const record = (await http('/api/record?id=' + claimId)).record;
  assert.equal(record.evidence.find(e => e.sourceId === 'doc').snapshotId, first.get('doc'));
  for (const spec of sources) {
    const query = new URLSearchParams({
      id: spec.id,
      snapshotId: first.get(spec.id),
      section: 'body',
      blockId: spec.block,
      usage: 'all',
    });
    const result = await http('/materials/api/library/material?' + query);
    assert.equal(result.originalText, spec.text);
  }
  const latest = await http(
    '/materials/api/library/material?' +
      new URLSearchParams({
        id: 'doc',
        snapshotId: second,
        blockId: sources[0].block,
        section: 'body',
        usage: 'all',
      })
  );
  assert.equal(latest.originalText, newText);
  const tools = mcp();
  await tools.rpc('initialize', {
    protocolVersion: '2025-11-25',
    clientInfo: { name: 'fixture-trace', version: '1' },
    capabilities: {},
  });
  let text = '',
    offset = 0;
  do {
    const p = await tools.call('read_ontology_record', { ontologyId: 'ops', id: claimId, offset });
    text += p.jsonFragment;
    offset = p.nextOffset;
  } while (offset !== null);
  assert.deepEqual(JSON.parse(text).evidence, record.evidence);
  const original = await tools.call('read_ontology_source', {
    ontologyId: 'ops',
    sourceId: 'doc',
    snapshotId: first.get('doc'),
    section: 'body',
  });
  assert.ok(JSON.stringify(original.items).includes(sources[0].text));
  assert.ok(!JSON.stringify(original.items).includes(newText));
  console.log('重启后，三处原文与外部工具读取的依据一致，新版文档可单独阅读。');
  browser = await chromium.launch({
    channel: process.env.LULI_BROWSER_CHANNEL,
    headless: true,
    args: ['--disable-background-networking'],
  });
  const page = await browser.newPage({ viewport: { width: 1360, height: 880 } });
  page.setDefaultTimeout(9000);
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    return url.origin === base || ['data:', 'blob:'].includes(url.protocol)
      ? route.continue()
      : route.abort();
  });
  await page.goto(
    base + '/#module=ontology&view=library&subview=list&claimStatus=all&ontology=ops'
  );
  const row = page.locator('tr').filter({ hasText: claimTitle });
  const evidence = row.locator('[data-action="evidence"][data-source="doc"]');
  await evidence.waitFor();
  await evidence.click();
  await page.getByRole('heading', { name: sources[0].name, exact: true }).waitFor();
  const active = page.locator('[data-block="' + sources[0].block + '"].is-target');
  await active.waitFor();
  assert.ok((await active.innerText()).includes(sources[0].text));
  assert.ok(!(await active.innerText()).includes(newText));
  const route = new URLSearchParams(new URL(page.url()).hash.slice(1));
  assert.equal(route.get('module'), 'materials');
  assert.equal(route.get('snapshotId'), first.get('doc'));
  assert.equal(route.get('blockId'), sources[0].block);
  await page.goBack();
  await row.waitFor();
  const title = row.getByRole('button', { name: claimTitle, exact: true });
  for (const spec of sources.slice(1)) {
    await title.click();
    const citation = page.locator('.evidence-row').filter({ hasText: spec.text });
    await citation.getByRole('button', { name: '查看依据' }).click();
    const target = page.locator(`[data-block="${spec.block}"].is-target`);
    await target.waitFor();
    assert.ok((await target.innerText()).includes(spec.text));
    assert.equal(
      new URLSearchParams(new URL(page.url()).hash.slice(1)).get('snapshotId'),
      first.get(spec.id)
    );
    await page.goBack();
    await row.waitFor();
  }
  await page.goto(base + '/#module=materials&view=material&id=doc&usage=all&tab=content');
  await page.getByText(newText, { exact: true }).first().waitFor();
  const checklist = page
    .getByRole('row')
    .filter({ has: page.getByRole('cell', { name: '东入口', exact: true }) });
  await checklist.waitFor();
  assert.deepEqual(await checklist.getByRole('cell').allTextContents(), [
    '东入口',
    'false',
    'true',
    '0',
  ]);
  await page.goto(base + '/#module=projects&view=projects');
  await page.getByText('还没有项目。新建项目后，就可以记录进展。', { exact: true }).waitFor();
  console.log(
    '浏览器逐条定位了引用时的文档、会议和群聊，返回后仍在知识列表。资料库显示新版方形标牌，项目列表为空。'
  );
} finally {
  if (browser) await browser.close();
  if (client) {
    mcpReader.close();
    await stopped(client);
  }
  if (app) await stopped(app);
  await service.close();
}
