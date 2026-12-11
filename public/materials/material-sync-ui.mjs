import * as ui from '../core/ui.mjs';
import { escape as e, field, button as b } from '../core/ui.mjs';

export const agentIcons = {
  commander:
    '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="3.5" r="1.8"/><circle cx="3.5" cy="12.5" r="1.6"/><circle cx="8" cy="12.5" r="1.6"/><circle cx="12.5" cy="12.5" r="1.6"/><path d="M8 5.3v5.4M8 7.5H3.5v3.4M8 7.5h4.5v3.4"/></svg>',
  robot:
    '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="10" height="8" rx="1.8"/><path d="M8 2.5V5M6 8.5h.01M10 8.5h.01M6 11h4"/></svg>',
  shield:
    '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 2.2 13 4v4c0 3-2.1 4.9-5 5.8-2.9-.9-5-2.8-5-5.8V4l5-1.8Z"/><path d="m6 8.2 1.4 1.4 2.8-2.9"/></svg>',
  check:
    '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="5.5"/><path d="m5.7 8.1 1.6 1.6 3.1-3.3"/></svg>',
  org: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="6" cy="5.5" r="2"/><path d="M2.5 13c.4-2 1.8-3 3.5-3s3.1 1 3.5 3"/><circle cx="11.5" cy="6.5" r="1.5"/><path d="M10.8 10.2c1.3.2 2.3 1 2.7 2.8"/></svg>',
  project:
    '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.5" y="3" width="11" height="10" rx="1.5"/><path d="M5.5 6.5h5M5.5 9.5h3.5"/></svg>',
  system:
    '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.5" y="3" width="11" height="4" rx="1"/><rect x="2.5" y="9" width="11" height="4" rx="1"/></svg>',
};

export function agentIdentity(agent, { configure = false, usage } = {}) {
  if (!agent?.name) return '<span>—</span>';
  const shape = Object.hasOwn(agentIcons, agent.icon) ? agentIcons[agent.icon] : agentIcons.robot;
  const tip = usage
    ? ` data-tip="模型：${e(usage.model || '未记录')} · 推理强度：${e(usage.effort || '未记录')}"`
    : '';
  const name = configure
    ? b(e(agent.name), 'agent-detail', `data-id="${e(agent.id)}"${tip}`, 'content-link')
    : `<span>${e(agent.name)}</span>`;
  return `<span class="agent-identity${agent.icon === 'system' ? ' is-system' : ''}${['is-commander', 'is-reviewer'].includes(agent.tone) ? ' ' + agent.tone : ''}"${!configure && usage ? ' tabindex="0"' + tip : ''}><span class="agent-identity-icon">${shape}</span>${name}</span>`;
}

export const agentDirectory = data =>
  data?.agents?.length ? data.agents : data?.agent ? [data.agent] : [];

export async function readAgentDirectory(api) {
  try {
    return await api('/api/agents');
  } catch (error) {
    if (error.status === 404) return null;
    throw error;
  }
}

