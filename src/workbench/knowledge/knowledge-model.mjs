import { KNOWLEDGE_TYPES } from './knowledge-schema.mjs';
import { createHash } from 'node:crypto';

export const SCHEMA_VERSION = 2;
export const CLAIM_STATES = ['adopted', 'contested', 'superseded', 'withdrawn'];
export const SYSTEM_KINDS = ['schema', 'type', 'ontology', 'project', 'claim'];
export const FIELD_TYPES = [
  'text',
  'number',
  'boolean',
  'date',
  'choice',
  'reference',
  'referenceList',
];
export const plain = value =>
  String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
export const canonical = value =>
  JSON.stringify(value, (_key, item) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(
          Object.keys(item)
            .sort()
            .map(key => [key, item[key]])
        )
      : item
  );
export const digest = value =>
  createHash('sha256')
    .update(typeof value === 'string' ? value : canonical(value))
    .digest('hex');
export const validId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(value);
export class KnowledgeError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}
const fail = message => {
  throw new KnowledgeError(message);
};

const field = (key, label, type = 'text', extra = {}) => ({ key, label, type, ...extra });
const relation = (key, label, targetTypes) => ({ key, label, targetTypes });
export const BUILTIN_TYPES = [
  {
    typeKey: 'concept',
    name: '词条',
    description: '业务术语、主题与规则的组织入口',
    shape: 'round-rectangle',
    fields: [field('category', '知识分类')],
    relations: [
      relation('related', '关联', ['concept', 'role', 'orgUnit']),
      relation('contains', '包含', ['concept']),
    ],
  },
  {
    typeKey: 'person',
    name: '人员',
    description: '来源中出现的人员名册；身份与任职分别核实',
    shape: 'ellipse',
    fields: [field('openId', '飞书身份')],
    relations: [relation('related', '关联', ['person', 'concept'])],
    evidenceRequired: false,
  },
  {
    typeKey: 'role',
    name: '角色',
    description: '职责角色；由谁承担通过任职知识条目记录',
    shape: 'round-rectangle',
    fields: [],
    relations: [
      relation('responsible_for', '负责', ['concept']),
      relation('related', '关联', ['role', 'concept']),
    ],
  },
  {
    typeKey: 'orgUnit',
    name: '组织单元',
    description: '行业、职能团队或合作方等业务单元，具体分类来自资料',
    shape: 'diamond',
    fields: [field('unitType', '单元类别')],
    relations: [
      relation('parent', '隶属', ['orgUnit']),
      relation('related', '协作', ['orgUnit', 'role']),
    ],
  },
].map(type => ({
  ...type,
  id: `type-${type.typeKey}`,
  kind: 'type',
  body: type.description,
  lifecycle: 'active',
  evidenceRequired: type.evidenceRequired !== false,
  builtin: true,
  version: 1,
}));

export function registry(records) {
  return records.filter(record => record.kind === 'type');
}

export function inOntology(record, ontologyId) {
  if (record.kind === 'schema' || record.kind === 'type') return true;
  if (record.kind === 'ontology') return record.id === ontologyId;
  return record.ontologyId === ontologyId || record.ontologyIds?.includes(ontologyId);
}

export function recordRefs(record) {
  if (record.kind === 'claim')
    return [
      ...new Set(
        [
          record.objectId,
          record.personId,
          record.roleId,
          record.orgUnitId,
          record.fromId,
          record.toId,
          record.scope?.orgUnitId,
          record.scope?.activityObjectId,
          record.projectId,
          ...(record.supersedes || []),
          record.exceptionOf,
        ].filter(Boolean)
      ),
    ];
  if (record.kind === 'project') return record.objectIds || [];
  return [];
}

export function validDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

const dateFormats = new Map();
export function dateInZone(now = new Date(), timeZone = 'Asia/Shanghai') {
  if (!dateFormats.has(timeZone))
    dateFormats.set(
      timeZone,
      new Intl.DateTimeFormat('en-CA', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      })
    );
  return dateFormats.get(timeZone).format(now);
}

