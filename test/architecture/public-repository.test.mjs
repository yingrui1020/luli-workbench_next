import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { marked } from '../../src/shared/vendor/marked.esm.mjs';
import { documentHeadings, tokenizeMarkdown } from '../../src/shared/markdown-structure.mjs';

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
