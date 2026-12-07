import { escape, button, searchInput } from '../core/ui.mjs';

const refKey = r =>
  JSON.stringify([
    r.bookId,
    r.id,
    r.version,
    r.teamRef?.id,
    r.teamRef?.version,
    r.bookVersion,
    r.activeOn,
  ]);
const toRef = ({ bookId, id, version, teamRef, bookVersion, activeOn }) => ({
  bookId,
  id,
  version,
  ...(teamRef ? { teamRef } : {}),
  ...(bookVersion ? { bookVersion } : {}),
  ...(activeOn ? { activeOn } : {}),
});
export const pickerFields = () =>
  '<label class="field"><span>分工日期（默认今天）</span><input type="date" name="dutyDay"></label><label for="duty-search">查找已确认的分工</label>' +
  searchInput({
    id: 'duty-search',
    placeholder: '团队、角色、业务或姓名',
    maxLength: 250,
    action: button('查找', 'search-duties'),
  }) +
  '<section aria-label="已选分工" data-picked></section><p class="small muted" role="status" data-duty-status></p><div data-duty-results></div>';

export function createDutyPicker(host, api, ontology, claim) {
  const chosen = new Map((claim.organizationRefs || []).map(r => [refKey(r), r])),
    labels = new Map();
  const selected = host.querySelector('[data-picked]'),
    results = host.querySelector('[data-duty-results]'),
    status = host.querySelector('[data-duty-status]');
  const submit = host.querySelector('button[type="submit"]'),
    input = host.querySelector('#duty-search');
  const initial = new Set(chosen.keys());
  const usage = host.querySelector('[name="organizationUse"]'),
    day = host.querySelector('[name="dutyDay"]');
  let sequence = 0,
    rows = [],
    next = null,
    query = '',
    loaded = false,
    initialLabels = false;
  function refresh() {
    if (!results.isConnected) return;
    function line(row, index, picked) {
      const r = labels.get(refKey(row)) || row,
        people = r.people || [];
      const title =
        [...(r.teamPath || []), r.scope, r.name].filter(Boolean).join(' · ') || '已引用的分工';
      const value = [
        r.bookName,
        '第 ' + r.version + ' 版',
        people.join('、') + (r.peopleCount > people.length ? ' 等 ' + r.peopleCount + ' 人' : ''),
      ]
        .filter(Boolean)
        .join(' · ');
      const control = picked
        ? button(
            '移除',
            'remove-duty',
            'data-index="' + index + '" aria-label="移除 ' + escape(title) + '"',
            'inline-action'
          )
        : chosen.has(refKey(row))
          ? '<span class="small muted">已选</span>'
          : button(
              '引用',
              'pick-duty',
              'data-index="' + index + '" aria-label="引用 ' + escape(title) + '"',
              'inline-action'
            );
      return (
        '<div class="business-knowledge-row"><strong>' +
        escape(title) +
        '</strong><p class="small muted">' +
        escape(value) +
        '</p>' +
        control +
        '</div>'
      );
    }
    selected.innerHTML = chosen.size
      ? '<h3>已选分工 · ' +
        chosen.size +
        '</h3>' +
        [...chosen.values()].map((r, i) => line(r, i, true)).join('')
      : '';
    results.innerHTML =
      rows.map((r, i) => line(r, i, false)).join('') +
      (next === null ? '' : button('显示更多分工', 'more-duties'));
    const sameUse =
      !usage || !chosen.size || usage.value === (claim.organizationUse || 'historical');
    submit.disabled =
      !loaded ||
      (sameUse && initial.size === chosen.size && [...chosen.keys()].every(k => initial.has(k)));
  }
  async function search(append = false) {
    const ticket = ++sequence,
      offset = append ? next : 0;
    if (!append) {
      query = input.value.trim();
      rows = [];
      next = null;
    }
    status.textContent = '正在查找分工…';
    refresh();
    const params = new URLSearchParams({
      ontology,
      id: claim.id,
      q: query,
      offset: String(offset),
      selected: initialLabels ? '0' : '1',
    });
    if (day?.value) params.set('activeOn', day.value);
    try {
      const page = await api('/api/ontology/duty-options?' + params);
      if (ticket !== sequence || !results.isConnected) return;
      for (const r of [...(page.selected || []), ...page.items]) labels.set(refKey(r), r);
      initialLabels = true;
      loaded = true;
      rows = append ? [...rows, ...page.items] : page.items;
      next = page.nextOffset;
      status.textContent = page.total
        ? '找到 ' + page.total + ' 项，已显示 ' + rows.length + ' 项。'
        : '没有匹配的分工。可换一个角色或姓名查找。';
    } catch (error) {
      if (ticket !== sequence || !results.isConnected) return;
      status.textContent = '分工读取失败。' + error.message;
    }
    refresh();
  }
  function handle(action, data) {
    if (action === 'search-duties') return search();
    if (action === 'more-duties') return search(true);
    const index = Number(data.index);
    if (action === 'pick-duty' && rows[index]) {
      if (chosen.size >= 60) {
        status.textContent = '一条知识最多引用 60 项分工。';
        return;
      }
      const row = rows[index];
      chosen.set(refKey(row), toRef(row));
      status.textContent = '已选 ' + chosen.size + ' 项分工。';
    }
    if (action === 'remove-duty') {
      chosen.delete([...chosen.keys()][index]);
      status.textContent = '已选 ' + chosen.size + ' 项分工。';
    }
    refresh();
    input.focus();
  }
  usage?.addEventListener('change', refresh);
  day?.addEventListener('change', () => search());
  refresh();
  return { handle, search, refs: () => [...chosen.values()].map(toRef) };
}
