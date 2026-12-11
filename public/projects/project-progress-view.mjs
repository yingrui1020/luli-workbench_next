import { escape as e, icon } from '../core/ui.mjs';
import {
  currentTimeline,
  displayDay,
  eventRefs,
  isKeyProgress,
  isManualProgress,
  progressHeadline,
  progressText,
  recordDay,
  recordTime,
  restartNote,
  setProgressKey,
  setRecordExpanded,
} from './project-progress.mjs';

const disclosureLabel = open => (open ? '收起' : '展开');
const keyActionLabel = event => (isKeyProgress(event) ? '取消关键标记' : '标为关键');

function manualByline(event) {
  const entered = event.recordedAt
    ? recordTime(event.recordedAt) + (event.on < event.recordedOn ? ' 补录' : ' 录入')
    : '人工录入';
  return [event.actor, entered, event.editedAt && recordTime(event.editedAt) + ' 编辑']
    .filter(Boolean)
    .join(' · ');
}
function supplement(event, links, prefix, context) {
  if (isManualProgress(event))
    return event.details
      ? '<div class="reading-document pp-progress-note">' +
          links.markdown(event.details, prefix) +
          '</div>'
      : '';
  const original = progressText(event);
  const text =
    context?.scopeNote && original.startsWith(context.scopeNote)
      ? original.slice(context.scopeNote.length).trim()
      : original;
  return text && text !== progressHeadline(event) ? '<p>' + e(text) + '</p>' : '';
}
function detailFields(event, links, context) {
  const field = (label, content) => '<dt>' + label + '</dt><dd>' + content + '</dd>';
  const person = context.confirmedBy && links.person(context.confirmedBy);
  const scope = context.scopeNote ? field('本轮暂缓', e(context.scopeNote)) : '';
  const who =
    person && !progressHeadline(event).startsWith(person.name + ' ')
      ? field('确认人', person.link)
      : '';
  const files = (context.outputs || []).map(links.output).filter(Boolean);
  const outputs = files.length ? field('本次交付', files.join('、')) : '';
  const hint = context.followUp ? field('当时约定', links.followUp(context.followUp)) : '';
  const rows = scope + who + outputs + hint;
  return rows ? '<dl class="pp-detail-facts">' + rows + '</dl>' : '';
}
function sourceRow(ref, links, withExcerpt = true) {
  const source = links.source(ref);
  if (ref.removedBy || ref.unavailable)
    return (
      '<li><span>' +
      e(source.name) +
      '</span> · ' +
      (ref.removedBy ? '依据已移除' : '依据当前不可读') +
      '</li>'
    );
  const meta = [source.versionLabel || 'v' + source.version, source.position]
    .filter(Boolean)
    .join(' · ');
  const title =
    '<div class="pp-origin-head">' +
    (source.href
      ? '<a data-route href="' +
        e(source.href) +
        '" class="pp-origin-link">' +
        e(source.name) +
        '</a>'
      : '<span class="pp-origin-name">' + e(source.name) + '</span>') +
    (meta ? '<small class="pp-origin-meta">' + e(meta) + '</small>' : '') +
    '</div>';
  const excerpt =
    withExcerpt || !source.href
      ? '<p>' + e(source.excerpt || '这个位置暂时没有可读摘录。') + '</p>'
      : '';
  return '<li>' + title + excerpt + '</li>';
}
function citedRecord(event, related, links) {
  const title = progressHeadline(related),
    id = e(event.id) + '-' + e(related.id);
  const byline = isManualProgress(related) ? '<small>' + e(manualByline(related)) + '</small>' : '';
  const refs = eventRefs(related);
  const origins = refs.length
    ? '<ul class="pp-cited-sources">' +
      refs.map(ref => sourceRow(ref, links, false)).join('') +
      '</ul>'
    : '';
  return (
    '<li><details id="input-' +
    id +
    '" class="pp-cited-record"><summary><time datetime="' +
    e(related.on) +
    '">' +
    e(displayDay(related.on)) +
    '</time> ' +
    e(title) +
    '</summary>' +
    '<div class="pp-cited-body">' +
    supplement(related, links, 'input-' + id) +
    byline +
    origins +
    links.locate(related) +
    '</div></details></li>'
  );
}
function recordRelations(event, links) {
  const refs = eventRefs(event),
    inputs = links.supporting(event),
    citing = links.referencing(event);
  const hasBasis = refs.length > 0 || inputs.length > 0;
  const label = citing.length ? (hasBasis ? '依据与引用' : '引用记录') : hasBasis ? '依据' : '';
  return { refs, inputs, citing, label };
}
function evidencePanel(event, links, { refs, inputs, citing, label }) {
  const identity = ref => JSON.stringify([ref.source, ref.version || 1, ref.block || '']);
  const citedRefs = new Set(inputs.flatMap(eventRefs).map(identity));
  // The first source establishes this record. Other shared passages remain with the records that cite them.
  const direct = refs.filter((ref, index) => index === 0 || !citedRefs.has(identity(ref)));
  const sources = direct.length
    ? '<section aria-label="来源原文"><ul class="pp-source-list">' +
      direct.map(ref => sourceRow(ref, links)).join('') +
      '</ul></section>'
    : '';
  const group = (title, records) =>
    records.length
      ? '<section><h5>' +
        title +
        ' <small>' +
        records.length +
        ' 条</small></h5><ul>' +
        records.map(record => citedRecord(event, record, links)).join('') +
        '</ul></section>'
      : '';
  const receipt =
    event.kind && !isManualProgress(event) && event.recordedOn && event.on !== event.recordedOn
      ? '<small class="pp-receipt">' + e(displayDay(event.recordedOn)) + ' 补入时间轴</small>'
      : '';
  return (
    '<header><h4 tabindex="-1">' +
    (label === '依据' ? '进展依据' : label) +
    '</h4><button type="button" class="icon-only pp-close-basis" data-act="toggle-evidence" aria-label="关闭本条' +
    label +
    '">' +
    icon('close') +
    '</button></header>' +
    sources +
    group('本条参考了', inputs) +
    group('引用这条的进展', citing) +
    receipt
  );
}
function recordTools(event, links, basisToggle) {
  const action = (name, label) =>
    '<button type="button" class="inline-action" data-act="' +
    name +
    '" data-id="' +
    e(event.id) +
    '">' +
    label +
    '</button>';
  const read =
    basisToggle + (event.runId ? links.run(event.runId) : '') + links.returnToReference(event);
  const edit =
    (event.kind ? action('toggle-key', keyActionLabel(event)) : '') +
    (isManualProgress(event) && event.actor === '你' ? action('edit-progress', '编辑记录') : '');
  if (!read && !edit) return '';
  return (
    '<div class="pp-record-tools" role="group" aria-label="本条进展的操作">' +
    (read ? '<span class="pp-read-actions">' + read + '</span>' : '') +
    (edit ? '<span class="pp-edit-actions">' + edit + '</span>' : '') +
    '</div>'
  );
}
function eventDetail(event, links, note, showEvidence, context = links.context(event)) {
  const id = e(event.id),
    relations = recordRelations(event, links),
    label = relations.label;
  const status =
    event.before && event.after
      ? '<small class="pp-record-state">' + e(event.before) + ' → ' + e(event.after) + '</small>'
      : '';
  const byline = isManualProgress(event)
    ? manualByline(event)
    : !event.kind && event.actor && event.actor !== '项目 Agent'
      ? [event.actor, event.recordedAt && recordTime(event.recordedAt)].filter(Boolean).join(' · ')
      : '';
  const toggle = label
    ? '<button type="button" class="inline-action pp-basis-toggle" data-act="toggle-evidence" aria-expanded="' +
      showEvidence +
      '" aria-controls="basis-' +
      id +
      '">' +
      (showEvidence ? '收起' : '查看') +
      label +
      '</button>'
    : '';
  const panel = label
    ? '<aside class="pp-row-evidence" id="basis-' +
      id +
      '" aria-label="' +
      e(progressHeadline(event) + '的' + label) +
      '"' +
      (showEvidence ? '' : ' hidden') +
      '>' +
      (showEvidence ? evidencePanel(event, links, relations) : '') +
      '</aside>'
    : '';
  return (
    '<div class="pp-event-detail">' +
    supplement(event, links, 'note-' + event.id, context) +
    detailFields(event, links, context) +
    status +
    (note ? '<small class="pp-restart-note">' + e(note) + '</small>' : '') +
    (byline ? '<small class="pp-record-byline">' + e(byline) + '</small>' : '') +
    recordTools(event, links, toggle) +
    '</div>' +
    panel
  );
}
function eventRow(event, latest, prefs, projectId, links, note, previousDay) {
  const day = recordDay(event),
    id = e(event.id),
    current = event === latest;
  const open = prefs.expanded[projectId]?.[event.id] ?? current,
    showEvidence = Boolean(prefs.openEvidence[projectId]?.[event.id]);
  const year = day.slice(0, 4),
    sameDay = day && day === previousDay;
  const classes = [
    open ? 'chosen' : '',
    current ? 'latest' : '',
    isKeyProgress(event) ? 'pp-key' : '',
    event.kind ? '' : 'pp-operation',
    sameDay ? 'pp-same-day' : '',
    year && year !== previousDay?.slice(0, 4) ? 'pp-year-start' : '',
  ]
    .filter(Boolean)
    .join(' ');
  const date = day
    ? '<time datetime="' +
      e(day) +
      '" aria-label="' +
      e(year + ' 年 ' + displayDay(day)) +
      '">' +
      e(displayDay(day)) +
      '</time>'
    : e(event.date || '日期未记录');
  const keyTag =
    '<span class="pp-key-label"' + (isKeyProgress(event) ? '' : ' hidden') + '>关键</span>';
  const context = links.context(event),
    headline = progressHeadline(event);
  const person = context.confirmedBy && links.person(context.confirmedBy);
  const named = person && headline.startsWith(person.name + ' ');
  const heading = named
    ? '<span class="sr-only">' +
      e(person.name) +
      ' </span>' +
      e(headline.slice(person.name.length + 1))
    : e(headline);
  return (
    '<li data-record="' +
    id +
    '" data-day="' +
    e(day) +
    '" class="' +
    classes +
    '">' +
    '<div class="pp-event-date">' +
    date +
    (year ? '<small aria-hidden="true">' + e(year) + ' 年</small>' : '') +
    '</div><span class="pp-spine" aria-hidden="true"><i></i></span>' +
    '<div class="pp-event-copy"><h3>' +
    (named ? person.link : '') +
    '<button type="button" class="pp-event-title" data-act="point" data-id="' +
    id +
    '" aria-expanded="' +
    open +
    '" aria-controls="detail-' +
    id +
    '">' +
    '<span class="pp-event-heading">' +
    heading +
    '</span>' +
    keyTag +
    '<span class="pp-disclosure"><span data-disclosure-label>' +
    disclosureLabel(open) +
    '</span>' +
    icon('down') +
    '</span></button></h3>' +
    '<div class="pp-detail-wrap" id="detail-' +
    id +
    '"' +
    (open ? '' : ' hidden') +
    '>' +
    (open ? eventDetail(event, links, current ? note : '', showEvidence, context) : '') +
    '</div></div></li>'
  );
}

