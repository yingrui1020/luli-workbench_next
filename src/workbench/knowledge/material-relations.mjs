import { AppError, canonical, sha } from '../../shared/storage-utils.mjs';
import { currentKnowledgeRecord } from './knowledge-model.mjs';
import { readingReferences } from './reading-context.mjs';

const now = () => new Date().toISOString();
const openRun = new Set(['queued', 'reading', 'running', 'waiting', 'interrupted']);
const textKey = text =>
  String(text || '')
    .replace(/\s+/g, '')
    .trim();
const digest = /^[a-f0-9]{64}$/;
const withdrawnParagraph = '> 本段引用的材料已撤销，等待重新核对。';

function overviewEvidence(text, basis) {
  const refs = [];
  for (const link of String(text || '').matchAll(/\]\((#[^)]+)\)/g)) {
    const p = new URLSearchParams(link[1].slice(1));
    const sourceId = p.get('source') || (p.get('view') === 'material' && p.get('id'));
    if (!sourceId) continue;
    refs.push({
      sourceId,
      snapshotId: p.get('snapshot') || p.get('snapshotId') || basis?.sources?.[sourceId],
      blockId: p.get('block') || p.get('blockId'),
      imageId: p.get('image') || p.get('imageId'),
      assetId: p.get('asset') || p.get('assetId'),
      section: p.get('section') || '',
      quote: p.get('quote') || '',
    });
  }
  return refs;
}

export class MaterialRelations {
  constructor(store) {
    this.store = store;
    this.db = store.db;
    this.db
      .exec(`CREATE TABLE IF NOT EXISTS material_record_links(ontology TEXT NOT NULL,source_id TEXT NOT NULL,snapshot_id TEXT NOT NULL,active INTEGER NOT NULL,epoch INTEGER NOT NULL,updated_at TEXT NOT NULL,PRIMARY KEY(ontology,source_id,snapshot_id));
      CREATE INDEX IF NOT EXISTS material_record_links_source_snap ON material_record_links(source_id,snapshot_id);
      CREATE TABLE IF NOT EXISTS material_record_events(id INTEGER PRIMARY KEY,ontology TEXT NOT NULL,source_id TEXT NOT NULL,snapshot_id TEXT NOT NULL,action TEXT NOT NULL,created_at TEXT NOT NULL);`);
    if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='agent_events'").get()) {
      try {
        this.db.exec(
          'CREATE INDEX IF NOT EXISTS agent_events_ontology_type ON agent_events(ontology,type)'
        );
      } catch {
        // Ignore if schema differs in a minimal test fixture.
      }
    }
    this._indexRecords = null;
    this._claimsByOntologySnap = null;
    this._evidenceKeys = null;
    this._ontologies = null;
    this._legacyFirstSnap = new Map();
  }
  _ensureRecordIndex() {
    const records = this.store.snapshot?.records;
    if (this._indexRecords === records && this._claimsByOntologySnap) return;
    this._indexRecords = records;
    const claimsByOntologySnap = new Map();
    const evidenceKeys = new Set();
    const ontologies = [];
    for (const r of records || []) {
      if (r.kind === 'ontology') {
        ontologies.push(r);
        continue;
      }
      if (!r.ontologyId || !r.evidence?.length) continue;
      const seenSnaps = new Set();
      for (const e of r.evidence) {
        if (!e?.snapshotId) continue;
        const src = e.sourceId || e.id;
        if (src) {
          const resolved = this.store.data?.resolveId ? this.store.data.resolveId(src) : src;
          evidenceKeys.add(`${r.ontologyId}\0${resolved}\0${e.snapshotId}`);
        }
        if (r.kind === 'claim' && !seenSnaps.has(e.snapshotId)) {
          seenSnaps.add(e.snapshotId);
          const snapKey = `${r.ontologyId}\0${e.snapshotId}`;
          let list = claimsByOntologySnap.get(snapKey);
          if (!list) {
            list = [];
            claimsByOntologySnap.set(snapKey, list);
          }
          list.push(r);
        }
      }
    }
    this._claimsByOntologySnap = claimsByOntologySnap;
    this._evidenceKeys = evidenceKeys;
    this._ontologies = ontologies;
  }
  edge(ontology, sourceId, snapshotId) {
    if (!ontology || !sourceId || !snapshotId) return null;
    return this.db
      .prepare(
        'SELECT active,epoch FROM material_record_links WHERE ontology=? AND source_id=? AND snapshot_id=?'
      )
      .get(ontology, this.store.data.resolveId(sourceId), snapshotId);
  }
  matches(ref, sourceId, snapshotId) {
    return (
      ref &&
      this.store.data.sameSource(ref.sourceId || ref.id, sourceId) &&
      ref.snapshotId === snapshotId
    );
  }
  linked(ontology, sourceId, snapshotId) {
    const edge = this.edge(ontology, sourceId, snapshotId);
    if (edge) return !!edge.active;
    this._ensureRecordIndex();
    const resolved = this.store.data?.resolveId ? this.store.data.resolveId(sourceId) : sourceId;
    if (this._evidenceKeys.has(`${ontology}\0${resolved}\0${snapshotId}`)) return true;
    const source = this.store.getSource(sourceId, ontology);
    if (!source || source.archiveOnly || !this.store.hasSource(ontology, sourceId)) return false;
    // A legacy follow registered a source before per-version links existed.
    // Keep the first observed version pinned; a subsequent sync does not create a link.
    const cacheKey = `${ontology}\0${source.id}`;
    let firstSnap = this._legacyFirstSnap.get(cacheKey);
    if (firstSnap === undefined) {
      const first = this.db
        .prepare(
          "SELECT json_extract(payload,'$.snapshotId') AS snapshotId FROM agent_events WHERE ontology=? AND type='source' AND json_extract(payload,'$.sourceId')=? ORDER BY created_at,rowid LIMIT 1"
        )
        .get(ontology, source.id);
      firstSnap = first?.snapshotId || null;
      if (this._legacyFirstSnap.size > 4000) this._legacyFirstSnap.clear();
      this._legacyFirstSnap.set(cacheKey, firstSnap);
    }
    return (firstSnap || this.store.data.versions(source.id).at(-1)?.snapshotId) === snapshotId;
  }
  citations(sourceId, snapshotId) {
    const refs = [];
    for (const record of this.store.snapshot.records) {
      if (record.kind === 'claim') {
        refs.push(
          ...(record.evidence || []).filter(ref => this.matches(ref, sourceId, snapshotId))
        );
      } else if (record.kind === 'ontology' && record.overview) {
        refs.push(
          ...overviewEvidence(record.overview, record.overviewMeta?.basis).filter(ref =>
            this.matches(ref, sourceId, snapshotId)
          )
        );
      }
    }
    return refs;
  }
  lists(sourceId, snapshotId) {
    this._ensureRecordIndex();
    return this._ontologies
      .filter(r => this.linked(r.id, sourceId, snapshotId))
      .map(({ id, name }) => ({ id, name }));
  }
  set(ontology, sourceId, snapshotId, on) {
    const canonical = this.store.data.resolveId(sourceId);
    if (on)
      this.db
        .prepare('INSERT OR IGNORE INTO source_links VALUES(?,?,1,NULL)')
        .run(ontology, canonical);
    this.db
      .prepare(
        'INSERT INTO material_record_links VALUES(?,?,?,?,1,?) ON CONFLICT(ontology,source_id,snapshot_id) DO UPDATE SET active=excluded.active,epoch=material_record_links.epoch+1,updated_at=excluded.updated_at'
      )
      .run(ontology, canonical, snapshotId, on ? 1 : 0, now());
    this.db
      .prepare(
        'INSERT INTO material_record_events(ontology,source_id,snapshot_id,action,created_at) VALUES(?,?,?,?,?)'
      )
      .run(ontology, canonical, snapshotId, on ? 'link' : 'unlink', now());
  }
  validate(sourceId, snapshotId) {
    if (
      !digest.test(snapshotId || '') ||
      !this.store.data.getSource(sourceId) ||
      !this.store.data.versions(sourceId).some(v => v.snapshotId === snapshotId)
    )
      throw new AppError('这条记录不属于所选资料', 404);
  }
  runs(ontology, sourceId, snapshotId) {
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='agent_runs'").get()) return [];
    const hasSnapshots = !!this.db
      .prepare("SELECT 1 FROM sqlite_master WHERE name='agent_run_snapshots'")
      .get();
    return this.db
      .prepare(
        hasSnapshots
          ? 'SELECT a.id,a.status,a.created_at,a.payload,s.payload AS snapshot FROM agent_runs a LEFT JOIN agent_run_snapshots s ON s.run_id=a.id WHERE a.ontology=? ORDER BY a.created_at DESC'
          : 'SELECT id,status,created_at,payload FROM agent_runs WHERE ontology=? ORDER BY created_at DESC'
      )
      .all(ontology)
      .flatMap(row => {
        const r = row.snapshot
          ? { ...JSON.parse(row.snapshot), ...JSON.parse(row.payload) }
          : JSON.parse(row.payload);
        if (r.legacy || r.taskType === 'overview') return [];
        const versions = r.materialManifest?.versions?.length
          ? r.materialManifest.versions
          : r.sourceVersions?.length
            ? r.sourceVersions
            : r.materialSelection || [];
        const bound = versions.filter(v => v.snapshotId);
        const read =
          !bound.length &&
          this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='agent_read_ledger'").get() &&
          this.db
            .prepare(
              'SELECT DISTINCT source_id AS sourceId FROM agent_read_ledger WHERE run_id=? AND snapshot_id=?'
            )
            .all(row.id, snapshotId)
            .some(ref => this.store.data.sameSource(ref.sourceId, sourceId));
        const match = bound.some(v => this.matches(v, sourceId, snapshotId)) || read;
        const produced = new Set((r.changes || []).flatMap(change => change.recordIds || []));
        return match
          ? [
              {
                id: row.id,
                status: row.status,
                createdAt: row.created_at,
                claimIds: this.store.snapshot.records
                  .filter(
                    claim =>
                      claim.kind === 'claim' &&
                      claim.ontologyId === ontology &&
                      (claim.runId === row.id || produced.has(claim.id)) &&
                      claim.evidence?.some(e => this.matches(e, sourceId, snapshotId))
                  )
                  .map(c => c.id),
                instruction: r.instruction || '',
                revoked: (r.revokedMaterials || [r.revokedMaterial]).some(ref =>
                  this.matches(ref, sourceId, snapshotId)
                ),
              },
            ]
          : [];
      });
  }
  cites(paragraph, sourceId, snapshotId, affectedIds, basis) {
    if (readingReferences(paragraph).records.some(id => affectedIds.has(id))) return true;
    return overviewEvidence(paragraph, basis).some(ref => this.matches(ref, sourceId, snapshotId));
  }
  impact(ontology, sourceId, snapshotId, { includeRuns = true } = {}) {
    this._ensureRecordIndex();
    const store = this.store,
      candidates = this._claimsByOntologySnap.get(`${ontology}\0${snapshotId}`) || [],
      affected = candidates.filter(r =>
        r.evidence?.some(e => this.matches(e, sourceId, snapshotId))
      );
    const claims = affected.map(r => {
      const remaining = r.evidence.filter(e => !this.matches(e, sourceId, snapshotId));
      const sufficient = remaining.some(e => {
        if (
          this.edge(ontology, e.sourceId, e.snapshotId)?.active === 0 ||
          (store.data.permitsCitation && !store.data.permitsCitation(e))
        )
          return false;
        if (e.support === 'full' || e.independentSupport === true) return true;
        if (e.support === 'partial') return false;
        let block;
        try {
          block = store.readSnapshot(e.snapshotId).blocks?.find(b => b.id === e.blockId);
        } catch {
          return false;
        }
        return !!textKey(r.text) && textKey(block?.text) === textKey(r.text);
      });
      return {
        id: r.id,
        name: r.name,
        outcome: !remaining.length ? 'withdraw' : sufficient ? 'keep' : 'review',
        remaining,
      };
    });
    const record = this._ontologies.find(r => r.id === ontology),
      affectedIds = new Set(claims.filter(c => c.outcome !== 'keep').map(c => c.id));
    const paragraphs = (record?.overview || '').split(/\n\s*\n/);
    let heading = '';
    const sections = paragraphs.flatMap((paragraph, index) => {
      for (const match of paragraph.matchAll(/^#{1,6}\s+([^\n]+)/gm)) heading = match[1].trim();
      return this.cites(paragraph, sourceId, snapshotId, affectedIds, record?.overviewMeta?.basis)
        ? [{ index, text: paragraph, title: heading }]
        : [];
    });
    return {
      claims,
      sections,
      runs: includeRuns ? this.runs(ontology, sourceId, snapshotId) : [],
    };
  }
  referenceCount(ontology, sourceId, snapshotId) {
    const impact = this.impact(ontology, sourceId, snapshotId, { includeRuns: false });
    return impact.claims.length + impact.sections.length;
  }
  checkOverviewRepair(current, body) {
    const changes = current.overviewMeta?.materialChanges;
    if (!changes?.length) throw new AppError('综述已经更新，请重新读取当前版本', 409);
    if (typeof body !== 'string' || body.includes(withdrawnParagraph))
      throw new AppError('请核对并替换待更新的综述段落');
    const next = body.split(/\n\s*\n/);
    let cursor = 0;
    for (const part of current.overview.split(/\n\s*\n/)) {
      if (part.includes(withdrawnParagraph)) continue;
      const index = next.indexOf(part, cursor);
      if (index < 0) throw new AppError('本次只更新受撤销影响的段落，请保留其他段落及顺序');
      cursor = index + 1;
    }
    const invalid = new Set(
      this.store.snapshot.records
        .filter(r => r.kind === 'claim' && r.ontologyId === current.id && r.state === 'withdrawn')
        .map(r => r.id)
    );
    if (
      changes.some(c =>
        this.cites(body, c.sourceId, c.snapshotId, invalid, current.overviewMeta.basis)
      )
    )
      throw new AppError('修订仍引用已经撤销的材料或已失效的知识');
  }
  impactStamp(ontology, sourceId, snapshotId, impact) {
    return sha(
      canonical([
        this.edge(ontology, sourceId, snapshotId)?.epoch || 0,
        impact.claims,
        impact.sections,
        impact.runs.map(r => [r.id, openRun.has(r.status), r.revoked]),
      ])
    );
  }
  detail(sourceId, snapshotId) {
    this.validate(sourceId, snapshotId);
    return {
      generation: this.store.publication().generation,
      items: this.store.snapshot.records
        .filter(r => r.kind === 'ontology')
        .map(({ id, name, overviewMeta }) => {
          const impact = this.impact(id, sourceId, snapshotId),
            { claims, sections, runs } = impact;
          const allowed = ref =>
            this.store.data.canReadEvidence?.(ref) ??
            this.store.data.permitsCitation?.(ref) ??
            true;
          return {
            id,
            name,
            stamp: this.impactStamp(id, sourceId, snapshotId, impact),
            linked: this.linked(id, sourceId, snapshotId),
            claims: claims.map(({ id: claimId, name: claimName, outcome }) => {
              const record = this.store.snapshot.records.find(record => record.id === claimId);
              const evidence = (record?.evidence || [])
                .filter(
                  ref => this.matches(ref, sourceId, snapshotId) && ref.blockId && allowed(ref)
                )
                .map(({ blockId, quote }) => ({
                  sourceId,
                  snapshotId,
                  blockId,
                  quote: quote || '',
                }));
              return { id: claimId, name: claimName || record?.text, outcome, evidence };
            }),
            sections: sections.length,
            sectionDescriptions: sections.map(({ index, text, title }) => ({
              index,
              title: title || '综述',
              evidence: overviewEvidence(text, overviewMeta?.basis).filter(
                ref => this.matches(ref, sourceId, snapshotId) && allowed(ref)
              ),
            })),
            runs,
          };
        }),
    };
  }
  change(input, context, op) {
    const { sourceId, snapshotId, ontologyIds, mode } = input,
      store = this.store;
    if (context.actor !== 'human' || !context.materialRecord)
      throw new AppError('请在资料详情确认本体关联', 403);
    this.validate(sourceId, snapshotId);
    if (
      !['link', 'unlink'].includes(mode) ||
      !Array.isArray(ontologyIds) ||
      !ontologyIds.length ||
      ontologyIds.length > 100 ||
      new Set(ontologyIds).size !== ontologyIds.length ||
      (mode === 'unlink' && ontologyIds.length !== 1) ||
      ontologyIds.some(
        id => !store.snapshot.records.some(r => r.id === id && r.kind === 'ontology')
      )
    )
      throw new AppError('关联范围无效');
    const on = mode === 'link',
      changed = ontologyIds.filter(id => this.linked(id, sourceId, snapshotId) !== on);
    if (!changed.length)
      return store.runtimeCommit(op, { generation: store.publication().generation, stopped: [] });
    const id = changed[0],
      impact = on ? { claims: [], sections: [], runs: [] } : this.impact(id, sourceId, snapshotId),
      at = now();
    if (!on && input.impactStamp !== this.impactStamp(id, sourceId, snapshotId, impact))
      throw new AppError('关联或引用情况已变化，请重新打开管理关联并核对', 409);
    const claims = new Map(impact.claims.map(c => [c.id, c])),
      stopped = impact.runs.filter(r => openRun.has(r.status)).map(r => r.id);
    const records = store.snapshot.records.map(r => {
      if (claims.has(r.id)) {
        const c = claims.get(r.id),
          removed = r.evidence.filter(e => this.matches(e, sourceId, snapshotId));
        return {
          ...currentKnowledgeRecord(r),
          evidence: c.remaining,
          state: r.state === 'adopted' && c.outcome !== 'keep' ? 'withdrawn' : r.state,
          withdrawnEvidence: [
            ...(r.withdrawnEvidence || []),
            { at, sourceId, snapshotId, evidence: removed, outcome: c.outcome },
          ],
          version: (r.version || 0) + 1,
          updatedAt: at,
        };
      }
      if (!changed.includes(r.id)) return r;
      const next = {
        ...r,
        sourceScopeVersion: (r.sourceScopeVersion || 0) + 1,
        updatedAt: at,
        version: (r.version || 0) + 1,
      };
      if (impact.sections.length) {
        const dirty = new Set(impact.sections.map(x => x.index)),
          meta = r.overviewMeta || {};
        next.overview = r.overview
          .split(/\n\s*\n/)
          .map((para, index) => {
            if (!dirty.has(index)) return para;
            return [...para.split('\n').filter(l => /^#{1,6} /.test(l)), withdrawnParagraph].join(
              '\n'
            );
          })
          .join('\n\n');
        next.overviewMeta = {
          ...meta,
          revision: (meta.revision || 0) + 1,
          updatedAt: at,
          materialChanges: [
            ...(meta.materialChanges || []),
            { sourceId, snapshotId, at, paragraphs: impact.sections },
          ],
        };
      }
      return next;
    });
    const current = records.find(r => r.id === id),
      basis = current?.overviewMeta?.basis;
    if (basis) {
      const refreshed = { ...basis.records };
      for (const c of impact.claims.filter(c => c.outcome === 'keep')) {
        if (refreshed[c.id] === sha(canonical(store.snapshot.records.find(r => r.id === c.id))))
          refreshed[c.id] = sha(canonical(records.find(r => r.id === c.id)));
      }
      current.overviewMeta = { ...current.overviewMeta, basis: { ...basis, records: refreshed } };
    }
    const proposals = on
      ? []
      : this.db
          .prepare("SELECT id,payload FROM proposals WHERE ontology=? AND state='pending'")
          .all(id)
          .filter(row => {
            const p = JSON.parse(row.payload);
            return (
              impact.runs.some(r => r.id === p.runId) ||
              p.records?.some(
                r =>
                  r.evidence?.some(e => this.matches(e, sourceId, snapshotId)) ||
                  (r.kind === 'ontology' &&
                    this.cites(
                      r.overview || '',
                      sourceId,
                      snapshotId,
                      new Set(impact.claims.filter(c => c.outcome !== 'keep').map(c => c.id)),
                      r.overviewMeta?.basis
                    ))
              )
            );
          });
    return store.publish(records, {
      action: on ? 'link-material-record' : 'unlink-material-record',
      recordId: id,
      actor: 'human',
      op,
      changedIds: [...changed, ...claims.keys()],
      resultData: { stopped, claims: claims.size, sections: impact.sections.length },
      effects: result => {
        for (const ontology of changed) this.set(ontology, sourceId, snapshotId, on);
        for (const claim of impact.claims.filter(c => c.outcome === 'review')) {
          const reviewId = 'record-review-' + sha(canonical([op.id, id, claim.id])).slice(0, 40);
          const submitted = {
            targetId: claim.id,
            summary:
              '「' +
              claim.name +
              '」的部分依据已撤销。请核对剩余原文，确认能保留的表述和适用范围。',
            evidence: claim.remaining,
            submittedBy: '材料关联变更',
          };
          this.db
            .prepare('INSERT INTO contributions VALUES(?,?,?,?,?,?,?)')
            .run(reviewId, id, 'information', 'pending', JSON.stringify({ submitted }), at, at);
          this.db
            .prepare('INSERT INTO agent_events VALUES(?,?,?,?,?,?)')
            .run(
              'contribution-' + reviewId,
              id,
              'contribution',
              JSON.stringify({ contributionId: reviewId }),
              'pending',
              at
            );
        }
        for (const p of proposals)
          this.db
            .prepare("UPDATE proposals SET state='superseded',updated_at=? WHERE id=?")
            .run(at, p.id);
        for (const run of impact.runs.filter(r => !r.revoked)) {
          const row = this.db.prepare('SELECT payload FROM agent_runs WHERE id=?').get(run.id),
            payload = JSON.parse(row.payload);
          this.db.prepare('UPDATE agent_runs SET payload=?,status=?,updated_at=? WHERE id=?').run(
            JSON.stringify({
              ...payload,
              revokedMaterial: payload.revokedMaterial || { sourceId, snapshotId, at },
              revokedMaterials: [
                ...(payload.revokedMaterials ||
                  (payload.revokedMaterial ? [payload.revokedMaterial] : [])),
                { sourceId, snapshotId, at },
              ],
              ...(stopped.includes(run.id) ? { phase: '材料关联已撤销，本轮停止' } : {}),
            }),
            stopped.includes(run.id) ? 'stopped' : run.status,
            at,
            run.id
          );
        }
        if (impact.sections.length && context.queueOverview) {
          try {
            const runId = context.queueOverview(id);
            result.overviewRunId = runId;
          } catch (error) {
            result.overviewError = error.message;
          }
        }
        for (const ontology of changed)
          store.notice(
            ontology,
            on ? 'record-linked' : 'record-unlinked',
            on ? '已关联一条材料记录' : '已取消材料关联，当前知识和综述已核对引用',
            {
              sourceId,
              snapshotId,
              stopped,
              claims: impact.claims.map(c => ({ id: c.id, outcome: c.outcome })),
              sections: impact.sections.length,
            }
          );
      },
    });
  }
}
