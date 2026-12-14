import { referenceSection, organizationLink } from '../people/organization-knowledge.mjs';
import { createHistoryController, historyFilter } from '../agents/agent-run-view.mjs';
import {
  createQuestionController,
  questionsView,
  evidenceRequestsView,
} from './review-questions.mjs';
import {
  createAgentConfigController,
  createAgentModelController,
} from '../agents/agent-model-settings.mjs';
import {
  activeRunStatus,
  agentDirectory,
  readAgentDirectory,
} from '../materials/material-sync-ui.mjs';
import { createAgentTaskController } from '../agents/agent-task-dialog.mjs';
import { mountListControls } from '../core/list-controls.mjs';
import { KNOWLEDGE_TYPES } from './knowledge-schema.mjs';
import { createOntologyWorkspace } from './ontology-workspace.mjs';
import {
  workspaceDefaults,
  normalizeWorkspaceRoute,
  createViewMemory,
  primaryView,
} from '../core/workspace-state.mjs';
import * as workspaceCache from '../core/workspace-cache.mjs';
import {
  getCachedWorkspace,
  putCachedWorkspace,
  invalidateWorkspaceCache,
} from '../core/workspace-cache.mjs';
import { typeName, knowledgeRefs, knowledgeTypeName } from './ontology-model.mjs';
import * as coreUi from '../core/ui.mjs';
import {
  escape as e,
  button as b,
  icon,
  searchInput,
  onSearchInput,
  isComposingKey,
  date,
  external,
  field,
  typeDescription,
  referencePending,
} from '../core/ui.mjs';
import { agentView } from '../agents/agent-view.mjs';

import { createEditor } from './workbench-editor.mjs';
import { renderReadingMarkdown } from '../core/reading-markdown.mjs';