export function applicability(claim, now = new Date()) {
  const from = claim.validFrom || null,
    to = claim.validTo || null;
  if (!from && !to) return { status: 'unspecified', label: claim.timeText || '适用时间未注明' };
  const today = dateInZone(now, claim.timeZone || 'UTC');
  // A date without a time zone is not enough to resolve a boundary day.
  if (!claim.timeZone && [from, to].includes(today))
    return { status: 'uncertain', label: '日期边界的时区未注明' };
  if (from && today < from) return { status: 'future', label: `${from} 起适用` };
  if (to && today > to) return { status: 'historical', label: `${to} 前适用` };
  return { status: 'current', label: `${from || '起始未注明'} 至 ${to || '结束未注明'}` };
}

export function semanticClaim(claim) {
  return {
    text: plain(claim.text),
    claimType: claim.claimType || 'fact',
    ontologyId: claim.ontologyId,
    projectId: claim.projectId || null,
    objectId: claim.objectId || null,
    personId: claim.personId || null,
    roleId: claim.roleId || null,
    orgUnitId: claim.orgUnitId || null,
    fromId: claim.fromId || null,
    toId: claim.toId || null,
    relationType: claim.relationType || null,
    ...(claim.organizationRefs?.length ? { organizationRefs: claim.organizationRefs } : {}),
    ...(claim.organizationUse === 'current' ? { organizationUse: 'current' } : {}),
    scope: claim.scope || {},
    validFrom: claim.validFrom || null,
    validTo: claim.validTo || null,
    timeZone: claim.timeZone || null,
    timeText: claim.timeText || '',
    exceptionOf: claim.exceptionOf || null,
  };
}

export function claimFingerprint(claim) {
  return digest(semanticClaim(claim));
}

// Old publications can still carry fact-check metadata. Current readers use adoption and applicability.
export function currentKnowledgeRecord(record) {
  if (record.kind !== 'claim') return record;
  const { confirmedAt, confirmedBy, confirmation, confirmationHistory, verification, ...current } =
    record;
  return current;
}

export function effectiveClaims(
  records,
  { ontologyId, projectId = null, objectId, now = new Date(), includeAll = false } = {}
) {
  const all = records.filter(
    record => record.kind === 'claim' && (!ontologyId || record.ontologyId === ontologyId)
  );
  const scoped =
    projectId === 'all' ? all : all.filter(claim => (claim.projectId || null) === projectId);
  const activeReplacements = scoped.filter(
    claim =>
      claim.state === 'adopted' &&
      !['future', 'historical', 'uncertain'].includes(applicability(claim, now).status)
  );
  const superseded = new Set(activeReplacements.flatMap(claim => claim.supersedes || []));
  return scoped
    .filter(claim => !objectId || recordRefs(claim).includes(objectId))
    .map(claim => {
      const time = applicability(claim, now);
      const effectiveState = superseded.has(claim.id) ? 'superseded' : claim.state;
      const usable =
        effectiveState === 'adopted' &&
        !['historical', 'future', 'uncertain'].includes(time.status);
      return { ...currentKnowledgeRecord(claim), effectiveState, applicability: time, usable };
    })
    .filter(claim => includeAll || claim.usable);
}

export function compareContexts(left, right) {
  if (left.ontologyId !== right.ontologyId)
    return { kind: 'different_scope', reason: '属于不同本体' };
  if ((left.projectId || null) !== (right.projectId || null)) {
    if (left.projectId && right.projectId)
      return { kind: 'different_scope', reason: '属于不同项目' };
    return { kind: 'needs_review', reason: '通用知识与项目做法可能构成例外，需要核对依据' };
  }
  if (
    (left.validTo && right.validFrom && left.validTo < right.validFrom) ||
    (right.validTo && left.validFrom && right.validTo < left.validFrom)
  )
    return { kind: 'historical_change', reason: '明确的适用日期不重叠' };
  if (left.scope?.orgUnitId !== right.scope?.orgUnitId)
    return { kind: 'needs_review', reason: '组织范围可能不同、包含或重叠，需核对单元关系' };
  if (canonical(left.scope || {}) !== canonical(right.scope || {}))
    return { kind: 'needs_review', reason: '适用范围的描述不同，需要核对是否重叠' };
  if (claimFingerprint(left) === claimFingerprint(right))
    return { kind: 'consistent', reason: '知识条目的对象、表述、时间与范围一致' };
  return { kind: 'needs_review', reason: '仅凭记录时间不能解释差异，需要核对事实、范围与适用时间' };
}