const CANONICAL_FALLBACK = {
  pending: {
    key: 'pending',
    label: '待触发',
    tone: 'neutral',
    badgeClass: 'badge',
    runStatusClass: '',
  },
  queued: {
    key: 'queued',
    label: '排队中',
    tone: 'neutral',
    badgeClass: 'badge',
    runStatusClass: 'is-running',
  },
  waiting: {
    key: 'queued',
    label: '排队中',
    tone: 'neutral',
    badgeClass: 'badge',
    runStatusClass: 'is-running',
  },
  reading: {
    key: 'running',
    label: '进行中',
    tone: 'info',
    badgeClass: 'badge is-info',
    runStatusClass: 'is-running',
  },
  running: {
    key: 'running',
    label: '进行中',
    tone: 'info',
    badgeClass: 'badge is-info',
    runStatusClass: 'is-running',
  },
  triggered: {
    key: 'running',
    label: '进行中',
    tone: 'info',
    badgeClass: 'badge is-info',
    runStatusClass: 'is-running',
  },
  reviewing: {
    key: 'reviewing',
    label: '审查中',
    tone: 'info',
    badgeClass: 'badge is-info',
    runStatusClass: 'is-running',
  },
  blocked: {
    key: 'reviewing',
    label: '审查中',
    tone: 'warning',
    badgeClass: 'badge is-warning',
    runStatusClass: 'is-partial',
  },
  completed: {
    key: 'completed',
    label: '已完成',
    tone: 'success',
    badgeClass: 'badge is-success',
    runStatusClass: 'is-done',
  },
  passed: {
    key: 'completed',
    label: '已完成',
    tone: 'success',
    badgeClass: 'badge is-success',
    runStatusClass: 'is-done',
  },
  saved: {
    key: 'completed',
    label: '已完成',
    tone: 'success',
    badgeClass: 'badge is-success',
    runStatusClass: 'is-done',
  },
  partial: {
    key: 'partial',
    label: '部分完成',
    tone: 'warning',
    badgeClass: 'badge is-warning',
    runStatusClass: 'is-partial',
  },
  cancelled: {
    key: 'cancelled',
    label: '已取消',
    tone: 'neutral',
    badgeClass: 'badge',
    runStatusClass: 'is-failed',
  },
  stopped: {
    key: 'stopped',
    label: '已停止',
    tone: 'neutral',
    badgeClass: 'badge',
    runStatusClass: 'is-failed',
  },
  interrupted: {
    key: 'stopped',
    label: '已停止',
    tone: 'neutral',
    badgeClass: 'badge',
    runStatusClass: 'is-failed',
  },
  failed: {
    key: 'failed',
    label: '失败',
    tone: 'error',
    badgeClass: 'badge is-error',
    runStatusClass: 'is-failed',
  },
  待触发: {
    key: 'pending',
    label: '待触发',
    tone: 'neutral',
    badgeClass: 'badge',
    runStatusClass: '',
  },
  排队中: {
    key: 'queued',
    label: '排队中',
    tone: 'neutral',
    badgeClass: 'badge',
    runStatusClass: 'is-running',
  },
  等待跟进: {
    key: 'queued',
    label: '排队中',
    tone: 'neutral',
    badgeClass: 'badge',
    runStatusClass: 'is-running',
  },
  进行中: {
    key: 'running',
    label: '进行中',
    tone: 'info',
    badgeClass: 'badge is-info',
    runStatusClass: 'is-running',
  },
  执行中: {
    key: 'running',
    label: '进行中',
    tone: 'info',
    badgeClass: 'badge is-info',
    runStatusClass: 'is-running',
  },
  采集中: {
    key: 'running',
    label: '进行中',
    tone: 'info',
    badgeClass: 'badge is-info',
    runStatusClass: 'is-running',
  },
  读取资料: {
    key: 'running',
    label: '进行中',
    tone: 'info',
    badgeClass: 'badge is-info',
    runStatusClass: 'is-running',
  },
  正在核对: {
    key: 'running',
    label: '进行中',
    tone: 'info',
    badgeClass: 'badge is-info',
    runStatusClass: 'is-running',
  },
  正在核对原文: {
    key: 'running',
    label: '进行中',
    tone: 'info',
    badgeClass: 'badge is-info',
    runStatusClass: 'is-running',
  },
  审查中: {
    key: 'reviewing',
    label: '审查中',
    tone: 'info',
    badgeClass: 'badge is-info',
    runStatusClass: 'is-running',
  },
  独立审查中: {
    key: 'reviewing',
    label: '审查中',
    tone: 'info',
    badgeClass: 'badge is-info',
    runStatusClass: 'is-running',
  },
  待确认: {
    key: 'reviewing',
    label: '审查中',
    tone: 'warning',
    badgeClass: 'badge is-warning',
    runStatusClass: 'is-partial',
  },
  待核对: {
    key: 'reviewing',
    label: '审查中',
    tone: 'warning',
    badgeClass: 'badge is-warning',
    runStatusClass: 'is-partial',
  },
  需要处理: {
    key: 'reviewing',
    label: '审查中',
    tone: 'warning',
    badgeClass: 'badge is-warning',
    runStatusClass: 'is-partial',
  },
  已完成: {
    key: 'completed',
    label: '已完成',
    tone: 'success',
    badgeClass: 'badge is-success',
    runStatusClass: 'is-done',
  },
  已发布: {
    key: 'completed',
    label: '已完成',
    tone: 'success',
    badgeClass: 'badge is-success',
    runStatusClass: 'is-done',
  },
  已核验: {
    key: 'completed',
    label: '已完成',
    tone: 'success',
    badgeClass: 'badge is-success',
    runStatusClass: 'is-done',
  },
  已处理: {
    key: 'completed',
    label: '已完成',
    tone: 'success',
    badgeClass: 'badge is-success',
    runStatusClass: 'is-done',
  },
  已获取: {
    key: 'completed',
    label: '已完成',
    tone: 'success',
    badgeClass: 'badge is-success',
    runStatusClass: 'is-done',
  },
  部分完成: {
    key: 'partial',
    label: '部分完成',
    tone: 'warning',
    badgeClass: 'badge is-warning',
    runStatusClass: 'is-partial',
  },
  已暂停: {
    key: 'partial',
    label: '部分完成',
    tone: 'warning',
    badgeClass: 'badge is-warning',
    runStatusClass: 'is-partial',
  },
  三轮审查结束: {
    key: 'partial',
    label: '部分完成',
    tone: 'warning',
    badgeClass: 'badge is-warning',
    runStatusClass: 'is-partial',
  },
  已取消: {
    key: 'cancelled',
    label: '已取消',
    tone: 'neutral',
    badgeClass: 'badge',
    runStatusClass: 'is-failed',
  },
  已停止: {
    key: 'stopped',
    label: '已停止',
    tone: 'neutral',
    badgeClass: 'badge',
    runStatusClass: 'is-failed',
  },
  已中断: {
    key: 'stopped',
    label: '已停止',
    tone: 'neutral',
    badgeClass: 'badge',
    runStatusClass: 'is-failed',
  },
  执行中断: {
    key: 'stopped',
    label: '已停止',
    tone: 'neutral',
    badgeClass: 'badge',
    runStatusClass: 'is-failed',
  },
  已停止跟进: {
    key: 'stopped',
    label: '已停止',
    tone: 'neutral',
    badgeClass: 'badge',
    runStatusClass: 'is-failed',
  },
  失败: {
    key: 'failed',
    label: '失败',
    tone: 'error',
    badgeClass: 'badge is-error',
    runStatusClass: 'is-failed',
  },
  执行失败: {
    key: 'failed',
    label: '失败',
    tone: 'error',
    badgeClass: 'badge is-error',
    runStatusClass: 'is-failed',
  },
  获取失败: {
    key: 'failed',
    label: '失败',
    tone: 'error',
    badgeClass: 'badge is-error',
    runStatusClass: 'is-failed',
  },
};

