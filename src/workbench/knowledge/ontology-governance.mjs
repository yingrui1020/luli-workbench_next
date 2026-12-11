import { frozenGuide } from './business-scope.mjs';
import { guideReferences, guideReferenceIds } from './guide-markdown.mjs';
import {
  directoryOwnsOrganization,
  organizationHistoryFor,
  organizationBooksFor,
  claimDirectoryScope,
  updateDirectoryGuide,
  changedCurrentDuties,
} from '../../people/organization-scope.mjs';
import { AppError, canonical, sha } from '../../shared/storage-utils.mjs';
import {
  inOntology,
  effectiveClaims,
  claimFingerprint,
  recordRefs,
  dateInZone,
} from './knowledge-model.mjs';
import { defaultGuideFor, taskContract, reviewPolicy } from '../agents/agent-contracts.mjs';

const now = () => new Date().toISOString();
export function manualOntology(store, id) {
  return (
    store.snapshot.records.find(r => r.id === id && r.kind === 'ontology')?.constructionMode ===
    'manual'
  );
}
export function setOntologySources(store, input, context, op) {
  if (context.actor !== 'human') throw new AppError('资料范围由用户或用户指派的会话设置', 403);
  const ontology = store.snapshot.records.find(
    r => r.kind === 'ontology' && r.id === input.ontologyId
  );
  if (!ontology || !Array.isArray(input.sourceIds) || input.sourceIds.length > 1000)
    throw new AppError('本体或资料范围无效');
  const ids = [...new Set(input.sourceIds.map(id => store.data.resolveId(id)))];
  for (const id of ids)
    if (!store.getSource(id) || (store.data.remote && !store.data.isActive(id)))
      throw new AppError('只能选择允许参与 AI 整理的资料');
  const updated = {
    ...ontology,
    constructionMode: 'manual',
    sourceScopeVersion: (ontology.sourceScopeVersion || 0) + 1,
    updatedAt: now(),
    version: (ontology.version || 0) + 1,
  };
  return store.publish(
    store.snapshot.records.map(r => (r.id === ontology.id ? updated : r)),
    {
      action: 'select-materials',
      recordId: ontology.id,
      actor: 'human',
      op,
      effects: () => {
        // Keep cited links for historical navigation, but remove them from the selected range.
        store.db
          .prepare('UPDATE source_links SET archive_only=1 WHERE ontology=?')
          .run(ontology.id);
        for (const id of ids)
          store.db
            .prepare(
              'INSERT INTO source_links VALUES(?,?,0,NULL) ON CONFLICT(ontology,source_id) DO UPDATE SET archive_only=0'
            )
            .run(ontology.id, id);
      },
      resultData: { sourceIds: ids },
    }
  );
}

const resetModes = ['preserve-scope', 'guide-only'];

function retainGuideLinks(body, kept) {
  for (const ref of guideReferences(body).reverse()) {
    if (!kept.has(ref.id)) body = body.slice(0, ref.start) + ref.label + body.slice(ref.end);
  }
  return body;
}

function rebuildScope(store, ontology, mode) {
  const kept = new Map();
  if (mode === 'guide-only') return { kept, body: retainGuideLinks(ontology.body || '', kept) };
  if (!directoryOwnsOrganization(ontology.id)) return { kept, body: defaultGuideFor(ontology.id) };
  const businesses = frozenGuide(store, ontology.id).businesses;
  const books = store.organizationBooks(ontology.id);
  const ids = new Set([
    ...businesses.flatMap(b => [b.id, ...b.objects.map(o => o.id)]),
    ...books.flatMap(b => [b.ontologyObjectId, ...(b.teamObjectIds || [])]),
  ]);
  const businessIds = new Set(businesses.map(b => b.id));
  for (const r of store.snapshot.records) {
    if (
      !ids.has(r.id) ||
      r.ontologyId !== ontology.id ||
      ['ontology', 'schema', 'type', 'project', 'claim', 'person'].includes(r.kind)
    )
      continue;
    kept.set(r.id, { ...r, body: businessIds.has(r.id) ? r.body : '', evidence: [], runId: null });
  }
  for (const r of kept.values()) r.body = retainGuideLinks(r.body, kept);
  return {
    kept,
    body: retainGuideLinks(
      updateDirectoryGuide(ontology.body || defaultGuideFor(ontology.id)),
      kept
    ),
  };
}

