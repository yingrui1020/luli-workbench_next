import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import sharp from 'sharp';
import { sourceImageView } from '../../src/shared/source-image-view.mjs';

test('large evidence images fit the visual tool and detail requests use original pixels', async () => {
  const width = 2200,
    height = 520;
  const pixels = randomBytes(width * height * 3);
  const source = await sharp(pixels, { raw: { width, height, channels: 3 } })
    .png()
    .toBuffer();
  const overview = await sourceImageView(source);
  assert.equal(overview.view.mode, 'overview');
  assert.equal(overview.view.sourceWidth, width);
  assert.equal(overview.view.sourceHeight, height);
  assert.ok(overview.bytes.length <= 768 * 1024);
  assert.equal((await sharp(overview.bytes).metadata()).format, 'jpeg');
  const region = { left: 2010, top: 110, width: 80, height: 90 };
  const detail = await sourceImageView(source, { region });
  assert.equal(detail.view.mode, 'region');
  assert.deepEqual(detail.view.region, region);
  assert.deepEqual([detail.view.width, detail.view.height], [80, 90]);
  await assert.rejects(sourceImageView(source, { region: { ...region, left: 2190 } }), /原图像素/);
});

test('small original bytes are preserved and cropped coordinates follow the displayed orientation', async () => {
  const pixels = Buffer.alloc(80 * 40 * 3);
  for (let i = 0; i < 80 * 40; i++) pixels[i * 3 + (i % 80 < 40 ? 0 : 2)] = 250;
  const source = await sharp(pixels, { raw: { width: 80, height: 40, channels: 3 } })
    .jpeg()
    .withMetadata({ orientation: 6 })
    .toBuffer();
  const original = await sourceImageView(source);
  assert.deepEqual(original.bytes, source);
  assert.deepEqual([original.view.sourceWidth, original.view.sourceHeight], [40, 80]);
  const detail = await sourceImageView(source, {
    region: { left: 5, top: 53, width: 20, height: 15 },
  });
  const { channels } = await sharp(detail.bytes).stats();
  assert.ok(channels[2].mean > 220 && channels[0].mean < 20);
  await assert.rejects(sourceImageView(source, { frame: 2 }), /帧/);
  await assert.rejects(sourceImageView(Buffer.from('bad')), /解码/);
});
