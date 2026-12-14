// Browser acceptance always owns an isolated data root. It never connects to a user's running library.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { KnowledgeStore } from '../../src/workbench/knowledge/knowledge-store.mjs';
import { AgentRepository } from '../../src/workbench/agents/agent-store.mjs';
import { SourceRegistry } from '../../src/materials/store/source-registry.mjs';
import { PeopleStore } from '../../src/people/people-store.mjs';
import { verifyAgentRunHistory } from './lib/verify-agent-run-history.mjs';
import { verifySearchInput } from './lib/verify-search-input.mjs';

const { chromium } = await import(
  process.env.LULI_PLAYWRIGHT_PATH
    ? pathToFileURL(process.env.LULI_PLAYWRIGHT_PATH).href
    : 'playwright'
);
const root = mkdtempSync(join(tmpdir(), 'luli-ontology-ui-')),
  output = process.env.LULI_UI_ARTIFACTS || join(root, 'screenshots');
mkdirSync(output, { recursive: true });
const store = new KnowledgeStore(root);
const write = (input, actor = 'human', runId) =>
  store.mutate(
    { ...input, operationId: randomUUID(), expectedGeneration: store.publication().generation },
    { actor, runId }
  );
write({
  action: 'batch',
  records: [
    {
      id: 'ops',
      kind: 'ontology',
      name: '隔离界面验收本体',
      body:
        '# 指南\n\n' +
        Array.from(
          { length: 20 },
          (_, i) => `## 阅读规则 ${i + 1}\n\n${'对象、知识与原文使用同一套引用。'.repeat(20)}\n`
        ).join('\n'),
    },
    { id: 'other', kind: 'ontology', name: '其他本体', body: '# 另一指南' },
  ],
});
write({
  action: 'batch',
  records: [
    {
      id: 'topic',
      kind: 'concept',
      ontologyId: 'ops',
      name: '让价率',
      fields: { category: '指标' },
      aliases: ['让利比例'],
    },
    {
      id: 'topic2',
      kind: 'concept',
      ontologyId: 'ops',
      name: '2026 美国市集 冬季市集 接待 · 长名称用于验证换行与阅读',
      fields: { category: '活动' },
    },
    { id: 'unit', kind: 'orgUnit', ontologyId: 'ops', name: '运营组', fields: {} },
    { id: 'role', kind: 'role', ontologyId: 'ops', name: '运营负责人', fields: {} },
    { id: 'person', kind: 'person', ontologyIds: ['ops'], name: '测试人员', fields: {} },
    {
      id: 'project',
      kind: 'project',
      ontologyId: 'ops',
      name: '历史工作归属',
      objectIds: ['topic'],
      sourceIds: [],
    },
  ],
});
const source = store.saveSource(
    { id: 'source', ontologyId: 'ops', title: '验收原文', kind: 'document' },
    {
      source: { id: 'source', title: '验收原文' },
      blocks: [{ id: 'block', text: '让价率按当前口径计算。', type: 'paragraph' }],
      media: [],
      comments: [],
    }
  ),
  evidence = [
    {
      sourceId: 'source',
      snapshotId: source.snapshotId,
      blockId: 'block',
      quote: '让价率按当前口径计算。',
    },
  ];
new SourceRegistry(store.data).setSource(
  { id: source.id, version: 0, role: 'current' },
  { actor: 'human' }
);
const sharedManualPerson = new PeopleStore(store.data).command(
  { action: 'create', operationId: randomUUID(), name: '共享手工人员', accounts: [] },
  { actor: 'human' }
);
write({
  action: 'batch',
  records: [
    {
      id: 'fact',
      kind: 'claim',
      ontologyId: 'ops',
      objectId: 'topic',
      name: '计算口径',
      text: '让价率按当前口径计算。',
      projectId: 'project',
      evidence,
    },
    {
      id: 'collaboration',
      kind: 'claim',
      ontologyId: 'ops',
      claimType: 'relation',
      fromId: 'person',
      toId: 'topic2',
      relationType: 'related',
      name: '运营复盘确认',
      text: '测试人员在本次运营复盘中确认了活动指标口径。',
    },
    {
      id: 'relation',
      kind: 'claim',
      ontologyId: 'ops',
      claimType: 'relation',
      fromId: 'role',
      toId: 'topic',
      relationType: 'responsible_for',
      name: '负责指标',
      text: '运营负责人负责让价率。',
    },
    {
      id: 'relation2',
      kind: 'claim',
      ontologyId: 'ops',
      claimType: 'relation',
      fromId: 'topic',
      toId: 'topic2',
      relationType: 'related',
      name: '指标用于活动',
      text: '让价率应用于活动。',
    },
    {
      id: 'event-team',
      kind: 'claim',
      ontologyId: 'ops',
      claimType: 'relation',
      fromId: 'topic2',
      toId: 'unit',
      relationType: 'related',
      name: '本次活动与运营组协作',
      text: '本次活动与运营组共同核对招商指标。',
    },
  ],
});
write({
  action: 'upsert',
  record: {
    id: 'ops',
    body: store.snapshot.records.find(r => r.id === 'ops').body + '\n[让价率](knowledge:topic)',
    overview: '# 业务综述\n\n[计算口径](knowledge:fact)\n\n## 运营关系\n\n按当前知识阅读。',
  },
});
const repo = new AgentRepository(store),
  run = repo.createRun({ ontologyId: 'ops', sourceIds: [source.id], refresh: false });
