import { AppError } from '../../shared/storage-utils.mjs';
import { defaultCheckStrategy, patchCheckStrategy } from './check-policy.mjs';

export const timezone = 'Asia/Shanghai';
const onlineKinds = ['document', 'chat', 'meeting'];
const everyDay = [0, 1, 2, 3, 4, 5, 6];
const defaults = {
  enabled: true,
  days: [1, 2, 3, 4, 5],
  time: '08:00',
  timezone,
  catchUpMissedDay: true,
};
export const defaultOntologyFollowUp = Object.freeze({
  enabled: true,
  ontologyId: null,
  concurrencyMode: 'auto',
  deferPendingGaps: true,
  updateOverview: false,
  guardOversized: false,
  maxAutoBlocks: 800,
  maxAutoImages: 30,
});
const timePattern = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const fields = new Set(['inherit', ...Object.keys(defaults)]);
const clock = new Intl.DateTimeFormat('en-GB', {
  timeZone: timezone,
  weekday: 'short',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

export function defaultSyncSettings() {
  return syncSettingsView({ version: 1 });
}

export function patchOntologyFollowUp(existing, patch) {
  if (
    !patch ||
    typeof patch !== 'object' ||
    Array.isArray(patch) ||
    Object.keys(patch).some(key => !Object.hasOwn(defaultOntologyFollowUp, key)) ||
    ['enabled', 'deferPendingGaps', 'updateOverview', 'guardOversized'].some(
      key => Object.hasOwn(patch, key) && typeof patch[key] !== 'boolean'
    ) ||
    (Object.hasOwn(patch, 'ontologyId') &&
      patch.ontologyId !== null &&
      typeof patch.ontologyId !== 'string') ||
    (Object.hasOwn(patch, 'concurrencyMode') &&
      !['auto', 'single'].includes(patch.concurrencyMode)) ||
    (Object.hasOwn(patch, 'maxAutoBlocks') &&
      (!Number.isInteger(patch.maxAutoBlocks) ||
        patch.maxAutoBlocks < 100 ||
        patch.maxAutoBlocks > 20000)) ||
    (Object.hasOwn(patch, 'maxAutoImages') &&
      (!Number.isInteger(patch.maxAutoImages) ||
        patch.maxAutoImages < 5 ||
        patch.maxAutoImages > 500))
  )
    throw new AppError('本体整理设置无效');
  return { ...existing, ...patch };
}

export function syncSettingsView({
  version,
  schedule,
  checkStrategy,
  ontologyFollowUp,
  ...legacy
}) {
  const plans = schedule || {
    global: structuredClone(defaults),
    types: Object.fromEntries(onlineKinds.map(kind => [kind, { inherit: true }])),
    configuredTypes: [],
    ...legacy,
  };
  return {
    version,
    ...plans,
    schedule: plans,
    checkStrategy: checkStrategy || defaultCheckStrategy(),
    ontologyFollowUp: { ...defaultOntologyFollowUp, ...ontologyFollowUp },
  };
}

export function normalizePlan(plan, { global = false } = {}) {
  if (
    !plan ||
    typeof plan !== 'object' ||
    Array.isArray(plan) ||
    Object.keys(plan).some(key => !fields.has(key)) ||
    (global && Object.hasOwn(plan, 'inherit')) ||
    ['inherit', 'enabled', 'catchUpMissedDay'].some(
      key => key in plan && typeof plan[key] !== 'boolean'
    ) ||
    ('timezone' in plan && plan.timezone !== timezone) ||
    ('time' in plan && (typeof plan.time !== 'string' || !timePattern.test(plan.time))) ||
    ('days' in plan &&
      (!Array.isArray(plan.days) ||
        plan.days.some(day => !everyDay.includes(day)) ||
        new Set(plan.days).size !== plan.days.length))
  )
    throw new AppError('自动更新计划无效，请使用北京时间和有效的星期及时刻');

  if (plan.inherit === true) {
    if (Object.keys(plan).length !== 1) throw new AppError('继承计划不能同时设置覆写值');
    return { inherit: true };
  }
  if (plan.enabled === true && plan.days?.length === 0)
    throw new AppError('开启自动更新时至少选择一天');
  const { inherit, timezone: ignored, ...values } = plan;
  if (values.days) values.days = [...values.days].sort((a, b) => a - b);
  if (values.enabled === false || values.days?.length === 0) {
    values.enabled = false;
    values.days = [];
  } else if (values.days?.length && values.enabled === undefined) values.enabled = true;
  return global ? values : { inherit: false, ...values };
}

export function applyPlan(parent, override) {
  if (!override || override.inherit === true) return parent;
  const { inherit, ...plan } = override;
  const effective = { ...parent, ...plan };
  if (!effective.enabled) effective.days = [];
  else if (!effective.days.length) effective.days = [...defaults.days];
  return effective;
}

export function patchSyncSettings(
  existing,
  { global, types, schedule, checkStrategy, ontologyFollowUp }
) {
  if (schedule !== undefined) {
    if (
      !schedule ||
      typeof schedule !== 'object' ||
      Array.isArray(schedule) ||
      Object.keys(schedule).some(key => !['global', 'types'].includes(key)) ||
      global !== undefined ||
      types !== undefined
    )
      throw new AppError('请在同一个位置提供自动更新计划');
    ({ global, types } = schedule);
  }
  if ([global, types, checkStrategy, ontologyFollowUp].every(value => value === undefined))
    throw new AppError('请提供要修改的自动更新计划、全量核对策略或本体整理设置');
  if (
    types !== undefined &&
    (!types ||
      typeof types !== 'object' ||
      Array.isArray(types) ||
      Object.keys(types).some(kind => !onlineKinds.includes(kind)))
  )
    throw new AppError('只支持设置文档、群聊和会议的类型计划');
  const nextGlobal =
    global === undefined
      ? existing.global
      : applyPlan(existing.global, normalizePlan(global, { global: true }));
  return {
    version: existing.version + 1,
    global: nextGlobal,
    types: {
      ...existing.types,
      ...Object.fromEntries(
        Object.entries(types || {}).map(([kind, plan]) => [kind, normalizePlan(plan)])
      ),
    },
    configuredTypes: [
      ...new Set([...(existing.configuredTypes || []), ...Object.keys(types || {})]),
    ],
    checkStrategy:
      checkStrategy === undefined
        ? existing.checkStrategy
        : patchCheckStrategy(existing.checkStrategy, checkStrategy),
    ontologyFollowUp:
      ontologyFollowUp === undefined
        ? existing.ontologyFollowUp
        : patchOntologyFollowUp(existing.ontologyFollowUp, ontologyFollowUp),
  };
}

export function effectiveUpdatePlan(kind, settings, override, legacy) {
  const type = settings.types[kind];
  const parent = applyPlan(settings.global, type);
  if (kind === 'manual') return { ...parent, enabled: false, days: [], level: 'manual' };
  const legacyPlan = mode =>
    mode === 'manual'
      ? { ...parent, enabled: false, days: [] }
      : { ...parent, enabled: true, days: everyDay, legacyIntervalMinutes: legacy.intervalMinutes };
  const legacyType = !(settings.configuredTypes || []).includes(kind) && legacy?.typeMode;
  const typePlan = legacyType
    ? { ...legacyPlan(legacyType), level: 'legacy_type' }
    : { ...parent, level: type?.inherit === false ? 'type' : 'global' };
  if (override?.inherit === false) {
    const { legacyIntervalMinutes, ...calendar } = typePlan;
    return { ...applyPlan(calendar, override), level: 'source' };
  }
  if (!override && legacy?.sourceMode)
    return { ...legacyPlan(legacy.sourceMode), level: 'legacy_source' };
  return typePlan;
}

export function beijingClock(asOf) {
  const parts = Object.fromEntries(clock.formatToParts(asOf).map(part => [part.type, part.value]));
  return {
    date: parts.year + '-' + parts.month + '-' + parts.day,
    weekday: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(parts.weekday),
    time: parts.hour + ':' + parts.minute,
  };
}

export function dueSlot(plan, asOf, local = beijingClock(asOf)) {
  if (!plan.enabled || !plan.days.includes(local.weekday)) return null;
  if (plan.legacyIntervalMinutes) {
    return {
      key: 'interval:' + plan.legacyIntervalMinutes,
      slot: Math.floor(asOf / (plan.legacyIntervalMinutes * 60_000)),
      date: local.date,
      time: local.time,
      catchUp: false,
      intervalMinutes: plan.legacyIntervalMinutes,
    };
  }
  if (local.time < plan.time || (local.time > plan.time && !plan.catchUpMissedDay)) return null;
  return {
    key: 'calendar:' + plan.time,
    slot: Number(local.date.replaceAll('-', '')),
    date: local.date,
    time: plan.time,
    catchUp: local.time > plan.time,
  };
}

export function dailyStrategyNote(slot) {
  if (slot.intervalMinutes) return `日常更新 · 原有每 ${slot.intervalMinutes} 分钟计划`;
  return `日常更新 · 北京时间 ${slot.date} ${slot.time}${slot.catchUp ? '（当天补跑）' : ''}`;
}
