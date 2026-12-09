import { renderReadingMarkdown } from '../core/reading-markdown.mjs';
import { button as b, escape as e } from '../core/ui.mjs';

const key = (o, id, v) => 'luli:review-question:' + o + ':' + id + ':' + v;
const attr = (k, v) => 'data-' + k + '="' + e(v || '') + '"';
const stored = k => {
  try {
    return JSON.parse(sessionStorage.getItem(k) || '{}');
  } catch {
    return {};
  }
};
const save = (k, patch) => sessionStorage.setItem(k, JSON.stringify({ ...stored(k), ...patch }));
const sourceLabel = (sources, id) => sources.find(s => s.id === id)?.title || '引用资料';
export function evidenceRequestsView(requests, sources) {
  return (requests || [])
    .map(question => {
      const refs = question.sources || [];
      let description = String(question.description || '');
      for (const ref of refs)
        for (const [id, label] of [
          [ref.blockId, '所引段落'],
          [ref.imageId, '所引图片'],
          [ref.snapshotId, '所引版本'],
        ]) {
          if (id && id.length >= 6) description = description.split(id).join(label);
        }
      const links = refs
        .map(
          ref =>
            '<div class="notice-row">' +
            b(
              e(sourceLabel(sources, ref.sourceId)),
              'evidence',
              attr('source', ref.sourceId) +
                ' ' +
                attr('snapshot', ref.snapshotId) +
                ' ' +
                attr('block', ref.blockId) +
                ' ' +
                attr('image', ref.imageId),
              'content-link'
            ) +
            (ref.quote ? '<blockquote>' + e(ref.quote) + '</blockquote>' : '') +
            '</div>'
        )
        .join('');
      return (
        '<article class="notice-row review-reading">' +
        renderReadingMarkdown(description) +
        (links ? '<details><summary>已有关联依据</summary>' + links + '</details>' : '') +
        b('查看执行记录', 'agent-run', attr('id', question.runId), 'inline-action') +
        '<details><summary>原始记录</summary><p>' +
        e(question.description) +
        '</p></details></article>'
      );
    })
    .join('');
}
export function questionsView(state, action) {
  const work = state.data.reviewWork,
    groups = work.questionGroups || [],
    proposals = new Map(state.data.proposals.map(p => [p.id, p]));
  const cards = groups
    .map(q => {
      const k = key(state.ontology, q.id, q.version),
        draft = stored(k);
      return `<article class="section rh-question" ${attr('question', q.id)} ${attr('version', q.version)}><div class="review-reading">${renderReadingMarkdown(q.description)}</div>
    <div class="rh-sides">${
      q.sources
        .map((ref, i) => {
          const name = sourceLabel(state.data.sources, ref.sourceId),
            loc = ref.imageId ? '所引图片' : ref.blockId ? '所引段落' : '已保存版本';
          return `<div class="notice-row"><strong>${e(name)}</strong><p class="scope">${e(loc)}</p>
        <blockquote>${e(ref.quote || '引文未单独摘录，可查看引用位置的原文。')}</blockquote>
        <details class="rh-context" ${attr('index', i)} ${draft['context' + i] ? 'open' : ''}><summary>前后文</summary><div class="rh-original"></div></details>
        ${b('查看原文', 'evidence', attr('source', ref.sourceId) + ' ' + attr('snapshot', ref.snapshotId) + ' ' + attr('block', ref.blockId) + ' ' + attr('image', ref.imageId), 'content-link')}</div>`;
        })
        .join('') || '<p class="scope">这条历史意见没有保存可定位的原文。</p>'
    }</div>
    <details class="rh-answer" ${draft.open ? 'open' : ''}><summary>填写答复</summary><label class="field"><span>业务答复</span><textarea maxlength="4000">${e(draft.answer || '')}</textarea></label>${b('保存答复并继续处理', 'question-answer', '', 'primary')}</details>
    </article>`;
    })
    .join('');
  const protectedIds = [
    ...new Set([...(work.manualIds || []), ...(work.humanPublishIds || [])]),
  ].filter(id => proposals.has(id));
  const protectedRows = protectedIds
    .map(id => '<p>' + action(proposals.get(id).title, id) + '</p>')
    .join('');
  const missing = evidenceRequestsView(work.evidenceRequests, state.data.sources);
  const held = (work.attention || [])
    .map(
      q =>
        '<p>' +
        e(q.summary) +
        ' ' +
        b('查看返工记录', 'agent-run', attr('id', q.runId), 'inline-action') +
        '</p>'
    )
    .join('');
  const pendingDrafts = (state.data.proposals || []).filter(p => p.state === 'pending');
  const readySet = new Set(work.readyIds || []);
  const draftRows = pendingDrafts
    .map(p => {
      const count = (p.records || []).length;
      const statusText = readySet.has(p.id) ? '已过审待确认' : '未过审或未完结';
      return `<div class="notice-row"><div class="toolbar compact">${action(p.title || p.id, p.id)}<div class="head-actions"><span class="small muted">${count} 项 · ${statusText}</span>${b('不采纳', 'review', attr('id', p.id) + ' data-decision="dismissed"', 'inline-action')}</div></div>${p.reason ? `<p class="small muted">${e(p.reason)}</p>` : ''}</div>`;
    })
    .join('');
  const unfinishedDrafts = `<details class="section rh-unfinished-drafts"><summary>待审与未完结草稿（${pendingDrafts.length}）</summary><div class="toolbar compact"><span class="small muted">可查看单条草稿详情或不采纳废草稿，也可批量清理已停止或失败任务遗留的旧草稿。</span>${b('一键清理已停止/失败任务的旧草稿', 'archive-stale-proposals', pendingDrafts.length ? '' : 'disabled', 'secondary')}</div>${draftRows || '<p class="muted">当前没有待审或未完结草稿。</p>'}</details>`;
  return `<section class="section"><h2>待回答的业务问题 · ${groups.length}</h2>${cards || '<p class="muted">当前没有需要你回答的业务问题。</p>'}</section>
    ${protectedRows ? '<section class="section"><h3>需确认的人工维护内容</h3>' + protectedRows + '</section>' : ''}
    ${missing ? '<details class="section"><summary>待补充原始依据 · ' + work.evidenceRequests.length + '</summary>' + missing + '</details>' : ''}
    ${held ? '<details class="section"><summary>已暂停的返工 · ' + work.attention.length + '</summary>' + held + '</details>' : ''}
    ${unfinishedDrafts}
    ${work.automatic?.error ? '<p class="form-error">' + e(work.automatic.error) + '</p>' : ''}`;
}
export function createQuestionController({ state, api, load, toast }) {
  function context(el) {
    const card = el.closest('.rh-question');
    if (!card) return {};
    const q = state.data?.reviewWork?.questionGroups?.find(v => v.id === card.dataset.question);
    return { card, q, k: key(state.ontology, card.dataset.question, card.dataset.version) };
  }
  async function show(details) {
    const { q } = context(details),
      ref = q?.sources[Number(details.dataset.index)],
      out = details.querySelector('.rh-original');
    if (!ref || !out || out.dataset.loaded) return;
    out.dataset.loaded = '1';
    out.textContent = '正在读取引用版本…';
    try {
      const data = await api(
        '/api/source?' +
          new URLSearchParams({
            ontology: state.ontology,
            id: ref.sourceId,
            snapshot: ref.snapshotId,
            section: ref.imageId ? 'images' : 'body',
            block: ref.blockId || '',
          })
      );
      const blocks = ref.imageId
        ? (data.media || []).filter(v => v.id === ref.imageId || v.mediaId === ref.imageId)
        : data.blocks || [];
      const lines = blocks
        .map(v => v.text || v.caption || v.alt || v.name || v.cells?.join('　'))
        .filter(Boolean);
      out.innerHTML =
        lines.map(t => '<p>' + e(t) + '</p>').join('') ||
        '<p class="scope">这个版本没有保存可显示的前后文。</p>';
    } catch (err) {
      delete out.dataset.loaded;
      out.textContent = err.message;
    }
  }
  document.addEventListener(
    'toggle',
    event => {
      const d = event.target;
      if (!d.matches?.('.rh-answer,.rh-context') || !d.isConnected) return;
      const { k } = context(d);
      save(
        k,
        d.matches('.rh-answer') ? { open: d.open } : { ['context' + d.dataset.index]: d.open }
      );
      if (d.open && d.matches('.rh-context')) show(d);
    },
    true
  );
  document.addEventListener('input', event => {
    if (event.target.matches('.rh-answer textarea'))
      save(context(event.target).k, { answer: event.target.value, open: true });
  });
  return async (action, node) => {
    if (action !== 'question-answer') return false;
    const { q, k, card } = context(node);
    if (!q) return true;
    const value = card.querySelector('textarea').value.trim();
    if (!value) {
      card.querySelector('textarea').focus();
      toast('请先填写业务答复');
      return true;
    }
    node.disabled = true;
    try {
      const result = await api('/api/agent/questions/answer', {
        ontologyId: state.ontology,
        id: q.id,
        version: q.version,
        answer: value,
      });
      sessionStorage.removeItem(k);
      toast('答复已保存，已安排 ' + result.followups.length + ' 个任务继续处理。');
      await load();
    } finally {
      node.disabled = false;
    }
    return true;
  };
}
