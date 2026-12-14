import { activityObject, organizationReading } from '../../people/organization-graph.mjs';
import {
  organizationBooksFor,
  organizationPolicy,
  businessStructure,
  directoryClaimKind,
  directoryOwnsOrganization,
  directoryBooks,
  claimDirectoryScope,
  inDutyPeriod,
  changedCurrentDuties,
} from '../../people/organization-scope.mjs';
import { findingSources, questionGroups, pendingBusinessCount } from './review-questions.mjs';
import {
  publicationTopics,
  reviewWork,
  proposalHash,
  mergeReviewedRecord,
  incompatibleCandidateIds,
  closedSelection,
  recordReviewProofs,
  approvedRecords,
  withSavedProofs,
} from '../agents/agent-review-flow.mjs';
import { MaterialRelations } from './material-relations.mjs';
import {
  manualOntology,
  setOntologySources,
  resetOntology,
  assessedClaims,
  pendingClaimDrafts,
  ontologyContext,
} from './ontology-governance.mjs';
import { randomUUID } from 'node:crypto';
import { Store, AppError, sha, canonical } from './store.mjs';
import { KNOWLEDGE_TYPES } from './knowledge-schema.mjs';
import {
  SCHEMA_VERSION,
  BUILTIN_TYPES,
  SYSTEM_KINDS,
  validateRecord,
  validId,
  validDate,
  dateInZone,
  plain,
  registry,
  inOntology,
  effectiveClaims,
  recordRefs,
  currentKnowledgeRecord,
  adoptionPolicy,
  compareContexts,
  linkedGroups,
  boundedPage,
} from './knowledge-model.mjs';
import {
  compareSnapshots,
  locateQuote,
  contextOf,
  PARSER_VERSION,
} from '../../materials/store/source-diff.mjs';
import { citationText, dictionaryBlock } from '../../shared/dictionary-evidence.mjs';
import { readingReferences, documentFragments, recordHash } from './reading-context.mjs';
import { checkTopicCoverage, topicAuditHash } from './overview-topics.mjs';
import { publishedTopicCatalog, recordTopicIndex } from './published-topic-catalog.mjs';
import { findTopics, matchingTopicIds } from './overview-catalog.mjs';
import {
  overviewInventory,
  questionPassages,
  checkQuestionCoverage,
  changedOverview,
} from './overview-questions.mjs';
import { documentHeadings } from '../../shared/markdown-structure.mjs';
import { guideReferenceIds } from './guide-markdown.mjs';
import { guideStillCurrent, scopeEnabled, scopeTrigger } from './business-scope.mjs';

const now = () => new Date().toISOString();
const hash = record => (record ? sha(canonical(record)) : null);
const fail = (message, status = 400) => {
  throw new AppError(message, status);
};
const unique = values => [...new Map(values.map(value => [canonical(value), value])).values()];
const replace = (records, values) =>
  records.filter(record => !values.some(value => value.id === record.id)).concat(values);
const candidateRefs = r => [
  r.id,
  ...recordRefs(r),
  ...(r.kind === 'ontology' && r.overview
    ? [
        ...readingReferences(r.overview).records,
        ...(r.overviewQuestions || []).flatMap(g => g.claimIds),
      ]
    : []),
];
const projectIndexFields = ['sourceIds', 'objectIds', 'evidence'];
const projectRevisionFields = new Set([
  ...projectIndexFields,
  'version',
  'updatedAt',
  'provenance',
  'runId',
  'baseHash',
  'expectedHash',
]);
function onlyAppendedProjectReferences(previous, current) {
  if (previous?.kind !== 'project' || current.kind !== 'project') return false;
  const scope = record =>
    Object.fromEntries(Object.entries(record).filter(([key]) => !projectRevisionFields.has(key)));
  if (canonical(scope(previous)) !== canonical(scope(current))) return false;
  return projectIndexFields.every(key => {
    const before = previous[key] ?? [],
      after = current[key] ?? [];
    return (
      Array.isArray(before) &&
      Array.isArray(after) &&
      before.length <= after.length &&
      before.every((value, index) => canonical(value) === canonical(after[index]))
    );
  });
}
const forbidden = [
  'overviewMeta',
  'updatedAt',
  'createdAt',
  'confirmedAt',
  'confirmedBy',
  'confirmation',
  'confirmationHistory',
  'guideHumanModified',
  'provenance',
  'runId',
  'version',
  'lastCheckedAt',
  'identityStatus',
  'identityVerification',
  'reviewedBy',
  'deletedAt',
  'deletionReason',
];

/** All authoritative edits, including agent edits, enter mutate with a server-owned actor. */
export class KnowledgeStore extends Store {
  #historyCacheGeneration = null;
  #historyCache = new Map();

