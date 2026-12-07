import { createHash, randomUUID } from 'node:crypto';
import {
  openSync,
  readSync,
  closeSync,
  rmSync,
  realpathSync,
  lstatSync,
  copyFileSync,
  writeFileSync,
  chmodSync,
  constants,
  renameSync,
  unlinkSync,
} from 'node:fs';
import { join, sep } from 'node:path';
import { AppError } from '../../shared/storage-utils.mjs';

const roots = new WeakMap();
export function hashFile(path) {
  const hash = createHash('sha256'),
    fd = openSync(path, 'r'),
    buffer = Buffer.allocUnsafe(1024 * 1024);
  try {
    let size;
    while ((size = readSync(fd, buffer, 0, buffer.length, null)))
      hash.update(buffer.subarray(0, size));
    return hash.digest('hex');
  } finally {
    closeSync(fd);
  }
}

// The caller has already checked the content against the name. Reinstalling
// those exact bytes also restores older snapshots that reference this asset.
export function installAsset(root, name, { bytes, path: staged }) {
  const path = join(root, name);
  try {
    if (lstatSync(path).isFile() && hashFile(path) === name.slice(0, 64)) return;
  } catch {}
  const temporary = path + '.pending-' + randomUUID();
  try {
    if (staged) {
      copyFileSync(staged, temporary, constants.COPYFILE_EXCL);
      chmodSync(temporary, 0o400);
    } else writeFileSync(temporary, bytes, { flag: 'wx', mode: 0o400 });
    renameSync(temporary, path);
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch (cleanup) {
      if (cleanup.code !== 'ENOENT') throw cleanup;
    }
    throw error;
  }
}
// A remote JSON payload cannot nominate arbitrary local files as staged assets.
export function attachAssetRoot(result, root) {
  roots.set(result, root);
  return result;
}
export function stagedAsset(result, name) {
  const root = roots.get(result);
  if (!root) throw new AppError('附件暂存来源无效', 422);
  const path = join(root, name),
    actual = realpathSync(path),
    base = realpathSync(root);
  if (!actual.startsWith(base + sep) || !lstatSync(path).isFile())
    throw new AppError('附件不在本次采集暂存目录', 422);
  return { path: actual, size: lstatSync(path).size };
}
export function releaseAssets(result) {
  const root = result && roots.get(result);
  if (root) {
    roots.delete(result);
    rmSync(root, { recursive: true, force: true });
  }
}
