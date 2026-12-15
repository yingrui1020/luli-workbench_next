import {
  activityObject,
  businessTeam,
  organizationGraphInput,
} from './src/people/organization-graph.mjs';
import { organizationHistoryFor, claimDirectoryScope } from './src/people/organization-scope.mjs';
import {
  historyIndex,
  detailHistory,
  replayHistory,
  buildBatchHistoryView,
} from './src/workbench/agents/agent-run-history.mjs';
import { answerGroup } from './src/workbench/knowledge/review-questions.mjs';
import { ProjectStore } from './src/workbench/projects/project-store.mjs';
import { ProjectAgent } from './src/workbench/projects/project-agent.mjs';
import { OrganizationRosterAgent } from './src/people/organization-roster-agent.mjs';
import { MaterialOrganizerAgent } from './src/materials/organization/material-organizer-agent.mjs';
import { AgentModelService } from './src/workbench/agents/agent-model-service.mjs';
import { configureCodexProviders } from './src/clients/codex-client.mjs';
import http from 'node:http';
import { readFileSync, existsSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { AppError, canonical, sha } from './src/workbench/knowledge/store.mjs';
import { applyLarkConfig } from './src/shared/storage-utils.mjs';
import { KnowledgeStore as Store } from './src/workbench/knowledge/knowledge-store.mjs';
import {
  boundedPage,
  classifyPublishableRecords,
  inOntology,
} from './src/workbench/knowledge/knowledge-model.mjs';
import { SourceService, safeSourceUrl } from './src/materials/store/source-service.mjs';
import {
  KnowledgeAgent as AgentRuntime,
  blockFragments,
} from './src/workbench/agents/knowledge-agent.mjs';
import {
  reviewProgress,
  displayRunPhase,
  humanQuestions,
  publishedRunChanges,
} from './src/workbench/agents/agent-review-flow.mjs';
import { ReviewedPublication } from './src/workbench/knowledge/reviewed-publication.mjs';
import { createBackup, listBackups } from './src/runtime/backup.mjs';
import { ExplorationStore } from './src/workbench/exploration/exploration-store.mjs';
import { startDataService } from './src/materials/store/data-service.mjs';
import { DataClient } from './src/clients/data-client.mjs';
import { dataDirectory } from './src/runtime/data-directory.mjs';
import { workbenchAccess } from './src/runtime/workbench-access.mjs';
import { teamSettings } from './src/materials/sharing/feishu.mjs';
import { computeBootAssetHash } from './src/runtime/http-cache.mjs';
import { browserModuleFile } from './src/runtime/browser-modules.mjs';
import { WORKBENCH_STATIC_ASSETS } from './src/runtime/static-assets.mjs';
import { readJsonBody as body, sendJson as json } from './src/runtime/http-router.mjs';
import {
  checkNotModified,
  createResponseMemo,
  createStaticAssetResponder,
} from './src/runtime/http-cache.mjs';
import { workspaceLibrary } from './src/workbench/queries/workspace-library.mjs';
import {
  homeOverview,
  readHomeReport,
  saveHomeReport,
} from './src/workbench/queries/home-overview.mjs';
import { SourceRemovalService } from './src/workbench/knowledge/source-removal-service.mjs';
import { materialRelationRecords } from './src/workbench/queries/record-relations.mjs';
import { OntologySources } from './src/workbench/knowledge/ontology-sources.mjs';
import { MaterialMirror } from './src/workbench/knowledge/material-mirror.mjs';
import { BatchOrchestrator } from './src/workbench/agents/batch-orchestrator.mjs';
import { OntologyExtraction } from './src/workbench/knowledge/ontology-extraction.mjs';
import { ontologySourceContent } from './src/workbench/knowledge/ontology-source-reader.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const configFile = resolve(process.env.LULI_CONFIG_FILE || join(here, 'local.config.json'));
const configRoot = dirname(configFile);
const local = existsSync(configFile) ? JSON.parse(readFileSync(configFile, 'utf8')) : {};
applyLarkConfig(local);
const isolatedDataRoot = Boolean(process.env.LULI_DATA_ROOT && !process.env.LULI_CONFIG_FILE);
if (!isolatedDataRoot) {
  configureCodexProviders(local.modelProviders, {
    baseDir: configRoot,
    only: local.exclusiveModelProvider,
  });
}
const root = dataDirectory(process.env.LULI_DATA_ROOT || local.dataRoot, here);
const materialConsumption =
  process.env.LULI_MATERIAL_CONSUMPTION_DISABLED !== undefined
    ? process.env.LULI_MATERIAL_CONSUMPTION_DISABLED !== '1'
    : !local.materialConsumptionDisabled;
const port = Number(process.env.PORT || local.port || 55815),
  automatic =
    process.env.LULI_AUTOMATION_DISABLED !== '1' &&
    materialConsumption &&
    !existsSync(join(root, 'runtime', 'restore-review.json'));
const external = process.env.LULI_DATA_SERVICE_URL
  ? { root: process.env.LULI_MATERIAL_ROOT, url: process.env.LULI_DATA_SERVICE_URL }
  : !process.env.LULI_DATA_ROOT && local.dataService;
const teamConfig = isolatedDataRoot ? null : teamSettings(local);
// Do not pass application secrets to agents, collectors or Git subprocesses.
delete process.env.LULI_FEISHU_APP_SECRET;
delete process.env.LULI_TEAM_KEY;
const materialRoot = dataDirectory(external?.root || join(root, 'materials'), here);
const teamMarker = join(root, 'runtime', 'team-enabled');
if (!teamConfig && existsSync(teamMarker))
  throw Error('此工作台已启用团队模式，请恢复原有团队配置');
const ownedData = external
  ? null
  : await startDataService({
      root: materialRoot,
      teamConfig,
      codeRoot: here,
      workbenchUrl: 'http://127.0.0.1:' + port,
      legacyRoot: root,
      automatic,
    });
const dataClient = new DataClient({
  root: materialRoot,
  url: external?.url || `http://127.0.0.1:${ownedData.port}`,
});
let dataBusyAtStartup = false;
if (external) {
  const health = await dataClient.request('/health').catch(() => null);
  dataBusyAtStartup = Boolean(health?.busy);
  if (
    Boolean(teamConfig) !== Boolean(health?.teamEnabled) ||
    (teamConfig?.guestAccess === true) !== (health?.guestAccess === true)
  )
    throw Error('工作台与资料服务的团队设置不一致');
}
if (teamConfig && !existsSync(teamMarker)) {
  mkdirSync(join(root, 'runtime'), { recursive: true });
  writeFileSync(teamMarker, 'enabled', { mode: 0o600, flag: 'wx' });
}
const materialMirror = new MaterialMirror(root, dataClient);
let connectionError = null;
try {
  await materialMirror.refresh();
} catch (error) {
  if (!materialMirror.state.manifest) throw error;
  connectionError = error.message;
}
const store = new Store(root, {
  resetLegacy: process.env.LULI_RESET_EXPERIMENT === '1',
  dataAccessor: materialMirror,
  sharedIdentities: true,
});
const projects = new ProjectStore(store, materialMirror);
let removalAgent;
const removals = new SourceRemovalService(store, dataClient, {
  projects,
  interrupt: ids => removalAgent?.interruptRuns(ids),
});
await removals.run(() => removals.resumePending());
for (const evidence of new Map(
  store.snapshot.records
    .flatMap(record => record.evidence || [])
    .map(value => [value.sourceId + ':' + value.snapshotId, value])
).values()) {
  try {
    await materialMirror.prefetchCitation(evidence.sourceId, evidence.snapshotId);
  } catch (error) {
    // An unavailable historical citation does not prevent opening other records.
    // Keep integrity or provenance errors visible instead of admitting a bad cache.
    if (error.status === 503) {
      connectionError ||= error.message;
      break;
    }
    if (![403, 404, 410].includes(error.status)) throw error;
  }
}
const nonce = randomBytes(32).toString('hex'),
  sources = new OntologySources(store, dataClient);
sources.lastError = connectionError;
store.projectDirectoryLinks = () => projects.directoryLinks();
let projectWorker,
  projectCursor = null;
async function followProjects() {
  const cursor = materialMirror.state.manifest?.cursor;
  if (!projects.list().some(project => project.status === '进行中' && project.sources?.length)) {
    projectCursor = cursor;
    return;
  }
  if (cursor !== projectCursor) {
    await projects.catchUp();
    projects.reconcile();
    projectCursor = cursor;
  }
  projectWorker?.tick();
}
async function reconcileMaterials() {
  if (sources.syncing || store.sourceRemovalBusy) return;
  sources.syncing = true;
  try {
    await sources.synchronize();
    await followProjects();
  } catch (error) {
    sources.lastError = error.message;
  } finally {
    sources.syncing = false;
  }
}
let stopping = false;
await reconcileMaterials();
let materialTimer = null;
const scheduleReconcileMaterials = (delay = 15000) => {
  if (stopping) return;
  materialTimer = setTimeout(async () => {
    materialTimer = null;
    if (stopping) return;
    const started = performance.now();
    await reconcileMaterials();
    const elapsed = performance.now() - started;
    scheduleReconcileMaterials(Math.min(60000, Math.max(15000, Math.round(elapsed * 3))));
  }, delay);
  materialTimer.unref();
};
scheduleReconcileMaterials(15000);
const configuredConcurrency = Number(
  process.env.LULI_ONTOLOGY_CONCURRENCY ?? local.ontologyConcurrency
);
const agent = new AgentRuntime(store, sources, {
    codeRoot: here,
    automatic,
    ...(Number.isInteger(configuredConcurrency) && configuredConcurrency >= 1
      ? { concurrency: configuredConcurrency }
      : {}),
  }),
  explorations = new ExplorationStore(store),
  extraction = new OntologyExtraction(store, sources, agent);
// Respect the collection limit before recovery starts the first wave of jobs.
agent.adaptive.setCollectionBusy(dataBusyAtStartup);
const publisher = new ReviewedPublication(store, agent, {
  overviewCooldownMs: automatic ? 180_000 : 0,
});
const orchestrator = new BatchOrchestrator(agent, {
  extraction,
  publish: ontologyId => publisher.sync(ontologyId),
  triggerOverview: (ontologyId, batchId) => publisher.triggerOverview(ontologyId, { batchId }),
  recover: materialConsumption,
});
let publicationTimer = null;
const schedulePublicationSync = (delay = 10000) => {
  if (!automatic || stopping) return;
  publicationTimer = setTimeout(() => {
    publicationTimer = null;
    if (stopping) return;
    const started = performance.now();
    for (const { ontology } of store.db
      .prepare('SELECT ontology FROM reviewed_publication WHERE enabled=1 OR overview_enabled=1')
      .all()) {
      try {
        publisher.sync(ontology);
      } catch (error) {
        store.db
          .prepare('UPDATE reviewed_publication SET error=? WHERE ontology=?')
          .run(error.message, ontology);
      }
    }
    const elapsed = performance.now() - started;
    schedulePublicationSync(Math.min(60000, Math.max(10000, Math.round(elapsed * 4))));
  }, delay);
  publicationTimer.unref();
};
schedulePublicationSync(10000);
removalAgent = agent;
const removalTimer = setInterval(
  () =>
    removals
      .run(() => removals.resumePending())
      .catch(error => console.error('删除同步待重试', error.name)),
  5000
);
removalTimer.unref();
projectWorker = new ProjectAgent(projects, () => agent.repo.modelDefaults(), { automatic });
await followProjects();
const agentModels = new AgentModelService(agent.repo, { cwd: here });

// Only changes that can alter a workspace page invalidate its read model.
// TEMP triggers are scoped to this connection. data_version also covers external commits.
store.db.exec(`
  CREATE TEMP TABLE workspace_revision(scope TEXT PRIMARY KEY, value INTEGER NOT NULL);
  INSERT INTO workspace_revision VALUES('knowledge', 0), ('proposals', 0), ('review', 0), ('agents', 0);
`);
const revisionTableScopes = {
  publication: ['knowledge', 'proposals', 'review'],
  source_links: ['knowledge', 'proposals', 'review'],
  material_record_links: ['knowledge', 'proposals', 'review'],
  agent_versions: ['knowledge', 'review', 'agents'],
  proposals: ['proposals', 'review'],
  contributions: ['proposals', 'review'],
  reviewed_publication: ['proposals', 'review'],
  agent_runs: ['review', 'agents'],
  goal_runs: ['agents'],
  goal_projects: ['agents'],
  goal_project_order: ['agents'],
};
for (const [table, scopes] of Object.entries(revisionTableScopes)) {
  if (!store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table))
    continue;
  const scopeList = scopes.map(s => `'${s}'`).join(',');
  for (const op of ['INSERT', 'UPDATE', 'DELETE']) {
    store.db.exec(
      `CREATE TEMP TRIGGER workspace_${table}_${op} AFTER ${op} ON main.${table} BEGIN UPDATE workspace_revision SET value=value+1 WHERE scope IN (${scopeList}); END`
    );
  }
}
const readRevisionScopes = store.db.prepare('SELECT scope, value FROM workspace_revision');
function workspaceRevision(section = null) {
  const counts = Object.fromEntries(readRevisionScopes.all().map(row => [row.scope, row.value]));
  const external = store.db.prepare('PRAGMA data_version').get().data_version;
  const local = ['guide', 'knowledge', 'graph', 'structure'].includes(section)
    ? `k${counts.knowledge}`
    : section === 'proposals'
      ? `k${counts.knowledge}-p${counts.proposals}`
      : section === 'review'
        ? `k${counts.knowledge}-r${counts.review}`
        : `k${counts.knowledge}-r${counts.review}-a${counts.agents}`;
  return [
    local,
    external,
    materialMirror.state.manifest?.id,
    materialMirror.state.manifest?.cursor,
    new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' }),
  ].join('/');
}
const bootVersion = computeBootAssetHash(here);
const sendStaticAsset = createStaticAssetResponder(here, { assetVersion: bootVersion });
const sendWorkspaceMemo = createResponseMemo(16);
const reviewPages = new Map();
function currentReview(ontology) {
  const revision = workspaceRevision('review'),
    previous = reviewPages.get(ontology);
  if (previous?.revision === revision && previous.materials === materialMirror.state)
    return previous;
  const value = store.reviewWorkspace(ontology),
    { work } = value;
  const count =
    ontology === 'ops'
      ? work.pendingBusinessCount
      : work.questions.length +
        work.manualIds.length +
        (work.humanPublishIds || work.readyIds).length;
  const next = { revision, materials: materialMirror.state, value, count };
  if (reviewPages.size >= 8 && !reviewPages.has(ontology))
    reviewPages.delete(reviewPages.keys().next().value);
  reviewPages.set(ontology, next);
  return next;
}
function activeWorkspaceRuns(ontology) {
  return !!store.db
    .prepare(
      "SELECT 1 FROM agent_runs WHERE ontology=? AND status IN ('queued','reading','running') AND archived_at='' LIMIT 1"
    )
    .get(ontology);
}
const rosterAgent = new OrganizationRosterAgent(dataClient, {
  defaults: () => agent.repo.modelDefaults(),
  workspace: here,
});
sources.prepareOrganization = input => rosterAgent.beforeKnowledge(input);
let followingRoster = false;
const rosterTimer = automatic
  ? setInterval(async () => {
      if (followingRoster) return;
      followingRoster = true;
      try {
        await rosterAgent.follow();
      } catch (error) {
        console.error('名册更新待重试', error.message || error.name);
      } finally {
        followingRoster = false;
      }
    }, 30000)
  : null;
