import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { mkdirSync, existsSync, writeFileSync } from 'node:fs';
import { AppError, isLarkHost, sha } from '../../shared/storage-utils.mjs';
import { sourceIdentity } from './data-store.mjs';
import { installAsset } from '../sync/collection-assets.mjs';
import { acquisitionFailure, writeVerifiedMaterial } from '../sync/save-verified-material.mjs';

export function safeSourceUrl(value) {
  try {
    const u = new URL(value);
    return (
      u.protocol === 'https:' &&
      isLarkHost(u.hostname) &&
      /^\/(docx|wiki|sheets)\/[a-zA-Z0-9]+\/?$/.test(u.pathname) &&
      !u.username &&
      !u.password
    );
  } catch {
    return false;
  }
}
export class SourceService extends EventEmitter {
  constructor(store, { codeRoot, runner = null, materialCatalog = null } = {}) {
    super();
    this.store = store;
    this.catalog = store.data || store;
    this.codeRoot = codeRoot;
    this.runner = runner;
    this.materialCatalog = materialCatalog;
    this.active = new Map();
    this.closed = false;
  }
  register(input) {
    if (
      this.store.snapshot &&
      !this.store.snapshot.records.some(r => r.kind === 'ontology' && r.id === input.ontologyId)
    )
      throw new AppError('本体不存在');
    if (!this.store.snapshot) {
      input = { ...input };
      delete input.ontologyId;
      delete input.archiveOnly;
    }
    if (['chat', 'meeting', 'manual'].includes(input.kind)) {
      if (
        !input.title?.trim() ||
        (!input.text?.trim() && !input.images?.length && !input.files?.length)
      )
        throw new AppError('请填写名称，并补充原始记录、图片或文件');
      if (input.images && (!Array.isArray(input.images) || input.images.length > 12))
        throw new AppError('一次最多补充 12 张图片');
      let imageBytes = 0;
      const media = (input.images || []).map(image => {
        if (typeof image.data !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(image.data))
          throw new AppError('图片数据无效');
        const bytes = Buffer.from(image.data, 'base64');
        imageBytes += bytes.length;
        if (bytes.length > 10 * 1024 * 1024 || imageBytes > 20 * 1024 * 1024)
          throw new AppError('单张图片最多 10 MB，一次合计最多 20 MB');
        const mime = bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
          ? 'image/png'
          : bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
            ? 'image/jpeg'
            : bytes.subarray(0, 4).toString() === 'RIFF' &&
                bytes.subarray(8, 12).toString() === 'WEBP'
              ? 'image/webp'
              : null;
        if (!mime) throw new AppError('请使用 PNG、JPEG 或 WebP 图片');
        return {
          bytes,
          mime,
          name: String(image.name || '补充图片').slice(0, 200),
          hash: sha(bytes),
        };
      });
      if (input.files && (!Array.isArray(input.files) || input.files.length > 12))
        throw new AppError('一次最多补充 12 个文件');
      const files = (input.files || []).map(file => {
        if (typeof file.data !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(file.data))
          throw new AppError('文件编码无效');
        const bytes = Buffer.from(file.data, 'base64');
        imageBytes += bytes.length;
        if (!bytes.length || imageBytes > 20 * 1024 * 1024)
          throw new AppError('图片与文件一次合计最多 20 MB');
        const mime = String(file.mime || 'text/plain'),
          name = String(file.name || '人工材料').slice(0, 200);
        let plain = '';
        if (['text/plain', 'text/markdown', 'text/csv'].includes(mime)) {
          try {
            plain = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
          } catch {
            throw new AppError('文本文件请使用 UTF-8 编码');
          }
        } else if (mime === 'application/pdf') {
          if (bytes.subarray(0, 5).toString() !== '%PDF-') throw new AppError('PDF 文件格式无效');
        } else if (
          mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
        ) {
          if (!bytes.subarray(0, 4).equals(Buffer.from([80, 75, 3, 4])))
            throw new AppError('Word 文件格式无效');
        } else
          throw new AppError('文件支持 UTF-8 文本、Markdown、CSV、PDF 和 Word；图片请使用图片入口');
        return { bytes, mime, name, text: plain, hash: sha(bytes) };
      });
      if (input.url) {
        try {
          const u = new URL(input.url);
          if (u.protocol !== 'https:' || u.username || u.password) throw Error();
        } catch {
          throw new AppError('原文链接须使用 HTTPS');
        }
      }
      let existing = input.id ? this.store.getSource(input.id) : null;
      if (
        input.id &&
        (!existing || (this.store.snapshot && !this.store.hasSource(input.ontologyId, input.id)))
      )
        throw new AppError('来源不存在', 404);
      if (existing?.collection)
        throw new AppError('这份原始资料由外部归档通道维护，请新增补充来源');
      if (existing?.identity?.startsWith('feishu:'))
        throw new AppError('外部原文通过采集更新；人工补充请建立独立材料', 409);
      const id = existing?.id || randomUUID(),
        source = {
          ...existing,
          id,
          identity: existing?.identity || `local:${id}`,
          provenanceType: 'manual',
          kind: input.kind,
          ontologyId: input.ontologyId,
          title: input.title.trim(),
          url: input.url || '',
          status: 'read',
          capturedAt: new Date().toISOString(),
        };
      const blocks = (input.text || '')
        .split(/\n\s*\n/)
        .filter(t => t.trim())
        .map((text, i) => ({
          id: `entry-${i + 1}`,
          type:
            input.kind === 'chat'
              ? 'message-excerpt'
              : input.kind === 'manual'
                ? 'paragraph'
                : 'transcript',
          heading:
            input.kind === 'chat'
              ? '群聊原始记录'
              : input.kind === 'manual'
                ? '人工材料'
                : '会议转写',
          text,
        }));
      const assets = join(this.catalog.rawRoot, 'assets');
      mkdirSync(assets, { recursive: true, mode: 0o700 });
      const imageIds = new Map();
      const images = media.map(m => {
        const asset =
            m.hash + { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp' }[m.mime],
          path = join(assets, asset);
        if (this.materialCatalog) installAsset(assets, asset, m);
        else if (!existsSync(path)) writeFileSync(path, m.bytes, { mode: 0o400, flag: 'wx' });
        const count = (imageIds.get(m.hash) || 0) + 1;
        imageIds.set(m.hash, count);
        return {
          id: `image-${m.hash.slice(0, 24)}` + (count > 1 ? '-' + count : ''),
          type: 'image',
          asset,
          mime: m.mime,
          name: m.name,
          heading: m.name,
          size: m.bytes.length,
          version: m.hash,
        };
      });
      for (const image of images)
        blocks.push({
          id: image.id,
          type: 'image',
          heading: image.name,
          text: '[用户补充图片] ' + image.name,
          asset: image.asset,
        });
      const attachments = files.map((file, index) => {
        const asset = file.hash + '.bin',
          path = join(assets, asset);
        if (this.materialCatalog) installAsset(assets, asset, file);
        else if (!existsSync(path)) writeFileSync(path, file.bytes, { mode: 0o400, flag: 'wx' });
        const id = 'attachment-' + file.hash.slice(0, 24) + '-' + (index + 1);
        blocks.push({
          id,
          type: 'attachment',
          heading: file.name,
          text: file.text || '[用户提交文件] ' + file.name,
          asset,
        });
        return {
          id,
          name: file.name,
          mime: file.mime,
          size: file.bytes.length,
          asset,
          textSearch: file.text ? 'utf8-original' : 'not_extracted',
        };
      });
      source.submittedBy = input.submittedBy || 'unknown';
      if (input.summary != null) {
        if (typeof input.summary !== 'string' || input.summary.length > 500)
          throw new AppError('人工摘要最多 500 字');
        source.summary = input.summary.trim();
      }
      if (input.submitterName)
        source.submitterName = String(input.submitterName).trim().slice(0, 100);
      if (input.publishedAt) {
        if (!Number.isFinite(Date.parse(input.publishedAt))) throw new AppError('原始记录时间无效');
        source.publishedAt = new Date(input.publishedAt).toISOString();
      }
      source.coverage = {
        blocks: blocks.length,
        input:
          files.length || images.length ? (input.text?.trim() ? 'mixed' : 'uploaded') : 'pasted',
        scope: '用户提交的有限原始材料',
        order: 'submission',
        timePrecision: 'preserved-in-text',
        complete: true,
      };
      source.coverage.media = { total: images.length, saved: images.length, ocr: 0 };
      source.coverage.attachmentText = {
        read: attachments.filter(file => file.textSearch === 'utf8-original').length,
        notExtracted: attachments.filter(file => file.textSearch === 'not_extracted').length,
      };
      const normalized = {
        source,
        blocks,
        media: images,
        attachments,
        components: [],
        people: [],
        original: {
          text: input.text || '',
          attachments: [
            ...images.map(({ name, version }) => ({ name, version })),
            ...attachments.map(({ name, asset, mime }) => ({ name, asset, mime })),
          ],
        },
      };
      if (!this.materialCatalog) return this.store.saveSource(source, normalized);
      const outcome = writeVerifiedMaterial(this.store, this.materialCatalog, {
        source,
        normalized,
        taskId: input.requestId,
        policy: { parts: ['body', 'attachments'] },
        localOriginal: true,
      });
      if (!outcome.saved) throw new AppError(outcome.error, 422);
      return outcome.saved;
    }
    if (!safeSourceUrl(input.url)) throw new AppError('请填写飞书文档、知识库或表格链接');
    const canonicalUrl = new URL(input.url);
    canonicalUrl.search = '';
    canonicalUrl.hash = '';
    const identity = sourceIdentity({ url: canonicalUrl.href }),
      existing = this.catalog.findIdentity(identity);
    if (existing)
      return this.store.snapshot ? this.store.linkSource(input.ontologyId, existing.id) : existing;
    return this.store.saveSource({
      id: `src-${sha(identity).slice(0, 32)}`,
      identity,
      ontologyId: input.ontologyId,
      title: input.title?.trim() || '新资料',
      url: canonicalUrl.href,
      kind: 'document',
      status: 'pending',
    });
  }
  start(sourceId, options = {}) {
    if (this.closed) throw new AppError('工作台正在停止，请稍后重试', 503);
    const source = this.store.getSource(sourceId);
    if (!source) throw new AppError('来源不存在', 404);
    if (source.collection) throw new AppError('这份原始资料由外部归档通道维护，暂不支持直接重采');
    if (!safeSourceUrl(source.url)) throw new AppError('该来源需要手工补充原始记录');
    if (options.supplement && !source.snapshotId) throw new AppError('请先读取来源正文');
    if (this.active.has(sourceId)) return this.active.get(sourceId);
    const id = randomUUID(),
      date = new Date().toISOString();
    this.catalog.db
      .prepare('INSERT INTO jobs VALUES(?,?,?,?,?,?)')
      .run(
        id,
        source.id,
        'running',
        options.supplement ? '正在补读图片与评论' : '正在读取飞书资料',
        date,
        date
      );
    const entry = { jobId: id, sourceId, child: null };
    entry.done = this.perform(source, options, entry).finally(() => this.active.delete(sourceId));
    entry.done.catch(() => {});
    this.active.set(sourceId, entry);
    return entry;
  }
  async perform(source, options, entry) {
    const finish = (state, message) =>
      this.catalog.db
        .prepare('UPDATE jobs SET state=?,message=?,updated_at=? WHERE id=?')
        .run(state, message, new Date().toISOString(), entry.jobId);
    try {
      const result = this.runner
        ? await this.runner(source, options)
        : await new Promise((resolve, reject) => {
            const child = spawn(
              'python3',
              [
                join(
                  this.codeRoot,
                  options.supplement
                    ? 'scripts/collectors/supplement_source.py'
                    : 'scripts/collectors/capture_source.py'
                ),
              ],
              { stdio: ['pipe', 'pipe', 'pipe'] }
            );
            entry.child = child;
            let output = '',
              error = null;
            const timer = setTimeout(
              () => {
                error = Error('资料读取超时，已保留此前版本，可重试');
                child.kill('SIGTERM');
              },
              30 * 60 * 1000
            );
            child.stdout.setEncoding('utf8');
            child.stdout.on('data', c => {
              output += c;
              if (output.length > 80_000_000) {
                error = Error('本次资料读取超出处理容量，已保留此前版本');
                child.kill('SIGTERM');
              }
            });
            child.stderr.resume();
            child.on('error', () => {
              clearTimeout(timer);
              reject(Error('无法启动飞书读取进程'));
            });
            child.on('close', () => {
              clearTimeout(timer);
              if (error) return reject(error);
              try {
                const value = JSON.parse(output);
                if (!value.ok) throw Error(value.error || '读取失败');
                resolve(value);
              } catch (e) {
                reject(e instanceof SyntaxError ? Error('读取被中断，已保留此前版本') : e);
              }
            });
            child.stdin.end(
              JSON.stringify(
                options.supplement
                  ? {
                      source,
                      normalized: this.store.readSnapshot(source.snapshotId),
                      dataRoot: this.catalog.root,
                    }
                  : { ...source, dataRoot: this.catalog.root }
              )
            );
          });
      if (
        this.catalog.db.prepare('SELECT state FROM jobs WHERE id=?').get(entry.jobId)?.state !==
        'running'
      )
        throw new AppError('来源已删除，本次读取已取消', 409);
      const updated = {
        ...result.source,
        id: source.id,
        ontologyId: source.ontologyId,
        lastReadError: null,
        lastAttemptAt: new Date().toISOString(),
        lastCheckedAt: new Date().toISOString(),
      };
      const outcome =
        this.materialCatalog &&
        writeVerifiedMaterial(this.store, this.materialCatalog, {
          source: { ...source, ...updated, kind: source.kind || 'document' },
          normalized: result.normalized,
          policy: this.materialCatalog.registry.effective(source.id),
          taskId: entry.jobId,
          allowLegacyCoverage: true,
        });
      if (outcome && !outcome.saved) {
        const error = new AppError(outcome.error, 422);
        error.syncFailureRecorded = true;
        throw error;
      }
      const saved =
        outcome?.saved ||
        this.store.saveSource(updated, result.normalized, { originRunId: options.originRunId });
      const c = saved.coverage;
      finish(
        'complete',
        `已保存 ${result.normalized.blocks.length} 段内容${c?.media ? ` · 图片 ${c.media.saved}/${c.media.total} · 评论 ${c.commentsRead?.count || 0} 条` : ''}`
      );
      this.emit('saved', saved);
      return saved;
    } catch (e) {
      const message = e.message?.slice(0, 400) || '读取未完成';
      const current = this.store.getSource(source.id);
      if (
        !current ||
        this.catalog.db.prepare('SELECT state FROM jobs WHERE id=?').get(entry.jobId)?.state ===
          'cancelled'
      )
        throw new AppError('来源已删除，本次读取已取消', 409);
      finish(this.closed ? 'interrupted' : 'failed', message);
      if (this.materialCatalog && !this.closed && !e.syncFailureRecorded)
        acquisitionFailure(this.store, source, { taskId: entry.jobId, error: message });
      this.store.saveSource({
        ...current,
        status: current.snapshotId ? 'read' : 'unavailable',
        lastReadError: message,
        lastAttemptAt: new Date().toISOString(),
      });
      this.emit('failed', { sourceId: source.id, error: message });
      throw new AppError(message, 502);
    }
  }
  async refresh(sourceId, options = {}) {
    return this.start(sourceId, options).done;
  }
  async close() {
    this.closed = true;
    for (const { child } of this.active.values()) child?.kill('SIGTERM');
    await Promise.allSettled([...this.active.values()].map(x => x.done));
  }
}
