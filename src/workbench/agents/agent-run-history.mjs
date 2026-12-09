import { completedReviews, publishedRunChanges } from './agent-review-flow.mjs';
import { frozenModelConfiguration } from './agent-models.mjs';
import { complete as completeInterval, stamp } from './run-timing.mjs';
import { canonical, sha } from '../../shared/storage-utils.mjs';

const ms = value => (typeof value === 'number' ? value : Date.parse(value));
const validTime = value => (Number.isFinite(ms(value)) ? ms(value) : null);
const roleName = { execute: '执行', repair: '返工', review: '独立审查' };
const taskName = { extract: '知识提炼', maintenance: '知识核对', overview: '综述更新' };
const verdictName = {
  passed: '审查通过',
  changes_requested: '要求返工',
  needs_human: '待业务确认',
  error: '审查未完成',
  running: '审查中',
  not_applicable: '无候选',
};
const elapsed = (a, b) => (a != null && b != null && b >= a ? b - a : null);
function runModel(run, stage) {
  const role = stage === 'review' ? 'review' : 'execute';
  return (
    run.modelConfiguration?.[stage] ||
    run.modelConfiguration?.[role] ||
    frozenModelConfiguration(run.definition || {})[role]
  );
}
function meters(t = {}) {
  return {
    tokens: t?.totalTokens ?? null,
    input: t?.inputTokens ?? null,
    cached: t?.cachedInputTokens ?? null,
    output: t?.outputTokens ?? null,
  };
}
function callRecords(run, usage) {
  const reviews = completedReviews(run);
  if (run.qualityReview && !reviews.includes(run.qualityReview) && run.qualityReview.threadId)
    reviews.push(run.qualityReview);
  const reviewMap = new Map();
  for (const [i, q] of reviews.entries()) {
    for (const tid of q.threadIds || [q.threadId]) {
      if (tid) reviewMap.set(tid, { q, round: i + 1 });
    }
  }
  const knownAttempts = usage.turns
    .filter(t => t.businessRound != null)
    .sort((a, b) => a.attempt - b.attempt);
  const history = [...(run.priorExecutions || []), { threadId: run.threadId }].filter(
    t => t.threadId
  );
  const rows = usage.turns.map((t, i) => {
    const review = t.stage === 'review' ? reviewMap.get(t.threadId) : null;
    let round = t.businessRound || review?.round;
    if (!round && t.attempt != null)
      round = knownAttempts.find(k => k.attempt >= t.attempt)?.businessRound;
    // Before per-turn telemetry, one executor thread per independently archived review was saved in order.
    if (
      !round &&
      t.legacy &&
      history.length === reviews.length &&
      new Set(history.map(h => h.threadId)).size === history.length
    ) {
      const index = history.findIndex(h => h.threadId === t.threadId);
      if (index >= 0) round = index + 1;
    }
    if (!round && !reviews.length) round = 1;
    const start = validTime(t.startedAt || review?.q.startedAt),
      end = validTime(t.endedAt || review?.q.completedAt);
    const stage = t.stage === 'execute' && round > 1 ? 'repair' : t.stage;
    return {
      key: String(i),
      round: round || 0,
      stage,
      phase: stage === 'execute' ? taskName[run.taskType] || '执行' : roleName[stage],
      start,
      end,
      duration: t.durationMs ?? elapsed(start, end),
      actor: stage === 'review' ? '独立审查员' : run.agentName,
      thread: t.threadId,
      turn: t.turnId,
      model: t.model || review?.q.model,
      effort:
        t.effort ||
        review?.q.effort ||
        runModel(run, stage)?.effort ||
        (stage !== 'review' && t.threadId && t.threadId === run.threadId ? run.effort : null) ||
        null,
      outcome: t.outcome,
      legacy: !!t.legacy,
      ...meters(t.tokens),
      review: review?.q || null,
      messages: [],
      turns: [],
    };
  });
  for (const [i, q] of reviews.entries()) {
    if (
      !rows.some(
        c => c.stage === 'review' && (q.threadId ? c.thread === q.threadId : c.round === i + 1)
      )
    ) {
      const start = validTime(q.startedAt),
        end = validTime(q.completedAt);
      rows.push({
        key: 'review-' + i,
        round: i + 1,
        stage: 'review',
        phase: '独立审查',
        actor: '独立审查员',
        start,
        end,
        duration: elapsed(start, end),
        model: q.model,
        effort: q.effort || runModel(run, 'review')?.effort || null,
        thread: q.threadId,
        review: q,
        ...meters(q.usage?.total),
        messages: [],
        turns: [],
      });
    }
  }
  return rows.sort(
    (a, b) =>
      (a.round || Infinity) - (b.round || Infinity) ||
      (a.start ?? -Infinity) - (b.start ?? -Infinity) ||
      (a.stage === 'review') - (b.stage === 'review')
  );
}
const turnKinds = { prompt: 'prompt', tool: 'tool', message: 'reply', instruction: 'instruction' };
function sessionTurn(call, event) {
  const { type, text, createdAt } = event;
  const kind = turnKinds[type] || 'system';
  const payload = event.toolPayload ? JSON.parse(event.toolPayload) || {} : {};
  const tool = payload.tool || '工具';
  const actors = {
    prompt: '工作台唤起 Codex',
    tool: '工具调用 · ' + tool,
    reply: (call.actor || 'Agent') + '（Codex 回复）',
    instruction: '用户补充',
    system: '工作台',
  };
  return {
    kind,
    time: stamp(validTime(createdAt), true),
    createdAt,
    actor: actors[kind],
    body: text,
    ...(kind === 'tool' && {
      tool,
      summary: payload.summary || '',
      ...(Object.hasOwn(payload, 'input') && { input: payload.input }),
      ...(Object.hasOwn(payload, 'output') && { output: payload.output }),
    }),
  };
}
function turnCall(rows, event) {
  const { threadId, turnId, createdAt, type } = event;
  const candidates = threadId ? rows.filter(c => c.thread === threadId) : rows;
  if (threadId && turnId) {
    const exact = candidates.find(c => c.turn === turnId);
    if (exact) return exact;
  }
  if (threadId && candidates.length === 1) return candidates[0];
  const time = validTime(createdAt);
  if (time == null) return null;
  const matches = candidates.filter(
    c => c.start != null && c.start <= time && (c.end == null || time <= c.end)
  );
  if (matches.length === 1) return matches[0];
  const active = matches.filter(c => c.end == null || time < c.end);
  if (active.length === 1) return active[0];
  // A prompt can be recorded before Codex acknowledges the start of the turn.
  if (threadId && type === 'prompt') {
    return (matches.length ? matches : candidates)
      .filter(c => c.start != null && c.start >= time)
      .sort((a, b) => a.start - b.start)[0];
  }
  return null;
}
function assignMessages(rows, events) {
  const other = [];
  for (const event of events) {
    const call = turnCall(rows, event);
    if (call) call.turns.push(sessionTurn(call, event));
    // Keep the legacy messages, including their original attribution and field shape.
    const { type, text, createdAt, threadId } = event;
    if (type === 'prompt' || type === 'tool' || type === 'system') continue;
    const message = { type, text, createdAt, threadId };
    const time = validTime(message.createdAt);
    let candidates = rows.filter(c =>
      message.threadId ? c.thread === message.threadId : c.stage !== 'review'
    );
    if (candidates.length !== 1) {
      const exact = candidates.filter(
        c => c.start != null && c.end != null && c.start <= time && time <= c.end
      );
      // In old archives bind only when the dated reviews bound a unique executor.
      const datedReviews = rows.filter(c => c.stage === 'review' && c.start != null);
      const legacy = candidates.filter(
        c =>
          c.legacy &&
          c.round > 0 &&
          datedReviews.some(r => r.round === c.round && time <= r.start) &&
          !datedReviews.some(r => r.round < c.round && time < r.end)
      );
      candidates = exact.length ? exact : legacy;
    }
    if (candidates.length === 1) candidates[0].messages.push(message);
    else other.push(message);
  }
  return other;
}
export function sameContent(a, b) {
  const body = r =>
    Object.fromEntries(
      Object.entries(r || {}).filter(
        ([k]) =>
          !['evidence', 'updatedAt', 'updatedBy', 'createdAt', 'version', 'provenance'].includes(k)
      )
    );
  return canonical(body(a)) === canonical(body(b));
}
const projection = r =>
  r
    ? {
        id: r.id,
        name: r.name,
        text: r.text || r.body || r.overview || '',
        objectId: r.objectId,
        scope: r.scope,
        evidence: r.evidence || [],
      }
    : null;