rosterTimer?.unref();
const materialOrganizer = new MaterialOrganizerAgent(dataClient, {
  defaults: () => agent.repo.modelDefaults(),
  projects: sourceId => projects.references('source', sourceId).map(project => project.name),
});

function runSummary(run, includeReports = false) {
  const {
    baseRecords,
    method,
    methodHistory,
    definition,
    materialManifest,
    overviewQuestionWork,
    overviewTopicWork,
    ...rest
  } = run;
  const changes = publishedRunChanges(store.db, run);
  const qualityReview = rest.qualityReview && {
    ...rest.qualityReview,
    stale:
      !!rest.qualityReview.proposalHashes &&
      store.db
        .prepare("SELECT payload FROM proposals WHERE ontology=? AND state='pending'")
        .all(run.ontologyId)
        .map(r => JSON.parse(r.payload))
        .filter(p => p.runId === run.id)
        .some(
          p =>
            rest.qualityReview.proposalHashes[p.id] !==
            sha(canonical({ records: p.records, baseHashes: p.baseHashes }))
        ),
  };
  return {
    ...rest,
    ...(overviewTopicWork
      ? {
          topicProgress: {
            topics: overviewTopicWork.length,
            assigned: new Set(overviewTopicWork.flatMap(g => g.claimIds)).size,
          },
        }
      : {}),
    ...(overviewQuestionWork
      ? {
          questionProgress: {
            questions: overviewQuestionWork.length,
            assigned: new Set(overviewQuestionWork.flatMap(g => g.claimIds)).size,
          },
        }
      : {}),
    phase:
      run.reviewCheckpoint && run.reviewerConfig?.rules.maxReworkRounds !== 2
        ? run.phase
        : displayRunPhase(run, changes),
    reviewWait: agent.reviewWait(run),
    reviewProgress: reviewProgress(run),
    tokenUsage: agent.repo.tokens.summary(run, { includeReports }),
    qualityReview,
    changes,
    configVersion: definition.version,
    agentName: definition.name,
    methodVersion: method?.version,
  };
}

function runListItem(run) {
  const usage = agent.repo.tokens.summary(run);
  const {
    id,
    ontologyId,
    status,
    trigger,
    summary,
    threadId,
    createdAt,
    updatedAt,
    taskType,
    qualityReview,
    model,
    effort,
  } = run;
  return {
    id,
    ontologyId,
    status,
    phase: displayRunPhase(
      run,
      qualityReview?.verdict === 'passed' ? publishedRunChanges(store.db, run) : null
    ),
    reviewWait: agent.reviewWait(run),
    reviewProgress: reviewProgress(run),
    trigger,
    summary,
    threadId,
    createdAt,
    updatedAt,
    taskType,
    qualityReview,
    model,
    effort,
    configVersion: run.definition.version,
    repairRound: run.repairRound || 0,
    tokenTotals: usage.totals,
    tokenPartial: usage.partial,
  };
}

function publicationPoliciesList() {
  return store.snapshot.records
    .filter(record => record.kind === 'ontology')
    .map(record => {
      const policy = store.publicationPolicy(record.id) || { enabled: 0, overviewEnabled: false };
      return {
        ontologyId: record.id,
        ontologyName: record.name || record.id,
        enabled: Boolean(policy.enabled),
        overviewEnabled: Boolean(policy.overviewEnabled),
        error: policy.error || null,
      };
    });
}

const sourceKindLabel = {
  document: '文档',
  feishu_doc: '文档',
  wiki: '文档',
  sheet: '表格',
  feishu_sheet: '表格',
  chat: '群聊',
  feishu_chat: '群聊',
  meeting: '会议纪要',
  feishu_meeting: '会议纪要',
  manual: '人工材料',
};

function safeExternalHref(value) {
  try {
    const parsed = new URL(value);
    return ['https:', 'http:'].includes(parsed.protocol) ? parsed.href : '';
  } catch {
    return '';
  }
}

function resolveIssueSource(store, fallbackMap, ref) {
  const src = ref?.sourceId ? store.getSource(ref.sourceId) : null;
  const sourceTitle = src?.title || fallbackMap.get(ref?.sourceId) || '引用资料';
  const sourceUrl = safeExternalHref(src?.url);
  const baseType = sourceKindLabel[src?.kind] || '资料';
  const sourceType =
    ref?.imageId || ref?.mediaId
      ? '图片'
      : String(ref?.blockId || '').startsWith('comment-')
        ? '文档评论'
        : baseType;
  return {
    sourceId: ref?.sourceId || '',
    snapshotId: ref?.snapshotId || '',
    blockId: ref?.blockId || '',
    imageId: ref?.imageId || ref?.mediaId || '',
    quote: ref?.quote || ref?.excerpt || '',
    label: ref?.label || '',
    sourceTitle,
    sourceUrl,
    sourceType,
  };
}

function evidenceMatchKey(ev) {
  const img = ev?.imageId || ev?.mediaId || '';
  const blk = ev?.blockId || '';
  if (ev?.sourceId && (blk || img)) return `${ev.sourceId}|${blk}|${img}`;
  return `${ev?.sourceId || ''}|${String(ev?.quote || ev?.excerpt || '')
    .trim()
    .slice(0, 80)}`;
}

function diffRecordEvidence(beforeList, afterList, resolveRef) {
  const before = Array.isArray(beforeList) ? beforeList : [];
  const after = Array.isArray(afterList) ? afterList : [];
  const beforeKeys = new Map();
  for (const ev of before) {
    const k = evidenceMatchKey(ev);
    if (!beforeKeys.has(k)) beforeKeys.set(k, ev);
  }
  const afterKeys = new Map();
  for (const ev of after) {
    const k = evidenceMatchKey(ev);
    if (!afterKeys.has(k)) afterKeys.set(k, ev);
  }
  const removed = [];
  const added = [];
  const kept = [];
  for (const [k, ev] of beforeKeys.entries()) {
    if (!afterKeys.has(k)) removed.push({ status: 'removed', ...resolveRef(ev) });
  }
  for (const [k, ev] of afterKeys.entries()) {
    if (!beforeKeys.has(k)) added.push({ status: 'added', ...resolveRef(ev) });
    else kept.push({ status: 'kept', ...resolveRef(ev) });
  }
  return [...removed, ...added, ...kept];
}

const actionableIssuesCache = new Map();
const HOME_ISSUES_SWR_MS = 15_000;

