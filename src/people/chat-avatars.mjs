import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { AppError, defaultLarkTenant } from '../shared/storage-utils.mjs';
import { AvatarImages } from './avatar-images.mjs';
import { chatIdPattern } from '../shared/source-list.mjs';

export class ChatAvatars extends AvatarImages {
  constructor(codeRoot, { store, registry, reader, cacheDir = null } = {}) {
    super({ cacheDir });
    this.codeRoot = codeRoot;
    this.store = store;
    this.registry = registry;
    this.reader = reader;
  }
  async avatar(id, { size = 'small' } = {}) {
    if (!['small', 'large'].includes(size)) throw new AppError('头像尺寸无效');
    const source = this.store.getSource(id);
    if (
      !source ||
      source.kind !== 'chat' ||
      source.tenant !== defaultLarkTenant() ||
      !chatIdPattern.test(source.chatId) ||
      !this.registry.inScope(source.id)
    )
      throw new AppError('群聊不在当前头像读取范围内', 404);
    const input = { chatId: source.chatId, tenant: source.tenant };
    return this.getAvatar(
      JSON.stringify({ ...input, size }),
      () => this.readAvatar(input, size),
      size,
      { baseKey: JSON.stringify(input) }
    );
  }
  async readAvatar(source, size) {
    if (this.reader) return this.reader(source, { size });
    return new Promise((resolve, reject) => {
      const child = execFile(
        'python3',
        [join(this.codeRoot, 'scripts/collectors/chat_avatar.py')],
        {
          cwd: this.codeRoot,
          timeout: 35000,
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
            return reject(new AppError('群头像暂时无法读取', 503));
          }
          if (error || value.error)
            return reject(
              new AppError(
                value.error || '群头像暂时无法读取',
                [404, 502, 503].includes(value.status) ? value.status : 503
              )
            );
          resolve(value);
        }
      );
      child.stdin.end(JSON.stringify({ source, size }));
    });
  }
}
