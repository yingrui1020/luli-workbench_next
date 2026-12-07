export const uid = prefix => prefix + '-' + crypto.randomUUID();
export const localDay = (date = new Date()) =>
  new Intl.DateTimeFormat('en-CA', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    timeZone: 'Asia/Shanghai',
  }).format(date);
export const displayDay = iso =>
  iso ? Number(iso.slice(5, 7)) + ' 月 ' + Number(iso.slice(8, 10)) + ' 日' : '日期未记录';
const minuteFormat = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: 'long',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
  timeZone: 'Asia/Shanghai',
});
export function recordTime(iso) {
  const date = new Date(iso);
  return Number.isFinite(date.getTime()) ? minuteFormat.format(date) : '时间未记录';
}
export function runTime(run) {
  const stamp = run.startedAt;
  if (
    typeof stamp === 'string' &&
    /T\d{2}:\d{2}.*(?:Z|[+-]\d{2}:\d{2})$/i.test(stamp) &&
    Number.isFinite(Date.parse(stamp))
  ) {
    const date = new Date(stamp);
    return {
      value: stamp,
      label: recordTime(stamp),
      precision: 'minute',
      sort: localDay(date) + '/' + date.toISOString(),
    };
  }
  const day = run.recordedOn;
  if (typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day)) {
    const date = new Date(day + 'T00:00:00+08:00');
    if (Number.isFinite(date.getTime()) && localDay(date) === day) {
      return {
        value: day,
        label:
          day.slice(0, 4) + '年' + Number(day.slice(5, 7)) + '月' + Number(day.slice(8, 10)) + '日',
        precision: 'day',
        sort: day,
      };
    }
  }
  if (run.date && run.date !== '日期未记录')
    return { value: '', label: run.date, precision: 'day', sort: '' };
  return { value: '', label: '执行时间未记录', precision: 'unknown', sort: '' };
}

export const lifecycleStates = ['待启动', '进行中', '已结束'];
export const isActive = p => p.status === '进行中';
export const lifecycleAction = p =>
  ({
    待启动: { target: '进行中', label: '启动项目' },
    进行中: { target: '已结束', label: '结束项目' },
    已结束: { target: '进行中', label: '重新启动' },
  })[p.status];

export const eventRefs = event => event.refs || (event.ref ? [event.ref] : []);
export const manualKind = '人工记录';
export const isManualProgress = event => event?.kind === manualKind;
export const progressHeadline = event => event?.progressTitle || event?.title || '';
export const progressText = event =>
  isManualProgress(event) ? event.title : event?.outcome || event?.text || '';
export const progressEvents = p =>
  p.history.filter(event => event.kind).sort((a, b) => (b.on || '').localeCompare(a.on || ''));
const keyKinds = new Set(['方向确定', '范围决定', '口径分歧', '项目决定', '验收结论', '结项决定']);
export function isKeyProgress(event) {
  if (!event?.kind) return false;
  return (
    event.keyOverride ??
    event.suggestedKey ??
    (Boolean(event.derivedFrom?.length) || keyKinds.has(event.kind))
  );
}
export function setProgressKey(event, key) {
  if (!event?.kind || typeof key !== 'boolean') return;
  event.keyOverride = key;
}
export function supportingProgress(p, event) {
  return (event.derivedFrom || [])
    .map(id => p.history.find(item => item.id === id && item.kind))
    .filter(Boolean);
}
export function referencingProgress(p, event) {
  return progressEvents(p).filter(
    record => record.id !== event.id && record.derivedFrom?.includes(event.id)
  );
}
// Read optional facts from the specific archived passages used for this decision or submission.

