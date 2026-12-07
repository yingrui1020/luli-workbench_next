import test from 'node:test';
import assert from 'node:assert/strict';
import { createHttpRouter } from '../../src/runtime/http-router.mjs';
import { WORKBENCH_STATIC_ASSETS, DATA_STATIC_ASSETS } from '../../src/runtime/static-assets.mjs';

test('http router dispatches registered methods and rejects duplicate routes', async () => {
  const router = createHttpRouter();
  let seen = null;
  router.get('/api/ping', ctx => {
    seen = ctx.url.pathname;
  });
  router.route(['GET', 'POST'], '/api/dual', () => {});
  assert.throws(() => router.get('/api/ping', () => {}), /重复注册路由/);

  const matched = await router.dispatch({
    req: { method: 'GET' },
    url: new URL('http://127.0.0.1/api/ping'),
  });
  assert.equal(matched, true);
  assert.equal(seen, '/api/ping');

  const missed = await router.dispatch({
    req: { method: 'DELETE' },
    url: new URL('http://127.0.0.1/api/ping'),
  });
  assert.equal(missed, false);
});

test('static asset allowlists expose workbench and standalone materials assets consistently', () => {
  assert.deepEqual(WORKBENCH_STATIC_ASSETS['/'], ['index.html', 'text/html']);
  assert.deepEqual(DATA_STATIC_ASSETS['/materials/'], ['materials.html', 'text/html']);
  assert.deepEqual(WORKBENCH_STATIC_ASSETS['/core/html.mjs'], ['core/html.mjs', 'text/javascript']);
  assert.deepEqual(DATA_STATIC_ASSETS['/materials/assets/core/html.mjs'], [
    'core/html.mjs',
    'text/javascript',
  ]);
  assert.equal(Object.hasOwn(DATA_STATIC_ASSETS, '/ontology/workbench.mjs'), false);
});
