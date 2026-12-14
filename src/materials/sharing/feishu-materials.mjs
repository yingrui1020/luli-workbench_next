import { AppError } from '../../shared/storage-utils.mjs';
import { identifySource } from '../store/source-registry.mjs';
import { readDocumentBinding } from '../store/source-preview.mjs';
import { requireValue } from './feishu.mjs';

export const kinds = ['document', 'chat', 'meeting'];
export const since15 = now =>
  Math.floor((now + 8 * 3600000) / 86400000) * 86400000 - 8 * 3600000 - 14 * 86400000;
const seconds = ms => String(Math.floor(ms / 1000));
const iso = ms => new Date(ms).toISOString();
const utc = value => Number(value) * (Number(value) < 1e11 ? 1000 : 1);
function parsed(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
function clean(text) {
  return String(text || '')
    .replace(/<[^>]+>/g, '')
    .trim()
    .slice(0, 240);
}
function choice(type, item, start, now) {
  let title, url, updated;
  if (type === 'document') {
    const m = item.result_meta;
    if (!m?.url || !/^https:\/\/[^/]+\/(?:docx|wiki)\/[\w-]+(?:[?#].*)?$/.test(m.url)) return;
    url = m.url.split(/[?#]/)[0];
    updated = utc(m.update_time);
    title = clean(item.title_highlighted);
  } else if (type === 'meeting') {
    if (!/^[\w-]{6,128}$/.test(item.token || '')) return;
    const display = parsed(item.display_info) || {};
    title = clean(
      display.title ||
        display.topic ||
        item.title ||
        item.meta_data?.title ||
        (!parsed(item.display_info) && item.display_info)
    );
    updated = utc(display.create_time || item.create_time);
    url = 'https://www.feishu.cn/minutes/' + item.token;
  } else {
    if (
      !/^oc_[\w-]+$/.test(item.chat_id) ||
      item.chat_status === 'dissolved' ||
      item.chat_mode === 'p2p'
    )
      return;
    title = clean(item.name);
    url = item.chat_id;
  }
  if (updated && (updated < start || updated > now)) return;
  const source = identifySource(url);
  if (source.kind !== type) return;
  return {
    id: source.id,
    type,
    url: source.originalUrl || source.url,
    title:
      title ||
      { meeting: '会议妙记', document: '飞书文档', chat: '群聊' }[type] +
        ' · ' +
        source.id.slice(-6),
    updated: updated ? iso(updated) : null,
  };
}
// Fetch list metadata only. The chats API orders groups by activity but exposes
// no last-message timestamp. Never inspect an unselected conversation to infer it.
export async function candidates(api, type, now, page) {
  requireValue(kinds.includes(type));
  const start = since15(now),
    next = page ? { page_token: page } : {};
  let data;
  if (type === 'document') {
    const filter = { update_time: { start_time: seconds(start), end_time: seconds(now) } };
    data = await api('search/v2/doc_wiki/search', {
      data: { query: '', page_size: 20, ...next, doc_filter: filter, wiki_filter: filter },
    });
  } else if (type === 'meeting') {
    data = await api('minutes/v1/minutes/search', {
      params: { page_size: 30, ...next },
      data: { filter: { create_time: { start_time: iso(start), end_time: iso(now) } } },
    });
  } else {
    data = await api('im/v1/chats', {
      params: { page_size: 100, sort_type: 'ByActiveTimeDesc', ...next },
    });
  }
  const rows = data.items || data.res_units;
  requireValue(Array.isArray(rows), '飞书列表暂不可用', 502);
  const items = [];
  for (const row of rows) {
    try {
      const value = choice(type, row, start, now);
      if (value) items.push(value);
    } catch {
      /* unsupported URL or unknown resource */
    }
  }
  return { items, more: data.has_more ? data.page_token : null };
}
export function documentProof(source, api, signal) {
  return readDocumentBinding(source, {
    signal,
    includeRevision: true,
    run: args => {
      if (args[0] === 'wiki')
        return api('wiki/v2/spaces/get_node', { params: { token: args.at(-1) }, signal });
      if (args[0] === 'drive')
        return api('drive/v1/metas/batch_query', { data: JSON.parse(args.at(-1)), signal });
      if (args[0] === 'api' && args[1] === 'GET' && args[2].startsWith('/open-apis/docx/'))
        return api(args[2].slice('/open-apis/'.length), {
          signal,
          params: args[3] ? JSON.parse(args[4]) : undefined,
        });
      throw new AppError('目前仅支持飞书文档和指向文档的知识库页面', 422);
    },
  });
}
async function messages(api, source, range, signal) {
  const blocks = [],
    ids = new Set(),
    pages = new Set();
  let cursor = '';
  do {
    const params = {
      container_id_type: 'chat',
      container_id: source.chatId,
      start_time: seconds(Date.parse(range.from)),
      end_time: String(Math.ceil(Date.parse(range.to) / 1000)),
      sort_type: 'ByCreateTimeAsc',
      page_size: 50,
      ...(cursor && { page_token: cursor }),
    };
    const result = await api('im/v1/messages', { params, signal });
    requireValue(Array.isArray(result.items), '群消息读取不完整', 502);
    for (const row of result.items) {
      const ms = utc(row.create_time);
      if (
        ms < Date.parse(range.from) ||
        ms >= Date.parse(range.to) ||
        row.deleted ||
        ids.has(row.message_id)
      )
        continue;
      requireValue(
        row.message_id && (!row.chat_id || row.chat_id === source.chatId) && Number.isFinite(ms),
        '群消息来源或时间无法核对',
        409
      );
      const body = parsed(row.body?.content);
      ids.add(row.message_id);
      blocks.push({
        id: row.message_id,
        type: 'message',
        messageId: row.message_id,
        createdAt: iso(ms),
        senderId: row.sender?.id,
        text:
          typeof body?.text === 'string'
            ? body.text
            : row.body?.content || '[' + row.msg_type + ']',
        revision: row.update_time || row.create_time,
      });
    }
    if (!result.has_more) break;
    cursor = result.page_token;
    requireValue(
      cursor && !pages.has(cursor) && pages.size < 1000,
      '群消息分页未完成，稍后重试',
      502
    );
    pages.add(cursor);
  } while (cursor);
  return blocks;
}
export async function captureShared({ item, signal }, grant, api) {
  const source = item.source;
  const meta = { id: item.sourceId, title: source.title, coverage: { complete: true } };
  let blocks, coverageWindow;
  if (source.kind === 'document') {
    const doc = source.expectedNative;
    requireValue(doc?.nativeKind === 'docx', '仅支持飞书新版文档', 422);
    const path = 'docx/v1/documents/' + doc.nativeToken;
    const before = (await api(path, { signal })).document;
    const result = await api(path + '/raw_content', { signal });
    const after = (await api(path, { signal })).document;
    requireValue(
      before?.revision_id != null &&
        after?.revision_id === before.revision_id &&
        before.document_id === doc.nativeToken &&
        after.document_id === doc.nativeToken,
      '文档已变动，请重新同步',
      409
    );
    requireValue(result.content?.trim(), '文档没有可读取的文字', 422);
    Object.assign(meta, {
      title: after.title || source.title,
      nativeDocumentId: doc.nativeToken,
      nativeKind: 'docx',
      revision: before.revision_id,
    });
    blocks = result.content
      .split(/\r?\n/)
      .map((text, i) => ({ id: 'line-' + i, type: 'paragraph', text }))
      .filter(b => b.text.trim());
  } else if (source.kind === 'meeting') {
    const path = 'minutes/v1/minutes/' + source.minuteToken;
    const info = (await api(path, { signal })).minute;
    requireValue(info?.token === source.minuteToken, '无法核对会议妙记', 409);
    meta.title = info.title || meta.title;
    const data = await api(path + '/artifacts', { signal });
    const transcript = data.transcript;
    const rows = Array.isArray(transcript)
      ? transcript
      : transcript?.paragraphs ||
        String(transcript?.content || (typeof transcript === 'string' ? transcript : '')).split(
          /\r?\n/
        );
    blocks = rows
      .map((row, i) => ({
        id: 'transcript-' + i,
        type: 'transcript',
        text: typeof row === 'string' ? row : row.text || row.content,
        speaker: row.speaker_name || '',
      }))
      .filter(b => b.text?.trim());
    requireValue(blocks.length, '会议文字稿尚不可用，请稍后重试', 422);
  } else {
    requireValue(
      item.range && Date.parse(item.range.from) >= grant.since,
      '群消息范围超出共享授权',
      403
    );
    blocks = await messages(api, source, item.range, signal);
    coverageWindow = {
      ...item.range,
      complete: true,
      evidence: '已核对群编号、消息时间和最后一页',
    };
  }
  return {
    grantId: grant.id,
    identity: source.identity,
    normalized: { source: meta, blocks, media: [], people: [] },
    ...(coverageWindow && { coverageWindow }),
  };
}