export function createWorkbench({ app, modal, shell, navigate, isActive, onRoute }) {
  let active = false,
    networkModule;
  const needsNetwork = () =>
    state.view === 'graph' || (state.view === 'structure' && state.subview === 'rules');
  const missingViewModules = () =>
    (needsNetwork() && !networkModule) || (state.view === 'graph' && !workspace.graph);
  const state = {
    ontology: 'ops',
    view: 'guide',
    id: '',
    filter: '',
    page: 0,
    kind: 'all',
    claimType: 'all',
    claimStatus: 'all',
    org: '',
    evidenceFilter: 'all',
    project: '',
    source: '',
    snapshot: '',
    block: '',
    section: 'body',
    offset: 0,
    graphProject: 'all',
    graphIsolated: '0',
    graphKinds: [],
    graphEmphasis: [],
    graphFocus: '',
    graphDepth: 1,
    graphSelected: '',
    searchScope: 'current',
    query: '',
    searchOpen: false,
    ontologyMenu: false,
    data: null,
    session: null,
    reading: null,
    agentDetail: null,
    batchDetail: null,
    batchIndex: null,
    batch: '',
    ...structuredClone(workspaceDefaults),
  };
  const viewMemory = createViewMemory(sessionStorage);
  const remember = () => viewMemory.remember(state, window.scrollY);
  const urlFields = [
    'teamScope',
    'teamFocus',
    'teamEdition',
    'teamKnowledge',
    'teamMode',
    'teamCompare',
    'teamOpen',
    'teamRosterOpen',
    'agentTab',
    'agentPage',
    'batch',
    'subview',
    'objectTab',
    'objectHistory',
    'readingId',
    'previewClosed',
    'expanded',
    'topicSection',
    'topic',
    'objectFilter',
    'ruleFilter',
    'onlyRelated',
    'selectedIds',
    'ontology',
    'view',
    'id',
    'filter',
    'page',
    'kind',
    'claimType',
    'claimStatus',
    'org',
    'objectSort',
    'knowledgeSort',
    'evidenceFilter',
    'project',
    'source',
    'snapshot',
    'block',
    'section',
    'offset',
    'graphProject',
    'graphIsolated',
    'graphFocus',
    'graphDepth',
    'graphSelected',
    'searchScope',
    'query',
  ];
  const urlDefaults = Object.fromEntries(urlFields.map(key => [key, state[key]]));
  let serial = 0,
    poll,
    toastTimer,
    progressRefresh,
    renderedRoute,
    dataOntology,
    indexOntology,
    dataKey,
    pendingRequest,
    pendingAutoOpenDecision = false,
    pendingIssueId = '',
    hydratedRecordIds = new Set(),
    loadedObjectClaims = new Set();
  const records = () => state.data?.records || [],
    types = () =>
      (state.data?.types || [])
        .slice()
        .sort(
          (a, b) =>
            (['concept', 'orgUnit', 'role', 'person'].includes(a.typeKey)
              ? ['concept', 'orgUnit', 'role', 'person'].indexOf(a.typeKey)
              : 4) -
            (['concept', 'orgUnit', 'role', 'person'].includes(b.typeKey)
              ? ['concept', 'orgUnit', 'role', 'person'].indexOf(b.typeKey)
              : 4)
        )
        .map(type => ({
          ...type,
          name: typeName(type),
          fields: type.fields.map(field =>
            type.builtin && type.typeKey === 'concept' && field.key === 'category'
              ? { ...field, label: '主题分类' }
              : field
          ),
        })),
    record = id => records().find(item => item.id === id),
    ofKind = kind => records().filter(item => item.kind === kind),
    claims = () => state.data?.claims || [],
    source = id => state.data.sources.find(item => item.id === id),
    pending = () => (state.data.proposals || []).filter(item => item.state === 'pending');
  const name = id => record(id)?.name || '未指定';
  const labels = {
    adopted: '已采纳',
    contested: '待确认',
    withdrawn: '已撤回',
    superseded: '已被替代',
    fact: '事实与规则',
    assignment: '人员任职',
    relation: '对象关系',
  };
  const refs = knowledgeRefs;
  const attr = id => `data-id="${e(id)}"`;
  function toast(text) {
    if (typeof coreUi.showToast === 'function') {
      coreUi.showToast(text);
      return;
    }
    const node = document.querySelector('#toast');
    if (!node) return;
    node.textContent = text;
    node.classList.add('visible');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => node.classList.remove('visible'), 4000);
  }
  function error(message) {
    const node = modal.open
      ? modal.querySelector('.form-error')
      : document.querySelector('#knowledge-drawer[open] .form-error') ||
        document.querySelector('#page-error');
    if (node) {
      node.textContent = message;
      node.hidden = false;
      node.setAttribute('tabindex', '-1');
      node.focus();
    } else toast(message);
  }
  async function api(path, body, { _retriedSession = false } = {}) {
    const response = await fetch(path, {
      method: body ? 'POST' : 'GET',
      headers: body ? { 'Content-Type': 'application/json', 'X-Luli-Session': state.session } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    if (response.status === 404 && /^\/api\/workspace(?:\?|\/knowledge-options\?)/.test(path))
      return api(
        '/api/bootstrap?ontology=' +
          encodeURIComponent(
            new URL(path, location.origin).searchParams.get('ontology') || state.ontology
          )
      );
    const value = await response.json();
    if (
      body &&
      response.status === 403 &&
      !_retriedSession &&
      String(value?.error || '').includes('页面已过期')
    ) {
      const fresh = await fetch('/api/session', { method: 'GET' });
      if (fresh.ok) {
        const info = await fresh.json();
        if (info?.session) {
          state.session = info.session;
          return api(path, body, { _retriedSession: true });
        }
      }
    }
    if (!response.ok) {
      const failure = Error(String(value.error || '操作未完成').replaceAll('知识条目', '知识'));
      failure.status = response.status;
      throw failure;
    }
    return value;
  }
  let lastWorkspaceEtag = null;
  function hydrateClaims(data) {
    if (!data?.claimAssessments) return data;
    const byId = new Map((data.records || []).map(record => [record.id, record]));
    return {
      ...data,
      claims: (data.claims || []).map(assessment => {
        const merged = { ...byId.get(assessment.id), ...assessment };
        if (merged.claimType === 'relation') {
          if (!merged.fromId && merged.subjectId) merged.fromId = merged.subjectId;
          if (!merged.toId && merged.targetId) merged.toId = merged.targetId;
          if (!merged.relationType && merged.predicate) merged.relationType = merged.predicate;
        }
        return merged;
      }),
    };
  }
  async function ensureFullRecord(id) {
    if (!id || !state.data?.slim || hydratedRecordIds.has(id)) return;
    const page = state.data;
    const existing = record(id) || claims().find(c => c.id === id);
    if (existing && existing._fullHydrated) return;
    try {
      const detail = await api('/api/record?id=' + encodeURIComponent(id));
      const full = detail?.record;
      if (!full || page !== state.data) return;
      hydratedRecordIds.add(id);
      full._fullHydrated = true;
      const recIdx = (state.data.records || []).findIndex(r => r.id === id);
      if (recIdx >= 0) state.data.records[recIdx] = { ...state.data.records[recIdx], ...full };
      else state.data.records = [...(state.data.records || []), full];
      const claimIdx = (state.data.claims || []).findIndex(c => c.id === id);
      if (claimIdx >= 0) state.data.claims[claimIdx] = { ...state.data.claims[claimIdx], ...full };
      if (active) render();
    } catch {}
  }
  async function ensureObjectClaims(objectId) {
    if (!objectId || !state.data?.slim || loadedObjectClaims.has(objectId)) return;
    loadedObjectClaims.add(objectId);
    try {
      const params = new URLSearchParams({
        ontology: state.ontology,
        section: 'knowledge',
        slim: '1',
        mode: 'claims',
        objectId,
        limit: '200',
      });
      const res = await api('/api/workspace?' + params);
      if (!res || !state.data) return;
      const hydrated = hydrateClaims(res);
      const existingIds = new Set((state.data.claims || []).map(c => c.id));
      const nextClaims = [...(state.data.claims || [])];
      for (const c of hydrated.claims || []) {
        if (!existingIds.has(c.id)) {
          existingIds.add(c.id);
          nextClaims.push(c);
        }
      }
      state.data.claims = nextClaims;
      const recIds = new Set((state.data.records || []).map(r => r.id));
      const nextRecords = [...(state.data.records || [])];
      for (const r of hydrated.records || []) {
        if (!recIds.has(r.id)) {
          recIds.add(r.id);
          nextRecords.push(r);
        }
      }
      state.data.records = nextRecords;
      if (active) render();
    } catch {
      loadedObjectClaims.delete(objectId);
    }
  }
  async function fetchWorkspaceWithEtag(path, etag) {
    const headers = etag ? { 'If-None-Match': etag } : {};
    const response = await fetch(path, { method: 'GET', headers });
    if (response.status === 304)
      return { notModified: true, etag: response.headers.get('etag') || etag };
    if (response.status === 404 && /^\/api\/workspace(?:\?|\/knowledge-options\?)/.test(path)) {
      const data = await api(
        '/api/bootstrap?ontology=' +
          encodeURIComponent(
            new URL(path, location.origin).searchParams.get('ontology') || state.ontology
          )
      );
      return { notModified: false, data, etag: null };
    }
    const value = await response.json();
    if (!response.ok) {
      const failure = Error(String(value.error || '操作未完成').replaceAll('知识条目', '知识'));
      failure.status = response.status;
      throw failure;
    }
    return { notModified: false, data: value, etag: response.headers.get('etag') };
  }
  async function command(input, generation = state.data.publication.generation) {
    const result = await api('/api/command', {
      ...input,
      expectedGeneration: generation,
      operationId: crypto.randomUUID(),
    });
    invalidateWorkspaceCache(state.ontology);
    lastWorkspaceEtag = null;
    return result;
  }
  function readUrl() {
    const params = new URLSearchParams(location.hash.slice(1));
    for (const key of urlFields)
      state[key] = params.has(key)
        ? ['page', 'offset', 'graphDepth'].includes(key)
          ? Math.max(0, Number(params.get(key)) || 0)
          : key === 'onlyRelated'
            ? params.get(key) === 'true'
            : key === 'selectedIds'
              ? (params.get(key) || '').split(',').filter(Boolean)
              : params.get(key)
        : structuredClone(urlDefaults[key]);
    state.searchOpen = false;
    state.ontologyMenu = false;
    state.graphKinds = (params.get('kinds') || '').split(',').filter(Boolean);
    state.graphEmphasis = (params.get('emphasis') || '').split(',').filter(Boolean);
    if (!params.has('view')) Object.assign(state, viewMemory.restore(state.ontology, 'guide'));
    normalizeWorkspaceRoute(state, params);
    pendingAutoOpenDecision = false;
    pendingIssueId = params.get('issueId') || '';

    // The queue moved to execution history. Keep direct proposal bookmarks readable.
    if (state.view === 'review' && !state.id) {
      state.view = 'agents';
      state.agentTab = 'runs';
      state.agentPage = '';
      state.id = '';
      state.batch = '';
      historyFilter(state.ontology).status = 'decision';
      pendingAutoOpenDecision = true;
    }

    // Honor Agent deep-link hash parameters from Home / external links.
    if (state.view === 'agents' || params.get('module') === 'agents') {
      state.view = 'agents';
      const batchId = params.get('batchId');
      const runId = params.get('runId');
      const statusParam = params.get('status');
      const modelsParam = params.get('models') === '1' || params.get('agentModal') === 'models';
      if (modelsParam) {
        state.agentPage = 'models';
      }
      if (batchId) {
        state.agentTab = 'runs';
        state.id = batchId;
        state.batch = '1';
      } else if (runId) {
        state.agentTab = 'runs';
        state.id = runId;
        state.batch = '';
      }
      if (statusParam) {
        historyFilter(state.ontology).status = statusParam;
        if (!params.has('agentTab')) state.agentTab = 'runs';
        if (statusParam === 'decision' && !state.id) {
          pendingAutoOpenDecision = true;
        }
      }
    }
  }

  function isDefaultFieldValue(key, value) {
    if (value === '' || value === false || value === undefined || value === null) return true;
    if (Array.isArray(value)) return value.length === 0;
    const def = urlDefaults[key];
    if (value === def) return true;
    if ((value === 0 || value === '0') && (def === 0 || def === '0' || def === '')) return true;
    return false;
  }

  function activeUrlFieldsForView(view, subview) {
    if (view === 'agents') return ['agentTab', 'agentPage', 'id', 'batch'];
    if (view === 'projects')
      return ['id', 'filter', 'page', 'source', 'snapshot', 'block', 'section', 'offset'];
    const base = [
      'subview',
      'id',
      'filter',
      'page',
      'source',
      'snapshot',
      'block',
      'section',
      'offset',
    ];
    if (view === 'guide') return base;
    if (view === 'structure') return [...base, 'ruleFilter'];
    if (view === 'graph')
      return [
        ...base,
        'expanded',
        'readingId',
        'graphProject',
        'graphIsolated',
        'graphFocus',
        'graphDepth',
        'graphSelected',
        'teamScope',
        'teamFocus',
        'teamEdition',
        'teamKnowledge',
        'teamMode',
        'teamCompare',
        'teamOpen',
        'teamRosterOpen',
      ];
    // view === 'library'
    return [
      ...base,
      'expanded',
      'readingId',
      'previewClosed',
      'objectTab',
      'objectHistory',
      'kind',
      'claimType',
      'claimStatus',
      'objectSort',
      'knowledgeSort',
      'evidenceFilter',
      'topicSection',
      'topic',
      'objectFilter',
      'ruleFilter',
      'onlyRelated',
      'selectedIds',
      ...(subview ? [] : []),
    ];
  }

  function url(replace = false, extra = {}) {
    const mod = ['projects', 'agents'].includes(state.view) ? state.view : 'ontology';
    const params = new URLSearchParams({
      module: mod,
      ontology: state.ontology,
      view: state.view,
    });
    for (const key of activeUrlFieldsForView(state.view, state.subview)) {
      const val = state[key];
      if (isDefaultFieldValue(key, val)) continue;
      params.set(key, Array.isArray(val) ? val.join(',') : val);
    }
    if (state.view === 'agents' && state.agentTab === 'runs') {
      const st = historyFilter(state.ontology).status;
      if (st && st !== 'all') params.set('status', st);
    }
    if (state.view === 'graph') {
      const allTypeKeys = types().map(t => t.typeKey);
      const customKinds =
        state.graphKinds.length > 0 &&
        (state.graphKinds.length !== allTypeKeys.length ||
          state.graphKinds.some(k => !allTypeKeys.includes(k)));
      if (customKinds) params.set('kinds', state.graphKinds.join(','));
      if (state.graphEmphasis.length) params.set('emphasis', state.graphEmphasis.join(','));
    }
    remember();
    history[replace ? 'replaceState' : 'pushState'](
      { ...history.state, ...extra },
      '',
      `#${params}`
    );
  }
  function editingPage() {
    const focused = document.activeElement;
    return (
      modal.open ||
      !!document.querySelector('.rh-drawer[open], .agent-config-drawer[open]') ||
      (app.contains(focused) &&
        focused.matches(
          'input[type="search"], input[type="text"], input:not([type]), textarea, [contenteditable="true"]'
        ))
    );
  }
  async function checkRevisionNow() {
    if (!active || (typeof document !== 'undefined' && document.hidden)) return;
    const current = serial;
    try {
      if (editingPage()) {
        schedulePoll();
        return;
      }
      if (!state.data?.revision || onRunHistory()) {
        await load({ quiet: true });
        return;
      }
      const section = pageSection();
      const latest = await api(
        '/api/workspace/revision?ontology=' +
          encodeURIComponent(state.ontology) +
          '&section=' +
          encodeURIComponent(section)
      );
      if (current !== serial || !active) return;
      if (latest.revision !== state.data?.revision) await load({ quiet: true });
      else if (latest.hasActiveRuns) schedulePoll();
    } catch (err) {
      if (active && current === serial) {
        toast(err.message);
        schedulePoll();
      }
    }
  }
  function schedulePoll() {
    clearTimeout(poll);
    if (typeof document !== 'undefined' && document.hidden) return;
    poll = setTimeout(checkRevisionNow, 5000);
  }
  function onVisibilityChange() {
    if (!active) return;
    if (document.hidden) {
      clearTimeout(poll);
    } else {
      checkRevisionNow();
    }
  }
  function pageSection() {
    if (state.view === 'agents') return 'agents';
    if (state.view === 'review') return 'review';
    if (state.view === 'guide') return 'guide';
    if (state.view === 'structure') return 'structure';
    return state.view === 'graph' ? 'graph' : 'knowledge';
  }
  function knowledgeQuerySignature() {
    if (state.view !== 'library' || state.subview !== 'list' || state.ruleFilter) return '';
    return [
      state.page,
      state.claimType,
      state.claimStatus,
      state.filter,
      state.objectFilter,
      state.topicSection,
      state.topic,
    ].join('|');
  }
  function pageKey(section = pageSection()) {
    const extra =
      section === 'review'
        ? state.id
        : section === 'knowledge'
          ? state.subview + ':' + knowledgeQuerySignature()
          : '';
    return [state.ontology, section, extra].join('/');
  }
  function onRunHistory() {
    return (
      state.view === 'agents' &&
      state.agentTab === 'runs' &&
      state.agentPage !== 'models' &&
      !state.source
    );
  }
  async function loadHistoryIndex(ontology) {
    const filter = historyFilter(ontology);
    const query = new URLSearchParams({
      ontology,
      source: filter.source,
      status: filter.status,
      q: filter.text.trim(),
    });
    try {
      return await api('/api/agent/batches?' + query);
    } catch (error) {
      if (error.status !== 404) throw error;
      return {
        batches: [],
        legacyRuns: await api('/api/agent/history?ontology=' + encodeURIComponent(ontology)),
      };
    }
  }
  async function load({ quiet = false, reuseHistory = false, fullWorkspace = false } = {}) {
    if (active && quiet && editingPage()) {
      schedulePoll();
      return;
    }
    clearTimeout(poll);
    const version = ++serial,
      ontology = state.ontology,
      query = '?ontology=' + encodeURIComponent(ontology);
    const section = pageSection() === 'agents' && fullWorkspace ? 'knowledge' : pageSection();
    const key = pageKey(section);
    const agentPage = section === 'agents' && !state.source;
    const historyPage = agentPage && onRunHistory();
    const cached = historyPage && reuseHistory && dataKey === key;
    const useIdbCache = !cached;
    const cacheStorageKey = agentPage ? `agents:${ontology}:workspace` : key;
    const readCache =
      typeof workspaceCache.readSwrCache === 'function'
        ? k => workspaceCache.readSwrCache(k, { persist: true })
        : k => getCachedWorkspace(k);
    const writeCache = (k, entry) =>
      typeof workspaceCache.writeSwrCache === 'function'
        ? workspaceCache.writeSwrCache(k, entry, { persist: true })
        : putCachedWorkspace(k, entry);
    const cachedEntry = useIdbCache ? await readCache(cacheStorageKey) : null;
    if (version !== serial) return;
    let paintedFromCache = false;
    if (cachedEntry?.data && !quiet && !state.source && active) {
      const preview = hydrateClaims(cachedEntry.data);
      preview.knowledgeTypes ||= KNOWLEDGE_TYPES;
      state.data = preview;
      dataOntology = ontology;
      dataKey = key;
      if (preview.session && !state.session) state.session = preview.session;
      if (!state.graphKinds.length && !new URLSearchParams(location.hash.slice(1)).has('kinds'))
        state.graphKinds = types().map(type => type.typeKey);
      if (state.view !== 'graph' || workspace.graph) {
        render();
        paintedFromCache = true;
      }
    }
    let workspacePath;
    if (agentPage) {
      workspacePath = '/api/agent/workspace' + query + '&deferPending=1';
    } else {
      const wsParams = new URLSearchParams({
        ontology,
        section,
        id: state.id || '',
      });
      if (section === 'graph') {
        wsParams.set('slim', '1');
      } else if (section === 'knowledge' && !fullWorkspace && !state.ruleFilter) {
        wsParams.set('slim', '1');
        if (state.subview === 'list') {
          wsParams.set('mode', 'claims');
          wsParams.set('limit', '20');
          wsParams.set('offset', String(Math.max(0, (state.page || 0) * 20)));
          if (state.claimType && state.claimType !== 'all')
            wsParams.set('claimType', state.claimType);
          if (state.claimStatus && state.claimStatus !== 'all')
            wsParams.set('claimStatus', state.claimStatus);
          if (state.filter) wsParams.set('q', state.filter);
          if (state.objectFilter) wsParams.set('objectId', state.objectFilter);
          if (state.topicSection) wsParams.set('topicSection', state.topicSection);
          if (state.topic) wsParams.set('topic', state.topic);
        } else {
          wsParams.set('mode', 'both');
          wsParams.set('limit', '200');
          if (state.id) wsParams.set('objectId', state.id);
        }
      }
      workspacePath = '/api/workspace?' + wsParams;
    }
    const requestEtag =
      useIdbCache && !agentPage
        ? cachedEntry?.etag || (dataKey === key ? lastWorkspaceEtag : null)
        : null;
    const workspaceRequest = cached
      ? { notModified: false, data: state.data, etag: lastWorkspaceEtag }
      : useIdbCache && !agentPage
        ? fetchWorkspaceWithEtag(workspacePath, requestEtag)
        : api(workspacePath).then(data => ({ notModified: false, data, etag: null }));
    const requests = [
      Promise.resolve(workspaceRequest).then(async result => {
        if (result.notModified) {
          let base = cachedEntry?.data || state.data;
          if (base && !base.session && !state.session) {
            const sessionInfo = await api('/api/session');
            base.session = sessionInfo.session;
          }
          if (fullWorkspace && base && base.agents == null) {
            const directory = await readAgentDirectory(api);
            if (directory) base = { ...base, ...directory };
          }
          return { notModified: true, data: base, etag: result.etag };
        }
        let data = result.data;
        if ((agentPage || fullWorkspace) && data.agents == null) {
          const directory = await readAgentDirectory(api);
          if (directory) data = { ...data, ...directory };
        }
        if (useIdbCache && (data?.revision || agentPage)) {
          writeCache(cacheStorageKey, { etag: result.etag, revision: data.revision, data });
        }
        return { notModified: false, data, etag: result.etag };
      }),
      historyPage && (!reuseHistory || indexOntology !== ontology)
        ? loadHistoryIndex(ontology)
        : null,
      historyPage && state.id
        ? (async () => {
            try {
              return {
                batch: state.batch === '1',
                data: await api(
                  (state.batch === '1'
                    ? '/api/agent/batch?id='
                    : '/api/agent/run?presentation=history&id=') + encodeURIComponent(state.id)
                ),
              };
            } catch (err) {
              if (err.status !== 404) throw err;
              if (state.batch !== '1') {
                try {
                  return {
                    batch: true,
                    data: await api('/api/agent/batch?id=' + encodeURIComponent(state.id)),
                  };
                } catch (batchErr) {
                  if (batchErr.status !== 404) throw batchErr;
                }
              }
              return { missing: true };
            }
          })()
        : null,
      needsNetwork() && !networkModule ? import('./network-view.mjs') : null,
      state.view === 'graph' && !workspace.graph ? workspace.loadGraph() : null,
    ];
    let result;
    try {
      result = await Promise.all(requests);
    } catch (err) {
      if (version !== serial) return;
      throw err;
    }
    if (version !== serial) return;
    const [workspaceResult, index, detail, network] = result;
    let data = workspaceResult.data;
    if (useIdbCache) lastWorkspaceEtag = workspaceResult.etag || null;
    if (network) networkModule = network;
    if (!workspaceResult.notModified || !paintedFromCache) {
      data = hydrateClaims(data);
    } else if (data?.claimAssessments) {
      data = state.data;
    }
    state.data = data;
    hydratedRecordIds = new Set();
    loadedObjectClaims = new Set(state.id ? [state.id] : []);
    dataOntology = ontology;
    dataKey = key;
    if (!historyPage) indexOntology = null;
    if (index) {
      state.runIndex = index.legacyRuns || [];
      state.batchIndex = index.batches || [];
      state.runIssues = index.issues || { decisions: [], publishables: [], systems: [] };
      state.publicationPolicy = index.publicationPolicy || state.data?.publicationPolicy || null;
      indexOntology = ontology;
    }
    if (detail?.missing) {
      state.id = '';
      state.batch = '';
      state.agentDetail = null;
      state.batchDetail = null;
      url(true);
      remember();
      toast('原执行记录不存在，已返回列表');
    } else if (detail) {
      const payload = detail.data || detail;
      if (detail.batch || state.batch === '1') {
        if (state.batch !== '1') {
          state.batch = '1';
          url(true);
        }
        state.batchDetail = payload.batch || payload;
      } else state.agentDetail = payload;
    }
    if (data.organizationManaged) {
      if (data.allOrganizationManaged && state.claimType === 'assignment') {
        state.claimType = 'history:assignment';
        state.claimStatus = 'all';
      }
      if (data.allOrganizationManaged && state.ruleFilter === 'orgUnit:parent:orgUnit') {
        state.view = 'library';
        state.subview = 'list';
        state.claimType = 'history:parent';
        state.claimStatus = 'all';
        state.ruleFilter = '';
      }
      if (state.claimType?.startsWith('history:') && state.claimStatus === 'usable')
        state.claimStatus = 'all';
    }
    state.data.knowledgeTypes ||= KNOWLEDGE_TYPES;
    state.session = data.session;
    if (
      data.records.some(item => item.kind === 'ontology') &&
      !data.records.some(item => item.kind === 'ontology' && item.id === state.ontology)
    ) {
      state.ontology = data.records.find(item => item.kind === 'ontology').id;
      if (!new URLSearchParams(location.hash.slice(1)).has('kinds'))
        state.graphKinds = types().map(type => type.typeKey);
      if (active) url(true);
      return load({ quiet, fullWorkspace });
    }
    if (!state.graphKinds.length && !new URLSearchParams(location.hash.slice(1)).has('kinds'))
      state.graphKinds = types().map(type => type.typeKey);
    if (state.source) await loadReading();
    if (version !== serial) return;
    const deferRender = quiet && editingPage();
    if (
      active &&
      !deferRender &&
      !(workspaceResult.notModified && paintedFromCache && !state.source && !network)
    )
      render();
    if (active && historyPage && !state.id) {
      if (pendingIssueId) {
        const targetIssueId = pendingIssueId;
        pendingIssueId = '';
        pendingAutoOpenDecision = false;
        runHistory.openIssue(targetIssueId);
      } else if (pendingAutoOpenDecision) {
        pendingAutoOpenDecision = false;
        runHistory.openFirstDecision();
      }
    }
    if (active && state.data?.slim && state.view === 'library') {
      if (state.subview === 'list' && state.id && state.previewClosed !== '1') {
        ensureFullRecord(state.id);
      } else if (state.subview === 'explore' && state.id) {
        ensureObjectClaims(state.id);
      }
    }
    if (active && data.revision && data.pendingCount === undefined) {
      const stamp = ontology + '/' + data.revision;
      if (pendingRequest?.stamp !== stamp)
        pendingRequest = { stamp, value: api('/api/workspace/pending' + query) };
      pendingRequest.value
        .then(value => {
          if (active && version === serial) {
            state.data.pendingCount = value.pendingCount;
            shell.update({ pending: value.pendingCount });
          }
        })
        .catch(() => {
          if (pendingRequest?.stamp === stamp) pendingRequest = null;
        });
    }
    clearTimeout(poll);
    if (
      active &&
      (deferRender ||
        data.hasActiveRuns ||
        (historyPage &&
          (activeRunStatus(state.batchDetail?.status) ||
            state.batchIndex?.some(batch => activeRunStatus(batch.status)))) ||
        data.runs?.some(run => ['queued', 'reading', 'running'].includes(run.status)) ||
        data.jobs?.some(job => job.state === 'running'))
    )
      schedulePoll();
  }
  async function loadReading() {
    state.reading = await api(
      `/api/source?ontology=${encodeURIComponent(state.ontology)}&id=${encodeURIComponent(state.source)}&snapshot=${encodeURIComponent(state.snapshot)}&block=${encodeURIComponent(state.block)}&section=${state.section}&offset=${state.offset}&q=${encodeURIComponent(state.filter)}`
    );
  }
  function openHistory() {
    if (indexOntology !== state.ontology) {
      state.runIndex = null;
      state.batchIndex = null;
    }
    state.agentDetail = null;
    state.batchDetail = null;
    if (dataOntology === state.ontology && (state.id || !state.runIndex)) render();
    return load({ reuseHistory: true });
  }
  function go(view, id, patch = {}) {
    if (view === 'review') {
      historyFilter(state.ontology).status = 'decision';
      pendingAutoOpenDecision = true;
      return go('agents', '', { agentTab: 'runs', ...patch });
    }
    runHistory.close();
    agentConfig.close({ returnBack: false });
    agentTasks.close();
    agentModels.close({ restore: false });
    serial++;
    workspace.capture();
    remember();
    const restored = viewMemory.restore(state.ontology, view, patch.subview);
    Object.assign(state, restored, patch);
    if (id !== undefined) state.id = id;
    state.batch = view === 'agents' ? patch.batch || '' : '';
    if (view === 'agents' && id) {
      state.agentTab = 'runs';
      state.agentPage = '';
    }
    state.source = '';
    state.snapshot = '';
    state.block = '';
    state.offset = 0;
    state.section = 'body';
    state.ontologyMenu = false;
    state.searchOpen = false;
    state.reading = null;
    normalizeWorkspaceRoute(state);
    url(false, { returnTo: null });
    if (onRunHistory()) openHistory().catch(err => error(err.message));
    else if (dataKey !== pageKey() || missingViewModules()) {
      shell.loading('ontology', {
        module: view === 'projects' ? 'projects' : view === 'agents' ? 'agents' : 'ontology',
        view: primaryView(view),
      });
      load().catch(err => shell.failure('ontology', err.message));
    } else render();
    window.scrollTo(0, view === 'agents' && id ? 0 : restored.scroll || 0);
  }
  async function returnContext() {
    const back = history.state?.returnTo;
    if (back) {
      workspace.capture();
      remember();
      history.pushState(back.historyState || {}, '', back.hash);
      readUrl();
      await load();
      window.scrollTo(0, back.scrollY || 0);
    } else {
      state.id = '';
      url();
      render();
    }
  }

  const agentModels = createAgentModelController({
    api,
    toast,
    onAgent: (id, options) => agentConfig.open(id, options),
    render: () => {
      if (state.view === 'agents') render();
    },
    onSettings: snapshot => {
      if (!state.data) return;
      if (snapshot.agents?.some(agent => agent.modelMode)) state.data.agents = snapshot.agents;
      if (snapshot.defaults) state.data.defaults = snapshot.defaults;
      if (snapshot.ontologies) state.data.ontologies = snapshot.ontologies;
    },
  });
  const editor = createEditor({
    state,
    api,
    command,
    load,
    record,
    types,
    ofKind,
    toast,
    go,
    onTaskCreated: async (run, ontologyId) => {
      toast('任务已提交，可在执行记录查看进度。');
      navigate(
        '#' +
          new URLSearchParams({
            module: 'agents',
            view: 'agents',
            ontology: ontologyId,
            id: run.batchId || run.id,
            ...(run.batchId ? { batch: '1' } : {}),
          })
      );
    },
  });
  const agentTasks = createAgentTaskController({
    api,
    getOntologies: () => ofKind('ontology'),
    getOntology: () => state.ontology,
    getConfig: () => state.data.agent,
    openExtraction: options => editor.openExtraction(options),
    onCreated: async (run, ontologyId) => {
      toast('任务已提交，可在执行记录查看进度。');
      navigate(
        '#' +
          new URLSearchParams({
            module: 'agents',
            view: 'agents',
            ontology: ontologyId,
            id: run.batchId || run.id,
            ...(run.batchId ? { batch: '1' } : {}),
          })
      );
    },
  });
  const runHistory = createHistoryController({
    state,
    go,
    render,
    root: app,
    api,
    toast,
    reload: () => load().catch(err => error(err.message)),
    control: async input => {
      await api('/api/agent/batch/control', input);
      await load();
    },
  });
  const questionAction = createQuestionController({ state, api, load, toast });
  const agentConfig = createAgentConfigController({
    api,
    toast,
    getSnapshot: () => ({
      agents: agentDirectory(state.data),
      defaults: state.data.defaults || agentModels.state.snapshot?.defaults,
      catalog: agentModels.state.catalog,
      publicationPolicies: state.data.publicationPolicies,
    }),
    onSaved: ({ agent, agents, publicationPolicies }) => {
      const directory =
        agents || agentDirectory(state.data).map(item => (item.id === agent.id ? agent : item));
      state.data.agents = directory;
      if (publicationPolicies) {
        state.data.publicationPolicies = publicationPolicies;
        const current = publicationPolicies.find(item => item.ontologyId === state.ontology);
        if (current) {
          state.data.publicationPolicy = current;
          state.publicationPolicy = current;
        }
      }
      const manager = directory.find(item => item.id === 'ontology-manager');
      if (manager) state.data.agent = { ...state.data.agent, ...manager };
      if (agentModels.state.snapshot) agentModels.accept({ agents: directory });
      render();
      if (publicationPolicies && onRunHistory()) load({ quiet: true }).catch(() => {});
    },
  });
  const workspace = createOntologyWorkspace({
    isActive,
    state,
    records,
    types,
    claims,
    record,
    go,
    url,
    render,
    api,
    command,
    load,
    toast,
    remember,
    returnContext,
    openRecord,
    ensureFullRecord,
    ensureObjectClaims,
    mountNetwork: (...args) => networkModule.mountNetwork(...args),
    filterSelect,
    empty,
    pagination,
    entityDetail,
    claimDetail,
    claimCard,
    evidence,
    footer,
    renderGuideBody,
    summaryView,
    reviewView,
    scope,
    labels,
  });
  function pageTitle(title, description = '', actions = '') {
    return `<section class="page-head"><div><h1>${e(title)}</h1>${description ? `<p>${e(description)}</p>` : ''}</div><div class="head-actions">${actions}</div></section>`;
  }
  function empty(text, action = '') {
    return `<div class="empty"><p>${e(text)}</p>${action}</div>`;
  }
  function badge(text, warning = false) {
    return `<span class="badge ${warning ? 'amber' : ''}">${e(text)}</span>`;
  }
  function pagination(length, noun = '项') {
    const pages = Math.max(1, Math.ceil(length / 20)),
      current = Math.min(state.page, pages - 1);
    return `<div class="pagination"><span class="result-count">${length} ${e(noun)}</span><div class="pagination-controls">${b('上一页', 'page', 'data-step="-1" ' + (!current ? 'disabled' : ''))}<span>第 ${current + 1} / ${pages} 页</span>${b('下一页', 'page', 'data-step="1" ' + (current >= pages - 1 ? 'disabled' : ''))}</div></div>`;
  }
  function list(items, detail, subtitle, emptyMessage) {
    const page = Math.min(state.page, Math.max(0, Math.ceil(items.length / 20) - 1)),
      shown = items.slice(page * 20, page * 20 + 20),
      selected = items.find(item => item.id === state.id) || shown[0];
    return `<section class="split"><aside class="item-list"><div class="list-search">${searchInput({ id: 'list-filter', value: state.filter, placeholder: '筛选当前列表' })}</div><div data-filter-region="items"><div class="list-title"><span>匹配结果</span><span>${items.length}</span></div>${shown.map(item => b(`<span class="item-copy"><b>${e(item.name || item.title)}</b><small>${e(subtitle(item))}</small></span>`, 'select', attr(item.id) + ` aria-pressed="${item.id === selected?.id}"`, `item ${item.id === selected?.id ? 'active' : ''}`)).join('')}${!items.length ? empty(state.filter ? '没有匹配结果' : '还没有内容') : ''}${pagination(items.length)}</div></aside><article class="detail" data-filter-region="detail">${selected ? detail(selected) : empty(emptyMessage)}</article></section>`;
  }
  function searchable(item) {
    const related = ['person', 'role'].includes(item.kind)
      ? claims()
          .filter(claim => claim.usable && refs(claim).includes(item.id))
          .flatMap(claim => [claim.text, ...refs(claim).map(name)])
      : [];
    return [
      item.name,
      item.title,
      item.text,
      item.body,
      JSON.stringify(item.fields),
      JSON.stringify(item.scope),
      ...(item.aliases || []),
      ...related,
    ]
      .join(' ')
      .toLowerCase();
  }
  function match(item) {
    return !state.filter || searchable(item).includes(state.filter.toLowerCase());
  }
  function evidence(items = [], kind = 'claim', expanded = items.length <= 3) {
    const title = kind === 'object' ? '对象来源' : '原文依据';
    return `<details class="section" ${expanded ? 'open' : ''}><summary>${e(title)} · ${items.length} 处引用 ${referencePending()}</summary>${items.length ? items.map(item => `<div class="evidence-row"><div>${external(source(item.sourceId)?.url, source(item.sourceId)?.title || '原始资料')}<p>${item.dictionaryEntityId ? '飞书词典 · ' : ''}${e(item.quote || item.description || '资料中的人员出现记录')}</p></div>${b('查看依据', 'evidence', `data-source="${e(item.sourceId)}" data-snapshot="${e(item.snapshotId)}" data-block="${e(item.blockId || '')}" data-image="${e(item.imageId || '')}"`, 'inline-action')}</div>`).join('') : `<p class="muted">${kind === 'object' ? '这个对象' : '这条知识'}还没有关联原文依据。</p>`}</details>`;
  }
  function footer(item) {
    return `<footer class="footer-meta"><span>${item.provenance === 'human' ? '人工维护' : item.provenance === 'shared-directory' ? '共享人员管理' : item.provenance === 'system' ? '系统初始结构' : item.provenance === 'seed' ? '试验种子' : 'Agent 整理'} · 本体更新 ${date(item.updatedAt)}</span>${b('修改历史', 'history', attr(item.id), 'inline-action')}</footer>`;
  }
  function scope(claim) {
    return [
      claim.projectId
        ? `归属项目：${name(claim.projectId)}`
        : claim.scope?.label
          ? ''
          : '适用范围未注明',
      claim.orgUnitId
        ? name(claim.orgUnitId)
        : claim.scope?.orgUnitId
          ? name(claim.scope.orgUnitId)
          : '',
      claim.scope?.label || '',
      claim.applicability?.label || claim.timeText || '适用时间未注明',
    ]
      .filter(Boolean)
      .join(' · ');
  }
  function claimCard(claim) {
    return `<div class="claim-row"><div class="detail-meta">${badge(claim.organizationHistory ? '历史记录' : claim.usable ? '当前可用' : claim.pendingReview?.length ? '修订待确认' : '当前不可用', !claim.usable)}${badge(labels[claim.effectiveState || claim.state] || claim.state, (claim.effectiveState || claim.state) === 'contested')}<span>${e(scope(claim))}</span></div>${b(e(claim.name), 'open-record', attr(claim.id), 'text-title')}<p class="prose">${e(claim.text)}</p></div>`;
  }
  function summaryView(summary = state.data.summary) {
    if (summary.document) {
      const doc = summary.document;
      return `<section class="summary-section" id="overview-start" tabindex="-1"><div class="toolbar"><h2>综述</h2>${b('编辑综述', 'edit-overview', attr(state.ontology), 'inline-action')}</div><p class="small muted">第 ${doc.revision} 版 · 更新于 ${date(doc.updatedAt)} · 人和 Agent 共用正文</p>${doc.stale ? '<p class="scope" role="status">相关知识或依据已有变化。请查看引用的当前版本，涉及的综述段落需要重新核对。</p>' : ''}${doc.knowledgeSync && !['processed', 'no_change'].includes(doc.knowledgeSync.state) ? '<p class="scope" role="status">你编辑的综述已保存，相关知识仍待核对。事实与规则的修改将通过知识维护入口同步。</p>' : ''}<div class="reading-document">${renderGuideBody(doc.body, 'overview')}</div></section>`;
    }
    return `<section class="summary-section"><div class="toolbar"><h2>知识汇编</h2>${b('起草综述', 'edit-overview', attr(state.ontology), 'inline-action')}${b('重新汇编', 'rebuild-summary', '', 'inline-action')}</div><p class="small muted">按当前可用知识汇编 · ${date(summary.generatedAt)} · ${summary.count} 条知识</p>${summary.groups.length ? summary.groups.map(group => `<section class="section"><h3>${e(group.title)}</h3>${group.paragraphs.map(item => `<p class="summary-paragraph">${e(item.text)} ${b('依据与范围', 'open-record', attr(item.claimId), 'inline-action')}</p>`).join('')}</section>`).join('') : empty('尚无可用于当前综述的知识。')}${summary.pending.length ? `<section class="section"><h3>待确认的分歧</h3><p class="muted">以下内容未作为确定结论纳入综述。</p>${summary.pending.map(item => b(e(item.name), 'open-record', attr(item.id), 'inline-action')).join('')}</section>` : ''}${summary.future.length ? `<details class="section"><summary>尚未生效的规则 ${summary.future.length}</summary>${summary.future.map(item => `<p>${b(e(item.name), 'open-record', attr(item.id), 'inline-action')} ${e(item.validFrom)} 起适用</p>`).join('')}</details>` : ''}</section>`;
  }
  function renderGuideBody(body, prefix = 'guide') {
    const questionGroups =
      prefix === 'overview' ? record(state.ontology)?.overviewQuestions || [] : [];
    const resolveTopicSection = title => {
      const section =
        prefix === 'overview' && state.data?.topicSections?.find(s => s.section === title);
      if (section)
        return {
          count: section.claimCount,
          href:
            '#' +
            new URLSearchParams({
              module: 'ontology',
              ontology: state.ontology,
              view: 'library',
              subview: 'list',
              topicSection: title,
            }),
        };
    };
    return renderReadingMarkdown(body, {
      prefix,
      questionGroups,
      resolveTopicSection,
      resolvePerson: id => ({
        href: '#' + new URLSearchParams({ module: 'people', view: 'person', id }),
      }),
      resolveKnowledge: id => {
        const item = record(id);
        if (!item) return null;
        const route = new URLSearchParams({
          ontology: state.ontology,
          view: item.kind === 'project' ? 'projects' : 'library',
          kind: item.kind,
          id: item.id,
        });
        if (item.projectId) route.set('project', item.projectId);
        return { href: `#${route}`, name: item.name };
      },
    });
  }
  function claimDetail(claim) {
    return `<div class="detail-heading"><h2>${e(claim.name)}</h2>${claim.organizationHistory ? organizationLink : b('编辑', 'edit', attr(claim.id), 'inline-action')}</div><div class="detail-meta">${badge(claim.organizationHistory ? '历史记录' : claim.usable ? '当前可用' : claim.pendingReview?.length ? '修订待确认' : '当前不可用', !claim.usable)}${badge(labels[claim.effectiveState || claim.state] || claim.state, claim.state === 'contested')}${badge(knowledgeTypeName(claim, record(claim.objectId)))}</div><p class="scope">${e(scope(claim))}</p><div class="prose">${e(claim.text)}</div>${referenceSection(claim, state.data.teamScopes, state.data.organizationClaimIds?.includes(claim.id))}<div class="toolbar section">${refs(
      claim
    )
      .map(id => b(e(name(id)), 'open-record', attr(id), 'inline-action content-link'))
      .join(
        ''
      )}</div><dl class="time-facts"><dt>适用时间</dt><dd>${e(claim.applicability?.label || claim.timeText || '未注明')}${claim.timeZone ? ` · ${e(claim.timeZone)}` : ''}</dd><dt>本体更新</dt><dd>${date(claim.updatedAt)}</dd></dl>${claim.supersedes?.length ? `<p>替代：${claim.supersedes.map(id => b(e(name(id)), 'open-record', attr(id), 'inline-action content-link')).join('')}</p>` : ''}${claim.promotionOf ? `<p>沉淀自 ${b(e(name(claim.promotionOf)), 'open-record', attr(claim.promotionOf), 'inline-action')}</p>` : ''}${claim.organizationHistory ? '' : `<div class="toolbar section">${claim.state === 'adopted' ? b('报告分歧', 'report-conflict', attr(claim.id)) : ''}${claim.projectId && claim.state === 'adopted' ? b('另存为通用知识', 'promote', attr(claim.id)) : ''}${claim.state === 'contested' ? b('查看待确认', 'agent-review', '', 'primary') : b('撤回知识', 'withdraw', attr(claim.id), 'inline-action danger')}</div>`}${evidence(claim.evidence, 'claim', !claim.organizationRefs?.length && (claim.evidence?.length || 0) <= 3)}${b('查看引用核对记录', 'checks', attr(claim.id), 'inline-action')}${footer(claim)}`;
  }
  function entityDetail(item) {
    const type = types().find(type => type.typeKey === item.kind),
      related = claims().filter(claim => refs(claim).includes(item.id)),
      relations = related.filter(claim => claim.claimType === 'relation'),
      knowledge = related.filter(claim => claim.claimType !== 'relation');
    return `<div class="detail-meta">${badge(type?.name || item.kind)}${item.kind === 'person' ? badge(item.mergedInto ? '已合并' : item.identityStatus === 'confirmed' ? '身份已核实' : '身份未核实', item.identityStatus !== 'confirmed') : ''}</div><div class="detail-heading"><h2>${e(item.name)}</h2>${b('编辑', 'edit', attr(item.id), 'inline-action')}</div>${item.aliases?.length ? `<p class="scope">别名：${e(item.aliases.join('、'))}</p>` : ''}<div class="prose">${e(item.body)}</div><div class="toolbar section">${b('查看关系', 'object-graph', attr(item.id), 'inline-action')}</div><dl class="time-facts">${(type?.fields || []).map(def => `<dt>${e(def.label)}</dt><dd>${e(def.type === 'reference' ? name(item.fields?.[def.key]) : def.type === 'referenceList' ? (item.fields?.[def.key] || []).map(name).join('、') : (item.fields?.[def.key] ?? '未填写'))}</dd>`).join('')}</dl><section class="section"><div class="toolbar"><h3>相关知识 ${knowledge.length}</h3>${b('新增知识', 'new-claim', `data-object="${e(item.id)}"`, 'inline-action')}</div>${knowledge.map(claimCard).join('') || '<p class="muted">暂无相关知识。</p>'}</section>${relations.length ? `<details class="section" ${relations.length <= 6 ? 'open' : ''}><summary>相关对象与关系 ${relations.length}</summary>${relations.map(claimCard).join('')}</details>` : ''}${item.kind === 'person' && !item.mergedInto ? (item.identityStatus !== 'confirmed' ? b('核实人员身份', 'verify-identity', attr(item.id), 'inline-action') : '') + b('合并重复身份', 'merge-person', attr(item.id), 'inline-action') : ''}<p class="small muted section">${new Set((item.evidence || []).map(ref => ref.sourceId)).size} 份来源${item.kind === 'person' ? ' · 人员出现记录不代表任职已经成立' : ''}</p>${evidence(item.evidence, 'object')}${footer(item)}`;
  }
  function filterSelect(label, key, value, options, children = {}) {
    const option = (id, text) =>
      `<option value="${e(id)}" ${value === id ? 'selected' : ''}>${e(text)}</option>`;
    const choices = options.map(([id, text]) => {
      const group = Object.hasOwn(children, id) ? children[id] : null;
      if (!group) return option(id, text);
      return `<optgroup label="${e(text)}">${option(id, '全部' + text)}${group.map(([childId, name]) => option(childId, name)).join('')}</optgroup>`;
    });
    return `<label>${e(label)}<select id="filter-${key}" data-filter="${key}" aria-label="${e(label)}">${choices.join('')}</select></label>`;
  }
  function proposalChangeWarning(proposal) {
    if (!proposal.targetChanged) return '';
    const changed = proposal.changedReferences?.map(item => item.name).join('、');
    return `<p class="form-error">${changed ? `${e(changed)} 已修改，需要重新核对后再处理。` : '相关内容已修改，需要重新核对后再处理。'}</p>`;
  }
  function proposalDetail(proposal) {
    if (proposal.type === 'conflict')
      return `<h2>${e(proposal.title)}</h2><p class="scope">${e(proposal.reason)}</p>${proposalChangeWarning(proposal)}<div class="proposal-compare">${proposal.records.map(item => `<section class="section"><span class="small muted">${item.id === proposal.originalId ? '原知识' : '对照知识'}</span><h3>${e(item.name)}</h3><p class="prose">${e(item.text)}</p><p class="scope">${e(scope(item))}</p>${evidence(item.evidence)}</section>`).join('')}</div><div class="form-actions">${b('确认业务口径', 'resolve-conflict', attr(proposal.id) + (proposal.targetChanged ? ' disabled' : ''), 'primary')}</div>`;
    return `<h2>${e(proposal.title)}</h2><p class="scope">${e(proposal.reason)}</p>${proposalChangeWarning(proposal)}${proposal.runId ? b('查看任务与独立审查', 'agent-run', attr(proposal.runId), 'inline-action') : ''}${(
      proposal.records || []
    )
      .map(item => {
        const current = record(item.id);
        return `<section class="section"><h3>${e(item.name)}</h3>${proposal.runId && !state.data.reviewWork?.legacy ? `<p class="scope">${state.data.reviewWork?.readyRecords[proposal.id]?.includes(item.id) ? '已通过独立审查' : state.data.reviewWork?.incompatibleIds?.includes(item.id) ? '跨批版本待核对' : '尚未放行'}</p>` : ''}<div class="proposal-compare"><div><span class="small muted">当前版本</span><p class="prose">${e(current?.kind === 'ontology' ? current.overview || '尚无综述' : current?.text || current?.body || '尚未收录')}</p>${current?.scope ? `<p class="scope">${e(scope(current))}</p>` : ''}</div><div><span class="small muted">${proposal.type === 'conflict' ? '待确认知识' : '建议版本'}</span><p class="prose">${e(item.kind === 'ontology' ? item.overview || item.body : item.text || item.body || item.name)}</p>${item.scope ? `<p class="scope">${e(scope(item))}</p>` : ''}</div></div>${evidence(item.evidence)}</section>`;
      })
      .join(
        ''
      )}<div class="form-actions">${state.data.reviewWork?.legacy || !proposal.runId || state.data.reviewWork?.readyIds.includes(proposal.id) ? b('修订建议', 'amend-proposal', attr(proposal.id)) + b('不采纳', 'review', attr(proposal.id) + ' data-decision="dismissed"') + b('确认发布', 'review', attr(proposal.id) + ' data-decision="accepted"' + (proposal.targetChanged ? ' disabled' : ''), 'primary') : '<span class="muted">独立审查通过后可发布。</span>' + b('不采纳', 'review', attr(proposal.id) + ' data-decision="dismissed"')}</div>`;
  }
  function reviewView() {
    const work = state.data.reviewWork;
    if (!work || work.legacy) return allProposalView();
    const proposals = new Map(pending().map(p => [p.id, p])),
      candidate = proposals.get(state.id);
    const action = (title, id) => b(e(title), 'review-candidate', attr(id), 'inline-action');
    if (candidate)
      return (
        b('返回待确认', 'review-home') +
        proposalDetail(candidate) +
        (candidate.amendments?.length
          ? '<details><summary>修订记录</summary>' +
            candidate.amendments.map(a => '<p>' + e(a.reason) + '</p>').join('') +
            '</details>'
          : '')
      );
    if (state.ontology === 'ops') return questionsView(state, action);
    const questions = work.questions.map(q => {
      const linked = (q.proposalIds || []).flatMap(id =>
        proposals.has(id) ? [action(proposals.get(id).title, id)] : []
      );
      return `<article class="notice-row"><p class="prose">${e(q.description)}</p><div class="form-actions">${b('填写答复', 'answer-question', `data-id="${e(q.runId)}" data-key="${e(q.key)}"`)}${b('查看审查与资料', 'agent-run', attr(q.runId), 'inline-action')}</div>${linked.length ? `<details><summary>相关建议和原文</summary>${linked.join('')}</details>` : ''}</article>`;
    });
    for (const id of work.manualIds) {
      const p = proposals.get(id);
      if (p) questions.push(`<p>${action(p.title, id)}</p>`);
    }
    const automatic = !!work.automatic?.enabled,
      humanCount = (work.humanPublishIds || work.readyIds).length;
    const policy = `<div class="toolbar section"><span>${automatic ? '普通业务知识通过独立审查后自动发布。' : '独立审查通过后，由你确认发布。'}</span>${b(automatic ? '改为手动发布' : '启用审查后自动发布', 'publication-policy', '', 'inline-action')}${work.automatic?.overviewEnabled && work.automatic.overview_run ? b('查看综述任务', 'agent-run', attr(work.automatic.overview_run), 'inline-action') : ''}</div>${work.automatic?.error ? '<p class="scope">' + e(work.automatic.error) + '</p>' : ''}`;
    const topics = work.topics.map(
      group =>
        `<article class="notice-row"><h3>${e(group.title)}</h3><details><summary>查看 ${group.proposalIds.length} 组建议和依据</summary>${group.proposalIds.map(id => action(proposals.get(id)?.title || id, id)).join('')}</details>${b('选择并发布', 'publish-topic', `data-key="${e(group.key)}"`)}</article>`
    );
    const missing = evidenceRequestsView(work.evidenceRequests, state.data.sources);
    const attention = work.attention
      .map(
        item =>
          `<article class="notice-row"><p>${e(item.summary)}</p>${b('查看返工记录', 'agent-run', attr(item.runId), 'inline-action')}</article>`
      )
      .join('');
    return (
      policy +
      `<section class="section"><h2>待我确认 ${questions.length}</h2>${questions.join('') || '<p class="muted">当前没有需要你确认的问题。</p>'}</section><section class="section"><h2>${automatic ? '需确认发布' : '待我发布'} ${humanCount}</h2>${topics.join('') || '<p class="muted">当前没有需要你确认发布的建议。</p>'}</section>${work.incompatibleIds?.length ? `<p class="scope">${work.incompatibleIds.length} 个编号在不同批次存在内容差异。相关条目和依赖它们的知识正在等待核对。</p>` : ''}${attention ? `<section class="section"><h2>返工执行记录</h2>${attention}</section>` : ''}${missing ? `<details class="section"><summary>等待补充原始依据 ${work.evidenceRequests.length}</summary>${missing}</details>` : ''}<details class="section"><summary>查看全部候选和信息建议</summary>${allProposalView()}</details>`
    );
  }
  function allProposalView() {
    return `<div class="toolbar"><p class="muted">每项建议只影响所列对象；有争议的知识暂不用于确定结论。</p></div>${list(
      pending().filter(match),
      proposal =>
        proposalDetail(proposal) +
        (proposal.amendments?.length
          ? `<details class="section"><summary>修订记录 ${proposal.amendments.length}</summary>${proposal.amendments.map(amendment => `<div class="notice-row"><span>${date(amendment.at)}</span><p>${e(amendment.reason)}</p></div>`).join('')}</details>`
          : ''),
      item => (item.type === 'conflict' ? '分歧待确认' : item.reason),
      pending().length && state.filter
        ? '没有符合搜索条件的建议，试试其他关键词。'
        : '目前没有待确认的建议。'
    )}<details class="content-panel section"><summary>其他 Agent 的信息建议 ${state.data.contributions.length}</summary>${state.data.contributions.map(item => `<div class="notice-row"><p>${e(item.submitted.summary)}</p><span>${e({ pending: '管理 Agent 尚未核对', processed: '已处理', review: '待人工确认', explained: '已解释', resolved: '已确认', no_change: '无需修改', unverified: '尚无法核实' }[item.state] || item.state)}</span>${item.reason ? `<p class="small muted">${e(item.reason)}</p>` : ''}</div>`).join('') || '<p class="muted">暂无信息建议。</p>'}</details>`;
  }
  function projectDetail(project) {
    if (project.status === 'deleted')
      return `<h2>${e(project.name)}</h2><p class="scope">项目已删除。相关业务知识、适用范围、原文依据和修改历史均保留。</p>${b('恢复为归档项目', 'restore-project', attr(project.id))}${footer(project)}`;
    const relevant = claims().filter(claim => claim.projectId === project.id),
      current = relevant.filter(claim => claim.usable);
    return `<div class="detail-heading"><h2>${e(project.name)}</h2>${b('编辑项目', 'edit', attr(project.id), 'inline-action')}</div>${badge(project.status === 'archived' ? '已归档' : '进行中')}<p class="prose section">${e(project.body || '尚未填写目标与范围。')}</p><section class="section"><h3>关联业务知识</h3>${project.objectIds.map(id => b(e(name(id)), 'open-record', attr(id), 'inline-action content-link')).join('') || '<p class="muted">尚未关联业务对象。</p>'}</section><section class="section"><h3>项目资料 ${project.sourceIds.length}</h3>${project.sourceIds.map(id => b(e(source(id)?.title || '资料'), 'source', attr(id), 'inline-action content-link')).join('') || '<p class="muted">编辑项目可关联已接入的资料。</p>'}</section><section class="section"><div class="toolbar"><h3>当前项目知识 ${current.length}</h3>${b('新增项目知识', 'new-claim', `data-project="${e(project.id)}"`, 'inline-action')}</div>${current.map(claimCard).join('') || '<p class="muted">暂无当前可用的项目知识。</p>'}</section>${
      relevant.filter(claim => !claim.usable).length
        ? `<details class="section"><summary>待确认、未来及历史知识</summary>${relevant
            .filter(claim => !claim.usable)
            .map(claimCard)
            .join('')}</details>`
        : ''
    }<section class="section"><h3>复盘与可复用发现</h3><p class="prose">${e(project.retrospective || '尚未填写复盘。可将经过核验的项目知识另存为通用知识。')}</p></section><div class="toolbar section">${b('更新项目知识', 'agent-project', attr(project.id), 'primary')}${b(project.status === 'archived' ? '恢复项目' : '归档项目', 'archive-project', attr(project.id))}</div><details class="section"><summary>更多操作</summary>${b('删除项目', 'delete-project', attr(project.id), 'inline-action')}</details>${footer(project)}`;
  }
  function projectsView() {
    if (!ofKind('project').length)
      return pageTitle('历史项目', '') + empty('当前本体还没有历史项目。');
    return (
      pageTitle('项目', '历史项目') +
      list(
        ofKind('project')
          .filter(item => item.status !== 'deleted' || item.id === state.id)
          .filter(match),
        projectDetail,
        item =>
          item.status === 'deleted' ? '已删除' : item.status === 'archived' ? '已归档' : '进行中',
        state.filter ? '没有符合筛选条件的项目。' : '当前本体还没有历史项目。'
      )
    );
  }
  function readingView() {
    const data = state.reading;
    if (!data) return empty('正在读取原文…');
    const saved = data.source,
      mediaUrl = image =>
        `/api/media?source=${encodeURIComponent(saved.id)}&snapshot=${encodeURIComponent(image.snapshotId || saved.snapshotId)}&asset=${encodeURIComponent(image.asset)}`;
    return (
      pageTitle(
        saved.title,
        '保存的原始版本',
        b('返回原位置', 'return-source') + (saved.url ? external(saved.url, '打开原文') : '')
      ) +
      `<section class="source-reading"><p class="scope">${referencePending()} 当前沿用已保存的原文与定位入口。</p><div class="reading-meta"><span>资料发布：${date(saved.publishedAt)}</span><span>资料修订：${date(saved.revisedAt)}</span><span>保存：${date(saved.capturedAt)}</span></div><details class="section"><summary>覆盖范围与读取操作</summary><p>${data.total} 项当前内容。来源未注明的时间保持未知。</p><p>${e(saved.lastReadError || '')}</p>${b('重新读取', 'refresh-source', attr(saved.id))}${b('补读图片与评论', 'supplement-source', attr(saved.id))}<pre class="diagnostic">${e(JSON.stringify(saved.coverage || {}, null, 2))}</pre></details><div class="tabs" role="tablist" aria-label="资料内容">${[
        ['body', '正文与表格'],
        ['images', '图片'],
        ['comments', '评论'],
      ]
        .map(([id, label]) =>
          b(
            label,
            'source-section',
            `data-section="${id}" role="tab" aria-selected="${state.section === id}" tabindex="${state.section === id ? 0 : -1}"`,
            `tab ${state.section === id ? 'active' : ''}`
          )
        )
        .join(
          ''
        )}</div><div class="toolbar compact"><form id="source-search">${searchInput({ name: 'query', value: state.filter, placeholder: '搜索原文与上下文', label: '搜索原文', action: '<button type="submit">查找</button>' })}</form>${state.block ? b('阅读完整来源', 'source-full') : ''}</div>${state.section === 'body' ? data.blocks.map(block => `<section class="source-block" id="block-${e(block.id)}"><h3>${e(block.heading || '原文')}</h3>${block.type === 'image' && block.asset ? `<figure class="media-figure"><img src="${mediaUrl(block)}" alt="${e(block.heading || '来源原图')}" loading="lazy"></figure>` : block.cells ? `<dl class="cell-grid">${block.cells.map((value, index) => `<div><dt>${e(block.columnLabels?.[index] || `第 ${index + 1} 列`)}</dt><dd>${e(value)}</dd></div>`).join('')}</dl>` : `<p>${e(block.text)}</p>`}${block.url ? external(block.url, '定位外部原文') : ''}<details><summary>原始位置</summary><code>${e(block.id)}</code></details></section>`).join('') : state.section === 'images' ? data.media.map(image => `<figure class="media-figure"><figcaption>${e(image.heading || image.name || '来源原图')}</figcaption>${image.asset ? `<img src="${mediaUrl(image)}" alt="${e(image.heading || image.name || '来源原图')}" loading="lazy">` : `<p>${e(image.error || '原图尚未保存')}</p>`}${image.ocr ? `<details><summary>图片文字识别</summary><p class="prose">${e(typeof image.ocr === 'string' ? image.ocr : JSON.stringify(image.ocr))}</p></details>` : ''}</figure>`).join('') : data.comments.map(comment => `<section class="comment-thread"><p>${e(comment.quote || comment.quotedText || '')}</p>${(comment.reply_list?.replies || comment.replies || []).map(reply => `<div class="comment-reply"><time>${date(reply.create_time ? Number(reply.create_time) * 1000 : null)}</time><p>${e(reply.text || reply.content?.elements?.map(element => element.text_run?.text || '').join('') || JSON.stringify(reply.content || ''))}</p></div>`).join('')}<details><summary>完整评论记录</summary><pre class="diagnostic">${e(JSON.stringify(comment, null, 2))}</pre></details></section>`).join('')}${!data.total ? empty('这一版本没有已保存的该类内容。') : ''}<div class="pagination">${b('上一页', 'source-page', 'data-step="-1" ' + (!state.offset ? 'disabled' : ''))}<span>${data.total ? data.offset + 1 : 0}–${Math.min(data.offset + 100, data.total)} / ${data.total}</span>${b('下一页', 'source-page', 'data-step="1" ' + (!data.hasMore ? 'disabled' : ''))}</div></section>`
    );
  }
  function ontologyMenu() {
    const current = record(state.ontology);
    return `<div class="ontology-switcher"><button class="ontology-trigger" data-action="ontology-menu" aria-haspopup="menu" aria-expanded="${state.ontologyMenu}" aria-label="本体：${e(current?.name || '尚未创建')}" id="ontology-trigger"><span>${e(current?.name || '尚未创建')}</span>${icon('down')}</button><div class="ontology-menu" role="menu" ${state.ontologyMenu ? '' : 'hidden'}>${ofKind(
      'ontology'
    )
      .map(item =>
        b(
          e(item.name),
          'switch-ontology',
          attr(item.id) +
            ` role="menuitemradio" aria-checked="${item.id === state.ontology}" tabindex="-1"`,
          'ontology-menu-item'
        )
      )
      .join(
        ''
      )}<div class="ontology-menu-divider"></div>${b('新建本体', 'new-ontology', 'role="menuitem" tabindex="-1"', 'ontology-menu-item')}${current ? b('编辑本体名称', 'rename-ontology', 'role="menuitem" tabindex="-1"', 'ontology-menu-item') : ''}</div></div>`;
  }
  function render({ filterResultsOnly = false } = {}) {
    if (!state.data || !isActive() || dataKey !== pageKey() || missingViewModules()) return;
    const active = document.activeElement,
      focusId = active?.id,
      position = active?.selectionStart;
    // Background knowledge checks must not close a disclosure while someone is reading or acting on it.
    const disclosures =
      renderedRoute === location.hash
        ? [...app.querySelectorAll('details')].map((node, index) => ({
            index,
            title: node.querySelector('summary')?.textContent,
            open: node.open,
            focused: active === node.querySelector('summary'),
          }))
        : [];
    workspace.capture();
    const ontology = record(state.ontology),
      top = state.source
        ? 'sources'
        : ['projects', 'agents'].includes(state.view)
          ? state.view
          : 'ontology';
    const section = primaryView(state.view),
      title =
        { guide: '指南与综述', library: '业务知识', review: '待确认', structure: '知识结构' }[
          section
        ] || '本体';
    const business = top === 'ontology' && section === 'library',
      expanded = business && state.expanded === '1';
    const ontologyPage =
      top === 'ontology' && ontology
        ? `<header class="workspace-heading">${pageTitle(title, '', business ? workspace.actions() : '')}${workspace.viewbar()}</header><div class="workspace-body" id="workspace-panel" ${section !== 'review' ? `role="tabpanel" aria-labelledby="view-${state.view === 'graph' ? 'graph' : state.subview}"` : ''}>${business && expanded ? workspace.expandedBar() : ''}${workspace.content()}</div>`
        : '';
    app.className = `workspace ${top === 'ontology' && !state.source ? 'ontology-workspace' : top === 'agents' ? 'agent-workspace' : 'module-workspace'} ${business ? 'business-workspace' : ''}`;
    const markup = `<p id="page-error" class="form-error persistent-error" role="alert" hidden></p>${top === 'agents' ? agentView(state) : !ontology ? pageTitle('建立第一个本体', '用本体整理同一业务领域的知识。新建本体后，就可以选资料、提炼知识。', b('新建本体', 'new-ontology', '', 'primary')) : state.source ? readingView() : top === 'projects' ? projectsView() : ontologyPage}${workspace.overlay()}`;
    if (filterResultsOnly) {
      // Keep the search field, its selection/undo history and any open parent disclosure mounted.
      const next = document.createElement('template');
      next.innerHTML = markup;
      for (const region of next.content.querySelectorAll('[data-filter-region]')) {
        app
          .querySelector(`[data-filter-region="${region.dataset.filterRegion}"]`)
          .replaceWith(region);
      }
    } else {
      const openFilter = app.querySelector('[data-filter-menu][open]')?.id;
      app.innerHTML = markup;
      if (openFilter) {
        const menu = document.getElementById(openFilter);
        if (menu && app.contains(menu)) menu.open = true;
      }
    }
    mountListControls(app);
    shell.expandWorkspace(expanded);
    shell.update(
      {
        module: top === 'sources' ? 'ontology' : top,
        section: top === 'sources' ? 'library' : section,
        pending:
          state.data.pendingCount ??
          (state.ontology === 'ops' && state.data.reviewWork?.questionGroups
            ? state.data.reviewWork.pendingBusinessCount
            : state.data.reviewWork
              ? state.data.reviewWork.questions.length +
                state.data.reviewWork.manualIds.length +
                (state.data.reviewWork.humanPublishIds || state.data.reviewWork.readyIds).length
              : pending().length),
      },
      top === 'agents'
        ? `<span>Agent</span><span>/</span><strong>Agent 管理</strong>`
        : `<span>本体</span><span>/</span>${ontologyMenu()}`
    );
    document.title = `${state.source ? state.reading?.source?.title || '原始资料' : top === 'ontology' ? title : top === 'projects' ? '项目' : 'Agent 管理'} · 陆离工作台`;
    onRoute();
    const nextDisclosures = [...app.querySelectorAll('details')];
    for (const saved of disclosures) {
      const node = nextDisclosures[saved.index];
      if (node?.querySelector('summary')?.textContent === saved.title) {
        node.open = saved.open;
        if (saved.focused && !modal.open)
          node.querySelector('summary').focus({ preventScroll: true });
      }
    }
    renderedRoute = location.hash;
    if (focusId && !modal.open && !filterResultsOnly) {
      const target = document.getElementById(focusId);
      target?.focus({ preventScroll: true });
      if (target && typeof position === 'number' && target.setSelectionRange)
        target.setSelectionRange(position, position);
    }
    try {
      workspace.mount();
    } catch (err) {
      error('图形或阅读区域加载失败，已保留导航和内容。可切换视图后重试。');
    }
  }
  function openMaterials(params) {
    workspace.capture();
    remember();
    const returnKey = crypto.randomUUID();
    sessionStorage.setItem(
      'luli:catalog-return:' + returnKey,
      JSON.stringify({ hash: location.hash, scrollY: window.scrollY, historyState: history.state })
    );
    navigate(
      '#' +
        new URLSearchParams({
          ...params,
          module: ['people', 'person', 'voices', 'review'].includes(params.view)
            ? 'people'
            : 'materials',
          returnKey,
        })
    );
  }
  async function openSource(
    id,
    { snapshot = '', block = '', section = 'body', imageId = '' } = {}
  ) {
    openMaterials({
      view: 'material',
      id,
      snapshotId: snapshot,
      blockId: block,
      section,
      imageId,
      usage: 'all',
    });
  }
  function openRecord(id) {
    if (workspace.openRecord(id)) {
      if (state.data?.slim) {
        if (state.readingId === id || (state.view === 'library' && state.subview === 'list'))
          ensureFullRecord(id);
        else if (state.view === 'library' && state.subview === 'explore') ensureObjectClaims(id);
      }
      return;
    }
    const item = record(id);
    if (!item) {
      if (pageSection() === 'structure' || state.data?.slim || state.data?.graphSlim) {
        const from = { hash: location.hash, scrollY: window.scrollY, historyState: history.state };
        api('/api/record?id=' + encodeURIComponent(id))
          .then(detail => {
            const fetched = detail?.record;
            if (!fetched) {
              error('该对象或知识不存在，或不在当前本体');
              return;
            }
            const view =
              fetched.kind === 'ontology'
                ? 'guide'
                : fetched.kind === 'type'
                  ? 'structure'
                  : fetched.kind === 'project'
                    ? 'projects'
                    : 'library';
            go(view, id, {
              subview:
                fetched.kind === 'claim'
                  ? 'list'
                  : fetched.kind === 'type'
                    ? 'objects'
                    : fetched.kind === 'ontology'
                      ? 'guide'
                      : 'explore',
            });
            history.replaceState({ ...history.state, returnTo: from }, '', location.hash);
            window.scrollTo(0, 0);
          })
          .catch(() => error('该对象或知识不存在，或不在当前本体'));
        return;
      }
      error('该对象或知识不存在，或不在当前本体');
      return;
    }
    const from = { hash: location.hash, scrollY: window.scrollY, historyState: history.state };
    const view =
      item.kind === 'ontology'
        ? 'guide'
        : item.kind === 'type'
          ? 'structure'
          : item.kind === 'project'
            ? 'projects'
            : 'library';
    go(view, id, {
      subview:
        item.kind === 'claim'
          ? 'list'
          : item.kind === 'type'
            ? 'objects'
            : item.kind === 'ontology'
              ? 'guide'
              : 'explore',
    });
    history.replaceState({ ...history.state, returnTo: from }, '', location.hash);
    window.scrollTo(0, 0);
  }

  async function handle(action, node) {
    const data = node.dataset;
    if (
      (await runHistory.handle(action, node)) ||
      (await questionAction(action, node)) ||
      (await agentModels.handle(action, data))
    )
      return;
    if (action === 'agent-detail' || action === 'agent-settings') {
      await agentConfig.open(data.id || state.data.agent?.id);
      return;
    }
    if (action === 'agent-extract') {
      await editor.openExtraction({ agents: agentDirectory(state.data) });
      return;
    }
    if (action === 'agent-launch') {
      await agentTasks.open();
      return;
    }
    if (action === 'agent-start' && data.task === 'overview') {
      await agentTasks.open({ taskType: 'overview', direct: true });
      return;
    }
    if (action === 'agent-tab') {
      if (data.tab === state.agentTab) return;
      serial++;
      state.agentTab = data.tab;
      state.agentPage = '';
      state.batch = '';
      state.id = '';
      url();
      if (onRunHistory()) await openHistory();
      else render();
      document.querySelector('#agent-tab-' + state.agentTab)?.focus();
      return;
    }
    if (
      state.data?.sharedIdentities &&
      ['edit', 'verify-identity', 'merge-person'].includes(action) &&
      record(data.id)?.kind === 'person'
    ) {
      openMaterials(
        record(data.id).sharedPersonId
          ? { view: 'person', id: record(data.id).mergedInto || data.id }
          : { view: 'people' }
      );
      return;
    }
    if (action === 'document-section') {
      const target = document.getElementById(data.target);
      target?.scrollIntoView({ block: 'start' });
      target?.focus({ preventScroll: true });
      return;
    }
    if (action === 'edit' && state.data?.slim && data.id) {
      await ensureFullRecord(data.id);
    }
    if (await workspace.handle(action, data, node)) return;
    if (await editor.handle(action, data)) return;
    if (action === 'review-candidate' || action === 'review-home') {
      go('review', data.id || '');
      return;
    }
    if (action === 'view') {
      go(data.view);
      return;
    }
    if (action === 'select') {
      state.id = data.id;
      url();
      render();
      return;
    }
    if (action === 'open-record') {
      openRecord(data.id);
      return;
    }
    if (action === 'page') {
      if (state.view === 'library') state.id = '';
      state.page = Math.max(0, state.page + Number(data.step));
      url();
      if (state.data?.slim && state.view === 'library' && state.subview === 'list') {
        await load();
      } else {
        render();
      }
      return;
    }
    if (action === 'ontology-menu') {
      state.ontologyMenu = !state.ontologyMenu;
      render();
      if (state.ontologyMenu)
        document.querySelector('.ontology-menu [role="menuitemradio"]')?.focus();
      return;
    }
    if (action === 'switch-ontology') {
      workspace.capture();
      remember();
      const view = primaryView(state.view),
        subview = state.subview;
      state.ontology = data.id;
      Object.assign(state, viewMemory.restore(state.ontology, view, subview));
      state.source = '';
      state.project = '';
      state.org = '';
      state.ontologyMenu = false;
      url();
      await load();
      document.querySelector('#ontology-trigger')?.focus();
      return;
    }
    if (action === 'source' || action === 'agent-source') {
      await openSource(data.id, { snapshot: data.snapshot || '' });
      return;
    }
    if (action === 'evidence') {
      await openSource(data.source, {
        snapshot: data.snapshot,
        block: data.block,
        imageId: data.image || '',
        section: data.image ? 'images' : 'body',
      });
      return;
    }
    if (action === 'return-source') {
      await returnContext();
      return;
    }
    if (['source-section', 'source-page', 'source-full'].includes(action)) {
      if (action === 'source-section') {
        state.section = data.section;
        state.offset = 0;
        state.block = '';
      }
      if (action === 'source-page')
        state.offset = Math.max(0, state.offset + Number(data.step) * 100);
      if (action === 'source-full') {
        state.block = '';
        state.filter = '';
        state.offset = 0;
      }
      url();
      await loadReading();
      render();
      return;
    }
    if (action === 'refresh-source' || action === 'supplement-source') {
      await api(`/api/sources/${action === 'refresh-source' ? 'refresh' : 'supplement'}`, {
        id: data.id,
        ontologyId: state.ontology,
      });
      toast('已开始读取，原有版本继续可用');
      await load();
      return;
    }
    if (action === 'review') {
      const proposal = state.data.proposals.find(p => p.id === data.id),
        reason = document.getElementById('review-reason')?.value || '';
      await command({
        action: 'review',
        proposalId: data.id,
        expectedHash: proposal?.expectedHash,
        decision: data.decision,
        reason,
      });
      toast(data.decision === 'accepted' ? '已采纳，当前本体已更新' : '已保存不采纳的决定');
      await load();
      return;
    }
    if (action === 'rebuild-summary') {
      state.data.summary = await api(`/api/summary?ontology=${encodeURIComponent(state.ontology)}`);
      render();
      toast('已按当前可用知识重新汇编');
      return;
    }
    if (action === 'archive-project') {
      const project = record(data.id);
      await command({
        action: 'upsert',
        record: { id: project.id, status: project.status === 'archived' ? 'active' : 'archived' },
      });
      await load();
      toast('项目状态已更新，资料和历史保留');
      return;
    }
    if (action === 'agent-refresh') {
      await load();
      return;
    }
    if (action === 'agent-refresh-progress') {
      const route = location.hash;
      if (progressRefresh === route) return;
      progressRefresh = route;
      const label = node.querySelector('span');
      label.textContent = '刷新中…';
      node.setAttribute('aria-busy', 'true');
      node.setAttribute('aria-disabled', 'true');
      try {
        const request = load();
        const version = serial;
        await request;
        const feedback = app.querySelector('#history-refresh-status');
        if (active && version === serial && location.hash === route && feedback)
          feedback.textContent = '进度已刷新';
      } finally {
        if (progressRefresh === route) progressRefresh = null;
        label.textContent = '刷新进度';
        node.removeAttribute('aria-busy');
        node.removeAttribute('aria-disabled');
      }
      return;
    }
    if (action === 'agent-run' || action === 'agent-batch') {
      go('agents', data.id, { batch: action === 'agent-batch' ? '1' : '' });
      return;
    }
    if (action === 'agent-review' || action === 'agent-proposal') {
      historyFilter(state.ontology).status = 'decision';
      pendingAutoOpenDecision = true;
      go('agents', '', { agentTab: 'runs' });
      return;
    }
    if (action === 'agent-stop' || action === 'agent-continue') {
      await api('/api/agent/control', {
        id: data.id,
        action: action === 'agent-stop' ? 'stop' : 'continue',
      });
      await load();
      return;
    }
    if (action === 'agent-copy-session') {
      await navigator.clipboard.writeText(data.id);
      toast('会话编号已复制');
      return;
    }
    if (action === 'agent-toggle-autopublish' || action === 'agent-toggle-overview') {
      const currentPolicy =
        state.publicationPolicy ||
        state.data?.publicationPolicy ||
        (state.data?.publicationPolicies || []).find(p => p.ontologyId === state.ontology) ||
        {};
      const currentEnabled = Boolean(
        currentPolicy.enabled ?? state.data?.reviewWork?.automatic?.enabled
      );
      const currentOverview = Boolean(
        currentPolicy.overviewEnabled ??
        state.data?.overviewEnabled ??
        state.data?.reviewWork?.automatic?.overviewEnabled
      );
      const nextEnabled = action === 'agent-toggle-autopublish' ? !currentEnabled : currentEnabled;
      const nextOverview = action === 'agent-toggle-overview' ? !currentOverview : currentOverview;
      await api('/api/ontology/publication-policy', {
        ontologyId: state.ontology,
        expectedGeneration: state.data?.publication?.generation,
        enabled: nextEnabled,
        overviewEnabled: nextOverview,
      });
      toast(
        action === 'agent-toggle-autopublish'
          ? nextEnabled
            ? '已开启审查通过后自动发布'
            : '已关闭审查通过后自动发布'
          : nextOverview
            ? '已开启自动更新业务综述'
            : '已关闭自动更新业务综述'
      );
      await load();
      return;
    }
    if (action === 'overview-policy') {
      await api('/api/ontology/publication-policy', {
        ontologyId: state.ontology,
        expectedGeneration: state.data.publication.generation,
        overviewEnabled: !state.data.overviewEnabled,
      });
      await load();
      return;
    }
    if (action === 'publication-policy') {
      await api('/api/ontology/publication-policy', {
        ontologyId: state.ontology,
        expectedGeneration: state.data.publication.generation,
        enabled: !state.data.reviewWork.automatic?.enabled,
        overviewEnabled: !!state.data.reviewWork.automatic?.overviewEnabled,
      });
      await load();
      return;
    }
    if (action === 'create-backup') {
      await api('/api/backups', {});
      toast('本机备份已保存');
      return;
    }
  }
  document.addEventListener('click', event => {
    if (!isActive()) return;
    const target = event.target.closest('[data-action]');
    if (target && !target.disabled) {
      if (target.dataset.action === 'document-section') event.preventDefault();
      handle(target.dataset.action, target).catch(err => error(err.message));
    } else if (state.ontologyMenu && !event.target.closest('.ontology-switcher')) {
      state.ontologyMenu = false;
      render();
    } else if (state.searchOpen && !event.target.closest('.ontology-search')) {
      state.searchOpen = false;
      document.querySelector('#search-results')?.setAttribute('hidden', '');
    }
  });
  let slimSearchTimer;
  onSearchInput(app, '#list-filter', input => {
    if (!isActive() || state.filter === input.value) return;
    state.filter = input.value;
    state.page = 0;
    if (state.view === 'library') state.id = '';
    url(true);
    if (state.data?.slim && state.view === 'library' && state.subview === 'list') {
      clearTimeout(slimSearchTimer);
      slimSearchTimer = setTimeout(() => {
        if (isActive() && state.view === 'library' && state.subview === 'list')
          load().catch(err => error(err.message));
      }, 220);
      return;
    }
    render({ filterResultsOnly: true });
  });
  document.addEventListener('change', event => {
    if (!isActive()) return;
    const target = event.target;
    if (workspace.change(target) || !target.dataset.filter) return;
    const menuId = target.closest('[data-filter-menu][open]')?.id;
    if (target.dataset.filter === 'topicSection') state.topic = '';
    state[target.dataset.filter] = target.type === 'checkbox' ? target.checked : target.value;
    state.page = 0;
    state.id = '';
    url();
    if (state.data?.slim && state.view === 'library' && state.subview === 'list') {
      load().catch(err => error(err.message));
      return;
    }
    render();
    if (menuId) {
      const menu = document.getElementById(menuId);
      if (menu) {
        menu.open = true;
        document.getElementById(target.id)?.focus({ preventScroll: true });
      }
    }
  });
  document.addEventListener('submit', event => {
    if (!isActive()) return;
    if (event.target.id === 'source-search') {
      event.preventDefault();
      state.filter = new FormData(event.target).get('query');
      state.offset = 0;
      state.block = '';
      url();
      loadReading()
        .then(render)
        .catch(err => error(err.message));
    }
  });
  document.addEventListener('change', event => {
    if (!isActive() || !['agent-run-ontology', 'agent-policy-ontology'].includes(event.target.id))
      return;
    state.ontology = event.target.value;
    state.id = '';
    state.agentDetail = null;
    state.batchDetail = null;
    state.batch = '';
    url();
    load().catch(err => error(err.message));
  });
  shell.pushEscapeHandler?.(event => {
    if (!isActive() || modal.open) return false;
    if (workspace.escape()) {
      event.preventDefault();
      return true;
    }
    if (state.searchOpen) {
      state.searchOpen = false;
      document.querySelector('#search-results')?.setAttribute('hidden', '');
      return true;
    }
    if (state.ontologyMenu) {
      state.ontologyMenu = false;
      render();
      document.querySelector('#ontology-trigger')?.focus();
      return true;
    }
    if (state.view === 'graph' && state.graphSelected) {
      state.graphSelected = '';
      url();
      render();
      return true;
    }
    return false;
  });
  document.addEventListener('keydown', event => {
    if (!isActive() || modal.open || isComposingKey(event)) return;
    if (event.key === 'Escape') return;
    const tab = event.target.closest('[role="tab"]'),
      menu = event.target.closest('.ontology-menu');
    if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key) && tab) {
      event.preventDefault();
      const tabs = [...tab.parentElement.querySelectorAll('[role="tab"]')],
        index = tabs.indexOf(tab),
        next =
          event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? tabs.length - 1
              : (index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
      tabs[next].focus();
      tabs[next].click();
    }
    if (menu && ['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault();
      const items = [...menu.querySelectorAll('[role^="menuitem"]')],
        index = items.indexOf(event.target),
        next =
          event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? items.length - 1
              : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      items[next].focus();
    }
  });
  let scrollMemoryTimer;
  window.addEventListener(
    'scroll',
    () => {
      clearTimeout(scrollMemoryTimer);
      scrollMemoryTimer = setTimeout(() => {
        if (active) remember();
      }, 120);
    },
    { passive: true }
  );
  window.addEventListener('beforeunload', () => {
    if (active) {
      workspace.capture();
      remember();
    }
  });
  document.addEventListener('click', event => {
    if (!isActive()) return;
    const link = event.target.closest('a[href^="#ontology="]');
    if (!link) return;
    event.preventDefault();
    const params = new URLSearchParams(link.hash.slice(1)),
      id = params.get('id');
    if (id) openRecord(id);
  });
  return {
    async openExtraction(options) {
      await load({ fullWorkspace: true });
      return editor.openExtraction({ ...options, agents: agentDirectory(state.data) });
    },
    async activate() {
      active = true;
      document.addEventListener('visibilitychange', onVisibilityChange);
      runHistory.close();
      agentConfig.close({ returnBack: false });
      agentTasks.close();
      agentModels.close({ restore: false });
      if (modal.open) editor.close();
      workspace.graph?.suspend();
      const rawHashView = new URLSearchParams(location.hash.slice(1)).get('view');
      readUrl();
      if (rawHashView === 'review') url(true);
      if (
        onRunHistory() &&
        state.id &&
        dataOntology === state.ontology &&
        (state.batch === '1' ? state.batchDetail?.id : state.agentDetail?.id) !== state.id
      )
        render();
      await load({
        fullWorkspace: new URLSearchParams(location.hash.slice(1)).get('extract') === '1',
      });
      if (state.view === 'agents' && state.agentPage === 'models') {
        state.agentPage = '';
        state.agentTab = 'list';
        url(true);
        render();
        await agentModels.open();
      }
      const params = new URLSearchParams(location.hash.slice(1));
      if (params.get('extract') === '1') {
        const kind = params.get('materialKind') || 'all';
        const selected = params.get('materialIds');
        params.delete('extract');
        params.delete('materialKind');
        params.delete('materialIds');
        history.replaceState(history.state, '', '#' + params);
        await editor.openExtraction({
          kind,
          agents: agentDirectory(state.data),
          ...(selected !== null ? { sourceIds: selected.split(',').filter(Boolean) } : {}),
        });
      }
    },
    deactivate() {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      runHistory.close();
      agentConfig.close({ returnBack: false });
      agentTasks.close();
      agentModels.close();
      workspace.capture();
      remember();
      workspace.graph?.suspend();
      document.getElementById('knowledge-drawer')?.close();
      document.body.classList.remove('knowledge-reading');
      active = false;
      serial++;
      clearTimeout(poll);
      clearTimeout(scrollMemoryTimer);
      if (modal.open) editor.close();
      state.ontologyMenu = false;
    },
    capture() {
      if (active) {
        workspace.capture();
        remember();
      }
    },
    href(view) {
      if (view === 'review') {
        return (
          '#' +
          new URLSearchParams({
            module: 'agents',
            ontology: state.ontology,
            view: 'agents',
            agentTab: 'runs',
            status: 'decision',
          })
        );
      }
      const saved = viewMemory.restore(state.ontology, view);
      if (view === 'agents') saved.agentPage = '';
      const targetView = saved.view || view;
      const params = new URLSearchParams({
        module: ['projects', 'agents'].includes(targetView) ? targetView : 'ontology',
        ontology: state.ontology,
        view: targetView,
      });
      for (const key of activeUrlFieldsForView(targetView, saved.subview)) {
        const val = saved[key];
        if (isDefaultFieldValue(key, val)) continue;
        params.set(key, Array.isArray(val) ? val.join(',') : val);
      }
      return '#' + params;
    },
    hasWarmCache() {
      const section = pageSection();
      if (dataKey === pageKey(section) && state.data) return true;
      const cacheKey =
        section === 'agents' ? `agents:${state.ontology}:workspace` : pageKey(section);
      return Boolean(workspaceCache.hasWarmCache?.(cacheKey));
    },
    scroll() {
      return viewMemory.restore(state.ontology, state.view, state.subview).scroll || 0;
    },
  };
}
