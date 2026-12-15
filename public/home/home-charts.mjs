// Pure SVG chart builders and interactive linked hover controller for the workbench home page.
import { escape as e } from '../core/ui.mjs';

export function homeRangeLabel({ range, buckets }) {
  if (range.mode === 'summary') {
    return `${range.start} — ${range.end} · 全部（${buckets.length} 天）`;
  }
  return `${range.date} · ${range.asOfTime ? `截至 ${range.asOfTime}` : '全天（24 小时）'}`;
}

export function formatTokensCompact(tokens) {
  const n = Number(tokens || 0);
  if (!n) return '0';
  const wan = n / 10000;
  if (wan >= 10000) return (wan / 10000).toFixed(2) + ' 亿';
  if (wan >= 100) return Math.round(wan).toLocaleString('en-US') + ' 万';
  if (wan >= 1) return wan.toFixed(1) + ' 万';
  return n.toLocaleString('en-US');
}

function niceMax(raw, minFloor = 4) {
  if (!Number.isFinite(raw) || raw <= 0) return minFloor;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const norm = raw / mag;
  const step = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10;
  return Math.max(minFloor, step * mag);
}

function xTickVisible(index, total, mode, current) {
  if (total <= 10) return true;
  if (mode === 'day') {
    // Keep both ends of the day visible and avoid overlapping adjacent labels.
    if (current > 1 && current < total - 2 && Math.abs(index - current) < 2)
      return index === current;
    return index % 4 === 0 || index === total - 1;
  }
  const step = total <= 16 ? 2 : total <= 32 ? 4 : Math.ceil(total / 8);
  return index % step === 0 || index === total - 1;
}

function buildTimeSvg({
  chartId,
  buckets,
  mode,
  selectedIndex,
  maxVal,
  yFormat,
  renderSeries,
  rightAxis,
}) {
  const W = 540;
  const H = 176;
  const padL = 44;
  const padR = rightAxis ? 42 : 12;
  const padT = 14;
  const padB = 26;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const n = Math.max(1, buckets.length);
  const current = buckets.findIndex(b => b.isCurrent);
  const measured = current < 0 ? buckets : buckets.slice(0, current + 1);
  const colW = plotW / n;
  const barW = Math.max(3, Math.min(22, colW * 0.62));
  const yOf = val => padT + plotH - (Math.min(maxVal, Math.max(0, val)) / maxVal) * plotH;

  const gridLines = [0, 0.5, 1]
    .map(ratio => {
      const y = (padT + plotH - ratio * plotH).toFixed(1);
      const label = yFormat(maxVal * ratio);
      return `<line class="home-grid-line" x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}"/><text class="home-axis-text" x="${padL - 6}" y="${Number(y) + 3}" text-anchor="end">${e(label)}</text>`;
    })
    .join('');

  const rightAxisMarkup = rightAxis
    ? [0, 0.5, 1]
        .map(ratio => {
          const y = (padT + plotH - ratio * plotH).toFixed(1);
          const val = Math.round(rightAxis.max * ratio);
          return `<text class="home-axis-text" x="${W - padR + 6}" y="${Number(y) + 3}" text-anchor="start">${e(rightAxis.format(val))}</text>`;
        })
        .join('')
    : '';

  const bands = measured
    .map((_, i) => {
      const x = (padL + i * colW).toFixed(1);
      const cls = i === selectedIndex ? 'home-col-band is-selected' : 'home-col-band';
      return `<rect class="${cls}" data-col-band="${i}" x="${x}" y="${padT - 4}" width="${colW.toFixed(1)}" height="${(plotH + 4).toFixed(1)}" rx="2"/>`;
    })
    .join('');

  const series = renderSeries({ padL, padT, plotH, colW, barW, yOf, buckets: measured });
  const markerX = (padL + (current + 0.5) * colW).toFixed(1);
  const marker =
    current < 0
      ? ''
      : `<g class="home-current-hour" transform="translate(${markerX} 0)" aria-hidden="true">
          <path d="M-4 4 H4 L0 10 Z" fill="var(--primary)"/>
          <line y1="${padT}" y2="${padT + plotH}" stroke="var(--primary)" stroke-width="1.3" stroke-dasharray="3 3"/>
        </g>`;

  const xLabels = buckets
    .map((b, i) => {
      if (!xTickVisible(i, n, mode, current)) return '';
      const cx = (padL + (i + 0.5) * colW).toFixed(1);
      const cls = i === selectedIndex ? 'home-axis-text is-active' : 'home-axis-text';
      return `<text class="${cls}" data-col-label="${i}" x="${cx}" y="${H - 7}" text-anchor="middle">${e(b.xLabel)}</text>`;
    })
    .join('');

  const hits = measured
    .map((_, i) => {
      const x = (padL + i * colW).toFixed(1);
      return `<rect class="home-col-hit" data-home-chart="${e(chartId)}" data-col-idx="${i}" x="${x}" y="${padT - 4}" width="${colW.toFixed(1)}" height="${(plotH + padB).toFixed(1)}"/>`;
    })
    .join('');

  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${e(chartId)}">${gridLines}${rightAxisMarkup}${bands}${marker}${series}${xLabels}${hits}</svg>`;
}

