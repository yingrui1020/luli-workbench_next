import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DataStore } from '../../src/materials/store/data-store.mjs';
import { SourceRegistry } from '../../src/materials/store/source-registry.mjs';
import { PeopleStore } from '../../src/people/people-store.mjs';
import { MaterialLibrary } from '../../src/materials/store/material-library.mjs';
import { MaterialCatalog } from '../../src/materials/catalog/material-catalog.mjs';
import { MaterialDerivations } from '../../src/materials/store/material-derivations.mjs';
import {
  MaterialOrganization,
  verifyOrganization,
} from '../../src/materials/organization/material-organization.mjs';
import { MaterialOrganizerAgent } from '../../src/materials/organization/material-organizer-agent.mjs';
import { chatWindow, organizationView } from '../../public/materials/material-organization-ui.mjs';

function setup(t, voice) {
  const root = mkdtempSync(join(tmpdir(), 'luli-organize-test-'));
  const store = new DataStore(root),
    registry = new SourceRegistry(store),
    people = new PeopleStore(store);
  const catalog = new MaterialCatalog(store, {
    registry,
    people,
    library: new MaterialLibrary(store),
  });
  catalog.derivations = new MaterialDerivations(store, { registry });
  const organization = new MaterialOrganization(store, { registry, people, catalog, voice });
  const client = {
    async request(path, input) {
      if (path === '/v1/organization/read') return organization.read(input);
      if (path === '/v1/organization/save') return organization.save(input);
      if (path === '/v1/organization/voice') return organization.compare(input);
      return organization.results(Object.fromEntries(new URL(path, 'http://local').searchParams));
    },
  };
  t.after(() => {
    if (store.db.isOpen) store.close();
  });
  return { store, registry, people, catalog, organization, client, root };
}
const fixed = (source, version) => ({ sourceId: source.id, snapshotId: version.snapshotId });
const draft = (ref, quote) => ({
  brief: { summary: '本版记录了发布时间。', evidence: [{ ref, quote }] },
  findings: [{ kind: '决定', text: '周五发布', evidence: [{ ref, quote }] }],
  speakers: [],
});

test('同一 Agent 按选定文档版本整理；重复发起只跑一次，重开读取已存结果和历史原文', async t => {
  const { store, registry, organization, client, root } = setup(t);
  const { source } = registry.register({ url: 'https://example.larkoffice.com/docx/Versioned' });
  const first = store.saveSource(source, { source, blocks: [{ id: 'd1', text: '周五发布' }] });
  const second = store.saveSource(first, { source, blocks: [{ id: 'd2', text: '下周一发布' }] });
  const scope = fixed(source, first),
    reading = organization.read(scope);
  assert.equal(reading.blocks.length, 1);
  assert.equal(reading.blocks[0].text, '周五发布');
  assert.throws(() => verifyOrganization(reading, draft('b1', '下周一发布')), /原文/);
  assert.throws(
    () =>
      verifyOrganization(reading, {
        findings: [{ kind: '决定', text: '虚构', evidence: [] }],
        speakers: [],
      }),
    /依据/
  );
  let calls = 0,
    release;
  const gate = new Promise(resolve => {
    release = resolve;
  });
  const configuration = { model: 'gpt-6.2-sol', effort: 'max' };
  const agent = new MaterialOrganizerAgent(client, {
    defaults: () => ({ execute: configuration }),
    run: async ({ call, tools, config }) => {
      assert.deepEqual(config, configuration);
      calls++;
      await gate;
      assert.ok(!tools.some(t => t.name === 'compare_meeting_voice'));
      await assert.rejects(call('save_organization', draft('b1', '周五发布')), /原文页/);
      assert.equal((await call('read_original', { page: 0 })).items[0].text, '周五发布');
      await call('save_organization', draft('b1', '周五发布'));
      return config.model;
    },
  });
  await Promise.all([agent.start(scope), agent.start(scope)]);
  assert.equal(calls, 1);
  release();
  await Promise.all([...agent.jobs.values()].map(j => j.done));
  assert.equal((await agent.start(scope)).state, 'saved');
  assert.equal(calls, 1);
  const status = await agent.status(scope);
  assert.deepEqual(status.configuration, configuration);
  assert.deepEqual(
    [status.items[0].model, status.items[0].effort],
    [configuration.model, configuration.effort]
  );
  store.close();
  const reopened = new DataStore(root),
    registry2 = new SourceRegistry(reopened),
    people2 = new PeopleStore(reopened);
  try {
    const q = new MaterialOrganization(reopened, { registry: registry2, people: people2 });
    assert.deepEqual(q.results(scope).items[0].findings[0].evidence, [
      { ...scope, blockId: 'd1', quote: '周五发布' },
    ]);
    assert.equal(q.results(fixed(source, second)).items.length, 0);
  } finally {
    reopened.close();
  }
});

