import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkDesignContract } from './check-design.mjs';
import { browserModuleFile } from '../../src/runtime/browser-modules.mjs';
import { WORKBENCH_STATIC_ASSETS, DATA_STATIC_ASSETS } from '../../src/runtime/static-assets.mjs';
import { CANONICAL_STATUSES, normalizeStatus } from '../../public/core/ui.mjs';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const read = f => readFileSync(new URL('../../' + f, import.meta.url), 'utf8');
const html = read('public/index.html'),
  css = read('public/styles/controls.css'),
  rules = read('AGENTS.md');
for (const file of [
  'core/app.mjs',
  'styles/tokens.css',
  'styles/styles.css',
  'styles/controls.css',
  'styles/agent-run-history.css',
])
  if (!html.includes(file)) throw Error(`页面未引入 ${file}`);
const specification = 'docs/design/workbench-design-system.md';
if (!rules.includes(`](${specification})`)) throw Error('缺少本工程设计规范入口');
read(specification); // The active specification must exist within next.
const designFailures = checkDesignContract();
if (designFailures.length) throw Error(designFailures.join('\n'));
for (const [label, pattern] of [
  ['focus-visible', /focus-visible/],
  ['textarea', /textarea/],
  ['pointer:coarse', /pointer\s*:\s*coarse/],
  ['--nav-height', /--nav-height/],
  ['.primary-link', /\.primary-link\b/],
  ['.secondary-link', /\.secondary-link\b/],
  ['.dialog-close', /\.dialog-close\b/],
]) {
  if (!pattern.test(css)) throw Error(`公共控件缺少 ${label}`);
}
if (/#[0-9a-f]{3,8}\b/i.test(read('public/styles/styles.css')))
  throw Error('页面样式含基础色值，请使用设计变量');
const js = read('public/core/app.mjs');
if (/onclick\s*=|localStorage\.setItem|关于体验原型|个人工作空间/.test(js))
  throw Error('发现旧原型行为或名称');

// Verify shared status normalization maps every legacy and canonical status cleanly into the 9-word set.
const canonicalSet = new Set(CANONICAL_STATUSES);
if (CANONICAL_STATUSES.length !== 9)
  throw Error(`CANONICAL_STATUSES 必须为 9 个统一状态词，当前为 ${CANONICAL_STATUSES.length}`);
for (const [input, expectedLabel] of [
  ['pending', '待触发'],
  ['queued', '排队中'],
  ['等待跟进', '排队中'],
  ['running', '进行中'],
  ['执行中', '进行中'],
  ['采集中', '进行中'],
  ['正在核对', '进行中'],
  ['正在核对原文', '进行中'],
  ['reviewing', '审查中'],
  ['待核对', '审查中'],
  ['completed', '已完成'],
  ['已发布', '已完成'],
  ['已处理', '已完成'],
  ['partial', '部分完成'],
  ['三轮审查结束', '部分完成'],
  ['cancelled', '已取消'],
  ['stopped', '已停止'],
  ['已中断', '已停止'],
  ['执行中断', '已停止'],
  ['已停止跟进', '已停止'],
  ['failed', '失败'],
  ['获取失败', '失败'],
  ['执行失败', '失败'],
]) {
  const result = normalizeStatus(input);
  if (!canonicalSet.has(result.label) || result.label !== expectedLabel) {
    throw Error(`状态归一化错误：${input} -> ${result.label}（应为 ${expectedLabel}）`);
  }
  if (!result.tone || !result.badgeClass) {
    throw Error(`状态归一化缺少 tone 或 badgeClass：${input}`);
  }
}

// Scan all public/**/*.mjs (excluding vendor) for non-existent .button class and dead .show toast mismatch.
function walkPublicMjs(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (entry.name === 'vendor') continue;
      walkPublicMjs(join(dir, entry.name), out);
    } else if (entry.name.endsWith('.mjs')) {
      out.push(join(dir, entry.name));
    }
  }
  return out;
}

const publicMjs = walkPublicMjs(join(root, 'public'));
const buttonClassPattern =
  /(?:class=["'`][^"'`]*(?:^|\s)button(?:\s|$|["'`])|['"`]button\s+(?:primary|secondary|inline-action)['"`])/;
// Temporary pre-merge tolerance for sibling branch public/materials/catalog-ui.mjs (10 legacy sites).
const LEGACY_BUTTON_BUDGET = new Map([['public/materials/catalog-ui.mjs', 10]]);

for (const file of publicMjs) {
  const rel = file.slice(root.length + 1);
  const source = readFileSync(file, 'utf8');
  if (
    rel !== 'public/core/ui.mjs' &&
    /classList\.(?:add|toggle)\(\s*['"]show['"]\s*\)/.test(source) &&
    /toast/i.test(source)
  ) {
    throw Error(`${rel} 使用了无效的 toast .show 类名，请改用 public/core/ui.mjs 的 showToast()`);
  }
  const lines = source.split('\n');
  const buttonHits = [];
  for (let i = 0; i < lines.length; i++) {
    if (buttonClassPattern.test(lines[i])) buttonHits.push(i + 1);
  }
  const allowed = LEGACY_BUTTON_BUDGET.get(rel) || 0;
  if (buttonHits.length > allowed) {
    throw Error(
      `${rel} 使用了不存在的 .button 样式类（行 ${buttonHits.join(', ')}），请改用 .primary-link / .secondary-link / .inline-action`
    );
  }
}

console.log('设计规范入口、设计变量、状态词表和公共控件检查通过');
// Every relative browser-module import must be reachable through the static allowlists.
for (const [label, allowlist] of [
  ['工作台', WORKBENCH_STATIC_ASSETS],
  ['独立资料服务', DATA_STATIC_ASSETS],
]) {
  const staticModules = new Map(
    Object.entries(allowlist)
      .filter(([, [, type]]) => type === 'text/javascript')
      .map(([url, [file]]) => [url, 'public/' + file])
  );
  for (const [url, file] of staticModules) {
    const source = read(file);
    for (const match of source.matchAll(/(?:from\s*|import\s*\(?)['"](\.[^'"]+)['"]/g)) {
      const dependency = new URL(match[1], `http://local.invalid${url}`).pathname;
      if (staticModules.has(dependency)) continue;
      const shared = browserModuleFile(dependency);
      if (!shared) throw Error(`${label}浏览器模块 ${url} 引用了未提供的资源 ${dependency}`);
      staticModules.set(dependency, shared);
    }
  }
}
console.log('浏览器模块的相对依赖均可由静态资源入口读取');
