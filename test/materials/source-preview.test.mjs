import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DataStore } from '../../src/materials/store/data-store.mjs';
import { SourceRegistry, identifySource } from '../../src/materials/store/source-registry.mjs';
import { SourcePreview, readSourceTitle } from '../../src/materials/store/source-preview.mjs';
import { parseSourceInputs, sourceImportItems } from '../../public/materials/source-list.mjs';
import { startDataService, DataClient } from '../../src/materials/store/data-service.mjs';

test('mixed separators retain encoded URL characters, duplicates and invalid entries for review', () => {
  const doc = 'https://example.larkoffice.com/docx/Doc?label=a%20b%2Cc&from=share';
  const meeting =
    'https://applink.larkoffice.com/client/vctab/open?source=chat&action=detail&meetingId=123456789';
  const parsed = parseSourceInputs(
    `  oc_group1,${doc}，\n\t${meeting}   oc_group1\r\ninvalid-link， , `
  );
  assert.equal(parsed.length, 5);
  assert.equal(parsed[1].url, doc);
  assert.equal(parsed[2].url, meeting);
  assert.equal(parsed[0].url, parsed[3].url);
  assert.equal(parsed[4].url, 'invalid-link');
  assert.deepEqual(parseSourceInputs(' \n，,\t '), []);
});

test('pasted Markdown lists count source references and ignore labels and formatting', () => {
  const documents = Array.from(
    { length: 45 },
    (_, index) => `https://example.larkoffice.com/wiki/Page${index}?from=a%20b%2Cc`
  );
  const meeting =
    'https://applink.larkoffice.com/client/vctab/open?source=chat&action=detail&meetingId=1234567890123';
  const base = 'https://example.larkoffice.com/base/Table?table=tblExample&view=vewExample';
  const pasted = [
    '```markdown',
    '## 11 月新增来源',
    ...documents.map(url => `- 11/18 · 林敏 · [销售复盘（更新）](${url})`),
    `- 11/18 · [会议记录]\n(${meeting})`,
    '- 项目群：`oc_project`',
    `- 多维表格：<${base}>`,
    '```',
  ].join('\n');
  assert.deepEqual(
    parseSourceInputs(pasted).map(row => row.url),
    [
      ...documents,
      meeting,
      'https://applink.feishu.cn/client/chat/open?openChatId=oc_project',
      base,
    ]
  );
  assert.equal(identifySource(base).url, base);
  assert.deepEqual(parseSourceInputs('## 没有链接\n复盘材料详见附件。'), []);
  assert.deepEqual(
    parseSourceInputs(`1. ${documents[0]}\n2. **${documents[1]}**`).map(row => row.url),
    documents.slice(0, 2)
  );
});

test('Base links preserve the original URL and distinguish tables and views under the same Base', async () => {
  const url = 'https://example.sg.larkoffice.com/base/Base1?table=tblOne&view=vewOne&from=share';
  const source = identifySource(url);
  assert.deepEqual(source.bitable, { baseToken: 'Base1', tableId: 'tblOne', viewId: 'vewOne' });
  assert.equal(source.kind, 'document');
  assert.equal(source.url, url);
  assert.notEqual(
    identifySource('https://example.my.larkoffice.com/bitable/Base1?view=vewOne&table=tblOne').id,
    source.id
  );
  assert.notEqual(identifySource(url.replace('tblOne', 'tblTwo')).id, source.id);
  assert.notEqual(identifySource(url.replace('vewOne', 'vewTwo')).id, source.id);
  for (const bad of [
    url.replace('&view=vewOne', ''),
    url + '&view=vewTwo',
    url.replace('tblOne', 'Other'),
    url.replace('vewOne', 'Grid'),
  ]) {
    assert.throws(() => identifySource(bad), /指定视图的链接/);
  }
  const store = new DataStore(mkdtempSync(join(tmpdir(), 'luli-base-source-')));
  try {
    const registry = new SourceRegistry(store),
      [row] = registry.preview([{ url }]);
    assert.deepEqual(row.policy.parts, ['body']);
    assert.match(
      registry.preview([{ url, overrides: { parts: ['comments'] } }])[0].error,
      /只支持获取字段和记录/
    );
    const { source: saved } = registry.register({ url, title: '复盘' });
    assert.deepEqual(registry.effective(saved.id).parts, ['body']);
    assert.throws(
      () => registry.setSource({ id: saved.id, version: 1, url: url.replace('vewOne', 'vewTwo') }),
      /指向其他资源/
    );
    const calls = [];
    const title = await readSourceTitle(source, {
      run: async argv => {
        calls.push(argv);
        return argv[1] === '+base-get'
          ? { base: { base_token: 'Base1', name: '业务库' } }
          : {
              table: { id: 'tblOne', name: '复盘' },
              views: [
                { id: 'vewOther', name: '其他视图' },
                { id: 'vewOne', name: '指定视图' },
              ],
            };
      },
    });
    assert.equal(title, '业务库 · 复盘 · 指定视图');
    assert.deepEqual(calls, [
      ['base', '+base-get', '--base-token', 'Base1'],
      ['base', '+table-get', '--base-token', 'Base1', '--table-id', 'tblOne'],
    ]);
  } finally {
    store.close();
  }
});