export function renderUpdatesChart(buckets, mode, selectedIndex) {
  const maxVal = niceMax(Math.max(0, ...buckets.map(b => b.syncTotal)), 4);
  return buildTimeSvg({
    chartId: 'updates',
    buckets,
    mode,
    selectedIndex,
    maxVal,
    yFormat: v => String(Math.round(v)),
    renderSeries({ padL, padT, plotH, colW, barW, yOf, buckets }) {
      return buckets
        .map((b, i) => {
          const x = (padL + (i + 0.5) * colW - barW / 2).toFixed(1);
          const base = padT + plotH;
          const segs = [
            [b.syncDoc, 'var(--chart-ink)'],
            [b.syncChat, 'var(--chart-steel)'],
            [b.syncMeet + (b.syncManual || 0), 'var(--chart-mist)'],
          ];
          let acc = 0;
          return segs
            .map(([val, fill]) => {
              if (!val) return '';
              const yTop = yOf(acc + val);
              const yBot = yOf(acc);
              const h = Math.max(1.5, yBot - yTop);
              acc += val;
              return `<rect x="${x}" y="${Math.min(base - h, yTop).toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="1.5" fill="${fill}"/>`;
            })
            .join('');
        })
        .join('');
    },
  });
}

export function renderTasksChart(buckets, mode, selectedIndex, concurrencyLimit = 8) {
  const maxRuns = niceMax(Math.max(0, ...buckets.map(b => b.runs)), 4);
  const peakMax = Math.max(0, ...buckets.map(b => b.peakConcurrency || 0));
  const limit = Math.max(1, concurrencyLimit || 8);
  const maxConc = Math.max(limit, peakMax);
  return buildTimeSvg({
    chartId: 'tasks',
    buckets,
    mode,
    selectedIndex,
    maxVal: maxRuns,
    yFormat: v => String(Math.round(v)),
    rightAxis: { max: maxConc, format: v => `${v}并发` },
    renderSeries({ padL, padT, plotH, colW, barW, yOf, buckets }) {
      const plotW = colW * Math.max(1, buckets.length);
      const limitY = (padT + plotH - (limit / maxConc) * plotH).toFixed(1);
      const limitLine = `<line x1="${padL}" y1="${limitY}" x2="${(padL + plotW).toFixed(1)}" y2="${limitY}" stroke="var(--chart-warn)" stroke-width="1" stroke-dasharray="3 3" opacity="0.55"/>`;
      const bars = buckets
        .map((b, i) => {
          if (!b.runs) return '';
          const x = (padL + (i + 0.5) * colW - barW / 2).toFixed(1);
          const y = yOf(b.runs);
          const h = Math.max(2, padT + plotH - y);
          return `<rect x="${x}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="1.5" fill="var(--chart-steel)" opacity="0.88"/>`;
        })
        .join('');
      const pts = buckets.map((b, i) => {
        const cx = padL + (i + 0.5) * colW;
        const val = b.peakConcurrency || 0;
        const cy = padT + plotH - (Math.min(maxConc, val) / maxConc) * plotH;
        return [cx, cy, val];
      });
      const poly = pts.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
      const dots = pts
        .map(
          ([x, y, val]) =>
            `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${val > 0 ? 3 : 2}" fill="var(--surface)" stroke="var(--chart-warn)" stroke-width="1.8"/>`
        )
        .join('');
      return `${limitLine}${bars}<polyline fill="none" stroke="var(--chart-warn)" stroke-width="1.8" points="${poly}"/>${dots}`;
    },
  });
}

