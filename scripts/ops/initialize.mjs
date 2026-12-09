import { readFileSync } from 'node:fs';
import { Store } from '../../src/workbench/knowledge/store.mjs';
const [seedPath, dataRoot] = process.argv.slice(2);
if (!seedPath || !dataRoot) throw Error('需要种子数据路径和数据目录');
const seed = JSON.parse(readFileSync(seedPath, 'utf8'));
const store = new Store(dataRoot);
try {
  if (store.publication().generation) throw Error('已有本体数据，不能重新初始化');
  const map = new Map(
    seed.sources.map(item => {
      const s = store.saveSource(item.source, item.normalized);
      return [s.id, s];
    })
  );
  const bind = r => ({
    ...r,
    evidence: (r.evidence || []).map(e => {
      const source = e?.sourceId ? map.get(e.sourceId) : null;
      if (!source)
        throw Error(
          `记录 ${r.id || r.name || '未知记录'} 的依据缺少有效的 sourceId（${e?.sourceId || '未填写'}）`
        );
      return { ...e, snapshotId: source.snapshotId };
    }),
    updatedAt: new Date().toISOString(),
  });
  const records = seed.records.map(bind);
  for (const r of records) store.validate(r, records);
  const result = store.publish(records, { action: 'initial-import' });
  for (const p of seed.proposals)
    store.addProposal({ ...p, record: p.record ? bind(p.record) : undefined });
  console.log(JSON.stringify({ ...result, records: records.length, sources: map.size }));
} finally {
  store.close();
}