test('同群的两个已归档窗口去重，起点包含、终点排除、各条引用保留实际版本', t => {
  const { store, registry, organization, catalog } = setup(t);
  const range = chatWindow({ from: '2026-11-01T08:00', to: '2026-11-03T08:00' });
  const bounds = { from: '2026-10-01T00:00:00.000Z', to: '2026-11-19T00:00:00.000Z' };
  registry.setPolicy({ kind: 'chat', version: 1, patch: { range: bounds } });
  const { source } = registry.register({
    url: 'https://applink.feishu.cn/client/chat/open?openChatId=oc_group',
  });
  const msg = (id, at, text) => ({ id, type: 'message', messageId: id, createdAt: at, text });
  const old = store.saveSource(
    { ...source, capturedAt: '2026-11-02T08:00:00Z' },
    {
      source,
      blocks: [
        msg('a', range.from, '原定周四'),
        msg('x', '2026-10-31T23:59:59Z', '范围外'),
        { ...msg('b', '2026-11-02T00:00:00Z', '旧说法'), updatedAt: '2026-11-02T00:00:00Z' },
      ],
    }
  );
  const newer = store.saveSource(
    { ...old, capturedAt: '2026-11-04T08:00:00Z' },
    {
      source,
      blocks: [
        { ...msg('b', '2026-11-02T00:00:00Z', '最后定在周五'), updatedAt: '2026-11-02T06:00:00Z' },
        msg('c', range.to, '另一时段'),
      ],
    }
  );
  const scope = { sourceId: source.id, ...range },
    reading = organization.read(scope);
  assert.deepEqual(
    reading.blocks.map(b => [b.text, b.snapshotId]),
    [
      ['原定周四', old.snapshotId],
      ['最后定在周五', newer.snapshotId],
    ]
  );
  const saved = organization.save({
    scope: reading.scope,
    revision: reading.revision,
    draft: draft('b2', '定在周五'),
  });
  const [ref] = saved.findings[0].evidence;
  assert.ok(
    catalog
      .detail({ id: ref.sourceId, snapshotId: ref.snapshotId, blockId: ref.blockId })
      .items.some(b => b.id === ref.blockId && b.text.includes(ref.quote))
  );
  const other = organization.read({ ...scope, from: range.to, to: '2026-11-04T00:00:00Z' });
  organization.save({
    scope: other.scope,
    revision: other.revision,
    draft: draft('b1', '另一时段'),
  });
  assert.equal(organization.results(scope).items.length, 2);
  assert.throws(() => organization.read({ ...scope, from: '2026-09-01T00:00:00Z' }), /超出/);
  assert.throws(() => organization.read({ ...scope, from: range.to }), /结束时间/);
  assert.throws(
    () => organization.read({ ...scope, from: '2026-11-03T01:00:00Z', to: '2026-11-04T00:00:00Z' }),
    /没有已保存/
  );
});