export function renderTokenAgentChart(buckets, mode, selectedIndex) {
  const maxVal = niceMax(Math.max(0, ...buckets.map(b => b.totalTokens)), 10000);
  return buildTimeSvg({
    chartId: 'token-agent',
    buckets,
    mode,
    selectedIndex,
    maxVal,
    yFormat: v => (v === 0 ? '0' : formatTokensCompact(v).replace(/\s+/g, '')),
    renderSeries({ padL, padT, plotH, colW, barW, yOf, buckets }) {
      const base = padT + plotH;
      return buckets
        .map((b, i) => {
          const x = (padL + (i + 0.5) * colW - barW / 2).toFixed(1);
          const segs = [
            [b.agManagerTokens, 'var(--chart-ink)'],
            [b.agReviewTokens, 'var(--chart-steel)'],
            [b.agOtherTokens, 'var(--chart-warn)'],
          ];
          let acc = 0;
          return segs
            .map(([val, fill]) => {
              if (!val) return '';
              const yTop = yOf(acc + val);
              const yBot = yOf(acc);
              const h = Math.max(1.5, yBot - yTop);
              acc += val;
              return `<rect x="${x}" y="${Math.min(base - h, yTop).toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="1.5" fill="${fill}"/>`;
            })
            .join('');
        })
        .join('');
    },
  });
}

export function renderTokenCacheChart(buckets, mode, selectedIndex) {
  const maxFresh = niceMax(Math.max(0, ...buckets.map(b => b.freshTokens)), 10000);
  const maxTotal = niceMax(Math.max(0, ...buckets.map(b => b.totalTokens)), 10000);
  return buildTimeSvg({
    chartId: 'token-cache',
    buckets,
    mode,
    selectedIndex,
    maxVal: maxFresh,
    yFormat: v => (v === 0 ? '0' : formatTokensCompact(v).replace(/\s+/g, '')),
    renderSeries({ padL, padT, plotH, colW, barW, yOf, buckets }) {
      const bars = buckets
        .map((b, i) => {
          if (!b.freshTokens) return '';
          const x = (padL + (i + 0.5) * colW - barW / 2).toFixed(1);
          const y = yOf(b.freshTokens);
          const h = Math.max(2, padT + plotH - y);
          return `<rect x="${x}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="1.5" fill="var(--chart-ink)"/>`;
        })
        .join('');
      const pts = buckets.map((b, i) => {
        const cx = padL + (i + 0.5) * colW;
        const cy = padT + plotH - (Math.min(maxTotal, b.totalTokens) / maxTotal) * plotH;
        return [cx, cy, b.totalTokens];
      });
      const poly = pts.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
      const dots = pts
        .map(([x, y, val]) =>
          val > 0
            ? `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="2.6" fill="var(--surface)" stroke="var(--chart-steel)" stroke-width="1.6"/>`
            : ''
        )
        .join('');
      return `${bars}<polyline fill="none" stroke="var(--chart-steel)" stroke-width="1.8" stroke-dasharray="4 3" points="${poly}"/>${dots}`;
    },
  });
}

