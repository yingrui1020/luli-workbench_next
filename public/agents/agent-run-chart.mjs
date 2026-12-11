import { escape as e, button } from '../core/ui.mjs';
import { complete, stamp } from '../../src/workbench/agents/run-timing.mjs';
export { complete, stamp };

const fmt = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const intFmt = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 0 });
export const wan = n =>
  !Number.isFinite(n) ? '未记录' : n > 0 && n < 100 ? '＜0.01' : fmt.format(n / 10000);
export const compactWan = n =>
  !Number.isFinite(n)
    ? '未记录'
    : n <= 0
      ? '0'
      : n < 10000
        ? '＜1'
        : intFmt.format(Math.round(n / 10000));
export function duration(ms) {
  if (!Number.isFinite(ms)) return '未记录';
  const s = Math.round(ms / 1000),
    h = Math.floor(s / 3600),
    m = Math.floor((s % 3600) / 60);
  return [h ? h + ' 小时' : '', m ? m + ' 分' : '', s % 60 || (!h && !m) ? (s % 60) + ' 秒' : '']
    .filter(Boolean)
    .join(' ');
}
export function compactDuration(ms) {
  if (!Number.isFinite(ms)) return '未记录';
  if (ms < 60000) return '＜1 分钟';
  const totalMins = Math.round(ms / 60000);
  if (totalMins < 60) return `${totalMins} 分钟`;
  if (totalMins < 24 * 60) {
    const h = Math.floor(totalMins / 60);
    const m = totalMins % 60;
    return m ? `${h} 小时 ${m} 分` : `${h} 小时`;
  }
  const totalHours = Math.round(ms / 3600000);
  const d = Math.floor(totalHours / 24);
  const h = totalHours % 24;
  return h ? `${d} 天 ${h} 小时` : `${d} 天`;
}
export const roundLabel = r => (r ? '第 ' + r + ' 轮' : '轮次未记录');
export function collect(calls, key) {
  const known = calls.map(c => c[key]).filter(Number.isFinite);
  return {
    value: known.length ? known.reduce((s, n) => s + n, 0) : null,
    partial: known.length > 0 && known.length !== calls.length,
  };
}
export function intervals(calls) {
  const blocks = [],
    gaps = [];
  for (const c of calls
    .filter(complete)
    .slice()
    .sort((a, b) => a.start - b.start)) {
    const last = blocks.at(-1);
    if (last && c.start <= last.end) last.end = Math.max(last.end, c.end);
    else {
      if (last) gaps.push({ start: last.end, end: c.start });
      blocks.push({ start: c.start, end: c.end });
    }
  }
  return {
    blocks,
    gaps,
    total: blocks.reduce((n, i) => n + i.end - i.start, 0),
    waiting: gaps.reduce((n, i) => n + i.end - i.start, 0),
  };
}
export function overlaps(own, peers) {
  return peers
    .map(peer => {
      const inside = [];
      for (const a of own.filter(complete))
        for (const b of peer.calls.filter(complete)) {
          const start = Math.max(a.start, b.start),
            end = Math.min(a.end, b.end);
          if (start < end) inside.push({ start, end });
        }
      return { ...peer, inside: intervals(inside).blocks };
    })
    .filter(p => p.inside.length);
}
export function chart(run, index, rounds, selected, folded) {
  const { blocks, gaps, total, waiting } = intervals(run.calls);
  const first = blocks[0]?.start,
    last = blocks.at(-1)?.end;
  const peers = index.filter(
    p => p.group && p.group === run.group && p.id !== run.id && !!p.replay === !!run.replay
  );
  const simultaneous = overlaps(run.calls, peers),
    partial = run.calls.some(c => !complete(c));
  const place = time => {
    if (!folded) return last > first ? (time - first) / (last - first) : 0;
    return total
      ? blocks.reduce((n, b) => n + Math.max(0, Math.min(time, b.end) - b.start), 0) / total
      : 0;
  };
  function track(call, peer = false) {
    const left = Math.max(0, Math.min(100, place(call.start) * 100)),
      width = Math.min(100 - left, Math.max(0, place(call.end) * 100 - left));
    const text = peer ? peer.title : roundLabel(call.round) + ' · ' + call.phase;
    const label = text + '　' + stamp(call.start) + ' – ' + stamp(call.end, true);
    // SVG geometry uses attributes so the main page retains its restrictive CSP.
    return (
      `<svg class="rh-bar ${peer ? 'rh-peer' : call.stage === 'review' ? 'rh-review' : 'rh-execute'}" aria-hidden="true" width="100%" height="24"><rect x="${left}%" width="${Math.max(width, 0.15)}%" y="5" height="14" rx="2"/></svg>` +
      (peer
        ? ''
        : `<svg class="rh-hit" width="100%" height="24"><rect tabindex="0" role="button" aria-label="${e(label)}" data-action="history-call" data-key="${e(call.key)}" x="${left}%" width="${Math.max(width, 0.3)}%" y="0" height="24"><title>${e(label)}</title></rect></svg>`)
    );
  }
  const stageLane = (n, stage) => {
    const calls = run.calls.filter(c => c.round === n && (c.stage === 'review') === stage);
    if (!calls.length) return '';
    const known = calls.filter(complete);
    const missingSome = known.length > 0 && known.length < calls.length;
    const missingAll = known.length === 0;
    return `<div class="rh-lane ${selected === n ? 'selected' : ''}" data-lane="${n}"><span class="rh-lane-label"><span>${e(roundLabel(n))} · ${stage ? '独立审查' : e(calls[0].phase)}</span>${missingSome ? '<small class="rh-lane-note">部分时间未记录</small>' : ''}</span><div class="rh-track">${known.map(c => track(c)).join('')}${missingAll ? '<small class="rh-track-empty">时间未记录</small>' : ''}</div></div>`;
  };
  const axis = blocks.length
    ? [0, 0.25, 0.5, 0.75, 1]
        .map(
          f =>
            '<span>' +
            e(folded ? duration(total * f) : stamp(first + (last - first) * f, true)) +
            '</span>'
        )
        .join('')
    : '';
  const uncertain = partial || peers.some(p => p.calls.some(c => !complete(c)));
  return `<section class="rh-section"><div class="rh-heading"><h3>任务全程时间线</h3><label class="checkbox rh-check"><input type="checkbox" id="history-fold" ${folded ? 'checked' : ''}>剔除等待时间</label></div>
    <div class="rh-lane rh-axis"><span>${folded ? '累计运行时长' : '北京时间'}</span><div>${axis}</div></div>
    ${rounds.map(n => stageLane(n, false) + stageLane(n, true) || '<div class="rh-lane"><span>' + roundLabel(n) + '</span><span>时间未记录</span></div>').join('') || '<p class="scope">时间未记录</p>'}
    <div class="rh-heading"><h4>同组并行任务</h4><span>${simultaneous.length ? simultaneous.length + ' 项与本任务重叠' : uncertain ? '并行情况未知' : run.group ? '无同时运行的同组任务' : '未记录同组任务'}</span></div>
    ${simultaneous.map(p => `<div class="rh-lane"><span>${button(e(p.title), 'agent-run', 'data-id="' + e(p.id) + '"', 'inline-action')}</span><div class="rh-track" title="${e(p.inside.map(x => stamp(x.start) + ' – ' + stamp(x.end)).join('；'))}">${p.inside.map(c => track(c, p)).join('')}</div></div>`).join('')}
    ${gaps.length ? `<details class="rh-gaps"><summary>${folded ? '已剔除' : '调用之间的'}等待时间 · ${duration(waiting)}${partial ? '（已记录部分）' : ''}</summary>${gaps.map(g => '<p>' + stamp(g.start) + ' – ' + stamp(g.end) + '　' + duration(g.end - g.start) + '</p>').join('')}</details>` : ''}</section>`;
}

