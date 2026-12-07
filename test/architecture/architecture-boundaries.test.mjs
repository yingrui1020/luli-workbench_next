import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { dataDirectory } from '../../src/runtime/data-directory.mjs';
import { workspaceLibrary } from '../../src/workbench/queries/workspace-library.mjs';
import {
  startDataService,
  DataClient as CompatibleClient,
} from '../../src/materials/store/data-service.mjs';
import { DataClient } from '../../src/clients/data-client.mjs';
import { resolveSavedMaterials } from '../../public/materials/extraction-dialog.mjs';

const project = resolve(import.meta.dirname, '../..');

test('runtime code does not depend on development examples, domain rules do not depend on pages, and root keeps only entrypoints', () => {
  const rootEntries = readdirSync(project)
    .filter(name => name.endsWith('.mjs'))
    .sort();
  assert.deepEqual(rootEntries, [
    'agent.mjs',
    'data-mcp.mjs',
    'data-server.mjs',
    'mcp-server.mjs',
    'server.mjs',
  ]);
  const under = folder =>
    readdirSync(join(project, folder), { recursive: true })
      .filter(name => name.endsWith('.mjs') && !name.split('/').includes('vendor'))
      .map(name => join(folder, name));
  const files = [...rootEntries, ...under('src'), ...under('public')];
  for (const file of files) {
    const source = readFileSync(join(project, file), 'utf8');
    for (const match of source.matchAll(/(?:from\s+|\bimport\s*(?:\(\s*)?)['"](\.[^'"]+)['"]/g)) {
      const target = relative(project, resolve(project, dirname(file), match[1]));
      assert.doesNotMatch(target, /^(?:docs\/design|demos|test)\//, file + ' imports ' + target);
      if (file.startsWith('src/'))
        assert.doesNotMatch(target, /^public\//, file + ' imports ' + target);
      if (file.startsWith('src/clients/'))
        assert.doesNotMatch(
          target,
          /^(?:data-service\.mjs|data-store\.mjs|src\/materials\/)/,
          file + ' imports ' + target
        );
    }
  }
});

test('both entry points reject a data root inside the source tree before opening it', async () => {
  const base = mkdtempSync(join(tmpdir(), 'luli-dir-boundaries-')),
    code = join(base, 'app'),
    alias = join(base, 'linked');
  mkdirSync(code);
  symlinkSync(code, alias, 'dir');
  assert.equal(
    dataDirectory(join(base, 'app-data', 'new'), code),
    join(realpathSync(base), 'app-data', 'new')
  );
  for (const invalid of [
    code,
    base,
    join(base, 'away', '..', 'app', 'db'),
    join(alias, 'new', 'db'),
  ]) {
    assert.throws(() => dataDirectory(invalid, code), /独立于代码目录/);
    await assert.rejects(
      startDataService({ root: invalid, codeRoot: code, automatic: false }),
      /独立于代码目录/
    );
  }
  assert.equal(existsSync(join(code, 'new')), false);
  mkdirSync(join(code, '.git'));
  writeFileSync(join(code, 'server.mjs'), '');
  writeFileSync(join(code, 'data-server.mjs'), '');
  const installed = join(code, 'versions', 'current');
  mkdirSync(installed, { recursive: true });
  assert.throws(() => dataDirectory(join(code, 'src', 'db'), installed), /独立于代码目录/);
  // A regular file as the parent also makes an accidental write to the checkout impossible.
  const unsafe = join(project, 'package.json', 'example-data');
  const env = {
    ...process.env,
    LULI_CONFIG_FILE: join(base, 'no-config.json'),
    LULI_DATA_ROOT: unsafe,
    LULI_MATERIAL_ROOT: unsafe,
  };
  for (const entry of ['server.mjs', 'data-server.mjs']) {
    const child = spawnSync(process.execPath, [join(project, entry)], {
      env,
      encoding: 'utf8',
      timeout: 8000,
    });
    assert.equal(child.status, 1);
    assert.match(child.stderr, /数据目录须独立于代码目录/);
  }
});

test('standalone materials serves the shared Markdown modules and blocks private modules', async t => {
  const root = mkdtempSync(join(tmpdir(), 'luli-standalone-reading-'));
  const data = await startDataService({ root, automatic: false });
  t.after(() => data.close());
  const dataOrigin = 'http://127.0.0.1:' + data.port;
  const source = { id: 'lantern', title: '纸灯展验收', kind: 'document' };
  const saved = data.store.saveSource(source, {
    source,
    blocks: [{ id: 'mark', type: 'paragraph', text: '东入口使用圆形标牌。' }],
  });
  assert.equal(CompatibleClient, DataClient);
  const client = new DataClient({ url: dataOrigin, root });
  const detail = await client.request(
    '/v1/library/material?' +
      new URLSearchParams({ id: source.id, snapshotId: saved.snapshotId, usage: 'all' })
  );
  assert.equal(detail.items[0].text, '东入口使用圆形标牌。');
  const start = dataOrigin + '/materials/assets/';
  const renderer = new URL('core/reading-markdown.mjs', start);
  const response = await fetch(renderer);
  assert.equal(response.status, 200);
  const body = await response.text();
  const shared = body.match(/from '([^']*markdown-structure\.mjs)'/)[1];
  const structure = new URL(shared, renderer);
  const pure = await fetch(structure);
  assert.equal(pure.status, 200);
  assert.equal(
    await pure.text(),
    readFileSync(join(project, 'src/shared/markdown-structure.mjs'), 'utf8')
  );
  const vendor = await fetch(new URL('./vendor/marked.esm.mjs', structure));
  assert.equal(vendor.status, 200);
  assert.equal(
    await vendor.text(),
    readFileSync(join(project, 'src/shared/vendor/marked.esm.mjs'), 'utf8')
  );
  const privateModule = await fetch(new URL('../clients/data-client.mjs', structure));
  assert.ok(privateModule.status >= 400);
});

test('batched browser selections preserve all named versions and do not fetch when empty', async () => {
  const ids = Array.from({ length: 104 }, (_, i) => 'item-' + i + '~version'),
    calls = [];
  const api = async (path, input) => {
    assert.equal(path, '/api/ontology/materials/resolve?ontology=paper');
    calls.push(input.ids.length);
    return { items: input.ids };
  };
  assert.deepEqual(await resolveSavedMaterials(api, 'paper', []), []);
  assert.deepEqual(await resolveSavedMaterials(api, 'paper', [...ids, ids[0]]), ids);
  assert.deepEqual(calls, [100, 4]);
});

test('cross-module library supplies only exact project or knowledge citations before matching and pagination', async () => {
  const rows = ['a', 'b', 'c', 'd'].map(id => ({ id, sourceId: id, snapshotId: 'v' + id }));
  const store = {
    snapshot: { records: [{ id: 'guide', name: '纸灯展', kind: 'ontology' }] },
    materialRelations: {
      lists: id => (id === 'c' ? [] : [{ id: 'guide', name: '纸灯展' }]),
      linked: (ontology, id) => ontology === 'guide' && id !== 'c',
      citations: id => (id === 'c' ? [{ blockId: 'claim-evidence' }] : []),
    },
  };
  const projects = {
    recordReferences: id => ({
      following: ['project'],
      citations: id === 'a' ? [{ blockId: 'progress' }] : [],
    }),
  };
  const client = {
    async request(path, body) {
      if (path === '/v1/library/search') {
        const ids = body.recordScope.map(r => r.sourceId);
        if (body.tag === 'cited')
          assert.deepEqual(
            body.recordScope.map(r => r.blockIds),
            [['progress'], ['claim-evidence']]
          );
        const filtered = rows.filter(row => ids.includes(row.id));
        return {
          items: filtered.slice(1, 2),
          total: filtered.length,
          offset: 1,
          nextOffset: filtered.length > 2 ? 2 : null,
        };
      }
      const p = new URL(path, 'http://local.invalid').searchParams,
        offset = Number(p.get('offset'));
      assert.equal(p.get('records'), 'workspace-records');
      assert.equal(p.has('q'), false);
      return {
        items: rows.slice(offset, offset + 2),
        total: 4,
        nextOffset: offset === 0 ? 2 : null,
      };
    },
  };
  const read = tag =>
    workspaceLibrary(new URLSearchParams({ records: 'workspace', tag, offset: '1', limit: '1' }), {
      client,
      store,
      projects,
    });
  const cited = await read('cited');
  assert.equal(cited.total, 2);
  assert.deepEqual(
    cited.items.map(r => r.id),
    ['c']
  );
  assert.equal(cited.nextOffset, null);
  const linked = await read('ontology:guide');
  assert.equal(linked.total, 3);
  assert.deepEqual(
    linked.items.map(r => r.id),
    ['b']
  );
  assert.equal(linked.nextOffset, 2);
});
