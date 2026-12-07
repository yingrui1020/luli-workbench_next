import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DataStore } from '../../src/materials/store/data-store.mjs';
import { MaterialLibrary } from '../../src/materials/store/material-library.mjs';
import { startDataService, DataClient } from '../../src/materials/store/data-service.mjs';

const temp = () => mkdtempSync(join(tmpdir(), 'luli-materials-'));
function snapshot(id, text) {
  return {
    source: { id, title: '商品成长' },
    blocks: [{ id: 'p1', text }],
    comments: [
      {
        id: 'c1',
        reply_list: {
          replies: [{ content: { elements: [{ text_run: { text: '评论中的小蓝鲸' } }] } }],
        },
      },
    ],
    media: [],
  };
}

test('Chinese full text search returns exact versions, positions and native comment text', () => {
  const store = new DataStore(temp()),
    library = new MaterialLibrary(store);
  try {
    const source = {
        id: 'one',
        url: 'https://example.larkoffice.com/docx/test',
        title: '商品成长',
        capturedAt: '2026-11-01T00:00:00Z',
      },
      old = store.saveSource(source, snapshot('one', '旧的灰鲸原文'));
    const current = store.saveSource(
      { ...source, capturedAt: '2026-11-02T00:00:00Z' },
      snapshot('one', '新的增长原文')
    );
    assert.equal(library.list({ q: '灰鲸' }).total, 0);
    assert.equal(library.list({ q: '灰鲸', history: true }).items[0].snapshotId, old.snapshotId);
    const hit = library.list({ q: '增长' }).items[0];
    assert.equal(hit.snapshotId, current.snapshotId);
    assert.equal(hit.matches[0].blockId, 'p1');
    assert.deepEqual(
      library.list({ q: '商品成长' }).items[0].matches.map(m => m.position),
      [-1],
      'a title match must not claim unrelated body paragraphs as hits'
    );
    assert.equal(library.list({ q: '小蓝鲸' }).items[0].matches[0].section, 'comments');
    assert.equal(library.list({ q: '增长', from: '2026-11-03' }).total, 0);
    assert.equal(library.list({ kind: 'document' }).total, 1);
    assert.equal(
      library.detail({ id: source.id, snapshotId: old.snapshotId }).items[0].text,
      '旧的灰鲸原文'
    );
  } finally {
    store.close();
  }
});

test('independent page APIs share library data, require same-origin session writes, and expose no service token', async () => {
  const service = await startDataService({
      root: temp(),
      codeRoot: process.cwd(),
      automatic: false,
    }),
    base = 'http://127.0.0.1:' + service.port,
    client = new DataClient({ url: base, root: service.store.root });
  try {
    service.store.saveSource(
      { id: 'ui', title: '页面资料', kind: 'document' },
      snapshot('ui', '可查询的原文')
    );
    const html = await fetch(base + '/materials/');
    assert.equal(html.status, 200);
    assert.match(await html.text(), /core\/materials\.mjs/);
    assert.equal(
      (await fetch(base + '/materials/', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status,
      200,
      'opening the local page from an external app is allowed'
    );
    assert.equal(
      (
        await fetch(base + '/materials/api/session', {
          headers: { 'Sec-Fetch-Site': 'cross-site' },
        })
      ).status,
      403
    );
    assert.equal((await client.request('/v1/materials?q=' + encodeURIComponent('原文'))).total, 0);
    service.registry.setSource({ id: 'ui', version: 0, role: 'current' }, { actor: 'human' });
    const listed = await (
      await fetch(base + '/materials/api/materials?q=' + encodeURIComponent('原文'))
    ).json();
    assert.equal(listed.total, 1);
    assert.equal(
      (await client.request('/v1/materials?q=' + encodeURIComponent('原文'))).items[0].id,
      listed.items[0].id
    );
    assert.equal(
      (await fetch(base + '/materials/api/collection-tasks', { method: 'POST', body: '{}' }))
        .status,
      403
    );
    assert.equal(
      (
        await fetch(base + '/materials/api/materials', {
          headers: { Origin: 'https://evil.example' },
        })
      ).status,
      403
    );
    assert.equal(
      (await fetch(base + '/materials/api/sources/refresh', { method: 'POST', body: '{}' })).status,
      404
    );
    const boot = await (await fetch(base + '/materials/api/session')).json();
    assert.notEqual(
      boot.session,
      readFileSync(join(service.store.root, 'runtime/service-token'), 'utf8')
    );
  } finally {
    await service.close();
  }
});
