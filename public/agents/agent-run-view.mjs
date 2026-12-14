import * as coreUi from '../core/ui.mjs';
import {
  escape as e,
  button as b,
  icon,
  searchInput,
  trapDialogFocus,
  mountTooltips,
} from '../core/ui.mjs';
import {
  chart,
  wan,
  compactWan,
  duration,
  compactDuration,
  stamp,
  roundLabel,
  collect,
  batchTimelineView,
  tokenBreakdown,
  mountBatchTimelineTooltip,
} from './agent-run-chart.mjs';
import { renderReadingMarkdown } from '../core/reading-markdown.mjs';
import {
  humanizeDecisionText,
  renderDecisionBackgroundHtml,
  renderRecordDiffView,
  renderDecisionEvidenceList,
} from './review-readability.mjs';

import { agentDirectory, agentIdentity, activeRunStatus } from '../materials/material-sync-ui.mjs';
import { utilityButton, listActions } from '../core/list-controls.mjs';
import { routeHash } from '../core/workbench-route.mjs';

const FALLBACK_STATUS_MAP = {
  pending: ['待触发', 'neutral', 'badge'],
  待触发: ['待触发', 'neutral', 'badge'],
  queued: ['排队中', 'info', 'badge is-info'],
  waiting: ['排队中', 'info', 'badge is-info'],
  排队中: ['排队中', 'info', 'badge is-info'],
  等待跟进: ['排队中', 'info', 'badge is-info'],
  reading: ['进行中', 'info', 'badge is-info'],
  running: ['进行中', 'info', 'badge is-info'],
  triggered: ['进行中', 'info', 'badge is-info'],
  进行中: ['进行中', 'info', 'badge is-info'],
  执行中: ['进行中', 'info', 'badge is-info'],
  读取资料: ['进行中', 'info', 'badge is-info'],
  采集中: ['进行中', 'info', 'badge is-info'],
  正在核对: ['进行中', 'info', 'badge is-info'],
  正在核对原文: ['进行中', 'info', 'badge is-info'],
  reviewing: ['审查中', 'warning', 'badge is-warning'],
  blocked: ['审查中', 'warning', 'badge is-warning'],
  审查中: ['审查中', 'warning', 'badge is-warning'],
  独立审查中: ['审查中', 'warning', 'badge is-warning'],
  待核对: ['审查中', 'warning', 'badge is-warning'],
  待确认: ['审查中', 'warning', 'badge is-warning'],
  completed: ['已完成', 'success', 'badge is-success'],
  passed: ['已完成', 'success', 'badge is-success'],
  已完成: ['已完成', 'success', 'badge is-success'],
  已发布: ['已完成', 'success', 'badge is-success'],
  已处理: ['已完成', 'success', 'badge is-success'],
  已核验: ['已完成', 'success', 'badge is-success'],
  partial: ['部分完成', 'warning', 'badge is-warning'],
  部分完成: ['部分完成', 'warning', 'badge is-warning'],
  三轮审查结束: ['部分完成', 'warning', 'badge is-warning'],
  已暂停: ['部分完成', 'warning', 'badge is-warning'],
  cancelled: ['已取消', 'neutral', 'badge'],
  canceled: ['已取消', 'neutral', 'badge'],
  已取消: ['已取消', 'neutral', 'badge'],
  stopped: ['已停止', 'error', 'badge is-error'],
  interrupted: ['已停止', 'error', 'badge is-error'],
  已停止: ['已停止', 'error', 'badge is-error'],
  已中断: ['已停止', 'error', 'badge is-error'],
  执行中断: ['已停止', 'error', 'badge is-error'],
  连接中断: ['已停止', 'error', 'badge is-error'],
  已停止跟进: ['已停止', 'error', 'badge is-error'],
  failed: ['失败', 'error', 'badge is-error'],
  error: ['失败', 'error', 'badge is-error'],
  失败: ['失败', 'error', 'badge is-error'],
  执行失败: ['失败', 'error', 'badge is-error'],
  获取失败: ['失败', 'error', 'badge is-error'],
};

function normalizeAgentStatus(raw) {
  if (typeof coreUi.normalizeStatus === 'function') {
    return coreUi.normalizeStatus(raw);
  }
  const key = String(raw || '').trim();
  const hit = FALLBACK_STATUS_MAP[key];
  if (hit) return { key, label: hit[0], tone: hit[1], badgeClass: hit[2] };
  return { key, label: key || '待触发', tone: 'neutral', badgeClass: 'badge' };
}

export function canonicalStatusBadge(status, labelOverride = '') {
  const norm = normalizeAgentStatus(status);
  const text = labelOverride || norm.label;
  return `<span class="${e(norm.badgeClass)}">${e(text)}</span>`;
}

function isInternalReasoningText(text) {
  const value = String(text || '').trim();
  if (!value) return false;
  const cjkCount = (value.match(/[\u4e00-\u9fff]/g) || []).length;
  const latinWords = (value.match(/[A-Za-z]{2,}/g) || []).length;
  if (
    cjkCount === 0 &&
    latinWords >= 6 &&
    /\b(let me|i will|i'll|i need to|checking|the change set|before touching|first,|next,)\b/i.test(
      value
    )
  )
    return true;
  return cjkCount < 4 && latinWords >= 14;
}

const drawerCloseButton = (label = '关闭抽屉') =>
  b(
    icon('close'),
    'history-close',
    `aria-label="${e(label)}" title="关闭"`,
    'icon-only dialog-close'
  );

const newOperationId = () => {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `op-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
};

const isRunningTask = status =>
  activeRunStatus(status) && status !== 'waiting' && status !== '已暂停';

function hasSubtaskCandidates(run, batch = null) {
  if (!run) return false;
  if (run.hasPendingProposals || run.pendingProposalCount > 0 || run.candidateCount > 0)
    return true;
  if (
    (run.records || []).some(
      rec =>
        rec &&
        !['skipped', '已跳过', 'dismissed', '未采纳'].includes(rec.state) &&
        rec.verb !== '跳过' &&
        rec.kind !== 'skip'
    )
  )
    return true;
  if (
    (batch?.items || []).some(
      it => it.runId === run.runId && (it.state === 'pending' || it.state === '尚未发布')
    )
  )
    return true;
  return false;
}

export function subtaskRecoveryButtons(run, batchId = '', batch = null, style = 'inline-action') {
  if (!run?.runId) return '';
  const status = run.status;
  const pausedOrStopped = [
    'waiting',
    'stopped',
    'interrupted',
    '已暂停',
    '已停止',
    '已中断',
  ].includes(status);
  const failed = ['failed', '执行失败', '失败'].includes(status);
  if (!pausedOrStopped && !failed) return '';
  const attrs = dat('run-id', run.runId) + (batchId ? ' ' + dat('batch-id', batchId) : '');
  if (pausedOrStopped) {
    return (
      b('继续执行', 'history-run-control', attrs + ' data-control="continue_run"', style) +
      (hasSubtaskCandidates(run, batch)
        ? b(
            '先行送审已提候选',
            'history-run-control',
            attrs + ' data-control="review_partial"',
            style
          )
        : '')
    );
  }
  return b('重新执行任务', 'history-run-control', attrs + ' data-control="retry_run"', style);
}

const sources = [
  ['all', '全部'],
  ['followup', '采集管理步骤 2'],
  ['manual_batch', '手工批量'],
  ['single', '单资料'],
];
const statuses = [
  ['all', '全部'],
  ['decision', '需我确认'],
  ['publish', '待发布'],
  ['system', '异常与待修订'],
  ['running', '进行中'],
  ['completed', '已完成'],
  ['stopped', '已停止'],
];
const verbs = {
  create: '新建',
  update: '更新',
  evidence: '补证',
  skip: '跳过',
  unknown: '处理方式未记录',
};
const states = {
  adopted: '已发布',
  accepted: '已发布',
  pending: '尚未发布',
  dismissed: '未采纳',
  superseded: '已由后续建议替代',
  skipped: '已跳过',
};
const verdicts = {
  passed: '审查通过',
  changes_requested: '要求返工',
  needs_human: '待业务确认',
  running: '审查中',
  error: '审查未完成',
  not_applicable: '无候选',
};
const outcomes = {
  completed: '执行完成',
  interrupted: '执行中断',
  failed: '执行失败',
  running: '执行中',
};
const dat = (name, id) => 'data-' + name + '="' + e(id) + '"';
const paneState = new Map(),
  filters = new Map();
function panel(id) {
  if (!paneState.has(id)) paneState.set(id, { selected: null, fold: false, expanded: true });
  return paneState.get(id);
}
export function historyFilter(ontology) {
  if (!filters.has(ontology))
    filters.set(ontology, { text: '', source: 'all', status: 'all', page: 0, scroll: 0 });
  return filters.get(ontology);
}
const selector = (id, options, current, label) =>
  '<label>' +
  label +
  '<select id="' +
  id +
  '">' +
  options
    .map(
      ([k, v]) =>
        '<option value="' +
        e(k) +
        '" ' +
        (current === k ? 'selected' : '') +
        '>' +
        e(v) +
        '</option>'
    )
    .join('') +
  '</select></label>';
function role(name, review = false) {
  return `<span class="rh-role ${review ? 'rh-role-review' : ''}">${icon(review ? 'shield' : 'agent')}${e(name || '执行 Agent 未记录')}</span>`;
}
const gauge = (n, key, fmt) => {
  const s = collect(n, key);
  return (s.partial ? '已记录 ' : '') + fmt(s.value);
};
const tokenHeading = 'Token（万）';
const numericHeadings = new Set(['Agent 并发数', '耗时', '模型用时', tokenHeading]);
const formatStampCell = value => {
  const text = stamp(value);
  const parts = String(text || '').split(' ');
  if (parts.length === 2 && parts[0].includes('/')) {
    return `<span class="rh-time-cell"><span>${e(parts[0])}</span><small>${e(parts[1])}</small></span>`;
  }
  return `<span class="rh-time-cell">${e(text)}</span>`;
};
const formatBatchSubtitle = row => {
  const parts = [];
  if (row.batch && row.totalCount > 0) parts.push(`${row.totalCount} 项任务`);
  const preview = row.sourcePreview?.length
    ? row.sourcePreview[0]
    : row.sources?.length
      ? row.sources[0]?.title
      : '';
  const totalSources = row.sourceCount || row.sources?.length || 0;
  if (preview) {
    parts.push(totalSources > 1 ? `${preview} 等 ${totalSources} 份` : preview);
  } else if (totalSources > 0) {
    parts.push(`${totalSources} 份资料`);
  }
  if (!parts.length) return '';
  const summary = parts.join(' · ');
  return `<small class="rh-batch-sub" title="${e(summary)}">${e(summary)}</small>`;
};
const table = (headings, body, name = '') =>
  `<div class="rh-table-wrap"><table class="rh-table ${name}"><thead><tr>${headings
    .map(label => {
      const cls = numericHeadings.has(label)
        ? ' class="rh-number"'
        : label === '操作'
          ? ' class="rh-actions-head"'
          : '';
      return `<th scope="col"${cls}>${label}</th>`;
    })
    .join('')}</tr></thead><tbody>${body}</tbody></table></div>`;
const sourceButton = s =>
  s?.id
    ? b(
        e(s.title || s.id),
        'agent-source',
        dat('id', s.id) + ' ' + dat('snapshot', s.snapshotId || ''),
        'content-link'
      )
    : '';
function resolveAgentIdentity(state, value, live = false) {
  const item = agentDirectory(state.data).find(agent => agent.id === value.id);
  if (live && item) return item;
  return { ...item, ...value, name: value.name || item?.name || 'Agent 未记录' };
}

function renderRunAgentCell(state, participants, live, isBatch) {
  const resolved = participants.map(person => {
    const info = resolveAgentIdentity(state, person, live);
    return {
      info,
      usage: person,
      card: {
        id: info.id || person.id || '',
        name: info.name,
        icon: info.icon || 'robot',
        tone: info.tone || '',
        role: info.role || person.role || '',
        model: person.model || info.model || '未记录',
        effort: person.effort || info.effort || '未记录',
        runs: Number.isFinite(person.runs) ? person.runs : isBatch ? null : 1,
        tokens: Number.isFinite(person.tokens) ? person.tokens : null,
        durationMs: Number.isFinite(person.durationMs) ? person.durationMs : null,
      },
    };
  });
  const hasOverflow = resolved.length > 3;
  const visible = hasOverflow ? resolved.slice(0, 2) : resolved;
  const overflow = resolved.length - visible.length;
  const itemsHtml = visible
    .map(({ info, usage, card }) => {
      const base = agentIdentity(info, { usage });
      return base.replace(
        '<span class="agent-identity',
        `<span data-rich-popover="1" data-agent-card="${e(JSON.stringify(card))}" class="agent-identity`
      );
    })
    .join('');
  const moreHtml =
    overflow > 0
      ? `<span class="rh-agent-more" tabindex="0" data-rich-popover="1" data-agents-all="${e(
          JSON.stringify(resolved.map(r => r.card))
        )}">+${overflow} 更多（共 ${resolved.length} 个）</span>`
      : '';
  return `<div class="rh-agents-stack">${itemsHtml}${moreHtml}</div>`;
}

