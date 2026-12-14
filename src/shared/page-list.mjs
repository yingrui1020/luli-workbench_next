// Only these exact first-page queries may be stored. No searches, details or attachments.
const library = kind =>
  '/materials/api/library?records=workspace&kind=' +
  kind +
  '&usage=all&tag=all&q=&offset=0&limit=50';
export const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
export function pageList(day, ontology = 'ops') {
  const pages = [
    ['home', '工作主页', 'home&view=home', 'home', '/api/home/overview?mode=day&date=' + day],
    [
      'permissions',
      '授权管理',
      'permissions&view=permissions&tab=overview',
      'access',
      '/team/detail',
    ],
    ['reading', '团队本体', 'permissions&view=permissions&tab=reading', 'access', '/team/reading'],
    [
      'guide',
      '指南与综述',
      'ontology&view=guide&ontology=ops',
      'ontology',
      '/api/workspace?ontology=ops&section=guide&id=',
    ],
    [
      'knowledge',
      '业务知识',
      'ontology&view=library&ontology=ops&subview=list',
      'ontology',
      '/api/workspace?ontology=ops&section=knowledge&id=&slim=1&mode=claims&limit=20&offset=0&claimStatus=usable',
    ],
    [
      'structure',
      '知识结构',
      'ontology&view=structure&ontology=ops',
      'ontology',
      '/api/workspace?ontology=ops&section=structure&id=',
    ],
    ...[
      ['document', '文档'],
      ['chat', '群聊'],
      ['meeting', '会议纪要'],
      ['manual', '人工材料'],
    ].map(([kind, label]) => [
      kind === 'document' ? 'library' : kind,
      '资料库 · ' + label,
      'materials&view=library&kind=' + kind,
      'materials',
      library(kind),
    ]),
    [
      'collections',
      '采集管理',
      'materials&view=collections',
      'materials',
      '/materials/api/collection-tasks?offset=0&limit=20&runType=all',
      '/api/agents',
    ],
    [
      'people',
      '人员目录',
      'people&view=people',
      'people',
      '/materials/api/people?q=&offset=0&limit=50',
    ],
    [
      'orgbooks',
      '组织与分工',
      'people&view=orgbooks',
      'people',
      '/materials/api/org/directory?pending=count&type=company&includeDefault=1',
    ],
    [
      'voices',
      '发言与录音',
      'people&view=voices',
      'people',
      '/materials/api/voice-samples?group=person&q=&offset=0&limit=20',
    ],
    ['projects', '项目列表', 'projects&view=projects', 'projects', '/api/projects'],
    [
      'agents',
      'Agent 管理',
      'agents&view=agents',
      'agents',
      '/api/agent/workspace?ontology=ops&deferPending=1',
    ],
  ];
  const catalog = pages.map(([id, title, hash, group, ...paths]) => ({
    id,
    title,
    hash: '#module=' + hash.replace('ontology=ops', 'ontology=' + ontology),
    group,
    paths: paths.map(path => path.replace('ontology=ops', 'ontology=' + ontology)),
  }));
  const byId = new Map(catalog.map(p => [p.id, p]));
  const byPath = new Map(catalog.flatMap(page => page.paths.map(path => [path, page])));
  return { catalog, byId, byPath };
}
export const maxPage = 1536 * 1024;
