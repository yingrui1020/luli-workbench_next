import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { AppError } from '../shared/storage-utils.mjs';
import { AvatarImages } from './avatar-images.mjs';

export class ContactDirectory extends AvatarImages {
  constructor(codeRoot, { reader, avatarReader } = {}) {
    super();
    this.codeRoot = codeRoot;
    this.reader = reader;
    this.avatarReader = avatarReader;
    this.candidates = new Map();
  }
  async search(query) {
    if (typeof query !== 'string' || !query.trim() || [...query].length > 50)
      throw new AppError('请填写 1 至 50 字的姓名或邮箱');
    const result = this.reader
      ? await this.reader(query)
      : await new Promise((resolve, reject) => {
          const child = execFile(
            'python3',
            [join(this.codeRoot, 'scripts/collectors/contact_directory.py')],
            {
              cwd: this.codeRoot,
              timeout: 60000,
              maxBuffer: 2 * 1024 * 1024,
              env: {
                ...process.env,
                LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1',
                LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1',
              },
            },
            (error, stdout) => {
              let value;
              try {
                value = JSON.parse(stdout);
              } catch {
                return reject(new AppError('通讯录暂时无法读取，请稍后重试', 503));
              }
              if (error || value.error)
                return reject(new AppError(value.error || '通讯录读取未完成', 503));
              resolve(value);
            }
          );
          child.stdin.end(JSON.stringify({ query }));
        });
    const at = Date.now();
    for (const [key, value] of this.candidates)
      if (value.expiresAt <= at) this.candidates.delete(key);
    return {
      hasMore: result.hasMore,
      items: result.items.map(item => {
        const selectionId = randomUUID();
        this.candidates.set(selectionId, { account: item.account, expiresAt: at + 30 * 60000 });
        return { ...item, selectionId };
      }),
    };
  }
  resolve(keys) {
    if (!Array.isArray(keys) || keys.length > 20) throw new AppError('账号选择无效');
    return keys.map(key => {
      const value = this.candidates.get(key);
      if (!value || value.expiresAt <= Date.now())
        throw new AppError('通讯录候选已过期，请重新搜索并选择', 409);
      return value.account;
    });
  }
  async avatar(accounts, { size = 'small' } = {}) {
    if (!['small', 'large'].includes(size)) throw new AppError('头像尺寸无效');
    if (
      !Array.isArray(accounts) ||
      !accounts.length ||
      accounts.length > 20 ||
      accounts.some(
        value =>
          !value ||
          ['provider', 'tenant', 'scope', 'openId'].some(
            key => typeof value[key] !== 'string' || !value[key] || value[key].length > 200
          )
      )
    )
      throw new AppError('没有可读取头像的飞书账号', 404);
    const scoped = accounts.map(({ provider, tenant, scope, openId }) => ({
      provider,
      tenant,
      scope,
      openId,
    }));
    return this.getAvatar(
      JSON.stringify({ accounts: scoped, size }),
      () => this.readAvatar(scoped, size),
      size
    );
  }
  async readAvatar(accounts, size) {
    return this.avatarReader
      ? await this.avatarReader(accounts, { size })
      : await new Promise((resolve, reject) => {
          const child = execFile(
            'python3',
            [join(this.codeRoot, 'scripts/collectors/contact_avatar.py')],
            {
              cwd: this.codeRoot,
              timeout: 55000,
              maxBuffer: 2 * 1024 * 1024,
              env: {
                ...process.env,
                LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1',
                LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1',
              },
            },
            (error, stdout) => {
              let result;
              try {
                result = JSON.parse(stdout);
              } catch {
                return reject(new AppError('飞书头像暂时无法读取', 503));
              }
              if (error || result.error)
                return reject(
                  new AppError(
                    result.error || '飞书头像暂时无法读取',
                    [404, 502, 503].includes(result.status) ? result.status : 503
                  )
                );
              resolve(result);
            }
          );
          child.stdin.end(JSON.stringify({ accounts, size }));
        });
  }
}
