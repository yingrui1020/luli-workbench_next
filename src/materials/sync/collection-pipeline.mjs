import {
  canReadIssue,
  chatItemDetails,
  lookupChatDiagnostic,
  overlaps,
  scheduleChatRepairs,
} from './chat-diagnostics.mjs';
import { lstatSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { AppError, canonical, sha } from '../../shared/storage-utils.mjs';
import {
  collectionFollowUp,
  newCollectionStep2,
  safeTaskText,
  transitionCollectionStep2,
} from './collection-step2.mjs';
import { projectSnapshot } from '../store/material-read-scope.mjs';
import { nativeEntry } from '../../shared/material-identity.mjs';
import { recordChange } from '../store/catalog-state.mjs';
import { stagedAsset, hashFile, installAsset, releaseAssets } from './collection-assets.mjs';
import { MaterialCatalog, uncoveredRanges } from '../catalog/material-catalog.mjs';
import { chatRevisionHints } from '../catalog/chat-conversation.mjs';
import { chatMessageBlocks } from '../../shared/chat-messages.mjs';
import { MaterialLibrary } from '../store/material-library.mjs';
import { PeopleStore } from '../../people/people-store.mjs';
import { acquisitionFailure, mergeSpans, saveVerifiedMaterial } from './save-verified-material.mjs';
import { verifyReadback } from './readback-verifier.mjs';
import { fullCheckNote } from './check-policy.mjs';
import { checkRange, checkSource, registerCheckFindings } from './full-check.mjs';
import { beijingClock, dailyStrategyNote, dueSlot } from './schedule-policy.mjs';
import { mergeMeetingCapture, planAcquisition, planChatRanges } from './update-planner.mjs';

const now = () => new Date().toISOString();
const keyValid = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(value);
const done = new Set(['saved', 'unchanged', 'checked']);
const inputHash = value => sha(canonical(value));
const activeScheduleTask = new Set(['queued', 'running', 'waiting']);
const runTypes = new Set(['daily', 'manual', 'full_check']);
const taskRow = row => {
  const task = JSON.parse(row.payload);
  return {
    ...task,
    step2: task.step2 || {
      ...newCollectionStep2(task.ontologyFollowUp, task.updatedAt || task.createdAt),
      ...task.ontologyFollowUp,
    },
    runType:
      task.runType ||
      (task.createdBy === 'schedule'
        ? 'daily'
        : task.createdBy === 'full_check'
          ? 'full_check'
          : 'manual'),
  };
};

/** A durable, bounded task protocol shared by replaceable executors. */
export class CollectionPipeline {
  constructor(
    store,
    {
      registry,
      people,
      catalog,
      rosterSheets = () => [],
      sharing = null,
      executors = {},
      checkOnline,
      checkProbe,
      bindingReader,
      automatic = true,
    } = {}
  ) {
    this.store = store;
    this.db = store.db;
    this.registry = registry;
    this.people = people;
    this.catalog =
      catalog ||
      new MaterialCatalog(store, {
        registry,
        people: people || new PeopleStore(store),
        library: new MaterialLibrary(store),
      });
    this.rosterSheets = rosterSheets;
    this.executors = executors;
    this.sharing = sharing;
    this.checkOnline = checkOnline;
    this.checkProbe = checkProbe;
    this.bindingReader = bindingReader;
    this.documentCaptures = new Map();
    this.importVerifications = new Map();
    this.automatic = automatic;
    this.closed = false;
    this.controllers = new Map();
    this.work = new Map();
    this.activeSources = new Map();
    this._taskDigestCache = new Map();
    this._latestIssuesCache = null;
    this.db
      .exec(`CREATE TABLE IF NOT EXISTS scoped_collection_tasks(id TEXT PRIMARY KEY,request_key TEXT NOT NULL UNIQUE,input_hash TEXT NOT NULL,payload TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_scoped_collection_tasks_phase ON scoped_collection_tasks(json_extract(payload,'$.phase'));
      CREATE TABLE IF NOT EXISTS source_import_requests(request_key TEXT PRIMARY KEY,input_hash TEXT NOT NULL,payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS scoped_archive_receipts(task_id TEXT,source_id TEXT,payload TEXT NOT NULL,PRIMARY KEY(task_id,source_id));`);
    this.db
      .exec(`CREATE TABLE IF NOT EXISTS scoped_archive_receipts_v2(task_id TEXT,work_key TEXT,source_id TEXT,payload TEXT NOT NULL,PRIMARY KEY(task_id,work_key));
      CREATE TABLE IF NOT EXISTS collection_schedule_slots(plan_key TEXT,slot INTEGER,task_id TEXT,payload TEXT NOT NULL,PRIMARY KEY(plan_key,slot));`);
    const today = beijingClock(Date.now()).date;
    for (const task of this.tasksByPhase(['running'])) {
      const autoResume =
        task.createdBy === 'chat_rule' ||
        (task.createdBy === 'schedule' && task.scheduledFor?.date === today);
      this.save({
        ...task,
        phase: autoResume ? 'queued' : 'interrupted',
        error: autoResume ? null : '服务重启，已保留结果与原任务；请恢复未完成项',
        items: task.items.map(item =>
          ['running', 'interrupted'].includes(item.state)
            ? { ...item, state: autoResume ? 'queued' : 'interrupted' }
            : item
        ),
      });
    }
    if (automatic) {
      this.timer = setInterval(() => this.tick().catch(() => {}), 3000);
      this.timer.unref();
      queueMicrotask(() => this.tick().catch(() => {}));
    }
  }
  all() {
    return this.db
      .prepare('SELECT payload FROM scoped_collection_tasks ORDER BY rowid DESC')
      .all()
      .map(taskRow);
  }
  tasksByPhase(phases) {
    const placeholders = phases.map(() => '?').join(',');
    return this.db
      .prepare(
        `SELECT payload FROM scoped_collection_tasks WHERE json_extract(payload,'$.phase') IN (${placeholders}) ORDER BY rowid DESC`
      )
      .all(...phases)
      .map(taskRow);
  }
  hasPhase(phase) {
    return !!this.db
      .prepare(
        "SELECT 1 FROM scoped_collection_tasks WHERE json_extract(payload,'$.phase')=? LIMIT 1"
      )
      .get(phase);
  }
  tasksByCheckRun(runId) {
    return this.db
      .prepare(
        "SELECT payload FROM scoped_collection_tasks WHERE json_extract(payload,'$.checkRunId')=? ORDER BY rowid DESC"
      )
      .all(runId)
      .map(taskRow);
  }
  tasksMentioningSource(sourceId) {
    return this.db
      .prepare(
        'SELECT payload FROM scoped_collection_tasks WHERE instr(payload,?)>0 ORDER BY rowid DESC'
      )
      .all(String(sourceId))
      .map(taskRow);
  }
  completedFullChecksPendingRepair() {
    return this.db
      .prepare(
        "SELECT payload FROM scoped_collection_tasks WHERE json_extract(payload,'$.runType')='full_check' AND json_extract(payload,'$.phase')='completed' AND json_extract(payload,'$.autoRepair')=1 AND json_extract(payload,'$.autoRepairStatus') IS NULL ORDER BY rowid DESC"
      )
      .all()
      .map(taskRow);
  }
  get(id) {
    const row = this.db.prepare('SELECT payload FROM scoped_collection_tasks WHERE id=?').get(id);
    if (!row) throw new AppError('采集任务不存在', 404);
    return taskRow(row);
  }
  save(task) {
    task = { ...task, updatedAt: now() };
    this.db
      .prepare('UPDATE scoped_collection_tasks SET payload=? WHERE id=?')
      .run(JSON.stringify(task), task.id);
    this._taskDigestCache.delete(task.id);
    this._latestIssuesCache = null;
    return task;
  }
  diagnostic(code) {
    return lookupChatDiagnostic(this.store, this.registry, code);
  }
  _openPendingBySource(sourceId, openBySource) {
    if (!openBySource.has(sourceId)) {
      openBySource.set(
        sourceId,
        this.store.sync
          .pendingItems(sourceId)
          .filter(
            entry =>
              !entry.detail.messageDiagnosticIds &&
              (!entry.detail.code || canReadIssue(this.registry, entry))
          )
      );
    }
    return openBySource.get(sourceId);
  }
  _remainingForItem(item, taskId, entries) {
    const open = entries.filter(entry => entry.status === 'open');
    const findings = item.findingIds && new Set(item.findingIds);
    const repair = item.repairFindingIds && new Set(item.repairFindingIds);
    const ids = findings || repair;
    return open.filter(entry =>
      ids
        ? ids.has(entry.id)
        : (item.source?.kind ?? item.sourceKind) !== 'chat' ||
          (item.range
            ? overlaps(item.range, entry.detail.range || entry.detail)
            : entry.detectedRunId === taskId)
    );
  }
  _digestTask(task) {
    const items = Array.isArray(task.items) ? task.items : [];
    const seenSources = new Set();
    const targetTitles = [];
    const targetKinds = new Set();
    const latestSourceIssues = new Map();
    const inactivePhase = ['queued', 'running', 'waiting', 'cancelled'].includes(task.phase);
    const itemDigests = items.map(item => {
      const sourceId = item.sourceId;
      const sourceTitle = String(item.source?.title || item.source?.name || '').trim();
      const sourceKind = item.source?.kind || '';
      if (sourceId && !seenSources.has(sourceId)) {
        seenSources.add(sourceId);
        if (sourceTitle && targetTitles.length < 3) targetTitles.push(sourceTitle);
      }
      if (sourceKind) targetKinds.add(sourceKind);
      if (
        !inactivePhase &&
        !item.removedBy &&
        !['queued', 'running', 'waiting', 'cancelled'].includes(item.state)
      ) {
        const issue =
          item.outcome === 'unverifiable' || item.unverifiedSegments
            ? '最近核对未能核实'
            : ['failed', 'partial', 'blocked', 'interrupted'].includes(item.state)
              ? '最近更新异常'
              : null;
        latestSourceIssues.set(sourceId, latestSourceIssues.get(sourceId) || issue);
      }
      const chatPartialMeta =
        sourceKind === 'chat' && item.state === 'partial'
          ? {
              targetMessage: item.targetMessage ? { id: item.targetMessage.id } : null,
              coverage: item.coverage?.warnings ? { warnings: item.coverage.warnings } : null,
              pendingItems: (item.pendingItems || []).map(({ id, detectedRunId }) => ({
                id,
                detectedRunId,
              })),
              readback: item.readback
                ? {
                    status: item.readback.status,
                    issues: (item.readback.issues || []).map(({ diagnostic, reason }) => ({
                      diagnostic,
                      reason,
                    })),
                  }
                : null,
            }
          : null;
      return {
        sourceId,
        sourceKind,
        state: item.state,
        outcome: item.outcome || null,
        unverifiedSegments: !!item.unverifiedSegments,
        automaticallyRepaired: !!item.automaticallyRepaired,
        readbackStatus: item.readback?.status || 'skipped',
        reason: item.reason || null,
        findingIds: item.findingIds || null,
        repairFindingIds: item.repairFindingIds || null,
        range: item.range || null,
        ...(chatPartialMeta ? { chatPartialMeta } : {}),
      };
    });
    const targetCount = seenSources.size;
    const targetSummary =
      targetCount === 0
        ? ''
        : targetTitles.length === 0
          ? `${targetCount} 个来源`
          : targetCount <= 2
            ? targetTitles.join('、')
            : `${targetTitles.slice(0, 2).join('、')} 等 ${targetCount} 项`;
    const {
      items: _omitItems,
      messageDiagnostics: _omitDiag,
      remoteJobs: _omitRemote,
      ...base
    } = task;
    return {
      updatedAt: task.updatedAt || task.createdAt || '',
      base,
      itemDigests,
      targetCount,
      targetTitles,
      targetSummary,
      targetKinds: [...targetKinds],
      step1ItemCount: Array.isArray(task.step1Items) ? task.step1Items.length : null,
      latestSourceIssues,
    };
  }
  _loadDigests() {
    const rows = this.db
      .prepare(
        "SELECT id, json_extract(payload,'$.updatedAt') AS updatedAt, json_extract(payload,'$.createdAt') AS createdAt FROM scoped_collection_tasks ORDER BY rowid DESC"
      )
      .all();
    const activeIds = new Set();
    const digests = [];
    for (const row of rows) {
      activeIds.add(row.id);
      const stamp = row.updatedAt || row.createdAt || '';
      let cached = this._taskDigestCache.get(row.id);
      if (!cached || cached.updatedAt !== stamp) {
        const fullRow = this.db
          .prepare('SELECT payload FROM scoped_collection_tasks WHERE id=?')
          .get(row.id);
        if (!fullRow) continue;
        cached = this._digestTask(taskRow(fullRow));
        this._taskDigestCache.set(row.id, cached);
      }
      digests.push(cached);
    }
    for (const id of this._taskDigestCache.keys()) {
      if (!activeIds.has(id)) this._taskDigestCache.delete(id);
    }
    return digests;
  }
  summaryView(taskOrDigest, openBySource = new Map()) {
    const digest = taskOrDigest?.itemDigests ? taskOrDigest : this._digestTask(taskOrDigest);
    const task = digest.base;
    const bySource = new Map();
    let failedCount = 0;
    let remainingPendingCount = 0;
    let anyAutoRepaired = false;
    let allRepairedOrDone = digest.itemDigests.length > 0;
    let itemAttention = false;
    for (const item of digest.itemDigests) {
      const entries = this._openPendingBySource(item.sourceId, openBySource);
      const remaining = this._remainingForItem(item, task.id, entries);
      let automaticallyRepaired = item.automaticallyRepaired;
      if (item.chatPartialMeta) {
        const chatDetails = chatItemDetails(
          {
            state: item.state,
            range: item.range,
            ...item.chatPartialMeta,
          },
          task,
          entries
        );
        if (chatDetails.automaticallyRepaired) automaticallyRepaired = true;
      }
      remainingPendingCount += remaining.length;
      if (automaticallyRepaired) anyAutoRepaired = true;
      if ((!done.has(item.state) && !automaticallyRepaired) || remaining.length)
        allRepairedOrDone = false;
      if (['failed', 'partial', 'blocked', 'interrupted'].includes(item.state)) failedCount++;
      if (
        item.reason ||
        item.outcome === 'missing_found' ||
        item.outcome === 'unverifiable' ||
        remaining.length
      )
        itemAttention = true;
      const group = bySource.get(item.sourceId) || [];
      group.push({ ...item, automaticallyRepaired, remainingCount: remaining.length });
      bySource.set(item.sourceId, group);
    }
    const summary = {
      sources: bySource.size,
      completed: 0,
      missing: 0,
      unverified: 0,
      attention: 0,
      totalItems: digest.itemDigests.length,
      failedCount,
      remainingPendingCount,
    };
    const issueStates = new Set(['partial', 'failed', 'blocked', 'interrupted']);
    for (const group of bySource.values()) {
      if (group.some(item => item.outcome === 'missing_found')) summary.missing++;
      if (group.some(item => item.outcome === 'unverifiable' || item.unverifiedSegments))
        summary.unverified++;
      if (
        group.some(
          item =>
            !item.automaticallyRepaired &&
            (issueStates.has(item.state) || item.readbackStatus === 'failed')
        )
      )
        summary.attention++;
      if (group.every(item => item.automaticallyRepaired || done.has(item.state)))
        summary.completed++;
    }
    const currentPhase =
      task.phase === 'partial' && anyAutoRepaired && allRepairedOrDone
        ? 'completed'
        : task.currentPhase;
    const effectivePhase = currentPhase || task.phase;
    const hasAttention =
      ['partial', 'failed', 'blocked', 'interrupted'].includes(effectivePhase) || itemAttention;
    const step1Summary =
      task.step1?.summary ||
      (task.runType === 'full_check'
        ? `漏存 ${summary.missing} 个 · 未能核实 ${summary.unverified} 个`
        : `已完成 ${summary.completed} 个 · 异常 ${summary.attention} 个`);
    return {
      ...task,
      ...(currentPhase ? { currentPhase } : {}),
      summary,
      step1: {
        ...(task.step1 || {}),
        status: task.step1?.status || effectivePhase,
        scope: task.step1?.scope || `${summary.sources} 个来源`,
        summary: step1Summary,
      },
      targetCount: digest.targetCount,
      targetTitles: digest.targetTitles,
      targetSummary: digest.targetSummary,
      targetKinds: digest.targetKinds,
      itemCount: digest.itemDigests.length,
      step1ItemCount: digest.step1ItemCount ?? summary.completed,
      hasAttention,
    };
  }
  view(task) {
    const openBySource = new Map();
    const digest = this._digestTask(task);
    const view = {
      ...task,
      items: task.items.map(item => {
        const entries = this._openPendingBySource(item.sourceId, openBySource);
        const remaining = this._remainingForItem(item, task.id, entries);
        return {
          ...item,
          ...(item.source.kind === 'chat' && chatItemDetails(item, task, entries)),
          readback: item.readback || { status: 'skipped', issues: [] },
          remainingPending: remaining,
        };
      }),
    };
    if (
      task.phase === 'partial' &&
      view.items.some(item => item.automaticallyRepaired) &&
      view.items.every(
        item =>
          (done.has(item.state) || item.automaticallyRepaired) && !item.remainingPending.length
      )
    )
      view.currentPhase = 'completed';
    const light = this.summaryView(digest, openBySource);
    view.summary = light.summary;
    view.targetCount = light.targetCount;
    view.targetTitles = light.targetTitles;
    view.targetSummary = light.targetSummary;
    view.targetKinds = light.targetKinds;
    return view;
  }
  detail(id, { runType } = {}) {
    if (runType === 'all') runType = undefined;
    if (runType && !runTypes.has(runType)) throw new AppError('运行类型无效');
    const task = this.get(id);
    if (runType && task.runType !== runType) throw new AppError('指定类型的运行记录不存在', 404);
    return this.view(task);
  }
  latestIssues() {
    const countRow = this.db
      .prepare(
        "SELECT COUNT(*) AS count, MAX(rowid) AS maxRow, MAX(json_extract(payload,'$.updatedAt')) AS maxUpdated FROM scoped_collection_tasks"
      )
      .get();
    const stamp = `${countRow.count}:${countRow.maxRow ?? 0}:${countRow.maxUpdated || ''}`;
    if (this._latestIssuesCache?.stamp === stamp) return this._latestIssuesCache.value;
    const latest = new Map();
    for (const digest of this._loadDigests()) {
      for (const [id, issue] of digest.latestSourceIssues) {
        if (!latest.has(id)) latest.set(id, issue);
      }
    }
    this._latestIssuesCache = { stamp, value: latest };
    return latest;
  }
  list({ offset = 0, limit = 20, runType, attention } = {}) {
    if (runType === 'all') runType = undefined;
    if (runType && !runTypes.has(runType)) throw new AppError('运行类型无效');
    const openBySource = new Map();
    let digests = this._loadDigests().filter(d => !runType || d.base.runType === runType);
    const needsAttention = attention === '1' || attention === true;
    let items;
    if (needsAttention) {
      items = digests.map(d => this.summaryView(d, openBySource)).filter(task => task.hasAttention);
    } else {
      items = digests;
    }
    offset = Math.max(0, Number(offset) || 0);
    limit = Math.min(100, Math.max(1, Number(limit) || 20));
    const page = items.slice(offset, offset + limit);
    return {
      items: needsAttention ? page : page.map(d => this.summaryView(d, openBySource)),
      total: items.length,
      offset,
      nextOffset: offset + limit < items.length ? offset + limit : null,
    };
  }
  create(
    {
      requestId,
      sourceIds,
      reason = '手动获取',
      createdBy = 'manual',
      mode = 'full',
      windows = {},
      ontologyFollowUp,
      step2,
    } = {},
    { slot, asOf = Date.now(), runType = 'manual', updatePlans, repair, followUp, diagnostic } = {}
  ) {
    if (
      !keyValid(requestId) ||
      !Array.isArray(sourceIds) ||
      !sourceIds.length ||
      (!slot && !repair && sourceIds.length > 100) ||
      sourceIds.some(id => typeof id !== 'string')
    )
      throw new AppError('请提供稳定请求标识和 1 至 100 个来源');
    const ids = [...new Set(sourceIds.map(id => this.store.resolveId(id)))].sort();
    if (
      !['full', 'incremental', 'repair'].includes(mode) ||
      !windows ||
      typeof windows !== 'object' ||
      Array.isArray(windows) ||
      Object.keys(windows).some(id => !ids.includes(this.store.resolveId(id)))
    )
      throw new AppError('采集方式或临时窗口无效');
    const requestedFollowUp = collectionFollowUp(ontologyFollowUp, step2);
    const requestHash = inputHash({
      sourceIds: ids,
      reason,
      createdBy,
      ...(mode !== 'full' || Object.keys(windows).length ? { mode, windows } : {}),
      ...(requestedFollowUp && { ontologyFollowUp: requestedFollowUp }),
      ...(repair && {
        checkRunId: repair.checkRunId,
        repairSourceId: repair.sourceId,
        findingIds: repair.findingIds,
      }),
    });
    const prior = this.db
      .prepare('SELECT * FROM scoped_collection_tasks WHERE request_key=?')
      .get(requestId);
    if (prior) {
      if (prior.input_hash !== requestHash)
        throw new AppError('同一请求标识不能用于不同采集范围', 409);
      return taskRow(prior);
    }
    const items = ids.flatMap(sourceId => {
      const source = this.store.getSource(sourceId);
      if (!source) throw new AppError('来源不存在：' + sourceId, 404);
      if (!this.registry.inScope(sourceId))
        throw new AppError('来源不在当前确认范围内，请先通过来源管理确认', 403);
      this.registry.assertCollectable(sourceId);
      const policy = this.registry.effective(sourceId);
      const grant = this.sharing?.managed(sourceId) ? this.sharing.current(sourceId) : null;
      if (this.sharing?.managed(sourceId) && !grant)
        throw new AppError('共享已停止，不再获取新版本', 403);
      if (source.kind === 'chat' && !policy.range?.from)
        throw new AppError('请先设置群聊的采集起始时间');
      const range =
        source.kind === 'chat'
          ? {
              from: new Date(
                grant ? Math.max(Date.parse(policy.range.from), grant.since) : policy.range.from
              ).toISOString(),
              to: new Date(
                Math.min(policy.range.to ? Date.parse(policy.range.to) : asOf, asOf)
              ).toISOString(),
            }
          : null;
      if (range && Date.parse(range.from) >= Date.parse(range.to))
        throw new AppError('群聊采集截止时间须晚于起始时间');
      if (!range && windows[sourceId]) throw new AppError('只有群聊支持临时采集时间窗口');
      const deferred = range
        ? this.store.sync.openItems(sourceId).filter(entry => entry.detail.code)
        : [];
      const waiting = new Set(deferred.map(entry => entry.detail.messageId));
      const targetMessage = diagnostic
        ? {
            id: diagnostic.detail.messageId,
            createdAt: diagnostic.detail.createdAt,
            uncertain: true,
          }
        : null;
      const chatHints = targetMessage
        ? [targetMessage]
        : range && policy.parts.includes('messages')
          ? chatRevisionHints(this.catalog, source, range)
          : [];
      let ranges = [range];
      if (range && mode === 'incremental')
        ranges = planChatRanges(
          range,
          this.store.sync.progress(sourceId),
          this.store.sync.openItems(sourceId),
          asOf,
          policy
        );
      const newRanges = [...ranges];
      if (range && mode === 'incremental' && !windows[sourceId]) {
        // Legacy captures may only have a minute. One repair per affected day keeps
        // the scheduled workload bounded by days, and the job still honors its scope.
        const byDay = new Map();
        for (const hint of chatHints.filter(
          h => !waiting.has(h.id) && (h.uncertain || h.revision == null)
        )) {
          const at = Date.parse(hint.createdAt),
            day = Math.floor((at + 8 * 3600_000) / 86_400_000);
          const span = byDay.get(day) || { from: at, to: at };
          span.from = Math.min(span.from, at);
          span.to = Math.max(
            span.to,
            Math.min(at + 60_000, (day + 1) * 86_400_000 - 8 * 3600_000, Date.parse(range.to))
          );
          byDay.set(day, span);
        }
        // A previous-day review must not absorb the next Beijing day or a new-message window.
        const occupied = newRanges.map(span => ({
          ...span,
          complete: true,
          at: new Date(asOf).toISOString(),
        }));
        for (const { from, to } of byDay.values())
          ranges.push(
            ...uncoveredRanges(
              { from: new Date(from).toISOString(), to: new Date(to).toISOString() },
              occupied,
              asOf
            )
          );
        ranges.sort((a, b) => Date.parse(a.from) - Date.parse(b.from));
      }
      if (windows[sourceId]) {
        if (!Array.isArray(windows[sourceId]) || !windows[sourceId].length)
          throw new AppError('临时窗口格式无效');
        ranges = windows[sourceId]
          .map(window => {
            if (
              !window ||
              !Number.isFinite(Date.parse(window.from)) ||
              !Number.isFinite(Date.parse(window.to)) ||
              Date.parse(window.from) < Date.parse(range.from) ||
              Date.parse(window.to) > Date.parse(range.to) ||
              Date.parse(window.from) >= Date.parse(window.to)
            )
              throw new AppError('临时窗口不能扩大来源已经确认的时间范围');
            return {
              from: new Date(window.from).toISOString(),
              to: new Date(window.to).toISOString(),
            };
          })
          .sort((a, b) => Date.parse(a.from) - Date.parse(b.from));
      }
      const inputSource = structuredClone(source),
        sheets = this.rosterSheets(sourceId);
      if (sheets.length) inputSource.rosterSheets = sheets;
      const base = {
        sourceId,
        mode,
        source: inputSource,
        originalMaterialId: this.store.materialId(sourceId),
        entryStateVersion: this.store.entryState(sourceId).version,
        policy: structuredClone(repair ? { ...policy, executor: 'local' } : policy),
        ...(repair && { configuredExecutor: policy.executor }),
        updatePlan: updatePlans?.get(sourceId) || this.registry.effectiveSchedule(sourceId),
        ...(windows[sourceId] && { explicitWindow: true }),
        attempts: 0,
        error: null,
      };
      if (!ranges.length && deferred.length && !windows[sourceId]) {
        const reason = '没有新消息，已跳过的消息按异常码单独补核';
        return [
          {
            ...base,
            itemId: 'covered-' + sha(sourceId).slice(0, 24),
            range: null,
            state: 'unchanged',
            snapshotId: source.snapshotId,
            scopeAlreadyCovered: true,
            unchangedReason: reason,
            readback: { status: 'skipped', issues: [], reason },
          },
        ];
      }
      if (!ranges.length) {
        const readback =
          source.snapshotId &&
          verifyReadback(this.store, this.catalog, {
            id: sourceId,
            snapshotId: source.snapshotId,
            kind: 'chat',
            range,
            policy,
            existingCoverage: true,
            window: { complete: true },
          });
        const pendingItems = this.store.sync.openItems(sourceId);
        if (readback?.status !== 'passed') ranges = [range];
        else
          return [
            {
              ...base,
              itemId: 'covered-' + sha(sourceId).slice(0, 24),
              range: null,
              state: 'unchanged',
              snapshotId: source.snapshotId,
              scopeAlreadyCovered: true,
              readback,
              pendingItems,
              pendingCount: pendingItems.length,
            },
          ];
      }
      const candidates =
        repair?.entries.get(sourceId) ||
        (source.kind === 'chat' ? this.store.sync.openItems(sourceId) : []);
      return ranges.map(range => {
        const pending = candidates.filter(({ detail }) => {
          const span = detail.range || detail;
          return (
            !range ||
            (Date.parse(span.from) >= Date.parse(range.from) &&
              Date.parse(span.to) <= Date.parse(range.to))
          );
        });
        const knownMessages = range
          ? chatHints.filter(
              hint =>
                Date.parse(hint.createdAt) >= Date.parse(range.from) &&
                Date.parse(hint.createdAt) < Date.parse(range.to)
            )
          : [];
        const repairThreadIds = [
          ...new Set(
            pending
              .flatMap(({ detail }) => [
                detail.threadId,
                ...(detail.expectedMessages || []).map(row => row.threadId),
              ])
              .filter(id => /^om[t]?_[a-zA-Z0-9_-]+$/.test(id || ''))
          ),
        ].sort();
        return {
          ...base,
          itemId: 'work-' + sha(canonical([sourceId, range])).slice(0, 32),
          range,
          state: 'queued',
          snapshotId: null,
          ...(repairThreadIds.length && { repairThreadIds }),
          ...(knownMessages.length && { knownMessages }),
          ...(range && {
            rangePurpose: targetMessage
              ? 'message_repair'
              : mode === 'incremental' && !windows[sourceId]
                ? newRanges.some(span => overlaps(span, range))
                  ? 'new'
                  : 'history'
                : 'selected',
          }),
          ...(targetMessage && { targetMessage, repairFindingIds: [diagnostic.id] }),
          ...(repair && {
            repairParts: repair.parts.get(sourceId),
            repairFindingIds: pending.map(entry => entry.id),
          }),
        };
      });
    });
    if (!slot && !repair && items.length > 200) throw new AppError('缺失窗口较多，请分批补取');
    const counts = Object.fromEntries(
      ['document', 'chat', 'meeting', 'manual'].map(kind => [
        kind,
        ids.filter(id => this.store.getSource(id).kind === kind).length,
      ])
    );
    const task = {
      id: 'collect-' + randomUUID(),
      requestId,
      reason: String(reason).slice(0, 300),
      createdBy,
      runType,
      strategyNote: diagnostic
        ? '按异常码补核原先跳过的一条消息，保存后打开核对。'
        : repair
          ? '使用本机飞书身份补齐本次检查发现的在线漏存，包含仅手动来源。沿用来源采集范围，保存后打开验收。'
          : slot
            ? dailyStrategyNote(slot)
            : runType === 'manual'
              ? '按选中来源及其生效采集策略更新'
              : '',
      ...(slot && { scheduledFor: { date: slot.date, time: slot.time, catchUp: slot.catchUp } }),
      ...(repair && { checkRunId: repair.checkRunId }),
      ...(repair?.sourceId !== undefined && repair && { repairSourceId: repair.sourceId }),
      mode,
      step2: newCollectionStep2(requestedFollowUp ?? followUp),
      phase: items.every(item => done.has(item.state)) ? 'completed' : 'queued',
      items,
      counts,
      createdAt: now(),
      updatedAt: now(),
      error: null,
    };
    return this.enqueue(task, requestHash, slot);
  }
  enqueue(task, requestHash, slot) {
    if (task.phase === 'completed') {
      task.step1CompletedAt = task.completedAt || now();
      task.step1Items = [];
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare('INSERT INTO scoped_collection_tasks VALUES(?,?,?,?)')
        .run(task.id, task.requestId, requestHash, JSON.stringify(task));
      recordChange(this.db, 'collection.created', task.id, { counts: task.counts });
      if (slot)
        this.db
          .prepare('INSERT INTO collection_schedule_slots VALUES(?,?,?,?)')
          .run(slot.key, slot.slot, task.id, JSON.stringify(task.scheduledFor));
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    if (this.automatic) queueMicrotask(() => this.tick().catch(() => {}));
    return task;
  }
  update({ requestId, id, sourceIds, reason, ontologyFollowUp, step2 } = {}) {
    if (id !== undefined && sourceIds !== undefined) throw new AppError('请指定单条来源或来源清单');
    return this.create({
      requestId,
      sourceIds: id === undefined ? sourceIds : [id],
      reason,
      mode: 'incremental',
      ontologyFollowUp,
      step2,
    });
  }
  fullCheck(
    { requestId, autoRepair = true, settingsVersion, ontologyFollowUp, step2 } = {},
    { asOf = Date.now() } = {}
  ) {
    if (!keyValid(requestId) || typeof autoRepair !== 'boolean')
      throw new AppError('请提供稳定请求标识，自动补齐请选择开启或关闭');
    const requestedFollowUp = collectionFollowUp(ontologyFollowUp, step2);
    const requestHash = inputHash({
      runType: 'full_check',
      autoRepair,
      settingsVersion,
      ...(requestedFollowUp && { ontologyFollowUp: requestedFollowUp }),
    });
    const prior = this.db
      .prepare('SELECT * FROM scoped_collection_tasks WHERE request_key=?')
      .get(requestId);
    if (prior) {
      if (prior.input_hash !== requestHash)
        throw new AppError('同一请求标识不能用于不同检查设置', 409);
      return this.view(taskRow(prior));
    }
    const settings = this.registry.syncSettings();
    if (settingsVersion !== undefined && settingsVersion !== settings.version)
      throw new AppError('核对策略已变化，请重新打开全量检查确认', 409);
    const { checkStrategy } = settings;
    const counts = { document: 0, chat: 0, meeting: 0, manual: 0 };
    const items = this.store.sources().map(source => {
      const kind = source.kind || 'document';
      const policy = this.registry.effective(source.id);
      counts[kind]++;
      return {
        sourceId: source.id,
        source,
        policy,
        inScope:
          this.registry.inScope(source.id) &&
          this.store.entryState(source.id).enabled &&
          nativeEntry(source)?.scope.kind !== 'unresolved',
        range: kind === 'chat' ? checkRange(policy, asOf) : null,
        state: 'queued',
        attempts: 0,
        error: null,
      };
    });
    const task = this.enqueue(
      {
        id: 'collect-' + randomUUID(),
        requestId,
        runType: 'full_check',
        createdBy: 'full_check',
        reason: '全量检查',
        checkStrategy,
        autoRepair,
        step2: newCollectionStep2(requestedFollowUp),
        strategyNote: fullCheckNote(checkStrategy, autoRepair),
        phase: items.length ? 'queued' : 'completed',
        items,
        counts,
        createdAt: now(),
        updatedAt: now(),
        error: null,
        ...(!items.length && {
          completedAt: now(),
          autoRepairStatus: autoRepair ? 'no_pending' : 'disabled',
        }),
      },
      requestHash
    );
    return this.view(task);
  }
  repairCheck(
    { runId, requestId, sourceId, ontologyFollowUp, step2 } = {},
    { automatic = false } = {}
  ) {
    if (requestId !== undefined && !keyValid(requestId)) throw new AppError('补齐请求标识无效');
    const requestedFollowUp = collectionFollowUp(ontologyFollowUp, step2);
    const check = this.get(runId);
    if (check.runType !== 'full_check') throw new AppError('请选择一条全量检查记录');
    if (check.phase !== 'completed') throw new AppError('全量检查完成后才能补齐', 409);
    const selected =
      sourceId === undefined ? check.items : check.items.filter(item => item.sourceId === sourceId);
    if (!selected.length && sourceId !== undefined) throw new AppError('该来源不属于本次检查');
    const linked = this.tasksByCheckRun(runId);
    const key = requestId || (automatic ? 'auto-repair-' + runId : 'repair-' + randomUUID());
    const prior = this.db
      .prepare('SELECT payload FROM scoped_collection_tasks WHERE request_key=?')
      .get(key);
    const existing = prior && taskRow(prior);
    if (existing && (existing.checkRunId !== runId || existing.repairSourceId !== sourceId))
      throw new AppError('同一补齐请求标识不能用于不同检查记录', 409);
    if (existing && automatic) return { status: 'queued', task: this.view(existing) };
    const entries = new Map(),
      parts = new Map(),
      windows = {};
    const blockedSources = [];
    for (const item of selected) {
      if (item.outcome !== 'missing_found' || item.source.kind === 'manual') continue;
      const source = this.store.getSource(item.sourceId);
      if (!source || source.identity !== item.source.identity) continue;
      const ids = new Set(item.findingIds);
      const pending = this.store.sync.openItems(source.id).filter(entry => ids.has(entry.id));
      if (!pending.length) continue;
      const policy = this.registry.effective(source.id);
      const range = source.kind === 'chat' ? checkRange(policy, Date.now()) : null;
      const permitted =
        this.registry.inScope(source.id) &&
        this.store.entryState(source.id).enabled &&
        nativeEntry(source)?.scope.kind !== 'unresolved' &&
        this.executors.local &&
        policy.executor !== 'manual';
      const eligible = permitted
        ? pending.filter(({ detail }) =>
            source.kind === 'chat'
              ? range &&
                Date.parse(detail.from) >= Date.parse(range.from) &&
                Date.parse(detail.to) <= Date.parse(range.to) &&
                (detail.part === 'messages' || policy.parts.includes('attachments'))
              : detail.part === 'body' || policy.parts.includes(detail.part)
          )
        : [];
      if (eligible.length !== pending.length) blockedSources.push(source.id);
      if (!eligible.length) continue;
      if (range) windows[source.id] = mergeSpans(eligible.map(entry => entry.detail));
      if (source.kind === 'meeting') {
        const repairParts = (item.repairParts || []).filter(part => policy.parts.includes(part));
        if (!repairParts.length) continue;
        parts.set(source.id, repairParts);
      }
      entries.set(source.id, eligible);
    }
    if (!entries.size)
      return { status: blockedSources.length ? 'blocked' : 'no_pending', blockedSources };
    const active = linked.find(
      task =>
        ['queued', 'running', 'waiting'].includes(task.phase) &&
        [...entries.keys()].every(id => task.items.some(item => item.sourceId === id))
    );
    if (active) return { status: 'queued', task: this.view(active), blockedSources };
    if (existing) return { status: 'existing', task: this.view(existing), blockedSources };
    const task = this.create(
      {
        requestId: key,
        sourceIds: [...entries.keys()],
        windows,
        mode: 'incremental',
        reason: '补齐本次全量检查漏存',
        ontologyFollowUp: requestedFollowUp,
      },
      {
        followUp: automatic ? check.step2 : undefined,
        repair: {
          checkRunId: runId,
          sourceId,
          entries,
          parts,
          findingIds: [...entries.values()].flatMap(rows => rows.map(row => row.id)).sort(),
        },
      }
    );
    return { status: 'queued', task: this.view(task), blockedSources };
  }
  finishAutoRepair(task) {
    if (!task.autoRepair || task.autoRepairStatus || task.phase !== 'completed') return task;
    try {
      const result = this.repairCheck({ runId: task.id }, { automatic: true });
      return this.save({
        ...task,
        autoRepairStatus: result.status,
        ...(result.task && { autoRepairRunId: result.task.id }),
        ...(result.blockedSources?.length && { autoRepairBlockedSources: result.blockedSources }),
      });
    } catch (error) {
      return this.save({
        ...task,
        autoRepairStatus: 'failed',
        autoRepairError: safeTaskText(error.message).slice(0, 400),
      });
    }
  }
  async confirmImport(input, verify) {
    const { requestId, items } = input || {};
    if (!keyValid(requestId) || !Array.isArray(items) || !items.length || items.length > 100)
      throw new AppError('请提供稳定请求标识和 1 至 100 个来源');
    const hash = inputHash(items);
    const prior = this.db
      .prepare('SELECT input_hash,payload FROM source_import_requests WHERE request_key=?')
      .get(requestId);
    if (prior) {
      if (prior.input_hash !== hash) throw new AppError('同一请求标识不能用于不同导入内容', 409);
      if (JSON.parse(prior.payload).phase === 'registered') return this.importBatch(input);
    }
    const inProgress = this.importVerifications.get(requestId);
    if (inProgress) {
      if (inProgress.hash !== hash) throw new AppError('同一请求标识不能用于不同导入内容', 409);
      return inProgress.result;
    }
    const result = Promise.resolve()
      .then(() => verify(items))
      .then(observations => this.importBatch(input, observations))
      .finally(() => this.importVerifications.delete(requestId));
    this.importVerifications.set(requestId, { hash, result });
    return result;
  }
  importBatch({ requestId, items } = {}, observations = new Map()) {
    if (!keyValid(requestId)) throw new AppError('请提供稳定的导入请求标识');
    if (!Array.isArray(items) || !items.length || items.length > 100)
      throw new AppError('一次请导入 1 至 100 条来源');
    const hash = inputHash(items),
      previous = this.db
        .prepare('SELECT * FROM source_import_requests WHERE request_key=?')
        .get(requestId);
    if (previous) {
      if (previous.input_hash !== hash) throw new AppError('同一请求标识不能用于不同导入内容', 409);
      const value = JSON.parse(previous.payload);
      if (value.phase === 'registered')
        return { ...value, task: value.taskId ? this.get(value.taskId) : null };
    }
    const preview = this.registry.preview(items),
      errors = preview.filter(row => row.error);
    if (errors.length)
      throw new AppError(
        '部分来源无法识别：' + errors.map(row => `${row.index + 1} ${row.error}`).join('；')
      );
    // Validate every source before the first registration. A retry resumes the same request.
    for (const [index, row] of preview.entries()) {
      const expected = items[index]?.previewIdentity;
      if (expected !== undefined) {
        const fresh = observations.get(row.identity);
        if (
          !fresh ||
          !expected ||
          expected.status !== (fresh.status || 'pending') ||
          expected.materialId !== (fresh.materialId || null)
        )
          throw new AppError('原入口的指向、范围或读取资格已在预览后变化，请重新预览再确认', 409);
      }
      if (!['current', 'reference', 'pending'].includes(row.role))
        throw new AppError('资料范围标记无效');
      const policy = row.policy;
      if (row.kind === 'chat' && !policy.range?.from)
        throw new AppError('请先设置群聊的采集起始时间');
    }
    if (!previous)
      this.db
        .prepare('INSERT INTO source_import_requests VALUES(?,?,?)')
        .run(requestId, hash, JSON.stringify({ requestId, phase: 'registering', taskId: null }));
    const sourceIds = [],
      results = [];
    for (const [index, item] of items.entries()) {
      const candidate = observations.get(preview[index].identity);
      const result = this.registry.register(typeof item === 'string' ? { url: item } : item, {
        observation: candidate?.observation,
      });
      sourceIds.push(result.source.id);
      results.push({
        id: result.source.id,
        created: result.created,
        ...(candidate?.reason === '范围待核实' ||
        nativeEntry(result.source)?.scope.kind === 'unresolved'
          ? { pendingScope: true }
          : {}),
        ...(!this.store.entryState(result.source.id).enabled && { paused: true }),
      });
    }
    const eligible = [
      ...new Set(results.filter(row => !row.pendingScope && !row.paused).map(row => row.id)),
    ];
    const task = eligible.length
      ? this.create({
          requestId: 'import-' + sha(requestId).slice(0, 48),
          sourceIds: eligible,
          reason: '批量导入后首次获取',
          createdBy: 'import',
        })
      : null;
    const result = {
      requestId,
      phase: 'registered',
      sourceIds: [...new Set(sourceIds)],
      results,
      taskId: task?.id || null,
    };
    this.db
      .prepare('UPDATE source_import_requests SET payload=? WHERE request_key=?')
      .run(JSON.stringify(result), requestId);
    return { ...result, task };
  }
  acquireActiveSource(sourceId) {
    let release;
    const promise = new Promise(resolve => {
      release = resolve;
    });
    this.activeSources.set(sourceId, promise);
    return () => {
      if (this.activeSources.get(sourceId) === promise) this.activeSources.delete(sourceId);
      release();
      if (this.automatic && !this.closed) queueMicrotask(() => this.tick().catch(() => {}));
    };
  }
  async tick() {
    if (this.closed) return;
    for (const task of this.completedFullChecksPendingRepair()) this.finishAutoRepair(task);
    if (this.automatic) {
      if (!this.nextDiagnosticCheck || Date.now() >= this.nextDiagnosticCheck) {
        this.nextDiagnosticCheck = Date.now() + 60_000;
        scheduleChatRepairs(this);
      }
      this.schedule();
    }
    const occupied = new Set(this.activeSources.keys());
    for (const work of this.work.values()) {
      if (work.pendingFirstSourceId) occupied.add(work.pendingFirstSourceId);
    }
    for (const task of this.tasksByPhase(['queued'])
      .reverse()
      .sort((a, b) => Number(a.runType === 'daily') - Number(b.runType === 'daily'))) {
      const backgroundRunning = [...this.work.values()].filter(w => w.runType !== 'manual').length;
      const manualFastLane =
        task.runType === 'manual' && this.work.size < 3 && backgroundRunning >= 2;
      if (this.work.size >= 2 && !manualFastLane) continue;
      const runnable = task.items.filter(item => !item.removedBy && !done.has(item.state));
      if (!runnable.length) continue;
      const firstSourceId = runnable[0].sourceId;
      if (occupied.has(firstSourceId)) continue;
      const entry = {
        promise: null,
        runType: task.runType,
        pendingFirstSourceId: firstSourceId,
      };
      this.work.set(task.id, entry);
      occupied.add(firstSourceId);
      entry.promise = this.execute(task.id).finally(() => {
        this.work.delete(task.id);
        if (this.automatic && !this.closed) queueMicrotask(() => this.tick().catch(() => {}));
      });
    }
    if (!this.work.size) return;
    await Promise.all([...this.work.values()].map(work => work.promise));
    if (!this.closed && this.hasPhase('queued')) return this.tick();
  }
  schedule(asOf = Date.now()) {
    const local = beijingClock(asOf);
    const settings = this.registry.syncSettings();
    const occupied = new Set(
      this.tasksByPhase([...activeScheduleTask]).flatMap(task =>
        task.items
          .filter(item => !item.removedBy && !done.has(item.state))
          .map(item => item.sourceId)
      )
    );
    const hasSlot = this.db.prepare(
      'SELECT 1 FROM collection_schedule_slots WHERE plan_key=? AND slot=?'
    );
    const groups = new Map();
    for (const source of this.store.sources()) {
      if (
        !['document', 'chat', 'meeting'].includes(source.kind) ||
        occupied.has(source.id) ||
        !this.store.entryState(source.id).enabled ||
        nativeEntry(source)?.scope.kind === 'unresolved' ||
        !this.registry.inScope(source.id)
      )
        continue;
      const plan = this.registry.effectiveSchedule(source.id, settings);
      const slot = dueSlot(plan, asOf, local);
      if (!slot || hasSlot.get(slot.key, slot.slot)) continue;
      const policy = this.registry.effective(source.id);
      if (
        (this.sharing?.managed(source.id)
          ? !this.sharing.current(source.id)
          : policy.executor === 'manual') ||
        (source.kind === 'chat' &&
          (!policy.range?.from ||
            Date.parse(policy.range.from) >=
              Math.min(asOf, policy.range.to ? Date.parse(policy.range.to) : asOf)))
      )
        continue;
      if (slot.intervalMinutes) {
        const setting = this.registry.settings(source.id);
        const oldKey = sha(canonical([source.id, policy, setting.version]));
        if (hasSlot.get(oldKey, slot.slot)) continue;
      }
      if (!groups.has(slot.key)) groups.set(slot.key, { slot, updatePlans: new Map() });
      groups.get(slot.key).updatePlans.set(source.id, plan);
    }
    return [...groups.values()]
      .sort((a, b) => a.slot.time.localeCompare(b.slot.time))
      .map(({ slot, updatePlans }) =>
        this.create(
          {
            requestId: 'schedule-' + inputHash([slot.key, slot.slot]).slice(0, 64),
            sourceIds: [...updatePlans.keys()],
            mode: 'incremental',
            createdBy: 'schedule',
            reason: '日常更新',
          },
          { slot, asOf, runType: 'daily', updatePlans, followUp: settings.ontologyFollowUp }
        )
      );
  }
  async execute(id) {
    let task = this.get(id);
    if (task.phase !== 'queued') return task;
    task = this.save({ ...task, phase: 'running', startedAt: now() });
    const controller = new AbortController();
    this.controllers.set(id, controller);
    try {
      for (let index = 0; index < task.items.length; index++) {
        task = this.get(id);
        const item = task.items[index];
        if (done.has(item.state) || !['queued', 'running'].includes(item.state)) continue;
        if (this.closed || controller.signal.aborted) {
          task.items = task.items.map(row =>
            done.has(row.state) ? row : { ...row, state: this.closed ? 'interrupted' : 'cancelled' }
          );
          break;
        }
        const workEntry = this.work.get(id);
        if (workEntry) workEntry.pendingFirstSourceId = null;
        while (
          this.activeSources.has(item.sourceId) &&
          !this.closed &&
          !controller.signal.aborted
        ) {
          await this.activeSources.get(item.sourceId);
        }
        if (this.closed || controller.signal.aborted) {
          task = this.get(id);
          task.items = task.items.map(row =>
            done.has(row.state) ? row : { ...row, state: this.closed ? 'interrupted' : 'cancelled' }
          );
          break;
        }
        const releaseSource = this.acquireActiveSource(item.sourceId);
        try {
          task = this.get(id);
          const currentItem = task.items[index];
          if (done.has(currentItem.state) || !['queued', 'running'].includes(currentItem.state))
            continue;
          task.items[index] = {
            ...currentItem,
            state: 'running',
            attempts: currentItem.attempts + 1,
            error: null,
          };
          this.save(task);
          try {
            if (task.runType === 'full_check') {
              await this.compareItem(task, currentItem, index, controller.signal);
              continue;
            }
            const receipt = currentItem.itemId
              ? this.db
                  .prepare(
                    'SELECT payload FROM scoped_archive_receipts_v2 WHERE task_id=? AND work_key=?'
                  )
                  .get(id, currentItem.itemId)
              : this.db
                  .prepare(
                    'SELECT payload FROM scoped_archive_receipts WHERE task_id=? AND source_id=?'
                  )
                  .get(id, currentItem.sourceId);
            let saved = receipt ? JSON.parse(receipt.payload) : null;
            if (!saved || !done.has(saved.state))
              saved = await this.collectItem(task, currentItem, index, controller.signal);
            task = this.get(id);
            task.items[index] = {
              ...task.items[index],
              ...saved,
              error: saved.error || null,
              completedAt: now(),
            };
            this.save(task);
          } catch (error) {
            task = this.get(id);
            if (task.items[index].removedBy) continue;
            const failure = safeTaskText(error.message).slice(0, 1000);
            const canSplitChatTimeout =
              !this.closed &&
              !controller.signal.aborted &&
              currentItem.source.kind === 'chat' &&
              currentItem.range &&
              !currentItem.targetMessage &&
              (currentItem.splitDepth || 0) < 2 &&
              /timed out|超时/i.test(failure) &&
              Date.parse(currentItem.range.to) - Date.parse(currentItem.range.from) > 2 * 3600_000;
            if (canSplitChatTimeout) {
              const startMs = Date.parse(currentItem.range.from),
                endMs = Date.parse(currentItem.range.to),
                mid = new Date(Math.floor((startMs + endMs) / 2)).toISOString();
              const depth = (currentItem.splitDepth || 0) + 1;
              const halves = [
                { from: currentItem.range.from, to: mid },
                { from: mid, to: currentItem.range.to },
              ].map(range => ({
                ...currentItem,
                itemId: 'work-' + sha(canonical([currentItem.sourceId, range])).slice(0, 32),
                range,
                state: 'queued',
                attempts: 0,
                error: null,
                snapshotId: null,
                splitDepth: depth,
                knownMessages: (currentItem.knownMessages || []).filter(
                  hint =>
                    Date.parse(hint.createdAt) >= Date.parse(range.from) &&
                    Date.parse(hint.createdAt) < Date.parse(range.to)
                ),
              }));
              task.items.splice(index, 1, ...halves);
              this.save(task);
              index--;
              continue;
            }
            if (currentItem.targetMessage && !this.closed && !controller.signal.aborted)
              for (const entryId of currentItem.repairFindingIds || [])
                this.store.sync.recordFailure(entryId, failure);
            const pendingItems =
              !currentItem.targetMessage &&
              task.runType !== 'full_check' &&
              !this.closed &&
              !controller.signal.aborted
                ? acquisitionFailure(this.store, currentItem.source, {
                    taskId: id,
                    range: currentItem.range,
                    error: failure,
                  })
                : this.store.sync.openItems(currentItem.sourceId);
            task.items[index] = {
              ...task.items[index],
              state: this.closed
                ? 'interrupted'
                : controller.signal.aborted
                  ? 'cancelled'
                  : error.status === 409
                    ? 'blocked'
                    : 'failed',
              error: failure,
              readback: { status: 'skipped', issues: [], reason: failure },
              pendingItems,
              pendingCount: pendingItems.length,
            };
            this.save(task);
          }
        } finally {
          releaseSource();
        }
      }
      task = this.get(id);
      const states = task.items.map(item => item.state),
        success = states.filter(state => done.has(state)).length;
      task.phase = task.items.every(i => i.removedBy)
        ? 'cancelled'
        : this.closed
          ? 'interrupted'
          : controller.signal.aborted
            ? 'cancelled'
            : states.every(state => done.has(state))
              ? 'completed'
              : states.some(state => state === 'partial') || success
                ? 'partial'
                : states.includes('blocked')
                  ? 'blocked'
                  : 'failed';
      task.completedAt = now();
      task = this.completeStep1({
        ...task,
        ...(task.runType === 'full_check' && !task.autoRepair && { autoRepairStatus: 'disabled' }),
      });
      return task.runType === 'full_check' ? this.finishAutoRepair(task) : task;
    } finally {
      this.controllers.delete(id);
    }
  }
  completeStep1(task) {
    if (task.phase === 'interrupted') return this.save(task);
    const items = new Map();
    for (const item of task.items) {
      const readableEmbedded = item.readableBodyReady === true && item.embeddedOnlyGaps === true;
      if (
        item.removedBy ||
        !item.snapshotId ||
        (!readableEmbedded && item.readback?.status !== 'passed') ||
        (!readableEmbedded && item.state !== 'saved' && !item.repairedPending)
      )
        continue;
      const { sourceId, snapshotId } = item;
      const key = `${sourceId}:${snapshotId}`;
      if (items.has(key)) continue;
      const meta = this.catalog.materialMetadata(sourceId, snapshotId);
      if (
        item.source.kind === 'chat' &&
        Number(meta.blockCount || 0) === 0 &&
        !item.repairedPending
      )
        continue;
      const nonBlockingPending =
        readableEmbedded ||
        (item.source.kind === 'chat' &&
          item.rangePurpose === 'new' &&
          item.readback?.status === 'passed');
      items.set(key, {
        sourceId,
        snapshotId,
        kind: item.source.kind,
        title: item.savedTitle || item.source.title,
        ...meta,
        ...(nonBlockingPending && { pendingCount: 0, embeddedOnlyGaps: readableEmbedded }),
        ...(item.zeroContentChange && { zeroContentChange: true }),
        ...(item.rangePurpose && { rangePurpose: item.rangePurpose }),
        outcome: item.repairedPending ? 'repaired' : 'saved',
      });
    }
    const step1Items = [...items.values()];
    const { step2 } = task;
    this.db.exec('SAVEPOINT collection_step1');
    try {
      const step1EventSequence =
        task.step1EventSequence ||
        (step2.enabled && step2.status === 'pending' && step1Items.length
          ? recordChange(this.db, 'sync.step1_completed', task.id, {
              syncRunId: task.id,
              runKind: task.checkRunId ? 'full_check' : task.runType,
              title: task.reason,
              step2,
              items: step1Items,
            })
          : null);
      const result = this.save({
        ...task,
        step1CompletedAt: task.completedAt,
        step1Items,
        ...(step1EventSequence && { step1EventSequence }),
      });
      this.db.exec('RELEASE collection_step1');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK TO collection_step1; RELEASE collection_step1');
      throw error;
    }
  }
  async verifyEntry(item, signal) {
    const current = this.registry.assertCollectable(item.sourceId);
    if (
      current.identity !== item.source.identity ||
      (item.entryStateVersion != null &&
        item.entryStateVersion !== this.store.entryState(current.id).version)
    )
      throw new AppError('原任务对应的入口或授权已变更，需重新采集', 409);
    const shared = this.sharing?.managed(item.sourceId);
    if (shared && !this.sharing.current(item.sourceId)) throw new AppError('共享已停止', 403);
    if (current.kind !== 'document' || !nativeEntry(current)) return null;
    if (!shared && !this.bindingReader) {
      if (this.store.materialBinding(current.id))
        throw new AppError('缺少该原入口独立的飞书访问核验，未归档', 403);
      return null;
    }
    const observation = shared
      ? await this.sharing.verify(current, signal)
      : await this.bindingReader(current, { signal, includeRevision: true });
    const result = this.store.recordMaterialIdentity(current.id, observation);
    if (
      item.originalMaterialId &&
      item.originalMaterialId !== current.id &&
      item.originalMaterialId !== result.materialId
    )
      throw new AppError('原任务的资料指向已变化', 409);
    this.registry.assertCollectable(current.id);
    return { ...result, observation };
  }
  async compareItem(task, item, index, signal) {
    if (this.sharing?.managed(item.sourceId)) throw new AppError('请通过共享账号更新核对', 409);
    await this.verifyEntry(item, signal);
    const { findings, ...result } = await checkSource({
      store: this.store,
      catalog: this.catalog,
      registry: this.registry,
      item,
      strategy: task.checkStrategy,
      probe: this.checkProbe,
      signal,
    });
    signal.throwIfAborted();
    const current = this.get(task.id);
    if (current.items[index].removedBy) return;
    this.db.exec('SAVEPOINT full_check_item');
    try {
      const findingIds = registerCheckFindings(this.store, item.sourceId, task.id, findings);
      current.items[index] = {
        ...current.items[index],
        ...result,
        findingIds,
        state: 'checked',
        completedAt: now(),
      };
      this.save(current);
      this.db.exec('RELEASE full_check_item');
    } catch (error) {
      this.db.exec('ROLLBACK TO full_check_item; RELEASE full_check_item');
      throw error;
    }
  }
  async collectItem(task, item, index, signal) {
    const id = task.id;
    const verified = await this.verifyEntry(item, signal);
    const initial = this.store.getSource(item.sourceId);
    if (item.repairFindingIds?.length && initial) {
      const pendingItems = this.store.sync.openItems(item.sourceId);
      if (!pendingItems.some(entry => item.repairFindingIds.includes(entry.id))) {
        const reason = '本次待补项已由其他更新完成';
        return {
          state: 'unchanged',
          snapshotId: initial.snapshotId,
          readback: { status: 'skipped', issues: [], reason },
          pendingItems,
          pendingCount: pendingItems.length,
          unchangedReason: reason,
        };
      }
    }
    const shared = this.sharing?.managed(item.sourceId);
    const update = task.mode === 'incremental' && !item.captureId;
    let plan = {};
    if (update)
      plan = await planAcquisition({
        store: this.store,
        catalog: this.catalog,
        item: item.repairParts
          ? { ...item, policy: { ...item.policy, parts: item.repairParts } }
          : item,
        source: initial,
        checkOnline: shared
          ? async source => ({
              identity: source.identity,
              checkedAt: verified.observation.checkedAt,
              revision: verified.observation.revision,
            })
          : this.checkOnline,
        signal,
      });

    const currentTask = this.get(id);
    const current = this.store.getSource(item.sourceId);
    if (signal.aborted || currentTask.items[index].removedBy || !current)
      throw new AppError('本次采集已取消', 409);
    const attempt = currentTask.items[index];
    if (current.snapshotId !== initial?.snapshotId) plan = {};
    if (plan.observation) {
      try {
        this.registry.recordMetadata(item.sourceId, plan.observation);
      } catch (error) {
        plan.onlineCheck = {
          status: 'unavailable',
          reason: safeTaskText(error.message).slice(0, 400),
        };
        plan.outcome = null;
      }
    }
    if (plan.onlineCheck) {
      attempt.onlineCheck = plan.onlineCheck;
      this.save(currentTask);
    }
    const readableParts = new Set(verified?.observation.readableParts || []);
    const needsFreshParts = verified && item.policy.parts.some(part => !readableParts.has(part));
    if (plan.outcome && !needsFreshParts) {
      const progress = this.store.sync.progress(item.sourceId);
      this.store.sync.confirm(item.sourceId, {
        snapshotId: current.snapshotId,
        revision: progress.lastVerifiedRevision,
        versionLabel: progress.lastVerifiedVersionLabel,
        coveredSpans: progress.coveredSpans,
        verifiedArtifacts: plan.outcome.readback.verifiedArtifacts,
        progressSummary: progress.progressSummary,
      });
      return plan.outcome;
    }

    const executor = shared
      ? job => this.sharing.capture(job)
      : this.executors[item.policy.executor];
    if (!executor) throw new AppError('尚未配置此执行方式，请在策略调整中选择已接入的采集器', 409);
    const captureParts =
      update && item.source.kind === 'meeting'
        ? plan.captureParts || item.repairParts || item.policy.parts
        : null;
    if (item.repairParts && !plan.previous && current.snapshotId) {
      try {
        plan.previous = this.store.readSnapshot(current.snapshotId, { fresh: true });
        plan.reuseSnapshotId = current.snapshotId;
      } catch {
        /* The requested parts will be fetched again if the original cannot be read. */
      }
    }
    const source = {
      ...item.source,
      ...(verified && {
        registrationScope: verified.proof.scope,
        ...(verified.proof.nativeKind === 'bitable' && {
          bitable: {
            baseToken: verified.proof.nativeToken,
            tableId: verified.proof.scope.table,
            viewId: verified.proof.scope.view,
          },
        }),
        expectedNative: {
          nativeKind: verified.proof.nativeKind,
          nativeToken: verified.proof.nativeToken,
          scope: verified.proof.scope,
        },
      }),
      snapshotId: current.snapshotId,
      participantDirectory: current.participantDirectory,
    };
    if (captureParts) {
      attempt.acquisition = {
        parts: captureParts,
        snapshotId: source.snapshotId,
        reuseSnapshotId: plan.reuseSnapshotId,
      };
      this.save(currentTask);
    }
    const revision = verified?.observation?.revision;
    const cacheKey =
      !shared &&
      revision != null &&
      verified.proof.nativeKind === 'docx' &&
      !item.captureId &&
      !item.repairFindingIds?.length &&
      !item.policy.exclude?.length
        ? canonical([id, verified.materialId, String(revision)])
        : null;
    if (
      cacheKey &&
      item.policy.parts.length === 1 &&
      item.policy.parts[0] === 'body' &&
      readableParts.has('body') &&
      !item.policy.excludedComponents?.length &&
      !item.policy.allowedSyncedBlocks?.length
    ) {
      const previous = this.documentCaptures.get(cacheKey);
      if (
        previous &&
        previous.sourceId !== item.sourceId &&
        previous.parts.includes('body') &&
        this.registry.inScope(previous.sourceId) &&
        this.store.entryState(previous.sourceId).enabled
      ) {
        const raw = this.store.readSnapshot(previous.snapshotId, { fresh: true });
        const sourceNow = this.store.getSource(previous.sourceId);
        if (
          sourceNow &&
          this.store.materialId(sourceNow.id) === verified.materialId &&
          String(raw.source?.revision) === String(revision) &&
          this.registry.effective(sourceNow.id).parts.includes('body') &&
          !this.registry.effective(sourceNow.id).exclude?.length &&
          !this.registry.effective(sourceNow.id).excludedComponents?.length
        ) {
          const copy = projectSnapshot(source, raw, item.policy);
          const normalized = {
            ...copy,
            source: {
              ...copy.source,
              id: source.id,
              identity: source.identity,
              url: source.url,
              originalUrl: source.originalUrl,
              registrationScope: source.registrationScope,
            },
          };
          return this.archive(item, { identity: source.identity, normalized }, id, { verified });
        }
      }
    }
    const result = await executor({
      taskId: id,
      requestId: task.requestId,
      item: structuredClone({
        ...item,
        source,
        ...(needsFreshParts && { requireFreshParts: true }),
        ...(captureParts && {
          targetedUpdate: true,
          policy: { ...item.policy, parts: captureParts },
        }),
      }),
      signal,
    });
    if (signal.aborted) {
      releaseAssets(result);
      throw new AppError('本次采集已取消', 409);
    }
    let finalProof = verified;
    if (verified && nativeEntry(current).kind === 'wiki') {
      try {
        finalProof = await this.verifyEntry(item, signal);
      } catch (error) {
        releaseAssets(result);
        throw error;
      }
    }
    if (shared && this.sharing.current(item.sourceId)?.id !== result.grantId)
      throw new AppError('共享范围已变更，取消保存', 409);
    const saved = this.archive(item, result, id, {
      previous: plan.previous,
      captureParts,
      verified: finalProof,
    });
    if (cacheKey && saved?.snapshotId && saved.readback?.status === 'passed') {
      this.documentCaptures.set(cacheKey, {
        sourceId: source.id,
        snapshotId: saved.snapshotId,
        parts: item.policy.parts,
      });
      while (this.documentCaptures.size > 256)
        this.documentCaptures.delete(this.documentCaptures.keys().next().value);
    }
    return saved;
  }
  archive(item, result, taskId, meetingPlan) {
    try {
      return this.receiveResult(item, result, taskId, meetingPlan);
    } finally {
      releaseAssets(result);
    }
  }
  receiveResult(item, result, taskId, { previous, captureParts, verified } = {}) {
    const task = this.get(taskId);
    if (task.items.some(row => row.sourceId === item.sourceId && row.removedBy))
      throw new AppError('来源已删除，本次采集结果已取消', 409);
    const present = this.registry.assertCollectable(item.sourceId);
    if (
      present.identity !== item.source.identity ||
      (item.entryStateVersion != null &&
        this.store.entryState(present.id).version !== item.entryStateVersion)
    )
      throw new AppError('回传的原入口已变更，未归档', 409);
    this.store.assertMaterialWritable(this.store.materialId(item.sourceId), {
      capturedAt: task.createdAt,
    });
    if (result?.capturedAt)
      this.store.assertMaterialWritable(this.store.materialId(item.sourceId), {
        capturedAt: result.capturedAt,
      });
    const currentBinding = this.store.materialBinding(item.sourceId);
    const observed = result?.normalized?.source;
    if (result?.normalized && currentBinding?.proof.nativeToken) {
      const actual =
        observed?.nativeToken ||
        observed?.nativeDocumentId ||
        result.normalized?.original?.bitable?.base?.token;
      const kind =
        observed?.nativeKind ||
        (observed?.nativeDocumentId ? 'docx' : null) ||
        (result.normalized?.original?.bitable ? 'bitable' : null);
      if (actual !== currentBinding.proof.nativeToken || kind !== currentBinding.proof.nativeKind)
        throw new AppError('回传缺少与当前原入口一致的原文编号或类型，已隔离待核', 422);
      if (verified && currentBinding.materialId !== verified.materialId)
        throw new AppError('任务期间原文身份发生变化', 409);
    }
    if (
      result?.identity === item.source.identity &&
      result.state === 'failed' &&
      !result.normalized
    )
      throw new AppError(safeTaskText(result.error || '采集未完成'), 422);
    if (
      !result ||
      result.identity !== item.source.identity ||
      (result.normalized?.source?.id && result.normalized.source.id !== item.sourceId) ||
      !result.normalized ||
      !Array.isArray(result.normalized.blocks)
    )
      throw new AppError('采集结果与请求来源不匹配，未归档', 422);
    const snapshot = mergeMeetingCapture(previous, result.normalized, captureParts),
      blockIds = snapshot.blocks.map(block => block.id);
    if (
      blockIds.some(id => typeof id !== 'string' || !id) ||
      new Set(blockIds).size !== blockIds.length
    )
      throw new AppError('原文块标识缺失或重复，未归档', 422);
    const requiredView =
      item.source.bitable ||
      (currentBinding?.proof.nativeKind === 'bitable' && {
        baseToken: currentBinding.proof.nativeToken,
        tableId: currentBinding.proof.scope.table,
        viewId: currentBinding.proof.scope.view,
      });
    if (requiredView) {
      const { baseToken, tableId, viewId } = requiredView,
        original = snapshot.original?.bitable;
      if (
        original?.base?.token !== baseToken ||
        original?.table?.id !== tableId ||
        original?.view?.id !== viewId ||
        original?.url !== item.source.url ||
        original?.queryContext?.record_scope !== 'view_filtered_records' ||
        original?.queryContext?.field_scope !== 'view_visible_fields'
      )
        throw new AppError('多维表格采集结果超出登记的视图，未归档', 422);
    }
    if (item.source.kind === 'chat')
      for (const block of snapshot.blocks) {
        const time = Date.parse(block.createdAt);
        if (
          !Number.isFinite(time) ||
          time < Date.parse(item.range.from) ||
          time >= Date.parse(item.range.to)
        )
          throw new AppError('群聊结果超出请求时间范围，未归档', 422);
      }
    const assets = result.assets || [],
      provided = new Map();
    let total = 0,
      inlineTotal = 0;
    const references = new Set(
      [...(snapshot.media || []), ...(snapshot.attachments || []), ...snapshot.blocks]
        .map(row => row.asset)
        .filter(Boolean)
    );
    for (const file of assets) {
      if (
        !/^[a-f0-9]{64}\.(png|jpg|gif|webp|bin|wav|mp3|m4a|mp4|ogg|flac|webm)$/.test(
          file.name || ''
        ) ||
        provided.has(file.name)
      )
        throw new AppError('附件清单格式无效', 422);
      if (!references.has(file.name))
        throw new AppError('采集包包含没有原文归属的附件，未归档', 422);
      if (file.staged === true) {
        const staged = stagedAsset(result, file.name);
        total += staged.size;
        if (
          staged.size > 2 * 1024 * 1024 * 1024 ||
          hashFile(staged.path) !== file.name.slice(0, 64)
        )
          throw new AppError('附件内容或容量校验失败', 422);
        provided.set(file.name, staged);
      } else {
        if (typeof file.base64 !== 'string') throw new AppError('附件清单格式无效', 422);
        const bytes = Buffer.from(file.base64, 'base64');
        total += bytes.length;
        inlineTotal += bytes.length;
        if (inlineTotal > 80 * 1024 * 1024 || sha(bytes) !== file.name.slice(0, 64))
          throw new AppError('附件内容或容量校验失败', 422);
        provided.set(file.name, { bytes, size: bytes.length });
      }
      if (total > 4 * 1024 * 1024 * 1024) throw new AppError('本次附件总量超过 4 GB，未归档', 422);
    }
    if (
      item.targetMessage &&
      (snapshot.original?.singleMessageId !== item.targetMessage.id ||
        snapshot.blocks.length !== 1 ||
        snapshot.blocks[0].messageId !== item.targetMessage.id ||
        result.coverageWindow)
    )
      throw new AppError('单条补核缺少该消息的原文证据', 422);
    const window = result.coverageWindow;
    if (
      item.range &&
      window &&
      (Date.parse(window.from) !== Date.parse(item.range.from) ||
        Date.parse(window.to) !== Date.parse(item.range.to))
    )
      throw new AppError('返回的扫描窗口与请求不匹配', 422);
    if (window?.complete === true && Date.parse(window.to) > Date.now())
      throw new AppError('尚未发生的群聊时段不能标记为已获取', 422);
    if (
      window &&
      (!item.range ||
        typeof window.complete !== 'boolean' ||
        typeof window.evidence !== 'string' ||
        !window.evidence.trim())
    )
      throw new AppError('扫描窗口缺少可核验的覆盖依据', 422);
    const currentPolicy = this.registry.effective(present.id);
    if (
      item.source.kind === 'chat' &&
      item.range &&
      currentPolicy.range &&
      (Date.parse(item.range.from) < Date.parse(currentPolicy.range.from) ||
        (currentPolicy.range.to && Date.parse(item.range.to) > Date.parse(currentPolicy.range.to)))
    )
      throw new AppError('群聊原任务时段已超出当前授权范围，未归档', 409);
    const allowedPolicy = {
      ...currentPolicy,
      parts: item.policy.parts.filter(key => currentPolicy.parts.includes(key)),
      exclude: [...new Set([...(item.policy.exclude || []), ...(currentPolicy.exclude || [])])],
      excludedComponents: [
        ...(currentPolicy.excludedComponents || []),
        ...(item.policy.excludedComponents || []),
      ],
    };
    const cropped =
      item.source.kind === 'document'
        ? projectSnapshot(present, snapshot, allowedPolicy)
        : snapshot;
    const normalized = {
      ...cropped,
      source: {
        ...cropped.source,
        id: item.sourceId,
        url: item.source.url,
        title: snapshot.source?.title || item.source.title,
        capturedAt: result.capturedAt || now(),
      },
    };
    delete normalized.readScope;
    const permittedAssets = new Set(
      [...(normalized.media || []), ...(normalized.attachments || []), ...normalized.blocks]
        .map(row => row.asset)
        .filter(Boolean)
    );
    const assetsRoot = join(this.store.rawRoot, 'assets');
    for (const [name, file] of provided) {
      if (permittedAssets.has(name)) installAsset(assetsRoot, name, file);
    }
    const preVerifiedAssets = new Set();
    for (const name of permittedAssets) {
      try {
        if (provided.has(name)) {
          const stats = lstatSync(join(assetsRoot, name));
          if (stats.isFile() && stats.size > 0) {
            this.catalog.library.verifiedAssets.set(name, stats.size + ':' + stats.mtimeMs);
            preVerifiedAssets.add(name);
          }
        } else {
          this.catalog.library.verifyAsset(name, { fresh: true });
          preVerifiedAssets.add(name);
        }
      } catch {
        // Leave corrupted or missing references out of preVerifiedAssets so readback reports them.
      }
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const previous = this.store.getSource(item.sourceId);
      const pendingBefore = this.store.sync.openItems(item.sourceId);
      let historyUnchanged = false;
      const systemOnlyChat =
        item.source.kind === 'chat' &&
        normalized.blocks.length > 0 &&
        normalized.blocks.every(block => block.messageType === 'system');
      if (
        item.source.kind === 'chat' &&
        item.rangePurpose === 'history' &&
        item.range &&
        previous?.snapshotId
      ) {
        const priorHints = new Map(
          chatRevisionHints(this.catalog, previous, item.range).map(hint => [hint.id, hint])
        );
        const incoming = chatMessageBlocks(normalized).filter(block =>
          /^om_[\w-]+$/.test(block.messageId || block.id || '')
        );
        if (
          priorHints.size > 0 &&
          incoming.length === priorHints.size &&
          incoming.every(block => {
            const id = block.messageId || block.id;
            const old = priorHints.get(id);
            if (!old) return false;
            const deleted = block.deleted === true;
            if (old.deleted !== deleted) return false;
            if (!deleted && block.edited === false) return true;
            const digest = deleted ? sha('') : sha(String(block.text || ''));
            return old.digest === digest;
          })
        )
          historyUnchanged = true;
      }
      const { saved, ...outcome } = saveVerifiedMaterial(this.store, this.catalog, {
        source: {
          ...previous,
          ...normalized.source,
          identity: item.source.identity,
          kind: item.source.kind,
          lastReadError: null,
          lastCheckedAt: now(),
        },
        normalized,
        taskId,
        workItemId: item.itemId,
        policy: item.repairParts ? { ...item.policy, parts: item.repairParts } : item.policy,
        range: item.range,
        window,
        state: result.state,
        error: result.error,
        localOriginal: item.source.kind === 'manual',
        repairFindingIds: item.repairFindingIds,
        targetMessage: item.targetMessage,
        preVerifiedAssets,
      });
      if ((historyUnchanged || systemOnlyChat) && outcome.readback?.status === 'passed')
        outcome.zeroContentChange = true;
      if (saved && window)
        this.registry.recordCoverage({
          sourceId: saved.id,
          taskId,
          snapshotId: saved.snapshotId,
          ...window,
          complete: window.complete === true && !outcome.skippedMessages,
          ...(outcome.skippedMessages && { actualComplete: false }),
          evidence: window.evidence,
        });
      if (saved && outcome.readback?.status === 'passed') {
        const remaining = new Set(outcome.pendingItems.map(entry => entry.id));
        if (pendingBefore.some(entry => !remaining.has(entry.id))) outcome.repairedPending = true;
        if (outcome.state === 'saved' || outcome.repairedPending) outcome.savedTitle = saved.title;
      }
      if (saved) this.people?.observe(saved.id, saved.snapshotId);
      const current = saved && this.registry.effective(saved.id);
      if (
        saved &&
        (!this.registry.inScope(saved.id) ||
          inputHash([current.range, current.parts, current.exclude]) !==
            inputHash([item.policy.range, item.policy.parts, item.policy.exclude]))
      ) {
        const state = this.registry.state(saved.id, saved.snapshotId);
        this.registry.decide({
          id: saved.id,
          snapshotId: saved.snapshotId,
          version: state.version,
          mode: 'pending',
          reason: '任务执行期间采集范围已调整，请核对当前适用范围',
        });
      }
      if (item.itemId)
        this.db
          .prepare(
            'INSERT INTO scoped_archive_receipts_v2 VALUES(?,?,?,?) ON CONFLICT(task_id,work_key) DO UPDATE SET payload=excluded.payload'
          )
          .run(taskId, item.itemId, item.sourceId, JSON.stringify(outcome));
      else
        this.db
          .prepare(
            'INSERT INTO scoped_archive_receipts VALUES(?,?,?) ON CONFLICT(task_id,source_id) DO UPDATE SET payload=excluded.payload'
          )
          .run(taskId, item.sourceId, JSON.stringify(outcome));
      this.db.exec('COMMIT');
      return outcome;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  controlStep2({ id, syncRunId, runId, ...input } = {}) {
    const task = this.get(id ?? syncRunId ?? runId);
    const step2 = transitionCollectionStep2(task, input);
    return this.view(step2 === task.step2 ? task : this.save({ ...task, step2 }));
  }
  control({ id, action, sourceIds }) {
    let task = this.get(id);
    if (action === 'cancel') {
      this.controllers.get(id)?.abort();
      if (task.phase === 'queued')
        task = this.save({
          ...task,
          phase: 'cancelled',
          items: task.items.map(item =>
            done.has(item.state) ? item : { ...item, state: 'cancelled' }
          ),
        });
      return task;
    }
    if (action === 'resume') {
      if (['running', 'queued', 'waiting', 'completed'].includes(task.phase)) return task;
      if (
        sourceIds &&
        (!Array.isArray(sourceIds) ||
          !sourceIds.length ||
          sourceIds.some(id => !task.items.some(item => item.sourceId === id)))
      )
        throw new AppError('恢复范围不属于原任务');
      const autoOnly = new Set(
        this.view(task)
          .items.filter(item => item.machineOnly || item.targetMessage)
          .map(item => item.itemId)
      );
      const selected = item =>
        !autoOnly.has(item.itemId) &&
        !item.removedBy &&
        !done.has(item.state) &&
        (!sourceIds || sourceIds.includes(item.sourceId));
      const pending = task.items.filter(selected);
      if (!pending.length) return task;
      task = this.save({
        ...task,
        phase: 'queued',
        error: null,
        items: task.items.map(item => (selected(item) ? { ...item, state: 'queued' } : item)),
      });
      if (this.automatic) queueMicrotask(() => this.tick().catch(() => {}));
      return task;
    }
    throw new AppError('采集操作不存在');
  }
  async close() {
    this.closed = true;
    clearInterval(this.timer);
    for (const controller of this.controllers.values()) controller.abort({ preserveRemote: true });
    await Promise.allSettled([...this.work.values()].map(work => work.promise));
  }
}