function list(state, tools, extra) {
  const f = historyFilter(state.ontology);
  const query = f.text.trim().toLocaleLowerCase();
  const matchingStatus = (actual, wanted, row = {}) =>
    wanted === 'all' ||
    (wanted === 'decision' && (row.decisionCount || 0) > 0) ||
    (wanted === 'publish' && (row.publishCount || 0) > 0) ||
    (wanted === 'system' && (row.systemCount || 0) > 0) ||
    actual === wanted ||
    (wanted === 'running' &&
      (activeRunStatus(actual) || ['执行中', '进行中', '审查中', '排队中'].includes(actual))) ||
    (wanted === 'completed' && ['partial', '已发布', '已完成', '部分完成'].includes(actual)) ||
    (wanted === 'stopped' &&
      ['waiting', '已停止', '已暂停', '已取消', '连接中断'].includes(actual));
  const batchRows = (state.batchIndex || [])
    .filter(
      batch =>
        (f.source === 'all' || batch.triggerType === f.source) &&
        matchingStatus(batch.status, f.status, batch) &&
        [batch.title, batch.triggerLabel].some(value => value?.toLocaleLowerCase().includes(query))
    )
    .map(batch => ({ ...batch, batch: true }));
  const legacyRows = (state.runIndex || []).filter(
    run =>
      ['all', 'single'].includes(f.source) &&
      matchingStatus(run.status, f.status, run) &&
      [run.title, ...(run.sources || []).map(source => source.title)].some(value =>
        value?.toLocaleLowerCase().includes(query)
      )
  );
  const rows = [...batchRows, ...legacyRows].sort(
    (a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0)
  );
  const pages = Math.max(1, Math.ceil(rows.length / 20));
  f.page = Math.min(f.page, pages - 1);
  const body = rows
    .slice(f.page * 20, f.page * 20 + 20)
    .map(row => {
      const action = row.batch ? 'agent-batch' : 'agent-run';
      const attrs = dat('id', row.id);
      const live = isRunningTask(row.status);
      const participants = row.agentIds || [
        { id: 'ontology-manager', name: row.agent, model: row.model, effort: row.effort },
        ...(row.reviewer
          ? [
              {
                id: 'independent-reviewer',
                name: typeof row.reviewer === 'string' ? row.reviewer : '独立审查员',
                model: row.reviewModel,
                effort: row.reviewEffort,
              },
            ]
          : []),
      ];
      const progress =
        live && row.totalCount != null ? `进行中（${row.doneCount ?? 0}/${row.totalCount}）` : null;
      const subtitle = formatBatchSubtitle(row);
      const rawDuration = row.durationMs;
      const rawTokens = row.totalTokens ?? row.totals?.tokens;
      const durationTitle = Number.isFinite(rawDuration)
        ? ` title="${e(duration(rawDuration))}"`
        : '';
      const tokenTitle = Number.isFinite(rawTokens) ? ` title="${e(wan(rawTokens))} 万"` : '';
      return `<tr><td class="rh-title-cell">${b(e(row.title || '执行记录'), action, attrs, 'content-link')}${subtitle}</td>
      <td class="rh-source-col">${e(row.triggerLabel || (row.replay ? '隔离回放' : '单次运行'))}</td>
      <td class="rh-agents-col">${renderRunAgentCell(state, participants, live, Boolean(row.batch))}</td>
      <td class="rh-number">${e(row.concurrency ?? (row.batch ? '—' : 1))}</td>
      <td>${canonicalStatusBadge(row.status, progress)}</td><td>${formatStampCell(row.createdAt)}</td>
      <td class="rh-number"${durationTitle}>${compactDuration(rawDuration)}</td><td class="rh-number"${tokenTitle}>${compactWan(rawTokens)}</td>
      <td class="rh-actions"><div class="rh-actions-group">${
        [
          row.firstDecisionId
            ? b(
                '去确认',
                'history-issue',
                dat('id', row.firstDecisionId) + ' data-type="decision"',
                'inline-action is-warning'
              )
            : '',
          row.firstPublishId
            ? b(
                '去发布',
                'history-issue',
                dat('id', row.firstPublishId) + ' data-type="publish"',
                'inline-action is-success'
              )
            : '',
          row.firstSystemId
            ? b(
                '异常详情',
                'history-issue',
                dat('id', row.firstSystemId) + ' data-type="system"',
                'inline-action danger'
              )
            : '',
          row.batch && live ? b('停止', 'history-stop-batch', attrs, 'inline-action danger') : '',
        ]
          .filter(Boolean)
          .join('') || '<span class="small muted">—</span>'
      }</div></td></tr>`;
    })
    .join('');
  const openDecisions = state.runIssues?.decisions || [];
  const openPublishables = state.runIssues?.publishables || [];
  const openSystems = state.runIssues?.systems || [];
  const policy = state.publicationPolicy || state.data?.publicationPolicy || null;
  const quickSweep = openDecisions.length
    ? b(
        `待确认（${openDecisions.length}）`,
        'history-issue',
        dat('id', openDecisions[0].id) + ' data-type="decision"',
        'secondary'
      )
    : '';
  const quickPublish = openPublishables.length
    ? b(`待发布（${openPublishables.length}）`, 'history-publish-batch', '', 'secondary')
    : '';
  const statusOptions = statuses.map(([k, label]) => [
    k,
    k === 'decision' && openDecisions.length
      ? `${label}（${openDecisions.length}）`
      : k === 'publish' && openPublishables.length
        ? `${label}（${openPublishables.length}）`
        : k === 'system' && openSystems.length
          ? `${label}（${openSystems.length}）`
          : label,
  ]);
  const ontologies =
    state.data.ontologies || state.data.records?.filter(r => r.kind === 'ontology') || [];
  const secondaryActions = [quickSweep, quickPublish].filter(Boolean).join('');
  const actionBar =
    tools && typeof tools === 'object'
      ? listActions({
          tools: tools.tools || utilityButton('刷新记录', 'agent-refresh'),
          secondary: [secondaryActions, tools.secondary || ''].filter(Boolean).join(''),
          primary: tools.primary || '',
        })
      : typeof tools === 'string' && tools.includes('list-actions')
        ? `<div class="list-actions" role="group" aria-label="列表操作">${secondaryActions}${tools}</div>`
        : listActions({
            tools: tools || utilityButton('刷新记录', 'agent-refresh'),
            secondary: secondaryActions,
          });
  return `<div class="workspace-body"><div class="rh-toolbar workspace-filter list-filter-row"><div class="rh-filter-controls">
    ${searchInput({ id: 'history-search', value: f.text, placeholder: '搜索任务批次' })}
    ${selector(
      'agent-run-ontology',
      ontologies.map(r => [r.id, r.name]),
      state.ontology,
      '本体'
    )}
    ${selector('history-source', sources, f.source, '触发来源')}${selector('history-status', statusOptions, f.status, '状态')}
    </div>${actionBar}</div>
    <section class="rh-paper rh-list">${table(
      [
        '任务批次',
        '触发来源',
        '参与 Agent',
        'Agent 并发数',
        '状态',
        '发起时间',
        '耗时',
        tokenHeading,
        '操作',
      ],
      body ||
        '<tr><td colspan="9" class="empty">' +
          (query || f.source !== 'all' || f.status !== 'all'
            ? `<p>没有匹配的执行记录</p>${b('清除筛选', 'history-clear-filter', '', 'inline-action')}`
            : '还没有执行记录') +
          '</td></tr>'
    )}
    ${pages > 1 ? `<div class="pagination"><span>${rows.length} 项</span><div class="pagination-controls">${b('上一页', 'history-page', 'data-step="-1" ' + (!f.page ? 'disabled' : ''))}第 ${f.page + 1} / ${pages} 页${b('下一页', 'history-page', 'data-step="1" ' + (f.page + 1 === pages ? 'disabled' : ''))}</div></div>` : ''}</section>${extra || ''}</div>`;
}

function formatSystemIssueForAi(issue) {
  const lines = [
    '请帮我排查陆离工作台系统异常：',
    `- 任务 ID：${issue.runId || ''}`,
    ...(issue.batchId ? [`- 批次 ID：${issue.batchId}`] : []),
    `- 标题：${issue.title || '系统异常'}`,
    `- 状态：${issue.phase || '任务暂停'}`,
    `- 说明：${issue.summary || ''}`,
    ...(issue.lastSaveError ? [`- 系统提示：${issue.lastSaveError}`] : []),
  ];
  return lines.join('\n');
}

function renderIssueLine(issue) {
  const isSys = issue.type === 'system';
  const isPub = issue.type === 'publish';
  const label = isSys
    ? issue.issueLabel || '系统异常'
    : isPub
      ? '待发布 · 审查已通过'
      : '需业务确认';
  const rawText = isSys
    ? issue.summary || issue.title
    : isPub
      ? `${issue.title || '待发布候选'}（已通过审查 ${issue.recordIds?.length || 0} 项，等待确认发布）`
      : issue.description;
  const cleaned = humanizeDecisionText(rawText || '');
  const text = cleaned.text || rawText || '';
  const diag =
    isSys && issue.runId
      ? `<details class="rh-issue-diag"><summary>诊断 ID</summary><code class="rh-issue-id" title="完整任务 ID：${e(issue.runId)}">${e(issue.runId)}</code></details>`
      : '';
  const btn = isSys
    ? `<div class="rh-issue-actions">${b(
        '复制 ID 给 AI',
        'history-issue-copy',
        dat('id', issue.id),
        'secondary'
      )}${b(
        '详情',
        'history-issue',
        dat('id', issue.id) + ' data-type="system"',
        'inline-action'
      )}</div>`
    : isPub
      ? `<div class="rh-issue-actions">${b('去发布', 'history-issue', dat('id', issue.id) + ' data-type="publish"', 'primary')}</div>`
      : `<div class="rh-issue-actions">${b('去确认', 'history-issue', dat('id', issue.id) + ' data-type="decision"', 'primary')}</div>`;
  const tone = isSys ? 'is-error' : isPub ? 'is-success' : 'is-warning';
  return `<div class="rh-issue-line ${tone}"><div class="rh-issue-text"><span class="badge ${tone}">${label}</span><span class="rh-issue-summary">${e(text)}</span>${diag}</div>${btn}</div>`;
}

function issueStrip(issues = []) {
  if (!issues?.length) return '';
  const nonSys = issues.filter(i => i.type !== 'system');
  const sys = issues.filter(i => i.type === 'system');
  const visibleSys = sys.slice(0, 2);
  const foldedSys = sys.slice(2);
  return `<div class="rh-issue-strip">${nonSys.map(renderIssueLine).join('')}${visibleSys.map(renderIssueLine).join('')}${
    foldedSys.length
      ? `<details class="rh-issue-more"><summary>展开其余 ${foldedSys.length} 条待处理记录（共 ${sys.length} 条）</summary><div class="rh-issue-more-list">${foldedSys.map(renderIssueLine).join('')}</div></details>`
      : ''
  }</div>`;
}

function unarchivedNotesView(notes = []) {
  if (!notes?.length) return '';
  return `<section class="rh-paper rh-batch-panel rh-notes-panel"><div class="rh-panel-head"><h3>未收录资料说明</h3><span class="small muted">仅作范围备注，不阻塞发布</span></div><ul class="rh-notes-list">${notes
    .map(note => `<li>${e(note)}</li>`)
    .join('')}</ul></section>`;
}

function entries(r, state, title = '逐条处理结果') {
  const names = new Map((r.sources || []).map(s => [s.id, s.title]));
  const items = r.items || [];
  return `<section class="rh-section"><h3>${title}${items.length ? ' · ' + items.length + ' 项' : ''}</h3>${
    items.length
      ? items
          .map(it => {
            const a = it.after,
              refs = it.evidence || a?.evidence || [];
            const linked = (state.data?.records || []).some(k => k.id === it.id);
            const overview =
              (state.data?.records || []).find(k => k.id === state.ontology)?.overview || '';
            return `<details class="notice-row"><summary>${e(verbs[it.kind] || verbs.unknown)}　${e(it.name)}　<span class="muted">${e(states[it.state] || '状态未记录')}</span></summary>
      ${it.before ? '<p><b>原有内容</b>　' + e(it.before.text || it.before.name) + '</p>' : it.kind === 'update' || it.kind === 'evidence' ? '<p class="scope">旧版本正文未记录</p>' : ''}
      ${a ? '<p><b>本次内容</b>　' + e(a.text || a.name) + '</p>' : ''}
      ${it.reason ? '<p>' + e(it.reason) + '</p>' : ''}${(it.issues || []).map(i => '<p>返工原因　' + e(i) + '</p>').join('')}
      ${refs.map(ev => '<p>' + b(e(names.get(ev.sourceId) || ev.sourceId || '引用原文'), 'evidence', dat('source', ev.sourceId) + ' ' + dat('snapshot', ev.snapshotId) + ' ' + dat('block', ev.blockId || '') + ' ' + dat('image', ev.imageId || ev.mediaId || ''), 'content-link') + '　' + e(ev.quote || ev.excerpt || '') + '</p>').join('')}
      ${it.state === 'pending' && it.proposalId ? b('查看候选及依据', 'agent-proposal', dat('id', it.proposalId), 'inline-action') : ''}
      ${it.state === 'adopted' && linked ? b('查看已发布知识', 'open-record', dat('id', it.id), 'inline-action') : ''}
      ${it.state === 'adopted' && overview.includes('knowledge:' + it.id + ')') ? b('查看引用综述', 'history-overview', '', 'inline-action') : ''}</details>`;
          })
          .join('')
      : '<p class="scope">没有已归档的逐条处理结果。</p>'
  }</section>`;
}

