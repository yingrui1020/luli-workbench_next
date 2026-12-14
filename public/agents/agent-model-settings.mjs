import {
  escape as e,
  button as b,
  icon,
  date,
  field,
  isComposingKey,
  trapDialogFocus,
} from '../core/ui.mjs';
import { agentIcons, agentIdentity, readAgentDirectory } from '../materials/material-sync-ui.mjs';

const iconChoices = [
  { key: 'commander', label: '统筹' },
  { key: 'robot', label: '提炼' },
  { key: 'check', label: '核对' },
  { key: 'shield', label: '审查' },
  { key: 'org', label: '组织' },
  { key: 'project', label: '项目' },
];

export const modelModes = {
  default_execute: '继承执行默认',
  default_review: '继承审查默认',
  override: '单独配置',
};

export function effectiveAgentModel(agent, defaults) {
  const role = agent.modelMode === 'default_review' ? 'review' : 'execute';
  return (
    agent.effectiveModel ||
    (agent.modelMode !== 'override' && defaults?.[role]) ||
    agent.modelConfiguration?.execute ||
    agent
  );
}

export const modelRoles = { execute: '任务执行', review: '独立审查' };
const pairs = value =>
  Object.fromEntries(
    Object.keys(modelRoles).map(role => [
      role,
      { model: value?.[role]?.model || '', effort: value?.[role]?.effort || '' },
    ])
  );
export const pairText = value => `${value?.model || '未指定'} · ${value?.effort || '未指定'}`;
export const sourceText = value => (value?.source === 'override' ? '单独设置' : '继承统一默认');
const options = (values, current) =>
  values
    .map(
      value =>
        `<option value="${e(value)}" ${value === current ? 'selected' : ''}>${e(value)}</option>`
    )
    .join('');
const modelOptionLabel = item => (item?.name && item.name !== item.id ? item.name : item.id);
function modelSelectOptions(models = [], current = '') {
  const list = Array.isArray(models) ? models : [];
  const groups = new Map();
  for (const item of list) {
    const group = item?.providerLabel || '';
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(item);
  }
  const renderItem = item =>
    `<option value="${e(item.id)}" ${item.id === current ? 'selected' : ''}>${e(modelOptionLabel(item))}</option>`;
  if (groups.size > 1) {
    return [...groups.entries()]
      .map(
        ([label, items]) =>
          `<optgroup label="${e(label || '默认来源')}">${items.map(renderItem).join('')}</optgroup>`
      )
      .join('');
  }
  return list.map(renderItem).join('');
}
export const pairSupported = (catalog, value) =>
  !!catalog?.models?.some(
    model => model.id === value?.model && model.efforts.includes(value?.effort)
  );