export function resolveRunStatus(raw, fallbackLabel = '') {
  if (raw === 'none') {
    return {
      key: 'none',
      label: fallbackLabel || '未启用',
      tone: 'neutral',
      badgeClass: 'badge',
      runStatusClass: '',
    };
  }
  if (typeof ui.normalizeStatus === 'function') {
    return ui.normalizeStatus(raw, fallbackLabel);
  }
  const normalized = CANONICAL_FALLBACK[String(raw || '').trim()];
  if (normalized) {
    return fallbackLabel ? { ...normalized, label: fallbackLabel } : normalized;
  }
  return {
    key: String(raw || ''),
    label: fallbackLabel || String(raw || '未记录'),
    tone: 'neutral',
    badgeClass: 'badge',
    runStatusClass: '',
  };
}

export const activeRunStatus = status =>
  ['queued', 'waiting', 'reading', 'running', 'triggered', 'reviewing'].includes(status);

export function runStatus(status, label) {
  const info = resolveRunStatus(status, label);
  const cls = info.runStatusClass ? ' ' + info.runStatusClass : '';
  return `<span class="run-status${cls}">${e(info.label)}</span>`;
}

export const runTypes = {
  all: '全部类型',
  daily: '日常更新',
  manual: '手工更新',
  full_check: '全量检查',
};
export const checkOutcomes = {
  consistent: '已核实一致',
  missing_found: '发现漏存',
  unverifiable: '未能核实',
  local_only: '仅本地核验',
};
export const readbackLabels = {
  passed: '打开验证通过',
  partial: '已验证可读部分',
  failed: '打开验证失败',
  skipped: '未执行打开验证',
};
export const workingPhases = ['queued', 'running', 'waiting'];
export const issuePhases = ['partial', 'failed', 'blocked', 'interrupted'];
export const onlineKinds = { document: '文档', chat: '群聊', meeting: '会议纪要' };
const weekday = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
const workdays = [1, 2, 3, 4, 5];
const daily = [1, 2, 3, 4, 5, 6, 0];
const presets = [
  ['workdays', '工作日每天'],
  ['daily', '每天'],
  ['weekly', '每周一次'],
  ['custom', '自定义星期'],
  ['manual', '仅手动'],
];
const sortedDays = days => [...days].sort((a, b) => a - b);
const defaultFrequency = (enabled, days) => {
  if (!enabled) return 'manual';
  if (days.length === 7) return 'daily';
  if (days.length === 5 && workdays.every(day => days.includes(day))) return 'workdays';
  return days.length === 1 ? 'weekly' : 'custom';
};
const checkbox = checked => (checked ? ' checked' : '');
const modeOptions = (options, value) =>
  options
    .map(
      ([id, label]) =>
        `<option value="${e(id)}"${String(id) === String(value) ? ' selected' : ''}>${e(label)}</option>`
    )
    .join('');
const select = (label, name, value, options) =>
  `<label class="field"><span>${e(label)}</span><select name="${e(name)}">${modeOptions(options, value)}</select></label>`;
const numberOptions = (recommended, value, unit) =>
  [...new Set([...recommended, value])].sort((a, b) => a - b).map(n => [n, n + ' ' + unit]);

export function libraryPageKey(route) {
  if (route.view === 'material' && route.back) {
    const list = Object.fromEntries(new URLSearchParams(route.back));
    if (list.view === 'library') return libraryPageKey(list);
  }
  return route.view === 'library'
    ? JSON.stringify([
        route.kind,
        Number(route.offset) || 0,
        route.q || '',
        route.tag || 'all',
        route.usage === 'all' || !route.usage ? '' : route.usage,
      ])
    : null;
}

export function currentPageSelection(items, selected) {
  return items.filter(item => selected.has(item.materialId || item.recordId));
}
export function keepLibrarySelection(selected, previous, next) {
  if (libraryPageKey(previous) !== libraryPageKey(next)) selected.clear();
}

export function historyVersions(versions, counts, snapshotId, sourceId) {
  return versions.map(version => ({
    ...version,
    referenceCount:
      counts.get((version.sourceId || sourceId) + '~' + version.snapshotId) ??
      version.referenceCount ??
      counts.get(version.snapshotId) ??
      null,
    reading:
      version.snapshotId === snapshotId &&
      (!sourceId || !version.sourceId || sourceId === version.sourceId),
  }));
}

export function historicalVersion(source, versions) {
  if (source.kind === 'chat' || !source.snapshotId) return null;
  const latest = versions[0];
  return latest && latest.snapshotId !== source.snapshotId ? latest : null;
}

export function updateLabel(item) {
  return item.pendingCount > 0 ? '补齐' : '更新';
}

export function attentionLabel(item) {
  return item.pendingCount > 0
    ? `待补 ${item.pendingCount} 项`
    : Object.hasOwn(item, 'lastSyncIssue')
      ? item.lastSyncIssue || ''
      : item.lastReadError
        ? '最近更新失败'
        : '';
}

export function updateSelection(items) {
  const unique = new Map();
  for (const item of items) {
    if (item.kind === 'manual') continue;
    for (const id of item.updateEntryIds ?? item.entryIds ?? [item.id])
      unique.set(id, item.title || id);
  }
  return { sourceIds: [...unique.keys()], titles: [...unique.values()] };
}

export function batchUpdateConfirmation(titles) {
  return `<p>将按采集设置更新当前页选中的 ${titles.length} 个来源。</p><ul class="source-batch-list">${titles.map(title => `<li>${e(title)}</li>`).join('')}</ul><p class="small muted">保存后会从资料库打开验证，结果可在运行记录查看。</p>`;
}