export function renderHealthPanel(sourceHealth) {
  const total = Math.max(0, sourceHealth.total || 0);
  const gap = Math.max(0, sourceHealth.gapCount || 0);
  const newVer = Math.max(0, sourceHealth.newVersionCount || 0);
  const ready = Math.max(0, total - gap - newVer);
  const r = 48;
  const circ = 2 * Math.PI * r;
  const segs = [
    { key: 'ready', label: '已完整同步', count: ready, color: 'var(--chart-ok)' },
    { key: 'new', label: '线上有新版', count: newVer, color: 'var(--chart-steel)' },
    { key: 'gap', label: '有待补项', count: gap, color: 'var(--chart-warn)' },
  ];
  let offset = 0;
  const arcs = total
    ? segs
        .map(seg => {
          const len = (seg.count / total) * circ;
          const arc =
            seg.count > 0
              ? `<circle class="home-donut-seg" data-donut-seg="${seg.key}" cx="69" cy="69" r="${r}" fill="none" stroke="${seg.color}" stroke-width="16" stroke-dasharray="${len.toFixed(2)} ${circ.toFixed(2)}" stroke-dashoffset="${(-offset).toFixed(2)}" transform="rotate(-90 69 69)"/>`
              : '';
          offset += len;
          return arc;
        })
        .join('')
    : `<circle cx="69" cy="69" r="${r}" fill="none" stroke="var(--chart-idle)" stroke-width="16"/>`;

  const legend = segs
    .map(
      seg =>
        `<span class="home-donut-legend-item" data-donut-seg="${seg.key}"><span class="home-swatch ${seg.key === 'ready' ? 'c-ok' : seg.key === 'new' ? 'c-steel' : 'c-warn'}"></span>${e(seg.label)} ${seg.count}</span>`
    )
    .join('');

  const kindLabels = {
    document: '文档',
    chat: '群聊',
    meeting: '会议纪要',
    manual: '人工材料',
  };
  const kinds = (sourceHealth.kinds || []).filter(k => k.total > 0);
  const kindBars = kinds.length
    ? kinds
        .map(k => {
          const label = k.label || kindLabels[k.kind] || k.kind;
          const kNew = k.newVer ?? k.newVersion ?? 0;
          const kGap = k.gap ?? 0;
          const kReady = k.ok ?? Math.max(0, k.total - kNew - kGap);
          const pOk = (kReady / k.total) * 100;
          const pNew = (kNew / k.total) * 100;
          const pGap = (kGap / k.total) * 100;
          const barSvg = `<svg class="home-bar-svg" viewBox="0 0 200 8" preserveAspectRatio="none" aria-hidden="true">
              <rect x="0" y="0" width="200" height="8" rx="4" fill="var(--surface-secondary)"/>
              ${pOk > 0 ? `<rect x="0" y="0" width="${(pOk * 2).toFixed(1)}" height="8" fill="var(--chart-ok)"/>` : ''}
              ${pNew > 0 ? `<rect x="${(pOk * 2).toFixed(1)}" y="0" width="${(pNew * 2).toFixed(1)}" height="8" fill="var(--chart-steel)"/>` : ''}
              ${pGap > 0 ? `<rect x="${((pOk + pNew) * 2).toFixed(1)}" y="0" width="${(pGap * 2).toFixed(1)}" height="8" fill="var(--chart-warn)"/>` : ''}
            </svg>`;
          return `<div class="home-kind-row" data-kind-row="${e(k.kind)}" data-kind-label="${e(label)}" data-kind-total="${k.total}" data-kind-ready="${kReady}" data-kind-new="${kNew}" data-kind-gap="${kGap}">
            <div class="home-kind-head"><span>${e(label)}（${k.total} 份）</span><span>完整 ${kReady} · 新版 ${kNew} · 待补 ${kGap}</span></div>
            <div class="home-kind-track">${barSvg}</div>
          </div>`;
        })
        .join('')
    : '<p class="home-empty-hint">暂未收录在线资料。</p>';

  return `<div class="home-health-layout">
    <div class="home-donut-wrap">
      <svg class="home-donut-svg" viewBox="0 0 138 138" role="img" aria-label="资料完整度分布">
        ${arcs}
        <text class="home-donut-num" data-donut-num x="69" y="68" text-anchor="middle">${total}</text>
        <text class="home-donut-lbl" data-donut-lbl x="69" y="85" text-anchor="middle">全库总份数</text>
      </svg>
      <div class="home-donut-legend">${legend}</div>
    </div>
    <div class="home-kind-list">${kindBars}</div>
  </div>`;
}

export function renderAgentRankPanel(agentsRank) {
  if (!agentsRank?.length) return '<p class="home-empty-hint">暂无 Agent 记录。</p>';
  const maxTokens = Math.max(1, ...agentsRank.map(a => a.tokens));
  const rows = agentsRank
    .map((a, idx) => {
      const w = a.tokens > 0 ? Math.max(6, (a.tokens / maxTokens) * 200) : 0;
      const fillVar =
        a.id === 'independent-reviewer'
          ? 'var(--chart-steel)'
          : a.id === 'ontology-manager'
            ? 'var(--chart-ink)'
            : 'var(--chart-mist)';
      const valText = a.tokens > 0 ? formatTokensCompact(a.tokens) : a.active ? '未记录' : '未触发';
      return `<div class="home-agent-row" data-agent-idx="${idx}" tabindex="0" aria-describedby="home-chart-tooltip">
        <span class="home-agent-name${a.active ? '' : ' is-idle'}"><span class="home-dot ${a.active ? 'is-on' : 'is-idle'}"></span><span>${e(a.name)}</span></span>
        <div class="home-agent-track"><svg class="home-bar-svg" viewBox="0 0 200 8" preserveAspectRatio="none" aria-hidden="true"><rect x="0" y="0" width="200" height="8" rx="4" fill="var(--surface-secondary)"/>${w > 0 ? `<rect x="0" y="0" width="${w.toFixed(1)}" height="8" rx="4" fill="${fillVar}"/>` : ''}</svg></div>
        <span class="home-agent-val">${e(valText)}</span>
      </div>`;
    })
    .join('');
  return `<div class="home-agent-list">${rows}</div>`;
}

