import {
  AppError,
  canonical,
  extractLarkTenant,
  isLarkAppLinkHost,
  isLarkHost,
  plain,
  sha,
} from '../../shared/storage-utils.mjs';
import { randomUUID } from 'node:crypto';
import { sourceIdentity, bitableViewScope } from './data-store.mjs';
import { nativeEntry, originalDocumentKey } from '../../shared/material-identity.mjs';
import { projectSnapshot } from './material-read-scope.mjs';
import { recordChange } from './catalog-state.mjs';
import { uncoveredRanges } from '../catalog/material-catalog.mjs';
import { chatIdPattern, normalizeSourceInput } from '../../shared/source-list.mjs';
import { effectiveUpdatePlan, normalizePlan, patchSyncSettings } from '../sync/schedule-policy.mjs';

export const SOURCE_KINDS = ['document', 'chat', 'meeting', 'manual'];
const now = () => new Date().toISOString();
const PARTS = {
  document: ['body', 'comments', 'images', 'attachments'],
  chat: ['messages', 'members', 'attachments'],
  meeting: ['transcript', 'summary', 'recording', 'roster'],
  manual: ['body', 'attachments'],
};
const fields = new Set([
  'executor',
  'updateMode',
  'intervalMinutes',
  'parts',
  'review',
  'range',
  'exclude',
]);

export function identifySource(value) {
  const input = normalizeSourceInput(value).trim().replaceAll('\\&', '&').replaceAll('&amp;', '&');
  if (input.startsWith('oc_') && !chatIdPattern.test(input))
    throw new AppError('群 ID 格式无效，请使用完整的 oc_ 开头的群 ID，或粘贴打开群的链接');
  let url;
  try {
    url = new URL(input);
  } catch {
    throw new AppError('无法识别来源，请粘贴飞书／Lark 链接或 oc_ 开头的群 ID');
  }
  if (url.protocol !== 'https:' || url.username || url.password)
    throw new AppError('请使用不含账号密码的 HTTPS 原始链接');
  const path = url.pathname.replace(/\/$/, ''),
    app = isLarkAppLinkHost(url.hostname);
  const native = isLarkHost(url.hostname);
  const resource = path.match(/^\/(docx|wiki|sheets|slides|minutes)\/([a-zA-Z0-9_-]+)$/);
  let source;
  if (native && resource && !app) {
    const sheet = url.searchParams.get('sheet');
    if (resource[1] === 'minutes') {
      url.search = '';
      url.hash = '';
    }
    source = {
      kind: resource[1] === 'minutes' ? 'meeting' : 'document',
      url: url.href,
      ...(['wiki', 'sheets'].includes(resource[1]) && /^[a-zA-Z0-9_-]{1,64}$/.test(sheet || '')
        ? { rosterSheet: sheet }
        : {}),
      ...(resource[1] === 'minutes' ? { minuteToken: resource[2] } : {}),
    };
  } else if (
    app &&
    path === '/client/chat/open' &&
    chatIdPattern.test(url.searchParams.get('openChatId') || '')
  ) {
    source = {
      kind: 'chat',
      chatId: url.searchParams.get('openChatId'),
      url:
        url.origin + path + '?openChatId=' + encodeURIComponent(url.searchParams.get('openChatId')),
    };
  } else if (
    app &&
    path === '/client/vctab/open' &&
    /^\d{10,30}$/.test(url.searchParams.get('meetingId') || '')
  ) {
    source = {
      kind: 'meeting',
      meetingId: url.searchParams.get('meetingId'),
      url:
        url.origin +
        path +
        '?source=chat&action=detail&meetingId=' +
        url.searchParams.get('meetingId'),
    };
  } else if (native && !app && /^\/(base|bitable)\//.test(path)) {
    const bitable = bitableViewScope(url);
    if (!bitable) throw new AppError('请复制飞书多维表格中指定视图的链接，链接需包含数据表和视图');
    source = { kind: 'document', bitable, url: url.href };
  } else throw new AppError('请使用飞书／Lark 文档、表格、妙记、会议或打开已有群的链接');
  source.tenant = extractLarkTenant(url.hostname);
  if (source.kind === 'document') {
    source.originalUrl = url.href;
    source.registrationScope = nativeEntry(source).scope;
  }
  source.identity =
    source.kind === 'document' ? originalDocumentKey(source) : sourceIdentity(source);
  source.id = 'src-' + sha(source.identity).slice(0, 32);
  return source;
}

