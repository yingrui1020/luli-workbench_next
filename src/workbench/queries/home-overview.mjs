// Cross-module aggregation for the workbench home dashboard (by-hour day view & by-day summary view).
import { homeKnowledge } from './home-knowledge.mjs';

const BJ_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_SUMMARY_DAYS = 90;
const REPORT_KEY_RE = /^(?:day:\d{4}-\d{2}-\d{2}|summary:\d{4}-\d{2}-\d{2}_\d{4}-\d{2}-\d{2})$/;
const MAX_REPORT_LENGTH = 60000;

export function beijingToday(now = new Date()) {
  return new Date(now.getTime() + BJ_OFFSET_MS).toISOString().slice(0, 10);
}

export function addDays(dayStr, delta) {
  const [y, m, d] = dayStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + delta)).toISOString().slice(0, 10);
}

function enumerateDays(start, end) {
  const out = [];
  let cur = start;
  while (cur <= end && out.length < MAX_SUMMARY_DAYS) {
    out.push(cur);
    cur = addDays(cur, 1);
  }
  return out;
}

function beijingDayRangeUtc(startDay, endDay) {
  const [sy, sm, sd] = startDay.split('-').map(Number);
  const [ey, em, ed] = endDay.split('-').map(Number);
  return {
    fromUtc: new Date(Date.UTC(sy, sm - 1, sd, 0, 0, 0) - BJ_OFFSET_MS).toISOString(),
    toUtc: new Date(Date.UTC(ey, em - 1, ed + 1, 0, 0, 0) - BJ_OFFSET_MS).toISOString(),
  };
}

function toBeijingDayAndHour(iso) {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const bj = new Date(ms + BJ_OFFSET_MS).toISOString();
  return { day: bj.slice(0, 10), hour: Number(bj.slice(11, 13)) };
}

export function normalizeRange(params = {}, now = new Date()) {
  const today = beijingToday(now);
  const mode = params.mode === 'summary' ? 'summary' : 'day';
  if (mode === 'day') {
    const raw = String(params.date || '').trim();
    const date = DAY_RE.test(raw) ? raw : today;
    const range = { mode, date, start: date, end: date, today };
    if (date === today) {
      range.asOfTime = new Date(now.getTime() + BJ_OFFSET_MS).toISOString().slice(11, 16);
    }
    return range;
  }
  let end = DAY_RE.test(String(params.end || '').trim()) ? String(params.end).trim() : today;
  let start = DAY_RE.test(String(params.start || '').trim())
    ? String(params.start).trim()
    : addDays(end, -6);
  if (start > end) [start, end] = [end, start];
  const minStart = addDays(end, -(MAX_SUMMARY_DAYS - 1));
  if (start < minStart) start = minStart;
  return { mode, date: end, start, end, today };
}

