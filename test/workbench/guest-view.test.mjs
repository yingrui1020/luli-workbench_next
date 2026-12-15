import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { initializeChanges } from '../../src/materials/store/catalog-state.mjs';
import { OrganizationDirectory } from '../../src/people/organization-directory.mjs';
import { directoryBooks } from '../../src/people/organization-scope.mjs';
import { guestAgents, guestDuties, guestText } from '../../src/workbench/queries/guest-view.mjs';
import { guestReading } from '../../src/workbench/queries/guest-reading.mjs';

test('访客仅能检索指定本体中仍可用的知识，搜索和翻页都不暴露隐藏字段', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE proposals(id TEXT,ontology TEXT,state TEXT,payload TEXT,updated_at TEXT)');
  const claim = {
    kind: 'claim',
    ontologyId: 'ops',
    state: 'adopted',
    name: '入场安排',
    text: '观众走东门',
    evidence: [{ quote: '内部依据', sourceId: 'private' }],
  };
  const records = [
    {
      kind: 'ontology',
      id: 'ops',
      name: '纸灯展',
      body: '内部指南',
      overview:
        '## 入场\n\n见[东门](knowledge:r0)\n\n[旧版](knowledge:expired)\n\n[无权查看](knowledge:blocked)\n\n[修订前](knowledge:r1)\n\n[其他本体](knowledge:other)',
    },
    ...Array.from({ length: 31 }, (_, i) => ({ ...claim, id: 'r' + i, name: '入场安排' + i })),
    { ...claim, id: 'other', ontologyId: 'other', name: '其他本体' },
    { ...claim, id: 'expired', validTo: '2000-01-01', name: '旧版' },
    { ...claim, id: 'draft', state: 'draft', name: '草稿' },
    { ...claim, id: 'blocked', evidence: [{ sourceId: 'blocked' }], name: '无权查看' },
  ];
  const store = {
    db,
    overviewDocument: () => ({
      body: records[0].overview,
      changed: [{ kind: 'records', id: 'r1' }],
      stale: true,
    }),
    snapshot: { records },
    organizationBooks: () => [],
    data: { remote: true, permitsCitation: e => e.sourceId !== 'blocked' },
  };
  const read = query => guestReading(store, 'ops', new URLSearchParams(query));
  const first = read('');
  assert.deepEqual(first.overview, [{ title: '入场', text: '见东门' }]);
  assert.equal(first.pending, true);
  assert.equal(first.total, 31);
  assert.equal(first.items.length, 30);
  assert.doesNotMatch(JSON.stringify(first), /private|内部|其他本体|旧版|草稿|无权查看/);
  assert.deepEqual(read('page=2').items, [{ name: '入场安排30', text: '观众走东门' }]);
  assert.equal(read('q=东门').total, 31);
  for (const q of ['内部', 'private', '无权查看', '其他本体', '旧版', '草稿'])
    assert.equal(read('q=' + q).total, 0);
  db.prepare('INSERT INTO proposals VALUES(?,?,?,?,?)').run(
    'pending',
    'ops',
    'pending',
    JSON.stringify({ records: [{ ...claim, id: 'r30', text: '未审定安排' }] }),
    'now'
  );
  assert.equal(read('q=入场安排30').total, 0);
});

test('访客文本保留知识标题和正文，去掉原文、图片、内嵌内容和链接地址', () => {
  const markdown = [
    '## 纸灯展',
    '**开场**见[时间](knowledge:private)和[场地](https://example.test/a(b))。',
    '[原表 B2](#module=materials&view=material&id=private) ![内部图](private.png)',
    '<!-- 内部注释 -->',
    '| 角色 | 姓名 |',
    '|---|---|',
    '|检票|[林林](person:private)|',
    '',
    'https://example.test/private /api/source?id=private #source=private',
    '<img src="private.png">',
  ].join('\n');
  assert.equal(guestText(markdown), '纸灯展\n开场见时间和场地。\n角色 姓名\n检票 林林');
  assert.equal(guestText(undefined), '');
  assert.equal(guestText('A < 10 且 B > 2'), 'A < 10 且 B > 2');
});

test('访客 Agent 只显示名称、职责和启用状态', () => {
  const repo = {
    listAgents: () => [
      {
        id: 'test-agent',
        name: '分工核对员',
        role: '核对项目分工',
        enabled: false,
        instructions: '内部指令',
        goal: '内部目标',
        scope: { sourceIds: ['private'] },
        effectiveModel: { model: '内部模型' },
        skills: [{ name: '工作方法', body: '正文' }],
      },
    ],
  };
  assert.deepEqual(guestAgents(repo), {
    items: [{ name: '分工核对员', role: '核对项目分工', enabled: false }],
  });
});