export function progressInputs(p, entryId) {
  const progress = progressEvents(p);
  if (!entryId) return progress;
  // An edit may cite other records, except itself and records already based on it.
  const excluded = new Set([entryId]),
    pending = [entryId];
  while (pending.length) {
    const id = pending.pop();
    for (const event of progress) {
      if (excluded.has(event.id) || !event.derivedFrom?.includes(id)) continue;
      excluded.add(event.id);
      pending.push(event.id);
    }
  }
  return progress.filter(event => !excluded.has(event.id));
}
export const recordBatchSize = 5;
export const recordDay = event => (event.kind ? event.on : event.recordedOn) || event.on || '';
// A reader comparing records keeps the initially open latest entry as part of that choice.
export function setRecordExpanded(prefs, projectId, latestId, recordId, open) {
  const choices = (prefs.expanded[projectId] ??= {});
  if (latestId) choices[latestId] ??= true;
  choices[recordId] = open;
}
export function restoreTimelineView(prefs, projectId) {
  delete prefs.expanded[projectId];
  delete prefs.openEvidence[projectId];
  delete prefs.extraRecords[projectId];
  delete prefs.extraKeyRecords[projectId];
}
export function timelineWindow(p, extraCount = 0, revealId, keyOnly = false) {
  const progress = progressEvents(p);
  const findings = keyOnly ? progress.filter(isKeyProgress) : progress;
  const shown = new Set(findings.slice(0, recordBatchSize).map(event => event.id));
  const records = keyOnly
    ? findings
    : [...p.history].sort((a, b) => recordDay(b).localeCompare(recordDay(a)));
  const rest = records.filter(event => !shown.has(event.id));
  const position = revealId ? rest.findIndex(event => event.id === revealId) : -1;
  const extra = rest.slice(
    0,
    Math.max(extraCount, Math.ceil((position + 1) / recordBatchSize) * recordBatchSize)
  );
  for (const event of extra) shown.add(event.id);
  return {
    events: records.filter(event => shown.has(event.id)),
    latest: findings[0],
    added: extra.length,
    remaining: rest.length - extra.length,
  };
}
export const timelineLimits = (p, prefs) =>
  prefs.keyOnly[p.id] ? prefs.extraKeyRecords : prefs.extraRecords;
export const currentTimeline = (p, prefs, revealId) =>
  timelineWindow(p, timelineLimits(p, prefs)[p.id], revealId, prefs.keyOnly[p.id]);
export function restartNote(p, event) {
  return event?.after === '已结束' && isActive(p) && p.reopenedOn >= event.on
    ? '项目已于' + displayDay(p.reopenedOn) + '重新启动，等待新的业务进展。'
    : '';
}

export function recordEvent(
  p,
  title,
  text,
  ref,
  actor = '你',
  runId = null,
  kind = null,
  on = localDay(),
  recordedOn = on
) {
  const event = {
    id: uid('event'),
    title,
    text,
    actor,
    on,
    recordedOn,
    date: displayDay(on),
    kind,
    refs: ref ? [ref] : [],
    runId,
  };
  if (actor === '你') event.recordedAt = new Date().toISOString();
  p.history.unshift(event);
  return event;
}
export function saveManualProgress(p, { id, title, on, details = '', key, basisIds }) {
  const summary = title.trim(),
    date = new Date(on + 'T00:00:00Z');
  if (!summary) throw new Error('请写一句进展。');
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(on) ||
    !Number.isFinite(date.getTime()) ||
    date.toISOString().slice(0, 10) !== on
  )
    throw new Error('请选择有效的发生日期。');
  let inputs;
  if (basisIds !== undefined) {
    const allowed = new Set(progressInputs(p, id).map(event => event.id));
    if (!Array.isArray(basisIds) || basisIds.some(source => !allowed.has(source)))
      throw new Error('请选择本项目的进展作为依据。记录之间不能互相引用。');
    inputs = [...new Set(basisIds)];
  }
  let entry;
  if (id) {
    entry = p.history.find(event => event.id === id);
    if (!isManualProgress(entry) || entry.actor !== '你')
      throw new Error('只能编辑自己录入的进展。');
    const previous = entry.derivedFrom || [];
    const changedInputs =
      inputs &&
      (previous.length !== inputs.length || previous.some(source => !inputs.includes(source)));
    if (entry.title !== summary || entry.on !== on || entry.details !== details || changedInputs)
      entry.editedAt = new Date().toISOString();
  } else {
    entry = recordEvent(p, summary, '', null, '你', null, manualKind, on);
    entry.recordedOn = localDay(new Date(entry.recordedAt));
  }
  Object.assign(entry, { title: summary, on, date: displayDay(on), details });
  if (inputs?.length) entry.derivedFrom = inputs;
  else if (inputs) delete entry.derivedFrom;
  if (typeof key === 'boolean' && (key !== isKeyProgress(entry) || (!id && key)))
    setProgressKey(entry, key);
  return entry;
}
export function transitionProject(p, target, { actor = '你', on = localDay(), event } = {}) {
  if (lifecycleAction(p)?.target !== target) return false;
  const before = p.status;
  p.status = target;
  if (before === '已结束') p.reopenedOn = on;
  const entry =
    event ||
    recordEvent(
      p,
      { 待启动: '启动项目', 进行中: '结束项目', 已结束: '重新启动项目' }[before],
      '',
      null,
      actor,
      null,
      null,
      on
    );
  Object.assign(entry, { before, after: target });
  return true;
}
