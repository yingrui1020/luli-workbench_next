// Routes keep each module's existing fields; only the module namespace is shared.
export const TERM_CONCEPT_FILTER = 'concept:term';
export const TERM_DEFINITION_FILTER = 'fact:termDefinition';

// Migrate saved filters and bookmarks without changing their search or selection.
export function migrateOntologyFilters(route) {
  if (!Object.hasOwn(route, 'onlyTerms') && !Object.hasOwn(route, 'confirmation')) return route;
  const { onlyTerms, confirmation, ...next } = route;
  if (next.view !== 'library' || (onlyTerms !== true && onlyTerms !== 'true')) return next;
  const subview = next.kind === 'claim' ? 'list' : next.subview || 'explore';
  if (subview === 'explore' && ['all', 'concept'].includes(next.kind || 'all'))
    next.kind = TERM_CONCEPT_FILTER;
  if (subview === 'list' && ['all', 'fact'].includes(next.claimType || 'all'))
    next.claimType = TERM_DEFINITION_FILTER;
  return next;
}

export const workbenchModules = [
  { id: 'home', name: '工作主页', icon: 'home', sections: [] },
  {
    id: 'ontology',
    name: '本体',
    icon: 'shapes',
    sections: [
      ['guide', '指南与综述'],
      ['library', '业务知识'],
      ['structure', '知识结构'],
    ],
  },
  {
    id: 'materials',
    name: '资料中心',
    icon: 'book',
    sections: [
      ['library', '资料库'],
      ['collections', '采集管理'],
    ],
  },
  {
    id: 'people',
    name: '人员管理',
    icon: 'person',
    sections: [
      ['people', '人员目录'],
      ['orgbooks', '组织与分工'],
      ['voices', '发言与录音'],
    ],
  },
  { id: 'projects', name: '项目', icon: 'folder', sections: [['projects', '项目列表']] },
  { id: 'agents', name: 'Agent', icon: 'agent', sections: [['agents', 'Agent 管理']] },
];
export const catalogModule = view =>
  ['people', 'orgbooks', 'person', 'voices', 'review'].includes(view) ? 'people' : 'materials';
export const routeHash = route =>
  '#' +
  new URLSearchParams(
    Object.fromEntries(
      Object.entries(route)
        .filter(([, value]) => value !== undefined && value !== null)
        .map(([key, value]) => [key, Array.isArray(value) ? value.join(',') : value])
    )
  ).toString();
export function resolveWorkbenchRoute(hash, { legacyCatalog = false } = {}) {
  const params = Object.fromEntries(new URLSearchParams(hash.replace(/^#/, '')));
  let module = params.module;
  if (module === 'permissions')
    return {
      module,
      owner: module,
      view: module,
      navSection: module,
      tab: params.tab || 'overview',
    };
  if (!workbenchModules.some(item => item.id === module)) {
    const emptyRoot = !legacyCatalog && !params.module && !params.view && !params.ontology;
    module = emptyRoot
      ? 'home'
      : legacyCatalog
        ? catalogModule(params.view)
        : ['people', 'orgbooks', 'person', 'voices'].includes(params.view)
          ? 'people'
          : ['material', 'source', 'collections', 'collection'].includes(params.view)
            ? 'materials'
            : ['projects', 'agents', 'home'].includes(params.view)
              ? params.view
              : 'ontology';
  }
  const defaults = {
    home: 'home',
    ontology: 'guide',
    materials: 'library',
    people: 'people',
    projects: 'projects',
    agents: 'agents',
  };
  let view = params.view || defaults[module];
  if (module === 'home') view = 'home';
  if (
    module === 'materials' &&
    !['library', 'material', 'sources', 'source', 'collections', 'collection'].includes(view)
  )
    view = defaults[module];
  if (module === 'people' && !['people', 'orgbooks', 'person', 'voices', 'review'].includes(view))
    view = defaults[module];
  if (
    module === 'ontology' &&
    !['guide', 'library', 'graph', 'review', 'sources', 'structure', 'organization'].includes(view)
  )
    view = defaults[module];
  if (['projects', 'agents'].includes(module)) view = module;
  // A link to an individual proposal carries a proposal ID, never an Agent run ID.
  if (module === 'ontology' && view === 'review' && !params.id) {
    const { module: _m, view: _v, ...rest } = params;
    return {
      ...rest,
      module: 'agents',
      view: 'agents',
      agentTab: 'runs',
      status: params.status || 'decision',
      navSection: 'agents',
      owner: 'agents',
    };
  }
  if (module === 'ontology' && view === 'sources') view = 'library';
  if (module === 'materials') {
    if (view === 'sources') view = 'library';
    if (view === 'source') {
      view = 'material';
      params.usage ||= 'all';
      params.tab = params.blockId ? 'content' : 'history';
    }
    if (view === 'material' && params.tab === 'source') params.tab = 'history';
  }
  const navSection =
    module === 'people' && view === 'review'
      ? 'voices'
      : {
          material: 'library',
          source: 'sources',
          collection: 'collections',
          person: 'people',
          graph: 'library',
          organization: 'library',
        }[view] || view;
  const legacy =
    module === 'projects' &&
    (params.legacy === '1' || (params.id && !params.id.startsWith('goal-')));
  if (module === 'projects' && !legacy)
    return { ...params, module, view, navSection: params.id || 'projects', owner: 'projects' };
  const route = {
    ...params,
    module,
    view,
    navSection,
    owner: module === 'projects' ? 'ontology' : module,
  };
  return module === 'ontology' ? migrateOntologyFilters(route) : route;
}
export function canonicalWorkbenchHash(route) {
  const { navSection, owner, ...params } = route;
  return routeHash(params);
}
