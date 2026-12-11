import { executeCodexTurn } from '../../clients/codex-client.mjs';

import { completedReviews } from './agent-review-flow.mjs';

const fields = [
  'totalTokens',
  'inputTokens',
  'cachedInputTokens',
  'outputTokens',
  'reasoningOutputTokens',
  'cacheWriteInputTokens',
];
function counters(value) {
  const counts = Object.fromEntries(
    fields
      .filter(key => Number.isSafeInteger(value?.[key]) && value[key] >= 0)
      .map(key => [key, value[key]])
  );
  return Object.keys(counts).length ? counts : null;
}
function difference(value, baseline) {
  if (!value || !baseline) return null;
  return counters(
    Object.fromEntries(
      fields.map(key => [
        key,
        Number.isSafeInteger(baseline[key]) ? value[key] - baseline[key] : null,
      ])
    )
  );
}
const zero = Object.fromEntries(fields.map(key => [key, 0]));

export class TokenLedger {
  constructor(db) {
    this.db = db;
    db.exec(`CREATE TABLE IF NOT EXISTS agent_usage_turns(
      run_id TEXT NOT NULL,thread_id TEXT NOT NULL,turn_id TEXT NOT NULL,attempt INTEGER NOT NULL,
      stage TEXT NOT NULL,model TEXT,started_at TEXT NOT NULL,ended_at TEXT,baseline TEXT,reported TEXT,
      history INTEGER NOT NULL,PRIMARY KEY(run_id,thread_id,turn_id));
      CREATE TABLE IF NOT EXISTS agent_usage_reports(
        run_id TEXT NOT NULL,thread_id TEXT NOT NULL,turn_id TEXT NOT NULL,cumulative INTEGER NOT NULL,
        reported_at TEXT NOT NULL,usage TEXT NOT NULL,PRIMARY KEY(run_id,thread_id,turn_id,cumulative));
      CREATE INDEX IF NOT EXISTS agent_usage_turns_window ON agent_usage_turns(started_at,ended_at,run_id,stage)`);
    if (
      !db
        .prepare('PRAGMA table_info(agent_usage_turns)')
        .all()
        .some(col => col.name === 'outcome')
    )
      db.exec('ALTER TABLE agent_usage_turns ADD COLUMN outcome TEXT');
  }
  start(run, connection, turnId, stage) {
    if (!turnId) return;
    const prev = this.db
      .prepare(
        'SELECT reported FROM agent_usage_turns WHERE run_id=? AND thread_id=? ORDER BY rowid DESC LIMIT 1'
      )
      .get(run.id, connection.threadId);
    const resumed = stage !== 'review' && run.threadId === connection.threadId;
    // A thread snapshot counts all earlier turns, including model calls inside the same turn.
    const baseline = prev ? JSON.parse(prev.reported) : resumed ? counters(run.usage?.total) : zero;
    this.db
      .prepare(
        'INSERT OR IGNORE INTO agent_usage_turns(run_id,thread_id,turn_id,attempt,stage,model,started_at,ended_at,baseline,reported,history) VALUES(?,?,?,?,?,?,?,NULL,?,NULL,?)'
      )
      .run(
        run.id,
        connection.threadId,
        turnId,
        run.attempt || 1,
        stage,
        connection.model || null,
        new Date().toISOString(),
        JSON.stringify(baseline),
        !prev && resumed ? 1 : 0
      );
  }
  observe(runId, threadId, turnId, usage) {
    const value = counters(usage?.total);
    if (!value) return;
    const previous = this.db
      .prepare(
        'SELECT reported FROM agent_usage_turns WHERE run_id=? AND thread_id=? AND turn_id=?'
      )
      .get(runId, threadId, turnId);
    if (!previous) return;
    const lastRecorded = JSON.parse(previous.reported);
    if (
      lastRecorded?.totalTokens != null &&
      value.totalTokens != null &&
      value.totalTokens < lastRecorded.totalTokens
    )
      return;
    const tick = counters(usage.last);
    this.db.exec('SAVEPOINT record_usage');
    try {
      this.db
        .prepare(
          'UPDATE agent_usage_turns SET reported=? WHERE run_id=? AND thread_id=? AND turn_id=?'
        )
        .run(JSON.stringify(value), runId, threadId, turnId);
      if (tick && value.totalTokens != null)
        this.db
          .prepare('INSERT OR IGNORE INTO agent_usage_reports VALUES(?,?,?,?,?,?)')
          .run(
            runId,
            threadId,
            turnId,
            value.totalTokens,
            new Date().toISOString(),
            JSON.stringify(tick)
          );
      this.db.exec('RELEASE record_usage');
    } catch (error) {
      this.db.exec('ROLLBACK TO record_usage; RELEASE record_usage');
      throw error;
    }
  }
  summary(run, { includeReports = false } = {}) {
    const rows = this.db
      .prepare('SELECT * FROM agent_usage_turns WHERE run_id=? ORDER BY rowid')
      .all(run.id);
    return this.summaryFromRows(run, rows, { includeReports });
  }
  summariesByRunIds(runs) {
    const result = new Map();
    const list = (runs || []).filter(Boolean);
    if (!list.length) return result;
    const rowsByRunId = new Map();
    const uniqueIds = [...new Set(list.map(r => r.id).filter(Boolean))];
    const chunkSize = 400;
    for (let i = 0; i < uniqueIds.length; i += chunkSize) {
      const chunk = uniqueIds.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = this.db
        .prepare(`SELECT * FROM agent_usage_turns WHERE run_id IN (${placeholders}) ORDER BY rowid`)
        .all(...chunk);
      for (const row of rows) {
        let bucket = rowsByRunId.get(row.run_id);
        if (!bucket) {
          bucket = [];
          rowsByRunId.set(row.run_id, bucket);
        }
        bucket.push(row);
      }
    }
    for (const run of list) {
      result.set(run.id, this.summaryFromRows(run, rowsByRunId.get(run.id) || []));
    }
    return result;
  }
  summaryFromRows(run, rows, { includeReports = false } = {}) {
    const reviews = completedReviews(run);
    if (run.status === 'running' && run.qualityReview?.verdict === 'running')
      reviews.push(run.qualityReview);
    const byReviewThread = new Map(reviews.map((q, i) => [q.threadId, i + 1]).filter(([id]) => id));
    const byAttempt = new Map();
    for (const row of rows)
      if (row.stage === 'review' && byReviewThread.has(row.thread_id))
        byAttempt.set(row.attempt, byReviewThread.get(row.thread_id));
    const turns = [],
      threads = new Map(),
      tracked = new Set(rows.map(row => row.thread_id));
    function history(threadId, stage, usage, model, attempt = null) {
      if (!threadId || tracked.has(threadId) || threads.has(threadId)) return;
      const tokens = counters(usage?.total);
      threads.set(threadId, { tokens, partial: tokens?.totalTokens == null });
      turns.push({ stage, model, attempt, threadId, turnId: null, legacy: true, tokens });
    }
    for (const item of run.priorExecutions || [])
      history(item.threadId, 'execute', item.usage, item.model);
    history(run.threadId, 'execute', run.usage, run.model);
    // Some older records have a review report but no per-turn telemetry.
    for (const review of [run.qualityReview, ...(run.reviewHistory || []).slice().reverse()]) {
      if (review?.threadId) history(review.threadId, 'review', review.usage, review.model);
    }
    for (const row of rows) {
      const baseline = JSON.parse(row.baseline),
        reported = JSON.parse(row.reported);
      if (row.history)
        turns.push({
          stage: 'execute',
          model: row.model,
          attempt: null,
          threadId: row.thread_id,
          turnId: null,
          legacy: true,
          tokens: baseline,
        });
      const prior = threads.get(row.thread_id);
      threads.set(row.thread_id, {
        tokens: reported || prior?.tokens || (row.history ? baseline : null),
        partial: !reported || reported.totalTokens == null,
      });
      turns.push({
        attempt: row.attempt,
        businessRound: byAttempt.get(row.attempt) ?? null,
        stage: row.stage,
        model: row.model,
        threadId: row.thread_id,
        turnId: row.turn_id,
        startedAt: row.started_at,
        endedAt: row.ended_at,
        durationMs: row.ended_at
          ? Math.max(0, Date.parse(row.ended_at) - Date.parse(row.started_at))
          : null,
        outcome: row.outcome || (row.ended_at ? 'completed' : 'running'),
        tokens: difference(reported, baseline),
        legacy: false,
      });
    }
    const reports = [...threads.values()],
      totals = {};
    for (const field of fields) {
      const known = reports.filter(row => Number.isSafeInteger(row.tokens?.[field]));
      if (known.length) totals[field] = known.reduce((sum, row) => sum + row.tokens[field], 0);
    }
    if (includeReports) {
      const byTurn = new Map(turns.map(t => [t.threadId + '/' + t.turnId, t]));
      for (const row of this.db
        .prepare(
          'SELECT thread_id,turn_id,reported_at,usage FROM agent_usage_reports WHERE run_id=? ORDER BY rowid'
        )
        .all(run.id)) {
        const turn = byTurn.get(row.thread_id + '/' + row.turn_id);
        if (turn)
          (turn.reports ??= []).push({ at: row.reported_at, tokens: JSON.parse(row.usage) });
      }
    }
    const reviewRounds = new Map();
    for (const t of turns) {
      if (!t.businessRound || t.legacy) continue;
      const entry = reviewRounds.get(t.businessRound) || {
        round: t.businessRound,
        turns: 0,
        totalTokens: 0,
        measured: 0,
        durationMs: 0,
        ended: 0,
      };
      entry.turns++;
      if (Number.isSafeInteger(t.tokens?.totalTokens)) {
        entry.totalTokens += t.tokens.totalTokens;
        entry.measured++;
      }
      if (t.durationMs != null) {
        entry.durationMs += t.durationMs;
        entry.ended++;
      }
      reviewRounds.set(t.businessRound, entry);
    }
    return {
      reviewRounds: [...reviewRounds.values()],
      totals: counters(totals),
      partial: reports.some(row => row.partial),
      turns,
    };
  }
}

export function meteredTurn(repo, run, stage, rpc, options) {
  let id = null;
  function started(turnId) {
    if (!turnId || id === turnId) return;
    id = turnId;
    repo.tokens.start(run, options, id, stage);
    options.onStarted?.(id);
  }
  const session = executeCodexTurn(rpc, {
    ...options,
    onStarted: started,
    onEvent: event => {
      if (event.method === 'thread/tokenUsage/updated') {
        started(event.params?.turnId || id);
        if (id) repo.tokens.observe(run.id, options.threadId, id, event.params.tokenUsage);
      }
      options.onEvent?.(event);
    },
  });
  function end(outcome) {
    if (id)
      repo.db
        .prepare(
          'UPDATE agent_usage_turns SET ended_at=?,outcome=? WHERE run_id=? AND thread_id=? AND turn_id=?'
        )
        .run(new Date().toISOString(), outcome, run.id, options.threadId, id);
  }
  return {
    ...session,
    done: session.done.then(
      value => {
        end('completed');
        return value;
      },
      error => {
        end('interrupted');
        throw error;
      }
    ),
  };
}
