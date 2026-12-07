import test from 'node:test';
import assert from 'node:assert/strict';
import { escape, html, raw, toHtml } from '../../public/core/html.mjs';

test('html template auto-escapes untrusted text and attributes while allowing nested fragments', () => {
  const untrusted = '<script>alert("xss")</script> & \'quote\'';
  const nested = html`<p data-x="${untrusted}">${untrusted}</p>`;
  const items = [html`<span>${0}</span>`, false, null, undefined];
  const rendered = toHtml(html`<section>${nested}${items}${raw('<em>ok</em>')}</section>`).replace(
    />\s+</g,
    '><'
  );
  assert.equal(
    rendered,
    `<section><p data-x="${escape(untrusted)}">${escape(untrusted)}</p><span>0</span><em>ok</em></section>`
  );
  assert.doesNotMatch(rendered, /<script>/);
});

test('raw wraps string once and toHtml escapes plain values', () => {
  const fragment = raw('<b>safe</b>');
  assert.equal(raw(fragment), fragment);
  assert.equal(toHtml(fragment), '<b>safe</b>');
  assert.equal(toHtml('<img onerror=1>'), '&lt;img onerror=1&gt;');
});