test('三人会议只建议有本场依据的分组；更正优先、单段例外、会议间同号独立', async t => {
  const compared = [];
  const { store, registry, people, organization } = setup(t, {
    compareReferences(target, refs) {
      compared.push({ target, refs });
      return { available: !!refs.length };
    },
  });
  const context = { provider: 'feishu', tenant: 'example', scope: 'roster' };
  const alice = people.command({
    operationId: 'alice',
    action: 'create',
    name: '小林',
    accounts: [{ ...context, openId: 'ou_lin' }],
  });
  const bo = people.command({ operationId: 'bo', action: 'create', name: '小陈' });
  const room = '会议室 A',
    label = '说话人 1 - ' + room;
  const turn = (id, speaker, text, startMs) => ({
    id,
    type: 'transcript',
    speaker,
    speakerId: speaker,
    text,
    startMs,
    endMs: startMs + 8000,
    endpointId: 'terminal-a',
  });
  const blocks = [
    turn('1', '小林', '我先说明背景。', 0),
    turn('2', '小陈', '小林，进度怎样？', 9000),
    turn('3', label, '是我，小林。周五发布。', 18000),
    turn('4', label, '同一天给大家发文档。', 27000),
    turn('5', '说话人 2 - ' + room, '嗯。', 36000),
  ];
  const make = key => {
    const { source } = registry.register({
      url: 'https://example.larkoffice.com/minutes/' + key,
      title: key,
    });
    return store.saveSource(source, {
      source: {
        ...source,
        identityContext: context,
        transcriptOrigin: { timeline: 'recording_elapsed' },
      },
      blocks,
      original: {
        participants: {
          participants: [
            { id: 'ou_lin', name: '小林', user_type: 1 },
            { id: 'ou_bo', name: '小陈', user_type: 1 },
            { id: 'ou_he', name: '小何', user_type: 1 },
            { name: room, user_type: 2 },
          ],
        },
      },
      media: [{ asset: 'a'.repeat(64) + '.wav', type: 'recording', durationMs: 60000 }],
    });
  };
  const meeting = make('Team'),
    other = make('Other'),
    scope = fixed(meeting, meeting),
    reading = organization.read(scope);
  assert.equal(reading.candidates.length, 3);
  assert.ok(!reading.candidates.some(p => p.name === room));
  assert.equal(reading.blocks[0].speaker.status, '飞书署名');
  const proposal = {
    target: 'b3',
    candidate: alice.id,
    reason: '本人应答并报了姓名',
    evidence: [{ ref: 'b3', quote: '是我，小林' }],
  };
  const result = { ...draft('b3', '周五发布'), speakers: [proposal] };
  assert.throws(
    () => verifyOrganization(reading, { ...result, speakers: [{ ...proposal, target: 'b1' }] }),
    /尚未核对/
  );
  assert.throws(
    () =>
      verifyOrganization(reading, {
        ...result,
        speakers: [{ ...proposal, candidate: '其他会议的人员' }],
      }),
    /本场/
  );
  await organization.compare({ scope, revision: reading.revision, ref: 'b3', candidate: alice.id });
  assert.equal(compared[0].refs.length, 1);
  assert.equal(compared[0].refs[0].startMs, 0);
  await assert.rejects(
    organization.compare({ scope, revision: reading.revision, ref: 'b3', candidate: '外部人员' }),
    /本场/
  );
  organization.save({ scope: reading.scope, revision: reading.revision, draft: result });
  assert.equal(organization.results(scope).items[0].speakers[0].remaining, 2);
  assert.equal(organization.results(fixed(other, other)).items.length, 0);
  assert.equal(people.references(alice.id).length, 0);
  const bind = (id, personId, segmentId) =>
    people.command(
      {
        operationId: id,
        action: 'bindSpeaker',
        ...scope,
        label,
        personId,
        segmentId,
        reason: '回听确认',
      },
      { actor: 'human' }
    );
  bind('fix-one', bo.id, '3');
  const changed = organization.results(scope).items[0];
  assert.equal(changed.speakers[0].blockId, '4');
  assert.equal(changed.peopleChanged, true);
  bind('fix-group', alice.id);
  assert.equal(organization.results(scope).items[0].speakers.length, 0);
  assert.throws(
    () => organization.save({ scope, revision: reading.revision, draft: result }),
    /更新/
  );
  const current = organization.read(scope).blocks;
  assert.deepEqual(
    current.slice(2).map(b => [b.speaker.status, b.speaker.name]),
    [
      ['人工更正', '小陈'],
      ['人工更正', '小林'],
      ['待核对', '说话人 2'],
    ]
  );
  const display = organizationView(
    { source: meeting, organization: { items: [changed], jobs: [], canStart: true } },
    { panel: (_, html) => html, link: text => text, at: String, stamp: String, back: '' }
  );
  assert.match(display, /可能是小林/);
  assert.match(display, /说话人 1/);
});