function validatePolicy(kind, value, { partial = false } = {}) {
  if (!SOURCE_KINDS.includes(kind) || !value || typeof value !== 'object' || Array.isArray(value))
    throw new AppError('采集策略格式无效');
  if (Object.keys(value).some(key => !fields.has(key))) throw new AppError('采集策略包含未知配置');
  if (value.executor !== undefined && !['local', 'manual'].includes(value.executor))
    throw new AppError('采集执行方式无效');
  if (value.updateMode !== undefined && !['manual', 'scheduled'].includes(value.updateMode))
    throw new AppError('更新方式无效');
  if (
    value.intervalMinutes !== undefined &&
    (!Number.isInteger(value.intervalMinutes) ||
      value.intervalMinutes < 5 ||
      value.intervalMinutes > 525600)
  )
    throw new AppError('自动检查间隔须为 5 分钟至一年');
  if (
    value.parts !== undefined &&
    (!Array.isArray(value.parts) ||
      !value.parts.length ||
      value.parts.some(part => !PARTS[kind].includes(part)) ||
      new Set(value.parts).size !== value.parts.length)
  )
    throw new AppError('获取内容不适用于该来源类型');
  if (value.review !== undefined && !['automatic', 'confirm'].includes(value.review))
    throw new AppError('资料使用规则无效');
  if (value.range !== undefined && value.range !== null) {
    if (
      kind !== 'chat' ||
      typeof value.range !== 'object' ||
      !Number.isFinite(Date.parse(value.range.from)) ||
      (value.range.to != null &&
        (!Number.isFinite(Date.parse(value.range.to)) ||
          Date.parse(value.range.from) >= Date.parse(value.range.to)))
    )
      throw new AppError('群聊请配置有效的起始时间及可选截止时间；其他类型不使用群聊时间范围');
    if (Object.keys(value.range).some(key => !['from', 'to'].includes(key)))
      throw new AppError('时间范围配置无效');
  }
  if (
    value.exclude !== undefined &&
    (!Array.isArray(value.exclude) ||
      value.exclude.some(item => typeof item !== 'string' || item.length > 300) ||
      value.exclude.length > 100)
  )
    throw new AppError('排除项格式无效');
  if (
    !partial &&
    kind === 'manual' &&
    (value.executor !== 'manual' || value.updateMode !== 'manual')
  )
    throw new AppError('人工材料按需导入，不自动采集');
  return structuredClone(value);
}

