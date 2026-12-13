import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const specification = 'docs/design/workbench-design-system.md';
const productRules = 'docs/product/workbench-product-rules.md';
const normalize = value => value.trim().toLowerCase();
const headingId = value =>
  value
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s+/g, '-');
const luminance = hex => {
  const rgb = hex
    .slice(1)
    .match(/../g)
    .map(value => parseInt(value, 16) / 255)
    .map(value => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4));
  return rgb[0] * 0.2126 + rgb[1] * 0.7152 + rgb[2] * 0.0722;
};
const contrast = (a, b) => {
  const values = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (values[0] + 0.05) / (values[1] + 0.05);
};

export function checkDesignContract(root = projectRoot) {
  const failures = [];
  const read = file => {
    try {
      return fs.readFileSync(path.join(root, file), 'utf8');
    } catch {
      failures.push(`缺少设计规范关联文件：${file}`);
      return '';
    }
  };
  const spec = read(specification),
    product = read(productRules);
  for (const file of ['AGENTS.md', 'README.md', 'DESIGN.md']) {
    const content = read(file);
    if (!content.includes(`](${specification})`))
      failures.push(`${file} 必须直接链接通用设计规范。`);
    if (!content.includes(`](${productRules})`))
      failures.push(`${file} 必须链接独立的产品与业务规则。`);
  }
  if (!product.includes('## AI native 产品与实现原则'))
    failures.push('产品规则必须承接 AI native 产品与实现原则。');
  const tokenSource = read('public/styles/tokens.css').match(/:root\s*\{([^}]+)\}/)?.[1] || '';
  const variables = new Map(
    [...tokenSource.matchAll(/(--[\w-]+)\s*:\s*([^;]+);?/g)].map(match => [
      match[1],
      normalize(match[2]),
    ])
  );
  const expectations = new Map();
  for (const line of spec.split('\n').filter(line => line.startsWith('|'))) {
    const cells = line
      .split('|')
      .slice(1, -1)
      .map(cell => cell.trim());
    const variable = cells[2]?.match(/^`(--[\w-]+)`$/)?.[1];
    if (!variable) continue;
    const value = cells[1]?.replaceAll('`', '');
    const validValue = variable.endsWith('-weight')
      ? /^\d+(?:\.\d+)?$/.test(value) && Number(value) >= 1 && Number(value) <= 1000
      : /^(#[\da-f]{6}|\d+(?:\.\d+)?px)$/i.test(value);
    if (!validValue) failures.push(`规范变量 ${variable} 缺少明确的基准值。`);
    if (expectations.has(variable)) failures.push(`规范重复定义 ${variable}。`);
    expectations.set(variable, normalize(value));
    if (variables.get(variable) !== normalize(value))
      failures.push(
        `公共变量 ${variable} 应为 ${value}，当前为 ${variables.get(variable) || '缺失'}。`
      );
  }
  for (const variable of [
    '--surface-page',
    '--primary',
    '--text',
    '--control-height',
    '--control-compact-height',
    '--body-font',
    '--title-font',
    '--reading-font',
    '--reading-line',
    '--reading-width',
    '--sidebar-width',
    '--topbar-height',
  ])
    if (!expectations.has(variable)) failures.push(`规范缺少公共基准 ${variable}。`);
  // Check actual foreground/background pairs, not just the presence of color tokens.
  const pairs = [];
  for (const foreground of [
    '--text',
    '--text-secondary',
    '--text-muted',
    '--primary',
    '--link',
    '--link-hover',
    '--link-pressed',
  ])
    for (const background of [
      '--surface',
      '--surface-page',
      '--surface-secondary',
      '--selection-surface',
    ])
      pairs.push([foreground, background, 4.5]);
  pairs.push(
    ['--surface', '--primary', 4.5],
    ['--selection-text', '--selection-surface', 4.5],
    ['--control-border', '--surface', 3],
    ['--primary', '--surface-page', 3]
  );
  for (const state of ['success', 'warning', 'error'])
    pairs.push([`--${state}`, `--${state}-soft`, 4.5]);
  for (const [foreground, background, min] of pairs) {
    const a = variables.get(foreground),
      b = variables.get(background);
    if (!/^#[\da-f]{6}$/.test(a) || !/^#[\da-f]{6}$/.test(b)) {
      failures.push(`无法验证对比度：${foreground} / ${background}`);
      continue;
    }
    const ratio = contrast(a, b);
    if (ratio < min)
      failures.push(`${foreground} / ${background} 对比度 ${ratio.toFixed(2)}，须达到 ${min}:1。`);
  }
  const pkg = JSON.parse(read('package.json') || '{}');
  for (const script of ['check', 'build'])
    if (!pkg.scripts?.[script]?.includes('scripts/checks/check-design.mjs'))
      failures.push(`npm run ${script} 必须执行设计规范关联检查。`);

  // Verify shared semantic badge classes and canonical 9-word status vocabulary contract.
  const stylesCss = read('public/styles/styles.css');
  for (const cls of [
    '.badge.is-success',
    '.badge.is-warning',
    '.badge.is-error',
    '.badge.is-info',
  ]) {
    if (!stylesCss.includes(cls))
      failures.push(`public/styles/styles.css 缺少全局状态徽标类 ${cls}。`);
  }
  const canonicalStatuses = [
    '待触发',
    '排队中',
    '进行中',
    '审查中',
    '已完成',
    '部分完成',
    '已取消',
    '已停止',
    '失败',
  ];
  const uiSource = read('public/core/ui.mjs');
  for (const term of canonicalStatuses) {
    if (!spec.includes(`\`${term}\``)) failures.push(`设计规范缺少统一状态词：${term}。`);
    if (!uiSource.includes(`'${term}'`))
      failures.push(`public/core/ui.mjs 缺少统一状态词映射：${term}。`);
  }
  return failures;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const failures = checkDesignContract();
  if (failures.length) {
    console.error(failures.join('\n'));
    process.exitCode = 1;
  } else console.log('设计规范检查通过：规则入口、共享变量、示例引用与文字及控件对比度一致。');
}
