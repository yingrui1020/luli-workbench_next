import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

// A configured directory may not exist yet. Resolve links in the existing parent first.
function physicalPath(path) {
  try {
    return realpathSync.native(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink())
      throw Error('数据目录路径含失效的符号链接');
    return join(physicalPath(dirname(path)), basename(path));
  }
}

function contains(parent, child) {
  const path = relative(parent, child);
  return path === '' || (path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path));
}

function enclosingWorkbench(code) {
  // Installed versions can live beneath the development checkout.
  for (let dir = dirname(code); dir !== dirname(dir); dir = dirname(dir)) {
    if (
      existsSync(join(dir, '.git')) &&
      existsSync(join(dir, 'server.mjs')) &&
      existsSync(join(dir, 'data-server.mjs'))
    )
      return dir;
  }
  return code;
}

export function dataDirectory(root, codeRoot) {
  if (typeof root !== 'string' || !root.trim()) throw Error('尚未配置数据目录');
  const path = resolve(root),
    code = resolve(codeRoot);
  if (contains(code, path) || contains(path, code)) throw Error('数据目录须独立于代码目录');
  const physical = physicalPath(path),
    physicalCode = physicalPath(code);
  if (contains(enclosingWorkbench(physicalCode), physical) || contains(physical, physicalCode)) {
    throw Error('数据目录须独立于代码目录');
  }
  return physical;
}
