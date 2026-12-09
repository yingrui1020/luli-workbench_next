import { restoreBackup } from '../../src/runtime/backup.mjs';
import { Store } from '../../src/workbench/knowledge/store.mjs';
const [source, destination] = process.argv.slice(2);
if (!source || !destination)
  throw Error('用法：node scripts/ops/restore-backup.mjs <备份目录> <新的数据目录>');
restoreBackup(source, destination);
const store = new Store(destination);
try {
  console.log(
    JSON.stringify({
      restored: true,
      publication: store.publication(),
      records: store.snapshot.records.length,
    })
  );
} finally {
  store.close();
}
