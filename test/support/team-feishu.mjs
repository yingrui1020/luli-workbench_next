import { randomBytes } from 'node:crypto';
export const fixtureConfig = () => ({
  key: randomBytes(32).toString('hex'),
  tenant: 'example',
  appId: 'cli_demo',
  ownerOpenId: 'ou_owner',
  tenantKey: 'example',
  origin: 'http://127.0.0.1:55555',
  secret: 'simulated',
});
export function mockFeishu() {
  const calls = [];
  const state = { calls, renewed: 0, revision: 1 };
  state.request = async (url, opts) => {
    const u = new URL(url),
      path = u.pathname.replace('/open-apis/', '');
    const actor = opts.headers.Authorization?.split(' ').at(-1);
    const data =
      opts.body instanceof URLSearchParams
        ? Object.fromEntries(opts.body)
        : JSON.parse(opts.body || '{}');
    if (path === '/oauth/v3/token') {
      if (data.refresh_token && state.expired)
        return Response.json({ error: 'invalid_grant' }, { status: 400 });
      if (data.refresh_token) state.renewed++;
      return Response.json({
        access_token: data.code || 'short',
        expires_in: data.code === 'short' ? 2 : 7200,
        refresh_token: 'simulated',
        refresh_token_expires_in: 7200,
      });
    }
    calls.push({ path, actor });
    const good = data => Response.json({ code: 0, data });
    const doc = 'demoDocumentAlpha',
      urlDoc = 'https://example.feishu.cn/docx/' + doc;
    const ts = Date.now() - 3600000;
    if (path === 'authen/v1/user_info')
      return good({
        name: actor === 'owner' ? '负责人甲' : '成员甲',
        tenant_key: actor === 'foreign' ? 'other' : 'example',
        open_id: 'ou_' + actor,
      });
    if (path === 'search/v2/doc_wiki/search')
      return good({
        res_units: [
          {
            title_highlighted: '演示文档',
            result_meta: { url: urlDoc, update_time: Math.floor(ts / 1000) },
          },
        ],
      });
    if (path === 'im/v1/chats')
      return good({ items: [{ chat_id: 'oc_demoChat', name: '演示群聊' }] });
    if (path === 'minutes/v1/minutes/search')
      return good({ items: [{ token: 'exampleMinute', display_info: '测试会议' }] });
    if (path === 'im/v1/messages')
      return good({
        items: [
          {
            message_id: 'om_demo',
            create_time: String(ts),
            body: { content: JSON.stringify({ text: '仅用作群消息联调' }) },
          },
        ],
      });
    if (path === 'minutes/v1/minutes/exampleMinute')
      return good({ minute: { token: 'exampleMinute', title: '测试会议' } });
    if (path.endsWith('/artifacts')) return good({ transcript: '主持人讨论集合时间。' });
    if (path === 'drive/v1/metas/batch_query')
      return good({ metas: [{ doc_token: doc, doc_type: 'docx', url: urlDoc }] });
    if (path.endsWith('/blocks')) return good({ items: [] });
    if (path.endsWith('/raw_content')) return good({ content: '集合安排 ' + state.revision });
    if (path === 'docx/v1/documents/' + doc)
      return good({
        document: { title: '演示文档', revision_id: state.revision, document_id: doc },
      });
    throw Error('Unhandled path ' + path);
  };
  return state;
}
