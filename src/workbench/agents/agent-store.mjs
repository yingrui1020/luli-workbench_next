import { TokenLedger } from './agent-token-usage.mjs';
import { dictionaryMeaning } from '../../shared/dictionary-evidence.mjs';
import {
  applicableDecisions,
  frozenGuide,
  scopeEnabled,
  scopeTrigger,
} from '../knowledge/business-scope.mjs';
import {
  DEFAULT_MODEL,
  DEFAULT_EFFORT,
  COORDINATOR_DEFAULT_MODEL,
  COORDINATOR_DEFAULT_EFFORT,
  LIGHT_VERIFIER_DEFAULT_MODEL,
  LIGHT_VERIFIER_DEFAULT_EFFORT,
  taskContract,
} from './agent-contracts.mjs';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { AppError, canonical, sha } from '../knowledge/store.mjs';
import { safeTaskText } from '../../shared/storage-utils.mjs';
import { materialTime } from '../../shared/material-record.mjs';
import { chatMessageBlocks } from '../../shared/chat-messages.mjs';
import { buildChatIncrementalSlice } from '../../materials/store/source-diff.mjs';
import {
  modelPair,
  modelOverrides,
  initialModelDefaults,
  effectiveModelDefinition,
  frozenModelConfiguration,
  migrateRestrictedModels,
  resolveDirectoryModel,
} from './agent-models.mjs';

export const AGENT_ID = 'ontology-manager';
export const ACTIVE_STATES = ['queued', 'reading', 'running'];
export const TERMINAL_STATES = [
  'completed',
  'partial',
  'failed',
  'stopped',
  'interrupted',
  'waiting',
];
// Older clients read an empty ontology list as access to every ontology.
const agentScope = sourceIds => ({ ontologyIds: [], sourceIds });
export const DEFAULT_AGENT = {
  id: AGENT_ID,
  name: '本体管理 Agent',
  enabled: true,
  goal: '按用户选定的资料和选题提炼有原文依据的知识，交独立会话逐条审查。系统按所属本体的规则发布，业务裁决留给用户。',
  instructions:
    '按本次任务类型与选题工作，读取所选材料及必要的图片、表格和评论。复用已有对象和共享身份，保留原文依据、适用范围、时间与未知。提炼任务只提交候选，综述任务只整合已发布知识，不修改指南。保留历史和人工决定。建立对象前按名称和别名查已有对象及其他批次候选，核对活动届次、市场和业务粒度，再决定是否复用编号。遇到数字和门槛，核对表头、单位与适用条件。整理综述先按主题查已发布知识，在结论旁引用所用条目。',
  scope: agentScope([]),
  triggers: {
    sourceChange: false,
    knowledgeChange: false,
    daily: false,
    dailyAt: '09:00',
    timezone: 'Asia/Shanghai',
  },
  adoption: 'human_review',
  model: DEFAULT_MODEL,
  effort: DEFAULT_EFFORT,
};

const now = () => new Date().toISOString();
const idValid = v => typeof v === 'string' && /^[\w-]{1,100}$/.test(v);
const isRecord = value => value && typeof value === 'object' && !Array.isArray(value);
const definitionFields = ['name', 'enabled', 'goal', 'instructions', 'scope'];
const pick = (value, keys) =>
  Object.fromEntries(keys.filter(k => Object.hasOwn(value, k)).map(k => [k, value[k]]));
const context = (id, label, detail, required = true) => ({
  id,
  label,
  detail,
  required,
  enabled: true,
});
const permissions = (mode, ...labels) => labels.map(label => ({ label, mode }));
const guideContext = context('c-guide', '本体指南', '确认本体的业务范围与判断规则');
const directoryDefaults = [
  {
    id: 'ontology-coordinator',
    name: '本体统筹 Agent',
    icon: 'commander',
    tone: 'is-commander',
    role: '初筛、拆批和汇总多资料整理任务',
    executionMode: '多资料批量触发',
    goal: '把范围内的资料分派给合适的任务，汇总成果并合并触发综述更新。',
    instructions:
      '按资料元数据初筛。同主题短资料合批，同一来源的多个版本串行。完成后读各任务摘要，核对对象别名和待确认问题。',
    modelMode: 'override',
    model: COORDINATOR_DEFAULT_MODEL,
    effort: COORDINATOR_DEFAULT_EFFORT,
    skills: ['batch-triage-sharding', 'workbench-context'],
    contextReads: [
      guideContext,
      context('c-meta', '资料元数据', '标题、摘要、版本变动原因、待补项和敏感检查结果'),
      context('c-affected', '受影响旧知识', '核对本次变化影响的业务主题与已有对象'),
      context('c-lane-summary', '各任务摘要', '汇总时核对别名、待确认问题和已发布成果'),
    ],
    permissions: [
      ...permissions('read', '本体指南与已有知识', '资料元数据与各任务摘要'),
      ...permissions('write', '提交拆批方案与批次汇总'),
      ...permissions('deny', '读取整份原文', '直接写入知识事实'),
    ],
    rules: { concurrencyLimit: 8, deferPendingGaps: true, guardSensitiveMinor: true },
  },
  {
    ...pick(DEFAULT_AGENT, definitionFields),
    id: AGENT_ID,
    icon: 'robot',
    role: '从冻结原文提炼和修订知识，维护综述',
    executionMode: '手动发起或接收统筹分派',
    skills: ['update-ontology-from-material', 'maintain-ontology-overview', 'workbench-context'],
    contextReads: [
      context('c-guide-sum', '本体指南与综述', '核对业务边界、术语和当前知识'),
      context('c-schema', '知识结构与受影响旧知识', '核对对象类型、关系和已有引用'),
      context('c-frozen', '冻结原文', '读取允许范围内的原文、改动对照和表头'),
      context('c-roster', '共享人员与分工名册', '按账号核对身份，按届次核对分工', false),
      context('c-images', '资料原图', '原图涉及业务判断时查看图中细节', false),
    ],
    permissions: [
      ...permissions('read', '本体知识、冻结原文和原图'),
      ...permissions('write', '提交知识与综述候选'),
      ...permissions('deny', '直接发布知识', '修改本体指南'),
    ],
    rules: { allowManualRun: true },
  },
  {
    id: 'light-verifier',
    name: '轻量核对 Agent',
    icon: 'check',
    role: '核对非敏感小修订并刷新引用',
    executionMode: '小修订分流自动触发',
    goal: '核实小修订前后的语义是否一致。',
    instructions:
      '逐条对照前后原句和关联知识。语义一致时按授权刷新引用并留痕，有疑义即转交正式提炼。',
    modelMode: 'override',
    model: LIGHT_VERIFIER_DEFAULT_MODEL,
    effort: LIGHT_VERIFIER_DEFAULT_EFFORT,
    skills: ['minor-diff-verify'],
    contextReads: [
      context('c-diff', '改动前后原句', '核对改动前后的事实与适用条件'),
      context('c-cited', '已引用该段落的知识', '核对现有结论是否仍有依据'),
    ],
    permissions: [
      ...permissions('read', '改动前后原句和关联知识'),
      ...permissions('write', '刷新引用版本与留痕', '转交正式提炼'),
      ...permissions('deny', '修改知识正文'),
    ],
    rules: { autoRefreshMinorCitation: true },
  },
  {
    id: 'independent-reviewer',
    name: '独立审查员',
    icon: 'shield',
    tone: 'is-reviewer',
    role: '独立核验候选知识的依据',
    executionMode: '随提炼任务自动触发',
    goal: '逐条确认原文能否支持候选的业务含义、时间和范围。',
    instructions: '在独立会话回读冻结原文与表头，检查数字、时间、范围和分歧。只提交审查意见。',
    modelMode: 'default_review',
    skills: ['independent-evidence-review', 'maintain-ontology-overview'],
    contextReads: [
      guideContext,
      context('c-candidates', '待审候选及依据位置', '定位候选的改动及每处引用'),
      context('c-frozen-ev', '冻结原文与表头', '独立核实原句、表头和单位'),
    ],
    permissions: [
      ...permissions('read', '候选与冻结原文'),
      ...permissions('write', '提交审查结论与返工意见'),
      ...permissions('deny', '改写候选或发布知识'),
    ],
    rules: { maxReworkRounds: 2 },
  },
  {
    id: 'people-org-agent',
    name: '人员与组织 Agent',
    icon: 'org',
    role: '核对公司组织、岗位与各届项目分工',
    executionMode: '手动发起或跟进授权名册',
    goal: '从授权名册核对人员身份、岗位和各届分工。',
    instructions: '按账号核对人员身份，保留任期、届次和原格位置。身份或归属存疑时标记待确认。',
    skills: ['workbench-context'],
    contextReads: [
      context('c-org-dir', '共享人员及历史名册', '核对身份和曾用名册版本'),
      context('c-roster-src', '授权名册原表', '核对岗位、届次及原单元格'),
    ],
    permissions: [
      ...permissions('read', '共享人员与授权名册'),
      ...permissions('write', '提交分工候选与核对结果'),
      ...permissions('deny', '修改未经授权的名册'),
    ],
    rules: { autoFollowAuthorizedRoster: true },
  },
  {
    id: 'project-agent',
    name: '项目跟进 Agent',
    icon: 'project',
    role: '核实项目进展、阻塞和待办',
    executionMode: '手动发起或跟进进行中的项目',
    goal: '按项目目标和明确选入的资料，记录有依据的进展。',
    instructions: '核对变化相对上次进展是否成立，区分建议和已确认的决定，并保留原文依据。',
    skills: ['workbench-context'],
    contextReads: [
      context('c-proj-doc', '项目说明和历史进展', '核对项目目标与已有进展'),
      context('c-proj-src', '项目选用的资料', '核实新增进展与待办'),
      context('c-proj-ont', '关联本体', '按需核对业务口径', false),
    ],
    permissions: [
      ...permissions('read', '项目资料与关联本体'),
      ...permissions('write', '记录可核实的项目进展'),
      ...permissions('deny', '自行确认项目结项'),
    ],
    rules: { autoFollowActiveProjects: true },
  },
].map(agent => ({
  tone: '',
  enabled: true,
  scope: agentScope([]),
  modelMode: 'default_execute',
  ...agent,
}));

