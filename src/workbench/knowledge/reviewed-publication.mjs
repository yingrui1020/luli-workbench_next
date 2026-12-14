import { directoryPolicyVersion } from '../../people/organization-scope.mjs';
import { AppError } from '../../shared/storage-utils.mjs';
import { TASK_CONTRACTS } from '../agents/agent-contracts.mjs';
import { reviewedOverviewBaseline } from '../agents/agent-review-flow.mjs';

import { overviewRunId } from './published-topic-catalog.mjs';
import { priorTopics } from './overview-topics.mjs';
import { assessedClaims } from './ontology-governance.mjs';

const overviewInstruction =
  '先总览后分项，客观说明已收录的业务事项、适用范围及查证去向。用 read_overview_knowledge(view=pending,offset=0) 逐批读剩余知识，用 save_overview_topics 分批登记每条知识所属事项。用 submit_overview 提交精简正文和少量知识引用。';

export function changedOverviewIds(store, ontologyId, since, through, overview) {
  const records = new Map(store.snapshot.records.map(r => [r.id, r]));
  const topics = priorTopics(store.db, overviewRunId(overview));
  const cited = new Set([
    ...Object.keys(overview?.overviewMeta?.basis?.records || {}),
    ...[...(overview?.overviewQuestions || []), ...topics].flatMap(g => g.claimIds),
  ]);
  const changes = store.db
    .prepare(
      'SELECT DISTINCT record_id AS id FROM audit WHERE generation>? AND generation<=? ORDER BY record_id'
    )
    .all(since, through)
    .map(r => r.id)
    .filter(
      id =>
        cited.has(id) ||
        (records.get(id)?.kind === 'claim' && records.get(id).ontologyId === ontologyId)
    );
  if (!overview?.overviewMeta?.topicIndex || !topics.length) return changes;
  // Include claims that became usable again without a change to their published version.
  const assigned = new Set(topics.flatMap(g => g.claimIds));
  const result = new Set(changes);
  for (const c of assessedClaims(store, { ontologyId, projectId: 'all', includeAll: true }))
    if (c.usable && c.answerPolicy === 'usable' && !assigned.has(c.id)) result.add(c.id);
  return [...result].sort();
}

const PERMANENT_PUBLISH_ERROR =
  /读完引用时的板块正文|核对要引用的分工|按所问日期核对分工|不在当前授权|无法发布|不在本次资料版本内|分工在所问日期没有生效|团队与分工版本不一致|引用本轮冻结|无法核对|字段.*无效/;

