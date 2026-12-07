import { migrateOntologyFilters } from './workbench-route.mjs';
export const workspaceDefaults = {
  teamScope: '',
  teamFocus: '',
  teamEdition: '',
  teamKnowledge: '',
  teamMode: '',
  teamCompare: '',
  teamOpen: '',
  teamRosterOpen: '',
  agentTab: 'list',
  agentPage: '',
  batch: '',
  subview: '',
  objectTab: 'overview',
  objectHistory: '0',
  readingId: '',
  previewClosed: '0',
  expanded: '0',
  topicSection: '',
  topic: '',
  objectFilter: '',
  ruleFilter: '',
  onlyRelated: false,
  selectedIds: [],
  filter: '',
  page: 0,
  id: '',
  kind: 'all',
  claimType: 'all',
  claimStatus: 'usable',
  objectSort: 'auto',
  knowledgeSort: 'auto',
  org: '',
  evidenceFilter: 'all',
};
export const defaultSubview = view =>
  ({ guide: 'summary', library: 'explore', structure: 'objects' })[view] || '';
export const primaryView = view => (view === 'graph' ? 'library' : view);
export function normalizeWorkspaceRoute(state, params) {
  if (state.view === 'agents') {
    if (params && !params.has('agentTab')) state.agentTab = state.id ? 'runs' : 'list';
    if (!['list', 'runs'].includes(state.agentTab)) state.agentTab = 'list';
    if (state.agentPage !== 'models') state.agentPage = '';
  }
  for (const key of ['objectSort', 'knowledgeSort'])
    if (!['auto', 'updated', 'count', 'name'].includes(state[key])) state[key] = 'auto';
  if (state.view === 'sources') state.view = 'library';
  if (state.view === 'organization') {
    state.view = 'library';
    state.kind = 'orgUnit';
    state.subview = 'explore';
  }
  if (!state.subview)
    state.subview =
      state.view === 'library' && state.kind === 'claim' ? 'list' : defaultSubview(state.view);
  if (state.view === 'library' && state.kind === 'claim') {
    state.subview = 'list';
    state.kind = 'all';
  }
  if (state.query && !state.filter) {
    state.filter = state.query;
    state.query = '';
    state.searchOpen = false;
  }
  if (['guide', 'library', 'graph', 'structure', 'review'].includes(state.view)) {
    state.project = '';
    state.graphProject = 'all';
  }
  if (params?.has('selectedIds'))
    state.selectedIds = (params.get('selectedIds') || '').split(',').filter(Boolean);
}
export function createViewMemory(storage) {
  const read = id => {
    try {
      return JSON.parse(storage.getItem(`luli-workspace:${id}`) || '{}');
    } catch {
      return {};
    }
  };
  const write = (id, value) => {
    try {
      storage.setItem(`luli-workspace:${id}`, JSON.stringify(value));
    } catch {}
  };
  const key = (view, subview) => `${view}/${subview || defaultSubview(view)}`;
  return {
    remember(state, scroll = 0) {
      const memory = read(state.ontology);
      memory.routes ||= {};
      memory.routes[key(state.view, state.subview)] = {
        ...Object.fromEntries(
          Object.keys(workspaceDefaults).map(k => [
            k,
            structuredClone(state[k] ?? workspaceDefaults[k]),
          ])
        ),
        scroll,
      };
      memory.last ||= {};
      memory.last[primaryView(state.view)] = { view: state.view, subview: state.subview };
      write(state.ontology, memory);
    },
    restore(ontology, view, subview) {
      const memory = read(ontology);
      if (subview === undefined && memory.last?.[view]) ({ view, subview } = memory.last?.[view]);
      subview ??= defaultSubview(view);
      return migrateOntologyFilters({
        ...structuredClone(workspaceDefaults),
        view,
        subview,
        ...memory.routes?.[key(view, subview)],
      });
    },
    read,
    write,
  };
}
