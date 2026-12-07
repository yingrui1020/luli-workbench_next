import test from 'node:test';
import assert from 'node:assert/strict';
import { wrapNetworkLabel, separateNetworkBoxes } from '../../public/ontology/network-view.mjs';

// Deterministic proportional metrics. Browser checks cover the actual system font.
const measure = text =>
  [...text].reduce(
    (width, char) =>
      width + (/\p{Script=Han}|[（）【】、，]/u.test(char) ? 13 : char === ' ' ? 4 : 7),
    0
  );
const compact = text => text.replace(/\s/gu, '');

test('short mixed-script labels expand to one line instead of splitting acronyms or brackets', () => {
  for (const name of [
    'B 盘（待孵化长青品）',
    'C 盘（待引入长青品）',
    '大促周报值班 POC',
    '大促周报值日 Mentor',
    '黑五网一商播运营',
  ]) {
    const label = wrapNetworkLabel(name, measure, 176);
    assert.deepEqual(label.lines, [name]);
    assert.ok(label.width <= 176);
  }
});
test('long labels balance complete phrases and retain every character', () => {
  const name = 'Holiday Haul 方案、预算与节奏管理',
    label = wrapNetworkLabel(name, measure, 176);
  assert.equal(label.lines.length, 2);
  assert.ok(label.lines.some(line => line.includes('Holiday Haul')));
  assert.equal(compact(label.label), compact(name));
  assert.ok(label.lines.every(line => measure(line) <= 176));
  assert.ok(Math.abs(measure(label.lines[0]) - measure(label.lines[1])) < 60);
});
test('narrow labels never break English words, abbreviations or hyphenated names', () => {
  for (const [name, word] of [
    ['大促周报值日 Mentor', 'Mentor'],
    ['大促周报值班 POC', 'POC'],
    ['GS-Full Service 横向团队', 'GS-Full'],
    ['跨团队 Supercalifragilisticexpialidocious', 'Supercalifragilisticexpialidocious'],
  ]) {
    const label = wrapNetworkLabel(name, measure, 64);
    assert.ok(
      label.lines.some(line => line.includes(word)),
      name
    );
    assert.equal(compact(label.label), compact(name));
    assert.ok(label.width >= measure(word));
  }
});
test('short bracketed qualifiers stay together and punctuation never hangs at a line boundary', () => {
  const label = wrapNetworkLabel('长青品货盘 B 盘（待孵化长青品）', measure, 144);
  assert.ok(label.lines.some(line => line.includes('（待孵化长青品）')));
  const names = [
    '行业（价格、补贴和流量），执行团队',
    '商品运营重点（需核对当期策略、补贴规则和价格适用范围）',
    '运营【当期规则】、复盘「历史参照」与指标（GMV）',
  ];
  for (const name of names)
    for (const maxWidth of [64, 96, 128, 176]) {
      const result = wrapNetworkLabel(name, measure, maxWidth);
      assert.equal(compact(result.label), compact(name));
      for (const line of result.lines) {
        assert.doesNotMatch(line, /^[，。、；：！？,.!?;:）)】\]》」』”’%％]/u);
        assert.doesNotMatch(line, /[（(【\[《「『“‘]$/u);
      }
    }
});
test('wrapping responds to measured font width, and empty labels remain valid', () => {
  const name = 'Holiday Haul 项目统筹';
  const normal = wrapNetworkLabel(name, measure, 176),
    larger = wrapNetworkLabel(name, text => measure(text) * 2, 176);
  assert.equal(normal.lines.length, 1);
  assert.ok(larger.lines.length > 1);
  assert.equal(compact(larger.label), compact(name));
  assert.deepEqual(wrapNetworkLabel('', measure, 176), { label: '', lines: [], width: 0 });
});

test('dense activity neighborhoods separate full label boxes without changing their identity', () => {
  const boxes = Array.from({ length: 45 }, (_, i) => ({
    id: String(i),
    x: Math.cos(i) * 180,
    y: Math.sin(i) * 120,
    width: 176 + (i % 3) * 12,
    height: 60 + (i % 4) * 18,
  }));
  const placed = separateNetworkBoxes(boxes);
  assert.deepEqual(
    placed.map(b => b.id),
    boxes.map(b => b.id)
  );
  for (let i = 0; i < placed.length; i++)
    for (let j = i + 1; j < placed.length; j++) {
      const a = placed[i],
        b = placed[j];
      assert.ok(
        Math.abs(a.x - b.x) >= (a.width + b.width) / 2 + 15.9 ||
          Math.abs(a.y - b.y) >= (a.height + b.height) / 2 + 15.9,
        `${a.id} overlaps ${b.id}`
      );
    }
  assert.deepEqual(separateNetworkBoxes(placed), placed);
});
