import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { AppError } from '../../shared/storage-utils.mjs';
import { nativeEntry, verifiedDocument } from '../../shared/material-identity.mjs';
import { identifySource } from './source-registry.mjs';
import { sourceTitleText as readableTitle } from '../../shared/source-list.mjs';

const labelFor = kind =>
  ({ chat: '群名称', document: '文档标题', meeting: '会议标题' })[kind] || '资料标题';
const unavailable = label => `${label}读取失败，请检查飞书登录状态和访问权限后重试`;
const timedOut = label => `${label}查询超时，可重试获取`;
const rateLimited = label => `飞书接口限流，${label}暂时无法读取，请稍后重试`;
const DEFAULT_METADATA_RETRY_DELAYS = [1500, 4000];

function parseCliJson(primary, fallback) {
  for (const raw of [primary, fallback]) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    try {
      return JSON.parse(raw);
    } catch {
      const start = raw.indexOf('{');
      if (start >= 0) {
        try {
          return JSON.parse(raw.slice(start));
        } catch {}
      }
    }
  }
  return null;
}

function classifyMetadataFailure(error, value, label) {
  const code = String(value?.error?.code ?? value?.code ?? '');
  const clue = [
    value?.error?.type,
    value?.error?.subtype,
    value?.error?.message,
    value?.msg,
    error?.code,
    error?.message,
  ]
    .filter(Boolean)
    .join(' ');
  const isRateLimit =
    code === '429' ||
    code === '99991400' ||
    /rate[_ -]?limit|too many requests|frequency|限流|频率/i.test(clue);
  const isPermission = /permission|forbidden|scope|denied|权限|not.*member/i.test(clue);
  const isAuth = /auth|login|token|登录/i.test(clue);
  const isServerOrNetwork =
    /^(?:500|502|503|504)$/.test(code) ||
    /server_error|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|socket hang up|network|temporarily unavailable/i.test(
      clue
    );
  const reason = error?.killed
    ? timedOut(label)
    : isRateLimit
      ? rateLimited(label)
      : isPermission
        ? `当前飞书账号无法读取${label}，请检查访问权限`
        : isAuth
          ? '飞书登录已失效，请重新登录后重试'
          : unavailable(label);
  const retryable = Boolean(
    !isPermission && !isAuth && (error?.killed || isRateLimit || isServerOrNetwork || !value)
  );
  return { reason, retryable };
}

