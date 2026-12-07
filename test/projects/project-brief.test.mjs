import test from 'node:test';
import assert from 'node:assert/strict';
import { referencedIds, renderReadingMarkdown } from '../../public/core/reading-markdown.mjs';

test('real person links are indexed across formatting and table cells, examples in code stay literal', () => {
  const body =
    '| 人员 | 工作 |\n| --- | --- |\n| **[杜澄](#person/ducheng)** | 盘点 |\n\n[程砚](person:chengyan)\n\n~~~md\n[示例](person:example)\n~~~\n\n*[链接](knowledge:scope)*';
  assert.deepEqual([...referencedIds(body, 'person')], ['ducheng', 'chengyan']);
  const html = renderReadingMarkdown(body, {
    resolvePerson: id => ({ href: '#person/' + id }),
    resolveKnowledge: id => ({ href: '#topic/' + id }),
  });
  assert.match(html, /<strong><a [^>]*href="#person\/ducheng"/);
  assert.match(html, /<em><a [^>]*href="#topic\/scope"/);
  assert.doesNotMatch(html, /href="#person\/example"/);
});