export function resetOntology(store, input, context, op) {
  if (context.actor !== 'human' || !context.resetAuthorized)
    throw new AppError('请从已备份的本体重置入口操作', 403);
  const ontology = store.snapshot.records.find(
    r => r.kind === 'ontology' && r.id === input.ontologyId
  );
  if (!ontology || input.confirmation !== ontology.id || !input.reason?.trim())
    throw new AppError('请确认本体编号及重置原因');
  const mode = input.mode === undefined ? 'preserve-scope' : input.mode;
  if (!resetModes.includes(mode)) throw new AppError('请选择有效的本体重置范围');
  if (mode === 'guide-only' && input.companyBookId)
    throw new AppError('只保留指南时请移除重置参数中的公司组织');
  if (
    store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='agent_runs'").get() &&
    store.db
      .prepare(
        "SELECT 1 FROM agent_runs WHERE ontology=? AND status IN ('queued','reading','running')"
      )
      .get(ontology.id)
  )
    throw new AppError('请先停止本体的运行中任务', 409);
  const { kept, body } = rebuildScope(store, ontology, mode);
  if (input.companyBookId) store.checkCompanyBook(ontology.id, input.companyBookId);
  const removed = store.snapshot.records.filter(
    r =>
      inOntology(r, ontology.id) &&
      !kept.has(r.id) &&
      !['schema', 'type', 'ontology'].includes(r.kind)
  );
  if (removed.some(r => r.kind === 'project'))
    throw new AppError('存在项目引用，请先处理项目范围', 409);
  const removedIds = new Set(
    removed.filter(r => r.kind !== 'person' || r.ontologyIds.length === 1).map(r => r.id)
  );
  if (
    store.snapshot.records.some(
      r => !inOntology(r, ontology.id) && recordRefs(r).some(id => removedIds.has(id))
    )
  )
    throw new AppError('其他本体仍引用当前对象，不能清空', 409);
  const resetAt = now(),
    epoch = (ontology.epoch || 0) + 1;
  const replacement = {
    ...ontology,
    body,
    guideFormat: 'inline-links',
    guideRefs: guideReferenceIds(body),
    overview: '',
    overviewQuestions: [],
    overviewMeta: { revision: 0, updatedAt: resetAt, basis: [] },
    constructionMode: 'manual',
    epoch,
    resetAt,
    sourceScopeVersion: (ontology.sourceScopeVersion || 0) + 1,
    guideHumanModified: true,
    provenance: 'human',
    version: (ontology.version || 0) + 1,
    updatedAt: resetAt,
  };
  delete replacement.continuousFrom;
  if (mode === 'guide-only') {
    delete replacement.companyBookId;
    replacement.evidence = [];
    replacement.runId = null;
  } else if (Object.hasOwn(input, 'companyBookId'))
    replacement.companyBookId = input.companyBookId || null;
  const records = store.snapshot.records
    .filter(r => !removedIds.has(r.id))
    .map(r =>
      r.id === ontology.id
        ? replacement
        : kept.has(r.id)
          ? { ...kept.get(r.id), updatedAt: resetAt, version: (r.version || 0) + 1 }
          : r.kind === 'person' && r.ontologyIds.includes(ontology.id)
            ? { ...r, ontologyIds: r.ontologyIds.filter(id => id !== ontology.id) }
            : r
    );
  const result = store.publish(records, {
    action: 'reset-ontology',
    recordId: ontology.id,
    actor: 'human',
    op,
    resultData: {
      mode,
      removedRecords: removed.length,
      retainedObjectIds: [...kept.keys()],
      epoch,
      backupId: context.backupId,
      preserved: [
        'raw_materials',
        'source_configuration',
        'shared_people',
        'organization_directory',
        'voice_samples',
        'schema',
        'audit_history',
      ],
    },
    effects: () => {
      if (store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='ui_explorations'").get())
        store.db.prepare('DELETE FROM ui_explorations WHERE ontology=?').run(ontology.id);
      store.db.prepare('DELETE FROM material_record_links WHERE ontology=?').run(ontology.id);
      store.db.prepare('DELETE FROM source_links WHERE ontology=?').run(ontology.id);
      store.db
        .prepare(
          "UPDATE proposals SET state='superseded',updated_at=? WHERE ontology=? AND state='pending'"
        )
        .run(resetAt, ontology.id);
      store.db
        .prepare(
          "UPDATE contributions SET state='superseded',updated_at=? WHERE ontology=? AND state!='superseded'"
        )
        .run(resetAt, ontology.id);
      store.db.prepare("UPDATE agent_events SET state='handled' WHERE ontology=?").run(ontology.id);
      if (store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='agent_source_states'").get())
        store.db.prepare('DELETE FROM agent_source_states WHERE ontology=?').run(ontology.id);
      if (store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='agent_runs'").get())
        for (const row of store.db
          .prepare(
            "SELECT id,payload FROM agent_runs WHERE ontology=? AND json_extract(payload,'$.archivedAt') IS NULL"
          )
          .all(ontology.id))
          store.db
            .prepare('UPDATE agent_runs SET payload=? WHERE id=?')
            .run(
              JSON.stringify({ ...JSON.parse(row.payload), legacy: true, archivedAt: resetAt }),
              row.id
            );
      store.notice(
        ontology.id,
        'reset',
        '本体已清空，等待手动选择资料和建设知识。原始资料、共享人员和组织分工保留。',
        { epoch, backupId: context.backupId, reason: input.reason }
      );
    },
  });
  store.pruneDerivedSnapshots?.(1, [result.indexId]);
  return result;
}

export function pendingClaimDrafts(store, ontologyId) {
  const proposals = store.db
    .prepare("SELECT id,payload FROM proposals WHERE ontology=? AND state='pending'")
    .all(ontologyId)
    .map(r => ({ ...JSON.parse(r.payload), id: r.id }));
  const drafts = new Map();
  for (const p of proposals)
    for (const record of p.records || [])
      if (record.kind === 'claim') {
        if (!drafts.has(record.id)) drafts.set(record.id, []);
        drafts.get(record.id).push({ p, record });
      }
  return drafts;
}

const assessedClaimsCache = new WeakMap();

function assessedClaimsPendingSignature(store, ontologyId) {
  const row = store.db
    .prepare(
      "SELECT count(*) AS n, coalesce(max(rowid),0) AS maxRowid, coalesce(max(updated_at),'') AS maxUpdated, coalesce(sum(length(payload)),0) AS totalBytes FROM proposals WHERE ontology=? AND state='pending'"
    )
    .get(ontologyId);
  const dataVersion = store.db.prepare('PRAGMA data_version').get()?.data_version ?? 0;
  return `${dataVersion}:${row.n}:${row.maxRowid}:${row.maxUpdated}:${row.totalBytes}`;
}

export function assessedClaims(store, options, drafts) {
  const useCache = drafts === undefined;
  const scopes = store.organizationBooks(options.ontologyId),
    day = dateInZone(options.now);
  let cacheBucket, cacheKey, cacheValidation;
  if (useCache) {
    cacheBucket = assessedClaimsCache.get(store);
    if (!cacheBucket) {
      cacheBucket = new Map();
      assessedClaimsCache.set(store, cacheBucket);
    }
    cacheKey = `${options.ontologyId}|${options.projectId ?? ''}|${options.objectId ?? ''}|${Boolean(options.includeAll)}|${day}`;
    const pendingSig = assessedClaimsPendingSignature(store, options.ontologyId);
    const scopesSig = JSON.stringify(scopes);
    const cached = cacheBucket.get(cacheKey);
    if (
      cached &&
      cached.snapshot === store.snapshot &&
      cached.dataState === store.data?.state &&
      cached.pendingSig === pendingSig &&
      cached.scopesSig === scopesSig
    ) {
      return cached.result;
    }
    cacheValidation = {
      snapshot: store.snapshot,
      dataState: store.data?.state,
      pendingSig,
      scopesSig,
    };
  }
  const resolvedDrafts = useCache ? pendingClaimDrafts(store, options.ontologyId) : drafts;
  const result = effectiveClaims(store.snapshot.records, options).map(claim => {
    const pending = (resolvedDrafts.get(claim.id) || [])
      .filter(d => claimFingerprint(d.record) !== claimFingerprint(claim))
      .map(d => d.p);
    const currentDutyChanged = changedCurrentDuties(claim, scopes, day).length > 0;
    const history = organizationHistoryFor(scopes, claim);
    const allowed = claim.organizationRefs?.length
      ? organizationBooksFor(scopes, claimDirectoryScope(claim))
      : [];
    const dirOk = (claim.organizationRefs || []).every(ref =>
      allowed.some(
        b =>
          b.id === ref.bookId &&
          b.refs.some(
            v =>
              v.id === ref.id &&
              v.version === ref.version &&
              (!ref.teamRef ||
                (v.parentId === ref.teamRef.id &&
                  b.groups?.some(
                    g => g.id === ref.teamRef.id && g.version === ref.teamRef.version
                  )))
          )
      )
    );
    const permitted =
      dirOk &&
      (claim.evidence || []).every(e => !store.data.remote || store.data.permitsCitation(e));
    return {
      ...claim,
      organizationHistory: history || undefined,
      currentDutyChanged,
      pendingReview: pending.map(p => ({ id: p.id, title: p.title, reason: p.reason })),
      usable: claim.usable && !pending.length && permitted && !history && !currentDutyChanged,
      answerPolicy:
        !claim.usable || !permitted || history
          ? 'blocked'
          : pending.length || currentDutyChanged
            ? 'qualified'
            : 'usable',
      limitations: [
        ...(history ? ['组织历史记录，现行分工请核对人员管理中的名册'] : []),
        ...(currentDutyChanged ? ['引用的当前分工已变更或任期已结束，请核对当前名单'] : []),
        ...(!permitted
          ? [dirOk ? '原文已移出允许使用的范围' : '分工所引版本已移出允许使用的范围']
          : []),
        ...(pending.length ? ['存在尚未裁定的内容修订，不宜给出无条件结论'] : []),
      ],
    };
  });
  if (useCache) {
    if (cacheBucket.size >= 24 && !cacheBucket.has(cacheKey))
      cacheBucket.delete(cacheBucket.keys().next().value);
    cacheBucket.set(cacheKey, { ...cacheValidation, result });
  }
  return result;
}

export function ontologyContext(store, id) {
  const ontologies = store.snapshot.records
    .filter(r => r.kind === 'ontology')
    .map(({ id, name, constructionMode }) => ({
      id,
      name,
      constructionMode: constructionMode || 'legacy',
    }));
  if (!id)
    return {
      ontologies,
      entry: '选择 ontologyId 后调用 get_ontology_context；再分页读取指南与综述。',
    };
  const ontology = store.snapshot.records.find(r => r.id === id && r.kind === 'ontology');
  if (!ontology) throw new AppError('本体不存在', 404);
  const claims = assessedClaims(store, { ontologyId: id, projectId: 'all', includeAll: true });
  const pending = store.db
    .prepare("SELECT COUNT(*) AS n FROM proposals WHERE ontology=? AND state='pending'")
    .get(id).n;
  const {
    reviewWork: work,
    knowledgeTypes,
    organizationPolicy,
    directoryBooks,
  } = store.bootstrap(id);
  return {
    ontologies,
    ontologyId: id,
    name: ontology.name,
    knowledgeTypes,
    organizationPolicy,
    directoryBooks,
    resetModes,
    generation: store.publication().generation,
    epoch: ontology.epoch || 0,
    readiness: claims.length ? (ontology.overview ? 'ready' : 'building') : 'empty',
    manual: manualOntology(store, id),
    topics: store.topicCatalog(id, claims).info,
    knowledge: {
      published: claims.length,
      usable: claims.filter(c => c.usable).length,
      pending,
      awaitingDecision: work.questions.length + work.manualIds.length,
      awaitingPublication: (work.humanPublishIds || work.readyIds).length,
      automaticPublication: !!work.automatic?.enabled,
      automaticOverview: !!work.automatic?.overviewEnabled,
    },
    selectedSources: store
      .sources(id)
      .filter(s => !s.archiveOnly)
      .map(({ id, title, kind, snapshotId }) => ({ id, title, kind, snapshotId })),
    guide: store.readContext(id, { section: 'guide' }),
    summary: store.readContext(id, { section: 'summary' }),
    contracts: Object.keys({ extract: 1, overview: 1, maintenance: 1 }).map(taskContract),
    reviewPolicy: reviewPolicy(),
    instructions:
      '指南是提炼规则，综述说明已收录的业务。用 topics 查分项或事项，再用 claims 携带 topicSection、topic 查明细。分页读到 nextOffset=null；按 knowledge: 引用读取知识，核对 usable、answerPolicy、范围和时间。空本体没有业务结论，不能把资料或候选当成已发布事实。提炼需显式选择来源。通过独立审查后按本体规则发布，待裁决和补证的条目保留在原任务。',
  };
}
