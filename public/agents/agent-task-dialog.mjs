import { escape as e, button as b, icon, trapDialogFocus } from '../core/ui.mjs';
export const agentTaskTypes = {
  extract: { name: '提炼业务知识', description: '选择资料和选题，形成有原文依据的业务知识候选。' },
  overview: { name: '整理业务综述', description: '整合已经发布的知识，形成带知识引用的综述候选。' },
  maintenance: {
    name: '核对已有知识',
    description: '选择需要核对的知识和资料，说明差异并形成修订候选。',
  },
};
export const taskSteps = step =>
  `<ol class="agent-task-steps" aria-label="发起任务步骤"><li class="${step === 1 ? 'current' : 'complete'}" ${step === 1 ? 'aria-current="step"' : ''}><span>1</span>选择任务</li><li class="${step === 2 ? 'current' : ''}" ${step === 2 ? 'aria-current="step"' : ''}><span>2</span>确认范围与要求</li></ol>`;
export function createAgentTaskController({
  api,
  getOntologies,
  getOntology,
  getConfig,
  openExtraction,
  onCreated,
}) {
  const dialog = document.createElement('dialog');
  dialog.id = 'agent-task-dialog';
  dialog.className = 'agent-task-dialog';
  dialog.setAttribute('aria-labelledby', 'agent-task-title');
  document.body.append(dialog);
  let type = 'extract',
    step = 1,
    draft = null,
    lastFocus = null,
    busy = false,
    loading = false,
    knowledge = [],
    error = '',
    serial = 0;
  const key = 'luli:overview-task-draft:v1';
  const remember = () => {
    if (draft)
      try {
        sessionStorage.setItem(key, JSON.stringify(draft));
      } catch {}
  };
  function close({ restore = true } = {}) {
    if (busy) return;
    remember();
    serial++;
    dialog.close();
    if (restore) {
      if (
        lastFocus?.isConnected &&
        lastFocus !== document.body &&
        lastFocus.getClientRects().length
      )
        lastFocus.focus();
      else document.querySelector('[data-action="agent-launch"]')?.focus();
    }
  }
  function draw() {
    if (!dialog.open) return;
    const active = dialog.contains(document.activeElement) ? document.activeElement : null,
      focus = active?.name
        ? `[name="${CSS.escape(active.name)}"]${active.type === 'radio' ? ':checked' : ''}`
        : active?.dataset.action
          ? `[data-action="${active.dataset.action}"]`
          : '';
    const ontologies = getOntologies();
    dialog.innerHTML = `<header class="modal-head"><h2 id="agent-task-title">${step === 1 ? '发起任务' : agentTaskTypes[type].name}</h2>${b(icon('close'), 'task-close', `aria-label="关闭发起任务" title="关闭" ${busy ? 'disabled' : ''}`, 'icon-only dialog-close')}</header><form id="agent-task-form"><div class="modal-body">${taskSteps(step)}${
      step === 1
        ? `<fieldset class="agent-task-choices"><legend>本次需要 Agent 做什么？</legend>${Object.entries(
            agentTaskTypes
          )
            .map(
              ([value, item]) =>
                `<label class="agent-task-choice"><input type="radio" name="taskType" value="${value}" ${value === type ? 'checked' : ''}><span><strong>${item.name}</strong><small>${item.description}</small></span></label>`
            )
            .join('')}</fieldset>`
        : `<p class="scope">只整合已经发布的知识及其依据，不直接从未确认资料生成业务结论。</p><div class="fields"><label class="field"><span>目标本体</span><select name="ontologyId" ${busy ? 'disabled' : ''}>${ontologies.map(o => `<option value="${e(o.id)}" ${o.id === draft.ontologyId ? 'selected' : ''}>${e(o.name)}</option>`).join('')}</select></label><label class="field"><span>本次整理要求 *</span><textarea name="instruction" required ${busy ? 'disabled' : ''} placeholder="这次希望综述重点说明什么？">${e(draft.instruction)}</textarea></label></div><section class="agent-task-basis"></section>`
    }<p class="form-error" role="alert"></p>${step === 2 ? b('重新读取知识', 'task-reload', 'hidden', 'inline-action') : ''}</div><footer class="agent-dialog-footer"><span class="small muted">${step === 1 ? '选择任务后再确认本体、范围与要求' : '在「Agent 管理 → 执行记录」查看进度并处理待确认事项。'}</span>${step === 2 ? b('上一步', 'task-back', busy ? 'disabled' : '') : b('取消', 'task-close')}<button type="submit" class="primary">${busy ? '正在创建…' : step === 1 ? '下一步' : '生成综述候选'}</button></footer></form>`;
    updateStatus();
    if (focus) dialog.querySelector(focus)?.focus({ preventScroll: true });
  }
  function updateStatus() {
    const basis = dialog.querySelector('.agent-task-basis');
    if (basis)
      basis.innerHTML = `<h3>本次使用的知识</h3>${loading ? '<p role="status">正在读取已发布知识…</p>' : knowledge.length ? `<p>当前本体共 ${knowledge.length} 条已发布知识，结合指南及其依据整理。</p><p class="small muted">待确认候选不作为已发布知识。适用范围、时间与未决问题会保留在综述中。</p>` : '<p>请先确认并发布知识，再整理综述。</p>'}`;
    dialog.querySelector('[role="alert"]').textContent = error;
    const retry = dialog.querySelector('[data-action="task-reload"]');
    if (retry) retry.hidden = !error;
    dialog.querySelector('[type="submit"]').disabled =
      busy || (step === 2 && (loading || !knowledge.length || !!error));
  }
  async function fetchKnowledge() {
    const version = ++serial;
    loading = true;
    error = '';
    knowledge = [];
    updateStatus();
    try {
      const data = await api(
        '/api/workspace/knowledge-options?ontology=' + encodeURIComponent(draft.ontologyId)
      );
      if (version !== serial) return;
      knowledge = data.records.filter(r => r.kind === 'claim' && r.ontologyId === draft.ontologyId);
      draft.generation = data.publication.generation;
    } catch (err) {
      if (version === serial) error = err.message;
    } finally {
      if (version === serial) {
        loading = false;
        updateStatus();
      }
    }
  }
  async function open({ taskType = 'extract', direct = false, resume = false } = {}) {
    if (!resume) lastFocus = document.activeElement;
    type = taskType;
    step = direct ? 2 : 1;
    error = '';
    const ontologies = getOntologies(),
      config = getConfig();
    if (!config.enabled) throw Error('本体管理 Agent 已停用');
    if (!ontologies.length) throw Error('请先新建本体，再发起任务');
    draft = { ontologyId: getOntology(), instruction: '', requestId: null };
    try {
      const saved = JSON.parse(sessionStorage.getItem(key) || 'null');
      if (saved && ontologies.some(o => o.id === saved.ontologyId)) draft = saved;
    } catch {}
    if (!dialog.open) dialog.showModal();
    draw();
    dialog.querySelector(step === 1 ? 'input:checked' : '[name="instruction"]')?.focus();
    if (step === 2) await fetchKnowledge();
  }
  dialog.addEventListener('keydown', event => trapDialogFocus(dialog, event));
  dialog.addEventListener('cancel', event => {
    event.preventDefault();
    close();
  });
  dialog.addEventListener('input', event => {
    if (event.target.name === 'instruction') {
      draft.instruction = event.target.value;
      draft.requestId = null;
      remember();
    }
  });
  dialog.addEventListener('change', event => {
    if (event.target.name === 'taskType') type = event.target.value;
    if (event.target.name === 'ontologyId') {
      draft.ontologyId = event.target.value;
      draft.requestId = null;
      remember();
      fetchKnowledge();
    }
  });
  dialog.addEventListener('click', event => {
    event.stopPropagation();
    const action = event.target.closest('[data-action]')?.dataset.action;
    if (busy) return;
    if (action === 'task-close') close();
    if (action === 'task-back') {
      step = 1;
      serial++;
      draw();
      dialog.querySelector('input:checked')?.focus();
    }
    if (action === 'task-reload') fetchKnowledge();
  });
  dialog.addEventListener('submit', async event => {
    event.preventDefault();
    if (busy) return;
    if (step === 1) {
      if (type === 'overview') {
        step = 2;
        draw();
        dialog.querySelector('[name="instruction"]')?.focus();
        await fetchKnowledge();
        return;
      }
      close({ restore: false });
      await openExtraction({
        taskType: type,
        onBack: () => open({ taskType: type, resume: true }),
        returnFocus: lastFocus,
      });
      return;
    }
    busy = true;
    error = '';
    draft.requestId ||= crypto.randomUUID();
    remember();
    draw();
    try {
      const result = await api('/api/agent/run', {
        ontologyId: draft.ontologyId,
        taskType: 'overview',
        instruction: draft.instruction,
        expectedGeneration: draft.generation,
        requestId: draft.requestId,
        refresh: false,
        force: true,
      });
      const ontologyId = draft.ontologyId;
      busy = false;
      draft = null;
      sessionStorage.removeItem(key);
      close();
      await onCreated(result, ontologyId);
    } catch (err) {
      error = err.message;
      busy = false;
      draw();
      const alert = dialog.querySelector('.form-error');
      alert?.setAttribute('tabindex', '-1');
      alert?.focus();
    }
  });
  return { open, close };
}