test('不同会议室复用平台编号时，推测和人工操作都不能跨设备扩散', t => {
  const { store, registry, organization, people } = setup(t);
  const { source } = registry.register({ url: 'https://example.larkoffice.com/minutes/Rooms' });
  const blocks = ['会议室 A', '会议室 B'].map((room, i) => ({
    type: 'transcript',
    id: 'turn-' + i,
    speakerId: '1',
    speaker: { name: '说话人 1 - ' + room },
    startMs: 1000 + i * 15000,
    text: i ? '材料发给大家了。' : '我是阿林。',
  }));
  const saved = store.saveSource(source, { source, blocks }),
    scope = fixed(source, saved),
    reading = organization.read(scope);
  assert.deepEqual(
    reading.blocks.map(b => b.speaker.group),
    [null, null]
  );
  const proposal = {
    target: 'b1',
    name: '阿林',
    reason: '本人自报姓名',
    evidence: [{ ref: 'b1', quote: '我是阿林。' }],
  };
  const result = organization.save({
    scope: reading.scope,
    revision: reading.revision,
    draft: { ...draft('b2', '材料发给大家了'), speakers: [proposal] },
  });
  assert.equal(result.speakers[0].group, null);
  assert.equal(organization.results(scope).items[0].speakers[0].remaining, 1);
  const person = people.command({ action: 'create', operationId: 'new-person', name: '阿林' });
  const bind = {
    ...scope,
    action: 'bindSpeaker',
    operationId: 'bind-room',
    label: '1',
    personId: person.id,
    reason: '现场听到自我介绍',
  };
  assert.throws(() => people.command(bind, { actor: 'human' }), /区分设备/);
  people.command(
    { ...bind, operationId: 'bind-room-one', segmentId: 'turn-0' },
    { actor: 'human' }
  );
  assert.equal(organization.read(scope).blocks[1].speaker.status, '待核对');
});

test('补写历史短摘要保留原结论、办理时间和逐字引文，重复请求不会再生成', async t => {
  const { store, registry, client, organization, catalog } = setup(t);
  const { source } = registry.register({ url: 'https://example.larkoffice.com/docx/BriefFixture' });
  const saved = store.saveSource(source, {
    source,
    blocks: [{ id: 'proposal', text: '草案拟于周三发布。' }],
  });
  const reading = organization.read(fixed(source, saved)),
    scope = reading.scope;
  const evidence = [{ ref: 'b1', quote: '草案拟于周三发布。' }];
  const previous = organization.save({
    scope,
    revision: reading.revision,
    model: 'fixture',
    operationId: 'old',
    draft: { findings: [{ kind: '提议', text: '拟于周三发布。', evidence }], speakers: [] },
  });
  let calls = 0;
  const agent = new MaterialOrganizerAgent(client, {
    defaults: () => ({ execute: { model: 'fixture', effort: 'high' } }),
    run: async ({ call }) => {
      calls++;
      const result = { brief: { summary: '草案拟于周三发布。', evidence } };
      await assert.rejects(call('save_brief', result), /读完/);
      const page = await call('read_saved_findings', { page: 0 });
      assert.equal(page.items[0].kind, '提议');
      await assert.rejects(
        call('save_brief', {
          brief: { summary: '已经发布。', evidence: [{ ref: 'b1', quote: '已经发布' }] },
        }),
        /原文/
      );
      await call('save_brief', result);
      return 'fixture';
    },
  });
  await agent.start({ ...scope, mode: 'brief' });
  await Promise.all([...agent.jobs.values()].map(job => job.done));
  const [result] = organization.results(scope).items;
  assert.equal(result.createdAt, previous.createdAt);
  assert.deepEqual(result.findings, previous.findings);
  assert.deepEqual(result.brief.evidence, [
    { ...fixed(source, saved), blockId: 'proposal', quote: '草案拟于周三发布。' },
  ]);
  assert.equal(
    catalog.savedRecord(source, saved.snapshotId).summaryPreview.text,
    result.brief.summary
  );
  assert.equal((await agent.start({ ...scope, mode: 'brief' })).state, 'saved');
  assert.equal(calls, 1);
});