export function activityItems(repo, run, changes) {
  const db = repo.db,
    base = new Map((run.baseRecords || []).map(r => [r.id, r])),
    found = new Map();
  const query = db.prepare('SELECT payload FROM proposals WHERE id=?');
  const pending = new Map();
  const history = [...(run.reviewHistory || []), run.qualityReview].filter(Boolean);
  for (const change of changes) {
    if (!pending.has(change.proposalId))
      pending.set(
        change.proposalId,
        change.proposalId ? JSON.parse(query.get(change.proposalId)?.payload || 'null') : null
      );
    const p = pending.get(change.proposalId);
    for (const id of change.recordIds) {
      const receipt = run.itemReceipts?.find(
        v => v.operationId === change.operationId && v.id === id
      );
      const saved = p?.records.find(r => r.id === id) || receipt?.after;
      const prior = base.get(id);
      const knownBase = p?.baseHashes && Object.hasOwn(p.baseHashes, id);
      const priorMatches = prior && knownBase && p.baseHashes[id] === sha(canonical(prior));
      const before = receipt?.before || (priorMatches ? projection(prior) : null);
      const kind =
        receipt?.kind ||
        (knownBase && p.baseHashes[id] === null
          ? 'create'
          : before && saved
            ? sameContent(prior, saved)
              ? 'evidence'
              : 'update'
            : 'unknown');
      const reasons = history.flatMap(q =>
        (q.findings || [])
          .filter(
            f =>
              f.severity === 'blocking' &&
              (f.recordIds?.includes(id) ||
                (!f.recordIds?.length && f.proposalIds?.includes(change.proposalId)))
          )
          .map(f => f.description)
      );
      const item = {
        id,
        proposalId: change.proposalId,
        name: saved?.name || before?.name || id,
        kind,
        before,
        after: projection(saved),
        reason: receipt?.reason || p?.reason,
        issues: [...new Set(reasons)],
        state: change.state,
      };
      if (!found.has(id) || change.state === 'adopted' || found.get(id).state !== 'adopted')
        found.set(id, item);
    }
  }
  return [...found.values(), ...(run.skippedItems || [])];
}
export const recordSnapshot = projection;
function compactSources(versions) {
  return (versions || []).map(v => ({
    id: v.id || v.sourceId,
    snapshotId: v.snapshotId,
    title: v.title,
    kind: v.kind,
  }));
}
const statusName = {
  queued: '排队中',
  reading: '读取资料',
  running: '执行中',
  waiting: '已暂停',
  completed: '已完成',
  failed: '执行失败',
  partial: '部分完成',
  stopped: '已停止',
  interrupted: '已中断',
};
function status(run) {
  if (
    ['queued', 'running', 'reading', 'waiting', 'interrupted', 'failed', 'stopped'].includes(
      run.status
    )
  )
    return run.qualityReview?.verdict === 'running' ? '独立审查中' : statusName[run.status];
  if (run.phase === '审查通过，已发布') return '已发布';
  if (
    run.reviewCheckpoint ||
    (run.repairRound >= 2 &&
      ['needs_human', 'changes_requested'].includes(run.qualityReview?.verdict))
  )
    return '三轮审查结束';
  return verdictName[run.qualityReview?.verdict] || statusName[run.status] || '部分完成';
}
function groupKey(row) {
  if (row.groupId) return row.groupId;
  // Legacy library batch imports used one request namespace and a 24-digit material-set hash.
  const batch = /^(.+-lib-\d{8})-[a-f0-9]{24}$/.exec(row.requestKey || '');
  if (batch) return batch[1];
  return null;
}
function model(run, usage) {
  const calls = callRecords(run, usage),
    sources = compactSources(run.sourceVersions),
    rounds = [...new Set(calls.map(c => c.round).filter(Boolean))];
  const roundCount = Math.max(completedReviews(run).length, ...rounds, 0);
  return {
    id: run.id,
    title: run.title || taskName[run.taskType] || '本体任务',
    sources,
    status: status(run),
    createdAt: run.createdAt,
    agent: run.agentName || run.definition?.name,
    group: groupKey(run),
    reviewer: calls.some(c => c.stage === 'review'),
    roundCount,
    totals: meters(usage.totals),
    partial: usage.partial || calls.some(c => c.tokens == null),
    calls,
  };
}
export function detailHistory(repo, run, summary) {
  const result = model(
    { ...run, agentName: run.definition?.name || run.agentName, phase: summary.phase },
    summary.tokenUsage
  );
  const events = repo.db
    .prepare(
      `SELECT type,text,created_at AS createdAt,
        json_extract(payload,'$.threadId') AS threadId,
        json_extract(payload,'$.turnId') AS turnId,
        CASE WHEN type='tool' THEN payload END AS toolPayload
        FROM agent_run_events WHERE run_id=?
        AND type IN ('prompt','tool','message','instruction','system','retry','interrupted','error','stopped','continued')
        ORDER BY id`
    )
    .all(run.id);
  result.unassigned = assignMessages(result.calls, events);
  for (const c of result.calls) {
    if (c.review)
      c.review = {
        verdict: c.review.verdict,
        summary: c.review.summary,
        findings: (c.review.findings || []).map(f => ({
          description: f.description,
          severity: f.severity,
        })),
      };
    if (c.stage !== 'review') c.result = c.messages.filter(m => m.type === 'message').at(-1)?.text;
  }
  result.items = activityItems(repo, run, summary.changes);
  result.result = run.summary;
  return result;
}
export { detailHistory as buildRunHistory };