export function modelFields(role, value, catalog, { override = false, disabled = false } = {}) {
  const model = catalog?.models?.find(item => item.id === value.model),
    prefix = override ? 'override' : 'default',
    label = modelRoles[role] + (override ? '单独设置' : '');
  const unavailable = !model
    ? `<option value="${e(value.model)}" selected>${e(value.model)}（${catalog ? '当前不可用' : '尚未验证'}）</option>`
    : '';
  return `<div class="agent-model-fields"><label class="field"><span>模型</span><select id="${prefix}-${role}-model" aria-label="${label}模型" data-model-role="${role}" data-model-field="model" ${disabled ? 'disabled' : ''}>${unavailable}${modelSelectOptions(catalog?.models || [], value.model)}</select></label><label class="field"><span>推理强度</span><select id="${prefix}-${role}-effort" aria-label="${label}推理强度" data-model-role="${role}" data-model-field="effort" ${disabled ? 'disabled' : ''}>${!model?.efforts.includes(value.effort) ? `<option value="${e(value.effort)}" selected>${value.effort ? e(value.effort) + '（尚未验证或不支持）' : '请选择'}</option>` : ''}${options(model?.efforts || [], value.effort)}</select>${!value.effort ? '<small class="form-error">该模型不支持原推理强度，请重新选择。</small>' : ''}</label></div>`;
}
function effectiveTable(snapshot) {
  const rows = (snapshot.agents || [])
    .map(agent => {
      const model = effectiveAgentModel(agent, snapshot.defaults);
      return `<tr><td>${agentIdentity(agent)}</td><td>${e(model?.model || '未指定')}</td>
      <td>${e(model?.effort || '未指定')}</td><td>${e(modelModes[agent.modelMode] || sourceText(model))}</td>
      <td>${b('配置', 'agent-model-detail', `data-id="${e(agent.id)}"`, 'inline-action')}</td></tr>`;
    })
    .join('');
  return `<div class="agent-table-wrap"><table class="agent-model-table"><thead><tr><th>Agent</th><th>模型</th><th>推理强度</th><th>配置来源</th><th>操作</th></tr></thead><tbody>${rows || '<tr><td colspan="5">暂无 Agent</td></tr>'}</tbody></table></div>`;
}
export function modelSettingsView(state) {
  const { snapshot, catalog, draft, loading, busy, error, catalogError } = state;
  const changed =
    !!draft &&
    (!snapshot || JSON.stringify(draft.values) !== JSON.stringify(pairs(snapshot.defaults)));
  const valid = draft && Object.values(draft.values).every(value => pairSupported(catalog, value));
  const okProviders = (catalog?.providers || []).filter(item => item.status === 'ok');
  const sourceHeadline =
    okProviders.length > 1
      ? `已接入来源：${okProviders.map(item => item.label).join('、')}`
      : okProviders.length === 1 && okProviders[0].id !== 'chatgpt'
        ? `当前来源：${okProviders[0].label}`
        : okProviders.length
          ? 'Codex · ChatGPT 订阅'
          : '正在核对模型来源';
  const warningLine = catalog?.warnings?.length
    ? `<p class="small muted agent-model-warning" role="status">部分模型来源暂不可用：${e(catalog.warnings.join('；'))}</p>`
    : '';
  return `<header class="modal-head"><h2 id="agent-model-dialog-title">默认模型设置</h2><div class="head-actions">${b(icon('close'), 'agent-model-close', `aria-label="关闭模型设置" title="关闭" ${busy ? 'disabled' : ''}`, 'icon-only dialog-close')}</div></header><div class="modal-body">
    <p class="agent-settings-intro">这里设置新任务的执行与审查默认模型。</p>
    ${error ? `<p class="form-error" role="alert">${e(error)} ${b('放弃草稿并重新读取', 'agent-model-reload', '', 'inline-action')}</p>` : ''}
    ${catalogError ? `<p class="form-error" role="alert">${e(catalogError)}；已保存的配置仍保留。${b('重试获取模型', 'agent-model-catalog', '', 'inline-action')}</p>` : ''}
    ${warningLine}
    ${
      !snapshot || !draft
        ? `<p role="status">${loading ? '正在读取模型配置…' : '尚未获取模型配置'}</p>`
        : `<section aria-labelledby="agent-default-title"><div class="agent-model-panel-head"><div><h3 id="agent-default-title">统一默认模型</h3><p class="small muted">${e(sourceHeadline)} · 默认配置第 ${e(snapshot.defaults?.version ?? '—')} 版</p></div>${b(`${icon('refresh')}刷新模型列表`, 'agent-model-catalog', loading || busy ? 'disabled' : '', 'inline-action')}</div><div class="agent-default-rows">${Object.entries(
            modelRoles
          )
            .map(
              ([role, label]) =>
                `<section class="agent-default-row"><div><h3>${label}</h3><p class="small muted">${role === 'execute' ? '提炼业务知识、整理综述和核对已有知识。' : '在独立会话中核对成果、依据与完成要求。'}</p></div>${modelFields(role, draft.values[role], catalog, { disabled: !catalog || busy })}</section>`
            )
            .join(
              ''
            )}</div><p class="agent-settings-note">${catalog?.exclusive ? '工作台只使用上方指定的模型服务。旧任务续跑时，已停用的模型会换成对应的默认模型，已完成的进度保留。' : '保存后用于新任务。正在执行、排队及继续执行的任务保留启动时的配置。'}</p></section>
    <div class="agent-model-current"><h3>各 Agent 生效总览</h3><span class="small muted">单独设置优先于统一默认</span></div><section class="agent-model-panel">${effectiveTable(snapshot)}</section>`
    }
    <details class="agent-model-scope"><summary>哪些服务使用这里的模型？</summary><dl><dt>工作台启动的 Agent</dt><dd>使用统一默认或单独设置。执行和审查分别记录实际模型。</dd><dt>来源采集、标题获取</dt><dd>通过接口与采集程序完成，不使用这里的生成模型。</dd><dt>外部 Codex 会话</dt><dd>模型由该会话决定。通过 MCP 启动工作台任务时，任务使用这里的设置。</dd><dt>转写与声纹识别</dt><dd>使用专门的语音能力，在对应服务中管理。</dd></dl></details></div>
    <footer class="agent-dialog-footer"><span class="small muted" role="status">${changed ? '尚未保存 · 当前生效配置未改变' : snapshot ? '已保存 · ' + date(snapshot.defaults?.updatedAt) : ''}${loading ? ' · 正在获取可用模型…' : ''}</span><div class="head-actions">${b('放弃修改', 'agent-model-discard', !snapshot || !changed || busy ? 'disabled' : '', 'inline-action')}${b('关闭', 'agent-model-close', busy ? 'disabled' : '')}${b(busy ? '正在保存…' : '保存默认设置', 'agent-model-save', !changed || !valid || busy || loading ? 'disabled' : '', 'primary')}</div></footer>`;
}