export class ReviewedPublication {
  constructor(
    store,
    agent,
    { overviewCooldownMs = 0, overviewMaxWaitMs = 60 * 60_000, clock = Date.now } = {}
  ) {
    this.store = store;
    this.agent = agent;
    this.last = new Map();
    this.quarantined = new Map();
    this.failureCounts = new Map();
    this.overviewCooldownMs = Math.max(0, Number(overviewCooldownMs) || 0);
    this.clock = clock;
    this.overviewMaxWaitMs = overviewMaxWaitMs;
    this.pendingWindows = new Map();
  }
  quarantineMap(ontologyId) {
    let map = this.quarantined.get(ontologyId);
    if (!map) {
      map = new Map();
      this.quarantined.set(ontologyId, map);
    }
    return map;
  }
  quarantinedEntries(ontologyId) {
    return [...this.quarantineMap(ontologyId).values()];
  }
  overviewInstruction(ontologyId, policy) {
    const prior = this.store.snapshot.records.find(r => r.id === ontologyId);
    if (!prior?.overview || !policy.covered) return overviewInstruction;
    const changed = changedOverviewIds(this.store, ontologyId, policy.covered, policy.dirty, prior);
    const available = new Set(
      assessedClaims(this.store, { ontologyId, projectId: 'all', includeAll: true })
        .filter(c => c.usable && c.answerPolicy === 'usable')
        .map(c => c.id)
    );
    const removed = changed.filter(id => !available.has(id));
    const read =
      (changed.length > 32
        ? '本轮有 ' +
          changed.length +
          ' 项变化，需要查完整变化清单时可用 read_published_brief(changesOnly=true) 按 nextOffset 分页。'
        : changed.length
          ? '本轮变化编号' + JSON.stringify(changed) + '。'
          : '') +
      '用 read_overview_knowledge(view=pending,offset=0) 处理未读和未归类的知识，按 previousReviewIssue 核对上次指出的问题。已核验且未变化的归属无需整批重读，查证正文时按需取原条目' +
      (removed.length > 32
        ? '。本轮有 ' + removed.length + ' 项已不可用，请从变化清单分页核对受影响的引用'
        : removed.length
          ? '。核对撤回或失效的编号' + JSON.stringify(removed)
          : '');
    if (
      overviewRunId(prior) &&
      !prior.overviewMeta?.humanModified &&
      !reviewedOverviewBaseline(this.store.db, prior, TASK_CONTRACTS.overview.version)
    )
      return (
        overviewInstruction +
        ' 原综述尚未按本版读者查证要求验收。' +
        read +
        '。据此更新知识，同时逐分项核对整篇原稿的业务范围、关键差异和读者查法，保留已核实内容。'
      );
    return (
      '根据知识变化更新现有综述。先读完整原综述。' +
      read +
      '。只调整受影响的业务范围、关键差异和知识引用。用 save_overview_topics 登记事项。仅新增已有事项的日常明细时，沿用原正文并提交同文候选供独立核对。撤回或失效时复核相关叙述和引用。'
    );
  }
  canResumeOverview(run, policy) {
    if (
      run.trigger !== 'publication' ||
      run.revokedMaterial ||
      run.archivedAt ||
      run.legacy ||
      run.previewOnly ||
      (run.epoch || 0) !== (policy.epoch || 0)
    )
      return false;
    if (policy.dirty === policy.scheduled) return true;
    // An unfinished draft has no approved result. Rebuild its saved inventory
    // against current claims before accepting any further numbered edits.
    if (
      run.overviewInputGeneration &&
      run.overviewInventoryVersion &&
      run.contract?.version >= 7 &&
      run.publishedGeneration === policy.scheduled &&
      run.overviewSince === policy.covered &&
      !run.reviewReady &&
      !run.repairRound &&
      !run.changes?.length
    )
      return true;
    // New publications may only have added items. Finish the submitted edition
    // if every original item is still usable at the exact same version.
    if (
      !run.reviewReady ||
      run.qualityReview?.verdict !== 'running' ||
      !(run.contract?.version >= 7) ||
      !run.overviewInventoryVersion ||
      run.publishedGeneration !== policy.scheduled ||
      run.overviewSince !== policy.covered ||
      !run.changes?.some(c => c.state === 'pending')
    )
      return false;
    const key = [run.id, policy.dirty, run.attempt].join('/');
    if (this.staleEdition === key) return false;
    try {
      return this.agent.overviewCorpus(run).version === run.overviewInventoryVersion;
    } catch (error) {
      if (error.status !== 409) throw error;
      this.staleEdition = key;
      return false;
    }
  }
  // The first unbatched publication sets the deadline. Reconstruct it after a restart
  // from this ontology's audit records, never from unrelated jobs or the latest tick.
  overviewDue(ontologyId, policy) {
    const { store } = this;
    const { epoch, scheduled, dirty } = policy;
    const now = this.clock();
    let window = this.pendingWindows.get(ontologyId);
    if (!window || window.epoch !== epoch || window.scheduled !== scheduled) {
      const ids = new Set(
        store.snapshot.records
          .filter(r => r.kind === 'claim' && r.ontologyId === ontologyId)
          .map(r => r.id)
      );
      const records = store.db
        .prepare(
          `SELECT record_id,generation,created_at FROM audit
        WHERE generation>? AND generation<=? ORDER BY generation, id`
        )
        .iterate(scheduled, dirty);
      let since = now;
      for (const row of records) {
        if (row.generation !== dirty && !ids.has(row.record_id)) continue;
        const at = Date.parse(row.created_at);
        if (Number.isFinite(at)) since = Math.min(now, at);
        break;
      }
      window = { epoch, scheduled, since };
      this.pendingWindows.set(ontologyId, window);
    }
    if (now - window.since >= this.overviewMaxWaitMs) return true;
    if (window.dirty !== dirty) {
      window.dirty = dirty;
      const last = store.db
        .prepare('SELECT created_at FROM audit WHERE generation=? LIMIT 1')
        .get(dirty);
      const at = Date.parse(last?.created_at);
      window.last = Number.isFinite(at) ? Math.min(now, at) : now;
    }
    if (now - window.last < this.overviewCooldownMs) return false;
    const extracting = store.db
      .prepare(
        `SELECT 1 FROM agent_runs
      WHERE ontology=? AND status IN ('queued','reading','running')
      AND COALESCE(json_extract(payload,'$.taskType'),'extract') <> 'overview'
      AND COALESCE(json_extract(payload,'$.legacy'),0)=0
      AND json_extract(payload,'$.archivedAt') IS NULL
      AND COALESCE(json_extract(payload,'$.epoch'),0)=? LIMIT 1`
      )
      .get(ontologyId, epoch || 0);
    if (extracting) return false;
    if (!store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='agent_batches'").get())
      return true;
    return !store.db
      .prepare(
        `SELECT 1 FROM agent_batches
      WHERE ontology=? AND status IN ('queued','running')
      AND COALESCE(json_extract(payload,'$.managed'),0)=1
      AND json_extract(payload,'$.deletedAt') IS NULL
      AND COALESCE(json_extract(payload,'$.epoch'),0)=? LIMIT 1`
      )
      .get(ontologyId, epoch || 0);
  }
  sync(ontologyId) {
    const { store, agent } = this;
    const policy = store.publicationPolicy(ontologyId);
    if ((!policy?.enabled && !policy?.overviewEnabled) || store.sourceRemovalBusy) return;
    const computeSignature = p => {
      const changes = store.db
        .prepare(
          "SELECT count(*) AS n,max(updated_at) AS changed FROM proposals WHERE ontology=? AND state='pending'"
        )
        .get(ontologyId);
      const runs = store.db
        .prepare(
          "SELECT count(*) AS n,max(updated_at) AS changed FROM agent_runs WHERE ontology=? AND status IN ('partial','completed','stopped','interrupted','failed')"
        )
        .get(ontologyId);
      return JSON.stringify([
        store.publication().generation,
        changes,
        runs,
        p.epoch,
        p.dirty,
        p.scheduled,
        store.data.state?.manifest?.cursor,
        agent.repo.definition().version,
      ]);
    };
    const signature = computeSignature(policy);
    const quarantine = this.quarantineMap(ontologyId);
    const currentGeneration = store.publication().generation;
    for (const [key, entry] of quarantine) {
      if (entry.generation !== currentGeneration) quarantine.delete(key);
    }
    let error = policy.error;
    let evaluated = false;
    if (this.last.get(ontologyId) !== signature) {
      evaluated = true;
      error = null;
      const blockedReasons = [];
      const publish = choices => {
        if (!choices.length) return;
        try {
          store.autoPublishReviewed(ontologyId, choices);
        } catch (e) {
          if (choices.length === 1) {
            const bad = choices[0];
            const msg = String(e?.message || '候选校验未通过');
            const key = `${bad.id}:${bad.expectedHash}`;
            const failKey = `${ontologyId}:${key}`;
            const count = (this.failureCounts.get(failKey) || 0) + 1;
            this.failureCounts.set(failKey, count);
            if (
              PERMANENT_PUBLISH_ERROR.test(msg) ||
              ([400, 403, 409, 422].includes(e?.status) && count >= 2)
            ) {
              quarantine.set(key, {
                proposalId: bad.id,
                expectedHash: bad.expectedHash,
                reason: msg,
                generation: store.publication().generation,
                at: new Date().toISOString(),
              });
            }
            blockedReasons.push(msg);
            return;
          }
          const cut = Math.ceil(choices.length / 2);
          publish(choices.slice(0, cut));
          publish(choices.slice(cut));
        }
      };
      const rechecks = [];
      const rawPlan = store.automaticPublicationPlan(ontologyId, id => rechecks.push(id));
      const pendingKeys = new Set(rawPlan.map(choice => `${choice.id}:${choice.expectedHash}`));
      for (const key of [...quarantine.keys()]) {
        if (!pendingKeys.has(key)) quarantine.delete(key);
      }
      const actionablePlan = rawPlan.filter(
        choice => !quarantine.has(`${choice.id}:${choice.expectedHash}`)
      );
      const plan = store.orderPublicationChoices
        ? store.orderPublicationChoices(ontologyId, actionablePlan)
        : actionablePlan;
      for (let i = 0; i < plan.length; i += 500) publish(plan.slice(i, i + 500));
      if (quarantine.size) {
        const first = quarantine.values().next().value;
        error =
          quarantine.size === 1
            ? `已自动隔离 1 组校验未通过的候选（其余正常发布）：${first.reason}`
            : `已自动隔离 ${quarantine.size} 组校验未通过的候选（其余正常发布），首条：${first.reason}`;
      } else if (blockedReasons.length) {
        error = blockedReasons[0];
      }
      for (const id of rechecks) {
        const run = agent.repo.getRun(id);
        if (!agent.repo.definition().enabled || run.directoryRecheck === directoryPolicyVersion)
          continue;
        agent.repo.updateRun(id, {
          status: 'queued',
          reviewReady: true,
          directoryRecheck: directoryPolicyVersion,
          attempt: run.attempt + 1,
          queuedAt: new Date().toISOString(),
          phase: '按新的分工规则复审原候选',
        });
        agent.repo.log(id, 'review', '沿用原任务的候选与资料，重新核对业务知识和名册的分工范围。');
        queueMicrotask(() => agent.pump());
      }
    }
    if (error !== policy.error)
      store.db
        .prepare('UPDATE reviewed_publication SET error=? WHERE ontology=?')
        .run(error, ontologyId);
    if (evaluated) {
      // Cache the signature even when permanent 4xx proposals are quarantined so tick() does not spin every 15s.
      const hasTransientFailure = !quarantine.size && Boolean(error);
      if (!hasTransientFailure) {
        const latestPolicy = store.publicationPolicy(ontologyId) || policy;
        this.last.set(ontologyId, computeSignature(latestPolicy));
      } else {
        this.last.delete(ontologyId);
      }
    }
    const next = store.publicationPolicy(ontologyId);
    if (!next?.overviewEnabled || store.overviewAwaitingConfirmation(ontologyId)) return;
    if (next.covered && next.overview_run && next.covered < next.scheduled) {
      const noChange = store.db
        .prepare(
          `SELECT 1 FROM agent_runs WHERE id=? AND status IN ('completed','partial')
        AND json_extract(payload,'$.qualityReview.verdict')='not_applicable' AND json_extract(payload,'$.contract.version')>=3
        AND json_array_length(payload,'$.changes')=0 AND json_array_length(payload,'$.gaps')=0`
        )
        .get(next.overview_run);
      if (noChange) {
        store.db
          .prepare('UPDATE reviewed_publication SET covered=scheduled WHERE ontology=?')
          .run(ontologyId);
        next.covered = next.scheduled;
      }
    }
    if (next.overview_run && next.dirty >= next.scheduled && agent.repo.definition().enabled) {
      const interrupted = store.db
        .prepare(
          "SELECT status,json_extract(payload,'$.publicationRecovery') recovered,json_extract(payload,'$.publicationRecoveryCount') recoveryCount FROM agent_runs WHERE id=?"
        )
        .get(next.overview_run);
      const recoveryCount = Number(interrupted?.recoveryCount || (interrupted?.recovered ? 1 : 0));
      if (interrupted?.status === 'interrupted' && recoveryCount < 5) {
        const run = agent.repo.getRun(next.overview_run);
        if (this.canResumeOverview(run, next)) {
          agent.repo.updateRun(run.id, {
            status: 'queued',
            publicationRecovery: true,
            publicationRecoveryCount: recoveryCount + 1,
            nextRetryAt: null,
            queuedAt: run.queuedAt || new Date().toISOString(),
            phase: '恢复未完成的综述任务',
          });
          queueMicrotask(() => agent.pump());
        }
      }
    }
    if (next.dirty <= next.scheduled || !agent.repo.definition().enabled) return;
    if (
      next.overview_run &&
      store.db
        .prepare("SELECT 1 FROM agent_runs WHERE id=? AND status IN ('queued','reading','running')")
        .get(next.overview_run)
    )
      return;
    if (this.overviewDue(ontologyId, next)) this.triggerOverview(ontologyId);
  }
  triggerOverview(ontologyId, { batchId = null } = {}) {
    const { store, agent } = this;
    const next = store.publicationPolicy(ontologyId);
    if (!next || store.overviewAwaitingConfirmation(ontologyId) || !agent.repo.definition().enabled)
      return null;
    if (next.dirty <= next.covered) return null;
    const previous = next.overview_run && agent.repo.getRun(next.overview_run);
    if (previous && ['queued', 'reading', 'running'].includes(previous.status)) return previous.id;
    if (next.overviewEnabled && next.dirty <= next.scheduled) return null;
    const run = agent.create(
      {
        ontologyId,
        taskType: 'overview',
        sourceIds: [],
        refresh: false,
        instruction: this.overviewInstruction(ontologyId, next),
      },
      {
        trigger: 'publication',
        requestKey:
          'published-overview-' +
          ontologyId +
          '-' +
          next.epoch +
          '-' +
          next.dirty +
          (batchId ? '-' + batchId.slice(0, 8) : ''),
        publishedGeneration: next.dirty,
        overviewSince: next.covered,
        ...(batchId && { overviewBatchId: batchId }),
      }
    );
    store.db
      .prepare('UPDATE reviewed_publication SET scheduled=?,overview_run=? WHERE ontology=?')
      .run(next.dirty, run.id, ontologyId);
    this.pendingWindows.delete(ontologyId);
    queueMicrotask(() => agent.pump?.());
    return run.id;
  }
  tick() {
    for (const { ontology } of this.store.db
      .prepare('SELECT ontology FROM reviewed_publication WHERE enabled=1 OR overview_enabled=1')
      .all()) {
      try {
        this.sync(ontology);
      } catch (error) {
        this.last.delete(ontology);
        this.store.db
          .prepare('UPDATE reviewed_publication SET error=? WHERE ontology=?')
          .run(error.message, ontology);
      }
    }
  }
  configure(ontologyId, enabled, generation, overviewEnabled) {
    if (this.store.publication().generation !== generation)
      throw new AppError('工作台已更新，请刷新后再设置', 409);
    const policy = this.store.setPublicationPolicy(ontologyId, enabled, overviewEnabled);
    if (enabled) {
      const parents = this.store.db
        .prepare(
          "SELECT id,json_extract(payload,'$.reviewDecisions') decisions FROM agent_runs WHERE ontology=? AND status='partial' AND json_array_length(payload,'$.reviewDecisions')>0 AND coalesce(json_extract(payload,'$.archivedAt'),'')='' AND coalesce(json_extract(payload,'$.revokedMaterial'),0)=0"
        )
        .all(ontologyId);
      for (const parent of parents)
        for (const decision of JSON.parse(parent.decisions)) {
          try {
            this.agent.reviewDecision(parent.id, decision.key);
          } catch (error) {
            this.agent.repo.log(parent.id, 'decision-review-held', error.message, {
              key: decision.key,
            });
          }
        }
    }
    this.last.delete(ontologyId);
    return policy;
  }
}