function footer({ events, added, remaining }) {
  if (!added && !remaining) return '';
  const action = (name, label) =>
    '<button type="button" class="inline-action" data-act="' +
    name +
    '" aria-controls="project-records">' +
    label +
    '</button>';
  return (
    (remaining ? action('more-records', '加载更多记录') : '') +
    (added ? action('less-records', '收起补充记录') : '') +
    '<small>已显示 ' +
    events.length +
    ' / ' +
    (events.length + remaining) +
    ' 条</small>'
  );
}

function emptyProgress(p, links, keyOnly) {
  if (keyOnly)
    return '<div class="pp-empty"><p>暂无关键进展</p><small>关闭筛选后，展开一条记录即可标为关键。</small></div>';
  const hint = {
    待启动: '可以先记下筹备进展。启动项目后，Agent 会跟进所选资料。',
    已结束: '可以补记项目期间的沟通结论。',
    进行中: p.sources.length
      ? '线下沟通的结论可以直接记录。所选资料有新进展时，Agent 也会写在这里。'
      : '可以直接记录线下进展，也可以选择资料交给 Agent 跟进。',
  }[p.status];
  return (
    '<div class="pp-empty"><p>尚无进展</p><small>' +
    e(hint) +
    '</small>' +
    (p.status === '进行中' && !p.sources.length ? links.materials : '') +
    '</div>'
  );
}

