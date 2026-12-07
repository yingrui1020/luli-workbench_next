import { AppError, sha } from '../../shared/storage-utils.mjs';

// Increment only the affected reader's version when its interpretation changes.
const rules = {
  scope_conflict: {
    category: '101',
    version: 2,
    reason: '单条核对返回的群聊或发送时间与本段记录不符',
  },
  lookup_timeout: {
    category: '201',
    version: 1,
    reason: '读取这条消息时飞书连接超时，未取得可核对的原文',
  },
  lookup_network: {
    category: '202',
    version: 1,
    reason: '读取这条消息时飞书连接失败，未取得可核对的原文',
  },
  lookup_failed: { category: '203', version: 1, reason: '飞书未能提供这条消息的原文' },
  legacy_revision: { category: '100', version: 3, reason: '旧版未能核实这条消息的修订状态' },
  conflicting_parent: { category: '102', version: 2, reason: '同一消息编号返回了互相矛盾的主消息' },
  missing_parent: { category: '103', version: 2, reason: '飞书返回的记录里缺少这条主消息' },
  invalid_revision: { category: '104', version: 2, reason: '主消息缺少可靠的发送时间或修订状态' },
};
const validId = id => typeof id === 'string' && /^om_[a-zA-Z0-9_-]{1,250}$/.test(id);
const iso = n => new Date(n).toISOString();
const contains = (range, at) =>
  (!range?.from || Date.parse(range.from) <= at) && (!range?.to || at < Date.parse(range.to));
export const diagnosticRuleVersion = rule => rules[rule]?.version;
export const chatIssueReason = rule => rules[rule]?.reason;
const messageAt = value => (/^\d{13}$/.test(String(value)) ? Number(value) : Date.parse(value));
export function scopedMessageIssues(snapshot, range) {
  const coverage = snapshot.source?.coverage;
  const records = new Map((snapshot.blocks || []).map(row => [row.messageId, row]));
  return (Array.isArray(coverage?.messageIssues) ? coverage.messageIssues : []).flatMap(issue => {
    const block = records.get(issue?.messageId);
    const at = messageAt(issue?.createdAt);
    if (
      !Object.hasOwn(rules, issue?.rule) ||
      !validId(issue.messageId) ||
      !block ||
      !(block.revisionUncertain || (block.deleted && block.revisionSource === 'unverified')) ||
      !Number.isFinite(at) ||
      !contains(range, at) ||
      messageAt(block.createdAt) !== at
    )
      return [];
    const shape = {};
    for (const key of [
      'returned',
      'parents',
      'distinctParents',
      'linked',
      'cliExit',
      'platformCode',
      'timeoutSeconds',
    ])
      if (Number.isSafeInteger(issue[key]) && issue[key] >= 0) shape[key] = issue[key];
    if (Array.isArray(issue.samples))
      shape.samples = issue.samples.slice(0, 4).map(row => ({
        createdMs: /^\d{13}$/.test(row?.createdMs || '') ? row.createdMs : null,
        updatedMs: /^\d{13}$/.test(row?.updatedMs || '') ? row.updatedMs : null,
        edited: typeof row?.edited === 'boolean' ? row.edited : null,
        withdrawn: typeof row?.withdrawn === 'boolean' ? row.withdrawn : null,
        bodyDigest: /^[a-f0-9]{16}$/.test(row?.bodyDigest || '') ? row.bodyDigest : null,
      }));
    return [{ rule: issue.rule, messageId: issue.messageId, createdAt: iso(at), shape }];
  });
}

export function registerChatIssue(
  store,
  sourceId,
  taskId,
  reportedRange,
  issue,
  { legacy = false, covered = false } = {}
) {
  const at = messageAt(issue.createdAt);
  const key = 'message:' + issue.messageId;
  const detail = {
    part: 'messages',
    messageId: issue.messageId,
    createdAt: iso(at),
    from: iso(at),
    to: iso(at + 1),
    rule: issue.rule,
    ruleVersion: legacy ? 1 : rules[issue.rule].version,
    shape: issue.shape || {},
  };
  const prior = store.sync.openItems(sourceId).find(row => row.scopeKey === key && row.detail.code);
  if (prior) {
    // register uses JSON Merge Patch. Remove evidence belonging only to an earlier response.
    for (const key of Object.keys(prior.detail.shape || {}))
      if (!Object.hasOwn(detail.shape, key)) detail.shape[key] = null;
    Object.assign(detail, {
      firstRule: prior.detail.firstRule ?? prior.detail.rule,
      firstVersion: prior.detail.firstVersion ?? prior.detail.ruleVersion,
      firstEvidence: prior.detail.firstEvidence ?? prior.detail.shape ?? {},
    });
  } else {
    detail.code =
      'CHAT-' +
      rules[issue.rule].category +
      '-' +
      sha(JSON.stringify([sourceId, taskId, issue.messageId]))
        .slice(0, 12)
        .toUpperCase();
    while (
      store.db
        .prepare("SELECT 1 FROM source_pending_items WHERE json_extract(detail_json,'$.code')=?")
        .get(detail.code)
    )
      detail.code =
        'CHAT-' + rules[issue.rule].category + '-' + sha(detail.code).slice(0, 12).toUpperCase();
    detail.reportedRange = reportedRange;
    if (covered) detail.verifiedRemainder = reportedRange;
  }
  const entry = store.sync.register(sourceId, {
    origin: 'update_failure',
    itemType: 'chat_gap',
    scopeKey: key,
    label: '已跳过的群消息',
    detail,
    runId: taskId,
  });
  store.sync.recordFailure(entry.id, rules[issue.rule].reason);
  return entry;
}