export function validateType(type, records) {
  if (type.shape && !['round-rectangle', 'ellipse', 'diamond', 'hexagon'].includes(type.shape))
    fail('类别图形无效');
  if (!/^[a-z][a-zA-Z0-9_]{1,48}$/.test(type.typeKey || '') || SYSTEM_KINDS.includes(type.typeKey))
    fail('类别标识无效或使用了系统保留名称');
  if (
    records.some(
      other => other.kind === 'type' && other.id !== type.id && other.typeKey === type.typeKey
    )
  )
    fail('类别标识已存在');
  if (!['experimental', 'active', 'deprecated'].includes(type.lifecycle)) fail('知识结构状态无效');
  if (
    type.lifecycle === 'deprecated' &&
    (!plain(type.deprecationReason) || !plain(type.replacementType))
  )
    fail('弃用类别需要说明原因和替代类别');
  if (
    type.replacementType &&
    !records.some(
      other =>
        other.kind === 'type' && other.typeKey === type.replacementType && other.id !== type.id
    )
  )
    fail('替代类别不存在');
  if (!Array.isArray(type.fields) || type.fields.length > 40)
    fail('字段定义应为不超过 40 项的列表');
  const seen = new Set();
  for (const definition of type.fields) {
    if (
      !/^[a-zA-Z][a-zA-Z0-9_]{0,48}$/.test(definition.key || '') ||
      seen.has(definition.key) ||
      !plain(definition.label) ||
      !FIELD_TYPES.includes(definition.type)
    )
      fail('字段标识、名称或类型无效');
    seen.add(definition.key);
    if (
      definition.type === 'choice' &&
      (!Array.isArray(definition.options) ||
        !definition.options.length ||
        definition.options.some(value => typeof value !== 'string'))
    )
      fail('选项字段需要提供有效选项');
    if (
      ['reference', 'referenceList'].includes(definition.type) &&
      !Array.isArray(definition.targetTypes)
    )
      fail('关联字段需要指定允许的类别');
  }
  if (!Array.isArray(type.relations || [])) fail('关系定义无效');
  const keys = new Set();
  for (const rel of type.relations || []) {
    if (
      !validId(rel.key) ||
      keys.has(rel.key) ||
      !plain(rel.label) ||
      !Array.isArray(rel.targetTypes) ||
      !rel.targetTypes.length
    )
      fail('关系名称或允许的终点无效');
    if (
      rel.targetTypes.some(
        key => !records.some(other => other.kind === 'type' && other.typeKey === key)
      )
    )
      fail('关系引用了不存在的类别');
    keys.add(rel.key);
  }
}