function historyHref(ontology, id, batch = false) {
  return e(
    routeHash({
      module: 'agents',
      view: 'agents',
      agentTab: 'runs',
      ontology,
      id,
      batch: batch ? '1' : undefined,
    })
  );
}

function detailToolbar(upstream = '', stop = '') {
  const back = b('← 返回执行记录', 'history-back', '', 'inline-action');
  const refresh = b(
    icon('refresh') + '<span>刷新进度</span>',
    'agent-refresh-progress',
    'id="history-refresh"'
  );
  return `<div class="rh-back rh-heading"><div class="head-actions">${back}${upstream}</div>
    <div class="head-actions"><span id="history-refresh-status" class="small muted" role="status"></span>${refresh}${stop}</div></div>`;
}

function taskActions(raw, ontology) {
  const r = raw.history;
  if (!r || raw.replay || r.status === '已发布') return '';
  const id = dat('id', r.id);
  if (isRunningTask(raw.status))
    return (
      reviewWaitView(r.id, raw.reviewWait) +
      b('补充要求', 'agent-instruct', id) +
      b('停止', 'agent-stop', id)
    );
  const hasIssues = Boolean(raw.issues?.length);
  const questions =
    raw.hasOpenQuestions && !hasIssues
      ? `<a class="content-link" href="${e(routeHash({ module: 'agents', view: 'agents', agentTab: 'runs', ontology, status: 'decision' }))}">查看待确认事项</a>`
      : '';
  if (raw.reviewProgress?.checkpoint || raw.reviewCheckpoint)
    return questions + b('指定修订条目', 'agent-directed', id);
  const pausedOrStopped =
    ['waiting', 'stopped', 'interrupted'].includes(raw.status) ||
    ['已暂停', '已停止', '已中断'].includes(r.status);
  const hasPendingCandidates =
    Boolean(raw.hasPendingProposals || raw.pendingProposalCount > 0) ||
    (r.items || []).some(it => it.state === 'pending' || it.state === '尚未发布');
  if (pausedOrStopped) {
    const attrs = dat('run-id', r.id) + (raw.batchId ? ' ' + dat('batch-id', raw.batchId) : '');
    return (
      questions +
      b('继续执行', 'agent-continue', id) +
      (hasPendingCandidates
        ? b(
            '先行送审已提候选',
            'history-run-control',
            attrs + ' data-control="review_partial"',
            'secondary'
          )
        : '')
    );
  }
  const failed = raw.status === 'failed' || r.status === '执行失败' || r.status === '失败';
  if (failed) {
    const attrs = dat('run-id', r.id) + (raw.batchId ? ' ' + dat('batch-id', raw.batchId) : '');
    return (
      questions + b('重新执行任务', 'history-run-control', attrs + ' data-control="retry_run"')
    );
  }
  if (hasIssues) return '';
  return questions || b(raw.status === 'completed' ? '再次执行' : '继续执行', 'agent-continue', id);
}

function detail(state, raw) {
  const idx = state.runIndex || [],
    r = raw.history;
  if (!r)
    return '<div class="workspace-body"><p class="scope" role="status">正在读取执行记录…</p></div>';
  const meta = idx.find(i => i.id === r.id);
  const view = { ...r, title: meta?.title || r.title, group: meta?.group || r.group };
  const p = panel(r.id),
    rounds = [
      ...new Set([
        ...Array.from({ length: r.roundCount }, (_, i) => i + 1),
        ...r.calls.map(c => c.round),
      ]),
    ];
  if (!rounds.includes(p.selected)) p.selected = rounds[0];
  const rows = rounds
    .map(n => {
      const calls = r.calls.filter(c => c.round === n),
        audits = calls.filter(c => c.stage === 'review'),
        last = audits.at(-1);
      const starts = calls.map(c => c.start).filter(Number.isFinite),
        ends = calls.map(c => c.end).filter(Number.isFinite);
      const endpoints =
        starts.length || ends.length
          ? (starts.length < calls.length || ends.length < calls.length ? '已记录 ' : '') +
            stamp(starts.length ? Math.min(...starts) : null) +
            ' – ' +
            stamp(ends.length ? Math.max(...ends) : null)
          : '时间未记录';
      return `<tr data-action="history-round" data-round="${n}" class="${n === p.selected ? 'selected' : ''}"><td>${b(roundLabel(n), 'history-round', dat('round', n) + ' aria-pressed="' + (n === p.selected) + '"', 'inline-action')}</td><td>${e(verdicts[last?.review?.verdict] || (!audits.length ? '无独立审查记录' : '结论未记录'))}</td><td>${e(endpoints)}</td><td class="rh-number">${gauge(calls, 'duration', duration)}</td><td class="rh-number">${gauge(calls, 'tokens', wan)}</td><td>${[
        false,
        true,
      ]
        .map(review => {
          const group = calls.filter(c => (c.stage === 'review') === review);
          return group.length
            ? b(
                review ? '审查记录' : '执行记录',
                'history-call',
                dat('key', group[0].key),
                'inline-action'
              )
            : '';
        })
        .join(' ')}</td></tr>`;
    })
    .join('');
  const parentLink = raw.batchId
    ? `<a class="content-link" href="${historyHref(state.ontology, raw.batchId, true)}">查看所属批次</a>`
    : '';
  const ontologyName =
    (state.data?.ontologies || state.data?.records || []).find(o => o.id === state.ontology)
      ?.name ||
    state.ontology ||
    '当前本体';
  const participantsHtml = [
    agentIdentity(
      resolveAgentIdentity(
        state,
        { id: 'ontology-manager', name: r.agent || '本体管理 Agent' },
        isRunningTask(raw.status)
      )
    ),
    ...(r.reviewer
      ? [
          agentIdentity(
            resolveAgentIdentity(
              state,
              {
                id: 'independent-reviewer',
                name: typeof r.reviewer === 'string' ? r.reviewer : '独立审查员',
              },
              isRunningTask(raw.status)
            )
          ),
        ]
      : []),
  ].join('');
  const overview = [
    ['目标本体', e(ontologyName)],
    ['参与 Agent', `<div class="rh-agents-inline">${participantsHtml}</div>`],
    ['轮次与调用', e(`${r.roundCount} 轮 · ${r.calls.length} 次调用`)],
    ['发起时间', e(stamp(r.createdAt))],
    ['模型用时', e(gauge(r.calls, 'duration', duration))],
    [
      '总 Token（万）',
      e(`${r.partial && r.totals.tokens != null ? '已记录 ' : ''}${wan(r.totals.tokens)}`),
    ],
  ];
  const unarchived = (
    raw.unarchivedNotes?.length
      ? raw.unarchivedNotes
      : (raw.gaps || []).map(g => (typeof g === 'string' ? g : g?.description || g?.reason))
  ).filter(Boolean);
  const actions = taskActions(raw, state.ontology);
  return `<div class="workspace-body rh-batch-detail">${detailToolbar(parentLink)}
    <section class="rh-paper rh-batch-panel" aria-label="任务概览"><div class="rh-heading rh-panel-head">
      <h2>${e(view.title)}</h2><div class="head-actions">${canonicalStatusBadge(raw.status || r.status, r.replay ? '隔离回放 · 只读' : '')}${actions}</div></div>
      <dl class="rh-meta-strip">${overview.map(([label, value]) => `<div>${field(label, value ?? '未记录')}</div>`).join('')}</dl>
      ${r.sources.length ? `<details class="rh-sources"><summary>来源资料（${r.sources.length}） · ${e(r.sources[0].title)}</summary>${r.sources.map(s => '<p>' + sourceButton(s) + '</p>').join('')}</details>` : ''}
      ${raw.knowledgeTargets?.length ? '<details class="rh-sources"><summary>本次核对知识（' + raw.knowledgeTargets.length + '）</summary>' + raw.knowledgeTargets.map(k => '<p>' + b(e(k.name), 'open-record', dat('id', k.id), 'content-link') + '</p>').join('') + '</details>' : ''}
      ${issueStrip(raw.issues)}
      ${r.result ? '<details class="rh-sources"><summary>任务结果</summary><p class="prose">' + e(r.result) + '</p></details>' : ''}
      ${raw.error ? '<p class="form-error">' + e(raw.error) + '</p>' : ''}</section>
    <section class="rh-paper rh-batch-panel"><div class="rh-panel-head"><h3>每轮执行与用量</h3></div>${table(['轮次', '审查结果', '起止时间（北京时间）', '模型用时', tokenHeading, '记录'], rows || '<tr><td colspan="6">尚无已记录的调用</td></tr>')}</section>
    <section class="rh-paper rh-batch-panel">${chart(view, idx, rounds, p.selected, p.fold)}</section>
    <section class="rh-paper rh-batch-panel">${entries(r, state, '逐条产出结果')}${raw.taskType === 'overview' && r.items?.some(i => i.state === 'adopted') ? b('查看已发布综述', 'history-overview', '', 'content-link') : ''}</section>
    ${unarchivedNotesView(unarchived)}
    ${r.unassigned?.length ? '<section class="rh-paper rh-batch-panel"><details><summary>未关联到调用的历史消息（' + r.unassigned.length + '）</summary>' + messages(r.unassigned, r.agent) + '</details></section>' : ''}
    ${raw.replay ? '<section class="rh-paper rh-batch-panel"><details><summary>回放原始记录</summary><div class="wb-md-prose">' + renderReadingMarkdown(raw.body, { prefix: 'agent-replay' }) + '</div></details></section>' : ''}</div>`;
}
const batchRows = batch => {
  const { prep, step2Runs, wrap, overview } = batch?.steps || {};
  return [
    ...(prep
      ? [{ ...prep, key: prep.key || 'prep', kind: 'prep', badge: '步骤 1', title: '准备工作' }]
      : []),
    ...(step2Runs || []),
    ...(wrap
      ? [{ ...wrap, key: wrap.key || 'wrap', kind: 'wrap', badge: '步骤 3', title: '结果汇总' }]
      : []),
    ...(overview || []),
  ];
};

function batchAgent(state, batch, row) {
  const participant = batch.agentIds?.find(agent => agent.id === row.agentId);
  return resolveAgentIdentity(
    state,
    { ...participant, id: row.agentId, name: row.call?.actor || participant?.name },
    activeRunStatus(batch.status)
  );
}

const asText = value => {
  if (value == null || value === '') return '';
  if (typeof value !== 'object') return String(value);
  return JSON.stringify(value, null, 2);
};
const titleWithVersion = row => [row.title, row.version].filter(Boolean).join(' · ');
const clip = (value, tooltip = value) =>
  `<span class="rh-clip"${tooltip ? ` title="${e(tooltip)}" data-tip="${e(tooltip)}"` : ''}>${e(value || '—')}</span>`;
const field = (label, value) => `<dt>${label}</dt><dd>${value ?? '未记录'}</dd>`;

function partialOutcome(batch) {
  if (batch.status !== 'partial') return '';
  const tasks = (batch.incompleteTasks || []).map(task => {
    const gaps = task.gaps || [];
    const link = task.runId
      ? `<a class="content-link" href="${historyHref(batch.ontologyId, task.runId)}">${task.taskType === 'extract' ? '打开这次提炼任务' : '打开任务详情'}</a>`
      : '';
    return `<div><strong>${e(task.title)}</strong> · ${task.phase ? e(task.phase) : canonicalStatusBadge(task.status)}
      ${task.summary ? `<p>${e(task.summary)}</p>` : ''}
      ${gaps.length ? `<details><summary>资料缺口（${gaps.length} 项）</summary><ul>${gaps.map(gap => '<li>' + e(gap) + '</li>').join('')}</ul></details>` : ''}${link}</div>`;
  });
  const fallback =
    batch.incompleteTasks &&
    batch.steps?.step2Runs?.some(run => run.kind === 'execute' && run.runId)
      ? '批次结束时有任务未完成。点击执行步骤中的任务名称，可以查看最新进度。'
      : '批次结束时有任务未完成。历史记录中未保存具体原因。';
  return `<section class="rh-outcome"><h3>部分完成原因</h3>${tasks.join('') || '<p>' + fallback + '</p>'}</section>`;
}

export function reviewWaitView(id, wait) {
  if (!wait) return '';
  const button = wait.target
    ? b(
        '仅本次换模型',
        'history-review-switch',
        dat('run-id', id) + ' ' + dat('thread-id', wait.threadId) + ' ' + dat('model', wait.target),
        'inline-action'
      )
    : '';
  return `<span class="small" role="status">审查已 ${e(wait.minutes)} 分钟无进展${wait.minutes < 15 ? '，仍在等待响应' : ''}</span>${button}`;
}

