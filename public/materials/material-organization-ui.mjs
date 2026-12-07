import { escape as e, button } from '../core/ui.mjs';
import { personAvatar } from '../people/person-avatar.mjs';

export const supportsOrganization = kind => ['meeting', 'document', 'chat'].includes(kind);
export function suggestionFor(result, block) {
  const suggestions = result?.items?.[0]?.speakers || [],
    label = String(block.speakerId ?? block.speaker_id ?? block.speaker?.id ?? block.speaker ?? '');
  return suggestions.find(s => (s.group ? s.group === label : s.blockId === block.id));
}
export function splitSuggestedTurns(blocks, result) {
  const batches = [];
  let previous;
  for (const block of blocks) {
    const suggestion = suggestionFor(result, block);
    if (!batches.length || suggestion !== previous) batches.push([]);
    batches.at(-1).push(block);
    previous = suggestion;
  }
  return batches;
}
export function suggestedName(suggestion) {
  return (
    personAvatar({
      id: suggestion.personId,
      name: suggestion.name,
      hasAvatar: suggestion.hasAvatar,
    }) +
    '<span class="transcript-room-person">可能是' +
    e(suggestion.name) +
    '</span>'
  );
}
export function organizationRangeFields(range = {}) {
  const local = value =>
    Number.isFinite(Date.parse(value))
      ? new Date(Date.parse(value) + 8 * 3600_000).toISOString().slice(0, -1)
      : '';
  return (
    '<div class="catalog-two-fields">' +
    [
      ['开始时间', 'from'],
      ['结束时间（不含）', 'to'],
    ]
      .map(
        ([label, key]) =>
          '<label class="field">' +
          label +
          '<input name="' +
          key +
          '" type="datetime-local" step="any" required value="' +
          e(local(range?.[key])) +
          '"></label>'
      )
      .join('') +
    '</div><p class="materials-row-meta">按北京时间选择，可跨多次保存的群聊记录。</p>'
  );
}
export function chatWindow(values) {
  const date = value => {
    const ms = Date.parse(String(value) + '+08:00');
    if (!Number.isFinite(ms)) throw Error('请选择开始和结束时间');
    return new Date(ms).toISOString();
  };
  const from = date(values.from),
    to = date(values.to);
  if (from >= to) throw Error('结束时间须晚于开始时间');
  return { from, to };
}