const batchLegend = [
  ['is-commander', '统筹'],
  ['is-execute', '提炼'],
  ['is-review', '独立审查'],
  ['is-light', '轻量核对'],
  ['is-running', '进行中'],
];
const segmentTones = new Set([...batchLegend.map(([tone]) => tone), 'is-stopped']);

function geometry(segment) {
  const left = Math.max(0, Math.min(100, Number(segment.l ?? segment.leftPct) || 0));
  const width = Math.max(0, Math.min(100 - left, Number(segment.w ?? segment.widthPct) || 0));
  return { left, width };
}

function segmentTrack(segments, span, showEmpty = true) {
  const interval = span ? geometry(span) : null;
  const band = interval
    ? `<rect class="rh-span-bar" x="${interval.left}%" width="${interval.width}%" y="6" height="12" rx="2"/>`
    : '';
  const bars = (segments || [])
    .map(segment => {
      const { left, width } = geometry(segment);
      const tone = segmentTones.has(segment.cls) ? segment.cls : 'is-execute';
      return `<rect class="rh-seg ${tone}" tabindex="0" role="button" aria-label="${e(segment.title || '查看 Codex 会话记录')}"
      data-action="history-batch-call" data-key="${e(segment.runKey)}" data-call="${e(segment.callKey || '')}"
      data-tab="codex" data-segment="${e(JSON.stringify(segment))}" x="${Math.min(left, 99.5)}%" width="${Math.max(width, 0.5)}%" y="5" height="14" rx="2"/>`;
    })
    .join('');
  return `<div class="rh-track">${band || bars ? `<svg class="rh-batch-bars" width="100%" height="24">${band}${bars}</svg>` : showEmpty ? '<small>时间未记录</small>' : ''}</div>`;
}