function actionableIssues(ontologyId, { allowStaleOnAgentTick = false } = {}) {
  const cacheKey = ontologyId || '*';
  const reviewRev = workspaceRevision('review');
  const proposalsRev = workspaceRevision('proposals');
  const cached = actionableIssuesCache.get(cacheKey);
  if (cached && cached.reviewRev === reviewRev && cached.materials === materialMirror.state) {
    return cached.value;
  }
  if (
    allowStaleOnAgentTick &&
    cached &&
    cached.proposalsRev === proposalsRev &&
    cached.materials === materialMirror.state &&
    Date.now() - cached.at < HOME_ISSUES_SWR_MS
  ) {
    if (!cached.refreshing) {
      cached.refreshing = true;
      setImmediate(() => {
        try {
          actionableIssues(ontologyId, { allowStaleOnAgentTick: false });
        } catch {
          // Ignore background refresh error.
        } finally {
          cached.refreshing = false;
        }
      });
    }
    return cached.value;
  }
  const ontologies = ontologyId
    ? [ontologyId]
    : store.snapshot.records.filter(record => record.kind === 'ontology').map(record => record.id);
  const decisions = [];
  const systems = [];
  const publishables = [];
  const seenSystem = new Set();
  const currentById = new Map(store.snapshot.records.map(r => [r.id, r]));
  for (const oid of ontologies) {
    const { value } = currentReview(oid);
    const work = value.work;
    const sourcesById = new Map((value.sources || []).map(s => [s.id, s.title]));
    const resolveRef = ref => resolveIssueSource(store, sourcesById, ref);
    for (const group of work.questionGroups || []) {
      const runIds = [...new Set((group.members || []).map(m => m.runId).filter(Boolean))];
      const subjectNames = (group.subjectIds || [])
        .map(sid => currentById.get(sid)?.name)
        .filter(Boolean);
      const businessObject = [
        group.identity?.subject || subjectNames[0] || '',
        group.identity?.period || '',
        group.identity?.scope || '',
      ]
        .filter(Boolean)
        .join(' · ');
      const knowledgeTitle =
        group.identity?.issue ||
        group.recordNames?.[0] ||
        group.proposalTitles?.[0] ||
        '业务口径确认';
      decisions.push({
        id: group.id,
        version: group.version,
        type: 'decision',
        ontologyId: oid,
        businessObject,
        knowledgeTitle,
        identity: group.identity || null,
        description: group.description,
        records: (group.records || []).map(rec => ({
          id: rec.id,
          name: rec.name,
          text: rec.text,
          businessObject: rec.subjectId ? currentById.get(rec.subjectId)?.name || '' : '',
        })),
        options: Array.isArray(group.options) ? group.options : [],
        runIds,
        sources: (group.sources || []).map(resolveRef),
        members: group.members || [],
      });
    }
    const readySet = new Set(work.humanPublishIds || work.readyIds || []);
    for (const proposal of value.proposals || []) {
      if (proposal.state !== 'pending' || !readySet.has(proposal.id)) continue;
      const recordIds = work.readyRecords?.[proposal.id] || [];
      if (!recordIds.length) continue;
      const selectedRecords = (proposal.records || []).filter(r => recordIds.includes(r.id));
      const proposalById = new Map((proposal.records || []).map(r => [r.id, r]));
      const lookupName = id => proposalById.get(id)?.name || currentById.get(id)?.name || '';
      const classification = classifyPublishableRecords(selectedRecords, currentById, {
        automaticEnabled: Boolean(work.automatic?.enabled),
      });
      const mappedRecords = selectedRecords.map(r => {
        const existing = currentById.get(r.id);
        const subjectName = r.subjectId ? lookupName(r.subjectId) : '';
        const relationTitle =
          r.kind === 'relation'
            ? [
                lookupName(r.fromId) || r.fromId,
                r.relationType || '关联',
                lookupName(r.toId) || r.toId,
              ]
                .filter(Boolean)
                .join(' → ')
            : '';
        return {
          id: r.id,
          kind: r.kind,
          name: r.name || r.title || relationTitle || subjectName || r.id,
          businessObject: subjectName || (r.kind === 'object' ? r.name || '' : ''),
          text: r.text || r.summary || '',
          beforeText: existing ? existing.text || existing.summary || '' : '',
          beforeEvidenceCount: existing ? (existing.evidence || []).length : null,
          evidenceCount: (r.evidence || []).length,
          evidenceChanges: diffRecordEvidence(existing?.evidence, r.evidence, resolveRef),
        };
      });
      const businessObject = mappedRecords.find(r => r.businessObject)?.businessObject || '';
      publishables.push({
        id: 'pub:' + proposal.id,
        type: 'publish',
        proposalId: proposal.id,
        expectedHash: proposal.expectedHash,
        runId: proposal.runId || null,
        ontologyId: oid,
        title: proposal.title || mappedRecords[0]?.name || '待发布知识候选',
        businessObject,
        summary: proposal.summary || '',
        publishCategory: classification.category,
        publishLabel: classification.label,
        publishReason: classification.reason,
        recordIds,
        records: mappedRecords,
        totalCount: (proposal.records || []).length,
        targetChanged: Boolean(proposal.targetChanged),
        automaticEnabled: Boolean(work.automatic?.enabled),
        createdAt: proposal.createdAt || proposal.updatedAt || null,
      });
    }
    const candidateRunIds = new Set((work.attention || []).map(a => a.runId).filter(Boolean));
    const recentRuns = agent.repo.listRuns({ ontologyId: oid, limit: 100 });
    let latestCompletedOverviewAt = '';
    const latestCompletedBySource = new Map();
    for (const row of recentRuns) {
      if (row.archivedAt || row.revokedMaterial) continue;
      const stamp = row.updatedAt || row.createdAt || '';
      if (row.status === 'completed') {
        if (row.taskType === 'overview' && stamp > latestCompletedOverviewAt)
          latestCompletedOverviewAt = stamp;
        if (
          row.taskType !== 'overview' &&
          !['prep', 'wrap'].includes(row.batchStage) &&
          Array.isArray(row.sourceIds)
        ) {
          for (const sid of row.sourceIds) {
            if (!latestCompletedBySource.has(sid) || stamp > latestCompletedBySource.get(sid))
              latestCompletedBySource.set(sid, stamp);
          }
        }
      }
      if (row.reviewCheckpoint || row.status === 'failed' || row.status === 'waiting')
        candidateRunIds.add(row.id);
    }
    for (const runId of candidateRunIds) {
      if (seenSystem.has(runId)) continue;
      let run;
      try {
        run = agent.repo.getRun(runId, { includeSnapshot: false });
      } catch {
        continue;
      }
      if (
        !run ||
        run.archivedAt ||
        run.revokedMaterial ||
        ['queued', 'reading', 'running', 'completed'].includes(run.status)
      )
        continue;
      const maint = run.maintenanceState || { status: 'open', note: '' };
      if (maint.status === 'dismissed' || maint.status === 'resolved') continue;
      const runStamp = run.updatedAt || run.createdAt || '';
      if (
        run.taskType === 'overview' &&
        latestCompletedOverviewAt &&
        runStamp < latestCompletedOverviewAt
      )
        continue;
      if (
        run.taskType !== 'overview' &&
        (run.status === 'failed' || run.status === 'waiting') &&
        run.sourceIds?.length &&
        run.sourceIds.every(sid => (latestCompletedBySource.get(sid) || '') > runStamp)
      )
        continue;
      const hasBlocking =
        run.status === 'failed' ||
        run.status === 'waiting' ||
        Boolean(run.reviewCheckpoint) ||
        (work.attention || []).some(a => a.runId === runId);
      if (!hasBlocking) continue;
      seenSystem.add(runId);
      const cp = run.reviewCheckpoint || {};
      const lastErr = cp.lastSaveError || run.repairErrors?.at(-1)?.message || run.error || '';
      const historical =
        run.taskType !== 'overview' &&
        run.sourceIds?.length &&
        run.sourceIds.every(id => (latestCompletedBySource.get(id) || '') > runStamp);
      const needsEvidence =
        run.qualityReview?.findings?.some(f => f.severity === 'needs_evidence') ||
        run.gaps?.some(g => g.kind === 'evidence');
      const issueLabel = historical
        ? '历史待复核'
        : cp.systemBlocked || run.repairErrors?.length || run.status === 'failed'
          ? '当前异常'
          : needsEvidence
            ? '待补证'
            : cp.openIssues
              ? '待修订'
              : '待处理';
      systems.push({
        issueLabel,
        id: 'sys:' + runId,
        type: 'system',
        runId,
        batchId: run.batchId || null,
        ontologyId: oid,
        title: run.title || (run.taskType === 'overview' ? '综述更新' : '知识提炼任务'),
        phase: run.phase || (run.status === 'failed' ? '执行失败' : '已暂停'),
        summary:
          run.qualityReview?.summary ||
          run.error ||
          run.phase ||
          run.summary ||
          '任务暂停，等待处理。',
        lastSaveError: lastErr,
        systemBlocked: Boolean(
          cp.systemBlocked || run.repairErrors?.length || run.status === 'failed'
        ),
        circuitBroken: Boolean(cp.circuitBroken),
        maintenanceStatus: maint.status === 'working' ? 'working' : 'open',
        maintenanceNote: maint.note || '',
        createdAt: run.updatedAt || run.createdAt,
      });
    }
  }
  const issueRunIds = [
    ...decisions.flatMap(d => d.runIds || []),
    ...publishables.map(p => p.runId).filter(Boolean),
    ...systems.map(s => s.runId).filter(Boolean),
  ];
  if (issueRunIds.length) {
    const issueRunMap = agent.repo.getRunsByIds(issueRunIds, { includeSnapshot: false });
    for (const d of decisions) {
      if (!d.batchId && d.runIds?.length) {
        const matched = d.runIds.map(id => issueRunMap.get(id)).find(r => r?.batchId);
        if (matched?.batchId) d.batchId = matched.batchId;
      }
    }
    for (const p of publishables) {
      if (!p.batchId && p.runId) {
        const matched = issueRunMap.get(p.runId);
        if (matched?.batchId) p.batchId = matched.batchId;
      }
    }
    for (const s of systems) {
      if (!s.batchId && s.runId) {
        const matched = issueRunMap.get(s.runId);
        if (matched?.batchId) s.batchId = matched.batchId;
      }
    }
  }
  const result = { decisions, systems, publishables };
  if (actionableIssuesCache.size >= 8 && !actionableIssuesCache.has(cacheKey)) {
    actionableIssuesCache.delete(actionableIssuesCache.keys().next().value);
  }
  actionableIssuesCache.set(cacheKey, {
    reviewRev,
    proposalsRev,
    materials: materialMirror.state,
    at: Date.now(),
    refreshing: false,
    value: result,
  });
  return result;
}

function batchHistory(batch) {
  const runIdList = orchestrator.runIds(batch);
  const runIdSet = new Set(runIdList);
  const histories = new Map(
    runIdList.map(id => {
      const run = agent.repo.getRun(id);
      const summary = runSummary(run, true);
      return [
        id,
        {
          run,
          transcript: agent.repo.transcript(id),
          history: detailHistory(agent.repo, run, summary),
        },
      ];
    })
  );
  const agents = Object.fromEntries(agent.repo.listAgents().map(value => [value.id, value]));
  const view = buildBatchHistoryView(
    { ...batch, updatedAt: batch.finishedAt || batch.updatedAt },
    histories,
    agents
  );
  if (
    batch.wrapStatus &&
    view.steps.wrap &&
    (!batch.wrapRunId || view.steps.wrap.status === 'stopped')
  )
    view.steps.wrap.status = batch.wrapStatus;
  for (const row of view.steps.step2Runs || []) {
    const run = histories.get(row.runId)?.run;
    if (run) row.reviewWait = agent.reviewWait(run);
  }
  view.decisions = batch.prepSummary?.decisions || [];
  const lanes = batch.lanes || [];
  view.totalCount = lanes.length;
  view.doneCount = lanes.filter(lane => {
    if (lane.stopped) return true;
    const laneRuns = lane.runIds?.length
      ? lane.runIds
      : lane.currentRunId
        ? [lane.currentRunId]
        : [];
    return (
      laneRuns.length > 0 &&
      !lane.jobs.length &&
      laneRuns.every(
        rid => !['queued', 'reading', 'running', 'waiting'].includes(histories.get(rid)?.run.status)
      )
    );
  }).length;
  const allIssues = actionableIssues(batch.ontologyId);
  view.issues = [
    ...allIssues.decisions.filter(d => d.runIds.some(id => runIdSet.has(id))),
    ...allIssues.publishables.filter(p => p.runId && runIdSet.has(p.runId)),
    ...allIssues.systems.filter(s => runIdSet.has(s.runId)),
  ];
  return view;
}

