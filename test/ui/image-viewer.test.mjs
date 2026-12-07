import test from 'node:test';
import assert from 'node:assert/strict';
import { imagePreviewSource } from '../../public/core/image-viewer.mjs';

test('the viewer uses the requested large avatar and otherwise retains the exact loaded source', () => {
  const base = 'http://127.0.0.1:55815/',
    image = { src: base + 'thumbnail.png', currentSrc: base + 'selected-version.png' };
  assert.equal(
    imagePreviewSource(
      image,
      { dataset: { previewSrc: '/materials/api/people/avatar?id=person&size=large' } },
      base
    ),
    base + 'materials/api/people/avatar?id=person&size=large'
  );
  assert.equal(imagePreviewSource(image, null, base), image.currentSrc);
  for (const previewSrc of [
    'https://foreign.example/image.png',
    'javascript:alert(1)',
    'file:///tmp/image.png',
    'data:image/svg+xml,<svg/>',
  ])
    assert.equal(imagePreviewSource(image, { dataset: { previewSrc } }, base), '');
  assert.equal(
    imagePreviewSource({ src: 'data:image/png;base64,iVBORw0KGgo=' }, null, base),
    'data:image/png;base64,iVBORw0KGgo='
  );
});