export function createAgentModelController({ api, render, onSettings, toast, onAgent }) {
  const state = {
    snapshot: null,
    catalog: null,
    draft: null,
    loading: false,
    busy: false,
    error: '',
    catalogError: '',
  };
  const draftKey = 'luli-agent-model-default-draft';
  try {
    state.draft = JSON.parse(sessionStorage.getItem(draftKey) || 'null');
    if (
      state.draft &&
      (!Number.isInteger(state.draft.version) ||
        !Object.keys(modelRoles).every(
          role =>
            typeof state.draft.values?.[role]?.model === 'string' &&
            typeof state.draft.values?.[role]?.effort === 'string'
        ))
    )
      state.draft = null;
  } catch {
    state.draft = null;
  }
  const dialog = document.createElement('dialog');
  dialog.id = 'agent-model-dialog';
  dialog.className = 'agent-model-dialog';
  dialog.setAttribute('aria-labelledby', 'agent-model-dialog-title');
  document.body.append(dialog);
  let pending = null,
    lastFocus = null;
  const changed = () =>
    state.draft &&
    state.snapshot &&
    JSON.stringify(state.draft.values) !== JSON.stringify(pairs(state.snapshot.defaults));
  const remember = () => {
    try {
      if (changed()) sessionStorage.setItem(draftKey, JSON.stringify(state.draft));
      else sessionStorage.removeItem(draftKey);
    } catch {}
  };
  function draw() {
    if (!dialog.open) return;
    const active = dialog.contains(document.activeElement) ? document.activeElement : null,
      focus = active?.id
        ? '#' + CSS.escape(active.id)
        : active?.dataset.action
          ? `[data-action="${active.dataset.action}"]`
          : '';
    const scroll = dialog.querySelector('.modal-body')?.scrollTop || 0;
    dialog.innerHTML = modelSettingsView(state);
    dialog.querySelector('.modal-body').scrollTop = scroll;
    (
      (focus && dialog.querySelector(focus)) ||
      dialog.querySelector('[data-action="agent-model-close"]')
    )?.focus({ preventScroll: true });
  }
  function accept(snapshot, { reset = false } = {}) {
    snapshot = { ...state.snapshot, ...snapshot };
    const wasChanged = state.snapshot
      ? changed()
      : state.draft &&
        JSON.stringify(state.draft.values) !== JSON.stringify(pairs(snapshot.defaults));
    state.snapshot = snapshot;
    if (reset || !state.draft || !wasChanged)
      state.draft = { version: snapshot.defaults?.version, values: pairs(snapshot.defaults) };
    onSettings(snapshot);
    remember();
    draw();
  }
  async function ensure({ refresh = false, reset = false } = {}) {
    if (pending) return pending;
    state.loading = true;
    state.error = '';
    state.catalogError = '';
    if (reset) state.draft = null;
    draw();
    pending = Promise.allSettled([
      Promise.all([api('/api/agent/models'), readAgentDirectory(api)])
        .then(([settings, directory]) => {
          if (!directory && !settings?.agents?.length)
            state.catalogError ||= 'Agent 清单目录暂时无法读取';
          return { ...settings, ...directory };
        })
        .then(
          snapshot => accept(snapshot, { reset }),
          error => {
            state.error = error.message;
            draw();
          }
        ),
      api('/api/agent/models/catalog' + (refresh ? '?refresh=1' : '')).then(
        catalog => {
          state.catalog = catalog;
          draw();
        },
        error => {
          state.catalog = null;
          state.catalogError = error.message;
          draw();
        }
      ),
    ]).finally(() => {
      state.loading = false;
      pending = null;
      draw();
    });
    return pending;
  }
  async function open({ reload = true } = {}) {
    if (!dialog.open) {
      lastFocus = document.activeElement;
      dialog.innerHTML = modelSettingsView(state);
      dialog.showModal();
      dialog.querySelector('[data-action="agent-model-close"]')?.focus();
    }
    if (reload) await ensure();
    draw();
  }
  function close({ restore = true } = {}) {
    if (state.busy) return;
    dialog.close();
    if (restore) {
      if (
        lastFocus?.isConnected &&
        lastFocus !== document.body &&
        lastFocus.getClientRects().length
      )
        lastFocus.focus();
      else document.querySelector('[data-action="agent-model-open"]')?.focus();
    }
  }
  dialog.addEventListener('keydown', event => {
    trapDialogFocus(dialog, event);
  });
  dialog.addEventListener('cancel', event => {
    event.preventDefault();
    close();
  });
  dialog.addEventListener('change', event => {
    const { modelRole: role, modelField: key } = event.target.dataset;
    if (!role || !key || state.busy || !state.draft) return;
    const value = state.draft.values[role];
    value[key] = event.target.value;
    if (key === 'model' && !pairSupported(state.catalog, value)) value.effort = '';
    state.error = '';
    remember();
    draw();
  });
  async function handle(action, data = {}) {
    if (action === 'agent-model-open' || action === 'agent-model-page') {
      await open();
      return true;
    }
    if (action === 'agent-model-close') {
      close();
      return true;
    }
    if (action === 'agent-model-detail' || action === 'agent-model-override') {
      const returnToModels = dialog.open;
      close({ restore: false });
      try {
        await onAgent(data.id, { onClose: returnToModels ? () => open({ reload: false }) : null });
      } catch (error) {
        if (returnToModels) await open({ reload: false });
        throw error;
      }
      return true;
    }
    if (action === 'agent-model-catalog' || action === 'agent-model-reload') {
      await ensure({ refresh: true, reset: action === 'agent-model-reload' });
      return true;
    }
    if (action === 'agent-model-discard') {
      state.draft = {
        version: state.snapshot.defaults.version,
        values: pairs(state.snapshot.defaults),
      };
      state.error = '';
      remember();
      draw();
      return true;
    }
    if (action !== 'agent-model-save') return false;
    if (
      state.busy ||
      !changed() ||
      state.loading ||
      !Object.values(state.draft.values).every(value => pairSupported(state.catalog, value))
    )
      return true;
    state.busy = true;
    state.error = '';
    draw();
    try {
      accept(
        await api('/api/agent/models/defaults', {
          expectedVersion: state.draft.version,
          ...state.draft.values,
        }).then(async settings => ({ ...settings, ...(await readAgentDirectory(api)) })),
        { reset: true }
      );
      render();
      toast('默认模型已保存，将用于新任务');
    } catch (error) {
      state.error = error.message;
    } finally {
      state.busy = false;
      draw();
    }
    return true;
  }
  dialog.addEventListener('click', event => {
    event.stopPropagation();
    const node = event.target.closest('[data-action]');
    if (node && !state.busy)
      handle(node.dataset.action, node.dataset).catch(error => {
        state.error = error.message;
        draw();
      });
  });
  return { state, ensure, accept, open, close, handle };
}

