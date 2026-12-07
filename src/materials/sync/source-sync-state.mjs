import { randomUUID } from 'node:crypto';

const now = () => new Date().toISOString();
const pending = row => {
  const { detail, ...fields } = row;
  return { ...fields, detail: JSON.parse(detail) };
};
const pendingColumns = `id,source_id AS sourceId,origin,item_type AS itemType,scope_key AS scopeKey,
  label,detail_json AS detail,status,detected_at AS detectedAt,detected_run_id AS detectedRunId,
  resolved_at AS resolvedAt,resolved_run_id AS resolvedRunId,retry_count AS retryCount,last_error AS lastError`;

export class SourceSyncState {
  constructor(store) {
    this.store = store;
    this.db = store.db;
    this.available = !!this.db
      .prepare("SELECT 1 FROM sqlite_master WHERE name='source_sync_progress'")
      .get();
  }
  progress(id) {
    if (!this.available) return null;
    const row = this.db
      .prepare(
        `SELECT source_id AS sourceId,last_verified_at AS lastVerifiedAt,
      last_verified_snapshot_id AS lastVerifiedSnapshotId,last_verified_revision AS revision,
      last_verified_version_label AS lastVerifiedVersionLabel,covered_spans_json AS spans,
      verified_artifacts_json AS artifacts,progress_summary AS progressSummary,updated_at AS updatedAt
      FROM source_sync_progress WHERE source_id=?`
      )
      .get(this.store.resolveId(id));
    if (!row) return null;
    const { revision, spans, artifacts, ...fields } = row;
    return {
      ...fields,
      lastVerifiedRevision: JSON.parse(revision),
      coveredSpans: JSON.parse(spans),
      verifiedArtifacts: JSON.parse(artifacts),
    };
  }
  confirm(
    id,
    {
      snapshotId,
      revision = null,
      versionLabel = null,
      coveredSpans = [],
      verifiedArtifacts = {},
      progressSummary = '',
    }
  ) {
    const stamp = now();
    this.db
      .prepare(
        `INSERT INTO source_sync_progress VALUES(?,?,?,?,?,?,?,?,?)
      ON CONFLICT(source_id) DO UPDATE SET
      last_verified_at=excluded.last_verified_at,last_verified_snapshot_id=excluded.last_verified_snapshot_id,
      last_verified_revision=excluded.last_verified_revision,last_verified_version_label=excluded.last_verified_version_label,
      covered_spans_json=excluded.covered_spans_json,verified_artifacts_json=excluded.verified_artifacts_json,
      progress_summary=excluded.progress_summary,updated_at=excluded.updated_at`
      )
      .run(
        this.store.resolveId(id),
        stamp,
        snapshotId,
        JSON.stringify(revision),
        versionLabel,
        JSON.stringify(coveredSpans),
        JSON.stringify(verifiedArtifacts),
        progressSummary,
        stamp
      );
    return this.progress(id);
  }
  pendingItems(id, { status = null } = {}) {
    if (!this.available) return [];
    return this.db
      .prepare(
        `SELECT ${pendingColumns} FROM source_pending_items
       WHERE source_id=? AND (? IS NULL OR status=?) ORDER BY detected_at,id`
      )
      .all(this.store.resolveId(id), status, status)
      .map(pending);
  }
  openItems(id) {
    return this.pendingItems(id, { status: 'open' });
  }
  register(id, { origin, itemType, scopeKey, label, detail = {}, runId = null }) {
    return pending(
      this.db
        .prepare(
          `INSERT INTO source_pending_items
       (id,source_id,origin,item_type,scope_key,label,detail_json,status,detected_at,detected_run_id,retry_count)
       VALUES (?,?,?,?,?,?,?,'open',?,?,0)
       ON CONFLICT(source_id,item_type,scope_key) WHERE status='open' DO UPDATE SET
       origin=CASE WHEN excluded.origin='full_check_missing' THEN excluded.origin ELSE source_pending_items.origin END,
       detected_run_id=CASE WHEN excluded.origin='full_check_missing' AND source_pending_items.origin<>'full_check_missing'
         THEN excluded.detected_run_id ELSE source_pending_items.detected_run_id END,
       detail_json=json_patch(source_pending_items.detail_json,excluded.detail_json)
       RETURNING ${pendingColumns}`
        )
        .get(
          randomUUID(),
          this.store.resolveId(id),
          origin,
          itemType,
          scopeKey,
          label,
          JSON.stringify(detail),
          now(),
          runId
        )
    );
  }
  recordFailure(id, error) {
    const row = this.db
      .prepare(
        `UPDATE source_pending_items SET retry_count=retry_count+1,last_error=?
      WHERE id=? AND status='open' RETURNING ${pendingColumns}`
      )
      .get(error, id);
    return row ? pending(row) : null;
  }
  resolve(id, { itemType = null, scopeKey = null, ids = null, runId = null } = {}) {
    return this.db
      .prepare(
        `UPDATE source_pending_items SET status='resolved',resolved_at=?,resolved_run_id=?
      WHERE source_id=? AND status='open' AND (? IS NULL OR item_type=?) AND (? IS NULL OR scope_key=?)
      AND (? IS NULL OR id IN (SELECT value FROM json_each(?)))`
      )
      .run(
        now(),
        runId,
        this.store.resolveId(id),
        itemType,
        itemType,
        scopeKey,
        scopeKey,
        ids === null ? null : JSON.stringify(ids),
        ids === null ? null : JSON.stringify(ids)
      ).changes;
  }
}