const agentIcons = new Set(directoryDefaults.map(agent => agent.icon));
const skillTitles = {
  'update-ontology-from-material': '从资料提炼与修订知识',
  'maintain-ontology-overview': '维护业务综述',
};
const builtInSkills = new Map(
  [...new Set(directoryDefaults.flatMap(agent => agent.skills))].map(id => {
    const path = `skills/${id}/SKILL.md`;
    const raw = readFileSync(new URL('../../../' + path, import.meta.url), 'utf8');
    const preview = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '').trim();
    const summary = raw.match(/^description:[ \t]*(.+)$/m)?.[1].trim() || '';
    const name = preview.match(/^# (.+)$/m)?.[1] || skillTitles[id] || id;
    return [id, { id, name, path, scope: '内置', summary, preview, enabled: true }];
  })
);

function savedSwitches(items, patch, label) {
  if (!Array.isArray(patch)) throw new AppError(`${label}设置无效`);
  const switches = Object.fromEntries(items.map(item => [item.id, item.enabled]));
  const seen = new Set();
  for (const item of patch) {
    const current = item && items.find(entry => entry.id === item.id);
    if (
      !current ||
      typeof item.enabled !== 'boolean' ||
      seen.has(item.id) ||
      (current.required && !item.enabled)
    )
      throw new AppError(`${label}开关无效`);
    switches[item.id] = item.enabled;
    seen.add(item.id);
  }
  return switches;
}

function savedRules(current, patch) {
  if (!isRecord(patch)) throw new AppError('Agent 规则无效');
  for (const [key, value] of Object.entries(patch)) {
    const max = { concurrencyLimit: 24, maxReworkRounds: 5 }[key];
    if (
      !Object.hasOwn(current, key) ||
      (max ? !Number.isInteger(value) || value < 1 || value > max : typeof value !== 'boolean')
    )
      throw new AppError(max ? `规则 ${key} 必须是 1～${max} 的整数` : 'Agent 规则无效');
  }
  return { ...current, ...patch };
}

function batchValue(row) {
  return {
    ...JSON.parse(row.payload),
    id: row.id,
    ontologyId: row.ontology,
    syncRunId: row.sync_run_id,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function batchPayload(value) {
  const { id, ontologyId, syncRunId, status, createdAt, updatedAt, ...payload } = value;
  return JSON.stringify(payload);
}

function codexEventValue(value) {
  if (typeof value === 'string')
    return safeTaskText(value).replace(
      /^(\s*(?:set-cookie|cookie|authorization)\s*:)\s*[^\r\n]+/gim,
      '$1 [已隐藏凭证]'
    );
  if (Array.isArray(value)) return value.map(codexEventValue);
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      /^(?:authorization|(?:set[-_])?cookie|password|(?:client[-_]?)?secret|(?:x[-_])?api[-_]?key|(?:(?:access|refresh|id)[-_]?)?token)$/i.test(
        key
      )
        ? '[已隐藏凭证]'
        : codexEventValue(item),
    ])
  );
}
const transitions = {
  queued: ['reading', 'running', 'failed', 'stopped', 'waiting'],
  reading: [
    'queued',
    'running',
    'completed',
    'partial',
    'failed',
    'stopped',
    'interrupted',
    'waiting',
  ],
  running: ['queued', 'completed', 'partial', 'failed', 'stopped', 'interrupted', 'waiting'],
  completed: ['queued'],
  partial: ['queued'],
  failed: ['queued'],
  stopped: ['queued'],
  interrupted: ['queued'],
  waiting: ['queued', 'stopped'],
};

const RUN_SNAPSHOT_KEYS = ['baseRecords', 'sourceVersions', 'materialManifest', 'sharedPeople'];

export function splitRunPayload(payload) {
  const light = { ...payload };
  const snapshot = {};
  let hasSnapshot = false;
  for (const key of RUN_SNAPSHOT_KEYS) {
    if (Object.hasOwn(light, key)) {
      snapshot[key] = light[key];
      delete light[key];
      hasSnapshot = true;
    }
  }
  return { light, snapshot, hasSnapshot };
}

export function runIndexColumns(payload) {
  const epoch = Number.isFinite(Number(payload?.epoch)) ? Math.trunc(Number(payload.epoch)) : 0;
  const legacy = payload?.legacy ? 1 : 0;
  const revokedMaterial =
    payload?.revokedMaterial !== undefined &&
    payload?.revokedMaterial !== null &&
    payload?.revokedMaterial !== false &&
    payload?.revokedMaterial !== 0
      ? 1
      : 0;
  const archivedAt = typeof payload?.archivedAt === 'string' ? payload.archivedAt : '';
  const reviewThread = payload?.qualityReview?.threadId;
  const hasDistinctReview =
    reviewThread !== undefined && reviewThread !== null && reviewThread !== payload?.threadId
      ? 1
      : 0;
  const termGaps = Array.isArray(payload?.gaps)
    ? payload.gaps.filter(g => g && typeof g === 'object' && g.kind === 'term')
    : [];
  return {
    epoch,
    legacy,
    revokedMaterial,
    archivedAt,
    hasDistinctReview,
    termGapsJson: termGaps.length ? JSON.stringify(termGaps) : '[]',
  };
}

function mergeRunSnapshot(lightPayload, snapshotJson) {
  const light = JSON.parse(lightPayload);
  if (!snapshotJson) return light;
  const snapshot = JSON.parse(snapshotJson);
  return { ...snapshot, ...light };
}

