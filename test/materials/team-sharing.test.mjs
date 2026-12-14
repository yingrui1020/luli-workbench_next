import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DataStore } from '../../src/materials/store/data-store.mjs';
import { SourceRegistry } from '../../src/materials/store/source-registry.mjs';
import { PeopleStore } from '../../src/people/people-store.mjs';
import { CollectionPipeline } from '../../src/materials/sync/collection-pipeline.mjs';
import { TeamSharing } from '../../src/materials/sharing/team.mjs';
import { createFeishu, randomId } from '../../src/materials/sharing/feishu.mjs';
import { mockFeishu, fixtureConfig } from '../support/team-feishu.mjs';

function setup(t) {
  const store = new DataStore(mkdtempSync(join(tmpdir(), 'team-data-'))),
    registry = new SourceRegistry(store),
    people = new PeopleStore(store);
  const remote = mockFeishu();
  const config = fixtureConfig();
  const sharing = new TeamSharing({
    store,
    registry,
    people,
    config,
    provider: createFeishu(config, remote.request),
  });
  const pipeline = new CollectionPipeline(store, { registry, people, sharing, automatic: false });
  sharing.attach(pipeline);
  t.after(async () => {
    await pipeline.close();
    store.close();
  });
  const call = (session, command, input) => sharing.handle({ session, command, input });
  async function login(code) {
    const { url, proof } = await call(null, 'begin');
    const state = new URL(url).searchParams.get('state');
    const { session } = await call(null, 'finish', { state, proof, code });
    return session;
  }
  const choices = async session =>
    (
      await Promise.all(
        ['document', 'chat', 'meeting'].map(kind => call(session, 'choices', { kind }))
      )
    ).flatMap(r => r.rows);
  return { remote, login, call, choices, sharing, pipeline, people, store, config, registry };
}
test('登录只关联同企业同应用的人员，验证浏览器与回调一次性绑定', async t => {
  const { login, call, config, people } = setup(t);
  const { url, proof } = await call(null, 'begin');
  const input = { state: new URL(url).searchParams.get('state'), proof, code: 'owner' };
  await assert.rejects(call(null, 'finish', { ...input, proof: randomId() }));
  const { session } = await call(null, 'finish', input);
  await assert.rejects(call(null, 'finish', input));
  assert((await call(session, 'state')).owner);
  await assert.rejects(login('foreign'));
  const p = people.command(
    {
      action: 'create',
      operationId: 'make-person',
      name: '成员甲',
      accounts: [{ openId: 'ou_reader', scope: 'lark-app:' + config.appId, tenant: config.tenant }],
    },
    { actor: 'human' }
  );
  const a = await login('reader'),
    b = await login('reader');
  assert.equal((await call(a, 'state')).person, p.id);
  assert.equal((await call(b, 'state')).person, p.id);
  assert.equal((await call(await login('other'), 'state')).person, null);
  assert.equal(people.list({}).total, 1);
  assert.equal((await call(a, 'state')).access, false);
  await call(b, 'logout');
  await assert.rejects(call(b, 'state'));
});
test('三类共享进入同一采集流程，重复提交不重采，撤销保留归档和授权记录', async t => {
  const { call, login, choices, sharing, store, pipeline, remote } = setup(t);
  const owner = await login('owner'),
    a = await login('reader'),
    b = await login('other');
  const rows = await choices(a);
  assert.equal(rows.length, 3, JSON.stringify(rows));
  const input = { selection: rows.map(x => x.id), requestId: randomId() };
  await assert.rejects(call(b, 'share', input));
  await call(a, 'share', input);
  await call(a, 'share', input);
  await pipeline.tick();
  const task = pipeline.list({}).items[0];
  const items = pipeline.get(task.id).items;
  assert.equal(items.length, 3);
  assert(
    items.every(i => i.state === 'saved'),
    JSON.stringify(items.map(i => [i.state, i.error, i.readback?.issues]))
  );
  assert.equal(pipeline.list({}).total, 1);
  assert.equal((await call(a, 'state')).access, true);
  assert.equal((await call(b, 'detail')).list.length, 0);
  assert.equal((await call(owner, 'detail')).list.length, 3);
  assert(remote.calls.every(c => c.path === 'authen/v1/user_info' || c.actor === 'reader'));
  const first = (await call(a, 'detail')).list[0];
  await assert.rejects(call(b, 'revoke', { id: first.id }));
  const selected = (await choices(b)).find(x => x.type === first.kind);
  await call(b, 'share', { requestId: randomId(), selection: [selected.id] });
  await call(a, 'revoke', { id: first.id });
  assert(sharing.current(first.source));
  for (const grant of (await call(a, 'detail')).list.filter(r => !r.closed))
    await call(a, 'revoke', { id: grant.id });
  assert(!(await call(a, 'state')).access);
  assert((await call(a, 'detail')).audit.some(r => r.action === '取消共享'));
  assert(store.getSource(first.source).snapshotId);
  const member = await call(b, 'state');
  await assert.rejects(call(a, 'pause', { id: member.id }));
  await call(owner, 'pause', { id: member.id });
  assert(!sharing.current(first.source));
  await call(owner, 'resume', { id: member.id });
  assert(sharing.current(first.source));
  await call(b, 'disconnect');
  assert(!sharing.current(first.source));
  await assert.rejects(sharing.read(first.source, () => {}));
});
test('沿用原有知识整理设置，文档未变化不下载正文，取消后不能再读新版本', async t => {
  const { call, login, choices, store, pipeline, remote, registry } = setup(t);
  const a = await login('reader');
  const [doc] = await choices(a);
  await call(a, 'share', { requestId: randomId(), selection: [doc.id] });
  await pipeline.tick();
  const task = pipeline.get(pipeline.list({}).items[0].id);
  assert.equal(task.step2.enabled, registry.syncSettings().ontologyFollowUp.enabled);
  const grant = (await call(a, 'detail')).list[0];
  const current = () => store.getSource(grant.source).snapshotId;
  const first = current();
  assert(first);
  const update = () =>
    pipeline.create({ requestId: randomId(), mode: 'incremental', sourceIds: [grant.source] });
  const count = () => remote.calls.filter(r => r.path.endsWith('/raw_content')).length;
  const same = update();
  await pipeline.tick();
  assert.equal(pipeline.get(same.id).items[0].state, 'unchanged');
  assert.equal(count(), 1);
  assert.equal(current(), first);
  remote.revision++;
  const monday = Date.parse('2026-12-14T00:00:00Z');
  const [changed] = pipeline.schedule(monday);
  assert.equal(changed.runType, 'daily');
  await pipeline.tick();
  assert.equal(pipeline.get(changed.id).items[0].state, 'saved');
  assert.equal(count(), 2);
  assert.notEqual(current(), first);
  const last = current();
  await call(a, 'revoke', { id: grant.id });
  assert.throws(update, /共享已停止/);
  assert.equal(pipeline.schedule(monday + 86400000).length, 0);
  assert.equal(current(), last);
  assert.equal(count(), 2);
});
test('账号续期失效时暂停更新，重连后原共享继续生效，断开后不恢复已取消的授权', async t => {
  const { call, login, choices, sharing, remote } = setup(t);
  const a = await login('reader');
  const [doc] = await choices(a);
  await call(a, 'share', { requestId: randomId(), selection: [doc.id] });
  const grant = (await call(a, 'detail')).list[0];
  const short = await login('short');
  const [row] = await choices(short);
  await call(short, 'share', { requestId: randomId(), selection: [row.id] });
  const reauth = await login('short');
  remote.expired = true;
  await assert.rejects(call(reauth, 'choices', { kind: 'document' }), /重新连接/);
  assert.equal((await call(reauth, 'state')).access, false);
  assert.equal((await call(a, 'state')).access, true);
  assert.ok(sharing.current(grant.source));
  remote.expired = false;
  const again = await login('short');
  assert.ok((await call(again, 'state')).access);
  await call(again, 'disconnect');
  const fresh = await login('short');
  assert.equal((await call(fresh, 'state')).access, false);
  assert.ok((await call(fresh, 'detail')).list[0].closed);
});
test('续期按账号合并，并发读取中撤销会丢弃未归档结果', async t => {
  const { call, login, choices, sharing, remote } = setup(t);
  const a = await login('short');
  const [row] = await choices(a);
  assert.equal(remote.renewed, 1);
  await call(a, 'share', { requestId: randomId(), selection: [row.id] });
  const grant = (await call(a, 'detail')).list[0];
  await assert.rejects(
    sharing.read(grant.source, async () => {
      await call(a, 'revoke', { id: grant.id });
      return true;
    })
  );
});
