import { AppError, canonical, isLarkHost, sha } from './storage-utils.mjs';

const tokenPattern = /^[a-zA-Z0-9_-]{1,128}$/;
const harmless = new Set([
  'from',
  'from_source',
  'share_from',
  'source',
  'share_token',
  'anchor',
  'block_id',
  'cell',
  'utm_source',
  'utm_medium',
  'utm_campaign',
]);
const kinds = {
  docx: 'docx',
  sheets: 'sheet',
  slides: 'slides',
  base: 'bitable',
  bitable: 'bitable',
  wiki: 'wiki',
};

export function nativeEntry(source) {
  let url;
  try {
    url = new URL(source.originalUrl || source.url);
  } catch {
    return null;
  }
  const parts = url.pathname.match(
    /^\/(docx|sheets|slides|base|bitable|wiki)\/([a-zA-Z0-9_-]{1,128})\/?$/
  );
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.port ||
    !isLarkHost(url.hostname) ||
    !parts
  )
    return null;
  const parameters = [...url.searchParams].filter(
    ([key, value]) =>
      !harmless.has(key) &&
      !(['range', 'sheet_range'].includes(key) && /^[a-z]{1,4}[1-9]\d*$/i.test(value))
  );
  if (source.rosterSheet && !parameters.some(([key]) => key === 'sheet'))
    parameters.push(['sheet', source.rosterSheet]);
  parameters.sort(([a, av], [b, bv]) => a.localeCompare(b) || av.localeCompare(bv));
  const lookup = new URLSearchParams(parameters);
  const sheet = lookup.get('sheet'),
    table = lookup.get('table'),
    view = lookup.get('view');
  let scope = { kind: 'whole' };
  if (parameters.length) {
    if (parameters.length === 1 && sheet && tokenPattern.test(sheet))
      scope = { kind: 'sheet', sheet };
    else if (
      parameters.length === 2 &&
      /^tbl[a-zA-Z0-9]{1,125}$/.test(table || '') &&
      /^vew[a-zA-Z0-9]{1,125}$/.test(view || '')
    )
      scope = { kind: 'view', table, view };
    else scope = { kind: 'unresolved', parameters };
  }
  return { host: url.hostname, kind: kinds[parts[1]], token: parts[2], scope };
}

export function originalDocumentKey(source) {
  const entry = nativeEntry(source);
  return entry && 'feishu:entry:' + sha(canonical(entry));
}

export function verifiedDocument(source, observation) {
  const entry = nativeEntry(source);
  if (
    !entry ||
    !observation ||
    observation.entryIdentity !== source.identity ||
    observation.entryUrl !== (source.originalUrl || source.url) ||
    !Number.isFinite(Date.parse(observation.checkedAt))
  )
    throw new AppError('原入口缺少独立的平台核验依据', 422);
  const { nativeKind, nativeToken, original: meta, node } = observation;
  if (
    !['docx', 'sheet', 'slides', 'bitable'].includes(nativeKind) ||
    !tokenPattern.test(nativeToken || '') ||
    (entry.kind === 'wiki'
      ? node?.obj_type !== nativeKind ||
        node?.obj_token !== nativeToken ||
        !tokenPattern.test(node.node_token || '') ||
        observation.requestNode !== entry.token
      : entry.kind !== nativeKind || entry.token !== nativeToken) ||
    meta?.doc_type !== nativeKind ||
    meta?.doc_token !== nativeToken
  )
    throw new AppError('平台返回的原文与入口不一致', 422);
  const standard = nativeEntry({ url: meta.url });
  if (
    !standard ||
    (standard.kind !== 'wiki' && (standard.kind !== nativeKind || standard.token !== nativeToken))
  )
    throw new AppError('平台未返回可核对的原文链接', 422);
  const scope = entry.scope;
  if (
    scope.kind === 'unresolved' ||
    (nativeKind === 'bitable' && scope.kind !== 'view') ||
    (scope.kind === 'sheet' && (nativeKind !== 'sheet' || observation.sheetId !== scope.sheet)) ||
    (scope.kind === 'view' &&
      (nativeKind !== 'bitable' ||
        observation.tableId !== scope.table ||
        observation.viewId !== scope.view))
  )
    throw new AppError('范围待核实', 422);
  const service = standard.host.endsWith('larksuite.com') ? 'lark' : 'feishu';
  const proof = {
    service,
    nativeKind,
    nativeToken,
    scope,
    entryUrl: observation.entryUrl,
    entryIdentity: source.identity,
    checkedAt: observation.checkedAt,
    canonicalUrl: meta.url,
    original: { doc_type: meta.doc_type, doc_token: meta.doc_token, url: meta.url },
    ...(entry.kind === 'wiki' && {
      requestNode: entry.token,
      node: { node_token: node.node_token, obj_type: node.obj_type, obj_token: node.obj_token },
    }),
    ...(meta.tenant_key && { resourceTenant: String(meta.tenant_key) }),
    ...(observation.tableId && { tableId: observation.tableId, viewId: observation.viewId }),
    ...(observation.sheetId && { sheetId: observation.sheetId }),
  };
  const materialId =
    'mat-' + sha(canonical([service, nativeKind, nativeToken, scope])).slice(0, 40);
  return { materialId, proof };
}