export function organizationView(result, { panel, link, at, stamp, back }) {
  const s = result.source,
    o = result.organization || {},
    chat = s.kind === 'chat';
  const items = o.items || [],
    jobs = o.jobs || [],
    running = jobs.some(job => job.state === 'running');
  const windowLabel = scope => [at(scope.from), at(scope.to)].join(' 至 ');
  const scopeFields = scope =>
    'data-from="' +
    e(scope.from) +
    '" data-to="' +
    e(scope.to) +
    '" data-entry="' +
    e(scope.sourceId) +
    '" data-material="' +
    e(scope.materialId || '') +
    '"';
  const allowed = !!o.canStart && (s.usage === 'active' || (chat && !s.snapshotId)),
    canRun = allowed && (chat || !running);
  const actions = button(
    chat ? '选择整理时段' : items.length ? '重新整理' : '整理并生成摘要',
    'organize',
    canRun ? '' : 'disabled',
    'primary'
  );
  const citation = ref => {
    const where =
      ref.startMs != null ? stamp(ref.startMs) : ref.createdAt ? at(ref.createdAt) : '文档原文';
    return link(
      e(where) + ' · ' + e(ref.quote),
      {
        view: 'material',
        id: ref.sourceId,
        snapshotId: ref.snapshotId,
        tab: 'content',
        section: 'body',
        usage: 'all',
        blockId: ref.blockId,
        quote: ref.quote,
        back,
      },
      'materials-name'
    );
  };
  const refs = evidence =>
    '<ul class="materials-row-meta">' +
    evidence.map(ref => '<li>' + citation(ref) + '</li>').join('') +
    '</ul>';
  function content(item) {
    const kinds = [...new Set(item.findings.map(f => f.kind))];
    const findings = kinds
      .map(
        kind =>
          '<h3>' +
          e(kind) +
          '</h3><ul>' +
          item.findings
            .filter(f => f.kind === kind)
            .map(f => '<li>' + e(f.text) + refs(f.evidence) + '</li>')
            .join('') +
          '</ul>'
      )
      .join('');
    const speakers = item.speakers.length
      ? '<h3>待核对发言人</h3>' +
        item.speakers
          .map(
            p =>
              '<section class="catalog-history"><div>' +
              suggestedName(p) +
              ' · ' +
              e(p.display) +
              '</div><p>' +
              e(p.reason) +
              '</p>' +
              refs(p.evidence) +
              button(
                '核对发言人',
                'speaker',
                'data-label="' +
                  e(p.label) +
                  '" data-segment="' +
                  e(p.blockId) +
                  '" data-suggested="' +
                  e(p.personId || '') +
                  '"',
                'inline-action'
              ) +
              '</section>'
          )
          .join('')
      : '';
    const correction = item.contentChanged
      ? '<p class="materials-row-meta">这个时段的原文已有变化，可重新整理。</p>'
      : item.peopleChanged
        ? '<p class="materials-row-meta">整理后有人更正了发言人。重新整理可更新正文中的人员归属。</p>'
        : '';
    const brief = item.brief;
    const summary = brief
      ? '<h3>摘要</h3><p>' + e(brief.summary) + '</p>' + refs(brief.evidence || [])
      : item.findings.length && allowed && !item.contentChanged && !item.peopleChanged
        ? '<p>已有结论，短摘要待补。</p>' +
          button('补写摘要', 'brief', chat ? scopeFields(item.scope) : '', 'inline-action')
        : '';
    return (
      correction +
      summary +
      (findings || '<p>' + e(item.noFindingsReason) + '</p>') +
      speakers +
      (chat && allowed
        ? button('重新整理这个时段', 'organize-window', scopeFields(item.scope), 'inline-action')
        : '') +
      (item.gaps?.length
        ? '<details><summary>这个时段有未获取的消息</summary>' +
          item.gaps.map(g => '<p>' + e(windowLabel(g)) + '</p>').join('') +
          '</details>'
        : '')
    );
  }
  const feedback = jobs
    .map(
      job =>
        '<p role="' +
        (job.state === 'failed' ? 'alert' : 'status') +
        '">' +
        (chat ? e(windowLabel(job.scope)) + ' · ' : '') +
        (job.state === 'running' ? '正在整理，完成后会保存在这里。' : e(job.error)) +
        '</p>'
    )
    .join('');
  let body = feedback;
  if (o.error) body += '<p role="alert">' + e(o.error) + '</p>';
  else if (!o.canStart) body += '<p>连接工作台后可发起整理。</p>';
  else if (!allowed) body += '<p>请先在「版本与更新」允许这份资料用于整理。</p>';
  if (!items.length && !running && !o.error)
    body +=
      '<p class="materials-row-meta">' +
      (chat ? '选择时段后，可在这里查看结论和对应消息。' : '尚无已保存的整理结果。') +
      '</p>';
  const same = item =>
    !chat ||
    (!item.entryOnly &&
      item.scope.from === s.messageRange?.from &&
      item.scope.to === s.messageRange?.to);
  const current = items.filter(same),
    other = items.filter(item => !same(item));
  if (!current[0]?.brief && s.summaryPreview?.text) {
    body +=
      '<h3>' +
      e(s.summaryPreview.origin || '原文摘录') +
      '</h3><p>' +
      e(s.summaryPreview.text) +
      '</p>';
  }
  body += current
    .map(
      item =>
        '<p class="materials-row-meta">' +
        (chat ? e(windowLabel(item.scope)) + ' · ' : '') +
        '保存于 ' +
        e(at(item.createdAt)) +
        '</p>' +
        content(item)
    )
    .join('');
  if (other.length)
    body +=
      '<details class="materials-diagnostics"><summary>同群其他时段或入口的整理（' +
      other.length +
      '）</summary>' +
      other
        .map(
          item =>
            '<details><summary>' +
            e(windowLabel(item.scope)) +
            (item.entryOnly ? ' · 此入口' : '') +
            '</summary>' +
            content(item) +
            '</details>'
        )
        .join('') +
      '</details>';
  return panel('整理结果', body, actions);
}