export function progressSurface(p, prefs, links) {
  const view = currentTimeline(p, prefs),
    keyOnly = prefs.keyOnly[p.id];
  const note = restartNote(p, view.latest);
  const rows = view.events
    .map((event, i) =>
      eventRow(
        event,
        view.latest,
        prefs,
        p.id,
        links,
        note,
        i ? recordDay(view.events[i - 1]) : null
      )
    )
    .join('');
  const restore =
    '<span class="list-utility"><button type="button" class="list-icon-button" data-act="restore-timeline" aria-label="恢复时间轴默认视图" aria-controls="project-records"' +
    (!view.events.length && !view.remaining ? ' disabled' : '') +
    '>' +
    icon('refresh') +
    '</button><span class="list-tooltip" role="tooltip">恢复默认视图</span></span>';
  return (
    '<section class="pd-panel pp-progress" aria-labelledby="progress-heading"><header class="pp-progress-head"><div class="pp-progress-title"><h2 id="progress-heading" tabindex="-1">进展时间轴</h2>' +
    restore +
    '</div>' +
    '<div class="pp-progress-actions"><label class="checkbox"><input type="checkbox" data-progress-filter aria-controls="project-records" ' +
    (keyOnly ? 'checked' : '') +
    '>只看关键进展</label>' +
    '<button type="button" class="secondary" data-act="record-progress" aria-haspopup="dialog">记录进展</button></div></header>' +
    (view.latest ? '' : emptyProgress(p, links, keyOnly)) +
    '<ol id="project-records" class="pp-vertical" aria-label="' +
    (keyOnly ? '关键进展' : '项目时间轴') +
    '，最新在前">' +
    rows +
    '</ol>' +
    '<footer class="pp-history-foot">' +
    footer(view) +
    '</footer><span class="sr-only" role="status" data-record-status></span></section>'
  );
}