export function batchTimelineView(batch, folded) {
  const timeline = batch.timeline || {};
  const { prep, wrap } = batch.steps || {};
  const stage = (number, title, label, segments, span, showEmpty) => `<div class="rh-lane is-stage">
    <div class="rh-stage-label"><span class="badge">步骤 ${number}</span><span>${title}</span><span class="badge">${label}</span></div>
    ${segmentTrack(segments, span, showEmpty)}</div>`;
  const ticks = folded ? timeline.foldedTicks : timeline.wallTicks;
  const count = batch.concurrency ?? 1;
  const lanes = (timeline.lanes || [])
    .map((lane, index) => {
      const title = `${lane.kind === 'light' ? '轻量核对' : '#' + (lane.laneIndex ?? index + 1)} · ${lane.title || '任务'}`;
      const version = batch.steps?.step2Runs?.find(run => run.runId === lane.id)?.version;
      const fullTitle = [title, version].filter(Boolean).join(' · ');
      return `<div class="rh-lane is-sublane"><span class="rh-sub-indent" title="${e(fullTitle)}" data-tip="${e(fullTitle)}">${e(title)}</span>
      ${segmentTrack(folded ? lane.foldedSegs : lane.segs)}</div>`;
    })
    .join('');
  return `<section class="rh-paper rh-batch-panel rh-timeline"><div class="rh-heading rh-panel-head">
    <h3>任务全程时间线</h3><div class="rh-timeline-options"><span class="rh-legend">${batchLegend
      .map(
        ([tone, label]) =>
          `<span><i class="rh-legend-swatch ${tone}" aria-hidden="true"></i>${label}</span>`
      )
      .join('')}</span>
    <label class="checkbox rh-check"><input type="checkbox" id="history-fold" ${folded ? 'checked' : ''}>剔除等待时间</label></div></div>
    <div class="rh-lane rh-axis"><span>${folded ? '累计运行' : '北京时间'}</span><div>${(ticks || []).map(tick => `<span>${e(tick)}</span>`).join('')}</div></div>
    ${prep ? stage(1, '准备工作', '串行', folded ? timeline.foldedPrepSegs : timeline.prepSegs) : ''}
    ${stage(
      prep ? 2 : 1,
      count > 1 ? '并发执行' : '知识提炼与审查',
      count > 1 ? `并发 ${count}` : '串行',
      [],
      folded ? timeline.foldedParallelSpan : timeline.parallelSpan,
      !lanes
    )}
    ${lanes}
    ${wrap ? stage(3, '结果汇总', '串行', folded ? timeline.foldedWrapSegs : timeline.wrapSegs) : ''}
    ${batch.steps?.overview?.length ? stage(wrap ? 4 : 3, '综述更新', '串行', folded ? timeline.foldedOverviewSegs : timeline.overviewSegs) : ''}
    ${timeline.overlapSummary ? `<div class="rh-heading rh-overlap"><h4>同组并行任务</h4><span>${e(timeline.overlapSummary)}</span></div>` : ''}
    ${
      timeline.waitMs != null
        ? `<details class="rh-gaps"><summary>调用之间的等待时间 · ${duration(timeline.waitMs)}</summary>
      ${(timeline.waitGaps || []).map(gap => `<p>${stamp(gap.start)} – ${stamp(gap.end, true)} · ${duration(gap.end - gap.start)}</p>`).join('')}</details>`
        : ''
    }
  </section>`;
}

