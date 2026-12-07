// Canonical input shared by browser, MCP and registry; accepting an ID does not fetch it.
export const chatIdPattern = /^oc_[a-zA-Z0-9_-]{4,128}$/;
export function normalizeSourceInput(value) {
  const original = String(value),
    input = original.trim();
  // Preserve existing link payloads so retries keep their original request hashes.
  return chatIdPattern.test(input)
    ? 'https://applink.feishu.cn/client/chat/open?openChatId=' + encodeURIComponent(input)
    : original;
}

const sourceReferencePattern =
  /https?:\/\/[^\s,，、。！？；<>()[\]{}（）【】《》「」『』"'“”‘’`|]+|(?<![\w/?#&=.%@-])oc_[a-zA-Z0-9_-]+/giu;

export function parseSourceInputs(text) {
  const segments = String(text)
    .split(/[\r\n,，]+/u)
    .map(segment => ({
      entries: segment.split(/\s+/u).filter(Boolean),
      references: [...segment.matchAll(sourceReferencePattern)].map(match => match[0]),
    }));
  // In a bare list, preserve explicitly entered invalid values for validation.
  const bareList = segments.every(
    ({ entries, references }) =>
      references.every(reference => entries.includes(reference)) &&
      entries.every(
        entry =>
          references.includes(entry) ||
          (/^[\w.:/%+-]+$/u.test(entry) && !/^(?:[-+]+|\d+\.)$/u.test(entry))
      )
  );
  return segments
    .flatMap(({ entries, references }) =>
      bareList ? entries : references.map(reference => reference.replace(/[.!?;:*]+$/u, ''))
    )
    .map(url => ({ url: normalizeSourceInput(url) }));
}

export function sourceTitleText(value) {
  return typeof value === 'string' && !/^https?:\/\/|^oc_[a-zA-Z0-9_-]+$/.test(value.trim())
    ? value.trim()
    : '';
}

export function importScopeLabel(row) {
  if (row.kind !== 'document') return '';
  const scope = row.registrationScope;
  if (scope?.kind === 'unresolved' || row.identityReason === '范围待核实') return '范围待核实';
  if (scope?.kind === 'sheet') return '指定工作表 · ' + scope.sheet;
  if (scope?.kind === 'view') return '数据表 ' + scope.table + ' · 视图 ' + scope.view;
  return '整份原文';
}

export function sourceImportItems(items, preview) {
  return items.map((item, index) => {
    const row = preview[index];
    const { previewIdentity: previousPreview, ...input } = item;
    if (!row) return input;
    return {
      ...input,
      ...(!sourceTitleText(input.title) &&
        !row.duplicateId &&
        row.nameLookup?.status === 'resolved' && { title: row.nameLookup.name }),
      ...(row.previewIdentity && { previewIdentity: row.previewIdentity }),
    };
  });
}

export function collectionItemOutcome(item, componentNames = {}) {
  const coverage = item.coverage || {},
    warnings = coverage.warnings || [];
  const details = [
    ...new Set(
      [item.error, ...warnings, coverage.commentsRead?.error, coverage.memberError].filter(Boolean)
    ),
  ];
  const attachWarning =
    /^(?:消息附件保存失败|消息附件未读取|附件消息未返回可下载资源)[：:]\s*([\w-]+)/u;
  const affected = new Set(
    warnings.flatMap(warning => warning.match(attachWarning)?.slice(1) || [])
  );
  const summary = [];
  if (coverage.linkedVideoAttachments)
    summary.push(`${coverage.linkedVideoAttachments} 个大视频附件仅保存飞书链接`);
  if (item.error) {
    if (/超时|timed?\s*out/i.test(item.error)) summary.push('采集超时，可重试');
    else if (/限流|rate.limit|99991400/i.test(item.error)) summary.push('飞书暂时限流，可稍后重试');
    else if (/权限|forbidden|permission|231203/i.test(item.error))
      summary.push('飞书限制读取，请核对访问权限');
    else summary.push('本次采集未完成，可查看原因');
  }
  if (coverage.paginationComplete === false) summary.push('消息分页未完成');
  if (affected.size) summary.push(`${affected.size} 条消息的附件未完整保存`);
  else if (coverage.attachmentsCoverage?.complete === false) summary.push('附件未完整获取');
  if (coverage.membersComplete === false) summary.push('群成员未完整获取');
  if (coverage.commentsRead?.complete === false)
    summary.push(
      /限流|rate.limit|99991400/i.test(coverage.commentsRead.error || '')
        ? '飞书限流，评论未完整获取'
        : '评论未完整获取'
    );
  if (item.source?.kind === 'meeting') {
    const names = { transcript: '逐字稿', summary: '会议总结', recording: '录音／录屏' };
    const absent = (item.policy?.parts || []).filter(
      part => names[part] && item.readback?.verifiedArtifacts?.[part]?.status === 'absent'
    );
    if (absent.length) summary.push('飞书本次未提供' + absent.map(part => names[part]).join('、'));
    const missing = (item.policy?.parts || []).filter(
      part => names[part] && ['unavailable', 'unknown'].includes(coverage.parts?.[part])
    );
    if (missing.length) {
      const restricted = details.some(detail => /2091005|permission_denied/i.test(detail));
      summary.push(
        missing.map(part => names[part]).join('、') +
          '未获取' +
          (restricted ? '（飞书访问受限）' : '')
      );
    }
  }
  if (coverage.media?.total > coverage.media?.saved)
    summary.push(`${coverage.media.total - coverage.media.saved} 张图片未获取`);
  if (coverage.incompleteTables) summary.push(`${coverage.incompleteTables} 份表格未完整获取`);
  for (const [kind, count] of Object.entries(coverage.unread || {})) {
    if (count) summary.push(`${count} 项${componentNames[kind] || '内嵌内容'}未获取`);
  }
  if (coverage.exclusions?.length) summary.push(`按策略排除 ${coverage.exclusions.length} 项内容`);
  if (!summary.length && coverage.complete === false)
    summary.push(details.length ? '仍有内容待获取，可查看原因' : '仍有内容待获取');
  return { summary: [...new Set(summary)].join('，'), details };
}

const onlineKinds = ['document', 'chat', 'meeting'];
const selectionKey = 'luli:source-selection:v1';

export function sourceColumns(kind) {
  if (kind === 'manual')
    return [
      { key: 'title', label: '材料标题' },
      { key: 'content', label: '出处说明' },
      { key: 'state', label: '保存状态' },
      { key: 'date', label: '添加时间' },
      { key: 'actions', label: '操作' },
    ];
  return [
    { key: 'select', label: '选择' },
    { key: 'title', label: { document: '文档标题', chat: '群名称', meeting: '会议标题' }[kind] },
    {
      key: 'content',
      label: { document: '内容同步', chat: '采集进度', meeting: '会议资料' }[kind],
    },
    { key: 'state', label: kind === 'chat' ? '待获取内容' : '获取状态' },
    { key: 'date', label: '最近获取' },
    { key: 'actions', label: '操作' },
  ];
}

export function latestCoverageEnd(records = []) {
  return (
    records
      .flatMap(row => {
        const end =
          row.complete && Date.parse(row.to) <= Date.parse(row.at)
            ? row.to
            : row.actualComplete
              ? row.actualTo
              : null;
        return end &&
          Date.parse(end) <= Date.parse(row.at) &&
          Date.parse(end) >= Date.parse(row.from)
          ? [end]
          : [];
      })
      .sort((a, b) => Date.parse(b) - Date.parse(a))[0] || null
  );
}

export function sourceFetchState(item) {
  const s = item.source,
    c = s.coverage || {};
  if (s.lastReadError)
    return { label: s.kind === 'manual' ? '保存异常' : '最近获取失败', tone: 'is-warning' };
  if (!s.snapshotId) return { label: s.kind === 'manual' ? '尚未保存' : '待首次获取', tone: '' };
  if (s.kind === 'manual') return { label: '已保存', tone: 'is-success' };
  if (s.kind === 'chat')
    return item.gaps?.length
      ? { label: `${item.gaps.length} 段消息待获取`, tone: 'is-warning' }
      : latestCoverageEnd(item.coverage)
        ? { label: '已覆盖采集时段', tone: 'is-success' }
        : { label: '覆盖范围待核对', tone: 'is-warning' };
  if (c.completeWithinScope || c.complete) return { label: '已按范围获取', tone: 'is-success' };
  const missing =
    c.completeWithinScope === false ||
    c.complete === false ||
    Object.values(c.unread || {}).some(Boolean) ||
    Object.values(c.parts || {}).includes('unavailable');
  return { label: missing ? '部分内容未获取' : '完整度待核对', tone: 'is-warning' };
}

/** Selection belongs to a type, persists across its pages and never means the whole list. */
export function createSourceSelection(storage) {
  let saved = {};
  try {
    saved = JSON.parse(storage?.getItem(selectionKey) || '{}') || {};
  } catch {}
  const state = new Map(
    onlineKinds.map(kind => [
      kind,
      {
        items: new Map(
          (Array.isArray(saved[kind]?.items) ? saved[kind].items : [])
            .filter(v => v && typeof v.id === 'string' && v.kind === kind)
            .slice(0, 100)
            .map(v => [v.id, { id: v.id, title: String(v.title || v.id), kind }])
        ),
        requestId: typeof saved[kind]?.requestId === 'string' ? saved[kind].requestId : null,
      },
    ])
  );
  const persist = () => {
    try {
      storage?.setItem(
        selectionKey,
        JSON.stringify(
          Object.fromEntries(
            [...state].map(([kind, value]) => [
              kind,
              { items: [...value.items.values()], requestId: value.requestId },
            ])
          )
        )
      );
    } catch {}
  };
  const entry = kind => {
    if (!state.has(kind)) throw Error('人工材料不支持在线更新');
    return state.get(kind);
  };
  return {
    items(kind) {
      return state.has(kind) ? [...state.get(kind).items.values()] : [];
    },
    set(kind, items, checked) {
      const value = entry(kind),
        next = new Map(value.items);
      for (const item of items) {
        if (!item || typeof item.id !== 'string' || item.kind !== kind)
          throw Error('所选来源类型不一致');
        checked
          ? next.set(item.id, { id: item.id, title: item.title, kind })
          : next.delete(item.id);
      }
      if (next.size > 100) throw Error('一次最多更新 100 个来源，请分批选择');
      if (
        JSON.stringify([...value.items.keys()].sort()) !== JSON.stringify([...next.keys()].sort())
      )
        value.requestId = null;
      value.items = next;
      persist();
    },
    observe(kind, items) {
      if (!state.has(kind)) return;
      const value = entry(kind);
      for (const item of items)
        if (value.items.has(item.id))
          value.items.set(item.id, { id: item.id, title: item.title, kind });
      persist();
    },
    clear(kind) {
      const value = entry(kind);
      value.items.clear();
      value.requestId = null;
      persist();
    },
    request(kind, makeId) {
      const value = entry(kind);
      value.requestId ||= makeId();
      persist();
      return value.requestId;
    },
  };
}

export function sourceCollectionInput(items, requestId) {
  if (
    !Array.isArray(items) ||
    !items.length ||
    items.length > 100 ||
    items.some(item => !onlineKinds.includes(item.kind) || typeof item.id !== 'string')
  )
    throw Error('请选择 1 至 100 个在线来源');
  return {
    requestId,
    sourceIds: [...new Set(items.map(item => item.id))].sort(),
    mode: 'incremental',
    reason: '来源管理批量更新',
  };
}
