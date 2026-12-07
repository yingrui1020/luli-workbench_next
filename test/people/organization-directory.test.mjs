import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { startDataService, DataClient } from '../../src/materials/store/data-service.mjs';
import { MaterialMirror } from '../../src/workbench/knowledge/material-mirror.mjs';
import { KnowledgeStore } from '../../src/workbench/knowledge/knowledge-store.mjs';
import { KnowledgeAgent } from '../../src/workbench/agents/knowledge-agent.mjs';
import { OntologySources } from '../../src/workbench/knowledge/ontology-sources.mjs';
import { createBackup } from '../../src/runtime/backup.mjs';
import { OrganizationRosterAgent } from '../../src/people/organization-roster-agent.mjs';
import { DataStore } from '../../src/materials/store/data-store.mjs';
import { SourceRegistry } from '../../src/materials/store/source-registry.mjs';
import { PeopleStore } from '../../src/people/people-store.mjs';
import { OrganizationDirectory } from '../../src/people/organization-directory.mjs';
import { composeDocument, documentBasis } from '../../public/projects/project-document-model.mjs';

function local() {
  const root = mkdtempSync(join(tmpdir(), 'luli-dir-')),
    store = new DataStore(root),
    registry = new SourceRegistry(store),
    people = new PeopleStore(store);
  return { store, people, registry, d: new OrganizationDirectory(store, { registry, people }) };
}
const command = (d, action, b, values = {}) =>
  d.command({
    operationId: randomUUID(),
    action,
    ...(b ? { bookId: b, version: d.book(b).version } : {}),
    ...values,
  });