export function canReadIssue(registry, entry) {
  const source = registry.store.getSource(entry.sourceId);
  if (!source || source.kind !== 'chat' || !registry.inScope(source.id)) return false;
  try {
    registry.store.assertMaterialWritable(registry.store.materialId(source.id));
  } catch {
    return false;
  }
  const policy = registry.effective(source.id);
  return (
    policy.parts.includes('messages') &&
    !policy.exclude?.length &&
    contains(policy.range, messageAt(entry.detail.createdAt))
  );
}

export function lookupChatDiagnostic(store, registry, code) {
  const fail = () => {
    throw new AppError('未找到当前范围内的群消息异常码', 404);
  };
  if (!/^CHAT-\d{3}-[0-9A-F]{12}$/.test(code || '')) return fail();
  const found = store.db
    .prepare(
      "SELECT source_id FROM source_pending_items WHERE json_extract(detail_json,'$.code')=?"
    )
    .get(code);
  const entry =
    found && store.sync.pendingItems(found.source_id).find(row => row.detail.code === code);
  if (!entry || !canReadIssue(registry, entry)) return fail();
  const { rule, ruleVersion, shape, messageId, createdAt, reportedRange } = entry.detail;
  return {
    code,
    status: entry.status,
    taskId: entry.detectedRunId,
    sourceId: entry.sourceId,
    sourceTitle: store.getSource(entry.sourceId).title,
    messageId,
    createdAt,
    range: reportedRange,
    rule,
    ruleVersion,
    reason: chatIssueReason(rule),
    evidence: shape,
    initial: {
      rule: entry.detail.firstRule ?? rule,
      version: entry.detail.firstVersion ?? ruleVersion,
      evidence: entry.detail.firstEvidence ?? shape,
    },
    resolution: entry.detail.resolution || null,
    lastError: entry.lastError,
    detectedAt: entry.detectedAt,
    resolvedAt: entry.resolvedAt,
    resolvedRunId: entry.resolvedRunId,
  };
}

export function overlaps(left, right) {
  return (
    left?.from &&
    left?.to &&
    right?.from &&
    right?.to &&
    Date.parse(left.from) < Date.parse(right.to) &&
    Date.parse(right.from) < Date.parse(left.to)
  );
}

