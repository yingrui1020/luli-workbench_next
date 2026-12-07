import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  distributionBins,
  messageDistribution,
} from '../../public/materials/chat-distribution.mjs';
import { ChatAvatars } from '../../src/people/chat-avatars.mjs';
import { startDataService, DataClient } from '../../src/materials/store/data-service.mjs';
import { chatAvatar } from '../../public/people/person-avatar.mjs';

const range = { from: '2026-10-28T16:00:00Z', to: '2026-11-11T16:00:00Z' },
  asOf = Date.parse('2026-11-17T00:00:00Z');
const image = {
  mime: 'image/png',
  data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
};

test('calendar bins retain empty days, distinguish uncovered intervals and preserve partial counts', () => {
  const gaps = [{ from: '2026-10-30T04:00:00Z', to: '2026-10-30T16:00:00Z' }];
  const { bins } = distributionBins(
    [
      { date: '2026-10-29', count: 4 },
      { date: '2026-10-30', count: 2 },
    ],
    range,
    gaps,
    asOf
  );
  assert.equal(bins.length, 14);
  assert.equal(bins[0].count, 4);
  assert.equal(bins[0].missing, false);
  assert.equal(bins[1].count, 2);
  assert.equal(bins[1].missing, true);
  assert.equal(bins[2].count, 0);
  assert.equal(bins[2].missing, false);
  assert.equal(bins.at(-1).to, Date.parse(range.to));
});

test('long ranges keep every saved count in at most 24 columns without truncating older peaks', () => {
  const values = Array.from({ length: 365 }, (_, index) => ({
    date: new Date(Date.UTC(2025, 0, 1 + index)).toISOString().slice(0, 10),
    count: index === 0 ? 1000 : 1,
  }));
  const result = distributionBins(
    values,
    { from: '2024-12-31T16:00:00Z', to: '2025-12-31T16:00:00Z' },
    [],
    asOf
  );
  assert.ok(result.bins.length <= 24);
  assert.ok(result.step > 1);
  assert.equal(
    result.bins.reduce((sum, bin) => sum + bin.count, 0),
    1364
  );
  assert.ok(result.bins[0].count >= 1000);
});

test('unknown coverage is not claimed empty; end-exclusive and open ranges use Shanghai dates', () => {
  const unknown = distributionBins(
    [
      { date: '2026-11-01', count: 2 },
      { date: '2026-11-03', count: 1 },
    ],
    {},
    [],
    asOf
  );
  assert.equal(unknown.bins[1].unknown, true);
  assert.equal(unknown.bins[1].count, 0);
  const open = distributionBins(
    [],
    { from: '2026-11-01T16:00:00Z' },
    [],
    Date.parse('2026-11-03T01:00:00Z')
  );
  assert.equal(open.bins.length, 2);
  assert.equal(open.bins.at(-1).to, Date.parse('2026-11-03T01:00:00Z'));
  const html = messageDistribution({
    id: 'safe',
    messageDistribution: [{ date: '2026-11-01', count: 1 }],
    messageRange: range,
    gaps: [],
  });
  assert.doesNotMatch(html, /style=|横向滚动/);
  assert.match(html, /2026-10-29：范围内无消息/);
});

test('group images bind to registered source identity, coalesce reads and reject scope or size changes', async () => {
  let allowed = true,
    calls = 0;
  const source = { id: 'group', kind: 'chat', tenant: 'default', chatId: 'oc_group' },
    store = { getSource: id => (id === 'group' || id === 'alias' ? source : null) };
  const avatars = new ChatAvatars(process.cwd(), {
    store,
    registry: { inScope: () => allowed },
    reader: async input => {
      calls++;
      assert.deepEqual(input, { tenant: 'default', chatId: 'oc_group' });
      return image;
    },
  });
  const [a, b] = await Promise.all([avatars.avatar('group'), avatars.avatar('alias')]);
  assert.deepEqual(a, b);
  assert.equal(calls, 1);
  await assert.rejects(avatars.avatar('unknown'), /范围/);
  await assert.rejects(avatars.avatar('group', { size: 'original' }), /尺寸/);
  allowed = false;
  await assert.rejects(avatars.avatar('group'), /范围/);
  assert.equal(calls, 1);
  const markup = chatAvatar({ id: 'group', title: '<群>' });
  assert.match(markup, /chats\/avatar\?id=group/);
  assert.match(markup, /&lt;群&gt;/);
  assert.match(markup, /size=large/);
});

test('group avatar HTTP and service bridges expose images only for known groups and retain request protection', async () => {
  const sizes = [],
    service = await startDataService({
      root: mkdtempSync(join(tmpdir(), 'luli-chat-avatar-')),
      codeRoot: process.cwd(),
      automatic: false,
      chatAvatarReader: async (source, { size }) => {
        sizes.push(size);
        return image;
      },
    });
  try {
    const { source } = service.registry.register({
      url: 'https://applink.feishu.cn/client/chat/open?openChatId=oc_testgroup',
      title: '测试群',
    });
    const base = `http://127.0.0.1:${service.port}`,
      path = '/materials/api/chats/avatar?id=' + source.id;
    const response = await fetch(base + path);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.from(image.data, 'base64'));
    assert.equal(
      (await fetch(base + path, { headers: { Origin: 'https://other.example' } })).status,
      403
    );
    assert.equal((await fetch(base + '/materials/api/chats/avatar?id=unknown')).status, 404);
    const client = new DataClient({ url: base, root: service.store.root });
    assert.equal((await client.file('/v1/chats/avatar?id=' + source.id)).mime, 'image/png');
    const large = await client.assetResponse('/v1/chats/avatar?id=' + source.id + '&size=large');
    assert.equal(large.status, 200);
    assert.deepEqual(sizes, ['small', 'large']);
  } finally {
    await service.close();
  }
});