const switchField = (name, label, checked, disabled = false) =>
  `<label class="checkbox"><input type="checkbox" name="${e(name)}"${checked ? ' checked' : ''}${disabled ? ' disabled' : ''}><span>${e(label)}</span></label>`;

const numericRules = {
  concurrencyLimit: ['Agent 并发上限', 24],
  maxReworkRounds: ['返工轮次上限', 5],
};
const booleanRules = {
  deferPendingGaps: '存在待补项的资料自动暂缓',
  guardSensitiveMinor: '小修订涉及数字、日期或条件变化时升级正式审查',
  allowManualRun: '允许手动发起单资料或单一队列提炼',
  autoRefreshMinorCitation: '语义一致时自动刷新引用版本并留痕',
  autoFollowAuthorizedRoster: '已授权版本更新时自动核对分工',
  autoFollowActiveProjects: '自动核实进行中的项目的最新进展',
};

function ruleFields(rules) {
  return Object.entries(rules || {})
    .map(([key, value]) => {
      const rule = numericRules[key];
      if (rule) {
        const [label, max] = rule;
        return `<label class="field agent-rule-number"><span>${label}（1～${max}）</span><input name="rule:${key}" type="number" min="1" max="${max}" required value="${e(value)}"></label>`;
      }
      return booleanRules[key] ? switchField('rule:' + key, booleanRules[key], value) : '';
    })
    .join('');
}

