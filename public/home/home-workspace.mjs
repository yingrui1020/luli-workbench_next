// Workbench Home module: daily (by-hour) & summary (by-day) operations dashboard + Markdown report.
import { escape as e, icon, showToast, trapDialogFocus } from '../core/ui.mjs';
import { routeHash } from '../core/workbench-route.mjs';
import { renderReadingMarkdown } from '../core/reading-markdown.mjs';
import { getMemoryCache, setMemoryCache } from '../core/workspace-cache.mjs';
import { renderKnowledge, bindKnowledge, exportKnowledge } from './home-knowledge.mjs';
import {
  formatTokensCompact,
  homeRangeLabel,
  renderUpdatesChart,
  renderTasksChart,
  renderTokenAgentChart,
  renderTokenCacheChart,
  renderHealthPanel,
  renderAgentRankPanel,
  bindHomeChartInteractions,
} from './home-charts.mjs';

function beijingTodayStr() {
  const now = new Date();
  const bj = new Date(now.getTime() + 8 * 60 * 60 * 1000);
  return bj.toISOString().slice(0, 10);
}

function addDaysStr(dayStr, delta) {
  const [y, m, d] = dayStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + delta)).toISOString().slice(0, 10);
}

function defaultSelectedIndex() {
  return -1;
}

function toast(text) {
  showToast(text);
}

