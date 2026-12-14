import { organizationLink } from '../people/organization-knowledge.mjs';
import {
  escape as e,
  button as b,
  icon,
  searchInput,
  field,
  select,
  date,
  typeDescription,
  referencePending,
  trapDialogFocus,
  isComposingKey,
} from '../core/ui.mjs';
import { createExtractionDialog, resolveSavedMaterials } from '../materials/extraction-dialog.mjs';
import { createDutyPicker, pickerFields } from '../people/duty-reference-picker.mjs';

const fieldKinds = [
  ['text', '文字'],
  ['number', '数字'],
  ['boolean', '是/否'],
  ['date', '日期'],
  ['choice', '选项'],
  ['reference', '关联对象'],
  ['referenceList', '多个关联对象'],
];
const split = value =>
  String(value || '')
    .split(/[，,\n]/)
    .map(item => item.trim())
    .filter(Boolean);
const get = (form, key) => String(form.get(key) || '').trim();
const CLAIM_RELATION_OPTION_LIMIT = 60;

export function filterClaimRelationOptions(
  records = [],
  item = {},
  query = '',
  limit = CLAIM_RELATION_OPTION_LIMIT
) {
  const selectedIds = new Set(
    [...(item.supersedes || []), ...(item.exceptionOf ? [item.exceptionOf] : [])].filter(Boolean)
  );
  const anchors = new Set(
    [item.objectId, item.fromId, item.toId, item.personId, item.roleId, item.orgUnitId].filter(
      Boolean
    )
  );
  const keyword = String(query || '')
    .trim()
    .toLowerCase();
  const allClaims = (records || []).filter(
    rec => rec && rec.kind === 'claim' && !rec.mergedInto && rec.id !== item.id
  );
  const isSameAnchor = rec =>
    anchors.size > 0 &&
    [rec.objectId, rec.fromId, rec.toId, rec.personId, rec.roleId, rec.orgUnitId].some(id =>
      anchors.has(id)
    );
  const chosen = [];
  const seen = new Set();
  const push = rec => {
    if (!seen.has(rec.id)) {
      seen.add(rec.id);
      chosen.push([rec.id, rec.name || rec.id]);
    }
  };
  for (const rec of allClaims) {
    if (selectedIds.has(rec.id)) push(rec);
  }
  const matching = keyword
    ? allClaims.filter(rec => `${rec.name || ''} ${rec.text || ''}`.toLowerCase().includes(keyword))
    : allClaims;
  for (const rec of matching) {
    if (chosen.length >= limit + selectedIds.size) break;
    if (isSameAnchor(rec)) push(rec);
  }
  for (const rec of matching) {
    if (chosen.length >= limit + selectedIds.size) break;
    push(rec);
  }
  return { options: chosen, total: allClaims.length, matchCount: matching.length };
}

