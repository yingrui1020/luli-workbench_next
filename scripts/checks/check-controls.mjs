import { readFileSync } from 'node:fs';
import { checkDesignContract } from './check-design.mjs';
import { browserModuleFile } from '../../src/runtime/browser-modules.mjs';
import { WORKBENCH_STATIC_ASSETS, DATA_STATIC_ASSETS } from '../../src/runtime/static-assets.mjs';
const read = f => readFileSync(new URL('../../' + f, import.meta.url), 'utf8');
const html = read('public/index.html'),
  css = read('public/styles/controls.css'),
  tokens = read('public/styles/tokens.css'),
  rules = read('AGENTS.md');
for (const file of [
  'core/app.mjs',
  'styles/tokens.css',
  'styles/styles.css',
  'styles/controls.css',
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
]) {
  if (!pattern.test(css)) throw Error(`公共控件缺少 ${label}`);
}
if (/#[0-9a-f]{3,8}\b/i.test(read('public/styles/styles.css')))
  throw Error('页面样式含基础色值，请使用设计变量');
const js = read('public/core/app.mjs');
if (/onclick\s*=|localStorage\.setItem|关于体验原型|个人工作空间/.test(js))
  throw Error('发现旧原型行为或名称');
console.log('设计规范入口、设计变量和公共控件检查通过');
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