export function createHome({ app, shell, navigate, isActive }) {
  app.innerHTML =
    '<div data-home-page></div><dialog class="home-dialog" id="home-dialog"></dialog>';
  const today0 = beijingTodayStr();
  let state = {
    mode: 'day',
    date: today0,
    start: addDaysStr(today0, -6),
    end: today0,
    tab: 'overview',
    knowledgeSeries: 'added',
    knowledgeDate: null,
    selectedIndex: -1,
    editingReport: false,
    reportDraft: '',
    savingReport: false,
    loading: false,
    error: '',
  };
  let overview = null;
  let lastRenderSig = '';
  let session = '';
  let epoch = 0;
  let inFlight = null;
  let unbindCharts = null;
  let activeEditor = null;
  let tooltipEl = null;
  let dialogEl = app.querySelector('#home-dialog');

  function ensureChrome() {
    if (!tooltipEl || !tooltipEl.isConnected) {
      tooltipEl = document.createElement('div');
      tooltipEl.className = 'home-tooltip';
      tooltipEl.hidden = true;
      document.body.appendChild(tooltipEl);
    }
    if (!dialogEl || !dialogEl.isConnected) {
      dialogEl = app.querySelector('#home-dialog') || document.createElement('dialog');
      dialogEl.className = 'home-dialog';
      dialogEl.id = 'home-dialog';
      if (!dialogEl.isConnected) app.appendChild(dialogEl);
    }
  }

  function destroyEditor() {
    if (activeEditor) {
      try {
        activeEditor.destroy();
      } catch {}
      activeEditor = null;
    }
  }

  function cleanupInteractions() {
    if (unbindCharts) {
      unbindCharts();
      unbindCharts = null;
    }
    if (tooltipEl) tooltipEl.hidden = true;
  }

  async function apiGet(path, signal) {
    const res = await fetch(path, { signal, headers: { Accept: 'application/json' } });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `请求失败（${res.status}）`);
    return data;
  }

  function overviewSignature(data) {
    if (!data) return '';
    const { session: _s, ...rest } = data;
    try {
      return JSON.stringify(rest);
    } catch {
      return '';
    }
  }

  async function loadOverview({ signal, refresh = false } = {}) {
    if (!refresh) state.knowledgeDate = null;
    if (inFlight) {
      inFlight.abort();
      inFlight = null;
    }
    const localAbort = new AbortController();
    inFlight = localAbort;
    if (signal) {
      if (signal.aborted) localAbort.abort();
      else signal.addEventListener('abort', () => localAbort.abort(), { once: true });
    }
    const token = ++epoch;
    state.loading = true;
    state.error = '';
    const qs =
      state.mode === 'day'
        ? new URLSearchParams({ mode: 'day', date: state.date })
        : new URLSearchParams({ mode: 'summary', start: state.start, end: state.end });
    const cacheKey = 'home:overview:' + qs.toString();
    const cached = !refresh ? getMemoryCache(cacheKey) : null;
    let showedCached = false;
    if (cached?.data) {
      overview = cached.data;
      session = overview.session || session;
      state.selectedIndex = defaultSelectedIndex(overview.buckets || []);
      if (!state.editingReport) state.reportDraft = overview.report?.markdown || '';
      const sig = overviewSignature(overview);
      if (sig !== lastRenderSig) {
        lastRenderSig = sig;
        render();
      }
      showedCached = true;
    }
    if (refresh) qs.set('refresh', '1');
    try {
      const data = await apiGet('/api/home/overview?' + qs, localAbort.signal);
      if (token !== epoch || !isActive()) return;
      overview = data;
      setMemoryCache(cacheKey, { data });
      session = data.session || session;
      if (data.range.mode === 'day') {
        state.date = data.range.date;
      } else {
        state.start = data.range.start;
        state.end = data.range.end;
      }
      state.loading = false;
      const nextSig = overviewSignature(data);
      const changed = !showedCached || nextSig !== lastRenderSig;
      if (changed) {
        state.selectedIndex = defaultSelectedIndex(data.buckets || []);
        if (!state.editingReport) state.reportDraft = data.report?.markdown || '';
        lastRenderSig = nextSig;
        render();
      }
    } catch (error) {
      if (error.name === 'AbortError' || token !== epoch) return;
      state.loading = false;
      if (!showedCached) {
        state.error = error.message || '暂时无法加载工作主页数据';
        lastRenderSig = '';
        render();
      }
    } finally {
      if (inFlight === localAbort) inFlight = null;
    }
  }

  function renderHeader() {
    const today = overview?.range?.today || beijingTodayStr();
    const yesterday = addDaysStr(today, -1);
    const isDay = state.mode === 'day';
    const daySpan = !isDay && overview?.buckets?.length ? overview.buckets.length : 0;

    const dateControls = isDay
      ? `<div class="home-date-bar">
          <div class="home-date-group">
            <button type="button" class="home-date-step" data-home-act="prev-day" aria-label="前一天">‹</button>
            <input type="date" class="home-date-input" data-home-input="date" value="${e(state.date)}" max="${e(today)}" aria-label="选择日期">
            <button type="button" class="home-date-step" data-home-act="next-day" aria-label="后一天"${state.date >= today ? ' disabled' : ''}>›</button>
          </div>
          <button type="button" class="home-quick-pill${state.date === today ? ' is-active' : ''}" data-home-act="pick-day" data-val="${e(today)}">今天</button>
          <button type="button" class="home-quick-pill${state.date === yesterday ? ' is-active' : ''}" data-home-act="pick-day" data-val="${e(yesterday)}">昨天</button>
          ${overview?.range.asOfTime && state.tab !== 'report' ? `<span class="home-date-sep">数据截至北京时间 ${e(overview.range.asOfTime)}</span>` : ''}
        </div>`
      : `<div class="home-date-bar">
          <div class="home-date-group">
            <input type="date" class="home-date-input" data-home-input="start" value="${e(state.start)}" max="${e(today)}" aria-label="开始日期">
            <span class="home-date-sep">至</span>
            <input type="date" class="home-date-input" data-home-input="end" value="${e(state.end)}" max="${e(today)}" aria-label="结束日期">
          </div>
          <button type="button" class="home-quick-pill${daySpan === 7 && state.end === today ? ' is-active' : ''}" data-home-act="pick-preset" data-days="7">近 7 天</button>
          <button type="button" class="home-quick-pill${daySpan === 14 && state.end === today ? ' is-active' : ''}" data-home-act="pick-preset" data-days="14">近 14 天</button>
          <button type="button" class="home-quick-pill${daySpan === 30 && state.end === today ? ' is-active' : ''}" data-home-act="pick-preset" data-days="30">近 30 天</button>
        </div>`;

    const tab1Label = isDay ? '运营总览' : '周期运营总览';
    const tab2Label = isDay ? '工作日报' : '周期汇总';

    return `<header class="home-header">
      <div class="home-header-inner">
        <div class="home-title-row">
          <div class="home-title-left">
            <h1>工作主页</h1>
            <div class="home-segmented" role="group" aria-label="统计维度">
              <button type="button" data-home-act="mode" data-mode="day" aria-pressed="${isDay}">按天</button>
              <button type="button" data-home-act="mode" data-mode="summary" aria-pressed="${!isDay}">汇总</button>
            </div>
            ${dateControls}
          </div>
          <div class="home-actions">
            <button type="button" class="secondary" data-home-act="open-export">导出 Markdown</button>
            <button type="button" class="secondary" data-home-act="refresh">${icon('refresh')}<span>刷新</span></button>
          </div>
        </div>
        <div class="home-tabs" role="tablist" aria-label="工作主页视图">
          <button type="button" class="home-tab" role="tab" data-home-act="tab" data-tab="overview" aria-selected="${state.tab === 'overview'}">${tab1Label}</button>
          <button type="button" class="home-tab" role="tab" data-home-act="tab" data-tab="knowledge" aria-selected="${state.tab === 'knowledge'}">知识明细</button>
          <button type="button" class="home-tab" role="tab" data-home-act="tab" data-tab="report" aria-selected="${state.tab === 'report'}">${tab2Label}</button>
        </div>
      </div>
    </header>`;
  }

  function renderOverviewTab() {
    const t = overview.totals;
    const sh = overview.sourceHealth;
    const auto = overview.automation;
    const todos = overview.todos;
    const buckets = overview.buckets || [];
    const isDay = state.mode === 'day';
    const selIdx =
      state.selectedIndex >= 0 && state.selectedIndex < buckets.length ? state.selectedIndex : -1;
    const focusBucket = selIdx >= 0 ? buckets[selIdx] : null;

    const syncTag =
      sh.newVersionCount > 0 || sh.gapCount > 0
        ? `<span class="home-kpi-tag is-warn">新版 ${sh.newVersionCount} · 待补 ${sh.gapCount}</span>`
        : '<span class="home-kpi-tag is-ok">全库同步完整</span>';

    const todoTag =
      todos.counts.total > 0
        ? `<span class="home-kpi-tag is-warn">需处理</span>`
        : '<span class="home-kpi-tag is-ok">已清空</span>';

    const syncBreakdown = `文档 ${t.syncDoc} · 群聊 ${t.syncChat} · 会议 ${t.syncMeet}`;
    const todoBreakdown = `业务裁决 ${todos.counts.decision} · 待发布 ${todos.counts.publish} · 异常与待修订 ${todos.counts.system} · 名册 ${todos.counts.roster}`;

    const kpiHtml = `<section class="home-kpi-grid" aria-label="核心指标">
      <a class="home-kpi-card" href="#module=materials&view=collections">
        <div class="home-kpi-top"><span class="home-kpi-label">资料更新（共 ${sh.total} 份）</span><span class="home-kpi-arrow">资料中心 →</span></div>
        <div class="home-kpi-value-row"><span class="home-kpi-value">${t.syncTotal}</span><span class="home-kpi-unit">${isDay ? '份' : '份次'}</span>${syncTag}</div>
        <div class="home-kpi-sub">${e(syncBreakdown)}</div>
      </a>
      <a class="home-kpi-card" href="#module=agents&view=agents">
        <div class="home-kpi-top"><span class="home-kpi-label">执行任务 / 峰值并发</span><span class="home-kpi-arrow">Agent 管理 →</span></div>
        <div class="home-kpi-value-row"><span class="home-kpi-value">${t.runs}</span><span class="home-kpi-unit">次</span><span class="home-kpi-tag ${t.peakConcurrencyPct >= 85 ? 'is-warn' : 'is-info'}">峰值并发 ${t.peakConcurrency || 0}/${t.concurrencyLimit || auto.concurrencyLimit || 8}</span></div>
        <div class="home-kpi-sub">动用 ${t.agentInstances || 0} 个 Agent 实例 · ${t.activeAgents}/${t.totalAgents} 类角色活跃</div>
      </a>
      <a class="home-kpi-card" href="#module=agents&view=agents&agentTab=runs">
        <div class="home-kpi-top"><span class="home-kpi-label">Token 消耗</span><span class="home-kpi-arrow">执行记录 →</span></div>
        <div class="home-kpi-value-row"><span class="home-kpi-value">${e(formatTokensCompact(t.totalTokens))}</span><span class="home-kpi-tag is-info">缓存命中 ${t.cachePct}%</span></div>
        <div class="home-kpi-sub">非缓存输入+输出 ${e(formatTokensCompact(t.freshTokens))}</div>
      </a>
      <button type="button" class="home-kpi-card" data-home-act="scroll-todos">
        <div class="home-kpi-top"><span class="home-kpi-label">待我确认 To-Do</span><span class="home-kpi-arrow">下方查看 ↓</span></div>
        <div class="home-kpi-value-row"><span class="home-kpi-value">${todos.counts.total}</span><span class="home-kpi-unit">项</span>${todoTag}</div>
        <div class="home-kpi-sub">${e(todoBreakdown)}</div>
      </button>
    </section>`;

    const configBarHtml = `<section class="home-config-bar" aria-label="自动更新运行配置">
      <div class="home-config-items">
        <span class="home-config-item"><span class="home-dot ${auto.scheduleEnabled ? 'is-on' : 'is-idle'}"></span>定时更新 <strong>${e(auto.scheduleLabel)}</strong></span>
        <span class="home-config-item"><span class="home-dot ${auto.step2Enabled ? 'is-on' : 'is-idle'}"></span>更新后自动提炼 <strong>${auto.step2Enabled ? '开' : '关'}</strong></span>
        <span class="home-config-item"><span class="home-dot ${auto.deferPendingGaps ? 'is-on' : 'is-warn'}"></span>暂缓待补项 <strong>${auto.deferPendingGaps ? '开' : '关'}</strong></span>
        ${auto.adaptiveConcurrency ? `<span class="home-config-item"><span class="home-dot ${auto.adaptiveConcurrency.mode === 'full' ? 'is-on' : 'is-warn'}"></span>动态并发 <strong>${auto.adaptiveConcurrency.effective}/${auto.adaptiveConcurrency.ceiling} 路 · ${e(auto.adaptiveConcurrency.label || '正常全速')}</strong></span>` : ''}
        <span class="home-config-item"><span class="home-dot ${auto.autoPublishEnabled ? 'is-on' : 'is-idle'}"></span>普通自动发布 <strong>${auto.autoPublishEnabled ? '开' : '关'}</strong></span>
        <span class="home-config-item"><span class="home-dot ${auto.overviewAutoEnabled ? 'is-on' : 'is-idle'}"></span>综述自动更新 <strong>${auto.overviewAutoEnabled ? '开' : '关'}</strong></span>
        <span class="home-config-item"><span class="home-dot ${auto.orgBooks?.autoFollowCount > 0 ? 'is-on' : 'is-idle'}"></span>名册跟进 <strong>${auto.orgBooks?.autoFollowCount || 0}/${auto.orgBooks?.total || 0} 册</strong></span>
      </div>
      <a class="home-link-btn" href="#module=materials&view=collections">前往采集管理 →</a>
    </section>`;

    const concLimit = t.concurrencyLimit || auto.concurrencyLimit || 8;
    const focusTitle = focusBucket ? focusBucket.titleLabel : homeRangeLabel(overview);
    const focusSync = focusBucket
      ? `${focusBucket.syncTotal} 份`
      : `${t.syncTotal} ${isDay ? '份' : '份次'}`;
    const focusRuns = focusBucket
      ? `${focusBucket.runs} 次 · ${focusBucket.agentInstances || 0} Agent · 峰值并发 ${focusBucket.peakConcurrency || 0}/${concLimit}`
      : `${t.runs} 次 · ${t.agentInstances || 0} Agent · 峰值并发 ${t.peakConcurrency || 0}/${concLimit}`;
    const focusTokens = focusBucket
      ? `${formatTokensCompact(focusBucket.totalTokens)}（非缓存 ${formatTokensCompact(focusBucket.freshTokens)}）`
      : `${formatTokensCompact(t.totalTokens)}（非缓存 ${formatTokensCompact(t.freshTokens)}）`;

    const focusBarHtml = `<div class="home-focus-bar" data-focus-bar>
      <div class="home-focus-main">
        <span class="home-focus-title" data-focus-title>${e(focusTitle)}</span>
        <span class="home-focus-metric">资料更新 <b data-focus-sync>${e(focusSync)}</b></span>
        <span class="home-focus-metric">任务 <b data-focus-runs>${e(focusRuns)}</b></span>
        <span class="home-focus-metric">Token <b data-focus-tokens>${e(focusTokens)}</b></span>
      </div>
      <div class="home-focus-actions">
        <button type="button" class="home-link-btn" data-home-act="clear-focus" data-focus-clear${focusBucket ? '' : ' hidden'}>查看全部</button>
        ${!isDay ? `<button type="button" class="home-link-btn" data-home-act="drill-day" data-focus-drill data-drill-date="${e(focusBucket?.date || '')}"${focusBucket ? '' : ' hidden'}>切到当天看 24 小时 →</button>` : ''}
        <span data-focus-hint${focusBucket ? ' hidden' : ''}>悬停图表联动查看单时段，点击柱条可锁定焦点</span>
      </div>
    </div>`;

    const axisHint = isDay ? '按小时（00–23 时）' : `按天展示（共 ${buckets.length} 天）`;

    const chartsHtml = `<section class="home-chart-grid" aria-label="核心运营图表">
      <article class="home-chart-card">
        <div class="home-chart-head">
          <div>
            <h2 class="home-chart-title">更新文档与资料数</h2>
            <p class="home-chart-sub">${e(axisHint)} · 按资料类型堆叠</p>
          </div>
          <a class="home-link-btn" href="#module=materials&view=collections">资料中心 →</a>
        </div>
        <div class="home-chart-legend">
          <span class="home-legend-item"><span class="home-swatch c-ink"></span>文档</span>
          <span class="home-legend-item"><span class="home-swatch c-steel"></span>群聊</span>
          <span class="home-legend-item"><span class="home-swatch c-mist"></span>会议与其他</span>
        </div>
        <div class="home-svg-wrap">${renderUpdatesChart(buckets, state.mode, selIdx)}</div>
      </article>

      <article class="home-chart-card">
        <div class="home-chart-head">
          <div>
            <h2 class="home-chart-title">任务数 &amp; 峰值并发（上限 ${concLimit}）</h2>
            <p class="home-chart-sub">${e(axisHint)} · 柱：任务数 / 线：同时在跑 Agent 峰值</p>
          </div>
          <a class="home-link-btn" href="#module=agents&view=agents&agentTab=runs">执行记录 →</a>
        </div>
        <div class="home-chart-legend">
          <span class="home-legend-item"><span class="home-swatch c-steel"></span>执行任务数</span>
          <span class="home-legend-item"><span class="home-swatch is-line c-warn"></span>峰值并发（虚线为上限 ${concLimit}）</span>
        </div>
        <div class="home-svg-wrap">${renderTasksChart(buckets, state.mode, selIdx, concLimit)}</div>
      </article>

      <article class="home-chart-card">
        <div class="home-chart-head">
          <div>
            <h2 class="home-chart-title">Token 消耗 · 按 Agent 走势</h2>
            <p class="home-chart-sub">${e(axisHint)} · 看是谁在花 Token</p>
          </div>
          <a class="home-link-btn" href="#module=agents&view=agents&agentTab=runs">执行记录 →</a>
        </div>
        <div class="home-chart-legend">
          <span class="home-legend-item"><span class="home-swatch c-ink"></span>本体管理 Agent</span>
          <span class="home-legend-item"><span class="home-swatch c-steel"></span>独立审查员</span>
          <span class="home-legend-item"><span class="home-swatch c-warn"></span>统筹·轻量·其他</span>
        </div>
        <div class="home-svg-wrap">${renderTokenAgentChart(buckets, state.mode, selIdx)}</div>
      </article>

      <article class="home-chart-card">
        <div class="home-chart-head">
          <div>
            <h2 class="home-chart-title">非缓存真实消耗 vs 含缓存总量</h2>
            <p class="home-chart-sub">${e(axisHint)} · 剥离缓存看真实增量成本</p>
          </div>
          <a class="home-link-btn" href="#module=agents&view=agents&models=1">模型配置 →</a>
        </div>
        <div class="home-chart-legend">
          <span class="home-legend-item"><span class="home-swatch c-ink"></span>柱：非缓存输入+输出</span>
          <span class="home-legend-item"><span class="home-swatch is-line c-steel"></span>虚线：含缓存总量</span>
        </div>
        <div class="home-svg-wrap">${renderTokenCacheChart(buckets, state.mode, selIdx)}</div>
      </article>

      <article class="home-chart-card">
        <div class="home-chart-head">
          <div>
            <h2 class="home-chart-title">全库资料完整度与待补状态</h2>
            <p class="home-chart-sub">当前全库快照 · 悬停扇区或分类查看构成</p>
          </div>
          <a class="home-link-btn" href="#module=materials&view=library">查看资料库 →</a>
        </div>
        ${renderHealthPanel(sh)}
      </article>

      <article class="home-chart-card">
        <div class="home-chart-head">
          <div>
            <h2 class="home-chart-title">${isDay ? '当日' : '周期'} Agent 消耗排行</h2>
            <p class="home-chart-sub">工作台 ${t.totalAgents} 个独立 Agent · 悬停查看模型与次数</p>
          </div>
          <a class="home-link-btn" href="#module=agents&view=agents">Agent 管理 →</a>
        </div>
        ${renderAgentRankPanel(overview.agentsRank)}
      </article>
    </section>`;

    const todoRows = todos.items.length
      ? `<ul class="home-todo-list">${todos.items
          .map(
            item => `<li class="home-todo-item">
              <div class="home-todo-left">
                <span class="home-todo-tag${item.type === 'roster' ? ' is-roster' : ''}">${e(item.tag)}</span>
                <span class="home-todo-title" title="${e(item.title)}">${e(item.title)}</span>
                <span class="home-todo-target">${e(item.target)}</span>
              </div>
              <a class="home-link-btn" href="${e(item.route)}">去处理 →</a>
            </li>`
          )
          .join('')}</ul>`
      : '<p class="home-empty-hint">当前暂无待我确认事项。</p>';

    const todoHtml = `<section class="home-todo-panel" id="home-todos" aria-label="核心待确认事项">
      <div class="home-todo-head">
        <h2>核心待确认 To-Do <span class="home-kpi-tag ${todos.counts.total > 0 ? 'is-warn' : 'is-ok'}">${todos.counts.total} 项</span></h2>
        <a class="home-link-btn" href="#module=agents&view=agents&agentTab=runs&status=decision">全部待办 →</a>
      </div>
      ${todoRows}
    </section>`;

    const unavailableBanner = overview.dataUnavailable
      ? '<div class="home-banner" role="alert"><span>资料服务暂时不可连接，当前仅展示 Agent 与知识库侧统计。</span><button type="button" class="secondary" data-home-act="refresh">重试</button></div>'
      : '';

    return `${unavailableBanner}${kpiHtml}${renderKnowledge(overview)}${configBarHtml}${focusBarHtml}${chartsHtml}${todoHtml}`;
  }

  function renderReportTab() {
    const rep = overview.report || { key: '', saved: false, updatedAt: null, markdown: '' };
    const statusText = rep.saved
      ? `已保存自定义内容${rep.updatedAt ? ' · 更新于 ' + new Date(rep.updatedAt).toLocaleString('zh-CN', { hour12: false }) : ''}`
      : '根据当前时间段运营数据自动生成，可直接编辑保存';

    const toolbarActions = state.editingReport
      ? `<button type="button" class="secondary" data-home-act="cancel-report">取消</button>
         <button type="button" class="primary" data-home-act="save-report"${state.savingReport ? ' disabled' : ''}>${state.savingReport ? '保存中…' : '保存'}</button>`
      : `${rep.saved ? '<button type="button" class="secondary" data-home-act="reset-report">恢复自动生成</button>' : ''}
         <button type="button" class="secondary" data-home-act="copy-report">复制全文</button>
         <button type="button" class="primary" data-home-act="edit-report">编辑</button>`;

    const bodyHtml = state.editingReport
      ? '<div class="home-report-editor" data-home-md-editor></div>'
      : `<article class="reading-document home-report-reader">${renderReadingMarkdown(rep.markdown || '', { prefix: 'home-report' })}</article>`;

    return `<section class="home-report-card">
      <div class="home-report-toolbar">
        <span class="home-report-meta">${e(statusText)}</span>
        <div class="home-report-actions">${toolbarActions}</div>
      </div>
      ${bodyHtml}
    </section>`;
  }

  function render() {
    ensureChrome();
    cleanupInteractions();
    destroyEditor();

    let mainHtml = '';
    if (state.error) {
      mainHtml = `<div class="home-banner" role="alert"><span>${e(state.error)}</span><button type="button" class="secondary" data-home-act="refresh">重试</button></div>`;
    } else if (!overview) {
      mainHtml =
        '<div class="workspace-body" role="status" aria-busy="true">正在汇总工作台运营数据…</div>';
    } else {
      mainHtml =
        state.tab === 'overview'
          ? renderOverviewTab()
          : state.tab === 'knowledge'
            ? renderKnowledge(overview, true)
            : renderReportTab();
    }

    let pageHost = app.querySelector('[data-home-page]');
    if (!pageHost) {
      pageHost = document.createElement('div');
      pageHost.dataset.homePage = '';
      app.replaceChildren(pageHost, dialogEl);
    }
    pageHost.innerHTML = `${renderHeader()}<div class="home-body">${mainHtml}</div>`;

    shell.update({ module: 'home', section: 'home' }, '<span>工作主页</span>');

    if (overview && state.tab === 'overview') {
      bindKnowledge(pageHost, overview.knowledge, state);
      unbindCharts = bindHomeChartInteractions(pageHost, tooltipEl, overview, {
        getSelected: () => state.selectedIndex,
        onSelect: idx => {
          state.selectedIndex = idx;
        },
      });
    } else if (overview && state.tab === 'report' && state.editingReport) {
      const host = pageHost.querySelector('[data-home-md-editor]');
      if (host) {
        const renderEpoch = epoch;
        import('../core/markdown-editor.mjs')
          .then(({ mountMarkdownEditor }) => {
            if (renderEpoch !== epoch || !isActive() || !state.editingReport || !host.isConnected)
              return;
            activeEditor = mountMarkdownEditor(host, {
              value: state.reportDraft,
              label: state.mode === 'day' ? '工作日报正文' : '周期汇总正文',
              onChange: next => {
                state.reportDraft = next;
              },
            });
          })
          .catch(() => {
            if (host.isConnected) toast('编辑器加载失败，请重试');
          });
      }
    }
  }

  function openExportDialog() {
    ensureChrome();
    const md = state.editingReport ? state.reportDraft : overview?.report?.markdown || '';
    const title =
      state.mode === 'day'
        ? `导出工作日报（${state.date}）`
        : `导出周期汇总（${state.start} — ${state.end}）`;
    dialogEl.innerHTML = `<div class="home-dialog-head">
        <h2>${e(title)}</h2>
        <button type="button" class="icon-only" data-home-dialog="close" aria-label="关闭">${icon('close')}</button>
      </div>
      <div class="home-dialog-body">
        <pre class="home-export-pre">${e(md)}</pre>
      </div>
      <div class="home-dialog-foot">
        <button type="button" class="secondary" data-home-dialog="close">关闭</button>
        <button type="button" class="primary" data-home-dialog="copy-export">复制 Markdown</button>
      </div>`;
    trapDialogFocus(dialogEl, document.activeElement);
    dialogEl.showModal();
  }

  async function saveReport({ reset = false } = {}) {
    if (!overview?.report?.key || state.savingReport) return;
    state.savingReport = true;
    render();
    try {
      const res = await fetch('/api/home/report', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-luli-session': session,
        },
        body: JSON.stringify({
          key: overview.report.key,
          markdown: state.reportDraft,
          reset,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || '保存失败');
      state.savingReport = false;
      state.editingReport = false;
      toast(reset ? '已恢复自动生成内容' : '报告已保存');
      await loadOverview({ refresh: true });
    } catch (error) {
      state.savingReport = false;
      toast(error.message || '保存失败');
      render();
    }
  }

  async function copyText(text, successMsg) {
    try {
      await navigator.clipboard.writeText(text);
      toast(successMsg);
    } catch {
      toast('复制失败，请手动选中复制');
    }
  }

  app.addEventListener('click', event => {
    const dialogAct = event.target.closest?.('[data-home-dialog]');
    if (dialogAct) {
      const act = dialogAct.dataset.homeDialog;
      if (act === 'close') dialogEl?.close();
      if (act === 'copy-export') {
        const md = state.editingReport ? state.reportDraft : overview?.report?.markdown || '';
        copyText(md, 'Markdown 已复制到剪贴板');
      }
      if (!dialogAct.matches('a[href^="#"]')) return;
    }

    const navLink = event.target.closest?.('a[href^="#"]');
    if (navLink && !event.metaKey && !event.ctrlKey && !event.shiftKey && event.button === 0) {
      event.preventDefault();
      navigate(navLink.getAttribute('href'), { focus: true });
      return;
    }

    const btn = event.target.closest?.('[data-home-act]');
    if (!btn) return;
    const act = btn.dataset.homeAct;
    const today = overview?.range?.today || beijingTodayStr();

    if (act === 'mode') {
      const nextMode = btn.dataset.mode === 'summary' ? 'summary' : 'day';
      if (nextMode !== state.mode) {
        state.mode = nextMode;
        loadOverview();
      }
    } else if (act === 'prev-day') {
      state.date = addDaysStr(state.date, -1);
      loadOverview();
    } else if (act === 'next-day') {
      if (state.date < today) {
        state.date = addDaysStr(state.date, 1);
        loadOverview();
      }
    } else if (act === 'pick-day') {
      state.date = btn.dataset.val;
      loadOverview();
    } else if (act === 'pick-preset') {
      const days = Math.max(2, Number(btn.dataset.days) || 7);
      state.end = today;
      state.start = addDaysStr(today, -(days - 1));
      loadOverview();
    } else if (act === 'tab') {
      const nextTab = ['report', 'knowledge'].includes(btn.dataset.tab)
        ? btn.dataset.tab
        : 'overview';
      if (nextTab !== state.tab) {
        state.tab = nextTab;
        state.editingReport = false;
        render();
        app.querySelector('.home-tab[aria-selected="true"]')?.focus();
      }
    } else if (act === 'export-knowledge' && overview?.knowledge?.rows?.length) {
      exportKnowledge(overview.knowledge);
    } else if (act === 'clear-focus') {
      state.selectedIndex = -1;
      render();
    } else if (act === 'drill-day') {
      const target = btn.dataset.drillDate;
      if (target) {
        state.mode = 'day';
        state.date = target;
        loadOverview();
      }
    } else if (act === 'scroll-todos') {
      app.querySelector('#home-todos')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    } else if (act === 'open-export') {
      openExportDialog();
    } else if (act === 'refresh') {
      loadOverview({ refresh: true });
    } else if (act === 'edit-report') {
      state.editingReport = true;
      state.reportDraft = overview?.report?.markdown || '';
      render();
    } else if (act === 'cancel-report') {
      state.editingReport = false;
      state.reportDraft = overview?.report?.markdown || '';
      render();
    } else if (act === 'save-report') {
      saveReport({ reset: false });
    } else if (act === 'reset-report') {
      saveReport({ reset: true });
    } else if (act === 'copy-report') {
      copyText(overview?.report?.markdown || '', '报告全文已复制');
    }
  });

  app.addEventListener('change', event => {
    const input = event.target.closest?.('[data-home-input]');
    if (!input) return;
    const key = input.dataset.homeInput;
    const val = input.value;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(val)) return;
    if (key === 'date') {
      state.date = val;
      loadOverview();
    } else if (key === 'start') {
      state.start = val;
      if (state.start > state.end) state.end = state.start;
      loadOverview();
    } else if (key === 'end') {
      state.end = val;
      if (state.end < state.start) state.start = state.end;
      loadOverview();
    }
  });

  return {
    hasWarmData() {
      return Boolean(overview);
    },
    href() {
      return routeHash({ module: 'home', view: 'home' });
    },
    async activate({ signal } = {}) {
      await loadOverview({ signal });
    },
    deactivate() {
      epoch++;
      lastRenderSig = '';
      if (inFlight) {
        inFlight.abort();
        inFlight = null;
      }
      cleanupInteractions();
      destroyEditor();
      if (dialogEl?.open) dialogEl.close();
    },
    capture() {},
    hasLocation() {
      return false;
    },
    scroll() {
      return 0;
    },
    beforeLeave() {
      if (!state.editingReport) return true;
      if (state.reportDraft === (overview?.report?.markdown || '')) return true;
      return window.confirm('当前报告有尚未保存的修改，确定要离开吗？');
    },
  };
}
