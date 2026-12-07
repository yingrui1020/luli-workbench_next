import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { AppError, safeTaskText } from '../../shared/storage-utils.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { attachAssetRoot } from './collection-assets.mjs';

// Only the reviewed program runs. Source content never becomes a command or arguments.
export function nativeCollector(codeRoot, { readSnapshot, verifyAsset, assetRoot } = {}) {
  return ({ item, signal }) =>
    new Promise((resolve, reject) => {
      let previous = null;
      if (
        ['document', 'meeting'].includes(item.source.kind) &&
        item.source.snapshotId &&
        readSnapshot
      ) {
        try {
          previous = readSnapshot(item.source.snapshotId);
        } catch {
          // A missing local copy cannot be used to supplement a fresh capture.
        }
      }
      if (previous && verifyAsset) {
        const reusable = row => {
          if (!row.asset) return true;
          try {
            verifyAsset(row.asset);
            return true;
          } catch {
            return false;
          }
        };
        previous = {
          ...previous,
          media: previous.media?.filter(reusable) || [],
          attachments: previous.attachments?.filter(reusable) || [],
        };
      }
      const staging = mkdtempSync(join(tmpdir(), 'luli-native-assets-'));
      const child = spawn(
        'python3',
        [join(codeRoot, 'scripts/collectors/capture_registered_source.py')],
        {
          stdio: ['pipe', 'pipe', 'pipe'],
          detached: true,
        }
      );
      let output = '',
        failure = null;
      const terminate = () => {
        try {
          if (child.pid) process.kill(-child.pid, 'SIGTERM');
        } catch (error) {
          if (error.code !== 'ESRCH') child.kill('SIGTERM');
        }
      };
      const stop = () => {
        failure = new AppError('采集已取消', 409);
        terminate();
      };
      signal?.addEventListener('abort', stop, { once: true });
      const timer = setTimeout(
        () => {
          failure = new AppError('采集超时，已保存的资料仍可使用', 504);
          terminate();
        },
        30 * 60 * 1000
      );
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', chunk => {
        output += chunk;
        if (Buffer.byteLength(output) > 120 * 1024 * 1024) {
          failure = new AppError('采集产物超过单次接收容量', 413);
          terminate();
        }
      });
      child.stderr.resume();
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', stop);
      };
      const discard = () => rmSync(staging, { recursive: true, force: true });
      child.once('error', () => {
        cleanup();
        discard();
        reject(new AppError('无法启动本地飞书采集程序', 503));
      });
      child.once('close', () => {
        cleanup();
        if (failure) {
          discard();
          return reject(failure);
        }
        try {
          const value = JSON.parse(output);
          if (!value.ok) throw new AppError(safeTaskText(value.error || '采集未完成'), 502);
          resolve(attachAssetRoot(value.result, staging));
        } catch (error) {
          discard();
          reject(
            error instanceof SyntaxError ? new AppError('本地采集未返回完整结果', 502) : error
          );
        }
      });
      child.stdin.on('error', () => {});
      child.stdin.end(
        JSON.stringify({
          ...item,
          captureIdentityContext: true,
          assetStagingRoot: staging,
          assetSourceRoot: assetRoot,
          ...(previous
            ? {
                previousSnapshot: previous,
                ...(item.mode === 'repair' ? { repairSnapshot: previous } : {}),
              }
            : {}),
        })
      );
      if (signal?.aborted) stop();
    });
}
