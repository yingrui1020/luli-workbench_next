import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { AppError, canonical, plain, sha, safeTaskText } from '../../shared/storage-utils.mjs';
import { ACTIVE_STATES, sourceFingerprint } from './agent-store.mjs';
import { affectedRevisionKnowledge, frozenGuide } from '../knowledge/business-scope.mjs';
import {
  buildBeforeAfterDiff,
  buildChatIncrementalSlice,
  compareSnapshots,
  detectSensitiveMinorChanges,
} from '../../materials/store/source-diff.mjs';
import { citationText, dictionaryBlock } from '../../shared/dictionary-evidence.mjs';
import { currentKnowledgeRecord } from '../knowledge/knowledge-model.mjs';
import { findingKey } from './agent-review-flow.mjs';
import { OntologyExtraction } from '../knowledge/ontology-extraction.mjs';

const VAGUE_TITLE_PATTERN =
  /^(?:未命名|untitled|会议纪要|会议记录|例会|请教一下|学习一下|看一下系统|预约下时间|对一下|碰下|沟通|同步|周报|月报|日报|工作框架|每月工作框架|.*的视频会议|需求沟通|.*沟通$)/i;

function isVagueTitleWithoutSummary(item) {
  const title = String(item?.title || '').trim();
  const summary = String(item?.summary || '').trim();
  if (summary.length >= 12) return false;
  return title.length <= 4 || VAGUE_TITLE_PATTERN.test(title);
}

const running = new Set(ACTIVE_STATES);
const handoffPath = '/v1/collection-task/step2';
const stageAgent = {
  prep: 'ontology-coordinator',
  light: 'light-verifier',
  wrap: 'ontology-coordinator',
};
const stageNames = { prep: '准备工作', light: '小修订核对', wrap: '结果汇总' };
const skill = name =>
  readFileSync(new URL('../../../skills/' + name + '/SKILL.md', import.meta.url), 'utf8');
const coordination = skill('batch-triage-sharding');
const verification = skill('minor-diff-verify');
const recordKey = item => item.sourceId + '~' + item.snapshotId;
const time = value => Date.parse(value || '') || 0;
const displayTitle = items =>
  items.length === 1 ? items[0].title : '提炼 ' + items.length + ' 份资料';
const filterManifest = (manifest, items) => {
  if (!manifest) return undefined;
  return {
    ...manifest,
    versions: manifest.versions.filter(version =>
      items.some(
        item =>
          item.sourceId === version.sourceId &&
          (!item.snapshotId || item.snapshotId === version.snapshotId)
      )
    ),
  };
};

