import { overviewEdition } from './overview-questions.mjs';
import { canonical, sha } from '../../shared/storage-utils.mjs';

// Draft numbers are local to one ordered inventory. Persist only IDs and versions.
// Unlike review receipts, reading progress never authorizes publication.
export function draftInventory(repo, run, corpus, generation) {
  const version = run.overviewInventoryVersion;
  const row =
    version &&
    repo.db
      .prepare(
        "SELECT payload FROM agent_run_events WHERE run_id=? AND type='overview-inventory' ORDER BY id DESC LIMIT 1"
      )
      .get(run.id);
  const saved = row && JSON.parse(row.payload);
  const entries =
    saved && saved.version === version && sha(canonical(saved.entries)) === version
      ? saved.entries
      : [];
  if (entries.length) {
    const locked = overviewEdition(corpus, {
      inventory: version,
      groups: [{ claimIds: entries.map(([id]) => id) }],
      publishedGeneration: run.publishedGeneration,
    });
    if (locked) return locked;
  }
  const before = new Map(entries);
  const touched = new Set(
    entries.length
      ? repo.db
          .prepare('SELECT DISTINCT record_id FROM audit WHERE generation>?')
          .all(saved.generation)
          .map(r => r.record_id)
      : []
  );
  const unchanged = new Set(
    corpus.items
      .filter(
        c =>
          before.has(c.id) &&
          before.get(c.id) === c.version &&
          ![c.id, c.objectId, c.fromId, c.toId].some(id => id && touched.has(id))
      )
      .map(c => c.id)
  );
  const reads = entries.length
    ? repo.readIds(run.id, 'overview', version, 'claim').filter(id => unchanged.has(id))
    : [];
  const groups =
    entries.length && run.overviewTopicWork
      ? run.overviewTopicWork
          .map(g => ({ ...g, claimIds: g.claimIds.filter(id => unchanged.has(id)) }))
          .filter(g => g.claimIds.length)
      : null;
  repo.db.exec('SAVEPOINT overview_draft');
  try {
    repo.log(
      run.id,
      'overview-inventory',
      version ? '知识范围变化，保留未变化的阅读和归属进度' : '已确定本轮综述的知识范围',
      {
        version: corpus.version,
        generation,
        entries: corpus.items.map(c => [c.id, c.version]),
        retained: reads.length,
      }
    );
    if (reads.length) repo.read(run.id, 'overview', corpus.version, 'claim', reads);
    repo.updateRun(run.id, {
      overviewInventoryVersion: corpus.version,
      overviewInputGeneration: generation,
      ...(version && {
        overviewTopicWork: groups,
        overviewQuestionWork: null,
        overviewCarry: null,
      }),
    });
    repo.db.exec('RELEASE overview_draft');
  } catch (error) {
    repo.db.exec('ROLLBACK TO overview_draft; RELEASE overview_draft');
    throw error;
  }
  return corpus;
}
