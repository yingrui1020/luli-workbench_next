import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  applyLarkConfig,
  defaultLarkTenant,
  extractLarkTenant,
  isLarkHost,
} from '../../src/shared/storage-utils.mjs';
import { DataStore, sourceIdentity } from '../../src/materials/store/data-store.mjs';
import { SourceRegistry, identifySource } from '../../src/materials/store/source-registry.mjs';
import { ChatAvatars } from '../../src/people/chat-avatars.mjs';

async function withLarkEnv(overrides, fn) {
  const prevTenant = process.env.LULI_LARK_TENANT;
  const prevDomains = process.env.LULI_LARK_DOMAINS;
  try {
    if (overrides.LULI_LARK_TENANT === undefined) delete process.env.LULI_LARK_TENANT;
    else process.env.LULI_LARK_TENANT = overrides.LULI_LARK_TENANT;
    if (overrides.LULI_LARK_DOMAINS === undefined) delete process.env.LULI_LARK_DOMAINS;
    else process.env.LULI_LARK_DOMAINS = overrides.LULI_LARK_DOMAINS;
    return await fn();
  } finally {
    if (prevTenant === undefined) delete process.env.LULI_LARK_TENANT;
    else process.env.LULI_LARK_TENANT = prevTenant;
    if (prevDomains === undefined) delete process.env.LULI_LARK_DOMAINS;
    else process.env.LULI_LARK_DOMAINS = prevDomains;
  }
}

test('open-source default works with zero tenant config, extracts URL subdomain, and rejects unknown hosts', async () => {
  await withLarkEnv({}, async () => {
    assert.equal(defaultLarkTenant(), 'default');
    assert.equal(isLarkHost('team.feishu.cn'), true);
    assert.equal(isLarkHost('team.larkoffice.com'), true);
    assert.equal(isLarkHost('team.larksuite.com'), true);
    assert.equal(isLarkHost('team.private-lark.example'), false);

    const doc = identifySource('https://acme.larkoffice.com/docx/DocToken123');
    assert.equal(doc.tenant, 'acme');
    assert.match(doc.identity, /^feishu:entry:[a-f0-9]{64}$/);
    assert.equal(
      sourceIdentity({ url: 'https://acme.larkoffice.com/minutes/Min123' }),
      'feishu:acme:minutes:Min123'
    );

    const chat = identifySource(
      'https://applink.feishu.cn/client/chat/open?openChatId=oc_default123'
    );
    assert.equal(chat.tenant, 'default');
    assert.equal(chat.identity, 'feishu:default:chat:oc_default123');

    assert.equal(
      sourceIdentity({ kind: 'meeting', meetingId: '1234567890' }),
      'feishu:default:meeting:1234567890'
    );
    assert.throws(
      () => identifySource('https://team.private-lark.example/docx/DocToken123'),
      /飞书／Lark/
    );
  });
});

test('an upgrade with the fallback tenant cannot split an existing meeting history', async () => {
  const root = mkdtempSync(join(tmpdir(), 'luli-meeting-upgrade-'));
  const url = 'https://applink.feishu.cn/client/vctab/open?meetingId=12345678901234';
  let original;
  await withLarkEnv({ LULI_LARK_TENANT: 'legacycorp' }, async () => {
    const store = new DataStore(root);
    try {
      const { source } = new SourceRegistry(store).register({ url });
      original = store.saveSource(source, { source, blocks: [{ id: 'speech', text: '虚构发言' }] });
    } finally {
      store.close();
    }
  });
  await withLarkEnv({}, async () => {
    const store = new DataStore(root);
    try {
      const registry = new SourceRegistry(store);
      assert.match(registry.preview([url])[0].error, /larkTenant/);
      assert.throws(() => registry.register({ url }), /larkTenant/);
      assert.equal(store.sources().length, 1);
      applyLarkConfig({ larkTenant: 'legacycorp' });
      const existing = registry.register({ url });
      assert.equal(existing.created, false);
      assert.equal(existing.source.id, original.id);
      assert.equal(existing.source.snapshotId, original.snapshotId);
      process.env.LULI_LARK_TENANT = 'anothercorp';
      assert.equal(registry.register({ url }).created, true);
    } finally {
      store.close();
    }
  });
});

test('configured tenant and custom private domains preserve legacy identities across JS and Python', async () => {
  await withLarkEnv({}, async () => {
    applyLarkConfig({ larkTenant: 'legacycorp', larkDomains: ['lark.private.example'] });
    assert.equal(defaultLarkTenant(), 'legacycorp');
    assert.equal(isLarkHost('team.lark.private.example'), true);
    assert.equal(isLarkHost('lark.private.example'), true);
    assert.equal(extractLarkTenant('team.lark.private.example'), 'team');
    assert.equal(extractLarkTenant('lark.private.example'), 'legacycorp');

    // Legacy chat & meeting records resolve to the configured tenant for dedup & avatar checks
    const chat = identifySource(
      'https://applink.lark.private.example/client/chat/open?openChatId=oc_legacy999'
    );
    assert.equal(chat.tenant, 'legacycorp');
    assert.equal(chat.identity, 'feishu:legacycorp:chat:oc_legacy999');

    const privateDoc = identifySource('https://team.lark.private.example/docx/PrivateDoc888');
    assert.equal(privateDoc.tenant, 'team');
    assert.match(privateDoc.identity, /^feishu:entry:[a-f0-9]{64}$/);
    assert.equal(
      sourceIdentity({ url: 'https://team.lark.private.example/minutes/PrivateMin888' }),
      'feishu:team:minutes:PrivateMin888'
    );

    const store = new DataStore(mkdtempSync(join(tmpdir(), 'luli-lark-tenant-')));
    try {
      const registry = new SourceRegistry(store);
      const { source } = registry.register({ url: 'oc_legacy999' });
      assert.equal(source.tenant, 'legacycorp');
      assert.equal(source.identity, 'feishu:legacycorp:chat:oc_legacy999');
      let seenInput = null;
      const avatars = new ChatAvatars(process.cwd(), {
        store,
        registry,
        reader: async input => {
          seenInput = input;
          return { mime: 'image/png', data: 'iVBORw0KGgo=' };
        },
      });
      await avatars.avatar(source.id);
      assert.deepEqual(seenInput, { chatId: 'oc_legacy999', tenant: 'legacycorp' });
    } finally {
      store.close();
    }

    // Python collectors honor the same environment variables
    const pyOut = execFileSync(
      'python3',
      [
        '-B',
        '-c',
        'import json, sys; sys.path.insert(0, "scripts/collectors"); import lark_identity as li; ' +
          'print(json.dumps({"tenant": li.default_tenant(), "pub": li.is_lark_host("a.feishu.cn"), ' +
          '"priv": li.is_lark_host("team.lark.private.example"), "other": li.is_lark_host("evil.example")}))',
      ],
      { env: process.env, encoding: 'utf8' }
    );
    assert.deepEqual(JSON.parse(pyOut), {
      tenant: 'legacycorp',
      pub: true,
      priv: true,
      other: false,
    });
  });
});
