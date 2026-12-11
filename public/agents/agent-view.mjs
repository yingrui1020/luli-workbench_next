import { historyView, canonicalStatusBadge } from './agent-run-view.mjs';
import { effectiveAgentModel, modelModes } from './agent-model-settings.mjs';
import { recordTime } from '../projects/project-progress.mjs';
import { routeHash } from '../core/workbench-route.mjs';
import { utilityButton, listActions } from '../core/list-controls.mjs';
import { escape as e, button as b } from '../core/ui.mjs';
import { agentDirectory, agentIdentity } from '../materials/material-sync-ui.mjs';

const extractButton = b('提炼业务知识', 'agent-extract', '', 'primary');

export function agentView(state) {
  const tab = state.agentTab === 'runs' ? 'runs' : 'list';
  const pendingCount =
    state.runIssues?.decisions?.length ??
    state.data?.pendingCount ??
    state.data?.reviewWork?.pendingBusinessCount ??
    0;
  const header = `<header class="workspace-heading"><section class="page-head"><h1 id="agent-page-title" tabindex="-1">Agent 管理</h1></section>
    <div class="workspace-viewbar"><div class="view-segments" role="tablist" aria-label="Agent 管理">${[
      ['list', 'Agent 清单'],
      ['runs', '执行记录'],
    ]
      .map(([key, label]) =>
        b(
          key === 'runs' && pendingCount > 0
            ? `${label} <span class="badge" aria-label="${pendingCount} 条需确认">${pendingCount}</span>`
            : label,
          'agent-tab',
          `id="agent-tab-${key}" data-tab="${key}" role="tab" aria-selected="${tab === key}" aria-controls="agent-panel-${key}" tabindex="${tab === key ? 0 : -1}"`,
          `view-segment ${tab === key ? 'active' : ''}`
        )
      )
      .join('')}</div></div></header>`;
  if (tab === 'runs') {
    const projects = (state.data?.projectRuns || [])
      .map(run => {
        const url = routeHash({
          module: 'projects',
          view: 'projects',
          id: run.projectId,
          tab: 'context',
          run: run.id,
        });
        return `<li><a href="${e(url)}">${e(run.name)}</a> · ${canonicalStatusBadge(run.status)} · ${e(recordTime(run.startedAt || run.queuedAt))}</li>`;
      })
      .join('');
    const extra = projects
      ? `<section class="section"><h2>项目跟进记录</h2><ul>${projects}</ul></section>`
      : '';
    const tools = {
      tools: utilityButton('刷新记录', 'agent-refresh'),
      primary: extractButton,
    };
    return (
      header +
      `<div id="agent-panel-runs" role="tabpanel" aria-labelledby="agent-tab-runs">${historyView(state, tools, extra)}</div>`
    );
  }
  const agents = agentDirectory(state.data);
  const rows = agents
    .map(agent => {
      const model = effectiveAgentModel(agent, state.data.defaults);
      const launch = ['ontology-coordinator', 'ontology-manager'].includes(agent.id)
        ? b(
            '发起任务',
            state.data.agents ? 'agent-extract' : 'agent-launch',
            agent.enabled ? '' : 'disabled',
            'inline-action'
          )
        : '';
      return `<tr><td>${agentIdentity(agent, { configure: true })}</td><td>${e(agent.role || agent.goal || '—')}</td>
      <td><span class="badge">${(agent.skills || []).filter(skill => skill.enabled).length} 项手册</span>
      <span class="badge">${(agent.contextReads || []).filter(item => item.required || item.enabled).length} 项上下文</span></td>
      <td><div class="agent-model-cell"><span class="agent-model-name">${e(model.model || '未指定')} · ${e(model.effort || '未指定')}</span>${agent.modelMode ? `<span class="badge">${e(modelModes[agent.modelMode])}</span>` : ''}</div></td>
      <td><span class="badge ${agent.enabled ? 'is-success' : ''}">${agent.enabled ? '已启用' : '已停用'}</span></td>
      <td><div class="agent-row-actions">${launch || '<span class="small muted">流程自动触发</span>'}</div></td></tr>`;
    })
    .join('');
  const tools = listActions({
    tools: utilityButton('刷新列表', 'agent-refresh'),
    secondary: b('默认模型设置', 'agent-model-open'),
    primary: extractButton,
  });
  const ontologies =
    state.data?.ontologies || (state.data?.records || []).filter(r => r.kind === 'ontology');
  const currentOntology = ontologies.find(o => o.id === state.ontology) || ontologies[0];
  const policy =
    state.publicationPolicy ||
    state.data?.publicationPolicy ||
    (state.data?.publicationPolicies || []).find(
      p => p.ontologyId === (currentOntology?.id || state.ontology)
    ) ||
    null;
  const autoPublishOn = Boolean(policy?.enabled);
  const autoOverviewOn = Boolean(policy?.overviewEnabled ?? state.data?.overviewEnabled);
  const ontologyContext =
    ontologies.length > 1
      ? `<label class="rh-policy-ontology"><span class="small muted">当前本体</span><select id="agent-policy-ontology" aria-label="切换本体发布策略">${ontologies
          .map(
            o =>
              `<option value="${e(o.id)}"${o.id === (currentOntology?.id || state.ontology) ? ' selected' : ''}>${e(o.name)}</option>`
          )
          .join('')}</select></label>`
      : currentOntology
        ? `<span class="badge">${e(currentOntology.name)}</span>`
        : '';
  const policyStrip = `<section class="rh-paper rh-policy-strip" aria-label="当前本体发布策略"><div class="rh-policy-row"><div class="rh-policy-title"><strong>本体发布策略</strong>${ontologyContext}</div><div class="head-actions rh-policy-actions"><span class="rh-policy-item"><span class="rh-policy-label">审查通过后自动发布</span><span class="badge ${autoPublishOn ? 'is-success' : ''}">${autoPublishOn ? '已开启' : '已关闭'}</span>${b(autoPublishOn ? '关闭自动发布' : '开启自动发布', 'agent-toggle-autopublish', '', 'inline-action')}</span><span class="rh-policy-item"><span class="rh-policy-label">自动更新业务综述</span><span class="badge ${autoOverviewOn ? 'is-success' : ''}">${autoOverviewOn ? '已开启' : '已关闭'}</span>${b(autoOverviewOn ? '关闭综述自动更新' : '开启综述自动更新', 'agent-toggle-overview', '', 'inline-action')}</span><span class="rh-policy-item">${b('发布规则配置', 'agent-detail', 'data-id="independent-reviewer"', 'inline-action')}</span></div></div></section>`;
  return (
    header +
    `<div id="agent-panel-list" class="workspace-body" role="tabpanel" aria-labelledby="agent-tab-list">
    <div class="list-toolbar"><span class="small muted">共 ${agents.length} 个独立 Agent</span>${tools}</div>
    ${policyStrip}
    <section class="agent-model-panel"><div class="agent-table-wrap">
      <table class="agent-directory-table"><thead><tr><th>Agent</th><th>职责</th><th>作业手册与上下文</th><th>模型与推理强度</th><th>状态</th><th>操作</th></tr></thead>
      <tbody>${rows || '<tr><td colspan="6">暂无 Agent</td></tr>'}</tbody></table>
    </div></section></div>`
  );
}

