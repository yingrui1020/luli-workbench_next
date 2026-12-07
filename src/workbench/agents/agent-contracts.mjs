import { directoryGuidance, directoryOwnsOrganization } from '../../people/organization-scope.mjs';
import { canonical, sha, AppError } from '../../shared/storage-utils.mjs';
import { readFileSync } from 'node:fs';

export const DEFAULT_MODEL = 'gpt-6.1-sol';
export const DEFAULT_EFFORT = 'high';
export const COORDINATOR_DEFAULT_MODEL = 'gpt-6.2-sol';
export const COORDINATOR_DEFAULT_EFFORT = 'xhigh';
export const LIGHT_VERIFIER_DEFAULT_MODEL = 'gpt-6.2-sol';
export const LIGHT_VERIFIER_DEFAULT_EFFORT = 'xhigh';

const plainLanguage =
  '用词通俗准确，语气自然、适度正式。保留必要术语的原名，首次出现时用一句话解释。背景原理和实现细节按用户需要展开。';
const knowledgeWriting = `以下写法仅用于给用户看的任务摘要和审查意见。先说本次结果，有待确认的问题就指出来，再说明理由。${plainLanguage}知识条目保留准确的业务术语、适用条件、时间、例外和原文依据。`;
export const overviewSkillPath = 'skills/maintain-ontology-overview/SKILL.md';
const overviewWriting = readFileSync(
  new URL('../../../' + overviewSkillPath, import.meta.url),
  'utf8'
)
  .replace(/^---[\s\S]*?---\s*/, '')
  .trim();

export const TASK_CONTRACTS = Object.freeze({
  extract: {
    name: '提炼业务知识',
    version: 2,
    input: '明确选择的原文版本、已确认的人员身份及对应届次的分工版本',
    output: '有依据的对象、知识与分歧候选',
    writingRequirements: knowledgeWriting,
    criteria: ['scope', 'evidence', 'coverage', 'meaning', 'time', 'conflicts'],
    humanDecision: '审查通过后按本体发布规则处理，需裁决的条目交给用户',
  },
  overview: {
    name: '整理业务综述',
    version: 7,
    topicLookup: true,
    input: '指南、现有综述与本体全部可用的已发布知识',
    output: '业务总览、分项范围与少量查证引用。已审事项与知识明细随综述发布',
    writingRequirements: overviewWriting,
    criteria: [
      'scope',
      'evidence',
      'coverage',
      'meaning',
      'time',
      'conflicts',
      'readability',
      'retrieval',
      'topicCoverage',
    ],
    humanDecision: '对照稿由用户确认后发布，自动更新沿用本体设置',
  },
  maintenance: {
    name: '核对已有知识',
    version: 2,
    input: '用户选定的知识、资料或当前分工的变化、信息建议',
    output: '差异说明与修订候选',
    writingRequirements: knowledgeWriting,
    criteria: ['scope', 'evidence', 'coverage', 'meaning', 'time', 'conflicts'],
    humanDecision: '涉及业务含义的变更由用户确认',
  },
});
export const REVIEW_CRITERIA = {
  scope: '范围与任务要求',
  evidence: '原文依据',
  coverage: '覆盖范围与完整度',
  meaning: '业务含义',
  time: '适用时间与口径',
  conflicts: '分歧与未知',
  readability: '综述结构与可读性',
  retrieval: '直接回答与查证路径',
  topicCoverage: '逐条核对知识所属业务事项与正文覆盖，复核重要边界',
  questionCoverage: '逐条核对可用知识对应的业务问题',
};
export const guideReadingAdvice = `先读综述的总览和业务分项，了解已经收录了哪些事项。段内链接举出支撑该段的代表性知识。要查具体规则、数字、日期、例外或分歧，可从分项打开知识清单，再按业务事项查看明细。

事项收录已经审查并发布的知识版本。新发布或刚修订的知识可能还在等下一次归类。分项里找不到时，用业务词查整个知识清单，或按对象名称、简称和别名找到对象，再看它关联的知识。引用前核对可用状态、市场、活动届次和适用时间。遇到口径差异，打开各条知识的原文，对照日期、分母和适用条件。`;

