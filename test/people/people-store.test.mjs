import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DataStore } from '../../src/materials/store/data-store.mjs';
import { PeopleStore } from '../../src/people/people-store.mjs';
import { sha } from '../../src/shared/storage-utils.mjs';
import { readChanges } from '../../src/materials/store/catalog-state.mjs';

const setup = () => {
  const data = new DataStore(mkdtempSync(join(tmpdir(), 'luli-shared-people-')));
  return { data, people: new PeopleStore(data) };
};
const identity = id => ({
  provider: 'feishu',
  tenant: 'test-tenant',
  scope: 'test-app',
  openId: 'ou_' + id,
});
const human = { actor: 'human' };
function create(people, id, extra = {}) {
  return people.command({ operationId: 'create-' + id, action: 'create', name: id, ...extra });
}

test('directory selections keep stable retries and account display names do not create a second identity', () => {
  const { data, people } = setup();
  try {
    people.resolveAccountSelections = () => [
      { ...identity('directory'), displayName: '通讯录姓名' },
    ];
    const input = {
      operationId: 'selected-account',
      action: 'create',
      name: '用户核对的姓名',
      accountSelections: ['issued-candidate'],
    };
    const person = people.command(input, human);
    people.resolveAccountSelections = () => {
      throw Error('候选已过期');
    };
    assert.equal(people.command(input, human).id, person.id);
    assert.equal(
      people.lookup({ ...identity('directory'), displayName: '新的展示名' }).id,
      person.id
    );
    assert.throws(
      () =>
        create(people, 'duplicate-account', {
          accounts: [{ ...identity('directory'), displayName: '不同展示名' }],
        }),
      /已绑定/
    );
  } finally {
    data.close();
  }
});

test('shared identities need no ontology; account uniqueness and retries survive reopening', () => {
  const { data, people } = setup();
  let root;
  try {
    root = data.root;
    const input = {
      operationId: 'once',
      action: 'create',
      name: '同名',
      accounts: [identity('first')],
    };
    const first = people.command(input);
    assert.deepEqual(people.command(input), first);
    assert.equal(people.list().total, 1);
    assert.equal(first.ontologyId, undefined);
    assert.equal(first.identityStatus, 'unverified');
    assert.throws(() => people.command({ ...input, name: 'changed' }), /不同内容/);
    assert.throws(() => create(people, 'duplicate', { accounts: [identity('first')] }), /已绑定/);
    assert.equal(people.list().total, 1);
    const namesake = create(people, 'same-name', { name: '同名' });
    assert.notEqual(first.id, namesake.id);
    assert.equal(people.lookup(identity('first')).id, first.id);
    assert.equal(
      readChanges(data.db).items.filter(item => item.kind === 'people.create').length,
      2
    );
  } finally {
    data.close();
  }
  const reopened = new DataStore(root);
  try {
    const people = new PeopleStore(reopened);
    assert.equal(people.list().total, 2);
    assert.equal(people.lookup(identity('first')).name, '同名');
  } finally {
    reopened.close();
  }
});

test('verification and merges preserve the existing human gate and reject stale edits', () => {
  const { data, people } = setup();
  try {
    let first = create(people, 'first', { accounts: [identity('first')] });
    const verify = {
      operationId: 'verify',
      action: 'verify',
      id: first.id,
      version: first.version,
      reason: '账号与本人核对',
    };
    assert.throws(() => people.command(verify), /用户确认/);
    first = people.command(verify, human);
    assert.equal(first.identityStatus, 'confirmed');
    assert.throws(
      () =>
        people.command(
          { action: 'update', operationId: 'stale', id: first.id, version: 1, name: '新姓名' },
          human
        ),
      /已变化/
    );
    const renamed = people.command(
      {
        action: 'update',
        operationId: 'rename',
        id: first.id,
        version: first.version,
        name: '新姓名',
      },
      human
    );
    assert.equal(renamed.id, first.id);
    assert.equal(renamed.identityStatus, 'unverified');
    const other = create(people, 'other', { accounts: [identity('different')] });
    assert.throws(
      () =>
        people.command(
          {
            action: 'merge',
            operationId: 'bad-merge',
            id: other.id,
            intoId: renamed.id,
            version: other.version,
            intoVersion: renamed.version,
            reason: '名字接近',
          },
          human
        ),
      /不同的飞书身份/
    );
    assert.equal(people.list().total, 2);
    assert.equal(people.raw(other.id).mergedInto, undefined);
  } finally {
    data.close();
  }
});