const source = {
  id: 'roster-doc',
  kind: 'document',
  title: '示例名册',
  identityContext: { provider: 'feishu', tenant: 'fixture', scope: 'local-fixture' },
};
const capture = (store, registry, name = '甲', id = 'one', display = name) => {
  const scope = 'ou_' + id,
    origin = store.saveSource(source, {
      source: { ...source, revision: id },
      people: [{ openId: scope, aliases: [name] }],
      blocks: [
        {
          type: 'sheet-row',
          id: 'r2',
          sheet: 'tab',
          row: 2,
          colIndices: ['A', 'B', 'C'],
          cells: ['设计负责人', '@' + display, '手打姓名'],
          text: '设计负责人 | @' + display + ' | 手打姓名',
          cellPeople: { B2: [scope] },
          mergedCells: { B2: 'B2:B3' },
        },
      ],
    });
  registry.decide(
    {
      id: origin.id,
      snapshotId: origin.snapshotId,
      version: 0,
      mode: 'active',
      reason: '测试范围',
    },
    { actor: 'human' }
  );
  return origin;
};
const draft = rows => {
  const a = rows.find(v => v.cell === 'B2'),
    h = rows.find(v => v.cell === 'A2');
  return {
    section: '保障',
    unit: '设计',
    scope: '设计整体',
    role: '设计负责人',
    people: a.people.map(p => p.id),
    unresolved: [],
    evidence: [
      { ref: a.ref, quote: a.text },
      { ref: h.ref, quote: h.text },
    ],
  };
};
test('整篇编辑项目 Markdown 后，页面、人员目录和分工引用使用同一版名单，旧版本仍可查', () => {
  const { store, d, people, registry } = local();
  try {
    const first = capture(store, registry),
      bookId = command(d, 'create', null, {
        type: 'project',
        name: '一期',
        ontologyId: 'ops',
        sourceId: first.id,
      }).bookId;
    const nodeId = command(d, 'entry', bookId, { kind: 'node', name: '报名' }).itemId;
    const person = name =>
      people.command({ operationId: randomUUID(), action: 'create', name }, { actor: 'human' }).id;
    const a = person('原接口人'),
      b = person('新接口人');
    const source =
      '[原表 B2](#module=materials&view=material&id=' +
      first.id +
      '&snapshotId=' +
      first.snapshotId +
      '&blockId=r2&cell=B2)';
    const dutyId = command(d, 'entry', bookId, {
      kind: 'duty',
      name: '接口人',
      parentId: nodeId,
      people: [a],
      markdown: '负责报名。\n\n' + source,
    }).itemId;
    const node = () => d.view({ bookId, id: nodeId }).item;
    const visible = () =>
      d.view({ bookId }).items.filter(row => row.kind === 'duty' && row.parentId === nodeId);
    const save = markdown => ({
      action: 'saveProjectDocument',
      version: d.book(bookId).version,
      basis: documentBasis(node(), visible()),
      id: nodeId,
      bookId,
      operationId: randomUUID(),
      markdown,
    });
    const original = composeDocument(node(), visible());
    const noop = save(original);
    assert.equal(d.command(noop).version, noop.version);
    const updated =
      original
        .replace('[原接口人](person:' + a + ')', '[新接口人](person:' + b + ')')
        .replace('负责报名。', '负责报名和补件。') +
      '\n\n### 现场\n\n**协调人**　[原接口人](person:' +
      a +
      ')';
    const request = save(updated);
    assert.throws(() => d.command(request, { actor: 'agent' }), /维护者/);
    assert.deepEqual(d.command(request), d.command(request));
    assert.equal(node().documentMarkdown, updated);
    const edited = node().version;
    const current = d.view({ bookId, id: dutyId }).item;
    assert.deepEqual(current.people, [b]);
    assert.equal(current.manualRoster, true);
    assert.ok(current.markdown.includes(source));
    assert.equal(d.view({ bookId, id: dutyId, version: 1 }).item.persons[0].id, a);
    assert.equal(d.view({ personId: b }).items[0].id, dutyId);
    assert.equal(
      d.context({ ontologyId: 'ops', sourceIds: [first.id], query: '新接口人' })[0].items[0].id,
      dutyId
    );
    assert.ok(visible().some(v => v.name === '协调人' && v.people[0] === a && v.scope === '现场'));
    assert.throws(() => d.command({ ...request, operationId: randomUUID() }), /已更新/);
    const stale = { ...save('新的正文'), basis: noop.basis };
    assert.throws(() => d.command(stale), /已有更新/);
    const baseline = d.book(bookId).version;
    assert.throws(() =>
      d.command(save(updated.replace('(person:' + a + ')', '(person:unknown-person)')))
    );
    assert.equal(d.book(bookId).version, baseline);
    assert.equal(node().documentMarkdown, updated);
    command(d, 'entry', bookId, { ...current, people: [a], version: d.book(bookId).version });
    assert.ok(node().documentMarkdown.includes('**接口人**　[原接口人]'));
    assert.equal(d.view({ bookId, id: nodeId, version: edited }).item.documentMarkdown, updated);
    d.command(save('本板块已结束。'));
    assert.deepEqual(visible(), []);
    assert.equal(node().documentMarkdown, '本板块已结束。');
    assert.ok(d.view({ bookId, id: dutyId, version: 1 }).item.markdown.includes(source));
  } finally {
    store.close();
  }
});
const makeResult = (d, prepared) => {
  const item = draft(prepared.reading.rows);
  return {
    id: prepared.job.id,
    attempt: prepared.job.attempt,
    items: [item],
    verdicts: [{ pass: true, reason: '原格和表头一致' }],
    model: 'fixture',
  };
};
test('项目分工先核对身份，人工名单、原格范围和旧版本可保留', () => {
  const { d, store, registry } = local();
  try {
    const first = capture(store, registry);
    const b = command(d, 'create', null, {
      type: 'project',
      name: '本届大促',
      sourceId: first.id,
      sheet: 'tab',
      range: 'A2:B3',
      ontologyId: 'ops',
      follow: true,
    }).bookId;
    const p = d.prepare({ bookId: b }),
      result = makeResult(d, p);
    assert.equal(
      p.reading.rows.some(r => r.cell === 'C2'),
      false
    );
    assert.equal(p.reading.rows.find(r => r.cell === 'B2').merge, 'B2:B3');
    assert.throws(
      () => d.finish({ ...result, items: [{ ...result.items[0], people: ['other'] }] }),
      /账号/
    );
    assert.throws(
      () =>
        d.finish({
          ...result,
          items: [{ ...result.items[0], evidence: [{ ref: 'r2/C2', quote: '手打姓名' }] }],
        }),
      /引用/
    );
    d.finish(result);
    assert.equal(d.context({ ontologyId: 'ops', sourceIds: [first.id] })[0].items.length, 0);
    const input = {
      action: 'acceptReviewed',
      operationId: randomUUID(),
      bookId: b,
      version: d.book(b).version,
      jobId: p.job.id,
    };
    assert.deepEqual(d.command(input), d.command(input));
    const role = d.context({ ontologyId: 'ops', sourceIds: [first.id] })[0].items[0];
    assert.equal(d.prepare({ bookId: b }).job.id, p.job.id);
    const moved = command(d, 'entry', b, { kind: 'node', name: '临时保障' }).itemId;
    const old = d.entries(b).find(v => v.id === role.id);
    command(d, 'entry', b, {
      ...old,
      id: old.id,
      version: d.book(b).version,
      parentId: moved,
      markdown: '人工补写 **职责边界**',
    });
    assert.throws(() => d.command({ ...input, operationId: randomUUID() }), /名册已更新/);
    const second = capture(store, registry, '乙', 'two'),
      p2 = d.prepare({ bookId: b });
    d.finish(makeResult(d, p2));
    const current = d.view({ bookId: b, id: role.id }).item;
    assert.equal(current.parentId, moved);
    assert.equal(current.markdown, '人工补写 **职责边界**');
    assert.equal(current.persons[0].name, '乙');
    assert.equal(
      d.view({ bookId: b, id: role.id, version: role.version }).item.persons[0].name,
      '甲'
    );
    assert.equal(d.context({ ontologyId: 'ops', sourceIds: ['elsewhere'] }).length, 0);
    assert.equal(d.context({ ontologyId: 'other', sourceIds: [first.id] }).length, 0);
    registry.decide(
      {
        id: second.id,
        snapshotId: second.snapshotId,
        version: 1,
        mode: 'retained',
        reason: '范围收回',
      },
      { actor: 'human' }
    );
    assert.throws(() => d.view({ bookId: b, id: role.id }), /不可读取/);
    assert.equal(d.context({ ontologyId: 'ops', sourceIds: [first.id] })[0].items.length, 0);
  } finally {
    store.close();
  }
});
test('正式成员、空岗位和有期限的兼任分别保存，目录上级校验稳定', () => {
  const { store, d, people } = local();
  try {
    const person = people.command({
        operationId: 'identity',
        action: 'create',
        name: '测试成员',
        reason: '隔离测试',
      }),
      b = command(d, 'create', null, { type: 'company', name: '部门' }).bookId;
    const team = command(d, 'entry', b, { kind: 'node', name: '一组' }).itemId,
      other = command(d, 'entry', b, { kind: 'node', name: '二组' }).itemId;
    const position = command(d, 'entry', b, {
      kind: 'position',
      name: '运营',
      parentId: team,
    }).itemId;
    const input = {
      kind: 'appointment',
      name: '运营',
      parentId: team,
      positionId: position,
      people: [person.id],
      from: '2026-11-01',
      to: '2026-11-20',
    };
    command(d, 'entry', b, input);
    assert.throws(() => command(d, 'entry', b, input), /重叠/);
    command(d, 'entry', b, { ...input, positionId: undefined, parentId: other, name: '临时支援' });
    command(d, 'entry', b, { ...input, kind: 'membership', name: '成员' });
    assert.equal(d.view({ personId: person.id }).items.length, 3);
    assert.throws(() => command(d, 'archive', b, { id: position }), /下级和分工/);
    assert.throws(() => command(d, 'entry', b, { id: team, parentId: team, name: '循环' }), /上级/);
    const project = command(d, 'create', null, { type: 'project', name: '下届' }).bookId;
    const top = command(d, 'entry', project, { kind: 'node', name: '活动统筹' }).itemId,
      child = command(d, 'entry', project, { kind: 'node', name: '方向', parentId: top }).itemId;
    assert.throws(
      () => command(d, 'entry', project, { kind: 'node', name: '多一层', parentId: child }),
      /两级/
    );
    assert.throws(
      () => command(d, 'entry', project, { kind: 'duty', name: '企图跨届', parentId: team }),
      /上级/
    );
  } finally {
    store.close();
  }
});
test('手工首版从明确核对的原表开始跟进，跨表变化跳过，换人须逐项确认且沿用历史版本', () => {
  const { store, d, registry, people } = local();
  try {
    const first = capture(store, registry, '甲', 'one', 'First Person'),
      bookId = command(d, 'create', null, {
        type: 'project',
        name: '本届名册',
        sourceId: first.id,
        sheet: 'tab',
        range: 'A2:B3',
        ontologyId: 'ops',
      }).bookId;
    const holder = people.resolveAppearance({
      sourceId: first.id,
      snapshotId: first.snapshotId,
      appearanceId: 'ou_one',
    });
    const team = command(d, 'entry', bookId, { kind: 'node', name: '视觉团队' }).itemId;
    const link =
      '[原表 B2:B3](#module=materials&view=material&id=roster-doc&snapshotId=' +
      first.snapshotId +
      '&blockId=r2&cell=B2%3AB3)';
    const role = command(d, 'entry', bookId, {
      kind: 'duty',
      parentId: team,
      name: '手工维护的负责人',
      scope: '全场',
      people: [holder.id],
      markdown: link,
    }).itemId;
    const enable = extra =>
      command(d, 'configure', bookId, {
        ...d.book(bookId),
        follow: true,
        followFromSnapshot: first.snapshotId,
        ...extra,
      });
    assert.throws(() => enable({ followFromSnapshot: 'stale' }), /原表已有新版/);
    assert.throws(() => enable({ sheet: 'other' }), /这份来源/);
    enable({});
    assert.deepEqual(d.due(), []);
    assert.equal(d.prepare({ bookId }).job.status, 'unchanged');
    const snapshot = store.readSnapshot(first.snapshotId);
    const other = store.saveSource(source, {
      ...snapshot,
      blocks: [
        ...snapshot.blocks,
        {
          type: 'sheet-row',
          id: 'other',
          sheet: 'other',
          row: 1,
          colIndices: ['A'],
          cells: ['其他工作表已更新'],
          text: '其他工作表已更新',
        },
      ],
    });
    registry.decide(
      {
        id: first.id,
        snapshotId: other.snapshotId,
        version: 0,
        mode: 'active',
        reason: '隔离验收',
      },
      { actor: 'human' }
    );
    assert.deepEqual(d.due(), [bookId]);
    assert.equal(d.prepare({ bookId }).job.status, 'unchanged');
    assert.deepEqual(d.due(), []);
    capture(store, registry, '乙', 'two', 'Second Person');
    const p = d.prepare({ bookId });
    assert.deepEqual(p.changes.refs, ['r2/B2']);
    d.finish(makeResult(d, p));
    const suggestion = d.view({ bookId }).jobs[0].items[0];
    assert.equal(suggestion.status, 'pending');
    assert.equal(suggestion.previous.id, role);
    assert.equal(suggestion.previous.persons[0].name, '甲');
    assert.equal(suggestion.persons[0].name, '乙');
    assert.equal(suggestion.evidence[0].cell, 'B2:B3');
    assert.throws(() => command(d, 'acceptReviewed', bookId, { jobId: p.job.id }), /逐项核对/);
    command(d, 'decide', bookId, {
      jobId: p.job.id,
      key: suggestion.key,
      decision: 'accept',
      targetId: role,
    });
    const input = { ontologyId: 'ops', sourceIds: [first.id], bookId };
    assert.equal(d.dutyOptions({ ...input, query: '视觉 乙' }).items[0].id, role);
    const prior = { id: role, bookId, version: 1, teamRef: { id: team, version: 1 } };
    command(d, 'entry', bookId, { kind: 'node', id: team, name: '新团队' });
    const old = d.context({ ...input, query: '视觉 甲', refs: [prior] })[0].items[0];
    assert.equal(old.version, 1);
    assert.deepEqual(old.teamPath, ['视觉团队']);
    assert.deepEqual(
      d.dutyOptions({ ...input, query: '不存在', selected: [prior] }).selected[0].people,
      ['甲（原表 First Person）']
    );
    assert.equal(
      d.context({ ...input, query: '视觉 First Person', refs: [prior] })[0].items[0].id,
      role
    );
    assert.equal(d.dutyOptions({ ...input, query: '新团队 Second Person' }).items[0].id, role);
    assert.equal(d.dutyOptions({ ...input, query: 'First Person' }).total, 0);
    assert.equal(d.dutyOptions({ ...input, query: '视觉 甲' }).total, 0);
    assert.equal(d.dutyOptions({ ...input, query: '新团队 乙' }).total, 1);
    const current = d.view({ bookId, id: role }).item;
    assert.equal(current.name, '手工维护的负责人');
    assert.equal(current.markdown, link);
    assert.equal(current.version, 2);
    assert.deepEqual(
      d.dutyOptions({ ...input, ontologyId: 'other', selected: [prior] }).selected,
      []
    );
  } finally {
    store.close();
  }
});
test('确认日期界定可见范围，同一人在多个组织和岗位的记录各自有效', () => {
  const { store, d, people } = local();
  try {
    const person = people.command({
      operationId: 'dated-person',
      action: 'create',
      name: '日期验收',
      accounts: [
        {
          provider: 'feishu',
          tenant: 'fixture',
          scope: 'local-fixture',
          openId: 'ou_dated_person',
        },
      ],
    });
    const b = command(d, 'create', null, { type: 'company', name: '日期名册' }).bookId;
    const one = command(d, 'entry', b, { kind: 'node', name: '一组' }).itemId;
    const two = command(d, 'entry', b, { kind: 'node', name: '二组' }).itemId;
    const member = { kind: 'membership', name: '成员归属', people: [person.id] };
    const known = command(d, 'entry', b, {
      ...member,
      parentId: one,
      confirmedOn: '2026-11-23',
      designation: 'primary',
      reason: '正式部门记录',
    }).itemId;
    assert.equal(d.view({ bookId: b, id: known }).item.from, null);
    assert.equal(d.view({ bookId: b, id: known }).item.confirmedOn, '2026-11-23');
    assert.equal(d.view({ bookId: b, id: known }).item.persons[0].hasAvatar, true);
    assert.equal(
      d.view({ bookId: b, activeOn: '2026-11-22' }).items.some(v => v.id === known),
      false
    );
    assert.equal(d.view({ personId: person.id, activeOn: '2026-11-23' }).items.length, 1);
    assert.throws(
      () =>
        command(d, 'entry', b, {
          ...member,
          parentId: two,
          from: '2026-11-23',
          designation: 'primary',
          reason: '重复校验',
        }),
      /只能标一个主部门/
    );
    assert.throws(
      () =>
        command(d, 'entry', b, {
          ...member,
          parentId: two,
          from: '2026-11-23',
          designation: 'primary',
        }),
      /核对依据/
    );
    command(d, 'entry', b, { ...member, parentId: two, from: '2026-11-23' });
    command(d, 'entry', b, {
      ...member,
      kind: 'appointment',
      name: '运营',
      parentId: one,
      from: '2026-11-23',
      designation: 'main',
      reason: '现有本岗',
    });
    command(d, 'entry', b, {
      ...member,
      kind: 'appointment',
      name: '顾问',
      parentId: two,
      from: '2026-11-23',
      designation: 'secondary',
      reason: '兼任通知',
    });
    assert.equal(d.view({ personId: person.id, activeOn: '2026-11-24' }).items.length, 4);
  } finally {
    store.close();
  }
});
test('多组批量加入和调组保留既有记录，冲突和重试不会留下半批结果', () => {
  const { store, d, people } = local();
  try {
    const [a, c, e] = ['甲', '乙', '丙'].map(name =>
      people.command({ operationId: 'batch-' + name.codePointAt(0), action: 'create', name })
    );
    const b = command(d, 'create', null, { type: 'company', name: '批量名册' }).bookId;
    const [source, one, two, three] = ['原组', '一组', '二组', '三组'].map(
      name => command(d, 'entry', b, { kind: 'node', name }).itemId
    );
    const membership = command(d, 'entry', b, {
      kind: 'membership',
      name: '原组成员',
      parentId: source,
      people: [a.id, c.id, e.id],
      from: '2026-11-01',
    }).itemId;
    const term = command(d, 'entry', b, {
      kind: 'appointment',
      name: '运营',
      parentId: source,
      people: [a.id],
      from: '2026-11-01',
    }).itemId;
    const group = (mode, entries) => ({
      action: 'groupMembers',
      bookId: b,
      version: d.book(b).version,
      operationId: randomUUID(),
      sourceNodeId: source,
      selectedOn: '2026-11-24',
      effectiveOn: '2026-11-24',
      mode,
      assignments: entries.map(([person, targetId]) => ({
        personId: person.id,
        membershipId: membership,
        targetId,
      })),
    });
    const request = group('add', [
      [a, one],
      [c, two],
    ]);
    const added = d.command(request);
    assert.deepEqual(added.grouping, { added: 2, ended: 0, kept: 0 });
    assert.deepEqual(d.command(request), added);
    assert.equal(d.view({ bookId: b, id: membership }).item.persons.length, 3);
    assert.throws(() => d.command({ ...request, operationId: randomUUID() }), /名册已更新/);
    assert.throws(
      () =>
        d.command(
          group('add', [
            [a, one],
            [a, two],
          ])
        ),
      /多个目标/
    );
    command(d, 'entry', b, {
      kind: 'membership',
      name: '已排期',
      parentId: three,
      people: [e.id],
      from: '2026-12-01',
    });
    const before = d.book(b).version;
    assert.throws(
      () =>
        d.command(
          group('move', [
            [a, one],
            [e, three],
          ])
        ),
      /已有重叠/
    );
    assert.equal(d.book(b).version, before);
    assert.equal(d.view({ bookId: b, id: membership }).item.persons.length, 3);
    const moved = d.command(group('move', [[a, one]]));
    assert.deepEqual(moved.grouping, { added: 0, ended: 1, kept: 1 });
    const today = d.view({ bookId: b, activeOn: '2026-11-24' }).items;
    assert.deepEqual(today.find(v => v.id === membership).people, [c.id, e.id]);
    assert.equal(today.find(v => v.id === term).to, null);
    const yesterday = d.view({ bookId: b, activeOn: '2026-11-23' }).items;
    assert.equal(
      yesterday.find(
        v => v.kind === 'membership' && v.parentId === source && v.people.includes(a.id)
      ).to,
      '2026-11-23'
    );
    assert.equal(d.view({ bookId: b, id: membership, version: 1 }).item.persons.length, 3);
  } finally {
    store.close();
  }
});
test('刚添加的部门成员可当天分组，任职只接受本部门内人员', () => {
  const { d, store, people } = local();
  try {
    const { bookId: b, itemId: parent } = command(d, 'create', null, {
      type: 'company',
      name: '运营部',
      createRoot: true,
    });
    const entry = input => command(d, 'entry', b, input).itemId;
    const child = entry({ kind: 'node', parentId: parent, name: '内容团队' });
    const other = entry({ kind: 'node', name: '供应部' });
    const [a, c] = ['成员甲', '成员乙'].map(name =>
      people.command(
        { action: 'create', operationId: randomUUID(), name, accounts: [] },
        { actor: 'human' }
      )
    );
    const today = '2026-11-24';
    const member = entry({
      kind: 'membership',
      parentId: parent,
      name: '成员归属',
      from: today,
      people: [a.id, c.id],
      pendingTeam: true,
    });
    const group = target => ({
      withinDepartment: true,
      sourceNodeId: parent,
      selectedOn: today,
      effectiveOn: today,
      mode: 'move',
      assignments: [
        { personId: a.id, membershipId: member, targetId: target },
        { personId: c.id, membershipId: member, targetId: parent },
      ],
    });
    assert.throws(() => command(d, 'groupMembers', b, group(other)), /目标组织/);
    assert.deepEqual(command(d, 'groupMembers', b, group(child)).grouping, {
      added: 1,
      ended: 1,
      kept: 0,
      grouped: 1,
    });
    const current = d
      .view({ bookId: b, activeOn: today })
      .items.filter(v => v.kind === 'membership');
    assert.deepEqual(current.find(v => v.parentId === child).people, [a.id]);
    assert.equal(current.find(v => v.parentId === parent).pendingTeam, false);
    assert.deepEqual(d.view({ bookId: b, id: member, version: 1 }).item.people, [a.id, c.id]);
    const positionId = d
      .view({ bookId: b })
      .items.find(v => v.kind === 'position' && v.parentId === child && v.name === '负责人').id;
    const assignment = {
      kind: 'appointment',
      parentId: child,
      positionId,
      name: '负责人',
      from: today,
      withinDepartment: true,
      memberDay: today,
    };
    assert.throws(() => entry({ ...assignment, people: [c.id] }), /部门/);
    assert.ok(entry({ ...assignment, people: [a.id] }));
    assert.equal(d.view({ pending: 'count' }).organizations[0].id, parent);
  } finally {
    store.close();
  }
});
test('新建公司组织和下属团队默认各有一个空缺的负责人岗位', () => {
  const { d, store } = local();
  try {
    const create = {
      action: 'create',
      type: 'company',
      name: '运营部',
      createRoot: true,
      operationId: randomUUID(),
    };
    const root = d.command(create);
    assert.deepEqual(d.command(create), root);
    const b = root.bookId;
    const child = command(d, 'entry', b, {
      kind: 'node',
      parentId: root.itemId,
      name: '内容团队',
    }).itemId;
    const leaders = () =>
      d.view({ bookId: b }).items.filter(v => v.kind === 'position' && v.name === '负责人');
    assert.deepEqual(
      leaders().map(v => v.parentId),
      [root.itemId, child]
    );
    assert.ok(leaders().every(v => v.people.length === 0));
    assert.ok(!d.view({ bookId: b }).items.some(v => v.kind === 'appointment'));
    command(d, 'entry', b, { id: child, kind: 'node', parentId: root.itemId, name: '新名称' });
    assert.equal(leaders().length, 2);
    const defaultLead = leaders().find(v => v.parentId === child);
    command(d, 'archive', b, { id: child });
    assert.deepEqual(
      leaders().map(v => v.parentId),
      [root.itemId]
    );
    assert.equal(d.view({ bookId: b, id: defaultLead.id, version: 1 }).item.name, '负责人');
    const project = command(d, 'create', null, {
      type: 'project',
      name: '项目分工',
      createRoot: true,
    });
    assert.ok(!d.view({ bookId: project.bookId }).items.some(v => v.kind === 'position'));
  } finally {
    store.close();
  }
});
test('公司组织选项返回在任负责人，支持多人和不同日期', () => {
  const { d, store, people } = local();
  try {
    const { bookId: b, itemId: parent } = command(d, 'create', null, {
      type: 'company',
      name: '运营部',
      createRoot: true,
    });
    const entry = input => command(d, 'entry', b, input).itemId;
    const child = entry({ kind: 'node', parentId: parent, name: '内容组' });
    const vacant = entry({ kind: 'node', parentId: parent, name: '供给组' });
    const person = name =>
      people.command(
        { action: 'create', operationId: randomUUID(), name, accounts: [] },
        { actor: 'human' }
      );
    const former = person('原负责人'),
      first = person('负责人甲'),
      second = person('负责人乙'),
      other = person('其他岗位');
    const directory = d.view({ bookId: b }).items;
    function appoint(team, who, from, to) {
      const positionId = directory.find(
        v => v.kind === 'position' && v.parentId === team && v.name === '负责人'
      ).id;
      entry({
        kind: 'appointment',
        parentId: team,
        positionId,
        name: '负责人',
        from,
        to,
        people: [who.id],
      });
    }
    appoint(parent, former, '2026-10-01', '2026-11-01');
    appoint(parent, first, '2026-11-02');
    appoint(child, first, '2026-11-02');
    appoint(child, second, '2026-11-02');
    entry({
      kind: 'appointment',
      parentId: child,
      name: '联络人',
      from: '2026-11-02',
      people: [other.id],
    });
    const { teamLeaders } = d.view({ bookId: b, leadersOn: '2026-11-24' });
    assert.deepEqual(
      teamLeaders[parent].map(v => v.name),
      [first.name]
    );
    assert.deepEqual(
      teamLeaders[child].map(v => v.name),
      [first.name, second.name]
    );
    assert.equal(teamLeaders[vacant], undefined);
    const roots = d.view({ pending: 'organizations', leadersOn: '2026-11-01' }).organizations;
    assert.deepEqual(
      roots.find(v => v.id === parent).leaders.map(v => v.name),
      [former.name]
    );
  } finally {
    store.close();
  }
});
test('旧部门归属支持明确设为直属，成员从下属团队退回未分配时保留历史', () => {
  const { d, store, people } = local();
  try {
    const { bookId: b, itemId: parent } = command(d, 'create', null, {
      type: 'company',
      name: '运营部',
      createRoot: true,
    });
    const entry = input => command(d, 'entry', b, input).itemId;
    const child = entry({ kind: 'node', parentId: parent, name: '内容团队' });
    const person = people.command(
      { action: 'create', operationId: randomUUID(), name: '合成成员', accounts: [] },
      { actor: 'human' }
    );
    const today = '2026-11-24',
      oldDay = '2026-11-20';
    const membership = parentId =>
      entry({ kind: 'membership', parentId, name: '成员归属', from: oldDay, people: [person.id] });
    const legacy = membership(parent),
      formerTeam = membership(child);
    const change = (membershipId, targetId, pendingTeam) =>
      command(d, 'groupMembers', b, {
        withinDepartment: true,
        sourceNodeId: parent,
        selectedOn: today,
        effectiveOn: today,
        mode: 'move',
        assignments: [{ personId: person.id, membershipId, targetId, pendingTeam }],
      }).grouping;
    assert.throws(() => change(legacy, child, true), /当前部门/);
    assert.deepEqual(change(legacy, parent, false), { added: 0, ended: 0, kept: 0, grouped: 1 });
    assert.equal(d.view({ bookId: b, id: legacy }).item.pendingTeam, false);
    assert.deepEqual(change(formerTeam, parent, true), { added: 0, ended: 1, kept: 0, grouped: 1 });
    assert.equal(d.view({ bookId: b, id: legacy }).item.pendingTeam, true);
    assert.equal(d.view({ bookId: b, id: legacy, version: 1 }).item.pendingTeam, undefined);
    assert.equal(
      d.view({ bookId: b, activeOn: today }).items.filter(v => v.kind === 'membership').length,
      1
    );
    assert.equal(d.view({ bookId: b, id: formerTeam }).item.to, '2026-11-23');
  } finally {
    store.close();
  }
});
test('板块在换人和条目移组后仍能按名册版本还原，保留旧库的阅读基线', () => {
  const { store, d, people } = local();
  try {
    const { bookId } = command(d, 'create', null, {
      type: 'project',
      name: '本届黑五',
      ontologyId: 'ops',
      ontologyObjectId: 'bf-event',
    });
    const section = command(d, 'entry', bookId, {
      kind: 'node',
      name: '流量',
      markdown: '流量和产品共用值班人。',
    }).itemId;
    const product = command(d, 'entry', bookId, { kind: 'node', name: '产品' }).itemId;
    const person = name =>
      people.command({ operationId: randomUUID(), action: 'create', name }, { actor: 'human' }).id;
    const former = person('原值班人'),
      next = person('新值班人');
    const duty = command(d, 'entry', bookId, {
      kind: 'duty',
      name: '值班',
      parentId: section,
      people: [former],
    }).itemId;
    // Existing installations have editions but no book-version stamps.
    store.db.exec(
      "UPDATE org_editions SET payload=json_remove(payload,'$.sinceBookVersion'); UPDATE org_entries SET payload=json_remove(payload,'$.sinceBookVersion'); UPDATE org_books SET payload=json_remove(payload,'$.historyFromVersion')"
    );
    const baseline = d.book(bookId).version,
      read = (id, version) => d.view({ bookId, id, bookVersion: version }).item;
    const original = read(section, baseline);
    assert.match(original.documentMarkdown, /原值班人/);
    command(d, 'entry', bookId, {
      kind: 'duty',
      id: duty,
      name: '值班',
      parentId: product,
      people: [next],
    });
    assert.equal(read(section, baseline).documentMarkdown, original.documentMarkdown);
    assert.doesNotMatch(read(section).documentMarkdown, /原值班人|新值班人/);
    assert.match(read(product).documentMarkdown, /新值班人/);
    assert.throws(() => read(section, baseline - 1), /未保存完整板块/);
    const items = d.referenceIndex()[0].refs.filter(v => v.id === duty);
    assert.equal(items.find(v => v.current).bookFrom, baseline + 1);
    assert.equal(items.find(v => !v.current).bookThrough, baseline);
    assert.equal(
      d.context({
        ontologyId: 'ops',
        sourceIds: ['different-document'],
        activityObjectId: 'bf-event',
      })[0].items[0].people[0].id,
      next
    );
  } finally {
    store.close();
  }
});

