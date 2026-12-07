import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';

export const DEFAULT_BACKUP_RETENTION = Object.freeze({
  keepRecent: 3,
  keepDaily: 7,
  staleIncompleteMs: 60 * 60 * 1000,
  timeZone: 'Asia/Shanghai',
});

export const PROTECTED_BACKUPS_FILE = '.protected.json';

function calendarDay(timestampMs, timeZone) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(timestampMs));
  const value = type => parts.find(part => part.type === type)?.value || '';
  return `${value('year')}-${value('month')}-${value('day')}`;
}

export function readProtectedBackupIds(backupsRoot) {
  const file = join(backupsRoot, PROTECTED_BACKUPS_FILE);
  if (!existsSync(file)) return [];
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.ids) ? parsed.ids : [];
    return list.filter(
      id => typeof id === 'string' && id && !id.includes('/') && !id.includes('\\')
    );
  } catch {
    return [];
  }
}

function backupTimestamp(backupsRoot, id) {
  const manifestPath = join(backupsRoot, id, 'manifest.json');
  try {
    const meta = JSON.parse(readFileSync(manifestPath, 'utf8'));
    const parsed = Date.parse(meta.createdAt || '');
    if (Number.isFinite(parsed)) return parsed;
  } catch {
    // Fall back to filesystem mtime if manifest metadata cannot be parsed.
  }
  return statSync(join(backupsRoot, id)).mtimeMs;
}

export function pruneBackups(
  backupsRoot,
  {
    keepRecent = DEFAULT_BACKUP_RETENTION.keepRecent,
    keepDaily = DEFAULT_BACKUP_RETENTION.keepDaily,
    staleIncompleteMs = DEFAULT_BACKUP_RETENTION.staleIncompleteMs,
    timeZone = DEFAULT_BACKUP_RETENTION.timeZone,
    protectedIds = [],
    now = Date.now(),
  } = {}
) {
  if (!existsSync(backupsRoot)) return { kept: [], removed: [], removedIncomplete: [] };
  const protectedSet = new Set([
    ...readProtectedBackupIds(backupsRoot),
    ...protectedIds.filter(id => typeof id === 'string' && id),
  ]);
  const complete = [];
  const incomplete = [];
  for (const entry of readdirSync(backupsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = join(backupsRoot, entry.name);
    if (existsSync(join(dir, 'manifest.json'))) {
      complete.push({ id: entry.name, dir, timestamp: backupTimestamp(backupsRoot, entry.name) });
    } else {
      incomplete.push({ id: entry.name, dir, mtimeMs: statSync(dir).mtimeMs });
    }
  }
  complete.sort((a, b) => b.timestamp - a.timestamp || b.id.localeCompare(a.id));

  const keepSet = new Set();
  const coveredDays = new Set();
  for (const item of complete) {
    if (protectedSet.has(item.id)) keepSet.add(item.id);
  }
  const recentLimit = Math.max(0, keepRecent);
  for (const item of complete.slice(0, recentLimit)) {
    keepSet.add(item.id);
    coveredDays.add(calendarDay(item.timestamp, timeZone));
  }
  const dailyLimit = Math.max(0, keepDaily);
  for (const item of complete) {
    const day = calendarDay(item.timestamp, timeZone);
    if (coveredDays.has(day)) continue;
    if (coveredDays.size >= dailyLimit) break;
    coveredDays.add(day);
    keepSet.add(item.id);
  }

  const kept = [];
  const removed = [];
  for (const item of complete) {
    if (keepSet.has(item.id)) {
      kept.push(item.id);
    } else {
      rmSync(item.dir, { recursive: true, force: true });
      removed.push(item.id);
    }
  }

  const removedIncomplete = [];
  for (const item of incomplete) {
    if (protectedSet.has(item.id)) continue;
    if (now - item.mtimeMs >= staleIncompleteMs) {
      rmSync(item.dir, { recursive: true, force: true });
      removedIncomplete.push(item.id);
    }
  }

  return { kept, removed, removedIncomplete };
}
