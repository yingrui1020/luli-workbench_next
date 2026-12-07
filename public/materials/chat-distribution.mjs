import { escape as e } from '../core/ui.mjs';

const DAY = 86400000,
  ZONE = 8 * 3600000;
const dayStart = value => Math.floor((value + ZONE) / DAY) * DAY - ZONE;
const isoDay = value => new Date(value + ZONE).toISOString().slice(0, 10);
const shortDay = value => isoDay(value).slice(5).replace('-', '/');
const validTime = value => (value == null ? NaN : Date.parse(value));

/** Complete Shanghai calendar bins; an uncovered interval never becomes a zero. */
export function distributionBins(
  values = [],
  range = {},
  gaps = [],
  asOf = Date.now(),
  coveredSpans
) {
  const points = values
    .filter(
      item =>
        /^\d{4}-\d{2}-\d{2}$/.test(item.date) && Number.isFinite(item.count) && item.count >= 0
    )
    .map(item => ({ ...item, time: Date.parse(item.date + 'T00:00:00+08:00') }));
  const configured = Number.isFinite(validTime(range?.from));
  const from = configured ? validTime(range.from) : Math.min(...points.map(item => item.time));
  const requestedEnd = validTime(range?.to),
    to = configured
      ? Math.min(Number.isFinite(requestedEnd) ? requestedEnd : asOf, asOf)
      : Math.max(...points.map(item => item.time)) + DAY;
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) return { bins: [], step: 1 };
  const start = dayStart(from),
    days = Math.ceil((to - start) / DAY),
    step = Math.max(1, Math.ceil(days / 24));
  const verified = coveredSpans
    ?.map(s => [validTime(s.from), validTime(s.to)])
    .filter(([a, b]) => Number.isFinite(a) && b > a)
    .sort(([a], [b]) => a - b);
  const bins = Array.from({ length: Math.ceil(days / step) }, (_, index) => {
    const begin = start + index * step * DAY,
      end = Math.min(begin + step * DAY, to),
      boundedStart = Math.max(begin, from);
    let coveredTo = boundedStart;
    for (const [a, b] of verified || []) {
      if (a > coveredTo) break;
      if (b > coveredTo) coveredTo = b;
    }
    return {
      from: begin,
      to: end,
      count: 0,
      missing:
        Boolean(verified && coveredTo < end) ||
        gaps.some(gap => validTime(gap.from) < end && validTime(gap.to) > boundedStart),
      unknown: !configured,
    };
  });
  for (const point of points) {
    const index = Math.floor((point.time - start) / (step * DAY));
    if (index >= 0 && index < bins.length) bins[index].count += point.count;
  }
  return { bins, step };
}