function modelPair({ model, effort }) {
  // Older overview responses put the full selection in the model field.
  if (model && typeof model === 'object') {
    effort = model.effort || effort;
    model = model.model;
  }
  return {
    model: typeof model === 'string' ? model.trim() : '',
    effort: typeof effort === 'string' ? effort : '',
  };
}

function shortModelName(id) {
  const name = id.slice(id.lastIndexOf('/') + 1);
  return name.replace(
    /^deepseek(?:[- ]v(\d+(?:\.\d+)*))?(?:[- ](flash|pro))?(?=[- ]|$)/i,
    (_, version, variant) =>
      'DS' +
      (version ? ' V' + version : '') +
      (variant ? (variant.toLowerCase() === 'flash' ? ' Flash' : ' Pro') : '')
  );
}

export function renderAgentTooltip(ag) {
  const pairs = [ag, ...(ag.usedModels || [])].map(modelPair);
  const names = new Map(pairs.map(({ model }) => [model, shortModelName(model)]));
  const labels = pairs.map(({ model, effort }) => {
    if (!model) return '未记录';
    const short = names.get(model);
    const ambiguous = [...names].some(([id, name]) => id !== model && name === short);
    return (ambiguous ? model : short) + (effort ? ' · ' + effort : '');
  });
  const [current, ...used] = labels;
  if (!used.length) used.push('未记录');
  const showConfig = !ag.active || used.length !== 1 || used[0] !== current;
  const row = (label, values) =>
    `<div class="home-tt-row"><span class="home-tt-label">${label}</span><span class="home-tt-val is-muted">${values.map(e).join('<br>')}</span></div>`;
  return `<div class="home-tt-head"><span class="home-tt-title">${e(ag.name)}</span><span class="home-tt-badge${ag.active ? '' : ' is-idle'}">${ag.active ? '本时段活跃' : '未触发'}</span></div>
    <div class="home-tt-agent">
      ${ag.role ? row('职责', [ag.role]) : ''}
      ${ag.active ? row('本时段模型', used) : ''}
      ${showConfig ? row('当前配置', [current]) : ''}
      <div class="home-tt-row"><span class="home-tt-label">执行次数</span><span class="home-tt-val">${ag.runs} 次</span></div>
      <div class="home-tt-row"><span class="home-tt-label">Token 消耗</span><span class="home-tt-val is-primary">${ag.active && !ag.tokens ? '未记录' : `${e(formatTokensCompact(ag.tokens))}（${ag.pct}%）`}</span></div>
    </div>`;
}