test('mixed preview resolves each source once, preserves saved names, isolates failures and never registers', async () => {
  const store = new DataStore(mkdtempSync(join(tmpdir(), 'luli-source-names-')));
  try {
    const registry = new SourceRegistry(store),
      saved = registry.register({ url: 'oc_known', title: '已确认的来源名称' });
    let at = Date.now(),
      fail = true;
    const calls = [];
    const preview = new SourcePreview(registry, {
      clock: () => at,
      sourceTitleReader: async row => {
        const id = row.chatId || row.url;
        calls.push(id);
        if (id === 'oc_failed' && fail) throw Error('private diagnostic must not be exposed');
        return row.kind === 'chat' ? '群名称 ' + id : '文档标题';
      },
    });
    const items = parseSourceInputs(
      'oc_known oc_newgroup,https://applink.larkoffice.com/client/chat/open?openChatId=oc_newgroup，oc_failed invalid https://example.larkoffice.com/docx/Doc'
    );
    const result = await preview.preview(items);
    assert.deepEqual(calls.sort(), [
      'https://example.larkoffice.com/docx/Doc',
      'oc_failed',
      'oc_known',
      'oc_newgroup',
    ]);
    assert.equal(result[0].title, saved.source.title);
    assert.equal(result[0].nameLookup.name, '群名称 oc_known');
    assert.equal(result[1].title, '群名称 oc_newgroup');
    assert.equal(result[2].repeated, true);
    assert.equal(result[3].error, null);
    assert.equal(result[3].title, '群名称未获取');
    assert.equal(result[3].nameLookup.status, 'unavailable');
    assert.doesNotMatch(JSON.stringify(result), /private diagnostic/);
    assert.ok(result[4].error);
    assert.equal(result[5].title, '文档标题');
    assert.equal(result[5].nameLookup.status, 'resolved');
    assert.equal(store.sources().length, 1);
    fail = false;
    calls.length = 0;
    const retried = await preview.preview(items);
    assert.deepEqual(calls, ['oc_failed']);
    assert.equal(retried[3].nameLookup.status, 'resolved');
    at += 5 * 60000;
    calls.length = 0;
    await preview.preview(items);
    assert.equal(calls.length, 4);
    assert.equal(
      (await preview.preview([{ url: 'oc_newgroup', title: '本次手工名称' }]))[0].title,
      '本次手工名称'
    );
    const confirmed = sourceImportItems(items, result);
    assert.equal(confirmed[1].title, '群名称 oc_newgroup');
    assert.equal(confirmed[0].title, undefined);
    assert.equal(confirmed[3].title, undefined);
    assert.equal(items[1].title, undefined);
    await assert.rejects(
      preview.preview(Array.from({ length: 101 }, () => ({ url: 'oc_other' }))),
      /1 至 100/
    );
    assert.equal(store.sources().length, 1);
  } finally {
    store.close();
  }
});

