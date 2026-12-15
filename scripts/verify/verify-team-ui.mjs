// Real workbench and local service, isolated profile, simulated Feishu upstream only.
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { fixtureConfig } from '../../test/support/team-feishu.mjs';
import { verifyGuest } from './lib/verify-guest.mjs';
import { KnowledgeStore } from '../../src/workbench/knowledge/knowledge-store.mjs';
import { pageList, today } from '../../src/shared/page-list.mjs';
import { workbenchModules } from '../../public/core/workbench-route.mjs';
const root = mkdtempSync(join(tmpdir(), 'luli-team-ui-'));
console.log('临时验收目录', root);
async function freePort() {
  const socket = createServer();
  await new Promise(r => socket.listen(0, '127.0.0.1', r));
  const { port } = socket.address();
  await new Promise(r => socket.close(r));
  return port;
}
const port = await freePort();
const origin = 'http://127.0.0.1:' + port;
const split = process.env.LULI_VERIFY_SEPARATE === '1';
const visitors = process.env.LULI_VERIFY_GUEST === '1';
const loginLabel = visitors ? '飞书访客登录' : '飞书登录';
const dataPort = split ? await freePort() : null;
const dataService = split
  ? {
      port: dataPort,
      url: 'http://127.0.0.1:' + dataPort,
      root: join(root, 'library'),
      importLegacy: false,
    }
  : undefined;
const configFile = join(root, 'config.json');
const { secret, key, ...fixture } = fixtureConfig();
const dataRoot = join(root, 'workbench');
writeFileSync(
  configFile,
  JSON.stringify({
    port,
    dataRoot,
    dataService,
    larkTenant: 'example',
    team: {
      ...fixture,
      enabled: true,
      origin,
      ...(visitors
        ? { guestAccess: true, memberOpenIds: ['ou_reader', 'ou_other', 'ou_later'] }
        : {}),
    },
  })
);
const store = new KnowledgeStore(dataRoot);
store.mutate(
  {
    action: 'batch',
    records: [
      {
        id: 'ops',
        kind: 'ontology',
        name: '纸灯展运营',
        body: '# 不向成员提供整份内部指南',
        overview: '## 入场安排\n\n东门检票，西门出场。\n\n## 志愿者排班\n\n各组提前半小时到岗。',
      },
    ],
    operationId: randomUUID(),
    expectedGeneration: store.publication().generation,
  },
  { actor: 'human' }
);
const publish = records =>
  store.mutate(
    {
      action: 'batch',
      records,
      operationId: randomUUID(),
      expectedGeneration: store.publication().generation,
    },
    { actor: 'human' }
  );