export function agentSettings(config, _ontologies, sources, { field, escape: e }) {
  const check = (name, label, on) =>
    `<label class="checkbox"><input type="checkbox" name="${name}" ${on ? 'checked' : ''}>${label}</label>`;
  return `<form id="agent-config-form"><div class="fields">${field('名称', 'name', config.name, { required: true })}${field('目标', 'goal', config.goal, { required: true, textarea: true })}${field('工作要求与上下文', 'instructions', config.instructions, { required: true, textarea: true })}
 <details><summary>限定资料范围（${config.scope.sourceIds.length ? `${config.scope.sourceIds.length} 份` : '不额外限制'}）</summary><div class="agent-source-options">${sources.map(s => check(`source:${e(s.id)}`, e(s.title), config.scope.sourceIds.includes(s.id))).join('')}</div></details>
 <fieldset class="agent-fieldset"><legend>执行方式</legend>${check('enabled', '允许手动启动本体管理 Agent', config.enabled)}<p class="small muted">提炼使用明确选定的资料。执行和审查使用独立 Codex 会话，通过后按本体的发布规则处理。实际模型与强度以每次运行记录为准。</p></fieldset>
 </div><p class="form-error" role="alert"></p><div class="form-actions"><button type="button" data-action="close">取消</button><button class="primary" type="submit">保存设置</button></div><p class="small muted">保存后用于新任务，正在执行的任务继续使用原配置。</p><details class="section"><summary>数据恢复</summary><p>本体重置前自动保存本机备份；业务知识可在修改记录中恢复。</p><button type="button" class="secondary" data-action="create-backup">立即备份</button></details></form>`;
}