test('name lookup limits concurrent requests and stops starting requests after the preview deadline', async () => {
  const store = new DataStore(mkdtempSync(join(tmpdir(), 'luli-source-name-limit-')));
  try {
    let running = 0,
      peak = 0,
      calls = 0,
      at = Date.now();
    const preview = new SourcePreview(new SourceRegistry(store), {
      clock: () => at,
      timeoutMs: 20,
      sourceTitleReader: async () => {
        calls++;
        running++;
        peak = Math.max(peak, running);
        await new Promise(resolve => setImmediate(resolve));
        at += 20;
        running--;
        return '群名称';
      },
    });
    const rows = await preview.preview(
      Array.from({ length: 10 }, (_, i) => ({ url: 'oc_group' + i }))
    );
    assert.equal(peak, 4);
    assert.equal(calls, 4);
    assert.equal(rows.filter(row => row.nameLookup.status === 'unavailable').length, 6);
    assert.equal(store.sources().length, 0);
  } finally {
    store.close();
  }
});

test('browser and service preview share all three titles; confirmed import freezes titles into one task', async () => {
  const service = await startDataService({
    root: mkdtempSync(join(tmpdir(), 'luli-name-http-')),
    codeRoot: process.cwd(),
    automatic: false,
    sourceTitleReader: async row =>
      ({ chat: '预览的群名称', document: '预览的文档标题', meeting: '预览的会议标题' })[row.kind],
  });
  const base = 'http://127.0.0.1:' + service.port,
    client = new DataClient({ url: base, root: service.store.root });
  try {
    service.registry.setPolicy({
      kind: 'chat',
      version: service.registry.policy('chat').version,
      patch: { range: { from: '2026-10-29T00:00:00+08:00', to: '2026-11-12T00:00:00+08:00' } },
    });
    const items = parseSourceInputs(
      'oc_group1,oc_group1 https://example.larkoffice.com/docx/Doc https://example.larkoffice.com/minutes/Minute'
    );
    const { session } = await (await fetch(base + '/materials/api/session')).json();
    const response = await fetch(base + '/materials/api/source/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Luli-Data-Session': session },
      body: JSON.stringify({ items }),
    });
    assert.equal(response.status, 200);
    const browser = await response.json();
    const server = await client.request('/v1/source/preview', { items });
    assert.deepEqual(browser, server);
    assert.equal(browser.items[0].title, '预览的群名称');
    assert.equal(service.store.sources().length, 0);
    assert.equal(service.pipeline.list().total, 0);
    assert.equal(browser.items[2].title, '预览的文档标题');
    assert.equal(browser.items[3].title, '预览的会议标题');
    const payload = {
      requestId: 'confirmed-names',
      items: sourceImportItems(items, browser.items),
    };
    const imported = await client.request('/v1/source/import', payload);
    assert.deepEqual(
      service.store
        .sources()
        .map(row => row.title)
        .sort(),
      ['预览的会议标题', '预览的文档标题', '预览的群名称']
    );
    assert.equal(service.store.sources().length, 3);
    assert.equal(service.pipeline.list().total, 1);
    assert.equal(imported.task.counts.document, 1);
    assert.equal(imported.task.counts.meeting, 1);
    assert.equal(imported.task.counts.chat, 1);
    assert.equal((await client.request('/v1/source/import', payload)).taskId, imported.taskId);
  } finally {
    await service.close();
  }
});

test('title readers request only exact metadata for documents, wiki, sheets, chats, meetings and minutes', async () => {
  const cases = [
    [
      'https://example.larkoffice.com/docx/Doc',
      [
        'drive',
        'metas',
        'batch_query',
        '--data',
        JSON.stringify({ request_docs: [{ doc_token: 'Doc', doc_type: 'docx' }] }),
      ],
      { metas: [{ doc_token: 'Doc', doc_type: 'docx', title: '文档标题' }] },
      '文档标题',
    ],
    [
      'https://example.larkoffice.com/sheets/Sheet',
      [
        'drive',
        'metas',
        'batch_query',
        '--data',
        JSON.stringify({ request_docs: [{ doc_token: 'Sheet', doc_type: 'sheet' }] }),
      ],
      { metas: [{ doc_token: 'Sheet', doc_type: 'sheet', title: '表格标题' }] },
      '表格标题',
    ],
    [
      'https://example.larkoffice.com/wiki/Wiki',
      ['wiki', '+node-get', '--node-token', 'https://example.larkoffice.com/wiki/Wiki'],
      { node_token: 'Wiki', title: '知识库标题', obj_token: 'DoNotFollow' },
      '知识库标题',
    ],
    [
      'https://example.larkoffice.com/minutes/Minute',
      ['minutes', 'minutes', 'get', '--minute-token', 'Minute'],
      { minute: { token: 'Minute', title: '妙记标题' } },
      '妙记标题',
    ],
    [
      'https://applink.larkoffice.com/client/vctab/open?meetingId=1234567890123',
      ['vc', 'meeting', 'get', '--meeting-id', '1234567890123'],
      { meeting: { id: '1234567890123', topic: '会议主题' } },
      '会议主题',
    ],
    ['oc_group1', ['im', 'chats', 'get', '--chat-id', 'oc_group1'], { name: '群名称' }, '群名称'],
  ];
  for (const [url, expected, response, title] of cases) {
    let calls = 0;
    const value = await readSourceTitle(identifySource(url), {
      timeout: 1234,
      run: async (args, options) => {
        calls++;
        assert.deepEqual(args, expected);
        assert.equal(options.timeout, 1234);
        return response;
      },
    });
    assert.equal(value, title);
    assert.equal(calls, 1);
  }
});