export function agentModelInputs(
  mode,
  custom,
  defaults,
  catalog,
  { catalogError = '', effortCleared = false } = {}
) {
  const inherited = mode !== 'override';
  const value =
    (inherited ? defaults?.[mode === 'default_review' ? 'review' : 'execute'] : null) || custom;
  const models = catalog?.models || [];
  const selected = models.find(model => model.id === value.model);
  const missingCurrent =
    value.model && !selected
      ? `<option value="${e(value.model)}" selected>${e(value.model)}</option>`
      : '';
  const effortOptions = [...new Set([value.effort, ...(selected?.efforts || [])].filter(Boolean))];
  const showEffortHint = !inherited && (!value.effort || effortCleared);
  const modelFieldHtml = `<label class="field"><span>模型</span><select name="model" ${inherited ? 'disabled' : 'required'}>${value.model ? '' : '<option value="">请选择</option>'}${missingCurrent}${modelSelectOptions(models, value.model)}</select></label>`;
  const effortFieldHtml = `<label class="field"><span>推理强度</span><select name="effort" ${inherited ? 'disabled' : 'required'}>${value.effort ? '' : '<option value="">请选择</option>'}${options(effortOptions, value.effort)}</select>${showEffortHint ? '<small class="form-error" role="status">该模型不支持原推理强度，请重新选择。</small>' : ''}</label>`;
  const catalogNotice = catalogError
    ? `<p class="form-error" role="alert">${e(catalogError)}；已保存的模型配置仍保留。${b('重试获取模型目录', 'agent-config-reload-catalog', '', 'inline-action')}</p>`
    : '';
  const warningNotice = catalog?.warnings?.length
    ? `<p class="small muted" role="status">部分模型来源暂不可用：${e(catalog.warnings.join('；'))}</p>`
    : '';
  return modelFieldHtml + effortFieldHtml + catalogNotice + warningNotice;
}