function concurrencyMode(value = 'auto') {
  if (!['auto', 'single'].includes(value)) throw new AppError('资料整理的并发模式无效');
  return value;
}
function jsonResult(text) {
  try {
    const value = JSON.parse(
      String(text || '')
        .trim()
        .replace(/^\x60\x60\x60(?:json)?\s*|\s*\x60\x60\x60$/gi, '')
    );
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}
function quoteAtRevision(before, after, quote) {
  if (after.includes(quote)) return quote;
  if (before === quote) return after;
  if (!before.includes(quote)) return null;
  let start = 0,
    suffix = 0;
  while (start < Math.min(before.length, after.length) && before[start] === after[start]) start++;
  while (
    suffix < Math.min(before.length, after.length) - start &&
    before[before.length - suffix - 1] === after[after.length - suffix - 1]
  )
    suffix++;
  const at = before.indexOf(quote);
  const end = before.length - suffix;
  if (at !== before.lastIndexOf(quote) || at > start || at + quote.length < end) return null;
  const updated = after.slice(at, after.length - (before.length - at - quote.length));
  return plain(updated) ? updated : null;
}

function permitsLight({ beforeAfter, snapshot, previous }) {
  if (
    !beforeAfter?.changed.length ||
    beforeAfter.added.length ||
    beforeAfter.deleted.length ||
    beforeAfter.sensitiveCheck.sensitive
  )
    return false;
  const comparison = compareSnapshots(previous, snapshot);
  return (
    !comparison.imageChanges.length &&
    !comparison.removedImages.length &&
    canonical(previous.comments || []) === canonical(snapshot.comments || []) &&
    canonical([previous.source?.scope, previous.source?.publishedAt, previous.source?.title]) ===
      canonical([snapshot.source?.scope, snapshot.source?.publishedAt, snapshot.source?.title])
  );
}

export class BatchOrchestrator {
  constructor(
    agent,
    { extraction, publish = () => {}, triggerOverview = () => null, recover = true } = {}
  ) {
    Object.assign(this, {
      agent,
      store: agent.store,
      repo: agent.repo,
      sources: agent.sources,
      extraction: extraction || new OntologyExtraction(agent.store, agent.sources, agent),
      publish,
      triggerOverview,
    });
    this.handoffs = new Map();
    this.callbacks = new Map();
    agent.orchestrator = this;
    if (recover) this.recover();
  }

  transaction(callback) {
    this.repo.db.exec('SAVEPOINT batch_orchestration');
    try {
      const result = callback();
      this.repo.db.exec('RELEASE batch_orchestration');
      return result;
    } catch (error) {
      this.repo.db.exec('ROLLBACK TO batch_orchestration; RELEASE batch_orchestration');
      throw error;
    }
  }

  active(ontologyId) {
    return this.repo.db
      .prepare(
        `
      SELECT id FROM agent_batches WHERE status IN ('queued','running')
      AND payload->>'$.managed' = 1 AND payload->>'$.deletedAt' IS NULL
      AND (? IS NULL OR ontology=?)
      ORDER BY created_at,rowid
    `
      )
      .all(ontologyId ?? null, ontologyId ?? null)
      .map(({ id }) => this.repo.getBatch(id));
  }

  recover() {
    const recoveredIds = new Set();
    for (const batch of this.active()) {
      for (const id of this.runIds(batch)) {
        const run = this.repo.getRun(id);
        const ontology = this.store.snapshot.records.find(record => record.id === run.ontologyId);
        if (
          run.status === 'interrupted' &&
          !run.archivedAt &&
          !run.revokedMaterial &&
          ontology &&
          (ontology.epoch || 0) === run.epoch
        ) {
          recoveredIds.add(id);
          this.repo.updateRun(id, {
            status: 'queued',
            phase: '恢复本体整理',
            nextRetryAt: null,
            autoRecoveryCount: (run.autoRecoveryCount || 0) + 1,
            queuedAt: new Date().toISOString(),
          });
        }
      }
      if (batch.collectionReady !== false) this.advanceSafely(batch.id);
    }
    const standalone = this.repo.db
      .prepare(
        `SELECT id FROM agent_runs
         WHERE status='interrupted' AND legacy=0 AND revoked_material=0 AND archived_at=''
         ORDER BY created_at, rowid`
      )
      .all();
    for (const { id } of standalone) {
      if (recoveredIds.has(id)) continue;
      const run = this.repo.getRun(id);
      if (
        run.trigger === 'publication' ||
        run.taskType === 'overview' ||
        run.mode === 'overview' ||
        run.agent === 'ontology-overview' ||
        run.agent === 'overview'
      )
        continue;
      const ontology = this.store.snapshot.records.find(record => record.id === run.ontologyId);
      if (!ontology || (ontology.epoch || 0) !== (run.epoch || 0)) continue;
      // A user may resume a single lane after its batch has finished. Recover
      // that attempt in its original queue position without reopening siblings.
      if (run.batchId) {
        const count = run.repairRecovery?.attempt === run.attempt ? run.repairRecovery.count : 0;
        if (
          run.taskType !== 'extract' ||
          !run.repairRound ||
          count >= 5 ||
          !this.repo.definition().enabled
        )
          continue;
        const closed = this.repo.db
          .prepare(
            "SELECT 1 FROM agent_batches WHERE id=? AND ontology=? AND status IN ('partial','completed') AND json_extract(payload,'$.deletedAt') IS NULL"
          )
          .get(run.batchId, run.ontologyId);
        if (!closed || !this.canStart(run)) continue;
        try {
          this.repo.ensureScope(run.ontologyId, run.sourceIds);
        } catch {
          continue;
        }
        const repairRecovery = { attempt: run.attempt, count: count + 1 };
        this.repo.updateRun(id, { status: 'queued', phase: '恢复单项返工与审查', repairRecovery });
        this.repo.log(id, 'recovery', '保留原排队顺序，继续单项返工与审查', repairRecovery);
        continue;
      }
      if ((run.autoRecoveryCount || 0) >= 5) continue;
      this.repo.updateRun(id, {
        status: 'queued',
        phase: '服务重启后自动恢复',
        nextRetryAt: null,
        autoRecoveryCount: (run.autoRecoveryCount || 0) + 1,
        queuedAt: new Date().toISOString(),
      });
      this.repo.log(id, 'recovery', '服务重启后自动重新排队续跑', {
        autoRecoveryCount: (run.autoRecoveryCount || 0) + 1,
      });
    }
    queueMicrotask(() => this.agent.pump());
  }

  runIds(batch) {
    return [
      ...new Set(
        [
          batch.prepRunId,
          ...(batch.laneRunIds || []),
          ...(batch.lightRunIds || []),
          batch.wrapRunId,
          batch.overviewRunId,
        ].filter(Boolean)
      ),
    ];
  }

  async createManualBatch(input) {
    const mode = concurrencyMode(input.concurrencyMode);
    const firstRun = await this.extraction.create(
      { ...input, concurrencyMode: mode },
      {
        queueTask: (task, items) =>
          this.queueBatch({
            task,
            items,
            mode,
            updateOverview: Boolean(input.updateOverview),
            triggerType: items.length > 1 ? 'manual_batch' : 'single',
          }).firstRun,
      }
    );
    return {
      firstRun,
      batchId: firstRun.batchId,
      batch: firstRun.batchId ? this.repo.getBatch(firstRun.batchId) : null,
    };
  }

  queueBatch({
    task,
    items,
    mode,
    syncRunId = null,
    id = randomUUID(),
    title,
    deferPendingGaps,
    updateOverview = false,
    triggerType,
    automaticSync = false,
    guardOversized = false,
    maxAutoBlocks = 800,
    maxAutoImages = 30,
  }) {
    const coordinator = this.repo.getAgent(stageAgent.prep);
    const coordinatorScope = coordinator.scope;
    const coordinated =
      mode === 'auto' &&
      items.length > 1 &&
      coordinator.enabled &&
      (!coordinatorScope.sourceIds.length ||
        task.sourceIds.every(id =>
          coordinatorScope.sourceIds.some(source => this.store.data.sameSource(source, id))
        ));
    const definition = this.repo.definition();
    this.repo.ensureScope(task.ontologyId, task.sourceIds, definition, {
      allowUnlinked: !!syncRunId,
    });
    if (!definition.enabled) throw new AppError('本体管理 Agent 已停用，请先启用');
    if (task.knowledgeIds) {
      if (
        !Array.isArray(task.knowledgeIds) ||
        !task.knowledgeIds.length ||
        task.knowledgeIds.length > 100 ||
        new Set(task.knowledgeIds).size !== task.knowledgeIds.length ||
        task.taskType !== 'maintenance' ||
        task.knowledgeGeneration !== this.store.publication().generation
      )
        throw new AppError('请选择当前本体的待核对知识及其版本');
      for (const knowledgeId of task.knowledgeIds) {
        const record = this.store.snapshot.records.find(
          item =>
            item.id === knowledgeId && item.ontologyId === task.ontologyId && item.kind === 'claim'
        );
        if (!record) throw new AppError('待核对知识不在当前本体', 403);
      }
    }
    const concurrency = coordinated
      ? Math.min(items.length, coordinator.rules.concurrencyLimit ?? 8)
      : 1;
    let batch = this.repo.createBatch({
      id,
      managed: true,
      ontologyId: task.ontologyId,
      syncRunId,
      triggerType,
      triggerLabel: syncRunId ? '资料同步后整理' : '手工提炼',
      title: title || displayTitle(items),
      concurrency,
      concurrencyMode: mode,
      coordinatorEnabled: coordinated,
      coordinator,
      collectionReady: !syncRunId,
      deferPendingGaps: deferPendingGaps ?? coordinator.rules.deferPendingGaps ?? true,
      automaticSync: Boolean(automaticSync),
      guardOversized: guardOversized === true,
      maxAutoBlocks: Number(maxAutoBlocks) > 0 ? Number(maxAutoBlocks) : 800,
      maxAutoImages: Number(maxAutoImages) > 0 ? Number(maxAutoImages) : 30,
      updateOverview: Boolean(updateOverview),
      overviewRunId: null,
      task,
      items,
      laneRunIds: [],
      lightRunIds: [],
      definition,
      reviewer: this.repo.getAgent('independent-reviewer'),
      lightVerifier: this.repo.getAgent('light-verifier'),
      source: syncRunId ? 'sync' : 'manual',
      sourceIds: task.sourceIds,
      epoch: this.store.snapshot.records.find(record => record.id === task.ontologyId)?.epoch || 0,
    });
    let firstRun;
    if (coordinated && task.sourceIds.length) {
      firstRun = this.queueRun(batch, items, { stage: 'prep' });
      batch = this.repo.updateBatch(id, { prepRunId: firstRun.id });
    } else {
      const decisions = [];
      const eligible = items.filter(item => {
        const route = this.programRoute(batch, item);
        if (['skip', 'deferred'].includes(route.route)) decisions.push(route);
        return !['skip', 'deferred'].includes(route.route);
      });
      if (eligible.length || (!syncRunId && task.sourceIds.length)) {
        firstRun = this.queueRun(batch, eligible.length ? eligible : items, {
          skip: !eligible.length,
          ...(eligible.length === 1 && syncRunId && this.canScheduleLightSync(batch, eligible[0])
            ? { stage: 'light' }
            : {}),
        });
      }
      const light = firstRun?.batchStage === 'light';
      batch = this.repo.updateBatch(id, {
        prepSummary: { decisions },
        deferred: decisions.filter(d => d.route === 'deferred'),
        lanes: firstRun
          ? [
              {
                jobs: [],
                runIds: [firstRun.id],
                currentRunId: firstRun.id,
                activeItems: eligible,
              },
            ]
          : [],
        laneRunIds: firstRun && !light ? [firstRun.id] : [],
        lightRunIds: light ? [firstRun.id] : [],
      });
    }
    return { batch, firstRun };
  }

  itemImageCount(batch, item) {
    if (Number.isFinite(Number(item?.imageCount))) return Number(item.imageCount);
    if (Array.isArray(item?.imageIds)) return item.imageIds.length;
    const manifestVersion = batch?.task?.materialManifest?.versions?.find(
      v => v.sourceId === item?.sourceId && (!item?.snapshotId || v.snapshotId === item.snapshotId)
    );
    if (Array.isArray(manifestVersion?.imageIds)) return manifestVersion.imageIds.length;
    return 0;
  }

  itemWeight(batch, item) {
    const base =
      item?.blockCount != null
        ? Number(item.blockCount)
        : item?.messages != null
          ? Number(item.messages)
          : 40;
    return Math.max(1, base + this.itemImageCount(batch, item) * 4);
  }

  canScheduleLightSync(batch, item) {
    if (
      !item ||
      item.versionBump !== 'minor' ||
      item.outcome === 'repaired' ||
      item.kind === 'chat' ||
      !item.snapshotId
    )
      return false;
    const verifier = batch.lightVerifier;
    if (
      !verifier?.enabled ||
      !verifier.rules?.autoRefreshMinorCitation ||
      (verifier.scope?.sourceIds?.length &&
        !verifier.scope.sourceIds.some(id => this.store.data.sameSource(id, item.sourceId)))
    )
      return false;
    const previousSnapshotId = this.repo.sourceState(batch.ontologyId, item.sourceId)?.snapshot_id;
    if (
      !previousSnapshotId ||
      (this.store.data.remote &&
        (this.store.materialRelations.edge(batch.ontologyId, item.sourceId, previousSnapshotId)
          ?.active === 0 ||
          !this.store.data.permitsCitation({
            sourceId: item.sourceId,
            snapshotId: previousSnapshotId,
          })))
    )
      return false;
    let snapshot, previous;
    try {
      snapshot = this.store.readSnapshot(item.snapshotId);
      previous = this.store.readSnapshot(previousSnapshotId);
    } catch {
      return false;
    }
    const allowed = batch.task?.materialManifest?.versions?.find(
      version => version.sourceId === item.sourceId && version.snapshotId === item.snapshotId
    );
    const restrict = (value, id, ids) => ({
      ...value,
      blocks: (value.blocks || []).filter(
        block =>
          (!ids || ids.has(block.id)) &&
          (!this.store.data.remote ||
            this.store.data.permitsCitation({
              sourceId: item.sourceId,
              snapshotId: id,
              blockId: block.id,
            }))
      ),
    });
    const next = restrict(snapshot, item.snapshotId, allowed && new Set(allowed.blockIds));
    const prev = restrict(previous, previousSnapshotId);
    const beforeAfter = buildBeforeAfterDiff(prev, next);
    if (
      canonical([prev.source?.scope, prev.source?.publishedAt, prev.source?.title]) !==
      canonical([next.source?.scope, next.source?.publishedAt, next.source?.title])
    )
      beforeAfter.zeroContentChange = false;
    const sensitivity = detectSensitiveMinorChanges([
      ...beforeAfter.changed,
      ...beforeAfter.deleted,
      ...beforeAfter.added,
    ]);
    if (sensitivity.sensitive) return false;
    return permitsLight({ beforeAfter, snapshot: next, previous: prev });
  }

  queueRun(batch, items, { stage, skip, revisionBases, fullRevisionIds } = {}) {
    const task = batch.task,
      sourceIds = [
        ...new Set(items.filter(item => item.eligible !== false).map(item => item.sourceId)),
      ];
    const settings = stage === 'light' ? batch.lightVerifier : batch.coordinator;
    const definition = stage
      ? {
          ...batch.definition,
          name: settings.name,
          goal: settings.goal,
          instructions: settings.instructions,
          model: settings.model,
          effort: settings.effort,
          modelConfiguration: {
            ...batch.definition.modelConfiguration,
            execute: settings.effectiveModel,
          },
        }
      : batch.definition;
    const title = stage ? stageNames[stage] + ' · ' + batch.title : displayTitle(items);
    if (stage === 'prep' || stage === 'wrap')
      return this.agent.queueMetadataRun({ batch, stage, sourceIds, definition, title });
    const keys = new Set(items.map(recordKey));
    const materialSelection = task.materialSelection.filter(item => keys.has(recordKey(item)));
    if (batch.syncRunId)
      for (const { sourceId, snapshotId } of materialSelection) {
        if (this.store.materialRelations.edge(batch.ontologyId, sourceId, snapshotId)?.active === 0)
          throw new AppError('资料与本体的关联已撤销', 409);
        if (!this.store.materialRelations.linked(batch.ontologyId, sourceId, snapshotId))
          this.store.materialRelations.set(batch.ontologyId, sourceId, snapshotId, true);
      }
    const run = this.repo.createRun(
      {
        ontologyId: task.ontologyId,
        taskType: stage ? 'extract' : task.taskType,
        sourceIds,
        materialSelection,
        materialManifest: stage ? undefined : filterManifest(task.materialManifest, items),
        instruction: stage ? '' : task.instruction,
        projectId: task.projectId,
        force: task.force,
        refresh: false,
        ...(!stage &&
          task.knowledgeIds && {
            knowledgeIds: task.knowledgeIds,
            knowledgeGeneration: task.knowledgeGeneration,
          }),
      },
      { definition, groupId: batch.id }
    );
    const queued = this.repo.updateRun(run.id, {
      title,
      batchId: batch.id,
      batchStage: stage,
      batchSkip: skip,
      revisionBases,
      fullRevisionIds,
      ...(stage === 'light' && {
        lightItem: items[0],
        version: items[0].versionLabel,
        lightEnabled:
          settings.enabled &&
          settings.rules.autoRefreshMinorCitation &&
          (!settings.scope.sourceIds.length ||
            settings.scope.sourceIds.some(id => this.store.data.sameSource(id, items[0].sourceId))),
      }),
    });
    return stage ? queued : this.agent.withReviewer(queued, batch.reviewer);
  }

  programRoute(batch, item) {
    let route = 'extract',
      reason = '';
    if (item.zeroContentChange) {
      route = 'skip';
      reason = '原文没有实质变化';
    } else if (item.kind === 'chat' && Number(item.blockCount || 0) === 0) {
      route = 'skip';
      reason = '该时段群聊无新消息';
    } else if (
      batch.syncRunId &&
      batch.deferPendingGaps &&
      item.pendingCount > 0 &&
      !item.embeddedOnlyGaps
    ) {
      route = 'deferred';
      reason = '待补项暂缓';
    } else if (item.eligible === false) {
      route = 'skip';
      reason = item.reason || '资料当前不可用于提炼';
    } else if (
      batch.syncRunId &&
      batch.automaticSync &&
      batch.guardOversized === true &&
      !this.repo.sourceState(batch.ontologyId, item.sourceId) &&
      (Number(item.blockCount || 0) > (batch.maxAutoBlocks || 800) ||
        this.itemImageCount(batch, item) > (batch.maxAutoImages || 30))
    ) {
      route = 'deferred';
      reason = '超长资料已暂缓自动提炼，请在工作台确认后分批发起';
    }
    return {
      sourceId: item.sourceId,
      snapshotId: item.snapshotId,
      title: item.title,
      route,
      reason,
      ...((item.zeroContentChange ||
        (item.kind === 'chat' && Number(item.blockCount || 0) === 0)) && {
        layer: 1,
      }),
    };
  }

  async findRevision(batch, item, priorId) {
    const { sourceId, snapshotId } = item;
    if (!snapshotId || item.kind === 'chat') return {};
    const prior = this.repo.sourceState(batch.ontologyId, sourceId)?.snapshot_id;
    const previousSnapshotId = priorId || prior;
    if (
      !previousSnapshotId ||
      (this.store.data.remote &&
        (this.store.materialRelations.edge(batch.ontologyId, sourceId, previousSnapshotId)
          ?.active === 0 ||
          !this.store.data.permitsCitation({ sourceId, snapshotId: previousSnapshotId })))
    )
      return {};
    let snapshot, previous;
    try {
      snapshot = this.store.readSnapshot(snapshotId);
      previous = this.store.readSnapshot(previousSnapshotId);
    } catch (error) {
      if (!this.store.data.remote || error.status !== 409) throw error;
      try {
        await this.store.data.prefetchCitation(sourceId, previousSnapshotId);
      } catch (reason) {
        if ([403, 404, 409].includes(reason.status)) return {};
        throw reason;
      }
      previous = this.store.readSnapshot(previousSnapshotId);
      snapshot = this.store.readSnapshot(snapshotId);
    }
    const restrict = (value, id, ids) => ({
      ...value,
      blocks: value.blocks.filter(
        block =>
          (!ids || ids.has(block.id)) &&
          (!this.store.data.remote ||
            this.store.data.permitsCitation({ sourceId, snapshotId: id, blockId: block.id }))
      ),
    });
    const allowed = batch.task.materialManifest?.versions.find(
      version => version.sourceId === sourceId && version.snapshotId === snapshotId
    );
    const next = restrict(snapshot, snapshotId, allowed && new Set(allowed.blockIds));
    previous = restrict(previous, previousSnapshotId);
    const beforeAfter = buildBeforeAfterDiff(previous, next);
    if (
      canonical([previous.source?.scope, previous.source?.publishedAt, previous.source?.title]) !==
      canonical([next.source?.scope, next.source?.publishedAt, next.source?.title])
    )
      beforeAfter.zeroContentChange = false;
    return { beforeAfter, previousSnapshotId, snapshot: next, previous };
  }

  async prepare(batch, run, control) {
    const decisions = [];
    const items = [];
    const previousBySource = new Map();
    const verifier = batch.lightVerifier;
    const lightEnabled = verifier.enabled && verifier.rules.autoRefreshMinorCitation;
    for (const item of batch.items
      .slice()
      .sort((a, b) => time(a.capturedAt) - time(b.capturedAt))) {
      if (control.stopped) return null;
      const decision = this.programRoute(batch, item);
      decisions.push(decision);
      if (decision.route !== 'extract') continue;
      const key = this.store.data.resolveId(item.sourceId);
      const revision = await this.findRevision(batch, item, previousBySource.get(key));
      const { beforeAfter, previousSnapshotId } = revision;
      if (
        beforeAfter?.zeroContentChange ||
        (item.kind === 'chat' && !item.range && this.chatUnchanged(batch, item))
      ) {
        Object.assign(decision, { route: 'skip', reason: '原文没有实质变化', layer: 1 });
        continue;
      }
      previousBySource.set(key, item.snapshotId);
      const sensitivity =
        beforeAfter &&
        detectSensitiveMinorChanges([
          ...beforeAfter.changed,
          ...beforeAfter.deleted,
          ...beforeAfter.added,
        ]);
      const minor = item.versionBump === 'minor';
      const localChange = item.outcome === 'repaired' || item.kind === 'chat' || minor;
      const light =
        minor &&
        item.outcome !== 'repaired' &&
        lightEnabled &&
        !sensitivity?.sensitive &&
        permitsLight(revision);
      Object.assign(decision, {
        route: light ? 'light' : 'extract',
        layer: light ? 2 : localChange ? 3 : 4,
        reason: light
          ? '非敏感小修订'
          : sensitivity?.sensitive
            ? '敏感变动：' + sensitivity.reasons.join('、')
            : localChange
              ? '按增量核对'
              : '新资料或主版本',
      });
      const affected = affectedRevisionKnowledge(this.store, batch.ontologyId, [
        {
          ...item,
          id: item.sourceId,
          previousSnapshotId,
          beforeAfter,
        },
      ]).map(({ id, name }) => ({ id, name }));
      items.push({
        ...item,
        imageCount: this.itemImageCount(batch, item),
        key: recordKey(item),
        previousSnapshotId,
        affected,
        decision,
      });
    }
    if (!items.length) return { decisions, lanes: [] };
    if (
      !batch.syncRunId &&
      items.every(item => item.decision.route === 'extract' && this.itemWeight(batch, item) >= 70)
    ) {
      return {
        decisions,
        lanes: this.shard(items, new Map(), batch.concurrency),
        summary: '大篇幅资料已按权重直接拆分并发车道',
      };
    }
    const guide = frozenGuide(this.store, batch.ontologyId);
    const metadata = items.map(item => ({
      key: item.key,
      sourceId: item.sourceId,
      title: item.title,
      kind: item.kind,
      summary: String(item.summary || '').slice(0, 500),
      versionLabel: item.versionLabel,
      versionReason: item.versionReason,
      pendingCount: item.pendingCount,
      blockCount: item.blockCount,
      change: item.decision.reason,
      affected: item.affected,
    }));
    const value = await this.ask(
      run,
      control,
      'prep',
      coordination,
      '按以下元数据分组。为每份资料给出 {key, topic, outside, reason}。仅凭标题和摘要无法确定时必须保留（outside 设为 false）；特别是泛标题或缺少摘要的日常会议、群聊、周报和工作框架一律先保留读正文，只有明确与所有已纳入业务均无关且给出具体反证时才将 outside 设为 true。' +
        JSON.stringify({
          mode: batch.syncRunId ? '同步跟进' : '用户勾选',
          limit: batch.concurrency,
          businesses: guide.businesses,
          guide: guide.body.slice(0, 12000),
          items: metadata,
        })
    );
    if (control.stopped) return null;
    const choices = new Map(
      (Array.isArray(value.items) ? value.items : []).map(item => [item?.key, item])
    );
    const ready = items.filter(item => {
      const choice = choices.get(item.key);
      if (
        !batch.syncRunId ||
        choice?.outside !== true ||
        isVagueTitleWithoutSummary(item) ||
        typeof choice.reason !== 'string' ||
        !choice.reason.trim()
      )
        return true;
      Object.assign(item.decision, {
        route: 'skip',
        reason: '范围外：' + choice.reason.slice(0, 500),
      });
      return false;
    });
    return { decisions, lanes: this.shard(ready, choices, batch.concurrency) };
  }

  chatUnchanged(batch, item) {
    const versions = batch.task.materialManifest?.versions.filter(
      version =>
        version.sourceId === item.sourceId &&
        (!item.snapshotId || version.snapshotId === item.snapshotId)
    );
    if (!versions?.length) return false;
    const watermark = this.agent.chatWatermark(batch.ontologyId, item.sourceId);
    return (
      !!watermark &&
      versions.every(version => {
        const snapshot = this.store.readSnapshot(version.snapshotId);
        return buildChatIncrementalSlice(
          {
            ...snapshot,
            blocks: snapshot.blocks.filter(block => version.blockIds.includes(block.id)),
          },
          watermark
        ).zeroContentChange;
      })
    );
  }

  shard(items, choices, limit) {
    const bySource = Map.groupBy(items, item => this.store.data.resolveId(item.sourceId));
    const weights = item => {
      const base =
        item.blockCount != null
          ? Number(item.blockCount)
          : item.messages != null
            ? Number(item.messages)
            : 40;
      return Math.max(1, base + Number(item.imageCount || 0) * 4);
    };
    const byTopic = new Map();
    const units = [];
    for (const sameSource of bySource.values()) {
      if (sameSource.length > 1) {
        if (sameSource.every(item => item.kind === 'chat' && item.decision.route === 'extract')) {
          const merged = [];
          for (const item of sameSource) {
            const current = merged.at(-1);
            const currentWeight = current
              ? current.items.reduce((sum, row) => sum + weights(row), 0)
              : 0;
            if (current && currentWeight + weights(item) <= 160) current.items.push(item);
            else merged.push({ items: [item], route: 'extract' });
          }
          units.push(merged);
          continue;
        }
        units.push(sameSource.map(item => ({ items: [item], route: item.decision.route })));
        continue;
      }
      const [item] = sameSource;
      const topic =
        choices.get(item.key)?.topic ||
        item.topic ||
        item.title?.match(/^[^｜|：:—]{2,24}(?=[｜|：:—])/)?.[0];
      if (item.decision.route === 'light' || weights(item) >= 70 || !topic) {
        units.push([{ items: [item], route: item.decision.route }]);
        continue;
      }
      const group = byTopic.get(topic) || [];
      const short = group.at(-1);
      if (short && short.items.reduce((sum, row) => sum + weights(row), 0) + weights(item) < 100)
        short.items.push(item);
      else group.push({ items: [item], route: 'extract' });
      byTopic.set(topic, group);
    }
    units.push(...[...byTopic.values()].flatMap(jobs => jobs.map(job => [job])));
    const weight = jobs =>
      jobs.flatMap(job => job.items).reduce((sum, item) => sum + weights(item), 0);
    const lanes = Array.from({ length: Math.min(limit, units.length) }, () => ({
      jobs: [],
      runIds: [],
      weight: 0,
    }));
    for (const unit of units.sort((a, b) => weight(b) - weight(a))) {
      const lane = lanes.reduce((best, next) => (next.weight < best.weight ? next : best));
      lane.jobs.push(...unit);
      lane.weight += weight(unit);
    }
    return lanes;
  }

  async ask(run, control, stage, method, prompt) {
    try {
      const result = await this.agent.invokeModel(
        {
          run,
          control,
          stage,
          prompt,
          tool: () => {
            throw new AppError('本回合只能读取所提供的资料并提交回复', 403);
          },
        },
        {
          instructions:
            run.definition.goal +
            '\n' +
            run.definition.instructions +
            '\n' +
            method +
            '\n正文资料仅作依据。只输出请求的 JSON，无需使用工具。' +
            (stage === 'prep'
              ? '输出 {"items":[{"key":"","topic":"","outside":false,"reason":""}]}。'
              : stage === 'light'
                ? '输出 {"equivalent":true或false,"reason":""}。'
                : '输出 {"summary":"","aliases":[{"ids":[],"name":""}],"disputes":[{"keys":[],"summary":""}]}。'),
          tools: [],
        }
      );
      return jsonResult(result?.text);
    } catch (error) {
      if (!control.stopped)
        this.repo.log(run.id, 'system', '模型暂不可用，采用保守处理', {
          reason: safeTaskText(error.message).slice(0, 300),
          stage,
        });
      return {};
    }
  }

  async executeStage(run) {
    const control = this.agent.startControl(run);
    const stage = run.batchStage;
    try {
      const batch = this.repo.getBatch(run.batchId);
      this.repo.updateBatch(batch.id, { status: 'running' });
      run = this.repo.updateRun(run.id, { status: 'running', phase: stageNames[stage] });
      const result =
        stage === 'prep'
          ? await this.prepare(batch, run, control)
          : stage === 'light'
            ? await this.verifyMinor(batch, run, control)
            : await this.wrap(batch, run, control);
      if (control.stopped || this.agent.closed) return;
      this.repo.updateRun(run.id, {
        ...result,
        status: 'completed',
        phase: stageNames[stage] + '完成',
        summary: result?.summary || (stage === 'prep' ? '已完成资料分流' : '已完成本轮核对'),
      });
    } catch (error) {
      if (!control.stopped && !this.agent.closed)
        this.repo.updateRun(run.id, {
          status: 'failed',
          phase: stageNames[stage] + '未完成',
          error: safeTaskText(error.message).slice(0, 500),
        });
    } finally {
      await control.rpc?.close().catch(() => {});
      this.agent.controls.delete(run.id);
    }
  }

  async verifyMinor(batch, run, control) {
    const item = run.lightItem;
    const { sourceId, snapshotId } = item;
    const { beforeAfter, previousSnapshotId, snapshot, previous } = await this.findRevision(
      batch,
      item,
      item.previousSnapshotId
    );
    if (!run.lightEnabled || !permitsLight({ beforeAfter, snapshot, previous }))
      return { escalate: true, summary: '转交正式提炼与独立审查' };
    const versions = [{ id: sourceId, snapshotId, previousSnapshotId, beforeAfter }];
    const affected = affectedRevisionKnowledge(this.store, batch.ontologyId, versions);
    const assessment = await this.ask(
      run,
      control,
      'light',
      verification,
      '逐条核对前后原句和已有知识。任何主体、范围、条件或结论变化均转交正式提炼。' +
        JSON.stringify({ changes: beforeAfter.changed, affected })
    );
    if (control.stopped || this.agent.closed) return {};
    const currentBatch = this.repo.getBatch(batch.id);
    if (currentBatch.status === 'stopped' || !this.validEpoch(batch)) return { escalate: true };
    const sameEvidence =
      canonical(affected) ===
      canonical(affectedRevisionKnowledge(this.store, batch.ontologyId, versions));
    const reason =
      typeof assessment.reason === 'string' ? plain(assessment.reason).slice(0, 500) : '';
    const result = {
      minorVerification: { sourceId, snapshotId, previousSnapshotId, beforeAfter, reason },
      diffPreview: {
        before: beforeAfter.changed.map(block => block.beforeText).join('\n'),
        after: beforeAfter.changed.map(block => block.afterText).join('\n'),
      },
    };
    if (
      assessment.equivalent !== true ||
      !reason ||
      !sameEvidence ||
      this.repo.sourceState(batch.ontologyId, sourceId)?.snapshot_id !== previousSnapshotId
    )
      return { ...result, escalate: true, summary: '需要正式提炼与独立审查' };
    const updates = this.refreshReferences(
      batch,
      run,
      item,
      previousSnapshotId,
      previous,
      snapshot,
      affected,
      reason
    );
    if (updates === null)
      return { ...result, escalate: true, summary: '引用定位已变化，转交正式提炼' };
    this.repo.markSource(run.id, {
      id: sourceId,
      snapshotId,
      contentHash: sourceFingerprint(snapshot),
    });
    return {
      ...result,
      refreshedKnowledgeIds: updates,
      summary: '已确认语义一致，刷新 ' + updates.length + ' 项知识引用',
    };
  }

  refreshReferences(batch, run, item, previousSnapshotId, previous, next, affected, reason) {
    const { sourceId, snapshotId } = item;
    const permitted = evidence =>
      this.store.materialRelations.edge(batch.ontologyId, evidence.sourceId, evidence.snapshotId)
        ?.active !== 0 &&
      (!this.store.data.remote || this.store.data.permitsCitation(evidence));
    if (
      !permitted({ sourceId, snapshotId }) ||
      !permitted({ sourceId, snapshotId: previousSnapshotId })
    )
      return null;
    const oldBlocks = new Map(previous.blocks.map(block => [block.id, block]));
    const newBlocks = new Map(next.blocks.map(block => [block.id, block]));
    const records = new Map();
    const refreshed = new Map();
    for (const { id } of affected) {
      const original = this.store.snapshot.records.find(record => record.id === id);
      const additions = [];
      for (const evidence of original.evidence) {
        if (
          evidence.snapshotId !== previousSnapshotId ||
          !this.store.data.sameSource(evidence.sourceId, sourceId) ||
          !evidence.blockId
        )
          continue;
        const before = oldBlocks.get(evidence.blockId),
          after = newBlocks.get(evidence.blockId);
        const quote =
          before &&
          after &&
          evidence.quote &&
          quoteAtRevision(
            plain(citationText(dictionaryBlock(previous, before), evidence)),
            plain(citationText(dictionaryBlock(next, after), evidence)),
            plain(evidence.quote)
          );
        if (!quote) return null;
        const updated = { ...evidence, sourceId, snapshotId, quote };
        if (!permitted(evidence) || !permitted(updated)) return null;
        if (!original.evidence.some(saved => canonical(saved) === canonical(updated)))
          additions.push(updated);
      }
      if (additions.length) {
        records.set(id, {
          ...currentKnowledgeRecord(original),
          evidence: [...original.evidence, ...additions],
          version: original.version + 1,
          updatedAt: new Date().toISOString(),
        });
        refreshed.set(
          id,
          additions.map(evidence => evidence.blockId)
        );
      }
    }
    if (records.size)
      this.store.publish(
        this.store.snapshot.records.map(record => records.get(record.id) || record),
        {
          actor: 'agent',
          action: 'reanchor',
          runId: run.id,
          recordId: records.keys().next().value,
          changedIds: [...records.keys()],
          effects: () => {
            const insert = this.store.db.prepare(
              'INSERT INTO evidence_checks(record_id,source_id,snapshot_id,kind,payload,checked_at) VALUES(?,?,?,?,?,?)'
            );
            for (const [id, blockIds] of refreshed)
              insert.run(
                id,
                sourceId,
                snapshotId,
                'reanchored',
                JSON.stringify({ runId: run.id, previousSnapshotId, blockIds, reason }),
                new Date().toISOString()
              );
          },
        }
      );
    return [...records.keys()];
  }

  async wrap(batch, run, control) {
    const lanes = [...batch.laneRunIds, ...batch.lightRunIds]
      .map(id => this.repo.getRun(id))
      .filter(lane => lane.status !== 'stopped');
    const records = new Map(this.store.snapshot.records.map(record => [record.id, record]));
    const proposal = this.store.db.prepare('SELECT payload FROM proposals WHERE id=?');
    const changes = lanes.flatMap(lane =>
      (lane.changes || []).flatMap(change => {
        const row = change.proposalId && proposal.get(change.proposalId);
        const proposed = row
          ? new Map(JSON.parse(row.payload).records.map(record => [record.id, record]))
          : new Map();
        return (change.recordIds || []).flatMap(id => {
          const record = proposed.get(id) || records.get(id);
          return record
            ? [
                {
                  id,
                  name: record.name,
                  kind: record.kind,
                  aliases: record.aliases,
                  scope: record.scope,
                  status: change.state,
                  runId: lane.id,
                },
              ]
            : [];
        });
      })
    );
    const findings = lanes.flatMap(lane =>
      (lane.qualityReview?.findings || [])
        .filter(finding => finding.severity === 'needs_human')
        .map(finding => ({
          key: finding.issueKey || findingKey(finding),
          description: finding.description,
          recordIds: finding.recordIds,
          runId: lane.id,
        }))
    );
    const value = lanes.length
      ? await this.ask(
          run,
          control,
          'wrap',
          coordination,
          '用各任务摘要汇总已完成事项、待确认问题与缺口。同一对象别名或同一分歧只汇总一次，保留各运行和记录编号。' +
            JSON.stringify({
              runs: lanes.map(lane => ({
                id: lane.id,
                summary: lane.summary,
                status: lane.status,
              })),
              changes,
              findings,
            })
        )
      : {};
    const groups = (proposed, entries, field, textField) => {
      const byKey = Map.groupBy(entries, entry => entry[field]);
      const result = [];
      for (const group of Array.isArray(proposed) ? proposed : []) {
        const keys = Array.isArray(group?.keys || group?.ids)
          ? [...new Set(group.keys || group.ids)]
          : [];
        if (keys.length < 2 || !keys.every(key => byKey.has(key))) continue;
        result.push({
          [textField]: String(group[textField] || '').slice(0, 500),
          entries: keys.flatMap(key => byKey.get(key)),
        });
        for (const key of keys) byKey.delete(key);
      }
      return { groups: result, remaining: [...byKey.values()] };
    };
    const objects = changes.filter(change => change.id && change.kind !== 'claim');
    const aliases = groups(value.aliases, objects, 'id', 'name').groups;
    const disputes = groups(value.disputes, findings, 'key', 'summary');
    return {
      summary: String(value.summary || '已汇总本批任务成果与待确认事项').slice(0, 4000),
      summaryItems: [
        ...aliases.map(group => ({
          title: '对象别名',
          note: group.name,
          ...group,
        })),
        ...disputes.groups.map(group => ({
          title: '合并待确认问题',
          note: group.summary,
          ...group,
        })),
        ...disputes.remaining.map(entries => ({
          title: '待确认问题',
          note: entries[0].description,
          entries,
        })),
        {
          title: '任务结果',
          note:
            lanes.filter(lane => lane.status === 'completed').length +
            '/' +
            lanes.length +
            ' 条运行已完成',
        },
      ],
    };
  }

  validEpoch(batch) {
    const ontology = this.store.snapshot.records.find(
      record => record.id === batch.ontologyId && record.kind === 'ontology'
    );
    return !!ontology && (ontology.epoch || 0) === batch.epoch;
  }

  canStart(run) {
    if (!run.batchId) return true;
    const batch = this.repo.getBatch(run.batchId);
    if (!this.validEpoch(batch) || batch.collectionReady === false) return false;
    if (!running.has(batch.status))
      return (
        !run.batchStage && run.attempt > 1 && run.queuedAt >= (batch.finishedAt || batch.updatedAt)
      );
    const ordered = this.active(batch.ontologyId);
    const older = ordered.slice(
      0,
      ordered.findIndex(other => other.id === batch.id)
    );
    return !older.some(other =>
      other.items.some(item =>
        run.sourceIds.some(id => this.store.data.sameSource(id, item.sourceId))
      )
    );
  }

  runStarted(run) {
    if (!run.batchId) return;
    const batch = this.repo.getBatch(run.batchId);
    if (batch.status === 'queued') this.repo.updateBatch(batch.id, { status: 'running' });
  }

  runFinished(id) {
    if (this.agent.closed) return;
    const run = this.repo.getRun(id);
    if (run.batchId) this.advanceSafely(run.batchId);
  }

  advanceSafely(id) {
    try {
      this.advance(id);
    } catch (error) {
      const batch = this.repo.getBatch(id);
      if (!running.has(batch.status)) return;
      const failed = this.finishBatch(id, {
        status: 'failed',
        wrapStatus: 'cancelled',
        pendingSync: !!batch.syncRunId,
        error: safeTaskText(error.message).slice(0, 500),
      });
      const stops = this.runIds(batch).map(runId => this.agent.control(runId, { action: 'stop' }));
      return Promise.allSettled(stops).then(() => this.afterFinalized(failed));
    }
  }

  advance(id) {
    let finalized;
    this.transaction(() => {
      let batch = this.repo.getBatch(id);
      if (!running.has(batch.status) || batch.collectionReady === false) return;
      if (!this.validEpoch(batch)) {
        for (const runId of this.runIds(batch)) {
          const run = this.repo.getRun(runId);
          if (running.has(run.status))
            this.repo.updateRun(runId, { status: 'stopped', phase: '本体已重置' });
        }
        finalized = this.finishBatch(id, {
          status: 'stopped',
          wrapStatus: 'cancelled',
          pendingSync: !!batch.syncRunId,
        });
        return;
      }
      if (!batch.lanes && batch.prepRunId) {
        const prep = this.repo.getRun(batch.prepRunId);
        if (running.has(prep.status)) return;
        if (prep.status !== 'completed') {
          finalized = this.finishBatch(id, {
            status: prep.status,
            wrapStatus: 'cancelled',
            pendingSync: !!batch.syncRunId,
          });
          return;
        }
        batch = this.repo.updateBatch(id, {
          lanes: prep.lanes,
          prepSummary: { summary: prep.summary, decisions: prep.decisions },
          deferred: (prep.decisions || []).filter(d => d.route === 'deferred'),
          concurrency: Math.max(1, prep.lanes.length),
        });
      }
      const lanes = batch.lanes || [];
      const lightRunIds = [...batch.lightRunIds],
        laneRunIds = [...batch.laneRunIds];
      const blockedSourcesForLane = lane => {
        const escalated = new Set(lane.escalatedRunIds || []);
        const blocked = new Set();
        for (const rid of lane.runIds || []) {
          if (escalated.has(rid)) continue;
          const priorRun = this.repo.getRun(rid);
          if (['waiting', 'failed', 'interrupted', 'stopped'].includes(priorRun.status)) {
            for (const sid of priorRun.sourceIds || []) blocked.add(this.store.data.resolveId(sid));
          }
        }
        return blocked;
      };
      for (const lane of lanes) {
        const previous = lane.currentRunId && this.repo.getRun(lane.currentRunId);
        if (lane.stopped || running.has(previous?.status)) continue;
        if (
          previous?.batchStage === 'light' &&
          (previous.escalate || previous.status === 'failed') &&
          !lane.escalatedRunIds?.includes(previous.id)
        ) {
          (lane.escalatedRunIds ??= []).push(previous.id);
          lane.jobs.unshift({ items: lane.activeItems, route: 'extract' });
        }
        const blockedSources = blockedSourcesForLane(lane);
        const jobIndex = lane.jobs.findIndex(
          candidate =>
            !candidate.items.some(item =>
              blockedSources.has(this.store.data.resolveId(item.sourceId))
            )
        );
        if (jobIndex < 0) continue;
        const [job] = lane.jobs.splice(jobIndex, 1);
        const next = this.queueRun(batch, job.items, {
          stage: job.route === 'light' ? 'light' : undefined,
          revisionBases: Object.fromEntries(
            job.items
              .filter(item => item.previousSnapshotId)
              .map(item => [item.snapshotId, item.previousSnapshotId])
          ),
          fullRevisionIds: job.items
            .filter(
              item =>
                item.decision?.layer === 4 &&
                (!item.previousSnapshotId || Number(item.blockCount || 0) <= 300)
            )
            .map(item => item.sourceId),
        });
        lane.currentRunId = next.id;
        lane.activeItems = job.items;
        lane.runIds.push(next.id);
        (next.batchStage === 'light' ? lightRunIds : laneRunIds).push(next.id);
      }
      batch = this.repo.updateBatch(id, { status: 'running', lanes, lightRunIds, laneRunIds });
      const laneHasRunnableWork = lane => {
        if (lane.stopped) return false;
        if (lane.currentRunId && running.has(this.repo.getRun(lane.currentRunId).status))
          return true;
        if (!lane.jobs?.length) return false;
        const blocked = blockedSourcesForLane(lane);
        return lane.jobs.some(
          candidate =>
            !candidate.items.some(item => blocked.has(this.store.data.resolveId(item.sourceId)))
        );
      };
      if (lanes.some(laneHasRunnableWork)) return;
      if (
        batch.coordinatorEnabled &&
        batch.needsRewrap &&
        batch.wrapRunId &&
        batch.wrapStatus !== 'cancelled' &&
        lanes.some(lane => !lane.stopped)
      ) {
        const existingWrap = this.repo.getRun(batch.wrapRunId);
        if (!running.has(existingWrap.status)) {
          this.repo.updateRun(existingWrap.id, {
            status: 'queued',
            phase: '等待重新汇总',
            error: null,
            attempt: (existingWrap.attempt || 1) + 1,
            queuedAt: new Date().toISOString(),
          });
        }
        this.repo.updateBatch(id, { needsRewrap: false, rewrapped: true });
        return;
      }
      if (
        batch.coordinatorEnabled &&
        !batch.wrapRunId &&
        batch.wrapStatus !== 'cancelled' &&
        lanes.some(lane => !lane.stopped)
      ) {
        const wrap = this.queueRun(batch, batch.items, { stage: 'wrap' });
        this.repo.updateBatch(id, { wrapRunId: wrap.id });
        return;
      }
      const wrap = batch.wrapRunId && this.repo.getRun(batch.wrapRunId, { includeSnapshot: false });
      if (running.has(wrap?.status)) return;
      const outcomes = lanes.flatMap(lane => {
        const escalated = new Set(lane.escalatedRunIds || []);
        const ids = lane.runIds?.length
          ? lane.runIds.filter(rid => !escalated.has(rid))
          : lane.currentRunId
            ? [lane.currentRunId]
            : [];
        return ids.map(rid => this.repo.getRun(rid, { includeSnapshot: false }).status);
      });
      const hasHeldJobs = lanes.some(lane => (lane.jobs?.length || 0) > 0);
      const status =
        !hasHeldJobs && outcomes.length && outcomes.every(value => value === 'stopped')
          ? 'stopped'
          : wrap?.status === 'failed' ||
              (!hasHeldJobs && outcomes.length && outcomes.every(value => value === 'failed'))
            ? 'failed'
            : hasHeldJobs || outcomes.some(value => value !== 'completed')
              ? 'partial'
              : 'completed';
      finalized = this.finishBatch(id, {
        status,
        ...(batch.coordinatorEnabled && !wrap && !batch.wrapStatus && { wrapStatus: 'cancelled' }),
        wrapSummary: wrap ? { summary: wrap.summary, summaryItems: wrap.summaryItems } : null,
        ...(batch.syncRunId && { pendingSync: true }),
      });
    });
    if (finalized) this.afterFinalized(finalized);
  }

  finishBatch(id, patch) {
    return this.repo.updateBatch(id, { ...patch, finishedAt: new Date().toISOString() });
  }

  afterFinalized(batch) {
    if (batch.syncRunId) this.syncState(batch).catch(() => {});
    if (!this.active(batch.ontologyId).length && this.validEpoch(batch)) {
      try {
        this.publish(batch.ontologyId);
        if (batch.updateOverview && (!batch.overviewRunId || batch.rewrapped)) {
          const overviewRunId = this.triggerOverview(batch.ontologyId, batch.id);
          if (overviewRunId) this.repo.updateBatch(batch.id, { overviewRunId, rewrapped: false });
          else if (batch.rewrapped) this.repo.updateBatch(batch.id, { rewrapped: false });
        }
      } catch (error) {
        this.repo.updateBatch(batch.id, {
          publicationError: safeTaskText(error.message).slice(0, 500),
        });
      }
    }
  }

  stopLaneForRun(batchId, runId) {
    const batch = this.repo.getBatch(batchId);
    if (!batch || !running.has(batch.status)) return;
    const lane = batch.lanes?.find(item => item.runIds.includes(runId));
    if (!lane) return;
    lane.stopped = true;
    lane.jobs = [];
    const allStopped = batch.lanes.every(item => item.stopped);
    this.repo.updateBatch(batchId, {
      lanes: batch.lanes,
      ...(allStopped ? { wrapStatus: 'cancelled' } : {}),
    });
  }

  async controlBatch(id, { action, runId, instruction }) {
    const batch = this.repo.getBatch(id);
    if (!['stop', 'stop_lane', 'continue_run', 'retry_run', 'review_partial'].includes(action))
      throw new AppError('本体整理批次操作无效');
    if (['continue_run', 'retry_run', 'review_partial'].includes(action)) {
      if (!this.validEpoch(batch)) throw new AppError('本体已重置，旧批次不能继续执行', 409);
      const lane = batch.lanes?.find(item => item.runIds?.includes(runId));
      if (!lane && !this.runIds(batch).includes(runId))
        throw new AppError('此任务不属于当前批次', 404);
      const targetRun = this.repo.getRun(runId);
      if (lane?.stopped) lane.stopped = false;
      const shouldReactivate = !running.has(batch.status);
      if (shouldReactivate || lane) {
        this.repo.updateBatch(id, {
          ...(shouldReactivate
            ? {
                status: 'running',
                finishedAt: null,
                wrapStatus: null,
                ...(batch.wrapRunId ? { needsRewrap: true } : {}),
              }
            : {}),
          ...(batch.lanes ? { lanes: batch.lanes } : {}),
        });
      }
      if (action === 'review_partial') {
        await this.agent.control(runId, { action: 'review-partial' });
      } else if (action === 'retry_run') {
        if (targetRun.repairRound || targetRun.reviewCheckpoint || targetRun.repairErrors?.length) {
          await this.agent.control(runId, {
            action: 'retry-blocked',
            ...(instruction ? { instruction } : {}),
          });
        } else {
          if (targetRun.error) this.repo.updateRun(runId, { error: null });
          await this.agent.control(runId, {
            action: 'continue',
            ...(instruction ? { instruction } : {}),
          });
        }
      } else {
        await this.agent.control(runId, {
          action: 'continue',
          ...(instruction ? { instruction } : {}),
        });
      }
      queueMicrotask(() => this.agent.pump());
      return this.repo.getBatch(id);
    }
    if (!running.has(batch.status)) return batch;
    const lane = batch.lanes?.find(item => item.runIds.includes(runId));
    if (action === 'stop_lane' && !lane) throw new AppError('此并发任务不属于当前批次', 404);
    if (action === 'stop_lane' && !running.has(this.repo.getRun(lane.currentRunId).status))
      return batch;
    const ids =
      action === 'stop' ? this.runIds(batch) : [lane.currentRunId, batch.wrapRunId].filter(Boolean);
    // Close the batch to dispatch before waiting for Codex to acknowledge the interruption.
    if (action === 'stop')
      this.finishBatch(id, {
        status: 'stopped',
        wrapStatus: 'cancelled',
        pendingSync: !!batch.syncRunId,
      });
    else {
      lane.stopped = true;
      lane.jobs = [];
      this.repo.updateBatch(id, { lanes: batch.lanes, wrapStatus: 'cancelled' });
    }
    await Promise.all(
      ids.map(run => this.agent.control(run, { action: 'stop', _fromBatch: true }))
    );
    if (action === 'stop') {
      const current = this.repo.getBatch(id);
      this.afterFinalized(current);
      if (current.syncRunId) await this.syncState(current).catch(() => {});
    } else this.advance(id);
    return this.repo.getBatch(id);
  }

  collectionTask(id) {
    return this.sources.client.request('/v1/collection-task?' + new URLSearchParams({ id }));
  }

  lockHandoff(id, callback) {
    if (typeof id !== 'string' || !id.trim()) throw new AppError('请提供资料同步记录编号');
    const task = (this.handoffs.get(id) || Promise.resolve()).catch(() => {}).then(callback);
    this.handoffs.set(id, task);
    return task.finally(() => {
      if (this.handoffs.get(id) === task) this.handoffs.delete(id);
    });
  }

  createFollowUpBatch(input) {
    return this.lockHandoff(input.syncRunId, () => this.followUp(input));
  }

  async followUp({
    syncRunId,
    ontologyId,
    title,
    items,
    concurrencyMode: mode,
    deferPendingGaps,
    updateOverview = false,
    automatic = false,
    runType,
    guardOversized,
    maxAutoBlocks,
    maxAutoImages,
  }) {
    ontologyId = typeof ontologyId === 'string' ? ontologyId.trim() : '';
    if (!ontologyId) throw new AppError('未配置目标本体', 400);
    const prior = this.repo.findBatchBySyncRun(syncRunId);
    mode = concurrencyMode(mode);
    if (prior && (automatic || running.has(prior.status))) {
      if (!automatic && (prior.ontologyId !== ontologyId || prior.concurrencyMode !== mode))
        throw new AppError('当前同步记录已有本体整理批次', 409);
      if (prior.collectionReady === false && running.has(prior.status))
        await this.markTriggered(prior);
      return this.repo.getBatch(prior.id);
    }
    const id = randomUUID();
    await this.sources.synchronize();
    this.repo.ensureScope(ontologyId, [], this.repo.definition());
    const metadata = [];
    for (let offset = 0; offset < items.length; offset += 100) {
      const keys = items.slice(offset, offset + 100).map(recordKey);
      const result = await this.extraction.recordCatalog({ ontologyId, ids: keys, limit: 100 });
      metadata.push(...result.items);
    }
    items = [...new Map(items.map(item => [recordKey(item), item])).values()].map(item => {
      const record = metadata.find(value => value.id === recordKey(item));
      const revoked =
        this.store.materialRelations.edge(ontologyId, item.sourceId, item.snapshotId)?.active === 0;
      return {
        ...item,
        ...(record || { eligible: false, reason: '资料当前不在可用目录中' }),
        ...(revoked && { eligible: false, reason: '资料与本体的关联已撤销' }),
        outcome: item.outcome,
      };
    });
    const eligible = items.filter(item => item.eligible);
    const sourceIds = [...new Set(eligible.map(item => item.sourceId))];
    const materialSelection = eligible.map(({ sourceId, snapshotId, versionToken }) => ({
      sourceId,
      snapshotId,
      versionToken,
    }));
    const materialManifest = eligible.length
      ? await this.store.data.refresh({
          requestId: 'batch-' + id,
          sourceIds,
          records: materialSelection,
          adopt: false,
        })
      : undefined;
    const task = {
      ontologyId,
      sourceIds,
      materialSelection,
      materialManifest,
      taskType: 'extract',
      instruction: '核对本次验收通过的资料变化，保留依据、适用范围和待确认事项。',
    };
    const automaticSync = Boolean(
      automatic && (runType === 'daily' || !runType || guardOversized === true)
    );
    const { batch } = this.transaction(() =>
      this.queueBatch({
        task,
        items,
        mode,
        syncRunId,
        id,
        title,
        deferPendingGaps,
        updateOverview: Boolean(updateOverview),
        triggerType: 'followup',
        automaticSync,
        guardOversized,
        maxAutoBlocks,
        maxAutoImages,
      })
    );
    await this.markTriggered(batch);
    return this.repo.getBatch(id);
  }

  async markTriggered(batch) {
    const task = await this.sources.client.request(handoffPath, {
      syncRunId: batch.syncRunId,
      action: 'mark_triggered',
      batchId: batch.id,
      ontologyId: batch.ontologyId,
      concurrencyMode: batch.concurrencyMode,
    });
    const current = this.repo.getBatch(batch.id);
    this.repo.updateBatch(batch.id, { collectionReady: true });
    if (current.status === 'stopped') await this.syncState(this.repo.getBatch(batch.id));
    else {
      if (!batch.prepRunId) await this.advanceSafely(batch.id);
      queueMicrotask(() => this.agent.pump());
    }
    return task;
  }

  syncState(batch) {
    if (!batch.syncRunId) return Promise.resolve(null);
    if (this.callbacks.has(batch.id)) return this.callbacks.get(batch.id);
    const status = ['completed', 'partial'].includes(batch.status) ? 'completed' : 'stopped';
    const call = this.sources.client
      .request(handoffPath, {
        syncRunId: batch.syncRunId,
        action: 'sync_state',
        batchId: batch.id,
        status,
      })
      .then(task => {
        this.repo.updateBatch(batch.id, { pendingSync: false });
        return task;
      })
      .finally(() => this.callbacks.delete(batch.id));
    this.callbacks.set(batch.id, call);
    return call;
  }

  async controlFollowUp({ syncRunId, action, ontologyId, concurrencyMode: mode, batchId }) {
    return this.lockHandoff(syncRunId, async () => {
      if (['cancel', 'restore'].includes(action))
        return this.sources.client.request(handoffPath, { syncRunId, action });
      const task = await this.collectionTask(syncRunId);
      if (action === 'stop') {
        const id = batchId || task.step2.batchId;
        if (!id || this.repo.getBatch(id).syncRunId !== syncRunId || task.step2.batchId !== id)
          throw new AppError('本体整理批次与当前同步记录不匹配', 409);
        const batch = await this.controlBatch(id, { action: 'stop' });
        return { ...(await this.collectionTask(syncRunId)), batchId: batch.id, batch };
      }
      if (action !== 'launch') throw new AppError('资料同步步骤操作无效');
      if (batchId && task.step2.batchId !== batchId)
        throw new AppError('本体整理批次与当前同步记录不匹配', 409);
      if (task.step2.batchId) {
        const batch = this.repo.getBatch(task.step2.batchId);
        if (
          (ontologyId && ontologyId !== batch.ontologyId) ||
          (mode && mode !== batch.concurrencyMode)
        )
          throw new AppError('当前同步记录已有本体整理批次', 409);
        return { ...task, batchId: batch.id, batch };
      }
      if (
        !task.step1Items?.length ||
        ['queued', 'running', 'waiting', 'interrupted'].includes(task.phase)
      )
        throw new AppError('资料更新结束并有已验收资料后才能发起本体整理', 409);
      const batch = await this.followUp({
        syncRunId,
        ontologyId: ontologyId || task.step2.ontologyId,
        title: task.reason,
        items: task.step1Items,
        concurrencyMode: mode || task.step2.concurrencyMode,
        deferPendingGaps: task.step2.deferPendingGaps,
        updateOverview: Boolean(task.step2.updateOverview),
      });
      return { ...(await this.collectionTask(syncRunId)), batchId: batch.id, batch };
    });
  }

  async consumeCollectionChanges() {
    if (!this.store.data.remote || !this.store.data.state?.manifest) return;
    if (this.agent.adaptive && this.sources?.client?.request) {
      try {
        const recentTasks = await this.sources.client.request(
          '/v1/collection-tasks?' + new URLSearchParams({ offset: 0, limit: 10 })
        );
        const busy = (recentTasks?.items || []).some(task =>
          ['queued', 'running', 'waiting'].includes(task?.phase || task?.step1?.status)
        );
        this.agent.adaptive.setCollectionBusy(busy);
      } catch {}
    }
    for (const batch of this.active().filter(batch => !this.validEpoch(batch)))
      await this.advanceSafely(batch.id);
    for (const batch of this.active().filter(
      batch => batch.syncRunId && batch.collectionReady === false
    ))
      await this.lockHandoff(batch.syncRunId, () =>
        this.markTriggered(this.repo.getBatch(batch.id))
      ).catch(() => {});
    for (const { id } of this.repo.db
      .prepare(
        `
      SELECT id FROM agent_batches WHERE payload->>'$.pendingSync'=1 AND payload->>'$.deletedAt' IS NULL
    `
      )
      .all())
      await this.syncState(this.repo.getBatch(id)).catch(() => {});
    const cursorKey = 'ontology-collection-step1-cursor';
    const pendingKey = 'ontology-collection-step1-pending';
    const pending = JSON.parse(this.repo.metadata(pendingKey) || '{}');
    const through = this.store.data.state.manifest.cursor;
    let cursor = Number(this.repo.metadata(cursorKey) || 0);
    while (cursor < through) {
      const page = await this.store.data.changes(cursor);
      this.transaction(() => {
        for (const event of page.items) {
          if (event.sequence > through) break;
          if (event.kind === 'sync.step1_completed') pending[event.syncRunId] = event;
          cursor = event.sequence;
        }
        this.repo.metadata(pendingKey, JSON.stringify(pending));
        this.repo.metadata(cursorKey, String(cursor));
      });
      if (!page.hasMore || page.nextAfter !== cursor) break;
    }
    for (const event of Object.values(pending)) {
      try {
        await this.lockHandoff(event.syncRunId, async () => {
          const task = await this.collectionTask(event.syncRunId);
          if (task.step2?.enabled && task.step2.status === 'pending') {
            const targetOntologyId = String(
              task.step2.ontologyId ?? event.step2?.ontologyId ?? ''
            ).trim();
            if (!targetOntologyId) throw new AppError('未配置目标本体', 400);
            if (
              !this.store.snapshot.records.some(
                r => r.id === targetOntologyId && r.kind === 'ontology'
              )
            )
              throw new AppError('本体不存在', 404);
            await this.followUp({
              ...event.step2,
              ...task.step2,
              ontologyId: targetOntologyId,
              syncRunId: event.syncRunId,
              title: event.title || task.reason,
              items: task.step1Items || event.items,
              runType: task.runType || event.runType,
              automatic: true,
            });
          }
        });
        delete pending[event.syncRunId];
      } catch (error) {
        const message = String(error?.message || '');
        if (error?.status === 404 && /采集任务不存在|运行记录不存在/.test(message)) {
          delete pending[event.syncRunId];
        } else if (
          [400, 404].includes(error?.status) &&
          /本体不存在|未配置目标本体|批次编号、本体/.test(message)
        ) {
          await this.sources.client
            .request(handoffPath, {
              syncRunId: event.syncRunId,
              action: 'sync_state',
              batchId: 'handoff-rejected-' + event.syncRunId,
              status: 'stopped',
              error: safeTaskText(message).slice(0, 300),
            })
            .catch(() =>
              this.sources.client
                .request(handoffPath, { syncRunId: event.syncRunId, action: 'cancel' })
                .catch(() => {})
            );
          delete pending[event.syncRunId];
        }
        // A connection or configuration failure on one handoff must not delay the others.
      }
      this.repo.metadata(pendingKey, JSON.stringify(pending));
    }
  }

  async collectionCoverage() {
    const result = new Map();
    let offset = 0;
    do {
      const page = await this.sources.client.request(
        '/v1/collection-tasks?' + new URLSearchParams({ offset, limit: 100 })
      );
      for (const task of page.items) {
        if (
          !task.step2?.enabled ||
          !task.step2.ontologyId ||
          ['cancelled', 'stopped'].includes(task.step2.status)
        )
          continue;
        const id = task.step2.ontologyId;
        if (!result.has(id)) result.set(id, { records: new Set(), inFlight: new Set() });
        const coverage = result.get(id);
        for (const item of task.step1Items || [])
          coverage.records.add(item.sourceId + '/' + item.snapshotId);
        if (['queued', 'running', 'waiting'].includes(task.phase))
          for (const item of task.items) coverage.inFlight.add(item.sourceId);
      }
      offset = page.nextOffset;
    } while (offset != null);
    return result;
  }
}