test('missing and mismatched metadata cannot be presented as successful titles', async () => {
  const missing = [
    ['https://example.larkoffice.com/docx/Doc', { metas: [] }],
    ['https://example.larkoffice.com/minutes/Minute', { minute: { token: 'Minute', title: '' } }],
    ['https://example.larkoffice.com/wiki/Wiki', { node_token: 'Wiki' }],
  ];
  for (const [url, data] of missing)
    await assert.rejects(readSourceTitle(identifySource(url), { run: async () => data }), /未返回/);
  const mismatch = [
    [
      'https://example.larkoffice.com/docx/Doc',
      { metas: [{ doc_token: 'Other', doc_type: 'docx', title: '其他文档' }] },
    ],
    ['https://example.larkoffice.com/wiki/Wiki', { node_token: 'Other', title: '其他知识库文档' }],
    [
      'https://example.larkoffice.com/minutes/Minute',
      { minute: { token: 'Other', title: '其他妙记' } },
    ],
    [
      'https://applink.larkoffice.com/client/vctab/open?meetingId=1234567890123',
      { meeting: { id: '9999999999999', topic: '其他会议' } },
    ],
  ];
  for (const [url, data] of mismatch)
    await assert.rejects(
      readSourceTitle(identifySource(url), { run: async () => data }),
      /来源不一致/
    );
  await assert.rejects(
    readSourceTitle(
      { url: 'https://untrusted.example/docx/Doc' },
      {
        run: async () => {
          assert.fail('untrusted URL must not be read');
        },
      }
    ),
    /请使用/
  );
});

test('unavailable titles use type-specific placeholders, preserve manual labels and never fall back to a URL', async () => {
  const store = new DataStore(mkdtempSync(join(tmpdir(), 'luli-title-unavailable-')));
  try {
    const registry = new SourceRegistry(store),
      url = 'https://example.larkoffice.com/docx/Doc';
    registry.register({ url });
    const items = [
      { url },
      { url: 'https://example.larkoffice.com/wiki/Wiki', title: '手工说明' },
      { url: 'https://example.larkoffice.com/minutes/Minute' },
      { url: 'oc_group1' },
    ];
    const preview = new SourcePreview(registry, {
      sourceTitleReader: async () => {
        throw Error('raw platform response');
      },
    });
    const rows = await preview.preview(items);
    assert.deepEqual(
      rows.map(row => row.title),
      ['文档标题未获取', '手工说明', '会议标题未获取', '群名称未获取']
    );
    assert.ok(rows.every(row => row.error === null && row.nameLookup.status === 'unavailable'));
    assert.doesNotMatch(JSON.stringify(rows), /raw platform response/);
    assert.deepEqual(sourceImportItems(items, rows), items);
    assert.equal(store.sources().length, 1);
    const resolved = await new SourcePreview(registry, {
      sourceTitleReader: async () => '真实文档标题',
    }).preview([
      {
        url: 'https://example.larkoffice.com/docx/New',
        title: 'https://example.larkoffice.com/docx/New',
      },
    ]);
    assert.equal(resolved[0].title, '真实文档标题');
    assert.equal(
      sourceImportItems(
        [
          {
            url: 'https://example.larkoffice.com/docx/New',
            title: 'https://example.larkoffice.com/docx/New',
          },
        ],
        resolved
      )[0].title,
      '真实文档标题'
    );
  } finally {
    store.close();
  }
});