export function scheduleLabel(plan) {
  if (!plan?.enabled) return '仅手动';
  if (plan.legacyIntervalMinutes) return `原有每 ${plan.legacyIntervalMinutes} 分钟计划`;
  const mode = defaultFrequency(plan.enabled, plan.days || []);
  const frequency = ['workdays', 'daily'].includes(mode)
    ? presets.find(([id]) => id === mode)[1]
    : daily
        .filter(day => plan.days.includes(day))
        .map(day => weekday[day])
        .join('、');
  return `${frequency} · 北京时间 ${plan.time}`;
}

export function scheduleFields(key, plan, { name, inherits = false, global = false } = {}) {
  const mode = inherits ? 'inherit' : defaultFrequency(plan.enabled, plan.days || []);
  const options = global
    ? presets.map(([id, label]) => [id, id === 'manual' ? '全部仅手动' : label])
    : [['inherit', '继承默认计划'], ...presets];
  const week = daily.map(day => [day, weekday[day]]);
  const fields = mode === 'inherit' || mode === 'manual';
  const catchUpDisabled = mode === 'manual';
  return `<div class="sync-plan" role="group" aria-label="${e(name)}" data-sync-plan>
    <h3>${e(name)}</h3>
    <div class="sync-plan-fields">
      ${select('更新频率', key + '-frequency', mode, options)}
      <fieldset class="sync-plan-field" data-sync-field="weekly"${mode !== 'weekly' ? ' hidden disabled' : ''}>
        <legend class="sr-only">执行星期</legend>${select('执行星期', key + '-weekday', plan.days?.[0] ?? 1, week)}
      </fieldset>
      <fieldset class="sync-plan-field" data-sync-field="custom"${mode !== 'custom' ? ' hidden disabled' : ''}>
        <legend>执行星期</legend><div class="catalog-checkboxes">${week.map(([day, label]) => `<label class="checkbox"><input type="checkbox" name="${e(key + '-days')}" value="${day}"${checkbox(plan.days?.includes(day))}>${e(label)}</label>`).join('')}</div>
      </fieldset>
      <fieldset class="sync-plan-field" data-sync-field="time"${fields ? ' hidden disabled' : ''}>
        <legend class="sr-only">执行时刻</legend>${field('北京时间', key + '-time', plan.time || '08:00', { type: 'time', required: true })}
      </fieldset>
    </div>
    ${global ? `<label class="checkbox"><input type="checkbox" name="catch-up"${checkbox(plan.catchUpMissedDay)}${catchUpDisabled ? ' disabled' : ''}><span>错过执行时间时，当天恢复后补跑一次</span></label><p class="materials-row-meta" data-sync-catch-up-hint${catchUpDisabled ? '' : ' hidden'}>仅手动模式不启用错过补跑。</p>` : ''}
  </div>`;
}

export function updateScheduleFields(select) {
  if (!select.name?.endsWith('-frequency')) return;
  const plan = select.closest('[data-sync-plan]');
  for (const element of plan?.querySelectorAll('[data-sync-field]') || []) {
    const mode = select.value,
      field = element.dataset.syncField;
    const enabled = field === 'time' ? !['manual', 'inherit'].includes(mode) : field === mode;
    element.hidden = element.disabled = !enabled;
  }
  const catchUp = plan?.querySelector?.('[name="catch-up"]');
  if (catchUp) {
    const manual = select.value === 'manual';
    catchUp.disabled = manual;
    const hint = plan.querySelector?.('[data-sync-catch-up-hint]');
    if (hint) hint.hidden = !manual;
  }
}

export function scheduleInput(values, key) {
  const mode = values.get(key + '-frequency');
  if (mode === 'inherit') return { inherit: true };
  if (mode === 'manual') return { enabled: false, days: [] };
  const days = {
    workdays,
    daily,
    weekly: values.has(key + '-weekday') ? [Number(values.get(key + '-weekday'))] : [],
    custom: values.getAll(key + '-days').map(Number),
  }[mode];
  const time = values.get(key + '-time');
  if (!days?.length || days.some(day => !daily.includes(day)))
    throw Error('请至少选择一个执行星期');
  if (typeof time !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time))
    throw Error('请填写有效的北京时间');
  return { enabled: true, days: sortedDays(days), time };
}

const comparablePlan = (plan, inherited) =>
  inherited
    ? { inherit: true }
    : plan.enabled
      ? { enabled: true, days: sortedDays(plan.days), time: plan.time }
      : { enabled: false, days: [] };

export function planInputForType(settings, kind) {
  const { global, types } = settings.schedule;
  const override = types[kind];
  const plan = { ...global, ...override };
  if (plan.enabled && !plan.days.length) plan.days = workdays;
  return { plan, inherits: override.inherit };
}