export function validateRecord(record, records, { existing = null } = {}) {
  if (!record || !validId(record.id) || typeof record.kind !== 'string') fail('对象标识或类别无效');
  if (typeof record.name !== 'string' || !record.name.trim() || record.name.length > 200)
    fail('名称需要 1–200 个字');
  if (typeof record.body !== 'string' || record.body.length > 50000) fail('正文过长或格式无效');
  if (record.kind === 'schema') {
    if (record.version !== SCHEMA_VERSION) fail('知识架构版本不兼容');
    return;
  }
  if (record.kind === 'type') {
    validateType(record, records);
    return;
  }
  if (record.kind === 'ontology') {
    if (
      records.some(
        other =>
          other.kind === 'ontology' &&
          other.id !== record.id &&
          other.name.trim() === record.name.trim()
      )
    )
      fail('已有同名本体');
    if (
      record.overview !== undefined &&
      (typeof record.overview !== 'string' || record.overview.length > 50000)
    )
      fail('综述需要是 50000 字以内的 Markdown 正文');
    if (
      record.overviewQuestions !== undefined &&
      (!Array.isArray(record.overviewQuestions) ||
        record.overviewQuestions.some(
          g =>
            !g ||
            typeof g.section !== 'string' ||
            !g.section.trim() ||
            typeof g.question !== 'string' ||
            !g.question.trim() ||
            !Array.isArray(g.claimIds) ||
            !g.claimIds.length ||
            g.claimIds.some(id => !validId(id))
        ))
    )
      fail('综述问题需要有效的问句、分项和知识编号');
    if (!Array.isArray(record.guideRefs || [])) fail('指南引用格式无效');
    for (const id of record.guideRefs || [])
      if (
        !records.some(
          other =>
            other.id === id &&
            inOntology(other, record.id) &&
            !['schema', 'type', 'ontology'].includes(other.kind)
        )
      )
        fail('指南引用不在当前本体');
    return;
  }
  const ontology = id => records.some(other => other.id === id && other.kind === 'ontology');
  if (record.kind === 'person') {
    if (
      !Array.isArray(record.ontologyIds) ||
      !record.ontologyIds.length ||
      record.ontologyIds.some(id => !ontology(id))
    )
      fail('人员需要关联有效本体');
  } else if (!ontology(record.ontologyId)) fail('本体不存在');
  if (record.kind === 'project') {
    if (!['active', 'archived', 'deleted'].includes(record.status)) fail('项目状态无效');
    if (!Array.isArray(record.sourceIds || []) || !Array.isArray(record.objectIds || []))
      fail('项目引用格式无效');
    for (const id of record.objectIds || [])
      if (
        !records.some(
          other =>
            other.id === id &&
            inOntology(other, record.ontologyId) &&
            !SYSTEM_KINDS.includes(other.kind)
        )
      )
        fail('项目引用的业务对象不存在');
    return;
  }
  if (record.kind === 'claim') {
    if (
      !CLAIM_STATES.includes(record.state) ||
      !KNOWLEDGE_TYPES.some(type => type.key === record.claimType)
    )
      fail('知识条目状态或类型无效');
    if (
      record.termDefinition != null &&
      (typeof record.termDefinition !== 'boolean' ||
        (record.termDefinition && record.claimType !== 'fact'))
    )
      fail('只有事实与规则可标记为术语释义');
    if (!plain(record.text) || record.text.length > 12000)
      fail('知识条目需要明确的事实表述，最多 12000 字');
    if (!record.scope || Array.isArray(record.scope) || typeof record.scope !== 'object')
      fail('适用范围必须是结构化范围');
    if (
      record.organizationUse != null &&
      !['current', 'historical'].includes(record.organizationUse)
    )
      fail('请选择当前协作或历史引用');
    if (record.organizationUse === 'current' && !record.organizationRefs?.length)
      fail('指导当前协作的知识请引用已核对的分工');
    if (
      record.projectId &&
      !records.some(
        other =>
          other.id === record.projectId &&
          other.kind === 'project' &&
          other.ontologyId === record.ontologyId
      )
    )
      fail('知识条目的归属项目不存在');
    const object = (id, kind) =>
      records.find(
        other =>
          other.id === id &&
          (kind
            ? other.kind === kind
            : !SYSTEM_KINDS.includes(other.kind) &&
              records.some(type => type.kind === 'type' && type.typeKey === other.kind)) &&
          inOntology(other, record.ontologyId)
      );
    if (record.objectId && !object(record.objectId))
      fail('知识条目对应对象必须是本体中的业务对象，不能使用项目或其他系统记录');
    if (
      record.projectId &&
      records.find(other => other.id === record.projectId)?.status === 'deleted' &&
      existing?.projectId !== record.projectId
    )
      fail('不能新增到已删除的项目；已有知识和适用范围继续保留');
    if (record.scope.orgUnitId && !object(record.scope.orgUnitId, 'orgUnit'))
      fail('适用组织单元不存在');
    if (record.scope.activityObjectId) {
      const activity = object(record.scope.activityObjectId);
      if (!activity || ['orgUnit', 'person', 'role'].includes(activity.kind))
        fail('适用届次须指向本体中的活动对象');
    }
    if (record.claimType === 'assignment') {
      if (
        KNOWLEDGE_TYPES.find(type => type.key === 'assignment').references.some(
          ref => !object(record[ref.key], ref.kind)
        )
      )
        fail('任职需要当前本体中的人员、角色和组织单元');
    } else if (record.claimType === 'relation') {
      const from = object(record.fromId),
        to = object(record.toId);
      if (!from || !to || from.id === to.id) fail('关系两端需要有效且不同的对象');
      const type = records.find(item => item.kind === 'type' && item.typeKey === from.kind);
      if (
        !type?.relations?.some(
          rel => rel.key === record.relationType && rel.targetTypes.includes(to.kind)
        )
      )
        fail('知识结构不允许这一关系或终点类别');
      if (record.relationType === 'parent') {
        const candidates = records.filter(
          item =>
            item.kind === 'claim' &&
            item.relationType === 'parent' &&
            item.ontologyId === record.ontologyId &&
            (item.projectId || null) === (record.projectId || null)
        );
        const dates = [
          new Date(),
          ...candidates
            .map(item => item.validFrom)
            .filter(validDate)
            .map(day => new Date(`${day}T12:00:00Z`)),
        ];
        for (const at of dates) {
          const active = effectiveClaims(records, {
            ontologyId: record.ontologyId,
            projectId: record.projectId || null,
            now: at,
          }).filter(item => item.relationType === 'parent');
          const parents = new Map();
          for (const item of active) {
            if (parents.has(item.fromId) && parents.get(item.fromId) !== item.toId)
              fail('同一适用期间组织单元只能有一个上级，请通过替代原知识条目调整');
            parents.set(item.fromId, item.toId);
          }
          for (const start of parents.keys()) {
            let node = start;
            const visited = new Set();
            while (node) {
              if (visited.has(node)) fail('组织从属不能形成循环');
              visited.add(node);
              node = parents.get(node);
            }
          }
        }
      }
    } else if (!record.objectId) fail('事实知识条目需要关联一个业务对象');
    for (const key of ['validFrom', 'validTo'])
      if (record[key] && !validDate(record[key])) fail('适用日期需要真实的 YYYY-MM-DD 日期');
    if (record.validFrom && record.validTo && record.validTo < record.validFrom)
      fail('结束日期不能早于开始日期');
    if (record.timeZone) {
      try {
        dateInZone(new Date(), record.timeZone);
      } catch {
        fail('适用时区无效');
      }
    }
    if (!Array.isArray(record.supersedes || [])) fail('替代关系格式无效');
    for (const id of [
      ...(record.supersedes || []),
      ...(record.exceptionOf ? [record.exceptionOf] : []),
    ]) {
      const old = object(id, 'claim');
      if (!old || id === record.id) fail('被替代或引用的知识条目不存在');
      if (
        record.supersedes?.includes(id) &&
        ((old.projectId || null) !== (record.projectId || null) ||
          canonical(old.scope) !== canonical(record.scope))
      )
        fail('替代知识条目必须保持同一容器和适用范围；局部例外请明确引用原规则');
    }
    const visit = (id, path = new Set()) => {
      if (path.has(id)) fail('知识条目替代关系不能形成循环');
      const next = new Set([...path, id]);
      for (const prior of records.find(item => item.id === id)?.supersedes || [])
        visit(prior, next);
    };
    visit(record.id);
    return;
  }
  const type = records.find(item => item.kind === 'type' && item.typeKey === record.kind);
  if (!type) fail('知识结构中没有这一类别');
  if (type.lifecycle === 'deprecated' && !existing) fail('该类别已经弃用，不能新增对象');
  if (
    !Array.isArray(record.aliases || []) ||
    record.aliases?.some(value => typeof value !== 'string' || value.length > 200)
  )
    fail('别名格式无效');
  if (!record.fields || typeof record.fields !== 'object' || Array.isArray(record.fields))
    fail('对象字段格式无效');
  for (const key of Object.keys(record.fields))
    if (!type.fields.some(definition => definition.key === key))
      fail(`知识结构没有定义字段：${key}`);
  for (const definition of type.fields) {
    const value = record.fields[definition.key];
    if (value === undefined || value === null || value === '') {
      if (definition.required) fail(`请填写${definition.label}`);
      continue;
    }
    if (definition.type === 'text' && (typeof value !== 'string' || value.length > 10000))
      fail(`${definition.label}应为文字`);
    if (definition.type === 'number' && (typeof value !== 'number' || !Number.isFinite(value)))
      fail(`${definition.label}应为数字`);
    if (definition.type === 'boolean' && typeof value !== 'boolean')
      fail(`${definition.label}应为是或否`);
    if (definition.type === 'date' && !validDate(value)) fail(`${definition.label}应为有效日期`);
    if (definition.type === 'choice' && !definition.options.includes(value))
      fail(`${definition.label}不在允许选项中`);
    if (definition.type === 'reference' || definition.type === 'referenceList') {
      const ids = definition.type === 'reference' ? [value] : value;
      if (
        !Array.isArray(ids) ||
        ids.some(
          id =>
            !records.some(
              other =>
                other.id === id &&
                definition.targetTypes.includes(other.kind) &&
                (record.kind === 'person'
                  ? record.ontologyIds.some(oid => inOntology(other, oid))
                  : inOntology(other, record.ontologyId))
            )
        )
      )
        fail(`${definition.label}引用了无效对象`);
    }
  }
  if (record.kind === 'person') {
    const identity = record.fields.openId;
    if (identity && !/^ou_[a-zA-Z0-9_-]+$/.test(identity)) fail('飞书身份格式无效');
    if (record.sharedPersonId && record.sharedPersonId !== record.id)
      fail('共享人员标识需要与目录一致');
    const sameAccount = other =>
      record.sharedAccounts && other.sharedAccounts
        ? record.sharedAccounts.some(a =>
            other.sharedAccounts.some(b =>
              ['provider', 'tenant', 'scope', 'openId'].every(key => a[key] === b[key])
            )
          )
        : identity && other.fields?.openId === identity;
    if (
      records.some(
        other =>
          other.kind === 'person' &&
          other.id !== record.id &&
          !other.mergedInto &&
          sameAccount(other)
      )
    )
      fail('该飞书身份已存在，请复用已有人员；身份合并需要人工确认');
  }
}

