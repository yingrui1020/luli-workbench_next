import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

async function seedBooks(owner, origin) {
  const { session } = await (await owner.request.get(origin + '/materials/api/session')).json();
  async function write(input, path = 'org') {
    const response = await owner.request.post(origin + '/materials/api/' + path + '/command', {
      headers: { Origin: origin, 'X-Luli-Data-Session': session },
      data: { ...input, operationId: randomUUID() },
    });
    const result = await response.json();
    assert.ok(response.ok(), result.error);
    return result;
  }
  const create = (name, type = 'project') =>
    write({ action: 'create', type, ontologyId: 'ops', name });
  const person = await write(
    { action: 'create', name: '林禾', body: '不公开的个人信息' },
    'people'
  );
  const company = await create('隐藏的公司组织', 'company');
  const book = await create('纸灯展');
  const section = await write({
    ...book,
    action: 'entry',
    kind: 'node',
    name: '观众服务',
    markdown: '协助检票和入场。',
  });
  await write({
    ...section,
    action: 'entry',
    kind: 'duty',
    name: '负责人',
    parentId: section.itemId,
    people: [person.id],
  });
  const show = await create('街区巡游');
  await write({
    ...show,
    action: 'entry',
    kind: 'node',
    name: '巡游路线',
    markdown: '沿河岸步行至终点。',
  });
  return { book, company };
}

export async function verifyGuest({ browser, origin, owner, login, open, screenshot }) {
  const { book, company } = await seedBooks(owner, origin);
  const visitor = await browser.newContext();
  const get = path => visitor.request.get(origin + path);
  const home = '/team/guest/ontology';
  const duties = '/team/guest/duties';
  const agents = '/team/guest/agents';
  assert.equal((await get(home)).status(), 401);
  const page = await open(visitor);
  const loginLink = page.getByRole('link', { name: '飞书访客登录' });
  assert.equal(await loginLink.getAttribute('href'), '/team/login?as=guest');
  await screenshot(page, 'guest-login');
  await login(visitor, 'foreign', true, '/?login=retry');
  await login(visitor, 'visitor', false, '/?login=retry');
  assert.equal((await get(home)).status(), 401);
  // Simulate only the provider redirect. The browser follows the actual button, cookies and callback.
  await page.route(origin + '/team/login?as=guest', async route => {
    const start = await visitor.request.get(route.request().url(), { maxRedirects: 0 });
    assert.equal(start.status(), 302);
    const params = new URL(start.headers().location).searchParams;
    assert.equal(params.has('scope'), false);
    assert.equal(params.get('redirect_uri'), origin + '/team/callback');
    const callback = new URL('/team/callback', origin);
    callback.searchParams.set('state', params.get('state'));
    callback.searchParams.set('code', 'visitor');
    await route.fulfill({ status: 302, headers: { location: callback.href } });
  });
  await loginLink.click();
  await page.getByText('东门检票，西门出场。').waitFor();
  const boot = await (await get('/team/start')).json();
  assert.equal(boot.view.guest, true);
  assert.deepEqual(boot.tickets, {});
  const headers = {
    Origin: origin,
    'X-Workbench-CSRF': boot.csrf,
    'X-Workbench-Instance': boot.instance,
  };
  for (const path of [
    '/api/session',
    '/api/agent/workspace',
    '/api/workspace',
    '/materials/api/session',
    '/materials/api/people',
    '/materials/api/org/directory',
    '/team/detail',
    '/team/reading',
    '/team/events',
    duties + '?bookId=' + company.bookId,
  ]) {
    assert.equal((await get(path)).status(), 403, path);
  }
  for (const path of [
    '/team/share',
    '/team/choices',
    '/team/disconnect',
    '/team/pause',
    '/team/revoke',
    '/api/agent/command',
    '/materials/api/org/command',
    agents,
    home,
    duties,
  ]) {
    const res = await visitor.request.post(origin + path, { headers, data: {} });
    assert.equal(res.status(), 403, path);
  }
  for (const path of [home, agents, duties + '?bookId=' + book.bookId]) {
    const res = await get(path);
    assert.equal(res.status(), 200, path);
    assert.match(res.headers()['cache-control'], /no-store/);
    assert.doesNotMatch(
      await res.text(),
      /内部指南|不公开的个人信息|隐藏的公司组织|evidence|instructions|sessionId|sourceId|modelDefaults|openId/
    );
  }
  await page.goto(origin + '/?return=1#module=agents&view=agents');
  await page.getByText('东门检票，西门出场。').waitFor();
  assert.deepEqual(await page.locator('[data-shell-module]').allTextContents(), [
    '本体',
    'Agent',
    '项目分工',
  ]);
  assert.equal(
    await page.locator('#perm-nav, #sync-summary:visible, [data-team=choose]').count(),
    0
  );
  await screenshot(page, 'guest-ontology');
  await page.getByRole('button', { name: '已发布知识' }).click();
  await page.getByText('模拟人员已确认活动流程。').waitFor();
  const search = page.getByRole('searchbox');
  await search.fill('内部指南');
  await search.press('Enter');
  await page.getByText('没有匹配的知识', { exact: false }).waitFor();
  await page.getByRole('button', { name: '清除搜索' }).click();
  await page.getByText('协作说明', { exact: true }).waitFor();
  await screenshot(page, 'guest-knowledge');
  await page.locator('[data-shell-module="agents"]').click();
  await page.locator('.guest-agent').first().waitFor();
  assert.ok(await page.locator('.guest-enabled.is-on').count());
  await screenshot(page, 'guest-agents');
  await page.locator('[data-shell-module="duties"]').click();
  const project = page.getByRole('combobox', { name: '选择项目' });
  await project.selectOption({ label: '纸灯展' });
  await page.getByText('林禾', { exact: true }).waitFor();
  await screenshot(page, 'guest-duties');
  await search.fill('未知分工');
  await page.getByText('没有匹配的分工').waitFor();
  await search.fill('林禾');
  await page.getByText('林禾', { exact: true }).waitFor();
  await project.selectOption({ label: '街区巡游' });
  await page.getByText('巡游路线', { exact: true }).waitFor();
  await page.setViewportSize({ width: 390, height: 820 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await screenshot(page, 'guest-mobile');
  await page.setViewportSize({ width: 1240, height: 840 });
  await page.route('**/team/guest/agents', route => route.fulfill({ status: 503 }), { times: 1 });
  await page.locator('[data-shell-module="agents"]').click();
  await page.getByRole('button', { name: '重试' }).click();
  await page.locator('.guest-agent').first().waitFor();
  await page.locator('#wb-signout').click();
  await loginLink.waitFor();
  assert.equal((await get(home)).status(), 401);
  await page.goBack();
  assert.equal(await page.locator('.guest-agent').count(), 0);
  await visitor.close();
  console.log('访客身份、页面、项目切换、搜索、拒绝越权、退出及移动布局验收通过');
}
