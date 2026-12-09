import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const publicDir = join(root, 'public', 'styles');
const failures = [];

// 1. Every page/component CSS file under public/styles/ (except tokens.css) must use design tokens, not raw hex/rgba.
// Also collect all declared CSS custom properties (--*:) across tokens.css and public/styles/*.css,
// and verify every var(--xxx) reference in public/styles/*.css is declared.
const allCssFiles = readdirSync(publicDir)
  .filter(name => name.endsWith('.css'))
  .sort();
const cssFiles = allCssFiles.filter(name => name !== 'tokens.css');
const stripCssComments = text => text.replace(/\/\*[\s\S]*?\*\//g, '');
const declaredCssVars = new Set();

for (const name of allCssFiles) {
  const source = stripCssComments(readFileSync(join(publicDir, name), 'utf8'));
  for (const match of source.matchAll(/(--[A-Za-z0-9_-]+)\s*:/g)) {
    declaredCssVars.add(match[1]);
  }
}

for (const name of allCssFiles) {
  const raw = readFileSync(join(publicDir, name), 'utf8');
  const source = stripCssComments(raw);
  if (name !== 'tokens.css') {
    const hexMatch = source.match(/#[0-9a-f]{3,8}\b/i);
    if (hexMatch) {
      failures.push(`public/styles/${name} 含硬编码色值 ${hexMatch[0]}，请改用 tokens.css 变量`);
    }
    const rgbaMatch = source.match(/\brgba?\s*\(/i);
    if (rgbaMatch) {
      failures.push(
        `public/styles/${name} 含硬编码颜色函数 ${rgbaMatch[0]}，请改用 tokens.css 变量`
      );
    }
  }
  const missingVars = new Set();
  for (const match of source.matchAll(/\bvar\(\s*(--[A-Za-z0-9_-]+)\b/g)) {
    if (!declaredCssVars.has(match[1])) missingVars.add(match[1]);
  }
  for (const varName of missingVars) {
    failures.push(`public/styles/${name} 引用了未定义的 CSS 变量 ${varName}`);
  }
}

// 2. Check that no single non-vendor .mjs file has minified-style extreme lines (> 4000 chars).
const IGNORE_DIRS = new Set(['node_modules', '.git', '.private', 'vendor', 'docs']);
const SKIP_FILES = new Set(['public/ontology/network-view.mjs']);
function walkMjs(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (IGNORE_DIRS.has(entry.name)) continue;
      walkMjs(join(dir, entry.name), out);
    } else if (entry.name.endsWith('.mjs')) {
      out.push(join(dir, entry.name));
    }
  }
  return out;
}

const mjsFiles = [
  ...readdirSync(root)
    .filter(name => name.endsWith('.mjs'))
    .map(name => join(root, name)),
  ...['src', 'public', 'scripts'].flatMap(folder => walkMjs(join(root, folder))),
];

for (const file of mjsFiles) {
  const rel = file.slice(root.length + 1);
  if (SKIP_FILES.has(rel)) continue;
  const lines = readFileSync(file, 'utf8').split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].length > 4000) {
      failures.push(`${rel}:${i + 1} 行宽 ${lines[i].length} 超过 4000 字符，请格式化代码`);
      break;
    }
  }
}

if (failures.length) {
  console.error(`代码健康检查未通过：\n${failures.map(item => `- ${item}`).join('\n')}`);
  process.exitCode = 1;
} else {
  console.log(
    `代码健康检查通过：已核对 ${cssFiles.length} 个 CSS 文件和 ${mjsFiles.length} 个模块`
  );
}