export function tokenBreakdown(call = {}, fallback) {
  const tokens = call.tokens;
  return [
    ['总计', tokens?.total ?? tokens ?? fallback],
    ['输入', tokens?.input ?? call.input],
    ['缓存命中', tokens?.cached ?? call.cached],
    ['输出', tokens?.output ?? call.output],
  ]
    .map(([label, value]) => `${label} ${wan(value)}`)
    .join(' · ');
}

export function mountBatchTimelineTooltip(root, lookup) {
  const tip = document.createElement('div');
  tip.id = 'rh-segment-tooltip';
  tip.className = 'rh-segment-tooltip';
  tip.setAttribute('role', 'tooltip');
  tip.hidden = true;
  document.body.append(tip);
  let host;
  function hide() {
    host?.removeAttribute('aria-describedby');
    host = null;
    tip.hidden = true;
  }
  function show(event) {
    const target = event.target.closest?.('[data-segment]');
    if (!target || target === host) return;
    hide();
    const segment = JSON.parse(target.dataset.segment);
    const { row, call, name } = lookup(segment);
    const facts = [
      [
        '回合',
        segment.round || call?.round ? roundLabel(segment.round || call?.round) : row?.badge,
      ],
      ['执行 Agent', name || segment.actor],
      [
        '模型与推理强度',
        `${segment.model || call?.model || row?.model || '未记录'} · ${segment.effort || call?.effort || row?.effort || '未记录'}`,
      ],
      [
        '起止时间',
        segment.timeRange || (call ? stamp(call.start) + ' – ' + stamp(call.end, true) : null),
      ],
      ['耗时', duration(segment.durationMs ?? call?.duration ?? call?.durationMs)],
      ['Token（万）', tokenBreakdown(call || segment, segment.tokens)],
      ['动作摘要', segment.summary || call?.summary || row?.summary],
    ];
    tip.innerHTML = `<strong>${e(segment.title || row?.title || '执行详情')}</strong><dl class="rh-fields">${facts
      .map(([key, value]) => `<dt>${key}</dt><dd>${e(value || '未记录')}</dd>`)
      .join('')}</dl>`;
    host = target;
    host.setAttribute('aria-describedby', tip.id);
    tip.hidden = false;
    const rect = host.getBoundingClientRect();
    tip.style.left = Math.max(8, Math.min(rect.left, innerWidth - tip.offsetWidth - 8)) + 'px';
    tip.style.top =
      Math.max(
        8,
        rect.bottom + tip.offsetHeight + 8 <= innerHeight
          ? rect.bottom + 6
          : rect.top - tip.offsetHeight - 6
      ) + 'px';
  }
  root.addEventListener('pointerover', show);
  root.addEventListener('focusin', show);
  root.addEventListener('pointerout', event => {
    if (event.target === host && document.activeElement !== host) hide();
  });
  root.addEventListener('focusout', event => {
    if (event.target === host) hide();
  });
  root.addEventListener('keydown', event => {
    if (event.key === 'Escape') hide();
  });
  window.addEventListener('scroll', hide, { passive: true });
  window.addEventListener('resize', hide);
  return hide;
}
