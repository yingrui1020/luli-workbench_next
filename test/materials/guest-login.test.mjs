import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { TeamSharing } from '../../src/materials/sharing/team.mjs';
import {
  createFeishu,
  digest,
  randomId,
  teamSettings,
} from '../../src/materials/sharing/feishu.mjs';
import { fixtureConfig, mockFeishu } from '../support/team-feishu.mjs';

function setup(t, options = { guestAccess: true }) {
  const config = { ...fixtureConfig(), ...options };
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const remote = mockFeishu();
  const people = { lookup: t.mock.fn(() => null) };
  const team = new TeamSharing({
    store: { db },
    config,
    people,
    provider: createFeishu(config, remote.request),
  });
  const call = (session, command, input) => team.handle({ session, command, input });
  async function begin(guest) {
    const { url, proof } = await call(null, 'begin', { guest });
    const params = new URL(url).searchParams;
    return { params, proof, state: params.get('state') };
  }
  async function login(code, guest = true) {
    const { proof, state } = await begin(guest);
    return call(null, 'finish', { proof, state, code });
  }
  return { config, db, remote, people, call, begin, login };
}

test('访客只验证同企业身份，回调不能改成成员，退出后不留资料授权或人员记录', async t => {
  const { config, db, remote, people, call, begin, login } = setup(t);
  await assert.rejects(login('foreign'), /指定企业/);
  const { params, proof, state } = await begin(true);
  assert.equal(params.get('redirect_uri'), config.origin + '/team/callback');
  assert.equal(params.has('scope'), false);
  assert.equal(params.get('code_challenge_method'), 'S256');
  const input = { state, proof, code: 'reader', guest: false };
  await assert.rejects(call(null, 'finish', { ...input, proof: randomId() }), /已失效/);
  const { session, guest, maxAge } = await call(null, 'finish', input);
  await assert.rejects(call(null, 'finish', input), /已失效/);
  assert.equal(guest, true);
  assert(maxAge > 0 && maxAge <= 7200);
  const view = await call(session, 'state');
  assert(view.expiresAt > Date.now() && view.expiresAt <= Date.now() + maxAge * 1000);
  assert.deepEqual(view, {
    guest: true,
    id: digest(digest(config.tenantKey + '/' + config.appId) + '/ou_reader'),
    name: '成员甲',
    role: '访客',
    owner: false,
    paused: false,
    access: true,
    revision: 0,
    expiresAt: view.expiresAt,
  });
  assert.equal(people.lookup.mock.callCount(), 0);
  assert(remote.calls.every(item => item.path === 'authen/v1/user_info'));
  assert.equal(remote.renewed, 0);
  await call(session, 'logout');
  await assert.rejects(call(session, 'state'), { status: 401 });
  for (const table of ['wb_accounts', 'wb_logins', 'wb_guest_logins', 'wb_share_log'])
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ' + table).get().n, 0);
});

test('即使负责人从访客入口登录，也只能查看自身状态和退出，不能操作团队', async t => {
  const { call, login, db } = setup(t);
  const owner = (await login('owner', false)).session;
  const original = db.prepare('SELECT auth FROM wb_accounts').get().auth;
  const visitor = (await login('owner')).session;
  assert.equal((await call(visitor, 'state')).owner, false);
  for (const command of [
    'detail',
    'choices',
    'share',
    'revoke',
    'disconnect',
    'pause',
    'resume',
    'begin',
    'finish',
    'revision',
    'unknown',
  ]) {
    await assert.rejects(call(visitor, command), { status: 403 });
  }
  await call(visitor, 'logout');
  assert.equal((await call(owner, 'state')).owner, true);
  assert(db.prepare('SELECT auth FROM wb_accounts').get().auth === original);
});

test('开启访客后，只有原成员、负责人和指定成员可走团队授权', async t => {
  const { call, begin, login, config, db } = setup(t, {});
  await assert.rejects(begin(true), /未开启/);
  await login('existing', false);
  config.guestAccess = true;
  config.memberOpenIds = ['ou_member'];
  const { params, proof, state } = await begin(false);
  assert.match(params.get('scope'), /offline_access/);
  await assert.rejects(
    call(null, 'finish', { state, proof, code: 'visitor', guest: true }),
    /访客入口/
  );
  await login('visitor');
  await assert.rejects(login('visitor', false), /访客入口/);
  for (const code of ['existing', 'member', 'owner']) {
    const view = await call((await login(code, false)).session, 'state');
    assert.equal(view.linked, true);
    assert.equal(view.access, code === 'owner');
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM wb_accounts').get().n, 3);
});

test('暂停期间不能切换到访客，恢复后旧访客会话也不复活', async t => {
  const { call, login } = setup(t, { guestAccess: true, memberOpenIds: ['ou_member'] });
  const owner = (await login('owner', false)).session;
  const member = (await login('member', false)).session;
  const visitor = (await login('member')).session;
  const { id } = await call(member, 'state');
  await call(owner, 'pause', { id });
  await assert.rejects(call(visitor, 'state'), { status: 401 });
  await assert.rejects(login('member'), { status: 403 });
  assert.equal((await call(member, 'state')).paused, true);
  await call(owner, 'resume', { id });
  await assert.rejects(call(visitor, 'state'), { status: 401 });
  const fresh = (await login('member')).session;
  await call(member, 'disconnect');
  await assert.rejects(call(fresh, 'state'), { status: 401 });
});

test('访客会话到期或停用立即失效，下次登录回收过期记录', async t => {
  const { login, db, config, call, begin } = setup(t);
  const { session } = await login('reader');
  db.prepare('UPDATE wb_guest_logins SET expires=0').run();
  await assert.rejects(call(session, 'state'), { status: 401 });
  const fresh = (await login('reader')).session;
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM wb_guest_logins').get().n, 1);
  const { proof, state } = await begin(true);
  config.guestAccess = false;
  await assert.rejects(login('reader', false), { status: 403 });
  await assert.rejects(call(fresh, 'state'), { status: 401 });
  await assert.rejects(call(null, 'finish', { proof, state, code: 'reader' }), { status: 403 });
});

test('访客开关必须是布尔值，成员名单必须是飞书账号数组', () => {
  const config = fixtureConfig();
  const read = options =>
    teamSettings(
      { team: { ...config, enabled: true, ...options } },
      {
        LULI_TEAM_KEY: config.key,
        LULI_FEISHU_APP_SECRET: config.secret,
      }
    );
  assert.equal(read({}).guestAccess, undefined);
  assert.equal(read({ guestAccess: true, memberOpenIds: ['ou_reader'] }).guestAccess, true);
  assert.throws(() => read({ guestAccess: 'true' }));
  assert.throws(() => read({ memberOpenIds: 'ou_reader' }));
  assert.throws(() => read({ memberOpenIds: ['*'] }));
});