export function directedRepairFields({ findings = [], items = [] } = {}) {
  const findingRows = findings
    .map(f => {
      const desc = String(f?.description || f?.summary || '').trim();
      if (!desc) return '';
      return `<label class="checkbox"><input type="checkbox" name="directedFinding" value="${e(desc)}" data-directed-snippet="${e('处理审查意见：' + desc)}"><span>${e(desc)}</span></label>`;
    })
    .filter(Boolean);
  const itemRows = items
    .map(it => {
      const title = String(it?.name || it?.title || it?.id || '').trim();
      if (!title) return '';
      const idPart = it.id && it.id !== title ? `（${it.id}）` : '';
      const issueNote = it.issues?.length ? ` · ${it.issues[0]}` : '';
      return `<label class="checkbox"><input type="checkbox" name="directedItem" value="${e(it.id || title)}" data-directed-snippet="${e('指定修订条目：' + title + idPart)}"><span>${e(title + idPart + issueNote)}</span></label>`;
    })
    .filter(Boolean);
  return (
    (findingRows.length
      ? `<fieldset class="agent-fieldset"><legend>尚未通过的审查意见（勾选自动带入说明）</legend>${findingRows.join('')}</fieldset>`
      : '') +
    (itemRows.length
      ? `<fieldset class="agent-fieldset"><legend>待审候选条目（勾选指定修订对象）</legend>${itemRows.join('')}</fieldset>`
      : '') +
    field('需要修订的条目、具体修法或新依据', 'instruction', '', {
      textarea: true,
      required: true,
    })
  );
}
export function createEditor({
  state,
  api,
  command,
  load,
  record,
  types,
  ofKind,
  toast,
  go,
  onTaskCreated,
}) {
  const modal = document.querySelector('#modal');
  let context = null,
    previousFocus = null,
    documentEditor = null;
  const extraction = createExtractionDialog({
    modal,
    api,
    getOntologies: () => ofKind('ontology'),
    getOntology: () => state.ontology,
    onCreated: onTaskCreated,
    savedRecords: true,
    resolveMaterials: (ontology, ids) => resolveSavedMaterials(api, ontology, ids),
  });
  const options = kinds =>
    state.data.records
      .filter(item => kinds.includes(item.kind) && !item.mergedInto)
      .map(item => [item.id, item.name]);
  const draftKey = () =>
    context
      ? `luli-draft:${state.ontology}:${context.purpose}:${context.record ? (record(context.record.id) ? context.record.id : `new-${context.record.kind}`) : context.key || 'new'}`
      : '';
  function remember() {
    if (!context || context.readOnly) return;
    const form = modal.querySelector('form');
    if (form)
      try {
        sessionStorage.setItem(
          draftKey(),
          JSON.stringify({
            values: [...new FormData(form).entries()].filter(
              ([, value]) => typeof value === 'string'
            ),
            evidence: context.evidence,
          })
        );
      } catch {}
  }
  function restore() {
    if (!context || context.readOnly) return;
    try {
      const saved = JSON.parse(sessionStorage.getItem(draftKey()) || 'null');
      if (!saved) return;
      if (context.record?.kind === 'claim') {
        const draftSupersedes = saved.values
          .filter(([name]) => name === 'supersedes')
          .map(([, val]) => val);
        const draftException = saved.values.find(([name]) => name === 'exceptionOf')?.[1] || '';
        refreshClaimRelationSelects({
          supersedes: draftSupersedes,
          exceptionOf: draftException,
        });
      }
      for (const [key, value] of saved.values) {
        const fields = [...modal.querySelectorAll('[name]')].filter(node => node.name === key);
        for (const node of fields) {
          if (node.type === 'checkbox' || node.type === 'radio')
            node.checked = node.value === value || value === 'on';
          else if (node.multiple) {
            const selected = saved.values
              .filter(([name]) => name === key)
              .map(([, value]) => value);
            for (const option of node.options) option.selected = selected.includes(option.value);
          } else node.value = value;
        }
      }
      if (saved.evidence) context.evidence = saved.evidence;
      renderEvidence();
    } catch {}
  }
  function close(saved = false) {
    if (extraction.isOpen()) {
      extraction.close(saved);
      return;
    }
    if (!saved) remember();
    else if (context) sessionStorage.removeItem(draftKey());
    documentEditor?.destroy();
    documentEditor = null;
    modal.classList.remove('wb-doc-modal');
    modal.close();
    context = null;
    previousFocus?.focus?.();
  }
  function show(title, content, next, { readOnly = false } = {}) {
    if (state.ontologyMenu) {
      state.ontologyMenu = false;
      document.querySelector('.ontology-menu')?.setAttribute('hidden', '');
      document.querySelector('#ontology-trigger')?.setAttribute('aria-expanded', 'false');
    }
    if (!modal.open) previousFocus = document.activeElement;
    documentEditor?.destroy();
    documentEditor = null;
    context = {
      generation: state.data.publication.generation,
      evidence: next.record?.evidence || [],
      ...next,
      readOnly,
    };
    const isDocModal = String(content || '').includes('data-document-host');
    modal.classList.toggle('wb-doc-modal', isDocModal);
    modal.innerHTML = `<header class="modal-head"><h2 id="dialog-title">${e(title)}</h2>${b(icon('close'), 'close', 'aria-label="关闭对话框" title="关闭"', 'icon-only dialog-close')}</header><div class="modal-body">${content}</div>`;
    modal.setAttribute('aria-labelledby', 'dialog-title');
    if (!modal.open) modal.showModal();
    restore();
    const host = modal.querySelector('[data-document-host]');
    if (host) {
      const raw = modal.querySelector('[name=body]'),
        historical = new Set(next.record?.guideRefs || []);
      const findReferences = async (kind, q) =>
        kind === 'person'
          ? (await api('/api/projects/options?' + new URLSearchParams({ kind, q }))).items.slice(
              0,
              60
            )
          : state.data.records
              .filter(
                r =>
                  ![
                    'schema',
                    'type',
                    'ontology',
                    ...(next.purpose === 'overview' ? [] : ['project']),
                  ].includes(r.kind) && r.name.toLocaleLowerCase().includes(q.toLocaleLowerCase())
              )
              .sort((a, b) => Number(historical.has(b.id)) - Number(historical.has(a.id)))
              .slice(0, 60);
      host.setAttribute('aria-busy', 'true');
      import('../core/markdown-editor.mjs')
        .then(({ mountMarkdownEditor }) => {
          if (!host.isConnected || !modal.open) return;
          documentEditor = mountMarkdownEditor(host, {
            value: raw.value,
            label: title + '正文',
            findReferences,
            kinds: ['person', 'knowledge'],
            onChange: value => {
              raw.value = value;
              remember();
            },
          });
          host.removeAttribute('aria-busy');
        })
        .catch(() => {
          if (host.isConnected) {
            host.removeAttribute('aria-busy');
            raw.hidden = false;
            raw.setAttribute('aria-label', title + '正文');
          }
        });
    }
    queueMicrotask(() =>
      (
        modal.querySelector(
          'form input:not([type="hidden"]),form textarea:not([hidden]),form select'
        ) || modal.querySelector('button')
      )?.focus()
    );
  }
  const docField = value =>
    '<textarea hidden name="body">' + e(value || '') + '</textarea><div data-document-host></div>';
  function form(content, submit = '保存', extra = '') {
    return `<form id="workbench-form"><div class="fields">${content}</div><p class="form-error" role="alert"></p><div class="form-actions">${b('取消', 'close')}<button class="primary" type="submit">${e(submit)}</button></div>${extra}</form>`;
  }
  function checkbox(label, name, checked = false) {
    return `<label class="checkbox"><input type="checkbox" name="${e(name)}" ${checked ? 'checked' : ''}>${e(label)}</label>`;
  }
  function evidenceEditor() {
    return `<details class="evidence-editor"><summary>原文依据 ${referencePending()}</summary><div id="draft-evidence"></div><div class="fields section">${select(
      '选择来源',
      'evidenceSource',
      '',
      state.data.sources.map(item => [item.id, item.title])
    )}<div class="workspace-search"><label for="evidence-query">查找原文</label>${searchInput({ id: 'evidence-query', name: 'evidenceQuery', placeholder: '关键词或原文内容', label: '依据原文关键词', action: b('查找段落', 'find-evidence') })}</div><label class="field"><span>原文段落</span><select name="evidenceBlock"><option value="">先选择来源并查找</option></select></label>${field('引用原文', 'evidenceQuote', '', { textarea: true, help: '保留原文连续片段。适用范围和时间应结合上下文填写。' })}${b('添加这条依据', 'append-evidence')}</div></details>`;
  }
  function renderEvidence() {
    const area = modal.querySelector('#draft-evidence');
    if (area)
      area.innerHTML =
        context.evidence
          .map(
            item =>
              `<div class="evidence-row"><div><b>${e(state.data.sources.find(source => source.id === item.sourceId)?.title || '原始资料')}</b><p>${e(item.quote || item.description || '人员出现记录')}</p></div></div>`
          )
          .join('') || '<p class="muted">暂无原文依据。人工填写的内容会保留维护者信息。</p>';
  }
  function genericFields(type, value = {}) {
    return (type?.fields || [])
      .map(def => {
        const key = `field:${def.key}`,
          current = value[def.key];
        if (def.type === 'choice')
          return select(
            def.label,
            key,
            current,
            def.options.map(item => [item, item]),
            { required: def.required }
          );
        if (def.type === 'boolean')
          return select(
            def.label,
            key,
            current === undefined ? '' : String(current),
            [
              ['true', '是'],
              ['false', '否'],
            ],
            { required: def.required }
          );
        if (def.type === 'reference' || def.type === 'referenceList')
          return select(def.label, key, current, options(def.targetTypes), {
            multiple: def.type === 'referenceList',
            required: def.required,
          });
        return field(def.label, key, current ?? '', {
          required: def.required,
          type: def.type === 'number' ? 'number' : def.type === 'date' ? 'date' : 'text',
        });
      })
      .join('');
  }
  function claimFields(item) {
    const kind = item.claimType || 'fact';
    return (
      select(
        '知识类型',
        'claimType',
        kind,
        state.data.knowledgeTypes.map(type => [type.key, type.name]),
        { required: true }
      ) +
      field('知识名称', 'name', item.name, { required: true }) +
      field('知识正文', 'text', item.text, { required: true, textarea: true }) +
      (state.view === 'projects'
        ? select(
            '归属项目',
            'projectId',
            item.projectId || '',
            ofKind('project')
              .filter(project => project.status !== 'deleted' || project.id === item.projectId)
              .map(project => [project.id, project.name]),
            { empty: '通用知识' }
          )
        : '') +
      (kind === 'fact'
        ? select(
            '对应对象',
            'objectId',
            item.objectId,
            options(types().map(type => type.typeKey)),
            { required: true }
          )
        : kind === 'assignment'
          ? select('人员', 'personId', item.personId, options(['person']), { required: true }) +
            select('角色', 'roleId', item.roleId, options(['role']), { required: true }) +
            select('组织单元', 'orgUnitId', item.orgUnitId, options(['orgUnit']), {
              required: true,
            })
          : select('起点对象', 'fromId', item.fromId, options(types().map(type => type.typeKey)), {
              required: true,
            }) +
            select(
              '关系',
              'relationType',
              item.relationType,
              types()
                .find(type => type.typeKey === record(item.fromId)?.kind)
                ?.relations?.map(rel => [rel.key, rel.label]) ||
                types().flatMap(type => type.relations.map(rel => [rel.key, rel.label])),
              { required: true }
            ) +
            select('终点对象', 'toId', item.toId, options(types().map(type => type.typeKey)), {
              required: true,
            })) +
      (kind === 'fact'
        ? select('是否属于术语释义', 'termDefinition', String(item.termDefinition ?? 'auto'), [
            ['auto', '按对象分类'],
            ['true', '是，解释词义或用名'],
            ['false', '否，其他业务事实'],
          ])
        : '') +
      (state.data.directoryBooks?.some(v => v.activityObjectId)
        ? select(
            '适用活动届次',
            'activityObjectId',
            item.scope?.activityObjectId || '',
            [
              ...new Map(
                state.data.directoryBooks
                  .filter(v => v.activityObjectId)
                  .map(v => [v.activityObjectId, record(v.activityObjectId)?.name || v.name])
              ),
            ],
            { empty: '原文未指定届次' }
          )
        : '') +
      select('适用组织范围', 'scopeOrg', item.scope?.orgUnitId || '', options(['orgUnit']), {
        empty: '资料未限定到具体组织',
      }) +
      field('其他范围说明', 'scopeLabel', item.scope?.label || '') +
      `<div class="field-pair">${field('适用开始日期', 'validFrom', item.validFrom || '', { type: 'date' })}${field('适用结束日期', 'validTo', item.validTo || '', { type: 'date' })}</div>` +
      field('日期时区', 'timeZone', item.timeZone || '', {
        help: '只有依据明确时填写，例如 Asia/Shanghai。未知时留空。',
      }) +
      field('原文中的时间表述', 'timeText', item.timeText || '', {
        help: '例如“活动期间”“下季度”。无需推算成精确日期。',
      }) +
      select('重要程度', 'importance', item.importance || 'normal', [
        ['normal', '普通'],
        ['important', '重要'],
      ]) +
      (() => {
        const { options: claimChoices, total } = filterClaimRelationOptions(
          state.data.records,
          item,
          ''
        );
        const filterBox =
          total > CLAIM_RELATION_OPTION_LIMIT
            ? `<label class="field"><span>筛选关联知识（同对象优先，共 ${total} 条，默认显示前 ${CLAIM_RELATION_OPTION_LIMIT} 条）</span><input type="text" data-claim-relation-filter autocomplete="off" placeholder="输入名称或正文关键词筛选替代知识与通用规则…"></label>`
            : `<label class="field"><span>筛选关联知识</span><input type="text" data-claim-relation-filter autocomplete="off" placeholder="输入关键词快速筛选已有知识…"></label>`;
        return (
          filterBox +
          select('替代的已有知识', 'supersedes', item.supersedes || [], claimChoices, {
            multiple: true,
          }) +
          select('例外所对应的通用规则', 'exceptionOf', item.exceptionOf || '', claimChoices, {
            empty: '不作为既有规则的例外',
          })
        );
      })() +
      evidenceEditor()
    );
  }
  function typeRow(def = {}, index = 0) {
    return `<div class="schema-field-row" data-field-index="${index}"><div class="field-pair">${field('字段名称', `label:${index}`, def.label || '', { required: true })}${field('字段标识', `key:${index}`, def.key || `field${index + 1}`, { required: true })}</div>${select('字段类型', `type:${index}`, def.type || 'text', fieldKinds, { required: true })}${checkbox('必填', `required:${index}`, def.required)}${field('选项或允许关联的类别标识', `values:${index}`, (def.options || def.targetTypes || []).join('，'), { help: '选项、关联对象字段使用，多个值用逗号分隔。其他类型留空。' })}${b('移除此字段', 'remove-schema-row')}</div>`;
  }
  function relationRow(rel = {}, index = 0) {
    return `<div class="schema-relation-row" data-relation-index="${index}"><div class="field-pair">${field('关系名称', `relationLabel:${index}`, rel.label || '', { required: true })}${field('关系标识', `relationKey:${index}`, rel.key || `relation${index + 1}`, { required: true })}</div>${select(
      '允许的终点类别',
      `relationTargets:${index}`,
      rel.targetTypes || [],
      types().map(type => [type.typeKey, type.name]),
      { multiple: true, required: true }
    )}${b('移除此关系', 'remove-schema-row')}</div>`;
  }
  function edit(item, purpose = 'edit') {
    if (item.organizationHistory) {
      show(
        '历史组织记录',
        '<p>这条记录保留了当时的原文。现行分工请到' + organizationLink + '核对。</p>',
        { purpose: 'organization-history', record: item },
        { readOnly: true }
      );
      return;
    }
    const initial = structuredClone(item),
      isNew = !record(item.id),
      type = types().find(type => type.typeKey === item.kind);
    let content, title;
    if (item.kind === 'ontology') {
      if (isNew) {
        title = '新建本体';
        content =
          field('本体名称', 'name', item.name || '', { required: true }) +
          `<div class="field"><span>初始指南正文</span>${docField(item.body)}</div>`;
      } else {
        title = '编辑指南';
        const legacy = item.guideFormat === 'inline-links' ? [] : item.guideRefs || [];
        content =
          docField(item.body) +
          (legacy.length
            ? `<p class="small muted">旧版的 ${legacy.length} 条引用排在知识选择列表开头，可插入正文。</p>`
            : '');
      }
      if (state.data.companyBooks?.length)
        content += select(
          '可引用的公司组织',
          'companyBookId',
          item.companyBookId || '',
          state.data.companyBooks.map(v => [v.id, v.name]),
          { empty: '暂不关联' }
        );
    } else if (item.kind === 'project') {
      title = isNew ? '新增项目' : '编辑项目';
      content =
        field('项目名称', 'name', item.name, { required: true }) +
        field('目标与范围', 'body', item.body || '', { textarea: true, long: true }) +
        select(
          '关联资料',
          'sourceIds',
          item.sourceIds || [],
          state.data.sources.map(source => [source.id, source.title]),
          { multiple: true }
        ) +
        select(
          '引用的业务对象',
          'objectIds',
          item.objectIds || [],
          options(types().map(type => type.typeKey)),
          { multiple: true }
        ) +
        field('复盘与发现', 'retrospective', item.retrospective || '', {
          textarea: true,
          long: true,
        }) +
        select('项目状态', 'status', item.status || 'active', [
          ['active', '进行中'],
          ['archived', '已归档'],
        ]);
    } else if (item.kind === 'claim') {
      title = purpose === 'promote' ? '另存为通用知识' : isNew ? '手工新增知识' : '编辑知识';
      content =
        claimFields(item) +
        (purpose === 'promote'
          ? field('长期适用的依据', 'promotionReason', '', { textarea: true, required: true })
          : '');
    } else if (item.kind === 'type') {
      title = isNew ? '新增对象类型' : '编辑知识结构';
      content =
        field('类别名称', 'name', item.name, { required: true }) +
        field('类别标识', 'typeKey', item.typeKey || '', {
          required: true,
          readOnly: !isNew,
          help: '用于稳定识别类别，使用英文字母，例如 businessTool。',
        }) +
        field('类别用途', 'body', typeDescription(item), { textarea: true }) +
        select('状态', 'lifecycle', item.lifecycle || 'experimental', [
          ['experimental', '试用'],
          ['active', '启用'],
          ['deprecated', '弃用'],
        ]) +
        checkbox('Agent 内容需要原文依据', 'evidenceRequired', item.evidenceRequired !== false) +
        select('图上形状', 'shape', item.shape || 'round-rectangle', [
          ['round-rectangle', '圆角矩形'],
          ['ellipse', '圆形'],
          ['diamond', '菱形'],
          ['hexagon', '六边形'],
        ]) +
        `<fieldset class="agent-fieldset"><legend>字段</legend><div id="schema-fields">${(item.fields || []).map(typeRow).join('')}</div>${b('添加字段', 'add-schema-field')}</fieldset><fieldset class="agent-fieldset"><legend>允许的关系</legend><div id="schema-relations">${(item.relations || []).map(relationRow).join('')}</div>${b('添加关系', 'add-schema-relation')}</fieldset>` +
        field('弃用原因', 'deprecationReason', item.deprecationReason || '', { textarea: true }) +
        select(
          '替代类别',
          'replacementType',
          item.replacementType || '',
          types()
            .filter(type => type.id !== item.id)
            .map(type => [type.typeKey, type.name])
        );
    } else {
      title = `${isNew ? '新增' : '编辑'}${type?.name || '业务对象'}`;
      content =
        (isNew
          ? select(
              '类别',
              'entityKind',
              item.kind,
              types()
                .filter(
                  type =>
                    type.lifecycle !== 'deprecated' &&
                    (!state.data.sharedIdentities || type.typeKey !== 'person')
                )
                .map(type => [type.typeKey, type.name]),
              { required: true }
            )
          : '') +
        field('名称', 'name', item.name || '', { required: true }) +
        field('别名', 'aliases', (item.aliases || []).join('，')) +
        field('对象说明', 'body', item.body || '', {
          textarea: true,
          help: '描述对象本身。具体事实、任职与规则请分别建立知识。',
        }) +
        genericFields(type, item.fields) +
        evidenceEditor();
    }
    show(title, form(content, purpose === 'promote' ? '沉淀并保留项目依据' : '保存'), {
      purpose,
      record: initial,
      key: initial.kind,
      evidence: initial.evidence || [],
      promotionOf: item.promotionOf,
    });
    renderEvidence();
  }
  async function sharedPeoplePage({ more = false } = {}) {
    const current = context,
      sequence = (context.personSearchSequence || 0) + 1;
    context.personSearchSequence = sequence;
    const q = modal.querySelector('[name="personQuery"]')?.value || '',
      offset = more ? context.nextPersonOffset || 0 : 0,
      node = modal.querySelector('[name="personId"]'),
      selected = node.value,
      submit = modal.querySelector('[type="submit"]'),
      search = modal.querySelector('[data-action="shared-people-search"]'),
      next = modal.querySelector('[data-action="shared-people-more"]');
    node.disabled = true;
    submit.disabled = true;
    search.disabled = true;
    next.disabled = true;
    modal.querySelector('#shared-people-count').textContent = '正在查找…';
    try {
      const result = await api('/api/shared-people?' + new URLSearchParams({ q, offset }));
      if (context !== current || sequence !== current.personSearchSequence) return;
      if (!more) node.innerHTML = '<option value="">请选择已有人员</option>';
      node.insertAdjacentHTML(
        'beforeend',
        result.items
          .map(
            person =>
              `<option value="${e(person.id)}">${e(person.name)} · ${person.identityStatus === 'confirmed' ? '身份已核实' : '身份未核实'}</option>`
          )
          .join('')
      );
      if ([...node.options].some(option => option.value === selected)) node.value = selected;
      context.nextPersonOffset = result.nextOffset;
      modal.querySelector('#shared-people-count').textContent =
        `匹配 ${result.total} 人，已显示 ${node.options.length - 1} 人`;
    } finally {
      if (context === current && sequence === current.personSearchSequence) {
        node.disabled = false;
        submit.disabled = false;
        search.disabled = false;
        next.disabled = context.nextPersonOffset == null;
      }
    }
  }
  async function handle(action, data) {
    if (action === 'edit-duty-refs') {
      const claim = record(data.id);
      if (!claim || !state.data.organizationClaimIds?.includes(claim.id))
        throw Error('请在当前知识中选择相关分工');
      show(
        '引用分工',
        form(
          select('引用用途', 'organizationUse', claim.organizationUse || 'historical', [
            ['historical', '记录当时安排'],
            ['current', '指导当前协作'],
          ]) + pickerFields(),
          '保存引用'
        ),
        { purpose: 'duty-refs', record: claim },
        { readOnly: true }
      );
      context.picker = createDutyPicker(modal, api, state.ontology, claim);
      await context.picker.search();
      return true;
    }
    if (
      context?.picker &&
      ['search-duties', 'more-duties', 'pick-duty', 'remove-duty'].includes(action)
    ) {
      await context.picker.handle(action, data);
      return true;
    }
    if (action === 'answer-question') {
      const question = state.data.reviewWork.questions.find(
        q => q.runId === data.id && q.key === data.key
      );
      if (!question) throw Error('意见已更新，请刷新');
      show(
        '业务答复',
        form(
          `<p class="prose">${e(question.description)}</p>` +
            field('业务口径与依据', 'answer', '', { textarea: true, required: true }),
          '提交确认'
        ),
        { purpose: 'answer-question', key: data.id + data.key, question }
      );
      return true;
    }
    if (action === 'publish-topic') {
      const group = state.data.reviewWork.topics.find(g => g.key === data.key);
      if (!group) throw Error('可发布建议已更新，请刷新');
      const proposals = state.data.proposals
        .filter(p => group.proposalIds.includes(p.id))
        .map(p => ({ ...p, readyIds: state.data.reviewWork.readyRecords[p.id] }));
      const checks = proposals
        .map(
          p =>
            `<label class="check"><input name="proposal" type="checkbox" value="${e(p.id)}" checked> ${e(p.title)}（通过 ${p.readyIds.length} / ${p.records.length} 项）</label>`
        )
        .join('');
      show(
        '确认发布',
        form(
          `<h3>${e(group.title)}</h3><fieldset><legend>本次发布的建议</legend>${checks}</fieldset>`,
          '发布所选建议'
        ),
        { purpose: 'publish-topic', key: data.key, proposals },
        { readOnly: true }
      );
      return true;
    }

    if (action === 'review') {
      const proposal = state.data.proposals.find(p => p.id === data.id);
      show(
        data.decision === 'accepted' ? '采纳建议' : '不采纳',
        form(
          `<p>${e(proposal.title)}</p>${data.decision === 'accepted' && state.data.reviewWork?.readyRecords[proposal.id] ? `<p>本次发布 ${state.data.reviewWork.readyRecords[proposal.id].length} 项已通过的条目</p>` : ''}<p class="scope">${e(proposal.reason)}</p>${field('处理意见', 'reason', '', { textarea: true })}`,
          '保存决定'
        ),
        {
          purpose: 'review',
          key: proposal.id,
          proposal,
          readyIds: state.data.reviewWork?.readyRecords[proposal.id],
          decision: data.decision,
        }
      );
      return true;
    }
    if (action === 'reload-review') {
      close();
      await load();
      // Keep a pending proposal open on its saved link so the draft can be resumed.
      if (
        state.view !== 'review' ||
        !state.data.proposals?.some(p => p.id === state.id && p.state === 'pending')
      )
        go('agents', '', { agentTab: 'runs' });
      return true;
    }
    if (action === 'amend-proposal') {
      const proposal = state.data.proposals.find(p => p.id === data.id);
      show(
        '修订建议',
        form(
          field('建议标题', 'title', proposal.title, { required: true }) +
            field('待确认说明', 'reviewReason', proposal.reason, {
              textarea: true,
              required: true,
            }) +
            proposal.records
              .map(
                item =>
                  `<fieldset class="agent-fieldset"><legend>${e(item.name)}</legend>${field('名称', `name:${item.id}`, item.name, { required: true })}${field('建议表述', `body:${item.id}`, item.kind === 'claim' ? item.text : item.body || '', { textarea: true })}</fieldset>`
              )
              .join('') +
            (proposal.changedReferences || [])
              .filter(ref => !proposal.records.some(r => r.id === ref.id))
              .map(
                ref =>
                  `<fieldset class="agent-fieldset"><legend>${e(ref.name)} 已变化</legend><p class="prose">${e(record(ref.id)?.text || record(ref.id)?.body || '')}</p>${checkbox('我已核对当前版本', `reference:${ref.id}`)}</fieldset>`
              )
              .join('') +
            field('修订与核对原因', 'reason', '', { textarea: true, required: true }),
          '保存修订'
        ),
        { purpose: 'amend', key: proposal.id, proposal }
      );
      return true;
    }
    if (action === 'edit-overview') {
      const item = record(data.id);
      show('编辑综述', form(docField(item.overview)), { purpose: 'overview', record: item });
      return true;
    }
    if (action === 'delete-project' || action === 'restore-project') {
      const item = record(data.id),
        deleting = action === 'delete-project';
      show(
        deleting ? '删除项目' : '恢复项目',
        form(
          `<p>「${e(item.name)}」${deleting ? '将从项目列表移除。相关知识、原文依据和修改历史都会保留。通过该项目的详情链接，可以将它恢复为已归档项目。' : '将恢复为已归档项目。'}</p>` +
            field('操作原因', 'reason', '', { required: true, textarea: true }),
          deleting ? '删除项目' : '恢复为归档项目'
        ),
        { purpose: action, record: item }
      );
      queueMicrotask(() => modal.querySelector('[data-action="close"]')?.focus());
      return true;
    }
    if (action === 'close') {
      close();
      return true;
    }
    if (action === 'edit') {
      edit(record(data.id));
      return true;
    }
    if (action === 'new-ontology') {
      edit({
        id: crypto.randomUUID(),
        kind: 'ontology',
        name: '',
        body: '',
        guideRefs: [],
        constructionMode: 'manual',
      });
      return true;
    }
    if (action === 'shared-people-search' || action === 'shared-people-more') {
      await sharedPeoplePage({ more: action === 'shared-people-more' });
      return true;
    }
    if (action === 'new-entity') {
      if (state.data.sharedIdentities && (data.kind === 'person' || state.kind === 'person')) {
        show(
          '引用共享人员',
          form(
            '<p>选择人员管理中已有的人员。这里增加本体引用，姓名、账号和身份核实仍在人员管理维护。</p>' +
              searchInput({
                name: 'personQuery',
                placeholder: '搜索姓名、别名或飞书账号',
                label: '查找共享人员',
                action: b('查找', 'shared-people-search'),
              }) +
              select('选择人员', 'personId', '', [], { required: true }) +
              '<div class="toolbar compact"><span id="shared-people-count" role="status"></span>' +
              b('显示更多', 'shared-people-more') +
              '</div><p><a href="/materials/#view=people">到人员管理新建或维护人员</a></p>',
            '引用人员'
          ),
          { purpose: 'person-link', key: 'shared-person' }
        );
        await sharedPeoplePage();
        return true;
      }
      const kind =
        data.kind ||
        types().find(
          type =>
            type.lifecycle !== 'deprecated' &&
            (!state.data.sharedIdentities || type.typeKey !== 'person')
        )?.typeKey;
      if (!kind) throw Error('请先建立可用的知识结构');
      edit({
        id: crypto.randomUUID(),
        kind,
        name: '',
        body: '',
        ontologyId: kind === 'person' ? undefined : state.ontology,
        ontologyIds: kind === 'person' ? [state.ontology] : undefined,
        fields: {},
        aliases: [],
        evidence: [],
      });
      return true;
    }
    if (action === 'new-project') {
      edit({
        id: crypto.randomUUID(),
        kind: 'project',
        name: '',
        ontologyId: state.ontology,
        status: 'active',
        body: '',
        sourceIds: [],
        objectIds: [],
      });
      return true;
    }
    if (action === 'new-claim') {
      edit({
        id: crypto.randomUUID(),
        kind: 'claim',
        name: '',
        ontologyId: state.ontology,
        claimType: data.claimType || 'fact',
        objectId: data.object || '',
        projectId: data.project || null,
        scope: {},
        text: '',
        evidence: [],
      });
      return true;
    }
    if (action === 'new-type') {
      edit({
        id: crypto.randomUUID(),
        kind: 'type',
        name: '',
        typeKey: '',
        body: '',
        lifecycle: 'experimental',
        fields: [],
        relations: [],
        evidenceRequired: true,
      });
      return true;
    }
    if (action === 'promote') {
      const original = record(data.id);
      edit(
        { ...original, id: crypto.randomUUID(), projectId: null, promotionOf: original.id },
        'promote'
      );
      return true;
    }
    if (action === 'add-schema-field') {
      const area = modal.querySelector('#schema-fields'),
        index =
          Math.max(-1, ...[...area.children].map(node => Number(node.dataset.fieldIndex))) + 1;
      area.insertAdjacentHTML('beforeend', typeRow({}, index));
      return true;
    }
    if (action === 'add-schema-relation') {
      const area = modal.querySelector('#schema-relations'),
        index =
          Math.max(-1, ...[...area.children].map(node => Number(node.dataset.relationIndex))) + 1;
      area.insertAdjacentHTML('beforeend', relationRow({}, index));
      return true;
    }
    if (action === 'remove-schema-row') {
      document.activeElement.closest('.schema-field-row,.schema-relation-row')?.remove();
      return true;
    }
    if (action === 'find-evidence') {
      const form = new FormData(modal.querySelector('form')),
        id = get(form, 'evidenceSource');
      if (!id) throw Error('请先选择来源');
      context.citationPage = await api(
        `/api/source?ontology=${encodeURIComponent(state.ontology)}&id=${encodeURIComponent(id)}&q=${encodeURIComponent(get(form, 'evidenceQuery'))}`
      );
      const selectNode = modal.querySelector('[name="evidenceBlock"]');
      selectNode.innerHTML =
        '<option value="">请选择匹配的段落</option>' +
        context.citationPage.blocks
          .map(
            block =>
              `<option value="${e(block.id)}">${e((block.heading ? block.heading + ' · ' : '') + block.text.slice(0, 120))}</option>`
          )
          .join('');
      if (!context.citationPage.blocks.length) throw Error('未找到匹配段落，请调整关键词');
      return true;
    }
    if (action === 'append-evidence') {
      const form = new FormData(modal.querySelector('form')),
        block = context.citationPage?.blocks.find(block => block.id === get(form, 'evidenceBlock')),
        quote = get(form, 'evidenceQuote');
      if (!block || !quote || !block.text.replace(/\s+/g, ' ').includes(quote.replace(/\s+/g, ' ')))
        throw Error('请选择原文段落，并填写其中连续的引文');
      context.evidence = [
        ...context.evidence,
        {
          sourceId: context.citationPage.source.id,
          snapshotId: block.snapshotId || context.citationPage.source.snapshotId,
          blockId: block.id,
          quote,
        },
      ];
      renderEvidence();
      remember();
      return true;
    }

    if (action === 'withdraw') {
      const item = record(data.id);
      show(
        '撤回知识',
        form(
          `<p>${e(item.name)}将停止用于当前综述，原始依据和历史保留。</p>${field('撤回原因', 'reason', '', { textarea: true, required: true })}`,
          '撤回'
        ),
        { purpose: 'withdraw', record: item }
      );
      return true;
    }
    if (action === 'report-conflict') {
      show(
        '提交分歧',
        form(
          `<p>管理 Agent 先核对双方时间、范围和证据，再决定是否需要确认。</p>${field('不同说法与双方依据', 'summary', '', { textarea: true, required: true })}${field('已知的时间信息', 'knownTimes', '', { textarea: true })}${evidenceEditor()}`,
          '提交核对'
        ),
        { purpose: 'conflict', record: record(data.id), evidence: [] }
      );
      renderEvidence();
      return true;
    }
    if (action === 'resolve-conflict') {
      const proposal = state.data.proposals.find(item => item.id === data.id),
        left = record(proposal.originalId),
        right = record(proposal.alternativeId);
      show(
        '确认业务口径',
        form(
          select(
            '处理结论',
            'choice',
            '',
            [
              ['original', '采纳原知识'],
              ['alternative', '采纳对照知识'],
              ['both', '双方成立，明确各自范围'],
              ['neither', '双方都撤回'],
            ],
            { required: true }
          ) +
            field('确认依据', 'reason', '', { textarea: true, required: true }) +
            `<details><summary>保留双方时，明确适用边界</summary>${[left, right].map((item, index) => `<section class="section"><h3>${e(item.name)}</h3>${field('范围说明', `scope-${index}`, item.scope?.label || '')}<div class="field-pair">${field('开始日期', `from-${index}`, item.validFrom || '', { type: 'date' })}${field('结束日期', `to-${index}`, item.validTo || '', { type: 'date' })}</div></section>`).join('')}${checkbox('对照知识是原规则的已核实例外', 'exception')}</details>`,
          '保存确认'
        ),
        { purpose: 'resolve', proposal, record: left }
      );
      return true;
    }
    if (action === 'verify-identity') {
      const item = record(data.id);
      show(
        '核实人员身份',
        form(
          `<p>确认「${e(item.name)}」对应的人员身份。公司岗位和本届项目分工可在组织名册中核对。</p>${field('核实依据', 'reason', '', { textarea: true, required: true })}`,
          '确认身份'
        ),
        { purpose: 'verify-identity', record: item }
      );
      return true;
    }
    if (action === 'merge-person') {
      const item = record(data.id);
      show(
        '合并人员身份',
        form(
          `<p>把「${e(item.name)}」的引用归入另一位人员，原记录和合并依据保留。仅同名不能作为合并依据。</p>${select(
            '合并到',
            'intoId',
            '',
            ofKind('person')
              .filter(person => person.id !== item.id && !person.mergedInto)
              .map(person => [person.id, person.name]),
            { required: true }
          )}${field('身份依据', 'reason', '', { textarea: true, required: true })}`,
          '合并身份'
        ),
        { purpose: 'merge', record: item }
      );
      return true;
    }
    if (action === 'checks') {
      const detail = await api(`/api/record?id=${encodeURIComponent(data.id)}`);
      show(
        '引用核对记录',
        detail.checks
          .map(
            item =>
              `<div class="history-row"><b>${e({ checked: '原文仍支持引用', reanchored: '引用已更新', needs_review: '来源变化待核对' }[item.kind] || item.kind)}</b><p>${date(item.checkedAt)}</p>${item.reason ? `<p>${e(item.reason)}</p>` : ''}</div>`
          )
          .join('') || '<p>尚无引用核对记录。</p>',
        { purpose: 'checks', record: detail.record },
        { readOnly: true }
      );
      return true;
    }
    if (action === 'history') {
      const versions = await api(`/api/history?id=${encodeURIComponent(data.id)}`);
      show(
        '修改历史',
        versions
          .map(
            version =>
              `<div class="history-row"><h3>${date(version.createdAt)}</h3><p class="prose">${e(version.record.text || version.record.body || version.record.name)}</p>${b('恢复为这一版本', 'restore-version', `data-id="${e(data.id)}" data-commit="${e(version.commitId)}"`)}</div>`
          )
          .join(''),
        { purpose: 'history', record: record(data.id) },
        { readOnly: true }
      );
      return true;
    }
    if (action === 'restore-version') {
      await command({ action: 'restore', recordId: data.id, commitId: data.commit });
      close(true);
      await load();
      toast('已恢复，历史记录保留');
      return true;
    }
    if (action === 'add-source') {
      show(
        '接入资料',
        form(
          select(
            '资料类型',
            'sourceKind',
            'document',
            [
              ['document', '飞书文档 / 知识库 / 表格'],
              ['chat', '群聊原始记录'],
              ['meeting', '会议转写'],
            ],
            { required: true }
          ) +
            field('资料名称', 'title', '') +
            field('原文链接', 'url', '', {
              type: 'url',
              help: '飞书资料填写文档、知识库或表格链接。群聊、会议可选填来源链接。',
            }) +
            field('原始记录', 'text', '', {
              textarea: true,
              long: true,
              help: '群聊或会议保留作者、时间和上下文。',
            }) +
            `<label class="field"><span>补充原图（群聊或会议）</span><input type="file" name="images" accept="image/png,image/jpeg,image/webp" multiple></label>`,
          '接入'
        ),
        { purpose: 'source', key: 'source' }
      );
      return true;
    }
    if (action === 'rename-ontology') {
      const item = record(state.ontology);
      show('编辑本体名称', form(field('本体名称', 'name', item.name, { required: true })), {
        purpose: 'ontology-name',
        record: item,
        key: 'name',
      });
      return true;
    }
    if (
      action === 'scope-settings' ||
      action === 'extract-knowledge' ||
      ((action === 'agent-start' || action === 'agent-project') && data.task !== 'overview')
    ) {
      await extraction.open({
        kind: data.kind || 'all',
        sourceId: data.sourceId,
        taskType: data.task === 'maintenance' ? 'maintenance' : 'extract',
      });
      return true;
    }
    if (action === 'archive-stale-proposals') {
      show(
        '一键清理已停止/失败任务的旧草稿',
        form(
          '<p>将归档清理当前本体中已停止或执行失败任务遗留的旧草稿。已发布的正式知识及正在运行任务的候选不受影响。</p>',
          '确认清理'
        ),
        { purpose: 'archive-stale', key: 'archive-stale' },
        { readOnly: true }
      );
      queueMicrotask(() => modal.querySelector('[data-action="close"]')?.focus());
      return true;
    }
    if (action === 'agent-directed') {
      const detail = state.agentDetail?.id === data.id ? state.agentDetail : null;
      const fullRun = await api('/api/agent/run?id=' + encodeURIComponent(data.id)).catch(
        () => detail
      );
      const rawFindings =
        fullRun?.qualityReview?.findings ||
        detail?.qualityReview?.findings ||
        (fullRun?.history?.calls || detail?.history?.calls || [])
          .filter(c => c.stage === 'review')
          .at(-1)?.review?.findings ||
        [];
      const findings = rawFindings.filter(
        f => f && f.verdict !== 'passed' && (f.description || f.summary)
      );
      const historyItems = (fullRun?.history?.items || detail?.history?.items || []).filter(
        it => it && (it.state === 'pending' || it.state === '尚未发布')
      );
      const proposalRecords = !historyItems.length
        ? (state.data?.proposals || [])
            .filter(p => p.state === 'pending' && p.runId === data.id)
            .flatMap(p => p.records || [])
        : [];
      const seenItems = new Set();
      const items = [...historyItems, ...proposalRecords].filter(it => {
        const key = it?.id || it?.name;
        if (!key || seenItems.has(key)) return false;
        seenItems.add(key);
        return true;
      });
      show('定向修订', form(directedRepairFields({ findings, items }), '启动定向修订'), {
        purpose: 'agent-directed',
        key: data.id,
      });
      return true;
    }
    if (action === 'agent-instruct') {
      show(
        '补充任务要求',
        form(
          field('补充要求', 'instruction', '', { textarea: true, required: true }),
          '发送到当前任务'
        ),
        { purpose: 'agent-instruct', key: data.id }
      );
      return true;
    }
    return false;
  }

  function collectRecord(form) {
    const base = context.record,
      next = { ...base, evidence: context.evidence };
    if (form.has('name')) next.name = get(form, 'name');
    if (form.has('body')) next.body = get(form, 'body');
    if (base.kind === 'ontology') {
      next.guideFormat = 'inline-links';
      if (form.has('companyBookId')) next.companyBookId = get(form, 'companyBookId') || null;
    } else if (base.kind === 'project') {
      next.sourceIds = form.getAll('sourceIds');
      next.objectIds = form.getAll('objectIds');
      next.retrospective = get(form, 'retrospective');
      next.status = get(form, 'status');
    } else if (base.kind === 'claim') {
      next.claimType = get(form, 'claimType');
      next.text = get(form, 'text');
      next.projectId = form.has('projectId')
        ? get(form, 'projectId') || null
        : base.projectId || null;
      next.scope = {
        ...base.scope,
        orgUnitId: get(form, 'scopeOrg') || undefined,
        label: get(form, 'scopeLabel') || undefined,
      };
      if (form.has('activityObjectId'))
        next.scope.activityObjectId = get(form, 'activityObjectId') || undefined;
      for (const key of [
        'objectId',
        'personId',
        'roleId',
        'orgUnitId',
        'fromId',
        'toId',
        'relationType',
        'validFrom',
        'validTo',
        'timeZone',
        'timeText',
        'exceptionOf',
        'importance',
      ])
        next[key] = get(form, key) || null;
      const termChoice = next.claimType === 'fact' ? get(form, 'termDefinition') : '';
      if (termChoice === 'true' || termChoice === 'false')
        next.termDefinition = termChoice === 'true';
      else if (base.termDefinition != null) next.termDefinition = null;
      next.supersedes = form.getAll('supersedes');
    } else if (base.kind === 'type') {
      next.typeKey = get(form, 'typeKey');
      next.lifecycle = get(form, 'lifecycle');
      next.shape = get(form, 'shape');
      next.evidenceRequired = form.has('evidenceRequired');
      next.deprecationReason = get(form, 'deprecationReason');
      next.replacementType = get(form, 'replacementType') || null;
      next.fields = [...modal.querySelectorAll('[data-field-index]')].map(node => {
        const index = node.dataset.fieldIndex,
          type = get(form, `type:${index}`);
        return {
          key: get(form, `key:${index}`),
          label: get(form, `label:${index}`),
          type,
          required: form.has(`required:${index}`),
          ...(type === 'choice'
            ? { options: split(get(form, `values:${index}`)) }
            : ['reference', 'referenceList'].includes(type)
              ? { targetTypes: split(get(form, `values:${index}`)) }
              : {}),
        };
      });
      next.relations = [...modal.querySelectorAll('[data-relation-index]')].map(node => {
        const index = node.dataset.relationIndex;
        return {
          key: get(form, `relationKey:${index}`),
          label: get(form, `relationLabel:${index}`),
          targetTypes: form.getAll(`relationTargets:${index}`),
        };
      });
    } else {
      next.aliases = split(get(form, 'aliases'));
      next.fields = {};
      for (const def of types().find(type => type.typeKey === base.kind)?.fields || []) {
        const key = `field:${def.key}`,
          value = get(form, key);
        if (def.type === 'referenceList') next.fields[def.key] = form.getAll(key);
        else if (value !== '')
          next.fields[def.key] =
            def.type === 'number'
              ? Number(value)
              : def.type === 'boolean'
                ? value === 'true'
                : value;
      }
    }
    return next;
  }
  async function save(form) {
    const purpose = context.purpose,
      generation = context.generation;
    if (purpose === 'duty-refs') {
      const refs = context.picker.refs();
      return command(
        {
          action: 'upsert',
          record: {
            id: context.record.id,
            organizationRefs: refs,
            organizationUse: refs.length ? get(form, 'organizationUse') : null,
          },
        },
        generation
      );
    }
    if (purpose === 'answer-question') {
      const q = context.question;
      return api('/api/agent/control', {
        id: q.runId,
        action: 'answer-review',
        key: q.key,
        answer: get(form, 'answer'),
        fingerprint: q.fingerprint,
      });
    }
    if (purpose === 'publish-topic') {
      const selected = new Set(form.getAll('proposal'));
      if (!selected.size) throw Error('请至少选择一组建议');
      return command(
        {
          action: 'publishReviewed',
          ontologyId: state.ontology,
          proposals: context.proposals
            .filter(p => selected.has(p.id))
            .map(p => ({ id: p.id, expectedHash: p.expectedHash, recordIds: p.readyIds })),
        },
        generation
      );
    }
    if (purpose === 'review')
      return command(
        {
          action: 'review',
          proposalId: context.proposal.id,
          expectedHash: context.proposal.expectedHash,
          recordIds: context.readyIds,
          decision: context.decision,
          reason: get(form, 'reason'),
        },
        generation
      );
    if (purpose === 'amend')
      return command(
        {
          action: 'amendProposal',
          proposalId: context.proposal.id,
          expectedHash: context.proposal.expectedHash,
          title: get(form, 'title'),
          reviewReason: get(form, 'reviewReason'),
          reason: get(form, 'reason'),
          records: context.proposal.records.map(item => ({
            id: item.id,
            name: get(form, `name:${item.id}`),
            [item.kind === 'claim' ? 'text' : 'body']: get(form, `body:${item.id}`),
          })),
          referenceHashes: Object.fromEntries(
            (context.proposal.changedReferences || [])
              .filter(ref => form.has(`reference:${ref.id}`))
              .map(ref => [ref.id, context.proposal.referenceHashes[ref.id]])
          ),
        },
        generation
      );
    if (purpose === 'edit' || purpose === 'promote') {
      const next = collectRecord(form);
      return command(
        purpose === 'promote'
          ? {
              action: 'promote',
              recordId: context.promotionOf,
              record: next,
              reason: get(form, 'promotionReason'),
            }
          : { action: 'upsert', record: next },
        generation
      );
    }
    if (purpose === 'delete-project' || purpose === 'restore-project')
      return command(
        {
          action: purpose === 'delete-project' ? 'deleteProject' : 'restoreProject',
          recordId: context.record.id,
          reason: get(form, 'reason'),
        },
        generation
      );
    if (purpose === 'ontology-name')
      return command(
        { action: 'upsert', record: { id: context.record.id, name: get(form, 'name') } },
        generation
      );
    if (purpose === 'overview')
      return command(
        { action: 'upsert', record: { id: context.record.id, overview: get(form, 'body') } },
        generation
      );
    if (purpose === 'withdraw')
      return command(
        {
          action: 'upsert',
          record: {
            id: context.record.id,
            state: 'withdrawn',
            withdrawalReason: get(form, 'reason'),
          },
        },
        generation
      );
    if (purpose === 'verify-identity')
      return command(
        { action: 'verifyIdentity', recordId: context.record.id, reason: get(form, 'reason') },
        generation
      );
    if (purpose === 'merge')
      return command(
        {
          action: 'mergePeople',
          fromId: context.record.id,
          intoId: get(form, 'intoId'),
          reason: get(form, 'reason'),
        },
        generation
      );
    if (purpose === 'conflict')
      return api('/api/contributions', {
        operationId: crypto.randomUUID(),
        ontologyId: state.ontology,
        kind: 'conflict',
        targetId: context.record.id,
        summary: get(form, 'summary'),
        knownTimes: { text: get(form, 'knownTimes') },
        evidence: context.evidence,
        submittedBy: '用户',
      });
    if (purpose === 'resolve') {
      const proposal = context.proposal,
        adjustments = [proposal.originalId, proposal.alternativeId].map((id, index) => ({
          id,
          scope: { ...record(id).scope, label: get(form, `scope-${index}`) },
          validFrom: get(form, `from-${index}`) || null,
          validTo: get(form, `to-${index}`) || null,
          ...(index === 1 && form.has('exception') ? { exceptionOf: proposal.originalId } : {}),
        }));
      return command(
        {
          action: 'resolveConflict',
          proposalId: proposal.id,
          choice: get(form, 'choice'),
          reason: get(form, 'reason'),
          adjustments,
          exceptionAcknowledged: form.has('exception'),
        },
        generation
      );
    }
    if (purpose === 'source') {
      const files = form.getAll('images').filter(file => file instanceof File && file.size);
      if (files.length > 12) throw Error('一次最多添加 12 张图片');
      const images = await Promise.all(
        files.map(
          file =>
            new Promise((resolve, reject) => {
              if (file.size > 10 * 1024 * 1024) return reject(Error('单张图片最多 10 MB'));
              const reader = new FileReader();
              reader.onload = () =>
                resolve({ name: file.name, data: String(reader.result).split(',')[1] });
              reader.onerror = () => reject(Error('图片读取失败'));
              reader.readAsDataURL(file);
            })
        )
      );
      return api('/api/sources', {
        kind: get(form, 'sourceKind'),
        ontologyId: state.ontology,
        title: get(form, 'title'),
        url: get(form, 'url'),
        text: get(form, 'text'),
        images,
      });
    }
    if (purpose === 'person-link')
      return api('/api/people/link', { id: get(form, 'personId'), ontologyId: state.ontology });
    if (purpose === 'agent-run')
      return api('/api/agent/run', {
        ontologyId: state.ontology,
        taskType: get(form, 'taskType'),
        projectId: get(form, 'projectId') || null,
        sourceIds: form.getAll('sourceIds'),
        instruction: get(form, 'instruction'),
        refresh: form.has('refresh'),
        force: form.has('force'),
        requestId: context.requestId || (context.requestId = crypto.randomUUID()),
      });
    if (purpose === 'archive-stale')
      return api('/api/proposals/archive-stale', { ontologyId: state.ontology });
    if (purpose === 'agent-directed')
      return api('/api/agent/control', {
        id: context.key,
        action: 'continue',
        instruction: get(form, 'instruction'),
      });
    if (purpose === 'agent-instruct')
      return api('/api/agent/control', {
        id: context.key,
        action: 'instruct',
        instruction: get(form, 'instruction'),
      });
  }
  modal.addEventListener('submit', async event => {
    event.preventDefault();
    if (!context) return;
    const form = event.target,
      errorNode = form.querySelector('.form-error'),
      submit = form.querySelector('[type="submit"]');
    errorNode.textContent = '';
    const originalText = submit.textContent;
    submit.disabled = true;
    submit.textContent = '正在保存…';
    remember();
    try {
      const purpose = context.purpose,
        createdOntologyId =
          purpose === 'edit' && context.record?.kind === 'ontology' && !record(context.record.id)
            ? context.record.id
            : '',
        advanceReview = purpose === 'review' || purpose === 'resolve',
        queueIndex = advanceReview
          ? state.data.proposals
              .filter(p => p.state === 'pending')
              .findIndex(p => p.id === context.proposal?.id)
          : -1,
        result = await save(new FormData(form));
      close(true);
      if (createdOntologyId) state.ontology = createdOntologyId;
      await load();
      toast(
        purpose === 'agent-directed'
          ? '已提交定向修订'
          : purpose === 'archive-stale'
            ? '已清理旧草稿'
            : purpose === 'agent-run'
              ? '任务已启动，后台继续执行'
              : createdOntologyId
                ? '本体已创建'
                : '已保存'
      );
      if (purpose === 'agent-run') go('agents', result.id);
      if (purpose === 'person-link')
        go('library', result.personId, {
          subview: 'explore',
          kind: 'person',
          filter: record(result.personId)?.name || '',
          page: 0,
        });
      if (advanceReview) {
        go('agents', '', { agentTab: 'runs' });
      }
    } catch (error) {
      errorNode.textContent = error.message;
      if (context?.proposal)
        errorNode.insertAdjacentHTML(
          'afterend',
          b(
            '保留草稿并重新读取',
            'reload-review',
            `data-id="${e(context.proposal.id)}"`,
            'inline-action'
          )
        );
      errorNode.setAttribute('tabindex', '-1');
      errorNode.focus();
    } finally {
      submit.disabled = false;
      submit.textContent = originalText;
    }
  });
  function refreshClaimRelationSelects(override = {}) {
    const supSelect = modal.querySelector('select[name="supersedes"]');
    const excSelect = modal.querySelector('select[name="exceptionOf"]');
    if (!supSelect && !excSelect) return;
    const query = modal.querySelector('[data-claim-relation-filter]')?.value || '';
    const currentSup =
      override.supersedes ??
      (supSelect ? [...supSelect.selectedOptions].map(opt => opt.value).filter(Boolean) : []);
    const currentExc = override.exceptionOf ?? (excSelect?.value || '');
    const draftItem = {
      ...(context?.record || {}),
      objectId: modal.querySelector('[name="objectId"]')?.value ?? context?.record?.objectId ?? '',
      fromId: modal.querySelector('[name="fromId"]')?.value ?? context?.record?.fromId ?? '',
      toId: modal.querySelector('[name="toId"]')?.value ?? context?.record?.toId ?? '',
      personId: modal.querySelector('[name="personId"]')?.value ?? context?.record?.personId ?? '',
      roleId: modal.querySelector('[name="roleId"]')?.value ?? context?.record?.roleId ?? '',
      orgUnitId:
        modal.querySelector('[name="orgUnitId"]')?.value ?? context?.record?.orgUnitId ?? '',
      supersedes: currentSup,
      exceptionOf: currentExc,
    };
    const { options: claimChoices } = filterClaimRelationOptions(
      state.data.records,
      draftItem,
      query
    );
    const supSet = new Set(currentSup);
    if (supSelect) {
      supSelect.innerHTML = claimChoices
        .map(
          ([id, label]) =>
            `<option value="${e(id)}" ${supSet.has(id) ? 'selected' : ''}>${e(label)}</option>`
        )
        .join('');
    }
    if (excSelect) {
      excSelect.innerHTML =
        '<option value="">不作为既有规则的例外</option>' +
        claimChoices
          .map(
            ([id, label]) =>
              `<option value="${e(id)}" ${currentExc === id ? 'selected' : ''}>${e(label)}</option>`
          )
          .join('');
    }
  }
  modal.addEventListener('input', event => {
    if (event.target.matches('[data-claim-relation-filter]')) {
      refreshClaimRelationSelects();
      return;
    }
    remember();
  });
  modal.addEventListener('change', event => {
    const node = event.target;
    if (node.dataset.directedSnippet) {
      const textarea = modal.querySelector('[name="instruction"]');
      if (textarea) {
        const snippet = node.dataset.directedSnippet;
        const lines = textarea.value
          .split('\n')
          .map(line => line.trim())
          .filter(Boolean);
        if (node.checked && !lines.includes(snippet)) {
          lines.push(snippet);
          textarea.value = lines.join('\n');
        } else if (!node.checked && lines.includes(snippet)) {
          textarea.value = lines.filter(line => line !== snippet).join('\n');
        }
      }
    }
    if (['objectId', 'fromId', 'toId', 'personId', 'roleId', 'orgUnitId'].includes(node.name)) {
      refreshClaimRelationSelects();
    }
    if (node.name === 'evidenceBlock') {
      const block = context.citationPage?.blocks.find(block => block.id === node.value);
      if (block) modal.querySelector('[name="evidenceQuote"]').value = block.text.slice(0, 800);
    }
    if (node.name === 'claimType' || node.name === 'entityKind') {
      const form = new FormData(modal.querySelector('form')),
        next = collectRecord(form);
      if (node.name === 'entityKind') {
        next.kind = node.value;
        next.fields = {};
        next.ontologyId = node.value === 'person' ? undefined : state.ontology;
        next.ontologyIds = node.value === 'person' ? [state.ontology] : undefined;
      }
      sessionStorage.removeItem(draftKey());
      edit(next, context.purpose);
    }
    if (node.name === 'fromId') {
      const relations =
          types().find(type => type.typeKey === record(node.value)?.kind)?.relations || [],
        selector = modal.querySelector('[name="relationType"]');
      selector.innerHTML =
        '<option value="">请选择</option>' +
        relations.map(rel => `<option value="${e(rel.key)}">${e(rel.label)}</option>`).join('');
    }
    remember();
  });
  modal.addEventListener('cancel', event => {
    event.preventDefault();
    close();
  });
  modal.addEventListener('keydown', event => {
    trapDialogFocus(modal, event);
    if (event.key !== 'Enter' || isComposingKey(event)) return;
    const action = event.target.closest('.search-field')?.querySelector('button[type="button"]');
    if (action && event.target.matches('input[type="search"]')) {
      event.preventDefault();
      action.click();
    }
  });
  return { handle, close, openExtraction: extraction.open };
}