repo.read(run.id, source.id, source.snapshotId, 'block', ['block']);
const proposalId = write(
  { action: 'upsert', record: { id: 'fact', text: '待核对的建议口径', evidence } },
  'agent',
  run.id
).proposalIds[0];
repo.updateRun(run.id, { status: 'stopped' });
const historyRun = repo.saveReplay({
  runId: randomUUID(),
  ontologyId: 'ops',
  expectedEpoch: store.snapshot.records.find(r => r.id === 'ops').epoch || 0,
  title: '执行记录验收',
  createdAt: '2026-11-22T02:00:00Z',
  body: [
    '## 知识提炼 · 测试模型',
    '会话编号 `history-execute`',
    '- 第 1 个模型回合 · 2026-11-22 10:00:00 · 120 秒 · 120 token（输入 100，其中缓存 0，输出 20）',
    '## 独立审查 · 测试模型',
    '会话编号 `history-review`',
    '- 第 1 个模型回合 · 2026-11-22 10:03:00 · 60 秒 · 110 token（输入 100，其中缓存 0，输出 10）',
  ].join('\n'),
});
store.close();
const listener = createServer();
await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
const port = listener.address().port;
await new Promise(resolve => listener.close(resolve));
const base = `http://127.0.0.1:${port}`;
let child, browser;
async function start() {
  child = spawn(process.execPath, ['server.mjs'], {
    cwd: new URL('../..', import.meta.url),
    env: {
      PATH: process.env.PATH,
      HOME: root,
      LULI_CONFIG_FILE: join(root, 'local.config.json'),
      LULI_AUTOMATION_DISABLED: '1',
      LULI_DATA_ROOT: root,
      PORT: String(port),
    },
    stdio: 'ignore',
  });
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(base + '/api/health')).ok) return;
    } catch {}
    await new Promise(r => setTimeout(r, 50));
  }
  throw Error('隔离验收服务未启动');
}
async function stop() {
  if (child && child.exitCode === null) {
    const done = new Promise(resolve => child.once('exit', resolve));
    child.kill('SIGTERM');
    await done;
  }
}
try {
  await start();
  browser = await chromium.launch({ headless: true, channel: process.env.LULI_BROWSER_CHANNEL });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } }),
    errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await verifyAgentRunHistory(browser, base, historyRun.id);
  await verifySearchInput(browser, base);
  const knowledgePage = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  try {
    knowledgePage.on('pageerror', error => errors.push(error.message));
    await knowledgePage.goto(base + '/#module=home&view=home');
    const dashboard = knowledgePage.getByRole('region', { name: '本体知识', exact: true });
    await dashboard.locator('.kb-bar').first().waitFor();
    assert.equal(await dashboard.locator('.kb-numbers strong').first().innerText(), '5');
    assert.equal(await dashboard.locator('.kb-bar').count(), 7);
    const published = dashboard.locator('.kb-column:not(.kb-zero)').first();
    assert.ok(
      (await published.boundingBox()).height > 10,
      '正式页面的安全策略下，实际柱高应反映新增量'
    );
    await dashboard.getByRole('button', { name: '累计入库', exact: true }).click();
    assert.equal(await dashboard.locator('.kb-point').count(), 7);
    await dashboard.getByRole('button', { name: /每日明细/ }).click();
    const details = knowledgePage.getByRole('table', { name: '本体知识每日明细' });
    assert.equal(await details.locator('tbody tr').count(), 7);
    assert.equal(await details.locator('tfoot td').last().innerText(), '5');
    await knowledgePage.getByRole('tab', { name: '工作日报' }).click();
    assert.match(await knowledgePage.locator('.home-report-card').innerText(), /本体知识/);
    await knowledgePage.goto(
      base + '/#module=ontology&view=library&subview=list&claimStatus=all&confirmation=confirmed'
    );
    const search = knowledgePage.locator('#list-filter'),
      sort = knowledgePage.getByLabel('排序', { exact: true });
    const menu = knowledgePage.locator('#knowledge-filters'),
      toggle = menu.locator('summary');
    await search.waitFor();
    assert.equal(
      await knowledgePage.locator('.knowledge-list-row').count(),
      5,
      '旧收藏链接应能看到全部五条知识'
    );
    assert.equal(
      await knowledgePage.locator('#filter-confirmation,[data-action="confirm"]').count(),
      0
    );
    assert.equal(await sort.inputValue(), 'updated');
    for (const width of [1230, 1280, 1440]) {
      await knowledgePage.setViewportSize({ width, height: 900 });
      const searchBox = await search.boundingBox(),
        actionBox = await knowledgePage
          .getByRole('button', { name: '提炼业务知识', exact: true })
          .boundingBox();
      assert.ok(
        Math.abs(searchBox.y + searchBox.height / 2 - actionBox.y - actionBox.height / 2) < 2,
        '搜索和列表操作应同排'
      );
    }
    await search.fill('让利比例');
    await knowledgePage.waitForFunction(
      () => document.querySelector('[aria-label="排序"]')?.value === 'auto'
    );
    assert.equal(await sort.inputValue(), 'auto');
    const fact = knowledgePage
      .locator('tr')
      .filter({ has: knowledgePage.locator('#knowledge-fact') });
    assert.equal(await fact.locator('.result-context mark').innerText(), '让利比例');
    await search.fill('按当前口径');
    assert.equal(await fact.locator('.result-excerpt mark').innerText(), '按当前口径');
    await sort.selectOption('name');
    await knowledgePage.reload();
    assert.equal(await sort.inputValue(), 'name');
    assert.equal(await search.inputValue(), '按当前口径');
    await toggle.click();
    const type = menu.getByLabel('知识类型');
    assert.equal(await menu.locator('select').count(), 2);
    await type.selectOption('relation');
    await knowledgePage.locator('.knowledge-list-row').first().waitFor({ state: 'detached' });
    assert.ok(await menu.evaluate(el => el.open));
    assert.equal(await knowledgePage.locator('.knowledge-list-row').count(), 0);
    await type.selectOption('fact');
    await fact.waitFor();
    assert.ok(await fact.isVisible());
    await type.press('Escape');
    assert.ok(await toggle.evaluate(el => el === document.activeElement && !el.parentElement.open));
    assert.match(await toggle.innerText(), /事实与规则/);
    await toggle.click();
    await search.click();
    assert.equal(await menu.evaluate(el => el.open), false);
    let searchIcon;
    for (const [view, input] of [
      ['library&subview=list', '#list-filter'],
      ['library&subview=explore', '#list-filter'],
      ['graph', '#graph-search'],
    ]) {
      await knowledgePage.goto('about:blank');
      const isGraph = view === 'graph',
        isList = view === 'library&subview=list';
      await knowledgePage.goto(
        base + '/#module=ontology&view=' + view + (isList ? '&claimStatus=all' : '')
      );
      const field = knowledgePage.locator(input),
        toolbar = knowledgePage.locator('.knowledge-toolbar');
      await field.waitFor();
      const icon = await field
        .locator('..')
        .locator('svg')
        .evaluate(el => el.outerHTML);
      if (searchIcon) assert.equal(icon, searchIcon);
      else searchIcon = icon;
      const options = ['最近更新', isList ? '引用次数' : '知识条数', '名称（拼音）'];
      if (isGraph) assert.equal(await sort.count(), 0);
      else {
        assert.deepEqual(await sort.locator('option').allTextContents(), options);
        await sort.selectOption('count');
        await knowledgePage.reload();
        assert.equal(await sort.inputValue(), 'count');
        const labels = knowledgePage.locator(
          isList ? '.knowledge-list-row td:last-child .row-summary' : '.object-option-button small'
        );
        const counts = (await labels.allTextContents()).map(label =>
          Number(label.match(/(\d+) (?:处引用|条可用知识)/u)[1])
        );
        assert.ok(
          counts.length > 1 && counts[0] > counts.at(-1),
          view + ' 数量分布 ' + JSON.stringify(counts)
        );
        assert.deepEqual(
          counts,
          counts.toSorted((a, b) => b - a)
        );
      }
      for (const width of [1230, 1440]) {
        await knowledgePage.setViewportSize({ width, height: 900 });
        const bounds = await toolbar
          .locator(
            '.workspace-search,.knowledge-filters summary,.knowledge-order,.list-actions .primary'
          )
          .evaluateAll(els => els.map(el => el.getBoundingClientRect().toJSON()));
        assert.equal(bounds.length, isGraph ? 3 : 4);
        assert.ok(
          bounds.every(
            box => Math.abs(box.y + box.height / 2 - bounds[0].y - bounds[0].height / 2) < 2
          ),
          '三个页面的主要控件应同排 ' + view + ' ' + width
        );
      }
      if (isGraph) await knowledgePage.locator('[data-action="ex-network"]').click();
      const canvas = isGraph
        ? await knowledgePage.locator('#network-canvas').elementHandle()
        : null;
      await field.fill('运营');
      if (isGraph) assert.equal(await sort.count(), 0);
      else {
        await sort.locator('option[value=auto]').waitFor({ state: 'attached' });
        assert.deepEqual(await sort.locator('option').allTextContents(), ['相关度', ...options]);
        assert.equal(await sort.inputValue(), 'count');
        await sort.selectOption('name');
      }
      if (!isList) {
        const rowSelector = isGraph
          ? '.graph-search-row [data-action="ex-add"]'
          : '.object-directory [data-action="ow-object"]';
        const ids = await knowledgePage
          .locator(rowSelector)
          .evaluateAll(rows => rows.map(row => row.dataset.id));
        assert.ok(ids.includes('role') && ids.includes('unit'));
        if (!isGraph)
          assert.ok(ids.indexOf('role') < ids.indexOf('unit'), '“运营负责人”应排在“运营组”前');
      }
      if (canvas) {
        const filters = knowledgePage.locator('#graph-filters');
        await filters.locator('summary').click();
        const kind = filters.getByLabel('对象类型');
        await kind.selectOption('orgUnit');
        assert.equal(await filters.evaluate(el => el.open), true);
        await kind.press('Escape');
        await field.click();
        assert.deepEqual(
          await knowledgePage
            .locator('.graph-search-row [data-action="ex-add"]')
            .evaluateAll(rows => rows.map(row => row.dataset.id)),
          ['unit']
        );
        assert.ok(
          await canvas.evaluate(el => el === document.getElementById('network-canvas')),
          '搜索和筛选对象应保留画布'
        );
        await canvas.dispose();
      }
    }
  } finally {
    await knowledgePage.close();
  }
  const tab = name => page.getByRole('tab', { name, exact: true }),
    section = id => page.locator('#primary-' + id),
    action = name => page.locator(`[data-action="${name}"]`),
    modal = page.locator('#modal'),
    exploration = page.locator('.workspace-dialog');
  const openSection = async id => {
    const toggle = page.locator('#ontology-navigation-toggle');
    if ((await toggle.getAttribute('aria-expanded')) === 'false') await toggle.click();
    await section(id).click();
  };
  const verifyNavigationSteps = async () => {
    const ontology = page.locator('#ontology-navigation-toggle'),
      people = page.locator('#people-navigation-toggle'),
      initial = page.url();
    await people.click();
    assert.equal(page.url(), initial);
    assert.equal(await ontology.getAttribute('aria-expanded'), 'true');
    assert.equal(await people.getAttribute('aria-expanded'), 'true');
    await page.locator('#primary-people-people').click();
    await page.getByRole('heading', { name: '人员目录', exact: true }).waitFor();
    assert.equal(await ontology.getAttribute('aria-expanded'), 'false');
    assert.equal(await people.getAttribute('aria-expanded'), 'true');
    await ontology.click();
    assert.equal(await people.getAttribute('aria-expanded'), 'true');
    await section('guide').click();
    await page.locator('.reader-toolbar').waitFor();
    assert.equal(await ontology.getAttribute('aria-expanded'), 'true');
    assert.equal(await people.getAttribute('aria-expanded'), 'false');
  };
  const command = async input => {
    const boot = await (await fetch(base + '/api/bootstrap')).json(),
      response = await fetch(base + '/api/command', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Luli-Session': boot.session },
        body: JSON.stringify({
          ...input,
          operationId: randomUUID(),
          expectedGeneration: boot.publication.generation,
        }),
      });
    assert.equal(response.ok, true);
    return response.json();
  };
  await page.goto(base);
  await page.locator('.home-kpi-value').first().waitFor();
  await openSection('guide');
  await page.locator('.reader-toolbar').waitFor();
  const graphRequested = () =>
    page.evaluate(() =>
      performance
        .getEntriesByType('resource')
        .some(entry => new URL(entry.name).pathname === '/ontology/exploration-view.mjs')
    );
  assert.equal(await graphRequested(), false, '指南页无需加载关系图');
  await verifyNavigationSteps();
  assert.equal(
    await page.locator('#ontology-navigation-toggle').getAttribute('aria-expanded'),
    'true'
  );
  assert.equal(await page.locator('[data-shell-toggle][aria-expanded="true"]').count(), 1);
  await tab('指南').focus();
  await page.keyboard.press('ArrowRight');
  assert.equal(await tab('综述').getAttribute('aria-selected'), 'true');
  assert.equal(await tab('综述').evaluate(n => n === document.activeElement), true);
  await tab('指南').click();
  await page.evaluate(() => scrollTo(0, 650));
  await page.waitForTimeout(150);
  // Playwright auto-scrolls an off-screen tab into view before a pointer click.
  // Activate it without moving the reading position under test.
  await tab('综述').evaluate(el => el.click());
  await tab('指南').evaluate(el => el.click());
  assert.ok(Math.abs((await page.evaluate(() => scrollY)) - 650) < 5);
  await page.reload();
  await page.locator('.reader-toolbar').waitFor();
  await page.waitForTimeout(150);
  assert.ok(Math.abs((await page.evaluate(() => scrollY)) - 650) < 5);
  await action('ow-heading').nth(4).click();
  assert.equal(await page.locator('#reader-toc-menu').isVisible(), true);
  assert.equal(await page.locator('.reading-document :focus').count(), 1);
  await tab('综述').click();
  await page.locator('.guide-link').click();
  await page.getByRole('button', { name: '查看依据', exact: true }).click();
  await page.getByRole('heading', { name: '验收原文', exact: true }).waitFor();
  assert.equal(new URLSearchParams(new URL(page.url()).hash.slice(1)).get('module'), 'materials');
  assert.equal(await page.locator('.app-shell').count(), 1);
  await page.getByRole('link', { name: '返回知识详情', exact: true }).click();
  await action('ow-back').click();
  assert.equal(await tab('综述').getAttribute('aria-selected'), 'true');
  await openSection('library');
  await tab('知识探索').click();
  await page.locator('#list-filter').fill('让利比例');
  await page.locator('[data-action="ow-object"][data-id="topic"]').click();
  await page.getByRole('heading', { name: '让价率', exact: true }).waitFor();
  assert.equal(await page.locator('#list-filter').inputValue(), '让利比例');
  await page.locator('#list-filter').fill('');
  await page.locator('[data-object-select="person"]').waitFor();
  await page.locator('[data-object-select="topic"]').check();
  await page.locator('[data-object-select="person"]').check();
  await action('ow-seeds').click();
  await action('ex-start-new').click();
  await page.locator('#network-canvas canvas').first().waitFor();
  assert.equal(await graphRequested(), true, '从选定对象开始探索时应加载关系图');
  // Canvas preferences remain open across rerenders; closing them must preserve the selection.
  const selectedBeforeSettings = await page.evaluate(
    () => JSON.parse(sessionStorage.getItem('luli-canvas:ops')).config.selected
  );
  await action('ex-settings').click();
  await page.locator('#filter-exLabels').focus();
  await page.locator('#filter-exLabels').selectOption('all');
  assert.equal(await page.locator('#graph-settings-panel').isVisible(), true);
  assert.equal(
    await page.locator('#filter-exLabels').evaluate(n => n === document.activeElement),
    true
  );
  await page.locator('#graph-emphasis-concept').check();
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#graph-settings-panel').isVisible(), false);
  assert.equal(await action('ex-settings').evaluate(n => n === document.activeElement), true);
  assert.deepEqual(
    await page.evaluate(
      () => JSON.parse(sessionStorage.getItem('luli-canvas:ops')).config.selected
    ),
    selectedBeforeSettings
  );
  await page.locator('#graph-kind-concept').uncheck();
  await action('ex-settings').click();
  assert.equal(await page.locator('#graph-emphasis-concept').isDisabled(), true);
  assert.equal(await page.locator('#graph-emphasis-concept').isChecked(), true);
  await page.locator('.graph-caption').click();
  assert.equal(await page.locator('#graph-settings-panel').isVisible(), false);
  await page.locator('#graph-kind-concept').check();
  await action('ex-settings').click();
  assert.equal(await page.locator('#graph-emphasis-concept').isEnabled(), true);
  assert.equal(await page.locator('#graph-emphasis-concept').isChecked(), true);
  await page.keyboard.press('Escape');
  // Use the rendered node coordinates for an actual pointer drag; then inspect persisted presentation state.
  const position = await page.locator('#network-canvas').evaluate(element => {
    const cy = element._cyreg.cy,
      node = cy.getElementById('topic'),
      p = node.renderedPosition(),
      box = element.getBoundingClientRect();
    return { x: box.x + p.x, y: box.y + p.y };
  });
  await page.mouse.move(position.x, position.y);
  await page.mouse.down();
  await page.mouse.move(position.x + 40, position.y + 20, { steps: 5 });
  await page.mouse.up();
  await action('ex-save').click();
  await action('ex-close').first().click();
  assert.equal(
    await page.locator('#network-canvas').evaluate(n => !!n._cyreg?.cy && !n._cyreg.cy.destroyed()),
    true,
    'cancel save retains live canvas'
  );
  await action('ex-expand').click();
  await action('ex-close').first().click();
  assert.equal(
    await page.locator('#network-canvas').evaluate(n => !!n._cyreg?.cy && !n._cyreg.cy.destroyed()),
    true,
    'cancel expansion retains live canvas'
  );
  const before = await page.evaluate(
    () => JSON.parse(sessionStorage.getItem('luli-canvas:ops')).config.positions.topic
  );
  await action('ex-expand').click();
  await exploration.locator('[type="submit"]').click();
  await exploration.waitFor({ state: 'hidden' });
  const after = await page.evaluate(
    () => JSON.parse(sessionStorage.getItem('luli-canvas:ops')).config.positions.topic
  );
  assert.deepEqual(after, before, 'expansion retains existing positions');
  assert.match(await page.locator('.graph-caption').innerText(), /3 条可用关系知识/);
  for (const name of ['探索 A', '探索 B']) {
    await action('ex-save').click();
    await exploration.locator('[name="name"]').fill(name);
    await exploration.locator('[type="submit"]').click();
    await exploration.waitFor({ state: 'hidden' });
  }
  await action('ex-update').click();
  await page.waitForFunction(
    () => JSON.parse(sessionStorage.getItem('luli-canvas:ops')).saved.revision === 2
  );
  await stop();
  await start();
  await page.reload();
  await action('ex-list').click();
  await action('ex-open').first().waitFor();
  assert.equal(await action('ex-open').count(), 2);
  await action('ex-open').first().click();
  await exploration.waitFor({ state: 'hidden' });
  await page.screenshot({ path: join(output, 'knowledge-relations.png') });
  // A saved single-root exploration keeps its expanded branches, type scope and pin.
  await page.goto(
    base + '/#module=ontology&ontology=ops&view=graph&subview=graph&graphFocus=topic'
  );
  const branchNode = id => page.locator('.relation-stage .node[data-id="' + id + '"]');
  // The drawing layer has a zero-width origin. Each card must keep its measured world width.
  const readable = () =>
    page
      .locator('.relation-stage .node')
      .evaluateAll(nodes =>
        nodes.every(
          node =>
            Math.abs(node.offsetWidth - parseFloat(node.style.width)) <= 1 &&
            node.querySelector('.name').clientWidth > 8
        )
      );
  assert.equal(await readable(), true, 'each node label has room to render');
  await branchNode('topic2').click();
  assert.equal(await branchNode('topic2').getAttribute('aria-expanded'), 'true');
  assert.match(
    await page.locator('.graph-caption').innerText(),
    /5 个对象 · 4 条可用关系知识 · 4 段连线/
  );
  await action('ex-pin').click();
  const coordinates = () => branchNode('topic2').evaluate(n => [n.style.left, n.style.top]);
  const pinnedPosition = await coordinates();
  await page.locator('#graph-kind-person').uncheck();
  assert.equal(await readable(), true, 'filtered labels keep their measured width');
  assert.match(
    await page.locator('.graph-caption').innerText(),
    /4 个对象 · 3 条可用关系知识 · 3 段连线/
  );
  await action('ex-save').click();
  await exploration.locator('[name="name"]').fill('分支验收');
  await exploration.locator('[type="submit"]').click();
  await exploration.waitFor({ state: 'hidden' });
  await action('ex-home').click();
  assert.equal(await branchNode('unit').count(), 0);
  await action('ex-list').click();
  const branchEntry = exploration
    .locator('section')
    .filter({ has: page.getByRole('heading', { name: '分支验收', exact: true }) });
  await branchEntry.locator('[data-action="ex-open"]').click();
  await exploration.waitFor({ state: 'hidden' });
  assert.equal(await branchNode('topic2').getAttribute('aria-expanded'), 'true');
  assert.equal(await page.locator('#graph-kind-person').isChecked(), false);
  assert.equal(await branchNode('topic2').evaluate(n => n.classList.contains('is-pinned')), true);
  assert.deepEqual(await coordinates(), pinnedPosition);
  await branchNode('unit').waitFor();
  // Open an old saved branch with collapsed automatic coordinates. Preserve
  // its one manually fixed card and reconstruct the rest on first display.
  const legacy = await page.evaluate(
    () => JSON.parse(sessionStorage.getItem('luli-canvas:ops')).saved
  );
  const legacyConfig = structuredClone(legacy.config);
  assert.equal(legacyConfig.branchState.layoutVersion, 2);
  delete legacyConfig.branchState.layoutVersion;
  for (const id of legacyConfig.ids)
    if (!legacyConfig.pinned.includes(id)) legacyConfig.positions[id] = { x: 0, y: 0 };
  const boot = await (await fetch(base + '/api/bootstrap')).json();
  const response = await fetch(base + '/api/explorations?ontology=ops', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Luli-Session': boot.session },
    body: JSON.stringify({
      id: legacy.id,
      name: legacy.name,
      expectedRevision: legacy.revision,
      config: legacyConfig,
    }),
  });
  assert.equal(response.ok, true);
  await action('ex-list').click();
  await branchEntry.locator('[data-action="ex-open"]').click();
  await exploration.waitFor({ state: 'hidden' });
  assert.deepEqual(await coordinates(), pinnedPosition);
  assert.equal(await branchNode('topic2').getAttribute('aria-expanded'), 'true');
  assert.equal(
    await page.locator('.relation-stage .node').evaluateAll(nodes => {
      const boxes = nodes.map(n => n.getBoundingClientRect());
      return boxes.every((a, i) =>
        boxes
          .slice(i + 1)
          .every(
            b => a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top
          )
      );
    }),
    true,
    'legacy automatic positions are repaired on reopen'
  );

  await action('ex-list').click();
  await branchEntry.locator('[data-action="ex-delete"]').click();
  await action('ex-confirm-delete').click();
  await action('ex-open').first().waitFor();
  await action('ex-close').click();
  await command({
    action: 'upsert',
    record: { id: 'relation2', state: 'withdrawn', withdrawalReason: '隔离验收失效提示' },
  });
  await page.reload();
  await action('ex-list').click();
  await action('ex-open').first().click();
  await exploration.waitFor({ state: 'hidden' });
  assert.match(await page.locator('main [role="status"]').innerText(), /1 条原关系知识当前不可用/);
  await action('ex-list').click();
  await action('ex-rename').first().click();
  await exploration.locator('[name="name"]').fill('探索 B 已改名');
  await exploration.locator('[type="submit"]').click();
  await exploration.getByRole('heading', { name: '探索 B 已改名', exact: true }).waitFor();
  await action('ex-delete').first().click();
  await action('ex-confirm-delete').click();
  await action('ex-open').first().waitFor();
  assert.equal(await action('ex-open').count(), 1);
  await action('ex-close').click();
  await openSection('structure');
  await tab('知识类型').click();
  assert.deepEqual(await page.locator('.schema-table tbody tr td:first-child').allTextContents(), [
    '事实与规则',
    '人员任职',
    '对象关系',
  ]);
  assert.equal(await page.locator('.assignment-diagram').count(), 0);
  await tab('关系规则').click();
  await page.locator('#filter-ruleFilter').selectOption('role:responsible_for:concept');
  await action('ow-rule').click();
  await page.getByRole('button', { name: '负责指标', exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: '负责指标', exact: true }).count(), 1);
  await action('ow-back').click();
  assert.equal(
    await page.locator('#filter-ruleFilter').inputValue(),
    'role:responsible_for:concept'
  );
  const reviewUrl = base + '/#module=ontology&ontology=ops&view=review&id=' + proposalId;
  await page.goto(reviewUrl);
  await action('amend-proposal').click();
  await modal.locator('[name="reason"]').fill('保留处理草稿');
  await modal.locator('[data-action="close"]').first().click();
  await openSection('guide');
  await page.goto(reviewUrl);
  await action('amend-proposal').click();
  assert.equal(await modal.locator('[name="reason"]').inputValue(), '保留处理草稿');
  await modal.locator('[name="body:fact"]').fill('经核对的新建议');
  await modal.locator('[type="submit"]').click();
  await modal.waitFor({ state: 'hidden' });
  assert.equal(
    await page.locator('.proposal-compare').getByText('经核对的新建议', { exact: true }).count(),
    1
  );
  await page.locator('[data-action="review"][data-decision="dismissed"]').click();
  await modal.locator('[name="reason"]').fill('继续保留原口径');
  await command({ action: 'upsert', record: { id: 'topic2', body: '更新版本，验证草稿保护' } });
  await modal.locator('[type="submit"]').click();
  await modal
    .locator('.form-error')
    .getByText('内容已更新，请刷新后重试', { exact: true })
    .waitFor();
  assert.equal(await modal.locator('[name="reason"]').inputValue(), '继续保留原口径');
  await action('reload-review').click();
  await page.locator('[data-action="review"][data-decision="dismissed"]').click();
  assert.equal(await modal.locator('[name="reason"]').inputValue(), '继续保留原口径');
  await modal.locator('[type="submit"]').click();
  await modal.waitFor({ state: 'hidden' });
  await page.locator('#history-search').waitFor();
  const reviewed = await (await fetch(base + '/api/bootstrap')).json();
  assert.equal(reviewed.proposals.filter(p => p.state === 'pending').length, 0);
  assert.equal(reviewed.proposals.find(p => p.id === proposalId)?.state, 'dismissed');
  assert.equal(reviewed.claims.find(c => c.id === 'fact').text, '让价率按当前口径计算。');
  await openSection('library');
  await tab('知识探索').click();
  await action('new-entity').click();
  await modal.locator('[name="name"]').fill('验收新对象');
  await modal.locator('[type="submit"]').click();
  await modal.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: /^验收新对象/ }).waitFor();
  await page.goto(base + '/#ontology=ops&view=library&subview=list&id=fact');
  await page.locator('main .detail-heading').waitFor();
  await page.locator('main [data-action="edit"]').click();
  assert.equal(await modal.locator('[name="projectId"]').count(), 0);
  await modal.locator('.evidence-editor summary').click();
  await modal.locator('[name="evidenceSource"]').selectOption('source');
  await modal.locator('[name="evidenceQuery"]').fill('让价率');
  await action('find-evidence').click();
  await modal
    .locator('[name="evidenceBlock"] option[value="block"]')
    .waitFor({ state: 'attached' });
  assert.equal(
    await modal.locator('.search-field').evaluate(n => n.getBoundingClientRect().height),
    32
  );
  assert.equal(
    await modal.locator('[name="name"]').evaluate(n => n.getBoundingClientRect().height),
    32
  );
  await modal.locator('[name="text"]').fill('人工更新后的计算口径');
  await modal.locator('[type="submit"]').click();
  await modal.waitFor({ state: 'hidden' });
  const current = await (await fetch(base + '/api/bootstrap')).json();
  assert.equal(current.claims.find(c => c.id === 'fact').projectId, 'project');
  assert.equal(current.claims.find(c => c.id === 'fact').text, '人工更新后的计算口径');
  for (const width of [1440, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    for (const route of [
      'guide&subview=guide',
      'guide&subview=summary',
      'library&subview=explore',
      'library&subview=list',
      'structure&subview=rules',
      'review',
      'graph',
    ]) {
      await page.goto(base + '/#ontology=ops&view=' + route);
      await page.waitForTimeout(80);
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
        false,
        `${width} ${route}`
      );
      if (width === 1440 && route === 'library&subview=explore')
        await page.screenshot({ path: join(output, 'knowledge-explorer.png') });
    }
  }
  await page.goto(base + '/#ontology=ops&view=library&subview=explore&kind=person');
  await page.getByRole('button', { name: '引用人员', exact: true }).click();
  await modal.getByRole('heading', { name: '引用共享人员', exact: true }).waitFor();
  await modal.locator('[name="personQuery"]').fill('共享手工人员');
  await action('shared-people-search').click();
  await modal.locator('[name="personId"]').selectOption(sharedManualPerson.id);
  await modal.locator('[type="submit"]').click();
  await modal.waitFor({ state: 'hidden' });
  await page.getByRole('heading', { name: '共享手工人员', exact: true }).waitFor();
  assert.equal(
    (await (await fetch(base + '/api/people/usage?id=' + sharedManualPerson.id)).json()).items[0]
      .id,
    'ops'
  );
  await page.screenshot({ path: join(output, 'shared-person-reference.png') });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(base + '/#ontology=ops&view=library&subview=explore');
  await page.evaluate(() => (document.documentElement.style.zoom = '2'));
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
    false,
    '200% zoom remains readable'
  );
  assert.deepEqual(errors, []);
  console.log(
    JSON.stringify({
      passed: true,
      isolatedRoot: root,
      screenshots: output,
      checks: [
        'reading and references',
        'state restoration',
        'free graph expansion and drag',
        'saved explorations and restart',
        'withdrawn evidence',
        'schema drilldown',
        'draft and version protection',
        'real create and edit',
        'desktop layouts',
        'browser errors',
      ],
    })
  );
} finally {
  await browser?.close();
  await stop();
}