export function toggleTimelineRecord(button, p, prefs, links) {
  const event = p.history.find(record => record.id === button.dataset.id);
  if (!event) return;
  const open = button.getAttribute('aria-expanded') === 'false';
  const latest = currentTimeline(p, prefs).latest;
  setRecordExpanded(prefs, p.id, latest?.id, event.id, open);
  const panel = document.getElementById(button.getAttribute('aria-controls'));
  if (!open && prefs.openEvidence[p.id]) delete prefs.openEvidence[p.id][event.id];
  panel.innerHTML = open
    ? eventDetail(
        event,
        links,
        event === latest ? restartNote(p, event) : '',
        Boolean(prefs.openEvidence[p.id]?.[event.id])
      )
    : '';
  panel.hidden = !open;
  button.setAttribute('aria-expanded', String(open));
  button.querySelector('[data-disclosure-label]').textContent = disclosureLabel(open);
  button.closest('[data-record]').classList.toggle('chosen', open);
  if (!open && button.getBoundingClientRect().top < 0) button.scrollIntoView({ block: 'nearest' });
}

export function toggleTimelineEvidence(button, p, prefs, links) {
  const row = button.closest('[data-record]'),
    event = p.history.find(item => item.id === row.dataset.record);
  const toggle = row.querySelector('.pp-basis-toggle');
  if (!event || !toggle) return;
  const panel = document.getElementById(toggle.getAttribute('aria-controls')),
    open = panel.hidden;
  const choices = (prefs.openEvidence[p.id] ??= {});
  if (open) choices[event.id] = true;
  else delete choices[event.id];
  const relations = recordRelations(event, links);
  panel.innerHTML = open ? evidencePanel(event, links, relations) : '';
  panel.hidden = !open;
  toggle.textContent = (open ? '收起' : '查看') + relations.label;
  toggle.setAttribute('aria-expanded', String(open));
  if (!open) toggle.focus({ preventScroll: true });
  else if (button.matches(':focus-visible')) {
    const heading = panel.querySelector('h4');
    heading.focus({ preventScroll: true });
    heading.scrollIntoView({ block: 'nearest' });
  }
}

export function toggleTimelineKey(button, p, prefs, links) {
  const event = p.history.find(record => record.id === button.dataset.id);
  if (!event?.kind) return;
  const row = button.closest('[data-record]'),
    key = !isKeyProgress(event);
  setProgressKey(event, key);
  if (prefs.keyOnly[p.id]) {
    const neighbor = (row.nextElementSibling || row.previousElementSibling)?.dataset.record;
    row.closest('.pp-progress').outerHTML = progressSurface(p, prefs, links);
    const next =
      neighbor &&
      document
        .getElementById('detail-' + neighbor)
        ?.closest('[data-record]')
        .querySelector('[data-act=point]');
    (next || document.querySelector('[data-progress-filter]')).focus();
  } else {
    row.classList.toggle('pp-key', key);
    row.querySelector('.pp-key-label').hidden = !key;
    button.textContent = keyActionLabel(event);
  }
  return key;
}

// Insert missing rows at their dates so the current item, evidence links and reading position survive a batch.
export function addTimelineRecords(surface, p, prefs, links) {
  const view = currentTimeline(p, prefs);
  const list = surface.querySelector('#project-records');
  let next = list.firstElementChild,
    firstAdded,
    count = 0;
  for (const event of view.events) {
    if (next?.dataset.record === event.id) {
      next = next.nextElementSibling;
      continue;
    }
    const html = eventRow(event, view.latest, prefs, p.id, links, '');
    if (next) next.insertAdjacentHTML('beforebegin', html);
    else list.insertAdjacentHTML('beforeend', html);
    firstAdded ??= next ? next.previousElementSibling : list.lastElementChild;
    count++;
  }
  for (const row of list.children) {
    const day = row.dataset.day,
      previous = row.previousElementSibling?.dataset.day || '';
    row.classList.toggle('pp-same-day', Boolean(day) && day === previous);
    row.classList.toggle('pp-year-start', Boolean(day) && day.slice(0, 4) !== previous.slice(0, 4));
  }
  surface.querySelector('.pp-history-foot').innerHTML = footer(view);
  surface.querySelector('[data-record-status]').textContent =
    '已补充 ' + count + ' 条记录，共显示 ' + view.events.length + ' 条。';
  return firstAdded?.querySelector('[data-act=point]');
}