publish([
  { id: 'member', kind: 'person', ontologyIds: ['ops'], name: '模拟人员' },
  { id: 'role', kind: 'role', ontologyId: 'ops', name: '测试角色', fields: {} },
  {
    id: 'topic',
    kind: 'concept',
    ontologyId: 'ops',
    name: '验收活动',
    fields: { category: '活动' },
  },
]);
publish([
  {
    id: 'claim',
    kind: 'claim',
    ontologyId: 'ops',
    claimType: 'relation',
    fromId: 'member',
    toId: 'topic',
    relationType: 'related',
    name: '协作说明',
    text: '模拟人员已确认活动流程。',
  },
]);
store.close();
function launch(file, settings = configFile) {
  const child = spawn(process.execPath, ['--import', './test/support/team-network.mjs', file], {
    env: {
      PATH: process.env.PATH,
      HOME: root,
      TMPDIR: root,
      LULI_CONFIG_FILE: settings,
      LULI_AUTOMATION_DISABLED: '1',
      LULI_FEISHU_APP_SECRET: secret,
      LULI_TEAM_KEY: key,
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  child.stderr.on('data', d => process.stderr.write(d));
  return child;
}
async function ready(child, url) {
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) throw Error('隔离服务启动失败');
    if (
      await fetch(url)
        .then(r => r.ok)
        .catch(() => false)
    )
      return;
    await delay(100);
  }
  throw Error('隔离服务未就绪');
}
let browser, active, server, library, personal;
const errors = [];
async function login(context, who, asGuest = false, expected = '/') {
  const start = await context.request.get(origin + '/team/login' + (asGuest ? '?as=guest' : ''), {
    maxRedirects: 0,
  });
  assert.equal(start.status(), 302);
  const u = new URL(start.headers().location);
  if (asGuest) assert.equal(u.searchParams.has('scope'), false);
  assert.equal(u.searchParams.get('redirect_uri'), origin + '/team/callback');
  const result = await context.request.get(origin + '/team/callback', {
    params: { state: u.searchParams.get('state'), code: who },
    maxRedirects: 0,
  });
  assert.equal(result.headers().location, expected);
}
async function slowConnection(page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.emulateNetworkConditions', {
    offline: false,
    latency: 200,
    downloadThroughput: 1250000,
    uploadThroughput: 1250000,
  });
}
async function open(context, route = '') {
  const page = (active = await context.newPage());
  page.setDefaultTimeout(8500);
  page.on('pageerror', e => {
    errors.push(e.message);
    console.error(e.message);
  });
  page.on('response', res => {
    if (res.status() >= 400) console.log('HTTP', res.status(), new URL(res.url()).pathname);
  });
  await page.goto(origin + '/' + route, { waitUntil: 'domcontentloaded' });
  return page;
}
const screenshot = (page, file) => page.screenshot({ path: join(root, file + '.png') });
const selectionButton = '[data-team=choose]';
const overview = '#module=permissions&view=permissions&tab=overview';
try {
  if (split) {
    library = launch('data-server.mjs');
    await ready(library, dataService.url + '/health');
    assert.equal((await fetch(dataService.url + '/materials/api/session')).status, 403);
  }
  server = launch('server.mjs');
  await ready(server, origin + '/api/health');
  browser = await chromium.launch({ headless: true, channel: process.env.LULI_BROWSER_CHANNEL });
  const guest = await browser.newContext();
  const screen = await open(guest);
  await screen.getByText(loginLabel, { exact: true }).waitFor();
  if (!visitors)
    assert.equal((await guest.request.get(origin + '/team/login?as=guest')).status(), 403);
  assert.equal((await guest.request.get(origin + '/api/session')).status(), 401);
  await guest.close();
  const member = await browser.newContext(),
    owner = await browser.newContext();
  await login(member, 'reader');
  await login(owner, 'owner');
  if (visitors) await verifyGuest({ browser, origin, owner, login, open, screenshot });
  const api = (ctx, path) => ctx.request.get(origin + path);
  const p = await open(member);
  await p.locator(selectionButton).waitFor();
  for (const path of ['/api/session', '/materials/api/session', '/team/reading'])
    assert.equal((await api(member, path)).status(), 403);
  assert.equal((await member.request.post(origin + '/team/share', { data: {} })).status(), 403);
  await p.locator(selectionButton).click();
  await p.locator('[data-team=confirm]:enabled').waitFor();
  assert.equal(await p.locator('[data-doc]:checked').count(), 3);
  assert.equal(await p.locator('#pick-invert').isVisible(), false);
  await p.locator('[data-doc]').first().uncheck();
  await p.locator('#pick-invert').click();
  assert.equal(await p.locator('[data-doc]:checked').count(), 1);
  await p.locator('#pick-all').check();
  await p.locator('#pick-all').uncheck();
  assert.ok(await p.locator('[data-team=confirm]').isDisabled());
  await p.locator('#pick-all').check();
  await screenshot(p, 'picker');
  await p.locator('[data-team=confirm]').click();
  await p.getByText('已共享 3 项资料', { exact: true }).waitFor();
  await p.getByText('阅读团队本体', { exact: true }).click();
  await p.getByText('纸灯展运营', { exact: true }).waitFor();
  await p.locator('#sync-summary').click();
  await p.locator('[data-cache-row=reading] .ready').waitFor();
  await p.locator('[data-cache-row=permissions] .ready').waitFor();
  assert.equal(await p.locator('.cache-page').count(), 2);
  await p.locator('#sync-summary').click();
  const reading = await (await api(member, '/team/reading')).text();
  assert.ok(!reading.includes('内部指南'));
  assert.ok(reading.includes('模拟人员已确认活动流程。'));
  assert.ok(!reading.includes('evidence'));
  assert.equal((await api(member, '/api/session')).status(), 403);
  const a = await open(owner, overview);
  await a.getByText('收到的共享', { exact: true }).click();
  await a.getByText('演示文档', { exact: true }).waitFor();
  await screenshot(a, 'received');
  await a.getByText('工作台账号', { exact: true }).click();
  await a.locator('[data-team=pause]').click();
  await a.locator('[data-team=accept]').click();
  active = p;
  await p.getByText(/账号已暂停/).waitFor();
  assert.equal((await api(member, '/team/reading')).status(), 403);
  await a.locator('[data-team=resume]').click();
  await a.locator('[data-team=accept]').click();
  await p.getByText('纸灯展运营', { exact: true }).waitFor();
  await p.locator('#perm-nav').click();
  await p.getByText('我的共享', { exact: true }).click();
  for (let i = 3; i > 0; i--) {
    await p.locator('[data-team=revoke]').first().click();
    await p.locator('[data-team=accept]').click();
    await p.waitForFunction(
      n => document.querySelectorAll('[data-team=revoke]').length === n,
      i - 1
    );
  }
  await p.locator(selectionButton).waitFor();
  assert.equal((await api(member, '/team/reading')).status(), 403);
  assert.equal(
    (await (await api(member, '/team/detail')).json()).list.filter(g => g.closed).length,
    3
  );
  await p.locator(selectionButton).click();
  await p.locator('[data-doc]').first().waitFor();
  assert.equal(await p.locator('[data-doc]:checked').count(), 0);
  await p.locator('footer [data-team=close]').click();
  await p.locator('#wb-signout').click();
  await p.getByText(loginLabel, { exact: true }).waitFor();
  await login(member, 'other');
  await p.reload();
  await p.locator(selectionButton).waitFor();
  assert.equal((await (await api(member, '/team/detail')).json()).list.length, 0);
  await member.close();
  active = a;
  await a.locator('[data-shell-module=home]').click();
  await a.locator('#home-module .home-kpi-value, #home-module .home-kpi').first().waitFor();
  await a.locator('#sync-summary').click();
  await a.locator('[data-cache-row=home] .ready').waitFor();
  async function allCached(page) {
    assert.equal(await page.locator('.cache-page').count(), 15);
    assert.equal(await page.locator('[data-cache-op=favorite]').count(), 0);
    assert.doesNotMatch(await page.locator('#sync-scope').innerText(), /常用|星标/);
    await page.waitForFunction(() => document.querySelectorAll('.cache-page .ready').length === 15);
    assert.equal(await page.locator('.cache-total b').innerText(), '已存本机 15 / 15 页');
  }
  await allCached(a);
  await screenshot(a, 'cache');
  await a.locator('[data-cache-row=chat] [data-cache-op=pull]').click();
  await a.locator('[data-cache-row=chat] .ready').waitFor();
  // Change a different page from another session while the dashboard stays open.
  const another = await browser.newContext();
  const updated = a.waitForResponse(r => new URL(r.url()).pathname === '/team/detail' && r.ok());
  await login(another, 'later');
  const body = await (await updated).json();
  assert.equal(body.accounts.length, 4);
  await a.locator('[data-cache-row=permissions] .ready').waitFor();
  await another.close();
  assert.equal(new URL(a.url()).hash, '#module=home&view=home');
  await a.close();
  const b = (active = await owner.newPage());
  b.setDefaultTimeout(10000);
  const requests = [];
  b.on('request', r => requests.push(new URL(r.url()).pathname));
  await slowConnection(b);
  // Age the stored page by six hours without moving the calendar to a different business day.
  await b.addInitScript(() => {
    const now = Date.now;
    Date.now = () => now() + 6 * 3600000;
  });
  await b.goto(origin, { waitUntil: 'domcontentloaded' });
  await b.locator('#home-module .home-kpi-value').first().waitFor();
  const elapsed = await b.evaluate(() => performance.now());
  await b.locator('#sync-summary').click();
  await b.locator('[data-cache-row=home] .ready').waitFor();
  await allCached(b);
  console.log(
    '重开至首页出现，毫秒',
    Math.round(elapsed),
    '重复下载首页数据次数',
    requests.filter(p => p === '/api/home/overview').length
  );
  assert.equal(requests.filter(p => p === '/api/home/overview').length, 0);
  assert.ok(requests.includes('/team/start'));
  assert.ok(await b.evaluate(() => !!navigator.serviceWorker.controller));
  const blocked = await b.evaluate(async () => {
    const urls = (
      await Promise.all(
        (await caches.keys()).map(async k =>
          (await (await caches.open(k)).keys()).map(r => new URL(r.url).pathname)
        )
      )
    ).flat();
    return urls.filter(x => x.includes('/api/') || x.startsWith('/team/'));
  });
  assert.deepEqual(blocked, []);
  await b.locator('[data-cache-row=people] a').click();
  await b.locator('#catalog-module h1').first().waitFor();
  await b.waitForFunction(
    () =>
      document.querySelector('#catalog-module')?.innerText.includes('人员目录') &&
      !document.querySelector('#catalog-module [aria-busy=true]')
  );
  assert.equal(requests.filter(path => path === '/materials/api/people').length, 0);
  const { catalog, byId } = pageList(today());
  for (const { id, sections } of workbenchModules)
    for (const [view] of sections)
      assert.ok(
        catalog.some(p => p.hash.startsWith('#module=' + id + '&view=' + view)),
        view
      );
  const downloads = [];
  b.on('request', r => downloads.push(new URL(r.url()).pathname + new URL(r.url()).search));
  await b.evaluate(() => {
    const request = window.fetch;
    window.viewQueries = [];
    window.fetch = async (...args) => {
      const response = await request(...args);
      const url = new URL(args[0].url || args[0], location.href);
      if (response.ok) window.viewQueries.push(url.pathname + url.search);
      return response;
    };
  });
  for (const id of ['orgbooks', 'voices', 'manual', 'structure']) {
    const path = byId.get(id).paths[0];
    await b.locator('#sync-summary').click();
    await b.locator('[data-cache-row=' + id + '] a').click();
    await b.waitForFunction(path => window.viewQueries.includes(path), path);
    assert.ok(!downloads.includes(path), id + ' 重开时重复下载');
  }
  console.log('全部 15 页已自动缓存，重开后首页、人员目录和新增的四页均命中本机缓存');
  const fresh = await browser.newContext();
  await login(fresh, 'owner');
  const first = (active = await fresh.newPage());
  await slowConnection(first);
  let downloaded = 0;
  first.on('request', r => {
    if (new URL(r.url()).pathname === '/api/home/overview') downloaded++;
  });
  await first.goto(origin, { waitUntil: 'domcontentloaded' });
  await first.locator('.home-kpi-value').first().waitFor({ timeout: 20000 });
  console.log(
    '同等网络下新浏览器首次打开，毫秒',
    Math.round(await first.evaluate(() => performance.now())),
    '下载首页数据次数',
    downloaded
  );
  assert.equal(downloaded, 1);
  await fresh.close();
  const personalConfig = join(root, 'personal.json');
  const personalPort = await freePort();
  const local = 'http://127.0.0.1:' + personalPort;
  writeFileSync(
    personalConfig,
    JSON.stringify({ port: personalPort, dataRoot: join(root, 'personal') })
  );
  personal = launch('server.mjs', personalConfig);
  await ready(personal, local + '/api/health');
  const me = (active = await browser.newPage());
  me.setDefaultTimeout(8000);
  me.on('pageerror', e => errors.push(e.message));
  let homeRequests = 0;
  await me.route('**/api/home/overview?*', async route => {
    homeRequests++;
    await delay(1900);
    await route.continue();
  });
  await me.goto(local);
  await me.locator('.home-kpi-value').first().waitFor();
  assert.equal(homeRequests, 1, '慢速首屏未完成时不能再发起相同的预加载');
  await me.locator('#sync-summary').click();
  // A previous choice of favorites must not restrict the new automatic queue.
  await me.evaluate(() =>
    localStorage.setItem(
      'luli-encrypted-page-cache-v1:favorites:local',
      JSON.stringify(['home', 'people', 'people', 'library', 'agents', 'reading', 'unknown'])
    )
  );
  await me.reload();
  await me.locator('#sync-summary').click();
  await me.locator('[data-cache-row=home] .ready').waitFor();
  await allCached(me);
  await me.locator('#sync-summary').click();
  await me.locator('#perm-nav').click();
  await me.getByText('飞书团队共享', { exact: true }).waitFor();
  await me.getByText('周一至周五 08:00', { exact: true }).waitFor();
  assert.equal(await me.locator(selectionButton).count(), 0);
  await screenshot(me, 'personal');
  assert.deepEqual(errors, []);
  console.log('团队授权、撤销、账号切换、推送和本机缓存验收通过');
} catch (e) {
  if (active && !active.isClosed()) {
    await screenshot(active, 'failure').catch(() => {});
    console.error(
      await active
        .locator('#sync-details')
        .textContent({ timeout: 1000 })
        .catch(() => '')
    );
    console.error(
      (
        await active
          .locator('body')
          .innerText({ timeout: 1000 })
          .catch(() => '')
      ).slice(-750)
    );
  }
  throw e;
} finally {
  await browser?.close();
  server?.kill('SIGTERM');
  library?.kill('SIGTERM');
  personal?.kill('SIGTERM');
}