export function adoptionPolicy(
  record,
  existing,
  { actor = 'agent', verification = null, autoPublish = false } = {}
) {
  if (actor === 'human') return { review: [], notices: [] };
  const review = [],
    notices = [];
  if (record.kind === 'type') review.push('知识结构变更需要人工确认');
  if (record.kind === 'schema') review.push('系统架构不能由 Agent 修改');
  if (
    record.kind === 'ontology' &&
    existing?.guideHumanModified &&
    ['name', 'body', 'guideRefs'].some(key => canonical(record[key]) !== canonical(existing[key]))
  )
    review.push('指南包含人工修改');
  if (
    record.kind === 'ontology' &&
    existing?.overviewMeta?.humanModified &&
    record.overview !== existing.overview
  )
    review.push('综述包含人工修改');
  if (
    record.kind === 'person' &&
    existing &&
    (canonical(record.fields?.openId) !== canonical(existing.fields?.openId) ||
      record.name !== existing.name ||
      record.mergedInto !== existing.mergedInto)
  )
    review.push('人员身份变更或合并');
  if (record.kind === 'claim') {
    if (
      record.claimType === 'assignment' &&
      (!existing || claimFingerprint(record) !== claimFingerprint(existing))
    )
      review.push('新增或变更任职');
    if (['withdrawn', 'superseded'].includes(record.state) && record.state !== existing?.state)
      review.push('撤回或替代已采纳结论');
    if (
      record.supersedes?.length &&
      canonical(record.supersedes) !== canonical(existing?.supersedes || [])
    )
      review.push('替代已采纳结论');
    if (existing && claimFingerprint(record) !== claimFingerprint(existing)) {
      if (autoPublish) {
        if (existing.provenance === 'human') review.push('修改了人工编辑过的内容');
        else if ((record.evidence || []).length < (existing.evidence || []).length)
          review.push('删减了原有依据');
      } else {
        review.push('已采纳事实的含义、范围或时间发生变化');
      }
    }
    if (record.state === 'contested') review.push('分歧需要裁决');
    if (existing && record.state !== existing.state) review.push('改变已采纳知识条目的使用状态');
    if (record.scopeUncertain || record.timeUncertain || record.permanenceUncertain)
      review.push('范围、适用时间或长期性尚不明确');
    if (record.promotionOf && !verification?.reusable)
      review.push('项目经验的长期适用依据尚不充分');
    if (record.promotionOf && verification?.reusable) notices.push('项目经验沉淀');
    if (
      existing &&
      claimFingerprint(record) === claimFingerprint(existing) &&
      canonical(record.evidence) !== canonical(existing.evidence)
    )
      notices.push('原文引用已更新');
  }
  if (
    existing &&
    !['claim', 'ontology', 'type'].includes(record.kind) &&
    ['name', 'body', 'fields', 'retrospective', 'status'].some(
      key => canonical(record[key]) !== canonical(existing[key])
    )
  )
    review.push(
      existing.provenance === 'human' ? '人工维护内容发生变化' : '已有对象的含义或使用状态发生变化'
    );
  if (!existing && ['role', 'orgUnit'].includes(record.kind))
    notices.push(record.kind === 'role' ? '新增角色' : '新增组织单元');
  return { review: [...new Set(review)], notices: [...new Set(notices)] };
}

