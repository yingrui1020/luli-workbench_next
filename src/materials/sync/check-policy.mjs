import { AppError } from '../../shared/storage-utils.mjs';

const defaults = {
  document: { depth: 'standard', timeoutSec: 30 },
  chat: { segmentDays: 7 },
  meeting: { verifyRoster: true },
  manual: { mode: 'local_only' },
};
const integer = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;
const validators = {
  document: {
    depth: value => ['standard', 'deep'].includes(value),
    timeoutSec: value => integer(value, 10, 120),
  },
  chat: { segmentDays: value => integer(value, 1, 30) },
  meeting: { verifyRoster: value => typeof value === 'boolean' },
  manual: { mode: value => value === 'local_only' },
};
const object = value => value && typeof value === 'object' && !Array.isArray(value);

export function defaultCheckStrategy() {
  return structuredClone(defaults);
}

export function patchCheckStrategy(existing, patch) {
  if (!object(patch)) throw new AppError('核对策略格式无效');
  const next = structuredClone(existing);
  for (const [kind, fields] of Object.entries(patch)) {
    if (!Object.hasOwn(validators, kind) || !object(fields))
      throw new AppError('核对策略包含未知来源类型');
    for (const [field, value] of Object.entries(fields)) {
      if (!Object.hasOwn(validators[kind], field) || !validators[kind][field](value))
        throw new AppError(
          '核对策略无效，请使用标准或深度核对、10–120 秒或 1–30 天，人工材料固定仅本地核验'
        );
      next[kind][field] = value;
    }
  }
  return next;
}

export function fullCheckNote({ document, chat, meeting }, autoRepair) {
  const depth = document.depth === 'deep' ? '版本、修改时间、评论与图片附件清单' : '版本与修改时间';
  return (
    [
      `文档核对${depth}及本地可读性（单篇限时 ${document.timeoutSec} 秒）`,
      `群聊每 ${chat.segmentDays} 天核对消息和附件`,
      '会议按来源策略核对产物' + (meeting.verifyRoster ? '及策略内参会名单' : '（跳过参会名单）'),
      '人工材料仅核验本地原件和附件',
      autoRepair ? '查完自动补齐在线漏存（含仅手动来源）' : '查完登记待补项',
    ].join('。') + '。'
  );
}
