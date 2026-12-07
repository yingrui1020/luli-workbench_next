import { AppError } from '../../shared/storage-utils.mjs';
import { DEFAULT_MODEL, DEFAULT_EFFORT } from './agent-contracts.mjs';

export const MODEL_ROLES = ['execute', 'review'];
export const MODEL_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
export const AGENT_MODEL_MODES = ['default_execute', 'default_review', 'override'];

export function resolveDirectoryModel(agent, defaults) {
  if (!AGENT_MODEL_MODES.includes(agent.modelMode)) throw new AppError('Agent 模型继承方式无效');
  const override = agent.modelMode === 'override';
  const role = agent.modelMode === 'default_review' ? 'review' : 'execute';
  return {
    ...modelPair(override ? agent : defaults[role]),
    source: override ? 'override' : 'default',
  };
}
export function modelPair(value) {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    typeof value.model !== 'string' ||
    !/^[\w][\w./:-]{0,99}$/.test(value.model) ||
    !MODEL_EFFORTS.includes(value.effort)
  )
    throw new AppError('请选择有效的模型和推理强度');
  return { model: value.model, effort: value.effort };
}
export function modelOverrides(value) {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    MODEL_ROLES.some(role => !Object.hasOwn(value, role)) ||
    Object.keys(value).some(role => !MODEL_ROLES.includes(role))
  )
    throw new AppError('请分别指定执行和审查的继承方式');
  return Object.fromEntries(
    MODEL_ROLES.map(role => [role, value[role] === null ? null : modelPair(value[role])])
  );
}
export function initialModelDefaults(definition) {
  const pair = modelPair({
    model: definition.model || DEFAULT_MODEL,
    effort: definition.effort || DEFAULT_EFFORT,
  });
  return { execute: pair, review: { ...pair } };
}
export function effectiveModelDefinition(definition, defaults, executeDefaultRole = 'execute') {
  const overrides = modelOverrides(definition.modelOverrides || { execute: null, review: null });
  const selection = {
    defaultsVersion: defaults.version,
    ...Object.fromEntries(
      MODEL_ROLES.map(role => [
        role,
        {
          ...(overrides[role] || defaults[role === 'execute' ? executeDefaultRole : role]),
          source: overrides[role] ? 'override' : 'default',
        },
      ])
    ),
  };
  return {
    ...definition,
    modelOverrides: overrides,
    modelConfiguration: selection,
    model: selection.execute.model,
    effort: selection.execute.effort,
    reviewModel: selection.review.model,
    reviewEffort: selection.review.effort,
  };
}
// Legacy runs must keep their original settings, including an unspecified value.
// Never resolve a historical or resumed run against today's defaults.
export function frozenModelConfiguration(definition) {
  return (
    definition.modelConfiguration || {
      defaultsVersion: null,
      execute: {
        model: definition.model ?? null,
        effort: definition.effort ?? null,
        source: 'legacy',
      },
      review: {
        model: definition.reviewModel ?? definition.model ?? null,
        effort: definition.reviewEffort ?? definition.effort ?? null,
        source: 'legacy',
      },
    }
  );
}
export function modelForRun(run, role = 'execute') {
  if (!MODEL_ROLES.includes(role)) throw new AppError('模型职责无效');
  const { model, effort } = frozenModelConfiguration(run.definition)[role];
  return { model, effort };
}