test('recordings and speaker bindings retain exact provenance through corrections and identity merge', () => {
  const { data, people } = setup();
  try {
    const audio = Buffer.from('isolated synthetic recording fixture'),
      asset = sha(audio) + '.wav';
    writeFileSync(join(data.rawRoot, 'assets', asset), audio);
    const original = {
      source: { id: 'meeting' },
      blocks: [{ id: 'turn-1', speakerId: 'speaker-1', text: '原始发言' }],
      people: [],
      media: [{ id: 'audio', asset, durationMs: 20000 }],
    };
    const source = data.saveSource({ id: 'meeting', kind: 'meeting', title: '会议' }, original);
    const first = create(people, 'first'),
      second = create(people, 'second');
    assert.throws(
      () =>
        people.command(
          {
            action: 'registerSample',
            operationId: 'unheard',
            personId: first.id,
            sourceId: source.id,
            snapshotId: source.snapshotId,
            asset,
            startMs: 0,
            endMs: 15000,
            reason: '尚未回听',
          },
          human
        ),
      /回听/
    );
    let sample = people.command(
      {
        action: 'registerSample',
        operationId: 'sample',
        personId: first.id,
        sourceId: source.id,
        snapshotId: source.snapshotId,
        asset,
        startMs: 1000,
        endMs: 15000,
        reason: '已回听本人',
        listened: true,
      },
      human
    );
    const binding = people.command(
      {
        action: 'bindSpeaker',
        operationId: 'bind',
        personId: first.id,
        sourceId: source.id,
        snapshotId: source.snapshotId,
        label: 'speaker-1',
        reason: '回听确认',
      },
      human
    );
    assert.deepEqual(binding.blocks, ['turn-1']);
    assert.throws(
      () =>
        people.command(
          {
            action: 'bindSpeaker',
            operationId: 'invented',
            personId: first.id,
            sourceId: source.id,
            snapshotId: source.snapshotId,
            label: 'not-in-transcript',
            reason: '猜测',
          },
          human
        ),
      /没有对应说话人/
    );
    sample = people.command(
      {
        action: 'sampleState',
        operationId: 'disable',
        id: sample.id,
        version: sample.version,
        status: 'disabled',
        reason: '混合发言需复核',
      },
      human
    );
    sample = people.command(
      {
        action: 'correctSample',
        operationId: 'correct',
        id: sample.id,
        version: sample.version,
        personId: second.id,
        reason: '更正归属',
      },
      human
    );
    assert.equal(sample.status, 'disabled');
    const merged = people.command(
      {
        action: 'merge',
        operationId: 'merge',
        id: first.id,
        intoId: second.id,
        version: first.version,
        intoVersion: second.version,
        reason: '两条为同一人员',
      },
      human
    );
    assert.equal(people.resolve(first.id).id, merged.id);
    assert.equal(people.references(second.id)[0].personId, second.id);
    assert.equal(people.samples(second.id)[0].status, 'disabled');
    assert.equal(people.detail(second.id).engine.ready, false);
    assert.deepEqual(
      data.readSnapshot(source.snapshotId),
      original.parserVersion
        ? original
        : { ...original, parserVersion: data.readSnapshot(source.snapshotId).parserVersion }
    );
    assert.equal(sha(readFileSync(join(data.rawRoot, 'assets', asset))), asset.slice(0, 64));
    assert.ok(people.history(first.id).some(event => event.action === 'merge'));
  } finally {
    data.close();
  }
});

test('source appearances remain evidence rather than creating a second directory', () => {
  const { data, people } = setup();
  try {
    const source = data.saveSource(
      { id: 'source' },
      {
        source: { id: 'source' },
        blocks: [],
        people: [{ name: '未确认姓名', openId: 'ou_source' }],
      }
    );
    people.observe(source.id, source.snapshotId);
    people.observe(source.id, source.snapshotId);
    assert.equal(people.list().total, 0);
    assert.equal(data.db.prepare('SELECT COUNT(*) n FROM people_appearances').get().n, 1);
    assert.throws(() => people.observe('wrong', source.snapshotId), /不匹配/);
  } finally {
    data.close();
  }
});