export function classifyPublishableRecords(
  records,
  currentById,
  { automaticEnabled = false } = {}
) {
  if (!automaticEnabled) {
    return { category: 'manual_policy', label: '待人工发布', reason: '当前本体未开启自动发布' };
  }
  const reasons = [];
  let hasHuman = false;
  let hasEvidenceReduced = false;
  for (const r of records || []) {
    const existing = currentById.get(r.id);
    if (
      existing?.provenance === 'human' ||
      existing?.guideHumanModified ||
      existing?.overviewMeta?.humanModified
    ) {
      hasHuman = true;
    }
    if (
      r.kind === 'claim' &&
      existing &&
      (r.evidence || []).length < (existing.evidence || []).length
    ) {
      hasEvidenceReduced = true;
    }
    for (const item of adoptionPolicy(r, existing, { autoPublish: true }).review) {
      if (!reasons.includes(item)) reasons.push(item);
    }
  }
  if (hasHuman) {
    return {
      category: 'human_edited',
      label: '涉及人工内容',
      reason: reasons[0] || '修改了人工维护过的内容',
    };
  }
  if (hasEvidenceReduced) {
    return {
      category: 'evidence_reduced',
      label: '删减原有依据',
      reason: reasons[0] || '新版本减少了原有原文依据',
    };
  }
  return {
    category: 'protected',
    label: '高风险或受保护项',
    reason: reasons[0] || '涉及受保护对象或需人工确认的规则变更',
  };
}