export function agentConfigView(
  agent,
  { defaults, catalog, catalogError, publicationPolicies } = {}
) {
  const mode = agent.modelMode || 'default_execute';
  const model = effectiveAgentModel(agent, defaults);
  const chosenIcon = iconChoices.some(item => item.key === agent.icon) ? agent.icon : 'robot';
  const policyList =
    agent.id === 'independent-reviewer' && Array.isArray(publicationPolicies)
      ? publicationPolicies
      : [];
  const policyFields = policyList.length
    ? `<div class="agent-publish-policy"><p class="small muted">审查后发布方式</p>${policyList
        .map(policy => {
          const label =
            policyList.length > 1
              ? `审查通过后自动发布（${policy.ontologyName || policy.ontologyId}）`
              : '审查通过后自动发布';
          return `${switchField('pub:' + policy.ontologyId, label, policy.enabled)}${
            policy.error ? `<p class="form-error">${e(policy.error)}</p>` : ''
          }`;
        })
        .join(
          ''
        )}<p class="small muted">开启后，普通业务知识通过独立审查会自动发布入库；涉及业务分歧、人工维护内容或结构变动的条目仍会留给你确认。</p></div>`
    : '';
  const skills = (agent.skills || [])
    .map(
      skill => `<div class="agent-skill-row">
    <div class="agent-config-item">${switchField('skill:' + skill.id, skill.name || skill.id, skill.enabled)}
      ${skill.scope ? `<span class="badge">${e(skill.scope)}</span>` : ''}</div>
    ${skill.summary ? `<p class="small muted">${e(skill.summary)}</p>` : ''}
    ${skill.preview ? `<details><summary class="inline-action">查看要点</summary><div class="agent-skill-preview">${e(skill.preview)}</div></details>` : ''}</div>`
    )
    .join('');
  const context = (agent.contextReads || [])
    .map(
      item => `<div class="agent-context-row">
    <div class="agent-config-item">${switchField('context:' + item.id, item.label || item.id, item.required || item.enabled, item.required)}
      <span class="badge">${item.required ? '默认必读' : '按需开启'}</span></div>
    ${item.detail ? `<p class="small muted">${e(item.detail)}</p>` : ''}</div>`
    )
    .join('');
  const permissionLabels = {
    read: ['只读', ''],
    write: ['可写', 'is-success'],
    deny: ['禁止', 'amber'],
  };
  const permissions = (agent.permissions || [])
    .map(({ label, mode }) => {
      const [prefix, tone] = permissionLabels[mode] || ['', ''];
      return `<span class="badge ${tone}">${e(prefix)} · ${e(label)}</span>`;
    })
    .join('');
  return `<header class="modal-head"><h2 id="agent-config-title">${agentIdentity(agent)} · 配置</h2>
    <button type="button" class="icon-only dialog-close" data-config-close aria-label="关闭配置抽屉" title="关闭">${icon('close')}</button></header>
    <form class="agent-config-form"><div class="modal-body">
      <section class="agent-config-section"><h3>1. 基础信息</h3>
        <fieldset class="agent-icon-picker"><legend>Agent 图标</legend><div>
          ${iconChoices.map(({ key, label }) => `<label title="${label}"><input type="radio" name="icon" value="${key}" aria-label="${label}" ${chosenIcon === key ? 'checked' : ''}><span>${agentIcons[key]}</span></label>`).join('')}
        </div></fieldset>
        ${field('Agent 名称', 'name', agent.name || '', { required: true })}
        ${field('职责简介', 'role', agent.role || '', { required: true })}
        ${switchField('enabled', '启用此 Agent', agent.enabled)}
      </section>
      <section class="agent-config-section"><h3>2. 目标与工作要求</h3>
        ${field('任务目标', 'goal', agent.goal || '', { textarea: true, required: true })}
        ${field('工作要求', 'instructions', agent.instructions || '', { textarea: true, required: true })}
      </section>
      <section class="agent-config-section"><h3>3. 作业手册（Skills）</h3>
        ${skills || '<p class="small muted">暂无作业手册</p>'}</section>
      <section class="agent-config-section"><h3>4. 读取的本体与资料上下文 · 读写权限</h3>
        ${context || '<p class="small muted">暂无上下文配置</p>'}
        ${permissions ? `<div class="agent-permissions">${permissions}</div>` : ''}</section>
      <section class="agent-config-section"><h3>5. 模型与运行规则</h3>
        <label class="field"><span>模型配置</span><select name="modelMode">
          ${Object.entries(modelModes)
            .map(
              ([key, label]) =>
                `<option value="${key}"${mode === key ? ' selected' : ''}>${label}</option>`
            )
            .join('')}
        </select></label>
        <div class="agent-model-fields" data-agent-model-inputs>${agentModelInputs(mode, model, defaults, catalog, { catalogError })}</div>
        <dl class="agent-configuration-facts"><dt>触发方式</dt><dd>${e(agent.executionMode || '未配置')}</dd></dl>
        ${ruleFields(agent.rules)}
        ${policyFields}
      </section>
      <p class="form-error" role="alert" tabindex="-1" hidden></p>
    </div><footer class="agent-dialog-footer"><span class="small muted">保存后用于新任务</span>
      <div class="head-actions"><button type="button" data-config-close>取消</button><button type="submit" class="primary">保存配置</button></div>
    </footer></form>`;
}