function batchDetail(state, batch) {
  const options = panel(batch.id);
  const runs = batchRows(batch);
  const { prep, wrap, overview: overviewRows } = batch.steps || {};
  const step2Runs = batch.steps?.step2Runs || [];
  const active = isRunningTask(batch.status);
  const count = batch.concurrency ?? 1;
  const syncLink = batch.syncRunId
    ? `<a class="content-link" href="${e(routeHash({ module: 'materials', view: 'collection', id: batch.syncRunId }))}">查看上游采集运行记录</a>`
    : '';
  const stepsTokens = collect(step2Runs, 'tokens');
  const incompleteStep = batch.incompleteTasks?.some(task =>
    step2Runs.some(row => row.runId === task.runId)
  );
  const step2Status = step2Runs.some(item => isRunningTask(item.status))
    ? 'running'
    : incompleteStep
      ? 'partial'
      : step2Runs.length && step2Runs.every(item => item.status === 'completed')
        ? 'completed'
        : active
          ? 'pending'
          : batch.status;
  const step2Progress =
    step2Status === 'running' && batch.totalCount != null
      ? `进行中（${batch.doneCount ?? 0}/${batch.totalCount}）`
      : null;
  const starts = step2Runs.map(run => run.call?.start).filter(Number.isFinite);
  const ends = step2Runs.map(run => run.call?.end).filter(Number.isFinite);
  const span = batch.timeline?.parallelSpan;
  const step2Duration = span
    ? span.end - span.start
    : starts.length && ends.length
      ? Math.max(...ends) - Math.min(...starts)
      : null;
  const row = (run, sub = false) => {
    const model = { model: run.model || run.call?.model, effort: run.effort || run.call?.effort };
    const data = dat('key', run.key);
    const canOpen = run.runId || run.call;
    const canStop = sub && isRunningTask(run.status) && run.runId;
    const recovery = sub ? subtaskRecoveryButtons(run, batch.id, batch, 'inline-action') : '';
    const title =
      run.kind === 'execute' && run.runId
        ? `<a class="content-link rh-clip" href="${historyHref(batch.ontologyId, run.runId)}" title="${e(titleWithVersion(run))}" data-tip="${e(titleWithVersion(run))}">${e(run.title || '任务详情')}</a>`
        : clip(run.title, titleWithVersion(run));
    return `<tr class="${sub ? 'is-step-sub' : 'is-step-parent'}" ${dat('step', run.key)}><td><div class="rh-step-title">
      <span class="badge ${run.kind === 'review' ? 'is-success' : run.kind === 'execute' ? 'is-primary' : ''}">${e(run.badge || '执行')}</span>
      ${title}</div></td>
      <td>${agentIdentity(batchAgent(state, batch, run), { usage: model, configure: !sub && !!agentDirectory(state.data).find(agent => agent.id === run.agentId) })}</td>
      <td>${canonicalStatusBadge(run.kind === 'review' && run.status === 'running' ? 'reviewing' : run.status)}</td><td>${reviewWaitView(run.runId, run.reviewWait) || clip(asText(run.summary))}</td>
      <td class="rh-number">${duration(run.durationMs)}</td><td class="rh-number">${wan(run.tokens)}</td>
      <td class="rh-actions">${canOpen ? b('详情', 'history-batch-call', data + ' data-tab="info"', 'inline-action') : ''}
        ${run.call ? b('会话记录', 'history-batch-call', data + ' data-tab="codex"', 'inline-action') : ''}
        ${canStop ? b('停止', 'history-stop-lane', dat('id', batch.id) + ' ' + dat('run-id', run.runId), 'inline-action danger') : ''}${recovery}</td></tr>`;
  };
  const step = `<tr class="is-step-parent"><td><div class="rh-step-title"><span class="badge">步骤 ${prep ? 2 : 1}</span>
    ${b(`${count > 1 ? '并发执行与核验' : '知识提炼与审查'} <span aria-hidden="true">${options.expanded ? '▾' : '▸'}</span>`, 'history-steps-toggle', `aria-expanded="${options.expanded}"`, 'inline-action rh-step-toggle')}</div></td>
    <td class="small muted">${step2Runs.length} 次 Agent 执行</td><td>${canonicalStatusBadge(step2Status, step2Progress || '')}</td>
    <td>Agent 并发数：${e(count)}</td><td class="rh-number">${duration(step2Duration)}</td>
    <td class="rh-number">${wan(stepsTokens.value)}</td><td class="rh-actions">${
      step2Status === 'running'
        ? b('停止全部', 'history-stop-batch', dat('id', batch.id), 'inline-action danger')
        : '—'
    }</td></tr>`;
  const overview = [
    [
      '目标本体',
      (state.data.ontologies || state.data.records || []).find(o => o.id === batch.ontologyId)
        ?.name || batch.ontologyId,
    ],
    ['触发来源', batch.triggerLabel],
    ['Agent 并发数', count],
    ['发起时间', stamp(batch.createdAt)],
    ['总耗时', duration(batch.durationMs)],
    ['总 Token（万）', wan(batch.totalTokens)],
  ];
  const stop = active ? b('停止整批', 'history-stop-batch', dat('id', batch.id), 'danger') : '';
  const batchSources = batch.sources || [];
  const batchOutput = batch.items?.length
    ? `<section class="rh-paper rh-batch-panel">${entries(
        { items: batch.items, sources: batchSources },
        state,
        '逐条产出结果'
      )}</section>`
    : '';
  return `<div class="workspace-body rh-batch-detail">${detailToolbar(syncLink, stop)}
    <section class="rh-paper rh-batch-panel" aria-label="批次概览"><div class="rh-heading rh-panel-head">
      <h2>${e(batch.title || '任务批次')}</h2>${canonicalStatusBadge(batch.status)}</div>
      <dl class="rh-meta-strip">${overview.map(([label, value]) => `<div>${field(label, e(value ?? '未记录'))}</div>`).join('')}</dl>
      ${batchSources.length ? `<details class="rh-sources"><summary>来源资料（${batchSources.length}） · ${e(batchSources[0].title)}</summary>${batchSources.map(s => '<p>' + sourceButton(s) + '</p>').join('')}</details>` : ''}
      ${issueStrip(batch.issues)}${batch.issues?.length ? '' : partialOutcome(batch)}</section>
    <section class="rh-paper rh-batch-panel"><div class="rh-panel-head"><h3>执行步骤</h3></div>
      ${table(
        ['步骤 / 任务', '执行 Agent', '动作状态', '处理摘要', '耗时', tokenHeading, '操作'],
        (prep ? row(runs[0]) : '') +
          step +
          (options.expanded ? step2Runs.map(run => row(run, true)).join('') : '') +
          (wrap ? row(runs.find(item => item.kind === 'wrap')) : '') +
          (overviewRows || []).map((ov, idx) => row(ov, idx > 0)).join(''),
        'rh-steps-table'
      )}</section>
    ${batchTimelineView(batch, options.fold)}${batchOutput}${unarchivedNotesView(batch.unarchivedNotes)}</div>`;
}

export function historyView(state, tools, extra) {
  if (!state.id)
    return state.runIndex === null && !state.batchIndex
      ? '<div class="workspace-body"><p class="scope" role="status">正在读取执行记录…</p></div>'
      : list(state, tools, extra);
  if (state.batchDetail?.id === state.id) return batchDetail(state, state.batchDetail);
  if (state.agentDetail?.id === state.id) return detail(state, state.agentDetail);
  return (
    '<div class="workspace-body"><div class="rh-back">' +
    b('← 返回执行记录', 'history-back', '', 'inline-action') +
    '</div><p class="scope" role="status">正在读取任务详情…</p></div>'
  );
}
function messages(list, actor) {
  return list.length
    ? list
        .map(
          m =>
            `<article class="notice-row"><strong>${e(m.type === 'message' ? actor : m.type === 'instruction' ? '用户' : '系统事件')}</strong>　<time>${stamp(m.createdAt)}</time><p class="prose">${e(m.text)}</p></article>`
        )
        .join('')
    : '<p class="scope">这次调用没有保存会话正文。</p>';
}
function drawer(run, call, dialog, tab = 'summary') {
  const targets = run.calls.filter(
    c => c.round === call.round && (c.stage === 'review') === (call.stage === 'review')
  );
  const q = call.review,
    review = call.stage === 'review';
  const field = (key, value) => '<dt>' + key + '</dt><dd>' + e(value ?? '未记录') + '</dd>';
  const safeCallResult =
    call.result && isInternalReasoningText(call.result)
      ? '已完成本轮调用（原始输出请查看「会话记录」页签）'
      : call.result;
  dialog.dataset.key = call.key;
  dialog.classList.add('rh-batch-drawer');
  dialog.innerHTML = `<div class="rh-drawer-head"><div>${role(call.actor, review)}<h2 id="rh-drawer-title">${roundLabel(call.round)} · ${review ? '审查记录' : '执行记录'}</h2></div>${drawerCloseButton('关闭调用详情')}</div>
    ${
      targets.length > 1
        ? `<div class="rh-drawer-subbar">${selector(
            'history-call-select',
            targets.map((c, i) => [
              c.key,
              c.phase + ' · ' + (c.start != null ? stamp(c.start) : '调用 ' + (i + 1)),
            ]),
            call.key,
            '本轮调用'
          )}</div>`
        : ''
    }
    <div class="view-segments" role="tablist" aria-label="记录详情">${[
      ['summary', '信息汇总'],
      ['messages', '会话记录'],
    ]
      .map(([key, label]) =>
        b(
          label,
          'history-drawer-tab',
          dat('tab', key) +
            ' id="history-tab-' +
            key +
            '" role="tab" aria-selected="' +
            (tab === key) +
            '" aria-controls="history-pane" tabindex="' +
            (tab === key ? 0 : -1) +
            '"',
          'view-segment ' + (tab === key ? 'active' : '')
        )
      )
      .join('')}</div>
    <div id="history-pane" role="tabpanel" aria-labelledby="history-tab-${tab}">${
      tab === 'messages'
        ? messages(call.messages || [], call.actor)
        : `
    <dl class="rh-fields">${field('结果', review ? verdicts[q?.verdict] || '审查结论未记录' : outcomes[call.outcome] || '执行结果未单独记录')}${q?.summary ? field('审查意见', q.summary) : safeCallResult ? field('执行结果', safeCallResult) : ''}
    ${(q?.findings || []).map(f => field('审查问题', f.description)).join('')}${field('执行模型', call.model)}${field('会话 ID', call.thread)}${call.thread ? '<dt></dt><dd>' + b('复制会话 ID', 'agent-copy-session', dat('id', call.thread), 'inline-action') + '</dd>' : ''}${field('开始时间', stamp(call.start))}${field('结束时间', stamp(call.end))}${field('模型用时', duration(call.duration))}${field('Token（万）', wan(call.tokens))}${field('输入（万）', wan(call.input))}${field('其中缓存命中（万）', wan(call.cached))}${field('输出（万）', wan(call.output))}</dl>`
    }</div>`;
}
function batchArtifacts(row) {
  const listText = item =>
    typeof item === 'object' && item
      ? [item.title || item.category || item.label, item.disposition, item.note || item.detail]
          .filter(Boolean)
          .join(' · ') || asText(item)
      : asText(item);
  const section = (title, content) =>
    `<section class="rh-drawer-section"><h3>${title}</h3>${content}</section>`;
  const listed = (title, items, { aggregate = false } = {}) => {
    if (!items?.length) return '';
    if (!aggregate) {
      return section(
        title,
        `<ul>${items.map(item => `<li>${e(listText(item))}</li>`).join('')}</ul>`
      );
    }
    const grouped = new Map();
    for (const item of items) {
      const text = listText(item) || '未命名来源';
      grouped.set(text, (grouped.get(text) || 0) + 1);
    }
    return section(
      title,
      `<ul>${[...grouped.entries()]
        .map(([text, count]) => `<li>${e(count > 1 ? `${text}（${count} 条）` : text)}</li>`)
        .join('')}</ul>`
    );
  };
  const diff = row.diffPreview;
  return [
    row.summary ? section('本步产物', `<p class="prose">${e(asText(row.summary))}</p>`) : '',
    listed('未派发（跳过与暂缓）明细', row.decisions, { aggregate: true }),
    listed('汇总收口结果', row.summaryItems),
    listed('上下文输入', row.contextItems),
    diff
      ? section(
          '改动前后原文对照',
          `<div class="rh-sides"><div><strong>旧版</strong><blockquote>${e(asText(diff.before) || '未记录')}</blockquote></div>
      <div><strong>新版</strong><blockquote>${e(asText(diff.after) || '未记录')}</blockquote></div></div>`
        )
      : '',
    row.records?.length
      ? section(
          '逐条处理结果',
          table(
            ['操作', '知识名称', '状态'],
            row.records
              .map(
                record =>
                  `<tr><td><span class="badge">${e(record.verb || verbs[record.kind] || '—')}</span></td>
        <td>${e(record.name || record.title || '未命名')}${record.reason ? `<small>${e(record.reason)}</small>` : ''}</td>
        <td>${e(states[record.state] || record.state || '未记录')}</td></tr>`
              )
              .join('')
          )
        )
      : '',
  ].join('');
}