function ensureAgentRunsStorageV2(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_run_snapshots(run_id TEXT PRIMARY KEY,payload TEXT NOT NULL);
  `);
  const existingCols = new Set(
    db
      .prepare('PRAGMA table_info(agent_runs)')
      .all()
      .map(col => col.name)
  );
  const addCols = [
    ['epoch', 'INTEGER NOT NULL DEFAULT 0'],
    ['legacy', 'INTEGER NOT NULL DEFAULT 0'],
    ['revoked_material', 'INTEGER NOT NULL DEFAULT 0'],
    ['archived_at', "TEXT NOT NULL DEFAULT ''"],
    ['has_distinct_review', 'INTEGER NOT NULL DEFAULT 0'],
    ['term_gaps_json', "TEXT NOT NULL DEFAULT '[]'"],
  ];
  for (const [name, def] of addCols) {
    if (!existingCols.has(name)) db.exec(`ALTER TABLE agent_runs ADD COLUMN ${name} ${def}`);
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS agent_runs_active ON agent_runs(ontology,status,archived_at,revoked_material,legacy);
    CREATE INDEX IF NOT EXISTS agent_runs_epoch ON agent_runs(ontology,epoch,archived_at,revoked_material);
    CREATE INDEX IF NOT EXISTS agent_runs_batch_id ON agent_runs(json_extract(payload,'$.batchId')) WHERE json_extract(payload,'$.batchId') IS NOT NULL;
    CREATE TRIGGER IF NOT EXISTS agent_runs_sync_payload AFTER UPDATE OF payload ON agent_runs
    WHEN OLD.payload IS NOT NEW.payload
      AND (
        NEW.epoch IS NOT COALESCE(CAST(json_extract(NEW.payload,'$.epoch') AS INTEGER), 0)
        OR NEW.legacy IS NOT (CASE WHEN COALESCE(json_extract(NEW.payload,'$.legacy'), 0) THEN 1 ELSE 0 END)
        OR NEW.revoked_material IS NOT (CASE WHEN json_extract(NEW.payload,'$.revokedMaterial') IS NOT NULL AND json_extract(NEW.payload,'$.revokedMaterial') IS NOT 0 THEN 1 ELSE 0 END)
        OR NEW.archived_at IS NOT COALESCE(CAST(json_extract(NEW.payload,'$.archivedAt') AS TEXT), '')
        OR NEW.has_distinct_review IS NOT (CASE WHEN json_extract(NEW.payload,'$.qualityReview.threadId') IS NOT NULL AND json_extract(NEW.payload,'$.qualityReview.threadId') IS NOT json_extract(NEW.payload,'$.threadId') THEN 1 ELSE 0 END)
      )
    BEGIN
      UPDATE agent_runs SET
        epoch = COALESCE(CAST(json_extract(NEW.payload,'$.epoch') AS INTEGER), 0),
        legacy = CASE WHEN COALESCE(json_extract(NEW.payload,'$.legacy'), 0) THEN 1 ELSE 0 END,
        revoked_material = CASE WHEN json_extract(NEW.payload,'$.revokedMaterial') IS NOT NULL AND json_extract(NEW.payload,'$.revokedMaterial') IS NOT 0 THEN 1 ELSE 0 END,
        archived_at = COALESCE(CAST(json_extract(NEW.payload,'$.archivedAt') AS TEXT), ''),
        has_distinct_review = CASE WHEN json_extract(NEW.payload,'$.qualityReview.threadId') IS NOT NULL AND json_extract(NEW.payload,'$.qualityReview.threadId') IS NOT json_extract(NEW.payload,'$.threadId') THEN 1 ELSE 0 END
      WHERE id = NEW.id;
    END;
  `);
  const migrated = db
    .prepare("SELECT value FROM agent_meta WHERE key='agent_runs_storage_v2'")
    .get()?.value;
  if (migrated === '1') return;
  const rows = db.prepare('SELECT id,payload FROM agent_runs').all();
  const readSnap = db.prepare('SELECT payload FROM agent_run_snapshots WHERE run_id=?');
  const upsertSnap = db.prepare(
    'INSERT INTO agent_run_snapshots(run_id,payload) VALUES(?,?) ON CONFLICT(run_id) DO UPDATE SET payload=excluded.payload'
  );
  const updateRunRow = db.prepare(
    'UPDATE agent_runs SET payload=?,epoch=?,legacy=?,revoked_material=?,archived_at=?,has_distinct_review=?,term_gaps_json=? WHERE id=?'
  );
  db.exec('BEGIN');
  try {
    for (const row of rows) {
      const parsed = JSON.parse(row.payload);
      const { light, snapshot, hasSnapshot } = splitRunPayload(parsed);
      const cols = runIndexColumns(parsed);
      if (hasSnapshot) {
        const existingSnapRow = readSnap.get(row.id);
        const mergedSnap = existingSnapRow
          ? { ...JSON.parse(existingSnapRow.payload), ...snapshot }
          : snapshot;
        upsertSnap.run(row.id, JSON.stringify(mergedSnap));
      }
      updateRunRow.run(
        JSON.stringify(light),
        cols.epoch,
        cols.legacy,
        cols.revokedMaterial,
        cols.archivedAt,
        cols.hasDistinctReview,
        cols.termGapsJson,
        row.id
      );
    }
    db.prepare(
      "INSERT INTO agent_meta VALUES('agent_runs_storage_v2','1') ON CONFLICT(key) DO UPDATE SET value='1'"
    ).run();
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

const dbSnapshotCaches = new WeakMap();
function snapshotCacheFor(db) {
  let state = dbSnapshotCaches.get(db);
  const version = db.prepare('PRAGMA data_version').get().data_version;
  if (!state) {
    state = { version, map: new Map() };
    dbSnapshotCaches.set(db, state);
  } else if (state.version !== version) {
    state.map.clear();
    state.version = version;
  }
  return state.map;
}

export class AgentRepository {
  constructor(store, { recover = true } = {}) {
    this.store = store;
    this.db = store.db;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS agent_versions(version INTEGER PRIMARY KEY,payload TEXT NOT NULL,created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS agent_model_versions(version INTEGER PRIMARY KEY,payload TEXT NOT NULL,created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS agent_directory(id TEXT PRIMARY KEY,version INTEGER NOT NULL,payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS agent_batches(id TEXT PRIMARY KEY,ontology TEXT NOT NULL,sync_run_id TEXT,status TEXT NOT NULL,payload TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS agent_batches_recent ON agent_batches(ontology,created_at);
      CREATE INDEX IF NOT EXISTS agent_batches_sync ON agent_batches(sync_run_id);
      CREATE TABLE IF NOT EXISTS agent_source_watermarks(ontology TEXT NOT NULL,source_id TEXT NOT NULL,snapshot_id TEXT,last_message_id TEXT,last_message_at TEXT,updated_at TEXT NOT NULL,PRIMARY KEY(ontology,source_id));
      CREATE TABLE IF NOT EXISTS agent_runs(id TEXT PRIMARY KEY,ontology TEXT NOT NULL,status TEXT NOT NULL,request_key TEXT UNIQUE NOT NULL,request_hash TEXT NOT NULL,payload TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,epoch INTEGER NOT NULL DEFAULT 0,legacy INTEGER NOT NULL DEFAULT 0,revoked_material INTEGER NOT NULL DEFAULT 0,archived_at TEXT NOT NULL DEFAULT '',has_distinct_review INTEGER NOT NULL DEFAULT 0,term_gaps_json TEXT NOT NULL DEFAULT '[]');
      CREATE INDEX IF NOT EXISTS agent_runs_recent ON agent_runs(ontology,created_at);
      CREATE INDEX IF NOT EXISTS agent_runs_home_window ON agent_runs(updated_at,created_at,id,status,json_extract(payload,'$.taskType'));
      CREATE TABLE IF NOT EXISTS agent_run_events(id INTEGER PRIMARY KEY,run_id TEXT NOT NULL,type TEXT NOT NULL,text TEXT NOT NULL,payload TEXT NOT NULL,created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS agent_run_events_run ON agent_run_events(run_id,id);
      CREATE TABLE IF NOT EXISTS agent_replay_history(id TEXT PRIMARY KEY,ontology TEXT NOT NULL,epoch INTEGER NOT NULL,title TEXT NOT NULL,created_at TEXT NOT NULL,body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS agent_source_states(ontology TEXT NOT NULL,source_id TEXT NOT NULL,content_hash TEXT NOT NULL,snapshot_id TEXT NOT NULL,run_id TEXT NOT NULL,PRIMARY KEY(ontology,source_id));
      CREATE TABLE IF NOT EXISTS agent_events(id TEXT PRIMARY KEY,ontology TEXT NOT NULL,type TEXT NOT NULL,payload TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'pending',created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS agent_read_ledger(run_id TEXT NOT NULL,source_id TEXT NOT NULL,snapshot_id TEXT NOT NULL,kind TEXT NOT NULL,item_id TEXT NOT NULL,PRIMARY KEY(run_id,source_id,snapshot_id,kind,item_id));
      CREATE TABLE IF NOT EXISTS agent_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
    `);
    ensureAgentRunsStorageV2(this.db);
    if (!this.db.prepare('SELECT 1 FROM agent_versions LIMIT 1').get())
      this.db
        .prepare('INSERT INTO agent_versions VALUES(1,?,?)')
        .run(JSON.stringify(DEFAULT_AGENT), now());
    if (!this.db.prepare('SELECT 1 FROM agent_model_versions LIMIT 1').get()) {
      const previous = JSON.parse(
        this.db.prepare('SELECT payload FROM agent_versions ORDER BY version DESC LIMIT 1').get()
          .payload
      );
      this.db
        .prepare('INSERT INTO agent_model_versions VALUES(1,?,?)')
        .run(JSON.stringify(initialModelDefaults(previous)), now());
    }
    const seedAgent = this.db.prepare('INSERT OR IGNORE INTO agent_directory VALUES(?,1,?)');
    for (const agent of directoryDefaults) seedAgent.run(agent.id, '{}');
    this.tokens = new TokenLedger(this.db);
    if (recover)
      for (const row of this.db
        .prepare("SELECT id FROM agent_runs WHERE status IN ('reading','running')")
        .all()) {
        this.db
          .prepare(
            "UPDATE agent_usage_turns SET ended_at=COALESCE((SELECT max(reported_at) FROM agent_usage_reports a WHERE a.run_id=agent_usage_turns.run_id AND a.thread_id=agent_usage_turns.thread_id AND a.turn_id=agent_usage_turns.turn_id),started_at),outcome='interrupted' WHERE run_id=? AND ended_at IS NULL"
          )
          .run(row.id);
        this.updateRun(row.id, {
          status: 'interrupted',
          phase: '任务连接中断，已保存进度，可继续执行',
        });
        this.log(row.id, 'interrupted', '工作台重新启动，任务已保留，等待继续');
      }
    if (recover)
      for (const row of this.db
        .prepare(
          "SELECT id,ontology FROM agent_runs WHERE status='interrupted' AND json_extract(payload,'$.trigger')=? AND revoked_material=0 AND archived_at=''"
        )
        .all(scopeTrigger)) {
        if (scopeEnabled(store.snapshot.records.find(r => r.id === row.ontology)))
          this.updateRun(row.id, {
            status: 'queued',
            phase: '从冻结资料和已保存进度恢复持续更新',
            queuedAt: now(),
          });
      }
  }
  #definitionRow(version = null) {
    const row = version
      ? this.db.prepare('SELECT * FROM agent_versions WHERE version=?').get(version)
      : this.db.prepare('SELECT * FROM agent_versions ORDER BY version DESC LIMIT 1').get();
    if (!row) throw new AppError('Agent 配置版本不存在', 404);
    return { ...JSON.parse(row.payload), version: row.version, updatedAt: row.created_at };
  }
  definition(version = null) {
    const { executeDefaultRole, ...value } = this.#definitionRow(version);
    if (version) return { ...value, modelConfiguration: frozenModelConfiguration(value) };
    value.scope = agentScope(value.scope.sourceIds);
    return effectiveModelDefinition(value, this.modelDefaults(), executeDefaultRole);
  }
  modelDefaults() {
    const row = this.db
      .prepare('SELECT * FROM agent_model_versions ORDER BY version DESC LIMIT 1')
      .get();
    return { ...JSON.parse(row.payload), version: row.version, updatedAt: row.created_at };
  }
  saveModelDefaults(input) {
    const current = this.modelDefaults();
    if (input.expectedVersion !== current.version)
      throw new AppError('默认模型配置已更新，请重新读取后保存', 409);
    const value = { execute: modelPair(input.execute), review: modelPair(input.review) };
    this.db
      .prepare('INSERT INTO agent_model_versions VALUES(?,?,?)')
      .run(current.version + 1, JSON.stringify(value), now());
    return this.modelDefaults();
  }
  saveDefinition(input) {
    return this.#saveDefinition(input);
  }
  #saveDefinition(input, directoryModelMode) {
    const current = this.definition();
    if (input.expectedVersion !== current.version)
      throw new AppError('Agent 配置已更新，请刷新后重试', 409);
    const value = {
      ...current,
      ...Object.fromEntries(
        Object.entries(input).filter(([k]) => [...definitionFields, 'triggers'].includes(k))
      ),
    };
    if (Object.hasOwn(input, 'modelOverrides')) {
      if (Object.hasOwn(input, 'model') || Object.hasOwn(input, 'effort'))
        throw new AppError('不能同时设置旧模型字段和分角色配置');
      if (input.expectedDefaultsVersion !== this.modelDefaults().version)
        throw new AppError('默认模型配置已更新，请重新读取后保存', 409);
      value.modelOverrides = modelOverrides(input.modelOverrides);
    } else if (Object.hasOwn(input, 'model') || Object.hasOwn(input, 'effort')) {
      const pair = modelPair({
        model: input.model ?? current.model,
        effort: input.effort ?? current.effort,
      });
      value.modelOverrides = { execute: pair, review: { ...pair } };
    }
    delete value.version;
    delete value.updatedAt;
    this.#validateDefinitionFields(value);
    value.scope = agentScope(value.scope.sourceIds);
    const t = value.triggers;
    if (
      !t ||
      ['sourceChange', 'knowledgeChange', 'daily'].some(k => typeof t[k] !== 'boolean') ||
      !/^([01]\d|2[0-3]):[0-5]\d$/.test(t.dailyAt)
    )
      throw new AppError('请填写有效的自动更新设置');
    try {
      new Intl.DateTimeFormat('en', { timeZone: t.timezone }).format();
    } catch {
      throw new AppError('自动更新时区无效');
    }
    const executeDefaultRole =
      directoryModelMode === 'default_review' ||
      (directoryModelMode === undefined &&
        !['modelOverrides', 'model', 'effort'].some(key => Object.hasOwn(input, key)) &&
        this.#definitionRow().executeDefaultRole === 'review')
        ? 'review'
        : undefined;
    const resolved = effectiveModelDefinition(value, this.modelDefaults(), executeDefaultRole);
    this.db
      .prepare('INSERT INTO agent_versions VALUES(?,?,?)')
      .run(current.version + 1, JSON.stringify({ ...resolved, executeDefaultRole }), now());
    return this.definition();
  }
  #validateDefinitionFields({ name, enabled, goal, instructions, scope }) {
    if (
      [name, goal, instructions].some(
        (text, index) =>
          typeof text !== 'string' || !text.trim() || text.length > (index === 0 ? 100 : 16000)
      )
    )
      throw new AppError('请填写有效的 Agent 名称、目标和工作要求');
    if (typeof enabled !== 'boolean') throw new AppError('Agent 启用状态无效');
    if (!Array.isArray(scope?.sourceIds) || scope.sourceIds.some(id => !idValid(id)))
      throw new AppError('Agent 工作范围无效');
    if (scope.sourceIds.some(id => !this.store.getSource(id)))
      throw new AppError('Agent 工作范围包含不存在的资料');
  }
  listAgents() {
    return directoryDefaults.map(({ id }) => this.getAgent(id));
  }
  getAgent(id) {
    const preset = directoryDefaults.find(agent => agent.id === id);
    if (!preset) throw new AppError('Agent 不存在', 404);
    const row = this.db.prepare('SELECT version,payload FROM agent_directory WHERE id=?').get(id);
    const saved = JSON.parse(row.payload);
    const agent = {
      ...structuredClone(preset),
      ...saved,
      scope: agentScope(saved.scope?.sourceIds ?? []),
      version: row.version,
      rules: { ...preset.rules, ...saved.rules },
      skills: preset.skills.map(skillId => ({
        ...builtInSkills.get(skillId),
        enabled: saved.skills?.[skillId] ?? true,
      })),
      contextReads: preset.contextReads.map(item => ({
        ...item,
        enabled: item.required || (saved.contextReads?.[item.id] ?? item.enabled),
      })),
    };
    if (id === AGENT_ID) {
      const definition = this.definition();
      Object.assign(agent, pick(definition, definitionFields), {
        version: definition.version,
        modelMode: definition.modelOverrides.execute
          ? 'override'
          : this.#definitionRow().executeDefaultRole === 'review'
            ? 'default_review'
            : 'default_execute',
        model: definition.model,
        effort: definition.effort,
      });
    }
    const effectiveModel = resolveDirectoryModel(agent, this.modelDefaults());
    return { ...agent, model: effectiveModel.model, effort: effectiveModel.effort, effectiveModel };
  }
  resolveAgentModel(id) {
    return this.getAgent(id).effectiveModel;
  }
  saveAgent(id, patch) {
    if (!isRecord(patch)) throw new AppError('Agent 配置无效');
    this.db.exec('SAVEPOINT save_agent_directory');
    try {
      const current = this.getAgent(id);
      if (patch.expectedVersion !== undefined && patch.expectedVersion !== current.version)
        throw new AppError('Agent 配置已更新，请刷新后重试', 409);
      const defaults = this.modelDefaults();
      if (
        patch.expectedDefaultsVersion !== undefined &&
        patch.expectedDefaultsVersion !== defaults.version
      )
        throw new AppError('默认模型配置已更新，请重新读取后保存', 409);
      const fields = pick(patch, definitionFields);
      if (typeof fields.name === 'string') fields.name = fields.name.trim();
      const changes = pick(patch, ['icon', 'modelMode', 'model', 'effort']);
      const candidate = { ...current, ...fields, ...changes };
      if (!agentIcons.has(candidate.icon)) throw new AppError('Agent 图标无效');
      const effective = resolveDirectoryModel(candidate, defaults);
      const row = this.db.prepare('SELECT payload FROM agent_directory WHERE id=?').get(id);
      const saved = JSON.parse(row.payload);
      if (Object.hasOwn(changes, 'icon')) saved.icon = changes.icon;
      for (const key of ['skills', 'contextReads'])
        if (Object.hasOwn(patch, key))
          saved[key] = savedSwitches(
            current[key],
            patch[key],
            key === 'skills' ? '技能' : '上下文'
          );
      if (Object.hasOwn(patch, 'rules')) saved.rules = savedRules(current.rules, patch.rules);
      if (id === AGENT_ID) {
        const modelChanged = ['modelMode', 'model', 'effort'].some(key =>
          Object.hasOwn(changes, key)
        );
        this.#saveDefinition(
          {
            ...fields,
            expectedVersion: current.version,
            ...(modelChanged
              ? {
                  expectedDefaultsVersion: defaults.version,
                  modelOverrides: {
                    ...this.definition().modelOverrides,
                    execute: candidate.modelMode === 'override' ? modelPair(effective) : null,
                  },
                }
              : {}),
          },
          candidate.modelMode
        );
      } else {
        this.#validateDefinitionFields(candidate);
        Object.assign(saved, fields, {
          scope: agentScope(candidate.scope.sourceIds),
          modelMode: candidate.modelMode,
        });
        if (candidate.modelMode === 'override') Object.assign(saved, modelPair(effective));
      }
      this.db
        .prepare('UPDATE agent_directory SET payload=?,version=version+1 WHERE id=?')
        .run(JSON.stringify(saved), id);
      const result = this.getAgent(id);
      this.db.exec('RELEASE save_agent_directory');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK TO save_agent_directory; RELEASE save_agent_directory');
      throw error;
    }
  }
  ensureScope(
    ontologyId,
    sourceIds = [],
    definition = this.definition(),
    { allowUnlinked = false } = {}
  ) {
    if (!this.store.snapshot.records.some(r => r.id === ontologyId && r.kind === 'ontology'))
      throw new AppError('本体不存在', 404);
    for (const id of sourceIds) {
      const s = this.store.getSource(id);
      if (
        !s ||
        (this.store.data.remote && !this.store.data.isActive(id)) ||
        (!allowUnlinked && !this.store.hasSource(ontologyId, id)) ||
        (definition.scope.sourceIds.length && !definition.scope.sourceIds.includes(s.id))
      )
        throw new AppError('资料不在当前 Agent 工作范围内', 403);
    }
  }
  createRun(
    input,
    {
      trigger = 'manual',
      requestKey = input.requestId || randomUUID(),
      definition = this.definition(),
      publishedGeneration = null,
      overviewSince = null,
      groupId = null,
    } = {}
  ) {
    if (typeof requestKey !== 'string' || !requestKey.length || requestKey.length > 200)
      throw new AppError('任务请求标识无效');
    if (!Array.isArray(input.sourceIds || [])) throw new AppError('资料范围格式无效');
    if (
      input.knowledgeIds !== undefined &&
      (!Array.isArray(input.knowledgeIds) ||
        !input.knowledgeIds.length ||
        input.knowledgeIds.length > 100 ||
        input.knowledgeIds.some(id => !idValid(id)) ||
        new Set(input.knowledgeIds).size !== input.knowledgeIds.length ||
        input.taskType !== 'maintenance' ||
        !Number.isSafeInteger(input.knowledgeGeneration))
    )
      throw new AppError('请选择有效的待核对知识及其版本');
    if (
      trigger === 'publication' &&
      (input.taskType !== 'overview' ||
        !Number.isSafeInteger(publishedGeneration) ||
        !this.store.publicationPolicy(input.ontologyId)?.overviewEnabled)
    )
      throw new AppError('本体发布规则未授权整理综述', 403);
    if (input.previewOnly && (input.taskType !== 'overview' || trigger !== 'manual'))
      throw new AppError('候选稿模式仅用于手动整理综述');
    const clean = {
      ...(input.previewOnly ? { previewOnly: true } : {}),
      ...(trigger === 'publication' ? { publishedGeneration } : {}),
      taskType: taskContract(input.taskType || 'extract').type,
      ontologyId: input.ontologyId,
      projectId: input.projectId || null,
      sourceIds: [...new Set(input.sourceIds || [])].sort(),
      instruction: String(input.instruction || '').trim(),
      refresh: input.refresh !== false,
      force: input.force === true,
      ...(input.overviewRepair && input.taskType === 'overview' ? { overviewRepair: true } : {}),
      ...(input.materialManifest ? { materialManifest: input.materialManifest } : {}),
      ...(input.materialSelection ? { materialSelection: input.materialSelection } : {}),
      ...(input.knowledgeIds
        ? {
            knowledgeIds: [...input.knowledgeIds].sort(),
            knowledgeGeneration: input.knowledgeGeneration,
          }
        : {}),
      ...(input.expectedGeneration !== undefined
        ? { expectedGeneration: input.expectedGeneration }
        : {}),
    };
    if (!Array.isArray(input.sourceIds || []) || clean.instruction.length > 16000)
      throw new AppError('任务参数无效');
    const requestHash = sha(canonical(clean)),
      prior = this.db.prepare('SELECT * FROM agent_runs WHERE request_key=?').get(requestKey);
    if (prior) {
      if (prior.request_hash !== requestHash)
        throw new AppError('同一请求标识不能用于不同任务', 409);
      return this.getRun(prior.id);
    }
    if (
      (clean.expectedGeneration !== undefined &&
        clean.expectedGeneration !== this.store.publication().generation) ||
      (clean.knowledgeGeneration !== undefined &&
        clean.knowledgeGeneration !== this.store.publication().generation)
    )
      throw new AppError('本体知识已变化，请重新读取并确认本次范围', 409);
    const knowledgeTargets = (clean.knowledgeIds || []).map(id => {
      const record = this.store.snapshot.records.find(
        r => r.id === id && r.kind === 'claim' && r.ontologyId === clean.ontologyId
      );
      if (!record) throw new AppError('待核对知识不在当前本体', 403);
      return structuredClone(record);
    });
    if (!definition.enabled) throw new AppError('本体管理 Agent 已停用，请先启用');
    const ontology = this.store.snapshot.records.find(r => r.id === clean.ontologyId);
    const incremental = trigger === scopeTrigger;
    if (
      incremental &&
      (!scopeEnabled(ontology) ||
        !this.store.data.remote ||
        clean.taskType !== 'extract' ||
        clean.sourceIds.length !== 1 ||
        clean.materialSelection?.length !== 1 ||
        clean.materialSelection[0].sourceId !== clean.sourceIds[0] ||
        !clean.materialSelection[0].snapshotId ||
        !clean.materialSelection[0].versionToken)
    )
      throw new AppError('持续更新需已启用的业务和确定的资料版本', 403);
    this.ensureScope(clean.ontologyId, clean.sourceIds, definition, { allowUnlinked: incremental });
    if (ontology.constructionMode === 'manual') {
      if (!incremental && !['manual', 'publication'].includes(trigger))
        throw new AppError('此本体仅接受用户手动任务', 409);
      if (clean.taskType !== 'overview' && !clean.sourceIds.length)
        throw new AppError('请显式选择本次资料，空范围不会读取全部来源');
      if (
        !incremental &&
        clean.sourceIds.some(
          id =>
            this.store.getSource(id, ontology.id)?.archiveOnly &&
            !clean.materialSelection?.some(
              record =>
                record.snapshotId &&
                this.store.data.sameSource(id, record.sourceId) &&
                this.store.materialRelations.linked(ontology.id, id, record.snapshotId)
            )
        )
      )
        throw new AppError('资料未选入当前本体范围', 403);
      if (
        clean.taskType === 'overview' &&
        !clean.overviewRepair &&
        !this.store.snapshot.records.some(r => r.kind === 'claim' && r.ontologyId === ontology.id)
      )
        throw new AppError('请先确认并发布知识，再整理综述');
    }
    const directoryAgent =
      !definition.skills || !definition.contextReads
        ? (() => {
            try {
              return this.getAgent(definition.id || AGENT_ID);
            } catch {
              return null;
            }
          })()
        : null;
    const frozenDefinition = directoryAgent
      ? {
          ...definition,
          skills:
            definition.skills ?? directoryAgent.skills.map(({ id, enabled }) => ({ id, enabled })),
          contextReads:
            definition.contextReads ??
            directoryAgent.contextReads.map(({ id, enabled }) => ({ id, enabled })),
        }
      : definition;
    const id = randomUUID(),
      createdAt = now(),
      payload = {
        ...clean,
        ...(clean.taskType === 'overview' && publishedGeneration != null
          ? { publishedGeneration }
          : {}),
        ...(groupId ? { groupId } : {}),
        ...(knowledgeTargets.length ? { knowledgeTargets } : {}),
        contract: taskContract(clean.taskType),
        epoch: ontology.epoch || 0,
        trigger,
        definition: frozenDefinition,
        phase: '等待执行',
        attempt: 1,
        threadId: null,
        turnId: null,
        summary: '',
        sourceVersions: [],
        changes: [],
        gaps: [],
        usage: null,
      };
    if (trigger === 'publication' && Number.isSafeInteger(overviewSince))
      payload.overviewSince = overviewSince;
    if (
      trigger === 'manual' &&
      clean.taskType === 'overview' &&
      !this.store.publicationPolicy(input.ontologyId)?.enabled
    )
      payload.previewOnly = true;
    if (ontology.constructionMode === 'manual') {
      const guide = frozenGuide(this.store, ontology.id);
      payload.guideSnapshot = {
        ...guide,
        decisions: applicableDecisions(this.store, ontology.id, guide.businesses),
      };
    }
    const { light, snapshot, hasSnapshot } = splitRunPayload(payload);
    const cols = runIndexColumns(payload);
    this.db
      .prepare(
        'INSERT INTO agent_runs(id,ontology,status,request_key,request_hash,payload,created_at,updated_at,epoch,legacy,revoked_material,archived_at,has_distinct_review,term_gaps_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)'
      )
      .run(
        id,
        clean.ontologyId,
        'queued',
        requestKey,
        requestHash,
        JSON.stringify(light),
        createdAt,
        createdAt,
        cols.epoch,
        cols.legacy,
        cols.revokedMaterial,
        cols.archivedAt,
        cols.hasDistinctReview,
        cols.termGapsJson
      );
    if (hasSnapshot) {
      this.db
        .prepare(
          'INSERT INTO agent_run_snapshots(run_id,payload) VALUES(?,?) ON CONFLICT(run_id) DO UPDATE SET payload=excluded.payload'
        )
        .run(id, JSON.stringify(snapshot));
      this.#setCachedSnapshot(id, snapshot);
    }
    this.log(
      id,
      'created',
      trigger === 'daily'
        ? '每日更新任务已创建'
        : trigger === 'source'
          ? '资料变化触发了本体管理任务'
          : '本体管理任务已创建'
    );
    return this.getRun(id);
  }
  #getCachedSnapshot(id) {
    const cache = snapshotCacheFor(this.db);
    if (cache.has(id)) {
      const value = cache.get(id);
      cache.delete(id);
      cache.set(id, value);
      return value;
    }
    const row = this.db.prepare('SELECT payload FROM agent_run_snapshots WHERE run_id=?').get(id);
    const parsed = row ? JSON.parse(row.payload) : null;
    if (parsed) this.#setCachedSnapshot(id, parsed);
    return parsed;
  }
  #setCachedSnapshot(id, snapshot) {
    const cache = snapshotCacheFor(this.db);
    if (cache.has(id)) cache.delete(id);
    else if (cache.size >= 32) {
      cache.delete(cache.keys().next().value);
    }
    cache.set(id, snapshot);
  }
  #evictCachedSnapshot(id) {
    snapshotCacheFor(this.db).delete(id);
  }
  getRun(id, { includeSnapshot = true } = {}) {
    const row = this.db
      .prepare('SELECT id,status,payload,created_at,updated_at FROM agent_runs WHERE id=?')
      .get(id);
    if (!row) throw new AppError('任务不存在', 404);
    const light = JSON.parse(row.payload);
    const snapshot = includeSnapshot ? this.#getCachedSnapshot(id) : null;
    if (includeSnapshot && TERMINAL_STATES.includes(row.status)) {
      this.#evictCachedSnapshot(id);
    }
    return {
      ...(snapshot ? { ...snapshot, ...light } : light),
      id: row.id,
      status: row.status,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
  getRunsByIds(ids, { includeSnapshot = false } = {}) {
    const result = new Map();
    const uniqueIds = [...new Set((ids || []).filter(Boolean))];
    if (!uniqueIds.length) return result;
    const chunkSize = 400;
    for (let i = 0; i < uniqueIds.length; i += chunkSize) {
      const chunk = uniqueIds.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = this.db
        .prepare(
          `SELECT id,status,payload,created_at,updated_at FROM agent_runs WHERE id IN (${placeholders})`
        )
        .all(...chunk);
      for (const row of rows) {
        const light = JSON.parse(row.payload);
        const snapshot = includeSnapshot ? this.#getCachedSnapshot(row.id) : null;
        if (includeSnapshot && TERMINAL_STATES.includes(row.status)) {
          this.#evictCachedSnapshot(row.id);
        }
        result.set(row.id, {
          ...(snapshot ? { ...snapshot, ...light } : light),
          id: row.id,
          status: row.status,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        });
      }
    }
    return result;
  }
  prepareQueuedModels(run, priorRun) {
    if (
      run.status !== 'queued' ||
      !run.definition ||
      run.legacy ||
      run.revokedMaterial ||
      run.archivedAt
    )
      return run;
    const previous = run.providerMigration?.models || frozenModelConfiguration(run.definition);
    const models = migrateRestrictedModels(previous, () => this.modelDefaults());
    if (!models) return run;
    const providerMigration = { at: now(), attempt: run.attempt, previous, models };
    const retryLogin =
      priorRun?.status === 'failed' &&
      priorRun.queuedAt &&
      priorRun.error === '请先在本机 Codex 登录 ChatGPT 账号';
    const saved = this.updateRun(run.id, {
      providerMigration,
      ...(retryLogin ? { queuedAt: priorRun.queuedAt } : {}),
    });
    this.log(
      run.id,
      'model-migration',
      '原模型服务已停用，后续改用工作台指定服务，保留已完成的进度',
      providerMigration
    );
    return saved;
  }
  updateRun(id, patch) {
    const current = this.getRun(id, { includeSnapshot: false });
    const status = patch.status || current.status;
    if (status !== current.status && !transitions[current.status]?.includes(status))
      throw new AppError(
        `任务已${['stopped', 'interrupted'].includes(current.status) ? '停止' : '更新'}，请刷新状态`,
        409
      );
    const reviewHistory =
      patch.qualityReview?.verdict === 'running' &&
      current.qualityReview &&
      current.qualityReview.verdict !== 'running'
        ? [...(current.reviewHistory || []), current.qualityReview]
        : current.reviewHistory;
    const { light: lightPatch, snapshot: snapshotPatch, hasSnapshot } = splitRunPayload(patch);
    const payload = { ...current, ...lightPatch, ...(reviewHistory ? { reviewHistory } : {}) };
    for (const key of ['id', 'status', 'createdAt', 'updatedAt']) delete payload[key];
    const cols = runIndexColumns(payload);
    const updatedAt = now();
    this.db
      .prepare(
        'UPDATE agent_runs SET status=?,payload=?,updated_at=?,epoch=?,legacy=?,revoked_material=?,archived_at=?,has_distinct_review=?,term_gaps_json=? WHERE id=?'
      )
      .run(
        status,
        JSON.stringify(payload),
        updatedAt,
        cols.epoch,
        cols.legacy,
        cols.revokedMaterial,
        cols.archivedAt,
        cols.hasDistinctReview,
        cols.termGapsJson,
        id
      );
    let snapshot = null;
    if (hasSnapshot) {
      const existing = this.#getCachedSnapshot(id);
      const mergedSnap = existing ? { ...existing, ...snapshotPatch } : snapshotPatch;
      this.db
        .prepare(
          'INSERT INTO agent_run_snapshots(run_id,payload) VALUES(?,?) ON CONFLICT(run_id) DO UPDATE SET payload=excluded.payload'
        )
        .run(id, JSON.stringify(mergedSnap));
      snapshot = mergedSnap;
      if (TERMINAL_STATES.includes(status)) this.#evictCachedSnapshot(id);
      else this.#setCachedSnapshot(id, mergedSnap);
    } else if (TERMINAL_STATES.includes(status)) {
      snapshot = this.#getCachedSnapshot(id);
      this.#evictCachedSnapshot(id);
    } else {
      snapshot = this.#getCachedSnapshot(id);
    }
    const saved = {
      ...(snapshot ? { ...snapshot, ...payload } : payload),
      id,
      status,
      createdAt: current.createdAt,
      updatedAt,
    };
    return status === 'queued' && status !== current.status
      ? this.prepareQueuedModels(saved, current)
      : saved;
  }
  listRuns({
    ontologyId = null,
    limit = 30,
    before = null,
    includeArchived = false,
    includeSnapshot = false,
  } = {}) {
    const where = includeArchived ? [] : ["archived_at=''"],
      args = [];
    if (ontologyId) {
      where.push('ontology=?');
      args.push(ontologyId);
    }
    if (before) {
      where.push('created_at<?');
      args.push(before);
    }
    return this.db
      .prepare(
        `SELECT id,status,payload,created_at,updated_at FROM agent_runs ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created_at DESC,id DESC LIMIT ?`
      )
      .all(...args, Math.min(100, Math.max(1, Number(limit) || 30)))
      .map(row => {
        const light = JSON.parse(row.payload);
        const snapshot = includeSnapshot ? this.#getCachedSnapshot(row.id) : null;
        if (includeSnapshot && TERMINAL_STATES.includes(row.status)) {
          this.#evictCachedSnapshot(row.id);
        }
        return {
          ...(snapshot ? { ...snapshot, ...light } : light),
          id: row.id,
          status: row.status,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        };
      });
  }
  nextRun(exclude = []) {
    const excluded = exclude.length
      ? ' AND id NOT IN (' + exclude.map(() => '?').join(',') + ')'
      : '';
    // Give an interrupted review one chance at the next free slot. The runtime
    // still checks backoff and source locks. A coalesced publication gets the next
    // available slot ahead of the extraction backlog, within the same concurrency cap.
    const row = this.db
      .prepare(
        `SELECT a.id FROM agent_runs a WHERE a.status='queued' AND a.archived_at=''
      AND (json_extract(a.payload,'$.trigger') IS NOT ? OR NOT EXISTS (
        SELECT 1 FROM agent_runs b WHERE b.ontology=a.ontology AND b.rowid<a.rowid AND b.status IN ('queued','reading','running')
        AND json_extract(b.payload,'$.trigger')=? AND b.archived_at=''
        AND json_extract(b.payload,'$.sourceIds[0]')=json_extract(a.payload,'$.sourceIds[0]')))
      ` +
          excluded +
          ` ORDER BY CASE WHEN json_extract(a.payload,'$.reviewReady')=1
             AND json_extract(a.payload,'$.connectionRetries')=1
             AND json_extract(a.payload,'$.nextRetryAt') IS NOT NULL THEN 0
             WHEN json_extract(a.payload,'$.taskType')='overview'
              AND json_extract(a.payload,'$.trigger')='publication'
              AND coalesce(json_extract(a.payload,'$.connectionRetries'),0)=0 THEN 1 ELSE 2 END,
             COALESCE(json_extract(a.payload,'$.queuedAt'),a.created_at),a.rowid LIMIT 1`
      )
      .get(scopeTrigger, scopeTrigger, ...exclude);
    return row ? this.getRun(row.id) : null;
  }
  createBatch(input) {
    if (!isRecord(input)) throw new AppError('批次参数无效');
    const { id = randomUUID(), ontologyId, syncRunId = null, status = 'queued' } = input;
    if (
      !idValid(id) ||
      !idValid(ontologyId) ||
      (syncRunId !== null && !idValid(syncRunId)) ||
      !idValid(status)
    )
      throw new AppError('批次编号、本体、同步运行或状态无效');
    const at = now();
    const result = this.db
      .prepare(
        `INSERT INTO agent_batches VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(id) DO NOTHING`
      )
      .run(
        id,
        ontologyId,
        syncRunId,
        status,
        batchPayload({ ...input, deletedAt: undefined }),
        at,
        at
      );
    if (!result.changes) throw new AppError('该批次编号已存在', 409);
    return this.getBatch(id);
  }
  getBatch(id) {
    const row = this.db
      .prepare(
        `SELECT * FROM agent_batches
      WHERE id=? AND json_extract(payload,'$.deletedAt') IS NULL`
      )
      .get(id);
    if (!row) throw new AppError('批次不存在', 404);
    return batchValue(row);
  }
  findBatchBySyncRun(syncRunId) {
    if (!syncRunId) return null;
    const row = this.db
      .prepare(
        `SELECT * FROM agent_batches
      WHERE sync_run_id=? AND json_extract(payload,'$.deletedAt') IS NULL
      ORDER BY created_at DESC,rowid DESC LIMIT 1`
      )
      .get(syncRunId);
    return row ? batchValue(row) : null;
  }
  updateBatch(id, patch) {
    if (!isRecord(patch)) throw new AppError('批次参数无效');
    const current = this.getBatch(id);
    const { status = current.status, syncRunId = current.syncRunId } = patch;
    if (!idValid(status) || (syncRunId !== null && !idValid(syncRunId)))
      throw new AppError('批次状态或同步运行编号无效');
    const value = { ...current, ...patch, deletedAt: current.deletedAt };
    this.db
      .prepare('UPDATE agent_batches SET sync_run_id=?,status=?,payload=?,updated_at=? WHERE id=?')
      .run(syncRunId, status, batchPayload(value), now(), id);
    return this.getBatch(id);
  }
  deleteBatch(id) {
    const current = this.getBatch(id);
    const deletedAt = now();
    this.db
      .prepare('UPDATE agent_batches SET payload=?,updated_at=? WHERE id=?')
      .run(batchPayload({ ...current, deletedAt }), deletedAt, id);
  }
  listBatches({ ontologyId, source, status, q, limit = 30 } = {}) {
    const where = ["json_extract(payload,'$.deletedAt') IS NULL"];
    const params = [];
    if (ontologyId) {
      where.push('ontology=?');
      params.push(ontologyId);
    }
    if (source) {
      where.push(
        "COALESCE(json_extract(payload,'$.source'),json_extract(payload,'$.triggerType'))=?"
      );
      params.push(source);
    }
    if (status) {
      where.push('status=?');
      params.push(status);
    }
    if (String(q ?? '').trim()) {
      where.push(
        "instr(lower(id || ' ' || coalesce(sync_run_id, '') || ' ' || payload),lower(?))>0"
      );
      params.push(String(q).trim());
    }
    return this.db
      .prepare(
        `SELECT * FROM agent_batches WHERE ${where.join(' AND ')}
      ORDER BY created_at DESC,rowid DESC LIMIT ?`
      )
      .all(...params, Math.trunc(Math.min(100, Math.max(1, Number(limit) || 30))))
      .map(batchValue);
  }
  #watermarkSnapshot(snapshotId) {
    if (!snapshotId || !this.store.readSnapshot) return null;
    try {
      return this.store.readSnapshot(snapshotId);
    } catch (error) {
      if (
        error.code === 'ENOENT' ||
        error.status === 404 ||
        (error.status === 400 && !/^[a-f0-9]{64}$/.test(snapshotId))
      )
        return null;
      throw error;
    }
  }
  getWatermark(ontologyId, sourceId) {
    const current = this.db
      .prepare(
        `SELECT ontology AS ontologyId,source_id AS sourceId,snapshot_id AS snapshotId,
      last_message_id AS lastMessageId,last_message_at AS lastMessageAt,updated_at AS updatedAt
      FROM agent_source_watermarks WHERE ontology=? AND source_id=?`
      )
      .get(ontologyId, sourceId);
    if (current) {
      const snapshot = this.#watermarkSnapshot(current.snapshotId);
      if (!snapshot) return { ...current };
      const pending = new Set(buildChatIncrementalSlice(snapshot, current).newBlockIds);
      return {
        ...current,
        processedMessageIds: chatMessageBlocks(snapshot)
          .filter(block => !pending.has(block.id))
          .map(block => block.messageId || block.id),
      };
    }
    const rows = this.db
      .prepare(
        `SELECT a.payload,s.payload AS snapshot,a.updated_at FROM agent_runs a
      LEFT JOIN agent_run_snapshots s ON s.run_id=a.id
      WHERE a.ontology=? AND a.status='completed' AND a.archived_at=''
        AND json_extract(a.payload,'$.taskType') IS NOT 'overview'
      ORDER BY a.updated_at DESC,a.rowid DESC`
      )
      .iterate(ontologyId);
    for (const row of rows) {
      const merged = mergeRunSnapshot(row.payload, row.snapshot);
      const versions = (merged.sourceVersions || []).filter(
        version =>
          version.snapshotId &&
          (!version.kind || version.kind === 'chat') &&
          this.store.data.sameSource(version.id || version.sourceId, sourceId)
      );
      if (!versions.length) continue;
      const processed = new Map();
      for (const version of versions) {
        const snapshot = this.#watermarkSnapshot(version.snapshotId);
        if (!snapshot) continue;
        const allowed = version.blockIds && new Set(version.blockIds);
        const blocks = chatMessageBlocks(snapshot).filter(
          block => !allowed || allowed.has(block.id)
        );
        for (const block of blocks)
          processed.set(block.messageId || block.id, { block, snapshotId: version.snapshotId });
      }
      if (processed.size) {
        const { latestMessageId, latestMessageAt } = buildChatIncrementalSlice({
          blocks: [...processed.values()].map(item => item.block),
        });
        const time = materialTime(latestMessageAt);
        return {
          ontologyId,
          sourceId,
          snapshotId: processed.get(latestMessageId).snapshotId,
          lastMessageId: latestMessageId,
          lastMessageAt: time === null ? null : new Date(time).toISOString(),
          updatedAt: row.updated_at,
          processedMessageIds: [...processed.keys()],
        };
      }
    }
    return null;
  }
  setWatermark(ontologyId, sourceId, data) {
    if (!isRecord(data)) throw new AppError('群聊水位无效');
    const { snapshotId = null, lastMessageId = null, lastMessageAt = null } = data;
    const time = materialTime(lastMessageAt);
    if (
      !idValid(ontologyId) ||
      !idValid(sourceId) ||
      [snapshotId, lastMessageId].some(
        value => value !== null && (typeof value !== 'string' || !value.trim())
      ) ||
      (lastMessageAt !== null && (time === null || !Number.isFinite(new Date(time).getTime())))
    )
      throw new AppError('群聊水位无效');
    this.db
      .prepare(
        `INSERT INTO agent_source_watermarks VALUES(?,?,?,?,?,?)
      ON CONFLICT(ontology,source_id) DO UPDATE SET snapshot_id=excluded.snapshot_id,
        last_message_id=excluded.last_message_id,last_message_at=excluded.last_message_at,updated_at=excluded.updated_at
      WHERE agent_source_watermarks.last_message_at IS NULL OR excluded.last_message_at>=agent_source_watermarks.last_message_at`
      )
      .run(
        ontologyId,
        sourceId,
        snapshotId,
        lastMessageId,
        time === null ? null : new Date(time).toISOString(),
        now()
      );
    return this.getWatermark(ontologyId, sourceId);
  }
  #logEvent(runId, type, text, payload) {
    this.db
      .prepare(
        'INSERT INTO agent_run_events(run_id,type,text,payload,created_at) VALUES(?,?,?,?,?)'
      )
      .run(runId, type, text, JSON.stringify(payload), now());
  }
  log(runId, type, text, payload = {}) {
    this.#logEvent(runId, type, String(text).slice(0, 16000), payload);
  }
  logCodexPrompt(runId, prompt, meta = {}) {
    this.#logEvent(runId, 'prompt', codexEventValue(String(prompt)), codexEventValue(meta));
  }
  logCodexTool(runId, { tool, summary, input, output, threadId, stage }) {
    this.#logEvent(
      runId,
      'tool',
      codexEventValue(String(summary ?? tool ?? '')),
      codexEventValue({ tool, summary, input, output, threadId, stage })
    );
  }
  transcript(runId) {
    return this.db
      .prepare(
        `SELECT id,type,text,payload,created_at AS createdAt FROM agent_run_events
      WHERE run_id=? AND type IN ('prompt','tool','message','instruction','system') ORDER BY id`
      )
      .all(runId)
      .map(row => {
        const payload = JSON.parse(row.payload);
        return {
          ...row,
          payload,
          threadId: payload?.threadId ?? null,
          stage: payload?.stage ?? null,
        };
      });
  }
  events(runId, after = 0) {
    return this.db
      .prepare(
        'SELECT id,type,text,payload,created_at AS createdAt FROM agent_run_events WHERE run_id=? AND id>? ORDER BY id LIMIT 200'
      )
      .all(runId, Number(after) || 0)
      .map(r => ({ ...r, payload: JSON.parse(r.payload) }));
  }
  messages(runId) {
    return this.db
      .prepare(
        "SELECT text,created_at AS createdAt,json_extract(payload,'$.threadId') AS threadId FROM agent_run_events WHERE run_id=? AND type='message' ORDER BY id"
      )
      .all(runId);
  }
  listReplays(ontologyId) {
    const ontology = this.store.snapshot.records.find(
      r => r.id === ontologyId && r.kind === 'ontology'
    );
    if (!ontology) return [];
    return this.db
      .prepare(
        'SELECT id,title,created_at AS createdAt FROM agent_replay_history WHERE ontology=? AND epoch=? ORDER BY created_at DESC,id'
      )
      .all(ontologyId, ontology.epoch || 0);
  }
  getReplay(id) {
    const row = this.db
      .prepare(
        'SELECT id,ontology AS ontologyId,epoch,title,created_at AS createdAt,body FROM agent_replay_history WHERE id=?'
      )
      .get(id);
    const ontology =
      row &&
      this.store.snapshot.records.find(r => r.id === row.ontologyId && r.kind === 'ontology');
    if (!ontology || row.epoch !== (ontology.epoch || 0)) throw new AppError('回放记录不存在', 404);
    return { ...row, replay: true };
  }
  saveReplay({ runId, ontologyId, expectedEpoch, title, createdAt, body }) {
    if (
      typeof runId !== 'string' ||
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(runId) ||
      typeof title !== 'string' ||
      !title.trim() ||
      title.length > 160 ||
      typeof body !== 'string' ||
      !body.trim() ||
      body.length > 500000 ||
      typeof createdAt !== 'string' ||
      !Number.isFinite(Date.parse(createdAt))
    )
      throw new AppError('回放记录的任务编号、标题、日期或内容无效');
    const ontology = this.store.snapshot.records.find(
      r => r.id === ontologyId && r.kind === 'ontology'
    );
    if (!ontology) throw new AppError('本体不存在', 404);
    if (expectedEpoch !== (ontology.epoch || 0))
      throw new AppError('本体已重置，请重新核对回放归属', 409);
    const id = 'replay-' + runId;
    this.db
      .prepare('INSERT INTO agent_replay_history VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING')
      .run(id, ontologyId, expectedEpoch, title, createdAt, body);
    const saved = this.getReplay(id);
    if (
      saved.ontologyId !== ontologyId ||
      saved.title !== title ||
      saved.createdAt !== createdAt ||
      saved.body !== body
    )
      throw new AppError('该回放编号已有另一份记录', 409);
    return { id, title, createdAt };
  }
  addEvent(id, ontologyId, type, payload = {}) {
    this.db
      .prepare(
        'INSERT INTO agent_events(id,ontology,type,payload,created_at) VALUES(?,?,?,?,?) ON CONFLICT(id) DO NOTHING'
      )
      .run(id, ontologyId, type, JSON.stringify(payload), now());
  }
  pendingEvents() {
    return this.db
      .prepare("SELECT * FROM agent_events WHERE state='pending' ORDER BY created_at LIMIT 100")
      .all()
      .map(e => ({ ...e, payload: JSON.parse(e.payload) }));
  }
  consumeEvent(id) {
    this.db.prepare("UPDATE agent_events SET state='handled' WHERE id=?").run(id);
  }
  read(runId, sourceId, snapshotId, kind, ids) {
    const insert = this.db.prepare('INSERT OR IGNORE INTO agent_read_ledger VALUES(?,?,?,?,?)');
    for (const id of ids) insert.run(runId, sourceId, snapshotId, kind, id);
  }
  unread(runId, sourceId, snapshotId, kind, ids) {
    if (!ids?.length) return;
    const del = this.db.prepare(
      'DELETE FROM agent_read_ledger WHERE run_id=? AND source_id=? AND snapshot_id=? AND kind=? AND item_id=?'
    );
    for (const id of ids) del.run(runId, sourceId, snapshotId, kind, id);
  }
  readIds(runId, sourceId, snapshotId, kind) {
    return this.db
      .prepare(
        'SELECT item_id FROM agent_read_ledger WHERE run_id=? AND source_id=? AND snapshot_id=? AND kind=?'
      )
      .all(runId, sourceId, snapshotId, kind)
      .map(r => r.item_id);
  }
  sourceState(ontologyId, sourceId) {
    const direct = this.db
      .prepare('SELECT * FROM agent_source_states WHERE ontology=? AND source_id=?')
      .get(ontologyId, sourceId);
    if (direct) return direct;
    return this.db
      .prepare(
        'SELECT state.* FROM agent_source_states state JOIN agent_runs run ON run.id=state.run_id WHERE state.ontology=? ORDER BY run.updated_at DESC'
      )
      .all(ontologyId)
      .find(state => this.store.data.sameSource(state.source_id, sourceId));
  }
  markSource(runId, source) {
    const run = this.getRun(runId);
    // Earlier queued work can finish last. Keep the checkpoint of the later request.
    this.db
      .prepare(
        `INSERT INTO agent_source_states VALUES(?,?,?,?,?)
      ON CONFLICT(ontology,source_id) DO UPDATE SET content_hash=excluded.content_hash,snapshot_id=excluded.snapshot_id,run_id=excluded.run_id
      WHERE (SELECT rowid FROM agent_runs WHERE id=excluded.run_id) >= COALESCE((SELECT rowid FROM agent_runs WHERE id=agent_source_states.run_id),0)`
      )
      .run(
        run.ontologyId,
        source.id,
        source.sourceContentHash || source.contentHash,
        source.headSnapshotId || source.snapshotId,
        runId
      );
  }
  metadata(key, value) {
    if (value === undefined)
      return this.db.prepare('SELECT value FROM agent_meta WHERE key=?').get(key)?.value;
    this.db
      .prepare(
        'INSERT INTO agent_meta VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value'
      )
      .run(key, value);
    return value;
  }
}

export function sourceFingerprint(snapshot) {
  const clean = value =>
    Array.isArray(value)
      ? value.map(clean)
      : value && typeof value === 'object'
        ? Object.fromEntries(
            Object.entries(value)
              .filter(
                ([k]) =>
                  !['capturedAt', 'captured_at', 'supplementedAt', 'ocr', 'ocrError'].includes(k)
              )
              .map(([k, v]) => [k, clean(v)])
          )
        : value;
  const blocks = snapshot.blocks?.map(block => {
    const entries = dictionaryMeaning(snapshot, block);
    return entries ? { ...block, dictionaryEntries: entries } : block;
  });
  return sha(
    canonical(
      clean({
        blocks,
        media: (snapshot.media || []).map(m => ({
          id: m.id,
          asset: m.asset,
          error: m.error,
          commentId: m.commentId,
        })),
        comments: snapshot.comments || [],
        components: snapshot.components || [],
        coverage: snapshot.source?.coverage,
      })
    )
  );
}
