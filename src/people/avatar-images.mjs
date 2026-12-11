import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { AppError } from '../shared/storage-utils.mjs';

const DEFAULT_POSITIVE_TTL_MS = 7 * 24 * 60 * 60_000;
const DEFAULT_NEGATIVE_TTL_MS = 24 * 60 * 60_000;
const DEFAULT_TRANSIENT_TTL_MS = 60_000;
const MAX_MEMORY_ENTRIES = 500;
const MAX_INDEX_ENTRIES = 5000;

function keyHash(key) {
  return createHash('sha256').update(String(key)).digest('hex').slice(0, 40);
}

/** Bounded image + persistent disk/negative cache shared by person and group avatars. */
export class AvatarImages {
  constructor({
    cacheDir = null,
    positiveTtlMs = DEFAULT_POSITIVE_TTL_MS,
    negativeTtlMs = DEFAULT_NEGATIVE_TTL_MS,
    transientErrorTtlMs = DEFAULT_TRANSIENT_TTL_MS,
  } = {}) {
    this.cacheDir = cacheDir;
    this.positiveTtlMs = positiveTtlMs;
    this.negativeTtlMs = negativeTtlMs;
    this.transientErrorTtlMs = transientErrorTtlMs;
    this.avatars = new Map();
    this.avatarPending = new Map();
    this.avatarActive = 0;
    this.avatarWaiters = [];
    this.statusIndex = new Map();
    this.statusIndexLoaded = false;
  }

