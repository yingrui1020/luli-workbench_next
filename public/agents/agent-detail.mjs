import { escape as e, button as b, icon, field, trapDialogFocus } from '../core/ui.mjs';
import {
  modelRoles,
  modelFields,
  pairText,
  pairSupported,
  sourceText,
} from './agent-model-settings.mjs';

const sections = {
  identity: '职责与目标',
  instructions: '工作要求',
  scope: '权限范围',
  models: '模型配置',
};
const check = (name, value, label, checked) =>
  `<label class="checkbox"><input type="checkbox" name="${name}" value="${e(value)}" ${checked ? 'checked' : ''}>${e(label)}</label>`;
export function createAgentDetailController({ api, models, onSaved, onTask, toast }) {
  const drawer = document.createElement('dialog');
  drawer.id = 'agent-detail-drawer';
  drawer.className = 'agent-detail-drawer';
  drawer.setAttribute('aria-labelledby', 'agent-detail-title');
  document.body.append(drawer);
  let config = null,
    sources = [],
    editing = '',
    drafts = {},
    error = '',
    busy = false,
    loading = false,
    lastFocus = null,
    returnTo = null,
    serial = 0;
  const key = () => `luli:agent-detail:${config.id}`;
  function remember() {
    if (config)
      try {
        sessionStorage.setItem(key(), JSON.stringify(drafts));
      } catch {}
  }
  function close({ returnBack = true } = {}) {
    if (busy) return;
    serial++;
    remember();
    drawer.close();
    const callback = returnTo;
    returnTo = null;
    if (returnBack && callback) {
      callback();
      return;
    }
    if (lastFocus?.isConnected && lastFocus !== document.body && lastFocus.getClientRects().length)
      lastFocus.focus();
    else document.querySelector('[data-action="agent-detail"]')?.focus();
  }
  function currentDraft(section) {
    if (drafts[section]) return drafts[section];
    const values =
      section === 'identity'
        ? { name: config.name, goal: config.goal }
        : section === 'instructions'
          ? { instructions: config.instructions }
          : section === 'scope'
            ? { scope: { sourceIds: [...config.scope.sourceIds] }, enabled: config.enabled }
            : {
                modelOverrides: structuredClone(config.modelOverrides),
                defaults: structuredClone(models.state.snapshot.defaults),
              };
    return (drafts[section] = { version: config.version, values });
  }
  function modelEditor(draft) {
    const { modelOverrides: overrides, defaults } = draft.values;
    return `${models.state.catalogError ? `<p class="form-error">${e(models.state.catalogError)}</p>` : ''}${Object.entries(
      modelRoles
    )
      .map(
        ([role, label]) =>
          `<fieldset class="agent-model-override"><legend>${label}</legend><div class="agent-model-modes">${[
            ['inherit', '继承统一默认'],
            ['custom', '单独设置'],
          ]
            .map(
              ([value, title]) =>
                `<label class="checkbox"><input id="agent-mode-${role}-${value}" type="radio" name="mode-${role}" value="${value}" data-model-mode="${role}" ${!!overrides[role] === (value === 'custom') ? 'checked' : ''}>${title}</label>`
            )
            .join(
              ''
            )}</div>${overrides[role] ? modelFields(role, overrides[role], models.state.catalog, { override: true, disabled: !models.state.catalog }) : `<p class="small muted">${e(pairText(defaults[role]))} · 随默认值更新</p>`}</fieldset>`
      )
      .join('')}<div class="agent-model-preview"><h3>保存后采用</h3>${Object.entries(modelRoles)
      .map(
        ([role, label]) =>
          `<p><span>${label}</span><span>${e(pairText(overrides[role] || defaults[role]))} · ${overrides[role] ? '单独设置' : '继承默认'}</span></p>`
      )
      .join('')}</div>${b('全部恢复继承', 'agent-detail-inherit', '', 'inline-action')}`;
  }
  function editor(section) {
    const draft = currentDraft(section),
      v = draft.values;
    const content =
      section === 'identity'
        ? field('名称', 'name', v.name, { required: true }) +
          field('目标', 'goal', v.goal, { required: true, textarea: true })
        : section === 'instructions'
          ? field('工作要求与上下文', 'instructions', v.instructions, {
              required: true,
              textarea: true,
            })
          : section === 'scope'
            ? `<details ${v.scope.sourceIds.length ? 'open' : ''}><summary>限定资料范围（${v.scope.sourceIds.length ? `${v.scope.sourceIds.length} 份` : '不额外限制'}）</summary><p class="small muted">勾选后，任务只能使用这些资料。全部留空时，每次发起任务时选择所需资料。</p><div class="agent-source-options">${sources.map(s => check('sourceIds', s.id, s.title, v.scope.sourceIds.includes(s.id))).join('') || '<p class="muted">尚无已关联资料</p>'}</div></details><fieldset class="agent-fieldset"><legend>执行方式</legend>${check('enabled', 'on', '允许手动启动本体管理 Agent', v.enabled)}<p class="small muted">自动更新保持关闭。执行与审查使用独立 Codex 会话；审查只给结论，发布由用户决定。实际模型与强度以每次运行记录为准。</p></fieldset>`
            : modelEditor(draft);
    const valid =
      section !== 'models' ||
      Object.keys(modelRoles).every(role =>
        pairSupported(models.state.catalog, v.modelOverrides[role] || v.defaults[role])
      );
    return `<form data-agent-section="${section}"><fieldset class="agent-edit-fields" ${busy ? 'disabled' : ''}>${content}</fieldset>${error ? `<p class="form-error" role="alert">${e(error)}</p>${b('放弃本项草稿并重新读取', 'agent-detail-reload', '', 'inline-action')}` : ''}<div class="agent-section-actions">${b('取消', 'agent-detail-cancel', busy ? 'disabled' : '')}<button type="submit" class="primary" ${busy || !valid ? 'disabled' : ''}>${busy ? '正在保存…' : '保存设置'}</button></div><p class="small muted">保存后用于新任务，正在执行的任务继续使用原配置。</p></form>`;
  }
  function description(section) {
    if (section === 'identity')
      return `<p class="prose">${e(config.goal)}</p><p class="small muted">形成候选 → 独立审查 → 用户确认发布；综述单独整理</p>`;
    if (section === 'instructions') return `<p class="prose">${e(config.instructions)}</p>`;
    if (section === 'scope')
      return `<dl class="agent-detail-values"><dt>限定资料范围</dt><dd>${config.scope.sourceIds.length ? `${config.scope.sourceIds.length} 份已指定资料` : '不额外限制'}</dd><dt>执行方式</dt><dd>${config.enabled ? '允许手动运行' : '已停用'} · 自动更新关闭</dd></dl>`;
    return `<div class="agent-detail-models">${Object.entries(modelRoles)
      .map(
        ([role, label]) =>
          `<div><span>${label}</span><strong>${e(pairText(config.modelConfiguration[role]))}</strong><small>${sourceText(config.modelConfiguration[role])}</small></div>`
      )
      .join('')}</div><p class="small muted">保存后只影响这个 Agent 的新任务。</p>`;
  }
  function draw() {
    if (!drawer.open) return;
    const active = drawer.contains(document.activeElement) ? document.activeElement : null,
      focus = active?.id
        ? '#' + CSS.escape(active.id)
        : active?.dataset.action
          ? `[data-action="${active.dataset.action}"]`
          : active?.name
            ? `[name="${CSS.escape(active.name)}"]`
            : '',
      focusIndex = focus ? [...drawer.querySelectorAll(focus)].indexOf(active) : 0,
      scroll = drawer.querySelector('.agent-drawer-body')?.scrollTop || 0;
    drawer.innerHTML = `<header class="modal-head"><div><h2 id="agent-detail-title">${e(config?.name || 'Agent 详情')}</h2><p class="small muted">职责、工作要求与配置</p></div>${b(icon('close'), 'agent-detail-close', `aria-label="关闭 Agent 详情" ${busy ? 'disabled' : ''}`, 'icon-only')}</header><div class="agent-drawer-body">${
      loading
        ? '<p role="status" class="section">正在读取 Agent 配置…</p>'
        : config
          ? Object.entries(sections)
              .map(
                ([id, title]) =>
                  `<section class="agent-detail-section" id="agent-detail-${id}"><div class="agent-section-heading"><h3 id="agent-detail-${id}-title" tabindex="-1">${title}</h3>${editing === id ? '' : b(drafts[id] ? '继续编辑' : '编辑', 'agent-detail-edit', `data-section="${id}" ${busy || (id === 'models' && !models.state.snapshot) ? 'disabled' : ''}`, 'inline-action')}</div>${editing === id ? editor(id) : description(id)}</section>`
              )
              .join('') +
            `<details class="agent-detail-section"><summary>数据恢复</summary><p>本体重置前自动保存本机备份；业务知识可在修改记录中恢复。</p>${b('立即备份', 'agent-detail-backup', busy ? 'disabled' : '')}</details>`
          : `<p class="form-error" role="alert">${e(error)}</p>${b('重新读取', 'agent-detail-reload')}`
    }</div><footer class="agent-dialog-footer"><span class="small muted">${Object.keys(drafts).length ? '未保存的修改已保留在当前浏览器' : '配置保存后用于新任务'}</span>${b('关闭', 'agent-detail-close', busy ? 'disabled' : '')}${b('发起任务', 'agent-detail-task', busy || !config?.enabled || loading ? 'disabled' : '', 'primary')}</footer>`;
    const body = drawer.querySelector('.agent-drawer-body');
    body.scrollTop = scroll;
    if (focus) drawer.querySelectorAll(focus)[focusIndex]?.focus({ preventScroll: true });
  }
  async function read() {
    const version = ++serial;
    loading = true;
    draw();
    try {
      const data = await api('/api/agent');
      if (version !== serial) return false;
      config = data.definition;
      sources = [...new Map(data.sources.map(s => [s.id, s])).values()];
      error = '';
      models.ensure().then(() => {
        if (version === serial) draw();
      });
      return true;
    } catch (err) {
      if (version === serial) error = err.message;
      return false;
    } finally {
      if (version === serial) {
        loading = false;
        draw();
      }
    }
  }
  async function open(id, { section = '', onClose = null } = {}) {
    lastFocus = document.activeElement;
    returnTo = onClose;
    editing = '';
    config = null;
    drafts = {};
    error = '';
    loading = true;
    drawer.showModal();
    draw();
    if (!(await read()) || !drawer.open) return;
    if (id && config.id !== id) {
      config = null;
      error = 'Agent 不存在';
      draw();
      return;
    }
    try {
      drafts = JSON.parse(sessionStorage.getItem(key()) || '{}');
    } catch {
      drafts = {};
    }
    draw();
    if (section) {
      const target = drawer.querySelector('#agent-detail-' + section);
      target?.scrollIntoView({ block: 'start' });
      target?.querySelector('h3')?.focus({ preventScroll: true });
    } else drawer.querySelector('[data-action="agent-detail-close"]')?.focus();
  }
  drawer.addEventListener('keydown', event => trapDialogFocus(drawer, event));
  drawer.addEventListener('cancel', event => {
    event.preventDefault();
    close();
  });
  drawer.addEventListener('input', event => {
    if (!editing || busy) return;
    const node = event.target,
      v = currentDraft(editing).values;
    if (['name', 'goal', 'instructions'].includes(node.name)) v[node.name] = node.value;
    remember();
  });
  drawer.addEventListener('change', event => {
    if (!editing || busy) return;
    const node = event.target,
      v = currentDraft(editing).values;
    if (editing === 'scope') {
      if (node.name === 'enabled') v.enabled = node.checked;
      else if (node.name === 'sourceIds')
        v.scope.sourceIds = [...drawer.querySelectorAll('input[name="sourceIds"]:checked')].map(
          n => n.value
        );
    }
    if (node.dataset.modelMode) {
      v.modelOverrides[node.dataset.modelMode] =
        node.value === 'custom'
          ? {
              model: v.defaults[node.dataset.modelMode].model,
              effort: v.defaults[node.dataset.modelMode].effort,
            }
          : null;
      draw();
    }
    if (node.dataset.modelRole) {
      const pair = v.modelOverrides[node.dataset.modelRole];
      pair[node.dataset.modelField] = node.value;
      if (node.dataset.modelField === 'model' && !pairSupported(models.state.catalog, pair))
        pair.effort = '';
      draw();
    }
    remember();
  });
  drawer.addEventListener('click', async event => {
    event.stopPropagation();
    const node = event.target.closest('[data-action]');
    if (!node || busy) return;
    const action = node.dataset.action;
    try {
      if (action === 'agent-detail-close') {
        close();
        return;
      }
      if (action === 'agent-detail-edit') {
        editing = node.dataset.section;
        error = '';
        currentDraft(editing);
        draw();
        drawer
          .querySelector(
            `[data-agent-section="${editing}"] input,[data-agent-section="${editing}"] textarea`
          )
          ?.focus();
        return;
      }
      if (action === 'agent-detail-cancel') {
        const section = editing;
        delete drafts[editing];
        editing = '';
        error = '';
        remember();
        draw();
        drawer
          .querySelector(`[data-action="agent-detail-edit"][data-section="${section}"]`)
          ?.focus();
        return;
      }
      if (action === 'agent-detail-reload') {
        const prior = editing;
        if (prior === 'models') await models.ensure({ refresh: true });
        if (await read()) {
          delete drafts[prior];
          if (prior) currentDraft(prior);
          remember();
          draw();
          drawer
            .querySelector(
              `[data-agent-section="${prior}"] input,[data-agent-section="${prior}"] textarea`
            )
            ?.focus();
        }
        return;
      }
      if (action === 'agent-detail-inherit') {
        currentDraft('models').values.modelOverrides = { execute: null, review: null };
        remember();
        draw();
        return;
      }
      if (action === 'agent-detail-task') {
        close({ returnBack: false });
        await onTask();
        return;
      }
      if (action === 'agent-detail-backup') {
        busy = true;
        draw();
        await api('/api/backups', {});
        toast('本机备份已保存');
        busy = false;
        draw();
      }
    } catch (err) {
      error = err.message;
      busy = false;
      toast(error);
      draw();
    }
  });
  drawer.addEventListener('submit', async event => {
    event.preventDefault();
    if (!editing || busy) return;
    busy = true;
    error = '';
    remember();
    draw();
    const section = editing,
      draft = currentDraft(section),
      v = draft.values;
    try {
      if (section === 'models') {
        const snapshot = await api('/api/agent/models/overrides', {
          agentId: config.id,
          expectedVersion: draft.version,
          expectedDefaultsVersion: v.defaults.version,
          modelOverrides: v.modelOverrides,
        });
        models.accept(snapshot);
        config = snapshot.agents.find(a => a.id === config.id);
      } else {
        config = await api('/api/agent/config', { expectedVersion: draft.version, ...v });
        models.ensure();
      }
      delete drafts[section];
      editing = '';
      remember();
      onSaved(config);
      toast('Agent 设置已保存，将用于新任务');
    } catch (err) {
      error = err.message;
    } finally {
      busy = false;
      draw();
      if (error) {
        const alert = drawer.querySelector('.form-error');
        alert?.setAttribute('tabindex', '-1');
        alert?.focus();
      } else
        drawer
          .querySelector(`[data-action="agent-detail-edit"][data-section="${section}"]`)
          ?.focus();
    }
  });
  return { open, close };
}