test('项目分工 Agent 无须指定项目，可在一次提问中读取多个项目', async () => {
  const { d, store } = local();
  const savedDocument =
    '先确认活动资源。\n\n' + '协作说明。'.repeat(2600) + '\n\n最后联系值班负责人。';
  const client = {
    request(path) {
      return d.view(Object.fromEntries(new URL(path, 'http://127.0.0.1').searchParams));
    },
  };
  const agent = new OrganizationRosterAgent(client, {
    defaults: () => ({ execute: {} }),
    run: async ({ call }) => {
      const { items } = await call('list_organizations', {});
      assert.equal(items.length, 2);
      for (const { id, name } of items) {
        const { items: rows } = await call('read_organization', { bookId: id, page: 0 });
        assert.equal(rows[0].name, name);
        if (name === '黑五') {
          const parts = [];
          let page = 0;
          do {
            const result = await call('read_organization', { bookId: id, page });
            parts.push(...result.items.filter(row => row.part));
            page = result.nextPage;
          } while (page !== null);
          assert.deepEqual(
            parts.map(row => row.part),
            Array.from({ length: parts.length }, (_, index) => index + 1)
          );
          assert.equal(parts.map(row => row.description).join(''), savedDocument);
        }
      }
      assert.equal((await call('read_pending_reviews', { page: 0 })).items.length, 0);
      await call('send_answer', { answer: items.map(v => v.name).join('、') });
    },
  });
  try {
    const { bookId } = command(d, 'create', null, {
      type: 'project',
      name: '黑五',
      createRoot: true,
    });
    const node = d.view({ bookId }).items[0];
    command(d, 'saveProjectDocument', bookId, {
      id: node.id,
      basis: documentBasis(node, []),
      markdown: savedDocument,
    });
    command(d, 'create', null, { type: 'project', name: '春促', createRoot: true });
    command(d, 'create', null, { type: 'company', name: '公司组织', createRoot: true });
    assert.deepEqual(await agent.assist({ scope: 'project', prompt: '汇总分工' }), {
      answer: '黑五、春促',
    });
  } finally {
    await agent.close();
    store.close();
  }
});
test('正式服务协议先跑同范围名册，知识冻结可用版；隔离重置保留人员、名册和来源', async () => {
  const root = mkdtempSync(join(tmpdir(), 'luli-org-integration-')),
    service = await startDataService({
      root: join(root, 'data'),
      codeRoot: process.cwd(),
      automatic: false,
    });
  let store, agent, knowledge;
  try {
    const client = new DataClient({
      root: service.store.root,
      url: 'http://127.0.0.1:' + service.port,
    });
    const origin = capture(service.store, service.registry),
      d = service.orgDirectory;
    const { bookId } = await client.humanRequest('/v1/org/command', {
      action: 'create',
      operationId: randomUUID(),
      type: 'project',
      name: '本届大促',
      ontologyId: 'ops',
      sourceId: origin.id,
      follow: true,
    });
    await assert.rejects(
      client.request('/v1/org/command', { action: 'entry', bookId, operationId: randomUUID() }),
      /维护者/
    );
    const submitted = [];
    let attempts = 0;
    agent = new OrganizationRosterAgent(client, {
      defaults: () => ({ execute: { model: 'fixture' }, review: { model: 'fixture' } }),
      run: async ({ tools, call }) => {
        if (!attempts++) throw Error('workspace routing discovery failed');
        const rows = (await call('read_original', { page: 0 })).items;
        if (tools.some(t => t.name === 'review_duties')) {
          await call('read_drafts', { page: 0 });
          await call('review_duties', { items: [{ index: 0, pass: true, reason: '原格一致' }] });
          submitted.push('review');
        } else {
          await call('propose_duties', { items: [draft(rows)] });
          submitted.push('extract');
        }
        await call('finish_roster', { notes: '' });
        return 'fixture';
      },
    });
    await Promise.all([agent.start({ bookId }), agent.start({ bookId })]);
    await agent.running.get(bookId).done;
    command(d, 'acceptReviewed', bookId, { jobId: d.jobs(bookId)[0].id });
    assert.deepEqual(submitted, ['extract', 'review']);
    capture(service.store, service.registry, '乙', 'two');
    const mirror = new MaterialMirror(join(root, 'ontology'), client);
    await mirror.refresh();
    store = new KnowledgeStore(join(root, 'ontology'), {
      dataAccessor: mirror,
      sharedIdentities: true,
    });
    const mut = (input, ctx) =>
      store.mutate(
        { expectedGeneration: store.publication().generation, operationId: randomUUID(), ...input },
        ctx
      );
    mut({ action: 'upsert', record: { id: 'ops', kind: 'ontology', name: '隔离业务', body: '' } });
    store.linkSource('ops', origin.id);
    const sources = new OntologySources(store, client);
    sources.prepareOrganization = input => agent.beforeKnowledge(input);
    const manifest = await sources.freeze({ id: 'frozen-run', ontologyId: 'ops' }, [origin.id]);
    assert.deepEqual(submitted, ['extract', 'review', 'extract', 'review']);
    const role = manifest.roster.organizationBooks[0].items[0];
    assert.equal(role.people[0].name, '乙');
    const ref = { id: role.id, bookId, version: role.version };
    const evidence = [
      {
        sourceId: origin.id,
        snapshotId: manifest.versions[0].snapshotId,
        blockId: 'r2',
        quote: '设计负责人',
      },
    ];
    assert.throws(
      () =>
        store.checkOrganization({
          kind: 'claim',
          claimType: 'assignment',
          ontologyId: 'ops',
          evidence,
        }),
      /人员管理/
    );
    store.checkOrganization({
      kind: 'claim',
      ontologyId: 'ops',
      evidence,
      organizationRefs: [ref],
    });
    assert.throws(
      () =>
        store.checkOrganization({
          kind: 'claim',
          ontologyId: 'ops',
          evidence,
          organizationRefs: [{ ...ref, version: 99 }],
        }),
      /分工引用/
    );
    let consumed;
    knowledge = new KnowledgeAgent(store, sources, {
      codeRoot: process.cwd(),
      automatic: false,
      executor: async ({ tool }) => {
        const ctx = { actor: 'agent', runId: knowledgeRun.id },
          row = { kind: 'claim', ontologyId: 'ops', evidence, organizationRefs: [ref] };
        assert.throws(() => store.checkOrganization(row, ctx), /先用 read_organization/);
        assert.equal((await tool('read_organization', { bookId, query: '其他团队' })).total, 0);
        assert.throws(() => store.checkOrganization(row, ctx), /先用 read_organization/);
        consumed = await tool('read_organization', { bookId, query: '设计 乙' });
        assert.throws(() => store.checkOrganization(row, ctx), /板块正文/);
        const reading = await tool('read_organization', {
          bookId,
          sectionId: consumed.items[0].teamRef.id,
        });
        assert.match(reading.items.map(p => p.body).join(''), /设计/);
        store.checkOrganization(row, ctx);
        await tool('read_source', {
          sourceId: origin.id,
          snapshotId: manifest.versions[0].snapshotId,
        });
        return tool('finish', { summary: '已核对本届分工与业务原文' });
      },
    });
    const knowledgeRun = knowledge.repo.createRun({
      ontologyId: 'ops',
      sourceIds: [origin.id],
      refresh: false,
    });
    await knowledge.execute(knowledgeRun);
    assert.equal(knowledge.repo.getRun(knowledgeRun.id).status, 'completed');
    assert.equal(consumed.items[0].id, ref.id);
    assert.equal(consumed.items[0].version, ref.version);
    mut({
      action: 'upsert',
      record: {
        id: 'subject',
        kind: 'concept',
        name: '本届提报',
        ontologyId: 'ops',
        ontologyIds: ['ops'],
        evidence,
      },
    });
    mut({
      action: 'upsert',
      record: {
        id: 'procedure',
        kind: 'claim',
        claimType: 'fact',
        objectId: 'subject',
        ontologyId: 'ops',
        name: '交接范围',
        text: '按本届设计分工交接。',
        evidence,
        organizationRefs: [ref],
      },
    });
    assert.deepEqual(store.snapshot.records.find(v => v.id === 'procedure').organizationRefs, [
      { ...ref, teamRef: role.teamRef },
    ]);
    const backup = await createBackup(store);
    mut(
      { action: 'resetOntology', confirmation: 'ops', ontologyId: 'ops', reason: '隔离测试重建' },
      { actor: 'human', resetAuthorized: true, backupId: backup.id }
    );
    assert.equal(service.people.list({}).total, 2);
    assert.equal(service.store.versions(origin.id).length, 2);
    assert.equal(d.view({ bookId, id: role.id, version: role.version }).item.people.length, 1);
    assert.equal(store.sources('ops').length, 0);
    capture(service.store, service.registry, '未登记的同事', 'three');
    const priorBookVersion = d.book(bookId).version;
    const manual = await sources.freeze({ id: 'manual-read-only', ontologyId: 'ops' }, [origin.id]);
    assert.equal(
      manual.roster.unresolved.some(v => v.appearanceId === 'ou_three'),
      true
    );
    assert.equal(service.people.list({}).total, 2);
    assert.equal(d.book(bookId).version, priorBookVersion);
    assert.deepEqual(submitted, ['extract', 'review', 'extract', 'review']);
  } finally {
    await knowledge?.close();
    await agent?.close();
    store?.close();
    await service.close();
  }
});

