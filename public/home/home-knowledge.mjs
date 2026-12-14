import { escape as e } from '../core/ui.mjs';

const fmt = value => value.toLocaleString('zh-CN');
const md = date => date.slice(5).replace('-', '/');
const columns = [
  '日期',
  '每日新增',
  '新增事实',
  '新增关系',
  '其中现可用',
  '其中待核实',
  '累计入库',
];
const cells = r => [r.date, r.added, r.fact, r.relation, r.usable, r.pending, r.total];

function scopeNote(data) {
  return `只统计「${e(data.name)}」本轮重建后发布、目前仍在库的知识。首次发布当天计入新增，按北京时间计算。修订、补证和未发布的候选不计新增。术语归入事实，分工关系归入关系。可用状态以当前核验结果为准。`;
}

function coverage(data) {
  return data.undated
    ? `<p class="kb-foot">另有 ${fmt(data.undated)} 条缺少首次发布日期，未计入以上统计。</p>`
    : '';
}

function dailyTable({ rows }) {
  const sums = [1, 2, 3, 4, 5].map(index => rows.reduce((n, row) => n + cells(row)[index], 0));
  const numbers = values => values.map(v => `<td>${fmt(v)}</td>`).join('');
  return `<div class="kb-table" tabindex="0" role="region" aria-label="每日入库明细">
    <table aria-label="本体知识每日明细"><thead><tr>${columns.map(h => `<th scope="col">${h}</th>`).join('')}</tr></thead>
    <tbody>${[...rows]
      .reverse()
      .map(r => `<tr><th scope="row">${e(r.date)}</th>${numbers(cells(r).slice(1))}</tr>`)
      .join('')}</tbody>
    <tfoot><tr><th scope="row">合计</th>${numbers([...sums, rows.at(-1).total])}</tr></tfoot></table></div>`;
}