  #generationHistoryCache() {
    const generation = this.publication().generation;
    if (this.#historyCacheGeneration !== generation) {
      this.#historyCacheGeneration = generation;
      this.#historyCache = new Map();
    }
    return this.#historyCache;
  }

  constructor(root, { resetLegacy = false, ...options } = {}) {
    super(root, options);
    this.materialRelations = new MaterialRelations(this);
    this.sharedIdentities = options.sharedIdentities === true;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS reviewed_publication(ontology TEXT PRIMARY KEY,epoch INTEGER NOT NULL,enabled INTEGER NOT NULL,dirty INTEGER NOT NULL DEFAULT 0,scheduled INTEGER NOT NULL DEFAULT 0,overview_run TEXT,error TEXT);
      CREATE TABLE IF NOT EXISTS overview_topic_indexes(ontology TEXT NOT NULL,epoch INTEGER NOT NULL,id TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(ontology,epoch,id));
      CREATE TABLE IF NOT EXISTS contributions(id TEXT PRIMARY KEY,ontology TEXT NOT NULL,kind TEXT NOT NULL,state TEXT NOT NULL,payload TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS maintenance_notices(id INTEGER PRIMARY KEY,ontology TEXT NOT NULL,kind TEXT NOT NULL,text TEXT NOT NULL,payload TEXT NOT NULL,created_at TEXT NOT NULL,read_at TEXT);
      CREATE TABLE IF NOT EXISTS evidence_checks(id INTEGER PRIMARY KEY,record_id TEXT NOT NULL,source_id TEXT NOT NULL,snapshot_id TEXT,kind TEXT NOT NULL,payload TEXT NOT NULL,checked_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS evidence_checks_record ON evidence_checks(record_id,checked_at);
    `);
    const policyFields = new Set(
      this.db
        .prepare('PRAGMA table_info(reviewed_publication)')
        .all()
        .map(row => row.name)
    );
    if (!policyFields.has('overview_enabled'))
      this.db.exec('ALTER TABLE reviewed_publication ADD COLUMN overview_enabled INTEGER');
    if (!policyFields.has('covered'))
      this.db.exec(
        'ALTER TABLE reviewed_publication ADD COLUMN covered INTEGER NOT NULL DEFAULT 0'
      );
    const reminders = this.db
      .prepare(
        `SELECT id FROM contributions WHERE state='pending' AND kind='information'
      AND id GLOB 'recheck-*' AND length(id)=40 AND substr(id,9) NOT GLOB '*[^0-9a-f]*'
      AND json_extract(payload,'$.submitted.submittedBy')='定期维护'`
      )
      .all();
    if (reminders.length) {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const retire = this.db.prepare(
          "UPDATE contributions SET state='archived',updated_at=? WHERE id=? AND state='pending'"
        );
        const finish = this.db.prepare(
          "UPDATE agent_events SET state='handled' WHERE id=? AND type='contribution' AND state='pending'"
        );
        for (const { id } of reminders) {
          retire.run(now(), id);
          finish.run('contribution-' + id);
        }
        this.db.exec('COMMIT');
      } catch (error) {
        this.db.exec('ROLLBACK');
        throw error;
      }
    }
    const marker = this.snapshot.records.find(record => record.kind === 'schema');
    if (!marker) {
      if (this.snapshot.records.length && !resetLegacy) {
        this.close();
        fail('当前是试验版数据。请使用已授权的重建选项初始化新架构', 409);
      }
      const ontologies = this.snapshot.records
        .filter(record => record.kind === 'ontology')
        .map(record => ({
          id: record.id,
          kind: 'ontology',
          name: record.name,
          body: '',
          guideRefs: [],
          provenance: 'system',
          guideHumanModified: false,
        }));
      const records = [
        {
          id: 'workbench-schema',
          kind: 'schema',
          name: '本体架构',
          body: '',
          version: SCHEMA_VERSION,
        },
        ...structuredClone(BUILTIN_TYPES).map(type => ({
          ...type,
          provenance: 'system',
          createdAt: now(),
          updatedAt: now(),
        })),
        ...ontologies,
      ];
      this.publish(records, {
        action: 'initialize-v2',
        actor: 'system',
        effects: () => {
          this.db
            .prepare("UPDATE proposals SET state='superseded',updated_at=? WHERE state='pending'")
            .run(now());
          this.db.prepare("UPDATE agent_events SET state='handled' WHERE state='pending'").run();
          if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='agent_source_states'").get())
            this.db.exec('DELETE FROM agent_source_states');
          if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='agent_runs'").get())
            for (const row of this.db.prepare('SELECT id,payload,status FROM agent_runs').all()) {
              const payload = { ...JSON.parse(row.payload), legacy: true };
              if (['queued', 'reading', 'running'].includes(row.status))
                payload.phase = '旧试验方案，已保留为历史，请新建任务';
              this.db
                .prepare('UPDATE agent_runs SET payload=?,status=? WHERE id=?')
                .run(
                  JSON.stringify(payload),
                  ['queued', 'reading', 'running'].includes(row.status) ? 'stopped' : row.status,
                  row.id
                );
            }
        },
      });
    } else if (marker.version !== SCHEMA_VERSION) {
      this.close();
      fail('当前知识架构与程序不兼容', 409);
    }
  }

  validate(record, records = this.snapshot.records) {
    validateRecord(record, records, {
      existing: this.snapshot.records.find(value => value.id === record.id),
    });
    if (!Array.isArray(record.evidence || []) || (record.evidence || []).length > 40)
      fail('每个对象最多保留 40 条直接依据');
    for (const evidence of record.evidence || []) {
      const source = this.getSource(evidence.sourceId);
      if (!source || !source.ontologyIds.some(id => inOntology(record, id)))
        fail('依据需要来自当前本体的来源');
      if (!/^[a-f0-9]{64}$/.test(evidence.snapshotId || '')) fail('依据缺少原始快照');
      const snapshot = this.readSnapshot(evidence.snapshotId);
      if (!this.snapshotBelongsTo(snapshot, source)) fail('依据与来源快照不匹配');
      if (
        Object.hasOwn(evidence, 'dictionaryEntityId') &&
        (evidence.appearanceId || evidence.imageId || evidence.mediaId)
      )
        fail('词典依据需要引用识别出处的原文块和词条编号');
      if (evidence.appearanceId) {
        const appearance = (snapshot.people || []).find(
          person => person.openId === evidence.appearanceId
        );
        const account =
          appearance?.account ||
          (snapshot.source?.identityContext && appearance
            ? { ...snapshot.source.identityContext, openId: appearance.openId }
            : null);
        const sharedMatch =
          record.sharedPersonId &&
          account &&
          record.sharedAccounts?.some(value =>
            ['tenant', 'scope', 'openId'].every(key => value[key] === account[key])
          );
        if (
          record.kind !== 'person' ||
          !appearance ||
          (!sharedMatch &&
            (record.fields.openId !== appearance.openId ||
              (!appearance.aliases?.includes(record.name) &&
                !record.aliases?.some(alias => appearance.aliases?.includes(alias)))))
        )
          fail('人员出现记录与资料中的身份或姓名不一致');
      } else if (evidence.imageId) {
        if (!(snapshot.media || []).some(image => image.id === evidence.imageId && image.asset))
          fail('图片依据不存在');
        if (!plain(evidence.description)) fail('图片依据需要说明观察到的内容');
      } else {
        const block = (snapshot.blocks || []).find(item => item.id === evidence.blockId);
        if (
          !plain(evidence.quote) ||
          !plain(citationText(dictionaryBlock(snapshot, block), evidence)).includes(
            plain(evidence.quote)
          )
        )
          fail('引用需要在指定原文位置找到，词典释义须注明该处的词条编号');
      }
    }
    if (record.kind === 'ontology' && record.overview) {
      for (const id of readingReferences(record.overview).records)
        if (!records.some(item => item.id === id && inOntology(item, record.id)))
          fail('综述引用不在当前本体');
    }
    if (record.kind === 'project')
      for (const id of record.sourceIds || [])
        if (!this.hasSource(record.ontologyId, id)) fail('项目资料需要关联同一本体');
    if (record.kind === 'claim' && record.promotionOf) {
      const original = records.find(
        value => value.id === record.promotionOf && value.kind === 'claim'
      );
      if (!original?.projectId || record.projectId || original.ontologyId !== record.ontologyId)
        fail('沉淀需要引用同一本体中的项目知识条目');
    }
  }

  checkOrganization(record, context = {}) {
    if (record.kind !== 'claim') return;
    const scopes = organizationBooksFor(
      this.organizationBooks(record.ontologyId),
      claimDirectoryScope(record)
    );
    const delegated =
      directoryOwnsOrganization(record.ontologyId) ||
      scopes.length ||
      (this.data?.state?.manifest?.organizationScopes || []).some(
        b =>
          b.ontologyId === record.ontologyId &&
          record.evidence?.some(
            e => e.sourceId === b.sourceId || b.knowledgeSourceIds?.includes(e.sourceId)
          )
      );
    if (delegated && directoryClaimKind(record))
      fail('任职和组织隶属请在人员管理中维护。业务规则可继续提炼并引用已确认的分工。', 409);
    if (record.organizationRefs === undefined) return;
    if (
      !Array.isArray(record.organizationRefs) ||
      record.organizationRefs.length > 60 ||
      record.organizationRefs.some(
        r =>
          !r ||
          !scopes.some(
            b => b.id === r.bookId && b.refs.some(v => v.id === r.id && v.version === r.version)
          )
      )
    )
      fail('分工引用不在当前授权的项目、资料或版本内', 409);
    let frozen,
      requiresRead = false,
      ledgerRunIds = [];
    if (context.actor === 'agent' && context.runId && record.organizationRefs.length) {
      const row = this.db.prepare('SELECT payload FROM agent_runs WHERE id=?').get(context.runId);
      const run = row && JSON.parse(row.payload);
      ledgerRunIds = [context.runId];
      let parentRun = null;
      if (run?.decisionParent) {
        ledgerRunIds.push(run.decisionParent);
        const parentRow = this.db
          .prepare('SELECT payload FROM agent_runs WHERE id=?')
          .get(run.decisionParent);
        parentRun = parentRow && JSON.parse(parentRow.payload);
      }
      frozen = run?.organizationBooks?.length
        ? run.organizationBooks
        : parentRun?.organizationBooks || [];
      requiresRead = Boolean(
        run?.organizationReadsRequired || parentRun?.organizationReadsRequired
      );
    }
    const hasLedger = (sourceId, snapshotId, kind, itemId) =>
      ledgerRunIds.some(runId =>
        this.db
          .prepare(
            'SELECT 1 FROM agent_read_ledger WHERE run_id=? AND source_id=? AND snapshot_id=? AND kind=? AND item_id=?'
          )
          .get(runId, sourceId, snapshotId, kind, itemId)
      );
    return record.organizationRefs.map(ref => {
      const book = scopes.find(b => b.id === ref.bookId),
        item = book.refs.find(v => v.id === ref.id && v.version === ref.version);
      const atRun = frozen
        ?.find(b => b.bookId === book.id)
        ?.refs.find(v => v.id === ref.id && v.version === ref.version);
      const retained = context.retainedRefs?.find(
        r =>
          r.bookId === ref.bookId &&
          r.id === ref.id &&
          r.version === ref.version &&
          r.teamRef?.id === ref.teamRef?.id &&
          r.teamRef?.version === ref.teamRef?.version &&
          r.bookVersion === ref.bookVersion &&
          r.activeOn === ref.activeOn
      );
      if (!retained && frozen && !atRun) fail('请引用本轮冻结的分工版本', 409);
      if (!retained && requiresRead && !hasLedger(book.id, String(item.version), 'duty', item.id))
        fail('请先用 read_organization 核对要引用的分工', 409);
      const teamRef = ref.teamRef || (frozen ? atRun?.teamRef : item.teamRef);
      const team =
        teamRef && book.groups?.find(g => g.id === teamRef.id && g.version === teamRef.version);
      if (teamRef && (item.parentId !== teamRef.id || !team))
        fail('引用的团队与分工版本不一致或已不可读', 409);
      if (
        !retained &&
        frozen &&
        ref.teamRef &&
        (!atRun.teamRef ||
          ref.teamRef.id !== atRun.teamRef.id ||
          ref.teamRef.version !== atRun.teamRef.version)
      )
        fail('请引用本轮冻结的团队版本', 409);
      const bookVersion = ref.bookVersion ?? atRun?.bookVersion;
      const covers = edition =>
        !edition ||
        edition.bookFrom == null ||
        (edition.bookFrom <= bookVersion && bookVersion <= edition.bookThrough);
      if (
        bookVersion != null &&
        (!Number.isSafeInteger(bookVersion) ||
          bookVersion < 1 ||
          bookVersion > book.version ||
          !covers(item) ||
          !covers(team) ||
          (atRun?.bookVersion && atRun.bookVersion !== bookVersion && !retained))
      )
        fail('请引用已读取的名册版本', 409);
      if (
        !retained &&
        requiresRead &&
        atRun?.bookVersion &&
        team &&
        book.type === 'project' &&
        !hasLedger(book.id, String(bookVersion), 'section', team.id)
      )
        fail(`请先用 read_organization 读完引用时的板块正文（sectionId: ${team.id}）`, 409);
      if (
        !retained &&
        requiresRead &&
        atRun?.bookVersion &&
        ref.activeOn &&
        !hasLedger(
          book.id,
          String(bookVersion),
          'dated-duty',
          JSON.stringify([item.id, ref.activeOn])
        )
      )
        fail('请先用 read_organization 按所问日期核对分工', 409);
      if (ref.activeOn && (!validDate(ref.activeOn) || !inDutyPeriod(item, ref.activeOn)))
        fail('分工在所问日期没有生效', 409);
      return {
        bookId: book.id,
        id: item.id,
        version: item.version,
        ...(teamRef ? { teamRef: { id: teamRef.id, version: teamRef.version } } : {}),
        ...(bookVersion ? { bookVersion } : {}),
        ...(ref.activeOn ? { activeOn: ref.activeOn } : {}),
      };
    });
  }
  publish(records, options = {}) {
    const ids = new Set([...(options.changedIds || []), options.recordId].filter(Boolean));
    for (const r of records)
      if (ids.has(r.id)) {
        this.checkOrganization(r);
        if (
          r.organizationUse === 'current' &&
          changedCurrentDuties(r, this.organizationBooks(r.ontologyId), dateInZone()).length
        )
          fail('当前职责已变化，请核对可用的分工后发布', 409);
      }
    return super.publish(records, options);
  }
  normalize(value, existing, context) {
    if (!value || typeof value !== 'object') fail('缺少要保存的内容');
    if (
      existing &&
      ((value.kind && existing.kind !== value.kind) ||
        (value.ontologyId && existing.ontologyId !== value.ontologyId))
    )
      fail('不能更改已有对象的类别或本体');
    const input = structuredClone(value);
    if (context.actor === 'agent')
      for (const key of [
        'constructionMode',
        'epoch',
        'resetAt',
        'sourceScopeVersion',
        'continuousFrom',
        'companyBookId',
      ])
        delete input[key];
    for (const key of forbidden) delete input[key];
    const record = currentKnowledgeRecord({ ...existing, ...input });
    if (record.kind === 'claim')
      for (const key of [
        'organizationHistory',
        'currentDutyChanged',
        'effectiveState',
        'usable',
        'answerPolicy',
        'applicability',
        'pendingReview',
        'limitations',
      ])
        delete record[key];
    if (existing && directoryOwnsOrganization(existing.ontologyId) && directoryClaimKind(existing))
      fail('历史任职和组织隶属只供查阅。请在人员管理中更新名册。', 409);
    const organizationRefs = this.checkOrganization(record, {
      ...context,
      retainedRefs: existing?.organizationRefs,
    });
    if (organizationRefs)
      record.organizationRefs = organizationRefs.map((ref, i) => {
        const original = record.organizationRefs[i];
        const unchanged = existing?.organizationRefs?.some(
          old =>
            old.bookId === ref.bookId &&
            old.id === ref.id &&
            old.version === ref.version &&
            !old.teamRef
        );
        if (unchanged && !original.teamRef)
          return { bookId: ref.bookId, id: ref.id, version: ref.version };
        return ref;
      });
    if (this.sharedIdentities && record.kind === 'person' && !context.sharedProjection)
      fail('人员身份请在共享人员管理中维护；业务知识可引用已确认的人员', 409);
    record.body ??= '';
    record.evidence ??= [];
    record.name = String(record.name || '').trim();
    record.createdAt = existing?.createdAt || now();
    record.updatedAt = now();
    record.version = (existing?.version || 0) + 1;
    record.provenance = context.actor === 'human' ? 'human' : existing?.provenance || 'agent';
    record.runId = context.runId || null;
    if (record.kind === 'ontology') {
      if (record.companyBookId && record.companyBookId !== existing?.companyBookId)
        this.checkCompanyBook(record.id, record.companyBookId);
      if (
        record.continuousFrom != null &&
        (!Number.isSafeInteger(record.continuousFrom) || record.continuousFrom < 0)
      )
        fail('持续更新需要资料中心的有效进度');
      const references = guideReferenceIds(record.body);
      if (record.guideFormat === 'inline-links' || references.length) {
        record.guideFormat = 'inline-links';
        record.guideRefs = references;
      } else record.guideRefs ??= [];
      record.guideHumanModified =
        existing?.guideHumanModified ||
        (context.actor === 'human' && record.body !== existing?.body);
      if (
        record.overview !== existing?.overview &&
        record.overviewQuestions &&
        !Object.hasOwn(value, 'overviewQuestions')
      ) {
        const passages = questionPassages(record.overview);
        record.overviewQuestions = record.overviewQuestions.filter(g => passages.has(g.question));
      }
      if (changedOverview(record, existing))
        record.overviewMeta = {
          revision: (existing?.overviewMeta?.revision || 0) + 1,
          updatedAt: now(),
          humanModified: existing?.overviewMeta?.humanModified || context.actor === 'human',
        };
      else if (existing?.overview && existing.runId && !existing.overviewMeta?.reviewRunId)
        record.overviewMeta = { ...record.overviewMeta, reviewRunId: existing.runId };
    } else if (record.kind === 'project') {
      if (record.status === 'deleted' || existing?.status === 'deleted')
        fail('已删除项目的状态只能通过删除或恢复入口处理');
      record.status ??= 'active';
      record.sourceIds ??= [];
      record.objectIds ??= [];
      record.retrospective ??= '';
    } else if (record.kind === 'claim') {
      record.text = String(record.text || record.body || '');
      record.body = record.text;
      record.claimType ??= 'fact';
      record.state ??= 'adopted';
      record.scope ??= {};
      record.projectId ||= null;
      record.supersedes ??= [];
      record.timeText ??= '';
      record.importance ??= 'normal';
    } else if (!SYSTEM_KINDS.includes(record.kind)) {
      record.fields ??= {};
      record.aliases ??= [];
      if (record.kind === 'person') {
        const changed =
          existing &&
          (record.name !== existing.name || record.fields.openId !== existing.fields?.openId);
        record.identityStatus = changed ? 'unverified' : existing?.identityStatus || 'unverified';
        if (changed) delete record.identityVerification;
      }
    }
    // Reviewed/human publication carries an audited evidence set:
    // - Human-approved reviewed publication honors explicit evidence removals (e.g. dropping obsolete snapshots/images).
    // - Automatic reviewed publication replaces older citations from the same sourceId so snapshot refreshes do not double-count past the 40-evidence cap.
    // - Direct non-reviewed writes keep additive evidence behavior so earlier citations are never silently dropped.
    if (context.reviewedEvidence === 'replace') {
      record.evidence = unique(record.evidence || []);
    } else if (context.reviewedEvidence === 'replace-same-source') {
      const incoming = record.evidence || [];
      const refreshedSources = new Set(incoming.map(ev => ev?.sourceId).filter(Boolean));
      const retained = (existing?.evidence || []).filter(
        ev => !ev?.sourceId || !refreshedSources.has(ev.sourceId)
      );
      record.evidence = unique([...retained, ...incoming]);
    } else {
      record.evidence = unique([...(existing?.evidence || []), ...(record.evidence || [])]);
    }
    return record;
  }

  verifyEvidence(record, context, { requireAll = false } = {}) {
    for (const e of record.evidence || [])
      if (this.materialRelations.edge(record.ontologyId, e.sourceId, e.snapshotId)?.active === 0)
        fail('这条材料在当前本体的关联已撤销，请重新选择依据', 409);
    if (context.actor === 'human' || ['ontology', 'project', 'type'].includes(record.kind)) return;
    if (!(record.evidence || []).length) fail('Agent 维护的对象和知识条目需要原文依据');
    if (
      context.ingestion &&
      record.kind === 'person' &&
      record.evidence.every(
        evidence =>
          evidence.appearanceId &&
          ((evidence.sourceId === context.ingestion.sourceId &&
            evidence.snapshotId === context.ingestion.snapshotId) ||
            this.snapshot.records
              .find(item => item.id === record.id)
              ?.evidence?.some(prior => canonical(prior) === canonical(evidence)))
      )
    )
      return;
    if (!context.runId) fail('自动维护需要可追溯的本体管理任务');
    const ledger = this.db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agent_read_ledger'")
      .get();
    if (!ledger) fail('尚未建立资料阅读记录');
    for (const evidence of record.evidence) {
      if (this.data.remote && !this.data.permitsCitation(evidence))
        fail('依据已被移出允许整理的范围；原引用保留，请重新核对资料范围', 409);
      if (
        !requireAll &&
        this.snapshot.records
          .find(item => item.id === record.id)
          ?.evidence?.some(prior => canonical(prior) === canonical(evidence))
      )
        continue;
      const kind = evidence.appearanceId ? 'roster' : evidence.imageId ? 'image' : 'block',
        id = evidence.appearanceId || evidence.imageId || evidence.blockId;
      const seen = this.db
        .prepare(
          'SELECT 1 FROM agent_read_ledger WHERE run_id=? AND source_id=? AND snapshot_id=? AND kind=? AND item_id=?'
        )
        .get(context.runId, evidence.sourceId, evidence.snapshotId, kind, id);
      if (!seen) fail('请先读取本次提交所引用的正文或图片');
    }
  }

  receipt(input, context) {
    if (!validId(input.operationId)) fail('请求缺少操作编号');
    const requestHash = hash({ input, actor: context.actor, runId: context.runId || null });
    const prior = this.db.prepare('SELECT * FROM operations WHERE id=?').get(input.operationId);
    if (prior && prior.request_hash !== requestHash) fail('操作编号已用于不同请求', 409);
    return {
      id: input.operationId,
      hash: requestHash,
      prior: prior ? JSON.parse(prior.result) : null,
    };
  }

  runtimeCommit(op, result, effects) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      effects?.();
      this.db
        .prepare('INSERT INTO operations VALUES(?,?,?,?)')
        .run(op.id, op.hash, JSON.stringify(result), now());
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return result;
  }

  notice(ontologyId, kind, text, payload = {}) {
    this.db
      .prepare(
        'INSERT INTO maintenance_notices(ontology,kind,text,payload,created_at) VALUES(?,?,?,?,?)'
      )
      .run(ontologyId, kind, text, JSON.stringify(payload), now());
  }

  proposal(values, input, reasons, type = 'change') {
    const ontologyId =
      input.ontologyId ||
      values.find(record => record.ontologyId)?.ontologyId ||
      values.find(record => record.ontologyIds)?.ontologyIds[0] ||
      this.snapshot.records.find(record => record.kind === 'ontology')?.id;
    if (!ontologyId) fail('待确认建议需要所属本体');
    const refs = new Set(values.flatMap(candidateRefs));
    for (const value of values)
      if (value.kind !== 'type')
        for (const type of registry(this.snapshot.records))
          if (type.typeKey === value.kind) refs.add(type.id);
    return {
      id: randomUUID(),
      type,
      ontologyId,
      title:
        input.title ||
        (values.length === 1 ? values[0].name : `确认 ${values[0].name}及其关联内容`),
      reason: unique(reasons).join('；') || input.reason || '提交人工确认',
      records: values,
      baseHashes: Object.fromEntries(
        [...refs].map(id => [id, hash(this.snapshot.records.find(record => record.id === id))])
      ),
      createdAt: now(),
      runId: input.runId || null,
      contributionId: input.contributionId || null,
    };
  }

  insertProposal(proposal) {
    this.db
      .prepare('INSERT INTO proposals VALUES(?,?,?,?,?)')
      .run(proposal.id, proposal.ontologyId, JSON.stringify(proposal), 'pending', now());
  }

  mutate(input, trusted = { actor: 'human' }) {
    const context = { ...trusted, actor: trusted.actor || 'human' };
    if (input.action === 'confirm') fail('知识复核已取消，请刷新工作台', 410);
    if (this.sharedIdentities && ['mergePeople', 'verifyIdentity'].includes(input.action))
      fail('身份核实与合并已由共享人员管理统一处理', 409);
    if (!['human', 'agent'].includes(context.actor)) fail('其他 Agent 请通过信息建议入口提交', 403);
    if (
      context.runId &&
      this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='agent_runs'").get()
    ) {
      const row = this.db
        .prepare('SELECT ontology,payload FROM agent_runs WHERE id=?')
        .get(context.runId);
      if (row) {
        const run = JSON.parse(row.payload),
          epoch = this.snapshot.records.find(r => r.id === row.ontology)?.epoch || 0;
        if (run.revokedMaterial) fail('本轮使用的材料已撤销，请重新提炼', 409);
        if (run.legacy || (run.epoch || 0) !== epoch) fail('本体已重置，旧任务不能继续写入', 409);
      }
    }
    const op = this.receipt(input, context);
    if (op.prior) return op.prior;
    if (input.expectedGeneration !== this.publication().generation)
      fail('内容已更新，请刷新后重试', 409);
    if (input.action === 'projectPeople') {
      if (!this.sharedIdentities || !context.sharedProjection)
        fail('人员投影只接受服务核对后的共享目录', 403);
      return this.projectPeople(input, context, op);
    }
    if (input.proposalRevisions && (context.actor !== 'human' || input.action !== 'batch'))
      fail('待确认建议修订只能由用户随关联对象一起更新', 403);
    if (input.action === 'resetOntology') return resetOntology(this, input, context, op);
    if (input.action === 'setOntologySources') return setOntologySources(this, input, context, op);
    if (input.action === 'setMaterialRelations')
      return this.materialRelations.change(input, context, op);
    if (input.action === 'queueOntologyTask') {
      if (context.actor !== 'human' || typeof context.queueTask !== 'function')
        fail('请使用提炼任务入口', 403);
      const result = { generation: this.publication().generation };
      return this.runtimeCommit(op, result, () => {
        if (input.materialSelection?.every(item => item.snapshotId)) {
          for (const item of input.materialSelection)
            if (!this.materialRelations.linked(input.ontologyId, item.sourceId, item.snapshotId))
              this.materialRelations.set(input.ontologyId, item.sourceId, item.snapshotId, true);
        } else
          for (const id of input.sourceIds)
            this.db
              .prepare(
                'INSERT INTO source_links VALUES(?,?,0,NULL) ON CONFLICT(ontology,source_id) DO UPDATE SET archive_only=0'
              )
              .run(input.ontologyId, id);
        const run = context.queueTask();
        result.id = run.id;
        this.notice(input.ontologyId, 'extraction-task', '用户明确选择资料并创建整理任务', {
          runId: run.id,
          sourceIds: input.sourceIds,
          selection: input.materialSelection,
        });
      });
    }
    if (
      context.actor === 'agent' &&
      input.action === 'verifyConflict' &&
      manualOntology(
        this,
        input.ontologyId ||
          this.db.prepare('SELECT ontology FROM contributions WHERE id=?').get(input.contributionId)
            ?.ontology
      )
    )
      fail('手动建设模式下请提交修订候选，由用户裁定分歧', 403);
    if (input.action === 'publishReviewed') return this.publishReviewed(input, context, op);
    if (input.action === 'review') return this.review(input, context, op);
    if (input.action === 'amendProposal') return this.amendProposal(input, context, op);
    if (['deleteProject', 'restoreProject'].includes(input.action))
      return this.projectLifecycle(input, context, op);
    if (input.action === 'verifyConflict') return this.verifyConflict(input, context, op);
    if (input.action === 'resolveConflict') return this.resolveConflict(input, context, op);
    if (input.action === 'checkSource')
      return this.checkSourcePublication(input.sourceId, {
        runId: context.runId,
        semanticAssessment: input.semanticAssessment,
        ontologyId: input.ontologyId,
        op,
      });
    if (input.action === 'mergePeople') return this.mergePeople(input, context, op);
    if (input.action === 'verifyIdentity') {
      if (context.actor !== 'human') fail('人员身份核实需要用户确认', 403);
      const existing = this.snapshot.records.find(
        record => record.id === input.recordId && record.kind === 'person' && !record.mergedInto
      );
      if (!existing || !plain(input.reason)) fail('请选择人员并说明身份核实依据');
      const record = {
        ...existing,
        identityStatus: 'confirmed',
        identityVerification: { at: now(), by: 'local-user', reason: input.reason },
        provenance: 'human',
        updatedAt: now(),
        version: (existing.version || 0) + 1,
      };
      return this.publish(replace(this.snapshot.records, [record]), {
        action: 'verify-identity',
        recordId: record.id,
        actor: 'human',
        op,
      });
    }
    let values;
    if (input.action === 'upsert') values = [input.record];
    else if (input.action === 'batch') values = input.records;
    else if (input.action === 'restore') {
      if (context.actor !== 'human') fail('恢复历史版本需要人工操作', 403);
      const version = this.version(input.recordId, input.commitId);
      values = [version.kind === 'ontology' ? { guideFormat: null, ...version } : version];
    } else if (input.action === 'promote') {
      const original = this.snapshot.records.find(
        record => record.id === input.recordId && record.kind === 'claim' && record.projectId
      );
      if (!original || original.state !== 'adopted') fail('只能沉淀已采纳的项目知识条目');
      if (!plain(input.reason)) fail('请说明可长期复用的依据');
      values = [
        {
          ...original,
          ...input.record,
          id: input.record?.id || randomUUID(),
          projectId: null,
          promotionOf: original.id,
          promotionReason: input.reason,
        },
      ];
    } else fail('未知操作');
    if (
      !Array.isArray(values) ||
      !values.length ||
      values.length > 100 ||
      new Set(values.map(value => value?.id)).size !== values.length
    )
      fail('每次提交需要 1–100 个不同对象');
    values = values.map(value => {
      const existing = this.snapshot.records.find(record => record.id === value?.id);
      if (value?.kind === 'schema') fail('系统架构不能在内容入口修改');
      if (
        input.baseHashes &&
        Object.hasOwn(input.baseHashes, value.id) &&
        input.baseHashes[value.id] !== hash(existing)
      )
        fail('对象在分析后已更新，请重新读取', 409);
      const next = this.normalize(value, existing, context);
      if (
        context.actor === 'agent' &&
        next.kind === 'ontology' &&
        manualOntology(this, next.id) &&
        next.body !== existing?.body
      )
        fail('手动建设的指南由用户维护', 403);
      if (context.actor === 'agent' && existing?.state === 'contested')
        fail('有争议的知识条目需要通过裁决入口处理');
      // Human approval is the only route out of contested/withdrawn states.
      if (
        existing?.kind === 'claim' &&
        existing.state === 'contested' &&
        next.state !== 'contested'
      )
        fail('请在分歧裁决中选择处理方式');
      this.verifyEvidence(next, context);
      return next;
    });
    const publishedIds = new Set(
      this.snapshot.records.filter(r => r.kind !== 'type').map(r => r.id)
    );
    const draftRows =
      context.actor === 'agent' && context.runId
        ? this.db
            .prepare("SELECT id,payload FROM proposals WHERE state='pending'")
            .all()
            .map(row => ({ ...JSON.parse(row.payload), id: row.id }))
            .filter(p => p.runId === context.runId)
        : [];
    const incomingIds = new Set(values.map(v => v.id));
    const incomingRefs = new Set(values.flatMap(v => recordRefs(v)));
    const mergedDrafts = [];
    for (const draft of draftRows) {
      const sameRecordId = draft.records.some(r => incomingIds.has(r.id));
      const standaloneUnpublishedObject =
        !draft.records.some(r => r.kind === 'claim') &&
        draft.records.every(r => !publishedIds.has(r.id)) &&
        draft.records.some(r => incomingRefs.has(r.id));
      if (sameRecordId || standaloneUnpublishedObject) {
        if (draft.amendments?.length) fail('建议含人工修订，请保留人工版本并单独提交其他变更', 409);
        mergedDrafts.push(draft);
        for (const r of draft.records) {
          if (!values.some(v => v.id === r.id)) values.push(r);
        }
      }
    }
    const mergedDraftIds = new Set(mergedDrafts.map(d => d.id));
    const siblingDraftRecords = draftRows
      .filter(d => !mergedDraftIds.has(d.id))
      .flatMap(d => d.records || [])
      .filter(r => r?.id && !values.some(v => v.id === r.id));
    const combined = replace(this.snapshot.records, [...siblingDraftRecords, ...values]);
    for (const value of values) this.validate(value, combined);
    if (values.some(record => record.kind === 'type'))
      for (const record of combined) this.validate(record, combined);
    const accepted = [],
      proposals = [],
      notices = [];
    for (const group of linkedGroups(values, { publishedIds })) {
      const policies = group.map(record =>
        adoptionPolicy(
          record,
          this.snapshot.records.find(old => old.id === record.id),
          { actor: context.actor, verification: input.verification }
        )
      );
      const reasons = policies.flatMap(policy => policy.review);
      if (
        input.forceReview ||
        reasons.length ||
        (context.actor === 'agent' &&
          group.some(r => manualOntology(this, r.ontologyId || r.ontologyIds?.[0] || r.id)))
      )
        proposals.push(this.proposal(group, { ...input, runId: context.runId }, reasons));
      else {
        accepted.push(...group);
        group.forEach((record, index) =>
          policies[index].notices.forEach(text =>
            notices.push({
              ontologyId: record.ontologyId || record.ontologyIds?.[0],
              text,
              recordId: record.id,
            })
          )
        );
      }
    }
    const final = replace(this.snapshot.records, accepted);
    for (const record of accepted) this.validate(record, final);
    const revisions = this.reviseProposals(input.proposalRevisions || [], accepted, final);
    const overviewSuggestions = [];
    for (const value of accepted.filter(record => record.kind === 'ontology')) {
      const prior = this.snapshot.records.find(record => record.id === value.id);
      if (!changedOverview(value, prior)) continue;
      value.overviewMeta.basis = this.overviewBasis(value.overview, final, revisions);
      if (context.actor === 'human' && prior?.overview) {
        const id = randomUUID();
        value.overviewMeta.contributionId = id;
        overviewSuggestions.push({
          id,
          ontologyId: value.id,
          kind: 'information',
          submitted: {
            targetId: value.id,
            summary: `用户已编辑综述第 ${value.overviewMeta.revision} 版。读取本体当前 overview，核对相关知识条目；仅表达调整则 no_change，事实或规则变更通过统一入口同步，有歧义保留待确认。不得覆盖人工正文。`,
            previousOverview: prior.overview,
            overviewRevision: value.overviewMeta.revision,
            submittedBy: '用户',
          },
        });
      }
    }
    const resultData = {
      revisedProposalIds: revisions.map(item => item.id),
      adoptedIds: accepted.map(record => record.id),
      proposalIds: proposals.map(proposal => proposal.id),
      notices: notices.map(item => item.text),
    };
    const effects = () => {
      for (const draft of mergedDrafts)
        this.db
          .prepare("UPDATE proposals SET state='superseded',updated_at=? WHERE id=?")
          .run(now(), draft.id);
      for (const proposal of revisions)
        this.db
          .prepare('UPDATE proposals SET payload=?,updated_at=? WHERE id=?')
          .run(JSON.stringify(proposal), now(), proposal.id);
      for (const item of overviewSuggestions) {
        this.db
          .prepare('INSERT INTO contributions VALUES(?,?,?,?,?,?,?)')
          .run(
            item.id,
            item.ontologyId,
            item.kind,
            'pending',
            JSON.stringify({ submitted: item.submitted }),
            now(),
            now()
          );
        this.db
          .prepare('INSERT INTO agent_events VALUES(?,?,?,?,?,?)')
          .run(
            `contribution-${item.id}`,
            item.ontologyId,
            'contribution',
            JSON.stringify({ contributionId: item.id }),
            'pending',
            now()
          );
      }
      proposals.forEach(proposal => this.insertProposal(proposal));
      notices.forEach(item =>
        this.notice(item.ontologyId, 'automatic', item.text, {
          recordId: item.recordId,
          runId: context.runId || null,
        })
      );
      if (input.contributionId)
        this.setContribution(input.contributionId, 'processed', { result: resultData });
    };
    if (!accepted.length)
      return this.runtimeCommit(op, { ...this.publication(), ...resultData }, effects);
    return this.publish(final, {
      action: input.action,
      recordId: accepted[0].id,
      changedIds: accepted.map(record => record.id),
      actor: context.actor,
      runId: context.runId,
      op,
      effects,
      resultData,
    });
  }

  // Shared identity is projected verbatim. Business facts remain ordinary claims.
  projectPeople(input, context, op) {
    if (!Array.isArray(input.people) || input.people.length > 1000) fail('共享人员目录无效');
    const directory = new Map(input.people.map(person => [person.id, person])),
      selected = new Set(input.personIds || []),
      ontologies = new Set(
        this.snapshot.records.filter(record => record.kind === 'ontology').map(record => record.id)
      );
    if (input.ontologyId && !ontologies.has(input.ontologyId)) fail('本体不存在');
    for (const record of this.snapshot.records.filter(
      record => record.kind === 'person' && record.sharedPersonId
    ))
      selected.add(record.id);
    const memberships = new Map();
    for (const id of selected) {
      const existing = this.snapshot.records.find(
        record => record.id === id && record.kind === 'person'
      );
      memberships.set(id, [
        ...new Set([
          ...(existing?.ontologyIds || []),
          ...(input.ontologyId && (input.personIds || []).includes(id) ? [input.ontologyId] : []),
        ]),
      ]);
    }
    for (const id of selected) {
      let person = directory.get(id),
        seen = new Set();
      while (person?.mergedInto) {
        if (seen.has(person.id)) fail('共享人员合并引用异常');
        seen.add(person.id);
        selected.add(person.mergedInto);
        memberships.set(person.mergedInto, [
          ...new Set([
            ...(memberships.get(person.mergedInto) || []),
            ...(memberships.get(id) || []),
          ]),
        ]);
        person = directory.get(person.mergedInto);
      }
    }
    const changes = [],
      merged = new Map();
    for (const id of selected) {
      const person = directory.get(id),
        existing = this.snapshot.records.find(
          record => record.id === id && record.kind === 'person'
        );
      if (!person) continue;
      if (existing?.sharedPersonVersion > person.version) continue;
      const ontologyIds = memberships.get(id) || existing?.ontologyIds || [];
      if (!ontologyIds.length) continue;
      if (
        person.id !== id ||
        !Array.isArray(person.accounts) ||
        !Array.isArray(person.aliases) ||
        !Number.isInteger(person.version)
      )
        fail('共享人员资料无效');
      const incoming = (input.appearances || [])
        .filter(item => item.personId === id)
        .map(({ sourceId, snapshotId, appearanceId }) => ({ sourceId, snapshotId, appearanceId }));
      const value = {
        id,
        kind: 'person',
        name: person.name,
        body: person.body || '',
        ontologyIds,
        aliases: person.aliases,
        fields: { openId: person.mergedInto ? '' : person.accounts[0]?.openId || '' },
        evidence: unique([...(existing?.evidence || []), ...incoming]).slice(0, 40),
        sharedPersonId: id,
        sharedPersonVersion: person.version,
        sharedAccounts: person.accounts,
        identityStatus: person.identityStatus || 'unverified',
        identityVerification: person.identityVerification || null,
        mergedInto: person.mergedInto || null,
        provenance: 'shared-directory',
        createdAt: existing?.createdAt || person.createdAt,
      };
      const compare = record =>
        Object.fromEntries(Object.keys(value).map(key => [key, record?.[key] ?? null]));
      if (canonical(compare(existing)) !== canonical(compare(value)))
        changes.push({ ...value, version: (existing?.version || 0) + 1, updatedAt: now() });
      if (person.mergedInto) {
        let target = person.mergedInto;
        const seen = new Set([id]);
        while (directory.get(target)?.mergedInto) {
          if (seen.has(target)) fail('共享人员合并引用异常');
          seen.add(target);
          target = directory.get(target).mergedInto;
        }
        merged.set(id, target);
      }
    }
    for (const record of this.snapshot.records.filter(record => record.kind === 'claim')) {
      const next = structuredClone(record);
      let changed = false;
      for (const key of ['objectId', 'personId', 'fromId', 'toId'])
        if (merged.has(next[key])) {
          next[key] = merged.get(next[key]);
          changed = true;
        }
      if (changed) changes.push(this.normalize(next, record, context));
    }
    if (!changes.length) return this.runtimeCommit(op, { ...this.publication(), projectedIds: [] });
    const combined = replace(this.snapshot.records, changes);
    for (const record of combined) this.validate(record, combined);
    return this.publish(combined, {
      action: 'shared-people',
      recordId: changes[0].id,
      changedIds: changes.map(record => record.id),
      actor: 'agent',
      op,
      resultData: {
        projectedIds: changes.filter(record => record.kind === 'person').map(record => record.id),
      },
    });
  }

  projectLifecycle(input, context, op) {
    if (context.actor !== 'human') fail('删除或恢复项目需要用户操作', 403);
    const project = this.snapshot.records.find(
      record => record.id === input.recordId && record.kind === 'project'
    );
    if (!project || !plain(input.reason)) fail('请选择项目并说明操作原因');
    const deleting = input.action === 'deleteProject';
    if (deleting === (project.status === 'deleted'))
      fail(deleting ? '项目已经删除' : '项目未删除', 409);
    // Keep a tombstone: knowledge scope and source snapshots must never cascade with workspace removal.
    const record = {
      ...project,
      status: deleting ? 'deleted' : 'archived',
      version: (project.version || 0) + 1,
      updatedAt: now(),
      provenance: 'human',
      ...(deleting ? { deletedAt: now(), deletionReason: input.reason } : {}),
    };
    this.validate(record);
    return this.publish(replace(this.snapshot.records, [record]), {
      action: input.action,
      recordId: record.id,
      actor: 'human',
      op,
    });
  }

  // Amend a pending draft, never adopt it. A human must explicitly name any reviewed dependency versions.
  amendProposal(input, context, op) {
    if (context.actor !== 'human') fail('修订待确认建议需要用户操作', 403);
    const row = this.db
      .prepare("SELECT payload FROM proposals WHERE id=? AND state='pending'")
      .get(input.proposalId);
    if (!row) fail('待确认建议已处理', 409);
    const prior = JSON.parse(row.payload);
    if (hash(prior) !== input.expectedHash) fail('待确认建议已变化，请重新读取', 409);
    if (prior.type !== 'change' || !plain(input.reason)) fail('只能修订变更建议，并需说明核对原因');
    if (
      !Array.isArray(input.records) ||
      input.records.length !== prior.records.length ||
      new Set(input.records.map(item => item.id)).size !== prior.records.length
    )
      fail('修订不能增删建议中的对象');
    if (
      input.reviewReason !== undefined &&
      (typeof input.reviewReason !== 'string' ||
        !plain(input.reviewReason) ||
        input.reviewReason.length > 12000)
    )
      fail('待确认说明格式无效');
    const projectReferenceHashes = input.projectReferenceHashes || {};
    if (typeof projectReferenceHashes !== 'object' || Array.isArray(projectReferenceHashes))
      fail('项目引用核对格式无效');
    const records = input.records.map(patch => {
      const before = prior.records.find(item => item.id === patch.id);
      if (
        !before ||
        Object.keys(patch).some(
          key => !['id', 'name', 'body', 'text', 'scopeLabel', 'objectId'].includes(key)
        )
      )
        fail('修订只能调整名称、表述或纠正项目充当事实对象');
      if (
        patch.objectId !== undefined &&
        patch.objectId !== before.objectId &&
        (before.claimType !== 'fact' ||
          this.snapshot.records.find(item => item.id === before.objectId)?.kind !== 'project')
      )
        fail('此入口只能把项目纠正为业务对象');
      const { scopeLabel, ...copy } = patch,
        next = { ...before, ...copy };
      if (scopeLabel !== undefined) {
        if (typeof scopeLabel !== 'string') fail('范围说明格式无效');
        next.scope = { ...before.scope, label: scopeLabel };
      }
      if (next.kind === 'claim') next.body = next.text;
      return next;
    });
    // Explicitly merge appended workspace links into a pending project edit. Its business change stays pending.
    for (const [id, expected] of Object.entries(projectReferenceHashes)) {
      const draft = records.find(record => record.id === id),
        current = this.snapshot.records.find(record => record.id === id);
      if (draft?.kind !== 'project' || current?.kind !== 'project' || hash(current) !== expected)
        fail('项目已变化，请重新核对', 409);
      const previous = this.history(id).find(
        ({ record }) => hash(record) === prior.baseHashes?.[id]
      )?.record;
      if (
        !onlyAppendedProjectReferences(previous, current) ||
        projectIndexFields.some(
          key => canonical(draft[key] || []) !== canonical(previous?.[key] || [])
        )
      )
        fail('只能保留项目新增引用，项目范围或原建议引用发生变化时须重新分析', 409);
      for (const key of projectIndexFields) draft[key] = structuredClone(current[key] || []);
    }
    const combined = replace(this.snapshot.records, records);
    for (const record of records) this.validate(record, combined);
    const editedIds = new Set(records.map(record => record.id));
    const refs = new Set(records.flatMap(record => [record.id, ...recordRefs(record)]));
    // Retain structure dependencies captured when the draft was created.
    for (const id of Object.keys(prior.baseHashes || {}))
      if (this.snapshot.records.find(record => record.id === id)?.kind === 'type') refs.add(id);
    const reviewed = input.referenceHashes || {};
    if (!reviewed || typeof reviewed !== 'object' || Array.isArray(reviewed))
      fail('核对版本格式无效');
    for (const [id, expected] of Object.entries(reviewed)) {
      if (!refs.has(id) || editedIds.has(id))
        fail('只能更新建议所引用对象的核对版本，不能覆盖建议本身的旧版本保护');
      if (hash(this.snapshot.records.find(record => record.id === id)) !== expected)
        fail('关联对象已变化，请重新核对', 409);
    }
    for (const id of refs)
      if (!Object.hasOwn(prior.baseHashes || {}, id) && !Object.hasOwn(reviewed, id))
        fail('新增关联对象需要核对其当前版本');
    const baseHashes = Object.fromEntries(
      [...refs].map(id => [
        id,
        Object.hasOwn(projectReferenceHashes, id)
          ? projectReferenceHashes[id]
          : Object.hasOwn(reviewed, id)
            ? reviewed[id]
            : prior.baseHashes[id],
      ])
    );
    const history = {
      at: now(),
      by: 'local-user',
      reason: input.reason,
      reviewReason: prior.reason,
      title: prior.title,
      records: prior.records,
      baseHashes: prior.baseHashes,
    };
    const proposal = {
      ...prior,
      records,
      reason: input.reviewReason === undefined ? prior.reason : plain(input.reviewReason),
      title: plain(input.title || prior.title),
      baseHashes,
      amendments: [...(prior.amendments || []), history],
    };
    return this.runtimeCommit(
      op,
      { ...this.publication(), proposalId: proposal.id, state: 'pending' },
      () => {
        this.db
          .prepare('UPDATE proposals SET payload=?,updated_at=? WHERE id=?')
          .run(JSON.stringify(proposal), now(), proposal.id);
      }
    );
  }

  // Explicit human edits may correct pending copy while retaining review state and prior payload.
  reviseProposals(edits, accepted, records) {
    if (
      !Array.isArray(edits) ||
      edits.length > 100 ||
      new Set(edits.map(item => item.id)).size !== edits.length
    )
      fail('待确认建议修订格式无效');
    const changed = new Set(accepted.map(item => item.id));
    return edits.map(edit => {
      const row = this.db
        .prepare("SELECT payload FROM proposals WHERE id=? AND state='pending'")
        .get(edit.id);
      if (!row) fail('待确认建议已处理', 409);
      const prior = JSON.parse(row.payload);
      if (hash(prior) !== edit.expectedHash) fail('待确认建议已变化，请重新读取', 409);
      if (prior.type !== 'change' || !plain(edit.reason))
        fail('此入口只修订待确认变更建议，并需说明原因');
      if (!Object.keys(prior.baseHashes || {}).some(id => changed.has(id)))
        fail('修订必须关联本次更新的对象');
      for (const [id, expected] of Object.entries(prior.baseHashes || {}))
        if (
          changed.has(id) &&
          hash(this.snapshot.records.find(item => item.id === id)) !== expected
        )
          fail('原建议已有未核对的对象变化，请重新整理', 409);
      if (!Array.isArray(edit.records) || edit.records.length !== prior.records.length)
        fail('修订不能增删建议中的对象');
      const nextRecords = edit.records.map(patch => {
        const value = prior.records.find(item => item.id === patch.id);
        if (
          !value ||
          Object.keys(patch).some(
            key => !['id', 'name', 'text', 'body', 'scopeLabel'].includes(key)
          )
        )
          fail('修订只允许调整建议标题和表述，不能改变任职对象、范围、时间或依据');
        const { scopeLabel, ...copy } = patch;
        const next = { ...value, ...copy };
        if (scopeLabel !== undefined) {
          if (typeof scopeLabel !== 'string') fail('范围说明格式无效');
          next.scope = { ...value.scope, label: scopeLabel };
        }
        if (next.kind === 'claim') next.body = next.text;
        return next;
      });
      if (new Set(nextRecords.map(item => item.id)).size !== prior.records.length)
        fail('建议对象重复');
      const combined = replace(records, nextRecords);
      for (const value of nextRecords) this.validate(value, combined);
      const history = {
        at: now(),
        by: 'local-user',
        reason: edit.reason,
        title: prior.title,
        records: prior.records,
        baseHashes: prior.baseHashes,
      };
      return {
        ...prior,
        title: edit.title || prior.title,
        records: nextRecords,
        baseHashes: Object.fromEntries(
          Object.entries(prior.baseHashes || {}).map(([id, expected]) => [
            id,
            changed.has(id) ? hash(records.find(item => item.id === id)) : expected,
          ])
        ),
        amendments: [...(prior.amendments || []), history],
      };
    });
  }

  overviewBasis(body, records = this.snapshot.records, revisions = []) {
    const refs = readingReferences(body);
    return {
      records: Object.fromEntries(
        refs.records.map(id => [id, hash(records.find(item => item.id === id))])
      ),
      sources: Object.fromEntries(
        refs.sources.map(id => [id, this.getSource(id)?.snapshotId || null])
      ),
      proposals: Object.fromEntries(
        refs.proposals.map(id => {
          const row = this.db.prepare('SELECT payload,state FROM proposals WHERE id=?').get(id);
          const proposal =
            revisions.find(item => item.id === id) || (row && JSON.parse(row.payload));
          return [
            id,
            recordHash(proposal ? { records: proposal.records, state: row?.state } : null),
          ];
        })
      ),
    };
  }

  overviewDocument(ontologyId) {
    const ontology = this.snapshot.records.find(
      record => record.id === ontologyId && record.kind === 'ontology'
    );
    if (!ontology?.overview) return null;
    const meta = ontology.overviewMeta || {},
      basis = this.overviewBasis(ontology.overview);
    const changed = Object.keys(basis).flatMap(kind =>
      Object.entries(basis[kind])
        .filter(([id, value]) => meta.basis?.[kind]?.[id] !== value)
        .map(([id]) => ({ kind, id }))
    );
    const books = this.organizationBooks(ontologyId),
      day = dateInZone();
    for (const id of Object.keys(basis.records)) {
      const claim = this.snapshot.records.find(r => r.id === id && r.kind === 'claim');
      if (claim && changedCurrentDuties(claim, books, day).length)
        changed.push({ kind: 'organization', id });
    }
    const contribution =
      meta.contributionId &&
      this.contributions(ontologyId).find(item => item.id === meta.contributionId);
    const waiting = contribution?.result?.proposalIds?.some(
      id => this.db.prepare('SELECT state FROM proposals WHERE id=?').get(id)?.state === 'pending'
    );
    return {
      body: ontology.overview,
      revision: meta.revision || 1,
      updatedAt: meta.updatedAt,
      humanModified: !!meta.humanModified,
      headings: documentHeadings(ontology.overview),
      stale: changed.length > 0 || !!meta.materialChanges?.length,
      changed,
      materialChanges: (meta.materialChanges || []).map(
        ({ sourceId, snapshotId, at, paragraphs }) => ({
          sourceId,
          snapshotId,
          at,
          sections: paragraphs.length,
        })
      ),
      knowledgeSync: contribution
        ? { id: contribution.id, state: waiting ? 'awaiting_review' : contribution.state }
        : null,
    };
  }

  #historicalRecord(id, expected, historyCache) {
    if (!expected) return null;
    if (!historyCache.has(id)) {
      let versions = [];
      try {
        versions = this.history(id);
      } catch {
        /* Keep the change blocked if its baseline cannot be checked. */
        return null;
      }
      historyCache.set(id, new Map(versions.map(({ record }) => [hash(record), record])));
    }
    return historyCache.get(id).get(expected) || null;
  }

  #harmlessExternalReferenceUpdate(previous, current, ontologyId) {
    if (!current || current.status === 'deleted' || current.mergedInto) return false;
    if (!inOntology(current, ontologyId)) return false;
    if (!previous) return false;
    if (
      previous.kind !== current.kind ||
      (previous.ontologyId || null) !== (current.ontologyId || null)
    )
      return false;
    if (current.kind === 'person') {
      return (
        previous.name === current.name &&
        (previous.body || '') === (current.body || '') &&
        !current.mergedInto &&
        canonical(previous.fields || {}) === canonical(current.fields || {})
      );
    }
    if (current.kind === 'type') {
      return (
        previous.typeKey === current.typeKey &&
        current.lifecycle !== 'deprecated' &&
        (previous.fields || []).every(f =>
          (current.fields || []).some(cf => canonical(cf) === canonical(f))
        )
      );
    }
    if (['ontology', 'schema', 'project'].includes(current.kind)) return false;
    return Boolean(mergeReviewedRecord(previous, current));
  }

  proposalChangedReferences(proposal, recordsById, historyCache = new Map()) {
    const proposedRecords = proposal.records || [];
    const editedIds = new Set(proposedRecords.map(record => record.id));
    const changes = [];
    for (const [id, expected] of Object.entries(proposal.baseHashes || {})) {
      const current = recordsById.get(id);
      if (hash(current) === expected) continue;
      if (proposal.type === 'change') {
        if (editedIds.has(id)) {
          const candidate = proposedRecords.find(r => r.id === id);
          if (
            proposal.runId &&
            current &&
            candidate &&
            current.status !== 'deleted' &&
            !current.mergedInto &&
            inOntology(current, proposal.ontologyId)
          ) {
            if (expected === null && mergeReviewedRecord(current, candidate)) continue;
            if (expected) {
              const previous = this.#historicalRecord(id, expected, historyCache);
              if (
                previous &&
                mergeReviewedRecord(previous, current) &&
                mergeReviewedRecord(current, candidate)
              )
                continue;
            }
          }
        } else {
          // A sibling proposal or parallel lane may have just published a newly created business object.
          if (
            expected === null &&
            proposal.runId &&
            current &&
            current.status !== 'deleted' &&
            !current.mergedInto &&
            inOntology(current, proposal.ontologyId) &&
            !SYSTEM_KINDS.includes(current.kind)
          )
            continue;
          // A referenced project can gain index entries while the proposal's scope and evidence stay intact.
          if (expected && current?.kind === 'project') {
            const previous = this.#historicalRecord(id, expected, historyCache);
            if (
              onlyAppendedProjectReferences(previous, current) &&
              proposedRecords.every(record =>
                (record.evidence || []).every(
                  evidence => this.getSource(evidence.sourceId)?.snapshotId === evidence.snapshotId
                )
              )
            )
              continue;
          } else if (expected && current) {
            const previous = this.#historicalRecord(id, expected, historyCache);
            if (this.#harmlessExternalReferenceUpdate(previous, current, proposal.ontologyId))
              continue;
          }
        }
      }
      changes.push({
        id,
        name: current?.name || proposedRecords.find(record => record.id === id)?.name || id,
      });
    }
    return changes;
  }

  repairEvidence(run, evidence) {
    if (evidence.snapshotId !== 'read') return evidence;
    const { sourceId, appearanceId, imageId, blockId } = evidence;
    const kind = appearanceId ? 'roster' : imageId ? 'image' : 'block';
    const item = appearanceId || imageId || blockId;
    const scope = new Set(
      (run.sourceVersions || []).filter(s => s.id === sourceId).map(s => s.snapshotId)
    );
    const matches =
      item &&
      this.db
        .prepare(
          'SELECT DISTINCT snapshot_id FROM agent_read_ledger WHERE run_id=? AND source_id=? AND kind=? AND item_id=?'
        )
        .all(run.id, sourceId, kind, item)
        .filter(row => scope.has(row.snapshot_id));
    if (matches?.length !== 1)
      fail('无法唯一确定已读的原文版本，请重新读取对应段落或图片，明确填写 snapshotId');
    return { ...evidence, snapshotId: matches[0].snapshot_id };
  }

  repairCandidate(run, args, op, readHash) {
    const archiveId = 'history-' + op;
    op = this.receipt({ operationId: op, ...args }, { actor: 'agent', runId: run.id });
    if (op.prior) return op.prior;
    const row = this.db
      .prepare("SELECT payload FROM proposals WHERE id=? AND state='pending' AND ontology=?")
      .get(args.proposalId, run.ontologyId);
    const p = row && JSON.parse(row.payload);
    if (!p || p.runId !== run.id || p.type !== 'change')
      fail('当前任务没有这条待处理建议，请用 read_candidates 重新定位，不要重复提交', 409);
    if (p.amendments?.length) fail('候选含人工修订，不能覆盖，请保留并说明分歧', 409);
    const expected = args.expectedHash === 'read' ? readHash : args.expectedHash;
    if (!expected || proposalHash(p) !== expected)
      fail(
        '候选版本已变化或版本号不匹配，请按 proposalId 重新 read_candidates 核对，再用 expectedHash="read" 提交',
        409
      );
    if (!plain(args.reason)) fail('请说明局部返工依据');
    const patches = args.patches || [],
      withdraw = args.withdrawIds || [];
    const renameEntries = args.renameIds ?? {};
    if (typeof renameEntries !== 'object' || Array.isArray(renameEntries))
      fail('请按 {旧编号: 新编号} 提交要改名的草稿对象');
    const renameList = Object.entries(renameEntries);
    const references = args.referenceHashes ?? {};
    if (typeof references !== 'object' || Array.isArray(references))
      fail('请按关联对象编号提交已核对的版本');
    const checked = Object.entries(references);
    const current = new Map(this.snapshot.records.map(r => [r.id, r]));
    const renameMap = new Map();
    const usedNewIds = new Set();
    const unrenamableKinds = new Set(['ontology', 'schema', 'type', 'person', 'project']);
    for (const [oldId, rawNewId] of renameList) {
      const newId = typeof rawNewId === 'string' ? rawNewId.trim() : '';
      const target = p.records.find(r => r.id === oldId);
      if (!target) fail('只能改名当前建议中的草稿记录：' + oldId);
      if (current.has(oldId) || unrenamableKinds.has(target.kind))
        fail('只能改名尚未发布的业务草稿对象，不能修改已发布对象或系统对象：' + oldId);
      if (!validId(newId) || newId === oldId) fail('请提供有效的新对象编号：' + rawNewId);
      if (current.has(newId) || usedNewIds.has(newId))
        fail('新对象编号已被占用，请更换：' + newId, 409);
      if (p.records.some(r => r.id === newId && !Object.hasOwn(renameEntries, newId)))
        fail('新对象编号与当前建议中的其他记录冲突：' + newId, 409);
      renameMap.set(oldId, newId);
      usedNewIds.add(newId);
    }
    const mapId = id => (renameMap.has(id) ? renameMap.get(id) : id);
    const cascadeField = value =>
      typeof value === 'string'
        ? mapId(value)
        : Array.isArray(value)
          ? value.map(item => (typeof item === 'string' ? mapId(item) : item))
          : value;
    const renamedBaseRecords = renameMap.size
      ? p.records.map(r => {
          const next = { ...r, id: mapId(r.id) };
          if (typeof next.objectId === 'string') next.objectId = mapId(next.objectId);
          if (typeof next.fromId === 'string') next.fromId = mapId(next.fromId);
          if (typeof next.toId === 'string') next.toId = mapId(next.toId);
          if (typeof next.orgUnitId === 'string') next.orgUnitId = mapId(next.orgUnitId);
          if (next.scope && typeof next.scope === 'object') {
            const scope = { ...next.scope };
            if (typeof scope.activityObjectId === 'string')
              scope.activityObjectId = mapId(scope.activityObjectId);
            if (typeof scope.orgUnitId === 'string') scope.orgUnitId = mapId(scope.orgUnitId);
            next.scope = scope;
          }
          if (next.fields && typeof next.fields === 'object') {
            next.fields = Object.fromEntries(
              Object.entries(next.fields).map(([k, v]) => [k, cascadeField(v)])
            );
          }
          return next;
        })
      : p.records;
    const normalizedPatches = patches.map(patch =>
      patch && typeof patch === 'object' ? { ...patch, id: mapId(patch.id) } : patch
    );
    const normalizedWithdraw = withdraw.map(mapId);
    const affected = [...normalizedPatches.map(r => r.id), ...normalizedWithdraw];
    if (
      !(affected.length || checked.length || renameMap.size) ||
      new Set(affected).size !== affected.length ||
      affected.some(id => !renamedBaseRecords.some(r => r.id === id))
    )
      fail(
        '请按 proposalId 重新读取候选，只提交该建议里的记录。每个 id 只能修改或撤回一次，也可提交已核对的关联对象'
      );
    const readonly = new Set([
      'kind',
      'ontologyId',
      'ontologyIds',
      'version',
      'provenance',
      'updatedAt',
      'createdAt',
      'state',
      'identityStatus',
      'deletedAt',
      'mergedInto',
      'bodyHistory',
    ]);
    const records = renamedBaseRecords
      .filter(r => !normalizedWithdraw.includes(r.id))
      .map(r => {
        const patch = normalizedPatches.find(v => v.id === r.id);
        if (!patch) return r;
        if (Object.hasOwn(patch, 'changes'))
          fail('请把 name、scope 或 text 等改动字段直接放在 patches 的记录 id 旁边');
        if (Object.keys(patch).some(k => readonly.has(k)))
          fail('不支持修改候选的范围、身份或系统字段');
        const next = { ...r, ...patch };
        if (Array.isArray(patch.evidence))
          next.evidence = patch.evidence.map(e => this.repairEvidence(run, e));
        if (r.kind === 'claim' && patch.text !== undefined) next.body = patch.text;
        if (r.kind === 'ontology' && (run.taskType !== 'overview' || next.body !== r.body))
          fail('返工不能改写人工指南或超出本次任务范围');
        for (const e of next.evidence || [])
          if (
            !run.sourceVersions.some(s => s.id === e.sourceId && s.snapshotId === e.snapshotId) &&
            !(r.evidence || []).some(old => canonical(old) === canonical(e))
          )
            fail(
              '修订依据超出冻结材料，请核对来源和段落。已读且只有一个版本时可填 snapshotId="read"，不改变引用时省略 evidence'
            );
        this.verifyEvidence(next, { actor: 'agent', runId: run.id });
        return next;
      });
    const siblingObjects = [];
    for (const siblingRow of this.db
      .prepare(
        "SELECT payload FROM proposals WHERE ontology=? AND state='pending' AND id<>? AND json_extract(payload,'$.runId')=?"
      )
      .iterate(run.ontologyId, p.id, run.id)) {
      const sibling = JSON.parse(siblingRow.payload);
      for (const rec of sibling.records || []) {
        if (
          rec?.id &&
          rec.kind &&
          !['claim', 'ontology', 'schema', 'type', 'project'].includes(rec.kind)
        )
          siblingObjects.push(rec);
      }
    }
    const combined = replace(this.snapshot.records, [...siblingObjects, ...records]);
    for (const record of records) this.validate(record, combined);
    const remappedBaseHashes = Object.fromEntries(
      Object.entries(p.baseHashes || {}).map(([id, expected]) => [mapId(id), expected])
    );
    const required = new Set(records.flatMap(candidateRefs));
    for (const id of Object.keys(remappedBaseHashes))
      if (current.get(id)?.kind === 'type') required.add(id);
    const baseHashes = Object.fromEntries(
      [...required].map(id => [
        id,
        Object.hasOwn(remappedBaseHashes, id) ? remappedBaseHashes[id] : hash(current.get(id)),
      ])
    );
    for (const [id, expected] of checked) {
      const ref = current.get(id);
      if (
        !required.has(id) ||
        !Object.hasOwn(p.baseHashes, id) ||
        records.some(record => record.id === id)
      )
        fail('只能更新候选引用的既有关联版本，修改目标本身需要重新核对原建议');
      if (
        !ref ||
        !inOntology(ref, run.ontologyId) ||
        ref.kind === 'schema' ||
        ref.kind === 'type' ||
        ref.kind === 'ontology'
      )
        fail('该关联对象无法在本次返工中更新');
      if (hash(ref) !== expected) fail('关联对象版本已变化，请重新读取', 409);
      const read = this.db
        .prepare(
          "SELECT 1 FROM agent_read_ledger WHERE run_id=? AND source_id='context' AND snapshot_id=? AND kind='complete-record' AND item_id=?"
        )
        .get(run.id, expected, id);
      if (!read) fail('请在本任务中用 get_record 读完关联对象的当前版本', 409);
      baseHashes[id] = expected;
    }
    const updated = {
      ...p,
      records,
      baseHashes,
      reason: args.reason,
      lastRepair: { at: now(), archiveId },
    };
    const result = {
      proposalId: p.id,
      amended: normalizedPatches.length,
      withdrawn: normalizedWithdraw.length,
      renamed: Object.fromEntries(renameMap),
      state: records.length ? 'pending' : 'superseded',
      hash: proposalHash(updated),
    };
    return this.runtimeCommit(op, result, () => {
      this.db
        .prepare("INSERT INTO proposals VALUES(?,?,?,'superseded',?)")
        .run(
          archiveId,
          p.ontologyId,
          JSON.stringify({ ...p, id: archiveId, originalProposalId: p.id, repairReceipt: result }),
          now()
        );
      this.db
        .prepare('UPDATE proposals SET payload=?,state=?,updated_at=? WHERE id=?')
        .run(JSON.stringify(updated), result.state, now(), p.id);
    });
  }

  publicationPolicy(ontologyId) {
    const ontology = this.snapshot.records.find(r => r.kind === 'ontology' && r.id === ontologyId);
    const row =
      ontology &&
      this.db
        .prepare('SELECT * FROM reviewed_publication WHERE ontology=? AND epoch=?')
        .get(ontologyId, ontology.epoch || 0);
    return row ? { ...row, overviewEnabled: !!(row.overview_enabled ?? row.enabled) } : null;
  }

  setPublicationPolicy(ontologyId, enabled, overviewEnabled) {
    const ontology = this.snapshot.records.find(r => r.id === ontologyId && r.kind === 'ontology');
    const flags = [enabled, overviewEnabled].filter(v => v !== undefined);
    if (
      ontology?.constructionMode !== 'manual' ||
      !flags.length ||
      flags.some(v => typeof v !== 'boolean')
    )
      fail('请选择手动建设的本体及其发布方式');
    const prior = this.publicationPolicy(ontologyId);
    const catchUp =
      overviewEnabled === true &&
      !prior?.overviewEnabled &&
      this.snapshot.records.some(r => r.kind === 'claim' && r.ontologyId === ontologyId);
    this.db
      .prepare(
        `INSERT OR REPLACE INTO reviewed_publication(ontology,epoch,enabled,overview_enabled,dirty,scheduled,covered,overview_run,error)
      VALUES(?,?,?,?,?,?,?,?,NULL)`
      )
      .run(
        ontologyId,
        ontology.epoch || 0,
        enabled === undefined ? prior?.enabled || 0 : Number(enabled),
        overviewEnabled === undefined ? (prior?.overview_enabled ?? null) : Number(overviewEnabled),
        catchUp ? this.publication().generation : prior?.dirty || 0,
        prior?.scheduled || 0,
        prior?.covered || 0,
        prior?.overview_run || null
      );
    return this.publicationPolicy(ontologyId);
  }

  automaticSelection(
    p,
    available,
    current,
    subscriptionChecks = new Map(),
    policy = this.publicationPolicy(p.ontologyId)
  ) {
    if (!available.length) return [];
    if (!subscriptionChecks.has(p.runId)) {
      const subscription = this.db
        .prepare(
          "SELECT json_extract(payload,'$.guideSnapshot') guide,json_array_length(payload,'$.businessMatch.ids') matches FROM agent_runs WHERE id=? AND json_extract(payload,'$.trigger')=?"
        )
        .get(p.runId, scopeTrigger);
      const allowed =
        !subscription ||
        Boolean(
          subscription.matches &&
          scopeEnabled(current.get(p.ontologyId)) &&
          guideStillCurrent(this, p.ontologyId, JSON.parse(subscription.guide))
        );
      subscriptionChecks.set(p.runId, allowed);
    }
    if (!subscriptionChecks.get(p.runId)) return [];
    const approved = new Set(available);
    const safe = [];
    for (const r of p.records) {
      if (!approved.has(r.id) || (directoryOwnsOrganization(r.ontologyId) && directoryClaimKind(r)))
        continue;
      const existing = current.get(r.id);
      if (adoptionPolicy(r, existing, { autoPublish: true }).review.length) continue;
      if (r.kind === 'ontology') {
        if (
          !policy?.overviewEnabled ||
          (!policy.enabled &&
            (p.runId !== policy.overview_run || p.records.length !== 1 || r.id !== p.ontologyId))
        )
          continue;
        if (this.overviewAwaitingConfirmation(p.ontologyId)) continue;
        if (
          this.db
            .prepare(
              "SELECT 1 FROM agent_runs WHERE id=? AND json_extract(payload,'$.previewOnly')=1"
            )
            .get(p.runId)
        )
          continue;
        // Only the synopsis may be changed by automatic publication.
        if (
          !existing ||
          Object.keys(r).some(
            k =>
              !forbidden.includes(k) &&
              k !== 'overview' &&
              k !== 'overviewQuestions' &&
              canonical(r[k]) !== canonical(existing[k])
          )
        )
          continue;
        const refs = readingReferences(r.overview);
        const basis = new Map(
          assessedClaims(this, {
            ontologyId: p.ontologyId,
            projectId: 'all',
            includeAll: true,
          }).map(c => [c.id, c])
        );
        const reviewRow = this.db
          .prepare(
            "SELECT json_extract(payload,'$.qualityReview') q,json_extract(payload,'$.publishedGeneration') edition FROM agent_runs WHERE id=?"
          )
          .get(p.runId);
        const review = reviewRow?.q && JSON.parse(reviewRow.q);
        if (
          !refs.records.length ||
          refs.proposals.length ||
          refs.sources.length ||
          refs.records.some(id => {
            const claim = basis.get(id);
            if (!claim?.usable || claim.answerPolicy !== 'usable') return true;
            if (p.baseHashes?.[id] === hash(current.get(id))) return false;
            if (Object.hasOwn(p.baseHashes || {}, id)) return true;
            // Earlier generated editions checked every cited version in the reviewer but did not retain all base hashes on repair.
            return !(
              reviewRow?.edition &&
              review?.startedAt &&
              claim.updatedAt &&
              claim.updatedAt <= review.startedAt
            );
          })
        )
          continue;
      } else if (
        !policy?.enabled ||
        !r.evidence?.length ||
        r.evidence.some(
          e =>
            !this.hasSource(p.ontologyId, e.sourceId) ||
            (this.getSource(e.sourceId, p.ontologyId)?.archiveOnly &&
              !this.materialRelations.linked(p.ontologyId, e.sourceId, e.snapshotId)) ||
            this.materialRelations.edge(p.ontologyId, e.sourceId, e.snapshotId)?.active === 0 ||
            (this.data.remote && !this.data.permitsCitation(e))
        )
      )
        continue;
      safe.push(r.id);
    }
    return closedSelection(p, safe);
  }

  overviewAwaitingConfirmation(ontologyId) {
    return !!this.db
      .prepare(
        `SELECT 1 FROM agent_runs r WHERE r.ontology=?
      AND json_extract(r.payload,'$.previewOnly')=1 AND json_extract(r.payload,'$.archivedAt') IS NULL
      AND (r.status IN ('queued','reading','running','waiting') OR EXISTS (
        SELECT 1 FROM proposals p WHERE p.ontology=r.ontology AND p.state='pending'
        AND json_extract(p.payload,'$.runId')=r.id))
      LIMIT 1`
      )
      .get(ontologyId);
  }

  orderPublicationChoices(ontologyId, choices, proposalsById = null) {
    if (!Array.isArray(choices) || choices.length <= 1) return choices;
    const lookup = id => {
      if (proposalsById?.has(id)) return proposalsById.get(id);
      const row = this.db
        .prepare("SELECT payload FROM proposals WHERE id=? AND ontology=? AND state='pending'")
        .get(id, ontologyId);
      return row ? JSON.parse(row.payload) : null;
    };
    const entries = choices.map((choice, index) => {
      const proposal = lookup(choice.id);
      const allowed = choice.recordIds ? new Set(choice.recordIds) : null;
      const records = (proposal?.records || []).filter(r => !allowed || allowed.has(r.id));
      let tier = 2;
      if (records.some(r => r.kind === 'type')) tier = 0;
      else if (records.some(r => !SYSTEM_KINDS.includes(r.kind))) tier = 1;
      else if (
        records.some(
          r =>
            r.kind === 'claim' &&
            (r.claimType === 'relation' || r.supersedes?.length || r.exceptionOf)
        )
      )
        tier = 3;
      else if (records.some(r => r.kind === 'ontology')) tier = 4;
      return { choice, index, tier, records };
    });
    const producers = new Map();
    for (const entry of entries) {
      for (const r of entry.records) {
        if (!producers.has(r.id)) producers.set(r.id, new Set());
        producers.get(r.id).add(entry.index);
      }
    }
    const outgoing = new Map(entries.map(e => [e.index, new Set()]));
    const inDegree = new Map(entries.map(e => [e.index, 0]));
    for (const entry of entries) {
      const refs = new Set(
        entry.records.flatMap(r => [
          ...recordRefs(r),
          ...Object.values(r.fields || {})
            .flat()
            .filter(v => typeof v === 'string'),
        ])
      );
      for (const refId of refs) {
        for (const fromIdx of producers.get(refId) || []) {
          if (fromIdx === entry.index) continue;
          if (!outgoing.get(fromIdx).has(entry.index)) {
            outgoing.get(fromIdx).add(entry.index);
            inDegree.set(entry.index, inDegree.get(entry.index) + 1);
          }
        }
      }
    }
    const ready = entries
      .filter(e => inDegree.get(e.index) === 0)
      .sort((a, b) => a.tier - b.tier || a.index - b.index);
    const ordered = [];
    const seen = new Set();
    while (ready.length) {
      const next = ready.shift();
      if (seen.has(next.index)) continue;
      seen.add(next.index);
      ordered.push(next.choice);
      for (const targetIdx of outgoing.get(next.index)) {
        const deg = inDegree.get(targetIdx) - 1;
        inDegree.set(targetIdx, deg);
        if (deg === 0) {
          ready.push(entries[targetIdx]);
          ready.sort((a, b) => a.tier - b.tier || a.index - b.index);
        }
      }
    }
    if (ordered.length < entries.length) {
      for (const rest of entries
        .filter(e => !seen.has(e.index))
        .sort((a, b) => a.tier - b.tier || a.index - b.index)) {
        ordered.push(rest.choice);
      }
    }
    return ordered;
  }

  automaticPublicationPlan(ontologyId, onPolicyRecheck) {
    const policy = this.publicationPolicy(ontologyId);
    if (!policy?.enabled && (!policy?.overviewEnabled || !policy.overview_run)) return [];
    const current = new Map(this.snapshot.records.map(r => [r.id, r])),
      history = this.#generationHistoryCache();
    const hasRunIndexCols = this.db
      .prepare('PRAGMA table_info(agent_runs)')
      .all()
      .some(col => col.name === 'has_distinct_review');
    const rows = this.db
      .prepare(
        hasRunIndexCols
          ? `WITH eligible AS MATERIALIZED (
      SELECT id FROM agent_runs WHERE ontology=? AND status IN ('completed','partial') AND legacy=0
      AND has_distinct_review=1
      AND epoch=? AND (?=1 OR id=?))
      SELECT p.payload FROM proposals p JOIN eligible r ON r.id=json_extract(p.payload,'$.runId')
      WHERE p.ontology=? AND p.state='pending' ORDER BY p.rowid`
          : `WITH eligible AS MATERIALIZED (
      SELECT id FROM agent_runs WHERE ontology=? AND status IN ('completed','partial') AND COALESCE(json_extract(payload,'$.legacy'),0)=0
      AND json_extract(payload,'$.qualityReview.threadId') IS NOT NULL AND json_extract(payload,'$.qualityReview.threadId') IS NOT json_extract(payload,'$.threadId')
      AND COALESCE(json_extract(payload,'$.epoch'),0)=? AND (?=1 OR id=?))
      SELECT p.payload FROM proposals p JOIN eligible r ON r.id=json_extract(p.payload,'$.runId')
      WHERE p.ontology=? AND p.state='pending' ORDER BY p.rowid`
      )
      .all(ontologyId, policy.epoch, policy.enabled, policy.overview_run, ontologyId);
    const proposals = rows.map(row => {
      const p = JSON.parse(row.payload);
      return {
        ...p,
        state: 'pending',
        targetChanged: this.proposalChangedReferences(p, current, history).length > 0,
        expectedHash: hash(p),
      };
    });
    const work = reviewWork(this.db, proposals);
    if (policy.enabled) for (const id of work.policyRechecks) onPolicyRecheck?.(id);
    const checks = new Map();
    const proposalsById = new Map(proposals.map(p => [p.id, p]));
    let plan = proposals.flatMap(p => {
      const recordIds = this.automaticSelection(
        p,
        work.readyRecords[p.id] || [],
        current,
        checks,
        policy
      );
      return recordIds.length ? [{ id: p.id, expectedHash: p.expectedHash, recordIds }] : [];
    });
    // Hold back claims that depend on a sibling draft business object not yet published or in plan.
    let changed = true;
    while (changed && plan.length) {
      changed = false;
      const availableIds = new Set([...current.keys(), ...plan.flatMap(c => c.recordIds)]);
      plan = plan.flatMap(choice => {
        const p = proposalsById.get(choice.id);
        const kept = choice.recordIds.filter(recId => {
          const rec = p.records.find(r => r.id === recId);
          return rec ? recordRefs(rec).every(refId => availableIds.has(refId)) : false;
        });
        const closed = closedSelection(p, kept);
        if (closed.length !== choice.recordIds.length) changed = true;
        return closed.length ? [{ ...choice, recordIds: closed }] : [];
      });
    }
    return this.orderPublicationChoices(ontologyId, plan, proposalsById);
  }

  autoPublishReviewed(ontologyId, choices) {
    const policy = this.publicationPolicy(ontologyId);
    if (!policy?.enabled && !policy?.overviewEnabled) fail('本体未启用审查后自动发布', 409);
    const orderedChoices = this.orderPublicationChoices(ontologyId, choices);
    const input = {
      ontologyId,
      proposals: orderedChoices,
      expectedGeneration: this.publication().generation,
      operationId: 'auto-' + sha(canonical(orderedChoices)).slice(0, 48),
    };
    const context = { actor: 'system' },
      op = this.receipt(input, context);
    return op.prior || this.publishReviewed(input, context, op);
  }

  publishReviewed(input, context, op) {
    const automatic = context.actor === 'system';
    if (!automatic && context.actor !== 'human') fail('Agent 不能自行发布候选', 403);
    const selected = input.proposals;
    if (
      input.reason !== undefined &&
      (typeof input.reason !== 'string' || input.reason.length > 12000)
    )
      fail('处理意见格式无效');
    if (
      !Array.isArray(selected) ||
      !selected.length ||
      selected.length > 500 ||
      selected.some(p => !p || typeof p.id !== 'string' || typeof p.expectedHash !== 'string') ||
      new Set(selected.map(p => p.id)).size !== selected.length
    )
      fail('请选择本次要发布的建议');
    const current = new Map(this.snapshot.records.map(r => [r.id, r])),
      proposals = [],
      changes = new Map(),
      owners = new Map(),
      approvedByProposal = new Map();
    const conflicts = incompatibleCandidateIds(this.db, input.ontologyId);
    for (const choice of selected) {
      const row = this.db
        .prepare("SELECT payload FROM proposals WHERE id=? AND ontology=? AND state='pending'")
        .get(choice.id, input.ontologyId);
      if (!row) fail('建议已处理或不属于当前本体，请刷新', 409);
      const p = JSON.parse(row.payload);
      if (!choice.expectedHash || hash(p) !== choice.expectedHash)
        fail('建议已修改，请重新核对', 409);
      const targetChanged = this.proposalChangedReferences(p, current).length > 0;
      let available = reviewWork(this.db, [{ ...p, state: 'pending', targetChanged }], conflicts)
        .readyRecords[p.id];
      approvedByProposal.set(p.id, new Set(available));
      if (automatic) {
        const run = this.db
            .prepare('SELECT status,payload FROM agent_runs WHERE id=?')
            .get(p.runId),
          info = run && JSON.parse(run.payload);
        if (
          !info ||
          !['completed', 'partial'].includes(run.status) ||
          info.legacy ||
          info.revokedMaterial ||
          info.archivedAt ||
          (info.epoch || 0) !== this.publicationPolicy(input.ontologyId)?.epoch ||
          !info.qualityReview?.threadId ||
          info.qualityReview.threadId === info.threadId
        )
          fail('当前任务还不能自动发布', 409);
        available = this.automaticSelection(p, available || [], current);
      }
      if (!available?.length) fail('所选建议尚未通过当前版本的独立审查', 409);
      if (
        (choice.recordIds || available.length !== p.records.length) &&
        (!Array.isArray(choice.recordIds) ||
          canonical([...choice.recordIds].sort()) !== canonical([...available].sort()))
      )
        fail('可发布的条目已变化，请重新核对', 409);
      const allowed = new Set(available);
      for (const r of p.records.filter(r => allowed.has(r.id))) {
        const existing = current.get(r.id);
        const prior =
          changes.get(r.id) ||
          (hash(existing) !== (p.baseHashes?.[r.id] ?? null) ? existing : null);
        const merged = mergeReviewedRecord(prior, r);
        if (!merged) fail('同编号候选的业务内容有差异，需独立核对 ' + r.id, 409);
        changes.set(r.id, merged);
        owners.set(r.id, p.id);
      }
      proposals.push({ ...p, selectedIds: available });
    }
    const proposalById = new Map(proposals.map(item => [item.id, item]));
    for (const p of proposals)
      for (const id of Object.keys(p.baseHashes || {})) {
        if (changes.has(id) && owners.get(id) !== p.id && !p.records.some(r => r.id === id)) {
          const owner = proposalById.get(owners.get(id));
          if (p.baseHashes[id] === null && owner?.runId && owner.runId === p.runId) continue;
          fail('所选建议相互修改引用的对象，请分别核对后发布', 409);
        }
      }
    const owningProposal = new Map(proposals.map(p => [p.id, p]));
    const topicIndexes = new Map();
    const records = [...changes.values()].map(r => {
      const p = owningProposal.get(owners.get(r.id));
      const edition =
        r.kind === 'ontology' && p.runId
          ? this.db
              .prepare(
                "SELECT json_extract(payload,'$.contract.version') version,json_extract(payload,'$.overviewInventoryVersion') inventory,json_extract(payload,'$.overviewTopicWork') groups,json_extract(payload,'$.qualityReview.overviewAudit.hash') audit,json_extract(payload,'$.publishedGeneration') publishedGeneration,COALESCE(json_extract(payload,'$.previewOnly'),0) previewOnly FROM agent_runs WHERE id=? AND json_extract(payload,'$.taskType')='overview'"
              )
              .get(p.runId)
          : null;
      const topicEdition = edition?.version >= 7;
      const reviewedOverview =
        topicEdition ||
        (r.kind === 'ontology' && r.overviewQuestions?.length && p.runId && !p.amendments?.length);
      if (reviewedOverview) {
        const corpus = overviewInventory(
          assessedClaims(this, { ontologyId: r.id, projectId: 'all', includeAll: true })
        );
        const usable = new Set(corpus.items.map(c => c.id));
        if (topicEdition) {
          const groups = JSON.parse(edition.groups || 'null');
          let indexedItems = corpus.items;
          let expectedUsable = usable;
          if (
            edition.inventory !== corpus.version ||
            edition.audit !== topicAuditHash(corpus.version, groups)
          ) {
            const editionClaimIds = new Set(
              Array.isArray(groups) ? groups.flatMap(g => g?.claimIds || []) : []
            );
            const lockedItems = corpus.items.filter(c => editionClaimIds.has(c.id));
            const lockedVersion = sha(canonical(lockedItems.map(c => [c.id, c.version])));
            const tolerateAdditions =
              !edition.previewOnly &&
              Number.isSafeInteger(edition.publishedGeneration) &&
              edition.inventory === lockedVersion &&
              edition.audit === topicAuditHash(edition.inventory, groups);
            if (!tolerateAdditions)
              fail('当前知识范围或业务归属与审查版本不同，请重新核对综述', 409);
            indexedItems = lockedItems;
            expectedUsable = new Set(lockedItems.map(c => c.id));
          }
          checkTopicCoverage(r.overview, groups, expectedUsable);
          topicIndexes.set(r.id, {
            groups,
            versions: indexedItems.map(c => [c.id, c.version]),
          });
        } else {
          let expectedUsable = usable;
          if (!edition?.previewOnly && Number.isSafeInteger(edition?.publishedGeneration)) {
            const coveredIds = new Set((r.overviewQuestions || []).flatMap(g => g.claimIds || []));
            if (coveredIds.size && [...coveredIds].every(id => usable.has(id))) {
              expectedUsable = coveredIds;
            }
          }
          checkQuestionCoverage(r.overview, r.overviewQuestions, expectedUsable);
        }
      }
      const result = this.normalize(r, current.get(r.id), {
        ...(automatic || reviewedOverview ? { actor: 'agent', runId: p.runId } : context),
        reviewedEvidence: automatic ? 'replace-same-source' : 'replace',
      });
      if (reviewedOverview)
        result.overviewMeta = {
          ...result.overviewMeta,
          reviewRunId: p.runId,
          ...(topicEdition ? { topicIndex: edition.audit } : {}),
        };
      return result;
    });
    const combined = replace(this.snapshot.records, records);
    for (const r of records)
      if (r.kind === 'ontology' && changedOverview(r, current.get(r.id)))
        r.overviewMeta.basis = this.overviewBasis(r.overview, combined);
    for (const r of combined) {
      try {
        this.validate(r, combined);
      } catch (err) {
        if (changes.has(r.id) && err?.message) {
          const label = r.name || owningProposal.get(owners.get(r.id))?.title || r.id;
          if (!err.message.includes(label)) {
            fail(`「${label}」无法发布：${err.message}`, err.status || 400);
          }
        }
        throw err;
      }
    }
    const at = now(),
      ids = records.map(r => r.id);
    return this.publish(combined, {
      action: automatic ? 'auto-publish-reviewed' : 'review-batch',
      actor: context.actor,
      recordId: ids[0],
      changedIds: ids,
      op,
      resultData: { adoptedIds: ids, proposalIds: proposals.map(p => p.id) },
      effects: () => {
        for (const r of records)
          if (topicIndexes.has(r.id)) recordTopicIndex(this.db, r, topicIndexes.get(r.id));
        const save = this.db.prepare(
          "UPDATE proposals SET payload=?,state='accepted',updated_at=? WHERE id=?"
        );
        const combinedIndex = new Map(combined.map(r => [r.id, r]));
        for (const { selectedIds, ...p } of proposals) {
          if (selectedIds.includes(input.ontologyId)) {
            const edition = this.db
              .prepare(
                "SELECT json_extract(payload,'$.publishedGeneration') g FROM agent_runs WHERE id=? AND json_extract(payload,'$.taskType')='overview' AND json_extract(payload,'$.contract.version')>=3"
              )
              .get(p.runId);
            if (edition?.g)
              this.db
                .prepare(
                  'UPDATE reviewed_publication SET covered=max(covered,?) WHERE ontology=? AND epoch=?'
                )
                .run(edition.g, input.ontologyId, current.get(input.ontologyId).epoch || 0);
          }
          const chosen = new Set(selectedIds),
            review = {
              decision: 'accepted',
              at,
              by: automatic ? 'review-policy' : 'local-user',
              reason: automatic
                ? '独立审查通过，按本体规则自动发布'
                : input.reason || '确认发布独立审查通过的条目',
            };
          if (chosen.size === p.records.length) {
            save.run(JSON.stringify({ ...p, review }), at, p.id);
            continue;
          }
          const accepted = {
            ...p,
            id: randomUUID(),
            originalProposalId: p.id,
            originalHash: proposalHash(p),
            records: p.records.filter(r => chosen.has(r.id)),
            review,
          };
          this.db
            .prepare("INSERT INTO proposals VALUES(?,?,?,'accepted',?)")
            .run(accepted.id, p.ontologyId, JSON.stringify(accepted), at);
          const remaining = p.records.filter(r => !chosen.has(r.id)),
            refs = new Set(remaining.flatMap(candidateRefs));
          for (const id of Object.keys(p.baseHashes))
            if (current.get(id)?.kind === 'type') refs.add(id);
          const baseHashes = Object.fromEntries(
            [...refs].map(id => [
              id,
              chosen.has(id) ? hash(combinedIndex.get(id)) : p.baseHashes[id],
            ])
          );
          const archived = { ...p, id: randomUUID(), originalProposalId: p.id };
          this.db
            .prepare("INSERT INTO proposals VALUES(?,?,?,'superseded',?)")
            .run(archived.id, p.ontologyId, JSON.stringify(archived), at);
          const residual = {
            ...p,
            records: remaining,
            baseHashes,
            publishedSubsets: [...(p.publishedSubsets || []), accepted.id],
          };
          const previouslyApproved = remaining
            .filter(r => approvedByProposal.get(p.id).has(r.id))
            .map(r => r.id);
          if (previouslyApproved.length && p.runId) {
            const nextProofs = recordReviewProofs(residual);
            const hasRuns = this.db
              .prepare("SELECT 1 FROM sqlite_master WHERE name='agent_runs'")
              .get();
            const runRow =
              hasRuns && this.db.prepare('SELECT payload FROM agent_runs WHERE id=?').get(p.runId);
            const runPayload = runRow && JSON.parse(runRow.payload);
            const updateReviewProofs = q => {
              if (!q || typeof q !== 'object') return q;
              const hydrated = withSavedProofs(this.db, p.runId, q) || q;
              const recordProofs = { ...(hydrated.recordProofs || {}) };
              const verificationByRecord = hydrated.verificationByRecord
                ? { ...hydrated.verificationByRecord }
                : undefined;
              for (const recId of previouslyApproved) {
                if (nextProofs[recId]) recordProofs[recId] = nextProofs[recId];
                const vKey = p.id + '/' + recId;
                if (verificationByRecord?.[vKey] && nextProofs[recId]) {
                  verificationByRecord[vKey] = {
                    ...verificationByRecord[vKey],
                    proof: nextProofs[recId],
                  };
                }
              }
              return {
                ...q,
                recordProofs,
                ...(verificationByRecord ? { verificationByRecord } : {}),
              };
            };
            if (runPayload) {
              const activeReview = ['running', 'error'].includes(runPayload.qualityReview?.verdict)
                ? runPayload.reviewHistory?.at(-1)
                : runPayload.qualityReview;
              const reviewedHash =
                activeReview?.proposalHashes?.[p.id] ||
                p.splitApproval?.reviewedHash ||
                proposalHash(p);
              if (activeReview) {
                if (activeReview.proposalHashes && !activeReview.proposalHashes[p.id]) {
                  activeReview.proposalHashes = {
                    ...activeReview.proposalHashes,
                    [p.id]: reviewedHash,
                  };
                }
                residual.splitApproval = {
                  ids: previouslyApproved,
                  ...(activeReview.threadId !== undefined
                    ? { threadId: activeReview.threadId }
                    : {}),
                  reviewedHash,
                  remainingHash: proposalHash(residual),
                };
              }
              if (runPayload.qualityReview) {
                runPayload.qualityReview = updateReviewProofs(runPayload.qualityReview);
              }
              if (Array.isArray(runPayload.reviewHistory) && runPayload.reviewHistory.length) {
                const lastIdx = runPayload.reviewHistory.length - 1;
                runPayload.reviewHistory[lastIdx] = updateReviewProofs(
                  runPayload.reviewHistory[lastIdx]
                );
              }
              this.db
                .prepare('UPDATE agent_runs SET payload=? WHERE id=?')
                .run(JSON.stringify(runPayload), p.runId);
            }
          } else {
            delete residual.splitApproval;
          }
          this.db
            .prepare('UPDATE proposals SET payload=?,updated_at=? WHERE id=?')
            .run(JSON.stringify(residual), at, p.id);
        }
      },
    });
  }

  archiveStaleProposals(ontologyId, { keepRunIds = [], proposalIds = null } = {}) {
    const ontology = this.snapshot.records.find(r => r.id === ontologyId && r.kind === 'ontology');
    if (!ontology) fail('本体不存在', 404);
    const epoch = ontology.epoch || 0;
    const keepSet = new Set(Array.isArray(keepRunIds) ? keepRunIds : []);
    const explicitIds = Array.isArray(proposalIds) ? new Set(proposalIds) : null;
    const pendingRows = this.db
      .prepare(
        "SELECT id, payload FROM proposals WHERE ontology=? AND state='pending' ORDER BY rowid"
      )
      .all(ontologyId);
    const at = now();
    const toArchive = [];
    if (explicitIds) {
      for (const row of pendingRows) {
        if (!explicitIds.has(row.id)) continue;
        toArchive.push({
          id: row.id,
          payload: JSON.parse(row.payload),
          reason: '人工清理未完结草稿',
          by: 'local-user',
        });
      }
    } else {
      const hasRuns = !!this.db
        .prepare("SELECT 1 FROM sqlite_master WHERE name='agent_runs'")
        .get();
      const allRuns = hasRuns
        ? this.db
            .prepare(
              'SELECT rowid, id, status, payload FROM agent_runs WHERE ontology=? ORDER BY rowid'
            )
            .all(ontologyId)
            .map(r => ({
              rowid: r.rowid,
              id: r.id,
              status: r.status,
              payload: JSON.parse(r.payload),
            }))
        : [];
      const runsById = new Map(allRuns.map(r => [r.id, r]));
      const activeReplacementRuns = allRuns.filter(
        r =>
          !['stopped', 'failed'].includes(r.status) &&
          !r.payload.legacy &&
          !r.payload.archivedAt &&
          !r.payload.revokedMaterial &&
          (r.payload.epoch || 0) === epoch &&
          r.payload.taskType !== 'overview' &&
          Array.isArray(r.payload.sourceIds) &&
          r.payload.sourceIds.length > 0
      );
      const isUnreviewedOrStaleDraft = (run, p) => {
        const review = ['running', 'error'].includes(run.payload.qualityReview?.verdict)
          ? run.payload.reviewHistory?.at(-1)
          : run.payload.qualityReview;
        if (!review) return true;
        const signed = withSavedProofs(this.db, p.runId, review) || review;
        if (approvedRecords(p, signed).length > 0) return false;
        const hasOpenHumanQuestion = (review.findings || []).some(
          f =>
            f.severity === 'needs_human' && (!f.proposalIds?.length || f.proposalIds.includes(p.id))
        );
        return !hasOpenHumanQuestion;
      };
      const isReplacedByNewerSourceRun = (run, p) => {
        const sids = run.payload.sourceIds || [];
        if (!sids.length || run.payload.taskType === 'overview') return false;
        if (!isUnreviewedOrStaleDraft(run, p)) return false;
        return activeReplacementRuns.some(
          newer =>
            newer.rowid > run.rowid &&
            ['completed', 'partial', 'running', 'reading', 'queued'].includes(newer.status) &&
            (!run.payload.batchId || newer.payload.batchId !== run.payload.batchId) &&
            sids.every(sid => newer.payload.sourceIds.some(nsid => this.data.sameSource(sid, nsid)))
        );
      };
      for (const row of pendingRows) {
        const p = JSON.parse(row.payload);
        if (!p.runId || keepSet.has(p.runId)) continue;
        const run = runsById.get(p.runId);
        let reason = null;
        if (!run) {
          reason = '所属任务不存在或已清理';
        } else if (
          run.payload.legacy ||
          run.payload.archivedAt ||
          run.payload.revokedMaterial ||
          (run.payload.epoch || 0) !== epoch
        ) {
          reason = '所属任务已归档或材料已撤销';
        } else if (run.status === 'stopped') {
          reason = '所属任务已停止';
        } else if (run.status === 'failed') {
          reason = '所属任务执行失败';
        } else if (isReplacedByNewerSourceRun(run, p)) {
          reason = '已被同资料更新任务替代';
        } else if (['waiting', 'interrupted'].includes(run.status)) {
          if (isUnreviewedOrStaleDraft(run, p)) {
            reason = '陈旧暂停未审草稿自动归档';
          }
        }
        if (reason) {
          toArchive.push({ id: row.id, payload: p, reason, by: 'archive-cleanup' });
        }
      }
    }
    if (toArchive.length) {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const stmt = this.db.prepare(
          "UPDATE proposals SET payload=?, state='dismissed', updated_at=? WHERE id=? AND ontology=? AND state='pending'"
        );
        for (const item of toArchive) {
          const nextPayload = {
            ...item.payload,
            archivedAt: at,
            dismissedReason: item.reason,
            review: {
              decision: 'dismissed',
              reason: item.reason,
              at,
              by: item.by,
            },
          };
          stmt.run(JSON.stringify(nextPayload), at, item.id, ontologyId);
        }
        this.db.exec('COMMIT');
      } catch (error) {
        if (this.db.isTransaction) this.db.exec('ROLLBACK');
        throw error;
      }
    }
    const archivedProposalIds = toArchive.map(item => item.id);
    return {
      archivedCount: archivedProposalIds.length,
      archivedProposalIds,
      keptCount: pendingRows.length - archivedProposalIds.length,
    };
  }

  refreshProposalBases(ontologyId, proposalId) {
    const ontology = this.snapshot.records.find(r => r.id === ontologyId && r.kind === 'ontology');
    if (!ontology) fail('本体不存在', 404);
    const row = this.db
      .prepare("SELECT payload FROM proposals WHERE id=? AND ontology=? AND state='pending'")
      .get(proposalId, ontologyId);
    if (!row) fail('待确认建议不存在或已处理', 404);
    const prior = JSON.parse(row.payload);
    if (prior.type === 'conflict') fail('分歧建议请通过裁决入口处理', 409);
    const current = new Map(this.snapshot.records.map(r => [r.id, r]));
    const editedIds = new Set((prior.records || []).map(r => r.id));
    const nextRecords = (prior.records || []).map(r => {
      const existing = current.get(r.id);
      if (!existing) return r;
      if (
        existing.status === 'deleted' ||
        existing.mergedInto ||
        existing.kind !== r.kind ||
        !inOntology(existing, ontologyId)
      )
        fail(`目标对象「${existing.name || r.name || r.id}」已删除或归属已变更，无法刷新基线`, 409);
      if (hash(existing) === (prior.baseHashes?.[r.id] ?? null)) return r;
      const merged = mergeReviewedRecord(existing, r);
      if (!merged)
        fail(`目标对象「${existing.name || r.name || r.id}」存在语义冲突，请重新核对`, 409);
      const clean = { ...r, evidence: merged.evidence };
      if (merged.aliases) clean.aliases = merged.aliases;
      if (merged.fields) clean.fields = merged.fields;
      if (merged.name) clean.name = merged.name;
      return clean;
    });
    const siblingObjects = prior.runId
      ? this.db
          .prepare(
            "SELECT payload FROM proposals WHERE ontology=? AND state='pending' AND id<>? AND json_extract(payload,'$.runId')=?"
          )
          .all(ontologyId, proposalId, prior.runId)
          .flatMap(r => JSON.parse(r.payload).records || [])
          .filter(r => r?.id && !editedIds.has(r.id))
      : [];
    const siblingObjectIds = new Set(siblingObjects.map(r => r.id));
    const refs = new Set(nextRecords.flatMap(candidateRefs));
    for (const value of nextRecords)
      if (value.kind !== 'type')
        for (const type of registry(this.snapshot.records))
          if (type.typeKey === value.kind) refs.add(type.id);
    for (const refId of refs) {
      if (editedIds.has(refId)) continue;
      const target = current.get(refId);
      if (!target) {
        if ((prior.baseHashes?.[refId] ?? null) === null && siblingObjectIds.has(refId)) continue;
        fail(`关联对象「${refId}」已删除或不存在，无法刷新基线`, 409);
      }
      if (target.status === 'deleted' || target.mergedInto || !inOntology(target, ontologyId))
        fail(`关联对象「${target.name || refId}」已删除或移出当前本体，无法刷新基线`, 409);
    }
    const combined = replace(this.snapshot.records, [...siblingObjects, ...nextRecords]);
    for (const r of nextRecords) this.validate(r, combined);
    const nextBaseHashes = Object.fromEntries([...refs].map(id => [id, hash(current.get(id))]));
    const at = now();
    const updated = {
      ...prior,
      records: nextRecords,
      baseHashes: nextBaseHashes,
      basesRefreshedAt: at,
    };
    const hasRuns =
      prior.runId && this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='agent_runs'").get();
    const runRow =
      hasRuns && this.db.prepare('SELECT payload FROM agent_runs WHERE id=?').get(prior.runId);
    let runPayload = runRow ? JSON.parse(runRow.payload) : null;
    if (runPayload) {
      const activeReview = ['running', 'error'].includes(runPayload.qualityReview?.verdict)
        ? runPayload.reviewHistory?.at(-1)
        : runPayload.qualityReview;
      const signedBefore = activeReview
        ? withSavedProofs(this.db, prior.runId, activeReview) || activeReview
        : null;
      const previouslyApproved = signedBefore ? approvedRecords(prior, signedBefore) : [];
      if (previouslyApproved.length) {
        const nextProofs = recordReviewProofs(updated);
        const priorHash = proposalHash(prior);
        const updatedHash = proposalHash(updated);
        const patchReview = q => {
          if (!q || typeof q !== 'object') return q;
          const hydrated = withSavedProofs(this.db, prior.runId, q) || q;
          const recordProofs = { ...(hydrated.recordProofs || {}) };
          const verificationByRecord = hydrated.verificationByRecord
            ? { ...hydrated.verificationByRecord }
            : undefined;
          for (const recId of previouslyApproved) {
            if (nextProofs[recId]) recordProofs[recId] = nextProofs[recId];
            const vKey = prior.id + '/' + recId;
            if (verificationByRecord?.[vKey] && nextProofs[recId]) {
              verificationByRecord[vKey] = {
                ...verificationByRecord[vKey],
                proof: nextProofs[recId],
              };
            }
          }
          const proposalHashes = q.proposalHashes ? { ...q.proposalHashes } : undefined;
          if (
            proposalHashes?.[prior.id] === priorHash &&
            previouslyApproved.length === updated.records.length
          ) {
            proposalHashes[prior.id] = updatedHash;
          }
          return {
            ...q,
            ...(proposalHashes ? { proposalHashes } : {}),
            recordProofs,
            ...(verificationByRecord ? { verificationByRecord } : {}),
          };
        };
        if (updated.splitApproval) {
          updated.splitApproval = {
            ...updated.splitApproval,
            ids: previouslyApproved,
            remainingHash: updatedHash,
          };
        }
        if (runPayload.qualityReview) {
          runPayload.qualityReview = patchReview(runPayload.qualityReview);
        }
        if (Array.isArray(runPayload.reviewHistory) && runPayload.reviewHistory.length) {
          const lastIdx = runPayload.reviewHistory.length - 1;
          runPayload.reviewHistory[lastIdx] = patchReview(runPayload.reviewHistory[lastIdx]);
        }
      } else {
        runPayload = null;
      }
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (runPayload) {
        this.db
          .prepare('UPDATE agent_runs SET payload=? WHERE id=?')
          .run(JSON.stringify(runPayload), prior.runId);
      }
      this.db
        .prepare('UPDATE proposals SET payload=?, updated_at=? WHERE id=? AND ontology=?')
        .run(JSON.stringify(updated), at, proposalId, ontologyId);
      this.db.exec('COMMIT');
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
    const readyRecords =
      reviewWork(this.db, [{ ...updated, state: 'pending', targetChanged: false }]).readyRecords[
        updated.id
      ] || [];
    return {
      proposalId: updated.id,
      expectedHash: hash(updated),
      targetChanged: false,
      changedReferences: [],
      readyRecords,
    };
  }

  review(input, context, op) {
    if (context.actor !== 'human') fail('建议采纳需要人工操作', 403);
    const row = this.db
      .prepare("SELECT * FROM proposals WHERE id=? AND state='pending'")
      .get(input.proposalId);
    if (!row) fail('这项建议已处理', 409);
    const proposal = JSON.parse(row.payload);
    if (input.expectedHash && input.expectedHash !== hash(proposal))
      fail('建议已修订，请重新读取后核对', 409);
    if (
      input.reason !== undefined &&
      (typeof input.reason !== 'string' || input.reason.length > 12000)
    )
      fail('处理意见格式无效');
    if (
      input.decision === 'accepted' &&
      proposal.runId &&
      proposal.records?.some(r => r.kind === 'ontology') &&
      this.db
        .prepare(
          "SELECT 1 FROM agent_runs WHERE id=? AND json_extract(payload,'$.taskType')='overview' AND json_extract(payload,'$.contract.version')>=7"
        )
        .get(proposal.runId)
    )
      return this.publishReviewed(
        {
          ontologyId: proposal.ontologyId,
          reason: input.reason,
          proposals: [{ id: proposal.id, expectedHash: hash(proposal) }],
        },
        context,
        op
      );
    if (
      input.decision === 'accepted' &&
      proposal.runId &&
      manualOntology(this, proposal.ontologyId)
    ) {
      const targetChanged =
        this.proposalChangedReferences(proposal, new Map(this.snapshot.records.map(r => [r.id, r])))
          .length > 0;
      const eligible = reviewWork(this.db, [{ ...proposal, state: 'pending', targetChanged }])
        .readyRecords[proposal.id];
      if (!eligible?.length) fail('当前候选尚未通过独立审查，或仍在执行中，请等待复审', 409);
      if (eligible.length !== proposal.records.length)
        return this.publishReviewed(
          {
            ontologyId: proposal.ontologyId,
            proposals: [
              { id: proposal.id, expectedHash: input.expectedHash, recordIds: input.recordIds },
            ],
          },
          context,
          op
        );
    }
    const reviewed = {
      ...proposal,
      review: { decision: input.decision, reason: input.reason || '', at: now(), by: 'local-user' },
    };
    if (proposal.type === 'conflict') fail('请使用分歧裁决入口');
    if (!['accepted', 'dismissed'].includes(input.decision)) fail('处理方式无效');
    if (input.decision === 'dismissed')
      return this.runtimeCommit(
        op,
        { ...this.publication(), proposalId: row.id, state: 'dismissed' },
        () => {
          this.db
            .prepare('UPDATE proposals SET payload=?,state=?,updated_at=? WHERE id=?')
            .run(JSON.stringify(reviewed), 'dismissed', now(), row.id);
        }
      );
    const changes = this.proposalChangedReferences(
      proposal,
      new Map(this.snapshot.records.map(record => [record.id, record]))
    );
    if (changes.length)
      fail(
        `建议涉及的对象「${changes.map(item => item.name).join('、')}」已修改，请重新核对后确认`,
        409
      );
    const records = proposal.records.map(value => {
      const existing = this.snapshot.records.find(record => record.id === value.id);
      const combined =
        existing && proposal.runId && hash(existing) !== (proposal.baseHashes?.[value.id] ?? null)
          ? mergeReviewedRecord(existing, value)
          : value;
      if (!combined) fail('同编号候选已变化，请重新核对', 409);
      return this.normalize(combined, existing, {
        ...context,
        reviewedEvidence: context.actor === 'human' ? 'replace' : 'replace-same-source',
      });
    });
    const combined = replace(this.snapshot.records, records);
    for (const record of records)
      if (
        record.kind === 'ontology' &&
        changedOverview(
          record,
          this.snapshot.records.find(item => item.id === record.id)
        )
      )
        record.overviewMeta.basis = this.overviewBasis(record.overview, combined);
    for (const record of combined) this.validate(record, combined);
    return this.publish(combined, {
      action: 'review',
      recordId: records[0]?.id || row.id,
      changedIds: records.map(record => record.id),
      proposalId: row.id,
      proposalState: 'accepted',
      op,
      actor: 'human',
      effects: () =>
        this.db
          .prepare('UPDATE proposals SET payload=? WHERE id=?')
          .run(JSON.stringify(reviewed), row.id),
      resultData: { adoptedIds: records.map(record => record.id) },
    });
  }

  submitContribution(input) {
    if (!validId(input.operationId) || !['information', 'conflict'].includes(input.kind))
      fail('建议编号或类别无效');
    if (
      !this.snapshot.records.some(
        record => record.id === input.ontologyId && record.kind === 'ontology'
      )
    )
      fail('本体不存在');
    if (!plain(input.summary) || String(input.summary).length > 12000) fail('请说明新信息或分歧');
    if (
      input.kind === 'conflict' &&
      !this.snapshot.records.some(
        record =>
          record.id === input.targetId &&
          record.kind === 'claim' &&
          record.ontologyId === input.ontologyId
      )
    )
      fail('请选择分歧对应的知识条目');
    const payload = {
      summary: input.summary,
      targetId: input.targetId || null,
      evidence: input.evidence || [],
      proposedRecord: input.record || null,
      knownTimes: input.knownTimes || {},
      scope: input.scope || {},
      submittedBy: String(input.submittedBy || '其他 Agent').slice(0, 100),
    };
    if (Buffer.byteLength(JSON.stringify(payload)) > 60000) fail('单条建议过大，请拆分');
    const prior = this.db.prepare('SELECT * FROM contributions WHERE id=?').get(input.operationId);
    if (prior) {
      if (
        prior.ontology !== input.ontologyId ||
        prior.kind !== input.kind ||
        canonical(JSON.parse(prior.payload).submitted) !== canonical(payload)
      )
        fail('操作编号已用于不同建议', 409);
      return { id: prior.id, state: prior.state };
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare('INSERT INTO contributions VALUES(?,?,?,?,?,?,?)')
        .run(
          input.operationId,
          input.ontologyId,
          input.kind,
          'pending',
          JSON.stringify({ submitted: payload }),
          now(),
          now()
        );
      this.db
        .prepare('INSERT INTO agent_events VALUES(?,?,?,?,?,?)')
        .run(
          `contribution-${input.operationId}`,
          input.ontologyId,
          'contribution',
          JSON.stringify({ contributionId: input.operationId }),
          'pending',
          now()
        );
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return { id: input.operationId, state: 'pending' };
  }

  contributions(ontologyId) {
    return this.db
      .prepare('SELECT * FROM contributions WHERE ontology=? ORDER BY created_at DESC')
      .all(ontologyId)
      .map(row => ({
        id: row.id,
        ontologyId: row.ontology,
        kind: row.kind,
        state: row.state,
        ...JSON.parse(row.payload),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      }));
  }
  setContribution(id, state, patch) {
    const row = this.db.prepare('SELECT payload FROM contributions WHERE id=?').get(id);
    if (!row) fail('信息建议不存在');
    this.db
      .prepare('UPDATE contributions SET state=?,payload=?,updated_at=? WHERE id=?')
      .run(state, JSON.stringify({ ...JSON.parse(row.payload), ...patch }), now(), id);
  }

  verifyConflict(input, context, op) {
    const row = this.db
      .prepare("SELECT * FROM contributions WHERE id=? AND kind='conflict' AND state='pending'")
      .get(input.contributionId);
    if (!row) fail('待核对的分歧建议不存在', 404);
    const contribution = JSON.parse(row.payload).submitted;
    const left = this.snapshot.records.find(record => record.id === contribution.targetId);
    if (!left || left.state !== 'adopted') fail('原知识条目状态已变化，请核对最新内容', 409);
    const right = this.normalize(input.alternative, null, context);
    if (
      right.kind !== 'claim' ||
      right.ontologyId !== row.ontology ||
      this.snapshot.records.some(record => record.id === right.id)
    )
      fail('对照知识条目需要同一本体内的新编号');
    if (!plain(input.reason)) fail('核对分歧需要说明依据');
    this.verifyEvidence(left, context, { requireAll: true });
    this.verifyEvidence(right, context, { requireAll: true });
    this.validate(right, [...this.snapshot.records, right]);
    const comparison = compareContexts(left, right),
      outcome = input.outcome;
    if (['historical_change', 'different_scope', 'consistent'].includes(outcome)) {
      if (comparison.kind !== outcome) fail('已知时间和范围不足以自动解释分歧，请保留待确认');
      const policy = adoptionPolicy(right, null, {
        actor: context.actor,
        verification: input.verification,
      });
      const proposal =
        outcome !== 'consistent' && policy.review.length
          ? this.proposal(
              [right],
              { ...input, ontologyId: row.ontology, runId: context.runId },
              policy.review
            )
          : null;
      const adopted = outcome !== 'consistent' && !proposal;
      const result = {
        outcome,
        adoptedIds: adopted ? [right.id] : [],
        proposalIds: proposal ? [proposal.id] : [],
      };
      const effects = () => {
        if (proposal) this.insertProposal(proposal);
        this.setContribution(row.id, 'explained', {
          ...result,
          reason: input.reason,
          comparison,
          alternative: right,
          checkedBy: context.actor,
          checkedAt: now(),
        });
      };
      return adopted
        ? this.publish(replace(this.snapshot.records, [right]), {
            action: 'explain-conflict',
            recordId: right.id,
            changedIds: [right.id],
            actor: context.actor,
            runId: context.runId,
            op,
            effects,
            resultData: result,
          })
        : this.runtimeCommit(op, { ...this.publication(), ...result }, effects);
    }
    if (outcome !== 'needs_review') fail('分歧处理结果无效');
    const conflictId = randomUUID();
    const values = [left, right].map(record => ({
      ...record,
      state: 'contested',
      conflictId,
      updatedAt: now(),
      version: (record.version || 0) + 1,
    }));
    const proposal = this.proposal(
      values,
      { ...input, ontologyId: row.ontology, runId: context.runId, title: `裁决：${left.name}` },
      [input.reason],
      'conflict'
    );
    proposal.conflictId = conflictId;
    proposal.originalId = left.id;
    proposal.alternativeId = right.id;
    // Compare approval against the contested versions actually published in this transaction.
    proposal.baseHashes = Object.fromEntries(values.map(record => [record.id, hash(record)]));
    return this.publish(replace(this.snapshot.records, values), {
      action: 'verify-conflict',
      recordId: left.id,
      changedIds: values.map(record => record.id),
      actor: context.actor,
      runId: context.runId,
      op,
      resultData: { proposalId: proposal.id, outcome },
      effects: () => {
        this.insertProposal(proposal);
        this.setContribution(row.id, 'review', {
          proposalId: proposal.id,
          reason: input.reason,
          checkedAt: now(),
        });
      },
    });
  }

  resolveConflict(input, context, op) {
    if (context.actor !== 'human') fail('未解释的分歧需要用户裁决', 403);
    const row = this.db
      .prepare("SELECT * FROM proposals WHERE id=? AND state='pending'")
      .get(input.proposalId);
    const proposal = row && JSON.parse(row.payload);
    if (proposal?.type !== 'conflict') fail('待裁决分歧不存在', 404);
    if (
      !['original', 'alternative', 'both', 'neither'].includes(input.choice) ||
      !plain(input.reason)
    )
      fail('请选择结论并说明裁决依据');
    for (const [id, value] of Object.entries(proposal.baseHashes))
      if (hash(this.snapshot.records.find(record => record.id === id)) !== value)
        fail('争议知识条目已更新，请重新核对', 409);
    if (input.choice === 'both' && (!input.adjustments || !input.adjustments.length))
      fail('保留双方时需要明确各自的适用范围或时间');
    const values = proposal.records.map(old => {
      const existing = this.snapshot.records.find(record => record.id === old.id),
        adjustment = input.adjustments?.find(value => value.id === old.id) || {};
      const chosen =
        input.choice === 'both' ||
        (input.choice === 'original' && old.id === proposal.originalId) ||
        (input.choice === 'alternative' && old.id === proposal.alternativeId);
      const record = this.normalize(
        {
          ...existing,
          ...adjustment,
          state: chosen ? 'adopted' : 'withdrawn',
          resolution: { reason: input.reason, at: now(), choice: input.choice },
        },
        existing,
        context
      );
      delete record.conflictId;
      return record;
    });
    if (
      input.choice === 'both' &&
      compareContexts(values[0], values[1]).kind === 'needs_review' &&
      !input.exceptionAcknowledged
    )
      fail('双方仍有重叠，请说明例外关系或调整时间范围');
    const combined = replace(this.snapshot.records, values);
    values.forEach(record => this.validate(record, combined));
    return this.publish(combined, {
      action: 'resolve-conflict',
      recordId: values[0].id,
      changedIds: values.map(record => record.id),
      proposalId: row.id,
      proposalState: 'accepted',
      actor: 'human',
      op,
      effects: () => {
        if (proposal.contributionId)
          this.setContribution(proposal.contributionId, 'resolved', {
            choice: input.choice,
            reason: input.reason,
          });
      },
    });
  }

  mergePeople(input, context, op) {
    if (context.actor !== 'human') fail('身份合并需要用户确认', 403);
    const from = this.snapshot.records.find(
      record => record.id === input.fromId && record.kind === 'person'
    );
    const into = this.snapshot.records.find(
      record => record.id === input.intoId && record.kind === 'person'
    );
    if (
      !from ||
      !into ||
      from.id === into.id ||
      from.mergedInto ||
      into.mergedInto ||
      !plain(input.reason)
    )
      fail('请选择两位不同人员并说明身份合并依据');
    if (from.fields.openId && into.fields.openId && from.fields.openId !== into.fields.openId)
      fail('两个明确的飞书身份不同，不能合并');
    const target = {
      ...into,
      fields: { ...into.fields, openId: into.fields.openId || from.fields.openId || '' },
      ontologyIds: [...new Set([...into.ontologyIds, ...from.ontologyIds])],
      aliases: [...new Set([...into.aliases, ...from.aliases, from.name])],
      evidence: unique([...into.evidence, ...from.evidence]),
      identityStatus: 'confirmed',
      provenance: 'human',
      updatedAt: now(),
    };
    const archived = {
      ...from,
      fields: { ...from.fields, openId: '' },
      mergedInto: into.id,
      mergeReason: input.reason,
      updatedAt: now(),
    };
    const changed = [target, archived];
    for (const record of this.snapshot.records)
      if (record.kind === 'claim' && recordRefs(record).includes(from.id)) {
        const next = { ...record };
        for (const key of ['objectId', 'personId', 'fromId', 'toId'])
          if (next[key] === from.id) next[key] = into.id;
        changed.push(this.normalize(next, record, context));
      }
    const combined = replace(this.snapshot.records, changed);
    combined.forEach(record => this.validate(record, combined));
    return this.publish(combined, {
      action: 'merge-people',
      recordId: into.id,
      changedIds: changed.map(record => record.id),
      actor: 'human',
      op,
    });
  }

  // Source snapshots are immutable. Citation checks record access and any change of location.
  saveSource(source, snapshot = null, options = {}) {
    const saved = super.saveSource(source, snapshot, options);
    if (snapshot?.people?.length && !saved.archiveOnly) this.ingestRoster(saved, snapshot);
    return saved;
  }

  ingestRoster(source, snapshot) {
    if (this.sharedIdentities) return;
    const values = [];
    for (const appearance of snapshot.people || []) {
      if (
        !/^ou_[a-zA-Z0-9]+$/.test(appearance.openId || '') ||
        !appearance.aliases?.some(alias => typeof alias === 'string' && alias.trim())
      )
        continue;
      const aliases = [
        ...new Set(
          appearance.aliases
            .filter(alias => typeof alias === 'string' && alias.trim())
            .map(alias => alias.trim())
        ),
      ];
      const existing = this.snapshot.records.find(
        record =>
          record.kind === 'person' &&
          !record.mergedInto &&
          record.fields?.openId === appearance.openId
      );
      if (
        existing &&
        existing.ontologyIds.includes(source.ontologyId) &&
        aliases.every(alias => existing.aliases.includes(alias) || existing.name === alias) &&
        existing.evidence.some(
          evidence => evidence.sourceId === source.id && evidence.appearanceId === appearance.openId
        )
      )
        continue;
      values.push({
        ...(existing || {}),
        id: existing?.id || `person-${sha(appearance.openId).slice(0, 32)}`,
        kind: 'person',
        name: existing?.name || aliases[0],
        body: existing?.body || '',
        fields: { ...existing?.fields, openId: appearance.openId },
        ontologyIds: [...new Set([...(existing?.ontologyIds || []), source.ontologyId])],
        aliases: [...new Set([...(existing?.aliases || []), ...aliases])],
        evidence: [
          ...(existing?.evidence || []),
          { sourceId: source.id, snapshotId: source.snapshotId, appearanceId: appearance.openId },
        ],
      });
    }
    for (let offset = 0; offset < values.length; offset += 100)
      this.mutate(
        {
          action: 'batch',
          operationId: `roster-${sha(canonical([source.ontologyId, source.id, source.snapshotId, offset])).slice(0, 40)}`,
          expectedGeneration: this.publication().generation,
          records: values.slice(offset, offset + 100),
          reason: '从来源中的真实人员出现记录建立参考名册；身份与任职保持未核实',
        },
        { actor: 'agent', ingestion: { sourceId: source.id, snapshotId: source.snapshotId } }
      );
  }

  checkSource(sourceId, { runId = null, semanticAssessment = null, ontologyId = null } = {}) {
    return this.mutate(
      {
        action: 'checkSource',
        operationId: randomUUID(),
        expectedGeneration: this.publication().generation,
        sourceId,
        semanticAssessment,
        ontologyId,
      },
      { actor: 'agent', runId }
    );
  }

  checkSourcePublication(
    sourceId,
    { runId = null, semanticAssessment = null, ontologyId = null, op } = {}
  ) {
    const source = this.getSource(sourceId, ontologyId);
    ontologyId ||= source?.ontologyId;
    if (!ontologyId || !this.hasSource(ontologyId, sourceId)) fail('请选择资料关联的本体');
    if (!source?.snapshotId) fail('来源尚未读取');
    if (source.lastReadError) fail('最近一次来源读取失败，不能记为成功核对');
    const snapshot = this.readSnapshot(source.snapshotId),
      records = [],
      checks = [];
    for (const original of this.snapshot.records) {
      if (!inOntology(original, ontologyId)) continue;
      const evidence = (original.evidence || []).filter(
        item => this.data.sameSource(item.sourceId, source.id) && !item.appearanceId
      );
      if (!evidence.length) continue;
      const updates = [];
      let needsReview = false;
      for (const item of evidence) {
        const previous = this.readSnapshot(item.snapshotId),
          comparison = compareSnapshots(previous, snapshot);
        const priorImage =
          item.imageId && (previous.media || []).find(image => image.id === item.imageId);
        const located = item.imageId
          ? (snapshot.media || []).find(
              image => image.id === item.imageId && image.asset === priorImage?.asset
            )
          : locateQuote(snapshot, item);
        const assessed =
          semanticAssessment?.outcome === 'no_semantic_change' &&
          plain(semanticAssessment.reason) &&
          semanticAssessment.recordIds?.includes(original.id);
        const safe =
          located &&
          (comparison.kind === 'unchanged' || comparison.kind === 'parser_only' || assessed);
        if (safe) {
          if (
            item.snapshotId !== source.snapshotId ||
            (item.imageId || item.blockId) !== located.id
          ) {
            const updated = {
              ...item,
              snapshotId: source.snapshotId,
              ...(item.imageId ? { imageId: located.id } : { blockId: located.id }),
            };
            if (!original.evidence.some(saved => canonical(saved) === canonical(updated)))
              updates.push(updated);
          }
        } else needsReview = true;
        checks.push({
          recordId: original.id,
          kind: safe ? (updates.length ? 'reanchored' : 'checked') : 'needs_review',
          payload: {
            comparison: comparison.kind,
            priorSnapshotId: item.snapshotId,
            reason: assessed ? semanticAssessment.reason : null,
          },
        });
      }
      if (updates.length)
        records.push({
          ...currentKnowledgeRecord(original),
          evidence: unique([...original.evidence, ...updates]),
          updatedAt: now(),
          version: (original.version || 0) + 1,
        });
      if (needsReview) {
        const id = `source-check-${sha(canonical([source.id, source.snapshotId, original.id])).slice(0, 32)}`;
        if (!this.db.prepare('SELECT 1 FROM contributions WHERE id=?').get(id))
          this.submitContribution({
            operationId: id,
            ontologyId: source.ontologyId,
            kind: 'information',
            targetId: original.id,
            summary: `来源修订后需要重新核对「${original.name}」的事实、范围与时间。`,
            evidence: original.evidence,
            submittedBy: '来源维护',
          });
      }
    }
    const effects = () => {
      for (const check of checks)
        this.db
          .prepare(
            'INSERT INTO evidence_checks(record_id,source_id,snapshot_id,kind,payload,checked_at) VALUES(?,?,?,?,?,?)'
          )
          .run(
            check.recordId,
            source.id,
            source.snapshotId,
            check.kind,
            JSON.stringify({ ...check.payload, runId }),
            now()
          );
      if (records.length)
        this.notice(source.ontologyId, 'citation', `已更新 ${records.length} 项原文引用`, {
          sourceId,
          recordIds: records.map(record => record.id),
        });
    };
    const result = {
      checked: checks.filter(check => check.kind !== 'needs_review').length,
      needsReview: checks.filter(check => check.kind === 'needs_review').length,
      updatedIds: records.map(record => record.id),
    };
    if (records.length)
      return this.publish(replace(this.snapshot.records, records), {
        action: 'reanchor',
        recordId: records[0].id,
        changedIds: records.map(record => record.id),
        actor: 'agent',
        runId,
        effects,
        op,
        resultData: result,
      });
    return this.runtimeCommit(op, result, effects);
  }

  summary(
    ontologyId,
    { objectId = null, projectId = objectId ? 'all' : null, now: at = new Date() } = {}
  ) {
    const claims = assessedClaims(this, {
      ontologyId,
      projectId,
      objectId,
      now: at,
      includeAll: true,
    });
    const usable = claims.filter(claim => claim.usable);
    const groups = new Map();
    for (const claim of usable) {
      const key = claim.objectId || claim.orgUnitId || claim.fromId;
      if (!groups.has(key))
        groups.set(key, {
          objectId: key,
          title: this.snapshot.records.find(record => record.id === key)?.name || '业务知识',
          paragraphs: [],
        });
      groups.get(key).paragraphs.push({
        text: claim.text,
        claimId: claim.id,
        evidence: claim.evidence,
        applicability: claim.applicability,
      });
    }
    return {
      ontologyId,
      projectId,
      objectId,
      document: !projectId && !objectId ? this.overviewDocument(ontologyId) : null,
      generation: this.publication().generation,
      generatedAt: at.toISOString(),
      method: '从当前可用知识条目汇编，可按原始知识条目重新生成',
      groups: [...groups.values()],
      pending: claims
        .filter(claim => claim.effectiveState === 'contested')
        .map(claim => ({
          id: claim.id,
          name: claim.name,
          text: claim.text,
          evidence: claim.evidence,
        })),
      future: claims
        .filter(claim => claim.applicability.status === 'future')
        .map(claim => ({ id: claim.id, name: claim.name, validFrom: claim.validFrom })),
      count: usable.length,
    };
  }

  reviewProposals(ontologyId) {
    const resetAt =
      this.snapshot.records.find(r => r.id === ontologyId && r.kind === 'ontology')?.resetAt || '';
    const pendingRows = this.db
      .prepare(
        "SELECT rowid,payload,state FROM proposals WHERE ontology=? AND state='pending' ORDER BY rowid"
      )
      .all(ontologyId);
    const recentFinalized = this.db
      .prepare(
        `SELECT rowid,payload,state FROM proposals
         WHERE ontology=? AND state IN ('accepted','dismissed')
           AND (?='' OR updated_at>=?)
         ORDER BY rowid DESC LIMIT 50`
      )
      .all(ontologyId, resetAt, resetAt)
      .reverse();
    return [...pendingRows, ...recentFinalized]
      .sort((a, b) => a.rowid - b.rowid)
      .map(row => ({ ...JSON.parse(row.payload), state: row.state }));
  }

  getProposal(ontologyId, id) {
    const row = this.db
      .prepare('SELECT payload,state FROM proposals WHERE ontology=? AND id=?')
      .get(ontologyId, id);
    return row ? { ...JSON.parse(row.payload), state: row.state } : null;
  }

  reviewWorkspace(ontologyId, { pendingOnly = true, includeHistoryProposals = false } = {}) {
    const recordsById = new Map(this.snapshot.records.map(record => [record.id, record]));
    const projectHistory = this.#generationHistoryCache();
    let rows;
    if (pendingOnly) {
      rows = this.db
        .prepare(
          "SELECT rowid,payload,state FROM proposals WHERE ontology=? AND state='pending' ORDER BY rowid"
        )
        .all(ontologyId);
    } else if (includeHistoryProposals) {
      rows = this.db
        .prepare('SELECT rowid,payload,state FROM proposals WHERE ontology=? ORDER BY rowid')
        .all(ontologyId);
    } else {
      const resetAt =
        this.snapshot.records.find(r => r.id === ontologyId && r.kind === 'ontology')?.resetAt ||
        '';
      const pendingRows = this.db
        .prepare(
          "SELECT rowid,payload,state FROM proposals WHERE ontology=? AND state='pending' ORDER BY rowid"
        )
        .all(ontologyId);
      const recentFinalized = this.db
        .prepare(
          `SELECT rowid,payload,state FROM proposals
           WHERE ontology=? AND state IN ('accepted','dismissed')
             AND (?='' OR updated_at>=?)
           ORDER BY rowid DESC LIMIT 50`
        )
        .all(ontologyId, resetAt, resetAt)
        .reverse();
      rows = [...pendingRows, ...recentFinalized].sort((a, b) => a.rowid - b.rowid);
    }
    const proposals = rows.map(row => {
      const proposal = JSON.parse(row.payload);
      const changedReferences =
        row.state === 'pending'
          ? this.proposalChangedReferences(proposal, recordsById, projectHistory)
          : [];
      return {
        ...proposal,
        expectedHash: hash(proposal),
        state: row.state,
        targetChanged: changedReferences.length > 0,
        changedReferences,
        referenceHashes: Object.fromEntries(
          changedReferences.map(ref => [ref.id, hash(recordsById.get(ref.id))])
        ),
      };
    });
    const work = reviewWork(this.db, proposals, undefined, { completeQueue: true });
    const byId = new Map(proposals.map(p => [p.id, p]));
    work.evidenceRequests = work.evidenceRequests.map(q => ({
      ...q,
      sources: findingSources(q, byId),
    }));
    work.questionGroups = questionGroups(work, proposals);
    work.automatic = this.publicationPolicy(ontologyId);
    if (work.automatic?.enabled) {
      const checks = new Map();
      work.humanPublishIds = proposals
        .filter(
          p =>
            work.readyRecords[p.id] &&
            this.automaticSelection(p, work.readyRecords[p.id], recordsById, checks).length <
              work.readyRecords[p.id].length
        )
        .map(p => p.id);
    }
    work.pendingBusinessCount = pendingBusinessCount(work, proposals);
    work.legacy = !manualOntology(this, ontologyId);
    if (work.legacy) work.manualIds = proposals.filter(p => p.state === 'pending').map(p => p.id);
    return { proposals, work };
  }

  workspacePage(ontologyId, section, review = null, candidateId = '', options = {}) {
    const records = this.snapshot.records.filter(
      record => record.kind === 'ontology' || inOntology(record, ontologyId)
    );
    const types = registry(records);
    const common = {
      schemaVersion: SCHEMA_VERSION,
      sharedIdentities: this.sharedIdentities,
      publication: this.publication(),
      types,
      records: [],
      sources:
        section === 'structure'
          ? []
          : this.sources(ontologyId).map(
              ({ id, title, kind, snapshotId, url, archiveOnly, ontologyId, consumerAllowed }) => ({
                id,
                title,
                kind,
                snapshotId,
                url,
                archiveOnly,
                ontologyId,
                consumerAllowed,
              })
            ),
      proposals: [],
      claims: [],
      jobs: [],
    };
    const directory = record =>
      record.kind === 'ontology'
        ? record
        : { id: record.id, kind: record.kind, name: record.name, projectId: record.projectId };
    const deriveRelationRules = typeList =>
      typeList.flatMap(t =>
        (t.relations || []).flatMap(r =>
          (r.targetTypes || []).map(target => ({
            id: [t.typeKey, r.key, target].join(':'),
            from: t.typeKey,
            to: target,
            key: r.key,
            label: r.label,
          }))
        )
      );
    const computeCounts = (allRecords, allClaims, rulesList = []) => {
      const typeKeys = new Set(types.map(t => t.typeKey));
      const objectsByKind = {};
      const byId = new Map();
      let totalObjects = 0;
      for (const r of allRecords) {
        byId.set(r.id, r);
        if (typeKeys.has(r.kind) && !r.mergedInto) {
          objectsByKind[r.kind] = (objectsByKind[r.kind] || 0) + 1;
          totalObjects++;
        }
      }
      const claimsByType = {};
      let totalClaims = 0;
      let usableClaims = 0;
      let organizationHistoryCount = 0;
      const rules = Object.fromEntries(
        rulesList.map(rule => [rule.id, { total: 0, usable: 0, examples: [] }])
      );
      for (const c of allClaims) {
        if (c.organizationHistory) {
          organizationHistoryCount++;
          continue;
        }
        totalClaims++;
        if (c.usable) usableClaims++;
        const ct = c.claimType || 'fact';
        claimsByType[ct] = (claimsByType[ct] || 0) + 1;
        if (rulesList.length && c.claimType === 'relation' && c.relationType) {
          const fromKind = byId.get(c.fromId)?.kind;
          const toKind = byId.get(c.toId)?.kind;
          if (fromKind && toKind) {
            const ruleId = `${fromKind}:${c.relationType}:${toKind}`;
            const bucket = rules[ruleId];
            if (bucket) {
              bucket.total++;
              if (c.usable) bucket.usable++;
              if (bucket.examples.length < 3) {
                bucket.examples.push({ id: c.id, name: c.name || '', usable: !!c.usable });
              }
            }
          }
        }
      }
      return {
        objectsByKind,
        claimsByType,
        ...(rulesList.length ? { rules } : {}),
        totalObjects,
        totalClaims,
        usableClaims,
        organizationHistoryCount,
      };
    };

    const books = this.organizationBooks(ontologyId);
    if (section === 'review' || section === 'guide' || section === 'structure')
      Object.assign(
        common,
        organizationPolicy(
          ontologyId,
          books,
          section === 'structure' ? [] : common.sources,
          records.filter(r => r.kind === 'claim')
        )
      );
    if (section === 'structure') {
      const relationRules = deriveRelationRules(types);
      const drafts = pendingClaimDrafts(this, ontologyId);
      const allClaims = [null, ...records.filter(r => r.kind === 'project').map(r => r.id)].flatMap(
        projectId => assessedClaims(this, { ontologyId, projectId, includeAll: true }, drafts)
      );
      const { claims: readingClaims, ...readingPolicy } = organizationReading(
        { ...common, records: [], claims: allClaims },
        books,
        ontologyId
      );
      const ontologies = records
        .filter(r => r.kind === 'ontology')
        .map(({ id, kind, name, companyBookId }) => ({
          id,
          kind,
          name,
          companyBookId: companyBookId || null,
        }));
      const schemaRecords = [
        ...ontologies,
        ...records.filter(r => r.kind === 'type').map(currentKnowledgeRecord),
      ];
      const counts = computeCounts(records, readingClaims, relationRules);
      return {
        ...readingPolicy,
        objectTypes: types,
        knowledgeTypes: KNOWLEDGE_TYPES,
        relationRules,
        ontologies,
        records: schemaRecords,
        claims: [],
        counts,
      };
    }
    if (section === 'review') {
      const { proposals, work } = review;
      const full = work.legacy || ontologyId !== 'ops';
      const rows = full
        ? proposals
        : proposals.map(p =>
            p.id === candidateId ? p : { id: p.id, title: p.title, state: p.state }
          );
      const originals = new Set(
        proposals.find(p => p.id === candidateId)?.records.map(r => r.id) || []
      );
      common.records = records.map(r =>
        full || originals.has(r.id) ? currentKnowledgeRecord(r) : directory(r)
      );
      return {
        ...common,
        proposals: rows,
        reviewWork: {
          ...work,
          topics: full
            ? publicationTopics(proposals, work.humanPublishIds || work.readyIds, records)
            : [],
        },
        contributions: work.legacy ? this.contributions(ontologyId) : [],
      };
    }
    if (section === 'guide') {
      const entries = records.map(directory);
      const position = entries.findIndex(r => r.id === ontologyId);
      const allClaims = assessedClaims(this, { ontologyId, projectId: 'all', includeAll: true });
      if (entries[position]?.overviewQuestions?.length) {
        const usable = new Set(
          allClaims.filter(c => c.usable && c.answerPolicy === 'usable').map(c => c.id)
        );
        entries[position] = {
          ...entries[position],
          overviewQuestions: entries[position].overviewQuestions.map(g => ({
            ...g,
            claimIds: g.claimIds.filter(id => usable.has(id)),
          })),
        };
      }
      const { sections } = this.topicCatalog(ontologyId, allClaims);
      return {
        ...common,
        topicSections: sections,
        overviewEnabled: !!this.publicationPolicy(ontologyId)?.overviewEnabled,
        companyBooks: this.companyBookOptions(ontologyId),
        records: entries,
        hasClaims: records.some(record => record.kind === 'claim'),
        summary: { document: this.overviewDocument(ontologyId) },
      };
    }
    const drafts = pendingClaimDrafts(this, ontologyId);
    const claims = [null, ...records.filter(r => r.kind === 'project').map(r => r.id)].flatMap(
      projectId => assessedClaims(this, { ontologyId, projectId, includeAll: true }, drafts)
    );
    if (section === 'knowledge') common.topicCatalog = this.topicCatalog(ontologyId, claims);
    const fullResult = organizationReading(
      { ...common, records: records.map(currentKnowledgeRecord), claims },
      books,
      ontologyId
    );
    if (section === 'graph' && options.slim) {
      const typeKeys = new Set(types.map(t => t.typeKey));
      const slimOntologies = records
        .filter(r => r.kind === 'ontology')
        .map(({ id, kind, name, companyBookId }) => ({
          id,
          kind,
          name,
          companyBookId: companyBookId || null,
        }));
      const slimTypes = fullResult.records.filter(r => r.kind === 'type');
      const slimObjects = fullResult.records
        .filter(r => typeKeys.has(r.kind) && !r.mergedInto)
        .map(
          ({
            id,
            kind,
            name,
            aliases,
            ontologyId: oid,
            projectId,
            status,
            mergedInto,
            fields,
          }) => ({
            id,
            kind,
            name,
            ...(aliases?.length ? { aliases } : {}),
            ontologyId: oid,
            ...(projectId ? { projectId } : {}),
            ...(status ? { status } : {}),
            ...(mergedInto ? { mergedInto } : {}),
            ...(fields?.category ? { fields: { category: fields.category } } : {}),
          })
        );
      const slimProjects = fullResult.records
        .filter(r => r.kind === 'project')
        .map(({ id, kind, name, ontologyId: oid, status }) => ({
          id,
          kind,
          name,
          ontologyId: oid,
          status,
        }));
      const graphClaimAssessments = fullResult.claims.filter(
        c =>
          c.claimType === 'relation' || c.claimType === 'assignment' || c.organizationRefs?.length
      );
      const graphClaimIds = new Set(graphClaimAssessments.map(c => c.id));
      const slimClaimRecords = fullResult.records
        .filter(r => r.kind === 'claim' && graphClaimIds.has(r.id))
        .map(
          ({
            id,
            kind,
            name,
            claimType,
            objectId,
            fromId,
            toId,
            relationType,
            personId,
            roleId,
            orgUnitId,
            scope,
            applicability,
            projectId,
            ontologyId: oid,
            organizationRefs,
          }) => ({
            id,
            kind,
            name,
            claimType,
            ...(objectId ? { objectId } : {}),
            ...(fromId ? { fromId } : {}),
            ...(toId ? { toId } : {}),
            ...(relationType ? { relationType } : {}),
            ...(personId ? { personId } : {}),
            ...(roleId ? { roleId } : {}),
            ...(orgUnitId ? { orgUnitId } : {}),
            ...(scope ? { scope } : {}),
            ...(applicability ? { applicability } : {}),
            ...(projectId ? { projectId } : {}),
            ontologyId: oid,
            ...(organizationRefs?.length ? { organizationRefs } : {}),
          })
        );
      const nodeMap = new Map(slimObjects.map(o => [o.id, o]));
      const degree = new Map();
      const edges = [];
      for (const c of graphClaimAssessments) {
        if (
          c.claimType === 'relation' &&
          c.fromId &&
          c.toId &&
          nodeMap.has(c.fromId) &&
          nodeMap.has(c.toId)
        ) {
          degree.set(c.fromId, (degree.get(c.fromId) || 0) + 1);
          degree.set(c.toId, (degree.get(c.toId) || 0) + 1);
          edges.push({
            id: c.id,
            from: c.fromId,
            to: c.toId,
            type: c.relationType || 'relation',
            label: c.name || c.relationType || '',
            usable: !!c.usable,
          });
        } else if (c.claimType === 'assignment' && c.personId && c.roleId && c.orgUnitId) {
          if (nodeMap.has(c.personId) && nodeMap.has(c.roleId)) {
            degree.set(c.personId, (degree.get(c.personId) || 0) + 1);
            degree.set(c.roleId, (degree.get(c.roleId) || 0) + 1);
            edges.push({
              id: `${c.id}-person`,
              from: c.personId,
              to: c.roleId,
              type: 'assignment',
              label: `承担 · ${nodeMap.get(c.orgUnitId)?.name || ''}`,
              usable: !!c.usable,
            });
          }
          if (nodeMap.has(c.roleId) && nodeMap.has(c.orgUnitId)) {
            degree.set(c.roleId, (degree.get(c.roleId) || 0) + 1);
            degree.set(c.orgUnitId, (degree.get(c.orgUnitId) || 0) + 1);
            edges.push({
              id: `${c.id}-unit`,
              from: c.roleId,
              to: c.orgUnitId,
              type: 'assignment',
              label: '任职范围',
              usable: !!c.usable,
            });
          }
        }
      }
      return {
        ...fullResult,
        sources: [],
        graphSlim: true,
        records: [
          ...slimOntologies,
          ...slimTypes,
          ...slimProjects,
          ...slimObjects,
          ...slimClaimRecords,
        ],
        claims: graphClaimAssessments,
        graph: {
          nodes: slimObjects.map(({ id, kind, name }) => ({
            id,
            kind,
            name,
            degree: degree.get(id) || 0,
          })),
          edges,
        },
      };
    }
    if (section === 'knowledge' && (options.slim || options.limit != null)) {
      const typeKeys = new Set(types.map(t => t.typeKey));
      const limit = Math.min(200, Math.max(1, Math.trunc(Number(options.limit)) || 50));
      const offset = Math.max(0, Math.trunc(Number(options.offset)) || 0);
      const q = String(options.q || '')
        .trim()
        .toLocaleLowerCase();
      const filterKind = options.kind && options.kind !== 'all' ? options.kind : '';
      const filterClaimType =
        options.claimType && options.claimType !== 'all' ? options.claimType : '';
      const filterStatus =
        options.claimStatus && options.claimStatus !== 'all' ? options.claimStatus : '';
      const filterObjectId = options.objectId || '';
      const filterTopicSection = options.topicSection || '';
      const filterTopic = options.topic || '';

      const counts = computeCounts(fullResult.records, fullResult.claims);
      const slimOntologies = records
        .filter(r => r.kind === 'ontology')
        .map(({ id, kind, name, companyBookId }) => ({
          id,
          kind,
          name,
          companyBookId: companyBookId || null,
        }));
      const slimTypes = fullResult.records.filter(r => r.kind === 'type');
      const slimProjects = fullResult.records
        .filter(r => r.kind === 'project')
        .map(({ id, kind, name, ontologyId: oid, status }) => ({
          id,
          kind,
          name,
          ontologyId: oid,
          status,
        }));
      const allObjects = fullResult.records
        .filter(r => typeKeys.has(r.kind) && !r.mergedInto)
        .map(
          ({
            id,
            kind,
            name,
            aliases,
            summary,
            ontologyId: oid,
            projectId,
            status,
            mergedInto,
            updatedAt,
            fields,
          }) => ({
            id,
            kind,
            name,
            ...(aliases?.length ? { aliases } : {}),
            ...(summary ? { summary: String(summary).slice(0, 240) } : {}),
            ontologyId: oid,
            ...(projectId ? { projectId } : {}),
            ...(status ? { status } : {}),
            ...(mergedInto ? { mergedInto } : {}),
            ...(updatedAt ? { updatedAt } : {}),
            ...(fields?.category ? { fields: { category: fields.category } } : {}),
          })
        );
      const filteredObjects = filterKind
        ? allObjects.filter(o => o.kind === filterKind)
        : allObjects;
      const objectIdsByKind = filterKind ? new Set(filteredObjects.map(o => o.id)) : null;

      const topicClaimIds =
        filterTopicSection || filterTopic
          ? new Set(
              (fullResult.topicCatalog?.groups || [])
                .filter(
                  g =>
                    (!filterTopicSection || g.section === filterTopicSection) &&
                    (!filterTopic || g.topic === filterTopic)
                )
                .flatMap(g => g.claimIds || [])
            )
          : null;

      const claimById = new Map(
        fullResult.records.filter(r => r.kind === 'claim').map(r => [r.id, r])
      );
      const matchedObjects = q
        ? new Set(
            allObjects
              .filter(o =>
                [o.name, ...(o.aliases || [])].some(value =>
                  String(value || '')
                    .toLocaleLowerCase()
                    .includes(q)
                )
              )
              .map(o => o.id)
          )
        : null;
      const filteredClaims = fullResult.claims.filter(c => {
        if (filterClaimType && c.claimType !== filterClaimType) return false;
        if (filterStatus === 'usable' && !c.usable) return false;
        if (filterStatus === 'inactive' && c.usable) return false;
        if (filterStatus === 'pending' && !c.pendingReview) return false;
        if (
          filterObjectId &&
          ![c.objectId, c.fromId, c.toId, c.personId, c.roleId, c.orgUnitId].includes(
            filterObjectId
          )
        )
          return false;
        if (
          objectIdsByKind &&
          ![c.objectId, c.fromId, c.toId, c.personId, c.roleId, c.orgUnitId].some(id =>
            objectIdsByKind.has(id)
          )
        )
          return false;
        if (topicClaimIds && !topicClaimIds.has(c.id)) return false;
        if (q) {
          const rec = claimById.get(c.id);
          const hay =
            `${c.name || ''} ${rec?.text || ''} ${c.scope?.region || ''}`.toLocaleLowerCase();
          if (
            !hay.includes(q) &&
            ![c.objectId, c.fromId, c.toId, c.personId, c.roleId, c.orgUnitId].some(id =>
              matchedObjects.has(id)
            )
          )
            return false;
        }
        return true;
      });
      const pageClaims = filteredClaims.slice(offset, offset + limit);
      const pageClaimRecords = pageClaims
        .map(c => claimById.get(c.id))
        .filter(Boolean)
        .map(
          ({
            id,
            kind,
            name,
            text,
            claimType,
            objectId,
            fromId,
            toId,
            relationType,
            personId,
            roleId,
            orgUnitId,
            scope,
            applicability,
            ontologyId: oid,
            projectId,
            state,
            termDefinition,
            organizationRefs,
            evidence,
            updatedAt,
            version,
          }) => ({
            id,
            kind,
            name,
            text,
            claimType,
            ...(objectId ? { objectId } : {}),
            ...(fromId ? { fromId } : {}),
            ...(toId ? { toId } : {}),
            ...(relationType ? { relationType } : {}),
            ...(personId ? { personId } : {}),
            ...(roleId ? { roleId } : {}),
            ...(orgUnitId ? { orgUnitId } : {}),
            ...(scope ? { scope } : {}),
            ...(applicability ? { applicability } : {}),
            ontologyId: oid,
            ...(projectId ? { projectId } : {}),
            ...(state ? { state } : {}),
            ...(termDefinition != null ? { termDefinition } : {}),
            ...(organizationRefs?.length ? { organizationRefs } : {}),
            evidenceCount: Array.isArray(evidence) ? evidence.length : 0,
            evidence: Array.isArray(evidence)
              ? evidence.slice(0, 2).map(({ sourceId, snapshotId, blockId, quote }) => ({
                  sourceId,
                  snapshotId,
                  ...(blockId ? { blockId } : {}),
                  ...(quote ? { quote: String(quote).slice(0, 240) } : {}),
                }))
              : [],
            ...(updatedAt ? { updatedAt } : {}),
            ...(version != null ? { version } : {}),
          })
        );
      return {
        ...fullResult,
        slim: true,
        records: [
          ...slimOntologies,
          ...slimTypes,
          ...slimProjects,
          ...allObjects,
          ...pageClaimRecords,
        ],
        claims: pageClaims,
        counts,
        pagination: {
          total: filteredClaims.length,
          offset,
          limit,
          nextOffset: offset + limit < filteredClaims.length ? offset + limit : null,
          objectsTotal: filteredObjects.length,
          claimsTotal: filteredClaims.length,
        },
      };
    }
    return fullResult;
  }

  bootstrap(ontologyId = 'ops', { agentWorkspace = false, includeHistoryProposals = false } = {}) {
    const records = this.snapshot.records.filter(
      record => record.kind === 'ontology' || inOntology(record, ontologyId)
    );
    const { proposals, work } = this.reviewWorkspace(ontologyId, {
      pendingOnly: agentWorkspace ? true : false,
      includeHistoryProposals,
    });
    if (agentWorkspace) {
      return {
        publication: this.publication(),
        pendingCount:
          ontologyId === 'ops'
            ? work.pendingBusinessCount
            : work.questions.length +
              work.manualIds.length +
              (work.humanPublishIds || work.readyIds).length,
        records: records.map(({ id, kind, name, overview }) =>
          kind === 'ontology'
            ? { id, kind, name, ...(id === ontologyId ? { overview } : {}) }
            : { id, kind }
        ),
      };
    }
    const notices = this.db
      .prepare(
        'SELECT id,kind,text,payload,created_at AS createdAt,read_at AS readAt FROM maintenance_notices WHERE ontology=? AND created_at>=? ORDER BY id DESC LIMIT 100'
      )
      .all(ontologyId, this.snapshot.records.find(r => r.id === ontologyId)?.resetAt || '')
      .map(row => ({ ...row, payload: JSON.parse(row.payload) }));
    work.topics = publicationTopics(proposals, work.humanPublishIds || work.readyIds, records);
    return organizationReading(
      {
        schemaVersion: SCHEMA_VERSION,
        sharedIdentities: this.sharedIdentities,
        publication: this.publication(),
        records: records.map(currentKnowledgeRecord),
        types: registry(records),
        sources: this.sources(ontologyId),
        proposals,
        reviewWork: work,
        claims: [
          null,
          ...records.filter(record => record.kind === 'project').map(record => record.id),
        ].flatMap(projectId => assessedClaims(this, { ontologyId, projectId, includeAll: true })),
        summary: this.summary(ontologyId),
        contributions: this.contributions(ontologyId),
        notices,
        jobs: this.sourceJobs(ontologyId),
      },
      this.organizationBooks(ontologyId),
      ontologyId
    );
  }

  directoryScope(ontologyId) {
    const ontology = this.snapshot.records.find(r => r.kind === 'ontology' && r.id === ontologyId);
    const binding = {
      ontologyId,
      companyBookId: ontology?.companyBookId || null,
      projectLinks: this.projectDirectoryLinks?.() || [],
    };
    const books = this.data?.state?.manifest?.organizationScopes;
    if (books) {
      const linked = new Set(books.map(book => book.ontologyObjectId).filter(Boolean));
      binding.liveActivityIds = this.snapshot.records
        .filter(r => linked.has(r.id) && r.ontologyId === ontologyId && activityObject(r))
        .map(r => r.id);
    }
    return binding;
  }
  companyBookOptions(ontologyId) {
    return (this.data?.state?.manifest?.organizationScopes || [])
      .filter(b => b.type === 'company' && (!b.ontologyId || b.ontologyId === ontologyId))
      .map(({ id, name }) => ({ id, name: name || id }));
  }
  checkCompanyBook(ontologyId, id) {
    if (!this.companyBookOptions(ontologyId).some(b => b.id === id))
      fail('请选择当前可用的公司组织', 409);
  }
  organizationBooks(ontologyId) {
    return directoryBooks(
      this.data?.state?.manifest?.organizationScopes || [],
      this.directoryScope(ontologyId)
    );
  }

  topicCatalog(
    ontologyId,
    claims = assessedClaims(this, { ontologyId, projectId: 'all', includeAll: true })
  ) {
    return publishedTopicCatalog(
      this.db,
      this.snapshot.records.find(r => r.id === ontologyId),
      claims
    );
  }

  readContext(
    ontologyId,
    {
      section = 'guide',
      offset = 0,
      objectId = null,
      question = '',
      topicSection = '',
      topic = '',
      projectId = objectId || question || topicSection || topic ? 'all' : null,
      query = '',
      maxBytes = 12000,
    } = {},
    guideSnapshot = null
  ) {
    const records = this.snapshot.records,
      ontology = records.find(record => record.kind === 'ontology' && record.id === ontologyId);
    if (!ontology) fail('本体不存在', 404);
    let items, structure, catalog, scopedClaims;
    if (topic && !topicSection) fail('查询具体事项时请同时指定所属业务分项');
    if (section === 'topics' || (section === 'claims' && topicSection)) {
      const allClaims = assessedClaims(this, { ontologyId, projectId: 'all', includeAll: true });
      catalog = this.topicCatalog(ontologyId, allClaims);
      if (section === 'topics') {
        let rows = catalog.sections;
        if (topicSection || query) {
          const groups = catalog.groups.filter(
            g => (!topicSection || g.section === topicSection) && (!topic || g.topic === topic)
          );
          rows = findTopics(groups, query, records).map(g => ({
            section: g.section,
            topic: g.topic,
            claimCount: g.claimIds.length,
          }));
        }
        return boundedPage(rows, {
          offset,
          maxBytes,
          maxItems: 20,
          wrapper: {
            ontologyId,
            section,
            generation: this.publication().generation,
            catalog: catalog.info,
          },
        });
      }
      const ids = matchingTopicIds(catalog.groups, topicSection, topic);
      const scope =
        projectId === 'all' && !objectId
          ? allClaims
          : assessedClaims(this, { ontologyId, projectId, objectId, includeAll: true });
      scopedClaims = scope.filter(c => ids.has(c.id));
    }
    if (section === 'guide' || section === 'summary') {
      const document = section === 'summary' ? this.overviewDocument(ontologyId) : null;
      const body =
        section === 'guide' ? (guideSnapshot?.body ?? ontology.body) : document?.body || '';
      const version =
        section === 'guide' ? guideSnapshot?.version || hash({ body }) : hash(document);
      items = documentFragments(ontology.id, body).map(item => ({
        ...item,
        ...(section === 'guide' ? { guideRefs: guideReferenceIds(body) } : {}),
      }));
      return boundedPage(items, {
        offset,
        maxBytes,
        maxItems: 20,
        wrapper: {
          ontologyId,
          section,
          generation: this.publication().generation,
          version,
          revision: document?.revision,
          updatedAt: document?.updatedAt || ontology.updatedAt,
          stale: document?.stale || false,
          knowledgeSync: document?.knowledgeSync || null,
          format: 'markdown',
          headings: documentHeadings(body),
          queryIgnored: !!query,
        },
      });
    } else if (section === 'structure') {
      structure = organizationPolicy(
        ontologyId,
        this.organizationBooks(ontologyId),
        this.sources(ontologyId),
        records.filter(r => r.kind === 'claim' && r.ontologyId === ontologyId)
      );
      items = structure.allOrganizationManaged
        ? registry(records).map(businessStructure)
        : registry(records);
    } else if (section === 'claims')
      items = (
        scopedClaims || assessedClaims(this, { ontologyId, projectId, objectId, includeAll: true })
      ).map(claim => ({
        id: claim.id,
        name: claim.name,
        text: claim.text.slice(0, 1500),
        hasMore: claim.text.length > 1500,
        claimType: claim.claimType,
        termDefinition: claim.termDefinition,
        projectId: claim.projectId,
        objectId: claim.objectId,
        personId: claim.personId,
        roleId: claim.roleId,
        orgUnitId: claim.orgUnitId,
        fromId: claim.fromId,
        toId: claim.toId,
        scope: claim.scope,
        state: claim.effectiveState,
        usable: claim.usable,
        answerPolicy: claim.answerPolicy,
        organizationHistory: claim.organizationHistory,
        organizationUse: claim.organizationUse,
        currentDutyChanged: claim.currentDutyChanged,
        organizationRefs: claim.organizationRefs,
        pendingReview: claim.pendingReview,
        limitations: claim.limitations,
        applicability: claim.applicability,
        evidenceCount: claim.evidence.length,
      }));
    else if (section === 'projects')
      items = records
        .filter(
          record =>
            record.kind === 'project' &&
            record.ontologyId === ontologyId &&
            (objectId ? record.objectIds.includes(objectId) : record.status !== 'deleted')
        )
        .map(record => ({ ...record, openable: record.status !== 'deleted' }));
    else if (section === 'inbox')
      items = this.contributions(ontologyId)
        .filter(item => item.state === 'pending')
        .map(item => ({
          id: item.id,
          kind: item.kind,
          targetId: item.submitted.targetId,
          summary: item.submitted.summary.slice(0, 1500),
        }));
    else if (section === 'entities')
      items = records
        .filter(record => inOntology(record, ontologyId) && !SYSTEM_KINDS.includes(record.kind))
        .map(record => ({
          id: record.id,
          kind: record.kind,
          name: record.name,
          aliases: record.aliases,
          fields: record.fields,
          mergedInto: record.mergedInto,
          identityStatus: record.identityStatus,
        }));
    else fail('读取内容类别无效');
    if (question && section === 'claims') {
      const group = (ontology.overviewQuestions || []).find(g => g.question === question);
      const related = new Set(group?.claimIds || []);
      items = items.filter(c => related.has(c.id) && c.usable && c.answerPolicy === 'usable');
    }
    if (query)
      items = items.filter(item =>
        canonical(item).toLocaleLowerCase().includes(query.toLocaleLowerCase())
      );
    items = items.map(item =>
      Buffer.byteLength(JSON.stringify(item)) > 6000
        ? { id: item.id, kind: item.kind, name: item.name, detailRequired: true }
        : item
    );
    return boundedPage(items, {
      offset,
      maxBytes,
      maxItems: 20,
      wrapper: {
        ontologyId,
        section,
        ...structure,
        ...(catalog ? { catalog: catalog.info } : {}),
        generation: this.publication().generation,
        detailEndpoint: '/api/read/record?id=对象编号',
      },
    });
  }

  ontologyContext(id) {
    return ontologyContext(this, id);
  }

  objectContext(id) {
    const record = this.snapshot.records.find(record => record.id === id);
    if (!record || SYSTEM_KINDS.includes(record.kind)) return null;
    const projects = this.snapshot.records.filter(
      item => item.kind === 'project' && item.objectIds.includes(id)
    );
    return {
      objectId: id,
      projects: projects.map(project => ({
        id: project.id,
        name: project.name,
        status: project.status,
        openable: project.status !== 'deleted',
      })),
      claimsQuery: { section: 'claims', objectId: id, projectId: 'all' },
      projectsQuery: { section: 'projects', objectId: id },
      instruction:
        '按 objectId 跨项目分页读取相关知识，逐条核对状态、对象、范围和时间；项目只提供工作入口，归档或删除不改变知识和依据。',
    };
  }

  recordForReading(record, ontologyId) {
    if (record.kind === 'type' && directoryOwnsOrganization(ontologyId))
      return businessStructure(record);
    if (record.kind === 'claim') return this.recordDetail(record.id).record;
    return currentKnowledgeRecord(record);
  }

  recordDetail(id) {
    const record = this.snapshot.records.find(record => record.id === id);
    if (!record) fail('对象不存在', 404);
    const checks = this.db
      .prepare(
        'SELECT kind,source_id AS sourceId,snapshot_id AS snapshotId,payload,checked_at AS checkedAt FROM evidence_checks WHERE record_id=? ORDER BY id DESC LIMIT 20'
      )
      .all(id)
      .map(row => ({ ...row, ...JSON.parse(row.payload), payload: undefined }));
    const assessment =
      record.kind === 'claim'
        ? assessedClaims(this, {
            ontologyId: record.ontologyId,
            projectId: record.projectId,
            includeAll: true,
          }).find(c => c.id === id)
        : null;
    return {
      record: assessment || currentKnowledgeRecord(record),
      context: this.objectContext(id),
      checks,
      summary:
        record.kind === 'claim'
          ? null
          : this.summary(
              record.kind === 'ontology' ? record.id : record.ontologyId || record.ontologyIds?.[0],
              { objectId: id }
            ),
    };
  }
}
