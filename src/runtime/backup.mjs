import { backup, DatabaseSync } from 'node:sqlite';
import {
  mkdirSync,
  cpSync,
  readdirSync,
  readFileSync,
  writeFileSync,
  existsSync,
  rmSync,
  createReadStream,
} from 'node:fs';
import { mkdir, cp, readdir, stat, writeFile, link, rm } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { join, resolve, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { AppError } from '../workbench/knowledge/store.mjs';
import { hashFile } from '../materials/sync/collection-assets.mjs';
import { pruneBackups } from './backup-retention.mjs';
const IMMUTABLE_CACHE_FILE = /^(?:raw\/[a-f0-9]{64}\.json|assets\/[a-f0-9]{64}\.[a-z0-9]+)$/;
const yieldEventLoop = () => new Promise(resolveImmediate => setImmediate(resolveImmediate));

async function walkAsync(root) {
  const entries = await readdir(root, { withFileTypes: true });
  const files = [];
  for (const e of entries) {
    const full = join(root, e.name);
    if (e.isDirectory()) files.push(...(await walkAsync(full)));
    else files.push(full);
  }
  return files;
}

function hashFileAsync(path) {
  return new Promise((resolveHash, rejectHash) => {
    const hash = createHash('sha256');
    const stream = createReadStream(path, { highWaterMark: 1024 * 1024 });
    stream.on('data', chunk => hash.update(chunk));
    stream.on('error', rejectHash);
    stream.on('end', () => resolveHash(hash.digest('hex')));
  });
}

async function linkImmutableAsync(from, to) {
  await mkdir(to, { recursive: true, mode: 0o700 });
  const paths = await walkAsync(from);
  for (let i = 0; i < paths.length; i++) {
    const path = paths[i];
    const dest = join(to, relative(from, path));
    await mkdir(resolve(dest, '..'), { recursive: true, mode: 0o700 });
    try {
      await link(path, dest);
    } catch {
      await cp(path, dest);
    }
    if ((i + 1) % 32 === 0) await yieldEventLoop();
  }
}

async function copyMaterialCacheAsync(from, to) {
  await mkdir(to, { recursive: true, mode: 0o700 });
  if (!existsSync(from)) return;
  const paths = await walkAsync(from);
  for (let i = 0; i < paths.length; i++) {
    const path = paths[i];
    const rel = relative(from, path).replaceAll('\\', '/');
    if (rel.endsWith('.pending')) continue;
    const dest = join(to, rel);
    await mkdir(resolve(dest, '..'), { recursive: true, mode: 0o700 });
    if (IMMUTABLE_CACHE_FILE.test(rel)) {
      try {
        await link(path, dest);
        if ((i + 1) % 32 === 0) await yieldEventLoop();
        continue;
      } catch {
        // Cross-device fallback to a regular copy.
      }
    }
    await cp(path, dest);
    if ((i + 1) % 32 === 0) await yieldEventLoop();
  }
}
export async function createBackup(
  store,
  { copyDirectory, copyDatabase = backup, prune = true, retention } = {}
) {
  const id = new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomUUID().slice(0, 8),
    root = join(store.root, 'backups', id),
    copyTree = copyDirectory || ((from, to) => cp(from, to, { recursive: true }));
  let manifest;
  let files;
  let publication;
  try {
    await mkdir(join(root, 'runtime'), { recursive: true, mode: 0o700 });
    // Freeze the database first. Git objects and raw captures are immutable and never pruned.
    const database = join(root, 'runtime', 'runtime.sqlite');
    await copyDatabase(store.db, database);
    // Ontology references are frozen first; the later data snapshot contains every
    // referenced immutable version even if collection advances during the backup.
    if (store.data.remote) {
      // The ontology backs up only its own immutable HTTP cache, never the shared writer's database.
      if (copyDirectory) await copyDirectory(store.data.root, join(root, 'material-cache'));
      else await copyMaterialCacheAsync(store.data.root, join(root, 'material-cache'));
    } else {
      await mkdir(join(root, 'materials', 'runtime'), { recursive: true, mode: 0o700 });
      await backup(store.data.db, join(root, 'materials', 'runtime', 'data.sqlite'));
      await linkImmutableAsync(store.rawRoot, join(root, 'materials', 'raw'));
    }
    await copyTree(store.repo, join(root, 'knowledge', 'repository.git'));
    const db = new DatabaseSync(pathToFileURL(database).href + '?mode=ro&immutable=1', {
      readOnly: true,
    });
    try {
      publication = db
        .prepare('SELECT generation,commit_id AS commitId,index_id AS indexId FROM publication')
        .get();
    } finally {
      db.close();
    }
    const allPaths = await walkAsync(root);
    files = [];
    for (let i = 0; i < allPaths.length; i++) {
      const path = allPaths[i];
      const info = await stat(path);
      const sha256 = await hashFileAsync(path);
      files.push({
        path: relative(root, path),
        bytes: info.size,
        sha256,
      });
      if ((i + 1) % 16 === 0) await yieldEventLoop();
    }
    manifest = {
      id,
      formatVersion: store.data.remote ? 3 : 2,
      createdAt: new Date().toISOString(),
      publication,
      ...(store.data.remote
        ? {
            materials: {
              transport: 'http',
              manifestId: store.data.state.manifest?.id,
              cursor: store.data.state.manifest?.cursor,
              scope: store.data.state.manifest?.scope,
            },
          }
        : {}),
      files,
    };
    await writeFile(join(root, 'manifest.json'), JSON.stringify(manifest), {
      mode: 0o600,
      flag: 'wx',
    });
  } catch (error) {
    await rm(root, { recursive: true, force: true }).catch(() =>
      rmSync(root, { recursive: true, force: true })
    );
    throw error;
  }
  if (prune) {
    pruneBackups(join(store.root, 'backups'), {
      ...(typeof retention === 'object' ? retention : {}),
      protectedIds: [id, ...(retention?.protectedIds || [])],
    });
  }
  return { id, createdAt: manifest.createdAt, publication, files: files.length };
}
export { pruneBackups };
export function listBackups(store) {
  const root = join(store.root, 'backups');
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .filter(id => existsSync(join(root, id, 'manifest.json')))
    .sort()
    .reverse()
    .map(id => {
      const { files, ...meta } = JSON.parse(readFileSync(join(root, id, 'manifest.json')));
      return { ...meta, files: files.length };
    });
}
export function restoreBackup(source, destination, { copyFiles } = {}) {
  const from = resolve(source),
    target = resolve(destination);
  if (existsSync(target) || target.startsWith(from + '/'))
    throw new AppError('恢复目标必须是尚不存在的独立目录');
  const manifest = JSON.parse(readFileSync(join(from, 'manifest.json')));
  for (const file of manifest.files) {
    const p = resolve(from, file.path);
    if (!p.startsWith(from + '/') || hashFile(p) !== file.sha256)
      throw new AppError('备份校验失败，未执行恢复');
  }
  mkdirSync(target, { recursive: true, mode: 0o700 });
  if (copyFiles)
    copyFiles(
      from,
      target,
      manifest.files.map(file => file.path)
    );
  else {
    for (const name of ['runtime', 'raw', 'knowledge', 'materials', 'material-cache'])
      if (existsSync(join(from, name)))
        cpSync(join(from, name), join(target, name), { recursive: true });
  }
  writeFileSync(
    join(target, 'runtime', 'restore-review.json'),
    JSON.stringify({ backupId: manifest.id, automatic: false, at: new Date().toISOString() }),
    { mode: 0o600, flag: 'wx' }
  );
  return manifest.publication;
}
