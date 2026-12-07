import { existsSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { AppError, canonical, sha } from '../../shared/storage-utils.mjs';
import { recordChange } from './catalog-state.mjs';

export const undoMs = 10_000;
export const historyMs = 30 * 86400_000;
const validId = id => typeof id === 'string' && /^[\w-]{1,100}$/.test(id);
const hashPattern = /^[a-f0-9]{64}$/;
const assetPattern = /^[a-f0-9]{64}\.[a-z0-9]+$/;
const sourceTables = [
  'source_versions',
  'source_settings',
  'source_setting_versions',
  'material_decisions',
  'source_coverage',
  'source_sync_progress',
  'source_pending_items',
  'source_metadata_observations',
  'people_appearances',
  'speaker_bindings',
  'material_derivations',
];
const assetNames = snapshot =>
  [...(snapshot.blocks || []), ...(snapshot.media || []), ...(snapshot.attachments || [])].flatMap(
    item => (assetPattern.test(item.asset || '') ? [item.asset] : [])
  );
const scheduled = task => ['queued', 'running', 'interrupted', 'waiting'].includes(task.phase);
const unfinished = item =>
  !['saved', 'unchanged', 'checked', 'cancelled'].includes(item.state) && !item.removedBy;

export function initRemovalFences(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS source_removal_fences(source_id TEXT PRIMARY KEY,identity_hash TEXT NOT NULL,operation TEXT NOT NULL,removed INTEGER NOT NULL,cutoff INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS source_removal_identity ON source_removal_fences(identity_hash);
    CREATE TABLE IF NOT EXISTS source_removal_batches(id TEXT PRIMARY KEY,stamp TEXT NOT NULL,state TEXT NOT NULL,summary TEXT NOT NULL,backup TEXT,expires INTEGER,created INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS source_removal_files(id TEXT PRIMARY KEY,kind TEXT NOT NULL);`);
}

export class MaterialRemovals {
  constructor(store, pipeline) {
    this.store = store;
    this.db = store.db;
    this.pipeline = pipeline;
  }
  hasTable(name) {
    return !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  }
  tx(work) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  preview(sourceIds) {
    if (
      !Array.isArray(sourceIds) ||
      !sourceIds.length ||
      sourceIds.length > 100 ||
      !sourceIds.every(validId)
    )
      throw new AppError('请选择 1 至 100 个来源');
    const entries = sourceIds.flatMap(key => {
      const sources = this.store.materialSources(key);
      if (!sources.length) throw new AppError('所选资料已变化，请刷新列表后重新选择', 409);
      return sources.map(source => source.id);
    });
    const ids = [...new Set(entries)].sort();
    if (ids.some(id => !this.pipeline.registry.inScope(id)))
      throw new AppError('这份资料包含当前操作范围以外的入口，无法删除整份资料', 403);
    const files = new Set();
    const snapshots = new Set();
    const sources = ids.map(id => {
      const source = this.store.getSource(id);
      if (!source) throw new AppError('所选来源已变化，请刷新列表后重新选择', 409);
      const versions = this.store
        .versions(id)
        .map(v => v.snapshotId)
        .sort();
      const aliases = this.db
        .prepare('SELECT id FROM source_aliases WHERE source_id=? ORDER BY id')
        .all(id)
        .map(row => row.id);
      for (const hash of versions) {
        snapshots.add(hash);
        for (const name of assetNames(this.store.readSnapshot(hash))) files.add(name);
      }
      return { id, title: source.title || id, kind: source.kind, versions, aliases };
    });
    const jobs = this.pipeline
      .all()
      .filter(scheduled)
      .flatMap(task =>
        task.items
          .filter(i => ids.includes(i.sourceId) && unfinished(i))
          .map(i => [task.id, i.itemId || i.sourceId, i.state])
      );
    for (const row of this.db
      .prepare("SELECT id,source_id FROM jobs WHERE state='running' ORDER BY id")
      .all())
      if (ids.includes(row.source_id)) jobs.push([row.id, row.source_id, 'running']);
    const running = jobs.filter(j => j[2] === 'running').length;
    const registry = this.pipeline.registry;
    const decisions = this.db.prepare(
      'SELECT snapshot_id,payload FROM material_decisions WHERE source_id=? ORDER BY snapshot_id'
    );
    const access = ids.map(id => [
      id,
      registry.entryState(id).version,
      registry.settings(id).version,
      registry.exclusionsFor(id),
      decisions.all(id),
    ]);
    return {
      sources,
      records: snapshots.size,
      files: files.size,
      running,
      queued: jobs.length - running,
      stamp: sha(canonical([sources, jobs, access])),
      assets: [...files],
    };
  }
  apply({ id, sourceIds, stamp }) {
    if (!validId(id)) throw new AppError('删除请求编号无效');
    const replay = this.db
      .prepare('SELECT stamp,summary FROM source_removal_batches WHERE id=?')
      .get(id);
    if (replay) {
      if (replay.stamp !== stamp) throw new AppError('删除请求范围不一致', 409);
      return JSON.parse(replay.summary);
    }
    const plan = this.preview(sourceIds);
    if (plan.stamp !== stamp) throw new AppError('资料或采集状态已变化，请重新核对删除范围', 409);
    const ids = plan.sources.map(s => s.id),
      args = ids.map(() => '?').join(','),
      backup = {
        tables: {},
        scope: [],
        snapshots: plan.sources.flatMap(s => s.versions),
        assets: plan.assets,
      };
    const summary = {
      sources: plan.sources,
      records: plan.records,
      files: plan.files,
      queued: plan.queued,
      running: plan.running,
    };
    return this.tx(() => {
      const capture = (table, column) => {
        if (!this.hasTable(table)) return;
        const where = column + ' IN (' + args + ')';
        backup.tables[table] = this.db
          .prepare('SELECT * FROM ' + table + ' WHERE ' + where)
          .all(...ids);
        this.db.prepare('DELETE FROM ' + table + ' WHERE ' + where).run(...ids);
      };
      for (const source of plan.sources) {
        const live = this.store.getSource(source.id);
        const cutoff = Date.now();
        this.store.fenceMaterial(live, id, cutoff);
        this.db
          .prepare('INSERT OR REPLACE INTO source_removal_fences VALUES(?,?,?,1,?)')
          .run(source.id, sha(live.identity), id, cutoff);
        recordChange(this.db, 'source.deleted', source.id, { operationId: id });
      }
      this.db
        .prepare(
          "UPDATE jobs SET state='cancelled',message='来源已删除',updated_at=? WHERE state='running' AND source_id IN (" +
            args +
            ')'
        )
        .run(new Date().toISOString(), ...ids);
      capture('sources', 'id');
      for (const table of sourceTables) capture(table, 'source_id');
      capture('voice_samples', "json_extract(payload,'$.sourceId')");
      capture('browser_capture_packages', "json_extract(payload,'$.sourceId')");
      capture('material_derivation_requests', "json_extract(result,'$.sourceId')");
      for (const table of ['material_text', 'material_indexed'])
        if (this.hasTable(table))
          this.db
            .prepare('DELETE FROM ' + table + ' WHERE source_id IN (' + args + ')')
            .run(...ids);
      const scope = this.db
        .prepare("SELECT payload FROM catalog_options WHERE key='active_scope'")
        .get();
      if (scope) {
        const value = JSON.parse(scope.payload);
        backup.scope = value.sourceIds.filter(s => ids.includes(s));
        backup.scopeId = value.id;
        backup.scopeVersion = value.version + 1;
        this.saveScope(
          value,
          value.sourceIds.filter(s => !ids.includes(s))
        );
      }
      for (const task of this.pipeline.all()) {
        if (!task.items.some(i => ids.includes(i.sourceId) && unfinished(i))) continue;
        const items = task.items.map(i =>
          ids.includes(i.sourceId) && unfinished(i)
            ? { ...i, state: 'cancelled', removedBy: id, error: '来源已从资料中心删除' }
            : i
        );
        this.pipeline.save({
          ...task,
          items,
          ...(scheduled(task) && items.every(i => !unfinished(i))
            ? { phase: items.every(i => i.removedBy) ? 'cancelled' : 'partial' }
            : {}),
        });
      }
      summary.cursor = this.db
        .prepare('SELECT MAX(sequence) AS cursor FROM catalog_changes')
        .get().cursor;
      this.db
        .prepare("INSERT INTO source_removal_batches VALUES(?,?,'applied',?,?,NULL,?)")
        .run(id, stamp, JSON.stringify(summary), JSON.stringify(backup), Date.now());
      return summary;
    });
  }
  saveScope(value, sourceIds) {
    this.db.prepare("UPDATE catalog_options SET payload=? WHERE key='active_scope'").run(
      JSON.stringify({
        ...value,
        sourceIds,
        version: value.version + 1,
        updatedAt: new Date().toISOString(),
      })
    );
  }
  finish({ id, until }) {
    if (!Number.isSafeInteger(until)) throw new AppError('撤销期限无效');
    this.db
      .prepare(
        "UPDATE source_removal_batches SET state='complete',expires=? WHERE id=? AND state IN ('applied','complete')"
      )
      .run(until, id);
    return { id };
  }
  restore({ id, requestedAt }) {
    const row = this.db.prepare('SELECT * FROM source_removal_batches WHERE id=?').get(id);
    if (row?.state === 'restored') return { id };
    if (
      !row?.backup ||
      row.state !== 'complete' ||
      !Number.isSafeInteger(requestedAt) ||
      requestedAt > row.expires
    )
      throw new AppError('撤销时间已过', 409);
    const backup = JSON.parse(row.backup);
    return this.tx(() => {
      for (const [table, rows] of Object.entries(backup.tables))
        for (const values of rows) {
          const columns = Object.keys(values);
          this.db
            .prepare(
              'INSERT INTO ' +
                table +
                ' (' +
                columns.join(',') +
                ') VALUES (' +
                columns.map(() => '?').join(',') +
                ')'
            )
            .run(...Object.values(values));
        }
      const scope = this.db
        .prepare("SELECT payload FROM catalog_options WHERE key='active_scope'")
        .get();
      if (scope && backup.scope.length) {
        const value = JSON.parse(scope.payload);
        if (
          backup.scopeVersion === undefined ||
          (value.id === backup.scopeId && value.version === backup.scopeVersion)
        )
          this.saveScope(value, [...new Set([...value.sourceIds, ...backup.scope])]);
      }
      this.db.prepare('UPDATE source_removal_fences SET removed=0 WHERE operation=?').run(id);
      this.store.restoreMaterialFences(id);
      for (const source of backup.tables.sources)
        recordChange(this.db, 'source.restored', source.id, { operationId: id });
      this.db
        .prepare("UPDATE source_removal_batches SET state='restored',backup=NULL WHERE id=?")
        .run(id);
      return { id };
    });
  }
  sweep(at = Date.now()) {
    const expired = this.db
      .prepare(
        "SELECT id,backup FROM source_removal_batches WHERE state='complete' AND expires<? AND backup IS NOT NULL"
      )
      .all(at);
    this.tx(() => {
      const queue = this.db.prepare('INSERT OR IGNORE INTO source_removal_files VALUES(?,?)');
      for (const row of expired) {
        const backup = JSON.parse(row.backup);
        for (const s of backup.snapshots) queue.run(s, 'snapshot');
        for (const a of backup.assets) queue.run(a, 'asset');
        this.db.prepare('UPDATE source_removal_batches SET backup=NULL WHERE id=?').run(row.id);
      }
      this.db
        .prepare('DELETE FROM source_removal_batches WHERE backup IS NULL AND created<?')
        .run(at - historyMs);
    });
    const files = this.db.prepare('SELECT * FROM source_removal_files').all();
    if (!files.length) return;
    const protectedSnapshots = new Set(
        this.db
          .prepare('SELECT DISTINCT snapshot_id FROM source_versions')
          .all()
          .map(v => v.snapshot_id)
      ),
      protectedAssets = new Set();
    for (const row of this.db
      .prepare('SELECT backup FROM source_removal_batches WHERE backup IS NOT NULL')
      .all()) {
      const backup = JSON.parse(row.backup);
      backup.snapshots.forEach(v => protectedSnapshots.add(v));
      backup.assets.forEach(a => protectedAssets.add(a));
    }
    if (files.some(f => f.kind === 'asset'))
      for (const hash of protectedSnapshots)
        assetNames(this.store.readSnapshot(hash)).forEach(a => protectedAssets.add(a));
    for (const { id, kind } of files) {
      if (kind === 'snapshot' && hashPattern.test(id) && !protectedSnapshots.has(id)) {
        const path = join(this.store.rawRoot, id + '.json');
        if (existsSync(path)) unlinkSync(path);
        this.store.cache.delete(id);
      }
      if (kind === 'asset' && assetPattern.test(id) && !protectedAssets.has(id)) {
        const path = join(this.store.rawRoot, 'assets', id);
        if (existsSync(path)) unlinkSync(path);
      }
      this.db.prepare('DELETE FROM source_removal_files WHERE id=?').run(id);
    }
  }
}
