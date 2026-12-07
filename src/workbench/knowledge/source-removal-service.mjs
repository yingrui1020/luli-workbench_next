import { AppError, canonical, sha } from '../../shared/storage-utils.mjs';
import { sourceRemovalImpact } from './source-removal-impact.mjs';
import { historyMs, undoMs } from '../../materials/store/material-removals.mjs';
import {
  applyProjectRemoval,
  previewProjectRemoval,
  restoreProjectRemoval,
} from '../projects/material-removal.mjs';

// Materials and the workbench each have one writer. The durable local stage
// and idempotent remote calls allow either process to stop at any boundary.
export class SourceRemovalService {
  constructor(store, client, { interrupt = () => {}, projects } = {}) {
    this.store = store;
    this.db = store.db;
    this.client = client;
    this.interrupt = interrupt;
    this.projects = projects;
    this.queue = Promise.resolve();
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS source_deletions(id TEXT PRIMARY KEY,stage TEXT NOT NULL,stamp TEXT NOT NULL,plan TEXT,receipt TEXT,recovery TEXT,at INTEGER NOT NULL,until INTEGER,undo_at INTEGER);`
    );
  }
  row(id) {
    return this.db.prepare('SELECT * FROM source_deletions WHERE id=?').get(id);
  }
  remote(action, input) {
    return this.client.request('/v1/source-removals/' + action, input);
  }
  async preview(sourceIds) {
    const data = await this.remote('preview', { sourceIds });
    const impact = sourceRemovalImpact(this.store, data.sources, new Date().toISOString());
    impact.projects = previewProjectRemoval(this.projects, data.sources);
    return { data, impact, stamp: sha(canonical([data.stamp, impact.stamp, impact.projects])) };
  }
  summary(plan, impact) {
    const { sources, records, files, queued, running } = plan;
    return {
      sources: sources.map(({ id, title, kind }) => ({ id, title, kind })),
      records,
      files,
      queued,
      running,
      claims: impact.claims,
      sections: impact.sections,
      projects: impact.projects,
    };
  }
  run(work) {
    const result = this.queue.then(work);
    this.queue = result.catch(() => {});
    return result;
  }
  handle(input) {
    return this.run(async () => {
      await this.resumePending();
      const { action, id, sourceIds, stamp } = input;
      if (action === 'history') {
        this.prune();
        return {
          items: this.db
            .prepare(
              "SELECT receipt FROM source_deletions WHERE stage IN ('complete','restored') AND at>? ORDER BY at DESC,rowid DESC"
            )
            .all(Date.now() - historyMs)
            .map(r => JSON.parse(r.receipt)),
        };
      }
      if (action === 'preview') {
        const checked = await this.preview(sourceIds);
        return { ...this.summary(checked.data, checked.impact), stamp: checked.stamp };
      }
      if (typeof id !== 'string' || !/^[-\w]{1,100}$/.test(id))
        throw new AppError('删除请求编号无效');
      let row = this.row(id);
      if (action === 'delete') {
        if (row) {
          if (row.stamp !== stamp) throw new AppError('删除请求编号已用于其他范围', 409);
          return JSON.parse(row.receipt);
        }
        const checked = await this.preview(sourceIds);
        if (checked.stamp !== stamp)
          throw new AppError('资料、知识、综述或项目影响已变化，请重新打开删除确认', 409);
        delete checked.data.assets;
        checked.data.requestedIds = sourceIds;
        this.db
          .prepare("INSERT INTO source_deletions(id,stage,stamp,plan,at) VALUES(?,'planned',?,?,?)")
          .run(id, stamp, JSON.stringify(checked.data), Date.now());
      } else if (action === 'undo') {
        if (row?.stage === 'restored') return JSON.parse(row.receipt);
        const latest = this.db
          .prepare('SELECT id FROM source_deletions ORDER BY at DESC,rowid DESC LIMIT 1')
          .get();
        if (
          row?.stage !== 'complete' ||
          !row.recovery ||
          Date.now() > row.until ||
          latest?.id !== id
        )
          throw new AppError('这次删除已过撤销期限', 409);
        const recovery = JSON.parse(row.recovery),
          current = new Map(this.store.snapshot.records.map(r => [r.id, r]));
        if (
          recovery.records.some(r => sha(canonical(current.get(r.before.id) || null)) !== r.after)
        )
          throw new AppError('受影响的知识或综述已有新版本，无法撤销本次删除', 409);
        this.db
          .prepare("UPDATE source_deletions SET stage='restoring',undo_at=? WHERE id=?")
          .run(Date.now(), id);
      } else throw new AppError('删除操作不存在', 404);
      await this.advance(id);
      return JSON.parse(this.row(id).receipt);
    });
  }
  prune() {
    this.db
      .prepare(
        "UPDATE source_deletions SET recovery=NULL,plan=NULL WHERE stage='complete' AND until<? AND recovery IS NOT NULL"
      )
      .run(Date.now());
    this.db
      .prepare("DELETE FROM source_deletions WHERE stage IN ('complete','restored') AND at<?")
      .run(Date.now() - historyMs);
  }
  async resumePending() {
    for (const row of this.db
      .prepare(
        "SELECT id FROM source_deletions WHERE stage NOT IN ('complete','restored') ORDER BY at"
      )
      .all())
      await this.advance(row.id);
    this.prune();
  }
  async advance(id) {
    this.store.sourceRemovalBusy = true;
    let releaseProjectWrites;
    this.store.materialRemovalWork = new Promise(resolve => {
      releaseProjectWrites = resolve;
    });
    try {
      let row = this.row(id),
        plan = JSON.parse(row.plan);
      if (row.stage === 'planned') {
        try {
          const applied = await this.remote('apply', {
            id,
            sourceIds: plan.requestedIds || plan.sources.map(s => s.id),
            stamp: plan.stamp,
          });
          plan.cursor = applied.cursor;
        } catch (error) {
          if (error.status === 409 || error.status === 403) {
            this.db.prepare("DELETE FROM source_deletions WHERE id=? AND stage='planned'").run(id);
          }
          throw error;
        }
        const impact = sourceRemovalImpact(this.store, plan.sources, new Date().toISOString());
        impact.projects = previewProjectRemoval(this.projects, plan.sources);
        this.publishDeletion(id, row, plan, impact);
        row = this.row(id);
      }
      if (row.stage === 'published') {
        this.store.data.removeSources?.(plan.sources, row.at, plan.cursor);
        const until = row.until ?? Date.now() + undoMs;
        if (row.until == null)
          this.db
            .prepare("UPDATE source_deletions SET until=? WHERE id=? AND stage='published'")
            .run(until, id);
        await this.remote('finish', { id, until });
        const receipt = { ...JSON.parse(row.receipt), undoUntil: until };
        this.db
          .prepare("UPDATE source_deletions SET stage='complete',until=?,receipt=? WHERE id=?")
          .run(until, JSON.stringify(receipt), id);
      } else if (row.stage === 'restoring') {
        try {
          await this.remote('restore', { id, requestedAt: row.undo_at });
        } catch (error) {
          if (error.status === 409)
            this.db.prepare("UPDATE source_deletions SET stage='complete' WHERE id=?").run(id);
          throw error;
        }
        const mirror = this.store.data;
        mirror.releaseSources?.(plan.sources.map(s => s.id));
        if (mirror.remote) {
          await mirror.refresh();
          for (const source of plan.sources)
            for (const version of source.versions)
              await mirror.prefetchCitation(source.id, version);
        }
        this.publishRestoration(row, JSON.parse(row.recovery));
      }
    } finally {
      this.store.sourceRemovalBusy = false;
      releaseProjectWrites();
      this.store.materialRemovalWork = null;
    }
  }
  publishDeletion(id, row, plan, impact) {
    const { changed, before, links, recordLinks, reviews, runs, proposals, openRuns } = impact,
      at = new Date().toISOString(),
      store = this.store;
    const records = store.snapshot.records.map(r => changed.get(r.id) || r);
    const receipt = { id, at: row.at, actor: '本机用户', ...this.summary(plan, impact) };
    const recovery = {
      records: [...before].map(([key, value]) => ({
        before: value,
        after: sha(canonical(changed.get(key))),
      })),
      links,
      recordLinks,
      projects: impact.projects,
      reviewIds: [],
    };
    const stopped = [];
    const effects = () => {
      applyProjectRemoval(this.projects, impact.projects, id);
      for (const l of links)
        this.db
          .prepare('DELETE FROM source_links WHERE ontology=? AND source_id=?')
          .run(l.ontology, l.source_id);
      for (const l of recordLinks)
        this.db
          .prepare(
            'DELETE FROM material_record_links WHERE ontology=? AND source_id=? AND snapshot_id=?'
          )
          .run(l.ontology, l.source_id, l.snapshot_id);
      for (const c of reviews) {
        const key = 'delete-review-' + sha(canonical([id, c.id])).slice(0, 40);
        recovery.reviewIds.push(key);
        const submitted = {
          targetId: c.id,
          summary: '「' + c.name + '」只剩部分依据，已暂停使用。请核对剩余原文与适用范围。',
          evidence: c.evidence,
          submittedBy: '资料中心',
        };
        this.db
          .prepare('INSERT INTO contributions VALUES(?,?,?,?,?,?,?)')
          .run(key, c.ontologyId, 'information', 'pending', JSON.stringify({ submitted }), at, at);
        this.db
          .prepare('INSERT INTO agent_events VALUES(?,?,?,?,?,?)')
          .run(
            'contribution-' + key,
            c.ontologyId,
            'contribution',
            JSON.stringify({ contributionId: key }),
            'pending',
            at
          );
      }
      for (const p of proposals)
        this.db
          .prepare("UPDATE proposals SET state='superseded',updated_at=? WHERE id=?")
          .run(at, p.id);
      for (const r of runs) {
        const payload = JSON.parse(r.payload),
          stop = openRuns.has(r.status);
        const revoked = plan.sources.map(s => ({ sourceId: s.id, at, operationId: id }));
        if (stop) stopped.push(r.id);
        this.db.prepare('UPDATE agent_runs SET status=?,payload=?,updated_at=? WHERE id=?').run(
          stop ? 'stopped' : r.status,
          JSON.stringify({
            ...payload,
            revokedMaterial: payload.revokedMaterial || revoked[0],
            revokedMaterials: [...(payload.revokedMaterials || []), ...revoked],
            ...(stop ? { phase: '来源已删除，本轮停止' } : {}),
          }),
          at,
          r.id
        );
      }
      this.db
        .prepare(
          "UPDATE source_deletions SET stage='published',receipt=?,recovery=?,plan=? WHERE id=?"
        )
        .run(JSON.stringify(receipt), JSON.stringify(recovery), JSON.stringify(plan), id);
    };
    this.publish(records, 'delete-material-sources', changed, effects);
    if (stopped.length) this.interrupt(stopped);
  }
  publishRestoration(row, recovery) {
    const originals = new Map(recovery.records.map(r => [r.before.id, r.before]));
    const records = this.store.snapshot.records.map(r => originals.get(r.id) || r);
    this.publish(records, 'restore-material-sources', originals, () => {
      restoreProjectRemoval(this.projects, recovery.projects || [], row.id);
      for (const l of recovery.links)
        this.db
          .prepare('INSERT OR IGNORE INTO source_links VALUES(?,?,?,?)')
          .run(l.ontology, l.source_id, l.archive_only, l.seen_snapshot);
      for (const l of recovery.recordLinks)
        this.db
          .prepare('INSERT OR IGNORE INTO material_record_links VALUES(?,?,?,?,?,?)')
          .run(l.ontology, l.source_id, l.snapshot_id, l.active, l.epoch, l.updated_at);
      for (const id of recovery.reviewIds) {
        this.db.prepare("DELETE FROM contributions WHERE id=? AND state='pending'").run(id);
        this.db.prepare('DELETE FROM agent_events WHERE id=?').run('contribution-' + id);
      }
      const receipt = { ...JSON.parse(row.receipt), undoneAt: row.undo_at, undoUntil: null };
      this.db
        .prepare(
          "UPDATE source_deletions SET stage='restored',receipt=?,plan=NULL,recovery=NULL WHERE id=?"
        )
        .run(JSON.stringify(receipt), row.id);
    });
  }
  publish(records, action, changed, effects) {
    if (changed.size) {
      this.store.publish(records, {
        action,
        actor: 'human',
        changedIds: [...changed.keys()],
        effects,
      });
      return;
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      effects();
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
}