function sleepAbortable(ms, signal) {
  if (signal?.aborted) return Promise.reject(new AppError('采集已取消', 409));
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new AppError('采集已取消', 409));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function execMetadataOnce(args, { timeout, label, signal }) {
  const binary =
    process.env.LULI_LARK_BIN ||
    (existsSync('/opt/homebrew/bin/lark-cli') ? '/opt/homebrew/bin/lark-cli' : 'lark-cli');
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new AppError('采集已取消', 409));
    const child = execFile(
      binary,
      ['--as', 'user', ...args, '--format', 'json'],
      {
        timeout,
        maxBuffer: 1024 * 1024,
        env: {
          ...process.env,
          LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1',
          LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1',
        },
      },
      (error, stdout, stderr) => {
        signal?.removeEventListener('abort', onAbort);
        if (signal?.aborted) return reject(new AppError('采集已取消', 409));
        const value = parseCliJson(error ? stderr : stdout, error ? stdout : stderr);
        if (
          error ||
          !(
            (value?.ok === true && (!value.identity || value.identity === 'user')) ||
            (value?.code === 0 && value?.data)
          )
        ) {
          const { reason, retryable } = classifyMetadataFailure(error, value, label);
          const failure = new AppError(reason, 502);
          failure.retryable = retryable;
          return reject(failure);
        }
        resolve(value.data);
      }
    );
    const onAbort = () => {
      try {
        child.kill('SIGTERM');
      } catch {}
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

// Only fixed metadata commands use this runner; source content never becomes a command.
export async function runMetadata(
  args,
  {
    timeout,
    label,
    signal,
    retryDelays = DEFAULT_METADATA_RETRY_DELAYS,
    execOnce = execMetadataOnce,
  }
) {
  let attempt = 0;
  while (true) {
    try {
      return await execOnce(args, { timeout, label, signal });
    } catch (error) {
      if (signal?.aborted || !error?.retryable || attempt >= retryDelays.length) throw error;
      await sleepAbortable(retryDelays[attempt], signal);
      attempt += 1;
    }
  }
}

export async function readDocumentBinding(
  source,
  { timeout = 20000, run = runMetadata, includeRevision = false, signal } = {}
) {
  const entry = nativeEntry(source);
  if (!entry || entry.scope.kind === 'unresolved') throw new AppError('范围待核实', 422);
  const options = { timeout, label: '文档元数据', ...(signal && { signal }) };
  let nativeToken = entry.token,
    nativeKind = entry.kind,
    node;
  if (entry.kind === 'wiki') {
    const resolved = await run(['wiki', 'spaces', 'get_node', '--token', entry.token], options);
    node = resolved?.node;
    nativeToken = node?.obj_token;
    nativeKind = node?.obj_type;
  }
  if (
    !['docx', 'sheet', 'slides', 'bitable'].includes(nativeKind) ||
    !/^[a-zA-Z0-9_-]{1,128}$/.test(nativeToken || '')
  )
    throw new AppError('知识库未返回可核实的原文', 422);
  const data = await run(
    [
      'drive',
      'metas',
      'batch_query',
      '--data',
      JSON.stringify({
        request_docs: [{ doc_token: nativeToken, doc_type: nativeKind }],
        with_url: true,
      }),
    ],
    options
  );
  const original = data?.metas?.length === 1 && data.metas[0];
  const observation = {
    entryIdentity: source.identity,
    entryUrl: source.originalUrl || source.url,
    nativeKind,
    nativeToken,
    original,
    checkedAt: new Date().toISOString(),
    ...(node && { requestNode: entry.token, node }),
  };
  if (entry.scope.kind === 'sheet' && nativeKind === 'sheet') {
    const book = await run(
      ['sheets', '+workbook-info', '--spreadsheet-token', nativeToken],
      options
    );
    if (book?.sheets?.some(row => row.sheet_id === entry.scope.sheet))
      observation.sheetId = entry.scope.sheet;
  } else if (entry.scope.kind === 'view' && nativeKind === 'bitable') {
    const { table, view } = entry.scope;
    const result = await run(
      ['base', '+table-get', '--base-token', nativeToken, '--table-id', table],
      options
    );
    if (result?.table?.id === table && result?.views?.some(row => row.id === view)) {
      observation.tableId = table;
      observation.viewId = view;
    }
  }
  if (includeRevision && nativeKind === 'docx') {
    const record = await run(
      ['api', 'GET', '/open-apis/docx/v1/documents/' + nativeToken],
      options
    );
    if (record?.document?.document_id !== nativeToken)
      throw new AppError('无法独立核对所需的原文读取资格', 403);
    const blocks = await run(
      [
        'api',
        'GET',
        '/open-apis/docx/v1/documents/' + nativeToken + '/blocks',
        '--params',
        JSON.stringify({ page_size: 1, document_revision_id: -1 }),
      ],
      options
    );
    if (!Array.isArray(blocks?.items)) throw new AppError('无法独立核对正文的读取资格', 403);
    observation.readableParts = ['body'];
    observation.revision = record.document.revision_id;
    observation.documentId = record.document.document_id;
  }
  verifiedDocument(source, observation);
  return observation;
}

// Metadata requests never fetch document bodies, messages, records or recordings.
export async function readSourceTitle(source, { timeout = 8000, run = runMetadata } = {}) {
  const parsed = identifySource(source.url),
    label = labelFor(parsed.kind),
    options = { timeout, label };
  const [format, token] = new URL(parsed.url).pathname.split('/').filter(Boolean);
  const mismatch = () => {
    throw new AppError(`${label}查询结果与所填来源不一致，请核对链接后重试`, 502);
  };
  let name;
  if (parsed.bitable) {
    const { baseToken, tableId, viewId } = parsed.bitable;
    const args = ['--base-token', baseToken];
    const [baseResult, tableResult] = await Promise.all([
      run(['base', '+base-get', ...args], options),
      run(['base', '+table-get', ...args, '--table-id', tableId], options),
    ]);
    const base = baseResult?.base,
      table = tableResult?.table,
      view = tableResult?.views?.find(row => row.id === viewId);
    if (base?.base_token !== baseToken || table?.id !== tableId || !view) mismatch();
    if ([base.name, table.name, view.name].every(readableTitle))
      name = [base.name, table.name, view.name].join(' · ');
  } else if (parsed.kind === 'chat')
    name = (await run(['im', 'chats', 'get', '--chat-id', parsed.chatId], options))?.name;
  else if (parsed.meetingId) {
    const meeting = (await run(['vc', 'meeting', 'get', '--meeting-id', parsed.meetingId], options))
      ?.meeting;
    if (meeting && String(meeting.id) !== parsed.meetingId) mismatch();
    name = meeting?.topic;
  } else if (parsed.minuteToken) {
    const minute = (
      await run(['minutes', 'minutes', 'get', '--minute-token', parsed.minuteToken], options)
    )?.minute;
    if (minute && minute.token !== parsed.minuteToken) mismatch();
    name = minute?.title;
  } else if (format === 'wiki') {
    const node = await run(['wiki', '+node-get', '--node-token', parsed.url], options);
    if (node && node.node_token !== token && (!node.obj_type || !node.obj_token)) mismatch();
    name = node?.title;
  } else {
    const docType = format === 'sheets' ? 'sheet' : format === 'slides' ? 'slides' : 'docx';
    const data = await run(
      [
        'drive',
        'metas',
        'batch_query',
        '--data',
        JSON.stringify({ request_docs: [{ doc_token: token, doc_type: docType }] }),
      ],
      options
    );
    const rows = data?.metas;
    if (Array.isArray(rows) && rows.length) {
      if (rows.length !== 1 || rows[0].doc_token !== token || rows[0].doc_type !== docType)
        mismatch();
      name = rows[0].title;
    }
  }
  if (!readableTitle(name) || name.length > 1000)
    throw new AppError(`飞书未返回${label}，请核对原平台访问权限后重试`, 502);
  return name.trim();
}

/** Preview enriches labels only. Registry validation and import remain the write boundary. */
export class SourcePreview {
  constructor(
    registry,
    {
      sourceTitleReader = readSourceTitle,
      bindingReader = sourceTitleReader === readSourceTitle ? readDocumentBinding : null,
      timeoutMs = 25000,
      clock = Date.now,
    } = {}
  ) {
    this.registry = registry;
    this.reader = sourceTitleReader;
    this.bindingReader = bindingReader;
    this.timeoutMs = timeoutMs;
    this.clock = clock;
    this.names = new Map();
  }
  async observations(items) {
    const rows = this.registry.preview(items),
      results = new Map();
    if (!this.bindingReader) return results;
    const entries = [
      ...new Map(
        rows.filter(row => !row.error && row.kind === 'document').map(row => [row.identity, row])
      ).values(),
    ];
    await Promise.all(
      Array.from({ length: Math.min(4, entries.length) }, async () => {
        while (entries.length) {
          const row = entries.shift(),
            source = this.registry.store.getSource(row.id) || row;
          try {
            const observation = await this.bindingReader(source, { timeout: 8000 });
            const result = this.registry.store.resolveMaterialObservation(source, observation);
            const sibling = this.registry.store
              .materialSources(result.materialId)
              .some(item => item.id !== source.id);
            results.set(row.identity, {
              observation,
              materialId: result.materialId,
              match: result.status === 'verified' ? (sibling ? 'other-entry' : 'new') : 'pending',
              name: observation.original?.title,
              status: result.status,
              reason:
                result.status === 'changed'
                  ? '知识库指向已变更，待人工确认'
                  : result.status === 'conflict'
                    ? '资源租户信息存在冲突，待核实'
                    : undefined,
            });
          } catch (error) {
            results.set(row.identity, {
              match: 'pending',
              reason: error instanceof AppError ? error.message : '身份待核实',
            });
          }
        }
      })
    );
    const inBatch = new Set();
    for (const row of rows) {
      const result = results.get(row.identity);
      if (!result?.materialId || result.match === 'pending') continue;
      if (inBatch.has(result.materialId) && !row.repeated) result.match = 'other-entry';
      inBatch.add(result.materialId);
    }
    return results;
  }
  async preview(items) {
    const identities = await this.observations(items);
    const rows = this.registry.preview(items),
      results = new Map(),
      queue = [
        ...new Map(
          rows
            .filter(row => !row.error && ['document', 'chat', 'meeting'].includes(row.kind))
            .map(row => [row.identity, row])
        ).values(),
      ];
    const deadline = this.clock() + this.timeoutMs;
    await Promise.all(
      Array.from({ length: Math.min(4, queue.length) }, async () => {
        while (queue.length) {
          const row = queue.shift(),
            cached = this.names.get(row.identity);
          const metadata = identities.get(row.identity);
          if (metadata && (metadata.name || metadata.reason)) {
            results.set(
              row.identity,
              metadata.name
                ? {
                    status: 'resolved',
                    name: metadata.name,
                    checkedAt: metadata.observation.checkedAt,
                  }
                : { status: 'unavailable', reason: metadata.reason }
            );
            continue;
          }
          if (cached?.expiresAt > this.clock()) {
            results.set(row.identity, cached.value);
            continue;
          }
          if (this.clock() >= deadline) {
            results.set(row.identity, {
              status: 'unavailable',
              reason: timedOut(labelFor(row.kind)),
            });
            continue;
          }
          try {
            const name = await this.reader(row, {
              timeout: Math.max(1, Math.min(8000, deadline - this.clock())),
            });
            if (!readableTitle(name) || name.length > 1000) throw Error('Missing source title');
            const value = {
              status: 'resolved',
              name: name.trim(),
              checkedAt: new Date(this.clock()).toISOString(),
            };
            this.names.delete(row.identity);
            this.names.set(row.identity, { expiresAt: this.clock() + 5 * 60000, value });
            while (this.names.size > 500) this.names.delete(this.names.keys().next().value);
            results.set(row.identity, value);
          } catch (error) {
            results.set(row.identity, {
              status: 'unavailable',
              reason: error instanceof AppError ? error.message : unavailable(labelFor(row.kind)),
            });
          }
        }
      })
    );
    return rows.map(row => {
      const nameLookup = results.get(row.identity);
      if (!nameLookup) return row;
      const input = items[row.index],
        explicit = typeof input === 'object' ? readableTitle(input?.title) : '';
      const saved = row.duplicateId ? readableTitle(row.title) : '';
      return {
        ...row,
        title: saved || explicit || nameLookup.name || labelFor(row.kind) + '未获取',
        nameLookup,
        ...(row.kind === 'document' && {
          materialMatch: identities.get(row.identity)?.match || 'pending',
          materialId: identities.get(row.identity)?.materialId || row.duplicateId || null,
          ...(identities.has(row.identity) && {
            previewIdentity: {
              status: identities.get(row.identity).status || 'pending',
              materialId: identities.get(row.identity).materialId || null,
            },
          }),
          identityReason: identities.get(row.identity)?.reason || null,
          identityLabel: {
            new: '新资料',
            'other-entry': '已有资料的另一入口',
            pending: '身份待核实',
          }[identities.get(row.identity)?.match || 'pending'],
        }),
      };
    });
  }
}
