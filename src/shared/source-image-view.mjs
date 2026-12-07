import sharp from 'sharp';
import { AppError } from './storage-utils.mjs';

const maxBytes = 768 * 1024;
const maxEdge = 1920;
const formats = { png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' };
const coordinate = { type: 'integer', minimum: 0 };
const length = { type: 'integer', minimum: 1 };
export const imageViewParameters = {
  region: {
    type: 'object',
    properties: { left: coordinate, top: coordinate, width: length, height: length },
    required: ['left', 'top', 'width', 'height'],
    additionalProperties: false,
  },
  frame: length,
};

export async function sourceImageView(bytes, { region, frame } = {}) {
  if (bytes.length > 20 * 1024 * 1024) throw new AppError('原图超过视觉接口的读取上限');
  let metadata;
  try {
    metadata = await sharp(bytes).metadata();
  } catch {
    throw new AppError('归档图片无法解码，请检查原件');
  }
  const mime = formats[metadata.format];
  if (!mime) throw new AppError('归档文件不是支持的图片格式');
  const { width, height } = metadata.autoOrient;
  const frames = metadata.pages ?? 1;
  if (frame !== undefined && (!Number.isSafeInteger(frame) || frame < 1 || frame > frames)) {
    throw new AppError('所选帧超出原图范围');
  }
  if (region !== undefined) {
    const r = region;
    if (
      !r ||
      ![r.left, r.top, r.width, r.height].every(Number.isSafeInteger) ||
      r.left < 0 ||
      r.top < 0 ||
      r.width < 1 ||
      r.height < 1 ||
      r.left + r.width > width ||
      r.top + r.height > height
    ) {
      throw new AppError('请在原图像素范围内选择有效区域');
    }
  }
  const dimensions = { sourceWidth: width, sourceHeight: height, frames };
  if (!region && !frame && bytes.length <= maxBytes && Math.max(width, height) <= maxEdge) {
    return { bytes, mime, view: { ...dimensions, mode: 'original', width, height } };
  }
  const source = sharp(bytes, { page: (frame ?? 1) - 1 }).autoOrient();
  if (region) source.extract(region);
  for (const [edge, quality] of [
    [maxEdge, 88],
    [1440, 80],
    [960, 72],
  ]) {
    const { data, info } = await source
      .clone()
      .resize({ width: edge, height: edge, fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#ffffff' })
      .jpeg({ quality, chromaSubsampling: '4:4:4' })
      .toBuffer({ resolveWithObject: true });
    if (data.length <= maxBytes) {
      const view = {
        ...dimensions,
        mode: region ? 'region' : 'overview',
        frame: frame ?? 1,
        width: info.width,
        height: info.height,
        ...(region ? { region } : {}),
      };
      return { bytes: data, mime: 'image/jpeg', view };
    }
  }
  throw new AppError('这个区域超过显示上限，请分区查看原图');
}

export function agentImageResult(location, image) {
  return {
    success: true,
    contentItems: [
      { type: 'inputText', text: JSON.stringify({ ...location, view: image.view }) },
      {
        type: 'inputImage',
        imageUrl: 'data:' + image.mime + ';base64,' + image.bytes.toString('base64'),
      },
    ],
  };
}
