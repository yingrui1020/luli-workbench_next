import { AppError, sha, canonical, plain } from '../../shared/storage-utils.mjs';
import { recordChange } from './catalog-state.mjs';

/** AI briefs are versioned derivations of one immutable source, never raw text. */
export class MaterialDerivations {
  constructor(store, { registry }) {
    this.store = store;
    this.db = store.db;
    this.registry = registry;
    this.db.exec(
      'CREATE TABLE IF NOT EXISTS material_derivations(id TEXT PRIMARY KEY,source_id TEXT NOT NULL,snapshot_id TEXT NOT NULL,kind TEXT NOT NULL,payload TEXT NOT NULL);CREATE TABLE IF NOT EXISTS material_derivation_requests(operation_id TEXT PRIMARY KEY,input_hash TEXT NOT NULL,result TEXT NOT NULL);'
    );
  }
  summary(id, snapshotId) {
    const sourceId = this.store.resolveId(id),
      row = this.db
        .prepare(
          "SELECT payload FROM material_derivations WHERE source_id=? AND snapshot_id=? AND kind='summary' ORDER BY rowid DESC LIMIT 1"
        )
        .get(sourceId, snapshotId);
    if (row) return JSON.parse(row.payload);
    const snapshot = this.store.readSnapshot(snapshotId),
      meaning = value =>
        canonical({
          title: value.source?.title,
          blocks: value.blocks,
          media: (value.media || []).map(item => ({ id: item.id, asset: item.asset })),
          exclusions: value.source?.coverage?.exclusions || [],
        });
    const candidates = this.db
      .prepare(
        "SELECT payload FROM material_derivations WHERE source_id=? AND kind='summary' ORDER BY rowid DESC"
      )
      .all(sourceId);
    if (!candidates.length) return null;
    const target = meaning(snapshot);
    for (const row of candidates) {
      const candidate = JSON.parse(row.payload);
      if (meaning(this.store.readSnapshot(candidate.snapshotId)) === target)
        return {
          ...candidate,
          appliesToSnapshotId: snapshotId,
          reuseBasis: 'identical_readable_content',
        };
    }
    return null;
  }
  saveSummary(input, { actor = 'agent' } = {}) {
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(input.operationId || ''))
      throw new AppError('请提供稳定的整理操作标识');
    const hash = sha(canonical({ input, actor })),
      prior = this.db
        .prepare('SELECT * FROM material_derivation_requests WHERE operation_id=?')
        .get(input.operationId);
    if (prior) {
      if (prior.input_hash !== hash) throw new AppError('同一操作标识不能用于不同整理内容', 409);
      return JSON.parse(prior.result);
    }
    const source = this.store.getSource(input.id),
      summary = plain(input.summary);
    if (
      !source ||
      !this.registry.inScope(source.id) ||
      !this.store.versions(source.id).some(version => version.snapshotId === input.snapshotId)
    )
      throw new AppError('整理依据不在该来源已保存版本中', 404);
    if (
      !summary ||
      summary.length > 500 ||
      !Array.isArray(input.evidence) ||
      !input.evidence.length ||
      input.evidence.length > 20
    )
      throw new AppError('请提供不超过 500 字的总结及原文依据');
    const snapshot = this.store.readSnapshot(input.snapshotId);
    for (const ref of input.evidence) {
      const block = snapshot.blocks.find(block => block.id === ref.blockId);
      if (!block || !plain(ref.quote) || !block.text.includes(ref.quote))
        throw new AppError('总结依据必须能够在指定原文块中定位', 422);
    }
    let execution = null;
    if (input.execution) {
      if (typeof input.execution !== 'object' || Array.isArray(input.execution))
        throw new AppError('模型运行信息无效');
      execution = { reported: true };
      for (const key of ['provider', 'model', 'effort', 'threadId', 'runId']) {
        const value = input.execution[key];
        if (value != null && (typeof value !== 'string' || value.length > 200))
          throw new AppError('模型运行信息无效');
        execution[key] = value || null;
      }
    }
    const result = {
      execution,
      id:
        'derived-' +
        sha(canonical([source.id, input.snapshotId, summary, input.evidence, actor, execution])),
      sourceId: source.id,
      snapshotId: input.snapshotId,
      kind: 'summary',
      summary,
      evidence: input.evidence,
      actor,
      origin: actor === 'human' ? '人工整理' : 'AI 整理',
      createdAt: new Date().toISOString(),
      basis: input.basis === 'excerpts' ? 'excerpts' : 'source',
    };
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare('INSERT OR IGNORE INTO material_derivations VALUES(?,?,?,?,?)')
        .run(result.id, source.id, input.snapshotId, 'summary', JSON.stringify(result));
      this.db
        .prepare('INSERT INTO material_derivation_requests VALUES(?,?,?)')
        .run(input.operationId, hash, JSON.stringify(result));
      recordChange(this.db, 'material.summary', source.id, {
        snapshotId: input.snapshotId,
        derivationId: result.id,
      });
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
}