export function linkedGroups(records, { publishedIds = null } = {}) {
  const byId = new Map(records.map(record => [record.id, record]));
  const adjacency = new Map(records.map(record => [record.id, new Set()]));
  const types = records.filter(record => record.kind === 'type');
  for (const record of records)
    for (const id of [
      ...recordRefs(record),
      ...types.filter(type => type.typeKey === record.kind).map(type => type.id),
      ...Object.values(record.fields || {})
        .flat()
        .filter(value => typeof value === 'string'),
    ])
      if (byId.has(id) && !(publishedIds?.has(id) && byId.get(id)?.kind !== 'type')) {
        adjacency.get(record.id).add(id);
        adjacency.get(id).add(record.id);
      }
  const seen = new Set(),
    groups = [];
  for (const record of records) {
    if (seen.has(record.id)) continue;
    const group = [],
      queue = [record.id];
    while (queue.length) {
      const id = queue.shift();
      if (seen.has(id)) continue;
      seen.add(id);
      group.push(byId.get(id));
      queue.push(...adjacency.get(id));
    }
    groups.push(group);
  }
  return groups;
}

export function boundedPage(items, { offset = 0, maxBytes, maxItems = 30, wrapper = {} } = {}) {
  offset = Math.max(0, Math.trunc(Number(offset) || 0));
  // Existing source readers use a smaller response budget for split original records.
  const splitSource =
    wrapper.sourceId &&
    wrapper.snapshotId &&
    items
      .slice(offset, offset + maxItems)
      .some(item => typeof item?.jsonFragment === 'string' && item.parts > 1);
  const byteLimit = maxBytes === undefined ? (splitSource ? 12000 : 36000) : maxBytes;
  const page = [];
  while (offset + page.length < items.length && page.length < maxItems) {
    const next = items[offset + page.length];
    const value = {
      ...wrapper,
      items: [...page, next],
      offset,
      nextOffset: offset + page.length + 1,
      total: items.length,
    };
    if (Buffer.byteLength(JSON.stringify(value)) > byteLimit) {
      if (!page.length)
        throw new KnowledgeError('单项内容超过页面容量，请使用详情或原文分段读取', 413);
      break;
    }
    page.push(next);
  }
  return {
    ...wrapper,
    items: page,
    offset,
    nextOffset: offset + page.length < items.length ? offset + page.length : null,
    total: items.length,
  };
}