test('同源跨届范围待核，业务线索带原句，归属确认独立于提炼', () => {
  const { store, registry, d, people } = local();
  try {
    const roster = capture(store, registry);
    const business = store.saveSource(
      { id: 'brief', kind: 'manual', title: '合成行动表' },
      {
        source: { id: 'brief', kind: 'manual' },
        blocks: [{ id: 'plan', text: '由联络人整理资料，周五交接。' }],
      }
    );
    registry.decide(
      {
        id: business.id,
        snapshotId: business.snapshotId,
        version: 0,
        mode: 'active',
        reason: '测试',
      },
      { actor: 'human' }
    );
    const args = {
      type: 'project',
      sourceId: roster.id,
      ontologyId: 'ops',
      knowledgeSourceIds: [business.id],
    };
    const one = command(d, 'create', null, { ...args, name: '第一届', projectId: 'first' }).bookId;
    const two = command(d, 'create', null, { ...args, name: '第二届', projectId: 'second' }).bookId;
    assert.deepEqual(d.context({ ontologyId: 'ops', sourceIds: [business.id] }), []);
    assert.deepEqual(
      d
        .context({ ontologyId: 'ops', projectId: 'first', sourceIds: [business.id] })
        .map(v => v.bookId),
      [one]
    );
    const input = {
      bookId: one,
      projectId: 'first',
      ontologyId: 'ops',
      sourceId: business.id,
      snapshotId: business.snapshotId,
      blockId: 'plan',
      quote: '由联络人整理资料',
      note: '本届联络人需核实',
      runId: 'business-task',
    };
    assert.throws(() => d.submitLead({ ...input, bookId: two }), /范围/);
    assert.throws(() => d.submitLead({ ...input, quote: '未写过' }), /原句/);
    const lead = d.submitLead(input);
    assert.deepEqual(d.submitLead(input), lead);
    assert.equal(d.view({ bookId: one }).leads.length, 1);
    assert.equal(d.view({ bookId: two }).leads.length, 0);
    const pending = d.view({ pending: 'details' });
    assert.equal(pending.pendingCount, 1);
    assert.equal(pending.reviews[0].book.id, one);
    assert.equal(pending.reviews[0].lead.id, lead.id);
    const node = command(d, 'entry', one, { kind: 'node', name: '资料组' }).itemId;
    const person = people.command({
      action: 'create',
      operationId: 'contact',
      name: '合成人员',
      reason: '隔离测试',
    });
    const saved = command(d, 'resolveLead', one, {
      leadId: lead.id,
      decision: 'accept',
      kind: 'duty',
      name: '联络人',
      parentId: node,
      people: [person.id],
      reason: '按行动表人工核实',
    });
    assert.equal(d.view({ pending: 'count' }).pendingCount, 0);
    assert.equal(d.view({ bookId: one, id: saved.itemId }).item.evidence[0].blockId, 'plan');
    registry.decide(
      {
        id: business.id,
        snapshotId: business.snapshotId,
        version: 1,
        mode: 'retained',
        reason: '已收回',
      },
      { actor: 'human' }
    );
    assert.throws(() => d.view({ bookId: one, id: saved.itemId }), /不可读取/);
  } finally {
    store.close();
  }
});

