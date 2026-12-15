import { createHash, randomBytes } from 'node:crypto';
import { AppError } from '../../shared/storage-utils.mjs';

export const randomId = () => randomBytes(32).toString('base64url');
export const digest = value => createHash('sha256').update(value).digest('base64url');
export function requireValue(value, message = '当前账号无权执行此操作', status = 403) {
  if (!value) throw new AppError(message, status);
}
const scopes = [
  'offline_access',
  'search:docs:read',
  'docx:document:readonly',
  'drive:drive.metadata:readonly',
  'wiki:node:read',
  'im:chat:read',
  'im:message.group_msg:get_as_user',
  'minutes:minutes.search:read',
  'minutes:minutes.basic:read',
  'minutes:minutes.artifacts:read',
];
export function teamSettings(local, env = process.env) {
  const c = local.team;
  if (!c || c.enabled === false) return null;
  const config = {
    ...c,
    tenant: local.larkTenant || 'default',
    secret: env.LULI_FEISHU_APP_SECRET,
    key: env.LULI_TEAM_KEY,
  };
  const u = new URL(c.origin);
  requireValue(
    c.enabled === true &&
      u.origin === c.origin &&
      !u.username &&
      !u.password &&
      (u.protocol === 'https:' ||
        (u.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(u.hostname))) &&
      /^cli_[a-zA-Z0-9_-]+$/.test(c.appId) &&
      /^ou_[a-zA-Z0-9_-]+$/.test(c.ownerOpenId) &&
      typeof c.tenantKey === 'string' &&
      c.tenantKey.length &&
      config.secret &&
      /^[a-f0-9]{64}$/i.test(config.key),
    '团队设置不完整，请检查站点、应用、企业、负责人和服务器密钥',
    500
  );
  requireValue(
    (c.guestAccess === undefined || typeof c.guestAccess === 'boolean') &&
      (c.memberOpenIds === undefined ||
        (Array.isArray(c.memberOpenIds) &&
          c.memberOpenIds.every(id => typeof id === 'string' && /^ou_[\w-]+$/.test(id)))),
    '请检查访客开关和团队成员的飞书账号列表',
    500
  );
  return config;
}
export function createFeishu(config, request = fetch) {
  const redirect = config.origin + '/team/callback';
  const account = 'https://accounts.feishu.cn';
  async function remote(url, options = {}, raw = false) {
    try {
      const response = await request(url, {
        ...options,
        signal: options.signal
          ? AbortSignal.any([options.signal, AbortSignal.timeout(18000)])
          : AbortSignal.timeout(18000),
        redirect: 'error',
      });
      if (response.status === 429) throw new AppError('飞书请求较多，请稍后重试', 429);
      if (!response.ok) {
        const failure = await response.json().catch(() => null);
        const expired =
          response.status === 401 || ['invalid_grant', 'invalid_token'].includes(failure?.error);
        throw new AppError(
          expired ? '飞书授权失效，请重新连接' : '飞书连接失败，请检查授权或稍后重试',
          expired ? 401 : 502
        );
      }
      if (raw && !response.headers.get('content-type')?.includes('json'))
        return await response.text();
      const value = await response.json();
      if (value.error || value.code) {
        const invalid =
          ['invalid_grant', 'invalid_token'].includes(value.error) ||
          [99991663, 99991668, 99991671, 99991677].includes(value.code);
        throw new AppError(
          invalid ? '飞书授权失效，请重新连接' : '无法读取飞书内容，请检查应用权限和本人可见范围',
          invalid ? 401 : 403
        );
      }
      return value.data ?? value;
    } catch (e) {
      if (e instanceof AppError) throw e;
      throw new AppError('暂时无法连接飞书，请稍后重试', 502);
    }
  }
  async function tokens(fields) {
    const t = await remote(account + '/oauth/v3/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: config.appId,
        client_secret: config.secret,
        ...fields,
      }),
    });
    requireValue(t.access_token && Number(t.expires_in) > 0, '飞书未返回有效授权，请重新登录', 401);
    return {
      access: t.access_token,
      renew: t.refresh_token || null,
      until: Date.now() + 1000 * t.expires_in,
      renewUntil: Date.now() + 1000 * (t.refresh_token_expires_in || 0),
    };
  }
  function api(access, path, options = {}) {
    const { data, params, raw, signal } = options;
    const url = new URL('https://open.feishu.cn/open-apis/' + path);
    if (params) url.search = new URLSearchParams(params);
    return remote(
      url.href,
      {
        method: data ? 'POST' : 'GET',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + access },
        body: data ? JSON.stringify(data) : undefined,
        signal,
      },
      raw
    );
  }
  return {
    authorize(state, verifier, guest = false) {
      const url = new URL('/open-apis/authen/v1/authorize', account);
      url.search = new URLSearchParams({
        client_id: config.appId,
        response_type: 'code',
        redirect_uri: redirect,
        ...(guest ? {} : { scope: scopes.join(' ') }),
        state,
        code_challenge: digest(verifier),
        code_challenge_method: 'S256',
      });
      return url.href;
    },
    async login(code, verifier) {
      const token = await tokens({
        grant_type: 'authorization_code',
        code,
        code_verifier: verifier,
        redirect_uri: redirect,
      });
      const user = await api(token.access, 'authen/v1/user_info');
      requireValue(
        user.tenant_key === config.tenantKey && /^ou_[\w-]+$/.test(user.open_id),
        '请使用指定企业的飞书账号'
      );
      return { token, openId: user.open_id, name: String(user.name || '飞书用户').slice(0, 128) };
    },
    renew: refresh_token => tokens({ grant_type: 'refresh_token', refresh_token }),
    api,
  };
}
