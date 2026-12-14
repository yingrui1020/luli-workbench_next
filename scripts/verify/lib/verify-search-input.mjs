import assert from 'node:assert/strict';

export async function verifySearchInput(browser, base) {
  const page = await browser.newPage();
  const ime = await page.context().newCDPSession(page);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  async function route(hash) {
    await page.goto('about:blank');
    await page.goto(base + '/#' + hash);
  }
  const query = key => new URLSearchParams(new URL(page.url()).hash.slice(1)).get(key) || '';
  async function holdRequest(pattern) {
    const { promise, resolve } = Promise.withResolvers();
    await page.route(
      pattern,
      async request => {
        await promise;
        await request.continue();
      },
      { times: 1 }
    );
    return resolve;
  }
  async function imeOwnsKey(field, key) {
    for (const flags of [{ isComposing: true }, { keyCode: 229 }]) {
      const handled = await field.evaluate(
        (el, init) =>
          !el.dispatchEvent(
            new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true })
          ),
        { key, ...flags }
      );
      assert.equal(handled, false, '选词按键应交给输入法');
    }
  }
  async function compose(field, pinyin, word, checkDraft) {
    await field.focus();
    const original = await field.elementHandle();
    try {
      for (const text of [pinyin[0], pinyin]) {
        await ime.send('Input.imeSetComposition', {
          text,
          selectionStart: text.length,
          selectionEnd: text.length,
        });
        assert.ok(
          await original.evaluate(el => el.isConnected && el === document.activeElement),
          `${await field.getAttribute('aria-label')} 拼音选词期间必须保持焦点并留在页面上`
        );
      }
      if (checkDraft) await checkDraft();
      assert.ok(await original.evaluate(el => el === document.activeElement));
      await ime.send('Input.insertText', { text: word });
      assert.equal(await field.inputValue(), word);
      if (await field.evaluate(el => el.tagName === 'INPUT'))
        assert.equal(await field.getAttribute('autocomplete'), 'off');
    } finally {
      await original.dispose();
    }
  }
  try {
    const filter = page.locator('#list-filter');
    for (const subview of ['explore', 'list']) {
      await route('module=ontology&ontology=ops&view=library&claimStatus=all&subview=' + subview);
      await page.locator(`#view-${subview}[aria-selected="true"]`).waitFor();
      await compose(filter, 'rangjialv', '让价率', () => assert.equal(query('filter'), ''));
      assert.equal(query('filter'), '让价率');
      const result = subview === 'explore' ? '#object-topic' : '#knowledge-fact';
      assert.ok(
        await page.locator(result).isVisible(),
        subview + ' ' + (await page.locator('[data-filter-region]').first().innerText())
      );
      await ime.send('Input.imeSetComposition', {
        text: 'hei',
        selectionStart: 3,
        selectionEnd: 3,
      });
      await ime.send('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 });
      assert.equal(await filter.inputValue(), '让价率');
      assert.equal(query('filter'), '让价率');
      await filter.fill('');
      assert.equal(query('filter'), '');
    }

    await route('module=ontology&ontology=ops&view=review');
    // The review bookmark now opens the pending decisions in execution history.
    const pendingSearch = page.locator('#history-search');
    await pendingSearch.waitFor();
    assert.equal(query('status'), 'decision');
    const matched = page.waitForResponse(res => {
      const url = new URL(res.url());
      return (
        url.pathname === '/api/agent/batches' &&
        url.searchParams.get('q') === '口径' &&
        url.searchParams.get('status') === 'decision'
      );
    });
    await compose(pendingSearch, 'koujing', '口径');
    assert.ok((await matched).ok());
    assert.ok(await pendingSearch.isVisible());

    await route('module=ontology&ontology=ops&view=graph');
    const graph = page.locator('#graph-search'),
      results = page.locator('#graph-search-results');
    await compose(graph, 'yunying', '运营', async () => {
      await imeOwnsKey(graph, 'Escape');
      assert.ok(await results.getByText('让价率', { exact: true }).isVisible());
    });
    assert.ok(await results.getByText('运营组', { exact: true }).isVisible());
    assert.equal(await results.getByText('让价率', { exact: true }).count(), 0);
    await graph.press('Escape');
    assert.equal(await results.isVisible(), false);

    for (const [hash, word] of [
      ...['document', 'chat', 'meeting', 'manual'].map(kind => [
        'module=materials&view=library&kind=' + kind,
        '验收',
      ]),
      ['module=people&view=people', '共享'],
      ['module=people&view=voices', '验收'],
      ['module=people&view=review', '验收'],
    ]) {
      await route(hash);
      const field = page.locator('#catalog-search [name=q]');
      await compose(field, word === '共享' ? 'gongxiang' : 'yanshou', word, () =>
        imeOwnsKey(field, 'Enter')
      );
      assert.equal(query('q'), '', '确认候选词后仍可继续输入');
      await field.press('Enter');
      await page.waitForURL(url => new URLSearchParams(url.hash.slice(1)).get('q') === word);
      if (word === '共享')
        await page.getByRole('link', { name: '共享手工人员', exact: true }).waitFor();
      if (hash.endsWith('kind=document')) {
        await page
          .getByRole('link', { name: '验收原文', exact: true })
          .and(page.locator('a:not([href*="section="])'))
          .waitFor();
        const reset = page
          .locator('#catalog-search')
          .getByRole('button', { name: '重置', exact: true });
        await reset.click();
        await page.waitForURL(url => !new URLSearchParams(url.hash.slice(1)).has('q'));
        await field.fill('未提交的关键词');
        await reset.click();
        assert.equal(await field.inputValue(), '');
      }
    }

    await route('module=projects&view=projects');
    const projects = page.locator('[data-project-results]'),
      projectQuery = page.locator('[data-list-query]');
    await projects.waitFor();
    const projectList = await projects.innerText();
    await compose(projectQuery, 'lishi', '历史', async () =>
      assert.equal(await projects.innerText(), projectList)
    );
    assert.ok(await projects.getByText('历史工作归属', { exact: true }).isVisible());

    await route('module=ontology&ontology=ops&view=library&subview=explore');
    const loadMaterials = await holdRequest('**/api/ontology/materials?*');
    await page.locator('[data-action="extract-knowledge"]').click();
    const dialog = page.locator('#modal[open]'),
      material = dialog.locator('#extraction-query');
    await compose(material, 'yanshou', '验收', async () => {
      await imeOwnsKey(material, 'Enter');
      loadMaterials();
      await dialog.locator('.extraction-table[aria-busy=false]').waitFor();
    });
    const requested = page.waitForRequest(
      req =>
        req.url().includes('/api/ontology/materials?') &&
        new URL(req.url()).searchParams.get('q') === '验收'
    );
    await material.press('Enter');
    await requested;
    await dialog.locator('.extraction-table[aria-busy=false]').waitFor();
    assert.equal(await material.inputValue(), '验收');
    await dialog.locator('[name=taskType]').selectOption('maintenance');
    await dialog.locator('[data-knowledge-select=fact]').waitFor();
    const knowledge = dialog.locator('#knowledge-query');
    await compose(knowledge, 'jisuan', '计算', () => imeOwnsKey(knowledge, 'Enter'));
    assert.ok(await dialog.locator('[data-knowledge-select=collaboration]').isVisible());
    await knowledge.press('Enter');
    assert.ok(await dialog.locator('[data-knowledge-select=fact]').isVisible());
    assert.equal(await dialog.locator('[data-knowledge-select=collaboration]').count(), 0);
    await dialog.getByRole('button', { name: '取消', exact: true }).click();

    await route('module=ontology&ontology=ops&view=guide&subview=guide');
    await page.getByRole('button', { name: '编辑指南', exact: true }).click();
    await dialog.locator('[data-md-tool=knowledge]').click();
    const reference = dialog.locator('.wb-md-pop input[type=search]');
    await compose(reference, 'jisuan', '计算', () => imeOwnsKey(reference, 'Enter'));
    await dialog.getByRole('option', { name: /计算口径/ }).waitFor();
    await reference.press('Escape');
    await dialog.locator('[data-action=close]').first().click();

    await route('module=agents&view=agents');
    await page.getByRole('button', { name: '提炼业务知识', exact: true }).click();
    const task = page.locator('#modal[open]');
    const loadKnowledge = await holdRequest('**/api/workspace/knowledge-options?*');
    await task.locator('[name=taskType]').selectOption('maintenance');
    const instruction = task.locator('[name=instruction]');
    await compose(instruction, 'zhengli', '整理', async () => {
      loadKnowledge();
      await task.locator('[data-knowledge-select=fact]').waitFor();
    });
    await task.getByRole('button', { name: '关闭对话框' }).click();

    // Let a refresh that was already in flight finish while the IME owns the field.
    const bootstrap = '**/api/workspace?*';
    await page.route(
      bootstrap,
      async request => {
        const response = await request.fetch(),
          data = await response.json();
        data.hasActiveRuns = true;
        data.revision = 'earlier-test-revision';
        await request.fulfill({ response, json: data });
      },
      { times: 1 }
    );
    await route('module=ontology&ontology=ops&view=library&subview=explore');
    await filter.waitFor();
    const resumePoll = await holdRequest(bootstrap);
    await page.waitForRequest(bootstrap);
    await compose(filter, 'yunying', '运营', async () => {
      const response = page.waitForResponse(bootstrap);
      resumePoll();
      await (await response).finished();
      await page.evaluate(
        () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      );
      assert.equal(query('filter'), '');
    });
    assert.equal(query('filter'), '运营');
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
}
