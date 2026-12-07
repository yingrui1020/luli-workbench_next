import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve as absolutePath } from 'node:path';
import { AppError, safeTaskText } from '../../shared/storage-utils.mjs';

export function nativeCheckProbe(codeRoot) {
  return ({ signal, ...input }) =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason);
      const directory = mkdtempSync(join(tmpdir(), 'luli-native-check-'));
      const child = spawn(
        'python3',
        ['-B', absolutePath(codeRoot, 'scripts/collectors/check_registered_source.py')],
        {
          cwd: directory,
          detached: true,
          stdio: ['pipe', 'pipe', 'ignore'],
        }
      );
      const chunks = [];
      let bytes = 0;
      let failure;
      const terminate = () => {
        try {
          if (child.pid) process.kill(-child.pid, 'SIGKILL');
        } catch (error) {
          if (error.code !== 'ESRCH') child.kill('SIGKILL');
        }
      };
      const stop = () => {
        failure = signal.reason;
        terminate();
      };
      signal?.addEventListener('abort', stop, { once: true });
      child.stdout.on('data', chunk => {
        bytes += chunk.length;
        if (failure) return;
        if (bytes > 16 * 1024 * 1024) {
          failure = new AppError('飞书核对结果超出单次读取容量', 413);
          terminate();
        } else chunks.push(chunk);
      });
      child.once('error', () => {
        signal?.removeEventListener('abort', stop);
        reject(new AppError('无法启动飞书核对程序', 503));
      });
      child.once('close', code => {
        signal?.removeEventListener('abort', stop);
        try {
          rmSync(directory, { recursive: true, force: true });
        } catch {
          return reject(new AppError('无法清理飞书核对暂存文件', 500));
        }
        if (failure) return reject(failure);
        try {
          const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (code !== 0 || value.ok !== true)
            return reject(
              new AppError(safeTaskText(value.error || '在线核对未完成'), value.status || 502)
            );
          resolve(value.result);
        } catch {
          reject(new AppError('飞书核对程序未返回有效结果', 502));
        }
      });
      child.stdin.on('error', () => {});
      child.stdin.end(JSON.stringify(input));
    });
}