export function checkStrategyFields(strategy) {
  return `<div class="sync-check-grid">
    <div class="sync-plan" role="group" aria-label="文档"><h3>文档</h3>
      <p class="materials-row-meta">对照版本、修改时间与本地原文。深度核对同时检查评论、图片和附件清单。</p>
      <div class="sync-plan-fields">
        ${select('核对深度', 'document-depth', strategy.document.depth, [
          ['standard', '标准核对'],
          ['deep', '深度核对'],
        ])}
        ${select('单篇超时', 'document-timeout', strategy.document.timeoutSec, numberOptions([20, 30, 60], strategy.document.timeoutSec, '秒'))}
      </div><p class="materials-row-meta">遇到无权限、编辑中、超时或版本信息不足，记为「未能核实」。</p>
    </div>
    <div class="sync-plan" role="group" aria-label="群聊"><h3>群聊</h3>
      <p class="materials-row-meta">分段对照消息编号、时间、历史覆盖和附件可读性。</p>
      ${select('分段跨度', 'chat-segment', strategy.chat.segmentDays, numberOptions([3, 7, 14], strategy.chat.segmentDays, '天'))}
      <p class="materials-row-meta">持续限流的时段记为「未能核实」，其他时段继续检查。</p>
    </div>
    <div class="sync-plan" role="group" aria-label="会议纪要"><h3>会议纪要</h3>
      <p class="materials-row-meta">按来源设置核对平台已有产物，录音仅在采集策略开启时核对。</p>
      <label class="checkbox"><input type="checkbox" name="meeting-roster"${checkbox(strategy.meeting.verifyRoster)}><span>同时核对采集策略中的参会人名单</span></label>
      <p class="materials-row-meta">平台没有给出明确录制信息或无权读取时，记为「未能核实」。</p>
    </div>
    <div class="sync-plan" role="group" aria-label="人工材料"><h3>人工材料</h3><p class="materials-row-meta">仅打开本地原件和附件。丢失或损坏时登记本地异常。</p></div>
  </div>`;
}

export function syncSettingsInput(values, current) {
  const globalPlan = scheduleInput(values, 'global');
  const nextGlobal = {
    ...globalPlan,
    catchUpMissedDay: globalPlan.enabled
      ? values.has('catch-up')
      : Boolean(current.schedule.global.catchUpMissedDay),
  };
  const priorGlobal = {
    ...comparablePlan(current.schedule.global),
    catchUpMissedDay: current.schedule.global.catchUpMissedDay,
  };
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const schedule = {};
  if (!same(nextGlobal, priorGlobal)) schedule.global = nextGlobal;
  const edits = {};
  for (const kind of Object.keys(onlineKinds)) {
    const prior = planInputForType(current, kind);
    const next = scheduleInput(values, kind);
    if (!same(next, comparablePlan(prior.plan, prior.inherits))) {
      const catchUp = current.schedule.types[kind].catchUpMissedDay;
      edits[kind] =
        next.inherit || catchUp === undefined ? next : { ...next, catchUpMissedDay: catchUp };
    }
  }
  if (Object.keys(edits).length) schedule.types = edits;
  const strategy = {
    document: {
      depth: values.get('document-depth'),
      timeoutSec: Number(values.get('document-timeout')),
    },
    chat: { segmentDays: Number(values.get('chat-segment')) },
    meeting: { verifyRoster: values.has('meeting-roster') },
  };
  const checkStrategy = Object.fromEntries(
    Object.entries(strategy).filter(([kind, fields]) =>
      Object.entries(fields).some(([name, value]) => current.checkStrategy[kind][name] !== value)
    )
  );
  return {
    version: current.version,
    ...(Object.keys(schedule).length && { schedule }),
    ...(Object.keys(checkStrategy).length && { checkStrategy }),
  };
}

export function fullCheckConfirmation({ document, chat, meeting }) {
  return `<p>检查全部已登记来源，包括设为仅手动的在线来源和人工材料。</p>
  <dl class="catalog-facts">
    <dt>文档</dt><dd>${document.depth === 'deep' ? '深度核对，含评论、图片和附件清单' : '标准核对，含版本、修改时间和本地可读性'} · 单篇限时 ${e(document.timeoutSec)} 秒</dd>
    <dt>群聊</dt><dd>每 ${e(chat.segmentDays)} 天分段核对消息和附件</dd>
    <dt>会议纪要</dt><dd>按来源策略核对已有产物${meeting.verifyRoster ? '和策略内参会人名单' : '，跳过参会人名单'}</dd>
    <dt>人工材料</dt><dd>仅核验本地原件和附件</dd>
  </dl>
  <p class="small muted">检查只登记缺口。启用自动补齐后，另建一条更新任务，保存后打开验收。</p>`;
}

export const autoRepairOption =
  '<label class="checkbox sync-auto-repair"><input name="autoRepair" type="checkbox" checked>发现漏存后，自动发起一次补齐更新（包含设为仅手动的来源）</label>';

export function fullCheckInput(values, settingsVersion, makeRequestId, ontologyFollowUp) {
  const input = {
    autoRepair: values.has('autoRepair'),
    settingsVersion,
    ...(ontologyFollowUp && { ontologyFollowUp }),
  };
  return { ...input, requestId: makeRequestId(input) };
}

export function repairableSources(task) {
  return task.phase === 'completed' && task.runType === 'full_check'
    ? new Set(
        task.items
          .filter(
            item =>
              item.outcome === 'missing_found' &&
              item.source.kind !== 'manual' &&
              item.policy.executor !== 'manual' &&
              item.remainingPending?.length
          )
          .map(item => item.sourceId)
      )
    : new Set();
}

export function resultLabel(item, phases = {}) {
  if (item.outcome === 'local_only' && item.readback?.status === 'failed') return '本地打开异常';
  if (item.outcome) return checkOutcomes[item.outcome] || item.outcome;
  if (item.state === 'saved' && item.readback?.status === 'passed') return '更新成功';
  if (item.state === 'unchanged') return '内容未变化';
  return phases[item.state] || resolveRunStatus(item.state).label;
}