const batchAgentIds = {
  prep: 'ontology-coordinator',
  light: 'light-verifier',
  execute: 'ontology-manager',
  review: 'independent-reviewer',
  wrap: 'ontology-coordinator',
};
const batchAgentNames = {
  'ontology-coordinator': '本体统筹 Agent',
  'light-verifier': '轻量核对 Agent',
  'ontology-manager': '本体管理 Agent',
  'independent-reviewer': '独立审查员',
};
const segmentClass = {
  prep: 'is-commander',
  light: 'is-light',
  execute: 'is-execute',
  review: 'is-review',
  wrap: 'is-commander',
};
const byStart = (a, b) => (a.start ?? -Infinity) - (b.start ?? -Infinity);
const callDuration = call => call.duration ?? call.durationMs ?? elapsed(call.start, call.end);
const callSummary = call => call?.review?.summary || call?.summary || call?.result || '';
const callThread = call => call.thread ?? call.threadId;
function timeRange(start, end) {
  const from = stamp(start);
  const to = stamp(end);
  if (end == null || from.slice(0, 10) === to.slice(0, 10))
    return stamp(start, true) + ' – ' + stamp(end, true);
  return from + ' – ' + to;
}

function sumRecorded(values) {
  const known = values.filter(Number.isFinite);
  return known.length ? known.reduce((sum, value) => sum + value, 0) : null;
}

function batchCall(calls, agentId, model, effort) {
  const last = calls.at(-1);
  if (!last) return null;
  const threadId = callThread(last);
  // Several model turns can belong to one Codex session. Earlier sessions remain
  // addressable by their recorded calls on the row and on the timeline.
  const session = threadId ? calls.filter(c => callThread(c) === threadId) : [last];
  const start = session.find(c => c.start != null)?.start ?? null;
  const end = last.end ?? null;
  const durationMs = sumRecorded(session.map(callDuration));
  const tokens = Object.fromEntries(
    Object.entries({ total: 'tokens', input: 'input', cached: 'cached', output: 'output' }).map(
      ([key, field]) => [key, sumRecorded(session.map(c => c[field]))]
    )
  );
  return {
    ...last,
    agentId,
    threadId,
    model,
    effort,
    start,
    end,
    timeRange: timeRange(start, end),
    durationMs,
    duration: durationMs,
    tokens,
    messages: session.flatMap(c => c.messages || []),
    turns: session.flatMap(c => c.turns || []).sort((a, b) => ms(a.createdAt) - ms(b.createdAt)),
  };
}