  #ensureCacheDir() {
    if (!this.cacheDir) return false;
    try {
      mkdirSync(this.cacheDir, { recursive: true, mode: 0o700 });
      return true;
    } catch {
      return false;
    }
  }

  #indexPath() {
    return this.cacheDir ? join(this.cacheDir, 'status-index.json') : null;
  }

  #loadStatusIndex() {
    if (this.statusIndexLoaded) return;
    this.statusIndexLoaded = true;
    const path = this.#indexPath();
    if (!path || !existsSync(path)) return;
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8'));
      const now = Date.now();
      if (parsed && typeof parsed === 'object') {
        for (const [key, entry] of Object.entries(parsed)) {
          if (
            entry &&
            (entry.state === 'ok' || entry.state === 'miss') &&
            typeof entry.expiresAt === 'number' &&
            entry.expiresAt > now
          ) {
            this.statusIndex.set(key, entry);
          }
        }
      }
    } catch {
      // Ignore corrupt index; it will rebuild naturally.
    }
  }

  #persistStatusIndex() {
    const path = this.#indexPath();
    if (!path || !this.#ensureCacheDir()) return;
    const now = Date.now();
    for (const [key, entry] of this.statusIndex) {
      if (!entry || entry.expiresAt <= now) this.statusIndex.delete(key);
    }
    while (this.statusIndex.size > MAX_INDEX_ENTRIES) {
      this.statusIndex.delete(this.statusIndex.keys().next().value);
    }
    try {
      const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
      writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.statusIndex)), { mode: 0o600 });
      renameSync(tmp, path);
    } catch {
      // Non-fatal: in-memory statusIndex still works.
    }
  }

  #recordStatus(baseKey, state, expiresAt, extra = {}) {
    if (!baseKey) return;
    this.#loadStatusIndex();
    this.statusIndex.delete(baseKey);
    this.statusIndex.set(baseKey, { state, expiresAt, ...extra });
    this.#persistStatusIndex();
  }

  /** Synchronous lookup: returns 'ok' | 'miss' | 'unknown' without spawning subprocesses. */
  cachedState(baseKey) {
    if (!baseKey) return 'unknown';
    this.#loadStatusIndex();
    const entry = this.statusIndex.get(baseKey);
    if (!entry) return 'unknown';
    if (entry.expiresAt <= Date.now()) {
      this.statusIndex.delete(baseKey);
      return 'unknown';
    }
    return entry.state;
  }

  #readDiskCache(key) {
    if (!this.cacheDir) return null;
    const hash = keyHash(key);
    const metaPath = join(this.cacheDir, `${hash}.json`);
    if (!existsSync(metaPath)) return null;
    try {
      const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
      if (!meta || typeof meta.expiresAt !== 'number' || meta.expiresAt <= Date.now()) {
        try {
          unlinkSync(metaPath);
        } catch {}
        try {
          unlinkSync(join(this.cacheDir, `${hash}.bin`));
        } catch {}
        return null;
      }
      if (meta.kind === 'miss') {
        return {
          error: new AppError(meta.message || '未找到头像', meta.status || 404),
          expiresAt: meta.expiresAt,
        };
      }
      if (meta.kind === 'ok' && meta.mime) {
        const binPath = join(this.cacheDir, `${hash}.bin`);
        if (!existsSync(binPath)) return null;
        const bytes = readFileSync(binPath);
        return { file: { bytes, mime: meta.mime }, expiresAt: meta.expiresAt };
      }
    } catch {
      return null;
    }
    return null;
  }

  #writeDiskPositive(key, file, expiresAt) {
    if (!this.#ensureCacheDir()) return;
    const hash = keyHash(key);
    const binPath = join(this.cacheDir, `${hash}.bin`);
    const metaPath = join(this.cacheDir, `${hash}.json`);
    try {
      const tmpBin = `${binPath}.${process.pid}.tmp`;
      const tmpMeta = `${metaPath}.${process.pid}.tmp`;
      writeFileSync(tmpBin, file.bytes, { mode: 0o600 });
      renameSync(tmpBin, binPath);
      writeFileSync(
        tmpMeta,
        JSON.stringify({ kind: 'ok', mime: file.mime, expiresAt, savedAt: Date.now() }),
        { mode: 0o600 }
      );
      renameSync(tmpMeta, metaPath);
    } catch {
      // Non-fatal disk cache failure.
    }
  }

  #writeDiskNegative(key, error, expiresAt) {
    if (!this.#ensureCacheDir()) return;
    const hash = keyHash(key);
    const metaPath = join(this.cacheDir, `${hash}.json`);
    try {
      const tmpMeta = `${metaPath}.${process.pid}.tmp`;
      writeFileSync(
        tmpMeta,
        JSON.stringify({
          kind: 'miss',
          status: error.status || 404,
          message: error.message || '未找到头像',
          expiresAt,
          savedAt: Date.now(),
        }),
        { mode: 0o600 }
      );
      renameSync(tmpMeta, metaPath);
    } catch {
      // Non-fatal disk cache failure.
    }
  }

  async getAvatar(key, reader, size = 'small', { baseKey = null } = {}) {
    const now = Date.now();
    const cached = this.avatars.get(key);
    if (cached?.expiresAt > now) {
      if (cached.error) throw cached.error;
      return cached.file;
    }
    if (baseKey) {
      this.#loadStatusIndex();
      const baseStatus = this.statusIndex.get(baseKey);
      if (baseStatus?.state === 'miss' && baseStatus.expiresAt > now) {
        const err = new AppError(baseStatus.message || '未找到头像', baseStatus.status || 404);
        this.cacheAvatar(key, { error: err, expiresAt: baseStatus.expiresAt });
        throw err;
      }
    }
    const disk = this.#readDiskCache(key);
    if (disk) {
      this.cacheAvatar(key, disk);
      if (baseKey) {
        this.#recordStatus(
          baseKey,
          disk.error ? 'miss' : 'ok',
          disk.expiresAt,
          disk.error ? { status: disk.error.status || 404, message: disk.error.message } : {}
        );
      }
      if (disk.error) throw disk.error;
      return disk.file;
    }
    if (this.avatarPending.has(key)) return this.avatarPending.get(key);
    if (this.avatarWaiters.length >= 100) throw new AppError('头像正在读取，请稍后重试', 503);
    const pending = this.readAvatarImage(reader, size)
      .then(
        file => {
          const expiresAt = Date.now() + this.positiveTtlMs;
          this.cacheAvatar(key, { file, expiresAt });
          this.#writeDiskPositive(key, file, expiresAt);
          if (baseKey) this.#recordStatus(baseKey, 'ok', expiresAt);
          return file;
        },
        error => {
          const safe =
            error instanceof AppError ? error : new AppError('飞书头像暂时无法读取', 503);
          const isMiss = safe.status === 404;
          const expiresAt = Date.now() + (isMiss ? this.negativeTtlMs : this.transientErrorTtlMs);
          this.cacheAvatar(key, { error: safe, expiresAt });
          if (isMiss) {
            this.#writeDiskNegative(key, safe, expiresAt);
            if (baseKey)
              this.#recordStatus(baseKey, 'miss', expiresAt, {
                status: 404,
                message: safe.message,
              });
          }
          throw safe;
        }
      )
      .finally(() => this.avatarPending.delete(key));
    this.avatarPending.set(key, pending);
    return pending;
  }
  cacheAvatar(key, value) {
    this.avatars.delete(key);
    this.avatars.set(key, value);
    while (this.avatars.size > MAX_MEMORY_ENTRIES)
      this.avatars.delete(this.avatars.keys().next().value);
  }
  async readAvatarImage(reader, size) {
    if (this.avatarActive >= 4) await new Promise(resolve => this.avatarWaiters.push(resolve));
    else this.avatarActive++;
    try {
      const limit = size === 'large' ? 1024 * 1024 : 256 * 1024,
        value = await reader();
      if (
        typeof value?.data !== 'string' ||
        value.data.length > Math.ceil(limit / 3) * 4 ||
        !value.data.length ||
        !/^[A-Za-z0-9+/]*={0,2}$/.test(value.data)
      )
        throw new AppError('头像图片无效', 502);
      const bytes = Buffer.from(value.data, 'base64'),
        mime = bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
          ? 'image/png'
          : bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255]))
            ? 'image/jpeg'
            : ['GIF87a', 'GIF89a'].includes(bytes.subarray(0, 6).toString('ascii'))
              ? 'image/gif'
              : bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
                  bytes.subarray(8, 12).toString('ascii') === 'WEBP'
                ? 'image/webp'
                : null;
      if (
        bytes.length > limit ||
        bytes.toString('base64') !== value.data ||
        !mime ||
        mime !== value.mime
      )
        throw new AppError('头像图片无效', 502);
      return { bytes, mime };
    } finally {
      const next = this.avatarWaiters.shift();
      if (next) next();
      else this.avatarActive--;
    }
  }
}
