import { escape as e, icon } from '../core/ui.mjs';
const types = { chat: '群聊', meeting: '会议纪要', document: '飞书文档' };
const category = d => types[d.type];
const shortDate = t =>
  t
    ? new Intl.DateTimeFormat('zh-CN', {
        timeZone: 'Asia/Shanghai',
        month: '2-digit',
        day: '2-digit',
      }).format(new Date(t))
    : '';

const marks = { document: 'notebook', meeting: 'mic', chat: 'chat' };
const active = d => d.shared;
export function selection(frame, view, data) {
  const docs = [...view.docs].sort(
    (a, b) =>
      Number(active(a)) - Number(active(b)) ||
      (Date.parse(b.updated) || 0) - (Date.parse(a.updated) || 0)
  );
  const filters = { all: '全部', ...types };
  const tabs = Object.entries(filters)
    .map(
      ([k, title]) =>
        `<button type="button" data-filter-kind="${k}" aria-pressed="${k === 'all'}">${title} <small>${docs.filter(d => k === 'all' || d.type === k).length}</small></button>`
    )
    .join('');
  const rows = docs
    .map(d => {
      const locked = !!d.blocked || active(d),
        checked = !locked && (data.ids ? data.ids.has(d.id) : !d.previous);
      const brief =
        d.blocked ||
        (active(d)
          ? '已共享'
          : d.previous
            ? '已取消授权'
            : d.type === 'chat'
              ? '已加入'
              : d.type === 'meeting'
                ? d.updated
                  ? '会议日期'
                  : '近期会议'
                : d.updated
                  ? '最近修改'
                  : '近期文档');
      return `<label class="share-option" data-kind="${d.type}" data-filter="${e(d.title)}">
      <input type="checkbox" data-doc="${e(d.id)}"   ${locked ? 'disabled' : checked ? 'checked' : ''}>
      <span class="share-name">${icon(marks[d.type])}<span>${e(d.title)}</span></span>
      <span class="share-type">${category(d)}</span>
      <span class="share-date">${e(brief)}${locked || d.previous || !d.updated ? '' : ' ' + shortDate(d.updated)}</span>
      </label>`;
    })
    .join('');
  return frame(
    '选择共享资料',
    `<div class="share-controls">
    <div class="share-options"><div role="group" aria-label="资料类型">${tabs}</div>
    <label class="share-search">${icon('search')}<input type="search" aria-label="搜索资料" id="lark-search" placeholder="搜索群聊、会议或文档"></label></div>
    <div class="share-range"><label><input type="checkbox" id="pick-all"> <span id="pick-caption">全选</span></label>
    <button type="button" class="inline-action" id="pick-invert" hidden>反选</button>
    <span class="team-spacer"></span><span>近 15 天（${shortDate(view.since)} – ${shortDate(Date.now())}）</span></div>
    </div><div class="share-scroll" tabindex="0" aria-label="可选资料">${rows}<p id="no-match" hidden>没有匹配的资料，请切换类型或清除搜索词。</p></div>
    <div class="share-more">${data.more || ''}</div>
    <div class="share-disclosure">文档和会议纪要显示近 15 天的结果。群聊按活跃度排列，首次只同步近 15 天的消息。负责人可查看所选资料，团队成员可阅读提炼后发布的知识。授权长期有效，随时可取消。取消后停止更新，保留已入库的资料和成果。</div>`,
    `<div class="selection-total"><span id="lark-selected" role="status"></span><button type="button" class="inline-action" id="pick-clear" hidden>全部取消</button></div><span class="team-spacer"></span><button class="secondary" data-team="close">取消</button><button class="primary" data-team="confirm" disabled>确认授权</button>`
  );
}
export function mountSelection(dialog) {
  const $ = s => dialog.querySelector(s);
  const rows = [...dialog.querySelectorAll('.share-option')],
    tabs = [...dialog.querySelectorAll('[data-filter-kind]')];
  const eligible = rows.filter(row => !row.querySelector('input').disabled);
  const all = $('#pick-all'),
    search = $('#lark-search'),
    clear = $('#pick-clear'),
    invert = $('#pick-invert');
  const ok = $('[data-team=confirm]');
  let kind = 'all';
  const visible = () => eligible.filter(row => !row.hidden).map(row => row.querySelector('input'));
  const update = () => {
    const values = visible(),
      count = values.filter(v => v.checked).length;
    const picked = eligible.filter(row => row.querySelector('input').checked);
    const outside = picked.length - count;
    all.disabled = invert.disabled = !values.length;
    all.checked = values.length > 0 && count === values.length;
    all.indeterminate = count > 0 && !all.checked;
    const filtered = search.value.trim() || kind !== 'all';
    $('#pick-caption').textContent = all.checked
      ? filtered
        ? '取消当前全选'
        : '取消全选'
      : filtered
        ? '全选当前结果'
        : '全选';
    invert.hidden = !all.indeterminate;
    clear.hidden = !outside;
    ok.disabled = !picked.length || picked.length > 1000;
    const skipped = rows.length - eligible.length;
    $('#lark-selected').textContent =
      '已选 ' +
      picked.length +
      ' 项' +
      (picked.length > 1000 ? ' · 单次最多 1000 项' : '') +
      (outside
        ? '（含其他范围 ' + outside + ' 项）'
        : skipped
          ? ' · ' + skipped + ' 项不可选'
          : '');
    ok.textContent = '确认授权' + (picked.length ? '（' + picked.length + '）' : '');
  };
  const filter = () => {
    const q = search.value.trim().toLowerCase();
    for (const row of rows)
      row.hidden =
        (kind !== 'all' && row.dataset.kind !== kind) ||
        !row.dataset.filter.toLowerCase().includes(q);
    $('#no-match').hidden = rows.some(row => !row.hidden);
    $('.share-scroll').scrollTop = 0;
    update();
  };
  for (const tab of tabs)
    tab.onclick = () => {
      for (const t of tabs) t.setAttribute('aria-pressed', String(t === tab));
      kind = tab.dataset.filterKind;
      filter();
    };
  search.oninput = filter;
  all.onchange = () => {
    for (const v of visible()) v.checked = all.checked;
    update();
  };
  invert.onclick = () => {
    for (const v of visible()) v.checked = !v.checked;
    update();
  };
  clear.onclick = () => {
    for (const row of eligible) row.querySelector('input').checked = false;
    update();
  };
  $('.share-scroll').onchange = update;
  filter();
}