function setup(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  initializeChanges(db);
  const names = { current: '小云', former: '小岚' };
  const directory = new OrganizationDirectory(
    { db, getSource: () => null },
    { people: { resolve: id => ({ id, name: names[id] }) } }
  );
  const create = (type, name, ontologyId) =>
    directory.command({ operationId: randomUUID(), action: 'create', type, name, ontologyId })
      .bookId;
  const entry = (bookId, input) =>
    directory.command({
      operationId: randomUUID(),
      action: 'entry',
      bookId,
      version: directory.book(bookId).version,
      ...input,
    }).itemId;
  const company = create('company', '公司组织', 'ops');
  const other = create('project', '其他本体项目', 'other');
  const project = create('project', '纸灯展', 'ops');
  const linked = create('project', '街区巡游', null);
  const links = [{ id: 'parade', bookId: linked, sourceIds: [] }];
  const store = {
    organizationBooks: ontologyId =>
      directoryBooks(directory.referenceIndex(), { ontologyId, projectLinks: links }),
  };
  const client = {
    async request(path) {
      const [route, query] = path.split('?');
      assert.equal(route, '/v1/org/directory');
      return directory.view(Object.fromEntries(new URLSearchParams(query)));
    },
  };
  return { store, client, entry, project, linked, company, other, links };
}

test('访客按本体读取当前项目分工，排除原表、历史人员、未确认项和未生效的分工', async t => {
  const { store, client, entry, project, linked } = setup(t);
  const root = entry(project, { kind: 'node', name: '观众服务' });
  const child = entry(project, {
    kind: 'node',
    parentId: root,
    name: '东入口',
    markdown: '开场前到岗。\n\n## 待核对\n\n临时安排',
  });
  const duty = {
    kind: 'duty',
    parentId: child,
    name: '负责人',
    scope: '检票',
    markdown: '核对票务。\n\n[原表 B2](#module=materials&view=material&id=private)',
  };
  const id = entry(project, { ...duty, people: ['former'] });
  entry(project, { ...duty, id, people: ['current'] });
  entry(project, { ...duty, name: '已结束', people: ['former'], to: '2001-01-02' });
  entry(project, { ...duty, name: '尚未开始', people: ['former'], from: '2099-01-02' });
  const books = [
    { id: project, name: '纸灯展' },
    { id: linked, name: '街区巡游' },
  ];
  const withExtraData = {
    async request(path) {
      const data = await client.request(path);
      data.items.push(
        { ...duty, bookId: project, name: '待定', unresolved: ['未确认姓名'] },
        { ...duty, bookId: linked, name: '不属于当前项目' }
      );
      return { ...data, jobs: [{ note: '未审核内容' }], leads: [{ quote: '来源' }] };
    },
  };
  assert.deepEqual(await guestDuties(store, withExtraData, 'ops'), {
    books,
    bookId: project,
    sections: [
      { name: '观众服务', path: '', text: '', people: [] },
      {
        name: '东入口',
        path: '观众服务',
        text: '开场前到岗。\n检票 · 负责人　核对票务。',
        people: [{ name: '小云', role: '检票 · 负责人' }],
      },
    ],
  });
  assert.deepEqual(await guestDuties(store, client, 'ops', linked), {
    books,
    bookId: linked,
    sections: [],
  });
});

test('访客无法指定非关联名册、跨本体和公司组织，查询途中失去关联也拒绝返回', async t => {
  const { store, client, project, company, other, linked, links } = setup(t);
  const noRequest = { request: () => assert.fail('不应请求资料中心') };
  for (const id of [company, other, 'missing', project + '&personId=former']) {
    await assert.rejects(guestDuties(store, noRequest, 'ops', id), { status: 403 });
  }
  assert.deepEqual(await guestDuties(store, noRequest, 'empty'), {
    books: [],
    bookId: '',
    sections: [],
  });
  const changed = {
    async request(path) {
      const result = await client.request(path);
      links.pop();
      return result;
    },
  };
  await assert.rejects(guestDuties(store, changed, 'ops', linked), { status: 403 });
  const mismatched = {
    async request(path) {
      const result = await client.request(path);
      return { ...result, book: { ...result.book, type: 'company' } };
    },
  };
  await assert.rejects(guestDuties(store, mismatched, 'ops', project), { status: 403 });
});