function batchIndex(ontologyId, { source, status, q, limit }) {
  const allIssues = actionableIssues(ontologyId);
  const matchesStatus = (value, decisionCount = 0, systemCount = 0, publishCount = 0) =>
    !status ||
    status === 'all' ||
    (status === 'decision' && decisionCount > 0) ||
    (status === 'publish' && publishCount > 0) ||
    (status === 'system' && systemCount > 0) ||
    status === value ||
    (status === 'running' &&
      ['queued', 'reading', 'running', '执行中', '进行中', '审查中', '排队中'].includes(value)) ||
    (status === 'completed' && ['partial', '已发布', '已完成', '部分完成'].includes(value)) ||
    (status === 'stopped' &&
      ['cancelled', 'interrupted', 'waiting', '已停止', '已暂停', '已取消', '连接中断'].includes(
        value
      ));
  const maxBatches = Math.min(2000, Math.max(20, Number(limit) || 500));
  const entries = agent.repo
    .listBatches({ ontologyId, q, limit: maxBatches })
    .filter(
      batch =>
        !source ||
        source === 'all' ||
        source === batch.source ||
        source === batch.triggerType ||
        batch.sourceIds?.includes(source)
    );
  const directory = new Map(agent.repo.listAgents().map(agent => [agent.id, agent]));
  const batchRunIdsByBatch = new Map();
  const allBatchRunIds = new Set();
  for (const batch of entries) {
    const ids = orchestrator.runIds(batch);
    batchRunIdsByBatch.set(batch.id, ids);
    for (const id of ids) allBatchRunIds.add(id);
    for (const lane of batch.lanes || []) {
      const laneRuns = lane.runIds?.length
        ? lane.runIds
        : lane.currentRunId
          ? [lane.currentRunId]
          : [];
      for (const rid of laneRuns) allBatchRunIds.add(rid);
    }
  }
  const allRunsMap = agent.repo.getRunsByIds([...allBatchRunIds], { includeSnapshot: false });
  const allTokenSummaries = agent.repo.tokens.summariesByRunIds([...allRunsMap.values()]);
  const batches = entries
    .map(batch => {
      const agents = new Map();
      const sourceIds = new Set();
      let totalTokens = null;
      const ids = batchRunIdsByBatch.get(batch.id) || [];
      const idSet = new Set(ids);
      for (const id of ids) {
        const run = allRunsMap.get(id);
        if (!run) continue;
        for (const sid of run.sourceIds || []) sourceIds.add(sid);
        const kind =
          run.batchStage === 'light'
            ? 'light-verifier'
            : run.batchStage
              ? 'ontology-coordinator'
              : 'ontology-manager';
        const add = (agentId, model, effort, name, extra = {}) => {
          const prev = agents.get(agentId);
          const nextRuns = (prev?.runs || 0) + (extra.runs || 0);
          const nextTokens =
            Number.isFinite(extra.tokens) || Number.isFinite(prev?.tokens)
              ? (prev?.tokens || 0) + (Number.isFinite(extra.tokens) ? extra.tokens : 0)
              : null;
          const nextDurationMs =
            Number.isFinite(extra.durationMs) || Number.isFinite(prev?.durationMs)
              ? (prev?.durationMs || 0) + (Number.isFinite(extra.durationMs) ? extra.durationMs : 0)
              : null;
          agents.set(agentId, {
            id: agentId,
            model: model || prev?.model,
            effort: effort || prev?.effort,
            name: name || prev?.name || directory.get(agentId)?.name,
            role: directory.get(agentId)?.role || prev?.role || '',
            runs: nextRuns,
            tokens: nextTokens,
            durationMs: nextDurationMs,
          });
        };
        const tokenSummary = allTokenSummaries.get(id) || { turns: [], totals: null };
        const turns = tokenSummary.turns || [];
        let execTokens = null;
        let reviewTokens = null;
        for (const turn of turns) {
          const t = turn.totals?.totalTokens;
          if (!Number.isFinite(t)) continue;
          if (turn.stage === 'review') reviewTokens = (reviewTokens || 0) + t;
          else execTokens = (execTokens || 0) + t;
        }
        const totalRunTokens = tokenSummary.totals?.totalTokens;
        if (execTokens === null && reviewTokens === null && Number.isFinite(totalRunTokens)) {
          execTokens = totalRunTokens;
        }
        const runDuration =
          run.updatedAt && run.createdAt
            ? Math.max(0, Date.parse(run.updatedAt) - Date.parse(run.createdAt))
            : null;
        add(
          kind,
          run.model || run.definition.model,
          run.effort || run.definition.effort,
          run.definition.name,
          { runs: 1, tokens: execTokens, durationMs: runDuration }
        );
        if (run.qualityReview?.threadId) {
          const reviewRounds = (run.reviewHistory?.length || 0) + 1;
          add(
            'independent-reviewer',
            run.qualityReview.model,
            run.qualityReview.effort,
            run.reviewerConfig?.name,
            { runs: reviewRounds, tokens: reviewTokens, durationMs: null }
          );
        }
        if (Number.isFinite(totalRunTokens)) totalTokens = (totalTokens || 0) + totalRunTokens;
      }
      const sourceTitles = [];
      for (const sid of sourceIds) {
        if (sourceTitles.length >= 2) break;
        const title = store.getSource(sid)?.title;
        if (title) sourceTitles.push(title);
      }
      const lanes = batch.lanes || [];
      const rowDecisions = allIssues.decisions.filter(d => d.runIds.some(id => idSet.has(id)));
      const rowPublishables = allIssues.publishables.filter(p => p.runId && idSet.has(p.runId));
      const rowSystems = allIssues.systems.filter(s => idSet.has(s.runId));
      return {
        id: batch.id,
        title: batch.title,
        ontologyId: batch.ontologyId,
        triggerType: batch.triggerType,
        triggerLabel: batch.triggerLabel,
        syncRunId: batch.syncRunId,
        status: batch.status,
        concurrency: batch.concurrency,
        concurrencyMode: batch.concurrencyMode,
        createdAt: batch.createdAt,
        durationMs: Math.max(
          0,
          Date.parse(batch.finishedAt || batch.updatedAt) - Date.parse(batch.createdAt)
        ),
        totalTokens,
        agentIds: [...agents.values()],
        sourceCount: sourceIds.size,
        sourcePreview: sourceTitles,
        decisionCount: rowDecisions.length,
        publishCount: rowPublishables.length,
        systemCount: rowSystems.length,
        firstDecisionId: rowDecisions[0]?.id || null,
        firstPublishId: rowPublishables[0]?.id || null,
        firstSystemId: rowSystems[0]?.id || null,
        doneCount: lanes.filter(lane => {
          if (lane.stopped) return true;
          const laneRuns = lane.runIds?.length
            ? lane.runIds
            : lane.currentRunId
              ? [lane.currentRunId]
              : [];
          return (
            laneRuns.length > 0 &&
            !lane.jobs.length &&
            laneRuns.every(
              rid =>
                !['queued', 'reading', 'running', 'waiting'].includes(
                  allRunsMap.get(rid)?.status || ''
                )
            )
          );
        }).length,
        totalCount: lanes.length,
      };
    })
    .filter(batch =>
      matchesStatus(batch.status, batch.decisionCount, batch.systemCount, batch.publishCount)
    );
  const managed = new Set(
    store.db
      .prepare("SELECT id FROM agent_runs WHERE json_extract(payload,'$.batchId') IS NOT NULL")
      .all()
      .map(row => row.id)
  );
  const query = String(q || '')
    .trim()
    .toLowerCase();
  const legacyRuns =
    !source || ['all', 'single'].includes(source)
      ? (ontologyId
          ? [ontologyId]
          : store.snapshot.records
              .filter(record => record.kind === 'ontology')
              .map(record => record.id)
        )
          .flatMap(id => historyIndex(agent.repo, id))
          .filter(
            run =>
              !managed.has(run.id) &&
              [run.title, ...run.sources.map(item => item.title)].some(title =>
                title?.toLowerCase().includes(query)
              )
          )
          .map(run => {
            const rowDecisions = allIssues.decisions.filter(d => d.runIds.includes(run.id));
            const rowPublishables = allIssues.publishables.filter(p => p.runId === run.id);
            const rowSystems = allIssues.systems.filter(s => s.runId === run.id);
            return {
              ...run,
              decisionCount: rowDecisions.length,
              publishCount: rowPublishables.length,
              systemCount: rowSystems.length,
              firstDecisionId: rowDecisions[0]?.id || null,
              firstPublishId: rowPublishables[0]?.id || null,
              firstSystemId: rowSystems[0]?.id || null,
            };
          })
          .filter(run =>
            matchesStatus(run.status, run.decisionCount, run.systemCount, run.publishCount)
          )
      : [];
  const policyTarget =
    ontologyId || store.snapshot.records.find(record => record.kind === 'ontology')?.id || 'ops';
  const rawPolicy = store.publicationPolicy(policyTarget) || { enabled: 0, overviewEnabled: false };
  return {
    batches,
    legacyRuns,
    issues: allIssues,
    publicationPolicy: {
      ontologyId: policyTarget,
      enabled: Boolean(rawPolicy.enabled),
      overviewEnabled: Boolean(rawPolicy.overviewEnabled),
      error: rawPolicy.error || null,
    },
  };
}

const homeOverviewCache = new Map();
// A new hour changes today's charts even when no records have been written.
const homeHour = () => Math.floor(Date.now() / 3_600_000);
let homeReportRevision = 0;
let settingsRevision = 0;