/** Authoritative source scope and policies. Does not collect or interpret business facts. */
export class SourceRegistry {
  constructor(store) {
    this.store = store;
    this.db = store.db;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS collection_policies(kind TEXT PRIMARY KEY,payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS source_settings(source_id TEXT PRIMARY KEY,payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS policy_versions(kind TEXT,version INTEGER,payload TEXT NOT NULL,PRIMARY KEY(kind,version));
      CREATE TABLE IF NOT EXISTS source_setting_versions(source_id TEXT,version INTEGER,payload TEXT NOT NULL,PRIMARY KEY(source_id,version));
      CREATE TABLE IF NOT EXISTS material_decisions(source_id TEXT,snapshot_id TEXT,payload TEXT NOT NULL,PRIMARY KEY(source_id,snapshot_id));
      CREATE TABLE IF NOT EXISTS material_decision_events(sequence INTEGER PRIMARY KEY AUTOINCREMENT,source_id TEXT,snapshot_id TEXT,payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS source_coverage(id TEXT PRIMARY KEY,source_id TEXT NOT NULL,payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS source_manual_imports(id TEXT PRIMARY KEY,input_hash TEXT NOT NULL,payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS source_metadata_observations(source_id TEXT PRIMARY KEY,payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS reference_scope_requests(request_id TEXT PRIMARY KEY,input_hash TEXT NOT NULL,result TEXT NOT NULL);
    `);
    for (const kind of SOURCE_KINDS)
      this.db.prepare('INSERT OR IGNORE INTO collection_policies VALUES(?,?)').run(
        kind,
        JSON.stringify({
          kind,
          version: 1,
          executor: kind === 'manual' ? 'manual' : 'local',
          updateMode: 'manual',
          intervalMinutes: 1440,
          parts: PARTS[kind].filter(part => part !== 'recording' && part !== 'roster'),
          review: 'automatic',
          range: null,
          exclude: [],
          updatedAt: now(),
        })
      );
    for (const row of this.db.prepare('SELECT kind,payload FROM collection_policies').all())
      this.db
        .prepare('INSERT OR IGNORE INTO policy_versions VALUES(?,?,?)')
        .run(row.kind, JSON.parse(row.payload).version, row.payload);
    for (const row of this.db.prepare('SELECT source_id,payload FROM source_settings').all())
      this.db
        .prepare('INSERT OR IGNORE INTO source_setting_versions VALUES(?,?,?)')
        .run(row.source_id, JSON.parse(row.payload).version, row.payload);
    store.admit = (source, snapshot, context) => this.assertAccepted(source, snapshot, context);
  }
  activeScope() {
    const row = this.db
      .prepare("SELECT payload FROM catalog_options WHERE key='active_scope'")
      .get();
    return row ? JSON.parse(row.payload) : null;
  }
  referenceScope() {
    const row = this.db
      .prepare("SELECT payload FROM catalog_options WHERE key='reference_scope'")
      .get();
    return row ? JSON.parse(row.payload) : { version: 0, allowed: [], excluded: [] };
  }
  async confirmReferenceScope(input, { actor = 'agent', checkOnline } = {}) {
    const origin = input.onlineSource;
    if (!origin || actor !== 'human' || this.referenceScope().version !== input.version)
      return this.setReferenceScope(input, { actor });
    if (
      typeof origin.sourceId !== 'string' ||
      (origin.snapshotId !== null &&
        origin.snapshotId !== undefined &&
        typeof origin.snapshotId !== 'string') ||
      !(typeof origin.revision === 'string' || Number.isSafeInteger(origin.revision))
    )
      throw new AppError('请提供可核对的来源、已保存版本和在线修订号');
    const source = this.store.getSource(origin.sourceId);
    if (
      !source ||
      source.kind !== 'document' ||
      !this.inScope(source.id) ||
      (origin.snapshotId ?? null) !== (source.snapshotId ?? null) ||
      origin.revision == null
    )
      throw new AppError('待核对的引用须来自当前范围内的已保存文档', 409);
    const observed = await checkOnline(source, { includeReferences: true });
    if (
      observed.identity !== source.identity ||
      observed.nativeKind !== 'docx' ||
      observed.revision == null ||
      String(observed.revision) !== String(origin.revision) ||
      !Array.isArray(observed.references) ||
      !this.inScope(source.id) ||
      (this.store.getSource(source.id)?.snapshotId ?? null) !== (origin.snapshotId ?? null)
    )
      throw new AppError('在线文档或使用范围已变化，请重新核对引用', 409);
    return this.setReferenceScope(input, { actor, observed });
  }
  setReferenceScope(input, { actor = 'agent', observed } = {}) {
    if (actor !== 'human')
      throw new AppError('扩展原文读取范围或排除原文内容需要用户明确决定', 403);
    const { requestId, version, allowed = [], excluded = [], reason } = input;
    if (
      !/^[a-zA-Z0-9_-]{1,100}$/.test(requestId || '') ||
      !Array.isArray(allowed) ||
      allowed.length > 100 ||
      !Array.isArray(excluded) ||
      excluded.length > 100 ||
      !plain(reason)
    )
      throw new AppError('请提供明确的引用块范围和决定依据');
    const hash = sha(canonical(input)),
      old = this.db
        .prepare('SELECT * FROM reference_scope_requests WHERE request_id=?')
        .get(requestId);
    if (old) {
      if (old.input_hash !== hash) throw new AppError('同一请求不能用于不同引用范围', 409);
      return JSON.parse(old.result);
    }
    const current = this.referenceScope();
    if (current.version !== version) throw new AppError('引用范围已更新，请刷新', 409);
    const known = [];
    for (const source of this.store
      .sources()
      .filter(source => source.snapshotId && this.inScope(source.id))) {
      const snapshot = this.store.readSnapshot(source.snapshotId);
      for (const c of snapshot.components || []) {
        const ref = c.nativeBlock?.reference_synced || {};
        const documentId = ref.source_document_id || c['src-token'],
          blockId = ref.source_block_id || c['src-block-id'];
        if (documentId && blockId)
          known.push({ sourceId: source.id, componentId: c.id, documentId, blockId });
      }
    }
    const observedRefs = observed
      ? observed.references.map(ref => ({
          sourceId: input.onlineSource.sourceId,
          componentId: ref.componentId,
          documentId: ref.documentId,
          blockId: ref.blockId,
        }))
      : [];
    const allowedOrigins = known.concat(observedRefs);
    for (const pair of allowed)
      if (
        !allowedOrigins.some(
          item => item.documentId === pair.documentId && item.blockId === pair.blockId
        )
      )
        throw new AppError('只能授权当前范围中已经明确引用的原文块');
    const exclusions = excluded.map(value => {
      const item = allowedOrigins.find(
        item => item.sourceId === value.sourceId && item.componentId === value.componentId
      );
      if (!item || !plain(value.reason)) throw new AppError('排除项必须对应当前原文中的明确引用块');
      return { ...item, reason: plain(value.reason) };
    });
    const result = {
      version: version + 1,
      allowed: [...new Map(allowed.map(pair => [canonical(pair), pair])).values()],
      excluded: exclusions,
      reason: plain(reason),
      actor,
      updatedAt: now(),
      ...(observed && {
        verifiedOrigin: {
          sourceId: input.onlineSource.sourceId,
          revision: observed.revision,
          checkedAt: observed.checkedAt,
        },
      }),
    };
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(
          "INSERT INTO catalog_options VALUES('reference_scope',?) ON CONFLICT(key) DO UPDATE SET payload=excluded.payload"
        )
        .run(JSON.stringify(result));
      this.db
        .prepare('INSERT INTO reference_scope_requests VALUES(?,?,?)')
        .run(requestId, hash, JSON.stringify(result));
      recordChange(this.db, 'scope.references', 'reference_scope', { version: result.version });
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  entryState(id) {
    if (!this.store.getSource(id)) throw new AppError('原入口不存在', 404);
    return this.store.entryState(id);
  }
  setEntryEnabled({ id, enabled, version, reason } = {}) {
    const source = this.store.getSource(id);
    if (!source || !this.inScope(id)) throw new AppError('原入口不在当前操作范围', 403);
    const prior = this.entryState(id);
    if (typeof enabled !== 'boolean' || version !== prior.version)
      throw new AppError('入口状态已更新，请重新确认', 409);
    if (enabled && prior.requiresImport)
      throw new AppError('原入口已改指或存在身份冲突，请按新资料重新登记', 409);
    if (enabled === prior.enabled) return prior;
    return this.store.changeEntryState(source.id, {
      enabled,
      reason: enabled ? null : plain(reason || '已停用此入口').slice(0, 300),
    });
  }
  assertCollectable(id) {
    const source = this.store.getSource(id);
    if (!source || !this.inScope(id)) throw new AppError('来源不在当前确认范围内，未归档', 403);
    const state = this.entryState(id);
    if (!state.enabled) throw new AppError(state.reason || '此入口已停用', 409);
    if (source.kind === 'document' && nativeEntry(source)?.scope.kind === 'unresolved')
      throw new AppError('范围待核实', 409);
    this.store.assertMaterialWritable(this.store.materialId(id));
    return source;
  }
  exclusionsFor(id, rules = this.referenceScope()) {
    const members = new Set(this.store.materialSources(id).map(source => source.id));
    return rules.excluded
      .filter(item => members.has(item.sourceId))
      .map(item => ({
        ...item,
        originalSourceId: item.sourceId,
        sourceId: id,
      }));
  }
  readableSnapshot(source, snapshot) {
    if (!this.inScope(source.id)) throw new AppError('原入口当前不可读', 403);
    return projectSnapshot(source, snapshot, this.effective(source.id));
  }
  inScope(id) {
    const scope = this.activeScope();
    return !scope || scope.sourceIds.includes(this.store.resolveId(id));
  }
  activateScope({ id, version = 0, sourceIds, window, exclusions = [] }) {
    const previous = this.activeScope();
    if ((previous?.version || 0) !== version)
      throw new AppError('资料范围已变化，请刷新后重试', 409);
    if (
      typeof id !== 'string' ||
      !/^[a-zA-Z0-9_-]{1,100}$/.test(id) ||
      !Array.isArray(sourceIds) ||
      !sourceIds.length ||
      sourceIds.some(id => !this.store.getSource(id))
    )
      throw new AppError('请提供明确的已登记来源范围');
    if (
      window &&
      (!Number.isFinite(Date.parse(window.from)) ||
        !Number.isFinite(Date.parse(window.to)) ||
        Date.parse(window.from) >= Date.parse(window.to))
    )
      throw new AppError('资料范围时间无效');
    if (
      !Array.isArray(exclusions) ||
      exclusions.some(value => typeof value !== 'string' || value.length > 300)
    )
      throw new AppError('排除范围格式无效');
    const value = {
      id,
      version: version + 1,
      sourceIds: [...new Set(sourceIds.map(id => this.store.resolveId(id)))],
      window: window || null,
      exclusions,
      updatedAt: now(),
    };
    this.db.exec('SAVEPOINT active_scope');
    try {
      this.db
        .prepare(
          "INSERT INTO catalog_options VALUES('active_scope',?) ON CONFLICT(key) DO UPDATE SET payload=excluded.payload"
        )
        .run(JSON.stringify(value));
      recordChange(this.db, 'scope.updated', id, { version: value.version });
      this.db.exec('RELEASE active_scope');
      return value;
    } catch (error) {
      this.db.exec('ROLLBACK TO active_scope; RELEASE active_scope');
      throw error;
    }
  }
  includeInScope(id) {
    const scope = this.activeScope();
    if (scope && !scope.sourceIds.includes(id))
      this.activateScope({ ...scope, sourceIds: [...scope.sourceIds, id] });
  }
  assertAccepted(source, snapshot, { taskId, workItemId } = {}) {
    if (!this.store.entryState(source.id).enabled) throw new AppError('此入口已停用，未归档', 409);
    if (!this.activeScope()) return;
    let authorized = null;
    if (taskId) {
      const row = this.db
        .prepare('SELECT payload FROM scoped_collection_tasks WHERE id=?')
        .get(taskId);
      authorized = row
        ? JSON.parse(row.payload).items.find(
            item =>
              item.sourceId === source.id &&
              item.source.identity === source.identity &&
              (!workItemId || item.itemId === workItemId)
          )
        : null;
      if (!authorized) throw new AppError('采集回执与原任务范围不一致，未归档', 422);
    }
    if (!this.inScope(source.id)) throw new AppError('来源不在当前确认范围内，未归档', 403);
    if (source.kind === 'chat') {
      const range = authorized?.range || this.effective(source.id).range;
      if (!range?.from) throw new AppError('群聊尚未确认采集时间范围', 403);
      for (const block of snapshot.blocks || []) {
        const time = Date.parse(block.createdAt);
        if (
          !Number.isFinite(time) ||
          time < Date.parse(range.from) ||
          (range.to && time >= Date.parse(range.to))
        )
          throw new AppError('群聊结果超出确认时间范围，未归档', 422);
      }
    }
  }
  policies() {
    return SOURCE_KINDS.map(kind => this.policy(kind));
  }
  policy(kind) {
    const row = this.db.prepare('SELECT payload FROM collection_policies WHERE kind=?').get(kind);
    if (!row) throw new AppError('来源类型不存在');
    return JSON.parse(row.payload);
  }
  syncSettings() {
    return this.store.syncSettings();
  }
  setSyncSettings({ version, ...patch } = {}) {
    const existing = this.syncSettings();
    if (existing.version !== version) throw new AppError('资料同步配置已变化，请刷新后重试', 409);
    const next = patchSyncSettings(existing, patch);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const saved = this.store.saveSyncSettings(next);
      recordChange(this.db, 'sync.settings_changed', 'schedule', { version: next.version });
      this.db.exec('COMMIT');
      return saved;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  effectiveSchedule(id, plans = this.syncSettings()) {
    const source = this.store.getSource(id),
      config = this.settings(id);
    const kind = source.kind || 'document',
      policy = this.policy(kind);
    const overrides = config.overrides;
    const sourceMode = overrides.updateMode || overrides.mode || source.updateMode || source.mode;
    const typeMode =
      policy.legacyScheduleMode ||
      (policy.updateMode === 'scheduled'
        ? 'scheduled'
        : policy.version > 1 &&
            this.db
              .prepare(
                `SELECT 1 FROM policy_versions
        WHERE kind=? AND json_extract(payload,'$.updateMode')='scheduled' LIMIT 1`
              )
              .get(kind)
          ? 'manual'
          : null);
    return effectiveUpdatePlan(kind, plans, config.updatePlan, {
      sourceMode: ['manual', 'scheduled'].includes(sourceMode) ? sourceMode : null,
      typeMode,
      intervalMinutes:
        overrides.intervalMinutes || source.intervalMinutes || policy.intervalMinutes,
    });
  }
  settings(id) {
    const source = this.store.getSource(id);
    if (!source) throw new AppError('来源不存在', 404);
    const row = this.db
      .prepare('SELECT payload FROM source_settings WHERE source_id=?')
      .get(source.id);
    return row
      ? JSON.parse(row.payload)
      : {
          sourceId: source.id,
          version: 0,
          overrides: {},
          role: 'pending',
          purpose: '',
          legacy: true,
        };
  }
  effective(id) {
    const source = this.store.getSource(id),
      config = this.settings(id),
      { kind, version, updatedAt, legacyScheduleMode, ...defaults } = this.policy(
        source.kind || 'document'
      );
    const references = this.referenceScope();
    const policy =
      source.bitable || nativeEntry(source)?.scope.kind === 'view'
        ? this.effectivePolicyFor(source, config.overrides)
        : { ...defaults, ...config.overrides };
    return {
      sourceId: source.id,
      kind: source.kind,
      sourceVersion: config.version,
      policyVersion: version,
      ...policy,
      ...(references.version
        ? {
            referenceScopeVersion: references.version,
            allowedSyncedBlocks: references.allowed,
            excludedComponents: this.exclusionsFor(source.id, references),
          }
        : {}),
    };
  }
  preview(items) {
    if (!Array.isArray(items) || !items.length || items.length > 100)
      throw new AppError('一次请导入 1 至 100 条来源');
    const seen = new Set();
    return items.map((input, index) => {
      try {
        const row = typeof input === 'string' ? { url: input } : input,
          source = identifySource(row.url),
          existing = this.store.findOriginal(source);
        const repeated = seen.has(source.identity);
        seen.add(source.identity);
        const updatePlan = row.updatePlan === undefined ? undefined : normalizePlan(row.updatePlan);
        const policy = existing
          ? this.effective(existing.id)
          : {
              ...this.policy(source.kind),
              ...this.effectivePolicyFor(source, row.overrides || {}),
            };
        const settings = existing ? this.settings(existing.id) : null;
        return {
          index,
          ...source,
          ...(existing && { id: existing.id, identity: existing.identity }),
          title: existing?.title || plain(row.title) || source.url,
          role: settings?.role || row.role || 'current',
          purpose: settings?.purpose ?? plain(row.purpose),
          policy,
          ...(updatePlan && { updatePlan }),
          duplicateId: existing?.id || null,
          repeated,
          error: null,
        };
      } catch (error) {
        return { index, error: error.message };
      }
    });
  }
  register(input, { observation } = {}) {
    const parsed = identifySource(input.url),
      existing = this.store.findOriginal(parsed);
    if (existing) {
      if (observation)
        this.store.recordMaterialIdentity(existing.id, observation, { allowPending: true });
      this.includeInScope(existing.id);
      return { source: existing, settings: this.settings(existing.id), created: false };
    }
    const overrides = validatePolicy(parsed.kind, input.overrides || {}, { partial: true });
    const updatePlan = input.updatePlan === undefined ? undefined : normalizePlan(input.updatePlan);
    this.effectivePolicyFor(parsed, overrides);
    if (!['current', 'reference', 'pending'].includes(input.role || 'current'))
      throw new AppError('资料范围标记无效');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const source = this.store.saveSource(
        { ...parsed, title: plain(input.title) || parsed.url, status: 'pending', createdAt: now() },
        null,
        { register: true }
      );
      if (observation)
        this.store.recordMaterialIdentity(source.id, observation, { allowPending: true });
      const settings = {
        sourceId: source.id,
        version: 1,
        overrides,
        ...(updatePlan && { updatePlan }),
        role: input.role || 'current',
        purpose: plain(input.purpose),
        updatedAt: now(),
      };
      this.db
        .prepare('INSERT INTO source_settings VALUES(?,?)')
        .run(source.id, JSON.stringify(settings));
      this.db
        .prepare('INSERT INTO source_setting_versions VALUES(?,?,?)')
        .run(source.id, settings.version, JSON.stringify(settings));
      this.includeInScope(source.id);
      recordChange(this.db, 'source.configured', source.id, { version: 1 });
      this.db.exec('COMMIT');
      return { source, settings, created: true };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  registerManual(input, sources) {
    if (typeof input.requestId !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(input.requestId))
      throw new AppError('请提供稳定的导入请求标识');
    if (!['current', 'reference', 'pending'].includes(input.role || 'current'))
      throw new AppError('资料范围标记无效');
    const hash = sha(canonical(input)),
      previous = this.db
        .prepare('SELECT * FROM source_manual_imports WHERE id=?')
        .get(input.requestId);
    if (previous) {
      if (previous.input_hash !== hash) throw new AppError('同一请求标识不能用于不同人工材料', 409);
      const prior = JSON.parse(previous.payload);
      if (!this.store.getSource(prior.source.id)) throw new AppError('这份人工材料已删除', 409);
      return prior;
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const id = 'manual-' + randomUUID(),
        source = this.store.saveSource({
          id,
          identity: 'local:' + id,
          kind: 'manual',
          title: plain(input.title),
          url: input.url || '',
          provenanceType: 'manual',
        });
      const settings = {
        sourceId: id,
        version: 1,
        overrides: {},
        role: input.role || 'current',
        purpose: plain(input.purpose),
        updatedAt: now(),
      };
      this.db.prepare('INSERT INTO source_settings VALUES(?,?)').run(id, JSON.stringify(settings));
      this.db
        .prepare('INSERT INTO source_setting_versions VALUES(?,?,?)')
        .run(id, 1, JSON.stringify(settings));
      this.includeInScope(id);
      const saved = sources.register({ ...input, id, kind: 'manual' }),
        result = { source: saved, settings, created: true };
      this.db
        .prepare('INSERT INTO source_manual_imports VALUES(?,?,?)')
        .run(input.requestId, hash, JSON.stringify(result));
      recordChange(this.db, 'source.configured', id, { version: 1 });
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  setPolicy({ kind, version, patch }) {
    const existing = this.policy(kind);
    if (existing.version !== version) throw new AppError('类型默认策略已变化，请刷新后重试', 409);
    const value = {
      ...existing,
      ...validatePolicy(kind, patch, { partial: true }),
      ...(patch.updateMode !== undefined && { legacyScheduleMode: patch.updateMode }),
      version: version + 1,
      updatedAt: now(),
    };
    const {
      version: ignored,
      kind: ignoredKind,
      updatedAt: ignoredDate,
      legacyScheduleMode,
      ...settings
    } = value;
    validatePolicy(kind, settings);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare('UPDATE collection_policies SET payload=? WHERE kind=?')
        .run(JSON.stringify(value), kind);
      this.db
        .prepare('INSERT INTO policy_versions VALUES(?,?,?)')
        .run(kind, value.version, JSON.stringify(value));
      recordChange(this.db, 'policy.changed', kind, { version: value.version });
      this.db.exec('COMMIT');
      return value;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  setSource(
    { id, version, overrides, role, purpose, title, url, updatePlan },
    { actor = 'agent' } = {}
  ) {
    const source = this.store.getSource(id),
      existing = this.settings(id);
    if (existing.version !== version) throw new AppError('来源设置已变化，请刷新后重试', 409);
    if (updatePlan !== undefined && source.kind === 'manual')
      throw new AppError('人工材料固定为仅手动');
    if (role !== undefined && !['current', 'reference', 'pending'].includes(role))
      throw new AppError('资料范围标记无效');
    if (
      existing.role === 'pending' &&
      role !== undefined &&
      role !== 'pending' &&
      actor !== 'human'
    )
      throw new AppError('待确认来源的归属需要用户核对', 403);
    let nextUrl;
    if (url !== undefined) {
      if (source.kind === 'manual') {
        nextUrl = plain(url);
        if (nextUrl) {
          let parsed;
          try {
            parsed = new URL(nextUrl);
          } catch {
            throw new AppError('请填写有效的出处链接');
          }
          if (parsed.protocol !== 'https:' || parsed.username || parsed.password)
            throw new AppError('出处链接须为不含账号密码的 HTTPS 地址');
          nextUrl = parsed.href;
        }
      } else {
        const identified = identifySource(url);
        if (
          identified.identity !== source.identity &&
          this.store.findOriginal(identified)?.id !== source.id
        )
          throw new AppError('链接指向其他资源，请批量导入新来源');
        nextUrl = identified.url;
      }
    }
    const next = {
      ...existing,
      version: version + 1,
      ...(overrides !== undefined
        ? { overrides: validatePolicy(source.kind, overrides, { partial: true }) }
        : {}),
      ...(role !== undefined ? { role } : {}),
      ...(purpose !== undefined ? { purpose: plain(purpose) } : {}),
      ...(updatePlan !== undefined ? { updatePlan: normalizePlan(updatePlan) } : {}),
      legacy: false,
      updatedAt: now(),
    };
    this.effectivePolicyFor(source, next.overrides);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (title !== undefined || url !== undefined)
        this.store.saveSource({
          ...source,
          ...(title !== undefined ? { title: plain(title) || source.title } : {}),
          ...(url !== undefined ? { url: nextUrl } : {}),
        });
      this.db
        .prepare(
          'INSERT INTO source_settings VALUES(?,?) ON CONFLICT(source_id) DO UPDATE SET payload=excluded.payload'
        )
        .run(source.id, JSON.stringify(next));
      this.db
        .prepare('INSERT INTO source_setting_versions VALUES(?,?,?)')
        .run(source.id, next.version, JSON.stringify(next));
      recordChange(this.db, 'source.configured', source.id, { version: next.version });
      this.db.exec('COMMIT');
      return next;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  effectivePolicyFor(source, overrides) {
    const kind = source.kind || 'document';
    const { kind: ignored, version, updatedAt, legacyScheduleMode, ...base } = this.policy(kind);
    const settings = validatePolicy(kind, overrides, { partial: true });
    if (source.bitable || nativeEntry(source)?.scope.kind === 'view') {
      if (settings.parts?.some(part => part !== 'body'))
        throw new AppError('多维表格视图只支持获取字段和记录');
      return {
        ...validatePolicy(kind, { ...base, ...settings, parts: ['body'] }),
        availableParts: ['body'],
      };
    }
    return validatePolicy(kind, { ...base, ...settings });
  }
  state(id, snapshotId) {
    const config = this.settings(id),
      row =
        snapshotId &&
        this.db
          .prepare('SELECT payload FROM material_decisions WHERE source_id=? AND snapshot_id=?')
          .get(config.sourceId, snapshotId);
    const decision = row ? JSON.parse(row.payload) : { version: 0, mode: 'inherit' };
    const inherited =
      config.role === 'pending' || this.effective(id).review === 'confirm' ? 'pending' : 'active';
    return {
      ...decision,
      effective: !this.inScope(id)
        ? 'retained'
        : decision.mode === 'inherit'
          ? inherited
          : decision.mode,
      role: config.role,
      outsideScope: !this.inScope(id),
    };
  }
  decide({ id, snapshotId, version, mode, reason }, { actor = 'agent' } = {}) {
    if (!['inherit', 'active', 'pending', 'retained'].includes(mode) || !plain(reason))
      throw new AppError('请选择资料使用方式并填写原因');
    const source = this.store.getSource(id);
    if (!source || !this.store.versions(id).some(v => v.snapshotId === snapshotId))
      throw new AppError('资料版本不存在', 404);
    const existing = this.state(id, snapshotId);
    if (existing.version !== version) throw new AppError('资料设置已变化，请刷新后重试', 409);
    if (existing.role === 'pending' && mode === 'active' && actor !== 'human')
      throw new AppError('待确认来源的归属需要用户核对', 403);
    const result = { mode, version: version + 1, reason: plain(reason), actor, at: now() };
    this.db.exec('SAVEPOINT material_decision');
    try {
      this.db
        .prepare(
          'INSERT INTO material_decisions VALUES(?,?,?) ON CONFLICT(source_id,snapshot_id) DO UPDATE SET payload=excluded.payload'
        )
        .run(source.id, snapshotId, JSON.stringify(result));
      this.db
        .prepare(
          'INSERT INTO material_decision_events(source_id,snapshot_id,payload) VALUES(?,?,?)'
        )
        .run(source.id, snapshotId, JSON.stringify(result));
      recordChange(this.db, 'material.decision', source.id, {
        snapshotId,
        version: result.version,
        mode,
      });
      this.db.exec('RELEASE material_decision');
      return this.state(id, snapshotId);
    } catch (error) {
      this.db.exec('ROLLBACK TO material_decision; RELEASE material_decision');
      throw error;
    }
  }
  coverage(id) {
    return this.db
      .prepare('SELECT payload FROM source_coverage WHERE source_id=? ORDER BY rowid')
      .all(this.store.resolveId(id))
      .map(row => {
        const value = JSON.parse(row.payload);
        if (value.actualTo) return value;
        let coverage;
        try {
          coverage = this.store.readSnapshot(value.snapshotId).source?.coverage;
        } catch {
          return value;
        }
        if (
          coverage?.paginationComplete === true &&
          Date.parse(coverage.actualWindow?.from) === Date.parse(value.from) &&
          Date.parse(coverage.actualWindow.to) <= Date.parse(value.at)
        )
          return { ...value, actualTo: coverage.actualWindow.to, actualComplete: true };
        return value;
      });
  }
  recordCoverage({
    sourceId,
    taskId,
    snapshotId,
    from,
    to,
    complete,
    evidence,
    actualTo = null,
    actualComplete = false,
  }) {
    if (
      !this.store.versions(sourceId).some(v => v.snapshotId === snapshotId) ||
      !Number.isFinite(Date.parse(from)) ||
      !Number.isFinite(Date.parse(to)) ||
      Date.parse(from) >= Date.parse(to) ||
      typeof complete !== 'boolean' ||
      !plain(evidence)
    )
      throw new AppError('覆盖范围必须有已归档版本和实际扫描依据');
    if (
      actualTo &&
      (!Number.isFinite(Date.parse(actualTo)) ||
        Date.parse(actualTo) > Date.parse(to) ||
        Date.parse(actualTo) < Date.parse(from) ||
        Date.parse(actualTo) > Date.now())
    )
      throw new AppError('实际检查位置超出本次窗口');
    const value = {
        sourceId: this.store.resolveId(sourceId),
        taskId,
        snapshotId,
        from,
        to,
        complete,
        evidence,
        actualTo,
        actualComplete: actualComplete === true,
        at: now(),
      },
      id = sha(canonical([value.sourceId, taskId, from, to]));
    this.db
      .prepare(
        'INSERT INTO source_coverage VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload'
      )
      .run(id, value.sourceId, JSON.stringify(value));
    return value;
  }
  detail(id) {
    let source = this.store.getSource(id);
    if (!source) throw new AppError('来源不存在', 404);
    const metadata = this.metadata(source.id, source.snapshotId);
    if (metadata)
      source = {
        ...source,
        remoteRevisedAt: metadata.modifiedAt,
        revisedAt: metadata.localModifiedAt || source.revisedAt,
        lastCheckedAt: metadata.checkedAt,
        syncState: metadata.syncState,
      };
    const policy = this.effective(source.id),
      coverage = this.coverage(source.id),
      pendingItems = this.store.sync.openItems(source.id);
    return {
      source,
      settings: this.settings(source.id),
      materialId: this.store.materialId(source.id),
      entryState: this.entryState(source.id),
      policy,
      updatePlan: this.effectiveSchedule(source.id),
      versions: this.store.versions(source.id),
      coverage,
      confirmedProgress: this.store.sync.progress(source.id),
      pendingItems,
      pendingCount: pendingItems.length,
      gaps: source.kind === 'chat' ? uncoveredRanges(policy.range, coverage) : [],
      usage: this.state(source.id, source.snapshotId),
      configHistory: this.db
        .prepare(
          'SELECT payload FROM source_setting_versions WHERE source_id=? ORDER BY version DESC'
        )
        .all(source.id)
        .map(row => JSON.parse(row.payload)),
    };
  }
  recordMetadata(id, value) {
    const source = this.store.getSource(id);
    if (
      !source ||
      source.kind !== 'document' ||
      source.identity !== value.identity ||
      !Number.isFinite(Date.parse(value.checkedAt)) ||
      Date.parse(value.checkedAt) > Date.now() + 300000
    )
      throw new AppError('在线检查结果与来源不匹配', 422);
    this.db.exec('SAVEPOINT online_check');
    try {
      this.db
        .prepare(
          'INSERT INTO source_metadata_observations VALUES(?,?) ON CONFLICT(source_id) DO UPDATE SET payload=excluded.payload'
        )
        .run(source.id, JSON.stringify(value));
      const observation = this.metadata(source.id, source.snapshotId);
      recordChange(this.db, 'source.checked', source.id, {
        revision: value.revision,
        checkedAt: value.checkedAt,
        syncState: observation.syncState,
      });
      this.db.exec('RELEASE online_check');
      return observation;
    } catch (error) {
      this.db.exec('ROLLBACK TO online_check');
      this.db.exec('RELEASE online_check');
      throw error;
    }
  }
  onlineChecks(id) {
    const rows = this.db
      .prepare(
        "SELECT payload,created_at FROM catalog_changes WHERE kind='source.checked' AND object_id=? ORDER BY sequence DESC"
      )
      .all(this.store.resolveId(id));
    return rows.map(row => {
      const saved = JSON.parse(row.payload);
      return {
        kind: 'check',
        at: saved.checkedAt || row.created_at,
        revision: saved.revision ?? null,
        syncState: saved.syncState || 'unknown',
      };
    });
  }
  metadata(id, snapshotId, originalSource) {
    const row = this.db
      .prepare('SELECT payload FROM source_metadata_observations WHERE source_id=?')
      .get(this.store.resolveId(id));
    if (!row) return null;
    const value = JSON.parse(row.payload),
      original = originalSource ?? (snapshotId ? this.store.readSnapshot(snapshotId).source : null),
      progress = this.store.sync.progress(id),
      confirmed = progress?.lastVerifiedSnapshotId === snapshotId ? progress : null,
      revision = confirmed?.lastVerifiedRevision ?? original?.revision;
    const comparable = revision != null && value.revision != null,
      same = comparable && String(revision) === String(value.revision),
      captureAt =
        confirmed?.lastVerifiedAt ||
        original?.capturedAt ||
        (snapshotId && this.store.version(id, snapshotId)?.capturedAt),
      older =
        Number.isFinite(Date.parse(captureAt)) &&
        Date.parse(value.checkedAt) < Date.parse(captureAt);
    // An observation predating the capture cannot prove the new local copy is outdated.
    return {
      ...value,
      localModifiedAt: same ? value.modifiedAt : null,
      syncState: !snapshotId
        ? 'not_fetched'
        : same
          ? 'current'
          : comparable && !older
            ? 'outdated'
            : 'unknown',
    };
  }
  list({ kind = '', q = '', offset = 0, limit = 50, includeOutside = false } = {}) {
    const filtered = this.store
      .sources()
      .filter(
        source =>
          (includeOutside === true || includeOutside === 'true' || this.inScope(source.id)) &&
          (!kind || kind === 'all' || source.kind === kind) &&
          (!q ||
            (source.title + ' ' + source.url)
              .toLocaleLowerCase()
              .includes(String(q).toLocaleLowerCase()))
      );
    offset = Math.max(0, Number(offset) || 0);
    limit = Math.min(100, Math.max(1, Number(limit) || 50));
    return {
      items: filtered.slice(offset, offset + limit).map(source => this.detail(source.id)),
      total: filtered.length,
      offset,
      nextOffset: offset + limit < filtered.length ? offset + limit : null,
    };
  }
}
