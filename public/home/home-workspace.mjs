// Workbench Home module: daily (by-hour) & summary (by-day) operations dashboard + Markdown report.
import { escape as e, icon } from '../core/ui.mjs';
import { routeHash } from '../core/workbench-route.mjs';
import { renderReadingMarkdown } from '../core/reading-markdown.mjs';
import { mountMarkdownEditor } from '../core/markdown-editor.mjs';
import {
  formatTokensCompact,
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

function defaultSelectedIndex(buckets) {
  for (let i = buckets.length - 1; i >= 0; i--) {
    if (buckets[i].totalTokens > 0 || buckets[i].runs > 0 || buckets[i].syncTotal > 0) return i;
  }
  return Math.max(0, buckets.length - 1);
}

function toast(text) {
  const node = document.getElementById('toast');
  if (!node) return;
  node.textContent = text;
  node.classList.add('show');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => node.classList.remove('show'), 2600);
}

export function createHome({ app, shell, navigate, isActive }) {
  const today0 = beijingTodayStr();
  let state = {
    mode: 'day',
    date: today0,
    start: addDaysStr(today0, -6),
    end: today0,
    tab: 'overview',
    selectedIndex: -1,
    editingReport: false,
    reportDraft: '',
    savingReport: false,
    savingConfig: false,
    loading: false,
    error: '',
  };
  let overview = null;
  let session = '';
  let epoch = 0;
  let unbindCharts = null;
  let activeEditor = null;
  let tooltipEl = null;
  let dialogEl = null;

  function ensureChrome() {
    if (!tooltipEl || !tooltipEl.isConnected) {
      tooltipEl = document.createElement('div');
      tooltipEl.className = 'home-tooltip';
      tooltipEl.hidden = true;
      document.body.appendChild(tooltipEl);
    }
    if (!dialogEl || !dialogEl.isConnected) {
      dialogEl = document.createElement('dialog');
      dialogEl.className = 'home-dialog';
      dialogEl.id = 'home-dialog';
      app.appendChild(dialogEl);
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

  async function loadOverview({ signal } = {}) {
    const token = ++epoch;
    state.loading = true;
    state.error = '';
    const qs =
      state.mode === 'day'
        ? new URLSearchParams({ mode: 'day', date: state.date })
        : new URLSearchParams({ mode: 'summary', start: state.start, end: state.end });
    try {
      const data = await apiGet('/api/home/overview?' + qs, signal);
      if (token !== epoch || !isActive()) return;
      overview = data;
      session = data.session || session;
      state.date = data.range.date;
      state.start = data.range.start;
      state.end = data.range.end;
      state.selectedIndex = defaultSelectedIndex(data.buckets || []);
      state.loading = false;
      state.editingReport = false;
      state.reportDraft = data.report?.markdown || '';
      render();
    } catch (error) {
      if (error.name === 'AbortError' || token !== epoch) return;
      state.loading = false;
      state.error = error.message || '暂时无法加载工作主页数据';
      render();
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
            <button type="button" class="secondary" data-home-act="open-config">${icon('settings')}<span>自动更新配置</span></button>
            <button type="button" class="secondary" data-home-act="open-export">导出 Markdown</button>
            <button type="button" class="secondary" data-home-act="refresh">${icon('refresh')}<span>刷新</span></button>
          </div>
        </div>
        <div class="home-tabs" role="tablist" aria-label="工作主页视图">
          <button type="button" class="home-tab" role="tab" data-home-act="tab" data-tab="overview" aria-selected="${state.tab === 'overview'}">${tab1Label}</button>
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
    const selIdx = Math.max(0, Math.min(buckets.length - 1, state.selectedIndex));
    const focusBucket = buckets[selIdx] || {
      titleLabel: state.date,
      date: state.date,
      syncTotal: 0,
      runs: 0,
      activeAgents: 0,
      totalTokens: 0,
      freshTokens: 0,
    };

    const syncTag =
      sh.newVersionCount > 0 || sh.gapCount > 0
        ? `<span class="home-kpi-tag is-warn">新版 ${sh.newVersionCount} · 待补 ${sh.gapCount}</span>`
        : '<span class="home-kpi-tag is-ok">全库同步完整</span>';

    const todoTag =
      todos.counts.total > 0
        ? `<span class="home-kpi-tag is-warn">需处理</span>`
        : '<span class="home-kpi-tag is-ok">已清空</span>';

    const syncBreakdown = `文档 ${t.syncDoc} · 群聊 ${t.syncChat} · 会议 ${t.syncMeet}`;
    const todoBreakdown = `本体裁决 ${todos.counts.decision} · 待定向 ${todos.counts.partial} · 补证 ${todos.counts.evidence} · 名册 ${todos.counts.roster}`;

    const kpiHtml = `<section class="home-kpi-grid" aria-label="核心指标">
      <a class="home-kpi-card" href="#module=materials&view=collections">
        <div class="home-kpi-top"><span class="home-kpi-label">资料更新（共 ${sh.total} 份）</span><span class="home-kpi-arrow">资料中心 →</span></div>
        <div class="home-kpi-value-row"><span class="home-kpi-value">${t.syncTotal}</span><span class="home-kpi-unit">${isDay ? '份' : '份次'}</span>${syncTag}</div>
        <div class="home-kpi-sub">${e(syncBreakdown)}</div>
      </a>
      <a class="home-kpi-card" href="#module=agents&view=agents">
        <div class="home-kpi-top"><span class="home-kpi-label">执行任务 / 活跃 Agent</span><span class="home-kpi-arrow">Agent 管理 →</span></div>
        <div class="home-kpi-value-row"><span class="home-kpi-value">${t.runs}</span><span class="home-kpi-unit">次 · ${t.activeAgents}/${t.totalAgents} 活跃</span></div>
        <div class="home-kpi-sub">${e(auto.primaryOntologyName)} · 当前版本 G${auto.generation || 0}</div>
      </a>
      <a class="home-kpi-card" href="#module=agents&view=agents">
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
        <span class="home-config-item"><span class="home-dot ${auto.autoPublishEnabled ? 'is-on' : 'is-idle'}"></span>普通自动发布 <strong>${auto.autoPublishEnabled ? '开' : '关'}</strong></span>
        <span class="home-config-item"><span class="home-dot ${auto.overviewAutoEnabled ? 'is-on' : 'is-idle'}"></span>综述自动更新 <strong>${auto.overviewAutoEnabled ? '开' : '关'}</strong></span>
        <span class="home-config-item"><span class="home-dot ${auto.orgBooks?.autoFollowCount > 0 ? 'is-on' : 'is-idle'}"></span>名册跟进 <strong>${auto.orgBooks?.autoFollowCount || 0}/${auto.orgBooks?.total || 0} 册</strong></span>
      </div>
      <button type="button" class="home-link-btn" data-home-act="open-config">调整配置 →</button>
    </section>`;

    const focusBarHtml = `<div class="home-focus-bar" data-focus-bar>
      <div class="home-focus-main">
        <span class="home-focus-title" data-focus-title>${e(focusBucket.titleLabel)}</span>
        <span class="home-focus-metric">资料更新 <b data-focus-sync>${focusBucket.syncTotal} 份</b></span>
        <span class="home-focus-metric">任务 <b data-focus-runs>${focusBucket.runs} 次 · ${focusBucket.activeAgents}/${t.totalAgents} 活跃</b></span>
        <span class="home-focus-metric">Token <b data-focus-tokens>${e(formatTokensCompact(focusBucket.totalTokens))}（非缓存 ${e(formatTokensCompact(focusBucket.freshTokens))}）</b></span>
      </div>
      <div class="home-focus-actions">
        ${!isDay ? `<button type="button" class="home-link-btn" data-home-act="drill-day" data-focus-drill data-drill-date="${e(focusBucket.date)}">切到当天看 24 小时 →</button>` : '<span>悬停图表联动对比，点击可锁定某小时</span>'}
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
            <h2 class="home-chart-title">任务数 &amp; 活跃 Agent</h2>
            <p class="home-chart-sub">${e(axisHint)} · 柱：执行次数 / 线：活跃 Agent 数</p>
          </div>
          <a class="home-link-btn" href="#module=agents&view=agents">执行记录 →</a>
        </div>
        <div class="home-chart-legend">
          <span class="home-legend-item"><span class="home-swatch c-steel"></span>执行任务数</span>
          <span class="home-legend-item"><span class="home-swatch is-line c-warn"></span>活跃 Agent（共 ${t.totalAgents} 个）</span>
        </div>
        <div class="home-svg-wrap">${renderTasksChart(buckets, state.mode, selIdx, t.totalAgents)}</div>
      </article>

      <article class="home-chart-card">
        <div class="home-chart-head">
          <div>
            <h2 class="home-chart-title">Token 消耗 · 按 Agent 走势</h2>
            <p class="home-chart-sub">${e(axisHint)} · 看是谁在花 Token</p>
          </div>
          <a class="home-link-btn" href="#module=agents&view=agents">执行记录 →</a>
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
          <a class="home-link-btn" href="#module=agents&view=agents">模型配置 →</a>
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
        <a class="home-link-btn" href="#module=agents&view=agents">全部待办 →</a>
      </div>
      ${todoRows}
    </section>`;

    const unavailableBanner = overview.dataUnavailable
      ? '<div class="home-banner" role="alert"><span>资料服务暂时不可连接，当前仅展示 Agent 与知识库侧统计。</span><button type="button" class="secondary" data-home-act="refresh">重试</button></div>'
      : '';

    return `${unavailableBanner}${kpiHtml}${configBarHtml}${focusBarHtml}${chartsHtml}${todoHtml}`;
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
      mainHtml = state.tab === 'overview' ? renderOverviewTab() : renderReportTab();
    }

    let pageHost = app.querySelector('[data-home-page]');
    if (!pageHost) {
      pageHost = document.createElement('div');
      pageHost.dataset.homePage = '';
      app.prepend(pageHost);
    }
    pageHost.innerHTML = `${renderHeader()}<div class="home-body">${mainHtml}</div>`;

    shell.update({ module: 'home', section: 'home' }, '<span>工作主页</span>');

    if (overview && state.tab === 'overview') {
      unbindCharts = bindHomeChartInteractions(pageHost, tooltipEl, overview, {
        getSelected: () => state.selectedIndex,
        onSelect: idx => {
          state.selectedIndex = idx;
        },
      });
    } else if (overview && state.tab === 'report' && state.editingReport) {
      const host = pageHost.querySelector('[data-home-md-editor]');
      if (host) {
        activeEditor = mountMarkdownEditor(host, {
          value: state.reportDraft,
          label: state.mode === 'day' ? '工作日报正文' : '周期汇总正文',
          onChange: next => {
            state.reportDraft = next;
          },
        });
      }
    }
  }

  async function openConfigDialog() {
    ensureChrome();
    let sync = overview?.automation?.syncSettings;
    try {
      sync = await apiGet('/materials/api/sync-settings');
    } catch {}
    const global = sync?.schedule?.global || {
      enabled: false,
      days: [1, 2, 3, 4, 5],
      time: '08:00',
      catchUpMissedDay: true,
    };
    const follow = sync?.ontologyFollowUp || {
      enabled: false,
      ontologyId: overview?.automation?.step2OntologyId || '',
      concurrencyMode: 'auto',
      deferPendingGaps: true,
      updateOverview: false,
      guardOversized: true,
      maxAutoBlocks: 800,
      maxAutoImages: 30,
    };
    const ontologies = overview?.automation?.ontologies || [];
    const freqMode = !global.enabled ? 'manual' : global.days?.length === 7 ? 'daily' : 'workdays';

    dialogEl.innerHTML = `<form data-home-config-form>
      <div class="home-dialog-head">
        <h2>自动更新与提炼配置</h2>
        <button type="button" class="icon-only" data-home-dialog="close" aria-label="关闭">${icon('close')}</button>
      </div>
      <div class="home-dialog-body">
        <div class="home-form-section">
          <h3>资料定时更新</h3>
          <div class="home-form-row">
            <label class="field"><span>执行频率</span>
              <select name="frequency">
                <option value="workdays"${freqMode === 'workdays' ? ' selected' : ''}>工作日每天</option>
                <option value="daily"${freqMode === 'daily' ? ' selected' : ''}>每天</option>
                <option value="manual"${freqMode === 'manual' ? ' selected' : ''}>仅手动</option>
              </select>
            </label>
            <label class="field"><span>北京时间</span>
              <input type="time" name="time" value="${e(global.time || '08:00')}">
            </label>
          </div>
          <label class="checkbox"><input type="checkbox" name="catchUp"${global.catchUpMissedDay ? ' checked' : ''}><span>错过执行时间时，当天恢复后补跑一次</span></label>
        </div>

        <div class="home-form-section">
          <h3>更新后自动提炼到本体</h3>
          <label class="checkbox"><input type="checkbox" name="followEnabled"${follow.enabled ? ' checked' : ''}><span>资料采集验收完成后自动触发知识提炼</span></label>
          <div class="home-form-row">
            <label class="field"><span>目标本体</span>
              <select name="followOntology">
                ${ontologies.map(o => `<option value="${e(o.id)}"${o.id === follow.ontologyId ? ' selected' : ''}>${e(o.name)}</option>`).join('')}
              </select>
            </label>
            <label class="field"><span>调度并发</span>
              <select name="concurrencyMode">
                <option value="auto"${follow.concurrencyMode !== 'single' ? ' selected' : ''}>按需并发</option>
                <option value="single"${follow.concurrencyMode === 'single' ? ' selected' : ''}>单一队列</option>
              </select>
            </label>
          </div>
          <label class="checkbox"><input type="checkbox" name="deferPendingGaps"${follow.deferPendingGaps !== false ? ' checked' : ''}><span>存在待补项的资料暂缓自动提炼</span></label>
          <label class="checkbox"><input type="checkbox" name="updateOverview"${follow.updateOverview ? ' checked' : ''}><span>本批整理并发布完成后，自动更新业务综述</span></label>
        </div>
        <p class="home-empty-hint">如需按文档/群聊/会议单独设置计划，可前往 <a class="home-link-btn" href="#module=materials&view=collections" data-home-dialog="close">采集管理 →</a></p>
      </div>
      <div class="home-dialog-foot">
        <button type="button" class="secondary" data-home-dialog="close">取消</button>
        <button type="submit" class="primary" data-home-config-submit>保存配置</button>
      </div>
    </form>`;
    dialogEl.dataset.syncVersion = String(sync?.version ?? '');
    dialogEl.showModal();
  }

  async function submitConfigForm(form) {
    if (state.savingConfig) return;
    state.savingConfig = true;
    const submitBtn = form.querySelector('[data-home-config-submit]');
    if (submitBtn) submitBtn.disabled = true;
    try {
      const current = await apiGet('/materials/api/sync-settings');
      const { session: dataSession } = await apiGet('/materials/api/session');
      const fd = new FormData(form);
      const freq = fd.get('frequency');
      const time = String(fd.get('time') || '08:00');
      const globalPlan =
        freq === 'manual'
          ? { enabled: false, days: [], catchUpMissedDay: fd.has('catchUp') }
          : {
              enabled: true,
              days: freq === 'daily' ? [0, 1, 2, 3, 4, 5, 6] : [1, 2, 3, 4, 5],
              time,
              catchUpMissedDay: fd.has('catchUp'),
            };
      const priorFollow = current.ontologyFollowUp || {};
      const payload = {
        version: current.version,
        schedule: { global: globalPlan },
        ontologyFollowUp: {
          ...priorFollow,
          enabled: fd.has('followEnabled'),
          ontologyId: String(fd.get('followOntology') || priorFollow.ontologyId || ''),
          concurrencyMode: fd.get('concurrencyMode') === 'single' ? 'single' : 'auto',
          deferPendingGaps: fd.has('deferPendingGaps'),
          updateOverview: fd.has('updateOverview'),
        },
      };
      const res = await fetch('/materials/api/sync-settings', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-luli-data-session': dataSession,
        },
        body: JSON.stringify(payload),
      });
      const result = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(result.error || '配置保存失败');
      dialogEl.close();
      toast('自动更新配置已保存');
      await loadOverview();
    } catch (error) {
      toast(error.message || '保存配置失败');
    } finally {
      state.savingConfig = false;
      if (submitBtn) submitBtn.disabled = false;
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
      await loadOverview();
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
      const nextTab = btn.dataset.tab === 'report' ? 'report' : 'overview';
      if (nextTab !== state.tab) {
        state.tab = nextTab;
        state.editingReport = false;
        render();
      }
    } else if (act === 'drill-day') {
      const target = btn.dataset.drillDate;
      if (target) {
        state.mode = 'day';
        state.date = target;
        loadOverview();
      }
    } else if (act === 'scroll-todos') {
      app.querySelector('#home-todos')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    } else if (act === 'open-config') {
      openConfigDialog();
    } else if (act === 'open-export') {
      openExportDialog();
    } else if (act === 'refresh') {
      loadOverview();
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

  app.addEventListener('submit', event => {
    const form = event.target.closest?.('[data-home-config-form]');
    if (!form) return;
    event.preventDefault();
    submitConfigForm(form);
  });

  return {
    href() {
      return routeHash({ module: 'home', view: 'home' });
    },
    async activate({ signal } = {}) {
      await loadOverview({ signal });
    },
    deactivate() {
      epoch++;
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