export const defaultGuideFor = ontologyId => `## 用途
帮助理解大促业务中的概念、规则、活动安排与协作关系。具体业务事实维护在知识中，综述组织整体理解。

## 提炼与判断
先理解上下文，再拆分有独立含义的知识。区分事实、目标、计划、研究观察与推断；保留适用范围、时间、例外和原文依据。资料获取时间不代替业务发生时间，单次实践不自动成为长期规则。

## 人员与组织
复用共享人员身份。${directoryOwnsOrganization(ontologyId) ? directoryGuidance : '在关联名册的范围内，先核对公司归属或本届项目分工，再引用已确认的分工版本描述业务。'}群成员和参会记录只说明在群或参会。

## 综述与人工决定
${guideReadingAdvice}

没有依据的内容保持未知，分歧保留双方。用户控制选题、资料范围和发布方式。系统按本体规则发布独立审查通过的知识，人工修改和裁决优先。`;

export const DEFAULT_GUIDE = defaultGuideFor('ops');

export function taskContract(type = 'extract') {
  if (!Object.hasOwn(TASK_CONTRACTS, type)) throw new AppError('任务类型无效');
  return { type, ...TASK_CONTRACTS[type] };
}
export function candidateFingerprint(proposals) {
  return sha(
    canonical(
      proposals
        .map(p => ({ id: p.id, records: p.records, baseHashes: p.baseHashes }))
        .sort((a, b) => a.id.localeCompare(b.id))
    )
  );
}
export function validateReview(value, contract) {
  if (
    !value ||
    !['passed', 'changes_requested', 'needs_human'].includes(value.verdict) ||
    typeof value.summary !== 'string' ||
    !value.summary.trim() ||
    value.summary.length > 4000
  )
    throw new AppError('审查结果需要结论和说明');
  if (
    !Array.isArray(value.checks) ||
    value.checks.length !== contract.criteria.length ||
    new Set(value.checks.map(c => c.criterion)).size !== contract.criteria.length
  )
    throw new AppError('请逐项完成任务的验收标准');
  for (const c of value.checks)
    if (
      !contract.criteria.includes(c.criterion) ||
      !['passed', 'failed', 'uncertain'].includes(c.status) ||
      typeof c.reason !== 'string' ||
      !c.reason.trim() ||
      c.reason.length > 2000
    )
      throw new AppError('审查项目缺少有效判断或依据');
  if (value.verdict === 'passed' && value.checks.some(c => c.status !== 'passed'))
    throw new AppError('存在未通过或无法判断的项目，不能判定通过');
  const findings = value.findings || [];
  if (
    !Array.isArray(findings) ||
    findings.length > 100 ||
    findings.some(
      f =>
        !['blocking', 'needs_human', 'needs_evidence', 'suggestion'].includes(f.severity) ||
        typeof f.description !== 'string' ||
        !f.description.trim() ||
        f.description.length > 4000
    )
  )
    throw new AppError('审查问题格式无效');
  if (value.verdict === 'passed' && findings.some(f => f.severity !== 'suggestion'))
    throw new AppError('存在阻塞问题时不能通过');
  return {
    verdict: value.verdict,
    summary: value.summary,
    checks: value.checks,
    findings,
    clearedProposalIds: value.clearedProposalIds || [],
    clearedRecords: value.clearedRecords || [],
  };
}

export function reviewPolicy() {
  return {
    version: 1,
    execution: '先程序校验，再独立会话审查任务成果',
    independent: true,
    canPublish: false,
    criteria: REVIEW_CRITERIA,
    metrics: [
      '程序校验结果',
      '审查通过与返工项',
      '用户采纳与驳回',
      '任务耗时',
      '实际模型与推理强度',
      '模型用量（未知时不估算）',
    ],
  };
}