// The old writer collapsed every warning of a window into one pending row. Split
// it only when the archived partial result proves exactly which messages were skipped.
export function migrateChatIssues(pipeline) {
  const { store, registry, db } = pipeline;
  const rows = db
    .prepare(
      "SELECT id,source_id,detected_run_id FROM source_pending_items WHERE status='open' AND origin='update_failure' AND last_error LIKE '原始消息修订待核：%' AND json_extract(detail_json,'$.messageDiagnosticIds') IS NULL"
    )
    .all();
  for (const row of rows) {
    const source = store.getSource(row.source_id);
    if (source?.kind !== 'chat' || !registry.inScope(source.id)) continue;
    const pending = store.sync.openItems(source.id).find(entry => entry.id === row.id);
    const record = db
      .prepare('SELECT payload FROM scoped_collection_tasks WHERE id=?')
      .get(row.detected_run_id);
    if (!record || !pending) continue;
    const item = JSON.parse(record.payload).items.find(
      item =>
        item.sourceId === source.id &&
        item.range?.from === pending.detail.from &&
        item.range?.to === pending.detail.to
    );
    if (
      !item?.snapshotId ||
      item.readback?.status !== 'partial' ||
      item.coverage?.paginationComplete !== true
    )
      continue;
    const warnings = [...new Set(item.coverage.warnings || [])];
    const ids = warnings.map(text => /^原始消息修订待核：(om_[\w-]+)$/.exec(text)?.[1]);
    if (!ids.length || ids.some(id => !validId(id))) continue;
    let snapshot;
    try {
      snapshot = registry.readableSnapshot(source, store.readSnapshot(item.snapshotId));
    } catch {
      continue;
    }
    const blocks = new Map(snapshot.blocks?.map(block => [block.messageId, block]));
    const issues = ids.map(id => {
      const block = blocks.get(id);
      const at = messageAt(block?.createdAt);
      return block?.revisionUncertain && Number.isFinite(at) && contains(item.range, at)
        ? { messageId: id, createdAt: iso(at), rule: 'legacy_revision' }
        : null;
    });
    if (issues.some(issue => !issue)) continue;
    db.exec('SAVEPOINT chat_diagnostics');
    try {
      const entries = issues.map(issue =>
        registerChatIssue(store, source.id, row.detected_run_id, item.range, issue, {
          legacy: true,
          covered: true,
        })
      );
      db.prepare('UPDATE source_pending_items SET detail_json=? WHERE id=?').run(
        JSON.stringify({ ...pending.detail, messageDiagnosticIds: entries.map(entry => entry.id) }),
        row.id
      );
      db.exec('RELEASE chat_diagnostics');
    } catch (error) {
      db.exec('ROLLBACK TO chat_diagnostics; RELEASE chat_diagnostics');
      throw error;
    }
  }
}

export function chatItemDetails(item, task, entries) {
  const diagnostics = entries.filter(entry => entry.detail.code);
  const warnings = new Set(
    (item.coverage?.warnings || [])
      .map(value => /^(?:原始消息修订待核|单条消息已跳过)：(om_[\w-]+)$/.exec(value)?.[1])
      .filter(Boolean)
  );
  const observed = new Set((item.pendingItems || []).map(entry => entry.id));
  const issues = diagnostics.filter(
    entry =>
      overlaps(item.range, entry.detail) &&
      (item.targetMessage?.id === entry.detail.messageId ||
        (warnings.has(entry.detail.messageId) &&
          (entry.detectedRunId === task.id ||
            observed.has(entry.id) ||
            (item.pendingItems || []).some(old => old.detectedRunId === entry.detectedRunId))))
  );
  const readIssues = item.readback?.issues || [];
  const machineOnly =
    item.state === 'partial' &&
    issues.length > 0 &&
    item.readback?.status === 'partial' &&
    (item.coverage?.warnings || []).every(value =>
      /^(原始消息修订待核|单条消息已跳过)：om_[\w-]+$/.test(value)
    ) &&
    readIssues.every(
      issue => issue.diagnostic || /^原始消息修订待核：om_[\w-]+$/.test(issue.reason)
    );
  return {
    messageDiagnostics: issues.map(entry => ({
      code: entry.detail.code,
      messageId: entry.detail.messageId,
      reason: chatIssueReason(entry.detail.rule),
      status: entry.status,
      createdAt: entry.detail.createdAt,
    })),
    ...(machineOnly && {
      machineOnly: true,
      automaticallyRepaired: issues.every(entry => entry.status === 'resolved'),
      skippedMessages: issues.length,
      savedMessages:
        item.savedMessages ?? Math.max(0, (item.coverage.messages || 0) - issues.length),
    }),
  };
}

export function scheduleChatRepairs(pipeline) {
  const { db, store, registry } = pipeline;
  migrateChatIssues(pipeline);
  const rows = db
    .prepare(
      "SELECT DISTINCT source_id FROM source_pending_items WHERE status='open' AND json_extract(detail_json,'$.code') IS NOT NULL"
    )
    .all();
  for (const { source_id: id } of rows) {
    for (const entry of store.sync.openItems(id)) {
      const { code, rule, ruleVersion, from, to } = entry.detail;
      const version = diagnosticRuleVersion(rule);
      if (!code || !(ruleVersion < version) || !canReadIssue(registry, entry)) continue;
      const requestId = 'chat-rule-' + entry.id + '-' + rule + '-' + version;
      if (db.prepare('SELECT 1 FROM scoped_collection_tasks WHERE request_key=?').get(requestId))
        continue;
      try {
        registry.assertCollectable(id);
        pipeline.create(
          {
            requestId,
            sourceIds: [id],
            mode: 'repair',
            createdBy: 'chat_rule',
            reason: '群消息规则修复后自动补核',
            windows: { [id]: [{ from, to }] },
          },
          { diagnostic: entry }
        );
      } catch (error) {
        if (![403, 404, 409].includes(error.status)) throw error;
      }
    }
  }
}
