import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { ContactDirectory } from '../../src/people/contact-directory.mjs';
import { personAvatar, mountPersonAvatars } from '../../public/people/person-avatar.mjs';
import { AppError } from '../../src/shared/storage-utils.mjs';

const image = {
  mime: 'image/png',
  data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
};
const account = {
  provider: 'feishu',
  tenant: 'default',
  scope: 'lark-app:cli_test',
  openId: 'ou_test',
};

test('avatars use the exact account namespace, coalesce reads and expire without changing identity', async () => {
  let calls = 0;
  const directory = new ContactDirectory(process.cwd(), {
    avatarReader: async accounts => {
      calls++;
      assert.deepEqual(accounts, [account]);
      await setImmediate();
      return image;
    },
  });
  const [a, b] = await Promise.all([
    directory.avatar([account]),
    directory.avatar([{ ...account, displayName: '另一个展示名' }]),
  ]);
  assert.deepEqual(a, b);
  assert.equal(calls, 1);
  assert.equal(a.mime, 'image/png');
  directory.avatars.values().next().value.expiresAt = 0;
  await directory.avatar([account]);
  assert.equal(calls, 2);
});

test('avatar loading limits parallel reads, caches failures and rejects non-images', async () => {
  let active = 0,
    peak = 0;
  const directory = new ContactDirectory(process.cwd(), {
    avatarReader: async () => {
      active++;
      peak = Math.max(peak, active);
      await setImmediate();
      active--;
      return image;
    },
  });
  await Promise.all(
    Array.from({ length: 25 }, (_, index) =>
      directory.avatar([{ ...account, openId: 'ou_' + index }])
    )
  );
  assert.equal(peak, 4);
  assert.equal(directory.avatarActive, 0);
  assert.equal(directory.avatarWaiters.length, 0);
  let calls = 0;
  const denied = new ContactDirectory(process.cwd(), {
    avatarReader: async () => {
      calls++;
      throw new AppError('头像读取失败', 503);
    },
  });
  for (let i = 0; i < 2; i++) await assert.rejects(denied.avatar([account]), /头像读取失败/);
  assert.equal(calls, 1);
  for (const invalid of [
    { mime: 'image/svg+xml', data: Buffer.from('<svg/>').toString('base64') },
    { ...image, mime: 'image/jpeg' },
    { ...image, data: image.data + '!' },
    { ...image, data: Buffer.alloc(256 * 1024 + 1).toString('base64') },
  ]) {
    await assert.rejects(
      new ContactDirectory(process.cwd(), { avatarReader: async () => invalid }).avatar([account]),
      /图片无效/
    );
  }
  await assert.rejects(directory.avatar([]), /没有可读取/);
});

test('the same issued candidate supports selection and avatar reads; UI failures retain initials', async () => {
  const directory = new ContactDirectory(process.cwd(), {
    reader: async () => ({ items: [{ name: '甲', account }], hasMore: false }),
  });
  const { items } = await directory.search('甲');
  assert.deepEqual(directory.resolve([items[0].selectionId]), [account]);
  const candidate = personAvatar(items[0], { selectionId: items[0].selectionId });
  assert.match(candidate, /contacts\/avatar\?selectionId=/);
  assert.doesNotMatch(candidate, /ou_test/);
  const manual = personAvatar({ id: 'manual', name: '<甲>', accounts: [] });
  assert.doesNotMatch(manual, /<img/);
  assert.match(manual, /&lt;/);
  const linked = personAvatar({ id: 'p', name: '甲', accounts: [account], hasAvatar: true });
  assert.match(linked, /people\/avatar\?id=p/);
  assert.match(linked, /alt=""/);
  assert.match(linked, /loading="lazy"/);
  assert.match(linked, /data-preview-src="[^\"]+size=large/);
  assert.match(linked, /aria-label="查看甲的大头像"/);
  const listeners = new Map(),
    button = { disabled: true },
    imageNode = {
      complete: false,
      closest: () => button,
      addEventListener: (event, listener) => listeners.set(event, listener),
    };
  mountPersonAvatars({ querySelectorAll: () => [imageNode] });
  listeners.get('load')();
  assert.equal(button.disabled, false);
  listeners.get('error')();
  assert.equal(imageNode.hidden, true);
  assert.equal(button.disabled, true);
  directory.candidates.get(items[0].selectionId).expiresAt = 0;
  assert.throws(() => directory.resolve([items[0].selectionId]), /已过期/);
});

test('large portraits are requested on demand and cached separately from list thumbnails', async () => {
  const sizes = [],
    directory = new ContactDirectory(process.cwd(), {
      avatarReader: async (accounts, { size }) => {
        sizes.push(size);
        return image;
      },
    });
  await directory.avatar([account]);
  await directory.avatar([account], { size: 'large' });
  await directory.avatar([account]);
  await directory.avatar([account], { size: 'large' });
  assert.deepEqual(sizes, ['small', 'large']);
  await assert.rejects(directory.avatar([account], { size: 'invalid' }), /尺寸无效/);
});