export function chatRangePurpose(item) {
  if (item.rangePurpose) return item.rangePurpose;
  if (!item.range || item.mode !== 'incremental' || item.explicitWindow) return 'selected';
  return item.knownMessages?.some(row => row.uncertain || row.revision == null) ? 'history' : 'new';
}

export function chatRunGroups(task) {
  const groups = new Map();
  for (const item of task.items) {
    const group = groups.get(item.sourceId) || {
      title: item.source.title,
      items: [],
      fresh: 0,
      history: 0,
    };
    group.items.push(item);
    if (chatRangePurpose(item) === 'new') group.fresh++;
    if (chatRangePurpose(item) === 'history') group.history++;
    groups.set(item.sourceId, group);
  }
  return [...groups.values()];
}

export const currentReadbackStatus = item =>
  item.automaticallyRepaired ? 'passed' : item.readback?.status;

export function runSummary(task) {
  if (task?.summary && !Array.isArray(task.items)) {
    return {
      sources: task.summary.sources ?? task.targetCount ?? 0,
      completed: task.summary.completed ?? 0,
      missing: task.summary.missing ?? 0,
      unverified: task.summary.unverified ?? 0,
      attention: task.summary.attention ?? 0,
    };
  }
  const bySource = new Map();
  for (const item of task.items || []) {
    const group = bySource.get(item.sourceId) || [];
    group.push(item);
    bySource.set(item.sourceId, group);
  }
  const totals = { sources: bySource.size, completed: 0, missing: 0, unverified: 0, attention: 0 };
  for (const items of bySource.values()) {
    if (items.some(item => item.outcome === 'missing_found')) totals.missing++;
    if (items.some(item => item.outcome === 'unverifiable' || item.unverifiedSegments))
      totals.unverified++;
    if (
      items.some(
        item =>
          !item.automaticallyRepaired &&
          (issuePhases.includes(item.state) || currentReadbackStatus(item) === 'failed')
      )
    )
      totals.attention++;
    if (
      items.every(
        item => item.automaticallyRepaired || ['saved', 'unchanged', 'checked'].includes(item.state)
      )
    )
      totals.completed++;
  }
  return totals;
}

const dispatchDefaults = {
  'ontology-coordinator': {
    id: 'ontology-coordinator',
    name: '本体统筹 Agent',
    icon: 'commander',
    tone: 'is-commander',
  },
  'ontology-manager': { id: 'ontology-manager', name: '本体管理 Agent', icon: 'robot' },
};

export function dispatchAgent(agents = [], mode = 'auto', count = 0) {
  const coordinator = agents.find(agent => agent.id === 'ontology-coordinator');
  const id =
    mode === 'auto' && count > 1 && coordinator?.enabled !== false
      ? 'ontology-coordinator'
      : 'ontology-manager';
  return agents.find(agent => agent.id === id) || dispatchDefaults[id];
}

function concurrencyLimit(agents) {
  const limit = Number(
    agents.find(agent => agent.id === 'ontology-coordinator')?.rules?.concurrencyLimit
  );
  return Number.isInteger(limit) && limit >= 1 && limit <= 10 ? limit : 8;
}

export function renderConcurrency({
  agents = [],
  mode = 'auto',
  itemCount = 0,
  disabled = false,
} = {}) {
  const choose = (value, label) =>
    `<label class="checkbox"><input type="radio" name="concurrencyMode" value="${value}"${checkbox(value === mode)}${disabled ? ' disabled' : ''}><span>${label}</span></label>`;
  return `<div class="orchestration-options" data-concurrency-options data-item-count="${itemCount}">
    <div class="orchestration-key"><span id="concurrency-label">Agent 并发数</span><div class="orchestration-radios" role="radiogroup" aria-labelledby="concurrency-label">
      ${choose('auto', `按需并发（上限 ${concurrencyLimit(agents)}）`)}${choose('single', '单一队列（并发数：1）')}</div></div>
    <div class="orchestration-key"><span>调度 Agent</span><span data-dispatch-agent aria-live="polite">${agentIdentity(dispatchAgent(agents, mode, itemCount))}</span></div>
  </div>`;
}

export function refreshConcurrency(root, agents = [], itemCount) {
  const area = root.querySelector('[data-concurrency-options]');
  if (!area) return;
  const mode = area.querySelector('input:checked')?.value || 'auto';
  const count = itemCount ?? Number(area.dataset.itemCount);
  area.dataset.itemCount = count;
  area.querySelector('[data-dispatch-agent]').innerHTML = agentIdentity(
    dispatchAgent(agents, mode, count)
  );
}

