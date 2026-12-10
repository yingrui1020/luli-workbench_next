import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import {
  mkdirSync,
  existsSync,
  readFileSync,
  writeFileSync,
  openSync,
  closeSync,
  unlinkSync,
  renameSync,
  readdirSync,
  copyFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import {
  AppError,
  canonical,
  defaultLarkTenant,
  extractLarkTenant,
  isLarkHost,
} from '../../shared/storage-utils.mjs';
import { compareSnapshots, PARSER_VERSION } from './source-diff.mjs';
import { initRemovalFences } from './material-removals.mjs';
import { initializeChanges, recordChange } from './catalog-state.mjs';
import { originalDocumentKey, verifiedDocument } from '../../shared/material-identity.mjs';
import { SourceSyncState } from '../sync/source-sync-state.mjs';
import { defaultSyncSettings, syncSettingsView } from '../sync/schedule-policy.mjs';
import { BoundedCache } from '../../shared/bounded-cache.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const now = () => new Date().toISOString();
const idPattern = /^[a-zA-Z0-9_-]{1,100}$/;
const digest = /^[a-f0-9]{64}$/;
const versionColumns =
  ',version_label AS versionLabel,version_bump AS versionBump,version_reason AS versionReason';
// Charge the serialized original, which is available on both save and read.
// Parsed objects cost more heap; a single large result must also fit the next query.
const snapshotCacheLimits = {
  maxBytes: 96 * 1024 ** 2,
  maxEntryBytes: 32 * 1024 ** 2,
  maxEntries: 256,
};

const volatile = new Set([
  'capturedAt',
  'revisionReadAt',
  'captured_at',
  'supplementedAt',
  'local_path',
  'transcript_file',
  'saved_path',
  'page_token',
  'request_id',
  'log_id',
  'archiveOccurrence',
]);
function stable(value) {
  return Array.isArray(value)
    ? value.map(stable)
    : value && typeof value === 'object'
      ? Object.fromEntries(
          Object.entries(value)
            .filter(([key]) => !volatile.has(key))
            .map(([key, item]) => [key, stable(item)])
        )
      : value;
}
function contentHash(snapshot) {
  const source = snapshot.source || {};
  return sha(
    canonical(
      stable({
        ...snapshot,
        source: Object.fromEntries(
          ['title', 'url', 'publishedAt', 'revisedAt', 'revision', 'coverage', 'scope']
            .filter(key => source[key] !== undefined)
            .map(key => [key, source[key]])
        ),
      })
    )
  );
}

export function bitableViewScope(url) {
  const path = url.pathname.match(/^\/(?:base|bitable)\/([a-zA-Z0-9_-]{1,128})\/?$/);
  const tables = url.searchParams.getAll('table'),
    views = url.searchParams.getAll('view');
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    !isLarkHost(url.hostname) ||
    !path ||
    tables.length !== 1 ||
    views.length !== 1 ||
    !/^tbl[a-zA-Z0-9]{1,125}$/.test(tables[0]) ||
    !/^vew[a-zA-Z0-9]{1,125}$/.test(views[0])
  )
    return null;
  return { baseToken: path[1], tableId: tables[0], viewId: views[0] };
}

// Provider identity is independent of collection jobs and downstream consumers.
export function sourceIdentity(source) {
  if (source.identity) return source.identity;
  const entryKey = source.kind === 'document' && originalDocumentKey(source);
  if (entryKey) return entryKey;
  try {
    const url = new URL(source.url),
      match = url.pathname.match(/^\/(docx|wiki|sheets|minutes)\/([a-zA-Z0-9]+)\/?$/);
    const bitable = bitableViewScope(url);
    if (bitable)
      return `feishu:${extractLarkTenant(url.hostname)}:bitable:${bitable.baseToken}:${bitable.tableId}:${bitable.viewId}`;
    if (match && isLarkHost(url.hostname))
      return `feishu:${extractLarkTenant(url.hostname)}:${match[1]}:${match[2]}`;
    const chat = source.chatId || url.searchParams.get('openChatId');
    if (chat) return `feishu:${source.tenant || defaultLarkTenant()}:chat:${chat}`;
  } catch {}
  if (source.chatId) return `feishu:${source.tenant || defaultLarkTenant()}:chat:${source.chatId}`;
  if (source.minuteToken)
    return `feishu:${source.tenant || defaultLarkTenant()}:minutes:${source.minuteToken}`;
  if (source.meetingId)
    return `feishu:${source.tenant || defaultLarkTenant()}:meeting:${source.meetingId}`;
  return `local:${source.id || randomUUID()}`;
}

