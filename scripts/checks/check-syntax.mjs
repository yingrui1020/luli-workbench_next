import { readdirSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const IGNORE_DIRS = new Set(['node_modules', '.git', '.private', 'vendor', 'docs']);

function collectMjs(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (IGNORE_DIRS.has(entry.name)) continue;
      collectMjs(join(dir, entry.name), out);
    } else if (entry.name.endsWith('.mjs')) {
      out.push(join(dir, entry.name));
    }
  }
  return out;
}

const files = [
  ...readdirSync(root)
    .filter(name => name.endsWith('.mjs') && statSync(join(root, name)).isFile())
    .map(name => join(root, name)),
  ...['src', 'public', 'scripts', 'test'].flatMap(folder => collectMjs(join(root, folder))),
].sort();

const failures = [];
for (const file of files) {
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: ['ignore', 'ignore', 'pipe'] });
  } catch (error) {
    failures.push(`${relative(root, file)}:\n${String(error.stderr || error.message).trim()}`);
  }
}

if (failures.length) {
  console.error(`语法检查失败（${failures.length}/${files.length}）：\n${failures.join('\n\n')}`);
  process.exitCode = 1;
} else {
  console.log(`语法检查通过：共检查 ${files.length} 个 .mjs 模块`);
}