export function messageDistribution(item) {
  const { bins, step } = distributionBins(
    item.messageDistribution,
    item.messageRange,
    item.gaps,
    Date.now(),
    item.coveredSpans
  );
  if (!bins.length) return '<p class="materials-row-meta">暂无已获取消息</p>';
  const peak = Math.max(1, ...bins.map(bin => bin.count)),
    pattern = 'chat-gap-' + String(item.recordId || item.id).replace(/[^a-zA-Z0-9_-]/g, '');
  const width = 180 / bins.length;
  const marks = bins
    .map((bin, index) => {
      const first = shortDay(bin.from),
        last = shortDay(bin.to - 1),
        date = first === last ? isoDay(bin.from) : `${isoDay(bin.from)} 至 ${isoDay(bin.to - 1)}`;
      const state = bin.missing
        ? 'missing'
        : bin.unknown && !bin.count
          ? 'unknown'
          : bin.count
            ? 'saved'
            : 'zero';
      const other = new Set(
        Object.entries(item.otherStateSpans || {})
          .filter(
            ([, spans]) =>
              bin.missing &&
              spans.some(span => validTime(span.from) < bin.to && validTime(span.to) > bin.from)
          )
          .map(([usage]) => (usage === 'pending' ? '待确认' : '仅留存'))
      );
      const label = `${date}：${bin.count ? bin.count + ' 条已获取' : state === 'zero' ? '范围内无消息' : state === 'unknown' ? '消息覆盖待核对' : '消息未获取'}${bin.count && bin.missing ? '，另有消息未获取' : ''}${other.size ? '，此时段另有' + [...other].join('、') + '记录' : ''}`;
      const x = index * width + 1.5,
        height = bin.count
          ? Math.max(2, Math.round((bin.count / peak) * 32))
          : state === 'zero'
            ? 2
            : 0;
      return `<g data-distribution-bin="${index}" data-label="${e(label)}">${bin.missing ? `<rect class="distribution-gap" x="${x}" y="0" width="${Math.max(1, width - 3)}" height="32" fill="url(#${pattern})"/>` : ''}<rect class="distribution-bar ${state}" x="${x}" y="${32 - height}" width="${Math.max(1, width - 3)}" height="${height}" rx="1"/><rect class="distribution-hit" x="${index * width}" y="0" width="${width}" height="32"/></g>`;
    })
    .join('');
  return `<div class="catalog-distribution"><button type="button" class="catalog-distribution-chart" aria-label="已获取消息分布，柱高按本群峰值缩放，使用左右方向键查看${step > 1 ? '，每柱 ' + step + ' 天' : ''}" aria-describedby="catalog-distribution-tooltip"><svg viewBox="0 0 180 32" aria-hidden="true"><defs><pattern id="${pattern}" width="4" height="4" patternUnits="userSpaceOnUse"><path d="M-1 1 1-1 M0 4 4 0 M3 5 5 3"/></pattern></defs>${marks}</svg></button><div class="catalog-distribution-dates"><span>${shortDay(bins[0].from)}</span>${step > 1 ? `<span>每 ${step} 天</span>` : ''}<span>${shortDay(bins.at(-1).to - 1)}</span></div></div>`;
}

export function hideDistributionTooltip() {
  const tooltip = document.getElementById('catalog-distribution-tooltip');
  if (tooltip) tooltip.hidden = true;
}
export function mountMessageDistributions(root) {
  hideDistributionTooltip();
  let tooltip = document.getElementById('catalog-distribution-tooltip');
  if (!tooltip) {
    tooltip = document.createElement('div');
    tooltip.id = 'catalog-distribution-tooltip';
    tooltip.className = 'catalog-distribution-tooltip';
    tooltip.setAttribute('role', 'tooltip');
    tooltip.hidden = true;
    document.body.append(tooltip);
  }
  for (const button of root.querySelectorAll('.catalog-distribution-chart')) {
    const bins = [...button.querySelectorAll('[data-distribution-bin]')];
    let current = bins.length - 1;
    const show = (index, keyboard = false) => {
      current = Math.max(0, Math.min(bins.length - 1, index));
      bins.forEach((bin, i) => bin.classList.toggle('is-active', i === current));
      tooltip.setAttribute('aria-live', keyboard ? 'polite' : 'off');
      tooltip.textContent = bins[current].dataset.label;
      tooltip.hidden = false;
      const box = button.getBoundingClientRect();
      tooltip.style.left =
        Math.max(
          8,
          Math.min(
            innerWidth - tooltip.offsetWidth - 8,
            box.left + ((current + 0.5) * box.width) / bins.length - tooltip.offsetWidth / 2
          )
        ) + 'px';
      tooltip.style.top =
        (box.top > tooltip.offsetHeight + 12
          ? box.top - tooltip.offsetHeight - 8
          : box.bottom + 8) + 'px';
    };
    const hide = () => {
      tooltip.hidden = true;
      bins.forEach(bin => bin.classList.remove('is-active'));
    };
    button.addEventListener('pointermove', event => {
      const box = button.getBoundingClientRect();
      show(Math.floor(((event.clientX - box.left) / box.width) * bins.length));
    });
    button.addEventListener('pointerleave', () => {
      if (document.activeElement !== button) hide();
    });
    button.addEventListener('focus', () => show(current, true));
    button.addEventListener('blur', hide);
    button.addEventListener('keydown', event => {
      if (['ArrowLeft', 'ArrowRight', 'Home', 'End', 'Escape'].includes(event.key)) {
        event.preventDefault();
        if (event.key === 'Escape') {
          hide();
          return;
        }
        show(
          event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? bins.length - 1
              : current + (event.key === 'ArrowLeft' ? -1 : 1),
          true
        );
      }
    });
  }
}
