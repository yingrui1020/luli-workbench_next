import { AppError, canonical, sha } from '../../shared/storage-utils.mjs';
import { releaseAssets } from './collection-assets.mjs';

/** Bounded read-only browser captures complement a matching platform revision.
 * Free-form user notes still use an independent manual source. */
export class BrowserCaptures {
  constructor(store, { registry, pipeline, verifyOnline, refreshDocument }) {
    this.store = store;
    this.db = store.db;
    this.registry = registry;
    this.pipeline = pipeline;
    this.verifyOnline = verifyOnline;
    this.refreshDocument = refreshDocument;
    this.db.exec(
      'CREATE TABLE IF NOT EXISTS browser_capture_packages(id TEXT PRIMARY KEY,input_hash TEXT NOT NULL,payload TEXT NOT NULL,task_id TEXT);'
    );
  }
  async create(input) {
    const { requestId, sourceId, snapshotId, captures } = input;
    if (
      typeof requestId !== 'string' ||
      !/^[a-zA-Z0-9_-]{1,100}$/.test(requestId) ||
      !Array.isArray(captures) ||
      !captures.length ||
      captures.length > 50 ||
      (input.revision != null &&
        !(typeof input.revision === 'string' && /^[0-9]{1,20}$/.test(input.revision)) &&
        !(Number.isSafeInteger(input.revision) && input.revision >= 0))
    )
      throw new AppError('页面采集请求格式无效');
    const id = 'browser-' + sha(requestId),
      fingerprint = sha(canonical(input)),
      prior = this.db.prepare('SELECT * FROM browser_capture_packages WHERE id=?').get(id);
    if (prior) {
      if (prior.input_hash !== fingerprint)
        throw new AppError('同一请求不能用于不同页面采集内容', 409);
      if (prior.task_id) return this.pipeline.get(prior.task_id);
    }
    const source = this.store.getSource(sourceId);
    if (
      !source ||
      source.kind !== 'document' ||
      !this.registry.inScope(source.id) ||
      source.snapshotId !== snapshotId
    )
      throw new AppError('页面采集必须对应当前范围中正在核对的文档版本', 409);
    const snapshot = this.store.readSnapshot(snapshotId),
      components = snapshot.components || [],
      revision = input.revision ?? snapshot.source?.revision,
      refresh = String(revision) !== String(snapshot.source?.revision),
      seen = new Set();
    if (
      refresh &&
      (!this.refreshDocument || this.registry.effective(source.id).executor !== 'local')
    )
      throw new AppError('此来源无法通过已配置的采集方式重新取得新版正文', 409);
    for (const capture of captures) {
      const component = components.find(item => item.id === capture.componentId);
      if (
        !component ||
        component.excluded ||
        (!refresh && component.resolved === 'true') ||
        !['synced_reference', 'calendar_event', 'iframe'].includes(component.type) ||
        seen.has(component.id)
      )
        throw new AppError('页面采集只能补充此版本已有的未读组件', 422);
      seen.add(component.id);
      if (
        capture.url !== source.url ||
        !Number.isFinite(Date.parse(capture.capturedAt)) ||
        Date.parse(capture.capturedAt) > Date.now() + 300000
      )
        throw new AppError('页面采集的原址或时间无法核对', 422);
      if (
        !Array.isArray(capture.blocks) ||
        !capture.blocks.length ||
        capture.blocks.length > 1000 ||
        capture.complete !== true
      )
        throw new AppError('页面采集须保留完整的组件可见内容', 422);
      if (
        capture.blocks.some(
          block =>
            !block ||
            Object.keys(block).some(
              key =>
                !['type', 'text', 'cells', 'cellDetails', 'columnLabels', 'table'].includes(key)
            ) ||
            typeof block.text !== 'string' ||
            block.text.length > 100000 ||
            (block.cells &&
              (!Array.isArray(block.cells) ||
                block.cells.some(cell => typeof cell !== 'string' || cell.length > 100000)))
        )
      )
        throw new AppError('页面原文结构无效', 422);
      for (const block of capture.blocks)
        if (
          block.cellDetails &&
          (!Array.isArray(block.cellDetails) ||
            block.cellDetails.length !== block.cells?.length ||
            block.cellDetails.some(
              cell =>
                !cell ||
                Object.keys(cell).some(key => !['rowSpan', 'colSpan'].includes(key)) ||
                !Number.isInteger(cell.rowSpan) ||
                cell.rowSpan < 1 ||
                cell.rowSpan > 100 ||
                !Number.isInteger(cell.colSpan) ||
                cell.colSpan < 1 ||
                cell.colSpan > 100
            ))
        )
          throw new AppError('页面表格的合并单元格结构无效', 422);
    }
    const online = await this.verifyOnline(source);
    if (online.revision == null || revision == null || String(online.revision) !== String(revision))
      throw new AppError('在线文档修订号已变化，请刷新资料后重新核对页面', 409);
    this.registry.recordMetadata(source.id, online);
    if (!prior)
      this.db
        .prepare('INSERT INTO browser_capture_packages VALUES(?,?,?,NULL)')
        .run(id, fingerprint, JSON.stringify({ ...input, id }));
    const task = this.pipeline.create({
      requestId: 'browser-capture-' + sha(requestId).slice(0, 48),
      sourceIds: [source.id],
      reason: '补充同一修订号的页面可见原文',
      createdBy: 'browser-capture',
    });
    const updated = this.pipeline.save({
      ...task,
      items: task.items.map(item => ({
        ...item,
        captureId: id,
        originPolicy: item.policy,
        policy: { ...item.policy, executor: 'manual' },
        method: 'browser-visible',
      })),
    });
    this.db.prepare('UPDATE browser_capture_packages SET task_id=? WHERE id=?').run(task.id, id);
    return updated;
  }
  async collect(item, signal) {
    const row = this.db
      .prepare('SELECT payload FROM browser_capture_packages WHERE id=?')
      .get(item.captureId);
    if (!row) throw new AppError('页面采集回执不存在', 404);
    const input = JSON.parse(row.payload),
      source = this.store.getSource(input.sourceId),
      current = this.store.readSnapshot(source.snapshotId);
    if (current.original?.browserCaptures?.some(capture => capture.captureId === item.captureId))
      return { identity: source.identity, normalized: current };
    if (source.snapshotId !== input.snapshotId)
      throw new AppError('资料已更新，未用旧页面覆盖当前内容', 409);
    const revision = input.revision ?? current.source.revision;
    let result;
    try {
      if (
        String(revision) === String(current.source.revision) &&
        (input.revision == null || item.originPolicy?.executor !== 'local' || !this.refreshDocument)
      )
        result = { identity: source.identity, normalized: structuredClone(current) };
      else {
        if (item.originPolicy?.executor !== 'local' || !this.refreshDocument)
          throw new AppError('此来源无法通过已配置的采集方式重新取得新版正文', 409);
        result = await this.refreshDocument({
          item: { ...item, mode: 'full', policy: item.originPolicy },
          signal,
        });
      }
      const online = await this.verifyOnline(source);
      if (
        result.identity !== source.identity ||
        online.revision == null ||
        String(online.revision) !== String(revision) ||
        String(result.normalized?.source?.revision) !== String(revision) ||
        this.store.getSource(source.id)?.snapshotId !== input.snapshotId
      )
        throw new AppError('页面采集后的原文已变化，请重新核对', 409);
      this.applyCaptures(result.normalized, input, current, online.revision);
      return result;
    } catch (error) {
      releaseAssets(result);
      throw error;
    }
  }
  applyCaptures(snapshot, input, previous, revision) {
    for (const capture of input.captures) {
      const component = snapshot.components?.find(value => value.id === capture.componentId);
      const prior = previous.components?.find(value => value.id === capture.componentId);
      if (
        !component ||
        component.type !== prior?.type ||
        component.excluded ||
        component.resolved === 'true'
      )
        throw new AppError('新版原文中没有同一处待补的页面组件', 409);
      const blocks = capture.blocks.map((block, index) => ({
        ...block,
        id: 'browser-' + sha(canonical([input.id, component.id, index])).slice(0, 32),
        heading: component.heading || '',
        embeddedSource: {
          method: 'browser-visible',
          hostComponentId: component.id,
          documentToken: component['src-token'] || snapshot.source.nativeDocumentId,
          blockId: component['src-block-id'] || component.id,
        },
      }));
      const order = snapshot.layout?.blockOrder || [],
        position = order.indexOf(component.id);
      let at =
        position < 0 ? -1 : snapshot.blocks.findIndex(block => order.indexOf(block.id) > position);
      if (at < 0) at = snapshot.blocks.length;
      snapshot.blocks.splice(at, 0, ...blocks);
      component.resolved = 'true';
      component.resolution = {
        method: 'browser-visible',
        captureId: input.id,
        capturedAt: capture.capturedAt,
        revision,
      };
    }
    const coverage = snapshot.source.coverage || {},
      unread = { ...coverage.unread };
    for (const type of ['synced_reference', 'calendar_event', 'iframe']) {
      const count = snapshot.components.filter(
        component => component.type === type && component.resolved !== 'true' && !component.excluded
      ).length;
      if (count) unread[type] = count;
      else delete unread[type];
    }
    const recovered = !unread.synced_reference
      ? (coverage.warnings || []).filter(warning => warning.startsWith('同步引用读取失败：'))
      : [];
    const warnings = (coverage.warnings || []).filter(warning => !recovered.includes(warning));
    const completeWithinScope =
      !Object.keys(unread).length &&
      !coverage.scopeReviewRequired &&
      !coverage.incompleteTables &&
      !coverage.futureWindowPending &&
      !warnings.length &&
      coverage.commentsRead?.complete !== false &&
      coverage.attachmentsCoverage?.complete !== false &&
      (!coverage.media || coverage.media.saved >= coverage.media.total);
    snapshot.source.coverage = {
      ...coverage,
      blocks: snapshot.blocks.length,
      unread,
      warnings,
      recoveredWarnings: [...(coverage.recoveredWarnings || []), ...recovered],
      browserComponents: (coverage.browserComponents || 0) + input.captures.length,
      completeWithinScope,
      complete: completeWithinScope && !coverage.exclusions?.length,
    };
    snapshot.original = {
      ...snapshot.original,
      browserCaptures: [
        ...(snapshot.original?.browserCaptures || []),
        {
          captureId: input.id,
          parentSnapshotId: input.snapshotId,
          revision,
          captures: input.captures,
        },
      ],
    };
  }
}