export function exportKnowledge({ rows }) {
  const lines = [columns, ...[...rows].reverse().map(cells)];
  const file = new Blob(['\uFEFF' + lines.map(row => row.join(',')).join('\r\n')], {
    type: 'text/csv;charset=utf-8',
  });
  const link = document.createElement('a');
  link.href = URL.createObjectURL(file);
  link.download = `本体知识统计-${rows[0].date}-${rows.at(-1).date}.csv`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

export function renderKnowledge({ knowledge: data, range }, detail = false) {
  if (data === null) return '<section class="kb kb-foot">还没有可统计的本体。</section>';
  if (!data?.rows?.length)
    return '<div class="home-banner" role="alert">本体知识统计暂时不可用。<button type="button" class="secondary" data-home-act="refresh">重试</button></div>';
  const { rows, totals: t } = data;
  const day = range.mode === 'day';
  const label = day ? (range.date === range.today ? '今日新增' : '当日新增') : '期间新增';
  if (detail)
    return `<section class="kb">
    <header class="kb-head"><h2>本体知识每日明细</h2>
    <span class="kb-inline">${e(rows[0].date)} — ${e(rows.at(-1).date)}</span>
    <button type="button" class="kb-note" data-home-act="tab" data-tab="overview">返回运营总览</button>
    <button type="button" class="secondary" data-home-act="export-knowledge">导出知识统计</button></header>
    ${dailyTable(data)}
    <p class="kb-foot">合计行的累计入库取最后一天的数值。${scopeNote(data)}</p>${coverage(data)}</section>`;
  return `<section class="kb" aria-label="本体知识">
    <header class="kb-head">
      <h2>本体知识</h2><span class="kb-inline">截至 ${md(range.end)}</span>
      <button type="button" class="kb-note" data-meaning aria-controls="home-kb-definition" aria-expanded="false">统计口径 <span aria-hidden="true">⌄</span></button>
      <button type="button" class="home-link-btn" data-home-act="tab" data-tab="knowledge">每日明细 →</button>
    </header>
    <div id="home-kb-definition" hidden>${scopeNote(data)}</div>
    <div class="kb-main">
      <div class="kb-left">
        <div class="kb-numbers">
          <div><div class="kb-small">累计入库</div><strong>${fmt(t.total)}</strong> 条</div>
          <div><div class="kb-small">${label}</div><strong class="add">${t.added ? '+' + fmt(t.added) : '0'}</strong> 条</div>
        </div>
        <div class="kb-share" data-empty="${!t.total}" aria-hidden="true"><i></i></div>
        <dl class="kb-status"><div><dt><i></i>可直接使用</dt><dd>${fmt(t.usable)}</dd></div><div><dt><i></i>待核实</dt><dd>${fmt(t.pending)}</dd></div></dl>
        <div class="kb-types">事实 <b>${fmt(t.fact)}</b><span></span>关系 <b>${fmt(t.relation)}</b></div>
      </div>
      <div class="kb-right">
        <div class="kb-toolbar"><div><h3>${day ? '近 7 天' : '所选期间'}趋势</h3><small>单位为条</small></div>
          <div class="home-segmented" role="group" aria-label="切换知识趋势">
            <button type="button" data-series="added">每日新增</button>
            <button type="button" data-series="total">累计入库</button>
          </div>
        </div>
        <div data-kb-plot></div>
        <div class="kb-tip" role="status"></div>
      </div>
    </div>${coverage(data)}
  </section>`;
}

function graph(rows, series) {
  const bars = series === 'added',
    count = rows.length;
  const peak = Math.max(2, ...rows.map(row => row[series]));
  const step = Math.max(2, 10 ** Math.floor(Math.log10(peak)) / 2);
  const max = Math.ceil(peak / step) * step;
  const grid = [0, 1, 2]
    .map(
      i => `<div class="kb-grid" aria-hidden="true"><span>${fmt(max * (1 - i / 2))}</span></div>`
    )
    .join('');
  const xy = rows.map((r, i) => [((i + 0.5) / count) * 100, 100 - (r[series] / max) * 100]);
  const points = xy.map(p => p.join(',')).join(' ');
  const line = bars
    ? ''
    : `<svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
    <defs><linearGradient id="home-kb-fill" x1="0%" y1="0%" x2="0%" y2="100%">
    <stop offset="0" stop-color="currentColor" stop-opacity=".2"/><stop offset="1" stop-color="currentColor" stop-opacity=".01"/></linearGradient></defs>
    <polygon points="${xy[0][0]},100 ${points} ${xy.at(-1)[0]},100" fill="url(#home-kb-fill)"/>
    <polyline points="${points}" stroke="currentColor" stroke-width="2.4" vector-effect="non-scaling-stroke" fill="none" /></svg>`;
  const controls = rows
    .map((r, i) => {
      const value = r[series];
      const tick =
        count <= 9 || i === count - 1 || (i % (count > 15 ? 5 : 2) === 0 && i < count - 2);
      const label = count <= 9 || i === count - 1 || (count <= 14 && value > 0 && bars);
      return `<button type="button" class="kb-bar" data-at="${i}" tabindex="-1" aria-label="${e(r.date)} 新增 ${r.added} 条，累计 ${r.total} 条">
      <span class="kb-hit"></span>${bars ? `<span class="kb-column${value ? '' : ' kb-zero'}"></span>` : '<span class="kb-point"></span>'}
      ${label ? `<b>${fmt(value)}</b>` : ''}${tick ? `<small>${md(r.date)}</small>` : ''}
    </button>`;
    })
    .join('');
  return {
    max,
    html: `<div class="kb-scroller"><div class="kb-space"><div class="kb-graph">${grid}${line}${controls}</div></div></div>`,
  };
}

export function bindKnowledge(page, data, state) {
  const area = page.querySelector('[data-kb-plot]');
  if (!area) return;
  const { rows, totals } = data;
  page.querySelector('.kb-share i').style.width =
    (totals.total ? (totals.usable / totals.total) * 100 : 0) + '%';
  const tip = page.querySelector('.kb-tip');
  const toggles = page.querySelectorAll('[data-series]');
  const note = page.querySelector('[data-meaning]');
  const definition = page.querySelector('#home-kb-definition');
  note.onclick = () => {
    definition.hidden = !definition.hidden;
    note.setAttribute('aria-expanded', String(!definition.hidden));
  };
  let selected = rows.findIndex(row => row.date === state.knowledgeDate);
  if (selected < 0) selected = rows.length - 1;
  function draw(series) {
    state.knowledgeSeries = series;
    toggles.forEach(b => b.setAttribute('aria-pressed', String(b.dataset.series === series)));
    const { html, max } = graph(rows, series);
    area.innerHTML = html;
    const space = area.querySelector('.kb-space');
    space.style.setProperty('--kb-columns', String(rows.length));
    space.style.setProperty(
      '--kb-step',
      rows.length <= 9 ? '40px' : rows.length <= 15 ? '38px' : '22px'
    );
    const all = [...area.querySelectorAll('[data-at]')];
    const scroll = area.querySelector('.kb-scroller');
    let marked = -1;
    function mark(index) {
      if (marked === index) return;
      if (marked >= 0) all[marked].setAttribute('aria-pressed', 'false');
      all[index].setAttribute('aria-pressed', 'true');
      marked = index;
      const r = rows[index];
      tip.innerHTML = `<b>${md(r.date)}</b><span>新增 <strong>${fmt(r.added)}</strong></span><span>事实 ${fmt(r.fact)}</span><span>关系 ${fmt(r.relation)}</span><span>累计 <strong>${fmt(r.total)}</strong></span>`;
    }
    function select(i) {
      all[selected].tabIndex = -1;
      selected = i;
      state.knowledgeDate = rows[i].date;
      all[i].tabIndex = 0;
      mark(i);
    }
    all.forEach((el, i) => {
      el.style.setProperty('--kb-rise', (rows[i][series] / max) * 100 + '%');
      el.setAttribute('aria-pressed', 'false');
      el.onpointerenter = () => mark(i);
      el.onfocus = () => select(i);
      el.onclick = () => select(i);
      el.onkeydown = ev => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(ev.key)) return;
        ev.preventDefault();
        const next =
          ev.key === 'Home'
            ? 0
            : ev.key === 'End'
              ? all.length - 1
              : i + (ev.key === 'ArrowRight' ? 1 : -1);
        all[next]?.focus();
      };
    });
    select(selected);
    area.onpointerleave = () => mark(selected);
    scroll.scrollLeft =
      (scroll.scrollWidth * (selected + 0.5)) / rows.length - scroll.clientWidth / 2;
  }
  toggles.forEach(b => (b.onclick = () => draw(b.dataset.series)));
  draw(state.knowledgeSeries);
}