test('活动、业务团队和分工按编号关联，旧知识沿用引用版本，撤权后收回原格', async () => {
  const { directoryGraphScopes, organizationReading } =
    await import('../../src/people/organization-graph.mjs');
  const { buildTeamGraph, contextsForTeam } =
    await import('../../public/people/team-graph-model.mjs');
  const { d, store, registry } = local();
  try {
    const s = capture(store, registry);
    const config = {
      name: '一次项目',
      type: 'project',
      sourceId: s.id,
      sheet: 'tab',
      ontologyId: 'ops',
      ontologyObjectId: 'this-event',
    };
    const book = command(d, 'create', null, config).bookId;
    assert.throws(() => command(d, 'create', null, config), /已关联/);
    const p = d.prepare({ bookId: book });
    d.finish(makeResult(d, p));
    command(d, 'acceptReviewed', book, { jobId: p.job.id });
    const ctx = d.context({ ontologyId: 'ops', sourceIds: [s.id] })[0].items[0],
      g = d.entries(book).find(r => r.id === ctx.teamRef.id);
    const ref = { bookId: book, id: ctx.id, version: ctx.version, teamRef: ctx.teamRef };
    command(d, 'entry', book, {
      id: g.id,
      name: '业务设计',
      kind: 'node',
      parentId: g.parentId,
      ontologyObjectId: 'native-team',
    });
    assert.deepEqual(
      d.context({ ontologyId: 'ops', sourceIds: [s.id], refs: [ref] })[0].items[0].teamRef,
      ctx.teamRef
    );
    const objects = [
      { id: 'this-event', kind: 'concept', name: '同名活动' },
      { id: 'another-event', kind: 'concept', name: '同名活动' },
      { id: 'native-team', kind: 'orgUnit', name: '设计团队' },
    ];
    const read = () =>
      directoryGraphScopes(d, {
        ontology: 'ops',
        objects,
        citations: [{ id: 'fact', name: '交接事实', sourceIds: [s.id], refs: [ref] }],
      });
    const [scope] = read();
    assert.equal(read().length, 1);
    assert.equal(scope.id, 'this-event');
    assert.equal(
      d.view({
        bookId: book,
        id: ref.id,
        version: ref.version,
        teamId: g.id,
        teamVersion: ref.teamRef.version,
      }).citedTeam.name,
      g.name
    );
    assert.equal(scope.cited.groups[0].name, g.name);
    assert.equal(scope.cited.rows[0].people.length, 1);
    assert.equal(
      buildTeamGraph(scope, 'current', objects, []).assignments.get('native-team').length,
      1
    );
    assert.equal(
      buildTeamGraph(scope, 'cited', objects, [], 'fact').assignments.get(g.id).length,
      1
    );
    assert.deepEqual(
      contextsForTeam([scope], [], 'native-team').map(s => s.id),
      ['this-event']
    );
    const company = command(d, 'create', null, {
      type: 'company',
      name: '正式组织',
      ontologyId: 'ops',
    }).bookId;
    const dept = command(d, 'entry', company, {
      kind: 'node',
      name: '公司设计组',
      ontologyObjectId: 'native-team',
    }).itemId;
    command(d, 'entry', company, {
      kind: 'membership',
      name: '成员',
      parentId: dept,
      people: [ctx.people[0].id],
      from: '2025-01-01',
    });
    const formal = read().find(s => s.bookId === company);
    assert.equal(formal.current.groups[0].ontologyObjectId, 'native-team');
    assert.equal(buildTeamGraph(formal, 'current', objects, []).assignments.get(dept).length, 1);
    const moved = command(d, 'entry', book, { kind: 'node', name: '新分项' }).itemId;
    const role = d.entries(book).find(r => r.id === ctx.id);
    command(d, 'entry', book, {
      id: role.id,
      kind: 'duty',
      name: role.name,
      scope: role.scope,
      parentId: moved,
      people: role.people,
    });
    const [changed] = read();
    assert.equal(changed.cited.rows[0].group, g.id);
    assert.equal(changed.current.rows[0].group, moved);
    const historical = {
      id: 'old',
      kind: 'claim',
      ontologyId: 'ops',
      claimType: 'assignment',
      usable: true,
      evidence: [{ sourceId: s.id }],
    };
    const external = { ...historical, id: 'unmanaged', evidence: [{ sourceId: 'other' }] };
    const mixed = {
      claims: [historical, external],
      records: [historical, external],
      types: [],
      sources: [s, { id: 'other' }],
      knowledgeTypes: [{ key: 'assignment' }, { key: 'fact' }],
    };
    const reading = organizationReading(mixed, d.books(), 'ops');
    assert(reading.claims.every(c => c.organizationHistory === 'history:assignment' && !c.usable));
    assert.deepEqual(
      reading.knowledgeTypes.map(t => t.key),
      ['fact', 'relation']
    );
    assert.equal(historical.usable, true);
    assert.equal(external.usable, true);
    registry.decide(
      {
        id: s.id,
        snapshotId: s.snapshotId,
        version: registry.state(s.id, s.snapshotId).version,
        mode: 'retained',
        reason: '原文撤回',
      },
      { actor: 'human' }
    );
    assert.equal(read()[0].cited.rows.length, 0);
    assert.equal(read()[0].current.rows.length, 0);
    assert.equal(
      d.context({ ontologyId: 'ops', sourceIds: [s.id], refs: [ref] })[0].items.length,
      0
    );
  } finally {
    store.close();
  }
});
