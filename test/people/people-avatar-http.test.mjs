import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startDataService, DataClient } from '../../src/materials/store/data-service.mjs';

test('person and candidate avatar routes return images through the existing access boundary without writing people', async () => {
  const account = {
    provider: 'feishu',
    tenant: 'default',
    scope: 'lark-app:cli_test',
    openId: 'ou_test',
  };
  const image = {
    mime: 'image/png',
    data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
  };
  let reads = 0;
  const sizes = [];
  const service = await startDataService({
    root: mkdtempSync(join(tmpdir(), 'luli-avatar-http-')),
    codeRoot: process.cwd(),
    automatic: false,
    contactDirectoryOptions: {
      reader: async () => ({ items: [{ name: '甲', account }], hasMore: false }),
      avatarReader: async (accounts, { size }) => {
        assert.deepEqual(accounts, [account]);
        sizes.push(size);
        reads++;
        return image;
      },
    },
  });
  const base = 'http://127.0.0.1:' + service.port,
    client = new DataClient({ url: base, root: service.store.root });
  try {
    let person = service.people.command({
      operationId: 'person',
      action: 'create',
      name: '甲',
      accounts: [account],
    });
    person = service.people.command(
      {
        operationId: 'verify',
        action: 'verify',
        id: person.id,
        version: person.version,
        reason: '已核对',
      },
      { actor: 'human' }
    );
    const before = service.people.detail(person.id),
      changes = await client.request('/v1/changes');
    const path = '/v1/people/avatar?' + new URLSearchParams({ id: person.id });
    assert.equal((await fetch(base + path)).status, 403);
    assert.equal(
      (
        await fetch(base + path.replace('/v1/', '/materials/api/'), {
          headers: { Origin: 'https://foreign.example' },
        })
      ).status,
      403
    );
    const file = await client.file(path);
    assert.equal(file.mime, image.mime);
    assert.equal(file.bytes.toString('base64'), image.data);
    const response = await fetch(base + path.replace('/v1/', '/materials/api/'));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cross-origin-resource-policy'), 'same-origin');
    assert.equal(response.headers.get('cache-control'), 'public, max-age=86400');
    const candidates = await client.request('/v1/contacts?q=甲'),
      selectionId = candidates.items[0].selectionId;
    assert.equal(
      (
        await client.file('/v1/contacts/avatar?' + new URLSearchParams({ selectionId }))
      ).bytes.toString('base64'),
      image.data
    );
    assert.equal(reads, 1);
    assert.equal((await client.file(path + '&size=large')).bytes.toString('base64'), image.data);
    assert.deepEqual(sizes, ['small', 'large']);
    assert.equal(
      (await fetch(base + path.replace('/v1/', '/materials/api/') + '&size=invalid')).status,
      400
    );
    assert.equal(
      (await fetch(base + '/materials/api/contacts/avatar?selectionId=forged')).status,
      409
    );
    assert.equal((await fetch(base + '/materials/api/people/avatar?id=missing')).status, 404);
    const manual = service.people.command({
      operationId: 'manual',
      action: 'create',
      name: '手工人员',
    });
    assert.equal((await fetch(base + '/materials/api/people/avatar?id=' + manual.id)).status, 404);
    await assert.rejects(client.file('/v1/people/avatar?id=' + manual.id), /没有可读取头像/);
    assert.deepEqual(service.people.detail(person.id), before);
    assert.equal((await client.request('/v1/changes')).items.length, changes.items.length + 1); // Only the manual create wrote a change.
    assert.equal((await fetch(base + '/materials/assets/people/person-avatar.mjs')).status, 200);
    assert.equal((await fetch(base + '/materials/assets/core/image-viewer.mjs')).status, 200);
    await assert.rejects(client.file('/v1/people?url=https://foreign.example'), /路径无效/);
  } finally {
    await service.close();
  }
});