export function agentConfigInput(agent, defaults, values, { publicationPolicies } = {}) {
  const get = name => String(values.get(name) ?? '').trim();
  const modelMode = get('modelMode');
  const custom = modelMode === 'override';
  const model = custom
    ? { model: get('model'), effort: get('effort') }
    : defaults?.[modelMode === 'default_review' ? 'review' : 'execute'] ||
      effectiveAgentModel(agent, defaults);
  const switches = (items, key) =>
    (items || []).map(item => ({
      id: item.id,
      enabled: !!item.required || values.has(key + ':' + item.id),
    }));
  const policies =
    agent.id === 'independent-reviewer' &&
    Array.isArray(publicationPolicies) &&
    publicationPolicies.length
      ? publicationPolicies.map(policy => ({
          ontologyId: policy.ontologyId,
          enabled: values.has('pub:' + policy.ontologyId),
        }))
      : undefined;
  return {
    id: agent.id,
    expectedVersion: agent.version,
    expectedDefaultsVersion: defaults?.version,
    name: get('name'),
    icon: get('icon') || agent.icon,
    role: get('role'),
    goal: get('goal'),
    instructions: get('instructions'),
    enabled: values.has('enabled'),
    modelMode,
    model: model.model,
    effort: model.effort,
    skills: switches(agent.skills, 'skill'),
    contextReads: switches(agent.contextReads, 'context'),
    ...(policies ? { publicationPolicies: policies } : {}),
    rules: Object.fromEntries(
      Object.entries(agent.rules || {}).map(([key, value]) => [
        key,
        numericRules[key]
          ? Number(get('rule:' + key))
          : booleanRules[key]
            ? values.has('rule:' + key)
            : value,
      ])
    ),
  };
}

