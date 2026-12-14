// Only loaded via --import by the isolated UI test. No external traffic.
import { mockFeishu } from './team-feishu.mjs';
const provider = mockFeishu();
const request = globalThis.fetch;
globalThis.fetch = (input, options) => {
  const url = new URL(input.url || input);
  if (url.hostname === '127.0.0.1') return request(input, options);
  if (['open.feishu.cn', 'accounts.feishu.cn'].includes(url.hostname))
    return provider.request(url, options);
  throw Error('验收环境禁止外部请求');
};
