import { createHash } from 'node:crypto';

export const sha = value => createHash('sha256').update(value).digest('hex');
export const canonical = value =>
  JSON.stringify(value, (_key, item) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(
          Object.keys(item)
            .sort()
            .map(key => [key, item[key]])
        )
      : item
  );
export const digest = value => sha(typeof value === 'string' ? value : canonical(value));
export const plain = value =>
  String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
export class AppError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export function safeTaskText(value) {
  return String(value || '')
    .replace(/Bearer\s+\S+/gi, 'Bearer [已隐藏]')
    .replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[已隐藏凭证]')
    .replace(/\b(?:ak|sk|abk)-[A-Za-z0-9_-]{12,}/g, '[已隐藏凭证]');
}

export const PUBLIC_LARK_DOMAINS = Object.freeze(['feishu.cn', 'larkoffice.com', 'larksuite.com']);
const LARK_DOMAIN_PATTERN =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

export function defaultLarkTenant() {
  const raw = String(process.env.LULI_LARK_TENANT || 'default')
    .trim()
    .toLowerCase();
  return /^[a-z0-9][a-z0-9_-]{0,63}$/.test(raw) ? raw : 'default';
}

export function larkDomains() {
  const raw = String(process.env.LULI_LARK_DOMAINS || '');
  const extra = raw
    .split(/[,\s]+/)
    .map(item => item.trim().toLowerCase().replace(/^\.+/, ''))
    .filter(item => LARK_DOMAIN_PATTERN.test(item) && !PUBLIC_LARK_DOMAINS.includes(item));
  return [...PUBLIC_LARK_DOMAINS, ...new Set(extra)];
}

export function isLarkHost(hostname) {
  const host = String(hostname || '')
    .trim()
    .toLowerCase();
  return (
    Boolean(host) && larkDomains().some(domain => host === domain || host.endsWith('.' + domain))
  );
}

export function isLarkAppLinkHost(hostname) {
  const host = String(hostname || '')
    .trim()
    .toLowerCase();
  return Boolean(host) && larkDomains().some(domain => host === 'applink.' + domain);
}

export function extractLarkTenant(hostname) {
  const host = String(hostname || '')
    .trim()
    .toLowerCase();
  if (!host || isLarkAppLinkHost(host)) return defaultLarkTenant();
  for (const domain of larkDomains()) {
    if (host === domain) return defaultLarkTenant();
    if (host.endsWith('.' + domain)) {
      const prefix = host.slice(0, -(domain.length + 1));
      const label = prefix.split('.')[0];
      if (label && label !== 'www' && label !== 'applink') return label;
    }
  }
  return defaultLarkTenant();
}

export function applyLarkConfig(local = {}) {
  if (local?.larkTenant && !process.env.LULI_LARK_TENANT)
    process.env.LULI_LARK_TENANT = String(local.larkTenant);
  if (local?.larkDomains && !process.env.LULI_LARK_DOMAINS) {
    const list = Array.isArray(local.larkDomains)
      ? local.larkDomains
      : String(local.larkDomains).split(/[,\s]+/);
    const joined = list
      .map(item => String(item || '').trim())
      .filter(Boolean)
      .join(',');
    if (joined) process.env.LULI_LARK_DOMAINS = joined;
  }
}