function batchStepStatus(run, kind, call, hasReview) {
  if (kind === 'review') {
    const verdict = call?.review?.verdict;
    if (verdict === 'error') return 'failed';
    if (verdict && verdict !== 'running') return 'completed';
    if (['stopped', 'failed', 'interrupted'].includes(run.status)) return run.status;
    if (verdict === 'running') return 'running';
    return (
      call?.outcome || (call?.end == null && run.status === 'running' ? 'running' : 'completed')
    );
  }
  if (kind === 'execute' && hasReview && call?.outcome !== 'running') {
    return call?.outcome || 'completed';
  }
  return run.status || call?.outcome || 'pending';
}

function batchRow(runId, entry, kind, calls, details = {}, summary) {
  const { run = {}, history = {} } = entry || {};
  const sortedCalls = calls.slice().sort(byStart);
  const last = sortedCalls.at(-1);
  const agentId = batchAgentIds[kind];
  const config = runModel(run, kind);
  const model =
    last?.model ||
    (kind === 'review' ? run.qualityReview?.model : run.model) ||
    config?.model ||
    null;
  const effort =
    last?.effort ||
    (kind === 'review' ? run.qualityReview?.effort : run.effort) ||
    config?.effort ||
    null;
  const call = batchCall(sortedCalls, agentId, model, effort);
  const status = batchStepStatus(
    run,
    kind,
    call,
    history.calls?.some(c => c.stage === 'review')
  );
  return {
    row: {
      runId: runId ?? null,
      agentId,
      model,
      effort,
      status,
      summary:
        summary ||
        callSummary(last) ||
        (kind !== 'review' ? history.result || run.summary : '') ||
        '',
      durationMs: call?.durationMs ?? null,
      tokens: call?.tokens.total ?? null,
      call,
      calls: sortedCalls,
      ...details,
    },
    config,
    kind,
  };
}

const batchVerbs = { create: '新建', update: '更新', evidence: '补证', skip: '跳过' };
const batchRecordStates = {
  adopted: '已发布',
  accepted: '已发布',
  pending: '尚未发布',
  dismissed: '未采纳',
  superseded: '已由后续建议替代',
  skipped: '已跳过',
};
const batchRecords = records =>
  (records || []).map(record => ({
    ...record,
    verb: record.verb || batchVerbs[record.kind] || '处理方式未记录',
    state: batchRecordStates[record.state] || record.state || '状态未记录',
  }));

function step2Lane(runId, laneIndex, entry) {
  const { run = {}, history = {} } = entry || {};
  const kind = laneIndex === 0 ? 'light' : 'execute';
  const sources = run.sourceVersions || history.sources || [];
  const records = batchRecords(run.records || history.items);
  const title = run.title || history.title || sources[0]?.title || runId;
  const version =
    run.version ||
    sources
      .map(s => s.versionLabel || s.version)
      .filter(Boolean)
      .join(' + ') ||
    null;
  const sorted = (history.calls || []).slice().sort(byStart);
  const segments = [];
  for (const call of sorted) {
    const segKind = call.stage === 'review' ? 'review' : kind;
    const prev = segments.at(-1);
    if (prev && prev.kind === segKind) prev.calls.push(call);
    else segments.push({ kind: segKind, calls: [call] });
  }
  const hasMultiRound =
    segments.filter(s => s.kind !== 'review').length > 1 ||
    segments.filter(s => s.kind === 'review').length > 1;
  const rows = [];
  if (!hasMultiRound) {
    rows.push(
      batchRow(
        runId,
        entry,
        kind,
        sorted.filter(c => c.stage !== 'review'),
        {
          key: runId + ':exec',
          laneIndex,
          kind,
          badge: kind === 'light' ? '轻量核对' : `#${laneIndex} 提炼`,
          title,
          version,
          ...(kind === 'execute' && {
            channel: run.channel ?? null,
            contextItems: run.contextItems || [],
          }),
          diffPreview: run.diffPreview ?? null,
          records,
        }
      )
    );
    const reviews = sorted.filter(c => c.stage === 'review');
    if (reviews.length) {
      rows.push(
        batchRow(runId, entry, 'review', reviews, {
          key: runId + ':review',
          laneIndex,
          kind: 'review',
          badge: `#${laneIndex} 审查`,
          title,
          version,
          records: run.reviewRecords ? batchRecords(run.reviewRecords) : records,
        })
      );
    }
    return { id: runId, laneIndex, kind, title, rows };
  }
  let execRound = 0;
  let reviewRound = 0;
  for (const [index, segment] of segments.entries()) {
    const isLast = index === segments.length - 1;
    const isReview = segment.kind === 'review';
    const round = isReview ? ++reviewRound : ++execRound;
    const key =
      round === 1
        ? `${runId}:${isReview ? 'review' : 'exec'}`
        : `${runId}:${isReview ? 'review' : 'exec'}:${round}`;
    const badge = isReview
      ? `#${laneIndex} ${round === 1 ? '审查' : '复审'} · 第 ${round} 轮`
      : kind === 'light'
        ? `轻量核对 · 第 ${round} 轮`
        : `#${laneIndex} ${round === 1 ? '提炼' : '返工'} · 第 ${round} 轮`;
    const built = batchRow(runId, entry, segment.kind, segment.calls, {
      key,
      laneIndex,
      round,
      kind: segment.kind,
      badge,
      title,
      version,
      ...(segment.kind === 'execute' && {
        channel: run.channel ?? null,
        contextItems: run.contextItems || [],
      }),
      ...(!isReview && { diffPreview: run.diffPreview ?? null }),
      records: isReview && run.reviewRecords ? batchRecords(run.reviewRecords) : records,
    });
    if (!isLast && built.row.status === 'running') built.row.status = 'completed';
    rows.push(built);
  }
  return { id: runId, laneIndex, kind, title, rows };
}

