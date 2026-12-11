import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const publicDir = join(root, 'public', 'styles');
const failures = [];

// 1. Every page/component CSS file under public/styles/ (except tokens.css) must use design tokens, not raw hex/rgba.
// Also check for CSS @import waterfalls, sub-12px font sizes, and undeclared CSS variables.
const allCssFiles = readdirSync(publicDir)
  .filter(name => name.endsWith('.css'))
  .sort();
const cssFiles = allCssFiles.filter(name => name !== 'tokens.css');
const stripCssComments = text => text.replace(/\/\*[\s\S]*?\*\//g, '');
const declaredCssVars = new Set();

// Home page UI overhaul is intentionally deferred; keep home-workspace.css temporarily allowlisted for <12px font sizes.
const SUB_12PX_DEFERRED_ALLOWLIST = new Set(['home-workspace.css']);
// Temporary pre-merge budget for sibling branch relation-canvas.css (2 legacy sites: lines 183 & 265).
const SUB_12PX_LEGACY_BUDGET = new Map([['relation-canvas.css', 2]]);

for (const name of allCssFiles) {
  const source = stripCssComments(readFileSync(join(publicDir, name), 'utf8'));
  for (const match of source.matchAll(/(--[A-Za-z0-9_-]+)\s*:/g)) {
    declaredCssVars.add(match[1]);
  }
}

for (const name of allCssFiles) {
  const raw = readFileSync(join(publicDir, name), 'utf8');
  const source = stripCssComments(raw);
  if (/@import\s+(?:url\(|['"])/i.test(source)) {
    failures.push(`public/styles/${name} 含 CSS @import 串行加载，请改为 HTML <link> 并行引入`);
  }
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
  if (!SUB_12PX_DEFERRED_ALLOWLIST.has(name)) {
    const sub12Hits = [];
    for (const match of source.matchAll(/font-size\s*:\s*([0-9]+(?:\.[0-9]+)?)px\b/gi)) {
      const size = Number(match[1]);
      if (size > 0 && size < 12) sub12Hits.push(`${size}px`);
    }
    for (const match of source.matchAll(
      /\bfont\s*:[^;]*?\b([0-9]+(?:\.[0-9]+)?)px(?:\s*\/|\s)/gi
    )) {
      const size = Number(match[1]);
      if (size > 0 && size < 12) sub12Hits.push(`${size}px`);
    }
    const budget = SUB_12PX_LEGACY_BUDGET.get(name) || 0;
    if (sub12Hits.length > budget) {
      failures.push(
        `public/styles/${name} 含低于 12px 下限的字号（${sub12Hits.join(', ')}），请改用 var(--list-support-font) 或 >= 12px`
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

// 2. Prevent eager static imports of heavy vendor modules (markdown-editor / cytoscape) or all 6 business modules in entry points.
for (const entryRel of ['public/core/app.mjs', 'public/home/home-workspace.mjs']) {
  const entrySource = readFileSync(join(root, entryRel), 'utf8');
  if (
    /^\s*import\s+[^;]*from\s+['"][^'"]*(?:markdown-editor|cytoscape)[^'"]*['"]/m.test(entrySource)
  ) {
    failures.push(`${entryRel} 静态导入了重型编辑器或图形库，请改为按需动态 import()`);
  }
}
const appSource = readFileSync(join(root, 'public/core/app.mjs'), 'utf8');
if (
  /^\s*import\s+[^;]*from\s+['"]\.\.\/(?:home|ontology|projects|materials|people|agents)\//m.test(
    appSource
  )
) {
  failures.push('public/core/app.mjs 静态导入了业务模块，请保持按路由动态 import() 懒加载');
}

// 3. Check that no single non-vendor .mjs file has minified-style extreme lines (> 4000 chars).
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