function codexTurns(call) {
  const names = {
    prompt: '工作台唤起 Codex',
    tool: '工具调用',
    reply: 'Codex 回复',
    instruction: '用户补充要求',
    system: '系统事件',
  };
  const turns = call.turns?.length
    ? call.turns
    : (call.messages || []).map(message => ({
        kind:
          message.type === 'message'
            ? 'reply'
            : message.type === 'instruction'
              ? 'instruction'
              : 'system',
        createdAt: message.createdAt,
        body: message.text,
      }));
  return turns.length
    ? `<div class="rh-codex-stream">${turns
        .map(turn => {
          const label = names[turn.kind] || '会话记录';
          const time = turn.time || stamp(turn.createdAt, true);
          const actor =
            turn.actor && turn.actor !== label
              ? `<span class="small muted">${e(turn.actor)}</span>`
              : '';
          const body = `<div class="rh-turn-body">${e(asText(turn.body) || turn.summary || '正文未记录')}</div>`;
          return turn.kind === 'tool'
            ? `<details class="rh-codex-turn is-tool"><summary><strong>${label}</strong>${actor}
          <span>${e(turn.summary || '')}</span><time>${e(time)}</time></summary>${body}</details>`
            : `<article class="rh-codex-turn ${turn.kind === 'prompt' ? 'is-prompt' : ''}"><header>
          <strong>${label}</strong>${actor}<time>${e(time)}</time></header>${body}</article>`;
        })
        .join('')}</div>`
    : '<p class="scope">这次调用没有保存会话正文。</p>';
}

export function batchRunDrawerView(
  row,
  agent,
  tab = 'info',
  call = row.call,
  batchId = row.batchId || ''
) {
  const thread = call?.thread || call?.threadId;
  const copy = thread
    ? b('复制会话 ID', 'agent-copy-session', dat('id', thread), 'inline-action')
    : '';
  const recovery = subtaskRecoveryButtons(row, batchId, null, 'secondary');
  const tabs = [
    ['info', '信息与结果'],
    ['codex', 'Codex 会话记录'],
  ]
    .map(([key, label]) =>
      b(
        label,
        'history-drawer-tab',
        dat('tab', key) +
          ` id="history-tab-${key}" role="tab" aria-selected="${tab === key}" aria-controls="history-pane" tabindex="${tab === key ? 0 : -1}"`,
        'view-segment ' + (tab === key ? 'active' : '')
      )
    )
    .join('');
  const pair = [call?.model || row.model, call?.effort || row.effort]
    .map(value => e(value || '未记录'))
    .join(' · ');
  const code = thread ? `<code>${e(thread)}</code>` : '未记录';
  const facts = [
    ['执行 Agent', agentIdentity(agent)],
    ['任务版本', e(row.version || '未记录')],
    ['实际模型与强度', pair],
    ['Codex 会话 ID', code + ' ' + copy],
    [
      '起止时间 / 耗时',
      call
        ? `${stamp(call.start)} – ${stamp(call.end, true)} · ${duration(call.duration ?? call.durationMs ?? row.durationMs)}`
        : '未记录',
    ],
    ['Token 细项（万）', e(tokenBreakdown(call || {}, row.tokens))],
    ['调用结论', canonicalStatusBadge(call?.outcome || row.status)],
  ];
  return `<div class="rh-drawer-head"><h2 id="rh-drawer-title">${e(row.title || '执行详情')}</h2>${drawerCloseButton('关闭执行详情')}</div>
    <div class="view-segments" role="tablist" aria-label="执行详情">${tabs}</div>
    <div id="history-pane" role="tabpanel" aria-labelledby="history-tab-${tab}">
      ${
        tab === 'codex'
          ? call
            ? `<div class="rh-codex-meta">${agentIdentity(agent)}<span>${pair}</span><span>会话 ID ${code}</span>${copy}</div>
        ${codexTurns(call)}`
            : '<p class="scope">该步骤尚未发起 Codex 会话。</p>'
          : `<dl class="rh-fields">${facts.map(([key, value]) => field(key, value)).join('')}</dl>${batchArtifacts(row)}`
      }
    </div><footer class="rh-drawer-footer"><span class="small muted">单次 Agent 执行记录</span><div class="head-actions">${recovery}</div></footer>`;
}

function callForSegment(row, key) {
  if (!key) return row?.call;
  return (
    row?.calls?.find(call => call.key === key || call.id === key) ||
    (row?.call?.key === key || row?.call?.id === key ? row.call : null)
  );
}

const publishGroupHint = {
  human_edited: '人工编辑过的内容，默认不勾选，请展开核对变动后再勾选',
  evidence_reduced: '精简了失效或重复的旧依据，请展开核对移除项',
  protected_structural: '涉及结构或核心口径变动，请展开核对后再发布',
};

function defaultPubSelectedIds(queue = []) {
  return new Set(
    queue
      .filter(item => !item.targetChanged && item.publishCategory !== 'human_edited')
      .map(item => item.id)
  );
}

export function batchPublishDrawerView(queue = [], policy = null, uiState = {}) {
  const expandedIds =
    uiState.expandedIds instanceof Set
      ? uiState.expandedIds
      : new Set(queue[0] ? [queue[0].id] : []);
  const selectedIds =
    uiState.selectedIds instanceof Set ? uiState.selectedIds : defaultPubSelectedIds(queue);
  const diffMode =
    uiState.diffMode === 'split' || uiState.diffMode === 'inline' ? uiState.diffMode : 'auto';

  const groups = new Map();
  for (const item of queue) {
    const key = item.publishCategory || 'other';
    const label = item.publishLabel || (item.automaticEnabled ? '高风险或受保护项' : '待人工发布');
    if (!groups.has(label)) groups.set(label, { key, label, items: [] });
    groups.get(label).items.push(item);
  }
  const selectableItems = queue.filter(item => !item.targetChanged);
  const selectedCount = selectableItems.filter(item => selectedIds.has(item.id)).length;
  const policyNotice =
    policy && (!policy.enabled || policy.error)
      ? `<div class="rh-issue-line ${policy.error ? 'is-warning' : ''}"><span class="rh-issue-line-text">${
          policy.error
            ? `自动发布已开启，最近有一条受阻提示：${e(policy.error)}`
            : '当前本体未开启自动发布，已通过独立审查的知识将在此等待确认。'
        }</span>${b('配置独立审查员', 'agent-detail', 'data-id="independent-reviewer"', 'inline-action rh-nowrap-btn')}</div>`
      : '';

  const groupHtml = [...groups.values()]
    .map(({ key, label, items }, gIdx) => {
      const selectableInGroup = items.filter(item => !item.targetChanged);
      const checkedInGroup = selectableInGroup.filter(item => selectedIds.has(item.id)).length;
      const allChecked =
        selectableInGroup.length > 0 && checkedInGroup === selectableInGroup.length;
      const hint = publishGroupHint[key] || '已通过独立审查，可展开核对内容后批量发布';
      const rowsHtml = items
        .map(item => {
          const recCount = item.recordIds?.length || 1;
          const isExpanded = expandedIds.has(item.id);
          const isChecked = !item.targetChanged && selectedIds.has(item.id);
          const firstRec = item.records?.[0];
          const evNote = firstRec
            ? firstRec.beforeEvidenceCount != null &&
              firstRec.beforeEvidenceCount !== firstRec.evidenceCount
              ? `依据 ${firstRec.beforeEvidenceCount} → ${firstRec.evidenceCount} 处`
              : firstRec.evidenceCount
                ? `${firstRec.evidenceCount} 处依据`
                : ''
            : '';
          const meta = [item.publishReason, recCount > 1 ? `${recCount} 条知识` : '', evNote]
            .filter(Boolean)
            .join(' · ');
          const expandedHtml = isExpanded
            ? `<div class="rh-pub-expanded">
                ${
                  (item.records || [])
                    .map(rec =>
                      renderRecordDiffView(rec, {
                        diffMode,
                        showTitle: (item.records || []).length > 1,
                      })
                    )
                    .join('') || '<p class="small muted">暂无变动预览</p>'
                }
                <div class="rh-pub-expanded-actions">
                  ${b(
                    '不采纳此条',
                    'history-publish-dismiss',
                    dat('id', item.id) + ' data-from-batch="1"',
                    'secondary rh-compact-btn'
                  )}
                  ${
                    item.targetChanged
                      ? b(
                          '核对并刷新依赖',
                          'history-publish-refresh',
                          dat('id', item.id) +
                            ' ' +
                            dat('proposal-id', item.proposalId || '') +
                            ' ' +
                            dat('ontology', item.ontologyId || ''),
                          'secondary rh-compact-btn'
                        )
                      : b(
                          isChecked ? '取消勾选' : '确认无误，勾选发布',
                          'history-pub-check-toggle',
                          dat('id', item.id),
                          'secondary rh-compact-btn'
                        )
                  }
                </div>
              </div>`
            : '';
          return `<div class="rh-pub-row${item.targetChanged ? ' is-blocked' : ''}${isExpanded ? ' is-expanded' : ''}" data-pub-row="${e(item.id)}">
            <div class="rh-pub-row-top">
              <label class="rh-pub-check">
                <input type="checkbox" name="rh-pub-item" data-group="${gIdx}" value="${e(item.id)}" ${
                  item.targetChanged ? 'disabled' : isChecked ? 'checked' : ''
                }>
                <span class="rh-pub-main">
                  <span class="rh-pub-title-line">
                    <strong>${e(item.title || '待发布候选')}</strong>
                    ${item.businessObject ? `<span class="rh-biz-pill">${e(item.businessObject)}</span>` : ''}
                  </span>
                  <small class="muted">${e(item.targetChanged ? '关联对象已有更新，请展开核对并刷新依赖' : meta)}</small>
                </span>
              </label>
              <div class="rh-pub-row-actions">
                ${b(
                  isExpanded ? '收起改动 ▴' : '展开改动 ▾',
                  'history-pub-expand',
                  dat('id', item.id),
                  'inline-action rh-nowrap-btn'
                )}
                ${b('查看详情', 'history-issue', dat('id', item.id) + ' data-type="publish"', 'inline-action muted rh-nowrap-btn')}
              </div>
            </div>
            ${expandedHtml}
          </div>`;
        })
        .join('');
      return `<section class="rh-pub-group" data-pub-group="${gIdx}">
        <header class="rh-pub-group-head">
          <label><input type="checkbox" data-pub-group-toggle="${gIdx}" ${
            selectableInGroup.length ? (allChecked ? 'checked' : '') : 'disabled'
          }> <strong>${e(label)}（${items.length}）</strong></label>
          <span class="rh-pub-group-hint${key === 'human_edited' ? ' is-warning' : ''}">${e(hint)}</span>
        </header>
        <div class="rh-pub-group-list">${rowsHtml}</div>
      </section>`;
    })
    .join('');

  return `<div class="rh-drawer-head"><div><h2 id="rh-drawer-title">待发布知识（${queue.length}）</h2><p class="small muted">以下条目均已通过独立审查员核验，可展开核对正文改动与依据变化后勾选发布</p></div>${drawerCloseButton('关闭待发布抽屉')}</div>
    <div class="rh-issue-drawer-body">
      ${policyNotice}
      ${groupHtml || '<p class="muted">当前没有待发布知识。</p>'}
    </div>
    <p id="rh-issue-error" class="rh-drawer-error form-error" role="alert"></p>
    <footer class="rh-drawer-footer"><span class="small muted" id="rh-pub-selected-count">已选 ${selectedCount} / ${queue.length} 项</span><div class="head-actions">${b('关闭', 'history-close', '', 'secondary')}${b(
      `批量发布已选（${selectedCount}）`,
      'history-publish-batch-submit',
      selectedCount ? '' : 'disabled',
      'primary'
    )}</div></footer>`;
}

