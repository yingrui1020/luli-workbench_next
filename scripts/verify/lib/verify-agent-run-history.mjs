import assert from 'node:assert/strict';

export async function verifyAgentRunHistory(browser, base, runId) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 950 } });
  const errors = [],
    requests = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => {
    const { pathname } = new URL(request.url());
    if (pathname.startsWith('/api/')) requests.push(pathname);
  });
  const row = page.getByRole('button', { name: '执行记录验收', exact: true });
  const back = page.getByRole('button', { name: '返回执行记录', exact: false });
  const path = '/#module=agents&view=agents&agentTab=runs&ontology=ops';
  async function assertTokenAlignment() {
    const header = page.getByRole('columnheader', { name: 'Token（万）', exact: true });
    const { headerEdge, valueEdges } = await header.evaluate(cell => {
      const textEdge = element => {
        const range = document.createRange();
        range.selectNodeContents(element);
        return range.getBoundingClientRect().right;
      };
      const rows = cell.closest('table').tBodies[0].rows;
      return {
        headerEdge: textEdge(cell),
        valueEdges: Array.from(rows, row => textEdge(row.cells[cell.cellIndex])),
      };
    });
    assert.ok(
      valueEdges.length && valueEdges.every(value => Math.abs(value - headerEdge) < 1),
      'Token 表头与数值沿右边缘对齐'
    );
  }
  try {
    await Promise.all([
      page.waitForResponse(response => new URL(response.url()).pathname === '/api/agent/workspace'),
      page.goto(base + path),
    ]);
    await row.waitFor();
    assert.equal(await row.getAttribute('data-id'), runId);
    await assertTokenAlignment();
    assert.ok(!requests.includes('/api/bootstrap'), '进入执行记录只读任务所需的数据');
    requests.length = 0;
    await row.click();
    const bars = page.locator('.rh-track .rh-hit rect');
    await bars.first().waitFor();
    await assertTokenAlignment();
    assert.deepEqual(requests, ['/api/agent/run'], '从列表进入详情只取该任务');
    async function positions() {
      return bars.evaluateAll(nodes =>
        nodes.map(node => {
          const track = node.closest('.rh-track').getBoundingClientRect(),
            bar = node.getBoundingClientRect();
          return {
            start: (bar.left - track.left) / track.width,
            width: bar.width / track.width,
            clickable:
              document.elementFromPoint(bar.left + bar.width / 2, bar.top + bar.height / 2) ===
              node,
          };
        })
      );
    }
    const box = page.locator('#history-fold'),
      check = await box.boundingBox();
    assert.equal(check.width, 16);
    assert.equal(check.height, 16);
    const textLines = await box.evaluate(el => {
      const range = document.createRange();
      range.selectNodeContents(el.parentNode.lastChild);
      return range.getClientRects().length;
    });
    assert.equal(textLines, 1, '等待时间标签保持一行');
    await bars.first().scrollIntoViewIfNeeded();
    const [execution, review] = await positions();
    assert.ok(execution.clickable && review.clickable);
    assert.ok(
      Math.abs(execution.width - 0.5) < 0.003 &&
        Math.abs(review.start - 0.75) < 0.003 &&
        Math.abs(review.width - 0.25) < 0.003,
      '时间条及点击范围应按真实时长占满轨道'
    );
    await bars.nth(1).focus();
    await page.keyboard.press('Enter');
    const dialog = page.locator('.rh-drawer[open]');
    await dialog.getByRole('heading', { name: '第 1 轮 · 审查记录' }).waitFor();
    await dialog.getByRole('tab', { name: '会话记录' }).click();
    await page.keyboard.press('Escape');
    await box.check();
    const folded = await positions();
    assert.ok(
      Math.abs(folded[0].width - 2 / 3) < 0.003 && Math.abs(folded[1].start - 2 / 3) < 0.003
    );
    await back.click();
    await row.waitFor();
    const entered = Promise.withResolvers(),
      release = Promise.withResolvers();
    await page.route(
      '**/api/agent/run?*',
      async route => {
        entered.resolve();
        await release.promise;
        await route.continue();
      },
      { times: 1 }
    );
    const finished = page.waitForResponse(
      response => new URL(response.url()).pathname === '/api/agent/run'
    );
    await row.click();
    await entered.promise;
    try {
      await back.click();
      await row.waitFor();
    } finally {
      release.resolve();
    }
    await (await finished).finished();
    await page.evaluate(
      () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    );
    assert.ok(await row.isVisible(), '离开详情后，迟到的答复不能重新打开它');
    // Exercise both waiting states on a real detail page. No model is contacted.
    let minutes = 5;
    let switchRequests = 0;
    await page.route('**/api/agent/control', async route => {
      switchRequests++;
      await route.fulfill({ json: {} });
    });
    await page.route('**/api/agent/run?*', async route => {
      const response = await route.fetch();
      const data = await response.json();
      await route.fulfill({
        response,
        json: {
          ...data,
          replay: false,
          status: 'running',
          history: { ...data.history, replay: false, status: '审查中' },
          reviewWait: {
            minutes,
            threadId: 'test-review',
            ...(minutes >= 15 ? { target: 'test-model' } : {}),
          },
        },
      });
    });
    await row.click();
    await page.getByText(/审查已 5 分钟无进展/).waitFor({ timeout: 5000 });
    const once = page.getByRole('button', { name: '仅本次换模型' });
    assert.equal(await once.count(), 0);
    await back.click();
    minutes = 15;
    await row.click();
    await once.waitFor({ timeout: 5000 });
    page.once('dialog', async prompt => {
      assert.match(prompt.message(), /额外使用额度/);
      await prompt.dismiss();
    });
    await once.click();
    assert.equal(switchRequests, 0);
    await back.click();
    await row.waitFor();
    requests.length = 0;
    await page.getByRole('tab', { name: 'Agent 清单' }).click();
    const manager = page.getByRole('row').filter({
      has: page.locator('[data-action="agent-detail"][data-id="ontology-manager"]'),
    });
    await manager.getByRole('button', { name: '发起任务' }).click();
    await page.getByRole('dialog', { name: '提炼业务知识' }).waitFor();
    assert.ok(
      !requests.includes('/api/bootstrap'),
      '从记录查看 Agent 清单和任务入口无需加载整座本体'
    );
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
}