/** Immutable shared materials. No ontology records, model calls or consumer decisions. */
export class DataStore {
  constructor(root, { readOnly = false } = {}) {
    this.root = resolve(root);
    this.rawRoot = join(this.root, 'raw');
    this.readOnly = readOnly;
    this.cache = new BoundedCache(snapshotCacheLimits);
    this.lockFd = null;
    const runtime = join(this.root, 'runtime');
    this.lock = join(runtime, 'writer.lock');
    if (!readOnly) {
      for (const part of [runtime, this.rawRoot, join(this.rawRoot, 'assets')])
        mkdirSync(part, { recursive: true, mode: 0o700 });
      try {
        this.lockFd = openSync(this.lock, 'wx', 0o600);
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        let dead = false;
        try {
          process.kill(Number(readFileSync(this.lock, 'utf8')), 0);
        } catch (e) {
          dead = e.code === 'ESRCH';
        }
        if (!dead) throw Error('资料服务已有写入进程');
        unlinkSync(this.lock);
        this.lockFd = openSync(this.lock, 'wx', 0o600);
      }
      writeFileSync(this.lockFd, String(process.pid));
    }
    this.db = new DatabaseSync(join(runtime, 'data.sqlite'), { readOnly });
    this.db.exec(
      'PRAGMA busy_timeout=15000; PRAGMA cache_size=-65536; PRAGMA temp_store=MEMORY; PRAGMA mmap_size=268435456;'
    );
    if (!readOnly) {
      this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
        CREATE TABLE IF NOT EXISTS sources(id TEXT PRIMARY KEY,identity TEXT NOT NULL UNIQUE,payload TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS source_aliases(id TEXT PRIMARY KEY,source_id TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS material_entries(source_id TEXT PRIMARY KEY,material_id TEXT NOT NULL,proof TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS material_entries_group ON material_entries(material_id);
        CREATE TABLE IF NOT EXISTS material_fences(material_id TEXT NOT NULL,operation TEXT NOT NULL,cutoff INTEGER NOT NULL,removed INTEGER NOT NULL,PRIMARY KEY(material_id,operation));
        CREATE TABLE IF NOT EXISTS material_entry_states(source_id TEXT PRIMARY KEY,payload TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS source_versions(source_id TEXT NOT NULL,snapshot_id TEXT NOT NULL,captured_at TEXT,PRIMARY KEY(source_id,snapshot_id));
        CREATE TABLE IF NOT EXISTS sync_settings(id INTEGER PRIMARY KEY CHECK(id=1),payload TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS source_sync_progress(
          source_id TEXT PRIMARY KEY,last_verified_at TEXT NOT NULL,last_verified_snapshot_id TEXT NOT NULL,
          last_verified_revision TEXT,last_verified_version_label TEXT,covered_spans_json TEXT NOT NULL,
          verified_artifacts_json TEXT NOT NULL,progress_summary TEXT NOT NULL,updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS source_pending_items(
          id TEXT PRIMARY KEY,source_id TEXT NOT NULL,
          origin TEXT NOT NULL CHECK(origin IN ('update_failure','full_check_missing','readback_failed')),
          item_type TEXT NOT NULL,
          scope_key TEXT NOT NULL,label TEXT NOT NULL,detail_json TEXT NOT NULL,
          status TEXT NOT NULL CHECK(status IN ('open','resolved')),detected_at TEXT NOT NULL,
          detected_run_id TEXT,resolved_at TEXT,resolved_run_id TEXT,retry_count INTEGER NOT NULL,
          last_error TEXT,updated_at TEXT
        );
        CREATE UNIQUE INDEX IF NOT EXISTS source_pending_open ON source_pending_items(source_id,item_type,scope_key) WHERE status='open';
        CREATE UNIQUE INDEX IF NOT EXISTS chat_diagnostic_code ON source_pending_items(json_extract(detail_json,'$.code')) WHERE json_extract(detail_json,'$.code') IS NOT NULL;
        CREATE INDEX IF NOT EXISTS source_aliases_owner ON source_aliases(source_id);
        CREATE TABLE IF NOT EXISTS archive_receipts(id TEXT PRIMARY KEY,collector TEXT NOT NULL,source_id TEXT NOT NULL,snapshot_id TEXT NOT NULL,captured_at TEXT NOT NULL,received_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY,source_id TEXT,state TEXT,message TEXT,created_at TEXT,updated_at TEXT);
        CREATE TABLE IF NOT EXISTS migrations(id TEXT PRIMARY KEY,completed_at TEXT NOT NULL);
      `);
      const columns = new Set(
        this.db
          .prepare('PRAGMA table_info(source_versions)')
          .all()
          .map(row => row.name)
      );
      for (const name of ['version_label', 'version_bump', 'version_reason'])
        if (!columns.has(name)) this.db.exec(`ALTER TABLE source_versions ADD COLUMN ${name} TEXT`);
      if (
        !this.db
          .prepare('PRAGMA table_info(source_pending_items)')
          .all()
          .some(row => row.name === 'updated_at')
      )
        this.db.exec('ALTER TABLE source_pending_items ADD COLUMN updated_at TEXT');
      this.db.exec(`CREATE TRIGGER IF NOT EXISTS source_pending_touch
        AFTER UPDATE OF origin,detected_run_id,detail_json,retry_count,last_error,status ON source_pending_items
        BEGIN
          UPDATE source_pending_items SET updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=NEW.id;
        END;`);
      initializeChanges(this.db);
      initRemovalFences(this.db);
      const { version, schedule, checkStrategy, ontologyFollowUp } = defaultSyncSettings();
      this.db
        .prepare('INSERT OR IGNORE INTO sync_settings VALUES(1,?)')
        .run(JSON.stringify({ version, schedule, checkStrategy, ontologyFollowUp }));
      this.db
        .prepare(
          "UPDATE jobs SET state='interrupted',message='读取被中断，可重新读取',updated_at=? WHERE state='running'"
        )
        .run(now());
    }
    this.materialEntriesAvailable = Boolean(
      this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='material_entries'").get()
    );
    this.versionMetadataAvailable = this.db
      .prepare('PRAGMA table_info(source_versions)')
      .all()
      .some(row => row.name === 'version_label');
    this.pendingUpdatedAtAvailable = this.db
      .prepare('PRAGMA table_info(source_pending_items)')
      .all()
      .some(row => row.name === 'updated_at');
    this.sync = new SourceSyncState(this);
  }
  syncSettings() {
    const table = this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='sync_settings'").get();
    const row = table && this.db.prepare('SELECT payload FROM sync_settings WHERE id=1').get();
    return row ? syncSettingsView(JSON.parse(row.payload)) : defaultSyncSettings();
  }
  saveSyncSettings(settings) {
    const view = syncSettingsView(settings);
    const { version, schedule, checkStrategy, ontologyFollowUp } = view;
    this.db
      .prepare('UPDATE sync_settings SET payload=? WHERE id=1')
      .run(JSON.stringify({ version, schedule, checkStrategy, ontologyFollowUp }));
    return view;
  }
  resolveId(id) {
    if (typeof id !== 'string') return null;
    return (
      this.db.prepare('SELECT source_id FROM source_aliases WHERE id=?').get(id)?.source_id || id
    );
  }
  sameSource(a, b) {
    return this.resolveId(a) === this.resolveId(b);
  }
  getSource(id) {
    if (typeof id !== 'string') return null;
    const row = this.db.prepare('SELECT payload FROM sources WHERE id=?').get(this.resolveId(id));
    return row ? JSON.parse(row.payload) : null;
  }
  findIdentity(identity) {
    const row = this.db.prepare('SELECT payload FROM sources WHERE identity=?').get(identity);
    return row ? JSON.parse(row.payload) : null;
  }
  sources() {
    return this.db
      .prepare('SELECT payload FROM sources ORDER BY id')
      .all()
      .map(row => JSON.parse(row.payload));
  }
  findOriginal(source) {
    const key = originalDocumentKey(source);
    const known = this.findIdentity(source.identity);
    if (!key) {
      if (known) return known;
      if (
        source.meetingId &&
        source.tenant === 'default' &&
        this.sources().some(
          row => row.meetingId === source.meetingId && row.tenant && row.tenant !== 'default'
        )
      ) {
        throw new AppError(
          '这场会议已按具体租户登记。请在本机配置 larkTenant，重启资料服务后重试。',
          409
        );
      }
      if (source.kind === 'chat' && source.chatId && source.url) {
        return (
          this.sources().find(
            row => row.kind === 'chat' && row.chatId === source.chatId && row.url === source.url
          ) || null
        );
      }
      return null;
    }
    if (known && originalDocumentKey(known) === key) return known;
    // Pre-upgrade sources retain their independently referenced id and identity.
    return (
      this.sources().find(row => row.kind === 'document' && originalDocumentKey(row) === key) ||
      null
    );
  }
  materialBinding(id) {
    if (!this.materialEntriesAvailable || typeof id !== 'string') return null;
    const row = this.db
      .prepare('SELECT material_id,proof FROM material_entries WHERE source_id=?')
      .get(this.resolveId(id));
    return row ? { materialId: row.material_id, proof: JSON.parse(row.proof) } : null;
  }
  materialId(id) {
    return this.materialBinding(id)?.materialId || this.resolveId(id);
  }
  materialSources(id) {
    const materialId = this.materialId(id);
    if (this.materialEntriesAvailable && typeof materialId === 'string') {
      const rows = this.db
        .prepare(
          'SELECT s.payload FROM sources s JOIN material_entries m ON m.source_id=s.id WHERE m.material_id=? ORDER BY s.id'
        )
        .all(materialId);
      if (rows.length) return rows.map(row => JSON.parse(row.payload));
    }
    const source = this.getSource(id);
    return source ? [source] : [];
  }
  entryState(id) {
    const row =
      this.materialEntriesAvailable &&
      this.db
        .prepare('SELECT payload FROM material_entry_states WHERE source_id=?')
        .get(this.resolveId(id));
    return row ? JSON.parse(row.payload) : { enabled: true, version: 0, reason: null };
  }
  changeEntryState(id, patch) {
    const prior = this.entryState(id);
    const next = { ...prior, ...patch, version: prior.version + 1, updatedAt: now() };
    this.db.exec('SAVEPOINT entry_state');
    try {
      this.db
        .prepare(
          'INSERT INTO material_entry_states VALUES(?,?) ON CONFLICT(source_id) DO UPDATE SET payload=excluded.payload'
        )
        .run(id, JSON.stringify(next));
      recordChange(this.db, 'source.entry-state', id, {
        version: next.version,
        enabled: next.enabled,
      });
      this.db.exec('RELEASE entry_state');
    } catch (error) {
      this.db.exec('ROLLBACK TO entry_state; RELEASE entry_state');
      throw error;
    }
    return next;
  }
  assertMaterialWritable(id, { capturedAt } = {}) {
    const row = this.db
      .prepare(
        'SELECT max(removed) removed,max(cutoff) cutoff FROM material_fences WHERE material_id=?'
      )
      .get(id);
    if (
      row?.removed ||
      (capturedAt && row?.cutoff != null && !(Date.parse(capturedAt) > row.cutoff))
    )
      throw new AppError('资料已删除或采集回执早于删除，停止写入', 409);
  }
  fenceMaterial(source, operationId, at = Date.now()) {
    const id = typeof source === 'string' ? source : source.id;
    const cutoff = typeof at === 'number' ? at : Date.parse(at);
    this.db
      .prepare('INSERT OR IGNORE INTO material_fences VALUES(?,?,?,1)')
      .run(this.materialId(id), operationId, cutoff);
  }
  restoreMaterialFences(operationId) {
    this.db.prepare('UPDATE material_fences SET removed=0 WHERE operation=?').run(operationId);
  }
  resolveMaterialObservation(source, observation) {
    const { materialId, proof } = verifiedDocument(source, observation);
    const other = this.db
      .prepare('SELECT proof FROM material_entries WHERE material_id=? AND source_id!=?')
      .all(materialId, source.id);
    const conflict = other.some(row => {
      const known = JSON.parse(row.proof);
      return (
        proof.resourceTenant &&
        known.resourceTenant &&
        known.resourceTenant !== proof.resourceTenant
      );
    });
    const prior = this.materialBinding(source.id);
    if (
      prior?.proof.resourceTenant &&
      proof.resourceTenant &&
      prior.proof.resourceTenant !== proof.resourceTenant
    )
      return { status: 'changed', materialId, proof };
    if (prior && prior.materialId !== materialId) return { status: 'changed', materialId, proof };
    if (conflict) return { status: 'conflict', materialId, proof };
    if (prior?.proof.resourceTenant) proof.resourceTenant = prior.proof.resourceTenant;
    return { status: 'verified', materialId, proof };
  }
  bindChatEvidence(source, evidence) {
    if (
      source.kind !== 'chat' ||
      !evidence?.tenant_key ||
      !source.chatId ||
      evidence.chat_id !== source.chatId
    )
      return;
    const service = new URL(source.url || 'https://applink.feishu.cn').hostname.endsWith(
      'larksuite.com'
    )
      ? 'lark'
      : 'feishu';
    const materialId =
      'mat-' + sha(canonical([service, 'chat', evidence.tenant_key, source.chatId])).slice(0, 40);
    const known = this.materialBinding(source.id);
    if (known && known.materialId !== materialId)
      throw new AppError('群聊租户证据冲突，停止写入', 409);
    this.assertMaterialWritable(materialId);
    if (!known) {
      this.db
        .prepare('INSERT INTO material_entries VALUES(?,?,?)')
        .run(
          source.id,
          materialId,
          JSON.stringify({ service, chatId: source.chatId, resourceTenant: evidence.tenant_key })
        );
      recordChange(this.db, 'source.material', source.id, { materialId });
    }
  }
  recordMaterialIdentity(id, observation, { allowPending = false } = {}) {
    const source = this.getSource(id);
    if (!source) throw new AppError('原入口已移除', 409);
    const result = this.resolveMaterialObservation(source, observation);
    if (result.status !== 'verified') {
      const reason =
        result.status === 'changed'
          ? '知识库指向已变更，待人工确认'
          : '资源所属租户证据冲突，待人工确认';
      const previous = this.entryState(source.id);
      if (previous.reason !== reason || previous.enabled)
        this.changeEntryState(source.id, {
          enabled: false,
          reason,
          requiresImport: true,
          observed: result.proof,
        });
      if (allowPending) return result;
      throw new AppError(reason, 409);
    }
    this.assertMaterialWritable(result.materialId);
    this.assertMaterialWritable(source.id);
    const previous = this.materialBinding(source.id);
    this.db.exec('SAVEPOINT material_binding');
    try {
      this.db
        .prepare(
          'INSERT INTO material_entries VALUES(?,?,?) ON CONFLICT(source_id) DO UPDATE SET material_id=excluded.material_id,proof=excluded.proof'
        )
        .run(source.id, result.materialId, JSON.stringify(result.proof));
      if (!previous)
        recordChange(this.db, 'source.material', source.id, { materialId: result.materialId });
      this.db.exec('RELEASE material_binding');
    } catch (error) {
      this.db.exec('ROLLBACK TO material_binding; RELEASE material_binding');
      throw error;
    }
    return result;
  }
  versions(id) {
    const metadata = this.versionMetadataAvailable ? versionColumns : '';
    return this.db
      .prepare(
        `SELECT snapshot_id AS snapshotId,captured_at AS capturedAt${metadata} FROM source_versions WHERE source_id=? ORDER BY captured_at DESC,rowid DESC`
      )
      .all(this.resolveId(id));
  }
  recordVersion(sourceId, snapshotId, { versionLabel, versionBump, versionReason }) {
    this.db
      .prepare(
        `UPDATE source_versions SET version_label=?,version_bump=?,version_reason=?
        WHERE source_id=? AND snapshot_id=? AND version_bump IS NULL`
      )
      .run(versionLabel, versionBump, versionReason, sourceId, snapshotId);
  }
  version(sourceId, snapshotId) {
    const metadata = this.versionMetadataAvailable ? versionColumns : '';
    return this.db
      .prepare(
        `SELECT snapshot_id AS snapshotId,captured_at AS capturedAt${metadata} FROM source_versions WHERE source_id=? AND snapshot_id=?`
      )
      .get(this.resolveId(sourceId), snapshotId);
  }
  pendingSummary(id) {
    if (!this.sync.available) return { pendingCount: 0, pendingItems: [] };
    const sourceId = this.resolveId(id);
    const open = "FROM source_pending_items WHERE source_id=? AND status='open'";
    const pendingCount = this.db.prepare(`SELECT COUNT(*) AS count ${open}`).get(sourceId).count;
    const updatedAt = this.pendingUpdatedAtAvailable
      ? 'COALESCE(updated_at,detected_at)'
      : 'detected_at';
    const pendingItems = pendingCount
      ? this.db
          .prepare(
            `SELECT id,item_type AS itemType,scope_key AS scopeKey,
          COALESCE(NULLIF(last_error,''),NULLIF(json_extract(detail_json,'$.reason'),''),label) AS reason,
          ${updatedAt} AS updatedAt ${open} ORDER BY detected_at,id LIMIT 20`
          )
          .all(sourceId)
      : [];
    return { pendingCount, pendingItems };
  }
  readSnapshot(id, { fresh = false } = {}) {
    if (!digest.test(id || '')) throw new AppError('快照编号无效');
    if (fresh) this.cache.delete(id);
    const cached = this.cache.get(id);
    if (cached !== undefined) return cached;
    const raw = readFileSync(join(this.rawRoot, id + '.json'), 'utf8');
    if (sha(raw) !== id) throw Error('原文快照校验失败');
    const snapshot = JSON.parse(raw);
    this.cache.set(id, snapshot, Buffer.byteLength(raw));
    return snapshot;
  }
  saveSource(
    input,
    normalized = null,
    {
      archiveReceipt = null,
      historical = false,
      taskId = null,
      workItemId = null,
      register = false,
      forceSnapshot = false,
      comparisonBase,
      onSnapshotWritten,
    } = {}
  ) {
    if (this.readOnly) throw new AppError('资料写入须通过独立数据服务', 503);
    const { ontologyId, ontologyIds, archiveOnly, ...clean } = input;
    const identity = sourceIdentity(clean),
      known = this.findIdentity(identity),
      byId = clean.id ? this.getSource(clean.id) : null;
    this.assertMaterialWritable(
      this.materialId(known?.id || clean.id || identity),
      archiveReceipt || {}
    );
    const fence = this.db
      .prepare('SELECT * FROM source_removal_fences WHERE source_id=? OR identity_hash=?')
      .get(this.resolveId(clean.id), sha(identity));
    if (fence?.removed) throw new AppError('来源已删除，须明确恢复本次删除后才能重新写入', 409);
    if (fence && taskId) {
      const task = this.db
        .prepare('SELECT payload FROM scoped_collection_tasks WHERE id=?')
        .get(taskId);
      if (
        task &&
        JSON.parse(task.payload).items.some(i => i.removedBy && i.sourceId === fence.source_id)
      )
        throw new AppError('该任务的来源已删除，回传已取消', 409);
    }
    if (fence && archiveReceipt && !(Date.parse(archiveReceipt.capturedAt) > fence.cutoff))
      throw new AppError('来源删除前的采集回执已失效', 409);
    if (byId && byId.identity !== identity) throw new AppError('来源标识已用于其他资料', 409);
    const id = known?.id || clean.id || `src-${sha(identity).slice(0, 32)}`;
    if (!idPattern.test(id) || typeof identity !== 'string' || identity.length > 1000)
      throw new AppError('来源标识无效');
    let source = { ...known, ...clean, id, identity };
    if (normalized) {
      if (!this.entryState(id).enabled) throw new AppError('原入口已停用，结果未归档', 409);
      const control = this.db
        .prepare("SELECT payload FROM catalog_options WHERE key='active_scope'")
        .get();
      if (control) {
        const scope = JSON.parse(control.payload);
        let authorized = null;
        if (taskId) {
          const row = this.db
            .prepare('SELECT payload FROM scoped_collection_tasks WHERE id=?')
            .get(taskId);
          authorized = row
            ? JSON.parse(row.payload).items.find(
                item =>
                  item.sourceId === id &&
                  item.source.identity === identity &&
                  (!workItemId || item.itemId === workItemId)
              )
            : null;
          if (!authorized) throw new AppError('采集回执与原任务范围不一致，未归档', 422);
        }
        if (!scope.sourceIds.includes(id))
          throw new AppError('来源不在当前确认范围内，未归档', 403);
        const range = authorized?.range || scope.window;
        if (source.kind === 'chat' && range)
          for (const block of normalized.blocks || []) {
            const time = Date.parse(block.createdAt);
            if (
              !Number.isFinite(time) ||
              time < Date.parse(range.from) ||
              time >= Date.parse(range.to)
            )
              throw new AppError('群聊结果超出确认时间范围，未归档', 422);
          }
      }
      const binding = this.materialBinding(id);
      if (binding?.proof.nativeToken) {
        const raw = normalized.source || {};
        const token =
          raw.nativeToken ||
          raw.nativeDocumentId ||
          normalized.original?.nativeGraph?.documentId ||
          normalized.original?.bitable?.base?.token ||
          normalized.original?.slidePresentation?.presentation_id;
        const kind =
          raw.nativeKind ||
          (raw.nativeDocumentId || normalized.original?.nativeGraph
            ? 'docx'
            : normalized.original?.bitable
              ? 'bitable'
              : normalized.original?.slidePresentation
                ? 'slides'
                : null);
        if (token !== binding.proof.nativeToken || kind !== binding.proof.nativeKind)
          throw new AppError('原任务回传的原文编号或类型未核实，已隔离待核', 422);
      }
      this.admit?.(source, normalized, { archiveReceipt, historical, taskId, workItemId });
    }
    if (normalized) {
      normalized = { ...normalized, parserVersion: normalized.parserVersion || PARSER_VERSION };
      source = {
        ...source,
        publishedAt: source.publishedAt || null,
        revisedAt: source.revisedAt || null,
        lastAttemptAt: now(),
        lastCheckedAt: now(),
        previousSnapshotId: known?.snapshotId || null,
        comparison: compareSnapshots(
          comparisonBase === undefined
            ? known?.snapshotId
              ? this.readSnapshot(known.snapshotId)
              : null
            : comparisonBase,
          normalized
        ),
      };
      // The caller's original representation is retained; legacy snapshot hashes never change.
      let raw = JSON.stringify(normalized);
      const fingerprint = contentHash(normalized),
        unchanged = !forceSnapshot && known?.contentHash === fingerprint;
      let hash = unchanged ? known.snapshotId : sha(raw);
      if (
        forceSnapshot &&
        !historical &&
        source.kind !== 'chat' &&
        known?.snapshotId !== hash &&
        this.version(id, hash)
      ) {
        // Revisiting old content can be a new version while earlier citations keep their IDs.
        normalized.archiveOccurrence = randomUUID();
        raw = JSON.stringify(normalized);
        hash = sha(raw);
      }
      const file = join(this.rawRoot, hash + '.json');
      if (!unchanged) {
        if (!existsSync(file)) {
          writeFileSync(file, raw, { flag: 'wx', mode: 0o400 });
          onSnapshotWritten?.(hash, file);
        } else if (forceSnapshot && sha(readFileSync(file)) !== hash) {
          // Restore the exact bytes named by the original snapshot ID.
          const temporary = file + '.pending-' + randomUUID();
          try {
            writeFileSync(temporary, raw, { flag: 'wx', mode: 0o400 });
            renameSync(temporary, file);
          } finally {
            if (existsSync(temporary)) unlinkSync(temporary);
          }
        }
        this.cache.set(hash, normalized, Buffer.byteLength(raw));
      }
      source = { ...source, snapshotId: hash, contentHash: fingerprint, status: 'read' };
    }
    this.db.exec('SAVEPOINT save_source');
    try {
      if (!historical || !known)
        this.db
          .prepare(
            'INSERT INTO sources VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload'
          )
          .run(id, identity, JSON.stringify(source));
      if (normalized?.source?.chatEvidence)
        this.bindChatEvidence(source, normalized.source.chatEvidence);
      if (clean.id && clean.id !== id)
        this.db
          .prepare('INSERT INTO source_aliases VALUES(?,?) ON CONFLICT(id) DO NOTHING')
          .run(clean.id, id);
      if (source.snapshotId)
        this.db
          .prepare(
            'INSERT OR IGNORE INTO source_versions(source_id,snapshot_id,captured_at) VALUES(?,?,?)'
          )
          .run(id, source.snapshotId, source.capturedAt || now());
      if (archiveReceipt)
        this.db
          .prepare('INSERT INTO archive_receipts VALUES(?,?,?,?,?,?)')
          .run(
            archiveReceipt.id,
            archiveReceipt.collector,
            id,
            source.snapshotId,
            archiveReceipt.capturedAt,
            now()
          );
      if (!historical && (!known || source.snapshotId !== known.snapshotId))
        recordChange(this.db, source.snapshotId ? 'material.saved' : 'source.registered', id, {
          snapshotId: source.snapshotId || null,
        });
      this.db.exec('RELEASE save_source');
    } catch (error) {
      this.db.exec('ROLLBACK TO save_source; RELEASE save_source');
      throw error;
    }
    return source;
  }
  jobs() {
    return this.db.prepare('SELECT * FROM jobs ORDER BY created_at DESC LIMIT 100').all();
  }
  importLegacy(root) {
    if (this.readOnly) throw Error('只读资料视图不能迁移');
    if (this.db.prepare("SELECT 1 FROM catalog_options WHERE key='active_scope'").get()) return;
    const key = 'ontology-v1:' + resolve(root),
      file = join(root, 'runtime', 'runtime.sqlite');
    if (this.db.prepare('SELECT 1 FROM migrations WHERE id=?').get(key) || !existsSync(file))
      return;
    const legacy = new DatabaseSync(file, { readOnly: true });
    try {
      if (!legacy.prepare("SELECT 1 FROM sqlite_master WHERE name='sources'").get()) {
        this.db.prepare('INSERT INTO migrations VALUES(?,?)').run(key, now());
        return;
      }
      const copy = (from, to) => {
        if (!existsSync(from)) return;
        mkdirSync(to, { recursive: true, mode: 0o700 });
        for (const entry of readdirSync(from, { withFileTypes: true })) {
          const path = join(from, entry.name),
            target = join(to, entry.name);
          if (entry.isDirectory()) copy(path, target);
          else if (entry.isFile()) {
            const value = readFileSync(path),
              expected = entry.name.match(/^([a-f0-9]{64})\./)?.[1];
            if (expected && sha(value) !== expected) throw Error('迁移前原始资料校验失败');
            if (existsSync(target)) {
              if (sha(readFileSync(target)) !== sha(value)) throw Error('归档目录存在不同内容');
            } else copyFileSync(path, target);
          }
        }
      };
      copy(join(root, 'raw'), this.rawRoot);
      for (const row of legacy.prepare('SELECT payload FROM sources').all()) {
        const source = JSON.parse(row.payload),
          known = this.findIdentity(sourceIdentity(source));
        this.saveSource(source, null, {
          historical: !!known && !(Date.parse(source.capturedAt) > Date.parse(known.capturedAt)),
        });
      }
      // Include cited historical versions, not merely each source's current head.
      for (const name of readdirSync(this.rawRoot).filter(name =>
        /^[a-f0-9]{64}\.json$/.test(name)
      )) {
        const id = name.slice(0, 64),
          snapshot = this.readSnapshot(id),
          source = this.getSource(snapshot.source?.id);
        if (source)
          this.db
            .prepare(
              'INSERT OR IGNORE INTO source_versions(source_id,snapshot_id,captured_at) VALUES(?,?,?)'
            )
            .run(source.id, id, snapshot.source?.capturedAt || null);
      }
      if (legacy.prepare("SELECT 1 FROM sqlite_master WHERE name='archive_receipts'").get())
        for (const row of legacy.prepare('SELECT * FROM archive_receipts').all())
          this.db
            .prepare('INSERT OR IGNORE INTO archive_receipts VALUES(?,?,?,?,?,?)')
            .run(
              row.id,
              row.collector,
              this.resolveId(row.source_id),
              row.snapshot_id,
              row.captured_at,
              row.received_at
            );
      if (legacy.prepare("SELECT 1 FROM sqlite_master WHERE name='jobs'").get())
        for (const row of legacy.prepare('SELECT * FROM jobs').all())
          this.db
            .prepare('INSERT OR IGNORE INTO jobs VALUES(?,?,?,?,?,?)')
            .run(
              row.id,
              this.resolveId(row.source_id),
              row.state === 'running' ? 'interrupted' : row.state,
              row.message,
              row.created_at,
              row.updated_at
            );
      this.db.prepare('INSERT INTO migrations VALUES(?,?)').run(key, now());
    } finally {
      legacy.close();
    }
  }
  close() {
    this.cache.clear();
    this.db.close();
    if (this.lockFd !== null) {
      closeSync(this.lockFd);
      unlinkSync(this.lock);
      this.lockFd = null;
    }
  }
}