function buildBucketTooltipHtml(bucket, totalAgents, concurrencyLimit) {
  const hasActivity =
    bucket.syncTotal > 0 || bucket.runs > 0 || bucket.totalTokens > 0 || bucket.peakConcurrency > 0;
  const syncParts = [
    bucket.syncDoc ? `文档 ${bucket.syncDoc}` : '',
    bucket.syncChat ? `群聊 ${bucket.syncChat}` : '',
    bucket.syncMeet ? `会议 ${bucket.syncMeet}` : '',
    bucket.syncManual ? `人工 ${bucket.syncManual}` : '',
  ]
    .filter(Boolean)
    .join(' · ');
  const concPct =
    concurrencyLimit > 0 ? Math.round(((bucket.peakConcurrency || 0) / concurrencyLimit) * 100) : 0;

  return `<div class="home-tt-head">
      <span class="home-tt-title">${e(bucket.titleLabel)}</span>
      <span class="home-tt-badge${hasActivity ? '' : ' is-idle'}">${hasActivity ? '有任务运行' : '无活动'}</span>
    </div>
    <div class="home-tt-group">
      <div class="home-tt-row"><span class="home-tt-label">资料更新</span><span class="home-tt-val">${bucket.syncTotal} 份</span></div>
      ${syncParts ? `<div class="home-tt-row"><span class="home-tt-sub-label">构成</span><span class="home-tt-val is-muted">${e(syncParts)}</span></div>` : ''}
      <div class="home-tt-row"><span class="home-tt-label">执行任务数</span><span class="home-tt-val">${bucket.runs} 次</span></div>
      <div class="home-tt-row"><span class="home-tt-label">动用 Agent 实例</span><span class="home-tt-val">${bucket.agentInstances || 0} 个（${bucket.activeAgents}/${totalAgents} 类）</span></div>
      <div class="home-tt-row"><span class="home-tt-label">同时峰值并发</span><span class="home-tt-val is-primary">${bucket.peakConcurrency || 0} / ${concurrencyLimit}（${concPct}%）</span></div>
    </div>
    <div class="home-tt-group">
      <div class="home-tt-row"><span class="home-tt-label">总 Token（含缓存）</span><span class="home-tt-val">${e(formatTokensCompact(bucket.totalTokens))}</span></div>
      <div class="home-tt-row"><span class="home-tt-label">非缓存输入+输出</span><span class="home-tt-val is-primary">${e(formatTokensCompact(bucket.freshTokens))}</span></div>
      <div class="home-tt-row"><span class="home-tt-label">缓存命中率</span><span class="home-tt-val">${bucket.totalTokens > 0 ? bucket.cachePct + '%' : '—'}</span></div>
    </div>
    <div class="home-tt-group">
      <div class="home-tt-section-cap">按 Agent 消耗</div>
      <div class="home-tt-row"><span class="home-tt-label"><span class="home-swatch c-ink"></span>本体管理 Agent</span><span class="home-tt-val is-muted">${e(formatTokensCompact(bucket.agManagerTokens))}</span></div>
      <div class="home-tt-row"><span class="home-tt-label"><span class="home-swatch c-steel"></span>独立审查员</span><span class="home-tt-val is-muted">${e(formatTokensCompact(bucket.agReviewTokens))}</span></div>
      <div class="home-tt-row"><span class="home-tt-label"><span class="home-swatch c-warn"></span>其他 Agent</span><span class="home-tt-val is-muted">${e(formatTokensCompact(bucket.agOtherTokens))}</span></div>
    </div>`;
}

function positionTooltip(tip, clientX, clientY, anchor) {
  tip.hidden = false;
  const rect = tip.getBoundingClientRect();
  const margin = 14;
  let left = clientX + 16;
  let top = clientY - rect.height / 2;
  if (anchor) {
    top =
      anchor.top >= rect.height + margin * 2
        ? anchor.top - rect.height - margin
        : anchor.bottom + margin;
  }
  if (left + rect.width + margin > window.innerWidth) {
    left = clientX - rect.width - 16;
  }
  left = Math.max(margin, Math.min(window.innerWidth - rect.width - margin, left));
  top = Math.max(margin, Math.min(window.innerHeight - rect.height - margin, top));
  tip.style.left = Math.round(left) + 'px';
  tip.style.top = Math.round(top) + 'px';
}