const access = workbenchAccess({
  config: teamConfig,
  client: dataClient,
  repo: agent.repo,
  store,
  assets: bootVersion,
  internalKey: teamConfig
    ? readFileSync(join(materialRoot, 'runtime', 'service-token'), 'utf8').trim()
    : null,
  revision: () => {
    const material = [materialMirror.state.manifest?.cursor || 0, settingsRevision];
    const knowledge = workspaceRevision('knowledge');
    const all = workspaceRevision() + '-' + homeReportRevision;
    return { material, knowledge, projects: all, all, homeHour: homeHour() };
  },
});
const server = http.createServer(async (req, res) => {
  res.req = req;
  res.startedAt = performance.now();
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
  );
  try {
    const host = req.headers.host,
      localPort = req.socket.localPort;
    if (
      ![`127.0.0.1:${localPort}`, `localhost:${localPort}`].includes(host) &&
      (!teamConfig || new URL(teamConfig.origin).host !== host)
    )
      throw new AppError('主机地址不匹配', 403);
    const url = new URL(req.url, `http://${host}`),
      ontology = url.searchParams.get('ontology') || 'ops';
    const browserOrigin = teamConfig?.origin || `http://${host}`;
    if (
      (url.pathname.startsWith('/team/') ||
        url.pathname.startsWith('/api/') ||
        url.pathname.startsWith('/materials/api/')) &&
      (await access.handle(req, res, url))
    )
      return;
    if (url.pathname.startsWith('/materials/api/')) {
      if (
        req.headers['sec-fetch-site'] === 'cross-site' ||
        (req.headers.origin && req.headers.origin !== browserOrigin)
      )
        throw new AppError('请求来源不匹配', 403);
      if (req.method === 'GET' && url.pathname === '/materials/api/session')
        return json(res, 200, { session: nonce });
      if (req.method === 'GET' && url.pathname === '/materials/api/context')
        return json(res, 200, { workbenchUrl: '' });
      if (req.method === 'POST' && req.headers['x-luli-data-session'] !== nonce)
        throw new AppError('页面已过期，请刷新', 403);
      if (req.method === 'GET' && url.pathname === '/materials/api/org/options') {
        const objects = store.snapshot.records
          .filter(r => activityObject(r) || businessTeam(r))
          .map(({ id, name, kind, ontologyId, ontologyIds }) => ({
            id,
            name,
            kind,
            ontologyId,
            ontologyIds,
          }));
        return json(res, 200, {
          ontologies: store.snapshot.records
            .filter(v => v.kind === 'ontology')
            .map(({ id, name }) => ({ id, name })),
          projects: projects.list().map(({ id, name }) => ({ id, name })),
          objects,
        });
      }
      if (req.method === 'POST' && url.pathname === '/materials/api/org/command') {
        const input = await body(req);
        if (input.ontologyObjectId) {
          const isGroup = input.action === 'entry';
          const ontologyId = isGroup
            ? (
                await dataClient.request(
                  '/v1/org/directory?bookId=' + encodeURIComponent(input.bookId)
                )
              ).book.ontologyId
            : input.ontologyId;
          const target = store.snapshot.records.find(
            r => r.id === input.ontologyObjectId && inOntology(r, ontologyId)
          );
          if (!(isGroup ? businessTeam(target) : activityObject(target)))
            throw new AppError('关联对象不在所选本体或类型不符，请重新选择', 409);
        }
        const value = await dataClient.humanRequest('/v1/org/command', input);
        await sources.synchronize({ force: true });
        return json(res, 200, value);
      }
      if (req.method === 'POST' && url.pathname === '/materials/api/org/run') {
        const input = await body(req);
        if (input.dataOrigin && input.dataOrigin !== dataClient.url)
          throw new AppError('资料服务未关联此工作台', 409);
        return json(res, 202, await rosterAgent.start(input));
      }
      if (req.method === 'POST' && url.pathname === '/materials/api/org/assist')
        return json(res, 200, await rosterAgent.assist(await body(req)));
      if (url.pathname === '/materials/api/organization') {
        if (req.method === 'GET')
          return json(
            res,
            200,
            await materialOrganizer.status(Object.fromEntries(url.searchParams))
          );
        if (req.method === 'POST') {
          const input = await body(req);
          if (input.dataOrigin && input.dataOrigin !== dataClient.url)
            throw new AppError('此资料服务未连接到当前工作台', 409);
          if (input.action === 'cancel' || input.action === 'stop')
            return json(res, 200, materialOrganizer.cancel(input));
          return json(res, 202, await materialOrganizer.start(input));
        }
      }
      if (
        url.pathname === '/materials/api/record-relations' &&
        ['GET', 'POST'].includes(req.method)
      ) {
        const input = req.method === 'GET' ? Object.fromEntries(url.searchParams) : await body(req);
        if (req.method === 'GET' && input.group === '1')
          return json(
            res,
            200,
            await materialRelationRecords(input.sourceId, {
              client: dataClient,
              store,
              projects,
            })
          );
        await materialMirror.prefetchCitation(input.sourceId, input.snapshotId);
        if (req.method === 'GET')
          return json(res, 200, {
            ...store.materialRelations.detail(input.sourceId, input.snapshotId),
            projects: projects.recordReferences(input.sourceId, input.snapshotId),
          });
        const result = store.mutate(
          { ...input, action: 'setMaterialRelations' },
          {
            actor: 'human',
            materialRecord: true,
            queueOverview: ontologyId => {
              if (!materialConsumption) throw new AppError('本体生成尚未启用');
              return agent.repo.createRun({
                ontologyId,
                taskType: 'overview',
                overviewRepair: true,
                sourceIds: [],
                requestId: 'summary-' + input.operationId,
                refresh: false,
                instruction:
                  '读取本体 overviewMeta.materialChanges 定位原段落。只替换标记待更新的内容，其他段落原样保留；没有有效依据的表述移除。用当前有效知识提交综述候选，经用户确认后发布。',
              }).id;
            },
          }
        );
        await agent.interruptRuns(result.stopped);
        if (result.overviewRunId) queueMicrotask(() => agent.pump());
        return json(res, 200, result);
      }
      if (req.method === 'POST' && url.pathname === '/materials/api/removals') {
        const input = await body(req);
        if (input.dataOrigin && input.dataOrigin !== dataClient.url)
          throw new AppError('此资料服务未连接到当前工作台', 409);
        return json(res, 200, await removals.handle(input));
      }
      if (url.pathname === '/materials/api/library/material' && !url.searchParams.has('usage'))
        url.searchParams.set('usage', 'all');
      const path = url.pathname.replace('/materials/api/', '/v1/') + url.search;
      const reads = [
        'org/directory',
        'org/sources',
        'source-catalog',
        'source-config',
        'policies',
        'sync-settings',
        'source/schedule',
        'changes',
        'people',
        'person',
        'people/lookup',
        'people/avatar',
        'chats/avatar',
        'material/avatar',
        'contacts',
        'contacts/avatar',
        'people/appearances',
        'people/review',
        'voice-samples',
        'voice-jobs',
        'collection-tasks',
        'collection-task',
        'collection-diagnostic',
        'scope',
        'library',
        'library/material',
        'material',
        'material/asset',
        'connection',
        'archive',
      ];
      const writes = [
        'library/material',
        'source/preview',
        'source/import',
        'source/config',
        'source/entry-state',
        'source/check',
        'source/update',
        'source/schedule',
        'sync-settings',
        'collection/full-check',
        'collection/full-check/repair',
        'source/manual',
        'policy',
        'material/decision',
        'people/command',
        'voice-jobs',
        'collection-tasks',
        'collection-task/control',
      ];
      const endpoint = url.pathname.slice('/materials/api/'.length);
      if (req.method === 'GET' && reads.includes(endpoint)) {
        if (
          [
            'material/asset',
            'people/avatar',
            'contacts/avatar',
            'chats/avatar',
            'material/avatar',
          ].includes(endpoint)
        ) {
          const response = await dataClient.assetResponse(path, req.headers.range),
            headers = {};
          for (const key of [
            'content-type',
            'content-length',
            'content-range',
            'accept-ranges',
            'cache-control',
            'content-disposition',
          ])
            if (response.headers.has(key)) headers[key] = response.headers.get(key);
          if (
            endpoint.endsWith('/avatar') &&
            response.status === 404 &&
            (!headers['cache-control'] || headers['cache-control'].includes('no-store'))
          ) {
            headers['cache-control'] = 'public, max-age=3600';
          }
          if (teamConfig) headers['cache-control'] = 'private, no-store';
          res.writeHead(response.status, headers);
          if (response.body) {
            const stream = Readable.fromWeb(response.body);
            stream.on('error', () => res.destroy());
            res.on('close', () => stream.destroy());
            stream.pipe(res);
          } else res.end();
          return;
        }
        if (endpoint === 'library' && url.searchParams.get('records') === 'workspace') {
          return json(
            res,
            200,
            await workspaceLibrary(url.searchParams, { client: dataClient, store, projects })
          );
        }
        const value = await dataClient.request(path);
        if (
          ['source-config', 'library/material'].includes(endpoint) &&
          url.searchParams.get('history') === '1' &&
          value.source.kind !== 'chat'
        ) {
          const ontologyIds = store.snapshot.records
            .filter(record => record.kind === 'ontology')
            .map(record => record.id);
          value.versions = value.versions.map(version => {
            const sourceId = version.sourceId || value.source.id;
            const count = ontologyIds.reduce(
              (sum, id) =>
                sum + store.materialRelations.referenceCount(id, sourceId, version.snapshotId),
              projects.recordReferences(sourceId, version.snapshotId).citations.length
            );
            return { ...version, referenceCount: count };
          });
        }
        if (endpoint === 'library' && url.searchParams.has('records'))
          for (const item of value.items)
            item.ontologies = store.materialRelations.lists(item.id, item.snapshotId);
        return json(res, 200, value);
      }
      if (req.method === 'POST' && writes.includes(endpoint)) {
        const value = await dataClient.humanRequest(path, await body(req));
        if (endpoint === 'sync-settings') settingsRevision++;
        if (
          ['source/config', 'source/entry-state', 'material/decision', 'people/command'].includes(
            endpoint
          )
        )
          await sources.synchronize({ force: true });
        return json(res, 200, value);
      }
      throw new AppError('资料页面接口不存在', 404);
    }
    if (req.method !== 'GET') {
      if (req.headers['x-luli-session'] !== nonce) throw new AppError('页面已过期，请刷新', 403);
      const origin = req.headers.origin;
      if (origin && origin !== browserOrigin) throw new AppError('请求来源不匹配', 403);
    }
    if (req.method === 'GET' && url.pathname === '/api/backups')
      return json(res, 200, listBackups(store));
    if (req.method === 'POST' && url.pathname === '/api/backups')
      return json(res, 201, await createBackup(store));
    if (req.method === 'GET' && url.pathname === '/api/health')
      return json(res, 200, {
        ok: true,
        generation: store.publication().generation,
        schemaVersion: 2,
        release: process.env.LULI_RELEASE_SHA || null,
        busy: Boolean(
          agent.workers.size ||
          projectWorker.busy ||
          rosterAgent.running.size ||
          rosterAgent.assists.size ||
          followingRoster ||
          [...materialOrganizer.jobs.values()].some(job => job.state === 'running')
        ),
        materials: {
          transport: 'http',
          cursor: materialMirror.state.manifest?.cursor,
          catalogBatch: materialMirror.state.catalogBatch || null,
          connectionError: sources.lastError,
        },
      });
    if (req.method === 'POST' && url.pathname === '/api/materials/refresh') {
      const manifest = await sources.synchronize({ force: true });
      return json(res, 200, {
        manifestId: manifest.id,
        cursor: manifest.cursor,
        sources: manifest.sources.length,
      });
    }
    if (req.method === 'GET' && url.pathname === '/api/home/overview') {
      const params = Object.fromEntries(url.searchParams);
      const bypassCache = params.refresh === '1';
      const cacheKey = `${workspaceRevision()}|r${homeReportRevision}|${homeHour()}|${params.mode || 'day'}|${params.date || ''}|${params.start || ''}|${params.end || ''}`;
      const nowMs = Date.now();
      const cached = !bypassCache ? homeOverviewCache.get(cacheKey) : null;
      if (cached && nowMs - cached.at < 15000) {
        return json(res, 200, cached.payload);
      }
      const overview = await homeOverview(params, {
        client: dataClient,
        knowledgeRevision: () => workspaceRevision('proposals'),
        store,
        agent,
        projects,
        currentReview,
        actionableIssues: oid => actionableIssues(oid, { allowStaleOnAgentTick: true }),
      });
      const payload = { ...overview, session: nonce };
      if (!overview.dataUnavailable && !overview.knowledge?.unavailable) {
        if (homeOverviewCache.size >= 24 && !homeOverviewCache.has(cacheKey)) {
          homeOverviewCache.delete(homeOverviewCache.keys().next().value);
        }
        homeOverviewCache.set(cacheKey, { at: nowMs, payload });
      }
      return json(res, 200, payload);
    }
    if (req.method === 'GET' && url.pathname === '/api/home/report') {
      const key = url.searchParams.get('key') || '';
      return json(res, 200, { key, report: readHomeReport(key, { db: agent.repo.db }) });
    }
    if (req.method === 'POST' && url.pathname === '/api/home/report') {
      const input = await body(req);
      const saved = saveHomeReport(input || {}, { db: agent.repo.db });
      homeReportRevision += 1;
      homeOverviewCache.clear();
      return json(res, 200, saved);
    }
    if (req.method === 'GET' && url.pathname === '/api/projects')
      return json(res, 200, { items: projects.list(), session: nonce });
    if (req.method === 'GET' && url.pathname === '/api/projects/references')
      return json(res, 200, {
        items: projects.references(url.searchParams.get('kind'), url.searchParams.get('id')),
      });
    if (req.method === 'GET' && url.pathname === '/api/projects/detail') {
      const project = projects.detail(url.searchParams.get('id'));
      if (url.searchParams.get('dutyReference') !== '1') return json(res, 200, project);
      const { books } = await dataClient.request('/v1/org/directory?type=project');
      const book = Object.hasOwn(project, 'dutyBookId')
        ? books.find(b => b.id === project.dutyBookId)
        : books.find(b => b.projectId === project.id);
      return json(res, 200, {
        ...project,
        dutyReference: book ? { id: book.id, name: book.name } : null,
      });
    }
    if (req.method === 'GET' && url.pathname === '/api/projects/options') {
      if (url.searchParams.get('kind') === 'duty-reference') {
        const { books } = await dataClient.request('/v1/org/directory?type=project');
        return json(res, 200, { items: books.map(({ id, name }) => ({ id, name })) });
      }
      const items = projects.options(url.searchParams.get('kind'), url.searchParams.get('q') || '');
      return json(res, 200, { items });
    }
    if (req.method === 'POST' && url.pathname === '/api/projects/suggestion')
      return json(res, 201, projects.suggest(await body(req)));
    if (req.method === 'POST' && url.pathname.startsWith('/api/projects/')) {
      const action = url.pathname.slice('/api/projects/'.length),
        input = await body(req);
      if (action === 'duty-reference' && input.bookId) {
        const { books } = await dataClient.request('/v1/org/directory?type=project');
        if (!books.some(b => b.id === input.bookId))
          throw new AppError('请选择可用的项目分工', 409);
      }
      const result = projects.command(action, input);
      projectWorker.tick();
      return json(res, 200, result);
    }
    if (req.method === 'GET' && url.pathname === '/api/data/sources')
      return json(res, 200, await dataClient.request('/v1/sources' + url.search));
    if (req.method === 'GET' && url.pathname === '/api/data/source')
      return json(res, 200, await dataClient.request('/v1/source' + url.search));
    if (req.method === 'POST' && url.pathname === '/api/source-links') {
      const input = await body(req);
      await sources.synchronize({ force: true });
      if (!materialMirror.isActive(input.sourceId))
        throw new AppError('此资料尚未允许参与整理', 409);
      return json(
        res,
        200,
        store.linkSource(input.ontologyId, input.sourceId, {
          archiveOnly: input.archiveOnly !== false,
        })
      );
    }
    if (req.method === 'GET' && url.pathname === '/api/summary')
      return json(
        res,
        200,
        store.summary(ontology, {
          projectId:
            url.searchParams.get('project') ||
            (url.searchParams.get('object') || url.searchParams.get('question') ? 'all' : null),
          question: url.searchParams.get('question') || '',
          objectId: url.searchParams.get('object') || null,
        })
      );
    if (req.method === 'GET' && url.pathname === '/api/record')
      return json(res, 200, store.recordDetail(url.searchParams.get('id')));
    if (req.method === 'GET' && url.pathname === '/api/read') {
      const params = url.searchParams;
      return json(
        res,
        200,
        store.readContext(ontology, {
          section: params.get('section') || 'guide',
          offset: params.get('offset'),
          projectId: params.get('project') || undefined,
          objectId: params.get('object') || null,
          query: params.get('q') || '',
          question: params.get('question') || '',
          topicSection: params.get('topicSection') || '',
          topic: params.get('topic') || '',
        })
      );
    }
    if (req.method === 'GET' && url.pathname === '/api/read/record') {
      const id = url.searchParams.get('id'),
        record =
          store.snapshot.records.find(item => item.id === id && inOntology(item, ontology)) ||
          store.contributions(ontology).find(item => item.id === id) ||
          store.bootstrap(ontology).proposals.find(item => item.id === id);
      if (!record) throw new AppError('对象不在当前本体', 404);
      const value = JSON.stringify(store.recordForReading(record, ontology)),
        offset = Math.max(0, Number(url.searchParams.get('offset')) || 0),
        part = value.slice(offset, offset + 2200);
      return json(res, 200, {
        id,
        context: offset === 0 ? store.objectContext(id) : undefined,
        jsonFragment: part,
        offset,
        nextOffset: offset + part.length < value.length ? offset + part.length : null,
        totalCharacters: value.length,
      });
    }
    if (req.method === 'GET' && url.pathname === '/api/read/source') {
      const source = store.getSource(url.searchParams.get('id'), ontology);
      if (!source || !store.hasSource(ontology, source.id))
        throw new AppError('来源不在当前本体', 404);
      const snapshotId = url.searchParams.get('snapshot') || null,
        snapshot = ontologySourceContent(store, source, snapshotId);
      const section = url.searchParams.get('section') || 'body';
      const items =
        section === 'images'
          ? (snapshot.media || [])
              .filter(item => /^image\//.test(item.mime || ''))
              .map(item => ({
                id: item.id,
                asset: item.asset,
                available: !!item.asset,
                name: item.name,
                heading: item.heading,
                snapshotId: item.snapshotId || snapshot.source.snapshotId,
              }))
          : section === 'people'
            ? snapshot.people || []
            : blockFragments(
                section === 'comments'
                  ? snapshot.blocks.filter(block => block.commentId || block.type === 'comment')
                  : snapshot.blocks
              );
      if (snapshot.source.aggregate)
        for (const item of items)
          if (item.fragmentId)
            item.snapshotId = snapshot.blocks.find(block => block.id === item.blockId)?.snapshotId;
      return json(
        res,
        200,
        boundedPage(items, {
          offset: url.searchParams.get('offset'),
          wrapper: {
            sourceId: source.id,
            snapshotId: snapshot.source.snapshotId,
            aggregate: snapshot.source.aggregate || false,
            section,
            publishedAt: source.publishedAt || null,
            revisedAt: source.revisedAt || null,
          },
        })
      );
    }
    if (req.method === 'POST' && url.pathname === '/api/contributions')
      return json(res, 201, store.submitContribution(await body(req)));
    if (req.method === 'GET' && url.pathname === '/api/ontology/review') {
      const { proposals, work } = currentReview(ontology).value;
      const items = proposals
        .filter(p => work.readyIds.includes(p.id))
        .map(p => ({
          id: p.id,
          title: p.title,
          runId: p.runId,
          recordIds: work.readyRecords[p.id],
          expectedHash: p.expectedHash,
        }));
      return json(
        res,
        200,
        boundedPage(items, {
          offset: url.searchParams.get('offset'),
          maxItems: 10,
          wrapper: {
            ontologyId: ontology,
            generation: store.publication().generation,
            decisionCount: work.pendingBusinessCount ?? work.questions.length,
            evidenceRequestCount: work.evidenceRequests.length,
          },
        })
      );
    }
    if (req.method === 'GET' && url.pathname === '/api/ontology/context')
      return json(res, 200, store.ontologyContext(url.searchParams.get('ontology')));
    if (req.method === 'POST' && url.pathname === '/api/ontology/organization-lead') {
      const {
        ontologyId,
        bookId,
        projectId,
        activityObjectId,
        sourceId,
        snapshotId,
        blockId,
        quote,
        note,
      } = await body(req);
      if (
        !store.hasSource(ontologyId, sourceId) ||
        store.getSource(sourceId, ontologyId).archiveOnly ||
        !materialMirror.permitsCitation({ sourceId, snapshotId, blockId })
      )
        throw new AppError('请引用本体已选且允许使用的业务原文', 403);
      return json(
        res,
        200,
        await dataClient.request('/v1/org/lead', {
          ...store.directoryScope(ontologyId),
          bookId,
          projectId,
          activityObjectId,
          sourceId,
          snapshotId,
          blockId,
          quote,
          note,
        })
      );
    }
    if (req.method === 'GET' && url.pathname === '/api/ontology/duty-options') {
      const claim = store.snapshot.records.find(
        r => r.id === url.searchParams.get('id') && r.kind === 'claim' && r.ontologyId === ontology
      );
      if (!claim || organizationHistoryFor(store.organizationBooks(ontology), claim))
        throw new AppError('请在当前本体选择一条业务知识', 404);
      const scope = { ...store.directoryScope(ontology), ...claimDirectoryScope(claim) };
      return json(
        res,
        200,
        await dataClient.request('/v1/org/options', {
          ...scope,
          activeOn: url.searchParams.get('activeOn') || undefined,
          query: url.searchParams.get('q') || '',
          offset: url.searchParams.get('offset'),
          ...(url.searchParams.get('selected') === '1'
            ? { selected: claim.organizationRefs || [] }
            : {}),
        })
      );
    }
    if (req.method === 'GET' && url.pathname === '/api/ontology/materials')
      return json(
        res,
        200,
        await extraction.catalog({ ...Object.fromEntries(url.searchParams), ontologyId: ontology })
      );
    if (req.method === 'POST' && url.pathname === '/api/ontology/materials/resolve') {
      const input = await body(req);
      if (
        !Array.isArray(input?.ids) ||
        input.ids.length > 1000 ||
        input.ids.some(id => typeof id !== 'string')
      )
        throw new AppError('每次最多可核对 1000 条资料记录');
      return json(
        res,
        200,
        await extraction.catalog({
          ontologyId: ontology,
          records: true,
          ids: input.ids,
          limit: 100,
        })
      );
    }
    if (req.method === 'GET' && url.pathname === '/api/ontology/scope')
      return json(res, 200, {
        generation: store.publication().generation,
        items: store.data.sources().map(({ id, title, kind }) => ({
          id,
          title,
          kind,
          selected: store.hasSource(ontology, id) && !store.getSource(id, ontology).archiveOnly,
        })),
      });
    if (req.method === 'POST' && url.pathname === '/api/ontology/reset') {
      const input = await body(req);
      if (input.expectedGeneration !== store.publication().generation)
        throw new AppError('内容已更新，请重新核对', 409);
      const backup = await createBackup(store);
      return json(
        res,
        200,
        store.mutate(
          { ...input, action: 'resetOntology' },
          { actor: 'human', resetAuthorized: true, backupId: backup.id }
        )
      );
    }
    if (req.method === 'GET' && url.pathname === '/api/workspace/knowledge-options') {
      const records = store.snapshot.records
        .filter(r => r.kind === 'claim' && r.ontologyId === ontology)
        .map(({ id, kind, ontologyId, name, text, claimType }) => ({
          id,
          kind,
          ontologyId,
          name,
          text,
          claimType,
        }));
      return json(res, 200, { publication: store.publication(), records });
    }
    if (req.method === 'GET' && url.pathname === '/api/session')
      return json(res, 200, { session: nonce });
    if (req.method === 'GET' && url.pathname === '/api/workspace/revision') {
      const section = url.searchParams.get('section') || null;
      return json(res, 200, {
        revision: workspaceRevision(section),
        hasActiveRuns: activeWorkspaceRuns(ontology),
      });
    }
    if (req.method === 'GET' && url.pathname === '/api/workspace/pending') {
      const review = currentReview(ontology);
      const etag = `W/"${sha(canonical([ontology, review.revision, review.count])).slice(0, 24)}"`;
      if (checkNotModified(req, res, etag, { 'Cache-Control': 'private, no-cache' })) return;
      return json(
        res,
        200,
        { pendingCount: review.count },
        { cacheControl: 'private, no-cache', etag }
      );
    }
    if (req.method === 'GET' && url.pathname === '/api/workspace') {
      const section = url.searchParams.get('section');
      if (!['guide', 'knowledge', 'graph', 'review', 'structure'].includes(section))
        throw new AppError('页面类别无效');
      const selectedId = url.searchParams.get('id') || '';
      const slim = url.searchParams.get('slim') === '1' || url.searchParams.get('slim') === 'true';
      const hasLimit = url.searchParams.has('limit');
      const queryOptions =
        section === 'knowledge' && (slim || hasLimit)
          ? {
              slim: true,
              limit: url.searchParams.get('limit'),
              offset: url.searchParams.get('offset'),
              kind: url.searchParams.get('kind') || 'all',
              claimType: url.searchParams.get('claimType') || 'all',
              claimStatus: url.searchParams.get('claimStatus') || 'all',
              q: url.searchParams.get('q') || '',
              objectId: url.searchParams.get('objectId') || '',
              topicSection: url.searchParams.get('topicSection') || '',
              topic: url.searchParams.get('topic') || '',
              mode: url.searchParams.get('mode') || 'both',
            }
          : section === 'graph' && slim
            ? { slim: true }
            : {};
      const queryKey = Object.keys(queryOptions).length
        ? sha(canonical(queryOptions)).slice(0, 16)
        : '';
      const revision = workspaceRevision(section);
      const hasActiveRuns = activeWorkspaceRuns(ontology);
      const etag = `W/"${sha(canonical([ontology, section, selectedId, queryKey, revision, hasActiveRuns, nonce.slice(0, 12)])).slice(0, 32)}"`;
      return await sendWorkspaceMemo(req, res, {
        key: `${ontology}:${section}:${selectedId}:${queryKey}`,
        etag,
        compute: async () => {
          const review = section === 'review' ? currentReview(ontology) : null;
          const value = store.workspacePage(
            ontology,
            section,
            review?.value,
            selectedId,
            queryOptions
          );
          let teamScopes = [],
            organizationError = null;
          const needsTeams =
            section === 'graph' ||
            (section === 'knowledge' &&
              value.claims.some(c => c.usable && c.organizationRefs?.length));
          if (needsTeams && store.organizationBooks(ontology).length) {
            try {
              teamScopes = (
                await dataClient.request('/v1/org/graph', {
                  ...organizationGraphInput(value, ontology, store.directoryScope(ontology)),
                  citedOnly: section === 'knowledge',
                })
              ).scopes;
            } catch {
              organizationError = '名册暂时无法读取，请刷新重试。';
            }
          }
          // Knowledge records carry the saved text and citations once. Claims add only their current assessment.
          if (section === 'graph' || section === 'knowledge') {
            value.claims = value.claims.map(
              ({
                id,
                effectiveState,
                applicability,
                usable,
                pendingReview,
                answerPolicy,
                limitations,
                organizationHistory,
              }) => ({
                id,
                effectiveState,
                applicability,
                usable,
                pendingReview,
                answerPolicy,
                limitations,
                organizationHistory,
              })
            );
            value.claimAssessments = true;
          }
          return {
            ...value,
            teamScopes,
            organizationError,
            agent: agent.repo.definition(),
            pendingCount: review?.count,
            hasActiveRuns,
            revision,
            session: nonce,
          };
        },
      });
    }
    if (req.method === 'GET' && url.pathname === '/api/bootstrap') {
      const books = store.organizationBooks(ontology);
      const data = store.bootstrap(ontology);
      let teamScopes = [],
        organizationError = null;
      if (books.length) {
        try {
          teamScopes = (
            await dataClient.request(
              '/v1/org/graph',
              organizationGraphInput(data, ontology, store.directoryScope(ontology))
            )
          ).scopes;
        } catch {
          organizationError = '名册暂时无法读取，请刷新重试。';
        }
      }
      return json(res, 200, {
        ...data,
        teamScopes,
        organizationError,
        materialConnection: {
          transport: 'http',
          cursor: materialMirror.state.manifest?.cursor,
          error: sources.lastError,
        },
        agent: agent.repo.definition(),
        runs: agent.repo.listRuns({ ontologyId: ontology }).map(runListItem),
        replays: agent.repo.listReplays(ontology),
        projectRuns: projects.recentRuns(),
        session: nonce,
      });
    }
    if (req.method === 'GET' && url.pathname === '/api/explorations')
      return json(
        res,
        200,
        url.searchParams.has('id')
          ? explorations.get(ontology, url.searchParams.get('id'))
          : explorations.list(ontology)
      );
    if (req.method === 'POST' && url.pathname === '/api/explorations')
      return json(res, 200, explorations.save(ontology, await body(req)));
    if (req.method === 'POST' && url.pathname === '/api/explorations/remove')
      return json(res, 200, explorations.remove(ontology, await body(req)));
    if (req.method === 'GET' && url.pathname === '/api/people')
      return json(
        res,
        200,
        store.snapshot.records.filter(r => r.kind === 'person')
      );
    if (req.method === 'GET' && url.pathname === '/api/shared-people')
      return json(
        res,
        200,
        await dataClient.request(
          '/v1/people?' +
            new URLSearchParams({
              q: url.searchParams.get('q') || '',
              offset: url.searchParams.get('offset') || '0',
              limit: 50,
            })
        )
      );
    if (req.method === 'POST' && url.pathname === '/api/people/link') {
      const input = await body(req),
        value = await dataClient.request('/v1/person?id=' + encodeURIComponent(input.id));
      const result = sources.projectPeople([value.person], {
        ontologyId: input.ontologyId,
        personIds: [value.person.id],
      });
      return json(res, 200, { ...result, personId: value.person.id });
    }
    if (req.method === 'GET' && url.pathname === '/api/people/usage') {
      const person = store.snapshot.records.find(
        record => record.id === url.searchParams.get('id') && record.kind === 'person'
      );
      return json(res, 200, {
        items: (person?.ontologyIds || []).map(id => ({
          id,
          name: store.snapshot.records.find(record => record.id === id)?.name || id,
          personId: person.mergedInto || person.id,
        })),
      });
    }
    if (req.method === 'GET' && url.pathname === '/api/search')
      return json(
        res,
        200,
        store.search(ontology, (url.searchParams.get('q') || '').slice(0, 300))
      );
    if (req.method === 'GET' && url.pathname === '/api/media') {
      const source = store.getSource(url.searchParams.get('source'));
      if (!source) throw new AppError('来源不存在', 404);
      const snapshotId = url.searchParams.get('snapshot') || source.snapshotId;
      const snap = materialMirror.readableSnapshot(source.id, snapshotId);
      const asset = url.searchParams.get('asset');
      const media = snap.media?.find(m => m.asset === asset);
      if (!media || !/^([a-f0-9]{64})\.(png|jpg|webp|gif)$/.test(asset))
        throw new AppError('图片不存在', 404);
      const file = await materialMirror.asset(
        source.id,
        url.searchParams.get('snapshot') || source.snapshotId,
        asset
      );
      res.writeHead(200, {
        'Content-Type': file.mime || media.mime,
        'Cache-Control': teamConfig ? 'private, no-store' : 'private, max-age=31536000, immutable',
      });
      return res.end(file.bytes);
    }
    if (req.method === 'GET' && url.pathname === '/api/source/attachment') {
      const source = store.getSource(url.searchParams.get('source'));
      if (!source) throw new AppError('来源不存在', 404);
      const snapshotId = url.searchParams.get('snapshot') || source.snapshotId;
      const snapshot = materialMirror.readableSnapshot(source.id, snapshotId);
      const item = snapshot.attachments?.find(a => a.asset === url.searchParams.get('asset'));
      if (!item || !/^([a-f0-9]{64})\.bin$/.test(item.asset)) throw new AppError('附件不存在', 404);
      const file = await materialMirror.asset(source.id, snapshotId, item.asset);
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(item.name || 'attachment')}`,
        'Cache-Control': teamConfig ? 'private, no-store' : 'private, max-age=31536000, immutable',
      });
      return res.end(file.bytes);
    }
    if (req.method === 'GET' && url.pathname === '/api/source') {
      const source = store.getSource(url.searchParams.get('id'), ontology);
      if (!source || !store.hasSource(ontology, source.id)) throw new AppError('来源不存在', 404);
      const snapshotId = url.searchParams.get('snapshot') || null;
      if (!snapshotId && !source.snapshotId)
        return json(res, 200, { source, blocks: [], media: [], comments: [] });
      const data = ontologySourceContent(store, source, snapshotId);
      const q = (url.searchParams.get('q') || '').toLowerCase(),
        bid = url.searchParams.get('block'),
        section = url.searchParams.get('section') || 'body';
      const blockIndex = bid ? data.blocks.findIndex(block => block.id === bid) : -1;
      const list =
        section === 'images'
          ? data.media || []
          : section === 'attachments'
            ? data.attachments || []
            : section === 'comments'
              ? data.comments || []
              : bid
                ? blockIndex < 0
                  ? []
                  : data.blocks.slice(Math.max(0, blockIndex - 2), blockIndex + 3)
                : data.blocks.filter(
                    b =>
                      (q || !['comment', 'image-ocr'].includes(b.type)) &&
                      (!q || b.text.toLowerCase().includes(q))
                  );
      const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0),
        limit = 100;
      const all = list.slice(offset, offset + limit);
      return json(res, 200, {
        source: {
          ...source,
          ...data.source,
          id: source.id,
          ontologyId: ontology,
          ontologyIds: source.ontologyIds,
          snapshotId: data.source.snapshotId,
        },
        blocks:
          section === 'body'
            ? all.map(b => ({
                ...b,
                columnLabels:
                  b.type === 'sheet-row' && b.row !== 1
                    ? data.blocks.find(
                        x =>
                          x.sheet === b.sheet &&
                          x.token === b.token &&
                          x.row === 1 &&
                          (x.columnStart || 1) === (b.columnStart || 1)
                      )?.cells
                    : undefined,
                url: store.blockUrl(source, b),
              }))
            : [],
        media:
          section === 'images'
            ? all
            : section === 'comments'
              ? (data.media || []).filter(m => all.some(t => t.comment_id === m.commentId))
              : [],
        comments: section === 'comments' ? all : [],
        attachments: section === 'attachments' ? all : [],
        total: list.length,
        offset,
        hasMore: offset + limit < list.length,
      });
    }
    if (req.method === 'GET' && url.pathname === '/api/history')
      return json(res, 200, store.history(url.searchParams.get('id')));
    if (req.method === 'POST' && url.pathname === '/api/ontology/publication-policy') {
      const input = await body(req);
      const policy = publisher.configure(
        input.ontologyId,
        input.enabled,
        input.expectedGeneration,
        input.overviewEnabled
      );
      reviewPages.delete(input.ontologyId);
      if (automatic) setImmediate(() => publisher.tick());
      return json(res, 200, policy);
    }
    if (req.method === 'GET' && url.pathname === '/api/ontology/publication-policy')
      return json(
        res,
        200,
        store.publicationPolicy(ontology) || { enabled: 0, overviewEnabled: false }
      );
    if (req.method === 'POST' && url.pathname === '/api/command') {
      const input = await body(req),
        result = store.mutate(input, { actor: 'human' });
      if (input.action === 'amendProposal') {
        const p = store.db
          .prepare('SELECT payload FROM proposals WHERE id=?')
          .get(input.proposalId);
        const runId = p && JSON.parse(p.payload).runId;
        if (runId) {
          const run = agent.repo.getRun(runId);
          if (
            !run.revokedMaterial &&
            !run.archivedAt &&
            !run.legacy &&
            !['reading', 'running', 'queued', 'stopped', 'interrupted'].includes(run.status)
          ) {
            agent.repo.updateRun(run.id, {
              status: 'queued',
              reviewReady: true,
              attempt: run.attempt + 1,
              queuedAt: new Date().toISOString(),
              phase: '修订已保存，等待独立复审',
            });
            queueMicrotask(() => agent.pump());
          }
        }
      }
      return json(res, 200, result);
    }
    if (req.method === 'GET' && url.pathname === '/api/session')
      return json(res, 200, { session: nonce });
    if (req.method === 'POST' && url.pathname === '/api/proposals/archive-stale') {
      const input = await body(req);
      const target = input.ontologyId || ontology;
      const result = store.archiveStaleProposals(target, input);
      reviewPages.delete(target);
      return json(res, 200, result);
    }
    if (req.method === 'POST' && url.pathname === '/api/proposals/refresh-bases') {
      const input = await body(req);
      const target = input.ontologyId || ontology;
      const result = store.refreshProposalBases(target, input.proposalId);
      reviewPages.delete(target);
      if (automatic) setImmediate(() => publisher.tick());
      return json(res, 200, result);
    }
    if (req.method === 'POST' && url.pathname === '/api/proposals')
      return json(res, 201, store.submitContribution(await body(req)));
    if (req.method === 'GET' && url.pathname === '/api/agent/models')
      return json(res, 200, agentModels.settings());
    if (req.method === 'GET' && url.pathname === '/api/agent/models/catalog')
      return json(
        res,
        200,
        await agentModels.catalog({ refresh: url.searchParams.get('refresh') === '1' })
      );
    if (req.method === 'POST' && url.pathname === '/api/agent/models/defaults')
      return json(res, 200, await agentModels.saveDefaults(await body(req)));
    if (req.method === 'POST' && url.pathname === '/api/agent/models/overrides')
      return json(res, 200, await agentModels.saveOverrides(await body(req)));
    if (req.method === 'GET' && url.pathname === '/api/agents')
      return json(res, 200, {
        agents: agent.repo.listAgents(),
        defaults: agent.repo.modelDefaults(),
        ontologies: store.snapshot.records.filter(record => record.kind === 'ontology'),
        publicationPolicies: publicationPoliciesList(),
      });
    if (req.method === 'POST' && url.pathname === '/api/agents/save') {
      const payload = await body(req);
      const { publicationPolicies, ...agentInput } = payload || {};
      const saved = await agentModels.saveAgent(agentInput);
      if (Array.isArray(publicationPolicies) && publicationPolicies.length) {
        let changed = false;
        for (const item of publicationPolicies) {
          if (!item || typeof item.ontologyId !== 'string') continue;
          const currentPolicy = store.publicationPolicy(item.ontologyId) || {
            enabled: 0,
            overviewEnabled: false,
          };
          const nextEnabled = Boolean(item.enabled);
          if (Boolean(currentPolicy.enabled) === nextEnabled) continue;
          publisher.configure(
            item.ontologyId,
            nextEnabled,
            store.publication().generation,
            Boolean(currentPolicy.overviewEnabled)
          );
          reviewPages.delete(item.ontologyId);
          changed = true;
        }
        if (changed && automatic) setImmediate(() => publisher.tick());
      }
      return json(res, 200, { ...saved, publicationPolicies: publicationPoliciesList() });
    }
    if (req.method === 'GET' && url.pathname === '/api/agent/batches')
      return json(
        res,
        200,
        batchIndex(url.searchParams.get('ontology'), Object.fromEntries(url.searchParams))
      );
    if (req.method === 'GET' && url.pathname === '/api/agent/batch')
      return json(res, 200, batchHistory(agent.repo.getBatch(url.searchParams.get('id'))));
    if (req.method === 'POST' && url.pathname === '/api/agent/batch/control') {
      const input = await body(req);
      return json(res, 200, batchHistory(await orchestrator.controlBatch(input.id, input)));
    }
    if (req.method === 'POST' && url.pathname === '/api/materials/sync/step2') {
      const input = await body(req);
      if (input.action === 'launch' && !materialConsumption)
        throw new AppError('资料阶段尚未完成验收，本体生成暂未开启', 409);
      return json(res, 200, await orchestrator.controlFollowUp(input));
    }
    if (req.method === 'GET' && url.pathname === '/api/agent')
      return json(res, 200, {
        definition: agent.repo.definition(),
        ontologies: store.snapshot.records.filter(r => r.kind === 'ontology'),
        sources: store.snapshot.records
          .filter(r => r.kind === 'ontology')
          .flatMap(o => store.sources(o.id))
          .map(({ id, title, ontologyId }) => ({ id, title, ontologyId })),
        runs: agent.repo
          .listRuns({
            ontologyId: url.searchParams.get('ontology'),
            before: url.searchParams.get('before'),
          })
          .map(runListItem),
      });
    if (req.method === 'GET' && url.pathname === '/api/agent/workspace') {
      const deferPending =
        url.searchParams.get('deferPending') === '1' ||
        url.searchParams.get('deferPending') === 'true';
      const records = deferPending
        ? store.snapshot.records
            .filter(r => r.kind === 'ontology')
            .map(({ id, kind, name, overview }) => ({
              id,
              kind,
              name,
              ...(id === ontology ? { overview } : {}),
            }))
        : store.snapshot.records
            .filter(r => r.kind === 'ontology' || inOntology(r, ontology))
            .map(({ id, kind, name, overview }) =>
              kind === 'ontology'
                ? { id, kind, name, ...(id === ontology ? { overview } : {}) }
                : { id, kind }
            );
      const reviewState = deferPending ? null : currentReview(ontology);
      const rawPolicy = store.publicationPolicy(ontology) || { enabled: 0, overviewEnabled: false };
      return json(res, 200, {
        records,
        publication: store.publication(),
        publicationPolicy: {
          ontologyId: ontology,
          enabled: Boolean(rawPolicy.enabled),
          overviewEnabled: Boolean(rawPolicy.overviewEnabled),
          error: rawPolicy.error || null,
        },
        publicationPolicies: publicationPoliciesList(),
        pendingCount: reviewState ? reviewState.count : null,
        pendingDeferred: deferPending,
        agentWorkspace: true,
        agents: agent.repo.listAgents(),
        hasActiveRuns: activeWorkspaceRuns(ontology),
        revision: workspaceRevision(),
        agent: agent.repo.definition(),
        projectRuns: projects.recentRuns(),
        session: nonce,
      });
    }
    if (req.method === 'GET' && url.pathname === '/api/agent/history')
      return json(res, 200, historyIndex(agent.repo, ontology));
    if (req.method === 'POST' && url.pathname === '/api/agent/questions/answer')
      return json(res, 200, answerGroup(agent, await body(req)));
    if (req.method === 'GET' && url.pathname === '/api/agent/run') {
      const id = url.searchParams.get('id');
      if (id?.startsWith('replay-')) {
        const row = agent.repo.getReplay(id);
        return json(res, 200, { ...row, history: replayHistory(row) });
      }
      const run = agent.repo.getRun(id);
      if (url.searchParams.get('presentation') === 'history') {
        const changes = publishedRunChanges(store.db, run);
        const history = detailHistory(agent.repo, run, {
          phase: displayRunPhase(run, changes),
          changes,
          tokenUsage: agent.repo.tokens.summary(run),
        });
        const allIssues = actionableIssues(run.ontologyId);
        const runIssues = [
          ...allIssues.decisions.filter(d => d.runIds.includes(id)),
          ...allIssues.publishables.filter(p => p.runId === id),
          ...allIssues.systems.filter(s => s.runId === id),
        ];
        return json(res, 200, {
          id,
          batchId: run.batchId,
          hasOpenQuestions: runIssues.some(i => i.type === 'decision'),
          issues: runIssues,
          status: run.status,
          taskType: run.taskType,
          error: run.error,
          maintenanceState: run.maintenanceState || null,
          knowledgeTargets: run.knowledgeTargets?.map(({ id, name }) => ({ id, name })),
          reviewWait: agent.reviewWait(run),
          reviewProgress: reviewProgress(run),
          gaps: run.gaps,
          unarchivedNotes: (run.gaps || [])
            .map(gap => (typeof gap === 'string' ? gap : gap?.description || gap?.reason))
            .filter(Boolean),
          history,
        });
      }
      const summary = runSummary(run, true);
      return json(res, 200, {
        ...summary,
        history: detailHistory(agent.repo, run, summary),
        definition: run.definition,
        method: run.method ? { ...run.method, prompt: undefined } : null,
        sourceVersions: run.sourceVersions,
        messages: agent.repo.messages(run.id),
        events: agent.repo.events(run.id, url.searchParams.get('after')),
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/agent/replays')
      return json(res, 200, agent.repo.saveReplay(await body(req)));
    if (req.method === 'POST' && url.pathname === '/api/agent/config')
      return json(res, 200, await agentModels.saveDefinition(await body(req)));
    if (req.method === 'POST' && url.pathname === '/api/agent/run') {
      if (!materialConsumption) throw new AppError('资料阶段尚未完成验收，本体生成暂未开启', 409);
      const input = await body(req);
      if (input.materialManifest) throw new AppError('冻结资料只能由服务创建', 403);
      if (input.materialSelection) {
        const { firstRun, batchId, batch } = await orchestrator.createManualBatch(input);
        return json(res, 202, {
          ...runSummary(firstRun),
          batchId,
          batch: batch ? batchHistory(batch) : null,
        });
      }
      await sources.synchronize();
      return json(res, 202, runSummary(agent.create(input)));
    }
    if (req.method === 'POST' && url.pathname === '/api/agent/control') {
      const data = await body(req);
      return json(res, 200, runSummary(await agent.control(data.id, data)));
    }
    if (req.method === 'POST' && url.pathname === '/api/sources') {
      const source = await sources.register(await body(req));
      if (safeSourceUrl(source.url) && !source.collection) {
        const job = await sources.start(source.id);
        return json(res, 202, { source, jobId: job.jobId });
      }
      return json(res, 201, source);
    }
    if (
      req.method === 'POST' &&
      ['/api/sources/supplement', '/api/sources/refresh'].includes(url.pathname)
    ) {
      const data = await body(req),
        source = store.getSource(data.id);
      if (!source || !store.hasSource(data.ontologyId, source.id))
        throw new AppError('来源不存在', 404);
      const job = await sources.start(source.id, {
        supplement: url.pathname.endsWith('supplement'),
      });
      return json(res, 202, { jobId: job.jobId });
    }
    const files = WORKBENCH_STATIC_ASSETS;
    if (req.method === 'GET' && url.pathname === '/materials') {
      res.writeHead(302, { Location: '/materials/' });
      return res.end();
    }
    const sharedModule = browserModuleFile(url.pathname);
    if (req.method === 'GET' && (sharedModule || Object.hasOwn(files, url.pathname))) {
      if (url.pathname === '/access/worker.mjs') res.setHeader('Service-Worker-Allowed', '/');
      const [name, type] = sharedModule ? [sharedModule, 'text/javascript'] : files[url.pathname];
      return sendStaticAsset(req, res, sharedModule ? name : join('public', name), type);
    }
    throw new AppError('页面不存在', 404);
  } catch (e) {
    json(res, e.status || 500, { error: e.status ? e.message : '操作未完成，请稍后重试' });
    if (!e.status) console.error('request failed', e.name);
  }
});
server.keepAliveTimeout = 120_000;
server.headersTimeout = 125_000;
server.listen(port, '127.0.0.1', () => {
  const bound = server.address().port;
  console.log(`陆离工作台 http://127.0.0.1:${bound}`);
  process.send?.({ port: bound });
});
async function stop() {
  if (stopping) return;
  stopping = true;
  access.close();
  server.close();
  if (materialTimer) clearTimeout(materialTimer);
  clearInterval(removalTimer);
  clearTimeout(publicationTimer);
  clearInterval(rosterTimer);
  await rosterAgent.close();
  await materialOrganizer.close();
  await removals.queue;
  await projectWorker.close();
  await agent.close();
  await sources.close();
  store.close();
  await ownedData?.close();
  process.exit(0);
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
process.on('disconnect', stop);