function safeJson(text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function turnDelta(reported, baseline) {
  if (!reported || typeof reported !== 'object') return null;
  const num = (obj, k) => (Number.isFinite(obj?.[k]) ? obj[k] : 0);
  const totalTokens = Math.max(0, num(reported, 'totalTokens') - num(baseline, 'totalTokens'));
  const inputTokens = Math.max(0, num(reported, 'inputTokens') - num(baseline, 'inputTokens'));
  const cachedInputTokens = Math.max(
    0,
    num(reported, 'cachedInputTokens') - num(baseline, 'cachedInputTokens')
  );
  const outputTokens = Math.max(0, num(reported, 'outputTokens') - num(baseline, 'outputTokens'));
  return { totalTokens, inputTokens, cachedInputTokens, outputTokens };
}

function stageToAgentId(stage, taskType) {
  if (stage === 'review') return 'independent-reviewer';
  if (stage === 'prep' || stage === 'wrap') return 'ontology-coordinator';
  if (stage === 'light' || taskType === 'light-verify' || taskType === 'minor-verify')
    return 'light-verifier';
  return 'ontology-manager';
}

function modelText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function currentModel(agent) {
  const effective = agent.effectiveModel;
  return {
    model:
      modelText(effective?.model) || modelText(effective) || modelText(agent.model) || '工作台默认',
    effort:
      modelText(effective?.effort) || modelText(agent.effectiveEffort) || modelText(agent.effort),
  };
}

function recordModel(agent, model, effort) {
  if (!agent) return;
  const pair = { model: modelText(model), effort: modelText(effort) };
  if (!agent.usedModels.some(m => m.model === pair.model && m.effort === pair.effort))
    agent.usedModels.push(pair);
}

// The turn ledger stores the returned model. Read only the matching prompt metadata
// for reasoning effort, never today's defaults or the last effort on a different turn.
function turnKey(row) {
  return JSON.stringify([row.run_id, row.thread_id, row.turn_id]);
}

function turnEfforts(db, turns, fromUtc) {
  const ids = new Set(turns.filter(t => t.started_at >= fromUtc).map(t => t.run_id));
  const efforts = new Map();
  if (!ids.size || !tableExists(db, 'agent_run_events')) return efforts;
  const prompts = db.prepare(`
    SELECT run_id, payload->>'$.threadId' AS thread_id, payload->>'$.turnId' AS turn_id,
           payload->>'$.effort' AS effort
    FROM agent_run_events WHERE type='prompt' AND run_id IN (SELECT value FROM json_each(?))`);
  for (const row of prompts.iterate(JSON.stringify([...ids]))) {
    if (row.turn_id && row.effort) efforts.set(turnKey(row), row.effort);
  }
  return efforts;
}

function tableExists(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
}

export function formatTokensCompact(tokens) {
  const n = Number(tokens || 0);
  if (!n) return '0';
  const wan = n / 10000;
  if (wan >= 10000) return (wan / 10000).toFixed(2) + ' 亿';
  if (wan >= 100) return Math.round(wan).toLocaleString('en-US') + ' 万';
  if (wan >= 1) return wan.toFixed(1) + ' 万';
  return n.toLocaleString('en-US');
}

function formatScheduleText(syncSettings) {
  const global = syncSettings?.schedule?.global;
  if (!global?.enabled) return '仅手动';
  const days = Array.isArray(global.days) ? global.days : [];
  const time = global.time || '08:00';
  if (days.length === 7) return `每天 ${time}`;
  if (days.length === 5 && [1, 2, 3, 4, 5].every(d => days.includes(d)))
    return `工作日每天 ${time}`;
  if (days.length === 1) {
    const names = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
    return `每${names[days[0]] || ''} ${time}`;
  }
  return `定时 ${time}`;
}

export function buildDefaultReportMarkdown(overview) {
  const { range, totals, sourceHealth, automation, todos } = overview;
  const scheduleLabel = formatScheduleText(automation.syncSettings);
  const step2Label = automation.step2Enabled
    ? `${automation.step2OntologyName || '已开启'}（并发上限 ${automation.concurrencyLimit}）`
    : '已关闭';

  const lines = [];
  if (range.mode === 'day') {
    lines.push(`# 工作日报 · ${range.date}`);
    if (range.asOfTime) lines.push('', `数据截至北京时间 ${range.asOfTime}。`);
  } else {
    lines.push(`# 周期工作汇总（${range.start} — ${range.end}，共 ${overview.buckets.length} 天）`);
  }
  lines.push('');
  lines.push(
    `> 自动更新配置：定时更新 **${scheduleLabel}** ｜ 更新后自动提炼 **${step2Label}** ｜ 普通通过自动发布 **${automation.autoPublishEnabled ? '开' : '关'}** ｜ 综述自动更新 **${automation.overviewAutoEnabled ? '开' : '关'}**`
  );
  lines.push('');
  lines.push(range.mode === 'day' ? '## 一、当日运营汇总' : '## 一、周期运营汇总');
  lines.push('');
  lines.push('| 维度 | 统计结果 | 说明 |');
  lines.push('| --- | --- | --- |');
  lines.push(
    `| 资料更新 | ${totals.syncTotal} ${range.mode === 'day' ? '份' : '份次'} | 文档 ${totals.syncDoc} · 群聊 ${totals.syncChat} · 会议 ${totals.syncMeet}；全库共 ${sourceHealth.total} 份（新版 ${sourceHealth.newVersionCount} · 待补 ${sourceHealth.gapCount}） |`
  );
  lines.push(
    `| 任务与并发 | ${totals.runs} 次（出动 ${totals.agentInstances} 个 Agent 实例） | 峰值并发 ${totals.peakConcurrency}/${totals.concurrencyLimit}（${totals.peakConcurrencyPct}%）· ${totals.activeAgents}/${totals.totalAgents} 类角色活跃 |`
  );
  if (overview.knowledge?.totals) {
    const k = overview.knowledge.totals;
    lines.push(
      `| 本体知识 | 新增 ${k.added} 条 | 截至 ${range.end} 累计入库 ${k.total} 条，其中现可直接使用 ${k.usable} 条，待核实 ${k.pending} 条 |`
    );
  }
  lines.push(
    `| Token 消耗 | ${formatTokensCompact(totals.totalTokens)} | 缓存命中 ${totals.cachePct}% · 非缓存输入与输出 ${formatTokensCompact(totals.freshTokens)} |`
  );
  lines.push(
    `| 待我确认 To-Do | ${todos.counts.total} 项 | 业务裁决 ${todos.counts.decision} · 待发布 ${todos.counts.publish} · 异常任务 ${todos.counts.system} · 名册线索 ${todos.counts.roster} |`
  );
  lines.push('');

  if (overview.agentsRank.some(a => a.tokens > 0 || a.runs > 0)) {
    lines.push('## 二、Agent 工作与消耗分布');
    lines.push('');
    for (const a of overview.agentsRank) {
      if (!a.tokens && !a.runs) continue;
      lines.push(
        `- **${a.name}**：执行 ${a.runs} 次，消耗 ${formatTokensCompact(a.tokens)}（占 ${a.pct}%）`
      );
    }
    lines.push('');
  }

  lines.push('## 核心待确认事项');
  lines.push('');
  if (!todos.items.length) {
    lines.push('- 当前暂无待我确认事项。');
  } else {
    for (const item of todos.items) {
      lines.push(`- **[${item.tag}]** ${item.title}（${item.target}）`);
    }
  }
  return lines.join('\n');
}

export async function homeOverview(
  params,
  { client, store, agent, projects, currentReview, actionableIssues, knowledgeRevision },
  now = new Date()
) {
  const range = normalizeRange(params, now);
  const { fromUtc, toUtc } = beijingDayRangeUtc(range.start, range.end);

  // 1. Start fetching material metrics from data-service over HTTP in parallel with local SQLite aggregation
  const qs = new URLSearchParams({
    mode: range.mode,
    date: range.date,
    start: range.start,
    end: range.end,
  });
  const dataMetricsPromise = client
    .request('/v1/home/metrics?' + qs)
    .then(value => ({ value, unavailable: false }))
    .catch(() => ({ value: null, unavailable: true }));

  // 2. Build unified time buckets (24 hours for day, by-day for summary)
  const keys =
    range.mode === 'day'
      ? Array.from({ length: 24 }, (_, h) => String(h).padStart(2, '0'))
      : enumerateDays(range.start, range.end);

  const bucketMap = new Map();
  const buckets = keys.map(key => {
    const entry = {
      key,
      xLabel: range.mode === 'day' ? `${key}时` : key.slice(5).replace('-', '/'),
      titleLabel: range.mode === 'day' ? `${range.date} · ${key}:00–${key}:59` : key,
      date: range.mode === 'day' ? range.date : key,
      syncDoc: 0,
      syncChat: 0,
      syncMeet: 0,
      syncManual: 0,
      syncTotal: 0,
      runs: 0,
      agentInstances: 0,
      peakConcurrency: 0,
      activeAgentIds: new Set(),
      totalTokens: 0,
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      agManagerTokens: 0,
      agReviewTokens: 0,
      agOtherTokens: 0,
    };
    bucketMap.set(key, entry);
    return entry;
  });

  // 3. Read agent directory & aggregate runs + token usage
  const repo = agent.repo;
  const db = repo.db;
  const directoryAgents = repo.listAgents();
  const agentStatsMap = new Map(
    directoryAgents.map(a => [
      a.id,
      {
        id: a.id,
        name: a.name,
        role: a.role || '',
        ...currentModel(a),
        usedModels: [],
        enabled: a.enabled !== false,
        runs: 0,
        tokens: 0,
        active: false,
      },
    ])
  );

  // Covering-index friendly scalar query: avoids reading multi-MB payload blobs from agent_runs
  const runRows = db
    .prepare(
      "SELECT id, status, created_at, updated_at, json_extract(payload, '$.taskType') AS task_type FROM agent_runs WHERE (updated_at >= ? OR status IN ('running','reading')) AND created_at < ?"
    )
    .all(fromUtc, toUtc);
  const runTaskType = new Map();
  for (const r of runRows) {
    runTaskType.set(r.id, r.task_type || 'extract');
  }
  const ledger = tableExists(db, 'agent_usage_turns');
  const lastTurn = new Map();
  const runAgentRoles = new Map();
  const reviewRunIds = new Set();
  const coordRunIds = new Set();
  const concurrencyIntervals = [];
  const nowMs = now.getTime();

  // First aggregate exact turn-level usage from agent_usage_turns (real timestamps + exact stage!)
  if (ledger) {
    const turnRows = db
      .prepare(
        `SELECT run_id, thread_id, turn_id, stage, model, started_at, ended_at, baseline, reported FROM agent_usage_turns
        WHERE started_at < ? AND (ended_at >= ? OR (ended_at IS NULL AND (started_at >= ? OR EXISTS
          (SELECT 1 FROM agent_runs r WHERE r.id=run_id AND r.status IN ('running','reading')))))`
      )
      .all(toUtc, fromUtc, fromUtc);
    const efforts = turnEfforts(db, turnRows, fromUtc);
    const live = new Set(
      runRows.filter(r => ['running', 'reading'].includes(r.status)).map(r => r.id)
    );

    for (const tr of turnRows) {
      const agentId = stageToAgentId(tr.stage, runTaskType.get(tr.run_id));
      let roleSet = runAgentRoles.get(tr.run_id);
      if (!roleSet) {
        roleSet = new Set();
        runAgentRoles.set(tr.run_id, roleSet);
      }
      roleSet.add(agentId);

      // Record execution interval for exact sweep-line peak concurrency
      const startMs = Date.parse(tr.started_at);
      const rawEndMs = tr.ended_at ? Date.parse(tr.ended_at) : live.has(tr.run_id) ? nowMs : NaN;
      if (Number.isFinite(startMs) && Number.isFinite(rawEndMs) && rawEndMs > startMs) {
        concurrencyIntervals.push([startMs, rawEndMs]);
      }

      if (tr.started_at >= fromUtc || rawEndMs > Date.parse(fromUtc)) {
        const stamp = tr.started_at < fromUtc ? fromUtc : tr.started_at;
        if (!lastTurn.has(tr.run_id) || stamp > lastTurn.get(tr.run_id))
          lastTurn.set(tr.run_id, stamp);
      }
      if (tr.started_at >= fromUtc && tr.started_at < toUtc) {
        const effort = efforts.get(turnKey(tr));
        recordModel(agentStatsMap.get(agentId), tr.model, effort);
        if (tr.stage === 'review') reviewRunIds.add(tr.run_id);
        else if (tr.stage === 'prep' || tr.stage === 'wrap') coordRunIds.add(tr.run_id);
      }

      if (!tr.reported || tr.started_at < fromUtc || tr.started_at >= toUtc) continue;
      const delta = turnDelta(safeJson(tr.reported), safeJson(tr.baseline));
      if (!delta || delta.totalTokens <= 0) continue;
      const bj = toBeijingDayAndHour(tr.started_at || tr.ended_at);
      if (!bj) continue;
      const key = range.mode === 'day' ? String(bj.hour).padStart(2, '0') : bj.day;
      const bucket = bucketMap.get(key);
      if (!bucket) continue;

      bucket.activeAgentIds.add(agentId);
      bucket.totalTokens += delta.totalTokens;
      bucket.inputTokens += delta.inputTokens;
      bucket.cachedInputTokens += delta.cachedInputTokens;
      bucket.outputTokens += delta.outputTokens;

      if (agentId === 'ontology-manager') bucket.agManagerTokens += delta.totalTokens;
      else if (agentId === 'independent-reviewer') bucket.agReviewTokens += delta.totalTokens;
      else bucket.agOtherTokens += delta.totalTokens;

      const ag = agentStatsMap.get(agentId);
      if (ag) {
        ag.tokens += delta.totalTokens;
        ag.active = true;
      }
    }
  }

  // Only read the run payload for older records without a turn ledger.
  const legacyIds = runRows
    .filter(r => r.updated_at >= fromUtc && r.updated_at < toUtc && !lastTurn.has(r.id))
    .map(r => r.id);
  const legacy = new Map();
  if (legacyIds.length) {
    const query = db.prepare(`SELECT id, json_extract(payload, '$.usage.total') AS usage_total,
                json_extract(payload, '$.batchStage') AS batch_stage,
                json_extract(payload, '$.model') AS model, json_extract(payload, '$.effort') AS effort
         FROM agent_runs WHERE id IN (SELECT value FROM json_each(?))
         ${ledger ? 'AND NOT EXISTS (SELECT 1 FROM agent_usage_turns t WHERE t.run_id=agent_runs.id)' : ''}`);
    for (const row of query.iterate(JSON.stringify(legacyIds))) legacy.set(row.id, row);
  }

  const runStatusCounts = { completed: 0, running: 0, queued: 0, partial: 0, failed: 0, other: 0 };
  for (const r of runRows) {
    const stamp =
      r.updated_at >= fromUtc && r.updated_at < toUtc
        ? r.updated_at
        : lastTurn.get(r.id) || r.created_at;
    if (stamp < fromUtc || stamp >= toUtc) continue;
    const bj = toBeijingDayAndHour(stamp);
    if (!bj) continue;
    const key = range.mode === 'day' ? String(bj.hour).padStart(2, '0') : bj.day;
    const bucket = bucketMap.get(key);
    if (!bucket) continue;

    bucket.runs += 1;
    const row = legacy.get(r.id);
    const usedRoles = runAgentRoles.get(r.id) || new Set();
    const primaryAgentId =
      [...usedRoles].find(id => id !== 'independent-reviewer') ||
      stageToAgentId(row?.batch_stage, r.task_type);
    bucket.activeAgentIds.add(primaryAgentId);
    usedRoles.add(primaryAgentId);
    bucket.agentInstances += usedRoles.size;

    const ag = agentStatsMap.get(primaryAgentId);
    if (ag) {
      if (primaryAgentId === 'ontology-coordinator') coordRunIds.add(r.id);
      else ag.runs += 1;
      ag.active = true;
    }

    if (r.status === 'completed') runStatusCounts.completed += 1;
    else if (r.status === 'running' || r.status === 'reading') runStatusCounts.running += 1;
    else if (r.status === 'queued') runStatusCounts.queued += 1;
    else if (r.status === 'partial') runStatusCounts.partial += 1;
    else if (r.status === 'failed' || r.status === 'interrupted') runStatusCounts.failed += 1;
    else runStatusCounts.other += 1;

    if (!row) continue;
    const u = safeJson(row.usage_total);
    if (row.model || u?.totalTokens > 0) recordModel(ag, row.model, row.effort);
    if (!(u?.totalTokens > 0)) continue;
    const tot = Number(u.totalTokens);
    bucket.totalTokens += tot;
    bucket.inputTokens += Number(u.inputTokens || 0);
    bucket.cachedInputTokens += Number(u.cachedInputTokens || 0);
    bucket.outputTokens += Number(u.outputTokens || 0);
    if (primaryAgentId === 'ontology-manager') bucket.agManagerTokens += tot;
    else bucket.agOtherTokens += tot;
    if (ag) ag.tokens += tot;
  }

  // Record review & coordinator run counts computed in the single turn pass above
  const revAg = agentStatsMap.get('independent-reviewer');
  if (revAg && reviewRunIds.size > 0) {
    revAg.runs = reviewRunIds.size;
    revAg.active = true;
  }
  const coordAg = agentStatsMap.get('ontology-coordinator');
  if (coordAg && coordRunIds.size > 0) {
    coordAg.runs = coordRunIds.size;
    coordAg.active = true;
  }

  // Include project follow-up runs if present (timestamps live inside JSON body)
  if (tableExists(db, 'goal_runs')) {
    const gRows = db.prepare('SELECT body FROM goal_runs').all();
    const projAg = agentStatsMap.get('project-agent');
    for (const gr of gRows) {
      const parsed = safeJson(gr.body);
      const stamp = parsed?.updatedAt || parsed?.createdAt || '';
      if (!stamp || stamp < fromUtc || stamp >= toUtc) continue;
      const bj = toBeijingDayAndHour(stamp);
      if (!bj) continue;
      const key = range.mode === 'day' ? String(bj.hour).padStart(2, '0') : bj.day;
      const bucket = bucketMap.get(key);
      if (!bucket) continue;
      bucket.runs += 1;
      bucket.agentInstances += 1;
      bucket.activeAgentIds.add('project-agent');
      if (projAg) {
        projAg.runs += 1;
        projAg.active = true;
      }
    }
  }

  // Compute exact sweep-line peak simultaneous Agent concurrency per bucket
  function sweepPeak(winStart, winEnd) {
    const evs = [];
    for (const [s, e] of concurrencyIntervals) {
      if (e <= winStart || s >= winEnd) continue;
      evs.push([Math.max(s, winStart), 1], [Math.min(e, winEnd), -1]);
    }
    if (!evs.length) return 0;
    evs.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    let cur = 0;
    let peak = 0;
    for (const [, delta] of evs) {
      cur += delta;
      if (cur > peak) peak = cur;
    }
    return peak;
  }

  for (const b of buckets) {
    const [yy, mm, dd] = b.date.split('-').map(Number);
    if (range.mode === 'day') {
      const h = Number(b.key);
      const hStart = Date.UTC(yy, mm - 1, dd, h, 0, 0) - BJ_OFFSET_MS;
      b.peakConcurrency = sweepPeak(hStart, hStart + 3600000);
    } else {
      const dStart = Date.UTC(yy, mm - 1, dd, 0, 0, 0) - BJ_OFFSET_MS;
      b.peakConcurrency = sweepPeak(dStart, dStart + 86400000);
    }
  }

  // Collect local actionable issues & projects before awaiting cross-process dataMetrics
  const ontologies = store.snapshot.records
    .filter(r => r.kind === 'ontology')
    .map(r => ({ id: r.id, name: r.name }));
  const ontNameById = new Map(ontologies.map(o => [o.id, o.name]));
  const issues =
    typeof actionableIssues === 'function'
      ? actionableIssues()
      : { decisions: [], publishables: [], systems: [] };
  const activeProjectsCount = projects?.list
    ? projects.list().filter(p => p.status === '进行中').length
    : 0;
  const rKey = range.mode === 'day' ? `day:${range.date}` : `summary:${range.start}_${range.end}`;
  const savedReport = readHomeReport(rKey, { db });

  // Await parallel data-service metrics and merge sync counts into buckets
  const { value: dataMetrics, unavailable: dataUnavailable } = await dataMetricsPromise;
  const dataBucketMap = new Map((dataMetrics?.buckets || []).map(b => [b.key, b]));
  for (const b of buckets) {
    const dbk = dataBucketMap.get(b.key);
    if (!dbk) continue;
    b.syncDoc = dbk.syncDoc || 0;
    b.syncChat = dbk.syncChat || 0;
    b.syncMeet = dbk.syncMeet || 0;
    b.syncManual = dbk.syncManual || 0;
    b.syncTotal = dbk.syncTotal || 0;
  }

  // Keep the full time axis, but only aggregate hours that have started.
  const currentHour = range.asOfTime?.slice(0, 2);
  const chartBuckets = buckets.map(b => {
    const freshTokens = Math.max(0, b.totalTokens - b.cachedInputTokens);
    const cachePct =
      b.totalTokens > 0 ? Number(((b.cachedInputTokens / b.totalTokens) * 100).toFixed(1)) : 0;
    const metrics = {
      syncDoc: b.syncDoc,
      syncChat: b.syncChat,
      syncMeet: b.syncMeet,
      syncManual: b.syncManual,
      syncTotal: b.syncTotal,
      runs: b.runs,
      agentInstances: b.agentInstances,
      peakConcurrency: b.peakConcurrency,
      activeAgents: b.activeAgentIds.size,
      totalTokens: b.totalTokens,
      inputTokens: b.inputTokens,
      cachedInputTokens: b.cachedInputTokens,
      outputTokens: b.outputTokens,
      freshTokens,
      cachePct,
      agManagerTokens: b.agManagerTokens,
      agReviewTokens: b.agReviewTokens,
      agOtherTokens: b.agOtherTokens,
    };
    const { key, xLabel, date } = b;
    if (currentHour && key > currentHour) {
      for (const name of Object.keys(metrics)) metrics[name] = null;
    }
    const isCurrent = key === currentHour;
    const titleLabel = isCurrent ? `${date} · ${key} 时（截至 ${range.asOfTime}）` : b.titleLabel;
    return { key, xLabel, date, titleLabel, isCurrent, ...metrics };
  });

  // Totals
  const finalBuckets = currentHour ? chartBuckets.slice(0, Number(currentHour) + 1) : chartBuckets;
  const totalTokens = finalBuckets.reduce((s, b) => s + b.totalTokens, 0);
  const totalCached = finalBuckets.reduce((s, b) => s + b.cachedInputTokens, 0);
  const totalOutput = finalBuckets.reduce((s, b) => s + b.outputTokens, 0);
  const freshTokens = Math.max(0, totalTokens - totalCached);
  const cachePct = totalTokens > 0 ? Number(((totalCached / totalTokens) * 100).toFixed(1)) : 0;

  const totalSyncDoc =
    range.mode === 'day'
      ? dataMetrics?.updatedSummary?.distinctByKind?.document || 0
      : finalBuckets.reduce((s, b) => s + b.syncDoc, 0);
  const totalSyncChat =
    range.mode === 'day'
      ? dataMetrics?.updatedSummary?.distinctByKind?.chat || 0
      : finalBuckets.reduce((s, b) => s + b.syncChat, 0);
  const totalSyncMeet =
    range.mode === 'day'
      ? dataMetrics?.updatedSummary?.distinctByKind?.meeting || 0
      : finalBuckets.reduce((s, b) => s + b.syncMeet, 0);
  const totalSyncManual =
    range.mode === 'day'
      ? dataMetrics?.updatedSummary?.distinctByKind?.manual || 0
      : finalBuckets.reduce((s, b) => s + b.syncManual, 0);
  const totalSync =
    range.mode === 'day'
      ? dataMetrics?.updatedSummary?.distinctTotal || 0
      : finalBuckets.reduce((s, b) => s + b.syncTotal, 0);

  const agentsRank = [...agentStatsMap.values()]
    .map(a => ({
      ...a,
      pct: totalTokens > 0 ? Number(((a.tokens / totalTokens) * 100).toFixed(1)) : 0,
    }))
    .sort((a, b) => b.tokens - a.tokens || b.runs - a.runs);

  const activeAgentsCount = agentsRank.filter(a => a.active).length;

  // 4. Ontologies, automation status, and core To-Do aggregation
  const syncSettings = dataMetrics?.syncSettings || null;
  const followUp = syncSettings?.ontologyFollowUp || {};
  const primaryOntology =
    ontologies.find(o => o.id === followUp.ontologyId) || ontologies[0] || null;
  const primaryPolicy = primaryOntology
    ? store.publicationPolicy(primaryOntology.id) || { enabled: 0, overviewEnabled: false }
    : { enabled: 0, overviewEnabled: false };
  const coordinator = directoryAgents.find(a => a.id === 'ontology-coordinator');
  const concurrencyLimit = Math.max(
    1,
    Number(coordinator?.rules?.concurrencyLimit) || Number(agent?.concurrency) || 8
  );
  const adaptiveConcurrency = agent?.concurrencyStatus?.() || {
    ceiling: concurrencyLimit,
    effective: concurrencyLimit,
    mode: 'full',
    label: '正常全速',
    activeWorkers: 0,
  };
  const totalAgentInstances = finalBuckets.reduce((s, b) => s + b.agentInstances, 0);
  const peakConcurrency = Math.max(0, ...finalBuckets.map(b => b.peakConcurrency));
  const peakConcurrencyPct = Math.round((peakConcurrency / concurrencyLimit) * 100);

  // Pending To-Do counts & representative items — single source of truth from actionableIssues() + org_leads
  const decisionList = Array.isArray(issues?.decisions) ? issues.decisions : [];
  const publishList = Array.isArray(issues?.publishables) ? issues.publishables : [];
  const systemList = Array.isArray(issues?.systems) ? issues.systems : [];

  const todoItems = [];
  for (const d of decisionList.slice(0, 3)) {
    if (todoItems.length >= 5) break;
    const targetParams = d.batchId
      ? `&batch=1&id=${encodeURIComponent(d.batchId)}&batchId=${encodeURIComponent(d.batchId)}`
      : d.runIds?.[0]
        ? `&runId=${encodeURIComponent(d.runIds[0])}`
        : '';
    todoItems.push({
      id: `dec-${d.id || todoItems.length}`,
      type: 'decision',
      tag: '业务裁决',
      target: ontNameById.get(d.ontologyId) || d.ontologyId || '',
      title: d.knowledgeTitle || d.description || '待确认业务分歧',
      route: `#module=agents&view=agents&agentTab=runs&ontology=${encodeURIComponent(d.ontologyId || 'ops')}&status=decision${targetParams}`,
    });
  }
  for (const p of publishList.slice(0, 2)) {
    if (todoItems.length >= 5) break;
    const targetParams = p.batchId
      ? `&batch=1&id=${encodeURIComponent(p.batchId)}&batchId=${encodeURIComponent(p.batchId)}`
      : p.runId
        ? `&runId=${encodeURIComponent(p.runId)}`
        : '';
    todoItems.push({
      id: `pub-${p.proposalId || p.id || todoItems.length}`,
      type: 'publish',
      tag: '待发布',
      target: ontNameById.get(p.ontologyId) || p.ontologyId || '',
      title: p.title || '待确认发布知识',
      route: `#module=agents&view=agents&agentTab=runs&ontology=${encodeURIComponent(p.ontologyId || 'ops')}&status=publish${targetParams}`,
    });
  }
  for (const s of systemList.slice(0, 2)) {
    if (todoItems.length >= 5) break;
    const targetParams =
      (s.batchId
        ? `&batch=1&id=${encodeURIComponent(s.batchId)}&batchId=${encodeURIComponent(s.batchId)}`
        : '') + (s.runId ? `&runId=${encodeURIComponent(s.runId)}` : '');
    todoItems.push({
      id: `sys-${s.runId || s.id || todoItems.length}`,
      type: 'system',
      tag: s.issueLabel || '异常任务',
      target: ontNameById.get(s.ontologyId) || s.ontologyId || '',
      title: s.title || s.phase || '待处理异常任务',
      route: `#module=agents&view=agents&agentTab=runs&ontology=${encodeURIComponent(s.ontologyId || 'ops')}&status=system${targetParams}`,
    });
  }

  // Roster leads
  const orgBooks = dataMetrics?.orgBooks || {
    total: 0,
    autoFollowCount: 0,
    pendingLeadsCount: 0,
    books: [],
  };
  if (orgBooks.pendingLeadsCount > 0 && todoItems.length < 5) {
    const bookName = orgBooks.books[0]?.name || '组织与分工名册';
    todoItems.push({
      id: 'roster-leads',
      type: 'roster',
      tag: '名册线索',
      target: bookName,
      title: `新识别 ${orgBooks.pendingLeadsCount} 条分工/接口人线索待核对`,
      route: '#module=people&view=orgbooks',
    });
  }

  const decisionCount = decisionList.length;
  const publishCount = publishList.length;
  const systemCount = systemList.length;

  const sourceHealth = dataMetrics?.sourceHealth || {
    total: 0,
    newVersionCount: 0,
    gapCount: 0,
    gapBreakdown: { readability: 0, document_comments: 0, document_attachments: 0, other: 0 },
    newVersionTitles: [],
    kinds: [],
  };

  let knowledge;
  try {
    const dates = range.mode === 'day' ? enumerateDays(addDays(range.end, -6), range.end) : keys;
    knowledge = homeKnowledge(store, primaryOntology, dates, range, now, knowledgeRevision?.());
  } catch {
    // Other metrics and saved reports remain available if the knowledge query fails.
    knowledge = { unavailable: true };
  }
  const overview = {
    range,
    knowledge,
    dataUnavailable,
    totals: {
      syncTotal: totalSync,
      syncDoc: totalSyncDoc,
      syncChat: totalSyncChat,
      syncMeet: totalSyncMeet,
      syncManual: totalSyncManual,
      runs: finalBuckets.reduce((s, b) => s + b.runs, 0),
      agentInstances: totalAgentInstances,
      peakConcurrency,
      concurrencyLimit,
      peakConcurrencyPct,
      runStatusCounts,
      activeAgents: activeAgentsCount,
      totalAgents: directoryAgents.length,
      totalTokens,
      cachedInputTokens: totalCached,
      outputTokens: totalOutput,
      freshTokens,
      cachePct,
      activeProjectsCount,
    },
    sourceHealth,
    automation: {
      syncSettings,
      ontologies,
      scheduleLabel: formatScheduleText(syncSettings),
      scheduleEnabled: Boolean(syncSettings?.schedule?.global?.enabled),
      step2Enabled: Boolean(followUp.enabled),
      step2OntologyId: primaryOntology?.id || null,
      step2OntologyName: primaryOntology?.name || '未绑定本体',
      primaryOntologyName: primaryOntology?.name || '默认业务本体',
      generation: store.publication().generation || 0,
      concurrencyLimit,
      adaptiveConcurrency,
      deferPendingGaps: followUp.deferPendingGaps !== false,
      autoPublishEnabled: Boolean(primaryPolicy.enabled),
      overviewAutoEnabled: Boolean(primaryPolicy.overviewEnabled),
      orgBooks,
    },
    buckets: chartBuckets,
    agentsRank,
    todos: {
      counts: {
        decision: decisionCount,
        publish: publishCount,
        system: systemCount,
        roster: orgBooks.pendingLeadsCount,
        total: decisionCount + publishCount + systemCount + orgBooks.pendingLeadsCount,
      },
      items: todoItems.slice(0, 5),
    },
  };

  overview.report = {
    key: rKey,
    saved: Boolean(savedReport),
    updatedAt: savedReport?.updatedAt || null,
    markdown: savedReport?.markdown ?? buildDefaultReportMarkdown(overview),
  };

  return overview;
}

export function readHomeReport(key, { db }) {
  if (!REPORT_KEY_RE.test(String(key || ''))) return null;
  if (!tableExists(db, 'agent_meta')) return null;
  const raw = db
    .prepare('SELECT value FROM agent_meta WHERE key=?')
    .get('home:report:' + key)?.value;
  return safeJson(raw);
}

export function saveHomeReport({ key, markdown, reset = false }, { db }) {
  if (!REPORT_KEY_RE.test(String(key || ''))) {
    const err = new Error('报告日期标识无效');
    err.status = 400;
    throw err;
  }
  const metaKey = 'home:report:' + key;
  if (reset) {
    db.prepare('DELETE FROM agent_meta WHERE key=?').run(metaKey);
    return { key, saved: false, updatedAt: null };
  }
  const text = String(markdown ?? '');
  if (text.length > MAX_REPORT_LENGTH) {
    const err = new Error('报告内容超出长度上限');
    err.status = 400;
    throw err;
  }
  const updatedAt = new Date().toISOString();
  const payload = JSON.stringify({ markdown: text, updatedAt });
  db.prepare(
    'INSERT INTO agent_meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value'
  ).run(metaKey, payload);
  return { key, saved: true, updatedAt, markdown: text };
}
