import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { marked } from '../../src/shared/vendor/marked.esm.mjs';
import { documentHeadings, tokenizeMarkdown } from '../../src/shared/markdown-structure.mjs';
import { checkDesignContract } from '../../scripts/checks/check-design.mjs';

const root = resolve(import.meta.dirname, '../..');

test('published Markdown links resolve to tracked files and headings', () => {
  const files = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' })
    .split('\0')
    .filter(Boolean);
  const published = new Set(files);
  const docs = new Map(
    files
      .filter(file => file.endsWith('.md'))
      .map(file => {
        const body = readFileSync(join(root, file), 'utf8');
        return [file, { body, anchors: new Set(documentHeadings(body).map(h => h.id)) }];
      })
  );
  const broken = [];
  for (const [file, { body }] of docs) {
    marked.walkTokens(tokenizeMarkdown(body), token => {
      if (!['link', 'image'].includes(token.type) || /^(?:[a-z][\w+.-]*:|\/)/i.test(token.href))
        return;
      const url = new URL(token.href, pathToFileURL(join(root, file)));
      const target = relative(root, fileURLToPath(url)).split(sep).join('/');
      const anchor = decodeURIComponent(url.hash.slice(1));
      const exists = published.has(target) || files.some(path => path.startsWith(target + '/'));
      if (!exists || (anchor && docs.has(target) && !docs.get(target).anchors.has(anchor))) {
        broken.push(file + ' → ' + token.href);
      }
    });
  }
  assert.deepEqual(broken, [], '文档中存在无法打开的文件或章节：\n' + broken.join('\n'));
});

function copyDesignFixture(files) {
  const dir = mkdtempSync(join(tmpdir(), 'luli-design-'));
  for (const file of files) {
    mkdirSync(join(dir, dirname(file)), { recursive: true });
    copyFileSync(join(root, file), join(dir, file));
  }
  return dir;
}

test('page typography can vary while small text and invalid colors still fail', () => {
  const scanner = 'scripts/checks/check-code-health.mjs';
  const dir = copyDesignFixture([
    scanner,
    'public/core/app.mjs',
    'public/home/home-workspace.mjs',
    'public/styles/controls.css',
    'public/styles/tokens.css',
  ]);
  mkdirSync(join(dir, 'src'));
  const run = (css, home = '') => {
    writeFileSync(join(dir, 'public/styles/example.css'), css);
    writeFileSync(join(dir, 'public/styles/home-workspace.css'), home);
    return spawnSync(process.execPath, [scanner], { cwd: dir, encoding: 'utf8' });
  };
  const valid = run(`
    h2 { font-size: 18px; font-weight: 700; color: var(--text); }
    strong { font: italic 800 24.5px/32px system-ui; }
    em { font: bold var(--body-font) / 10px system-ui; }
    .reset { font-size: 0px; }
  `);
  assert.equal(valid.status, 0, valid.stderr);
  const small = run('p { font-size: 11.5px } b { font: bold 9px/16px sans-serif }');
  assert.equal(small.status, 1);
  assert.match(small.stderr, /11\.5px/);
  assert.match(small.stderr, /9px/);
  const token = run(':root { --caption-font: 10px; }');
  assert.equal(token.status, 1);
  assert.match(token.stderr, /10px/);
  const home = run('', '.home-kpi-tag { font-size: 11px } .new { font-size: 11px }');
  assert.equal(home.status, 1);
  assert.match(home.stderr, /\.new 11px/);
  assert.doesNotMatch(home.stderr, /home-kpi-tag/);
  const colors = run('p { color: #444; background: var(--missing-example); }');
  assert.equal(colors.status, 1);
  assert.match(colors.stderr, /#444/);
  assert.match(colors.stderr, /--missing-example/);
});

test('new shared type values must match the design guide and keep text contrast', () => {
  const guide = 'docs/design/workbench-design-system.md';
  const tokens = 'public/styles/tokens.css';
  const dir = copyDesignFixture([
    guide,
    tokens,
    'docs/product/workbench-product-rules.md',
    'public/styles/styles.css',
    'public/core/ui.mjs',
    'AGENTS.md',
    'README.md',
    'DESIGN.md',
    'package.json',
  ]);
  writeFileSync(
    join(dir, guide),
    '\n| 标题字号 | 18.5px | `--example-font` |\n| 标题字重 | 700 | `--example-weight` |\n',
    { flag: 'a' }
  );
  const source = readFileSync(join(dir, tokens), 'utf8').replace(
    ':root {',
    ':root { --example-font: 18.5px; --example-weight: 700;'
  );
  writeFileSync(join(dir, tokens), source);
  assert.deepEqual(checkDesignContract(dir), []);
  writeFileSync(
    join(dir, tokens),
    source
      .replace('--example-font: 18.5px', '--example-font: 20px')
      .replace('--example-weight: 700', '--example-weight: 600')
      .replace(/--text: [^;]+;/, '--text: #ffffff;')
  );
  const failures = checkDesignContract(dir).join('\n');
  assert.match(failures, /--example-font/);
  assert.match(failures, /--example-weight/);
  assert.match(failures, /--text \/ --surface 对比度/);
});

test('release check flags production-shaped Lark IDs without printing their value', () => {
  const dir = mkdtempSync(join(tmpdir(), 'luli-hygiene-'));
  const scanner = 'scripts/checks/check-open-source.mjs';
  mkdirSync(join(dir, 'scripts/checks'), { recursive: true });
  copyFileSync(join(root, scanner), join(dir, scanner));
  const fixture = '虚构资料.md';
  const key = 'oc_' + 'a'.repeat(32);
  writeFileSync(join(dir, fixture), key);
  execFileSync('git', ['init', '--quiet'], { cwd: dir });
  execFileSync('git', ['add', '--', fixture], { cwd: dir });
  const run = () => spawnSync(process.execPath, [scanner], { cwd: dir, encoding: 'utf8' });
  const flagged = run();
  assert.equal(flagged.status, 1);
  assert.ok(flagged.stderr.includes(fixture) && !flagged.stderr.includes(key));
  writeFileSync(join(dir, fixture), 'oc_fixture_lantern_chat');
  assert.equal(run().status, 0);
});
