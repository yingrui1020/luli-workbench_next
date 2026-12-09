import { AppError } from '../../shared/storage-utils.mjs';
import { defaultOntologyFollowUp, patchOntologyFollowUp } from './schedule-policy.mjs';

export { safeTaskText } from '../../shared/storage-utils.mjs';

const now = () => new Date().toISOString();
const manualFollowUp = { ...defaultOntologyFollowUp, enabled: false };
const batchStates = new Set(['running', 'completed', 'stopped', 'cancelled']);
const step1Active = new Set(['queued', 'running', 'waiting']);

export function collectionFollowUp(ontologyFollowUp, step2) {
  if (ontologyFollowUp !== undefined && step2 !== undefined)
    throw new AppError('请在同一个位置提供本体整理设置');
  const input = ontologyFollowUp === undefined ? step2 : ontologyFollowUp;
  return input === undefined ? undefined : patchOntologyFollowUp(manualFollowUp, input);
}

export function newCollectionStep2(config, updatedAt = now()) {
  const {
    enabled,
    ontologyId,
    concurrencyMode,
    deferPendingGaps,
    updateOverview,
    guardOversized,
    maxAutoBlocks,
    maxAutoImages,
    status,
  } = {
    ...manualFollowUp,
    ...config,
  };
  const cancelled = status === 'cancelled';
  return {
    enabled: cancelled ? false : Boolean(enabled),
    ontologyId,
    concurrencyMode,
    deferPendingGaps: Boolean(deferPendingGaps),
    updateOverview: Boolean(updateOverview),
    guardOversized: Boolean(guardOversized),
    maxAutoBlocks,
    maxAutoImages,
    status: cancelled ? 'cancelled' : enabled ? 'pending' : 'none',
    batchId: null,
    updatedAt,
  };
}

export function transitionCollectionStep2(task, input) {
  const { action, batchId, status, ontologyId, concurrencyMode } = input;
  const step2 = task.step2;
  const update = patch => ({ ...step2, ...patch, updatedAt: now() });
  if (action === 'cancel') {
    if (step2.status !== 'pending') throw new AppError('仅可取消待触发的本体整理', 409);
    return update({ enabled: false, status: 'cancelled' });
  }
  if (action === 'restore') {
    if (step2.status !== 'cancelled' || !step1Active.has(task.phase))
      throw new AppError('仅可在资料更新进行中恢复已取消的本体整理', 409);
    return update({ enabled: true, status: 'pending', batchId: null });
  }
  if (!['mark_triggered', 'sync_state'].includes(action)) throw new AppError('本体整理操作不存在');
  if (typeof batchId !== 'string' || !batchId.trim()) throw new AppError('请提供本体整理批次编号');
  const sameBatch = step2.batchId === batchId;
  const canStart =
    task.step1Items?.length && !step1Active.has(task.phase) && task.phase !== 'interrupted';

  if (action === 'mark_triggered') {
    const settings = patchOntologyFollowUp(step2, {
      ...(ontologyId !== undefined && { ontologyId }),
      ...(concurrencyMode !== undefined && { concurrencyMode }),
    });
    if (sameBatch) {
      if (
        step2.status !== 'running' ||
        (step2.ontologyId === settings.ontologyId &&
          step2.concurrencyMode === settings.concurrencyMode)
      )
        return step2;
      return update(settings);
    }
    if (!canStart) throw new AppError('资料更新结束并有已验收资料后才能发起本体整理', 409);
    if (step2.batchId && ['triggered', 'running'].includes(step2.status))
      throw new AppError('已有本体整理批次正在运行', 409);
    return update({ ...settings, enabled: true, status: 'running', batchId });
  }

  if (!batchStates.has(status)) throw new AppError('本体整理状态无效');
  if (!sameBatch) {
    if (canStart && !step2.batchId && ['pending', 'triggered'].includes(step2.status))
      return update({ enabled: true, status, batchId });
    throw new AppError('本体整理批次与当前记录不匹配', 409);
  }
  if (step2.status === status) return step2;
  if (!['triggered', 'running'].includes(step2.status))
    throw new AppError('本体整理批次已结束', 409);
  return update({ status });
}
