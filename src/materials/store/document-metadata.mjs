import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { AppError } from '../../shared/storage-utils.mjs';
export function checkDocument(codeRoot, source, { signal, includeReferences = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      'python3',
      [
        join(codeRoot, 'scripts/collectors/document_metadata.py'),
        ...(includeReferences ? ['--references'] : []),
      ],
      { cwd: codeRoot, timeout: 120000, maxBuffer: 1024 * 1024, signal },
      (error, stdout) => {
        let value;
        try {
          value = JSON.parse(stdout);
        } catch {
          return reject(new AppError('在线版本检查没有返回有效结果', 502));
        }
        if (error || !value.ok)
          return reject(new AppError(value.error || '在线版本检查未完成', 502));
        resolve(value.result);
      }
    );
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(source));
  });
}