export function bindHomeChartInteractions(root, tooltip, overview, { getSelected, onSelect }) {
  tooltip.id = 'home-chart-tooltip';
  tooltip.setAttribute('role', 'tooltip');
  const buckets = overview.buckets || [];
  const totalAgents = overview.totals?.totalAgents || 6;
  const concurrencyLimit =
    overview.totals?.concurrencyLimit || overview.automation?.concurrencyLimit || 8;
  let hoveredIdx = -1;

  function applyHighlight() {
    const sel = getSelected();
    for (const band of root.querySelectorAll('[data-col-band]')) {
      const i = Number(band.dataset.colBand);
      band.classList.toggle('is-selected', i === sel);
      band.classList.toggle('is-hovered', i === hoveredIdx && i !== sel);
    }
    for (const lbl of root.querySelectorAll('[data-col-label]')) {
      const i = Number(lbl.dataset.colLabel);
      lbl.classList.toggle('is-active', i === hoveredIdx || i === sel);
    }
  }

  function updateFocusBar(idx) {
    const bar = root.querySelector('[data-focus-bar]');
    if (!bar) return;
    const titleEl = bar.querySelector('[data-focus-title]');
    const syncEl = bar.querySelector('[data-focus-sync]');
    const runsEl = bar.querySelector('[data-focus-runs]');
    const tokEl = bar.querySelector('[data-focus-tokens]');
    const clearBtn = bar.querySelector('[data-focus-clear]');
    const drillBtn = bar.querySelector('[data-focus-drill]');
    const hintEl = bar.querySelector('[data-focus-hint]');
    const sel = getSelected();
    const b = idx >= 0 ? buckets[idx] : null;
    if (b) {
      if (titleEl) titleEl.textContent = b.titleLabel;
      if (syncEl) syncEl.textContent = `${b.syncTotal} 份`;
      if (runsEl)
        runsEl.textContent = `${b.runs} 次 · ${b.agentInstances || 0} Agent · 峰值并发 ${b.peakConcurrency || 0}/${concurrencyLimit}`;
      if (tokEl)
        tokEl.textContent = `${formatTokensCompact(b.totalTokens)}（非缓存 ${formatTokensCompact(b.freshTokens)}）`;
      if (drillBtn) {
        drillBtn.dataset.drillDate = b.date;
        drillBtn.hidden = false;
      }
      if (clearBtn) clearBtn.hidden = sel < 0;
      if (hintEl) hintEl.hidden = true;
      return;
    }
    const t = overview.totals || {};
    const isDay = overview.range?.mode === 'day';
    if (titleEl) titleEl.textContent = homeRangeLabel(overview);
    if (syncEl) syncEl.textContent = `${t.syncTotal || 0} ${isDay ? '份' : '份次'}`;
    if (runsEl)
      runsEl.textContent = `${t.runs || 0} 次 · ${t.agentInstances || 0} Agent · 峰值并发 ${t.peakConcurrency || 0}/${concurrencyLimit}`;
    if (tokEl)
      tokEl.textContent = `${formatTokensCompact(t.totalTokens)}（非缓存 ${formatTokensCompact(t.freshTokens)}）`;
    if (drillBtn) drillBtn.hidden = true;
    if (clearBtn) clearBtn.hidden = true;
    if (hintEl) hintEl.hidden = false;
  }

  function hideTip() {
    tooltip.hidden = true;
    if (hoveredIdx !== -1) {
      hoveredIdx = -1;
      applyHighlight();
      updateFocusBar(getSelected());
    }
  }

  function resetDonutCenter() {
    const numEl = root.querySelector('[data-donut-num]');
    const lblEl = root.querySelector('[data-donut-lbl]');
    if (numEl) numEl.textContent = String(overview.sourceHealth?.total || 0);
    if (lblEl) lblEl.textContent = '全库总份数';
    for (const seg of root.querySelectorAll('.home-donut-seg')) seg.classList.remove('is-dim');
  }

  const onPointerMove = event => {
    const hit = event.target.closest?.('[data-col-idx]');
    if (hit && root.contains(hit)) {
      const idx = Number(hit.dataset.colIdx);
      const b = buckets[idx];
      if (!b) return;
      if (hoveredIdx !== idx) {
        hoveredIdx = idx;
        applyHighlight();
        updateFocusBar(idx);
        tooltip.innerHTML = buildBucketTooltipHtml(b, totalAgents, concurrencyLimit);
      }
      positionTooltip(tooltip, event.clientX, event.clientY);
      return;
    }

    const donutSeg = event.target.closest?.('[data-donut-seg]');
    if (donutSeg && root.contains(donutSeg)) {
      const key = donutSeg.dataset.donutSeg;
      const sh = overview.sourceHealth || {};
      const total = Math.max(0, sh.total || 0);
      const gap = sh.gapCount || 0;
      const newVer = sh.newVersionCount || 0;
      const ready = Math.max(0, total - gap - newVer);
      const meta = {
        ready: { label: '已完整同步', count: ready },
        new: { label: '线上有新版', count: newVer },
        gap: { label: '有待补项', count: gap },
      }[key];
      if (meta) {
        const pct = total ? ((meta.count / total) * 100).toFixed(1) + '%' : '0%';
        const numEl = root.querySelector('[data-donut-num]');
        const lblEl = root.querySelector('[data-donut-lbl]');
        if (numEl) numEl.textContent = String(meta.count);
        if (lblEl) lblEl.textContent = `${meta.label} (${pct})`;
        for (const s of root.querySelectorAll('.home-donut-seg')) {
          s.classList.toggle('is-dim', s.dataset.donutSeg !== key);
        }
        const extra =
          key === 'gap' && sh.gapBreakdown
            ? `<div class="home-tt-group">
                <div class="home-tt-row"><span class="home-tt-label">全文/可读性</span><span class="home-tt-val is-muted">${sh.gapBreakdown.readability || 0}</span></div>
                <div class="home-tt-row"><span class="home-tt-label">文档评论</span><span class="home-tt-val is-muted">${sh.gapBreakdown.document_comments || 0}</span></div>
                <div class="home-tt-row"><span class="home-tt-label">附件/图片</span><span class="home-tt-val is-muted">${sh.gapBreakdown.document_attachments || 0}</span></div>
              </div>`
            : '';
        tooltip.innerHTML = `<div class="home-tt-head"><span class="home-tt-title">${e(meta.label)}</span><span class="home-tt-badge">${pct}</span></div>
          <div class="home-tt-group"><div class="home-tt-row"><span class="home-tt-label">资料数量</span><span class="home-tt-val">${meta.count} / ${total} 份</span></div></div>${extra}`;
        positionTooltip(tooltip, event.clientX, event.clientY);
      }
      return;
    }

    const kindRow = event.target.closest?.('[data-kind-row]');
    if (kindRow && root.contains(kindRow)) {
      resetDonutCenter();
      tooltip.innerHTML = `<div class="home-tt-head"><span class="home-tt-title">${e(kindRow.dataset.kindLabel)}</span><span class="home-tt-badge">${e(kindRow.dataset.kindTotal)} 份</span></div>
        <div class="home-tt-group">
          <div class="home-tt-row"><span class="home-tt-label"><span class="home-swatch c-ok"></span>完整同步</span><span class="home-tt-val">${e(kindRow.dataset.kindReady)} 份</span></div>
          <div class="home-tt-row"><span class="home-tt-label"><span class="home-swatch c-steel"></span>线上有新版</span><span class="home-tt-val">${e(kindRow.dataset.kindNew)} 份</span></div>
          <div class="home-tt-row"><span class="home-tt-label"><span class="home-swatch c-warn"></span>有待补项</span><span class="home-tt-val">${e(kindRow.dataset.kindGap)} 份</span></div>
        </div>`;
      positionTooltip(tooltip, event.clientX, event.clientY);
      return;
    }

    const agentRow = event.target.closest?.('[data-agent-idx]');
    if (agentRow && root.contains(agentRow)) {
      resetDonutCenter();
      const ag = overview.agentsRank?.[Number(agentRow.dataset.agentIdx)];
      if (ag) {
        tooltip.innerHTML = renderAgentTooltip(ag);
        positionTooltip(tooltip, event.clientX, event.clientY);
      }
      return;
    }

    resetDonutCenter();
    hideTip();
  };

  const onClick = event => {
    const hit = event.target.closest?.('[data-col-idx]');
    if (!hit || !root.contains(hit)) return;
    const idx = Number(hit.dataset.colIdx);
    const next = getSelected() === idx ? -1 : idx;
    onSelect(next);
    applyHighlight();
    updateFocusBar(next);
  };

  const onPointerLeave = () => {
    resetDonutCenter();
    hideTip();
  };

  const onFocus = event => {
    const row = event.target.closest('[data-agent-idx]');
    if (!row) return;
    const rect = row.getBoundingClientRect();
    tooltip.innerHTML = renderAgentTooltip(overview.agentsRank[Number(row.dataset.agentIdx)]);
    positionTooltip(tooltip, rect.left, rect.top, rect);
  };
  const onKeyDown = event => {
    if (event.key === 'Escape') hideTip();
  };
  root.addEventListener('focusin', onFocus);
  root.addEventListener('focusout', hideTip);
  root.addEventListener('keydown', onKeyDown);
  root.addEventListener('pointermove', onPointerMove);
  root.addEventListener('click', onClick);
  root.addEventListener('pointerleave', onPointerLeave);

  return () => {
    root.removeEventListener('focusin', onFocus);
    root.removeEventListener('focusout', hideTip);
    root.removeEventListener('keydown', onKeyDown);
    root.removeEventListener('pointermove', onPointerMove);
    root.removeEventListener('click', onClick);
    root.removeEventListener('pointerleave', onPointerLeave);
    tooltip.hidden = true;
  };
}
