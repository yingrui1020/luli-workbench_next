import { packetTools } from './agent-review-packet.mjs';
import { imageViewParameters } from '../../shared/source-image-view.mjs';

const string = { type: 'string' },
  integer = { type: 'integer' },
  array = { type: 'array', items: string };
const object = { type: 'object', additionalProperties: true };

const tool = (name, description, properties = {}, required = []) => ({
  type: 'function',
  name,
  description,
  inputSchema: { type: 'object', properties, required, additionalProperties: false },
  deferLoading: false,
});

export const KNOWLEDGE_TOOLS = [
  ...packetTools,
  tool(
    'revise_candidate',
    '先用 read_candidates 读取本任务的候选，expectedHash 填 "read" 即绑定该建议的已读版本，无需抄写长编号。每次只改同一 proposalId 下的记录，每个 id 只出现一次。patches 只传记录 id 和改动字段。引用未变就省略 evidence，新增引用的 snapshotId 可填 "read"，仅当本次任务中已读来源与段落或图片唯一匹配时生效。保存后或遇到冲突须重新读取再改。withdrawIds 撤回无依据的记录，renameIds 可将本批尚未发布的业务草稿对象按 {旧编号: 新编号} 改名并自动同步同批所有关联引用。若已引用的对象更新，用 get_record 分页读完，确认仍支持本条后以 referenceHashes 提交对象 id 和当前 hash，再送独立审查。',
    {
      proposalId: string,
      expectedHash: string,
      patches: { type: 'array', items: object },
      withdrawIds: array,
      renameIds: { type: 'object', additionalProperties: { type: 'string' } },
      referenceHashes: { type: 'object', additionalProperties: { type: 'string' } },
      reason: string,
    },
    ['proposalId', 'expectedHash', 'reason']
  ),
  tool(
    'read_context',
    '分页读取指南、综述、知识结构、对象目录、知识条目、项目、来源、审核或信息建议',
    {
      section: {
        type: 'string',
        enum: [
          'guide',
          'summary',
          'structure',
          'entities',
          'claims',
          'topics',
          'projects',
          'sources',
          'review',
          'inbox',
        ],
      },
      offset: integer,
      query: string,
      projectId: string,
      objectId: string,
      question: string,
      topicSection: string,
      topic: string,
    },
    ['section']
  ),
  tool(
    'read_published_brief',
    '浏览已发布主题。用 objectId、query 或最多 24 个 claimIds 读知识、范围和版本。增量综述用 changesOnly=true 分页读本轮变化，失效知识仅返回编号。',
    {
      offset: integer,
      objectId: string,
      query: string,
      claimIds: array,
      changesOnly: { type: 'boolean' },
    }
  ),
  tool(
    'read_overview_knowledge',
    '分页读取知识和范围。撰写时用 pending 从 0 读剩余必读和待归类正文，sections 查准确分项名及可引用序号示例，full 为正文；titles 为题名；topics 为已登记事项，corrections 返回仍需修正的逐条审查意见，topic 可限定一项；unassigned 查未归属，changesOnly 查变化，numbers 指定知识。旧版问答用 questions。',
    {
      view: {
        type: 'string',
        enum: ['full', 'titles', 'questions', 'topics', 'corrections', 'pending', 'sections'],
      },
      offset: integer,
      topic: string,
      question: string,
      unassigned: { type: 'boolean' },
      changesOnly: { type: 'boolean' },
      numbers: { type: 'array', items: integer },
    }
  ),
  tool(
    'save_overview_questions',
    '分批保存业务问句及其知识归属。section 写如 大促工作链 / 履约与售后。numbers 是本轮已读知识序号；相同问句追加，replace=true 替换，remove=true 删除问句。answer 写有范围的简答、例外和细节查法，[[序号]] 自动生成该知识的原名链接。可先归属再补简答。',
    {
      groups: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            question: string,
            section: string,
            numbers: { type: 'array', items: integer },
            answer: string,
            replace: { type: 'boolean' },
            remove: { type: 'boolean' },
          },
          required: ['question'],
          additionalProperties: false,
        },
      },
    },
    ['groups']
  ),
  tool(
    'save_overview_topics',
    '分批登记已读知识的业务归属。独立审查通过并发布后，读者按分项和事项查明细。section 是正文分项标题，topic 是它覆盖的具体业务事项，numbers 为本轮知识序号。同一事项追加；removeNumbers 只移除此事项的指定序号，replace 替换，remove 删除。',
    {
      groups: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            section: string,
            topic: string,
            numbers: { type: 'array', items: integer },
            removeNumbers: { type: 'array', items: integer },
            replace: { type: 'boolean' },
            remove: { type: 'boolean' },
          },
          required: ['section', 'topic'],
          additionalProperties: false,
        },
      },
    },
    ['groups']
  ),
  tool(
    'submit_overview',
    '提交一个综述候选。opening 写业务全貌，sections 按阅读顺序给出分项名与完整短段落 introduction，[[知识序号]] 可就近引用。原任务返工时修订原候选。',
    {
      opening: string,
      sections: {
        type: 'array',
        items: {
          type: 'object',
          properties: { section: string, introduction: string },
          required: ['section'],
          additionalProperties: false,
        },
      },
      reason: string,
    },
    ['opening', 'sections', 'reason']
  ),
  tool(
    'find_existing_objects',
    '按名称、别名或飞书词条编号找到已有对象、候选和这个词以前待补证的用法。',
    { query: string, dictionaryEntityId: string },
    ['query']
  ),
  tool(
    'get_record',
    '分段读取完整对象 JSON；读到 nextOffset=null 后再修改，含当前版本哈希',
    { id: string, offset: integer },
    ['id']
  ),
  tool(
    'read_source',
    '分页读取完整原始块 JSON（包括所有表格和上下文），默认仅本次变化范围；历史依据可指定其 snapshotId',
    { sourceId: string, snapshotId: string, offset: integer, all: { type: 'boolean' } },
    ['sourceId']
  ),
  tool(
    'read_image',
    '从归档原件看图。可单张传 mediaId，也可一次用 mediaIds 批量查看 1–4 张全图（减少轮次）。查看局部放大或多帧图时传单张 mediaId 与 region/frame。',
    {
      sourceId: string,
      snapshotId: string,
      mediaId: string,
      mediaIds: { type: 'array', items: string, minItems: 1, maxItems: 4 },
      ...imageViewParameters,
    },
    ['sourceId']
  ),
  tool(
    'suggest_organization_duty',
    '将业务资料中的明确人事或项目分工线索交给对应名册维护者。附已阅读原句和本次名册编号。',
    {
      bookId: string,
      sourceId: string,
      snapshotId: string,
      blockId: string,
      quote: string,
      note: string,
    },
    ['bookId', 'sourceId', 'snapshotId', 'blockId', 'quote', 'note']
  ),
  tool(
    'read_organization',
    '查本轮冻结的名册。view=sections 按届次列板块，bookId 和 sectionId 分页读整篇正文。查询具体职责可带 query 和 activeOn（YYYY-MM-DD），省略日期取任务启动日。',
    {
      offset: integer,
      bookId: string,
      query: string,
      view: string,
      sectionId: string,
      activeOn: string,
    }
  ),
  tool(
    'read_roster',
    '分页读取人员出现记录及对应共享 personId；不是已核实身份或任职',
    { sourceId: string, snapshotId: string, offset: integer },
    ['sourceId']
  ),
  tool(
    'read_images',
    '分页列出来源中所有原图的位置；之后用 read_image 一次传 mediaIds（最多 4 张）批量查看全图；多窗口来源须指定 snapshotId',
    { sourceId: string, snapshotId: string, offset: integer },
    ['sourceId']
  ),
  tool(
    'submit_changes',
    '提交 1–30 项有关联的对象、知识条目或指南变更，统一自动采纳/送审',
    {
      records: { type: 'array', items: object, minItems: 1, maxItems: 30 },
      reason: string,
      contributionId: string,
      forceReview: { type: 'boolean' },
      verification: object,
    },
    ['records', 'reason']
  ),
  tool(
    'verify_conflict',
    '核验收到的分歧建议，保留双方证据或说明可解释的时间/范围差异',
    {
      contributionId: string,
      alternative: object,
      outcome: {
        type: 'string',
        enum: ['historical_change', 'different_scope', 'consistent', 'needs_review'],
      },
      reason: string,
    },
    ['contributionId', 'alternative', 'outcome', 'reason']
  ),
  tool(
    'close_suggestion',
    '关闭已经核对的信息建议；分歧必须经 verify_conflict',
    {
      contributionId: string,
      outcome: { type: 'string', enum: ['no_change', 'cannot_verify'] },
      reason: string,
    },
    ['contributionId', 'outcome', 'reason']
  ),
  tool(
    'promote',
    '将已有项目知识条目沉淀为通用知识，并提供长期适用依据',
    { recordId: string, record: object, reason: string, reusable: { type: 'boolean' } },
    ['recordId', 'record', 'reason']
  ),
  tool(
    'check_source',
    '核对引用；仅无语义变化可自动更新引用',
    {
      sourceId: string,
      outcome: { type: 'string', enum: ['no_semantic_change', 'unknown'] },
      recordIds: array,
      reason: string,
    },
    ['sourceId']
  ),
  tool('report_gap', '记录资料不可读或无法核实的范围', { sourceId: string, description: string }, [
    'description',
  ]),
  tool(
    'dispose_blocks',
    '轻量核销已读取但无需新建或修改知识的原文块（如重复口径、背景说明、闲聊寒暄或排版辅助），记录位置与原因供覆盖核查。',
    {
      sourceId: string,
      snapshotId: string,
      blockIds: { type: 'array', items: string, minItems: 1, maxItems: 80 },
      kind: {
        type: 'string',
        enum: ['duplicate', 'background', 'chatter', 'formatting'],
      },
      reason: string,
    },
    ['sourceId', 'blockIds', 'kind', 'reason']
  ),
  tool(
    'finish',
    '读完本次范围后完成任务。提炼任务逐份提交 sourceCoverage（填写本资料已提炼的章节要点、跳过范围及未覆盖原因（前两句将同步作为资料库摘要））及原文缺口',
    {
      summary: string,
      sourceCoverage: {
        type: 'array',
        description: '本资料已提炼的章节要点、跳过范围及未覆盖原因（前两句将同步作为资料库摘要）',
        items: {
          type: 'object',
          properties: { sourceId: string, summary: string },
          required: ['sourceId', 'summary'],
          additionalProperties: false,
        },
      },
      skippedItems: {
        type: 'array',
        maxItems: 200,
        items: {
          type: 'object',
          properties: {
            name: string,
            reason: string,
            sourceId: string,
            snapshotId: string,
            blockId: string,
          },
          required: ['name', 'reason', 'sourceId', 'snapshotId', 'blockId'],
          additionalProperties: false,
        },
      },
      gaps: { type: 'array', items: object },
    },
    ['summary']
  ),
];