const marks = [0, 0.25, 0.5, 0.75, 1];
function foldedTick(ms) {
  const seconds = Math.round(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  return [Math.floor(minutes / 60), minutes % 60, seconds % 60]
    .slice(minutes >= 60 ? 0 : 1)
    .map(part => String(part).padStart(2, '0'))
    .join(':');
}

// The sweep records elapsed active time at every call boundary. Each positive
// interval contributes once, even when several Agents are running concurrently.
function timelineIntervals(calls) {
  const deltas = new Map();
  for (const { start, end } of calls) {
    deltas.set(start, (deltas.get(start) || 0) + 1);
    deltas.set(end, (deltas.get(end) || 0) - 1);
  }
  const points = [...deltas.keys()].sort((a, b) => a - b);
  const firstStart = points[0] ?? null;
  const lastEnd = points.at(-1) ?? null;
  const totalWallMs = elapsed(firstStart, lastEnd);
  const folded = new Map();
  const waitGaps = [];
  const overlapRanges = [];
  let activeMs = 0;
  let maxConcurrency = 0;
  let running = 0;
  let previous = firstStart;
  for (const point of points) {
    if (point > previous) {
      maxConcurrency = Math.max(maxConcurrency, running);
      if (running > 0) activeMs += point - previous;
      else {
        const gap = waitGaps.at(-1);
        if (gap?.end === previous) gap.end = point;
        else waitGaps.push({ start: previous, end: point });
      }
      if (running > 1) {
        const overlap = overlapRanges.at(-1);
        if (overlap?.end === previous && overlap.concurrency === running) overlap.end = point;
        else overlapRanges.push({ start: previous, end: point, concurrency: running });
      }
    }
    folded.set(point, activeMs);
    running += deltas.get(point);
    previous = point;
  }
  return {
    firstStart,
    lastEnd,
    totalWallMs,
    activeMs,
    waitGaps,
    maxConcurrency,
    overlapRanges,
    folded,
  };
}

function batchTimeline(batch, prep, lanes, wrap, overview = null) {
  const laneCalls = lanes.flatMap(lane => lane.rows.flatMap(step => step.row.calls));
  const overviewCalls = overview ? overview.rows.flatMap(step => step.row.calls) : [];
  const calls = [
    ...(prep?.row.calls || []),
    ...laneCalls,
    ...(wrap?.row.calls || []),
    ...overviewCalls,
  ];
  const known = calls.filter(completeInterval);
  const {
    firstStart,
    lastEnd,
    totalWallMs,
    activeMs,
    waitGaps,
    maxConcurrency,
    overlapRanges,
    folded,
  } = timelineIntervals(known);
  const partial = known.length !== calls.length;
  const wallPct = time => (totalWallMs ? ((time - firstStart) / totalWallMs) * 100 : 0);
  const foldedPct = time => (activeMs ? (folded.get(time) / activeMs) * 100 : 0);
  const step2 = laneCalls.filter(completeInterval);
  const spanStart = step2.reduce((start, call) => Math.min(start, call.start), Infinity);
  const spanEnd = step2.reduce((end, call) => Math.max(end, call.end), -Infinity);
  function span(position) {
    if (
      !step2.length ||
      batch.concurrencyMode === 'single' ||
      !(batch.concurrency > 1 || lanes.length > 1)
    )
      return null;
    const leftPct = position(spanStart);
    return { start: spanStart, end: spanEnd, leftPct, widthPct: position(spanEnd) - leftPct };
  }
  function segments(step, position) {
    if (!step) return [];
    const { row, kind, config } = step;
    const title = row.badge
      ? row.badge + ' · ' + row.title
      : kind === 'prep'
        ? '步骤 1 · 准备工作'
        : '步骤 3 · 结果汇总';
    return row.calls.filter(completeInterval).map(call => {
      const l = position(call.start);
      const inCurrentSession = callThread(call)
        ? callThread(call) === row.call.threadId
        : call.key === row.call.key;
      return {
        l,
        w: position(call.end) - l,
        cls:
          call.outcome === 'stopped'
            ? 'is-stopped'
            : call.outcome === 'running'
              ? 'is-running'
              : segmentClass[kind],
        title,
        agentId: row.agentId,
        model: call.model || (inCurrentSession ? row.model : config?.model) || null,
        effort: call.effort || (inCurrentSession ? row.effort : config?.effort) || null,
        timeRange: timeRange(call.start, call.end),
        durationMs: callDuration(call),
        tokens: call.tokens ?? null,
        summary: callSummary(call) || (inCurrentSession ? row.summary : ''),
        runKey: row.key || kind,
        callKey: call.key,
      };
    });
  }
  const overlapSummary =
    maxConcurrency > 1
      ? `${partial ? '已记录' : ''}最大并发 ${maxConcurrency} 个 Agent · 并发重叠 ${overlapRanges.map(r => timeRange(r.start, r.end)).join('、')}`
      : partial || !maxConcurrency
        ? '并行情况未知'
        : '单一队列顺序执行（并发数：1）';
  return {
    firstStart,
    lastEnd,
    totalWallMs,
    activeMs: firstStart == null ? null : activeMs,
    waitMs: totalWallMs == null ? null : totalWallMs - activeMs,
    waitGaps,
    partial,
    parallelSpan: span(wallPct),
    foldedParallelSpan: span(foldedPct),
    wallTicks: marks.map(f =>
      stamp(firstStart == null ? null : firstStart + totalWallMs * f, true)
    ),
    foldedTicks: marks.map(f => (firstStart == null ? '未记录' : foldedTick(activeMs * f))),
    maxConcurrency: maxConcurrency || null,
    overlapRanges,
    overlapSummary,
    prepSegs: segments(prep, wallPct),
    foldedPrepSegs: segments(prep, foldedPct),
    lanes: lanes.map(({ rows, ...lane }) => ({
      ...lane,
      segs: rows.flatMap(step => segments(step, wallPct)).sort((a, b) => a.l - b.l),
      foldedSegs: rows.flatMap(step => segments(step, foldedPct)).sort((a, b) => a.l - b.l),
    })),
    wrapSegs: segments(wrap, wallPct),
    foldedWrapSegs: segments(wrap, foldedPct),
    ...(overview && {
      overviewSegs: overview.rows
        .flatMap(step => segments(step, wallPct))
        .sort((a, b) => a.l - b.l),
      foldedOverviewSegs: overview.rows
        .flatMap(step => segments(step, foldedPct))
        .sort((a, b) => a.l - b.l),
    }),
  };
}

function incompleteBatchTasks(batch, histories) {
  if (batch.status !== 'partial') return [];
  // Inspect all non-escalated runs across each lane rather than only currentRunId.
  const escalated = new Set((batch.lanes || []).flatMap(lane => lane.escalatedRunIds || []));
  const lightSet = new Set(batch.lightRunIds || []);
  const laneIds = batch.lanes
    ? batch.lanes.flatMap(lane => {
        const ids = lane.runIds?.length
          ? lane.runIds
          : lane.currentRunId
            ? [lane.currentRunId]
            : [];
        return ids.filter(
          id =>
            !escalated.has(id) && !(lightSet.has(id) && ids.length > 1 && id !== lane.currentRunId)
        );
      })
    : [...(batch.laneRunIds || []), ...(batch.lightRunIds || [])];
  const tasks = [];
  for (const runId of new Set([batch.prepRunId, ...laneIds, batch.wrapRunId].filter(Boolean))) {
    const { run, history } = histories.get(runId) || {};
    if (
      !['partial', 'failed', 'stopped', 'cancelled', 'interrupted', 'waiting'].includes(run?.status)
    )
      continue;
    tasks.push({
      runId,
      title: run.title || history?.title || '任务',
      taskType: run.batchStage || run.taskType || null,
      status: run.status,
      phase: run.phase || '',
      summary: run.error || run.qualityReview?.summary || run.summary || '',
      gaps: (run.gaps || [])
        .map(gap => (typeof gap === 'string' ? gap : gap?.description || gap?.reason))
        .filter(Boolean),
    });
  }
  return tasks;
}

export function buildBatchHistoryView(batch, runHistoriesMap, agentsById = {}) {
  const {
    id,
    title,
    ontologyId,
    triggerType,
    triggerLabel,
    syncRunId,
    status,
    concurrency,
    concurrencyMode,
    createdAt,
    updatedAt,
    prepRunId,
    wrapRunId,
  } = batch;
  const prepEntry = runHistoriesMap.get(prepRunId);
  const wrapEntry = runHistoriesMap.get(wrapRunId);
  const prepSummary =
    typeof batch.prepSummary === 'string' ? batch.prepSummary : batch.prepSummary?.summary;
  const wrapSummary =
    typeof batch.wrapSummary === 'string' ? batch.wrapSummary : batch.wrapSummary?.summary;
  const prep = prepRunId
    ? batchRow(
        prepRunId,
        prepEntry,
        'prep',
        prepEntry?.history?.calls || [],
        {
          decisions: batch.prepSummary?.decisions || prepEntry?.run?.decisions || [],
        },
        prepSummary
      )
    : null;
  const coordinated =
    batch.coordinatorEnabled ??
    Boolean(prepRunId || (concurrencyMode !== 'single' && concurrency > 1));
  const wrap =
    wrapRunId || coordinated
      ? batchRow(
          wrapRunId,
          wrapEntry,
          'wrap',
          wrapEntry?.history?.calls || [],
          {
            summaryItems: batch.wrapSummary?.summaryItems || wrapEntry?.run?.summaryItems || [],
          },
          wrapSummary
        )
      : null;
  const lightIds = new Set(batch.lightRunIds || []);
  const laneIds = [...new Set(batch.laneRunIds || [])].filter(runId => !lightIds.has(runId));
  const lanes = [
    ...[...lightIds].map(runId => step2Lane(runId, 0, runHistoriesMap.get(runId))),
    ...laneIds.map((runId, index) => step2Lane(runId, index + 1, runHistoriesMap.get(runId))),
  ];
  const overviewRunId = batch.overviewRunId || null;
  const overviewEntry = overviewRunId ? runHistoriesMap.get(overviewRunId) : null;
  const overview =
    overviewRunId || batch.updateOverview
      ? (() => {
          if (!overviewRunId) {
            const pendingRow = batchRow(null, null, 'execute', [], {
              key: 'overview',
              kind: 'overview',
              badge: wrap ? '步骤 4' : '步骤 3',
              title: '综述更新',
            });
            pendingRow.row.status = ['completed', 'partial'].includes(status)
              ? 'completed'
              : ['stopped', 'cancelled', 'failed'].includes(status)
                ? 'cancelled'
                : 'pending';
            pendingRow.row.summary =
              pendingRow.row.status === 'completed'
                ? '本批无新增已发布知识，无需重写综述'
                : '待提炼与发布完成后触发';
            return { rows: [pendingRow] };
          }
          const built = step2Lane(overviewRunId, 0, overviewEntry);
          const ovRows = built.rows.map((step, idx) => ({
            ...step,
            kind: step.kind === 'review' ? 'review' : 'execute',
            row: {
              ...step.row,
              agentId: step.row.kind === 'review' ? 'independent-reviewer' : 'ontology-manager',
              kind: step.row.kind === 'review' ? 'review' : 'execute',
              key: idx === 0 ? 'overview' : `overview:${idx + 1}`,
              badge:
                built.rows.length === 1
                  ? wrap
                    ? '步骤 4'
                    : '步骤 3'
                  : `${wrap ? '步骤 4' : '步骤 3'} · ${step.row.kind === 'review' ? '综述审查' : idx === 0 ? '综述更新' : '综述返工'}`,
              title: '综述更新',
            },
          }));
          return { rows: ovRows };
        })()
      : null;
  const steps = {
    prep: prep?.row ?? null,
    step2Runs: lanes.flatMap(lane => lane.rows.map(({ row }) => row)),
    wrap: wrap?.row ?? null,
    ...(overview && { overview: overview.rows.map(({ row }) => row) }),
  };
  const participants = new Map();
  for (const row of [steps.prep, ...steps.step2Runs, steps.wrap, ...(steps.overview || [])].filter(
    Boolean
  )) {
    const prior = participants.get(row.agentId);
    if (prior?.call && (!row.call || byStart(row.calls.at(-1), prior.calls.at(-1)) < 0)) continue;
    participants.set(row.agentId, row);
  }
  const agentIds = [...participants.values()].map(row => ({
    id: row.agentId,
    name: agentsById[row.agentId]?.name || row.call?.actor || batchAgentNames[row.agentId],
    model: row.model,
    effort: row.effort,
  }));
  const runIds = new Set(
    [prepRunId, ...lightIds, ...laneIds, wrapRunId, overviewRunId].filter(Boolean)
  );
  const totalTokens = sumRecorded(
    [...runIds].map(runId => {
      const history = runHistoriesMap.get(runId)?.history;
      return history?.totals?.tokens ?? sumRecorded((history?.calls || []).map(c => c.tokens));
    })
  );
  const timeline = batchTimeline(batch, prep, lanes, wrap, overview);
  const sourcesByKey = new Map();
  const aggregatedItems = [];
  const seenItemKeys = new Set();
  const unarchivedNotes = [];
  const seenNotes = new Set();
  for (const runId of [...lightIds, ...laneIds]) {
    const entry = runHistoriesMap.get(runId);
    const run = entry?.run;
    const history = entry?.history;
    for (const s of history?.sources || run?.sourceVersions || []) {
      const sid = s?.id || s?.sourceId;
      if (!sid) continue;
      const key = sid + ':' + (s.snapshotId || '');
      if (!sourcesByKey.has(key))
        sourcesByKey.set(key, {
          id: sid,
          snapshotId: s.snapshotId || '',
          title: s.title || sid,
          kind: s.kind || '',
        });
    }
    for (const it of history?.items || []) {
      const itemKey = (it.proposalId || runId) + ':' + (it.id || it.name);
      if (seenItemKeys.has(itemKey)) continue;
      seenItemKeys.add(itemKey);
      aggregatedItems.push({ ...it, runId });
    }
    for (const gap of run?.gaps || []) {
      const text = typeof gap === 'string' ? gap : gap?.description || gap?.reason || '';
      if (text && !seenNotes.has(text)) {
        seenNotes.add(text);
        unarchivedNotes.push(text);
      }
    }
  }
  return {
    id,
    title,
    ontologyId,
    triggerType,
    triggerLabel,
    syncRunId,
    status,
    concurrency,
    concurrencyMode,
    createdAt,
    durationMs: elapsed(validTime(createdAt), validTime(updatedAt)) ?? timeline.totalWallMs,
    totalTokens,
    agentIds,
    sources: [...sourcesByKey.values()],
    items: aggregatedItems,
    unarchivedNotes,
    incompleteTasks: incompleteBatchTasks(batch, runHistoriesMap),
    steps,
    timeline,
  };
}

// Project only display fields: one index row must never copy material contents, review packets or prompts.
export function historyIndex(repo, ontologyId) {
  const columns = [
    'title',
    'taskType',
    'phase',
    'repairRound',
    'groupId',
    'threadId',
    'model',
    'usage',
    'priorExecutions',
  ];
  const qr = prefix =>
    `json_object('verdict',json_extract(${prefix},'$.verdict'),'threadId',json_extract(${prefix},'$.threadId'),'startedAt',json_extract(${prefix},'$.startedAt'),'completedAt',json_extract(${prefix},'$.completedAt'),'model',json_extract(${prefix},'$.model'),'usage',json_extract(${prefix},'$.usage'))`;
  const rows = repo.db
    .prepare(
      `SELECT id,status,created_at AS createdAt,request_key AS requestKey,
    ${columns.map(k => "json_extract(payload,'$." + k + "') AS " + k).join(',')},
    json_extract(payload,'$.definition.name') agentName,
    (SELECT json_group_array(json_object('id',s.value->>'$.id','snapshotId',s.value->>'$.snapshotId','title',s.value->>'$.title','kind',s.value->>'$.kind')) FROM json_each(payload,'$.sourceVersions') s) sources,
    (SELECT json_group_array(${qr('q.value')}) FROM json_each(payload,'$.reviewHistory') q) reviews,
    ${qr("payload->'$.qualityReview'")} review
    FROM agent_runs WHERE ontology=? AND json_extract(payload,'$.archivedAt') IS NULL ORDER BY created_at,id`
    )
    .all(ontologyId);
  const counts = new Map();
  const entries = rows.map(row => {
    const run = {
      ...row,
      sourceVersions: JSON.parse(row.sources),
      reviewHistory: JSON.parse(row.reviews),
      qualityReview: JSON.parse(row.review),
      priorExecutions: JSON.parse(row.priorExecutions || '[]'),
      usage: JSON.parse(row.usage || 'null'),
    };
    const m = model(run, repo.tokens.summary(run)),
      first = m.sources[0];
    if (m.group && /^.+-lib-\d{8}$/.test(m.group)) {
      const kind =
          first?.kind === 'chat' ? '群聊' : first?.kind === 'meeting' ? '会议纪要' : '文档',
        key = m.group + '/' + kind;
      counts.set(key, (counts.get(key) || 0) + 1);
      m.title = kind + '第 ' + counts.get(key) + ' 批';
    } else if (first?.title) m.title = first.title + ' · ' + m.title;
    if (run.qualityReview?.verdict === 'passed') {
      const raw = repo.db
        .prepare("SELECT json_extract(payload,'$.changes') AS changes FROM agent_runs WHERE id=?")
        .get(row.id);
      const states = publishedRunChanges(repo.db, { changes: JSON.parse(raw.changes || '[]') });
      if (states.some(c => c.state === 'adopted') && !states.some(c => c.state === 'pending'))
        m.status = '已发布';
    }
    if (!m.sources.length && run.taskType !== 'overview') {
      const sourceIds = repo.db
        .prepare("SELECT json_extract(payload,'$.sourceIds') ids FROM agent_runs WHERE id=?")
        .get(row.id);
      m.sources = JSON.parse(sourceIds.ids || '[]').map(id => ({
        id,
        title: repo.store?.getSource?.(id, ontologyId)?.title || id,
      }));
    }
    m.durationMs = sumRecorded(m.calls.map(callDuration));
    m.calls = m.calls.map(({ stage, start, end }) => ({ stage, start, end }));
    return m;
  });
  for (const replay of repo.listReplays(ontologyId)) {
    const m = replayHistory(repo.getReplay(replay.id));
    m.durationMs = sumRecorded(m.calls.map(callDuration));
    m.calls = m.calls.map(({ stage, start, end }) => ({ stage, start, end }));
    delete m.result;
    entries.push(m);
  }
  return entries.sort((a, b) => ms(b.createdAt) - ms(a.createdAt) || b.id.localeCompare(a.id));
}
export function replayHistory(row) {
  const calls = [];
  let phase = '',
    thread = '',
    modelName = '',
    round = 1,
    lastReview = false;
  for (const line of row.body.split('\n')) {
    const head = /^## (知识提炼|综述整理|返工|独立审查|执行) · (.+)$/.exec(line);
    if (head) {
      phase = head[1];
      modelName = head[2];
      thread = '';
      if (lastReview && phase !== '独立审查') round++;
      lastReview = phase === '独立审查';
      continue;
    }
    const sid = /^会话编号 `([\w-]+)`/.exec(line);
    if (sid) {
      thread = sid[1];
      continue;
    }
    const match =
      /^- 第 \d+ 个模型回合 · (\d{4}-\d\d-\d\d \d\d:\d\d:\d\d) · ([\d.]+) 秒 · ([\d,]+) token（输入 ([\d,]+)，其中缓存 ([\d,]+)，输出 ([\d,]+)）/.exec(
        line
      );
    if (!match || !thread) continue;
    const start = validTime(match[1].replace(' ', 'T') + '+08:00'),
      duration = Number(match[2]) * 1000,
      number = i => Number(match[i].replaceAll(',', ''));
    calls.push({
      key: String(calls.length),
      round,
      phase,
      stage: lastReview ? 'review' : phase === '返工' ? 'repair' : 'execute',
      actor: lastReview ? '独立审查员' : '本体管理 Agent',
      model: modelName,
      thread,
      start,
      end: start + duration,
      duration,
      tokens: number(3),
      input: number(4),
      cached: number(5),
      output: number(6),
      messages: [],
    });
  }
  for (const section of row.body.split(/^## /m).slice(1)) {
    const sid = /^会话编号 `([\w-]+)`/m.exec(section)?.[1],
      group = calls.filter(c => c.thread === sid);
    if (!group.length) continue;
    const q = /^审查结果 · (.+)\n+([\s\S]*?)(?=\n### |$)/m.exec(section);
    if (q)
      for (const c of group)
        c.review = {
          verdict:
            {
              通过: 'passed',
              需修改: 'changes_requested',
              需人工判断: 'needs_human',
              未完成: 'error',
            }[q[1]] || q[1],
          summary: q[2].trim(),
          findings: [],
        };
    const body = section.split('### 执行消息')[1] || '';
    const dates = [...body.matchAll(/^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)\s*$/gm)];
    for (const [i, m] of dates.entries()) {
      const at = Date.parse(m[1].replace(' ', 'T') + '+08:00'),
        text = body.slice(m.index + m[0].length, dates[i + 1]?.index).trim();
      const match = group.filter(c => c.start <= at && at <= c.end + 1000),
        call = match.length === 1 ? match[0] : group.length === 1 ? group[0] : null;
      if (call && text) call.messages.push({ type: 'message', createdAt: at, text });
    }
    for (const c of group) if (c.stage !== 'review') c.result = c.messages.at(-1)?.text;
  }
  const sums = Object.fromEntries(
    ['tokens', 'input', 'cached', 'output'].map(k => [
      k,
      calls.length ? calls.reduce((s, c) => s + c[k], 0) : null,
    ])
  );
  return {
    id: row.id,
    title: row.title,
    sources: [],
    replay: true,
    status: '隔离回放',
    createdAt: row.createdAt,
    agent: calls.some(c => c.stage !== 'review') ? '本体管理 Agent' : null,
    reviewer: calls.some(c => c.stage === 'review'),
    group: null,
    roundCount: calls.length ? round : 0,
    totals: sums,
    partial: !calls.length,
    calls,
    result: row.body.split('\n## ')[0],
    items: [],
  };
}