export function renderFollowUp({
  value = {},
  agents = [],
  ontologies = [],
  itemCount = 2,
  label = '步骤 1 验收完成后触发步骤 2',
  optional = true,
} = {}) {
  const known = ontologies.some(ontology => ontology.id === value.ontologyId);
  const ontologyId = known ? value.ontologyId : value.ontologyId ? '' : ontologies[0]?.id || '';
  const enabled = !!value.enabled && ontologies.length > 0;
  const disabled = optional && !enabled;
  const guardOversized = value.guardOversized !== false;
  const maxAutoBlocks =
    Number.isFinite(Number(value.maxAutoBlocks)) && Number(value.maxAutoBlocks) > 0
      ? Number(value.maxAutoBlocks)
      : 800;
  const maxAutoImages =
    Number.isFinite(Number(value.maxAutoImages)) && Number(value.maxAutoImages) >= 0
      ? Number(value.maxAutoImages)
      : 30;
  const thresholdDisabled = disabled || !guardOversized;
  return `<div class="orchestration-follow-up" data-ontology-follow-up>
    ${optional ? `<div class="orchestration-key"><span>触发方式</span><label class="checkbox"><input type="checkbox" name="followUpEnabled"${checkbox(enabled)}${ontologies.length ? '' : ' disabled'}><span>${e(label)}</span></label></div>` : ''}
    <label class="orchestration-key"><span>目标本体</span><select name="followUpOntology" required ${disabled ? 'disabled' : ''}>
      ${!ontologyId ? `<option value="">${value.ontologyId ? '原目标本体不可用，请重新选择' : '请选择本体'}</option>` : ''}
      ${modeOptions(
        ontologies.map(ontology => [ontology.id, ontology.name || ontology.id]),
        ontologyId
      )}
    </select></label>
    ${renderConcurrency({ agents, mode: value.concurrencyMode || 'auto', itemCount, disabled })}
    <div class="orchestration-key"><span>待补项处理</span><label class="checkbox">
      <input type="checkbox" name="deferPendingGaps"${checkbox(value.deferPendingGaps !== false)}${disabled ? ' disabled' : ''}><span>${optional ? '存在待补项的资料暂缓进入步骤 2' : '存在待补项时暂缓该资料进入本体'}</span></label></div>
    <div class="orchestration-key"><span>超长资料保护</span><div class="sync-guard-group">
      <label class="checkbox"><input type="checkbox" name="guardOversized"${checkbox(guardOversized)}${disabled ? ' disabled' : ''}><span>超长资料暂缓自动提炼（转人工确认）</span></label>
      <div class="sync-plan-fields sync-threshold-fields">
        <label class="field"><span>单份段落上限</span><input type="number" name="maxAutoBlocks" min="1" step="1" value="${e(maxAutoBlocks)}"${thresholdDisabled ? ' disabled' : ''}></label>
        <label class="field"><span>必看图片上限</span><input type="number" name="maxAutoImages" min="0" step="1" value="${e(maxAutoImages)}"${thresholdDisabled ? ' disabled' : ''}></label>
      </div>
    </div></div>
    <div class="orchestration-key"><span>综述更新</span><label class="checkbox">
      <input type="checkbox" name="updateOverview"${checkbox(!!value.updateOverview)}${disabled ? ' disabled' : ''}><span>本批整理并发布完成后，自动更新业务综述</span></label></div>
  </div>`;
}

export function updateFollowUpFields(form, agents, count) {
  const group = form?.querySelector('[data-ontology-follow-up]');
  if (!group) return;
  const enable = group.querySelector('[name="followUpEnabled"]');
  let step2Enabled = true;
  if (enable) {
    enable.disabled = !group.querySelector(
      '[name="followUpOntology"] option[value]:not([value=""])'
    );
    step2Enabled = !enable.disabled && enable.checked;
    for (const input of group.querySelectorAll('select, input:not([name="followUpEnabled"])'))
      input.disabled = !step2Enabled;
  }
  const guard = group.querySelector('[name="guardOversized"]');
  if (guard) {
    const thresholdDisabled = !step2Enabled || !guard.checked;
    for (const name of ['maxAutoBlocks', 'maxAutoImages']) {
      const input = group.querySelector(`[name="${name}"]`);
      if (input) input.disabled = thresholdDisabled;
    }
  }
  refreshConcurrency(group, agents, count);
}

export function followUpInput(values, group, prior = {}) {
  const control = name => group?.querySelector(`[name="${name}"]`);
  const optional = control('followUpEnabled');
  const guardControl = control('guardOversized');
  const guardOversized = guardControl
    ? guardControl.checked
    : values?.has?.('guardOversized')
      ? !['false', '0'].includes(String(values.get('guardOversized')))
      : (prior.guardOversized ?? true);
  const rawBlocks =
    values?.get?.('maxAutoBlocks') ?? control('maxAutoBlocks')?.value ?? prior.maxAutoBlocks;
  const parsedBlocks = Number.parseInt(rawBlocks, 10);
  const maxAutoBlocks = Number.isFinite(parsedBlocks) && parsedBlocks > 0 ? parsedBlocks : 800;
  const rawImages =
    values?.get?.('maxAutoImages') ?? control('maxAutoImages')?.value ?? prior.maxAutoImages;
  const parsedImages = Number.parseInt(rawImages, 10);
  const maxAutoImages = Number.isFinite(parsedImages) && parsedImages >= 0 ? parsedImages : 30;
  return {
    enabled: optional ? values.has('followUpEnabled') : true,
    ontologyId:
      values.get('followUpOntology') ??
      control('followUpOntology')?.value ??
      prior.ontologyId ??
      '',
    concurrencyMode:
      (values.get('concurrencyMode') ??
        group?.querySelector('[name="concurrencyMode"]:checked')?.value ??
        prior.concurrencyMode) === 'single'
        ? 'single'
        : 'auto',
    deferPendingGaps: control('deferPendingGaps')?.checked ?? prior.deferPendingGaps ?? true,
    updateOverview: control('updateOverview')?.checked ?? prior.updateOverview ?? false,
    guardOversized,
    maxAutoBlocks,
    maxAutoImages,
  };
}

export function readFollowUp(root, prior = {}) {
  const form = root?.tagName === 'FORM' ? root : root?.querySelector?.('form');
  const group = root?.matches?.('[data-ontology-follow-up]')
    ? root
    : root?.querySelector?.('[data-ontology-follow-up]');
  return followUpInput(form ? new FormData(form) : new URLSearchParams(), group, prior);
}