export function issueDrawerView(issue, queue = [], policy = null, uiState = {}) {
  const isSys = issue.type === 'system';
  const isPub = issue.type === 'publish';
  const diffMode =
    uiState.diffMode === 'split' || uiState.diffMode === 'inline' ? uiState.diffMode : 'auto';
  const refsExpanded = Boolean(uiState.refsExpanded);
  const pos = queue.findIndex(item => item.id === issue.id);
  const prev = pos > 0 ? queue[pos - 1] : null;
  const next = pos >= 0 && pos < queue.length - 1 ? queue[pos + 1] : null;
  const nav =
    queue.length > 1 && pos >= 0
      ? `<div class="head-actions"><span class="small muted">第 ${pos + 1} / ${queue.length} 项</span>${
          prev
            ? b(
                '上一项',
                'history-issue',
                dat('id', prev.id) + ' data-type="' + e(issue.type) + '"',
                'inline-action'
              )
            : ''
        }${
          next
            ? b(
                '下一项',
                'history-issue',
                dat('id', next.id) + ' data-type="' + e(issue.type) + '"',
                'inline-action'
              )
            : ''
        }${isPub ? b(`批量总览（${queue.length}）`, 'history-publish-batch', '', 'inline-action') : ''}</div>`
      : `<span class="small muted">${isSys ? '复制 ID 给 AI 排查' : isPub ? '审查通过后发布' : '确认后自动续跑发布'}</span>`;

  if (isPub) {
    const records = (issue.records || [])
      .map(
        rec =>
          `<div class="rh-pub-detail-card">${renderRecordDiffView(rec, {
            diffMode,
            showTitle: (issue.records || []).length > 1,
          })}</div>`
      )
      .join('');
    const subtitle = issue.publishReason
      ? `${issue.publishReason} · 确认后将写入正式知识库`
      : issue.automaticEnabled
        ? '本批涉及受保护或人工维护内容，需你确认后发布'
        : '已通过独立审查，确认后将写入正式知识库';
    const policyBanner =
      policy && !policy.enabled
        ? `<div class="rh-issue-line"><span class="rh-issue-line-text">自动发布当前已关闭，可前往独立审查员配置开启。</span>${b('去配置', 'agent-detail', 'data-id="independent-reviewer"', 'inline-action rh-nowrap-btn')}</div>`
        : '';
    const backBtn = queue.length
      ? b('← 返回批量总览', 'history-publish-batch', '', 'inline-action rh-nowrap-btn')
      : '';
    const catPill = issue.publishLabel
      ? `<span class="rh-status-pill${issue.publishCategory === 'human_edited' ? ' is-warning' : ''}">${e(issue.publishLabel)}</span>`
      : '';
    const bizPill = issue.businessObject
      ? `<span class="rh-biz-pill">${e(issue.businessObject)}</span>`
      : '';
    return `<div class="rh-drawer-head"><div class="rh-drawer-head-main"><div class="rh-drawer-kicker">${backBtn}${catPill}${bizPill}</div><h2 id="rh-drawer-title">${e(issue.title || '待发布候选')}</h2><p class="small muted">${e(subtitle)}</p></div>${drawerCloseButton('关闭待发布详情')}</div>
      <div class="rh-issue-drawer-body">
        ${policyBanner}
        ${issue.summary ? `<p class="rh-pub-summary">${e(issue.summary)}</p>` : ''}
        ${
          issue.targetChanged
            ? `<div class="rh-issue-line is-warning"><span class="form-error rh-issue-line-text">相关对象已有更新，请刷新核对后再发布。</span>${b(
                '核对并刷新依赖',
                'history-publish-refresh',
                dat('id', issue.id) +
                  ' ' +
                  dat('proposal-id', issue.proposalId || '') +
                  ' ' +
                  dat('ontology', issue.ontologyId || ''),
                'secondary rh-nowrap-btn'
              )}</div>`
            : ''
        }
        <section class="rh-drawer-section rh-pub-detail-section"><h3>变动内容与依据（${issue.recordIds?.length || 0} / ${issue.totalCount || issue.recordIds?.length || 0}）</h3>${records || '<p class="muted">暂无条目预览</p>'}</section>
      </div>
      <p id="rh-issue-error" class="rh-drawer-error form-error" role="alert"></p>
      <footer class="rh-drawer-footer">${nav}<div class="head-actions">${b(
        '不采纳',
        'history-publish-dismiss',
        dat('id', issue.id),
        'secondary'
      )}${b(
        next ? '确认发布并看下一批' : '确认发布',
        'history-publish-accept',
        dat('id', issue.id) + (issue.targetChanged ? ' disabled' : ''),
        'primary'
      )}</div></footer>`;
  }
  if (isSys) {
    return `<div class="rh-drawer-head"><div><h2 id="rh-drawer-title">${e(issue.title || '系统异常')}</h2><p class="small muted">${e(issue.issueLabel || '系统异常')} · ${issue.issueLabel === '历史待复核' ? '同一来源已有更新任务完成，请核对旧问题是否仍需处理。' : issue.issueLabel === '待补证' ? '请先补充缺失的依据，再继续审查。' : issue.issueLabel === '待修订' ? '请查看审查意见，按条目修订。' : '可复制下方记录交给 AI 排查。'}</p></div>${drawerCloseButton('关闭系统异常详情')}</div>
      <div class="rh-issue-drawer-body">
        <dl class="rh-fields">
          <div><dt>任务 ID</dt><dd><code class="rh-issue-id">${e(issue.runId || '—')}</code></dd></div>
          ${issue.batchId ? `<div><dt>批次 ID</dt><dd><code class="rh-issue-id">${e(issue.batchId)}</code></dd></div>` : ''}
          ${field('异常阶段', issue.phase || '任务暂停')}
          ${field('异常说明', issue.summary)}
          ${issue.maintenanceNote ? field('维护说明', issue.maintenanceNote) : ''}
        </dl>
        ${issue.lastSaveError ? `<details class="rh-drawer-section"><summary>系统错误详情</summary><p><code>${e(issue.lastSaveError)}</code></p></details>` : ''}
        <section class="rh-drawer-section"><h3>发给 AI 的排查信息</h3><pre class="rh-issue-copybox">${e(formatSystemIssueForAi(issue))}</pre></section>
      </div>
      <footer class="rh-drawer-footer">${nav}<div class="head-actions">${b(
        '忽略此提示',
        'history-issue-dismiss',
        dat('run-id', issue.runId),
        'secondary'
      )}${b('复制异常信息给 AI', 'history-issue-copy', dat('id', issue.id), 'primary')}</div></footer>`;
  }

  const selectedChoice = uiState.choiceValue ?? issue.options?.[0]?.label ?? '';
  const options = (issue.options || [])
    .map(opt => {
      const checked = opt.label === selectedChoice;
      const optDesc = opt.description ? humanizeDecisionText(opt.description).text : '';
      return `<label class="rh-option-card${checked ? ' is-selected' : ''}"><input type="radio" name="rh-issue-choice" value="${e(opt.label)}" ${checked ? 'checked' : ''}><span class="rh-option-copy"><strong>${e(opt.label)}</strong>${optDesc ? `<small>${e(optDesc)}</small>` : ''}</span></label>`;
    })
    .join('');
  const stepBadge =
    queue.length > 0 && pos >= 0
      ? `<span class="rh-status-pill is-warning">待业务确认 · 第 ${pos + 1} / ${queue.length} 项</span>`
      : '<span class="rh-status-pill is-warning">待业务确认</span>';
  const bizTag = issue.businessObject
    ? `<span class="rh-biz-pill">${e(issue.businessObject)}</span>`
    : '';
  const heading = issue.knowledgeTitle || '需业务确认';
  return `<div class="rh-drawer-head"><div class="rh-drawer-head-main"><div class="rh-drawer-kicker">${stepBadge}${bizTag}</div><h2 id="rh-drawer-title">${e(heading)}</h2><p class="small muted">提交确认后将自动修订、复审并发布</p></div>${drawerCloseButton('关闭待确认抽屉')}</div>
    <div class="rh-issue-drawer-body">
      ${renderDecisionBackgroundHtml(issue, { bgExpanded: Boolean(uiState.bgExpanded) })}
      <section class="rh-drawer-section rh-decision-panel">
        <div class="rh-section-head"><h3>${options ? '请选择处理方式' : '填写业务确认结论'}</h3>${options ? '<span class="small muted">选中后即可直接提交</span>' : ''}</div>
        ${options ? `<div class="rh-option-list">${options}</div>` : ''}
        <label class="field rh-decision-note"><span>${options ? '补充口径说明（可选）' : '业务答复'}</span><textarea id="rh-issue-answer" maxlength="4000" rows="2" placeholder="${options ? '如需补充特殊条件可填写，不填可直接按所选提交' : '请填写你的业务确认结论'}">${e(uiState.answerNote || '')}</textarea></label>
      </section>
      ${renderDecisionEvidenceList(issue.sources || [], { expanded: refsExpanded })}
    </div>
    <p id="rh-issue-error" class="rh-drawer-error form-error" role="alert"></p>
    <footer class="rh-drawer-footer">${nav}<div class="head-actions">${b('稍后再看', 'history-close', '', 'secondary')}${b(
      next ? '提交并看下一项' : '提交并继续发布',
      'history-issue-submit',
      dat('id', issue.id) +
        ' ' +
        dat('version', issue.version) +
        ' ' +
        dat('ontology', issue.ontologyId || ''),
      'primary'
    )}</div></footer>`;
}