export function createAgentConfigController({ api, getSnapshot, onSaved, toast }) {
  const dialog = document.createElement('dialog');
  dialog.className = 'agent-detail-drawer agent-config-drawer';
  dialog.setAttribute('aria-labelledby', 'agent-config-title');
  document.body.append(dialog);
  let snapshot,
    agent,
    custom,
    opener,
    onClose,
    busy = false,
    serial = 0;
  function close({ returnBack = true } = {}) {
    if (busy) return;
    serial++;
    dialog.close();
    const callback = onClose;
    onClose = null;
    if (returnBack && callback) return callback();
    if (returnBack)
      (opener?.isConnected
        ? opener
        : [...document.querySelectorAll('[data-action="agent-detail"]')].find(
            node => node.dataset.id === agent?.id
          )
      )?.focus();
  }
  async function open(id, options = {}) {
    const opened = ++serial;
    opener = document.activeElement;
    onClose = options.onClose;
    const cached = getSnapshot();
    const directory = await readAgentDirectory(api);
    if (opened !== serial) return;
    snapshot = { ...cached, ...directory };
    agent = snapshot.agents?.find(item => item.id === id);
    if (!agent) throw Error('该 Agent 暂时无法读取，请刷新后重试');
    custom = { ...effectiveAgentModel(agent, snapshot.defaults) };
    dialog.innerHTML = agentConfigView(agent, snapshot);
    if (!dialog.open) dialog.showModal();
    dialog.querySelector('[name="name"]')?.focus();
    if (!snapshot.catalog) {
      loadCatalog(opened);
    }
  }
  function loadCatalog(opened = serial, refresh = false) {
    api('/api/agent/models/catalog' + (refresh ? '?refresh=1' : ''))
      .then(catalog => {
        if (opened !== serial || !dialog.open) return;
        snapshot.catalog = catalog;
        snapshot.catalogError = '';
        drawModelInputs();
      })
      .catch(err => {
        if (opened !== serial || !dialog.open) return;
        snapshot.catalogError = err?.message || '可用模型目录读取失败';
        drawModelInputs();
      });
  }
  function drawModelInputs({ effortCleared = false } = {}) {
    const mode = dialog.querySelector('[name="modelMode"]').value;
    dialog.querySelector('[data-agent-model-inputs]').innerHTML = agentModelInputs(
      mode,
      custom,
      snapshot.defaults,
      snapshot.catalog,
      { catalogError: snapshot.catalogError, effortCleared }
    );
  }
  dialog.addEventListener('click', event => {
    if (event.target.closest('[data-config-close]')) close();
    if (event.target.closest('[data-action="agent-config-reload-catalog"]')) {
      snapshot.catalogError = '';
      drawModelInputs();
      loadCatalog(serial, true);
    }
  });
  dialog.addEventListener('keydown', event => trapDialogFocus(dialog, event));
  dialog.addEventListener('cancel', event => {
    event.preventDefault();
    close();
  });
  dialog.addEventListener('change', event => {
    const { name, value } = event.target;
    if (name === 'modelMode') drawModelInputs();
    if (name === 'effort') {
      custom.effort = value;
      drawModelInputs();
      dialog.querySelector('[name="effort"]')?.focus();
    }
    if (name === 'model') {
      custom.model = value;
      const efforts = snapshot.catalog?.models?.find(model => model.id === value)?.efforts;
      let cleared = false;
      if (efforts && custom.effort && !efforts.includes(custom.effort)) {
        custom.effort = '';
        cleared = true;
      } else if (efforts && !efforts.includes(custom.effort)) {
        custom.effort = '';
      }
      drawModelInputs({ effortCleared: cleared });
      dialog.querySelector('[name="model"]')?.focus();
    }
  });
  dialog.addEventListener('submit', async event => {
    event.preventDefault();
    if (busy) return;
    const form = event.target;
    const input = agentConfigInput(agent, snapshot.defaults, new FormData(form), snapshot);
    const catalog = snapshot.catalog;
    const submit = form.querySelector('[type="submit"]');
    const body = form.querySelector('.modal-body');
    const error = form.querySelector('.form-error');
    error.hidden = true;
    if (['name', 'role', 'goal', 'instructions'].some(key => !input[key])) {
      error.textContent = '请填写名称、职责、任务目标和工作要求。';
      error.hidden = false;
      error.focus();
      return;
    }
    if (input.modelMode === 'override' && catalog && !pairSupported(catalog, input)) {
      error.textContent = '请选择可用的模型与推理强度。';
      error.hidden = false;
      form.querySelector('[name="model"]').focus();
      return;
    }
    busy = submit.disabled = body.inert = true;
    submit.textContent = '正在保存…';
    try {
      const saved = await api('/api/agents/save', input);
      onSaved(saved);
      toast('Agent 配置已保存');
      busy = false;
      close();
    } catch (cause) {
      error.textContent = cause.message;
      error.hidden = false;
      body.inert = false;
      error.focus();
    } finally {
      busy = submit.disabled = body.inert = false;
      submit.textContent = '保存配置';
    }
  });
  return { open, close };
}