const isCollectionTaskActive = task => {
  if (!task) return false;
  if (['queued', 'running'].includes(task.phase)) return true;
  if (['queued', 'running'].includes(task.currentPhase)) return true;
  if (['queued', 'running'].includes(task.step1?.status)) return true;
  const step2Status = task.step2?.status;
  if (['running', 'triggered', 'queued'].includes(step2Status)) return true;
  if (
    step2Status === 'pending' &&
    (['queued', 'running', 'waiting'].includes(task.phase) ||
      (task.step1Items?.length ?? task.step1ItemCount ?? 0) > 0)
  )
    return true;
  return false;
};

export function hasActiveCollectionTasks(view, data) {
  if (!data) return false;
  if (view === 'collection') return isCollectionTaskActive(data);
  if (view === 'collections') return (data.items || []).some(isCollectionTaskActive);
  return false;
}

export function materialVersion(item) {
  return item.versionLabel ? `<span class="badge">${e(item.versionLabel)}</span>` : '—';
}

export function materialGaps(item) {
  const count = item.pendingCount ?? item.remainingPending?.length;
  return count > 0
    ? `<span class="badge is-warning">待补 ${e(count)} 项</span>`
    : item.gaps?.length
      ? '<span class="badge is-warning">部分时段待补</span>'
      : '';
}

export function renderBatchSync({
  items = [],
  selected = new Set(),
  kind = 'all',
  count = selected.size,
  hasNext = false,
  hasPrevious = false,
} = {}) {
  const tabs = [['all', '全部'], ...Object.entries(onlineKinds)]
    .map(
      ([key, label]) =>
        `<button type="button" class="view-segment ${key === kind ? 'active' : ''}" data-action="batch-sync-kind" data-kind="${key}" aria-pressed="${key === kind}">${label}</button>`
    )
    .join('');
  const rows = items
    .filter(item => item.kind !== 'manual')
    .map(item => {
      const entries = updateSelection([item]).sourceIds;
      return `<tr>
    <td><label class="checkbox"><input type="checkbox" name="syncSources" value="${e(item.id)}" data-entries="${e(JSON.stringify(entries))}" aria-label="选择 ${e(item.title || item.id)}"${checkbox(entries.length && entries.every(id => selected.has(id)))} ${entries.length ? '' : 'disabled'}></label></td>
    <td>${e(item.title || item.id)}<small>${e(onlineKinds[item.kind] || '')}</small></td>
    <td>${materialVersion(item)}</td><td>${materialGaps(item) || '—'}</td>
  </tr>`;
    })
    .join('');
  return `<section class="batch-sync-picker"><h3>步骤 1 · 资料同步与可读核验（已选 <span data-batch-sync-count>${count}</span> 份）</h3>
    <div class="view-segments" aria-label="来源类型">${tabs}</div>
    <div class="table-wrap"><table class="materials-table"><thead><tr><th>选择</th><th>来源资料</th><th>当前版本</th><th>状态</th></tr></thead>
      <tbody>${rows || '<tr><td colspan="4">没有可更新的在线来源。</td></tr>'}</tbody></table></div>
    ${
      hasNext || hasPrevious
        ? `<div class="pagination"><div class="pagination-controls"><button type="button" data-action="batch-sync-page" data-dir="-1" ${hasPrevious ? '' : 'disabled'}>上一页</button>
      <button type="button" data-action="batch-sync-page" data-dir="1" ${hasNext ? '' : 'disabled'}>下一页</button></div></div>`
        : ''
    }
  </section>`;
}

export function collectionSteps(task, agents = [], ontologies = []) {
  const step1 = task.step1 || {};
  const step2 = task.step2 || {};
  const totals = runSummary(task);
  const status = task.currentPhase || step1.status || task.phase;
  const count = task.step1Items?.length ?? task.step1ItemCount ?? totals.completed;
  const dispatchCount = workingPhases.includes(status)
    ? totals.sources
    : (task.step1Items?.length ?? task.step1ItemCount ?? totals.sources);
  const scope = step1.scope || `${totals.sources} 个来源`;
  return [
    {
      number: 1,
      label: '资料同步与可读核验',
      actor: agentIdentity({ name: '资料服务', icon: 'system' }),
      scope,
      status,
      summary:
        step1.summary ||
        (task.runType === 'full_check'
          ? `漏存 ${totals.missing} 个 · 未能核实 ${totals.unverified} 个`
          : `已完成 ${totals.completed} 个 · 异常 ${totals.attention} 个`),
    },
    {
      number: 2,
      label: '本体整理',
      actor: agentIdentity(dispatchAgent(agents, step2.concurrencyMode, dispatchCount)),
      scope:
        step2.ontologyName ||
        ontologies.find(ontology => ontology.id === step2.ontologyId)?.name ||
        step2.ontologyId ||
        '—',
      status: step2.status || 'none',
      summary:
        step2.summary ||
        (step2.status === 'pending'
          ? '步骤 1 验收完成后触发'
          : step2.concurrency != null
            ? `Agent 并发数：${step2.concurrency}`
            : step2.concurrencyMode === 'single'
              ? '单一队列（并发数：1）'
              : step2.concurrencyMode === 'auto'
                ? `按需并发（上限 ${concurrencyLimit(agents)}）`
                : '—'),
      batchId: step2.batchId,
      ontologyId: step2.ontologyId,
      concurrencyMode: step2.concurrencyMode,
      canLaunch:
        ['completed', 'partial'].includes(status) &&
        count > 0 &&
        !step2.batchId &&
        task.runType !== 'full_check',
    },
  ];
}