export function createHistoryController({ state, go, render, reload, control, root, api, toast }) {
  let dialog = null,
    opener = null,
    batchPane = null,
    searchTimer;
  const issueUi = {
    mode: null,
    issueId: '',
    issueType: '',
    diffMode: 'auto',
    refsExpanded: false,
    bgExpanded: false,
    expandedPubIds: new Set(),
    selectedPubIds: null,
  };
  function ensureDrawerDialog() {
    if (!dialog) {
      dialog = document.createElement('dialog');
      dialog.className = 'rh-drawer';
      dialog.setAttribute('aria-labelledby', 'rh-drawer-title');
      document.body.append(dialog);
      dialog.addEventListener('keydown', event => {
        const tab = event.target.closest('[role="tab"]');
        if (tab && ['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(event.key)) {
          event.preventDefault();
          const tabs = [...dialog.querySelectorAll('[role="tab"]')];
          const target =
            event.key === 'Home'
              ? tabs[0]
              : event.key === 'End'
                ? tabs.at(-1)
                : tabs[
                    (tabs.indexOf(tab) + (event.key === 'ArrowRight' ? 1 : tabs.length - 1)) %
                      tabs.length
                  ];
          target?.click();
        }
        trapDialogFocus(dialog, event);
      });
      dialog.addEventListener(
        'close',
        () => opener?.isConnected && opener.focus({ preventScroll: true })
      );
    }
    return dialog;
  }
  function openIssueDrawer(id, type = 'decision', triggerEl = null) {
    const pool = issuePool();
    const byId = new Map(pool.map(item => [item.id, item]));
    const issue = id ? byId.get(id) : pool.find(item => item.type === type);
    if (!issue) return false;
    opener = triggerEl || document.activeElement;
    ensureDrawerDialog();
    batchPane = null;
    issueUi.mode = 'issue';
    issueUi.issueId = issue.id;
    issueUi.issueType = issue.type;
    issueUi.refsExpanded = false;
    issueUi.bgExpanded = false;
    renderCurrentIssueDrawer();
    if (!dialog.open) dialog.showModal();
    dialog.querySelector('[data-action="history-close"]')?.focus({ preventScroll: true });
    return true;
  }
  function issuePool() {
    return [
      ...(state.batchDetail?.issues || []),
      ...(state.agentDetail?.issues || []),
      ...(state.runIssues?.decisions || []),
      ...(state.runIssues?.publishables || []),
      ...(state.runIssues?.systems || []),
    ];
  }
  function syncBatchGroupStates() {
    if (!dialog?.open) return;
    const groups = new Set(
      [...dialog.querySelectorAll('input[name="rh-pub-item"]')].map(el =>
        el.getAttribute('data-group')
      )
    );
    for (const g of groups) {
      const boxes = [
        ...dialog.querySelectorAll(`input[name="rh-pub-item"][data-group="${g}"]:not(:disabled)`),
      ];
      const toggle = dialog.querySelector(`[data-pub-group-toggle="${g}"]`);
      if (toggle && boxes.length) {
        toggle.checked = boxes.every(b => b.checked);
        toggle.indeterminate = !toggle.checked && boxes.some(b => b.checked);
      }
    }
    const total = dialog.querySelectorAll('input[name="rh-pub-item"]').length;
    const selected = dialog.querySelectorAll('input[name="rh-pub-item"]:checked').length;
    const counter = dialog.querySelector('#rh-pub-selected-count');
    if (counter) counter.textContent = `已选 ${selected} / ${total} 项`;
    const submitBtn = dialog.querySelector('[data-action="history-publish-batch-submit"]');
    if (submitBtn) {
      submitBtn.disabled = selected === 0;
      submitBtn.textContent = `批量发布已选（${selected}）`;
    }
  }
  function renderCurrentIssueDrawer({ preserveScroll = false } = {}) {
    if (!dialog) return;
    const bodyEl = dialog.querySelector('.rh-issue-drawer-body');
    const prevScroll = preserveScroll && bodyEl ? bodyEl.scrollTop : 0;
    const policy = state.publicationPolicy || state.data?.publicationPolicy || null;
    if (issueUi.mode === 'batch-publish') {
      const queue = state.runIssues?.publishables || [];
      if (!(issueUi.selectedPubIds instanceof Set)) {
        issueUi.selectedPubIds = defaultPubSelectedIds(queue);
      } else {
        const valid = new Set(queue.filter(i => !i.targetChanged).map(i => i.id));
        issueUi.selectedPubIds = new Set([...issueUi.selectedPubIds].filter(id => valid.has(id)));
      }
      dialog.classList.add('rh-batch-drawer', 'rh-issue-drawer');
      dialog.innerHTML = batchPublishDrawerView(queue, policy, {
        expandedIds: issueUi.expandedPubIds,
        selectedIds: issueUi.selectedPubIds,
        diffMode: issueUi.diffMode,
      });
      syncBatchGroupStates();
    } else if (issueUi.mode === 'issue') {
      const pool = issuePool();
      const byId = new Map(pool.map(item => [item.id, item]));
      const issue = byId.get(issueUi.issueId);
      if (!issue) {
        close();
        return;
      }
      const queue = [...byId.values()].filter(item => item.type === issue.type);
      const choiceValue =
        preserveScroll && issue.type === 'decision'
          ? dialog.querySelector('input[name="rh-issue-choice"]:checked')?.value
          : undefined;
      const answerNote =
        preserveScroll && issue.type === 'decision'
          ? dialog.querySelector('#rh-issue-answer')?.value || ''
          : '';
      dialog.classList.add('rh-batch-drawer', 'rh-issue-drawer');
      dialog.innerHTML = issueDrawerView(issue, queue, policy, {
        diffMode: issueUi.diffMode,
        refsExpanded: issueUi.refsExpanded,
        bgExpanded: issueUi.bgExpanded,
        choiceValue,
        answerNote,
      });
    }
    if (preserveScroll) {
      const nextBody = dialog.querySelector('.rh-issue-drawer-body');
      if (nextBody) nextBody.scrollTop = prevScroll;
    }
  }
  const tip = document.createElement('div');
  tip.id = 'agent-history-tooltip';
  tip.className = 'wb-hint-tip';
  tip.setAttribute('role', 'tooltip');
  tip.hidden = true;
  document.body.append(tip);
  const hideModel = mountTooltips(root, tip);
  const popover = document.createElement('div');
  popover.id = 'agent-rich-popover';
  popover.className = 'rh-agent-popover';
  popover.setAttribute('role', 'tooltip');
  popover.hidden = true;
  document.body.append(popover);
  let popHost = null;
  let popHideTimer = null;
  function hideAgentPopover() {
    clearTimeout(popHideTimer);
    popHost = null;
    popover.hidden = true;
  }
  function renderAgentCardHtml(card) {
    const badge = agentIdentity({
      id: card.id,
      name: card.name,
      icon: card.icon,
      tone: card.tone,
    });
    const rows = [
      ['使用模型', card.model || '未记录'],
      ['推理强度', card.effort || '未记录'],
      ['本批执行', Number.isFinite(card.runs) ? `${card.runs} 次` : '—'],
      ['消耗 Token', Number.isFinite(card.tokens) ? `${compactWan(card.tokens)} 万` : '未记录'],
    ];
    if (Number.isFinite(card.durationMs) && card.durationMs > 0) {
      rows.push(['执行耗时', compactDuration(card.durationMs)]);
    }
    return `<div class="rh-popover-head">${badge}${card.role ? `<p class="rh-popover-role">${e(card.role)}</p>` : ''}</div>
      <dl class="rh-popover-grid">${rows.map(([k, v]) => `<div><dt>${e(k)}</dt><dd>${e(v)}</dd></div>`).join('')}</dl>`;
  }
  function renderAllAgentsHtml(cards) {
    const rows = cards
      .map(card => {
        const badge = agentIdentity({
          id: card.id,
          name: card.name,
          icon: card.icon,
          tone: card.tone,
        });
        const meta = [
          card.model || '未记录',
          card.effort || null,
          Number.isFinite(card.tokens) ? `${compactWan(card.tokens)} 万` : null,
        ]
          .filter(Boolean)
          .join(' · ');
        return `<div class="rh-popover-agent-row">${badge}<span class="rh-popover-agent-meta">${e(meta)}</span></div>`;
      })
      .join('');
    return `<div class="rh-popover-head"><strong>全部参与 Agent（${cards.length} 个）</strong></div><div class="rh-popover-agent-list">${rows}</div>`;
  }
  function showAgentPopover(target) {
    clearTimeout(popHideTimer);
    const singleRaw = target.getAttribute('data-agent-card');
    const allRaw = target.getAttribute('data-agents-all');
    if (!singleRaw && !allRaw) return;
    try {
      popover.innerHTML = singleRaw
        ? renderAgentCardHtml(JSON.parse(singleRaw))
        : renderAllAgentsHtml(JSON.parse(allRaw));
    } catch {
      return;
    }
    popHost = target;
    popover.hidden = false;
    const r = target.getBoundingClientRect();
    const box = popover.getBoundingClientRect();
    const gap = 8;
    const left = Math.max(12, Math.min(window.innerWidth - box.width - 12, r.left));
    const top =
      r.bottom + gap + box.height <= window.innerHeight - 12
        ? r.bottom + gap
        : Math.max(12, r.top - box.height - gap);
    popover.style.left = `${Math.round(left)}px`;
    popover.style.top = `${Math.round(top)}px`;
  }
  root.addEventListener('pointerover', event => {
    const target = event.target.closest?.('[data-rich-popover="1"]');
    if (target && root.contains(target)) showAgentPopover(target);
  });
  root.addEventListener('pointerout', event => {
    const target = event.target.closest?.('[data-rich-popover="1"]');
    if (!target || target !== popHost) return;
    if (
      event.relatedTarget &&
      (target.contains(event.relatedTarget) || popover.contains(event.relatedTarget))
    )
      return;
    popHideTimer = setTimeout(hideAgentPopover, 120);
  });
  popover.addEventListener('pointerenter', () => clearTimeout(popHideTimer));
  popover.addEventListener('pointerleave', () => {
    popHideTimer = setTimeout(hideAgentPopover, 120);
  });
  root.addEventListener('focusin', event => {
    const target = event.target.closest?.('[data-rich-popover="1"]');
    if (target && root.contains(target)) showAgentPopover(target);
  });
  root.addEventListener('focusout', event => {
    if (popHost && (!event.relatedTarget || !popHost.contains(event.relatedTarget)))
      hideAgentPopover();
  });
  window.addEventListener('scroll', hideAgentPopover, { passive: true, capture: true });
  const hideSegment = mountBatchTimelineTooltip(root, segment => {
    const batch = state.batchDetail;
    const row = batchRows(batch).find(row => row.key === segment.runKey);
    return {
      row,
      call: callForSegment(row, segment.callKey),
      name: row && batchAgent(state, batch, row).name,
    };
  });
  function close() {
    clearTimeout(searchTimer);
    hideModel();
    hideAgentPopover();
    hideSegment();
    if (dialog?.open) dialog.close();
    batchPane = null;
    issueUi.mode = null;
  }
  function current() {
    return state.agentDetail?.history;
  }
  function localRender() {
    const part = document.querySelector('#agent-panel-runs');
    if (!part) return;
    const focus = document.activeElement,
      selection = focus?.selectionStart;
    hideModel();
    hideAgentPopover();
    hideSegment();
    render();
    if (focus?.id) {
      const next = document.getElementById(focus.id);
      next?.focus({ preventScroll: true });
      if (next?.type === 'search' && selection != null)
        next.setSelectionRange(selection, selection);
    }
  }
  coreUi.onSearchInput(document, '#history-search', input => {
    const f = historyFilter(state.ontology);
    f.text = input.value;
    f.page = 0;
    clearTimeout(searchTimer);
    const ontology = state.ontology;
    searchTimer = setTimeout(() => {
      if (
        state.view === 'agents' &&
        state.agentTab === 'runs' &&
        !state.id &&
        state.ontology === ontology
      )
        reload();
    }, 220);
  });
  document.addEventListener('change', event => {
    const id = event.target.id;
    if (id === 'history-call-select' && dialog?.open) {
      const r = current();
      drawer(
        r,
        r.calls.find(c => c.key === event.target.value),
        dialog
      );
      dialog.querySelector('#history-call-select').focus();
      return;
    }
    if (id === 'history-fold' && state.id) {
      panel(state.id).fold = event.target.checked;
      localRender();
    }
    if (['history-source', 'history-status'].includes(id)) {
      const f = historyFilter(state.ontology);
      f[id === 'history-source' ? 'source' : 'status'] = event.target.value;
      f.page = 0;
      clearTimeout(searchTimer);
      reload();
    }
    if (dialog?.open && event.target.matches?.('input[name="rh-issue-choice"]')) {
      for (const card of dialog.querySelectorAll('.rh-option-card')) {
        const radio = card.querySelector('input[name="rh-issue-choice"]');
        card.classList.toggle('is-selected', Boolean(radio?.checked));
      }
    }
    if (
      dialog?.open &&
      event.target.matches?.('[data-pub-group-toggle], input[name="rh-pub-item"]')
    ) {
      if (!(issueUi.selectedPubIds instanceof Set)) {
        issueUi.selectedPubIds = new Set(
          [...dialog.querySelectorAll('input[name="rh-pub-item"]:checked')].map(el => el.value)
        );
      }
      if (event.target.hasAttribute('data-pub-group-toggle')) {
        const g = event.target.getAttribute('data-pub-group-toggle');
        const checked = event.target.checked;
        for (const box of dialog.querySelectorAll(
          `input[name="rh-pub-item"][data-group="${g}"]:not(:disabled)`
        )) {
          box.checked = checked;
          if (checked) issueUi.selectedPubIds.add(box.value);
          else issueUi.selectedPubIds.delete(box.value);
        }
      } else {
        if (event.target.checked) issueUi.selectedPubIds.add(event.target.value);
        else issueUi.selectedPubIds.delete(event.target.value);
      }
      syncBatchGroupStates();
    }
  });
  document.addEventListener('keydown', event => {
    const bar = event.target.closest?.('.rh-hit [role="button"], .rh-seg[role="button"]');
    if (bar && ['Enter', ' '].includes(event.key)) {
      event.preventDefault();
      bar.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    }
  });
  async function handle(action, node) {
    if (['agent-run', 'agent-batch'].includes(action) && !state.id && state.view === 'agents')
      historyFilter(state.ontology).scroll = window.scrollY;
    if (['evidence', 'agent-detail'].includes(action) && dialog?.open) close();
    if (!action.startsWith('history-')) return false;
    const r = current(),
      d = node.dataset;
    if (action === 'history-page') {
      historyFilter(state.ontology).page += Number(d.step);
      localRender();
    }
    if (action === 'history-clear-filter') {
      const f = historyFilter(state.ontology);
      f.text = '';
      f.source = 'all';
      f.status = 'all';
      f.page = 0;
      clearTimeout(searchTimer);
      reload();
      return true;
    }
    if (action === 'history-back') {
      const y = historyFilter(state.ontology).scroll;
      go('agents', '', { agentTab: 'runs' });
      window.scrollTo(0, y);
    }
    if (action === 'history-overview') go('guide', '', { subview: 'summary' });
    if (action === 'history-round') {
      panel(r.id).selected = Number(d.round);
      const target = node.closest('tr');
      for (const tr of target.parentElement.rows) {
        const selected = tr === target;
        tr.classList.toggle('selected', selected);
        tr.querySelector('[aria-pressed]')?.setAttribute('aria-pressed', String(selected));
      }
      for (const lane of document.querySelectorAll('[data-lane]'))
        lane.classList.toggle('selected', Number(lane.dataset.lane) === Number(d.round));
    }
    if (action === 'history-steps-toggle') {
      const options = panel(state.id);
      options.expanded = !options.expanded;
      localRender();
      root.querySelector('[data-action="history-steps-toggle"]')?.focus();
    }
    if (action === 'history-stop-batch' || action === 'history-stop-lane') {
      node.disabled = true;
      try {
        await control({
          id: d.id,
          batchId: d.id,
          action: d.runId ? 'stop_lane' : 'stop',
          ...(d.runId ? { runId: d.runId } : {}),
        });
      } finally {
        node.disabled = false;
      }
      return true;
    }
    if (action === 'history-review-switch' && api) {
      if (
        !window.confirm(
          '仅本次改用 ' +
            d.model +
            '，新建独立会话接着审查？这会额外使用额度，且执行与审查将使用同一模型。后续任务仍按原配置运行。'
        )
      )
        return true;
      node.disabled = true;
      try {
        await api('/api/agent/control', {
          id: d.runId,
          action: 'switch-stalled-review',
          expectedThreadId: d.threadId,
          expectedModel: d.model,
        });
        toast?.('已请求切换本次审查');
        await reload();
      } finally {
        if (node.isConnected) node.disabled = false;
      }
      return true;
    }
    if (action === 'history-run-control' && api) {
      const runId = d.runId;
      const batchId =
        d.batchId || (state.batchDetail?.id && state.batch === '1' ? state.batchDetail.id : '');
      const ctrl = d.control;
      if (!runId || !ctrl) return true;
      node.disabled = true;
      try {
        if (batchId) {
          await api('/api/agent/batch/control', {
            id: batchId,
            batchId,
            action: ctrl,
            runId,
          });
        } else {
          const singleAction = ctrl === 'review_partial' ? 'review-partial' : 'continue';
          await api('/api/agent/control', { id: runId, action: singleAction });
        }
        toast?.(
          ctrl === 'review_partial'
            ? '已将当前已提候选先行送交独立审查'
            : ctrl === 'retry_run'
              ? '已重新启动该任务'
              : '任务已恢复继续执行'
        );
        if (dialog?.open) close();
        await reload();
      } finally {
        if (node.isConnected) node.disabled = false;
      }
      return true;
    }
    if (action === 'history-publish-refresh' && dialog?.open && api) {
      const errBox = dialog.querySelector('#rh-issue-error');
      node.disabled = true;
      if (errBox) errBox.textContent = '';
      try {
        await api('/api/proposals/refresh-bases', {
          ontologyId: d.ontology || state.ontology,
          proposalId: d.proposalId,
        });
        toast?.('已刷新关联对象依赖，请确认后发布');
        await reload();
        if (dialog?.open) renderCurrentIssueDrawer({ preserveScroll: true });
      } catch (err) {
        if (errBox) errBox.textContent = err.message || '刷新依赖未完成';
      } finally {
        if (node.isConnected) node.disabled = false;
      }
      return true;
    }
    if (action === 'history-publish-batch') {
      const queue = state.runIssues?.publishables || [];
      opener = node;
      ensureDrawerDialog();
      batchPane = null;
      issueUi.mode = 'batch-publish';
      issueUi.expandedPubIds = new Set(queue[0] ? [queue[0].id] : []);
      issueUi.selectedPubIds = defaultPubSelectedIds(queue);
      renderCurrentIssueDrawer();
      if (!dialog.open) dialog.showModal();
      return true;
    }
    if (action === 'history-pub-expand' && dialog?.open) {
      if (issueUi.expandedPubIds.has(d.id)) issueUi.expandedPubIds.delete(d.id);
      else issueUi.expandedPubIds.add(d.id);
      renderCurrentIssueDrawer({ preserveScroll: true });
      return true;
    }
    if (action === 'history-pub-check-toggle' && dialog?.open) {
      const queue = state.runIssues?.publishables || [];
      if (!(issueUi.selectedPubIds instanceof Set)) {
        issueUi.selectedPubIds = defaultPubSelectedIds(queue);
      }
      if (issueUi.selectedPubIds.has(d.id)) {
        issueUi.selectedPubIds.delete(d.id);
      } else {
        issueUi.selectedPubIds.add(d.id);
        issueUi.expandedPubIds.delete(d.id);
      }
      renderCurrentIssueDrawer({ preserveScroll: true });
      return true;
    }
    if (action === 'history-diff-mode' && dialog?.open) {
      issueUi.diffMode = d.mode === 'split' ? 'split' : 'inline';
      renderCurrentIssueDrawer({ preserveScroll: true });
      return true;
    }
    if (action === 'history-refs-toggle' && dialog?.open) {
      issueUi.refsExpanded = d.expanded === '1';
      renderCurrentIssueDrawer({ preserveScroll: true });
      return true;
    }
    if (action === 'history-bg-toggle' && dialog?.open) {
      issueUi.bgExpanded = d.expanded === '1';
      renderCurrentIssueDrawer({ preserveScroll: true });
      return true;
    }
    if (action === 'history-publish-batch-submit' && dialog?.open && api) {
      const selectedIds = new Set(
        [...dialog.querySelectorAll('input[name="rh-pub-item"]:checked')].map(el => el.value)
      );
      const queue = state.runIssues?.publishables || [];
      const chosen = queue.filter(item => selectedIds.has(item.id) && !item.targetChanged);
      const errBox = dialog.querySelector('#rh-issue-error');
      if (!chosen.length) {
        if (errBox) errBox.textContent = '请先勾选至少一条可发布的知识';
        return true;
      }
      const prevLabel = node.textContent;
      node.disabled = true;
      node.textContent = `正在发布 ${chosen.length} 项…`;
      if (errBox) errBox.textContent = '';
      const sendBatch = async generation => {
        const ontologyId = chosen[0].ontologyId || state.ontology;
        return api('/api/command', {
          action: 'publishReviewed',
          ontologyId,
          proposals: chosen.map(item => ({
            id: item.proposalId,
            expectedHash: item.expectedHash,
            recordIds: item.recordIds,
          })),
          expectedGeneration: generation,
          operationId: newOperationId(),
        });
      };
      try {
        let expectedGeneration = state.data?.publication?.generation;
        if (!Number.isSafeInteger(expectedGeneration)) {
          const health = await api('/api/health');
          expectedGeneration = health?.generation;
        }
        try {
          await sendBatch(expectedGeneration);
        } catch (firstErr) {
          if (firstErr?.status === 409 && String(firstErr.message || '').includes('内容已更新')) {
            const health = await api('/api/health');
            if (
              Number.isSafeInteger(health?.generation) &&
              health.generation !== expectedGeneration
            ) {
              await sendBatch(health.generation);
            } else {
              throw firstErr;
            }
          } else {
            throw firstErr;
          }
        }
        const totalRecords = chosen.reduce((n, item) => n + (item.recordIds?.length || 1), 0);
        toast?.(`已批量发布 ${chosen.length} 组（共 ${totalRecords} 项知识）到正式知识库`);
        await reload();
        const remaining = state.runIssues?.publishables || [];
        if (remaining.length) {
          issueUi.expandedPubIds = new Set(remaining[0] ? [remaining[0].id] : []);
          issueUi.selectedPubIds = defaultPubSelectedIds(remaining);
          renderCurrentIssueDrawer();
        } else {
          close();
        }
      } catch (err) {
        const msg = err?.message || '批量发布未完成，可逐项展开核对后重试';
        if (errBox) errBox.textContent = msg;
        toast?.(msg);
      } finally {
        if (node.isConnected) {
          node.disabled = false;
          node.textContent = prevLabel;
        }
      }
      return true;
    }
    if (action === 'history-issue') {
      const pool = issuePool();
      const byId = new Map(pool.map(item => [item.id, item]));
      const issue = byId.get(d.id);
      if (!issue) return true;
      opener = node;
      ensureDrawerDialog();
      batchPane = null;
      issueUi.mode = 'issue';
      issueUi.issueId = issue.id;
      issueUi.issueType = issue.type;
      issueUi.refsExpanded = false;
      issueUi.bgExpanded = false;
      renderCurrentIssueDrawer();
      if (!dialog.open) dialog.showModal();
      return true;
    }
    if (action === 'history-issue-submit' && dialog?.open && api) {
      const choice = dialog.querySelector('input[name="rh-issue-choice"]:checked')?.value?.trim();
      const note = dialog.querySelector('#rh-issue-answer')?.value?.trim() || '';
      const answer = [choice, note].filter(Boolean).join('。');
      const errBox = dialog.querySelector('#rh-issue-error');
      if (!answer) {
        if (errBox) errBox.textContent = '请选择一项或填写业务答复';
        dialog.querySelector('#rh-issue-answer')?.focus();
        return true;
      }
      node.disabled = true;
      if (errBox) errBox.textContent = '';
      try {
        const result = await api('/api/agent/questions/answer', {
          ontologyId: d.ontology || state.ontology,
          id: d.id,
          version: d.version,
          answer,
        });
        const remaining = (state.runIssues?.decisions || []).filter(item => item.id !== d.id);
        toast?.(`答复已保存，已安排 ${result.followups?.length || 1} 个任务继续处理。`);
        await reload();
        if (remaining.length) {
          const next = (state.runIssues?.decisions || []).find(item => item.id === remaining[0].id);
          if (next) {
            issueUi.mode = 'issue';
            issueUi.issueId = next.id;
            issueUi.issueType = next.type;
            issueUi.refsExpanded = false;
            renderCurrentIssueDrawer();
            return true;
          }
        }
        close();
      } catch (err) {
        if (errBox) errBox.textContent = err.message || '提交失败';
      } finally {
        node.disabled = false;
      }
      return true;
    }
    if (
      (action === 'history-publish-accept' || action === 'history-publish-dismiss') &&
      dialog?.open &&
      api
    ) {
      const pool = issuePool();
      const issue = pool.find(item => item.id === d.id && item.type === 'publish');
      if (!issue) return true;
      const fromBatch = d.fromBatch === '1';
      const errBox = dialog.querySelector('#rh-issue-error');
      const prevLabel = node.textContent;
      node.disabled = true;
      node.textContent = action === 'history-publish-accept' ? '发布中…' : '处理中…';
      if (errBox) errBox.textContent = '';
      const sendSingle = async generation => {
        if (action === 'history-publish-accept') {
          return api('/api/command', {
            action: 'publishReviewed',
            ontologyId: issue.ontologyId || state.ontology,
            proposals: [
              {
                id: issue.proposalId,
                expectedHash: issue.expectedHash,
                recordIds: issue.recordIds,
              },
            ],
            expectedGeneration: generation,
            operationId: newOperationId(),
          });
        }
        return api('/api/command', {
          action: 'review',
          proposalId: issue.proposalId,
          expectedHash: issue.expectedHash,
          decision: 'dismissed',
          reason: '在执行记录中不采纳发布',
          expectedGeneration: generation,
          operationId: newOperationId(),
        });
      };
      try {
        let expectedGeneration = state.data?.publication?.generation;
        if (!Number.isSafeInteger(expectedGeneration)) {
          const health = await api('/api/health');
          expectedGeneration = health?.generation;
        }
        try {
          await sendSingle(expectedGeneration);
        } catch (firstErr) {
          if (firstErr?.status === 409 && String(firstErr.message || '').includes('内容已更新')) {
            const health = await api('/api/health');
            if (
              Number.isSafeInteger(health?.generation) &&
              health.generation !== expectedGeneration
            ) {
              await sendSingle(health.generation);
            } else {
              throw firstErr;
            }
          } else {
            throw firstErr;
          }
        }
        toast?.(
          action === 'history-publish-accept'
            ? `已发布 ${issue.recordIds?.length || 1} 项到正式知识库`
            : '已保存不采纳的决定'
        );
        const remaining = (state.runIssues?.publishables || []).filter(item => item.id !== d.id);
        await reload();
        if (fromBatch) {
          const latest = state.runIssues?.publishables || [];
          if (latest.length) {
            issueUi.expandedPubIds.delete(d.id);
            issueUi.selectedPubIds?.delete(d.id);
            issueUi.mode = 'batch-publish';
            renderCurrentIssueDrawer({ preserveScroll: true });
            return true;
          }
          close();
          return true;
        }
        if (remaining.length) {
          const next = (state.runIssues?.publishables || []).find(
            item => item.id === remaining[0].id
          );
          if (next) {
            issueUi.mode = 'issue';
            issueUi.issueId = next.id;
            issueUi.issueType = next.type;
            renderCurrentIssueDrawer();
            return true;
          }
        }
        close();
      } catch (err) {
        const msg = err?.message || '发布未完成';
        if (errBox) errBox.textContent = msg;
        toast?.(msg);
      } finally {
        if (node.isConnected) {
          node.disabled = false;
          node.textContent = prevLabel;
        }
      }
      return true;
    }
    if (action === 'history-issue-copy') {
      const pool = [
        ...(state.runIssues?.systems || []),
        ...(state.batchDetail?.issues || []),
        ...(state.agentDetail?.issues || state.runDetail?.issues || []),
      ];
      const issue = pool.find(item => item.id === d.id);
      if (!issue) return true;
      const text = formatSystemIssueForAi(issue);
      try {
        if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text);
        else {
          const ta = document.createElement('textarea');
          ta.value = text;
          ta.style.position = 'fixed';
          ta.style.opacity = '0';
          document.body.append(ta);
          ta.select();
          document.execCommand('copy');
          ta.remove();
        }
        toast?.('已复制任务 ID 与异常说明，可直接发给 AI 排查');
      } catch {
        toast?.('复制失败，请手动选中抽屉中的排查信息复制');
      }
      return true;
    }
    if (action === 'history-issue-dismiss' && api) {
      node.disabled = true;
      try {
        await api('/api/agent/control', { id: d.runId, action: 'dismiss-issue' });
        toast?.('已忽略该异常提示');
        await reload();
        close();
      } finally {
        node.disabled = false;
      }
      return true;
    }
    if (action === 'history-call' || action === 'history-batch-call') {
      const isBatch = action === 'history-batch-call';
      const batch = state.batchDetail;
      const row = isBatch
        ? batchRows(batch).find(row => row.key === d.key)
        : r?.calls.find(call => call.key === d.key);
      if (!row) return true;
      hideSegment();
      opener = node;
      ensureDrawerDialog();
      dialog.classList.remove('rh-issue-drawer');
      issueUi.mode = null;
      if (isBatch) {
        const call = callForSegment(row, d.call) || row.call;
        batchPane = { row, agent: batchAgent(state, batch, row), call, batchId: batch?.id || '' };
        dialog.classList.add('rh-batch-drawer');
        dialog.innerHTML = batchRunDrawerView(
          row,
          batchPane.agent,
          d.tab || 'info',
          call,
          batchPane.batchId
        );
      } else {
        batchPane = null;
        dialog.classList.add('rh-batch-drawer');
        drawer(r, row, dialog);
      }
      if (!dialog.open) dialog.showModal();
      dialog.querySelector('[data-action="history-close"]')?.focus();
    }
    if (action === 'history-close') close();
    if (action === 'history-drawer-tab' && dialog?.open) {
      if (batchPane)
        dialog.innerHTML = batchRunDrawerView(
          batchPane.row,
          batchPane.agent,
          d.tab,
          batchPane.call,
          batchPane.batchId
        );
      else
        drawer(
          r,
          r.calls.find(c => c.key === dialog.dataset.key),
          dialog,
          d.tab
        );
      dialog.querySelector('[aria-selected="true"]').focus();
    }
    return true;
  }
  return {
    handle,
    close,
    openIssue: openIssueDrawer,
    openFirstDecision: () => openIssueDrawer('', 'decision'),
  };
}
