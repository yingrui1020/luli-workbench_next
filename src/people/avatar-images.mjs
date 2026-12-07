import { AppError } from '../shared/storage-utils.mjs';

/** Bounded image cache shared by person and group avatars. */
export class AvatarImages {
  constructor() {
    this.avatars = new Map();
    this.avatarPending = new Map();
    this.avatarActive = 0;
    this.avatarWaiters = [];
  }
  async getAvatar(key, reader, size = 'small') {
    const cached = this.avatars.get(key);
    if (cached?.expiresAt > Date.now()) {
      if (cached.error) throw cached.error;
      return cached.file;
    }
    if (this.avatarPending.has(key)) return this.avatarPending.get(key);
    if (this.avatarWaiters.length >= 100) throw new AppError('头像正在读取，请稍后重试', 503);
    const pending = this.readAvatarImage(reader, size)
      .then(
        file => {
          this.cacheAvatar(key, { file, expiresAt: Date.now() + 15 * 60000 });
          return file;
        },
        error => {
          const safe =
            error instanceof AppError ? error : new AppError('飞书头像暂时无法读取', 503);
          this.cacheAvatar(key, { error: safe, expiresAt: Date.now() + 60000 });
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
    while (this.avatars.size > 100) this.avatars.delete(this.avatars.keys().next().value);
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
